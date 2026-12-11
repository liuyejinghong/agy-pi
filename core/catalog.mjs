import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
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

import {
  getOpenCodeCatalogSignature,
  isLoopbackUrl,
  isOpenCodeModelId,
  loadOpenCodeCatalog,
  OPENCODE_ID_PREFIX,
  parseOpenCodeModelId,
} from './harnesses/opencode.mjs';
import {
  collectPiCatalogModels,
  readPiAuthTypes,
  readPiVersion,
  resolvePiAgentDir,
  resolvePiBinary,
} from './harnesses/pi.mjs';
import {
  getZCodeCatalogSignature,
  isZCodeModelId,
  loadZCodeCatalog,
  parseZCodeModelId,
  ZCODE_ID_PREFIX,
} from './harnesses/zcode.mjs';
import { normalizeHarnessName } from './harnesses/index.mjs';

export { readPiAuthTypes, resolvePiAgentDir };

export const THINKING_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const EXTENDED_THINKING_LEVELS = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

const DEFAULT_BASE_URL = 'http://127.0.0.1:3425/v1';
const DEFAULT_GATEWAY_HOST = '127.0.0.1';
const DEFAULT_GATEWAY_PORT = 3425;

let snapshotCache = null;

export function resolveConfigDir() {
  if (process.env.AGY_RELAY_CONFIG_DIR) return process.env.AGY_RELAY_CONFIG_DIR;
  if (process.env.AGY_PI_CONFIG_DIR) return process.env.AGY_PI_CONFIG_DIR;
  const relayDir = join(homedir(), '.config', 'agy-relay');
  const legacyDir = join(homedir(), '.config', 'agy-pi');
  // Single physical data root: stay on legacy ~/.config/agy-pi if it already exists
  // and ~/.config/agy-relay does not, avoiding split-brain locks until explicit `migrate-data`.
  if (existsSync(relayDir)) return relayDir;
  if (existsSync(legacyDir)) return legacyDir;
  return relayDir;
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
    return EXTENDED_THINKING_LEVELS.filter((lv) => Boolean(map[lv]));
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
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { defaultReviewer: null, defaultWorker: null, testModel: null, models: Object.create(null) };
  }
  const rawModels =
    parsed.models && typeof parsed.models === 'object' && !Array.isArray(parsed.models)
      ? parsed.models
      : {};
  const models = Object.create(null);
  for (const [k, v] of Object.entries(rawModels)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      models[k] = { ...v };
    }
  }
  return {
    defaultReviewer: typeof parsed.defaultReviewer === 'string' ? parsed.defaultReviewer : null,
    defaultWorker: typeof parsed.defaultWorker === 'string' ? parsed.defaultWorker : null,
    testModel: typeof parsed.testModel === 'string' ? parsed.testModel : null,
    models,
  };
}

function readRawProfilesStrict(profilesPath) {
  let text;
  try {
    text = readFileSync(profilesPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {
        extra: {},
        defaultReviewer: null,
        defaultWorker: null,
        testModel: null,
        models: Object.create(null),
      };
    }
    throw new Error(`Failed to read profiles.json (${err?.code || 'READ_ERROR'}): refusing to overwrite.`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('profiles.json contains invalid JSON; refusing to overwrite existing configuration.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('profiles.json top-level value must be a JSON object; refusing to overwrite.');
  }
  const { defaultReviewer, defaultWorker, testModel, models: rawModels, ...extra } = parsed;
  const models = Object.create(null);
  if (rawModels && typeof rawModels === 'object' && !Array.isArray(rawModels)) {
    for (const [k, v] of Object.entries(rawModels)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        models[k] = { ...v };
      }
    }
  }
  return {
    extra,
    defaultReviewer: typeof defaultReviewer === 'string' ? defaultReviewer : null,
    defaultWorker: typeof defaultWorker === 'string' ? defaultWorker : null,
    testModel: typeof testModel === 'string' ? testModel : null,
    models,
  };
}

export function getCatalogSnapshot({ force = false, refreshOpenCode = false } = {}) {
  const piAgentDir = resolvePiAgentDir();
  const configDir = resolveConfigDir();
  const profilesPath = resolveProfilesPath();
  const modelsPath = join(piAgentDir, 'models.json');
  const modelsStorePath = join(piAgentDir, 'models-store.json');
  const authPath = join(piAgentDir, 'auth.json');
  const versionPath = join(piAgentDir, 'install', 'current-version');

  const modelsSig = statSignature(modelsPath);
  const modelsStoreSig = statSignature(modelsStorePath);
  const authSig = statSignature(authPath);
  const profilesSig = statSignature(profilesPath);
  const versionSig = statSignature(versionPath);
  const binEnv = process.env.AGY_RELAY_PI_BIN || process.env.AGY_PI_BIN || '';
  const ocSig = getOpenCodeCatalogSignature();
  const zcSig = getZCodeCatalogSignature();
  const cacheKey = `${piAgentDir}|${profilesPath}|${binEnv}|${modelsSig}|${modelsStoreSig}|${authSig}|${profilesSig}|${versionSig}|${ocSig}|${zcSig}`;

  if (!force && !refreshOpenCode && snapshotCache && snapshotCache.cacheKey === cacheKey) {
    return snapshotCache.snapshot;
  }

  const binary = resolvePiBinary();
  const version = readPiVersion(piAgentDir);

  const modelsJson = safeReadJson(modelsPath);
  const modelsStoreJson = safeReadJson(modelsStorePath);
  const authTypes = readPiAuthTypes(piAgentDir);
  const magpieProvider = modelsJson?.providers?.magpie;
  const { baseUrl, gatewayHost, gatewayPort } = parseGatewayUrl(magpieProvider?.baseUrl);

  const piRawModels = collectPiCatalogModels({
    piAgentDir,
    version,
    modelsJson,
    modelsStoreJson,
    authTypes,
  });

  const ocCatalog = loadOpenCodeCatalog({ configDir, force: refreshOpenCode });
  const zcCatalog = loadZCodeCatalog();
  const combinedRaw = [...piRawModels, ...ocCatalog.models, ...zcCatalog.models];

  const profiles = readRawProfiles(profilesPath);

  const models = combinedRaw.map((m) => {
    const profileEntry =
      Object.hasOwn(profiles.models, m.id) &&
      profiles.models[m.id] &&
      typeof profiles.models[m.id] === 'object'
        ? profiles.models[m.id]
        : {};
    const enabled = Boolean(profileEntry.enabled);
    const configuredThinking =
      typeof profileEntry.thinking === 'string' ? profileEntry.thinking : null;
    const effectiveThinking = computeEffectiveThinking(configuredThinking, m.supportedLevels);
    const roles = normalizeRoles(profileEntry.roles);

    return {
      ...m,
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

  const etag = createHash('sha1')
    .update(`${cacheKey}|${binary || ''}|${ocCatalog.binary || ''}|${zcCatalog.binary || ''}|${models.length}`)
    .digest('hex')
    .slice(0, 16);

  const snapshot = {
    pi: {
      installed: Boolean(binary),
      binary,
      version,
    },
    opencode: {
      installed: Boolean(ocCatalog.installed),
      binary: ocCatalog.binary,
      version: ocCatalog.version,
    },
    zcode: {
      installed: Boolean(zcCatalog.installed),
      mode: zcCatalog.mode || null,
      binary: zcCatalog.binary || null,
      entryScript: zcCatalog.entryScript || null,
      appDir: zcCatalog.appDir || null,
      appVersion: zcCatalog.appVersion || null,
      version: zcCatalog.version || null,
      bundledBuiltinPath: zcCatalog.bundledBuiltinPath || null,
      keyringUrl: zcCatalog.keyringUrl || null,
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

export function resolveModelSelection(
  snapshot,
  { modelId = null, harness = null, mode = 'review', piAgentDir = resolvePiAgentDir() } = {}
) {
  const normalizedHarness = normalizeHarnessName(harness);

  const byId = new Map(snapshot.models.map((m) => [m.id, m]));
  const requested = typeof modelId === 'string' && modelId.trim() ? modelId.trim() : null;

  if (requested) {
    // 1. Direct canonical match
    const exact = byId.get(requested);
    if (exact) {
      if (normalizedHarness && exact.harness !== normalizedHarness) {
        if (normalizedHarness === 'opencode' && !isOpenCodeModelId(requested)) {
          const ocMatch = byId.get(`${OPENCODE_ID_PREFIX}${requested}`);
          if (ocMatch) {
            return {
              id: ocMatch.id,
              harness: 'opencode',
              provider: ocMatch.provider,
              rawModelId: ocMatch.rawModelId,
              isLocal: Boolean(ocMatch.isLocal),
              authType: ocMatch.authType || 'stored',
              catalogModel: ocMatch,
            };
          }
        }
        if (normalizedHarness === 'zcode' && !isZCodeModelId(requested)) {
          const zcMatch = byId.get(`${ZCODE_ID_PREFIX}${requested}`);
          if (zcMatch) {
            return {
              id: zcMatch.id,
              harness: 'zcode',
              provider: zcMatch.provider,
              rawModelId: zcMatch.rawModelId,
              isLocal: Boolean(zcMatch.isLocal),
              authType: zcMatch.authType || 'api_key',
              catalogModel: zcMatch,
            };
          }
        }
        throw new Error(
          `Model "${requested}" belongs to harness "${exact.harness}", not "${normalizedHarness}".`
        );
      }
      return {
        id: exact.id,
        harness: exact.harness,
        provider: exact.provider,
        rawModelId: exact.rawModelId,
        isLocal: Boolean(exact.isLocal),
        authType: exact.authType || 'api_key',
        catalogModel: exact,
      };
    }

    // 2a. Explicit zc: prefix or --harness zcode
    if (isZCodeModelId(requested)) {
      if (normalizedHarness && normalizedHarness !== 'zcode') {
        throw new Error(
          `Model "${requested}" belongs to harness "zcode", not "${normalizedHarness}".`
        );
      }
    }
    if (isZCodeModelId(requested) || normalizedHarness === 'zcode') {
      const parsed = parseZCodeModelId(requested);
      if (!parsed) {
        throw new Error(
          `Invalid ZCode model "${requested}". Expected format "zc:<provider>/<model>" or "--harness zcode --model <provider>/<model>".`
        );
      }
      const zcMatch = byId.get(parsed.canonicalId) || null;
      return {
        id: zcMatch ? zcMatch.id : parsed.canonicalId,
        harness: 'zcode',
        provider: zcMatch ? zcMatch.provider : parsed.provider,
        rawModelId: zcMatch ? zcMatch.rawModelId : parsed.rawModelId,
        isLocal: zcMatch ? Boolean(zcMatch.isLocal) : parsed.provider === 'magpie',
        authType:
          zcMatch?.authType || (parsed.provider.startsWith('account:') ? 'oauth' : 'api_key'),
        catalogModel: zcMatch,
      };
    }

    // 2b. Explicit oc: prefix or --harness opencode
    if (isOpenCodeModelId(requested)) {
      if (normalizedHarness && normalizedHarness !== 'opencode') {
        throw new Error(
          `Model "${requested}" belongs to harness "opencode", not "${normalizedHarness}".`
        );
      }
    }
    if (isOpenCodeModelId(requested) || normalizedHarness === 'opencode') {
      const parsed = parseOpenCodeModelId(requested);
      if (!parsed) {
        throw new Error(
          `Invalid OpenCode model "${requested}". Expected format "oc:<provider>/<model>" or "--harness opencode --model <provider>/<model>".`
        );
      }
      const ocMatch = byId.get(parsed.canonicalId) || null;
      return {
        id: ocMatch ? ocMatch.id : parsed.canonicalId,
        harness: 'opencode',
        provider: ocMatch ? ocMatch.provider : parsed.provider,
        rawModelId: ocMatch ? ocMatch.rawModelId : parsed.rawModelId,
        isLocal: ocMatch ? Boolean(ocMatch.isLocal) : parsed.provider === 'magpie',
        authType: ocMatch?.authType || (parsed.provider === 'opencode' ? 'public' : 'stored'),
        catalogModel: ocMatch,
      };
    }

    // 3. Unambiguous shorthand fallback to OpenCode or ZCode when --harness is omitted
    if (!normalizedHarness) {
      const ocShorthand = byId.get(`${OPENCODE_ID_PREFIX}${requested}`);
      const zcShorthand = byId.get(`${ZCODE_ID_PREFIX}${requested}`);
      if (ocShorthand && !zcShorthand) {
        return {
          id: ocShorthand.id,
          harness: 'opencode',
          provider: ocShorthand.provider,
          rawModelId: ocShorthand.rawModelId,
          isLocal: Boolean(ocShorthand.isLocal),
          authType: ocShorthand.authType || 'stored',
          catalogModel: ocShorthand,
        };
      }
      if (zcShorthand && !ocShorthand) {
        return {
          id: zcShorthand.id,
          harness: 'zcode',
          provider: zcShorthand.provider,
          rawModelId: zcShorthand.rawModelId,
          isLocal: Boolean(zcShorthand.isLocal),
          authType: zcShorthand.authType || 'api_key',
          catalogModel: zcShorthand,
        };
      }
    }

    // 4. Uncatalogued Pi model: check if prefix matches a known non-magpie Pi provider
    const knownPiProviders = new Set(
      snapshot.models.filter((m) => m.harness === 'pi').map((m) => m.provider)
    );
    const authTypes = readPiAuthTypes(piAgentDir);
    for (const p of authTypes.keys()) knownPiProviders.add(p);

    const slashIdx = requested.indexOf('/');
    if (slashIdx > 0) {
      const maybeProvider = requested.slice(0, slashIdx);
      const restModel = requested.slice(slashIdx + 1);
      if (maybeProvider !== 'magpie' && knownPiProviders.has(maybeProvider) && restModel) {
        return {
          id: requested,
          harness: 'pi',
          provider: maybeProvider,
          rawModelId: restModel,
          isLocal: false,
          authType: authTypes.get(maybeProvider) || 'api_key',
          catalogModel: null,
        };
      }
    }

    // Default fallback for uncatalogued Pi models: Magpie provider (100% backward compatible)
    return {
      id: requested,
      harness: 'pi',
      provider: 'magpie',
      rawModelId: requested,
      isLocal: isLoopbackUrl(snapshot.baseUrl || DEFAULT_BASE_URL),
      authType: authTypes.get('magpie') || 'api_key',
      catalogModel: null,
    };
  }

  // No explicit --model: pick default constrained by --harness (if provided)
  const pool = normalizedHarness
    ? snapshot.models.filter((m) => m.harness === normalizedHarness)
    : snapshot.models;
  const enabledPool = pool.filter((m) => m.enabled);

  const pickById = (id) => {
    if (!id) return null;
    const m = byId.get(id);
    if (!m || !m.enabled) return null;
    if (normalizedHarness && m.harness !== normalizedHarness) return null;
    return m;
  };

  let chosen = null;
  if (mode === 'ping') {
    chosen =
      pickById(snapshot.testModel) ||
      enabledPool.find((m) => m.isFree) ||
      pickById(snapshot.defaultReviewer) ||
      enabledPool[0] ||
      null;
  } else if (mode === 'worker') {
    chosen =
      pickById(snapshot.defaultWorker) ||
      pickById(snapshot.defaultReviewer) ||
      enabledPool[0] ||
      null;
  } else {
    chosen = pickById(snapshot.defaultReviewer) || enabledPool[0] || null;
  }

  if (!chosen) {
    const scope = normalizedHarness ? ` for harness "${normalizedHarness}"` : '';
    throw new Error(
      `No enabled model available${scope} for mode "${mode}". Enable a model or pass --model.`
    );
  }

  return {
    id: chosen.id,
    harness: chosen.harness,
    provider: chosen.provider,
    rawModelId: chosen.rawModelId,
    isLocal: Boolean(chosen.isLocal),
    authType: chosen.authType || 'api_key',
    catalogModel: chosen,
  };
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

export async function getFullState({ force = false, refreshOpenCode = false } = {}) {
  const snapshot = getCatalogSnapshot({ force, refreshOpenCode });
  const gatewayProbe = await probeGateway({
    host: snapshot.gatewayHost,
    port: snapshot.gatewayPort,
  });

  const models = snapshot.models.map((m) => {
    const harnessInstalled =
      m.harness === 'opencode'
        ? snapshot.opencode.installed
        : m.harness === 'zcode'
          ? snapshot.zcode.installed
          : snapshot.pi.installed;
    const usesMagpieGateway =
      m.isLocal &&
      (m.provider === 'magpie' ||
        (typeof m.baseUrl === 'string' &&
          parseGatewayUrl(m.baseUrl).gatewayHost === snapshot.gatewayHost &&
          parseGatewayUrl(m.baseUrl).gatewayPort === snapshot.gatewayPort));
    const authReady = m.authReady !== false;
    const ready = harnessInstalled && authReady && (!usesMagpieGateway || gatewayProbe.online);
    return { ...m, authReady, ready };
  });

  return {
    ready: true,
    pi: snapshot.pi,
    opencode: snapshot.opencode,
    zcode: {
      installed: snapshot.zcode.installed,
      mode: snapshot.zcode.mode,
      binary: snapshot.zcode.binary,
      appVersion: snapshot.zcode.appVersion,
      version: snapshot.zcode.version,
    },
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
    models,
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
  const ownerToken = `${process.pid}:${randomBytes(8).toString('hex')}`;
  let acquired = false;
  for (let i = 0; i < 40; i += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeFileSync(fd, ownerToken, 'utf8');
      } finally {
        closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > 15000) {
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
      const currentOwner = readFileSync(lockPath, 'utf8').trim();
      if (currentOwner === ownerToken) {
        unlinkSync(lockPath);
      }
    } catch {
      // ignore if already removed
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

  // Perform catalog discovery OUTSIDE profiles.json.lock so slow subprocesses never expire the lock
  const snapshot = getCatalogSnapshot({ force: true });
  const modelById = new Map(snapshot.models.map((m) => [m.id, m]));
  let resolvedId = modelId.trim();
  let catalogModel = modelById.get(resolvedId);
  if (!catalogModel && !isOpenCodeModelId(resolvedId) && !isZCodeModelId(resolvedId)) {
    const ocCandidate = modelById.get(`${OPENCODE_ID_PREFIX}${resolvedId}`);
    const zcCandidate = modelById.get(`${ZCODE_ID_PREFIX}${resolvedId}`);
    if (ocCandidate && !zcCandidate) {
      resolvedId = ocCandidate.id;
      catalogModel = ocCandidate;
    } else if (zcCandidate && !ocCandidate) {
      resolvedId = zcCandidate.id;
      catalogModel = zcCandidate;
    }
  }

  const profilesPath = resolveProfilesPath();
  withProfilesLock(profilesPath, () => {
    const raw = readRawProfilesStrict(profilesPath);
    const modelsMap = Object.create(null);
    for (const [id, entry] of Object.entries(raw.models)) {
      if (entry && typeof entry === 'object') {
        modelsMap[id] = { ...entry };
      }
    }
    const next = {
      ...raw.extra,
      defaultReviewer: raw.defaultReviewer,
      ...(raw.defaultWorker ? { defaultWorker: raw.defaultWorker } : {}),
      ...(raw.testModel ? { testModel: raw.testModel } : {}),
      models: modelsMap,
    };

    const ensureEntry = () => {
      if (!Object.hasOwn(next.models, resolvedId)) {
        next.models[resolvedId] = {
          enabled: false,
          ...(catalogModel?.effectiveThinking ? { thinking: catalogModel.effectiveThinking } : {}),
          roles: [],
        };
      }
      return next.models[resolvedId];
    };

    switch (action) {
      case 'setDefault': {
        if (!catalogModel) {
          throw new Error(`Unknown model: ${modelId}`);
        }
        const entry = ensureEntry();
        entry.enabled = true;
        next.defaultReviewer = resolvedId;
        break;
      }

      case 'setDefaultWorker': {
        if (!catalogModel) {
          throw new Error(`Unknown model: ${modelId}`);
        }
        const entry = ensureEntry();
        entry.enabled = true;
        next.defaultWorker = resolvedId;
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
            `Unsupported thinking level "${thinking}" for model "${resolvedId}". Supported: ${supported}`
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
        if (!enabled && !catalogModel && !Object.hasOwn(next.models, resolvedId)) {
          throw new Error(`Unknown model: ${modelId}`);
        }
        const entry = ensureEntry();
        entry.enabled = enabled;

        if (!enabled && next.defaultReviewer === resolvedId) {
          const nextEnabled = snapshot.models.find(
            (m) => m.id !== resolvedId && Object.hasOwn(next.models, m.id) && Boolean(next.models[m.id]?.enabled)
          );
          next.defaultReviewer = nextEnabled ? nextEnabled.id : null;
        } else if (enabled && !next.defaultReviewer) {
          next.defaultReviewer = resolvedId;
        }

        if (!enabled && next.defaultWorker === resolvedId) {
          const nextEnabled = snapshot.models.find(
            (m) => m.id !== resolvedId && Object.hasOwn(next.models, m.id) && Boolean(next.models[m.id]?.enabled)
          );
          next.defaultWorker = nextEnabled ? nextEnabled.id : null;
        } else if (enabled && !next.defaultWorker) {
          next.defaultWorker = resolvedId;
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
  });

  return getCatalogSnapshot({ force: true });
}
