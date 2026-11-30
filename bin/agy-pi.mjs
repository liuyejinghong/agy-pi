#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import {
  applyProfileAction,
  getCatalogSnapshot,
  getFullState,
} from '../core/catalog.mjs';
import { runBenchMatrix, runPiTask } from '../core/runner.mjs';

const USAGE = `agy-pi - Clean-room Magpie Pi reviewer and benchmark runner

Usage:
  agy-pi status [--json]
  agy-pi ping [--model <id>] [--thinking <lv>] [--timeout-sec <n>] [--json]
  agy-pi review [--model <id>] [--thinking <lv>] [--prompt-file <path>] [--at <file>...] [--no-context-files] [--allow-images] [--cwd <dir>] [--timeout-sec <n>] [--json] [prompt]
  agy-pi exec --cwd <dir> [--model <id>] [--thinking <lv>] [--prompt-file <path>] [--timeout-sec <n>] [--tools <csv|none>] [--subagents off|self] [--sandbox none|seatbelt] [--deny-root <path>...] [--allow-read-file <path>...] [--base-url <url>] [--no-context-files|--context-files] [--allow-images] [--json] [prompt]
  agy-pi bench --task-dir <dir> [--bench-kind review|edit] [--models id1,id2|all-enabled] [--concurrency <n>] [--prompt-file <path>] [--context-files] [--timeout-sec <n>] [--json] [prompt]
  agy-pi config set-default <modelId> [--json]
  agy-pi config set-thinking <modelId> <level> [--json]
  agy-pi config enable <modelId> [--json]
  agy-pi config disable <modelId> [--json]
  agy-pi config set-roles <modelId> <role1,role2,...> [--json]
`;

function parseArgs(argv, { valueFlags = [], multiValueFlags = [], boolFlags = [] } = {}) {
  const valueSet = new Set(valueFlags);
  const multiSet = new Set(multiValueFlags);
  const boolSet = new Set(boolFlags);

  const opts = {};
  for (const flag of multiValueFlags) {
    opts[flag] = [];
  }
  const positionals = [];

  let i = 0;
  while (i < argv.length) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      const rawName = eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2);
      const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

      if (boolSet.has(rawName)) {
        opts[rawName] = inlineValue === undefined ? true : inlineValue !== 'false';
        i += 1;
        continue;
      }
      if (valueSet.has(rawName) || multiSet.has(rawName)) {
        let val = inlineValue;
        if (val === undefined) {
          i += 1;
          if (i >= argv.length) {
            throw new Error(`Missing value for --${rawName}`);
          }
          val = argv[i];
        }
        if (multiSet.has(rawName)) {
          opts[rawName].push(val);
        } else {
          opts[rawName] = val;
        }
        i += 1;
        continue;
      }
      throw new Error(`Unknown option: --${rawName}`);
    }
    positionals.push(token);
    i += 1;
  }

  return { opts, positionals };
}

function parsePositiveNumber(raw, flagName) {
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`--${flagName} must be a positive number, got "${raw}"`);
  }
  return num;
}

async function readStdinIfPiped() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function resolvePromptText(opts, positionals) {
  if (opts['prompt-file']) {
    return readFileSync(opts['prompt-file'], 'utf8').trim();
  }
  if (positionals.length > 0) {
    return positionals.join(' ').trim();
  }
  return await readStdinIfPiped();
}

function formatContext(ctx) {
  if (!ctx) return '-';
  if (ctx >= 1000) return `${Math.round(ctx / 1000)}K`;
  return String(ctx);
}

function formatStatusText(state) {
  const lines = [];
  const piLine = state.pi.installed
    ? `${state.pi.binary} (v${state.pi.version || 'unknown'})`
    : 'not installed';
  const gwLine = state.gateway.online
    ? `online (${state.gateway.host}:${state.gateway.port}, ${state.gateway.latencyMs}ms)`
    : `offline (${state.gateway.host}:${state.gateway.port}, ${state.gateway.error || 'unreachable'})`;

  lines.push(`Pi:      ${piLine}`);
  lines.push(`Gateway: ${gwLine}`);
  lines.push(`Default: ${state.defaultReviewer || '(none)'}`);
  lines.push(`Test:    ${state.testModel || '(none)'}`);
  lines.push('');

  const enabled = state.models.filter((m) => m.enabled);
  const disabled = state.models.filter((m) => !m.enabled);

  lines.push(`Enabled models (${enabled.length}):`);
  if (enabled.length === 0) {
    lines.push('  (none)');
  } else {
    for (const m of enabled) {
      const badge = m.isDefault ? ' [default]' : '';
      const freeBadge = m.isFree ? ' [free]' : '';
      const roles = m.roles.length ? ` roles=[${m.roles.join(', ')}]` : '';
      lines.push(
        `  - ${m.id}${badge}${freeBadge} | ctx=${formatContext(m.contextWindow)} | thinking=${m.effectiveThinking || 'none'}${roles}`
      );
    }
  }
  lines.push(`Other Magpie models: ${disabled.length}`);
  return lines.join('\n');
}

async function cmdStatus(argv) {
  const { opts } = parseArgs(argv, { boolFlags: ['json', 'help'] });
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const state = await getFullState({ force: true });
  if (opts.json) {
    process.stdout.write(JSON.stringify(state, null, 2) + '\n');
  } else {
    process.stdout.write(formatStatusText(state) + '\n');
  }
  return 0;
}

async function cmdPing(argv) {
  const { opts } = parseArgs(argv, {
    valueFlags: ['model', 'thinking', 'timeout-sec'],
    boolFlags: ['json', 'help'],
  });
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const timeoutSec = parsePositiveNumber(opts['timeout-sec'], 'timeout-sec') ?? 45;
  const result = await runPiTask({
    mode: 'ping',
    modelId: opts.model,
    thinking: opts.thinking,
    timeoutSec,
  });
  if (opts.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    process.stdout.write(
      `OK ${result.actualModel} (${result.actualThinking || 'none'}) | ${result.durationMs}ms | $${result.costUsd} | ${result.finalText}\n`
    );
  }
  return 0;
}

async function cmdReview(argv) {
  const { opts, positionals } = parseArgs(argv, {
    valueFlags: ['model', 'thinking', 'prompt-file', 'cwd', 'timeout-sec'],
    multiValueFlags: ['at'],
    boolFlags: ['no-context-files', 'allow-images', 'json', 'help'],
  });
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const prompt = await resolvePromptText(opts, positionals);
  if (!prompt) {
    throw new Error('review requires a prompt argument, --prompt-file, or stdin.');
  }

  const timeoutSec = parsePositiveNumber(opts['timeout-sec'], 'timeout-sec') ?? 300;
  const result = await runPiTask({
    mode: 'review',
    modelId: opts.model,
    thinking: opts.thinking,
    prompt,
    cwd: opts.cwd,
    atFiles: opts.at,
    allowContextFiles: opts['no-context-files'] ? false : undefined,
    allowImages: Boolean(opts['allow-images']),
    timeoutSec,
  });

  if (opts.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    process.stdout.write(`${result.finalText}\n`);
    process.stderr.write(
      `[agy-pi] model=${result.actualModel} thinking=${result.actualThinking || 'none'} turns=${result.turns} peakCtx=${result.peakContextTokens} cost=$${result.costUsd} duration=${result.durationMs}ms\n`
    );
  }
  return 0;
}

async function cmdExec(argv) {
  const { opts, positionals } = parseArgs(argv, {
    valueFlags: [
      'model',
      'thinking',
      'cwd',
      'prompt-file',
      'timeout-sec',
      'tools',
      'subagents',
      'sandbox',
      'base-url',
    ],
    multiValueFlags: ['deny-root', 'allow-read-file'],
    boolFlags: ['no-context-files', 'context-files', 'allow-images', 'json', 'help'],
  });
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  if (!opts.cwd) {
    throw new Error('exec requires --cwd <dir>.');
  }

  const prompt = await resolvePromptText(opts, positionals);
  if (!prompt) {
    throw new Error('exec requires a prompt argument, --prompt-file, or stdin.');
  }

  const timeoutSec = parsePositiveNumber(opts['timeout-sec'], 'timeout-sec') ?? 300;
  const allowContextFiles = Boolean(opts['context-files']) && !opts['no-context-files'];

  const result = await runPiTask({
    mode: 'exec',
    modelId: opts.model,
    thinking: opts.thinking,
    prompt,
    cwd: opts.cwd,
    tools: opts.tools,
    subagents: opts.subagents || 'off',
    sandbox: opts.sandbox || 'none',
    denyRoots: opts['deny-root'],
    allowReadFiles: opts['allow-read-file'],
    baseUrl: opts['base-url'],
    allowContextFiles,
    allowImages: Boolean(opts['allow-images']),
    timeoutSec,
  });

  if (opts.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    process.stdout.write(`${result.finalText}\n`);
    process.stderr.write(
      `[agy-pi] model=${result.actualModel} thinking=${result.actualThinking || 'none'} turns=${result.turns} peakCtx=${result.peakContextTokens} cost=$${result.costUsd} duration=${result.durationMs}ms\n`
    );
  }
  return 0;
}

async function cmdBench(argv) {
  const { opts, positionals } = parseArgs(argv, {
    valueFlags: ['task-dir', 'bench-kind', 'models', 'concurrency', 'prompt-file', 'timeout-sec'],
    boolFlags: ['context-files', 'json', 'help'],
  });
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const taskDir = opts['task-dir'];
  if (!taskDir) {
    throw new Error('bench requires --task-dir <dir>.');
  }

  const benchKind = opts['bench-kind'] || 'review';
  const prompt = await resolvePromptText(opts, positionals);
  if (!prompt) {
    throw new Error('bench requires a prompt argument, --prompt-file, or stdin.');
  }

  let modelIds;
  const modelsArg = opts.models || 'all-enabled';
  if (modelsArg === 'all-enabled') {
    const snap = getCatalogSnapshot({ force: true });
    modelIds = snap.models.filter((m) => m.enabled).map((m) => m.id);
    if (modelIds.length === 0) {
      throw new Error('No enabled models found for --models all-enabled.');
    }
  } else {
    modelIds = modelsArg
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (modelIds.length === 0) {
      throw new Error('--models must contain at least one model ID or "all-enabled".');
    }
  }

  const concurrency = parsePositiveNumber(opts.concurrency, 'concurrency') ?? 3;
  const timeoutSec = parsePositiveNumber(opts['timeout-sec'], 'timeout-sec') ?? 600;

  const results = await runBenchMatrix({
    taskDir,
    benchKind,
    modelIds,
    concurrency,
    prompt,
    allowContextFiles: Boolean(opts['context-files']),
    timeoutSec,
  });

  if (opts.json) {
    process.stdout.write(JSON.stringify({ ok: results.some((r) => r.ok), taskDir, benchKind, results }, null, 2) + '\n');
  } else {
    for (const r of results) {
      const header = r.ok
        ? `=== ${r.actualModel} (${r.actualThinking || 'none'}) | turns=${r.turns} | peakCtx=${r.peakContextTokens} | $${r.costUsd} | ${r.durationMs}ms ===`
        : `=== ${r.requestedModel} | FAILED: ${r.error} ===`;
      process.stdout.write(`${header}\n`);
      if (r.finalText) {
        process.stdout.write(`${r.finalText}\n`);
      }
      if (r.diff) {
        process.stdout.write(`--- diff ---\n${r.diff}\n`);
      }
      process.stdout.write('\n');
    }
  }

  return results.every((r) => !r.ok) ? 1 : 0;
}

async function cmdConfig(argv) {
  const { opts, positionals } = parseArgs(argv, { boolFlags: ['json', 'help'] });
  if (opts.help || positionals.length === 0) {
    process.stdout.write(USAGE);
    return 0;
  }

  const [sub, modelId, ...rest] = positionals;
  let snapshot;

  switch (sub) {
    case 'set-default':
      if (!modelId) throw new Error('Usage: agy-pi config set-default <modelId>');
      snapshot = applyProfileAction({ action: 'setDefault', modelId });
      break;
    case 'set-thinking': {
      const level = rest[0];
      if (!modelId || !level) {
        throw new Error('Usage: agy-pi config set-thinking <modelId> <level>');
      }
      snapshot = applyProfileAction({ action: 'setThinking', modelId, thinking: level });
      break;
    }
    case 'enable':
      if (!modelId) throw new Error('Usage: agy-pi config enable <modelId>');
      snapshot = applyProfileAction({ action: 'setEnabled', modelId, enabled: true });
      break;
    case 'disable':
      if (!modelId) throw new Error('Usage: agy-pi config disable <modelId>');
      snapshot = applyProfileAction({ action: 'setEnabled', modelId, enabled: false });
      break;
    case 'set-roles': {
      if (!modelId) throw new Error('Usage: agy-pi config set-roles <modelId> <role1,role2,...>');
      const roles = rest
        .flatMap((part) => part.split(','))
        .map((s) => s.trim())
        .filter(Boolean);
      snapshot = applyProfileAction({ action: 'setRoles', modelId, roles });
      break;
    }
    default:
      throw new Error(`Unknown config subcommand: ${sub}`);
  }

  if (opts.json) {
    process.stdout.write(JSON.stringify({ ok: true, ...snapshot }, null, 2) + '\n');
  } else {
    const model = snapshot.models.find((m) => m.id === modelId);
    process.stdout.write(
      `Updated ${modelId}: enabled=${model?.enabled ?? false} thinking=${model?.effectiveThinking || 'none'} defaultReviewer=${snapshot.defaultReviewer || '(none)'} roles=[${(model?.roles || []).join(', ')}]\n`
    );
  }
  return 0;
}

async function main() {
  const argv = process.argv.slice(2);
  const wantJson = argv.includes('--json');

  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    process.stdout.write(USAGE);
    process.exit(0);
  }

  const [cmd, ...rest] = argv;
  try {
    let code = 0;
    switch (cmd) {
      case 'status':
        code = await cmdStatus(rest);
        break;
      case 'ping':
        code = await cmdPing(rest);
        break;
      case 'review':
        code = await cmdReview(rest);
        break;
      case 'exec':
        code = await cmdExec(rest);
        break;
      case 'bench':
        code = await cmdBench(rest);
        break;
      case 'config':
        code = await cmdConfig(rest);
        break;
      default:
        throw new Error(`Unknown command: ${cmd}\n\n${USAGE}`);
    }
    process.exit(code);
  } catch (err) {
    const message = err?.message || String(err);
    if (wantJson) {
      process.stdout.write(
        JSON.stringify({ ...(err?.result || {}), ok: false, error: message }) + '\n'
      );
    } else {
      process.stderr.write(`Error: ${message}\n`);
    }
    process.exit(1);
  }
}

main();
