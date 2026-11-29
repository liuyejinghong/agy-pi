import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import readline from 'node:readline';

import { getCatalogSnapshot, resolvePiAgentDir } from './catalog.mjs';

export const DEFAULT_TMP_ROOT = join(tmpdir(), 'agy-pi-runs');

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
  'http_proxy',
  'https_proxy',
];

const ORPHAN_NO_PID_MAX_AGE_MS = 60_000;
const SIGKILL_GRACE_MS = 1500;
const PING_DEFAULT_PROMPT = 'Reply with PONG and nothing else.';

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

function buildScrubbedEnv(agentDir) {
  const env = {};
  for (const key of ALLOWED_ENV_KEYS) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  env.PI_CODING_AGENT_DIR = agentDir;
  env.NO_PROXY = '127.0.0.1,localhost';
  env.no_proxy = '127.0.0.1,localhost';
  return env;
}

function buildGitEnv() {
  return {
    PATH: process.env.PATH || '/usr/bin:/bin:/usr/local/bin',
    HOME: process.env.HOME || tmpdir(),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  };
}

function runGit(cwd, args) {
  const res = spawnSync('git', args, {
    cwd,
    env: buildGitEnv(),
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
  runGit(workspaceDir, ['config', 'user.email', 'agy-pi@local']);
  runGit(workspaceDir, ['config', 'user.name', 'agy-pi']);
  runGit(workspaceDir, ['add', '-A']);
  runGit(workspaceDir, ['commit', '-q', '--allow-empty', '-m', 'baseline']);
}

function captureBenchGitDiff(workspaceDir) {
  try {
    runGit(workspaceDir, ['add', '-N', '.']);
    return runGit(workspaceDir, ['diff']);
  } catch {
    return '';
  }
}

function extractTextFromContent(content) {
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

function extractCostUsd(usage) {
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

function normalizeAtFiles(atFiles) {
  if (!Array.isArray(atFiles)) return [];
  return atFiles
    .filter((f) => typeof f === 'string' && f.trim().length > 0)
    .map((f) => {
      const trimmed = f.trim();
      return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
    });
}

export async function runPiTask({
  mode = 'review',
  modelId,
  thinking,
  prompt,
  cwd,
  taskDir,
  benchKind = 'review',
  atFiles = [],
  allowContextFiles,
  allowImages = false,
  timeoutSec = 300,
  tmpRoot = DEFAULT_TMP_ROOT,
} = {}) {
  if (!['ping', 'review', 'bench'].includes(mode)) {
    throw new Error(`Invalid mode "${mode}". Expected one of: ping, review, bench.`);
  }
  if (mode === 'bench' && !['review', 'edit'].includes(benchKind)) {
    throw new Error(`Invalid benchKind "${benchKind}". Expected "review" or "edit".`);
  }

  reapDeadRuns(tmpRoot);

  const snapshot = getCatalogSnapshot();
  if (!snapshot.pi.installed || !snapshot.pi.binary) {
    throw new Error('pi binary not found. Install pi or set AGY_PI_BIN.');
  }

  let resolvedModel = modelId;
  if (!resolvedModel) {
    if (mode === 'ping') {
      resolvedModel =
        snapshot.testModel ||
        snapshot.defaultReviewer ||
        snapshot.models.find((m) => m.enabled)?.id ||
        null;
    } else {
      resolvedModel =
        snapshot.defaultReviewer ||
        snapshot.models.find((m) => m.enabled)?.id ||
        null;
    }
  }
  if (!resolvedModel) {
    throw new Error(
      `No enabled model available for mode "${mode}". Enable a model or pass --model.`
    );
  }

  const catalogModel = snapshot.models.find((m) => m.id === resolvedModel) || null;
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
    resolvedThinking = catalogModel.effectiveThinking;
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

  mkdirSync(tmpRoot, { recursive: true, mode: 0o700 });
  const runDir = join(tmpRoot, `run-${Date.now()}-${randomBytes(4).toString('hex')}`);
  mkdirSync(runDir, { mode: 0o700 });

  const startTime = performance.now();
  let child = null;
  let timeoutHandle = null;
  let sigkillHandle = null;
  let timedOut = false;
  let abortedBySignal = null;
  let onSigInt = null;
  let onSigTerm = null;

  const terminateChild = () => {
    if (!child || !child.pid) return;
    if (child.exitCode !== null || child.signalCode !== null) return;
    killProcessGroup(child.pid, 'SIGTERM');
    if (!sigkillHandle) {
      sigkillHandle = setTimeout(() => {
        if (child && child.pid && child.exitCode === null && child.signalCode === null) {
          killProcessGroup(child.pid, 'SIGKILL');
        }
      }, SIGKILL_GRACE_MS);
      sigkillHandle.unref();
    }
  };

  try {
    writeFileSync(join(runDir, 'pid'), `${process.pid}\n`, { mode: 0o600 });

    const agentDir = join(runDir, 'agent');
    mkdirSync(agentDir, { mode: 0o700 });

    const sourceAgentDir = resolvePiAgentDir();
    for (const fileName of ['auth.json', 'models.json']) {
      const srcPath = join(sourceAgentDir, fileName);
      if (existsSync(srcPath)) {
        symlinkSync(srcPath, join(agentDir, fileName));
      }
    }

    let defaultTools = [];
    let toolArgs = [];
    let contextArgs = [];
    let execCwd = cwd ? resolve(cwd) : process.cwd();
    let workspaceDir = null;

    if (mode === 'ping') {
      defaultTools = [];
      toolArgs = ['--no-tools'];
      contextArgs = ['--no-context-files'];
      execCwd = cwd ? resolve(cwd) : runDir;
    } else if (mode === 'review') {
      defaultTools = ['read', 'grep', 'find', 'ls'];
      toolArgs = ['--tools', 'read,grep,find,ls'];
      contextArgs = allowContextFiles === false ? ['--no-context-files'] : [];
      execCwd = cwd ? resolve(cwd) : process.cwd();
    } else if (mode === 'bench') {
      workspaceDir = join(runDir, 'workspace');
      cpSync(resolvedTaskDir, workspaceDir, {
        recursive: true,
        filter: (src) => {
          if (src === resolvedTaskDir) return true;
          const name = basename(src);
          return name !== '.git' && name !== 'node_modules';
        },
      });
      if (benchKind === 'edit') {
        initBenchGitRepo(workspaceDir);
        defaultTools = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'];
        toolArgs = ['--tools', 'read,bash,edit,write,grep,find,ls'];
      } else {
        defaultTools = ['read', 'grep', 'find', 'ls'];
        toolArgs = ['--tools', 'read,grep,find,ls'];
      }
      contextArgs = allowContextFiles === true ? [] : ['--no-context-files'];
      execCwd = workspaceDir;
    }

    const thinkingBudgets =
      resolvedThinking === 'xhigh' || resolvedThinking === 'max'
        ? (() => {
            const targetBudget = resolvedThinking === 'max' ? 65536 : 32768;
            const maxOut = catalogModel?.maxTokens;
            const safeBudget =
              typeof maxOut === 'number' && maxOut > 4096
                ? Math.max(16384, Math.min(targetBudget, maxOut - 4096))
                : targetBudget;
            return { high: safeBudget };
          })()
        : null;

    const settings = {
      enableInstallTelemetry: false,
      defaultProvider: 'magpie',
      defaultModel: resolvedModel,
      ...(resolvedThinking ? { defaultThinkingLevel: resolvedThinking } : {}),
      ...(thinkingBudgets ? { thinkingBudgets } : {}),
      defaultProjectTrust: 'never',
      quietStartup: true,
      images: { blockImages: !allowImages },
      defaultTools,
      compaction: {
        enabled: true,
        reserveTokens: 32768,
        keepRecentTokens: 48000,
      },
    };
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify(settings, null, 2) + '\n', {
      mode: 0o600,
    });

    const scrubbedEnv = buildScrubbedEnv(agentDir);
    const normalizedAtFiles = normalizeAtFiles(atFiles);
    const args = [
      '-p',
      '--mode',
      'json',
      '--no-session',
      '--provider',
      'magpie',
      '--model',
      resolvedModel,
      ...(resolvedThinking ? ['--thinking', resolvedThinking] : []),
      ...toolArgs,
      '--no-extensions',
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

    child = spawn(snapshot.pi.binary, args, {
      cwd: execCwd,
      env: scrubbedEnv,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    if (child.pid) {
      writeFileSync(join(runDir, 'pid'), `${child.pid}\n`, { mode: 0o600 });
    }

    const handleSignal = (sig) => {
      abortedBySignal = sig;
      terminateChild();
    };
    onSigInt = () => handleSignal('SIGINT');
    onSigTerm = () => handleSignal('SIGTERM');
    process.once('SIGINT', onSigInt);
    process.once('SIGTERM', onSigTerm);

    if (Number.isFinite(timeoutSec) && timeoutSec > 0) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, timeoutSec * 1000);
      timeoutHandle.unref();
    }

    let actualProvider = null;
    let actualModel = null;
    let actualThinking = null;
    let stopReason = null;
    let turns = 0;
    let peakContextTokens = 0;
    let freshInputTokens = 0;
    let cacheReadTokens = 0;
    let outputTokens = 0;
    let compactions = 0;
    let costUsd = 0;
    let finalText = '';
    let seenAssistantMessageEnd = false;
    let eventError = null;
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
      if (typeof msg.errorMessage === 'string' && msg.errorMessage) {
        eventError = msg.errorMessage;
      }
      const text = extractTextFromContent(msg.content);
      if (text) {
        finalText = text;
      }
      const usage = msg.usage;
      if (usage && typeof usage === 'object') {
        const inp = Number(usage.input || 0);
        const cacheRead = Number(usage.cacheRead || 0);
        const out = Number(usage.output || 0);
        const contextTokens = inp + cacheRead;
        if (contextTokens > peakContextTokens) {
          peakContextTokens = contextTokens;
        }
        freshInputTokens += inp;
        cacheReadTokens += cacheRead;
        outputTokens += out;
        costUsd += extractCostUsd(usage);
      }
    };

    const rl = readline.createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
    });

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

      if (event.type === 'message_end' && event.message?.role === 'assistant') {
        seenAssistantMessageEnd = true;
        recordAssistantMessage(event.message);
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
      } else if (event.type === 'agent_end' && Array.isArray(event.messages) && !finalText) {
        for (let i = event.messages.length - 1; i >= 0; i -= 1) {
          const msg = event.messages[i];
          if (msg && msg.role === 'assistant') {
            const text = extractTextFromContent(msg.content);
            if (text) {
              finalText = text;
              break;
            }
          }
        }
      } else if (event.type === 'error') {
        eventError = event.message || event.error || JSON.stringify(event);
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrChunks.push(chunk.toString('utf8'));
    });

    const { exitCode, signalCode, spawnError } = await new Promise((resolveExit) => {
      let done = false;
      const finish = (info) => {
        if (done) return;
        done = true;
        resolveExit(info);
      };
      child.once('error', (err) => finish({ exitCode: null, signalCode: null, spawnError: err }));
      child.once('close', (code, signal) =>
        finish({ exitCode: code, signalCode: signal, spawnError: null })
      );
    });

    rl.close();

    if (spawnError) {
      throw spawnError;
    }

    let diff;
    if (mode === 'bench' && benchKind === 'edit' && workspaceDir) {
      diff = captureBenchGitDiff(workspaceDir);
    }

    const durationMs = Math.max(0, Math.round(performance.now() - startTime));
    const roundedCostUsd = Number(costUsd.toFixed(6));
    const stderrText = stderrChunks.join('').trim();

    const baseResult = {
      ok: !timedOut && !abortedBySignal && exitCode === 0 && stopReason !== 'error',
      mode,
      requestedModel: resolvedModel,
      requestedThinking: resolvedThinking,
      model: actualModel || resolvedModel,
      actualProvider: actualProvider || 'magpie',
      actualModel: actualModel || resolvedModel,
      actualThinking: actualThinking || resolvedThinking,
      stopReason,
      turns,
      peakContextTokens,
      freshInputTokens,
      cacheReadTokens,
      outputTokens,
      compactions,
      costUsd: roundedCostUsd,
      durationMs,
      finalText,
      reply: finalText,
      ...(mode === 'bench' && benchKind === 'edit' ? { diff } : {}),
    };

    if (timedOut) {
      const err = new Error(`pi task timed out after ${timeoutSec}s (model: ${resolvedModel})`);
      err.code = 'ETIMEDOUT';
      err.result = baseResult;
      throw err;
    }

    if (abortedBySignal) {
      const err = new Error(`pi task aborted by ${abortedBySignal}`);
      err.code = 'EABORTED';
      err.result = baseResult;
      throw err;
    }

    if (exitCode !== 0 || stopReason === 'error') {
      const detail = eventError || stderrText || `exit code ${exitCode} (signal: ${signalCode || 'none'})`;
      const err = new Error(`pi task failed (${resolvedModel}): ${detail}`);
      err.code = 'EPIFAILED';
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

    if (child && child.pid && child.exitCode === null && child.signalCode === null) {
      killProcessGroup(child.pid, 'SIGKILL');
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
  modelIds = [],
  concurrency = 3,
  prompt,
  allowContextFiles = false,
  timeoutSec = 600,
  tmpRoot = DEFAULT_TMP_ROOT,
} = {}) {
  if (!Array.isArray(modelIds) || modelIds.length === 0) {
    throw new Error('modelIds must be a non-empty array.');
  }

  const limit = Math.max(1, Math.min(Number(concurrency) || 3, modelIds.length));
  const results = new Array(modelIds.length);
  let nextIndex = 0;

  const worker = async () => {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= modelIds.length) return;

      const modelId = modelIds[idx];
      try {
        results[idx] = await runPiTask({
          mode: 'bench',
          modelId,
          taskDir,
          benchKind,
          prompt,
          allowContextFiles,
          timeoutSec,
          tmpRoot,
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

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}
