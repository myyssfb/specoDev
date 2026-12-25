# 右栏改版与模型能力独立验收（t59）

日期：2026-12-08。验收者 reviewer-go（独立验收，未参与 t56/t57 实现）。任务 t59；本次只写本文件，生产代码、实现测试、历史裁决与设计稿均未改。设计稿 `artifacts/autodev-ui-design-v2/` 只作为参考，不是运行证据。

## 结论

**verdict=pass（源码、client 单测与 actual 隔离集成层）**。头像内嵌、工位树/分段进度、状态真实性、模型默认推理显示、既有控制与安全语义均通过独立核对；client **49/49**、Node 全套 **261 tests / 209 pass / 0 fail / 52 ASAR skip / exit0**、显式 env 实际 Electron 旧+新 **72/72 pass / 0 fail / 0 skip / exit0**。t58 的 fixture 对齐已确认，原 Loader 失败项通过（fiberState=2）。

两项非阻断记录：t57 交付说明称头像共 171,253 base64 字符，实测 **171,064**（差 189，见 1.1）；设计稿 06 的“历史尝试与取消项”折叠未在本轮任务页落地，当前以任务/attempt 的失败状态与最近一次启动操作分区域展示（见 3.2）。二者不影响本轮验收结论，建议后续更正/补充。

## 1. 头像内嵌与回退

| 核对项 | 实测 |
| --- | --- |
| 角色集合 | `CHARACTER_AVATARS` 只有 captain、engineer、reviewer、critic 四个键 |
| data URI | 4 个 `data:image/png;base64,...`，无外部 URL、无 CDN/静态路由、无 `new Image`/外链 `src` |
| PNG 签名 | 四个解码后均以 `89504e470d0a1a0a` 开头，字节数 25,742 / 36,212 / 32,785 / 33,555（均 >10k） |
| base64 长度 | 34,324 / 48,284 / 43,716 / 44,740，合计 **171,064** |
| 回退 | `Avatar` 对未知/缺失角色取显示名首字（`label.trim().slice(0,1)`），空则 `·`；测试用 `role:'unknown', name:'赵六'` 渲染出“赵” |
| 预备角色 | `avatarForRole('product') === null`；product/sre/security/data 未内嵌；`MODEL_ROLES` 仍只有四个核心角色 |
| bundle | 424,287 bytes，SHA256 `6BE44DA3503144DC823B479912A517BA07FDD959330A5BBC2709277D4876EDC9` |
| 无静态路径 | client 测试断言源码不含设计稿/`characters/*-160.png` 等运行静态路径 |

1.1 交付说明差异：t57 报告“共 171,253 base64 字符”，本轮从 bundle 直接正则统计为 171,064（四个值之和）；bundle 总字节 424,287 与 t57 报告一致。差异 189 字符（约 0.11%）应是报告统计口径问题，功能与资产完整性不受影响，建议在交付记录中更正该数字或注明口径。

## 2. 工位页结构

- **项目卡**：`TeamSummaryHeader` 渲染项目名、真实项目状态 Badge、任务完成摘要、`TeamProgress`、实际成员数/任务数/阻塞数、项目详情（会话目录/队长计划）；测试 `team progress summarizes...` 断言项目卡含“总体进度”“实际成员 0”等。
- **分段进度**：`TeamProgress` 按任务数生成 0–24 段（done/running/pending），同屏文字汇总为“完成 X · 进行中 Y · 待验收 Z · 待决定 W”；`describeTeamProgress` 从 tasks/reviews/plan/operations 真实投影，测试断言计数与文案。
- **队长根/子成员缩进连接线**：`StationsView` 将首个 captain 作为根，其余成员放入 `.autodev-station-branch`，带 `.autodev-station-rail` 连接线；成员卡含头像、姓名、角色、状态文字 Badge、模型行、当前任务、成员详情折叠。
- **实际成员按需增减**：工位区标题显示“实际成员 N · 按需增减”；无成员时只显示空态，不预画槽位；测试断言不出现“工程师 02 / 固定四人”，并确认 3 名成员的实际成员文案。
- **当前任务**：StationCard 显示 `当前任务` 与任务标题/状态；未派工显示“未派工”，不会伪装执行。

## 3. 状态真实性

- `describeTeamStartState` 对 uncertain/failed/starting/reserved/authorized/project_created 走 `pending` 分支：显示“开启待核对/开启失败/队长启动中/开启中”，项目卡显示“项目已创建（队长待核对）”“项目已创建、授权已记录”等，**不显示“团队已开启”**。
- `StartOperationStatus` 在 team 存在时仍渲染（独立于 draft-only 摘要），显示阶段、项目、已确认范围、errorCode 与“刷新服务端状态”；无“重试/自动重放”按钮。
- completed 且项目为 paused/pausing/resume_required/stopped/stopping/blocked 时分别显示“团队已暂停/等待用户继续/团队已停止/团队停止中/团队受阻”，不误标“团队已开启”；running 时才显示“团队已开启”。
- offline 时 header 将“团队已开启”改为“团队状态待确认”，项目卡显示“上次运行中（离线）”；测试 `completed start history does not hide paused, resume-required or offline project state` 覆盖。
- 独立测试覆盖：`team with a durable start operation keeps stage/error visible and never claims captain success`、`start errors and team-open history remain truthful when the team view is re-fetched`、`transient start errors keep the persistent status visible without inventing a retry`。
- 3.2 历史失败/当前阻断：任务/attempt 的 `failed` 状态以 Badge 与成员/任务详情展示，当前启动阻断在 `StartOperationStatus` 独立展示；本轮未发现把历史失败当作当前成功、或把当前 uncertain 当作已完成的分支。**残余**：设计稿 06 的“历史尝试与取消项”折叠未在本轮任务页实现，当前只显示当前 attempt 状态，没有独立历史 attempt 列表；作为后续补充建议，不影响本轮“当前阻断不误报”的验收。

## 4. 模型显示与后端一致性

- `modelRouteLabel` 仅在 `reasoningEffort` 为非空字符串时显示原值；null/undefined/空串统一显示“模型默认推理”，不会输出 `null`、`undefined` 或尾随“ · ”。
- client 测试 `empty reasoning effort is shown as model default, never null or an empty string` 覆盖 describeMember 的 null/''/undefined 与会话草案 default/role route；与后端 t56 的“省略/null 时 agentOptions 不出现 reasoningEffort 字段”一致（t58 已独立复核，host.test.js 与 contracts/session-team 用例通过）。
- UI 没有新增“查询模型目录”按钮或调用；`autodev_session` 的 `models` action 由后端只读提供，UI 未暴露，因此不存在点击后不可用的假按钮。

## 5. 既有控制与安全语义

- 对话摘要、同版 owner 开启、Session 隔离、关闭不停止、跨会话拒绝、双点/uncertain 阻断：client 测试 49 条中保留并独立通过（`session summary...`、`session start gate...`、`session controller isolates... never stops a team on view close`、`session controller rejects cross-session...`、`session registry...`）。
- 暂停/停止确认、只读旧入口、动作信封/权限边界：Node 全套 control/team/host 用例通过；client `legacy global tabs are reduced to read-only overview...` 断言旧页只读、无固定四人；本次未新增越权入口或用户专属动作。
- 主题：bundle 无 hex/rgb/hsl 硬编码，新增 avatar 样式仍以 `.autodev-root` 限定并使用既有变量；client `theme CSS uses installed DSH aliases, no dark fallbacks, and is rooted at the panel` 与对比度回归通过。真实明暗/窄屏视觉未验。

## 6. 独立重跑与 t58 fixture

| 命令 | 结果 | 日志 |
| --- | --- | --- |
| Node24 `node --test test/client.test.js` | **49/49 pass / 0 fail / 0 skip / exit0 / 301.157ms** | `<TEMP>/autodev-t59-client.log` |
| Node24 `node --test 'test/*.test.js'` | **261 tests / 209 pass / 0 fail / 52 skip / exit0 / 200.463s** | `<TEMP>/autodev-t59-node.log` |
| 实际 Electron `--test test/integration.test.js test/session-integration.test.js`（显式 AUTODEV_DSH_ROOT/AUTODEV_TEST_NODE/ELECTRON_RUN_AS_NODE=1） | **72/72 pass / 0 fail / 0 skip / exit0 / 220.862s**（旧 44 + session 28；ASAR 用例未 skip） | `<TEMP>/autodev-t59-ui-v2-validation.log` |

- t58 fixture：`test/integration.test.js` SHA256 `308824415DCB3D14C07B8C745F0F1897EEFBE1CBFDD9B0C6B1338618F21C518E`，+16/−1；Loader 测试补齐真实 AgentRegistry、隔离 workingDirectory、真实 HostConnectionService。本次 actual 中 Loader 通过（fiberState=2），旧 44 全通过。
- 当前字节 hash：bundle `6BE44DA3...`、client.test `6D956E50...`、integration.test `30882441...`、session-integration `24A64398...`、session-startup `AF26EDDB...`（t56 新增）；bundle 424,287 bytes，client.test 101,131 bytes。
- 运行版本由 actual 用例输出核实：DSH `0.2.2-rc.5`、Electron `44.7.0`、Node `v24.21.0`。

## 7. 证据分级与未验边界

- **已核实**：bundle 源码结构、头像资产与回退、工位/进度/状态/模型显示分支；client 49/49；Node 全套；actual Electron 旧+新；hash/体积；t58 fixture 对齐。
- **未取得**：真实浏览器右栏渲染/DOM/明暗与窄屏视觉、`/autodev` 实际投递、owner 实际点击、真实模型成员、GitHub 远端 PR、安装态 reload、活跃 profile job、真实浏览器 console/读屏。上述均不得用源码、单测、server-render 烟测或设计稿替代；设计稿只是参考，不是运行截图。
- **未执行**：未安装/卸载 profile、未启动替代服务、未触 App 目录/真实凭据/真实模型/GitHub 远端；未修改生产代码、实现测试、设计稿或历史报告。
- 本文件为 t59 唯一新增产物；若后续需修正头像统计数字或补充历史尝试折叠，交原实现者处理，不在本轮验收文档内改生产代码。
