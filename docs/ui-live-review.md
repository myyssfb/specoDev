# 自主开发工作台 UI/UX 实机审查（t27）

审查日期：2026-12-06，Asia/Shanghai；审查者：reviewer-ds（未参与生产界面实现）；任务 t27，attempt `1cdee83c-30a1-4efa-aea2-11bc21143cb1`。当前 GUI `http://127.0.0.1:63153`，DSH 0.2.2-rc.5，插件尚未安装/启用。本轮只写本文件，未修改生产代码、测试或既有裁决历史；未安装 profile、未获取凭据、未启动替代服务器。

## 1. 结论

**存在 P0 阻断：空账本用户无法从界面完成“创建项目 → 授权 → 启动”的第一步。** 其余已存在项目内的工位、总表、计划、证据/PR、暂停/恢复/停止、任务编辑/改派、Critic 请求、导出等入口在代码层可达；中文可发现性、键盘、窄屏、主题 token、离线/过期反馈、工位真实性和错误提示整体成立。修复顺序应先补 owner 初始化向导（P0），再补项目设置（P1，缺模型路由会导致派工 `MODEL_UNAVAILABLE`），最后处理文案与细节（P2）。

本审查**不是实机面板验收**：没有浏览器/DOM/截图能力，也没有 `cordis_inspect` 工具；未安装插件，未做真实 owner 点击。安装由队长通过 `plugin_manager` 执行，本轮不重复全量慢测试；安装后的真实面板证据仍需由用户/队长补验（见 §6）。

## 2. 审查方法与证据边界

已加载并据以审查：

- `dsh-doc` 的 `references/ui-plugin.md`（Client 模块、slot 注册、theme token、locale）、`references/verification.md`（无浏览器控制时的验证边界与 UX review 要求）、`references/user-actions.md`（同一操作 UI/工具两个调用者、授权动作 user-only）、`references/practices.md`（slot/effect、theme token、不读 DOM、不引 Harness Client 包）。
- `ui-ux-pro-max` 的 UX 审查清单（可发现性、空状态、表单反馈、键盘/焦点、触控/窄屏、主题对比、reduced-motion、错误恢复等）。
- 实际源码：[src/client/bundle.js](../src/client/bundle.js)（2272 行）、[src/host/routes.js](../src/host/routes.js)、[src/core/control.js](../src/core/control.js)、[README.md](../README.md)。

未使用：浏览器控制、DOM/截图、mock renderer、cordis_inspect、认证 token/浏览器 profile。所有“可达/不可达”判断均来自当前源码与契约，不是测试全绿推断。

## 3. 主流程可达性矩阵

| 主流程步骤 | 界面入口（当前代码） | 字段/错误/权限 | 可达性 |
| --- | --- | --- | --- |
| 进入工作台 | 注册 `main` slot，panel key `autonomous-dev-team`（bundle.js:2198-2200）；侧栏 panel | 只 GET 快照、同源 POST action；无本地业务写库 | 代码可达；真实安装未验 |
| 选择已有项目 | `ProjectPicker`（1433-1455）列出 `state.projects`，点击“打开项目” | 仅已有项目；空列表只显示文案 | 可达（已有项目） |
| **创建项目** | **无入口**：`ProjectPicker` 空状态只显示“暂无已登记项目”和“项目需由队长通过受控工具登记”（1436-1440）；`CLIENT_ACTION_DEFINITIONS`（804-816）无 `project.create` | `buildAction`（841-893）要求 `snapshot.revision>=1` 且 projectId 来自 `snapshot.project.id`；空账本无 snapshot，无法构造 | **阻断（P0）** |
| **授权项目** | **无入口**：无 `project.authorize` UI、无 capabilities 多选、无 sourceRef 记录 | control 仅接受 user actor（USER_ONLY）；HTTP owner-only 可用但界面不可达 | **阻断（P0）** |
| **启动团队** | **无入口**：无 `project.start` 按钮；`ControlBar` 只有 pause/resume/stop/export（1881-1933） | 启动需 `dispatch` 授权；失败码 `MODEL_UNAVAILABLE`/`PARENT_UNAVAILABLE`/`CAPTAIN_START_FAILED` 无界面展示路径 | **阻断（P0）** |
| 项目设置（模型/预算/队列/Critic） | **无入口**：无 `project.settings` UI、无设置 tab（TABS 22-27） | 缺 `defaultModel/roleModels` 时派工 `MODEL_UNAVAILABLE`（control.js:397-402），用户无法在界面修复 | **阻断（P1）** |
| 成员工位 | `StationsView`/`StationCard`（1479+）显示角色、当前任务、attempt、模型、最近观测 | 未运行显示“未在运行”；宿主报运行但无 attempt 显示 warning，不装饰假跑 | 可达 |
| 项目总表 | `tasks` tab，筛选状态/需求/文本；任务详情 | 状态标签、依赖、阻塞、未创建计划标记 | 可达 |
| 队长计划 | `plan` tab；计划步骤、下一步、等待项 | 未建 task 的步骤标“未创建关联任务” | 可达 |
| 证据与 PR | `artifacts` tab（ArtifactsView）显示证据/审查/PR；PR 反馈/合并通知按钮 | 证据只读；PR 操作受状态门禁 | 可达 |
| 暂停/恢复/停止/导出 | `ControlBar`（1881-1933）；`resume` 覆盖 `resume_required` | 停止二次确认；请求与结算分开；导出 JSON | 可达 |
| 任务编辑/改派 | `availableActions`（895-947）`task.edit`（仅 pending）、`task.reassign` | 选中任务后启用；原因必填 | 可达 |
| 请求 Critic | `review.critic.request`（944） | 仅 draft/critic_pending；原因必填 | 可达 |
| 决定与控制 | `decisions` tab 汇总计划等待、阻塞、Critic、PR 反馈、合并通知 | 与 action 定义一致 | 可达 |

**结论：** 项目一旦已由外部手段创建，工作台内的日常操作基本可达；但“空账本 → 创建 → 授权 → 启动”在 UI 完全断裂，06 要求的“用户从界面操作”不成立。

## 4. P0/P1 阻断与最小修复

### P0-1 创建项目无入口（blocker）

- 证据：[bundle.js](../src/client/bundle.js:1433) `ProjectPicker` 空状态只有文案；[bundle.js](../src/client/bundle.js:804) `CLIENT_ACTION_DEFINITIONS` 无 `project.create`；[bundle.js](../src/client/bundle.js:841) `buildAction` 要求 revision≥1 与既有 `projectId`。
- 影响：新用户第一次打开面板无法开始任何工作；README 第 67 行“在工位创建项目”与实现不符。
- 最小修复：
  1. `ProjectPicker` 空状态增加“创建项目”表单：`id`（客户端生成 UUID，同时作为 envelope.projectId）、`name`、`workspace`（绝对路径；无可信默认数据时允许用户明确输入，由后端 root 规范化校验，客户端不得硬编码/猜测本机路径；若后续 Host 在 ProjectsView 提供当前 workspace，可只读预填）、`goal`、可选 `sourceRefs`（`{id,kind:'user_message'|'document'|'external',uri?,excerptDigest?}`，最多 128 项）。
  2. 扩展 `CLIENT_ACTION_DEFINITIONS`/`buildAction`：`project.create` 使用 `expectedRevision: 0`、`projectId: payload.id`，不走“必须已有 snapshot”的分支；其余校验（workspace 绝对路径、name/goal 非空）在客户端做基础提示。
  3. 成功后 `controller.refresh()` 刷新 `projects` 并 `setProject(newId)`；失败展示 `WORKSPACE_MISMATCH` 等错误并保留表单。
  4. 建议 Host 在 `GET /api/autodev/snapshot` 的 ProjectsView 增加当前 `workspace`（只读），避免用户猜路径；若暂不改 Host，则表单必须显示“需填写服务端当前工作区”的提示。

### P0-2 授权无入口（blocker）

- 证据：`CLIENT_ACTION_DEFINITIONS` 无 `project.authorize`；`ProjectPicker`/`ControlBar` 无 capabilities UI；`control.js` USER_ONLY 仅接受 user actor。
- 最小修复：项目内新增“授权”面板：capabilities 多选（dispatch/workspace_write/verification/github_repository/github_push/github_pr/github_feedback_read）、`sourceRef`、提交 `project.authorize`（`expectedRevision: snapshot.revision`）；显示当前已授权 capabilities 与授权时间；未授权时禁用“启动”并说明原因。
- **sourceRef 不得要求用户伪造来源**：优先由 Host 在 owner POST 时注入/覆盖 `{kind:'user_command', id: requestId}`（真实用户动作），UI 只显示“授权来源：当前 owner 用户操作”；若 t28 暂不改 Host，UI 必须固定 `kind:'user_command'`、`id` 使用本次真实 `requestId` 且只读展示，禁止用户编辑 kind/id、禁止伪造 `host_event` 或外部来源。`capabilities` 只能取 contracts 的 `AUTHORIZED_CAPABILITIES` 七个枚举，重复/未知值由后端拒绝。

### P0-3 启动无入口（blocker）

- 证据：`ControlBar`（1881-1933）只有 pause/resume/stop/export；`availableActions` 无 `project.start`。
- 最小修复：项目 `ready` 状态显示“启动团队”按钮（`project.start`），成功后展示 captain 绑定/失败原因（`MODEL_UNAVAILABLE`、`PARENT_UNAVAILABLE`、`CAPTAIN_START_FAILED`）；失败不伪装 running。

### P1-4 项目设置无入口（high）

- 证据：无 `project.settings` action；TABS 无设置页；`control.js:397-402` 派工前 `ensureModelRoute`，缺 `defaultModel/roleModels` 直接 `MODEL_UNAVAILABLE`。
- 最小修复：设置页/抽屉提供 `defaultModel`、`roleModels`（captain/engineer/reviewer/critic）、budget、queue、critic 阈值表单，提交 `project.settings`；启动/派工失败时在界面给出“去设置模型路由”的恢复路径。

### P1-5 README 与 UI 不一致（medium）

- 证据：README 67-69 声称在工位创建/授权/start；实际 UI 无入口。
- 最小修复：与 P0 同步更新 README 截图/步骤；若暂缓 UI，则 README 必须给出 owner 手工 `POST /api/autodev/action` 示例并明确“界面暂不支持创建/授权/启动”，但这不满足 06 的界面要求。

## 5. 体验项检查（先阻断后美化）

| 维度 | 事实 | 结论 |
| --- | --- | --- |
| 中文可发现性 | 标题“自主开发团队”、tab/按钮/空状态/错误提示均为中文（如 1416、22-27、1438、1954-2020） | 通过；空状态文案误导见 P2-1 |
| 键盘/焦点 | tab 支持方向键/Home/End（2053-2061）；`focus-visible` 样式（1333）；原生 button/input/select | 通过 |
| 窄屏 | `@media (max-width:720px)` 单列 grid、tab 横向滚动、kv 单列（1365）；`flex-wrap`/`min-width:0` | 基本通过；仅一个断点，low |
| 主题 token | 容器/控件用 `--dsw-alias-*` + fallback（1319-1360）；primary 按钮 `color:#06121f` 为字面色（1336） | 基本通过；字面色 low |
| reduced motion | `prefers-reduced-motion` + “减少动效”开关（1312、1364、1947-1991） | 通过 |
| 离线/过期 | 断线/过期 banner、写操作禁用、REVISION_CONFLICT 提示（2014-2021、895-919） | 通过 |
| 工位真实性 | 未运行显示“未在运行”；宿主/账本不一致显示 warning（318、1457-1477）；无装饰假跑 | 通过 |
| 证据与可点击操作 | 证据只读；PR 反馈/合并通知/Critic 请求有按钮与门禁（939-945、766-787） | 通过 |
| 错误反馈 | `normalizeError` 中文兜底，notice `aria-live`（1954-2020）；服务端错误 message 多为英文 | 基本通过；错误文案中英混杂 low |
| 表单/空状态 | 除创建/授权/启动/设置缺失外，任务编辑/改派/Critic 原因输入有标签 | 部分通过（P0/P1） |

### P2 细节

- P2-1 `ProjectPicker` 空状态“项目需由队长通过受控工具登记”不准确：captain 在项目启动后才创建，且无 `project.create` 权限（user-only）。应改为“暂无项目，请创建项目”并给创建入口。
- P2-2 项目列表无搜索/排序；项目多时可用性下降（low）。
- P2-3 primary 按钮字面色改 token（low）。
- P2-4 服务端错误码/消息英文化，建议在 client 映射常见 `MODEL_UNAVAILABLE`、`WORKSPACE_MISMATCH`、`PARENT_UNAVAILABLE`、`CAPTAIN_START_FAILED` 为中文可执行提示（low）。

## 6. 未验证边界（不得当作实机通过）

- 无浏览器/DOM/截图能力，未做真实点击、键盘走查、亮/暗主题对照、窄屏截图；以上均为源码审查结论。
- 插件尚未安装/启用（安装由队长通过 `plugin_manager` 执行，本轮不重复全量慢测试）；panel 是否在 `http://127.0.0.1:63153` 真实出现、slot 是否崩溃、owner 认证与 `GET/POST` 是否联通均未验证。
- 真实模型成员派工、真实 GitHub 私库/PR、活跃 profile 内 job 采集未验证。
- 安装后的补证要求：owner 在真实面板完成“创建→授权→启动→暂停→恢复”，并记录面板截图/控制台无 `slot entry crashed`、亮/暗主题与窄屏各一张；在补齐前，本文件只证明代码层可达性，不证明实机可用。

## 7. 建议修复顺序

1. P0-1 创建项目（workspace 由用户明确输入、后端 root 校验；可选 ProjectsView 只读预填）→ 2. P0-2 授权 → 3. P0-3 启动（失败原因可见）→ 4. P1-4 项目设置（模型路由优先）→ 5. P1-5 README 对齐 → 6. P2 文案/细节。
2. 修复后由实现方跑既有 client/control/routes 测试，并在安装后按 §6 补真实面板证据；本审查不替代实机验收。

## 8. t28 实现契约（精确字段，供实现方照做）

以下字段来自 [contracts.js](../src/core/contracts.js:370-436) 与 [ledger.js](../src/core/ledger.js:1423-1448)，不是推测；客户端 `buildAction` 必须按同一契约构造。

### 8.1 公共信封

`{ contractVersion: 1, projectId, expectedRevision, requestId, type, payload }`

- `projectId` 正则 `^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$`；`requestId` 8–80 同字符集。
- `project.create` 必须 `expectedRevision: 0`；其余 type 必须 `expectedRevision >= 1`（用 `snapshot.revision`）。
- payload 不接受 `actor/role/memberId/sessionId/token/authorization/userApproved` 等身份字段；owner 身份由 Connection 注入。

### 8.2 project.create

payload：`{ id, name, workspace, goal, sourceRefs? }`，required `id/name/workspace/goal`。

- `workspace`：绝对路径；后端 `canonicalWorkspaceRoot` realpath 规范化（Windows 小写折叠）后与插件 root 比较，不一致 `WORKSPACE_MISMATCH`（HTTP 400，不落库）。UI 允许用户明确输入，**不得硬编码或猜测本机路径**；若 Host 后续在 ProjectsView 返回当前 workspace，可只读预填。
- `sourceRefs`（可选，≤128）：每项 `{ id, kind: 'user_message'|'document'|'external', uri?, excerptDigest? }`。
- envelope.projectId 必须等于 payload.id；成功后 `refresh()` 重新读取 projects 并 `setProject(id)`。

### 8.3 project.authorize

payload：`{ capabilities, sourceRef }`，required 两者；`expectedRevision: snapshot.revision`。

- `capabilities`：`AUTHORIZED_CAPABILITIES` 七个枚举（dispatch、workspace_write、verification、github_repository、github_push、github_pr、github_feedback_read），去重、非空、最多 7 个；未知/重复值后端拒绝。
- `sourceRef`：`{ kind: 'user_command'|'host_event', id: string≤400 }`。**合法性要求**：优先由 Host 在 owner POST 时注入/覆盖 `{kind:'user_command', id: requestId}`；若 t28 暂不改 Host，UI 固定 `kind:'user_command'`、`id` 使用本次真实 `requestId` 并只读展示，禁止用户编辑或伪造 `host_event`。UI 不提供自由文本来源字段。
- 成功后刷新 snapshot；未授权 `dispatch` 时禁用启动并显示原因。

### 8.4 project.start

payload：`{ reason? }`（required 为空），`expectedRevision: snapshot.revision`。

- 前置：`project.authorization.capabilities` 含 `dispatch`，否则 `AUTHORIZATION_REQUIRED`。
- 启动会创建 captain；失败码需在 UI 显示：`MODEL_UNAVAILABLE`（缺 defaultModel/roleModels）、`PARENT_UNAVAILABLE`（无精确 live root）、`CAPTAIN_START_FAILED`（宿主未返回 session）、`HOST_UNSUPPORTED`。
- 失败后项目保持 `running` 但 captain 未启动时，必须展示可恢复提示（设置模型路由/指定 parentSessionId/重试启动），不得显示“运行中”。

### 8.5 project.settings

payload（均可选）：`{ defaultModel?, roleModels?, repository?, budget?, queue?, critic? }`，`expectedRevision: snapshot.revision`。

- `defaultModel`：`{provider, model, reasoningEffort}`；`roleModels`：`{captain?, engineer?, reviewer?, critic?}`，值为同样三元组。
- `repository`：`{owner, name, private}`，拒绝 url/token。
- `budget`：`{maxSafeRetriesPerTask:0–3, maxAttemptsPerRequirement:1–256, maxWallTimeMs:60000–86400000}`（默认 1/32/7200000）。
- `queue`：`{batchBytes, maxMessageBytes, warnMessages, maxMessages, maxBytes}`（默认 131072/65536/256/1024/4194304；batchBytes≥maxMessageBytes、warnMessages<maxMessages、maxBytes≥batchBytes）。
- `critic`：`{maxRounds:1, severeAt:'high'|'blocker', criticalPaths:string[]}`。
- 缺 `defaultModel/roleModels` 时派工 `MODEL_UNAVAILABLE`（control.js:397-402）；设置页应把模型路由作为首项并提供“保存后重试启动/派工”。

### 8.6 客户端构造与错误映射

- `buildAction`：`project.create` 走 `expectedRevision:0`、`projectId:payload.id`，不依赖 `snapshot`；`project.authorize/start/settings` 使用 `snapshot.revision`。`availableActions` 在无 snapshot（空账本）时也应提供 create（owner 在线时）。
- 错误：400 `INVALID_INPUT`/`WORKSPACE_MISMATCH`、403 `FORBIDDEN`、409 `MODEL_UNAVAILABLE`/`REVISION_CONFLICT`、503 `HOST_UNSUPPORTED`；UI 显示 code + 可执行恢复建议（重填 workspace、去设置模型、修复授权、刷新后重试）。
- 安全：客户端不发送 actor/role/memberId/token/authorization，不在本地存 token；owner-only 由 Connection 认证。
