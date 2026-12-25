# DSH 自主开发团队插件首版架构与冻结契约
> **路径占位符说明**：为保护主机隐私，本文档中的原绝对路径已替换为占位符——`<REPO_ROOT>` 仓库根、`<WORKSPACE>` 工作区根、`<WORKSPACE_PARENT>` 工作区上级目录、`<DSH_HOME>` DSH 安装目录、`<DSH_INSTALL>` DSH 包目录、`<USER_HOME>` 用户主目录、`<CONSOLE_NODE>` 控制台 Node 可执行文件。除路径字面量外，命令、输出、哈希与结论均保持原样。

冻结日期：2026-11-30；适用实现基线：Node v24.21.0、桌面宿主包 0.2.2-rc.1。本文件是下游实施契约，不是已实现或已通过宿主验证的声明。产品依据为 [06 用户确认](../06-需求确认与首版范围.md)；本轮明确先完成插件，Android 业务 App 留给用户之后用插件开发。长期自动交付终点为 PR，合并和发布由用户处理。

> **2026-12-07 会话化实现说明**：下文 §1–§8 保留 2026-11-30 冻结契约原文，作为安全边界与历史依据；其中“入口/调度/宿主/客户端尚未实现”“全局项目表单为主入口”等描述**已被后续实现取代**。当前实现状态与主流程以本节和 [session-team-install](session-team-install.md) 为准；与本节冲突的旧文字不再代表当前产品入口。

## 0. 当前会话化实现状态（2026-12-07）

### 0.1 产品主流程

1. 用户在**当前 DSH 会话**中确认项目/目标/需求/模型/容量/拟申请能力。
2. 模型通过 `autodev_session` 的 `prepare` 只写当前 root Session 的草案。入口必须由 exact live root Agent 推导；模型不能提交 sessionId、actor、userApproved 或授权票据。工作区由 `workingDirectory.ensure` 取得，不猜进程 cwd。
3. 用户执行 `autodev` 命令（展示为 `/autodev`，无参数）打开当前 Session 右栏 `autodev-team`。命令只打开面板，不创建/授权/启动。
4. 右栏只读展示 `SessionDraftView`：项目、目标、当前 Session 目录、草案 revision/digest、模型、团队容量、初始任务、拟申请能力与缺失项；不重复填写全局项目/workspace 表单。
5. 用户点击开启，提交 `expectedDraftRevision + draftDigest + requestId + capabilities`。服务端要求同版、目录未漂移、capabilities 为草案展示能力的子集且包含 `dispatch`；在最终事务前重读草案并核对 revision/digest，旧版不得开工。
6. 项目阶段创建项目、授权、设置、初始任务与 `start_operations`；随后启动 captain。阶段失败/不确定保留真实状态：项目已创建、授权已记录、队长启动待核对分别展示，不伪造成功、不自动重放。
7. 团队按需创建：默认 `adaptive`，容量上限默认 4 工程师 / 1 reviewer / 1 critic，可配置；不是固定四人。持续成员复用原 Session，首次独立验收使用独立 reviewer 上下文。
8. 停止先关闭 admission，再发送真实 stop/dispose；忙成员保持 `pending`，只有当前 project/member/session/run/attempt 匹配的可信 quiescence receipt 才结算 `retired`、撤销旧 attempt 写租约并释放资源；旧 attempt 的迟到 receipt 被拒绝。
9. DSH 重启/冷恢复进入 `recovery_pending`/`resume_required`，必须真实用户继续；旧代次/旧会话 fence 保留。

### 0.2 会话数据契约

- `contractVersion=1`，`DRAFT_DIGEST_VERSION=1`，`SCHEMA_VERSION=3`；草案 digest 绑定 sessionId、workspace 与受控 draft 内容。
- `session_drafts/session_draft_heads` 持久化草案；`(session_id, request_id)` 幂等：同 payload 重放返回原 revision/digest，不因后续草案而升版；同 requestId 不同 payload 拒绝。
- `start_operations` 持久化启动状态/阶段/errorCode/projectId；`workspace_leases` 保证同一目录不被第二个 Session 静默并行写。
- `projects.session_id/workspace_source` 绑定会话；旧项目无 `session_id` 只保留只读/历史入口，迁移不自动绑定、不自动授权、不自动派工。
- 读草案/团队摘要仅 owner；模型 `autodev_session` 只能 get/prepare/models 当前 exact root Session，不能授权/建项目/start；`autodev_team` 仅 captain 调用 scale/policy/retire。
- 错误码保留 `SESSION_NOT_LIVE`、`SESSION_NOT_ROOT`、`SESSION_WORKSPACE_UNAVAILABLE`、`SESSION_WORKSPACE_DRIFT`、`SESSION_DIRECTORY_BUSY`、`DRAFT_NOT_FOUND`、`DRAFT_INCOMPLETE`、`DRAFT_REVISION_CONFLICT`、`DRAFT_STALE`、`DRAFT_DIGEST_MISMATCH`、`SESSION_TEAM_EXISTS`、`START_IN_PROGRESS`、`START_UNCERTAIN`、`CAPABILITY_NOT_ALLOWED`。

### 0.3 实际 Host 入口

- 工具（9）：`autodev_snapshot`、`autodev_plan`、`autodev_task`、`autodev_dispatch`、`autodev_guidance`、`autodev_verify`、`autodev_review`、`autodev_session`、`autodev_team`；`autodev_session` 的 action 为 `get`、`prepare`、`models`。
- 命令：`autodev`（无参数，只打开当前 Session 右栏）。
- HTTP（Connection 认证，owner-only）：`GET /api/autodev/snapshot`、`POST /api/autodev/action`、`GET /api/autodev/session`、`POST /api/autodev/session/start`。
- Client inject 顺序：connection、ui-layout、ui-sidebar、ui-workspace、ui-commands、ui-sidebar-right；右栏 tab 由 mounted Session 提供。
- 写工具（`write/edit/apply_patch/str_replace_editor`）在 exact Agent/lease/role/scope/restatement/trusted-definition 之外，还必须读取当前 ledger `authorization.capabilities` 并包含 `workspace_write`；缺授权在任何 tool body 前 fail closed，不能只靠 Client 禁用按钮或自动补授。
- 持久成员派工从受信 binding/project `session_id` 定位 exact live root，不使用全局“唯一 root”猜测；两个 live root 时仍只向团队 owner 子会话投递，owner 缺失明确 `PARENT_UNAVAILABLE`。

### 0.4 安装/迁移/验证边界

- 仅通过官方 `plugin_manager` 安装/更新；是否重载以实际返回为准；不手工改 profile、不另起服务器。
- v1→v2/v2→v3 打开时先备份再事务迁移，失败回滚并保留备份；不删除旧账本、不自动绑定/授权/派工；回退限制见 [session-team-install](session-team-install.md)。
- 当前验证证据以 [session-team-validation](session-team-validation.md)、[session-team-review](session-team-review.md)、[ui-v2-validation](ui-v2-validation.md)、[live-sidebar-validation](live-sidebar-validation-20261208.md) 与 [live-sidebar-review](live-sidebar-review-20261208.md) 为准；t64 当前字节 client 52/52，Node 271 tests / 219 pass / 0 fail / 52 ASAR skip，实际 Electron 76/76 pass / 0 fail / 0 skip。真实浏览器、slash 投递、owner 点击、真实模型/LLM、GitHub PR/远端 head、活跃 profile job 仍未验证。

### 0.5 右栏 v2/首屏修正、Host 就绪与队长交接（2026-12-08）

- 右栏按用户批准设计终稿组织：项目卡、分段进度、captain 根与子成员缩进连接线、当前任务、成员详情；实际成员按需增减，不预画空槽位、不显示固定人数。t61 把首屏固定为 Header → tabs → active 状态提示 → 当前 tab 内容；工位才含紧凑项目卡/成员树，任务不重复项目/控制，完成的开启记录与 ControlBar 归决定 tab 并默认折叠；uncertain/failed/starting 不被折叠隐藏。
- 四个核心角色（captain/engineer/reviewer/critic）160px 头像以 PNG data URI 内嵌；未知角色用姓名/角色首字回退。product/sre/security/data 预备角色未启用、未内嵌；本轮不扩展权限角色体系。
- `reasoningEffort` 允许省略/null，语义为“模型默认推理”。契约/持久化保留 null；startMember/startMemberAgent 在 null/undefined 时完全不向 `agentOptions` 写该字段（不是 null/空串），显式值原样传递。
- `autodev_session` 的只读 `models` action 经安装版 `ctx.llm.listProviders/listModels/resolveModelInfo` 返回 provider/model/reasoning efforts；不读凭据、不写账本、不硬编码名单。catalog 只用于展示，不是启动白名单；启动仍由宿主解析实际路由并给出真实错误。
- HostAdapter 的 `state`/`readiness` 只按真实服务、control 绑定和 disposed 判定；`online` 只表示可接纳操作，不表示项目运行或模型执行成功。`version=unknown` 仅诊断。队长 promptPackage 含 goal/需求验收/已有任务/capabilities 与先 snapshot→plan→task 的步骤；模型可见 render 输出结构化实体与错误。activation 观察持久化到 `member_observations`，`CAPTAIN_BOOTSTRAP_NO_TASKS` 与 failed 分开，不自动重放。
- team 存在时，uncertain/failed/starting 的持久阶段/errorCode 仍可见，刷新/重开从服务端恢复且不自动重放；completed+paused/resume_required/offline 显示当前真实状态。真实浏览器视觉、`/autodev` 投递、owner 点击、真实模型/LLM 与 GitHub 远端仍未验。运行中的村情项目应保留，部署/重载与是否让 owner 继续由队长处理，不由插件自动恢复或重派旧任务。


## 1. 已核实事实、范围与边界

- 当前项目为 `feat/initial-plugin`，没有 commit，现有文件全部未跟踪；本轮不暂存、不提交、不清理现有内容。没有 Git remote 输出。GitHub 身份验证曾成功、建私库曾返回 403 属已报告历史，本轮未访问账号；不能据此显示仓库已建成。
- 实际存在的生产模块只有 [ledger.js](../src/core/ledger.js) 与 [GitHub client](../src/github/client.js)。入口、调度、验收、宿主和客户端尚未实现；包声明的入口与客户端 bundle 目前不是可加载产物。
- 2026-11-30 以指定 Node 运行两份现有测试：29 项，24 通过、5 失败。测试使用临时/内存 SQLite 与注入 fetch，没有真实 GitHub 请求；SQLite experimental 警告不等于测试失败。
- 当前工作区、单仓库、一个团队同时推进一项业务需求；同需求独立子任务可并行。文件和共享资源必须有唯一写入负责人。首版不默认 worktree，不更改宿主实现、不接管 `.agent-teams`。
- 队长是插件创建并受权限约束的协调成员，不把用户当前根会话改造成无限权限队长。独立验收首次使用新上下文，普通返修复用原验收成员；Critic 按需一轮。
- DSH 在线时内部事件自动推进；浏览器关闭不构成暂停，宿主退出期间不执行；重新启动恢复账本但等待实际用户继续。用户停止、预算耗尽、权限不足、结果不明均不得被普通消息/定时事件绕过。

## 2. 模块边界和唯一写入责任

所有运行状态由账本负责持久化；其他模块不得直接打开第二个 SQLite 连接或修改表。业务代码通过 control 门面调用受校验方法。模型不能获取 ledger/HostReceipt/用户控制能力对象。

| 实施负责人 | 独占文件（均相对项目根） | 职责与可写对象 |
| --- | --- | --- |
| core | `src/core/ledger.js`, `contracts.js`, `control.js`, `scheduler.js`, `acceptance.js`；对应 core 测试 | schema/migration、单写者、事务/revision、计划/需求/任务/attempt/资源、消息/交接、事件/outbox、裁决/预算、快照与控制 action。唯一 SQLite 写入者 |
| github | `src/github/client.js`, `workspace.js`；GitHub/workspace 测试 | HTTPS GitHub 客户端、参数化 Git 与需求差异审计；凭据仅请求内存；Git 写入只能经注入的宿主受控执行器 |
| host | `src/host/subagents.js`, `evidence.js`, `routes.js`, `src/index.js`, `package.json`, `cordis.patch.yml`；host/routes 测试与打包脚本 | 真实身份映射、权限/模型路由、成员生命周期、可信收据、认证路由、插件装配/卸载/客户端构建。证据文件唯一写入者；不替模型任意执行 shell |
| client | `src/client/index.js`, `styles.js`；client 测试 | 宿主中央面板/导航、轻量工位、总表与队长计划；仅 GET 快照和 POST action，无本地业务状态写库 |
| 集成/独立验收 | `README.md`, 验证文档；经队长分配才可改其他文件 | 固定版本端到端验收与文档；不能同时越过四个负责人的文件锁 |

`contracts.js` 导出 `CONTRACT_VERSION = 1`、状态枚举、`validateAction`/`validateSnapshot`。它是 core 的文件；下文即完整语义来源，UI 可先用相同 schema 的 fixture 开工，集成时必须对真实返回调用验证器，fixture 通过不代表 API 完成。接口变更先更新本文件并通知相关所有者，不能让消费者各自猜字段。

## 3. 身份、授权与公共数据

内部身份为不接受 JSON 构造的 `Actor`：`user` 来自真实 Connection owner principal 或宿主真实用户命令事件；`captain/member/reviewer/critic` 来自宿主精确 live Agent、持久 sessionId 与账本成员映射；`system` 来自私有宿主适配闭包。模型传入 `role`、`memberId`、`userApproved: true`、消息中“用户同意”一律不是授权。

成员 API 的 payload 不接收调用者身份字段。宿主调用 control 时加入 `Actor`；已有 ledger 的 `memberId` 参数只是内部存储键，由 control 从 Actor 推导，不能暴露为可冒认调用者的工具参数。派工/改派的目标memberId仍允许在payload中指定，必须是已登记成员。每个成员请求还校验 projectId、taskId、attemptId、runId、sessionId 和当前成员绑定。UI 是当前个人 owner 的控制入口；原始 HTTP request 上的字符串身份头不是身份来源。

插件的captain、工程师、reviewer、critic均为用户根会话的直接子成员；host持有精确live根Agent作为派工parent，captain按账本权限协调这些同级成员，模型不能自行创建孙成员。这样不把用户根会话限制成只读，也不默认要求额外嵌套深度。parent不在live注册表时返回PARENT_UNAVAILABLE，等待用户在真实会话恢复后重绑，不伪造parent/用户输入；宿主深度/并发限制仍须实际核实。

公共 JSON 使用 camelCase，时间统一 epoch milliseconds，ID 为不透明字符串，路径为项目根相对 POSIX 路径；缺值使用 `null`，列表为空使用 `[]`，未知真实状态使用 `unknown`。现有 ledger 的 undefined 字段由快照投影转换。所有变更带 `projectId, expectedRevision, requestId`，requestId 为调用方生成的 UUID；相同 actor+requestId+相同 payload 返回第一次结果，不同 payload 报 `REQUEST_ID_REUSED`。

```js
// action 公共信封，Actor 由入口单独注入
{ contractVersion: 1, projectId, expectedRevision, requestId, type, payload }
// 成功/失败；失败不得附原始异常、凭据、请求头或外部响应正文
{ ok: true, contractVersion: 1, projectId, revision, result }
{ ok: false, error: { code, message, retryable, operationId: null }, revision: null }
```

`Project`：`{id,name,workspace,goal,state,revision,runId,activeRequirementId,authorization,settings,createdAt,updatedAt}`。authorization 仅显示已授权 capability 名称、授权来源/事件引用与时间，不含密钥。state 为 `ready|running|pausing|paused|stopping|stopped|resume_required|blocked`。

`Requirement`：`{id,projectId,title,sourceRefs,acceptanceCriteria,dependencies,state,prId}`；state 为 `pending|active|awaiting_merge|completed|cancelled|blocked`；dependencies 为 `{requirementId,condition:'completed'|'merged'}`。

`Task`：`{id,projectId,requirementId,title,kind,state,dependencies,inScope,acceptanceCriteria,verifyCommands,currentAttemptId,memberId,result,blockers}`。kind 保留现有 `work|implementation|verification|review|critic|repair|integration`；state 为 `pending|dispatching|running|recovery_pending|completed|failed|cancelled|blocked`。verifyCommands 为 `{id,executable,args,cwd,required,inputs?,outputRoots?,timeoutMs?}`，由需求契约冻结并经授权执行，不接受模型拼接字符串替换；`executable` 必须是绝对路径文件，`cwd` 为项目内目录，`inputs` 为冻结输入文件，`outputRoots` 为允许产物目录（需 workspace_write），`timeoutMs` 为 1–600000 毫秒。前台/异步执行由 `verification.run` 的 `background` 选择，模型不能提供 argv、cwd、退出码或结果。

`Attempt`：`{id,taskId,memberId,sessionId,runId,generation,state,startedAt,endedAt,restatement}`。state 为 `reserved|active|stopping|recovery_pending|revoked|completed|failed`；restatement 为 `{implements,acceptance,excluded,acknowledgedAt}`，必须在写入/命令执行前记录并可查。每成员最多一个未结束 attempt。

`Plan`：`{id,requirementId,goal,steps,nextStepId,waiting,revision}`；step 为 `{id,text,taskIds,dependencies,state}`，state 为 `planned|ready|dispatched|completed|blocked`。没有 task/attempt 不能标为 dispatched；计划文本修改不静默改写已运行任务。

`Message`为 `{id,projectId,senderId,recipientId,taskId,attemptId,type,body,batchId,state,createdAt,hostMessageId,handledAt}`，state为 queued|reserved|accepted|handled|rejected；`Handoff`为 `{id,projectId,kind,fromAttemptId,toTaskId,toAttemptId,package,state,sentAt,receivedAt,handledAt}`。`Review`为 `{id,taskId,attemptId,reviewerId,snapshotId,criteria,findings,evidenceIds,state,critic,verdict}`，state为 draft|critic_pending|ready_for_verdict|final；criteria项为 `{criterionId,status,evidenceIds,reason}`，status为passed|failed|not_run|unknown，critic为null或 `{reasonCodes,memberId,position,findings,evidenceIds,respondedAt}`。`Failure`为 `{id,taskId,attemptId,code,summary,evidenceIds,createdAt}`；`ImprovementSuggestion`为 `{id,failureIds,text,state:'proposed'}`，只记录建议。

`settings`结构为 `{defaultModel,roleModels,budget,queue,critic}`；budget为 `{maxSafeRetriesPerTask,maxAttemptsPerRequirement,maxWallTimeMs}`，工程初始默认1、32、7200000（2小时），分别允许0–3、1–256、60000–86400000；达到时间/attempt上限保留事实等待user调整，调整不覆盖明确stop。queue为 `{batchBytes,maxMessageBytes,warnMessages,maxMessages,maxBytes}`，默认见4.3，均为正安全整数且batchBytes≥maxMessageBytes、warnMessages<maxMessages、maxBytes≥batchBytes；单值最大16MiB或65536条。critic为 `{maxRounds:1,severeAt:'high',criticalPaths:[]}`；severeAt可为high/blocker。以上是可调整工程默认值，不把未选额度宣称为用户已确认；未有价格信息不编造金额/token费用，显示usage unknown并仍执行attempt/时间限制。

## 4. 账本与调度接口

保留现有 `openLedger(path)`、create/get/list/updateProject、addRequirement、addTask、get/listTasks、startProject/resumeProject、startTask、finishTask、confirmAttemptQuiescence、assertDispatchAllowed、close 的调用形状；新字段可加，现有29项测试不得删除。生产中只能由单例服务持有 ledger，底层方法不直接注册给模型。

### 4.1 单写者与冷恢复

- 生产 `openLedger(path)` 在执行任何迁移/恢复 SQL 前先获得同一路径的独占服务锁；`:memory:` 为独立测试实例，不共享锁。锁记录 `{pid,instanceId,startedAt}`，同目录 exclusive create，PID/启动身份可验证，持有期间不可被另一个实例接管；SQLite `BEGIN IMMEDIATE` 只保证短事务互斥，不能替代服务生命周期锁。
- 同一活进程第二次 open、第二进程 open 一律 `LEDGER_BUSY`，不得执行当前源码的 `UPDATE ... resume_required`。插件热重载先停止旧调度并完成释放，再由新实例接管；不能用“同PID”允许两服务并写。
- 锁主已被操作系统证实退出且锁身份仍相同时才能清理遗留锁并重新 exclusive create；仅心跳过期、PID不存在于宿主Agent注册表、探测权限拒绝/身份未知都不足以证明死亡，返回 `OWNER_UNVERIFIED`，交给用户处理。PID复用/空损坏锁同样不自动接管。不可用超时强抢。
- 新服务成为唯一写者后创建 `instanceId`；仅这条冷接管边界把前一运行代次改为 resume_required，把活跃 attempts 改 recovery_pending，保留 paused/stopped。服务锁失效立即关闭调度/副作用入口。人工继续还需宿主确认旧成员已 quiescent；runId 在继续时重建，旧代次永远不能更新新状态。
- 必测：双实例/双进程竞争、活跃owner不受第二open改变、正常close重开、模拟crash锁恢复、未知owner拒绝、重启paused/stopped、恢复前旧attempt回报拒绝。不能为测试方便绕过生产锁。

持久目录默认 `join(homedir(), '.dsh', 'autonomous-dev-team', sha256(realWorkspacePath))`，可用绝对 `dataDir` 覆盖；其中 `ledger.sqlite`、`evidence/`、`exports/` 都不写入业务仓库。路径由宿主/用户配置，模型不能指定；工作区真实路径规范化后参与digest。迁移使用 schema_version，先创建一致备份，在事务内升级，失败回滚并只读报告；不删除旧数据。导入校验schema/digest，恢复后统一disarmed且需重新核实授权，导出不能成为授权票据。

内部mutation共用 `M = {projectId,expectedRevision,requestId}`；ledger返回 `{project,...result}`，control投影为公共成功信封。`upsertPlan`使用 M+plan.save payload；`updatePendingTask`使用 M+task.edit payload；`requestControl`使用 M+`{type:'pause'|'stop'|'resume',reason}`；`reassignTask`使用 M+task.reassign payload；`setRequirementPr`使用 M+`{requirementId,operationId,pr}`；`recordUserMergeNotice`使用 M+pr.merge.notice payload及宿主核实收据；`recordFailure`使用 M+`{taskId,attemptId,code,summary,evidenceIds}`。`recordControlSettled`只接受私有HostReceipt和controlId，不能由模型提交。消息/交接变更同样带M，纯read不带expectedRevision。

`reserveDispatch`使用 M+`{taskId,memberId}`；recordDispatchAccepted/Failed由system执行，在事务内用attemptId/runId/current revision核对，不因网络等待持有旧revision而无限重派；失败outcome只允许 rejected|uncertain。`Blocker = {code,taskId,dependencyIds,resourceKeys,message}`；`Eligibility = {eligible:true,requirementId,snapshotId,reviewId,evidenceIds}`，不满足直接抛安全错误。`sourceRefs = [{id,kind:'user_message'|'document'|'external',uri,excerptDigest}]`；验收criteria为 `{id,text,required,commandIds}`；findings为 `{id,severity:'low'|'medium'|'high'|'blocker',problem,requiredFix,evidenceIds,resolved}`；artifactRefs为 `{id,relativePath,sha256,sizeBytes,mediaType}`，不含任意外部绝对路径。

### 4.2 原子开工和生命周期

`ledger.startTask({projectId,expectedRevision,taskId,memberId})` 与调度预留必须共用同一事务门禁，次序为：当前revision/运行门禁→task pending→所有依赖有效完成→业务需求占用→成员占用→文件/资源占用→预算→创建attempt/资源锁/outbox→revision++。失败不得留下attempt、锁或activeRequirementId。依赖 blocked 时优先 `DEPENDENCY_BLOCKED`，不能用 MEMBER_BUSY 掩盖依赖错误。

依赖任务状态 completed 还须满足其 kind 的正式验收契约；失败/取消不解除依赖。同需求多个就绪任务允许并行；项目 activeRequirementId 不同且仍 active 则 `REQUIREMENT_BUSY`；它只在需求必要任务/验收已完成且PR已核实创建、或需求正式取消后释放。awaiting_merge 需求不占业务推进槽，下一项仅在不依赖未合并PR时可开工。成员拥有 reserved/active/stopping/recovery_pending 时 `MEMBER_BUSY`。文件路径先 canonicalize/realpath、检查根内、Windows大小写/符号链接别名折叠，资源key也参加同一事务；冲突 `FILE_BUSY|RESOURCE_BUSY`。

```js
createScheduler({ ledger, host, clock })
// 事件只唤醒协调队列；同project串行tick；不同就绪任务在一次tick预留后可并行发送
scheduler.tick({ projectId, eventId }) // => Promise<{ dispatched: string[], blocked: Blocker[] }>
scheduler.shutdown() // 停止新派发，等待本插件已接纳effects结算，不谎报成员停止
```

ledger 新增 `reserveDispatch(input)` 返回 `{project,task,attempt,outboxId}`，`recordDispatchAccepted({attemptId,hostMessageId,sessionId})`、`recordDispatchFailed({attemptId,code,outcome})` 仅供宿主闭包调用。先提交reservation/outbox，再调用宿主；跨 SQLite/宿主/网络不得持有事务。消息被接纳但响应丢失时记 uncertain 并核对消息ID/会话日志，不直接重派。宿主 started 事件才把 dispatching 改 running。成员终结回报与宿主实际idle/quiescence分别记录，前者不立即释放文件锁；两者满足后才允许改派。

pause/stop 先原子关闭admission，再发中断/回收，状态为 pausing/stopping；宿主确认回收后 paused/stopped。超时保留 recovery_pending 及资源锁，显示未知，不把请求当完成。安全有限重试只用于已确认无副作用且旧代次终结的失败；新attemptId/new generation，原证据保留；外部结果不明不自动重试。预算计入调用/执行/审查/Critic/返修，耗尽先关闭admission并阻塞，独立无关任务可继续。

### 4.3 计划、消息与交接持久方法

新增方法由 core 实现并在 control 检查身份后调用：`upsertPlan(input)`、`updatePendingTask(input)`、`requestControl(input)`、`recordControlSettled(input)`、`reassignTask(input)`、`setRequirementPr(input)`、`recordUserMergeNotice(input)`、`recordFailure(input)`、`exportProject(projectId)`。都带revision/requestId；运行任务不可通过 edit 覆盖，必须 guidance、pause 或 reassign；改派先撤销旧attempt写权并等待quiescence。

消息：`enqueueMessage({projectId,senderId,recipientId,taskId,attemptId,type,body,idempotencyKey}) => {messageId,queueState}`；`reserveDelivery({projectId,recipientId,maxBytes}) => {batchId,messageIds,items}`；`acknowledgeDelivery({batchId,hostMessageId})` 只表示宿主接纳；`acknowledgeHandled({batchId,attemptId,handledMessageIds})` 表示成员实际处理，未确认项仍可查。身份由入口推导。

合并条件为发送者、接收者、项目、任务、attempt、消息类型六项全部相同，普通指导合批且按原顺序保存每条ID/原文；type只允许 `guidance|replaceable-status|decision|evidence|stop`，只有明确 replaceable-status 允许最新投影覆盖，原文仍保存。决定/停止/证据不可合并覆盖。每批按UTF-8字节限额分拆、不拆单消息；超大单条拒绝并明确返回，停止单独优先队列。工程默认可配置：batch 128KiB、单条64KiB、告警积压256条、保护上限1024条或4MiB；达到保护上限 `QUEUE_BACKPRESSURE`，不得已接纳后丢失或自动打断成员。batch不能小于允许的单条上限。阈值需实际压测确认并在设置显示。

交接：`createHandoff({kind,fromAttemptId,toTaskId,package})`、`receiveHandoff({handoffId,attemptId})`、`handleHandoff({handoffId,attemptId,evidenceIds})`；kind为 captain_assignment|engineering_review|reassignment。package包含 goal/sourceRefs/decisions/snapshotId/verificationEvidenceIds/unresolved/recoverySteps，状态 sent|received|handled 分离。改派的接收不能解除旧资源锁。

## 5. 可信证据、独立验收与 Critic

```js
createAcceptance({ ledger, evidenceStore })
acceptance.submitDraft(actor, {projectId,taskId,attemptId,snapshotId,criteria,findings,evidenceIds})
acceptance.decideCritic(actor, {draftId,reasonCodes})
acceptance.submitCritic(actor, {draftId,position,findings,evidenceIds})
acceptance.finalize(actor, {draftId,verdict,reason}) // pass|needs_revision|blocked
acceptance.assertPrEligible(projectId, requirementId, snapshotId) // => Eligibility 或抛错
```

`Snapshot` 为 `{id,repositoryRoot,headCommit,baseCommit,treeDigest,dirtyDigest,capturedAt}`；未有commit时 headCommit/baseCommit 为null但仍须真实文件digest，PR之前必须冻结真实commit。任何相关文件变化使旧pass失效，重新自检/复验。一次验收的所有必要criteria绑定相同snapshotId、需求原文和有效裁决。

`Evidence` 为 `{id,projectId,taskId,attemptId,sessionId,snapshotId,kind,source,toolCallId,hostEventSeq,commandId,startedAt,endedAt,exitCode,artifactRefs,contentDigest,status}`，source 为 host_tool|host_runtime|user_attestation；status 为 passed|failed|not_run|unknown。只有已核对的 host_tool/host_runtime 可满足必须执行的自动验收，用户/成员提供的说明仅是待核实材料。

host/evidence.js 提供 `createEvidenceStore({ledger,artifactRoot,sessionQuery})`，私有 `captureToolReceipt(exec,result)` / `captureRuntimeReceipt(event)` 从宿主实际工具调用、完成/进程退出事件取得命令、cwd、开始/结束、exitCode、artifact digest与快照。收据为进程内不可由JSON构造的HostReceipt（私有WeakSet登记）；`recordReceipt(receipt)`验证归属后才入账。模型工具仅可引用已有 evidenceId，不能调用 capture/record 任意JSON。日志路径必须在专用artifactRoot内，查阅/导出前脱敏，凭据头/环境值永不记录。异步job仅有jobId不构成通过，必须取最终结算；输出被截断不丢失完整产物引用。未能取得可靠host事件时标 not_run/unknown 并阻止必要验收与PR，不能以自报补齐。

初次reviewer session不继承工程师聊天；给原始需求、契约、裁决、冻结版本及实际证据。reviewer与实现/返修参与者session/member集合必须不交叉；只换persona不算独立。普通返修由原reviewer复验新snapshot；有争议再新上下文。Critic触发码 `severe_finding|substantive_dispute|repeat_failure|critical_rule_changed|user_requested`，关键规则文件/阈值可配置，普通低风险文案不触发、SDK缺失先标环境阻塞。草稿→必要Critic→正式裁决→返修；Critic默认最多一轮及回应，可同意，不先把草稿变正式失败。仍不确定交队长裁决；真实业务缺口才问用户。

持久化接口为 `ledger.recordReviewDraft(M, draft)`、`ledger.recordCriticResult(M, {draftId,critic})`、`ledger.commitReviewDecision(M, {draftId,verdict,snapshotId,evidenceIds})`，均返回 `{project,review}`；仅acceptance模块持有这些写能力，先完成Actor/独立性/证据/版本/必要Critic校验再提交。现有finishTask仍拒绝成员直接completed质量任务；正式裁决事务同时终结review attempt、保留裁决不可覆盖，返修建立新task/attempt再复验，不能让模型绕过acceptance直写ledger。

`assertPrEligible` 必须同时校验：需求有效契约、工程自检实际通过、独立正式验收pass、所需Critic闭环、所有必要运行证据完成且版本一致、无资源/权限/外部结果不明、workspace整体差异通过、项目remote能力已授权。实现完成、自测通过、独立验收通过、PR创建、用户合并、发布绝不折叠成一个done。

## 6. 宿主适配、权限与生命周期

静态读取的实际发布JS（根为 `<DSH_INSTALL>/node_modules/@deepseek-ai/`）：

| 宿主文件与行号 | 本轮可确认的接口 | 尚须真实运行核实 |
| --- | --- | --- |
| `dsh-subagent/lib/index.js:3051,3087,3102,3120,3148` | `startActivation(spec)`、`sendMessage(sender,targetId,content,{signal})`；内部symbol deliverPrompt；`interrupt(id,authority)`为fire-and-return；`drainChildren(parent,ids)`等待选定activation释放 | 冷恢复权限/模型安装、事件归属、接纳/执行区分、Windows真实停止及副作用结算 |
| `dsh-subagent/lib/index.js:1934` | 自然结算实际等待 `agent.whenIdle()` 及inbox/后代处理 | 等待idle不能代替外部任务/子进程已停止证据 |
| `dsh-tools/lib/index.js:433,453,477,649` | `register`必须有output schema/render；scoped `restrict`只限制global/inherited工具，own scoped注册可仍可见；`guard`提供执行前拒绝 | 队长的完整有效工具集/原生与PTC执行路径都不能写文件或执行任意命令 |
| `dsh-client-connection/lib/index.js:736,742,820` | requestRejection、admit返回Peer；Connection exact fetch routes要求owner | 同源/身份拒绝、重启cookie/连接恢复及动作审计 |
| `dsh-client-ui-layout/lib/client.js:522,699,713` | `layout.selectPanel(id)`，`main` keyed slot | 现有GUI实际注册/卸载、窄屏/动效和真实API联通 |

包声明的types路径本机读取不存在，不能把缺失d.ts或参考Teams源码当运行验证。参考Teams仅说明可借鉴模式，不能依赖其服务/存储。宿主适配应从当前真实JS实现核对具体start请求组成与消息source，不猜旧版persona/toolFilter字段能被接受。

```js
createHostAdapter({ ctx, ledger, evidenceStore })
host.capabilities() // => {version, memberLifecycle, toolRestriction, authenticatedRoutes, evidence, clientSlots, diagnostics}
host.bindControl(control) // 一次性绑定；绑定前拒绝startMember与模型工具调用
host.startMember({projectId,memberId,role,modelRoute,parentSessionId,attemptId,promptPackage,signal})
// => {sessionId,messageId}; role/model来自持久配置，不接受model发起的越权覆盖
host.deliver({sessionId,attemptId,batchId,items,mode:'queue'|'steer',signal}) // => {messageId}
host.stopMember({sessionId,attemptId,reason}) // => {controlId,state:'requested'}
host.awaitQuiescence({sessionId,attemptId,controlId,signal}) // => 私有HostReceipt
host.subscribe(listener) // 事件 started|accepted|settled|failed|quiescent|tool_receipt，返回disposer
host.runGit({projectId,operationId,args,cwd,signal}) // 仅固定Git子命令白名单/参数，经宿主权限执行
host.dispose() // 关闭admission、撤销监听/路由、回收本插件成员后释放ledger
```

capabilities任何必要项unsupported即只读展示+诊断 `HOST_UNSUPPORTED`，不以假成员继续。队长allowlist只含读取/检索和 `autodev_snapshot|autodev_plan|autodev_task|autodev_dispatch|autodev_guidance|autodev_review`；不得含通用write/edit/shell、任意子代理创建、插件管理或凭据访问。会话 `todo_write` 只属于工程师/验收成员的会话内待办，不在队长集合中，也不作为文件、命令或委派能力的例外。既检查可见工具schema也加执行guard，防scoped工具/PTC绕过；冷恢复在第一请求/第一step前重装并核对。若无法保证，停止团队写入推进并报告缺失能力，不能仅加prompt说“只读”。工程师按attempt的文件/资源范围授权，越界拒绝；验收只读代码，可执行已授权验收命令。真正用户启动/继续入口仅owner UI或宿主真实用户命令；captain不能制造user actor。

project.start由服务建立captain记录并启动其独立协调上下文；工程师按同需求可并行就绪任务按需建立/复用，reviewer首次新context、critic触发时按需建立，不要求用户手工逐个登记。core内部 `upsertMember(M,{id,role,sessionId,modelRoute,activity,currentAttemptId,observedAt})` 仅供host/scheduler闭包，创建前持久分配memberId，宿主接纳后绑定sessionId；会话label不能代替身份。任务task.dispatch目标须已登记并空闲，自动tick按角色选空闲成员或建立成员，仍受模型/预算/文件/宿主并发门禁；无可用角色路由显示MODEL_UNAVAILABLE而不偷偷切换。

模型路由配置 `defaultModel:{provider,model,reasoningEffort}` 与 `roleModels:{captain,engineer,reviewer,critic}`，宿主目录精确匹配并持久化。当前规划/审查指定 `magpie-responses / codex/gpt-6.1-sol / high`；执行指定 OpenCode Go DeepSeek V4.1 Flash 1017 尚不可见，保持执行任务未指派，启用并核实精确provider/model后再创建执行成员，不擅自换模型。

## 7. 认证 HTTP、工具与客户端共同契约

统一服务 `createControl({ledger,scheduler,acceptance,host,github,workspace,workspaceRoot})` 导出 `getSnapshot(actor,{projectId})`、`act(actor,envelope)`、`dispose()`；`getSnapshot`返回SnapshotView（未选项目返回ProjectsView），`act`返回Promise公共信封。`workspaceRoot` 为插件/宿主当前工作区绝对路径：`project.create` 对 `payload.workspace` 与服务端 root 各自 realpath 规范化（Windows 大小写折叠）后比较，不一致返回 `WORKSPACE_MISMATCH` 且不落库；未提供 root 的核心单测不启用该比较。宿主工具和HTTP只调用这两者。用户权限与模型权限分别检查；工具名只是入口，不是授权。模型工具schema拒绝额外调用者身份、授权票据及原始证据字段，但允许表中目标memberId及已有evidenceIds。

装配顺序固定为 ledger→evidenceStore→host→acceptance→scheduler→github/workspace→control→host.bindControl(control)→registerRoutes。`registerRoutes({ctx,control})`返回disposer，仅src/index.js入口导出Cordis `apply(ctx,config)`/`inject`，host子模块导出本文工厂与registerRoutes，config仅接收dataDir与经宿主验证的项目设置，不能有任意命令或明文token配置。宿主工具映射：autodev_snapshot仅getSnapshot；autodev_plan对应project.update/requirement.add/plan.save；autodev_task对应task.add/edit/reassign/restate/result与handoff.receive/handled；autodev_dispatch对应task.dispatch/pr.prepare；autodev_guidance对应message.send/handled与pr.feedback.refresh；autodev_verify对应verification.run（payload仅`{taskId,attemptId,snapshotId,commandId,background?}`，从task.verifyCommands取冻结executable/args/cwd/inputs/outputRoots/timeoutMs，由host验证执行并以真实handle自动记录证据）；autodev_review对应review.draft/critic.request/finalize与critic.submit。每个模型工具接收同一action信封并限制对应type，再由Actor权限校验；user专属控制/授权只在真实用户入口处理，不能通过这些模型工具升级。

使用 Connection 自带认证边界挂 exact fetch routes，避免另开服务器：

`verification.run` 的 `background:true` 只在真实宿主 `shell`/`jobs` 能力可用时启动：服务先持久化 operation，再持有 shell `execution.result()` 与 job handle；调用方用宿主私有 `host.waitForVerification({projectId,operationId})` 等待同一 promise 的最终证据，重复等待不重跑、不重复记账。证据写入使用 `attemptId+snapshotId+commandId+callId` 关联，真实退出码/超时/取消/缺 proof 分别映射为 passed/failed/not_run/unknown；generic job 结算只产生 unknown，不推断 exit0，也不读取模型 job cursor。

- `GET /api/autodev/snapshot?projectId=...`，没有projectId只返回项目列表及全局capabilities；有projectId返回下述SnapshotView；只允许当前owner已登记项目，响应 no-store。
- `POST /api/autodev/action`，JSON action信封，Content-Type application/json、body上限256KiB，解析前完成Connection admission/owner与Host-Origin检查。优先 `connection.fetch.register({path,methods,requestBody:'buffered',fetch})`；若实际装配只允许webServer.register，必须显式 `connection.admit(req)` 并检查peer.principal.kind===owner，缺Connection为503，不裸露loopback接口。
- 读UI默认2秒刷新（界面隐藏可降频），只投影已提交事实；请求失败保留最后快照并标stale/offline，禁用依赖实时状态的写动作。无需先引入未验证websocket服务。浏览器永不收GitHub token。

`ProjectsView = {contractVersion,projects,host}`；`SnapshotView = {contractVersion,revision,host:{state,version,capabilities,observedAt},project,requirements,tasks,attempts,members,plan,messages,handoffs,evidence,reviews,prs,controls,operations,failures,improvementSuggestions}`。host.state为 online|offline|unknown，capabilities各项为 supported|unsupported|unverified且diagnostics为安全字符串数组；operations为 `{id,type,state,requirementId,attemptId,errorCode,status,createdAt,updatedAt}`列表，state为 reserved|running|permission_blocked|uncertain|completed|failed，type为 dispatch|git_commit|git_push|repository_create|pr_create|merge_verify|feedback_read。每次成功action的result固定 `{snapshot,operationId,exportData}`，普通同步action后二者为null；异步副作用先返回operationId和当前快照，UI跟踪operation状态；导出exportData为 `{contractVersion,exportedAt,workspaceDigest,snapshot,sha256}`，内容脱敏，不作为恢复授权票据。members为 `{id,role,sessionId,modelRoute,activity,currentAttemptId,observedAt}`，activity为 unknown|offline|idle|starting|running|stopping；PRS为 `{id,requirementId,owner,repo,number,url,headCommit,baseCommit,state,feedback,feedbackTruncated,mergeNotice}`，state为 preparing|uncertain|created|awaiting_merge|merged；controls为 `{id,type,requestedAt,state,settledAt,errorCode}`，state为 requested|settled|failed|unknown。其余集合复用前述结构；messages/handoffs/evidence/reviews按task关联，禁止把artifact任意路径直接作为未鉴权静态URL暴露。

| action type | payload（除此不接收任意字段） | 允许身份与语义 |
| --- | --- | --- |
| `project.create` | `{id,name,workspace,goal,sourceRefs}`，expectedRevision=0 | user；workspace须宿主当前已选工作区，服务端按realpath规范化比较，不一致返回`WORKSPACE_MISMATCH`且不落库；创建不代表授权远程 |
| `project.authorize` | `{capabilities,sourceRef}` | user；能力限 dispatch/workspace_write/verification/github_repository/github_push/github_pr/github_feedback_read；真实入口事件记录 |
| `project.start`, `project.resume`, `project.pause`, `project.stop` | `{reason}` | user；resume另需旧attempt quiescence；start需预授权与配置满足，不重复要求每项计划审批 |
| `project.update` | `{name?,goal?}` | user/captain；不能更换已运行workspace或扩大授权 |
| `project.settings` | `{defaultModel?,roleModels?,budget?,queue?,critic?}` | user；预算和队列限制校验正数/上界；不能通过此action扩大权限 |
| `requirement.add` | `{id,title,sourceRefs,acceptanceCriteria,dependencies}` | user/captain；粗目标形成草案，不确定处登记问题 |
| `plan.save` | `{id,requirementId,goal,steps,nextStepId,waiting}` | user/captain；只修改计划，不默改运行任务 |
| `task.add` | `{id,requirementId,title,kind,dependencies,inScope,acceptanceCriteria,verifyCommands}` | user/captain |
| `task.edit` | `{taskId,patch}`，patch仅title/dependencies/inScope/acceptanceCriteria/verifyCommands | user/captain；仅pending，依赖须同项目无环 |
| `task.dispatch` | `{taskId,memberId}` | captain；成员需角色模型已启用；实际会话身份在宿主获取 |
| `task.reassign` | `{taskId,toMemberId,reason}` | user/captain；先撤权/停止并确认，再创建新代次 |
| `task.restate` | `{taskId,attemptId,implements,acceptance,excluded}` | 当前工程师；开工前三项约束 |
| `task.result` | `{taskId,attemptId,status,summary,evidenceIds}` | 当前成员；自报不形成独立pass；status completed/failed |
| `message.send` | `{recipientId,taskId,attemptId,type,body,idempotencyKey}` | user/captain/当前成员；sender从Actor推导 |
| `message.handled` | `{batchId,attemptId,handledMessageIds}` | 当前接收成员 |
| `handoff.receive` | `{handoffId,attemptId}` | 当前接收成员；发送由dispatch/交验/改派内部原子生成 |
| `handoff.handled` | `{handoffId,attemptId,evidenceIds}` | 当前接收成员；不与接纳投递混淆 |
| `review.draft` | `{taskId,attemptId,snapshotId,criteria,findings,evidenceIds}` | 当前独立reviewer；系统从草稿/历史/关键规则计算Critic触发 |
| `review.critic.request` | `{draftId,reason}` | user/captain；用户请求记录真实user来源，不能伪造user_requested |
| `critic.submit` | `{draftId,position,findings,evidenceIds}` | 当前独立critic；position agree/challenge/needs_evidence |
| `review.finalize` | `{draftId,verdict,reason}` | 原reviewer；必要Critic完成后，不能任意绕过 |
| `pr.prepare` | `{requirementId,snapshotId,title,body}` | captain；服务检查全部门禁，经已授权Git/网络执行 |
| `pr.feedback.refresh` | `{prId}` | user/captain；只读/汇总通知用户，不外部回复 |
| `pr.feedback.decide` | `{prId,feedbackIds,decision}` | user；decision repair/defer，repair才派新任务 |
| `pr.merge.notice` | `{prId}` | user；服务GET核对merged与对应headCommit后解除依赖 |
| `project.export` | `{format:'json'}` | user；一致性脱敏导出，SQLite备份由服务安全checkpoint/backup流程完成 |

全局GET可用但启动变更被拒时UI仍显示原因。HTTP错误：400 INVALID_INPUT，401 UNAUTHENTICATED，403 FORBIDDEN/PERMISSION_REQUIRED，404 *_NOT_FOUND，409 REVISION_CONFLICT/STALE_ATTEMPT/*_BUSY/DEPENDENCY_BLOCKED/RECOVERY_UNSETTLED/RESUME_REQUIRED，413 REQUEST_TOO_LARGE，415 UNSUPPORTED_MEDIA_TYPE，422 EVIDENCE_REQUIRED/VERSION_MISMATCH/ACCEPTANCE_BLOCKED，429 QUEUE_BACKPRESSURE/BUDGET_EXHAUSTED，503 HOST_UNSUPPORTED/AUTH_UNAVAILABLE，502 EXTERNAL_REJECTED/EXTERNAL_UNCERTAIN。model route不可用为409 MODEL_UNAVAILABLE。所有错误带安全code/message/retryable；revision冲突让UI重读，不静默覆盖或自动重放用户决定。

客户端注册唯一panel key `autonomous-dev-team` 到宿主 `main` keyed slot，导航点击 `layout.selectPanel('autonomous-dev-team')`；ModuleLoader bundle使用宿主React依赖，不创建第二React或独立页面服务。Marvis轻量工位与总表/计划并列：工位显示真实成员、当前attempt、阻塞/离线；任务表显示已登记范围、来源、依赖、产物；计划planned与已派发区分。可折叠证据/交接/审查/PR；可编辑未开始项、指导运行项、暂停/停止/恢复/改派。控件显示request/settled分离；窄屏可用，键盘可达，减少动效时禁动画；不以动画冒充运行。失败记录可生成建议，首版不自动修改自身代码/规则。

## 8. GitHub、工作区与403/不确定结果恢复

保留 `new GitHubClient({tokenProvider,fetchImpl,apiBase,timeoutMs})` 和现有 getAuthenticatedUser/createPrivateRepository/createPullRequest/listReviewFeedback 签名。新增 `getRepository({owner,repo})`、`findPullRequests({owner,repo,head,base})`、`getPullRequest({owner,repo,pullNumber})` 仅GET，用于不确定写入对账/用户合并通知核实；返回经身份校验的JSON。无merge/publish/comment-reply API。反馈返回现有 `{items,truncated}`，每项type/id/author/body/url/createdAt/updatedAt/submittedAt，作者允许合法bot `[bot]`，pending review时间可缺/null；仓库owner仍严格校验，不能复用放宽作者校验。

`createWorkspaceAdapter({host,ledger})` 导出 `inspect({projectId,requirementId,baseRef}) => WorkspaceSnapshot`、`prepareBranch({projectId,requirementId,snapshotId})`、`commitAndPush({projectId,requirementId,snapshotId,paths,message,operationId})`。snapshot含 branch/head/base/statusIndex/statusWorktree/untracked/requirementPaths/fullDiffPaths/digest。只在真实宿主Git执行结果后记录；不从服务用child_process绕过权限。Git args数组、固定命令白名单，不嵌shell/凭据URL。完整检查 base..HEAD 全部提交和工作区，而非仅最后commit；不覆盖、reset、clean、悄悄stage用户无关改动。同文件混杂无法分离或diff含非本需求路径即 WORKSPACE_MIXED 阻塞。

无commit时需先在已授权当前目录核对允许初始化的基础文件集合，建立目标分支的必要base commit，再以需求分支形成PR；不能创建同head/base或空PR，不能把用户已有内容当可随意重写模板。无适当remote时按项目已授权owner创建private repo，核实response privacy/id/full_name/owner再持久化；只有认证user不代表repo权限。

网络每请求临时获取token，仅送允许的GitHub HTTPS Authorization头；测试可注入HTTPS fake fetch。发送前检查URL及序列化body是否含当前凭据原值/编码变体，发现就拒绝，不能边脱敏边发送写操作。所有返回字符串和key脱敏覆盖大小写百分编码；status/json/headers/getter异常都包在错误边界中，不传播原始cause/stack。GET失败可安全人工重试；POST不自动重试。明确4xx为 GitHubRequestError（status保留、安全文本），POST传输/超时/5xx/不可读响应为 GitHubMutationUncertainError；2xx身份不匹配仍保留现有GitHubRequestError契约，但调用层将已发出的写operation标uncertain并对账，不能认定未创建。

403恢复：把repo/PR操作标为permission_blocked，保留完整本地成果，显示安全status/operationId；用户通过安全凭据来源修复授权或选择已有授权私库，不能把令牌粘进任务/提示词/仓库/日志。修复后先GET核实目标repo/PR及privacy/owner；确认确实不存在且授权满足才由真实用户恢复已受阻写操作，绝不盲目重发创建。结果不明时用相同owner/name或head/base只读对账，匹配唯一目标才链接，多个候选/版本不符等待用户处理。不创建替代公开仓库、不切身份绕过拒绝。

必要验收通过且PR创建核实后 requirement→awaiting_merge，可推进独立下一需求；依赖该PR的需求保持blocked。用户通知后GET核对merged与已验收head版本，才标completed/解除merged依赖。读取反馈汇总给用户，repair决定才派返修，不自动回复或代表用户发评论。

## 9. 基线5失败的事实定位

| 失败测试与首次断言 | 根因及当前未到达分支 | 实施与复验要求 |
| --- | --- | --- |
| ledger.test.js:51，首次69行 `DEPENDENCY_BLOCKED` Missing expected exception | ledger.js startTask:319–345写了依赖表但未读取；未检查activeRequirementId和成员已有attempt，直接改写activeRequirementId。测试在第一断言终止，不能声称后面的REQUIREMENT_BUSY/并行断言已执行；该测试标题提成员占用，但没有独立MEMBER_BUSY断言 | 在账本事务本身加门禁，保留原测试；补“依赖均完成且同成员仍忙”MEMBER_BUSY、同需求不同成员并行、跨需求拒绝、失败回滚、文件别名冲突测试 |
| github.test.js:404，408行请求抛错 | feedbackItem:169用owner格式拒绝review-helper[bot]，尚未到182行强制submitted_at存在的第二问题 | 作者独立校验、pending可缺时间；保留原断言并分别测bot带时间、普通作者无时间，防只修一处 |
| github.test.js:413，421行 captureError 报expected an error | #request:248只检查URL，261行直接JSON.stringify(body)并发送；首个body测试阻断后续description与URL断言 | 序列化body发送前检查；保留posts=0/calls=1原约束，各写入口单独复验。repo先GET认证user所以此序列允许唯一一次GET |
| github.test.js:428，439行 true !== false | withoutSecrets/secretVariants:69–95使用区分大小写替换，未清除小写%2b/%2f | 百分十六进制大小写等价脱敏；不得误把一般正文全部丢弃；原字符串/key/嵌套JSON都测 |
| github.test.js:442，445行 unexpected error type Error | #request:269读取response.status在fetch catch之外，恶意getter抛出原始Error；POST断言尚未执行 | 包裹所有response访问；GET映射安全GitHubRequestError，已POST映射MutationUncertain；保留GET与POST安全错误断言并分别覆盖 |

这些是实现/覆盖缺陷，不能通过删除断言、把安全测试改为成功、用真实凭据跑测试来解决。本轮仅定位与契约，不修生产代码。

## 10. 验证层级与首版覆盖矩阵

真实验证必须记录宿主精确版本、插件包版本/构建digest、项目snapshot、命令/事件/截图或人工观察、实际URL、时间和结论。fake host、注入fetch、静态代码读取均不能冒充真实宿主/远程成功。

| 06范围 | 实施包 | 必须的可观察验收 |
| --- | --- | --- |
| 目标草案/来源/开工复述、项目总表/当前计划、默认与角色模型 | core+host+client | 粗目标登记未确定问题；三项复述可查；未建task计划不显示运行；启用模型前不能派工 |
| 单需求内部并行/依赖/文件与资源唯一负责人 | core | 两独立子任务并行；跨需求、忙成员、未完成依赖、别名文件冲突拒绝且事务不留残余 |
| 只读队长、独立验收、真实证据、Critic | host+core | 真实队长通用写/命令及PTC拒绝；独立context核查固定版本；伪造passed/receipt拒绝；五触发各有测试、普通低风险不触发 |
| 三种交接/代次/返修、安全有限重试/预算 | core+host | sent/received/handled分离；迟到结果拒绝；停止不明不改派；有限重试计预算，必要验证缺失阻止PR |
| 消息合并/容量/紧急停止 | core+host | 原文ID不丢、按key合批/分批、重复幂等、处理确认独立、告警/背压真实可见、停止优先不等于已停止 |
| 本机持久/备份导出/宿主重启人工继续 | core+host+client | 两进程锁测试；重启后只读恢复、普通消息不启动、用户继续+旧活动确认后新runId；停止状态持久；脱敏一致导出可恢复 |
| 当前工作区单仓库/任务分支/私库/PR | github+host | 临时Git已有无关改动受保护；整体diff审计；fake网络覆盖私有/身份/未知写；真实授权403明确保留阻塞 |
| PR后独立队列/用户通知合并/反馈决定 | github+core+client | 不依赖PR下一项可派发、依赖保持阻塞、用户通知再核对head/merged、读取反馈后只通知用户 |
| Marvis轻量工位/真实总表/队长计划/控制/失败建议 | client+host | 真实GUI看所有状态、依赖/证据/交接/PR，UI和对话action同门禁；离线/未知不动画假跑；无自动自改 |
| 安卓离线试点 | 首版插件之后由用户创建项目 | 此次不开发App、不选择Android栈、不产APK；插件证明可接受后续项目专属验收命令与产物 |

真实宿主/GUI步骤：先在隔离fixture项目通过实际Cordis装配（不启动替代服务器），确认唯一插件ID、src/index.js入口与client bundle存在、工具output/schema可注册；再经授权在当前 `http://127.0.0.1:57532` 安装/启用并刷新验证 main 面板。此规划任务不执行安装/启用。客户端HMR仅在同checkout的 `pnpm run dev:web` watcher已核实运行时才可承诺；否则构建正确bundle后在现有GUI刷新。单独Vite页面没有宿主boot，不能作证明。

运行fixture依次验证：预授权启动→队长只读→开发前三项复述→独立任务并行→实际工具收据→独立验收/必要Critic→假GitHub PR或授权真实PR；异常覆盖权限拒绝、SDK不可用、消息积压、工具输出截断/异步job、停止中、预算耗尽、服务卸载和DSH重启后人工继续。对宿主重启会影响当前团队时由集成负责人安排可恢复fixture后进行，不在规划阶段退出宿主。真实GUI用当前受支持浏览器能力或记录人工检查；无法操作就明确unverified，不填通过。

完成标准为单元/集成全部通过、独立审查通过、必要真实宿主与57532 GUI证据齐全。真实GitHub建库/PR若仍403则外部交付blocked、不得声称插件首版全部验收通过；本地实现与模拟适配测试可独立报告真实结果。执行成员模型未启用时只做已授权规划/只读核实，待队长补齐执行成员后再实施。
