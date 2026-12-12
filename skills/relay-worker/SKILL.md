---
name: relay-worker
description: Dispatch, monitor, resume, verify, and reclaim containerized external Worker sessions across Pi, OpenCode, ZCode, and Codex harnesses through the local Agy Relay CLI (`~/.gemini/config/plugins/agy-relay/bin/agy-relay.mjs`), with write-whitelist enforcement, localhost web MCP bridge, and Sidecar telemetry.
---

# Agy Relay Resumable Worker Skill

Use `~/.gemini/config/plugins/agy-relay/bin/agy-relay.mjs worker ...` when the user explicitly asks to delegate a bounded engineering task to an external **Pi** (native logged-in providers or local Magpie), **OpenCode** (`--harness opencode` / `oc:<provider>/<model>`), **ZCode** (`--harness zcode` / `zc:<provider>/<model>`), or **Codex** (`--harness codex` / `cx:<provider>/<model>`) model as a resumable Worker.

## Core Architecture Guarantees

- **Multi-Harness Runtime (`pi` + `opencode` + `zcode` + `codex`)**:
  - **Pi**: all authenticated providers in `~/.pi/agent/models-store.json` + `models.json` (single-provider pruned `auth.json` for non-OAuth; lock-safe symlinked `auth.json` for rotating OAuth).
  - **OpenCode**: `--standalone --archived --format json` with per-job isolated `runtime/opencode.db` and `runtime/opencode.json` (disabling host MCP servers and scoping tool permissions strictly to injected bridge servers).
  - **ZCode**: bundled `ZCode.app` `zcode.cjs` via `ELECTRON_RUN_AS_NODE=1` + `@napi-rs/keyring` hook (or standalone `AGY_ZCODE_BIN`), per-job isolated `HOME` / `ZCODE_DATA_BASE_DIR` / `runtime/zcode.sqlite`, pruned target-only `provider_config.json`, writable `zcode-builtin.json`, strict disallowed internal tools, and in-stream silent fallback guard. For official BigModel/Z.ai Coding Plan accounts, user runs `agy-relay zcode-login [bigmodel|zai]` once interactively.
  - **Codex**: `@openai/codex` (`codex exec --json` / `codex exec resume --json`) with per-job isolated `HOME` / `CODEX_HOME` (`runtime/codex-home/`), zero host hooks/plugins/memories/apps/MCP, pruned target-only provider config, localhost MCP bridge injection, and outer macOS Seatbelt enforcement.
- **File-backed resumable sessions**: Each job lives under the single physical data root (`~/.config/agy-relay/jobs/<jobId>/`, or legacy `~/.config/agy-pi/jobs/<jobId>/` prior to `migrate-data`) with `meta.json` (frozen launch parameters), `state.json`, harness session artifact (`runtime/session.jsonl` / `runtime/opencode.db` / `runtime/zcode.sqlite` / `runtime/codex-home/`), `events.jsonl` (redacted timeline), and `diff.json` (fresh `GIT_INDEX_FILE` tree-diff).
- **Concurrency & Write Safety**: Exclusive `O_EXCL` per-job lock (`jobs/<id>/lock`) + Git worktree-root write lock (`cwd-locks/<sha1>.lock`). Rejects duplicate `jobId` on `run` (`EEXIST`). Re-captures diff and re-checks `--allow-write` AFTER `--verify` finishes.
- **Host-side Localhost Web MCP Bridge**: Expands HTTP/HTTPS web/GitHub MCP headers once on host, skips `enabled: false` and blocked servers (`magpie`, `blender`, `chrome-devtools`, `playwright`), locks upstream URL/query/HTTP methods, and exposes an ephemeral `127.0.0.1:0` proxy with a per-run bearer token to all 4 harnesses.
- **Seatbelt Hardening (macOS)**: `--sandbox seatbelt` defaults to `(deny file-write* (subpath "/"))`, protects host config/credential dirs and job control files, denies cwd writes on read-only presets (`clean-room`), pins local models strictly to `[effectiveLocalPort, bridgePort]`, and also sandboxes `--verify` with scrubbed env + isolated `HOME`/`TMPDIR`.
- **No short timeout caps**: Default `--timeout-sec` is `0` (unlimited). Use `--max-turns <N>` (default `40` for `worker`, `30` for `clean-room`) to bound execution cleanly without aborting post-run `--verify`.

## CLI Reference

```bash
AGY_RELAY="$HOME/.gemini/config/plugins/agy-relay/bin/agy-relay.mjs"

# 1. Start a new resumable Worker session (Pi, OpenCode, ZCode, or Codex harness)
node "$AGY_RELAY" worker run \
  --cwd /path/to/repo \
  [--preset worker|clean-room] \
  [--harness pi|opencode|zcode|codex] \
  [--model <id>] \
  [--thinking <low|medium|high|xhigh|max>] \
  [--title "Short task title"] \
  [--allow-write "src/module/**" --allow-write "test/module.test.mjs"] \
  [--verify "npm test"] \
  [--web auto|on|off] \
  [--mcp server1,server2] \
  [--skill <skill-name-or-path>...] \
  [--sandbox none|seatbelt] \
  [--deny-root "$HOME"] \
  [--max-turns 40] \
  [--prompt-file /tmp/worker-brief.md] \
  --json

# 2. Resume an existing session (explicit <jobId> required; rejects expired/closed sessions)
node "$AGY_RELAY" worker resume <jobId> \
  [--verify "npm test"] \
  [--max-turns 20] \
  [--prompt-file /tmp/followup.md] \
  --json

# 3. Inspect active/recent jobs or a single job's detail (read-only)
node "$AGY_RELAY" worker status [--all] [--json]
node "$AGY_RELAY" worker status <jobId> [--json]

# 4. Inspect isolated GIT_INDEX_FILE diff for a job
node "$AGY_RELAY" worker diff <jobId> [--json]

# 5. Stop a running job or close & reclaim hot session files
node "$AGY_RELAY" worker stop <jobId> [--json]
node "$AGY_RELAY" worker close <jobId> [--force] [--json]

# 6. Manual garbage collection (24h TTL + 100 MB LRU cap)
node "$AGY_RELAY" worker gc [--ttl-hours 24] [--max-mb 100] [--dry-run] [--json]
```

## 4-Part Worker Brief Contract

Always structure non-trivial Worker prompts into four explicit sections:

1. **Goal**: Exact deliverable and acceptance criteria.
2. **Scope & Write Whitelist**: Exact files/globs the Worker may modify (mirror in `--allow-write` so the supervisor enforces it mechanically).
3. **Verification Command**: Exact command to run (mirror in `--verify` so the supervisor independently verifies exit status after the Worker finishes).
4. **Stop & Report if**: Explicit stop conditions (missing requirements, out-of-scope edits needed, or 2 consecutive failed fix attempts).

## Lifecycle Discipline

- Close finished jobs with `worker close <jobId>` once you have accepted their diff so hot session files (`session.jsonl`, `opencode.db`, `zcode.sqlite`, `events.jsonl`) are reclaimed immediately while keeping `state.json` and `usage-ledger.jsonl` intact.
- Never hardcode personal model IDs, channel names, or home paths in prompts or committed files; configure `defaultWorker` via `agy-relay config set-default-worker <modelId>` or the Sidecar panel.
