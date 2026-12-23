import { randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { canonicalProfileKind } from '@loom-media-server/video-contracts';
import { migrateLegacyProfileKind } from '@loom-media-server/video-contracts/server';
import { sharedKdfLimiter } from './kdf-admission.js';

const MAX_PROFILES = 32;
const MAX_PROGRESS = 20_000;
const MAX_NAME_LENGTH = 80;
const RESTRICTION_COUNTRIES = new Set(['US', 'GB', 'CA', 'AU']);
const DEFAULT_CHILD_MAXIMUM_AGE = 12;
const PROFILE_UNLOCK_TTL_MS = 30 * 60 * 1000;
const MAX_PIN_FAILURES = 2_048;
// Failed PINs allowed before each further failure adds a growing wait.
const FREE_PIN_ATTEMPTS = 5;
/** @type {(password: string, salt: Buffer, keylen: number, options: import('node:crypto').ScryptOptions) => Promise<Buffer>} */
const scrypt = promisify(scryptCallback);

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) { return value !== null && typeof value === 'object'; }

/** @param {unknown} value */
const safeNumber = (value, fallback = 0) => {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
};

/** @param {unknown} value */
function assignmentAccess(value) {
  if (value === 'use' || value === 'manage') return value;
  throw Object.assign(new Error('Profile assignment access is invalid.'), { status: 422, code: 'profile_assignment_invalid' });
}

/** @param {unknown} value */
function persistedProfileKind(value) {
  try { return canonicalProfileKind(value); } catch { return migrateLegacyProfileKind(value); }
}

/** @param {import('./server-state-types.js').ProfileInput} input @param {import('@loom-media-server/video-contracts').ProfileKind} [fallback] @returns {import('@loom-media-server/video-contracts').ProfileKind} */
function profileKindInput(input, fallback = 'adult') {
  if (input?.kind !== undefined) return canonicalProfileKind(input.kind);
  if (input?.type !== undefined) return migrateLegacyProfileKind(input.type);
  return fallback;
}

/** @param {import('@loom-media-server/video-contracts').ProfileKind} kind */
function legacyProfileType(kind) {
  if (kind === 'adult') return 'standard';
  if (kind === 'child') return 'kid';
  return 'guest';
}

/** @param {string} profileId @param {import('@loom-media-server/video-contracts').ProfileKind} kind @returns {import('@loom-media-server/video-contracts').ProfileRestrictions} */
function defaultProfileRestrictions(profileId, kind) {
  return { profileId, country: 'US', maximumAge: kind === 'child' ? DEFAULT_CHILD_MAXIMUM_AGE : null,
    allowUnrated: kind !== 'child', allowedRootIds: null, revision: 1 };
}

/** @param {unknown} value @returns {import('@loom-media-server/video-contracts').ProfileRestrictionsUpdate} */
function profileRestrictionsInput(value) {
  const invalid = () => Object.assign(new Error('Profile restrictions are invalid.'), { status: 400, code: 'invalid_request' });
  if (!isRecord(value) || Array.isArray(value)
    || Object.keys(value).some((key) => !['country', 'maximumAge', 'allowUnrated', 'allowedRootIds'].includes(key))) throw invalid();
  /** @type {import('@loom-media-server/video-contracts').ProfileRestrictionsUpdate} */
  const result = {};
  if (value.country !== undefined) {
    if (typeof value.country !== 'string' || !RESTRICTION_COUNTRIES.has(value.country)) throw invalid();
    result.country = /** @type {'US' | 'GB' | 'CA' | 'AU'} */ (value.country);
  }
  if (value.maximumAge !== undefined) {
    if (value.maximumAge !== null && (typeof value.maximumAge !== 'number' || !Number.isSafeInteger(value.maximumAge)
      || value.maximumAge < 0 || value.maximumAge > 18)) throw invalid();
    result.maximumAge = value.maximumAge;
  }
  if (value.allowUnrated !== undefined) {
    if (typeof value.allowUnrated !== 'boolean') throw invalid();
    result.allowUnrated = value.allowUnrated;
  }
  if (value.allowedRootIds !== undefined) {
    if (value.allowedRootIds !== null && (!Array.isArray(value.allowedRootIds) || value.allowedRootIds.length > 1_024
      || value.allowedRootIds.some((id) => typeof id !== 'string' || !id || id !== id.trim() || id.length > 128 || id.includes('\u0000')))) throw invalid();
    result.allowedRootIds = value.allowedRootIds === null ? null : [...new Set(/** @type {string[]} */ (value.allowedRootIds))].sort();
  }
  return result;
}

/** @param {import('./server-state-types.js').ClientState} state @param {string} profileId */
function invalidateProfileSelections(state, profileId) {
  for (const selection of state.selections) if (selection.profileId === profileId) selection.revision += 1;
}

/** @param {import('./server-state-types.js').ClientState} state @param {import('./server-state-types.js').Profile} profile @param {boolean} [conversion] */
function ensureChildProfileRestrictions(state, profile, conversion = false) {
  if (profile.kind !== 'child') return false;
  const existing = state.profileRestrictions.find((item) => item.profileId === profile.id);
  if (!existing) {
    state.profileRestrictions.push(defaultProfileRestrictions(profile.id, 'child'));
    return true;
  }
  if (!conversion) return false;
  // Converting to a child preserves tighter limits and existing root grants.
  existing.maximumAge = typeof existing.maximumAge === 'number' && Number.isSafeInteger(existing.maximumAge) && existing.maximumAge >= 0
    ? Math.min(existing.maximumAge, DEFAULT_CHILD_MAXIMUM_AGE) : DEFAULT_CHILD_MAXIMUM_AGE;
  existing.allowUnrated = false;
  if (!RESTRICTION_COUNTRIES.has(existing.country)) existing.country = 'US';
  existing.revision += 1;
  return true;
}

/**
 * Converting a child profile to another kind removes the child age defaults.
 * Restrictions apply to every profile kind, so leaving them would keep an
 * adult profile limited to children's ratings. Root grants are kept.
 * @param {import('./server-state-types.js').ClientState} state @param {string} profileId
 */
function releaseChildAgeLimits(state, profileId) {
  const existing = state.profileRestrictions.find((item) => item.profileId === profileId);
  if (!existing || (existing.maximumAge === null && existing.allowUnrated === true)) return false;
  existing.maximumAge = null;
  existing.allowUnrated = true;
  existing.revision += 1;
  return true;
}

/** @param {Record<string, unknown>} profile @returns {import('./server-state-types.js').Profile} */
function normalizeProfile(profile) {
  const kind = persistedProfileKind(profile.kind ?? profile.type);
  return {
    id: String(profile.id).slice(0, 128),
    name: String(profile.name || 'Viewer').trim().slice(0, MAX_NAME_LENGTH) || 'Viewer',
    kind,
    avatarKey: String(profile.avatarKey || 'glyph-01').slice(0, 80),
    colorKey: String(profile.colorKey || 'ember').slice(0, 80),
    hasPin: profile.hasPin === true,
    isGuest: kind === 'guest',
    ...(typeof profile.guestDeviceId === 'string' ? { guestDeviceId: profile.guestDeviceId.slice(0, 128) } : {}),
    sortOrder: safeNumber(profile.sortOrder),
    createdAt: safeNumber(profile.createdAt, Date.now()),
    updatedAt: safeNumber(profile.updatedAt, Date.now()),
    ...(profile.lastUsedAt === undefined ? {} : { lastUsedAt: safeNumber(profile.lastUsedAt) }),
  };
}

/** @template T @param {unknown} value @returns {T[]} */
function normalizeCarrierArray(value) {
  return Array.isArray(value) ? value.filter((item) => item && typeof item === 'object').map((item) => ({ ...item })) : [];
}

/** @param {Record<string, unknown>} value @returns {import('@loom-media-server/video-contracts').ProfilePreferences} */
function canonicalPreferencesInput(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error('Profile preferences must be an object.'), { status: 400, code: 'invalid_request' });
  }
  const allowed = new Set(['themeMode','themeColor','showProviderRatingBadges','sidebarNavOrder','autoplayNextEnabled','skipBackSeconds','skipForwardSeconds','rewindOnResumeSeconds']);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    throw Object.assign(new Error('Profile preferences contain an unsupported field.'), { status: 400, code: 'invalid_request' });
  }
  /** @type {import('@loom-media-server/video-contracts').ProfilePreferences} */
  const result = {};
  if (value.themeMode !== undefined) {
    if (value.themeMode !== 'dark' && value.themeMode !== 'light') throw Object.assign(new Error('themeMode is invalid.'), { status: 400, code: 'invalid_request' });
    result.themeMode = value.themeMode;
  }
  if (value.themeColor !== undefined) {
    if (value.themeColor !== 'orange' && value.themeColor !== 'yellow' && value.themeColor !== 'red' && value.themeColor !== 'blue' && value.themeColor !== 'twitch') throw Object.assign(new Error('themeColor is invalid.'), { status: 400, code: 'invalid_request' });
    result.themeColor = value.themeColor;
  }
  for (const key of /** @type {const} */ (['showProviderRatingBadges','autoplayNextEnabled'])) {
    if (value[key] !== undefined) {
      if (typeof value[key] !== 'boolean') throw Object.assign(new Error(`${key} must be boolean.`), { status: 400, code: 'invalid_request' });
      result[key] = value[key];
    }
  }
  if (value.sidebarNavOrder !== undefined) {
    if (!Array.isArray(value.sidebarNavOrder) || value.sidebarNavOrder.length > 32
      || value.sidebarNavOrder.some((entry) => typeof entry !== 'string' || !entry.trim() || entry.length > 64)) {
      throw Object.assign(new Error('sidebarNavOrder is invalid.'), { status: 400, code: 'invalid_request' });
    }
    result.sidebarNavOrder = [...new Set(value.sidebarNavOrder)];
  }
  for (const key of /** @type {const} */ (['skipBackSeconds','skipForwardSeconds','rewindOnResumeSeconds'])) {
    if (value[key] !== undefined) {
      if (typeof value[key] !== 'number' || !Number.isSafeInteger(value[key]) || value[key] < 0 || value[key] > (key === 'rewindOnResumeSeconds' ? 30 : 600)) {
        throw Object.assign(new Error(`${key} is invalid.`), { status: 400, code: 'invalid_request' });
      }
      result[key] = value[key];
    }
  }
  return result;
}

/** @param {Record<string, unknown>} value @returns {import('./server-state-types.js').TrackPreferences} */
function trackPreferencesInput(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some((key) => !['audio','subtitle'].includes(key))) {
    throw Object.assign(new Error('Track preferences are invalid.'), { status: 400, code: 'invalid_request' });
  }
  /** @type {import('./server-state-types.js').TrackPreferences} */
  const result = {};
  for (const kind of /** @type {const} */ (['audio','subtitle'])) {
    const preference = value[kind];
    if (preference === undefined) continue;
    if (!isRecord(preference) || Array.isArray(preference)
      || Object.keys(preference).some((key) => !['enabled','trackId','index','language','title','codec','forced'].includes(key))
      || typeof preference.enabled !== 'boolean'
      || (preference.index !== undefined && (typeof preference.index !== 'number' || !Number.isSafeInteger(preference.index) || preference.index < 0))
      || ['trackId','language','title','codec'].some((key) => preference[key] !== undefined
        && (typeof preference[key] !== 'string' || preference[key].length > 128 || preference[key].includes('\u0000')))
      || (preference.forced !== undefined && typeof preference.forced !== 'boolean')) {
      throw Object.assign(new Error(`${kind} track preference is invalid.`), { status: 400, code: 'invalid_request' });
    }
    result[kind] = /** @type {import('@loom-media-server/video-contracts').TrackPreference} */ ({ ...preference, enabled: preference.enabled });
  }
  return result;
}

/** @param {unknown} raw @returns {import('./server-state-types.js').ClientState} */
export function normalizeHeadlessClientState(raw) {
  /** @type {import('./server-state-types.js').ClientState} */
  const state = {
    profiles: [], profileCredentials: [], assignments: [], selections: [], progress: [], history: [],
    profilePreferences: [], profileRestrictions: [], profileListEntries: [], trackPreferences: [],
  };
  if (!isRecord(raw)) return state;
  state.profiles = (Array.isArray(raw.profiles) ? raw.profiles : [])
    .filter((profile) => profile && typeof profile.id === 'string')
    .map(normalizeProfile).slice(0, MAX_PROFILES);
  const profileIds = new Set(state.profiles.map((profile) => profile.id));

  if (Array.isArray(raw.assignments)) {
    state.assignments = raw.assignments
      .filter((item) => item && profileIds.has(item.profileId) && typeof item.accountId === 'string')
      .map((item) => ({
        profileId: item.profileId.slice(0, 128), accountId: item.accountId.slice(0, 128),
        access: assignmentAccess(item.access), createdAt: safeNumber(item.createdAt, Date.now()),
      }));
  }
  const assigned = new Set(state.assignments.map((item) => item.profileId));
  for (const source of Array.isArray(raw.profiles) ? raw.profiles : []) {
    if (!profileIds.has(source?.id) || assigned.has(source.id) || typeof source.ownerId !== 'string') continue;
    state.assignments.push({ profileId: source.id, accountId: source.ownerId.slice(0, 128), access: 'manage', createdAt: safeNumber(source.createdAt, Date.now()) });
  }
  state.assignments = [...new Map(state.assignments.map((item) => [`${item.profileId}\u0000${item.accountId}`, item])).values()];

  if (Array.isArray(raw.selections)) {
    state.selections = raw.selections.filter((item) => item && typeof item.accountId === 'string').map((item) => ({
      accountId: item.accountId.slice(0, 128), deviceId: String(item.deviceId || `account:${item.accountId}`).slice(0, 128),
      profileId: typeof item.profileId === 'string' ? item.profileId.slice(0, 128) : null,
      revision: safeNumber(item.revision), automaticSignIn: item.automaticSignIn === true,
      ...(item.selectedAt === undefined ? {} : { selectedAt: safeNumber(item.selectedAt) }),
    }));
  } else if (raw.selections && typeof raw.selections === 'object') {
    state.selections = Object.entries(raw.selections).filter((entry) => typeof entry[1] === 'string').map(([accountId, profileId]) => ({
      accountId: accountId.slice(0, 128), deviceId: `account:${accountId}`.slice(0, 128), profileId: /** @type {string} */ (profileId).slice(0, 128),
      revision: 0, automaticSignIn: false, selectedAt: Date.now(),
    }));
  }

  if (Array.isArray(raw.progress)) {
    state.progress = raw.progress.filter((item) => item && typeof item.profileId === 'string' && typeof item.mediaId === 'string').map((item) => ({
      profileId: item.profileId.slice(0, 128), mediaId: item.mediaId.slice(0, 128),
      positionSeconds: safeNumber(item.positionSeconds ?? item.position), durationSeconds: safeNumber(item.durationSeconds ?? item.duration),
      watched: item.watched === true, updatedAt: safeNumber(item.updatedAt, Date.now()),
    })).slice(0, MAX_PROGRESS * MAX_PROFILES);
  } else if (raw.progress && typeof raw.progress === 'object') {
    for (const [profileId, entries] of Object.entries(raw.progress)) {
      if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
      for (const [mediaId, item] of Object.entries(entries).slice(0, MAX_PROGRESS)) {
        if (!isRecord(item)) continue;
        state.progress.push({ profileId: profileId.slice(0, 128), mediaId: mediaId.slice(0, 128),
          positionSeconds: safeNumber(item.position), durationSeconds: safeNumber(item.duration),
          watched: item.watched === true, updatedAt: safeNumber(item.updatedAt, Date.now()) });
      }
    }
  }
  state.profileCredentials = /** @type {import('./server-state-types.js').ClientState['profileCredentials']} */ (normalizeCarrierArray(raw.profileCredentials)).filter((item) => profileIds.has(item.profileId));
  state.profilePreferences = /** @type {import('./server-state-types.js').ClientState['profilePreferences']} */ (normalizeCarrierArray(raw.profilePreferences)).filter((item) => profileIds.has(item.profileId));
  state.profileRestrictions = /** @type {import('./server-state-types.js').ClientState['profileRestrictions']} */ (normalizeCarrierArray(raw.profileRestrictions)).filter((item) => profileIds.has(item.profileId));
  state.profileListEntries = /** @type {import('./server-state-types.js').ClientState['profileListEntries']} */ (normalizeCarrierArray(raw.profileListEntries)).filter((item) => profileIds.has(item.profileId));
  state.trackPreferences = /** @type {import('./server-state-types.js').ClientState['trackPreferences']} */ (normalizeCarrierArray(raw.trackPreferences)).filter((item) => profileIds.has(item.profileId));
  state.history = /** @type {import('./server-state-types.js').ClientState['history']} */ (normalizeCarrierArray(raw.history)).filter((item) => profileIds.has(item.profileId));
  return state;
}

/** @param {import('./server-state-types.js').Profile} profile @returns {import('@loom-media-server/video-contracts').ViewingProfile} */
function publicProfile(profile) {
  return {
    id: profile.id, name: profile.name, kind: profile.kind,
    hasPin: profile.hasPin === true, avatarKey: profile.avatarKey,
    colorKey: profile.colorKey, sortOrder: profile.sortOrder, createdAt: profile.createdAt, updatedAt: profile.updatedAt,
    ...(profile.guestDeviceId ? { guestDeviceId: profile.guestDeviceId } : {}),
    ...(profile.lastUsedAt === undefined ? {} : { lastUsedAt: profile.lastUsedAt }),
  };
}

/** @param {import('./server-state-types.js').ClientState} state @returns {import('./server-state-types.js').LegacyClientSnapshot} */
function legacySnapshot(state) {
  const owners = new Map();
  for (const assignment of state.assignments) if (assignment.access === 'manage' && !owners.has(assignment.profileId)) owners.set(assignment.profileId, assignment.accountId);
  /** @type {import('./server-state-types.js').LegacyClientSnapshot['progress']} */
  const progress = {};
  for (const item of state.progress) {
    progress[item.profileId] ||= {};
    progress[item.profileId][item.mediaId] = { position: item.positionSeconds, duration: item.durationSeconds, watched: item.watched, updatedAt: item.updatedAt };
  }
  /** @type {Record<string, string>} */
  const selections = {};
  for (const item of state.selections) if (item.profileId) selections[item.accountId] = item.profileId;
  return {
    profiles: state.profiles.map((profile) => ({ ...profile, ownerId: owners.get(profile.id) || '', type: legacyProfileType(profile.kind) })),
    assignments: state.assignments, progress, selections, history: state.history,
    profileCredentials: state.profileCredentials, profilePreferences: state.profilePreferences,
    profileRestrictions: state.profileRestrictions, profileListEntries: state.profileListEntries,
    trackPreferences: state.trackPreferences,
  };
}

/** @param {{ store: import('./server-state-types.js').StateStore; validateAccount?: (accountId: string) => Promise<boolean>; kdfLimiter?: ReturnType<typeof import('./kdf-admission.js').createKdfLimiter> }} options */
export function createHeadlessClientState({ store, validateAccount = async () => false, kdfLimiter = sharedKdfLimiter }) {
  if (!store) throw new Error('createHeadlessClientState requires the canonical state store.');
  /** @type {Map<string, {revision: number; expiresAt: number}>} */
  const unlockedSelections = new Map();
  /** @type {Map<string, {failures: number; blockedUntil: number; lastAttemptAt: number; generation: number}>} */
  const pinFailures = new Map();
  let pinFailureGeneration = 0;
  // PIN attempts per failure key that are between the lock check and
  // recording their result.
  /** @type {Map<string, number>} */
  const inFlightPins = new Map();
  /** @param {string} accountId @param {string} deviceId @param {string} profileId */
  const unlockKey = (accountId, deviceId, profileId) => `${accountId}\u0000${deviceId}\u0000${profileId}`;
  const prunePinState = () => {
    const current = Date.now();
    for (const [key, value] of unlockedSelections) if (value.expiresAt <= current) unlockedSelections.delete(key);
    for (const [key, value] of pinFailures) if (current - value.lastAttemptAt > 24 * 60 * 60 * 1000) pinFailures.delete(key);
    while (pinFailures.size > MAX_PIN_FAILURES) pinFailures.delete(/** @type {string} */ (pinFailures.keys().next().value));
  };
  /** @param {unknown} pin @param {import('./server-state-types.js').ProfileCredential | undefined} credential */
  const verifyPin = async (pin, credential) => {
    try {
      if (!/^\d{4}$/.test(String(pin || '')) || !credential) return false;
      const expected = Buffer.from(String(credential.pinHash || credential.hash || ''), 'base64');
      const salt = Buffer.from(String(credential.pinSalt || credential.salt || ''), 'base64');
      if (expected.length !== 32 || salt.length < 8) return false;
      const actual = await scrypt(String(pin), salt, 32, { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
      return actual.length === expected.length && timingSafeEqual(actual, expected);
    } catch { return false; }
  };
  /** @param {import('./server-state-types.js').ClientState} state @param {string} profileId @param {string} accountId @param {boolean} canSeeAll @returns {{ profile: import('./server-state-types.js').Profile; assignment: Pick<import('@loom-media-server/video-contracts').ProfileAssignment, 'access'> }} */
  const requireProfile = (state, profileId, accountId, canSeeAll) => {
    const profile = state.profiles.find((item) => item.id === profileId);
    if (!profile) throw Object.assign(new Error('Profile was not found.'), { status: 404, code: 'profile_not_found' });
    const assignment = canSeeAll ? { access: /** @type {const} */ ('manage') } : state.assignments.find((item) => item.profileId === profileId && item.accountId === accountId);
    if (!assignment) throw Object.assign(new Error('That profile is not available to this account.'), { status: 403, code: 'profile_forbidden' });
    return { profile, assignment };
  };

  /** @param {import('./server-state-types.js').ClientState} state @param {import('./server-state-types.js').Profile} profile @param {unknown} input @param {string} accountId */
  const updateRestrictions = (state, profile, input, accountId) => {
    const patch = profileRestrictionsInput(input);
    const current = state.profileRestrictions.find((item) => item.profileId === profile.id);
    const next = { ...(current || defaultProfileRestrictions(profile.id, profile.kind)), ...patch };
    profileRestrictionsInput({ country: next.country, maximumAge: next.maximumAge,
      allowUnrated: next.allowUnrated, allowedRootIds: next.allowedRootIds });
    if (profile.kind === 'child' && (next.maximumAge === null || !Number.isSafeInteger(next.maximumAge)
      || next.maximumAge < 0 || next.maximumAge > 18)) {
      throw Object.assign(new Error('A child profile requires a maximum age from 0 to 18.'), { status: 400, code: 'invalid_request' });
    }
    if (patch.allowedRootIds !== undefined && patch.allowedRootIds !== null) {
      const admin = store.readAdminState();
      const account = admin.owner?.id === accountId ? admin.owner : admin.users.find((item) => item.id === accountId);
      const knownRootIds = new Set(admin.roots.map((item) => item.id));
      if (patch.allowedRootIds.some((id) => !knownRootIds.has(id))) {
        throw Object.assign(new Error('Profile root access must use a current library root.'), { status: 400, code: 'invalid_request' });
      }
      if (!account || account.disabled || (admin.owner?.id !== accountId && account.rootIds !== null
        && patch.allowedRootIds.some((id) => !account.rootIds?.includes(id)))) {
        throw Object.assign(new Error('This account cannot grant access to those library roots.'), { status: 403, code: 'permission_denied' });
      }
    }
    const unchanged = current && current.country === next.country && current.maximumAge === next.maximumAge
      && current.allowUnrated === next.allowUnrated
      && JSON.stringify(current.allowedRootIds === null ? null : [...new Set(current.allowedRootIds)].sort())
        === JSON.stringify(next.allowedRootIds === null ? null : [...new Set(next.allowedRootIds)].sort());
    if (unchanged) return { restrictions: current, changed: false };
    next.revision = current ? current.revision + 1 : 1;
    if (current) state.profileRestrictions[state.profileRestrictions.indexOf(current)] = next;
    else state.profileRestrictions.push(next);
    return { restrictions: next, changed: true };
  };

  /** @param {string} profileId @param {boolean} [snapshot] @param {string} [onlyMediaId] @returns {import('./server-state-types.js').ProfileMediaAccess | null} */
  const profileMediaAccess = (profileId, snapshot = false, onlyMediaId = undefined) => {
    if (snapshot && store.createProfileMediaAccess) return store.createProfileMediaAccess(profileId, onlyMediaId);
    if (snapshot && store.readMeta?.('native_video_storage_version')) {
      throw Object.assign(new Error('Native source access rules are unavailable.'), { status: 503, code: 'policy_unavailable' });
    }
    if (store.profileAllowsMedia) return (mediaId, locator) => store.profileAllowsMedia(profileId, mediaId, locator);
    if (store.createProfileMediaAccess) return store.createProfileMediaAccess(profileId, onlyMediaId);
    if (store.readMeta?.('native_video_storage_version')) {
      throw Object.assign(new Error('Native folder access rules are unavailable.'), { status: 503, code: 'policy_unavailable' });
    }
    return null;
  };

  /** @param {import('./server-state-types.js').ClientState} state @param {string} accountId @param {import('./server-state-types.js').Profile} profile @param {Pick<import('@loom-media-server/video-contracts').ProfileAssignment, 'access'>} assignment @param {import('./server-state-types.js').ProfileMedia | undefined} media @param {{ deviceId: string; selectionRevision: number }} context @param {import('./server-state-types.js').ProfileMediaAccess | null} [mediaAccess] @returns {import('./server-state-types.js').PlaybackProfileContext} */
  const restrictedProfileContext = (state, accountId, profile, assignment, media, context, mediaAccess = profileMediaAccess(
    profile.id,
    media?.sourceLocator === undefined && Array.isArray(media?.sourceIds),
    // Bulk checkers supply their own snapshot. A missing item ID must never request the whole catalog.
    media ? media.id || '' : undefined,
  )) => {
    const restrictions = state.profileRestrictions.find((item) => item.profileId === profile.id) || null;
    if (profile.kind === 'child' && (!restrictions || !RESTRICTION_COUNTRIES.has(restrictions.country)
      || restrictions.maximumAge === null || !Number.isSafeInteger(restrictions.maximumAge)
      || restrictions.maximumAge < 0 || restrictions.maximumAge > 18 || typeof restrictions.allowUnrated !== 'boolean')) {
      throw Object.assign(new Error('The child profile has no enforceable restriction record.'), { status: 403, code: 'permission_denied' });
    }
    if (media && mediaAccess && !mediaAccess(media.id || '', media.sourceLocator)) {
      throw Object.assign(new Error('The active profile cannot access this folder.'), { status: 403, code: 'permission_denied' });
    }
    const mediaSources = media?.sourceLocator === undefined && Array.isArray(media?.sourceIds)
      ? mediaAccess?.projectSources?.(media.id || '', media.sourceIds) : undefined;
    if (mediaSources && !mediaSources.sourceIds.length) {
      throw Object.assign(new Error('The active profile cannot access these media sources.'), { status: 403, code: 'permission_denied' });
    }
    if (restrictions && media) {
      if (!mediaAccess && restrictions.allowedRootIds !== null
        && (!Array.isArray(restrictions.allowedRootIds) || !restrictions.allowedRootIds.includes(media.rootId ?? ''))) {
        throw Object.assign(new Error('The active profile cannot access this library root.'), { status: 403, code: 'permission_denied' });
      }
      const country = String(restrictions.country || '').toUpperCase();
      const ratingEntry = Object.entries(media.contentRatings || {}).find(([key]) => key.toUpperCase() === country)?.[1];
      const contentAge = Number(ratingEntry?.minimumAge ?? media.maximumAge ?? media.ageRating ?? (isRecord(media.localMetadata) ? media.localMetadata.maximumAge : undefined));
      const rated = Number.isFinite(contentAge) && contentAge >= 0;
      if (!rated && restrictions.allowUnrated === false) {
        throw Object.assign(new Error('The active profile does not allow unrated media.'), { status: 403, code: 'permission_denied' });
      }
      if (rated && typeof restrictions.maximumAge === 'number' && Number.isFinite(restrictions.maximumAge) && contentAge > restrictions.maximumAge) {
        throw Object.assign(new Error('The active profile age limit excludes this media.'), { status: 403, code: 'permission_denied' });
      }
    }
    return {
      profile: publicProfile(profile), profileId: profile.id,
      assignmentAccess: assignment.access,
      restrictions: restrictions ? { ...restrictions } : null,
      ...(mediaSources ? { mediaSources } : {}),
      ...context,
    };
  };

  /** @param {import('./server-state-types.js').ClientState} state @param {string} accountId @param {string | undefined} deviceId @param {import('./server-state-types.js').ProfileMedia | undefined} media @param {import('./server-state-types.js').ProfileMediaAccess | null} [mediaAccess] */
  const playbackContext = (state, accountId, deviceId, media, mediaAccess) => {
    const normalizedDeviceId = String(deviceId || `account:${accountId}`).slice(0, 128);
    const selection = state.selections.find((item) => item.accountId === accountId && item.deviceId === normalizedDeviceId);
    if (!selection?.profileId) throw Object.assign(new Error('Select a viewing profile before playback.'), { status: 409, code: 'profile_required' });
    const profile = state.profiles.find((item) => item.id === selection.profileId);
    const assignment = state.assignments.find((item) => item.profileId === selection.profileId && item.accountId === accountId);
    if (!profile || !assignment) throw Object.assign(new Error('The active profile selection is no longer authorized.'), { status: 409, code: 'stale_profile_selection' });
    if (profile.hasPin) {
      prunePinState();
      const unlocked = unlockedSelections.get(unlockKey(accountId, normalizedDeviceId, profile.id));
      if (!unlocked || unlocked.revision !== selection.revision || unlocked.expiresAt <= Date.now()) {
        throw Object.assign(new Error('The active profile is locked.'), { status: 403, code: 'profile_locked' });
      }
    }
    return restrictedProfileContext(state, accountId, profile, assignment, media, {
      deviceId: normalizedDeviceId, selectionRevision: selection.revision,
    }, mediaAccess);
  };

  /** @param {import('./server-state-types.js').ClientState} state @param {string} accountId @param {string} profileId @param {import('./server-state-types.js').ProfileMedia | undefined} media @param {string | undefined} deviceId @param {import('./server-state-types.js').ProfileMediaAccess | null} [mediaAccess] */
  const scopedContext = (state, accountId, profileId, media, deviceId, mediaAccess) => {
    const { profile, assignment } = requireProfile(state, profileId, accountId, false);
    const restrictions = state.profileRestrictions.find((item) => item.profileId === profile.id) || null;
    return restrictedProfileContext(state, accountId, profile, assignment, media, {
      deviceId: String(deviceId || `invitation:${profileId}`).slice(0, 128),
      selectionRevision: Number(restrictions?.revision || 0),
    }, mediaAccess);
  };


  return {
    async ready() {},
    async repairChildProfileRestrictions() {
      const before = store.readClientState();
      if (!before.profiles.some((profile) => profile.kind === 'child'
        && !before.profileRestrictions.some((item) => item.profileId === profile.id))) return [];
      return store.mutateClientState((state) => {
        const repairedIds = [];
        for (const profile of state.profiles) if (ensureChildProfileRestrictions(state, profile)) {
          invalidateProfileSelections(state, profile.id);
          repairedIds.push(profile.id);
        }
        return repairedIds;
      });
    },
    async exportState() { return legacySnapshot(store.readClientState({ complete: true })); },
    /** @param {unknown} raw */
    async importState(raw) {
      const normalized = normalizeHeadlessClientState(raw);
      for (const profile of normalized.profiles) if (ensureChildProfileRestrictions(normalized, profile)) {
        invalidateProfileSelections(normalized, profile.id);
      }
      unlockedSelections.clear();
      pinFailures.clear();
      store.replaceClientState(normalized);
      return legacySnapshot(normalized);
    },
    /** @param {string} accountId */
    async listProfiles(accountId, canSeeAll = false) {
      const state = store.readClientState();
      const allowed = canSeeAll ? null : new Set(state.assignments.filter((item) => item.accountId === accountId).map((item) => item.profileId));
      return state.profiles.filter((profile) => !allowed || allowed.has(profile.id)).map(publicProfile);
    },
    /** @param {import('./server-state-types.js').ProfileInput} input @param {string} accountId */
    async createProfile(input, accountId) {
      return store.mutateClientState((state) => {
        if (state.profiles.length >= MAX_PROFILES || state.assignments.filter((item) => item.accountId === accountId && item.access === 'manage').length >= 10) {
          throw Object.assign(new Error('The server has reached its profile limit.'), { status: 400, code: 'profile_limit' });
        }
        const name = String(input.name || '').trim().slice(0, MAX_NAME_LENGTH);
        if (!name) throw Object.assign(new Error('Profile name is required.'), { status: 400, code: 'profile_name_required' });
        const now = Date.now();
        const kind = profileKindInput(input);
        const profile = { id: randomUUID(), name, kind, avatarKey: String(input.avatarKey || 'glyph-01').slice(0, 80),
          colorKey: String(input.colorKey || 'ember').slice(0, 80), hasPin: false, isGuest: kind === 'guest',
          sortOrder: state.profiles.length, createdAt: now, updatedAt: now };
        ensureChildProfileRestrictions(state, profile);
        if (input.restrictions !== undefined) updateRestrictions(state, profile, input.restrictions, accountId);
        state.profiles.push(profile);
        state.assignments.push({ profileId: profile.id, accountId, access: 'manage', createdAt: now });
        if (!state.selections.some((item) => item.accountId === accountId)) state.selections.push({ accountId, deviceId: `account:${accountId}`, profileId: profile.id, revision: 0, automaticSignIn: false, selectedAt: now });
        return publicProfile(profile);
      });
    },
    /** @param {string} profileId @param {import('./server-state-types.js').ProfileInput} input @param {string} accountId */
    async updateProfile(profileId, input, accountId, canSeeAll = false) {
      return store.mutateClientState((state) => {
        const { profile, assignment } = requireProfile(state, profileId, accountId, canSeeAll);
        if (assignment.access !== 'manage') throw Object.assign(new Error('That account cannot manage this profile.'), { status: 403, code: 'profile_forbidden' });
        const previousKind = profile.kind;
        if (input.name !== undefined) {
          const name = String(input.name || '').trim().slice(0, MAX_NAME_LENGTH);
          if (!name) throw Object.assign(new Error('Profile name is required.'), { status: 400, code: 'profile_name_required' });
          profile.name = name;
        }
        if (input.kind !== undefined || input.type !== undefined) {
          const nextKind = profileKindInput(input,profile.kind);
          if (store.readMeta?.('native_owner_profile') === profileId && nextKind !== 'adult') {
            throw Object.assign(new Error('The desktop owner must remain an adult profile.'),{status:409,code:'conflict'});
          }
          profile.kind = nextKind;
        }
        const ensuredRestrictions = ensureChildProfileRestrictions(state, profile, previousKind !== profile.kind);
        const releasedChildLimits = previousKind === 'child' && profile.kind !== 'child'
          && releaseChildAgeLimits(state, profile.id);
        const restrictionsChanged = input.restrictions === undefined ? false
          : updateRestrictions(state, profile, input.restrictions, accountId).changed;
        if (previousKind !== profile.kind || ensuredRestrictions || releasedChildLimits || restrictionsChanged) invalidateProfileSelections(state, profile.id);
        if (input.avatarKey !== undefined) profile.avatarKey = String(input.avatarKey || '').trim().slice(0, 80);
        if (input.colorKey !== undefined) profile.colorKey = String(input.colorKey || '').trim().slice(0, 80);
        profile.updatedAt = Date.now();
        return publicProfile(profile);
      });
    },
    /** @param {string} profileId @param {string} accountId */
    async getProfileRestrictions(profileId, accountId, canSeeAll = false) {
      const state = store.readClientState();
      requireProfile(state, profileId, accountId, canSeeAll);
      const restrictions = state.profileRestrictions.find((item) => item.profileId === profileId);
      return restrictions ? { ...restrictions, allowedRootIds: restrictions.allowedRootIds === null ? null : [...restrictions.allowedRootIds] } : null;
    },
    /** @param {string} profileId @param {unknown} input @param {string} accountId */
    async saveProfileRestrictions(profileId, input, accountId, canSeeAll = false) {
      return store.mutateClientState((state) => {
        const { profile, assignment } = requireProfile(state, profileId, accountId, canSeeAll);
        if (assignment.access !== 'manage') throw Object.assign(new Error('That account cannot manage this profile.'), { status: 403, code: 'profile_forbidden' });
        const result = updateRestrictions(state, profile, input, accountId);
        if (result.changed) invalidateProfileSelections(state, profileId);
        return { ...result.restrictions, allowedRootIds: result.restrictions.allowedRootIds === null ? null : [...result.restrictions.allowedRootIds] };
      });
    },
    /** @param {string} profileId @param {string} accountId */
    async removeProfile(profileId, accountId, canSeeAll = false) {
      if (store.readMeta?.('native_owner_profile') === profileId) throw Object.assign(new Error('Reset the desktop owner through the desktop application.'),{status:409,code:'conflict'});
      const removed = store.mutateClientState((state) => {
        const { assignment } = requireProfile(state, profileId, accountId, canSeeAll);
        if (assignment.access !== 'manage') throw Object.assign(new Error('That account cannot manage this profile.'), { status: 403, code: 'profile_forbidden' });
        if (state.profiles.length <= 1) throw Object.assign(new Error('The last viewing profile cannot be removed.'), { status: 409, code: 'conflict' });
        state.profiles = state.profiles.filter((item) => item.id !== profileId);
        state.profileCredentials = state.profileCredentials.filter((item) => item.profileId !== profileId);
        state.assignments = state.assignments.filter((item) => item.profileId !== profileId);
        state.progress = state.progress.filter((item) => item.profileId !== profileId);
        state.history = state.history.filter((item) => item.profileId !== profileId);
        state.profilePreferences = state.profilePreferences.filter((item) => item.profileId !== profileId);
        state.profileRestrictions = state.profileRestrictions.filter((item) => item.profileId !== profileId);
        state.profileListEntries = state.profileListEntries.filter((item) => item.profileId !== profileId);
        state.trackPreferences = state.trackPreferences.filter((item) => item.profileId !== profileId);
        for (const selection of state.selections) if (selection.profileId === profileId) {
          selection.profileId = null;
          selection.automaticSignIn = false;
          selection.revision += 1;
          selection.selectedAt = Date.now();
        }
        return true;
      });
      const suffix = `\u0000${profileId}`;
      for (const key of unlockedSelections.keys()) if (key.endsWith(suffix)) unlockedSelections.delete(key);
      for (const key of pinFailures.keys()) if (key.endsWith(suffix)) pinFailures.delete(key);
      return removed;
    },
    /** @param {string} profileId @param {unknown} pin @param {string} accountId */
    async updateProfilePin(profileId, pin, accountId, canSeeAll = false) {
      const before = store.readClientState();
      const { profile, assignment } = requireProfile(before, profileId, accountId, canSeeAll);
      if (assignment.access !== 'manage') throw Object.assign(new Error('That account cannot manage this profile.'), { status: 403, code: 'profile_forbidden' });
      if (profile.kind === 'guest') throw Object.assign(new Error('Guest profiles cannot have a PIN.'), { status: 409, code: 'conflict' });
      const remove = pin === null || pin === undefined || pin === '';
      if (!remove && !/^\d{4}$/.test(String(pin))) throw Object.assign(new Error('A profile PIN must contain exactly four digits.'), { status: 400, code: 'invalid_request' });
      /** @type {import('./server-state-types.js').ProfileCredential | null} */
      let credential = null;
      if (!remove) {
        const salt = randomBytes(16);
        const hash = await scrypt(String(pin), salt, 32, { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
        credential = { profileId, pinSalt: salt.toString('base64'), pinHash: hash.toString('base64'), pinAlgorithm: 'scrypt', updatedAt: Date.now() };
      }
      const result = store.mutateClientState((state) => {
        const { profile: current, assignment: currentAssignment } = requireProfile(state, profileId, accountId, canSeeAll);
        if (currentAssignment.access !== 'manage') throw Object.assign(new Error('That account cannot manage this profile.'), { status: 403, code: 'profile_forbidden' });
        state.profileCredentials = state.profileCredentials.filter((item) => item.profileId !== profileId);
        if (credential) state.profileCredentials.push(credential);
        current.hasPin = Boolean(credential);
        current.updatedAt = Date.now();
        for (const selection of state.selections) if (selection.profileId === profileId) {
          selection.automaticSignIn = false;
          selection.revision += 1;
        }
        return publicProfile(current);
      });
      const suffix = `\u0000${profileId}`;
      for (const key of unlockedSelections.keys()) if (key.endsWith(suffix)) unlockedSelections.delete(key);
      for (const key of pinFailures.keys()) if (key.endsWith(suffix)) pinFailures.delete(key);
      return result;
    },
    /** @param {string} profileId @param {string} accountId @param {boolean | undefined} _canSeeAll @param {string | undefined} [deviceId] @param {unknown} [pin] */
    async selectProfile(profileId, accountId, _canSeeAll, deviceId = undefined, pin = undefined, address = '') {
      const normalizedDeviceId = String(deviceId || `account:${accountId}`).slice(0, 128);
      const before = store.readClientState();
      const { profile } = requireProfile(before, profileId, accountId, false);
      /** @type {string | null | undefined} */
      let verifiedPinHash;
      if (profile.hasPin) {
        prunePinState();
        const remoteAddress = String(address || 'unknown').slice(0, 128);
        const failureKeys = [
          `account\u0000${accountId}\u0000${profileId}`,
          `address\u0000${remoteAddress}\u0000${profileId}`,
          `device\u0000${accountId}\u0000${normalizedDeviceId}\u0000${profileId}`,
        ];
        const failureStates = failureKeys.map((key) => pinFailures.get(key)).filter((entry) => entry !== undefined);
        const attemptStartedAt = Date.now();
        const failuresBeforeAttempt = pinFailureGeneration;
        const blockedUntil = Math.max(0, ...failureStates.map((entry) => entry.blockedUntil));
        if (blockedUntil > attemptStartedAt) throw Object.assign(new Error('That PIN could not be accepted.'), {
          status: 429, code: 'profile_locked', retryAfter: Math.max(1, Math.ceil((blockedUntil - attemptStartedAt) / 1000)),
        });
        // Reserve the remaining free attempts. After a cooldown, admit one
        // retry while retaining the failures that determine its next delay.
        const failuresSoFar = Math.max(0, ...failureStates.map((entry) => entry.failures));
        const inFlight = Math.max(0, ...failureKeys.map((key) => inFlightPins.get(key) || 0));
        const availableAttempts = Math.max(1, FREE_PIN_ATTEMPTS - failuresSoFar);
        if (inFlight >= availableAttempts) throw Object.assign(new Error('Another PIN attempt is still being checked. Try again shortly.'), {
          status: 429, code: 'pin_in_progress', retryAfter: 1,
        });
        for (const key of failureKeys) inFlightPins.set(key, (inFlightPins.get(key) || 0) + 1);
        const credential = before.profileCredentials.find((item) => item.profileId === profileId);
        let accepted;
        try {
          accepted = await kdfLimiter.run(() => verifyPin(pin, credential));
        } finally {
          for (const key of failureKeys) {
            const remaining = (inFlightPins.get(key) || 1) - 1;
            if (remaining > 0) inFlightPins.set(key, remaining); else inFlightPins.delete(key);
          }
        }
        if (!accepted) {
          // Count from the current state, not the pre-check snapshot, so
          // concurrent failures each add one.
          const current = Date.now();
          const failures = Math.max(0, ...failureKeys.map((key) => pinFailures.get(key)?.failures || 0)) + 1;
          const delayMs = failures < FREE_PIN_ATTEMPTS ? 0 : Math.min(15 * 60 * 1000, 30_000 * 2 ** (failures - FREE_PIN_ATTEMPTS));
          const generation = ++pinFailureGeneration;
          for (const key of failureKeys) pinFailures.set(key, { failures, blockedUntil: current + delayMs, lastAttemptAt: current, generation });
          throw Object.assign(new Error('That PIN could not be accepted.'), {
            status: delayMs ? 429 : 403, code: 'profile_locked', ...(delayMs ? { retryAfter: Math.ceil(delayMs / 1000) } : {}),
          });
        }
        // Clear only failures recorded before this attempt began; a failure
        // that finished while this one was being checked still counts.
        for (const key of failureKeys) {
          if ((pinFailures.get(key)?.generation ?? 0) <= failuresBeforeAttempt) pinFailures.delete(key);
        }
        verifiedPinHash = credential?.pinHash ?? null;
      }
      let selectedRevision = 0;
      const selected = store.mutateClientState((state) => {
        const { profile } = requireProfile(state, profileId, accountId, false);
        // The PIN may have changed or been removed while it was being checked.
        if (verifiedPinHash !== undefined
          && state.profileCredentials.find((item) => item.profileId === profileId)?.pinHash !== verifiedPinHash) {
          throw Object.assign(new Error('The profile PIN changed. Enter the new PIN.'), { status: 409, code: 'profile_pin_changed' });
        }
        const existing = state.selections.find((item) => item.accountId === accountId && item.deviceId === normalizedDeviceId);
        if (existing) { existing.profileId = profileId; existing.revision += 1; existing.selectedAt = Date.now(); }
        else state.selections.push({ accountId, deviceId: normalizedDeviceId, profileId, revision: 0, automaticSignIn: false, selectedAt: Date.now() });
        selectedRevision = existing?.revision || 0;
        return publicProfile(profile);
      });
      if (profile.hasPin) unlockedSelections.set(unlockKey(accountId, normalizedDeviceId, profileId), {
        revision: selectedRevision, expiresAt: Date.now() + PROFILE_UNLOCK_TTL_MS,
      });
      return selected;
    },
    /** @param {string} accountId @param {string | undefined} deviceId @param {import('./server-state-types.js').ProfileMedia | undefined} [media] */
    async requireActivePlaybackProfile(accountId, deviceId, media = undefined) {
      return playbackContext(store.readClientState(), accountId, deviceId, media);
    },
    /** @param {string} accountId @param {string} profileId @param {import('./server-state-types.js').ProfileMedia | undefined} [media] @param {string | undefined} [deviceId] */
    async requireScopedProfile(accountId, profileId, media = undefined, deviceId = undefined) {
      return scopedContext(store.readClientState(), accountId, profileId, media, deviceId);
    },
    /**
     * Check many items against the active profile with one client-state read.
     * The returned function applies the same rules as requireActivePlaybackProfile.
     * @param {string} accountId @param {string | undefined} deviceId
     */
    async activePlaybackProfileChecker(accountId, deviceId) {
      const state = store.readClientState();
      const context = playbackContext(state, accountId, deviceId, undefined);
      const mediaAccess = profileMediaAccess(context.profileId, true);
      /** @param {import('./server-state-types.js').ProfileMedia} media */
      return (media) => playbackContext(state, accountId, deviceId, media, mediaAccess);
    },
    /**
     * Check many items against an invitation's profile with one client-state read.
     * @param {string} accountId @param {string} profileId @param {string | undefined} [deviceId]
     */
    async scopedProfileChecker(accountId, profileId, deviceId = undefined) {
      const state = store.readClientState();
      scopedContext(state, accountId, profileId, undefined, deviceId);
      const mediaAccess = profileMediaAccess(profileId, true);
      /** @param {import('./server-state-types.js').ProfileMedia} media */
      return (media) => scopedContext(state, accountId, profileId, media, deviceId, mediaAccess);
    },
    /** @param {string} accountId @param {string | undefined} deviceId */
    async getActiveProfileState(accountId, deviceId) {
      prunePinState();
      const state = store.readClientState();
      const normalizedDeviceId = String(deviceId || `account:${accountId}`).slice(0, 128);
      const selection = state.selections.find((item) => item.accountId === accountId && item.deviceId === normalizedDeviceId);
      const profile = selection?.profileId ? state.profiles.find((item) => item.id === selection.profileId) : null;
      const unlocked = profile?.hasPin
        ? unlockedSelections.get(unlockKey(accountId, normalizedDeviceId, profile.id))
        : null;
      return {
        profileId: profile?.id || null,
        profile: profile ? publicProfile(profile) : null,
        selectionRevision: selection?.revision || 0,
        automaticSignIn: selection?.automaticSignIn === true,
        locked: Boolean(profile?.hasPin && (!unlocked || unlocked.revision !== selection?.revision || unlocked.expiresAt <= Date.now())),
      };
    },
    /** @param {string} accountId @param {string | undefined} deviceId */
    async lockActiveProfile(accountId, deviceId) {
      const normalizedDeviceId = String(deviceId || `account:${accountId}`).slice(0, 128);
      const state = store.readClientState();
      const selection = state.selections.find((item) => item.accountId === accountId && item.deviceId === normalizedDeviceId);
      if (selection?.profileId) unlockedSelections.delete(unlockKey(accountId, normalizedDeviceId, selection.profileId));
      if (selection) store.mutateClientState((next) => {
        const current = next.selections.find((item) => item.accountId === accountId && item.deviceId === normalizedDeviceId);
        if (current) current.revision += 1;
      });
      return this.getActiveProfileState(accountId, normalizedDeviceId);
    },
    /** @param {string} accountId @param {string | undefined} deviceId */
    async clearActiveProfile(accountId, deviceId) {
      const normalizedDeviceId = String(deviceId || `account:${accountId}`).slice(0, 128);
      const before = store.readClientState().selections.find((item) => item.accountId === accountId && item.deviceId === normalizedDeviceId);
      if (before?.profileId) unlockedSelections.delete(unlockKey(accountId, normalizedDeviceId, before.profileId));
      store.mutateClientState((state) => {
        const selection = state.selections.find((item) => item.accountId === accountId && item.deviceId === normalizedDeviceId);
        if (!selection) return;
        selection.profileId = null;
        selection.automaticSignIn = false;
        selection.revision += 1;
        selection.selectedAt = Date.now();
      });
      return this.getActiveProfileState(accountId, normalizedDeviceId);
    },
    /** @param {string} accountId @param {string | undefined} deviceId @param {boolean} enabled */
    async setAutomaticSignIn(accountId, deviceId, enabled) {
      const normalizedDeviceId = String(deviceId || `account:${accountId}`).slice(0, 128);
      store.mutateClientState((state) => {
        const selection = state.selections.find((item) => item.accountId === accountId && item.deviceId === normalizedDeviceId);
        if (!selection) throw Object.assign(new Error('Select a profile first.'), { status: 409, code: 'profile_required' });
        const profile = selection.profileId ? state.profiles.find((item) => item.id === selection.profileId) : null;
        if (enabled === true && (!profile || profile.hasPin || profile.kind === 'guest')) {
          throw Object.assign(new Error('Automatic sign-in requires an unlocked non-guest profile without a PIN.'), { status: 409, code: 'conflict' });
        }
        selection.automaticSignIn = enabled === true;
        selection.revision += 1;
      });
      return this.getActiveProfileState(accountId, normalizedDeviceId);
    },
    /** @param {string} accountId @param {string | undefined} deviceId @param {unknown} revision */
    async assertSelectionRevision(accountId, deviceId, revision) {
      const active = await this.getActiveProfileState(accountId, deviceId);
      if (!Number.isSafeInteger(Number(revision)) || Number(revision) !== active.selectionRevision) {
        throw Object.assign(new Error('The profile selection changed.'), { status: 409, code: 'stale_profile_selection' });
      }
      return active;
    },
    /** @param {string} profileId @param {string} accountId */
    async getProfilePreferences(profileId, accountId, canSeeAll = false) {
      const state = store.readClientState();
      requireProfile(state, profileId, accountId, canSeeAll);
      return { ...(state.profilePreferences.find((item) => item.profileId === profileId)?.preferences || {}) };
    },
    /** @param {string} profileId @param {Record<string, unknown>} preferences @param {string} accountId */
    async saveProfilePreferences(profileId, preferences, accountId, canSeeAll = false) {
      return store.mutateClientState((state) => {
        requireProfile(state, profileId, accountId, canSeeAll);
        const index = state.profilePreferences.findIndex((item) => item.profileId === profileId);
        const current = index >= 0 ? state.profilePreferences[index].preferences : {};
        const next = { profileId, preferences: { ...current, ...canonicalPreferencesInput(preferences) }, updatedAt: Date.now() };
        if (index >= 0) state.profilePreferences[index] = next; else state.profilePreferences.push(next);
        return { ...next.preferences };
      });
    },
    /** @param {string} profileId @param {string | undefined} kind @param {string} accountId */
    async getProfileLists(profileId, kind, accountId, canSeeAll = false) {
      const state = store.readClientState();
      requireProfile(state, profileId, accountId, canSeeAll);
      if (kind && !['watchlist', 'favorite', 'watched'].includes(kind)) throw Object.assign(new Error('The profile list kind is invalid.'), { status: 400, code: 'invalid_request' });
      return state.profileListEntries.filter((item) => item.profileId === profileId && (!kind || item.kind === kind)).map((item) => ({ ...item }));
    },
    /** @param {string} profileId @param {string} mediaId @param {string} kind @param {boolean} enabled @param {string} accountId */
    async setProfileListEntry(profileId, mediaId, kind, enabled, accountId, canSeeAll = false) {
      if (kind !== 'watchlist' && kind !== 'favorite' && kind !== 'watched') throw Object.assign(new Error('The profile list kind is invalid.'), { status: 400, code: 'invalid_request' });
      return store.mutateClientState((state) => {
        requireProfile(state, profileId, accountId, canSeeAll);
        state.profileListEntries = state.profileListEntries.filter((item) => !(item.profileId === profileId && item.mediaId === mediaId && item.kind === kind));
        if (enabled) state.profileListEntries.push({ profileId, mediaId: String(mediaId).slice(0, 128), kind, createdAt: Date.now() });
        return state.profileListEntries.filter((item) => item.profileId === profileId).map((item) => ({ ...item }));
      });
    },
    /** @param {string} profileId @param {string} scope @param {string} accountId */
    async getTrackPreferences(profileId, scope, accountId, canSeeAll = false) {
      const state = store.readClientState();
      requireProfile(state, profileId, accountId, canSeeAll);
      const item = state.trackPreferences.find((entry) => entry.profileId === profileId && entry.scope === scope);
      if (!item) return {};
      /** @type {Partial<import('./server-state-types.js').StoredTrackPreferences>} */
      const { preferences, ...canonical } = item;
      delete canonical.profileId;
      delete canonical.scope;
      delete canonical.updatedAt;
      return { ...(preferences || canonical) };
    },
    /** @param {string} profileId @param {string} scope @param {Record<string, unknown>} preferences @param {string} accountId */
    async saveTrackPreferences(profileId, scope, preferences, accountId, canSeeAll = false) {
      return store.mutateClientState((state) => {
        requireProfile(state, profileId, accountId, canSeeAll);
        const normalizedScope = String(scope || '').trim().slice(0, 128);
        if (!normalizedScope) throw Object.assign(new Error('Track preference scope is required.'), { status: 400, code: 'invalid_request' });
        const saved = trackPreferencesInput(preferences);
        const next = { profileId, scope: normalizedScope, ...saved, updatedAt: Date.now() };
        const index = state.trackPreferences.findIndex((item) => item.profileId === profileId && item.scope === next.scope);
        if (index >= 0) state.trackPreferences[index] = next; else state.trackPreferences.push(next);
        return saved;
      });
    },
    /** @param {string | undefined} deviceId */
    async revokeDeviceAccess(deviceId) {
      const marker = `\u0000${String(deviceId)}\u0000`;
      for (const key of unlockedSelections.keys()) if (key.includes(marker)) unlockedSelections.delete(key);
      for (const key of pinFailures.keys()) if (key.includes(marker)) pinFailures.delete(key);
      return true;
    },
    async revokeAllAccess() {
      unlockedSelections.clear();
      pinFailures.clear();
      return true;
    },
    /** @param {string} profileId @param {string} accountId */
    async listProfileAssignments(profileId, accountId, canSeeAll = false) {
      const state = store.readClientState();
      const { assignment } = requireProfile(state, profileId, accountId, canSeeAll);
      if (assignment.access !== 'manage') throw Object.assign(new Error('That account cannot manage this profile.'), { status: 403, code: 'profile_forbidden' });
      return state.assignments.filter((item) => item.profileId === profileId);
    },
    /** @param {string} profileId @param {string} targetAccountId @param {unknown} access @param {string} accountId */
    async assignProfile(profileId, targetAccountId, access, accountId, canSeeAll = false) {
      const normalizedAccountId = String(targetAccountId || '').trim().slice(0, 128);
      if (!normalizedAccountId) throw Object.assign(new Error('An account is required.'), { status: 400, code: 'invalid_request' });
      const normalizedAccess = assignmentAccess(access);
      if (!await validateAccount(normalizedAccountId)) throw Object.assign(new Error('The target account is unavailable or disabled.'), { status: 404, code: 'account_not_found' });
      return store.mutateClientState((state) => {
        const { assignment } = requireProfile(state, profileId, accountId, canSeeAll);
        if (assignment.access !== 'manage') throw Object.assign(new Error('That account cannot manage this profile.'), { status: 403, code: 'profile_forbidden' });
        const existing = state.assignments.find((item) => item.profileId === profileId && item.accountId === normalizedAccountId);
        if (existing) existing.access = normalizedAccess;
        else state.assignments.push({ profileId, accountId: normalizedAccountId, access: normalizedAccess, createdAt: Date.now() });
        return { ...(existing || state.assignments.at(-1)) };
      });
    },
    /** @param {string} profileId @param {string} accountId */
    async listProgress(profileId, accountId, canSeeAll = false) {
      const state = store.readClientState();
      requireProfile(state, profileId, accountId, canSeeAll);
      return Object.fromEntries(state.progress.filter((item) => item.profileId === profileId).map((item) => [item.mediaId,
        { position: item.positionSeconds, duration: item.durationSeconds, watched: item.watched, updatedAt: item.updatedAt }]));
    },
    /** @param {string} profileId @param {string} mediaId @param {string} accountId */
    async getProgress(profileId, mediaId, accountId, canSeeAll = false) {
      const state = store.readClientState();
      requireProfile(state, profileId, accountId, canSeeAll);
      const item = store.readWatchProgress ? store.readWatchProgress(profileId, String(mediaId))
        : state.progress.find((entry) => entry.profileId === profileId && entry.mediaId === String(mediaId));
      return item ? { position: item.positionSeconds, duration: item.durationSeconds, watched: item.watched, updatedAt: item.updatedAt } : null;
    },
    /** @param {string} profileId @param {string} mediaId @param {{position?: unknown; duration?: unknown; watched?: unknown}} input @param {string} accountId */
    async saveProgress(profileId, mediaId, input, accountId, canSeeAll = false) {
      // Playback sends this every few seconds. The SQLite store updates one
      // row; stores without the targeted method use the full mutation below.
      if (typeof store.saveWatchProgress === 'function') {
        const mediaKey = String(mediaId).slice(0, 128);
        const positionSeconds = safeNumber(input.position);
        const durationSeconds = safeNumber(input.duration);
        const updatedAt = Date.now();
        const { watched } = store.saveWatchProgress({
          profileId, mediaId: mediaKey, positionSeconds, durationSeconds,
          ...(typeof input.watched === 'boolean' ? { watched: input.watched } : {}),
          updatedAt, maxPerProfile: MAX_PROGRESS,
        }, ({ exists, assignments }) => {
          if (!exists) throw Object.assign(new Error('Profile was not found.'), { status: 404, code: 'profile_not_found' });
          if (!canSeeAll && !assignments.some((item) => item.accountId === accountId)) {
            throw Object.assign(new Error('That profile is not available to this account.'), { status: 403, code: 'profile_forbidden' });
          }
        });
        return { position: positionSeconds, duration: durationSeconds, watched, updatedAt };
      }
      return store.mutateClientState((state) => {
        requireProfile(state, profileId, accountId, canSeeAll);
        const mediaKey = String(mediaId).slice(0, 128);
        const positionSeconds = safeNumber(input.position);
        const durationSeconds = safeNumber(input.duration);
        const index = state.progress.findIndex((item) => item.profileId === profileId && item.mediaId === mediaKey);
        const next = {
          profileId, mediaId: mediaKey, positionSeconds, durationSeconds,
          watched: typeof input.watched === 'boolean' ? input.watched
            : state.progress[index]?.watched === true || (durationSeconds > 0 && positionSeconds / durationSeconds >= 0.9),
          updatedAt: Date.now(),
        };
        if (index >= 0) state.progress[index] = next; else state.progress.push(next);
        const recent = state.progress.filter((item) => item.profileId === profileId).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_PROGRESS);
        state.progress = state.progress.filter((item) => item.profileId !== profileId).concat(recent);
        return { position: next.positionSeconds, duration: next.durationSeconds, watched: next.watched, updatedAt: next.updatedAt };
      });
    },
    async close() {},
  };
}
