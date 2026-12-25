# 会话内命令、右侧面板与动态团队改造契约

状态：**用户已于 2026-12-07 确认并补充交互，进入实施**。最终交互以以下「用户批准补充」为准；下文旧的页内重复填写或命令直接创建候选被其覆盖。设计确认不代表代码或实机验证已完成。

## 用户批准补充：先对话确认，后点击开启团队

用户明确要求：「是在对话里确认好了项目，目标，和模型等等信息，然后点击开启团队」。

- 主会话助手在对话中整理项目名称、目标、初始需求/任务、模型与推理、成员策略和拟授权能力，写入本 Session 的持久草案。此工具只准备草案，不能授权、创建运行成员或启动。
- 裸 `/autodev` 打开当前会话右栏；右栏展示已整理方案的确认摘要、当前会话真实目录、模型/成员策略/权限与缺失项，不要求用户重复填整套表单。无草案时明确提示先在对话中准备。
- 提供受控的会话准备工具，身份只能来自实际 `exec.agent`；禁止把客户端或模型传入的 sessionId/role/userApproved 当授权，成员子会话不得为其他主会话准备/覆盖草案。
- 「开启团队」只可由 owner 真实点击：请求绑定精确 Session、草案 revision 和 digest；服务端重读并锁定同一版草案、核实会话目录，再执行创建/设置/明确授权/启动。旧版点击、重复点击与目录漂移不得产生重复项目/成员或错误授权；失败显示实际阶段，不声称原子回滚已发生的外部活动。
- 草案中拟定的 capability 只是建议；只有按钮确认的该版权限可生效。模型工具不能用“已在对话确认”绕过用户点击。GitHub 外部写默认未授权，未配置凭据不触远端。
- 一会话一支团队；运行中目标/模型/权限调整须走版本化受控流程，不由新的准备工具静默覆盖已运行方案。成员按任务动态组织，原工程师/原验收者续接返修；保留独立验收、停止/回收与冷恢复人工继续。
- 若详细 API 与下文旧例冲突，由实施前冻结的 2026-12-07 计划统一命名和信封，客户端与 Host 只使用同一契约。不得以仅提供新表单代替「对话准备→右栏摘要→点击开启」。

## 实施冻结（2026-12-07，优先于下文旧例）

最终交互与接口以 [2026-12-07 实施计划](../plans/2026-12-07-session-team-conversation.md) 为唯一实施来源；本节只记录冻结边界与废弃候选。

- **主流程**：普通主会话模型用 `autodev_session`（`get`/`prepare`）把对话确认的 project/goal/初始任务/模型/团队策略/拟授权能力写成该 Session 的持久草案；裸 `/autodev` 只打开当前会话右栏；owner 在右栏审阅摘要后点击“开启团队”，提交 `sessionId + expectedDraftRevision + draftDigest + requestId + capabilities`，服务端锁同版草案、重取 `workingDirectory.ensure`、再创建/授权/启动。
- **身份边界**：prepare/get 的 session 只能由实际 `exec.agent` 推导（root Session，`origin !== 'subagent'`）；模型或客户端传入 `sessionId/role/userApproved/actor` 一律拒绝；普通主会话模型工具不能授权、创建项目或启动。owner 读取/启动只走 Connection owner principal。
- **版本规则**：既有 action 与 session 接口均 `contractVersion=1`；草案 `digestVersion=1`，`draftDigest=sha256(stableStringify({contractVersion:1,digestVersion:1,sessionId,workspace,draft}))`；账本 `schema_version=3`；未知字段拒绝（`UNSUPPORTED_FIELD`）。
- **动态成员**：默认 `settings.team.mode='adaptive'`、`autoScale=true`、`continuousMembers=true`；工程师/验收者/队长为持续成员（同一需求返修续接），Critic 按需；队长通过 `autodev_team` 的 `policy.get/scale/retire` 受控增减；忙成员先 handoff→stop→quiescent→retired，退休不删除历史。容量、预算、文件/资源锁与同目录租约是上限，不固定人数。
- **明确废弃**（不得再作为实现或默认）：
  1. 右栏内从零重复填写整套项目/工作区表单，作为首次使用主路径；
  2. 裸命令（或任何命令参数）直接创建项目/授权/启动；
  3. `2/1/autoScale=false` 的早期默认值与“固定四人/固定人数”模板；
  4. 所有角色每次 attempt 丢弃上下文的做法——同需求原工程师/原验收者必须可续接；
  5. `project.create`/`WORKSPACE_MISMATCH` 作为会话团队主入口（仅保留旧全局页/旧数据兼容）；
  6. `attachSessionTeam` 等未冻结的 t36 临时方法名，统一改为本冻结的 `recordSessionDraft`/`startSessionTeam`/`getSessionView`。
- 尚未实现/未验证：真实 slash/右栏渲染、会话切换、跨会话隔离、动态成员、冷恢复、真实模型/GitHub。本文件与计划不构成代码或实机验收。

日期：2026-12-06；依据：当前安装的 DSH **0.2.2-rc.5** 的真实包源码与 README，以及现有插件 `dsh-autonomous-dev-team@0.1.0` 的已实现能力。
隐私：本文使用 `<repo>`、`<workspace>`、`<DSH_INSTALL>`、`<sessionId>` 等占位符，不记录个人目录、本机绝对路径、真实令牌或 App 截图路径。

---

## 实施范围（2026-12-07 已批准，优先于下文备选）

1. 首次实现裸 `/autodev`：只打开当前会话右栏，不在命令中自动创建项目、授予权限或派工。注册名为 `autodev`（不含斜杠）。用户点击“开启团队”后显式设置项目、目标、初始任务与模型/权限；目标不可为空。下文 §3.2 的带参数语法仅为后续候选，本轮不实现。
2. 默认按任务需要自动编组；宿主容量和项目预算是上限，不是固定队伍人数。下文 `2/1/false` 仅为已废弃的早期建议，不作为已确认默认值。队长可在授权范围内增减、退休或改派，用户可查看并调整策略。
3. 保留此前确认的持续成员语义：同一需求的原工程师与原验收者可续接返修；初次验收与实现隔离。下文每 attempt 新 activation 不等于所有角色每次必须丢弃持久会话；实现时不得牺牲普通返修续接与独立性历史检查。
4. 一会话一支团队，目录只由该会话的真实 workingDirectory 取得；不依赖插件启动目录。相同目录跨会话若不能提供跨团队资源锁，则明确拒绝或要求用户显式交接，不能静默并行写。
5. 全局入口仅保留只读项目/历史浏览；旧数据先备份、保持未绑定，不自动关联、授权、启动或恢复。后端业务、证据、停止及 PR 安全机制继续复用。
6. 用户已于 2026-12-07 批准按「对话准备→右栏摘要→点击开启」实施；实际 slash 执行、右栏渲染、多会话隔离和动态成员仍未实现或验收，实施由 2026-12-07 计划驱动，并以当前安装版实际接口验证。

## 0. 一句话方案

把当前“全局项目工作台 → 创建项目 → 启动团队”的主流程，改为 **跟随会话**：

```
用户在某个 DSH 会话输入 /autodev
  → 该会话右侧打开“自主开发团队”页（per-Session sidebar tab）
  → 用户在页内确认当前会话工作区、项目名/目标、模型与权限
  → 点击“开启团队”才创建项目/授权/启动
  → 运行时队长按任务需要增减工程师与独立验收成员，人数不固定
```

全局页面保留为只读总览/历史与旧数据入口，不再是开工必经路径。本文不把当前这个仓库自己的四人开发团队写法写成产品固定队伍。

---

## 1. 用户确认的最新产品基线

1. **命令入口**：`/autodev`（拟名，已核对安装态 `/agent-teams` 已存在，不能复用）。命令必须在**当前会话**上下文执行，命令本身与结果不进入模型消息。
2. **右侧面板**：命令成功后在**该会话**右侧打开“自主开发团队”页；不打开新的全局页，不替换宿主主面板。
3. **团队设置**：页内设置项目名、目标、当前会话工作区（只读展示，服务端推导）、每角色模型/推理强度、授权能力；用户显式确认后“开启团队”。
4. **动态成员**：成员数量不固定；队长依据任务依赖、文件/资源锁、角色模型可用性、预算和宿主 `maxActiveSubagents` 增减工程师与独立 reviewer；Critic 按需。最少必要成员：初始仅队长；首个可派任务才需要工程师；进入独立验收才需要 reviewer；触发 Critic 条件才需要 critic。
5. **独立验收不可自审**：reviewer/critic 不得与实现参与者同 member 或同历史 session；动态创建不得绕过该规则。
6. **全局页面定位**：不再是开工必经入口；保留为只读项目总览/历史/旧数据入口（可后续单独决定是否移除）。
7. **不做 Android App**：本改造只涉及 DSH 插件与 Web Client。
8. **保留现有安全与交付边界**：真实证据、独立验收、PR 终点、停止/暂停、重启后人工继续、单写者账本、凭据不进入提示词/仓库/日志，均不因本次改造放松。

---

## 2. 已核实的真实 SDK 公共接口（源码/文档证据）

以下均来自 `<DSH_INSTALL>/node_modules/@deepseek-ai/...` 当前安装版（0.2.2-rc.5），不是根据旧版本或第三方博客推断。路径省略安装根前缀。

### 2.1 Host slash 命令：`ctx.commands`

| 事实 | 证据 |
| --- | --- |
| 插件用 `ctx.commands.register(definition)` 注册；返回精确 disposer；重复同名抛错 | `dsh-commands/src/index.ts` `register()`；README "Registering a command" |
| 定义字段：`name`（小写 `[a-z][a-z0-9_-]*`）、`description`、可选 `input:{hint,attachments?}`、可选 `definitionId`、可选 `recordInput`、`handler` | `dsh-commands/src/index.ts` `CommandDefinition` / `normalizeDefinition` |
| handler 收到 `CommandInvocation {commandId, agent, rawInput, attachments, signal}`；`agent` 是**精确接收该命令的 Agent** | `dsh-commands/src/index.ts` `CommandInvocation`；`execute(agent,line,...)` 文档 |
| 结果只能是 `{kind:'success',text?,sourceEventSeq?}` 或 `{kind:'error',text}`；handler 可 async | `dsh-commands/src/types.ts` `CommandResult` |
| 命令生命周期的来源只有 `user`：`CommandSourceMap = { user: {kind:'user'} }` | `dsh-commands/src/types.ts` |
| 执行不创建模型消息：`command/run`/`command/done` 是 log-only 会话事件；command 文本与结果不进模型历史 | `dsh-commands/README.md` Summary、Lifecycle events；`dsh-commands/src/types.ts` 的 `SessionEventMap` |
| 本插件宿主侧以 `ctx.inject(['commands'], commandCtx => commandCtx.commands.register(...))` 注册，缺命令服务时不影响 Host 插件装载 | 安装版 `dsh-plan-mode/src/index.ts`（`ctx.inject(["commands"], ...)`）与 `dsh-command-goal` 的实际注册 |

结论：`/autodev` 应由 **Host 插件**注册，handler 内拿到真实 `agent`，这是“exact Agent/Session”的唯一可信来源；模型无法调用该 registry。

### 2.2 客户端 slash 执行与 `command/executed`（打开右栏的真实链）

| 事实 | 证据 |
| --- | --- |
| 客户端命令目录/执行由 `dsh-client-ui-commands` 提供；Host 命令在 `/` 菜单出现，执行后得到 `CommandResult` | `dsh-client-ui-commands/README.md` Summary、Kinds |
| 浏览器在**完成一次本机 Host 命令执行后**发出 `command/executed(sessionId, name, result)` | `dsh-client-ui-commands/src/client/service.ts` 的 `declare module '@deepseek-ai/cordis' { interface Events { 'command/executed'(sessionId: SessionId, name: string, result: CommandResult): void } }`；`dsh-client-ui-commands/lib/client.js` `notifyExecuted()` 通过 `ctx.events.dispatch('emit', ['command/executed', sessionId, name, result])` 分发 |
| 该事件是**本浏览器**的提交确认；其他客户端只看到持久 `command/done` 节点 | 同上事件 JSDoc；README "After a matched Host execution, this browser emits command/executed; other clients observe only the durable command events" |
| 业务包注册客户端命令/装饰：`ctx.commandUi.register(CommandContribution)`、`ctx.commandUi.decorate(CommandDecoration)`；`ActionSpec.run(session: ClientSessionContext)`；`ClientSessionContext = {sessionId}` | `dsh-client-ui-commands/src/client/contract.ts`；`dsh-client-ui-input-trigger/src/types.ts` |
| 客户端插件之间**不得 require 其他 Client 包**；`dsh.client.inject` 只用于激活顺序，条目保持允许 | `<DSH_INSTALL>/.../dsh-agent-preset/skills/dsh-doc/references/practices.md`（“Do not require @deepseek-ai/dsh-client-ui-primitives ... dsh.client.inject entries only order activation”） |

结论：真实公开链为 **Host 命令执行 → 本浏览器 `command/executed` 事件 → 插件 Client 端监听并发起 `ctx.sidebarRight.openTab`**。这是已声明类型的 Cordis 事件，不是猜的泛型事件；也不是 require 其他 Client 包。若后续实现发现该事件在目标 profile 不投递，备选链见 §11.4，但本设计以该链为主。

### 2.3 右侧面板：`ctx.sidebarRight` / `ctx.sidebarRightTabs`

| 事实 | 证据 |
| --- | --- |
| 每个 Session 一个独立右侧 surface；布局按 `dsh.sidebar-right.v1.<sessionId>` 存在 localStorage；切换 Session 各自独立 | `dsh-client-ui-sidebar-right/README.md` State |
| 打开页面：`ctx.sidebarRight.openTab(kind, options?)`；`SidebarRightOpenTabOptions = SidebarRightPlacement & {params?}`；placement 为 `{paneId?,preferNewPane?,replaceTab?,revealIfOpened?}` | `dsh-client-ui-sidebar-right/src/client/service.ts` 的 `ISidebarRight.openTab` / `SidebarRightOpenTabOptions` / `SidebarRightPlacement` |
| `openTab` 只作用于**屏幕上的 Session**（`mounted`）；没有屏幕 Session 或 store 未 mint 时抛错 | `service.ts` JSDoc 与 `require()` 实现（`throw new Error('sidebarRight: no session surface is mounted')`）；README 同述 |
| tab 类型两段注册：① `ctx.sidebarRightTabs.register({id,kind,title,guide?,keepMounted?,multiple?,patterns?,priority?,canOpen?})` 返回 disposer；`id` 全局唯一，body/title 的 slot key 用它 ② `ctx.slots.register({name:'sidebar.right.pane.tab', key: definition.id}, Body)` | README Extension seats；`src/client/tab-registry.ts` `SidebarRightTabDefinition` |
| body 通过框架注入的 `useTabInfo()` 读取 `{sidebar,panel,tab}`；`tab.navigation.params` 是 openTab 的 params，`tab.actions` 只作用于自己的 Session | README Extension seats / Tab domain；`dsh-client-ui-plan/lib/client.js` 的 `PlanPreview({useTabInfo,...})` 实际写法 |
| `ctx.sidebarRight.mounted` 是屏幕 Session 的 observable；`openTab`/`openResource`/`close` 等均以它为作用域 | `service.ts` `readonly mounted: ObservableSnapshot<SessionId \| undefined>` |

结论：Client 插件用**自身 ctx** 注册 tab 类型与 body，在 `command/executed` 回调里先断言 `mounted.getSnapshot() === sessionId`，再 `openTab('autodev-team', {params:{sessionId}})`。面板是本 Session 的右栏，不会跨 Session 偷开。

### 2.4 会话工作区：`ctx.workingDirectory`

| 事实 | 证据 |
| --- | --- |
| 服务名 `workingDirectory`；`get(session)` 同步读已提交目录（projection），无文件 I/O | `dsh-working-directory/src/index.ts` `WorkingDirectoryService.get(session)` |
| `ensure(agent, signal)` 异步校验当前目录/恢复原始工程，返回存在的绝对目录；失败抛 `WORKING_DIRECTORY_*` | 同上 `ensure()`；README "Working Directory" |
| `set(agent, path, signal)` 是用户改变目录的真实写入路径，不是本设计要用的入口 | 同上 `set()` |
| `defaultDirectory` 只是无原始目录 Session 的部署回退；`get` 在无记录时回退它 | 同上 Config / `get()` |
| 该服务每 Session 独立；子进程保留各自目录；目录变更写 `working-directory/change` 事件并进入用户上下文 | README Summary/Understand |

结论：会话团队的 workspace **只能**取自 `ensure(invocation.agent, signal)`（命令路径）或 `ensure(agents.get(sessionId), signal)`（面板按钮路径）。**不得**使用 `process.cwd()`、`defaultDirectory`、插件启动时静态 `workspaceRoot`，也不要求用户在全局页猜路径。

### 2.5 精确 Agent 与动态成员：`ctx.agents` / `ctx.subagents`

| 事实 | 证据 |
| --- | --- |
| `ctx.agents.get(id)` / `list()`；Agent id 与 Session id 同一命名空间；`Agent.session.header.id` 是精确 SessionId | `dsh-agent/src/index.ts` `AgentRegistry.get/list`；`dsh-session/src/types.ts` `SessionHeader.id` |
| 子代理会话的可靠分类是 `SessionHeader.origin === 'subagent'`；`parentSession` 存在本身不足以判定子代理（普通 fork 也可能保留来源 id） | `dsh-session/src/types.ts` `SessionHeader.origin`/`parentSession` JSDoc |
| `startActivation({provider,label,name?,prompt,parent,signal,delivery,agentOptions,childId?})` 返回 `{childId,name,messageId?,result,dispose}` | `dsh-subagent/README.md` Local and external children；`src/types.ts` Activation 契约 |
| 可选 `cwd`：相对路径解析自 parent 当前目录，省略则捕获 parent 当前目录；子成员目录随自身历史保留 | `dsh-subagent/README.md` Use this package 第 1 段 |
| `dispose()` 取消精确 activation 并等待其资源清理；`drainDescendants([root])` 在销毁根前停止所有成员并等待启动 | README Failure and recovery |
| `listDescendants()` 递归发现成员；`sendMessage()` 在树内通信；`rootOf(agent)` 解析精确 live 根 | README Messaging/Advertising；`src/index.ts` |
| `maxActiveSubagents` 默认 8；是宿主配置，容量满拒绝 `ACTIVATION_LIMIT_REACHED`，不排队 | README Activation capacity |
| `agentOptions` 支持子成员模型/推理覆盖；fork 拒绝独立 `agentPreset`，spawn 可独立 | README Child presets |

结论：动态成员由现有 `startMember → subagents.startActivation` 创建；**parent 必须显式是本 Session 的 owner Agent**（不是“唯一 root”猜测），child `cwd` 必须是该项目/Session workspace；运行结束用精确 `dispose()`，退休前用 `awaitQuiescence`/drain 证明静止。

### 2.6 Client 扩展点与打包

| 事实 | 证据 |
| --- | --- |
| 当前插件已有 `./client` bundle 与 `dsh.client`（platform/immediately/inject）；bundle 通过 `window.__ModuleLoader__.load({id, factory})` 注册，`factory(require)` 从宿主模块表取 React | `<repo>/src/client/bundle.js` 末尾；`<repo>/package.json` `dsh.client` |
| 新增右栏/命令依赖只需在 `dsh.client.inject` 增加包名做**激活顺序**：`@deepseek-ai/dsh-client-ui-commands`、`@deepseek-ai/dsh-client-ui-sidebar-right`；运行时通过 `ctx.commandUi`、`ctx.sidebarRight`、`ctx.sidebarRightTabs` 获取服务。当前 `dsh-web-app/cordis.patch.yml` 已挂载 `ui-commands` 与 `ui-sidebar-right`，因此正常 web profile 具备这两项 | `dsh-agent-preset/skills/dsh-doc/references/practices.md`；`dsh-client-ui-sidebar-right` README `ctx.sidebarRightTabs`；`dsh-web-app/cordis.patch.yml` 的 `ui-input-trigger`/`ui-commands`/`ui-sidebar-right` 行 |

---

## 3. `/autodev` 的端到端真实链

### 3.1 Host 注册（插件 `apply`）

```js
// 语义示意，不是已实现代码
ctx.inject(['commands'], (commandCtx) => {
  commandCtx.commands.register({
    definitionId: 'dsh-autonomous-dev-team/autodev',
    name: 'autodev',
    description: '打开或初始化当前会话的自主开发团队',
    input: { hint: '[init <名称>] [目标文本]' },
    handler: async ({ agent, rawInput, signal }) => {
      // 1) 精确身份：agent.session.header.id
      // 2) 工作区：await ctx.workingDirectory.ensure(agent, signal)
      // 3) 已有绑定 → 返回成功（幂等，不覆盖目标）
      // 4) 有 rawInput → control.attachSessionTeam({ actor:{kind:'user',source:'host_command'},
      //      sessionId, agent, workspace: directory, name?, goal: rawInput })
      // 5) 无 rawInput → 仅校验工作区并返回成功，由 Client 事件打开右栏
      return { kind: 'success', text: '自主开发团队面板已就绪' }
    },
  })
})
```

要求：

- 注册放在 `ctx.inject(['commands'], ...)` 内，命令服务缺失时不阻断插件其它能力；面板显示命令不可用原因。
- `handler` 只做“打开/初始化”，不自动授权、不自动启动、不自动派工、不创建成员。创建项目后状态为 `ready`，授权为空。
- `recordInput` 保持默认 true：会话日志留下 `command/run` 的 `args`，不进入模型消息。
- 命令名 `autodev` 与已安装 `/agent-teams`、`/plan`、`/goal`、`/compact` 等不冲突；同名冲突由 registry 抛错，启动期失败必须显式诊断，不得静默换名。

### 3.2 命令语法（已废弃：实现只用裸 `/autodev`）

| 输入 | 行为 |
| --- | --- |
| `/autodev` | 校验会话工作区；若已有绑定返回成功；否则返回成功但仅“面板已就绪”，不建项目 |
| `/autodev <目标文本>` | 若未绑定：创建 `ready` 项目，`workspace = ensure(agent)`，`goal = rawInput.trim()`，项目名默认取目标首行/前 40 字；若已绑定：返回 `SESSION_ALREADY_BOUND`，不覆盖原目标 |
| `/autodev init <名称>` | 未绑定时创建项目，名称显式，目标留空待面板填写；已绑定同上 |
| `/autodev status`（可选） | 只读返回当前绑定项目 id/状态；不写 |

CommandResult 只返回简短安全文本；详细状态由右栏快照提供。失败用 `{kind:'error',text}`，错误文本不得含凭据/系统路径以外的敏感信息。

### 3.3 命令结果到 Client 开 tab

Client bundle 新增（在 `apply` 内、`ctx.effect` 管理生命周期）：

```js
const dispose = ctx.on('command/executed', (sessionId, name, result) => {
  if (name !== 'autodev' || result.kind !== 'success') return
  // openTab 只作用于屏幕 Session；快速切换会话时宁可不弹，也不串会话
  if (ctx.sidebarRight.mounted.getSnapshot() !== sessionId) return
  ctx.sidebarRight.openTab(TEAM_TAB_KIND, { params: { sessionId } })
})
```

- `command/executed` 是本浏览器完成 Host 执行后的本地确认；签名已在 §2.2 与源码声明。
- Client 模块的 `inject` 增加 `commandUi`、`sidebarRight`、`sidebarRightTabs`（服务级），`dsh.client.inject` 增加对应包名只做激活顺序；不得 require 这些 Client 包。
- 必须检查 `mounted`：`openTab` 在无屏幕 Session 时会抛错；切换竞态下忽略而不是补开别的会话。
- 打开失败（tab 类型未注册、无 Session）记录 Client 诊断，不伪造“已打开”。
- 不在事件里创建项目/授权/启动；这些仍走右侧面板的显式用户动作。

### 3.4 Tab 类型与 body

```js
const TEAM_TAB_ID = 'dsh-autonomous-dev-team/team'
const TEAM_TAB_KIND = 'autodev-team'
ctx.effect(() => ctx.sidebarRightTabs.register({
  id: TEAM_TAB_ID,
  kind: TEAM_TAB_KIND,
  title: () => '自主开发团队',
  keepMounted: true,
  guide: [{ id: 'team', label: '自主开发团队', description: '当前会话的项目、任务与成员' }],
}), 'autodev: sidebar tab type')
ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
  name: 'sidebar.right.pane.tab',
  key: TEAM_TAB_ID,
}, TeamPanel))
```

`TeamPanel` 通过框架注入的 `useTabInfo()` 读 `tab.navigation.params.sessionId`（以及 `tab.visible`/`tab.signal`），以该 sessionId 拉取会话快照；不可用 `process` 或全局 current project。面板关闭/切换 Session 由 sidebarRight 的 per-Session 布局管理，不需要自建 Session 路由。

### 3.5 面板数据与动作（新增最小 HTTP 面）

在现有 `/api/autodev/*` 同一 Connection 认证边界内新增：

| 端点 | 行为 |
| --- | --- |
| `GET /api/autodev/session?sessionId=<id>` | owner-only；返回 `SessionTeamView {contractVersion, session:{id,workspace,workspaceSource:'session_working_directory',live}, team:ProjectView?}`；只返回该 Session 的绑定，不返回其他会话/项目 |
| `POST /api/autodev/session-action` | owner-only；payload `{contractVersion, sessionId, requestId, type:'session.team.create'|'session.team.settings', payload}`；服务端解析 live 根 Agent 与 `ensure` 工作区后调用 control，绝不接受客户端 workspace |

- 创建：`session.team.create {name,goal}` → control 内部 host-only 方法（非模型 action），创建 `ready` 项目并写 session 绑定。
- 授权/模型/启动/暂停/停止/任务/证据等继续复用现有 `/api/autodev/action` 的 action 信封；面板拿到 `projectId` 后与现有控制层完全一致。
- 服务端校验：`sessionId` 对应的 `agents.get` 必须存在；`agent.session.header.origin !== 'subagent'`（owner 根会话；`parentSession` 存在本身不能证明子代理，必须看 `origin`，见 `dsh-session/src/types.ts` 的 `SessionHeader.origin`），否则 `SESSION_NOT_ROOT`；`ensure` 失败映射 `SESSION_WORKSPACE_UNAVAILABLE`；已有绑定返回 `SESSION_ALREADY_BOUND`（幂等只读成功，不重建）。
- 现有全局 `project.create` 保留但不再由会话主流程使用；它仍受 t23 的 workspaceRoot 约束，且不作为面板的创建路径。

### 3.6 失败矩阵（命令与面板）

| 场景 | 行为 |
| --- | --- |
| `commands` 服务未装载 | 插件 Host 其它功能可用；`/autodev` 不出现在目录；面板显示“命令不可用”诊断 |
| `workingDirectory.ensure` 失败/目录消失 | 命令返回 error 文本，**不创建项目**；面板显示可操作错误与恢复建议（不可回退 `process.cwd`） |
| 会话不是 owner 根（子成员会话） | `SESSION_NOT_ROOT`；不开放团队入口 |
| 会话已绑定 | `/autodev` 幂等成功；`/autodev <新目标>` 返回 `SESSION_ALREADY_BOUND`；不覆盖旧目标 |
| Client 未收到 `command/executed` | 不打开 tab，记录 Client 诊断；面板仍可从右栏 guide/菜单手动打开（tab 类型已注册） |
| tab 打开时无屏幕 Session/切换竞态 | 忽略本次打开（不补开其他 Session），不抛到用户命令结果 |
| 宿主缺少 `agents`/`subagents`/`workingDirectory` | 面板只读并显示 `HOST_UNSUPPORTED`；不伪造团队/成员 |

---

## 4. Session → team/project 持久绑定与工作区

### 4.1 身份与绑定

- 团队 owner session = 用户输入 `/autodev` 的那个 **root Agent 的 Session**（`agent.session.header.id`）。captain、engineer、reviewer、critic 都是该 root 的子成员，不是新的 owner。
- 绑定关系持久化：`projects.session_id TEXT NULL UNIQUE`（一个 root 会话最多绑一个项目；一个项目只属于一个 root 会话）。旧项目 `session_id = NULL`。
- 面板/命令用 sessionId 解析绑定；禁止由项目 id 反查并跨会话展示未绑定项目。
- sessionId 不是授权票据：HTTP 每次仍要求 owner principal；成员工具仍要求持久 member/attempt/lease（现有 `assertExecutionLease`）。

### 4.2 工作区来源（唯一）

| 路径 | 来源 |
| --- | --- |
| `/autodev` 命令 | `await ctx.workingDirectory.ensure(invocation.agent, invocation.signal)`；直接用其返回值作为 `project.workspace` |
| 面板“开启团队” | 服务端 `agents.get(sessionId)` 得到精确 live Agent，再 `ensure(agent, signal)`；客户端不提交 workspace |
| 冷恢复/面板打开 | `workingDirectory.get(session)` 只用于展示；**创建/启动前必须 `ensure`**，失败不落库 |

明确禁止：`process.cwd()`、`defaultDirectory`、插件启动时静态 workspaceRoot、用户手填路径、相对路径回退。旧 `project.create` 的 workspaceRoot 比较保留给旧入口/单测，不用于会话团队创建。

### 4.3 跨会话/跨项目隔离

- 右侧面板按 Session 独立（sidebarRight 的 per-session layout 与 per-session tab），A 会话的面板只显示 A 绑定项目；切到 B 是 B 的 surface，不存在共享“当前项目”全局变量。
- `GET /session` 只读取请求里的 sessionId 绑定，不列举其他会话；未绑定返回 `{team:null, session:{workspace,...}}`。
- `session.team.create` 只创建/绑定本 session；已绑定拒绝，不迁移其他项目。
- 成员工具的身份来自宿主 `exec.agent` 与账本 binding；模型不能在参数里指定 sessionId/role 切换项目。
- 旧全局页面可列出所有项目（owner 查看自己的数据），但创建入口降级；不因此让会话面板看到别人的项目。

### 4.4 冷恢复与切换

- DSH 重启后：`projects.session_id` 保留；项目进入 `resume_required`；旧 attempts `recovery_pending`；命令 `/autodev` 仅打开面板，不自动 resume、不自动派工。
- 面板显示“等待用户继续”；用户显式 `project.resume` 后重建 runId，旧代次仍被 `assertExecutionLease` fence。
- 切换会话：右栏 tab 按 Session 保留；切回时重新拉取该 Session 快照；内存 controller 以 sessionId 为 key，切换时清理/暂停轮询，避免串数据。

---

## 5. 动态成员生命周期与受控工具

### 5.1 角色与最少必要

| 角色 | 数量策略 |
| --- | --- |
| captain | 固定 1，项目启动时物化；只读协调，不写文件/命令 |
| engineer | 池；0..`team.maxEngineers`；按可并行任务/文件锁/预算/容量创建；空池时首个任务才创建 |
| reviewer | 每需求最多 1 个活跃；进入独立验收才创建；全新上下文 |
| critic | 按需 1 个；仅在 Critic 触发条件或用户/队长请求时创建 |

“不固定人数”：不把四人（队长+前端+后端+验收）写成默认。默认策略为 `mode='adaptive'`、`maxEngineers=4`、`maxReviewers=1`、`maxCritics=1`、`autoScale=true`、`continuousMembers=true`（早期 `2/1/false` 已废弃）；初始成员仍按任务最少必要创建，队长在策略内增减，不偷偷超配。

### 5.2 队长扩容工具（新 `autodev_team`，模型可见但受控）

新增工具 `autodev_team`，只允许 `captain`：

| action | payload | 语义 |
| --- | --- | --- |
| `team.scale` | `{role:'engineer'|'reviewer'|'critic', count, reason}` | 在 `team` 策略、预算、宿主容量、模型路由可用内增减“角色槽位”；reviewer/critic 受独立性规则约束 |
| `team.retire` | `{memberId, reason}` | 退休空闲成员；忙碌成员返回 `MEMBER_BUSY` 并要求先交接/停止 |
| `team.policy.get` | `{}` | 只读策略与当前占用 |

- 不是任意子代理创建：payload 无 provider/prompt/model/sessionId 字段；服务端从项目设置取模型路由与 provider，成员只按角色槽位创建/退休。
- engineer/reviewer/critic 调用该工具一律 `FORBIDDEN`；用户不能通过模型工具扩权。
- 扩容/退休写审计（member、role、reason、actor、时间），可从快照与账本重查。

### 5.3 创建序列（持续成员，不是每 attempt 丢弃上下文）

采用“角色槽位 + 持续 activation”模型（早期“每 attempt 新 activation”已废弃）：

1. captain 调 `team.scale`（或策略允许时调度器请求）→ control 在事务中创建 member 行：`role=engineer|reviewer|critic`、`modelRoute`、`activity='starting'`、`sessionId=null`；数量受策略/预算/容量限制。
2. `host.startMemberAgent` 以 `parentSessionId = project.sessionId`、`cwd = project.workspace`、`agentOptions = member.modelRoute` 启动**一次持续 activation**；宿主返回 sessionId 后绑定到 member，activity=`idle`；失败回收 reservation，不留“运行中”假象。
3. 任务可派时，调度器把 pending task 分给 idle member，`ledger.startTaskForMember` 以该 member 的持久 session 创建 attempt，再 `host.deliver` 投递任务；**不新开 activation**。
4. 同一需求返修复用原 engineer/reviewer 的持久 session（`sendMessage`/deliver）；初次验收的 reviewer session 与实现历史隔离；critic 按需持续到该需求结束。attempt 结束只结束本次任务，不销毁成员会话。
5. `maxActiveSubagents` 统计所有活跃/持续 activation（含 idle resident）；容量满时扩容返回 `ACTIVATION_LIMIT_REACHED`，不排队假装。退休才 `dispose()`，历史 attempts/证据/参与者保留。

### 5.4 退休（busy 成员先停止/交接，确认 quiescent）

`team.retire` / 用户改派导致槽位退休：

1. 空闲槽位：直接标记 `retired_at`、`activity='retired'`；不删除历史，不影响账本 attempt。
2. 忙碌槽位：先投递 handoff 包（现有 `handoff`/消息机制），再 `stopMember`（精确 `activation.dispose()` 或 interrupt），attempt 进入 stopping/recovery_pending；必须 `awaitQuiescence` 取得宿主 receipt 并确认旧活动结束后才把槽位标 retired。
3. 退休槽位不再接新任务；旧 attempt 的消息/结果/证据保留；在新代次建立前旧 session 永远被 lease fence，不能在旧成员上写。
4. 不允许静默删除 member 行、覆盖 session、reset 工作区或 `drainDescendants` 后伪造“已停止”。

### 5.5 独立 reviewer/critic

- 现有 `acceptance.assertIndependent` 已按 member/session 历史检查实现参与者；动态创建必须保证：
  - reviewer/critic 的 memberId 不得等于任何实现/返修 attempt 的 member；
  - 其 activation session 不得出现在该需求实现/返修历史；
  - reviewer 不能是 critic；critic 不能是实现者。
- 独立上下文：reviewer/critic 使用 spawn 型独立 child（`inheritsParentContext=false`）；若宿主只提供 fork/共享上下文，拒绝创建并 `HOST_UNSUPPORTED`，不得用继承聊天冒充独立。
- 成员槽位角色不可变（账本已禁止 role 变更）；engineer 槽位不能改派成 reviewer。

### 5.6 模型/推理覆盖

- 项目设置 `roleModels.{captain,engineer,reviewer,critic}` 与 `defaultModel`；槽位创建时解析，`startMember` 的 `agentOptions` 精确传给子成员。
- 缺路由 → `MODEL_UNAVAILABLE`，不静默切到别的模型；用户可在面板“团队设置”修正后重试。
- captain 不能修改自己的授权/角色；模型覆盖只影响子成员路由，不改变权限。

### 5.7 容量/预算/工具白名单

- 扩容前检查：`team.maxEngineers`、`maxActiveSubagents`（宿主配置，默认 8）、项目 `budget.maxAttemptsPerRequirement`/`maxWallTimeMs`、模型路由可用性、文件/资源锁可并行性。
- 新工具只给 captain；角色白名单扩展点必须按精确 definition/producer 校验（沿用 U4-F02），不得按名字子串放行。
- 任何“自动扩容”仍由 captain 策略预授权，不绕过用户授权/预算/停止。

---

## 6. 右侧面板的用户流程（首次使用与设置）

### 6.1 首次打开（未绑定）

顶栏：`自主开发团队 · <session 标题>`。内容：

1. **当前会话**：显示 session id 短摘要、`workspace`（来自 `ensure`，只读）、`workspaceSource='session_working_directory'`；明确“团队将在此目录工作”，不提供手填路径。
2. **项目**：名称（默认由目标/会话标题生成）、目标 textarea；`session.team.create` 成功后进入下一步。
3. **模型与权限**：`defaultModel` 与四角色 `roleModels`；能力多选（dispatch/workspace_write/verification/github_repository/github_push/github_pr/github_feedback_read），默认不勾 GitHub；每个勾选都有说明与风险。
4. **开启团队**：用户显式点击；依次调用 `project.authorize`（带 `sourceRef`，`{kind:'user_command', id:requestId}`；Host 注入优先）→ `project.settings` → `project.start`。每步失败就地显示错误码与修复建议；不自动补授权、不自动启动。
5. 成功后显示：项目状态、队长 session、团队策略、当前成员槽位与任务总表；成员按真实状态显示，不预填。

### 6.2 已绑定（运行/暂停/停止/恢复）

- 顶部显示项目/运行状态/连接/能力/刷新；不再出现全局 workspace 输入。
- 工位：captain + 动态 engineer/reviewer/critic 槽位；显示真实 activity、currentAttempt、模型、最近任务；空槽位显示“未启用”，不画假成员。
- 总表/计划/证据/审查/PR/控制沿用现有实现，只改数据来源（session 绑定）和入口。
- 团队设置：maxEngineers、autoScale、roleModels、critic 开关；改动需用户显式保存。
- 停止/暂停/恢复/导出/改派/PR 反馈/停止确认等现有行为保留；停止后等待用户 resume。

### 6.3 全局页降级

- 主面板保留“项目总览/历史/旧项目”，默认只读；旧项目未绑定时显示“未绑定会话”，提供显式“绑定到当前会话”（user 动作；workspace 必须等于当前会话 ensure 结果，否则拒绝，不做迁移/复制）。
- 新建/启动入口从全局页移除或标注“旧入口（不推荐）”；正常路径只在会话右栏。

---

## 7. 数据模型与迁移（schema v3）

### 7.1 新增/变更

- `projects`：新增 `session_id TEXT NULL`（唯一索引，仅非 NULL 唯一）、`workspace_source TEXT NOT NULL DEFAULT 'configured'`（取 `session_working_directory` 或 `configured`）。
- `members`：新增 `retired_at INTEGER NULL`、`retire_state TEXT NULL`（`none|pending|retired`）；现有 `activity` 增加 `retired`（投影层）；`session_id` 仍为“最近一次 activation 的 Session”，不用于常驻。
- 设置：`settings.team = {mode:'adaptive', maxEngineers, maxReviewers, maxCritics, autoScale, continuousMembers}`（默认 4/1/1/true/true；早期 2/1/false 已废弃）。
- 操作审计：现有 operations 增加 `session_attach`/`team_scale`/`team_retire` 类型或复用 `operation.payload.kind`；不新增外部 API。
- 不新增“全局 current project”；所有会话读取按 `session_id` 过滤。

### 7.2 迁移步骤（幂等、备份、无自动授权/派工）

1. 打开账本时检测 `schema_version`；v2→v3：
   - 先 `VACUUM INTO` 备份（沿用现有迁移模式），再 `BEGIN IMMEDIATE`；
   - `ALTER TABLE projects ADD COLUMN ...`（幂等检查 `PRAGMA table_info`）；
   - 建 `UNIQUE INDEX ... ON projects(session_id) WHERE session_id IS NOT NULL`；
   - `ALTER TABLE members ADD COLUMN ...`；
   - 设置 `schema_version=3`，提交。
2. 失败回滚到 v2 并只读报告；不删除旧行；不重写旧 project/task/attempt/evidence。
3. 旧项目 `session_id=NULL`，保持原 workspace 与原历史；**不自动绑定任何会话、不自动恢复运行、不自动授权、不自动派工**。
4. 旧项目若要从会话继续：用户显式“绑定到当前会话”，且 `project.workspace` 必须与 `ensure` 结果 realpath 相等；否则拒绝并提示新建项目/迁移需单独设计。绑定只写 `session_id`，不改变旧授权/证据。
5. 不允许回滚后第二次迁移重复加列；不覆盖用户数据；迁移不在模型请求路径上执行。

### 7.3 现有开发团队数据

当前仓库这个四人团队（队长/工程师/验收/规划）只是**本次开发的运行配置**，不是产品默认队伍。产品默认策略见 §5.1；任何文档/示例不得把它写成固定模板。

---

## 8. 接口、唯一文件负责人与最小依赖图

### 8.1 文件所有权（单一写者，避免并发改同一文件）

| 文件/目录 | 唯一负责人 | 变更 |
| --- | --- | --- |
| `docs/superpowers/specs/2026-12-06-session-team-proposal.md` | architect-ds | 本契约 |
| `docs/architecture.md`、`README.md` | architect-ds（批准后） | 同步命令/右栏/动态成员/工作区 |
| `src/core/ledger.js` | core-engineer | schema v3、绑定、槽位/退休、迁移 |
| `src/core/contracts.js` | core-engineer（architect-ds 契约复核） | 新 action/tool 信封与校验 |
| `src/core/control.js` | core-engineer | session attach、scale/retire、权限 |
| `src/core/scheduler.js` | core-engineer | 动态槽位派工、退休门禁 |
| `src/core/acceptance.js` | core-engineer | 独立性校验保持/补强 |
| `src/host/subagents.js` | core-engineer | 精确 parent session、cwd、stop/quiescence、命令 handler 接线 |
| `src/host/tools.js` | core-engineer | `autodev_team`、session 快照工具 |
| `src/host/routes.js` | core-engineer | `/session` 读取、`session-action`、错误映射 |
| `src/index.js` | core-engineer | 新服务组装、session 入口 |
| `package.json`、`cordis.patch.yml` | core-engineer | `dsh.client.inject` 增 commands/sidebar-right；无新 host 依赖 |
| `src/client/bundle.js` | ui-engineer | tab 类型/body、command/executed 监听、session 面板 |
| `test/*`（host/core/routes/ledger/control/acceptance） | core-engineer | 各模块单测 |
| `test/client.test.js` | ui-engineer | 假 Client ctx 的 tab/command 断言 |
| `test/integration.test.js`、`docs/verification.md`、`docs/review.md` | reviewer-ds（独立） | 复验/Acceptance，不与合作方共用写权 |

规则：同一文件同一时刻只有一个写者；`contracts.js` 改动需 architect-ds 先复核；ui-engineer 只碰 client；reviewer-ds 不写实现文件。

### 8.2 最小依赖图

```
commands(host)
  └─ /autodev handler ──► control.attachSessionTeam
                              ├─ host.resolveSessionWorkspace (agents.get + workingDirectory.ensure)
                              ├─ ledger.createProject + bind session
                              └─ project.start → control.ensureCaptain
                                     └─ host.startMember(parent=session Agent, cwd=workspace)
                                            └─ subagents.startActivation(provider, parent, cwd, agentOptions)

command/executed(client) ──► client bundle listener ──► sidebarRight.openTab('autodev-team')
                                                           └─ sidebarRightTabs type + sidebar.right.pane.tab body
                                                                  └─ GET /api/autodev/session → control session view
                                                                  └─ POST session-action → control attach
                                                                  └─ 现有 /api/autodev/action → control.act

scheduler.tick ──► ledger idle slot ──► host.startMember(parent=session Agent)
captain autodev_team ──► control.scale/retire ──► ledger slots / host.stopMember ──► awaitQuiescence
```

不新增网络/子进程/凭据通道；不引入外部服务；不 require 其他 Client 包。

---

## 9. 保留不改变的机制

- 单写者账本、revision/requestId 幂等、事务、服务锁、冷恢复。
- 真实证据：HostReceipt、tool/job 采购、命令/证据绑定；不把测试 fixture 或模型自报当通过。
- 独立验收与 Critic：草稿→Critic→裁决；reviewer 不实现；critic 不实现；用户 `user_requested` 只能真实用户来源。
- PR 终点：只到 PR，不自动合并/发布；403/不确定写只 GET 对账、不换 requestId 重发。
- 停止/暂停/恢复：真实 interrupt/dispose、quiescence 确认后才退休/恢复；旧代次 fence。
- 消息合并、handoff、预算与有限重试。
- 凭据：GitHub token 只从宿主 credentials 引用读取；不进提示词/日志/仓库。
- 现有全局页面的只读总览、历史、证据/PR 查看作为旧数据入口保留。

---

## 10. 未核实点与可执行验证场景

| # | 场景 | 方法 | 期望 | 当前状态 |
| --- | --- | --- | --- | --- |
| V1 | 两 Session 不同工作区 | 在 A/B 两会话分别 `/autodev` + 开启团队 | A 项目 workspace=A ensure 目录，B=B；A 面板看不到 B 项目/任务 | 未实施；需安装态真实会话 |
| V2 | slash 真实来源 | 真实 GUI 输入 `/autodev` | registry 收到 `source user`；`command/run/done` 写入会话日志；不产生模型消息；Client 收到 `command/executed` 并打开 A 的右栏 | 源码已核实；真实浏览器未验 |
| V3 | 右栏切换 | A 打开团队页 → 切 B → 切回 A | A 的 tab/布局保留；B 独立；无跨 Session 数据 | 未实施；需真实 GUI |
| V4 | 合法动态增减 | captain `team.scale engineer 0→2`；再请求 3 超策略 | 0→2 成功且每任务一个 activation；3 返回策略/容量拒绝；无假 running | 未实施；需真实模型/激活测试 |
| V5 | 忙成员回收 | 对运行中 engineer `team.retire` | 返回 `MEMBER_BUSY` 或先 handoff→stop→quiescence 后 retired；旧 attempt 不写、不改历史 | 未实施 |
| V6 | 冷恢复 | 运行中重启 DSH | 绑定保留；project `resume_required`；`/autodev` 只开面板；用户 resume 后新代次；旧 attempt 拒绝 | 现有冷恢复机制已测，session 绑定需新增测试 |
| V7 | 真实首步权限 | Electron 实际 Context + 真实 Native executor | captain 命令/写拒绝；engineer scope 写；reviewer/critic 只读；reviewer 不在实现历史；首步前 guard 已装 | 现有 U4 反例已测；动态槽位需补父子关系/独立性测试 |
| V8 | 工作区失败 | 删除/移动会话目录后 `/autodev` | `ensure` 失败 → error 文本；不创建项目；不回退 `process.cwd` | 未实施 |
| V9 | 幂等/重放 | 同会话重复 `/autodev`、`session.team.create` 重复 requestId | 只一个项目/绑定；第二次成功只读；不覆盖 goal | 未实施 |
| V10 | 跨项目成员隔离 | engineer tool 传另一个 projectId | actor 解析/账本拒绝；不写别的项目 | 现有 lease 已测；session 路径需补 |
| V11 | 命令/事件未投递 | 无 commands 服务 / Client 未监听 | Host 其它功能可用；面板可手动打开；诊断可见；不假成功 | 设计需实现诊断 |
| V12 | 真实模型成员/GitHub PR | 真实 provider + 授权 GitHub | 独立 reviewer 新上下文；PR 只到 PR；凭据不泄露 | 仍属外部前提，未验 |

实现前必须至少通过 V1/V2/V3/V4/V5/V6/V7 的真实或受控 Electron/安装态验证；仅 Node 假 ctx 不算 GUI 验收。

---

## 11. 风险、备选与待用户决策

1. **命令语法（已冻结）**：`/autodev` 只打开面板；任何参数返回错误文本，不创建/授权/启动。草案由对话内 `autodev_session` 准备，owner 在右栏点击开启。
2. **默认策略数值（已冻结）**：`mode='adaptive'`、`maxEngineers=4`、`maxReviewers=1`、`maxCritics=1`、`autoScale=true`、`continuousMembers=true`；早期 `maxEngineers=2`/`autoScale=false` 已废弃。队长在策略内扩缩，不固定人数。
3. **全局页面**：建议保留只读总览/旧数据入口；是否最终移除由用户决定。移除前必须完成旧项目显式绑定流程。
4. **`command/executed` 依赖**：该事件是已声明类型的 Client 事件（§2.2），但真实 profile/多窗口投递需 V2 验证。备选链：Host 命令 + Client `ctx.commandUi.decorate` 的 popup/action 在 bare 调用时调用同一 `session.team.create`，但会引入 popup 交互；且不能与 Host 命令同名注册 contribution。若 V2 失败，按备选重新冻结，不静默改用未验证事件。
5. **多窗口**：`command/executed` 只在提交浏览器发；另一窗口不会自动弹 tab，但切到该 Session 后右栏状态独立（localStorage 同 origin 共享布局，窗口内存状态各自）。是否要求跨窗口同步由用户决定。
6. **`agents.get` 的 live 要求**：面板按钮创建要求 owner 会话 live；DSH 重启后会话未恢复时按钮应显示“先恢复会话”，不得用历史 id 伪造 Agent。
7. **provider 独立性**：reviewer/critic 必须 spawn/独立上下文；若用户配置仅 fork，设计选择拒绝而不是继承聊天。

---

## 12. 实施顺序（批准后）

1. 冻结契约：本文件 §2–§8 经用户确认；architecture/README 同步（architect-ds）。
2. 数据层：schema v3 + 绑定 + 槽位/退休 + 迁移/备份（core-engineer；ledger/contracts 测试）。
3. Host：session workspace 解析、命令注册、精确 parent/cwd、scale/retire、stop/quiescence（core-engineer；host 测试）。
4. Control/scheduler：session attach、动态派工、退休门禁、独立性（core-engineer；control/scheduler/acceptance 测试）。
5. Routes：`/session` 读、`session-action`、错误映射（core-engineer；routes 测试）。
6. Client：tab 类型/body、command/executed 监听、session keyed controller、panel 设置/开启团队（ui-engineer；client 测试）。
7. 独立验收：reviewer-ds 按 V1–V7 实机/受控验证与复验；不通过不得自称交付。
8. 安装/回滚：由队长统一 plugin_manager；保留旧数据备份；未验证不发布。

---

## 13. 证据边界与隐私

- 本文件依据当前安装版源码与 README；未在真实浏览器点击、未安装/重载 profile、未启动替代 GUI、未接触真实凭据/远端、未运行真实模型成员。
- 文中 API 签名和源码位置是本次核验结果；实现时仍需按当前 DSH 版本重新核对（升级可能改变 Client 事件/服务）。
- 不使用个人绝对路径、用户截图 App 目录、真实 token、真实会话内容样例；验证截图若需入仓，只保留裁剪后的 UI 区域与通用示例数据。
