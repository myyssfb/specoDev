# 会话化 SDK 独立集成装配与 fixture 说明（t40）

任务：t40，attempt `8f51c633-e193-4730-a5f7-b8de984e55a6`；维护者：reviewer-ds（独立验收，不参与实现）。仅改 `test/integration.test.js`、新增 `test/session-integration.test.js` 与本文件；未改 `src/`、实现测试、`docs/verification.md` 或旧裁决。数据目录/工作区均为 OS 临时目录；未安装/启用 profile、未起服务器、未访问真实模型或 GitHub、未读凭据。t38/t39 的产品裁决归 t41，本文件只记录装配与真实执行结果。

## 1. before → after

| 项目 | t38 之前（t29 基线） | t40 之后 |
| --- | --- | --- |
| 工具集合断言 | 7 个（snapshot/plan/task/dispatch/guidance/review/verify） | **9 个**，显式加入 `autodev_session`、`autodev_team`；不依赖 `TOOL_SPECS` 自证 |
| HTTP 路由 actual 断言 | snapshot GET、action POST | 追加 **session GET**（`/api/autodev/session?sessionId=…`）与 **session/start POST**（`/api/autodev/session/start`），共 4 条；断言 owner actor、200 与 control 读取/启动次数 |
| 会话测试 | 无 | 新增 `test/session-integration.test.js`（11 个 actual 场景） |
| 旧权限/证据/PR/迁移/冷恢复断言 | 保留 | **未删改**；integration 仅替换工具集合列表并新增一个路由测试 |

`autodev_team` 的实际 action 类型按 t38 代码为 `team.policy.get` / `team.scale` / `team.retire`；`autodev_session` 为 `get` / `prepare`。工具集合按精确 9 名称断言，避免把计划中的简称或旧 7 工具当成真实兼容。

## 2. fixture 依据与范围

`test/session-integration.test.js` 在安装版 Electron DSH（`ELECTRON_RUN_AS_NODE=1`，`AUTODEV_DSH_ROOT` 指向安装包）下运行；Node 下按既有 `actual` 约定 skip。

- **真实 ASAR 服务**：`@deepseek-ai/cordis` Context、`dsh-system-prompt` SystemPrompt、`dsh-tools` ToolsService、`dsh-commands` CommandRuntime。命令注册经真实 `CommandRuntime.register`，并捕获注册定义以调用其 handler；不是手写同名 fake。
- **有据隔离实例**：`agents`（`get`/`list` 返回真实 Agent 形状的对象）、`workingDirectory`（`get`/`ensure` 指向临时目录）、`subagents`（`startActivation` 计数/返回 session 绑定）。依据是已批准 plan 的 Task 11 fixture 设计（真实 Context + 真实服务 + 隔离实例），用于验证接口行为，不冒充生产装配。
- **临时目录**：workspace/dataDir/other 均为 OS temp，结束时清理；fixture 的 `provider/model` 只是写入 settings 的字符串，**不发起任何模型请求**；无 GitHub/远端/网络调用。
- 依据：t37 契约（`SessionDraftView`/`SessionTeamView`、`expectedDraftRevision`/`draftDigest`、错误码）、t38 真实代码（`src/host/tools.js`、`src/host/routes.js`、`src/core/control.js`、`src/core/ledger.js`、`src/host/subagents.js`、`src/index.js`）。

## 3. 覆盖场景

正向/拒绝：
1. root prepare 只写当前 draft：`projects=0`、`spawns=0`、digest 可回读。
2. 子会话 / 伪造 root：`SESSION_NOT_ROOT` / `SESSION_NOT_LIVE`，无 draft 写入。
3. owner 当前 digest 启动：项目 1 个、captain 绑定 `session-captain`、team policy 落库。
4. 旧 revision / 旧 digest / 未知 session：`DRAFT_STALE` / `DRAFT_DIGEST_MISMATCH` / `DRAFT_NOT_FOUND`，项目 0。
5. 不同 requestId 双点并发：1 个项目，另一请求 `SESSION_TEAM_EXISTS`。
6. 目录漂移：`SESSION_WORKSPACE_DRIFT`，项目 0。
7. 真实 command registry：注册 1 个 `dsh-autonomous-dev-team/autodev`；空参数 success、带参数 error、子会话 `SESSION_NOT_ROOT`、伪造 root `SESSION_NOT_LIVE`，且 `/autodev` 不建团队。
8. 跨 session：A/B 各自 draft，A 用 B 的 digest 启动被 `DRAFT_DIGEST_MISMATCH` 拒绝，B view 只返回 B。

## 4. 真实执行结果

| 命令 | 结果 |
| --- | --- |
| Electron：`--test test/integration.test.js test/session-integration.test.js`（`%TEMP%/autodev-t40-electron.log`） | **55 tests / 52 pass / 3 fail / 0 skip / exit 1**（约 180s） |
| Node24：`node --test 'test/*.test.js'`（`%TEMP%/autodev-t40-node.log`） | **222 tests / 186 pass / 0 fail / 36 skip / exit 0**（约 154s；skip 为 actual ASAR 专属） |

Electron 中 integration 旧套件 + 新增 session 路由全部通过；3 个失败均为本轮新增的边界断言，不是 fixture 崩溃。

## 5. 失败定位（候选生产缺陷，交 t41 裁决）

1. **`session-integration.test.js:250` 同 requestId prepare 不幂等**
   `{"first":{"revision":1},"second":{"revision":2}}` —— 第二次同 requestId 仍把 revision 从 1 升到 2。
   依据：`src/core/control.js:761` 调用 `ledger.recordSessionDraft({sessionId, expectedRevision, workspace, draft, authorSessionId})`，**未传 requestId**；`src/core/ledger.js:3426` 的 `recordSessionDraft` 根本没有 requestId 参数，仅按 `expectedRevision === current` 递增 revision，因此同一 requestId 重试会多升版。

2. **`session-integration.test.js:261` start await 期间草案更新后仍用旧快照开工**
   `{"updatedRevision":2,"startedOk":true,"projectName":"会话内团队"}` —— 准备 rev2 后，start 仍用 rev1 的 `rawDraft` 创建项目。
   依据：`src/core/control.js:812` 读取 `rawDraft`，`:820` `await host.resolveSessionStart`，`:831`/`:837` 继续使用该 `rawDraft` 的 revision/digest/draft，**await 返回后没有重新读取或比对**当前 head。

3. **`session-integration.test.js:284` 无 dispatch 仍 spawn captain**
   `{"ok":true,"spawns":1,"authorization":["workspace_write"]}` —— start 提交的 capabilities 未包含 dispatch，项目授权只有 workspace_write，但 captain 仍被启动。
   依据：`src/core/control.js:838` 把 `request.capabilities` 直接交给 `createProjectFromDraft`，未与 draft 拟能力同版绑定/比对；`:848` `ensureCaptain` 没有 dispatch 门禁。

以上是独立复现结果，不先假定缺陷、不以 fixture 维护裁决产品；本任务未修生产。t41 应在 t38/t39/t40 完成后按正式验收决定是否需要修复。

## 6. 未验证边界

- 真实浏览器/右侧面板渲染、会话切换、owner 实际点击、`command/executed` 与 mounted 竞态：未验证。
- 真实模型成员、真实 GitHub、活跃 profile job 采集、安装态 reload：未验证。
- 本文件的计算/测试通过不等于浏览器 after；fixture 的 `subagents` 是隔离实例，不代表真实子代理进程。
- 个人路径/日志一律以 `<TEMP>` 或环境变量占位；未打印 token、cookie 或 profile 内容。
