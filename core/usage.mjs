/**
 * Pure usage-ledger normalization, routing identity, billing semantics,
 * and safe DTO helpers shared by runner, worker, jobs, and panel API.
 *
 * Strictly side-effect free (no filesystem/network/catalog IO).
 */

export const USAGE_SCHEMA_VERSION = 2;

export const TASK_KINDS = Object.freeze(['review', 'execute', 'bench', 'ping']);

const VALID_TASK_KINDS = new Set(TASK_KINDS);
const VALID_HARNESSES = new Set(['pi', 'opencode', 'zcode', 'codex']);
const VALID_STATUSES = new Set(['success', 'failed', 'timeout', 'aborted', 'cutoff', 'unknown']);
const VALID_COST_SOURCES = new Set(['reported', 'estimated', 'unknown', 'legacy']);
const VALID_BILLING_TYPES = new Set(['metered', 'subscription', 'free', 'unknown']);
const VALID_USAGE_QUALITIES = new Set(['complete', 'partial', 'unknown']);
const VALID_SOURCES = new Set(['cli', 'panel', 'unknown']);

function nonNegNum(val) {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function nullableNonNegNum(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function cleanShortStr(val, maxLen = 160) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

export function isSubscriptionProvider(harness, provider) {
  if (harness !== 'zcode' || typeof provider !== 'string') return false;
  const p = provider.trim().toLowerCase();
  return p.startsWith('account:bigmodel-') || p.startsWith('account:zai-');
}

export function mapRawModeToTaskKind(rawMode, entry = null) {
  const m = typeof rawMode === 'string' ? rawMode.trim().toLowerCase() : '';
  if (m === 'review') return 'review';
  if (m === 'execute' || m === 'exec' || m === 'worker') return 'execute';
  if (m === 'bench') return 'bench';
  if (m === 'ping') return 'ping';

  // Backward compatibility for legacy v1 worker entries lacking mode/taskKind
  if (entry && typeof entry === 'object') {
    const kind = typeof entry.taskKind === 'string' ? entry.taskKind.trim().toLowerCase() : '';
    if (VALID_TASK_KINDS.has(kind)) return kind;
    const alt = typeof entry.kind === 'string' ? entry.kind.trim().toLowerCase() : '';
    if (alt === 'worker' || alt === 'exec' || alt === 'execute') return 'execute';
    if (VALID_TASK_KINDS.has(alt)) return alt;
    if (
      entry.jobId ||
      entry.runSeq != null ||
      entry.preset ||
      (typeof entry.idempotencyKey === 'string' && /^w-[\w-]+#\d+$/.test(entry.idempotencyKey))
    ) {
      return 'execute';
    }
  }
  return 'unknown';
}

/**
 * Formats canonical full model ID consistently across Pi, OpenCode, and ZCode.
 * Prevents nested model ID collisions for non-Magpie Pi providers.
 */
export function formatCanonicalLedgerModelId({
  harness = 'pi',
  provider = null,
  model = null,
  fallbackModel = null,
} = {}) {
  const h = VALID_HARNESSES.has(harness) ? harness : 'pi';
  const rawModel = cleanShortStr(model, 240);
  const rawProvider = cleanShortStr(provider, 160);
  const fallback = cleanShortStr(fallbackModel, 240);

  if (h === 'opencode') {
    if (rawModel && rawModel.startsWith('oc:')) return rawModel;
    if (rawProvider && rawModel) return `oc:${rawProvider}/${rawModel}`;
    return fallback || rawModel || 'unknown';
  }

  if (h === 'zcode') {
    if (rawModel && rawModel.startsWith('zc:')) return rawModel;
    if (rawProvider && rawModel) return `zc:${rawProvider}/${rawModel}`;
    return fallback || rawModel || 'unknown';
  }

  if (h === 'codex') {
    if (rawModel && rawModel.startsWith('cx:')) return rawModel;
    if (rawProvider && rawModel) return `cx:${rawProvider}/${rawModel}`;
    return fallback || rawModel || 'unknown';
  }

  // Pi harness: Magpie models keep their raw upstream ID (e.g. zcode/GLM-5.4, khala/gpt-6.3-astra).
  // Non-Magpie native Pi providers prefix provider/ unless already prefixed by that exact provider.
  if (rawProvider && rawProvider !== 'magpie' && rawModel) {
    if (rawModel.startsWith(`${rawProvider}/`)) return rawModel;
    return `${rawProvider}/${rawModel}`;
  }
  return rawModel || fallback || 'unknown';
}

/**
 * Resolves full routing identity (harness, provider, channel, model) from a
 * ledger entry without touching host catalog or rewriting legacy files.
 */
export function inferModelIdentity(entry = {}) {
  const model = cleanShortStr(entry.model, 240) || 'unknown';
  const explicitHarness =
    typeof entry.harness === 'string' && VALID_HARNESSES.has(entry.harness.trim().toLowerCase())
      ? entry.harness.trim().toLowerCase()
      : null;
  const explicitProvider = cleanShortStr(entry.provider, 160);
  const explicitChannel = cleanShortStr(entry.channel, 160);

  let harness = explicitHarness;
  let provider = explicitProvider;
  let channel = explicitChannel;
  let identitySource = explicitHarness && explicitProvider ? 'explicit' : 'inferred';

  if (model.startsWith('zc:')) {
    harness = harness || 'zcode';
    const rest = model.slice(3);
    const slashIdx = rest.indexOf('/');
    const parsedProv = slashIdx > 0 ? rest.slice(0, slashIdx) : null;
    if (!provider && parsedProv) provider = parsedProv;
    if (!channel && (provider || parsedProv)) channel = provider || parsedProv;
    if (provider && explicitHarness) identitySource = 'explicit';
  } else if (model.startsWith('oc:')) {
    harness = harness || 'opencode';
    const rest = model.slice(3);
    const slashIdx = rest.indexOf('/');
    const parsedProv = slashIdx > 0 ? rest.slice(0, slashIdx) : null;
    if (!provider && parsedProv) provider = parsedProv;
    if (!channel && (provider || parsedProv)) channel = provider || parsedProv;
    if (provider && explicitHarness) identitySource = 'explicit';
  } else if (model.startsWith('cx:')) {
    harness = harness || 'codex';
    const rest = model.slice(3);
    const slashIdx = rest.indexOf('/');
    const parsedProv = slashIdx > 0 ? rest.slice(0, slashIdx) : null;
    const parsedRawModel = slashIdx > 0 ? rest.slice(slashIdx + 1) : '';
    if (!provider && parsedProv) provider = parsedProv;
    if (!channel) {
      if ((provider || parsedProv) === 'magpie' && parsedRawModel.includes('/')) {
        channel = parsedRawModel.slice(0, parsedRawModel.indexOf('/'));
      } else if (provider || parsedProv) {
        channel = provider || parsedProv;
      }
    }
    if (provider && explicitHarness) identitySource = 'explicit';
  } else {
    // Plain ID without zc:/oc: prefix — Pi harness (never misclassify zcode/GLM-5.4 as zcode harness)
    if (!harness) {
      harness = 'pi';
      identitySource = 'inferred';
    }
    if (!provider) {
      // Legacy v1 worker entries omitted provider for Pi/Magpie gateway models (e.g. zcode/GLM-5.4)
      provider = 'magpie';
      identitySource = 'inferred';
    }
    if (!channel) {
      if (provider === 'magpie' && model.includes('/')) {
        channel = model.slice(0, model.indexOf('/'));
      } else {
        channel = provider;
      }
    }
  }

  return {
    model,
    harness: harness || 'pi',
    provider: provider || 'unknown',
    channel: channel || provider || 'unknown',
    identitySource,
  };
}

export function resolveBillingAndCost({
  harness = 'pi',
  provider = 'unknown',
  costUsd = null,
  costReported = false,
  costSource = null,
  billingType = null,
  isFreeModel = false,
  isLegacy = false,
} = {}) {
  const sub = isSubscriptionProvider(harness, provider);
  const parsedCost = nullableNonNegNum(costUsd);

  if (isLegacy) {
    if (sub && (parsedCost === null || parsedCost === 0)) {
      return {
        costUsd: null,
        costSource: 'legacy',
        billingType: 'subscription',
      };
    }
    if (parsedCost !== null) {
      return {
        costUsd: Number(parsedCost.toFixed(6)),
        costSource: 'legacy',
        billingType: sub ? 'subscription' : parsedCost === 0 ? 'unknown' : 'metered',
      };
    }
    return {
      costUsd: null,
      costSource: 'unknown',
      billingType: sub ? 'subscription' : 'unknown',
    };
  }

  const validSource =
    typeof costSource === 'string' && VALID_COST_SOURCES.has(costSource) ? costSource : null;
  const validBilling =
    typeof billingType === 'string' && VALID_BILLING_TYPES.has(billingType) ? billingType : null;

  if (sub && (!costReported || parsedCost === null || parsedCost === 0)) {
    return {
      costUsd: null,
      costSource: validSource || 'unknown',
      billingType: 'subscription',
    };
  }

  if (costReported && parsedCost !== null) {
    const resolvedBilling =
      validBilling ||
      (sub ? 'subscription' : parsedCost === 0 && isFreeModel ? 'free' : parsedCost === 0 ? 'free' : 'metered');
    return {
      costUsd: Number(parsedCost.toFixed(6)),
      costSource: validSource || 'reported',
      billingType: resolvedBilling,
    };
  }

  if (isFreeModel) {
    return {
      costUsd: 0,
      costSource: validSource || 'estimated',
      billingType: 'free',
    };
  }

  return {
    costUsd: null,
    costSource: validSource || 'unknown',
    billingType: validBilling || (sub ? 'subscription' : 'unknown'),
  };
}

/**
 * Builds a strictly whitelisted Schema v2 ledger record.
 * Never persists prompts, absolute paths, diffs, errors, or credentials.
 */
export function buildUsageLedgerEntry(input = {}) {
  const rawMode = cleanShortStr(input.rawMode || input.mode, 32) || 'execute';
  const taskKind = mapRawModeToTaskKind(input.taskKind || rawMode, input);
  const harness =
    typeof input.harness === 'string' && VALID_HARNESSES.has(input.harness.trim().toLowerCase())
      ? input.harness.trim().toLowerCase()
      : 'pi';

  const model = formatCanonicalLedgerModelId({
    harness,
    provider: input.provider,
    model: input.model,
    fallbackModel: input.requestedModel,
  });

  const identity = inferModelIdentity({
    model,
    harness,
    provider: input.provider,
    channel: input.channel,
  });

  const billing = resolveBillingAndCost({
    harness: identity.harness,
    provider: identity.provider,
    costUsd: input.costUsd,
    costReported: Boolean(input.costReported),
    costSource: input.costSource,
    billingType: input.billingType,
    isFreeModel: Boolean(input.isFreeModel),
    isLegacy: false,
  });

  const status = VALID_STATUSES.has(input.status) ? input.status : input.ok === true ? 'success' : 'unknown';
  const source = VALID_SOURCES.has(input.source) ? input.source : 'cli';
  const sessionMode = input.sessionMode === 'resumable' ? 'resumable' : 'oneshot';
  const usageQuality = VALID_USAGE_QUALITIES.has(input.usageQuality)
    ? input.usageQuality
    : status === 'timeout' || status === 'aborted'
      ? 'partial'
      : 'complete';

  const entry = {
    schemaVersion: USAGE_SCHEMA_VERSION,
    ts: cleanShortStr(input.ts, 48) || new Date().toISOString(),
    idempotencyKey: cleanShortStr(input.idempotencyKey, 160),
    taskKind,
    rawMode,
    sessionMode,
    source,
    harness: identity.harness,
    provider: identity.provider,
    channel: identity.channel,
    requestedModel: cleanShortStr(input.requestedModel, 240) || identity.model,
    model: identity.model,
    thinking: cleanShortStr(input.thinking, 32),
    status,
    ok: typeof input.ok === 'boolean' ? input.ok : status === 'success',
    turns: Math.round(nonNegNum(input.turns)),
    freshInputTokens: Math.round(nonNegNum(input.freshInputTokens)),
    cacheReadTokens: Math.round(nonNegNum(input.cacheReadTokens)),
    cacheWriteTokens: Math.round(nonNegNum(input.cacheWriteTokens)),
    outputTokens: Math.round(nonNegNum(input.outputTokens)),
    reasoningTokens: Math.round(nonNegNum(input.reasoningTokens)),
    costUsd: billing.costUsd,
    costSource: billing.costSource,
    billingType: billing.billingType,
    usageQuality,
    durationMs: Math.round(nonNegNum(input.durationMs)),
  };

  if (input.jobId) entry.jobId = cleanShortStr(input.jobId, 80);
  if (Number.isInteger(input.runSeq) && input.runSeq > 0) entry.runSeq = input.runSeq;
  if (input.preset) entry.preset = cleanShortStr(input.preset, 40);
  if (input.action) entry.action = cleanShortStr(input.action, 24);
  if (input.benchKind) entry.benchKind = cleanShortStr(input.benchKind, 24);
  if (input.batchId) entry.batchId = cleanShortStr(input.batchId, 80);
  if (Number.isInteger(input.batchIndex) && input.batchIndex >= 0) entry.batchIndex = input.batchIndex;

  return entry;
}

/**
 * Normalizes any raw ledger entry (both legacy v1 and v2) on read without mutating disk files.
 * Returns null if the entry is malformed or has an unparseable timestamp when strict.
 */
export function normalizeUsageLedgerEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const tsStr = typeof raw.ts === 'string' ? raw.ts.trim() : '';
  const tsMs = Date.parse(tsStr);
  if (!Number.isFinite(tsMs)) return null;

  const isLegacy = !(Number(raw.schemaVersion) >= 2);
  const taskKind = mapRawModeToTaskKind(raw.taskKind || raw.rawMode || raw.mode, raw);
  const rawMode =
    cleanShortStr(raw.rawMode || raw.mode, 32) ||
    (raw.jobId || raw.runSeq != null ? 'worker' : taskKind);
  const sessionMode =
    raw.sessionMode === 'resumable' || rawMode === 'worker' || Boolean(raw.jobId && raw.runSeq != null)
      ? 'resumable'
      : 'oneshot';

  const identity = inferModelIdentity(raw);
  const billing = resolveBillingAndCost({
    harness: identity.harness,
    provider: identity.provider,
    costUsd: raw.costUsd,
    costReported:
      !isLegacy &&
      (raw.costSource === 'reported' || (raw.costUsd !== null && raw.costUsd !== undefined && raw.costSource !== 'unknown')),
    costSource: raw.costSource,
    billingType: raw.billingType,
    isLegacy,
  });

  const status = VALID_STATUSES.has(raw.status) ? raw.status : 'unknown';

  return {
    schemaVersion: isLegacy ? 1 : Number(raw.schemaVersion),
    ts: tsStr,
    tsMs,
    idempotencyKey: cleanShortStr(raw.idempotencyKey, 160),
    taskKind,
    rawMode,
    sessionMode,
    source: VALID_SOURCES.has(raw.source) ? raw.source : 'unknown',
    harness: identity.harness,
    provider: identity.provider,
    channel: identity.channel,
    identitySource: identity.identitySource,
    requestedModel: cleanShortStr(raw.requestedModel, 240) || identity.model,
    model: identity.model,
    thinking: cleanShortStr(raw.thinking, 32),
    status,
    ok: typeof raw.ok === 'boolean' ? raw.ok : null,
    turns: Math.round(nonNegNum(raw.turns)),
    freshInputTokens: Math.round(nonNegNum(raw.freshInputTokens)),
    cacheReadTokens: Math.round(nonNegNum(raw.cacheReadTokens)),
    cacheWriteTokens: Math.round(nonNegNum(raw.cacheWriteTokens)),
    outputTokens: Math.round(nonNegNum(raw.outputTokens)),
    reasoningTokens: Math.round(nonNegNum(raw.reasoningTokens)),
    costUsd: billing.costUsd,
    costSource: billing.costSource,
    billingType: billing.billingType,
    usageQuality: VALID_USAGE_QUALITIES.has(raw.usageQuality) ? raw.usageQuality : 'complete',
    durationMs: Math.round(nonNegNum(raw.durationMs)),
    jobId: cleanShortStr(raw.jobId, 80),
    runSeq: Number.isInteger(raw.runSeq) ? raw.runSeq : null,
    benchKind: cleanShortStr(raw.benchKind, 24),
  };
}

export function buildModelGroupKey(norm) {
  return JSON.stringify([norm.harness || 'pi', norm.provider || 'unknown', norm.model || 'unknown']);
}

export function toRecentRunDto(norm) {
  return {
    ts: norm.ts,
    taskKind: norm.taskKind,
    rawMode: norm.rawMode,
    sessionMode: norm.sessionMode,
    source: norm.source,
    harness: norm.harness,
    provider: norm.provider,
    channel: norm.channel,
    model: norm.model,
    thinking: norm.thinking,
    status: norm.status,
    ok: norm.ok,
    turns: norm.turns,
    outputTokens: norm.outputTokens,
    freshInputTokens: norm.freshInputTokens,
    cacheReadTokens: norm.cacheReadTokens,
    costUsd: norm.costUsd,
    costSource: norm.costSource,
    billingType: norm.billingType,
    durationMs: norm.durationMs,
    benchKind: norm.benchKind,
    jobId: norm.jobId,
  };
}
