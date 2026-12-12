import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildSeatbeltProfile,
  pickMinimalPingThinking,
  reapDeadRuns,
  runBenchMatrix,
  runPiTask,
} from '../core/runner.mjs';

const CLI_BIN = resolve(dirname(fileURLToPath(import.meta.url)), '../bin/agy-pi.mjs');

function writeFakePiScript(scriptPath) {
  const script = `#!/usr/bin/env node
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const modelIdx = args.indexOf('--model');
const model = modelIdx >= 0 ? args[modelIdx + 1] : 'unknown';
const thinkingIdx = args.indexOf('--thinking');
const thinking = thinkingIdx >= 0 ? args[thinkingIdx + 1] : null;
const dashDash = args.indexOf('--');
const prompt = dashDash >= 0 ? args.slice(dashDash + 1).join(' ') : '';

if (prompt.includes('TRIGGER_HANG')) {
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
  setInterval(() => {}, 10000);
  // keep sleeper referenced
  sleeper.on('exit', () => {});
} else if (prompt.includes('TRIGGER_FAIL') || model === 'channel-a/fail-model') {
  process.stderr.write('simulated provider failure\\n');
  process.exit(2);
} else if (prompt.includes('TRIGGER_ERROR_EXIT0')) {
  process.stdout.write(JSON.stringify({
    type: 'message_end',
    message: {
      role: 'assistant',
      provider: 'magpie',
      model,
      thinkingLevel: thinking,
      stopReason: 'toolUse',
      content: [{ type: 'text', text: 'checking files...' }],
      usage: { input: 500, cacheRead: 100, output: 20, cost: { total: 0.001 } },
    },
  }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'error', message: 'upstream stream aborted' }) + '\\n');
  process.exit(0);
} else if (prompt.includes('TRIGGER_INTERMEDIATE_THEN_EMPTY')) {
  process.stdout.write(JSON.stringify({
    type: 'message_end',
    message: {
      role: 'assistant',
      provider: 'magpie',
      model,
      thinkingLevel: thinking,
      stopReason: 'toolUse',
      content: [{ type: 'text', text: 'Reading files...' }],
      usage: { input: 400, cacheRead: 50, output: 15, cost: { total: 0.0008 } },
    },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'message_end',
    message: {
      role: 'assistant',
      provider: 'magpie',
      model,
      thinkingLevel: thinking,
      stopReason: 'stop',
      content: [],
      usage: { input: 300, cacheRead: 200, output: 0, cost: { total: 0.0005 } },
    },
  }) + '\\n');
  process.exit(0);
} else {
  const agentDir = process.env.PI_CODING_AGENT_DIR || '';
  const settingsPath = join(agentDir, 'settings.json');
  const settings = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, 'utf8')) : null;
  const authPath = join(agentDir, 'auth.json');
  const modelsPath = join(agentDir, 'models.json');
  const authLstat = existsSync(authPath) ? lstatSync(authPath) : null;
  const modelsLstat = existsSync(modelsPath) ? lstatSync(modelsPath) : null;
  const authSymlink = authLstat ? authLstat.isSymbolicLink() : false;
  const modelsSymlink = modelsLstat ? modelsLstat.isSymbolicLink() : false;
  const authMode = authLstat ? authLstat.mode & 0o777 : null;
  const modelsMode = modelsLstat ? modelsLstat.mode & 0o777 : null;
  const modelsJson = existsSync(modelsPath) ? JSON.parse(readFileSync(modelsPath, 'utf8')) : null;
  const agentsDirPath = join(agentDir, 'agents');
  const agentsDirEmpty = existsSync(agentsDirPath) && readdirSync(agentsDirPath).length === 0;
  const subagentsCfgPath = join(agentDir, 'subagents-lite.json');
  const subagentsLiteConfig = existsSync(subagentsCfgPath)
    ? JSON.parse(readFileSync(subagentsCfgPath, 'utf8'))
    : null;
  const firstPathEntry = (process.env.PATH || '').split(delimiter)[0] || '';
  const pythonShimPath = firstPathEntry ? join(firstPathEntry, 'python') : '';
  const pythonShimExists = Boolean(pythonShimPath && existsSync(pythonShimPath));

  const tryRead = (target) => {
    try {
      return { ok: true, content: readFileSync(target, 'utf8') };
    } catch (err) {
      return { ok: false, code: err?.code || String(err) };
    }
  };

  const tryListDir = (target) => {
    try {
      return { ok: true, count: readdirSync(target).length };
    } catch (err) {
      return { ok: false, code: err?.code || String(err) };
    }
  };

  const tryWriteRead = (dirPath, fileName, text) => {
    try {
      const full = join(dirPath, fileName);
      writeFileSync(full, text);
      return { ok: true, content: readFileSync(full, 'utf8'), path: full };
    } catch (err) {
      return { ok: false, code: err?.code || String(err) };
    }
  };

  let probe = null;
  if (prompt.includes('TRIGGER_PROBE:')) {
    const payload = prompt.slice(prompt.indexOf('TRIGGER_PROBE:') + 'TRIGGER_PROBE:'.length);
    const req = JSON.parse(payload);
    let pythonTempdir = null;
    if (req.checkPythonTemp && pythonShimExists) {
      const py = spawnSync(pythonShimPath, ['-c', 'import tempfile; print(tempfile.gettempdir())'], {
        encoding: 'utf8',
      });
      pythonTempdir = { status: py.status, stdout: (py.stdout || '').trim(), stderr: (py.stderr || '').trim() };
    }
    probe = {
      modelsReadable: Boolean(modelsJson?.providers?.magpie?.baseUrl),
      homeList: req.homeDir ? tryListDir(req.homeDir) : null,
      hostTmpList: req.hostTmpDir ? tryListDir(req.hostTmpDir) : null,
      deniedFile: req.deniedFile ? tryRead(req.deniedFile) : null,
      allowedFile: req.allowedFile ? tryRead(req.allowedFile) : null,
      envHome: process.env.HOME || null,
      envTmpdir: process.env.TMPDIR || null,
      runDirReal: realpathSync(join(agentDir, '..')),
      envHomeWritable: process.env.HOME ? tryWriteRead(process.env.HOME, 'probe-home.txt', 'home-ok\\n') : null,
      envTmpWritable: process.env.TMPDIR ? tryWriteRead(process.env.TMPDIR, 'probe-tmp.txt', 'tmp-ok\\n') : null,
      pythonTempdir,
    };
  }

  if (prompt.includes('TRIGGER_EDIT')) {
    writeFileSync(join(process.cwd(), 'hello.txt'), 'updated content\\n');
    writeFileSync(join(process.cwd(), 'added.txt'), 'brand new file\\n');
  }

  if (prompt.includes('TRIGGER_DELAY')) {
    const delayMs = 120;
    const end = Date.now() + delayMs;
    while (Date.now() < end) {}
  }

  const meta = {
    args,
    cwd: process.cwd(),
    env: {
      NO_PROXY: process.env.NO_PROXY,
      no_proxy: process.env.no_proxy,
      SECRET_LEAK: process.env.SUPER_SECRET_TOKEN || null,
      PI_CODING_AGENT_DIR: agentDir,
      PATH_HEAD: firstPathEntry,
    },
    authSymlink,
    modelsSymlink,
    authMode,
    modelsMode,
    modelsBaseUrl: modelsJson?.providers?.magpie?.baseUrl || null,
    modelBaseUrls: Array.isArray(modelsJson?.providers?.magpie?.models)
      ? Object.fromEntries(
          modelsJson.providers.magpie.models
            .filter((m) => m && typeof m === 'object' && 'baseUrl' in m)
            .map((m) => [m.id, m.baseUrl])
        )
      : {},
    agentsDirEmpty,
    subagentsLiteConfig,
    pythonShimExists,
    settings,
    probe,
  };

  if (prompt.includes('TRIGGER_BREAK_GIT_IN_EDIT')) {
    const gitDir = join(process.cwd(), '.git');
    if (existsSync(gitDir)) {
      spawnSync('rm', ['-rf', gitDir]);
    }
  }

  const emitCacheWrite = prompt.includes('TRIGGER_CACHE_WRITE');
  const emitSubagents = prompt.includes('TRIGGER_SUBAGENT');

  // Emit two assistant turns + one compaction event to verify aggregation
  const turn1 = {
    type: 'message_end',
    message: {
      role: 'assistant',
      provider: 'magpie',
      model,
      thinkingLevel: thinking,
      stopReason: 'toolUse',
      content: [{ type: 'text', text: 'inspecting...' }],
      usage: {
        input: 1000,
        cacheRead: 200,
        ...(emitCacheWrite ? { cacheWrite: 300 } : {}),
        output: 50,
        cost: { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: emitCacheWrite ? 0.0005 : 0, total: emitCacheWrite ? 0.0036 : 0.0031 },
      },
    },
  };
  const compact = { type: 'auto_compaction_end' };
  const turn2 = {
    type: 'message_end',
    message: {
      role: 'assistant',
      provider: 'magpie',
      model,
      thinkingLevel: thinking,
      stopReason: 'stop',
      content: [
        { type: 'thinking', thinking: 'internal' },
        { type: 'text', text: prompt.includes('PONG') ? 'PONG' : JSON.stringify(meta) },
      ],
      usage: {
        input: 400,
        cacheRead: 1500,
        ...(emitCacheWrite ? { cacheWrite: 150 } : {}),
        output: 80,
        cost: { input: 0.0004, output: 0.0032, cacheRead: 0.0002, cacheWrite: emitCacheWrite ? 0.0002 : 0, total: emitCacheWrite ? 0.004 : 0.0038 },
      },
    },
  };
  const agentEnd = { type: 'agent_end', messages: [turn1.message, turn2.message], willRetry: false };

  process.stdout.write(JSON.stringify({ type: 'session', version: 3 }) + '\\n');
  process.stdout.write(JSON.stringify(turn1) + '\\n');
  if (emitSubagents) {
    // Foreground Agent tool completion with stats
    process.stdout.write(JSON.stringify({
      type: 'tool_execution_end',
      toolCallId: 'tc-fg-1',
      toolName: 'Agent',
      isError: false,
      result: {
        content: [{ type: 'text', text: 'subagent done' }],
        details: {
          type: 'Explore',
          description: 'scan files',
          turnCount: 2,
          input: 300,
          output: 120,
          cacheRead: 50,
          cacheWrite: 25,
          cost: 0.0015,
        },
      },
    }) + '\\n');
    // Background Agent launch (no stats yet — must NOT be counted)
    process.stdout.write(JSON.stringify({
      type: 'tool_execution_end',
      toolCallId: 'tc-bg-1',
      toolName: 'Agent',
      isError: false,
      result: {
        content: [{ type: 'text', text: '[Agent running]' }],
        details: {
          type: 'Explore',
          description: 'bg scan',
          agentId: 'abc12345',
          status: 'running',
        },
      },
    }) + '\\n');
    // Background Agent completion nudge (with stats — counted once)
    process.stdout.write(JSON.stringify({
      type: 'message_end',
      message: {
        role: 'custom',
        customType: 'subagent-result',
        content: 'bg done',
        details: {
          type: 'Explore',
          description: 'bg scan',
          status: 'completed',
          turnCount: 1,
          input: 100,
          output: 40,
          cost: 0.0005,
        },
      },
    }) + '\\n');
  }
  process.stdout.write(JSON.stringify(compact) + '\\n');
  process.stdout.write(JSON.stringify(turn2) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'turn_end', message: turn2.message, toolResults: [] }) + '\\n');
  process.stdout.write(JSON.stringify(agentEnd) + '\\n');
}
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
}

describe('core/runner.mjs', () => {
  let rootDir;
  let agentDir;
  let configDir;
  let tmpRoot;
  let fakeBin;
  let savedEnv;

  beforeEach(() => {
    savedEnv = {
      AGY_PI_AGENT_DIR: process.env.AGY_PI_AGENT_DIR,
      AGY_PI_CONFIG_DIR: process.env.AGY_PI_CONFIG_DIR,
      AGY_PI_BIN: process.env.AGY_PI_BIN,
      AGY_OPENCODE_BIN: process.env.AGY_OPENCODE_BIN,
      AGY_ZCODE_BIN: process.env.AGY_ZCODE_BIN,
      SUPER_SECRET_TOKEN: process.env.SUPER_SECRET_TOKEN,
    };

    rootDir = mkdtempSync(join(tmpdir(), 'agy-pi-runner-test-'));
    agentDir = join(rootDir, 'pi-agent');
    configDir = join(rootDir, 'config');
    tmpRoot = join(rootDir, 'runs');
    mkdirSync(join(agentDir, 'install'), { recursive: true });
    mkdirSync(configDir, { recursive: true });
    mkdirSync(tmpRoot, { recursive: true });

    fakeBin = join(rootDir, 'fake-pi.mjs');
    writeFakePiScript(fakeBin);

    writeFileSync(join(agentDir, 'auth.json'), JSON.stringify({ magpie: { token: 'local' } }));
    writeFileSync(
      join(agentDir, 'models.json'),
      JSON.stringify({
        providers: {
          magpie: {
            baseUrl: 'http://127.0.0.1:3425/v1',
            models: [
              {
                id: 'channel-a/model-pro',
                name: 'Model Pro',
                contextWindow: 256000,
                maxTokens: 128000,
                cost: { input: 2, output: 10 },
                reasoning: true,
                thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
              },
              {
                id: 'channel-b/model-long',
                name: 'Model Long',
                contextWindow: 512000,
                cost: { input: 1, output: 4 },
                reasoning: true,
                thinkingLevelMap: { low: 'low', high: 'high', max: 'max' },
              },
              {
                id: 'free/smoke-model',
                name: 'Smoke Free',
                contextWindow: 128000,
                cost: { input: 0, output: 0 },
                reasoning: true,
                thinkingLevelMap: { low: 'low', high: 'high' },
              },
              {
                id: 'channel-a/fail-model',
                name: 'Fail Model',
                contextWindow: 128000,
                cost: { input: 1, output: 2 },
                reasoning: true,
                thinkingLevelMap: { high: 'high' },
              },
            ],
          },
        },
      })
    );
    writeFileSync(
      join(configDir, 'profiles.json'),
      JSON.stringify({
        defaultReviewer: 'channel-a/model-pro',
        models: {
          'channel-a/model-pro': { enabled: true, thinking: 'high', roles: ['Review'] },
          'channel-b/model-long': { enabled: true, thinking: 'max', roles: ['Long'] },
          'free/smoke-model': { enabled: true, thinking: 'low', roles: ['Smoke'] },
          'channel-a/fail-model': { enabled: true, thinking: 'high', roles: [] },
        },
      })
    );

    process.env.AGY_PI_AGENT_DIR = agentDir;
    process.env.AGY_PI_CONFIG_DIR = configDir;
    process.env.AGY_PI_BIN = fakeBin;
    process.env.AGY_OPENCODE_BIN = 'none';
    process.env.AGY_ZCODE_BIN = 'none';
    process.env.SUPER_SECRET_TOKEN = 'must-not-leak';
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('reaps dead run directories while keeping live run directories', () => {
    const deadDir = join(tmpRoot, 'run-1-dead');
    const aliveDir = join(tmpRoot, 'run-2-alive');
    mkdirSync(deadDir, { recursive: true });
    mkdirSync(aliveDir, { recursive: true });

    // Spawn a short-lived process to get a guaranteed-dead PID
    const finished = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    writeFileSync(join(deadDir, 'pid'), `${finished.pid}\n`);
    writeFileSync(join(aliveDir, 'pid'), `${process.pid}\n`);

    const stats = reapDeadRuns(tmpRoot);
    assert.equal(stats.reaped, 1);
    assert.equal(stats.remaining, 1);
    assert.equal(existsSync(deadDir), false);
    assert.equal(existsSync(aliveDir), true);
  });

  it('runs ping mode with auto-selected free model, scrubbed env, and aggregates telemetry', async () => {
    const res = await runPiTask({ mode: 'ping', tmpRoot });
    assert.equal(res.ok, true);
    assert.equal(res.actualProvider, 'magpie');
    assert.equal(res.actualModel, 'free/smoke-model');
    assert.equal(res.actualThinking, 'low');
    assert.equal(res.stopReason, 'stop');
    assert.equal(res.turns, 2);
    assert.equal(res.peakContextTokens, 1900); // max(1000+200, 400+1500)
    assert.equal(res.freshInputTokens, 1400);
    assert.equal(res.cacheReadTokens, 1700);
    assert.equal(res.outputTokens, 130);
    assert.equal(res.compactions, 1);
    assert.equal(res.costUsd, 0.0069);
    assert.equal(res.finalText, 'PONG');
    assert.deepEqual(readdirSync(tmpRoot), []);

    // Minimal ping thinking helper selects the lowest supported effort
    assert.equal(pickMinimalPingThinking(['high', 'max', 'low']), 'low');
    assert.equal(pickMinimalPingThinking(['low', 'minimal', 'off']), 'off');
    assert.equal(pickMinimalPingThinking(['high', 'xhigh', 'minimal']), 'minimal');
    assert.equal(pickMinimalPingThinking([]), null);

    // Pinging a model configured at high/max defaults down to its lowest supported thinking
    const hiModelPing = await runPiTask({ mode: 'ping', modelId: 'channel-a/model-pro', tmpRoot });
    assert.equal(hiModelPing.ok, true);
    assert.equal(hiModelPing.actualThinking, 'low');
  });

  it('runs review mode with read-only tools, env scrubbing, copied auth/models, and @files', async () => {
    const res = await runPiTask({
      mode: 'review',
      prompt: 'Inspect design',
      cwd: rootDir,
      atFiles: ['brief.md', '@notes.md'],
      allowContextFiles: false,
      allowImages: true,
      tmpRoot,
    });

    const meta = JSON.parse(res.finalText);
    assert.equal(res.actualModel, 'channel-a/model-pro');
    assert.equal(res.actualThinking, 'high');
    assert.equal(res.cacheWriteTokens, 0);
    assert.equal(res.subagentsMode, 'off');
    assert.equal(res.subagentRuns, 0);
    assert.equal(meta.env.NO_PROXY, '127.0.0.1,localhost');
    assert.equal(meta.env.no_proxy, '127.0.0.1,localhost');
    assert.equal(meta.env.SECRET_LEAK, null);
    assert.equal(meta.authSymlink, false);
    assert.equal(meta.modelsSymlink, false);
    assert.equal(meta.authMode, 0o600);
    assert.equal(meta.modelsMode, 0o600);
    assert.equal(meta.agentsDirEmpty, true);
    assert.equal(meta.settings.enableInstallTelemetry, false);
    assert.equal(meta.settings.defaultProjectTrust, 'never');
    assert.equal(meta.settings.images.blockImages, false);
    assert.deepEqual(meta.settings.defaultTools, ['read', 'grep', 'find', 'ls']);
    assert.ok(meta.args.includes('--tools'));
    assert.equal(meta.args[meta.args.indexOf('--tools') + 1], 'read,grep,find,ls');
    assert.ok(meta.args.includes('--no-context-files'));
    assert.ok(meta.args.includes('@brief.md'));
    assert.ok(meta.args.includes('@notes.md'));
    assert.deepEqual(readdirSync(tmpRoot), []);
  });

  it('runs bench mode in isolated workspace, excludes .git/node_modules, and captures edit git diff', async () => {
    const taskDir = join(rootDir, 'task-fixture');
    mkdirSync(join(taskDir, '.git'), { recursive: true });
    mkdirSync(join(taskDir, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(taskDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(taskDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
    writeFileSync(join(taskDir, 'hello.txt'), 'original content\n');

    // Review bench
    const reviewRes = await runPiTask({
      mode: 'bench',
      benchKind: 'review',
      taskDir,
      prompt: 'Audit this repo',
      tmpRoot,
    });
    const reviewMeta = JSON.parse(reviewRes.finalText);
    assert.ok(reviewMeta.args.includes('--no-context-files'));
    assert.equal(reviewMeta.args[reviewMeta.args.indexOf('--tools') + 1], 'read,grep,find,ls');
    assert.equal(reviewRes.diff, undefined);

    // Edit bench
    const editRes = await runPiTask({
      mode: 'bench',
      benchKind: 'edit',
      taskDir,
      prompt: 'TRIGGER_EDIT apply fix',
      tmpRoot,
    });
    const editMeta = JSON.parse(editRes.finalText);
    assert.equal(
      editMeta.args[editMeta.args.indexOf('--tools') + 1],
      'read,bash,edit,write,grep,find,ls'
    );
    assert.match(editRes.diff, /original content/);
    assert.match(editRes.diff, /updated content/);
    assert.match(editRes.diff, /brand new file/);

    // Original taskDir must remain unmodified
    assert.equal(readFileSync(join(taskDir, 'hello.txt'), 'utf8'), 'original content\n');
    assert.equal(existsSync(join(taskDir, 'added.txt')), false);
    assert.deepEqual(readdirSync(tmpRoot), []);
  });

  it('kills process group on timeout and removes run directory', async () => {
    await assert.rejects(
      () =>
        runPiTask({
          mode: 'review',
          prompt: 'TRIGGER_HANG forever',
          timeoutSec: 0.3,
          tmpRoot,
        }),
      (err) => err.code === 'ETIMEDOUT'
    );
    assert.deepEqual(readdirSync(tmpRoot), []);
  });

  it('runs bench matrix with bounded concurrency, preserving order and isolating failures', async () => {
    const taskDir = join(rootDir, 'matrix-fixture');
    mkdirSync(taskDir, { recursive: true });
    writeFileSync(join(taskDir, 'sample.txt'), 'data\n');

    const modelIds = [
      'channel-a/model-pro',
      'channel-a/fail-model',
      'channel-b/model-long',
      'free/smoke-model',
    ];

    const results = await runBenchMatrix({
      taskDir,
      benchKind: 'review',
      modelIds,
      concurrency: 2,
      prompt: 'TRIGGER_DELAY benchmark check',
      tmpRoot,
    });

    assert.equal(results.length, 4);
    assert.deepEqual(
      results.map((r) => r.requestedModel),
      modelIds
    );
    assert.equal(results[0].ok, true);
    assert.equal(results[1].ok, false);
    assert.match(results[1].error, /simulated provider failure/);
    assert.equal(results[2].ok, true);
    assert.equal(results[3].ok, true);
    assert.deepEqual(readdirSync(tmpRoot), []);
  });

  it('injects distinct thinkingBudgets for xhigh and max while passing --thinking', async () => {
    const xhighRes = await runPiTask({
      mode: 'review',
      modelId: 'channel-a/model-pro',
      thinking: 'xhigh',
      prompt: 'Check xhigh budget',
      cwd: rootDir,
      tmpRoot,
    });
    const xhighMeta = JSON.parse(xhighRes.finalText);
    assert.equal(xhighMeta.args[xhighMeta.args.indexOf('--thinking') + 1], 'xhigh');
    assert.equal(xhighMeta.settings.thinkingBudgets.high, 32768);

    const maxRes = await runPiTask({
      mode: 'review',
      modelId: 'channel-b/model-long',
      thinking: 'max',
      prompt: 'Check max budget',
      cwd: rootDir,
      tmpRoot,
    });
    const maxMeta = JSON.parse(maxRes.finalText);
    assert.equal(maxMeta.args[maxMeta.args.indexOf('--thinking') + 1], 'max');
    assert.equal(maxMeta.settings.thinkingBudgets.high, 65536);
    assert.deepEqual(readdirSync(tmpRoot), []);
  });

  it('accumulates cacheWriteTokens and reports piVersion and python shim', async () => {
    writeFileSync(join(agentDir, 'install', 'current-version'), '0.87.1\n');
    const res = await runPiTask({
      mode: 'review',
      prompt: 'TRIGGER_CACHE_WRITE measure tokens',
      cwd: rootDir,
      tmpRoot,
    });
    assert.equal(res.piVersion, '0.87.1');
    assert.equal(res.freshInputTokens, 1400);
    assert.equal(res.cacheReadTokens, 1700);
    assert.equal(res.cacheWriteTokens, 450);
    assert.equal(res.peakContextTokens, 2050); // max(1000+200+300, 400+1500+150)
    assert.equal(res.outputTokens, 130);
    assert.equal(res.costUsd, 0.0076);
    assert.equal(res.subagentsMode, 'off');
    assert.equal(res.subagentRuns, 0);

    const meta = JSON.parse(res.finalText);
    const hasPython3 = spawnSync('which', ['python3']).status === 0;
    if (hasPython3) {
      assert.equal(meta.pythonShimExists, true);
      assert.match(meta.env.PATH_HEAD, /\/bin$/);
    }
    assert.deepEqual(readdirSync(tmpRoot), []);
  });

  it('runs exec mode in-place inside cwd with configurable tools and context-files defaults', async () => {
    await assert.rejects(
      () => runPiTask({ mode: 'exec', prompt: 'missing cwd', tmpRoot }),
      /cwd is required for exec mode/
    );

    const execDir = join(rootDir, 'exec-workdir');
    mkdirSync(execDir, { recursive: true });
    writeFileSync(join(execDir, 'hello.txt'), 'original\n');

    const editRes = await runPiTask({
      mode: 'exec',
      cwd: execDir,
      tools: 'read,bash,edit,write',
      prompt: 'TRIGGER_EDIT apply in-place',
      tmpRoot,
    });
    const editMeta = JSON.parse(editRes.finalText);
    assert.equal(editRes.mode, 'exec');
    assert.equal(editMeta.args[editMeta.args.indexOf('--tools') + 1], 'read,bash,edit,write');
    assert.ok(editMeta.args.includes('--no-context-files'));
    assert.equal(readFileSync(join(execDir, 'hello.txt'), 'utf8'), 'updated content\n');
    assert.equal(readFileSync(join(execDir, 'added.txt'), 'utf8'), 'brand new file\n');

    const noToolsRes = await runPiTask({
      mode: 'exec',
      cwd: execDir,
      tools: 'none',
      allowContextFiles: true,
      prompt: 'Pure reasoning',
      tmpRoot,
    });
    const noToolsMeta = JSON.parse(noToolsRes.finalText);
    assert.ok(noToolsMeta.args.includes('--no-tools'));
    assert.equal(noToolsMeta.args.includes('--tools'), false);
    assert.equal(noToolsMeta.args.includes('--no-context-files'), false);
    assert.deepEqual(noToolsMeta.settings.defaultTools, []);
    assert.deepEqual(readdirSync(tmpRoot), []);
  });

  it('rewrites provider-level and model-level baseUrl in copied models.json without mutating source', async () => {
    const execDir = join(rootDir, 'baseurl-workdir');
    mkdirSync(execDir, { recursive: true });

    const modelsPath = join(agentDir, 'models.json');
    const origModels = JSON.parse(readFileSync(modelsPath, 'utf8'));
    origModels.providers.magpie.models.push({
      id: 'zcode/GLM-5.4',
      name: 'GLM 5.4',
      api: 'anthropic-messages',
      baseUrl: 'http://127.0.0.1:3425',
      contextWindow: 200000,
      cost: { input: 1, output: 4 },
      reasoning: true,
      thinkingLevelMap: { high: 'high' },
    });
    writeFileSync(modelsPath, JSON.stringify(origModels));

    const res = await runPiTask({
      mode: 'exec',
      cwd: execDir,
      baseUrl: 'http://127.0.0.1:49999/v1',
      prompt: 'Check rewritten baseUrl',
      tmpRoot,
    });
    const meta = JSON.parse(res.finalText);
    assert.equal(meta.modelsSymlink, false);
    assert.equal(meta.modelsMode, 0o600);
    assert.equal(meta.modelsBaseUrl, 'http://127.0.0.1:49999/v1');
    assert.deepEqual(meta.modelBaseUrls, { 'zcode/GLM-5.4': 'http://127.0.0.1:49999/v1' });

    const srcModels = JSON.parse(readFileSync(modelsPath, 'utf8'));
    assert.equal(srcModels.providers.magpie.baseUrl, 'http://127.0.0.1:3425/v1');
    assert.equal(
      srcModels.providers.magpie.models.find((m) => m.id === 'zcode/GLM-5.4')?.baseUrl,
      'http://127.0.0.1:3425'
    );
    assert.deepEqual(readdirSync(tmpRoot), []);
  });

  it('generates macOS Seatbelt profile with denyRoots, metadata ancestors, read carve-outs, and network rules', () => {
    const denyA = join(rootDir, 'deny-home');
    const allowFile = join(denyA, 'allowed.txt');
    const execCwd = join(rootDir, 'cwd');
    const runDir = join(rootDir, 'run-1');
    const fakeNodeUnderDeny = join(denyA, 'nvm', 'v22', 'bin', 'node');
    mkdirSync(dirname(fakeNodeUnderDeny), { recursive: true });
    mkdirSync(execCwd, { recursive: true });
    mkdirSync(runDir, { recursive: true });
    writeFileSync(allowFile, 'ok\n');
    writeFileSync(fakeNodeUnderDeny, '');

    const profile = buildSeatbeltProfile({
      denyRoots: [denyA, denyA],
      allowReadFiles: [allowFile],
      execCwd,
      runDir,
      piBinary: fakeBin,
      sourceAgentDir: agentDir,
      nodeExecPath: fakeNodeUnderDeny,
      subagents: 'self',
    });

    assert.ok(profile.startsWith('(version 1)\n(allow default)\n'));
    assert.match(profile, /\(deny file-read\* file-write\* \(subpath ".*deny-home"\)\)/);
    assert.match(profile, /\(allow file-read-metadata /);
    assert.match(profile, /\(allow file-read\* /);
    assert.match(profile, /install"\)/);
    assert.match(profile, /nvm\/v22"\)/);
    assert.match(profile, /npm"\)/);
    assert.match(profile, /allowed\.txt"\)/);
    assert.match(profile, /\(allow file-read\* file-write\* \(subpath ".*cwd"\) \(subpath ".*run-1"\)\)/);
    assert.ok(profile.includes('(deny network-outbound)'));
    assert.ok(profile.includes('(allow network-outbound (remote ip "localhost:*"))'));
    assert.ok(profile.includes('(allow network-outbound (remote unix-socket))'));

    const noNpmProfile = buildSeatbeltProfile({
      denyRoots: [denyA],
      execCwd,
      runDir,
      piBinary: fakeBin,
      sourceAgentDir: agentDir,
      nodeExecPath: '/usr/local/bin/node',
      subagents: 'off',
    });
    assert.equal(noNpmProfile.includes('npm")'), false);
    assert.equal(noNpmProfile.includes('(subpath "/usr/local")'), false);
  });

  it(
    'enforces real macOS Seatbelt denying host $HOME and $TMPDIR while isolating HOME/TMPDIR inside runDir',
    { skip: process.platform !== 'darwin' },
    async () => {
      const execDir = join(rootDir, 'seatbelt-cwd');
      const secretDir = join(rootDir, 'seatbelt-secret');
      mkdirSync(execDir, { recursive: true });
      mkdirSync(secretDir, { recursive: true });
      const deniedFile = join(secretDir, 'blocked.txt');
      const allowedFile = join(secretDir, 'allowed.txt');
      writeFileSync(deniedFile, 'secret-data\n');
      writeFileSync(allowedFile, 'allowed-data\n');

      const hostHome = homedir();
      const hostTmp = tmpdir();
      const probeReq = JSON.stringify({
        homeDir: hostHome,
        hostTmpDir: hostTmp,
        deniedFile,
        allowedFile,
        checkPythonTemp: true,
      });

      const res = await runPiTask({
        mode: 'exec',
        cwd: execDir,
        sandbox: 'seatbelt',
        denyRoots: [hostHome, hostTmp, '/private/tmp', '/private/var/tmp', secretDir],
        allowReadFiles: [allowedFile],
        baseUrl: 'http://127.0.0.1:45555/v1',
        prompt: `TRIGGER_EDIT TRIGGER_PROBE:${probeReq}`,
        tmpRoot,
      });

      const meta = JSON.parse(res.finalText);
      assert.equal(meta.modelsBaseUrl, 'http://127.0.0.1:45555/v1');
      assert.equal(meta.probe.modelsReadable, true);
      assert.equal(meta.probe.homeList.ok, false);
      assert.match(meta.probe.homeList.code, /EPERM|EACCES/);
      assert.equal(meta.probe.hostTmpList.ok, false);
      assert.match(meta.probe.hostTmpList.code, /EPERM|EACCES/);
      assert.equal(meta.probe.deniedFile.ok, false);
      assert.match(meta.probe.deniedFile.code, /EPERM|EACCES/);
      assert.equal(meta.probe.allowedFile.ok, true);
      assert.equal(meta.probe.allowedFile.content, 'allowed-data\n');
      assert.equal(meta.probe.envHome, join(meta.probe.runDirReal, 'home'));
      assert.equal(meta.probe.envTmpdir, join(meta.probe.runDirReal, 'tmp'));
      assert.notEqual(meta.probe.envHome, hostHome);
      assert.notEqual(meta.probe.envTmpdir, hostTmp);
      assert.equal(meta.probe.envHomeWritable.ok, true);
      assert.equal(meta.probe.envHomeWritable.content, 'home-ok\n');
      assert.equal(meta.probe.envTmpWritable.ok, true);
      assert.equal(meta.probe.envTmpWritable.content, 'tmp-ok\n');
      if (meta.probe.pythonTempdir) {
        assert.equal(meta.probe.pythonTempdir.status, 0, meta.probe.pythonTempdir.stderr);
        assert.equal(meta.probe.pythonTempdir.stdout, join(meta.probe.runDirReal, 'tmp'));
      }
      assert.equal(readFileSync(join(execDir, 'hello.txt'), 'utf8'), 'updated content\n');
      assert.deepEqual(readdirSync(tmpRoot), []);
    }
  );

  it('configures --subagents self with subagents-lite.json and rolls up subagent tokens and cost', async () => {
    const execDir = join(rootDir, 'subagent-cwd');
    mkdirSync(execDir, { recursive: true });

    // Missing pi-subagents-lite must fail fast
    await assert.rejects(
      () =>
        runPiTask({
          mode: 'exec',
          cwd: execDir,
          subagents: 'self',
          prompt: 'Should fail without extension',
          tmpRoot,
        }),
      /pi-subagents-lite entry not found/
    );

    const extEntry = join(agentDir, 'npm', 'node_modules', 'pi-subagents-lite', 'src', 'index.ts');
    mkdirSync(dirname(extEntry), { recursive: true });
    writeFileSync(extEntry, 'export default function() {}\n');

    const res = await runPiTask({
      mode: 'exec',
      cwd: execDir,
      tools: 'read,bash,edit,write',
      subagents: 'self',
      prompt: 'TRIGGER_SUBAGENT delegate exploration',
      tmpRoot,
    });

    const meta = JSON.parse(res.finalText);
    assert.deepEqual(meta.subagentsLiteConfig, {
      agent: {
        default: null,
        includeContextFiles: false,
        loadExtensionsImplicitly: false,
        loadSkillsImplicitly: false,
      },
      concurrency: {
        default: 2,
      },
    });
    assert.equal(meta.agentsDirEmpty, true);
    assert.ok(meta.args.includes('--no-extensions'));
    assert.equal(meta.args[meta.args.indexOf('-e') + 1], extEntry);
    assert.equal(
      meta.args[meta.args.indexOf('--tools') + 1],
      'read,bash,edit,write,Agent,StopAgent,AgentStatus'
    );
    assert.deepEqual(meta.settings.defaultTools, ['read', 'bash', 'edit', 'write']);

    // Parent: input=1400, cacheRead=1700, cacheWrite=0, output=130, cost=0.0069
    // Foreground subagent: input=300, cacheRead=50, cacheWrite=25, output=120, cost=0.0015
    // Background subagent (counted once on subagent-result, not on launch): input=100, output=40, cost=0.0005
    assert.equal(res.subagentsMode, 'self');
    assert.equal(res.subagentRuns, 2);
    assert.equal(res.freshInputTokens, 1800);
    assert.equal(res.cacheReadTokens, 1750);
    assert.equal(res.cacheWriteTokens, 25);
    assert.equal(res.outputTokens, 290);
    assert.equal(res.costUsd, 0.0089);
    assert.deepEqual(readdirSync(tmpRoot), []);
  });

  it('wires agy-pi exec CLI flags into runPiTask and outputs JSON', () => {
    const execDir = join(rootDir, 'cli-exec-cwd');
    const secretDir = join(rootDir, 'cli-secret');
    mkdirSync(execDir, { recursive: true });
    mkdirSync(secretDir, { recursive: true });
    const allowFile = join(secretDir, 'allow.txt');
    writeFileSync(allowFile, 'cli-ok\n');

    const promptFile = join(rootDir, 'prompt.txt');
    writeFileSync(promptFile, 'CLI exec check\n');

    const proc = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        'exec',
        '--cwd',
        execDir,
        '--model',
        'channel-a/model-pro',
        '--thinking',
        'medium',
        '--prompt-file',
        promptFile,
        '--tools',
        'read,grep',
        '--base-url',
        'http://127.0.0.1:41234/v1',
        '--deny-root',
        secretDir,
        '--allow-read-file',
        allowFile,
        '--json',
      ],
      {
        env: { ...process.env },
        encoding: 'utf8',
      }
    );

    assert.equal(proc.status, 0, proc.stderr || proc.stdout);
    const res = JSON.parse(proc.stdout);
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'exec');
    assert.equal(res.actualModel, 'channel-a/model-pro');
    assert.equal(res.actualThinking, 'medium');
    const meta = JSON.parse(res.finalText);
    assert.equal(meta.modelsBaseUrl, 'http://127.0.0.1:41234/v1');
    assert.equal(meta.args[meta.args.indexOf('--tools') + 1], 'read,grep');
    assert.ok(meta.args.includes('--no-context-files'));
  });

  it('fails review when pi emits an error event and exits 0, preserving telemetry', async () => {
    const tmpRoot = join(rootDir, 'runs-error-exit0');
    await assert.rejects(
      () =>
        runPiTask({
          mode: 'review',
          modelId: 'channel-a/model-pro',
          prompt: 'TRIGGER_ERROR_EXIT0',
          cwd: rootDir,
          tmpRoot,
        }),
      (err) => {
        assert.equal(err.code, 'EPIFAILED');
        assert.match(err.message, /upstream stream aborted/);
        assert.equal(err.result.ok, false);
        assert.equal(err.result.freshInputTokens, 500);
        assert.equal(err.result.cacheReadTokens, 100);
        return true;
      }
    );
    assert.deepEqual(readdirSync(tmpRoot), []);
  });

  it('fails review when intermediate text is followed by empty final turn', async () => {
    const tmpRoot = join(rootDir, 'runs-empty-final');
    await assert.rejects(
      () =>
        runPiTask({
          mode: 'review',
          modelId: 'channel-a/model-pro',
          prompt: 'TRIGGER_INTERMEDIATE_THEN_EMPTY',
          cwd: rootDir,
          tmpRoot,
        }),
      (err) => {
        assert.equal(err.code, 'EPIFAILED');
        assert.match(err.message, /empty final assistant response/);
        assert.equal(err.result.ok, false);
        assert.equal(err.result.finalText, '');
        assert.equal(err.result.partialText, 'Reading files...');
        assert.equal(err.result.turns, 2);
        return true;
      }
    );
    assert.deepEqual(readdirSync(tmpRoot), []);
  });

  it('omits redundant reply field from runner JSON results', async () => {
    const tmpRoot = join(rootDir, 'runs-no-reply');
    const res = await runPiTask({
      mode: 'review',
      modelId: 'channel-a/model-pro',
      prompt: 'Check reply omission',
      cwd: rootDir,
      tmpRoot,
    });
    assert.equal(res.ok, true);
    assert.ok(res.finalText.length > 0);
    assert.equal('reply' in res, false);
  });

  it('fails edit bench result when git diff capture fails instead of returning empty diff', async () => {
    const taskDir = join(rootDir, 'bench-broken-git');
    mkdirSync(taskDir, { recursive: true });
    writeFileSync(join(taskDir, 'index.js'), 'export const x = 1;\n');
    const tmpRoot = join(rootDir, 'runs-broken-git');

    const results = await runBenchMatrix({
      taskDir,
      benchKind: 'edit',
      modelIds: ['channel-a/model-pro'],
      prompt: 'TRIGGER_BREAK_GIT_IN_EDIT',
      tmpRoot,
    });
    assert.equal(results.length, 1);
    assert.equal(results[0].ok, false);
    assert.match(results[0].error, /failed to capture bench git diff/i);
    assert.equal(results[0].diff, undefined);
  });

  it('reports allOk=false and failedModels in agy-pi bench --json on partial matrix failure', () => {
    const taskDir = join(rootDir, 'cli-bench-partial');
    mkdirSync(taskDir, { recursive: true });
    writeFileSync(join(taskDir, 'a.txt'), 'hello\n');

    const proc = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        'bench',
        '--task-dir',
        taskDir,
        '--bench-kind',
        'review',
        '--models',
        'channel-a/model-pro,channel-a/fail-model',
        '--json',
        'Review this task',
      ],
      {
        env: { ...process.env },
        encoding: 'utf8',
      }
    );

    assert.equal(proc.status, 0, proc.stderr || proc.stdout);
    const out = JSON.parse(proc.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.allOk, false);
    assert.equal(out.failedModels.length, 1);
    assert.equal(out.failedModels[0].model, 'channel-a/fail-model');
    assert.match(out.failedModels[0].error, /simulated provider failure/);
  });

  it('records runner review/ping usage to ledger and creates live oneshot observation only for non-ping runs', async () => {
    const { listJobs, queryUsageSummary } = await import('../core/jobs.mjs');
    const isolatedCfg = join(rootDir, 'cfg-runner-obs');
    mkdirSync(isolatedCfg, { recursive: true });
    writeFileSync(
      join(isolatedCfg, 'profiles.json'),
      JSON.stringify({
        defaultReviewer: 'channel-a/model-pro',
        models: { 'channel-a/model-pro': { enabled: true, thinking: 'high', roles: [] } },
      })
    );
    const prevCfg = process.env.AGY_PI_CONFIG_DIR;
    process.env.AGY_PI_CONFIG_DIR = isolatedCfg;
    try {
      const tmpRoot = join(rootDir, 'runs-obs-test');
      const rev = await runPiTask({
        mode: 'review',
        modelId: 'channel-a/model-pro',
        prompt: 'Inspect module',
        cwd: rootDir,
        tmpRoot,
      });
      assert.equal(rev.ok, true);

      const ping = await runPiTask({
        mode: 'ping',
        modelId: 'channel-a/model-pro',
        tmpRoot,
        source: 'panel',
      });
      assert.equal(ping.ok, true);

      // Workers list shows the oneshot review observation (r-*) and excludes ping
      const listed = listJobs({ includeClosed: true });
      assert.equal(listed.jobs.length, 1);
      assert.ok(listed.jobs[0].jobId.startsWith('r-'));
      assert.equal(listed.jobs[0].taskKind, 'review');
      assert.equal(listed.jobs[0].sessionMode, 'oneshot');
      assert.equal(listed.jobs[0].effectiveStatus, 'completed');

      // Usage ledger recorded both review and ping with accurate taskKinds
      const usage = queryUsageSummary({ days: 7 });
      assert.equal(usage.totals.runs, 2);
      const revKind = usage.byKind.find((k) => k.kind === 'review');
      const pingKind = usage.byKind.find((k) => k.kind === 'ping');
      assert.equal(revKind.runs, 1);
      assert.equal(pingKind.runs, 1);
    } finally {
      process.env.AGY_PI_CONFIG_DIR = prevCfg;
    }
  });

  it('stops dispatching remaining bench matrix models when aborted', async () => {
    const taskDir = join(rootDir, 'bench-abort-dir');
    mkdirSync(taskDir, { recursive: true });
    writeFileSync(join(taskDir, 'x.txt'), 'hi\n');
    const tmpRoot = join(rootDir, 'runs-bench-abort');
    const ac = new AbortController();
    ac.abort();

    const results = await runBenchMatrix({
      taskDir,
      benchKind: 'review',
      modelIds: ['channel-a/model-pro', 'channel-b/model-long'],
      concurrency: 1,
      prompt: 'Check',
      tmpRoot,
      abortSignal: ac.signal,
    });
    assert.equal(results.length, 0);
  });
});
