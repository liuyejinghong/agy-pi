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
} from './opencode.mjs';

export const THINKING_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const EXTENDED_THINKING_LEVELS = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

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
  if (Object.prototype.hasOwnProperty.call(process.env, 'AGY_PI_BIN')) {
    const envBin = String(process.env.AGY_PI_BIN || '').trim();
    if (!envBin || ['none', 'off', '0', 'false'].includes(envBin.toLowerCase())) {
      return null;
    }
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

export function readPiAuthTypes(piAgentDir = resolvePiAgentDir()) {
  const authPath = join(piAgentDir, 'auth.json');
  const raw = safeReadJson(authPath);
  const map = new Map();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return map;
  }
  for (const [provider, entry] of Object.entries(raw)) {
    if (!entry || typeof entry !== 'object') continue;
    const isOAuth =
      entry.type === 'oauth' ||
      typeof entry.refresh === 'string' ||
      typeof entry.refresh_token === 'string' ||
      typeof entry.refreshToken === 'string';
    if (isOAuth) {
      map.set(provider, 'oauth');
    } else if (entry.type === 'api_key' || typeof entry.key === 'string' || typeof entry.apiKey === 'string') {
      map.set(provider, 'api_key');
    } else {
      map.set(provider, 'stored');
    }
  }
  return map;
}

function isPiChatModel(m) {
  if (!m || typeof m !== 'object') return false;
  if (typeof m.id !== 'string' || !m.id.trim()) return false;
  if (m.api === 'typesafe-system-one') return false;
  if (typeof m.type === 'string' && m.type !== 'chat') return false;
  return true;
}

function readBundledPiProviderModels(piAgentDir, version, providerId) {
  if (!version || !providerId) return [];
  const dataPath = join(
    piAgentDir,
    'install',
    'releases',
    version,
    'node_modules',
    '@earendil-works',
    'pi-ai',
    'dist',
    'providers',
    'data',
    `${providerId}.json`
  );
  if (!existsSync(dataPath)) return [];
  const data = safeReadJson(dataPath);
  if (!data || typeof data !== 'object') return [];
  const models = [];
  for (const [api, bucket] of Object.entries(data)) {
    if (api === 'typesafe-system-one' || !bucket || typeof bucket !== 'object') continue;
    for (const [key, def] of Object.entries(bucket)) {
      if (!def || typeof def !== 'object') continue;
      if (key.startsWith('classifier:') || key.startsWith('image:')) continue;
      const rawId = key.startsWith('chat:') ? key.slice('chat:'.length) : def.id || key;
      if (!rawId) continue;
      models.push({ ...def, id: rawId, api });
    }
  }
  return models;
}

function collectPiCatalogModels({ piAgentDir, version, modelsJson, modelsStoreJson, authTypes }) {
  const rawEntries = [];
  const seenIds = new Set();

  const pushEntry = ({ provider, modelDef, providerBaseUrl }) => {
    if (!isPiChatModel(modelDef)) return;
    const rawModelId = modelDef.id.trim();
    const id = provider === 'magpie' ? rawModelId : `${provider}/${rawModelId}`;
    if (seenIds.has(id)) return;
    seenIds.add(id);

    const channel =
      provider === 'magpie'
        ? rawModelId.includes('/')
          ? rawModelId.split('/')[0]
          : 'magpie'
        : provider;
    const effectiveBaseUrl =
      (typeof modelDef.baseUrl === 'string' && modelDef.baseUrl.trim()) ||
      (typeof providerBaseUrl === 'string' && providerBaseUrl.trim()) ||
      null;
    const isLocal = provider === 'magpie' ? isLoopbackUrl(effectiveBaseUrl || DEFAULT_BASE_URL) : isLoopbackUrl(effectiveBaseUrl);
    const authType = authTypes.get(provider) || (provider === 'magpie' ? 'api_key' : 'none');

    rawEntries.push({
      id,
      rawModelId,
      harness: 'pi',
      provider,
      channel,
      name: typeof modelDef.name === 'string' && modelDef.name.trim() ? modelDef.name : rawModelId,
      contextWindow: typeof modelDef.contextWindow === 'number' ? modelDef.contextWindow : null,
      maxTokens: typeof modelDef.maxTokens === 'number' ? modelDef.maxTokens : null,
      cost: normalizeCost(modelDef.cost),
      isFree: isFreeCost(normalizeCost(modelDef.cost)),
      supportedLevels: deriveSupportedLevels(modelDef),
      baseUrl: effectiveBaseUrl,
      isLocal,
      authType,
    });
  };

  // 1. models.json providers (magpie first for backward-compatible ordering)
  const providersMap =
    modelsJson?.providers && typeof modelsJson.providers === 'object' ? modelsJson.providers : {};
  const providerOrder = Object.keys(providersMap).sort((a, b) => {
    if (a === 'magpie') return -1;
    if (b === 'magpie') return 1;
    return a.localeCompare(b);
  });

  for (const providerKey of providerOrder) {
    const prov = providersMap[providerKey];
    if (!prov || typeof prov !== 'object') continue;
    if (Array.isArray(prov.models)) {
      for (const m of prov.models) {
        pushEntry({ provider: providerKey, modelDef: m, providerBaseUrl: prov.baseUrl });
      }
    }
  }

  // 2. models-store.json providers (dynamically synced native Pi catalogs for authenticated providers)
  const storeObj =
    modelsStoreJson && typeof modelsStoreJson === 'object' && !Array.isArray(modelsStoreJson)
      ? modelsStoreJson
      : {};
  const coveredStoreProviders = new Set();
  for (const providerKey of Object.keys(storeObj).sort()) {
    const hasAuth = authTypes.has(providerKey);
    const inModelsJson = Object.prototype.hasOwnProperty.call(providersMap, providerKey);
    if (!hasAuth && !inModelsJson) continue;
    const bucket = storeObj[providerKey];
    const list = Array.isArray(bucket?.models) ? bucket.models : [];
    if (list.length > 0) {
      coveredStoreProviders.add(providerKey);
    }
    const provBaseUrl = providersMap[providerKey]?.baseUrl || null;
    for (const m of list) {
      pushEntry({ provider: providerKey, modelDef: m, providerBaseUrl: provBaseUrl });
    }
  }

  // 3. Fallback to bundled Pi provider data for authenticated providers not yet in models-store.json
  for (const providerKey of Array.from(authTypes.keys()).sort()) {
    if (providerKey === 'magpie' || coveredStoreProviders.has(providerKey)) continue;
    const existingForProvider = rawEntries.some((e) => e.provider === providerKey);
    if (existingForProvider) continue;
    const bundled = readBundledPiProviderModels(piAgentDir, version, providerKey);
    const provBaseUrl = providersMap[providerKey]?.baseUrl || null;
    for (const m of bundled) {
      pushEntry({ provider: providerKey, modelDef: m, providerBaseUrl: provBaseUrl });
    }
  }

  return rawEntries;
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
  const binEnv = process.env.AGY_PI_BIN || '';
  const ocSig = getOpenCodeCatalogSignature();
  const cacheKey = `${piAgentDir}|${profilesPath}|${binEnv}|${modelsSig}|${modelsStoreSig}|${authSig}|${profilesSig}|${versionSig}|${ocSig}`;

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
  const combinedRaw = [...piRawModels, ...ocCatalog.models];

  const profiles = readRawProfiles(profilesPath);

  const models = combinedRaw.map((m) => {
    const profileEntry =
      profiles.models[m.id] && typeof profiles.models[m.id] === 'object'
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
    .update(`${cacheKey}|${binary || ''}|${ocCatalog.binary || ''}|${models.length}`)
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
  const normalizedHarness =
    typeof harness === 'string' && harness.trim() ? harness.trim().toLowerCase() : null;
  if (normalizedHarness && !['pi', 'opencode'].includes(normalizedHarness)) {
    throw new Error(`Invalid harness "${harness}". Expected "pi" or "opencode".`);
  }

  const byId = new Map(snapshot.models.map((m) => [m.id, m]));
  const requested = typeof modelId === 'string' && modelId.trim() ? modelId.trim() : null;

  if (requested) {
    // 1. Direct canonical match
    const exact = byId.get(requested);
    if (exact) {
      if (normalizedHarness && exact.harness !== normalizedHarness) {
        // Check if caller passed --harness opencode --model <provider>/<id> which also exists in pi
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

    // 2. Explicit oc: prefix or --harness opencode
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

    // 3. Unambiguous shorthand fallback to OpenCode when --harness is omitted
    if (!normalizedHarness) {
      const ocShorthand = byId.get(`${OPENCODE_ID_PREFIX}${requested}`);
      if (ocShorthand) {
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
    const harnessInstalled = m.harness === 'opencode' ? snapshot.opencode.installed : snapshot.pi.installed;
    const ready = harnessInstalled && (!m.isLocal || gatewayProbe.online);
    return { ...m, ready };
  });

  return {
    ready: true,
    pi: snapshot.pi,
    opencode: snapshot.opencode,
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
    let resolvedId = modelId.trim();
    let catalogModel = modelById.get(resolvedId);
    if (!catalogModel && !isOpenCodeModelId(resolvedId)) {
      const ocCandidate = modelById.get(`${OPENCODE_ID_PREFIX}${resolvedId}`);
      if (ocCandidate) {
        resolvedId = ocCandidate.id;
        catalogModel = ocCandidate;
      }
    }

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
      if (!next.models[resolvedId]) {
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
        if (!enabled && !catalogModel && !next.models[resolvedId]) {
          throw new Error(`Unknown model: ${modelId}`);
        }
        const entry = ensureEntry();
        entry.enabled = enabled;

        if (!enabled && next.defaultReviewer === resolvedId) {
          const nextEnabled = snapshot.models.find(
            (m) => m.id !== resolvedId && Boolean(next.models[m.id]?.enabled)
          );
          next.defaultReviewer = nextEnabled ? nextEnabled.id : null;
        } else if (enabled && !next.defaultReviewer) {
          next.defaultReviewer = resolvedId;
        }

        if (!enabled && next.defaultWorker === resolvedId) {
          const nextEnabled = snapshot.models.find(
            (m) => m.id !== resolvedId && Boolean(next.models[m.id]?.enabled)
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
    return getCatalogSnapshot({ force: true });
  });
}
