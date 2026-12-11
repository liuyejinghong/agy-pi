import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  applyProfileAction,
  getCatalogSnapshot,
  resolveModelSelection,
} from '../core/catalog.mjs';
import { closeJob, listJobs, queryUsageSummary, readJobDetail } from '../core/jobs.mjs';
import {
  buildSeatbeltProfile,
  runBenchMatrix,
  runPiTask,
} from '../core/runner.mjs';
import { runWorkerTask } from '../core/worker.mjs';

const CLI_BIN = resolve(dirname(fileURLToPath(import.meta.url)), '../bin/agy-pi.mjs');

function makeFakePiNativeScript() {
  return `#!/usr/bin/env node
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const getFlag = (name) => {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : null;
};
const provider = getFlag('--provider') || 'unknown';
const model = getFlag('--model') || 'unknown';
const thinking = getFlag('--thinking') || null;
const sessionPath = getFlag('--session');
const dash = args.indexOf('--');
const prompt = dash >= 0 ? args.slice(dash + 1).join(' ') : '';
const agentDir = process.env.PI_CODING_AGENT_DIR || '';
const authPath = join(agentDir, 'auth.json');
const storePath = join(agentDir, 'models-store.json');
const authLstat = existsSync(authPath) ? lstatSync(authPath) : null;
const authJson = existsSync(authPath) ? JSON.parse(readFileSync(authPath, 'utf8')) : null;
const settings = existsSync(join(agentDir, 'settings.json'))
  ? JSON.parse(readFileSync(join(agentDir, 'settings.json'), 'utf8'))
  : null;

if (sessionPath) {
  writeFileSync(sessionPath, JSON.stringify({ provider, model, prompt }) + '\\n', { flag: 'a' });
}

if (prompt.includes('EDIT_FILE:')) {
  const target = prompt.split('EDIT_FILE:')[1].trim().split(/\\s+/)[0];
  writeFileSync(join(process.cwd(), target), 'edited-by-pi\\n');
}

const payload = {
  harness: 'pi',
  provider,
  model,
  thinking,
  authIsSymlink: Boolean(authLstat && authLstat.isSymbolicLink()),
  authProviders: authJson ? Object.keys(authJson) : [],
  hasModelsStore: existsSync(storePath),
  httpProxy: process.env.HTTP_PROXY || null,
  httpsProxy: process.env.HTTPS_PROXY || null,
  defaultProvider: settings?.defaultProvider || null,
  defaultModel: settings?.defaultModel || null,
};

console.log(JSON.stringify({ type: 'turn_start' }));
console.log(JSON.stringify({
  type: 'message_end',
  message: {
    role: 'assistant',
    provider,
    model,
    thinkingLevel: thinking,
    stopReason: 'stop',
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 0, cost: { total: 0 } },
  },
}));
console.log(JSON.stringify({ type: 'turn_end' }));
`;
}

function makeFakeOpenCodeScript() {
  return `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);

if (args.includes('--version')) {
  console.log('opencode v2.3.2-mock');
  process.exit(0);
}

if (args[0] === 'api' && args.includes('/api/model')) {
  console.log(JSON.stringify({
    location: { directory: process.cwd() },
    data: [
      {
        id: 'big-pickle',
        modelID: 'big-pickle',
        providerID: 'opencode',
        type: 'chat',
        name: 'Big Pickle',
        settings: { apiKey: 'public', baseURL: 'https://opencode.ai/inference/openai/v1' },
        variants: [],
        cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
        status: 'active',
        enabled: true,
        limit: { context: 200000, output: 32000 },
      },
      {
        id: 'deepseek-v4.1-flash-free',
        modelID: 'deepseek-v4.1-flash-free',
        providerID: 'opencode',
        type: 'chat',
        name: 'DeepSeek V4.1 Flash Free',
        settings: { apiKey: 'SUPER_SECRET_LEAK_CHECK', baseURL: 'https://opencode.ai/inference/openai/v1' },
        variants: [{ id: 'low' }, { id: 'high' }, { id: 'max' }],
        cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
        status: 'active',
        enabled: true,
        limit: { context: 200000, output: 32000 },
      },
      {
        id: 'group/deepseek-v4.1-flash',
        modelID: 'group/deepseek-v4.1-flash',
        providerID: 'magpie',
        type: 'chat',
        name: 'Magpie DeepSeek',
        settings: { apiKey: 'magpie', baseURL: 'http://127.0.0.1:3425/v1' },
        variants: [{ id: 'none' }, { id: 'high' }],
        cost: [],
        status: 'active',
        enabled: true,
        limit: { context: 512000, output: 65536 },
      },
    ],
  }));
  process.exit(0);
}

if (args[0] === 'run') {
  const getFlag = (name) => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : null;
  };
  const modelSpec = getFlag('--model') || 'opencode/big-pickle';
  const agentName = getFlag('--agent') || 'build';
  const resumeSid = getFlag('-s');
  const files = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--file' && args[i + 1]) files.push(args[i + 1]);
  }
  const dash = args.indexOf('--');
  const prompt = dash >= 0 ? args.slice(dash + 1).join(' ') : '';

  const dbPath = process.env.OPENCODE_DB || '';
  const cfgPath = process.env.OPENCODE_CONFIG || '';
  const cfg = cfgPath && existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, 'utf8')) : null;
  const sessionID = resumeSid || 'ses_mock_oc_001';

  let history = [];
  if (dbPath && existsSync(dbPath)) {
    try {
      history = JSON.parse(readFileSync(dbPath, 'utf8'));
    } catch {
      history = [];
    }
  }
  history.push({ sessionID, modelSpec, prompt });
  if (dbPath) {
    writeFileSync(dbPath, JSON.stringify(history, null, 2));
  }

  if (prompt.includes('EDIT_FILE:')) {
    const target = prompt.split('EDIT_FILE:')[1].trim().split(/\\s+/)[0];
    writeFileSync(join(process.cwd(), target), 'edited-by-opencode\\n');
  }

  if (prompt.includes('MULTI_TURN_LOOP')) {
    let step = 0;
    const tick = () => {
      step += 1;
      console.log(JSON.stringify({ type: 'step_start', sessionID, part: { type: 'step-start' } }));
      console.log(JSON.stringify({
        type: 'tool_use',
        sessionID,
        part: { type: 'tool', tool: 'read', state: { status: 'completed', input: { path: 'app.txt' } } },
      }));
      console.log(JSON.stringify({
        type: 'step_finish',
        sessionID,
        part: { type: 'step-finish', reason: 'tool-calls', cost: 0, tokens: { input: 100, output: 10, reasoning: 5, cache: { read: 20, write: 0 } } },
      }));
      if (step < 5) {
        setTimeout(tick, 60);
      } else {
        process.exit(0);
      }
    };
    tick();
  } else {

  const responseObj = {
    harness: 'opencode',
    sessionID,
    resumed: Boolean(resumeSid),
    historyCount: history.length,
    modelSpec,
    agentName,
    files,
    cwd: process.cwd(),
    hasPwdEnv: Object.prototype.hasOwnProperty.call(process.env, 'PWD'),
    httpProxy: process.env.HTTP_PROXY || null,
    disableProjectCfg: process.env.OPENCODE_DISABLE_PROJECT_CONFIG || null,
    mcpKeys: cfg?.mcp ? Object.keys(cfg.mcp) : [],
    magpieMcpEnabled: cfg?.mcp?.magpie?.enabled ?? null,
    bridgeMcpUrl: cfg?.mcp?.websearch?.url || null,
    instructions: cfg?.instructions || [],
    agentPerm: cfg?.agent?.[agentName]?.permission || null,
    agentPromptHasCharter: Boolean(cfg?.agent?.[agentName]?.prompt?.includes('execution worker')),
    baseUrlOverride: cfg?.provider ? cfg.provider : null,
  };

  console.log(JSON.stringify({ type: 'step_start', sessionID, part: { type: 'step-start' } }));
  console.log(JSON.stringify({
    type: 'tool_use',
    sessionID,
    part: { type: 'tool', tool: 'read', state: { status: 'completed', input: { path: 'app.txt' } } },
  }));
  console.log(JSON.stringify({
    type: 'text',
    sessionID,
    part: { type: 'text', text: JSON.stringify(responseObj), time: { start: 1000, end: 1300 } },
  }));
  console.log(JSON.stringify({
    type: 'step_finish',
    sessionID,
    part: {
      type: 'step-finish',
      reason: 'stop',
      cost: 0,
      tokens: { input: 200, output: 30, reasoning: 20, cache: { read: 100, write: 0 } },
    },
  }));
  process.exit(0);
  }
} else {
  process.exit(1);
}
`;
}

function initGitRepo(dir) {
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git(['init', '-q']);
  git(['config', 'user.email', 'test@local']);
  git(['config', 'user.name', 'test']);
  writeFileSync(join(dir, 'app.txt'), 'v1\n');
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'init']);
}

describe('dual-harness (native Pi + OpenCode)', () => {
  let rootDir;
  let piAgentDir;
  let configDir;
  let ocConfigDir;
  let ocDataDir;
  let piBin;
  let ocBin;
  let savedEnv;

  beforeEach(() => {
    savedEnv = {
      AGY_PI_AGENT_DIR: process.env.AGY_PI_AGENT_DIR,
      AGY_PI_CONFIG_DIR: process.env.AGY_PI_CONFIG_DIR,
      AGY_PI_BIN: process.env.AGY_PI_BIN,
      AGY_OPENCODE_BIN: process.env.AGY_OPENCODE_BIN,
      AGY_OPENCODE_CONFIG_DIR: process.env.AGY_OPENCODE_CONFIG_DIR,
      AGY_OPENCODE_DATA_DIR: process.env.AGY_OPENCODE_DATA_DIR,
      AGY_ZCODE_BIN: process.env.AGY_ZCODE_BIN,
      HTTP_PROXY: process.env.HTTP_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
    };

    rootDir = mkdtempSync(join(tmpdir(), 'agy-dual-harness-'));
    piAgentDir = join(rootDir, 'pi-agent');
    configDir = join(rootDir, 'config');
    ocConfigDir = join(rootDir, 'oc-config');
    ocDataDir = join(rootDir, 'oc-data');
    mkdirSync(join(piAgentDir, 'install'), { recursive: true });
    mkdirSync(configDir, { recursive: true });
    mkdirSync(ocConfigDir, { recursive: true });
    mkdirSync(ocDataDir, { recursive: true });

    piBin = join(rootDir, 'fake-pi.mjs');
    ocBin = join(rootDir, 'fake-opencode.mjs');
    writeFileSync(piBin, makeFakePiNativeScript(), { mode: 0o755 });
    writeFileSync(ocBin, makeFakeOpenCodeScript(), { mode: 0o755 });
    chmodSync(piBin, 0o755);
    chmodSync(ocBin, 0o755);

    writeFileSync(join(piAgentDir, 'install', 'current-version'), '1.9.0\n');
    writeFileSync(
      join(piAgentDir, 'auth.json'),
      JSON.stringify({
        'google-ai-ultra': {
          type: 'oauth',
          access: 'acc_tok',
          refresh: 'ref_tok',
          expires: Date.now() + 3600_000,
          dpopKey: { kty: 'EC' },
        },
        'opencode-go': { type: 'api_key', key: 'ocgo_key' },
        magpie: { type: 'api_key', key: 'magpie_local' },
      })
    );
    writeFileSync(
      join(piAgentDir, 'models.json'),
      JSON.stringify({
        providers: {
          magpie: {
            baseUrl: 'http://127.0.0.1:3425/v1',
            models: [
              {
                id: 'channel-a/model-main',
                name: 'Model Main',
                contextWindow: 500000,
                maxTokens: 128000,
                cost: { input: 0, output: 0 },
                reasoning: true,
                thinkingLevelMap: { low: 'low', high: 'high', max: 'max' },
              },
            ],
          },
        },
      })
    );
    writeFileSync(
      join(piAgentDir, 'models-store.json'),
      JSON.stringify({
        'google-ai-ultra': {
          models: [
            {
              id: 'gemini-4-neon',
              name: 'Gemini 4 Neon',
              api: 'google-interactions',
              reasoning: true,
              contextWindow: 1048576,
              maxTokens: 65536,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
            },
            {
              id: 'gemini-3.5-flash-lite',
              name: 'Gemini 3.5 Flash-Lite',
              api: 'google-interactions',
              reasoning: true,
              contextWindow: 1048576,
              maxTokens: 65536,
              cost: { input: 0, output: 0 },
              thinkingLevelMap: { minimal: 'minimal', low: 'low', medium: 'medium', high: 'high' },
            },
          ],
        },
        'opencode-go': {
          models: [
            {
              id: 'muse-ember-1.1-free',
              name: 'Muse Ember 1.1 Free',
              api: 'openai-responses',
              reasoning: true,
              contextWindow: 1048576,
              maxTokens: 270000,
              cost: { input: 0, output: 0 },
            },
            {
              id: 'gemini-decision-1',
              name: 'Classifier Should Skip',
              api: 'typesafe-system-one',
              contextWindow: 262144,
            },
          ],
        },
        'unauthenticated-stale': {
          models: [
            { id: 'stale-model', name: 'Stale', api: 'openai-completions', contextWindow: 100000 },
          ],
        },
      })
    );

    writeFileSync(
      join(ocConfigDir, 'opencode.json'),
      JSON.stringify({
        mcp: {
          magpie: { type: 'remote', url: 'http://127.0.0.1:3425/mcp/magpie/hub/opencode', enabled: true },
        },
      })
    );
    writeFileSync(join(ocDataDir, 'auth.json'), JSON.stringify({ 'opencode-go': { type: 'api', key: 'x' } }));

    process.env.AGY_PI_AGENT_DIR = piAgentDir;
    process.env.AGY_PI_CONFIG_DIR = configDir;
    process.env.AGY_PI_BIN = piBin;
    process.env.AGY_OPENCODE_BIN = ocBin;
    process.env.AGY_OPENCODE_CONFIG_DIR = ocConfigDir;
    process.env.AGY_OPENCODE_DATA_DIR = ocDataDir;
    process.env.AGY_ZCODE_BIN = 'none';
    process.env.HTTP_PROXY = 'http://127.0.0.1:7890';
    process.env.HTTPS_PROXY = 'http://127.0.0.1:7890';
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('discovers native Pi providers + OpenCode catalog, skips classifiers/unauthenticated, and never caches secrets', () => {
    const snap = getCatalogSnapshot({ force: true, refreshOpenCode: true });
    assert.equal(snap.pi.installed, true);
    assert.equal(snap.opencode.installed, true);
    assert.equal(snap.opencode.version, '2.3.2-mock');

    const byId = new Map(snap.models.map((m) => [m.id, m]));

    // Magpie legacy ID preserved
    const glm = byId.get('channel-a/model-main');
    assert.ok(glm);
    assert.equal(glm.harness, 'pi');
    assert.equal(glm.provider, 'magpie');
    assert.equal(glm.isLocal, true);

    // Native Pi OAuth Google AI Ultra discovered with minimal/xhigh levels
    const neon = byId.get('google-ai-ultra/gemini-4-neon');
    assert.ok(neon);
    assert.equal(neon.harness, 'pi');
    assert.equal(neon.provider, 'google-ai-ultra');
    assert.equal(neon.rawModelId, 'gemini-4-neon');
    assert.equal(neon.authType, 'oauth');
    assert.equal(neon.isLocal, false);
    assert.deepEqual(neon.supportedLevels, ['low', 'medium', 'high', 'xhigh']);

    const flashLite = byId.get('google-ai-ultra/gemini-3.5-flash-lite');
    assert.ok(flashLite);
    assert.deepEqual(flashLite.supportedLevels, ['minimal', 'low', 'medium', 'high']);

    // Classifiers & unauthenticated stale providers excluded
    assert.equal(byId.has('opencode-go/muse-ember-1.1-free'), true);
    assert.equal(byId.has('opencode-go/gemini-decision-1'), false);
    assert.equal(byId.has('unauthenticated-stale/stale-model'), false);

    // OpenCode models discovered with oc: prefix
    const bigPickle = byId.get('oc:opencode/big-pickle');
    assert.ok(bigPickle);
    assert.equal(bigPickle.harness, 'opencode');
    assert.equal(bigPickle.provider, 'opencode');
    assert.equal(bigPickle.rawModelId, 'big-pickle');
    assert.equal(bigPickle.isFree, true);
    assert.equal(bigPickle.isLocal, false);

    const dsFree = byId.get('oc:opencode/deepseek-v4.1-flash-free');
    assert.ok(dsFree);
    assert.deepEqual(dsFree.supportedLevels, ['low', 'high', 'max']);

    const ocMagpie = byId.get('oc:magpie/group/deepseek-v4.1-flash');
    assert.ok(ocMagpie);
    assert.equal(ocMagpie.isLocal, true);
    assert.deepEqual(ocMagpie.supportedLevels, ['high']);

    // Verify OpenCode disk cache does NOT contain raw API keys
    const cacheRaw = readFileSync(join(configDir, 'opencode-models-cache.json'), 'utf8');
    assert.equal(cacheRaw.includes('SUPER_SECRET_LEAK_CHECK'), false);

    // Resolution tests: shorthand, explicit harness, mismatch error
    const selShorthand = resolveModelSelection(snap, { modelId: 'opencode/big-pickle' });
    assert.equal(selShorthand.id, 'oc:opencode/big-pickle');
    assert.equal(selShorthand.harness, 'opencode');

    const selExplicit = resolveModelSelection(snap, {
      harness: 'opencode',
      modelId: 'opencode/deepseek-v4.1-flash-free',
    });
    assert.equal(selExplicit.id, 'oc:opencode/deepseek-v4.1-flash-free');

    assert.throws(
      () => resolveModelSelection(snap, { harness: 'pi', modelId: 'oc:opencode/big-pickle' }),
      /belongs to harness "opencode"/
    );
  });

  it('symlinks auth.json for Pi OAuth providers (keeping source intact) and preserves proxy, while sanitizing non-OAuth runs', async () => {
    // 1. OAuth provider: google-ai-ultra
    const resOAuth = await runPiTask({
      mode: 'ping',
      modelId: 'google-ai-ultra/gemini-4-neon',
      thinking: 'xhigh',
      tmpRoot: join(rootDir, 'runs'),
    });
    assert.equal(resOAuth.ok, true);
    assert.equal(resOAuth.harness, 'pi');
    assert.equal(resOAuth.actualProvider, 'google-ai-ultra');
    assert.equal(resOAuth.actualModel, 'google-ai-ultra/gemini-4-neon');

    const infoOAuth = JSON.parse(resOAuth.finalText);
    assert.equal(infoOAuth.provider, 'google-ai-ultra');
    assert.equal(infoOAuth.model, 'gemini-4-neon');
    assert.equal(infoOAuth.authIsSymlink, true);
    assert.ok(infoOAuth.authProviders.includes('google-ai-ultra'));
    assert.equal(infoOAuth.hasModelsStore, true);
    // Remote direct provider preserves proxy even in ping mode
    assert.equal(infoOAuth.httpProxy, 'http://127.0.0.1:7890');
    assert.equal(infoOAuth.httpsProxy, 'http://127.0.0.1:7890');

    // Source auth.json MUST still exist and be a regular file
    const srcStat = lstatSync(join(piAgentDir, 'auth.json'));
    assert.equal(srcStat.isFile(), true);
    assert.equal(srcStat.isSymbolicLink(), false);

    // 2. Local Magpie provider: still strips OAuth & proxy in ping mode
    const resMagpie = await runPiTask({
      mode: 'ping',
      modelId: 'channel-a/model-main',
      tmpRoot: join(rootDir, 'runs'),
    });
    const infoMagpie = JSON.parse(resMagpie.finalText);
    assert.equal(infoMagpie.provider, 'magpie');
    assert.equal(infoMagpie.model, 'channel-a/model-main');
    assert.equal(infoMagpie.authIsSymlink, false);
    assert.equal(infoMagpie.authProviders.includes('google-ai-ultra'), false);
    assert.equal(infoMagpie.httpProxy, null);
  });

  it('supports OpenCode harness across ping, review, exec, and mixed-harness edit bench', async () => {
    const taskDir = join(rootDir, 'task-repo');
    mkdirSync(taskDir, { recursive: true });
    writeFileSync(join(taskDir, 'app.txt'), 'initial\n');

    // ping via unambiguous shorthand
    const pingRes = await runPiTask({
      mode: 'ping',
      modelId: 'opencode/big-pickle',
      tmpRoot: join(rootDir, 'runs'),
    });
    assert.equal(pingRes.ok, true);
    assert.equal(pingRes.harness, 'opencode');
    assert.equal(pingRes.actualModel, 'oc:opencode/big-pickle');
    const pingInfo = JSON.parse(pingRes.finalText);
    assert.equal(pingInfo.modelSpec, 'opencode/big-pickle');
    assert.equal(pingInfo.magpieMcpEnabled, false);
    assert.equal(pingInfo.hasPwdEnv, false);
    assert.equal(pingInfo.httpProxy, 'http://127.0.0.1:7890');
    assert.equal(pingInfo.disableProjectCfg, '1');
    assert.deepEqual(pingInfo.agentPerm, { '*': 'deny', browser: 'deny' });

    // review with --at files and #variant thinking
    const revRes = await runPiTask({
      mode: 'review',
      modelId: 'oc:opencode/deepseek-v4.1-flash-free',
      thinking: 'high',
      cwd: taskDir,
      atFiles: ['app.txt'],
      allowContextFiles: false,
      prompt: 'Audit app.txt',
      tmpRoot: join(rootDir, 'runs'),
    });
    const revInfo = JSON.parse(revRes.finalText);
    assert.equal(revInfo.modelSpec, 'opencode/deepseek-v4.1-flash-free#high');
    assert.deepEqual(revInfo.files, ['app.txt']);
    assert.equal(revInfo.agentPerm.read, 'allow');
    assert.equal(revInfo.agentPerm.edit, undefined);

    // Mixed-harness edit bench: Pi google-ai-ultra + OpenCode big-pickle side by side
    const benchRes = await runBenchMatrix({
      taskDir,
      benchKind: 'edit',
      modelIds: ['google-ai-ultra/gemini-4-neon', 'oc:opencode/big-pickle'],
      concurrency: 2,
      prompt: 'EDIT_FILE:app.txt',
      tmpRoot: join(rootDir, 'runs'),
    });
    assert.equal(benchRes.length, 2);
    assert.equal(benchRes[0].ok, true);
    assert.equal(benchRes[0].harness, 'pi');
    assert.ok(benchRes[0].diff.includes('edited-by-pi'));
    assert.equal(benchRes[1].ok, true);
    assert.equal(benchRes[1].harness, 'opencode');
    assert.ok(benchRes[1].diff.includes('edited-by-opencode'));
  });

  it('runs resumable OpenCode worker with MCP bridge, write whitelist, verify, ledger, and DB close cleanup', async () => {
    const workDir = join(rootDir, 'oc-work');
    mkdirSync(workDir, { recursive: true });
    initGitRepo(workDir);

    // Start mock upstream HTTP MCP server and register in ~/.pi/agent/mcp.json
    const upstream = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const { port } = upstream.address();

    writeFileSync(
      join(piAgentDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          websearch: { url: `http://127.0.0.1:${port}/mcp`, headers: { authorization: 'Bearer host-secret' } },
          magpie: { url: 'http://127.0.0.1:3425/mcp' },
        },
      })
    );

    const skillDir = join(rootDir, 'custom-skill');
    mkdirSync(skillDir, { recursive: true });
    const skillMd = join(skillDir, 'SKILL.md');
    writeFileSync(skillMd, '# Custom Skill\n');

    try {
      applyProfileAction({ action: 'setDefaultWorker', modelId: 'oc:opencode/deepseek-v4.1-flash-free' });

      // Run 1: default worker (OpenCode) with MCP bridge, skill, whitelist, verify
      const run1 = await runWorkerTask({
        action: 'run',
        cwd: workDir,
        preset: 'worker',
        title: 'OC Worker Run 1',
        allowWrite: ['app.txt'],
        verifyCmd: 'grep -q edited-by-opencode app.txt',
        skills: [skillMd],
        prompt: 'EDIT_FILE:app.txt',
        skipLazyGc: true,
      });

      assert.equal(run1.ok, true);
      assert.equal(run1.harness, 'opencode');
      assert.equal(run1.actualModel, 'oc:opencode/deepseek-v4.1-flash-free');
      assert.equal(run1.opencodeSessionId, 'ses_mock_oc_001');
      assert.equal(run1.verification?.ok, true);
      assert.equal(run1.whitelistCheck?.ok, true);
      assert.equal(run1.turns, 1);
      assert.equal(run1.outputTokens, 50); // 30 output + 20 reasoning

      const r1Info = JSON.parse(run1.finalText);
      assert.equal(r1Info.resumed, false);
      assert.equal(r1Info.magpieMcpEnabled, false);
      assert.ok(r1Info.bridgeMcpUrl && r1Info.bridgeMcpUrl.startsWith('http://127.0.0.1:'));
      assert.deepEqual(r1Info.instructions, [skillMd]);
      assert.equal(r1Info.agentPromptHasCharter, true);
      assert.equal(r1Info.agentPerm.edit, 'allow');
      assert.equal(r1Info.agentPerm['websearch*'], 'allow');
      assert.equal(r1Info.agentPerm.webfetch, 'allow');
      assert.equal(r1Info.agentPerm.websearch, 'allow');

      // Ephemeral runtime/opencode.json (holding bridge token) MUST be deleted in finally
      const jobDir = join(configDir, 'jobs', run1.jobId);
      assert.equal(existsSync(join(jobDir, 'runtime', 'opencode.json')), false);
      // Persistent opencode.db MUST remain for resume
      assert.equal(existsSync(join(jobDir, 'runtime', 'opencode.db')), true);

      // listJobs & readJobDetail report harness=opencode and sessionExists=true
      const listed = listJobs({ includeClosed: true });
      const entry = listed.jobs.find((j) => j.jobId === run1.jobId);
      assert.equal(entry.harness, 'opencode');
      assert.equal(entry.sessionExists, true);

      // Run 2: resume same jobId -> receives -s ses_mock_oc_001 and historyCount === 2
      const run2 = await runWorkerTask({
        action: 'resume',
        jobId: run1.jobId,
        prompt: 'Follow-up turn',
        skipLazyGc: true,
      });
      assert.equal(run2.ok, true);
      assert.equal(run2.runSeq, 2);
      assert.equal(run2.harness, 'opencode');
      const r2Info = JSON.parse(run2.finalText);
      assert.equal(r2Info.resumed, true);
      assert.equal(r2Info.historyCount, 2);

      // Usage ledger recorded both runs under oc:opencode/deepseek-v4.1-flash-free
      const usage = queryUsageSummary({ days: 7 });
      assert.equal(usage.totals.runs, 2);
      assert.equal(usage.byModel[0].model, 'oc:opencode/deepseek-v4.1-flash-free');

      // Close job -> deletes runtime/opencode.db and rejects future resume with SESSION_EXPIRED
      const closed = closeJob(run1.jobId);
      assert.equal(closed.ok, true);
      assert.ok(closed.reclaimedBytes > 0);
      assert.equal(existsSync(join(jobDir, 'runtime', 'opencode.db')), false);
      assert.equal(readJobDetail(run1.jobId).sessionExists, false);

      await assert.rejects(
        () => runWorkerTask({ action: 'resume', jobId: run1.jobId, prompt: 'Too late', skipLazyGc: true }),
        (err) => err?.code === 'SESSION_EXPIRED'
      );

      // Max turns cutoff works cleanly at OpenCode step_finish boundary
      const maxRes = await runWorkerTask({
        action: 'run',
        cwd: workDir,
        harness: 'opencode',
        modelId: 'opencode/big-pickle',
        maxTurns: 2,
        prompt: 'MULTI_TURN_LOOP',
        skipLazyGc: true,
      });
      assert.equal(maxRes.maxTurnsReached, true);
      assert.equal(maxRes.status, 'idle');
      assert.equal(maxRes.turns, 2);
    } finally {
      await new Promise((r) => upstream.close(r));
    }
  });

  it('builds Seatbelt profiles allowing remote network + filesystem denyRoots for remote models while keeping Magpie strict', () => {
    const strictSb = buildSeatbeltProfile({
      harness: 'pi',
      denyRoots: ['/Users/example'],
      allowRemoteNetwork: false,
      allowedLocalPorts: [3425],
      strictSockets: true,
      execCwd: rootDir,
      runDir: rootDir,
      piBinary: piBin,
      sourceAgentDir: piAgentDir,
    });
    assert.ok(strictSb.includes('(deny network-outbound)'));
    assert.ok(strictSb.includes('localhost:3425'));

    const remotePiSb = buildSeatbeltProfile({
      harness: 'pi',
      denyRoots: ['/Users/example'],
      allowRemoteNetwork: true,
      extraRwFiles: [join(piAgentDir, 'auth.json')],
      extraRwSubpaths: [join(piAgentDir, 'auth.json.lock')],
      execCwd: rootDir,
      runDir: rootDir,
      piBinary: piBin,
      sourceAgentDir: piAgentDir,
    });
    assert.ok(remotePiSb.includes('(deny file-read* file-write*'));
    assert.ok(remotePiSb.includes('(allow network-outbound)'));
    assert.equal(remotePiSb.includes('(deny network-outbound)'), false);
    assert.ok(remotePiSb.includes('auth.json'));

    const remoteOcSb = buildSeatbeltProfile({
      harness: 'opencode',
      denyRoots: ['/Users/example'],
      allowReadFiles: [join(ocConfigDir, 'opencode.json'), join(ocDataDir, 'auth.json')],
      allowRemoteNetwork: true,
      execCwd: rootDir,
      runDir: rootDir,
      piBinary: ocBin,
      sourceAgentDir: piAgentDir,
    });
    assert.ok(remoteOcSb.includes('(deny file-read* file-write*'));
    assert.ok(remoteOcSb.includes('(allow network-outbound)'));
    assert.ok(remoteOcSb.includes('opencode.json'));
  });

  it('exposes dual-harness status via CLI with --harness filter', () => {
    const res = spawnSync(process.execPath, [CLI_BIN, 'status', '--json'], {
      env: process.env,
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    const json = JSON.parse(res.stdout);
    assert.equal(json.pi.installed, true);
    assert.equal(json.opencode.installed, true);
    assert.ok(json.models.some((m) => m.id === 'google-ai-ultra/gemini-4-neon'));
    assert.ok(json.models.some((m) => m.id === 'oc:opencode/big-pickle'));

    const ocOnly = spawnSync(process.execPath, [CLI_BIN, 'status', '--harness', 'opencode', '--json'], {
      env: process.env,
      encoding: 'utf8',
    });
    assert.equal(ocOnly.status, 0, ocOnly.stderr);
    const ocJson = JSON.parse(ocOnly.stdout);
    assert.ok(ocJson.models.length > 0);
    assert.ok(ocJson.models.every((m) => m.harness === 'opencode'));
  });
});
