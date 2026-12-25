# 会话团队整合产物正式审查（t42）

日期：2026-12-07。任务 t42；attempt `a471d896-f604-4ec1-87e9-e162ec4e3994`；审查者 reviewer-sol，未参与生产实现。审查只新增本文件，生产源码、实现测试、独立集成测试及既有裁决均只读。

## 1. 正式裁决

**needs_revision（不通过）**。当前整合产物已实现批准的“对话准备→当前 Session 右栏摘要→owner 点击同版开启”主链。t47 attempt2 独立复验的 F1/F2/F3/F4/F5/F4-R3/F6 关闭结果保持有效，其当前源码 hash 与本轮一致。本轮另发现两项有独立证据的必要问题：

1. **R1 / high：只有 dispatch 授权时，engineer 的 native write 仍被放行。** 角色、当前 attempt、restatement 和 inScope 校验不能替代独立的 workspace_write 授权。
2. **R2 / medium：持久 START_UNCERTAIN 在 team 已存在时被右栏分支隐藏。** 首次失败的临时 notice 不能保证重新打开/刷新后仍能看到实际启动阶段与错误。

包声明检查通过，代表具备可安装候选结构；**不据此放行当前版本为已验收交付或宣称真实安装/浏览器端到端成功**。R1/R2 应由各原实现者定向修正，再独立复审。本审查不修改生产实现、不重建团队图、不自行启动新的无限修复循环。

## 2. 审查基线与证据层级

最终要求来自 [t37 spec 顶部用户补充及冻结边界](superpowers/specs/2026-12-06-session-team-proposal.md#L5) 与 [实施计划冻结契约](superpowers/plans/2026-12-07-session-team-conversation.md#L13)。不沿用旧全局填表、固定工作区、固定四人或所有 attempt 丢弃上下文的候选。

审查对象是 t38+t39 整合后，经 t44/t46/t48 定向返修的**当前内容**；基线提交 `eb763c2d434156a7a007f19c4fbfab4978db9714`，会话化变更尚未进入新提交，因此以本报告 SHA256 表绑定版本。

| 证据 | 当前事实 | 能证明的范围 |
| --- | --- | --- |
| [t47 attempt2 独立复验](session-team-validation.md#L257) | Node 244 tests / 195 pass / 0 fail / 49 ASAR skip / exit0；151.156s | 当前全套普通 Node 回归，ASAR skip 分列 |
| 同一复验的实际 Electron | 70/70 pass / 0 fail / 0 skip / exit0；174.923s | 安装版 SDK、真实核心/NativeToolExecutor 与隔离 provider/body 组合；旧 integration44 + session26 |
| 安装版本 | DSH `0.2.2-rc.5`，Electron `44.7.0`，Node `24.21.0` | 由实际安装测试输出核实 |
| 本轮 R1 探针 | 真实 Electron NativeToolExecutor；仅 dispatch；write body 计数1、isError=false | 确认当前工作区写权限缺失仍被 admission 放行；没有业务文件写入 |
| 本轮 R2 探针 | 内存真实 control/ledger + 真实 bundle 纯摘要函数 + 源码分支 | 确认 durable uncertain/team/running 数据组合，以及视图分支隐藏；没有 DOM 或模拟渲染 |
| 本轮 package check | `ok=true`，exit0，problems=[] | manifest/locale/icon/导出/ModuleLoader 一致；不等于 Host 已重载或页面已显示 |

本轮没有重复慢全量测试：紧邻的 t47 attempt2 已由同一独立验收者执行，本轮重新读取其日志/报告并核对生产及测试 hash 未变；新增两个只读/内存探针专门覆盖本次发现。

## 3. 最终契约覆盖与生产可达链

| 最终要求 | 当前生产路径与证据 | 审查结果 |
| --- | --- | --- |
| 对话准备本 Session 草案，不授予权限或派工 | [tools.js:141](../src/host/tools.js#L141) 仅 get/prepare、拒绝身份字段；[subagents.js:737](../src/host/subagents.js#L737) exact root/workingDirectory；[control.js:753](../src/core/control.js#L753) 仅写 draft；实际 SDK prepare 零项目/授权/spawn | 源码/SDK通过 |
| 裸命令只打开当前右栏 | [index.js:204](../src/index.js#L204) 注册 autodev；Host 带参数拒绝；[client:4123](../src/client/bundle.js#L4123) command/executed 比对 mounted 后 openTab | 注册、行为单位及源码通过；真实浏览器未验 |
| 右栏只读展示已整理方案，不重复填整表 | [TeamTabSession](../src/client/bundle.js#L3514)、[SessionDraftSummary](../src/client/bundle.js#L3706) 展示目录/目标/任务/角色模型/策略/拟能力/版本/digest；无草案引导回对话 | 正常主路径可达；R2失败分支须修正 |
| 只有 owner 锁同版开启 | [routes:211](../src/host/routes.js#L211) owner-only exact信封；[control:807](../src/core/control.js#L807) 同版/目录/能力重核；[ledger:3503](../src/core/ledger.js#L3503) 最终事务 | 当前正常/拒绝路径通过 |
| 同 Session/requestId 幂等，异payload拒绝 | [ledger:3452](../src/core/ledger.js#L3452) 持久键与原版返回；新 head 不被旧重放替换 | t47保持F1关闭 |
| await期间更新草案不能旧版开工 | control await后重读 + ledger最终事务核对；真实 gate 场景无项目/授权/spawn | t47保持F2关闭 |
| 用户确认能力不能被模型扩大 | control能力为当前草案子集且必须含dispatch；工具无user-only启停/授权动作 | 信封/授权记录通过；实际文件写 admission 有R1 |
| 一会话一team，两目录隔离，同目录租约拒绝 | session绑定唯一索引、workspace_leases 与 active项目检查；实际SDK双Session/双workspace和busy目录测试 | 通过 |
| 按需动态成员、容量是上限 | [team controls](../src/core/control.js#L1546) captain-only，初始仅captain；按需scale，超策略上限拒绝；不是固定四人 | 核心/SDK隔离场景通过；真实模型调度未验 |
| 原工程师/验收者持续返修且不能自审 | [scheduler:97](../src/core/scheduler.js#L97) 绑定新attempt再deliver原Session；[acceptance:74](../src/core/acceptance.js#L74) 收集实现member及历史Session | 四次持续SDK投递及历史不可自审通过 |
| busy退休必须真实停止并保持代次隔离 | [awaitQuiescence](../src/host/subagents.js#L888) 身份/代次重核、可信receipt；[ledger:3700](../src/core/ledger.js#L3700) 当前attempt匹配后撤销/回收/保留历史 | F4/F4-R3独立关闭，合法busy/idle与拒绝回归通过 |
| 多root仍只向exact owner投递 | [resolvePersistentOwner](../src/host/subagents.js#L402) 取受信project.sessionId；deliver/interrupt/drain复用；owner缺失拒绝 | F6关闭；真实完整SubagentRuntime尚未运行 |
| 迁移备份、幂等、不自动绑定/派工 | [v2→v3](../src/core/ledger.js#L913) 先备份/事务/外键检查，legacy session_id=null；[cold open](../src/core/ledger.js#L1004) 活跃状态转resume_required | 当前迁移/冷恢复回归通过 |
| 旧全局页只读 | [LegacyEntry](../src/client/bundle.js#L3803) 引导当前对话；[LegacyProject](../src/client/bundle.js#L3869) readOnly/actions=[]/writesBlocked | 源码与client回归通过 |
| 证据/Critic/PR不自动合并发布 | 原真实receipt、版本绑定、Critic触发与独立性、PR权限/不确定写对账路径保留；没有新增通用shell或merge/publish接口 | 既有独立回归通过；真实远端未验 |

会话项目目录取自 exact Session 的 `workingDirectory.ensure`。插件的兼容配置/账本存放目录不是 Session 项目的可信目录来源；没有用旧 `project.create` 的固定 workspace 校验替代新的会话入口。

## 4. R1：dispatch-only 项目仍可 native write（high）

**位置：**[subagents.js:230](../src/host/subagents.js#L230)，尤其 `roleGuard` 的 WRITE_TOOLS 分支；[client capability说明](../src/client/bundle.js#L910)。

**当前行为与独立证明：**

1. 本轮探针在 `:memory:` ledger 中创建项目，明确授权只有 `['dispatch']`，不含 workspace_write。
2. 创建 engineer 的当前 implementation attempt、合法 inScope 与 restatement，经真实 host.startMember 绑定精确 Agent。
3. 使用安装版 Cordis/ToolsService/NativeToolExecutor 执行名为 write 的已注册精确定义；body 只增加计数，不触文件系统。
4. 真实输出：`authorization:["dispatch"]`、`workspaceWriteAuthorized:false`、`nativeIsError:false`、`nativeWriteBodies:1`、`filesystemWrites:0`。

probe 通过表示复现事实成立，**不表示权限边界通过**。roleGuard 当前只检查角色、执行lease、真实工具定义、restatement和路径；未检查当前项目的 workspace_write capability。正常生产的 write/edit/apply_patch 等同属这一分支，合法文件范围并不能替代用户授权。

该问题在会话主路径可达：当前 session start 明确允许 dispatch 子集，并正确只记录该子集；captain 随后可scale/派工，engineer 的执行guard应继续服从该授权。不能把“允许派工”解释为“允许工作区写入”，因为产品把两项能力独立展示和记录。

**Required fix：**在真实写入 admission 边界读取当前 ledger authorization，workspace_write 未授权时在任何 write/edit/patch body 前 fail closed；保留原 exact Agent、lease、role、scope、restatement 与受信工具定义门禁。新增实际 NativeToolExecutor 的 dispatch-only 反例、显式授权后的合法写入，以及权限撤销后的拒绝回归。不能默认补授 workspace_write，也不能仅禁用按钮。

## 5. R2：有项目时持久启动不确定阶段被右栏隐藏（medium）

**位置：**[TeamTabSession:3613](../src/client/bundle.js#L3613)、[SessionDraftSummary:3748](../src/client/bundle.js#L3748)、[TeamSummaryHeader:3783](../src/client/bundle.js#L3783)。

**当前行为与独立证明：**真实 control 在 captain 启动失败后正确返回 START_UNCERTAIN 并持久保留已创建项目/授权。其 GET view 同时具有 `startOperation.state='uncertain'` 与 `team!=null`，project.state仍running、captain.sessionId=null。本轮内存control+纯bundle摘要探针得到：

```json
{"result":"START_UNCERTAIN","durableOperation":"uncertain","hasTeam":true,"projectState":"running","projectLabel":"运行中","captainSessions":[null],"draftSummaryHiddenWhenTeamExists":true,"teamComponentRendersStartOperation":false,"rendered":false}
```

Client 只在 `hasDraft && !hasTeam` 时渲染 SessionDraftSummary，而开启操作的阶段、uncertain提示和errorCode全部在该组件内。team存在时走TeamSummaryHeader，显示项目状态和“团队已开启”，不显示startOperation。首次点击失败可有临时notice，但重新打开/页面重载时临时notice不在，持久不确定状态仍被隐藏。因此不能以“服务器已返回正确状态”或纯summary中有字段代替实际组件分支的展示。

**Required fix：**让当前 Session 的持久开启操作/错误阶段在 team 存在时也可见；uncertain/failed 时明确区分“项目已创建/已授权”与“队长启动待核对”，保留禁止重放，刷新/重新打开后仍能从服务端状态恢复提示。新增带team+uncertain/failed的组件/行为回归，不只测试无team的摘要；未取得浏览器时仍按单位/源码层记录，不伪造视觉通过。

这项为源码/内存行为结论，不宣称已在真实浏览器复现。

## 6. 主题、可访问性与交付限制

当前 Client 仍用 scoped `.autodev-root` 主题变量，无自造hex/rgb暗色兜底；primary为button-primary-fill/hover+label-primary-inverted，danger普通文字为label色，焦点有可见outline，停止保留二次确认，表单错误/状态有alert/status语义。t34的明暗对比度计算和本轮未变token配对一致；当前client回归也保留。真实明暗、窄屏、键盘焦点/读屏、375px截图未取得，因此不把源码或计算等同实际视觉合格。

本审查者在无子代理额度、无浏览器控制的环境中亲自完成对应UI/UX审查；没有模拟DOM/React渲染、假截图或替代App。右栏能否在当前安装profile重载后实际显示、slash→mounted事件实机行为、owner点击、真实模型路由可用性、真实成员完整生命周期/多root退出清理、真实GitHub PR/远端head/job采集均未验。

安装态是否旧版、是否由官方manager重载及真实after验收，应由后续交付明确记录；本轮只读审查没有安装/启用/卸载profile、没有启新服务，也未读取凭据。既有私库同步记录属于历史，不冒充本轮远端写成功。

## 7. 本轮命令与日志

| 本轮操作 | 实际结果 | 日志 |
| --- | --- | --- |
| 内存 control+真实bundle纯summary/源码分支探针 | exit0，确认 R2 数据组合与隐藏分支；未渲染 | `<TEMP>/autodev-t42-review-probe.log` |
| 实际 Electron NativeToolExecutor dispatch-only write计数探针 | exit0，确认 R1 native body=1 / isError=false / filesystemWrites=0 | `<TEMP>/autodev-t42-authorization-probe.log` |
| Node24 scripts/check-package.mjs | ok=true / exit0 / problems=[] | `<TEMP>/autodev-t42-package-check.log` |
| 重新核对当前内容 hash | 与 t47 attempt2 内容相符，见下表 | 本轮工具输出 |

## 8. 绑定当前内容的 SHA256

| 文件 | SHA256 |
| --- | --- |
| `package.json` | `1E54A30F7504AD0ED512A2BC9652870166C623317A570C375963BC655B4B0210` |
| `cordis.patch.yml` | `F53D1314F9973A651A17E7A78B85237A823971DD604878E9F0D6BA96360AB605` |
| `src/index.js` | `00BB016C7CBB9DF969625536CC452161FF403982DBE6B54EF49AAECB11F9FF57` |
| `src/core/contracts.js` | `68537D6181E982A0F98617430037B69E01A77127C91AE6C723B0FEC600FFFF20` |
| `src/core/control.js` | `1E6C5042D1232DC677AF3230D35E7C4158374F46D1BAE22B1D79BED96F27C3B7` |
| `src/core/ledger.js` | `B5541148FBC01682A94FD846978977F08E7D32B71BEF9B840394A444BA886D41` |
| `src/core/scheduler.js` | `ABB453CE533BFB52F87657B2BB48EE5FA7323254D81C6257BBD92E0AE043338C` |
| `src/core/acceptance.js` | `01CC9C48B34F7D80128D7E6BC480C4496CF8D54BBE83A7970E985E7CEEE89D2F` |
| `src/host/subagents.js` | `BD460702B690D5F6CB0BBF4F73580E22EBF7B6AACFCE5381438A10BA5BBA49F1` |
| `src/host/routes.js` | `CDD884740683ECCB54114C18700563FB1BEF7276E13FB6F9CDFEA0D96155EF73` |
| `src/host/tools.js` | `DC55FB6726913C98139B1F04639CAFA6F68067A6138D08E0DA70BD406EA2C2E5` |
| `src/client/bundle.js` | `FF97577E8319794185845425B49D8892F4410654CAE324DBAA7AB17C1BE21C72` |
| `test/client.test.js` | `29A879F708964116765C94C8A7C4E1F79926583271F9BDA3C252FCB32D099092` |
| `test/integration.test.js` | `FAE3497BCD8556996A1C8F7A51C201323B2258EA47849741D7767180110E7A25` |
| `test/session-integration.test.js` | `41B85702B29098AD37F6B93A1A8976B04DA41AB68CA81117BB64356955DE9A00` |
| `docs/session-team-validation.md` | `E208FA3041F8CF67AEE06B7E72E8B71245DCE0200C0644B3E2B91BFC07CCF280` |

本轮仅新增本审查报告；t47通过的具体修复、原失败历史和所有生产/测试内容均保持。正式结论不受“包检查成功”或“旧测试全绿”替代，R1/R2需独立关闭。

---

## 9. t51 正式复审：t50 R1 + t52 R2（2026-12-07）

任务 t51，attempt `3a2223d6-b438-4d84-aa5e-4b285ee1bd9a`；reviewer-sol。t50 与 UI 子项 t52 已正式 completed，当前 Host/Client/hash 与两方交付及队长补证一致。本轮未参与生产修复，仅在独立 session integration 持久化两个新增场景并追加本节；t42原文、原probe日志及失败裁决保留。

### 9.1 本轮结论

**verdict=pass（当前整合内容的代码/SDK与Client行为层复审通过）**。t42 R1/R2 均独立关闭，原F1～F6及既有正向/拒绝回归保持；没有新增未解决必要发现。限定实际 Electron session integration **28/28 pass / 0 fail / 0 skip / exit0**，独立 client **45/45 pass / exit0**；完整实际 Electron **72/72 pass / 0 fail / 0 skip / exit0**。全部必要条件满足，交回原 t43 集成交付；不以此宣称真实浏览器、owner点击或LLM/远端已验。

### 9.2 R1：真实 Native admission 已受当前 workspace_write 授权约束

生产 [roleGuard](../src/host/subagents.js#L244) 在 WRITE_TOOLS body 前读取当次 ledger project.authorization，缺 workspace_write 即拒绝；没有默认补授，也没有改变 captain只读、exact Agent、当前lease、restatement、inScope或受信工具定义的前置门禁。

本轮在 [独立 session integration](../test/session-integration.test.js) 新增持久回归 `t51: actual Native write/edit/patch enforce dispatch-only, explicit grant and live-session revocation`，使用实际安装版 Context/ToolsService/Scope/serial初始化/NativeToolExecutor与真实control/ledger/host/scheduler。provider/lifecycle隔离，write/edit/apply_patch定义的body均只计数，不写业务文件：

| 同一 live Session、同一有效 attempt | write/edit/apply_patch 结果 | 累计body计数 |
| --- | --- | --- |
| Session owner仅点击授权dispatch；engineer已具restatement及合法inScope | 全部isError=true，body前拒绝 | **0** |
| owner显式记录dispatch+workspace_write | 三项合法调用全部isError=false | **3** |
| 已授权时额外检查captain、越界路径、同id但非exact Agent副本 | 全部拒绝 | **3** |
| owner撤回workspace_write，保留dispatch，同一live Session及attempt | 下一次三项调用全部拒绝 | **3** |

真实计数 **0→3→3** 证明读取的是当前授权而不是缓存。该回归同时保留原 R1 反例与 grant 后正向，不是把所有fixture统一补授来变绿；本轮没有修改既有正向fixture的授权。仅为独立真实native fixture增加edit/apply_patch注册，body依然只计数。

### 9.3 R2：有team时的持久操作阶段已在生产父分支可达

生产 [TeamTabSession](../src/client/bundle.js#L3696) 现在把 `StartOperationStatus` 放在 draft-only 分支之外，team存在时仍可显示；[StartOperationStatus](../src/client/bundle.js#L3942) 显示持久state/stage/project/errorCode与已确认的创建/授权范围，只提供刷新，不添加自动重试；[header](../src/client/bundle.js#L3836) 和 TeamSummaryHeader 使用同一个 `describeTeamStartState`。

- 新独立场景 `t51: durable team start failure restores status through a fresh controller...` 先通过真实SDK/核心制造 START_UNCERTAIN并保留team，再创建全新controller读取真实GET view。新controller没有临时startError，仍恢复“开启待核对”与服务端errorCode；调用startTeam仍blocked，POST计数=0。
- 同一真实view分别绑定uncertain/failed/starting，纯摘要状态均pending、项目已创建/授权已记录，但不称“团队已开启”；父组件的实际源码分支包含独立status组件，未退回只测试无team摘要。
- 独立重跑当前client **45/45**，包含生产父分支、team+持久阶段、header不误标、刷新恢复/不重放、completed历史不遮掩paused/resume_required/offline、原摘要/会话隔离/主题等回归。
- client既有组件单位harness仅用于行为断言，不是实际浏览器/DOM视觉证据。本轮新独立场景只使用真实GET view、纯controller/summary与源码分支，无自造renderer或截图。

### 9.4 新日志与完整回归

当前基线提交仍为 `eb763c2d434156a7a007f19c4fbfab4978db9714`。运行版本为安装版 DSH `0.2.2-rc.5`、Electron `44.7.0`、Node `24.21.0`，实际 ASAR 套件显式设置 `AUTODEV_DSH_ROOT`、`AUTODEV_TEST_NODE`、`ELECTRON_RUN_AS_NODE=1`。路径仍使用隐私占位符。

| 本轮独立命令 | 结果 | 日志 |
| --- | --- | --- |
| Node24 `--test test/client.test.js` | **45/45 pass，exit0，0.319s** | `<TEMP>/autodev-t51-client.log` |
| 实际Electron `--test test/session-integration.test.js` | **28/28 pass，0 skip，exit0，2.462s** | `<TEMP>/autodev-t51-native-focused.log` |
| Node24 `--test 'test/*.test.js'` | **252 tests / 201 pass / 0 fail / 51 ASAR skip / exit0 / 183.973s** | `<TEMP>/autodev-t51-node.log` |
| 实际Electron `--test test/integration.test.js test/session-integration.test.js` | **72/72 pass / 0 fail / 0 skip / exit0 / 205.796s** | `<TEMP>/autodev-t51-formal-rereview.log` |

完整结果均已读取并核实退出码：旧 integration **44/44**、session **28/28**。全部旧断言保留；新增2条独立actual回归未替换已有负向。Node **51项ASAR skip** 单独记录，实际 Electron **0 skip**。语法与scoped diff --check通过；生产及作者测试hash稳定，报告个人路径扫描无匹配。原t42报告前缀经SHA256 `1B5608D116A765A28325A61516FA6A8428E6878C46B68B92E1FF1BB0FDB8FC8B` 验证逐字节保持。

Node命令经Tee-Object保留真实退出码；实际Electron使用冻结verify信封，非零 `$verifyExit` 抛错。普通Node的ASAR skip将单列，不能覆盖actual失败。本轮没有写旧t42或t47日志。

### 9.5 当前绑定内容的 SHA256

| 文件 | SHA256 |
| --- | --- |
| `src/host/subagents.js` | `FEC4AC34043C6526DFA7713CB66E3493E6C3F3324692E8FC722924DC0152B97F` |
| `src/client/bundle.js` | `A44F6C8AA3BABFA074B0972AF278BABEA7AF31D18D1E6CC08FC103EF8F77D166` |
| `test/client.test.js`（只读） | `67DE619B7A7BC25D2C5C58FFB718925E8BF331A83E99EB747AB26ADDEDF8295A` |
| `test/host.test.js`（只读） | `0C7CD3426F5150E992979D4147FEAFB433B473DE4D41B6DF7C60EF5D3203F6EC` |
| `test/integration.test.js`（本轮未改） | `FAE3497BCD8556996A1C8F7A51C201323B2258EA47849741D7767180110E7A25` |
| `test/session-integration.test.js`（本轮独立新增回归） | `24A6439849CF9B292D74E9AFDA6E00BA0BA11B0AF3E9EF442EAB94438D919307` |

control/ledger/scheduler/acceptance/index/routes/tools/package本轮核对与§8及t47 attempt2对应内容一致。Client hash采用现场Get-FileHash的完整64位值，上表已包含实现报告曾漏写的leading A。

### 9.6 放行层级与范围边界

本轮只复审原权限和状态真实性，不新增产品能力，不改生产/作者测试，不安装profile、不启替代服务、不触App/凭据/真实模型/GitHub。旧F1～F6、SDK持续成员、独立性、资源锁/冷恢复/证据/命令/后台handle/commit树及PR安全均保留在本次完整回归中。

真实右栏、真实DOM/明暗窄屏视觉、owner实际点击、真实LLM、GitHub/远端PR、安装态reload及活跃profile job仍独立未验。此处任何通过只覆盖当前代码/SDK隔离provider与单位行为，不能称真实端到端成功。全部必要复审条件满足后交回原t43集成交付；历史t42失败不被改写。

---

## 10. t53 交付字节绑定：contracts 末尾 trim 的独立核对（2026-12-07）

任务 t53，attempt `110c7031-7dd7-4a65-b4a0-33e2dfabf015`；reviewer-go（独立验收，未参与生产实现，未改 src/、test/ 或历史裁定）。本轮只读核对提交与当前字节，独立重跑 Node24 全套及显式 env 实际 Electron 旧+新 integration，仅追加本节；t42、t51 原文及全部历史结论逐字节保留。

### 10.1 结论

**verdict=pass（交付绑定到当前 HEAD 字节）**。当前 `src/core/contracts.js` 为 t43 交付字节；除该文件末尾空白 trim 外，未发现任何可执行语义变化或遗留差异。当前字节的 Node24 全套为 **252 tests / 201 pass / 0 fail / 51 ASAR skip / exit0**，显式 env 实际 Electron 旧+新 integration 为 **72/72 pass / 0 fail / 0 skip / exit0**。本节不改变 t51 的通过范围（t51 仍只覆盖其 §9 所述代码/SDK 隔离 provider 与 Client 行为层），也不宣称真实浏览器/右栏 DOM、owner 点击、真实模型、GitHub/远端 PR 已验证。

**证据限定（必须与结论一起读）**：t51 绑定的旧工作区字节（contracts `68537D…`）没有进入任何 git 对象，也没有留存文件副本；本轮对对象库全部 107 个 blob（35000–50000 bytes 候选 8 个）逐一计算 SHA256，无 `68537D…` 匹配。因此**无法对旧/新字节做直接逐字节 diff**；“仅末尾空行”由以下联合证据判定，而非由直接 diff 宣称：旧字节只存在于 t51 复审时的未提交工作区；t51 之后唯一包含 contracts 的交付提交是 704cd43，其 contracts 相对父提交的 +179/−2 行全部是 t51 已审的会话化内容（team policy、session draft/start contract、team actions），无其他格式或无关改动；其余所有生产/测试/文档文件的当前 SHA256 与 t51 §8/§9.5 绑定值一致；当前文件以 `}` + LF 结束，无多余空行；当前字节全量回归与 t51 的计数和通过面一致。

### 10.2 只读事实核对

| 核对项 | 实测 |
| --- | --- |
| HEAD | `57e607f87b7d9fa8ed0885c5211ecef501a41aef`（tree `64dbcf26cf2952578b706392c002869bf8b416d3`，工作区 clean） |
| 当前 `src/core/contracts.js` | SHA256 `1BD7E051AC773042C10B23B459DEA1F50C328BD520548F97992E2FB2E23F344F`；blob `ae1f0f980dbc9b745a3ee91621ea87ef02058582`；40183 bytes |
| 当前文件末尾 | 十六进制 `7D 0A`（`}` + LF），无空行 |
| t51 绑定值（trim 前） | `68537D6181E982A0F98617430037B69E01A77127C91AE6C723B0FEC600FFFF20`（§8 表，t51 复审时未提交工作区，§9.5 仍与 §8 一致） |
| 57e607f / 0d5514d 实际改动 | 仅 `docs/delivery-status.md`（`git show --name-only`）；**均不含** `src/core/contracts.js` |
| contracts 提交历史 | `git log --all -- src/core/contracts.js` 仅 c38d860（初始）与 704cd43（会话化交付）；远端等价 1b83c25 与 704cd43 的 contracts 为同一 blob `ae1f0f98…` |
| 704cd43 的 contracts diff | 相对父 eb763c2：7 个 hunk，+179/−2；新增行为 team settings/`validateTeamPolicy`、session draft/start 契约与 team actions，删除 2 行为既有 settings 字段列表/身份字段检查的会话化替换，均属 t51 审议范围；无其他格式或无关改动 |
| 其余文件 hash | 本轮重新实测 package.json、cordis.patch.yml、index、control、ledger、scheduler、acceptance、subagents、routes、tools、bundle、test/client、test/integration、test/session-integration、test/host、session-team-validation.md，全部与 §8/§9.5 一致（明细见 §8/§9.5 与 delivery-status） |
| 旧字节可恢复性 | 对象库 107 blobs 中无 SHA256 以 `68537D` 开头者；工作区仅有当前 40183 文件。旧字节已不可得 |

**提交归属校正**：t53 任务原文称“commit 57e607f 只 trim 了 contracts 末尾空行”；独立核对显示 57e607f 只改 `docs/delivery-status.md`（+2 行），0d5514d 同样只改文档。trim 实际发生在 t43 交付提交 704cd43（2026-12-07 16:45:29 +0800）所提交的 contracts 字节中；57e607f 是该 trim 的文档记录。该描述偏差不改变字节与语义结论，但本节按实际提交记录。

**语义判断**：JavaScript 文件末尾的空行不属于任何 token/语句，删除不改变模块解析、导出或运行行为；当前文件已无末尾空行（`7D 0A`）。行为层由下列当前字节全量回归独立复核。

### 10.3 独立重跑（当前字节）

| 命令 | 结果 | 日志 |
| --- | --- | --- |
| Node24 `node --test 'test/*.test.js'`（未设 ASAR env） | **252 tests / 201 pass / 0 fail / 51 skip / exit0 / 157.351s**（内部 157083.6296ms） | `<TEMP>/autodev-t53-node.log` |
| 实际 Electron `"<DSH_INSTALL>/DeepSeek Harness.exe" --test test/integration.test.js test/session-integration.test.js`，显式 `AUTODEV_DSH_ROOT`、`AUTODEV_TEST_NODE`、`ELECTRON_RUN_AS_NODE=1` | **72/72 pass / 0 fail / 0 skip / exit0 / 187.684s**（内部 187403.2555ms；旧 integration 44 + session 28） | `<TEMP>/autodev-t53-byte-binding.log` |

实际 Electron 运行版本由用例输出核实：DSH `0.2.2-rc.5`、Electron `44.7.0`、Node `v24.21.0`；安装版包 hash 由 actual 用例现场观测。Node 的 51 项 ASAR skip 单独记录，不能替代 actual 的 72/72、0 skip 结果。

### 10.4 证据分级与边界

- **已核实**：当前 HEAD/tree 与 clean 工作区；contracts 当前 SHA256、blob、大小与末尾字节；57e607f/0d5514d 不含 contracts；704cd43 的 contracts diff 范围；其余文件 hash 与 t51 绑定一致；Node 与 actual Electron 的计数、skip 分列、退出码、时长与日志。
- **无法直接核实**：t51 的旧字节 `68537D…`（未进入对象库、无副本），故旧↔新逐字节 diff 不可得；本节以联合证据判定仅末尾 trim，不夸大该判定的证明力。
- **未取得/不宣称**：真实浏览器右栏与 DOM、明暗/窄屏视觉、owner 实际点击、真实模型成员、GitHub/远端 PR、安装态 reload、活跃 profile job。
- **未改动**：`src/`、`test/`、`docs/session-team-validation.md`、`docs/delivery-status.md` 及 t42/t51 原文；未安装/卸载 profile、未起替代服务、未触 App 目录、真实凭据、真实模型或 GitHub 远端。
- 本节只把交付绑定到当前字节，不改 t51 的通过范围，也不重开 R1/R2 返修循环。
