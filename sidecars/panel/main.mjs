/**
 * Agy Pi sidecar panel backend.
 *
 * Serves the zero-dependency panel UI and exposes state, profile mutation,
 * and connectivity-test endpoints backed by core/catalog.mjs and core/runner.mjs.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';
import { getFullState, applyProfileAction } from '../../core/catalog.mjs';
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
      return await getFullState({ force: data?.force === '1' });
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
      return await getFullState({ force: true });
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
      const res = await runPiTask({
        mode: 'ping',
        modelId,
        timeoutSec: 45,
      });
      if (res && res.ok === false) {
        return {
          ok: false,
          error: res.error || 'Connection test failed',
          model: res.model || modelId || null,
          durationMs: res.durationMs ?? null,
        };
      }
      return {
        ok: true,
        model: res?.model || modelId || null,
        thinking: res?.actualThinking || res?.requestedThinking || null,
        durationMs: res?.durationMs ?? null,
        costUsd: res?.costUsd ?? 0,
        reply: res?.reply ?? res?.text ?? '',
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
  'POST'
);

app.run();
