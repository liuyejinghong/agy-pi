import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

export const OPENCODE_ID_PREFIX = 'oc:';
const OPENCODE_CACHE_TTL_MS = 5 * 60 * 1000;
const CANONICAL_VARIANT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

const PROVIDER_ENV_ALLOWLIST = Object.freeze({
  google: ['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
  opencode: ['OPENCODE_API_KEY'],
  'opencode-go': ['OPENCODE_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  deepseek: ['DEEPSEEK_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  xai: ['XAI_API_KEY'],
  groq: ['GROQ_API_KEY'],
  mistral: ['MISTRAL_API_KEY'],
  zai: ['ZAI_API_KEY'],
  'zai-coding-cn': ['ZAI_CODING_CN_API_KEY', 'ZAI_API_KEY'],
  moonshot: ['MOONSHOT_API_KEY', 'KIMI_API_KEY'],
  minimax: ['MINIMAX_API_KEY'],
});

const EXTRA_DISCOVERY_ENV_KEYS = [
  'GOOGLE_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'OPENCODE_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'DEEPSEEK_API_KEY',
  'OPENROUTER_API_KEY',
  'XAI_API_KEY',
  'GROQ_API_KEY',
  'MISTRAL_API_KEY',
];

let versionMemo = new Map();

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

export function isLoopbackUrl(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr.trim()) return false;
  try {
    const parsed = new URL(urlStr.trim());
    const host = (parsed.hostname || '').toLowerCase();
    return (
      host === '127.0.0.1' ||
      host === 'localhost' ||
      host === '::1' ||
      host === '[::1]' ||
      host.endsWith('.localhost')
    );
  } catch {
    return false;
  }
}

export function resolveOpenCodeBinary() {
  const binEnvKey = Object.prototype.hasOwnProperty.call(process.env, 'AGY_RELAY_OPENCODE_BIN')
    ? 'AGY_RELAY_OPENCODE_BIN'
    : Object.prototype.hasOwnProperty.call(process.env, 'AGY_OPENCODE_BIN')
      ? 'AGY_OPENCODE_BIN'
      : null;
  if (binEnvKey) {
    const envBin = String(process.env[binEnvKey] || '').trim();
    if (!envBin || ['none', 'off', '0', 'false'].includes(envBin.toLowerCase())) {
      return null;
    }
    return isExecutableFile(envBin) ? envBin : null;
  }

  const defaultBin = join(homedir(), '.opencode', 'bin', 'opencode');
  if (isExecutableFile(defaultBin)) {
    return defaultBin;
  }

  const localBin = join(homedir(), '.local', 'bin', 'opencode');
  if (isExecutableFile(localBin)) {
    return localBin;
  }

  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, 'opencode');
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function resolveOpenCodeConfigDir() {
  return (
    process.env.AGY_RELAY_OPENCODE_CONFIG_DIR ||
    process.env.AGY_OPENCODE_CONFIG_DIR ||
    join(homedir(), '.config', 'opencode')
  );
}

export function resolveOpenCodeDataDir() {
  return (
    process.env.AGY_RELAY_OPENCODE_DATA_DIR ||
    process.env.AGY_OPENCODE_DATA_DIR ||
    join(homedir(), '.local', 'share', 'opencode')
  );
}

export function isOpenCodeModelId(modelId) {
  return typeof modelId === 'string' && modelId.startsWith(OPENCODE_ID_PREFIX);
}

export function parseOpenCodeModelId(modelId) {
  if (typeof modelId !== 'string') return null;
  const stripped = modelId.startsWith(OPENCODE_ID_PREFIX)
    ? modelId.slice(OPENCODE_ID_PREFIX.length)
    : modelId;
  const slashIdx = stripped.indexOf('/');
  if (slashIdx <= 0 || slashIdx >= stripped.length - 1) {
    return null;
  }
  return {
    provider: stripped.slice(0, slashIdx),
    rawModelId: stripped.slice(slashIdx + 1),
    canonicalId: `${OPENCODE_ID_PREFIX}${stripped}`,
    cliSpec: stripped,
  };
}

export function getProviderEnvKeys(provider) {
  if (!provider || typeof provider !== 'string') return [];
  const lower = provider.trim().toLowerCase();
  return PROVIDER_ENV_ALLOWLIST[lower] || [];
}

function buildDiscoveryEnv() {
  const isoRoot = join(tmpdir(), `agy-oc-disc-${process.pid}`);
  const isoCache = join(isoRoot, 'cache');
  const isoState = join(isoRoot, 'state');
  try {
    mkdirSync(isoCache, { recursive: true, mode: 0o700 });
    mkdirSync(isoState, { recursive: true, mode: 0o700 });
  } catch {
    // ignore
  }
  const env = {
    PATH: process.env.PATH || '/usr/bin:/bin:/usr/local/bin',
    HOME: process.env.HOME || homedir(),
    USER: process.env.USER || '',
    TMPDIR: process.env.TMPDIR || tmpdir(),
    XDG_CACHE_HOME: isoCache,
    XDG_STATE_HOME: isoState,
    XDG_CONFIG_HOME: dirname(resolve(resolveOpenCodeConfigDir())),
    XDG_DATA_HOME: dirname(resolve(resolveOpenCodeDataDir())),
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_FILEWATCHER_DISABLE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
  };
  for (const key of EXTRA_DISCOVERY_ENV_KEYS) {
    if (process.env[key] !== undefined && process.env[key] !== '') {
      env[key] = process.env[key];
    }
  }
  if (process.env.AGY_OPENCODE_CONFIG_DIR) {
    env.OPENCODE_CONFIG_DIR = process.env.AGY_OPENCODE_CONFIG_DIR;
  }
  return env;
}

export function readOpenCodeVersion(binary) {
  if (!binary) return null;
  const sig = `${binary}|${statSignature(binary)}`;
  if (versionMemo.has(sig)) {
    return versionMemo.get(sig);
  }
  try {
    const res = spawnSync(binary, ['--version'], {
      cwd: tmpdir(),
      env: buildDiscoveryEnv(),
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

function normalizeOpenCodeCost(rawCost) {
  const tier = Array.isArray(rawCost) ? rawCost[0] : rawCost;
  if (!tier || typeof tier !== 'object') return null;
  if (tier.input === undefined && tier.output === undefined) return null;
  return {
    input: Number(tier.input ?? 0),
    output: Number(tier.output ?? 0),
    cacheRead: Number(tier.cache?.read ?? tier.cacheRead ?? 0),
    cacheWrite: Number(tier.cache?.write ?? tier.cacheWrite ?? 0),
  };
}

function normalizeOpenCodeVariants(variants) {
  if (!Array.isArray(variants) || variants.length === 0) return [];
  const rawIds = [];
  const seen = new Set();
  for (const item of variants) {
    const id = typeof item === 'string' ? item.trim() : typeof item?.id === 'string' ? item.id.trim() : '';
    if (!id || id === 'none' || id === 'off' || seen.has(id)) continue;
    seen.add(id);
    rawIds.push(id);
  }
  const ordered = [];
  for (const level of CANONICAL_VARIANT_ORDER) {
    if (seen.has(level)) ordered.push(level);
  }
  for (const id of rawIds) {
    if (!ordered.includes(id)) ordered.push(id);
  }
  return ordered;
}

function normalizeOpenCodeApiModel(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.enabled === false || raw.status === 'deprecated') return null;
  if (raw.type && raw.type !== 'chat') return null;

  const provider = typeof raw.providerID === 'string' ? raw.providerID.trim() : '';
  const rawModelId =
    (typeof raw.id === 'string' && raw.id.trim()) ||
    (typeof raw.modelID === 'string' && raw.modelID.trim()) ||
    '';
  if (!provider || !rawModelId) return null;

  const cost = normalizeOpenCodeCost(raw.cost);
  const isFree =
    Boolean(cost && cost.input === 0 && cost.output === 0) ||
    (provider === 'opencode' && /(?:^big-pickle$|-free$)/i.test(rawModelId));
  const baseUrl =
    typeof raw.settings?.baseURL === 'string' && raw.settings.baseURL.trim()
      ? raw.settings.baseURL.trim()
      : null;

  return {
    id: `${OPENCODE_ID_PREFIX}${provider}/${rawModelId}`,
    rawModelId,
    harness: 'opencode',
    provider,
    channel: provider,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : rawModelId,
    contextWindow: typeof raw.limit?.context === 'number' ? raw.limit.context : null,
    maxTokens: typeof raw.limit?.output === 'number' ? raw.limit.output : null,
    cost,
    isFree,
    supportedLevels: normalizeOpenCodeVariants(raw.variants),
    baseUrl,
    isLocal: isLoopbackUrl(baseUrl),
    authType: provider === 'opencode' && isFree ? 'public' : 'stored',
  };
}

function parseOpenCodeModelsText(stdout) {
  const models = [];
  const seen = new Set();
  for (const line of String(stdout || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.includes(' ') || !trimmed.includes('/')) continue;
    const parsed = parseOpenCodeModelId(trimmed);
    if (!parsed || seen.has(parsed.canonicalId)) continue;
    seen.add(parsed.canonicalId);
    const isFree =
      parsed.provider === 'opencode' && /(?:^big-pickle$|-free$)/i.test(parsed.rawModelId);
    models.push({
      id: parsed.canonicalId,
      rawModelId: parsed.rawModelId,
      harness: 'opencode',
      provider: parsed.provider,
      channel: parsed.provider,
      name: parsed.rawModelId,
      contextWindow: null,
      maxTokens: null,
      cost: isFree ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } : null,
      isFree,
      supportedLevels: [],
      baseUrl: null,
      isLocal: parsed.provider === 'magpie',
      authType: parsed.provider === 'opencode' && isFree ? 'public' : 'stored',
    });
  }
  return models;
}

function queryOpenCodeModelsLive(binary) {
  const env = buildDiscoveryEnv();
  const apiRes = spawnSync(binary, ['api', '--standalone', 'GET', '/api/model'], {
    cwd: tmpdir(),
    env,
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 16 * 1024 * 1024,
  });

  if (apiRes.status === 0 && apiRes.stdout) {
    try {
      const parsed = JSON.parse(apiRes.stdout);
      const list = Array.isArray(parsed?.data) ? parsed.data : Array.isArray(parsed) ? parsed : null;
      if (list) {
        const models = [];
        const seen = new Set();
        for (const item of list) {
          const norm = normalizeOpenCodeApiModel(item);
          if (!norm || seen.has(norm.id)) continue;
          seen.add(norm.id);
          models.push(norm);
        }
        return { ok: true, models };
      }
    } catch {
      // fall through to `opencode models`
    }
  }

  const textRes = spawnSync(binary, ['models', '--standalone'], {
    cwd: tmpdir(),
    env,
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (textRes.status === 0 && textRes.stdout) {
    return { ok: true, models: parseOpenCodeModelsText(textRes.stdout) };
  }

  return { ok: false, models: [] };
}

function writeJsonAtomicSafe(filePath, data) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.oc-cache.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
  } catch {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
  }
}

export function getOpenCodeCatalogSignature() {
  const binary = resolveOpenCodeBinary();
  if (!binary) return 'opencode:missing';
  const cfgPath = join(resolveOpenCodeConfigDir(), 'opencode.json');
  const authPath = join(resolveOpenCodeDataDir(), 'auth.json');
  const envFlags = EXTRA_DISCOVERY_ENV_KEYS.map((k) => (process.env[k] ? '1' : '0')).join('');
  return createHash('sha1')
    .update(
      [
        binary,
        statSignature(binary),
        statSignature(cfgPath),
        statSignature(authPath),
        envFlags,
      ].join('|')
    )
    .digest('hex')
    .slice(0, 16);
}

export function loadOpenCodeCatalog({ configDir, force = false } = {}) {
  const binary = resolveOpenCodeBinary();
  if (!binary) {
    return {
      installed: false,
      binary: null,
      version: null,
      models: [],
      signature: 'opencode:missing',
    };
  }

  const signature = getOpenCodeCatalogSignature();
  const cachePath = configDir ? join(configDir, 'opencode-models-cache.json') : null;
  let staleCached = null;

  if (cachePath && existsSync(cachePath)) {
    try {
      const cached = JSON.parse(readFileSync(cachePath, 'utf8'));
      if (cached && Array.isArray(cached.models)) {
        staleCached = cached;
        const fresh =
          !force &&
          cached.signature === signature &&
          typeof cached.fetchedAt === 'number' &&
          Date.now() - cached.fetchedAt < OPENCODE_CACHE_TTL_MS;
        if (fresh) {
          return {
            installed: true,
            binary,
            version: cached.version || readOpenCodeVersion(binary),
            models: cached.models,
            signature,
          };
        }
      }
    } catch {
      // ignore corrupt cache
    }
  }

  const version = readOpenCodeVersion(binary);
  const live = queryOpenCodeModelsLive(binary);

  if (!live.ok) {
    // Preserve last known good snapshot on transient query failure instead of clobbering cache with []
    return {
      installed: true,
      binary,
      version: version || staleCached?.version || null,
      models: staleCached?.models || [],
      signature,
      stale: Boolean(staleCached),
      discoveryFailed: true,
    };
  }

  const models = live.models;
  if (cachePath) {
    writeJsonAtomicSafe(cachePath, {
      signature,
      version,
      fetchedAt: Date.now(),
      models,
    });
  }

  return {
    installed: true,
    binary,
    version,
    models,
    signature,
  };
}

export function discoverHostOpenCodeMcpNames(ocConfigDir = resolveOpenCodeConfigDir()) {
  const cfgPath = join(ocConfigDir, 'opencode.json');
  if (!existsSync(cfgPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
    const rawMcp = parsed?.mcp;
    if (!rawMcp || typeof rawMcp !== 'object' || Array.isArray(rawMcp)) return [];
    const target =
      rawMcp.servers && typeof rawMcp.servers === 'object' && !Array.isArray(rawMcp.servers)
        ? rawMcp.servers
        : rawMcp;
    return Object.keys(target).filter((k) => typeof k === 'string' && k.trim().length > 0);
  } catch {
    return [];
  }
}

export function buildOpenCodePermissions({
  tools = [],
  noTools = false,
  subagents = 'off',
  bridgeServerNames = [],
  allowWeb = true,
  webMode = 'auto',
} = {}) {
  const permission = {
    '*': 'deny',
    browser: 'deny',
  };

  if (noTools || !Array.isArray(tools) || tools.length === 0) {
    return permission;
  }

  const toolSet = new Set(tools.map((t) => String(t).trim().toLowerCase()));
  if (toolSet.has('read')) permission.read = 'allow';
  if (toolSet.has('grep')) permission.grep = 'allow';
  if (toolSet.has('find') || toolSet.has('glob')) permission.glob = 'allow';
  if (toolSet.has('ls') || toolSet.has('list')) permission.list = 'allow';
  if (toolSet.has('edit') || toolSet.has('write')) {
    permission.edit = 'allow';
    permission.write = 'allow';
  }
  if (toolSet.has('bash') || toolSet.has('shell')) {
    permission.bash = 'allow';
  }
  if (toolSet.has('edit') || toolSet.has('write') || toolSet.has('bash')) {
    permission.todowrite = 'allow';
    permission.todoread = 'allow';
  }
  if (subagents === 'self') {
    permission.task = 'allow';
  }
  if (allowWeb && webMode !== 'off') {
    if (bridgeServerNames.length > 0) {
      // Scope MCP tool permissions strictly to injected bridge servers (never blanket mcp*)
      for (const name of bridgeServerNames) {
        permission[`${name}*`] = 'allow';
        permission[`mcp_${name}*`] = 'allow';
      }
    }
    if (toolSet.has('bash') || toolSet.has('edit')) {
      // Allow built-in webfetch/websearch for worker preset alongside any bridged MCP servers
      permission.webfetch = 'allow';
      permission.websearch = 'allow';
    }
  } else {
    permission.webfetch = 'deny';
    permission.websearch = 'deny';
  }

  return permission;
}

export function buildOpenCodeRuntimeConfig({
  agentName = 'agy-worker',
  systemPrompt = '',
  tools = [],
  noTools = false,
  subagents = 'off',
  bridge = null,
  allowWeb = true,
  webMode = 'auto',
  resolvedSkillPaths = [],
  provider = null,
  baseUrl = null,
  ocConfigDir = resolveOpenCodeConfigDir(),
} = {}) {
  const mcp = {};

  // Explicitly disable every host-configured MCP server (e.g. magpie) so workers stay isolated
  const hostCfgPath = join(ocConfigDir, 'opencode.json');
  let hostMcpMap = {};
  if (existsSync(hostCfgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(hostCfgPath, 'utf8'));
      if (parsed?.mcp && typeof parsed.mcp === 'object') {
        hostMcpMap =
          parsed.mcp.servers && typeof parsed.mcp.servers === 'object'
            ? parsed.mcp.servers
            : parsed.mcp;
      }
    } catch {
      hostMcpMap = {};
    }
  }

  for (const [name, def] of Object.entries(hostMcpMap)) {
    if (!def || typeof def !== 'object') {
      mcp[name] = { enabled: false };
      continue;
    }
    const disabledEntry = { enabled: false };
    if (typeof def.type === 'string') disabledEntry.type = def.type;
    if (typeof def.url === 'string') disabledEntry.url = def.url;
    if (Array.isArray(def.command)) disabledEntry.command = def.command;
    mcp[name] = disabledEntry;
  }

  // Inject localhost MCP bridge servers (host-expanded credentials remain outside worker)
  const bridgeServerNames = [];
  if (bridge && bridge.mcpConfig?.mcpServers) {
    for (const [name, def] of Object.entries(bridge.mcpConfig.mcpServers)) {
      bridgeServerNames.push(name);
      mcp[name] = {
        type: 'remote',
        url: def.url,
        headers: def.headers || {},
        enabled: true,
      };
    }
  }

  const permission = buildOpenCodePermissions({
    tools,
    noTools,
    subagents,
    bridgeServerNames,
    allowWeb,
    webMode,
  });

  const agentDef = {
    mode: 'primary',
    permission,
  };
  if (typeof systemPrompt === 'string' && systemPrompt.trim()) {
    agentDef.prompt = systemPrompt.trim();
  }

  const config = {
    mcp,
    agent: {
      [agentName]: agentDef,
    },
  };

  if (Array.isArray(resolvedSkillPaths) && resolvedSkillPaths.length > 0) {
    config.instructions = resolvedSkillPaths;
  }

  if (typeof baseUrl === 'string' && baseUrl.trim() && provider) {
    config.provider = {
      [provider]: {
        options: {
          baseURL: baseUrl.trim(),
        },
      },
    };
  }

  return config;
}

export function buildOpenCodeEnv({
  baseEnv,
  dbPath,
  configPath,
  provider,
  allowContextFiles = false,
  sandbox = 'none',
  runtimeDir = null,
} = {}) {
  const env = { ...baseEnv };
  delete env.PI_CODING_AGENT_DIR;
  delete env.PWD;

  env.OPENCODE_DB = dbPath;
  env.OPENCODE_CONFIG = configPath;
  env.OPENCODE_DISABLE_AUTOUPDATE = '1';
  env.OPENCODE_FILEWATCHER_DISABLE = '1';
  env.OPENCODE_DISABLE_MODELS_FETCH = '1';

  if (process.env.AGY_OPENCODE_CONFIG_DIR) {
    env.OPENCODE_CONFIG_DIR = process.env.AGY_OPENCODE_CONFIG_DIR;
  }

  if (!allowContextFiles) {
    env.OPENCODE_DISABLE_PROJECT_CONFIG = '1';
    env.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT = '1';
    env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS = '1';
  }

  for (const key of getProviderEnvKeys(provider)) {
    if (process.env[key] !== undefined && process.env[key] !== '') {
      env[key] = process.env[key];
    }
  }

  if (sandbox === 'seatbelt' && runtimeDir) {
    const cacheDir = join(runtimeDir, 'xdg-cache');
    const stateDir = join(runtimeDir, 'xdg-state');
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    let realCache = cacheDir;
    let realState = stateDir;
    try {
      realCache = realpathSync(cacheDir);
    } catch {
      // ignore
    }
    try {
      realState = realpathSync(stateDir);
    } catch {
      // ignore
    }
    env.XDG_CACHE_HOME = realCache;
    env.XDG_STATE_HOME = realState;
    env.XDG_CONFIG_HOME = dirname(resolve(resolveOpenCodeConfigDir()));
    env.XDG_DATA_HOME = dirname(resolve(resolveOpenCodeDataDir()));
  }

  return env;
}

export function buildOpenCodeRunArgs({
  provider,
  rawModelId,
  thinking = null,
  agentName = 'agy-worker',
  sessionId = null,
  atFiles = [],
  title = null,
  prompt,
} = {}) {
  const modelSpec = thinking ? `${provider}/${rawModelId}#${thinking}` : `${provider}/${rawModelId}`;
  const args = [
    'run',
    '--standalone',
    '--archived',
    '--auto',
    '--format',
    'json',
    '--agent',
    agentName,
    '--model',
    modelSpec,
  ];
  if (sessionId) {
    args.push('-s', sessionId);
  }
  if (title) {
    args.push('--title', title);
  }
  if (Array.isArray(atFiles)) {
    for (const rawFile of atFiles) {
      if (typeof rawFile !== 'string' || !rawFile.trim()) continue;
      const clean = rawFile.trim().replace(/^@/, '');
      if (clean) {
        args.push('--file', clean);
      }
    }
  }
  args.push('--', prompt);
  return args;
}

export function parseOpenCodeEvent(event) {
  if (!event || typeof event !== 'object') return null;
  const sessionId = typeof event.sessionID === 'string' && event.sessionID ? event.sessionID : null;

  if (event.type === 'step_start') {
    return { kind: 'turn_start', sessionId };
  }

  if (event.type === 'text') {
    const text = typeof event.part?.text === 'string' ? event.part.text : '';
    const startMs = Number(event.part?.time?.start);
    const endMs = Number(event.part?.time?.end);
    const genSec =
      Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
        ? (endMs - startMs) / 1000
        : null;
    return { kind: 'text', sessionId, text, genSec };
  }

  if (event.type === 'reasoning') {
    return { kind: 'reasoning', sessionId };
  }

  if (event.type === 'tool_use') {
    const part = event.part || {};
    const state = part.state || {};
    const toolName = part.tool || 'tool';
    const status = state.status || 'completed';
    const isError = status === 'error' || Boolean(state.error);
    return {
      kind: 'tool_use',
      sessionId,
      toolName,
      args: state.input || {},
      isError,
      errorMessage: typeof state.error === 'string' ? state.error : null,
    };
  }

  if (event.type === 'step_finish') {
    const part = event.part || {};
    const tokens = part.tokens || {};
    const input = Number(tokens.input || 0);
    const cacheRead = Number(tokens.cache?.read || 0);
    const cacheWrite = Number(tokens.cache?.write || 0);
    const visibleOut = Number(tokens.output || 0);
    const reasoningOut = Number(tokens.reasoning || 0);
    const hasCost = typeof part.cost === 'number' && Number.isFinite(part.cost);
    const costUsd = hasCost ? part.cost : null;
    const reason = typeof part.reason === 'string' ? part.reason : 'stop';
    return {
      kind: 'turn_end',
      sessionId,
      stopReason: reason,
      usage: {
        input,
        cacheRead,
        cacheWrite,
        output: visibleOut + reasoningOut,
        reasoning: reasoningOut,
      },
      costUsd,
      costReported: hasCost,
    };
  }

  if (event.type === 'error') {
    const message =
      event.error?.data?.message ||
      event.error?.message ||
      event.message ||
      (typeof event.error === 'string' ? event.error : JSON.stringify(event));
    return { kind: 'error', sessionId, message };
  }

  return null;
}
