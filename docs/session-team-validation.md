# 对话准备 — 右栏摘要 — 点击开工 独立验证（t41）

任务：t41，attempt `82653380-5bde-4694-9e9d-fb5d5d79798e`；验证者：reviewer-ds（未参与 t38/t39 实现）。范围：只改 `test/integration.test.js`、`test/session-integration.test.js` 与本文件；未改 `src/`、实现测试、旧裁决。未安装/启用 profile、未起浏览器或替代 App、未访问真实模型、GitHub 或凭据。

## 1. 裁决

**failed（blocking findings）。** 对话准备、exact root 身份、/autodev 命令注册、双会话/双工作区隔离、同目录租约、当前 digest 启动、旧版/双点/目录漂移拒绝等正向路径已真实通过；但 t40 交来的三个边界在本轮再次独立复现，均属实质安全/一致性缺陷，不能以 Node skip 后的 0 fail 覆盖：

1. `prepare` 同一 `requestId` 不幂等：同 payload 重放把 draft revision 从 1 升到 2；不同 payload 复用也未拒绝。
2. `start` 在 `await host.resolveSessionStart` 之后未重新核对当前 draft revision/digest，await 期间更新的 rev2 不会阻止 rev1 被启动（TOCTOU）。
3. `start` 的 `request.capabilities` 缺少 `dispatch` 时仍创建项目、授权并 spawn captain；未在任何项目/授权/成员副作用前拒绝（Client 禁按钮不能替代服务端门禁）。

真实浏览器右栏、真实模型/成员行为、GitHub/远端仍**未验证**；不以源码/测试通过冒充浏览器或模型证据。

## 2. 环境与可复现事实

| 项 | 值 |
| --- | --- |
| DSH | `0.2.2-rc.5`（actual 测试从安装包读取；Electron 44.7.0，Node v24.21.0） |
| 安装根 | `AUTODEV_DSH_ROOT=<installed DSH>`（显式设置，ASAR 用例不 skip） |
| 测试 Node | `AUTODEV_TEST_NODE=<node24>` |
| 源码 hash | control `F91D9BB7…`、ledger `02084A4F…`、tools `DC55FB67…`、routes `CDD88474…`、subagents `2A062B94…`、client bundle `FF97577E…`、package `1E54A30F…` |
| 日志 | Node `<TEMP>/autodev-t41-node.log`；Electron `<TEMP>/autodev-session-team-validation.log` |

## 3. 独立重跑结果

| 命令 | 计数 | exit |
| --- | --- | --- |
| Node24 `node --test 'test/*.test.js'` | **224 tests / 186 pass / 0 fail / 38 skip**（148.6s） | 0 |
| Electron `--test test/integration.test.js test/session-integration.test.js` | **57 tests / 54 pass / 3 fail / 0 skip**（179.9s） | **1** |

Electron 中 integration 旧套件与新增 session 路由/工具集合全部通过；3 fail 即下述缺陷，定位：

- `test/session-integration.test.js:312` 同 requestId prepare 再升版（断言 `2 !== 1`）。
- `test/session-integration.test.js:323` await 期间草案更新仍用旧快照开工（`startedOk:true`，项目名仍为旧草案）。
- `test/session-integration.test.js:346` 无 dispatch 仍 spawn captain（`ok:true`, `spawns:1`, `authorization:["workspace_write"]`）。

## 4. 逐条验收

### 4.1 准备工具/身份/命令链 — 基本通过，Client 链仅静态证据

- 真实 `autodev_session` 经真实 ToolsService 调用：`prepare` 只写当前 session draft；`projects=0`、`spawns=0`、无授权。
- 子会话 → `SESSION_NOT_ROOT`；同 id 非 live 副本 → `SESSION_NOT_LIVE`；不写 draft。
- 真实 `CommandRuntime` 注册 1 个 `dsh-autonomous-dev-team/autodev`；空参数 success、带参 error、子会话/伪造 root 被拒；`/autodev` 不建团队；诊断无 `COMMAND_REGISTRATION_FAILED`。
- **未验证**：Client `command/executed → sidebarRight.mounted → openTab` 只在 client 测试/静态 bundle 中检查（t39 40/40），没有真实浏览器运行证据；本项不宣称运行时通过。

### 4.2 双 Session / 双工作区 / 同版启动 — 隔离与拒绝通过，幂等/TOCTOU 失败

通过：
- A/B 不同 workspace 各自 prepare/start 成功，项目/成员/视图互不返回，member session 不共享（`projects=2`）。
- 当前 digest 启动成功并绑定 captain；旧 revision `DRAFT_STALE`、旧 digest `DRAFT_DIGEST_MISMATCH`、未知 session `DRAFT_NOT_FOUND`、目录漂移 `SESSION_WORKSPACE_DRIFT`、同目录第二会话 `SESSION_DIRECTORY_BUSY`，均无错误项目副作用。
- 不同 requestId 双点并发只产生 1 个项目，另一请求 `SESSION_TEAM_EXISTS`。

失败（见 §5）：同 requestId 幂等、await 后重核、capabilities 门禁。

### 4.3 右栏摘要与点击流程 — 仅静态/实现测试，未取得浏览器证据

- t39 的 40/40 client 测试覆盖：无草案提示回对话；摘要字段/缺失项/拟权限与授权分离；开启只 POST 精确信封；跨 session 响应拒绝；关闭/切换只停本视图轮询；legacy 全局页只读。
- **未验证**：真实右栏渲染、真实 owner 点击、阶段/错误在 DOM 中的显示、关闭/切换不串 team。本项不宣称运行时通过；且 §5 的 capabilities 缺陷会使“无 dispatch 点击”仅在 Client 侧被挡住，服务端仍会 spawn。

### 4.4 动态成员 — 仅实现测试证据，独立 integration 未覆盖

- Node 全套中 t38 实现测试通过：adaptive 上限、scale/retire、busy 退休需 quiescence、历史保留、captain-only、同 id 替换/旧代次 fence。
- 本独立 integration **未新增**真实 host 的 scale/retire/quiescence 场景；不能用实现测试替代独立验收。标记未通过独立验证。

### 4.5 迁移/重启/既有回归 — 通过

- Node 全套包含 schema v2→v3 备份/幂等、旧行未绑定、cold restart `resume_required`、旧 attempt fence、命令证据/异步 handle/commit 树/权限门禁回归，全部 pass。
- Electron 旧 integration 的 T6/T10/T12/T15/T18/T21 全部 pass（含真实命令 exit 0/7、后台 handle、commit 树、停止后未知证据）。

## 5. Blocking findings

### F1 prepare requestId 不幂等（blocker）
- 文件：`src/core/control.js:761`（`ledger.recordSessionDraft` 未传 requestId）；`src/core/ledger.js:3426`（`recordSessionDraft` 无 requestId 参数/幂等键）。
- 现象：同 requestId、同 payload 第二次 prepare，revision 1→2；不同 payload 复用同 requestId 也不拒绝。
- 要求：同 requestId 同 payload 返回原 draft 版本；同 requestId 不同 payload 明确拒绝；不得多升 revision。

### F2 start await 后 TOCTOU（blocker）
- 文件：`src/core/control.js:820`（await `host.resolveSessionStart` 后未重读）；`:831`/`:837` 继续使用 await 前的 `rawDraft`。
- 现象：await 期间 prepare rev2 后，start 仍用 rev1 创建项目（项目名仍为旧草案）。
- 要求：await 返回后、最终事务前重新读取当前 draft，核对 revision+digest（或等价乐观锁），并保证业务唯一操作；旧版不得开工。

### F3 无 dispatch 仍创建/授权/spawn（blocker）
- 文件：`src/core/control.js:838`（`capabilities: request.capabilities` 未与 draft 拟能力同版绑定/校验）；`:848`（`ensureCaptain` 无 dispatch 门禁）。
- 现象：`capabilities:["workspace_write"]` 时仍 `ok:true`、项目/授权创建、`spawns:1`；授权仅 workspace_write。
- 要求：`request.capabilities` 缺少 `dispatch` 时，在任何项目/授权/成员副作用前拒绝；不能依赖 Client 禁用按钮。

## 6. 未验证边界

- 真实浏览器右栏渲染、`command/executed → mounted → openTab` 运行时、切换竞态、owner 实际点击与错误显示。
- 真实模型成员、真实 GitHub/远端、活跃 profile job 采集、安装态 reload。
- 动态成员的真实 host scale/retire/quiescence 未在独立 integration 覆盖；只有实现测试通过。
- 本文件的计算/测试通过不等于浏览器或真实模型通过；无假截图、无模拟 App、无 token/cookie 访问。

## 7. 范围合规

仅修改 `test/integration.test.js`、`test/session-integration.test.js` 并新增本文件；未改 `src/`、实现测试、旧裁决；未安装 profile、未起服务、未触真实模型/GitHub/凭据。发现缺陷已按 §5 交正式修复/复验流程，未自行返修。

---

## 8. t45 round 2 独立复验（2026-12-07）

任务：t45；attempt `974f3f65-6c0b-4ebc-9a9a-2fc904ecf871`；验证者：reviewer-sol，未参与生产实现。上文 t41 原失败裁决和原始三项 blocker 完整保留。本轮只修改独立 `test/session-integration.test.js` 并追加本节；`test/integration.test.js` 字节保持原样。

### 8.1 当前裁决

**failed：原 F1/F2/F3 在独立场景中已关闭，但动态退休及持续成员 SDK 初始化存在新的阻断。** 完整命令结果见下文；不得用普通 Node 跳过 ASAR 用例后的零失败代替实际 Electron 结果。

### 8.2 原 blocker 复验

- **F1 通过**：同 Session、同 requestId、同 payload（分别使用原 expectedRevision=0 和当前 revision）均返回原 revision/digest；同 id 改 payload 返回 `REQUEST_ID_REUSED`。另写 rev2 后重放旧请求仍返回 rev1，但 head 保留 rev2；相同 requestId 在 Session B 独立产生 B 的 rev1，不串 Session。全程零项目、零 spawn。
- **F2 通过**：真实 control/host 在 `workingDirectory.ensure` 等待期间写 rev2，旧点击返回 `DRAFT_STALE`；零项目、零授权、零 activation，连 start operation 都未预留。随后 rev2 当前点击成功且唯一。独立增加最终 SQLite 写边界场景：在 control 重核之后、真实 `createProjectFromDraft` 事务之前注入草案更新，最终事务拒绝旧版、operation=failed，rev2 留存且零项目/授权/spawn。
- **F3 通过**：请求只有 `workspace_write`（缺 dispatch）返回 `CAPABILITY_NOT_ALLOWED`；请求增加草案未展示的 `github_push` 同样拒绝；两种失败均零项目/授权/spawn。合法 `['dispatch']` 子集启动成功，落库授权恰为该子集，未扩大到草案全部能力。
- t41 的全部既有断言保留；仅加强原三项断言，不删失败场景、不跳过新增失败。

### 8.3 动态与持续成员：分层证据

- **受控 lifecycle + 真实核心/适配器与安装版 Cordis/ToolsService 组合通过**：初始只创建 captain；按需 scale 1 engineer 后总人数=2，再到工程师上限4；非 captain（engineer、user）scale 均 `FORBIDDEN`，超限 `TEAM_LIMIT_REACHED`。这证明策略为上限，无固定默认队伍。
- **受控 lifecycle 的持续投递通过**：同一需求依次 dispatch implementation→review→repair→review，原工程师/原验收者各自保持同一 Session；4 个独立 attempt、4 次 sendMessage，未新增 activation。质量任务用 failed 结束，只用于驱动返修续接，不伪造质量通过。
- **独立性历史通过**：实现者换到新 Session 后，把其旧实现 Session 复用于另一个 reviewer，真实 acceptance 仍返回 `REVIEWER_NOT_INDEPENDENT`；不会因换 member/current Session 抹掉历史参与。
- **退休失败 F4**：busy retire 返回 pending，真实 host 发 interrupt；调用真实 `host.awaitQuiescence` 得到被 `verifyQuiescenceReceipt` 认可的 receipt，scheduler 处理后仍 pending。账本旧 attempt 的 `assertExecutionLease` 仍通过。测试没有调用 `confirmMemberRetired({trusted:true})` 手工做绿。Host 的 revoked guard 仍存在；本证据说明账本退休/租约未完成，不声称绕过该 guard 成功执行文件写入。
- **SDK 初始化失败 F5**：在另一 fixture 中使用安装版 `dsh-scope.createScope` 与真实 `ctx.serial('agent/created', ...)`，按 SDK 生命周期初始化隔离 child；captain 创建成功，但 persistent engineer scale 返回 `TEAM_SCALE_PARTIAL`。此 fixture 的 provider/lifecycle 仍为隔离端点，并非真实 LLM 或完整 SubagentRuntime 启动；它额外执行了普通 stub 未执行的 SDK 串行初始化和生产 admission guard。

### 8.4 Client 复核范围

- 原 client 行为测试保留：按 Session registry/controller 隔离、摘要拟权限与已授权分离、精确 start 信封、跨 Session 响应拒绝、双点/uncertain 不重放、关闭/切换只停止当前视图轮询。
- 本轮独立新增纯 controller 单位场景：迟到的 pre-start GET 不能覆盖较新的 start 响应；close/dispose 不提交 project.stop。
- 本轮独立新增 command 单位场景：尚未 mounted、命令完成前已切到其他 Session、不存在 store 的 openTab 抛错均不会打开其他 Session；当前 mounted Session 的成功命令只开 `autodev-team` 并传精确 sessionId。源码的读取 mounted 与 openTab 在同一同步回调，且捕获未 mint store 的错误。
- 这些是 bundle controller/event 单位及源码证据，无 DOM/renderer/截图；**真实右栏、owner 真实点击、真实模型、GitHub/远端、安装态 reload、活跃 profile job 仍未验**。未使用任一旧/新 GUI URL 代替证据，未起替代服务。

### 8.5 实际命令与 hash

安装包实读 `@deepseek-ai/dsh-desktop-runtime@0.2.2-rc.5`；Node24 `v24.21.0`；实际 Electron `44.7.0`、内嵌 Node `24.21.0`。插件 `0.1.0`，当前基线 HEAD `eb763c2d434156a7a007f19c4fbfab4978db9714`，未提交的生产变更来自既有实现任务，本轮不改。

| 命令 | 当前计数 | exit / 时长 | 新日志 |
| --- | --- | --- | --- |
| `<node24> --test 'test/*.test.js'` | **236 tests / 191 pass / 0 fail / 45 skip** | **0 / 141.196s** | `<TEMP>/autodev-t45-node.log` |
| `<DSH_EXE> --test test/integration.test.js test/session-integration.test.js`，显式 `AUTODEV_DSH_ROOT=<installed DSH>`、`AUTODEV_TEST_NODE=<node24>`、`ELECTRON_RUN_AS_NODE=1` | **66 tests / 64 pass / 2 fail / 0 skip** | **1 / 168.200s** | `<TEMP>/autodev-t45-session-reverification.log` |

实际调用均在本插件仓库工作目录进行；Node stdout/stderr 经 Tee-Object 留存并退出 `$LASTEXITCODE`；Electron 使用合同命令，留存后将非零 `$verifyExit` 抛为失败。旧 integration **44/44** 全通过；session integration **22/20/2/0 skip**，失败位置为 `session-integration.test.js:507`（F4）与 `:594`（F5）。普通 Node 的45项 skip 包含上述 ASAR 场景，不能证明动态能力已通过。

完整可复跑信封（路径按隐私规则占位）：

```powershell
Set-Location '<repo>'
& '<node24>' --test 'test/*.test.js' 2>&1 | Tee-Object -FilePath (Join-Path $env:TEMP 'autodev-t45-node.log')
$nodeExit = $LASTEXITCODE
$env:AUTODEV_DSH_ROOT='<installed DSH>'
$env:AUTODEV_TEST_NODE='<node24>'
$env:ELECTRON_RUN_AS_NODE='1'
& '<DSH_EXE>' --test test/integration.test.js test/session-integration.test.js 2>&1 | Tee-Object -FilePath (Join-Path $env:TEMP 'autodev-t45-session-reverification.log')
$verifyExit=$LASTEXITCODE
if ($verifyExit -ne 0) { throw "Actual DSH tests failed with exit code $verifyExit" }
```

原有迁移/冷恢复、旧 attempt fence、命令 exit0/7、后台 handle、停止后的 unknown evidence、Git hook 内容漂移与全部既有断言保持并通过。当前失败属于新增独立动态场景，不能用实现侧 `team-members.test.js` 中人工 `confirmMemberRetired({trusted:true})` 的通过替代。

取证 SHA256（完整内容 hash）：

| 文件 | SHA256 |
| --- | --- |
| `src/core/control.js` | `700E36F14FC3F0ECA28341924A1F147844B662CC87004D6D532FCA7058826384` |
| `src/core/ledger.js` | `35D0FD241D9FB8FA56A0D120752DCC7DD76AAF7EFD98ABF9C17521764501C43C` |
| `src/core/scheduler.js` | `ABB453CE533BFB52F87657B2BB48EE5FA7323254D81C6257BBD92E0AE043338C` |
| `src/host/subagents.js` | `2A062B9409461048BEEAF1BBC5379482DA282CFDB7739DA1CA2AC62ACC1E12A8` |
| `src/host/tools.js` | `DC55FB6726913C98139B1F04639CAFA6F68067A6138D08E0DA70BD406EA2C2E5` |
| `src/host/routes.js` | `CDD884740683ECCB54114C18700563FB1BEF7276E13FB6F9CDFEA0D96155EF73` |
| `src/index.js` | `00BB016C7CBB9DF969625536CC452161FF403982DBE6B54EF49AAECB11F9FF57` |
| `src/client/bundle.js` | `FF97577E8319794185845425B49D8892F4410654CAE324DBAA7AB17C1BE21C72` |
| `package.json` | `1E54A30F7504AD0ED512A2BC9652870166C623317A570C375963BC655B4B0210` |
| `test/integration.test.js`（本轮未改） | `FAE3497BCD8556996A1C8F7A51C201323B2258EA47849741D7767180110E7A25` |
| `test/session-integration.test.js` | `13B8821772CA63F60B7CDFAEEA532967356263D057099A0FF8A01B3A3F428F0F` |

### 8.6 新阻断发现（需原实现者返修）

**F4 — verified quiescence 未结算动态退休（high）**

- 位置：[control.js:1572](../src/core/control.js#L1572)、[subagents.js:825](../src/host/subagents.js#L825)、[index.js:257](../src/index.js#L257)、[ledger.js:2134](../src/core/ledger.js#L2134)。
- 复现：[独立测试](../test/session-integration.test.js) 的 `busy retirement ... actual host quiescence`：pending 后调用真实适配器取得可信 receipt，scheduler 再处理，`retireState` 仍 pending、旧 lease 未失效；旧 attempt 和历史保留。
- 原因：retire 控制只 stopMember；quiescent 通知仅触发 scheduler.tick，没有将可信 receipt 连接到退休结算/旧代次撤销与资源回收。不能用测试手工调用内部 `trusted:true` 代替产品链。
- 要求：受控 handoff→stop→真实 quiescence 验证→退休结算，保留历史、释放资源并 fence 旧 attempt；仅 requested 时不可假退休。新增场景必须在产品链下通过，保留 revoked guard。

**F5 — persistent child 在 SDK serial 初始化时 admission 失败（blocker）**

- 位置：[subagents.js:647](../src/host/subagents.js#L647)、[subagents.js:320](../src/host/subagents.js#L320)、[ledger.js:2134](../src/core/ledger.js#L2134)。
- 复现：[独立测试](../test/session-integration.test.js) 的 `persistent scale survives ... serial agent-created initialization`：captain 正常启动，engineer 的真实 scoped-tools/serial agent-created 初始化导致 scale `TEAM_SCALE_PARTIAL`，未得到可派工作的持续成员；普通 lifecycle stub 只返回 childId 的路径曾通过。
- 实际内部错误：`INVALID_INPUT: id must use letters, digits, dots, hyphens or underscores (max 80)`。原因核对：persistent reservation 明确设 `attemptId:null`，SDK 串行初始化仍在 `onAgentCreated` 调用 [bindExecutionSession:2117](../src/core/ledger.js#L2117)，非 captain 的 `requireAttempt(projectId,null)` 即失败；之后才在 startActivation 返回后写 persistent binding，晚于真实初始化。此外 reservation 未带 runId，idle 成员与 task attempt 的 admission 语义也需一起校正；后者为源码观察，不冒充本轮第二个实际异常。
- 要求：按安装版 SDK 生命周期建立真实的 pending/persistent idle 身份与正确 runId/lease；允许受限 idle 初始化而不赋予任务写权限，之后绑定 task attempt 并可原上下文续接。不得关闭串行初始化、跳过 guard 或用普通 stub 成功代替修复。

### 8.7 范围与证据约束

本轮实际只写独立 session integration 与本报告；未修改 src、实现测试、package、旧 integration 字节或 t41 历史。未安装 profile、未启用替代服务、未触 App/凭据/远端。无需用户再次确认既已批准的产品范围；本次 failed 交原实现者返修，不由验收者自修自批。

---

## 9. t47 round 3 独立复验（2026-12-07）

任务 t47；attempt `efd7e046-20fe-4a69-9d86-82210127f1f6`；reviewer-sol。本节追加于既有 t41/t45 全文之后，不修改历史裁决或旧日志。本轮仍只修改独立 session integration 与本报告；生产源码和实现测试只读。

### 9.1 当前结论与已关闭部分

**failed / needs_revision**。t46 确实关闭了 t45 的基础失败路径，但未满足当前身份/attempt 的完整退休边界，以及多 root 环境中的实际持续任务投递。新增失败均限于原需求和 t47 明确要求的风险。

- **F1/F2/F3 保持关闭**：持久 requestId 幂等、跨 Session、await 后与最终事务的旧草案拒绝、dispatch 与草案能力子集、合法同版启动仍通过；原断言均保留。
- **F4 基础链通过**：busy retirement 先 pending；真实 `host.awaitQuiescence` 经过隔离 drain 才完成产品结算；旧 attempt revoked、旧 ledger lease `STALE_ATTEMPT`，task 返回 pending、历史保留。增加文件资源竞争测试，确认请求/等待期间一直 `FILE_BUSY`，只有 drain 确认后才可重新派工。未用 `trusted:true` 或单独 ledger helper 做正向证明。
- **F4 负向部分通过**：`trusted:true` 伪造 helper 入参被拒；旧 run 回执被拒；伪造 quiescent 事件不结算；receipt 的复制对象不具备 host WeakSet provenance；重复 host quiescence 不会派工已退休成员，原 attempt 历史保留。任务返回 pending 后，live spare 自动接手属于正常行为，测试据真实 scheduler 行为核对原成员/原 attempt 历史，不假设所有任务永远只有一次 attempt。
- **F5 基础链关闭，单 root 的完整持续链通过**：安装版 `dsh-scope.createScope`、真实 `ctx.serial('agent/created')` 和 `NativeToolExecutor` 下，captain、engineer、reviewer 首步写入均被 guard 拒绝；engineer/reviewer idle 无 task 时不能写/提交 review。随后 implementation→review→repair→review 四次真实 scheduler dispatch 复用原两个 child Session，4个唯一 attempt、各自正确 runId/generation、4次向同 owner 的 sendMessage；active engineer 作用域内写入2次成功，active reviewer 仅可读，task 结束后的写入和旧 lease 均拒绝，未新建 activation。
- **独立性历史保持**：原验收者可以续接，但实现参与的历史 Session 即便换 member/current Session 仍 `REVIEWER_NOT_INDEPENDENT`。

### 9.2 尚未关闭的阻断

**F4-R3（high）：同一 Session 前一个 attempt 的迟到 quiescence 可以误退休后一个 attempt。**

- 独立场景：[session-integration.test.js:675](../test/session-integration.test.js#L675)。真实 host 在 previous attempt 时开始等待 drain，回执捕获其 attemptId；等待期间结束 previous、向同一 persistent member 派发 current repair，再请求 current 的退休（pending）。释放旧 drain 后，产品链没有拒绝旧 attempt 回执，而是把 current attempt 撤销、成员改为 retired。日志包含 `receiptAttempt=previous`、`memberState=retired`、`currentAttemptState=revoked`。
- 位置：[subagents.js:873](../src/host/subagents.js#L873) 在 await 前捕获身份；[ledger.js:3713](../src/core/ledger.js#L3713) 只检查该 receipt attempt 存在/属于同 member 和 run，没有要求等于当前退休 attempt；随后批量撤销该成员全部 open attempts。
- 要求：退休意图绑定精确 project/member/session/run/current attempt（含 generation 或等价版本）；await 后重新核实同一身份，旧 attempt 回执不得结算新任务。旧回执应明确 stale，current 保留 pending、资源继续受保护，只有 current 的可信回执才可结算。不得关闭 guard、取消等待或用测试手工改 state 做绿。

**F6（high）：两个主会话在线时 persistent 任务投递丢失 owner 绑定。**

- 独立场景：[session-integration.test.js:769](../test/session-integration.test.js#L769)。保留两个合法 live root；team/project 明确绑定 Session A，engineer serial 初始化成功，派工的真实 `bindPersistentAttempt` 完成后，host deliver 重新全局猜 parent。实际内部 `PARENT_AMBIGUOUS`，scheduler 返回 `DISPATCH_UNCERTAIN`，provider sendMessage 调用0次。测试仅在 fixture 包装原 host.deliver 记录并重新抛出原错误，未替换其行为。
- 位置：[subagents.js:820](../src/host/subagents.js#L820) 调用无参数 `resolveParent()`，而不是从受信 project/binding 得到精确 owner；开始 team/scale 时已有的 `project.sessionId` 未沿投递链保留。
- 要求：deliver 使用 durable project.sessionId 对应的 exact live root，维持 exact Agent 与多会话隔离；两个 live root 不得导致已正确绑定的团队投递失败或串会话。不能从测试移除第二 root 或切回普通 childId stub 作为修复；单 root 通过已单独标级。

### 9.3 环境、命令与当前内容 hash

安装版 DSH `0.2.2-rc.5`，Electron `44.7.0`、Node `v24.21.0`；基线 HEAD 仍为 `eb763c2d434156a7a007f19c4fbfab4978db9714`。使用与 t45 相同的真实安装根/Node/DSH executable，运行合同的全套命令；日志改为本轮独立名称，不覆盖历史。

| 命令 | 结果 | exit / 时长 | 本轮日志 |
| --- | --- | --- | --- |
| `<node24> --test 'test/*.test.js'` | **241 tests / 192 pass / 0 fail / 49 skip** | **0 / 132.803s** | `<TEMP>/autodev-t47-node.log` |
| 显式 env 的实际 Electron 旧+新 integration | **70 tests / 68 pass / 2 fail / 0 skip** | **1 / 156.438s** | `<TEMP>/autodev-t47-dynamic-reverification.log` |

旧 integration **44/44**，原 t45 session 的22项均通过；新增加4项独立场景中2项通过、2项失败，session 总计 **26/24 pass/2 fail**。失败为上述 F4-R3 与 F6（测试:675、:769）。Node 的49项 skip 含两项真实失败场景，不能据此放行。原 schema迁移、冷恢复、证据/命令/后台 handle/停止unknown/权限回归全部保留且通过。语法检查与 in-scope diff --check 通过，生产及独立 fixture hash 前后稳定，报告个人路径扫描无匹配。

执行信封与 §8.5 相同，Node 增加 Tee-Object 到新日志并保持 `$LASTEXITCODE`；Electron 明确设置三个 env 后运行 `--test test/integration.test.js test/session-integration.test.js`，非零退出由 `$verifyExit` 抛错。路径按隐私规则沿用 `<repo>`、`<node24>`、`<DSH_EXE>`、`<installed DSH>`，没有读取或变更 profile。

| 当前文件 | SHA256 |
| --- | --- |
| `src/core/control.js` | `1E6C5042D1232DC677AF3230D35E7C4158374F46D1BAE22B1D79BED96F27C3B7` |
| `src/core/ledger.js` | `EA1B3813251C882C790498429AE13D6EFD2D0C1310E8603161C6D729D278AF3C` |
| `src/host/subagents.js` | `092A1F6206A9ADC36B4404B121BE19D7767F93363657EEE3CFA12EB5776512CA` |
| `src/core/scheduler.js`（未变） | `ABB453CE533BFB52F87657B2BB48EE5FA7323254D81C6257BBD92E0AE043338C` |
| `src/index.js`（未变） | `00BB016C7CBB9DF969625536CC452161FF403982DBE6B54EF49AAECB11F9FF57` |
| `test/integration.test.js`（未变） | `FAE3497BCD8556996A1C8F7A51C201323B2258EA47849741D7767180110E7A25` |
| `test/session-integration.test.js` | `E3BC09B968BDFE18DE298771B3CF770318DD2CCCFB669F25B2AD96F71B083FF1` |

Client bundle/package/tools/routes 内容 hash 与 §8.5 对应值相同。上述生产内容为 t46 提供，本轮只读；未触生产/实现测试、profile、App、凭据或真实 GitHub。

### 9.4 证据分级与未验边界

本轮 SDK 场景使用实际安装版 Context、ToolsService、Scope、serial dispatch、NativeToolExecutor，以及真实插件核心/host/scheduler；provider/lifecycle 与模型工具 body 为有据隔离端点，native write body 只计数不写业务文件。不是完整 SubagentRuntime/真实 LLM 工作成功，也不是浏览器验收。

单 root 的持续任务通过不覆盖 F6 的两个 root 失败。Node 跳过 ASAR 的零失败不覆盖实际 Electron 失败。旧首步 guard、冷恢复、旧 attempt 拒绝与 Client 单位场景均保留。真实右栏、owner 点击、真实模型、GitHub/远端、安装态 reload、活跃 profile job 仍未验；无替代服务、无模拟页面截图。后续由原实现者返修，不由验收者自修自批。

---

## 10. 用户授权 t47 attempt 2：t48 两项针对性修复复验（2026-12-07）

Attempt `4e282794-0b14-4083-98d1-e3bddb405bcd`；reviewer-sol，未参与生产实现。用户明确授权继续 F4-R3/F6 针对性修复后复验；本轮读取 amend 后的最新合同，保留原 t42→t47 依赖关系，t48 为已完成交付。上文 t41/t45/t47 attempt1 的原失败裁决、§9全文及旧日志保留；本轮另用 attempt2 日志，不以新结果重写旧失败。

### 10.1 验收结论

**pass（当前内容的代码/SDK隔离 provider 复验通过）**。F4-R3/F6 均独立关闭，原全部断言保持并通过；没有新增未解决发现。限定实际 Electron session integration **26/26 pass / 0 fail / 0 skip / exit0**（2.178s），完整实际 Electron 旧+新 integration **70/70 pass / 0 fail / 0 skip / exit0**。普通 Node 的 ASAR skip 独立列示，未代替 actual 证据。此结论不代表真实浏览器、owner 点击或真实 LLM/GitHub 已验收。

### 10.2 F4-R3 关闭证据与合法回归

- 原 [迟到回执反例](../test/session-integration.test.js#L675) 保留。Host 开始等待 previous attempt 的 drain 后，任务切为同一 persistent Session 的 current repair；current 请求退休 pending。旧 drain 返回明确 `STALE_ATTEMPT`，没有返回可验证 receipt，current 仍 `pending/active`。
- 本轮只加强原反例：current 的同文件 contender 仍 `FILE_BUSY`，证明旧回执未释放 current 资源；随后调用真实 `host.awaitQuiescence`，其专属回执的 attemptId 恰为 current，WeakSet 验证通过，产品链结算 current retired/revoked，previous 保留 completed，文件锁释放。重复 current quiescence 不增加 attempt、保持历史。
- 源码核对：[awaitQuiescence](../src/host/subagents.js#L888) 在 await 前记录 attempt/run/generation，返回后比较同一 binding，变化即 `STALE_ATTEMPT`，发生在 WeakSet 接纳及 ledger 结算之前；[ledger 最终结算](../src/core/ledger.js#L3713) 再要求 receipt.attemptId 与 member.currentAttemptId 精确一致。null 不能通配 current active attempt。
- 原合法 busy 退休、stop-request 仍 pending、drain 前锁仍受保护、drain 后旧 lease 失效、伪造 trusted flag、复制 receipt 不具 provenance、旧 run 拒绝及重复历史保留场景全部保留。正向证明始终走真实 host/ledger 产品链，未调用 `confirmMemberRetired({trusted:true})` 手工做绿。

### 10.3 F6 关闭证据与 owner/idle 回归

- 原 [两个合法 live root 场景](../test/session-integration.test.js) 保留第二 root：engineer 经安装版 Scope/serial 初始化后，真实 scheduler 派工成功，sendMessage 次数=1，sender 严格为 Session A 的 exact root，target 严格为该 engineer child，未向 rootB 投递。
- 本轮加强原场景：另一个未派任务的 persistent engineer 通过 captain 控制链合法 idle 退休，currentAttemptId=null、无 attempt 历史。随后令 owning root 的 `agents.get` 不可取得，而 rootB 仍 live；真实 host deliver 返回 `PARENT_UNAVAILABLE`，sendMessage 计数仍为1，无回退。
- 源码核对：[resolvePersistentOwner/resolveBindingParent](../src/host/subagents.js#L402) 只从受信 ledger project.sessionId 查 exact live root，缺失或实际为 subagent 均拒绝；[deliver](../src/host/subagents.js#L842)、[interrupt fallback](../src/host/subagents.js#L875)、[drain fallback](../src/host/subagents.js#L917) 共用此解析。真实 SDK 返回 activation.dispose 时，停止/等待仍使用已绑定的精确 activation disposer，无全局 stop。
- 单 root 的 Scope/serial/NativeToolExecutor 四次 implementation→review→repair→review、同原工程师/原验收者 Session、run/generation、首步/idle/task后拒写、active engineer作用域内写、reviewer只读与历史不可自审场景全部保留，未改为只返回 childId 的普通 stub。

### 10.4 当前字节、命令与新日志

基线 HEAD 仍为 `eb763c2d434156a7a007f19c4fbfab4978db9714`。实际 DSH `0.2.2-rc.5`、Electron `44.7.0`、内嵌/测试 Node `24.21.0`。本轮仅增强独立 session integration 的上述两个既有场景，并追加本节；没有修改生产/实现测试或旧 integration。

| 命令 | 本轮完整结果 | exit / 时长 | 新日志 |
| --- | --- | --- | --- |
| Node24 全套 `--test 'test/*.test.js'` | **244 tests / 195 pass / 0 fail / 49 ASAR skip** | **0 / 151.156s** | `<TEMP>/autodev-t47-attempt2-node.log` |
| 显式三个 env 的实际 Electron 旧+新 integration | **70 tests / 70 pass / 0 fail / 0 skip** | **0 / 174.923s** | `<TEMP>/autodev-t47-attempt2-reverification.log` |

限定场景另存 `<TEMP>/autodev-t47-attempt2-targeted.log`。旧 integration **44/44**、session **26/26** 均通过。原 F1/F2/F3、exact root 与跨 Session、两 workspace/同目录租约、digest/版本/双点/漂移/unknown、schema迁移/冷恢复、命令exit0/7/后台handle/停止unknown、commit树/Git hook漂移与权限回归全部保留通过。

范围复核：源码/fixture SHA256 在验证前后稳定，语法及 scoped diff --check 通过；报告个人路径扫描无匹配。历史报告前缀按原 SHA256 `92033A7C84AB427B0BB78C90F02C42AFA54C57E92C3C480BBC68E9CB2BCE177A` 逐字节验证保持，未修改 §9 或旧失败日志。

```powershell
Set-Location '<repo>'
& '<node24>' --test 'test/*.test.js' 2>&1 | Tee-Object -FilePath (Join-Path $env:TEMP 'autodev-t47-attempt2-node.log')
$nodeExit=$LASTEXITCODE
$env:AUTODEV_DSH_ROOT='<installed DSH>'
$env:AUTODEV_TEST_NODE='<node24>'
$env:ELECTRON_RUN_AS_NODE='1'
& '<DSH_EXE>' --test test/integration.test.js test/session-integration.test.js 2>&1 | Tee-Object -FilePath (Join-Path $env:TEMP 'autodev-t47-attempt2-reverification.log')
$verifyExit=$LASTEXITCODE
if ($verifyExit -ne 0) { throw "Actual DSH tests failed with exit code $verifyExit" }
```

| 当前文件 | SHA256 |
| --- | --- |
| `src/core/control.js` | `1E6C5042D1232DC677AF3230D35E7C4158374F46D1BAE22B1D79BED96F27C3B7` |
| `src/core/ledger.js` | `B5541148FBC01682A94FD846978977F08E7D32B71BEF9B840394A444BA886D41` |
| `src/host/subagents.js` | `BD460702B690D5F6CB0BBF4F73580E22EBF7B6AACFCE5381438A10BA5BBA49F1` |
| `src/core/scheduler.js` | `ABB453CE533BFB52F87657B2BB48EE5FA7323254D81C6257BBD92E0AE043338C` |
| `src/index.js` | `00BB016C7CBB9DF969625536CC452161FF403982DBE6B54EF49AAECB11F9FF57` |
| `test/integration.test.js`（本轮未变） | `FAE3497BCD8556996A1C8F7A51C201323B2258EA47849741D7767180110E7A25` |
| `test/session-integration.test.js` | `41B85702B29098AD37F6B93A1A8976B04DA41AB68CA81117BB64356955DE9A00` |

Client/package/tools/routes hash 与 §8.5 对应值相同；生产字节来自 t48，本轮只读核实。

### 10.5 证据层级和剩余未验

本轮证明范围为真实插件核心/SDK 与隔离 provider/lifecycle/native body 的组合行为；native write body 仅计数，未执行业务文件写入。不是完整真实 LLM 执行或浏览器端到端。真实右栏渲染、owner 实际点击、真实模型、GitHub/远端、安装 reload、活跃 profile job 仍独立未验。未安装 profile、未启替代服务、未触 App/凭据/GitHub，未产生假截图。本轮复验结论只覆盖指定当前内容；正式 t42 审查和后续交付仍按原链执行。

