// Evaluated in WebKit's isolated client world. The viewer retains the cookies
// and CSRF token. Return only display data and a per-selection opaque handle.
export async function syncProfile(origin, op, request) {
  if (location.origin !== origin || !/^\/app\/?$/.test(location.pathname)) return { issue: 1 };
  const visible = () => document.getElementById('appView')?.classList.contains('hidden') === false;
  if (!visible()) return { issue: 1 };
  const call = async (route, method = 'GET', body = {}) => {
    const headers = { Accept: 'application/json' };
    if (method !== 'GET') {
      const proof = document.cookie.split(';').map(v => v.trim()).find(v => v.startsWith('__Host-loomtv_csrf='));
      if (!proof) throw new Error('session');
      headers['X-Loom-CSRF'] = proof.slice(proof.indexOf('=') + 1);
      headers['Content-Type'] = 'application/json';
    }
    const reply = await fetch('/api/v1/' + route, {
      headers, method, mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
      cache: 'no-store', signal: AbortSignal.timeout(12000),
      ...(method === 'GET' || method === 'DELETE' ? {} : { body: JSON.stringify(body) }),
    });
    if (reply.status === 401 || reply.status === 403) throw new Error('session');
    if (!reply.ok) throw new Error('server');
    const envelope = await reply.json();
    if (!envelope.ok) throw new Error('server');
    return envelope.data;
  };
  const selection = async () => {
    const [me, current] = await Promise.all([call('auth/me'), call('profiles/selection')]);
    const selected = current.selection;
    if (!me.user?.id || me.invitation || !selected?.profileId || selected.locked || !visible()) throw new Error('session');
    const identity = JSON.stringify([me.user.id, selected.profileId, selected.revision]);
    if (window.loomScope?.identity !== identity) window.loomScope = { identity, key: crypto.randomUUID() };
    return { profile: selected.profileId, scope: window.loomScope.key };
  };
  const encode = value => {
    if (typeof value !== 'string' || !value || value === '.' || value === '..') throw new Error('invalid');
    return encodeURIComponent(value);
  };
  const seconds = value => Number.isFinite(value) ? Math.max(0, Math.min(1e9, Math.floor(value))) : 0;
  try {
    const { profile, scope } = await selection();
    const prefix = 'profiles/' + encode(profile);
    if (op && request.scope !== scope) return { issue: 1 };
    const check = async () => {
      if ((await selection()).scope !== scope) throw new Error('session');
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
        if (!play || play.disabled) throw new Error('unavailable');
        play.click();
      }
    }
    const [catalog, lists, history, profiles] = await Promise.all([
      call('library'), call(prefix + '/lists'), call(prefix + '/progress'), call('profiles'),
    ]);
    await check();
    const label = profiles.profiles.find(p => p.id === profile)?.name;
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
    return { label, scope, rows };
  } catch (error) {
    return { issue: error.message === 'session' ? 1 : 2 };
  }
}
