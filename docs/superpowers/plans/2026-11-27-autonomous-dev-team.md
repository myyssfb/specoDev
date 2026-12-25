# DSH 自主开发团队插件 Implementation Plan
> **路径占位符说明**：为保护主机隐私，本文档中的原绝对路径已替换为占位符——`<REPO_ROOT>` 仓库根、`<WORKSPACE>` 工作区根、`<WORKSPACE_PARENT>` 工作区上级目录、`<DSH_HOME>` DSH 安装目录、`<DSH_INSTALL>` DSH 包目录、`<USER_HOME>` 用户主目录、`<CONSOLE_NODE>` 控制台 Node 可执行文件。除路径字面量外，命令、输出、哈希与结论均保持原样。

> **For agentic workers:** 使用 subagent-driven-development 或 executing-plans 按任务实施；先读 [06 用户确认](../../../06-需求确认与首版范围.md) 和 [冻结架构契约](../../architecture.md)。每项先观察有意义的失败，再最小实现、复验与独立审查。执行路由启用后由团队调度派发；本规划不授权规划/审查成员代写生产实现，也不要求重问已确认产品偏好。

**Goal:** 先完成可复用的 DSH 独立插件首版，在当前工作区、单仓库内组织需求、并行工程、独立验收和 GitHub PR，提供真实状态的 Marvis 轻量工位、项目总表与队长计划；此次不开发 Android App。

**Architecture:** Node 24 ESM 插件使用单写者 SQLite 账本、原子状态转移及副作用 outbox。核心 control 同时服务宿主专用工具和受认证 HTTP，成员身份/用户授权/执行证据由真实宿主边界提供；客户端只消费同一快照与 action。DSH 退出后不执行，重启恢复记录等待用户主动继续；长期不自动合并或发布。

**Tech Stack:** Node v24.21.0、`node:sqlite`、Node 内置测试、DSH 0.2.2-rc.1 Cordis、宿主 React/ModuleLoader 与中央 main slot。所有命令使用绝对 Node：`<CONSOLE_NODE>`。现有 GUI：`http://127.0.0.1:57532`。

---

## 0. 已核实基线与执行前提

本计划2026-11-30修订，保留原八个工作包的产品意图，修正过期地址、失败定位与含糊接口；精确字段、权限和错误码以 [架构契约](../../architecture.md) 为唯一来源，消费者不得自行发明兼容层。架构第9节给出逐项失败定位，第10节给出06完整覆盖矩阵。

- 目前生产代码仅有 [ledger.js](../../../src/core/ledger.js) 和 [GitHub client](../../../src/github/client.js)，其他模块未实现；package入口及client bundle尚不能视为完成。
- 当前分支 `feat/initial-plugin` 无commit，全部现有文件未跟踪，无remote；保护全部已有内容，不为分工默认worktree、不强制切main、不clean/reset或静默暂存。
- 规划/审查指定 `magpie-responses / codex/gpt-6.1-sol / high`；执行指定 OpenCode Go DeepSeek V4.1 Flash 1017 尚不在模型目录，用户选择先启用。各执行任务保持未指派，启用后队长核实精确路由并补执行成员，不能自行换模型或由规划者接管实现。
- GitHub认证曾成功而建私库403，远程未建成；本轮只复跑fake fetch测试，未接触凭据或真实GitHub。凭据不能写进提示词、仓库、账本、日志或客户端。
- 本轮指定命令实际结果29测试、24通过、5失败；两份原测试保留。测试成功条件不是降低断言，而是补齐实现和缺失独立分支覆盖。

```powershell
& '<CONSOLE_NODE>' --version
& '<CONSOLE_NODE>' --test test/ledger.test.js test/github.test.js
```

预期当前baseline：v24.21.0；29/24/5，测试命令exit 1。后续修复必须报告新命令退出码和实际数量，不复制这份历史结论。

| 失败 | 事实与需保留的验收 |
| --- | --- |
| ledger.test:51，首个69行缺少DEPENDENCY_BLOCKED异常 | startTask没有读取依赖/业务需求占用/成员占用；后续断言被首次失败遮挡。原测试不含独立MEMBER_BUSY断言，须补同需求依赖完成后忙成员拒绝，不能声称原测试覆盖了它 |
| github.test:404，408行抛Invalid GitHub feedback | bot作者被owner正则拒绝，后面还有submitted_at缺失强制拒绝；分开覆盖两个条件 |
| github.test:413，421行未抛错 | 请求只查URL未查body，凭据正文已经被fake fetch接收；后续description/URL断言尚未执行；保留posts=0/calls=1 |
| github.test:428，439行编码残留 | 百分编码大小写替换不等价；保留大小写编码及嵌套JSON/key脱敏要求 |
| github.test:442，445行抛原始Error | response.status getter读取在错误边界之外；GET/POST分别测安全类型及不泄密 |

## 1. 分工与依赖，避免共享文件并发写

| 工作包 | 写入负责人/文件范围 | 前置与可并行条件 |
| --- | --- | --- |
| K1账本、K2调度、K3验收 | core：`src/core/{ledger,contracts,control,scheduler,acceptance}.js`，对应测试 | K1→K2/K3；同一core成员负责共享ledger变更，不能让多人同时写同一文件 |
| G1 GitHub、G2工作区 | github：`src/github/{client,workspace}.js`、对应测试 | G1可与K1并行；G2先用冻结host.runGit fixture，与host实现并行，真实集成待H1 |
| H1宿主与证据、H2路由/打包 | host：`src/host/{subagents,evidence,routes}.js`、`src/index.js`、包manifest/patch、对应测试/打包脚本 | H1静态核实与fixture可与K1/G1并行；H2 control集成依赖K1–K3；不得修改宿主源码 |
| U1客户端 | client：`src/client/{index,styles}.js`及对应测试 | 立即可按contractVersion=1的SnapshotView/action fixture实现；真实联通依赖H2，不得以fixture通过宣称集成完成 |
| I1集成与独立验收 | 独立新上下文：验证文档/README；返修回原负责人 | 所有本地包完成且精确执行模型已启用后；未经分配不直接修同伴文件 |

本计划路径均相对项目根。新增公共schema只由core写；host维护入口/包构建，client只写源码，避免两人同时改package。所有包完成回报包含源码snapshot、命令真实证据、剩余未验证项，后续独立验收不继承工程师全部聊天。

## Task 1 / K1：事务账本、单写者、来源/任务/计划与恢复

**Files:** Modify `src/core/ledger.js`, `test/ledger.test.js`; create `src/core/contracts.js`, `test/contracts.test.js`.

- [ ] **Step 1：保留原失败并补门禁分支。** 原ledger.test:51必须先报DEPENDENCY_BLOCKED；补同需求独立task不同member可并行、跨需求REQUIREMENT_BUSY、依赖完成后同member仍有attempt报MEMBER_BUSY；失败前后revision/attempt/资源锁不变。
- [ ] **Step 2：先写单写者反例。** 同路径两个服务/两个实际Node子进程open时第二个LEDGER_BUSY且首服务仍running；事务锁不能替代生命周期锁。覆盖正常close/reopen、崩溃锁、未知owner不抢锁、paused/stopped重启不自动运行。
- [ ] **Step 3：实现锁与迁移。** 按架构4.1先exclusive取得服务锁再迁移/冷恢复；`:memory:`独立。schema_version迁移先备份、失败事务回滚；只有确认旧进程已退出才冷接管，不能每次open就执行resume_required更新。owner不可核实返回OWNER_UNVERIFIED。
- [ ] **Step 4：实现公共事实。** 保留现有ledger方法形状；增来源/验收条目、需求依赖、Task/Attempt/Plan、成员/资源锁、messages/handoffs/evidence/reviews/controls/outbox/budget表。所有SQL写入在BEGIN IMMEDIATE、单调revision、FK/唯一约束中进行，路径别名归一。
- [ ] **Step 5：冻结schema校验。** contracts导出CONTRACT_VERSION=1及validateAction/validateSnapshot，拒绝未定义字段、非法状态、跨项目引用/依赖环；公共缺值null、日期epoch ms。计划planned不能显示成running。
- [ ] **Step 6：运行core测试。** 使用指定Node `--test test/ledger.test.js test/contracts.test.js`；新子进程测试必须用process.execPath而非PATH旧Node。通过后提供单写者和冷恢复实际证据。

K1退出：依赖、单需求并行、成员占用在账本事务本身有门禁，不靠scheduler前置检查；第二服务不能改变活跃第一服务状态；旧attempt拒绝与恢复前quiescence已有验证。

## Task 2 / K2：调度、消息合并、交接、控制与预算

**Files:** Create `src/core/scheduler.js`, `src/core/control.js`, `test/scheduler.test.js`, `test/control.test.js`; core独占扩展ledger。

- [ ] **Step 1：写原子调度测试。** 对同project串行tick，reserveDispatch共享startTask门禁；先持久reserved/dispatching与outbox，后调用host.startMember，事务外等待宿主。接纳不等于started，返回丢失标uncertain，不盲目重派。
- [ ] **Step 2：实现冻结门面。** 导出createScheduler与createControl；control.getSnapshot/act是HTTP与模型工具唯一业务入口。精确action及payload见架构7表；actor由host注入，不接受JSON userApproved/role/memberId冒认。requestId幂等，revision冲突409后重读。
- [ ] **Step 3：写并实现消息测试。** 同发送者/接收者/项目/task/attempt/type六项匹配才能合批；保存每条ID/原文；reserveDelivery、acknowledgeDelivery、acknowledgeHandled分开；重复重试幂等，决定/证据/停止不覆盖。UTF-8分批、单条上限、告警及极限背压、停止优先分别测。
- [ ] **Step 4：写并实现交接测试。** captain_assignment/engineering_review/reassignment三种package包含来源、裁决、snapshot、实际验证、未解决与恢复步骤；sent/received/handled分离；开发开始前restatement三字段必须可查。
- [ ] **Step 5：写并实现停止/恢复/改派。** 先关闭admission并撤销旧attempt写权，显示pausing/stopping；HostReceipt确认后才释放资源/开新代次。超时保持recovery_pending，普通消息/重启不能绕过暂停；resume仅实际user且旧活动已确认停止。
- [ ] **Step 6：写并实现安全有限重试/预算。** 未知副作用不重试；重试新attempt和generation；执行/验收/Critic/返修计预算，上限可配置；仅阻塞相关工作，独立工作不受无故连坐。失败留记录与建议，不自改代码/规则。
- [ ] **Step 7：运行测试。** 指定Node `--test test/scheduler.test.js test/control.test.js test/ledger.test.js test/contracts.test.js`；验证所有HTTP/tool action调用同一控制门禁，导出脱敏一致数据并证明重启等待人工。

K2退出：从内部started/settled/failed事件自动tick；队长不需普通“继续”催促，真实用户resume不能由成员模拟。消息/交接/控制三种确认有独立状态，模型不能直接调用任意ledger内部方法。

## Task 3 / K3：独立验收、真实版本/证据和按需 Critic

**Files:** Create `src/core/acceptance.js`, `test/acceptance.test.js`; core扩展ledger持久裁决，不改host证据文件。

- [ ] **Step 1：写证据攻击与版本反例。** 实现者冒充reviewer、模型填passed/exitCode、任意JSON HostReceipt、旧snapshot、自测当独立验收、仅jobId未结算均不能放行；缺SDK标not_run并阻止必要验收/PR。
- [ ] **Step 2：实现createAcceptance。** submitDraft/decideCritic/submitCritic/finalize/assertPrEligible与架构5完全一致；证据只能引用host已登记ID，reviewer首次新context，工程/返修参与者不能验自己版本，原reviewer复验新snapshot。
- [ ] **Step 3：写五类Critic测试。** severe_finding、substantive_dispute、repeat_failure、critical_rule_changed、user_requested分别触发；普通文案不触发、SDK缺失先环境阻塞、Critic可同意且不强造分歧。
- [ ] **Step 4：实现草稿→Critic→正式裁决→返修。** 默认一轮质疑及必要回应，争议仍不确定交队长；真实业务歧义才问用户。草稿未正式裁决不能自动派返修。
- [ ] **Step 5：绑定PR资格。** 冻结需求/有效裁决/snapshot/真实命令/独立review/Critic/workspace审计，版本漂移重验；明确实现、自检、独立pass、PR、合并、发布状态不同。
- [ ] **Step 6：运行测试。** 指定Node `--test test/acceptance.test.js test/control.test.js`，并与H1实际证据适配器联测；fake HostReceipt只能由测试注入受信边界产生，不能进入生产公开API。

K3退出：模型填写的通过字段不能造成质量任务完成或PR资格通过；所有必要条目对应同一真实版本与可核实运行证据。

## Task 4 / G1：GitHub 私库、PR、反馈与安全边界

**Files:** Modify `src/github/client.js`, `test/github.test.js`；保留25项原GitHub测试。

- [ ] **Step 1：先复现四失败。** 使用原测试逐项定位；bot与pending时间分别补测试，写body/description/URL分别补测试，GET/POST响应getter分别补测试；不以删除/放宽安全断言解决。
- [ ] **Step 2：修数据校验。** feedback作者与owner分开校验，合法bot保留；pending时间缺/null不编造；反馈分页只同源同endpoint、上限与truncated保留。
- [ ] **Step 3：修凭据边界。** 请求前检查序列化body和URL中的凭据及编码变体；返回JSON含key/嵌套脱敏覆盖百分编码大小写；tokenProvider/transport/status/json/headers getter异常不泄密。
- [ ] **Step 4：保留既有API并补GET对账。** getAuthenticatedUser/createPrivateRepository/createPullRequest/listReviewFeedback形状保留；新增getRepository/findPullRequests/getPullRequest，参数与语义见架构8；私有/owner/PR分支身份严格核实。
- [ ] **Step 5：写403与不确定结果测试。** explicit4xx安全拒绝，POST超时/传输/5xx/不可读响应不确定且只发一次；2xx身份不符虽保留RequestError，调用层必须将写operation记uncertain并对账。禁止自动merge/publish/comment-reply方法。
- [ ] **Step 6：运行测试。** 指定Node `--test test/github.test.js`；注入synthetic token/fetch，绝不读取真实账号凭据或发真实网络请求。保存修复后原25测试及新增数目和退出码。

G1退出：原4失败全绿，新增分支覆盖安全边界；GET认证成功不等于创建成功，权限拒绝与不确定写有不同恢复路径。

## Task 5 / G2：当前工作区安全、版本快照与PR生命周期

**Files:** Create `src/github/workspace.js`, `test/workspace.test.js`; 与core按冻结接口集成，不直接写ledger表。

- [ ] **Step 1：写临时Git仓行为测试。** 无commit/必要base初始化、现有任务分支/处于main、unrelated staged/unstaged/untracked、同文件混杂、目标base至HEAD夹带无关commit；不得覆盖/悄悄stage或默认worktree。
- [ ] **Step 2：实现createWorkspaceAdapter。** inspect/prepareBranch/commitAndPush签名见架构8；固定Git子命令与args数组，经注入host.runGit执行，服务不启动任意shell。先核对需求path与整体diff，再允许受控commit/push。
- [ ] **Step 3：绑定Snapshot。** head/base commit、tree/dirty digest与实际内容关联；未有commit不能谎填SHA，PR前核实冻结commit；内容变化使验收过期。推送只传安全credential provider，不拼token URL。
- [ ] **Step 4：实现PR operation持久边界。** assertPrEligible→记录operation→实际授权Git/POST→核实identity→created；未知结果先GET对账，403权限阻塞保留本地成果，不重发、不换公开库绕过。
- [ ] **Step 5：实现PR后续。** created后awaiting_merge释放业务槽，独立下一需求可推进；依赖未合并PR等待用户通知；真实user merge notice触发GET核对head/merged；反馈读取汇总，user repair决定后才派修，不自动对外回复。
- [ ] **Step 6：运行测试。** 指定Node `--test test/workspace.test.js test/github.test.js`；Git仅测试临时仓，remote使用fixture，不操作真实GitHub。

G2退出：通过整体差异证明仅当前需求进入PR；无关用户修改不受影响；PR版本和独立验收一致，外部未知副作用不能被盲重试掩盖。

## Task 6 / H1-H2：真实宿主、证据、权限、HTTP与插件装配

**Files:** Create `src/host/subagents.js`, `evidence.js`, `routes.js`, `src/index.js`, `test/host.test.js`, `test/routes.test.js`；host独占更新 `package.json`, `cordis.patch.yml` 和构建脚本。

- [ ] **Step 1：核对本机真实0.2.2-rc.1接口。** 架构6记录本轮读过的发布JS与行号；继续核实startActivation请求/模型安装/agent生命周期/内部FIFO source，不复制旧版persona/toolFilter约定。缺少d.ts不等于缺少JS能力；静态存在不等于运行通过。
- [ ] **Step 2：写adapter fixture测试。** createHostAdapter暴露capabilities/startMember/deliver/stopMember/awaitQuiescence/subscribe/runGit/dispose；不支持必要能力返回HOST_UNSUPPORTED，只读诊断，不假成员、不触碰AgentTeams存储/工具/路由。
- [ ] **Step 3：实现真实角色权限。** 插件创建scoped只读captain；global/inherited restrict之外还检查own scoped/PTC有效能力并加执行guard；冷恢复首请求前重装。不能保证时fail closed，不用persona文字代替强制。工程师绑定当前attempt文件/资源范围，原始用户授权从owner/真实命令事件推导。
- [ ] **Step 4：实现真实模型路由与生命周期。** 精确provider/model/effort持久化并在目录核实，禁止静默fallback；成员首次独立上下文/续接与host消息ID绑定，interrupt返回只表示requested，drain/idle与外部工具回收证据齐备才释放资源。
- [ ] **Step 5：实现私有证据capture。** actual tool/call完成/退出、session event、异步job最终状态产生不可JSON伪造的HostReceipt；原始env/Authorization永不落盘，产物digest/安全日志保存专用dataDir；模型只引用evidenceId。无法提取证据即not_run/unknown，不能填passed。
- [ ] **Step 6：实现认证API。** GET `/api/autodev/snapshot` 和POST `/api/autodev/action`按架构7；Connection owner admission、Host/Origin、256KiB/Content-Type、revision/requestId；无Connection503、无身份401、非owner403，失败不得写库。HTTP与tools调用相同control，注册autodev独立命名且tool有output.schema/render。
- [ ] **Step 7：完成装配与构建。** src/index.js注入/单例ledger/卸载先关admission，所有route/listener/slot effect可撤销；client导出实际bundle路径，使用宿主React/ModuleLoader，无第二服务。锁失效立刻关闭副作用入口，不因HMR留下第二writer。
- [ ] **Step 8：运行fake测试。** 指定Node `--test test/host.test.js test/routes.test.js`；覆盖身份伪造、超大body、重复requestId、权限冷恢复、停止中、迟到事件、未结算job。
- [ ] **Step 9：授权后的真实fixture装配。** 集成负责人使用隔离测试项目验证真实Cordis注册、成员/工具限制/事件/收据/停止与恢复；必要权限无效则记录阻塞，不从服务绕过宿主执行。本轮规划阶段不安装/启用、不退出宿主。

H退出：实际可加载入口和bundle存在，身份/证据不可由模型字段伪造；fake测试与真实宿主验证分栏记录，不能混称完成。

## Task 7 / U1：DSH 原生 Marvis 轻量工作台

**Files:** Create `src/client/index.js`, `src/client/styles.js`, `test/client.test.js`；构建配置由host负责人维护。

- [ ] **Step 1：先写冻结fixture。** CONTRACT_VERSION=1 SnapshotView见架构7；空数据、planned、dispatching、running、waiting/blocked、stopping、resume_required、offline/unknown与created/awaiting_merge均给独立fixture。测试用validateSnapshot确保字段相同。
- [ ] **Step 2：注册宿主面板。** main keyed slot key `autonomous-dev-team`，导航调用layout.selectPanel；ModuleLoader复用宿主React；effect清理导航/slot/style/定时请求，重复装载不重复注册。
- [ ] **Step 3：实现真实视图。** 轻量成员工位、项目已登记总表、来源/负责人/依赖/产物、队长目标/步骤/下一步/等待；证据/交接/审查/PR可折叠查看；未创建或未知不显示运行动画。
- [ ] **Step 4：实现action交互。** 未开始计划/任务编辑；运行中指导、暂停/停止/恢复/改派；用户反馈repair/defer和merge notice；全部POST冻结信封及expectedRevision/requestId，409重读不覆盖用户决定。request与settled状态分开。
- [ ] **Step 5：连接实际HTTP。** 默认2秒快照刷新，离线保留最后快照+stale并禁实时写动作；不要求未验证WebSocket服务，不把fake fixture显示成实时数据。用户UI与对话专用工具同门禁。
- [ ] **Step 6：验证可访问和视觉。** 中文标签、键盘操作、窄屏、减少动效；失败/阻塞/离线文字可辨，不只靠颜色或动画。
- [ ] **Step 7：运行client测试并真实GUI检查。** 指定Node `--test test/client.test.js`；正确bundle构建后在 `http://127.0.0.1:57532` 刷新验证。只有同checkout dev:web watcher已核实才承诺HMR，不能启动替代Vite服务冒充GUI。

U1退出：API action/字段与core共享契约一致；真实GUI能查看工位/总表/计划/证据和控制结果；浏览器关闭后DSH仍运行的fixture事实单独验证。

## Task 8 / I1：集成、独立验收、文档与授权私库PR

**Files:** Update `README.md`；新增实际验证/权限/恢复/GitHub配置文档。不得将fixture、运行日志或凭据提交业务仓库。

- [ ] **Step 1：运行全部自动测试。** 在项目目录使用指定Node `--test test/*.test.js`；完整读取退出码/失败清单，保留原29测试并报告新增测试，全部必须通过。
- [ ] **Step 2：逐条核对06覆盖矩阵。** 使用架构10矩阵核查默认/角色模型、草案来源、三项复述、单需求内部并行、持久导出、三种handoff、有限重试/预算、消息合并、五类Critic与只读队长；不把未创建项当运行。
- [ ] **Step 3：真实端到端与异常。** 隔离fixture中预授权启动→并行工程→工具实际收据→固定版本独立review→必要Critic→PR准备；覆盖环境缺失、无关改动混杂、重复/积压消息、异步job、权限拒绝、未知POST、迟到attempt、用户停止/预算上限。
- [ ] **Step 4：真实重启恢复。** 先保存可恢复fixture和证据再由集成负责人安排DSH重启，恢复后等待实际用户继续；普通消息/定时事件不能启动；确认旧活动quiescent后才新runId。验证同时第二进程open拒绝且不修改第一实例状态；重启不是双进程并开。
- [ ] **Step 5：现有GUI真实验收。** 当前57532面板截图/交互记录绑定插件构建digest、宿主版本、项目snapshot和时间；不会访问时标unverified。不得启动替代服务器，不把静态JS/read或fake host当GUI通过。
- [ ] **Step 6：Git整体差异和敏感内容检查。** 只提交插件当前需求文件；无commit时先核对必要base策略，不覆盖既有内容。README如实记录已验证/未支持/权限限制和实际命令证据。
- [ ] **Step 7：按既有明确授权执行远程。** 安全凭据来源经宿主提供，必要验收通过后才建private repo/推送/PR；403保留本地成果并标外部交付blocked，安全配置修复后GET核对目标与权限，再由真实用户恢复，不能认证成功就报建库成功。未知POST先只读对账，不自动重发。
- [ ] **Step 8：独立整体审查。** 未参与实现者读取06、契约、固定版本、真实日志与GUI证据；普通返修回原实现者再由原reviewer复验。只有必要本地/宿主/GUI/远程交付证据齐全才宣称插件首版完成；合并/发布始终用户处理。

本轮规划交付只更新本计划与架构，不执行以上实现/安装/真实GitHub步骤。Android村情App、技术栈、APK构建与模拟器业务验收由用户之后通过插件另开项目；此次不扩展到App开发。
