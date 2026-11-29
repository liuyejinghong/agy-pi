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
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { reapDeadRuns, runBenchMatrix, runPiTask } from '../core/runner.mjs';

function writeFakePiScript(scriptPath) {
  const script = `#!/usr/bin/env node
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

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
} else {
  const agentDir = process.env.PI_CODING_AGENT_DIR || '';
  const settingsPath = join(agentDir, 'settings.json');
  const settings = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, 'utf8')) : null;
  const authSymlink = existsSync(join(agentDir, 'auth.json'))
    ? lstatSync(join(agentDir, 'auth.json')).isSymbolicLink()
    : false;
  const modelsSymlink = existsSync(join(agentDir, 'models.json'))
    ? lstatSync(join(agentDir, 'models.json')).isSymbolicLink()
    : false;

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
    },
    authSymlink,
    modelsSymlink,
    settings,
  };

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
        output: 50,
        cost: { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0, total: 0.0031 },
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
        output: 80,
        cost: { input: 0.0004, output: 0.0032, cacheRead: 0.0002, cacheWrite: 0, total: 0.0038 },
      },
    },
  };
  const agentEnd = { type: 'agent_end', messages: [turn1.message, turn2.message], willRetry: false };

  process.stdout.write(JSON.stringify({ type: 'session', version: 3 }) + '\\n');
  process.stdout.write(JSON.stringify(turn1) + '\\n');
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
  });

  it('runs review mode with read-only tools, env scrubbing, symlinks, and @files', async () => {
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
    assert.equal(meta.env.NO_PROXY, '127.0.0.1,localhost');
    assert.equal(meta.env.no_proxy, '127.0.0.1,localhost');
    assert.equal(meta.env.SECRET_LEAK, null);
    assert.equal(meta.authSymlink, true);
    assert.equal(meta.modelsSymlink, true);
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
});
