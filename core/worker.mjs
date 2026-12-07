import { spawn } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import readline from 'node:readline';

import { getCatalogSnapshot, resolvePiAgentDir } from './catalog.mjs';
import {
  acquireCwdLock,
  acquireJobLock,
  appendJobEvent,
  appendUsageLedger,
  assertValidJobId,
  captureTreeSnapshot,
  checkWriteWhitelist,
  diffTreeSnapshots,
  generateJobId,
  getProcessStartTime,
  killProcessTree,
  maybeRunLazyGc,
  readJsonSafe,
  redactObject,
  redactText,
  resolveJobDir,
  resolveRuntimeDir,
  resolveSessionPath,
  runVerificationCommand,
  writeJsonAtomic,
} from './jobs.mjs';
import { discoverHostMcpServers, startMcpBridge } from './mcp-bridge.mjs';
import { computeCompactionSettings, getPreset, resolveSkillPaths } from './presets.mjs';
import {
  buildScrubbedEnv,
  buildSeatbeltProfile,
  copySanitizedAuth,
  extractCostUsd,
  extractTextFromContent,
  resolveExecutableOnPath,
  safeRealpath,
  SEATBELT_BIN,
  SUBAGENT_EXTENSION_TOOLS,
} from './runner.mjs';

const SIGKILL_GRACE_MS = 1500;
const STATE_FLUSH_INTERVAL_MS = 1000;
const MIN_GEN_DURATION_SEC = 0.2;
const RETRY_ALERT_THRESHOLD = 3;

function normalizeStringArray(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  const seen = new Set();
  for (const item of input) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function buildSystemPromptAppendix({ presetDef, allowWrite, verifyCmd, resolvedSkills }) {
  const sections = [];
  if (presetDef.systemPromptAppendix) {
    sections.push(presetDef.systemPromptAppendix);
  }
  if (allowWrite.length > 0) {
    sections.push(
      `Assigned Write Whitelist (strictly enforced by supervisor): ${allowWrite.join(', ')}`
    );
  }
  if (verifyCmd) {
    sections.push(`Supervisor Verification Command: ${verifyCmd}`);
  }
  if (resolvedSkills.length > 0) {
    sections.push(
      `Loaded skills: ${resolvedSkills.map((p) => p.split('/').slice(-2).join('/')).join(', ')}`
    );
  }
  return sections.join('\n\n');
}

function resolvePortFromBaseUrl(baseUrl, fallbackPort) {
  if (!baseUrl) return fallbackPort;
  try {
    const parsed = new URL(baseUrl);
    if (parsed.port) {
      const p = Number(parsed.port);
      if (Number.isInteger(p) && p > 0) return p;
    }
    return parsed.protocol === 'https:' ? 443 : 80;
  } catch {
    return fallbackPort;
  }
}

export async function runWorkerTask({
  action = 'run',
  jobId,
  title,
  preset = 'worker',
  modelId,
  thinking,
  prompt,
  cwd,
  allowWrite = [],
  verifyCmd,
  web = 'auto',
  mcpServers = null,
  skills = [],
  subagents = 'off',
  sandbox = 'none',
  denyRoots = [],
  allowReadFiles = [],
  baseUrl,
  maxTurns,
  timeoutSec = 0,
  allowImages = false,
  skipLazyGc = false,
} = {}) {
  if (!['run', 'resume'].includes(action)) {
    throw new Error(`Invalid worker action "${action}". Expected "run" or "resume".`);
  }
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw new Error(`Prompt is required for worker ${action}.`);
  }

  const snapshot = getCatalogSnapshot({ force: true });
  if (!snapshot.pi.installed || !snapshot.pi.binary) {
    throw new Error('pi binary not found. Install pi or set AGY_PI_BIN.');
  }

  let resolvedJobId;
  let jobDir;
  if (action === 'resume') {
    if (!jobId || typeof jobId !== 'string') {
      throw new Error('Explicit <jobId> is required for worker resume.');
    }
    resolvedJobId = assertValidJobId(jobId);
    jobDir = resolveJobDir(resolvedJobId);
    if (!existsSync(jobDir)) {
      const err = new Error(`Worker job not found: ${resolvedJobId}`);
      err.code = 'ENOENT';
      throw err;
    }
  } else {
    resolvedJobId = jobId ? assertValidJobId(jobId) : generateJobId();
    jobDir = resolveJobDir(resolvedJobId);
  }

  // Acquire exclusive job lock BEFORE reading meta/state/session/runSeq to prevent TOCTOU races
  const jobLock = acquireJobLock(resolvedJobId, { action });
  let cwdLock = null;
  let bridge = null;
  let child = null;
  let spawnedChildPid = null;
  let timeoutHandle = null;
  let sigkillHandle = null;
  let onSigInt = null;
  let onSigTerm = null;
  const verifyAbortController = new AbortController();

  const runtimeDir = resolveRuntimeDir(jobDir);
  const agentDir = join(runtimeDir, 'agent');
  const statePath = join(jobDir, 'state.json');
  const metaPath = join(jobDir, 'meta.json');
  const diffPath = join(jobDir, 'diff.json');

  const runStartPerf = performance.now();
  const runStartIso = new Date().toISOString();

  let runSeq = 1;
  let runStarted = false;
  let finalStateCommitted = false;
  let currentState = null;
  let presetDef = null;
  let resolvedModel = null;
  let resolvedThinking = null;

  let runTurns = 0;
  let runFreshInput = 0;
  let runCacheRead = 0;
  let runCacheWrite = 0;
  let runOutput = 0;
  let runCompactions = 0;
  let runCostUsd = 0;
  let runPeakContext = 0;
  let runSubagentRuns = 0;

  let actualProvider = null;
  let actualModel = null;
  let actualThinking = null;
  let stopReason = null;
  let finalText = '';
  let eventError = null;
  let timedOut = false;
  let maxTurnsReached = false;
  let abortedBySignal = null;
  let ttftMs = null;
  let turnStartPerf = runStartPerf;
  let firstGenPerf = null;
  let genDurationSec = 0;
  let consecutiveToolErrors = 0;
  let alertState = null;

  const terminateActiveProcess = () => {
    verifyAbortController.abort();
    if (spawnedChildPid) {
      killProcessTree(spawnedChildPid, 'SIGTERM');
      if (!sigkillHandle) {
        sigkillHandle = setTimeout(() => {
          if (spawnedChildPid) {
            killProcessTree(spawnedChildPid, 'SIGKILL');
          }
        }, SIGKILL_GRACE_MS);
        sigkillHandle.unref();
      }
    }
  };

  // Install signal handlers EARLY before copying credentials or spawning child
  const handleSignal = (sig) => {
    abortedBySignal = sig;
    terminateActiveProcess();
  };
  onSigInt = () => handleSignal('SIGINT');
  onSigTerm = () => handleSignal('SIGTERM');
  process.once('SIGINT', onSigInt);
  process.once('SIGTERM', onSigTerm);

  try {
    let frozenMeta = null;
    let prevState = null;
    let sessionPath = join(runtimeDir, 'session.jsonl');

    if (action === 'resume') {
      frozenMeta = readJsonSafe(metaPath);
      prevState = readJsonSafe(statePath);
      if (!frozenMeta || !prevState) {
        const err = new Error(`Worker job metadata is missing or corrupt: ${resolvedJobId}`);
        err.code = 'ENOENT';
        throw err;
      }
      sessionPath = resolveSessionPath(jobDir);
      let sessionValid = false;
      try {
        const st = statSync(sessionPath);
        sessionValid = st.isFile() && st.size > 0;
      } catch {
        sessionValid = false;
      }
      if (!sessionValid || prevState.status === 'closed' || prevState.sessionExpired) {
        const err = new Error(
          `Session expired or closed for job "${resolvedJobId}". Start a new worker run instead.`
        );
        err.code = 'SESSION_EXPIRED';
        throw err;
      }
      runSeq = Number(prevState.runSeq || 1) + 1;
    }

    const effectivePresetName = action === 'resume' ? frozenMeta.preset || 'worker' : preset;
    presetDef = getPreset(effectivePresetName);
    const effectiveCwd = resolve(action === 'resume' ? frozenMeta.cwd : cwd || '');
    if (!effectiveCwd || !existsSync(effectiveCwd) || !statSync(effectiveCwd).isDirectory()) {
      throw new Error(`cwd does not exist or is not a directory: ${effectiveCwd || '(empty)'}`);
    }

    const effectiveWeb = action === 'resume' ? frozenMeta.web || 'auto' : web;
    if (!['auto', 'on', 'off'].includes(effectiveWeb)) {
      throw new Error(`Invalid --web value "${effectiveWeb}". Expected "auto", "on", or "off".`);
    }

    const effectiveSubagents = action === 'resume' ? frozenMeta.subagents || 'off' : subagents;
    if (!['off', 'self'].includes(effectiveSubagents)) {
      throw new Error(`Invalid subagents "${effectiveSubagents}". Expected "off" or "self".`);
    }

    const effectiveSandbox = action === 'resume' ? frozenMeta.sandbox || 'none' : sandbox;
    if (!['none', 'seatbelt'].includes(effectiveSandbox)) {
      throw new Error(`Invalid sandbox "${effectiveSandbox}". Expected "none" or "seatbelt".`);
    }
    if (effectiveSandbox === 'seatbelt') {
      if (process.platform !== 'darwin') {
        throw new Error('Seatbelt sandbox (--sandbox seatbelt) is only supported on macOS.');
      }
      if (!existsSync(SEATBELT_BIN)) {
        throw new Error(`Seatbelt binary not found at ${SEATBELT_BIN}.`);
      }
    }

    const effectiveAllowWrite =
      action === 'resume'
        ? normalizeStringArray(frozenMeta.allowWrite)
        : normalizeStringArray(allowWrite);
    const effectiveVerifyCmd =
      typeof verifyCmd === 'string' && verifyCmd.trim()
        ? verifyCmd.trim()
        : action === 'resume'
          ? frozenMeta.verifyCmd || null
          : null;
    const effectiveMcpServers =
      action === 'resume' ? frozenMeta.mcpServers || null : mcpServers || null;
    const effectiveSkills =
      action === 'resume' ? normalizeStringArray(frozenMeta.skills) : normalizeStringArray(skills);
    const effectiveDenyRoots =
      action === 'resume'
        ? normalizeStringArray(frozenMeta.denyRoots)
        : normalizeStringArray(denyRoots);
    const effectiveAllowReadFiles =
      action === 'resume'
        ? normalizeStringArray(frozenMeta.allowReadFiles)
        : normalizeStringArray(allowReadFiles);
    const effectiveBaseUrl =
      action === 'resume'
        ? frozenMeta.baseUrl || null
        : typeof baseUrl === 'string' && baseUrl.trim()
          ? baseUrl.trim()
          : null;
    const effectiveMaxTurns =
      Number.isFinite(Number(maxTurns)) && Number(maxTurns) > 0
        ? Number(maxTurns)
        : action === 'resume' && frozenMeta.maxTurns
          ? frozenMeta.maxTurns
          : presetDef.defaultMaxTurns;

    resolvedModel =
      action === 'resume'
        ? frozenMeta.model
        : modelId ||
          snapshot.defaultWorker ||
          snapshot.defaultReviewer ||
          snapshot.models.find((m) => m.enabled)?.id ||
          null;
    if (!resolvedModel) {
      throw new Error('No enabled model available for worker. Enable a model or pass --model.');
    }

    const catalogModel = snapshot.models.find((m) => m.id === resolvedModel) || null;
    const requestedThinking = action === 'resume' ? frozenMeta.thinking : thinking;
    if (requestedThinking !== undefined && requestedThinking !== null && requestedThinking !== '') {
      if (
        catalogModel &&
        catalogModel.supportedLevels.length > 0 &&
        !catalogModel.supportedLevels.includes(requestedThinking)
      ) {
        throw new Error(
          `Unsupported thinking level "${requestedThinking}" for model "${resolvedModel}". Supported: ${catalogModel.supportedLevels.join(', ')}`
        );
      }
      resolvedThinking = requestedThinking;
    } else if (catalogModel) {
      resolvedThinking = catalogModel.effectiveThinking;
    }

    const sourceAgentDir = resolvePiAgentDir();
    let subagentsEntryPath = null;
    if (effectiveSubagents === 'self') {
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

    const resolvedSkillPaths = presetDef.allowSkills ? resolveSkillPaths(effectiveSkills) : [];

    // Acquire per-cwd lock for writable presets BEFORE mutating state or spawning
    if (presetDef.allowWrite) {
      cwdLock = acquireCwdLock(effectiveCwd, resolvedJobId, { action });
    }

    // Fail early if --allow-write is requested on a non-git workspace
    const beforeTreeSnap = presetDef.allowWrite
      ? captureTreeSnapshot(effectiveCwd)
      : { isGit: false, treeHash: null };
    if (effectiveAllowWrite.length > 0 && (!beforeTreeSnap.isGit || !beforeTreeSnap.treeHash)) {
      const err = new Error(
        `Cannot enforce --allow-write: "${effectiveCwd}" is not a valid git workspace or tree snapshot failed.`
      );
      err.code = 'EWHITELIST';
      throw err;
    }

    mkdirSync(jobDir, { recursive: true, mode: 0o700 });
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    mkdirSync(agentDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(agentDir, 'agents'), { recursive: true, mode: 0o700 });

    const effectiveTitle =
      (typeof title === 'string' && title.trim()) ||
      frozenMeta?.title ||
      redactText(prompt, 72) ||
      resolvedJobId;

    if (action === 'run') {
      const meta = {
        jobId: resolvedJobId,
        title: effectiveTitle,
        preset: presetDef.id,
        model: resolvedModel,
        thinking: resolvedThinking,
        cwd: effectiveCwd,
        allowWrite: effectiveAllowWrite,
        verifyCmd: effectiveVerifyCmd,
        web: effectiveWeb,
        mcpServers: effectiveMcpServers,
        skills: effectiveSkills,
        subagents: effectiveSubagents,
        sandbox: effectiveSandbox,
        denyRoots: effectiveDenyRoots,
        allowReadFiles: effectiveAllowReadFiles,
        baseUrl: effectiveBaseUrl,
        maxTurns: effectiveMaxTurns,
        allowImages: Boolean(allowImages),
        createdAt: runStartIso,
      };
      writeJsonAtomic(metaPath, meta);
    }

    copySanitizedAuth(sourceAgentDir, agentDir);
    const modelsSrc = join(sourceAgentDir, 'models.json');
    const modelsDst = join(agentDir, 'models.json');
    if (existsSync(modelsSrc)) {
      cpSync(modelsSrc, modelsDst, { dereference: true });
      chmodSync(modelsDst, 0o600);
    }

    if (effectiveBaseUrl) {
      if (!existsSync(modelsDst)) {
        throw new Error(`Cannot rewrite baseUrl: models.json not found in ${sourceAgentDir}`);
      }
      const modelsJson = JSON.parse(readFileSync(modelsDst, 'utf8'));
      if (!modelsJson?.providers?.magpie || typeof modelsJson.providers.magpie !== 'object') {
        throw new Error('Cannot rewrite baseUrl: providers.magpie not found in models.json');
      }
      modelsJson.providers.magpie.baseUrl = effectiveBaseUrl;
      if (Array.isArray(modelsJson.providers.magpie.models)) {
        for (const m of modelsJson.providers.magpie.models) {
          if (m && typeof m === 'object' && Object.prototype.hasOwnProperty.call(m, 'baseUrl')) {
            m.baseUrl = effectiveBaseUrl;
          }
        }
      }
      writeFileSync(modelsDst, JSON.stringify(modelsJson, null, 2) + '\n', { mode: 0o600 });
      chmodSync(modelsDst, 0o600);
    }

    if (presetDef.allowWeb && effectiveWeb !== 'off') {
      const discovered = discoverHostMcpServers({
        sourceAgentDir,
        allowlist: Array.isArray(effectiveMcpServers) ? effectiveMcpServers : null,
      });
      if (discovered.length > 0) {
        bridge = await startMcpBridge({ servers: discovered });
        writeFileSync(
          join(agentDir, 'mcp.json'),
          JSON.stringify(bridge.mcpConfig, null, 2) + '\n',
          { mode: 0o600 }
        );
        chmodSync(join(agentDir, 'mcp.json'), 0o600);
      }
    }

    if (effectiveSubagents === 'self') {
      writeFileSync(
        join(agentDir, 'subagents-lite.json'),
        JSON.stringify(
          {
            agent: {
              default: null,
              includeContextFiles: false,
              loadExtensionsImplicitly: false,
              loadSkillsImplicitly: false,
            },
            concurrency: { default: 2 },
          },
          null,
          2
        ) + '\n',
        { mode: 0o600 }
      );
    }

    const cliTools = [...presetDef.tools];
    if (bridge) {
      cliTools.push('mcp__*');
      if (bridge.deferredServerNames.length > 0 && !cliTools.includes('tool_search')) {
        cliTools.push('tool_search');
      }
    }
    if (effectiveSubagents === 'self') {
      for (const extTool of SUBAGENT_EXTENSION_TOOLS) {
        if (!cliTools.includes(extTool)) cliTools.push(extTool);
      }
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
      defaultTools: cliTools,
      compaction: computeCompactionSettings(catalogModel),
    };
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify(settings, null, 2) + '\n', {
      mode: 0o600,
    });

    const scrubbedEnv = buildScrubbedEnv(agentDir, {
      stripProxy: effectiveSandbox === 'seatbelt' || !presetDef.allowWeb || effectiveWeb === 'off',
    });
    const python3Path = resolveExecutableOnPath(
      'python3',
      scrubbedEnv.PATH || process.env.PATH || ''
    );
    if (python3Path) {
      const binDir = join(runtimeDir, 'bin');
      mkdirSync(binDir, { recursive: true, mode: 0o700 });
      const pyLink = join(binDir, 'python');
      try {
        rmSync(pyLink, { force: true });
      } catch {
        // ignore
      }
      symlinkSync(python3Path, pyLink);
      scrubbedEnv.PATH = scrubbedEnv.PATH ? `${binDir}${delimiter}${scrubbedEnv.PATH}` : binDir;
    }

    const extensionArgs = ['--no-extensions'];
    if (bridge) {
      extensionArgs.push('-e', 'builtin:mcp', '-e', 'builtin:tool-search');
    }
    if (effectiveSubagents === 'self') {
      extensionArgs.push('-e', subagentsEntryPath);
    }

    const skillArgs = ['--no-skills'];
    for (const sp of resolvedSkillPaths) {
      skillArgs.push('--skill', sp);
    }

    const systemAppendix = buildSystemPromptAppendix({
      presetDef,
      allowWrite: effectiveAllowWrite,
      verifyCmd: effectiveVerifyCmd,
      resolvedSkills: resolvedSkillPaths,
    });

    const args = [
      '-p',
      '--mode',
      'json',
      '--session',
      sessionPath,
      '--provider',
      'magpie',
      '--model',
      resolvedModel,
      ...(resolvedThinking ? ['--thinking', resolvedThinking] : []),
      ...(cliTools.length > 0 ? ['--tools', cliTools.join(',')] : ['--no-tools']),
      ...extensionArgs,
      ...(bridge ? [] : ['--no-mcp']),
      ...skillArgs,
      '--no-prompt-templates',
      '--no-themes',
      '--no-approve',
      ...(!presetDef.allowContextFiles ? ['--no-context-files'] : []),
      ...(systemAppendix ? ['--append-system-prompt', systemAppendix] : []),
      '--',
      prompt.trim(),
    ];

    let spawnCmd = snapshot.pi.binary;
    let spawnArgs = args;
    if (effectiveSandbox === 'seatbelt') {
      const runHomeDir = join(runtimeDir, 'home');
      const runTmpDir = join(runtimeDir, 'tmp');
      mkdirSync(runHomeDir, { recursive: true, mode: 0o700 });
      mkdirSync(runTmpDir, { recursive: true, mode: 0o700 });
      scrubbedEnv.HOME = safeRealpath(runHomeDir);
      scrubbedEnv.TMPDIR = safeRealpath(runTmpDir);

      const gatewayPort = resolvePortFromBaseUrl(effectiveBaseUrl, snapshot.gatewayPort);
      const allowedLocalPorts = [gatewayPort, ...(bridge ? [bridge.port] : [])];
      // Grant Seatbelt rw ONLY to runtimeDir (not jobDir), protecting meta.json/state.json/lock
      const profileText = buildSeatbeltProfile({
        denyRoots: effectiveDenyRoots,
        allowReadFiles: effectiveAllowReadFiles,
        extraRwSubpaths: [runtimeDir],
        allowedLocalPorts,
        strictSockets: true,
        execCwd: effectiveCwd,
        runDir: runtimeDir,
        piBinary: snapshot.pi.binary,
        sourceAgentDir,
        nodeExecPath: process.execPath,
        subagents: effectiveSubagents,
      });
      const profilePath = join(jobDir, 'seatbelt.sb');
      writeFileSync(profilePath, profileText, { mode: 0o600 });
      spawnCmd = SEATBELT_BIN;
      spawnArgs = ['-f', profilePath, snapshot.pi.binary, ...args];
    }

    const prevTel = prevState?.telemetry || {};
    const buildTelemetryObject = () => {
      const totalFresh = Number(prevTel.freshInputTokens || 0) + runFreshInput;
      const totalCacheRead = Number(prevTel.cacheReadTokens || 0) + runCacheRead;
      const totalCacheWrite = Number(prevTel.cacheWriteTokens || 0) + runCacheWrite;
      const totalOutput = Number(prevTel.outputTokens || 0) + runOutput;
      const totalCost = Number((Number(prevTel.costUsd || 0) + runCostUsd).toFixed(6));
      const denom = totalFresh + totalCacheRead;
      const cacheHitRate = denom > 0 ? Number((totalCacheRead / denom).toFixed(4)) : null;
      const tokPerSec =
        genDurationSec >= MIN_GEN_DURATION_SEC && runOutput > 0
          ? Number((runOutput / genDurationSec).toFixed(1))
          : null;

      return {
        turns: Number(prevTel.turns || 0) + runTurns,
        runTurns,
        maxTurns: effectiveMaxTurns,
        peakContextTokens: Math.max(Number(prevTel.peakContextTokens || 0), runPeakContext),
        contextWindow: catalogModel?.contextWindow || null,
        freshInputTokens: totalFresh,
        cacheReadTokens: totalCacheRead,
        cacheWriteTokens: totalCacheWrite,
        outputTokens: totalOutput,
        compactions: Number(prevTel.compactions || 0) + runCompactions,
        subagentRuns: Number(prevTel.subagentRuns || 0) + runSubagentRuns,
        costUsd: totalCost,
        ttftMs,
        tokPerSec,
        cacheHitRate,
        durationMs: Math.max(0, Math.round(performance.now() - runStartPerf)),
        mcpBridgeServers: bridge ? bridge.serverNames : [],
      };
    };

    currentState = {
      jobId: resolvedJobId,
      title: effectiveTitle,
      preset: presetDef.id,
      model: resolvedModel,
      thinking: resolvedThinking,
      cwd: effectiveCwd,
      status: 'running',
      runSeq,
      supervisorPid: process.pid,
      supervisorStartTime: jobLock.payload.startTime || getProcessStartTime(process.pid),
      childPid: null,
      childStartTime: null,
      startedAt: prevState?.startedAt || runStartIso,
      lastRunStartedAt: runStartIso,
      updatedAt: runStartIso,
      finishedAt: null,
      closedAt: null,
      sessionExpired: false,
      currentActivity: 'Starting worker...',
      telemetry: buildTelemetryObject(),
      alert: null,
      verification: prevState?.verification || null,
      diffSummary: prevState?.diffSummary || null,
      whitelistViolation: null,
      lastError: null,
    };

    writeJsonAtomic(statePath, currentState);
    runStarted = true;

    appendJobEvent(jobDir, {
      type: 'run_start',
      action,
      runSeq,
      model: resolvedModel,
      preset: presetDef.id,
      promptPreview: redactText(prompt, 120),
    });

    let lastFlushPerf = performance.now();
    const flushState = (force = false) => {
      const now = performance.now();
      if (!force && now - lastFlushPerf < STATE_FLUSH_INTERVAL_MS) return;
      lastFlushPerf = now;
      currentState.updatedAt = new Date().toISOString();
      currentState.telemetry = buildTelemetryObject();
      currentState.alert = alertState;
      try {
        writeJsonAtomic(statePath, currentState);
      } catch {
        // non-fatal mid-run telemetry flush error
      }
    };

    if (abortedBySignal) {
      throw new Error(`Worker aborted by ${abortedBySignal} before spawn`);
    }

    child = spawn(spawnCmd, spawnArgs, {
      cwd: effectiveCwd,
      env: scrubbedEnv,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    if (child.pid) {
      spawnedChildPid = child.pid;
      currentState.childPid = child.pid;
      currentState.childStartTime = getProcessStartTime(child.pid);
      flushState(true);
    }

    if (Number.isFinite(timeoutSec) && timeoutSec > 0) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        terminateActiveProcess();
      }, timeoutSec * 1000);
      timeoutHandle.unref();
    }

    let seenAssistantMessageEnd = false;
    const seenSubagentToolCallIds = new Set();
    const stderrChunks = [];

    const recordAssistantMessage = (msg) => {
      runTurns += 1;
      if (typeof msg.provider === 'string' && msg.provider) actualProvider = msg.provider;
      if (typeof msg.model === 'string' && msg.model) actualModel = msg.model;
      if (typeof msg.thinkingLevel === 'string' && msg.thinkingLevel) {
        actualThinking = msg.thinkingLevel;
      }
      if (typeof msg.stopReason === 'string' && msg.stopReason) stopReason = msg.stopReason;
      if (typeof msg.errorMessage === 'string' && msg.errorMessage) eventError = msg.errorMessage;
      const text = extractTextFromContent(msg.content);
      if (text) finalText = text;

      if (firstGenPerf !== null) {
        const deltaSec = (performance.now() - firstGenPerf) / 1000;
        if (deltaSec > 0) genDurationSec += deltaSec;
        firstGenPerf = null;
      }

      const usage = msg.usage;
      if (usage && typeof usage === 'object') {
        const inp = Number(usage.input || 0);
        const cacheRead = Number(usage.cacheRead || 0);
        const cacheWrite = Number(usage.cacheWrite || 0);
        const out = Number(usage.output || 0);
        const ctxTokens = inp + cacheRead + cacheWrite;
        if (ctxTokens > runPeakContext) runPeakContext = ctxTokens;
        runFreshInput += inp;
        runCacheRead += cacheRead;
        runCacheWrite += cacheWrite;
        runOutput += out;
        runCostUsd += extractCostUsd(usage);
      }
    };

    const recordSubagentDetails = (details, toolCallId) => {
      if (!details || typeof details !== 'object') return;
      const hasStats =
        typeof details.input === 'number' ||
        typeof details.output === 'number' ||
        typeof details.cacheRead === 'number' ||
        typeof details.cacheWrite === 'number' ||
        typeof details.cost === 'number' ||
        (details.cost && typeof details.cost === 'object');
      if (!hasStats) return;
      if (toolCallId) {
        if (seenSubagentToolCallIds.has(toolCallId)) return;
        seenSubagentToolCallIds.add(toolCallId);
      }
      runFreshInput += Number(details.input || 0);
      runCacheRead += Number(details.cacheRead || 0);
      runCacheWrite += Number(details.cacheWrite || 0);
      runOutput += Number(details.output || 0);
      if (typeof details.cost === 'number' && Number.isFinite(details.cost)) {
        runCostUsd += details.cost;
      } else if (details.cost && typeof details.cost === 'object') {
        runCostUsd += extractCostUsd({ cost: details.cost });
      }
      runSubagentRuns += 1;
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

      if (event.type === 'turn_start') {
        turnStartPerf = performance.now();
        firstGenPerf = null;
        currentState.currentActivity = `Turn ${Number(prevTel.turns || 0) + runTurns + 1} thinking...`;
        flushState(false);
      } else if (event.type === 'message_update') {
        const now = performance.now();
        if (ttftMs === null) {
          ttftMs = Math.max(0, Math.round(now - turnStartPerf));
        }
        if (firstGenPerf === null) {
          firstGenPerf = now;
        }
      } else if (event.type === 'tool_execution_start') {
        const toolName = event.toolName || 'tool';
        const redactedArgs =
          typeof event.args === 'string'
            ? redactText(event.args, 120)
            : redactText(JSON.stringify(redactObject(event.args || {})), 120);
        currentState.currentActivity = `Running ${toolName}`;
        appendJobEvent(jobDir, {
          type: 'tool_start',
          tool: toolName,
          summary: redactedArgs,
        });
        flushState(true);
      } else if (event.type === 'tool_execution_end') {
        const toolName = event.toolName || 'tool';
        const isErr = Boolean(event.isError);
        if (isErr) {
          consecutiveToolErrors += 1;
          if (consecutiveToolErrors >= RETRY_ALERT_THRESHOLD) {
            alertState = {
              level: 'warn',
              code: 'RETRY_LOOP',
              message: `${consecutiveToolErrors} consecutive tool errors (last: ${toolName})`,
            };
          }
        } else {
          consecutiveToolErrors = 0;
          if (alertState?.code === 'RETRY_LOOP') {
            alertState = null;
          }
        }
        if (toolName === 'Agent' && !isErr) {
          recordSubagentDetails(event.result?.details, event.toolCallId || event.id);
        }
        appendJobEvent(jobDir, {
          type: 'tool_end',
          tool: toolName,
          isError: isErr,
        });
        flushState(false);
      } else if (event.type === 'message_end' && event.message?.role === 'assistant') {
        seenAssistantMessageEnd = true;
        if (ttftMs === null) {
          ttftMs = Math.max(0, Math.round(performance.now() - turnStartPerf));
        }
        recordAssistantMessage(event.message);
        appendJobEvent(jobDir, {
          type: 'turn_metrics',
          turn: runTurns,
          stopReason: event.message.stopReason || null,
          outputTokens: Number(event.message.usage?.output || 0),
        });
        flushState(true);
      } else if (
        event.type === 'message_end' &&
        event.message?.role === 'custom' &&
        event.message?.customType === 'subagent-result'
      ) {
        recordSubagentDetails(event.message.details, event.message.toolCallId);
      } else if (event.type === 'turn_end') {
        if (!seenAssistantMessageEnd && event.message?.role === 'assistant') {
          recordAssistantMessage(event.message);
        }
        flushState(true);
        if (effectiveMaxTurns > 0 && runTurns >= effectiveMaxTurns && !maxTurnsReached) {
          maxTurnsReached = true;
          alertState = {
            level: 'warn',
            code: 'MAX_TURNS_REACHED',
            message: `Reached max turns limit (${effectiveMaxTurns}).`,
          };
          appendJobEvent(jobDir, {
            type: 'max_turns_cutoff',
            maxTurns: effectiveMaxTurns,
          });
          terminateActiveProcess();
        }
      } else if (
        event.type === 'compaction' ||
        event.type === 'compaction_end' ||
        event.type === 'auto_compaction_end'
      ) {
        runCompactions += 1;
        appendJobEvent(jobDir, { type: 'compaction' });
        flushState(true);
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

    // Diff & write whitelist verification
    let diffResult = null;
    let whitelistCheck = { ok: true, violations: [] };
    if (presetDef.allowWrite && beforeTreeSnap.isGit && beforeTreeSnap.treeHash) {
      const afterTreeSnap = captureTreeSnapshot(effectiveCwd);
      if (!afterTreeSnap.isGit || !afterTreeSnap.treeHash) {
        if (effectiveAllowWrite.length > 0) {
          whitelistCheck = { ok: false, violations: ['<snapshot-failed>'] };
        }
      } else {
        diffResult = diffTreeSnapshots(
          effectiveCwd,
          beforeTreeSnap.treeHash,
          afterTreeSnap.treeHash
        );
        writeJsonAtomic(diffPath, {
          runSeq,
          updatedAt: new Date().toISOString(),
          ...diffResult,
        });
        whitelistCheck = checkWriteWhitelist(diffResult.files, effectiveAllowWrite);
      }
    }

    const piExitedOk =
      !timedOut &&
      !abortedBySignal &&
      (exitCode === 0 || maxTurnsReached) &&
      stopReason !== 'error';

    let verification = null;
    if (effectiveVerifyCmd && piExitedOk && whitelistCheck.ok) {
      currentState.currentActivity = `Verifying: ${redactText(effectiveVerifyCmd, 60)}`;
      flushState(true);
      verification = await runVerificationCommand(effectiveVerifyCmd, {
        cwd: effectiveCwd,
        signal: verifyAbortController.signal,
      });
      appendJobEvent(jobDir, {
        type: 'verification',
        ok: verification.ok,
        exitCode: verification.exitCode,
        durationMs: verification.durationMs,
      });
    }

    const stderrText = stderrChunks.join('').trim();
    // Re-evaluate timedOut & abortedBySignal AFTER verification finishes
    const cleanExecution =
      !timedOut &&
      !abortedBySignal &&
      (exitCode === 0 || maxTurnsReached) &&
      stopReason !== 'error';
    const overallOk =
      cleanExecution &&
      !maxTurnsReached &&
      whitelistCheck.ok &&
      (!verification || verification.ok);
    const onlyMaxTurnsCutoff =
      maxTurnsReached &&
      cleanExecution &&
      whitelistCheck.ok &&
      (!verification || verification.ok);

    let finalStatus = 'idle';
    let lastError = null;
    if (abortedBySignal) {
      finalStatus = 'stopped';
      lastError = `Worker aborted by ${abortedBySignal}`;
    } else if (timedOut) {
      finalStatus = 'failed';
      lastError = `Worker timed out after ${timeoutSec}s`;
    } else if (!cleanExecution) {
      finalStatus = 'failed';
      lastError = eventError || stderrText || `exit code ${exitCode} (signal: ${signalCode || 'none'})`;
    } else if (!whitelistCheck.ok) {
      finalStatus = 'failed';
      lastError = `Write whitelist violation: ${whitelistCheck.violations.join(', ')}`;
      alertState = {
        level: 'error',
        code: 'WHITELIST_VIOLATION',
        message: lastError,
      };
    } else if (verification && !verification.ok) {
      finalStatus = 'failed';
      lastError = `Verification failed (exit ${verification.exitCode}): ${verification.command}`;
      alertState = {
        level: 'error',
        code: 'VERIFY_FAILED',
        message: lastError,
      };
    } else if (maxTurnsReached) {
      finalStatus = 'idle';
    } else if (!presetDef.allowWrite) {
      finalStatus = 'completed';
    }

    const nowIso = new Date().toISOString();
    currentState.status = finalStatus;
    currentState.supervisorPid = null;
    currentState.supervisorStartTime = null;
    currentState.childPid = null;
    currentState.childStartTime = null;
    currentState.updatedAt = nowIso;
    currentState.finishedAt = nowIso;
    currentState.currentActivity = finalStatus === 'failed' ? 'Failed' : 'Idle';
    currentState.telemetry = buildTelemetryObject();
    currentState.alert = alertState;
    currentState.verification = verification;
    currentState.diffSummary = diffResult ? diffResult.summary : currentState.diffSummary;
    currentState.whitelistViolation = whitelistCheck.ok ? null : whitelistCheck.violations;
    currentState.lastError = lastError;
    writeJsonAtomic(statePath, currentState);
    finalStateCommitted = true;

    appendJobEvent(jobDir, {
      type: 'run_end',
      runSeq,
      status: finalStatus,
      ok: overallOk,
      ...(lastError ? { error: redactText(lastError, 120) } : {}),
    });

    const result = {
      ok: overallOk,
      jobId: resolvedJobId,
      action,
      runSeq,
      status: finalStatus,
      preset: presetDef.id,
      model: actualModel || resolvedModel,
      actualProvider: actualProvider || 'magpie',
      actualModel: actualModel || resolvedModel,
      actualThinking: actualThinking || resolvedThinking,
      stopReason,
      maxTurnsReached,
      turns: runTurns,
      totalTurns: currentState.telemetry.turns,
      peakContextTokens: runPeakContext,
      freshInputTokens: runFreshInput,
      cacheReadTokens: runCacheRead,
      cacheWriteTokens: runCacheWrite,
      outputTokens: runOutput,
      compactions: runCompactions,
      costUsd: Number(runCostUsd.toFixed(6)),
      ttftMs,
      tokPerSec: currentState.telemetry.tokPerSec,
      cacheHitRate: currentState.telemetry.cacheHitRate,
      durationMs: Math.max(0, Math.round(performance.now() - runStartPerf)),
      diffSummary: diffResult ? diffResult.summary : null,
      changedFiles: diffResult ? diffResult.files : [],
      whitelistCheck,
      verification,
      finalText,
      reply: finalText,
    };

    if (!overallOk && !onlyMaxTurnsCutoff) {
      const err = new Error(lastError || `Worker run failed for job ${resolvedJobId}`);
      err.code = timedOut
        ? 'ETIMEDOUT'
        : abortedBySignal
          ? 'EABORTED'
          : !whitelistCheck.ok
            ? 'EWHITELIST'
            : verification && !verification.ok
              ? 'EVERIFY'
              : 'EPIFAILED';
      err.result = result;
      throw err;
    }

    return result;
  } catch (err) {
    if (runStarted && !finalStateCommitted && currentState) {
      const nowIso = new Date().toISOString();
      currentState.status = abortedBySignal ? 'stopped' : 'failed';
      currentState.supervisorPid = null;
      currentState.supervisorStartTime = null;
      currentState.childPid = null;
      currentState.childStartTime = null;
      currentState.updatedAt = nowIso;
      currentState.finishedAt = nowIso;
      currentState.currentActivity = 'Failed';
      currentState.lastError = err instanceof Error ? err.message : String(err);
      try {
        writeJsonAtomic(statePath, currentState);
        finalStateCommitted = true;
      } catch {
        // ignore
      }
    }
    throw err;
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    if (sigkillHandle) clearTimeout(sigkillHandle);
    if (onSigInt) process.off('SIGINT', onSigInt);
    if (onSigTerm) process.off('SIGTERM', onSigTerm);

    verifyAbortController.abort();
    // Always sweep the entire child process group/tree so lingering descendants cannot survive
    if (spawnedChildPid) {
      killProcessTree(spawnedChildPid, 'SIGKILL');
    }

    if (bridge) {
      await bridge.close();
    }

    // Remove ephemeral secret files from stable agentDir
    for (const secretFile of [join(agentDir, 'auth.json'), join(agentDir, 'mcp.json')]) {
      try {
        rmSync(secretFile, { force: true });
      } catch {
        // ignore
      }
    }

    // Only append usage ledger if the run actually started (locks acquired + runSeq committed)
    if (runStarted && presetDef && resolvedModel) {
      try {
        appendUsageLedger({
          idempotencyKey: `${resolvedJobId}#${runSeq}`,
          jobId: resolvedJobId,
          runSeq,
          preset: presetDef.id,
          model: actualModel || resolvedModel,
          thinking: actualThinking || resolvedThinking,
          freshInputTokens: runFreshInput,
          cacheReadTokens: runCacheRead,
          cacheWriteTokens: runCacheWrite,
          outputTokens: runOutput,
          costUsd: Number(runCostUsd.toFixed(6)),
          durationMs: Math.max(0, Math.round(performance.now() - runStartPerf)),
        });
      } catch {
        // ignore ledger failure
      }
    }

    if (cwdLock) cwdLock.release();
    jobLock.release();

    if (!skipLazyGc) {
      try {
        maybeRunLazyGc();
      } catch {
        // ignore lazy gc error
      }
    }
  }
}
