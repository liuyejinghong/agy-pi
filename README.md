# Agy Pi

Magpie-synced Pi model manager side panel, clean-room read-only adversarial reviewer, and closed-book benchmark runner for **Google Antigravity**.

**Agy Pi** 是面向 Antigravity 的外部 Pi 模型管理与洁净室审查插件：零外部 npm 依赖，自动同步本地 Magpie 网关模型目录，提供侧栏可视化配置、只读对抗审查与闭卷多模型评测能力。

---

## Features / 功能特性

- **Magpie-Synced Model Roster Panel** / **Magpie 模型自动同步面板**
  - Reads `~/.pi/agent/models.json` dynamically with stat-gated caching (never spawns `pi` on status reads) and live local gateway TCP health probing.
  - Auto-syncs each model's context window, pricing (`免费` / per-token cost), and valid reasoning tiers (`supportedLevels`) from Magpie—refreshing automatically when switching back to Antigravity.
  - Manage enabled models, default reviewer (`默认审查模型`), reasoning intensity (`推理强度`), role tags, and one-click connectivity checks directly in the auxiliary pane.
- **Clean-Room Read-Only Reviewer** / **洁净室只读对抗审查**
  - Invokes `pi` in isolated temporary agent directories (`/tmp/agy-pi-runs/`) with scrubbed environment variables, forced `NO_PROXY=127.0.0.1,localhost`, and read-only tools (`read,grep,find,ls`).
  - Automatic process-group cleanup (`SIGTERM` → `SIGKILL`) and temp directory teardown on exit or timeout.
- **Closed-Book Benchmark Runner** / **闭卷多模型对比评测**
  - Copies `--task-dir` (excluding `.git` and `node_modules`) into isolated temp workspaces per model with `--no-context-files` by default.
  - Supports both `review` (read-only) and `edit` (temp git repo with clean `git diff` capture) modes, emitting structured JSON for downstream grading.
- **Sandboxed In-Place Exec Mode (`exec`)** / **原地沙箱执行模式**
  - Runs `pi` directly inside `--cwd <dir>` with isolated copied `auth.json`/`models.json` (`0600`), optional `--base-url` override, configurable `--tools <csv|none>`, controlled `--subagents self` (with token/cost rollup), and optional macOS Seatbelt (`--sandbox seatbelt` + `--deny-root` / `--allow-read-file`).

---

## Prerequisites / 前置条件

1. **Node.js 22+**
2. **`pi` CLI** installed (resolved via `AGY_PI_BIN`, `~/.local/bin/pi`, or `PATH`).
3. **Magpie local gateway** running with `~/.pi/agent/models.json` and `~/.pi/agent/auth.json` configured.

---

## Privacy & Architecture / 隐私与架构边界

- **Local-only personal preferences**: Your enabled models, `defaultReviewer`, reasoning levels, and role tags are stored exclusively in `~/.config/agy-pi/profiles.json` (`0600` permissions) outside the repository—never committed to Git.
- **Dynamic capability sync**: Context window sizes and valid reasoning levels are read directly from Magpie's `~/.pi/agent/models.json`; nothing model-specific is hardcoded in the plugin.
- **Zero npm dependencies**: Pure Node.js ESM core (`core/`, `bin/`) + zero-CDN sidecar UI (`sidecars/panel/`) synced to Antigravity's native light/dark theme variables.

---

## Installation / 安装

### From GitHub / 通过 GitHub 安装

```bash
agy plugin install https://github.com/liuyejinghong/agy-pi
```

### Local Development / 本地校验与安装

```bash
agy plugin validate --strict .
agy plugin install .
```

After enabling **Agy Pi** in Antigravity Customizations, open the right auxiliary pane and select **Agy Pi** to enable your Magpie models and set a default reviewer.

---

## CLI Examples / 命令行示例

When installed as an Antigravity plugin, the CLI is located at `~/.gemini/config/plugins/agy-pi/bin/agy-pi.mjs` (or `./bin/agy-pi.mjs` in a local checkout).

```bash
AGY_PI="$HOME/.gemini/config/plugins/agy-pi/bin/agy-pi.mjs"

# 1. Inspect gateway health, Magpie catalog, and active profile
node "$AGY_PI" status
node "$AGY_PI" status --json

# 2. Run a connectivity smoke test (auto-selects free/test model if --model is omitted)
node "$AGY_PI" ping --json
node "$AGY_PI" ping --model free/smoke-model --json

# 3. Run a clean-room read-only review using your configured defaultReviewer
node "$AGY_PI" review \
  --prompt-file /tmp/review-brief.md \
  --json

# Override model or reasoning level for a specific review
node "$AGY_PI" review \
  --model channel-a/model-pro \
  --thinking high \
  "Review src/auth.ts for token refresh race conditions."

# 4. Run a closed-book benchmark across all enabled models
node "$AGY_PI" bench \
  --task-dir ./bench-tasks/sample \
  --bench-kind review \
  --models all-enabled \
  --concurrency 3 \
  --json \
  "Identify all correctness bugs in this module with file:line citations."

# 5. Run in-place exec mode with optional Seatbelt sandbox and controlled subagents
node "$AGY_PI" exec \
  --cwd ./sandbox-workdir \
  --model channel-a/model-pro \
  --tools read,bash,edit,write,grep,find,ls \
  --subagents off \
  --sandbox seatbelt \
  --deny-root "$HOME" \
  --json \
  "Fix the failing unit test in this directory."

# 6. Update ~/.config/agy-pi/profiles.json from the CLI
node "$AGY_PI" config set-default channel-a/model-pro
node "$AGY_PI" config set-thinking channel-a/model-pro high
node "$AGY_PI" config enable free/smoke-model
```

---

## License

[MIT](LICENSE)
