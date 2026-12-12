import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const PANEL_DIR = join(ROOT, 'sidecars', 'panel');

function loadI18nSandbox(initialLang = null) {
  const src = readFileSync(join(PANEL_DIR, 'i18n.js'), 'utf8');
  // Expose closure-scoped DICT inside the sandbox for parity assertions
  const instrumented = src.replace(
    /window\.AgyPiI18n\s*=\s*api;/,
    'window.AgyPiI18n = api; window.__TEST_DICT__ = DICT;'
  );
  const store = new Map();
  if (initialLang) store.set('agyRelay.lang', initialLang);

  const sandbox = {
    window: {},
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(instrumented, sandbox, { filename: 'sidecars/panel/i18n.js' });
  return {
    api: sandbox.window.AgyRelayI18n,
    legacyApi: sandbox.window.AgyPiI18n,
    DICT: sandbox.window.__TEST_DICT__,
    store,
  };
}

describe('sidecars/panel v0.5 UI contracts', () => {
  it('passes node --check syntax validation for app.js and i18n.js', () => {
    const appPath = join(PANEL_DIR, 'app.js');
    const i18nPath = join(PANEL_DIR, 'i18n.js');
    assert.doesNotThrow(() => {
      execFileSync(process.execPath, ['--check', appPath], { stdio: 'pipe' });
      execFileSync(process.execPath, ['--check', i18nPath], { stdio: 'pipe' });
    });
  });

  it('has 100% identical key sets between DICT.zh and DICT.en and covers every key used in app.js', () => {
    const { api, legacyApi, DICT } = loadI18nSandbox();
    assert.ok(api && legacyApi, 'AgyRelayI18n and AgyPiI18n globals should be defined');
    assert.ok(DICT?.zh && DICT?.en, 'DICT.zh and DICT.en should exist');

    const zhKeys = Object.keys(DICT.zh).sort();
    const enKeys = Object.keys(DICT.en).sort();
    assert.deepEqual(zhKeys, enKeys, 'DICT.zh and DICT.en must have identical key sets');
    assert.ok(zhKeys.length >= 100, `Expected full dictionary, got ${zhKeys.length} keys`);

    for (const k of zhKeys) {
      assert.equal(typeof DICT.zh[k], 'string', `DICT.zh.${k} must be a string`);
      assert.equal(typeof DICT.en[k], 'string', `DICT.en.${k} must be a string`);
      assert.ok(DICT.zh[k].length > 0, `DICT.zh.${k} must not be empty`);
      assert.ok(DICT.en[k].length > 0, `DICT.en.${k} must not be empty`);
    }

    // Verify language switching and placeholder interpolation
    api.setLang('zh');
    assert.equal(api.getLang(), 'zh');
    assert.match(api.t('addModels', { count: 19 }), /19/);
    api.setLang('en');
    assert.equal(api.getLang(), 'en');
    assert.match(api.t('addModels', { count: 19 }), /19/);
    assert.equal(api.t('testAllProgress', { done: 2, total: 5 }), 'Testing 2/5');

    // Verify every static t('key') call in app.js exists in DICT.zh and DICT.en
    const appSrc = readFileSync(join(PANEL_DIR, 'app.js'), 'utf8');
    const usedKeys = new Set();
    for (const m of appSrc.matchAll(/\bt\(\s*'([a-zA-Z0-9_]+)'/g)) {
      usedKeys.add(m[1]);
    }
    assert.ok(usedKeys.size > 40, 'Expected app.js to reference i18n keys');
    const missing = [...usedKeys].filter((k) => !(k in DICT.zh) || !(k in DICT.en));
    assert.deepEqual(missing, [], `app.js references missing i18n keys: ${missing.join(', ')}`);
  });

  it('styles.css uses unified v0.5 tokens with zero --pi-* leaks, balanced braces, and container queries', () => {
    const css = readFileSync(join(PANEL_DIR, 'styles.css'), 'utf8');
    assert.equal(css.includes('--pi-ok'), false, 'styles.css must not contain --pi-ok');
    assert.equal(css.includes('--pi-err'), false, 'styles.css must not contain --pi-err');
    assert.equal(/--pi-[a-z0-9-]+/i.test(css), false, 'styles.css must not contain legacy --pi-* tokens');

    // Balanced braces check
    let depth = 0;
    for (const ch of css) {
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      assert.ok(depth >= 0, 'styles.css has unmatched closing brace');
    }
    assert.equal(depth, 0, 'styles.css has unclosed brace');

    // Container query rules and overflow-clip safeguards
    assert.match(css, /container\s*:\s*panel\s*\/\s*inline-size/, 'Expected #app panel container');
    assert.match(css, /@container\s+panel\s*\(\s*max-width\s*:\s*399px\s*\)/);
    assert.match(css, /@container\s+panel\s*\(\s*max-width\s*:\s*419px\s*\)/);
    assert.match(css, /@container\s+panel\s*\(\s*min-width\s*:\s*420px\s*\)/);
    assert.match(css, /@container\s+panel\s*\(\s*min-width\s*:\s*480px\s*\)/);
    assert.match(css, /@container\s+panel\s*\(\s*min-width\s*:\s*560px\s*\)/);
    assert.match(css, /overflow\s*:\s*clip/, 'Cards must use overflow: clip');
  });

  it('index.html includes #app and sibling #toast host with expected scripts', () => {
    const html = readFileSync(join(PANEL_DIR, 'index.html'), 'utf8');
    assert.match(html, /<div\s+id="app"[^>]*class="roster-container"/);
    assert.match(html, /<div\s+id="toast"[^>]*class="toast-host"/);
    assert.match(html, /<script\s+src="\/i18n\.js"><\/script>/);
    assert.match(html, /<script\s+src="\/app\.js"><\/script>/);
  });

  it('assets/logo.svg is a valid linear Node -> Node Relay SVG without the legacy pi glyph', () => {
    const svg = readFileSync(join(ROOT, 'assets', 'logo.svg'), 'utf8');
    assert.match(svg, /^<svg\b[^>]*viewBox="0 0 128 128"/);
    assert.match(svg, /<\/svg>\s*$/);
    // Two relay nodes + linear relay bridge + directional chevron
    const circles = svg.match(/<circle\b/g) || [];
    assert.equal(circles.length, 2, 'Relay logo should have 2 node circles');
    assert.match(svg, /M44 64H84/, 'Relay logo should have linear bridge path');
    assert.match(svg, /M58 49L73 64L58 79/, 'Relay logo should have crisp relay chevron');
    // Ensure old pi glyph / amber dot / viewfinder corners are gone
    assert.equal(svg.includes('#F59E0B'), false, 'Legacy amber dot should be removed');
    assert.equal(svg.includes('M22 38V22H38'), false, 'Legacy viewfinder path should be removed');
  });

  it('humanizeChannel formats public vendor names, coding plans, and tech acronyms cleanly', () => {
    const appSrc = readFileSync(join(PANEL_DIR, 'app.js'), 'utf8');
    const fnMatch = appSrc.match(
      /const HARNESS_LABEL = [\s\S]*?function displayName\(m\) \{[\s\S]*?\n  \}/
    );
    assert.ok(fnMatch, 'Could not locate channel/naming helper block in app.js');

    const { api } = loadI18nSandbox('zh');
    const sandbox = { t: (k, v) => api.t(k, v) };
    vm.createContext(sandbox);
    vm.runInContext(
      `${fnMatch[0]}\nthis.helpers = { humanizeChannel, providerLabel, shortId, displayName };`,
      sandbox
    );
    const { humanizeChannel, providerLabel, shortId, displayName } = sandbox.helpers;

    assert.equal(humanizeChannel('google-ai-ultra'), 'Google AI Ultra');
    assert.equal(humanizeChannel('cli-proxy-api'), 'CLI Proxy API');
    assert.equal(humanizeChannel('account:bigmodel-individual-coding-plan'), 'BigModel 套餐');
    assert.equal(humanizeChannel('khala'), 'Khala');

    api.setLang('en');
    assert.equal(humanizeChannel('account:bigmodel-individual-coding-plan'), 'BigModel Plan');
    assert.equal(
      providerLabel({ harness: 'zcode', channel: 'account:bigmodel-individual-coding-plan' }),
      'ZCode · BigModel Plan'
    );
    assert.equal(shortId('zc:account:bigmodel-individual-coding-plan/GLM-5.4'), 'GLM-5.4');
    assert.equal(displayName({ id: 'khala/gpt-6.2-astra', name: 'GPT-6.2 Astra' }), 'GPT-6.2 Astra');
  });

  it('app.js preserves all backend endpoints and v0.5 hygiene guards without hardcoded personal paths', () => {
    const appSrc = readFileSync(join(PANEL_DIR, 'app.js'), 'utf8');
    assert.equal(appSrc.includes('/Users/'), false, 'app.js must not hardcode personal home paths');

    const endpoints = [
      '/api/state',
      '/api/profile',
      '/api/test-connection',
      '/api/workers',
      '/api/workers/detail',
      '/api/workers/stop',
      '/api/workers/close',
      '/api/usage',
    ];
    for (const ep of endpoints) {
      assert.ok(appSrc.includes(ep), `app.js must preserve endpoint ${ep}`);
    }

    assert.ok(appSrc.includes('humanizeChannel'), 'app.js should define humanizeChannel');
    assert.ok(appSrc.includes('providerLabel'), 'app.js should define providerLabel');
    assert.ok(appSrc.includes('displayName'), 'app.js should define displayName');
    assert.ok(appSrc.includes('agyRelay.tab'), 'app.js should persist active tab in agyRelay.tab');
    assert.ok(appSrc.includes('renderPreservingFocus'), 'app.js should use renderPreservingFocus');
    assert.ok(appSrc.includes('updateWorkerChrome'), 'app.js should patch worker chrome off-tab');
    assert.ok(appSrc.includes('isSelectFocused'), 'app.js should defer background renders while select is focused');
    assert.ok(appSrc.includes('formatRelativeTime'), 'app.js should define formatRelativeTime for worker cards');
    assert.ok(appSrc.includes("t('orphanedHint')"), 'app.js should surface orphanedHint alert for orphaned workers');
    assert.ok(appSrc.includes('assign-default'), 'app.js should render single unified default model select');
    assert.ok(appSrc.includes('setUnifiedDefault'), 'app.js should dispatch setUnifiedDefault profile action');
    assert.ok(appSrc.includes('usage-kind'), 'app.js should render 4-kind usage filter pills');
    assert.ok(appSrc.includes('formatRouteSubtitle'), 'app.js should format route subtitles for multi-channel disambiguation');
    assert.ok(appSrc.includes('formatBillingCost'), 'app.js should distinguish metered, plan, free, and unknown costs');
  });

  it('formatRouteSubtitle and formatBillingCost disambiguate same-name routes and billing modes cleanly', () => {
    const appSrc = readFileSync(join(PANEL_DIR, 'app.js'), 'utf8');
    const channelBlock = appSrc.match(
      /const HARNESS_LABEL = [\s\S]*?function displayName\(m\) \{[\s\S]*?\n  \}/
    );
    const billingBlock = appSrc.match(
      /function formatUsd\(val\) \{[\s\S]*?function formatTaskKindLabel\(item\) \{[\s\S]*?\n  \}/
    );
    assert.ok(channelBlock && billingBlock, 'Could not locate routing/billing helpers in app.js');

    const { api } = loadI18nSandbox('zh');
    const sandbox = { t: (k, v) => api.t(k, v) };
    vm.createContext(sandbox);
    vm.runInContext(
      `${channelBlock[0]}\n${billingBlock[0]}\nthis.helpers = { formatRouteSubtitle, formatBillingCost, formatTaskKindLabel };`,
      sandbox
    );
    const { formatRouteSubtitle, formatBillingCost, formatTaskKindLabel } = sandbox.helpers;

    assert.equal(
      formatRouteSubtitle({ harness: 'pi', provider: 'magpie', channel: 'zcode' }),
      'Pi · Magpie / ZCode'
    );
    assert.equal(
      formatRouteSubtitle({ harness: 'zcode', provider: 'account:bigmodel-individual-coding-plan' }),
      'ZCode · BigModel 套餐'
    );
    assert.equal(formatBillingCost({ billingType: 'subscription', costUsd: null }), '套餐');
    assert.equal(formatBillingCost({ billingType: 'free', costUsd: 0 }), '免费');
    assert.equal(formatBillingCost({ billingType: 'unknown', costUsd: null }), '未上报');
    assert.equal(formatBillingCost({ billingType: 'metered', costUsd: 31.21 }), '$31.21');
    assert.equal(formatBillingCost({ billingType: 'metered', costUsd: 0.00003 }), '<$0.0001');
    assert.equal(formatTaskKindLabel({ taskKind: 'review' }), '审查');
    assert.equal(formatTaskKindLabel({ taskKind: 'execute' }), '执行');
    assert.equal(formatTaskKindLabel({ taskKind: 'bench', benchKind: 'edit' }), '评测·编辑');

    api.setLang('en');
    assert.equal(formatBillingCost({ billingType: 'subscription', costUsd: null }), 'Plan');
    assert.equal(formatBillingCost({ billingType: 'free', costUsd: 0 }), 'Free');
    assert.equal(formatBillingCost({ billingType: 'unknown', costUsd: null }), 'Unreported');
    assert.equal(formatTaskKindLabel({ taskKind: 'execute' }), 'Execute');
  });

  it('formats duration, zero tokens, worker titles, and mutually exclusive displayStatus cleanly', () => {
    const appSrc = readFileSync(join(PANEL_DIR, 'app.js'), 'utf8');
    const tokMatch = appSrc.match(/function formatTokenCount\(tokens\) \{[\s\S]*?\n  \}/);
    const durMatch = appSrc.match(/function formatDuration\(ms\) \{[\s\S]*?\n  \}/);
    const titleMatch = appSrc.match(/function normalizeWorkerTitle\(raw\) \{[\s\S]*?\n  \}/);
    const statusMatch = appSrc.match(/function resolveDisplayStatus\(job\) \{[\s\S]*?\n  \}/);
    assert.ok(tokMatch && durMatch && titleMatch && statusMatch, 'Could not locate v0.8 helpers in app.js');

    const sandbox = {};
    vm.createContext(sandbox);
    vm.runInContext(
      `${tokMatch[0]}\n${durMatch[0]}\n${titleMatch[0]}\n${statusMatch[0]}\nthis.h = { formatTokenCount, formatDuration, normalizeWorkerTitle, resolveDisplayStatus };`,
      sandbox
    );
    const { formatTokenCount, formatDuration, normalizeWorkerTitle, resolveDisplayStatus } = sandbox.h;

    // Zero output tokens renders as "0", never "—"
    assert.equal(formatTokenCount(0), '0');
    assert.equal(formatTokenCount(6), '6');
    assert.equal(formatTokenCount(19400), '19K');
    assert.equal(formatTokenCount(null), '—');

    // Duration never formats as "1m60s"
    assert.equal(formatDuration(119600), '2m');
    assert.equal(formatDuration(61400), '1m1s');
    assert.equal(formatDuration(6200), '6.2s');

    // Markdown worker title cleaning strips # and backticks while preserving version numbers
    assert.equal(
      normalizeWorkerTitle('# 联合架构设计对抗评审：策略研究管线系统化 + `v3.5.1` 复核\n详细说明'),
      '联合架构设计对抗评审：策略研究管线系统化 + v3.5.1 复核'
    );

    // Mutually exclusive displayStatus: oneshot idle -> completed, resumable with live session -> idle
    assert.equal(
      resolveDisplayStatus({ effectiveStatus: 'idle', sessionMode: 'oneshot', sessionExists: false }),
      'completed'
    );
    assert.equal(
      resolveDisplayStatus({ effectiveStatus: 'idle', sessionMode: 'resumable', sessionExists: true }),
      'idle'
    );
    assert.equal(
      resolveDisplayStatus({ effectiveStatus: 'orphaned', sessionMode: 'resumable', sessionExists: true }),
      'orphaned'
    );
  });

  it('formatRelativeTime renders localized relative ages cleanly', () => {
    const appSrc = readFileSync(join(PANEL_DIR, 'app.js'), 'utf8');
    const fnMatch = appSrc.match(/function formatRelativeTime\(iso\) \{[\s\S]*?\n  \}/);
    assert.ok(fnMatch, 'Could not locate formatRelativeTime in app.js');

    const { api } = loadI18nSandbox('zh');
    const sandbox = { t: (k, v) => api.t(k, v), Date };
    vm.createContext(sandbox);
    vm.runInContext(`${fnMatch[0]}\nthis.formatRelativeTime = formatRelativeTime;`, sandbox);

    const now = Date.now();
    assert.equal(sandbox.formatRelativeTime(new Date(now - 10_000).toISOString()), '刚刚');
    assert.equal(sandbox.formatRelativeTime(new Date(now - 5 * 60_000).toISOString()), '5 分钟前');
    assert.equal(sandbox.formatRelativeTime(new Date(now - 14 * 3600_000).toISOString()), '14 小时前');
    assert.equal(sandbox.formatRelativeTime(new Date(now - 2 * 86400_000).toISOString()), '2 天前');

    api.setLang('en');
    assert.equal(sandbox.formatRelativeTime(new Date(now - 10_000).toISOString()), 'just now');
    assert.equal(sandbox.formatRelativeTime(new Date(now - 5 * 60_000).toISOString()), '5m ago');
    assert.equal(sandbox.formatRelativeTime(new Date(now - 14 * 3600_000).toISOString()), '14h ago');
    assert.equal(sandbox.formatRelativeTime(new Date(now - 2 * 86400_000).toISOString()), '2d ago');
  });
});
