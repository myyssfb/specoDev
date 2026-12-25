# 实际右栏与首次队长开工独立验证（t64）

日期：2026-12-08。任务 t64，attempt `a148efb3-57f4-4d53-a980-b46692403867`；验收者 reviewer-go（未参与 t61/t63 实现）。只读核对源码并新增独立 integration 反例；未修改生产代码、作者测试、用户运行项目、App 或 profile。用户 App 保持运行，本报告不把它当作可停止/重建的测试环境。

## 结论

**verdict=pass（源码/组件 + 隔离 actual SDK 层）**。右栏壳层修正、真实 HostAdapter 就绪状态、首次队长结构化交接、模型可见 render 均有独立回归；既有授权/Session/资源锁/回执/冷恢复/证据/PR 门禁回归通过。Node 全套 **271 tests / 219 pass / 0 fail / 52 ASAR skip / exit0**；actual Electron 三套件 **76/76 pass / 0 fail / 0 skip / exit0**；client **52/52 pass / exit0**。

必须同时阅读证据边界：用户两张实际截图未以文件形式出现在本工作区/本验收上下文，且无浏览器控制工具，因此**未做像素级对照、真实 DOM 渲染或用户 App 内点击**；设计稿仅作参考。t63 的修复仍在当前工作区源码中，运行中的 App 仍是旧代码；本报告不宣称用户真实 App/真实 LLM 已恢复，也不以隔离 SDK 通过替代它。

## 1. 截图布局与右栏壳层

- **用户截图/DOM 限制**：工作区未检索到用户截图文件（近期 PNG 为空），本 worker 无浏览器控制或截图能力。因此验收限于源码结构、client 组件/源码级 52 条测试与隔离 actual 集成；真实右栏的像素位置、折叠动画与用户点击仍待用户在刷新后确认。
- 独立运行 `node --test test/client.test.js`：**52/52 pass / 0 fail / 0 skip / exit0 / 421.8ms**（`<TEMP>/autodev-t64-client.log`）。其中 t61 新增的 `team tab keeps navigation first, completed start history out of first screen and controls in decisions`、`active start uncertainty stays prominent in every tab while completed history is folded in decisions`、`zero-task single-captain state is honest and has no invented plan or progress` 均通过。
- 源码核对（`src/client/bundle.js`）：`TeamPanelView` 先渲染 Header 与五 tab，再渲染 stale/notice 与当前 tab 内容；active `StartOperationStatus` 位于所有 tab 内容之前；工位 tab 才组合紧凑项目卡与成员树；任务 tab 只含筛选、TaskList、编辑/改派，不渲染 StationsView；决定 tab 才渲染 DecisionsView、完整 ControlBar 与折叠的已完成开启记录（`variant: 'history'`）。这满足“操作默认折叠/控制区归决定、导航前置、任务页无假成员树、异常启动持久突出”。
- 空状态：0 任务时显示“暂无已登记任务/队长尚未派工；界面不会补造任务或把空槽位显示为进度”；实际成员数来自 members 数组，不画空槽位；`TeamProgress` 的计数来自真实 snapshot 投影。
- 证据分级：以上为**源码/组件与 client 单测层**，**不是浏览器 DOM/截图证据**；用户截图对比未完成。

## 2. 真实 HostAdapter 就绪状态

新增独立 regression `T6: real HostAdapter readiness is online only with services and control, unknown when missing, offline after dispose`（`test/integration.test.js`），使用真实 `createHostAdapter`/`createPlugin` 的 readiness，而不是 fixture 直接设置 `state='online'`：

- 服务齐全（control bound、subagents、agents、workingDirectory、toolGuard/guardInstaller）时 `readiness().state='online'`、`missing=[]`、`controlBound=true`、`disposed=false`；`control.getSnapshot({kind:'user'})` 的 `host.state` 为 `online`，不会因漏字段永久 `unknown`。
- 仅绑定 control、缺少 agents/workingDirectory/toolGuard 时仍为 `unknown`，`missing` 明确列出缺失服务；不会因为 control 已绑定就假放行。
- `dispose()` 后 `state='offline'`、`disposed=true`。版本 `unknown` 只作为诊断，不单独判死（见 t63 `readiness` 与 control.hostInfo）。
- 既有工作区写/首步/lease/stop/unknown 门禁未改动，Node 全套 host/control 用例（含 captain 只读、Native 团队管理工具按 role 拒绝、engineer 写入授权、lease/stop）保持通过。

## 3. 首次队长结构化交接

新增独立 regression `T6: the first captain prompt carries the confirmed goal, requirement/acceptance, empty tasks and snapshot-first actions`，使用真实 realRuntime prompt builder、真实 ledger、真实 control/host 装配与隔离 subagents：

- 捕获的实际 `startActivation` prompt 文本包含 projectId、用户确认目标、需求标题、验收条目、空任务“none yet”，以及 `Read the real autodev_snapshot before planning` 与 `autodev_plan/autodev_task` 首步指令。
- 启动队长**不伪造任务**：`ledger.listTasks()` 仍为 0；没有“正在规划/已规划完成”等假状态。
- 观察记录：`started` 与 `settled` 均落账；`settled` 在 running/captain/0 tasks 时带 `CAPTAIN_BOOTSTRAP_NO_TASKS` 诊断，且没有被误记为 `failed`。这说明 activation 接纳成功与模型 turn settled（无任务）已区分，不等同启动失败。
- 隔离验证：只使用隔离的 subagents/agents/workingDirectory，不调用用户真实运行模型、不写实际 DB；t63 的 `captain handoff carries the confirmed goal, acceptance, tasks and bootstrap steps` 回归在 Node 全套中同时通过。
- 残余建议（非阻断）：`promptPackage.capabilities` 存在，但默认 captain prompt 文本只写“Use only the granted capabilities”，未逐项列出能力名单；能力边界仍由 roleGuard 强制执行，后续可在提示/工具说明中显式列出，以免模型无谓尝试被拒工具。

## 4. 模型可见 render

新增独立 regression `T6: model-visible render exposes goal/acceptance/host/actions instead of relying on execute.value`，直接调用真实 `toolFor` 生成的工具 `output.render`：

- `autodev_snapshot` 渲染文本包含 goal、requirement 标题、验收条目、`host.state='online'` 与 captain 的 `CAPTAIN_BOOTSTRAP_NO_TASKS` 观察，不是只检查 execute 返回对象里有 goal。
- action 工具渲染包含 type（如 `plan.save`）、错误 code/retryable/operationId；成功包含 revision 与实体 result id。失败/未知/重试语义对模型可见。
- `autodev_session` 的 models JSON rendering 保持不变；未新增假按钮或未实现能力入口。

## 5. 独立测试维护与回归

- t51 的独立源码断言原以 `TeamTabSession` 到 `TeamHeader` 切片匹配旧字符串；t61 抽取 `TeamPanelView` 后该断言过时。t64 将其更新为验证新父分支：status 在 tab 内容之前、`h(StartOperationStatus...)` 可达，并新增纯组件树渲染断言（uncertain/failed/starting 都出现持久状态且不出现“团队已开启”）；控制器 reopen/unknown 不重放等既有 881–900 行为断言保留，未删除或弱化测试。
- t58 的 Loader fixture 服务注入修复仍在，actual Loader 通过（fiberState=2）。
- 回归结果：

| 命令 | 结果 | 日志 |
| --- | --- | --- |
| Node24 `node --test test/client.test.js` | 52/52 pass / 0 fail / 0 skip / exit0 / 421.8ms | `<TEMP>/autodev-t64-client.log` |
| Node24 `node --test 'test/*.test.js'` | 271 tests / 219 pass / 0 fail / 52 ASAR skip / exit0 / 219.309s | `<TEMP>/autodev-t64-node.log` |
| 实际 Electron `--test test/integration.test.js test/session-integration.test.js test/session-startup.test.js` | 76/76 pass / 0 fail / 0 skip / exit0 / 191.363s（旧 44 + session 28 + startup 1 + 新增 3） | `<TEMP>/autodev-live-sidebar-validation.log` |

运行版本（actual 用例输出）：DSH `0.2.2-rc.5`、Electron `44.7.0`、Node `v24.21.0`；ASAR 用例未 skip。

## 6. 范围、哈希与安全更新条件

- 本轮只改独立测试 `test/integration.test.js`（+158 行，SHA256 `BBB24F06B6C92C2B7D1B83B8D7644F8F5C48BF8E478987C14BC0CB8899EC2B09`）与 `test/session-integration.test.js`（+31 行，SHA256 `77990873317703339949DC3108C4F3A38853A615A99C7167FCF5DCD2011BE713`），以及本文件；未改 `src/`、`test/client.test.js`、`test/session-startup.test.js`、设计稿或用户 App。
- 当前工作区字节：bundle `72668DD4ED0ADF4DD27522FC7EC6AE4173EB5CEC7263B29D320CF1FFB1A138BE`、subagents `7064F2469236E563B6659CDFC701F40B39F23ACCBBEAED7776129CC0BA10E588`、tools `B47D83966648C1F19459C5202648A59E1F3EBBB460D0E0A89AE3D72DF7DEE99A`、index `196BEAB443917F6592436645C1EA633AACBE700A0A4467FCBE9F8AD37E4BA1B6`、control `340F2C8F75432F207F9918E19EDAF7B079FD587F4654A6DEA616575C71852FEF`、ledger `F02812E19DD3562067EC1CED3CB3F096E4225AB64428D81EFF696E83A871913A`、client.test `26F154EE3BA33DAF1B938FFC6EEA23227FC7FCC6BAAE4E29BE29D34C17B14E8B`。
- 未安装/卸载 profile、未重启或停止用户 App、未写用户实际 DB/项目/证据、未访问 auth/真实模型/GitHub 远端；未创建/停止/恢复用户 team。运行中的 App 仍是热更新前代码，**安全更新仍需要队长/用户显式同意后的 profile 重载**，随后用户刷新或新会话才能验证真实右栏、`/autodev` 投递、owner 点击与真实模型；本次隔离通过不能替代该步骤。
- 用户截图/DOM 对照未完成（截图未在本环境提供）；本条不是通过项，作为需用户确认的残余条件记录。

## 7. 证据分级

- **已核实**：源码结构与组件/源码级 t61 52 条；真实 HostAdapter readiness（online/unknown/offline、快照 host 状态、control 绑定不足）；首次 captain prompt/结构化交接与观察记录；模型可见 snapshot/action render；Node 全套、actual 三套件与 client 独立计数/退出码；t51 断言维护、t58 Loader fixture。
- **未核实**：用户真实截图逐像素差异、真实浏览器 DOM/布局/动画、用户 App 内 `/autodev` 投递与 owner 点击、用户真实模型成员的 turn/goal 恢复、GitHub 远端、安装态 reload 后效果。设计稿仅参考，不是运行证据。
- 结论仅覆盖当前工作区源码与隔离测试；真实 App 的恢复需安全重载后由用户实测确认。
