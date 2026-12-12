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

import {
  getCatalogSnapshot,
  readPiAuthTypes,
  resolveModelSelection,
  resolvePiAgentDir,
} from './catalog.mjs';
import {
  acquireCwdLock,
  acquireJobLock,
  appendJobEvent,
  appendUsageLedger,
  assertSafeDirectoryAncestors,
  assertValidJobId,
  captureTreeSnapshot,
  checkWriteWhitelist,
  diffTreeSnapshots,
  EPHEMERAL_SECRET_REL_PATHS,
  generateJobId,
  getProcessStartTime,
  killProcessTree,
  maybeRunLazyGc,
  normalizeWorkerTitle,
  readJsonSafe,
  redactObject,
  redactText,
  resolveJobDir,
  resolveOpenCodeDbPath,
  resolveRuntimeDir,
  resolveSessionPath,
  resolveZCodeDbPath,
  runVerificationCommand,
  safeUnlinkUnderBase,
  writeJsonAtomic,
} from './jobs.mjs';
import {
  buildUsageLedgerEntry,
  formatCanonicalLedgerModelId,
  inferModelIdentity,
} from './usage.mjs';
import { discoverHostMcpServers, startMcpBridge } from './mcp-bridge.mjs';
import {
  buildOpenCodeEnv,
  buildOpenCodeRunArgs,
  buildOpenCodeRuntimeConfig,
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
} from './harnesses/codex.mjs';
import {
  parseZCodeEvent,
  prepareZCodeRuntime,
  ZCODE_KEYRING_HOOK_PATH,
} from './harnesses/zcode.mjs';
import { getPreset, resolveSkillPaths } from './presets.mjs';
import {
  buildScrubbedEnv,
  buildSeatbeltProfile,
  extractCostUsd,
  extractTextFromContent,
  mountPiAuth,
  removeEphemeralFile,
  resolveExecutableOnPath,
  safeRealpath,
  SEATBELT_BIN,
  SUBAGENT_EXTENSION_TOOLS,
} from './runner.mjs';

const SIGKILL_GRACE_MS = 1500;
const PIPE_DRAIN_GRACE_MS = 1500;
const MAX_STDERR_CHARS = 32_768;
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
  harness,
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
  let spawnedChildStartTime = null;
  let timeoutHandle = null;
  let sigkillHandle = null;
  let onSigInt = null;
  let onSigTerm = null;
  let onSigHup = null;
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
  let processSpawned = false;
  let finalStateCommitted = false;
  let currentState = null;
  let presetDef = null;
  let targetHarness = 'pi';
  let targetProvider = 'magpie';
  let rawModelId = null;
  let isLocalTarget = true;
  let targetAuthType = 'api_key';
  let isFreeModel = false;
  let resolvedModel = null;
  let resolvedThinking = null;
  let opencodeSessionId = null;
  let opencodeSessionPersisted = false;
  let zcodeSessionId = null;
  let zcodeSessionPersisted = false;
  let codexSessionId = null;
  let codexSessionPersisted = false;

  let runTurns = 0;
  let runFreshInput = 0;
  let runCacheRead = 0;
  let runCacheWrite = 0;
  let runOutput = 0;
  let runReasoningTokens = 0;
  let runCompactions = 0;
  let runCostUsd = 0;
  let runCostReported = false;
  let runPeakContext = 0;
  let runSubagentRuns = 0;
  let ledgerFinalStatus = null;
  let ledgerFinalOk = false;

  let actualProvider = null;
  let actualModel = null;
  let actualThinking = null;
  let stopReason = null;
  let finalText = '';
  let lastAssistantText = '';
  let eventError = null;
  let unresolvedError = false;
  let timedOut = false;
  let maxTurnsReached = false;
  let abortedBySignal = null;
  let ttftMs = null;
  let turnStartPerf = runStartPerf;
  let firstGenPerf = null;
  let genDurationSec = 0;
  let consecutiveToolErrors = 0;
  let alertState = null;

  // Terminates ONLY the harness child process tree (does NOT abort post-run --verify)
  const terminateHarnessProcess = () => {
    if (spawnedChildPid) {
      const pidToKill = spawnedChildPid;
      const startTimeToMatch = spawnedChildStartTime;
      killProcessTree(pidToKill, 'SIGTERM', { expectedStartTime: startTimeToMatch });
      if (!sigkillHandle) {
        sigkillHandle = setTimeout(() => {
          if (spawnedChildPid === pidToKill) {
            killProcessTree(pidToKill, 'SIGKILL', { expectedStartTime: startTimeToMatch });
          }
        }, SIGKILL_GRACE_MS);
        sigkillHandle.unref();
      }
    }
  };

  // Install signal handlers EARLY before copying credentials or spawning child
  const handleSignal = (sig) => {
    abortedBySignal = sig;
    verifyAbortController.abort();
    terminateHarnessProcess();
  };
  onSigInt = () => handleSignal('SIGINT');
  onSigTerm = () => handleSignal('SIGTERM');
  onSigHup = () => handleSignal('SIGHUP');
  process.once('SIGINT', onSigInt);
  process.once('SIGTERM', onSigTerm);
  process.once('SIGHUP', onSigHup);

  try {
    let frozenMeta = null;
    let prevState = null;
    let sessionPath = join(runtimeDir, 'session.jsonl');
    const ocDbPath = resolveOpenCodeDbPath(jobDir);
    const ocConfigPath = join(runtimeDir, 'opencode.json');
    const zcDbPath = resolveZCodeDbPath(jobDir);

    if (action === 'run' && existsSync(metaPath)) {
      const err = new Error(`Worker job "${resolvedJobId}" already exists. Use action "resume" or choose a new jobId.`);
      err.code = 'EEXIST';
      throw err;
    }

    if (action === 'resume') {
      frozenMeta = readJsonSafe(metaPath);
      prevState = readJsonSafe(statePath);
      if (!frozenMeta || !prevState) {
        const err = new Error(`Worker job metadata is missing or corrupt: ${resolvedJobId}`);
        err.code = 'ENOENT';
        throw err;
      }
      targetHarness = frozenMeta.harness || prevState.harness || 'pi';
      let sessionValid = false;
      if (targetHarness === 'opencode') {
        opencodeSessionId = frozenMeta.opencodeSessionId || prevState.opencodeSessionId || null;
        opencodeSessionPersisted = Boolean(opencodeSessionId);
        try {
          const st = statSync(ocDbPath);
          sessionValid = st.isFile() && st.size > 0 && Boolean(opencodeSessionId);
        } catch {
          sessionValid = false;
        }
      } else if (targetHarness === 'zcode') {
        zcodeSessionId = frozenMeta.zcodeSessionId || prevState.zcodeSessionId || null;
        zcodeSessionPersisted = Boolean(zcodeSessionId);
        try {
          const st = statSync(zcDbPath);
          sessionValid = st.isFile() && st.size > 0 && Boolean(zcodeSessionId);
        } catch {
          sessionValid = false;
        }
      } else if (targetHarness === 'codex') {
        codexSessionId = frozenMeta.codexSessionId || prevState.codexSessionId || null;
        codexSessionPersisted = Boolean(codexSessionId);
        const cxHome = join(runtimeDir, 'codex-home');
        sessionValid = Boolean(
          codexSessionId &&
            (existsSync(join(cxHome, 'sessions')) || existsSync(join(cxHome, 'state_5.sqlite')))
        );
      } else {
        sessionPath = resolveSessionPath(jobDir);
        try {
          const st = statSync(sessionPath);
          sessionValid = st.isFile() && st.size > 0;
        } catch {
          sessionValid = false;
        }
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
    if (presetDef.id === 'clean-room' && effectiveSubagents !== 'off') {
      throw new Error('Preset "clean-room" forbids subagents (cannot combine clean-room with subagents=self).');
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
    const effectiveAllowImages =
      action === 'resume' ? Boolean(frozenMeta.allowImages) : Boolean(allowImages);
    const effectiveMaxTurns =
      Number.isFinite(Number(maxTurns)) && Number(maxTurns) > 0
        ? Number(maxTurns)
        : action === 'resume' && frozenMeta.maxTurns
          ? frozenMeta.maxTurns
          : presetDef.defaultMaxTurns;

    const sourceAgentDir = resolvePiAgentDir();
    let catalogModel = null;
    if (action === 'resume') {
      targetHarness = frozenMeta.harness || prevState.harness || 'pi';
      resolvedModel = frozenMeta.model;
      catalogModel = snapshot.models.find((m) => m.id === resolvedModel) || null;
      if (frozenMeta.provider && frozenMeta.rawModelId) {
        targetProvider = frozenMeta.provider;
        rawModelId = frozenMeta.rawModelId;
        isLocalTarget =
          typeof frozenMeta.isLocal === 'boolean'
            ? frozenMeta.isLocal
            : catalogModel
              ? Boolean(catalogModel.isLocal)
              : targetProvider === 'magpie';
        targetAuthType = frozenMeta.authType || catalogModel?.authType || 'api_key';
      } else {
        const sel = resolveModelSelection(snapshot, {
          modelId: resolvedModel,
          harness: targetHarness,
          mode: 'worker',
          piAgentDir: sourceAgentDir,
        });
        targetHarness = sel.harness;
        targetProvider = sel.provider;
        rawModelId = sel.rawModelId;
        isLocalTarget = sel.isLocal;
        targetAuthType = sel.authType;
        catalogModel = sel.catalogModel;
      }
    } else {
      const sel = resolveModelSelection(snapshot, {
        modelId,
        harness,
        mode: 'worker',
        piAgentDir: sourceAgentDir,
      });
      targetHarness = sel.harness;
      targetProvider = sel.provider;
      rawModelId = sel.rawModelId;
      isLocalTarget = sel.isLocal;
      targetAuthType = sel.authType;
      resolvedModel = sel.id;
      catalogModel = sel.catalogModel;
    }

    isFreeModel = Boolean(
      catalogModel?.cost &&
        Number(catalogModel.cost.input) === 0 &&
        Number(catalogModel.cost.output) === 0
    );

    if (effectiveBaseUrl) {
      isLocalTarget = isLoopbackUrl(effectiveBaseUrl);
    }

    const effectiveEndpointUrl =
      effectiveBaseUrl ||
      catalogModel?.baseUrl ||
      (targetProvider === 'magpie' ? snapshot.baseUrl : null);
    const effectiveLocalPort = isLocalTarget
      ? resolvePortFromBaseUrl(effectiveEndpointUrl, targetProvider === 'magpie' ? snapshot.gatewayPort : null)
      : null;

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

    let subagentsEntryPath = null;
    if (targetHarness === 'pi' && effectiveSubagents === 'self') {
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
    assertSafeDirectoryAncestors(jobDir, 'runtime/agent');
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    mkdirSync(agentDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(agentDir, 'agents'), { recursive: true, mode: 0o700 });

    const effectiveTitle =
      (typeof title === 'string' && title.trim() ? normalizeWorkerTitle(title, 120) || title.trim() : '') ||
      (frozenMeta?.title ? normalizeWorkerTitle(frozenMeta.title, 120) || frozenMeta.title : '') ||
      normalizeWorkerTitle(redactText(prompt, 240), 120) ||
      resolvedJobId;

    if (action === 'run') {
      const meta = {
        jobId: resolvedJobId,
        title: effectiveTitle,
        harness: targetHarness,
        provider: targetProvider,
        rawModelId,
        isLocal: isLocalTarget,
        authType: targetAuthType,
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
      frozenMeta = meta;
    }

    if (presetDef.allowWeb && effectiveWeb !== 'off') {
      const discovered = discoverHostMcpServers({
        sourceAgentDir,
        allowlist: Array.isArray(effectiveMcpServers) ? effectiveMcpServers : null,
      });
      if (discovered.length > 0) {
        bridge = await startMcpBridge({ servers: discovered });
      }
    }

    const systemAppendix = buildSystemPromptAppendix({
      presetDef,
      allowWrite: effectiveAllowWrite,
      verifyCmd: effectiveVerifyCmd,
      resolvedSkills: resolvedSkillPaths,
    });

    const shouldStripProxy =
      isLocalTarget &&
      (effectiveSandbox === 'seatbelt' || !presetDef.allowWeb || effectiveWeb === 'off');

    let spawnCmd = null;
    let spawnArgs = [];
    let spawnEnv = null;

    if (targetHarness === 'opencode') {
      const ocAgentName = presetDef.id === 'clean-room' ? 'agy-clean' : 'agy-worker';
      const ocConfig = buildOpenCodeRuntimeConfig({
        agentName: ocAgentName,
        systemPrompt: systemAppendix,
        tools: presetDef.tools,
        noTools: presetDef.tools.length === 0,
        subagents: effectiveSubagents,
        bridge,
        allowWeb: presetDef.allowWeb,
        webMode: effectiveWeb,
        resolvedSkillPaths,
        provider: targetProvider,
        baseUrl: effectiveBaseUrl,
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
        const binDir = join(runtimeDir, 'bin');
        mkdirSync(binDir, { recursive: true, mode: 0o700 });
        const pyLink = join(binDir, 'python');
        try {
          rmSync(pyLink, { force: true });
        } catch {
          // ignore
        }
        symlinkSync(python3Path, pyLink);
        baseEnv.PATH = baseEnv.PATH ? `${binDir}${delimiter}${baseEnv.PATH}` : binDir;
      }

      spawnEnv = buildOpenCodeEnv({
        baseEnv,
        dbPath: ocDbPath,
        configPath: ocConfigPath,
        provider: targetProvider,
        allowContextFiles: presetDef.allowContextFiles,
        sandbox: effectiveSandbox,
        runtimeDir,
      });

      const ocArgs = buildOpenCodeRunArgs({
        provider: targetProvider,
        rawModelId,
        thinking: resolvedThinking,
        agentName: ocAgentName,
        sessionId: action === 'resume' ? opencodeSessionId : null,
        title: action === 'run' ? effectiveTitle : null,
        prompt: prompt.trim(),
      });

      spawnCmd = snapshot.opencode.binary;
      spawnArgs = ocArgs;

      if (effectiveSandbox === 'seatbelt') {
        const runHomeDir = join(runtimeDir, 'home');
        const runTmpDir = join(runtimeDir, 'tmp');
        mkdirSync(runHomeDir, { recursive: true, mode: 0o700 });
        mkdirSync(runTmpDir, { recursive: true, mode: 0o700 });
        spawnEnv.HOME = safeRealpath(runHomeDir);
        spawnEnv.TMPDIR = safeRealpath(runTmpDir);

        const ocAllowRead = [...effectiveAllowReadFiles];
        const hostOcCfg = join(resolveOpenCodeConfigDir(), 'opencode.json');
        const hostOcAuth = join(resolveOpenCodeDataDir(), 'auth.json');
        if (existsSync(hostOcCfg)) ocAllowRead.push(hostOcCfg);
        if (existsSync(hostOcAuth)) ocAllowRead.push(hostOcAuth);

        const allowedLocalPorts = [
          ...(effectiveLocalPort ? [effectiveLocalPort] : []),
          ...(bridge ? [bridge.port] : []),
        ];
        const profileText = buildSeatbeltProfile({
          harness: 'opencode',
          denyRoots: effectiveDenyRoots,
          allowReadFiles: ocAllowRead,
          extraRwSubpaths: [runtimeDir],
          allowCwdWrite: Boolean(presetDef.allowWrite),
          allowedLocalPorts,
          allowRemoteNetwork: !isLocalTarget,
          strictSockets: true,
          execCwd: effectiveCwd,
          runDir: runtimeDir,
          piBinary: snapshot.opencode.binary,
          sourceAgentDir,
          nodeExecPath: process.execPath,
          subagents: effectiveSubagents,
        });
        const profilePath = join(jobDir, 'seatbelt.sb');
        writeFileSync(profilePath, profileText, { mode: 0o600 });
        spawnCmd = SEATBELT_BIN;
        spawnArgs = ['-f', profilePath, snapshot.opencode.binary, ...ocArgs];
      }
    } else if (targetHarness === 'zcode') {
      assertSafeDirectoryAncestors(jobDir, 'runtime/zcode-home/.zcode/v2');
      const baseEnv = buildScrubbedEnv(null, {
        stripProxy: shouldStripProxy,
        provider: targetProvider,
      });
      const python3Path = resolveExecutableOnPath(
        'python3',
        baseEnv.PATH || process.env.PATH || ''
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
        baseEnv.PATH = baseEnv.PATH ? `${binDir}${delimiter}${baseEnv.PATH}` : binDir;
      }

      const zcRuntime = prepareZCodeRuntime({
        install: snapshot.zcode,
        runtimeDir,
        execCwd: effectiveCwd,
        targetProvider,
        rawModelId,
        authType: targetAuthType,
        thinking: resolvedThinking,
        mode: 'worker',
        allowWrite: Boolean(presetDef.allowWrite),
        tools: presetDef.tools,
        noTools: presetDef.tools.length === 0,
        subagents: effectiveSubagents,
        bridge,
        allowWeb: presetDef.allowWeb,
        webMode: effectiveWeb,
        resolvedSkillPaths,
        systemPrompt: systemAppendix,
        baseUrl: effectiveBaseUrl,
        baseEnv,
        shouldStripProxy,
        sessionId: action === 'resume' ? zcodeSessionId : null,
        prompt: prompt.trim(),
      });

      spawnCmd = zcRuntime.command;
      spawnArgs = zcRuntime.args;
      spawnEnv = zcRuntime.env;

      if (effectiveSandbox === 'seatbelt') {
        const zcAllowReadFiles = [
          ...effectiveAllowReadFiles,
          ...zcRuntime.allowReadFiles,
          ZCODE_KEYRING_HOOK_PATH,
        ];
        const zcAllowReadSubpaths = Array.isArray(zcRuntime.allowReadSubpaths)
          ? zcRuntime.allowReadSubpaths
          : zcRuntime.appDir
            ? [zcRuntime.appDir]
            : [];
        const allowedLocalPorts = [
          ...(effectiveLocalPort ? [effectiveLocalPort] : []),
          ...(bridge ? [bridge.port] : []),
        ];
        const profileText = buildSeatbeltProfile({
          harness: 'zcode',
          denyRoots: effectiveDenyRoots,
          allowReadFiles: zcAllowReadFiles,
          allowReadSubpaths: zcAllowReadSubpaths,
          extraRwSubpaths: [runtimeDir],
          extraPostRwSubpaths: zcRuntime.extraPostRwSubpaths || [],
          allowCwdWrite: Boolean(presetDef.allowWrite),
          allowedLocalPorts,
          allowRemoteNetwork: !isLocalTarget,
          strictSockets: true,
          execCwd: effectiveCwd,
          runDir: runtimeDir,
          piBinary: zcRuntime.command,
          sourceAgentDir,
          nodeExecPath: process.execPath,
          subagents: effectiveSubagents,
        });
        const profilePath = join(jobDir, 'seatbelt.sb');
        writeFileSync(profilePath, profileText, { mode: 0o600 });
        spawnCmd = SEATBELT_BIN;
        spawnArgs = ['-f', profilePath, zcRuntime.command, ...zcRuntime.args];
      }
    } else if (targetHarness === 'codex') {
      assertSafeDirectoryAncestors(jobDir, 'runtime/codex-home');
      const baseEnv = buildScrubbedEnv(null, {
        stripProxy: shouldStripProxy,
        provider: targetProvider,
      });
      const python3Path = resolveExecutableOnPath(
        'python3',
        baseEnv.PATH || process.env.PATH || ''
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
        baseEnv.PATH = baseEnv.PATH ? `${binDir}${delimiter}${baseEnv.PATH}` : binDir;
      }

      const cxRuntime = prepareCodexRuntime({
        binary: snapshot.codex.binary,
        runtimeDir,
        execCwd: effectiveCwd,
        targetProvider,
        rawModelId,
        authType: targetAuthType,
        thinking: resolvedThinking,
        mode: 'worker',
        allowWrite: Boolean(presetDef.allowWrite),
        noTools: presetDef.tools.length === 0,
        subagents: effectiveSubagents,
        bridge,
        allowWeb: presetDef.allowWeb,
        webMode: effectiveWeb,
        allowContextFiles: Boolean(presetDef.allowContextFiles),
        sandbox: effectiveSandbox,
        resolvedSkillPaths,
        systemPrompt: systemAppendix,
        catalogModel,
        baseUrl: effectiveBaseUrl,
        baseEnv,
        shouldStripProxy,
        sessionId: action === 'resume' ? codexSessionId : null,
        prompt: prompt.trim(),
      });

      spawnCmd = cxRuntime.command;
      spawnArgs = cxRuntime.args;
      spawnEnv = cxRuntime.env;

      if (effectiveSandbox === 'seatbelt') {
        const cxAllowReadFiles = [...effectiveAllowReadFiles, ...cxRuntime.allowReadFiles];
        const cxAllowReadSubpaths = Array.isArray(cxRuntime.allowReadSubpaths)
          ? cxRuntime.allowReadSubpaths
          : [];
        const allowedLocalPorts = [
          ...(effectiveLocalPort ? [effectiveLocalPort] : []),
          ...(bridge ? [bridge.port] : []),
        ];
        const profileText = buildSeatbeltProfile({
          harness: 'codex',
          denyRoots: effectiveDenyRoots,
          allowReadFiles: cxAllowReadFiles,
          allowReadSubpaths: cxAllowReadSubpaths,
          extraRwSubpaths: [runtimeDir],
          allowCwdWrite: Boolean(presetDef.allowWrite),
          allowedLocalPorts,
          allowRemoteNetwork: !isLocalTarget,
          strictSockets: true,
          execCwd: effectiveCwd,
          runDir: runtimeDir,
          piBinary: cxRuntime.command,
          sourceAgentDir,
          nodeExecPath: process.execPath,
          subagents: effectiveSubagents,
        });
        const profilePath = join(jobDir, 'seatbelt.sb');
        writeFileSync(profilePath, profileText, { mode: 0o600 });
        spawnCmd = SEATBELT_BIN;
        spawnArgs = ['-f', profilePath, cxRuntime.command, ...cxRuntime.args];
      }
    } else {
      const authTypes = readPiAuthTypes(sourceAgentDir);
      const useOAuthSymlink =
        targetAuthType === 'oauth' || authTypes.get(targetProvider) === 'oauth';
      const authMount = mountPiAuth(sourceAgentDir, agentDir, {
        useOAuthSymlink,
        targetProvider,
        baseDir: jobDir,
      });

      copyPiModelsAndRewriteBaseUrl({
        sourceAgentDir,
        agentDir,
        targetProvider,
        baseUrl: effectiveBaseUrl,
      });

      if (bridge) {
        writeFileSync(
          join(agentDir, 'mcp.json'),
          JSON.stringify(bridge.mcpConfig, null, 2) + '\n',
          { mode: 0o600 }
        );
        chmodSync(join(agentDir, 'mcp.json'), 0o600);
      }

      if (effectiveSubagents === 'self') {
        writePiSubagentsConfig(agentDir);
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

      writePiSettings({
        agentDir,
        targetProvider,
        rawModelId,
        resolvedThinking,
        catalogModel,
        allowImages: effectiveAllowImages,
        defaultTools: cliTools,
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

      const args = [
        '-p',
        '--mode',
        'json',
        '--session',
        sessionPath,
        '--provider',
        targetProvider,
        '--model',
        rawModelId,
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

      spawnCmd = snapshot.pi.binary;
      spawnArgs = args;
      spawnEnv = scrubbedEnv;

      if (effectiveSandbox === 'seatbelt') {
        const runHomeDir = join(runtimeDir, 'home');
        const runTmpDir = join(runtimeDir, 'tmp');
        mkdirSync(runHomeDir, { recursive: true, mode: 0o700 });
        mkdirSync(runTmpDir, { recursive: true, mode: 0o700 });
        spawnEnv.HOME = safeRealpath(runHomeDir);
        spawnEnv.TMPDIR = safeRealpath(runTmpDir);

        const allowedLocalPorts = [
          ...(effectiveLocalPort ? [effectiveLocalPort] : []),
          ...(bridge ? [bridge.port] : []),
        ];
        const extraRwSubpaths = [runtimeDir];
        const extraRwFiles = [];
        if (authMount.mode === 'symlink' && authMount.sourceRealPath) {
          extraRwFiles.push(authMount.sourceRealPath);
          extraRwSubpaths.push(`${authMount.sourceRealPath}.lock`);
        }

        // Grant Seatbelt rw ONLY to runtimeDir (not jobDir), protecting meta.json/state.json/lock
        const profileText = buildSeatbeltProfile({
          harness: 'pi',
          denyRoots: effectiveDenyRoots,
          allowReadFiles: effectiveAllowReadFiles,
          extraRwSubpaths,
          extraRwFiles,
          allowCwdWrite: Boolean(presetDef.allowWrite),
          allowedLocalPorts,
          allowRemoteNetwork: !isLocalTarget,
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
    }

    const prevTel = prevState?.telemetry || {};
    const buildRunTelemetryObject = () => {
      const denom = runFreshInput + runCacheRead;
      const runCacheHitRate = denom > 0 ? Number((runCacheRead / denom).toFixed(4)) : null;
      return {
        turns: runTurns,
        maxTurns: effectiveMaxTurns,
        peakContextTokens: runPeakContext,
        freshInputTokens: runFreshInput,
        cacheReadTokens: runCacheRead,
        cacheWriteTokens: runCacheWrite,
        outputTokens: runOutput,
        reasoningTokens: runReasoningTokens,
        compactions: runCompactions,
        subagentRuns: runSubagentRuns,
        costUsd: runCostReported ? Number(runCostUsd.toFixed(6)) : null,
        costReported: runCostReported,
        cacheHitRate: runCacheHitRate,
        durationMs: Math.max(0, Math.round(performance.now() - runStartPerf)),
      };
    };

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
        reasoningTokens: Number(prevTel.reasoningTokens || 0) + runReasoningTokens,
        compactions: Number(prevTel.compactions || 0) + runCompactions,
        subagentRuns: Number(prevTel.subagentRuns || 0) + runSubagentRuns,
        costUsd: totalCost,
        costReported: Boolean(prevTel.costReported) || runCostReported,
        ttftMs,
        tokPerSec,
        cacheHitRate,
        durationMs: Math.max(0, Math.round(performance.now() - runStartPerf)),
        mcpBridgeServers: bridge ? bridge.serverNames : [],
      };
    };

    const workerTaskKind = presetDef.allowWrite ? 'execute' : 'review';
    const workerIdentity = inferModelIdentity({
      model: resolvedModel,
      harness: targetHarness,
      provider: targetProvider,
    });

    currentState = {
      jobId: resolvedJobId,
      title: effectiveTitle,
      taskKind: workerTaskKind,
      rawMode: 'worker',
      sessionMode: 'resumable',
      harness: workerIdentity.harness,
      provider: workerIdentity.provider,
      channel: workerIdentity.channel,
      preset: presetDef.id,
      model: resolvedModel,
      thinking: resolvedThinking,
      cwd: effectiveCwd,
      status: 'running',
      runSeq,
      ...(opencodeSessionId ? { opencodeSessionId } : {}),
      ...(zcodeSessionId ? { zcodeSessionId } : {}),
      ...(codexSessionId ? { codexSessionId } : {}),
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
      runTelemetry: buildRunTelemetryObject(),
      alert: null,
      verification: null,
      diffSummary: null,
      whitelistViolation: null,
      lastError: null,
    };

    writeJsonAtomic(statePath, currentState);
    runStarted = true;

    appendJobEvent(jobDir, {
      type: 'run_start',
      action,
      runSeq,
      harness: targetHarness,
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
      currentState.runTelemetry = buildRunTelemetryObject();
      currentState.alert = alertState;
      if (opencodeSessionId) {
        currentState.opencodeSessionId = opencodeSessionId;
      }
      if (zcodeSessionId) {
        currentState.zcodeSessionId = zcodeSessionId;
      }
      if (codexSessionId) {
        currentState.codexSessionId = codexSessionId;
      }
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
      env: spawnEnv,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    if (child.pid) {
      processSpawned = true;
      spawnedChildPid = child.pid;
      spawnedChildStartTime = getProcessStartTime(child.pid);
      currentState.childPid = child.pid;
      currentState.childStartTime = spawnedChildStartTime;
      flushState(true);
    }

    if (Number.isFinite(timeoutSec) && timeoutSec > 0) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        verifyAbortController.abort();
        terminateHarnessProcess();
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
      const text = extractTextFromContent(msg.content).trim();
      lastAssistantText = text;
      if (text) finalText = text;
      if (typeof msg.errorMessage === 'string' && msg.errorMessage) {
        eventError = msg.errorMessage;
        unresolvedError = true;
      } else if (msg.stopReason === 'error') {
        unresolvedError = true;
      } else if (text && (!msg.stopReason || msg.stopReason === 'stop' || msg.stopReason === 'end_turn')) {
        unresolvedError = false;
      }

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
        if (usage.cost && typeof usage.cost === 'object') {
          runCostReported = true;
          runCostUsd += extractCostUsd(usage);
        }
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

    let ocStepTextParts = [];
    const persistOpenCodeSessionId = (sid) => {
      if (!sid) return;
      opencodeSessionId = sid;
      currentState.opencodeSessionId = sid;
      if (!opencodeSessionPersisted && frozenMeta) {
        opencodeSessionPersisted = true;
        frozenMeta.opencodeSessionId = sid;
        try {
          writeJsonAtomic(metaPath, frozenMeta);
        } catch {
          // non-fatal
        }
      }
    };

    const persistZCodeSessionId = (sid) => {
      if (!sid) return;
      zcodeSessionId = sid;
      currentState.zcodeSessionId = sid;
      if (!zcodeSessionPersisted && frozenMeta) {
        zcodeSessionPersisted = true;
        frozenMeta.zcodeSessionId = sid;
        try {
          writeJsonAtomic(metaPath, frozenMeta);
        } catch {
          // non-fatal
        }
      }
    };

    const persistCodexSessionId = (sid) => {
      if (!sid) return;
      codexSessionId = sid;
      currentState.codexSessionId = sid;
      if (!codexSessionPersisted && frozenMeta) {
        codexSessionPersisted = true;
        frozenMeta.codexSessionId = sid;
        try {
          writeJsonAtomic(metaPath, frozenMeta);
        } catch {
          // non-fatal
        }
      }
    };

    rl.on('line', (line) => {
      if (maxTurnsReached) return;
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
        if (parsed.sessionId) {
          persistOpenCodeSessionId(parsed.sessionId);
        }
        if (parsed.kind === 'turn_start') {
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
            terminateHarnessProcess();
            return;
          }
          turnStartPerf = performance.now();
          firstGenPerf = null;
          ocStepTextParts = [];
          currentState.currentActivity = `Turn ${Number(prevTel.turns || 0) + runTurns + 1} thinking...`;
          flushState(false);
        } else if (parsed.kind === 'reasoning' || parsed.kind === 'text') {
          const now = performance.now();
          if (ttftMs === null) {
            ttftMs = Math.max(0, Math.round(now - turnStartPerf));
          }
          if (firstGenPerf === null) {
            firstGenPerf = now;
          }
          if (parsed.kind === 'text') {
            if (parsed.genSec && parsed.genSec > 0) {
              genDurationSec += parsed.genSec;
            }
            if (parsed.text) {
              ocStepTextParts.push(parsed.text);
              finalText = ocStepTextParts.join('\n');
            }
          }
        } else if (parsed.kind === 'tool_use') {
          const toolName = parsed.toolName || 'tool';
          const redactedArgs = redactText(JSON.stringify(redactObject(parsed.args || {})), 120);
          currentState.currentActivity = `Running ${toolName}`;
          appendJobEvent(jobDir, {
            type: 'tool_start',
            tool: toolName,
            summary: redactedArgs,
          });
          if (parsed.isError) {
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
          appendJobEvent(jobDir, {
            type: 'tool_end',
            tool: toolName,
            isError: parsed.isError,
          });
          flushState(true);
        } else if (parsed.kind === 'turn_end') {
          runTurns += 1;
          stopReason = parsed.stopReason || stopReason;
          if (ttftMs === null) {
            ttftMs = Math.max(0, Math.round(performance.now() - turnStartPerf));
          }
          if (firstGenPerf !== null && genDurationSec === 0) {
            const deltaSec = (performance.now() - firstGenPerf) / 1000;
            if (deltaSec > 0) genDurationSec += deltaSec;
          }
          firstGenPerf = null;

          const u = parsed.usage;
          const ctxTokens = u.input + u.cacheRead + u.cacheWrite;
          if (ctxTokens > runPeakContext) runPeakContext = ctxTokens;
          runFreshInput += u.input;
          runCacheRead += u.cacheRead;
          runCacheWrite += u.cacheWrite;
          runOutput += u.output;
          runReasoningTokens += u.reasoning || 0;
          if (parsed.costReported && typeof parsed.costUsd === 'number') {
            runCostReported = true;
            runCostUsd += parsed.costUsd;
          }
          const stepText = ocStepTextParts.join('\n').trim();
          lastAssistantText = stepText;
          if (stepText) {
            finalText = stepText;
          }
          if (parsed.stopReason === 'stop' || parsed.stopReason === 'end_turn') {
            unresolvedError = false;
          }

          appendJobEvent(jobDir, {
            type: 'turn_metrics',
            turn: runTurns,
            stopReason: parsed.stopReason || null,
            outputTokens: u.output,
          });
          flushState(true);
          const ocFinishedCleanly =
            parsed.stopReason === 'stop' || parsed.stopReason === 'end_turn';
          if (
            effectiveMaxTurns > 0 &&
            runTurns >= effectiveMaxTurns &&
            !ocFinishedCleanly &&
            !maxTurnsReached
          ) {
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
            terminateHarnessProcess();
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
        if (parsed.sessionId) {
          persistZCodeSessionId(parsed.sessionId);
        }
        if (parsed.kind === 'model_observed') {
          if (parsed.observedProviderId) actualProvider = parsed.observedProviderId;
          if (parsed.observedModelId) actualModel = parsed.observedModelId;
          // In-stream silent fallback guard
          if (
            (parsed.observedProviderId && parsed.observedProviderId !== targetProvider) ||
            (parsed.observedModelId && parsed.observedModelId !== rawModelId)
          ) {
            eventError = `ZCode silently fell back from ${targetProvider}/${rawModelId} to ${parsed.observedProviderId || 'unknown'}/${parsed.observedModelId || 'unknown'}. Verify provider credentials or run zcode-login.`;
            stopReason = 'error';
            unresolvedError = true;
            terminateHarnessProcess();
            return;
          }
          if (typeof parsed.iteration === 'number') {
            const nextIter = parsed.iteration + 1;
            if (effectiveMaxTurns > 0 && nextIter > effectiveMaxTurns && !maxTurnsReached) {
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
              terminateHarnessProcess();
              return;
            }
            if (nextIter > runTurns) {
              runTurns = nextIter;
              currentState.currentActivity = `Turn ${Number(prevTel.turns || 0) + runTurns} running...`;
              flushState(false);
            }
          }
        } else if (parsed.kind === 'turn_start') {
          turnStartPerf = performance.now();
          firstGenPerf = null;
          ocStepTextParts = [];
          currentState.currentActivity = `Turn ${Number(prevTel.turns || 0) + Math.max(1, runTurns)} thinking...`;
          flushState(false);
        } else if (parsed.kind === 'reasoning' || parsed.kind === 'text') {
          const now = performance.now();
          if (ttftMs === null) {
            ttftMs = Math.max(0, Math.round(now - turnStartPerf));
          }
          if (firstGenPerf === null) {
            firstGenPerf = now;
          }
          if (parsed.kind === 'text' && parsed.text) {
            ocStepTextParts.push(parsed.text);
            finalText = ocStepTextParts.join('');
          }
        } else if (parsed.kind === 'activity') {
          currentState.currentActivity = parsed.label;
          flushState(false);
        } else if (parsed.kind === 'tool_use') {
          const toolName = parsed.toolName || 'tool';
          const redactedArgs = redactText(JSON.stringify(redactObject(parsed.args || {})), 120);
          currentState.currentActivity = `Running ${toolName}`;
          appendJobEvent(jobDir, {
            type: 'tool_end',
            tool: toolName,
            summary: redactedArgs,
            isError: parsed.isError,
          });
          if (parsed.isError) {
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
          flushState(true);
        } else if (parsed.kind === 'result') {
          if (firstGenPerf !== null) {
            const deltaSec = (performance.now() - firstGenPerf) / 1000;
            if (deltaSec > 0) genDurationSec += deltaSec;
            firstGenPerf = null;
          }
          runTurns = Math.max(runTurns, parsed.modelRequestCount || 1);
          stopReason = parsed.stopReason || 'stop';
          const u = parsed.usage;
          if (u.contextUsed > runPeakContext) runPeakContext = u.contextUsed;
          runFreshInput += u.input;
          runCacheRead += u.cacheRead;
          runCacheWrite += u.cacheWrite;
          runOutput += u.output;
          runReasoningTokens += u.reasoning || 0;
          if (parsed.costReported && typeof parsed.costUsd === 'number') {
            runCostReported = true;
            runCostUsd += parsed.costUsd;
          }
          const resultText = parsed.text || ocStepTextParts.join('').trim();
          lastAssistantText = resultText;
          if (resultText) finalText = resultText;
          if (stopReason === 'stop' || stopReason === 'end_turn') {
            unresolvedError = false;
          }
          appendJobEvent(jobDir, {
            type: 'turn_metrics',
            turn: runTurns,
            stopReason,
            outputTokens: u.output,
          });
          flushState(true);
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
        if (parsed.kind === 'thread_start' && parsed.sessionId) {
          persistCodexSessionId(parsed.sessionId);
          return;
        }
        if (parsed.kind === 'turn_start') {
          turnStartPerf = performance.now();
          firstGenPerf = null;
          ocStepTextParts = [];
          currentState.currentActivity = `Turn ${Number(prevTel.turns || 0) + runTurns + 1} thinking...`;
          flushState(false);
        } else if (parsed.kind === 'reasoning' || parsed.kind === 'text') {
          const now = performance.now();
          if (ttftMs === null) {
            ttftMs = Math.max(0, Math.round(now - turnStartPerf));
          }
          if (firstGenPerf === null) {
            firstGenPerf = now;
          }
          if (parsed.kind === 'text' && parsed.text) {
            const trimmedText = parsed.text.trim();
            if (trimmedText) {
              if (parsed.phase === 'final_answer' || !parsed.phase) {
                ocStepTextParts = [trimmedText];
                lastAssistantText = trimmedText;
                finalText = trimmedText;
              } else if (!finalText) {
                finalText = trimmedText;
              }
            }
          }
        } else if (parsed.kind === 'activity') {
          if (parsed.label) {
            currentState.currentActivity = parsed.label;
            flushState(false);
          }
        } else if (parsed.kind === 'tool_use') {
          const toolName = parsed.toolName || 'tool';
          const redactedArgs = redactText(JSON.stringify(redactObject(parsed.args || {})), 120);
          currentState.currentActivity = `Running ${toolName}`;
          appendJobEvent(jobDir, {
            type: 'tool_end',
            tool: toolName,
            summary: redactedArgs,
            isError: parsed.isError,
          });
          if (parsed.isError) {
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
          flushState(true);
        } else if (parsed.kind === 'turn_end') {
          if (firstGenPerf !== null) {
            const deltaSec = (performance.now() - firstGenPerf) / 1000;
            if (deltaSec > 0) genDurationSec += deltaSec;
            firstGenPerf = null;
          }
          runTurns += 1;
          stopReason = parsed.stopReason || 'stop';
          const u = parsed.usage;
          if (u.contextUsed > runPeakContext) runPeakContext = u.contextUsed;
          runFreshInput += u.input;
          runCacheRead += u.cacheRead;
          runCacheWrite += u.cacheWrite;
          runOutput += u.output;
          runReasoningTokens += u.reasoning || 0;
          if (parsed.costReported && typeof parsed.costUsd === 'number') {
            runCostReported = true;
            runCostUsd += parsed.costUsd;
          }
          const stepText = ocStepTextParts.join('\n').trim();
          if (stepText) {
            lastAssistantText = stepText;
            finalText = stepText;
          }
          if (stopReason === 'stop' || stopReason === 'end_turn') {
            unresolvedError = false;
          }
          appendJobEvent(jobDir, {
            type: 'turn_metrics',
            turn: runTurns,
            stopReason,
            outputTokens: u.output,
          });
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
            terminateHarnessProcess();
          }
        } else if (parsed.kind === 'error') {
          eventError = parsed.message;
          stopReason = 'error';
          unresolvedError = true;
        }
        return;
      }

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
        const piFinishedCleanly = stopReason === 'stop' || stopReason === 'end_turn';
        if (
          effectiveMaxTurns > 0 &&
          runTurns >= effectiveMaxTurns &&
          !piFinishedCleanly &&
          !maxTurnsReached
        ) {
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
          terminateHarnessProcess();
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
            const text = extractTextFromContent(msg.content).trim();
            if (text) {
              lastAssistantText = text;
              finalText = text;
              break;
            }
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
            if (spawnedChildPid) {
              killProcessTree(spawnedChildPid, 'SIGKILL', {
                expectedStartTime: spawnedChildStartTime,
              });
            }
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

    // Immediately sweep the harness process tree and clear PID BEFORE entering diff/verify
    // so finally() can never signal a recycled PID minutes later.
    if (sigkillHandle) {
      clearTimeout(sigkillHandle);
      sigkillHandle = null;
    }
    if (spawnedChildPid) {
      killProcessTree(spawnedChildPid, 'SIGKILL', { expectedStartTime: spawnedChildStartTime });
      spawnedChildPid = null;
      spawnedChildStartTime = null;
    }

    if (spawnError) {
      throw spawnError;
    }

    const captureAndCheckDiff = () => {
      if (!presetDef.allowWrite || !beforeTreeSnap.isGit || !beforeTreeSnap.treeHash) {
        return { diff: null, whitelist: { ok: true, violations: [] } };
      }
      const afterTreeSnap = captureTreeSnapshot(effectiveCwd);
      if (!afterTreeSnap.isGit || !afterTreeSnap.treeHash) {
        return {
          diff: null,
          whitelist:
            effectiveAllowWrite.length > 0
              ? { ok: false, violations: ['<snapshot-failed>'] }
              : { ok: true, violations: [] },
        };
      }
      const diff = diffTreeSnapshots(effectiveCwd, beforeTreeSnap.treeHash, afterTreeSnap.treeHash);
      writeJsonAtomic(diffPath, {
        runSeq,
        updatedAt: new Date().toISOString(),
        ...diff,
      });
      const whitelist = checkWriteWhitelist(diff.files, effectiveAllowWrite, {
        cwd: effectiveCwd,
      });
      return { diff, whitelist };
    };

    // Diff & write whitelist verification before verify
    let { diff: diffResult, whitelist: whitelistCheck } = captureAndCheckDiff();

    const piExitedOk =
      !timedOut &&
      !abortedBySignal &&
      !unresolvedError &&
      (exitCode === 0 || maxTurnsReached) &&
      stopReason !== 'error';

    let verification = null;
    if (effectiveVerifyCmd && piExitedOk && whitelistCheck.ok) {
      currentState.currentActivity = `Verifying: ${redactText(effectiveVerifyCmd, 60)}`;
      flushState(true);
      const verifyEnv = buildScrubbedEnv(null, { stripProxy: effectiveSandbox === 'seatbelt' });
      let verifySandboxProfile = null;
      if (effectiveSandbox === 'seatbelt') {
        const verifyHome = join(runtimeDir, 'verify-home');
        const verifyTmp = join(runtimeDir, 'verify-tmp');
        mkdirSync(verifyHome, { recursive: true, mode: 0o700 });
        mkdirSync(verifyTmp, { recursive: true, mode: 0o700 });
        verifyEnv.HOME = safeRealpath(verifyHome);
        verifyEnv.TMPDIR = safeRealpath(verifyTmp);
        const verifyProfileText = buildSeatbeltProfile({
          harness: 'verify',
          denyRoots: effectiveDenyRoots,
          allowReadFiles: effectiveAllowReadFiles,
          extraRwSubpaths: [verifyHome, verifyTmp],
          allowCwdWrite: Boolean(presetDef.allowWrite),
          allowedLocalPorts: [],
          allowRemoteNetwork: false,
          strictSockets: true,
          execCwd: effectiveCwd,
          runDir: verifyTmp,
          piBinary: '/bin/sh',
          sourceAgentDir,
          nodeExecPath: process.execPath,
          subagents: 'off',
        });
        verifySandboxProfile = join(jobDir, 'verify-seatbelt.sb');
        writeFileSync(verifySandboxProfile, verifyProfileText, { mode: 0o600 });
      }
      verification = await runVerificationCommand(effectiveVerifyCmd, {
        cwd: effectiveCwd,
        env: verifyEnv,
        sandboxProfile: verifySandboxProfile,
        signal: verifyAbortController.signal,
      });
      verification = { runSeq, ...verification };
      appendJobEvent(jobDir, {
        type: 'verification',
        runSeq,
        ok: verification.ok,
        exitCode: verification.exitCode,
        durationMs: verification.durationMs,
      });

      // Re-capture final diff & re-check write whitelist AFTER verification so verify side-effects are audited
      if (presetDef.allowWrite && beforeTreeSnap.isGit && beforeTreeSnap.treeHash) {
        const postVerify = captureAndCheckDiff();
        diffResult = postVerify.diff;
        whitelistCheck = postVerify.whitelist;
      }
    }

    const rawStderr = stderrChunks.join('');
    const stderrText = redactText(
      rawStderr.length > MAX_STDERR_CHARS ? rawStderr.slice(-MAX_STDERR_CHARS) : rawStderr,
      1000
    );
    // Re-evaluate timedOut & abortedBySignal AFTER verification finishes
    const cleanExecution =
      !timedOut &&
      !abortedBySignal &&
      !unresolvedError &&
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
      lastError = redactText(
        eventError || stderrText || `exit code ${exitCode} (signal: ${signalCode || 'none'})`,
        400
      );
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
    currentState.runTelemetry = buildRunTelemetryObject();
    currentState.alert = alertState;
    currentState.verification = verification;
    currentState.diffSummary = diffResult ? diffResult.summary : null;
    currentState.whitelistViolation = whitelistCheck.ok ? null : whitelistCheck.violations;
    currentState.lastError = lastError;
    writeJsonAtomic(statePath, currentState);
    finalStateCommitted = true;

    ledgerFinalOk = overallOk;
    ledgerFinalStatus = timedOut
      ? 'timeout'
      : abortedBySignal
        ? 'aborted'
        : onlyMaxTurnsCutoff
          ? 'cutoff'
          : overallOk
            ? 'success'
            : 'failed';

    appendJobEvent(jobDir, {
      type: 'run_end',
      runSeq,
      status: finalStatus,
      ok: overallOk,
      ...(lastError ? { error: redactText(lastError, 120) } : {}),
    });

    const resolvedActualProvider =
      actualProvider || (targetHarness === 'opencode' ? null : targetProvider);
    const formattedActualModel = formatCanonicalLedgerModelId({
      harness: targetHarness,
      provider: resolvedActualProvider,
      model: targetHarness === 'opencode' ? resolvedModel : actualModel || rawModelId,
      fallbackModel: resolvedModel,
    });

    const result = {
      ok: overallOk,
      jobId: resolvedJobId,
      action,
      runSeq,
      status: finalStatus,
      harness: targetHarness,
      preset: presetDef.id,
      model: formattedActualModel,
      actualProvider: resolvedActualProvider,
      actualModel: formattedActualModel,
      actualThinking: actualThinking || resolvedThinking,
      ...(opencodeSessionId ? { opencodeSessionId } : {}),
      ...(zcodeSessionId ? { zcodeSessionId } : {}),
      ...(codexSessionId ? { codexSessionId } : {}),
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
    if (onSigHup) process.off('SIGHUP', onSigHup);

    verifyAbortController.abort();
    // Only sweep child process tree if harness is still tracked as live (verified by startTime)
    if (spawnedChildPid) {
      killProcessTree(spawnedChildPid, 'SIGKILL', { expectedStartTime: spawnedChildStartTime });
      spawnedChildPid = null;
      spawnedChildStartTime = null;
    }

    if (bridge) {
      await bridge.close();
    }

    // Remove ephemeral secret files safely (ancestor-symlink verified, never following leaf symlinks)
    for (const relSecret of EPHEMERAL_SECRET_REL_PATHS) {
      safeUnlinkUnderBase(jobDir, relSecret);
    }

    // Only append usage ledger if the harness child process actually spawned
    if (processSpawned && presetDef && resolvedModel) {
      const ledgerProvider = actualProvider || (targetHarness === 'opencode' ? null : targetProvider);
      const ledgerModel = formatCanonicalLedgerModelId({
        harness: targetHarness,
        provider: ledgerProvider,
        model: targetHarness === 'opencode' ? resolvedModel : actualModel || rawModelId,
        fallbackModel: resolvedModel,
      });
      const finalStatus =
        ledgerFinalStatus ||
        (timedOut ? 'timeout' : abortedBySignal ? 'aborted' : 'failed');
      const finalOk = ledgerFinalStatus ? ledgerFinalOk : false;
      try {
        appendUsageLedger(
          buildUsageLedgerEntry({
            idempotencyKey: `${resolvedJobId}#${runSeq}`,
            jobId: resolvedJobId,
            runSeq,
            action,
            preset: presetDef.id,
            taskKind: presetDef.allowWrite ? 'execute' : 'review',
            rawMode: 'worker',
            sessionMode: 'resumable',
            source: 'cli',
            harness: targetHarness,
            provider: ledgerProvider,
            requestedModel: resolvedModel,
            model: ledgerModel,
            thinking: actualThinking || resolvedThinking,
            status: finalStatus,
            ok: finalOk,
            turns: runTurns,
            freshInputTokens: runFreshInput,
            cacheReadTokens: runCacheRead,
            cacheWriteTokens: runCacheWrite,
            outputTokens: runOutput,
            reasoningTokens: runReasoningTokens,
            costUsd: runCostReported ? Number(runCostUsd.toFixed(6)) : null,
            costReported: runCostReported,
            ...(targetHarness === 'codex' && targetProvider === 'openai' && targetAuthType === 'oauth'
              ? { billingType: 'subscription' }
              : {}),
            isFreeModel,
            usageQuality:
              finalStatus === 'timeout' || finalStatus === 'aborted'
                ? runTurns > 0 || runOutput > 0 || runFreshInput > 0
                  ? 'partial'
                  : 'unknown'
                : 'complete',
            durationMs: Math.max(0, Math.round(performance.now() - runStartPerf)),
          })
        );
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
