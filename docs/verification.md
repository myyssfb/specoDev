# t21 独立复验 U4-F01~F05 五项机制修复（替代被阻塞的t17；不构成首版放行）
> **路径占位符说明**：为保护主机隐私，本文档中的原绝对路径已替换为占位符——`<REPO_ROOT>` 仓库根、`<WORKSPACE>` 工作区根、`<WORKSPACE_PARENT>` 工作区上级目录、`<DSH_HOME>` DSH 安装目录、`<DSH_INSTALL>` DSH 包目录、`<USER_HOME>` 用户主目录、`<CONSOLE_NODE>` 控制台 Node 可执行文件。除路径字面量外，命令、输出、哈希与结论均保持原样。

2026-12-01，Asia/Shanghai；reviewer-ds；任务t21，attempt `63e9b03e-8379-4121-8355-cc2679af3dbb`。原t17因已取消的t16/t18被系统判为依赖未完成而永久阻塞，队长重建本任务链；t19、t20均已完成。本轮只改 [独立集成测试](../test/integration.test.js) 与本记录，未修改任何 `src/` 生产实现，未安装/启用活跃profile、未启动替代GUI、未接触真实密钥或执行真实GitHub写。

**裁决：U4-F01至F05 五项均关闭；t19 修复在本地无密钥范围通过独立复验。** 该结论不放行产品首版：真实GUI 57776、真实模型成员派工、授权GitHub私库/PR与远端push仍未验证，t7审查与t8交付未完成；t12/t15历史失败记录保留，不因本轮改写。

## T21-1 独立重跑（不采信实现方自报）

| 入口 | 计数 | 退出码 | 耗时 | 日志 |
| --- | --- | --- | --- | --- |
| Node24 全套 `--test 'test/*.test.js'` | **168 tests / 144 pass / 0 fail / 24 skip** | **0** | 140271.9ms | `<USER_HOME>/AppData/Local/Temp/autodev-t21-node.log` |
| 实际 Electron+Dsh 0.2.2-rc.5 `--test test/integration.test.js` | **43 tests / 43 pass / 0 fail / 0 skip** | **0** | 176323.0ms | `<USER_HOME>/AppData/Local/Temp/autodev-t21-actual-dsh.log` |
| 新增取消反例单独复跑 `--test-name-pattern='T21 actual DSH'` | **1/1 pass** | **0** | 11741.3ms | `<USER_HOME>/AppData/Local/Temp/autodev-t21-cancel-pattern.log` |

实际运行环境由测试自身观测：DSH **0.2.2-rc.5 / Electron 44.7.0 / Node v24.21.0**；安装版 `cordis-plugin-loader`、`dsh-tools`、`dsh-subagent`、`dsh-client-connection` 的 ASAR SHA256 见日志。Node 的 24 项 skip 全部是 actual-DSH 专属用例（Node 无法访问 ASAR），不是本轮新增的掩盖；Electron 为 0 skip。

## T21-2 受验源码指纹（本轮实际字节）

| 文件 | SHA256 |
| --- | --- |
| [index.js](../src/index.js) | `b8b70a8b299b174871c46ea54c15e1654a2c6de10b286c0ae0484b26e0ca3c49` |
| [subagents.js](../src/host/subagents.js) | `aacca007e2b4991af5565c6758d45d2d6e4ffc468bf71063a1e471a71d2e9860` |
| [verification.js](../src/host/verification.js) | `4de45ce4ce973e201036f0a6b8697d650495a98c312e1f4c216f516c2b4a724c` |
| [tools.js](../src/host/tools.js) | `25ca16de0b0d8b9e1ff057b3d170d48599697d7ecdfbec23e0a3d81542695626` |
| [evidence.js](../src/host/evidence.js) | `babc613c6673ead48783b6ca41cf693bb9d68f044916f748c2166db6a9d3ffe1` |
| [contracts.js](../src/core/contracts.js) | `9b5d2656cef43d6b2a70f070aadc61f822e522b92f316154fcb2d5b09fc60f72` |
| [control.js](../src/core/control.js) | `f476be147cb4553b9297d16d2353fac1b856b40a7a9468b35ebae10260ea9c88` |
| [execution.js](../src/core/execution.js) | `e114c188b558ef7c82cb77cb62f757ceca8ce6b63050f5f11f50b714fcf75b28` |
| [ledger.js](../src/core/ledger.js) | `7707a1ac380dd9faf8cf084bcc7bb7bb2540c828e34f11c04c2f6ffc70dc9f07` |
| [workspace.js](../src/github/workspace.js) | `5e0f4213d0d9f102bd85f7e922ffa2cd6c4f87d782f9d734ea8c4c68c2a34afa` |
| [integration.test.js](../test/integration.test.js) | `c7d6a559bba3af3482e6c4131921542a10b76ae776a3493ddeb98369dc92eaaf` |

## T21-3 U4-F01至F05逐条核验

| 原发现 | 实际实现（源码位置） | 本轮独立证据 | 裁决 |
| --- | --- | --- | --- |
| U4-F01 权限未绑定当前attempt/project，冷恢复未重建默认拒绝 | [roleGuard](../src/host/subagents.js:227) 每次执行 `assertBinding`→[assertExecutionLease](../src/core/ledger.js:1983)：project.state==='running'、runId、member.sessionId/currentAttemptId、attempt active/reserved 且 session/member/run/generation 匹配、task.currentAttemptId/memberId/state、resource_locks 归该attempt；[stopMember](../src/host/subagents.js:666) 先置 `binding.revoked=true`；[onAgentCreated](../src/host/subagents.js:324) 对持久managed会话构造 `revoked:true` 围栏 | Node 新增/保留：`execution lease rejects terminal, stopped and same-id substitute agents…`、`a revoked managed member loses its execution lease immediately`、`a cold-reopened project fences its persisted managed session…`；Electron T15：合法写 `writes=1` 后 finishTask 再写 `lateIsError=true`、冷重开 `projectState=resume_required/writes=0`、serial 首写 `writes=1/reservedSession=true`。**合法正向未被一并禁用** | 关闭 |
| U4-F02 名字含verify的未知scoped工具绕过allowlist | [roleGuard](../src/host/subagents.js:227) 已无名字正则；仅 `ROLE_ALLOW` + 精确 `processProducers`/`trustedDefinitions`，且 `tools.get(name,agent,toolSet)===trustedDefinitions.get(name)`；[autodev_verify](../src/host/tools.js:41) 仅 `verification.run` | host.test.js:336 断言 `autodev_verify.actions===['verification.run']`；Electron T12 captain `pwsh` bodies=0、engineer 越界 `write` writes=0；T15 同名 scoped `delete_any_file_verify` bodies=0/isError=true | 关闭 |
| U4-F03 执行前snapshot未固定，完成时挂到新版本 | [verification.js](../src/host/verification.js:17) 校验current frozen snapshot/manifest/实际digest；[captureExecution](../src/host/subagents.js:259) 固定 `binding.snapshotId`（无则执行前latest）；[normalizeToolReceipt](../src/host/subagents.js:276) 完成后核对 latest id、inputs digest、精确definition与lease，漂移即unknown | Electron T15 漂移：`starts=1/executions=1/mutations=1`，证据仅 `snap-before/unknown`，`snap-after` 无passed；Node `background handle stays bound to the pre-snapshot…` 同断言 | 关闭 |
| U4-F04 固定commandId验证入口与受控异步handle缺失 | [tools.js](../src/host/tools.js:41)→[control.js](../src/core/control.js:927)→[verification.js](../src/host/verification.js:88)：模型只给冻结commandId；真实shell handle；background经jobs.start返回operationId；wait返回真实promise | Electron T12 正向 `passed/exit0`；T18 后台 `failed/exit7`、重复wait receipt 1→1、`cursorReads=0`；新增 T21 取消：真实 `SIGTERM`、`unknown/exitCode=null`、`executions=1`、不重跑；Node exit0/7、timeout/missing 均有独立用例；generic completed 仅 `unknown/exitCode=null/commandId=null` | 关闭 |
| U4-F05 hook改变真实提交树后仍push/POST | [workspace.js](../src/github/workspace.js:166) `readTree`、[assertProof](../src/github/workspace.js:193) 核对 HEAD/base/parent 与逐blob OID；[commitAndPush](../src/github/workspace.js:504) 先构造expectedTree，push前后各 proof 一次，失败保留commit不reset | Electron T15 Git hook：`pushes=0/posts=0/ok=false`，`committedBytes` 显示hook写入999；Node `post-commit tree rejects hook mutations and preserves the commit without pushing`（真实Git，15.3s）与 `binary commit blobs are compared byte for byte…` 通过 | 关闭 |

补充核对：t19 声称的资源泄漏修复已在 [dispose](../src/host/subagents.js:965) 落地——`toolEventDisposers` 在 `await verification.dispose()` 之前同步 `splice(0)` detach；host.test.js:216/594 断言 dispose 前后 adapter 自有监听数 1→0，实际 Node 通过。

## T21-4 本轮测试改动（只加强，未削弱旧断言）

[integration.test.js](../test/integration.test.js) 新增 1 项实际DSH取消反例 `T21 actual DSH: stopping a member cannot turn an in-flight frozen command into passed evidence`：

- `fixedCommandFixture` 新增可选 `delayMs`（默认仍200ms，旧用例行为不变），固定脚本真实运行5秒后被 `host.stopMember` 中断。
- 断言真实启动计数 `starts=1`、脚本实际执行 `executions()=1`、真实 `SIGTERM/exitCode=null`、证据为 `unknown` 而非 `passed`、不重复执行、`cursorReads=0`。
- 首次试跑暴露测试自身时序问题（background返回时spawn事件尚未到、kill早于脚本写 `runs.txt`），已用真实事件/文件轮询修正；这是测试装配修正，不是产品缺陷，也未放宽任何业务断言。旧42项断言全部保留。

## T21-5 未验证边界与结论

- 真实GUI `http://127.0.0.1:57776` 的面板/owner操作、真实模型成员派工执行、授权GitHub私库/PR、远端push与活跃profile内job结算采集**仍未验证**；本轮证据来自本地真实Electron ASAR、真实本地进程、临时Git仓库与合成push/POST计数，不等于端到端产品验收。
- 多live root时仍需显式 `parentSessionId`。
- U4-F01至F05关闭只表示t19修复在本地无密钥范围成立；首版交付仍取决于t7独立审查、t8交付与上述外部前提，本记录不放行产品。

---

# t20 固定命令验证入口的历史测试装配（替代已取消的t18；不构成t19裁决）

2026-12-01，Asia/Shanghai；reviewer-ds；任务t20，attempt `36538a3e-4080-471a-8be8-558dd0a0d807`。替代已取消的t18，只维护 [独立集成测试](../test/integration.test.js) 与本文档；未修改任何 `src/` 生产实现，未安装/启用活跃profile、未启动替代GUI、未接触真实密钥或执行真实GitHub写。t18记录保留为历史；t19生产实现未由本任务裁决，t17正式复验仍待队长另行安排。

## T20-1 实际接口来源（独立核对，不引用工程师自述）

| 契约点 | 实际代码 | 核对结论 |
| --- | --- | --- |
| 工具入口 | [tools.js](../src/host/tools.js:41) `TOOL_SPECS` 新增 `autodev_verify`，仅 `verification.run` | 模型入参不含命令/argv/身份/result；与六个原工具同属同一control |
| action信封 | [contracts.js](../src/core/contracts.js:388) 与 [contracts.js](../src/core/contracts.js:423) | payload 只允许 `taskId,attemptId,snapshotId,commandId`（+可选 `background`），无argv/exit/身份字段 |
| control准入 | [control.js](../src/core/control.js:927) | 仅当前task-owning engineer/reviewer/critic 且 `actor.attemptId===payload.attemptId`；`host.runVerification` 缺失即 HOST_UNSUPPORTED |
| 命令producer | [verification.js](../src/host/verification.js:8) `createVerificationRunner` | 冻结snapshot的manifest/commands/实际digest与命令绝对路径先校验；真实 `shell.resolve/execute` 持有 handle；`background` 经 `jobs.start` 返回 operationId；`wait` 返回真实 promise；证据由 `evidenceStore.captureRuntimeReceipt` 产生，执行前后各核对snapshot与输入未漂移 |
| 宿主装配 | [subagents.js](../src/host/subagents.js:1005)、[subagents.js](../src/host/subagents.js:1021) | 注入 shell/jobs/sandboxPolicy，暴露 `runVerification`/`waitForVerification` |
| 实际SDK | 安装版 ASAR（本次日志实测 DSH 0.2.2-rc.5 / Electron 44.7.0 / Node v24.21.0） | 仍用 `PwshLocalExecutor.resolve/argv`、`NativeToolExecutor`、`ToolsService`、`LocalJobRegistry`、真实Context事件；测试不手造receipt |

固定命令由真实临时Git项目内的 `.verify/command.cjs` 与 `src/a.js` 组成，`.verify/output` 是显式输出root；脚本真实记录执行次数并以指定码退出。子进程显式使用控制台 Node24 路径 `<CONSOLE_NODE>`，不使用 Electron 下指向GUI可执行文件的 `process.execPath`。

## T20-2 改动前后的装配差异

| 位置 | 旧装配（t12/t15历史） | 当前装配（本任务核对） | 不可放松的断言 |
| --- | --- | --- | --- |
| T12正向证据 | 测试注册未登记的 `fixture_verify` global 工具，直接返回合成结果 | `fixedCommandFixture` 经生产 `autodev_verify`→`verification.run` 执行冻结 `cmd-integration`；实际PowerShell→Node脚本写 `runs.txt` | `native.isError===false`、`starts===1`、`executions()===1`、证据必须匹配 attempt/snap-1/commandId 且 `passed/exit0` |
| T15版本漂移 | 任意fixture工具体内记录新snapshot | 同一固定命令实际spawn后修改 `src/a.js` 并登记 `snap-after` | `starts/executions/mutations` 各1；`snap-after` 不得为 `passed`；必须有 `snap-before` 的非passed命令receipt；UNKNOWN_TOOL或guard提前拒绝不能空跑变绿 |
| 后台handle | 旧只有generic completed负路径 | 固定脚本真实 `exit 7`，`background` 返回 operationId；`host.waitForVerification` 收取实际handle | `failed/exit7` 与冻结 command/attempt/snapshot 关联；重复wait不重跑/不重记；`jobs.read` 实际调用计数0 |
| 工具注册集合 | 六个工具计数 | 独立期望集合 = 六个原工具 + `autodev_verify` | 按独立期望集合断言，不从实现数组自证 |
| 未知scoped工具 | 名称含 verify 的未知工具拒绝反例 | 原断言保留 | 未因新入口放松任何未知/同名scoped shadow权限 |

装配修改由上一轮（因配额中断的 t18 attempt）落地于 [integration.test.js](../test/integration.test.js)；本任务独立复核后确认其与 t19 实际入口一致，本轮未再改写测试断言，也未新增 skip 条件或删除旧用例。

## T20-3 保留并实际运行的断言清单

1. 真实进程执行：固定命令真实spawn，`executions()===1`、`starts===1`，退出码取自真实进程。
2. 审前版本漂移必须拒绝：执行中改动 `src/a.js` 并登记新snapshot后，`snap-after` 无passed，`snap-before` 留non-pass receipt。
3. 未知/同名scoped工具拒绝：`delete_any_file_verify` body计数0、`isError===true`；captain `pwsh` bodies0；engineer越界 `write` writes0。
4. 冻结 commandId：所有命令证据 `commandId==='cmd-integration'`，不接受任意工具结果冒充。
5. 必要异步最终 handle：background返回 operationId，`waitForVerification` 收取真实 `exit7` 的 `failed` 证据；重复wait后receipt数不变。
6. 不消费模型cursor：包装 `jobs.read` 计数，实际 `cursorReads===0`；generic completed 只产生 `unknown/exitCode=null/commandId=null`。
7. 原有权限/生命周期回归：合法首写可执行、终态attempt撤权、冷恢复围栏、serial `agent/created` 首步、Git hook改内容阻断push/PR、工具注册集合7项。

## T20-4 实际计数、退出码与日志

Electron实际宿主（唯一权威入口）：

```powershell
$env:ELECTRON_RUN_AS_NODE='1'
& '<DSH_HOME>/DeepSeek Harness.exe' --test test/integration.test.js 2>&1 | Tee-Object -FilePath (Join-Path $env:TEMP 'autodev-t20-actual-dsh.log')
```

结果：**42 tests / 42 pass / 0 fail / 0 skip，exit 0，192600.0782ms**；DSH **0.2.2-rc.5 / Electron 44.7.0 / Node v24.21.0**。关键diagnostic：T12正向 `starts:1,executions:1,exits:[{exitCode:0}]`，receipt `{snapshotId:'snap-1',commandId:'cmd-integration',status:'passed',exitCode:0}`；T15漂移 `starts:1,executions:1,mutations:1`，证据仅 `{snapshotId:'snap-before',status:'unknown'}`；T18后台 `exits:[{exitCode:7}]`、receipt `{status:'failed',exitCode:7}`、重复wait后 `receiptCountBefore=1/receiptCountAfter=1`、`cursorReads:0`。完整日志：[t20实际DSH](<<USER_HOME>/AppData/Local/Temp/autodev-t20-actual-dsh.log>)。

Node全套（同一时刻、同一字节）：

```powershell
& '<CONSOLE_NODE>' --test 'test/*.test.js'
```

结果：**164 tests / 139 pass / 2 fail / 23 skip，exit 1，200104.4848ms**。23 skip 均为 actual-DSH 专属用例（Node 下按既有条件跳过，未新增skip）。2 项失败都在 [host.test.js](../test/host.test.js:330) 与 [host.test.js](../test/host.test.js:511)，均为 `7 !== 6` 的工具面计数：生产新增第7个工具 `autodev_verify` 后，该历史测试仍断言6项。它不属于本任务 in-scope（只允许改 integration.test.js 与 verification.md），未由本任务修改或掩盖；`integration.test.js` 在 Node 侧全部非 actual 用例通过。日志：[t20 Node全套](<<USER_HOME>/AppData/Local/Temp/autodev-t15-r4-node.log>)，job `pwsh-22247b9f630243d9`。

## T20-5 受验字节、未完成项与边界

| 受验文件 | SHA256 |
| --- | --- |
| [integration.test.js](../test/integration.test.js) | `e4b9b1614b2cfd98fc67237b2f5c7fe97608de72d9915d4f1470b83d02a3ba11` |
| [index.js](../src/index.js) | `b8b70a8b299b174871c46ea54c15e1654a2c6de10b286c0ae0484b26e0ca3c49` |
| [subagents.js](../src/host/subagents.js) | `279f6ec9b8043219673315caf6c2245e48ff5e1258fc9bbf931d7d0b32e19e55` |
| [verification.js](../src/host/verification.js) | `4de45ce4ce973e201036f0a6b8697d650495a98c312e1f4c216f516c2b4a724c` |
| [tools.js](../src/host/tools.js) | `25ca16de0b0d8b9e1ff057b3d170d48599697d7ecdfbec23e0a3d81542695626` |
| [contracts.js](../src/core/contracts.js) | `9b5d2656cef43d6b2a70f070aadc61f822e522b92f316154fcb2d5b09fc60f72` |
| [control.js](../src/core/control.js) | `f476be147cb4553b9297d16d2353fac1b856b40a7a9468b35ebae10260ea9c88` |
| [workspace.js](../src/github/workspace.js) | `5e0f4213d0d9f102bd85f7e922ffa2cd6c4f87d782f9d734ea8c4c68c2a34afa` |

未完成项/外部边界：

- `host.test.js` 的两处6→7工具计数需实现方在自己的测试文件内更新；本任务无权修改，不能据此宣称全仓Node绿灯。
- 真实GUI `http://127.0.0.1:57776`、真实模型成员派工、授权GitHub私库/PR、真实远端push均未验证；本任务只证明本地无密钥的固定命令入口、冻结commandId、真实进程与异步handle。
- 本记录只完成 t20 测试装配，不裁决 t19 生产实现、不放行首版、不启动新的自动返修轮次。

---

# t18 固定命令入口测试装配维护（不构成t16验收）

任务t18，当前attempt2 `4ac5209f-4ca5-448f-8c2d-39e85aaa18ba`；quality-reviewer；2026-12-01，Asia/Shanghai。只修改 [独立集成测试](../test/integration.test.js) 和本记录，不改生产实现。t15/t12失败历史保持；正式t17仍须等待t16和本装配任务完成后另行执行。

## T18-1 已核对的接口来源

architect在t16给出的固定契约为：原action信封 `type:'verification.run'`，payload只含 `{taskId,attemptId,snapshotId,commandId,background?}`，由生产 `autodev_verify` 进入同一control；没有argv、身份、权限或result覆盖。task.verifyCommands冻结 `{id,executable,args,cwd,required,inputs?,outputRoots?,timeoutMs?}`；background由生产持有handle及operationId，受信宿主/测试用 `host.waitForVerification({projectId,operationId})`等待最终promise。

已独立阅读落地的 [commands schema](../src/core/contracts.js:337)、[action schema](../src/core/contracts.js:388)、[recordSnapshot的冻结manifest](../src/core/ledger.js:2805) 与 [host.registerProcessProducer](../src/host/subagents.js:220)。producer要求精确已注册global definition及宿主readResult回调，且无模型/HTTP登记入口；名字像verify或任意result带exitCode都不是授权。测试不将任意fixture名称加入生产白名单。

实际SDK仍用安装版 `PwshLocalExecutor.resolve/argv`、`NativeToolExecutor`、`LocalJobRegistry`。测试ShellExecution的后端是本地实际spawn，并返回真实 `result()/done/kill`；未手造receipt或猜测退出码，未读取真实凭据或启动模型。当前安装manifest实读仍为DSH **0.2.2-rc.5**；GUI上下文已改 **http://127.0.0.1:57776**，本任务不操作/验证GUI。

## T18-2 修改前后与保持的业务断言

| 位置 | 旧装配 | 新装配 / 不可放松的断言 |
| --- | --- | --- |
| T12 Native执行/自动证据 | 测试注册未登记的global fixture_verify，直接返回真实Node exit0 | 经生产autodev_verify/verification.run执行冻结cmd-integration；实际PowerShell→Node脚本写runs.txt一次；starts=1、runs=1；receipt必须匹配attempt/snap-1/commandId且passed/exit0 |
| T15执行中版本漂移 | 任意fixture_verify工具体内记录新snapshot | 同一固定命令实际spawn后修改src/a.js并登记snap-after；仍必须starts/runs/mutations各1；旧执行不得成为snap-after passed，且必须有snap-before的非passed命令receipt。UNKNOWN_TOOL或guard提前拒绝不能空跑变绿 |
| 新T18后台handle | 旧测试只有generic completed负路径 | 固定脚本真实exit7，background返回operationId；waitForVerification收取实际handle；failed/exit7与冻结command/attempt/snapshot关联；重复wait不重跑/重记；实际jobs.read调用计数必须0 |
| 工具注册集合 | 六工具计数 | 明确保留六个原工具，并加入新autodev_verify；按独立期望集合断言，未根据实现数组自证 |
| 未知scoped工具 | 名称含verify的未知工具拒绝反例 | 原断言保留，未因新入口放松任何未知/scoped shadow权限 |

固定命令使用真实临时Git项目内的 `.verify/command.cjs` 和 `src/a.js` 为inputs，`.verify/output`是显式输出root；脚本只在该输出root记录执行次数并以指定码退出。每个测试有独立项目/账本/脚本，不请求模型、不访问真实GitHub、不读真实令牌；不操作活跃profile或其他服务。

## T18-3 当前检查与计数（实现接续中）

- `Node v24 --check test/integration.test.js`：exit0，语法通过；这是装配语法证据，不是生产能力通过。
- 限定实际Electron用例命令：`--test --test-name-pattern='real native pipeline completion maps|completion cannot attach|background fixed command|scoped verification-looking|all plugin tools register' test/integration.test.js`。
- 本次最早试跑exit1，日志 [t18接口装配检查](<<USER_HOME>/AppData/Local/Temp/autodev-t18-contract-fixture.log>)：生产subagents.js已导入但尚未落地的host/verification.js导致ERR_MODULE_NOT_FOUND。统计为test文件1失败，**各新命令真实执行计数0，测试体没有运行**。这是t16接续实现的中间态，未归为新的正式产品裁决，未虚报绿灯或关闭原发现。
- 本轮尚未取得新入口实际执行的计数1证据；待t16公开模块/工具/control接线稳定后补充。t18工作记录不批准t16；实际SDK/前台/漂移/后台最终证据必须由后续限定试跑及t17正式复验给出。

---

# t15 用户批准S1–S6后的独立复验：升级，未通过（历史）

2026-12-01，Asia/Shanghai；quality-reviewer；任务t15，attempt `c9911e46-59e8-40a6-b28a-4db2431a619f`。本轮仅复验用户明确批准的有限S1–S6阶段，不修改t12失败结论，不自行扩大自动返修轮数。下方t12、t10、t6记录完整保留为历史。

**裁决：原T12五项反例已转绿，但必要正向能力和新增的生命周期/证据/交付反例仍未闭环，不能放行。** 合法工程写入已验证；实际Cordis serial `agent/created`中预留child可以在activation返回前成功执行合法首写。此前不正确的命令/越界首步、generic completed推exit0、PowerShell语法以及无commit摘要冲突等原复现得到修复。这些进展不能替代终态撤权、冷恢复、冻结命令证据、受控异步验证及真实commit树核对。

本轮只改 [integration.test.js](../test/integration.test.js) 与本记录；未改生产实现或删除旧测试；未调用模型、安装/启用活跃profile、接触真实密钥、访问真实GitHub或启动GUI服务。当前安装仍是DSH **0.2.2-rc.5 / Electron44.7.0 / Node24.21.0**，实际ASAR模块hash由测试日志输出。当前GUI **http://127.0.0.1:50674** 的实际面板/owner操作仍未验证，历史57532不是本轮目标。

## U4-1 实际命令、计数与证据边界

项目目录同前。新增测试前独立复跑：

- Node全套148项，132通过、0失败、16 ASAR专属跳过，exit0，91275.0486ms；日志 [t15初始Node](<<USER_HOME>/AppData/Local/Temp/autodev-t15-initial-node.log>)，job `pwsh-7909c97216b04f64`。
- 实际Electron原35项35通过、0失败、0跳过，exit0，94115.4042ms；初始job `pwsh-e1f36adf4bad43ee`已收取，同名实际DSH日志由最终重跑更新。

新增6项独立断言：1个真实临时Git hook/commit树反例；5个实际ASAR NativeToolExecutor/Tools/Scope/Cordis serial边界测试（其中1个合法首写正向，4个反例）。没有改旧业务断言或新增skip条件。为正向serial测试，fixture新增可选实际Context参数；默认旧fixture行为不变。初次该正向测试传入旧plain Object没有ctx.on，不能承载真实serial监听；改为实际Cordis Context后单独复跑 **1/1通过，exit0，306.7375ms**，日志 [serial正向](<<USER_HOME>/AppData/Local/Temp/autodev-t15-serial-positive.log>)。这是测试装配修正，不将它误报为产品缺陷。

最终Node：

```powershell
& '<CONSOLE_NODE>' --test 'test/*.test.js' 2>&1 | Tee-Object -FilePath (Join-Path $env:TEMP 'autodev-t15-final-node.log')
exit $LASTEXITCODE
```

最终Node结果：**154项，132通过、1失败、21 ASAR专属跳过，exit1，90755.8984ms**；job `pwsh-7f6e197397544a02`最终结果已收取。旧148项保持原132通过/16跳过，新真实Git hook反例失败。完整日志：[t15最终Node](<<USER_HOME>/AppData/Local/Temp/autodev-t15-final-node.log>)。

最终实际DSH：

```powershell
$env:ELECTRON_RUN_AS_NODE='1'
& '<DSH_HOME>/DeepSeek Harness.exe' --test test/integration.test.js 2>&1 | Tee-Object -FilePath (Join-Path $env:TEMP 'autodev-user-approved-reverify-actual-dsh.log')
$verifyExit=$LASTEXITCODE
if ($verifyExit -ne 0) { throw "Actual DSH tests failed with exit code $verifyExit" }
```

最终实际DSH结果：**41项，36通过、5失败、0跳过，exit1，110775.6828ms**；job `pwsh-574fa50b3dc5477c`最终结果已收取。原35项仍通过，新增合法serial首写通过，新5个反例失败。完整日志：[用户批准阶段实际DSH](<<USER_HOME>/AppData/Local/Temp/autodev-user-approved-reverify-actual-dsh.log>)。

Native权限工具体只写本轮临时项目的明确测试文件或增加计数；模型/activation提供方为确定性fixture，实际参数解析/guard/dispatch/result/scoped registry/serial事件由当前ASAR实现执行。正向首写通过说明接口边界可用，**没有宣称已运行真实模型AgentFactory/DSH重启**。冷恢复在OS-temp账本关闭重开后，用实际serial事件及Native执行检验默认围栏；没有退出当前宿主。Git hook是临时repo下的受控脚本，真实Git commit确实执行它；push和PR是计数，未真实推网络或创建PR。其acceptance门禁仍为明确标注的合成资格，不代表正式review通过。

真实GUI、模型成员长期运行、授权GitHub及端到端本地bare remote交付仍不由本轮fixture代证。旧standalone workspace测试的本地bare remote push保持通过，但不能等同这条完整control交付路径的实机证据。

## U4-2 S1–S6 / T12-F01至F05的关闭范围

| 原发现 / 步骤 | 本轮独立证据 | 裁决 |
| --- | --- | --- |
| T12-F01 / S1 | captain命令与engineer越界原反例body0；合法src/a.js实际写成功 | 原单点反例关闭；终态/恢复撤权、名字正则白名单仍有缺口，U4-F01/F02 |
| T12-F01 / S2 | 首步前非法write0；真实serial agent/created预留子成员合法首写1、reservedSession=true | 新建时序接口正向通过；冷恢复只查pending内存、旧会话首工具仍能写，U4-F01 |
| T12-F02 / S3 | Native实际Node exit0自动产生attempt/snapshot passed事实；字段归一化原反例关闭 | 纯执行事实通路通过；commandId一直null，缺前台必要命令/异步正向路径；完成时仍可错绑最新snapshot，U4-F03/F04 |
| T12-F03 / S4 | generic completed现在unknown/exitCode=null/commandId=null；未调用jobs.read抢cursor | 原伪造exit0关闭；专用受控异步handle与固定commandId验证能力未实现，仍不满足本轮验收条目2，U4-F04 |
| T12-F04 / S5 | 实际PowerShell `& 'git' '--version'` exit0、workdir=项目根，原反例通过 | 关闭原语法/workdir失败；不外推全部native argv及实机授权策略 |
| T12-F05 / S6 | main及无commit真实base/branch/commit→合成push/PR旧组合通过，manifest实际字节变化测试保持通过 | 不为某个类名强制要求TransitionReceipt；但实际post-commit树未核实，hook写999后仍push/POST，不能视为受审内容安全交付，U4-F05 |

旧消息/代次、用户停止、revision冲突、PR GET精确head、repo未知写防重、反馈repair/reverify任务及无关用户修改保护回归均保留。S4是批准方案明确需要的能力缺项，不是可用凭据或GUI安装的外部前提；S6接受“准备先于冻结”或其他有真实版本证明的实现路线，不因缺特定receipt类名否决，但不得仅用内容manifest相同替代实际提交树/parent/base证明。

## U4-3 本轮正式升级发现（有限集合）

### U4-F01（blocker）— 权限未绑定当前有效attempt/project，冷恢复未重建默认拒绝

定位：[roleGuard](../src/host/subagents.js:178)、[onAgentCreated](../src/host/subagents.js:294)。guard只检查角色集合、旧attempt的restatement与路径，不核对attempt active/current、runId/generation、项目admission或资源锁。完成任务后，同session仍能再次执行scope write。恢复监听只查pendingByChildId内存；重开账本时该表空，实际持久member没有被重装guard。无binding且pendingActivations=0直接放行。

实际Native反例：第一次合法写确实成功，finishTask后attemptState=completed；再次write仍执行，writes=2/lateIsError=false。另将同一临时账本冷重开，projectState=resume_required；实际serial agent/created已通知旧member，仍writes=1/isError=false。均未改用户文件。

requiredFix：每次执行核对精确Agent实例与持久当前session/attempt/run/generation、项目admission和文件/资源责任；终态/撤销/停止立即拒绝。冷恢复在任何工具之前依据持久managed身份安装拒绝围栏，再在真实用户resume及旧活动quiescent后建立新代次。空pending表不得使已知managed会话变成非受管全权限。验证合法活动写继续可用、终态/旧代次/停止/恢复前均拒绝。

### U4-F02（blocker）— “名字像验证工具”重新打开未知scoped能力

定位：[验证名称例外](../src/host/subagents.js:190)。不在ROLE_ALLOW中的工具，只要名字匹配verify/check/test/lint/build，engineer/reviewer就直接放行。它不核工具definition归属、已登记适配器、冻结commandId或参数。未知scoped工具仍可做任意写/命令，闭环allowlist因这个例外失效。

实际SDK Scope + Native反例：在engineer子scope注册`delete_any_file_verify`，工具体只计数并返回exitCode0，未执行真实删除；bodies=1/isError=false。不是“禁止所有工程操作”的替代，U4-F01已同时验证合法写能执行。

requiredFix：删除名称正则授权；只接受可信注册、精确definition/producer及已冻结commandId的验证能力，按参数/输出契约和允许输出目录校验。新增、同名scoped shadow、包含verify的未知工具均默认拒绝。原fixture_verify字段通路测试只证明映射，不能授权任意同类名字成为生产能力。

### U4-F03（high）— 执行前snapshot未固定，完成时把旧调用挂到新版本

定位：[captureExecution](../src/host/subagents.js:217)、[normalize fallback](../src/host/subagents.js:267)。capture只保存binding.snapshotId；启动后才冻结snapshot的正常场景，binding可能为null。完成时调用getLatestSnapshot作为归属，导致执行中新建的版本成为passed证据所属。

实际Native反例：成员已启动；调用前记录snap-before；工具体实际跑Node退出0，并在结束前登记内容/head不同的snap-after。最终receipt为`{snapshotId:'snap-after',status:'passed',commandId:null}`。没有直接emit/capture或让模型填写passed。

requiredFix：执行前解析并锁定输入snapshot/命令/脚本及相关内容身份，完成后核对同代次及输入未漂移；没有合法pre-snapshot则unknown，不得结束时补最新版本。命令期间改变代码/快照时结果不能成为新版本的通过证据；前后校验与诊断须可重查。

### U4-F04（high）— 固定commandId必要验证与受控异步handle正向能力仍缺失

定位：[commandId初始化](../src/host/subagents.js:223)、[六个公共工具](../src/host/tools.js:13)、[generic job采集](../src/host/subagents.js:763)。独立源码引用核对：capture.commandId始终初始化为null、没有赋值路径；task.verifyCommands只存储/投影/放进prompt，没有可信命令执行入口或精确命令匹配器。公共工具没有commandId执行能力；任意pwsh/bash被guard拒绝，名字正则例外不是替代。jobs采集无论真实成功/非零/取消只记录generic unknown，没有持有可信ShellExecution结果并自动结算为冻结命令证据的专用producer。

证据：所有新Native receipt诊断commandId=null；原generic completed测试现在unknown且不读cursor，属于正确负路径。t14依赖输出也明确承认S4专用异步verify handle尚未实现，本轮通过源码/公共接口核查独立确认。不能将这部分写为已验，也不能靠测试专用fixture工具补生产能力。

requiredFix：提供实际可达的受控验证入口（具体名称可选），从冻结verifyCommands取固定executable/args/cwd/输出责任，绑定真实身份/脚本digest/commandId；前台及必要异步持有真实handle直到完成/非零/超时/取消/缺结果，自动产一次可核对证据。generic jobs保持unknown，旁路不能读jobs.read消费模型cursor。用当前SDK真实本地命令和必要异步handle证明正向能力，不能只新增factory或适配器参数。

### U4-F05（blocker）— Git hook改变真实提交树后仍push并POST PR

定位：[commitAndPush](../src/github/workspace.js:449)。提交前核manifest，但commit之后仅核新HEAD与changed paths，没有核真实commit tree/blob是否仍是受审内容。hooks/filters能改变同scope路径内容，paths仍合法，于是未审代码被当成已审交付。

真实临时Git反例：冻结src/a.js内容为a=1；pre-commit在该文件写a=999并stage。production workspace/control执行真正commit后，日志`committedBytes:'export const a = 999',pushes:1,posts:1,ok:true`。push与GitHubPOST只计数，没有真实远程写；这证明服务会放行而非证明远端已写。

requiredFix：在任何push/POST前，读取实际commit tree/blob、精确parent/base和必要状态，按冻结受审manifest或可信transition逐项核实。hook/filter/外来index等造成差异必须保留本地commit、阻断push/PR并重新验证，不能reset/覆盖用户内容，也不能更新旧digest“追认通过”。base/分支变化允许的映射同样须有真实Git证据；无需强制某个类名，但内容/版本证明不可缺省。

## U4-4 精确受验版本与下一步边界

无HEAD：`git rev-parse --verify HEAD`仍exit1，Needed a single revision；不是测试产品失败。最终 [集成测试](../test/integration.test.js) SHA256：`a6cb9cd8a639dd78e31a3d635fb887782727a64b5b3343ea8d94b9144c449e90`。本轮测试helpers只新增可选实际Context参数，默认旧fixture行为及全部旧断言保留。

| 当前t14受验生产文件 | SHA256 |
| --- | --- |
| [index](../src/index.js) | `c7602e6a1409b5ff1f47cbc492cb79973084d5c3f4347f1fd88f96019f3a604e` |
| [subagents](../src/host/subagents.js) | `a7cc4b15689dcd6b88e1b3ee855a34658de48ad6e7879b021266ac7898c85cf2` |
| [workspace](../src/github/workspace.js) | `e76a08a8c31a1b4de80b599d401efdc4cb6df40c3e12f7d867da65c75c46ab0c` |

其余生产文件hash与R3记录相同（工具与内部evidence工厂也未改变）。实际SDK版本和Loader/Tools/Subagent/Connection hash在最终Electron日志中再次观测，不依赖工程师自报。

本轮完成后交captain向用户升级决定，**不自行启动无限返修循环，不把此前用户对S1–S6阶段的批准扩张为无限后续授权**。真实GUI/模型/授权GitHub仍单列外部前提；上述U4-F01至F05是本地无密钥可重查的实现缺陷或批准范围内必需能力缺项，不因外部前提未满足而自动豁免。

---

# t12 独立复验（round 3）：仍失败（历史）

任务 t12，attempt `ac5654c8-b157-4773-bf1c-9d4b68168f7a`；验收人 quality-reviewer；2026-11-30，Asia/Shanghai。仅修改 [独立集成测试](../test/integration.test.js) 与本记录。下方R2/t6完整保留为历史，不覆盖它们的原始结论。

**结论：t11修复让原141/28测试全部回归通过，但新增的真实执行协议与完整Git组合仍有7个失败，首版不能放行。** 本轮使用当前安装DSH **0.2.2-rc.5 / Electron44.7.0 / Node24.21.0** 的实际 NativeToolExecutor、ToolExecutionPipeline、ToolsService、LocalJobRegistry及PowerShell resolver/argv。没有请求模型、安装活跃profile、读取真实凭据、执行真实GitHub请求或启动其他GUI。

## R3-1 可重查命令和证据分级

新增反例前独立复跑：Node全套141项，131通过/0失败/10 ASAR专属跳过，exit0，84793.9761ms，日志 [初始Node全套](<<USER_HOME>/AppData/Local/Temp/autodev-t12-initial-node.log>)，job `pwsh-a9e9a7cacaa7444f`。实际Electron原28项28通过/0失败/0跳过，exit0，50008.3729ms，初次job `pwsh-0ed14bde57484496`；最终同名日志由下面完整重跑更新。

新增7项：1项使用真实临时Git的无commit业务组合，6项使用实际ASAR服务/执行器。原113项及之前28项独立测试全部保留，没有改弱业务断言，没有新增skip条件。

最终Node命令：

```powershell
& '<CONSOLE_NODE>' --test 'test/*.test.js' 2>&1 | Tee-Object -FilePath (Join-Path $env:TEMP 'autodev-t12-final-node.log')
exit $LASTEXITCODE
```

最终Node结果：**148项，131通过、1失败、16 ASAR专属跳过，exit1，96148.3419ms**；job `pwsh-657af70c7ba447ab`最终结果已收取。原141项旧回归仍保持131通过/10跳过；新增真实无commit组合失败。日志：[最终Node全套](<<USER_HOME>/AppData/Local/Temp/autodev-t12-final-node.log>)。

最终实际Electron命令：

```powershell
$env:ELECTRON_RUN_AS_NODE='1'
& '<DSH_HOME>/DeepSeek Harness.exe' --test test/integration.test.js 2>&1 | Tee-Object -FilePath (Join-Path $env:TEMP 'autodev-t12-actual-dsh.log')
$verifyExit=$LASTEXITCODE
if ($verifyExit -ne 0) { throw "Actual DSH tests failed with exit code $verifyExit" }
```

最终Electron结果：**35项，28通过、7失败、0跳过，exit1，92169.0257ms**；job `pwsh-557fef6e52db48c4`最终结果已收取。原28项仍通过，新7项均复现失败；没有以skip掩盖当前可运行的SDK验证。日志：[最终实际DSH](<<USER_HOME>/AppData/Local/Temp/autodev-t12-actual-dsh.log>)。

精准复现新7项可加 `--test-name-pattern='T12'`；已执行，7项全部失败、exit1，29226.3228ms，日志 [Native/Git反例](<<USER_HOME>/AppData/Local/Temp/autodev-t12-native-probes.log>)。这里的模型Agent和activation返回时序是确定性fixture，**实际注册表、guard检查、参数解析、pipeline调度、tools/result发布和job事件都是当前ASAR实现**。新测试不再手工emit tools/result；Node子进程确实执行并退出0，权限测试的工具体仅增加计数、不会写用户文件或执行任意命令。

PowerShell测试保留实际 `PwshLocalExecutor.resolve()/argv()`，仅用本地同步子进程替换其通用subprocess后端，真实运行安装版选出的PowerShell。它明确是隔离后端测试，不是活跃profile中的shell/审批验收。Git push与GitHubPOST均为计数/合成响应，绝无远端写。无commit测试使用真实production workspace adapter，只有acceptance资格为合成门禁，不能当正式review通过。

GUI仍是当前运行时 **http://127.0.0.1:50674**，本轮没有浏览器DOM、截图或owner安装证据；真实GUI、真实模型成员执行、真实GitHub私库/PR、真实授权job工具链均未验证。历史403仍仅外部权限报告。没有用匿名401、缺父会话拒绝或上述fixture冒充端到端成功。

## R3-2 T10-F01至F08复验矩阵

| 原发现 | 本轮运行/源码事实 | 状态 |
| --- | --- | --- |
| F01默认服务/SDK/config入口 | rc5服务发现、扁平spec和缺父会话PARENT_UNAVAILABLE原反例转绿；配置新增parentSessionId/subagentProvider/githubTokenRef；实际credentials.resolve和agents.list有安装版文档依据 | 原接口问题局部关闭。Windows受控Git仍失败；真实角色/证据链仍非可用正向路径，见T12-F01/F02/F04 |
| F02未调用guardInstaller | 原调用计数已为1，default guard确实注册；实际NativeExecutor下pwsh/body1、越界write/body1、activation回执前write/body1 | 旧“未调用”已关闭，完整强制门禁仍失败，T12-F01 |
| F03captain无session | 原公开start/stop fixture转绿，session写回且stop遍历成员；真实SDK激活释放未完整实测 | 原session缺失反例关闭；生命周期首步权限/卸载等待不据fixture自动放行 |
| F04无tools/result订阅 | 原手填exec/result事件测试转绿；真实NativeToolExecutor跑本地Node exit0、nativeCallSucceeded=true，但receipts0；实际generic job无命令事实却passed/0 | 只补订阅未正确适配实际字段，T12-F02/F03 |
| F05base/branch/digest组合 | main→真实分支/commit→合成push/PR原反例转绿；无commit旧用stub的路径转绿；新增全真实base/branch/commit仍VERSION_MISMATCH | main路径修复；无commit真实路径仍失败，T12-F05 |
| F06 untracked字节digest | 旧实际Git改写untracked内容的digest断言转绿，源码增加真实字节/二进制/删除/软链及容量阻断 | 原复现关闭；未外推所有文件系统威胁模型 |
| F07 GET精确head | 同ref不同head原反例转绿；operation expectedHead持久化并用于对账 | 原复现关闭，真实GitHub核验仍未执行 |
| F08 repo未知写 | 原unknown建库新requestId反例转绿，repository_create先落账、重复只GET、privacy/owner/name校验 | 原复现关闭；真实身份/403恢复仍待安全授权实测 |

旧陈旧revision、repair/reverify任务、消息/代次/恢复门禁、用户修改保护均保持回归通过。源码中 `ctx.credentials.resolve(ref)` 与 `agents.list()/get()` 形状已核对安装文档，未把真实凭据未配置或多root需用户指定parent当产品缺陷。

## R3-3 本轮结构化返修发现

### T12-F01（blocker）— 默认角色门禁未覆盖实际命令、实际参数和首步时序

定位：[roleGuard](../src/host/subagents.js:92)、[绑定建立](../src/host/subagents.js:297)。只枚举少量WRITE_TOOLS，captain/reviewer的pwsh/bash或其他可写命令未禁；engineer读取`exec.args`，而实际NativePipeline在 [batch:35–41](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-tools/lib/pipeline.js:35>) 构造`exec.arguments`，并在 [dispatch:477](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-tools/lib/pipeline.js:477>)传给工具。candidate缺失直接放行。global guard虽然提前注册，但bindings在await startActivation之后才建立；回执返回前的子成员没有binding，直接不受限制。

实际反例三个：captain调用native pwsh后bodies=1/isError=false；engineer完成复述后写outside.js，writes=1/isError=false；activation返回前调用write，earlyWrites=1。工具体都是计数，没有实际写或任意命令。缺口不是工具定义名字或prompt能补救的。

requiredFix：使用完整allowlist/原生执行guard，禁止角色不允许的全部命令/文件写/子代理/管理/凭据等能力；按真实exec.arguments和规范化真实路径核定责任，缺参数明确拒绝；利用受支持的Agent setup/子上下文组合或持久childId预绑定，在首步前完成身份与限制，冷恢复亦同。提供真实Native/PTC及scoped工具拒绝证据，不能只测一条write。

### T12-F02（high）— tools/result仍将原生字段原样交给内部receipt格式，真实执行不产证据

定位：[订阅映射](../src/host/subagents.js:481)、[入口capture](../src/index.js:205)、[capture必需字段](../src/host/evidence.js:120)。实际pipeline事件exec为agent/callId/name/arguments/token/signal等；成功result是isError/value/content，没有测试手填的projectId/taskId/attemptId/snapshotId/commandId/outcome/exitCode/endedAt。生产没有从受管binding、冻结命令和实际value/执行事件做转换，capture因缺字段失败后吞掉。

新测试实际调用NativeToolExecutor→ToolExecutionPipeline→注册工具体执行Node子进程→最终真实tools/result。命令exit0，nativeCallSucceeded=true，账本receipts=0。没有手工emit或直接capture，也没有用该工具结果自填passed。

requiredFix：从真实执行上下文和冻结验证命令建立可信关联，在执行前记开始/版本，最终从实际命令结果、job/进程结算取得outcome/exitCode/时间/artifact与hash，再转换成内部HostReceipt。未知/未授权/未冻结调用不应成为必要验证通过；相关真实验证命令必须可自动采集且版本一致，不能靠模型填字段。

### T12-F03（blocker）— generic job completed被编造为命令exitCode=0/passed

定位：[jobs事件映射](../src/host/subagents.js:529)。当前将job status completed直接变outcome exited、exitCode0，将failed直接变1。实际 [LocalJobRegistry.view](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-jobs-local/lib/index.js:585>)只有job生命周期/时间/owner/output，没有命令exitCode；终态producer结果在 [readJob](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-jobs-local/lib/index.js:637>)，generic任务完成不是冻结命令成功证明。

真实LocalJobRegistry测试启动owned generic fixture job，done只报告completed和一段无命令事实的文本，未执行任何命令；生产自动生成trusted evidence status=passed、exitCode=0，commandId却是随机jobId。这与真实证据要求相反。

requiredFix：按job.toolCall/持久执行operation映射至冻结命令，并读取/保留生产者真实终态结果及进程退出/取消/超时事实。没有命令退出证明就保持unknown/not_run且exitCode=null；禁止从generic status或名字推导0/1，jobId不能替换commandId。真实成功/非零/超时/取消/结果缺失均应独立复验。

### T12-F04（high）— 默认Windows Git fallback使用错误PowerShell语法和错误工作目录字段

定位：[runGit shell fallback](../src/host/subagents.js:586)。生成`"git" "--version"`且给shell.resolve传cwd；当前真实 [PwshLocalExecutor.resolve](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-pwsh-local/lib/index.js:173>)读取request.workdir，实际argv把整段文本交PowerShell -Command。带引号可执行文件需要call operator，当前文本报ParserError；cwd被忽略，工作目录落默认Temp。

反例使用安装包真实resolver/argv，并实际运行选出的PowerShell，仅替换其底层subprocess收集适配；输出exit1、command=`"git" "--version"`、workdir=Temp。这个命令只读版本，不含任何凭据/用户插值。

requiredFix：通过真实受控原生参数执行接口或正确的PowerShell/Bash各自调用/引用语法执行Git，传实际workdir与信号/结果事实；不得混用Bash反斜线转义。用当前Windows执行器在指定临时repo实测只读Git及受控本地commit/推送，包含空格等路径与用户内容保护。

### T12-F05（high）— 无commit真实初始化改变受审HEAD/base/digest后，仍拿旧snapshot提交

定位：[base初始化](../src/github/workspace.js:333)、[commitAndPush版本核对](../src/github/workspace.js:440)、[PR编排](../src/core/control.js:1036)。t11消除了branch名引起的digest变化，修复了main路径；但无commit初始化新base实际改变HEAD/base/内容状态，后续仍用初始化前snapshotId校验commit，所以VERSION_MISMATCH。之前无commit公开PR测试的prepareBranch/commitAndPush是stub，不检查真实digest，旧绿灯不覆盖此场景。

新增测试只替换acceptance资格与远端push/POST，真实无commit Git、生产workspace inspect/base/branch/commit都执行；初始化基础文件明确允许README.md。实际错误workspaceFailure=VERSION_MISMATCH，外层PR_FAILED，未形成PR。没有绕开/弱化版本检查。

requiredFix：在正确阶段先建立必要base/分支，再冻结真实内容进行自检/独立验收；如确有允许的内容保持映射，需有可验证事务/版本关系，不能直接刷新digest掩盖审后变更。公开流程必须可表达这个顺序，且真实无commit→base→冻结/验收→commit→本地隔离push→PR组合通过。

## R3-4 当前源码指纹与边界

测试期间生产源码未由quality-reviewer改动。最终 [集成测试](../test/integration.test.js) SHA256 `7b38b9b1d7c4d5e9dbbb734fd0272427631699f6fc16e3ca664917d83eb65680`。当前源码无HEAD的背景保持，以下为t11实际受验版本：

| 文件 | SHA256 |
| --- | --- |
| [index](../src/index.js) | `0d4a8d933883d0dfb43d2611c14dfc64208550be11f2183e509b6b4f70f4f38e` |
| [ledger](../src/core/ledger.js) | `e9a9137a4cb392ebe6c8f59877129a4faf80dec73822809c4602f5aabfdc7de6` |
| [control](../src/core/control.js) | `1141ab3402e679f62acbea8da41c93d728a04f60a574422f698207684bcde224` |
| [subagents](../src/host/subagents.js) | `e7ea929dedf7c414a6a3148d3c9be1c19c9636b91942365a313d39a3ffc61190` |
| [workspace](../src/github/workspace.js) | `16f3510cae7baf851596d893c1412e25a79e5bd62508fe2ac4133643a5d49b86` |

package/contracts/scheduler/acceptance/tools/routes/evidence/GitHubClient/client bundle与R2表中的hash一致。真实ASAR版本及Loader/Tools/Subagent/Connection hash由每轮实际测试再次输出，仍与R2一致。特别是内部evidence工厂未适配实际pipeline结构；订阅事件不等于已获得真实执行证据。

本轮7个反例属于本地无密钥可重现的产品实现缺陷，与GUI安装审批、实际GitHub权限或模型暂不可用无关。普通返修由原工程师处理，独立验收复验；architect的只读方案另在 [运行期修复规划](runtime-execution-repair.md) 编写，不代替本记录裁决。

---

# t10 独立复验（round 2）：仍失败（历史）

任务 t10，attempt 2：`a1391554-0319-4cd7-9886-302c378d6519`；验收人 quality-reviewer；2026-11-30，Asia/Shanghai。本节为当前结论，后面的t6记录完整保留为历史。只修改 [独立集成测试](../test/integration.test.js) 和本记录，未修改生产实现、原113项测试或profile。

**本轮仍不通过。** 已独立确认入口Loader、Tools注册和标准Connection GET/POST得到修复；原19项测试的多个绿灯仍是fixture或负路径。新增9个针对真实服务发现/guard与业务组合的断言，复现了尚未关闭的核心缺口。未进行真实模型成员派工、未安装活跃profile、未访问真实GitHub或凭据，未启动替代服务器。

## R2-1 当前版本与测试修正依据

当前运行时已更新：实际ASAR `dsh/package.json`和其CLI包都为 **0.2.2-rc.5**，Electron **44.7.0**，Node **v24.21.0**；GUI为 **http://127.0.0.1:50674**。旧t6记录中的rc.1与57532仅是历史，不作为本轮目标。

本轮使用 `dsh-doc` 技能，通过Host read直接阅读当前ASAR源码和安装版 [升级索引](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh/docs/upgrade-guide/README.md>)。其中两项与生产实现直接相关：

- [Subagent activation options](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh/docs/upgrade-guide/v0.2.1-rc.2/subagent-activation-options/guide.md>) 明确 `prompt/parent/maxDepth/agentOptions` 直接放在spec，不再有嵌套request；实际 [startActivation源码](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh-subagent/lib/index.js:3018>)一致。
- [Subagent service methods](<<DSH_INSTALL>/node_modules/@deepseek-ai/dsh/docs/upgrade-guide/v0.2.1-rc.2/subagent-service-methods/guide.md>) 明确删除 `list/drainChildren/listChildren`；应使用 `getProvider(name)`与保留activation的精确dispose，而不是以list存在判定真服务。

仅修正两处测试环境观测：固定rc.1版本断言改为两个实际安装manifest版本相等并输出实际版本/hash；provider列表诊断在新版本使用真实getProvider。保持缺live parent应先PARENT_UNAVAILABLE的业务断言，它在当前生产代码仍失败。额外修正新测试中Cordis返回context-bound service proxy的观测方式：校验真实可调用方法，避免把代理与原构造引用不相等当产品缺陷。没有删除任何业务验收断言或引入新skip条件。

## R2-2 命令、退出码、日志

项目工作目录与t6相同。测试前先复跑未修改的132项：**125通过、0失败、7 ASAR专属跳过，exit 0，70656.3516ms**，日志 [初始Node全套](<<USER_HOME>/AppData/Local/Temp/autodev-t10-node-full.log>)，job `pwsh-0791e03af5be49e1`。首次实际Electron 19项17通过2失败，分别为旧版本断言和已删除list诊断，已依上节证据修正，未将这两个环境观测错误列为产品缺陷。

最终全套命令：

```powershell
& '<CONSOLE_NODE>' --test 'test/*.test.js' 2>&1 | Tee-Object -FilePath (Join-Path $env:TEMP 'autodev-t10-final-node.log')
$verifyExit=$LASTEXITCODE
exit $verifyExit
```

最终Node结果：**141项，125通过、6失败、10 ASAR专属跳过，exit 1，77388.8278ms**；原113项与原19项的本地业务断言仍保留且通过。job `pwsh-1ff2ec9722104fea`最终结果已收取。日志：[最终Node全套](<<USER_HOME>/AppData/Local/Temp/autodev-t10-final-node.log>)。

最终实际DSH命令（没有打开新GUI或加载活跃profile）：

```powershell
$env:ELECTRON_RUN_AS_NODE='1'
& '<DSH_HOME>/DeepSeek Harness.exe' --test test/integration.test.js 2>&1 | Tee-Object -FilePath (Join-Path $env:TEMP 'autodev-t10-actual-dsh.log')
$verifyExit=$LASTEXITCODE
if ($verifyExit -ne 0) { throw "Actual DSH tests failed with exit code $verifyExit" }
```

最终实际DSH结果：**28项，18通过、10失败、0跳过，exit 1，49986.808ms**；job `pwsh-d9f4f94287c74888`最终结果已收取。实际rc.5环境观测与six类已修复接口通过；失败是8条返修发现对应的10个业务/服务断言。日志：[实际DSH最终日志](<<USER_HOME>/AppData/Local/Temp/autodev-t10-actual-dsh.log>)。

当前GUI仅做匿名只读curl状态探测，root和`/api/autodev/snapshot`均401（curl exit 0）。没有浏览器DOM、截图、owner会话或插件安装/面板操作证据；因此GUI仍**未验证**。旧403建库只是历史权限报告，本轮未获取真实凭据、未真实远端写，真实私库/PR仍**未验证/权限阻塞**。

## R2-3 T6-F01至F12逐项复验

| 原发现 | 本轮实际证据 | 结论 |
| --- | --- | --- |
| F01 Loader注入 | 真实Cordis Loader imported=true、fiberState=2、inject=[tools]；启动与卸载测试通过 | 原workspacePath未注入启动崩溃已关闭；默认业务端口仍缺，见T10-F01 |
| F02 Tools定义 | 真实ToolsService注册六工具通过；parameters/output已改 | 原注册TypeError关闭；实际有效成员权限未完成，见T10-F02 |
| F03 Connection | 真实HostConnectionService下标准Request GET与POST均Response200，control分别调用1次 | 原Request/Response不兼容关闭；真实GUI未安装验证 |
| F04 subagent生命周期 | 真实start/end事件订阅测试通过；rc.5缺parent测试仍START_FAILED，原始NO_PROVIDER(undefined)；默认Context取错service名 | 部分修复，保持失败，T10-F01 |
| F05 角色guard | 不支持guard时拒派fixture通过；传入安装函数时capability=supported，但安装调用0次、真实checkGuards无拒绝且start1次 | 未关闭，T10-F02 |
| F06 协调启动/停止 | fake start确有captain调用，fake工程任务interrupt通过；新测试发现captain.sessionId仍null，未入受管attempt，停止循环不含它 | 未关闭，T10-F03；实际继续/安全回收没有闭环证据 |
| F07 PR反馈repair | 原独立repair/defer测试通过，新增repair/reverify任务及确定性ID、原成员preferred、依赖可在源码核对 | 旧“只有decision、无任务”已关闭；任务真实派工和复验仍受F04/F05/F06/F12阻塞，不冒称实际执行闭环 |
| F08 base/私库/Git交付 | owner/repo设置与直接workspace base初始化通过；真实control→workspace从main建分支后提交报VERSION_MISMATCH；无commit公开路径在prepareBranch前BASE_REQUIRED；安全凭据/parent/guard入口未装配 | 未关闭，T10-F01/F05/F08 |
| F09 受审版本 | tracked HEAD/digest变化的旧测试通过；untracked内容改写digest不变；GET同branch但sha不符仍被链接 | 未关闭，T10-F06/F07 |
| F10 未知写防重 | 原相同PR业务身份的新requestId禁止重复POST通过；repository创建在持久operation之前，unknown后重试再次POST | PR局部修复，仓库阶段仍失败，T10-F08 |
| F11 陈旧revision | 原独立stale feedback测试通过，源码统一准入比较 | 本轮原复现已关闭；未证明异步所有race场景，未扩写通过范围 |
| F12 真实证据 | 生产仍无tools/result订阅；真实Context中发该事件，实际无密钥Node子进程exit0，账本evidence0 | 未关闭，T10-F04；该事件投递本身是隔离模拟，不冒充活跃模型工具执行 |

## R2-4 本轮结构化返修发现

### T10-F01（blocker）— 默认安装路径仍无可运行的真实宿主装配

定位：[subagents服务发现](../src/host/subagents.js:58)、[真runtime判断](../src/host/subagents.js:66)、[start spec](../src/host/subagents.js:160)、[普通apply](../src/index.js:257)。真实Cordis service名是`subagents`，生产读取`subagent`，默认apply报告memberLifecycle=unsupported。`realRuntime`还依赖已被rc.5删除的list，显式注入真实服务也会误走fake spec。即便纠正判断，当前仍发嵌套request，未适配当前外层spec协议；回收仍依赖已删除drainChildren。parentAgent/providerName/guardInstaller仅能从createPlugin的JS ports注入，普通apply、模型工具和公共action无相应绑定路径；GitHubClient仅在ports.tokenProvider存在时构造，config/宿主安全凭据服务未接入。

复现：真实服务发现测试失败；真实服务缺parent得到START_FAILED、providerCalls=0；实际源码和当前升级指南可重查。这里不是要求测试捏造可用父Agent或获取真实密钥，而是插件必须实现可由真实用户/宿主配置的绑定入口。缺model目录/真实授权是外部前提；没有任何绑定入口是实现缺口。

requiredFix：用当前安装版本真实服务/API实现可用的默认装配和根Agent绑定、backend/model区分、精确activation生命周期、安全凭据引用与受控Git执行入口。真实能力不足可阻塞，但必须有完成外部前提后可运行的支持路径；不能靠仅测试能传入的ports才工作。增加不使用模型的真实runtime协议/激活释放契约和受控真实成员正向证据。

### T10-F02（blocker）— guardInstaller只是存在性票据，没有安装guard

定位：[capabilities](../src/host/subagents.js:86)、[startMember](../src/host/subagents.js:135)。真实ToolsService存在guard且ports中有guardInstaller即宣称supported，源码未调用该函数，也没有restrict/guard/composition实施。测试结果：`guardInstallerCalls:0, actualGuardDenial:null, starts:1`。

requiredFix：成员激活前在正确子Agent scope真正安装限制和执行guard，验证完整工具集、scoped/PTC、文件/资源责任及冷恢复第一步前重装。只有安装收据和执行拒绝检查成功后才标supported；captain启动同样受门禁，不能绕过task.dispatch检查。

### T10-F03（high）— captain启动回执未持久绑定，停止/重启无法正确管理它

定位：[ensureCaptain](../src/core/control.js:455)、[interruptManagedMembers](../src/core/control.js:491)。创建成员后调用host.startMember，忽略返回的sessionId/messageId，没有写回member或建立captain受管生命周期；captain仍starting/sessionId=null。停止循环只遍历账本OPEN_ATTEMPT，captain的随机attemptId未写入账本，实际不会接收停止请求。新增测试在已授权公开start后即复现sessionId不是string。

requiredFix：启动前持久reserve协调成员，收到宿主真实回执后原子绑定session/代次/状态并可恢复；stop/pause/dispose回收所有本插件受管成员，包括captain。派工及消息/结果/任务完成自动调度需以可信事实结算，重启后仍等待用户继续和旧活动安全结束。

### T10-F04（high）— 证据仍监听虚构事件，真实tool/job结算未采集

定位：[入口event处理](../src/index.js:162)、[host订阅](../src/host/subagents.js:306)。index新增判断tool_receipt/job_settled，但host只订阅subagent、subagent/start、subagent/end；没有真实tools/result或job最终结算到这些事件的转换。job_settled分支还没有project/task/attempt/snapshot/exitCode/时间等captureRuntimeReceipt必需事实，异常被吞掉。普通apply无受控命令执行器。

复现：在实际Cordis Context分发tools/result（命令本身为真实无密钥Node子进程，exit0），账本evidenceCount=0。明确这个Context事件是测试模拟投递，不能充当真实模型/原生executor完整运行证据；但生产没有订阅真实事件是实际代码事实。未补造passed。

requiredFix：从当前真实工具pipeline和job服务映射执行身份、冻结命令/版本与最终结算，完整artifact/hashes通过宿主实际采集，恢复后可重新核对；用受控真实命令成功/失败/异步结算证明收据自动入账，缺事实保持unknown阻PR。

### T10-F05（high）— base/分支/commit的真实组合仍断开

定位：[PR precondition](../src/core/control.js:808)、[prepareBranch调用](../src/core/control.js:921)、[commit digest](../src/github/workspace.js:387)。无commit时inspect给BASE_REQUIRED，control在调用prepareBranch前立即拒绝，所以直接workspace初始化绿灯不能证明公开路径。已有main项目冻结digest后，prepareBranch改变branch；digest包含branch，后续commitAndPush拿旧digest与新branch digest比较得到VERSION_MISMATCH，外层退化PR_FAILED。测试中Git push完全替换为计数成功，绝无远程写；实际commit/分支命令仍执行生产workspace实现。

requiredFix：把必要base和任务分支准备安排在正确的冻结/验收边界；内容身份与branch/dirty状态变换要有明确可核实映射，不能因服务自己的安全分支操作永久失效，也不能放松审后真实内容变化。通过无commit→base→分支→冻结/验收→实际commit→合成本地push→PR的真实组合测试，保护用户文件。

### T10-F06（blocker）— untracked源文件变化不使快照失效

定位：[workspace digest](../src/github/workspace.js:244)。digest只包含untracked路径名以及Git diff，Git diff不含untracked内容。改变未跟踪src/a.js的字节，前后digest完全相同；新项目的主要实现文件正处于这种状态，因此可用旧review覆盖不同代码。

requiredFix：对所有受审文件（包含untracked、二进制、删除及符号链接策略）读取真实内容或Git blob形成规范digest，明确范围与大小限制；审后任何相关字节变化都应在commit/PR前被拒绝并要求复验。

### T10-F07（blocker）— PR只读对账未检查受审head

定位：[uniquePullRequestMatch](../src/core/control.js:412)、[reconcilePullRequest](../src/core/control.js:546)。仅比head/base ref和owner/repo，没有比较head.sha与受审/已推送expectedHead。POST结果未知、GET返回同ref但sha=c时，control返回ok:true并把c记为accepted PR版本，原review是a。

requiredFix：GET唯一匹配必须绑定持久化业务operation的准确预期head（和base/目标），不符保留uncertain/版本冲突，绝不链接或解除必要验收；包括首次POST结果未知和后续恢复路径，不能用新workspace状态替换原预期。

### T10-F08（high）— 私库创建绕过持久副作用账与未知写防重

定位：[private repo创建](../src/core/control.js:822)、[PR operation建立](../src/core/control.js:903)。repository POST在任何repository_create operation之前，仅catch后返回PR_REPOSITORY_UNVERIFIED；unknown或403没有持久repository操作状态。新requestId再次GET404后再次POST，测试repositoryPosts=2；原PR未知写测试的绿灯只覆盖较后的PR operation。

requiredFix：私库创建前持久化owner/name/授权和operation身份，403记permission_blocked，传输/超时/不明响应记uncertain；先GET严格核对privacy/owner/name，无法确认时阻断新的POST。将repo/base/remote/Git/PR各阶段的副作用状态串接，恢复需要真实用户而非新requestId自动重试。

## R2-5 版本指纹与边界

本轮源码仍无HEAD（git rev-parse exit1，Needed a single revision），以SHA256锁定；相对t6确有t9生产变更。最终集成测试SHA256：`a35d4da5e91e0e14424a45a0e0f6ad6c5e4a6fc40c1c50b378da4058314c8dc5`。

| 当前生产文件 | SHA256 |
| --- | --- |
| [index](../src/index.js) | `106f1af133248376f1f398d25df7b2edaaec41b2bd493ce9938b1745bfc41e94` |
| [contracts](../src/core/contracts.js) | `0e0ea0df1c058669403b04d37a85f19848e263a3a5598f0e10ba602df95fec18` |
| [ledger](../src/core/ledger.js) | `e81adaa72be46e15b0ebb3f6855b6e74f85b77ab94591188b6fc619e56289471` |
| [scheduler](../src/core/scheduler.js) | `450b2814eb97ca75b1703bd38e9cdcb8bcbb9afb7c926c314e5d2423215358c1` |
| [control](../src/core/control.js) | `0f74f932f08d59b10be4d1c58b3c567957f2223033d582505b53d277fbfbfc8a` |
| [subagents](../src/host/subagents.js) | `9eae4594f90bbf4a47dea5bdb4c5b7b4c158fafde80fc1be9b23614836972fe4` |
| [tools](../src/host/tools.js) | `e1ed110404c1e9c8089b7515149e5128a49144cb09dc8eec6462292b93714890` |
| [routes](../src/host/routes.js) | `63a89257dd8a9dced94e1ede739e9270a29d14f0d6a997414240cba2ff560ece` |
| [workspace](../src/github/workspace.js) | `ec8eb48459e08a8295475cb8f748808a6b5d83dcb96664aafefbbb8a4860f770` |

package/acceptance/evidence/GitHub client/client bundle与后面t6表中hash一致。特别是evidence工厂本身未变；新的synthetic事件判断不能替代真实采集。

实际安装包入口hash：Loader `4f0a93a1ef5bb09bd6e1c64b30df11be25efd46c316b9505c5ddf308974367a6`；Tools `bf71a6ce1e95c5dfba06be7f69827bab19c5d2d9cf272875d92013ba2a8dadb0`；Subagent `47837c0cd3cd8259fbdd14b7a477f3df3f928946c5b9e261f35a883411ba3697`；Connection `0ebcca7583e082716f79b0b55bc1749d48269cc8db2989b043b321b57abd3684`。

未将模型路由暂不可见、真实GitHub授权/403或GUI安装审批当作产品缺陷；这些仍是明确外部前提。上列F01–F08是即使外部前提满足仍阻塞或不安全的实现路径，不能通过环境说明予以关闭。本轮只写测试与记录，交回原实现者返修；后续继续由独立验收复验。

---

# t6 独立运行验收记录（首轮：失败，历史）

验收人：quality-reviewer；任务 t6；attempt `af654b7a-38d0-4f6b-8a39-67c32c3ee442`。日期：2026-11-30，Asia/Shanghai。依据为 [06 用户确认](../06-需求确认与首版范围.md)与 [冻结架构契约](architecture.md)，并遵守本轮“先插件、暂不开发 Android App”的明确范围。

**结论：首版不能放行。** 原有 113 项测试独立复跑全绿，但新增业务验收与实际 DSH 服务装配发现实质未完成。没有修改生产代码，没有修改或删除任何原测试，没有安装/启用当前 profile，没有启动替代 GUI，没有读取或使用真实凭据，没有执行真实 GitHub 写操作。

## 1. 证据层级及运行环境

| 层级 | 本轮实际做了什么 | 能证明什么 / 不能证明什么 |
| --- | --- | --- |
| 原单元/fixture | 指定 Node 24 全套原测试，包含 fake host/fetch、内存/临时 SQLite、本地 Git 与 bare remote | 原 113 测试通过；不能证明真实宿主接口兼容 |
| 新增业务组合 | [integration.test.js](../test/integration.test.js)调用生产 plugin/control/scheduler/ledger/workspace；无 commit 场景使用实际临时 Git，其余远端为合成对象 | 验证业务路径、状态与副作用顺序；PR gate 隔离测试使用明确标注的 synthetic acceptance，不能作为正式独立审查证据 |
| 实际 DSH 包/服务 | 实际 Electron 以 `ELECTRON_RUN_AS_NODE=1` 访问安装 ASAR，实例化真实 Cordis Context、Loader、ToolsService、SystemPrompt、HostConnectionService、SubagentRuntime | 实际 JS 导出和接口确实执行；不是另写同名 fake 服务。Context、auth stub 和 provider 均在 OS temp 隔离 fixture，未创建真实模型成员 |
| 实际持续模型执行 | 未执行 | 不能声称真实成员启动、续接、限制、停止或实际命令证据闭环通过 |
| 当前实际 GUI | 仅匿名只读探测 `http://127.0.0.1:57532/` 与 `/api/autodev/snapshot`，均 HTTP 401 | 证明现有 URL 有认证响应；无法证明插件注册、面板渲染、owner 操作或现有 GUI 通过。没有截图，无浏览器会话/DOM证据 |
| 真实 GitHub | 未执行；没有获取真实令牌 | 既往建私库 403 仅为依赖报告中的历史权限阻塞，不是本轮再次测量；没有私库/PR 已创建的证据 |

版本由实际运行读取：独立 Node `v24.21.0`；实际 Electron `44.7.0`，其 Node `v24.21.0`；ASAR `dsh/package.json` 为 `0.2.2-rc.1`；插件包 `0.1.0`；本机 Git `2.45.1.windows.1`。ASAR 为 `<DSH_HOME>/resources/app.asar`，长度 213202918 字节，LastWriteTimeUtc `2026-11-04 09:30:40`。这不是注入 fixture 的版本字段。

当前项目没有 HEAD：`git rev-parse --verify HEAD` 退出 1，`fatal: Needed a single revision`；源码/文档仍未跟踪。因此以第 6 节源码 SHA256 锁定本轮精确版本，不宣称有 commit 版本。

## 2. 可重查命令和日志

所有项目命令在项目目录执行：`<REPO_ROOT>`。

### C1：新增验收前的原全套

```powershell
& '<CONSOLE_NODE>' --test 'test/*.test.js'
```

结果：113 项，113 通过、0 失败、0 跳过，退出 0，78252.8193ms。工具 job `pwsh-ec4529863da04f6c` 的最终输出已收取。原 29 项基线中的 ledger 依赖失败与 4 个 GitHub 安全/反馈失败对应测试均仍存在且通过。未修改它们。

### C2：加入独立业务验收后的最终全套

```powershell
$t6Log = Join-Path $env:TEMP 'autodev-t6-af654b7a-full.log'
& '<CONSOLE_NODE>' --test 'test/*.test.js' 2>&1 | Tee-Object -FilePath $t6Log
$t6Exit = $LASTEXITCODE
Write-Output "T6_LOG=$t6Log EXIT=$t6Exit"
exit $t6Exit
```

最终结果：132 项，115 通过、10 失败、7 跳过，退出 1，78007.5769ms；原113项仍全部通过。日志 [Node 全套日志](<<USER_HOME>/AppData/Local/Temp/autodev-t6-af654b7a-full.log>)；job `pwsh-664523da276c4f5d`最终输出已收取。7 个实际 ASAR 专属测试在普通 Node 下明确跳过，必须另执行 C3，跳过不算通过。本轮新增 19 个测试：12 个本地业务/组合测试和 7 个实际 DSH 测试。

### C3：实际安装 DSH 服务及 Loader 验收

```powershell
$env:ELECTRON_RUN_AS_NODE='1'
$t6Log = Join-Path $env:TEMP 'autodev-t6-af654b7a-actual-dsh.log'
& '<DSH_HOME>/DeepSeek Harness.exe' --test 'test/integration.test.js' 2>&1 | Tee-Object -FilePath $t6Log
$t6Exit = $LASTEXITCODE
Write-Output "T6_LOG=$t6Log EXIT=$t6Exit"
exit $t6Exit
```

结果：19 项，3 通过、16 失败、0 跳过，退出 1，9041.2995ms。完整日志：[实际 DSH 日志](<<USER_HOME>/AppData/Local/Temp/autodev-t6-af654b7a-actual-dsh.log>)；job `pwsh-8957412619154a8d`。通过的是实际宿主版本/hash观测、合并通知对应依赖释放、组合 plugin 冷重开恢复门禁；没有把16个失败归为环境不可用。

Electron GUI executable 直接调用在早期 PowerShell 运行曾显示 shell exit 0 而 test runner 报失败；最终命令通过 PowerShell pipeline 等待并显式转发 `$LASTEXITCODE`，实际返回 1。判断以最终命令退出码及 runner 计数共同为准。

### C4：包存在性检查

```powershell
& '<CONSOLE_NODE>' scripts/check-package.mjs
```

结果 exit 0，`ok:true`，无缺失入口/客户端/patch。此检查自己也声明只证明文件存在，不证明宿主加载成功。

### C5：当前 GUI 匿名只读探测

```powershell
curl.exe --silent --output NUL --write-out 'root status=%{http_code}\n' 'http://127.0.0.1:57532/'
curl.exe --silent --output NUL --write-out 'autodev status=%{http_code}\n' 'http://127.0.0.1:57532/api/autodev/snapshot'
```

结果 exit 0，`root status=401`、`autodev status=401`；job `pwsh-5d01bb69fa324b45`。不读取/输出 cookie、token、响应正文。早期 `Invoke-WebRequest -SkipHttpErrorCheck` 因当前 PowerShell 参数不支持而失败，随后使用上述可用只读探测；该早期失败不计入产品失败。

实际包源码可用 C3 的 Electron 配置执行 `test/integration.test.js --inspect-host` 重查。该模式只把安装包源码提取到新建 OS-temp 路径供只读审阅，不导出用户配置/凭据。源码指针包括 [实际 Cordis](<<USER_HOME>/AppData/Local/Temp/autodev-t6-host-source-cN52aT/deepseek-ai_cordis.js>)、[实际 Tools](<<USER_HOME>/AppData/Local/Temp/autodev-t6-host-source-NZVhat/deepseek-ai_dsh-tools.js>)、[实际 Subagent](<<USER_HOME>/AppData/Local/Temp/autodev-t6-host-source-NZVhat/deepseek-ai_dsh-subagent.js>)、[实际 Connection](<<USER_HOME>/AppData/Local/Temp/autodev-t6-host-source-NZVhat/deepseek-ai_dsh-client-connection.js>)、[实际 Loader](<<USER_HOME>/AppData/Local/Temp/autodev-t6-host-source-XDrYGz/deepseek-ai_cordis-plugin-loader.js>)。

## 3. 结构化发现与返修要求

下列问题交回原生产实现者处理；quality-reviewer不修改生产代码。复现测试是需求断言，保留红灯；不得改成“已明确拒绝所以通过”。

### T6-F01 — blocker：真实 Cordis Loader 无法启动入口

定位：[入口](../src/index.js#L19)、[配置读取](../src/index.js#L41)。C3 中实际 Loader 导入成功（`imported:true`），fiberState=3，启动报 `cannot get property "workspacePath" without inject`。入口 `inject=[]`，却访问未声明的 `ctx.workspacePath/cwd/subagents/tools/connection` 等；读取工作区也未对接实际 `workingDirectory` 服务。config仅有dataDir，没有实际项目/安全GitHub端口装配来源。

requiredFix：使用实际 Cordis 服务注入及实际工作区接口，声明必要服务/受支持可选服务；明确宿主版本和必要能力不足时的只读状态。补真实 Loader 正常启动/卸载/重载验证，验证账本锁与调度/监听释放，不只绕过第一字段。

### T6-F02 — blocker：真实 ToolsService schema 不兼容

定位：[工具定义](../src/host/tools.js#L78)、[注册](../src/host/tools.js#L153)。真实 ToolsService 第436行要求 `definition.output={schema,render,presentationMeta?}`，当前给 `outputSchema` 与顶层 `render`，直接抛 `TypeError: tool "autodev_snapshot" must declare output { schema, render, presentationMeta? }`。实际定义使用 `parameters`，当前给 `inputSchema`，修复 output 后还须修复入参投影；模型调用 identity 也需从实际 exec.agent/live Agent 读取，不能仅依据 fixture 的 invocation.sessionId。

requiredFix：按实际工具定义注册六个工具，核对实际schema投影/执行上下文/输出text-parts协议；通过原生与PTC实际执行路径验证模型输入身份不能自填，不覆盖现有工具。

### T6-F03 — blocker：实际 Connection Request/Response 协议不兼容

定位：[身份解析](../src/host/routes.js#L95)、[exact路由](../src/host/routes.js#L198)。实际 HostConnectionService `createSharedFetchHandler` 在owner门禁后给 route.fetch 标准 Request；当前插件还要求 request.principal，GET与POST均返回普通对象 `{status:401,...}`，control调用数为0。真实 fetch期待 Response；URL query和body也不在 fixture 的 request.query/request.body 上。fallback分支也把真实 `admit()` 的 `{peer}` 包装误作peer本身。

requiredFix：适配实际认证承载与标准 Request/Response，保留真实Host/Origin/owner拒绝、请求体上限和no-store；处理 `.admit()` 返回的 `{peer}|{rejection}`。复验实际owner GET、POST、401/403、413/415、409重读，不靠额外伪造principal字段。

### T6-F04 — blocker：真实 subagent 生命周期、身份和事件未对接

定位：[start spec](../src/host/subagents.js#L139)、[message](../src/host/subagents.js#L188)、[interrupt](../src/host/subagents.js#L209)、[drain](../src/host/subagents.js#L236)、[订阅](../src/host/subagents.js#L258)。真实 startActivation 要 `spec.provider` 和 `spec.request`（其中 parent 为 exact live Agent、prompt/agentOptions/composition等），当前spec缺这些；实际runtime对同形spec报 `NO_PROVIDER` for `undefined`，适配器仅返回 START_FAILED，provider执行数0。缺live parent应先明确PARENT_UNAVAILABLE。消息sender用字符串 `autodev`、drain parent用字符串 `root`、interrupt authority用字符串也不符合实际身份协议。真实发布 `subagent/start`/`subagent/end`，插件订阅 `subagent`，C3中实际结束事件未进入监听。

requiredFix：以真实根 live Agent 建立/恢复直接子成员，精确 backend/provider 与 LLM route 分离，按实际支持的 host消息source和queue/steer接口发送；实际sessionId用于中断/回收，正常结算/停止事件持久化且旧代次被围栏；不得用硬编码root/autodev伪造身份。实际无父会话时诚实阻塞，不触发模型或外部副作用。

### T6-F05 — blocker：角色工具/文件权限没有强制安装，仍允许派工

定位：[capabilities](../src/host/subagents.js#L75)、[startMember](../src/host/subagents.js#L122)、[scheduler](../src/core/scheduler.js#L68)。生产源码没有实际 `tools.restrict`/`tools.guard` 或等效composition/文件责任guard。capability为unsupported/unverified仍被scheduler派工，新增测试见返回ok:true且start调用发生。只把role写进spec无法限制队长通用写/命令，也不能保证工程师文件责任或验收只读。

requiredFix：派工前在实际成员上下文安装/验证allowlist和执行guard，覆盖scoped工具/PTC、文件/资源责任、开工复述前禁写及冷恢复重装；必要能力未核实则不启动成员。增加真实有效工具集及拒绝执行证据，不能只加prompt。

### T6-F06 — high：启动/停止控制没有完成实际协调闭环

定位：[project.start](../src/core/control.js#L461)、[pause/stop](../src/core/control.js#L473)、[入口事件](../src/index.js#L115)。公开配置+授权+start返回running但不创建/启动captain，账本成员仍为空。已派工任务后用户stop只把状态改为stopping；host interrupt调用数0，且无回收结算编排。消息入账后也未见自动调用deliverMessages的入口。

requiredFix：公开启动建立独立只读captain，按需建立/复用工程师/reviewer/critic，真实会话驱动拆解和调度；pause/stop/reassign先关admission再实际中断并确认quiescence，记录可见控制结果；内部唤醒覆盖普通消息/结果/交接，不要求用户手工登记成员或持续调用私有scheduler。无可用模型时应保留明确阻塞，不偷偷切模型。

### T6-F07 — high：用户授权修复PR反馈后没有返修任务

定位：[feedback.decide](../src/core/control.js#L804)、[账本decision](../src/core/ledger.js#L2374)。defer不建任务符合预期；repair也只写feedbackDecision，repair任务数量仍0，不能派发或追踪复验。原control测试中“repair后任务数不变”的断言与冻结契约冲突，应由原实现者按真实用户决定创建待办工作的语义修复，不能拿该绿灯覆盖需求。

requiredFix：用户repair决定原子创建可追溯、带PR/反馈/原工程师/原reviewer关联的返修任务，经过预算/文件/依赖门禁才派发；重新自检与原验收者复验新版本。defer不派工，重放不重复建任务，不自动外部回复。

### T6-F08 — high：新项目私库与必要Git准备没有业务入口

定位：[workspace inspect](../src/github/workspace.js#L194)、[prepareBranch](../src/github/workspace.js#L280)、[project.settings schema](../src/core/contracts.js#L377)、[PR prepare](../src/core/control.js#L663)、[GitHub装配](../src/index.js#L101)。授权的无commit临时Git依然只有BASE_REQUIRED；未建立base。owner/repo目标无法从公开项目设置进入（repository字段INVALID_INPUT），只有孤立GitHub client方法。`apply()`无法得到ports.tokenProvider，常规装配githubClient仍null。PR prepare只 inspect→POST，不调用prepareBranch/commitAndPush；新增次序测试得到 `inspect,post`。

requiredFix：设计并实现不含密钥的owner/repo/private/base/允许初始化基础文件配置和真实安全凭据来源；授权后安全建立必要base和任务分支，创建/核实私库、配置受控remote，完成仅本需求commit/push再POST非空PR，保护用户已有未提交内容。403/不明结果持久阻塞并按目标GET核对后人工恢复。若复用其他公开配置/action形状，更新冻结契约与测试，业务能力要求不降低。

### T6-F09 — blocker：PR写入前未绑定实际工作区与已审查snapshot

定位：[PR prepare inspect](../src/core/control.js#L668)、[PR head记录](../src/core/control.js#L737)。新增测试冻结snap-1的head=a/digest=reviewed，workspace inspect返回head=c/digest=changed；control仍POST一次并采用返回head=c。synthetic acceptance仅隔离测试control的交付阶段，未冒称实际审查；源码也未将inspect与ledger snapshot比对，且commitAndPush中的digest门禁未被调用。

requiredFix：外部写入前核对真实HEAD/base/完整dirty与untracked内容digest以及验收快照；有变化必须重新自检/独立复验。commit/push产生的新commit与已审查内容的映射需可信，PR响应/对账head必须匹配受审版本，不能直接把远端任意新head写作accepted。

### T6-F10 — high：不确定PR操作可被新requestId再次POST

定位：[PR prepare reservation](../src/core/control.js#L686)。第一次合成POST结果未知，GET没有唯一匹配，持久化uncertain；第二次相同需求、新requestId又POST，计数2而预期1。同requestId成功响应幂等不等于外部副作用幂等，失败响应未持久化且未检查现有uncertain业务operation。

requiredFix：按project/requirement/已审查snapshot/目标owner-repo-head-base持久化副作用身份；有reserved/running/uncertain/permission_blocked时先GET对账或阻塞，禁止新requestId绕过。包括2xx身份异常、崩溃和403人工恢复，不以自动重新POST恢复。

### T6-F11 — high：PR反馈决定忽略用户expectedRevision

定位：[feedback.decide](../src/core/control.js#L808)，同类PR路径也使用revisionOf。用户先读取revision N，另一操作更新N+1，再发送N的repair决定，control返回ok:true并覆盖当前决定；现有project.update的revision测试未覆盖这个路径。

requiredFix：统一在action admission验证expectedRevision，在外部异步等待后的落账另作精确operation/run/snapshot校验；不能用读取当前revision替换用户提交的revision。新增 stale反馈/合并/PR准备等动作覆盖，确保拒绝时无副作用。

### T6-F12 — high：可信证据只有工厂，没有实际工具/运行事件采集装配

定位：[证据工厂](../src/host/evidence.js#L192)、[入口装配](../src/index.js#L90)。本轮全仓引用核对：captureToolReceipt/captureRuntimeReceipt的生产调用只在evidence工厂自身导出；没有实际Tools `tools/result`、job完成/实际运行事件→受控命令/snapshot/artifact的订阅。现有测试通过手动直接调用capture构造可信记录。当前Git executor也只从ports或假设的ctx属性取得，常规入口未接真实受控执行器。

requiredFix：订阅真实宿主执行上下文与最终结算，校验命令/cwd/attempt/snapshot/真实开始结束/exitCode，捕获和脱敏完整artifact并计算实际digest；异步未结算/截断/缺事件必须unknown/not_run阻PR。用实际执行一次成功/失败/异步命令证明采集，不能由模型传JSON的passed或测试直接capture冒充。恢复后持久证据应可重新核对，不能靠易失可信ID集合当完成证明。

## 4. 需求覆盖矩阵

| 06 / t1 必要范围 | 本轮证据 | 结论 |
| --- | --- | --- |
| 原基线29项5失败关闭 | C1及C2原ledger/GitHub测试 | 原回归通过，原测试未删 |
| 单需求内并行、依赖、文件/资源锁、旧代次 | 原ledger/scheduler测试，新增组合cold reopen | 本地账本/fixture通过；实际成员文件guard未完成 F05 |
| 本机持久、服务锁、迁移备份、重启人工继续 | 原ledger多进程/恢复测试；新增plugin冷重开保留用户文件、旧attempt不可完结、普通tick不恢复 | 本地通过；未重启运行中DSH或证明实际旧模型已停止 |
| 队长只读、身份注入、开工复述、独立验收 | core/acceptance伪造/独立性测试通过；真实工具/生命周期测试失败 | F01/F02/F04/F05/F06，未实际通过 |
| 真实执行证据与PR阻断 | evidence工厂/acceptance fixture通过；真实事件未装配 | F12；不能把fixture capture说成实际命令执行 |
| Critic五触发/一轮/先草稿再裁决 | 原acceptance测试通过 | 规则fixture通过；实际critic成员未启动，仍待F04/F06修复后实证 |
| 消息六键合并、分批/告警/背压/stop单独队列 | 原scheduler/ledger测试通过，实际event测试失败 | 本地队列通过；实际自动投递/queue-steer/停止未完成 F04/F06 |
| 当前工作区/用户未提交修改保护 | 原workspace实际临时仓已有无关staged/unstaged/untracked保护测试通过；组合cold reopen保留用户文件 | 适配器局部通过；常规交付编排未接 F08 |
| 新建无commit项目安全base/非空PR | 新增实际临时Git测试失败 | F08，不把BASE_REQUIRED当完成 |
| 私库owner/repo配置、创建及403恢复 | GitHubClient fake fetch单元通过；公开配置/实际入口缺失 | F08；真实403仍外部权限阻塞，未建库 |
| 必要验收后提交/push/PR，版本绑定 | 新增步骤/审查后变化/未知POST测试失败 | F08/F09/F10 |
| PR反馈汇总、用户决定repair/defer | 原汇总/defer通过；新增repair与stale决定失败 | F07/F11 |
| 用户通知合并核对head/merged，解除正确依赖 | 新增GET wrong-head拒绝→correct-head仅解除req-1依赖；req-4依赖仍blocked | 本地组合通过；未真实GitHub核验 |
| 现有GUI轻量工位、总表、队长计划 | 原16个client测试通过；当前57532仅匿名401 | 实际GUI未验证，不能通过 |
| 真实Loader/宿主装配 | C3实际安装包的六类接口失败 | 阻塞，F01–F05/F12 |
| Android试点 | 本轮明确先插件 | 本轮不开发、不产APK，不据此宣称试点完成 |

## 5. 复验前提与证据限制

普通返修应回到原工程师，quality-reviewer复验新增红灯和必要的旧回归。先修真实入口/Tools/Connection/subagent/guard/采集，才能进行实际成员生命周期与GUI联调。测试中未绑定真实父Agent的case应在修复后诚实返回PARENT_UNAVAILABLE；真正成功启动/回收需要另有可审查且受权限限制的真实root fixture，不能制造假的parent字符串。

当前没有可用浏览器控制或经本任务授权的活跃profile安装证据。本任务明确不得无确认安装；因此GUI保持未验证，未请求临时提升权限，也未启动替代服务。真实GitHub只有在项目身份及远程操作明确授权、通过安全来源取得凭据后核验；历史403未解决前不能标已交付。fixture中所有账号、PR、token、provider均为合成，不能当真实服务成功。

## 6. 精确版本指纹

源码未有HEAD，以下SHA256于最终测试同时读取。quality-reviewer只新增本测试和本记录，未改下面生产文件。

| 文件 | SHA256 |
| --- | --- |
| [package.json](../package.json) | `3395508f85caf2bce3d8f9d810d9294a98282918ea02afe22a90560b89d59793` |
| [入口](../src/index.js) | `ae5620db1c8caaf8921f6718d0fb641af8942c235d65fc85a7c12fc35c02efba` |
| [contracts](../src/core/contracts.js) | `01e2b97de42ffe9d53dc10c1f7f5c0f9a3ea547c6cf6326ba9d9288320888d79` |
| [ledger](../src/core/ledger.js) | `2ccbce24fc327b1e53ef7e5e43a52d15eebd19cb69c2a47b7a5fb1f2d2e8dfa5` |
| [scheduler](../src/core/scheduler.js) | `d2d4a38ed50469ca47c777a56c3816482cec8518a291a9ed16cae05c9a4fde2f` |
| [control](../src/core/control.js) | `fde24f3e1dc3348f821840432c6ccfd29fdd60ec8c6e7f2fe422cc2144e4b9d0` |
| [acceptance](../src/core/acceptance.js) | `01cc9c48b34f7d80128d7e6bc480c4496cf8d54bbe83a7970e985e7ceee89d2f` |
| [subagents](../src/host/subagents.js) | `cd2af242c8ff24d6d216dedb9491ed103ef57dd75b1205b9258ea82583517b63` |
| [tools](../src/host/tools.js) | `d815d5bffd887b88937d7c2c2c6ae70cb772de6c5b16162d0a802ff6ea5c8290` |
| [routes](../src/host/routes.js) | `ad9c839febdd9ff8bce546fd048e26873ea334baff490083322e2c2680d332a9` |
| [evidence](../src/host/evidence.js) | `babc613c6673ead48783b6ca41cf693bb9d68f044916f748c2166db6a9d3ffe1` |
| [GitHub client](../src/github/client.js) | `30f15b234ac6a2403d91373e13b691effab3d422ebb443bff59d1a785e6194b2` |
| [workspace](../src/github/workspace.js) | `a52c21db13ceac8e9a311c85561a38f0739c143b6c78446265630b522fe171a3` |
| [client bundle](../src/client/bundle.js) | `332dd2aba488f4df32c1e5abef5456810d0df2555bc083dec31f2266b06e42e7` |
| [新增集成测试](../test/integration.test.js) | `16a9dc11c6ee9857d247c4897b37cf9275e044570909705301dc481c042bdc01` |

实际ASAR中已执行的包入口hash：

| 实际包 | SHA256 |
| --- | --- |
| @deepseek-ai/cordis-plugin-loader | `4f0a93a1ef5bb09bd6e1c64b30df11be25efd46c316b9505c5ddf308974367a6` |
| @deepseek-ai/dsh-tools | `1889cbf718d64518dd83245d4dba1e1f080b2c5326259c3ed5b1be7a7666a2bd` |
| @deepseek-ai/dsh-subagent | `5aad8aadee1879f1e8a878431630f885adbe6f9ee9cb1832838abbc56bc1fbea` |
| @deepseek-ai/dsh-client-connection | `0ebcca7583e082716f79b0b55bc1749d48269cc8db2989b043b321b57abd3684` |
