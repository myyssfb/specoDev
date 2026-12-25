# t31 原生主题与简洁工作台重设计独立审查（t32）

审查日期：2026-12-06，Asia/Shanghai；审查者：reviewer-ds（未参与 t31 实现）；任务 t32，attempt `729479ea-a85c-4389-9a99-430b9169f925`。只写本文件；未改 src、实现测试、verification/review 旧裁决；未另起预览服务器、未模拟 ReactDOM 制图、未读浏览器 profile/token。

## 1. 裁决

**verdict = pass（源码/行为层通过），附 2 项残余风险。** t31 的 CSS 已全部改用当前安装版 `dsh-client-ui-theme` 的真实别名，无无效别名/hex/深色兜底，选择器全部限定在 `.autodev-root`；限宽、纵向表单、目标区、高级 ID、默认折叠诊断、真实状态引导、错误定位与既有控制语义均符合已批准 A 方案。**真实浏览器 after（明暗/窄屏/owner 点击）尚未取得**，不因本审查宣称页面已经变好；需用户刷新当前页面提供 after 反馈。

残余风险：① 主按钮白字/`button-info-fill` 的实际对比度 light 4.23、dark 2.33（宿主官方角色，非插件自造）；② 危险文字 light 4.31（dark 4.89）。正文/说明文字明暗均 ≥4.5。建议 after 截图重点确认主按钮与危险操作可读性；若不可读，应在宿主主题/按钮角色层处理，不用插件自造颜色绕过。

## 2. 审查依据与证据分级

- 已批准设计：[spec](superpowers/specs/2026-12-06-native-workbench-design.md) 与 [plan](superpowers/plans/2026-12-06-native-workbench.md)（commit `d10ebde`），用户 before 截图事实记录在 spec：浅色宿主标题近不可读、卡片意外深色、白色输入框混用、四字段同行、内部术语暴露。
- t31 实际字节：`git status` 显示仅 `src/client/bundle.js` 与 `test/client.test.js` 修改（+676/−186、+159）；bundle SHA256 `45BAA9EF9511AF7FA31D5897BBAD3FED6520630E53EB24586123908C689D287A`，test SHA256 `6505B424E5E9878EBF1F2B12AEC2D78F9BB8D9C29703B468EECAC53CAECF3E26`（与 t31 自报一致）。
- 真实主题事实：安装版 `dsh-client-ui-theme` 的 `src/styles/design-platform.css`（`body` 亮色 / `body[data-ds-dark-theme]` 暗色两套）与 `base.css`（`--dsw-font-family`、`--ds-font-family-code`）；下列颜色/对比均由这些实际变量计算，不是猜测。
- 分级：源码/测试/组合为**已核实**；队长 `remove_bundle applied → install_bundle stage=enable/application=applied` 为**队长报告**（Host 重载不等于浏览器已显示新 client）；浏览器 after、owner 点击为**未验证**。

## 3. 主题与可访问性审计

### 3.1 别名真实性与明暗

t31 CSS 使用的 12 个 `--dsw-alias-*` 均在 design-platform.css 的亮/暗两套声明中存在：

| 语义 | 别名 | light | dark |
| --- | --- | --- | --- |
| 画布 | `--dsw-alias-bg-base` | `neutral-bluish-00` #ffffff | `neutral-bluish-950` #151517 |
| 卡片 | `--dsw-alias-card-fill` | `neutral-50` #fafafa | `neutral-850` #212123 |
| 一级文字 | `--dsw-alias-label-primary` | `bluish-1000` #0f1115 | `bluish-50` #f9fafb |
| 说明文字 | `--dsw-alias-label-secondary` | `bluish-700` #61666b | `bluish-300` #cfd3d6 |
| 边框 | `--dsw-alias-border-l2/l3` | 黑 10%/12% | 白 12%/16% |
| 强调/焦点 | `--dsw-alias-state-business-primary` | `deepseek-500` #4176e6 | `deepseek-400` #7aaaff |
| 主按钮底/悬停 | `--dsw-alias-button-info-fill/hover` | `deepseek-500` / `deepseek-400` | `deepseek-400` / `deepseek-500` |
| 主按钮文字 | `--dsw-alias-label-on-color` | `bluish-00` #ffffff | #ffffff |
| 状态 | `--dsw-alias-state-success/warn/error-primary` | green-500/amber-500/red-600 | green-500/amber-500/red-400 |
| 字体 | `--dsw-font-family` | base.css 定义（回退宿主栈） | 同 |

- **无无效别名**：`--dsw-alias-text-primary/text-secondary/bg-elevated/border-default/accent` 在 bundle 中 0 命中（独立 grep + client test 1100 断言）。
- **无硬编码兜底**：bundle 全文件无 `#rrggbb`、无 `rgb()/rgba()`、无 `var(--dsw-alias-*, fallback)` 形式（测试 1100 断言；独立 grep 0 命中）。
- **全局选择器无泄漏**：所有 CSS 规则选择器均以 `.autodev-root` 开头；无裸 `summary/input/textarea/select/button/:focus-visible` 规则（测试 1100 对每条规则断言，独立抽查一致）。
- **primary 文字角色正确**：`color: var(--dsw-alias-label-on-color)` + `background: var(--dsw-alias-button-info-fill)`，hover 用 `button-info-hover`；不是把正文色/状态色误用到彩色底上。
- **badge 文案**：状态色仅用于 `border-color`，badge 无 `color` 覆盖（测试 1140-1144），文案保持 `label-primary` 可读；`warning-text` 用 `--autodev-text`。

### 3.2 实际对比度（WCAG 公式，基于上述真实值）

| 组合 | 对比度 | 结论 |
| --- | --- | --- |
| light 正文 / 画布 | **18.90** | AA/AAA 通过 |
| light 说明 / 画布 | **5.80** | AA 通过 |
| light 正文 / 卡片 | **18.10** | 通过 |
| light 说明 / 卡片 | **5.56** | AA 通过 |
| dark 正文 / 画布 | **17.45** | 通过 |
| dark 说明 / 画布 | **12.11** | 通过 |
| dark 正文 / 卡片 | **15.38** | 通过 |
| dark 说明 / 卡片 | **10.67** | 通过 |
| light 主按钮白字 / deepseek-500 | **4.23** | 接近 4.5（普通字号 AA 略低；宿主官方角色） |
| dark 主按钮白字 / deepseek-400 | **2.33** | 低；宿主官方角色（`button-info-fill` + `label-on-color`），非插件硬编码 |
| light 危险文字 red-600 / 卡片 | **4.31** | 接近 4.5 |
| dark 危险文字 red-400 / 卡片 | **4.89** | AA 通过 |
| light 边框 / 画布 | 1.25 | 非文字边框，不适用 AA 文字门槛 |
| dark 边框 / 画布 | 1.56 | 同上 |

结论：正文/说明在明暗两套均通过；主按钮与危险文字存在边界值，其中 dark 主按钮 2.33 明显偏低。该组合是宿主 palette 的官方主按钮角色，t31 按 spec 使用，未自造颜色；审查不把它当作“插件主题错误”，但要求在 after 截图中确认可读性，若用户认为不可读，应由宿主主题/按钮角色或改用次要按钮处理，不在插件内硬编码深色。

## 4. 布局、首次使用与错误可发现性

- **限宽/纵向表单**：`.autodev-content` `max-width:960px`；`.autodev-create-fields` 单列 `minmax(0,1fr)`，窄屏 720px 下 `.autodev-form-grid` 单列，避免四字段同行与横向滚动（测试 1133/1137-1139）。
- **目标区**：`textarea` `rows:6`、`min-height:150px`、`resize:vertical`（测试 1134）。
- **高级 ID**：ID 自动生成（`createUuid` 符合 80 字符标识规则）；默认折叠在 `<details class="autodev-advanced">`，`open` 由 `advancedOpen` 控制且无 `open:true` 硬编码；ID 校验失败时 `shouldRevealAdvanced` 命中 `path==='id'` → `setAdvancedOpen(true)` → `focusField('id')` 用 `idRef.current.focus()`（bundle 932-934、2146-2150、2205-2222；测试 1226-1241）。
- **错误可见与定位**：字段错误 `role="alert"`、`aria-invalid`、`aria-describedby` 就近显示；`WORKSPACE_MISMATCH` 映射到 `workspace` 字段并聚焦；创建失败保留用户输入、不伪造成功（bundle 2123-2165）。
- **诊断折叠**：Header 主区仅产品/项目、连接、运行/能力、刷新；宿主版本、协议、revision、更新时间、自动刷新、减少动效、能力明细进入默认关闭的 `autodev-diagnostics`（测试 1159-1196；无 `open:true` 断言 1241）。
- **状态引导只依真实事实**：`describeProjectSetup` 由 `project.state/authorization/settings/host.state` 计算 `canStart`；`buildOnboardingSteps` 的 create/configure/start 状态来自真实 project、model、dispatch 与运行状态，host 离线时显示“有启动记录；宿主当前…实时状态未确认”，不伪造完成（bundle 1087-1169；测试 1198-1224）。
- **既有功能可达**：原 27 条 client 行为断言全部保留（工位/总表/计划/证据/设置/暂停恢复/停止/改派/Critic/PR/导出/离线/409），新增 5 条仅针对主题/Header/onboarding/高级字段/文案；危险操作仍区分（danger 按钮、停止二次确认）。
- **键盘/窄屏/主题继承/减少动效**：tab 键盘导航与 `focus-visible` 保留；`@media (max-width:720px)` 存在；`prefers-reduced-motion` + “减少动效”开关保留；字体使用真实 `var(--dsw-font-family)`（base.css 定义）并 `font-size:inherit`，不加载外部字体/CDN。

## 5. 行为与控制语义（未退化）

| 证据 | 结果 |
| --- | --- |
| `node --test test/client.test.js` | **32/32 pass，0 fail，exit 0**（162.7ms，`%TEMP%/autodev-t32-client.log`） |
| Node24 全套（受影响回归） | **187 tests / 163 pass / 0 fail / 24 skip / exit 0**（98082.9ms，`%TEMP%/autodev-t32-node.log`） |
| 隔离 Context client→真实 control 组合（t29 脚本复跑） | create `expectedRevision=0`/`projectId=payload.id` 成功；authorize/settings/start 成功；不同 workspace=`WORKSPACE_MISMATCH` 且不落库；无 dispatch start=`AUTHORIZATION_REQUIRED`；`offlineEnabled=[]`；`userOnlyInTools=[]` |
| diff 行为审计 | `git diff` 中 action 构造/`expectedRevision`/`sourceRef`/`buildAction`/门禁无改动；变更集中在 CSS、Header/ProjectPicker/onboarding/文案与错误映射 |

create revision0、授权 sourceRef=`user_command`+requestId、默认 capability（dispatch/workspace_write/verification，GitHub 写默认不选）、settings schema 校验、start 状态门禁、离线/过期/409 不重放均保持；未修改生产实现或实现测试来迎合通过。

## 6. 安装态与真实浏览器边界

- 队长报告：重新载入前实际插件账本只读查询 projects/attempts 为空；`remove_bundle` applied → `install_bundle` stage=enable/application=applied；无真实工作中断、未手改 profile、未另起服务。该事实为**队长报告**，本轮未重复 manager 操作。
- **Host 重载 ≠ 浏览器已显示新 client**：当前无连接浏览器/DOM/截图能力，未验证 63153 页面是否加载新 bundle、明暗主题实际观感、375px 窄屏、owner 点击与 console 无 slot crash。
- 用户将刷新当前页面提供 after 反馈；在取得 after 截图/实际点击前，本审查只证明源码与行为层符合批准设计，不宣称页面已经变好或端到端验收完成。

## 7. 残余风险与建议

1. dark 主按钮对比 2.33、light 主按钮 4.23、light 危险文字 4.31：属宿主官方角色边界；after 截图重点确认主按钮/危险操作可读性；若不可读，在宿主主题或按钮角色层处理，不在插件内硬编码。
2. 真实浏览器 after（亮/暗、375px、键盘焦点、slot 不崩溃）与 owner 流程仍未验；需用户刷新后补证。
3. `--dsw-font-family` 已确认由 base.css 定义；若宿主版本升级移除该 token，字体声明会回退为继承（不破坏渲染），建议后续在 after 验证中顺带确认字体继承。
4. 本轮未重跑实际 Electron 集成（t31 只改 client，未触及 Host/actual 路径）；Node 全量与组合脚本已覆盖受影响面，Electron actual 证据沿用 t29（43/43）。

---

# t34 复核：t33 按钮对比度修正（追加段；t32 测量与裁决保留为历史）

复核日期：2026-12-06，Asia/Shanghai；审查者：reviewer-ds（未参与 t33 实现）；任务 t34，attempt `75e2d7f0-a1b5-4d64-acc1-247b6e7cce6a`。只追加本段，未改 src、实现测试或 t32 原文；未另起服务/renderer、未搜 auth、无假截图。

## T34-1 裁决

**pass。** t33 改用 `--dsw-alias-button-primary-fill/hover` + `--dsw-alias-label-primary-inverted` 后，primary 按钮 light/dark 的 normal 与 hover 四组对比度均 **≥4.5:1**；危险操作普通文字在实际 surface 上 ≥4.5，危险色仅用于边框/下划线（非文本 ≥3）；t32 量出的 light 4.23 / dark 2.33 风险关闭。真实浏览器 after 仍未取得，不据此宣称视觉通过。

## T34-2 独立读取的真实 palette（非采信任务示例）

来源：安装版 `dsh-client-ui-theme/src/styles/design-platform.css`（`body` 亮色 / `body[data-ds-dark-theme]` 暗色）。

| 角色 | 亮色 | 暗色 |
| --- | --- | --- |
| primary fill = `button-primary-fill` → `brand-primary` | `bluish-1000` rgb(15,17,21) | `bluish-50` rgb(249,250,251) |
| primary hover = `button-primary-hover` | `bluish-750` rgb(67,69,74) | `bluish-100` rgb(235,238,242) |
| primary ink = `label-primary-inverted` | `bluish-00` rgb(255,255,255) | `bluish-800` rgb(53,54,56) |

即亮色为深底白字、暗色为浅底深字，与队长描述一致，但数值由本轮独立读取并计算。

## T34-3 独立计算（WCAG 相对亮度）

| 组合 | 比值 | 结论 |
| --- | --- | --- |
| light primary normal（#ffffff / #0f1115） | **18.90** | ≥4.5 通过 |
| light primary hover（#ffffff / #43454a） | **9.59** | ≥4.5 通过 |
| dark primary normal（#353638 / #f9fafb） | **11.57** | ≥4.5 通过 |
| dark primary hover（#353638 / #ebedf2） | **10.39** | ≥4.5 通过 |
| danger 普通文字 label（light #0f1115 / 卡片 #fafafa） | **18.10** | ≥4.5 通过 |
| danger 普通文字 label（dark #f9fafb / 卡片 #212123） | **15.38** | ≥4.5 通过 |
| danger 色仅边框/下划线（light red-600 / 卡片） | 4.31 | 非文本 ≥3 通过 |
| danger 色仅边框/下划线（dark red-400 / 卡片） | 4.89 | 非文本 ≥3 通过 |
| focus ring（light deepseek-500 / 卡片） | 4.06 | 非文本 ≥3 通过 |
| focus ring（dark deepseek-400 / 卡片） | 6.91 | 非文本 ≥3 通过 |

旧配对 `button-info-fill` + `label-on-color`（light 4.23 / dark 2.33）已从产品 CSS 移除；测试断言其不得回归（client.test 1129）。

## T34-4 源码与行为回归

- 插件 CSS 无自造 hex/rgb/rgba、无 `var(--dsw-alias-*, fallback)` 深色兜底；所有选择器以 `.autodev-root` 开头（独立 grep + 测试 1152/1164）。
- 状态不只靠颜色：badge 保留文字、状态色仅边框；错误文字用 `label-primary` + danger 边框/下划线；danger 按钮文字用 label、danger 仅边框，`armedStop` 二次确认“确认停止（保留记录）”保留（bundle 2706-2738）。
- t31 的 960 限宽、纵向表单、textarea 150/rows6、高级 ID 折叠与错误展开聚焦、诊断折叠、错误恢复、权限/离线/409 流程保留；原 32 条行为测试未删减，新增 1 条安装版 palette 对比度回归，共 **33/33 pass，exit 0**（189.3ms，`%TEMP%/autodev-t34-client.log`）。
- Node24 全套：**188 tests / 164 pass / 0 fail / 24 skip / exit 0**（101.3s，`%TEMP%/autodev-t34-node.log`）。
- 隔离 Context client→真实 control 组合复跑：create `expectedRevision=0` 成功、authorize/settings/start 成功、不同 workspace=`WORKSPACE_MISMATCH` 且不落库、无 dispatch=`AUTHORIZATION_REQUIRED`、`offlineEnabled=[]`、`userOnlyInTools=[]`。
- 当前字节 hash：bundle `E011036466DFE5DA47DD3F3443E5EA25CE75B8A52229DD39F66132D5F3912EA0`、test `4133225C6392329E89198CC1DD084E2A8E6CC5F049B5672C3FB356555D4095BC`（与 t33 自报一致）。

## T34-5 证据分级与未验

- 计算/测试/组合为**已核实**；Host 重载仍为队长报告，**不等于浏览器已显示新 client**。
- **未验证**：真实浏览器 after（亮/暗、375px 窄屏、键盘焦点、console 无 slot crash）、owner 点击、真实模型成员、GitHub PR/远端、活跃 profile job 采集。
- 宿主 palette 升级可能改变上述 token 值，届时需按同一方法复测；本轮未改宿主全局 theme，也未扩大为 DSH 全局整改。
- 建议用户在队长安全重载后刷新当前页面提供 after 截图，再对实际渲染做最终确认。
