(() => {
  const apiFetch = window.sidecar?.fetch
    ? window.sidecar.fetch.bind(window.sidecar)
    : window.fetch.bind(window);

  const i18n = () =>
    window.AgyPiI18n || {
      PRESET_ROLES: ['方案审查', '代码审查', '长文本审查', '连通测试', 'Benchmark 评测'],
      getLang: () => 'zh',
      setLang: (l) => l,
      t: (k) => k,
      formatRole: (r) => r,
    };

  const t = (key, vars) => i18n().t(key, vars);

  // ---------- Theme sync (matches host Antigravity light/dark theme) ----------
  function syncScheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f7f7f8)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const theme = lum < 0.5 ? 'dark' : 'light';
    if (document.documentElement.dataset.theme !== theme) {
      document.documentElement.dataset.theme = theme;
    }
  }
  syncScheme();
  new MutationObserver(syncScheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  });

  // ---------- Helpers ----------
  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));

  function formatContextK(tokens) {
    if (!tokens || !Number.isFinite(Number(tokens))) return '—';
    const n = Number(tokens);
    if (n >= 1_000_000) {
      const m = n / 1_000_000;
      return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
    }
    return `${Math.round(n / 1000)}K`;
  }

  function isFreeCost(cost) {
    return Boolean(cost && Number(cost.input) === 0 && Number(cost.output) === 0);
  }

  function formatCost(cost) {
    if (!cost || (cost.input == null && cost.output == null)) return '';
    if (isFreeCost(cost)) return t('free');
    return `$${cost.input} / $${cost.output}`;
  }

  function formatClock(iso) {
    const d = iso ? new Date(iso) : new Date();
    if (Number.isNaN(d.getTime())) return '';
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function formatUsd(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return '$0.00';
    return `$${n.toFixed(n > 0 && n < 0.01 ? 4 : 2)}`;
  }

  // ---------- UI State (zero background polling) ----------
  const ui = {
    data: null,
    loading: true,
    refreshing: false,
    mutating: false,
    testing: false,
    lastFetchAt: 0,
    lastSyncLabel: '',
    statusTone: 'neutral', // 'neutral' | 'ok' | 'err'
    statusText: '',
    otherModelsOpen: false,
    editingRolesModelId: null,
  };

  function getModels() {
    return Array.isArray(ui.data?.models) ? ui.data.models : [];
  }

  function findModel(id) {
    return getModels().find((m) => m.id === id) || null;
  }

  function setStatus(text, tone = 'neutral') {
    ui.statusText = text;
    ui.statusTone = tone;
    ui.lastSyncLabel = formatClock();
  }

  // ---------- API Calls ----------
  async function loadState({ force = false, silent = false } = {}) {
    const now = Date.now();
    if (silent && (ui.refreshing || ui.loading || now - ui.lastFetchAt < 400)) {
      return;
    }
    ui.refreshing = true;
    if (!silent) render();

    try {
      const url = force ? '/api/state?force=1' : '/api/state';
      const resp = await apiFetch(url, { method: 'GET' });
      const payload = await resp.json();
      if (!resp.ok || payload?.ready === false) {
        throw new Error(payload?.error || `HTTP ${resp.status}`);
      }
      ui.data = payload;
      ui.lastFetchAt = Date.now();
      ui.lastSyncLabel = formatClock(payload.updatedAt);
      if (force) {
        setStatus(t('statusRefreshed'), 'neutral');
      } else if (!ui.statusText) {
        ui.statusText = t('statusSynced');
        ui.statusTone = 'neutral';
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatus(t('statusError', { error: msg }), 'err');
    } finally {
      ui.loading = false;
      ui.refreshing = false;
      render();
    }
  }

  async function mutateProfile(payload, onSuccessMessage) {
    if (ui.mutating) return;
    ui.mutating = true;
    render();
    try {
      const resp = await apiFetch('/api/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const next = await resp.json();
      if (!resp.ok || next?.ready === false || next?.ok === false) {
        throw new Error(next?.error || `HTTP ${resp.status}`);
      }
      ui.data = next;
      ui.lastFetchAt = Date.now();
      setStatus(onSuccessMessage, 'neutral');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatus(t('statusError', { error: msg }), 'err');
    } finally {
      ui.mutating = false;
      render();
    }
  }

  async function runConnectionTest() {
    if (ui.testing) return;
    ui.testing = true;
    setStatus(t('statusTesting'), 'neutral');
    render();

    try {
      const modelId = ui.data?.testModel || ui.data?.defaultReviewer || undefined;
      const resp = await apiFetch('/api/test-connection', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(modelId ? { modelId } : {}),
      });
      const res = await resp.json();
      if (!resp.ok || !res?.ok) {
        throw new Error(res?.error || `HTTP ${resp.status}`);
      }
      const sec = res.durationMs != null ? (Number(res.durationMs) / 1000).toFixed(1) : '—';
      setStatus(
        t('statusTestOk', {
          model: res.model || modelId || 'pi',
          sec,
          cost: formatUsd(res.costUsd),
        }),
        'ok'
      );
      // Re-sync gateway status quietly after a successful test
      await loadState({ force: false, silent: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatus(t('statusTestFail', { error: msg }), 'err');
    } finally {
      ui.testing = false;
      render();
    }
  }

  // ---------- Renderers ----------
  function renderHeader(models) {
    const appEl = document.getElementById('app');
    const version = appEl?.dataset?.version || '';
    const online = Boolean(ui.data?.gateway?.online);
    const enabledModels = models.filter((m) => m.enabled);
    const readyCount = online ? enabledModels.length : 0;

    return `
      <header class="panel-header">
        <div class="header-left">
          <h1 class="panel-title truncate">${esc(t('title'))}</h1>
          ${version ? `<span class="version-tag tabular-nums">${esc(version)}</span>` : ''}
          ${ui.data ? `<span class="ready-count tabular-nums">${readyCount}/${enabledModels.length} ${esc(t('readyCountSuffix'))}</span>` : ''}
        </div>
        <div class="header-actions">
          <button
            type="button"
            class="btn"
            data-action="refresh"
            title="${esc(t('refreshTitle'))}"
            ${ui.refreshing ? 'disabled' : ''}
          >
            <span class="${ui.refreshing ? 'spin-once' : ''}" aria-hidden="true">↻</span>
            <span>${esc(t('refresh'))}</span>
          </button>
          <button
            type="button"
            class="btn btn-lang"
            data-action="toggle-lang"
            title="${esc(t('langTitle'))}"
          >${esc(t('langBtn'))}</button>
        </div>
      </header>
    `;
  }

  function renderGatewayBar() {
    const pi = ui.data?.pi || {};
    const gw = ui.data?.gateway || {};
    const online = Boolean(gw.online);
    const hostPort = gw.host && gw.port ? `${gw.host}:${gw.port}` : '—';
    const cliText = pi.installed
      ? `pi${pi.version ? ` v${pi.version}` : ''}`
      : t('piMissing');
    const latencyText = online && gw.latencyMs != null ? ` · ${gw.latencyMs}ms` : '';

    return `
      <section class="gateway-bar" aria-label="Pi and Magpie status">
        <div class="gateway-info">
          <span class="dot ${!pi.installed ? 'dot-warn' : online ? 'dot-ok' : 'dot-err'}" aria-hidden="true"></span>
          <span class="gateway-cli mono">${esc(cliText)}</span>
          <span class="gateway-meta">${esc(t('gatewayLabel'))} (${esc(hostPort)}) · ${esc(online ? t('online') : t('offline'))}${esc(latencyText)}</span>
        </div>
        <button
          type="button"
          class="btn btn-compact ${online ? 'tone-ok' : 'tone-err'}"
          data-action="test-conn"
          ${ui.testing || !pi.installed ? 'disabled' : ''}
        >${esc(ui.testing ? t('testing') : t('testConn'))}</button>
      </section>
    `;
  }

  function renderToggle(model) {
    return `
      <button
        type="button"
        role="switch"
        aria-checked="${model.enabled ? 'true' : 'false'}"
        aria-label="${esc(t('toggleModelAria', { name: model.name || model.id }))}"
        data-action="toggle-enabled"
        data-id="${esc(model.id)}"
        class="toggle-btn"
        ${ui.mutating ? 'disabled' : ''}
      ><span class="toggle-knob"></span></button>
    `;
  }

  function renderEffortControl(model) {
    const levels = Array.isArray(model.supportedLevels) ? model.supportedLevels : [];
    if (levels.length === 0) return '';
    const activeLevel = model.effectiveThinking || model.thinking || null;

    const btns = levels
      .map((lv) => {
        const active = activeLevel === lv;
        const label = lv === 'medium' ? 'med' : lv;
        return `
          <button
            type="button"
            data-action="set-thinking"
            data-id="${esc(model.id)}"
            data-level="${esc(lv)}"
            class="effort-btn mono ${active ? 'active' : ''}"
            ${ui.mutating ? 'disabled' : ''}
          >${esc(label)}</button>
        `;
      })
      .join('');

    return `
      <div class="effort-row">
        <span class="effort-label">${esc(t('effortLabel'))}</span>
        <div class="effort-group" role="group" aria-label="${esc(model.name || model.id)} ${esc(t('effortLabel'))}">
          ${btns}
        </div>
      </div>
    `;
  }

  function renderRolesSection(model) {
    const roles = Array.isArray(model.roles) ? model.roles : [];
    const editing = ui.editingRolesModelId === model.id;
    const presets = i18n().PRESET_ROLES;

    const tagsHtml = roles
      .map((role) => {
        const display = i18n().formatRole(role);
        return `
          <span class="role-chip">
            <span>${esc(display)}</span>
            ${
              editing
                ? `<button type="button" class="role-remove-btn" data-action="remove-role" data-id="${esc(model.id)}" data-role="${esc(role)}" aria-label="${esc(t('removeTagAria', { tag: display }))}">×</button>`
                : ''
            }
          </span>
        `;
      })
      .join('');

    const editorHtml = editing
      ? `
        <div class="role-editor">
          <div class="role-editor-presets">
            ${presets
              .map((preset) => {
                const active = roles.includes(preset);
                return `
                  <button
                    type="button"
                    class="role-chip role-chip-btn ${active ? 'is-active' : ''}"
                    data-action="toggle-role"
                    data-id="${esc(model.id)}"
                    data-role="${esc(preset)}"
                    ${ui.mutating ? 'disabled' : ''}
                  >${active ? '✓ ' : '+ '}${esc(i18n().formatRole(preset))}</button>
                `;
              })
              .join('')}
          </div>
          <form class="role-editor-form" data-role-form="${esc(model.id)}">
            <input
              type="text"
              class="role-input"
              name="role"
              maxlength="32"
              placeholder="${esc(t('addTagPlaceholder'))}"
              autocomplete="off"
            />
            <button type="submit" class="btn btn-compact" ${ui.mutating ? 'disabled' : ''}>${esc(t('addTagBtn'))}</button>
          </form>
        </div>
      `
      : '';

    return `
      <div class="roles-row">
        ${tagsHtml}
        <button
          type="button"
          class="role-edit-toggle"
          data-action="toggle-role-editor"
          data-id="${esc(model.id)}"
        >${esc(editing ? t('doneTags') : `+ ${t('editTags')}`)}</button>
      </div>
      ${editorHtml}
    `;
  }

  function renderEnabledCards(enabledModels) {
    if (ui.loading && !ui.data) {
      return `<div class="empty-card">${esc(t('loading'))}</div>`;
    }
    const allModels = getModels();
    if (allModels.length === 0) {
      return `<div class="empty-card">${esc(t('emptyNoModels'))}</div>`;
    }
    if (enabledModels.length === 0) {
      return `<div class="empty-card">${esc(t('emptyNoEnabled'))}</div>`;
    }

    const online = Boolean(ui.data?.gateway?.online);
    const defaultId = ui.data?.defaultReviewer || null;

    return enabledModels
      .map((m) => {
        const isDefault = m.id === defaultId || Boolean(m.isDefault);
        const dotClass = online ? 'dot-ok' : 'dot-err';
        const ctxStr = `${t('ctxPrefix')} ${formatContextK(m.contextWindow)}`;
        const costStr = formatCost(m.cost);
        const free = isFreeCost(m.cost);

        return `
          <article class="model-card ${isDefault ? 'is-default' : ''}">
            <div class="card-row-flex">
              <div class="card-title-group">
                <span class="dot ${dotClass}" aria-hidden="true"></span>
                <span class="model-name">${esc(m.name || m.id)}</span>
                <span class="pill pill-channel mono">${esc(m.channel || 'magpie')}</span>
                ${isDefault ? `<span class="pill pill-badge tone-primary">${esc(t('defaultBadge'))}</span>` : ''}
                ${!online ? `<span class="pill tone-err">${esc(t('offlineBadge'))}</span>` : ''}
              </div>
              <div class="card-controls">
                ${
                  !isDefault
                    ? `<button type="button" class="btn btn-compact" data-action="set-default" data-id="${esc(m.id)}" ${ui.mutating ? 'disabled' : ''}>${esc(t('setDefault'))}</button>`
                    : ''
                }
                ${renderToggle(m)}
              </div>
            </div>

            <div class="card-row-flex">
              <span class="model-id mono truncate" title="${esc(m.id)}">${esc(m.id)}</span>
              <div class="meta-pills tabular-nums">
                <span class="pill pill-meta tone-muted" title="${esc(t('syncedFromMagpie'))}">${esc(ctxStr)}</span>
                ${costStr ? `<span class="pill pill-meta ${free ? 'tone-ok' : 'tone-muted'}">${esc(costStr)}</span>` : ''}
              </div>
            </div>

            ${renderEffortControl(m)}
            ${renderRolesSection(m)}
          </article>
        `;
      })
      .join('');
  }

  function renderOtherModels(disabledModels, enabledCount) {
    if (disabledModels.length === 0) return '';
    const isOpen = ui.otherModelsOpen || enabledCount === 0;

    const rows = disabledModels
      .map((m) => {
        const ctxStr = `${t('ctxPrefix')} ${formatContextK(m.contextWindow)}`;
        const costStr = formatCost(m.cost);
        const free = isFreeCost(m.cost);

        return `
          <div class="other-model-row">
            <div class="other-model-main">
              <div class="other-model-head">
                <span class="model-name">${esc(m.name || m.id)}</span>
                <span class="pill pill-channel mono">${esc(m.channel || 'magpie')}</span>
              </div>
              <div class="other-model-sub tabular-nums">
                <span class="mono truncate" title="${esc(m.id)}">${esc(m.id)}</span>
                <span>·</span>
                <span>${esc(ctxStr)}</span>
                ${costStr ? `<span>·</span><span class="${free ? 'tone-ok pill' : ''}">${esc(costStr)}</span>` : ''}
              </div>
            </div>
            ${renderToggle(m)}
          </div>
        `;
      })
      .join('');

    return `
      <section class="other-models-card">
        <details class="pi-details" id="other-models-details" ${isOpen ? 'open' : ''}>
          <summary>${esc(t('otherModels', { count: disabledModels.length }))}</summary>
          <div class="other-models-list">${rows}</div>
        </details>
      </section>
    `;
  }

  function renderFooter() {
    const text = ui.statusText || t('statusSynced');
    const toneClass = ui.statusTone === 'ok' ? 'is-ok' : ui.statusTone === 'err' ? 'is-err' : '';

    return `
      <footer class="status-footer ${toneClass}">
        <span class="status-text" title="${esc(text)}">${esc(text)}</span>
        ${ui.lastSyncLabel ? `<span class="status-time tabular-nums">${esc(ui.lastSyncLabel)}</span>` : ''}
      </footer>
    `;
  }

  function render() {
    const root = document.getElementById('app');
    if (!root) return;
    const models = getModels();
    const enabledModels = models.filter((m) => m.enabled);
    const disabledModels = models.filter((m) => !m.enabled);

    root.innerHTML = `
      ${renderHeader(models)}
      ${renderGatewayBar()}
      <main class="cards-list" aria-label="External Pi models">
        ${renderEnabledCards(enabledModels)}
      </main>
      ${renderOtherModels(disabledModels, enabledModels.length)}
      ${renderFooter()}
    `;

    const detailsEl = document.getElementById('other-models-details');
    if (detailsEl) {
      detailsEl.addEventListener('toggle', () => {
        ui.otherModelsOpen = detailsEl.open;
      });
    }
  }

  // ---------- Event Delegation ----------
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.getAttribute('data-action');
    const id = btn.getAttribute('data-id');

    if (action === 'toggle-lang') {
      const nextLang = i18n().getLang() === 'zh' ? 'en' : 'zh';
      i18n().setLang(nextLang);
      document.documentElement.lang = nextLang === 'en' ? 'en' : 'zh-CN';
      render();
      return;
    }

    if (action === 'refresh') {
      loadState({ force: true, silent: false });
      return;
    }

    if (action === 'test-conn') {
      runConnectionTest();
      return;
    }

    if (action === 'set-default' && id) {
      mutateProfile({ action: 'setDefault', modelId: id }, t('statusSavedDefault', { id }));
      return;
    }

    if (action === 'set-thinking' && id) {
      const level = btn.getAttribute('data-level');
      const m = findModel(id);
      if (!level || !m) return;
      mutateProfile(
        { action: 'setThinking', modelId: id, thinking: level },
        t('statusSavedThinking', { name: m.name || id, level })
      );
      return;
    }

    if (action === 'toggle-enabled' && id) {
      const m = findModel(id);
      if (!m) return;
      const nextEnabled = !m.enabled;
      if (!nextEnabled && ui.editingRolesModelId === id) {
        ui.editingRolesModelId = null;
      }
      mutateProfile(
        { action: 'setEnabled', modelId: id, enabled: nextEnabled },
        nextEnabled ? t('statusSavedEnabled', { id }) : t('statusSavedDisabled', { id })
      );
      return;
    }

    if (action === 'toggle-role-editor' && id) {
      ui.editingRolesModelId = ui.editingRolesModelId === id ? null : id;
      render();
      return;
    }

    if (action === 'toggle-role' && id) {
      const role = btn.getAttribute('data-role');
      const m = findModel(id);
      if (!role || !m) return;
      const cur = Array.isArray(m.roles) ? m.roles : [];
      const nextRoles = cur.includes(role) ? cur.filter((r) => r !== role) : [...cur, role];
      mutateProfile(
        { action: 'setRoles', modelId: id, roles: nextRoles },
        t('statusSavedRoles', { name: m.name || id })
      );
      return;
    }

    if (action === 'remove-role' && id) {
      const role = btn.getAttribute('data-role');
      const m = findModel(id);
      if (!role || !m) return;
      const cur = Array.isArray(m.roles) ? m.roles : [];
      const nextRoles = cur.filter((r) => r !== role);
      mutateProfile(
        { action: 'setRoles', modelId: id, roles: nextRoles },
        t('statusSavedRoles', { name: m.name || id })
      );
    }
  });

  document.addEventListener('submit', (e) => {
    const form = e.target.closest('[data-role-form]');
    if (!form) return;
    e.preventDefault();
    const id = form.getAttribute('data-role-form');
    const input = form.querySelector('input[name="role"]');
    const raw = (input?.value || '').trim();
    const m = findModel(id);
    if (!raw || !m) return;
    const cur = Array.isArray(m.roles) ? m.roles : [];
    const nextRoles = cur.includes(raw) ? cur : [...cur, raw];
    if (input) input.value = '';
    mutateProfile(
      { action: 'setRoles', modelId: id, roles: nextRoles },
      t('statusSavedRoles', { name: m.name || id })
    );
  });

  // ---------- Focus & visibility auto-sync (zero background polling) ----------
  window.addEventListener('focus', () => {
    loadState({ force: false, silent: true });
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      loadState({ force: false, silent: true });
    }
  });

  // ---------- Init ----------
  document.documentElement.lang = i18n().getLang() === 'en' ? 'en' : 'zh-CN';
  render();
  loadState({ force: false, silent: false });
})();
