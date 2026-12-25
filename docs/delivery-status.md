# 首版交付状态（t30）

更新：2026-12-06（Asia/Shanghai）
当前分支：`feat/initial-plugin`
插件：`dsh-autonomous-dev-team@0.1.0`
profile：desktop；包已通过官方 `plugin_manager` 安装。

## 1. 当前结论

| 项 | 状态 | 证据等级 |
| --- | --- | --- |
| Host 插件已安装并 active | `enabled:true`、`fiberPhase:"active"`、`patchId:"autonomous-dev-team"` | t29 独立核实 |
| `install_bundle` 最终 `stage=enable/application=applied` | 队长报告 | 未由本文件作者独立复现 |
| t28 create → settings → authorize → start 主流程与真实 control 契约一致 | 隔离 Context 组合通过 | t29 独立核实 |
| 当前字节 Node 全套 | 182 tests / 158 pass / 0 fail / 24 skip / exit 0 | t29 独立复跑 |
| 当前字节实际 Electron+DSH rc.5 | 43 tests / 43 pass / 0 fail / 0 skip / exit 0 | t29 独立复跑 |
| 浏览器渲染、owner 真实点击、真实模型成员、GitHub PR/远端 head、活跃 profile job 采集 | **未验证** | 无浏览器/DOM/授权运行证据 |

**当前结论是“本地安装/流程验证通过”，不是端到端产品验收通过。**

## 2. 可追查提交与源码指纹

历史本地提交（按时间）：

| commit | 内容 |
| --- | --- |
| `c38d860` | 隐私清理后的首版基线 |
| `147fceb` | 可安装包元数据、locale、icon、check-package 增强 |
| `322e9a1` | install-validation 文档移除本机路径细节 |
| 本文件所在提交 | t28 client/test 已验证改动、t27/t29 独立文档、README/install-validation 当前状态与本文件 |

t29 记录的当前字节文件 SHA256（未在 t30 重写）：

| 文件 | SHA256 |
| --- | --- |
| `src/client/bundle.js` | `d366273b0d0c688e3543aa3fa14995f082737eb3523b1fa020c869adaa60eb4e` |
| `src/index.js` | `eea5eba28c1aacb7912001733e42365aa2f77a3f293d240c0f43f3f7d5687c56` |
| `src/core/control.js` | `404ba5d3c9d3ec5d316e663743770d95ff653a50c1eb0d38dec596f8bb5bedfe` |
| `package.json` | `34401595668691d2f25f3bfd642defb85a26a0dd3f8161fb02aba2017a070c77` |
| `cordis.patch.yml` | `f53d1314f9973a651a17e7a78b85237a823971dd604878e9f0d6ba96360ab605` |
| `test/integration.test.js` | `b42535fee92a7796f8f9026efd6e95013d0e565b747db8559dc9e3780517ab36` |

## 3. t28 首次使用流程

t28 新增的能力（仅 `src/client/bundle.js` 与 `test/client.test.js`，本轮只选择性提交、不改字节）：

- 空账本创建项目：完整 UUID、name/workspace/goal 校验；create 使用 `contractVersion=1`、`projectId=payload.id`、`expectedRevision=0`。
- 项目设置与授权：默认/四角色模型、budget/queue/critic；7 个 capability 多选，默认仅 dispatch/workspace_write/verification，GitHub 写默认不选。
- 授权 `sourceRef` 仅由 UI 生成 `user_command`，绑定真实 requestId；界面不可编辑或伪造 `host_event`。
- 启动门禁与失败恢复：无 dispatch 不可启动；`MODEL_UNAVAILABLE`/`PARENT_UNAVAILABLE`/`CAPTAIN_START_FAILED`/`HOST_UNSUPPORTED` 显示恢复路径。
- 离线/过期/409 禁用写入并只重读，不重放。

独立验证：`test/client.test.js` 27/27 pass；t29 用隔离 Context 将 client 产物交给真实 `createControl`，create/authorize/settings/start 组合通过；不同 workspace 返回 `WORKSPACE_MISMATCH` 且无副作用；未授权 dispatch start 返回 `AUTHORIZATION_REQUIRED`。详见 [live-validation](live-validation.md)。

## 4. 包与安装

- package name/main/exports/client/locale/icon 与 `cordis.patch.yml` 一致；`check-package.mjs` 校验通过。
- locale：英文标题 `Autonomous development team`、中文标题 `自主开发团队`；icon 为原创 36×36 SVG。
- 无运行时依赖、无 install/preinstall/postinstall/prepare 脚本。
- 当前安装由队长通过官方 `plugin_manager` 完成；未用 profile 手工 patch/pnpm，未另起服务器。

## 5. 远端同步

- 目标：用户已授权的 private 仓库 `dsh-autonomous-dev-team`，owner 为配置中的 GitHub 账号；远端默认分支 `feat/initial-plugin`。
- 前次远端 head：`8fa60e44a56cc7e6ad6d2cc2cbd7272e38d983b9`（t25 Git Data API 交付，tree `68a4a93e...`）。
- t30 继续使用 GitHub Git Data API 快进，避免已故障的 git smart HTTP；只使用本地 commit 中 blob（不读工作区 CRLF 内容），保留 mode/增删项，父提交为远端当前 head，`force=false`。
- 不创建 PR、不合并、不发布；不把 credential 放入 URL/文件/输出。
- 为避免文档自引用，本文不嵌入自身所在提交的远端 SHA；同步后的最终 remote commit/tree 与逐文件 mode/blob 对账结果由 t30 任务报告给出。

## 6. 仍未验证

- 真实浏览器渲染、主区/侧栏可见性、console 无 slot crash、亮/暗主题与窄屏。
- 真实 owner 点击 create → settings → authorize → start。
- workspace 自动发现（workingDirectory/per-session）与用户填写当前工作区的 `WORKSPACE_MISMATCH` 风险。
- 真实模型成员派工/执行、GitHub PR/远端 head 对账、活跃 profile job 采集。

在这些证据补齐前，不得宣称端到端产品验收完成，也不得把 Host active 或本地测试当作浏览器/模型已工作。

## 7. 首次同步记录（内容提交）

- 本地内容提交：`b7f6a5e6965e0f3f2992da9c10106521633ad380`，tree `15f9f41d2482e33af91a3dd5177cd5dba4bb89cd`，50 个 blob。
- 远端父提交：`a8d6e21733d0125495d96f2a5fffe5e2efb6257f`（tree `dad355ff46e109e6051262e2234b860a4d875097`）。
- 通过 Git Data API 创建 12 个变更 blob、0 个删除项，新 commit `1f122b8077007413d0d1d2ad2482982a85c7c36d`，新 tree `15f9f41d2482e33af91a3dd5177cd5dba4bb89cd`。
- 逐项核对：50/50 blob 的 SHA 与 mode 均匹配本地 commit，mismatches 为空；远端 tree 与本地内容 tree 相同。
- 本文件本身在该内容提交之后追加本节，因此会由后续文档提交再同步一次；最终远端 HEAD 见 t30 任务报告，不把本次内容提交误写成最终 HEAD。

## 8. t31/t33 工作台重设计与对比度修正

### 8.1 已审查字节

| 文件 | SHA256 |
| --- | --- |
| `src/client/bundle.js` | `E011036466DFE5DA47DD3F3443E5EA25CE75B8A52229DD39F66132D5F3912EA0` |
| `test/client.test.js` | `4133225C6392329E89198CC1DD084E2A8E6CC5F049B5672C3FB356555D4095BC` |

t31/t33 只改 Client 与其测试、已批准的 design/plan 文档；Host/core/package/index/数据/独立审查报告未改。t31 为「简洁工作台」主题与首次使用层次，t33 修正 t32 量出的 primary/danger 普通文字对比度；t32 的旧测量保留在 [ui-redesign-validation](ui-redesign-validation.md)，t34 追加复审段，旧结论未删除。

### 8.2 独立复核事实（t34）

- **t34 verdict=pass（源码/行为层），不是整个产品验收通过**。
- 对比度：primary light normal 18.90 / hover 9.59，dark normal 11.57 / hover 10.39；danger 普通文字 label light 18.10 / dark 15.38；danger 色只用于边框/下划线（light 4.31 / dark 4.89，非文本 ≥3）；focus 4.06 / 6.91（非文本 ≥3）。旧 `button-info-fill + label-on-color`（4.23 / 2.33）已移除，测试断言不得回归；插件无自造 hex/rgb/fallback，选择器均 rooted。
- 布局/首次使用：960px 限宽、单列表单、textarea rows6/min-height 150、高级项目 ID 默认折叠且错误时展开聚焦、字段 `role=alert`/`aria-invalid`/`aria-describedby`、`WORKSPACE_MISMATCH` 定位到项目文件夹、诊断默认折叠、onboarding 三阶段只依真实 project/settings/authorization/host。原 27 条行为断言保留。
- t34 独立重跑：client 33/33 pass exit0；Node 全套 188 tests / 164 pass / 0 fail / 24 skip / exit0（101.3s）。client→真实 control 组合复跑 create revision0、authorize、settings、start 成功；WORKSPACE_MISMATCH 不落库；无 dispatch `AUTHORIZATION_REQUIRED`；offline 全禁用；`TOOL_SPECS` 无 USER_ONLY。

### 8.3 t35 集成验证

- `node scripts/check-package.mjs`：`ok=true`，exit 0。
- `node --test 'test/*.test.js'`：**188 tests / 164 pass / 0 fail / 24 skip / exit 0**（%TEMP%/autodev-t35-node.log）。
- Host/core/actual 集成路径字节未改，沿用 2026-12-06 t29 独立复跑的实际 Electron+DSH rc.5 **43 tests / 43 pass / 0 fail / 0 skip / exit 0**，未在 t35 重复整套慢测试。
- 本轮只选择性提交已审查字节，未改生产逻辑或断言，未安装/移除 profile、未重启宿主、未创建 PR/合并/发布。

### 8.4 安装态归属与仍未验证

- 队长报告：对真实安装账本只读核对 `projects`/`attempts` 均为空；随后 official manager `remove` applied → `install` **stage=enable / application=applied** 完成最终包重载。该重载为队长报告，本文件作者未自行 reload，也未独立复现 manager 结果。
- **application=applied / Host active 不等于浏览器 after 通过**：真实明暗主题、375px/窄屏截图、owner 点击、console 无 slot crash、安装态 GUI 是否加载新 bundle 均未取得。
- 真实模型成员派工/执行、GitHub PR/远端 head 对账、活跃 profile job 采集仍未验。
- 在这些证据补齐前，只能表述为“源码/测试/组合通过、已重载安装”，不得称作端到端产品验收通过；after 截图需由用户在浏览器刷新后提供。
- 本次选择性提交后的最终本地/远端 SHA/tree 对账见任务报告；文档不嵌入自身提交的远端 SHA 以避免自引用。

## 9. t43 会话化交付状态（2026-12-07）

### 9.1 当前结论

| 项 | 状态 | 证据等级 |
| --- | --- | --- |
| 会话主流程：对话确认 → `autodev_session prepare` 草案 → `/autodev` 当前 Session 右栏 → 用户点击开启 | 已实现；草案/同版/目录/能力/启动阶段有源码与测试 | t51 独立复审 |
| 动态成员、持续续接、停止/quiescence/retirement | 已实现；旧 attempt 迟到回执拒绝 | t51 独立复审 |
| NativeToolExecutor 写授权 | `workspace_write` 缺失在 body 前拒绝；grant 后可写、撤权后拒绝 | t51 独立 actual 反例 |
| schema v3 | v1→v2→v3 自动备份/事务/幂等；不自动绑定/授权/派工 | 源码与迁移测试 |
| 当前字节 Node | 252 tests / 201 pass / 0 fail / 51 ASAR skip / exit 0 | t51 独立复跑 |
| 当前字节实际 Electron+DSH rc.5 | 72 tests / 72 pass / 0 fail / 0 skip / exit 0（旧 44 + session 28） | t51 独立复跑 |
| 真实浏览器/DOM、`/autodev` 实际 slash 投递、owner 点击 | **未验证** | 无浏览器控制证据 |
| 真实模型成员/LLM、活跃 profile job、真实 GitHub PR/远端 head | **未验证** | 无真实模型/远端授权运行证据 |

**结论：源码、SDK 隔离组装、Node 与 actual Electron 集成通过；不是真实 GUI/模型/GitHub 端到端验收通过。**

### 9.2 当前源码/测试 SHA256（交付前字节）

| 文件 | SHA256 |
| --- | --- |
| `src/index.js` | `00BB016C7CBB9DF969625536CC452161FF403982DBE6B54EF49AAECB11F9FF57` |
| `src/core/contracts.js` | `1BD7E051AC773042C10B23B459DEA1F50C328BD520548F97992E2FB2E23F344F` |
| `src/core/control.js` | `1E6C5042D1232DC677AF3230D35E7C4158374F46D1BAE22B1D79BED96F27C3B7` |
| `src/core/ledger.js` | `B5541148FBC01682A94FD846978977F08E7D32B71BEF9B840394A444BA886D41` |
| `src/core/scheduler.js` | `ABB453CE533BFB52F87657B2BB48EE5FA7323254D81C6257BBD92E0AE043338C` |
| `src/host/subagents.js` | `FEC4AC34043C6526DFA7713CB66E3493E6C3F3324692E8FC722924DC0152B97F` |
| `src/host/tools.js` | `DC55FB6726913C98139B1F04639CAFA6F68067A6138D08E0DA70BD406EA2C2E5` |
| `src/host/routes.js` | `CDD884740683ECCB54114C18700563FB1BEF7276E13FB6F9CDFEA0D96155EF73` |
| `src/client/bundle.js` | `A44F6C8AA3BABFA074B0972AF278BABEA7AF31D18D1E6CC08FC103EF8F77D166` |
| `test/client.test.js` | `67DE619B7A7BC25D2C5C58FFB718925E8BF331A83E99EB747AB26ADDEDF8295A` |
| `test/integration.test.js` | `FAE3497BCD8556996A1C8F7A51C201323B2258EA47849741D7767180110E7A25` |
| `test/session-integration.test.js` | `24A6439849CF9B292D74E9AFDA6E00BA0BA11B0AF3E9EF442EAB94438D919307` |
| `package.json` | `1E54A30F7504AD0ED512A2BC9652870166C623317A570C375963BC655B4B0210` |
| `cordis.patch.yml` | `F53D1314F9973A651A17E7A78B85237A823971DD604878E9F0D6BA96360AB605` |

注：t43 交付前仅移除了 `src/core/contracts.js` 末尾多余空行（无业务/断言变化）；t51 审查绑定的是 trim 前的旧哈希 `68537D61…`，本表记录交付字节的新哈希。trim 后本任务重新运行 Node 252/201/0/51 skip 与 actual Electron 72/72/0/0，均通过；check-package 通过。此差异应视为纯格式校正，但仍以当前字节为准交给 t51/后续复审。

### 9.3 交付与同步原则

- 仅选择性提交本轮已验证的源码、实现测试、独立 session 测试/报告和会话化文档；不覆盖用户/App 代码或不明改动。
- 本轮内容提交：`704cd432fbffde98dd501bf60637505ee7661982`（tree `4e35ed77f529af8924b5b7d2e61b3b66adc3a84a`，29 files）；本文件随后的状态提交只校正交付记录，不改变源码/测试字节。
- 安装/更新只由队长通过官方 `plugin_manager` 统一执行；本任务不安装、不手改 profile、不另起服务器。是否重载以实际 manager 结果为准。
- 私有仓库沿用既有授权，push 前核 owner/private/head；使用 `force=false` 快进；未知结果先 GET 对账，不盲目重试；不创建 PR、不合并、不发布。
- 凭据只在本机进程内存使用，不写入文件/URL/日志/仓库；个人绝对路径、数据库、日志、截图和真实 App 目录不入仓。
- 本轮最终本地提交/远端 head 与逐 blob/mode 对账结果见任务报告；为避免文档自引用，不在本节写入自身提交之后的远端 SHA。

## 10. t57/t56 右栏改版与模型能力（2026-12-08）

### 10.1 结论与证据

| 项 | 状态 | 证据等级 |
| --- | --- | --- |
| 右栏 v2：项目卡、分段进度、队长/成员树、当前任务、按需成员 | 源码 + client 49/49 + 宿主 React server-render 烟测 | t59 独立验收（真实浏览器未验） |
| 4 核心角色头像 data URI、未知角色首字回退、预备角色未内嵌 | 源码、PNG 签名/字节、client 测试 | t59 独立验收 |
| 启动异常/状态真实性（uncertain/failed/starting，paused/resume/offline） | 源码、client 49/49、独立场景 | t59 独立验收 |
| `reasoningEffort` null/省略 = 模型默认，agentOptions 不含该字段 | 源码 + contracts/host/session-team 测试 | t56 实现 + t59 复核 |
| 只读模型目录 `autodev_session models`（ctx.llm 公共 API） | 源码 + host/actual session-startup | t56 实现 + t59 复核 |
| 当前字节 client | 49/49 pass / 0 fail / exit 0（301.157ms） | t59 独立复跑 |
| 当前字节 Node 全套 | 261 tests / 209 pass / 0 fail / 52 ASAR skip / exit 0（200.463s） | t59 独立复跑 |
| 当前字节实际 Electron+DSH rc.5 | 72/72 pass / 0 fail / 0 skip / exit 0（220.862s） | t59 独立复跑；t58 fixture 对齐 |
| 真实浏览器/DOM/明暗窄屏、`/autodev` 投递、owner 点击、真实模型/LLM、GitHub 远端、安装态 reload/活跃 job | **未验证** | 无真实运行证据 |

### 10.2 关键字节

| 文件 | 大小 | SHA256 |
| --- | --- | --- |
| `src/client/bundle.js` | 424,287 | `6BE44DA3503144DC823B479912A517BA07FDD959330A5BBC2709277D4876EDC9` |
| `test/client.test.js` | 101,131 | `6D956E50134C785F55630245B7C5CB6318476424D615B3928E62CA65C16E37E6` |
| `src/core/contracts.js` | 40,449 | `D38190B8235C22EA9899E07C6140DFA58533F7BFEAB56DF76063E8CFE3A3A479` |
| `src/host/subagents.js` | 66,382 | `28EF7131C67ADDF4EAB931C8214A92F5FD1446A928901B4F7691493262145E98` |
| `src/host/tools.js` | 9,784 | `49962776B318077A1F36FAC2E071965C4205D20AD1AC1D9E528BE18CA42DD3D9` |
| `src/host/routes.js` | 15,389 | `14294CA45322D05E1E2C5641FC31F119E063D1D02893BFEACDD2FAF8EB962EA9` |
| `src/index.js` | 14,308 | `79F1433449875A56E2C8EEEF0BCB6E30C680D60C0B862744936A92C8D520190C` |
| `test/integration.test.js` | 79,585 | `308824415DCB3D14C07B8C745F0F1897EEFBE1CBFDD9B0C6B1338618F21C518E` |
| `test/session-integration.test.js` | 62,891 | `24A6439849CF9B292D74E9AFDA6E00BA0BA11B0AF3E9EF442EAB94438D919307` |
| `docs/ui-v2-validation.md` | 9,654 | `7546E828F69ADF372EFE495068778C0412B3C88391E37A8BD3F6A9F4E4E3CD44` |

t59 记录两处非阻断更正：t57 报告头像 base64 合计 171,253，实测 171,064（差 189）；设计稿 06 的“历史尝试与取消项”折叠尚未在该任务页落地，当前以任务/attempt 失败状态与最近启动操作分区域展示。

### 10.3 交付与隐私边界

- 头像只以 PNG data URI 内嵌；无网络/CDN/静态路由请求；product/sre/security/data 未内嵌、未启用。
- `artifacts/autodev-ui-design-v2/` 设计素材与 characters 不提交、不打进包；包内不含 design PNG。
- 不安装/卸载/重载 profile（队长统一更新）；不重启宿主、不触真实模型/凭据明文/远端 PR。
- 本轮内容提交：`fecb3ce36aba5c978e4bf988c260a88ad1fcc793`（tree `7a34daff1a812c3e835c4335550a3b2cbaa753ee`，17 files）；随后状态提交只更新本记录，不改变源码/测试字节。
- 本轮本地提交/远端 head、逐 path blob/mode 对账见任务报告；文档不自嵌入自身提交后的远端 SHA。真实浏览器/owner 点击/模型/GitHub 仍未验，不称端到端完成。

## 11. t61/t63 首屏修正、Host 就绪与队长交接（2026-12-08）

### 11.1 结论与证据

| 项 | 状态 | 证据等级 |
| --- | --- | --- |
| 首屏顺序 Header→tabs→active 状态→内容；工位项目卡/成员树，任务不重复项目/控制 | 实现 + client 52/52 + server-render 烟测 | t64 独立源码/组件；真实 DOM 未验 |
| 完成的开启记录与 ControlBar 归决定 tab 并折叠；uncertain/failed/starting 在 tabs 后持续突出 | 实现 + client 52/52 | t64/t65 |
| 0 任务/1 队长空状态不假造任务/成员/规划 | 实现 + client 52/52 | t64/t65 |
| HostAdapter 真实 state/readiness（服务+control+disposed；version unknown 仅诊断） | 实现 + real adapter 回归 + control snapshot | t64 独立 |
| 初次 captain 交接 goal/需求验收/已有任务/capabilities；空 tasks 先 snapshot→plan→task，不伪造任务 | 实现 + session-team/realRuntime 回归 | t64 独立 |
| model-visible snapshot/action render 含 goal/验收/实体/revision/错误码/operationId | 实现 + render 回归 | t64 独立 |
| activation 观察持久化、CAPTAIN_BOOTSTRAP_NO_TASKS 与 failed 分开、不自动重放 | 实现 + ledger/control 测试 | t63/t64 |
| 当前字节 client | 52/52 pass / exit 0 | t64 独立复跑 |
| 当前字节 Node 全套 | 271 tests / 219 pass / 0 fail / 52 ASAR skip / exit 0 | t64 独立复跑 |
| 当前字节 actual Electron+DSH rc.5 | 76/76 pass / 0 fail / 0 skip / exit 0 | t64 独立复跑 |
| 真实浏览器/DOM/明暗窄屏、`/autodev` 投递、owner 点击、真实模型/LLM、GitHub 远端、安装态 reload/活跃 job | **未验证** | 无真实运行证据 |

t65 独立审查 verdict=pass，附两项非阻断残余：设计 06 任务列表顶部紧凑项目卡/当前需求未保留（Header 仍有项目上下文）；默认 captain prompt 未逐项列出 capabilities（roleGuard 仍强制）。t64/t65 报告分别为 `docs/live-sidebar-validation-20261208.md`、`docs/live-sidebar-review-20261208.md`。

### 11.2 关键字节

| 文件 | 大小 | SHA256 |
| --- | --- | --- |
| `src/client/bundle.js` | 427,671 | `72668DD4ED0ADF4DD27522FC7EC6AE4173EB5CEC7263B29D320CF1FFB1A138BE` |
| `test/client.test.js` | 106,727 | `26F154EE3BA33DAF1B938FFC6EEA23227FC7FCC6BAAE4E29BE29D34C17B14E8B` |
| `src/core/control.js` | 80,259 | `340F2C8F75432F207F9918E19EDAF7B079FD587F4654A6DEA616575C71852FEF` |
| `src/core/ledger.js` | 191,006 | `F02812E19DD3562067EC1CED3CB3F096E4225AB64428D81EFF696E83A871913A` |
| `src/host/subagents.js` | 69,134 | `7064F2469236E563B6659CDFC701F40B39F23ACCBBEAED7776129CC0BA10E588` |
| `src/host/tools.js` | 13,964 | `B47D83966648C1F19459C5202648A59E1F3EBBB460D0E0A89AE3D72DF7DEE99A` |
| `src/index.js` | 15,602 | `196BEAB443917F6592436645C1EA633AACBE700A0A4467FCBE9F8AD37E4BA1B6` |
| `test/host.test.js` | 40,971 | `36D1D15CB9F4998EFB31A24FC4FC00CAF1D697CC1DCB7BB760F1A8AC754661A0` |
| `test/session-command.test.js` | 8,132 | `1BDC25D74D874957FDA3366041A6F54E6470FEC4A126B3F8695912CEC771DCBC` |
| `test/session-team.test.js` | 14,524 | `016D87D3EF84305474330D586F48385CF95089C0DED327E27A27928B657BDE9F` |
| `test/integration.test.js` | 88,691 | `BBB24F06B6C92C2B7D1B83B8D7644F8F5C48BF8E478987C14BC0CB8899EC2B09` |
| `test/session-integration.test.js` | 64,188 | `77990873317703339949DC3108C4F3A38853A615A99C7167FCF5DCD2011BE713` |

### 11.3 交付、实际运行项目与部署边界

- 本轮仅选择性提交已审查的 t61 client、t63 Host/core/index/tools/tests、t64 独立 integration/validation、t65 review/t62 diagnosis；不对源码做格式重写。
- `tools.js`/`session-command.test.js` 的既有 models renderer 与 t63 结构化 render 已由 t64 独立覆盖并纳入本交付；作者归属见任务报告。
- 当前真实 running 的村情项目**未停止、未恢复、未重建、未改账本**；安装态仍加载热更新前代码。新代码需要队长/owner 在核对安全后重载 profile，并明确由 owner 决定是否继续，不能自动重派旧任务或伪造任务完成。
- 部署准备事实（队长报告，2026-12-08）：队长用 `node:sqlite` backup 从真实 ledger 的只读连接生成 `<dataDir>/backups/pre-live-sidebar-20261208-3223d9a1.sqlite`，290,816 bytes；备份 `quick_check=ok`；源与备份均为 running 项目 1 个、tasks 0、members 1；源 `openAttempts=0`。该过程未写源表、未启停模型、未重载 profile。这是**手工 pre-update 一致性备份**，不是 `member_observations` 自动迁移备份；`0 attempts` 不能保证 LLM 绝无活动。
- 队长将向真实 owner 确认是否立即重载；重载后用户需手动继续。插件不替用户停止/恢复/重派，实际账本一致性备份与最终部署由队长处理。
- t65 非阻断残余如实保留：设计 06 任务列表顶部的紧凑项目卡/当前需求未保留，项目上下文仍在 Header；capabilities 以当前授权/roleGuard 与结构化 snapshot 为准，不逐项写进默认 prompt；`member_observations` 是 v3 上的 additive 表，未 bump schemaVersion、不是迁移，不声称已有迁移备份或自动恢复。
- additive `member_observations` 表为非破坏性 schema 扩展，但无 schemaVersion bump/迁移备份；部署说明须注明，不能声称自动恢复。队长另行做实际账本一致性备份，是否立即重载当前 running 项目需真实 owner 最后确认，不由插件停止/恢复或重派任务。
- 本轮内容提交：`51438bbed688eda1fe67309830d984024455cfbc`（tree `300d208f8e72a44951277002670331fced70faf6`，18 files）；随后状态提交只更新本记录，不改变源码/测试字节。
- 包检查、UTF8/privacy、diff 与远端 blob/mode 对账见任务报告；真实浏览器/owner/LLM/GitHub 仍未验，不称端到端完成。


## 12. Antigravity App 2.39.x 移植、死锁修复、SDD 档案与巡查（2026-12-14）

### 12.1 交付内容与验证层级

| 层级 | 状态 | 实证说明 |
| --- | --- | --- |
| 第 1 层：单元测试与共享核心回归 | ✔ 通过 | 15 个非实机 Electron 测试文件 **181/181 pass（0 fail，1 skip）**，覆盖 DSH 既有合约/账本/调度/控制/客户端/路由/GitHub/会话测试及 Antigravity 新增回归；`scripts/check-package.mjs` `ok: true`。（注：在 Windows `agy-node.cmd` 环境下全量跑 `test/*.test.js` 时，`workspace.test.js` 10 项断言本身通过仅 `rmSync` 清理临时 `.git` 目录报 `EPERM`，`verification-command.test.js:161` 缺 `NEEDS_NODE` skip 标记，均属既有 Windows 环境差异，与本轮改动无关。） |
| 第 2 层：协议、适配器与插件包严格校验 | ✔ 通过 | `scripts/build-antigravity.mjs` 同步共享核心与构建 `panel.html`；`agy plugin validate --strict` 通过（`skills 2 · agents 4 · rules 0 · hooks 1 · mcpServers 1 · sidecars 0`）。 |
| 第 3 层：Antigravity 2.39.x 全局安装 | ✔ 通过 | 通过官方 `agy plugin uninstall` → `install` → `enable` 安装至全局插件目录；数据目录隔离于 `plugin_data/autonomous-dev-team`。 |
| 第 4 层：真实侧栏 UI（v3 SDD 证据、无穿线 DAG、文件芯片 `toggle-aux-pane`、成员会话入口、明暗/窄栏） | **待实测** | 自动化仅验证 view-model 与轨迹解析纯函数；需在 Antigravity App 2.39.x 新会话实测。 |
| 第 5–7 层：真实点击开启、完整实现 + 独立验收终裁 + `.autodev/` 自动归档、暂停/重启人工继续 | **待实测** | 需在干净测试沙箱新会话完成真实桌面端端到端验证。 |

### 12.2 本轮关键工程改进

- **4 类生命周期死锁 + 2 处调度缺陷**：打通 `verification`/`integration` 强实证关闭路径；终态自动静默释放单写者 `resource_locks`（修复 `quiescentAt === undefined` 判断漏判）；暴露 `task.retry` 预算门控重试；`team.retire` 与 `task.reassign` 撤销会话绑定并即时结算隔离状态（界面如实标示「已隔离」，不虚称进程已终止）；修复 `scheduler.js` 成员复用丢弃 `delivered.invocation` 缺陷。
- **SDD 工作区持久记忆（`<workspace>/.autodev/`，随 Git 留存）**：支持 `.autodev/constitution.md` 自动注入、`autodev_session(prepare)` 返回 EARS 语法建议 `earsHints`、独立验收 `pass` 后由宿主自动归档 `.autodev/specs/<reqId>.md` 与 `.autodev/memory/lessons.md`（队长保持只读）。
- **实时轨迹与疑似卡住巡查**：`autodev_ui_poll` 受限脱敏读取子代理 `transcript.jsonl` 尾部动作与主机验证日志原文；默认 10 分钟无新轨迹仅浮出提示与「回看轨迹 / 通知队长改派」按钮，不自动改派或重放任务。


## 2026-12-15 SpecoDev 全量更名与白名单式 Skill 挂载

在保留 DSH 宿主版本与导出完全兼容的前提下，Antigravity 2.39.x 插件已完成全量品牌统一与通用 Skill 挂载升级：

- **全量改名为 `SpecoDev`**：
  - 插件 ID `specodev`、显示名 `SpecoDev`、数据目录 `<USER_HOME>/.gemini/antigravity/plugin_data/specodev/`、MCP 服务与工具前缀 `specodev_*`、4 个子代理 `specodev-{captain,engineer,reviewer,critic}`、2 个编排技能 `/specodev` 与 `specodev-captain`、Hook 守卫 `specodev-team-guard` 与标记 `[specodev-{coordinator,member}:...]`。
  - 工作区持久记忆目录切换为 `.specodev/`，同时无感兼容回退读取旧 `.autodev/` 目录。
- **白名单式按角色/按任务挂载 Skill（默认空、绝不自动塞入本机全部 Skill）**：
  - 新增 `hosts/antigravity/server/skills-catalog.js` 与 `specodev_session(action: "skills")` 只读发现本机与工作区标准 Skill 目录。
  - `src/core/contracts.js` / `ledger.js` / `control.js` / `scheduler.js` 扩展支持可选 `settings.roleSkills`、`draft.roleSkills` 与 `task.skills`（保持 Schema v3 兼容与 DSH 零破坏）。
  - 派单简报自动附带显式挂载 Skill 的精确 `SKILL.md` 路径，要求工程师动手前 `read_file` 完整阅读遵守，并自动同步给独立验收员/Critic 核查红线；草案卡片、任务详情与「决定」页均可直接查看/增删挂载 Skill。
- **本轮验证分层结果**：
  1. DSH 包校验：`scripts/check-package.mjs` `ok: true`；
  2. 15 份核心与 Antigravity 回归测试：`185 / 185 pass`（`0 fail`，`1 skip` 需实时 DSH Electron 环境）；
  3. Antigravity 2.39.x 严格校验与官方安装：`agy.exe plugin validate --strict` 通过（`skills 2 · agents 4 · hooks 1 · mcpServers 1`），旧插件 `autonomous-dev-team` 已停用，`specodev` 已安装并启用至 `<USER_HOME>/.gemini/config/plugins/specodev`；
  4. 真实新会话点击开启与带公司 Skill 端到端实跑：待用户在 Antigravity 新会话中发起 `/specodev` 实测。
