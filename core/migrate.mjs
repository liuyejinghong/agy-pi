import { randomBytes } from 'node:crypto';
import {
  cpSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  isLockHolderAlive,
  readJsonSafe,
  replayPendingUsageLedger,
} from './jobs.mjs';

export function resolveDefaultRelayConfigDir(homeDir = homedir()) {
  return join(homeDir, '.config', 'agy-relay');
}

export function resolveLegacyPiConfigDir(homeDir = homedir()) {
  return join(homeDir, '.config', 'agy-pi');
}

function hasMeaningfulData(dirPath) {
  if (!existsSync(dirPath)) return false;
  try {
    const entries = readdirSync(dirPath).filter((name) => !name.startsWith('.'));
    return entries.length > 0;
  } catch {
    return false;
  }
}

export function inspectDataRootState({ homeDir = homedir() } = {}) {
  const envOverride = process.env.AGY_RELAY_CONFIG_DIR || process.env.AGY_PI_CONFIG_DIR || null;
  const relayDir = resolveDefaultRelayConfigDir(homeDir);
  const legacyDir = resolveLegacyPiConfigDir(homeDir);
  const relayHasData = hasMeaningfulData(relayDir);
  const legacyHasData = hasMeaningfulData(legacyDir);

  if (envOverride) {
    return {
      activeDir: envOverride,
      mode: 'env_override',
      relayDir,
      legacyDir,
      relayHasData,
      legacyHasData,
      needsMigration: false,
      conflict: false,
    };
  }
  if (relayHasData && legacyHasData) {
    return {
      activeDir: relayDir,
      mode: 'conflict',
      relayDir,
      legacyDir,
      relayHasData,
      legacyHasData,
      needsMigration: false,
      conflict: true,
    };
  }
  if (relayHasData) {
    return {
      activeDir: relayDir,
      mode: 'relay',
      relayDir,
      legacyDir,
      relayHasData,
      legacyHasData,
      needsMigration: false,
      conflict: false,
    };
  }
  if (legacyHasData) {
    return {
      activeDir: legacyDir,
      mode: 'legacy',
      relayDir,
      legacyDir,
      relayHasData,
      legacyHasData,
      needsMigration: true,
      conflict: false,
    };
  }
  return {
    activeDir: relayDir,
    mode: 'fresh',
    relayDir,
    legacyDir,
    relayHasData: false,
    legacyHasData: false,
    needsMigration: false,
    conflict: false,
  };
}

function findActiveLocksInDir(rootDir) {
  const active = [];
  if (!existsSync(rootDir)) return active;

  const checkLockFile = (lockPath, label) => {
    if (!existsSync(lockPath)) return;
    const data = readJsonSafe(lockPath);
    if (data && isLockHolderAlive(data)) {
      active.push({ label, lockPath, pid: data.pid });
      return;
    }
    // Text owner-token lock (profiles.json.lock) — treat as active if < 15s old
    try {
      const st = statSync(lockPath);
      if (!data && Date.now() - st.mtimeMs < 15_000) {
        active.push({ label, lockPath, pid: null });
      }
    } catch {
      // ignore
    }
  };

  checkLockFile(join(rootDir, 'profiles.json.lock'), 'profiles.json');
  checkLockFile(join(rootDir, 'usage-ledger.jsonl.lock'), 'usage-ledger.jsonl');

  const cwdLocksDir = join(rootDir, 'cwd-locks');
  if (existsSync(cwdLocksDir)) {
    try {
      for (const name of readdirSync(cwdLocksDir)) {
        if (name.endsWith('.lock')) {
          checkLockFile(join(cwdLocksDir, name), `cwd-locks/${name}`);
        }
      }
    } catch {
      // ignore
    }
  }

  const jobsDir = join(rootDir, 'jobs');
  if (existsSync(jobsDir)) {
    try {
      for (const entry of readdirSync(jobsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        checkLockFile(join(jobsDir, entry.name, 'lock'), `jobs/${entry.name}/lock`);
      }
    } catch {
      // ignore
    }
  }

  return active;
}

function countDirStats(rootDir) {
  const profilesPath = join(rootDir, 'profiles.json');
  let profilesValid = false;
  if (existsSync(profilesPath)) {
    JSON.parse(readFileSync(profilesPath, 'utf8'));
    profilesValid = true;
  }

  const ledgerPath = join(rootDir, 'usage-ledger.jsonl');
  const ledgerBytes = existsSync(ledgerPath) ? statSync(ledgerPath).size : 0;

  const jobsDir = join(rootDir, 'jobs');
  let jobsCount = 0;
  if (existsSync(jobsDir)) {
    jobsCount = readdirSync(jobsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).length;
  }

  return { profilesValid, ledgerBytes, jobsCount };
}

/**
 * Drained, conflict-safe migration from legacy `~/.config/agy-pi` to `~/.config/agy-relay`.
 * Refuses to overwrite when both directories contain data, refuses while any lock is active,
 * replays pending usage ledger entries first, uses atomic rename when on same filesystem,
 * and falls back to staged copy + verification on EXDEV.
 */
export function migrateLegacyDataDir({
  fromDir = resolveLegacyPiConfigDir(),
  toDir = resolveDefaultRelayConfigDir(),
  dryRun = false,
} = {}) {
  const srcHasData = hasMeaningfulData(fromDir);
  const dstHasData = hasMeaningfulData(toDir);

  if (srcHasData && dstHasData) {
    const err = new Error(
      `Both legacy (${fromDir}) and target (${toDir}) contain data. Refusing to overwrite; reconcile manually.`
    );
    err.code = 'ECONFLICT';
    throw err;
  }

  if (!srcHasData) {
    return {
      ok: true,
      migrated: false,
      reason: dstHasData ? 'already_migrated' : 'nothing_to_migrate',
      fromDir,
      toDir,
    };
  }

  const activeLocks = findActiveLocksInDir(fromDir);
  if (activeLocks.length > 0) {
    const summary = activeLocks.map((l) => `${l.label}${l.pid ? `(pid=${l.pid})` : ''}`).join(', ');
    const err = new Error(
      `Cannot migrate while writers/workers are active: ${summary}. Stop active jobs and retry.`
    );
    err.code = 'ELOCKED';
    throw err;
  }

  // Validate source integrity before moving
  const beforeStats = countDirStats(fromDir);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      migrated: false,
      fromDir,
      toDir,
      stats: beforeStats,
    };
  }

  // Replay any pending usage ledger records into usage-ledger.jsonl before switching root
  replayPendingUsageLedger({
    ledgerPath: join(fromDir, 'usage-ledger.jsonl'),
    pendingDir: join(fromDir, 'pending-ledger'),
  });
  const drainedStats = countDirStats(fromDir);

  // Remove empty destination dir if present so renameSync succeeds cleanly
  if (existsSync(toDir) && !dstHasData) {
    rmSync(toDir, { recursive: true, force: true });
  }

  let method = 'rename';
  try {
    renameSync(fromDir, toDir);
  } catch (err) {
    if (err?.code !== 'EXDEV') throw err;
    method = 'staged-copy';
    const stageDir = join(
      dirname(toDir),
      `.agy-relay-migrating-${process.pid}-${randomBytes(4).toString('hex')}`
    );
    try {
      cpSync(fromDir, stageDir, { recursive: true, preserveTimestamps: true });
      const stagedStats = countDirStats(stageDir);
      if (
        stagedStats.profilesValid !== drainedStats.profilesValid ||
        stagedStats.ledgerBytes !== drainedStats.ledgerBytes ||
        stagedStats.jobsCount !== drainedStats.jobsCount
      ) {
        throw new Error('Staged migration verification mismatch; aborting without deleting source.');
      }
      renameSync(stageDir, toDir);
      rmSync(fromDir, { recursive: true, force: true });
    } catch (copyErr) {
      try {
        rmSync(stageDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      throw copyErr;
    }
  }

  const afterStats = countDirStats(toDir);
  return {
    ok: true,
    migrated: true,
    method,
    fromDir,
    toDir,
    stats: afterStats,
  };
}
