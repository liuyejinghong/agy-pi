import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  inspectDataRootState,
  migrateLegacyDataDir,
} from '../core/migrate.mjs';

const tempDirs = [];
const savedEnv = {
  AGY_RELAY_CONFIG_DIR: process.env.AGY_RELAY_CONFIG_DIR,
  AGY_PI_CONFIG_DIR: process.env.AGY_PI_CONFIG_DIR,
};

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('core/migrate.mjs (single-root rename migration)', () => {
  it('stays on legacy root until migrated, refuses active locks & dual-root conflicts, and migrates atomically', () => {
    delete process.env.AGY_RELAY_CONFIG_DIR;
    delete process.env.AGY_PI_CONFIG_DIR;

    const fakeHome = makeTempDir('agy-migrate-home-');
    const legacyDir = join(fakeHome, '.config', 'agy-pi');
    const relayDir = join(fakeHome, '.config', 'agy-relay');

    // Fresh install -> relayDir
    const fresh = inspectDataRootState({ homeDir: fakeHome });
    assert.equal(fresh.mode, 'fresh');
    assert.equal(fresh.activeDir, relayDir);

    // Populate legacyDir with profiles, ledger, pending-ledger, and a job
    mkdirSync(join(legacyDir, 'jobs', 'w-legacy-1'), { recursive: true });
    mkdirSync(join(legacyDir, 'pending-ledger'), { recursive: true });
    writeFileSync(
      join(legacyDir, 'profiles.json'),
      JSON.stringify({ defaultReviewer: 'mock/m1', models: {} }),
      'utf8'
    );
    writeFileSync(
      join(legacyDir, 'usage-ledger.jsonl'),
      JSON.stringify({ idempotencyKey: 'w-legacy-1#1', model: 'mock/m1', costUsd: 0.01 }) + '\n',
      'utf8'
    );
    writeFileSync(
      join(legacyDir, 'pending-ledger', 'pending1.json'),
      JSON.stringify({ idempotencyKey: 'w-legacy-1#2', model: 'mock/m1', costUsd: 0.02 }),
      'utf8'
    );
    writeFileSync(join(legacyDir, 'jobs', 'w-legacy-1', 'state.json'), '{"status":"idle"}', 'utf8');

    const legacyState = inspectDataRootState({ homeDir: fakeHome });
    assert.equal(legacyState.mode, 'legacy');
    assert.equal(legacyState.activeDir, legacyDir);
    assert.equal(legacyState.needsMigration, true);

    // Active lock blocks migration (ELOCKED)
    writeFileSync(
      join(legacyDir, 'jobs', 'w-legacy-1', 'lock'),
      JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }),
      'utf8'
    );
    assert.throws(
      () => migrateLegacyDataDir({ fromDir: legacyDir, toDir: relayDir }),
      (err) => err?.code === 'ELOCKED'
    );
    rmSync(join(legacyDir, 'jobs', 'w-legacy-1', 'lock'));

    // Conflict when both roots have data (ECONFLICT)
    mkdirSync(relayDir, { recursive: true });
    writeFileSync(join(relayDir, 'profiles.json'), '{"models":{}}', 'utf8');
    assert.equal(inspectDataRootState({ homeDir: fakeHome }).mode, 'conflict');
    assert.throws(
      () => migrateLegacyDataDir({ fromDir: legacyDir, toDir: relayDir }),
      (err) => err?.code === 'ECONFLICT'
    );
    rmSync(relayDir, { recursive: true, force: true });

    // Dry-run previews without modifying files
    const dry = migrateLegacyDataDir({ fromDir: legacyDir, toDir: relayDir, dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.stats.jobsCount, 1);
    assert.equal(existsSync(legacyDir), true);
    assert.equal(existsSync(relayDir), false);

    // Real migration replays pending ledger and atomically moves legacyDir -> relayDir
    const res = migrateLegacyDataDir({ fromDir: legacyDir, toDir: relayDir });
    assert.equal(res.ok, true);
    assert.equal(res.migrated, true);
    assert.equal(res.stats.profilesValid, true);
    assert.equal(res.stats.jobsCount, 1);
    assert.equal(existsSync(legacyDir), false);
    assert.equal(existsSync(relayDir), true);

    // Pending ledger record was replayed into usage-ledger.jsonl before switching
    const ledgerLines = readFileSync(join(relayDir, 'usage-ledger.jsonl'), 'utf8')
      .trim()
      .split('\n');
    assert.equal(ledgerLines.length, 2);

    const postState = inspectDataRootState({ homeDir: fakeHome });
    assert.equal(postState.mode, 'relay');
    assert.equal(postState.activeDir, relayDir);
  });
});
