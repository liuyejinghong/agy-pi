---
name: pi-worker
description: Dispatch, monitor, resume, verify, and reclaim containerized external Pi Worker sessions through the local Agy Pi CLI (`~/.gemini/config/plugins/agy-pi/bin/agy-pi.mjs`), with write-whitelist enforcement, localhost web MCP bridge, and Sidecar telemetry.
---

# Pi Resumable Worker Skill

Use `~/.gemini/config/plugins/agy-pi/bin/agy-pi.mjs worker ...` when the user explicitly asks to delegate a bounded engineering task to an external Magpie/Pi model as a resumable Worker.

## Core Architecture Guarantees

- **File-backed resumable sessions**: Each job lives under `~/.config/agy-pi/jobs/<jobId>/` with `meta.json` (frozen launch parameters), `state.json` (single-writer supervisor telemetry), `session.jsonl` (Pi conversation history), `events.jsonl` (redacted timeline), and `diff.json` (`GIT_INDEX_FILE` tree-diff).
- **Concurrency safety**: Exclusive `O_EXCL` per-job lock (`jobs/<id>/lock`) + per-cwd lock (`cwd-locks/<sha1>.lock` for writable presets).
- **Host-side localhost Web MCP Bridge**: When `--web auto|on` is active and whitelisted HTTP/HTTPS web/GitHub MCP servers exist in `~/.pi/agent/mcp.json`, the host supervisor expands headers once, starts an ephemeral `127.0.0.1:0` proxy with a per-run `x-agy-pi-bridge-token`, and wires `-e builtin:mcp -e builtin:tool-search` + `mcp__*`. Heavy browser/GUI MCPs (`magpie`, `blender`, `chrome-devtools`, `playwright`) are never exposed.
- **Seatbelt hardening (macOS)**: `--sandbox seatbelt` pins outbound localhost traffic to `[gatewayPort, bridgePort]`, removes blanket Unix socket access, strips proxy env vars, and allows read-write only to `--cwd` and `jobDir`.
- **No short timeout caps**: Default `--timeout-sec` is `0` (unlimited). Use `--max-turns <N>` (default `40` for `worker`, `30` for `clean-room`) to bound execution at clean `turn_end` boundaries.

## CLI Reference

```bash
AGY_PI="$HOME/.gemini/config/plugins/agy-pi/bin/agy-pi.mjs"

# 1. Start a new resumable Worker session
node "$AGY_PI" worker run \
  --cwd /path/to/repo \
  [--preset worker|clean-room] \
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
node "$AGY_PI" worker resume <jobId> \
  [--verify "npm test"] \
  [--max-turns 20] \
  [--prompt-file /tmp/followup.md] \
  --json

# 3. Inspect active/recent jobs or a single job's detail (read-only)
node "$AGY_PI" worker status [--all] [--json]
node "$AGY_PI" worker status <jobId> [--json]

# 4. Inspect isolated GIT_INDEX_FILE diff for a job
node "$AGY_PI" worker diff <jobId> [--json]

# 5. Stop a running job or close & reclaim hot session files
node "$AGY_PI" worker stop <jobId> [--json]
node "$AGY_PI" worker close <jobId> [--force] [--json]

# 6. Manual garbage collection (24h TTL + 100 MB LRU cap)
node "$AGY_PI" worker gc [--ttl-hours 24] [--max-mb 100] [--dry-run] [--json]
```

## 4-Part Worker Brief Contract

Always structure non-trivial Worker prompts into four explicit sections:

1. **Goal**: Exact deliverable and acceptance criteria.
2. **Scope & Write Whitelist**: Exact files/globs the Worker may modify (mirror in `--allow-write` so the supervisor enforces it mechanically).
3. **Verification Command**: Exact command to run (mirror in `--verify` so the supervisor independently verifies exit status after the Worker finishes).
4. **Stop & Report if**: Explicit stop conditions (missing requirements, out-of-scope edits needed, or 2 consecutive failed fix attempts).

## Lifecycle Discipline

- Close finished jobs with `worker close <jobId>` once you have accepted their diff so `session.jsonl` and `events.jsonl` are reclaimed immediately while keeping `state.json` and `usage-ledger.jsonl` intact.
- Never hardcode personal model IDs, channel names, or home paths in prompts or committed files; configure `defaultWorker` via `agy-pi config set-default-worker <modelId>` or the Sidecar panel.
