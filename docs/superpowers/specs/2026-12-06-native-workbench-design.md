# 自主开发团队原生简洁工作台设计

日期：2026-12-06。用户已确认采用 A「简洁工作台」，授权实施；无需再询问样式细节。本设计仅调整已安装插件的界面，不开发 Android App、不放宽后端业务或权限规则。

## 依据与问题

用户提供的真实页面截图显示：浅色宿主上标题近乎不可读、卡片意外深色、白色输入框混用、四字段挤在同一行、内部技术术语暴露。截图证明旧客户端确实渲染，但不证明新设计或模型派工成功。

源码位于 src/client/bundle.js。CSS 使用了宿主不存在的 --dsw-alias-text-primary、--dsw-alias-text-secondary、--dsw-alias-bg-elevated、--dsw-alias-border-default、--dsw-alias-accent，并以深色字面值兜底；--dsw-alias-bg-base 却真实存在，所以产生混合主题。

以当前安装版 dsh-client-ui-theme 的 README 和 src/styles/design-platform.css 为事实依据，不从包名猜测别名，不增加独立主题状态或加载外部字体/CDN。

## 已批准的视觉与信息结构

- 沿用 DSH 主题、字号、字体、圆角和焦点规则。整体内容限宽约 960 CSS px，保留舒适内边距；窄屏自然缩小，不横向滚动。
- 顶栏左侧是清晰的「自主开发团队」及当前项目名称；右侧保留连接状态和刷新。连接未知、离线、宿主执行能力未知必须准确区分，不能将接口已连接改写成团队可运行。
- 首次进入显示简短欢迎说明、三个阶段提示「创建项目 / 配置模型与权限 / 启动团队」。阶段依据真实项目、设置和授权状态计算，不伪造完成或进度。
- 创建表单纵向排列「项目名称」「项目文件夹」「项目目标」，目标文本区足够宽且可输入多行。只有一个主要提交按钮，提交中防重，错误在相应字段附近可读。
- 项目 ID 自动生成，默认放在折叠的「高级选项」中；展开后仍可编辑，保留校验和错误发现性。
- 说明采用用户语言：项目文件夹说明「填写当前工作区的完整文件夹路径」；路径不匹配时解释如何处理。owner、realpath、contractVersion、revision、attempt 等实现术语移入诊断或详情，不在主要欢迎与表单文案中堆叠。
- 诊断信息默认折叠，保留真实宿主状态、协议版本、更新时间、自动刷新/减少动效设置及可查错误码。错误不能被隐藏到用户无法恢复的位置。
- 创建成功后展示下一步动作，进入实际设置与授权流程；不得自动勾选/授予 GitHub 写权限或直接启动。
- 已有项目的工位、总表、队长计划、证据、设置和控制区域统一相同主题、文字层次、间距与按钮。暂停/停止危险操作保持区分和原有行为。

## 主题令牌

使用当前真实别名建立组件内语义变量：

| 组件语义 | 宿主别名 |
| --- | --- |
| 画布/输入底色 | --dsw-alias-bg-base |
| 卡片 | --dsw-alias-card-fill / --dsw-alias-bg-layer-1 |
| 一级文字 | --dsw-alias-label-primary |
| 说明文字 | --dsw-alias-label-secondary |
| 边框 | --dsw-alias-border-l2 / --dsw-alias-border-l3 |
| 强调/焦点 | --dsw-alias-state-business-primary |
| 主要按钮底色/悬停 | --dsw-alias-button-primary-fill / --dsw-alias-button-primary-hover |
| 主要按钮文字 | --dsw-alias-label-primary-inverted |
| 状态图标/标记 | --dsw-alias-state-success-primary / --dsw-alias-state-warn-primary / --dsw-alias-state-error-primary |
| 危险边框/确认 | --dsw-alias-state-error-primary（仅边框、图标或明确确认，不用于普通文字） |

状态通过图标或标记加文字表达，普通文字使用可读的 label 语义，不只靠彩色或低对比色表达。所有 CSS 选择器限制在 .autodev-root 内，避免当前未限定 summary/input/textarea/focus 规则影响宿主其他插件。

> t32 独立测量后的必要修正（2026-12-06）：原 `button-info-fill` + `label-on-color` 在 light 4.23、dark 2.33，低于本设计要求的普通文字 4.5。现改为 `button-primary-fill/hover` + `label-primary-inverted`；按安装版 `design-platform.css` 观察值计算：light normal 18.90、hover 9.59；dark normal 11.57、hover 10.39；焦点环 light 4.06、dark 6.91（非文本 ≥3）。危险操作普通文字改用 `label-primary`，危险色只用于边框、图标或明确确认；危险边框 light 4.31、dark 4.89 属非文本对比。尚未取得 after 浏览器截图，不据此宣称视觉通过。

## 不变约束

保留 create 的 expectedRevision=0、requestId、后端 workspaceRoot 比对、真实用户授权、模型设置 schema、状态/权限门禁、离线/过期禁写、409 只读刷新不重放、副作用结果未知不重试及所有已有控制功能。不得硬编码个人目录、模型账号或秘密值。模型和权限配置仍由用户明确提交。

不增加目录选择器或新的后端接口；若当前没有已核实的目录选择能力，保留清晰路径输入，不造不可用按钮。

## 验证与更新

界面工程师只修改 src/client/ 与 test/client.test.js，保持既有行为断言；针对高级选项、创建流程、状态诚实、诊断折叠、错误恢复及主题令牌增加必要测试。测试不能证明真实渲染效果。

独立审查者按截图问题复核当前字节、真实宿主明暗变量及必要控制行为，记录未取得的浏览器证据。无浏览器控制时，不另起预览服务器、不编造截图、不写 mock renderer。用户当前已安装页面是预览与验收入口。

由队长通过官方 plugin_manager 处理必要重新载入，以返回 application/nextStep 为准，保留持久数据与项目状态，不手改 profile 或擅自重启宿主。先核当前运行是否有活跃项目；若会中断实际工作，先报告影响，不以 UI 更新之名直接停止成员。
