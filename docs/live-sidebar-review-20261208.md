# 右栏截图修复与安全部署审查（t65）

日期：2026-12-08。任务 t65，attempt `9abb7634-ad36-449d-8eca-886a0c62bace`；审查者 reviewer-go（未参与 t61/t63/t64 实现）。Reviewed task：t63。只读审查，仅新增本文件；未改生产、测试、设计稿或用户运行项目。

## 结论

**verdict=pass（源码/组件与隔离 SDK 层）**，附 3 项非阻断残余。t61 的父布局修复与 t63 的 Host/队长交接在当前未提交候选上成立；t64 的回归证据仍与当前字节一致。用户 before 截图 A/B 已查看并用于确认待修问题；批准设计 v2 的 04/06/10/12 已对照。**没有 after 真实 DOM/截图、没有真实 LLM 重跑**，因此不宣称像素对齐或用户 App 已恢复。

当前工作区是**未提交候选**，不是 clean 交付；t66 必须按文件选择性整合，不能丢弃或覆盖未确认字节。

## 1. 首屏与父组件结构

- 用户 before A：ControlBar 的“原因/不可用原因”和启动按钮位于 tabs 之前，把工位/任务/计划等导航与内容推到首屏下方。
- 用户 before B：已完成开启记录的大卡片与“开启请求已提交”提示占据首屏，项目卡和 tabs 被压到后面。
- 批准设计 v2（`artifacts/autodev-ui-design-v2/`，仅参考）：04 工位为 Header→tabs→紧凑项目卡/进度/成员树；06 任务列表含项目上下文、筛选与任务；10 决定与控制含权限请求和团队控制；12 启动异常突出持久状态。
- 当前源码（`TeamPanelView`）：Header → 五 tab → stale/notice → active `StartOperationStatus` → 当前 tab 内容；工位 tab 才组合紧凑项目卡与成员树；任务 tab 只含筛选、TaskList、编辑/改派；决定 tab 才含 DecisionsView、ControlBar 与折叠的 completed 开启记录；异常启动在所有 tab 内容之前持久显示；0 任务显示“暂无已登记任务/队长尚未派工”，不补造进度/成员。
- 独立 client 证据：t64 独立重跑 **52/52 pass / exit0 / 421.8ms**；其中 t61 三条结构测试（导航优先/决定区控制与折叠记录/0 任务 1 队长）通过。相关源码 hash `72668DD4…` 与 t61/t64 记录一致。
- **残余 R1（low，不阻断）**：批准设计 06 的任务列表顶部有紧凑项目卡与“当前需求”摘要；t61 任务 tab 有意去掉该重复项目总览（测试断言不出现“总体进度/队长与成员/团队控制/开启记录/开启操作”）。Header 仍显示项目名与当前会话，首屏可用性反而更好；若用户要求逐屏严格还原设计 06，需恢复紧凑项目上下文，但这不属于本次首屏压盖缺陷。
- 证据分级：以上是**源码/组件/单测层**；before 截图不是 after 证据，实际 DOM、间距、折叠动画、主题实际对比度仍未验。

## 2. 真实 Host 就绪与安全边界

- `readiness()` 依据真实服务（subagents、agents、workingDirectory、toolGuard/guardInstaller、control 绑定、disposed）计算；缺失服务返回 `unknown` 并列出 missing，`dispose` 后 `offline`；版本 `unknown` 仅作为诊断，不单独判死。`control.hostInfo` 读取 readiness，不再是永久 unknown。
- t64 独立回归（当前字节相符）验证：完整服务时 `online/missing=[]`；仅绑定 control、缺 agents/workingDirectory/toolGuard 仍 `unknown`；dispose 后 `offline`；`control.getSnapshot` 的 `host.state=online`。
- **online 的含义**仅是“宿主服务可用于接纳操作”：Header 的项目“运行中”来自项目生命周期，`执行能力`由 memberLifecycle 单独显示（已核实/未核实/不可用）；成员是否执行由活动 attempt/成员状态决定，不由 host online 推断。启动门禁同时要求项目 ready、dispatch 授权、host online；服务缺失或写入未授权会失败并显示错误，不伪造成功。online 不等于 LLM 已调用、队长已有 turn 或成员正在执行。
- 未就绪/失活/错误路径：unknown/offline 禁用写入与启动；成员/工具/命令门禁未放开。ensureCaptain 只在 owner 的 project.start、project.resume 和 session owner start 路径调用，插件加载/冷恢复不会自动重启或补授权；生产队伍状态仍由真实 owner 决定。
- 残余观察：新增的 `member_observations` 表通过 `schemaSql()` 的 `CREATE TABLE IF NOT EXISTS` 在打开时创建，属于 additive、不破坏既有行；未提升 schema 版本或触发新的备份。若部署规范要求所有 DDL 变更都有版本/备份记录，应在交付说明中明确这是 additive 表。

## 3. 首轮 captain 上下文与真实性

- `ensureCaptain` 的真实 realRuntime prompt 包含 projectId、用户确认目标、首个需求标题、验收条目、已有任务（空则 `none yet`）和首步指令（先读 `autodev_snapshot`，无任务时用 `autodev_plan/autodev_task` 建计划与首个实现任务）。
- t64 独立回归断言：启动 captain 不伪造 tasks（ledger 仍 0）；`started` 与 `settled` 观察落账；`settled` 在 running/captain/0 tasks 时带 `CAPTAIN_BOOTSTRAP_NO_TASKS`，但没有被记成 `failed`。activation 接纳成功与模型 turn 结束（无任务）已区分，不把“已启动”冒充“已规划”。
- **残余 R2（low）**：promptPackage 携带 capabilities，但默认 captain prompt 文本只写“Use only the granted capabilities”，未逐项列出能力名单；工具门禁仍由 roleGuard 强制。若要让模型更少试探被拒工具，可后续显式列出已授权能力，不影响本轮“有目标/有工具下一步/不假规划”的结论。
- 用户报告的 running/1 captain/0 tasks 团队是真实 owner 的项目；本次审查未调用真实模型、未停止/恢复/重建该团队，也未写实际 DB。新代码不会自动补齐该既有团队的任务，需 owner 在对话中继续/指导后才改变；隔离测试不能替代真实 LLM 恢复。

## 4. 候选字节、未提交归属与部署边界

当前 HEAD `76b144ca…`，工作区**不 clean**，未提交候选的归属如下（审查只读）：

| 文件/组 | 归属/内容 | 当前 SHA256（节选） |
| --- | --- | --- |
| `src/client/bundle.js`、`test/client.test.js` | t61 父布局/首屏/空状态/主题 | bundle `72668DD4…`、client.test `26F154EE…` |
| `src/core/control.js`、`ledger.js`、`host/subagents.js`、`host/tools.js`、`index.js` | t63 Host readiness、captain 交接、观察、工具 render | control `340F2C8F…`、ledger `F02812E1…`、subagents `7064F246…`、tools `B47D8396…`、index `196BEAB4…` |
| `test/host.test.js`、`test/session-command.test.js`、`test/session-team.test.js` | t63 实现侧测试（tools/session-command 改动归属 t63，t64 未改） | 未在本轮改写 |
| `test/integration.test.js`、`test/session-integration.test.js`、`docs/live-sidebar-validation-20261208.md` | t64 独立回归与验证报告 | integration `BBB24F06…`、session `77990873…`、validation `A2624E2A…` |
| `docs/live-sidebar-diagnosis-20261208.md` | t62 只读诊断（untracked） | 不属于本轮修改 |
| `docs/live-sidebar-review-20261208.md` | t65 本报告 | 新增 |

- 与 t64 报告比对，bundle/subagents/tools/index/control/ledger/integration/session/validation 的 hash 与当前一致，故 t64 的 Node **271/219 pass/0 fail/52 ASAR skip/exit0/219.309s** 与 actual **76/76 pass/0 fail/0 skip/exit0/191.363s** 仍绑定当前字节；按队长指示不再重复慢全套。
- **禁止**在 t66 用 `add -A` 或覆盖方式把上述未确认字节混在一起；必须逐文件选择性提交，并保留 t62 诊断/本 review 等文档的归属。当前不能声称 clean，也不能把 before 截图/设计稿当作 after 运行证据。
- 部署安全条件：运行中的 App 仍是热更新前代码；本轮没有安装/卸载 profile、没有停止/恢复/重建用户团队、没有写实际 DB。安全生效需要真实 owner 同意后的 profile 重载，再由用户刷新或新会话验证右栏、`/autodev` 投递、owner 点击与真实模型；任何自动停止/续跑/重建都必须由 owner 明确决定。

## 5. 证据分级与残余

- **已核实**：before A/B 与设计 v2 的结构差异；当前父组件顺序/异常突出/0 任务空状态（源码 + t61 52/52）；Host readiness online/unknown/offline 与 snapshot host 状态（t64 新回归）；captain prompt/观察（t64 新回归）；t64 Node/actual 计数与当前 hash 一致；未提交归属与 dirty 状态。
- **未核实**：after 真实 DOM/像素/间距/主题实际对比度；真实浏览器 `/autodev` 投递与 owner 点击；用户 App 在重载后的真实 LLM turn/团队恢复；GitHub 远端。before 截图、设计稿、隔离 SDK 通过均不能替代这些。
- **残余（非阻断）**：R1 任务 tab 去掉设计 06 的紧凑项目卡；R2 captain prompt 未逐项列 capabilities；additive 观察表无版本/备份记录。以上不构成首屏压盖、Host 伪造或队长上下文缺失的阻断缺陷。
- 结论：t61/t63 当前候选在源码/组件与隔离 SDK 层满足本轮审查目标；真实 App 生效与 owner 决定仍待安全部署后确认。
