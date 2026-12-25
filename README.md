# SpecoDev · SDD 自动开发与规范验收

[产品规格 v1.0](docs/product/specodev-v1.md) · [工程审计](docs/product/audit.md) · [架构与版本路线](docs/product/architecture.md) · [验证记录](docs/product/validation.md)

产品规格描述 DSH 和 Antigravity App 的共同目标。下文保留首版宿主说明与历史验证范围。

当前 DSH 支持范围为 `>=0.2.2-rc.1 <0.3`（`0.3.0-rc.2` 适配暂缓，隔离集成通过 23 项、版本断言失败 1 项）。Antigravity 侧已完成安全续行（审计化人工停机结算、Git 漂移确认、长历史分页与在途验证并发/`task.supersede`）、SDD 规范与追踪（规格版本与影响、发现级返修闭环、Skill/宪法摘要与缺失失败关闭、命令定义摘要）以及暂存包 stdio MCP + hook IPC 端到端演练。详见[最新验证记录](docs/product/validation.md#阶段-b-收口阶段-csdd-规范与追踪与阶段-d-暂存包端到端演练--2026-12-18)。

## DSH 自主开发团队插件（首版）
> **路径占位符说明**：为保护主机隐私，本文档中的原绝对路径已替换为占位符——`<REPO_ROOT>` 仓库根、`<WORKSPACE>` 工作区根、`<WORKSPACE_PARENT>` 工作区上级目录、`<DSH_HOME>` DSH 安装目录、`<DSH_INSTALL>` DSH 包目录、`<USER_HOME>` 用户主目录、`<CONSOLE_NODE>` 控制台 Node 可执行文件。除路径字面量外，命令、输出、哈希与结论均保持原样。

面向 DeepSeek Harness（DSH）的个人自主开发团队插件。用户在**当前会话**中确认目标，模型写入受控草案，用户点击右栏“开启团队”后，才创建/授权项目并启动动态团队；之后由只读队长协调持续工程师、独立验收和按需 Critic。执行证据、版本、停止与恢复状态持久保存在本机；DSH 重启后必须由真实用户主动继续。长期交付终点是 PR，合并和发布由用户处理。

首版范围：当前工作区、单仓库、一项需求内可并行；只做插件，不开发 Android App。完整范围见 [06-需求确认与首版范围](06-需求确认与首版范围.md)。

## 主流程：对话确认 → 右栏摘要 → 点击开启

1. 在**当前 DSH 会话**中与模型确认项目名称、目标、首个需求/验收、模型路由、团队容量和拟申请能力。
2. 模型调用 `autodev_session` 的 `prepare`，把确认内容写成该 root Session 的受控草案；`prepare` 只写草案，不创建项目、不授权、不启动、不派工。Session 工作区由宿主 `workingDirectory.ensure` 取得，模型不能另填全局 workspace 来绕过。
3. 用户执行 `/autodev`（无参数）打开当前 Session 右栏。右栏只读展示草案、当前 Session 目录、版本/摘要、模型、容量和拟申请能力，**不重复填写项目/workspace 全局表单**。
4. 用户点击“开启团队”。请求提交 `expectedDraftRevision + draftDigest + requestId + capabilities`；服务端要求同版、目录未漂移且 capabilities 是草案展示能力的子集并包含 `dispatch`，在最终事务前再次核对草案与启动操作。
5. 团队开启失败时保留真实阶段：`project_created`、`authorized`、`captain` 等分别展示；`uncertain`/`failed` 提示项目/授权是否已记录、队长启动是否待核对，不把失败写成成功，也不自动重放。
6. 项目/授权/设置/初始任务创建后启动 captain；工程师、reviewer、critic 按需求**按需建立**，不是固定四人。默认 `adaptive` 容量上限 4/1/1，可配置；持续成员在同需求内复用原上下文，首次独立验收使用独立 reviewer 上下文。
7. 停止/暂停先关闭派工 admission，再发送真实 stop/dispose。忙成员保持 `pending`，只有收到该成员当前 attempt/run 的可信 quiescence 回执后，才结算 `retired`、撤销旧 attempt 的写租约并释放资源；旧 attempt 的迟到回执不能结算新 attempt。
8. 项目总表、队长计划、工位、证据、独立验收、PR 和失败建议仍在右栏；旧的全局页仅保留只读总览/历史入口，不自动绑定当前 Session。

### 右栏界面、Host 就绪与模型能力（t57/t61/t63/t56）

- 右栏按已批准设计终稿组织；t61 首屏顺序固定为 Header → 工位/任务/计划/证据/决定 tabs → active 状态提示 → 当前 tab 内容。工位 tab 才显示紧凑项目卡与成员树，任务 tab 不重复项目/控制，完成的开启记录与控制区在决定 tab 并默认折叠；active uncertain/failed/starting 在 tabs 后、内容前持续突出，不隐藏。
- 四个核心角色（captain/engineer/reviewer/critic）的 160px 头像以 PNG data URI 内嵌，不请求网络/CDN/静态路由；未知或缺失角色回退姓名/角色首字，不破图。product/sre/security/data 等预备角色**本轮未启用、未内嵌**。
- 模型行显示 provider · model · reasoningEffort；`reasoningEffort` 为 null/空/缺失时显示“模型默认推理”，不显示 null/空串。后端在省略/null 时不会向 `startActivation.agentOptions` 写入该字段。
- `autodev_session` 新增只读 `models` action，经安装版 `ctx.llm` 的 `listProviders/listModels/resolveModelInfo` 返回当前宿主真实 provider/model/推理强度目录；不读凭据、不写账本、不硬编码模型名单。该目录不作为启动白名单，草案路由仍由宿主实际解析。
- HostAdapter 暴露真实 `state`/`readiness`：只有所需服务、control 绑定且未 disposed 才 `online`；缺服务 `unknown` 并给出 missing，disposed `offline`。`version=unknown` 仅诊断，不再等同整个 Host 离线；控制快照不再恒为 unknown。
- 队长首次交接携带真实 projectId/goal/需求验收/已登记任务/capabilities，并要求先读结构化 `autodev_snapshot`、无任务时用 `autodev_plan`/`autodev_task` 登记首个计划/任务再派工；不伪造任务/验收。模型可见 snapshot/action render 已输出 goal、验收、任务/plan/成员观察、revision、错误码与 operationId。
- activation `started/settled/failed/quiescent` 持久化到 `member_observations`；running + captain + settled + tasks=0 记录 `CAPTAIN_BOOTSTRAP_NO_TASKS`，与失败分开，只 tick 不自动重放。team 存在且启动状态为 uncertain/failed/starting 时，右栏继续显示持久阶段与 errorCode，不误标“团队已开启”；刷新/重开后从服务端恢复，禁止自动重放。

### DSH 重启后手动继续

重启/冷恢复会把未完成活动置为 `recovery_pending`，项目为 `resume_required`。普通宿主事件、模型消息或旧 attempt **不会**自动恢复；必须由真实用户执行恢复/继续，旧代次/旧会话继续写入会被拒绝。详见 [architecture](docs/architecture.md) 与 [session-team-install](docs/session-team-install.md)。

## 包与入口

| 项 | 值 |
| --- | --- |
| 包名 / 插件 name | `dsh-autonomous-dev-team` |
| 版本 | `0.1.0` |
| Host 入口 | `src/index.js`（`export const name = 'dsh-autonomous-dev-team'`，`inject = ['tools', 'agents', 'workingDirectory', 'connection']`） |
| Client 入口 | `./client` → `src/client/bundle.js`（ModuleLoader id 同为 `dsh-autonomous-dev-team`） |
| Bundle patch | `cordis.patch.yml`（insert id `autonomous-dev-team`） |
| Client inject | connection、ui-layout、ui-sidebar、ui-workspace、ui-commands、ui-sidebar-right（按此顺序） |
| 依赖 | 无第三方运行时依赖；要求 Node >=24，DSH `>=0.2.2-rc.1 <0.3`（当前验证基线 DSH 0.2.2-rc.5） |

`npm run check:package`（或 `node scripts/check-package.mjs`）只校验 manifest、入口、client inject、locale/icon 与 bundle 声明，**不代表**插件已在真实宿主加载或端到端可用。

## 安装与启用

只使用 DSH 官方 `plugin_manager` 安装/更新当前包；不要手工 patch profile、手工改 slot，也不要另起 Web/GUI 服务器。当前 desktop profile 的安装/重载由队长按实际 manager 返回执行；`application=applied` 不等于浏览器已加载新 Client。

安装/更新后检查 Host 是否注册：

- 工具：`autodev_snapshot`、`autodev_plan`、`autodev_task`、`autodev_dispatch`、`autodev_guidance`、`autodev_verify`、`autodev_review`、`autodev_session`、`autodev_team`（以实际注册结果为准）；`autodev_session` 的 action 为 `get`、`prepare`、`models`。
- 命令：`autodev`（无参数，仅打开当前 Session 右栏；不创建/授权/启动）。
- HTTP：`GET /api/autodev/snapshot`、`POST /api/autodev/action`、`GET /api/autodev/session`、`POST /api/autodev/session/start`（Connection 认证，owner-only）。
- Client：当前 Session 右栏 `autodev-team` 面板；不再要求从空账本页填写完整创建表单。

安装、schema v3 迁移和回退边界见 [session-team-install](docs/session-team-install.md)。当前 GUI 地址以运行中的 DSH 为准。

## 配置

插件配置只接受以下字段，不包含任何 token/密码：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `dataDir` | 绝对路径 | 本机持久目录，必须位于业务仓库之外；默认 `~/.dsh/autonomous-dev-team/<workspace-hash>`。存放 SQLite 账本、锁和证据 artifact。 |
| `workspace` | 绝对路径 | 旧全局入口/兼容用的业务仓库根；**会话主流程以 Session workingDirectory 为准**，不从模型参数猜 workspace。 |
| `repository` | `{owner,name,private}` | 无凭据的 GitHub 目标仓库；也可通过项目设置。仅接受 owner/name/private，拒绝 url/token。 |
| `allowedBaseFiles` | 字符串数组 | 无 commit 仓库初始化 base 时允许提交的安全相对路径（默认 `["README.md"]`）；不得包含 `..`、绝对路径或反斜线。 |
| `githubTokenRef` | 凭据引用名 | GitHub token 的凭据引用（默认 `GITHUB_TOKEN`），只传名称；实际值由宿主 credentials 每次请求读取。 |
| `subagentProvider` | 字符串 | 显式指定已注册的 local subagent provider；省略时按注册情况自动发现。 |
| `parentSessionId` | 字符串 | 旧路径/兼容显式指定精确父 Session；会话主流程由项目 `session_id` 绑定，不依赖全局猜唯一 root。 |

配置示例（仅示意，不含凭据）：

```yaml
- insert:
    - id: autonomous-dev-team
      name: dsh-autonomous-dev-team
      config:
        dataDir: <USER_HOME>/.dsh/autonomous-dev-team/my-project
        repository:
          owner: <your-github-username>
          name: my-project
          private: true
        allowedBaseFiles:
          - README.md
```

## 授权、启动与停止

1. 用户在对话中确认拟申请能力；右栏草案展示能力，不自动授权。
2. 用户点击开启时提交真实 `capabilities`；缺 `dispatch` 在项目/授权/成员副作用前拒绝，实际能力不得超过同版草案展示。
3. 写文件、验证命令、GitHub 写操作分别需要 `workspace_write`、`verification`、`github_*`；仅有 `dispatch` 的 engineer 不能在 NativeToolExecutor 执行写工具。
4. 暂停/停止先关闭 admission 再停止成员；失败/不明结果保留 `stopping`/`pending` 与旧资源锁，显示未知，不把 stop 请求当完成。
5. 计划/任务按 revision 推进；用户动作使用 `expectedRevision` 与 `requestId` 幂等。陈旧 revision/草案被拒绝且无副作用。

## 工位、总表与队长计划

- **项目总表**：项目状态、revision、当前需求/任务、成员、阻塞、待决定项与最近活动。
- **成员工位**：角色、当前 attempt/session、activity、最近消息、证据、交接与 stop 状态。
- **队长计划**：版本化计划、步骤、依赖、下一步与阻塞；计划不可伪造 dispatch，实际派工必须经调度与持久 reserved 记录。
- **任务**：pending/active/awaiting_merge/completed/blocked/recovery_pending 等状态；支持编辑未开始任务、改派、重试边界与失败建议。
- **证据/审查**：Host 采集的 receipt 才可信；评审草稿→按需 Critic→正式裁决；PR 需要独立验收门禁。
- **PR 反馈**：`repair` 原子创建返修和复验任务，`defer` 不创建；不自动回复外部。

## 消息合并与 Critic

- 普通 guidance 按类型/发送方/attempt 等六键合并，有单条/批次/总字节上限、告警和背压；stop 使用独立通道。
- 只有被宿主确认接收的批次才标记 delivered；投递结果未知保留 `uncertain`，不盲目重发。
- Critic 按需触发（用户请求、实质争议、高风险/严重发现等），独立上下文审阅材料；不为了“平衡”制造分歧。

## 受控验证命令与异步 handle

`autodev_verify` 只接受 action 信封 `verification.run`，payload 为 `{taskId, attemptId, snapshotId, commandId, background?}`；模型不能提交 argv、cwd、退出码或结果。

- 命令来自任务冻结的 `verifyCommands`：`{id, executable, args, cwd, required, inputs?, outputRoots?, timeoutMs?, background?}`。
- `executable` 必须是绝对文件；`cwd` 必须在项目内；`outputRoots` 需要 `workspace_write` 授权；执行前后核对 snapshot、输入 digest 和脚本状态。
- 前台：真实进程 `exitCode=0` → `passed`；非 0 → `failed`；超时/取消/缺进程 proof → `not_run`/`unknown`，不会伪造通过。
- 后台：`background: true` 返回 `operationId`；通过宿主真实 handle 等待同一结算。通用 job 的 `completed` 不推导 exit 0，也不通过旁路读取模型 cursor。
- 首次模型工具调用执行前即建立身份/权限；未知/同名 scoped 工具、命令通道绕行、越界文件写入默认拒绝；engineer 必须先复述 scope 才能写，路径必须规范化并落在任务责任范围。
- 真实 NativeToolExecutor 回归（t51 独立维护）：只有 `dispatch` 的合法 engineer/attempt/restatement/inScope，write/edit/apply_patch 均 0 次 body；显式授予 `workspace_write` 后可执行；同一 live Session 撤权后立即拒绝下一次写；captain/越界/同 id 副本仍拒绝。

## GitHub 凭据与 PR 流程

- 凭据来源：`githubTokenRef` 指向 DSH credentials 引用（默认 `GITHUB_TOKEN`），由宿主按请求读取；配置、提示词、账本、日志和仓库不保存 token。
- 目标仓库来自项目设置/插件配置的无凭据 `{owner,name,private}`；私有仓库不存在时先持久化操作，再按授权 GET/create，403 记 `permission_blocked`，结果未知记 `uncertain`，不盲目重发。
- 流程：验收门禁 → 固定受审 snapshot/内容 manifest → 准备 base/任务分支 → 仅提交需求路径 → 本地受控 Git commit → push → 创建非空 PR。
- push/POST 前核对实际 HEAD/base、commit tree/blob 与受审内容；hook/filter/外来 index 改变内容时保留本地 commit 并阻断远端/PR。
- 插件**不自动合并 PR、不回复外部、不发布 release/npm、不自动部署**。

## 验证与已知边界

本地验证命令（在项目目录）：

```powershell
node --test 'test/*.test.js'
$env:ELECTRON_RUN_AS_NODE='1'
& '<DSH_HOME>/DeepSeek Harness.exe' --test test/integration.test.js test/session-integration.test.js
node scripts/check-package.mjs
```

t64 独立验证（截图布局修正 + t61/t63）与 t65 审查结果：client **52/52 pass**；Node 全套 **271 tests / 219 pass / 0 fail / 52 ASAR skip / exit 0**；显式 env 实际 Electron+DSH rc.5 **76/76 pass / 0 fail / 0 skip / exit 0**（旧 integration + session integration + session-startup）。t58 Loader fixture 已对齐，ASAR 用例未 skip。t65 verdict=pass，附两项非阻断残余（任务列表紧凑项目卡/当前需求未保留、默认 prompt 未逐项列出 capabilities）；详细见 [live-sidebar-validation](docs/live-sidebar-validation-20261208.md) 与 [live-sidebar-review](docs/live-sidebar-review-20261208.md)。

但本地/隔离/集成测试仍不能代替：

- 真实 GUI 面板渲染、`/autodev` slash 投递与 owner 点击；当前运行中的村情团队仍加载热更新前代码，部署/重载由队长在核对安全后处理。
- 真实模型成员派工/执行与活跃 profile 内 job 结算采集；隔离 actual 通过不代表用户真实 LLM 已恢复。
- 真实 GitHub PR 与远端 head 对账；403 或未知结果必须保留本地成果并等待用户恢复。
- 安装/启用、迁移和回退状态以 [session-team-install](docs/session-team-install.md)、[delivery-status](docs/delivery-status.md) 为准。

## 远端交付状态

- 私有仓库：`<GITHUB_OWNER>/dsh-autonomous-dev-team`，`private=true`，默认分支 `feat/initial-plugin`。
- 历史 t30 同步使用 GitHub Git Data API 快进（非本地 push）；本轮 t43 的最终本地/远端提交、tree 和逐 blob/mode 对账见 [delivery-status](docs/delivery-status.md) 与任务报告。
- 不创建 PR、不合并、不发布；不把 token 放入 URL/文件/输出。

## Antigravity App（2.39.x）宿主接入：SpecoDev

本仓在保留 DSH 版本不变的前提下，于 `hosts/antigravity/` 提供面向 Windows Antigravity App 2.39.x 桌面会话版的独立插件包 **`SpecoDev`**（插件 ID：`specodev`），共享 `src/core/*`、`src/github/*` 与 `src/host/evidence.js` 业务核心：

- **独立数据目录**：默认落盘于 `<USER_HOME>/.gemini/antigravity/plugin_data/specodev/`，与 DSH 账本完全隔离；多窗口采用 Primary/Proxy 本地环回桥接，严格保持单写者锁。
- **官方机制**：`plugin.json`（`name: "specodev"`, `displayName: "SpecoDev"`）+ MCP Server（`mcp_config.json`，工具前缀 `specodev_*`，含 MCP Apps 5 页侧栏 `工位/任务/计划/证据/决定`）+ 4 个核心子代理（`specodev-captain/engineer/reviewer/critic`）+ 2 个编排技能（`/specodev`、`specodev-captain`）+ `PreToolUse` 宿主级写拦截钩子（`hooks.json`）。
- **通用白名单式角色/任务 Skill 挂载**：
  - 插件本身保持 100% 通用，不内嵌任何公司私有 Skill；默认 `roleSkills` 为空，绝不自动塞入本机全部 Skill。
  - 可通过 `specodev_session(action: "skills")` 查询本机与工作区标准 Skill 目录作为通讯录；仅当用户在建队草案（`draft.roleSkills` / `initialTasks[].skills`）或「决定」页显式挂载具体 Skill（如公司前后端规范），或队长在 `task.add`/`task.edit` 指定任务级 `skills` 时，派单简报才会附上精确 `SKILL.md` 路径，要求工程师先 `read_file` 完整阅读遵守、并同步交由独立验收员核验红线。
- **已修复的核心生命周期边界**：`verification`/`integration` 强实证关闭、`task.result`/`review.finalize` 后自动释放单写者文件锁、`task.retry` 预算门控重试、`team.retire`/`task.reassign` 即时隔离结算、跨会话工作区租约一键释放，以及持久化成员复用 `invocation` 透传。
- **工作区持久记忆（`.specodev/`，兼读旧 `.autodev/`，随 Git 留存）**：
  - `.specodev/constitution.md`：项目宪法，队长与成员启动简报自动注入；
  - `specodev_session(prepare)` 提供 EARS 验收语法建议（`earsHints`）与挂载技能路径校验（`mountedSkills`）；
  - 独立验收 `pass` 后由宿主自动归档 `.specodev/specs/<reqId>-<projectTag>.md` 与 `.specodev/memory/lessons.md`（队长保持只读）；
  - 侧栏「疑似卡住巡查」默认阈值 10 分钟，仅提示并提供「回看轨迹 / 通知队长改派」按钮，绝不自动改派或重放任务。
- **构建与官方安装**：
  ```powershell
  node scripts/build-antigravity.mjs --stage <STAGE_DIR>
  agy plugin validate --strict <STAGE_DIR>
  agy plugin install <STAGE_DIR>
  agy plugin enable specodev
  ```
- **边界声明**：`team.retire` 与 `task.reassign` 会在账本与 Hook 层撤销目标成员的会话绑定与写入权限（界面如实显示为「已隔离」），并不等同于强制终止底层模型进程；真实桌面端渲染、点击开启、完整端到端验收与重启人工恢复需在 Antigravity App 新会话中按层级实测，见 [delivery-status](docs/delivery-status.md)。

## 文档

- [01 项目目标与设计基线](01-项目目标与设计基线.md)
- [02 讨论历程与决策记录](02-讨论历程与决策记录.md)
- [03 参考资料与证据边界](03-参考资料与证据边界.md)
- [04 可视化工作台需求](04-可视化工作台需求.md)
- [05 持续运行与Handoff优化规划](05-持续运行与Handoff优化规划.md)
- [06 需求确认与首版范围](06-需求确认与首版范围.md)
- [architecture](docs/architecture.md)
- [session-team-install](docs/session-team-install.md)
- [session-team-validation](docs/session-team-validation.md)
- [session-team-review](docs/session-team-review.md)
- [ui-v2-validation](docs/ui-v2-validation.md)
- [live-sidebar-diagnosis](docs/live-sidebar-diagnosis-20261208.md)
- [live-sidebar-validation](docs/live-sidebar-validation-20261208.md)
- [live-sidebar-review](docs/live-sidebar-review-20261208.md)
- [verification](docs/verification.md)
