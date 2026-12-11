import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { getCatalogSnapshot, getFullState, resolveModelSelection } from '../core/catalog.mjs';
import {
  buildZCodeDisallowedTools,
  parseZCodeEvent,
  parseZCodeModelId,
  prepareZCodeRuntime,
  runZCodeLogin,
} from '../core/harnesses/zcode.mjs';
import { closeJob, readJobDetail, resolveJobDir } from '../core/jobs.mjs';
import { buildSeatbeltProfile, runPiTask } from '../core/runner.mjs';
import { runWorkerTask } from '../core/worker.mjs';

const tempDirs = [];
const savedEnv = {
  AGY_PI_AGENT_DIR: process.env.AGY_PI_AGENT_DIR,
  AGY_PI_CONFIG_DIR: process.env.AGY_PI_CONFIG_DIR,
  AGY_PI_BIN: process.env.AGY_PI_BIN,
  AGY_OPENCODE_BIN: process.env.AGY_OPENCODE_BIN,
  AGY_ZCODE_BIN: process.env.AGY_ZCODE_BIN,
  AGY_ZCODE_DIR: process.env.AGY_ZCODE_DIR,
  AGY_ZCODE_BUILTIN_FILE: process.env.AGY_ZCODE_BUILTIN_FILE,
};

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMockZCodeCli(binDir) {
  const binPath = join(binDir, 'mock-zcode');
  writeFileSync(
    binPath,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);

if (args.includes('--version')) {
  process.stdout.write('0.18.4\\n');
  process.exit(0);
}

function flagVal(name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

const prompt = flagVal('-p') || '';
const resumeSid = flagVal('--resume');
const cwd = flagVal('--cwd') || process.cwd();
const mode = flagVal('--mode') || 'plan';
const disallowed = flagVal('--disallowed-tools') || '';
const personalCfgPath = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
const personalCfg = personalCfgPath ? JSON.parse(fs.readFileSync(personalCfgPath, 'utf8')) : {};
const sel = personalCfg?.config?.defaultModelSelection || {};
const providerId = sel.providerId || 'unknown';
const modelId = sel.modelId || 'unknown';

const cliCfgPath = path.join(process.env.HOME || '', '.zcode', 'cli', 'config.json');
const cliCfg = fs.existsSync(cliCfgPath) ? JSON.parse(fs.readFileSync(cliCfgPath, 'utf8')) : {};
const dbPath = cliCfg?.storage?.sessionDbPath;

const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const sid = resumeSid || 'sess_zc_mock_001';

// Simulate silent model fallback guard test
if (prompt.includes('FORCE_SILENT_FALLBACK')) {
  emit({
    eventType: 'session.updated',
    sessionId: sid,
    payload: { providerId: 'wrong-provider', modelId: 'wrong-model', iteration: 0 },
  });
  setTimeout(() => process.exit(0), 200);
  return;
}

// Simulate multi-iteration maxTurns test
if (prompt.includes('MULTI_ITER_LOOP')) {
  let iter = 0;
  const step = () => {
    emit({
      eventType: 'session.updated',
      sessionId: sid,
      payload: { providerId, modelId, iteration: iter },
    });
    emit({ eventType: 'model.streaming', sessionId: sid, payload: { delta: 'step ' + iter } });
    iter += 1;
    if (iter < 5) {
      setTimeout(step, 50);
    } else {
      emit({
        type: 'result',
        sessionId: sid,
        response: 'finished-all',
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, modelRequestCount: iter },
        projection: { status: 'idle', turnCount: 1, contextUsed: 120, contextWindow: 1000000 },
      });
    }
  };
  step();
  return;
}

// Record pruned config + env inspection snapshot next to mock binary (survives env scrubbing)
const inspectFile = path.join(__dirname, 'last-inspect.json');
fs.writeFileSync(
  inspectFile,
  JSON.stringify({
    providerId,
    modelId,
    reasoningLevel: sel.options?.reasoningLevel || null,
    keptProviders: (personalCfg?.config?.providerConfigRules?.providerRules || []).map((r) => r.providerId),
    providerOrder: personalCfg?.config?.providerOrder || [],
    hasCredEnv: Boolean(process.env.ZCODE_CREDENTIALS_FILE),
    mode,
    disallowed,
    mcpServers: Object.keys(cliCfg?.mcp?.servers || {}),
    hooksEnabled: cliCfg?.hooks?.enabled,
    pluginsEnabled: cliCfg?.plugins?.enabled,
    hasPwdEnv: Object.prototype.hasOwnProperty.call(process.env, 'PWD'),
  }),
  'utf8'
);

// Persist fake SQLite session file for resume verification
if (dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  let store = {};
  if (fs.existsSync(dbPath)) {
    try { store = JSON.parse(fs.readFileSync(dbPath, 'utf8')); } catch {}
  }
  if (!store[sid]) store[sid] = [];
  store[sid].push(prompt);
  fs.writeFileSync(dbPath, JSON.stringify(store), 'utf8');
}

if (prompt.includes('EDIT_TARGET_FILE')) {
  fs.writeFileSync(path.join(cwd, 'target.txt'), 'zcode-edited\\n', 'utf8');
}

emit({ eventType: 'turn.started', sessionId: sid, payload: {} });
emit({
  eventType: 'session.updated',
  sessionId: sid,
  payload: { providerId, modelId, iteration: 0, toolCount: 5 },
});
emit({ eventType: 'model.streaming', sessionId: sid, payload: { delta: 'thinking' } });

let responseText = 'PONG';
if (prompt.includes('RECALL_TOKEN') && dbPath && fs.existsSync(dbPath)) {
  const store = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
  const prev = (store[sid] || []).join(' ');
  const m = prev.match(/TOKEN-[A-Z0-9]+/);
  responseText = m ? m[0] : 'NOT_FOUND';
} else if (prompt.includes('EDIT_TARGET_FILE')) {
  responseText = 'DONE';
}

emit({ eventType: 'turn.completed', sessionId: sid, payload: {} });
emit({
  type: 'result',
  sessionId: sid,
  response: responseText,
  usage: {
    inputTokens: 320,
    outputTokens: 18,
    cacheReadTokens: resumeSid ? 256 : 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    modelRequestCount: 1,
  },
  projection: {
    status: 'idle',
    turnCount: 1,
    totalTokenCount: 338,
    contextUsed: 338,
    contextWindow: 1000000,
  },
});
`,
    'utf8'
  );
  chmodSync(binPath, 0o755);
  return binPath;
}

function setupHermeticZCodeEnv({ includeCliIdentity = false } = {}) {
  const root = makeTempDir('agy-zcode-test-');
  const piAgentDir = join(root, 'pi-agent');
  const cfgDir = join(root, 'cfg');
  const zcDir = join(root, 'zcode-data');
  const binDir = join(root, 'bin');
  mkdirSync(piAgentDir, { recursive: true });
  mkdirSync(cfgDir, { recursive: true });
  mkdirSync(join(zcDir, 'v2'), { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const mockZc = makeMockZCodeCli(binDir);
  const builtinPath = join(root, 'zcode-builtin.json');
  writeFileSync(
    builtinPath,
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: 'account:bigmodel-individual-coding-plan',
              config: { api: { baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4' } },
            },
          ],
          templateRules: [],
        },
        modelConfigRules: {
          modelRules: [],
          templateModelRules: [],
          builtinProviderModelRules: [
            {
              providerId: 'account:bigmodel-individual-coding-plan',
              modelId: 'GLM-5.4',
              config: {
                enabled: true,
                properties: { contextWindow: 1000000 },
                optionSpecs: { reasoningLevel: { values: ['disabled', 'low', 'high', 'max'] } },
              },
            },
          ],
        },
      },
    }),
    'utf8'
  );

  writeFileSync(
    join(zcDir, 'v2', 'provider_config.json'),
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerOrder: ['synth-local', 'other-unused'],
        providerConfigRules: {
          providerRules: [
            {
              providerId: 'synth-local',
              enabled: true,
              config: {
                access: { type: 'api-key', apiKey: 'synth_local_key' },
                api: { type: 'openai-chat-completions', baseUrl: 'http://127.0.0.1:4123/v1' },
                modelOrder: ['group/model-fast'],
                personalModelIds: ['group/model-fast'],
              },
            },
            {
              providerId: 'other-unused',
              enabled: true,
              config: {
                access: { type: 'api-key', apiKey: 'other_secret_must_be_pruned' },
                api: { type: 'openai-chat-completions', baseUrl: 'https://other.example/v1' },
                modelOrder: ['other-model'],
                personalModelIds: ['other-model'],
              },
            },
          ],
        },
        modelConfigRules: {
          providerModelRules: [
            {
              providerId: 'synth-local',
              modelId: 'group/model-fast',
              config: {
                enabled: true,
                properties: { contextWindow: 256000 },
                optionSpecs: { reasoningLevel: { values: ['disabled', 'low', 'high'] } },
              },
            },
          ],
          manualProviderModelRules: [],
        },
      },
    }),
    'utf8'
  );

  writeFileSync(
    join(zcDir, 'v2', 'setting.json'),
    JSON.stringify({
      providerFamilyDomain: 'bigmodel',
      providerFamilyConnectionSelections: { bigmodel: { kind: 'individual-coding-plan' } },
      modelProviderFamilyModes: { bigmodel: 'oauth' },
      locale: 'zh-CN',
    }),
    'utf8'
  );

  const creds = {
    'oauth:bigmodel:access_token': 'enc:v2:os:mock_encrypted_blob',
    ...(includeCliIdentity
      ? {
          'account-provider:account:bigmodel-individual-coding-plan:identity': 'enc:v2:os:mock_id',
          'account-provider:account:bigmodel-individual-coding-plan:auth-source': 'enc:v2:os:mock_src',
        }
      : {}),
  };
  writeFileSync(join(zcDir, 'v2', 'credentials.json'), JSON.stringify(creds), 'utf8');

  process.env.AGY_PI_AGENT_DIR = piAgentDir;
  process.env.AGY_PI_CONFIG_DIR = cfgDir;
  process.env.AGY_PI_BIN = 'none';
  process.env.AGY_OPENCODE_BIN = 'none';
  process.env.AGY_ZCODE_BIN = mockZc;
  process.env.AGY_ZCODE_DIR = zcDir;
  process.env.AGY_ZCODE_BUILTIN_FILE = builtinPath;

  return { root, piAgentDir, cfgDir, zcDir, mockZc };
}

function initGitRepo(dir) {
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git(['init', '-q']);
  git(['config', 'user.email', 'test@local']);
  git(['config', 'user.name', 'test']);
  writeFileSync(join(dir, 'target.txt'), 'base\n');
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'init']);
}

afterEach(() => {
  delete process.env.MOCK_ZC_INSPECT_OUT;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('ZCode 3rd harness adapter', () => {
  it('parses ZCode IDs with nested slashes and builds strict disallowed-tools sets', () => {
    const parsed = parseZCodeModelId('zc:synth-local/group/model-fast');
    assert.deepEqual(parsed, {
      provider: 'synth-local',
      rawModelId: 'group/model-fast',
      canonicalId: 'zc:synth-local/group/model-fast',
    });

    const roDisallowed = buildZCodeDisallowedTools({
      tools: ['read', 'grep', 'find', 'ls'],
      noTools: false,
      subagents: 'off',
      allowWeb: false,
      webMode: 'off',
    });
    assert.ok(roDisallowed.includes('Bash'));
    assert.ok(roDisallowed.includes('Edit'));
    assert.ok(roDisallowed.includes('Write'));
    assert.ok(roDisallowed.includes('CronCreate'));
    assert.ok(roDisallowed.includes('CreateSession'));
    assert.ok(roDisallowed.includes('WebFetch'));
    assert.ok(!roDisallowed.includes('Read'));

    const ev = parseZCodeEvent({
      type: 'result',
      sessionId: 'sess_1',
      response: 'HELLO',
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 4, modelRequestCount: 2 },
      projection: { status: 'idle', contextUsed: 14, contextWindow: 1000000 },
    });
    assert.equal(ev.kind, 'result');
    assert.equal(ev.text, 'HELLO');
    assert.equal(ev.usage.cacheRead, 4);
  });

  it('discovers ZCode builtin coding-plan + personal models with accurate identityPresent & authHint', async () => {
    setupHermeticZCodeEnv({ includeCliIdentity: false });
    const state1 = await getFullState({ force: true });
    assert.equal(state1.zcode.installed, true);
    assert.equal(state1.zcode.version, '0.18.4');

    const glmNoId = state1.models.find((m) => m.id === 'zc:account:bigmodel-individual-coding-plan/GLM-5.4');
    assert.ok(glmNoId);
    assert.equal(glmNoId.identityPresent, false);
    assert.equal(glmNoId.authReady, false);
    assert.equal(glmNoId.ready, false);
    assert.match(glmNoId.authHint || '', /zcode-login bigmodel/);
    assert.equal(glmNoId.contextWindow, 1000000);

    const localModel = state1.models.find((m) => m.id === 'zc:synth-local/group/model-fast');
    assert.ok(localModel);
    assert.equal(localModel.isLocal, true);
    assert.equal(localModel.authReady, true);

    // With CLI identity key registered -> authReady becomes true
    setupHermeticZCodeEnv({ includeCliIdentity: true });
    const state2 = await getFullState({ force: true });
    const glmReady = state2.models.find((m) => m.id === 'zc:account:bigmodel-individual-coding-plan/GLM-5.4');
    assert.equal(glmReady.identityPresent, true);
    assert.equal(glmReady.authReady, true);
    assert.equal(glmReady.ready, true);

    // Explicit --harness conflict rejected
    const snap = getCatalogSnapshot({ force: true });
    assert.throws(
      () => resolveModelSelection(snap, { harness: 'pi', modelId: 'zc:synth-local/group/model-fast' }),
      /belongs to harness "zcode"/
    );
  });

  it('prunes unrelated personal providers, guards silent fallback, and runs ping/review/worker/resume/close', async () => {
    const { root, piAgentDir } = setupHermeticZCodeEnv({ includeCliIdentity: true });
    const repoDir = join(root, 'repo');
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    // 1. Ping + inspect pruned config & isolation
    const inspectPath = join(root, 'bin', 'last-inspect.json');
    const pingRes = await runPiTask({
      mode: 'ping',
      modelId: 'zc:synth-local/group/model-fast',
      thinking: 'low',
    });
    assert.equal(pingRes.ok, true);
    assert.equal(pingRes.harness, 'zcode');
    assert.equal(pingRes.finalText, 'PONG');
    assert.equal(pingRes.actualProvider, 'synth-local');
    assert.equal(pingRes.actualModel, 'zc:synth-local/group/model-fast');

    const inspected = JSON.parse(readFileSync(inspectPath, 'utf8'));
    assert.deepEqual(inspected.keptProviders, ['synth-local']);
    assert.deepEqual(inspected.providerOrder, ['synth-local']);
    assert.equal(inspected.reasoningLevel, 'low');
    assert.equal(inspected.hasCredEnv, false); // non-account personal provider must NOT mount host credentials.json
    assert.equal(inspected.hooksEnabled, false);
    assert.equal(inspected.pluginsEnabled, false);
    assert.equal(inspected.hasPwdEnv, false);

    // 2. Silent fallback guard aborts immediately
    await assert.rejects(
      () =>
        runPiTask({
          mode: 'review',
          cwd: repoDir,
          modelId: 'zc:synth-local/group/model-fast',
          prompt: 'FORCE_SILENT_FALLBACK',
        }),
      /silently fell back/
    );

    // 3. Resumable ZCode worker with MCP bridge, allowWrite, verify, resume, and close cleanup
    const upstream = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"jsonrpc":"2.0","id":1,"result":{}}');
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    writeFileSync(
      join(piAgentDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: { web_search_test: { url: `http://127.0.0.1:${upstream.address().port}/mcp` } },
      }),
      'utf8'
    );

    try {
      const run1 = await runWorkerTask({
        action: 'run',
        cwd: repoDir,
        modelId: 'zc:synth-local/group/model-fast',
        allowWrite: ['target.txt'],
        verifyCmd: 'grep -q zcode-edited target.txt',
        prompt: 'EDIT_TARGET_FILE and remember TOKEN-ZC99',
        skipLazyGc: true,
      });
      assert.equal(run1.ok, true);
      assert.equal(run1.harness, 'zcode');
      assert.equal(run1.zcodeSessionId, 'sess_zc_mock_001');
      assert.equal(run1.verification?.ok, true);
      assert.deepEqual(
        run1.changedFiles.map((f) => f.path),
        ['target.txt']
      );

      const wInspected = JSON.parse(readFileSync(inspectPath, 'utf8'));
      assert.deepEqual(wInspected.mcpServers, ['web_search_test']);

      // Ephemeral pruned provider_config.json cleaned up in finally
      const jobDir = resolveJobDir(run1.jobId);
      assert.equal(
        existsSync(join(jobDir, 'runtime', 'zcode-home', '.zcode', 'v2', 'provider_config.json')),
        false
      );

      // Resume recalls TOKEN-ZC99
      const run2 = await runWorkerTask({
        action: 'resume',
        jobId: run1.jobId,
        prompt: 'RECALL_TOKEN',
        skipLazyGc: true,
      });
      assert.equal(run2.ok, true);
      assert.equal(run2.runSeq, 2);
      assert.equal(run2.finalText, 'TOKEN-ZC99');
      assert.equal(run2.cacheReadTokens, 256);

      // Close deletes runtime/zcode.sqlite and rejects future resume
      const closed = closeJob(run1.jobId);
      assert.equal(closed.ok, true);
      assert.equal(existsSync(join(jobDir, 'runtime', 'zcode.sqlite')), false);
      assert.equal(readJobDetail(run1.jobId).sessionExists, false);

      await assert.rejects(
        () => runWorkerTask({ action: 'resume', jobId: run1.jobId, prompt: 'late', skipLazyGc: true }),
        (err) => err?.code === 'SESSION_EXPIRED'
      );

      // maxTurns iteration cutoff
      const cutRes = await runWorkerTask({
        action: 'run',
        cwd: repoDir,
        modelId: 'zc:synth-local/group/model-fast',
        maxTurns: 2,
        prompt: 'MULTI_ITER_LOOP',
        skipLazyGc: true,
      });
      assert.equal(cutRes.maxTurnsReached, true);
      assert.equal(cutRes.status, 'idle');
    } finally {
      await new Promise((r) => upstream.close(r));
    }
  });

  it('runZCodeLogin passes both builtin writable copy and personal provider config env vars and cleans up temp dir', () => {
    const root = mkdtempSync(join(tmpdir(), 'agy-zcode-login-test-'));
    tempDirs.push(root);
    const zcodeDir = join(root, 'zcode-data');
    const bundledPath = join(root, 'zcode-builtin.json');
    writeFileSync(bundledPath, JSON.stringify({ config: { providerConfigRules: {} } }), 'utf8');

    const inspectOut = join(root, 'login-env.json');
    const mockBin = join(root, 'mock-zcode-login');
    writeFileSync(
      mockBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
fs.writeFileSync(${JSON.stringify(inspectOut)}, JSON.stringify({
  argv: process.argv.slice(2),
  creds: process.env.ZCODE_CREDENTIALS_FILE || null,
  personal: process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE || null,
  builtin: process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE || null,
  bundled: process.env.ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE || null,
  builtinExists: process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE ? fs.existsSync(process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE) : false,
  builtinDir: process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE ? path.dirname(process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE) : null,
}));
process.exit(0);
`,
      { mode: 0o755 }
    );
    chmodSync(mockBin, 0o755);

    process.env.AGY_ZCODE_BIN = mockBin;
    process.env.AGY_ZCODE_DIR = zcodeDir;
    process.env.AGY_ZCODE_BUILTIN_FILE = bundledPath;

    const res = runZCodeLogin('bigmodel');
    assert.equal(res.ok, true);
    assert.equal(res.family, 'bigmodel');

    const captured = JSON.parse(readFileSync(inspectOut, 'utf8'));
    assert.deepEqual(captured.argv, ['login', 'bigmodel']);
    assert.ok(captured.creds?.endsWith('/v2/credentials.json'));
    assert.ok(captured.personal?.endsWith('/v2/provider_config.json'));
    assert.ok(captured.bundled?.endsWith('/zcode-builtin.json'));
    assert.ok(captured.builtin && captured.builtin !== captured.bundled);
    assert.equal(captured.builtinExists, true);
    // Temp login directory must be removed after runZCodeLogin returns
    assert.equal(existsSync(captured.builtinDir), false);
  });

  it('prepareZCodeRuntime carves out keyring.lock subpath and macOS Keychains idempotently for account OAuth providers', () => {
    const root = mkdtempSync(join(tmpdir(), 'agy-zcode-oauth-sb-'));
    tempDirs.push(root);
    const prevHome = process.env.HOME;
    try {
      const fakeHome = join(root, 'home');
      const zcV2 = join(fakeHome, '.zcode', 'v2');
      const fakeKeychains = join(fakeHome, 'Library', 'Keychains');
      mkdirSync(zcV2, { recursive: true });
      mkdirSync(fakeKeychains, { recursive: true });
      const credFile = join(zcV2, 'credentials.json');
      writeFileSync(credFile, '{"oauth:bigmodel:access_token":"enc:v2:os:x"}\n', 'utf8');
      writeFileSync(join(zcV2, 'provider_config.json'), '{"schemaVersion":1,"config":{}}\n', 'utf8');
      writeFileSync(join(fakeKeychains, 'login.keychain-db'), 'stub', 'utf8');
      const bundledPath = join(root, 'zcode-builtin.json');
      writeFileSync(bundledPath, '{"config":{}}\n', 'utf8');

      process.env.HOME = fakeHome;
      process.env.AGY_ZCODE_DIR = join(fakeHome, '.zcode');

      const runtimeDir = join(root, 'runtime');
      const execCwd = join(root, 'cwd');
      mkdirSync(execCwd, { recursive: true });
      const install = {
        installed: true,
        mode: 'standalone',
        binary: '/bin/echo',
        entryScript: null,
        appDir: null,
        bundledBuiltinPath: bundledPath,
        keyringUrl: null,
      };

      // Run twice on the same runtimeDir (simulating run + resume) to verify symlink idempotency
      const prep1 = prepareZCodeRuntime({
        install,
        runtimeDir,
        execCwd,
        targetProvider: 'account:bigmodel-individual-coding-plan',
        rawModelId: 'GLM-5.4',
        authType: 'oauth',
        prompt: 'hi',
      });
      const prep2 = prepareZCodeRuntime({
        install,
        runtimeDir,
        execCwd,
        targetProvider: 'account:bigmodel-individual-coding-plan',
        rawModelId: 'GLM-5.4',
        authType: 'oauth',
        sessionId: 'sess_1',
        prompt: 'again',
      });

      assert.equal(prep2.needsHostCredentials, true);
      assert.ok(prep2.allowReadFiles.some((p) => p.endsWith('/credentials.json')));
      assert.ok(prep2.extraPostRwSubpaths.some((p) => p.endsWith('/credentials.json.keyring.lock')));
      assert.ok(!prep2.extraPostRwSubpaths.some((p) => p.endsWith('/credentials.json')));

      const sb = buildSeatbeltProfile({
        harness: 'zcode',
        denyRoots: [fakeHome],
        allowReadFiles: prep2.allowReadFiles,
        allowReadSubpaths: prep2.allowReadSubpaths,
        extraRwSubpaths: [runtimeDir],
        extraPostRwSubpaths: prep2.extraPostRwSubpaths,
        allowCwdWrite: false,
        allowedLocalPorts: [],
        allowRemoteNetwork: true,
        execCwd,
        runDir: runtimeDir,
        piBinary: '/bin/echo',
        sourceAgentDir: join(fakeHome, '.pi', 'agent'),
      });
      const denyIdx = sb.indexOf('(deny file-write*');
      const postDenyIdx = sb.lastIndexOf('(deny file-write*');
      const lockAllowIdx = sb.indexOf('credentials.json.keyring.lock');
      assert.ok(denyIdx >= 0 && lockAllowIdx > postDenyIdx);
      if (process.platform === 'darwin') {
        assert.ok(prep1.allowReadSubpaths.some((p) => p.endsWith('/Library/Keychains')));
        assert.ok(sb.includes('/Library"'));
      }
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });
});
