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
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  annotateCatalogMirrors,
  getCatalogSnapshot,
  getFullState,
  resolveModelSelection,
} from '../core/catalog.mjs';
import {
  parseCodexConfigToml,
  parseCodexEvent,
  parseCodexModelId,
  prepareCodexRuntime,
} from '../core/harnesses/codex.mjs';
import { closeJob, queryUsageSummary, readJobDetail, resolveJobDir } from '../core/jobs.mjs';
import { buildSeatbeltProfile, runPiTask } from '../core/runner.mjs';
import { buildUsageLedgerEntry, inferModelIdentity } from '../core/usage.mjs';
import { runWorkerTask } from '../core/worker.mjs';

const tempDirs = [];
const savedEnv = {
  AGY_PI_AGENT_DIR: process.env.AGY_PI_AGENT_DIR,
  AGY_PI_CONFIG_DIR: process.env.AGY_PI_CONFIG_DIR,
  AGY_PI_BIN: process.env.AGY_PI_BIN,
  AGY_OPENCODE_BIN: process.env.AGY_OPENCODE_BIN,
  AGY_ZCODE_BIN: process.env.AGY_ZCODE_BIN,
  AGY_CODEX_BIN: process.env.AGY_CODEX_BIN,
  AGY_CODEX_HOME: process.env.AGY_CODEX_HOME,
  AGY_RELAY_CONFIG_DIR: process.env.AGY_RELAY_CONFIG_DIR,
  AGY_RELAY_CODEX_BIN: process.env.AGY_RELAY_CODEX_BIN,
  AGY_RELAY_CODEX_HOME: process.env.AGY_RELAY_CODEX_HOME,
};

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitWorkdir(dir) {
  writeFileSync(join(dir, 'target.txt'), 'original\n', 'utf8');
  spawnSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  spawnSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  spawnSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function makeMockCodexCli(binDir) {
  const binPath = join(binDir, 'mock-codex');
  writeFileSync(
    binPath,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);

if (args.includes('--version')) {
  process.stdout.write('codex-cli 0.177.3\\n');
  process.exit(0);
}

const isResume = args[0] === 'exec' && args[1] === 'resume';
function flagVal(name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

const model = flagVal('-m') || '';
const cwd = flagVal('-C') || process.cwd();
const prompt = args[args.length - 1] || '';
const resumeSid = isResume ? args[args.length - 2] : null;
const sid = resumeSid || '01a26843-mock-7000-8000-000000000001';

const codexHome = process.env.CODEX_HOME || process.env.HOME || '';
const cfgPath = path.join(codexHome, 'config.toml');
const cfgText = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, 'utf8') : '';
const hasAuthFile = fs.existsSync(path.join(codexHome, 'auth.json'));

const inspectFile = path.join(__dirname, 'last-inspect.json');
fs.writeFileSync(
  inspectFile,
  JSON.stringify({
    isResume,
    args,
    model,
    cwd,
    prompt,
    resumeSid,
    codexHome,
    hasAuthFile,
    cfgText,
    hasPwdEnv: Object.prototype.hasOwnProperty.call(process.env, 'PWD'),
    hasPiEnv: Object.prototype.hasOwnProperty.call(process.env, 'PI_CODING_AGENT_DIR'),
  }),
  'utf8'
);

// Persist fake session artifact under isolated CODEX_HOME for resume verification
if (!args.includes('--ephemeral') && codexHome) {
  const sessDir = path.join(codexHome, 'sessions', '2026', '12', '12');
  fs.mkdirSync(sessDir, { recursive: true });
  const histPath = path.join(sessDir, sid + '.jsonl');
  fs.appendFileSync(histPath, JSON.stringify({ prompt, ts: Date.now() }) + '\\n', 'utf8');
  fs.writeFileSync(path.join(codexHome, 'state_5.sqlite'), 'mock-sqlite-session', 'utf8');
}

const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');

if (prompt.includes('FORCE_ERROR')) {
  emit({ type: 'thread.started', thread_id: sid });
  emit({ type: 'turn.started' });
  emit({ type: 'error', message: 'Reconnecting... 1/5 (transient)' });
  emit({ type: 'turn.failed', error: { message: 'mock upstream rejected request' } });
  process.exit(1);
}

if (prompt.includes('EDIT_TARGET_FILE')) {
  fs.writeFileSync(path.join(cwd, 'target.txt'), 'codex-edited\\n', 'utf8');
}

emit({ type: 'thread.started', thread_id: sid });
emit({ type: 'turn.started' });
emit({
  type: 'item.completed',
  item: { id: 'item_0', type: 'agent_message', text: 'Inspecting workspace...', phase: 'commentary' },
});
if (prompt.includes('RUN_SHELL')) {
  emit({
    type: 'item.started',
    item: { id: 'item_1', type: 'command_execution', command: 'cat target.txt', status: 'in_progress' },
  });
  emit({
    type: 'item.completed',
    item: {
      id: 'item_1',
      type: 'command_execution',
      command: 'cat target.txt',
      aggregated_output: 'original\\n',
      exit_code: 0,
      status: 'completed',
    },
  });
}
emit({
  type: 'item.completed',
  item: {
    id: 'item_2',
    type: 'agent_message',
    text: isResume ? 'CODEX_RESUMED_OK:' + resumeSid : 'CODEX_OK:' + model,
    phase: 'final_answer',
  },
});
emit({
  type: 'turn.completed',
  usage: {
    input_tokens: 1000,
    cached_input_tokens: 600,
    cache_write_input_tokens: 0,
    output_tokens: 45,
    reasoning_output_tokens: 12,
  },
});
`,
    { mode: 0o755 }
  );
  chmodSync(binPath, 0o755);
  return binPath;
}

function setupCodexEnv() {
  const root = makeTempDir('agy-codex-test-');
  const piDir = join(root, 'pi-agent');
  const cfgDir = join(root, 'agy-config');
  const codexHome = join(root, 'host-codex');
  const binDir = join(root, 'bin');
  const workDir = join(root, 'work');

  mkdirSync(piDir, { recursive: true });
  mkdirSync(cfgDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  // Host Pi models.json with magpie gateway models (for mirror rank testing)
  writeFileSync(
    join(piDir, 'models.json'),
    JSON.stringify({
      providers: {
        magpie: {
          baseUrl: 'http://127.0.0.1:3425/v1',
          models: [
            { id: 'khala/gpt-6.3-astra', name: 'GPT-6.3 Astra', contextWindow: 922000, reasoning: true },
            { id: 'zcode/GLM-5.4', name: 'GLM-5.4', contextWindow: 500000, reasoning: true },
          ],
        },
      },
    }),
    'utf8'
  );

  // Host ~/.codex/auth.json (ChatGPT OAuth)
  writeFileSync(
    join(codexHome, 'auth.json'),
    JSON.stringify({
      OPENAI_API_KEY: null,
      auth_mode: 'chatgpt',
      tokens: { access_token: 'mock-jwt-secret' },
    }),
    { mode: 0o600 }
  );

  // Host ~/.codex/models_cache.json
  writeFileSync(
    join(codexHome, 'models_cache.json'),
    JSON.stringify({
      models: [
        {
          slug: 'gpt-6-luna',
          display_name: 'GPT-6-Luna',
          visibility: 'list',
          context_window: 500000,
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }],
        },
        {
          slug: 'gpt-reserve',
          display_name: 'GPT-Reserve',
          visibility: 'hide',
          context_window: 272000,
          supported_reasoning_levels: [{ effort: 'medium' }],
        },
      ],
    }),
    'utf8'
  );

  // Host ~/.codex/magpie-desktop-models.json
  const magpieCatPath = join(codexHome, 'magpie-desktop-models.json');
  writeFileSync(
    magpieCatPath,
    JSON.stringify({
      models: [
        {
          slug: 'khala/gpt-6.3-astra',
          display_name: 'GPT-6.3 Astra',
          visibility: 'list',
          context_window: 922000,
          auto_compact_token_limit: 272000,
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }, { effort: 'max' }],
        },
        {
          slug: 'zcode/GLM-5.4',
          display_name: 'GLM-5.4',
          visibility: 'list',
          context_window: 500000,
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
        },
      ],
    }),
    'utf8'
  );

  // Host ~/.codex/config.toml with noisy host hooks/plugins/mcp_servers + magpie/custom providers
  writeFileSync(
    join(codexHome, 'config.toml'),
    [
      'suppress_unstable_features_warning = true',
      'openai_base_url = "http://127.0.0.1:3425/backend-api/codex"',
      `model_catalog_json = ${JSON.stringify(magpieCatPath)}`,
      '',
      '[mcp_servers.host_secret_mcp]',
      'url = "http://127.0.0.1:9999/mcp"',
      '',
      '[plugins."host-plugin@local"]',
      'enabled = true',
      '',
      '[model_providers.magpie]',
      'name = "magpie"',
      'base_url = "http://127.0.0.1:3425/v1"',
      'wire_api = "responses"',
      'experimental_bearer_token = "magpie-secret-token"',
      'http_headers = { "x-openai-actor-authorization" = "magpie" }',
      'requires_openai_auth = true',
      '',
      '[model_providers.other_prov]',
      'name = "other"',
      'base_url = "https://other.example.com/v1"',
      'experimental_bearer_token = "other-secret-must-be-pruned"',
      '',
    ].join('\n'),
    'utf8'
  );

  const mockBin = makeMockCodexCli(binDir);
  initGitWorkdir(workDir);

  process.env.AGY_PI_AGENT_DIR = piDir;
  process.env.AGY_PI_CONFIG_DIR = cfgDir;
  process.env.AGY_RELAY_CONFIG_DIR = cfgDir;
  process.env.AGY_PI_BIN = 'none';
  process.env.AGY_OPENCODE_BIN = 'none';
  process.env.AGY_ZCODE_BIN = 'none';
  process.env.AGY_CODEX_BIN = mockBin;
  process.env.AGY_RELAY_CODEX_BIN = mockBin;
  process.env.AGY_CODEX_HOME = codexHome;
  process.env.AGY_RELAY_CODEX_HOME = codexHome;

  return { root, piDir, cfgDir, codexHome, binDir, workDir, mockBin };
}

afterEach(() => {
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

describe('Codex harness adapter', () => {
  it('parses Codex model IDs and config.toml providers safely', () => {
    assert.deepEqual(parseCodexModelId('cx:openai/gpt-6-luna'), {
      provider: 'openai',
      rawModelId: 'gpt-6-luna',
      canonicalId: 'cx:openai/gpt-6-luna',
    });
    assert.deepEqual(parseCodexModelId('cx:magpie/khala/gpt-6.3-astra'), {
      provider: 'magpie',
      rawModelId: 'khala/gpt-6.3-astra',
      canonicalId: 'cx:magpie/khala/gpt-6.3-astra',
    });
    assert.equal(parseCodexModelId('invalid-no-slash'), null);

    const parsed = parseCodexConfigToml(`
openai_base_url = "http://127.0.0.1:3425/backend-api/codex" # comment
[model_providers.magpie]
name = "magpie"
base_url = "http://127.0.0.1:3425/v1"
wire_api = "responses"
experimental_bearer_token = "tok"
http_headers = { "x-actor" = "magpie" }
requires_openai_auth = true

[model_providers.zhipu.auth]
command = "/usr/bin/security"
args = ["find-generic-password", "-w"]
timeout_ms = 5000
`);
    assert.equal(parsed.topLevel.openai_base_url, 'http://127.0.0.1:3425/backend-api/codex');
    assert.equal(parsed.modelProviders.magpie.base_url, 'http://127.0.0.1:3425/v1');
    assert.deepEqual(parsed.modelProviders.magpie.http_headers, { 'x-actor': 'magpie' });
    assert.equal(parsed.modelProviders.zhipu.auth.command, '/usr/bin/security');
    assert.deepEqual(parsed.modelProviders.zhipu.auth.args, ['find-generic-password', '-w']);
  });

  it('discovers OpenAI and Magpie Codex models, prioritizes Codex for GPT models, and resolves selection', async () => {
    setupCodexEnv();
    const snapshot = getCatalogSnapshot({ force: true });
    assert.equal(snapshot.codex.installed, true);
    assert.equal(snapshot.codex.version, '0.177.3');

    const openaiLuna = snapshot.models.find((m) => m.id === 'cx:openai/gpt-6-luna');
    assert.ok(openaiLuna, 'should discover visible OpenAI model from models_cache.json');
    assert.equal(openaiLuna.harness, 'codex');
    assert.equal(openaiLuna.provider, 'openai');
    assert.equal(openaiLuna.authType, 'oauth');
    assert.equal(openaiLuna.isLocal, false);
    assert.equal(openaiLuna.isMirror, false);

    assert.equal(
      snapshot.models.find((m) => m.id === 'cx:openai/gpt-reserve'),
      undefined,
      'hidden visibility models should be filtered out'
    );

    // Same-origin local gateway GPT model prefers Codex over Pi; non-GPT model keeps Pi primary
    const cxAstra = snapshot.models.find((m) => m.id === 'cx:magpie/khala/gpt-6.3-astra');
    const piAstra = snapshot.models.find((m) => m.id === 'khala/gpt-6.3-astra');
    assert.ok(cxAstra && piAstra);
    assert.equal(cxAstra.contextWindow, 272000, 'should prefer effective auto_compact_token_limit over physical context_window');
    assert.equal(cxAstra.isMirror, false);
    assert.equal(piAstra.isMirror, true);
    assert.equal(piAstra.canonicalId, 'cx:magpie/khala/gpt-6.3-astra');

    const cxGlm = snapshot.models.find((m) => m.id === 'cx:magpie/zcode/GLM-5.4');
    const piGlm = snapshot.models.find((m) => m.id === 'zcode/GLM-5.4');
    assert.ok(cxGlm && piGlm);
    assert.equal(piGlm.isMirror, false);
    assert.equal(cxGlm.isMirror, true);
    assert.equal(cxGlm.canonicalId, 'zcode/GLM-5.4');

    const sel = resolveModelSelection(snapshot, { modelId: 'gpt-6-luna', harness: 'codex' });
    assert.equal(sel.id, 'cx:openai/gpt-6-luna');
    assert.equal(sel.harness, 'codex');
    assert.equal(sel.provider, 'openai');

    const fullState = await getFullState({ force: true });
    assert.equal(fullState.codex.installed, true);
    assert.equal(fullState.codex.version, '0.177.3');
  });

  it('builds strictly isolated config.toml (zero host hooks/plugins/MCP, pruned provider, bridge only)', () => {
    const { root, workDir, mockBin } = setupCodexEnv();
    const runtimeDir = join(root, 'run-iso');
    mkdirSync(runtimeDir, { recursive: true });

    const rt = prepareCodexRuntime({
      binary: mockBin,
      runtimeDir,
      execCwd: workDir,
      targetProvider: 'magpie',
      rawModelId: 'khala/gpt-6.3-astra',
      thinking: 'high',
      mode: 'worker',
      allowWrite: true,
      sandbox: 'seatbelt',
      bridge: {
        port: 43210,
        mcpConfig: {
          mcpServers: {
            exa: { url: 'http://127.0.0.1:43210/mcp/exa', headers: { 'x-agy-pi-bridge-token': 't1' } },
          },
        },
      },
      allowWeb: true,
      webMode: 'auto',
      systemPrompt: 'Follow worker rules.',
      atFiles: ['/tmp/mock-shot.png'],
      prompt: 'Do task',
    });

    const dashDashIdx = rt.args.indexOf('--');
    assert.ok(dashDashIdx > 0, 'must separate options from positional prompt with --');
    assert.equal(rt.args[dashDashIdx + 1], 'Do task');
    assert.ok(rt.args.indexOf('-i') > 0 && rt.args.indexOf('-i') < dashDashIdx);

    const cfg = readFileSync(join(rt.codexHome, 'config.toml'), 'utf8');
    assert.match(cfg, /model_provider = "magpie"/);
    assert.match(cfg, /requires_openai_auth = false/);
    assert.match(cfg, /hooks = false/);
    assert.match(cfg, /plugins = false/);
    assert.match(cfg, /memories = false/);
    assert.match(cfg, /apps = false/);
    assert.match(cfg, /project_doc_max_bytes = 0/);
    assert.match(cfg, /\[mcp_servers\.exa\]/);
    assert.doesNotMatch(cfg, /host_secret_mcp/);
    assert.doesNotMatch(cfg, /other-secret-must-be-pruned/);
    assert.equal(existsSync(join(rt.codexHome, 'auth.json')), false, 'magpie bearer provider should not copy host auth.json');
    assert.ok(rt.args.includes('--dangerously-bypass-approvals-and-sandbox'));

    const sb = buildSeatbeltProfile({
      harness: 'codex',
      execCwd: workDir,
      runDir: runtimeDir,
      piBinary: mockBin,
      sourceAgentDir: join(root, 'pi-agent'),
      allowCwdWrite: true,
      allowedLocalPorts: [3425],
      allowRemoteNetwork: false,
    });
    assert.match(sb, /host-codex/, 'host CODEX_HOME must be write-protected in Seatbelt');
  });

  it('parses Codex JSONL stream events accurately including cached tokens and transient reconnects', () => {
    assert.deepEqual(
      parseCodexEvent({ type: 'thread.started', thread_id: 'tid-1' }),
      { kind: 'thread_start', sessionId: 'tid-1' }
    );
    assert.deepEqual(
      parseCodexEvent({ type: 'error', message: 'Reconnecting... 2/5 (timeout)' }),
      { kind: 'activity', label: 'Reconnecting... 2/5 (timeout)' }
    );
    assert.deepEqual(
      parseCodexEvent({
        type: 'item.completed',
        item: { id: 'i1', type: 'command_execution', command: 'ls', exit_code: 1, status: 'failed' },
      }),
      {
        kind: 'tool_use',
        toolName: 'shell',
        args: { command: 'ls' },
        isError: true,
        errorMessage: 'exit code 1',
      }
    );
    assert.deepEqual(
      parseCodexEvent({
        type: 'turn.completed',
        usage: {
          input_tokens: 1500,
          cached_input_tokens: 1000,
          cache_write_input_tokens: 50,
          output_tokens: 120,
          reasoning_output_tokens: 30,
        },
      }),
      {
        kind: 'turn_end',
        stopReason: 'stop',
        usage: {
          input: 500,
          cacheRead: 1000,
          cacheWrite: 50,
          output: 120,
          reasoning: 30,
          contextUsed: 1500,
        },
        costUsd: null,
        costReported: false,
      }
    );
  });

  it('runs oneshot review & ping via Codex harness and records v2 usage ledger with subscription billing for OpenAI OAuth', async () => {
    const { workDir, binDir } = setupCodexEnv();

    const reviewRes = await runPiTask({
      mode: 'review',
      cwd: workDir,
      modelId: 'cx:openai/gpt-6-luna',
      thinking: 'low',
      prompt: 'Review RUN_SHELL please',
      sandbox: 'none',
    });
    assert.equal(reviewRes.ok, true);
    assert.equal(reviewRes.harness, 'codex');
    assert.equal(reviewRes.model, 'cx:openai/gpt-6-luna');
    assert.equal(reviewRes.finalText, 'CODEX_OK:gpt-6-luna');
    assert.equal(reviewRes.freshInputTokens, 400);
    assert.equal(reviewRes.cacheReadTokens, 600);
    assert.equal(reviewRes.outputTokens, 45);
    assert.equal(reviewRes.codexVersion, '0.177.3');

    const inspect = JSON.parse(readFileSync(join(binDir, 'last-inspect.json'), 'utf8'));
    assert.equal(inspect.hasAuthFile, true);
    assert.equal(inspect.hasPwdEnv, false);
    assert.equal(inspect.hasPiEnv, false);
    assert.doesNotMatch(inspect.cfgText, /openai_base_url/, 'OpenAI direct must not inherit host Magpie override');

    const summary = queryUsageSummary({ days: 7, includePing: true });
    assert.equal(summary.totals.runs, 1);
    assert.equal(summary.byModel[0].harness, 'codex');
    assert.equal(summary.byModel[0].provider, 'openai');
    assert.equal(summary.byModel[0].billingType, 'subscription');
    assert.equal(summary.byModel[0].costUsd, null);

    // Check cx:magpie identity inference
    const magpieId = inferModelIdentity({ model: 'cx:magpie/khala/gpt-6.3-astra' });
    assert.deepEqual(
      { harness: magpieId.harness, provider: magpieId.provider, channel: magpieId.channel },
      { harness: 'codex', provider: 'magpie', channel: 'khala' }
    );
    const ledgerEntry = buildUsageLedgerEntry({
      harness: 'codex',
      provider: 'magpie',
      model: 'khala/gpt-6.3-astra',
      rawMode: 'review',
      status: 'success',
      ok: true,
    });
    assert.equal(ledgerEntry.model, 'cx:magpie/khala/gpt-6.3-astra');
    assert.equal(ledgerEntry.channel, 'khala');
  });

  it('supports resumable Codex Worker lifecycle (run -> resume -> close) and cleans ephemeral secrets', async () => {
    const { workDir, binDir } = setupCodexEnv();

    const runRes = await runWorkerTask({
      action: 'run',
      cwd: workDir,
      preset: 'worker',
      modelId: 'cx:magpie/khala/gpt-6.3-astra',
      thinking: 'high',
      sandbox: 'none',
      web: 'off',
      prompt: 'EDIT_TARGET_FILE and summarize',
    });
    assert.equal(runRes.ok, true);
    assert.equal(runRes.harness, 'codex');
    assert.equal(runRes.codexSessionId, '01a26843-mock-7000-8000-000000000001');
    assert.equal(runRes.finalText, 'CODEX_OK:khala/gpt-6.3-astra');
    assert.equal(readFileSync(join(workDir, 'target.txt'), 'utf8'), 'codex-edited\n');

    // Ephemeral config.toml must be scrubbed after worker exits, while session stays intact for resume
    const jobDir = resolveJobDir(runRes.jobId);
    assert.equal(existsSync(join(jobDir, 'runtime', 'codex-home', 'config.toml')), false);
    assert.equal(existsSync(join(jobDir, 'runtime', 'codex-home', 'auth.json')), false);

    const detail = readJobDetail(runRes.jobId);
    assert.equal(detail.sessionExists, true);

    const resumeRes = await runWorkerTask({
      action: 'resume',
      jobId: runRes.jobId,
      sandbox: 'none',
      prompt: 'Continue follow-up',
    });
    assert.equal(resumeRes.ok, true);
    assert.equal(resumeRes.runSeq, 2);
    assert.equal(resumeRes.finalText, 'CODEX_RESUMED_OK:01a26843-mock-7000-8000-000000000001');

    const inspect = JSON.parse(readFileSync(join(binDir, 'last-inspect.json'), 'utf8'));
    assert.equal(inspect.isResume, true);
    assert.equal(inspect.resumeSid, '01a26843-mock-7000-8000-000000000001');

    const closed = closeJob(runRes.jobId);
    assert.equal(closed.ok, true);
    assert.equal(closed.status, 'closed');
    assert.equal(existsSync(join(jobDir, 'runtime', 'codex-home')), false);
  });

  it('surfaces turn.failed errors without treating transient Reconnecting logs as final success', async () => {
    const { workDir } = setupCodexEnv();
    await assert.rejects(
      () =>
        runPiTask({
          mode: 'review',
          cwd: workDir,
          modelId: 'cx:magpie/khala/gpt-6.3-astra',
          sandbox: 'none',
          prompt: 'FORCE_ERROR',
        }),
      /mock upstream rejected request/
    );
  });
});
