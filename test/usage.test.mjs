import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { appendUsageLedger, queryUsageSummary } from '../core/jobs.mjs';
import {
  buildUsageLedgerEntry,
  formatCanonicalLedgerModelId,
  inferModelIdentity,
  mapRawModeToTaskKind,
  resolveBillingAndCost,
} from '../core/usage.mjs';

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('core/usage.mjs normalization, routing identity, billing semantics, and ledger queries', () => {
  it('maps raw modes into the 4 peer taskKinds (review, execute, bench, ping) and infers legacy workers', () => {
    assert.equal(mapRawModeToTaskKind('review'), 'review');
    assert.equal(mapRawModeToTaskKind('worker'), 'execute');
    assert.equal(mapRawModeToTaskKind('exec'), 'execute');
    assert.equal(mapRawModeToTaskKind('execute'), 'execute');
    assert.equal(mapRawModeToTaskKind('bench'), 'bench');
    assert.equal(mapRawModeToTaskKind('ping'), 'ping');
    assert.equal(mapRawModeToTaskKind(null, { jobId: 'w-20261211-120000-abcdef', runSeq: 1 }), 'execute');
  });

  it('formats canonical ledger model IDs consistently across harnesses without nested-slash collisions', () => {
    assert.equal(
      formatCanonicalLedgerModelId({ harness: 'pi', provider: 'magpie', model: 'zcode/GLM-5.4' }),
      'zcode/GLM-5.4'
    );
    assert.equal(
      formatCanonicalLedgerModelId({ harness: 'pi', provider: 'openrouter', model: 'anthropic/claude-4' }),
      'openrouter/anthropic/claude-4'
    );
    assert.equal(
      formatCanonicalLedgerModelId({ harness: 'pi', provider: 'openrouter', model: 'openrouter/anthropic/claude-4' }),
      'openrouter/anthropic/claude-4'
    );
    assert.equal(
      formatCanonicalLedgerModelId({ harness: 'zcode', provider: 'account:bigmodel-individual-coding-plan', model: 'GLM-5.4' }),
      'zc:account:bigmodel-individual-coding-plan/GLM-5.4'
    );
    assert.equal(
      formatCanonicalLedgerModelId({ harness: 'opencode', provider: 'opencode', model: 'deepseek-v4.1' }),
      'oc:opencode/deepseek-v4.1'
    );
  });

  it('never misclassifies Pi/Magpie zcode/GLM-5.4 as ZCode harness and distinguishes Coding Plan subscription', () => {
    const legacyPi = inferModelIdentity({ model: 'zcode/GLM-5.4' });
    assert.equal(legacyPi.harness, 'pi');
    assert.equal(legacyPi.provider, 'magpie');
    assert.equal(legacyPi.channel, 'zcode');
    assert.equal(legacyPi.identitySource, 'inferred');

    const zcodePlan = inferModelIdentity({
      harness: 'zcode',
      model: 'zc:account:bigmodel-individual-coding-plan/GLM-5.4',
    });
    assert.equal(zcodePlan.harness, 'zcode');
    assert.equal(zcodePlan.provider, 'account:bigmodel-individual-coding-plan');

    const subCost = resolveBillingAndCost({
      harness: 'zcode',
      provider: 'account:bigmodel-individual-coding-plan',
      costUsd: null,
      costReported: false,
    });
    assert.equal(subCost.billingType, 'subscription');
    assert.equal(subCost.costUsd, null);

    const personalUnknown = resolveBillingAndCost({
      harness: 'zcode',
      provider: 'my-personal-api',
      costUsd: null,
      costReported: false,
    });
    assert.equal(personalUnknown.billingType, 'unknown');
    assert.equal(personalUnknown.costUsd, null);
  });

  it('enforces a strict whitelist in buildUsageLedgerEntry so prompts, paths, and errors never leak', () => {
    const entry = buildUsageLedgerEntry({
      idempotencyKey: 'run:abc-1',
      rawMode: 'review',
      harness: 'pi',
      provider: 'magpie',
      model: 'khala/gpt-6.3-astra',
      status: 'failed',
      ok: false,
      turns: 2,
      freshInputTokens: 500,
      cacheReadTokens: 1500,
      outputTokens: 300,
      costUsd: 0.42,
      costReported: true,
      durationMs: 4200,
      prompt: 'TOP_SECRET_PROMPT',
      cwd: '/Users/secret/repo',
      error: 'sk-secret-token',
    });
    assert.equal(entry.taskKind, 'review');
    assert.equal(entry.provider, 'magpie');
    assert.equal(entry.channel, 'khala');
    assert.equal(entry.status, 'failed');
    assert.equal(entry.ok, false);
    assert.equal('prompt' in entry, false);
    assert.equal('cwd' in entry, false);
    assert.equal('error' in entry, false);
  });

  it('aggregates mixed legacy v1 + v2 ledgers by route identity, filters by kind, deduplicates keys, and drops invalid timestamps', () => {
    const dir = makeTempDir('agy-relay-usage-q-');
    const ledgerPath = join(dir, 'usage-ledger.jsonl');
    const now = Date.now();
    const t1 = new Date(now - 300_000).toISOString();
    const t2 = new Date(now - 200_000).toISOString();
    const t3 = new Date(now - 100_000).toISOString();
    const t4 = new Date(now - 50_000).toISOString();

    // Legacy v1 entry without harness/provider (Pi/Magpie zcode/GLM-5.4) + duplicate key
    const lines = [
      JSON.stringify({
        ts: t1,
        idempotencyKey: 'w-legacy-1#1',
        jobId: 'w-legacy-1',
        runSeq: 1,
        preset: 'worker',
        model: 'zcode/GLM-5.4',
        freshInputTokens: 1000,
        cacheReadTokens: 4000,
        outputTokens: 500,
        costUsd: 1.25,
        durationMs: 5000,
      }),
      // Duplicate idempotencyKey must be ignored on read
      JSON.stringify({
        ts: t1,
        idempotencyKey: 'w-legacy-1#1',
        jobId: 'w-legacy-1',
        runSeq: 1,
        model: 'zcode/GLM-5.4',
        freshInputTokens: 1000,
        cacheReadTokens: 4000,
        outputTokens: 500,
        costUsd: 1.25,
        durationMs: 5000,
      }),
      // Invalid timestamp must NOT pass the 7-day filter
      JSON.stringify({
        ts: 'not-a-timestamp',
        idempotencyKey: 'run:bad-ts',
        model: 'zcode/GLM-5.4',
        costUsd: 99,
      }),
    ];
    writeFileSync(ledgerPath, `${lines.join('\n')}\n`, 'utf8');

    // v2 ZCode Coding Plan GLM-5.4 (execute)
    appendUsageLedger(
      buildUsageLedgerEntry({
        ts: t2,
        idempotencyKey: 'w-zcode-1#1',
        jobId: 'w-zcode-1',
        runSeq: 1,
        rawMode: 'worker',
        sessionMode: 'resumable',
        harness: 'zcode',
        provider: 'account:bigmodel-individual-coding-plan',
        model: 'zc:account:bigmodel-individual-coding-plan/GLM-5.4',
        status: 'success',
        ok: true,
        freshInputTokens: 500,
        cacheReadTokens: 500,
        outputTokens: 400,
        costUsd: null,
        costReported: false,
        durationMs: 8000,
      }),
      { ledgerPath, pendingDir: join(dir, 'pending') }
    );

    // v2 Astra review
    appendUsageLedger(
      buildUsageLedgerEntry({
        ts: t3,
        idempotencyKey: 'run:astra-rev-1',
        rawMode: 'review',
        harness: 'pi',
        provider: 'magpie',
        model: 'khala/gpt-6.3-astra',
        status: 'success',
        ok: true,
        freshInputTokens: 2000,
        cacheReadTokens: 2000,
        outputTokens: 1200,
        costUsd: 2.5,
        costReported: true,
        durationMs: 12000,
      }),
      { ledgerPath, pendingDir: join(dir, 'pending') }
    );

    // v2 Ping
    appendUsageLedger(
      buildUsageLedgerEntry({
        ts: t4,
        idempotencyKey: 'run:ping-1',
        rawMode: 'ping',
        source: 'panel',
        harness: 'pi',
        provider: 'magpie',
        model: 'khala/gpt-6.3-astra',
        status: 'success',
        ok: true,
        freshInputTokens: 20,
        cacheReadTokens: 0,
        outputTokens: 5,
        costUsd: 0.001,
        costReported: true,
        durationMs: 600,
      }),
      { ledgerPath, pendingDir: join(dir, 'pending') }
    );

    const all = queryUsageSummary({ days: 7, kind: 'all', limit: 10, ledgerPath });
    assert.equal(all.totals.runs, 4);
    assert.equal(all.totals.costUsd, 3.751);
    assert.equal(all.totals.subscriptionRuns, 1);
    assert.equal(all.totals.hasIncompleteCost, true);

    // Both GLM-5.4 routes remain distinct in byModel with clear harness/provider/billingType
    const glmRows = all.byModel.filter((m) => m.model.endsWith('GLM-5.4'));
    assert.equal(glmRows.length, 2);
    const piGlm = glmRows.find((m) => m.harness === 'pi');
    const zcGlm = glmRows.find((m) => m.harness === 'zcode');
    assert.ok(piGlm && zcGlm);
    assert.equal(piGlm.provider, 'magpie');
    assert.equal(piGlm.channel, 'zcode');
    assert.equal(piGlm.costUsd, 1.25);
    assert.equal(zcGlm.billingType, 'subscription');
    assert.equal(zcGlm.costUsd, null);

    // byKind has full counts across all 4 kinds
    const kindMap = new Map(all.byKind.map((k) => [k.kind, k.runs]));
    assert.equal(kindMap.get('execute'), 2);
    assert.equal(kindMap.get('review'), 1);
    assert.equal(kindMap.get('ping'), 1);
    assert.equal(kindMap.get('bench'), 0);

    // recentRuns ordered newest-first
    assert.equal(all.recentRuns.length, 4);
    assert.equal(all.recentRuns[0].taskKind, 'ping');
    assert.equal(all.recentRuns[1].taskKind, 'review');

    // Filtering by kind='review' scopes totals/byModel/recentRuns while preserving window-wide byKind
    const revOnly = queryUsageSummary({ days: 7, kind: 'review', limit: 10, ledgerPath });
    assert.equal(revOnly.totals.runs, 1);
    assert.equal(revOnly.totals.costUsd, 2.5);
    assert.equal(revOnly.byModel.length, 1);
    assert.equal(revOnly.byModel[0].model, 'khala/gpt-6.3-astra');
    assert.equal(revOnly.recentRuns.length, 1);
    assert.equal(revOnly.byKind.find((k) => k.kind === 'execute').runs, 2);
  });
});
