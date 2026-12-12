(() => {
  const apiFetch = window.sidecar?.fetch
    ? window.sidecar.fetch.bind(window.sidecar)
    : window.fetch.bind(window);

  const i18n = () =>
    window.AgyRelayI18n ||
    window.AgyPiI18n || {
      PRESET_ROLES: ['深度审查', '快速执行', '长上下文', '高性价比'],
      getLang: () => 'zh',
      setLang: (l) => l,
      t: (k) => k,
      formatRole: (r) => r,
    };

  const t = (key, vars) => i18n().t(key, vars);

  const TAB_STORAGE_KEY = 'agyRelay.tab';
  const TAB_ORDER = ['models', 'workers', 'usage'];

  // ---------- Inline monochrome SVG icons ----------
  const RELAY_LOGO_SVG =
    '<svg class="hdr-logo" width="16" height="16" viewBox="0 0 128 128" fill="none" aria-hidden="true">' +
    '<path d="M44 64H84" stroke="currentColor" stroke-opacity="0.55" stroke-width="10" stroke-linecap="round"/>' +
    '<path d="M58 47L75 64L58 81" stroke="currentColor" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<circle cx="30" cy="64" r="14" fill="currentColor"/>' +
    '<circle cx="98" cy="64" r="12" stroke="currentColor" stroke-width="10"/>' +
    '</svg>';

  const REFRESH_SVG =
    '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M13.5 8a5.5 5.5 0 1 1-1.45-3.72"/><path d="M13.5 2.75v2.75h-2.75"/></svg>';

  const MORE_SVG =
    '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">' +
    '<circle cx="3.2" cy="8" r="1.3"/><circle cx="8" cy="8" r="1.3"/><circle cx="12.8" cy="8" r="1.3"/></svg>';

  const CHEVRON_SVG =
    '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M2.5 4.25L6 7.75L9.5 4.25"/></svg>';

  const CARET_RIGHT_SVG =
    '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M4.25 2.5L7.75 6L4.25 9.5"/></svg>';

  const BOLT_SVG =
    '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M9 1.75L3.5 9h4.25L7 14.25 12.5 7H8.25L9 1.75z"/></svg>';

  const SPINNER_SVG =
    '<svg class="spin-svg" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">' +
    '<path d="M13.5 8a5.5 5.5 0 1 1-2.2-4.4"/></svg>';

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

  // ---------- Channel & Naming Helpers (public vendor names only) ----------
  const HARNESS_LABEL = {
    pi: 'Pi',
    opencode: 'OpenCode',
    zcode: 'ZCode',
    codex: 'Codex',
  };

  const VENDOR_LABEL = {
    bigmodel: 'BigModel',
    zai: 'Z.ai',
    zcode: 'ZCode',
    codex: 'Codex',
    openrouter: 'OpenRouter',
    anthropic: 'Anthropic',
    openai: 'OpenAI',
    google: 'Google',
    deepseek: 'DeepSeek',
    magpie: 'Magpie',
    moonshot: 'Moonshot',
    qwen: 'Qwen',
  };

  function humanizeChannel(raw) {
    let s = String(raw || '').replace(/^account:/, '');
    const plan = /-(individual|team|enterprise)?-?coding-plan$/i.test(s);
    s = s.replace(/-(individual|team|enterprise)?-?coding-plan$/i, '');
    const vendor =
      VENDOR_LABEL[s.toLowerCase()] ||
      s
        .replace(/[-_]+/g, ' ')
        .replace(/\b\w/g, (c) => c.toUpperCase())
        .replace(/\b(ai|api|gpt|glm|llm|mcp|ui|cli)\b/gi, (w) => w.toUpperCase());
    return plan ? `${vendor} ${t('codingPlan')}` : vendor;
  }

  function providerLabel(m) {
    const h = HARNESS_LABEL[m?.harness] || 'Pi';
    const ch = m?.channelLabel || humanizeChannel(m?.channel || m?.provider || 'magpie');
    return ch && ch.toLowerCase() !== h.toLowerCase() ? `${h} · ${ch}` : h;
  }

  function providerKeyLabel(providerKey) {
    const idx = String(providerKey || '').indexOf('::');
    if (idx <= 0) return humanizeChannel(providerKey);
    const h = providerKey.slice(0, idx);
    const p = providerKey.slice(idx + 2);
    return providerLabel({ harness: h, provider: p });
  }

  function shortId(id) {
    const raw = String(id || '');
    const stripped = raw.replace(/^(zc|oc|cx):/, '');
    return stripped.split('/').pop() || raw;
  }

  function displayName(m) {
    if (!m) return '';
    if (typeof m === 'string') return shortId(m);
    return m.name || shortId(m.id);
  }

  // ---------- Formatting Helpers ----------
  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));

  function safeDomId(raw) {
    return String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '_');
  }

  function formatInlineCode(text) {
    return esc(text).replace(
      /agy-relay worker run/g,
      '<code class="inline-code">agy-relay worker run</code>'
    );
  }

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

  function formatTokenCount(tokens) {
    if (tokens === null || tokens === undefined || tokens === '') return '—';
    const n = Number(tokens);
    if (!Number.isFinite(n) || n < 0) return '—';
    if (n === 0) return '0';
    if (n >= 1_000_000) {
      const m = n / 1_000_000;
      return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
    }
    if (n >= 1000) return `${Math.round(n / 1000)}K`;
    return String(Math.round(n));
  }

  function isFreeCost(cost) {
    return Boolean(cost && Number(cost.input) === 0 && Number(cost.output) === 0);
  }

  function isModelSubscription(m) {
    if (!m || typeof m !== 'object') return false;
    const h = m.harness || 'pi';
    const p = String(m.provider || '').toLowerCase();
    if (h === 'zcode' && (p.startsWith('account:bigmodel-') || p.startsWith('account:zai-'))) {
      return true;
    }
    if (h === 'codex' && p === 'openai' && m.authType === 'oauth') {
      return true;
    }
    return false;
  }

  function formatCost(cost) {
    if (!cost || (cost.input == null && cost.output == null)) return '';
    if (isFreeCost(cost)) return t('free');
    return t('pricePair', { in: cost.input, out: cost.output });
  }

  function formatClock(iso) {
    const d = iso ? new Date(iso) : new Date();
    if (Number.isNaN(d.getTime())) return '';
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function formatUsd(val) {
    if (val === null || val === undefined || val === '') return t('costUnknown');
    const n = Number(val);
    if (!Number.isFinite(n)) return t('costUnknown');
    if (n > 0 && n < 0.0001) return '<$0.0001';
    return `$${n.toFixed(n > 0 && n < 0.01 ? 4 : 2)}`;
  }

  function formatRouteSubtitle(item) {
    const harness = item?.harness || 'pi';
    const hLabel = HARNESS_LABEL[harness] || 'Pi';
    const provider = item?.provider || '';
    const channel = item?.channel || '';

    if (harness === 'pi' && provider === 'magpie') {
      const ch = channel && channel !== 'magpie' ? humanizeChannel(channel) : '';
      return ch ? `${hLabel} · Magpie / ${ch}` : `${hLabel} · Magpie`;
    }
    if (harness === 'zcode') {
      const raw = provider || channel || '';
      const ch = humanizeChannel(raw);
      return ch && ch.toLowerCase() !== 'zcode' ? `${hLabel} · ${ch}` : hLabel;
    }
    if (harness === 'opencode') {
      const ch = humanizeChannel(provider || channel || '');
      return ch && ch.toLowerCase() !== 'opencode' ? `${hLabel} · ${ch}` : hLabel;
    }
    if (harness === 'codex') {
      if (provider === 'magpie') {
        const ch = channel && channel !== 'magpie' ? humanizeChannel(channel) : '';
        return ch ? `${hLabel} · Magpie / ${ch}` : `${hLabel} · Magpie`;
      }
      const ch = humanizeChannel(provider || channel || '');
      return ch && ch.toLowerCase() !== 'codex' ? `${hLabel} · ${ch}` : hLabel;
    }
    const ch = humanizeChannel(provider || channel || '');
    return ch && ch.toLowerCase() !== hLabel.toLowerCase() ? `${hLabel} · ${ch}` : hLabel;
  }

  function formatBillingCost(item) {
    if (!item || typeof item !== 'object') return t('costUnknown');
    const billingType = item.billingType || 'unknown';
    const costVal = item.costUsd;
    if (billingType === 'subscription' && (costVal === null || costVal === undefined || Number(costVal) === 0)) {
      return t('costPlan');
    }
    if (billingType === 'free' && (costVal === null || costVal === undefined || Number(costVal) === 0)) {
      return t('free');
    }
    if (costVal !== null && costVal !== undefined && Number.isFinite(Number(costVal))) {
      return formatUsd(costVal);
    }
    return t('costUnknown');
  }

  function formatTaskKindLabel(item) {
    const kind = item?.taskKind || 'execute';
    if (kind === 'review') return t('kindReview');
    if (kind === 'bench') {
      if (item?.benchKind === 'edit') return t('kindBenchEdit');
      if (item?.benchKind === 'review') return t('kindBenchReview');
      return t('kindBench');
    }
    if (kind === 'ping') return t('kindPing');
    return t('kindExecute');
  }

  function formatPct(rate) {
    if (rate === null || rate === undefined || !Number.isFinite(Number(rate))) return '—';
    return `${Math.round(Number(rate) * 100)}%`;
  }

  function formatDuration(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '—';
    if (n < 1000) return `${Math.round(n)}ms`;
    if (n < 60_000) return `${(n / 1000).toFixed(1)}s`;
    const totalSec = Math.round(n / 1000);
    const min = Math.floor(totalSec / 60);
    const rem = totalSec % 60;
    return rem === 0 ? `${min}m` : `${min}m${rem}s`;
  }

  function normalizeWorkerTitle(raw) {
    if (typeof raw !== 'string') return '';
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/^[-=*_]{3,}$/.test(l));
    if (lines.length === 0) return '';
    const heading = lines.find((l) => /^#{1,6}\s+/.test(l));
    const line = (heading || lines[0])
      .replace(/^#{1,6}\s+/, '')
      .replace(/^>\s*/, '')
      .replace(/^(?:[-*+]|\d+\.)\s+/, '')
      .replace(/^\[[ xX]\]\s+/, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/(^|\s)\*([^*]+)\*(?=\s|$)/g, '$1$2')
      .replace(/`+/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    return line;
  }

  function resolveDisplayStatus(job) {
    if (!job || typeof job !== 'object') return 'unknown';
    if (typeof job.displayStatus === 'string' && job.displayStatus) {
      return job.displayStatus;
    }
    const s = String(job.effectiveStatus || job.status || 'unknown').toLowerCase();
    if (s === 'idle') {
      if (job.sessionMode === 'oneshot' || job.sessionExpired || !job.sessionExists) {
        return 'completed';
      }
      return 'idle';
    }
    return s;
  }

  function formatRelativeTime(iso) {
    if (!iso) return '';
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) return '';
    const diffMs = Math.max(0, Date.now() - ts);
    const min = Math.floor(diffMs / 60000);
    if (min < 1) return t('relJustNow');
    if (min < 60) return t('relMinutesAgo', { n: min });
    const hr = Math.floor(min / 60);
    if (hr < 24) return t('relHoursAgo', { n: hr });
    const days = Math.floor(hr / 24);
    return t('relDaysAgo', { n: days });
  }

  function readSavedTab() {
    try {
      const saved = localStorage.getItem(TAB_STORAGE_KEY);
      if (saved === 'models' || saved === 'workers' || saved === 'usage') return saved;
    } catch {
      // Ignore storage restrictions
    }
    return null;
  }

  function saveTab(tabId) {
    try {
      localStorage.setItem(TAB_STORAGE_KEY, tabId);
    } catch {
      // Ignore storage restrictions
    }
  }

  const initialSavedTab = readSavedTab();

  // ---------- UI State ----------
  const ui = {
    activeTab: initialSavedTab || 'models', // 'models' | 'workers' | 'usage'
    hasSavedTab: Boolean(initialSavedTab),
    initialWorkersChecked: false,
    data: null,
    workers: [],
    workersLoaded: false,
    workersError: null,
    workersLastSyncAt: 0,
    workerSummary: { total: 0, running: 0, idle: 0, completed: 0, stopped: 0, failed: 0, closed: 0 },
    workersEtag: null,
    workersStatTag: null,
    showClosed: false,
    selectedJobId: null,
    selectedJobDetail: null,
    detailTab: 'events', // 'events' | 'diff' | 'info'
    usage: null,
    usageCache: Object.create(null), // key `${days}:${kind}` -> { data, fetchedAt }
    usageErrorByKey: Object.create(null), // key -> string | null
    usageLoadingKey: null,
    usageDays: 7,
    usageKind: 'all', // 'all' | 'review' | 'execute' | 'bench' | 'ping'
    usageLoadedKey: null,
    usageError: null,
    loading: true,
    refreshing: false,
    mutating: false,
    testing: false,
    testAllDone: 0,
    testAllTotal: 0,
    pingResults: Object.create(null),
    tagDrafts: Object.create(null),
    isComposingSearch: false,
    lastFetchAt: 0,
    toast: null, // { text, tone: 'ok'|'err'|'neutral', undo?: { modelId, name, defaultReviewer, defaultWorker }, at }
    toastTimer: null,
    menuOpen: false,
    addModelsOpen: false,
    presetsOpen: false,
    modelFilter: 'all', // 'all' | 'pi' | 'opencode' | 'zcode' | 'codex' | 'free'
    modelSearch: '',
    showAllMirrors: false,
    openProviderGroups: new Set(),
    expandedModelId: null,
    confirmKey: null,
    confirmTimer: null,
    pollTimer: null,
    workersInFlight: false,
    workersReqSeq: 0,
    detailReqSeq: 0,
    usageReqSeq: 0,
    workersPollErrors: 0,
    deferredRender: false,
  };

  function getModels() {
    return Array.isArray(ui.data?.models) ? ui.data.models : [];
  }

  function findModel(id) {
    if (!id) return null;
    return getModels().find((m) => m.id === id) || null;
  }

  function displayModelById(id) {
    const m = findModel(id);
    return m ? displayName(m) : shortId(id);
  }

  function isModelReady(model) {
    if (typeof model?.ready === 'boolean') return model.ready;
    const online = Boolean(ui.data?.gateway?.online);
    const harnessInstalled =
      model?.harness === 'opencode'
        ? Boolean(ui.data?.opencode?.installed)
        : model?.harness === 'zcode'
          ? Boolean(ui.data?.zcode?.installed)
          : model?.harness === 'codex'
            ? Boolean(ui.data?.codex?.installed)
            : Boolean(ui.data?.pi?.installed);
    const authReady = model?.authReady !== false;
    return harnessInstalled && authReady && (!model?.isLocal || online);
  }

  function isModelFoldedByDefault(m) {
    return Boolean(m.isMirror || m.providerHidden || m.ready === false);
  }

  // ---------- Toast (renders into sibling #toast ONLY — never re-renders #app) ----------
  function clearToastTimer() {
    if (ui.toastTimer) {
      clearTimeout(ui.toastTimer);
      ui.toastTimer = null;
    }
  }

  function renderToast() {
    const host = document.getElementById('toast');
    if (!host) return;
    if (!ui.toast || !ui.toast.text) {
      host.innerHTML = '';
      return;
    }
    const tone = ui.toast.tone || 'neutral';
    const toneClass = tone === 'ok' ? 'is-ok' : tone === 'err' ? 'is-err' : '';
    const role = tone === 'err' ? 'alert' : 'status';
    const icon = tone === 'ok' ? '✓' : tone === 'err' ? '✗' : '•';

    host.innerHTML = `
      <div class="toast ${toneClass}" role="${role}">
        <span class="toast-icon" aria-hidden="true">${icon}</span>
        <span class="toast-text" title="${esc(ui.toast.text)}">${esc(ui.toast.text)}</span>
        ${
          ui.toast.undo
            ? `<button type="button" class="toast-undo" data-action="toast-undo">${esc(t('undo'))}</button>`
            : tone === 'err'
              ? `<button type="button" class="toast-undo" data-action="toast-copy-err">${esc(t('copyError'))}</button>`
              : ''
        }
        <button type="button" class="toast-close" data-action="toast-dismiss" aria-label="${esc(t('dismissAria'))}">×</button>
      </div>
    `;
  }

  function showToast(text, tone = 'neutral', opts = {}) {
    clearToastTimer();
    ui.toast = {
      text: String(text || ''),
      tone,
      undo: opts.undo || null,
      at: Date.now(),
    };
    renderToast();
    if (tone !== 'err') {
      ui.toastTimer = setTimeout(() => {
        ui.toastTimer = null;
        ui.toast = null;
        renderToast();
      }, 4000);
    }
  }

  function clearToast() {
    clearToastTimer();
    ui.toast = null;
    renderToast();
  }

  // ---------- 2-step inline confirm helper ----------
  function clearConfirm() {
    if (ui.confirmTimer) {
      clearTimeout(ui.confirmTimer);
      ui.confirmTimer = null;
    }
    ui.confirmKey = null;
  }

  function armConfirm(key) {
    clearConfirm();
    ui.confirmKey = key;
    ui.confirmTimer = setTimeout(() => {
      ui.confirmTimer = null;
      if (ui.confirmKey === key) {
        ui.confirmKey = null;
        renderPreservingFocus();
      }
    }, 3000);
    renderPreservingFocus();
  }

  // ---------- Focus-preserving & Select-safe Rendering (§7.3) ----------
  function isSelectFocused() {
    const ae = document.activeElement;
    const root = document.getElementById('app');
    return Boolean(ae && ae.tagName === 'SELECT' && root && root.contains(ae));
  }

  function requestRender({ fromPoll = false } = {}) {
    if (fromPoll && isSelectFocused()) {
      ui.deferredRender = true;
      return;
    }
    ui.deferredRender = false;
    renderPreservingFocus();
  }

  function flushDeferredRenderIfSafe() {
    if (!ui.deferredRender) return;
    queueMicrotask(() => {
      if (ui.deferredRender && !isSelectFocused()) {
        ui.deferredRender = false;
        renderPreservingFocus();
      }
    });
  }

  function computeHealthInfo(models) {
    const pi = ui.data?.pi || {};
    const oc = ui.data?.opencode || {};
    const zc = ui.data?.zcode || {};
    const cx = ui.data?.codex || {};
    const gw = ui.data?.gateway || {};
    const online = Boolean(gw.online);
    const anyHarness = Boolean(pi.installed || oc.installed || zc.installed || cx.installed);
    const enabledModels = models.filter((m) => m.enabled);
    const readyCount = enabledModels.filter((m) => isModelReady(m)).length;
    const hostPort = gw.host && gw.port ? `${gw.host}:${gw.port}` : '—';

    let dotClass = 'dot-muted';
    if (ui.data) {
      if (!anyHarness) {
        dotClass = 'dot-err';
      } else if (enabledModels.length > 0) {
        if (readyCount === 0) dotClass = 'dot-err';
        else if (readyCount < enabledModels.length) dotClass = 'dot-warn';
        else if (!online && enabledModels.some((m) => m.isLocal)) dotClass = 'dot-warn';
        else dotClass = 'dot-ok';
      } else {
        dotClass = online ? 'dot-ok' : 'dot-warn';
      }
    }

    const piText = pi.installed ? `pi${pi.version ? ` ${pi.version}` : ''}` : t('piMissing');
    const ocText = oc.installed ? `oc${oc.version ? ` ${oc.version}` : ''}` : '';
    const zcText = zc.installed ? `zc${zc.version ? ` ${zc.version}` : ''}` : '';
    const cxText = cx.installed ? `codex${cx.version ? ` ${cx.version}` : ''}` : '';
    const gwText = online
      ? `Magpie ${hostPort}${gw.latencyMs != null ? ` (${gw.latencyMs}ms)` : ''}`
      : `Magpie ${t('offline')}`;
    const readyText =
      enabledModels.length > 0 ? `${readyCount}/${enabledModels.length} ${t('readyCountSuffix')}` : '';

    const tip = ui.data
      ? [piText, ocText, zcText, cxText, gwText, readyText].filter(Boolean).join(' · ')
      : t('healthTitle');

    return { dotClass, tip, anyHarness, online, pi, oc, zc, cx, gw, enabledModels, readyCount };
  }

  function updateWorkerChrome() {
    const root = document.getElementById('app');
    if (!root) return;

    const workersTabBtn = root.querySelector('.tab[data-tab="workers"]');
    if (workersTabBtn) {
      const runCount = ui.workerSummary?.running || 0;
      let badge = workersTabBtn.querySelector('.tab-badge');
      if (runCount > 0) {
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'tab-badge tabular-nums';
          workersTabBtn.appendChild(badge);
        }
        badge.textContent = String(runCount);
      } else if (badge) {
        badge.remove();
      }
    }

    const healthBtn = root.querySelector('.hdr-health');
    if (healthBtn && ui.data) {
      const info = computeHealthInfo(getModels());
      healthBtn.title = info.tip;
      const dot = healthBtn.querySelector('.dot');
      if (dot) {
        dot.className = `dot ${info.dotClass}`;
      }
    }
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
    if (!silent) {
      requestRender({ fromPoll: false });
    }

    try {
      const url = force ? '/api/state?force=1' : '/api/state';
      const resp = await apiFetch(url, { method: 'GET' });
      const payload = await resp.json();
      if (!resp.ok || payload?.ready === false) {
        throw new Error(payload?.error || `HTTP ${resp.status}`);
      }
      ui.data = payload;
      ui.lastFetchAt = Date.now();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(t('statusError', { error: msg }), 'err');
    } finally {
      ui.loading = false;
      ui.refreshing = false;
      requestRender({ fromPoll: silent });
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
      ui.workersLoaded = true;
      ui.workersError = null;
      ui.workersLastSyncAt = Date.now();
      if (payload.unchanged) {
        if (payload.statTag) ui.workersStatTag = payload.statTag;
        if (payload.etag) ui.workersEtag = payload.etag;
        return;
      }

      const prevRunningIds = new Set(
        ui.workers.filter((w) => resolveDisplayStatus(w) === 'running').map((w) => w.jobId)
      );
      const changed = !checkEtag || payload.etag !== ui.workersEtag;
      ui.workers = Array.isArray(payload.jobs) ? payload.jobs : [];
      ui.workerSummary = payload.summary || ui.workerSummary;
      ui.workersEtag = payload.etag || null;
      ui.workersStatTag = payload.statTag || null;

      // Auto-refresh Usage whenever any previously running worker transitions to finished
      const nextRunningIds = new Set(
        ui.workers.filter((w) => resolveDisplayStatus(w) === 'running').map((w) => w.jobId)
      );
      let anyFinished = false;
      for (const id of prevRunningIds) {
        if (!nextRunningIds.has(id)) {
          anyFinished = true;
          break;
        }
      }
      if (anyFinished && (ui.activeTab === 'usage' || Object.keys(ui.usageCache).length > 0)) {
        loadUsage({ silent: true });
      }

      // Smart first-load default: open Workers if no saved tab and any worker is running
      let autoSwitchedToWorkers = false;
      if (!ui.initialWorkersChecked) {
        ui.initialWorkersChecked = true;
        if (!ui.hasSavedTab && ui.workers.some((w) => resolveDisplayStatus(w) === 'running')) {
          ui.activeTab = 'workers';
          autoSwitchedToWorkers = true;
        }
      }

      if (ui.activeTab === 'workers' && ui.selectedJobId && changed) {
        await loadWorkerDetail(ui.selectedJobId, { silent: true });
      }

      if (autoSwitchedToWorkers) {
        requestRender({ fromPoll: false });
      } else if (ui.activeTab !== 'workers') {
        updateWorkerChrome();
      } else if (changed || !silent) {
        requestRender({ fromPoll: silent });
      }
    } catch (err) {
      if (reqSeq !== ui.workersReqSeq) return;
      ui.workersPollErrors += 1;
      const msg = err instanceof Error ? err.message : String(err);
      ui.workersError = msg;
      if (ui.activeTab === 'workers' && (!ui.workersLoaded || ui.workersPollErrors >= 2 || !silent)) {
        requestRender({ fromPoll: silent });
      }
      if (!silent) {
        showToast(t('statusError', { error: msg }), 'err');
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
      if (!silent && ui.activeTab === 'workers') {
        requestRender({ fromPoll: false });
      }
    } catch (err) {
      if (reqSeq !== ui.detailReqSeq) return;
      if (!silent) {
        const msg = err instanceof Error ? err.message : String(err);
        showToast(t('statusError', { error: msg }), 'err');
      }
    }
  }

  async function loadUsage({ silent = false } = {}) {
    const reqSeq = ++ui.usageReqSeq;
    const requestedDays = ui.usageDays;
    const requestedKind = ui.usageKind || 'all';
    const reqKey = `${requestedDays}:${requestedKind}`;
    ui.usageLoadingKey = reqKey;
    ui.usageErrorByKey[reqKey] = null;
    if (ui.activeTab === 'usage' && !ui.usageCache[reqKey]) {
      requestRender({ fromPoll: false });
    }
    try {
      const qs = new URLSearchParams({
        days: String(requestedDays),
        kind: requestedKind,
        limit: '10',
      }).toString();
      const resp = await apiFetch(`/api/usage?${qs}`, { method: 'GET' });
      const payload = await resp.json();
      if (!resp.ok || payload?.ok === false) {
        throw new Error(payload?.error || `HTTP ${resp.status}`);
      }
      if (reqSeq !== ui.usageReqSeq || ui.usageDays !== requestedDays || ui.usageKind !== requestedKind) {
        return;
      }
      ui.usageCache[reqKey] = { data: payload, fetchedAt: Date.now() };
      ui.usageErrorByKey[reqKey] = null;
      ui.usage = payload;
      ui.usageLoadedKey = reqKey;
      ui.usageError = null;
      if (ui.usageLoadingKey === reqKey) ui.usageLoadingKey = null;
      if (ui.activeTab === 'usage') {
        requestRender({ fromPoll: false });
      }
    } catch (err) {
      if (reqSeq !== ui.usageReqSeq) return;
      const msg = err instanceof Error ? err.message : String(err);
      ui.usageErrorByKey[reqKey] = msg;
      ui.usageError = msg;
      if (ui.usageLoadingKey === reqKey) ui.usageLoadingKey = null;
      if (ui.activeTab === 'usage') {
        requestRender({ fromPoll: false });
      }
      if (!silent) {
        showToast(t('statusError', { error: msg }), 'err');
      }
    }
  }

  async function mutateProfile(payload, onSuccessMessage, toastOpts = {}) {
    if (ui.mutating) return;
    ui.mutating = true;
    requestRender({ fromPoll: false });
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
      if (onSuccessMessage) {
        showToast(onSuccessMessage, toastOpts.tone || 'neutral', toastOpts);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(t('statusError', { error: msg }), 'err');
    } finally {
      ui.mutating = false;
      requestRender({ fromPoll: false });
    }
  }

  async function runWorkerAction(endpoint, jobId, onSuccess) {
    if (ui.mutating) return;
    clearConfirm();
    ui.mutating = true;
    requestRender({ fromPoll: false });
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
      showToast(onSuccess(res), 'ok');
      await loadWorkers({ silent: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(t('statusError', { error: msg }), 'err');
    } finally {
      ui.mutating = false;
      requestRender({ fromPoll: false });
    }
  }

  async function pingSingleModel(modelId, { quietToast = false } = {}) {
    if (!modelId) return false;
    if (ui.pingResults[modelId]?.status === 'testing') return false;
    const modelName = displayModelById(modelId);
    ui.pingResults[modelId] = { status: 'testing', at: Date.now() };
    requestRender({ fromPoll: false });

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
      const inputTokens =
        Number(res.freshInputTokens || 0) +
        Number(res.cacheReadTokens || 0) +
        Number(res.cacheWriteTokens || 0);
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
        costUsd: res.costReported ? res.costUsd ?? 0 : null,
        at: Date.now(),
      };
      if (!quietToast) {
        showToast(
          t('statusTestOk', {
            name: modelName,
            thinking: res.thinking || 'min',
            sec,
            tokens: totalTokens,
            cost: res.costReported ? formatUsd(res.costUsd) : t('costUnknown'),
          }),
          'ok'
        );
      }
      if (ui.usage) {
        loadUsage({ silent: true });
      }
      requestRender({ fromPoll: false });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ui.pingResults[modelId] = {
        status: 'fail',
        error: msg,
        at: Date.now(),
      };
      if (!quietToast) {
        showToast(t('statusTestFail', { name: modelName, error: msg }), 'err');
      }
      requestRender({ fromPoll: false });
      return false;
    }
  }

  async function runConnectionTest() {
    if (ui.testing) return;
    const enabled = getModels().filter((m) => m.enabled);
    if (enabled.length === 0) return;

    ui.testing = true;
    ui.testAllDone = 0;
    ui.testAllTotal = enabled.length;
    requestRender({ fromPoll: false });

    let passed = 0;
    const queue = enabled.map((m) => m.id);
    const concurrency = Math.min(3, queue.length);
    const workers = Array.from({ length: concurrency }, async () => {
      while (queue.length > 0) {
        const nextId = queue.shift();
        if (!nextId) break;
        const ok = await pingSingleModel(nextId, { quietToast: true });
        if (ok) passed += 1;
        ui.testAllDone += 1;
        requestRender({ fromPoll: false });
      }
    });

    try {
      await Promise.all(workers);
      showToast(
        t('statusTestAllDone', { ok: passed, total: enabled.length }),
        passed === enabled.length ? 'ok' : 'err'
      );
      await loadState({ force: false, silent: true });
    } finally {
      ui.testing = false;
      ui.testAllDone = 0;
      ui.testAllTotal = 0;
      requestRender({ fromPoll: false });
    }
  }

  // ---------- Single-Row Sticky Topbar (Tabs + Health + Actions) ----------
  function renderTopbar(models) {
    const appEl = document.getElementById('app');
    const version = appEl?.dataset?.version || '';
    const lang = i18n().getLang();
    const health = computeHealthInfo(models);
    const { pi, oc, zc, cx, gw, online, enabledModels, readyCount } = health;

    const piVal = pi.installed ? pi.version || t('online') : t('piMissing');
    const ocVal = oc.installed ? oc.version || t('online') : t('ocMissing');
    const zcVal = zc.installed ? zc.version || t('online') : t('zcMissing');
    const cxVal = cx.installed ? cx.version || t('online') : t('cxMissing');
    const gwVal = online
      ? `${t('online')}${gw.latencyMs != null ? ` · ${gw.latencyMs}ms` : ''}`
      : t('offline');
    const healthPillText =
      enabledModels.length > 0
        ? t('healthReadyPill', { ready: readyCount, total: enabledModels.length })
        : '';

    return `
      <header class="topbar">
        <h1 class="sr-only">${esc(t('title'))}</h1>
        ${renderTabs()}
        <div class="hdr-actions">
          <button
            type="button"
            class="hdr-health"
            data-action="open-health-menu"
            title="${esc(health.tip)}"
            aria-label="${esc(t('healthTitle'))}"
          >
            <span class="dot ${health.dotClass}" aria-hidden="true"></span>
            ${healthPillText ? `<span class="hdr-health-text">${esc(healthPillText)}</span>` : ''}
          </button>
          <button
            type="button"
            class="icon-btn ${ui.refreshing ? 'is-spinning' : ''}"
            data-action="refresh"
            title="${esc(t('refreshTitle'))}"
            aria-label="${esc(t('refresh'))}"
            ${ui.refreshing ? 'disabled' : ''}
          >${REFRESH_SVG}</button>
          <details id="hdr-menu" class="hdr-menu" ${ui.menuOpen ? 'open' : ''}>
            <summary class="icon-btn" title="${esc(t('menuTitle'))}" aria-label="${esc(t('menuTitle'))}">${MORE_SVG}</summary>
            <div class="hdr-menu-panel">
              <div class="menu-sec">
                <div class="menu-sec-title">${esc(t('environment'))}</div>
                <div class="menu-row">
                  <span class="dot ${pi.installed ? 'dot-ok' : 'dot-warn'}" aria-hidden="true"></span>
                  <span class="menu-env-name">Pi</span>
                  <span class="menu-env-val tabular-nums">${esc(piVal)}</span>
                </div>
                <div class="menu-row">
                  <span class="dot ${oc.installed ? 'dot-ok' : 'dot-muted'}" aria-hidden="true"></span>
                  <span class="menu-env-name">OpenCode</span>
                  <span class="menu-env-val tabular-nums">${esc(ocVal)}</span>
                </div>
                <div class="menu-row">
                  <span class="dot ${zc.installed ? 'dot-ok' : 'dot-muted'}" aria-hidden="true"></span>
                  <span class="menu-env-name">ZCode</span>
                  <span class="menu-env-val tabular-nums">${esc(zcVal)}</span>
                </div>
                <div class="menu-row">
                  <span class="dot ${cx.installed ? 'dot-ok' : 'dot-muted'}" aria-hidden="true"></span>
                  <span class="menu-env-name">Codex</span>
                  <span class="menu-env-val tabular-nums">${esc(cxVal)}</span>
                </div>
                <div class="menu-row">
                  <span class="dot ${online ? 'dot-ok' : 'dot-err'}" aria-hidden="true"></span>
                  <span class="menu-env-name">Magpie</span>
                  <span class="menu-env-val tabular-nums">${esc(gwVal)}</span>
                </div>
              </div>
              <div class="menu-div"></div>
              <div class="menu-sec">
                <div class="menu-lang">
                  <span class="menu-sec-title">${esc(t('language'))}</span>
                  <div class="hdr-actions" role="group" aria-label="${esc(t('language'))}">
                    <button
                      type="button"
                      class="menu-lang-btn ${lang === 'zh' ? 'is-active' : ''}"
                      aria-pressed="${lang === 'zh' ? 'true' : 'false'}"
                      data-action="menu-lang"
                      data-lang="zh"
                    >中文</button>
                    <button
                      type="button"
                      class="menu-lang-btn ${lang === 'en' ? 'is-active' : ''}"
                      aria-pressed="${lang === 'en' ? 'true' : 'false'}"
                      data-action="menu-lang"
                      data-lang="en"
                    >English</button>
                  </div>
                </div>
              </div>
              <div class="menu-div"></div>
              <div class="menu-ver tabular-nums">${esc(version ? `${t('title')} ${version}` : t('title'))}</div>
            </div>
          </details>
        </div>
      </header>
    `;
  }

  function renderTabs() {
    const runCount = ui.workerSummary?.running || 0;
    const tabs = [
      { id: 'models', label: t('tabModels'), badge: '' },
      { id: 'workers', label: t('tabWorkers'), badge: runCount > 0 ? String(runCount) : '' },
      { id: 'usage', label: t('tabUsage'), badge: '' },
    ];
    return `
      <nav class="tabs" role="tablist">
        ${tabs
          .map((tab) => {
            const active = ui.activeTab === tab.id;
            return `
              <button
                type="button"
                role="tab"
                id="tab-${tab.id}"
                aria-selected="${active ? 'true' : 'false'}"
                aria-controls="panel-${tab.id}"
                tabindex="${active ? '0' : '-1'}"
                class="tab ${active ? 'is-active' : ''}"
                data-action="switch-tab"
                data-tab="${tab.id}"
                data-focus-key="tab:${tab.id}"
              >
                <span>${esc(tab.label)}</span>
                ${tab.badge ? `<span class="tab-badge tabular-nums">${esc(tab.badge)}</span>` : ''}
              </button>
            `;
          })
          .join('')}
      </nav>
    `;
  }

  // ---------- Tab 1: Models ----------
  function renderAssignmentsBar(enabledModels) {
    if (!ui.data) return '';
    const defaultId = ui.data?.defaultReviewer || ui.data?.defaultWorker || '';

    const nameCounts = new Map();
    for (const m of enabledModels) {
      const n = displayName(m);
      nameCounts.set(n, (nameCounts.get(n) || 0) + 1);
    }

    const optionLabel = (m) => {
      const n = displayName(m);
      if ((nameCounts.get(n) || 0) > 1) {
        return `${n} · ${formatRouteSubtitle(m)}`;
      }
      return n;
    };

    const buildOptions = (selectedId) => {
      const opts = enabledModels.map(
        (m) => `<option value="${esc(m.id)}" ${m.id === selectedId ? 'selected' : ''}>${esc(optionLabel(m))}</option>`
      );
      if (selectedId && !enabledModels.some((m) => m.id === selectedId)) {
        const label = `${displayModelById(selectedId)}${t('notEnabledSuffix')}`;
        opts.push(`<option value="${esc(selectedId)}" selected>${esc(label)}</option>`);
      }
      if (opts.length === 0) {
        opts.push('<option value="" selected>—</option>');
      }
      return opts.join('');
    };

    const disabledAttr = ui.mutating || (enabledModels.length === 0 && !defaultId) ? 'disabled' : '';
    const revId = ui.data?.defaultReviewer || '';
    const wrkId = ui.data?.defaultWorker || '';
    const defaultsSplit = Boolean(revId && wrkId && revId !== wrkId);

    const splitHtml = defaultsSplit
      ? `
        <div class="assign-split">
          <span>${esc(
            t('defaultSplitNotice', {
              reviewer: displayModelById(revId),
              worker: displayModelById(wrkId),
            })
          )}</span>
          <button
            type="button"
            class="btn-inline-link"
            data-action="unify-default"
            data-id="${esc(defaultId)}"
            ${ui.mutating ? 'disabled' : ''}
          >${esc(t('unifyDefaultBtn'))}</button>
        </div>
      `
      : '';

    return `
      <section class="assign" aria-label="${esc(t('assignTitle'))}">
        <div class="assign-row">
          <label class="assign-label" for="assign-default">${esc(t('assignDefault'))}</label>
          <select
            id="assign-default"
            class="select"
            data-action="assign-default"
            data-focus-key="assign-default"
            ${disabledAttr}
          >${buildOptions(defaultId)}</select>
        </div>
        ${splitHtml}
      </section>
    `;
  }

  function formatPingMetaInfo(modelId) {
    const info = ui.pingResults[modelId];
    if (!info) return null;
    if (info.status === 'testing') {
      return {
        html: `<span>${esc(t('testing'))}</span>`,
        plain: t('testing'),
      };
    }
    if (info.status === 'ok') {
      const sec = info.durationMs != null ? (Number(info.durationMs) / 1000).toFixed(1) : '—';
      const detail = t('pingDetailOk', {
        thinking: info.thinking || 'min',
        inTok: info.inputTokens ?? 0,
        outTok: info.outputTokens ?? 0,
        sec,
        cost: formatUsd(info.costUsd),
      });
      return {
        html: `<span class="meta-ok tabular-nums">✓ ${esc(sec)}s</span>`,
        plain: detail,
      };
    }
    const detail = t('pingDetailFail', { error: info.error || 'unknown error' });
    return {
      html: `<span class="meta-err">✗ ${esc(t('pingFailShort'))}</span>`,
      plain: detail,
    };
  }

  function renderExpandedModelPanel(m) {
    const roles = Array.isArray(m.roles) ? m.roles : [];
    const presets = i18n().PRESET_ROLES || [];
    const customRoles = roles.filter((r) => !presets.includes(r));
    const isTesting = ui.pingResults[m.id]?.status === 'testing';
    const costStr = formatCost(m.cost);
    const hasPaidCost = Boolean(costStr && !isFreeCost(m.cost));
    const draftVal = typeof ui.tagDrafts[m.id] === 'string' ? ui.tagDrafts[m.id] : '';

    const presetButtons = presets
      .map((preset) => {
        const active = roles.includes(preset);
        return `
          <button
            type="button"
            class="role-preset-btn ${active ? 'is-active' : ''}"
            aria-pressed="${active ? 'true' : 'false'}"
            data-action="toggle-role"
            data-id="${esc(m.id)}"
            data-role="${esc(preset)}"
            ${ui.mutating ? 'disabled' : ''}
          ><span class="role-preset-label">${active ? '✓ ' : '+ '}${esc(i18n().formatRole(preset))}</span></button>
        `;
      })
      .join('');

    const customButtons = customRoles
      .map((role) => {
        const display = i18n().formatRole(role);
        return `
          <button
            type="button"
            class="role-preset-btn is-active"
            data-action="remove-role"
            data-id="${esc(m.id)}"
            data-role="${esc(role)}"
            title="${esc(display)}"
            aria-label="${esc(t('removeTagAria', { tag: display }))}"
            ${ui.mutating ? 'disabled' : ''}
          ><span class="role-preset-label">${esc(display)}</span><span class="role-preset-x" aria-hidden="true">×</span></button>
        `;
      })
      .join('');

    return `
      <div class="mcard-panel" id="mcard-panel-${esc(safeDomId(m.id))}">
        <div class="panel">
          <div class="panel-actions">
            <button
              type="button"
              class="btn-ghost"
              data-action="ping-model"
              data-id="${esc(m.id)}"
              ${isTesting ? 'disabled' : ''}
            >${esc(isTesting ? t('testing') : t('testConnAction'))}</button>
            <button
              type="button"
              class="btn-ghost"
              data-action="copy-id"
              data-id="${esc(m.id)}"
            >${esc(t('copyId'))}</button>
            <span class="spacer"></span>
            <button
              type="button"
              class="btn-danger-ghost"
              data-action="disable-model"
              data-id="${esc(m.id)}"
              ${ui.mutating ? 'disabled' : ''}
            >${esc(t('disableModel'))}</button>
          </div>
          ${
            hasPaidCost
              ? `<div class="kv"><span class="kv-label">${esc(t('colCost'))}</span><span class="kv-val tabular-nums">${esc(costStr)} · ${esc(t('priceUnitNote'))}</span></div>`
              : ''
          }
          <div class="kv">
            <span class="kv-label">${esc(t('tagsLabel'))}</span>
            <div class="role-editor">
              <div class="role-presets">${presetButtons}${customButtons}</div>
              <form class="role-form" data-role-form="${esc(m.id)}">
                <input
                  type="text"
                  class="role-input"
                  name="role"
                  maxlength="32"
                  value="${esc(draftVal)}"
                  data-role-draft-id="${esc(m.id)}"
                  data-focus-key="role-in:${esc(m.id)}"
                  placeholder="${esc(t('addTagPlaceholder'))}"
                  autocomplete="off"
                />
                <button type="submit" class="btn-ghost" ${ui.mutating ? 'disabled' : ''}>${esc(t('addTagBtn'))}</button>
              </form>
            </div>
          </div>
          <div class="kv">
            <span class="kv-label">${esc(t('idLabel'))}</span>
            <span class="kv-val kv-id mono" data-model-id-text="${esc(m.id)}">${esc(m.id)}</span>
          </div>
        </div>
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

    const defaultId = ui.data?.defaultReviewer || ui.data?.defaultWorker || null;
    const PING_TTL_MS = 15 * 60 * 1000;

    const cardsHtml = enabledModels
      .map((m) => {
        const isDefault = m.id === defaultId || Boolean(m.isDefault);
        const expanded = ui.expandedModelId === m.id;
        const rawPingInfo = ui.pingResults[m.id];
        const pingInfo =
          rawPingInfo && (rawPingInfo.status === 'testing' || !rawPingInfo.at || Date.now() - rawPingInfo.at < PING_TTL_MS)
            ? rawPingInfo
            : null;
        const isTesting = pingInfo?.status === 'testing';
        const recentPingFailed = pingInfo?.status === 'fail';

        const dotClass = isTesting
          ? 'dot-pulse'
          : recentPingFailed
            ? 'dot-err'
            : m.authHint
              ? 'dot-warn'
              : isModelReady(m)
                ? 'dot-ok'
                : 'dot-err';
        const dotTitle = recentPingFailed
          ? t('pingDetailFail', { error: pingInfo.error || 'unknown error' })
          : m.authHint || '';

        const levels = Array.isArray(m.supportedLevels) ? m.supportedLevels : [];
        const activeLevel = m.effectiveThinking || m.thinking || levels[0] || '';
        const thinkingSelectHtml =
          levels.length > 0
            ? `
              <select
                class="chip-select"
                data-action="set-thinking"
                data-id="${esc(m.id)}"
                data-focus-key="th:${esc(m.id)}"
                title="${esc(t('effortLabel'))}"
                aria-label="${esc(displayName(m))} ${esc(t('effortLabel'))}"
                ${ui.mutating ? 'disabled' : ''}
              >
                ${levels
                  .map((lv) => {
                    const label = lv === 'medium' ? 'med' : lv;
                    return `<option value="${esc(lv)}" ${activeLevel === lv ? 'selected' : ''}>${esc(label)}</option>`;
                  })
                  .join('')}
              </select>
            `
            : '';

        const routeFull = formatRouteSubtitle(m);
        const ctxVal = formatContextK(m.contextWindow);
        const costStr = formatCost(m.cost);
        const free = Boolean(m.isFree) || isFreeCost(m.cost);
        const sub = isModelSubscription(m);

        let costHtml = '';
        let costPlain = '';
        if (costStr) {
          costHtml = free
            ? `<span class="meta-ok">${esc(costStr)}</span>`
            : `<span class="tabular-nums" title="${esc(t('priceUnitNote'))}">${esc(costStr)}</span>`;
          costPlain = costStr;
        } else if (free) {
          costHtml = `<span class="meta-ok">${esc(t('free'))}</span>`;
          costPlain = t('free');
        } else if (sub) {
          costHtml = `<span>${esc(t('costPlan'))}</span>`;
          costPlain = t('costPlan');
        } else {
          costHtml = `<span class="cost-muted">${esc(t('priceUnknown'))}</span>`;
          costPlain = t('priceUnknown');
        }

        const leftMetaParts = [];
        const leftPlainParts = [];
        if (ctxVal && ctxVal !== '—') {
          leftMetaParts.push(`<span class="tabular-nums">${esc(t('ctxPrefix'))} ${esc(ctxVal)}</span>`);
          leftPlainParts.push(`${t('ctxPrefix')} ${ctxVal}`);
        }
        if (m.authHint) {
          leftMetaParts.push(`<span class="meta-warn">${esc(t('loginNeeded'))}</span>`);
          leftPlainParts.push(m.authHint);
        }
        const pingMeta = pingInfo ? formatPingMetaInfo(m.id) : null;
        if (pingMeta) {
          leftMetaParts.push(pingMeta.html);
          leftPlainParts.push(pingMeta.plain);
        }

        const roles = Array.isArray(m.roles) ? m.roles : [];
        let tagsRowHtml = '';
        if (roles.length > 0) {
          const shown = roles.slice(0, 2);
          const overflow = roles.length - shown.length;
          tagsRowHtml = `
            <div class="mcard-tags">
              ${shown.map((r) => `<span class="role-chip">${esc(i18n().formatRole(r))}</span>`).join('')}
              ${
                overflow > 0
                  ? `<button type="button" class="role-chip role-chip-more tabular-nums" data-action="open-tags" data-id="${esc(m.id)}" title="${esc(t('tagsLabel'))}">+${overflow}</button>`
                  : ''
              }
            </div>
          `;
        }

        const pingBtnStateClass = isTesting
          ? 'is-spinning is-testing'
          : pingInfo?.status === 'ok'
            ? 'is-ok'
            : pingInfo?.status === 'fail'
              ? 'is-err'
              : '';

        return `
          <article class="mcard" data-expanded="${expanded ? 'true' : 'false'}" data-model-id="${esc(m.id)}">
            <span class="mcard-dot dot ${dotClass}" ${dotTitle ? `title="${esc(dotTitle)}"` : ''} aria-hidden="true"></span>
            <button type="button" class="mcard-name" data-action="toggle-expand" data-id="${esc(m.id)}" aria-expanded="${expanded ? 'true' : 'false'}">
              <span class="name" title="${esc(m.id)}">${esc(displayName(m))}</span>
              ${isDefault ? `<span class="mark" title="${esc(t('markDefaultTitle'))}">${esc(t('markDefault'))}</span>` : ''}
            </button>
            <div class="mcard-ctl">
              <button
                type="button"
                class="icon-btn mcard-ping-btn ${pingBtnStateClass}"
                data-action="ping-model"
                data-id="${esc(m.id)}"
                title="${esc(t('testModelTitle', { name: displayName(m) }))}"
                aria-label="${esc(t('testModelTitle', { name: displayName(m) }))}"
                ${isTesting ? 'disabled' : ''}
              >${isTesting ? SPINNER_SVG : BOLT_SVG}</button>
              ${thinkingSelectHtml}
              <button
                type="button"
                class="icon-btn mcard-expand-btn"
                data-action="toggle-expand"
                data-id="${esc(m.id)}"
                data-focus-key="exp:${esc(m.id)}"
                aria-expanded="${expanded ? 'true' : 'false'}"
                aria-controls="mcard-panel-${esc(safeDomId(m.id))}"
                title="${esc(expanded ? t('collapse') : t('expand'))}"
                aria-label="${esc(expanded ? t('collapse') : t('expand'))}"
              >${CHEVRON_SVG}</button>
            </div>
            <div class="mcard-route" title="${esc(routeFull)}">${esc(routeFull)}</div>
            <div class="mcard-meta" title="${esc([...leftPlainParts, costPlain].filter(Boolean).join(' · '))}">
              <span class="mcard-meta-left">${leftMetaParts.join(' · ')}</span>
              <span class="mcard-meta-right">${costHtml}</span>
            </div>
            ${tagsRowHtml}
            ${expanded ? renderExpandedModelPanel(m) : ''}
          </article>
        `;
      })
      .join('');

    return `<div class="mcards">${cardsHtml}</div>`;
  }

  function renderAddModelsGroupsHtml(disabledModels) {
    const query = ui.modelSearch.trim().toLowerCase();
    const visiblePool = disabledModels.filter((m) => !isModelFoldedByDefault(m));
    const foldedCount = disabledModels.length - visiblePool.length;
    const activePool = ui.showAllMirrors ? disabledModels : visiblePool;

    const matchesFilter = (m) => {
      if (ui.modelFilter === 'pi' && m.harness !== 'pi') return false;
      if (ui.modelFilter === 'opencode' && m.harness !== 'opencode') return false;
      if (ui.modelFilter === 'zcode' && m.harness !== 'zcode') return false;
      if (ui.modelFilter === 'codex' && m.harness !== 'codex') return false;
      if (ui.modelFilter === 'free' && !(m.isFree || isFreeCost(m.cost))) return false;
      if (query) {
        const hay = `${m.id} ${m.name || ''} ${m.provider || ''} ${m.channel || ''} ${formatRouteSubtitle(m)} ${m.harness || ''}`.toLowerCase();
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
          ? `<div class="empty-card">
              <span>${esc(t('hiddenSearchMatches', { count: hiddenMatches }))}</span>
              <button type="button" class="btn-inline-link" data-action="show-folded-all">${esc(t('showAllAction'))}</button>
            </div>`
          : `<div class="empty-card">${esc(t('noMatchingModels'))}</div>`
        : sortedGroups
            .map((g) => {
              const sortedModels = [...g.models].sort((a, b) => {
                const aFree = a.isFree || isFreeCost(a.cost) ? 0 : 1;
                const bFree = b.isFree || isFreeCost(b.cost) ? 0 : 1;
                if (aFree !== bFree) return aFree - bFree;
                return displayName(a).localeCompare(displayName(b));
              });

              // Always label group by actual harness::provider key (never borrow first child's channel)
              const groupLabel = providerKeyLabel(g.key);
              const groupOpen = autoExpandGroups || ui.openProviderGroups.has(g.key);
              const muteNext = g.providerHidden ? '0' : '1';
              const muteLabel = g.providerHidden ? t('unmuteProviderBtn') : t('muteProviderBtn');
              const muteTitle = g.providerHidden
                ? t('unmuteProviderTitle', { provider: groupLabel })
                : t('muteProviderTitle', { provider: groupLabel });

              const rows = sortedModels
                .map((m) => {
                  const ctxVal = formatContextK(m.contextWindow);
                  const costStr = formatCost(m.cost);
                  const free = Boolean(m.isFree) || isFreeCost(m.cost);
                  const sub = isModelSubscription(m);
                  const displayCost = costStr || (free ? t('free') : sub ? t('costPlan') : '');
                  const subChannel =
                    m.channel &&
                    m.provider &&
                    m.channel.toLowerCase() !== m.provider.toLowerCase()
                      ? humanizeChannel(m.channel)
                      : '';
                  const metaShort = [subChannel, ctxVal !== '—' ? ctxVal : '', displayCost]
                    .filter(Boolean)
                    .join(' · ');

                  let suffixText = '';
                  let suffixTip = '';
                  if (m.isMirror) {
                    suffixText =
                      m.mirrorReason === 'reflexive_proxy'
                        ? t('reflexiveProxySuffix')
                        : t('mirrorSuffix');
                    suffixTip = m.canonicalId ? t('mirrorCanonicalTip', { id: m.canonicalId }) : '';
                  } else if (m.authHint) {
                    suffixText = t('loginNeeded');
                    suffixTip = m.authHint;
                  } else if (m.ready === false) {
                    suffixText = t('offline');
                  } else if (m.providerHidden) {
                    suffixText = t('mutedSuffix');
                  }

                  const rowTitle = [displayName(m), metaShort, suffixTip || m.id]
                    .filter(Boolean)
                    .join(' · ');

                  const pingInfo = ui.pingResults[m.id];
                  const isTesting = pingInfo?.status === 'testing';
                  let pingIcon = BOLT_SVG;
                  let pingClass = '';
                  let pingTitle = t('testModelTitle', { name: displayName(m) });
                  if (isTesting) {
                    pingIcon = SPINNER_SVG;
                    pingClass = 'is-spinning is-testing';
                    pingTitle = t('testing');
                  } else if (pingInfo?.status === 'ok') {
                    const sec =
                      pingInfo.durationMs != null
                        ? (Number(pingInfo.durationMs) / 1000).toFixed(1)
                        : '—';
                    pingIcon = '✓';
                    pingClass = 'is-ok';
                    pingTitle = t('pingDetailOk', {
                      thinking: pingInfo.thinking || 'min',
                      inTok: pingInfo.inputTokens ?? 0,
                      outTok: pingInfo.outputTokens ?? 0,
                      sec,
                      cost: formatUsd(pingInfo.costUsd),
                    });
                  } else if (pingInfo?.status === 'fail') {
                    pingIcon = '✗';
                    pingClass = 'is-err';
                    pingTitle = t('pingDetailFail', { error: pingInfo.error || 'unknown error' });
                  }

                  const foldedClass = isModelFoldedByDefault(m) ? 'is-folded' : '';

                  return `
                    <div class="orow ${foldedClass}">
                      <div class="orow-main">
                        <span class="orow-name" title="${esc(rowTitle)}">
                          ${esc(displayName(m))}${suffixText ? `<span class="orow-suffix"> · ${esc(suffixText)}</span>` : ''}
                        </span>
                        ${metaShort ? `<span class="orow-meta tabular-nums">${esc(metaShort)}</span>` : ''}
                      </div>
                      <button
                        type="button"
                        class="icon-btn orow-ping ${pingClass}"
                        data-action="ping-model"
                        data-id="${esc(m.id)}"
                        title="${esc(pingTitle)}"
                        aria-label="${esc(pingTitle)}"
                        ${isTesting ? 'disabled' : ''}
                      >${pingIcon}</button>
                      <button
                        type="button"
                        class="btn-ghost orow-enable"
                        data-action="enable-model"
                        data-id="${esc(m.id)}"
                        ${ui.mutating ? 'disabled' : ''}
                      >+ ${esc(t('enableModel'))}</button>
                    </div>
                  `;
                })
                .join('');

              return `
                <details class="pgroup ${g.providerHidden ? 'is-muted' : ''}" data-provider-group="${esc(g.key)}" ${groupOpen ? 'open' : ''}>
                  <summary class="pgroup-summary">
                    <span class="drawer-caret" aria-hidden="true">${CARET_RIGHT_SVG}</span>
                    <span class="pgroup-name" title="${esc(groupLabel)}">${esc(groupLabel)}</span>
                    <span class="pgroup-count tabular-nums">${esc(g.models.length)}</span>
                    <button
                      type="button"
                      class="pgroup-mute"
                      data-action="toggle-provider-hidden"
                      data-provider-key="${esc(g.key)}"
                      data-hidden="${muteNext}"
                      title="${esc(muteTitle)}"
                    >${esc(muteLabel)}</button>
                  </summary>
                  <div class="pgroup-list">${rows}</div>
                </details>
              `;
            })
            .join('');

    return { groupsHtml, visibleCount: visiblePool.length, foldedCount };
  }

  function renderAddModelsDrawer(disabledModels, enabledCount) {
    if (disabledModels.length === 0) return '';
    const isOpen = ui.addModelsOpen || enabledCount === 0;
    const { groupsHtml, visibleCount, foldedCount } = renderAddModelsGroupsHtml(disabledModels);

    const filters = [
      { id: 'all', label: t('filterAll') },
      { id: 'pi', label: t('filterPi') },
      { id: 'opencode', label: t('filterOpenCode') },
      { id: 'zcode', label: t('filterZCode') },
      { id: 'codex', label: t('filterCodex') },
      { id: 'free', label: t('filterFree') },
    ];

    const mutedProviders = Array.isArray(ui.data?.hiddenProviders) ? ui.data.hiddenProviders : [];
    const mutedStripHtml =
      mutedProviders.length > 0 && !ui.showAllMirrors
        ? `
          <div class="muted-bar">
            <span class="muted-label">${esc(t('mutedProvidersLabel'))}</span>
            ${mutedProviders
              .map((pk) => {
                const label = providerKeyLabel(pk);
                return `
                  <button
                    type="button"
                    class="muted-chip"
                    data-action="toggle-provider-hidden"
                    data-provider-key="${esc(pk)}"
                    data-hidden="0"
                    title="${esc(t('unmuteProviderTitle', { provider: label }))}"
                  >${esc(label)} ×</button>
                `;
              })
              .join('')}
          </div>
        `
        : '';

    const foldedCheckHtml =
      foldedCount > 0
        ? `
          <label class="folded-check">
            <input type="checkbox" data-action="toggle-show-mirrors" ${ui.showAllMirrors ? 'checked' : ''} />
            <span>${esc(t('showFolded', { count: foldedCount }))}</span>
          </label>
        `
        : '';

    return `
      <details class="drawer" id="add-models-details" ${isOpen ? 'open' : ''}>
        <summary class="drawer-summary">
          <span>${esc(t('addModels', { count: visibleCount }))}</span>
          <span class="drawer-caret" aria-hidden="true">${CARET_RIGHT_SVG}</span>
        </summary>
        <div class="drawer-body">
          <input
            type="search"
            id="model-search-input"
            class="search-input"
            data-focus-key="model-search"
            value="${esc(ui.modelSearch)}"
            placeholder="${esc(t('searchModelsPlaceholder'))}"
            autocomplete="off"
          />
          <div class="filter-chips" role="group">
            ${filters
              .map(
                (f) => `
                  <button
                    type="button"
                    class="filter-chip ${ui.modelFilter === f.id ? 'is-active' : ''}"
                    aria-pressed="${ui.modelFilter === f.id ? 'true' : 'false'}"
                    data-action="set-model-filter"
                    data-filter="${esc(f.id)}"
                  >${esc(f.label)}</button>
                `
              )
              .join('')}
          </div>
          <div id="add-models-groups">${groupsHtml}</div>
          ${foldedCheckHtml}
          ${mutedStripHtml}
        </div>
      </details>
    `;
  }

  function renderRuntimePresetsDrawer() {
    const presets = Array.isArray(ui.data?.presets) ? ui.data.presets : [];
    if (presets.length === 0) return '';
    const cliTools = presets[0]?.optionalCliTools || [];

    return `
      <details class="drawer" id="presets-details" ${ui.presetsOpen ? 'open' : ''}>
        <summary class="drawer-summary">
          <span>${esc(t('runtimesCount', { count: presets.length }))}</span>
          <span class="drawer-caret" aria-hidden="true">${CARET_RIGHT_SVG}</span>
        </summary>
        <div class="drawer-body">
          <div class="presets-list">
            ${presets
              .map((p) => {
                const mode = [
                  p.allowWrite ? t('readWrite') : t('readOnly'),
                  p.allowWeb ? t('webBridge') : t('noNetwork'),
                ].join(' · ');
                return `
                  <div class="preset-item">
                    <div class="preset-head">
                      <span class="preset-name">${esc(p.label)}</span>
                      <span class="preset-mode">${esc(mode)}</span>
                    </div>
                    ${p.description ? `<div class="preset-desc">${esc(p.description)}</div>` : ''}
                    ${p.tools?.length ? `<div class="preset-tools mono">${esc(p.tools.join(', '))}</div>` : ''}
                  </div>
                `;
              })
              .join('')}
          </div>
          ${
            cliTools.length
              ? `<div class="host-tools-row">${esc(t('cliToolsLabel'))}: <span class="mono">${esc(cliTools.join(', '))}</span></div>`
              : ''
          }
        </div>
      </details>
    `;
  }

  function renderModelsTab(models) {
    const defaultId = ui.data?.defaultReviewer || null;
    const workerId = ui.data?.defaultWorker || null;
    const rank = (m) => {
      if (m.id === defaultId || Boolean(m.isDefault)) return 0;
      if (m.id === workerId || Boolean(m.isDefaultWorker)) return 1;
      return 2;
    };
    const enabledModels = models
      .filter((m) => m.enabled)
      .sort((a, b) => rank(a) - rank(b) || displayName(a).localeCompare(displayName(b)));
    const disabledModels = models.filter((m) => !m.enabled);
    const { anyHarness } = computeHealthInfo(models);

    const testBtnLabel = ui.testing
      ? t('testAllProgress', { done: ui.testAllDone, total: ui.testAllTotal })
      : t('testAll');

    return `
      <div id="panel-models" role="tabpanel" aria-labelledby="tab-models" class="sec">
        ${renderAssignmentsBar(enabledModels)}
        <div class="sec-h">
          <span>${esc(t('enabledSection'))} · <span class="tabular-nums">${enabledModels.length}</span></span>
          <button
            type="button"
            class="btn-ghost tabular-nums"
            data-action="test-conn"
            title="${esc(t('testAllTitle'))}"
            ${ui.testing || !anyHarness || enabledModels.length === 0 ? 'disabled' : ''}
          >${esc(testBtnLabel)}</button>
        </div>
        ${renderEnabledCards(enabledModels)}
        ${renderAddModelsDrawer(disabledModels, enabledModels.length)}
        ${renderRuntimePresetsDrawer()}
      </div>
    `;
  }

  // ---------- Tab 2: Workers ----------
  function statusDotClass(status) {
    if (status === 'running') return 'dot-pulse';
    if (status === 'idle' || status === 'completed') return 'dot-ok';
    if (status === 'failed' || status === 'orphaned') return 'dot-err';
    return 'dot-muted';
  }

  function workerStatusToneClass(status) {
    if (status === 'running') return 'is-running';
    if (status === 'idle' || status === 'completed') return 'is-ok';
    if (status === 'failed' || status === 'orphaned') return 'is-err';
    return 'is-muted';
  }

  function formatTurnMetricsFallback(ev) {
    const parts = [];
    if (ev.turn != null) parts.push(`#${ev.turn}`);
    const totalTok =
      ev.totalTokens ??
      (ev.inputTokens != null || ev.outputTokens != null
        ? Number(ev.inputTokens || 0) + Number(ev.outputTokens || 0)
        : null);
    if (totalTok != null && totalTok > 0) parts.push(`${formatContextK(totalTok)} tok`);
    if (ev.durationMs != null) parts.push(formatDuration(ev.durationMs));
    if (ev.costUsd != null && Number(ev.costUsd) > 0) parts.push(formatUsd(ev.costUsd));
    return parts.join(' · ');
  }

  function renderWorkerDetailDrawer(job) {
    if (ui.selectedJobId !== job.jobId) return '';
    const detail = ui.selectedJobDetail;
    const tel = job.telemetry || {};

    let actionBtnHtml = '';
    if (job.effectiveStatus === 'running') {
      const cKey = `stop:${job.jobId}`;
      const confirming = ui.confirmKey === cKey;
      actionBtnHtml = `
        <button
          type="button"
          class="btn-danger-ghost ${confirming ? 'is-confirming' : ''}"
          data-action="stop-worker"
          data-id="${esc(job.jobId)}"
          ${ui.mutating ? 'disabled' : ''}
        >${esc(confirming ? t('confirmStop') : t('stopBtn'))}</button>
      `;
    } else if (job.effectiveStatus !== 'closed') {
      const cKey = `close:${job.jobId}`;
      const confirming = ui.confirmKey === cKey;
      actionBtnHtml = `
        <button
          type="button"
          class="${confirming ? 'btn-danger-ghost is-confirming' : 'btn-ghost'}"
          data-action="close-worker"
          data-id="${esc(job.jobId)}"
          ${ui.mutating ? 'disabled' : ''}
        >${esc(confirming ? t('confirmClose') : t('closeBtn'))}</button>
      `;
    }

    let bodyHtml = '';
    if (!detail || detail.jobId !== job.jobId) {
      bodyHtml = `<div class="empty-card">${esc(t('loading'))}</div>`;
    } else if (ui.detailTab === 'events') {
      const events = Array.isArray(detail.recentEvents) ? detail.recentEvents : [];
      if (events.length === 0) {
        bodyHtml = `<div class="empty-card">${esc(t('noEvents'))}</div>`;
      } else {
        bodyHtml = `
          <ul class="event-list">
            ${events
              .slice(-20)
              .reverse()
              .map((ev) => {
                const baseType = ev.type || ev.kind || ev.event || 'event';
                const label = ev.tool
                  ? `${baseType}: ${ev.tool}${ev.isError ? ' (err)' : ''}`
                  : baseType;
                const summary =
                  ev.summary ||
                  ev.text ||
                  ev.message ||
                  ev.promptPreview ||
                  ev.error ||
                  (baseType === 'turn_metrics' ? formatTurnMetricsFallback(ev) : '');
                return `
                  <li class="event-row">
                    <span class="event-time mono tabular-nums">${esc(formatClock(ev.ts))}</span>
                    <span class="event-kind mono">${esc(label)}</span>
                    ${summary ? `<span class="event-text" title="${esc(summary)}">${esc(summary)}</span>` : ''}
                  </li>
                `;
              })
              .join('')}
          </ul>
        `;
      }
    } else if (ui.detailTab === 'diff') {
      const files = Array.isArray(detail.diff?.files) ? detail.diff.files : [];
      if (files.length === 0) {
        bodyHtml = `<div class="empty-card">${esc(t('noDiff'))}</div>`;
      } else {
        bodyHtml = `
          <div class="diff-list">
            ${
              job.diffSummary?.filesChanged
                ? `<div class="diff-summary tabular-nums">${esc(t('filesMeta', { n: job.diffSummary.filesChanged }))} +${esc(job.diffSummary.insertions || 0)} -${esc(job.diffSummary.deletions || 0)}</div>`
                : ''
            }
            <ul class="diff-files">
              ${files
                .map(
                  (f) => `
                <li class="diff-file mono">
                  <span>${esc(f.status || 'M')}</span>
                  <span class="truncate" title="${esc(f.path)}">${esc(f.path)}</span>
                  <span class="tabular-nums">+${esc(f.added || 0)} -${esc(f.deleted || 0)}</span>
                </li>
              `
                )
                .join('')}
            </ul>
            ${
              detail.diff?.patch
                ? `<pre class="diff-pre mono">${esc(detail.diff.patch.slice(0, 6000))}</pre>`
                : ''
            }
          </div>
        `;
      }
    } else {
      const meta = detail.meta || {};
      const st = detail.state || {};
      const h = st.harness || meta.harness || job.harness || 'pi';
      const prov = st.provider || meta.provider || 'magpie';
      const speedStr =
        tel.tokPerSec != null
          ? `${tel.tokPerSec} t/s`
          : tel.ttftMs != null
            ? `TTFT ${formatDuration(tel.ttftMs)}`
            : '—';
      const runTurnsVal = (job.runTelemetry?.turns ?? tel.runTurns ?? tel.turns) || 0;
      const totalTurns = tel.turns ?? runTurnsVal;
      const turnsDetailStr =
        totalTurns !== runTurnsVal
          ? `${t('runTurnsLabel', { n: runTurnsVal })} · ${t('totalTurnsLabel', { n: totalTurns })}`
          : t('runTurnsLabel', { n: runTurnsVal });

      bodyHtml = `
        <dl class="info-kv">
          <dt>${esc(t('metricCtx'))}</dt><dd class="mono tabular-nums">${esc(formatContextK(tel.peakContextTokens))}</dd>
          <dt>${esc(t('metricCache'))}</dt><dd class="mono tabular-nums">${esc(formatPct(tel.cacheHitRate))}</dd>
          <dt>${esc(t('metricSpeed'))}</dt><dd class="mono tabular-nums">${esc(speedStr)}</dd>
          <dt>${esc(t('metricTotalTurns'))}</dt><dd class="mono tabular-nums">${esc(turnsDetailStr)}</dd>
          <dt>${esc(t('metricJobId'))}</dt><dd class="mono">${esc(detail.jobId)}</dd>
          <dt>${esc(t('metricHarness'))}</dt><dd>${esc(formatRouteSubtitle({ harness: h, provider: prov, channel: st.channel || meta.channel || job.channel }))}</dd>
          <dt>cwd</dt><dd class="mono truncate" title="${esc(meta.cwd || st.cwd || '')}">${esc(meta.cwd || st.cwd || '—')}</dd>
          <dt>preset</dt><dd class="mono">${esc(meta.preset || st.preset || job.preset || 'worker')}</dd>
          <dt>session</dt><dd class="mono tabular-nums">${detail.sessionExists ? `${Math.round(detail.sessionBytes / 1024)} KB` : 'expired'}</dd>
          ${meta.allowWrite?.length ? `<dt>whitelist</dt><dd class="mono">${esc(meta.allowWrite.join(', '))}</dd>` : ''}
          ${meta.verifyCmd ? `<dt>verify</dt><dd class="mono">${esc(meta.verifyCmd)}</dd>` : ''}
          ${st.lastError ? `<dt>error</dt><dd class="meta-err">${esc(st.lastError)}</dd>` : ''}
        </dl>
      `;
    }

    const fullTitle = normalizeWorkerTitle(detail.title || job.title || job.jobId) || job.jobId;
    const dTabs = [
      { id: 'events', label: t('detailEvents') },
      { id: 'diff', label: t('detailDiff') },
      { id: 'info', label: t('detailInfo') },
    ];
    const safeId = safeDomId(job.jobId);

    return `
      <div class="wcard-drawer" id="wdrawer-${esc(safeId)}">
        <div class="wdrawer-full-title">${esc(fullTitle)}</div>
        <div class="wdrawer-bar">
          <div class="wdrawer-tabs" role="tablist">
            ${dTabs
              .map((dt) => {
                const active = ui.detailTab === dt.id;
                return `
                  <button
                    type="button"
                    role="tab"
                    id="wtab-${esc(safeId)}-${dt.id}"
                    class="wdrawer-tab ${active ? 'is-active' : ''}"
                    aria-selected="${active ? 'true' : 'false'}"
                    aria-controls="wpanel-${esc(safeId)}"
                    tabindex="${active ? '0' : '-1'}"
                    data-action="detail-tab"
                    data-dtab="${dt.id}"
                    data-focus-key="dtab:${dt.id}"
                  >${esc(dt.label)}</button>
                `;
              })
              .join('')}
          </div>
          ${actionBtnHtml ? `<div class="wdrawer-actions">${actionBtnHtml}</div>` : ''}
        </div>
        <div class="wdrawer-body" id="wpanel-${esc(safeId)}" role="tabpanel" aria-labelledby="wtab-${esc(safeId)}-${esc(ui.detailTab)}">${bodyHtml}</div>
      </div>
    `;
  }

  function renderWorkersTab() {
    // Derive mutually exclusive counts directly from current displayed jobs using the exact same resolver as cards
    const counts = { running: 0, idle: 0, completed: 0, stopped: 0, failed: 0, closed: 0 };
    for (const j of ui.workers) {
      const ds = resolveDisplayStatus(j);
      if (ds === 'running') counts.running += 1;
      else if (ds === 'idle') counts.idle += 1;
      else if (ds === 'completed') counts.completed += 1;
      else if (ds === 'stopped') counts.stopped += 1;
      else if (ds === 'failed' || ds === 'orphaned') counts.failed += 1;
      else if (ds === 'closed') counts.closed += 1;
    }

    const bar = `
      <div class="wbar">
        <div class="wbar-counts tabular-nums">
          <span class="wbar-count"><span class="dot dot-pulse" aria-hidden="true"></span>${esc(counts.running)} ${esc(t('runningLabel'))}</span>
          ${counts.idle ? `<span class="wbar-count"><span class="dot dot-ok" aria-hidden="true"></span>${esc(counts.idle)} ${esc(t('idleLabel'))}</span>` : ''}
          ${counts.completed ? `<span class="wbar-count"><span class="dot dot-ok" aria-hidden="true"></span>${esc(counts.completed)} ${esc(t('completedLabel'))}</span>` : ''}
          ${counts.stopped ? `<span class="wbar-count"><span class="dot dot-muted" aria-hidden="true"></span>${esc(counts.stopped)} ${esc(t('stoppedLabel'))}</span>` : ''}
          ${counts.failed ? `<span class="wbar-count"><span class="dot dot-err" aria-hidden="true"></span>${esc(counts.failed)} ${esc(t('failedLabel'))}</span>` : ''}
          ${ui.showClosed && counts.closed ? `<span class="wbar-count"><span class="dot dot-muted" aria-hidden="true"></span>${esc(counts.closed)} ${esc(t('closedLabel'))}</span>` : ''}
        </div>
        <label class="wbar-check">
          <input type="checkbox" data-action="toggle-show-closed" ${ui.showClosed ? 'checked' : ''} />
          <span>${esc(t('showClosed'))}</span>
        </label>
      </div>
    `;

    const staleWorkerBanner =
      ui.workersError && ui.workersLoaded
        ? `
          <div class="stale-banner">
            <span>${esc(t('workersStaleBanner', { time: formatClock(ui.workersLastSyncAt) || '—' }))}</span>
            <button type="button" class="btn-inline-link" data-action="retry-workers">${esc(t('retryBtn'))}</button>
          </div>
        `
        : '';

    if (!ui.workersLoaded) {
      return `
        <div id="panel-workers" role="tabpanel" aria-labelledby="tab-workers" class="sec">
          ${bar}
          ${
            ui.workersError
              ? `<div class="stale-banner"><span>${esc(t('workersLoadFailed'))}</span><button type="button" class="btn-inline-link" data-action="retry-workers">${esc(t('retryBtn'))}</button></div>`
              : `<div class="empty-card">${esc(t('loading'))}</div>`
          }
        </div>
      `;
    }

    if (ui.workers.length === 0) {
      return `
        <div id="panel-workers" role="tabpanel" aria-labelledby="tab-workers" class="sec">
          ${bar}
          ${staleWorkerBanner}
          <div class="empty-card">${formatInlineCode(t('emptyWorkers'))}</div>
        </div>
      `;
    }

    const cards = ui.workers
      .map((job) => {
        const tel = job.telemetry || {};
        const runTel = job.runTelemetry || tel;
        const isSelected = ui.selectedJobId === job.jobId;
        const displayStatus = resolveDisplayStatus(job);
        const statusLabel = t(`status_${displayStatus}`);
        const cleanTitle = normalizeWorkerTitle(job.title || job.jobId) || job.jobId;
        const modelLabel = job.model ? displayModelById(job.model) : '—';
        const routeSub = formatRouteSubtitle(job);
        const kindLabel = formatTaskKindLabel(job);
        const runTurns = runTel.turns ?? tel.runTurns ?? tel.turns ?? 0;
        const maxTurns = runTel.maxTurns ?? tel.maxTurns ?? null;
        const turnsText = maxTurns
          ? t('turnsMeta', { run: runTurns, max: maxTurns })
          : t('turnsCount', { n: runTurns });

        const runCostVal = runTel.costReported === false ? null : runTel.costUsd ?? tel.costUsd;
        const isSub = isModelSubscription(job);
        const costStr = formatBillingCost({
          costUsd: runCostVal,
          billingType: isSub ? 'subscription' : runCostVal != null ? 'metered' : 'unknown',
        });
        const isUnknownCost = costStr === t('costUnknown');

        const metricParts = [`<span class="tabular-nums">${esc(turnsText)}</span>`];
        metricParts.push(
          `<span class="wcard-cost tabular-nums ${isUnknownCost ? 'cost-muted' : ''}">${esc(costStr)}</span>`
        );
        if (job.diffSummary?.filesChanged) {
          const diffStr = `${t('filesMeta', { n: job.diffSummary.filesChanged })} +${job.diffSummary.insertions || 0} -${job.diffSummary.deletions || 0}`;
          metricParts.push(`<span class="tabular-nums">${esc(diffStr)}</span>`);
        }
        if (job.verification) {
          const vLabel = job.verification.ok ? `✓ ${t('verifyPass')}` : `✗ ${t('verifyFail')}`;
          metricParts.push(
            `<span class="${job.verification.ok ? 'meta-ok' : 'meta-err'}">${esc(vLabel)}</span>`
          );
        }

        const relAge =
          displayStatus !== 'running'
            ? formatRelativeTime(job.updatedAt || job.finishedAt || job.startedAt)
            : '';

        const effectiveAlert =
          job.alert ||
          (displayStatus === 'orphaned'
            ? { level: 'err', message: t('orphanedHint') }
            : null);

        return `
          <article class="wcard" data-selected="${isSelected ? 'true' : 'false'}">
            <button
              type="button"
              class="wcard-btn"
              data-action="select-worker"
              data-id="${esc(job.jobId)}"
              data-focus-key="wk:${esc(job.jobId)}"
              aria-expanded="${isSelected ? 'true' : 'false'}"
              aria-controls="wdrawer-${esc(safeDomId(job.jobId))}"
            >
              <div class="wcard-head">
                <span class="wcard-dot dot ${statusDotClass(displayStatus)}" aria-hidden="true"></span>
                <span class="wcard-title">${esc(cleanTitle)}</span>
                <span class="wcard-status ${workerStatusToneClass(displayStatus)}">
                  <span>${esc(statusLabel)}</span>
                  ${CHEVRON_SVG}
                </span>
              </div>
              <div class="wcard-route-row">
                <span class="wkind-tag">${esc(kindLabel)}</span>
                <span class="wcard-route-text">${esc(modelLabel)} · ${esc(routeSub)}</span>
              </div>
              <div class="wcard-metrics-row">
                <span class="wcard-metrics-left">${metricParts.join(' · ')}</span>
                ${relAge ? `<span class="wcard-age tabular-nums">${esc(relAge)}</span>` : ''}
              </div>
            </button>
            ${
              effectiveAlert
                ? `<div class="wcard-alert ${effectiveAlert.level === 'err' || effectiveAlert.level === 'error' ? 'is-err' : ''}">${esc(effectiveAlert.message || effectiveAlert.code)}</div>`
                : ''
            }
            ${renderWorkerDetailDrawer(job)}
          </article>
        `;
      })
      .join('');

    return `
      <div id="panel-workers" role="tabpanel" aria-labelledby="tab-workers" class="sec">
        ${bar}
        ${staleWorkerBanner}
        <div class="wcards">${cards}</div>
      </div>
    `;
  }

  // ---------- Tab 3: Usage ----------
  function renderUsageTab() {
    const reqKey = `${ui.usageDays}:${ui.usageKind}`;
    const cached = ui.usageCache[reqKey] || null;
    const keyError = ui.usageErrorByKey[reqKey] || null;
    const isLoadingKey = ui.usageLoadingKey === reqKey;
    const u = cached ? cached.data : null;

    // Kind pill counts can come from the current days:all cache if current kind hasn't loaded yet
    const allKeyCached = ui.usageCache[`${ui.usageDays}:all`]?.data || u;
    const byKind = Array.isArray(allKeyCached?.byKind) ? allKeyCached.byKind : [];
    const kindCountMap = new Map(byKind.map((k) => [k.kind, k.runs || 0]));
    const allCount = byKind.reduce((acc, k) => acc + (k.runs || 0), 0);
    const hasCounts = byKind.length > 0;
    const kindTabs = [
      { id: 'all', label: t('kindAll'), count: allCount },
      { id: 'review', label: t('kindReview'), count: kindCountMap.get('review') || 0 },
      { id: 'execute', label: t('kindExecute'), count: kindCountMap.get('execute') || 0 },
      { id: 'bench', label: t('kindBench'), count: kindCountMap.get('bench') || 0 },
      { id: 'ping', label: t('kindPing'), count: kindCountMap.get('ping') || 0 },
    ];

    const head = `
      <div class="usage-head">
        <span class="sec-h">${esc(t('usageTitle'))}</span>
        <div class="seg-group" role="group">
          <button
            type="button"
            class="seg-btn ${ui.usageDays === 7 ? 'is-active' : ''}"
            aria-pressed="${ui.usageDays === 7 ? 'true' : 'false'}"
            data-action="usage-days"
            data-days="7"
          >${esc(t('days7'))}</button>
          <button
            type="button"
            class="seg-btn ${ui.usageDays === 30 ? 'is-active' : ''}"
            aria-pressed="${ui.usageDays === 30 ? 'true' : 'false'}"
            data-action="usage-days"
            data-days="30"
          >${esc(t('days30'))}</button>
        </div>
      </div>
    `;

    const kindBar = `
      <div class="ukind-bar" role="group" aria-label="${esc(t('usageTitle'))}">
        ${kindTabs
          .map((kt) => {
            const active = ui.usageKind === kt.id;
            const suffix = hasCounts ? ` ${kt.count}` : '';
            return `<button type="button" class="ukind-pill ${active ? 'is-active' : ''}" aria-pressed="${active ? 'true' : 'false'}" data-action="usage-kind" data-kind="${esc(kt.id)}">${esc(kt.label)}${esc(suffix)}</button>`;
          })
          .join('')}
      </div>
    `;

    // Strictly never render another filter's data when current key has no cached snapshot
    if (!u) {
      return `
        <div id="panel-usage" role="tabpanel" aria-labelledby="tab-usage" class="sec">
          ${head}
          ${kindBar}
          ${
            keyError && !isLoadingKey
              ? `<div class="stale-banner"><span>${esc(t('usageLoadFailedStrict'))}</span><button type="button" class="btn-inline-link" data-action="retry-usage">${esc(t('retryBtn'))}</button></div>`
              : `<div class="empty-card">${esc(t('loading'))}</div>`
          }
        </div>
      `;
    }

    const totals = u.totals || {};
    const costDisplay =
      totals.costKnownRuns > 0 || !totals.hasIncompleteCost
        ? formatUsd(totals.costUsd || 0)
        : totals.subscriptionRuns > 0 && totals.costUnknownRuns === 0
          ? t('costPlan')
          : t('costUnknown');

    const kpis = `
      <div class="kpis tabular-nums">
        <div class="kpi"><div class="kpi-label">${esc(t('usageRuns'))}</div><div class="kpi-val">${esc(totals.runs || 0)}</div></div>
        <div class="kpi"><div class="kpi-label">${esc(t('usageCost'))}</div><div class="kpi-val">${esc(costDisplay)}</div></div>
        <div class="kpi"><div class="kpi-label">${esc(t('usageCache'))}</div><div class="kpi-val">${esc(formatPct(totals.cacheHitRate))}</div></div>
        <div class="kpi"><div class="kpi-label">${esc(t('usageOutput'))}</div><div class="kpi-val">${esc(formatTokenCount(totals.outputTokens ?? 0))}</div></div>
      </div>
    `;

    const coverageText =
      (totals.runs || 0) > 0
        ? totals.hasIncompleteCost
          ? t('costCoverageLine', {
              known: totals.costKnownRuns || 0,
              sub: totals.subscriptionRuns || 0,
              unknown: totals.costUnknownRuns || 0,
            })
          : t('costCoverageKnownOnly', { known: totals.costKnownRuns || totals.runs || 0 })
        : '';
    const coverageHtml = coverageText
      ? `<div class="usage-coverage">${esc(coverageText)}</div>`
      : '';

    const staleBanner = keyError
      ? `
        <div class="stale-banner">
          <span>${esc(t('usageStaleSync', { time: formatClock(cached.fetchedAt) || '—' }))}</span>
          <button type="button" class="btn-inline-link" data-action="retry-usage">${esc(t('retryBtn'))}</button>
        </div>
      `
      : '';

    const rows = Array.isArray(u.byModel) ? u.byModel : [];
    const recent = Array.isArray(u.recentRuns) ? u.recentRuns : [];

    if (rows.length === 0) {
      return `
        <div id="panel-usage" role="tabpanel" aria-labelledby="tab-usage" class="sec">
          ${head}
          ${kindBar}
          ${staleBanner}
          ${kpis}
          ${coverageHtml}
          <div class="empty-card">${esc(ui.usageKind === 'all' ? t('usageEmpty') : t('usageRecentEmpty'))}</div>
        </div>
      `;
    }

    const tableRows = rows
      .map((r) => {
        const label = displayModelById(r.model);
        const routeSub = formatRouteSubtitle(r);
        const costStr = formatBillingCost(r);
        const isUnknown = costStr === t('costUnknown');
        const costTitle = r.hasIncompleteCost ? t('costIncompleteHint') : r.costUsd != null ? `$${Number(r.costUsd).toFixed(6)}` : '';
        return `
          <tr>
            <td title="${esc(r.model)}">
              <div class="umodel-cell">
                <span class="umodel-name">${esc(label)}</span>
                <span class="umodel-sub">${esc(routeSub)}</span>
              </div>
            </td>
            <td>${esc(r.runs)}</td>
            <td>${esc(formatPct(r.cacheHitRate))}</td>
            <td>${esc(formatTokenCount(r.outputTokens ?? 0))}</td>
            <td class="${isUnknown ? 'cost-muted' : ''}" title="${esc(costTitle)}">${esc(costStr)}</td>
          </tr>
        `;
      })
      .join('');

    const listRows = rows
      .map((r) => {
        const label = displayModelById(r.model);
        const routeSub = formatRouteSubtitle(r);
        const costStr = formatBillingCost(r);
        const isUnknown = costStr === t('costUnknown');
        const costTitle = r.hasIncompleteCost ? t('costIncompleteHint') : r.costUsd != null ? `$${Number(r.costUsd).toFixed(6)}` : '';
        const meta = `${r.runs} ${t('runsUnit')} · ${t('colCache')} ${formatPct(r.cacheHitRate)} · ${t('outTokensFmt', { n: formatTokenCount(r.outputTokens ?? 0) })}`;
        return `
          <div class="ulist-row">
            <div class="ulist-top">
              <span class="ulist-name" title="${esc(r.model)}">${esc(label)}</span>
              <span class="ulist-cost tabular-nums ${isUnknown ? 'cost-muted' : ''}" title="${esc(costTitle)}">${esc(costStr)}</span>
            </div>
            <div class="umodel-sub">${esc(routeSub)}</div>
            <div class="ulist-meta tabular-nums">${esc(meta)}</div>
          </div>
        `;
      })
      .join('');

    const recentHtml =
      recent.length > 0
        ? `
          <div class="usage-subhead">${esc(t('usageRecent'))}</div>
          <div class="urecent-wrap">
            <div class="urecent-list">
              ${recent
                .map((run) => {
                  const timeStr = formatRelativeTime(run.ts) || formatClock(run.ts);
                  const kindStr = formatTaskKindLabel(run);
                  const modelStr = displayModelById(run.model);
                  const routeStr = formatRouteSubtitle(run);
                  const costStr = formatBillingCost(run);
                  const isUnknown = costStr === t('costUnknown');
                  const durStr = formatDuration(run.durationMs);
                  const stKey = `runStatus_${run.status || 'unknown'}`;
                  const showErrStatus =
                    run.status && run.status !== 'success' && run.status !== 'unknown';
                  const subParts = [routeStr];
                  if (durStr !== '—') subParts.push(durStr);
                  subParts.push(t('outTokensFmt', { n: formatTokenCount(run.outputTokens ?? 0) }));
                  return `
                    <div class="urecent-row">
                      <div class="urecent-top">
                        <span class="urecent-time" title="${esc(run.ts)}">${esc(timeStr)}</span>
                        <span class="wkind-tag">${esc(kindStr)}</span>
                        <span class="urecent-model" title="${esc(run.model)}">${esc(modelStr)}</span>
                        ${showErrStatus ? `<span class="urecent-badge-err">${esc(t(stKey))}</span>` : ''}
                        <span class="urecent-cost ${isUnknown ? 'cost-muted' : ''}">${esc(costStr)}</span>
                      </div>
                      <div class="urecent-sub">${esc(subParts.join(' · '))}</div>
                    </div>
                  `;
                })
                .join('')}
            </div>
          </div>
        `
        : '';

    return `
      <div id="panel-usage" role="tabpanel" aria-labelledby="tab-usage" class="sec">
        ${head}
        ${kindBar}
        ${staleBanner}
        ${kpis}
        ${coverageHtml}
        <div class="usage-subhead">${esc(t('usageByModel'))}</div>
        <div class="utable-wrap">
          <table class="utable tabular-nums">
            <colgroup>
              <col class="c-name" />
              <col class="c-num" />
              <col class="c-num" />
              <col class="c-num" />
              <col class="c-cost" />
            </colgroup>
            <thead>
              <tr>
                <th>${esc(t('colModel'))}</th>
                <th>${esc(t('colRuns'))}</th>
                <th>${esc(t('colCache'))}</th>
                <th>${esc(t('colOut'))}</th>
                <th>${esc(t('colCost'))}</th>
              </tr>
            </thead>
            <tbody>${tableRows}</tbody>
          </table>
          <div class="ulist">${listRows}</div>
        </div>
        ${recentHtml}
      </div>
    `;
  }

  function bindProviderGroupToggles(scopeEl) {
    if (!scopeEl) return;
    scopeEl.querySelectorAll('details[data-provider-group]').forEach((groupEl) => {
      groupEl.addEventListener('toggle', () => {
        const key = groupEl.getAttribute('data-provider-group');
        if (!key) return;
        if (groupEl.open) ui.openProviderGroups.add(key);
        else ui.openProviderGroups.delete(key);
      });
    });
  }

  function patchAddModelsGroupsInPlace() {
    const host = document.getElementById('add-models-groups');
    if (!host) return false;
    const disabledModels = getModels().filter((m) => !m.enabled);
    const { groupsHtml } = renderAddModelsGroupsHtml(disabledModels);
    host.innerHTML = groupsHtml;
    bindProviderGroupToggles(host);
    return true;
  }

  // ---------- Main Render ----------
  function renderInternal() {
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
      ${renderTopbar(models)}
      <main class="panel-body">${tabContent}</main>
    `;

    const menuEl = document.getElementById('hdr-menu');
    if (menuEl) {
      menuEl.addEventListener('toggle', () => {
        ui.menuOpen = menuEl.open;
      });
    }

    const addEl = document.getElementById('add-models-details');
    if (addEl) {
      addEl.addEventListener('toggle', () => {
        ui.addModelsOpen = addEl.open;
      });
    }

    const presetsEl = document.getElementById('presets-details');
    if (presetsEl) {
      presetsEl.addEventListener('toggle', () => {
        ui.presetsOpen = presetsEl.open;
      });
    }

    bindProviderGroupToggles(root);
  }

  function renderPreservingFocus() {
    const root = document.getElementById('app');
    const active = document.activeElement;
    const insideApp = Boolean(root && active && root.contains(active));
    const focusKey = insideApp ? active.dataset?.focusKey || null : null;
    let selStart = null;
    let selEnd = null;
    if (insideApp && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
      try {
        selStart = active.selectionStart;
        selEnd = active.selectionEnd;
      } catch {
        // Ignore input types without selection
      }
    }

    // Preserve scroll positions of open worker drawers/lists across background refreshes
    const savedScrolls = new Map();
    if (root) {
      root.querySelectorAll('.event-list, .diff-files, .diff-pre').forEach((el, idx) => {
        if (el.scrollTop > 0) {
          savedScrolls.set(`${el.className}:${idx}`, el.scrollTop);
        }
      });
    }

    renderInternal();

    if (root && savedScrolls.size > 0) {
      root.querySelectorAll('.event-list, .diff-files, .diff-pre').forEach((el, idx) => {
        const prevTop = savedScrolls.get(`${el.className}:${idx}`);
        if (typeof prevTop === 'number') {
          el.scrollTop = prevTop;
        }
      });
    }

    if (focusKey && root) {
      const target = Array.from(root.querySelectorAll('[data-focus-key]')).find(
        (el) => el.dataset.focusKey === focusKey
      );
      if (target) {
        try {
          target.focus({ preventScroll: true });
        } catch {
          target.focus();
        }
        if (
          selStart !== null &&
          selEnd !== null &&
          (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')
        ) {
          try {
            target.setSelectionRange(selStart, selEnd);
          } catch {
            // Ignore
          }
        }
      }
    }
  }

  function switchTab(nextTab, { focusTab = false } = {}) {
    if (!nextTab || nextTab === ui.activeTab) return;
    clearConfirm();
    ui.activeTab = nextTab;
    ui.hasSavedTab = true;
    saveTab(nextTab);
    renderPreservingFocus();

    if (focusTab) {
      const btn = document.getElementById(`tab-${nextTab}`);
      btn?.focus();
    }

    if (nextTab === 'workers') loadWorkers({ silent: true, checkEtag: true });
    else scheduleNextPoll();
    if (nextTab === 'usage') loadUsage({ silent: true });
  }

  async function copyText(text, fallbackSelectEl = null) {
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch {
      copied = false;
    }

    if (!copied && fallbackSelectEl && window.getSelection) {
      const range = document.createRange();
      range.selectNodeContents(fallbackSelectEl);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      try {
        copied = Boolean(document.execCommand && document.execCommand('copy'));
      } catch {
        copied = false;
      }
    }

    return copied;
  }

  async function copyModelId(modelId) {
    const idEl = Array.from(document.querySelectorAll('[data-model-id-text]')).find(
      (el) => el.getAttribute('data-model-id-text') === modelId
    );
    const copied = await copyText(modelId, idEl || null);
    showToast(copied ? t('copied') : t('copyFailed'), copied ? 'ok' : 'err');
  }

  // ---------- Event Delegation ----------
  document.addEventListener('click', (e) => {
    const menuEl = document.getElementById('hdr-menu');
    const healthBtn = e.target.closest('.hdr-health');
    if (menuEl && menuEl.open && !menuEl.contains(e.target) && !healthBtn) {
      menuEl.open = false;
      ui.menuOpen = false;
    }

    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.getAttribute('data-action');
    const id = btn.getAttribute('data-id');

    if (action === 'open-health-menu') {
      e.stopPropagation();
      const menu = document.getElementById('hdr-menu');
      if (menu) {
        const nextOpen = !menu.open;
        menu.open = nextOpen;
        ui.menuOpen = nextOpen;
      }
      return;
    }

    if (action === 'menu-lang') {
      const nextLang = btn.getAttribute('data-lang');
      if (nextLang && nextLang !== i18n().getLang()) {
        i18n().setLang(nextLang);
        document.documentElement.lang = nextLang === 'en' ? 'en' : 'zh-CN';
        renderPreservingFocus();
        renderToast();
      }
      return;
    }

    if (action === 'switch-tab') {
      switchTab(btn.getAttribute('data-tab'));
      return;
    }

    if (action === 'toast-dismiss') {
      clearToast();
      return;
    }

    if (action === 'toast-undo') {
      const undo = ui.toast?.undo;
      clearToast();
      if (undo?.modelId) {
        mutateProfile(
          {
            action: 'restoreProfileSnapshot',
            modelId: undo.modelId,
            enabled: true,
            defaultReviewer: undo.defaultReviewer || null,
            defaultWorker: undo.defaultWorker || null,
          },
          t('statusRestoredSnapshot', { name: undo.name || displayModelById(undo.modelId) }),
          { tone: 'ok' }
        );
      }
      return;
    }

    if (action === 'toast-copy-err') {
      const errText = ui.toast?.text || '';
      if (errText) {
        copyText(errText).then((ok) => {
          showToast(ok ? t('copied') : t('copyFailed'), ok ? 'ok' : 'err');
        });
      }
      return;
    }

    if (action === 'unify-default' && id) {
      mutateProfile(
        { action: 'setUnifiedDefault', modelId: id },
        t('statusSavedUnifiedDefault', { name: displayModelById(id) }),
        { tone: 'ok' }
      );
      return;
    }

    if (action === 'open-tags' && id) {
      e.stopPropagation();
      ui.expandedModelId = id;
      renderPreservingFocus();
      const input = Array.from(document.querySelectorAll('input[data-role-draft-id]')).find(
        (el) => el.getAttribute('data-role-draft-id') === id
      );
      input?.focus();
      return;
    }

    if (action === 'retry-workers') {
      loadWorkers({ silent: false, checkEtag: false });
      return;
    }

    if (action === 'retry-usage') {
      loadUsage({ silent: false });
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

    if (action === 'toggle-expand' && id) {
      e.stopPropagation();
      ui.expandedModelId = ui.expandedModelId === id ? null : id;
      renderPreservingFocus();
      return;
    }

    if (action === 'copy-id' && id) {
      e.stopPropagation();
      copyModelId(id);
      return;
    }

    if (action === 'disable-model' && id) {
      e.stopPropagation();
      const name = displayModelById(id);
      const prevDefaultReviewer = ui.data?.defaultReviewer || null;
      const prevDefaultWorker = ui.data?.defaultWorker || null;
      if (ui.expandedModelId === id) {
        ui.expandedModelId = null;
      }
      mutateProfile(
        { action: 'setEnabled', modelId: id, enabled: false },
        t('statusSavedDisabled', { name }),
        {
          tone: 'neutral',
          undo: {
            modelId: id,
            name,
            defaultReviewer: prevDefaultReviewer,
            defaultWorker: prevDefaultWorker,
          },
        }
      );
      return;
    }

    if (action === 'enable-model' && id) {
      e.stopPropagation();
      const name = displayModelById(id);
      mutateProfile(
        { action: 'setEnabled', modelId: id, enabled: true },
        t('statusSavedEnabled', { name }),
        { tone: 'ok' }
      );
      return;
    }

    if (action === 'set-thinking-btn' && id) {
      e.stopPropagation();
      const level = btn.getAttribute('data-level');
      const m = findModel(id);
      if (!level || !m) return;
      mutateProfile(
        { action: 'setThinking', modelId: id, thinking: level },
        t('statusSavedThinking', { name: displayName(m), level })
      );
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
        t('statusSavedRoles', { name: displayName(m) })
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
        t('statusSavedRoles', { name: displayName(m) })
      );
      return;
    }

    if (action === 'set-model-filter') {
      const nextFilter = btn.getAttribute('data-filter');
      if (nextFilter && nextFilter !== ui.modelFilter) {
        ui.modelFilter = nextFilter;
        ui.addModelsOpen = true;
        renderPreservingFocus();
      }
      return;
    }

    if (action === 'show-folded-all') {
      ui.showAllMirrors = true;
      ui.addModelsOpen = true;
      renderPreservingFocus();
      return;
    }

    if (action === 'toggle-provider-hidden') {
      e.preventDefault();
      e.stopPropagation();
      const providerKey = btn.getAttribute('data-provider-key');
      const hidden = btn.getAttribute('data-hidden') === '1';
      if (!providerKey) return;
      const label = providerKeyLabel(providerKey);
      ui.addModelsOpen = true;
      mutateProfile(
        { action: 'setProviderHidden', providerKey, hidden },
        hidden
          ? t('statusProviderMuted', { provider: label })
          : t('statusProviderUnmuted', { provider: label })
      );
      return;
    }

    if (action === 'select-worker' && id) {
      clearConfirm();
      if (ui.selectedJobId === id) {
        ui.selectedJobId = null;
        ui.selectedJobDetail = null;
        renderPreservingFocus();
      } else {
        ui.selectedJobId = id;
        ui.selectedJobDetail = null;
        renderPreservingFocus();
        loadWorkerDetail(id);
      }
      return;
    }

    if (action === 'detail-tab') {
      const dtab = btn.getAttribute('data-dtab');
      if (dtab && dtab !== ui.detailTab) {
        ui.detailTab = dtab;
        renderPreservingFocus();
      }
      return;
    }

    if (action === 'stop-worker' && id) {
      e.stopPropagation();
      const cKey = `stop:${id}`;
      if (ui.confirmKey !== cKey) {
        armConfirm(cKey);
        return;
      }
      runWorkerAction('/api/workers/stop', id, () => t('statusWorkerStopped', { id }));
      return;
    }

    if (action === 'close-worker' && id) {
      e.stopPropagation();
      const cKey = `close:${id}`;
      if (ui.confirmKey !== cKey) {
        armConfirm(cKey);
        return;
      }
      runWorkerAction('/api/workers/close', id, (res) =>
        t('statusWorkerClosed', { id, kb: Math.round((res.reclaimedBytes || 0) / 1024) })
      );
      return;
    }

    if (action === 'usage-days') {
      const days = Number(btn.getAttribute('data-days')) || 7;
      if (days !== ui.usageDays) {
        ui.usageDays = days;
        ui.usageError = null;
        renderPreservingFocus();
        loadUsage();
      }
      return;
    }

    if (action === 'usage-kind') {
      const kind = btn.getAttribute('data-kind') || 'all';
      if (kind !== ui.usageKind) {
        ui.usageKind = kind;
        ui.usageError = null;
        renderPreservingFocus();
        loadUsage();
      }
    }
  });

  document.addEventListener('change', (e) => {
    const el = e.target.closest('[data-action]');
    if (!el) return;
    const action = el.getAttribute('data-action');

    if (action === 'assign-default') {
      const modelId = el.value;
      if (!modelId) return;
      mutateProfile(
        { action: 'setUnifiedDefault', modelId },
        t('statusSavedUnifiedDefault', { name: displayModelById(modelId) })
      );
      return;
    }

    if (action === 'assign-reviewer') {
      const modelId = el.value;
      if (!modelId) return;
      mutateProfile(
        { action: 'setDefault', modelId },
        t('statusSavedDefault', { name: displayModelById(modelId) })
      );
      return;
    }

    if (action === 'assign-worker') {
      const modelId = el.value;
      if (!modelId) return;
      mutateProfile(
        { action: 'setDefaultWorker', modelId },
        t('statusSavedWorker', { name: displayModelById(modelId) })
      );
      return;
    }

    if (action === 'set-thinking') {
      const modelId = el.getAttribute('data-id');
      const level = el.value;
      const m = findModel(modelId);
      if (!modelId || !level || !m) return;
      mutateProfile(
        { action: 'setThinking', modelId, thinking: level },
        t('statusSavedThinking', { name: displayName(m), level })
      );
      return;
    }

    if (action === 'toggle-show-closed') {
      ui.showClosed = Boolean(el.checked);
      loadWorkers();
      return;
    }

    if (action === 'toggle-show-mirrors') {
      ui.showAllMirrors = Boolean(el.checked);
      ui.addModelsOpen = true;
      renderPreservingFocus();
    }
  });

  document.addEventListener('focusout', (e) => {
    if (e.target && e.target.tagName === 'SELECT') {
      flushDeferredRenderIfSafe();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const menuEl = document.getElementById('hdr-menu');
      if (menuEl && menuEl.open) {
        e.preventDefault();
        menuEl.open = false;
        ui.menuOpen = false;
        menuEl.querySelector('summary')?.focus();
        return;
      }
      if (ui.expandedModelId) {
        e.preventDefault();
        const prevModelId = ui.expandedModelId;
        ui.expandedModelId = null;
        renderPreservingFocus();
        const expBtn = Array.from(document.querySelectorAll('[data-focus-key]')).find(
          (el) => el.dataset.focusKey === `exp:${prevModelId}`
        );
        expBtn?.focus();
        return;
      }
      if (ui.activeTab === 'workers' && ui.selectedJobId) {
        e.preventDefault();
        const prevJobId = ui.selectedJobId;
        ui.selectedJobId = null;
        ui.selectedJobDetail = null;
        renderPreservingFocus();
        const wkBtn = Array.from(document.querySelectorAll('[data-focus-key]')).find(
          (el) => el.dataset.focusKey === `wk:${prevJobId}`
        );
        wkBtn?.focus();
      }
      return;
    }

    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const tabBtn = e.target.closest?.('.tab[role="tab"]');
      if (tabBtn) {
        e.preventDefault();
        const idx = TAB_ORDER.indexOf(ui.activeTab);
        if (idx < 0) return;
        const delta = e.key === 'ArrowRight' ? 1 : -1;
        const nextTab = TAB_ORDER[(idx + delta + TAB_ORDER.length) % TAB_ORDER.length];
        switchTab(nextTab, { focusTab: true });
        return;
      }
      const dtabBtn = e.target.closest?.('.wdrawer-tab[role="tab"]');
      if (dtabBtn) {
        e.preventDefault();
        const order = ['events', 'diff', 'info'];
        const curIdx = order.indexOf(ui.detailTab);
        if (curIdx < 0) return;
        const delta = e.key === 'ArrowRight' ? 1 : -1;
        const nextDtab = order[(curIdx + delta + order.length) % order.length];
        ui.detailTab = nextDtab;
        renderPreservingFocus();
        const nextEl = Array.from(document.querySelectorAll('[data-focus-key]')).find(
          (el) => el.dataset.focusKey === `dtab:${nextDtab}`
        );
        nextEl?.focus();
      }
    }
  });

  document.addEventListener('compositionstart', (e) => {
    if (e.target && e.target.id === 'model-search-input') {
      ui.isComposingSearch = true;
    }
  });

  document.addEventListener('compositionend', (e) => {
    if (e.target && e.target.id === 'model-search-input') {
      ui.isComposingSearch = false;
      ui.modelSearch = e.target.value || '';
      ui.addModelsOpen = true;
      if (!patchAddModelsGroupsInPlace()) {
        renderPreservingFocus();
      }
    }
  });

  document.addEventListener('input', (e) => {
    const roleEl = e.target.closest?.('input[data-role-draft-id]');
    if (roleEl) {
      const mid = roleEl.getAttribute('data-role-draft-id');
      if (mid) ui.tagDrafts[mid] = roleEl.value || '';
      return;
    }
    const el = e.target.closest('#model-search-input');
    if (!el) return;
    ui.modelSearch = el.value || '';
    ui.addModelsOpen = true;
    if (ui.isComposingSearch || e.isComposing) return;
    if (!patchAddModelsGroupsInPlace()) {
      renderPreservingFocus();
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
    delete ui.tagDrafts[id];
    mutateProfile(
      { action: 'setRoles', modelId: id, roles: nextRoles },
      t('statusSavedRoles', { name: displayName(m) })
    );
  });

  // ---------- Focus & visibility auto-sync ----------
  window.addEventListener('focus', () => {
    loadState({ force: false, silent: true });
    loadWorkers({ silent: true, checkEtag: true });
    if (ui.activeTab === 'usage') loadUsage({ silent: true });
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      loadState({ force: false, silent: true });
      loadWorkers({ silent: true, checkEtag: true });
      if (ui.activeTab === 'usage') loadUsage({ silent: true });
    } else {
      clearPollTimer();
    }
  });

  // ---------- Init ----------
  document.documentElement.lang = i18n().getLang() === 'en' ? 'en' : 'zh-CN';
  renderInternal();
  loadState({ force: false, silent: false });
  loadWorkers({ silent: true });
  if (ui.activeTab === 'usage') {
    loadUsage({ silent: true });
  }
})();
