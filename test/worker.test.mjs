import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { applyProfileAction, getCatalogSnapshot } from '../core/catalog.mjs';
import { closeJob, queryUsageSummary, readJobDetail } from '../core/jobs.mjs';
import { buildSeatbeltProfile, SEATBELT_BIN } from '../core/runner.mjs';
import { runWorkerTask } from '../core/worker.mjs';

const tempDirs = [];
const savedEnv = {
  AGY_PI_AGENT_DIR: process.env.AGY_PI_AGENT_DIR,
  AGY_PI_CONFIG_DIR: process.env.AGY_PI_CONFIG_DIR,
  AGY_PI_BIN: process.env.AGY_PI_BIN,
  AGY_OPENCODE_BIN: process.env.AGY_OPENCODE_BIN,
  AGY_ZCODE_BIN: process.env.AGY_ZCODE_BIN,
};

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function setupMockEnv(mockPiScript) {
  const agentDir = makeTempDir('agy-pi-w-agent-');
  const configDir = makeTempDir('agy-pi-w-cfg-');
  const binDir = makeTempDir('agy-pi-w-bin-');
  const piBin = join(binDir, 'mock-pi');

  writeFileSync(
    join(agentDir, 'models.json'),
    JSON.stringify({
      providers: {
        magpie: {
          baseUrl: 'http://127.0.0.1:3425/v1',
          models: [
            {
              id: 'mock/worker-1',
              name: 'Mock Worker 1',
              contextWindow: 128000,
              maxTokens: 16384,
              reasoning: true,
              cost: { input: 0.5, output: 1.5, cacheRead: 0.05, cacheWrite: 0.5 },
            },
          ],
        },
      },
    }),
    'utf8'
  );
  writeFileSync(
    join(agentDir, 'auth.json'),
    JSON.stringify({
      magpie: { type: 'api_key', apiKey: 'static-key' },
      oauthProvider: { type: 'oauth', refresh: 'rotating-token' },
    }),
    'utf8'
  );
  writeFileSync(
    join(configDir, 'profiles.json'),
    JSON.stringify({
      defaultReviewer: 'mock/worker-1',
      defaultWorker: 'mock/worker-1',
      models: {
        'mock/worker-1': { enabled: true, thinking: 'medium', roles: ['外部 Worker'] },
      },
    }),
    'utf8'
  );

  writeFileSync(piBin, mockPiScript, 'utf8');
  chmodSync(piBin, 0o755);

  process.env.AGY_PI_AGENT_DIR = agentDir;
  process.env.AGY_PI_CONFIG_DIR = configDir;
  process.env.AGY_PI_BIN = piBin;
  process.env.AGY_OPENCODE_BIN = 'none';
  process.env.AGY_ZCODE_BIN = 'none';

  return { agentDir, configDir, piBin };
}

function initGitWorkdir() {
  const workDir = makeTempDir('agy-pi-w-repo-');
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: workDir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git(['init', '-q']);
  git(['config', 'user.email', 'test@local']);
  git(['config', 'user.name', 'test']);
  writeFileSync(join(workDir, 'app.txt'), 'v1\n');
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'init']);
  return workDir;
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

const STANDARD_MOCK_PI = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const sessIdx = args.indexOf('--session');
const sessionPath = sessIdx >= 0 ? args[sessIdx + 1] : null;
const prompt = args[args.length - 1] || '';

// Record received args and auth.json presence for assertions
const agentDir = process.env.PI_CODING_AGENT_DIR;
const authText = existsSync(join(agentDir, 'auth.json'))
  ? readFileSync(join(agentDir, 'auth.json'), 'utf8')
  : '';
const mcpExists = existsSync(join(agentDir, 'mcp.json'));
writeFileSync(
  join(agentDir, 'last-invocation.json'),
  JSON.stringify({ args, authHasOAuth: authText.includes('rotating-token'), mcpExists })
);

if (sessionPath) {
  appendFileSync(sessionPath, JSON.stringify({ role: 'user', prompt }) + '\\n');
}

if (prompt.includes('EDIT_APP')) {
  writeFileSync(join(process.cwd(), 'app.txt'), 'v2\\n');
}
if (prompt.includes('EDIT_FORBIDDEN')) {
  writeFileSync(join(process.cwd(), 'forbidden.txt'), 'oops\\n');
}

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
emit({ type: 'turn_start' });
emit({ type: 'tool_execution_start', toolName: 'edit', args: { path: 'app.txt', token: 'sk-secret1234567890' } });
emit({ type: 'tool_execution_end', toolName: 'edit', isError: false });
emit({ type: 'message_update', delta: 'ok' });
emit({
  type: 'message_end',
  message: {
    role: 'assistant',
    provider: 'magpie',
    model: 'mock/worker-1',
    thinkingLevel: 'medium',
    stopReason: 'stop',
    content: [{ type: 'text', text: 'DONE:' + prompt }],
    usage: { input: 200, cacheRead: 800, cacheWrite: 0, output: 120, cost: { total: 0.004 } },
  },
});
emit({ type: 'turn_end' });
emit({ type: 'agent_end' });
`;

describe('core/worker.mjs & catalog defaultWorker', () => {
  it('supports setDefaultWorker in catalog.mjs', () => {
    setupMockEnv(STANDARD_MOCK_PI);
    const snap = applyProfileAction({ action: 'setDefaultWorker', modelId: 'mock/worker-1' });
    assert.equal(snap.defaultWorker, 'mock/worker-1');
    assert.equal(snap.models[0].isDefaultWorker, true);
    const refreshed = getCatalogSnapshot({ force: true });
    assert.equal(refreshed.defaultWorker, 'mock/worker-1');
  });

  it('runs, resumes, verifies, tracks ledger, cleans ephemeral secrets, and rejects resume after close', async () => {
    const { agentDir } = setupMockEnv(STANDARD_MOCK_PI);
    // Add a whitelisted HTTP MCP server so bridge activates
    writeFileSync(
      join(agentDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          web_search_test: { url: 'http://127.0.0.1:65530/mcp', deferred: true },
        },
      }),
      'utf8'
    );
    const workDir = initGitWorkdir();

    const r1 = await runWorkerTask({
      action: 'run',
      cwd: workDir,
      title: 'Update app.txt',
      prompt: 'EDIT_APP please',
      allowWrite: ['app.txt'],
      verifyCmd: 'grep -q v2 app.txt',
      skipLazyGc: true,
    });

    assert.equal(r1.ok, true);
    assert.equal(r1.runSeq, 1);
    assert.equal(r1.status, 'idle');
    assert.equal(r1.diffSummary.filesChanged, 1);
    assert.equal(r1.whitelistCheck.ok, true);
    assert.equal(r1.verification.ok, true);
    assert.equal(r1.cacheHitRate, 0.8);

    const detail1 = readJobDetail(r1.jobId);
    const jobAgentDir = join(process.env.AGY_PI_CONFIG_DIR, 'jobs', r1.jobId, 'runtime', 'agent');
    // Ephemeral secret files cleaned in finally
    assert.equal(existsSync(join(jobAgentDir, 'auth.json')), false);
    assert.equal(existsSync(join(jobAgentDir, 'mcp.json')), false);
    assert.equal(existsSync(join(jobAgentDir, 'mcp-auth.json')), false);
    assert.equal(existsSync(join(jobAgentDir, 'models.json')), false);

    // Check invocation wired builtin:mcp + builtin:tool-search + mcp__* + tool_search and stripped rotating OAuth
    const inv = JSON.parse(readFileSync(join(jobAgentDir, 'last-invocation.json'), 'utf8'));
    assert.equal(inv.authHasOAuth, false);
    assert.equal(inv.mcpExists, true);
    assert.ok(inv.args.includes('builtin:mcp'));
    assert.ok(inv.args.includes('builtin:tool-search'));
    assert.ok(!inv.args.includes('--no-mcp'));
    const toolsIdx = inv.args.indexOf('--tools');
    assert.ok(inv.args[toolsIdx + 1].includes('mcp__*'));
    assert.ok(inv.args[toolsIdx + 1].includes('tool_search'));

    // Check secret in tool args was redacted in events.jsonl
    const toolEv = detail1.recentEvents.find((e) => e.type === 'tool_start');
    assert.ok(toolEv);
    assert.ok(!toolEv.summary.includes('sk-secret1234567890'));
    assert.ok(toolEv.summary.includes('[REDACTED]'));

    // Resume the same job
    const r2 = await runWorkerTask({
      action: 'resume',
      jobId: r1.jobId,
      prompt: 'FOLLOWUP_CHECK',
      skipLazyGc: true,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.runSeq, 2);
    assert.equal(r2.totalTurns, 2);

    // Usage ledger has exactly 2 runs
    const usage = queryUsageSummary({ days: 7 });
    assert.equal(usage.totals.runs, 2);

    // Close job -> resume must throw SESSION_EXPIRED
    closeJob(r1.jobId);
    await assert.rejects(
      () =>
        runWorkerTask({
          action: 'resume',
          jobId: r1.jobId,
          prompt: 'AFTER_CLOSE',
          skipLazyGc: true,
        }),
      (err) => err?.code === 'SESSION_EXPIRED'
    );
  });

  it('rejects out-of-whitelist edits with EWHITELIST and failing verify with EVERIFY', async () => {
    setupMockEnv(STANDARD_MOCK_PI);
    const workDir = initGitWorkdir();

    await assert.rejects(
      () =>
        runWorkerTask({
          action: 'run',
          cwd: workDir,
          prompt: 'EDIT_FORBIDDEN',
          allowWrite: ['app.txt'],
          skipLazyGc: true,
        }),
      (err) => err?.code === 'EWHITELIST' && err?.result?.whitelistCheck?.violations?.includes('forbidden.txt')
    );

    await assert.rejects(
      () =>
        runWorkerTask({
          action: 'run',
          cwd: workDir,
          prompt: 'EDIT_APP',
          allowWrite: ['app.txt'],
          verifyCmd: 'exit 7',
          skipLazyGc: true,
        }),
      (err) => err?.code === 'EVERIFY' && err?.result?.verification?.exitCode === 7
    );

    // Non-git directory with --allow-write must fail explicitly (never silently pass)
    const nonGitDir = makeTempDir('agy-pi-nongit-');
    await assert.rejects(
      () =>
        runWorkerTask({
          action: 'run',
          cwd: nonGitDir,
          prompt: 'EDIT_APP',
          allowWrite: ['app.txt'],
          skipLazyGc: true,
        }),
      (err) => err?.code === 'EWHITELIST'
    );

    // Reaching maxTurns must NOT mask a whitelist violation on the final turn
    const freshWorkDir = initGitWorkdir();
    await assert.rejects(
      () =>
        runWorkerTask({
          action: 'run',
          cwd: freshWorkDir,
          prompt: 'EDIT_FORBIDDEN',
          allowWrite: ['app.txt'],
          maxTurns: 1,
          skipLazyGc: true,
        }),
      (err) => err?.code === 'EWHITELIST'
    );
  });

  it('enforces macOS Seatbelt strictSockets and allowedLocalPorts when available', async (t) => {
    if (process.platform !== 'darwin' || !existsSync(SEATBELT_BIN)) {
      t.skip('macOS sandbox-exec not available');
      return;
    }

    const srvAllowed = http.createServer((_, res) => res.end('allowed'));
    const srvBlocked = http.createServer((_, res) => res.end('blocked'));
    await new Promise((r) => srvAllowed.listen(0, '127.0.0.1', r));
    await new Promise((r) => srvBlocked.listen(0, '127.0.0.1', r));

    const allowedPort = srvAllowed.address().port;
    const blockedPort = srvBlocked.address().port;
    const runDir = makeTempDir('agy-pi-sb-test-');
    const workDir = makeTempDir('agy-pi-sb-cwd-');

    try {
      const profile = buildSeatbeltProfile({
        denyRoots: [],
        execCwd: workDir,
        runDir,
        piBinary: process.execPath,
        sourceAgentDir: runDir,
        allowedLocalPorts: [allowedPort],
        strictSockets: true,
      });
      assert.ok(profile.includes(`localhost:${allowedPort}`));
      assert.ok(!profile.includes('unix-socket'));

      const sbPath = join(runDir, 'test.sb');
      writeFileSync(sbPath, profile, 'utf8');

      const probeCode = `
        (async () => {
          const r1 = await fetch('http://127.0.0.1:${allowedPort}/').then(r => r.text());
          let blockedFailed = false;
          try {
            await fetch('http://127.0.0.1:${blockedPort}/');
          } catch {
            blockedFailed = true;
          }
          console.log(JSON.stringify({ r1, blockedFailed }));
        })();
      `;
      const res = await new Promise((resolveProc, rejectProc) => {
        const child = spawn(SEATBELT_BIN, ['-f', sbPath, process.execPath, '-e', probeCode], {
          cwd: workDir,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => {
          stdout += d.toString('utf8');
        });
        child.stderr.on('data', (d) => {
          stderr += d.toString('utf8');
        });
        child.once('error', rejectProc);
        child.once('close', (status) => resolveProc({ status, stdout, stderr }));
      });
      assert.equal(res.status, 0, res.stderr);
      const parsed = JSON.parse(res.stdout.trim());
      assert.equal(parsed.r1, 'allowed');
      assert.equal(parsed.blockedFailed, true);
    } finally {
      await new Promise((r) => srvAllowed.close(r));
      await new Promise((r) => srvBlocked.close(r));
    }
  });

  it('gracefully transitions to stopped and cleans secrets on SIGHUP', async () => {
    const mockPiScript = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const agentDir = process.env.PI_CODING_AGENT_DIR || '';
if (agentDir) {
  fs.writeFileSync(path.join(agentDir, 'mcp-auth.json'), '{"k":"v"}\\n');
}
process.on('SIGTERM', () => process.exit(143));
setInterval(() => {}, 1000);
`;
    const env = setupMockEnv(mockPiScript);
    const workDir = initGitWorkdir();

    const jobId = 'w-sighup-test-1';
    const workerModUrl = new URL('../core/worker.mjs', import.meta.url).href;
    const runnerScript = `
      import { runWorkerTask } from ${JSON.stringify(workerModUrl)};
      try {
        await runWorkerTask({
          action: 'run',
          jobId: ${JSON.stringify(jobId)},
          cwd: ${JSON.stringify(workDir)},
          title: 'SIGHUP test',
          prompt: 'WAIT_FOREVER',
          skipLazyGc: true,
        });
      } catch (err) {
        process.exit(err?.code === 'EABORTED' ? 0 : 1);
      }
    `;

    const child = spawn(process.execPath, ['--input-type=module', '-e', runnerScript], {
      cwd: workDir,
      env: {
        ...process.env,
        AGY_PI_BIN: env.piBin,
        AGY_PI_AGENT_DIR: env.agentDir,
        AGY_PI_CONFIG_DIR: env.configDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const jobDir = join(env.configDir, 'jobs', jobId);
    const statePath = join(jobDir, 'state.json');
    const deadline = Date.now() + 8000;
    let sawRunning = false;
    while (Date.now() < deadline) {
      if (existsSync(statePath)) {
        try {
          const st = JSON.parse(readFileSync(statePath, 'utf8'));
          if (st.status === 'running' && st.childPid) {
            sawRunning = true;
            break;
          }
        } catch {
          // retry
        }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(sawRunning, true, 'worker should enter running state with childPid');

    child.kill('SIGHUP');
    const exitCode = await new Promise((resolveExit, rejectExit) => {
      const t = setTimeout(() => rejectExit(new Error('SIGHUP child exit timeout')), 8000);
      child.once('close', (code) => {
        clearTimeout(t);
        resolveExit(code);
      });
    });

    assert.equal(exitCode, 0);
    const finalState = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.equal(finalState.status, 'stopped');
    assert.equal(existsSync(join(jobDir, 'runtime', 'agent', 'auth.json')), false);
    assert.equal(existsSync(join(jobDir, 'runtime', 'agent', 'mcp-auth.json')), false);
    assert.equal(existsSync(join(jobDir, 'runtime', 'agent', 'models.json')), false);
  });
});
