---
name: pi-review
description: Run clean-room read-only adversarial reviews and closed-book multi-model benchmarks through the local Agy Pi CLI (`~/.gemini/config/plugins/agy-pi/bin/agy-pi.mjs`), synced with Magpie and `~/.config/agy-pi/profiles.json`.
---

# Pi Review & Benchmark Skill

Use `~/.gemini/config/plugins/agy-pi/bin/agy-pi.mjs` to invoke external **Pi** (local Magpie or native logged-in providers) or **OpenCode** (`--harness opencode` / `oc:<provider>/<model>`) models with isolated config and strictly read-only tools (`read,grep,find,ls`).

> Isolation scope: daily `review` isolates Pi/OpenCode config/env and restricts tools to `read,grep,find,ls` with `sandbox=none` (it does **not** restrict readable filesystem paths or freeze a mutable worktree). Use `exec --sandbox seatbelt` when OS-level filesystem/network isolation is required.

## When to Use

- Independent adversarial review of a non-trivial plan before implementation.
- Second opinion to break a 2-round bug loop.
- Post-gate review of high-risk code changes (concurrency, state transitions, persistence, security).
- Closed-book multi-model benchmarks (`bench`) where Gemini evaluates structured outputs as an independent judge.

Do **not** delegate routine coding edits to external Pi models unless the user explicitly asks (for resumable external Workers, load `pi-worker`).

## CLI Reference

Binary path:

```bash
AGY_PI="$HOME/.gemini/config/plugins/agy-pi/bin/agy-pi.mjs"
```

Run `node "$AGY_PI" --help` for the full list of subcommands and flags.

### 1. Daily Read-Only Review (`review`) — Start Here

When using the user's configured `defaultReviewer`, invoke `review` directly without running `status` first. Pass the brief over **stdin** (avoiding hardcoded shared `/tmp` filenames that collide during parallel reviews):

```bash
node "$AGY_PI" review --cwd "$repo" --json <<'EOF'
<review brief>
EOF
```

Key flags:

```bash
node "$AGY_PI" review \
  [--cwd <dir>] \
  [--harness pi|opencode] \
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
- Defaults to `defaultReviewer` and its `effectiveThinking` from `~/.config/agy-pi/profiles.json`, with `--timeout-sec 0` (no timeout). **Never pass short `--timeout-sec` caps (e.g. `300`)** — omit `--timeout-sec` so deep multi-turn reviews finish naturally.
- If saving a brief to disk for archival or reuse, use a unique per-run path (e.g. `mktemp /tmp/pi-review-XXXXXX.md`) and delete it once the review completes.
- `review` returns `ok: false` (and non-zero exit) on unresolved error events, incomplete `stopReason`, or empty final assistant replies, while preserving `partialText` and token telemetry in the error payload.

### 2. Code Review Integration with `review-standard`

When dispatching a `review-standard` code or codebase audit track to `agy-pi review`:

- **Coordinator prepares readable artifacts**: pin the commit, export the diff to a file, and pass `--cwd` plus absolute paths to project rules, implementation report, and diff file. Never put only a `git diff ...` shell command or bare skill name in the brief (`review` has no `bash`, no `write`, and disables implicit skill loading).
- **External reviewer returns findings in `finalText`**: expect `review-standard` §5 findings and actual file coverage in `finalText`. Coordinator persists outputs and runs any shell-based verification or reverse checks.
- **§9 Token accounting**: read `peakContextTokens`, `freshInputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `outputTokens`, and `costUsd` directly from the JSON result (or stderr summary in text mode). Do not hunt for Pi session transcripts (`--no-session` cleans up `runDir` on exit), and do not double-count Pi usage into the parent session.

### 3. Plan / Bug 4-Part Adversarial Brief

For plan reviews or breaking a 2-round bug loop (outside `review-standard` diff templates), structure the brief into four sections:

1. **Problem & Constraints**: exact goal, invariants, failure symptoms, and non-negotiable constraints.
2. **Proposed Plan & Assumptions**: concrete steps plus every unverified assumption.
3. **File Paths to Inspect**: exact workspace paths (and line ranges) for the reviewer to read directly.
4. **Anti-Sycophancy Challenge Criteria**: skip praise; attack assumptions, edge cases, races, contract mismatches, and over-engineering; cite `file:line` for every claim; propose simpler alternatives or state "No blocking defects found" only after checking critical paths.

### 4. Closed-Book Benchmark Matrix (`bench`)

```bash
node "$AGY_PI" bench \
  --task-dir <dir> \
  [--bench-kind review|edit] \
  [--models <id1,id2|all-enabled>] \
  [--concurrency <N>] \
  [--prompt-file <unique-path>] \
  [--context-files] \
  [--timeout-sec <n|0|none>] \
  [--json] \
  [prompt]
```

- Copies `--task-dir` (excluding `.git` and `node_modules`) into an isolated `/tmp/agy-pi-runs/run-*` workspace per model with `--no-context-files` by default.
- `--bench-kind edit` initializes a temporary git repo and captures `git diff`; diff-capture failures mark that model's result `ok: false` with the error instead of returning an empty diff.
- Always pass `--json` and inspect `allOk`, `failedModels`, and each `results[].ok` before grading so failed/absent models are listed explicitly and never treated as zero-output participants.

### 5. In-Place Execution Runner (`exec`)

```bash
node "$AGY_PI" exec \
  --cwd <dir> \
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

- Runs `pi` in-place inside `--cwd` using `--no-context-files` by default.
- `--sandbox seatbelt` (macOS) wraps `pi` in `/usr/bin/sandbox-exec`, denying `--deny-root` and outbound non-localhost network while allowing `--cwd`, `runDir`, `pi` runtime, and `--allow-read-file`.
- `--subagents self` loads `pi-subagents-lite` with self-model inheritance (concurrency 2) and rolls subagent token/cost usage into JSON telemetry.

### 6. Diagnostics, Non-Default Models & Profile Config

Only run `status` / `ping` when selecting a non-default model or diagnosing gateway/auth issues:

```bash
node "$AGY_PI" status [--harness pi|opencode] [--json]
node "$AGY_PI" ping [--harness pi|opencode] [--model <id>] [--json]
node "$AGY_PI" config set-default <modelId>
node "$AGY_PI" config set-thinking <modelId> <level>
node "$AGY_PI" config enable|disable <modelId>
node "$AGY_PI" config set-roles <modelId> "<role1>,<role2>"
```

(For worker defaults such as `config set-default-worker`, see `pi-worker` or `node "$AGY_PI" --help`.)

## Async `run_command` Guidance

External Pi reviews and benchmarks can take 30s to several minutes depending on reasoning depth:

- Call `run_command` with `WaitMsBeforeAsync: 10000` and `NotificationTimeoutSeconds: 300` (a reminder notification only — it does **not** kill `agy-pi`). Omit `--timeout-sec` on `agy-pi` so the default no-timeout (`0`) applies.
- Do **not** poll in a loop or run `sleep` while waiting; let the system notify you when the background command completes.
- Always remove any temporary `--prompt-file` you created in `/tmp` once the review finishes.
