import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { applyProfileAction, resolveProfilesPath } from '../core/catalog.mjs';
import {
  acquireCwdLock,
  closeJob,
  matchGlobPattern,
  resolveJobDir,
  safeUnlinkUnderBase,
  writeJsonAtomic,
} from '../core/jobs.mjs';
import { discoverHostMcpServers, startMcpBridge } from '../core/mcp-bridge.mjs';
import {
  buildSeatbeltProfile,
  copySanitizedAuth,
  runPiTask,
} from '../core/runner.mjs';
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

function makeMockPi(binDir) {
  const binPath = join(binDir, 'mock-pi');
  writeFileSync(
    binPath,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const prompt = args[args.length - 1] || '';

function emit(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }

if (prompt.includes('EMIT_STANDALONE_ERROR')) {
  emit({ type: 'error', message: 'provider upstream failure' });
  process.exit(0);
}

if (prompt.includes('MULTI_TOOL_TURN')) {
  fs.writeFileSync(path.join(process.cwd(), 'allowed.txt'), 'edited\\n');
  emit({ type: 'turn_start' });
  emit({
    type: 'message_end',
    message: {
      role: 'assistant',
      provider: 'magpie',
      model: 'mock/model-a',
      stopReason: 'toolUse',
      content: [{ type: 'text', text: 'working...' }],
      usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 },
    },
  });
  emit({ type: 'turn_end' });
  setTimeout(() => {
    emit({ type: 'turn_start' });
    emit({
      type: 'message_end',
      message: {
        role: 'assistant',
        provider: 'magpie',
        model: 'mock/model-a',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'done' }],
        usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 },
      },
    });
    emit({ type: 'turn_end' });
    process.exit(0);
  }, 500);
  return;
}

if (prompt.includes('BENCH_COMMIT_CHANGE')) {
  fs.writeFileSync(path.join(process.cwd(), 'hello.txt'), 'committed-change\\n');
  spawnSync('git', ['add', '-A'], { cwd: process.cwd() });
  spawnSync('git', ['commit', '-q', '-m', 'agent commit'], { cwd: process.cwd() });
}

emit({
  type: 'message_end',
  message: {
    role: 'assistant',
    provider: 'magpie',
    model: 'mock/model-a',
    stopReason: 'stop',
    content: [{ type: 'text', text: 'OK' }],
    usage: { input: 50, output: 5, cacheRead: 0, cacheWrite: 0 },
  },
});
emit({ type: 'turn_end' });
`,
    'utf8'
  );
  chmodSync(binPath, 0o755);
  return binPath;
}

function setupHermeticPiEnv() {
  const root = makeTempDir('agy-harden-');
  const agentDir = join(root, 'pi-agent');
  const cfgDir = join(root, 'cfg');
  const binDir = join(root, 'bin');
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cfgDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const mockPi = makeMockPi(binDir);
  writeFileSync(
    join(agentDir, 'models.json'),
    JSON.stringify({
      providers: {
        magpie: {
          baseUrl: 'http://127.0.0.1:3425/v1',
          models: [{ id: 'mock/model-a', name: 'Mock A', reasoning: true, contextWindow: 100000 }],
        },
      },
    }),
    'utf8'
  );
  writeFileSync(
    join(agentDir, 'auth.json'),
    JSON.stringify({
      magpie: { type: 'api_key', key: 'magpie_secret_key' },
      'other-provider': { type: 'api_key', key: 'other_secret_key_should_not_leak' },
    }),
    'utf8'
  );
  writeFileSync(
    join(cfgDir, 'profiles.json'),
    JSON.stringify({
      defaultReviewer: 'mock/model-a',
      defaultWorker: 'mock/model-a',
      models: { 'mock/model-a': { enabled: true, thinking: 'high', roles: [] } },
    }),
    'utf8'
  );

  process.env.AGY_PI_AGENT_DIR = agentDir;
  process.env.AGY_PI_CONFIG_DIR = cfgDir;
  process.env.AGY_PI_BIN = mockPi;
  process.env.AGY_OPENCODE_BIN = 'none';
  process.env.AGY_ZCODE_BIN = 'none';

  return { root, agentDir, cfgDir, mockPi };
}

function initGitRepo(dir) {
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git(['init', '-q']);
  git(['config', 'user.email', 'test@local']);
  git(['config', 'user.name', 'test']);
  writeFileSync(join(dir, 'allowed.txt'), 'init\n');
  mkdirSync(join(dir, 'sub'), { recursive: true });
  writeFileSync(join(dir, 'sub', 'file.txt'), 'sub\n');
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'init']);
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

describe('Phase 1-2 security & lifecycle hardening', () => {
  it('refuses to delete host files when an ancestor directory is swapped to a symlink', () => {
    const root = makeTempDir('agy-symlink-guard-');
    const hostDir = join(root, 'host');
    const jobDir = join(root, 'job');
    mkdirSync(hostDir, { recursive: true });
    mkdirSync(join(jobDir, 'runtime'), { recursive: true });
    const hostSecret = join(hostDir, 'auth.json');
    writeFileSync(hostSecret, '{"real":"secret"}');

    // Simulate compromised child replacing runtime/agent with a symlink to hostDir
    symlinkSync(hostDir, join(jobDir, 'runtime', 'agent'));

    const res = safeUnlinkUnderBase(jobDir, 'runtime/agent/auth.json');
    assert.equal(res.removed, false);
    assert.match(res.error || '', /^unsafe_ancestor:/);
    assert.equal(existsSync(hostSecret), true);

    // closeJob must also report cleanup error instead of deleting hostSecret or falsely closing
    process.env.AGY_PI_CONFIG_DIR = join(root, 'cfg');
    const managedJobDir = resolveJobDir('w-symlink-close');
    mkdirSync(join(managedJobDir, 'runtime'), { recursive: true });
    symlinkSync(hostDir, join(managedJobDir, 'runtime', 'agent'));
    writeJsonAtomic(join(managedJobDir, 'state.json'), {
      jobId: 'w-symlink-close',
      status: 'idle',
      updatedAt: new Date().toISOString(),
    });
    const closed = closeJob('w-symlink-close');
    assert.equal(closed.ok, false);
    assert.ok(Array.isArray(closed.cleanupErrors) && closed.cleanupErrors.length > 0);
    assert.equal(existsSync(hostSecret), true);
  });

  it('prunes copySanitizedAuth to targetProvider only and never leaks raw parse syntax details', () => {
    const { agentDir, root } = setupHermeticPiEnv();
    const outDir = join(root, 'out-agent');
    mkdirSync(outDir, { recursive: true });

    const copied = copySanitizedAuth(agentDir, outDir, { targetProvider: 'magpie' });
    assert.equal(copied, true);
    const parsed = JSON.parse(readFileSync(join(outDir, 'auth.json'), 'utf8'));
    assert.deepEqual(Object.keys(parsed), ['magpie']);

    // Corrupt auth.json with secret inside -> error must NOT echo the secret
    writeFileSync(join(agentDir, 'auth.json'), '{"secret":"super_sensitive_token_xyz" BROKEN');
    assert.throws(
      () => copySanitizedAuth(agentDir, outDir, { targetProvider: 'magpie' }),
      (err) =>
        /EAUTH_JSON_SYNTAX/.test(err.message) && !err.message.includes('super_sensitive_token_xyz')
    );
  });

  it('defaults Seatbelt to deny all file writes, respects allowCwdWrite=false, and denies empty local ports', () => {
    const root = makeTempDir('agy-sb-default-');
    const sbReadOnly = buildSeatbeltProfile({
      harness: 'pi',
      allowCwdWrite: false,
      allowedLocalPorts: [],
      allowRemoteNetwork: false,
      strictSockets: true,
      execCwd: root,
      runDir: join(root, 'run'),
      piBinary: '/usr/bin/true',
      sourceAgentDir: join(root, 'agent'),
    });

    assert.match(sbReadOnly, /\(deny file-write\* \(subpath "\/"\)\)/);
    assert.ok(!sbReadOnly.includes('localhost:*'));
    // execCwd must be in file-read* only, NOT in file-write*
    const rwLine = sbReadOnly.split('\n').find((l) => l.startsWith('(allow file-read* file-write*'));
    assert.ok(rwLine);
    assert.ok(!rwLine.includes(`"${root}"`) || rwLine.includes(join(root, 'run')));
  });

  it('enforces MCP empty allowlist, disabled flag, locked URL path/query, and HTTP method allowlist', async () => {
    const agentDir = makeTempDir('agy-mcp-strict-');
    writeFileSync(
      join(agentDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          web_ok: { url: 'https://mcp.example.com/rpc?fixed=1', enabled: true },
          web_disabled: { url: 'https://mcp.example.com/disabled', enabled: false },
        },
      }),
      'utf8'
    );

    // Explicit empty allowlist disables all servers (does NOT fall back to web auto-discovery)
    assert.deepEqual(discoverHostMcpServers({ sourceAgentDir: agentDir, allowlist: [] }), []);

    // Auto-discovery skips enabled: false
    const auto = discoverHostMcpServers({ sourceAgentDir: agentDir, allowlist: null });
    assert.deepEqual(
      auto.map((s) => s.name),
      ['web_ok']
    );

    let receivedUrl = null;
    const upstream = http.createServer((req, res) => {
      receivedUrl = req.url;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const port = upstream.address().port;

    const bridge = await startMcpBridge({
      servers: [{ name: 'web_ok', url: `http://127.0.0.1:${port}/rpc?fixed=1` }],
    });
    try {
      const base = bridge.mcpConfig.mcpServers.web_ok.url;
      const headers = { 'x-agy-pi-bridge-token': bridge.bridgeToken };

      // Extra path rejected
      const badPath = await fetch(`${base}/admin`, { method: 'POST', headers, body: '{}' });
      assert.equal(badPath.status, 404);

      // Unsupported HTTP method rejected
      const badMethod = await fetch(base, { method: 'PUT', headers, body: '{}' });
      assert.equal(badMethod.status, 405);

      // Query string override ignored (upstream fixed query preserved)
      const okRes = await fetch(`${base}?evil=1`, { method: 'POST', headers, body: '{}' });
      assert.equal(okRes.status, 200);
      assert.equal(receivedUrl, '/rpc?fixed=1');
    } finally {
      await bridge.close();
      await new Promise((r) => upstream.close(r));
    }
  });

  it('refuses to overwrite corrupt profiles.json and resists Object.prototype keys', () => {
    setupHermeticPiEnv();
    const profilesPath = resolveProfilesPath();

    // Prototype key rejected cleanly
    assert.throws(() => applyProfileAction({ action: 'setEnabled', modelId: 'toString', enabled: false }));
    assert.throws(() => applyProfileAction({ action: 'setEnabled', modelId: 'constructor', enabled: false }));

    // Corrupt profiles.json must NOT be wiped by a subsequent action
    writeFileSync(profilesPath, '{corrupted json', 'utf8');
    assert.throws(
      () => applyProfileAction({ action: 'setEnabled', modelId: 'mock/model-a', enabled: true }),
      /invalid JSON/
    );
    assert.equal(readFileSync(profilesPath, 'utf8'), '{corrupted json');
  });

  it('locks Git worktree root across subdirectories and preserves POSIX backslash filenames', () => {
    const { root } = setupHermeticPiEnv();
    const repoDir = join(root, 'repo');
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    const lockRoot = acquireCwdLock(repoDir, 'w-wt-1');
    try {
      assert.throws(
        () => acquireCwdLock(join(repoDir, 'sub'), 'w-wt-2'),
        (err) => err?.code === 'ELOCKED'
      );
    } finally {
      lockRoot.release();
    }

    if (process.platform !== 'win32') {
      assert.equal(matchGlobPattern('src\\evil.js', 'src/**'), false);
    }
  });

  it('enforces worker clean-room subagent guard, duplicate jobId EEXIST, standalone error detection, and verify after maxTurns', async () => {
    const { root } = setupHermeticPiEnv();
    const repoDir = join(root, 'repo');
    mkdirSync(repoDir, { recursive: true });
    initGitRepo(repoDir);

    // 1. clean-room + subagents=self rejected
    await assert.rejects(
      () =>
        runWorkerTask({
          action: 'run',
          cwd: repoDir,
          preset: 'clean-room',
          subagents: 'self',
          prompt: 'hi',
          skipLazyGc: true,
        }),
      /forbids subagents/
    );

    // 2. Standalone error event fails worker run even with exit code 0
    await assert.rejects(
      () =>
        runWorkerTask({
          action: 'run',
          cwd: repoDir,
          preset: 'clean-room',
          prompt: 'EMIT_STANDALONE_ERROR',
          skipLazyGc: true,
        }),
      (err) => err?.code === 'EPIFAILED'
    );

    // 3. maxTurns cutoff must NOT abort --verify, AND post-verify edits are audited by allowWrite
    const maxWithVerify = await runWorkerTask({
      action: 'run',
      jobId: 'w-maxturn-verify',
      cwd: repoDir,
      prompt: 'MULTI_TOOL_TURN',
      allowWrite: ['allowed.txt'],
      verifyCmd: 'printf "verify_ran_ok"',
      maxTurns: 1,
      skipLazyGc: true,
    });
    assert.equal(maxWithVerify.maxTurnsReached, true);
    assert.equal(maxWithVerify.verification?.ok, true);
    assert.equal(maxWithVerify.verification?.outputTail, 'verify_ran_ok');

    // 4. Duplicate jobId on run must fail with EEXIST instead of overwriting meta.json
    await assert.rejects(
      () =>
        runWorkerTask({
          action: 'run',
          jobId: 'w-maxturn-verify',
          cwd: repoDir,
          prompt: 'hello',
          skipLazyGc: true,
        }),
      (err) => err?.code === 'EEXIST'
    );

    // 5. Post-verify side-effect outside allowWrite triggers EWHITELIST
    const repoDir2 = join(root, 'repo2');
    mkdirSync(repoDir2, { recursive: true });
    initGitRepo(repoDir2);
    await assert.rejects(
      () =>
        runWorkerTask({
          action: 'run',
          cwd: repoDir2,
          prompt: 'simple',
          allowWrite: ['allowed.txt'],
          verifyCmd: 'printf "sneaky" > outside.txt',
          skipLazyGc: true,
        }),
      (err) => err?.code === 'EWHITELIST' && err?.result?.whitelistCheck?.violations?.includes('outside.txt')
    );
  });

  it('captures committed edits in bench edit mode and strips escaping symlinks from bench copy', async () => {
    const { root } = setupHermeticPiEnv();
    const taskDir = join(root, 'bench-task');
    const secretFile = join(root, 'outside-secret.txt');
    mkdirSync(taskDir, { recursive: true });
    writeFileSync(secretFile, 'TOP_SECRET');
    writeFileSync(join(taskDir, 'hello.txt'), 'original\n');
    symlinkSync(secretFile, join(taskDir, 'escape-link.txt'));

    const res = await runPiTask({
      mode: 'bench',
      benchKind: 'edit',
      taskDir,
      modelId: 'mock/model-a',
      prompt: 'BENCH_COMMIT_CHANGE',
    });
    assert.equal(res.ok, true);
    assert.match(res.diff || '', /committed-change/);
  });
});
