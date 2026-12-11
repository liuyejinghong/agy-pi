import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

export const WORKER_CHARTER = [
  'You are an execution worker operating inside a managed Agy Relay runtime.',
  'Follow these operating rules strictly:',
  '1. Read before editing. Inspect relevant files and existing conventions before making changes.',
  '2. Stay strictly inside the assigned Scope & Write Whitelist (if provided). Do not modify unrelated files or rewrite git history.',
  '3. Verify your work honestly. Run the requested verification command and report exact pass/fail output; never fabricate results.',
  '4. Stop and report clearly if you hit missing requirements, out-of-scope blockers, or two consecutive failed fix attempts.',
  '5. End with a concise summary: what changed, files touched, verification outcome, and any open risks.',
].join('\n');

export const RUNTIME_PRESETS = Object.freeze({
  'clean-room': Object.freeze({
    id: 'clean-room',
    label: 'Clean-Room',
    description:
      'Read-only, zero-network, isolated clean-room review or audit runtime with no workspace context leakage.',
    tools: Object.freeze(['read', 'grep', 'find', 'ls']),
    allowWeb: false,
    allowWrite: false,
    allowContextFiles: false,
    allowSkills: false,
    allowExtensions: false,
    defaultMaxTurns: 30,
    defaultSandbox: 'none',
    systemPromptAppendix: '',
  }),
  worker: Object.freeze({
    id: 'worker',
    label: 'Worker',
    description:
      'Resumable engineering worker with workspace tools, optional localhost web MCP bridge, and verification charter.',
    tools: Object.freeze(['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls']),
    allowWeb: true,
    allowWrite: true,
    allowContextFiles: true,
    allowSkills: true,
    allowExtensions: false,
    defaultMaxTurns: 40,
    defaultSandbox: 'none',
    systemPromptAppendix: WORKER_CHARTER,
  }),
});

export const OPTIONAL_CLI_TOOLS = Object.freeze(['rg', 'fd', 'sg', 'jq', 'git', 'gh']);

export function getPreset(name = 'worker') {
  const key = typeof name === 'string' ? name.trim().toLowerCase() : 'worker';
  const preset = RUNTIME_PRESETS[key];
  if (!preset) {
    throw new Error(
      `Unknown runtime preset "${name}". Expected one of: ${Object.keys(RUNTIME_PRESETS).join(', ')}.`
    );
  }
  return preset;
}

export function computeCompactionSettings(catalogModel) {
  const contextWindow =
    typeof catalogModel?.contextWindow === 'number' && catalogModel.contextWindow > 0
      ? catalogModel.contextWindow
      : 128000;
  const maxOut =
    typeof catalogModel?.maxTokens === 'number' && catalogModel.maxTokens > 0
      ? catalogModel.maxTokens
      : 16384;

  const reserveTokens = Math.max(
    8192,
    Math.min(maxOut + 8192, Math.floor(contextWindow * 0.25))
  );
  const keepRecentTokens = Math.max(8192, Math.min(48000, Math.floor(contextWindow * 0.3)));

  return {
    enabled: true,
    reserveTokens,
    keepRecentTokens,
  };
}

function isExecutableOnPath(binName, pathEnv) {
  for (const dir of String(pathEnv || '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, binName);
    try {
      const st = statSync(candidate);
      if (!st.isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      // continue
    }
  }
  return false;
}

export function resolveOptionalCliTools(pathEnv = process.env.PATH || '') {
  const available = [];
  const missing = [];
  for (const tool of OPTIONAL_CLI_TOOLS) {
    if (isExecutableOnPath(tool, pathEnv)) {
      available.push(tool);
    } else {
      missing.push(tool);
    }
  }
  return { available, missing };
}

export function getDefaultSkillSearchRoots() {
  const home = homedir();
  return [
    join(home, '.agents', 'skills'),
    join(home, '.gemini', 'config', 'skills'),
  ];
}

export function discoverAvailableSkills(extraDirs = []) {
  const roots = [...getDefaultSkillSearchRoots(), ...extraDirs];
  const found = [];
  const seen = new Set();

  for (const root of roots) {
    if (!root || !existsSync(root)) continue;
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const skillFile = join(root, entry.name, 'SKILL.md');
      if (existsSync(skillFile) && !seen.has(entry.name)) {
        seen.add(entry.name);
        found.push({ name: entry.name, path: skillFile });
      }
    }
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

export function resolveSkillPaths(skills = [], { extraDirs = [] } = {}) {
  if (!Array.isArray(skills) || skills.length === 0) return [];
  const roots = [...getDefaultSkillSearchRoots(), ...extraDirs];
  const resolved = [];
  const seen = new Set();

  for (const raw of skills) {
    if (typeof raw !== 'string') continue;
    const item = raw.trim();
    if (!item) continue;

    let candidate = null;
    if (item.includes('/') || item.endsWith('.md')) {
      const abs = resolve(item);
      if (existsSync(abs)) {
        const st = statSync(abs);
        if (st.isDirectory()) {
          const nested = join(abs, 'SKILL.md');
          if (existsSync(nested)) candidate = nested;
        } else {
          candidate = abs;
        }
      }
    } else {
      for (const root of roots) {
        const nested = join(root, item, 'SKILL.md');
        if (existsSync(nested)) {
          candidate = nested;
          break;
        }
      }
    }

    if (!candidate) {
      throw new Error(`Skill not found: "${item}".`);
    }
    if (!seen.has(candidate)) {
      seen.add(candidate);
      resolved.push(candidate);
    }
  }

  return resolved;
}

export function getPresetSummaries({ pathEnv = process.env.PATH || '' } = {}) {
  const cliTools = resolveOptionalCliTools(pathEnv);
  return Object.values(RUNTIME_PRESETS).map((preset) => ({
    id: preset.id,
    label: preset.label,
    description: preset.description,
    tools: [...preset.tools],
    allowWeb: preset.allowWeb,
    allowWrite: preset.allowWrite,
    allowContextFiles: preset.allowContextFiles,
    defaultMaxTurns: preset.defaultMaxTurns,
    optionalCliTools: cliTools.available,
  }));
}
