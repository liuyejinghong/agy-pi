import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import readline from 'node:readline';

import {
  getCatalogSnapshot,
  readPiAuthTypes,
  resolveConfigDir,
  resolveModelSelection,
  resolvePiAgentDir,
} from './catalog.mjs';
import {
  appendJobEvent,
  appendUsageLedger,
  generateJobId,
  getProcessStartTime,
  normalizeWorkerTitle,
  redactText,
  resolveJobDir,
  safeUnlinkUnderBase,
  writeJsonAtomic,
} from './jobs.mjs';
import {
  buildUsageLedgerEntry,
  formatCanonicalLedgerModelId,
  inferModelIdentity,
  mapRawModeToTaskKind,
} from './usage.mjs';
import {
  buildOpenCodeEnv,
  buildOpenCodeRunArgs,
  buildOpenCodeRuntimeConfig,
  getProviderEnvKeys,
  isLoopbackUrl,
  parseOpenCodeEvent,
  resolveOpenCodeConfigDir,
  resolveOpenCodeDataDir,
} from './harnesses/opencode.mjs';
import {
  copyPiModelsAndRewriteBaseUrl,
  writePiSettings,
  writePiSubagentsConfig,
} from './harnesses/pi.mjs';
import {
  parseCodexEvent,
  prepareCodexRuntime,
  resolveCodexHomeDir,
} from './harnesses/codex.mjs';
import {
  parseZCodeEvent,
  prepareZCodeRuntime,
  ZCODE_KEYRING_HOOK_PATH,
} from './harnesses/zcode.mjs';

export const DEFAULT_TMP_ROOT = join(tmpdir(), 'agy-relay-runs');

const ALLOWED_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'TERM',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
];

const ORPHAN_NO_PID_MAX_AGE_MS = 60_000;
const SIGKILL_GRACE_MS = 1500;
const PIPE_DRAIN_GRACE_MS = 1500;
const MAX_STDERR_CHARS = 32_768;
const PING_DEFAULT_PROMPT = 'Reply with PONG and nothing else.';
const PING_SYSTEM_PROMPT = 'Reply with PONG and nothing else.';
const PING_THINKING_PRIORITY = [
  'off',
  'disabled',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

export function pickMinimalPingThinking(supportedLevels) {
  if (!Array.isArray(supportedLevels) || supportedLevels.length === 0) return null;
  const set = new Set(supportedLevels.map((lv) => String(lv || '').trim().toLowerCase()));
  for (const candidate of PING_THINKING_PRIORITY) {
    if (set.has(candidate)) {
      const exact = supportedLevels.find((lv) => String(lv || '').trim().toLowerCase() === candidate);
      return exact || candidate;
    }
  }
  return supportedLevels[0] || null;
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') {
      return true;
    }
    return false;
  }
}

export function reapDeadRuns(tmpRoot = DEFAULT_TMP_ROOT) {
  let reaped = 0;
  let remaining = 0;

  if (!existsSync(tmpRoot)) {
    return { reaped, remaining };
  }

  let entries;
  try {
    entries = readdirSync(tmpRoot, { withFileTypes: true });
  } catch {
    return { reaped, remaining };
  }

  const now = Date.now();
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('run-')) {
      continue;
    }
    const dirPath = join(tmpRoot, entry.name);
    const pidPath = join(dirPath, 'pid');
    let shouldReap = false;

    try {
      const pidText = readFileSync(pidPath, 'utf8').trim();
      const pid = Number.parseInt(pidText, 10);
      if (Number.isInteger(pid) && pid > 0) {
        if (!isProcessAlive(pid)) {
          shouldReap = true;
        }
      } else {
        const st = statSync(dirPath);
        if (now - st.mtimeMs > ORPHAN_NO_PID_MAX_AGE_MS) {
          shouldReap = true;
        }
      }
    } catch {
      try {
        const st = statSync(dirPath);
        if (now - st.mtimeMs > ORPHAN_NO_PID_MAX_AGE_MS) {
          shouldReap = true;
        }
      } catch {
        // already removed concurrently
        continue;
      }
    }

    if (shouldReap) {
      try {
        rmSync(dirPath, { recursive: true, force: true });
        reaped += 1;
      } catch {
        remaining += 1;
      }
    } else {
      remaining += 1;
    }
  }

  return { reaped, remaining };
}

const PROXY_ENV_KEYS = new Set([
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
]);

function mergeNoProxy(existing) {
  const parts = String(existing || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const host of ['127.0.0.1', 'localhost']) {
    if (!parts.includes(host)) parts.push(host);
  }
  return parts.join(',');
}

export function buildScrubbedEnv(agentDir, { stripProxy = false, provider = null } = {}) {
  const env = {};
  for (const key of ALLOWED_ENV_KEYS) {
    if (stripProxy && PROXY_ENV_KEYS.has(key)) continue;
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  if (provider) {
    for (const key of getProviderEnvKeys(provider)) {
      if (process.env[key] !== undefined && process.env[key] !== '') {
        env[key] = process.env[key];
      }
    }
  }
  if (agentDir) {
    env.PI_CODING_AGENT_DIR = agentDir;
  }
  const noProxyVal = stripProxy
    ? '127.0.0.1,localhost'
    : mergeNoProxy(process.env.NO_PROXY || process.env.no_proxy || '');
  env.NO_PROXY = noProxyVal;
  env.no_proxy = noProxyVal;
  return env;
}

export function removeEphemeralFile(filePath, { baseDir = null } = {}) {
  if (baseDir) {
    const baseReal = safeRealpath(baseDir);
    const rel = relative(baseReal, resolve(filePath));
    if (!rel || rel.startsWith('..')) {
      return false;
    }
    const res = safeUnlinkUnderBase(baseReal, rel);
    return res.removed;
  }
  try {
    lstatSync(filePath);
    unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

export function mountPiAuth(
  sourceAgentDir,
  targetAgentDir,
  { useOAuthSymlink = false, targetProvider = null, baseDir = null } = {}
) {
  const srcPath = join(sourceAgentDir, 'auth.json');
  const dstPath = join(targetAgentDir, 'auth.json');
  removeEphemeralFile(dstPath, { baseDir: baseDir || targetAgentDir });
  if (!existsSync(srcPath)) {
    return { mounted: false, mode: 'none', sourceRealPath: null };
  }
  if (useOAuthSymlink) {
    const sourceRealPath = safeRealpath(srcPath);
    symlinkSync(sourceRealPath, dstPath);
    return { mounted: true, mode: 'symlink', sourceRealPath };
  }
  const copied = copySanitizedAuth(sourceAgentDir, targetAgentDir, { targetProvider });
  return { mounted: copied, mode: copied ? 'sanitized' : 'none', sourceRealPath: null };
}

export function copySanitizedAuth(sourceAgentDir, targetAgentDir, { targetProvider = null } = {}) {
  const srcPath = join(sourceAgentDir, 'auth.json');
  if (!existsSync(srcPath)) return false;
  const dstPath = join(targetAgentDir, 'auth.json');
  try {
    const raw = JSON.parse(readFileSync(srcPath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      const err = new Error('auth.json top-level value must be a JSON object.');
      err.code = 'EAUTH_SCHEMA';
      throw err;
    }
    const sanitized = {};
    for (const [provider, entry] of Object.entries(raw)) {
      if (targetProvider && provider !== targetProvider) {
        continue;
      }
      if (!entry || typeof entry !== 'object') {
        sanitized[provider] = entry;
        continue;
      }
      const isRotatingOAuth =
        entry.type === 'oauth' ||
        typeof entry.refresh === 'string' ||
        typeof entry.refresh_token === 'string' ||
        typeof entry.refreshToken === 'string';
      if (isRotatingOAuth) {
        continue;
      }
      sanitized[provider] = entry;
    }
    writeFileSync(dstPath, JSON.stringify(sanitized, null, 2) + '\n', { mode: 0o600 });
    chmodSync(dstPath, 0o600);
    return true;
  } catch (err) {
    try {
      removeEphemeralFile(dstPath, { baseDir: targetAgentDir });
    } catch {
      // ignore
    }
    const errCode =
      err?.code || (err instanceof SyntaxError ? 'EAUTH_JSON_SYNTAX' : 'EAUTH_SANITIZE');
    throw new Error(
      `Failed to sanitize auth.json (${errCode}); refusing to copy raw credentials.`
    );
  }
}

const SAFE_BENCH_GIT_ARGS = [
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
];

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

function runGit(cwd, args, extraEnv = {}) {
  const res = spawnSync('git', [...SAFE_BENCH_GIT_ARGS, ...args], {
    cwd,
    env: buildGitEnv(extraEnv),
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim();
    throw new Error(`git ${args.join(' ')} failed (exit ${res.status}): ${detail}`);
  }
  return res.stdout || '';
}

function initBenchGitRepo(workspaceDir) {
  runGit(workspaceDir, ['init', '-q']);
  runGit(workspaceDir, ['config', 'user.email', 'agy-relay@local']);
  runGit(workspaceDir, ['config', 'user.name', 'agy-relay']);
  runGit(workspaceDir, ['add', '-A']);
  runGit(workspaceDir, ['commit', '-q', '--allow-empty', '-m', 'baseline']);
  return runGit(workspaceDir, ['rev-parse', 'HEAD^{tree}']).trim();
}

function captureBenchGitDiff(workspaceDir, baselineTree) {
  if (!baselineTree) {
    runGit(workspaceDir, ['add', '-N', '.']);
    return runGit(workspaceDir, ['diff', '--no-ext-diff', '--no-textconv']);
  }
  // Snapshot final working tree into a temporary index so staged or committed changes cannot escape diff
  const tmpIndex = join(
    tmpdir(),
    `agy-bench-idx-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`
  );
  try {
    runGit(workspaceDir, ['add', '-A'], { GIT_INDEX_FILE: tmpIndex });
    const afterTree = runGit(workspaceDir, ['write-tree'], { GIT_INDEX_FILE: tmpIndex }).trim();
    if (!afterTree || afterTree === baselineTree) return '';
    return runGit(workspaceDir, ['diff', '--no-ext-diff', '--no-textconv', baselineTree, afterTree]);
  } finally {
    try {
      rmSync(tmpIndex, { force: true });
    } catch {
      // ignore
    }
  }
}

export function extractTextFromContent(content) {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

export function extractCostUsd(usage) {
  const cost = usage?.cost;
  if (!cost || typeof cost !== 'object') return 0;
  if (typeof cost.total === 'number' && Number.isFinite(cost.total)) {
    return cost.total;
  }
  return (
    Number(cost.input || 0) +
    Number(cost.output || 0) +
    Number(cost.cacheRead || 0) +
    Number(cost.cacheWrite || 0)
  );
}

function hasReportedCost(usage) {
  const cost = usage?.cost;
  if (!cost || typeof cost !== 'object') return false;
  return (
    (typeof cost.total === 'number' && Number.isFinite(cost.total)) ||
    (typeof cost.input === 'number' && Number.isFinite(cost.input)) ||
    (typeof cost.output === 'number' && Number.isFinite(cost.output)) ||
    (typeof cost.cacheRead === 'number' && Number.isFinite(cost.cacheRead)) ||
    (typeof cost.cacheWrite === 'number' && Number.isFinite(cost.cacheWrite))
  );
}

function killProcessGroup(pid, signal) {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch (err) {
    if (err && err.code !== 'ESRCH') {
      try {
        process.kill(pid, signal);
      } catch {
        // already dead
      }
    }
  }
}

export const DEFAULT_EXEC_TOOLS = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'];
export const SUBAGENT_EXTENSION_TOOLS = ['Agent', 'StopAgent', 'AgentStatus'];
export const SEATBELT_BIN = '/usr/bin/sandbox-exec';

function normalizeAtFiles(atFiles) {
  if (!Array.isArray(atFiles)) return [];
  return atFiles
    .filter((f) => typeof f === 'string' && f.trim().length > 0)
    .map((f) => {
      const trimmed = f.trim();
      return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
    });
}

export function resolveExecutableOnPath(name, pathEnv = process.env.PATH || '') {
  for (const dir of String(pathEnv || '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      const st = statSync(candidate);
      if (!st.isFile()) continue;
      accessSync(candidate, constants.X_OK);
      try {
        return realpathSync(candidate);
      } catch {
        return resolve(candidate);
      }
    } catch {
      // continue searching PATH
    }
  }
  return null;
}

export function safeRealpath(targetPath) {
  const abs = resolve(targetPath);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function isPathUnder(childPath, parentDir) {
  if (childPath === parentDir) return true;
  const prefix = parentDir.endsWith('/') ? parentDir : `${parentDir}/`;
  return childPath.startsWith(prefix);
}

function sbQuote(value) {
  const str = String(value);
  if (str.includes('\n') || str.includes('\r') || str.includes('\0')) {
    throw new Error(`Invalid path for Seatbelt profile: ${JSON.stringify(str)}`);
  }
  return `"${str.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function collectAncestorDirs(paths) {
  const dirs = new Set();
  for (const rawPath of paths) {
    if (!rawPath || typeof rawPath !== 'string') continue;
    let cur = dirname(rawPath);
    while (true) {
      dirs.add(cur);
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return Array.from(dirs).sort();
}

export function buildSeatbeltProfile({
  denyRoots = [],
  allowReadFiles = [],
  allowReadSubpaths = [],
  extraRwSubpaths = [],
  extraRwFiles = [],
  extraPostRwSubpaths = [],
  protectWriteSubpaths = [],
  allowCwdWrite = true,
  allowedLocalPorts = null,
  allowRemoteNetwork = false,
  strictSockets = false,
  harness = 'pi',
  execCwd,
  runDir,
  piBinary,
  sourceAgentDir,
  nodeExecPath = process.execPath,
  subagents = 'off',
}) {
  const deniedSet = new Set();
  for (const root of Array.isArray(denyRoots) ? denyRoots : []) {
    if (typeof root !== 'string' || !root.trim()) continue;
    deniedSet.add(safeRealpath(root.trim()));
  }
  const deniedSubpaths = Array.from(deniedSet);

  const execCwdAbs = resolve(execCwd);
  const execCwdReal = safeRealpath(execCwd);
  const runDirAbs = resolve(runDir);
  const runDirReal = safeRealpath(runDir);
  const piBinAbs = resolve(piBinary);
  const piBinReal = safeRealpath(piBinary);
  const installDirAbs = sourceAgentDir ? resolve(join(sourceAgentDir, 'install')) : null;
  const installDirReal = installDirAbs ? safeRealpath(installDirAbs) : null;
  const npmDirAbs = sourceAgentDir ? resolve(join(sourceAgentDir, 'npm')) : null;
  const npmDirReal = npmDirAbs ? safeRealpath(npmDirAbs) : null;
  const nodeExecAbs = resolve(nodeExecPath);
  const nodeExecReal = safeRealpath(nodeExecPath);
  const nodePrefixAbs = resolve(dirname(dirname(nodeExecAbs)));
  const nodePrefixReal = safeRealpath(dirname(dirname(nodeExecReal)));

  const allowReadEntries = [];
  const allowReadRealSet = new Set();
  for (const filePath of Array.isArray(allowReadFiles) ? allowReadFiles : []) {
    if (typeof filePath !== 'string' || !filePath.trim()) continue;
    const abs = resolve(filePath.trim());
    const real = safeRealpath(abs);
    allowReadEntries.push(abs, real);
    allowReadRealSet.add(real);
  }

  const extraRwEntries = [];
  const extraRwRealSet = new Set();
  for (const dirPath of Array.isArray(extraRwSubpaths) ? extraRwSubpaths : []) {
    if (typeof dirPath !== 'string' || !dirPath.trim()) continue;
    const abs = resolve(dirPath.trim());
    const real = safeRealpath(abs);
    extraRwEntries.push(abs, real);
    extraRwRealSet.add(real);
  }

  const extraRwFileEntries = [];
  const extraRwFileRealSet = new Set();
  for (const filePath of Array.isArray(extraRwFiles) ? extraRwFiles : []) {
    if (typeof filePath !== 'string' || !filePath.trim()) continue;
    const abs = resolve(filePath.trim());
    const real = safeRealpath(abs);
    extraRwFileEntries.push(abs, real);
    extraRwFileRealSet.add(real);
  }

  const allowReadSubpathEntries = [];
  const allowReadSubpathRealSet = new Set();
  for (const sp of Array.isArray(allowReadSubpaths) ? allowReadSubpaths : []) {
    if (typeof sp !== 'string' || !sp.trim()) continue;
    const abs = resolve(sp.trim());
    const real = safeRealpath(abs);
    allowReadSubpathEntries.push(abs, real);
    allowReadSubpathRealSet.add(real);
  }

  const extraPostRwSubpathEntries = [];
  const extraPostRwSubpathRealSet = new Set();
  for (const sp of Array.isArray(extraPostRwSubpaths) ? extraPostRwSubpaths : []) {
    if (typeof sp !== 'string' || !sp.trim()) continue;
    const abs = resolve(sp.trim());
    const real = safeRealpath(abs);
    extraPostRwSubpathEntries.push(abs, real);
    extraPostRwSubpathRealSet.add(real);
  }

  const ancestorSeeds = [
    execCwdAbs,
    execCwdReal,
    runDirAbs,
    runDirReal,
    piBinAbs,
    piBinReal,
    ...(harness === 'pi' && installDirAbs ? [installDirAbs, installDirReal] : []),
    nodeExecAbs,
    nodeExecReal,
    nodePrefixAbs,
    nodePrefixReal,
    ...allowReadEntries,
    ...allowReadSubpathEntries,
    ...extraRwEntries,
    ...extraRwFileEntries,
    ...extraPostRwSubpathEntries,
  ];
  if (harness === 'pi' && subagents === 'self' && npmDirAbs) {
    ancestorSeeds.push(npmDirAbs, npmDirReal);
  }
  const metadataLiterals = collectAncestorDirs(ancestorSeeds);

  const readFilters = [];
  const seenReadFilters = new Set();
  const addReadFilter = (expr) => {
    if (!seenReadFilters.has(expr)) {
      seenReadFilters.add(expr);
      readFilters.push(expr);
    }
  };

  addReadFilter(`(literal ${sbQuote(piBinReal)})`);
  addReadFilter(`(literal ${sbQuote(piBinAbs)})`);
  if (harness === 'pi' && installDirReal) {
    addReadFilter(`(subpath ${sbQuote(installDirReal)})`);
  }
  if (deniedSubpaths.some((root) => isPathUnder(nodeExecReal, root))) {
    addReadFilter(`(subpath ${sbQuote(nodePrefixReal)})`);
  }
  if (harness === 'pi' && subagents === 'self' && npmDirReal) {
    addReadFilter(`(subpath ${sbQuote(npmDirReal)})`);
  }
  for (const realFile of allowReadRealSet) {
    addReadFilter(`(literal ${sbQuote(realFile)})`);
  }
  for (const realSp of allowReadSubpathRealSet) {
    addReadFilter(`(subpath ${sbQuote(realSp)})`);
  }

  const rwSubpaths = Array.from(
    new Set([...(allowCwdWrite ? [execCwdReal] : []), runDirReal, ...extraRwRealSet])
  );
  if (!allowCwdWrite) {
    addReadFilter(`(subpath ${sbQuote(execCwdReal)})`);
    if (execCwdAbs !== execCwdReal) {
      addReadFilter(`(subpath ${sbQuote(execCwdAbs)})`);
    }
  }

  // Always protect host config/credential dirs from arbitrary writes even if denyRoots is empty
  const protectedWriteSet = new Set();
  for (const p of [
    sourceAgentDir,
    resolveConfigDir(),
    resolveOpenCodeConfigDir(),
    resolveOpenCodeDataDir(),
    join(homedir(), '.zcode'),
    resolveCodexHomeDir(),
    ...(Array.isArray(protectWriteSubpaths) ? protectWriteSubpaths : []),
  ]) {
    if (typeof p !== 'string' || !p.trim()) continue;
    const real = safeRealpath(p.trim());
    // Don't block writes inside the explicitly granted runDir itself
    if (real !== runDirReal && !isPathUnder(runDirReal, real)) {
      protectedWriteSet.add(real);
    }
  }

  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny file-write* (subpath "/"))',
    '(allow file-write* (literal "/dev/null") (literal "/dev/tty") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/dtracehelper") (literal "/dev/urandom") (literal "/dev/random"))',
  ];

  if (deniedSubpaths.length > 0) {
    lines.push(
      `(deny file-read* file-write* ${deniedSubpaths.map((p) => `(subpath ${sbQuote(p)})`).join(' ')})`
    );
  }

  if (metadataLiterals.length > 0) {
    lines.push(
      `(allow file-read-metadata ${metadataLiterals.map((p) => `(literal ${sbQuote(p)})`).join(' ')})`
    );
  }

  if (readFilters.length > 0) {
    lines.push(`(allow file-read* ${readFilters.join(' ')})`);
  }

  if (rwSubpaths.length > 0) {
    lines.push(
      `(allow file-read* file-write* ${rwSubpaths.map((p) => `(subpath ${sbQuote(p)})`).join(' ')})`
    );
  }

  // Re-assert write protection on sensitive host dirs AFTER cwd grant so an overly broad cwd cannot override them
  const postDenyWrites = Array.from(protectedWriteSet).filter(
    (p) => !extraRwRealSet.has(p) && p !== runDirReal
  );
  if (postDenyWrites.length > 0) {
    lines.push(
      `(deny file-write* ${postDenyWrites.map((p) => `(subpath ${sbQuote(p)})`).join(' ')})`
    );
  }

  if (extraRwFileRealSet.size > 0) {
    lines.push(
      `(allow file-read* file-write* ${Array.from(extraRwFileRealSet).map((p) => `(literal ${sbQuote(p)})`).join(' ')})`
    );
  }

  if (extraPostRwSubpathRealSet.size > 0) {
    lines.push(
      `(allow file-read* file-write* ${Array.from(extraPostRwSubpathRealSet).map((p) => `(subpath ${sbQuote(p)})`).join(' ')})`
    );
  }

  if (allowRemoteNetwork) {
    lines.push('(allow network-outbound)');
  } else {
    lines.push('(deny network-outbound)');
    if (Array.isArray(allowedLocalPorts)) {
      const validPorts = Array.from(
        new Set(allowedLocalPorts.map((p) => Number(p)).filter((p) => Number.isInteger(p) && p > 0))
      );
      for (const port of validPorts) {
        lines.push(`(allow network-outbound (remote ip "localhost:${port}"))`);
      }
      // Empty array explicitly denies all loopback TCP ports (no localhost:* fallback)
    } else {
      lines.push('(allow network-outbound (remote ip "localhost:*"))');
    }
    if (!strictSockets) {
      lines.push('(allow network-outbound (remote unix-socket))');
    }
  }

  return lines.join('\n') + '\n';
}

function parseExecTools(tools) {
  if (tools === undefined || tools === null || tools === '') {
    return { defaultTools: [...DEFAULT_EXEC_TOOLS], noTools: false };
  }
  if (typeof tools === 'string') {
    const trimmed = tools.trim();
    if (!trimmed || trimmed.toLowerCase() === 'none') {
      return { defaultTools: [], noTools: true };
    }
    const list = [];
    const seen = new Set();
    for (const part of trimmed.split(',')) {
      const name = part.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      list.push(name);
    }
    if (list.length === 0) {
      return { defaultTools: [], noTools: true };
    }
    return { defaultTools: list, noTools: false };
  }
  if (Array.isArray(tools)) {
    const list = [];
    const seen = new Set();
    for (const item of tools) {
      if (typeof item !== 'string') continue;
      const name = item.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      list.push(name);
    }
    if (list.length === 0) {
      return { defaultTools: [], noTools: true };
    }
    return { defaultTools: list, noTools: false };
  }
  throw new Error(`Invalid tools value: expected comma-separated string, "none", or string array.`);
}

export async function runPiTask({
  mode = 'review',
  harness,
  modelId,
  thinking,
  prompt,
  cwd,
  taskDir,
  benchKind = 'review',
  atFiles = [],
  tools,
  subagents = 'off',
  sandbox = 'none',
  denyRoots = [],
  allowReadFiles = [],
  baseUrl,
  allowContextFiles,
  allowImages = false,
  timeoutSec = 0,
  tmpRoot = DEFAULT_TMP_ROOT,
  source = 'cli',
  batchId = null,
  batchIndex = null,
  title = null,
  abortSignal = null,
} = {}) {
  if (!['ping', 'review', 'bench', 'exec'].includes(mode)) {
    throw new Error(`Invalid mode "${mode}". Expected one of: ping, review, bench, exec.`);
  }
  if (mode === 'bench' && !['review', 'edit'].includes(benchKind)) {
    throw new Error(`Invalid benchKind "${benchKind}". Expected "review" or "edit".`);
  }
  if (!['off', 'self'].includes(subagents)) {
    throw new Error(`Invalid subagents "${subagents}". Expected "off" or "self".`);
  }
  if (!['none', 'seatbelt'].includes(sandbox)) {
    throw new Error(`Invalid sandbox "${sandbox}". Expected "none" or "seatbelt".`);
  }
  if (sandbox === 'seatbelt') {
    if (process.platform !== 'darwin') {
      throw new Error('Seatbelt sandbox (--sandbox seatbelt) is only supported on macOS.');
    }
    if (!existsSync(SEATBELT_BIN)) {
      throw new Error(`Seatbelt binary not found at ${SEATBELT_BIN}.`);
    }
  }

  reapDeadRuns(tmpRoot);

  const snapshot = getCatalogSnapshot();
  const sourceAgentDir = resolvePiAgentDir();
  const selection = resolveModelSelection(snapshot, {
    modelId,
    harness,
    mode,
    piAgentDir: sourceAgentDir,
  });

  const targetHarness = selection.harness;
  const targetProvider = selection.provider;
  const rawModelId = selection.rawModelId;
  const resolvedModel = selection.id;
  const catalogModel = selection.catalogModel;
  const effectiveBaseUrl =
    typeof baseUrl === 'string' && baseUrl.trim() ? baseUrl.trim() : null;
  const effectiveEndpointUrl = effectiveBaseUrl || catalogModel?.baseUrl || (targetProvider === 'magpie' ? snapshot.baseUrl : null);
  const isLocalTarget = effectiveBaseUrl ? isLoopbackUrl(effectiveBaseUrl) : selection.isLocal;
  let effectiveLocalPort = null;
  if (isLocalTarget && effectiveEndpointUrl) {
    try {
      const parsed = new URL(effectiveEndpointUrl);
      const p = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
      if (Number.isInteger(p) && p > 0) effectiveLocalPort = p;
    } catch {
      effectiveLocalPort = targetProvider === 'magpie' ? snapshot.gatewayPort : null;
    }
  } else if (isLocalTarget && targetProvider === 'magpie') {
    effectiveLocalPort = snapshot.gatewayPort;
  }

  if (targetHarness === 'opencode') {
    if (!snapshot.opencode?.installed || !snapshot.opencode?.binary) {
      throw new Error('opencode binary not found. Install opencode or set AGY_OPENCODE_BIN.');
    }
  } else if (targetHarness === 'zcode') {
    if (!snapshot.zcode?.installed || !snapshot.zcode?.binary) {
      throw new Error(
        'ZCode runtime not found. Install /Applications/ZCode.app or set AGY_ZCODE_BIN.'
      );
    }
  } else if (targetHarness === 'codex') {
    if (!snapshot.codex?.installed || !snapshot.codex?.binary) {
      throw new Error(
        'Codex CLI not found. Install `@openai/codex` (`npm i -g @openai/codex`) or set AGY_CODEX_BIN.'
      );
    }
  } else {
    if (!snapshot.pi.installed || !snapshot.pi.binary) {
      throw new Error('pi binary not found. Install pi or set AGY_PI_BIN.');
    }
  }

  let resolvedThinking = null;
  if (thinking !== undefined && thinking !== null && thinking !== '') {
    if (
      catalogModel &&
      catalogModel.supportedLevels.length > 0 &&
      !catalogModel.supportedLevels.includes(thinking)
    ) {
      throw new Error(
        `Unsupported thinking level "${thinking}" for model "${resolvedModel}". Supported: ${catalogModel.supportedLevels.join(', ')}`
      );
    }
    resolvedThinking = thinking;
  } else if (catalogModel) {
    resolvedThinking =
      mode === 'ping'
        ? pickMinimalPingThinking(catalogModel.supportedLevels)
        : catalogModel.effectiveThinking;
  }

  const resolvedPrompt =
    mode === 'ping' ? (typeof prompt === 'string' && prompt.trim() ? prompt : PING_DEFAULT_PROMPT) : prompt;

  if (typeof resolvedPrompt !== 'string' || !resolvedPrompt.trim()) {
    throw new Error(`Prompt is required for mode "${mode}".`);
  }

  let resolvedTaskDir = null;
  if (mode === 'bench') {
    if (!taskDir || typeof taskDir !== 'string') {
      throw new Error('taskDir is required for bench mode.');
    }
    resolvedTaskDir = resolve(taskDir);
    if (!existsSync(resolvedTaskDir) || !statSync(resolvedTaskDir).isDirectory()) {
      throw new Error(`taskDir does not exist or is not a directory: ${resolvedTaskDir}`);
    }
  }

  let resolvedExecCwd = null;
  if (mode === 'exec') {
    if (!cwd || typeof cwd !== 'string') {
      throw new Error('cwd is required for exec mode.');
    }
    resolvedExecCwd = resolve(cwd);
    if (!existsSync(resolvedExecCwd) || !statSync(resolvedExecCwd).isDirectory()) {
      throw new Error(`cwd does not exist or is not a directory: ${resolvedExecCwd}`);
    }
  }

  let subagentsEntryPath = null;
  if (targetHarness === 'pi' && subagents === 'self') {
    subagentsEntryPath = join(
      sourceAgentDir,
      'npm',
      'node_modules',
      'pi-subagents-lite',
      'src',
      'index.ts'
    );
    if (!existsSync(subagentsEntryPath)) {
      throw new Error(`pi-subagents-lite entry not found: ${subagentsEntryPath}`);
    }
  }

  mkdirSync(tmpRoot, { recursive: true, mode: 0o700 });
  const runDir = join(tmpRoot, `run-${Date.now()}-${randomBytes(4).toString('hex')}`);
  mkdirSync(runDir, { mode: 0o700 });

  const startTime = performance.now();
  const runStartIso = new Date().toISOString();
  const runId = randomUUID();
  const taskKind = mapRawModeToTaskKind(mode);
  const isFreeModel = Boolean(
    catalogModel?.cost &&
      Number(catalogModel.cost.input) === 0 &&
      Number(catalogModel.cost.output) === 0
  );
  let child = null;
  let timeoutHandle = null;
  let sigkillHandle = null;
  let timedOut = false;
  let abortedBySignal = null;
  let onSigInt = null;
  let onSigTerm = null;
  let onSigHup = null;
  let onExternalAbort = null;
  let authLinkPathToClean = null;

  // Hoisted telemetry & lifecycle tracking so finally() always records observed usage after spawn
  let processSpawned = false;
  let actualProvider = null;
  let actualModel = null;
  let actualThinking = null;
  let stopReason = null;
  let turns = 0;
  let peakContextTokens = 0;
  let freshInputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let compactions = 0;
  let costUsd = 0;
  let costReported = false;
  let subagentRuns = 0;
  let ledgerFinalStatus = null;
  let ledgerFinalOk = false;

  // Lightweight live observation in ~/.config/agy-relay/jobs/ for non-ping runs
  let obsJobId = null;
  let obsJobDir = null;
  let obsStatePath = null;
  let obsState = null;
  let obsCommitted = false;
  let lastObsFlushPerf = 0;

  const buildObsTelemetry = () => {
    const denom = freshInputTokens + cacheReadTokens;
    return {
      turns,
      runTurns: turns,
      maxTurns: null,
      peakContextTokens,
      contextWindow: catalogModel?.contextWindow || null,
      freshInputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens,
      compactions,
      subagentRuns,
      costUsd: costReported ? Number(costUsd.toFixed(6)) : null,
      costReported,
      cacheHitRate: denom > 0 ? Number((cacheReadTokens / denom).toFixed(4)) : null,
      durationMs: Math.max(0, Math.round(performance.now() - startTime)),
    };
  };

  const flushObsState = (force = false) => {
    if (!obsState || !obsStatePath) return;
    const now = performance.now();
    if (!force && now - lastObsFlushPerf < 500) return;
    lastObsFlushPerf = now;
    obsState.updatedAt = new Date().toISOString();
    obsState.telemetry = buildObsTelemetry();
    obsState.runTelemetry = obsState.telemetry;
    try {
      writeJsonAtomic(obsStatePath, obsState);
    } catch {
      // non-fatal observation flush error
    }
  };

  const terminateChild = () => {
    if (!child || !child.pid) return;
    killProcessGroup(child.pid, 'SIGTERM');
    if (!sigkillHandle) {
      sigkillHandle = setTimeout(() => {
        if (child && child.pid) {
          killProcessGroup(child.pid, 'SIGKILL');
        }
      }, SIGKILL_GRACE_MS);
      sigkillHandle.unref();
    }
  };

  try {
    writeFileSync(join(runDir, 'pid'), `${process.pid}\n`, { mode: 0o600 });

    let defaultTools = [];
    let toolArgs = [];
    let contextArgs = [];
    let effectiveAllowContext = false;
    let execCwd = cwd ? resolve(cwd) : process.cwd();
    let workspaceDir = null;
    let benchBaselineTree = null;

    if (mode === 'ping') {
      defaultTools = [];
      toolArgs = ['--no-tools'];
      contextArgs = ['--no-context-files'];
      effectiveAllowContext = false;
      const emptyPingDir = join(runDir, 'empty-cwd');
      mkdirSync(emptyPingDir, { mode: 0o700 });
      execCwd = cwd ? resolve(cwd) : emptyPingDir;
    } else if (mode === 'review') {
      defaultTools = ['read', 'grep', 'find', 'ls'];
      toolArgs = ['--tools', 'read,grep,find,ls'];
      effectiveAllowContext = allowContextFiles !== false;
      contextArgs = effectiveAllowContext ? [] : ['--no-context-files'];
      execCwd = cwd ? resolve(cwd) : process.cwd();
    } else if (mode === 'bench') {
      workspaceDir = join(runDir, 'workspace');
      const taskRealRoot = safeRealpath(resolvedTaskDir);
      cpSync(resolvedTaskDir, workspaceDir, {
        recursive: true,
        filter: (src) => {
          if (src === resolvedTaskDir) return true;
          const name = basename(src);
          if (name === '.git' || name === 'node_modules') return false;
          // Refuse symlinks pointing outside resolvedTaskDir so closed-book bench cannot escape
          try {
            const lst = lstatSync(src);
            if (lst.isSymbolicLink()) {
              const targetReal = safeRealpath(src);
              if (!isPathUnder(targetReal, taskRealRoot)) {
                return false;
              }
            }
          } catch {
            return false;
          }
          return true;
        },
      });
      if (benchKind === 'edit') {
        benchBaselineTree = initBenchGitRepo(workspaceDir);
        defaultTools = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'];
        toolArgs = ['--tools', 'read,bash,edit,write,grep,find,ls'];
      } else {
        defaultTools = ['read', 'grep', 'find', 'ls'];
        toolArgs = ['--tools', 'read,grep,find,ls'];
      }
      effectiveAllowContext = allowContextFiles === true;
      contextArgs = effectiveAllowContext ? [] : ['--no-context-files'];
      execCwd = workspaceDir;
    } else if (mode === 'exec') {
      const parsedTools = parseExecTools(tools);
      defaultTools = parsedTools.defaultTools;
      toolArgs = parsedTools.noTools ? ['--no-tools'] : ['--tools', defaultTools.join(',')];
      effectiveAllowContext = allowContextFiles === true;
      contextArgs = effectiveAllowContext ? [] : ['--no-context-files'];
      execCwd = resolvedExecCwd;
    }

    const allowCwdWrite = mode === 'exec' || (mode === 'bench' && benchKind === 'edit');

    const shouldStripProxy =
      isLocalTarget &&
      (sandbox === 'seatbelt' || mode === 'review' || mode === 'bench' || mode === 'ping');

    let spawnCmd = null;
    let spawnArgs = [];
    let spawnEnv = null;

    if (targetHarness === 'opencode') {
      const ocConfigPath = join(runDir, 'opencode.json');
      const ocDbPath = join(runDir, 'opencode.db');
      const agentName = mode === 'ping' ? 'agy-ping' : mode === 'review' ? 'agy-review' : 'agy-exec';
      const ocTools = mode === 'ping' ? [] : defaultTools;
      const ocConfig = buildOpenCodeRuntimeConfig({
        agentName,
        systemPrompt: mode === 'ping' ? PING_SYSTEM_PROMPT : '',
        tools: ocTools,
        noTools: mode === 'ping' || ocTools.length === 0,
        subagents,
        allowWeb: mode === 'exec',
        webMode: mode === 'exec' ? 'auto' : 'off',
        provider: targetProvider,
        baseUrl: typeof baseUrl === 'string' && baseUrl.trim() ? baseUrl.trim() : null,
      });
      writeFileSync(ocConfigPath, JSON.stringify(ocConfig, null, 2) + '\n', { mode: 0o600 });
      chmodSync(ocConfigPath, 0o600);

      const baseEnv = buildScrubbedEnv(null, {
        stripProxy: shouldStripProxy,
        provider: targetProvider,
      });
      const python3Path = resolveExecutableOnPath(
        'python3',
        baseEnv.PATH || process.env.PATH || ''
      );
      if (python3Path) {
        const binDir = join(runDir, 'bin');
        mkdirSync(binDir, { mode: 0o700 });
        symlinkSync(python3Path, join(binDir, 'python'));
        baseEnv.PATH = baseEnv.PATH ? `${binDir}${delimiter}${baseEnv.PATH}` : binDir;
      }

      const ocEnv = buildOpenCodeEnv({
        baseEnv,
        dbPath: ocDbPath,
        configPath: ocConfigPath,
        provider: targetProvider,
        allowContextFiles: effectiveAllowContext,
        sandbox,
        runtimeDir: runDir,
      });

      const ocArgs = buildOpenCodeRunArgs({
        provider: targetProvider,
        rawModelId,
        thinking: resolvedThinking,
        agentName,
        atFiles,
        prompt: resolvedPrompt,
      });

      spawnCmd = snapshot.opencode.binary;
      spawnArgs = ocArgs;
      spawnEnv = ocEnv;

      if (sandbox === 'seatbelt') {
        const runHomeDir = join(runDir, 'home');
        const runTmpDir = join(runDir, 'tmp');
        mkdirSync(runHomeDir, { mode: 0o700 });
        mkdirSync(runTmpDir, { mode: 0o700 });
        spawnEnv.HOME = safeRealpath(runHomeDir);
        spawnEnv.TMPDIR = safeRealpath(runTmpDir);

        const ocAllowRead = [...allowReadFiles];
        const hostOcCfg = join(resolveOpenCodeConfigDir(), 'opencode.json');
        const hostOcAuth = join(resolveOpenCodeDataDir(), 'auth.json');
        if (existsSync(hostOcCfg)) ocAllowRead.push(hostOcCfg);
        if (existsSync(hostOcAuth)) ocAllowRead.push(hostOcAuth);

        const profileText = buildSeatbeltProfile({
          harness: 'opencode',
          denyRoots,
          allowReadFiles: ocAllowRead,
          allowCwdWrite,
          allowedLocalPorts: effectiveLocalPort ? [effectiveLocalPort] : [],
          allowRemoteNetwork: !isLocalTarget,
          execCwd,
          runDir,
          piBinary: snapshot.opencode.binary,
          sourceAgentDir,
          nodeExecPath: process.execPath,
          subagents,
        });
        const profilePath = join(runDir, 'seatbelt.sb');
        writeFileSync(profilePath, profileText, { mode: 0o600 });
        spawnCmd = SEATBELT_BIN;
        spawnArgs = ['-f', profilePath, snapshot.opencode.binary, ...ocArgs];
      }
    } else if (targetHarness === 'zcode') {
      const baseEnv = buildScrubbedEnv(null, {
        stripProxy: shouldStripProxy,
        provider: targetProvider,
      });
      const python3Path = resolveExecutableOnPath(
        'python3',
        baseEnv.PATH || process.env.PATH || ''
      );
      if (python3Path) {
        const binDir = join(runDir, 'bin');
        mkdirSync(binDir, { mode: 0o700 });
        symlinkSync(python3Path, join(binDir, 'python'));
        baseEnv.PATH = baseEnv.PATH ? `${binDir}${delimiter}${baseEnv.PATH}` : binDir;
      }

      const zcRuntime = prepareZCodeRuntime({
        install: snapshot.zcode,
        runtimeDir: runDir,
        execCwd,
        targetProvider,
        rawModelId,
        authType: selection.authType,
        thinking: resolvedThinking,
        mode,
        allowWrite: allowCwdWrite,
        tools: defaultTools,
        noTools: defaultTools.length === 0,
        subagents,
        allowWeb: mode === 'exec',
        webMode: mode === 'exec' ? 'auto' : 'off',
        baseUrl: effectiveBaseUrl,
        baseEnv,
        shouldStripProxy,
        atFiles,
        prompt: resolvedPrompt,
      });

      spawnCmd = zcRuntime.command;
      spawnArgs = zcRuntime.args;
      spawnEnv = zcRuntime.env;

      if (sandbox === 'seatbelt') {
        const zcAllowReadFiles = [
          ...allowReadFiles,
          ...zcRuntime.allowReadFiles,
          ZCODE_KEYRING_HOOK_PATH,
        ];
        const zcAllowReadSubpaths = Array.isArray(zcRuntime.allowReadSubpaths)
          ? zcRuntime.allowReadSubpaths
          : zcRuntime.appDir
            ? [zcRuntime.appDir]
            : [];
        const profileText = buildSeatbeltProfile({
          harness: 'zcode',
          denyRoots,
          allowReadFiles: zcAllowReadFiles,
          allowReadSubpaths: zcAllowReadSubpaths,
          extraPostRwSubpaths: zcRuntime.extraPostRwSubpaths || [],
          allowCwdWrite,
          allowedLocalPorts: effectiveLocalPort ? [effectiveLocalPort] : [],
          allowRemoteNetwork: !isLocalTarget,
          execCwd,
          runDir,
          piBinary: zcRuntime.command,
          sourceAgentDir,
          nodeExecPath: process.execPath,
          subagents,
        });
        const profilePath = join(runDir, 'seatbelt.sb');
        writeFileSync(profilePath, profileText, { mode: 0o600 });
        spawnCmd = SEATBELT_BIN;
        spawnArgs = ['-f', profilePath, zcRuntime.command, ...zcRuntime.args];
      }
    } else if (targetHarness === 'codex') {
      const baseEnv = buildScrubbedEnv(null, {
        stripProxy: shouldStripProxy,
        provider: targetProvider,
      });
      const python3Path = resolveExecutableOnPath(
        'python3',
        baseEnv.PATH || process.env.PATH || ''
      );
      if (python3Path) {
        const binDir = join(runDir, 'bin');
        mkdirSync(binDir, { mode: 0o700 });
        symlinkSync(python3Path, join(binDir, 'python'));
        baseEnv.PATH = baseEnv.PATH ? `${binDir}${delimiter}${baseEnv.PATH}` : binDir;
      }

      const cxRuntime = prepareCodexRuntime({
        binary: snapshot.codex.binary,
        runtimeDir: runDir,
        execCwd,
        targetProvider,
        rawModelId,
        authType: selection.authType,
        thinking: resolvedThinking,
        mode,
        allowWrite: allowCwdWrite,
        noTools: mode === 'ping' || defaultTools.length === 0,
        subagents,
        allowWeb: mode === 'exec',
        webMode: mode === 'exec' ? 'auto' : 'off',
        allowContextFiles: effectiveAllowContext,
        sandbox,
        systemPrompt: mode === 'ping' ? PING_SYSTEM_PROMPT : '',
        catalogModel,
        baseUrl: effectiveBaseUrl,
        baseEnv,
        shouldStripProxy,
        atFiles,
        prompt: resolvedPrompt,
      });

      spawnCmd = cxRuntime.command;
      spawnArgs = cxRuntime.args;
      spawnEnv = cxRuntime.env;

      if (sandbox === 'seatbelt') {
        const cxAllowReadFiles = [...allowReadFiles, ...cxRuntime.allowReadFiles];
        const cxAllowReadSubpaths = Array.isArray(cxRuntime.allowReadSubpaths)
          ? cxRuntime.allowReadSubpaths
          : [];
        const profileText = buildSeatbeltProfile({
          harness: 'codex',
          denyRoots,
          allowReadFiles: cxAllowReadFiles,
          allowReadSubpaths: cxAllowReadSubpaths,
          allowCwdWrite,
          allowedLocalPorts: effectiveLocalPort ? [effectiveLocalPort] : [],
          allowRemoteNetwork: !isLocalTarget,
          execCwd,
          runDir,
          piBinary: cxRuntime.command,
          sourceAgentDir,
          nodeExecPath: process.execPath,
          subagents,
        });
        const profilePath = join(runDir, 'seatbelt.sb');
        writeFileSync(profilePath, profileText, { mode: 0o600 });
        spawnCmd = SEATBELT_BIN;
        spawnArgs = ['-f', profilePath, cxRuntime.command, ...cxRuntime.args];
      }
    } else {
      const agentDir = join(runDir, 'agent');
      mkdirSync(agentDir, { mode: 0o700 });
      mkdirSync(join(agentDir, 'agents'), { mode: 0o700 });

      const authTypes = readPiAuthTypes(sourceAgentDir);
      const useOAuthSymlink =
        selection.authType === 'oauth' || authTypes.get(targetProvider) === 'oauth';
      const authMount = mountPiAuth(sourceAgentDir, agentDir, {
        useOAuthSymlink,
        targetProvider,
        baseDir: runDir,
      });
      if (authMount.mounted) {
        authLinkPathToClean = join(agentDir, 'auth.json');
      }

      copyPiModelsAndRewriteBaseUrl({
        sourceAgentDir,
        agentDir,
        targetProvider,
        baseUrl: effectiveBaseUrl,
      });

      if (subagents === 'self') {
        writePiSubagentsConfig(agentDir);
      }

      if (subagents === 'self' && toolArgs[0] === '--tools') {
        const cliTools = [...defaultTools];
        for (const extTool of SUBAGENT_EXTENSION_TOOLS) {
          if (!cliTools.includes(extTool)) {
            cliTools.push(extTool);
          }
        }
        toolArgs = ['--tools', cliTools.join(',')];
      }

      writePiSettings({
        agentDir,
        targetProvider,
        rawModelId,
        resolvedThinking,
        catalogModel,
        allowImages,
        defaultTools,
      });

      const scrubbedEnv = buildScrubbedEnv(agentDir, {
        stripProxy: shouldStripProxy,
        provider: targetProvider,
      });
      const python3Path = resolveExecutableOnPath(
        'python3',
        scrubbedEnv.PATH || process.env.PATH || ''
      );
      if (python3Path) {
        const binDir = join(runDir, 'bin');
        mkdirSync(binDir, { mode: 0o700 });
        symlinkSync(python3Path, join(binDir, 'python'));
        scrubbedEnv.PATH = scrubbedEnv.PATH ? `${binDir}${delimiter}${scrubbedEnv.PATH}` : binDir;
      }

      const normalizedAtFiles = normalizeAtFiles(atFiles);
      const extensionArgs =
        subagents === 'self' ? ['--no-extensions', '-e', subagentsEntryPath] : ['--no-extensions'];
      const args = [
        '-p',
        '--mode',
        'json',
        '--no-session',
        '--provider',
        targetProvider,
        '--model',
        rawModelId,
        ...(mode === 'ping' ? ['--system-prompt', PING_SYSTEM_PROMPT] : []),
        ...(resolvedThinking ? ['--thinking', resolvedThinking] : []),
        ...toolArgs,
        ...extensionArgs,
        '--no-mcp',
        '--no-skills',
        '--no-prompt-templates',
        '--no-themes',
        '--no-approve',
        ...contextArgs,
        ...normalizedAtFiles,
        '--',
        resolvedPrompt,
      ];

      spawnCmd = snapshot.pi.binary;
      spawnArgs = args;
      spawnEnv = scrubbedEnv;

      if (sandbox === 'seatbelt') {
        const runHomeDir = join(runDir, 'home');
        const runTmpDir = join(runDir, 'tmp');
        mkdirSync(runHomeDir, { mode: 0o700 });
        mkdirSync(runTmpDir, { mode: 0o700 });
        spawnEnv.HOME = safeRealpath(runHomeDir);
        spawnEnv.TMPDIR = safeRealpath(runTmpDir);

        const extraRwFiles = [];
        const extraRwSubpaths = [];
        if (authMount.mode === 'symlink' && authMount.sourceRealPath) {
          extraRwFiles.push(authMount.sourceRealPath);
          extraRwSubpaths.push(`${authMount.sourceRealPath}.lock`);
        }

        const profileText = buildSeatbeltProfile({
          harness: 'pi',
          denyRoots,
          allowReadFiles,
          extraRwSubpaths,
          extraRwFiles,
          allowCwdWrite,
          allowedLocalPorts: effectiveLocalPort ? [effectiveLocalPort] : [],
          allowRemoteNetwork: !isLocalTarget,
          execCwd,
          runDir,
          piBinary: snapshot.pi.binary,
          sourceAgentDir,
          nodeExecPath: process.execPath,
          subagents,
        });
        const profilePath = join(runDir, 'seatbelt.sb');
        writeFileSync(profilePath, profileText, { mode: 0o600 });
        spawnCmd = SEATBELT_BIN;
        spawnArgs = ['-f', profilePath, snapshot.pi.binary, ...args];
      }
    }

    if (abortSignal?.aborted) {
      abortedBySignal = 'ABORT';
      const err = new Error(`${targetHarness} task aborted before spawn`);
      err.code = 'EABORTED';
      throw err;
    }

    child = spawn(spawnCmd, spawnArgs, {
      cwd: execCwd,
      env: spawnEnv,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    if (child.pid) {
      processSpawned = true;
      writeFileSync(join(runDir, 'child-pid'), `${child.pid}\n`, { mode: 0o600 });

      if (mode !== 'ping') {
        try {
          obsJobId = generateJobId(new Date(), { prefix: 'r' });
          obsJobDir = resolveJobDir(obsJobId);
          obsStatePath = join(obsJobDir, 'state.json');
          mkdirSync(obsJobDir, { recursive: true, mode: 0o700 });
          const obsIdentity = inferModelIdentity({
            model: resolvedModel,
            harness: targetHarness,
            provider: targetProvider,
          });
          const derivedTitle =
            typeof title === 'string' && title.trim()
              ? normalizeWorkerTitle(title, 120) || title.trim()
              : normalizeWorkerTitle(redactText(String(resolvedPrompt || prompt || mode), 240), 120) ||
                `${mode}: ${resolvedModel}`;
          writeJsonAtomic(join(obsJobDir, 'meta.json'), {
            jobId: obsJobId,
            title: derivedTitle,
            taskKind,
            rawMode: mode,
            sessionMode: 'oneshot',
            benchKind: mode === 'bench' ? benchKind : null,
            harness: obsIdentity.harness,
            provider: obsIdentity.provider,
            channel: obsIdentity.channel,
            preset: mode === 'review' ? 'clean-room' : mode,
            model: resolvedModel,
            thinking: resolvedThinking,
            cwd: execCwd,
            createdAt: runStartIso,
          });
          obsState = {
            jobId: obsJobId,
            title: derivedTitle,
            taskKind,
            rawMode: mode,
            sessionMode: 'oneshot',
            benchKind: mode === 'bench' ? benchKind : null,
            harness: obsIdentity.harness,
            provider: obsIdentity.provider,
            channel: obsIdentity.channel,
            preset: mode === 'review' ? 'clean-room' : mode,
            model: resolvedModel,
            thinking: resolvedThinking,
            cwd: execCwd,
            status: 'running',
            runSeq: 1,
            supervisorPid: process.pid,
            supervisorStartTime: getProcessStartTime(process.pid),
            childPid: child.pid,
            childStartTime: getProcessStartTime(child.pid),
            startedAt: runStartIso,
            lastRunStartedAt: runStartIso,
            updatedAt: runStartIso,
            finishedAt: null,
            closedAt: null,
            sessionExpired: true,
            currentActivity: `Running ${mode}...`,
            telemetry: buildObsTelemetry(),
            runTelemetry: buildObsTelemetry(),
            alert: null,
            verification: null,
            diffSummary: null,
            whitelistViolation: null,
            lastError: null,
          };
          writeJsonAtomic(obsStatePath, obsState);
          appendJobEvent(obsJobDir, {
            type: 'run_start',
            action: mode,
            runSeq: 1,
            harness: targetHarness,
            model: resolvedModel,
            preset: mode,
            promptPreview: redactText(String(prompt || ''), 120),
          });
        } catch {
          obsJobId = null;
          obsJobDir = null;
          obsStatePath = null;
          obsState = null;
        }
      }
    }

    const handleSignal = (sig) => {
      abortedBySignal = sig;
      terminateChild();
    };
    onSigInt = () => handleSignal('SIGINT');
    onSigTerm = () => handleSignal('SIGTERM');
    onSigHup = () => handleSignal('SIGHUP');
    process.once('SIGINT', onSigInt);
    process.once('SIGTERM', onSigTerm);
    process.once('SIGHUP', onSigHup);
    if (abortSignal) {
      onExternalAbort = () => handleSignal('ABORT');
      abortSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    if (Number.isFinite(timeoutSec) && timeoutSec > 0) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, timeoutSec * 1000);
      timeoutHandle.unref();
    }

    let finalText = '';
    let lastAssistantText = '';
    let lastNonEmptyText = '';
    let seenAssistantMessageEnd = false;
    let eventError = null;
    let unresolvedError = false;
    const stderrChunks = [];

    const recordAssistantMessage = (msg) => {
      turns += 1;
      if (typeof msg.provider === 'string' && msg.provider) {
        actualProvider = msg.provider;
      }
      if (typeof msg.model === 'string' && msg.model) {
        actualModel = msg.model;
      }
      if (typeof msg.thinkingLevel === 'string' && msg.thinkingLevel) {
        actualThinking = msg.thinkingLevel;
      }
      if (typeof msg.stopReason === 'string' && msg.stopReason) {
        stopReason = msg.stopReason;
      }
      const text = extractTextFromContent(msg.content).trim();
      lastAssistantText = text;
      if (text) {
        lastNonEmptyText = text;
      }
      if (typeof msg.errorMessage === 'string' && msg.errorMessage) {
        eventError = msg.errorMessage;
        unresolvedError = true;
      } else if (msg.stopReason === 'error') {
        unresolvedError = true;
      } else if (text && (!msg.stopReason || msg.stopReason === 'stop' || msg.stopReason === 'end_turn')) {
        unresolvedError = false;
      }
      const usage = msg.usage;
      if (usage && typeof usage === 'object') {
        const inp = Number(usage.input || 0);
        const cacheRead = Number(usage.cacheRead || 0);
        const cacheWrite = Number(usage.cacheWrite || 0);
        const out = Number(usage.output || 0);
        const contextTokens = inp + cacheRead + cacheWrite;
        if (contextTokens > peakContextTokens) {
          peakContextTokens = contextTokens;
        }
        freshInputTokens += inp;
        cacheReadTokens += cacheRead;
        cacheWriteTokens += cacheWrite;
        outputTokens += out;
        if (hasReportedCost(usage)) {
          costReported = true;
          costUsd += extractCostUsd(usage);
        }
      }
      if (obsState) {
        obsState.currentActivity = `Turn ${turns} completed`;
        flushObsState(false);
      }
    };

    const seenSubagentToolCallIds = new Set();

    const recordSubagentDetails = (details, toolCallId) => {
      if (!details || typeof details !== 'object') return;
      const hasStats =
        typeof details.input === 'number' ||
        typeof details.output === 'number' ||
        typeof details.cacheRead === 'number' ||
        typeof details.cacheWrite === 'number' ||
        typeof details.cost === 'number' ||
        (details.cost && typeof details.cost === 'object') ||
        typeof details.turnCount === 'number';
      if (!hasStats) return;
      if (toolCallId) {
        if (seenSubagentToolCallIds.has(toolCallId)) return;
        seenSubagentToolCallIds.add(toolCallId);
      }

      freshInputTokens += Number(details.input || 0);
      cacheReadTokens += Number(details.cacheRead || 0);
      cacheWriteTokens += Number(details.cacheWrite || 0);
      outputTokens += Number(details.output || 0);
      if (typeof details.cost === 'number' && Number.isFinite(details.cost)) {
        costUsd += details.cost;
      } else if (details.cost && typeof details.cost === 'object') {
        costUsd += extractCostUsd({ cost: details.cost });
      }
      subagentRuns += 1;
    };

    const rl = readline.createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
    });

    let ocStepTextParts = [];
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let event;
      try {
        event = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!event || typeof event !== 'object') return;

      if (targetHarness === 'opencode') {
        const parsed = parseOpenCodeEvent(event);
        if (!parsed) return;
        if (parsed.kind === 'turn_start') {
          ocStepTextParts = [];
        } else if (parsed.kind === 'text') {
          if (parsed.text) {
            ocStepTextParts.push(parsed.text);
            const joined = ocStepTextParts.join('\n').trim();
            if (joined) {
              lastNonEmptyText = joined;
            }
          }
        } else if (parsed.kind === 'turn_end') {
          turns += 1;
          stopReason = parsed.stopReason || stopReason;
          const u = parsed.usage;
          const contextTokens = u.input + u.cacheRead + u.cacheWrite;
          if (contextTokens > peakContextTokens) {
            peakContextTokens = contextTokens;
          }
          freshInputTokens += u.input;
          cacheReadTokens += u.cacheRead;
          cacheWriteTokens += u.cacheWrite;
          outputTokens += u.output;
          reasoningTokens += u.reasoning || 0;
          if (parsed.costReported && typeof parsed.costUsd === 'number') {
            costReported = true;
            costUsd += parsed.costUsd;
          }
          if (obsState) {
            obsState.currentActivity = `Turn ${turns} completed`;
            flushObsState(false);
          }
          const stepText = ocStepTextParts.join('\n').trim();
          lastAssistantText = stepText;
          if (stepText) {
            lastNonEmptyText = stepText;
          }
          if (parsed.stopReason === 'stop' || parsed.stopReason === 'end_turn') {
            unresolvedError = false;
          }
        } else if (parsed.kind === 'error') {
          eventError = parsed.message;
          stopReason = 'error';
          unresolvedError = true;
        }
        return;
      }

      if (targetHarness === 'zcode') {
        const parsed = parseZCodeEvent(event);
        if (!parsed) return;
        if (parsed.kind === 'model_observed') {
          if (parsed.observedProviderId) actualProvider = parsed.observedProviderId;
          if (parsed.observedModelId) actualModel = parsed.observedModelId;
          // In-stream silent fallback guard: abort immediately if ZCode routed to a different provider/model
          if (
            (parsed.observedProviderId && parsed.observedProviderId !== targetProvider) ||
            (parsed.observedModelId && parsed.observedModelId !== rawModelId)
          ) {
            eventError = `ZCode silently fell back from ${targetProvider}/${rawModelId} to ${parsed.observedProviderId || 'unknown'}/${parsed.observedModelId || 'unknown'}. Verify provider credentials or run zcode-login.`;
            stopReason = 'error';
            unresolvedError = true;
            terminateChild();
          }
        } else if (parsed.kind === 'text') {
          if (parsed.text) {
            ocStepTextParts.push(parsed.text);
            const joined = ocStepTextParts.join('').trim();
            if (joined) lastNonEmptyText = joined;
          }
        } else if (parsed.kind === 'result') {
          turns = Math.max(turns, parsed.modelRequestCount || 1);
          stopReason = parsed.stopReason || 'stop';
          const u = parsed.usage;
          if (u.contextUsed > peakContextTokens) peakContextTokens = u.contextUsed;
          freshInputTokens += u.input;
          cacheReadTokens += u.cacheRead;
          cacheWriteTokens += u.cacheWrite;
          outputTokens += u.output;
          reasoningTokens += u.reasoning || 0;
          if (parsed.costReported && typeof parsed.costUsd === 'number') {
            costReported = true;
            costUsd += parsed.costUsd;
          }
          if (obsState) {
            obsState.currentActivity = `Turn ${turns} completed`;
            flushObsState(false);
          }
          lastAssistantText = parsed.text || ocStepTextParts.join('').trim();
          if (lastAssistantText) lastNonEmptyText = lastAssistantText;
          if (stopReason === 'stop' || stopReason === 'end_turn') {
            unresolvedError = false;
          }
        } else if (parsed.kind === 'error') {
          if (parsed.observedProviderId) actualProvider = parsed.observedProviderId;
          if (parsed.observedModelId) actualModel = parsed.observedModelId;
          eventError = parsed.message;
          stopReason = 'error';
          unresolvedError = true;
        }
        return;
      }

      if (targetHarness === 'codex') {
        const parsed = parseCodexEvent(event);
        if (!parsed) return;
        if (parsed.kind === 'turn_start') {
          ocStepTextParts = [];
          if (obsState) {
            obsState.currentActivity = `Turn ${turns + 1} thinking...`;
            flushObsState(false);
          }
        } else if (parsed.kind === 'activity') {
          if (obsState && parsed.label) {
            obsState.currentActivity = parsed.label;
            flushObsState(false);
          }
        } else if (parsed.kind === 'text') {
          if (parsed.text) {
            const trimmedText = parsed.text.trim();
            if (trimmedText) {
              if (parsed.phase === 'final_answer' || !parsed.phase) {
                ocStepTextParts = [trimmedText];
                lastAssistantText = trimmedText;
                lastNonEmptyText = trimmedText;
              } else if (!lastNonEmptyText) {
                lastNonEmptyText = trimmedText;
              }
            }
          }
        } else if (parsed.kind === 'tool_use') {
          if (obsState) {
            obsState.currentActivity = `Running ${parsed.toolName || 'tool'}`;
            flushObsState(false);
          }
        } else if (parsed.kind === 'turn_end') {
          turns += 1;
          stopReason = parsed.stopReason || 'stop';
          const u = parsed.usage;
          if (u.contextUsed > peakContextTokens) peakContextTokens = u.contextUsed;
          freshInputTokens += u.input;
          cacheReadTokens += u.cacheRead;
          cacheWriteTokens += u.cacheWrite;
          outputTokens += u.output;
          reasoningTokens += u.reasoning || 0;
          if (parsed.costReported && typeof parsed.costUsd === 'number') {
            costReported = true;
            costUsd += parsed.costUsd;
          }
          if (obsState) {
            obsState.currentActivity = `Turn ${turns} completed`;
            flushObsState(false);
          }
          if (ocStepTextParts.length > 0) {
            const stepText = ocStepTextParts.join('\n').trim();
            if (stepText) {
              lastAssistantText = stepText;
              lastNonEmptyText = stepText;
            }
          }
          if (stopReason === 'stop' || stopReason === 'end_turn') {
            unresolvedError = false;
          }
        } else if (parsed.kind === 'error') {
          eventError = parsed.message;
          stopReason = 'error';
          unresolvedError = true;
        }
        return;
      }

      if (event.type === 'message_end' && event.message?.role === 'assistant') {
        seenAssistantMessageEnd = true;
        recordAssistantMessage(event.message);
      } else if (
        event.type === 'message_end' &&
        event.message?.role === 'custom' &&
        event.message?.customType === 'subagent-result'
      ) {
        recordSubagentDetails(event.message.details, event.message.toolCallId);
      } else if (
        event.type === 'tool_execution_end' &&
        event.toolName === 'Agent' &&
        !event.isError
      ) {
        recordSubagentDetails(event.result?.details, event.toolCallId || event.id);
      } else if (
        event.type === 'turn_end' &&
        !seenAssistantMessageEnd &&
        event.message?.role === 'assistant'
      ) {
        recordAssistantMessage(event.message);
      } else if (
        event.type === 'compaction' ||
        event.type === 'compaction_end' ||
        event.type === 'auto_compaction_end'
      ) {
        compactions += 1;
      } else if (event.type === 'agent_end' && Array.isArray(event.messages) && !seenAssistantMessageEnd) {
        for (let i = event.messages.length - 1; i >= 0; i -= 1) {
          const msg = event.messages[i];
          if (msg && msg.role === 'assistant') {
            const text = extractTextFromContent(msg.content).trim();
            lastAssistantText = text;
            if (text) {
              lastNonEmptyText = text;
            }
            break;
          }
        }
      } else if (event.type === 'error') {
        eventError = event.message || event.error || JSON.stringify(event);
        unresolvedError = true;
      }
    });

    let stderrTotalChars = 0;
    child.stderr.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      stderrChunks.push(str);
      stderrTotalChars += str.length;
      while (stderrTotalChars > MAX_STDERR_CHARS * 2 && stderrChunks.length > 1) {
        const dropped = stderrChunks.shift();
        stderrTotalChars -= dropped.length;
      }
    });

    const { exitCode, signalCode, spawnError } = await new Promise((resolveExit) => {
      let done = false;
      let drainTimer = null;
      let observedExit = null;
      const finish = (info) => {
        if (done) return;
        done = true;
        if (drainTimer) clearTimeout(drainTimer);
        resolveExit(info);
      };
      child.once('exit', (code, signal) => {
        observedExit = { exitCode: code, signalCode: signal };
        if (!drainTimer) {
          drainTimer = setTimeout(() => {
            if (child?.pid) killProcessGroup(child.pid, 'SIGKILL');
            child.stdout?.destroy();
            child.stderr?.destroy();
            finish({ ...observedExit, spawnError: null });
          }, PIPE_DRAIN_GRACE_MS);
          drainTimer.unref();
        }
      });
      child.once('error', (err) => finish({ exitCode: null, signalCode: null, spawnError: err }));
      child.once('close', (code, signal) =>
        finish({
          exitCode: code ?? observedExit?.exitCode ?? null,
          signalCode: signal ?? observedExit?.signalCode ?? null,
          spawnError: null,
        })
      );
    });

    rl.close();

    // Sweep any lingering descendants in the child process group immediately after exit
    if (child?.pid) {
      killProcessGroup(child.pid, 'SIGKILL');
    }

    if (spawnError) {
      throw spawnError;
    }

    finalText = lastAssistantText;

    let diff;
    let diffError = null;
    if (mode === 'bench' && benchKind === 'edit' && workspaceDir) {
      try {
        diff = captureBenchGitDiff(workspaceDir, benchBaselineTree);
      } catch (err) {
        diffError = err instanceof Error ? err.message : String(err);
      }
    }

    const durationMs = Math.max(0, Math.round(performance.now() - startTime));
    const roundedCostUsd = Number(costUsd.toFixed(6));
    const rawStderr = stderrChunks.join('');
    const stderrText = redactText(
      rawStderr.length > MAX_STDERR_CHARS ? rawStderr.slice(-MAX_STDERR_CHARS) : rawStderr,
      2000
    );
    const requiresFinalText =
      mode === 'review' || mode === 'ping' || (mode === 'bench' && benchKind === 'review');
    const badStopReason =
      stopReason && stopReason !== 'stop' && stopReason !== 'end_turn' ? stopReason : null;

    let failureDetail = null;
    if (exitCode !== 0 || stopReason === 'error') {
      failureDetail = eventError || stderrText || `exit code ${exitCode} (signal: ${signalCode || 'none'})`;
    } else if (unresolvedError) {
      failureDetail = eventError || 'pi emitted an error event before completing';
    } else if (requiresFinalText && badStopReason) {
      failureDetail = `incomplete stopReason: ${badStopReason}`;
    } else if (requiresFinalText && !finalText) {
      failureDetail = 'empty final assistant response';
    } else if (diffError) {
      failureDetail = `failed to capture bench git diff: ${diffError}`;
    }

    const resolvedActualProvider =
      actualProvider || (targetHarness === 'opencode' ? null : targetProvider);
    const formattedActualModel = formatCanonicalLedgerModelId({
      harness: targetHarness,
      provider: resolvedActualProvider,
      model: targetHarness === 'opencode' ? resolvedModel : actualModel || rawModelId,
      fallbackModel: resolvedModel,
    });

    const overallOk = !timedOut && !abortedBySignal && !failureDetail;
    ledgerFinalOk = overallOk;
    ledgerFinalStatus = timedOut
      ? 'timeout'
      : abortedBySignal
        ? 'aborted'
        : failureDetail
          ? 'failed'
          : 'success';

    const baseResult = {
      ok: overallOk,
      mode,
      taskKind,
      harness: targetHarness,
      requestedModel: resolvedModel,
      requestedThinking: resolvedThinking,
      model: formattedActualModel,
      actualProvider: resolvedActualProvider,
      actualModel: formattedActualModel,
      actualThinking: actualThinking || resolvedThinking,
      piVersion: targetHarness === 'pi' ? snapshot.pi.version || null : null,
      opencodeVersion: targetHarness === 'opencode' ? snapshot.opencode?.version || null : null,
      zcodeVersion: targetHarness === 'zcode' ? snapshot.zcode?.version || null : null,
      codexVersion: targetHarness === 'codex' ? snapshot.codex?.version || null : null,
      ...(targetHarness === 'zcode' && snapshot.zcode?.appVersion
        ? { zcodeAppVersion: snapshot.zcode.appVersion }
        : {}),
      subagentsMode: subagents,
      subagentRuns,
      stopReason,
      turns,
      peakContextTokens,
      freshInputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens,
      compactions,
      costUsd: roundedCostUsd,
      costReported,
      durationMs,
      finalText,
      ...(!finalText && lastNonEmptyText ? { partialText: lastNonEmptyText } : {}),
      ...(mode === 'bench' && benchKind === 'edit' && diff !== undefined ? { diff } : {}),
    };

    if (obsState && obsStatePath) {
      const nowIso = new Date().toISOString();
      const obsStatus = abortedBySignal ? 'stopped' : overallOk ? 'completed' : 'failed';
      obsState.status = obsStatus;
      obsState.supervisorPid = null;
      obsState.supervisorStartTime = null;
      obsState.childPid = null;
      obsState.childStartTime = null;
      obsState.updatedAt = nowIso;
      obsState.finishedAt = nowIso;
      obsState.model = formattedActualModel;
      obsState.provider = resolvedActualProvider || obsState.provider;
      obsState.currentActivity = obsStatus === 'completed' ? 'Completed' : obsStatus === 'stopped' ? 'Stopped' : 'Failed';
      obsState.telemetry = buildObsTelemetry();
      obsState.runTelemetry = obsState.telemetry;
      obsState.lastError = overallOk
        ? null
        : timedOut
          ? `Timed out after ${timeoutSec}s`
          : abortedBySignal
            ? `Aborted by ${abortedBySignal}`
            : failureDetail || null;
      try {
        writeJsonAtomic(obsStatePath, obsState);
        obsCommitted = true;
        appendJobEvent(obsJobDir, {
          type: 'run_end',
          runSeq: 1,
          status: obsStatus,
          ok: overallOk,
          ...(obsState.lastError ? { error: redactText(obsState.lastError, 120) } : {}),
        });
      } catch {
        // non-fatal
      }
    }

    if (timedOut) {
      const err = new Error(`${targetHarness} task timed out after ${timeoutSec}s (model: ${resolvedModel})`);
      err.code = 'ETIMEDOUT';
      err.result = baseResult;
      throw err;
    }

    if (abortedBySignal) {
      const err = new Error(`${targetHarness} task aborted by ${abortedBySignal}`);
      err.code = 'EABORTED';
      err.result = baseResult;
      throw err;
    }

    if (failureDetail) {
      const err = new Error(`${targetHarness} task failed (${resolvedModel}): ${failureDetail}`);
      err.code = diffError ? 'EDIFFFAILED' : 'EPIFAILED';
      err.exitCode = exitCode;
      err.result = baseResult;
      throw err;
    }

    return baseResult;
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    if (sigkillHandle) clearTimeout(sigkillHandle);
    if (onSigInt) process.off('SIGINT', onSigInt);
    if (onSigTerm) process.off('SIGTERM', onSigTerm);
    if (onSigHup) process.off('SIGHUP', onSigHup);
    if (abortSignal && onExternalAbort) {
      abortSignal.removeEventListener('abort', onExternalAbort);
    }

    if (child && child.pid) {
      killProcessGroup(child.pid, 'SIGKILL');
    }

    if (obsState && obsStatePath && !obsCommitted) {
      const nowIso = new Date().toISOString();
      const obsStatus = abortedBySignal ? 'stopped' : 'failed';
      obsState.status = obsStatus;
      obsState.supervisorPid = null;
      obsState.supervisorStartTime = null;
      obsState.childPid = null;
      obsState.childStartTime = null;
      obsState.updatedAt = nowIso;
      obsState.finishedAt = nowIso;
      obsState.currentActivity = obsStatus === 'stopped' ? 'Stopped' : 'Failed';
      obsState.telemetry = buildObsTelemetry();
      obsState.runTelemetry = obsState.telemetry;
      try {
        writeJsonAtomic(obsStatePath, obsState);
        obsCommitted = true;
      } catch {
        // ignore
      }
    }

    if (processSpawned && resolvedModel) {
      const resolvedActualProvider =
        actualProvider || (targetHarness === 'opencode' ? null : targetProvider);
      const ledgerModel = formatCanonicalLedgerModelId({
        harness: targetHarness,
        provider: resolvedActualProvider,
        model: targetHarness === 'opencode' ? resolvedModel : actualModel || rawModelId,
        fallbackModel: resolvedModel,
      });
      const finalStatus =
        ledgerFinalStatus ||
        (timedOut ? 'timeout' : abortedBySignal ? 'aborted' : 'failed');
      const finalOk = ledgerFinalStatus ? ledgerFinalOk : false;
      const idemKey =
        mode === 'bench' && batchId != null && batchIndex != null
          ? `bench:${batchId}:${batchIndex}`
          : `run:${runId}`;
      try {
        appendUsageLedger(
          buildUsageLedgerEntry({
            idempotencyKey: idemKey,
            taskKind,
            rawMode: mode,
            sessionMode: 'oneshot',
            source,
            harness: targetHarness,
            provider: resolvedActualProvider,
            requestedModel: resolvedModel,
            model: ledgerModel,
            thinking: actualThinking || resolvedThinking,
            status: finalStatus,
            ok: finalOk,
            turns,
            freshInputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            outputTokens,
            reasoningTokens,
            costUsd: costReported ? Number(costUsd.toFixed(6)) : null,
            costReported,
            ...(targetHarness === 'codex' && targetProvider === 'openai' && selection.authType === 'oauth'
              ? { billingType: 'subscription' }
              : {}),
            isFreeModel,
            usageQuality:
              finalStatus === 'timeout' || finalStatus === 'aborted'
                ? turns > 0 || outputTokens > 0 || freshInputTokens > 0
                  ? 'partial'
                  : 'unknown'
                : 'complete',
            durationMs: Math.max(0, Math.round(performance.now() - startTime)),
            ...(obsJobId ? { jobId: obsJobId } : {}),
            ...(mode === 'bench' ? { benchKind, batchId, batchIndex } : {}),
          })
        );
      } catch {
        // Never override primary task error or block cleanup
      }
    }

    if (authLinkPathToClean) {
      removeEphemeralFile(authLinkPathToClean, { baseDir: runDir });
    }

    try {
      rmSync(runDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failure
    }
  }
}

export async function runBenchMatrix({
  taskDir,
  benchKind = 'review',
  harness,
  modelIds = [],
  concurrency = 3,
  prompt,
  allowContextFiles = false,
  timeoutSec = 0,
  tmpRoot = DEFAULT_TMP_ROOT,
  abortSignal = null,
} = {}) {
  if (!Array.isArray(modelIds) || modelIds.length === 0) {
    throw new Error('modelIds must be a non-empty array.');
  }

  const batchId = randomUUID().slice(0, 12);
  const matrixAbort = new AbortController();
  const triggerAbort = () => {
    if (!matrixAbort.signal.aborted) matrixAbort.abort();
  };
  process.once('SIGINT', triggerAbort);
  process.once('SIGTERM', triggerAbort);
  process.once('SIGHUP', triggerAbort);
  if (abortSignal) {
    if (abortSignal.aborted) triggerAbort();
    else abortSignal.addEventListener('abort', triggerAbort, { once: true });
  }

  const limit = Math.max(1, Math.min(Number(concurrency) || 3, modelIds.length));
  const results = new Array(modelIds.length);
  let nextIndex = 0;

  const worker = async () => {
    while (true) {
      if (matrixAbort.signal.aborted) return;
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= modelIds.length) return;

      const modelId = modelIds[idx];
      try {
        results[idx] = await runPiTask({
          mode: 'bench',
          harness,
          modelId,
          taskDir,
          benchKind,
          prompt,
          allowContextFiles,
          timeoutSec,
          tmpRoot,
          batchId,
          batchIndex: idx,
          abortSignal: matrixAbort.signal,
        });
      } catch (err) {
        results[idx] = {
          ...(err?.result || {}),
          ok: false,
          mode: 'bench',
          requestedModel: modelId,
          model: err?.result?.model || modelId,
          error: err?.message || String(err),
        };
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: limit }, () => worker()));
  } finally {
    process.off('SIGINT', triggerAbort);
    process.off('SIGTERM', triggerAbort);
    process.off('SIGHUP', triggerAbort);
    if (abortSignal) {
      abortSignal.removeEventListener('abort', triggerAbort);
    }
  }
  return results.filter(Boolean);
}
