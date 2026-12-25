# 真实村情团队队长未登记任务：只读诊断（2026-12-08）

状态：**有限只读诊断，未修复、未重启、未改库、未触发模型网络调用**。
范围：`docs/live-sidebar-diagnosis-20261208.md`。本文不替代后端修复，也不把空任务直接归因于模型失败。

## 0. 结论摘要

本次只读证据支持的是一条**多缺口链路**，不是一个已证实的 LLM 失败：

1. **宿主就绪状态缺口**：`createHostAdapter()` 返回对象没有 `state` 字段；`control.hostInfo()` 读 `host.state` 落 `unknown`；Client 的启动/写入判断要求 `host.state === 'online'`，于是真实运行中的团队被 UI 当成宿主状态未知，控件禁用。
2. **队长首轮交接缺口**：`ensureCaptain()` 只传 `promptPackage: { role: 'captain', projectId }`；`startMember()` 默认提示是 `Task: assigned work`，不含项目目标、需求验收、首轮规划指令；本次草案 `initialTasks=0`，账本因此没有任务，队长也没有被明确要求创建任务。
3. **队长可读面缺口**：`autodev_snapshot` 的模型可见 render 只有“项目名/状态/revision”一行；`autodev_session`、`team_task_list`、`list_agents`、`working_directory`、`send_message` 在队长角色下均被 capability guard 拒绝。队长看不到需求/任务/计划，也没有可用的协调消息工具，实际一轮后停止。
4. **激活观察缺口**：`index` 对 activation `failed/settled` 只做 `scheduler.tick()`，不持久化队长错误/观察；因此“队长 idle、任务 0”在 UI 上没有可解释的错误，只表现为空团队。

真实队长 Session 中没有模型/传输错误：一次模型请求完成，`turn/end` 为 `completed`；失败表现是**没有任务可做/看不到任务**后的主动停止，不是已证实的模型调用失败。

---

## 1. 已复现（只读）

### 1.1 真实账本事实

只读打开 `<dataDir>/ledger.sqlite`（`PRAGMA query_only=1`），目标项目 `projectId=session-486b…`：

| 项 | 只读结果 |
|---|---|
| 项目 | `state=running`，`revision=5`，`active_requirement_id=null` |
| 需求 | 1 条，`state=pending`，10 条验收标准（不在本文展开原文） |
| 任务 | `tasks=0` |
| Attempt | `attempts=0` |
| 成员 | 仅 `captain`；`activity=idle`；`session_id=e463d087…`；`current_attempt_id=captain-8e9d…`（合成 reservation id，不对应 attempts 行） |
| 启动操作 | `start_operations` 1 条：`state=completed`，`stage=settle`，`error_code=null`；owner Session 为 `session-9b530ffe…` |
| 启动草案 | 实际使用的 revision 3；`initialTasks` 数组长度 0；goal/需求/模型/团队/能力均存在 |
| 其他 | `requests=0`、`evidence=0`、`messages=0`、`snapshots=0`、`controls=0`、`failures=0` |

因此“running + 1 requirement + 0 task + captain idle”是账本原样，不是 UI 统计错误。空任务与草案 `initialTasks=0` 一致；**不能**从空任务推定模型成功或失败。

### 1.2 队长 Session 的调用/错误元数据

按公开的 `@deepseek-ai/dsh-session-persistence` / JSONL 格式说明，只读解码队长 Session `e463d087…`，仅取事件类型、工具名、错误标志与短文本，不输出用户长文本或凭据：

- 共 43 个事件；`turn/start=1`、`step/start=4`、`assistant/message=4`、`tool/call=6`、`tool/result=6`、`turn/end=1`。
- `request/header` 与 `request/context` 各 1 次；provider/model 为 `magpie-responses` / `codex/gpt-6.1-sol`。
- 工具调用：`autodev_snapshot`、`working_directory`、`autodev_session`、`team_task_list`、`list_agents`、`send_message`。
- 仅 `autodev_snapshot` 的 `tool/result.isError=false`；其余 5 个均为 `isError=true`，内容均为：
  `Error: the tool is not in the managed role capability set`。
- `autodev_snapshot` 的模型可见结果只有一行：
  `项目 <项目名> 状态 running（revision 5）`；没有任务、需求、计划、成员详情。
- `turn/end.reason.kind=completed`；没有 `error` 类事件，没有模型/传输失败标记。
- 队长最后一条 assistant 文本（761 字符）明确写道（节选，属模型输出而非用户输入）：
  “the delegated prompt does not contain a task ID, frozen handoff, scope, or acceptance criteria, so I cannot restate the authorized scope or begin implementation.”

队长首轮提示中可检索到 `assigned work`/`restate`，但没有项目目标、需求标题关键词、验收内容；这与源码默认提示一致，不是提示被截断的推断。

### 1.3 源码事实（与上述现象对应）

| 事实 | 位置 |
|---|---|
| Host adapter 返回对象没有 `state`/`readiness` 字段；仅有 `capabilities`、`version` getter 等 | `src/host/subagents.js:1336-1375` |
| `capabilities()` 把 `version`、`diagnostics`、`realSubagentRuntime` 混在 capability 键中；版本不可观测只追加 diagnostics | `src/host/subagents.js:474-497` |
| `control.hostInfo()` 读 `typeof host.state === 'string' ? host.state : 'unknown'` | `src/core/control.js:139-164` |
| `hostInfo()` 进入 snapshot/view；Client 用 `hostState` 决定 `canStart` 和写入禁用 | `src/core/control.js:207`；`src/client/bundle.js:1125-1131, 1155, 1391-1413` |
| `ensureCaptain()` 只传 `{ role: 'captain', projectId }` | `src/core/control.js:480-529`（尤其 505） |
| `startMember()` 默认提示为 `Task: ${promptPackage.task?.title ?? 'assigned work'}`，不注入 goal/验收/规划步骤 | `src/host/subagents.js:630-638` |
| 队长角色白名单只含 read + `AUTODEV_READ`（仅 `autodev_snapshot`）+ autodev 计划/任务/派工/指导/评审/团队；不含 `autodev_session`、`team_task_list`、`list_agents`、`working_directory`、`send_message` | `src/host/subagents.js:101-112`；guard 拒绝文案见 `:242` |
| `autodev_snapshot` 的 render 对 readOnly 工具只输出“项目/状态/revision”一行 | `src/host/tools.js:129-134` |
| 项目创建只在 `draft.initialTasks` 非空时插入 tasks；需求存在但 `initialTasks=0` 时 tasks 为 0 | `src/core/ledger.js:3557-3571` |
| activation `failed/settled` 事件只触发 `scheduler.tick()`，不写成员错误/观察 | `src/index.js:259-265`；host 事件发出处 `src/host/subagents.js:731-747` |

### 1.4 UI 禁用链（源码复现，非浏览器 DOM）

`describeProjectSetup()` 计算：

```js
var hostState = isObject(host) ? host.state : 'unknown'
...
if (hostState !== 'online') reasons.push('宿主当前状态为...；启动团队需要宿主在线')
canStart = state === 'ready' && capabilities.includes('dispatch') && hostState === 'online'
```

真实 `host.state` 缺失时，`hostState='unknown'`，即使项目 `running`、授权含 `dispatch`，`canStart` 也为 false；另一处 `hostBlocks = hostState !== 'online' && hostState !== 'ready'` 同样禁用写入。这与用户看到的“controls 均因 Host unknown 禁用”一致。浏览器实际 DOM/控制台未读取，本文不声称已做浏览器复现。

---

## 2. 源码事实与未能取得的 LLM 证据

### 2.1 已确定的源码事实

- Host 适配器确实没有 `state`；`control.hostInfo` 的 `unknown` 是默认分支，不是宿主主动报告 unknown。
- 版本不可观测（若发生）会进入 `capabilities().diagnostics`；它不应自然推导出“整个宿主不可用”。
- 队长首轮 prompt 确实不含目标/需求/验收/首轮规划；空 `initialTasks` 确实不会生成任务。
- 队长角色确实无法调用 `autodev_session`、`team_task_list`、`list_agents`、`working_directory`、`send_message`；真实 Session 的 5 个拒绝结果与此吻合。
- `autodev_snapshot` 的模型可见 render 确实只有项目摘要行；结构化数据不进入模型可见文本。
- activation 事件订阅确实只 tick，没有持久化失败观察。

### 2.2 未能取得的证据（不得外推）

- **不能证明模型能力失败**：模型请求成功、turn 完成，无 provider/transport 错误；没有原始推理链，无法知道模型为何没有尝试 `autodev_task`/`autodev_plan`。只能记录它尝试了被拒绝的工具并最终按“没有任务/范围”停止。
- **不能证明 UI 实际渲染值**：未读取浏览器 DOM/控制台/网络；`host.state` 缺失与 Client 判断链已由源码确认，但实际页面显示文本未独立采集。
- **不能证明用户未点击/未启动**：账本 `start_operations=completed`，项目已 running、授权已存在，说明启动路径已走通；不能把问题归为用户未操作。
- **不能证明队长没有收到目标**：只能说本次实际 captain prompt/上下文中未检索到目标/验收文本；草案中存在 goal/requirement，但未进入 activation prompt。
- **不能证明所有控制都因同一原因禁用**：本文只证明 host state 缺失会导致启动/写入禁用；其他控制禁用需逐项看 UI 条件，未做完整枚举。
- **没有模型/工具网络调用日志可归因**：未调用真实模型，未读取 provider 原始响应；Session 只保留事件与工具结果。

---

## 3. 证据支持的根因链（分层，不冒充单一最终根因）

1. **展示/控制层**：adapter 缺 `state` → `hostInfo` unknown → UI 启动/写入禁用。这是用户看到“Host unknown”的直接源码原因。
2. **队长启动层**：`ensureCaptain` 交接信息不足 + 默认 prompt 的 `assigned work` + 空 `initialTasks` → 队长没有目标/验收/首轮任务，也没有“请先规划并创建任务”的指令。
3. **队长可读面**：即使队长想读，`autodev_snapshot` 只返回一行项目摘要；需求/任务/计划不可见；常用协调/目录工具被角色 guard 拒绝。队长实际尝试的 5 个工具全部被拒，是这条链的直接证据。
4. **运行观察层**：activation 结束只 tick，不写成员错误/观察；队长 idle + 0 task 没有诊断，用户只能看到空团队。
5. **任务初始化层**：草案允许 `initialTasks=0`，创建逻辑只按草案建任务，没有“空任务时由队长从需求生成首个计划/任务”的受控 bootstrap；这不是错误数据，而是产品流程缺口。

---

## 4. 最小修复建议（供后端 core 任务实施；本任务不写代码）

### 4.1 宿主就绪信号（不伪造能力/执行状态）

- 给 `createHostAdapter()` 返回对象增加**只读** `state`/`readiness`：
  - `online`：adapter 已装配且必需服务（tools/agents/subagents/connection 中实际可用的部分）已探测；不要求版本可观测。
  - `offline`：已 dispose 或核心服务全部不可用。
  - `unknown`：尚未探测/探测异常；不要作为默认值。
- 版本继续放在 `version`/`capabilities` 之外；`version='unknown'` 只产生诊断，不改变 `state`。
- `control.hostInfo()`：优先读 `host.state`；缺失时按 `capabilities`/`controlBound` 推导，至少不能因为缺字段恒为 unknown。
- 清理 `capabilities()` 的元数据混入：`version`/`diagnostics`/`realSubagentRuntime` 不作为 capability；`hostInfo` 单独返回 `diagnostics`。
- UI 语义保持“宿主就绪”而非“团队运行中”；`state` 不能冒充 `project.state`，也不要在无真实能力时标 `supported`。

**回归场景 A（真实 Adapter，无自造 state）**：用真实 `createHostAdapter` 装配（可注入已探测服务），断言 `host.state==='online'`、`hostInfo().state==='online'`、`version='unknown'` 时仍 online；`dispose()` 后 offline；无服务时 unknown/offline 按契约；`canStart` 不再因版本未知被阻断。

### 4.2 队长首轮交接（空 initialTasks 也能开工）

- `ensureCaptain` 的 `promptPackage` 至少包含：`goal`、`requirement`（id/title/acceptanceCriteria）、`workspace`、`initialTasks`（可为空）、`expectedFirstActions`。
- `startMember` 默认提示不得在无任务时写 `Task: assigned work`；应明确：
  “当前没有任务；先读取需求/验收，调用 `autodev_plan`/`autodev_task` 创建首个实施任务，再派工；不得编造已完成状态。”
- 队长首轮 prompt 只列其实际可用的 autodev 工具，不列 root-only 的 `autodev_session`，避免模型误试；若保留 `send_message` 需求，改用其已有 `autodev_guidance`，或在角色白名单中明确允许安全的消息工具（二选一，不双开）。
- `initialTasks=0` 时，创建项目后仍保持 requirement pending；由队长受控 bootstrap 生成任务，或由控制层生成一个明确的“规划首任务”，但不得伪造执行/验收状态。

**回归场景 B（空 initialTasks 首轮交接）**：用 1 个 requirement + 0 initialTasks 启动；捕获 captain prompt，断言含 goal/acceptance/“先创建计划/任务”；模拟队长调用 `autodev_snapshot` → `autodev_task` 创建任务，断言 tasks>0；若队长返回但未建任务，断言持久化诊断 `CAPTAIN_NO_TASKS` 可见，而不是静默 tick。

### 4.3 模型可见的读取面

- `autodev_snapshot` 的 render 输出结构化摘要（项目、requirement 标题/验收数量/状态、tasks、plan、members、host readiness），而不是只有一行；保持 JSON/文本大小上限，绝不输出凭据或原始用户长文本。
- 或者新增只读 `autodev_task` list/get（与现有写 action 区分），让队长能读任务；二选一即可，但必须让模型可见。
- 角色 guard：把“队长需要的只读/协调工具”和“root-only 工具”分开；不要给队长 root-only `autodev_session`，也不要在 prompt 中暗示它可用。
- `autodev_snapshot` 的返回结果若同时提供 structured value + render，确保模型实际拿到的是包含需求/任务的版本，而不是仅 UI 摘要。

**回归场景 C（工具拒绝反馈）**：以真实 captain 角色调用 `autodev_snapshot`，断言结果含 requirement/tasks/plan；调用被禁工具返回可读错误码而非泛化文本；prompt 中不出现不可用工具名；模型不会因一次拒绝就失去任务上下文。

### 4.4 激活观察与恢复

- host `started/failed/settled` 事件带 `memberId/sessionId/errorCode/stopReason` 持久化到成员观察/诊断（或 snapshot 可读字段）；不要只 `tick()`。
- 项目 running + requirement pending + tasks=0 + captain idle 且最近 activation 已 settled 时，暴露 `CAPTAIN_BOOTSTRAP_NO_TASKS`/`CAPTAIN_ACTIVATION_SETTLED_WITHOUT_TASKS` 诊断；由受控 bootstrap 重试一次，不能无限 spawn。
- UI 展示“队长已启动但未登记任务”的真实阶段/错误，不显示“团队已开启/运行中”的假状态。

**回归场景 D（模型/激活出错反馈）**：模拟 activation `failed` 带错误码，断言成员观察/快照/UI 可见，scheduler 不伪造任务、不无限重试；模拟 `settled` 但 tasks=0，断言诊断出现且仅一次受控 bootstrap。

---

## 5. 本文未做/未验证

- 未修改 `src/`、`test/`、App、设计稿、profile 或真实账本；未执行 `git add`/commit（工作区存在他人改动，未触碰）。
- 未重启 DSH、未停止/重新创建/补授权真实项目、未发 owner 动作、未安装/重载 profile。
- 未读取浏览器 auth、cookie、凭据；未加载完整 profile；未调用真实模型或外部网络。
- 未做浏览器 DOM/控制台/截图验收；“Host unknown 禁用”由源码与账本事实确认，实际渲染未独立采集。
- 未证明队长 Session 之外的其他 Session 行为；仅核对该项目相关队长 Session 与账本。
- 未证明修复后真实模型能成功规划；需由后端 core 任务实现后重新做真实 Session/集成验证。

## 6. 只读命令与证据边界

- 账本：Node `DatabaseSync` + `readOnly:true` + `PRAGMA query_only=1`，仅 SELECT；输出项目/成员/需求/任务/attempt/start_operation/draft 元数据。
- Session：按 DSH 公开 persistence 文档的 JSONL/Zstd 帧格式只读解码；仅打印事件类型、工具名、`isError`、短错误文本和一条模型生成的说明，不打印用户长文本。
- 未使用任何写 SQL、未打开浏览器、未调用 host/owner/HTTP 控制接口。

（完）
