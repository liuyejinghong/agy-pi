/**
 * Unified Multi-Harness Adapter Registry (pi, opencode, zcode, codex).
 *
 * Architectural boundary:
 * - Supervisor (`runner.mjs`, `worker.mjs`, `jobs.mjs`, `mcp-bridge.mjs`) solely owns
 *   locks, Seatbelt policy construction, process-tree governance, verification, write
 *   whitelists, completion state machine, and usage ledger.
 * - Harness adapters (`pi.mjs`, `opencode.mjs`, `zcode.mjs`, `codex.mjs`) solely own
 *   installation detection, catalog discovery, model ID parsing, runtime config/env/argv
 *   projection, stream event decoding, and session inspection.
 */

export const HARNESS_NAMES = Object.freeze(['pi', 'opencode', 'zcode', 'codex']);

export const HARNESS_PREFIXES = Object.freeze({
  pi: '',
  opencode: 'oc:',
  zcode: 'zc:',
  codex: 'cx:',
});

export function normalizeHarnessName(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const lower = raw.trim().toLowerCase();
  if (lower === 'oc') return 'opencode';
  if (lower === 'zc') return 'zcode';
  if (lower === 'cx') return 'codex';
  if (!HARNESS_NAMES.includes(lower)) {
    throw new Error(`Invalid harness "${raw}". Expected one of: ${HARNESS_NAMES.join(', ')}.`);
  }
  return lower;
}

export function detectHarnessPrefix(modelId) {
  if (typeof modelId !== 'string') return null;
  if (modelId.startsWith(HARNESS_PREFIXES.opencode)) return 'opencode';
  if (modelId.startsWith(HARNESS_PREFIXES.zcode)) return 'zcode';
  if (modelId.startsWith(HARNESS_PREFIXES.codex)) return 'codex';
  return null;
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

export function parseEndpointPort(urlStr, fallbackPort = null) {
  if (typeof urlStr === 'string' && urlStr.trim()) {
    try {
      const parsed = new URL(urlStr.trim());
      const port = parsed.port
        ? Number(parsed.port)
        : parsed.protocol === 'https:'
          ? 443
          : 80;
      if (Number.isInteger(port) && port > 0) return port;
    } catch {
      // fall through
    }
  }
  return Number.isInteger(fallbackPort) && fallbackPort > 0 ? fallbackPort : null;
}

export function formatHarnessShortBadge(harness) {
  if (harness === 'opencode') return 'oc';
  if (harness === 'zcode') return 'zc';
  if (harness === 'codex') return 'cx';
  return 'pi';
}
