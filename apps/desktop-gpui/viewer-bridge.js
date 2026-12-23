// Installed in the bundled Loom viewer's lexical scope by the GPUI client.
// The webview owns account credentials and uses the viewer's authenticated API.
(function () {
'use strict';
if (!window.ipc || !window.__loomGpui) return null;
// Native playback uses a profile-bound media lease. The account session,
// profile selection and progress writes stay in this authenticated page.
let nativePlayback = null;
const nativeCapabilities = {
  contractVersion: 1, containers: ['mp4', 'mov', 'mkv', 'webm', 'mpegts'],
  videoCodecs: ['h264', 'hevc', 'vp8', 'vp9', 'av1', 'mpeg2video', 'mpeg4', 'vc1'],
  audioCodecs: ['aac', 'mp3', 'ac3', 'eac3', 'dts', 'truehd', 'flac', 'opus', 'vorbis', 'pcm_s16le'],
  streamingProtocols: ['http', 'hls'], subtitleModes: ['text', 'bitmap'],
};

function releaseNativeLease(session, lease) {
  if (!lease?.sessionId || !lease.token) return Promise.resolve();
  return api(`${session.base}/playback-session`, {method: 'DELETE', keepalive: true,
    body: JSON.stringify({sessionId: lease.sessionId, token: lease.token, action: lease.action})}).catch(() => {});
}

function nativeProgress(session, position, duration) {
  if (isInvitationSession() || selectedProfile !== session.profile || !Number.isFinite(duration) || duration <= 0
    || !Number.isFinite(position) || position < 0) return;
  const body = JSON.stringify({position: Math.min(position, duration), duration});
  if (body === session.lastProgress) return;
  session.lastProgress = body;
  session.writes = session.writes.then(() => {
    if (selectedProfile !== session.profile) return;
    return api(`/api/v1/profiles/${encodeURIComponent(session.profile)}/progress/${encodeURIComponent(session.id)}`,
      {method: 'PUT', body, keepalive: true});
  }).catch(() => { if (session.lastProgress === body) session.lastProgress = null; });
}

async function closeNativeSession(session, result, nextId) {
  if (nativePlayback !== session) return;
  nativePlayback = null;
  clearTimeout(session.timer);
  await Promise.all([session.writes, ...[session.lease, ...session.retired].map(lease => releaseNativeLease(session, lease))]);
  if (result && !nativePlayback && selectedProfile === session.profile && !$('appView').classList.contains('hidden')) {
    desktopHost.postMessage(JSON.stringify({type: result, request: session.request, ...(nextId ? {id: nextId} : {})}));
  }
}

function nativeLease(session, url, sessionId, expiresAt, action = 'direct') {
  const location = new URL(url || '', window.location.href);
  const token = location.searchParams.get('token');
  const path = action === 'hls' ? `/api/media/transcode/${sessionId}/index.m3u8` : `${session.base}/direct`;
  if (action === 'hls' && !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(sessionId)) return null;
  if (location.origin !== window.location.origin || location.pathname !== path
    || !token || !sessionId || !(Number(expiresAt) > Date.now())) return null;
  return {token, sessionId, expiresAt: Number(expiresAt), action};
}

async function loadNativeEpisodeContext(session) {
  const profile = encodeURIComponent(session.profile);
  const [catalog, preferences] = await Promise.all([
    api('/api/v1/library/catalog').catch(() => null),
    api(`/api/v1/profiles/${profile}/preferences`).catch(() => null),
  ]);
  if (nativePlayback !== session) return;
  session.autoplay = preferences?.preferences?.autoplayNextEnabled === true;
  const items = catalog?.items || [];
  const item = items.find(ep => ep.id === session.id);
  if (!item?.seriesId) return;
  const episodes = items.filter(ep => ep.kind === 'episode' && ep.seriesId === item.seriesId)
    .map(ep => ({id: ep.id, title: ep.title, available: ep.available === true,
      season: ep.seasonNumber, number: ep.episodeNumber}))
    .filter(ep => Number.isSafeInteger(ep.season) && ep.season >= 0 && Number.isSafeInteger(ep.number) && ep.number >= 0);
  const current = episodes.find(ep => ep.id === session.id);
  if (!current) return;
  const imdb = items.find(series => series.id === item.seriesId)?.providerIds?.imdbId;
  if (/^tt\d{5,12}$/.test(imdb) && current.number > 0) session.subtitleKey = `${imdb}:${current.season}:${current.number}`;
  const order = (left, right) => left.season - right.season || left.number - right.number;
  const playable = episodes.filter(ep => ep.available).sort((a, b) => order(a, b) || String(a.id).localeCompare(String(b.id)));
  session.previous = playable.filter(ep => order(ep, current) < 0).at(-1);
  session.next = playable.find(ep => order(ep, current) > 0);
}

function episodeLabel(episode) {
  return episode ? `S${episode.season} E${episode.number} · ${episode.title || 'Episode'}` : null;
}

function publishNativeLease(session, includeChapters = false, schedule = true, replan = false) {
  const lease = session.lease;
  desktopHost.postMessage(JSON.stringify({type: 'nativesource', request: session.request, id: session.id,
    token: lease.token, expiresAt: lease.expiresAt, title: session.title, resume: session.resume, revision: session.revision,
    previous: episodeLabel(session.previous), next: episodeLabel(session.next), autoplay: session.autoplay === true,
    subtitleKey: session.subtitleKey || null,
    ...(lease.action === 'hls' ? {hlsSession:lease.sessionId, offset:session.offset, duration:session.duration, replan} : {}),
    ...(includeChapters ? {chapters: session.chapters} : {})}));
  if (!schedule) return;
  clearTimeout(session.timer);
  // Refresh early enough to cover timer jitter in a hidden webview.
  const delay = Math.max(1000, lease.expiresAt - Date.now() - 60_000);
  session.timer = setTimeout(async () => {
    if (nativePlayback !== session) return;
    try {
      if (session.absoluteExpiry && session.absoluteExpiry - Date.now() <= 65_000) {
        if (lease.action === 'hls') publishNativeLease(session, false, false, true);
        else await planNativeLease(session,session.position || 0);
        return;
      }
      const endpoint = lease.action === 'hls' ? 'transcode' : 'direct';
      const data = await api(`${session.base}/${endpoint}/renew`, {method: 'POST',
        body: JSON.stringify({sessionId: lease.sessionId, token: lease.token, action: lease.action})});
      const renewed = nativeLease(session, lease.action === 'hls' ? data.playlistUrl : data.directUrl, data.sessionId, data.expiresAt, lease.action);
      if (!renewed) throw new Error('Invalid renewal');
      if (nativePlayback !== session || session.lease !== lease) { await releaseNativeLease(session, renewed); return; }
      session.lease = renewed;
      session.absoluteExpiry = Number(data.absoluteExpiresAt) || 0;
      publishNativeLease(session);
    } catch { if (session.lease === lease) await closeNativeSession(session, 'nativefallback'); }
  }, delay);
}

async function planNativeLease(session, offset = session.resume) {
  const plan = await api(`${session.base}/playback-plan`, {method: 'POST', body: JSON.stringify({
    capabilities: session.forceTranscode ? {...nativeCapabilities, forceTranscode:true} : nativeCapabilities,
    startSeconds: offset, ...(session.sourceId ? {sourceId: session.sourceId} : {}),
  })});
  let lease = nativeLease(session, plan.directUrl, plan.directSessionId, plan.directExpiresAt);
  let absoluteExpiry = 0;
  if (!lease && plan.plan?.transport === 'hls' && plan.transcodeUrl && nativePlayback === session) {
    const url = new URL(plan.transcodeUrl, location.href);
    const duration = Number(plan.probe?.durationSeconds);
    if (url.origin === location.origin && url.pathname === `${session.base}/transcode` && !url.username && !url.password
      && url.searchParams.has('planToken') && duration > offset && duration <= 86400) {
      const data = await api(url.pathname + url.search, {method:'POST'});
      lease = nativeLease(session, data.playlistUrl, data.sessionId, data.expiresAt, 'hls');
      absoluteExpiry = Number(data.absoluteExpiresAt) || 0;
      session.duration = duration;
      session.offset = offset;
    }
  }
  if (nativePlayback !== session) { await releaseNativeLease(session, lease); return; }
  // Keep the old capability available until the decoder acknowledges
  // the replacement session. An in-flight range may still need it.
  if (session.lease) session.retired.push(session.lease);
  session.lease = lease;
  if (!lease || (lease.action === 'direct' && (plan.plan?.mode !== 'direct' || plan.subtitleUrl))) {
    await closeNativeSession(session, 'nativefallback');
    return;
  }
  const loadEpisode = plan.item?.kind === 'episode' && !session.revision;
  if (nativePlayback !== session) return;
  if (plan.item?.kind === 'movie' && /^tt\d{5,12}$/.test(plan.item.providerIds?.imdbId)) session.subtitleKey = plan.item.providerIds.imdbId;
  session.chapters = Array.isArray(plan.probe?.chapters) ? plan.probe.chapters : [];
  const markerSource = plan.plan?.sourceId || '';
  if (discovery?.capabilities?.skipMarkers && (!session.markerRequest || session.markerSource !== markerSource)) {
    session.markerSource = markerSource;
    const query = markerSource ? `?${new URLSearchParams({sourceId:markerSource})}` : '';
    session.markerRequest = api(`/api/v1/library/${encodeURIComponent(session.id)}/skip-markers${query}`)
      .then(record => {
        const local = record.markers;
        const shared = (record.desktopMarkers || []).filter(marker =>
          !local.some(existing => existing.startMs < marker.endMs && marker.startMs < existing.endMs));
        return [...local, ...shared].sort((a, b) => a.startMs - b.startMs)
          .map(marker => ({title:marker.kind, startMs:marker.startMs, endMs:marker.endMs, manual:true}));
      }, () => []);
  }
  if (session.markerRequest) {
    const revision = session.revision+1;
    void session.markerRequest.then(markers => {
      if (nativePlayback === session && session.revision === revision && session.lease && markers.length) {
        session.chapters = session.chapters.concat(markers);
        publishNativeLease(session,true,false);
      }
    });
  }
  session.sourceId = plan.plan.sourceId;
  session.title = plan.item?.title || 'Now playing';
  session.absoluteExpiry = absoluteExpiry;
  session.revision++;
  publishNativeLease(session, true);
  if (loadEpisode) void loadNativeEpisodeContext(session).then(() => {
    if (nativePlayback === session && session.lease) publishNativeLease(session, false, false);
  }).catch(() => {});
}

async function beginNativePlayback(id, request) {
  if (nativePlayback) void closeNativeSession(nativePlayback);
  const session = {id, request, profile: selectedProfile, base: `/api/v1/media/${encodeURIComponent(id)}`,
    writes: Promise.resolve(), retired: [], resume: 0, revision: 0};
  nativePlayback = session;
  try {
    if (currentMedia) await stopPlayback();
    const saved = await api(`/api/v1/profiles/${encodeURIComponent(session.profile)}/progress/${encodeURIComponent(id)}`).catch(() => null);
    if (nativePlayback !== session) return;
    if (saved?.progress?.position > 5 && !saved.progress.watched) session.resume = saved.progress.position;
    await planNativeLease(session);
  } catch { await closeNativeSession(session, 'nativefallback'); }
}

window.addEventListener('loom-desktop', ({detail}) => {
  if (!desktopHost || !detail) return;
  const {action, request} = detail;
  if (action === 'nativePlay' && typeof detail.id === 'string' && Number.isSafeInteger(request)
    && selectedProfile && !$('appView').classList.contains('hidden')) {
    ++nativeLibraryRequest;
    void beginNativePlayback(detail.id, request);
    return;
  }
  const session = nativePlayback;
  if (!session || session.request !== request) return;
  if (action === 'nativeCancel') { void closeNativeSession(session); return; }
  if (action !== 'nativeStatus') return;
  if (detail.kind === 'hlsSeek') {
    if (session.revision !== detail.revision || session.lease?.action !== 'hls' || session.seeking
      || !Number.isFinite(detail.position) || detail.position < 0 || detail.position >= session.duration) return;
    session.seeking = true;
    clearTimeout(session.timer);
    const previous = session.lease;
    session.lease = null;
    // Release the encoder slot before allocating a new session at the seek point.
    void releaseNativeLease(session,previous).then(async () => {
      if (nativePlayback === session) await planNativeLease(session,detail.position);
    }).catch(() => closeNativeSession(session,'nativefallback')).finally(() => {session.seeking = false;});
    return;
  }
  if (detail.revision === session.revision) {
    for (const lease of session.retired.splice(0)) void releaseNativeLease(session, lease);
  }
  nativeProgress(session, detail.position, detail.duration);
  if (Number.isFinite(detail.position) && detail.position >= 0) session.position = detail.position;
  if (detail.kind === 'autoplayOn' || detail.kind === 'autoplayOff') {
    const autoplayNextEnabled = detail.kind === 'autoplayOn';
    void api(`/api/v1/profiles/${encodeURIComponent(session.profile)}/preferences`, {
      method: 'PATCH', body: JSON.stringify({autoplayNextEnabled}),
    }).then(data => {
      session.autoplay = data.preferences?.autoplayNextEnabled === true;
    }).catch(() => {
      if (nativePlayback === session) desktopHost.postMessage(JSON.stringify({type:'notice', message:'Could not save autoplay for this profile.'}));
    }).finally(() => { if (nativePlayback === session && session.lease) publishNativeLease(session, false, false); });
    return;
  }
  if (detail.kind === 'next' || detail.kind === 'previous') {
    const neighbor = session[detail.kind];
    void closeNativeSession(session, neighbor ? 'nativeepisode' : 'nativeclosed', neighbor?.id);
    return;
  }
  if (detail.kind === 'transcode' && session.lease?.action === 'direct' && !session.forceTranscode) {
    session.forceTranscode = true;
    clearTimeout(session.timer);
    const previous = session.lease;
    session.lease = null;
    void releaseNativeLease(session, previous).then(async () => {
      if (nativePlayback === session) await planNativeLease(session, session.position || session.resume);
    }).catch(() => closeNativeSession(session, 'nativefallback'));
    return;
  }
  if (detail.kind === 'fallback' || detail.kind === 'transcode') void closeNativeSession(session, 'nativefallback');
  if (detail.kind === 'stop' || detail.kind === 'ended') void closeNativeSession(session, 'nativeclosed');
});
window.addEventListener('pagehide', () => { if (nativePlayback) void closeNativeSession(nativePlayback); });

// The native client stores bytes privately. The viewer retains session authorization.
async function nativeDownload(action, detail) {
  if (!desktopHost || !selectedProfile || !hasAccountPermission('downloads')) return;
  const profile = selectedProfile;
  const principal = account?.user?.id;
  const sameProfile = () => selectedProfile === profile && account?.user?.id === principal;
  const validLeaseId = (value) => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
  const revoke = (id) => api(`/api/v1/downloads/${encodeURIComponent(id)}`, { method: 'DELETE' });
  const send = (message) => desktopHost.postMessage(JSON.stringify(message));
  if (action === 'download-create') {
    const { request, mediaId } = detail;
    if (!Number.isSafeInteger(request) || request < 1 || typeof mediaId !== 'string' || !mediaId || mediaId.length > 512) return;
    try {
      const lease = await api('/api/v1/downloads', {
        method: 'POST', body: JSON.stringify({ mediaId, allowRanges: true }),
      });
      if (!sameProfile() || lease.profileId !== profile) {
        if (validLeaseId(lease.id) && account?.user?.id === principal) await revoke(lease.id).catch(() => {});
        return;
      }
      send({ type: 'downloadlease', request, lease });
    } catch (error) {
      if (sameProfile()) send({ type: 'downloaderror', request, error: describeFailure(error).message });
    }
    return;
  }
  if (action === 'download-list') {
    try {
      const { downloads } = await api('/api/v1/downloads');
      if (sameProfile()) send({ type: 'downloadlist', leases: downloads.filter((lease) => lease.profileId === profile) });
    } catch (error) {
      if (sameProfile()) {
        if (error.status === 401 || error.status === 403) send({ type: 'downloadlist', leases: [] });
        send({ type: 'notice', message: describeFailure(error).message });
      }
    }
    return;
  }
  const { leaseId } = detail;
  if (action !== 'download-revoke' || !validLeaseId(leaseId)) return;
  try {
    await revoke(leaseId);
    if (sameProfile()) send({ type: 'downloadrevoke', leaseId });
  } catch (error) {
    if (sameProfile()) send({ type: 'downloadrevoke', leaseId, error: describeFailure(error).message });
  }
}

// The GPUI window owns the catalog view. Account credentials stay in the page.
const desktopHost = window.__loomGpui === true ? window.ipc : null;
let nativeLibraryRequest = 0;

function canOpenSharing() {
  return account?.user?.role === 'owner' && hasAccountPermission('sharing.manage')
    && profiles.find(profile => profile.id === selectedProfile)?.kind === 'adult';
}

async function nativeSharing(action, detail) {
  const { generation, sharingSession } = detail;
  if (!Number.isSafeInteger(generation) || !Number.isSafeInteger(sharingSession)) return;
  const principal = account?.user?.id;
  const profile = selectedProfile;
  const sameProfile = () => principal === account?.user?.id && profile === selectedProfile
    && !$('appView').classList.contains('hidden');
  const send = payload => {
    if (sameProfile()) desktopHost.postMessage(JSON.stringify({ type: 'sharingresult', generation, sharingSession, ...payload }));
  };
  if (!canOpenSharing()) { send({ error: 'Sharing requires the owner account on an adult profile.' }); return; }
  const date = value => Number.isFinite(value) ? new Date(value).toLocaleString() : '';
  const invitations = async () => {
    const result = await api('/api/v1/invitations');
    return (Array.isArray(result.invitations) ? result.invitations : []).map(invite => ({
      id: invite.id, profile: profiles.find(profile => profile.id === invite.scope?.profileId)?.name || 'Profile unavailable',
      rootIds: invite.scope?.rootIds || [], permissions: invite.scope?.permissions || [],
      state: invite.state, expires: date(invite.expiresAt),
    }));
  };
  const revoke = id => api(`/api/v1/invitations/${encodeURIComponent(id)}`, { method: 'DELETE' });
  const validId = id => typeof id === 'string' && id !== '.' && id !== '..' && /^[a-zA-Z0-9._:-]{1,128}$/.test(id);
  try {
    switch (action) {
      case 'sharing-list': {
        const [list, roots, policy] = await Promise.all([
          invitations(), api('/api/v1/library/roots').catch(() => ({ roots: [] })),
          api('/api/v1/remote-policy').catch(() => null),
        ]);
        send({ data: {
          selectedProfile: profile,
          profiles: profiles.map(({ id, name }) => ({ id, name })),
          roots: (roots.roots || []).map(({ id, name, path, state }) => ({
            id, name: name || path || 'Library folder', location: path || '', available: state === 'online',
          })),
          invitations: list, canStream: hasAccountPermission('stream'), canDownload: hasAccountPermission('downloads'),
          canAudit: hasAccountPermission('audit.read'), remoteAccess: typeof policy?.enabled === 'boolean' ? policy.enabled : null,
        }});
        break;
      }
      case 'sharing-create': {
        const { profileId, rootIds, permissions, ttlDays } = detail;
        if (!profiles.some(entry => entry.id === profileId) || !Array.isArray(rootIds) || !rootIds.length
          || rootIds.length > 128 || !rootIds.every(validId) || new Set(rootIds).size !== rootIds.length) {
          send({ error: 'Choose a profile and at least one library folder.' }); return;
        }
        if (!Array.isArray(permissions) || !permissions.includes('library.read') || permissions.length > 3
          || !permissions.every(permission => ['library.read', 'stream', 'downloads'].includes(permission) && hasAccountPermission(permission))
          || ![1, 7, 30].includes(ttlDays)) {
          send({ error: 'Choose permissions and an invitation expiration.' }); return;
        }
        const issued = await api('/api/v1/invitations', { method: 'POST', body: JSON.stringify({
          profileId, rootIds, permissions, ttlMs: ttlDays * 24 * 60 * 60 * 1000,
        }) });
        if (!sameProfile()) {
          if (account?.user?.id === principal && validId(issued.id)) await revoke(issued.id).catch(() => {});
          return;
        }
        if (!validId(issued.id) || !/^[A-Za-z0-9_-]{32,256}$/.test(issued.secret || '')) {
          send({ error: 'The server did not return an invitation secret.' }); return;
        }
        send({ issued: { id: issued.id, secret: issued.secret } });
        void invitations().then(list => send({ invitations: list })).catch(() => {});
        break;
      }
      case 'sharing-revoke': {
        if (!validId(detail.id)) return;
        await revoke(detail.id);
        send({ revokedId: detail.id, notice: 'Invitation revoked.' });
        break;
      }
      case 'sharing-audit': {
        if (!hasAccountPermission('audit.read')) { send({ error: 'This account cannot read server activity.' }); return; }
        const append = Number.isSafeInteger(detail.before) && detail.before > 0;
        const result = await api(`/api/v1/audit-events?limit=60${append ? `&before=${detail.before}` : ''}`);
        const raw = Array.isArray(result.events) ? result.events : [];
        send({ append, before: raw.length >= 60 ? raw.at(-1)?.occurredAt : null, events: raw.map(event => ({
          id: event.id, action: event.action, outcome: event.outcome, date: date(event.occurredAt),
        })) });
        break;
      }
    }
  } catch (error) { send({ error: describeFailure(error).message }); }
}


function canOpenOrganization() {
  return ['127.0.0.1', '[::1]', 'localhost'].includes(window.location.hostname)
    && account?.user?.role === 'owner' && hasAccountPermission('library.manage')
    && profiles.find(profile => profile.id === selectedProfile)?.kind === 'adult';
}

let desktopSourcesScope = '';
let desktopSourcesRequest = 0;
const selectedScope = () => JSON.stringify([account?.user?.id, selectedProfile]);
const desktopSourcesPath = '/api/v1/desktop/media-sources';

async function loadDesktopSources(refresh = false) {
  const scope = selectedScope();
  if (!canOpenOrganization() || !selectedProfile || (!refresh && desktopSourcesScope === scope)) return;
  desktopSourcesScope = scope;
  const request = ++desktopSourcesRequest;
  const current = () => request === desktopSourcesRequest && selectedScope() === scope && !$('appView').classList.contains('hidden');
  try {
    const { appearance, addons, liveSources } = await api(desktopSourcesPath);
    if (!current()) return;
    if (appearance) desktopHost.postMessage(JSON.stringify({type: 'desktopappearance', scope, appearance}));
    desktopHost.postMessage(JSON.stringify({type: 'desktopmediasources', scope, addons, liveSources}));
  } catch (error) {
    if (!current()) return;
    const message = error.status === 404
      ? 'This host does not share saved add-ons or Live TV sources.'
      : error.message || 'Could not load saved desktop sources.';
    desktopHost.postMessage(JSON.stringify({type: 'desktopmediasources', scope, error: message}));
  }
}

async function loadDesktopChannels(detail) {
  const { id, request, offset } = detail;
  if (!canOpenOrganization() || typeof id !== 'string' || !/^[a-f\d-]{36}$/i.test(id)
      || !Number.isSafeInteger(request) || !Number.isSafeInteger(offset) || offset < 0) return;
  const scope = selectedScope();
  const reply = payload => {
    if (selectedScope() === scope && !$('appView').classList.contains('hidden')) {
      desktopHost.postMessage(JSON.stringify({type: 'desktopiptvpage', scope, request, ...payload}));
    }
  };
  try {
    const page = await api(`${desktopSourcesPath}/iptv/${encodeURIComponent(id)}?offset=${offset}`);
    const date = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
    for (const programmes of Object.values(page.programmes || {})) {
      for (const entry of programmes) entry.slot = date.format(entry.start);
    }
    reply({ page });
  } catch (error) {
    reply({error: error.message || 'Could not load channels from Electron.'});
  }
}

async function nativeOrganization(action, detail) {
  const {generation, request, id} = detail;
  if (!Number.isSafeInteger(generation) || !Number.isSafeInteger(request)) return;
  const profile = selectedProfile;
  const principal = account?.user?.id;
  const sameProfile = () => selectedProfile === profile && account?.user?.id === principal
    && !$('appView').classList.contains('hidden');
  const send = payload => desktopHost.postMessage(JSON.stringify({type: 'organization', generation, request, ...payload}));
  if (!canOpenOrganization()) {
    if (sameProfile()) send({error: 'Select the Owner profile to preview file organization.'});
    return;
  }
  const preview = action === 'organization-preview';
  const command = action === 'organization-command';
  const history = action === 'organization-history';
  if (!preview && !command && !history && (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))) {
    send({error: 'Choose a recorded import or rename batch.'});
    return;
  }
  try {
    const base = '/api/v1/library/organization';
    if (command) {
      const result = await api(`${base}/command`, {method: 'POST', body: JSON.stringify({...detail.command, confirmed: true})});
      if (sameProfile()) {
        libraryCache = null;
        seriesCache = null;
        send({result: result.message});
        void sendNativeLibrary();
      }
    } else if (history) {
      const query = new URLSearchParams({kind: detail.kind, offset: String(detail.offset)});
      const page = await api(`${base}/history?${query}`);
      if (sameProfile()) send({history: page});
    } else {
      const record = action === 'organization-batch' ? 'batches' : 'originals';
      const result = await api(preview ? `${base}/preview` : `${base}/${record}/${encodeURIComponent(id)}`);
      if (sameProfile()) send(preview ? {preview: result} : {original: result});
    }
  } catch (error) {
    if (sameProfile()) send({error: describeFailure(error).message});
  }
}

function nativeAvatarKey(value) {
  return typeof value === 'string' && value.length <= 350000 && (/^(?:glyph|weave)-\d+$/.test(value) || /^data:image\/(?:png|jpeg);base64,/.test(value)) ? value : undefined;
}
function resumeDismissals() {
  try { return JSON.parse(localStorage.getItem('loom-native-resume:' + selectedScope()) || '{}') || {}; }
  catch { return {}; }
}
const nativeImageRequests = new Map();
let nativeArtworkChildren = new Map();
let nativeDisplayIds = new Set();
async function readNativeArtwork(kind, {id, generation, request}) {
  if (typeof id !== 'string' || !Number.isSafeInteger(request) || !['poster','backdrop','landscape','still','logo'].includes(kind)) return;
  const scope = selectedScope();
  const controller = new AbortController();
  nativeImageRequests.set(request, controller);
  const options = {signal: controller.signal};
  const target = kind === 'poster' ? 'poster' : 'backdrop';
  const send = payload => {
    if (selectedScope() === scope && !controller.signal.aborted) desktopHost.postMessage(JSON.stringify({
      type:'poster',id,generation,request,backdrop:kind !== 'poster',...payload,
    }));
  };
  try {
    if (scope === nativeArtworkScope && nativeDisplayIds.has(id)) {
      const route = desktopSourcesPath + '/library/' + encodeURIComponent(id) + '/' + kind;
      const result = await api(route, options).catch(() => null);
      if (result?.image) { send({image:result.image}); return; }
    }
    if (controller.signal.aborted || selectedScope() !== scope) return;
    if (kind === 'logo') { send({}); return; }
    const child = nativeArtworkScope === scope ? nativeArtworkChildren.get(id) : undefined;
    const load = key => api(`/api/v1/library/${encodeURIComponent(key)}/${target}`, options);
    let result;
    try { result = await load(id); } catch (error) { if (!child || error.status !== 404) throw error; }
    if (child && !result?.[target] && !result?.sources?.length && selectedScope() === scope) result = await load(child);
    send({image: result[target] || null, sources: Array.isArray(result.sources) ? result.sources.slice(0,4) : []});
  } catch (error) {
    send({retry: error.status !== 404});
  } finally {
    nativeImageRequests.delete(request);
  }
}
let nativeArtworkScope = '';
async function sendNativeLibrary() {
  if (!desktopHost || !selectedProfile || $('appView').classList.contains('hidden')) return;
  const request = ++nativeLibraryRequest;
  try {
    if (currentMedia) await stopPlayback();
    const scope = selectedScope();
    const [catalog, progress, lists, roots, display, preferences] = await Promise.all([
      api('/api/v1/library/catalog'), loadProgress(), loadLists(), api('/api/v1/library/roots').catch(() => null),
      canOpenOrganization() ? api(desktopSourcesPath + '/library').catch(() => null) : null,
      isInvitationSession() ? null : api(`/api/v1/profiles/${encodeURIComponent(selectedProfile)}/preferences`).catch(() => null),
    ]);
    if (request !== nativeLibraryRequest || selectedScope() !== scope) return;
    const byId = new Map((progress || []).map(entry => [entry.mediaId, entry]));
    const saved = new Set(lists.watchlist);
    const favorite = new Set(lists.favorite);
    const watched = new Set(lists.watched);
    // Only display fields cross into Rust. Paths, tokens and stream URLs stay here.
    const displayById = new Map((display?.items || []).map((item, libraryOrder) => [item.id, {...item, libraryOrder}]));
    const savedOrder = new Map([...new Set([...lists.watchlist, ...lists.favorite])].map((id, i) => [id, i]));
    const sources = value => Array.isArray(value)
      ? value.filter(url => typeof url === 'string' && url.length <= 2048 && url.startsWith('https://')).slice(0, 4) : [];
    nativeDisplayIds = new Set();
    const items = catalog.items.map(item => {
      const extra = displayById.get(item.id) || (item.legacyIds || []).map(id => displayById.get(id)).find(Boolean) || item;
      const ids = [item.id, ...(item.legacyIds || [])];
      const entry = ids.map(id => byId.get(id)).filter(Boolean).sort((a,b) => b.updatedAt-a.updatedAt)[0];
      const desktopArtwork = extra !== item || (item.kind === 'episode' && displayById.has(item.seriesId));
      if (desktopArtwork) nativeDisplayIds.add(item.id);
      return {
        id: item.id, title: item.title || 'Untitled', kind: item.kind || 'video',
        year: item.year, rating: Number(item.rating) || undefined, createdAt: Number(item.createdAt) || undefined, seriesId: item.seriesId, season: item.seasonNumber,
        summary: item.summary || extra.summary || undefined, genres: item.genres?.length ? item.genres : extra.genres || [], duration: entry?.duration || item.localMetadata?.durationSeconds,
        localMetadata: item.localMetadata,
        desktopArtwork, format: extra.format || undefined, contentRating: extra.contentRating || undefined,
        imdbRating: Number(extra.imdbRating ?? extra.providerRatings?.imdb?.value) || undefined,
        libraryOrder: extra.libraryOrder, seasonCount: Number(extra.seasonCount) || undefined, listOrder: savedOrder.get(item.id),
        newBadge: extra.newBadge || undefined, badgeTime: extra.badgeTime || undefined,
        logoSources: sources(extra.logoSources), posterSources: sources(extra.posterSources),
        backdropSources: sources(extra.backdropSources),
        progressUpdatedAt: entry?.updatedAt, watchPosition: entry?.position,
        canSave: !isInvitationSession() && (item.kind !== 'series' || Array.isArray(item.sourceIds)), canEditMetadata: item.canEditMetadata === true,
        episode: item.episodeNumber, anime: Boolean(item.animeLikely),
        matched: Object.values(item.providerIds || {}).some(id => typeof id === "string" && id.length > 0),
        hasArtwork: item.hasArtwork, available: item.available !== false, saved: ids.some(id => saved.has(id)),
        favorite: ids.some(id => favorite.has(id)), watched: ids.some(id => watched.has(id)), completed: Boolean(entry?.watched),
        resume: entry && !entry.watched && entry.position > 30
          && (!entry.duration || entry.position < entry.duration * 0.95) ? entry.position : 0,
      };
    });
    nativeArtworkChildren = new Map();
    nativeArtworkScope = scope;
    for (const item of items) {
      if (item.seriesId && item.hasArtwork && !nativeArtworkChildren.has(item.seriesId)) nativeArtworkChildren.set(item.seriesId, item.id);
    }
    const active = profiles.find(p => p.id === selectedProfile);
    desktopHost.postMessage(JSON.stringify({type: 'catalog', dismissed: resumeDismissals(), avatarKey: nativeAvatarKey(active?.avatarKey), colorKey:active?.colorKey,
      folderKinds: Array.isArray(roots?.roots) ? [...new Set(roots.roots.map(root => root.kind))] : undefined, profile: activeProfileName(), manage: hasAccountPermission('library.manage'), downloads: hasAccountPermission('downloads'),
      administer: ['admin.read', 'users.read', 'sessions.read', 'logs.read', 'backup.read'].some(hasAccountPermission),
      discover: account?.user?.role === 'owner' && profiles.find(p => p.id === selectedProfile)?.kind === 'adult',
      organize: catalog.fileOrganizationPreview === true && canOpenOrganization(),
      markers: discovery?.capabilities?.skipMarkers === true,
      edit: catalog.canEditMetadata === true, artwork: catalog.canEditArtwork === true,
      sharing: canOpenSharing(), scope, items, reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
      featuredHero: display?.heroMode === 'featured', providerBadges: display?.providerBadges ?? preferences?.preferences?.showProviderRatingBadges ?? false,
      progressUnavailable: progress === null}));
    void loadDesktopSources();
  } catch (error) {
    if (request === nativeLibraryRequest) {
      desktopHost.postMessage(JSON.stringify({type:'error', message:describeFailure(error).message}));
      handleFailure('libraryStatus', error);
    }
  }
}

async function nativeFolders() {
  const profile = selectedProfile;
  const [list, scan] = await Promise.all([api('/api/v1/library/roots?manage=1'), api('/api/v1/library/scan')]);
  if (profile !== selectedProfile) return;
  const counts = Number(scan.totalFiles) > 0 ? ` · ${Number(scan.scannedFiles) || 0} of ${scan.totalFiles} files` : '';
  desktopHost.postMessage(JSON.stringify({type:'folders', roots:list.roots, status:`Scan ${scan.state || 'idle'}${counts}`}));
}

if (desktopHost) {
  window.__loomNativeViewer = true;
  desktopHost.postMessage(JSON.stringify({type: 'ready', nativePlayback: true}));
  window.addEventListener('loom-desktop', event => {
    const {action, id} = event.detail || {};
    if (action === 'signIn' && !$('authView').classList.contains('hidden') && $('authForm').dataset.onboarding !== '1') {
      $('username').value = event.detail.name;
      const password = $('password');
      password.value = event.detail.secret;
      try {
        if ($('authForm').checkValidity()) $('authForm').requestSubmit();
        else desktopHost.postMessage(JSON.stringify({type:'accounterror', message:'Check your username and password.'}));
      } finally {
        // The submit listener reads the credentials before its first await.
        password.value = '';
      }
      return;
    }
    if (action === 'acceptInvitation' && !$('authView').classList.contains('hidden')) {
      $('invitationId').value = event.detail.name;
      const secret = $('invitationSecret');
      secret.value = event.detail.secret;
      try {
        if ($('invitationForm').checkValidity()) $('invitationForm').requestSubmit();
        else desktopHost.postMessage(JSON.stringify({type:'accounterror', message:'Enter the invitation ID and secret.'}));
      } finally {
        secret.value = '';
      }
      return;
    }
    if (!$('profileView').classList.contains('hidden')) {
      if (isInvitationSession() && action !== 'signOut') return;
      if (action === 'signOut') { $('profileSignOut').click(); return; }
      if (action === 'loadLimits' || action === 'saveLimits') {
        const child = profiles.find(p => p.id === id && p.kind === 'child');
        if (!child) return;
        const principal = account?.user?.id;
        const path = `/api/v1/profiles/${encodeURIComponent(id)}/restrictions`;
        const request = action === 'saveLimits'
          ? {method:'PATCH', body:JSON.stringify(event.detail.limits)} : {};
        void api(path, request).then(({restrictions}) => {
          if ($('profileView').classList.contains('hidden') || account?.user?.id !== principal) return;
          desktopHost.postMessage(JSON.stringify({type:'profilelimits', id, limits:restrictions, saved:action === 'saveLimits'}));
        }).catch(error => {
          if (account?.user?.id === principal) desktopHost.postMessage(JSON.stringify({type:'accounterror', message:describeFailure(error).message}));
        });
        return;
      }
      if (action === 'editProfile' && profiles.some(p => p.id === id)) {
        const principal = account?.user?.id;
        const sameAccount = () => principal === account?.user?.id && !$('profileView').classList.contains('hidden');
        const {name, avatarKey, colorKey} = event.detail.updates || {};
        void (async () => {
          await api(`/api/v1/profiles/${encodeURIComponent(id)}`, {method:'PATCH', body:JSON.stringify({name, avatarKey, colorKey})});
          if (!sameAccount()) return;
          await refreshProfiles();
          if (sameAccount()) { renderProfileChoices(); nativeDesktop?.chooseProfile(); }
        })().catch(error => {if (sameAccount()) desktopHost.postMessage(JSON.stringify({type:'accounterror',message:describeFailure(error).message}));});
        return;
      }
      if (action === 'selectProfile' && profiles.some(p => p.id === id)) void commitProfileSelection(id,event.detail.pin || undefined);
      if (action === 'addProfile') {
        $('profileName').value = event.detail.name;
        $('profileKind').value = event.detail.kind === 'child' ? 'child' : 'adult';
        if ($('profileForm').checkValidity()) $('profileForm').requestSubmit();
        else desktopHost.postMessage(JSON.stringify({type:'accounterror', message:'Enter a profile name of up to 80 characters.'}));
      }
      return;
    }
    if ($('appView').classList.contains('hidden') || !selectedProfile) return;
    if (action === 'load-markers' || action === 'save-markers') {
      const profile = selectedProfile;
      const principal = account?.user?.id;
      const { request, markers, revision } = event.detail;
      if (!Number.isSafeInteger(request) || typeof id !== 'string' || !hasAccountPermission('library.manage')) return;
      const reply = payload => {
        if (profile === selectedProfile && principal === account?.user?.id) desktopHost.postMessage(JSON.stringify({type:'skipmarkers',request,...payload}));
      };
      const options = action === 'save-markers' ? {method:'PUT', body:JSON.stringify({profileId:profile, markers, revision})} : {};
      void api(`/api/v1/library/${encodeURIComponent(id)}/skip-markers`, options)
        .then(record => reply({record}), error => reply({error: error.message || 'Could not update skip markers.'}));
      return;
    }
    if (action === 'desktop-media-sources') void loadDesktopSources(true);
    else if (action === 'desktop-iptv-channels') void loadDesktopChannels(event.detail);
    else if (action === 'dismiss-resume' && event.detail.scope === selectedScope() && typeof id === 'string') {
      const {position, updated} = event.detail;
      if (Number.isFinite(position) && Number.isFinite(updated)) {
        try { const entries = resumeDismissals(); entries[id] = [position, updated];
          localStorage.setItem('loom-native-resume:' + selectedScope(), JSON.stringify(entries)); } catch {}
      }
    }
    else if (action === 'library') void sendNativeLibrary();
    else if (action === 'cancel') {
      nativeLibraryRequest++;
      for (const controller of nativeImageRequests.values()) controller.abort();
    }
    else if (action === 'pause' && currentMedia) $('video').pause();
    else if (['organization-preview','organization-original','organization-batch','organization-command','organization-history'].includes(action)) {
      void nativeOrganization(action, event.detail);
    }
    else if (action === 'cancel-art') nativeImageRequests.get(event.detail.request)?.abort();
    else if (['poster','backdrop','display-art'].includes(action)) void readNativeArtwork(action === 'display-art' ? event.detail.kind : action, event.detail);
    else if (['save-poster', 'save-backdrop'].includes(action) && typeof id === 'string') {
      const profile = selectedProfile;
      const principal = account?.user?.id;
      const {generation, request, image} = event.detail;
      const backdrop = action === 'save-backdrop';
      const target = backdrop ? 'backdrop' : 'poster';
      const path = `/api/v1/library/${encodeURIComponent(id)}/${target}`;
      const sameProfile = () => profile === selectedProfile && principal === account?.user?.id;
      const send = error => {
        if (sameProfile()) desktopHost.postMessage(JSON.stringify({type:'posterresult', id, generation, request, error}));
      };
      void api(path, {method:'PUT', body:JSON.stringify({profileId:profile, [target]:image})})
          .then(() => send(null), error => send(describeFailure(error).message));
    }
    else if ((action === 'folders' || action === 'removeFolder') && hasAccountPermission('library.manage')) {
      void (async () => {
        if (action === 'removeFolder' && typeof id === 'string') {
          await api(`/api/v1/library/roots/${encodeURIComponent(id)}`, {method:'DELETE'});
          libraryCache = null; seriesCache = null;
        }
        await nativeFolders();
      })().catch(error => desktopHost.postMessage(JSON.stringify({type:'error', message:describeFailure(error).message})));
    }
    else if (action === 'edit-metadata' && typeof id === 'string') {
      const {editor, metadata} = event.detail;
      const profile = selectedProfile;
      void api(`/api/v1/library/${encodeURIComponent(id)}/metadata`, {
        method: 'PATCH', body: JSON.stringify({...metadata, profileId: profile}),
      }).then(() => {
        if (selectedProfile !== profile) return;
        libraryCache = null;
        seriesCache = null;
        desktopHost.postMessage(JSON.stringify({type:'metadataresult', editor}));
      }).catch(error => {
        if (selectedProfile === profile) desktopHost.postMessage(JSON.stringify({type:'metadataresult', editor, error:describeFailure(error).message}));
      });
    }
    else if ((action === 'addFolder' || action === 'scan') && hasAccountPermission('library.manage')) {
      const profile = selectedProfile;
      void (async () => {
        let {rootId, mode} = event.detail;
        if (action === 'addFolder') {
          const {path, kind} = event.detail;
          const result = await api('/api/v1/library/roots', {method: 'POST', body: JSON.stringify({path, kind})});
          rootId = result.root.id;
          if (selectedProfile === profile) desktopHost.postMessage(JSON.stringify({type:"folderadded"}));
        }
        try {
          await api('/api/v1/library/scan', {method: 'POST', body: JSON.stringify({rootId, mode})});
          desktopHost.postMessage(JSON.stringify({type:'notice', message: rootId ? 'Folder added. Scan started.' : 'Library scan started.'}));
          watchScanProgress();
          await nativeFolders();
        } catch (error) {
          const message = (rootId ? 'Folder added. ' : '') + describeFailure(error).message;
          desktopHost.postMessage(JSON.stringify({type:'error', message}));
        }
      })().catch(error => desktopHost.postMessage(JSON.stringify({type:'error', message: describeFailure(error).message})));
    }
    else if (['sharing-list', 'sharing-create', 'sharing-revoke', 'sharing-audit'].includes(action)) {
      void nativeSharing(action, event.detail);
    }
    else if (action === 'download-create' || action === 'download-list' || action === 'download-revoke') {
      void nativeDownload(action, event.detail);
    }
    else if (!isInvitationSession() && action === 'watched' && Array.isArray(event.detail.ids) && typeof event.detail.saved === 'boolean') {
      const profile = selectedProfile;
      const principal = account?.user?.id;
      const prefix = `/api/v1/profiles/${encodeURIComponent(profile)}`;
      const sameProfile = () => selectedProfile === profile && account?.user?.id === principal;
      const {ids, saved, resetProgress} = event.detail;
      const resets = new Map(Array.isArray(resetProgress) ? resetProgress : []);
      void (async () => {
        for (let offset = 0; offset < ids.length && sameProfile(); offset += 6) {
          const results = await Promise.allSettled(ids.slice(offset, offset + 6).map(async value => {
            const media = encodeURIComponent(value);
            await api(`${prefix}/lists/watched/${media}`, {method: saved ? 'PUT' : 'DELETE', body: '{}'});
            if (!saved && sameProfile() && resets.has(value)) {
              await api(`${prefix}/progress/${media}`, {method:'PUT', body:JSON.stringify({position:0, duration:resets.get(value), watched:false})});
            }
          }));
          const failed = results.find(result => result.status === 'rejected');
          if (failed) throw failed.reason;
        }
      })().catch(error => {
        if (sameProfile()) desktopHost.postMessage(JSON.stringify({type:'error', message:describeFailure(error).message}));
      }).finally(() => { if (sameProfile()) return sendNativeLibrary(); });
    }
    else if (!isInvitationSession() && (action === 'watchlist' || action === 'list') && typeof id === 'string' && typeof event.detail.saved === 'boolean') {
      const profile = selectedProfile;
      const kind = action === 'watchlist' ? 'watchlist' : event.detail.kind;
      if (!['watchlist','favorite','watched'].includes(kind)) return;
      const path = `/api/v1/profiles/${encodeURIComponent(profile)}/lists/${kind}/${encodeURIComponent(id)}`;
      const saved = event.detail.saved;
      void api(path, {method: saved ? 'PUT' : 'DELETE', body: '{}'})
        .then(async () => {
          if (selectedProfile !== profile) return;
          if (action === 'watchlist' && !saved) {
            await api(`/api/v1/profiles/${encodeURIComponent(profile)}/lists/favorite/${encodeURIComponent(id)}`, {method:'DELETE', body:'{}'});
          }
          if (selectedProfile === profile) await sendNativeLibrary();
        })
        .catch(error => desktopHost.postMessage(JSON.stringify({type:'error', message: describeFailure(error).message})));
    }
    else if (action === 'play' && typeof id === 'string') void play(id);
    else if (action === 'detail' && typeof id === 'string') void openDetail(id);
    else if (action === 'profiles' && !isInvitationSession()) $('switchProfile').click();
    else if (action === 'search') void renderView('search');
  });
}

return {
  clear() {
    if (nativePlayback) void closeNativeSession(nativePlayback);
    nativeLibraryRequest++;
    desktopHost.postMessage(JSON.stringify({type:'clear'}));
  },
  signIn() { desktopHost.postMessage(JSON.stringify({type:'account'})); },
  chooseProfile() {
    desktopHost.postMessage(JSON.stringify({type:'account', profiles:profiles.map(p => ({
      id:p.id, name:p.name, kind:p.kind, hasPin:p.hasPin === true, avatarKey:nativeAvatarKey(p.avatarKey), colorKey:p.colorKey,
    }))}));
  },
  library: sendNativeLibrary,
  accountError(message) { desktopHost.postMessage(JSON.stringify({type:'accounterror',message})); },
};

})();
