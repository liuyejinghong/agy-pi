import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import net from 'node:net';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';

export const THINKING_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

const DEFAULT_BASE_URL = 'http://127.0.0.1:3425/v1';
const DEFAULT_GATEWAY_HOST = '127.0.0.1';
const DEFAULT_GATEWAY_PORT = 3425;

let snapshotCache = null;

export function resolvePiAgentDir() {
  return process.env.AGY_PI_AGENT_DIR || join(homedir(), '.pi', 'agent');
}

export function resolveConfigDir() {
  return process.env.AGY_PI_CONFIG_DIR || join(homedir(), '.config', 'agy-pi');
}

export function resolveProfilesPath() {
  return join(resolveConfigDir(), 'profiles.json');
}

function statSignature(filePath) {
  try {
    const st = statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

function isExecutableFile(filePath) {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolvePiBinary() {
  const envBin = process.env.AGY_PI_BIN;
  if (envBin) {
    return isExecutableFile(envBin) ? envBin : null;
  }

  const localBin = join(homedir(), '.local', 'bin', 'pi');
  if (isExecutableFile(localBin)) {
    return localBin;
  }

  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, 'pi');
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function readPiVersion(piAgentDir) {
  const versionPath = join(piAgentDir, 'install', 'current-version');
  try {
    const raw = readFileSync(versionPath, 'utf8').trim();
    return raw || null;
  } catch {
    return null;
  }
}

function parseGatewayUrl(baseUrl) {
  const target = typeof baseUrl === 'string' && baseUrl.trim() ? baseUrl.trim() : DEFAULT_BASE_URL;
  try {
    const parsed = new URL(target);
    const host = parsed.hostname || DEFAULT_GATEWAY_HOST;
    const port = parsed.port
      ? Number(parsed.port)
      : parsed.protocol === 'https:'
        ? 443
        : 80;
    return {
      baseUrl: target,
      gatewayHost: host,
      gatewayPort: Number.isFinite(port) && port > 0 ? port : DEFAULT_GATEWAY_PORT,
    };
  } catch {
    return {
      baseUrl: DEFAULT_BASE_URL,
      gatewayHost: DEFAULT_GATEWAY_HOST,
      gatewayPort: DEFAULT_GATEWAY_PORT,
    };
  }
}

function deriveSupportedLevels(modelDef) {
  const map = modelDef?.thinkingLevelMap;
  if (map && typeof map === 'object') {
    return THINKING_LEVELS.filter((lv) => Boolean(map[lv]));
  }
  if (modelDef?.reasoning === true) {
    return [...THINKING_LEVELS];
  }
  return [];
}

function normalizeCost(rawCost) {
  if (!rawCost || typeof rawCost !== 'object') return null;
  return {
    input: Number(rawCost.input ?? 0),
    output: Number(rawCost.output ?? 0),
    cacheRead: Number(rawCost.cacheRead ?? 0),
    cacheWrite: Number(rawCost.cacheWrite ?? 0),
  };
}

function isFreeCost(cost) {
  return Boolean(cost && Number(cost.input) === 0 && Number(cost.output) === 0);
}

function normalizeRoles(roles) {
  if (!Array.isArray(roles)) return [];
  const result = [];
  const seen = new Set();
  for (const item of roles) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function computeEffectiveThinking(configured, supportedLevels) {
  if (configured && supportedLevels.includes(configured)) {
    return configured;
  }
  if (supportedLevels.includes('high')) {
    return 'high';
  }
  return supportedLevels.at(-1) || null;
}

function safeReadJson(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readRawProfiles(profilesPath) {
  const parsed = safeReadJson(profilesPath);
  if (!parsed || typeof parsed !== 'object') {
    return { defaultReviewer: null, defaultWorker: null, testModel: null, models: {} };
  }
  const models =
    parsed.models && typeof parsed.models === 'object' && !Array.isArray(parsed.models)
      ? parsed.models
      : {};
  return {
    defaultReviewer: typeof parsed.defaultReviewer === 'string' ? parsed.defaultReviewer : null,
    defaultWorker: typeof parsed.defaultWorker === 'string' ? parsed.defaultWorker : null,
    testModel: typeof parsed.testModel === 'string' ? parsed.testModel : null,
    models: { ...models },
  };
}

export function getCatalogSnapshot({ force = false } = {}) {
  const piAgentDir = resolvePiAgentDir();
  const profilesPath = resolveProfilesPath();
  const modelsPath = join(piAgentDir, 'models.json');
  const versionPath = join(piAgentDir, 'install', 'current-version');

  const modelsSig = statSignature(modelsPath);
  const profilesSig = statSignature(profilesPath);
  const versionSig = statSignature(versionPath);
  const binEnv = process.env.AGY_PI_BIN || '';
  const cacheKey = `${piAgentDir}|${profilesPath}|${binEnv}|${modelsSig}|${profilesSig}|${versionSig}`;

  if (!force && snapshotCache && snapshotCache.cacheKey === cacheKey) {
    return snapshotCache.snapshot;
  }

  const modelsJson = safeReadJson(modelsPath);
  const magpieProvider = modelsJson?.providers?.magpie;
  const { baseUrl, gatewayHost, gatewayPort } = parseGatewayUrl(magpieProvider?.baseUrl);
  const rawModels = Array.isArray(magpieProvider?.models) ? magpieProvider.models : [];

  const profiles = readRawProfiles(profilesPath);

  const models = rawModels
    .filter((m) => m && typeof m.id === 'string' && m.id.trim().length > 0)
    .map((m) => {
      const id = m.id;
      const channel = id.includes('/') ? id.split('/')[0] : 'magpie';
      const supportedLevels = deriveSupportedLevels(m);
      const cost = normalizeCost(m.cost);
      const free = isFreeCost(cost);
      const profileEntry =
        profiles.models[id] && typeof profiles.models[id] === 'object' ? profiles.models[id] : {};
      const enabled = Boolean(profileEntry.enabled);
      const configuredThinking =
        typeof profileEntry.thinking === 'string' ? profileEntry.thinking : null;
      const effectiveThinking = computeEffectiveThinking(configuredThinking, supportedLevels);
      const roles = normalizeRoles(profileEntry.roles);

      return {
        id,
        channel,
        name: typeof m.name === 'string' && m.name.trim() ? m.name : id,
        contextWindow: typeof m.contextWindow === 'number' ? m.contextWindow : null,
        maxTokens: typeof m.maxTokens === 'number' ? m.maxTokens : null,
        cost,
        isFree: free,
        supportedLevels,
        enabled,
        thinking: effectiveThinking,
        effectiveThinking,
        configuredThinking,
        roles,
      };
    });

  const enabledModels = models.filter((m) => m.enabled);
  const enabledById = new Map(enabledModels.map((m) => [m.id, m]));

  const defaultReviewer =
    profiles.defaultReviewer && enabledById.has(profiles.defaultReviewer)
      ? profiles.defaultReviewer
      : enabledModels[0]?.id || null;

  const defaultWorker =
    profiles.defaultWorker && enabledById.has(profiles.defaultWorker)
      ? profiles.defaultWorker
      : defaultReviewer;

  let testModel = null;
  if (profiles.testModel && enabledById.has(profiles.testModel)) {
    testModel = profiles.testModel;
  } else {
    const firstFreeEnabled = enabledModels.find((m) => m.isFree);
    if (firstFreeEnabled) {
      testModel = firstFreeEnabled.id;
    } else if (defaultReviewer) {
      testModel = defaultReviewer;
    } else if (enabledModels[0]) {
      testModel = enabledModels[0].id;
    }
  }

  for (const m of models) {
    m.isDefault = m.id === defaultReviewer;
    m.isDefaultWorker = m.id === defaultWorker;
    m.isTestModel = m.id === testModel;
  }

  const binary = resolvePiBinary();
  const version = readPiVersion(piAgentDir);
  const etag = createHash('sha1').update(`${cacheKey}|${binary || ''}`).digest('hex').slice(0, 16);

  const snapshot = {
    pi: {
      installed: Boolean(binary),
      binary,
      version,
    },
    baseUrl,
    gatewayHost,
    gatewayPort,
    defaultReviewer,
    defaultWorker,
    testModel,
    models,
    updatedAt: new Date().toISOString(),
    etag,
  };

  snapshotCache = { cacheKey, snapshot };
  return snapshot;
}

export function probeGateway({
  host = DEFAULT_GATEWAY_HOST,
  port = DEFAULT_GATEWAY_PORT,
  timeoutMs = 400,
} = {}) {
  return new Promise((resolve) => {
    const start = performance.now();
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const socket = net.createConnection({ host, port });
    socket.setTimeout(timeoutMs);

    socket.once('connect', () => {
      const latencyMs = Math.max(0, Math.round(performance.now() - start));
      socket.destroy();
      finish({ online: true, latencyMs });
    });

    socket.once('timeout', () => {
      const latencyMs = Math.max(0, Math.round(performance.now() - start));
      socket.destroy();
      finish({ online: false, latencyMs, error: 'timeout' });
    });

    socket.once('error', (err) => {
      const latencyMs = Math.max(0, Math.round(performance.now() - start));
      socket.destroy();
      finish({ online: false, latencyMs, error: err?.code || err?.message || 'connect_error' });
    });
  });
}

export async function getFullState({ force = false } = {}) {
  const snapshot = getCatalogSnapshot({ force });
  const gatewayProbe = await probeGateway({
    host: snapshot.gatewayHost,
    port: snapshot.gatewayPort,
  });

  return {
    ready: true,
    pi: snapshot.pi,
    gateway: {
      host: snapshot.gatewayHost,
      port: snapshot.gatewayPort,
      online: gatewayProbe.online,
      latencyMs: gatewayProbe.latencyMs,
      ...(gatewayProbe.error ? { error: gatewayProbe.error } : {}),
    },
    defaultReviewer: snapshot.defaultReviewer,
    defaultWorker: snapshot.defaultWorker,
    testModel: snapshot.testModel,
    models: snapshot.models,
    updatedAt: snapshot.updatedAt,
    etag: snapshot.etag,
  };
}

function writeProfilesAtomic(profilesPath, data) {
  const dir = dirname(profilesPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.profiles.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  const payload = JSON.stringify(data, null, 2) + '\n';
  try {
    writeFileSync(tmpPath, payload, { mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, profilesPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

function withProfilesLock(profilesPath, fn) {
  const dir = dirname(profilesPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = `${profilesPath}.lock`;
  let acquired = false;
  for (let i = 0; i < 20; i += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      closeSync(fd);
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > 5000) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      const arr = new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(arr, 0, 0, 25);
    }
  }
  if (!acquired) {
    throw new Error('Could not acquire profiles.json lock.');
  }
  try {
    return fn();
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

export function applyProfileAction(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Profile action payload must be an object.');
  }

  const { action, modelId } = payload;
  if (typeof action !== 'string' || !action) {
    throw new Error('Missing profile action.');
  }
  if (typeof modelId !== 'string' || !modelId.trim()) {
    throw new Error('Missing modelId.');
  }

  const profilesPath = resolveProfilesPath();
  return withProfilesLock(profilesPath, () => {
    const snapshot = getCatalogSnapshot({ force: true });
    const modelById = new Map(snapshot.models.map((m) => [m.id, m]));
    const catalogModel = modelById.get(modelId);

    const raw = readRawProfiles(profilesPath);
  const next = {
    defaultReviewer: raw.defaultReviewer,
    ...(raw.defaultWorker ? { defaultWorker: raw.defaultWorker } : {}),
    ...(raw.testModel ? { testModel: raw.testModel } : {}),
    models: {},
  };
  for (const [id, entry] of Object.entries(raw.models)) {
    if (entry && typeof entry === 'object') {
      next.models[id] = { ...entry };
    }
  }

  const ensureEntry = () => {
    if (!next.models[modelId]) {
      next.models[modelId] = {
        enabled: false,
        ...(catalogModel?.effectiveThinking ? { thinking: catalogModel.effectiveThinking } : {}),
        roles: [],
      };
    }
    return next.models[modelId];
  };

  switch (action) {
    case 'setDefault': {
      if (!catalogModel) {
        throw new Error(`Unknown model: ${modelId}`);
      }
      const entry = ensureEntry();
      entry.enabled = true;
      next.defaultReviewer = modelId;
      break;
    }

    case 'setDefaultWorker': {
      if (!catalogModel) {
        throw new Error(`Unknown model: ${modelId}`);
      }
      const entry = ensureEntry();
      entry.enabled = true;
      next.defaultWorker = modelId;
      break;
    }

    case 'setThinking': {
      if (!catalogModel) {
        throw new Error(`Unknown model: ${modelId}`);
      }
      const { thinking } = payload;
      if (typeof thinking !== 'string' || !catalogModel.supportedLevels.includes(thinking)) {
        const supported = catalogModel.supportedLevels.join(', ') || 'none';
        throw new Error(
          `Unsupported thinking level "${thinking}" for model "${modelId}". Supported: ${supported}`
        );
      }
      const entry = ensureEntry();
      entry.thinking = thinking;
      break;
    }

    case 'setEnabled': {
      const enabled = Boolean(payload.enabled);
      if (enabled && !catalogModel) {
        throw new Error(`Unknown model: ${modelId}`);
      }
      if (!enabled && !catalogModel && !next.models[modelId]) {
        throw new Error(`Unknown model: ${modelId}`);
      }
      const entry = ensureEntry();
      entry.enabled = enabled;

      if (!enabled && next.defaultReviewer === modelId) {
        const nextEnabled = snapshot.models.find(
          (m) => m.id !== modelId && Boolean(next.models[m.id]?.enabled)
        );
        next.defaultReviewer = nextEnabled ? nextEnabled.id : null;
      } else if (enabled && !next.defaultReviewer) {
        next.defaultReviewer = modelId;
      }

      if (!enabled && next.defaultWorker === modelId) {
        const nextEnabled = snapshot.models.find(
          (m) => m.id !== modelId && Boolean(next.models[m.id]?.enabled)
        );
        next.defaultWorker = nextEnabled ? nextEnabled.id : null;
      } else if (enabled && !next.defaultWorker) {
        next.defaultWorker = modelId;
      }
      break;
    }

    case 'setRoles': {
      if (!catalogModel) {
        throw new Error(`Unknown model: ${modelId}`);
      }
      if (!Array.isArray(payload.roles)) {
        throw new Error('roles must be an array of strings.');
      }
      const entry = ensureEntry();
      entry.roles = normalizeRoles(payload.roles);
      break;
    }

    default:
      throw new Error(`Unknown profile action: ${action}`);
  }

  writeProfilesAtomic(profilesPath, next);
  snapshotCache = null;
  return getCatalogSnapshot({ force: true });
  });
}
