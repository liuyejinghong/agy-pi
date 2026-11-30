---
name: pi-review
description: Run clean-room read-only adversarial reviews and closed-book multi-model benchmarks through the local Agy Pi CLI (`~/.gemini/config/plugins/agy-pi/bin/agy-pi.mjs`), synced with Magpie and `~/.config/agy-pi/profiles.json`.
---

# Pi Review & Benchmark Skill

Use `~/.gemini/config/plugins/agy-pi/bin/agy-pi.mjs` to invoke external Pi models through the local Magpie gateway in an isolated, clean-room sandbox.

## When to Use

- Independent adversarial review of a non-trivial plan before implementation.
- Second opinion to break a 2-round bug loop.
- Post-gate review of high-risk code changes (concurrency, state transitions, persistence, security).
- Closed-book multi-model benchmarks (`bench`) where Gemini evaluates structured outputs as an independent judge.

Do **not** delegate routine coding edits to external Pi models unless the user explicitly asks.

## CLI Reference

Binary path:

```bash
AGY_PI="$HOME/.gemini/config/plugins/agy-pi/bin/agy-pi.mjs"
```

### 1. Inspect Roster & Gateway Status

```bash
node "$AGY_PI" status [--json]
```

Reads Magpie's `~/.pi/agent/models.json` and `~/.config/agy-pi/profiles.json` without spawning `pi`, plus checks local Magpie gateway reachability.

### 2. Connectivity Smoke Test (`ping`)

```bash
node "$AGY_PI" ping [--model <id>] [--json]
```

When `--model` is omitted, `agy-pi` selects `testModel` (preferring an enabled free model, falling back to `defaultReviewer`).

### 3. Read-Only Adversarial Review (`review`)

```bash
node "$AGY_PI" review \
  [--model <id>] \
  [--thinking <low|medium|high|xhigh|max>] \
  [--prompt-file <path>] \
  [--at <file>...] \
  [--no-context-files] \
  [--timeout-sec <N>] \
  [--json] \
  [prompt]
```

- Runs in read-only tool mode (`read,grep,find,ls`) in the current workspace.
- Defaults to `defaultReviewer` and its configured `effectiveThinking` from `~/.config/agy-pi/profiles.json`.
- For long briefs, write the prompt to a temporary file and pass `--prompt-file <path>` to avoid shell quoting issues.

### 4. In-Place Execution Runner (`exec`)

```bash
node "$AGY_PI" exec \
  --cwd <dir> \
  [--model <id>] \
  [--thinking <low|medium|high|xhigh|max>] \
  [--prompt-file <path>] \
  [--tools <csv|none>] \
  [--subagents off|self] \
  [--sandbox none|seatbelt] \
  [--deny-root <path>...] \
  [--allow-read-file <path>...] \
  [--base-url <url>] \
  [--no-context-files|--context-files] \
  [--allow-images] \
  [--timeout-sec <N>] \
  [--json] \
  [prompt]
```

- Runs `pi` in-place inside `--cwd <dir>` (no workspace copy) using isolated copied `auth.json`/`models.json` (`0600`), an empty `agents/` directory, and a `python -> python3` shim in `runDir/bin`.
- Uses `--no-context-files` by default (pass `--context-files` to opt in).
- `--tools <csv|none>` sets the tool allowlist (default `read,bash,edit,write,grep,find,ls`; `none` passes `--no-tools`).
- `--base-url <url>` rewrites `providers.magpie.baseUrl` in the isolated `models.json` copy.
- `--sandbox seatbelt` (macOS) wraps `pi` in `/usr/bin/sandbox-exec` denying `--deny-root` paths and outbound non-localhost network while allowing `--cwd`, `runDir`, `pi` runtime, and `--allow-read-file` literals.
- `--subagents self` explicitly loads `pi-subagents-lite` with an isolated `subagents-lite.json` (self-model inheritance, no implicit context/extensions/skills, concurrency 2) and rolls subagent token/cost usage into JSON telemetry (`cacheWriteTokens`, `piVersion`, `subagentsMode`, `subagentRuns`).

### 5. Closed-Book Benchmark Matrix (`bench`)

```bash
node "$AGY_PI" bench \
  --task-dir <dir> \
  [--bench-kind review|edit] \
  [--models <id1,id2|all-enabled>] \
  [--concurrency <N>] \
  [--prompt-file <path>] \
  [--context-files] \
  [--timeout-sec <N>] \
  [--json] \
  [prompt]
```

- Copies `--task-dir` (excluding `.git` and `node_modules`) into an isolated `/tmp/agy-pi-runs/run-*` workspace per model.
- Uses `--no-context-files` by default for strict closed-book isolation (pass `--context-files` only when intentionally testing repo instruction files).
- `--bench-kind review` restricts tools to `read,grep,find,ls`.
- `--bench-kind edit` initializes a temporary git repo in the isolated copy, enables edit tools, and returns a clean `git diff` per model without touching the source directory.
- Always pass `--json` so you receive structured per-model outputs (`actualModel`, `actualThinking`, `finalText`, `diff`, `turns`, `peakContextTokens`, `outputTokens`, `costUsd`, `durationMs`, `stopReason`) for Gemini to grade as an independent judge.

### 6. Local Profile Management (`config`)

```bash
node "$AGY_PI" config set-default <model-id>
node "$AGY_PI" config set-thinking <model-id> <level>
node "$AGY_PI" config enable <model-id>
node "$AGY_PI" config disable <model-id>
node "$AGY_PI" config set-roles <model-id> "<role1>,<role2>"
```

Writes atomically to `~/.config/agy-pi/profiles.json` (`0600`).

## 4-Part Adversarial Plan Review Brief

When calling `review` on a plan or tricky bug, structure the brief into four explicit sections:

1. **Problem & Constraints**: Exact goal, invariants, failure symptoms, and non-negotiable constraints.
2. **Proposed Plan & Assumptions**: The concrete steps you plan to take, plus every assumption you are relying on (explicitly list what you have *not* verified yet).
3. **File Paths to Inspect**: Exact workspace paths (and line ranges if helpful) the reviewer should read directly with its read-only tools.
4. **Anti-Sycophancy Challenge Criteria**: Instruct the reviewer to:
   - Skip praise and pleasantries.
   - Attack assumptions, edge cases, race conditions, contract mismatches, and over-engineering.
   - Cite concrete `file:line` evidence for every claim.
   - Propose a simpler alternative if one exists, or explicitly state "No blocking defects found" only after verifying the critical paths.

Example brief template:

```bash
cat <<'EOF' > /tmp/pi-review-brief.md
## 1. Problem & Constraints
<what we are solving and hard constraints>

## 2. Proposed Plan & Assumptions
- Step 1: ...
- Assumption A (unverified): ...

## 3. Files to Inspect
- src/module/foo.ts
- src/module/bar.ts

## 4. Challenge Criteria
Be strictly adversarial. Do not praise. Verify claims against the files above.
Report only concrete defects, invalid assumptions, edge-case failures, or simpler alternatives with file:line citations.
EOF

node "$AGY_PI" review --prompt-file /tmp/pi-review-brief.md --json
```

## Async `run_command` Guidance

External Pi reviews and benchmarks can take 30s to several minutes depending on reasoning level and matrix size:

- Call `run_command` with `WaitMsBeforeAsync: 10000` and `NotificationTimeoutSeconds: 300` (for multi-model `bench` matrices, match `--timeout-sec`, e.g., `600`).
- Do **not** poll in a loop or run `sleep` while waiting; let the system notify you when the background command completes.
- Always clean up any temporary prompt file you created in `/tmp` once the review finishes.
