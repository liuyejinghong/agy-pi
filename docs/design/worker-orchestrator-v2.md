# Agy Pi v2.1 设计方案：容器化外部 Worker 与实时监控面板

- **状态**：已吸收双外部对抗审查修订（Phase 0A 后端探针与 Phase 0B Sidecar 原型推进中）
- **目标**：将 `agy-pi` 从一次性洁净室审查/评测工具，升级为由 Antigravity 强模型统筹、外部 `pi` 模型执行的**可续聊外部 Worker / 准 Orchestrator 运行时**，并配备对标 `agy-hud` 的只读 Sidecar 实时监控面板。

---

## 1. 关键调研与对抗审查裁定（ADR 摘要）

| 议题 | 裁定 | 核心依据 |
| :--- | :--- | :--- |
| **是否引入 MCP Server 调度 Worker** | **放弃，坚持纯 CLI + 本地落盘 + Sidecar** | OpenAI `codex-plugin-cc` 已弃用 `codex mcp-server` 转向纯 CLI + `state.json`；Antigravity MCP 存在 ~180s 结果丢弃上限、串行云端审校延迟与 schema 上下文税；`run_command` 原生支持异步后台与自动唤醒。 |
| **是否默认开启 Hashline 编辑** | **默认关闭，仅留作可选实验开关（opt-in）** | 与原生训在 `str_replace` / `apply_patch` 的主流模型存在适配冲突且增加行前缀 token 税；默认沿用 `pi` 原生 `edit`。 |
| **是否整包替换至 `oh-my-pi` (`omp`) 或 `superpowers`/`pstack`** | **不整包引入，改用“常驻精炼执行宪章 + 按单点菜 0~2 Skills”** | `omp` 启动即占 ~20K–22K tokens；`obra/superpowers` 的 `using-superpowers` 明确标注 `<SUBAGENT-STOP>` 禁止被派发子代理运行；`pstack` 含 Cursor 专有依赖。 |
| **Runtime Profile 抽象粒度** | **砍掉 4 层继承树，只保留 2 个平铺预设** | 多层继承的数组合并/覆盖规则易出 bug 且缺乏首批需求证据；首期仅保留 `clean-room` 与 `worker` 两个平铺预设。 |
| **联网工具与凭据隔离** | **沙箱外置联网 MCP，不给 `pi` 进程树直接出网** | 现有 Seatbelt 放行 `runDir` 读写而 `auth.json` 位于 `runDir/agent/`；若允许带 `bash` 的 Worker 直接出网，提示注入可直接外传凭据。同时修复洁净室代理与 unix-socket 泄漏。 |
| **原地改动归因与机械验收** | **临时 Git Index 快照差分 + 监督进程亲自跑验收** | 原地 `git status` / `git diff --stat` 在脏工作区、未跟踪文件与并发编辑下会误报/漏报；`lastCommandExitCode` 无判定价值。 |
| **Sidecar 写入边界** | **严格只读 + 仅保留 `Stop` / `关闭`，砍掉人工续聊输入框** | 避免引入第二个 `session.jsonl`/`state.json` 写入者、阻塞 Sidecar 后端或导致主控对人工介入失明。 |
| **用量账本写入时机** | **每次 run 结束在 `finally` 幂等追加（`jobId#runSeq`）** | 仅在 `close` 写账本会漏记崩溃/超时未关单任务且不适配多轮 `resume`；`close` 与 `gc` 不再写账本。 |
| **实施顺序** | **Phase 0A 先跑后端实测探针，再做 Phase 0B Sidecar 原型** | 先以实测数据验证 `--session` 续聊缓存、MCP 行为与流式事件字段，避免原型绑定未验证指标。 |

---

## 2. 核心架构一：平铺 Runtime Presets 与安全隔离

首期仅定义**两个平铺预设**（无继承树，配置直观可读）：

1. **`clean-room`（审查 / 闭卷 bench）**
   - 保持零扩展、零 MCP、零外部技能、只读（或临时副本编辑）。
   - **安全加固**：
     - 不再向环境白名单透传 `HTTP_PROXY` / `HTTPS_PROXY`；
     - Seatbelt `localhost` 仅放行本地网关端口（不再放行 `localhost:*` 避免绕道本机代理）；
     - `unix-socket` 改为明确路径白名单，封堵 `mDNSResponder` DNS 外泄、Docker socket 与 ssh-agent socket。
2. **`worker`（默认编码 Worker）**
   - **Layer 1 · 工具与沙箱外置联网**：
     - 保留 `pi` 原生精简工具（`read`, `edit`, `write`, `bash`, `grep`, `find`, `ls`）；
     - **沙箱外置联网 / GitHub 读取 MCP**：不给 `pi` 进程树直接出网；将轻量联网搜索、网页正文提取与 GitHub 开源仓库读取服务置于宿主机沙箱外以 localhost 端口提供，凭据留在宿主机，Seatbelt 仅放行对应 localhost 端口；`--allow-web` 仅作为人工显式逃生口（且需配默认拒读 profile）；
     - 本地高效 CLI（如 `agy-fast --cli`、`rg`、`fd`）按 `PATH` 可选探测，不硬编码个人插件路径。
   - **Layer 2 · 底座执行宪章（`--append-system-prompt`，~300 字）**：
     - 先查调用点与数据结构再改，严禁越界修改计划外文件；
     - 遇陌生库、新版本 API 或疑难报错时主动用联网/GitHub 读取工具查证；
     - 改完必须跑真实校验并附证据；
     - 同一验证连败 2 次、代码与假设冲突或需改白名单外接口时立刻停机回报，绝不擅自 brainstorming 或提问。
   - **Layer 3 · 按单点菜 Skills（`--skills`）**：主控派单时按任务显式挂载 0~2 个平台无关执行型技能（如 `diagnosing-bugs`、`tdd`、`code-simplification`、`codebase-design`）；常规明确任务传 0 个。
   - **Layer 4 · 动态防爆与超时配置**：
     - 动态推导压缩阈值：`reserve = min(maxTokens + 8K, 0.25 * contextWindow)`，`keepRecent <= 0.3 * contextWindow`（避免 64K/128K 窗口模型反复触发压缩循环）；
     - `maxTurns` 若需外部截断，只在 `turn_end` 边界停止，严禁在工具执行中途强杀导致半写文件与悬空 `tool_call`；
     - Seatbelt 开启且 `deny-root` 覆盖 `$HOME` 时，显式将 `jobs/<id>/` 加入 `rwSubpaths`；
     - Worker 默认 `timeoutSec = 0`（无短超时截断，并同步对齐仓库 `bin/agy-pi.mjs`）。

---

## 3. 核心架构二：可续聊执行引擎、并发锁与机械验收

### 持久化 Job 目录与稳定路径

持久化任务目录位于 `~/.config/agy-pi/jobs/<jobId>/`（目录权限 `0700`，敏感文件 `0600`）：

| 路径 | 职责与写入者约束 |
| :--- | :--- |
| `lock` | 跨进程互斥锁（`O_EXCL` 创建，内容为 `pid + startTime`），覆盖 `run / resume / close / gc` 全过程 |
| `meta.json` | 任务元数据与**冻结的首轮启动参数**（`jobId`、父会话 ID、`cwd`、`preset`、`model`、`thinking`、冻结参数），`resume` 原样复用以保护前缀缓存 |
| `agent/` | 稳定隔离目录（避免每次随机 `runDir` 路径打断前缀缓存）；API key 凭据仅在运行期挂载并在退出后清理，OAuth 轮换类凭据不裸拷副本 |
| `session.jsonl` | 传给 `pi --session <path>` 读写（`0600`）；`resume` 前必须校验存在且非空，缺失直接报错 `SESSION_EXPIRED` |
| `state.json` | 运行态快照，**严格单写者（仅监督进程写，Sidecar 纯只读）**；包含 `supervisorPid`、`childPid`、各自 `startTime` 及当前 `jobs/` 磁盘体积估算 |
| `events.jsonl` | 逐轮遥测与脱敏工具轨迹（工具名、脱敏目标前 120 字符、耗时、成败），落盘前按密钥正则脱敏（`Bearer` / `ghp_` / `sk-` / `key=`） |

### 并发安全与进程生命周期

- **修复现存 `core/runner.mjs` 并发 Bug**：`runDir/pid` 仅存监督进程 `process.pid`，绝不用 `child.pid` 覆盖，防止子进程退出后监督进程收尾期间被并发 `reapDeadRuns` 误删活跃目录；
- **Per-cwd 互斥锁**：在 Phase 3 `--worktree` 上线前，同一 `cwd` 同时只允许一个运行中的写入 Worker；
- **防孤儿与防 PID 复用误杀**：读取状态时先核验 `supervisorPid` 是否仍存活且启动时间匹配，失活则标记 `ERROR/orphaned`；`worker stop` 向监督进程发信号或在杀进程树前比对 `startTime`；
- **显式 `jobId`**：取消易歧义的 `worker resume last`，`resume` 必须显式传入 `<jobId>`。

### 临时 Index 快照差分与机械验收

```bash
agy-pi worker run --cwd <dir> [--preset worker] [--model <id>] [--skills <csv>] [--max-turns <n>] [--write-allow <glob,...>] [--verify <cmd>] [--ephemeral] [--prompt-file <path>] --json
agy-pi worker resume <jobId> "<增量纠偏指令>" --json
agy-pi worker status [jobId] [--json]
agy-pi worker diff <jobId>
agy-pi worker stop <jobId>
agy-pi worker close <jobId>
agy-pi worker gc [--all]
```

- **精准增量 Diff**：跑前/跑后分别使用临时 index 执行 `GIT_INDEX_FILE=<tmp> git add -A && GIT_INDEX_FILE=<tmp> git write-tree`，再通过 `git diff --name-status <treeA> <treeB>` 与 `git diff --stat <treeA> <treeB>` 提取净增量 `changedFiles`（覆盖脏工作区二次修改与未跟踪新文件，且不触碰真实 `.git/index`）；
- **机械白名单与验收检查**：监督进程用 tree diff 机械核查改动是否越出 `--write-allow` 白名单；若派单指定 `--verify <cmd>`，在 Worker 退出后由监督进程亲自执行并回传真实退出码与输出尾部（替代无意义的 `lastCommandExitCode`）。

### 精确遥测口径

- **TTFT**：从 `turn_start`（或上一个 `tool_execution_end`）到首个任意流式 delta（含 thinking 与 toolcall）；
- **纯生成 `tok/s`**：设流式分母下限（如 `>= 0.2s`）防止非流式缓冲算出无穷大，并标注是否含推理 token；
- **缺失字段语义**：上游未上报缓存或耗时字段时返回 `null`（UI 显示 `—`），绝不显示为 `0%`；
- **轮次与嵌套去重**：自动重试失败的 assistant 消息不计入有效轮次；嵌套 `pi-subagents-lite` 按 `toolCallId` 去重并单独计量，不混入父级缓存命中率与上下文占比。

---

## 4. 核心架构三：Sidecar 实时监控看板（严格只读 + 3-Tab）

1:1 沿用 `agy-hud` 视觉语言（主题 CSS 变量自适应、`中/EN` 切换、窄栏高密度排版），**严格遵守单写者原则（Sidecar 不写 `state.json`、不触发 GC、不提供人工续聊输入框）**：

1. **Tab 1：`Workers`（实时监控主屏）**
   - **顶部汇总条**：运行中数 / 待命数 / 本日总消耗（USD / Free）+ `jobs/` 磁盘占用（读取快照，不每 2s 递归扫盘）+ Magpie 网关状态灯；
   - **分组 Worker 卡片（运行中 → 待命可续聊 → 已归档折叠）**：
     - 状态脉动点 + 任务标题 + 模型 & 推理档 + Preset 徽章；
     - 实时动作行（当前工具 + 脱敏目标 + 已耗时）+ 异常告警徽章（如 `edit 重试×2`、`单步 >60s`、`轮次 17/20`）；
     - `cached / fresh` 上下文进度条 + 单行遥测（轮次、缓存命中%、`tok/s`、费用）；
     - 树快照改动统计 `+add -del (N files)` + 机械白名单徽章（`白名单 ✓/✗`）+ 验收徽章（`验证 PASS/FAIL`）；
     - 操作按钮：运行中仅 **`Stop`**；待命态提供 **`关闭`**（调用 CLI 回收热文件）与 **`详情 →`**；
   - **单 Worker 下钻视图**：复制 `agy-pi worker resume <jobId>` 快捷命令（已归档则置灰并提示 `SESSION_EXPIRED`）、脱敏工具调用时间线、增量改动文件与验收命令输出尾部；逐轮曲线/表格按 Phase 0A 实测结果决定保留。
2. **Tab 2：`Models & Runtimes`**
   - 保留现有 Magpie 模型花名册（新增默认 Worker 标记）；
   - 展示 **`clean-room`** 与 **`worker`** 两个平铺预设的只读配置卡片。
3. **Tab 3：`Usage`**
   - `今日 / 7天 / 30天` 切换，支持 `USD / 含缓存 / 净消耗`；
   - 按外部模型汇总事实指标：**任务数、平均轮次、平均 `tok/s`、平均 `TTFT`、缓存命中率、总费用**（移除弱模型自报失真的“完成率”列）。

> **刷新策略**：无活跃 Worker 时保持零后台轮询；存在 `running` 任务且面板可见时，以 `1.5s–2s` 携带 `etag` 增量拉取。

---

## 5. 核心架构四：4 段机械校验派单契约

由 Antigravity 主控先完成只读调研，再下发精简的 4 段任务单（`--prompt-file`）：
1. **Goal**：一句话可观测目标；
2. **Scope & Write Whitelist**：主控已定位的必读文件/符号行号 + 允许修改的文件白名单（同步传给 `--write-allow` 机械检查）；
3. **Verification Command**：具体可执行验收命令及通过标准（同步传给 `--verify` 由监督进程亲自执行）；
4. **Stop & Report if（停机交回条件）**：同一验证连败 2 次、代码与计划假设冲突、需改白名单外文件/接口或遇环境阻塞时，立刻停手结构化回报。

闭环：主控通过 `run_command` 异步派发 `agy-pi worker run ... --json`（零轮询）→ 唤醒后审 tree diff 与机械验收结果 → 通过则 `worker close <jobId>` 收尾；局部偏差则 `worker resume <jobId> "<增量纠偏>"`；连修 2 轮仍偏离即止损收归主控。

---

## 6. 会话关闭与磁盘回收策略（极简防爆盘）

### 三层冷热数据分离

| 层级 | 存放内容 | 单任务体积 | 生命周期 |
| :--- | :--- | :--- | :--- |
| **热层（可续聊现场）** | `jobs/<jobId>/session.jsonl`（`0600`）+ 脱敏 `events.jsonl` | 0.5–10 MB | 仅在活跃与验收窗口内保留，关单或过期即物理删除 |
| **温层（轻量摘要卡片）** | `jobs/<jobId>/state.json` + `meta.json` | 2–5 KB | 随磁盘上限自然淘汰，供 Sidecar 折叠查看 |
| **冷层（永久用量账本）** | `~/.config/agy-pi/usage-ledger.jsonl`（每次 run 结束在 `finally` 追加 1 行，幂等键 `jobId#runSeq`） | ~250 B/单 | 长期保留，支撑 `Usage` 统计；`close` 与 `gc` 不碰账本 |

### 简化后的 3 项回收规则（仅由 CLI 触发，Sidecar 只读）

1. **关单即删热文件**：主控验收收尾执行 `agy-pi worker close <jobId>`（一次性任务可传 `--ephemeral`），在 `lock` 内校验无活跃进程后立即物理删除 `session.jsonl` 与 `events.jsonl`；
2. **单一 TTL**：未手动关闭的非 `running` 会话，超过 **24 小时**无活动由惰性 GC 自动回收热文件；
3. **单一磁盘上限（LRU）**：`~/.config/agy-pi/jobs/` 设硬上限 **100 MB**，超限按最久未活动顺序在锁内清理非 `running` 会话热文件；二期 `--worktree` 下绝不静默删脏 worktree。

---

## 7. 分阶段实施路线与 Phase 0A 实测探针

1. **Phase 0A（后端实测探针）**：在隔离临时目录实测 4 项核心未知事实（下表待实测回填）。
2. **Phase 0B（Sidecar 交互原型）**：在 `docs/prototypes/sidecar-v2.html` 制作单文件可交互高保真原型，确认 UI 与信息密度后再动正式代码。
3. **Phase 1（核心引擎升级）**：修复 `runDir/pid` 并发 Bug + 加固 `clean-room` Seatbelt + 实现 `core/presets.mjs`、`core/jobs.mjs`、`core/runner.mjs` 遥测/锁/tree-diff/机械验收改造、`bin/agy-pi.mjs` `worker` 子命令及单元测试。
4. **Phase 2（Sidecar 接入与编排 Skill）**：将定稿原型接入 `sidecars/panel/`，新增 `skills/pi-worker/SKILL.md` 并更新 `rules/AGENTS.md`。
5. **Phase 3（实证验收 & 按需增强）**：真实仓库任务对照评测 + 按需补齐 `--worktree` 并行写隔离。

### Phase 0A 实测探针结果

在隔离 `/tmp` 目录中使用免费连通测试模型对 `pi v1.1.0` 完成 4 项实测验证：

| 探针项 | 实测结果 | 对 Phase 1 实现的直接结论 |
| :--- | :--- | :--- |
| **Probe A · `--session` 缺失建空 & 多轮续聊 & 前缀缓存** | ① `session.jsonl` 不存在时自动新建（4.9 KB）；② Turn 2（同 `agentDir`）准确召回 Turn 1 暗号，`cacheRead` 从 `0` 升至 `960`（**84.7% 命中**）；③ Turn 3（换新 `agentDir`）仍准确召回且 `cacheRead=1088`（**87.1% 命中**）；④ 事件流完整输出 `turn_start`、`message_start`、`message_update`（含 `thinking_start/delta/end`、`text_start/delta/end`）、`message_end`、`turn_end`、`agent_settled`。部分渠道 `usage.reasoning=0` 且短回复仅 1 个 delta。 | `pi -p --mode json --session` 零守护续聊与缓存复用成立；**必须**在 `resume` 前校验文件存在非空（防静默建空）；`tok/s` 必须设流式分母下限并处理 `reasoning=0` 场景。 |
| **Probe B · `--no-extensions` + 白名单 `mcp.json` + 隔离 `HOME`** | 复测根因已定位：`pi v1.1.0` 的 MCP 加载器属于内置扩展 `builtin:mcp`（及延迟工具搜索 `builtin:tool-search`）。传入 `--no-extensions -e builtin:mcp -e builtin:tool-search` 且在 `--tools` 中显式放行 `mcp__*`（有 deferred 服务时加 `tool_search`），配合宿主机 `127.0.0.1` HTTP MCP 代理桥后，Worker 端已实测成功暴露 `mcp__<server>__<tool>`（`EXIT: 0`）。 | **已解决并落地**：`core/mcp-bridge.mjs` 负责宿主机侧展开鉴权头并监听 `127.0.0.1:0` 反向代理，`core/worker.mjs` 在启用桥接时显式挂载 `-e builtin:mcp -e builtin:tool-search` 与 `mcp__*`，Seatbelt 仅放行 `[gatewayPort, bridgePort]`。 |
| **Probe C · `maxTurns` 原生支持** | `pi --help` 无原生 `--max-turns` 参数（`hasMaxTurnsFlag: false`）。 | 必须由监督进程在 `turn_end` 边界外部截断，严禁在工具执行中途强杀。 |
| **Probe D · `GIT_INDEX_FILE` 临时快照差分** | 脏工作区基线下，Worker 二次修改脏文件 `a.txt`、修改 `b.txt`、新建未跟踪 `c.txt`，未动另一脏文件 `pre-dirty-untouched.txt`：`git diff --name-status treeA treeB` 精准返回 `M a.txt / M b.txt / A c.txt`，真实 `.git/index` 零污染。 | 原地执行阶段的增量改动归因与机械白名单检查方案 100% 验证通过。 |
