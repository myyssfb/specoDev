# 安装验证与可安装就绪记录（t26）

日期：2026-12-06（Asia/Shanghai）
安装目标：当前 DSH desktop profile。t26 记录时尚未安装；后续已由队长统一用 `plugin_manager` 安装，当前安装态见 §9。

## 1. 当前运行时与来源

| 项 | 值 |
| --- | --- |
| DSH | `0.2.2-rc.5`（读取当前安装 CLI manifest） |
| Electron / Node | Electron `44.7.0` / Node `24.21.0` |
| profile | `desktop`（目录由 `$DSH_PROFILE_DIR` 提供） |
| 当前 GUI | 运行中 DSH 的本地地址（不以固定旧端口作为交付依据） |
| 插件包 | `dsh-autonomous-dev-team@0.1.0` |
| 工作区 | 本插件仓库 `autonomous-dev-team-plugin`（由运行环境给定） |
| 基线 commit | `c38d860`（隐私清理后）；本轮元数据/脚本/文档修改见本文件所在提交 |

当前 profile 的 `package.json` 在本轮 t26 记录时尚未包含 `dsh-autonomous-dev-team`；t26 未改写 profile 文件、未运行 pnpm、未调用安装。后续安装结果见 §9。

## 2. 本轮补齐的包元数据

- `package.json`
  - 保留 `main`/`exports["."]`、`exports["./client"]`、`cordis.patch.yml`。
  - 新增 `exports["./locale/*.json"]`、`exports["./icon"]`。
  - `files` 增加 `locale/*.json`、`icon.svg`；`src` 继续覆盖 Host 与 Client 运行时。
  - `dsh.client` 增加 `immediately: true`，保留 `platform: "web"` 与既有 inject 列表。
  - 无运行时依赖、无 install/preinstall/postinstall/prepare 脚本。
- `locale/en.json`：`meta.title = "Autonomous development team"`，描述任务计划、独立验收、证据与 GitHub PR。
- `locale/zh.json`：`meta.title = "自主开发团队"`，同能力的中文描述。
- `icon.svg`：36×36 原创 SVG，三成员节点/连线与协调节点；仅本地 geometry，无 script/style/foreignObject/image/事件属性，520 bytes。
- 未声明 `meta.detail`，因此详情页回退包 README；未新增未实现的详情文档。

## 3. 实际打包文件清单（不是仅 manifest 声明）

执行（普通 console Node，Node 24）：

```powershell
npm pack --dry-run --json
```

结果：`dsh-autonomous-dev-team-0.1.0.tgz`，22 个文件，packed 132104 bytes / unpacked 592083 bytes，shasum `f0a0688f9a59c09ffd7285d71ecb15e53242addf`。

包含：

```
src/core/*.js, src/github/*.js, src/host/*.js, src/client/bundle.js, src/index.js,
locale/en.json, locale/zh.json, icon.svg, cordis.patch.yml, README.md,
scripts/check-package.mjs, package.json
```

未包含 `test/`、`docs/`、数据库、日志或凭据。实际列表确认 icon、en、zh、patch、README、client 均在包内。

## 4. 包一致性检查

```powershell
node scripts/check-package.mjs
```

结果：`ok: true`，exit 0。检查项包括：

- package name/type/private/engines；无依赖、无 install 生命周期脚本；
- `main`、`exports["."]`、`exports["./client"]`、`exports["./locale/*.json"]`、`exports["./icon"]`、`dsh.bundle.patch` 均存在；
- client bundle 的 `MODULE_ID` 与 package name 一致；
- `cordis.patch.yml` 的 id `autonomous-dev-team` 与 row name `dsh-autonomous-dev-team` 一致；
- en/zh locale 均为严格 UTF-8、合法 JSON、title/description 非空；
- icon 为合法 SVG、520 bytes、无禁止元素；
- `files` 声明覆盖 `src`、`scripts`、`cordis.patch.yml`、`locale/*.json`、`icon.svg`、`README.md`。

该脚本明确声明：manifest/locale/icon 存在不等于真实宿主加载或显示成功。

## 5. 正常 apply（无测试 ports）核验

在隔离的实际 Electron/DSH rc.5 Context 中创建真实 `SystemPrompt` 与 `ToolsService`，直接导入 `src/index.js` 并调用 `apply(ctx, {dataDir, workspace})`；未传 adapters/ports：

- `applied: true`；package `dsh-autonomous-dev-team@0.1.0`；`inject: ["tools"]`。
- 实际注册工具：`autodev_snapshot`、`autodev_plan`、`autodev_task`、`autodev_dispatch`、`autodev_guidance`、`autodev_verify`、`autodev_review`。
- 隔离 Context 没有 Connection，因此 `diagnostics: ["ctx.connection is missing"]`、`routes: null`；没有 `subagents` 服务，因此 memberLifecycle/quiescence 为 unsupported。这是精简 Context 的预期结果，**不代表**完整 desktop profile 的能力。
- 调用 `plugin.disposeGracefully()` 与 `ctx.fiber.dispose()` 后正常结束，未留进程。

未在活跃 profile 内 apply；真实 profile 的 Connection/subagents/agents/shell/credentials 能力仍需安装后验证。

## 6. Host/路由回归

```powershell
node --test test/host.test.js test/routes.test.js
```

结果：16 tests / 16 pass / 0 fail / 0 skip / exit 0；日志 `%TEMP%\autodev-t26-host-routes.log`。未因新增 metadata 修改 test/integration.test.js、docs/verification.md 或 docs/review.md。

## 7. 可安装就绪信号与安装命令（由队长执行）

- 包名：`dsh-autonomous-dev-team`
- 绝对目录：本插件仓库的绝对路径（由安装方从当前 workspace 解析）
- 建议操作：`plugin_manager` → `install_bundle`，`target` 为该绝对目录；安装后检查 bundle row、locale 标题/描述、icon 与 Host/Client 激活结果。
- 安装后如提示 restart-required，按 DSH 结果处理；不要用替代服务器或手工改写 profile。
- 未执行 `plugin_manager`，避免与队长操作重叠。

## 8. t26 当时未验证边界（历史；当前状态见 §9）

- 真实 desktop profile 安装/启用、bundle 详情页标题/描述/icon 实际渲染、当前运行中 GUI 的面板与 owner 操作：t26 时**未验证**。
- 真实模型成员派工/执行、真实 GitHub 私库/PR/远端 push、活跃 profile 内 job 结算采集：**未验证**。
- 当前客户端主流程仍存在已确认的交互缺口（t27/t28 范围）；安装后只应显示“开发中/未完成”，不得宣称产品可用。
- 安装不等同于端到端验收；本轮只交付可安装的 workspace 包与上述证据。

## 9. t30 当前安装态更新

### 9.1 安装与 Host 状态

- 官方 `plugin_manager` 已安装当前包；队长报告 `install_bundle` 最终 `stage=enable/application=applied`。
- t29 独立核实 Host row：`include:autonomous-dev-team`、`enabled:true`、`fiberPhase:"active"`、`patchId:"autonomous-dev-team"`。
- t29 独立核实当前 GUI 端口在监听；端口只证明服务存在，不证明浏览器已加载新 Client 或面板可见。
- **application=applied / Host active 不等于端到端可用**；浏览器渲染、owner 点击、真实模型成员、GitHub PR、活跃 profile job 采集仍未验证。

### 9.2 t29 独立复验的当前字节结果

| 入口 | 结果 | 日志（环境变量/占位符） |
| --- | --- | --- |
| Node24 全套 `--test 'test/*.test.js'` | **182 tests / 158 pass / 0 fail / 24 skip / exit 0** | `%TEMP%/autodev-t29-node.log` |
| 实际 Electron+DSH 0.2.2-rc.5 `--test test/integration.test.js` | **43 tests / 43 pass / 0 fail / 0 skip / exit 0** | `%TEMP%/autodev-current-live-validation.log` |

24 个 Node skip 为 actual-DSH 专属，不是本轮新增 skip；Electron 下真实 ASAR 用例全部运行。t29 的结论是“本地安装/流程验证通过”，不是产品端到端验收；详见 [live-validation](live-validation.md)。

### 9.3 首次使用流程定位

t28 新增的 create / settings / authorize / start 主流程在隔离 Context 中与真实 control 组合通过（create `expectedRevision=0`、`projectId=payload.id`，authorize `sourceRef={user_command,requestId}`，settings 六字段落库，start 绑定 captain）；不同 workspace 的 create 返回 `WORKSPACE_MISMATCH` 且无副作用，未授权 dispatch 的 start 返回 `AUTHORIZATION_REQUIRED`。这不是真实 owner 点击或真实模型成员执行。

### 9.4 当前仍须补证

1. 已连接 owner 浏览器打开运行中 GUI，确认主区/侧栏入口、console 无 slot crash，并验证亮/暗主题与窄屏。
2. 真实 owner 走 create → settings → authorize → start；若出现 `WORKSPACE_MISMATCH`，核对插件 config `workspace` 与 workingDirectory 实际值（该自动发现是 high 风险，见 live-validation）。
3. 真实模型成员派工、GitHub PR/远端 head、活跃 profile job 采集须另行授权验证。
4. 在这些补证完成前，不得宣称端到端产品验收完成。

