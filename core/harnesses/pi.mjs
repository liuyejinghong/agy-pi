import {
  accessSync,
  chmodSync,
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

import { computeCompactionSettings } from '../presets.mjs';
import { isLoopbackUrl } from './index.mjs';

export const PI_THINKING_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
export const PI_EXTENDED_THINKING_LEVELS = Object.freeze([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

const DEFAULT_BASE_URL = 'http://127.0.0.1:3425/v1';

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

function safeReadJson(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function resolvePiAgentDir() {
  return (
    process.env.AGY_RELAY_PI_AGENT_DIR ||
    process.env.AGY_PI_AGENT_DIR ||
    join(homedir(), '.pi', 'agent')
  );
}

export function resolvePiBinary() {
  const envKey = Object.prototype.hasOwnProperty.call(process.env, 'AGY_RELAY_PI_BIN')
    ? 'AGY_RELAY_PI_BIN'
    : Object.prototype.hasOwnProperty.call(process.env, 'AGY_PI_BIN')
      ? 'AGY_PI_BIN'
      : null;

  if (envKey) {
    const envBin = String(process.env[envKey] || '').trim();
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

export function readPiVersion(piAgentDir = resolvePiAgentDir()) {
  const versionPath = join(piAgentDir, 'install', 'current-version');
  try {
    const raw = readFileSync(versionPath, 'utf8').trim();
    return raw || null;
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
    } else if (
      entry.type === 'api_key' ||
      typeof entry.key === 'string' ||
      typeof entry.apiKey === 'string'
    ) {
      map.set(provider, 'api_key');
    } else {
      map.set(provider, 'stored');
    }
  }
  return map;
}

function deriveSupportedLevels(modelDef) {
  const map = modelDef?.thinkingLevelMap;
  if (map && typeof map === 'object') {
    return PI_EXTENDED_THINKING_LEVELS.filter((lv) => Boolean(map[lv]));
  }
  if (modelDef?.reasoning === true) {
    return [...PI_THINKING_LEVELS];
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

export function collectPiCatalogModels({
  piAgentDir,
  version,
  modelsJson,
  modelsStoreJson,
  authTypes,
}) {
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
    const isLocal =
      provider === 'magpie'
        ? isLoopbackUrl(effectiveBaseUrl || DEFAULT_BASE_URL)
        : isLoopbackUrl(effectiveBaseUrl);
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
      identityPresent: authType !== 'none',
      authReady: true,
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

export function buildPiThinkingBudgets(resolvedThinking, catalogModel) {
  if (resolvedThinking !== 'xhigh' && resolvedThinking !== 'max') {
    return null;
  }
  const targetBudget = resolvedThinking === 'max' ? 65536 : 32768;
  const maxOut = catalogModel?.maxTokens;
  const safeBudget =
    typeof maxOut === 'number' && maxOut > 4096
      ? Math.max(16384, Math.min(targetBudget, maxOut - 4096))
      : targetBudget;
  return { high: safeBudget };
}

export function copyPiModelsAndRewriteBaseUrl({
  sourceAgentDir,
  agentDir,
  targetProvider,
  baseUrl = null,
}) {
  const modelsSrc = join(sourceAgentDir, 'models.json');
  const modelsDst = join(agentDir, 'models.json');
  if (existsSync(modelsSrc)) {
    cpSync(modelsSrc, modelsDst, { dereference: true });
    chmodSync(modelsDst, 0o600);
  }

  const modelsStoreSrc = join(sourceAgentDir, 'models-store.json');
  const modelsStoreDst = join(agentDir, 'models-store.json');
  if (existsSync(modelsStoreSrc)) {
    cpSync(modelsStoreSrc, modelsStoreDst, { dereference: true });
    chmodSync(modelsStoreDst, 0o600);
  }

  if (typeof baseUrl === 'string' && baseUrl.trim()) {
    if (!existsSync(modelsDst)) {
      throw new Error(`Cannot rewrite baseUrl: models.json not found in ${sourceAgentDir}`);
    }
    const modelsJson = JSON.parse(readFileSync(modelsDst, 'utf8'));
    if (!modelsJson.providers || typeof modelsJson.providers !== 'object') {
      modelsJson.providers = {};
    }
    const rewrittenBaseUrl = baseUrl.trim();
    if (targetProvider === 'magpie') {
      if (!modelsJson.providers.magpie || typeof modelsJson.providers.magpie !== 'object') {
        throw new Error('Cannot rewrite baseUrl: providers.magpie not found in models.json');
      }
      modelsJson.providers.magpie.baseUrl = rewrittenBaseUrl;
      if (Array.isArray(modelsJson.providers.magpie.models)) {
        for (const model of modelsJson.providers.magpie.models) {
          if (model && typeof model === 'object' && Object.hasOwn(model, 'baseUrl')) {
            model.baseUrl = rewrittenBaseUrl;
          }
        }
      }
    } else {
      if (
        !modelsJson.providers[targetProvider] ||
        typeof modelsJson.providers[targetProvider] !== 'object'
      ) {
        modelsJson.providers[targetProvider] = {};
      }
      modelsJson.providers[targetProvider].baseUrl = rewrittenBaseUrl;
      if (Array.isArray(modelsJson.providers[targetProvider].models)) {
        for (const model of modelsJson.providers[targetProvider].models) {
          if (model && typeof model === 'object' && Object.hasOwn(model, 'baseUrl')) {
            model.baseUrl = rewrittenBaseUrl;
          }
        }
      }
    }
    writeFileSync(modelsDst, JSON.stringify(modelsJson, null, 2) + '\n', { mode: 0o600 });
    chmodSync(modelsDst, 0o600);
  }
}

export function writePiSettings({
  agentDir,
  targetProvider,
  rawModelId,
  resolvedThinking,
  catalogModel,
  allowImages = false,
  defaultTools = [],
}) {
  const thinkingBudgets = buildPiThinkingBudgets(resolvedThinking, catalogModel);
  const settings = {
    enableInstallTelemetry: false,
    defaultProvider: targetProvider,
    defaultModel: rawModelId,
    ...(resolvedThinking ? { defaultThinkingLevel: resolvedThinking } : {}),
    ...(thinkingBudgets ? { thinkingBudgets } : {}),
    defaultProjectTrust: 'never',
    quietStartup: true,
    images: { blockImages: !allowImages },
    defaultTools,
    compaction: computeCompactionSettings(catalogModel),
  };
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify(settings, null, 2) + '\n', {
    mode: 0o600,
  });
}

export function writePiSubagentsConfig(agentDir) {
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

export function ensurePythonShim(runDir, pathEnv, resolveExecutableOnPath) {
  const python3Path = resolveExecutableOnPath('python3', pathEnv || process.env.PATH || '');
  if (!python3Path) return pathEnv;
  const binDir = join(runDir, 'bin');
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const pyLink = join(binDir, 'python');
  try {
    if (existsSync(pyLink)) {
      // safe overwrite via symlink replacement handled by caller or fresh dir
    } else {
      symlinkSync(python3Path, pyLink);
    }
  } catch {
    // ignore if symlink already exists
  }
  return pathEnv ? `${binDir}${delimiter}${pathEnv}` : binDir;
}
