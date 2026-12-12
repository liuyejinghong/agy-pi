import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, extname, join, resolve } from 'node:path';

import { isLoopbackUrl } from './index.mjs';

export const CODEX_ID_PREFIX = 'cx:';

const CANONICAL_REASONING_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tiff', '.heic']);

const OPENAI_CHATGPT_BASE_URL = 'https://chatgpt.com/backend-api/codex';
const OPENAI_API_BASE_URL = 'https://api.openai.com/v1';

const versionMemo = new Map();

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

function statSignature(filePath) {
  try {
    const st = statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

function safeReadJson(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function safeRealpath(targetPath) {
  const abs = resolve(targetPath);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

export function resolveCodexHomeDir() {
  return (
    process.env.AGY_RELAY_CODEX_HOME ||
    process.env.AGY_CODEX_HOME ||
    process.env.CODEX_HOME ||
    join(homedir(), '.codex')
  );
}

export function resolveCodexBinary() {
  const envKey = Object.prototype.hasOwnProperty.call(process.env, 'AGY_RELAY_CODEX_BIN')
    ? 'AGY_RELAY_CODEX_BIN'
    : Object.prototype.hasOwnProperty.call(process.env, 'AGY_CODEX_BIN')
      ? 'AGY_CODEX_BIN'
      : null;

  if (envKey) {
    const envBin = String(process.env[envKey] || '').trim();
    if (!envBin || ['none', 'off', '0', 'false'].includes(envBin.toLowerCase())) {
      return null;
    }
    return isExecutableFile(envBin) ? envBin : null;
  }

  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, 'codex');
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  for (const candidate of [
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
    join(homedir(), '.local', 'bin', 'codex'),
  ]) {
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function readCodexVersion(binary) {
  if (!binary) return null;
  const sig = `${binary}|${statSignature(binary)}`;
  if (versionMemo.has(sig)) {
    return versionMemo.get(sig);
  }
  try {
    const res = spawnSync(binary, ['--version'], {
      cwd: tmpdir(),
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin',
        HOME: tmpdir(),
        CODEX_HOME: tmpdir(),
        TMPDIR: tmpdir(),
      },
      encoding: 'utf8',
      timeout: 5000,
    });
    if (res.status !== 0) {
      versionMemo.set(sig, null);
      return null;
    }
    const raw = (res.stdout || res.stderr || '').trim();
    const match = raw.match(/v?(\d+\.\d+\.\d+[^\s]*)/);
    const version = match ? match[1] : raw || null;
    versionMemo.set(sig, version);
    return version;
  } catch {
    versionMemo.set(sig, null);
    return null;
  }
}

export function isCodexModelId(modelId) {
  return typeof modelId === 'string' && modelId.startsWith(CODEX_ID_PREFIX);
}

export function parseCodexModelId(modelId) {
  if (typeof modelId !== 'string') return null;
  const stripped = modelId.startsWith(CODEX_ID_PREFIX)
    ? modelId.slice(CODEX_ID_PREFIX.length)
    : modelId;
  const slashIdx = stripped.indexOf('/');
  if (slashIdx <= 0 || slashIdx >= stripped.length - 1) {
    return null;
  }
  const provider = stripped.slice(0, slashIdx).trim();
  const rawModelId = stripped.slice(slashIdx + 1).trim();
  if (!provider || !rawModelId) return null;
  return {
    provider,
    rawModelId,
    canonicalId: `${CODEX_ID_PREFIX}${provider}/${rawModelId}`,
  };
}

// ---------- Lightweight TOML Helpers (zero external dependencies) ----------

function stripTomlComment(line) {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitTopLevelCommas(str) {
  const parts = [];
  let cur = '';
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (inDouble) {
      cur += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      cur += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      cur += ch;
    } else if (ch === "'") {
      inSingle = true;
      cur += ch;
    } else if (ch === '[' || ch === '{') {
      depth += 1;
      cur += ch;
    } else if (ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === ',' && depth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function parseTomlValue(rawVal) {
  const s = String(rawVal || '').trim();
  if (!s) return '';
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1);
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevelCommas(inner).map((item) => parseTomlValue(item));
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim();
    const obj = {};
    if (!inner) return obj;
    for (const pair of splitTopLevelCommas(inner)) {
      const eqIdx = pair.indexOf('=');
      if (eqIdx <= 0) continue;
      const rawKey = pair.slice(0, eqIdx).trim();
      const key =
        (rawKey.startsWith('"') && rawKey.endsWith('"')) ||
        (rawKey.startsWith("'") && rawKey.endsWith("'"))
          ? rawKey.slice(1, -1)
          : rawKey;
      obj[key] = parseTomlValue(pair.slice(eqIdx + 1));
    }
    return obj;
  }
  return s;
}

function unquoteTomlKey(rawKey) {
  const k = String(rawKey || '').trim();
  if ((k.startsWith('"') && k.endsWith('"')) || (k.startsWith("'") && k.endsWith("'"))) {
    return k.slice(1, -1);
  }
  return k;
}

/**
 * Parses top-level keys and `[model_providers.<id>]` / `[model_providers.<id>.auth]`
 * sections from Codex `config.toml`. Never logs or mutates secret values.
 */
export function parseCodexConfigToml(tomlText) {
  const topLevel = {};
  const modelProviders = {};
  let section = null;

  for (const rawLine of String(tomlText || '').split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;

    if (line.startsWith('[[') && line.endsWith(']]')) {
      section = { kind: 'other' };
      continue;
    }

    if (line.startsWith('[') && line.endsWith(']')) {
      const header = line.slice(1, -1).trim();
      const mpMatch = header.match(/^model_providers\.([^.\s]+|"[^"]+"|'[^']+')(\.(.+))?$/);
      if (mpMatch) {
        const provId = unquoteTomlKey(mpMatch[1]);
        const sub = mpMatch[3] ? mpMatch[3].trim() : null;
        if (!modelProviders[provId]) modelProviders[provId] = {};
        section = { kind: 'model_provider', provId, sub };
      } else {
        section = { kind: 'other' };
      }
      continue;
    }

    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = unquoteTomlKey(line.slice(0, eqIdx));
    const val = parseTomlValue(line.slice(eqIdx + 1));

    if (!section) {
      topLevel[key] = val;
    } else if (section.kind === 'model_provider') {
      const target = modelProviders[section.provId];
      if (!section.sub) {
        target[key] = val;
      } else if (section.sub === 'auth') {
        if (!target.auth || typeof target.auth !== 'object') target.auth = {};
        target.auth[key] = val;
      } else if (section.sub === 'http_headers') {
        if (!target.http_headers || typeof target.http_headers !== 'object') {
          target.http_headers = {};
        }
        target.http_headers[key] = String(val);
      }
    }
  }

  return { topLevel, modelProviders };
}

function tomlString(val) {
  return JSON.stringify(String(val ?? ''));
}

function tomlKey(key) {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function serializeTomlInlineTable(obj) {
  const entries = Object.entries(obj || {}).filter(([, v]) => v !== undefined && v !== null);
  return `{ ${entries.map(([k, v]) => `${tomlKey(k)} = ${tomlString(v)}`).join(', ')} }`;
}

function serializeTomlArray(arr) {
  return `[${(Array.isArray(arr) ? arr : []).map((v) => tomlString(v)).join(', ')}]`;
}

// ---------- Catalog Discovery ----------

function normalizeReasoningLevels(rawLevels) {
  if (!Array.isArray(rawLevels) || rawLevels.length === 0) return [];
  const rawIds = [];
  const seen = new Set();
  for (const item of rawLevels) {
    const raw =
      typeof item === 'string'
        ? item
        : item && typeof item === 'object' && typeof item.effort === 'string'
          ? item.effort
          : '';
    const lv = raw.trim().toLowerCase();
    if (!lv || lv === 'none' || lv === 'off' || lv === 'disabled' || seen.has(lv)) continue;
    seen.add(lv);
    rawIds.push(lv);
  }
  const ordered = [];
  for (const lv of CANONICAL_REASONING_ORDER) {
    if (seen.has(lv)) ordered.push(lv);
  }
  for (const lv of rawIds) {
    if (!ordered.includes(lv)) ordered.push(lv);
  }
  return ordered;
}

function readCodexAuthInfo(codexHome) {
  const authPath = join(codexHome, 'auth.json');
  const raw = safeReadJson(authPath);
  const envKey = typeof process.env.OPENAI_API_KEY === 'string' && process.env.OPENAI_API_KEY.trim();

  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const mode = typeof raw.auth_mode === 'string' ? raw.auth_mode.trim().toLowerCase() : '';
    const hasTokens = Boolean(raw.tokens && typeof raw.tokens === 'object' && Object.keys(raw.tokens).length > 0);
    const hasFileApiKey = typeof raw.OPENAI_API_KEY === 'string' && raw.OPENAI_API_KEY.trim().length > 0;
    if (mode === 'chatgpt' && hasTokens) {
      return {
        authType: 'oauth',
        identityPresent: true,
        authReady: true,
        hasAuthFile: true,
        authMode: 'chatgpt',
      };
    }
    if (hasFileApiKey) {
      return {
        authType: 'api_key',
        identityPresent: true,
        authReady: true,
        hasAuthFile: true,
        authMode: mode || 'api_key',
      };
    }
    if (hasTokens) {
      return {
        authType: 'oauth',
        identityPresent: true,
        authReady: true,
        hasAuthFile: true,
        authMode: mode || 'oauth',
      };
    }
  }

  if (envKey) {
    return {
      authType: 'api_key',
      identityPresent: true,
      authReady: true,
      hasAuthFile: false,
      authMode: 'env_api_key',
    };
  }

  return {
    authType: 'none',
    identityPresent: false,
    authReady: false,
    hasAuthFile: existsSync(authPath),
    authMode: null,
  };
}

function readCodexModelList(catalogPath) {
  if (!catalogPath || !existsSync(catalogPath)) return [];
  const data = safeReadJson(catalogPath);
  if (!data || !Array.isArray(data.models)) return [];
  const out = [];
  for (const m of data.models) {
    if (!m || typeof m !== 'object') continue;
    const slug = typeof m.slug === 'string' ? m.slug.trim() : '';
    if (!slug) continue;
    if (m.visibility === 'hide') continue;
    const physicalCtx =
      typeof m.context_window === 'number' && m.context_window > 0 ? m.context_window : null;
    const compactLimit =
      typeof m.auto_compact_token_limit === 'number' && m.auto_compact_token_limit > 0
        ? m.auto_compact_token_limit
        : null;
    const effectiveCtx =
      compactLimit && (!physicalCtx || compactLimit < physicalCtx) ? compactLimit : physicalCtx;
    out.push({
      slug,
      name: typeof m.display_name === 'string' && m.display_name.trim() ? m.display_name.trim() : slug,
      contextWindow: effectiveCtx,
      maxTokens: typeof m.max_output_tokens === 'number' ? m.max_output_tokens : null,
      supportedLevels: normalizeReasoningLevels(m.supported_reasoning_levels),
    });
  }
  return out;
}

function discoverCustomProfileCatalogs(codexHome) {
  const byProvider = new Map();
  let entries = [];
  try {
    entries = readdirSync(codexHome);
  } catch {
    return byProvider;
  }
  for (const fname of entries) {
    if (!fname.endsWith('.config.toml')) continue;
    try {
      const text = readFileSync(join(codexHome, fname), 'utf8');
      const { topLevel } = parseCodexConfigToml(text);
      const prov = typeof topLevel.model_provider === 'string' ? topLevel.model_provider.trim() : '';
      if (!prov || prov === 'openai') continue;
      if (!byProvider.has(prov)) {
        byProvider.set(prov, { catalogPaths: new Set(), models: new Set() });
      }
      const bucket = byProvider.get(prov);
      if (typeof topLevel.model_catalog_json === 'string' && topLevel.model_catalog_json.trim()) {
        bucket.catalogPaths.add(topLevel.model_catalog_json.trim());
      }
      if (typeof topLevel.model === 'string' && topLevel.model.trim()) {
        bucket.models.add(topLevel.model.trim());
      }
    } catch {
      // ignore unreadable profile toml
    }
  }
  return byProvider;
}

export function getCodexCatalogSignature() {
  const binary = resolveCodexBinary();
  if (!binary) return 'codex:missing';
  const codexHome = resolveCodexHomeDir();
  const cfgPath = join(codexHome, 'config.toml');
  let extraCatalogPath = '';
  if (existsSync(cfgPath)) {
    try {
      const parsed = parseCodexConfigToml(readFileSync(cfgPath, 'utf8'));
      if (typeof parsed.topLevel.model_catalog_json === 'string') {
        extraCatalogPath = parsed.topLevel.model_catalog_json.trim();
      }
    } catch {
      // ignore
    }
  }
  return createHash('sha1')
    .update(
      [
        binary,
        statSignature(binary),
        statSignature(cfgPath),
        statSignature(join(codexHome, 'auth.json')),
        statSignature(join(codexHome, 'models_cache.json')),
        statSignature(join(codexHome, 'magpie-desktop-models.json')),
        extraCatalogPath ? statSignature(extraCatalogPath) : 'none',
        process.env.OPENAI_API_KEY ? '1' : '0',
      ].join('|')
    )
    .digest('hex')
    .slice(0, 16);
}

export function loadCodexCatalog() {
  const binary = resolveCodexBinary();
  if (!binary) {
    return {
      installed: false,
      binary: null,
      version: null,
      homeDir: null,
      models: [],
      signature: 'codex:missing',
    };
  }

  const codexHome = resolveCodexHomeDir();
  const version = readCodexVersion(binary);
  const cfgPath = join(codexHome, 'config.toml');
  const parsedCfg = existsSync(cfgPath)
    ? parseCodexConfigToml(readFileSync(cfgPath, 'utf8'))
    : { topLevel: {}, modelProviders: {} };
  const authInfo = readCodexAuthInfo(codexHome);

  const models = [];
  const seenIds = new Set();

  const pushModel = ({
    provider,
    slug,
    name,
    contextWindow = null,
    maxTokens = null,
    supportedLevels = [],
    baseUrl = null,
    authType = 'api_key',
    identityPresent = true,
    authReady = true,
    authHint = null,
    catalogPath = null,
  }) => {
    const cleanProv = String(provider || '').trim();
    const cleanSlug = String(slug || '').trim();
    if (!cleanProv || !cleanSlug) return;
    const id = `${CODEX_ID_PREFIX}${cleanProv}/${cleanSlug}`;
    if (seenIds.has(id)) return;
    seenIds.add(id);

    const channel =
      cleanProv === 'magpie'
        ? cleanSlug.includes('/')
          ? cleanSlug.split('/')[0]
          : 'magpie'
        : cleanProv;
    const isLocal = isLoopbackUrl(baseUrl);

    models.push({
      id,
      rawModelId: cleanSlug,
      harness: 'codex',
      provider: cleanProv,
      channel,
      name: typeof name === 'string' && name.trim() ? name.trim() : cleanSlug,
      contextWindow,
      maxTokens,
      cost: null,
      isFree: false,
      supportedLevels: Array.isArray(supportedLevels) ? supportedLevels : [],
      baseUrl: typeof baseUrl === 'string' && baseUrl.trim() ? baseUrl.trim() : null,
      isLocal,
      authType,
      identityPresent,
      authReady,
      ...(authHint ? { authHint } : {}),
      ...(catalogPath ? { codexCatalogPath: catalogPath } : {}),
    });
  };

  // 1. Official OpenAI provider (ChatGPT OAuth subscription or OPENAI_API_KEY)
  const openaiCachePath = join(codexHome, 'models_cache.json');
  const openaiModels = readCodexModelList(openaiCachePath);
  const openaiBaseUrl =
    authInfo.authType === 'oauth' ? OPENAI_CHATGPT_BASE_URL : OPENAI_API_BASE_URL;
  for (const m of openaiModels) {
    pushModel({
      provider: 'openai',
      slug: m.slug,
      name: m.name,
      contextWindow: m.contextWindow,
      maxTokens: m.maxTokens,
      supportedLevels: m.supportedLevels,
      baseUrl: openaiBaseUrl,
      authType: authInfo.authType,
      identityPresent: authInfo.identityPresent,
      authReady: authInfo.authReady,
      authHint: authInfo.authReady ? null : 'Run `codex login` or set OPENAI_API_KEY',
      catalogPath: null,
    });
  }

  // 2. Magpie local gateway provider (if configured in config.toml or magpie-desktop-models.json exists)
  const magpieDef = parsedCfg.modelProviders.magpie || null;
  const topCatalogPath =
    typeof parsedCfg.topLevel.model_catalog_json === 'string' &&
    parsedCfg.topLevel.model_catalog_json.trim()
      ? parsedCfg.topLevel.model_catalog_json.trim()
      : null;
  const defaultMagpieCatalogPath = join(codexHome, 'magpie-desktop-models.json');
  const magpieCatalogPath =
    topCatalogPath && topCatalogPath.toLowerCase().includes('magpie') && existsSync(topCatalogPath)
      ? topCatalogPath
      : existsSync(defaultMagpieCatalogPath)
        ? defaultMagpieCatalogPath
        : null;

  if (magpieDef || magpieCatalogPath) {
    const magpieBaseUrl =
      (typeof magpieDef?.base_url === 'string' && magpieDef.base_url.trim()) ||
      'http://127.0.0.1:3425/v1';
    const magpieModels = magpieCatalogPath ? readCodexModelList(magpieCatalogPath) : [];
    const hasMagpieAuth = Boolean(
      magpieDef?.experimental_bearer_token ||
        (magpieDef?.env_key && process.env[magpieDef.env_key]) ||
        magpieDef?.auth?.command ||
        authInfo.authReady
    );
    for (const m of magpieModels) {
      pushModel({
        provider: 'magpie',
        slug: m.slug,
        name: m.name,
        contextWindow: m.contextWindow,
        maxTokens: m.maxTokens,
        supportedLevels: m.supportedLevels,
        baseUrl: magpieBaseUrl,
        authType: 'api_key',
        identityPresent: hasMagpieAuth,
        authReady: hasMagpieAuth,
        catalogPath: magpieCatalogPath,
      });
    }
  }

  // 3. Other configured `[model_providers.<id>]` with profile/catalog declarations
  const customProfileCatalogs = discoverCustomProfileCatalogs(codexHome);
  for (const [provId, provDef] of Object.entries(parsedCfg.modelProviders)) {
    if (provId === 'openai' || provId === 'magpie') continue;
    const baseUrl = typeof provDef?.base_url === 'string' ? provDef.base_url.trim() : null;
    const hasAuth = Boolean(
      provDef?.experimental_bearer_token ||
        (provDef?.env_key && process.env[provDef.env_key]) ||
        provDef?.auth?.command ||
        provDef?.requires_openai_auth === false
    );
    const profBucket = customProfileCatalogs.get(provId);
    if (!profBucket) continue;

    const seenForProv = new Set();
    for (const catPath of profBucket.catalogPaths) {
      const catModels = readCodexModelList(catPath);
      for (const m of catModels) {
        seenForProv.add(m.slug);
        pushModel({
          provider: provId,
          slug: m.slug,
          name: m.name,
          contextWindow: m.contextWindow,
          maxTokens: m.maxTokens,
          supportedLevels: m.supportedLevels,
          baseUrl,
          authType: provDef?.auth?.command ? 'stored' : 'api_key',
          identityPresent: hasAuth,
          authReady: hasAuth,
          catalogPath: catPath,
        });
      }
    }
    for (const slug of profBucket.models) {
      if (seenForProv.has(slug)) continue;
      pushModel({
        provider: provId,
        slug,
        name: slug,
        baseUrl,
        authType: provDef?.auth?.command ? 'stored' : 'api_key',
        identityPresent: hasAuth,
        authReady: hasAuth,
      });
    }
  }

  return {
    installed: true,
    binary,
    version,
    homeDir: codexHome,
    models,
    signature: getCodexCatalogSignature(),
  };
}

// ---------- Runtime Isolation & Invocation Projection ----------

function resolveCodexInstallReadSubpaths(binary) {
  const subpaths = [];
  if (!binary) return subpaths;
  try {
    const realBin = safeRealpath(binary);
    const binDir = dirname(realBin);
    const pkgDir = dirname(binDir);
    subpaths.push(pkgDir);
    // @openai/codex npm wrapper delegates to sibling platform package @openai/codex-darwin-*
    const scopeDir = dirname(pkgDir);
    if (scopeDir && /@openai$/i.test(scopeDir)) {
      subpaths.push(scopeDir);
    }
  } catch {
    // ignore
  }
  return Array.from(new Set(subpaths));
}

function buildIsolatedCodexConfigToml({
  targetProvider,
  rawModelId,
  thinking = null,
  allowWrite = false,
  sandbox = 'seatbelt',
  subagents = 'off',
  bridge = null,
  allowWeb = false,
  webMode = 'off',
  allowContextFiles = false,
  systemPrompt = '',
  catalogPath = null,
  hostProviderDef = null,
  baseUrl = null,
  useOpenAiProvider = false,
}) {
  const lines = [
    'suppress_unstable_features_warning = true',
    'approval_policy = "never"',
    `model = ${tomlString(rawModelId)}`,
  ];

  if (sandbox !== 'seatbelt') {
    lines.push(`sandbox_mode = ${tomlString(allowWrite ? 'workspace-write' : 'read-only')}`);
  } else {
    lines.push('sandbox_mode = "danger-full-access"');
  }

  if (thinking) {
    lines.push(`model_reasoning_effort = ${tomlString(thinking)}`);
  }

  if (useOpenAiProvider) {
    if (typeof baseUrl === 'string' && baseUrl.trim()) {
      lines.push(`openai_base_url = ${tomlString(baseUrl.trim())}`);
    }
  } else {
    lines.push(`model_provider = ${tomlString(targetProvider)}`);
  }

  if (catalogPath && existsSync(catalogPath)) {
    lines.push(`model_catalog_json = ${tomlString(safeRealpath(catalogPath))}`);
  }

  lines.push(`project_doc_max_bytes = ${allowContextFiles ? 32768 : 0}`);
  const enableWebSearch = Boolean(allowWeb && webMode !== 'off');
  lines.push(`web_search = ${tomlString(enableWebSearch ? 'live' : 'disabled')}`);

  if (typeof systemPrompt === 'string' && systemPrompt.trim()) {
    lines.push(`developer_instructions = ${tomlString(systemPrompt.trim())}`);
  }

  lines.push('');

  // Pruned custom provider definition (single provider only — prevents silent fallback)
  if (!useOpenAiProvider) {
    const def = hostProviderDef && typeof hostProviderDef === 'object' ? hostProviderDef : {};
    const effectiveBaseUrl =
      (typeof baseUrl === 'string' && baseUrl.trim()) ||
      (typeof def.base_url === 'string' && def.base_url.trim()) ||
      (targetProvider === 'magpie' ? 'http://127.0.0.1:3425/v1' : null);

    lines.push(`[model_providers.${tomlKey(targetProvider)}]`);
    lines.push(`name = ${tomlString(def.name || targetProvider)}`);
    if (effectiveBaseUrl) {
      lines.push(`base_url = ${tomlString(effectiveBaseUrl)}`);
    }
    lines.push(`wire_api = ${tomlString(def.wire_api || 'responses')}`);
    if (typeof def.env_key === 'string' && def.env_key.trim()) {
      lines.push(`env_key = ${tomlString(def.env_key.trim())}`);
    }
    if (typeof def.experimental_bearer_token === 'string' && def.experimental_bearer_token) {
      lines.push(`experimental_bearer_token = ${tomlString(def.experimental_bearer_token)}`);
    }
    if (def.http_headers && typeof def.http_headers === 'object' && Object.keys(def.http_headers).length > 0) {
      lines.push(`http_headers = ${serializeTomlInlineTable(def.http_headers)}`);
    }
    // Keep non-OpenAI providers isolated from ChatGPT OAuth / workspace routing discovery
    const hasCustomAuth = Boolean(
      def.experimental_bearer_token || def.env_key || def.auth?.command
    );
    const requiresOpenAiAuth =
      typeof def.requires_openai_auth === 'boolean' && !hasCustomAuth
        ? def.requires_openai_auth
        : false;
    lines.push(`requires_openai_auth = ${requiresOpenAiAuth ? 'true' : 'false'}`);

    if (def.auth && typeof def.auth === 'object' && typeof def.auth.command === 'string') {
      lines.push('');
      lines.push(`[model_providers.${tomlKey(targetProvider)}.auth]`);
      lines.push(`command = ${tomlString(def.auth.command)}`);
      if (Array.isArray(def.auth.args)) {
        lines.push(`args = ${serializeTomlArray(def.auth.args)}`);
      }
      if (typeof def.auth.timeout_ms === 'number' && Number.isFinite(def.auth.timeout_ms)) {
        lines.push(`timeout_ms = ${Math.round(def.auth.timeout_ms)}`);
      }
    }
    lines.push('');
  }

  // Strictly isolated feature flags: zero host plugins, hooks, memories, or apps
  lines.push('[features]');
  lines.push('memories = false');
  lines.push('plugins = false');
  lines.push('hooks = false');
  lines.push('plugin_hooks = false');
  lines.push('js_repl = false');
  lines.push('apps = false');
  lines.push('');

  lines.push('[agents]');
  lines.push(`enabled = ${subagents === 'self' ? 'true' : 'false'}`);
  lines.push('');

  lines.push('[memories]');
  lines.push('use_memories = false');
  lines.push('');

  if (sandbox !== 'seatbelt' && allowWrite) {
    lines.push('[sandbox_workspace_write]');
    lines.push(`network_access = ${enableWebSearch ? 'true' : 'false'}`);
    lines.push('');
  }

  // Inject ONLY Agy Relay localhost MCP bridge servers (never host MCP servers)
  if (bridge && bridge.mcpConfig?.mcpServers) {
    for (const [name, def] of Object.entries(bridge.mcpConfig.mcpServers)) {
      if (!def || typeof def.url !== 'string') continue;
      lines.push(`[mcp_servers.${tomlKey(name)}]`);
      lines.push(`url = ${tomlString(def.url)}`);
      if (def.headers && typeof def.headers === 'object' && Object.keys(def.headers).length > 0) {
        lines.push(`http_headers = ${serializeTomlInlineTable(def.headers)}`);
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}

function buildEffectiveDeveloperInstructions({
  systemPrompt = '',
  noTools = false,
  allowWrite = false,
  resolvedSkillPaths = [],
}) {
  const parts = [];
  if (typeof systemPrompt === 'string' && systemPrompt.trim()) {
    parts.push(systemPrompt.trim());
  }
  if (noTools) {
    parts.push('Do not invoke any shell commands, file tools, or MCP tools. Reply directly in plain text.');
  } else if (!allowWrite) {
    parts.push('Strict read-only mode: inspect files only and never modify, create, or delete files.');
  }
  if (Array.isArray(resolvedSkillPaths) && resolvedSkillPaths.length > 0) {
    const skillInstructions = [];
    for (const skillPath of resolvedSkillPaths) {
      if (typeof skillPath !== 'string' || !skillPath.trim() || !existsSync(skillPath)) continue;
      try {
        const content = readFileSync(skillPath, 'utf8').trim();
        if (content) {
          skillInstructions.push(`<!-- Skill: ${skillPath} -->\n${content}`);
        }
      } catch {
        // ignore unreadable skill
      }
    }
    if (skillInstructions.length > 0) {
      parts.push(skillInstructions.join('\n\n'));
    }
  }
  return parts.join('\n\n');
}

export function prepareCodexRuntime({
  binary,
  runtimeDir,
  execCwd,
  targetProvider,
  rawModelId,
  authType = 'api_key',
  thinking = null,
  mode = 'review', // 'ping' | 'review' | 'exec' | 'bench' | 'worker'
  allowWrite = false,
  noTools = false,
  subagents = 'off',
  bridge = null,
  allowWeb = false,
  webMode = 'off',
  allowContextFiles = false,
  sandbox = 'seatbelt',
  resolvedSkillPaths = [],
  systemPrompt = '',
  catalogModel = null,
  baseUrl = null,
  baseEnv = {},
  shouldStripProxy = false,
  sessionId = null,
  atFiles = [],
  prompt,
}) {
  const hostCodexHome = resolveCodexHomeDir();
  const codexHome = join(runtimeDir, 'codex-home');
  const tmpDir = join(runtimeDir, 'tmp');
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });

  const hostCfgPath = join(hostCodexHome, 'config.toml');
  const parsedHostCfg = existsSync(hostCfgPath)
    ? parseCodexConfigToml(readFileSync(hostCfgPath, 'utf8'))
    : { topLevel: {}, modelProviders: {} };

  const useOpenAiProvider = targetProvider === 'openai';
  const hostProviderDef = !useOpenAiProvider
    ? parsedHostCfg.modelProviders[targetProvider] || null
    : null;

  const allowReadFiles = [];
  const allowReadSubpaths = resolveCodexInstallReadSubpaths(binary);

  // Copy host auth.json only when targeting openai or a provider that relies on OpenAI auth
  const hostAuthPath = join(hostCodexHome, 'auth.json');
  const runtimeAuthPath = join(codexHome, 'auth.json');
  const needsAuthJson =
    useOpenAiProvider ||
    Boolean(
      hostProviderDef &&
        !hostProviderDef.experimental_bearer_token &&
        !hostProviderDef.env_key &&
        !hostProviderDef.auth?.command
    );
  if (needsAuthJson && existsSync(hostAuthPath)) {
    copyFileSync(hostAuthPath, runtimeAuthPath);
    chmodSync(runtimeAuthPath, 0o600);
  }

  let catalogPath = catalogModel?.codexCatalogPath || null;
  if (!catalogPath && targetProvider === 'magpie') {
    const candidate = join(hostCodexHome, 'magpie-desktop-models.json');
    if (existsSync(candidate)) catalogPath = candidate;
  }
  if (catalogPath && existsSync(catalogPath)) {
    allowReadFiles.push(safeRealpath(catalogPath));
  }

  const effectiveDeveloperInstructions = buildEffectiveDeveloperInstructions({
    systemPrompt,
    noTools,
    allowWrite,
    resolvedSkillPaths,
  });

  const configToml = buildIsolatedCodexConfigToml({
    targetProvider,
    rawModelId,
    thinking,
    allowWrite,
    sandbox,
    subagents,
    bridge,
    allowWeb,
    webMode,
    allowContextFiles,
    systemPrompt: effectiveDeveloperInstructions,
    catalogPath,
    hostProviderDef,
    baseUrl,
    useOpenAiProvider,
  });
  const runtimeConfigPath = join(codexHome, 'config.toml');
  writeFileSync(runtimeConfigPath, configToml, { mode: 0o600 });
  chmodSync(runtimeConfigPath, 0o600);

  // Build scrubbed isolated env
  const env = { ...baseEnv };
  delete env.PI_CODING_AGENT_DIR;
  delete env.PWD;
  for (const k of Object.keys(env)) {
    if (k.startsWith('OPENCODE_') || k.startsWith('ZCODE_')) {
      delete env[k];
    }
  }

  const realCodexHome = safeRealpath(codexHome);
  const realTmpDir = safeRealpath(tmpDir);
  env.HOME = realCodexHome;
  env.CODEX_HOME = realCodexHome;
  env.TMPDIR = realTmpDir;

  // Forward OPENAI_API_KEY or provider env_key if present on host
  if (useOpenAiProvider && authType === 'api_key' && process.env.OPENAI_API_KEY) {
    env.OPENAI_API_KEY = process.env.OPENAI_API_KEY;
  }
  if (hostProviderDef?.env_key && process.env[hostProviderDef.env_key]) {
    env[hostProviderDef.env_key] = process.env[hostProviderDef.env_key];
  }

  // If custom provider auth invokes macOS Keychain (`/usr/bin/security`), symlink read-only Keychains
  if (
    process.platform === 'darwin' &&
    typeof hostProviderDef?.auth?.command === 'string' &&
    hostProviderDef.auth.command.includes('security')
  ) {
    const hostKeychainsDir = join(homedir(), 'Library', 'Keychains');
    if (existsSync(hostKeychainsDir)) {
      const realKeychainsDir = safeRealpath(hostKeychainsDir);
      const cxLibDir = join(codexHome, 'Library');
      mkdirSync(cxLibDir, { recursive: true, mode: 0o700 });
      const kcLink = join(cxLibDir, 'Keychains');
      try {
        lstatSync(kcLink);
        unlinkSync(kcLink);
      } catch {
        // ignore
      }
      symlinkSync(realKeychainsDir, kcLink);
      allowReadSubpaths.push(realKeychainsDir);
    }
  }

  if (shouldStripProxy) {
    delete env.HTTP_PROXY;
    delete env.HTTPS_PROXY;
    delete env.ALL_PROXY;
    delete env.http_proxy;
    delete env.https_proxy;
    delete env.all_proxy;
    env.NO_PROXY = '127.0.0.1,localhost';
    env.no_proxy = '127.0.0.1,localhost';
  }

  // Separate image attachments (`-i`) from text file references
  const imageFiles = [];
  const textRefFiles = [];
  if (Array.isArray(atFiles)) {
    for (const rawFile of atFiles) {
      if (typeof rawFile !== 'string' || !rawFile.trim()) continue;
      const clean = rawFile.trim().replace(/^@/, '');
      if (!clean) continue;
      if (IMAGE_EXTENSIONS.has(extname(clean).toLowerCase())) {
        imageFiles.push(clean);
      } else {
        textRefFiles.push(clean);
      }
    }
  }

  const effectivePrompt =
    textRefFiles.length > 0
      ? `Attached files to inspect: ${textRefFiles.join(', ')}\n\n${prompt}`
      : prompt;

  const isResume = Boolean(sessionId);
  const args = ['exec'];
  if (isResume) {
    args.push('resume');
  }
  args.push('--json', '--skip-git-repo-check');

  if (!isResume) {
    args.push('--color', 'never');
  }

  // When Agy Relay's outer macOS Seatbelt enforces isolation, bypass Codex's nested sandbox
  // so macOS does not reject nested sandbox_apply(). Without outer Seatbelt, use Codex's sandbox.
  if (sandbox === 'seatbelt') {
    args.push('--dangerously-bypass-approvals-and-sandbox');
  } else if (!isResume) {
    args.push('--sandbox', allowWrite ? 'workspace-write' : 'read-only');
  }

  if (mode !== 'worker' && !isResume) {
    args.push('--ephemeral');
  }

  args.push('-m', rawModelId);
  if (!isResume) {
    args.push('-C', execCwd);
  }

  for (const img of imageFiles) {
    args.push('-i', img);
    if (existsSync(img)) {
      allowReadFiles.push(safeRealpath(img));
    }
  }

  // Terminate options with `--` so clap's greedy `-i <FILE>...` never swallows positional prompt/sessionId
  if (isResume) {
    args.push('--', sessionId, effectivePrompt);
  } else {
    args.push('--', effectivePrompt);
  }

  return {
    command: binary,
    args,
    env,
    codexHome,
    allowReadFiles,
    allowReadSubpaths,
  };
}

// ---------- Stream Event Parsing ----------

export function parseCodexEvent(event) {
  if (!event || typeof event !== 'object') return null;

  if (event.type === 'thread.started') {
    const sessionId = typeof event.thread_id === 'string' && event.thread_id ? event.thread_id : null;
    return { kind: 'thread_start', sessionId };
  }

  if (event.type === 'turn.started') {
    return { kind: 'turn_start' };
  }

  if (event.type === 'item.started') {
    const item = event.item && typeof event.item === 'object' ? event.item : {};
    if (item.type === 'command_execution') {
      const cmd = typeof item.command === 'string' ? item.command.slice(0, 60) : 'shell';
      return { kind: 'activity', label: `Running ${cmd}` };
    }
    if (item.type === 'mcp_tool_call') {
      return { kind: 'activity', label: `Calling ${item.tool || item.server || 'mcp'}` };
    }
    if (item.type === 'web_search') {
      return { kind: 'activity', label: 'Searching web' };
    }
    if (item.type === 'file_change') {
      return { kind: 'activity', label: 'Editing files' };
    }
    return null;
  }

  if (event.type === 'item.completed') {
    const item = event.item && typeof event.item === 'object' ? event.item : {};
    if (item.type === 'agent_message') {
      const text = typeof item.text === 'string' ? item.text : '';
      return {
        kind: 'text',
        text,
        phase: typeof item.phase === 'string' ? item.phase : null,
      };
    }
    if (item.type === 'reasoning') {
      return {
        kind: 'reasoning',
        text: typeof item.text === 'string' ? item.text : '',
      };
    }
    if (item.type === 'command_execution') {
      const exitCode = typeof item.exit_code === 'number' ? item.exit_code : null;
      const isError =
        item.status === 'failed' || (exitCode !== null && exitCode !== 0);
      return {
        kind: 'tool_use',
        toolName: 'shell',
        args: { command: item.command || '' },
        isError,
        errorMessage: isError && exitCode !== null ? `exit code ${exitCode}` : null,
      };
    }
    if (item.type === 'file_change') {
      const isError = item.status === 'failed';
      return {
        kind: 'tool_use',
        toolName: 'file_change',
        args: { changes: item.changes || item.path || [] },
        isError,
        errorMessage: isError ? 'file change failed' : null,
      };
    }
    if (item.type === 'mcp_tool_call') {
      const isError = item.status === 'failed' || Boolean(item.error);
      return {
        kind: 'tool_use',
        toolName: item.tool || item.server || 'mcp',
        args: item.arguments || {},
        isError,
        errorMessage:
          typeof item.error === 'string'
            ? item.error
            : typeof item.error?.message === 'string'
              ? item.error.message
              : null,
      };
    }
    if (item.type === 'web_search') {
      return {
        kind: 'tool_use',
        toolName: 'web_search',
        args: { query: item.query || '' },
        isError: false,
        errorMessage: null,
      };
    }
    if (item.type === 'error') {
      const msg = typeof item.message === 'string' ? item.message : JSON.stringify(item);
      // Transport fallback warnings (e.g. WS -> HTTPS) are non-fatal notices
      if (/falling back/i.test(msg)) {
        return { kind: 'activity', label: msg.slice(0, 80) };
      }
      return { kind: 'warning', message: msg };
    }
    return null;
  }

  if (event.type === 'turn.completed') {
    const u = event.usage && typeof event.usage === 'object' ? event.usage : {};
    const totalInput = Number(u.input_tokens || 0);
    const cacheRead = Number(u.cached_input_tokens || 0);
    const cacheWrite = Number(u.cache_write_input_tokens || 0);
    const freshInput = Math.max(0, totalInput - cacheRead);
    const output = Number(u.output_tokens || 0);
    const reasoning = Number(u.reasoning_output_tokens || 0);
    const rawCost =
      typeof u.cost_usd === 'number' && Number.isFinite(u.cost_usd)
        ? u.cost_usd
        : typeof event.cost_usd === 'number' && Number.isFinite(event.cost_usd)
          ? event.cost_usd
          : null;
    return {
      kind: 'turn_end',
      stopReason: 'stop',
      usage: {
        input: freshInput,
        cacheRead,
        cacheWrite,
        output,
        reasoning,
        contextUsed: totalInput,
      },
      costUsd: rawCost,
      costReported: rawCost !== null,
    };
  }

  if (event.type === 'turn.failed') {
    const message =
      event.error?.message ||
      (typeof event.error === 'string' ? event.error : null) ||
      event.message ||
      'Codex turn failed';
    return { kind: 'error', message };
  }

  if (event.type === 'error') {
    const message =
      event.message ||
      event.error?.message ||
      (typeof event.error === 'string' ? event.error : JSON.stringify(event));
    if (/^reconnecting\b/i.test(message)) {
      return { kind: 'activity', label: message.slice(0, 80) };
    }
    return { kind: 'error', message };
  }

  return null;
}
