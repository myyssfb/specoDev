# t24 复审（round 2）：pass（附交付前残余风险）

复审日期：2026-12-01，Asia/Shanghai；审查者：reviewer-ds；任务 t24，attempt `80886b22-33c5-494c-8fc9-b26999220295`。复审对象为 t23 对 t22 三项 findings 的修复（R1/R2/R3），审查者未参与 t23 实现，本轮只写本文件；未改 src、test、verification.md，未安装/启用活跃 profile、未启动替代 GUI、未接触真实密钥或执行真实 GitHub 写。

## T24-1 裁决

**pass（功能审查通过）；附 1 项交付前必须修复的残余风险 R4（测试文件编码）。**

R1（medium）、R2（low）、R3（low）均按 requiredFix 关闭，独立重跑 Node/Electron 全绿，旧断言与 t12/t15 历史未被删除或改写；未发现新增 blocker/high。R4 不影响本次功能审查通过，但要求 t8 交付前修复（见 §T24-5）。

本裁决仍**不放行端到端产品验收**：真实 GUI 57776 面板/owner 操作、真实模型成员派工、授权 GitHub 私库/PR 与远端 push、活跃 profile 内 job 结算采集均未验证。

## T24-2 独立重跑（不采信 t23 自报）

| 入口 | 计数 | 退出码 | 耗时 | 日志 |
| --- | --- | --- | --- | --- |
| Node24 全套 `--test 'test/*.test.js'` | **171 tests / 147 pass / 0 fail / 24 ASAR skip** | **0** | 144353.7ms | `%TEMP%/autodev-t24-node.log` |
| 实际 Electron+DSH 0.2.2-rc.5 `--test test/integration.test.js` | **43 tests / 43 pass / 0 fail / 0 skip** | **0** | 170943.5ms | `%TEMP%/autodev-t24-actual-dsh.log` |

Node 171 = 上轮 168 + 3 新增（control/routes/host 各 1），无旧用例删除；24 skip 仍为 actual-DSH 专属。Electron 43 项与 t21 一致，T12/T15/T18/T21 证据（passed/exit0、漂移仅 snap-before/unknown、exit7 failed、取消 SIGTERM/unknown）全部保持。

受验指纹（本轮实际字节）：

| 文件 | SHA256 |
| --- | --- |
| [index.js](../src/index.js) | `eea5eba28c1aacb7912001733e42365aa2f77a3f293d240c0f43f3f7d5687c56` |
| [control.js](../src/core/control.js) | `404ba5d3c9d3ec5d316e663743770d95ff653a50c1eb0d38dec596f8bb5bedfe` |
| [subagents.js](../src/host/subagents.js) | `d8184ee15453bd994be2b7f8bff4db2bf5abeadbdb3f70103c1b79e40f68bfbe` |
| [routes.js](../src/host/routes.js) | `c5fccb76e15b6b61d912bc9be56b092c10b69e6eb20ffef013ad5994282f62c7` |
| [architecture.md](architecture.md) | `fbb9f2432b14cdf0560efdafcb6b00e090acebf998faded46ae1aa266adb0537` |
| [README.md](../README.md) | `ad05b59e6d8658cc6ed1dea3433ded5361429fe1388a282dd5ed8bc40b0540d2` |
| [control.test.js](../test/control.test.js) | `1c5b00fe26883491cdb9654a2b0da3e7e6058f09d6730d369735df798f8d7853`（编码见 R4） |
| [routes.test.js](../test/routes.test.js) | `68588cfa0c23e81fcdce21dd36dbf2d86bbf7632ebeefd75aa5e0cc5562900d9` |
| [host.test.js](../test/host.test.js) | `7f6d461a03d83c7af2216cb7944116da20bf475d72d914be41c5f3ef69e83204` |

## T24-3 R1/R2/R3 关闭核对

| 发现 | t23 修复 | 本轮独立证据 | 结论 |
| --- | --- | --- | --- |
| R1 project.create 未绑定宿主工作区 | [control.js](../src/core/control.js:111) 新增 `workspaceRoot`；`canonicalWorkspaceRoot`（118-131）realpath + Windows 小写折叠；[project.create](../src/core/control.js:722) 不一致抛 `WORKSPACE_MISMATCH` 且先于落库；[index.js](../src/index.js:198) 注入插件 workspace；[routes.js](../src/host/routes.js:18) 映射 400 | Node 测试 `project.create is bound to the host current workspace root`（control.test.js:721）与 `the authenticated action route rejects a project outside the host workspace without writing`（routes.test.js:234）均通过；后者断言拒绝后 `ledger.getProject('route-other')===undefined`、状态 400、同路径创建成功且 workspace 正确 | 关闭 |
| R2 captain allowlist 含 todo_write | [subagents.js](../src/host/subagents.js:99) captain 集合移除 `todo_write`；engineer/reviewer/critic 保留 | Node 测试 `captain stays read-only: session todo, file and command tools are denied while the engineer keeps its session todo`（host.test.js）通过；断言 captain `todo_write` 返回拒绝字符串、engineer 仍 undefined、captain `write/pwsh` 拒绝 | 关闭 |
| R3 架构未同步 verify 能力 | [architecture.md](architecture.md:50) 扩 verifyCommands 字段；[architecture.md](architecture.md:164/166/170) 补 `createControl workspaceRoot`、`autodev_verify→verification.run`、background/waitForVerification；[README.md](../README.md:52) 固定命令与异步 handle 说明 | 文档字段与实现 [tools.js](../src/host/tools.js:41)、[contracts.js](../src/core/contracts.js:423)、[verification.js](../src/host/verification.js:88) 一致；仅文档变更，未改实现语义 | 关闭 |

旧断言保持：Node 171 = 原 168 + 3 新增，未删除/改弱；t12/t15 历史在 verification.md 原文保留；未验证边界仍如实标注（本轮重跑不含真实 GUI/模型/GitHub 操作）。

## T24-4 安全与边界复核

- 凭据、队长只读、未知/同名 scoped 拒绝、外部写门禁、PR 后无自动合并/发布/回复：本轮未改相关实现，Node/Electron 回归全部保持（详见 [review.md 原 t22 §5] 与 t21 记录）。
- t23 仅改 `createControl` 参数、`project.create` 前置比较、captain 集合与文档/测试；未扩大任何写/命令能力。
- 真实 GUI 57776、真实模型成员、授权 GitHub 私库/PR/远端 push、活跃 profile 内 job 采集仍未验证；本次 pass 仅表示本地实现与契约审查通过，不等于端到端产品验收。

## T24-5 残余风险 R4（medium，交付前必须修复）

- 位置：[test/control.test.js](../test/control.test.js) 新增测试段（约 offset 32791–32830）。
- 事实：t23 写入的中文字符串（`name: '当前工作区'`、`goal: '绑定工作区'` 等）以 GBK 字节落盘，共 26 个非法 UTF-8 字节；文件整体不再是有效 UTF-8（`TextDecoder fatal` 失败，本审查的 read 工具无法读取）。Node 仍能执行且断言通过（乱码只出现在 name/goal 数据，不参与比较），本轮 171/147 pass 不受影响。
- 影响：破坏仓库编码一致性，UTF-8 工具链/编辑器/审计无法正常打开该测试文件；若原样进入 t8 交付包，属于交付卫生缺陷。
- requiredFix：把该测试段中文改为 UTF-8（或英文），确认文件通过 `TextDecoder('utf-8',{fatal:true})`；重跑 Node 全套（预期仍 171/147/0/24）；随后方可进入 t8 交付。该修复不改变任何断言语义。

### T24-5.1 R4 修复复核（2026-12-01 16:12，追加备注，不改原裁决）

captain 已直接修复 R4：把 test/control.test.js 中 4 段 GBK 中文常量转为 UTF-8，只改编码、断言语义不变；文件新 SHA256 `0b477a78b17ecb5e94e0ea543b19212459b519dceadd1c3bb0cec84cb42b4ce6`（原 `1c5b00fe…`）。审查者独立核对：全仓 `src/test/docs/scripts`、`README.md`、`package.json`、`cordis.patch.yml` 共 36 个文本文件严格 UTF-8 解码全部通过（bad=[]）；`node --test test/control.test.js` = **16/16 pass，exit 0**，其中 `project.create is bound to the host current workspace root` 仍通过。R4 关闭；原 t24 verdict=pass 与 §T24-5 的历史记录保持不变，t25 交付检查可据此复核。

## T24-6 复审结论

R1/R2/R3 关闭，七项 acceptance 证据充分，**verdict=pass**；R4 作为交付前条件跟踪（修复后由交付审查复核，不需要新的功能复审轮）。t8 不得以“已通过正式审查”替代真实 GUI/模型/GitHub 实机验收。

---

# t22 正式审查（round 1）：needs_revision（历史）

审查日期：2026-12-01，Asia/Shanghai；审查者：reviewer-ds；任务 t22，attempt `e4defc74-35b2-4d7b-8bd3-f2d6a253c377`。审查对象为 t19 产出（U4-F01~F05 修复）＋ t21 独立复验证据 ＋ 依赖模块 t2（核心）、t3（GitHub）、t4（界面）、t5（宿主）。

独立性声明：审查者未参与 t19 实现，也未修改任何 `src/` 生产代码；t21 复验只改了 `test/integration.test.js` 与 `docs/verification.md`。本轮只写本文件，未改 src、test、verification.md，未安装/启用活跃 profile、未启动替代 GUI、未接触真实密钥、未执行真实 GitHub 写。

## 1. 裁决

**needs_revision（不通过，交回实现方）。**

首版功能范围完整、U4-F01~F05 已真实关闭、安全主链路（凭据、队长只读、未知工具、外部写门禁、PR 后不自动合并/发布/回复）均成立；但存在 1 项 medium 契约偏差（`project.create` 未绑定宿主当前工作区）与 2 项 low 偏差（队长 allowlist 含 `todo_write`；冻结架构未同步 `autodev_verify`/扩展 verifyCommands）。三项都有明确 requiredFix，修复成本低；修复后由原审查者复验，不需要新上下文。

本裁决不放行产品首版交付：真实 GUI 57776、真实模型成员派工、授权 GitHub 私库/PR 与远端 push、活跃 profile 内 job 结算采集仍未验证（见 §6），本地 Electron ASAR 测试不等于端到端产品验收。

## 2. 证据来源（可重查）

| 证据 | 结果 | 位置 |
| --- | --- | --- |
| Node24 全套（t21 attempt 独立执行） | **168 tests / 144 pass / 0 fail / 24 ASAR skip / exit 0 / 140.3s** | `%TEMP%/autodev-t21-node.log` |
| 实际 Electron + DSH 0.2.2-rc.5（t21 attempt 独立执行） | **43 tests / 43 pass / 0 fail / 0 skip / exit 0 / 176.3s** | `%TEMP%/autodev-t21-actual-dsh.log` |
| 新增取消反例单跑 | 1/1 pass / exit 0 | `%TEMP%/autodev-t21-cancel-pattern.log` |
| U4 逐条复验矩阵 | F01~F05 全部关闭，含源码位置与实际计数 | [verification.md](verification.md) T21-3 |
| 生产源码指纹 | subagents `aacca007…`、index `b8b70a8…`、verification `4de45ce…`、tools `25ca16d…`、evidence `babc613…`、contracts `9b5d265…`、control `f476be1…`、execution `e114c18…`、ledger `7707a1a…`、workspace `5e0f421…` | [verification.md](verification.md) T21-2 |
| 历史失败记录 | t12（round 3）仍失败、t15（U4 阶段）仍为升级未通过，原文未被改写 | [verification.md](verification.md) 历史段 |

审查同时直接读取了 [06 用户确认](../06-需求确认与首版范围.md)、[architecture 冻结契约](architecture.md)、[runtime-execution-repair.md](runtime-execution-repair.md)、`src/index.js`、`src/core/{contracts,control,acceptance,ledger}.js`、`src/host/{subagents,tools,routes}.js`、`src/github/{client,workspace}.js`、`src/client/bundle.js`，未仅依赖实现方自述。

## 3. 需求范围覆盖矩阵（06 §9 / architecture §10）

| 06 首版工作包 | 实现落点 | 本地可核证据 | 状态 |
| --- | --- | --- | --- |
| DSH 宿主能力锁定与插件加载 | `src/index.js`（Cordis `apply/inject=['tools']`）、`src/host/subagents.js` 服务发现、`src/host/routes.js` | Electron 43/43；`T6 actual DSH: actual Cordis Loader…` 真实加载/dispose；`T10 normal Context service discovery` | 本地通过；真实 GUI 安装未验 |
| 项目与计划（持久任务账、总表、队长计划、UI/对话调整） | `src/core/ledger.js`（schema v2）、`src/core/control.js` 投影、`src/client/bundle.js` | Node 账本/计划/快照用例；client 16 项；`T6/T10` 项目、计划、面板 | 本地通过；真实面板未验 |
| 单需求持续运行（自动拆解/派工/验收/返修，一项需求内并行） | `src/core/scheduler.js`、`control.js task.dispatch`、`acceptance.js` | `tick dispatches parallel work inside one requirement`；依赖/成员/文件锁/返修任务用例 | 本地通过；真实模型成员未验 |
| 恢复与治理（交接、代次、有限重试、预算、暂停/停止、重启等待用户） | `ledger.js` 单写者/冷恢复、`scheduler.js`、`control.js pause/stop/resume` | `service lock…`、`cold restart fences…`、`late result from an older generation`、`safe retry is bounded…`、`attempt count and wall-time budgets…` | 本地通过 |
| 首批三项（消息合并、开发前复述、按需 Critic；告警/分批/背压） | `ledger.enqueueMessage/reserveDelivery`、`attempt.restatement`、`acceptance.computeTriggers` | `messages merge safely…`、`byte batching…`、`restatement` 用例、`five confirmed conditions trigger a Critic round` | 本地通过 |
| 验收与证据（独立上下文、真实命令/版本绑定、不足不建 PR） | `src/host/evidence.js`、`verification.js`、`acceptance.js` | `T12 actual DSH` 真实进程 receipt `passed/exit0`；`T15` 漂移 `snap-after` 无 passed；`assertPrEligible` 多重门禁 | 本地通过；真实 job 结算采集未验 |
| 当前工作区与 GitHub（不默认 worktree、单文件负责人、任务分支、保护无关修改、私库/提交/PR） | `src/github/workspace.js`、`client.js`、`control.js pr.prepare` | 真实临时 Git：branch/commit/push 计数、hook 改树阻断、二进制 blob 比对、无关改动保护；`T12/T15` 组合 | 本地通过；真实远端写未验 |
| PR 后续（独立下一需求、依赖等待用户通知、反馈汇总不自动回复） | `control.js pr.feedback.refresh/decide/merge.notice`、`ledger` awaiting_merge | `feedback is fetched and summarized but never auto-repaired`、`user merge notice…`、`autoReply:false` | 本地通过；真实 GitHub 反馈未验 |
| 可视化（轻量工位/总表/队长计划/依赖/证据/PR/控制、界面与对话同门禁） | `src/client/bundle.js`（PANEL_KEY `autonomous-dev-team`、main slot、同源 GET/POST） | client 16 项；`bundle is a package-name-matched DSH ModuleLoader artifact…`；`T6 actual DSH: all plugin tools register` | 本地通过；真实 GUI 57776 面板/owner 操作未验 |
| Android 离线试点 | 无 Android 代码或构建产物 | 仓库 `src/` 无 Android/App 目录；按用户确认“先完成插件” | 符合“不开发 App” |
| 试点交付（测试 APK + PR） | 不在本轮范围（Android 由用户后续用插件开发） | — | 不适用；不得声称已交付 |

架构冻结契约的模块边界、单写者、身份 Actor、action 信封、HTTP 路由、工具映射、GitHub 403/不确定恢复、证据信任边界均有对应实现与测试；未发现静默裁剪的功能工作包。

## 4. U4-F01~F05 关闭核对（以 t21 为准）

| 发现 | 源码实现 | t21 独立证据 | 结论 |
| --- | --- | --- | --- |
| U4-F01 权限未绑当前 attempt/项目；冷恢复未重建拒绝 | `subagents.js:227` roleGuard → `ledger.js:1983` assertExecutionLease（running/runId/session/attempt/generation/资源锁）；`stopMember` 先 revoked；`onAgentCreated` 持久身份 revoked fence | 合法写 `writes=1`、serial 首写 `writes=1`；终态 `lateIsError=true`；冷恢复 `writes=0`；Node lease/revoked/cold 用例 | 关闭 |
| U4-F02 名字子串授权后门 | roleGuard 无正则；精确 `ROLE_ALLOW` + `processProducers` + `trustedDefinitions`；`autodev_verify` 仅 `verification.run` | captain `pwsh` bodies=0；越界 write writes=0；同名 scoped verify bodies=0；host.test.js 独立断言工具集合 | 关闭 |
| U4-F03 完成时错绑最新 snapshot | `verification.js:17` 冻结 manifest；`captureExecution` 固定 pre-snapshot；`normalizeToolReceipt` 核对 latest/digest/definition/lease | 漂移 `snap-after` 无 passed，仅 `snap-before/unknown`；Node background 用例 | 关闭 |
| U4-F04 固定 commandId 与异步 handle 缺失 | `tools.js:41` → `control.js:927` → `verification.js:88`；background 经 jobs.start；wait 真实 promise | exit0 passed、exit7 failed、timeout/missing unknown、stop 取消 SIGTERM/unknown/exitCode null；generic unknown 且 cursorReads=0 | 关闭 |
| U4-F05 hook 改真实提交树仍 push/POST | `workspace.js:166/193/504` 读 tree/blob、核对 HEAD/base/parent，push 前后双 proof，失败保留 commit | Git hook 改字节：`pushes=0/posts=0`；Node 真实 Git 用例 | 关闭 |

t12/t15 历史失败结论在 [verification.md](verification.md) 原文保留，t21 未改写；本轮也未把历史失败改判通过。

## 5. 安全检查

| 检查项 | 实现事实 | 结论 |
| --- | --- | --- |
| 凭据只经注入提供器 | `index.js` config 白名单不含 token；`githubTokenRef` 只接受引用名；token 仅 `credentials.resolve(ref)` 或注入 `ports.tokenProvider`；`client.js` 每请求取 token，URL/body 发送前查原值/编码变体，响应/key 脱敏，异常安全映射 | 通过 |
| 凭据不进提示词/仓库/日志/任务账/客户端 | promptPackage 不注入 token；dataDir/evidence 在仓库外；`verification.js` artifact 脱敏 `Bearer/ghp_`；ledger export 只含 capability 名/来源；bundle 只同源 GET/POST、无 token 字段、`IDENTITY_KEYS` 拒绝 token | 通过 |
| 队长不可通用写或执行 shell | `subagents.js:99` captain allowlist = READ_TOOLS + autodev_snapshot/plan/task/dispatch/guidance/review + todo_write；无 write/edit/apply_patch/命令工具；执行前 roleGuard 双重检查（可见 schema + guard） | 基本通过；`todo_write` 见 R2 |
| 未知/同名 scoped 工具拒绝 | roleGuard 要求 `tools.get(name,agent,toolSet)===trustedDefinitions.get(name)`；无名字正则；T12/T15 反例 0 执行 | 通过 |
| 外部写有版本与内容门禁 | `pr.prepare`：assertPrEligible→workspace blockers→snapshot HEAD/base/digest→prepareBranch→commitAndPush（真实 tree proof）→POST→head 校验；403/不确定持久化并只 GET 对账 | 通过 |
| PR 后无自动合并/发布/回复 | `client.js` 仅 createPullRequest/getRepository/findPullRequests/getPullRequest/listReviewFeedback，无 merge/publish/reply 写；`control.js` feedback 返回 `autoRepair:false/autoReply:false`；merge 只 GET 核对 | 通过 |
| 模型不能伪造身份/授权/证据 | `contracts.js` action 拒绝 actor/role/memberId/userApproved/authorization 等；Actor 由 host 注入；evidence 仅私有 WeakSet receipt 可信；acceptance 校验独立性与 snapshot | 通过 |
| 用户专属动作不可被模型升级 | control `USER_ONLY` 集合（create/authorize/start/resume/pause/stop/settings/export/feedback.decide/merge.notice）只接受 user actor；模型工具不暴露这些 type | 通过 |
| 工作区边界 | `project.create` 的 workspace 只经 `ledger.js:1006` canonicalWorkspace（绝对/存在/realpath），**未与宿主当前工作区绑定** | 不通过，见 R1 |

## 6. 未验证边界（不得当作端到端验收）

- 真实 GUI `http://127.0.0.1:57776` 的 main 面板注册/刷新、owner 会话、Connection 认证与真实浏览器操作：未验证。
- 真实模型成员派工执行（实际 AgentFactory/模型路由、活跃 profile 内 guard 安装与工具调用）：未验证。
- 授权 GitHub 私库创建、真实 PR、远端 push、真实反馈读取与用户合并通知：未验证；历史 403 仍只是外部权限报告。
- 活跃 profile 内 `tools/result`/job settled 的真实采集：未验证；测试使用实际 ASAR 模块与真实本地进程，但不是端到端产品运行。
- 多 live root 时仍需显式 `parentSessionId`。
- 上述边界在 t19/t21 与本文均已如实标注；本轮不以本地 Electron ASAR 测试冒充产品验收。

## 7. 结构化发现

### R1（medium）— `project.create` 未绑定宿主当前工作区

- 位置：[control.js](../src/core/control.js:702) `case 'project.create'` 直接 `ledger.createProject(payload)`；[ledger.js](../src/core/ledger.js:1006) `canonicalWorkspace` 只校验绝对路径、存在目录与 realpath。
- 触发方式：真实用户 `POST /api/autodev/action`（或 UI）提交 `type:'project.create', payload.workspace:'D:/some/other/repo'`，项目创建成功；随后 workspace adapter 可在该路径执行读取/Git（在授权后），偏离 architecture §7 第 178 行“workspace须宿主当前已选工作区，创建不代表授权远程”。
- 影响：user-only，非模型越权；但插件可被配置到非当前工作区，违背冻结契约与“当前工作区、单仓库”的边界，误操作可能触碰其他仓库。
- requiredFix：`createControl` 注入插件/宿主当前 workspace（`index.js` 的 `workspace` 或 workspace adapter 根），`project.create` 规范化后比较，不一致抛 `INVALID_INPUT`/`WORKSPACE_MISMATCH`；补 control/routes 测试（相同路径通过、不同路径拒绝）；UI 只提供当前工作区。

### R2（low）— 队长 allowlist 含 `todo_write`，超出冻结字面

- 位置：[subagents.js](../src/host/subagents.js:100) captain allowlist 末尾 `todo_write`。
- 触发方式：captain 可写宿主会话 todo；不产生业务文件/命令副作用，但 architecture §6 第 156 行写明 captain allowlist “只含读取/检索和 autodev_snapshot|plan|task|dispatch|guidance|review”，字面不含 `todo_write`。
- requiredFix：从 captain allowlist 移除 `todo_write`，或在 architecture 明确记录“会话 todo 例外”并补断言；不得把该例外扩大到文件/命令工具。

### R3（low）— 冻结架构未同步 `autodev_verify` 与扩展 verifyCommands

- 位置：[architecture.md](architecture.md:50)（verifyCommands 仍为 `{id,executable,args,cwd,required}`）、[architecture.md](architecture.md:166)（工具映射无 `autodev_verify`）；实现见 [tools.js](../src/host/tools.js:41)、[contracts.js](../src/core/contracts.js:423)（`background`、`inputs`、`outputRoots`、`timeoutMs`）。
- 触发方式：交付文档/架构契约与实现不一致；后续维护者按 architecture 阅读会误判 verify 能力与命令输入。
- requiredFix：更新 architecture §3 Task 与 §7 工具映射，记录 `autodev_verify → verification.run`、冻结命令字段与 background handle；README 同步；不改变实现语义。

## 8. 复审要求

- R1 修复后由原审查者（reviewer-ds）复验 control/routes 行为与新增测试；R2/R3 可随修复一并提交。
- 修复不得降低既有断言、不得删除 t12/t15 历史记录、不得把未验证边界改成通过。
- 修复完成前 t8 交付不得以“已通过正式审查”为前提；真实 GUI/模型/GitHub 仍需用户授权后的实机验收。
