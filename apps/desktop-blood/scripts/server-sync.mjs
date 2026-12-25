// Evaluated in WebKit's isolated client world. The viewer retains the cookies
// and CSRF token. Return only display data and a per-selection opaque handle.
export async function syncProfile(origin, op, request) {
  // Compare browser-serialized origins, including normalized hostname and :443.
  const server = new URL(origin);
  if (server.protocol !== 'https:' || server.origin !== location.origin || !/^\/app\/?$/.test(location.pathname)) return { issue: 1 };
  const visible = () => document.getElementById('appView')?.classList.contains('hidden') === false;
  if (!visible()) return { issue: 1 };
  // Numeric codes are shared with portable/server.py and src/sync.blood.
  // Never send a server error body, cookie or private server path to the UI.
  const fail = issue => { throw Object.assign(new Error('sync'), { issue }); };
  const call = async (route, method = 'GET', body = {}) => {
    const headers = { Accept: 'application/json' };
    if (method !== 'GET') {
      const proof = document.cookie.split(';').map(v => v.trim()).find(v => v.startsWith('__Host-loomtv_csrf='));
      if (!proof) fail(1);
      headers['X-Loom-CSRF'] = proof.slice(proof.indexOf('=') + 1);
      headers['Content-Type'] = 'application/json';
    }
    const reply = await fetch('/api/v1/' + route, {
      headers, method, mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
      cache: 'no-store', signal: AbortSignal.timeout(12000),
      ...(method === 'GET' || method === 'DELETE' ? {} : { body: JSON.stringify(body) }),
    });
    if (reply.status === 401) fail(1);
    if (reply.status === 403) fail(4);
    if (reply.status === 404) fail(route.startsWith('profiles/') && method !== 'GET' ? 3 : 12);
    if (reply.status === 409) fail(5);
    if (reply.status === 429) fail(10);
    if (reply.status === 426) fail(8);
    if (!reply.ok) fail(2);
    const envelope = await reply.json();
    if (!envelope.ok || !envelope.data) fail(12);
    return envelope.data;
  };
  const selection = async () => {
    const me = await call('auth/me');
    const shared = Boolean(me.invitation);
    // Invitation sessions are bound to one profile and cannot list profiles,
    // progress or favorites. The server filters /library for these sessions.
    const selected = shared ? me.invitation : (await call('profiles/selection')).selection;
    if (!me.user?.id || !selected?.profileId || selected.locked || !visible()) fail(1);
    const revision = selected.selectionRevision ?? selected.revision;
    const identity = JSON.stringify([me.user.id, selected.profileId, revision, shared]);
    if (window.loomScope?.identity !== identity) window.loomScope = { identity, key: crypto.randomUUID() };
    return { profile: selected.profileId, scope: window.loomScope.key, shared };
  };
  const encode = value => {
    if (typeof value !== 'string' || !value || value === '.' || value === '..') throw new Error('invalid');
    return encodeURIComponent(value);
  };
  const seconds = value => Number.isFinite(value) ? Math.max(0, Math.min(1e9, Math.floor(value))) : 0;
  try {
    const { profile, scope, shared } = await selection();
    const prefix = 'profiles/' + encode(profile);
    if ((op || request?.scope) && request.scope !== scope) fail(5);
    if (shared && op && op !== 4) fail(4);
    const check = async () => {
      if ((await selection()).scope !== scope) fail(5);
    };
    if (op) {
      const id = encode(request.id);
      const list = (kind, add) => call(prefix + '/lists/' + kind + '/' + id, add ? 'PUT' : 'DELETE');
      if (op === 1 || op === 2) await list(op === 1 ? 'favorite' : 'watchlist', request.value);
      if (op === 3 || (op === 5 && request.history)) {
        await call(prefix + '/progress/' + id, 'PUT', {
          position: seconds(request.position), duration: seconds(request.duration), watched: request.completed,
        });
      }
      if (op === 5) { await check(); await list('favorite', request.value); }
      if (op === 4) {
        // Use the viewer's own plan, renewal and progress logic.
        const button = () => [...document.querySelectorAll('#viewBody [data-play]')].find(b => b.dataset.play === request.id);
        if (!button()) {
          const item = (await call('library/' + id)).item;
          document.getElementById('searchInput').value = item.title;
          document.getElementById('searchForm').requestSubmit();
          for (let i = 0; i < 50 && !button(); i++) await new Promise(resolve => setTimeout(resolve, 100));
        }
        await check();
        const play = button();
        if (!play || play.disabled) fail(3);
        play.click();
      }
    }
    const [catalog, lists, history, profiles] = shared ? [
      await call('library'), { entries: [] }, { progress: {} }, null,
    ] : await Promise.all([
      call('library'), call(prefix + '/lists'), call(prefix + '/progress'), call('profiles'),
    ]);
    await check();
    const label = shared ? 'Shared library' : profiles.profiles.find(p => p.id === profile)?.name;
    if (!label) return { issue: 1 };
    const entries = new Set(lists.entries.map(entry => entry.kind + '/' + entry.mediaId));
    const rows = catalog.items.map(item => {
      const progress = history.progress[item.id];
      const info = [item.kind, item.year, item.episodeNumber && ('S' + (item.seasonNumber ?? 1) + ' E' + item.episodeNumber)].filter(Boolean);
      return {
        id: item.id, title: item.title || 'Untitled', info: info.join(' · '),
        available: item.available === true, favorite: entries.has('favorite/' + item.id),
        listed: entries.has('watchlist/' + item.id), completed: progress?.watched === true,
        position: seconds(progress?.position), duration: seconds(progress?.duration),
      };
    });
    return { label, scope, rows, shared };
  } catch (error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return { issue: 6 };
    return { issue: error.issue ?? 2 };
  }
}
