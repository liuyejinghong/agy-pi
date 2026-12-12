import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

import { resolveConfigDir } from './catalog.mjs';
import {
  buildModelGroupKey,
  inferModelIdentity,
  mapRawModeToTaskKind,
  normalizeUsageLedgerEntry,
  TASK_KINDS,
  toRecentRunDto,
} from './usage.mjs';

const JOB_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const DEFAULT_GC_TTL_HOURS = 24;
const DEFAULT_GC_MAX_BYTES = 100 * 1024 * 1024; // 100 MB
const DEFAULT_LAZY_GC_INTERVAL_MS = 30 * 60 * 1000; // 30 min
const MAX_PATCH_BYTES = 512 * 1024;
const MAX_VERIFY_OUTPUT_CHARS = 16_384;

export function resolveJobsRoot() {
  return join(resolveConfigDir(), 'jobs');
}

export function resolveCwdLocksRoot() {
  return join(resolveConfigDir(), 'cwd-locks');
}

export function resolveUsageLedgerPath() {
  return join(resolveConfigDir(), 'usage-ledger.jsonl');
}

export function resolvePendingLedgerDir() {
  return join(resolveConfigDir(), 'pending-ledger');
}

export function resolveGcStampPath() {
  return join(resolveConfigDir(), '.gc-last-run');
}

export function assertValidJobId(jobId) {
  if (typeof jobId !== 'string' || !JOB_ID_RE.test(jobId)) {
    throw new Error(`Invalid jobId "${jobId}". Expected 4-64 alphanumeric, "_" or "-" characters.`);
  }
  return jobId;
}

export function resolveJobDir(jobId) {
  assertValidJobId(jobId);
  return join(resolveJobsRoot(), jobId);
}

export function resolveRuntimeDir(jobDir) {
  return join(jobDir, 'runtime');
}

export function resolveSessionPath(jobDir) {
  const runtimePath = join(jobDir, 'runtime', 'session.jsonl');
  if (existsSync(runtimePath)) return runtimePath;
  const legacyPath = join(jobDir, 'session.jsonl');
  if (existsSync(legacyPath)) return legacyPath;
  return runtimePath;
}

export function resolveOpenCodeDbPath(jobDir) {
  return join(jobDir, 'runtime', 'opencode.db');
}

export function resolveZCodeDbPath(jobDir) {
  return join(jobDir, 'runtime', 'zcode.sqlite');
}

export function resolveCodexHomeRuntimeDir(jobDir) {
  return join(jobDir, 'runtime', 'codex-home');
}

function inspectJobSession(jobDir, meta, state) {
  if (state?.sessionMode === 'oneshot' || meta?.sessionMode === 'oneshot') {
    return { sessionExists: false, sessionBytes: 0 };
  }
  const harness = state?.harness || meta?.harness || 'pi';
  if (harness === 'codex') {
    const codexHome = resolveCodexHomeRuntimeDir(jobDir);
    const hasSessionId = Boolean(state?.codexSessionId || meta?.codexSessionId);
    const sessionsDir = join(codexHome, 'sessions');
    const stateDb = join(codexHome, 'state_5.sqlite');
    const hasFiles = existsSync(sessionsDir) || existsSync(stateDb);
    return {
      sessionExists: Boolean(hasSessionId && hasFiles),
      sessionBytes: existsSync(codexHome) ? getDirSizeBytes(codexHome) : 0,
    };
  }
  if (harness === 'opencode' || harness === 'zcode') {
    const dbPath =
      harness === 'zcode' ? resolveZCodeDbPath(jobDir) : resolveOpenCodeDbPath(jobDir);
    const hasSessionId =
      harness === 'zcode'
        ? Boolean(state?.zcodeSessionId || meta?.zcodeSessionId)
        : Boolean(state?.opencodeSessionId || meta?.opencodeSessionId);
    try {
      const st = statSync(dbPath);
      const exists = st.isFile() && st.size > 0 && hasSessionId;
      let bytes = st.size;
      for (const suffix of ['-wal', '-shm']) {
        try {
          bytes += statSync(`${dbPath}${suffix}`).size;
        } catch {
          // ignore
        }
      }
      return { sessionExists: exists, sessionBytes: bytes };
    } catch {
      return { sessionExists: false, sessionBytes: 0 };
    }
  }
  const sessionPath = resolveSessionPath(jobDir);
  try {
    const st = statSync(sessionPath);
    return {
      sessionExists: st.isFile() && st.size > 0,
      sessionBytes: st.size,
    };
  } catch {
    return { sessionExists: false, sessionBytes: 0 };
  }
}

export function generateJobId(now = new Date(), { prefix = 'w' } = {}) {
  const safePrefix = typeof prefix === 'string' && /^[a-z]$/.test(prefix) ? prefix : 'w';
  const pad = (n) => String(n).padStart(2, '0');
  const ymd = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const hms = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${safePrefix}-${ymd}-${hms}-${randomBytes(3).toString('hex')}`;
}

export function safeRealpath(targetPath) {
  const abs = resolve(targetPath);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * Safely unlinks a file at `relSegments` inside `trustedBaseDir` without
 * following any intermediate directory symlinks (prevents ancestor-swap deletion
 * of host files by a sandboxed child). Never follows leaf symlinks either.
 */
export function safeUnlinkUnderBase(trustedBaseDir, relPath) {
  const baseReal = safeRealpath(trustedBaseDir);
  const parts = String(relPath || '')
    .split(/[/\\]+/)
    .filter((p) => p && p !== '.');
  if (parts.length === 0 || parts.some((p) => p === '..')) {
    return { removed: false, bytes: 0, error: 'invalid_relative_path' };
  }

  let cur = baseReal;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cur = join(cur, parts[i]);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { removed: false, bytes: 0, error: null };
      }
      return { removed: false, bytes: 0, error: err?.code || String(err) };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { removed: false, bytes: 0, error: `unsafe_ancestor:${parts.slice(0, i + 1).join('/')}` };
    }
  }

  const leaf = join(cur, parts[parts.length - 1]);
  let leafStat;
  try {
    leafStat = lstatSync(leaf);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { removed: false, bytes: 0, error: null };
    }
    return { removed: false, bytes: 0, error: err?.code || String(err) };
  }

  if (leafStat.isDirectory()) {
    return { removed: false, bytes: 0, error: 'target_is_directory' };
  }

  try {
    unlinkSync(leaf);
    return {
      removed: true,
      bytes: leafStat.isSymbolicLink() ? 0 : leafStat.size,
      error: null,
    };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { removed: false, bytes: 0, error: null };
    }
    return { removed: false, bytes: 0, error: err?.code || String(err) };
  }
}

export function safeRemoveDirUnderBase(trustedBaseDir, relPath) {
  const baseReal = safeRealpath(trustedBaseDir);
  const parts = String(relPath || '')
    .split(/[/\\]+/)
    .filter((p) => p && p !== '.');
  if (parts.length === 0 || parts.some((p) => p === '..')) {
    return { removed: false, bytes: 0, error: 'invalid_relative_path' };
  }

  let cur = baseReal;
  for (let i = 0; i < parts.length; i += 1) {
    cur = join(cur, parts[i]);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { removed: false, bytes: 0, error: null };
      }
      return { removed: false, bytes: 0, error: err?.code || String(err) };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { removed: false, bytes: 0, error: `unsafe_dir:${parts.slice(0, i + 1).join('/')}` };
    }
  }

  try {
    const bytes = getDirSizeBytes(cur);
    rmSync(cur, { recursive: true, force: true });
    return { removed: true, bytes, error: null };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { removed: false, bytes: 0, error: null };
    }
    return { removed: false, bytes: 0, error: err?.code || String(err) };
  }
}

export function assertSafeDirectoryAncestors(trustedBaseDir, relPath) {
  const baseReal = safeRealpath(trustedBaseDir);
  const parts = String(relPath || '')
    .split(/[/\\]+/)
    .filter((p) => p && p !== '.');
  if (parts.some((p) => p === '..')) {
    throw new Error(`Unsafe relative path under ${trustedBaseDir}: ${relPath}`);
  }
  let cur = baseReal;
  for (const part of parts) {
    cur = join(cur, part);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Refusing to traverse non-directory or symlink path: ${cur}`);
      }
    } catch (err) {
      if (err?.code === 'ENOENT') break;
      throw err;
    }
  }
}

export function writeJsonAtomic(filePath, data) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
  const payload = JSON.stringify(data, null, 2) + '\n';
  try {
    writeFileSync(tmpPath, payload, { mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

const SENSITIVE_KEY_RE =
  /(?:api[_-]?key|token|secret|password|passwd|authorization|cookie|credential)/i;

export function redactObject(value, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return value;
  if (typeof value === 'string') return redactText(value, 0);
  if (Array.isArray(value)) {
    return value.map((item) => redactObject(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactObject(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

function scrubSecrets(input) {
  if (input === null || input === undefined) return '';
  let text = String(input);

  // Scrub common bearer / token / API key / assignment secrets BEFORE truncating
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]');
  text = text.replace(
    /\b(sk-[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{10,}|AIza[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g,
    '[REDACTED]'
  );
  text = text.replace(
    /(['"]?)([A-Za-z0-9_.-]*(?:api[_-]?key|token|secret|password|passwd|authorization|cookie|credential)[A-Za-z0-9_.-]*)\1\s*([:=])\s*(['"]?)[^\s'",;}{)\]]{3,}\4/gi,
    '$1$2$1$3[REDACTED]'
  );
  return text;
}

export function redactMultilineText(input, maxLen = 0) {
  const text = scrubSecrets(input).trim();
  if (maxLen > 0 && text.length > maxLen) {
    return text.slice(-maxLen);
  }
  return text;
}

export function redactText(input, maxLen = 120) {
  let text = scrubSecrets(input);
  text = text.replace(/\s+/g, ' ').trim();
  if (maxLen > 0 && text.length > maxLen) {
    return text.slice(0, Math.max(1, maxLen - 3)) + '...';
  }
  return text;
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

export function getProcessStartTime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const res = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      timeout: 2000,
    });
    if (res.status !== 0) return null;
    const out = (res.stdout || '').trim();
    return out || null;
  } catch {
    return null;
  }
}

export function isLockHolderAlive(lockData) {
  if (!lockData || typeof lockData !== 'object') return false;
  const pid = Number(lockData.pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (!isProcessAlive(pid)) return false;

  if (lockData.startTime) {
    const currentStart = getProcessStartTime(pid);
    if (currentStart && currentStart !== lockData.startTime) {
      return false;
    }
  }
  return true;
}

function tryAcquireSimpleMutex(mutexPath, staleMs = 5000) {
  try {
    const fd = openSync(mutexPath, 'wx', 0o600);
    closeSync(fd);
    return () => {
      try {
        unlinkSync(mutexPath);
      } catch {
        // ignore
      }
    };
  } catch (err) {
    if (err?.code !== 'EEXIST') return null;
    try {
      const st = statSync(mutexPath);
      if (Date.now() - st.mtimeMs > staleMs) {
        unlinkSync(mutexPath);
        const fd = openSync(mutexPath, 'wx', 0o600);
        closeSync(fd);
        return () => {
          try {
            unlinkSync(mutexPath);
          } catch {
            // ignore
          }
        };
      }
    } catch {
      // another contender won
    }
    return null;
  }
}

export function acquireExclusiveLock(lockPath, meta = {}) {
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const payload = {
    pid: process.pid,
    startTime: getProcessStartTime(process.pid),
    acquiredAt: new Date().toISOString(),
    ...meta,
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify(payload, null, 2) + '\n', 'utf8');
      } finally {
        closeSync(fd);
      }
      let released = false;
      return {
        lockPath,
        payload,
        release() {
          if (released) return;
          released = true;
          try {
            const existing = readJsonSafe(lockPath);
            if (!existing || (existing.pid === process.pid && existing.acquiredAt === payload.acquiredAt)) {
              unlinkSync(lockPath);
            }
          } catch {
            // already removed
          }
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        throw err;
      }

      // Serialize stale-lock reclamation via a companion .reclaim mutex so two
      // contenders cannot unlink each other's freshly created lock.
      const releaseReclaim = tryAcquireSimpleMutex(`${lockPath}.reclaim`);
      if (!releaseReclaim) {
        const lockErr = new Error('Resource lock is being contended.');
        lockErr.code = 'ELOCKED';
        throw lockErr;
      }

      try {
        const existing = readJsonSafe(lockPath);
        if (existing && isLockHolderAlive(existing)) {
          const lockErr = new Error(
            `Resource is locked by active process pid=${existing.pid}${existing.jobId ? ` (job=${existing.jobId})` : ''}.`
          );
          lockErr.code = 'ELOCKED';
          lockErr.holder = existing;
          throw lockErr;
        }

        if (!existing) {
          try {
            const st = statSync(lockPath);
            if (Date.now() - st.mtimeMs < 5000) {
              const lockErr = new Error('Resource lock is currently being initialized.');
              lockErr.code = 'ELOCKED';
              throw lockErr;
            }
          } catch (stErr) {
            if (stErr?.code === 'ELOCKED') throw stErr;
          }
        }

        try {
          unlinkSync(lockPath);
        } catch {
          // already cleared
        }
      } finally {
        releaseReclaim();
      }
    }
  }

  const err = new Error(`Failed to acquire exclusive lock: ${lockPath}`);
  err.code = 'ELOCKED';
  throw err;
}

export function acquireJobLock(jobId, meta = {}) {
  const jobDir = resolveJobDir(jobId);
  mkdirSync(jobDir, { recursive: true, mode: 0o700 });
  return acquireExclusiveLock(join(jobDir, 'lock'), { jobId, ...meta });
}

export function resolveWorktreeRoot(cwd) {
  const realCwd = safeRealpath(cwd);
  const res = runGitSafe(realCwd, ['rev-parse', '--show-toplevel']);
  if (res.status === 0 && (res.stdout || '').trim()) {
    return safeRealpath((res.stdout || '').trim());
  }
  return realCwd;
}

export function acquireCwdLock(cwd, jobId, meta = {}) {
  const lockRoot = resolveWorktreeRoot(cwd);
  const hash = createHash('sha1').update(lockRoot).digest('hex').slice(0, 16);
  const lockPath = join(resolveCwdLocksRoot(), `${hash}.lock`);
  return acquireExclusiveLock(lockPath, { jobId, cwd: lockRoot, ...meta });
}

function listDescendantPids(rootPid) {
  try {
    const res = spawnSync('ps', ['-eo', 'pid=,ppid='], {
      encoding: 'utf8',
      timeout: 2000,
    });
    if (res.status !== 0) return [];
    const childrenByParent = new Map();
    for (const line of (res.stdout || '').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 2) continue;
      const pid = Number.parseInt(parts[0], 10);
      const ppid = Number.parseInt(parts[1], 10);
      if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
      if (!childrenByParent.has(ppid)) {
        childrenByParent.set(ppid, []);
      }
      childrenByParent.get(ppid).push(pid);
    }

    const descendants = [];
    const queue = [rootPid];
    const visited = new Set([rootPid]);
    while (queue.length > 0) {
      const current = queue.shift();
      const kids = childrenByParent.get(current) || [];
      for (const kid of kids) {
        if (visited.has(kid)) continue;
        visited.add(kid);
        descendants.push(kid);
        queue.push(kid);
      }
    }
    return descendants;
  } catch {
    return [];
  }
}

export function killProcessTree(rootPid, signal = 'SIGTERM', { expectedStartTime = null } = {}) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return false;
  if (expectedStartTime) {
    const actualStart = getProcessStartTime(rootPid);
    if (!actualStart || actualStart !== expectedStartTime) {
      return false;
    }
  }
  let signaled = false;

  const descendants = listDescendantPids(rootPid);
  // Signal process group first (works when spawned with detached: true)
  try {
    process.kill(-rootPid, signal);
    signaled = true;
  } catch (err) {
    if (err?.code !== 'ESRCH') {
      try {
        process.kill(rootPid, signal);
        signaled = true;
      } catch {
        // ignore
      }
    }
  }

  // Also explicitly signal any descendants that may have created their own process groups
  for (let i = descendants.length - 1; i >= 0; i -= 1) {
    try {
      process.kill(descendants[i], signal);
      signaled = true;
    } catch {
      // already dead
    }
  }

  try {
    process.kill(rootPid, signal);
    signaled = true;
  } catch {
    // already dead
  }

  return signaled;
}

const SAFE_GIT_CONFIG_ARGS = Object.freeze([
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.attributesfile=/dev/null',
  '-c',
  'filter.lfs.clean=',
  '-c',
  'filter.lfs.smudge=',
  '-c',
  'protocol.ext.allow=never',
]);

function buildGitEnv(extra = {}) {
  return {
    PATH: process.env.PATH || '/usr/bin:/bin:/usr/local/bin',
    HOME: tmpdir(),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    ...extra,
  };
}

function runGitSafe(cwd, args, extraEnv = {}, { maxBuffer = 32 * 1024 * 1024, input = undefined } = {}) {
  return spawnSync('git', [...SAFE_GIT_CONFIG_ARGS, ...args], {
    cwd,
    env: buildGitEnv(extraEnv),
    encoding: 'utf8',
    maxBuffer,
    ...(input !== undefined ? { input } : {}),
  });
}

export function isGitRepo(cwd) {
  const res = runGitSafe(cwd, ['rev-parse', '--is-inside-work-tree']);
  return res.status === 0 && (res.stdout || '').trim() === 'true';
}

export function captureTreeSnapshot(cwd) {
  if (!isGitRepo(cwd)) {
    return { isGit: false, treeHash: null };
  }
  const tmpIndex = join(
    tmpdir(),
    `agy-relay-idx-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`
  );
  try {
    // Build a fresh temporary index from scratch (NEVER copying .git/index stat caches,
    // which breaks Git's racy-git mtime invariant on same-second same-size edits).
    // Read tracked paths via `ls-files -z` so tracked files matching .gitignore are also hashed.
    const wtRoot = resolveWorktreeRoot(cwd);
    const trackedRes = runGitSafe(wtRoot, ['ls-files', '-z']);
    const trackedExisting =
      trackedRes.status === 0
        ? (trackedRes.stdout || '')
            .split('\0')
            .filter((rel) => rel && existsSync(join(wtRoot, rel)))
        : [];

    const addRes = runGitSafe(wtRoot, ['add', '-A'], { GIT_INDEX_FILE: tmpIndex });
    if (addRes.status !== 0) {
      return { isGit: true, treeHash: null, error: (addRes.stderr || '').trim() };
    }
    if (trackedExisting.length > 0) {
      const addTrackedRes = runGitSafe(
        wtRoot,
        ['add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'],
        { GIT_INDEX_FILE: tmpIndex },
        { input: trackedExisting.join('\0') + '\0' }
      );
      if (addTrackedRes.status !== 0) {
        return { isGit: true, treeHash: null, error: (addTrackedRes.stderr || '').trim() };
      }
    }
    const writeRes = runGitSafe(wtRoot, ['write-tree'], { GIT_INDEX_FILE: tmpIndex });
    if (writeRes.status !== 0) {
      return { isGit: true, treeHash: null, error: (writeRes.stderr || '').trim() };
    }
    const treeHash = (writeRes.stdout || '').trim();
    return { isGit: true, treeHash: treeHash || null };
  } finally {
    try {
      rmSync(tmpIndex, { force: true });
    } catch {
      // ignore
    }
  }
}

export function diffTreeSnapshots(cwd, beforeTree, afterTree) {
  if (!beforeTree || !afterTree || beforeTree === afterTree) {
    return {
      files: [],
      patch: '',
      truncated: false,
      summary: { filesChanged: 0, insertions: 0, deletions: 0 },
    };
  }

  const nameStatusRes = runGitSafe(cwd, [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--name-status',
    '-z',
    beforeTree,
    afterTree,
  ]);
  if (nameStatusRes.status !== 0) {
    throw new Error(`git diff --name-status failed: ${(nameStatusRes.stderr || '').trim()}`);
  }
  const numstatRes = runGitSafe(cwd, [
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--numstat',
    '-z',
    beforeTree,
    afterTree,
  ]);
  if (numstatRes.status !== 0) {
    throw new Error(`git diff --numstat failed: ${(numstatRes.stderr || '').trim()}`);
  }
  const patchRes = runGitSafe(
    cwd,
    ['diff', '--no-ext-diff', '--no-textconv', beforeTree, afterTree],
    {},
    { maxBuffer: MAX_PATCH_BYTES + 2 * 1024 * 1024 }
  );
  let patch = '';
  let truncated = false;
  if (patchRes.error?.code === 'ENOBUFS') {
    patch = (patchRes.stdout || '').slice(0, MAX_PATCH_BYTES) + '\n... [diff truncated]\n';
    truncated = true;
  } else if (patchRes.status !== 0) {
    throw new Error(`git diff failed: ${(patchRes.stderr || '').trim()}`);
  } else {
    patch = patchRes.stdout || '';
    if (Buffer.byteLength(patch, 'utf8') > MAX_PATCH_BYTES) {
      patch = patch.slice(0, MAX_PATCH_BYTES) + '\n... [diff truncated]\n';
      truncated = true;
    }
  }

  // Parse NUL-delimited --name-status -z
  const statusEntries = new Map();
  const nsTokens = (nameStatusRes.stdout || '').split('\0');
  let i = 0;
  while (i < nsTokens.length) {
    const statusToken = nsTokens[i];
    if (!statusToken) {
      i += 1;
      continue;
    }
    const code = statusToken.charAt(0);
    if (code === 'R' || code === 'C') {
      const oldPath = nsTokens[i + 1] || '';
      const newPath = nsTokens[i + 2] || '';
      if (newPath) {
        statusEntries.set(newPath, { path: newPath, oldPath: oldPath || null, status: code });
      }
      i += 3;
    } else {
      const filePath = nsTokens[i + 1] || '';
      if (filePath) {
        statusEntries.set(filePath, { path: filePath, oldPath: null, status: code });
      }
      i += 2;
    }
  }

  // Parse NUL-delimited --numstat -z
  const statByPath = new Map();
  let insertions = 0;
  let deletions = 0;
  const numTokens = (numstatRes.stdout || '').split('\0');
  let j = 0;
  while (j < numTokens.length) {
    const token = numTokens[j];
    if (!token) {
      j += 1;
      continue;
    }
    const tabParts = token.split('\t');
    if (tabParts.length < 3) {
      j += 1;
      continue;
    }
    const added = tabParts[0] === '-' ? 0 : Number.parseInt(tabParts[0], 10) || 0;
    const deleted = tabParts[1] === '-' ? 0 : Number.parseInt(tabParts[1], 10) || 0;
    insertions += added;
    deletions += deleted;
    if (tabParts[2] === '') {
      // Rename/copy entry: followed by oldPath\0newPath\0
      const newPath = numTokens[j + 2] || '';
      if (newPath) {
        statByPath.set(newPath, { added, deleted });
      }
      j += 3;
    } else {
      const filePath = tabParts[2];
      statByPath.set(filePath, { added, deleted });
      j += 1;
    }
  }

  const files = [];
  for (const [filePath, info] of statusEntries.entries()) {
    const st = statByPath.get(filePath) || { added: 0, deleted: 0 };
    files.push({
      path: filePath,
      ...(info.oldPath ? { oldPath: info.oldPath } : {}),
      status: info.status,
      added: st.added,
      deleted: st.deleted,
    });
  }

  return {
    files,
    patch,
    truncated,
    summary: {
      filesChanged: files.length,
      insertions,
      deletions,
    },
  };
}

function normalizePathSeparators(str) {
  const s = String(str || '');
  return process.platform === 'win32' ? s.replace(/\\/g, '/') : s;
}

function globToRegex(pattern) {
  let normalized = normalizePathSeparators(String(pattern || '').trim()).replace(/^\.\//, '');
  if (normalized.endsWith('/')) {
    normalized += '**';
  }
  let re = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
        } else {
          re += '.*';
          i += 2;
        }
      } else {
        re += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      re += '[^/]';
      i += 1;
    } else if ('^$.|+()[]{}\\'.includes(ch)) {
      re += `\\${ch}`;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  re += '$';
  return new RegExp(re);
}

export function matchGlobPattern(filePath, pattern) {
  const normFile = normalizePathSeparators(filePath).replace(/^\.\//, '');
  return globToRegex(pattern).test(normFile);
}

export function checkWriteWhitelist(changedFiles = [], allowWritePatterns = [], { cwd = null } = {}) {
  if (!Array.isArray(allowWritePatterns) || allowWritePatterns.length === 0) {
    return { ok: true, violations: [] };
  }
  let cwdPrefix = '';
  if (cwd) {
    const wtRoot = resolveWorktreeRoot(cwd);
    const realCwd = safeRealpath(cwd);
    const rel = relative(wtRoot, realCwd);
    if (rel && !rel.startsWith('..')) {
      cwdPrefix = normalizePathSeparators(rel).replace(/\/$/, '') + '/';
    }
  }
  const cleanPatterns = allowWritePatterns
    .filter((p) => typeof p === 'string' && p.trim().length > 0)
    .map((p) => {
      const trimmed = p.trim();
      if (!cwdPrefix || trimmed.startsWith('/')) return trimmed;
      const stripped = trimmed.replace(/^\.\//, '');
      return `${cwdPrefix}${stripped}`;
    });
  if (cleanPatterns.length === 0) {
    return { ok: true, violations: [] };
  }

  const violations = [];
  const seenViolations = new Set();
  for (const item of changedFiles) {
    const pathsToCheck =
      typeof item === 'string'
        ? [item]
        : [item?.path, item?.oldPath].filter((p) => typeof p === 'string' && p.length > 0);
    for (const filePath of pathsToCheck) {
      const allowed = cleanPatterns.some((pat) => matchGlobPattern(filePath, pat));
      if (!allowed && !seenViolations.has(filePath)) {
        seenViolations.add(filePath);
        violations.push(filePath);
      }
    }
  }
  return {
    ok: violations.length === 0,
    violations,
  };
}

export async function runVerificationCommand(
  command,
  { cwd, env = null, sandboxProfile = null, timeoutSec = 180, signal } = {}
) {
  const start = performance.now();
  return new Promise((resolveVerify) => {
    if (signal?.aborted) {
      resolveVerify({
        ok: false,
        command: redactText(command, 200),
        exitCode: -1,
        timedOut: true,
        durationMs: 0,
        outputTail: 'Aborted before verification started.',
      });
      return;
    }

    const spawnCmd = sandboxProfile ? '/usr/bin/sandbox-exec' : 'sh';
    const spawnArgs = sandboxProfile ? ['-f', sandboxProfile, '/bin/sh', '-c', command] : ['-c', command];
    const child = spawn(spawnCmd, spawnArgs, {
      cwd,
      ...(env ? { env } : {}),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const childPid = child.pid || null;
    const childStartTime = childPid ? getProcessStartTime(childPid) : null;

    const chunks = [];
    let totalLen = 0;
    const pushChunk = (buf) => {
      const str = buf.toString('utf8');
      chunks.push(str);
      totalLen += str.length;
      while (totalLen > MAX_VERIFY_OUTPUT_CHARS * 2 && chunks.length > 1) {
        const dropped = chunks.shift();
        totalLen -= dropped.length;
      }
    };

    child.stdout.on('data', pushChunk);
    child.stderr.on('data', pushChunk);

    let timedOut = false;
    let settled = false;
    let drainTimer = null;
    let sigkillTimer = null;
    let observedExitCode = null;

    const sweepTree = (sig) => {
      if (!childPid) return;
      killProcessTree(childPid, sig, { expectedStartTime: childStartTime });
    };

    const cancelChild = () => {
      timedOut = true;
      if (childPid) {
        sweepTree('SIGTERM');
        if (!sigkillTimer) {
          sigkillTimer = setTimeout(() => {
            sweepTree('SIGKILL');
          }, 1500);
          sigkillTimer.unref();
        }
      }
    };

    let timer = null;
    if (Number.isFinite(timeoutSec) && timeoutSec > 0) {
      timer = setTimeout(cancelChild, timeoutSec * 1000);
      timer.unref();
    }

    if (signal) {
      signal.addEventListener('abort', cancelChild, { once: true });
    }

    const finish = (exitCode, spawnError) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (drainTimer) clearTimeout(drainTimer);
      if (sigkillTimer) clearTimeout(sigkillTimer);
      if (signal) signal.removeEventListener('abort', cancelChild);
      const durationMs = Math.max(0, Math.round(performance.now() - start));
      const combined = chunks.join('');
      const rawTail =
        combined.length > MAX_VERIFY_OUTPUT_CHARS
          ? combined.slice(-MAX_VERIFY_OUTPUT_CHARS)
          : combined;
      const outputTail = redactMultilineText(rawTail, MAX_VERIFY_OUTPUT_CHARS);
      resolveVerify({
        ok: !spawnError && !timedOut && exitCode === 0,
        command: redactText(command, 200),
        exitCode: spawnError ? -1 : exitCode,
        timedOut,
        durationMs,
        outputTail,
        ...(spawnError ? { error: redactText(spawnError.message, 200) } : {}),
      });
    };

    // Bound pipe close wait after main process exits so lingering descendants holding stdio cannot hang
    child.once('exit', (code) => {
      observedExitCode = code ?? -1;
      if (!drainTimer) {
        drainTimer = setTimeout(() => {
          sweepTree('SIGKILL');
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(observedExitCode, null);
        }, 1500);
        drainTimer.unref();
      }
    });

    child.once('error', (err) => finish(-1, err));
    child.once('close', (code) => finish(code ?? observedExitCode ?? -1, null));
  });
}

export function appendJobEvent(jobDir, eventObj) {
  const eventsPath = join(jobDir, 'events.jsonl');
  const line = JSON.stringify({ ts: new Date().toISOString(), ...eventObj }) + '\n';
  try {
    appendFileSync(eventsPath, line, { mode: 0o600 });
  } catch {
    // ignore event log failure
  }
}

function appendUsageLedgerUnlocked(entry, ledgerPath) {
  const key = entry.idempotencyKey;
  if (key && existsSync(ledgerPath)) {
    try {
      const content = readFileSync(ledgerPath, 'utf8');
      const lines = content.split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed?.idempotencyKey === key) {
            return false;
          }
        } catch {
          // ignore malformed line
        }
      }
    } catch {
      // ignore read failure
    }
  }
  const line = JSON.stringify({ ts: entry.ts || new Date().toISOString(), ...entry }) + '\n';
  appendFileSync(ledgerPath, line, { mode: 0o600 });
  return true;
}

function enqueuePendingLedger(entry, pendingDir = resolvePendingLedgerDir()) {
  try {
    mkdirSync(pendingDir, { recursive: true, mode: 0o700 });
    const keyHash = createHash('sha1')
      .update(String(entry.idempotencyKey || `${Date.now()}-${randomBytes(4).toString('hex')}`))
      .digest('hex')
      .slice(0, 16);
    writeJsonAtomic(join(pendingDir, `${keyHash}.json`), {
      ts: entry.ts || new Date().toISOString(),
      ...entry,
    });
  } catch {
    // best-effort fallback
  }
}

function readPendingEntryStrict(fullPath) {
  let raw;
  try {
    raw = readFileSync(fullPath, 'utf8');
  } catch (err) {
    // Transient read failure (e.g. ENOENT race or IO error) — never delete the file
    return { status: 'io_error', error: err };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { status: 'corrupt' };
    }
    return { status: 'ok', entry: parsed };
  } catch {
    return { status: 'corrupt' };
  }
}

export function replayPendingUsageLedger({
  ledgerPath = resolveUsageLedgerPath(),
  pendingDir = resolvePendingLedgerDir(),
} = {}) {
  if (!existsSync(pendingDir)) return 0;
  let files = [];
  try {
    files = readdirSync(pendingDir).filter((f) => f.endsWith('.json'));
  } catch {
    return 0;
  }
  if (files.length === 0) return 0;

  let lock;
  try {
    mkdirSync(dirname(ledgerPath), { recursive: true, mode: 0o700 });
    lock = acquireExclusiveLock(`${ledgerPath}.lock`, { action: 'ledger-replay' });
  } catch {
    return 0;
  }

  let replayed = 0;
  try {
    for (const file of files) {
      const fullPath = join(pendingDir, file);
      const readRes = readPendingEntryStrict(fullPath);
      if (readRes.status !== 'ok') {
        continue;
      }
      try {
        if (appendUsageLedgerUnlocked(readRes.entry, ledgerPath)) {
          replayed += 1;
        }
        // Only remove pending file after append (or idempotent dedup) succeeded
        try {
          unlinkSync(fullPath);
        } catch {
          // ignore
        }
      } catch {
        // Write failed — keep pending file for subsequent retry
      }
    }
  } finally {
    lock.release();
  }
  return replayed;
}

export function appendUsageLedger(
  entry,
  { ledgerPath = resolveUsageLedgerPath(), pendingDir = resolvePendingLedgerDir() } = {}
) {
  if (!entry || typeof entry !== 'object') return false;
  mkdirSync(dirname(ledgerPath), { recursive: true, mode: 0o700 });
  const stamped = { ts: entry.ts || new Date().toISOString(), ...entry };

  let ledgerLock = null;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      ledgerLock = acquireExclusiveLock(`${ledgerPath}.lock`, { action: 'ledger' });
      break;
    } catch (err) {
      if (err?.code !== 'ELOCKED' || attempt === 9) {
        enqueuePendingLedger(stamped, pendingDir);
        return false;
      }
      sleepSync(25 + attempt * 15);
    }
  }

  try {
    // Replay any queued entries first under the same lock
    if (existsSync(pendingDir)) {
      try {
        for (const file of readdirSync(pendingDir).filter((f) => f.endsWith('.json'))) {
          const fullPath = join(pendingDir, file);
          const readRes = readPendingEntryStrict(fullPath);
          if (readRes.status !== 'ok') continue;
          try {
            appendUsageLedgerUnlocked(readRes.entry, ledgerPath);
            try {
              unlinkSync(fullPath);
            } catch {
              // ignore
            }
          } catch {
            // Keep pending file if ledger append failed
          }
        }
      } catch {
        // ignore replay errors
      }
    }
    try {
      return appendUsageLedgerUnlocked(stamped, ledgerPath);
    } catch {
      enqueuePendingLedger(stamped, pendingDir);
      return false;
    }
  } finally {
    ledgerLock.release();
  }
}

function getDirSizeBytes(dirPath) {
  let total = 0;
  try {
    const entries = readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += getDirSizeBytes(full);
      } else if (entry.isFile()) {
        try {
          total += statSync(full).size;
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
  return total;
}

export function normalizeWorkerTitle(raw, maxLen = 120) {
  if (typeof raw !== 'string') return '';
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^[-=*_]{3,}$/.test(l));
  if (lines.length === 0) return '';
  const headingLine = lines.find((l) => /^#{1,6}\s+/.test(l));
  let line = headingLine || lines[0];
  // Strip leading markdown structural prefixes (#, >, list markers, checkboxes)
  line = line
    .replace(/^#{1,6}\s+/, '')
    .replace(/^>\s*/, '')
    .replace(/^(?:[-*+]|\d+\.)\s+/, '')
    .replace(/^\[[ xX]\]\s+/, '');
  // Convert markdown links [label](url) -> label, unwrap paired inline code & emphasis
  line = line
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|\s)\*([^*]+)\*(?=\s|$)/g, '$1$2')
    .replace(/`+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!line) return '';
  const safeMax = Number.isInteger(maxLen) && maxLen > 0 ? maxLen : 120;
  return line.length > safeMax ? `${line.slice(0, safeMax - 1).trimEnd()}…` : line;
}

export function resolveDisplayStatus({
  effectiveStatus = 'unknown',
  sessionMode = 'resumable',
  sessionExists = false,
  sessionExpired = false,
} = {}) {
  const s = String(effectiveStatus || 'unknown').toLowerCase();
  if (s === 'running') return 'running';
  if (s === 'orphaned') return 'orphaned';
  if (s === 'failed') return 'failed';
  if (s === 'stopped') return 'stopped';
  if (s === 'closed') return 'closed';
  if (s === 'completed') return 'completed';
  if (s === 'idle') {
    if (sessionMode === 'oneshot' || sessionExpired || !sessionExists) {
      return 'completed';
    }
    return 'idle';
  }
  return 'unknown';
}

function computeEffectiveStatus(state, lockData) {
  if (!state || typeof state !== 'object') return 'unknown';
  if (state.status === 'running') {
    if (lockData && isLockHolderAlive(lockData)) {
      return 'running';
    }
    if (state.supervisorPid && isProcessAlive(state.supervisorPid)) {
      return 'running';
    }
    return 'orphaned';
  }
  return state.status || 'unknown';
}

export function listJobs({
  includeClosed = true,
  ifNoneMatch = null,
  ifStatTag = null,
  idle = false,
} = {}) {
  const jobsRoot = resolveJobsRoot();
  const jobs = [];
  const sigParts = [];

  let entries = [];
  if (existsSync(jobsRoot)) {
    try {
      entries = readdirSync(jobsRoot, { withFileTypes: true });
    } catch {
      entries = [];
    }
  }

  // Fast stat-only pre-scan so idle discovery polls cost ~0.1ms and zero JSON parses / ps forks
  const statSigParts = [includeClosed ? 'all' : 'open'];
  let hasAnyLock = false;
  const dirNames = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !JOB_ID_RE.test(entry.name)) continue;
    dirNames.push(entry.name);
    const jobDir = join(jobsRoot, entry.name);
    let stateSig = 'missing';
    try {
      const st = statSync(join(jobDir, 'state.json'));
      stateSig = `${st.mtimeMs}:${st.size}`;
    } catch {
      // no state yet
    }
    let lockSig = '0';
    try {
      const lst = statSync(join(jobDir, 'lock'));
      hasAnyLock = true;
      lockSig = `${lst.mtimeMs}:${lst.size}`;
    } catch {
      // no lock
    }
    statSigParts.push(`${entry.name}:${stateSig}:${lockSig}`);
  }
  const statTag = createHash('sha1').update(statSigParts.sort().join('|')).digest('hex').slice(0, 16);

  if (idle && !hasAnyLock && ifStatTag && ifStatTag === statTag) {
    return {
      unchanged: true,
      etag: ifNoneMatch || null,
      statTag,
    };
  }

  for (const jobId of dirNames) {
    const jobDir = join(jobsRoot, jobId);
    const statePath = join(jobDir, 'state.json');
    const metaPath = join(jobDir, 'meta.json');
    const lockPath = join(jobDir, 'lock');

    const state = readJsonSafe(statePath);
    if (!state) continue;
    const meta = readJsonSafe(metaPath, {});
    const lockData = readJsonSafe(lockPath);
    const effectiveStatus = computeEffectiveStatus(state, lockData);

    if (!includeClosed && effectiveStatus === 'closed') continue;

    let stateSig = '0';
    try {
      const st = statSync(statePath);
      stateSig = `${st.mtimeMs}:${st.size}`;
    } catch {
      // ignore
    }
    sigParts.push(`${jobId}:${effectiveStatus}:${stateSig}`);

    const { sessionExists, sessionBytes } = inspectJobSession(jobDir, meta, state);
    const jobHarness = state.harness || meta.harness || 'pi';
    const jobProvider = state.provider || meta.provider || 'magpie';
    const jobModel = state.model || meta.model || null;
    const identity = inferModelIdentity({
      model: jobModel || 'unknown',
      harness: jobHarness,
      provider: jobProvider,
      channel: state.channel || meta.channel || null,
    });
    const sessionMode = state.sessionMode || meta.sessionMode || 'resumable';
    const rawMode = state.rawMode || meta.rawMode || (sessionMode === 'oneshot' ? 'review' : 'worker');
    const taskKind =
      state.taskKind || meta.taskKind || mapRawModeToTaskKind(rawMode, state);
    const displayStatus = resolveDisplayStatus({
      effectiveStatus,
      sessionMode,
      sessionExists,
      sessionExpired: Boolean(state.sessionExpired),
    });
    const rawTitle = state.title || meta.title || jobId;
    const cleanTitle = normalizeWorkerTitle(rawTitle, 140) || jobId;

    jobs.push({
      jobId,
      title: cleanTitle,
      rawTitle,
      taskKind,
      rawMode,
      sessionMode,
      benchKind: state.benchKind || meta.benchKind || null,
      harness: identity.harness,
      provider: identity.provider,
      channel: identity.channel,
      preset: state.preset || meta.preset || 'worker',
      model: jobModel,
      thinking: state.thinking || meta.thinking || null,
      cwd: state.cwd || meta.cwd || null,
      status: state.status,
      effectiveStatus,
      displayStatus,
      runSeq: state.runSeq || 1,
      startedAt: state.startedAt || meta.createdAt || null,
      updatedAt: state.updatedAt || state.startedAt || null,
      finishedAt: state.finishedAt || null,
      closedAt: state.closedAt || null,
      sessionExists,
      sessionBytes,
      currentActivity: state.currentActivity || null,
      telemetry: state.telemetry || {},
      runTelemetry: state.runTelemetry || null,
      alert: state.alert || null,
      verification: state.verification || null,
      diffSummary: state.diffSummary || null,
      whitelistViolation: state.whitelistViolation || null,
      lastError: state.lastError || null,
    });
  }

  jobs.sort((a, b) => {
    const aRunning = a.displayStatus === 'running' ? 0 : 1;
    const bRunning = b.displayStatus === 'running' ? 0 : 1;
    if (aRunning !== bRunning) return aRunning - bRunning;
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });

  const summary = {
    total: jobs.length,
    running: jobs.filter((j) => j.displayStatus === 'running').length,
    idle: jobs.filter((j) => j.displayStatus === 'idle').length,
    completed: jobs.filter((j) => j.displayStatus === 'completed').length,
    stopped: jobs.filter((j) => j.displayStatus === 'stopped').length,
    failed: jobs.filter((j) => j.displayStatus === 'failed' || j.displayStatus === 'orphaned').length,
    closed: jobs.filter((j) => j.displayStatus === 'closed').length,
  };

  const etag = createHash('sha1').update(sigParts.sort().join('|')).digest('hex').slice(0, 16);
  if (ifNoneMatch && ifNoneMatch === etag) {
    return {
      unchanged: true,
      etag,
      statTag,
    };
  }
  return { unchanged: false, jobs, summary, etag, statTag };
}

function readTailLines(filePath, maxLines, maxBytes = 256 * 1024) {
  let fd = null;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size === 0) return [];
    const readBytes = Math.min(st.size, maxBytes);
    const offset = st.size - readBytes;
    const buf = Buffer.alloc(readBytes);
    fd = openSync(filePath, 'r');
    const bytesRead = readSync(fd, buf, 0, readBytes, offset);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (offset > 0) {
      // Drop potentially partial first line when reading mid-file
      const nl = text.indexOf('\n');
      if (nl >= 0) text = text.slice(nl + 1);
    }
    const lines = text.trim().split('\n').filter(Boolean);
    return lines.slice(-Math.max(1, maxLines));
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function readJobDetail(jobId, { tailEvents = 40 } = {}) {
  const jobDir = resolveJobDir(jobId);
  if (!existsSync(jobDir)) {
    const err = new Error(`Job not found: ${jobId}`);
    err.code = 'ENOENT';
    throw err;
  }

  const meta = readJsonSafe(join(jobDir, 'meta.json'), {});
  const state = readJsonSafe(join(jobDir, 'state.json'), null);
  if (!state) {
    const err = new Error(`Job state missing: ${jobId}`);
    err.code = 'ENOENT';
    throw err;
  }
  const lockData = readJsonSafe(join(jobDir, 'lock'));
  const effectiveStatus = computeEffectiveStatus(state, lockData);
  const rawDiff = readJsonSafe(join(jobDir, 'diff.json'), null);
  const diff =
    rawDiff &&
    rawDiff.runSeq != null &&
    state.runSeq != null &&
    rawDiff.runSeq !== state.runSeq
      ? null
      : rawDiff;

  const { sessionExists, sessionBytes } = inspectJobSession(jobDir, meta, state);
  const sessionMode = state.sessionMode || meta.sessionMode || 'resumable';
  const displayStatus = resolveDisplayStatus({
    effectiveStatus,
    sessionMode,
    sessionExists,
    sessionExpired: Boolean(state.sessionExpired),
  });
  const cleanTitle = normalizeWorkerTitle(state.title || meta.title || jobId, 180) || jobId;

  const recentEvents = [];
  const eventsPath = join(jobDir, 'events.jsonl');
  if (existsSync(eventsPath)) {
    const slice = readTailLines(eventsPath, tailEvents);
    for (const line of slice) {
      try {
        recentEvents.push(JSON.parse(line));
      } catch {
        // ignore malformed line
      }
    }
  }

  return {
    jobId,
    title: cleanTitle,
    meta,
    state,
    effectiveStatus,
    displayStatus,
    diff,
    recentEvents,
    sessionExists,
    sessionBytes,
  };
}

function isSameLiveProcess(pid, expectedStartTime) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (!isProcessAlive(pid)) return false;
  if (!expectedStartTime) return false;
  const actualStart = getProcessStartTime(pid);
  return Boolean(actualStart && actualStart === expectedStartTime);
}

export function stopJob(jobId) {
  const jobDir = resolveJobDir(jobId);
  const statePath = join(jobDir, 'state.json');
  const state = readJsonSafe(statePath);
  if (!state) {
    const err = new Error(`Job not found: ${jobId}`);
    err.code = 'ENOENT';
    throw err;
  }

  if (state.status !== 'running') {
    return {
      ok: true,
      jobId,
      signaled: false,
      status: state.status || 'stopped',
    };
  }

  const lockData = readJsonSafe(join(jobDir, 'lock'));
  let signaled = false;

  // Only signal verified live processes (matching recorded startTime) to prevent PID-reuse kills
  const childVerified = isSameLiveProcess(state.childPid, state.childStartTime);
  if (childVerified) {
    signaled = killProcessTree(state.childPid, 'SIGTERM') || signaled;
  }

  const supervisorStartTime = state.supervisorStartTime || lockData?.startTime || null;
  const supervisorPid = lockData?.pid || state.supervisorPid;
  const supervisorVerified = isSameLiveProcess(supervisorPid, supervisorStartTime);
  if (supervisorVerified) {
    signaled = killProcessTree(supervisorPid, 'SIGTERM') || signaled;
  }

  // If supervisor is not alive (orphaned), safely transition state under job lock
  if (!supervisorVerified) {
    try {
      const lock = acquireJobLock(jobId, { action: 'stop' });
      try {
        const latest = readJsonSafe(statePath, state);
        if (latest.status === 'running') {
          latest.status = 'stopped';
          latest.supervisorPid = null;
          latest.supervisorStartTime = null;
          latest.childPid = null;
          latest.childStartTime = null;
          latest.updatedAt = new Date().toISOString();
          latest.finishedAt = latest.updatedAt;
          latest.lastError = latest.lastError || 'Stopped (orphaned supervisor).';
          writeJsonAtomic(statePath, latest);
        }
        for (const relSecret of EPHEMERAL_SECRET_REL_PATHS) {
          safeUnlinkUnderBase(jobDir, relSecret);
        }
      } finally {
        lock.release();
      }
    } catch {
      // active supervisor owns state.json and will update it on SIGTERM
    }
  }

  return {
    ok: true,
    jobId,
    signaled,
    status: signaled ? 'stopping' : 'stopped',
  };
}

export const EPHEMERAL_SECRET_REL_PATHS = [
  'runtime/agent/auth.json',
  'runtime/agent/mcp.json',
  'runtime/agent/mcp-auth.json',
  'runtime/agent/models.json',
  'runtime/opencode.json',
  'runtime/zcode-home/.zcode/v2/provider_config.json',
  'runtime/codex-home/auth.json',
  'runtime/codex-home/config.toml',
];

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

export function closeJob(jobId, { force = false } = {}) {
  const jobDir = resolveJobDir(jobId);
  const statePath = join(jobDir, 'state.json');
  const state = readJsonSafe(statePath);
  if (!state) {
    const err = new Error(`Job not found: ${jobId}`);
    err.code = 'ENOENT';
    throw err;
  }

  const lockData = readJsonSafe(join(jobDir, 'lock'));
  const effectiveStatus = computeEffectiveStatus(state, lockData);
  if (effectiveStatus === 'running') {
    if (!force) {
      const err = new Error(`Job "${jobId}" is still running. Stop it first or pass force.`);
      err.code = 'EJOBRUNNING';
      throw err;
    }
    stopJob(jobId);
  }

  let lock = null;
  const maxAttempts = force ? 30 : 1;
  for (let i = 0; i < maxAttempts; i += 1) {
    try {
      lock = acquireJobLock(jobId, { action: 'close' });
      break;
    } catch (err) {
      if (err?.code === 'ELOCKED' && i + 1 < maxAttempts) {
        sleepSync(100);
        continue;
      }
      throw err;
    }
  }

  try {
    const hotRelPaths = [
      'runtime/session.jsonl',
      'session.jsonl',
      'runtime/opencode.db',
      'runtime/opencode.db-wal',
      'runtime/opencode.db-shm',
      'runtime/zcode.sqlite',
      'runtime/zcode.sqlite-wal',
      'runtime/zcode.sqlite-shm',
      'events.jsonl',
      'runtime/agent/models-store.json',
      ...EPHEMERAL_SECRET_REL_PATHS,
      'agent/auth.json',
      'agent/mcp.json',
      'auth/auth.json',
      'auth/mcp.json',
    ];
    let reclaimedBytes = 0;
    const cleanupErrors = [];
    for (const relPath of hotRelPaths) {
      const res = safeUnlinkUnderBase(jobDir, relPath);
      reclaimedBytes += res.bytes;
      if (res.error) {
        cleanupErrors.push({ path: relPath, error: res.error });
      }
    }

    const codexCleanup = safeRemoveDirUnderBase(jobDir, 'runtime/codex-home');
    reclaimedBytes += codexCleanup.bytes;
    if (codexCleanup.error) {
      cleanupErrors.push({ path: 'runtime/codex-home', error: codexCleanup.error });
    }

    const latest = readJsonSafe(statePath, state);
    const nowIso = new Date().toISOString();
    if (cleanupErrors.length === 0) {
      latest.status = 'closed';
      latest.closedAt = nowIso;
      latest.sessionExpired = true;
    } else {
      latest.lastError = `Close cleanup failed: ${cleanupErrors.map((e) => `${e.path}(${e.error})`).join(', ')}`;
    }
    latest.supervisorPid = null;
    latest.supervisorStartTime = null;
    latest.childPid = null;
    latest.childStartTime = null;
    latest.updatedAt = nowIso;
    writeJsonAtomic(statePath, latest);

    return {
      ok: cleanupErrors.length === 0,
      jobId,
      status: latest.status,
      reclaimedBytes,
      ...(cleanupErrors.length > 0 ? { cleanupErrors } : {}),
    };
  } finally {
    lock.release();
  }
}

function tryRemoveJobUnderLock(jobId, jobDir, { ttlMs, checkTtl, nowMs, dryRun }) {
  let lock;
  try {
    lock = acquireJobLock(jobId, { action: 'gc' });
  } catch {
    // Active job or contended lock — skip safely
    return false;
  }
  try {
    const freshState = readJsonSafe(join(jobDir, 'state.json'));
    if (freshState?.status === 'running' && freshState?.supervisorPid) {
      if (isSameLiveProcess(freshState.supervisorPid, freshState.supervisorStartTime)) {
        return false;
      }
    }
    if (checkTtl && ttlMs > 0) {
      let updatedMs = 0;
      if (freshState?.updatedAt) {
        const parsed = Date.parse(freshState.updatedAt);
        if (Number.isFinite(parsed)) updatedMs = parsed;
      }
      if (updatedMs && nowMs - updatedMs <= ttlMs) {
        return false;
      }
    }
    if (!dryRun) {
      rmSync(jobDir, { recursive: true, force: true });
    }
    return true;
  } catch {
    return false;
  } finally {
    lock.release();
  }
}

export function gcJobs({
  ttlHours = DEFAULT_GC_TTL_HOURS,
  maxBytes = DEFAULT_GC_MAX_BYTES,
  dryRun = false,
} = {}) {
  const jobsRoot = resolveJobsRoot();
  if (!existsSync(jobsRoot)) {
    return { removed: [], reclaimedBytes: 0, remainingBytes: 0, remainingJobs: 0 };
  }

  const nowMs = Date.now();
  const ttlMs = Math.max(0, Number(ttlHours)) * 3600 * 1000;
  const entries = readdirSync(jobsRoot, { withFileTypes: true });
  const candidates = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || !JOB_ID_RE.test(entry.name)) continue;
    const jobDir = join(jobsRoot, entry.name);
    const state = readJsonSafe(join(jobDir, 'state.json'));
    const lockData = readJsonSafe(join(jobDir, 'lock'));
    const effectiveStatus = computeEffectiveStatus(state, lockData);
    const isRunning = effectiveStatus === 'running' || Boolean(lockData && isLockHolderAlive(lockData));
    const sizeBytes = getDirSizeBytes(jobDir);

    let updatedMs = 0;
    if (state?.updatedAt) {
      const parsed = Date.parse(state.updatedAt);
      if (Number.isFinite(parsed)) updatedMs = parsed;
    }
    if (!updatedMs) {
      try {
        updatedMs = statSync(jobDir).mtimeMs;
      } catch {
        updatedMs = 0;
      }
    }

    candidates.push({
      jobId: entry.name,
      jobDir,
      isRunning,
      sizeBytes,
      updatedMs,
    });
  }

  const removed = [];
  let reclaimedBytes = 0;
  const survivors = [];

  // Pass 1: TTL expiry for non-running jobs (re-verified under exclusive job lock)
  for (const item of candidates) {
    if (!item.isRunning && ttlMs > 0 && nowMs - item.updatedMs > ttlMs) {
      if (tryRemoveJobUnderLock(item.jobId, item.jobDir, { ttlMs, checkTtl: true, nowMs, dryRun })) {
        removed.push({ jobId: item.jobId, reason: 'ttl', sizeBytes: item.sizeBytes });
        reclaimedBytes += item.sizeBytes;
      } else {
        survivors.push(item);
      }
    } else {
      survivors.push(item);
    }
  }

  // Pass 2: LRU cap by total bytes (oldest non-running first, re-verified under job lock)
  let remainingBytes = survivors.reduce((acc, item) => acc + item.sizeBytes, 0);
  if (Number.isFinite(maxBytes) && maxBytes >= 0 && remainingBytes > maxBytes) {
    const evictable = survivors
      .filter((item) => !item.isRunning)
      .sort((a, b) => a.updatedMs - b.updatedMs);

    const evictedSet = new Set();
    for (const item of evictable) {
      if (remainingBytes <= maxBytes) break;
      if (tryRemoveJobUnderLock(item.jobId, item.jobDir, { ttlMs, checkTtl: false, nowMs, dryRun })) {
        evictedSet.add(item.jobId);
        removed.push({ jobId: item.jobId, reason: 'lru_cap', sizeBytes: item.sizeBytes });
        reclaimedBytes += item.sizeBytes;
        remainingBytes -= item.sizeBytes;
      }
    }
    return {
      removed,
      reclaimedBytes,
      remainingBytes: Math.max(0, remainingBytes),
      remainingJobs: survivors.length - evictedSet.size,
    };
  }

  return {
    removed,
    reclaimedBytes,
    remainingBytes,
    remainingJobs: survivors.length,
  };
}

export function maybeRunLazyGc({
  minIntervalMs = DEFAULT_LAZY_GC_INTERVAL_MS,
  ttlHours = DEFAULT_GC_TTL_HOURS,
  maxBytes = DEFAULT_GC_MAX_BYTES,
} = {}) {
  const stampPath = resolveGcStampPath();
  try {
    if (existsSync(stampPath)) {
      const st = statSync(stampPath);
      if (Date.now() - st.mtimeMs < minIntervalMs) {
        return null;
      }
    }
  } catch {
    // proceed
  }

  try {
    mkdirSync(dirname(stampPath), { recursive: true, mode: 0o700 });
    writeFileSync(stampPath, `${new Date().toISOString()}\n`, { mode: 0o600 });
  } catch {
    // ignore stamp error
  }

  return gcJobs({ ttlHours, maxBytes });
}

export function queryUsageSummary({
  days = 7,
  kind = 'all',
  includePing = true,
  limit = 10,
  ledgerPath = resolveUsageLedgerPath(),
} = {}) {
  // Replay any pending usage records queued during lock contention
  if (ledgerPath === resolveUsageLedgerPath()) {
    try {
      replayPendingUsageLedger({ ledgerPath });
    } catch {
      // ignore replay error on read path
    }
  }
  const normalizedKind =
    typeof kind === 'string' && TASK_KINDS.includes(kind.trim().toLowerCase())
      ? kind.trim().toLowerCase()
      : 'all';
  const clampedLimit = Math.max(0, Math.min(30, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 10));
  const cutoffMs = days > 0 ? Date.now() - days * 86400 * 1000 : 0;

  const totals = {
    runs: 0,
    costUsd: 0,
    costKnownRuns: 0,
    costUnknownRuns: 0,
    subscriptionRuns: 0,
    freeRuns: 0,
    hasIncompleteCost: false,
    freshInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    durationMs: 0,
    cacheHitRate: null,
    statusCounts: {
      success: 0,
      failed: 0,
      timeout: 0,
      aborted: 0,
      cutoff: 0,
      unknown: 0,
    },
  };
  const byKindMap = new Map(
    TASK_KINDS.map((k) => [k, { kind: k, runs: 0, costUsd: 0, outputTokens: 0 }])
  );
  const byModelMap = new Map();
  const byDayMap = new Map();
  const matchedRuns = [];
  const seenKeys = new Set();

  if (existsSync(ledgerPath)) {
    const raw = readFileSync(ledgerPath, 'utf8');
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const norm = normalizeUsageLedgerEntry(parsed);
      if (!norm) continue;
      if (cutoffMs > 0 && norm.tsMs < cutoffMs) {
        continue;
      }
      if (norm.idempotencyKey) {
        if (seenKeys.has(norm.idempotencyKey)) continue;
        seenKeys.add(norm.idempotencyKey);
      }

      // Always populate window-wide byKind counts so users can switch filter pills freely
      if (byKindMap.has(norm.taskKind)) {
        const kb = byKindMap.get(norm.taskKind);
        kb.runs += 1;
        if (norm.costUsd !== null) kb.costUsd += norm.costUsd;
        kb.outputTokens += norm.outputTokens;
      }

      if (!includePing && norm.taskKind === 'ping') continue;
      if (normalizedKind !== 'all' && norm.taskKind !== normalizedKind) continue;

      matchedRuns.push(norm);

      totals.runs += 1;
      if (norm.costUsd !== null) {
        totals.costUsd += norm.costUsd;
        totals.costKnownRuns += 1;
      } else if (norm.billingType === 'subscription') {
        totals.subscriptionRuns += 1;
      } else {
        totals.costUnknownRuns += 1;
      }
      if (norm.billingType === 'free') {
        totals.freeRuns += 1;
      }
      totals.freshInputTokens += norm.freshInputTokens;
      totals.cacheReadTokens += norm.cacheReadTokens;
      totals.cacheWriteTokens += norm.cacheWriteTokens;
      totals.outputTokens += norm.outputTokens;
      totals.reasoningTokens += norm.reasoningTokens;
      totals.durationMs += norm.durationMs;
      if (Object.prototype.hasOwnProperty.call(totals.statusCounts, norm.status)) {
        totals.statusCounts[norm.status] += 1;
      } else {
        totals.statusCounts.unknown += 1;
      }

      const groupKey = buildModelGroupKey(norm);
      if (!byModelMap.has(groupKey)) {
        byModelMap.set(groupKey, {
          model: norm.model,
          harness: norm.harness,
          provider: norm.provider,
          channel: norm.channel,
          identitySource: norm.identitySource,
          billingType: norm.billingType,
          costSource: norm.costSource,
          runs: 0,
          costUsd: 0,
          costKnownRuns: 0,
          costUnknownRuns: 0,
          subscriptionRuns: 0,
          freeRuns: 0,
          freshInputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          durationMs: 0,
        });
      }
      const m = byModelMap.get(groupKey);
      m.runs += 1;
      if (norm.identitySource === 'explicit') m.identitySource = 'explicit';
      if (norm.costUsd !== null) {
        m.costUsd += norm.costUsd;
        m.costKnownRuns += 1;
      } else if (norm.billingType === 'subscription') {
        m.subscriptionRuns += 1;
      } else {
        m.costUnknownRuns += 1;
      }
      if (norm.billingType === 'free') m.freeRuns += 1;
      if (m.billingType !== norm.billingType && m.runs > 1) {
        if (m.costKnownRuns > 0 && m.costUsd > 0) m.billingType = 'metered';
        else if (m.subscriptionRuns === m.runs) m.billingType = 'subscription';
        else if (m.freeRuns === m.runs) m.billingType = 'free';
        else m.billingType = 'unknown';
      }
      m.freshInputTokens += norm.freshInputTokens;
      m.cacheReadTokens += norm.cacheReadTokens;
      m.cacheWriteTokens += norm.cacheWriteTokens;
      m.outputTokens += norm.outputTokens;
      m.reasoningTokens += norm.reasoningTokens;
      m.durationMs += norm.durationMs;

      const dayKey = norm.ts.length >= 10 ? norm.ts.slice(0, 10) : 'unknown';
      if (!byDayMap.has(dayKey)) {
        byDayMap.set(dayKey, { day: dayKey, runs: 0, costUsd: 0, outputTokens: 0 });
      }
      const d = byDayMap.get(dayKey);
      d.runs += 1;
      if (norm.costUsd !== null) d.costUsd += norm.costUsd;
      d.outputTokens += norm.outputTokens;
    }
  }

  const calcCacheRate = (fresh, cacheRead) => {
    const denom = fresh + cacheRead;
    return denom > 0 ? Number((cacheRead / denom).toFixed(4)) : null;
  };

  totals.costUsd = Number(totals.costUsd.toFixed(6));
  totals.hasIncompleteCost = totals.costUnknownRuns > 0 || totals.subscriptionRuns > 0;
  totals.cacheHitRate = calcCacheRate(totals.freshInputTokens, totals.cacheReadTokens);

  const byKind = Array.from(byKindMap.values()).map((kb) => ({
    ...kb,
    costUsd: Number(kb.costUsd.toFixed(6)),
  }));

  const byModel = Array.from(byModelMap.values())
    .map((m) => {
      const hasKnownCost = m.costKnownRuns > 0;
      const resolvedBilling =
        m.subscriptionRuns === m.runs
          ? 'subscription'
          : m.freeRuns === m.runs
            ? 'free'
            : hasKnownCost && m.costUsd > 0
              ? 'metered'
              : m.billingType;
      return {
        ...m,
        billingType: resolvedBilling,
        costUsd: hasKnownCost ? Number(m.costUsd.toFixed(6)) : null,
        hasIncompleteCost: m.costUnknownRuns > 0 || (m.subscriptionRuns > 0 && hasKnownCost),
        cacheHitRate: calcCacheRate(m.freshInputTokens, m.cacheReadTokens),
      };
    })
    .sort((a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1) || b.runs - a.runs);

  const byDay = Array.from(byDayMap.values())
    .map((d) => ({ ...d, costUsd: Number(d.costUsd.toFixed(6)) }))
    .sort((a, b) => a.day.localeCompare(b.day));

  const recentRuns = matchedRuns
    .sort((a, b) => b.tsMs - a.tsMs)
    .slice(0, clampedLimit)
    .map(toRecentRunDto);

  return {
    days,
    kind: normalizedKind,
    includePing: Boolean(includePing),
    totals,
    byKind,
    byModel,
    byDay,
    recentRuns,
    generatedAt: new Date().toISOString(),
  };
}
