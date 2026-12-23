// Only the hosted setup page has the session and the CSRF proof for these requests.
if (window.__loomGpui === true && window.top === window) {
  window.__loomAttachSetup = ({ $, state, api, signInToResume, requireSignIn, needsSignIn,
    loadRoots, removeRoot, persistStep, enterStep, saveMetadata, finish, onBack,
    showError, LIBRARY_SECTIONS, METADATA_PROVIDERS }) => {
    const host = window.ipc;
    if (!host) return;
    const providers = METADATA_PROVIDERS.map(({ id }) => id);
    const colors = ['ember', 'gold', 'crimson', 'ocean', 'violet', 'teal', 'rose', 'slate'];
    let last = '';
    let queued = false;
    let pending = '';
    let notice = '';
    let unavailable = null;
    let listing = null;
    let newProfile = null;
    let ack = 0;
    let shelfScope = '';
    let checkedShelves = false;
    let scopeGeneration = 0;

    function checkLocalShelves(step) {
      if (step === 'resume' || step === 'account') {
        checkedShelves = false;
        shelfScope = '';
        scopeGeneration++;
        return;
      }
      if (step !== 'libraries' || checkedShelves ||
          !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) return;
      checkedShelves = true;
      const generation = ++scopeGeneration;
      Promise.all([api('/auth/me'), api('/profiles/selection')]).then(([account, response]) => {
        const selection = response.selection;
        if (generation !== scopeGeneration || account.user?.role !== 'owner' ||
            !selection?.profileId || selection.locked || selection.profile?.kind !== 'adult') return;
        // Use the same profile namespace as viewer-bridge.js and MediaShelf.
        shelfScope = location.origin + '/|' + JSON.stringify([account.user.id, selection.profileId]);
        send();
      }).catch(() => { /* Server video libraries remain available. */ });
    }
    const content = id => $(id)?.textContent?.trim() || '';
    function send() {
      // Scope errors to the visible step. A rejected key on a hidden pane must not
      // follow the user back to their folders or into the next sign-in.
      const step = state.resuming ? 'resume' : newProfile ? 'profile' : state.step;
      checkLocalShelves(step);
      const fieldErrors = {};
      const results = {};
      if (step === 'metadata') {
        for (const id of providers) {
          const result = $('metadataResult-' + id);
          if (result?.textContent) results[id] = { text: result.textContent, error: result.classList.contains('error') };
        }
      }
      const fields = step === 'account' ? ['passwordError', 'bootstrapSecretError']
        : step === 'metadata' ? ['metadataError'] : step === 'libraries' ? ['rootError'] : [];
      for (const id of fields) if (content(id)) fieldErrors[id] = content(id);
      const data = JSON.stringify({ type: 'setupstate', state: {
        ready: Boolean(state.status?.required && (!$('actions').hidden || newProfile)),
        step, ack, shelfScope, busy: Boolean(state.busy || pending), operation: pending,
        serverName: state.status?.serverName || '',
        requiresClaim: state.status?.requiresBootstrapSecret === true && !state.status?.ownerConfigured,
        canBrowse: state.status?.folderBrowse === true,
        title: content('cardTitle'), copy: content('cardCopy'),
        error: content('pageError'), fieldErrors, results, notice, unavailable, listing,
        progress: step === 'ready' ? content('readyProgressCopy') : '',
        summary: step === 'ready' ? Array.from($('readySummary').children,
          row => [row.firstElementChild.textContent, row.lastElementChild.textContent]) : [],
        roots: step === 'libraries' ? state.roots.map(({ id, path, kind, state, message }) =>
          ({ id, path, kind, state, message })) : [],
        configured: state.metadata?.configuredProviders || [],
      }});
      if (data !== last) { last = data; host.postMessage(data); }
    }
    const observer = new MutationObserver(() => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => { queued = false; send(); });
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true,
      attributes: true, attributeFilter: ['hidden', 'disabled', 'data-state', 'class'] });
    send();

    function input(value, limit) {
      const text = typeof value === 'string' ? value : '';
      if (text.length > limit) throw new Error('A setup field is too long.');
      return text;
    }
    async function addFolder(detail, keep) {
      const path = input(detail.path, 4096).trim();
      const kind = detail.kind;
      if (!path || !LIBRARY_SECTIONS.some(section => section.kind === kind))
        throw new Error('Enter a full path and choose a library type.');
      if (keep && (unavailable?.path !== path || unavailable?.kind !== kind))
        throw new Error('Check this folder before saving it as unavailable.');
      unavailable = null;
      try {
        await api('/setup/libraries', { method: 'POST', body: { path, kind, allowUnavailable: keep } });
      } catch (error) {
        if (error.code === 'folder_unavailable' && error.details?.retryable) unavailable = { path, kind };
        throw error;
      }
      listing = null;
      await loadRoots();
      notice = 'Folder added.';
    }

    async function saveLook(detail) {
      if (!newProfile) return;
      if (!/^glyph-(0[1-9]|1[0-2])$/.test(detail.avatar) || !colors.includes(detail.color))
        throw new Error('Select a profile avatar and color.');
      const route = '/profiles/' + encodeURIComponent(newProfile);
      await api(route, { method: 'PATCH', body: { avatarKey: detail.avatar, colorKey: detail.color } });
      newProfile = null;
      await enterStep('libraries');
    }

    async function owner(detail) {
      const name = input(detail.name, 80).trim();
      const password = input(detail.password, 256);
      const serverName = input(detail.server, 80).trim();
      if (!name) throw new Error('Enter the name you want to sign in with.');
      if (password.length < 8) { $('passwordError').textContent = 'The administrator password needs at least 8 characters.'; return; }
      if (password !== input(detail.confirmation, 256)) { $('passwordError').textContent = 'Both administrator passwords must match.'; return; }
      const claim = input(detail.claim, 1024).trim();
      if (state.status.requiresBootstrapSecret && !claim) {
        $('bootstrapSecretError').textContent = 'Enter the bootstrap secret provided by the server operator.'; return;
      }
      const result = await api('/setup/owner', { method: 'POST', body: { name, password,
        serverName: serverName || undefined, sessionMode: state.sessionMode,
        ...(state.status.requiresBootstrapSecret ? { bootstrapSecret: claim } : {}) } });
      if (state.sessionMode === 'cookie') state.csrf = result.csrfToken;
      else state.bearer = result.adminToken;
      state.status = { ...state.status, ...result.setup };
      // The owner is committed. Retry a failed profile update by this exact ID,
      // without creating another account or choosing a profile by name.
      newProfile = result.profile?.id || null;
      if (newProfile) await saveLook(detail);
      else await enterStep('libraries');
    }

    window.addEventListener('loom-setup', async ({ detail = {} }) => {
      if (location.pathname !== '/setup/' || pending || state.busy) return;
      pending = detail.action;
      ack = Number.isSafeInteger(detail.request) ? detail.request : 0;
      notice = '';
      showError('');
      for (const id of ['passwordError', 'bootstrapSecretError', 'rootError', 'metadataError']) $(id).textContent = '';
      send();
      try {
        if (pending === 'reload') { window.location.reload(); return; }
        if (state.resuming) {
          if (pending === 'resume') {
            $('resumeName').value = input(detail.name, 80);
            $('resumePassword').value = input(detail.password, 256);
            await signInToResume();
          }
          return;
        }
        if (newProfile) {
          if (pending === 'profile') await saveLook(detail);
          if (pending === 'skip-profile') { newProfile = null; await enterStep('libraries'); }
          return;
        }
        if (!state.status?.required) return;
        if (state.step === 'account' && pending === 'owner' && !state.status.ownerConfigured) {
          await owner(detail);
        } else if (state.step === 'libraries') {
          switch (pending) {
            case 'add-folder': case 'keep-folder':
              await addFolder(detail, pending === 'keep-folder'); break;
            case 'remove-folder':
              if (state.roots.some(root => root.id === detail.id)) await removeRoot(detail.id);
              break;
            case 'browse': case 'search-folders': {
              if (!state.status.folderBrowse) throw new Error('Enter the full path on the server.');
              const search = pending === 'search-folders';
              const result = await api('/setup/libraries/' + (search ? 'search' : 'browse'), {
                method: 'POST', body: search ? { query: input(detail.query, 120).trim() } : { path: input(detail.path, 4096) || undefined },
              });
              listing = { path: search ? listing?.path || '' : result.path || '',
                parent: search ? listing?.parent : result.parentPath,
                directories: (result.directories || []).map(({ name, path }) => ({ name, path })) };
              break;
            }
            case 'dismiss-folder': listing = null; unavailable = null; break;
            case 'continue':
              if (state.roots.length || detail.allowEmpty === true) {
                await persistStep('metadata'); await enterStep('metadata');
              }
              break;
          }
        } else if (state.step === 'metadata') {
          if (pending === 'metadata') {
            for (const id of providers) {
              $('metadataResult-' + id).textContent = '';
              $('metadataKey-' + id).value = input(detail.keys?.[id], 512);
            }
            await saveMetadata({ skip: detail.skip === true });
          } else if (pending === 'test-metadata' && providers.includes(detail.provider)) {
            const result = $('metadataResult-' + detail.provider);
            const apiKey = input(detail.value, 512).trim();
            result.classList.remove('error');
            result.textContent = 'Testing…';
            try {
              if (!apiKey) throw new Error('Enter a key to test.');
              await api('/setup/metadata/test', { method: 'POST', body: { provider: detail.provider, apiKey } });
              result.textContent = 'Key accepted.';
            } catch (error) {
              if (needsSignIn(error)) throw error;
              result.classList.add('error');
              result.textContent = error.message;
            }
          } else if (pending === 'back') await onBack();
        } else if (state.step === 'ready') {
          if (pending === 'finish') await finish();
          else if (pending === 'back') await onBack();
        }
      } catch (error) {
        if (needsSignIn(error) && state.status?.ownerConfigured) requireSignIn(newProfile ? 'libraries' : state.step);
        else showError(error.message);
      } finally {
        $('resumePassword').value = '';
        for (const id of providers) {
          const field = $('metadataKey-' + id);
          if (field) field.value = '';
        }
        pending = '';
        send();
      }
    });
  };
}
