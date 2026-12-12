import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  annotateCatalogMirrors,
  applyProfileAction,
  getCatalogSnapshot,
  getFullState,
  normalizeProviderKey,
  probeGateway,
  resolveConfigDir,
  resolveModelSelection,
  resolvePiAgentDir,
  resolveProfilesPath,
} from '../core/catalog.mjs';

function makeFixtureModels(baseUrl = 'http://127.0.0.1:3425/v1') {
  return {
    providers: {
      magpie: {
        baseUrl,
        models: [
          {
            id: 'channel-a/model-pro',
            name: 'Model Pro',
            contextWindow: 256000,
            maxTokens: 65536,
            cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
            reasoning: true,
            thinkingLevelMap: {
              low: 'low',
              medium: 'medium',
              high: 'high',
              xhigh: 'xhigh',
              max: 'max',
              off: null,
              minimal: null,
            },
          },
          {
            id: 'channel-b/model-long',
            name: 'Model Long',
            contextWindow: 512000,
            maxTokens: 128000,
            cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 0 },
            reasoning: true,
            thinkingLevelMap: {
              low: 'low',
              medium: null,
              high: 'high',
              xhigh: null,
              max: 'max',
            },
          },
          {
            id: 'free/smoke-model',
            name: 'Smoke Free',
            contextWindow: 128000,
            maxTokens: 32768,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            reasoning: true,
          },
          {
            id: 'flat-model',
            name: 'Flat Non-Reasoning',
            contextWindow: 64000,
            maxTokens: 8192,
            reasoning: false,
          },
          {
            id: 'channel-c/low-only',
            name: 'Low Only',
            contextWindow: 128000,
            reasoning: true,
            thinkingLevelMap: {
              low: 'low',
              medium: 'medium',
              high: null,
              xhigh: null,
              max: null,
            },
          },
        ],
      },
    },
  };
}

describe('core/catalog.mjs', () => {
  let rootDir;
  let agentDir;
  let configDir;
  let fakeBin;
  let savedEnv;

  beforeEach(() => {
    savedEnv = {
      HOME: process.env.HOME,
      AGY_PI_AGENT_DIR: process.env.AGY_PI_AGENT_DIR,
      AGY_PI_CONFIG_DIR: process.env.AGY_PI_CONFIG_DIR,
      AGY_RELAY_CONFIG_DIR: process.env.AGY_RELAY_CONFIG_DIR,
      AGY_PI_BIN: process.env.AGY_PI_BIN,
      AGY_OPENCODE_BIN: process.env.AGY_OPENCODE_BIN,
      AGY_ZCODE_BIN: process.env.AGY_ZCODE_BIN,
      AGY_CODEX_BIN: process.env.AGY_CODEX_BIN,
    };

    rootDir = mkdtempSync(join(tmpdir(), 'agy-pi-catalog-test-'));
    agentDir = join(rootDir, 'pi-agent');
    configDir = join(rootDir, 'config');
    mkdirSync(join(agentDir, 'install'), { recursive: true });
    mkdirSync(configDir, { recursive: true });

    fakeBin = join(rootDir, 'fake-pi');
    writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(fakeBin, 0o755);

    writeFileSync(join(agentDir, 'install', 'current-version'), '1.2.3\n');
    writeFileSync(join(agentDir, 'models.json'), JSON.stringify(makeFixtureModels(), null, 2));

    process.env.AGY_PI_AGENT_DIR = agentDir;
    delete process.env.AGY_RELAY_CONFIG_DIR;
    process.env.AGY_PI_CONFIG_DIR = configDir;
    process.env.AGY_PI_BIN = fakeBin;
    process.env.AGY_OPENCODE_BIN = 'none';
    process.env.AGY_ZCODE_BIN = 'none';
    process.env.AGY_CODEX_BIN = 'none';
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('resolves paths from env vars and falls back to homedir defaults', () => {
    assert.equal(resolvePiAgentDir(), agentDir);
    assert.equal(resolveConfigDir(), configDir);
    assert.equal(resolveProfilesPath(), join(configDir, 'profiles.json'));

    const fakeHome = join(rootDir, 'fake-home');
    mkdirSync(fakeHome, { recursive: true });
    process.env.HOME = fakeHome;
    delete process.env.AGY_PI_AGENT_DIR;
    delete process.env.AGY_PI_CONFIG_DIR;
    delete process.env.AGY_RELAY_CONFIG_DIR;

    // Fresh home defaults to ~/.config/agy-relay
    assert.equal(resolvePiAgentDir(), join(fakeHome, '.pi', 'agent'));
    assert.equal(resolveConfigDir(), join(fakeHome, '.config', 'agy-relay'));
    assert.equal(resolveProfilesPath(), join(fakeHome, '.config', 'agy-relay', 'profiles.json'));

    // Legacy-only home falls back to ~/.config/agy-pi until migrated
    mkdirSync(join(fakeHome, '.config', 'agy-pi'), { recursive: true });
    assert.equal(resolveConfigDir(), join(fakeHome, '.config', 'agy-pi'));
    assert.equal(resolveProfilesPath(), join(fakeHome, '.config', 'agy-pi', 'profiles.json'));

    // Once ~/.config/agy-relay exists, it takes precedence over legacy
    mkdirSync(join(fakeHome, '.config', 'agy-relay'), { recursive: true });
    assert.equal(resolveConfigDir(), join(fakeHome, '.config', 'agy-relay'));

    // Explicit AGY_RELAY_CONFIG_DIR beats AGY_PI_CONFIG_DIR
    process.env.AGY_PI_CONFIG_DIR = join(rootDir, 'legacy-override');
    process.env.AGY_RELAY_CONFIG_DIR = join(rootDir, 'relay-override');
    assert.equal(resolveConfigDir(), join(rootDir, 'relay-override'));
  });

  it('parses models.json, derives supportedLevels, merges profiles, and selects testModel', () => {
    writeFileSync(
      join(configDir, 'profiles.json'),
      JSON.stringify(
        {
          defaultReviewer: 'channel-a/model-pro',
          models: {
            'channel-a/model-pro': {
              enabled: true,
              thinking: 'high',
              roles: ['Code Review', '  Code Review ', 'Plan Review'],
            },
            'channel-b/model-long': {
              enabled: true,
              thinking: 'xhigh', // unsupported -> should fall back to 'high'
              roles: ['Long Context'],
            },
            'free/smoke-model': {
              enabled: true,
              thinking: 'low',
              roles: ['Smoke'],
            },
            'channel-c/low-only': {
              enabled: true,
              thinking: 'max', // unsupported, no 'high' -> should fall back to 'medium'
              roles: [],
            },
          },
        },
        null,
        2
      )
    );

    const snap = getCatalogSnapshot({ force: true });
    assert.equal(snap.pi.installed, true);
    assert.equal(snap.pi.binary, fakeBin);
    assert.equal(snap.pi.version, '1.2.3');
    assert.equal(snap.gatewayHost, '127.0.0.1');
    assert.equal(snap.gatewayPort, 3425);
    assert.equal(snap.defaultReviewer, 'channel-a/model-pro');
    assert.equal(snap.testModel, 'free/smoke-model');

    const byId = new Map(snap.models.map((m) => [m.id, m]));

    const pro = byId.get('channel-a/model-pro');
    assert.equal(pro.channel, 'channel-a');
    assert.deepEqual(pro.supportedLevels, ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(pro.effectiveThinking, 'high');
    assert.deepEqual(pro.roles, ['Code Review', 'Plan Review']);
    assert.equal(pro.isDefault, true);
    assert.equal(pro.isFree, false);

    const longM = byId.get('channel-b/model-long');
    assert.deepEqual(longM.supportedLevels, ['low', 'high', 'max']);
    assert.equal(longM.effectiveThinking, 'high');

    const smoke = byId.get('free/smoke-model');
    assert.deepEqual(smoke.supportedLevels, ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(smoke.effectiveThinking, 'low');
    assert.equal(smoke.isFree, true);
    assert.equal(smoke.isTestModel, true);

    const flat = byId.get('flat-model');
    assert.equal(flat.channel, 'magpie');
    assert.deepEqual(flat.supportedLevels, []);
    assert.equal(flat.effectiveThinking, null);
    assert.equal(flat.enabled, false);

    const lowOnly = byId.get('channel-c/low-only');
    assert.deepEqual(lowOnly.supportedLevels, ['low', 'medium']);
    assert.equal(lowOnly.effectiveThinking, 'medium');
  });

  it('follows testModel fallback priority: explicit -> free -> defaultReviewer -> first enabled -> null', () => {
    // 1) Explicit testModel takes priority over free model
    writeFileSync(
      join(configDir, 'profiles.json'),
      JSON.stringify({
        defaultReviewer: 'channel-a/model-pro',
        testModel: 'channel-b/model-long',
        models: {
          'channel-a/model-pro': { enabled: true },
          'channel-b/model-long': { enabled: true },
          'free/smoke-model': { enabled: true },
        },
      })
    );
    assert.equal(getCatalogSnapshot({ force: true }).testModel, 'channel-b/model-long');

    // 2) Without explicit testModel and without enabled free model -> falls back to defaultReviewer
    writeFileSync(
      join(configDir, 'profiles.json'),
      JSON.stringify({
        defaultReviewer: 'channel-b/model-long',
        models: {
          'channel-a/model-pro': { enabled: true },
          'channel-b/model-long': { enabled: true },
          'free/smoke-model': { enabled: false },
        },
      })
    );
    assert.equal(getCatalogSnapshot({ force: true }).testModel, 'channel-b/model-long');

    // 3) No enabled models -> null
    writeFileSync(join(configDir, 'profiles.json'), JSON.stringify({ models: {} }));
    const emptySnap = getCatalogSnapshot({ force: true });
    assert.equal(emptySnap.defaultReviewer, null);
    assert.equal(emptySnap.testModel, null);
  });

  it('uses stat-gated cache and invalidates automatically on file change', () => {
    const first = getCatalogSnapshot({ force: true });
    const second = getCatalogSnapshot();
    assert.equal(first, second, 'Unchanged files should return cached snapshot reference');

    // Mutate models.json with different size/content
    const modified = makeFixtureModels('http://127.0.0.1:4567/v1');
    writeFileSync(join(agentDir, 'models.json'), JSON.stringify(modified, null, 2));

    const third = getCatalogSnapshot();
    assert.notEqual(third, first);
    assert.equal(third.gatewayPort, 4567);
    assert.notEqual(third.etag, first.etag);
  });

  it('probes gateway via native TCP and returns full state', async () => {
    const server = net.createServer((sock) => sock.end());
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    writeFileSync(
      join(agentDir, 'models.json'),
      JSON.stringify(makeFixtureModels(`http://127.0.0.1:${port}/v1`), null, 2)
    );

    try {
      const state = await getFullState({ force: true });
      assert.equal(state.ready, true);
      assert.equal(state.gateway.host, '127.0.0.1');
      assert.equal(state.gateway.port, port);
      assert.equal(state.gateway.online, true);
      assert.equal(typeof state.gateway.latencyMs, 'number');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    const offline = await probeGateway({ host: '127.0.0.1', port, timeoutMs: 250 });
    assert.equal(offline.online, false);
    assert.ok(offline.error);
  });

  it('applies profile actions atomically with 0600 permissions and validates invariants', () => {
    // setDefault enables model & writes 0600 file
    let snap = applyProfileAction({ action: 'setDefault', modelId: 'channel-a/model-pro' });
    assert.equal(snap.defaultReviewer, 'channel-a/model-pro');
    assert.equal(snap.models.find((m) => m.id === 'channel-a/model-pro').enabled, true);

    const mode = statSync(resolveProfilesPath()).mode & 0o777;
    assert.equal(mode, 0o600);

    // setThinking validates against supportedLevels
    assert.throws(
      () =>
        applyProfileAction({
          action: 'setThinking',
          modelId: 'channel-b/model-long',
          thinking: 'xhigh',
        }),
      /Unsupported thinking level/
    );
    snap = applyProfileAction({
      action: 'setThinking',
      modelId: 'channel-b/model-long',
      thinking: 'max',
    });
    assert.equal(snap.models.find((m) => m.id === 'channel-b/model-long').effectiveThinking, 'max');

    // Enable second model, then disable default -> falls back to second model
    applyProfileAction({ action: 'setEnabled', modelId: 'channel-b/model-long', enabled: true });
    snap = applyProfileAction({
      action: 'setEnabled',
      modelId: 'channel-a/model-pro',
      enabled: false,
    });
    assert.equal(snap.defaultReviewer, 'channel-b/model-long');

    // Disable last enabled model -> defaultReviewer becomes null
    snap = applyProfileAction({
      action: 'setEnabled',
      modelId: 'channel-b/model-long',
      enabled: false,
    });
    assert.equal(snap.defaultReviewer, null);

    // setRoles trims & deduplicates
    snap = applyProfileAction({
      action: 'setRoles',
      modelId: 'channel-a/model-pro',
      roles: [' Plan ', '', 'Code', 'Plan', '  '],
    });
    assert.deepEqual(snap.models.find((m) => m.id === 'channel-a/model-pro').roles, [
      'Plan',
      'Code',
    ]);

    // setUnifiedDefault updates both defaultReviewer and defaultWorker together
    snap = applyProfileAction({
      action: 'setUnifiedDefault',
      modelId: 'channel-b/model-long',
    });
    assert.equal(snap.defaultReviewer, 'channel-b/model-long');
    assert.equal(snap.defaultWorker, 'channel-b/model-long');
    assert.equal(snap.models.find((m) => m.id === 'channel-b/model-long').enabled, true);
  });

  it('annotates cross-harness gateway mirrors, reflexive loops, and native proxies while keeping CLI resolution intact', () => {
    const models = [
      // Same local gateway (localhost vs 127.0.0.1) across pi, opencode, zcode
      {
        id: 'group/model-x',
        rawModelId: 'group/model-x',
        harness: 'pi',
        provider: 'magpie',
        baseUrl: 'http://127.0.0.1:3425/v1',
        isLocal: true,
        authReady: true,
      },
      {
        id: 'oc:magpie/group/model-x',
        rawModelId: 'group/model-x',
        harness: 'opencode',
        provider: 'magpie',
        baseUrl: 'http://localhost:3425/v1',
        isLocal: true,
        authReady: true,
      },
      {
        id: 'zc:magpie/group/model-x',
        rawModelId: 'group/model-x',
        harness: 'zcode',
        provider: 'magpie',
        baseUrl: 'http://127.0.0.1:3425',
        isLocal: true,
        authReady: true,
      },
      // Shared opencode.ai origin: opencode public free > opencode-go > pi/opencode-go > zcode
      {
        id: 'oc:opencode/free-alpha',
        rawModelId: 'free-alpha',
        harness: 'opencode',
        provider: 'opencode',
        baseUrl: 'https://opencode.ai/inference/openai/v1',
        isLocal: false,
        isFree: true,
        authReady: true,
      },
      {
        id: 'oc:opencode-go/free-alpha',
        rawModelId: 'free-alpha',
        harness: 'opencode',
        provider: 'opencode-go',
        baseUrl: 'https://opencode.ai/inference/go/openai/v1',
        isLocal: false,
        isFree: true,
        authReady: true,
      },
      {
        id: 'opencode-go/free-alpha',
        rawModelId: 'free-alpha',
        harness: 'pi',
        provider: 'opencode-go',
        baseUrl: 'https://opencode.ai/inference/go/openai/v1',
        isLocal: false,
        isFree: true,
        authReady: true,
      },
      {
        id: 'zc:opencode-go-responses/free-alpha',
        rawModelId: 'free-alpha',
        harness: 'zcode',
        provider: 'opencode-go-responses',
        baseUrl: 'https://opencode.ai/zen/go/v1',
        isLocal: false,
        isFree: true,
        authReady: true,
      },
      // Shared BigModel origin: ready ZCode account:* beats unready team plan AND pi/zai-coding-cn
      {
        id: 'zc:account:bigmodel-team-coding-plan/Model-Z',
        rawModelId: 'Model-Z',
        harness: 'zcode',
        provider: 'account:bigmodel-team-coding-plan',
        baseUrl: 'https://open.bigmodel.cn/api/anthropic',
        isLocal: false,
        authReady: false,
      },
      {
        id: 'zc:account:bigmodel-individual-coding-plan/Model-Z',
        rawModelId: 'Model-Z',
        harness: 'zcode',
        provider: 'account:bigmodel-individual-coding-plan',
        baseUrl: 'https://open.bigmodel.cn/api/anthropic',
        isLocal: false,
        authReady: true,
      },
      {
        id: 'zai-coding-cn/model-z',
        rawModelId: 'model-z',
        harness: 'pi',
        provider: 'zai-coding-cn',
        baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
        isLocal: false,
        authReady: true,
      },
      // Local gateway reflexive loop (zcode -> magpie -> zcode/Model-Z) and pi proxy (pi -> magpie -> zcode/Model-Z)
      {
        id: 'zcode/Model-Z',
        rawModelId: 'zcode/Model-Z',
        harness: 'pi',
        provider: 'magpie',
        baseUrl: 'http://127.0.0.1:3425',
        isLocal: true,
        authReady: true,
      },
      {
        id: 'zc:magpie/zcode/Model-Z',
        rawModelId: 'zcode/Model-Z',
        harness: 'zcode',
        provider: 'magpie',
        baseUrl: 'http://127.0.0.1:3425',
        isLocal: true,
        authReady: true,
      },
      // Shared Google origin: OAuth free beats stored API key
      {
        id: 'google-ai-ultra/model-g',
        rawModelId: 'model-g',
        harness: 'pi',
        provider: 'google-ai-ultra',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        isLocal: false,
        isFree: true,
        authType: 'oauth',
        authReady: true,
      },
      {
        id: 'oc:google/model-g',
        rawModelId: 'model-g',
        harness: 'opencode',
        provider: 'google',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        isLocal: false,
        isFree: false,
        authType: 'stored',
        authReady: true,
      },
    ];

    annotateCatalogMirrors(models);
    const byId = new Map(models.map((m) => [m.id, m]));

    // Local gateway: pi wins
    assert.equal(byId.get('group/model-x').isMirror, false);
    assert.equal(byId.get('oc:magpie/group/model-x').isMirror, true);
    assert.equal(byId.get('oc:magpie/group/model-x').mirrorReason, 'same_origin');
    assert.equal(byId.get('oc:magpie/group/model-x').canonicalId, 'group/model-x');
    assert.equal(byId.get('zc:magpie/group/model-x').isMirror, true);
    assert.equal(byId.get('zc:magpie/group/model-x').canonicalId, 'group/model-x');

    // opencode.ai: opencode public free wins
    assert.equal(byId.get('oc:opencode/free-alpha').isMirror, false);
    assert.equal(byId.get('oc:opencode-go/free-alpha').isMirror, true);
    assert.equal(byId.get('opencode-go/free-alpha').isMirror, true);
    assert.equal(byId.get('zc:opencode-go-responses/free-alpha').isMirror, true);

    // BigModel: ready ZCode account wins over unready team plan AND pi/zai-coding-cn
    const zcWinner = 'zc:account:bigmodel-individual-coding-plan/Model-Z';
    assert.equal(byId.get(zcWinner).isMirror, false);
    assert.equal(byId.get('zc:account:bigmodel-team-coding-plan/Model-Z').isMirror, true);
    assert.equal(byId.get('zc:account:bigmodel-team-coding-plan/Model-Z').canonicalId, zcWinner);
    assert.equal(byId.get('zai-coding-cn/model-z').isMirror, true);
    assert.equal(byId.get('zai-coding-cn/model-z').canonicalId, zcWinner);

    // Local gateway reflexive loop and native proxy
    assert.equal(byId.get('zc:magpie/zcode/Model-Z').isMirror, true);
    assert.equal(byId.get('zc:magpie/zcode/Model-Z').mirrorReason, 'reflexive_proxy');
    assert.equal(byId.get('zc:magpie/zcode/Model-Z').canonicalId, zcWinner);
    assert.equal(byId.get('zcode/Model-Z').isMirror, true);
    assert.equal(byId.get('zcode/Model-Z').mirrorReason, 'proxied_native');
    assert.equal(byId.get('zcode/Model-Z').canonicalId, zcWinner);

    // Google: OAuth free wins over stored API key
    assert.equal(byId.get('google-ai-ultra/model-g').isMirror, false);
    assert.equal(byId.get('oc:google/model-g').isMirror, true);
    assert.equal(byId.get('oc:google/model-g').canonicalId, 'google-ai-ultra/model-g');

    // Explicit CLI resolution still resolves mirrored models without blocking
    const resolvedMirror = resolveModelSelection(
      { models, baseUrl: 'http://127.0.0.1:3425/v1' },
      { modelId: 'zc:magpie/group/model-x' }
    );
    assert.equal(resolvedMirror.id, 'zc:magpie/group/model-x');
    assert.equal(resolvedMirror.harness, 'zcode');
  });

  it('persists hiddenProviders via setProviderHidden and normalizes provider keys', () => {
    assert.equal(normalizeProviderKey('opencode/google'), 'opencode::google');
    assert.equal(normalizeProviderKey('codex/openai'), 'codex::openai');
    assert.equal(
      normalizeProviderKey('zcode/account:bigmodel-team-coding-plan'),
      'zcode::account:bigmodel-team-coding-plan'
    );
    assert.equal(normalizeProviderKey('invalid/foo'), null);

    let snap = applyProfileAction({
      action: 'setProviderHidden',
      providerKey: 'pi/magpie',
      hidden: true,
    });
    assert.deepEqual(snap.hiddenProviders, ['pi::magpie']);
    assert.equal(snap.models.every((m) => m.providerKey === 'pi::magpie' && m.providerHidden), true);

    // Preserves hiddenProviders across unrelated model actions
    snap = applyProfileAction({ action: 'setDefault', modelId: 'channel-a/model-pro' });
    assert.deepEqual(snap.hiddenProviders, ['pi::magpie']);
    assert.equal(snap.defaultReviewer, 'channel-a/model-pro');

    // Unmute removes provider cleanly
    snap = applyProfileAction({
      action: 'setProviderHidden',
      providerKey: 'pi::magpie',
      hidden: false,
    });
    assert.deepEqual(snap.hiddenProviders, []);
    assert.equal(snap.models.every((m) => !m.providerHidden), true);

    assert.throws(
      () => applyProfileAction({ action: 'setProviderHidden', providerKey: 'bad', hidden: true }),
      /Invalid providerKey/
    );
  });

  it('atomically restores enabled flag and previous defaults via restoreProfileSnapshot', () => {
    applyProfileAction({ action: 'setEnabled', modelId: 'channel-a/model-pro', enabled: true });
    applyProfileAction({ action: 'setEnabled', modelId: 'channel-b/model-long', enabled: true });
    applyProfileAction({ action: 'setUnifiedDefault', modelId: 'channel-a/model-pro' });

    // Disabling default model A reassigns defaults to B
    let snap = applyProfileAction({ action: 'setEnabled', modelId: 'channel-a/model-pro', enabled: false });
    assert.equal(snap.defaultReviewer, 'channel-b/model-long');
    assert.equal(snap.defaultWorker, 'channel-b/model-long');

    // Undo via restoreProfileSnapshot restores A AND both default pointers
    snap = applyProfileAction({
      action: 'restoreProfileSnapshot',
      modelId: 'channel-a/model-pro',
      enabled: true,
      defaultReviewer: 'channel-a/model-pro',
      defaultWorker: 'channel-a/model-pro',
    });
    assert.equal(snap.models.find((m) => m.id === 'channel-a/model-pro')?.enabled, true);
    assert.equal(snap.defaultReviewer, 'channel-a/model-pro');
    assert.equal(snap.defaultWorker, 'channel-a/model-pro');
  });
});
