# Agy Relay

![Version](https://img.shields.io/badge/version-0.7.1-blue) ![License](https://img.shields.io/badge/license-MIT-green) ![Runtime](https://img.shields.io/badge/node.js-22%2B-brightgreen) ![Dependencies](https://img.shields.io/badge/npm%20dependencies-0-brightgreen)

Multi-harness (**Pi** + **OpenCode** + **ZCode** + **Codex**) model manager & Worker telemetry Sidecar panel, resumable containerized external Worker runtime, host-side localhost HTTP MCP bridge, clean-room read-only adversarial reviewer, and closed-book benchmark runner for **Google Antigravity** — with **zero external npm dependencies**.

**Agy Relay**（原 `agy-pi`）是面向 Google Antigravity 的四 Harness（**原生 Pi + OpenCode CLI + ZCode CLI + Codex CLI**）外部模型与 Worker 编排插件：自动同步 Pi 全量已登录 Provider、OpenCode 目录、ZCode Coding Plan 与 Codex CLI（OpenAI / Magpie / 自定义 Provider）模型 + 三标签实时遥测侧栏 + 宿主侧 localhost MCP 桥 + 洁净室只读对抗审查 + 跨 Harness 闭卷评测，纯 Node.js ESM 实现，零外部 npm 依赖，所有状态仅落在本机。

---

## Core Capabilities / 核心能力

### 1. Four Peer Harnesses (`pi` + `opencode` + `zcode` + `codex`) / 四大平级 Harness

| Harness | Model ID Prefix | Discovery Source | Session Storage |
| :--- | :--- | :--- | :--- |
| **Pi** | *(default / `<provider>/<id>`)* | `~/.pi/agent/models.json`, `models-store.json`, `auth.json` metadata | `runtime/session.jsonl` |
| **OpenCode** | `oc:<provider>/<id>` | Cached `opencode api --standalone GET /api/model` (isolated XDG cache/state) | `runtime/opencode.db` |
| **ZCode** | `zc:<provider>/<id>` | Zero-spawn `zcode-builtin.json`, `~/.zcode/v2/provider_config.json`, `setting.json`, `credentials.json` key metadata | `runtime/zcode.sqlite` |
| **Codex** | `cx:<provider>/<id>` | Zero-spawn `~/.codex/config.toml`, `models_cache.json`, `magpie-desktop-models.json`, `auth.json` metadata | `runtime/codex-home/` |

- **Codex CLI Integration**: Drives `@openai/codex` (`codex exec --json` / `codex exec resume --json`) in a strictly isolated per-run `CODEX_HOME` (zero host hooks, plugins, memories, apps, or host MCP servers), supporting both native OpenAI ChatGPT OAuth / API Key models (`cx:openai/*`) and custom `[model_providers.*]` such as Magpie (`cx:magpie/*`), with outer macOS Seatbelt enforcement and localhost MCP bridge injection.
- **ZCode Coding Plan Integration**: Drives `/Applications/ZCode.app`'s bundled `zcode.cjs` via `ELECTRON_RUN_AS_NODE=1` + `@napi-rs/keyring` ESM resolve hook (or standalone `AGY_ZCODE_BIN`). Run `agy-relay zcode-login [bigmodel|zai]` once interactively to register standalone CLI identity keys for official Coding Plan accounts (e.g. GLM-5.4 1.5x quota), while keeping every run isolated in per-job `HOME` / `ZCODE_DATA_BASE_DIR` / `zcode.sqlite` with pre-flight provider pruning and an in-stream silent fallback guard.

### 2. Resumable External Worker Runtime (`worker`) / 可续聊外部 Worker 运行时

- **2 flat presets** (`--preset worker|clean-room`); `clean-room` forbids subagents and enforces read-only workspace under Seatbelt.
- **Explicit `<jobId>` multi-turn `resume`** across Pi (`session.jsonl`), OpenCode (`opencode.db`), ZCode (`zcode.sqlite`), and Codex (`codex-home/`), with frozen launch parameters and duplicate `jobId` creation guard (`EEXIST`).
- **Worktree-root `O_EXCL` locking** (`cwd-locks/<sha1>.lock` on Git worktree root) + per-job lock (`jobs/<jobId>/lock`) with PID start-time verification.
- **Racy-git-safe `GIT_INDEX_FILE` tree-diff** built from scratch (no copied stat caches, hardened against local `.git/config` hooks/filters/fsmonitor) + post-verify final diff & `--allow-write` check.
- **Sandboxed `--verify <cmd>`**: runs with scrubbed env, isolated `HOME`/`TMPDIR`, Seatbelt when enabled, bounded pipe drain on child exit, and secret redaction on `outputTail`.
- **Completion state machine**: distinguishes clean completion, unresolved `error` events, and `maxTurns` cutoff without aborting post-run `--verify`.
- **Durable `usage-ledger.jsonl`**: idempotent `<jobId>#<runSeq>` records with automatic `pending-ledger/` replay on lock contention.

### 3. Host-Side Localhost HTTP MCP Bridge / 宿主侧 localhost MCP 桥

- Discovers HTTP/HTTPS MCP servers from `~/.pi/agent/mcp.json`, skips `enabled: false`, respects explicit empty `--mcp` allowlists, and hard-blocks heavy/host servers (`magpie`, `blender`, `chrome-devtools`, `playwright`).
- Expands `${ENV}` and `!command` headers once on the host; locks upstream URL path, query string, and MCP HTTP methods (`POST`/`GET`/`DELETE`/`OPTIONS`); authenticates requests via constant-time `x-agy-pi-bridge-token`.
- Injects into Pi (`builtin:mcp` + `mcp__*`), OpenCode (scoped per-bridge server permissions), ZCode (`mcp.servers` with `alwaysLoad: true`), and Codex (`[mcp_servers.<name>]` HTTP endpoints).

### 4. Security & macOS Seatbelt Hardening (`--sandbox seatbelt`)

- **Default-deny writes**: `(deny file-write* (subpath "/"))` with explicit write grants only to `runtime/` (and `--cwd` only on writable presets), explicitly protecting host config/credential directories and `jobDir` control files (`meta.json`, `state.json`, `lock`).
- **Ancestor-safe ephemeral cleanup**: walks every parent directory with `lstat` (`safeUnlinkUnderBase`) before unlinking secrets, preventing symlink-swap host file deletion.
- **Single-provider credential pruning**: non-OAuth Pi `auth.json`, ZCode `provider_config.json`, and Codex `config.toml` are pruned to the target provider only before launching, with host `~/.codex` write-protected under Seatbelt.
- **Strict network scoping**: recomputes endpoint `isLocal` and port after `--base-url` overrides; empty local port sets deny all loopback TCP (`no localhost:* fallback`).

### 5. 3-Tab Sidecar Telemetry Panel / 三标签实时遥测侧栏

Zero-CDN Sidecar UI (**Models** · **Workers** · **Usage**) in Antigravity's auxiliary pane:
- **Models**: single unified Default Model fallback selector, compact environment health menu, harness filters (`All` / `Pi` / `OpenCode` / `ZCode` / `Codex` / `Free`), live search, mirror/muted-provider folding, and per-model minimal-token Ping.
- **Workers**: unified live monitor for all task workers (`Review` · `Execute` · `Bench`), showing real-time turns, route identity, relative age, event stream, diff, and 2-step Stop/Close lifecycle controls.
- **Usage**: durable all-mode ledger (`review` / `execute` / `bench` / `ping`) with route-level multi-channel disambiguation, explicit billing semantics (metered / plan / free / unreported), 4-kind filter pills, and recent runs feed.

---

## Installation & Migration from `agy-pi` / 安装与平滑迁移

### Local Validation & Install

```bash
agy plugin validate --strict .
node --test test/*.test.mjs
agy plugin install .
```

### Migrating from `agy-pi` (Zero Data Loss, Zero Split-Brain)

`agy-relay` keeps a **single physical data root**:
- Fresh installs use `~/.config/agy-relay/`.
- Existing `agy-pi` users automatically continue reading/writing `~/.config/agy-pi/` (with `bin/agy-pi.mjs` kept as a thin forwarding shim) so active jobs and locks can never split-brain.
- When all workers are idle, run one command to migrate atomically:

```bash
node ~/.gemini/config/plugins/agy-relay/bin/agy-relay.mjs migrate-data --dry-run
node ~/.gemini/config/plugins/agy-relay/bin/agy-relay.mjs migrate-data
```

Then uninstall the old plugin ID if desired (`agy plugin uninstall agy-pi`).

---

## CLI Quickstart / 命令行快速上手

```bash
AGY_RELAY="$HOME/.gemini/config/plugins/agy-relay/bin/agy-relay.mjs"

# 1. Inspect all 4 harnesses (Pi, OpenCode, ZCode, Codex) and gateway status
node "$AGY_RELAY" status
node "$AGY_RELAY" status --harness zcode --json

# 2. One-time interactive ZCode CLI login for BigModel / Z.ai Coding Plan (optional)
node "$AGY_RELAY" zcode-login bigmodel

# 3. Clean-room read-only adversarial review (stdin brief)
node "$AGY_RELAY" review --cwd ./my-repo --json <<'EOF'
Find concurrency and state-integrity defects in src/store.mjs. Cite file:line.
EOF

# 4. Run a resumable Worker (Pi, OpenCode, ZCode, or Codex) with Seatbelt + write whitelist + verify
node "$AGY_RELAY" worker run --cwd ./my-repo --harness zcode \
  --model zc:account:bigmodel-individual-coding-plan/GLM-5.4 --thinking high \
  --allow-write "src/parser.mjs" --allow-write "test/parser*.mjs" \
  --verify "node --test test/parser.test.mjs" --sandbox seatbelt --json \
  "Fix empty-input handling in src/parser.mjs and make the tests pass."

node "$AGY_RELAY" worker resume <jobId> --json "Also cover null-byte input."
node "$AGY_RELAY" worker status
node "$AGY_RELAY" worker diff <jobId>
node "$AGY_RELAY" worker close <jobId>
```

---

## Skills & Docs / 技能与文档

- [`skills/relay-review/SKILL.md`](skills/relay-review/SKILL.md) — read-only adversarial `review`, `review-standard` §9 token accounting, `bench` judging checks, and `exec`.
- [`skills/relay-worker/SKILL.md`](skills/relay-worker/SKILL.md) — multi-harness resumable Worker dispatch, write whitelist, `--verify`, and reclamation discipline.
- [`docs/design/worker-orchestrator-v2.md`](docs/design/worker-orchestrator-v2.md) — architecture rationale for the containerized Worker runtime and Sidecar panel.

---

## License

[MIT](LICENSE) © liuyejinghong
