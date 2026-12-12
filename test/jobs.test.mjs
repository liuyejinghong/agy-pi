import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  acquireCwdLock,
  acquireJobLock,
  appendUsageLedger,
  captureTreeSnapshot,
  checkWriteWhitelist,
  closeJob,
  diffTreeSnapshots,
  gcJobs,
  listJobs,
  normalizeWorkerTitle,
  queryUsageSummary,
  redactObject,
  redactText,
  resolveDisplayStatus,
  resolveJobDir,
  resolveUsageLedgerPath,
  runVerificationCommand,
  stopJob,
  writeJsonAtomic,
} from '../core/jobs.mjs';

const tempDirs = [];
const originalConfigDir = process.env.AGY_PI_CONFIG_DIR;

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  if (originalConfigDir === undefined) {
    delete process.env.AGY_PI_CONFIG_DIR;
  } else {
    process.env.AGY_PI_CONFIG_DIR = originalConfigDir;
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

describe('core/jobs.mjs', () => {
  it('redacts secrets before truncating to maxLen', () => {
    const raw =
      'curl -H "Authorization: Bearer supersecret_token_1234567890" ' +
      'API_KEY=my_secret_value_999 sk-abcdefghijklmnop ' +
      'x'.repeat(200);
    const out = redactText(raw, 120);
    assert.ok(out.length <= 120);
    assert.ok(!out.includes('supersecret_token'));
    assert.ok(!out.includes('my_secret_value'));
    assert.ok(!out.includes('sk-abcdefghijklmnop'));
    assert.ok(out.includes('[REDACTED]'));

    // Structured JSON object keys with plain password/token values must also be redacted
    const objRedacted = redactText(
      JSON.stringify(redactObject({ password: 'plain_password_123', nested: { token: 'abc' }, ok: 'keep' })),
      120
    );
    assert.ok(!objRedacted.includes('plain_password_123'));
    assert.ok(!objRedacted.includes('"abc"'));
    assert.ok(objRedacted.includes('keep'));
  });

  it('refuses to signal non-running or unverified PIDs in stopJob', () => {
    const cfgDir = makeTempDir('agy-pi-stop-guard-');
    process.env.AGY_PI_CONFIG_DIR = cfgDir;
    const jobDir = resolveJobDir('w-stop-guard');
    writeJsonAtomic(join(jobDir, 'state.json'), {
      jobId: 'w-stop-guard',
      status: 'idle',
      supervisorPid: process.pid,
      updatedAt: new Date().toISOString(),
    });
    const res = stopJob('w-stop-guard');
    assert.equal(res.signaled, false);
    assert.equal(res.status, 'idle');
  });

  it('enforces exclusive O_EXCL job and cwd locks and reclaims stale dead-PID locks', () => {
    const cfgDir = makeTempDir('agy-pi-jobs-lock-');
    process.env.AGY_PI_CONFIG_DIR = cfgDir;
    const workDir = makeTempDir('agy-pi-work-');

    const lock1 = acquireJobLock('w-test-lock1');
    assert.throws(() => acquireJobLock('w-test-lock1'), (err) => err?.code === 'ELOCKED');
    lock1.release();

    const cwdLock1 = acquireCwdLock(workDir, 'w-test-lock1');
    assert.throws(
      () => acquireCwdLock(workDir, 'w-test-lock2'),
      (err) => err?.code === 'ELOCKED'
    );
    cwdLock1.release();

    // Write a stale lock pointing to a dead PID
    const jobDir = resolveJobDir('w-test-stale');
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(
      join(jobDir, 'lock'),
      JSON.stringify({ pid: 999999, acquiredAt: new Date(Date.now() - 60_000).toISOString() }),
      'utf8'
    );
    const lockReclaimed = acquireJobLock('w-test-stale');
    assert.equal(lockReclaimed.payload.pid, process.pid);
    lockReclaimed.release();
  });

  it('isolates dirty-repo changes with GIT_INDEX_FILE without polluting real .git/index', () => {
    const repoDir = makeTempDir('agy-pi-git-');
    const git = (args) => {
      const r = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    };

    git(['init', '-q']);
    git(['config', 'user.email', 'test@local']);
    git(['config', 'user.name', 'test']);
    writeFileSync(join(repoDir, 'a.txt'), 'base-a\n');
    writeFileSync(join(repoDir, 'b.txt'), 'base-b\n');
    writeFileSync(join(repoDir, 'untouched-dirty.txt'), 'base-u\n');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'init']);

    // Pre-existing dirty edits before worker starts
    writeFileSync(join(repoDir, 'a.txt'), 'pre-dirty-a\n');
    writeFileSync(join(repoDir, 'untouched-dirty.txt'), 'pre-dirty-u\n');

    const beforeIndexStat = readFileSync(join(repoDir, '.git', 'index'));
    const before = captureTreeSnapshot(repoDir);
    assert.equal(before.isGit, true);
    assert.ok(before.treeHash);

    // Worker edits a.txt again, edits b.txt, creates c.txt, leaves untouched-dirty.txt alone
    writeFileSync(join(repoDir, 'a.txt'), 'worker-a\n');
    writeFileSync(join(repoDir, 'b.txt'), 'worker-b\n');
    writeFileSync(join(repoDir, 'c.txt'), 'worker-c\n');

    const after = captureTreeSnapshot(repoDir);
    const diff = diffTreeSnapshots(repoDir, before.treeHash, after.treeHash);

    const paths = diff.files.map((f) => f.path).sort();
    assert.deepEqual(paths, ['a.txt', 'b.txt', 'c.txt']);
    assert.ok(!paths.includes('untouched-dirty.txt'));
    assert.equal(diff.summary.filesChanged, 3);

    // Real .git/index untouched
    const afterIndexStat = readFileSync(join(repoDir, '.git', 'index'));
    assert.ok(beforeIndexStat.equals(afterIndexStat));
  });

  it('checks write whitelist globs accurately', () => {
    const resOk = checkWriteWhitelist(
      [{ path: 'src/core/a.mjs' }, { path: 'test/a.test.mjs' }],
      ['src/**', 'test/*.test.mjs']
    );
    assert.equal(resOk.ok, true);
    assert.deepEqual(resOk.violations, []);

    const resFail = checkWriteWhitelist(
      [{ path: 'src/core/a.mjs' }, { path: 'package.json' }],
      ['src/**']
    );
    assert.equal(resFail.ok, false);
    assert.deepEqual(resFail.violations, ['package.json']);
  });

  it('runs supervisor verification commands and captures pass/fail', async () => {
    const dir = makeTempDir('agy-pi-verify-');
    const pass = await runVerificationCommand('printf "all green"', { cwd: dir });
    assert.equal(pass.ok, true);
    assert.equal(pass.exitCode, 0);
    assert.equal(pass.outputTail, 'all green');

    const fail = await runVerificationCommand('printf "boom" >&2; exit 2', { cwd: dir });
    assert.equal(fail.ok, false);
    assert.equal(fail.exitCode, 2);
    assert.equal(fail.outputTail, 'boom');
  });

  it('keeps listJobs read-only, closes jobs without touching ledger, and GCs expired/over-cap jobs', () => {
    const cfgDir = makeTempDir('agy-pi-jobs-lc-');
    process.env.AGY_PI_CONFIG_DIR = cfgDir;

    // 1. Orphaned running job (dead PID) -> listJobs must NOT mutate state.json
    const orphanDir = resolveJobDir('w-orphan-1');
    mkdirSync(join(orphanDir, 'agent'), { recursive: true });
    const orphanState = {
      jobId: 'w-orphan-1',
      title: 'Orphaned task',
      status: 'running',
      supervisorPid: 999998,
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(join(orphanDir, 'state.json'), orphanState);
    writeFileSync(join(orphanDir, 'session.jsonl'), '{"type":"session"}\n');
    writeFileSync(join(orphanDir, 'events.jsonl'), '{"type":"run_start"}\n');
    writeFileSync(join(orphanDir, 'agent', 'auth.json'), '{"secret":"x"}\n');

    const listed = listJobs();
    assert.equal(listed.jobs.length, 1);
    assert.equal(listed.jobs[0].effectiveStatus, 'orphaned');
    // Verify state.json on disk was NOT mutated
    const diskState = JSON.parse(readFileSync(join(orphanDir, 'state.json'), 'utf8'));
    assert.equal(diskState.status, 'running');

    // 2. Idempotent usage ledger append
    const appended1 = appendUsageLedger({
      idempotencyKey: 'w-orphan-1#1',
      jobId: 'w-orphan-1',
      runSeq: 1,
      model: 'mock/model-a',
      freshInputTokens: 100,
      cacheReadTokens: 400,
      outputTokens: 50,
      costUsd: 0.012,
      durationMs: 1200,
    });
    const appended2 = appendUsageLedger({
      idempotencyKey: 'w-orphan-1#1',
      jobId: 'w-orphan-1',
      runSeq: 1,
      model: 'mock/model-a',
      freshInputTokens: 100,
      cacheReadTokens: 400,
      outputTokens: 50,
      costUsd: 0.012,
      durationMs: 1200,
    });
    assert.equal(appended1, true);
    assert.equal(appended2, false);

    // 3. Close job -> deletes hot files, does NOT write ledger
    const ledgerBefore = readFileSync(resolveUsageLedgerPath(), 'utf8');
    const closeRes = closeJob('w-orphan-1');
    assert.equal(closeRes.ok, true);
    assert.equal(closeRes.status, 'closed');
    assert.equal(existsSync(join(orphanDir, 'session.jsonl')), false);
    assert.equal(existsSync(join(orphanDir, 'events.jsonl')), false);
    assert.equal(existsSync(join(orphanDir, 'agent', 'auth.json')), false);
    assert.equal(readFileSync(resolveUsageLedgerPath(), 'utf8'), ledgerBefore);

    // 4. GC expired job (backdate updatedAt by 48h)
    const oldState = JSON.parse(readFileSync(join(orphanDir, 'state.json'), 'utf8'));
    oldState.updatedAt = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    writeJsonAtomic(join(orphanDir, 'state.json'), oldState);
    const oldDate = new Date(Date.now() - 48 * 3600 * 1000);
    utimesSync(orphanDir, oldDate, oldDate);

    const gcRes = gcJobs({ ttlHours: 24, maxBytes: 100 * 1024 * 1024 });
    assert.equal(gcRes.removed.length, 1);
    assert.equal(gcRes.removed[0].jobId, 'w-orphan-1');
    assert.equal(existsSync(orphanDir), false);

    // 5. Usage summary still intact after GC
    const usage = queryUsageSummary({ days: 7 });
    assert.equal(usage.totals.runs, 1);
    assert.equal(usage.totals.cacheHitRate, 0.8);
  });

  it('supports stat-gated fast path and detects newly added jobs immediately', () => {
    const cfgDir = makeTempDir('agy-pi-jobs-stat-');
    process.env.AGY_PI_CONFIG_DIR = cfgDir;

    const first = listJobs({ includeClosed: false });
    assert.equal(first.unchanged, false);
    assert.equal(first.jobs.length, 0);
    assert.ok(first.statTag);

    // Idle poll with matching statTag returns unchanged without full scan
    const same = listJobs({
      includeClosed: false,
      ifNoneMatch: first.etag,
      ifStatTag: first.statTag,
      idle: true,
    });
    assert.equal(same.unchanged, true);

    // Newly started job appears -> statTag changes -> full list returned immediately
    const newDir = resolveJobDir('w-new-worker-1');
    writeJsonAtomic(join(newDir, 'state.json'), {
      jobId: 'w-new-worker-1',
      title: 'Fresh task',
      status: 'idle',
      updatedAt: new Date().toISOString(),
    });
    const discovered = listJobs({
      includeClosed: false,
      ifNoneMatch: first.etag,
      ifStatTag: first.statTag,
      idle: true,
    });
    assert.equal(discovered.unchanged, false);
    assert.equal(discovered.jobs.length, 1);
    assert.equal(discovered.jobs[0].jobId, 'w-new-worker-1');
  });

  it('cleans up ephemeral secret files when stopJob transitions an orphaned job', () => {
    const cfgDir = makeTempDir('agy-pi-jobs-orphan-stop-');
    process.env.AGY_PI_CONFIG_DIR = cfgDir;

    const jobId = 'w-orphan-stop-1';
    const jobDir = resolveJobDir(jobId);
    const agentDir = join(jobDir, 'runtime', 'agent');
    mkdirSync(agentDir, { recursive: true });
    writeJsonAtomic(join(jobDir, 'state.json'), {
      jobId,
      title: 'Orphaned with secrets',
      status: 'running',
      supervisorPid: 999997,
      supervisorStartTime: 'Mon Jan 01 00:00:00 2020',
      updatedAt: new Date().toISOString(),
    });
    writeFileSync(join(agentDir, 'auth.json'), '{"secret":"a"}\n');
    writeFileSync(join(agentDir, 'mcp.json'), '{"mcpServers":{}}\n');
    writeFileSync(join(agentDir, 'mcp-auth.json'), '{"token":"t"}\n');
    writeFileSync(join(agentDir, 'models.json'), '{"providers":{}}\n');

    const res = stopJob(jobId);
    assert.equal(res.ok, true);
    assert.equal(res.status, 'stopped');

    const updated = JSON.parse(readFileSync(join(jobDir, 'state.json'), 'utf8'));
    assert.equal(updated.status, 'stopped');
    assert.equal(existsSync(join(agentDir, 'auth.json')), false);
    assert.equal(existsSync(join(agentDir, 'mcp.json')), false);
    assert.equal(existsSync(join(agentDir, 'mcp-auth.json')), false);
    assert.equal(existsSync(join(agentDir, 'models.json')), false);
  });

  it('normalizes markdown worker titles and computes mutually exclusive summary counts', () => {
    const cfgDir = makeTempDir('agy-pi-jobs-summary-mutex-');
    process.env.AGY_PI_CONFIG_DIR = cfgDir;
    process.env.AGY_RELAY_CONFIG_DIR = cfgDir;

    assert.equal(
      normalizeWorkerTitle('## Audit `v3.5.1` [spec](https://example.com) **critical**\nDetails'),
      'Audit v3.5.1 spec critical'
    );
    assert.equal(
      resolveDisplayStatus({ effectiveStatus: 'idle', sessionMode: 'oneshot', sessionExists: false }),
      'completed'
    );
    assert.equal(
      resolveDisplayStatus({ effectiveStatus: 'idle', sessionMode: 'resumable', sessionExists: true }),
      'idle'
    );

    // 1. Completed oneshot review (must count under completed, NOT idle)
    const revDir = resolveJobDir('r-20261212-120000-aaaaaa');
    mkdirSync(revDir, { recursive: true });
    writeJsonAtomic(join(revDir, 'state.json'), {
      jobId: 'r-20261212-120000-aaaaaa',
      title: '# Review `core/jobs.mjs`',
      sessionMode: 'oneshot',
      taskKind: 'review',
      status: 'completed',
      updatedAt: new Date().toISOString(),
    });

    // 2. Resumable idle worker with active session (must count under idle)
    const wkDir = resolveJobDir('w-20261212-120100-bbbbbb');
    mkdirSync(join(wkDir, 'runtime'), { recursive: true });
    writeFileSync(join(wkDir, 'runtime', 'session.jsonl'), '{"type":"session"}\n');
    writeJsonAtomic(join(wkDir, 'state.json'), {
      jobId: 'w-20261212-120100-bbbbbb',
      title: 'Resumable worker',
      sessionMode: 'resumable',
      taskKind: 'execute',
      status: 'idle',
      updatedAt: new Date().toISOString(),
    });

    const listed = listJobs({ includeClosed: true });
    assert.equal(listed.summary.total, 2);
    assert.equal(listed.summary.running, 0);
    assert.equal(listed.summary.idle, 1);
    assert.equal(listed.summary.completed, 1);
    assert.equal(listed.summary.stopped, 0);
    assert.equal(listed.summary.failed, 0);
    assert.equal(listed.summary.closed, 0);
    assert.equal(
      listed.summary.running +
        listed.summary.idle +
        listed.summary.completed +
        listed.summary.stopped +
        listed.summary.failed +
        listed.summary.closed,
      listed.summary.total
    );

    const revJob = listed.jobs.find((j) => j.jobId === 'r-20261212-120000-aaaaaa');
    assert.equal(revJob.title, 'Review core/jobs.mjs');
    assert.equal(revJob.displayStatus, 'completed');
    const wkJob = listed.jobs.find((j) => j.jobId === 'w-20261212-120100-bbbbbb');
    assert.equal(wkJob.displayStatus, 'idle');
  });
});
