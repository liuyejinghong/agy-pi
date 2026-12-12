---
name: relay-review
description: Run clean-room read-only adversarial reviews and closed-book multi-model benchmarks across Pi, OpenCode, ZCode, and Codex harnesses via the local Agy Relay CLI (`~/.gemini/config/plugins/agy-relay/bin/agy-relay.mjs`).
---

# Agy Relay Review & Benchmark Skill

Use `~/.gemini/config/plugins/agy-relay/bin/agy-relay.mjs` to invoke external **Pi** (local Magpie or native logged-in providers), **OpenCode** (`--harness opencode` / `oc:<provider>/<model>`), **ZCode** (`--harness zcode` / `zc:<provider>/<model>`), or **Codex** (`--harness codex` / `cx:<provider>/<model>`) models with isolated config and strictly read-only tools (`read,grep,find,ls`).

> Isolation scope: daily `review` isolates harness config/env and restricts tools to read-only with `sandbox=none` (it does **not** restrict readable filesystem paths or freeze a mutable worktree). Use `exec --sandbox seatbelt` when OS-level default-deny-write filesystem/network isolation is required.

## When to Use

- Independent adversarial review of a non-trivial plan before implementation.
- Second opinion to break a 2-round bug loop.
- Post-gate review of high-risk code changes (concurrency, state transitions, persistence, security).
- Closed-book multi-model benchmarks (`bench`) where Gemini evaluates structured outputs as an independent judge.

Do **not** delegate routine coding edits to external models unless the user explicitly asks (for resumable external Workers, load `relay-worker`).

## CLI Reference

Binary path:

```bash
AGY_RELAY="$HOME/.gemini/config/plugins/agy-relay/bin/agy-relay.mjs"
```

Run `node "$AGY_RELAY" --help` for the full list of subcommands and flags.

### 1. Daily Read-Only Review (`review`) — Start Here

When using the user's configured `defaultReviewer`, invoke `review` directly without running `status` first. Pass the brief over **stdin** (avoiding hardcoded shared `/tmp` filenames that collide during parallel reviews):

```bash
node "$AGY_RELAY" review --cwd "$repo" --json <<'EOF'
<review brief>
EOF
```

Key flags:

```bash
node "$AGY_RELAY" review \
  [--cwd <dir>] \
  [--harness pi|opencode|zcode] \
  [--model <id>] \
  [--thinking <low|medium|high|xhigh|max>] \
  [--prompt-file <unique-path>] \
  [--at <file>...] \
  [--no-context-files] \
  [--allow-images] \
  [--timeout-sec <n|0|none>] \
  [--json] \
  [prompt]
```

- Runs with read-only tools (`read,grep,find,ls`) in `--cwd` (defaults to current working directory).
- Defaults to `defaultReviewer` and its `effectiveThinking` from `profiles.json`, with `--timeout-sec 0` (no timeout). **Never pass short `--timeout-sec` caps (e.g. `300`)** — omit `--timeout-sec` so deep multi-turn reviews finish naturally.
- If saving a brief to disk for archival or reuse, use a unique per-run path (e.g. `mktemp /tmp/relay-review-XXXXXX.md`) and delete it once the review completes.
- `review` returns `ok: false` (and non-zero exit) on unresolved error events, incomplete `stopReason`, silent ZCode model fallback, or empty final assistant replies, while preserving `partialText` and token telemetry in the error payload.

### 2. Code Review Integration with `review-standard`

When dispatching a `review-standard` code or codebase audit track to `agy-relay review`:

- **Coordinator prepares readable artifacts**: pin the commit, export the diff to a file, and pass `--cwd` plus absolute paths to project rules, implementation report, and diff file. Never put only a `git diff ...` shell command or bare skill name in the brief (`review` has no `bash`, no `write`, and disables implicit skill loading).
- **External reviewer returns findings in `finalText`**: expect `review-standard` §5 findings and actual file coverage in `finalText`. Coordinator persists outputs and runs any shell-based verification or reverse checks.
- **§9 Token accounting**: read `peakContextTokens`, `freshInputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `outputTokens`, and `costUsd` directly from the JSON result (or stderr summary in text mode).

### 3. Plan / Bug 4-Part Adversarial Brief

For plan reviews or breaking a 2-round bug loop, structure the brief into four sections:

1. **Problem & Constraints**: exact goal, invariants, failure symptoms, and non-negotiable constraints.
2. **Proposed Plan & Assumptions**: concrete steps plus every unverified assumption.
3. **File Paths to Inspect**: exact workspace paths (and line ranges) for the reviewer to read directly.
4. **Anti-Sycophancy Challenge Criteria**: skip praise; attack assumptions, edge cases, races, contract mismatches, and over-engineering; cite `file:line` for every claim; propose simpler alternatives or state "No blocking defects found" only after checking critical paths.

### 4. Closed-Book Benchmark Matrix (`bench`)

```bash
node "$AGY_RELAY" bench \
  --task-dir <dir> \
  [--bench-kind review|edit] \
  [--harness pi|opencode|zcode] \
  [--models <id1,id2|all-enabled>] \
  [--concurrency <N>] \
  [--prompt-file <unique-path>] \
  [--context-files] \
  [--timeout-sec <n|0|none>] \
  [--json] \
  [prompt]
```

- Copies `--task-dir` (excluding `.git`, `node_modules`, and escaping symlinks) into an isolated `/tmp/agy-relay-runs/run-*` workspace per model with `--no-context-files` by default.
- `--bench-kind edit` snapshots a fixed baseline git tree hash and diffs the final working tree against it (catching staged and committed edits too); diff-capture errors fail that model's result with `EDIFFFAILED`.
- Always pass `--json` and inspect `allOk`, `failedModels`, and each `results[].ok` before grading.

### 5. In-Place Execution Runner (`exec`)

```bash
node "$AGY_RELAY" exec \
  --cwd <dir> \
  [--harness pi|opencode|zcode] \
  [--model <id>] \
  [--thinking <lv>] \
  [--tools <csv|none>] \
  [--subagents off|self] \
  [--sandbox none|seatbelt] \
  [--deny-root <path>...] \
  [--allow-read-file <path>...] \
  [--base-url <url>] \
  [--no-context-files|--context-files] \
  [--allow-images] \
  [--json] \
  [prompt]
```

### 6. Diagnostics, ZCode CLI Login & Data Migration

Only run `status` / `ping` when selecting a non-default model or diagnosing gateway/auth issues:

```bash
node "$AGY_RELAY" status [--harness pi|opencode|zcode] [--json]
node "$AGY_RELAY" ping [--harness pi|opencode|zcode] [--model <id>] [--json]
node "$AGY_RELAY" config set-default <modelId>
node "$AGY_RELAY" config set-thinking <modelId> <level>
node "$AGY_RELAY" config enable|disable <modelId>
node "$AGY_RELAY" config set-roles <modelId> "<role1>,<role2>"
node "$AGY_RELAY" zcode-login [bigmodel|zai]
node "$AGY_RELAY" migrate-data [--dry-run] [--json]
```

## Async `run_command` Guidance

External reviews and benchmarks can take 30s to several minutes depending on reasoning depth:

- Call `run_command` with `WaitMsBeforeAsync: 10000` and `NotificationTimeoutSeconds: 300` (a reminder notification only — it does **not** kill `agy-relay`). Omit `--timeout-sec` so the default no-timeout (`0`) applies.
- Do **not** poll in a loop or run `sleep` while waiting; let the system notify you when the background command completes.
- Always remove any temporary `--prompt-file` you created in `/tmp` once the review finishes.
