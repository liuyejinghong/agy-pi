/**
 * Agy Relay sidecar panel backend.
 *
 * Serves the zero-dependency 3-Tab panel UI (Workers, Models & Runtimes, Usage)
 * backed by core/catalog.mjs, core/presets.mjs, core/jobs.mjs, and core/runner.mjs.
 * Read-only GET endpoints never mutate job state or run GC.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';
import { getFullState, applyProfileAction } from '../../core/catalog.mjs';
import {
  closeJob,
  listJobs,
  queryUsageSummary,
  readJobDetail,
  stopJob,
} from '../../core/jobs.mjs';
import { getPresetSummaries } from '../../core/presets.mjs';
import { runPiTask } from '../../core/runner.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

function readPluginVersion() {
  try {
    const raw = JSON.parse(readFileSync(join(__dirname, '..', '..', 'plugin.json'), 'utf-8'));
    return typeof raw?.version === 'string' && raw.version.trim() ? raw.version.trim() : '';
  } catch {
    return '';
  }
}

const PLUGIN_VERSION = readPluginVersion();

const STATIC = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/i18n.js': ['i18n.js', 'application/javascript; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

const app = new SidecarApp();

app.page('/', () =>
  readFileSync(join(__dirname, 'index.html'), 'utf-8').replace(
    '__PLUGIN_VERSION__',
    PLUGIN_VERSION ? `v${PLUGIN_VERSION}` : ''
  )
);

for (const [route, [file, contentType]] of Object.entries(STATIC)) {
  app.api(
    route,
    () => new Response(readFileSync(join(__dirname, file), 'utf-8'), { contentType }),
    'GET'
  );
}

app.api(
  '/api/state',
  async (data) => {
    try {
      const force = data?.force === '1';
      const state = await getFullState({ force, refreshOpenCode: force });
      return {
        ...state,
        presets: getPresetSummaries(),
      };
    } catch (err) {
      return {
        ready: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
  'GET'
);

app.api(
  '/api/profile',
  async (data) => {
    try {
      applyProfileAction(data || {});
      const state = await getFullState({ force: true });
      return {
        ...state,
        presets: getPresetSummaries(),
      };
    } catch (err) {
      return {
        ready: false,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
  'POST'
);

app.api(
  '/api/test-connection',
  async (data) => {
    try {
      const modelId =
        typeof data?.modelId === 'string' && data.modelId.trim() ? data.modelId.trim() : undefined;
      const harness =
        typeof data?.harness === 'string' && data.harness.trim() ? data.harness.trim() : undefined;
      const res = await runPiTask({
        mode: 'ping',
        harness,
        modelId,
        timeoutSec: 45,
        source: 'panel',
      });
      if (res && res.ok === false) {
        return {
          ok: false,
          error: res.error || 'Connection test failed',
          harness: res.harness || harness || null,
          model: res.model || modelId || null,
          durationMs: res.durationMs ?? null,
        };
      }
      const freshInputTokens = Number(res?.freshInputTokens || 0);
      const cacheReadTokens = Number(res?.cacheReadTokens || 0);
      const cacheWriteTokens = Number(res?.cacheWriteTokens || 0);
      const outputTokens = Number(res?.outputTokens || 0);
      const totalTokens = freshInputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
      return {
        ok: true,
        harness: res?.harness || harness || null,
        model: res?.model || modelId || null,
        thinking: res?.actualThinking || res?.requestedThinking || null,
        durationMs: res?.durationMs ?? null,
        freshInputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        outputTokens,
        totalTokens,
        costUsd: res?.costReported ? res.costUsd ?? 0 : null,
        costReported: Boolean(res?.costReported),
        reply: res?.finalText ?? res?.reply ?? res?.text ?? '',
      };
    } catch (err) {
      const partial = err?.result;
      const fresh = Number(partial?.freshInputTokens || 0);
      const cacheRead = Number(partial?.cacheReadTokens || 0);
      const cacheWrite = Number(partial?.cacheWriteTokens || 0);
      const output = Number(partial?.outputTokens || 0);
      const totalTokens = fresh + cacheRead + cacheWrite + output;
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        ...(partial
          ? {
              harness: partial.harness || null,
              model: partial.model || null,
              durationMs: partial.durationMs ?? null,
              totalTokens,
              costUsd: partial.costReported ? partial.costUsd ?? 0 : null,
            }
          : {}),
      };
    }
  },
  'POST'
);

// Strictly read-only worker telemetry endpoints (no disk mutation, no GC)
app.api(
  '/api/workers',
  async (data) => {
    try {
      const includeClosed = data?.all === '1';
      const ifNoneMatch =
        typeof data?.ifNoneMatch === 'string' && data.ifNoneMatch.trim()
          ? data.ifNoneMatch.trim()
          : null;
      const ifStatTag =
        typeof data?.ifStatTag === 'string' && data.ifStatTag.trim()
          ? data.ifStatTag.trim()
          : null;
      const idle = data?.idle === '1';
      return {
        ok: true,
        ...listJobs({ includeClosed, ifNoneMatch, ifStatTag, idle }),
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
  'GET'
);

app.api(
  '/api/workers/detail',
  async (data) => {
    try {
      const jobId = typeof data?.jobId === 'string' ? data.jobId.trim() : '';
      if (!jobId) {
        return { ok: false, error: 'Missing jobId.' };
      }
      return { ok: true, ...readJobDetail(jobId, { tailEvents: 40 }) };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
  'GET'
);

app.api(
  '/api/workers/stop',
  async (data) => {
    try {
      const jobId = typeof data?.jobId === 'string' ? data.jobId.trim() : '';
      if (!jobId) {
        return { ok: false, error: 'Missing jobId.' };
      }
      return stopJob(jobId);
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
  'POST'
);

app.api(
  '/api/workers/close',
  async (data) => {
    try {
      const jobId = typeof data?.jobId === 'string' ? data.jobId.trim() : '';
      if (!jobId) {
        return { ok: false, error: 'Missing jobId.' };
      }
      return closeJob(jobId, { force: data?.force === true });
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
  'POST'
);

app.api(
  '/api/usage',
  async (data) => {
    try {
      const days = Number(data?.days);
      const validDays = Number.isFinite(days) && days > 0 ? Math.min(365, days) : 7;
      const rawKind = typeof data?.kind === 'string' ? data.kind.trim().toLowerCase() : 'all';
      const kind = ['all', 'review', 'execute', 'bench', 'ping'].includes(rawKind) ? rawKind : 'all';
      const includePing = data?.includePing !== '0' && data?.includePing !== 'false';
      const rawLimit = Number(data?.limit);
      const limit = Number.isFinite(rawLimit) && rawLimit >= 0 ? Math.min(30, Math.floor(rawLimit)) : 10;
      return { ok: true, ...queryUsageSummary({ days: validDays, kind, includePing, limit }) };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
  'GET'
);

app.run();
