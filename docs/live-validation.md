# 安装态与首次使用流程独立验证（t29）

验证日期：2026-12-06，Asia/Shanghai；验证者：reviewer-ds（未参与生产实现）；任务 t29，attempt `ab3df3bd-c448-4070-a9e3-90acc222edd2`。当前 GUI `http://127.0.0.1:63153`，DSH 0.2.2-rc.5。本轮只写本文件，未修改生产代码、实现测试或旧裁决；未安装/卸载 profile（安装由队长经官方管理器完成）、未读浏览器 profile/认证 token、未另起浏览器或服务器。

## 1. 结论（按证据等级）

| 结论 | 等级 | 依据 |
| --- | --- | --- |
| 当前 profile 中 `dsh-autonomous-dev-team` 已安装且 Host row `active` | **已独立核实** | `plugin_manager list_plugins` 返回 `include:autonomous-dev-team`，`enabled:true`、`fiberPhase:"active"`、`patchId:"autonomous-dev-team"` |
| GUI 端口 63153 在监听 | **已独立核实** | `Test-NetConnection 127.0.0.1:63153` = True（仅端口，不代表面板/认证） |
| t28 用户流程（create→settings/authorize→start）与真实 control 组合一致 | **已独立核实（隔离 Context）** | 本轮临时脚本：client `buildAction` 产物被真实 `createControl` 接受，见 §4 |
| 当前字节 Node 全套 / 实际 Electron 集成通过 | **已独立核实** | 182/158 pass/0 fail/24 skip/exit0；43/43 pass/0 skip/exit0，见 §3 |
| 队长报告的 `install_bundle` applied、未登记 root 调用 `autodev_snapshot` 被拒 | **队长报告，未独立复现** | 本会话工具表无 `autodev_*` 工具，无法发起真实工具调用；见 §5 |
| 浏览器已显示新 client、owner 真实点击主流程 | **未验证** | 无浏览器/DOM/截图能力；active Host ≠ 浏览器已加载新 bundle |
| 真实模型成员派工、GitHub PR/远端、活跃 profile job 采集 | **未验证** | 本轮未执行 |

**裁决：当前字节支持的本地安装/流程验证通过；不等于端到端产品验收。** 浏览器渲染与 owner 点击仍须在有连接浏览器的环境补证。

## 2. 包与源码指纹（当前字节）

`package.json`：name `dsh-autonomous-dev-team`、version `0.1.0`、main `./src/index.js`、`./client` → `./src/client/bundle.js`、`dsh.bundle.patch` → `./cordis.patch.yml`、`dsh.client.immediately=true`、无依赖/无安装生命周期脚本。

| 文件 | SHA256 |
| --- | --- |
| `src/client/bundle.js` | `d366273b0d0c688e3543aa3fa14995f082737eb3523b1fa020c869adaa60eb4e` |
| `src/index.js` | `eea5eba28c1aacb7912001733e42365aa2f77a3f293d240c0f43f3f7d5687c56` |
| `src/core/control.js` | `404ba5d3c9d3ec5d316e663743770d95ff653a50c1eb0d38dec596f8bb5bedfe` |
| `package.json` | `34401595668691d2f25f3bfd642defb85a26a0dd3f8161fb02aba2017a070c77` |
| `cordis.patch.yml` | `f53d1314f9973a651a17e7a78b85237a823971dd604878e9f0d6ba96360ab605` |
| `test/integration.test.js` | `b42535fee92a7796f8f9026efd6e95013d0e565b747db8559dc9e3780517ab36`（本轮未改） |

## 3. 独立重跑（当前字节）

| 入口 | 计数 | 退出码 | 耗时 | 日志 |
| --- | --- | --- | --- | --- |
| Node24 全套 `--test 'test/*.test.js'` | **182 tests / 158 pass / 0 fail / 24 skip** | **0** | 98883.2ms | `%TEMP%/autodev-t29-node.log` |
| 实际 Electron+Dsh 0.2.2-rc.5 `--test test/integration.test.js`（显式 `AUTODEV_DSH_ROOT=<DSH_ROOT>`、`AUTODEV_TEST_NODE=<NODE24>`） | **43 tests / 43 pass / 0 fail / 0 skip** | **0** | 120098.9ms | `%TEMP%/autodev-current-live-validation.log` |

- Node 24 项 skip 均为 actual-DSH 专属（含 1 项需安装 Electron+控制台 Node 的 rc.5 PowerShell 用例），不是本轮新增 skip；Electron 下 0 skip，真实 ASAR 用例全部运行。
- Electron 关键 diagnostic 保持：T12 receipt `snap-1/cmd-integration/passed/exit0`；T15 漂移仅 `snap-before/unknown`；T18 `failed/exit7` 且 `cursorReads=0`；T21 取消 `SIGTERM/unknown/exitCode=null`；T6 Loader `fiberState=2`、`inject:["tools"]`。
- 182 = 上轮 171 + t28 client 11 项新增，旧断言未删除/改弱。

## 4. t28 首次使用流程与真实 control 组合

读取 [bundle.js](../src/client/bundle.js) 与 [client.test.js](../test/client.test.js)（27/27 pass，含 create revision0、least-privilege 授权、settings schema、owner flow、WORKSPACE_MISMATCH 保留表单、start 失败恢复、中文错误、无个人路径/secret）。本轮另用隔离 Context 临时脚本（不写入仓库）把 client 构造的 action 直接交给真实 `createControl`，结果：

| 组合 | 结果 |
| --- | --- |
| `project.create`（client `buildAction(null, …)`） | `expectedRevision=0`、`projectId=payload.id`、`requestId` 独立；control `ok:true`，项目 `ready`、revision 1、workspace 正确 |
| `project.authorize`（默认 dispatch/workspace_write/verification） | `ok:true`；`sourceRef={kind:'user_command', id:requestId}`；capabilities 持久化 |
| `project.settings`（defaultModel/budget/queue/critic） | `ok:true`；defaultModel、budget 2、queue.maxMessages 512、critic.blocker/criticalPaths 正确落库 |
| `project.start` | `ok:true`；项目 `running`，captain `sessionId` 由宿主回执绑定 |
| 不同 workspace 的 create | `ok:false, WORKSPACE_MISMATCH`；ledger 无该 project（无副作用） |
| 未授权 dispatch 的 start | `ok:false, AUTHORIZATION_REQUIRED`；`availableActions` 中 start `enabled:false` 且给出“尚未授权 dispatch”原因 |
| 离线/过期 | `availableActions(connection:'offline')` 全部 `enabled:false` |
| 模型工具面 | `TOOL_SPECS` 的 action 集合不含 project.create/authorize/start/settings；member actor 调用 create 被拒（未执行创建） |

说明：该组合使用真实 ledger/control/acceptance 与宿主 stub，证明 client 与 control 契约一致；**不是**真实 profile 的 owner 点击，也不是真实模型成员执行。

## 5. 安装态证据分级与未复现项

- **已独立核实**：`plugin_manager list_plugins` 的 `include:autonomous-dev-team` 行 `enabled:true`、`fiberPhase:"active"`；GUI 端口 63153 监听；`list_bundles` 未列出该本地 linked 包（作为 plugin row 安装），不影响 Host row active 的事实。
- **队长报告，未独立复现**：`install_bundle` 曾 already-installed、`remove_bundle` 后重新安装最终 `stage=enable/application=applied`；未登记 root 调用 `autodev_snapshot` 返回 “managed execution is not admitted”。本会话工具表没有 `autodev_*`，无法发起该调用；不将“工具不存在”当作拒绝证据。
- **active Host ≠ 浏览器已显示新 client**：Host row active 只证明 Host 侧装载；浏览器是否已加载/刷新新 `bundle.js`（含 HMR 时序）未验证。

## 6. UI/UX 检查（dsh-doc verification 口径）

基于 [ui-live-review.md](ui-live-review.md) 与 t28 改动：

- 可发现性/主流程：空账本创建表单、设置与授权 tab、启动按钮、中文错误与恢复提示已存在；创建/授权/设置/启动四个 owner 动作均只在 owner HTTP 路径，模型工具面不暴露。
- 键盘/焦点：tab 方向键/Home/End、`focus-visible`、原生 button/input/select；窄屏 `@media (max-width:720px)` 单列；`prefers-reduced-motion` 与“减少动效”；主题 token `--dsw-alias-*`（primary 按钮字面色为 P2 low）；离线/过期/409 禁用写入并只重读。
- 未验：真实浏览器渲染、亮/暗主题对照、窄屏截图、owner 点击、console 是否 `slot entry crashed`。

## 7. 风险与未验证边界（必须随结论保留）

1. **sourceRoot/workspace 选择未验证（high 风险）**：`index.js` 的 workspace 依次取显式 `config.workspace`、`ctx.get('workingDirectory')`（per-session service，不是天然 `.path`；代码尝试 string/`.path`/`.cwd`）、`ctx.cwd`、`process.cwd()`。若安装 profile 未显式配置 `workspace`，且 workingDirectory service 无 path/cwd 或与用户期望工作区不同，插件 root 可能取进程 cwd；用户填写“当前工作区”会被后端 `WORKSPACE_MISMATCH` 拒绝。当前安装 profile 的插件 config 未从公开只读接口取得，需在安装态用真实 create 验证，或在插件 config 显式设置 `workspace`。
2. **浏览器/owner 实机**：无浏览器工具，未做真实点击；active Host 不等于面板已显示新 client。
3. **真实模型成员**：未启动/派工；`MODEL_UNAVAILABLE`/`PARENT_UNAVAILABLE` 仅由代码与测试覆盖，未在活跃 profile 实跑。
4. **GitHub**：未创建 PR/未访问远端；历史 403 仍只是外部权限报告。
5. **job 结算采集**：未在活跃 profile 实测。
6. 未读浏览器 profile、cookie、token；未另起浏览器/服务器/mock renderer。

## 8. 建议的补证步骤

1. 在已连接的 owner 浏览器打开 `http://127.0.0.1:63153`，确认主区 `autonomous-dev-team` 面板与侧栏入口出现、console 无 slot crash；截图亮/暗主题与窄屏各一张。
2. 用真实 owner 完成 create（填写当前工作区）→ settings（模型路由）→ authorize（至少 dispatch）→ start；记录 `WORKSPACE_MISMATCH` 是否出现；若出现，核对插件 config `workspace` 与 workingDirectory 服务实际值。
3. 启动后确认 captain 真实 session/activity 与工位显示一致；再验证暂停/恢复与 `resume_required`。
4. 真实模型成员与 GitHub PR 另行授权后验证；未完成前不得宣称端到端产品验收完成。
