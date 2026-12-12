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
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { isLoopbackUrl } from './index.mjs';

export const ZCODE_ID_PREFIX = 'zc:';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const ZCODE_KEYRING_HOOK_PATH = join(__dirname, 'zcode-keyring-hook.mjs');

const DEFAULT_ZCODE_APP_DIR = '/Applications/ZCode.app';
const CANONICAL_REASONING_ORDER = ['disabled', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

// Internal ZCode management/scheduler/interactive tools always disallowed in automated runs
export const ZCODE_INTERNAL_DISALLOWED_TOOLS = Object.freeze([
  'AskUserQuestion',
  'AmendWorkflow',
  'CreateSession',
  'CreateWorkflow',
  'CronCreate',
  'CronDelete',
  'CronList',
  'CronPauseSelf',
  'CronUpdate',
  'FillWorkflowHole',
  'ForkSession',
  'GoalRead',
  'InterruptSession',
  'ListProjects',
  'ListSessions',
  'Memory',
  'OffPeakCreate',
  'OffPeakList',
  'OpenSession',
  'ReadSession',
  'ReadSessionContext',
  'RenameSession',
  'SendToSession',
  'SetSessionArchived',
  'SetSessionPinned',
  'WaitSessions',
  'submit_result',
]);

const ZCODE_NO_PROXY_DEFAULTS = [
  'open.bigmodel.cn',
  'bigmodel.cn',
  'z.ai',
  'zcode.z.ai',
  'localhost',
  '127.0.0.1',
];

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

export function resolveZCodeDataDir() {
  return (
    process.env.AGY_RELAY_ZCODE_DIR ||
    process.env.AGY_ZCODE_DIR ||
    join(homedir(), '.zcode')
  );
}

export function resolveZCodeAppDir() {
  return (
    process.env.AGY_RELAY_ZCODE_APP ||
    process.env.AGY_ZCODE_APP ||
    DEFAULT_ZCODE_APP_DIR
  );
}

function readAppShortVersion(appDir) {
  const plistPath = join(appDir, 'Contents', 'Info.plist');
  if (!existsSync(plistPath)) return null;
  try {
    const raw = readFileSync(plistPath, 'utf8');
    const m = raw.match(
      /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/
    );
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

function readCliVersion(cmd, args, envExtra = {}) {
  const sig = `${cmd}|${args.join('|')}|${statSignature(cmd)}`;
  if (versionMemo.has(sig)) return versionMemo.get(sig);
  try {
    const res = spawnSync(cmd, [...args, '--version'], {
      cwd: tmpdir(),
      env: {
        PATH: process.env.PATH || '/usr/bin:/bin:/usr/local/bin',
        HOME: tmpdir(),
        TMPDIR: tmpdir(),
        ...envExtra,
      },
      encoding: 'utf8',
      timeout: 5000,
    });
    if (res.status !== 0) {
      versionMemo.set(sig, null);
      return null;
    }
    const raw = (res.stdout || res.stderr || '').trim();
    const m = raw.match(/v?(\d+\.\d+\.\d+[^\s]*)/);
    const version = m ? m[1] : raw || null;
    versionMemo.set(sig, version);
    return version;
  } catch {
    versionMemo.set(sig, null);
    return null;
  }
}

export function detectZCodeInstallation() {
  const binEnvKey = Object.prototype.hasOwnProperty.call(process.env, 'AGY_RELAY_ZCODE_BIN')
    ? 'AGY_RELAY_ZCODE_BIN'
    : Object.prototype.hasOwnProperty.call(process.env, 'AGY_ZCODE_BIN')
      ? 'AGY_ZCODE_BIN'
      : null;

  if (binEnvKey) {
    const envBin = String(process.env[binEnvKey] || '').trim();
    if (!envBin || ['none', 'off', '0', 'false'].includes(envBin.toLowerCase())) {
      return {
        installed: false,
        mode: null,
        binary: null,
        entryScript: null,
        appDir: null,
        appVersion: null,
        version: null,
        bundledBuiltinPath: process.env.AGY_ZCODE_BUILTIN_FILE || null,
        keyringUrl: null,
      };
    }
    if (!isExecutableFile(envBin)) {
      return {
        installed: false,
        mode: null,
        binary: null,
        entryScript: null,
        appDir: null,
        appVersion: null,
        version: null,
        bundledBuiltinPath: process.env.AGY_ZCODE_BUILTIN_FILE || null,
        keyringUrl: null,
      };
    }
    const cliVersion = readCliVersion(envBin, []);
    return {
      installed: true,
      mode: 'standalone',
      binary: envBin,
      entryScript: null,
      appDir: null,
      appVersion: null,
      version: cliVersion,
      bundledBuiltinPath: process.env.AGY_ZCODE_BUILTIN_FILE || null,
      keyringUrl: null,
    };
  }

  const appDir = resolveZCodeAppDir();
  const binary = join(appDir, 'Contents', 'MacOS', 'ZCode');
  const entryScript = join(appDir, 'Contents', 'Resources', 'glm', 'zcode.cjs');
  const bundledBuiltinPath =
    process.env.AGY_ZCODE_BUILTIN_FILE ||
    join(appDir, 'Contents', 'Resources', 'config', 'provider', 'zcode-builtin.json');
  const keyringPath = join(
    appDir,
    'Contents',
    'Resources',
    'app.asar',
    'node_modules',
    '@napi-rs',
    'keyring',
    'index.js'
  );

  if (!isExecutableFile(binary) || !existsSync(entryScript)) {
    return {
      installed: false,
      mode: null,
      binary: null,
      entryScript: null,
      appDir: null,
      appVersion: null,
      version: null,
      bundledBuiltinPath: null,
      keyringUrl: null,
    };
  }

  const appVersion = readAppShortVersion(appDir);
  const cliVersion = readCliVersion(binary, [entryScript], { ELECTRON_RUN_AS_NODE: '1' });

  return {
    installed: true,
    mode: 'electron-app',
    binary,
    entryScript,
    appDir,
    appVersion,
    version: cliVersion,
    bundledBuiltinPath: existsSync(bundledBuiltinPath) ? bundledBuiltinPath : null,
    keyringUrl: pathToFileURL(keyringPath).href,
  };
}

export function isZCodeModelId(modelId) {
  return typeof modelId === 'string' && modelId.startsWith(ZCODE_ID_PREFIX);
}

export function parseZCodeModelId(modelId) {
  if (typeof modelId !== 'string') return null;
  const stripped = modelId.startsWith(ZCODE_ID_PREFIX)
    ? modelId.slice(ZCODE_ID_PREFIX.length)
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
    canonicalId: `${ZCODE_ID_PREFIX}${provider}/${rawModelId}`,
  };
}

export function getZCodeCatalogSignature() {
  const install = detectZCodeInstallation();
  if (!install.installed) return 'zcode:missing';
  const zcodeDir = resolveZCodeDataDir();
  const v2Dir = join(zcodeDir, 'v2');
  return createHash('sha1')
    .update(
      [
        install.mode,
        install.binary || '',
        statSignature(install.binary || ''),
        statSignature(install.entryScript || ''),
        statSignature(install.bundledBuiltinPath || ''),
        statSignature(join(v2Dir, 'provider_config.json')),
        statSignature(join(v2Dir, 'setting.json')),
        statSignature(join(v2Dir, 'credentials.json')),
      ].join('|')
    )
    .digest('hex')
    .slice(0, 16);
}

function readCredentialKeyNames(zcodeDir) {
  const credPath = join(zcodeDir, 'v2', 'credentials.json');
  const raw = safeReadJson(credPath);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return new Set();
  }
  // Key names ONLY — never inspect, decrypt, or log credential values
  return new Set(Object.keys(raw));
}

function normalizeReasoningLevels(values) {
  if (!Array.isArray(values) || values.length === 0) return [];
  const filtered = [];
  const seen = new Set();
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const lv = raw.trim().toLowerCase();
    if (!lv || lv === 'disabled' || lv === 'off' || lv === 'none' || seen.has(lv)) continue;
    seen.add(lv);
    filtered.push(lv);
  }
  const ordered = [];
  for (const lv of CANONICAL_REASONING_ORDER) {
    if (seen.has(lv)) ordered.push(lv);
  }
  for (const lv of filtered) {
    if (!ordered.includes(lv)) ordered.push(lv);
  }
  return ordered;
}

function inferAccountFamily(providerId) {
  if (typeof providerId !== 'string') return null;
  if (providerId.includes('bigmodel')) return 'bigmodel';
  if (providerId.includes('zai')) return 'zai';
  return null;
}

function formatZCodeChannel(providerId) {
  if (typeof providerId !== 'string') return 'zcode';
  return providerId.startsWith('account:') ? providerId.slice('account:'.length) : providerId;
}

export function loadZCodeCatalog() {
  const install = detectZCodeInstallation();
  if (!install.installed) {
    return {
      installed: false,
      mode: null,
      binary: null,
      entryScript: null,
      appDir: null,
      appVersion: null,
      version: null,
      models: [],
      signature: 'zcode:missing',
    };
  }

  const zcodeDir = resolveZCodeDataDir();
  const v2Dir = join(zcodeDir, 'v2');
  const builtinJson = install.bundledBuiltinPath ? safeReadJson(install.bundledBuiltinPath) : null;
  const personalJson = safeReadJson(join(v2Dir, 'provider_config.json'));
  const settingJson = safeReadJson(join(v2Dir, 'setting.json'));
  const credKeys = readCredentialKeyNames(zcodeDir);

  const bCfg = builtinJson?.config || {};
  const pCfg = personalJson?.config || {};

  // Index template base URLs and model rules from builtin
  const templateById = new Map();
  for (const t of bCfg.providerConfigRules?.templateRules || []) {
    if (t?.templateId) templateById.set(t.templateId, t);
  }
  const builtinProviderById = new Map();
  for (const p of bCfg.providerConfigRules?.providerRules || []) {
    if (p?.providerId) builtinProviderById.set(p.providerId, p);
  }

  const modelMetaByKey = new Map(); // `${providerId}::${modelId}` or `global::${modelId}`
  for (const r of bCfg.modelConfigRules?.modelRules || []) {
    if (r?.modelId && r?.config) {
      modelMetaByKey.set(`global::${r.modelId}`, r.config);
    }
  }
  for (const r of bCfg.modelConfigRules?.templateModelRules || []) {
    if (r?.templateId && r?.modelId) {
      modelMetaByKey.set(`tpl::${r.templateId}::${r.modelId}`, r.config || {});
    }
  }
  for (const r of bCfg.modelConfigRules?.builtinProviderModelRules || []) {
    if (r?.providerId && r?.modelId) {
      modelMetaByKey.set(`${r.providerId}::${r.modelId}`, r.config || {});
    }
  }
  for (const r of pCfg.modelConfigRules?.providerModelRules || []) {
    if (r?.providerId && r?.modelId) {
      const prev = modelMetaByKey.get(`${r.providerId}::${r.modelId}`) || {};
      modelMetaByKey.set(`${r.providerId}::${r.modelId}`, { ...prev, ...(r.config || {}) });
    }
  }

  const models = [];
  const seenIds = new Set();

  const pushModel = ({
    providerId,
    modelId,
    templateId = null,
    baseUrl = null,
    authType = 'api_key',
    identityPresent = true,
    authReady = true,
    authHint = null,
  }) => {
    const cleanProv = String(providerId || '').trim();
    const cleanModel = String(modelId || '').trim();
    if (!cleanProv || !cleanModel) return;
    const id = `${ZCODE_ID_PREFIX}${cleanProv}/${cleanModel}`;
    if (seenIds.has(id)) return;

    const mergedMeta = {
      ...(modelMetaByKey.get(`global::${cleanModel}`) || {}),
      ...(templateId ? modelMetaByKey.get(`tpl::${templateId}::${cleanModel}`) || {} : {}),
      ...(modelMetaByKey.get(`${cleanProv}::${cleanModel}`) || {}),
    };
    if (mergedMeta.enabled === false) return;

    seenIds.add(id);

    const contextWindow =
      typeof mergedMeta.properties?.contextWindow === 'number'
        ? mergedMeta.properties.contextWindow
        : /^glm-5\.4/i.test(cleanModel)
          ? 1000000
          : null;
    const maxTokens =
      typeof mergedMeta.optionSpecs?.maxOutputTokens?.max === 'number'
        ? mergedMeta.optionSpecs.maxOutputTokens.max
        : null;
    let supportedLevels = normalizeReasoningLevels(mergedMeta.optionSpecs?.reasoningLevel?.values);
    if (supportedLevels.length === 0 && /^glm-5/i.test(cleanModel)) {
      supportedLevels = ['low', 'high', 'max'];
    }
    const isFree = /-free$/i.test(cleanModel);
    const effectiveBaseUrl =
      (typeof baseUrl === 'string' && baseUrl.trim()) ||
      (templateId && typeof templateById.get(templateId)?.config?.api?.baseUrl === 'string'
        ? templateById.get(templateId).config.api.baseUrl.trim()
        : null);

    models.push({
      id,
      rawModelId: cleanModel,
      harness: 'zcode',
      provider: cleanProv,
      channel: formatZCodeChannel(cleanProv),
      name: cleanModel,
      contextWindow,
      maxTokens,
      cost: isFree ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } : null,
      isFree,
      supportedLevels,
      baseUrl: effectiveBaseUrl,
      isLocal: isLoopbackUrl(effectiveBaseUrl),
      authType,
      identityPresent,
      authReady,
      ...(authHint ? { authHint } : {}),
    });
  };

  // 1. Official account:* Coding Plan providers (from zcode-builtin.json)
  const builtinAccountModelsByProv = new Map();
  for (const r of bCfg.modelConfigRules?.builtinProviderModelRules || []) {
    if (!r?.providerId || !r?.modelId || r?.config?.enabled === false) continue;
    if (!builtinAccountModelsByProv.has(r.providerId)) {
      builtinAccountModelsByProv.set(r.providerId, []);
    }
    builtinAccountModelsByProv.get(r.providerId).push(r.modelId);
  }

  const activeFamily =
    typeof settingJson?.providerFamilyDomain === 'string' ? settingJson.providerFamilyDomain : null;
  const familyConnections = settingJson?.providerFamilyConnectionSelections || {};

  for (const [provId, provModels] of builtinAccountModelsByProv.entries()) {
    const family = inferAccountFamily(provId);
    const hasIdentityKey = credKeys.has(`account-provider:${provId}:identity`);
    const hasOAuthToken = family ? credKeys.has(`oauth:${family}:access_token`) : false;
    const hasManualKey = Array.from(credKeys).some((k) =>
      k.startsWith(`account-provider:coding-plan:${provId}:`)
    );
    const selectedKind = family ? familyConnections[family]?.kind || null : null;
    const matchesSelectedKind =
      selectedKind && provId === `account:${family}-${selectedKind}`;

    // Show official account providers that either have CLI identity registered,
    // match the user's logged-in Desktop OAuth active plan, or have stored manual key
    if (!hasIdentityKey && !(hasOAuthToken && (matchesSelectedKind || provId === `account:${family}-individual-coding-plan`)) && !hasManualKey) {
      continue;
    }

    // Standalone CLI (LKn) requires `account-provider:<provId>:identity` + token/key
    const isIndividual = provId.includes('individual-coding-plan');
    const cliReady = hasIdentityKey && (hasOAuthToken || hasManualKey);
    const authHint = cliReady
      ? null
      : isIndividual && family
        ? `Run zcode-login ${family} once to enable standalone CLI`
        : activeFamily
          ? `Configure standalone CLI auth for ${provId}`
          : null;

    const provDef = builtinProviderById.get(provId);
    const baseUrl = provDef?.config?.api?.baseUrl || null;
    for (const modelId of provModels) {
      pushModel({
        providerId: provId,
        modelId,
        baseUrl,
        authType: 'oauth',
        identityPresent: hasIdentityKey,
        authReady: cliReady,
        authHint,
      });
    }
  }

  // 2. Personal configured providers from ~/.zcode/v2/provider_config.json
  const personalModelRulesByProv = new Map();
  for (const r of pCfg.modelConfigRules?.providerModelRules || []) {
    if (!r?.providerId || !r?.modelId || r?.config?.enabled === false) continue;
    if (!personalModelRulesByProv.has(r.providerId)) {
      personalModelRulesByProv.set(r.providerId, []);
    }
    personalModelRulesByProv.get(r.providerId).push(r.modelId);
  }

  for (const pr of pCfg.providerConfigRules?.providerRules || []) {
    if (!pr?.providerId || pr.enabled === false) continue;
    if (pr.providerId.startsWith('account:')) continue; // handled above with builtin rules

    const modelIds = [];
    const addId = (m) => {
      if (typeof m === 'string' && m.trim() && !modelIds.includes(m.trim())) {
        modelIds.push(m.trim());
      }
    };
    for (const m of pr.config?.modelOrder || []) addId(m);
    for (const m of pr.config?.personalModelIds || []) addId(m);
    for (const m of personalModelRulesByProv.get(pr.providerId) || []) addId(m);
    if (modelIds.length === 0) continue;

    const baseUrl = pr.config?.api?.baseUrl || null;
    for (const modelId of modelIds) {
      pushModel({
        providerId: pr.providerId,
        modelId,
        templateId: pr.templateId || null,
        baseUrl,
        authType: pr.config?.access?.type || 'api_key',
        identityPresent: true,
        authReady: true,
      });
    }
  }

  return {
    ...install,
    models,
    signature: getZCodeCatalogSignature(),
  };
}

export function buildZCodeDisallowedTools({
  tools = [],
  noTools = false,
  subagents = 'off',
  allowWeb = true,
  webMode = 'auto',
  allowSkills = false,
} = {}) {
  const disallowed = new Set(ZCODE_INTERNAL_DISALLOWED_TOOLS);

  if (noTools || !Array.isArray(tools) || tools.length === 0) {
    for (const t of [
      'Bash',
      'Read',
      'Edit',
      'Write',
      'ApplyPatch',
      'Glob',
      'Grep',
      'WebFetch',
      'WebSearch',
      'web_search',
      'Agent',
      'Task',
      'SendMessage',
      'RespondToCoordinator',
      'TaskOutput',
      'TaskStop',
      'Skill',
      'TodoWrite',
      'TodoRead',
      'js',
      'js_reset',
      'js_add_node_module_dir',
      'mcp__node_repl__js',
      'mcp__node_repl__js_reset',
      'mcp__node_repl__js_add_node_module_dir',
    ]) {
      disallowed.add(t);
    }
    return Array.from(disallowed);
  }

  const toolSet = new Set(tools.map((t) => String(t).trim().toLowerCase()));
  if (!toolSet.has('read')) disallowed.add('Read');
  if (!toolSet.has('grep')) disallowed.add('Grep');
  if (!toolSet.has('find') && !toolSet.has('glob') && !toolSet.has('ls')) {
    disallowed.add('Glob');
  }
  if (!toolSet.has('edit')) disallowed.add('Edit');
  if (!toolSet.has('write')) disallowed.add('Write');
  if (!toolSet.has('edit') && !toolSet.has('write')) {
    disallowed.add('ApplyPatch');
  }
  if (!toolSet.has('bash') && !toolSet.has('shell')) {
    disallowed.add('Bash');
    disallowed.add('TaskOutput');
    disallowed.add('TaskStop');
    disallowed.add('js');
    disallowed.add('js_reset');
    disallowed.add('js_add_node_module_dir');
    disallowed.add('mcp__node_repl__js');
    disallowed.add('mcp__node_repl__js_reset');
    disallowed.add('mcp__node_repl__js_add_node_module_dir');
  }
  if (!toolSet.has('edit') && !toolSet.has('write') && !toolSet.has('bash')) {
    disallowed.add('TodoWrite');
    disallowed.add('TodoRead');
  }
  if (subagents !== 'self') {
    disallowed.add('Agent');
    disallowed.add('Task');
    disallowed.add('SendMessage');
    disallowed.add('RespondToCoordinator');
  }
  if (!allowSkills) {
    disallowed.add('Skill');
  }
  if (!allowWeb || webMode === 'off') {
    disallowed.add('WebFetch');
    disallowed.add('WebSearch');
    disallowed.add('web_search');
  }

  return Array.from(disallowed);
}

function buildPrunedPersonalProviderConfig({
  hostPersonalPath,
  targetProvider,
  rawModelId,
  reasoningLevel = null,
  baseUrl = null,
}) {
  const raw = safeReadJson(hostPersonalPath);
  const schemaVersion = Number.isInteger(raw?.schemaVersion) ? raw.schemaVersion : 1;
  const origRules = Array.isArray(raw?.config?.providerConfigRules?.providerRules)
    ? raw.config.providerConfigRules.providerRules
    : [];
  const origModelRules = Array.isArray(raw?.config?.modelConfigRules?.providerModelRules)
    ? raw.config.modelConfigRules.providerModelRules
    : [];
  const origManualRules = Array.isArray(raw?.config?.modelConfigRules?.manualProviderModelRules)
    ? raw.config.modelConfigRules.manualProviderModelRules
    : [];

  // Pre-flight fallback prevention: keep ONLY targetProvider so ZCode cannot fall back to unrelated providers
  const keptProviderRules = origRules
    .filter((r) => r?.providerId === targetProvider)
    .map((r) => {
      const cloned = structuredClone(r);
      if (cloned.enabled === false) cloned.enabled = true;
      if (typeof baseUrl === 'string' && baseUrl.trim()) {
        if (!cloned.config) cloned.config = {};
        if (!cloned.config.api) cloned.config.api = { type: 'openai-chat-completions' };
        cloned.config.api.baseUrl = baseUrl.trim();
      }
      return cloned;
    });

  const keptModelRules = origModelRules
    .filter((r) => r?.providerId === targetProvider)
    .map((r) => structuredClone(r));
  const keptManualRules = origManualRules
    .filter((r) => r?.providerId === targetProvider)
    .map((r) => structuredClone(r));

  const defaultModelSelection = {
    providerId: targetProvider,
    modelId: rawModelId,
    ...(reasoningLevel ? { options: { reasoningLevel } } : {}),
  };

  return {
    schemaVersion,
    config: {
      providerOrder: [targetProvider],
      providerConfigRules: {
        providerRules: keptProviderRules,
      },
      modelConfigRules: {
        providerModelRules: keptModelRules,
        manualProviderModelRules: keptManualRules,
      },
      defaultModelSelection,
    },
  };
}

function mergeZCodeNoProxy(existing) {
  const parts = String(existing || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const host of ZCODE_NO_PROXY_DEFAULTS) {
    if (!parts.includes(host)) parts.push(host);
  }
  return parts.join(',');
}

export function prepareZCodeRuntime({
  install,
  runtimeDir,
  execCwd,
  targetProvider,
  rawModelId,
  authType = 'api_key',
  thinking = null,
  mode = 'review', // 'ping' | 'review' | 'exec' | 'bench' | 'worker'
  allowWrite = false,
  tools = [],
  noTools = false,
  subagents = 'off',
  bridge = null,
  allowWeb = true,
  webMode = 'auto',
  resolvedSkillPaths = [],
  systemPrompt = '',
  baseUrl = null,
  baseEnv = {},
  shouldStripProxy = false,
  sessionId = null,
  atFiles = [],
  prompt,
}) {
  const hostZCodeDir = resolveZCodeDataDir();
  const zcodeHome = join(runtimeDir, 'zcode-home');
  const cliDir = join(zcodeHome, '.zcode', 'cli');
  const v2Dir = join(zcodeHome, '.zcode', 'v2');
  const tmpDir = join(runtimeDir, 'tmp');
  const dbPath = join(runtimeDir, 'zcode.sqlite');

  mkdirSync(cliDir, { recursive: true, mode: 0o700 });
  mkdirSync(v2Dir, { recursive: true, mode: 0o700 });
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });

  // 1. Copy bundled zcode-builtin.json into writable runtime dir (prevents Seatbelt EPERM on refresh lockfile)
  const writableBuiltinPath = join(v2Dir, 'zcode-builtin.json');
  if (install.bundledBuiltinPath && existsSync(install.bundledBuiltinPath)) {
    copyFileSync(install.bundledBuiltinPath, writableBuiltinPath);
    chmodSync(writableBuiltinPath, 0o600);
  }

  // 2. Sanitized setting.json (only account-family routing + locale)
  const hostSetting = safeReadJson(join(hostZCodeDir, 'v2', 'setting.json')) || {};
  const minimalSetting = {
    ...(hostSetting.providerFamilyDomain ? { providerFamilyDomain: hostSetting.providerFamilyDomain } : {}),
    ...(hostSetting.providerFamilyConnectionSelections
      ? { providerFamilyConnectionSelections: hostSetting.providerFamilyConnectionSelections }
      : {}),
    ...(hostSetting.modelProviderFamilyModes
      ? { modelProviderFamilyModes: hostSetting.modelProviderFamilyModes }
      : {}),
    locale: hostSetting.locale || 'en-US',
    memoryEnabled: false,
  };
  writeFileSync(join(v2Dir, 'setting.json'), JSON.stringify(minimalSetting, null, 2) + '\n', {
    mode: 0o600,
  });

  // 3. Pruned ephemeral provider_config.json with explicit defaultModelSelection
  const reasoningLevel =
    thinking === 'xhigh' ? 'high' : thinking || null;
  const prunedPersonal = buildPrunedPersonalProviderConfig({
    hostPersonalPath: join(hostZCodeDir, 'v2', 'provider_config.json'),
    targetProvider,
    rawModelId,
    reasoningLevel,
    baseUrl,
  });
  const ephemeralPersonalPath = join(v2Dir, 'provider_config.json');
  writeFileSync(ephemeralPersonalPath, JSON.stringify(prunedPersonal, null, 2) + '\n', {
    mode: 0o600,
  });
  chmodSync(ephemeralPersonalPath, 0o600);

  // 4. Isolated cli/config.json: zero host hooks/plugins/memory/MCP; inject ONLY agy bridge servers
  const mcpServers = {};
  if (bridge && bridge.mcpConfig?.mcpServers) {
    for (const [name, def] of Object.entries(bridge.mcpConfig.mcpServers)) {
      mcpServers[name] = {
        type: 'http',
        url: def.url,
        headers: def.headers || {},
        enabled: true,
        alwaysLoad: true,
      };
    }
  }

  const skillRoots = Array.from(
    new Set(
      (Array.isArray(resolvedSkillPaths) ? resolvedSkillPaths : [])
        .filter((p) => typeof p === 'string' && p.trim())
        .map((p) => dirname(p))
    )
  );
  const hasSkills = skillRoots.length > 0;
  const disallowedTools = buildZCodeDisallowedTools({
    tools,
    noTools,
    subagents,
    allowWeb,
    webMode,
    allowSkills: hasSkills,
  });

  const cliConfig = {
    hooks: { enabled: false },
    plugins: { enabled: false, enabledPlugins: {}, dirs: [] },
    mcp: { servers: mcpServers },
    skills: { enabled: hasSkills, includeInstructions: hasSkills, roots: skillRoots },
    features: {
      compact: true,
      rewind: false,
      subagent: subagents === 'self',
      memory: false,
      skill: hasSkills,
      mcp: Object.keys(mcpServers).length > 0,
    },
    memory: { use: false },
    permission: {
      mode: allowWrite ? 'yolo' : 'plan',
      disallowedTools,
    },
    storage: {
      dir: safeRealpath(join(zcodeHome, '.zcode')),
      sessionDbPath: safeRealpath(dbPath),
    },
  };
  writeFileSync(join(cliDir, 'config.json'), JSON.stringify(cliConfig, null, 2) + '\n', {
    mode: 0o600,
  });
  chmodSync(join(cliDir, 'config.json'), 0o600);

  // 5. Optional Worker charter in isolated HOME/.zcode/AGENTS.md
  if (typeof systemPrompt === 'string' && systemPrompt.trim()) {
    writeFileSync(join(zcodeHome, '.zcode', 'AGENTS.md'), systemPrompt.trim() + '\n', {
      mode: 0o600,
    });
  }

  // 6. Build isolated env
  const env = { ...baseEnv };
  delete env.PI_CODING_AGENT_DIR;
  delete env.PWD;
  for (const k of Object.keys(env)) {
    if (k.startsWith('OPENCODE_')) delete env[k];
  }

  const realZCodeHome = safeRealpath(zcodeHome);
  const realTmpDir = safeRealpath(tmpDir);
  env.HOME = realZCodeHome;
  env.TMPDIR = realTmpDir;
  env.ZCODE_DATA_BASE_DIR = realZCodeHome;
  env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = safeRealpath(ephemeralPersonalPath);
  if (existsSync(writableBuiltinPath)) {
    env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = safeRealpath(writableBuiltinPath);
  }
  if (install.bundledBuiltinPath && existsSync(install.bundledBuiltinPath)) {
    env.ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE = safeRealpath(install.bundledBuiltinPath);
  }
  env.ZCODE_MODEL_TELEMETRY_ENABLED = 'false';

  const needsHostCredentials =
    targetProvider.startsWith('account:') || authType === 'oauth';
  const hostCredPath = join(hostZCodeDir, 'v2', 'credentials.json');
  const hostCredSourcePath = join(hostZCodeDir, 'v2', 'credential-source');
  const allowReadFiles = [];
  const allowReadSubpaths = install.appDir ? [install.appDir] : [];
  const extraPostRwSubpaths = [];
  const hostCredRealPath =
    needsHostCredentials && existsSync(hostCredPath) ? safeRealpath(hostCredPath) : null;
  if (hostCredRealPath) {
    env.ZCODE_CREDENTIALS_FILE = hostCredRealPath;
    allowReadFiles.push(hostCredRealPath);
    if (existsSync(hostCredSourcePath)) {
      allowReadFiles.push(safeRealpath(hostCredSourcePath));
    }
    // ZCode's credential cipher acquires a directory advisory lock next to credentials.json
    // during read-only OS-Keychain decryption; keep credentials.json itself strictly read-only.
    extraPostRwSubpaths.push(`${hostCredRealPath}.keyring.lock`);

    // macOS Security.framework resolves the user's login keychain relative to $HOME/Library/Keychains.
    // Symlink only the read-only Keychains dir (and optional security plist) into isolated zcodeHome
    // so host ~/.zcode/cli/config.json hooks/plugins stay completely isolated while Keychain works.
    if (process.platform === 'darwin') {
      const hostKeychainsDir = join(homedir(), 'Library', 'Keychains');
      if (existsSync(hostKeychainsDir)) {
        const realKeychainsDir = safeRealpath(hostKeychainsDir);
        const zcLibDir = join(zcodeHome, 'Library');
        mkdirSync(zcLibDir, { recursive: true, mode: 0o700 });
        const kcLink = join(zcLibDir, 'Keychains');
        try {
          lstatSync(kcLink);
          unlinkSync(kcLink);
        } catch {}
        symlinkSync(realKeychainsDir, kcLink);
        allowReadSubpaths.push(realKeychainsDir);
      }
      const hostSecPlist = join(homedir(), 'Library', 'Preferences', 'com.apple.security.plist');
      if (existsSync(hostSecPlist)) {
        const realSecPlist = safeRealpath(hostSecPlist);
        const zcPrefsDir = join(zcodeHome, 'Library', 'Preferences');
        mkdirSync(zcPrefsDir, { recursive: true, mode: 0o700 });
        const plistLink = join(zcPrefsDir, 'com.apple.security.plist');
        try {
          lstatSync(plistLink);
          unlinkSync(plistLink);
        } catch {}
        symlinkSync(realSecPlist, plistLink);
        allowReadFiles.push(realSecPlist);
      }
    }
  }

  if (shouldStripProxy) {
    delete env.HTTP_PROXY;
    delete env.HTTPS_PROXY;
    delete env.ALL_PROXY;
    delete env.http_proxy;
    delete env.https_proxy;
    delete env.all_proxy;
    delete env.ZCODE_HTTP_PROXY;
    env.NO_PROXY = '127.0.0.1,localhost';
    env.no_proxy = '127.0.0.1,localhost';
    env.ZCODE_NO_PROXY = '127.0.0.1,localhost';
  } else {
    const mergedNoProxy = mergeZCodeNoProxy(env.NO_PROXY || env.no_proxy || '');
    env.NO_PROXY = mergedNoProxy;
    env.no_proxy = mergedNoProxy;
    env.ZCODE_NO_PROXY = mergedNoProxy;
  }

  if (install.mode === 'electron-app') {
    env.ELECTRON_RUN_AS_NODE = '1';
    if (install.keyringUrl) {
      env.AGY_ZCODE_KEYRING_URL = install.keyringUrl;
    }
  }

  // 7. Build CLI args
  const zcodeMode = allowWrite ? 'yolo' : 'plan';
  const cliArgs = [
    '-p',
    prompt,
    '--output-format',
    'stream-json',
    '--mode',
    zcodeMode,
    '--cwd',
    execCwd,
  ];
  if (disallowedTools.length > 0) {
    cliArgs.push('--disallowed-tools', disallowedTools.join(','));
  }
  if (sessionId) {
    cliArgs.push('--resume', sessionId);
  }
  if (Array.isArray(atFiles)) {
    for (const rawFile of atFiles) {
      if (typeof rawFile !== 'string' || !rawFile.trim()) continue;
      const clean = rawFile.trim().replace(/^@/, '');
      if (clean) cliArgs.push('--attach', clean);
    }
  }

  const command = install.binary;
  const args =
    install.mode === 'electron-app'
      ? ['--import', ZCODE_KEYRING_HOOK_PATH, install.entryScript, ...cliArgs]
      : cliArgs;

  return {
    command,
    args,
    env,
    dbPath,
    ephemeralPersonalRelPath: 'runtime/zcode-home/.zcode/v2/provider_config.json',
    allowReadFiles,
    allowReadSubpaths,
    extraPostRwSubpaths,
    appDir: install.appDir || null,
    needsHostCredentials,
    hostCredRealPath,
  };
}

export function parseZCodeEvent(event) {
  if (!event || typeof event !== 'object') return null;
  const sessionId = typeof event.sessionId === 'string' && event.sessionId ? event.sessionId : null;

  // Terminal headless result envelope: { type: "result", sessionId, response, usage, projection }
  if (event.type === 'result') {
    const usage = event.usage && typeof event.usage === 'object' ? event.usage : {};
    const proj = event.projection && typeof event.projection === 'object' ? event.projection : {};
    const input = Number(usage.inputTokens || 0);
    const cacheRead = Number(usage.cacheReadTokens || 0);
    const cacheWrite = Number(usage.cacheWriteTokens || 0);
    const output = Number(usage.outputTokens || 0);
    const reasoning = Number(usage.reasoningTokens || 0);
    const contextUsed = Number(proj.contextUsed || input + cacheRead + cacheWrite || 0);
    const modelRequestCount = Number(usage.modelRequestCount || proj.turnCount || 1);
    const rawCost =
      typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd)
        ? usage.costUsd
        : typeof event.costUsd === 'number' && Number.isFinite(event.costUsd)
          ? event.costUsd
          : typeof usage.cost?.total === 'number' && Number.isFinite(usage.cost.total)
            ? usage.cost.total
            : null;
    return {
      kind: 'result',
      sessionId,
      text: typeof event.response === 'string' ? event.response.trim() : '',
      stopReason: proj.status === 'idle' || proj.status === 'completed' ? 'stop' : proj.status || 'stop',
      modelRequestCount,
      usage: {
        input,
        cacheRead,
        cacheWrite,
        output,
        reasoning,
        contextUsed,
        contextWindow: typeof proj.contextWindow === 'number' ? proj.contextWindow : null,
      },
      costUsd: rawCost,
      costReported: rawCost !== null,
    };
  }

  const evType = event.eventType || event.type || '';
  const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};

  if (payload.error) {
    const errObj = payload.error;
    const msg =
      errObj?.message ||
      errObj?.attribution?.reason ||
      (typeof errObj === 'string' ? errObj : JSON.stringify(errObj));
    return {
      kind: 'error',
      sessionId,
      message: msg,
      observedProviderId: errObj?.attribution?.providerId || payload.providerId || null,
      observedModelId: errObj?.attribution?.modelId || payload.modelId || null,
    };
  }

  // Model request / session metadata event carrying actual providerId & modelId
  if (payload.providerId || payload.modelId) {
    return {
      kind: 'model_observed',
      sessionId,
      observedProviderId: typeof payload.providerId === 'string' ? payload.providerId : null,
      observedModelId: typeof payload.modelId === 'string' ? payload.modelId : null,
      iteration: typeof payload.iteration === 'number' ? payload.iteration : null,
      toolCount: typeof payload.toolCount === 'number' ? payload.toolCount : null,
    };
  }

  if (evType === 'turn.started') {
    return { kind: 'turn_start', sessionId };
  }

  if (evType === 'model.streaming') {
    const text =
      typeof payload.delta === 'string'
        ? payload.delta
        : typeof payload.text === 'string'
          ? payload.text
          : '';
    return {
      kind: payload.reasoning || payload.channel === 'reasoning' ? 'reasoning' : 'text',
      sessionId,
      text,
    };
  }

  if (evType === 'tool.updated') {
    const toolName = payload.toolName || payload.name || payload.tool || 'tool';
    const status = String(payload.status || '').toLowerCase();
    // Only emit actionable lifecycle updates (started / completed / error)
    if (status === 'completed' || status === 'error' || status === 'failed' || payload.error) {
      return {
        kind: 'tool_use',
        sessionId,
        toolName,
        args: payload.input || payload.args || {},
        isError: status === 'error' || status === 'failed' || Boolean(payload.error),
        errorMessage: typeof payload.error === 'string' ? payload.error : null,
      };
    }
    return { kind: 'activity', sessionId, label: `Running ${toolName}` };
  }

  if (evType === 'turn.completed') {
    return { kind: 'turn_end', sessionId };
  }

  return null;
}

/**
 * Explicitly user-triggered interactive OAuth login for ZCode CLI (`zcode login [bigmodel|zai]`).
 * Never called automatically by workers or background tasks.
 */
export function runZCodeLogin(family = 'bigmodel') {
  const install = detectZCodeInstallation();
  if (!install.installed) {
    throw new Error('ZCode installation not found. Install /Applications/ZCode.app or set AGY_ZCODE_BIN.');
  }
  const normalizedFamily = family && ['bigmodel', 'zai'].includes(String(family).toLowerCase())
    ? String(family).toLowerCase()
    : null;
  if (family && !normalizedFamily) {
    throw new Error(`Invalid ZCode login family "${family}". Expected "bigmodel" or "zai".`);
  }

  const hostZCodeDir = resolveZCodeDataDir();
  const hostV2Dir = join(hostZCodeDir, 'v2');
  mkdirSync(hostV2Dir, { recursive: true, mode: 0o700 });
  const realHostV2Dir = safeRealpath(hostV2Dir);

  const env = { ...process.env };
  delete env.PWD;
  env.ZCODE_CREDENTIALS_FILE = safeRealpath(join(realHostV2Dir, 'credentials.json'));
  env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = safeRealpath(join(realHostV2Dir, 'provider_config.json'));

  let loginTmpDir = null;
  try {
    if (install.bundledBuiltinPath && existsSync(install.bundledBuiltinPath)) {
      const realBundled = safeRealpath(install.bundledBuiltinPath);
      env.ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE = realBundled;
      // ZCode CLI requires both ZCODE_BUILTIN_PROVIDER_CONFIG_FILE and
      // ZCODE_PERSONAL_PROVIDER_CONFIG_FILE when invoked from ZCode.app's bundle;
      // copy zcode-builtin.json to an ephemeral writable path so ZCode never tries
      // to create lock/refresh files inside /Applications/ZCode.app.
      loginTmpDir = mkdtempSync(join(tmpdir(), 'agy-relay-zcode-login-'));
      chmodSync(loginTmpDir, 0o700);
      const writableBuiltinPath = join(loginTmpDir, 'zcode-builtin.json');
      copyFileSync(realBundled, writableBuiltinPath);
      chmodSync(writableBuiltinPath, 0o600);
      env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = safeRealpath(writableBuiltinPath);
    }
    if (install.mode === 'electron-app') {
      env.ELECTRON_RUN_AS_NODE = '1';
      if (install.keyringUrl) env.AGY_ZCODE_KEYRING_URL = install.keyringUrl;
    }

    const cliArgs = normalizedFamily ? ['login', normalizedFamily] : ['login'];
    const args =
      install.mode === 'electron-app'
        ? ['--import', ZCODE_KEYRING_HOOK_PATH, install.entryScript, ...cliArgs]
        : cliArgs;

    const res = spawnSync(install.binary, args, {
      cwd: homedir(),
      env,
      stdio: 'inherit',
    });
    return {
      ok: res.status === 0,
      exitCode: res.status ?? 1,
      family: normalizedFamily || 'default',
    };
  } finally {
    if (loginTmpDir) {
      try {
        rmSync(loginTmpDir, { recursive: true, force: true });
      } catch {}
    }
  }
}
