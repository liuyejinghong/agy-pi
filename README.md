# Agy Pi

![Version](https://img.shields.io/badge/version-0.3.1-blue) ![License](https://img.shields.io/badge/license-MIT-green) ![Runtime](https://img.shields.io/badge/node.js-22%2B-brightgreen) ![Dependencies](https://img.shields.io/badge/npm%20dependencies-0-brightgreen)

Dual-harness (**Pi** + **OpenCode**) model manager & Worker telemetry Sidecar panel, resumable containerized external Worker runtime, host-side localhost HTTP MCP bridge, clean-room read-only adversarial reviewer, and closed-book benchmark runner for **Google Antigravity** — with **zero external npm dependencies**.

**Agy Pi** 是面向 Google Antigravity 的双 Harness（**原生 Pi + OpenCode CLI**）外部模型与 Worker 管理插件：自动同步 Pi 全量已登录 Provider（含 OAuth、API Key 与本地 Magpie）及 OpenCode 模型目录 + 三标签实时遥测侧栏 + 宿主侧 localhost MCP 桥 + 洁净室只读对抗审查 + 跨 Harness 闭卷多模型评测，纯 Node.js ESM 实现，零外部 npm 依赖，所有状态仅落在本机。

---

## Core Capabilities / 核心能力

### 1. Resumable External Worker Runtime (`worker`) / 可续聊外部 Worker 运行时

Delegate a bounded engineering task to an external Pi model as a **file-backed, multi-turn job** that you can monitor, stop, resume, verify, and reclaim.

- **2 flat presets** (`--preset worker|clean-room`) — no inheritance trees, just explicit capabilities (see table below).
- **Dynamic context compaction** — `reserveTokens` / `keepRecentTokens` are derived from each model's `contextWindow` and `maxTokens` in the Magpie catalog; nothing is hard-coded per model.
- **Explicit `<jobId>` multi-turn `resume`** — re-attaches to `runtime/session.jsonl` with the frozen launch parameters from `meta.json`. Only `--verify`, `--max-turns`, `--timeout-sec`, and the prompt can be overridden. Missing / closed / expired sessions fail fast with `SESSION_EXPIRED`.
- **`O_EXCL` locking** — per-job `jobs/<jobId>/lock` plus a per-realpath `cwd-locks/<sha1>.lock` for writable presets. Locks record `pid` + process start time, so stale locks are reclaimed safely and live ones are never stolen (PID-reuse safe).
- **`GIT_INDEX_FILE` tree-diff attribution** — a temporary index (seeded from a read-only copy of the real one) captures `git write-tree` before/after each run; `git diff --name-status -z` / `--numstat -z` yields per-file `+/-` and a patch (capped at 512 KB). Your `.git/index` is never touched.
- **Mechanical `--allow-write <glob>...` enforcement** — any changed file outside the globs fails the job with `EWHITELIST` and a `WHITELIST_VIOLATION` alert. Requires a valid git workspace (fails early otherwise).
- **Supervisor `--verify <cmd>`** — the supervisor (not the model) runs the command via `sh -c` in `--cwd` after a clean exit; non-zero status → `EVERIFY` + `VERIFY_FAILED` alert.
- **`turn_end` `--max-turns <n>` cutoff** — enforced only at clean turn boundaries; hitting the limit emits `MAX_TURNS_REACHED` and leaves the job resumable (`idle`), never `failed`.
- **Idempotent `usage-ledger.jsonl`** — one entry per run, keyed `<jobId>#<runSeq>`, appended in `finally` under an exclusive lock (crashes and timeouts are still accounted for).
- **`close` hot-file reclamation** — deletes `session.jsonl` / `events.jsonl` / ephemeral `auth.json` / `mcp.json` immediately, keeps `meta.json` / `state.json` / `diff.json`.
- **CLI-triggered `gc`** — 24h TTL pass then 100 MB LRU cap (oldest non-running first), every removal re-verified under the job lock; `--dry-run` supported. A lazy GC also runs after each worker run, throttled to once per 30 minutes.

| Preset | Tools | Web / MCP bridge | Write | Context files | Skills | Default `--max-turns` |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| `worker` | `read,bash,edit,write,grep,find,ls` | ✅ | ✅ | ✅ | ✅ | `40` |
| `clean-room` | `read,grep,find,ls` | ❌ | ❌ | ❌ | ❌ | `30` |

Both presets run with `--no-extensions`, `defaultProjectTrust: never`, and `enableInstallTelemetry: false`. The `worker` preset appends a 5-rule **Worker Charter** (read before edit, stay in whitelist, verify honestly, stop & report, summarize) to the system prompt.

### 2. Host-Side Localhost HTTP MCP Bridge / 宿主侧 localhost MCP 桥

Workers get web/GitHub MCP tools **without direct internet access or credential exposure**.

- Discovers servers from `~/.pi/agent/mcp.json`; only `http:` / `https:` `url` entries are eligible — **stdio `command` servers are never exposed**.
- **Hard blocklist**: `magpie`, `blender`, `chrome-devtools`, `playwright` (substring match) are always skipped.
- Selection: explicit `--mcp name1,name2` allowlist, or auto-match on web keywords (`web`, `search`, `fetch`, `github`, `exa`, `tavily`, `perplexity`, `brave`, `context7`, `deepwiki`, `docs`, `firecrawl`), or `allowWorker: true` / `webBridge: true` in the server definition.
- **Header expansion on the host, once**: `!command` runs via `sh -c` (5s timeout) and `${ENV}` is substituted at bridge start — the worker never sees the raw secret, only the ephemeral proxy.
- Ephemeral **`127.0.0.1:0`** listener with a per-run **`x-agy-pi-bridge-token`** (24 random bytes, constant-time compare → `403` otherwise).
- **`redirect: 'manual'`** upstream so host-expanded headers cannot leak cross-origin; request/response headers are allowlisted (`content-type`, `accept`, `mcp-session-id`, `mcp-protocol-version`, `last-event-id` / `cache-control`).
- 8 MB request-body cap, 60s idle timeout (`504`), upstream failures → `502`.
- Worker side wires `-e builtin:mcp -e builtin:tool-search` and `mcp__*` tools (`tool_search` added for deferred servers); `--web auto|on|off` (default `auto`) — the bridge only starts when the preset allows web **and** ≥1 server is discovered.

### 3. 3-Tab Sidecar Telemetry Panel / 三标签实时遥测侧栏

Zero-CDN Sidecar UI in Antigravity's auxiliary pane (native light/dark theme sync, bilingual labels via `sidecars/panel/i18n.js`).

| Tab | What you get / 内容 |
| :--- | :--- |
| **Workers** | Live cards: Turns, Peak Ctx, Cache %, `tok/s` or TTFT, Cost, Alerts (`RETRY_LOOP`, `MAX_TURNS_REACHED`, `WHITELIST_VIOLATION`, `VERIFY_FAILED`), current activity, diff summary. Inline **Events / Diff / Info** drawer (last 40 events, per-file `+/-`, patch preview). Scoped **Stop** (running) / **Close** (finished) buttons. **Visibility-gated polling**: `2s` while running / `2.5s` stat-gated auto-discovery while idle & visible (`0` polling when hidden, exponential backoff to `16s` on errors). |
| **Models & Runtimes** | Magpie auto-synced catalog: `defaultReviewer` / `defaultWorker` badges, reasoning tiers, free-model tag, role tags (add / remove), "Other Magpie models" list, **Connectivity test** (45s `ping`), and runtime preset cards (tools, web / write flags, `defaultMaxTurns`, optional CLI tools detected on `PATH`). |
| **Usage** | `usage-ledger.jsonl` aggregation over **7d / 30d** windows: runs, cost, fresh / cache-read / cache-write / output tokens, cache hit rate, per-model and per-day breakdown. |

**Read-only `GET` endpoints never mutate job state or run GC.** The only write paths are the explicit `POST` actions (`/api/profile`, `/api/test-connection`, `/api/workers/stop`, `/api/workers/close`).

### 4. Clean-Room Reviewer (`review`), Sandboxed Exec (`exec`), Closed-Book Benchmark (`bench`)

- **`review`** — read-only adversarial review with `read,grep,find,ls` in your workspace (`--cwd`, default: current dir). Isolates Pi config/env under `/tmp/agy-pi-runs/run-*` with `--no-session`, `--no-mcp`, `--no-skills`, `--no-extensions`, `--no-approve`, and proxy vars stripped (default `sandbox=none`, so readable filesystem paths are not OS-sandboxed; use `exec --sandbox seatbelt` when OS-level isolation is needed). Enforces completion checks (unresolved `error` events, incomplete `stopReason`, or empty final replies return `ok: false` while preserving `partialText` and telemetry), emits single-copy `finalText` JSON (no duplicate `reply` field), and maps directly to [`review-standard`](https://github.com/liuyejinghong/review-standard) §9 accounting (`peakContextTokens`, `freshInputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `outputTokens`). Defaults to `defaultReviewer` + its configured thinking level.
- **`exec`** — runs `pi` **in-place** inside `--cwd` with an isolated copied `auth.json` / `models.json` (`0600`), `--tools <csv|none>` (default `read,bash,edit,write,grep,find,ls`), `--subagents off|self` (self-model `pi-subagents-lite`, token/cost rolled into telemetry), `--base-url` override, optional `--sandbox seatbelt`, and `--no-context-files` by default.
- **`bench`** — closed-book matrix: copies `--task-dir` (excluding `.git` / `node_modules`) into an isolated workspace per model. `--bench-kind review` (read-only) or `edit` (temporary git repo, edit tools, clean `git diff` per model; diff-capture errors fail that result with `EDIFFFAILED` rather than silently returning an empty diff). `--models all-enabled` (default) or an explicit list, `--concurrency` (default `3`), `--no-context-files` by default. JSON output includes `allOk` and `failedModels` so absent/failed models are never missed during judging.

---

## Architecture & Security Boundaries / 架构与安全边界

### Local-only state (`~/.config/agy-pi/`, override with `AGY_PI_CONFIG_DIR`)

```
~/.config/agy-pi/
├── profiles.json              # enabled models, defaultReviewer, defaultWorker, testModel, thinking, roles (0600)
├── usage-ledger.jsonl         # idempotent per-run usage (<jobId>#<runSeq>)
├── .gc-last-run               # lazy-GC throttle stamp (30 min)
├── cwd-locks/<sha1-16>.lock   # per-realpath workspace lock (writable presets)
└── jobs/<jobId>/              # jobId = w-YYYYMMDD-HHMMSS-<hex6>
    ├── meta.json              # frozen launch parameters (written once at `worker run`)
    ├── state.json             # single-writer supervisor telemetry (atomic write, ~1s flush)
    ├── events.jsonl           # redacted timeline (tool_start/end, turn_metrics, compaction, verification)
    ├── diff.json              # GIT_INDEX_FILE tree diff + patch (≤512 KB)
    ├── lock                   # O_EXCL per-job lock: pid + start time + action
    ├── seatbelt.sb            # generated profile (only with --sandbox seatbelt)
    └── runtime/               # the only RW path under seatbelt
        ├── session.jsonl      # Pi conversation — the resume target
        ├── home/ tmp/         # sandboxed HOME / TMPDIR
        ├── bin/python         # python → python3 shim
        └── agent/             # isolated PI_CODING_AGENT_DIR: settings.json, models.json, auth.json*, mcp.json*
```

\* ephemeral — deleted in `finally` when the run ends. All files are created `0600`, directories `0700`; `meta.json` / `state.json` / `profiles.json` are written atomically (temp file + rename).

**Job statuses**: `running` → `idle` (resumable) | `completed` (read-only preset) | `failed` | `stopped` | `orphaned` (supervisor died) → `closed`. `worker status` and the panel compute an *effective* status by checking whether the recorded lock holder (pid + start time) or supervisor PID is still alive — a dead supervisor yields `orphaned` instead of a phantom `running`.

### macOS Seatbelt hardening (`--sandbox seatbelt`)

Wraps the `pi` process in `/usr/bin/sandbox-exec -f seatbelt.sb` (macOS only):

- **Filesystem**: read-write granted only to `--cwd` and `jobDir/runtime/` — never the parent `jobDir`, so `meta.json`, `state.json`, and `lock` are protected from the sandboxed process. `--deny-root <path>` adds `(deny file-read* file-write* (subpath …))`; `--allow-read-file <path>` adds literal read grants.
- **Network**: For local gateway models (Magpie), `(deny network-outbound)`, then `allow` only `localhost:<gatewayPort>` and `localhost:<bridgePort>` with `strictSockets` and proxy env vars stripped. For direct remote models (native Pi OAuth/API or OpenCode remote providers), filesystem `deny-root` isolation remains enforced while proxy env vars and outbound network access are preserved.
- **Credential & secret hygiene**:
  - For non-OAuth Pi providers (`magpie`, API keys), `auth.json` is **sanitized before copy** (`copySanitizedAuth` drops rotating OAuth entries); on parse failure the copy is refused.
  - For OAuth Pi providers (e.g. subscription OAuth with DPoP/refresh tokens), `agent/auth.json` is mounted as a **symlink** to `~/.pi/agent/auth.json` so Pi's `proper-lockfile` locking and in-place writes safely refresh tokens without losing rotated refresh tokens; cleanup unlinks only the symlink.
  - OpenCode runs use per-job isolated `OPENCODE_DB` (`runtime/opencode.db`) and ephemeral `OPENCODE_CONFIG` (`runtime/opencode.json`, deleted in `finally`) that disables all host MCP servers and injects only the run's localhost `mcp-bridge` and preset permissions.
- `models.json` is copied `0600`; `--base-url` rewrites `providers.magpie.baseUrl` in the **copy only**.
- Only an allowlisted env set (`PATH`, `HOME`, `LANG`, …) reaches the child; `images.blockImages` unless `--allow-images`.
- Redaction is applied to `events.jsonl`, job titles, and prompt previews (bearer / basic tokens, `sk-…`, `gh?_…`, `AIza…`, `xox…`, `AKIA…`, and `key=value` secrets).
- `profiles.json` lives outside the repository and is `.gitignore`d; never commit model IDs, channel names, or home paths.

---

## Prerequisites / 前置条件

1. **Node.js 22+**
2. **`pi` CLI** *(for Pi harness)* — resolved via `AGY_PI_BIN`, then `~/.local/bin/pi`, then `PATH`. Automatically discovers all authenticated providers from `~/.pi/agent/models-store.json`, `auth.json`, and `models.json` (including local Magpie gateway if configured).
3. **`opencode` CLI** *(optional, for OpenCode harness)* — resolved via `AGY_OPENCODE_BIN`, then `~/.opencode/bin/opencode`, then `PATH`. Automatically discovers available models via `opencode api --standalone GET /api/model` (cached with stat signatures).
4. *(Optional)* macOS for `--sandbox seatbelt`; `pi-subagents-lite` installed under `~/.pi/agent/npm/` for Pi `--subagents self`.

---

## Installation / 安装

### From GitHub / 通过 GitHub 安装

```bash
agy plugin install https://github.com/liuyejinghong/agy-pi
```

### Local Development / 本地校验与安装

```bash
agy plugin validate --strict .
node --test test/*.test.mjs
agy plugin install .
```

After enabling **Agy Pi** in Antigravity Customizations, open the right auxiliary pane and select **Agy Pi** to enable Magpie models, set `defaultReviewer` / `defaultWorker`, and pin thinking levels.

---

## CLI Quickstart / 命令行快速上手

When installed as an Antigravity plugin the CLI lives at `~/.gemini/config/plugins/agy-pi/bin/agy-pi.mjs` (or `./bin/agy-pi.mjs` in a checkout). Every command accepts `--json`; on failure the error is emitted as JSON (`{ ok: false, error, …result }`) with exit code `1`.

> **Timeouts**: `--timeout-sec` defaults to `0` (unlimited) for `review` / `exec` / `bench` / `worker`; `0 | none | off` all mean unlimited. `ping` defaults to `45`. Bound Worker runs with `--max-turns` instead of wall-clock timeouts.

```bash
AGY_PI="$HOME/.gemini/config/plugins/agy-pi/bin/agy-pi.mjs"

# 1. Clean-room read-only adversarial review (defaultReviewer, pass brief via stdin to avoid shared /tmp collisions)
node "$AGY_PI" review --cwd ./my-repo --json <<'EOF'
Find token-refresh race conditions in src/auth.ts. Cite file:line.
EOF
# Use a unique per-run file (e.g. mktemp) if archiving briefs; select non-default model explicitly when needed:
node "$AGY_PI" review --cwd ./my-repo --model channel-a/model-pro --thinking high \
  --at src/auth.ts --no-context-files --json "Audit error recovery paths."

# 2. Diagnostics & non-default model lookup (only needed when picking another model or checking gateway health)
node "$AGY_PI" status
node "$AGY_PI" status --json
node "$AGY_PI" ping --json

# 3. In-place exec with Seatbelt + self-subagents
node "$AGY_PI" exec --cwd ./sandbox-workdir --model channel-a/model-pro \
  --subagents self --sandbox seatbelt --deny-root "$HOME" \
  --json "Fix the failing unit test in this directory."

# 5. Closed-book benchmark across all enabled models (3 in parallel)
node "$AGY_PI" bench --task-dir ./bench-tasks/sample --bench-kind review \
  --models all-enabled --concurrency 3 --json \
  "Identify all correctness bugs with file:line citations."

# 6. Dispatch → monitor → resume → verify → reclaim a Worker
node "$AGY_PI" worker run --cwd ./my-repo --preset worker \
  --title "Fix parser edge case" --model channel-b/model-worker --thinking high \
  --allow-write "src/parser.mjs" --allow-write "test/parser*.mjs" \
  --verify "node --test test/parser.test.mjs" --max-turns 40 \
  --web auto --mcp github,docs --skill pi-worker \
  --json "Fix empty-input handling in src/parser.mjs and make the tests pass."

node "$AGY_PI" worker status               # list open jobs
node "$AGY_PI" worker status <jobId> --json
node "$AGY_PI" worker diff <jobId>         # GIT_INDEX_FILE tree diff

# Follow-up turn on the same session (frozen params; override verify / max-turns only)
node "$AGY_PI" worker resume <jobId> --verify "node --test test/parser.test.mjs" \
  --json "Also cover null-byte input."

node "$AGY_PI" worker stop <jobId>         # SIGTERM → SIGKILL (1.5s grace) to the verified process tree
node "$AGY_PI" worker close <jobId>        # reclaim session/events; marks sessionExpired
node "$AGY_PI" worker gc --dry-run         # preview 24h TTL + 100 MB LRU evictions
node "$AGY_PI" worker gc --ttl-hours 12 --max-mb 50

# 7. Profile management (~/.config/agy-pi/profiles.json)
node "$AGY_PI" config set-default channel-a/model-pro
node "$AGY_PI" config set-default-worker channel-b/model-worker
node "$AGY_PI" config set-thinking channel-a/model-pro high
node "$AGY_PI" config enable free/smoke-model
node "$AGY_PI" config disable channel-b/model-worker
node "$AGY_PI" config set-roles channel-a/model-pro reviewer,planner
```

---

## CLI Reference / 命令行参考

| Command | Required | Key options (defaults) |
| :--- | :--- | :--- |
| `status` | — | `--json` |
| `ping` | — | `--model` (testModel), `--thinking`, `--timeout-sec` (`45`, positive) |
| `review` | prompt / `--prompt-file` / stdin | `--model` (defaultReviewer), `--thinking`, `--cwd`, `--at <file>...`, `--no-context-files`, `--allow-images`, `--timeout-sec` (`0`) |
| `exec` | `--cwd`, prompt | `--tools <csv\|none>` (`read,bash,edit,write,grep,find,ls`), `--subagents off\|self` (`off`), `--sandbox none\|seatbelt` (`none`), `--deny-root`, `--allow-read-file`, `--base-url`, `--no-context-files\|--context-files` (off), `--allow-images`, `--timeout-sec` (`0`) |
| `bench` | `--task-dir`, prompt | `--bench-kind review\|edit` (`review`), `--models <csv\|all-enabled>` (`all-enabled`), `--concurrency` (`3`), `--context-files` (off), `--timeout-sec` (`0`) |
| `worker run` | `--cwd`, prompt | `--preset worker\|clean-room` (`worker`), `--model` (defaultWorker → defaultReviewer → first enabled), `--thinking`, `--title`, `--allow-write <glob>...`, `--verify <cmd>`, `--web auto\|on\|off` (`auto`), `--mcp <csv>`, `--skill <name\|path>...`, `--subagents`, `--sandbox`, `--deny-root`, `--allow-read-file`, `--base-url`, `--max-turns` (`40` / `30`), `--timeout-sec` (`0`), `--prompt-file`, `--allow-images` |
| `worker resume` | `<jobId>`, prompt | `--verify`, `--max-turns`, `--timeout-sec` (`0`), `--prompt-file` — everything else is frozen in `meta.json` |
| `worker status` | — | `[<jobId>]`, `--all` (include closed), `--json` |
| `worker diff` | `<jobId>` | `--json` (`{ jobId, files[], patch, truncated, summary }`) |
| `worker stop` | `<jobId>` | `--json` — only signals processes whose PID **and** start time match the record |
| `worker close` | `<jobId>` | `--force` (stop a running job first), `--json` — otherwise `EJOBRUNNING` |
| `worker gc` | — | `--ttl-hours` (`24`), `--max-mb` (`100`), `--dry-run`, `--json` |
| `config` | subcommand | `set-default <id>`, `set-default-worker <id>`, `set-thinking <id> <level>`, `enable <id>`, `disable <id>`, `set-roles <id> <role1,role2,...>`; all accept `--json` |

**Thinking levels** are validated per model against the catalog's `supportedLevels`; `xhigh` / `max` additionally set a bounded `thinkingBudgets.high`. **Skills** passed to `--skill` resolve from `~/.agents/skills`, `~/.gemini/config/skills`, or an explicit path (only the `worker` preset loads skills).

---

## Skills & Docs / 技能与文档

- [`skills/pi-review/SKILL.md`](skills/pi-review/SKILL.md) — daily stdin-first `review` usage, [`review-standard`](https://github.com/liuyejinghong/review-standard) code-review handoff & §9 JSON accounting, the **4-part adversarial brief**, `bench` `allOk`/`failedModels` judging checks, and async invocation guidance.
- [`skills/pi-worker/SKILL.md`](skills/pi-worker/SKILL.md) — dispatch / resume / verify / reclaim discipline and the **4-part Worker brief** (goal, scope & write whitelist, verification command, stop & report conditions).
- [`docs/design/worker-orchestrator-v2.md`](docs/design/worker-orchestrator-v2.md) — design rationale for the containerized Worker runtime and read-only telemetry panel (ADR-style decisions, in Chinese).

---

## License

[MIT](LICENSE) © liuyejinghong
