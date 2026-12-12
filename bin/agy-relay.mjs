#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import {
  applyProfileAction,
  getCatalogSnapshot,
  getFullState,
} from '../core/catalog.mjs';
import { normalizeHarnessName } from '../core/harnesses/index.mjs';
import { runZCodeLogin } from '../core/harnesses/zcode.mjs';
import {
  closeJob,
  gcJobs,
  listJobs,
  readJobDetail,
  stopJob,
} from '../core/jobs.mjs';
import { inspectDataRootState, migrateLegacyDataDir } from '../core/migrate.mjs';
import { runBenchMatrix, runPiTask } from '../core/runner.mjs';
import { runWorkerTask } from '../core/worker.mjs';

const USAGE = `agy-relay - Clean-room multi-harness (Pi + OpenCode + ZCode + Codex) reviewer, benchmark runner, and resumable Worker runtime

Usage:
  agy-relay status [--harness pi|opencode|zcode|codex] [--json]
  agy-relay ping [--harness pi|opencode|zcode|codex] [--model <id>] [--thinking <lv>] [--timeout-sec <n>] [--json]
  agy-relay review [--harness pi|opencode|zcode|codex] [--model <id>] [--thinking <lv>] [--prompt-file <path>] [--at <file>...] [--no-context-files] [--allow-images] [--cwd <dir>] [--timeout-sec <n|0|none>] [--json] [prompt]
  agy-relay exec --cwd <dir> [--harness pi|opencode|zcode|codex] [--model <id>] [--thinking <lv>] [--prompt-file <path>] [--timeout-sec <n|0|none>] [--tools <csv|none>] [--subagents off|self] [--sandbox none|seatbelt] [--deny-root <path>...] [--allow-read-file <path>...] [--base-url <url>] [--no-context-files|--context-files] [--allow-images] [--json] [prompt]
  agy-relay bench --task-dir <dir> [--bench-kind review|edit] [--harness pi|opencode|zcode|codex] [--models id1,id2|all-enabled] [--concurrency <n>] [--prompt-file <path>] [--context-files] [--timeout-sec <n|0|none>] [--json] [prompt]
  agy-relay worker run --cwd <dir> [--preset worker|clean-room] [--harness pi|opencode|zcode|codex] [--model <id>] [--thinking <lv>] [--title <text>] [--allow-write <glob>...] [--verify <cmd>] [--web auto|on|off] [--mcp <name1,name2>] [--skill <name|path>...] [--subagents off|self] [--sandbox none|seatbelt] [--deny-root <path>...] [--allow-read-file <path>...] [--base-url <url>] [--max-turns <n>] [--timeout-sec <n|0|none>] [--prompt-file <path>] [--allow-images] [--json] [prompt]
  agy-relay worker resume <jobId> [--verify <cmd>] [--max-turns <n>] [--timeout-sec <n|0|none>] [--prompt-file <path>] [--json] [prompt]
  agy-relay worker status [<jobId>] [--all] [--json]
  agy-relay worker diff <jobId> [--json]
  agy-relay worker stop <jobId> [--json]
  agy-relay worker close <jobId> [--force] [--json]
  agy-relay worker gc [--ttl-hours <n>] [--max-mb <n>] [--dry-run] [--json]
  agy-relay config set-default <modelId> [--json]
  agy-relay config set-default-worker <modelId> [--json]
  agy-relay config set-thinking <modelId> <level> [--json]
  agy-relay config enable <modelId> [--json]
  agy-relay config disable <modelId> [--json]
  agy-relay config set-roles <modelId> <role1,role2,...> [--json]
  agy-relay config hide-provider <harness>/<provider> [--json]
  agy-relay config unhide-provider <harness>/<provider> [--json]
  agy-relay zcode-login [bigmodel|zai]
  agy-relay migrate-data [--dry-run] [--json]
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

function parseTimeoutSec(raw, flagName = 'timeout-sec') {
  if (raw === undefined) return undefined;
  const trimmed = String(raw).trim().toLowerCase();
  if (trimmed === '0' || trimmed === 'none' || trimmed === 'off') {
    return 0;
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`--${flagName} must be a non-negative number or "none"/"off", got "${raw}"`);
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

function formatStatusText(state, { harnessFilter = null } = {}) {
  const lines = [];
  const piLine = state.pi.installed
    ? `${state.pi.binary} (v${state.pi.version || 'unknown'})`
    : 'not installed';
  const ocLine = state.opencode?.installed
    ? `${state.opencode.binary} (v${state.opencode.version || 'unknown'})`
    : 'not installed';
  const zcLine = state.zcode?.installed
    ? `${state.zcode.binary} (cli v${state.zcode.version || 'unknown'}${state.zcode.appVersion ? `, app v${state.zcode.appVersion}` : ''})`
    : 'not installed';
  const cxLine = state.codex?.installed
    ? `${state.codex.binary} (v${state.codex.version || 'unknown'})`
    : 'not installed';
  const gwLine = state.gateway.online
    ? `online (${state.gateway.host}:${state.gateway.port}, ${state.gateway.latencyMs}ms)`
    : `offline (${state.gateway.host}:${state.gateway.port}, ${state.gateway.error || 'unreachable'})`;

  lines.push(`Pi:       ${piLine}`);
  lines.push(`OpenCode: ${ocLine}`);
  lines.push(`ZCode:    ${zcLine}`);
  lines.push(`Codex:    ${cxLine}`);
  lines.push(`Gateway:  ${gwLine}`);
  lines.push(`Reviewer: ${state.defaultReviewer || '(none)'}`);
  lines.push(`Worker:   ${state.defaultWorker || '(none)'}`);
  lines.push(`Test:     ${state.testModel || '(none)'}`);
  const rootInfo = inspectDataRootState();
  if (rootInfo.mode === 'legacy') {
    lines.push(
      `Data Dir: ${rootInfo.activeDir} (legacy; run "agy-relay migrate-data" when idle to move to ${rootInfo.relayDir})`
    );
  } else if (rootInfo.mode === 'conflict') {
    lines.push(
      `Data Dir: ${rootInfo.activeDir} (WARNING: legacy ${rootInfo.legacyDir} also has data; reconcile manually)`
    );
  }
  lines.push('');

  const scopedModels = harnessFilter
    ? state.models.filter((m) => m.harness === harnessFilter)
    : state.models;
  const enabled = scopedModels.filter((m) => m.enabled);
  const disabled = scopedModels.filter((m) => !m.enabled);

  lines.push(`Enabled models (${enabled.length}):`);
  if (enabled.length === 0) {
    lines.push('  (none)');
  } else {
    for (const m of enabled) {
      const badge = m.isDefault ? ' [reviewer]' : '';
      const workerBadge = m.isDefaultWorker ? ' [worker]' : '';
      const freeBadge = m.isFree ? ' [free]' : '';
      const loginBadge = m.authHint ? ` [${m.authHint}]` : '';
      const harnessTag = `[${m.harness}/${m.provider}]`;
      const roles = m.roles.length ? ` roles=[${m.roles.join(', ')}]` : '';
      lines.push(
        `  - ${m.id} ${harnessTag}${badge}${workerBadge}${freeBadge}${loginBadge} | ctx=${formatContext(m.contextWindow)} | thinking=${m.effectiveThinking || 'none'}${roles}`
      );
    }
  }

  const visibleDisabled = disabled.filter(
    (m) => !m.isMirror && !m.providerHidden && m.ready !== false
  );
  const foldedCount = disabled.length - visibleDisabled.length;
  const groupCounts = new Map();
  for (const m of visibleDisabled) {
    const key = `${m.harness}/${m.provider}`;
    groupCounts.set(key, (groupCounts.get(key) || 0) + 1);
  }
  const groupSummary = Array.from(groupCounts.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, n]) => `${k}=${n}`)
    .join(', ');
  const foldedNote = foldedCount > 0 ? ` (+${foldedCount} folded mirrors/unready/hidden)` : '';
  lines.push(
    `Other available models: ${visibleDisabled.length}${foldedNote}${groupSummary ? ` (${groupSummary})` : ''}`
  );
  return lines.join('\n');
}

async function cmdStatus(argv) {
  const { opts } = parseArgs(argv, { valueFlags: ['harness'], boolFlags: ['json', 'help'] });
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const harnessFilter = normalizeHarnessName(opts.harness);
  const state = await getFullState({ force: true, refreshOpenCode: true });
  if (opts.json) {
    const output = harnessFilter
      ? { ...state, models: state.models.filter((m) => m.harness === harnessFilter) }
      : state;
    process.stdout.write(JSON.stringify(output, null, 2) + '\n');
  } else {
    process.stdout.write(formatStatusText(state, { harnessFilter }) + '\n');
  }
  return 0;
}

async function cmdPing(argv) {
  const { opts } = parseArgs(argv, {
    valueFlags: ['harness', 'model', 'thinking', 'timeout-sec'],
    boolFlags: ['json', 'help'],
  });
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const timeoutSec = parsePositiveNumber(opts['timeout-sec'], 'timeout-sec') ?? 45;
  const result = await runPiTask({
    mode: 'ping',
    harness: opts.harness,
    modelId: opts.model,
    thinking: opts.thinking,
    timeoutSec,
  });
  if (opts.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    process.stdout.write(
      `OK [${result.harness}] ${result.actualModel} (${result.actualThinking || 'none'}) | ${result.durationMs}ms | $${result.costUsd} | ${result.finalText}\n`
    );
  }
  return 0;
}

async function cmdReview(argv) {
  const { opts, positionals } = parseArgs(argv, {
    valueFlags: ['harness', 'model', 'thinking', 'prompt-file', 'cwd', 'timeout-sec'],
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

  const timeoutSec = parseTimeoutSec(opts['timeout-sec'], 'timeout-sec') ?? 0;
  const result = await runPiTask({
    mode: 'review',
    harness: opts.harness,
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
      `[agy-relay] harness=${result.harness} model=${result.actualModel} thinking=${result.actualThinking || 'none'} turns=${result.turns} peakCtx=${result.peakContextTokens} freshIn=${result.freshInputTokens} cacheRead=${result.cacheReadTokens} compactions=${result.compactions} cost=$${result.costUsd} duration=${result.durationMs}ms\n`
    );
  }
  return 0;
}

async function cmdExec(argv) {
  const { opts, positionals } = parseArgs(argv, {
    valueFlags: [
      'harness',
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

  const timeoutSec = parseTimeoutSec(opts['timeout-sec'], 'timeout-sec') ?? 0;
  const allowContextFiles = Boolean(opts['context-files']) && !opts['no-context-files'];

  const result = await runPiTask({
    mode: 'exec',
    harness: opts.harness,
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
      `[agy-relay] harness=${result.harness} model=${result.actualModel} thinking=${result.actualThinking || 'none'} turns=${result.turns} peakCtx=${result.peakContextTokens} freshIn=${result.freshInputTokens} cacheRead=${result.cacheReadTokens} compactions=${result.compactions} cost=$${result.costUsd} duration=${result.durationMs}ms\n`
    );
  }
  return 0;
}

async function cmdBench(argv) {
  const { opts, positionals } = parseArgs(argv, {
    valueFlags: [
      'task-dir',
      'bench-kind',
      'harness',
      'models',
      'concurrency',
      'prompt-file',
      'timeout-sec',
    ],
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
    const harnessFilter = opts.harness ? String(opts.harness).trim().toLowerCase() : null;
    modelIds = snap.models
      .filter((m) => m.enabled && (!harnessFilter || m.harness === harnessFilter))
      .map((m) => m.id);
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
  const timeoutSec = parseTimeoutSec(opts['timeout-sec'], 'timeout-sec') ?? 0;

  const results = await runBenchMatrix({
    taskDir,
    benchKind,
    harness: opts.harness,
    modelIds,
    concurrency,
    prompt,
    allowContextFiles: Boolean(opts['context-files']),
    timeoutSec,
  });

  const failedModels = results
    .filter((r) => !r.ok)
    .map((r) => ({ model: r.requestedModel, error: r.error || 'unknown error' }));

  if (opts.json) {
    process.stdout.write(
      JSON.stringify(
        {
          ok: results.some((r) => r.ok),
          allOk: failedModels.length === 0,
          failedModels,
          taskDir,
          benchKind,
          results,
        },
        null,
        2
      ) + '\n'
    );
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
    if (failedModels.length > 0) {
      process.stderr.write(
        `[agy-relay] WARNING: failed/absent bench models (${failedModels.length}/${results.length}): ${failedModels.map((f) => `${f.model} (${f.error})`).join('; ')}\n`
      );
    }
  }

  return results.every((r) => !r.ok) ? 1 : 0;
}

async function cmdWorker(argv) {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    process.stdout.write(USAGE);
    return 0;
  }

  const [sub, ...rest] = argv;
  switch (sub) {
    case 'run': {
      const { opts, positionals } = parseArgs(rest, {
        valueFlags: [
          'cwd',
          'preset',
          'harness',
          'model',
          'thinking',
          'title',
          'verify',
          'web',
          'mcp',
          'subagents',
          'sandbox',
          'base-url',
          'max-turns',
          'timeout-sec',
          'prompt-file',
        ],
        multiValueFlags: ['allow-write', 'skill', 'deny-root', 'allow-read-file'],
        boolFlags: ['allow-images', 'json', 'help'],
      });
      if (opts.help) {
        process.stdout.write(USAGE);
        return 0;
      }
      if (!opts.cwd) {
        throw new Error('worker run requires --cwd <dir>.');
      }
      const prompt = await resolvePromptText(opts, positionals);
      if (!prompt) {
        throw new Error('worker run requires a prompt argument, --prompt-file, or stdin.');
      }
      const mcpServers = opts.mcp
        ? opts.mcp
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : null;
      const maxTurns = parsePositiveNumber(opts['max-turns'], 'max-turns');
      const timeoutSec = parseTimeoutSec(opts['timeout-sec'], 'timeout-sec') ?? 0;

      const result = await runWorkerTask({
        action: 'run',
        cwd: opts.cwd,
        preset: opts.preset || 'worker',
        harness: opts.harness,
        modelId: opts.model,
        thinking: opts.thinking,
        title: opts.title,
        prompt,
        allowWrite: opts['allow-write'],
        verifyCmd: opts.verify,
        web: opts.web || 'auto',
        mcpServers,
        skills: opts.skill,
        subagents: opts.subagents || 'off',
        sandbox: opts.sandbox || 'none',
        denyRoots: opts['deny-root'],
        allowReadFiles: opts['allow-read-file'],
        baseUrl: opts['base-url'],
        maxTurns,
        timeoutSec,
        allowImages: Boolean(opts['allow-images']),
      });

      if (opts.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      } else {
        process.stdout.write(`${result.finalText}\n`);
        process.stderr.write(
          `[agy-relay worker] job=${result.jobId} harness=${result.harness} status=${result.status} model=${result.actualModel} turns=${result.turns} cost=$${result.costUsd} duration=${result.durationMs}ms\n`
        );
      }
      return 0;
    }

    case 'resume': {
      const { opts, positionals } = parseArgs(rest, {
        valueFlags: ['verify', 'max-turns', 'timeout-sec', 'prompt-file'],
        boolFlags: ['json', 'help'],
      });
      if (opts.help) {
        process.stdout.write(USAGE);
        return 0;
      }
      const [jobId, ...promptPositionals] = positionals;
      if (!jobId) {
        throw new Error('worker resume requires explicit <jobId>.');
      }
      const prompt = await resolvePromptText(opts, promptPositionals);
      if (!prompt) {
        throw new Error('worker resume requires a prompt argument, --prompt-file, or stdin.');
      }
      const maxTurns = parsePositiveNumber(opts['max-turns'], 'max-turns');
      const timeoutSec = parseTimeoutSec(opts['timeout-sec'], 'timeout-sec') ?? 0;

      const result = await runWorkerTask({
        action: 'resume',
        jobId,
        prompt,
        verifyCmd: opts.verify,
        maxTurns,
        timeoutSec,
      });

      if (opts.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      } else {
        process.stdout.write(`${result.finalText}\n`);
        process.stderr.write(
          `[agy-relay worker] job=${result.jobId} runSeq=${result.runSeq} status=${result.status} turns=${result.turns} cost=$${result.costUsd} duration=${result.durationMs}ms\n`
        );
      }
      return 0;
    }

    case 'status': {
      const { opts, positionals } = parseArgs(rest, {
        boolFlags: ['all', 'json', 'help'],
      });
      if (opts.help) {
        process.stdout.write(USAGE);
        return 0;
      }
      const targetJobId = positionals[0];
      if (targetJobId) {
        const detail = readJobDetail(targetJobId);
        if (opts.json) {
          process.stdout.write(JSON.stringify(detail, null, 2) + '\n');
        } else {
          const tel = detail.state.telemetry || {};
          process.stdout.write(
            [
              `Job:    ${detail.jobId} (${detail.effectiveStatus})`,
              `Title:  ${detail.state.title || detail.jobId}`,
              `Model:  ${detail.state.model || 'unknown'} | Harness: ${detail.state.harness || detail.meta?.harness || 'pi'} | Preset: ${detail.state.preset || 'worker'}`,
              `CWD:    ${detail.state.cwd || '-'}`,
              `Turns:  ${tel.turns || 0} | Cost: $${tel.costUsd || 0} | Cache: ${tel.cacheHitRate !== null && tel.cacheHitRate !== undefined ? Math.round(tel.cacheHitRate * 100) + '%' : '-'} | Speed: ${tel.tokPerSec ? tel.tokPerSec + ' tok/s' : '-'}`,
              detail.state.lastError ? `Error:  ${detail.state.lastError}` : null,
            ]
              .filter(Boolean)
              .join('\n') + '\n'
          );
        }
        return 0;
      }

      const listed = listJobs({ includeClosed: Boolean(opts.all) });
      if (opts.json) {
        process.stdout.write(JSON.stringify(listed, null, 2) + '\n');
      } else if (listed.jobs.length === 0) {
        process.stdout.write('No worker jobs found.\n');
      } else {
        for (const j of listed.jobs) {
          const tel = j.telemetry || {};
          process.stdout.write(
            `${j.jobId} | ${j.effectiveStatus.padEnd(9)} | ${(j.harness || 'pi').padEnd(8)} | ${j.model || '-'} | turns=${tel.turns || 0} | $${tel.costUsd || 0} | ${j.title}\n`
          );
        }
      }
      return 0;
    }

    case 'diff': {
      const { opts, positionals } = parseArgs(rest, { boolFlags: ['json', 'help'] });
      if (opts.help) {
        process.stdout.write(USAGE);
        return 0;
      }
      const jobId = positionals[0];
      if (!jobId) throw new Error('worker diff requires <jobId>.');
      const detail = readJobDetail(jobId);
      const diff = detail.diff || {
        files: [],
        patch: '',
        summary: { filesChanged: 0, insertions: 0, deletions: 0 },
      };
      if (opts.json) {
        process.stdout.write(JSON.stringify({ jobId, ...diff }, null, 2) + '\n');
      } else if (!diff.patch) {
        process.stdout.write(`No diff recorded for ${jobId}.\n`);
      } else {
        process.stdout.write(`${diff.patch}\n`);
      }
      return 0;
    }

    case 'stop': {
      const { opts, positionals } = parseArgs(rest, { boolFlags: ['json', 'help'] });
      if (opts.help) {
        process.stdout.write(USAGE);
        return 0;
      }
      const jobId = positionals[0];
      if (!jobId) throw new Error('worker stop requires <jobId>.');
      const res = stopJob(jobId);
      if (opts.json) {
        process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      } else {
        process.stdout.write(`Stopped ${res.jobId} (status=${res.status}, signaled=${res.signaled})\n`);
      }
      return 0;
    }

    case 'close': {
      const { opts, positionals } = parseArgs(rest, { boolFlags: ['force', 'json', 'help'] });
      if (opts.help) {
        process.stdout.write(USAGE);
        return 0;
      }
      const jobId = positionals[0];
      if (!jobId) throw new Error('worker close requires <jobId>.');
      const res = closeJob(jobId, { force: Boolean(opts.force) });
      if (opts.json) {
        process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      } else {
        process.stdout.write(
          `Closed ${res.jobId} (reclaimed ${Math.round(res.reclaimedBytes / 1024)} KB)\n`
        );
      }
      return 0;
    }

    case 'gc': {
      const { opts } = parseArgs(rest, {
        valueFlags: ['ttl-hours', 'max-mb'],
        boolFlags: ['dry-run', 'json', 'help'],
      });
      if (opts.help) {
        process.stdout.write(USAGE);
        return 0;
      }
      const ttlHours =
        opts['ttl-hours'] !== undefined ? Number(opts['ttl-hours']) : 24;
      const maxBytes =
        opts['max-mb'] !== undefined ? Number(opts['max-mb']) * 1024 * 1024 : 100 * 1024 * 1024;
      const res = gcJobs({ ttlHours, maxBytes, dryRun: Boolean(opts['dry-run']) });
      if (opts.json) {
        process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      } else {
        process.stdout.write(
          `GC removed ${res.removed.length} job(s), reclaimed ${Math.round(res.reclaimedBytes / 1024)} KB, remaining ${res.remainingJobs} job(s) (${Math.round(res.remainingBytes / 1024)} KB)\n`
        );
      }
      return 0;
    }

    default:
      throw new Error(`Unknown worker subcommand: ${sub}\n\n${USAGE}`);
  }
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
      if (!modelId) throw new Error('Usage: agy-relay config set-default <modelId>');
      snapshot = applyProfileAction({ action: 'setDefault', modelId });
      break;
    case 'set-default-worker':
      if (!modelId) throw new Error('Usage: agy-relay config set-default-worker <modelId>');
      snapshot = applyProfileAction({ action: 'setDefaultWorker', modelId });
      break;
    case 'set-thinking': {
      const level = rest[0];
      if (!modelId || !level) {
        throw new Error('Usage: agy-relay config set-thinking <modelId> <level>');
      }
      snapshot = applyProfileAction({ action: 'setThinking', modelId, thinking: level });
      break;
    }
    case 'enable':
      if (!modelId) throw new Error('Usage: agy-relay config enable <modelId>');
      snapshot = applyProfileAction({ action: 'setEnabled', modelId, enabled: true });
      break;
    case 'disable':
      if (!modelId) throw new Error('Usage: agy-relay config disable <modelId>');
      snapshot = applyProfileAction({ action: 'setEnabled', modelId, enabled: false });
      break;
    case 'set-roles': {
      if (!modelId) throw new Error('Usage: agy-relay config set-roles <modelId> <role1,role2,...>');
      const roles = rest
        .flatMap((part) => part.split(','))
        .map((s) => s.trim())
        .filter(Boolean);
      snapshot = applyProfileAction({ action: 'setRoles', modelId, roles });
      break;
    }
    case 'hide-provider': {
      if (!modelId) throw new Error('Usage: agy-relay config hide-provider <harness>/<provider>');
      snapshot = applyProfileAction({
        action: 'setProviderHidden',
        providerKey: modelId,
        hidden: true,
      });
      if (opts.json) {
        process.stdout.write(JSON.stringify({ ok: true, ...snapshot }, null, 2) + '\n');
      } else {
        process.stdout.write(
          `Muted provider ${modelId} (hiddenProviders=${(snapshot.hiddenProviders || []).length})\n`
        );
      }
      return 0;
    }
    case 'unhide-provider': {
      if (!modelId) throw new Error('Usage: agy-relay config unhide-provider <harness>/<provider>');
      snapshot = applyProfileAction({
        action: 'setProviderHidden',
        providerKey: modelId,
        hidden: false,
      });
      if (opts.json) {
        process.stdout.write(JSON.stringify({ ok: true, ...snapshot }, null, 2) + '\n');
      } else {
        process.stdout.write(
          `Unmuted provider ${modelId} (hiddenProviders=${(snapshot.hiddenProviders || []).length})\n`
        );
      }
      return 0;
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

async function cmdZCodeLogin(argv) {
  const { opts, positionals } = parseArgs(argv, { boolFlags: ['help'] });
  if (opts.help) {
    process.stdout.write('Usage: agy-relay zcode-login [bigmodel|zai]\n');
    return 0;
  }
  const family = positionals[0] || 'bigmodel';
  const res = runZCodeLogin(family);
  if (!res.ok) {
    throw new Error(`ZCode login failed (exit ${res.exitCode}).`);
  }
  const state = await getFullState({ force: true });
  const readyCount = state.models.filter((m) => m.harness === 'zcode' && m.ready).length;
  process.stdout.write(`ZCode login (${res.family}) completed. Ready ZCode models: ${readyCount}\n`);
  return 0;
}

async function cmdMigrateData(argv) {
  const { opts } = parseArgs(argv, { boolFlags: ['dry-run', 'json', 'help'] });
  if (opts.help) {
    process.stdout.write('Usage: agy-relay migrate-data [--dry-run] [--json]\n');
    return 0;
  }
  const res = migrateLegacyDataDir({ dryRun: Boolean(opts['dry-run']) });
  if (opts.json) {
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else if (res.dryRun) {
    process.stdout.write(
      `[dry-run] Would migrate ${res.fromDir} -> ${res.toDir} (profiles=${res.stats.profilesValid}, ledger=${res.stats.ledgerBytes}B, jobs=${res.stats.jobsCount})\n`
    );
  } else if (!res.migrated) {
    process.stdout.write(`No migration needed (${res.reason}): active root is ${res.toDir}\n`);
  } else {
    process.stdout.write(
      `Migrated ${res.fromDir} -> ${res.toDir} via ${res.method} (profiles=${res.stats.profilesValid}, ledger=${res.stats.ledgerBytes}B, jobs=${res.stats.jobsCount})\n`
    );
  }
  return 0;
}

function exitAfterFlush(code) {
  process.exitCode = code;
  let pending = 0;
  let exited = false;
  const finish = () => {
    if (exited) return;
    if (--pending <= 0) {
      exited = true;
      process.exit(code);
    }
  };
  const timer = setTimeout(() => {
    if (!exited) {
      exited = true;
      process.exit(code);
    }
  }, 3000);
  timer.unref();
  if (!process.stdout.destroyed && process.stdout.writable) {
    pending += 1;
    process.stdout.write('', finish);
  }
  if (!process.stderr.destroyed && process.stderr.writable) {
    pending += 1;
    process.stderr.write('', finish);
  }
  if (pending === 0) {
    exited = true;
    process.exit(code);
  }
}

async function main() {
  process.stdout.on('error', (err) => {
    if (err?.code === 'EPIPE') process.exit(0);
  });

  const argv = process.argv.slice(2);
  const wantJson = argv.includes('--json');

  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    process.stdout.write(USAGE);
    exitAfterFlush(0);
    return;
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
      case 'worker':
        code = await cmdWorker(rest);
        break;
      case 'config':
        code = await cmdConfig(rest);
        break;
      case 'zcode-login':
        code = await cmdZCodeLogin(rest);
        break;
      case 'migrate-data':
        code = await cmdMigrateData(rest);
        break;
      default:
        throw new Error(`Unknown command: ${cmd}\n\n${USAGE}`);
    }
    exitAfterFlush(code);
  } catch (err) {
    const message = err?.message || String(err);
    if (wantJson) {
      process.stdout.write(
        JSON.stringify({ ...(err?.result || {}), ok: false, error: message }) + '\n'
      );
    } else {
      process.stderr.write(`Error: ${message}\n`);
    }
    exitAfterFlush(1);
  }
}

main();
