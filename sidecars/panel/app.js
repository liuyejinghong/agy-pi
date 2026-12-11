(() => {
  const apiFetch = window.sidecar?.fetch
    ? window.sidecar.fetch.bind(window.sidecar)
    : window.fetch.bind(window);

  const i18n = () =>
    window.AgyRelayI18n ||
    window.AgyPiI18n || {
      PRESET_ROLES: ['方案审查', '代码审查', '长文本审查', '外部 Worker', '连通测试', 'Benchmark 评测'],
      getLang: () => 'zh',
      setLang: (l) => l,
      t: (k) => k,
      formatRole: (r) => r,
    };

  const t = (key, vars) => i18n().t(key, vars);

  const REFRESH_SVG =
    '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.45-3.72"/><path d="M13.5 2.75v2.75h-2.75"/></svg>';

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
    if (n >= 1000) return `${Math.round(n / 1000)}K`;
    return String(n);
  }

  function isFreeCost(cost) {
    return Boolean(cost && Number(cost.input) === 0 && Number(cost.output) === 0);
  }

  function formatCost(cost) {
    if (!cost || (cost.input == null && cost.output == null)) return '';
    if (isFreeCost(cost)) return t('free');
    return `$${cost.input}/$${cost.output}`;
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

  function formatPct(rate) {
    if (rate === null || rate === undefined || !Number.isFinite(Number(rate))) return '—';
    return `${Math.round(Number(rate) * 100)}%`;
  }

  function formatDuration(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '—';
    if (n < 1000) return `${Math.round(n)}ms`;
    const sec = n / 1000;
    if (sec < 60) return `${sec.toFixed(1)}s`;
    const min = Math.floor(sec / 60);
    const rem = Math.round(sec % 60);
    return `${min}m${rem}s`;
  }

  // ---------- UI State ----------
  const ui = {
    activeTab: 'workers', // 'workers' | 'models' | 'usage'
    data: null,
    workers: [],
    workerSummary: { total: 0, running: 0, idle: 0, failed: 0, closed: 0 },
    workersEtag: null,
    workersStatTag: null,
    showClosed: false,
    selectedJobId: null,
    selectedJobDetail: null,
    detailTab: 'events', // 'events' | 'diff' | 'info'
    usage: null,
    usageDays: 7,
    loading: true,
    refreshing: false,
    mutating: false,
    testing: false,
    pingResults: Object.create(null),
    lastFetchAt: 0,
    lastSyncLabel: '',
    statusTone: 'neutral',
    statusText: '',
    otherModelsOpen: false,
    modelFilter: 'all', // 'all' | 'pi' | 'opencode' | 'zcode' | 'free'
    modelSearch: '',
    showAllMirrors: false,
    openProviderGroups: new Set(),
    editingRolesModelId: null,
    pollTimer: null,
    workersInFlight: false,
    workersReqSeq: 0,
    detailReqSeq: 0,
    usageReqSeq: 0,
    workersPollErrors: 0,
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

  // ---------- Two-Speed Visibility-Gated Polling (0 polling when hidden) ----------
  function clearPollTimer() {
    if (ui.pollTimer) {
      clearTimeout(ui.pollTimer);
      ui.pollTimer = null;
    }
  }

  function scheduleNextPoll() {
    clearPollTimer();
    if (document.visibilityState !== 'visible') {
      return;
    }
    const hasRunning = ui.workers.some((w) => w.effectiveStatus === 'running');
    const onWorkersTab = ui.activeTab === 'workers';
    const baseMs = hasRunning
      ? onWorkersTab
        ? 2000
        : 4000
      : onWorkersTab
        ? 2500
        : 5000;
    const backoffMs = Math.min(16000, baseMs * Math.pow(2, Math.min(3, ui.workersPollErrors)));
    ui.pollTimer = setTimeout(() => {
      ui.pollTimer = null;
      loadWorkers({ silent: true, checkEtag: true });
    }, backoffMs);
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

  async function loadWorkers({ silent = false, checkEtag = false } = {}) {
    if (silent && ui.workersInFlight) return;
    const reqSeq = ++ui.workersReqSeq;
    ui.workersInFlight = true;
    try {
      const params = new URLSearchParams();
      if (ui.showClosed) params.set('all', '1');
      if (checkEtag) {
        if (ui.workersEtag) params.set('ifNoneMatch', ui.workersEtag);
        if (ui.workersStatTag) params.set('ifStatTag', ui.workersStatTag);
        const hasRunning = ui.workers.some((w) => w.effectiveStatus === 'running');
        if (!hasRunning) params.set('idle', '1');
      }
      const qs = params.toString();
      const url = qs ? `/api/workers?${qs}` : '/api/workers';
      const resp = await apiFetch(url, { method: 'GET' });
      const payload = await resp.json();
      if (reqSeq !== ui.workersReqSeq) return;
      if (!resp.ok || payload?.ok === false) {
        throw new Error(payload?.error || `HTTP ${resp.status}`);
      }
      ui.workersPollErrors = 0;
      if (payload.unchanged) {
        if (payload.statTag) ui.workersStatTag = payload.statTag;
        if (payload.etag) ui.workersEtag = payload.etag;
        return;
      }
      const changed = !checkEtag || payload.etag !== ui.workersEtag;
      ui.workers = Array.isArray(payload.jobs) ? payload.jobs : [];
      ui.workerSummary = payload.summary || ui.workerSummary;
      ui.workersEtag = payload.etag || null;
      ui.workersStatTag = payload.statTag || null;

      if (ui.selectedJobId && changed) {
        await loadWorkerDetail(ui.selectedJobId, { silent: true });
      }
      if (changed || !silent) {
        render();
      }
    } catch (err) {
      if (reqSeq !== ui.workersReqSeq) return;
      ui.workersPollErrors += 1;
      if (!silent) {
        const msg = err instanceof Error ? err.message : String(err);
        setStatus(t('statusError', { error: msg }), 'err');
        render();
      }
    } finally {
      if (reqSeq === ui.workersReqSeq) {
        ui.workersInFlight = false;
        scheduleNextPoll();
      }
    }
  }

  async function loadWorkerDetail(jobId, { silent = false } = {}) {
    const reqSeq = ++ui.detailReqSeq;
    try {
      const resp = await apiFetch(`/api/workers/detail?jobId=${encodeURIComponent(jobId)}`, {
        method: 'GET',
      });
      const payload = await resp.json();
      if (!resp.ok || payload?.ok === false) {
        throw new Error(payload?.error || `HTTP ${resp.status}`);
      }
      if (reqSeq !== ui.detailReqSeq || ui.selectedJobId !== jobId) return;
      ui.selectedJobDetail = payload;
      if (!silent) render();
    } catch (err) {
      if (reqSeq !== ui.detailReqSeq) return;
      if (!silent) {
        const msg = err instanceof Error ? err.message : String(err);
        setStatus(t('statusError', { error: msg }), 'err');
        render();
      }
    }
  }

  async function loadUsage({ silent = false } = {}) {
    const reqSeq = ++ui.usageReqSeq;
    const requestedDays = ui.usageDays;
    try {
      const resp = await apiFetch(`/api/usage?days=${requestedDays}`, { method: 'GET' });
      const payload = await resp.json();
      if (!resp.ok || payload?.ok === false) {
        throw new Error(payload?.error || `HTTP ${resp.status}`);
      }
      if (reqSeq !== ui.usageReqSeq || ui.usageDays !== requestedDays) return;
      ui.usage = payload;
      render();
    } catch (err) {
      if (reqSeq !== ui.usageReqSeq) return;
      if (!silent) {
        const msg = err instanceof Error ? err.message : String(err);
        setStatus(t('statusError', { error: msg }), 'err');
        render();
      }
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

  async function runWorkerAction(endpoint, jobId, onSuccess) {
    if (ui.mutating) return;
    ui.mutating = true;
    render();
    try {
      const resp = await apiFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId }),
      });
      const res = await resp.json();
      if (!resp.ok || res?.ok === false) {
        throw new Error(res?.error || `HTTP ${resp.status}`);
      }
      setStatus(onSuccess(res), 'ok');
      await loadWorkers({ silent: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatus(t('statusError', { error: msg }), 'err');
    } finally {
      ui.mutating = false;
      render();
    }
  }

  async function pingSingleModel(modelId, { quietBanner = false } = {}) {
    if (!modelId) return false;
    if (ui.pingResults[modelId]?.status === 'testing') return false;
    ui.pingResults[modelId] = { status: 'testing', at: Date.now() };
    if (!quietBanner) {
      setStatus(t('statusTestingModel', { model: modelId }), 'neutral');
    }
    render();

    try {
      const resp = await apiFetch('/api/test-connection', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelId }),
      });
      const res = await resp.json();
      if (!resp.ok || !res?.ok) {
        throw new Error(res?.error || `HTTP ${resp.status}`);
      }
      const inputTokens = Number(res.freshInputTokens || 0) + Number(res.cacheReadTokens || 0);
      const outputTokens = Number(res.outputTokens || 0);
      const totalTokens = Number(res.totalTokens ?? inputTokens + outputTokens);
      const sec = res.durationMs != null ? (Number(res.durationMs) / 1000).toFixed(1) : '—';
      ui.pingResults[modelId] = {
        status: 'ok',
        durationMs: res.durationMs ?? null,
        inputTokens,
        outputTokens,
        totalTokens,
        thinking: res.thinking || 'min',
        costUsd: res.costUsd ?? 0,
        at: Date.now(),
      };
      if (!quietBanner) {
        setStatus(
          t('statusTestOk', {
            model: res.model || modelId,
            thinking: res.thinking || 'min',
            sec,
            tokens: totalTokens,
            cost: formatUsd(res.costUsd),
          }),
          'ok'
        );
      }
      render();
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ui.pingResults[modelId] = {
        status: 'fail',
        error: msg,
        at: Date.now(),
      };
      if (!quietBanner) {
        setStatus(t('statusTestFail', { model: modelId, error: msg }), 'err');
      }
      render();
      return false;
    }
  }

  async function runConnectionTest() {
    if (ui.testing) return;
    const enabled = getModels().filter((m) => m.enabled);
    if (enabled.length === 0) return;

    ui.testing = true;
    setStatus(t('statusTestingAll', { count: enabled.length }), 'neutral');
    render();

    let passed = 0;
    const queue = enabled.map((m) => m.id);
    const concurrency = Math.min(3, queue.length);
    const workers = Array.from({ length: concurrency }, async () => {
      while (queue.length > 0) {
        const nextId = queue.shift();
        if (!nextId) break;
        const ok = await pingSingleModel(nextId, { quietBanner: true });
        if (ok) passed += 1;
      }
    });

    try {
      await Promise.all(workers);
      setStatus(
        t('statusTestAllDone', { ok: passed, total: enabled.length }),
        passed === enabled.length ? 'ok' : 'err'
      );
      await loadState({ force: false, silent: true });
    } finally {
      ui.testing = false;
      render();
    }
  }

  function renderPingBadge(modelId) {
    const info = ui.pingResults[modelId];
    if (!info) return '';
    if (info.status === 'testing') {
      return `<span class="pill pill-badge ping-badge is-testing">${esc(t('testing'))}</span>`;
    }
    if (info.status === 'ok') {
      const sec = info.durationMs != null ? (Number(info.durationMs) / 1000).toFixed(1) : '—';
      const tokShort = info.totalTokens > 0 ? ` · ${formatContextK(info.totalTokens)}t` : '';
      const tip = t('pingDetailOk', {
        thinking: info.thinking || 'min',
        inTok: info.inputTokens ?? 0,
        outTok: info.outputTokens ?? 0,
        sec,
        cost: formatUsd(info.costUsd),
      });
      return `<span class="pill pill-badge ping-badge is-ok tabular-nums" title="${esc(tip)}">✓ ${esc(sec)}s${esc(tokShort)}</span>`;
    }
    const tip = t('pingDetailFail', { error: info.error || 'unknown error' });
    return `<span class="pill pill-badge ping-badge is-err" title="${esc(tip)}">✗ ${esc(t('pingFailShort'))}</span>`;
  }

  // ---------- Renderers ----------
  function isModelReady(model) {
    if (typeof model?.ready === 'boolean') return model.ready;
    const online = Boolean(ui.data?.gateway?.online);
    const harnessInstalled =
      model?.harness === 'opencode'
        ? Boolean(ui.data?.opencode?.installed)
        : model?.harness === 'zcode'
          ? Boolean(ui.data?.zcode?.installed)
          : Boolean(ui.data?.pi?.installed);
    const authReady = model?.authReady !== false;
    return harnessInstalled && authReady && (!model?.isLocal || online);
  }

  function formatHarnessShort(harness) {
    if (harness === 'opencode') return 'oc';
    if (harness === 'zcode') return 'zc';
    return 'pi';
  }

  function formatHarnessTag(model) {
    const h = formatHarnessShort(model?.harness);
    const prov = model?.channel || model?.provider || 'magpie';
    return `${h} · ${prov}`;
  }

  function renderHeader(models) {
    const appEl = document.getElementById('app');
    const version = appEl?.dataset?.version || '';
    const pi = ui.data?.pi || {};
    const oc = ui.data?.opencode || {};
    const zc = ui.data?.zcode || {};
    const gw = ui.data?.gateway || {};
    const online = Boolean(gw.online);
    const anyHarness = Boolean(pi.installed || oc.installed || zc.installed);
    const enabledModels = models.filter((m) => m.enabled);
    const readyCount = enabledModels.filter((m) => isModelReady(m)).length;
    const hostPort = gw.host && gw.port ? `${gw.host}:${gw.port}` : '—';
    const piText = pi.installed
      ? `pi${pi.version ? ` ${pi.version}` : ''}`
      : t('piMissing');
    const ocText = oc.installed ? `oc${oc.version ? ` ${oc.version}` : ''}` : '';
    const zcText = zc.installed ? `zc${zc.version ? ` ${zc.version}` : ''}` : '';
    const latency = online && gw.latencyMs != null ? ` ${gw.latencyMs}ms` : '';
    const gwTip = [
      piText,
      ocText,
      zcText,
      `${t('gatewayLabel')} (${hostPort})`,
      `${readyCount}/${enabledModels.length} ${t('readyCountSuffix')}`,
    ]
      .filter(Boolean)
      .join(' · ');

    const headerOk = readyCount > 0 || online || oc.installed || zc.installed;

    return `
      <header class="panel-header">
        <div class="header-left">
          <h1 class="panel-title truncate">${esc(t('title'))}</h1>
          ${version ? `<span class="version-tag tabular-nums">${esc(version)}</span>` : ''}
          ${
            ui.data
              ? `<span class="gw-pill tabular-nums" title="${esc(gwTip)}">
                  <span class="dot ${!anyHarness ? 'dot-warn' : headerOk ? 'dot-ok' : 'dot-err'}" aria-hidden="true"></span>
                  <span class="mono">${esc(piText)}</span>
                  ${ocText ? `<span class="gw-sep">·</span><span class="mono">${esc(ocText)}</span>` : ''}
                  ${zcText ? `<span class="gw-sep">·</span><span class="mono">${esc(zcText)}</span>` : ''}
                  <span class="gw-sep">·</span>
                  <span>${esc(online ? `Magpie${latency}` : t('offline'))}</span>
                </span>`
              : ''
          }
        </div>
        <div class="header-actions">
          <button
            type="button"
            class="btn btn-compact ${headerOk ? 'tone-ok' : 'tone-err'}"
            data-action="test-conn"
            title="${esc(t('testAllEnabledTitle'))}"
            ${ui.testing || !anyHarness || enabledModels.length === 0 ? 'disabled' : ''}
          >${esc(
            ui.testing
              ? t('testing')
              : enabledModels.length > 0
                ? t('testAllEnabled', { count: enabledModels.length })
                : t('testConn')
          )}</button>
          <button
            type="button"
            class="icon-btn ${ui.refreshing ? 'is-spinning' : ''}"
            data-action="refresh"
            title="${esc(t('refreshTitle'))}"
            aria-label="${esc(t('refresh'))}"
            ${ui.refreshing ? 'disabled' : ''}
          >${REFRESH_SVG}</button>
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

  function renderTabs() {
    const runCount = ui.workerSummary?.running || 0;
    const tabs = [
      { id: 'workers', label: t('tabWorkers'), badge: runCount > 0 ? String(runCount) : '' },
      { id: 'models', label: t('tabModels'), badge: '' },
      { id: 'usage', label: t('tabUsage'), badge: '' },
    ];
    return `
      <nav class="tab-bar" role="tablist">
        ${tabs
          .map(
            (tab) => `
          <button
            type="button"
            role="tab"
            aria-selected="${ui.activeTab === tab.id ? 'true' : 'false'}"
            class="tab-btn ${ui.activeTab === tab.id ? 'is-active' : ''}"
            data-action="switch-tab"
            data-tab="${esc(tab.id)}"
          >
            <span>${esc(tab.label)}</span>
            ${tab.badge ? `<span class="tab-badge tabular-nums">${esc(tab.badge)}</span>` : ''}
          </button>
        `
          )
          .join('')}
      </nav>
    `;
  }

  function renderStatusBanner() {
    if (!ui.statusText) return '';
    const toneClass = ui.statusTone === 'ok' ? 'is-ok' : ui.statusTone === 'err' ? 'is-err' : '';
    return `
      <div class="status-banner ${toneClass}" role="status">
        <span class="status-text" title="${esc(ui.statusText)}">${esc(ui.statusText)}</span>
        <div class="status-right">
          ${ui.lastSyncLabel ? `<span class="status-time tabular-nums">${esc(ui.lastSyncLabel)}</span>` : ''}
          <button type="button" class="status-dismiss" data-action="dismiss-status" aria-label="Dismiss">×</button>
        </div>
      </div>
    `;
  }

  // ---------- Tab 1: Workers ----------
  function statusDotClass(status) {
    if (status === 'running') return 'dot-pulse';
    if (status === 'idle' || status === 'completed') return 'dot-ok';
    if (status === 'failed' || status === 'orphaned') return 'dot-err';
    return 'dot-warn';
  }

  function renderWorkerDetailDrawer(job) {
    if (ui.selectedJobId !== job.jobId) return '';
    const detail = ui.selectedJobDetail;
    if (!detail || detail.jobId !== job.jobId) {
      return `<div class="worker-drawer"><div class="drawer-empty">${esc(t('loading'))}</div></div>`;
    }

    let bodyHtml = '';
    if (ui.detailTab === 'events') {
      const events = Array.isArray(detail.recentEvents) ? detail.recentEvents : [];
      if (events.length === 0) {
        bodyHtml = `<div class="drawer-empty">${esc(t('noEvents'))}</div>`;
      } else {
        bodyHtml = `<ul class="event-list">
          ${events
            .slice(-20)
            .reverse()
            .map((ev) => {
              const label = ev.tool
                ? `${ev.type}: ${ev.tool}${ev.isError ? ' (err)' : ''}`
                : ev.type;
              const summary = ev.summary || ev.promptPreview || ev.error || '';
              return `<li class="event-row">
                <span class="event-time mono tabular-nums">${esc(formatClock(ev.ts))}</span>
                <span class="event-type mono">${esc(label)}</span>
                ${summary ? `<span class="event-summary truncate" title="${esc(summary)}">${esc(summary)}</span>` : ''}
              </li>`;
            })
            .join('')}
        </ul>`;
      }
    } else if (ui.detailTab === 'diff') {
      const files = Array.isArray(detail.diff?.files) ? detail.diff.files : [];
      if (files.length === 0) {
        bodyHtml = `<div class="drawer-empty">${esc(t('noDiff'))}</div>`;
      } else {
        bodyHtml = `
          <ul class="diff-file-list">
            ${files
              .map(
                (f) => `<li class="diff-file-row mono">
                <span class="diff-status">${esc(f.status || 'M')}</span>
                <span class="diff-path truncate" title="${esc(f.path)}">${esc(f.path)}</span>
                <span class="diff-stat tabular-nums">+${esc(f.added || 0)} -${esc(f.deleted || 0)}</span>
              </li>`
              )
              .join('')}
          </ul>
          ${
            detail.diff?.patch
              ? `<pre class="diff-patch mono">${esc(detail.diff.patch.slice(0, 6000))}</pre>`
              : ''
          }
        `;
      }
    } else {
      const meta = detail.meta || {};
      const st = detail.state || {};
      const h = st.harness || meta.harness || 'pi';
      const prov = st.provider || meta.provider || 'magpie';
      bodyHtml = `
        <dl class="info-grid mono">
          <dt>jobId</dt><dd>${esc(detail.jobId)}</dd>
          <dt>harness</dt><dd>${esc(h)} · ${esc(prov)}</dd>
          <dt>cwd</dt><dd class="truncate" title="${esc(meta.cwd || st.cwd || '')}">${esc(meta.cwd || st.cwd || '—')}</dd>
          <dt>preset</dt><dd>${esc(meta.preset || st.preset || 'worker')}</dd>
          <dt>session</dt><dd>${detail.sessionExists ? `${Math.round(detail.sessionBytes / 1024)} KB` : 'expired'}</dd>
          ${meta.allowWrite?.length ? `<dt>whitelist</dt><dd>${esc(meta.allowWrite.join(', '))}</dd>` : ''}
          ${meta.verifyCmd ? `<dt>verify</dt><dd>${esc(meta.verifyCmd)}</dd>` : ''}
          ${st.lastError ? `<dt>error</dt><dd class="text-err">${esc(st.lastError)}</dd>` : ''}
        </dl>
      `;
    }

    return `
      <div class="worker-drawer">
        <div class="drawer-tabs">
          <button type="button" class="drawer-tab ${ui.detailTab === 'events' ? 'is-active' : ''}" data-action="detail-tab" data-dtab="events">${esc(t('detailEvents'))}</button>
          <button type="button" class="drawer-tab ${ui.detailTab === 'diff' ? 'is-active' : ''}" data-action="detail-tab" data-dtab="diff">${esc(t('detailDiff'))}</button>
          <button type="button" class="drawer-tab ${ui.detailTab === 'info' ? 'is-active' : ''}" data-action="detail-tab" data-dtab="info">${esc(t('detailInfo'))}</button>
        </div>
        <div class="drawer-body">${bodyHtml}</div>
      </div>
    `;
  }

  function renderWorkersTab() {
    const s = ui.workerSummary || {};
    const bar = `
      <div class="worker-toolbar">
        <div class="worker-counts tabular-nums">
          <span class="count-chip"><span class="dot dot-pulse"></span>${esc(t('runningLabel'))} ${esc(s.running || 0)}</span>
          <span class="count-chip"><span class="dot dot-ok"></span>${esc(t('idleLabel'))} ${esc(s.idle || 0)}</span>
          ${s.failed ? `<span class="count-chip"><span class="dot dot-err"></span>${esc(t('failedLabel'))} ${esc(s.failed)}</span>` : ''}
        </div>
        <label class="checkbox-inline">
          <input type="checkbox" data-action="toggle-show-closed" ${ui.showClosed ? 'checked' : ''} />
          <span>${esc(t('showClosed'))}</span>
        </label>
      </div>
    `;

    if (ui.workers.length === 0) {
      return `${bar}<div class="empty-card">${esc(t('emptyWorkers'))}</div>`;
    }

    const cards = ui.workers
      .map((job) => {
        const tel = job.telemetry || {};
        const isSelected = ui.selectedJobId === job.jobId;
        const statusKey = `status_${job.effectiveStatus}`;
        const statusLabel = t(statusKey);
        const speedStr =
          tel.tokPerSec != null
            ? `${tel.tokPerSec} t/s`
            : tel.ttftMs != null
              ? `TTFT ${formatDuration(tel.ttftMs)}`
              : '—';

        return `
          <article class="worker-card ${isSelected ? 'is-selected' : ''} is-${esc(job.effectiveStatus)}">
            <div class="worker-top" data-action="select-worker" data-id="${esc(job.jobId)}">
              <div class="worker-ident">
                <span class="dot ${statusDotClass(job.effectiveStatus)}" aria-hidden="true"></span>
                <span class="worker-title truncate" title="${esc(job.title)}">${esc(job.title)}</span>
                <span class="pill">${esc(statusLabel)}</span>
                <span class="pill mono harness-pill is-${esc(job.harness || 'pi')}">${esc(formatHarnessShort(job.harness))}</span>
                <span class="pill mono">${esc(job.preset || 'worker')}</span>
              </div>
              <div class="worker-actions">
                ${
                  job.effectiveStatus === 'running'
                    ? `<button type="button" class="btn-ghost tone-err" data-action="stop-worker" data-id="${esc(job.jobId)}" ${ui.mutating ? 'disabled' : ''}>${esc(t('stopBtn'))}</button>`
                    : ''
                }
                ${
                  job.effectiveStatus !== 'closed' && job.effectiveStatus !== 'running'
                    ? `<button type="button" class="btn-ghost" data-action="close-worker" data-id="${esc(job.jobId)}" ${ui.mutating ? 'disabled' : ''}>${esc(t('closeBtn'))}</button>`
                    : ''
                }
              </div>
            </div>
            <div class="worker-sub mono truncate">
              <span>${esc(job.jobId)}</span>
              <span>·</span>
              <span>${esc(job.model || '—')}</span>
              ${job.diffSummary?.filesChanged ? `<span>· ${esc(job.diffSummary.filesChanged)} files (+${esc(job.diffSummary.insertions)}/-${esc(job.diffSummary.deletions)})</span>` : ''}
            </div>
            <div class="worker-metrics tabular-nums">
              <span class="metric-pill" title="${esc(t('metricTurns'))}">T:${esc(tel.runTurns ?? tel.turns ?? 0)}${tel.maxTurns ? `/${esc(tel.maxTurns)}` : ''}${tel.turns && tel.runTurns != null && tel.turns > tel.runTurns ? ` (Σ${esc(tel.turns)})` : ''}</span>
              <span class="metric-pill" title="${esc(t('metricCtx'))}">Ctx:${esc(formatContextK(tel.peakContextTokens))}</span>
              <span class="metric-pill" title="${esc(t('metricCache'))}">Cache:${esc(formatPct(tel.cacheHitRate))}</span>
              <span class="metric-pill" title="${esc(t('metricSpeed'))}">${esc(speedStr)}</span>
              <span class="metric-pill" title="${esc(t('metricCost'))}">${esc(formatUsd(tel.costUsd))}</span>
              ${
                job.verification
                  ? `<span class="pill ${job.verification.ok ? 'tone-ok' : 'tone-err'}">${esc(job.verification.ok ? t('verifyPass') : t('verifyFail'))}</span>`
                  : ''
              }
            </div>
            ${
              job.alert
                ? `<div class="worker-alert is-${esc(job.alert.level || 'warn')}">${esc(job.alert.message || job.alert.code)}</div>`
                : ''
            }
            ${renderWorkerDetailDrawer(job)}
          </article>
        `;
      })
      .join('');

    return `${bar}<div class="cards-list">${cards}</div>`;
  }

  // ---------- Tab 2: Models & Runtimes ----------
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
      <div class="effort-group" role="group" title="${esc(t('effortLabel'))}" aria-label="${esc(model.name || model.id)} ${esc(t('effortLabel'))}">
        ${btns}
      </div>
    `;
  }

  function renderRoleEditor(model) {
    if (ui.editingRolesModelId !== model.id) return '';
    const roles = Array.isArray(model.roles) ? model.roles : [];
    const presets = i18n().PRESET_ROLES;

    return `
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

    const defaultId = ui.data?.defaultReviewer || null;
    const workerId = ui.data?.defaultWorker || null;

    return enabledModels
      .map((m) => {
        const isDefault = m.id === defaultId || Boolean(m.isDefault);
        const isWorker = m.id === workerId || Boolean(m.isDefaultWorker);
        const dotClass = isModelReady(m) ? 'dot-ok' : 'dot-err';
        const ctxVal = formatContextK(m.contextWindow);
        const costStr = formatCost(m.cost);
        const free = Boolean(m.isFree) || isFreeCost(m.cost);
        const roles = Array.isArray(m.roles) ? m.roles : [];
        const editing = ui.editingRolesModelId === m.id;

        const tagsHtml = roles
          .map((role) => {
            const display = i18n().formatRole(role);
            return `
              <span class="role-chip">
                <span>${esc(display)}</span>
                ${
                  editing
                    ? `<button type="button" class="role-remove-btn" data-action="remove-role" data-id="${esc(m.id)}" data-role="${esc(role)}" aria-label="${esc(t('removeTagAria', { tag: display }))}">×</button>`
                    : ''
                }
              </span>
            `;
          })
          .join('');

        return `
          <article class="model-card ${isDefault || isWorker ? 'is-default' : ''}">
            <div class="card-top">
              <div class="card-ident">
                <span class="dot ${dotClass}" aria-hidden="true"></span>
                <span class="model-name">${esc(m.name || m.id)}</span>
                <span class="pill mono harness-pill is-${esc(m.harness || 'pi')}">${esc(formatHarnessTag(m))}</span>
                ${m.authHint ? `<span class="pill pill-badge tone-warn" title="${esc(m.authHint)}">${esc(t('loginNeeded'))}</span>` : ''}
                ${isDefault ? `<span class="pill pill-badge tone-primary">${esc(t('defaultBadge'))}</span>` : ''}
                ${isWorker ? `<span class="pill pill-badge tone-ok">${esc(t('workerBadge'))}</span>` : ''}
                ${renderPingBadge(m.id)}
                <span class="model-id mono truncate" title="${esc(m.id)}">${esc(m.id)}</span>
              </div>
              <div class="card-right tabular-nums">
                <span class="meta-num" title="${esc(`${t('ctxPrefix')} ${ctxVal} · ${t('syncedFromMagpie')}`)}">${esc(ctxVal)}</span>
                ${costStr ? `<span class="meta-cost ${free ? 'is-free' : ''}">${esc(costStr)}</span>` : ''}
                <button
                  type="button"
                  class="btn-ghost btn-ping-mini"
                  data-action="ping-model"
                  data-id="${esc(m.id)}"
                  title="${esc(t('testModelTitle', { name: m.name || m.id }))}"
                  ${ui.pingResults[m.id]?.status === 'testing' ? 'disabled' : ''}
                >${esc(ui.pingResults[m.id]?.status === 'testing' ? '…' : t('testModelCardBtn'))}</button>
                ${
                  !isDefault
                    ? `<button type="button" class="btn-ghost" data-action="set-default" data-id="${esc(m.id)}" ${ui.mutating ? 'disabled' : ''}>${esc(t('setDefault'))}</button>`
                    : ''
                }
                ${
                  !isWorker
                    ? `<button type="button" class="btn-ghost" data-action="set-worker" data-id="${esc(m.id)}" ${ui.mutating ? 'disabled' : ''}>${esc(t('setWorker'))}</button>`
                    : ''
                }
                ${renderToggle(m)}
              </div>
            </div>

            <div class="card-bottom">
              <div class="roles-inline">
                ${tagsHtml}
                <button
                  type="button"
                  class="role-edit-toggle"
                  data-action="toggle-role-editor"
                  data-id="${esc(m.id)}"
                >${esc(editing ? t('doneTags') : roles.length ? '+' : `+ ${t('editTags')}`)}</button>
              </div>
              ${renderEffortControl(m)}
            </div>

            ${renderRoleEditor(m)}
          </article>
        `;
      })
      .join('');
  }

  function isModelFoldedByDefault(m) {
    return Boolean(m.isMirror || m.providerHidden || m.ready === false);
  }

  function formatProviderKeyLabel(providerKey) {
    const idx = String(providerKey || '').indexOf('::');
    if (idx <= 0) return String(providerKey || '');
    const h = providerKey.slice(0, idx);
    const p = providerKey.slice(idx + 2);
    const hLabel = h === 'opencode' ? 'OpenCode' : h === 'zcode' ? 'ZCode' : 'Pi';
    return `${hLabel} · ${p}`;
  }

  function renderOtherModels(disabledModels, enabledCount) {
    if (disabledModels.length === 0) return '';
    const isOpen = ui.otherModelsOpen || enabledCount === 0;
    const query = ui.modelSearch.trim().toLowerCase();

    const visiblePool = disabledModels.filter((m) => !isModelFoldedByDefault(m));
    const foldedCount = disabledModels.length - visiblePool.length;
    const activePool = ui.showAllMirrors ? disabledModels : visiblePool;

    const matchesFilter = (m) => {
      if (ui.modelFilter === 'pi' && m.harness !== 'pi') return false;
      if (ui.modelFilter === 'opencode' && m.harness !== 'opencode') return false;
      if (ui.modelFilter === 'zcode' && m.harness !== 'zcode') return false;
      if (ui.modelFilter === 'free' && !(m.isFree || isFreeCost(m.cost))) return false;
      if (query) {
        const hay = `${m.id} ${m.name || ''} ${m.provider || ''} ${m.harness || ''}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    };

    const filtered = activePool.filter(matchesFilter);
    const hiddenMatches =
      !ui.showAllMirrors && foldedCount > 0
        ? disabledModels.filter((m) => isModelFoldedByDefault(m) && matchesFilter(m)).length
        : 0;

    const groups = new Map();
    for (const m of filtered) {
      const h = m.harness || 'pi';
      const prov = m.provider || 'magpie';
      const key = `${h}::${prov}`;
      if (!groups.has(key)) {
        groups.set(key, {
          key,
          harness: h,
          provider: prov,
          providerHidden: Boolean(m.providerHidden),
          models: [],
        });
      }
      groups.get(key).models.push(m);
    }

    const groupPriority = (g) => {
      if (g.providerHidden) return 4;
      if (g.models.some((m) => m.isDefault || m.isDefaultWorker)) return 0;
      if (g.models.some((m) => m.enabled)) return 1;
      if (g.models.some((m) => m.isFree)) return 2;
      return 3;
    };

    const sortedGroups = Array.from(groups.values()).sort(
      (a, b) =>
        groupPriority(a) - groupPriority(b) ||
        a.harness.localeCompare(b.harness) ||
        a.provider.localeCompare(b.provider)
    );

    const autoExpandGroups =
      Boolean(query) || ui.modelFilter !== 'all' || sortedGroups.length <= 2;

    const groupsHtml =
      sortedGroups.length === 0
        ? hiddenMatches > 0
          ? `<div class="drawer-empty">
              <span>${esc(t('hiddenSearchMatches', { count: hiddenMatches }))}</span>
              <button type="button" class="btn-inline-link" data-action="toggle-show-mirrors">${esc(t('showAllAction'))}</button>
            </div>`
          : `<div class="drawer-empty">${esc(t('noMatchingModels'))}</div>`
        : sortedGroups
            .map((g) => {
              const sortedModels = [...g.models].sort((a, b) => {
                const aFree = a.isFree || isFreeCost(a.cost) ? 0 : 1;
                const bFree = b.isFree || isFreeCost(b.cost) ? 0 : 1;
                if (aFree !== bFree) return aFree - bFree;
                return String(a.name || a.id).localeCompare(String(b.name || b.id));
              });
              const rows = sortedModels
                .map((m) => {
                  const ctxVal = formatContextK(m.contextWindow);
                  const costStr = formatCost(m.cost);
                  const free = Boolean(m.isFree) || isFreeCost(m.cost);
                  const displayCost = costStr || (free ? t('free') : '');
                  const mirrorBadge = m.isMirror
                    ? `<span class="pill pill-badge tone-muted" title="${esc(
                        m.canonicalId ? t('mirrorCanonicalTip', { id: m.canonicalId }) : ''
                      )}">${esc(
                        m.mirrorReason === 'reflexive_proxy'
                          ? t('reflexiveProxyBadge')
                          : t('mirrorBadge')
                      )}</span>`
                    : '';
                  const unreadyBadge =
                    !m.authHint && m.ready === false
                      ? `<span class="pill pill-badge tone-warn">${esc(t('offlineBadge'))}</span>`
                      : '';

                  return `
                    <div class="other-model-row ${m.isMirror || m.providerHidden || m.ready === false ? 'is-folded-item' : ''}">
                      <div class="other-model-left">
                        <span class="other-name">${esc(m.name || m.id)}</span>
                        ${m.authHint ? `<span class="pill pill-badge tone-warn" title="${esc(m.authHint)}">${esc(t('loginNeeded'))}</span>` : ''}
                        ${unreadyBadge}
                        ${mirrorBadge}
                        ${renderPingBadge(m.id)}
                        <span class="model-id mono truncate" title="${esc(m.id)}">${esc(m.id)}</span>
                      </div>
                      <div class="other-model-right tabular-nums">
                        <span class="meta-num">${esc(ctxVal)}</span>
                        ${displayCost ? `<span class="meta-cost ${free ? 'is-free' : ''}">${esc(displayCost)}</span>` : ''}
                        <button
                          type="button"
                          class="btn-ghost btn-ping-mini"
                          data-action="ping-model"
                          data-id="${esc(m.id)}"
                          title="${esc(t('testModelTitle', { name: m.name || m.id }))}"
                          ${ui.pingResults[m.id]?.status === 'testing' ? 'disabled' : ''}
                        >${esc(ui.pingResults[m.id]?.status === 'testing' ? '…' : t('testModelBtn'))}</button>
                        ${renderToggle(m)}
                      </div>
                    </div>
                  `;
                })
                .join('');

              const hLabel =
                g.harness === 'opencode' ? 'OpenCode' : g.harness === 'zcode' ? 'ZCode' : 'Pi';
              const groupOpen = autoExpandGroups || ui.openProviderGroups.has(g.key);
              const muteNext = g.providerHidden ? '0' : '1';
              const muteLabel = g.providerHidden ? t('unmuteProviderBtn') : t('muteProviderBtn');
              const muteTitle = g.providerHidden
                ? t('unmuteProviderTitle', { provider: `${hLabel}/${g.provider}` })
                : t('muteProviderTitle', { provider: `${hLabel}/${g.provider}` });

              return `
                <details class="provider-group ${g.providerHidden ? 'is-muted-group' : ''}" data-provider-group="${esc(g.key)}" ${groupOpen ? 'open' : ''}>
                  <summary class="provider-group-header">
                    <span class="provider-caret" aria-hidden="true"></span>
                    <span class="pill mono harness-pill is-${esc(g.harness)}">${esc(hLabel)}</span>
                    <span class="provider-group-name mono truncate" title="${esc(g.provider)}">${esc(g.provider)}</span>
                    ${g.providerHidden ? `<span class="pill pill-badge tone-muted">${esc(t('mutedBadge'))}</span>` : ''}
                    <span class="provider-group-count tabular-nums">${esc(g.models.length)}</span>
                    <button
                      type="button"
                      class="provider-mute-btn"
                      data-action="toggle-provider-hidden"
                      data-provider-key="${esc(g.key)}"
                      data-hidden="${muteNext}"
                      title="${esc(muteTitle)}"
                    >${esc(muteLabel)}</button>
                  </summary>
                  <div class="other-models-list">${rows}</div>
                </details>
              `;
            })
            .join('');

    const filters = [
      { id: 'all', label: t('filterAll') },
      { id: 'pi', label: t('filterPi') },
      { id: 'opencode', label: t('filterOpenCode') },
      { id: 'zcode', label: t('filterZCode') },
      { id: 'free', label: t('filterFree') },
    ];

    const summaryLabel =
      foldedCount > 0 && !ui.showAllMirrors
        ? t('otherModelsFolded', { count: visiblePool.length, folded: foldedCount })
        : t('otherModels', { count: disabledModels.length });

    const mutedProviders = Array.isArray(ui.data?.hiddenProviders) ? ui.data.hiddenProviders : [];
    const mutedStripHtml =
      mutedProviders.length > 0 && !ui.showAllMirrors
        ? `
          <div class="muted-providers-bar">
            <span class="muted-providers-label">${esc(t('mutedProvidersLabel'))}</span>
            ${mutedProviders
              .map(
                (pk) => `
                  <button
                    type="button"
                    class="muted-provider-chip mono"
                    data-action="toggle-provider-hidden"
                    data-provider-key="${esc(pk)}"
                    data-hidden="0"
                    title="${esc(t('unmuteProviderTitle', { provider: formatProviderKeyLabel(pk) }))}"
                  >${esc(formatProviderKeyLabel(pk))} ×</button>
                `
              )
              .join('')}
          </div>
        `
        : '';

    return `
      <section class="other-models-card">
        <details class="pi-details" id="other-models-details" ${isOpen ? 'open' : ''}>
          <summary>${esc(summaryLabel)}</summary>
          <div class="model-filter-bar">
            <div class="effort-group" role="group">
              ${filters
                .map(
                  (f) => `<button type="button" class="effort-btn ${ui.modelFilter === f.id ? 'active' : ''}" data-action="set-model-filter" data-filter="${esc(f.id)}">${esc(f.label)}</button>`
                )
                .join('')}
            </div>
            ${
              foldedCount > 0
                ? `<button
                    type="button"
                    class="effort-btn mirror-toggle-btn ${ui.showAllMirrors ? 'active' : ''}"
                    data-action="toggle-show-mirrors"
                    title="${esc(t('showMirrorsTitle'))}"
                  >${esc(
                    ui.showAllMirrors
                      ? t('hideMirrorsBtn')
                      : t('showMirrorsBtn', { count: foldedCount })
                  )}</button>`
                : ''
            }
            <input
              type="search"
              id="model-search-input"
              class="model-search-input"
              value="${esc(ui.modelSearch)}"
              placeholder="${esc(t('searchModelsPlaceholder'))}"
              autocomplete="off"
            />
          </div>
          <div class="provider-groups-list">${groupsHtml}</div>
          ${mutedStripHtml}
        </details>
      </section>
    `;
  }

  function renderRuntimePresets() {
    const presets = Array.isArray(ui.data?.presets) ? ui.data.presets : [];
    if (presets.length === 0) return '';
    const cliTools = presets[0]?.optionalCliTools || [];
    return `
      <section class="presets-section">
        <div class="section-heading">
          <span>${esc(t('runtimesTitle'))}</span>
          ${cliTools.length ? `<span class="mono muted-note">${esc(t('cliToolsLabel'))}: ${esc(cliTools.join(', '))}</span>` : ''}
        </div>
        <div class="presets-grid">
          ${presets
            .map(
              (p) => `
            <div class="preset-card">
              <div class="preset-top">
                <span class="preset-name">${esc(p.label)}</span>
                <span class="pill mono">${esc(p.id)}</span>
                <span class="pill">${p.allowWrite ? 'rw' : 'ro'}</span>
                ${p.allowWeb ? '<span class="pill tone-primary">web-bridge</span>' : ''}
              </div>
              <div class="preset-desc">${esc(p.description)}</div>
              <div class="preset-tools mono">${esc((p.tools || []).join(', '))}</div>
            </div>
          `
            )
            .join('')}
        </div>
      </section>
    `;
  }

  function renderModelsTab(models) {
    const defaultId = ui.data?.defaultReviewer || null;
    const enabledModels = models
      .filter((m) => m.enabled)
      .sort((a, b) => {
        const aDef = a.id === defaultId || Boolean(a.isDefault) ? 0 : 1;
        const bDef = b.id === defaultId || Boolean(b.isDefault) ? 0 : 1;
        return aDef - bDef;
      });
    const disabledModels = models.filter((m) => !m.enabled);

    return `
      <main class="cards-list" aria-label="External Pi models">
        ${renderEnabledCards(enabledModels)}
      </main>
      ${renderOtherModels(disabledModels, enabledModels.length)}
      ${renderRuntimePresets()}
    `;
  }

  // ---------- Tab 3: Usage ----------
  function renderUsageTab() {
    const u = ui.usage;
    const switcher = `
      <div class="worker-toolbar">
        <span class="section-label">${esc(t('usageByModel'))}</span>
        <div class="effort-group">
          <button type="button" class="effort-btn ${ui.usageDays === 7 ? 'active' : ''}" data-action="usage-days" data-days="7">${esc(t('days7'))}</button>
          <button type="button" class="effort-btn ${ui.usageDays === 30 ? 'active' : ''}" data-action="usage-days" data-days="30">${esc(t('days30'))}</button>
        </div>
      </div>
    `;

    if (!u) {
      return `${switcher}<div class="empty-card">${esc(t('loading'))}</div>`;
    }

    const totals = u.totals || {};
    const kpis = `
      <div class="kpi-grid tabular-nums">
        <div class="kpi-card"><div class="kpi-label">${esc(t('usageRuns'))}</div><div class="kpi-val">${esc(totals.runs || 0)}</div></div>
        <div class="kpi-card"><div class="kpi-label">${esc(t('usageCost'))}</div><div class="kpi-val">${esc(formatUsd(totals.costUsd))}</div></div>
        <div class="kpi-card"><div class="kpi-label">${esc(t('usageCache'))}</div><div class="kpi-val">${esc(formatPct(totals.cacheHitRate))}</div></div>
        <div class="kpi-card"><div class="kpi-label">${esc(t('usageOutput'))}</div><div class="kpi-val">${esc(formatContextK(totals.outputTokens))}</div></div>
      </div>
    `;

    const rows = Array.isArray(u.byModel) ? u.byModel : [];
    if (rows.length === 0) {
      return `${switcher}${kpis}<div class="empty-card">${esc(t('usageEmpty'))}</div>`;
    }

    return `
      ${switcher}
      ${kpis}
      <div class="usage-table-card">
        <table class="usage-table tabular-nums">
          <thead>
            <tr>
              <th>Model</th>
              <th>Runs</th>
              <th>Cache</th>
              <th>Out</th>
              <th>Cost</th>
            </tr>
          </thead>
          <tbody>
            ${rows
              .map(
                (r) => `
              <tr>
                <td class="mono truncate" title="${esc(r.model)}">${esc(r.model)}</td>
                <td>${esc(r.runs)}</td>
                <td>${esc(formatPct(r.cacheHitRate))}</td>
                <td>${esc(formatContextK(r.outputTokens))}</td>
                <td>${esc(formatUsd(r.costUsd))}</td>
              </tr>
            `
              )
              .join('')}
          </tbody>
        </table>
      </div>
    `;
  }

  function render() {
    const root = document.getElementById('app');
    if (!root) return;
    const models = getModels();

    let tabContent = '';
    if (ui.activeTab === 'workers') {
      tabContent = renderWorkersTab();
    } else if (ui.activeTab === 'usage') {
      tabContent = renderUsageTab();
    } else {
      tabContent = renderModelsTab(models);
    }

    root.innerHTML = `
      ${renderHeader(models)}
      ${renderTabs()}
      ${renderStatusBanner()}
      ${tabContent}
    `;

    const detailsEl = document.getElementById('other-models-details');
    if (detailsEl) {
      detailsEl.addEventListener('toggle', () => {
        ui.otherModelsOpen = detailsEl.open;
      });
    }
    root.querySelectorAll('details[data-provider-group]').forEach((groupEl) => {
      groupEl.addEventListener('toggle', () => {
        const key = groupEl.getAttribute('data-provider-group');
        if (!key) return;
        if (groupEl.open) ui.openProviderGroups.add(key);
        else ui.openProviderGroups.delete(key);
      });
    });
  }

  function renderPreservingSearchFocus() {
    const active = document.activeElement;
    const isSearch = active && active.id === 'model-search-input';
    const selStart = isSearch ? active.selectionStart : null;
    const selEnd = isSearch ? active.selectionEnd : null;
    render();
    if (isSearch) {
      const nextInput = document.getElementById('model-search-input');
      if (nextInput) {
        nextInput.focus();
        if (selStart !== null && selEnd !== null) {
          nextInput.setSelectionRange(selStart, selEnd);
        }
      }
    }
  }

  // ---------- Event Delegation ----------
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.getAttribute('data-action');
    const id = btn.getAttribute('data-id');

    if (action === 'switch-tab') {
      const nextTab = btn.getAttribute('data-tab');
      if (!nextTab || nextTab === ui.activeTab) return;
      ui.activeTab = nextTab;
      render();
      if (nextTab === 'workers') loadWorkers({ silent: true, checkEtag: true });
      else scheduleNextPoll();
      if (nextTab === 'usage') loadUsage({ silent: true });
      return;
    }

    if (action === 'toggle-lang') {
      const nextLang = i18n().getLang() === 'zh' ? 'en' : 'zh';
      i18n().setLang(nextLang);
      document.documentElement.lang = nextLang === 'en' ? 'en' : 'zh-CN';
      render();
      return;
    }

    if (action === 'dismiss-status') {
      ui.statusText = '';
      render();
      return;
    }

    if (action === 'refresh') {
      loadState({ force: true, silent: false });
      loadWorkers({ silent: true });
      if (ui.activeTab === 'usage') loadUsage({ silent: true });
      return;
    }

    if (action === 'test-conn') {
      runConnectionTest();
      return;
    }

    if (action === 'ping-model' && id) {
      e.stopPropagation();
      pingSingleModel(id);
      return;
    }

    if (action === 'select-worker' && id) {
      if (e.target.closest('button')) return;
      if (ui.selectedJobId === id) {
        ui.selectedJobId = null;
        ui.selectedJobDetail = null;
        render();
      } else {
        ui.selectedJobId = id;
        ui.selectedJobDetail = null;
        render();
        loadWorkerDetail(id);
      }
      return;
    }

    if (action === 'detail-tab') {
      const dtab = btn.getAttribute('data-dtab');
      if (dtab) {
        ui.detailTab = dtab;
        render();
      }
      return;
    }

    if (action === 'stop-worker' && id) {
      e.stopPropagation();
      runWorkerAction('/api/workers/stop', id, () => t('statusWorkerStopped', { id }));
      return;
    }

    if (action === 'close-worker' && id) {
      e.stopPropagation();
      runWorkerAction('/api/workers/close', id, (res) =>
        t('statusWorkerClosed', { id, kb: Math.round((res.reclaimedBytes || 0) / 1024) })
      );
      return;
    }

    if (action === 'usage-days') {
      const days = Number(btn.getAttribute('data-days')) || 7;
      ui.usageDays = days;
      loadUsage();
      return;
    }

    if (action === 'set-default' && id) {
      mutateProfile({ action: 'setDefault', modelId: id }, t('statusSavedDefault', { id }));
      return;
    }

    if (action === 'set-worker' && id) {
      mutateProfile({ action: 'setDefaultWorker', modelId: id }, t('statusSavedWorker', { id }));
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

    if (action === 'set-model-filter') {
      const nextFilter = btn.getAttribute('data-filter');
      if (nextFilter && nextFilter !== ui.modelFilter) {
        ui.modelFilter = nextFilter;
        ui.otherModelsOpen = true;
        render();
      }
      return;
    }

    if (action === 'toggle-show-mirrors') {
      ui.showAllMirrors = !ui.showAllMirrors;
      ui.otherModelsOpen = true;
      render();
      return;
    }

    if (action === 'toggle-provider-hidden') {
      e.preventDefault();
      e.stopPropagation();
      const providerKey = btn.getAttribute('data-provider-key');
      const hidden = btn.getAttribute('data-hidden') === '1';
      if (!providerKey) return;
      const label = formatProviderKeyLabel(providerKey);
      ui.otherModelsOpen = true;
      mutateProfile(
        { action: 'setProviderHidden', providerKey, hidden },
        hidden
          ? t('statusProviderMuted', { provider: label })
          : t('statusProviderUnmuted', { provider: label })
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

  document.addEventListener('change', (e) => {
    const el = e.target.closest('[data-action="toggle-show-closed"]');
    if (!el) return;
    ui.showClosed = Boolean(el.checked);
    loadWorkers();
  });

  document.addEventListener('input', (e) => {
    const el = e.target.closest('#model-search-input');
    if (!el) return;
    ui.modelSearch = el.value || '';
    ui.otherModelsOpen = true;
    renderPreservingSearchFocus();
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

  // ---------- Focus & visibility auto-sync ----------
  window.addEventListener('focus', () => {
    loadState({ force: false, silent: true });
    loadWorkers({ silent: true, checkEtag: true });
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      loadState({ force: false, silent: true });
      loadWorkers({ silent: true, checkEtag: true });
    } else {
      clearPollTimer();
    }
  });

  // ---------- Init ----------
  document.documentElement.lang = i18n().getLang() === 'en' ? 'en' : 'zh-CN';
  render();
  loadState({ force: false, silent: false });
  loadWorkers({ silent: true });
})();
