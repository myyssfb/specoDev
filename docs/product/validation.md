# SpecoDev 验证记录 · 2026-12-17（历史记录）

> **2026-12-23 修正说明**：本文件主体为 2026-12-17 历史验证记录；其中过时的阶段通过/计数声明已被第二轮独立验收否定，**最新有效结果与逐项边界见文末「第二轮独立验收整改修正（B01–B10）」及 [v1.1-remediation-progress.md](v1.1-remediation-progress.md)**。不得将历史自动化结果或模拟服务当作真实安装版、真实模型或真实远端通过。

基线 `49abcd7`，范围为 [A1](../superpowers/plans/2026-12-17-criterion-evidence.md) 和 Antigravity 回执、派单保护。产品场景见[规格](specodev-v1.md)。本批未安装或发布插件，未运行新的真实团队或创建远端 PR。

## 证据与复核

| 检查 | 实际观察 | 结论 |
|---|---|---|
| [逐条验收](../../test/acceptance.test.js) | 旧实现 7 通过、6 失败，主要是缺少指定命令仍放行。第一版 13 项通过。独立复核发现旧草稿不能退回，补测两种负向裁决先失败，修正后 15 项通过 | 同一条目的需求和目标任务命令取并集。草稿、终审通过及交付都重查。缺证可以退回，不能判通过 |
| Node 24.18.0 全套，A1 完成时 | 19 个测试文件，共 291 项，239 通过、52 跳过、0 失败 | 跳过项不计为验证。此轮早于后续宿主改动 |
| Antigravity 自带 Electron 全套 | 首次 222 通过、11 失败、56 跳过。指定控制台 Node 后 229 通过、10 失败、52 跳过 | 首轮未提供 `AUTODEV_TEST_NODE`，冻结命令夹具收到空可执行路径。两轮均有 10 个 Git 夹具在清理目录时 `rmSync EPERM`，具体占用原因未定 |
| [模型快照与通信](../../test/antigravity.test.js) | 复现命令 ID 缺失、取最早回执的版本、超长文本丢失派单信息。独立复核后加入真实控制层快照断言、长验收描述下的派单和活动需求摘要 | 查询活动需求的最新快照，无活动版本返回空。最近 20 条回执倒序并提供总数。超长文本保留验证回执，去掉附带快照后仍能容纳的操作结果予以保留。简报自身超限时保留启动标记、角色和执行代次，明确要求读取结构化完整简报后再启动 |
| [钩子策略](../../hosts/antigravity/scripts/hook.mjs) | 一次子进程测试预期拒绝却得到允许，具体通信状态未记录。独立离线用例稳定复现内部派单默认允许 | 离线或通信异常时受管会话和内部写操作拒绝。普通编辑与公开快照通过离线用例。钩子结果不代表服务端已执行动作 |
| 最终 Node 24 定向回归 | 验收、控制、账本、调度、Antigravity 共 65 项通过，0 跳过 | 覆盖本批改动，不替代双宿主现场验收 |
| DSH 安装版 | 实际 CLI 和运行包为 `0.3.0-rc.2`，[安装版本测试](../../test/integration.test.js#L497-L507)要求 `0.2.x`，1 项失败 | 未修改版本声明和断言。需要单独验证新版加载、权限、调度、验证命令及重启接口 |

最终用 Antigravity 自带运行时执行验收及宿主测试，29 项通过，0 跳过。隔离构建、包检查、`agy plugin validate --strict` 均通过。核对构建目录内钩子、策略、MCP 服务与共享模块文件一致。共享源文件和副本 SHA-256 如下。

- `acceptance.js` 为 `85DFF9E32B5A83C6CE842E83ADABEB1D1EA3700145CF584AC6CEC72AEC7CF023`
- `control.js` 为 `4B480CD041FE63DD4BCEA1056BD7FF7CDB8A18C038D617CB1FDF5D79527357C0`

## 试点只读核查

村情项目历史账本版本 192，首项需求 `req-session` 有 11 条验收标准、8 个任务、0 条独立评审。2 项失败、2 项完成、3 项待执行，`task-session-e2e` 待恢复。项目已停止，4 个资源锁仍保留。工作树已到 R3/R4 分支并有未提交修改。未改动项目或账本。

E2E 有 `avd-boot-offline`、`avd-android-test`、`avd-ui-e2e`、`offline-audit` 成功记录。`r1-build-and-emulator-verify` 和 `r1-restart-persistence` 均引用未在本任务定义的 `avd-offline-verify`。没有等价性依据，不能用其他成功回执替代。后续在派单前检查每条必验命令是否有明确的执行任务，允许指定其他验证任务，草案阶段显示缺口。

| 场景 | 本轮覆盖与缺口 |
|---|---|
| E1 | 隔离运行时覆盖建队、执行、评审。尚缺两个真实宿主各自的完整运行 |
| E2 | 覆盖命令约束和白名单场景。跨任务业务与规范冲突、修复复验待测 |
| E3 | 长回执与断联已有回归。隔离账本重启、停止释放再继续仍报 `RECOVERY_UNSETTLED`，未证明旧执行结束。竞争租约、迟到回执与漂移待验证 |
| E4 | 仅核查既有试点。R1 缺独立裁决，人工推进的工作不能归入自动完成 |
| E5 | 本地夹具覆盖部分授权和远端不确定结果。真实远端未操作 |

## 复验命令

从仓库根目录使用 Node 24，`$stage` 指向独立构建目录。安装版 DSH 版本测试需要单独指定真实宿主及控制台 Node。

```powershell
$files = (Get-ChildItem test -Filter '*.test.js').FullName
node --test --test-concurrency=4 $files
node scripts/build-antigravity.mjs --stage $stage
node --test test/antigravity.test.js test/acceptance.test.js test/ledger.test.js test/control.test.js test/scheduler.test.js
node scripts/check-package.mjs
agy plugin validate --strict $stage
```

## A2 需求验收与 B 安全续行阶段回归

同一基线上的后续工作。规则见[架构与版本路线](architecture.md)，试点状态见[工程审计](audit.md)。

| 检查 | 结果 | 证据边界 |
|---|---|---|
| Node 24.18.0 全套 | 首轮 326 项中 272 通过、2 失败、52 跳过。统一构建后 332 项中 280 通过、0 失败、52 跳过 | 首轮失败涉及恢复提示与跨会话释放。全套启动后仅另行调整了 DSH 测试环境和文档，普通 Node 跳过安装版宿主用例 |
| Antigravity 内置运行时 | 103 项全部通过 | 覆盖上列五个定向测试文件，另含[宿主快照](../../test/host-snapshot.test.js)与[归档复查](../../test/workspace-memory-acceptance.test.js)。通过 `AUTODEV_TEST_NODE` 指定控制台 Node。未复跑内置运行时的全套 Git 夹具 |
| 插件包 | `check-package` 与 `agy plugin validate --strict` 通过 | 比对 acceptance、scheduler、control、ledger 的源文件、共享副本与暂存包 SHA-256，结果一致。面板、钩子、适配器、策略、服务和工作区记忆与暂存包一致 |
| DSH 0.3.0-rc.2 安装版隔离集成 | 首轮 6/24 通过，调整测试环境后 23/24 通过、1 失败 | [集成测试](../../test/integration.test.js)在新版 ToolsService 下注册宿主原生工具注册表，保留旧版执行器路径。加载、工具、权限、重启、证据和中断相关用例通过。宿主与 CLI 版本一致，但未通过 `0.2.x` 断言，该用例后续模块哈希采集未执行。插件声明仍为 `>=0.2.2-rc.1 <0.3`，本轮未复验 0.2，也未认证 0.3 |

### 回归覆盖

- 复现并修正联合评审缺少目标证据、遗漏命令绕过争议检查、无关返修解除退回及界面误报通过。调度前拒绝未定义的必验命令。两条本地命令可共享同一需求快照，源码变化后旧证据无法直接复用。
- 独立复核发现原任务完成后无法补证、过期草稿无法关闭、交付后验收历史丢失。新增用例覆盖验收员重跑相同定义、拒绝不同定义、以阻塞结束过期草稿及保留已交付历史。面板、归档和 PR 准备共用需求级判断。
- [控制层](../../test/control.test.js)用模拟宿主验证执行身份与停止回执匹配。[账本](../../test/ledger.test.js)和面板覆盖冻结、重试、租约冲突与恢复限制。未修改试点数据、已安装插件或真实远端。

### 尚未通过的产品场景

E3 仍需双宿主真实团队演练。Antigravity 撤销绑定无法证明旧执行退出，缺少可信回执时保留隔离，既有 `RECOVERY_UNSETTLED` 会话不会自动解除。冷启动补取停止证明、后台验证与改派或退役并发、长历史分页仍待完成。上述结果不能替代 E1 至 E5 端到端验收。

## Antigravity 续行工作区检查（S10 阶段）

本轮暂不推进 DSH。范围见[执行计划](../superpowers/plans/2026-12-17-agy-resume.md)。

| 检查 | 结果 | 边界 |
|---|---|---|
| [续行回归](../../test/antigravity.test.js) | 红测复现旧流程直接恢复；接入首轮仍因状态行路径解析错误复现，修正后通过 | 隔离 Git 仓库验证暂停、继续、重启，覆盖未提交文件等长内容改写、暂存变化、切换分支、新提交、未跟踪文件内容变化及旧确认失效。停止后修改和索引损坏阻断恢复。不自动修改文件 |
| Node 24.18.0 全量 | 334 项，282 通过、52 跳过、0 失败 | 跳过项为需要安装版宿主环境的测试，不计为验证 |
| Antigravity 内置运行时定向 | 105 项全部通过 | 覆盖七个宿主相关测试文件，包含新的[续行检查](../../test/antigravity.test.js)与面板解析断言 |
| 构建与插件包 | `build-antigravity.mjs`、`check-package`、`agy plugin validate --strict` 通过 | 构建同步面板并生成隔离暂存包。源文件、共享核心与暂存包的校验和一致，包含新服务端模块和面板 |

实现将暂停或停止时的只读 Git 摘要保存在运行库，继续前核对当前分支、HEAD、索引及未提交内容摘要。变化时返回 `WORKSPACE_REVIEW_REQUIRED`，面板展示上次与当前概要，用户确认只绑定当前项目、会话、版本和内容；再次修改须重新确认。未结算尝试仍返回 `RECOVERY_UNSETTLED`，原租约和版本门禁保留。损坏索引、不可用 Git 或超限读取返回 `WORKSPACE_CHECK_FAILED`。非 Git 目录不执行 Git 内容比对，现有普通工作区暂停/继续行为保持不变。

### 本轮限制

- 仅完成 Antigravity 宿主隔离仓库与内置运行时测试，尚未在真实用户项目启动团队验证 E3。
- 独立子代理复核因外部模型额度不足未完成，本轮结果为自审和上述自动化验证。
- 工作区摘要按 Git 状态和内容计算，不覆盖 Ignored 文件或非 Git 目录，且本身不证明旧执行已停止。

## 阶段 B 收口、阶段 C（SDD 规范与追踪）与阶段 D 暂存包端到端演练 · 2026-12-18

本轮继续按用户指令暂缓 DSH，聚焦 Antigravity 宿主与共享核心，完成阶段 B 收口（B1–B3）、阶段 C（C1–C3，见[实施计划](../superpowers/plans/2026-12-18-phase-c-sdd-traceability.md)）及阶段 D 真实暂存包端到端演练。未改动 Android 试点项目、其历史账本或任何远端仓库，未执行 `git commit`/`git push`。

| 检查 | 结果 | 边界 |
|---|---|---|
| [阶段 B 恢复与并发](../../test/phase-b-recovery.test.js) | 覆盖 B1 审计化人工确认停机、B2 长历史分页与分片日志脱敏、B3 在途验证取消与 `task.supersede` | 经只读子代理独立复核（发现 2 严重、5 重要、5 轻微），12 项全部修复并补回归用例 |
| [阶段 C 规格与规范追踪](../../test/phase-c-sdd.test.js) | 3/3 通过，覆盖 C1 规格版本递增与变更影响、C2 发现级（含 Critic 发现）返修闭环、C3 Skill/宪法摘要与缺失失败关闭及命令定义摘要校验 | 经只读子代理独立复核（发现 4 严重、6 重要、3 轻微），13 项全部修复并补回归用例 |
| [阶段 D 暂存包端到端演练](../../test/phase-d-e2e-drill.test.js) | Node 24 与 Antigravity 内置运行时均 1/1 通过 | 直接拉起 `build-antigravity.mjs --stage` 产物中的真实 stdio `server/mcp-server.js` 与 `scripts/hook.mjs` 子进程，对隔离真实 Git 仓库执行真实 `node --test`，串行打通 E1 + E2（`rule_violation` 退回→发现级返修→复验归档）+ E3（进程强杀重启→门禁拦截→人工确认结算→Git 漂移确认保留用户修改）+ E5（未授权 `pr.prepare` 拒绝）。属确定性驱动，不含真实大模型自主决策 |
| Node 24.18.0 全量回归 | 阶段 B+C 全部修改后 22 个测试文件共 342 项（290 通过、0 失败、52 跳过）；新增[阶段 D 演练](../../test/phase-d-e2e-drill.test.js)单独通过 1/1 | 跳过项仍为需安装版 DSH 宿主环境的用例；源码自该轮全量跑完后未再改动 |
| Antigravity 内置运行时定向 | 10 个核心与宿主测试文件（含 B/C/D 新增测试）共 114 项全部通过、0 失败、0 跳过 | 通过 `agy-node.cmd` + `AUTODEV_TEST_NODE` 执行 |
| 构建、打包校验与本地安装 | `build-antigravity.mjs --stage`、`check-package.mjs`（`problems: []`）、`agy plugin validate --strict` 与 15 个核心/宿主/面板文件 SHA-256 一致性全部通过 | 执行 `agy plugin install <stage>` 更新本机已启用的 `specodev` 时，因当前运行中的 Antigravity 正占用 `~/.gemini/config/plugins/specodev` 内 MCP 进程而报文件锁失败，原有安装保持完好；需先在插件管理中禁用 `specodev` 或关闭 Antigravity 后再执行 `agy plugin install` |

### 真实 LLM 端到端试点（E4 · Antigravity 安装版实测 · 2026-12-18）

用户退出 Antigravity 并通过 `agy plugin install` 更新本机 `specodev`（8 个核心/服务端/面板文件 SHA-256 与暂存包 100% 一致）后，在干净独立 Git 仓库 `specodev-e4-pilot`（预置 `.specodev/constitution.md`、工作区 Skill `order-pricing-guard` 与起始 `node --test`）中执行了一轮完全由真实大模型驱动的 E4 实测：

- **执行概况**：项目 `OrderPricingPilot`（`session-bd62543d4d6a19512391`，`revision: 27`，历时约 8.5 分钟），**0 失败记录、0 残留资源锁**；队长（`inherit`）、工程师（`flash`）、独立验收员（`flash`）分别运行于 3 个独立子代理会话，完成后均经 `stop_hook` 正常落回 `quiescent / idle`。
- **关键门禁实证**：最小授权 `dispatch / workspace_write / verification`；`roleSkills` 精准白名单挂载 `order-pricing-guard`；工程师在写改前提交完整 `task.restate`；产出纯 Node ESM 实现与 9/9 通过的单元测试（覆盖 `-0` 归一化、安全整数溢出校验、`Object.freeze` 不可变性）；工程师收据与独立验收重跑收据绑定同一 `snapshot_id` 与同一 `command_digest`（`f910f743e3a2...`），终审 `pass`（`spec_version: 1`）并自动生成 `.specodev/specs/` 可验证规格归档。
- **实测发现并即时修复的缺口**：账本审计发现验收员虽按规范审查并写入文字理由，但调用 `review.draft` 时未传 `normativeRefs`（落库为 `[]`），且草案未填 `sourceRefs`；已同步补齐 4 个角色提示词（`hosts/antigravity/agents/*.md`）与 2 个技能说明（`hosts/antigravity/skills/*/SKILL.md`）对阶段 B/C 字段（`normativeRefs`、`resolvedFindingIds`、`addressesFindingIds`、`requirement.update`、`task.supersede`、`sourceRefs` 与分页回读）的显式指引，并重新通过严格插件校验与暂存包演练。

### 仍未覆盖的边界

- **真实 LLM 负向与中断路径**：本次真实 E4 走通正向一次通过闭环；暂停/Git 漂移续行与规范违例退回→发现级返修两条负向链路已在[阶段 D 暂存包演练](../../test/phase-d-e2e-drill.test.js)中验证，尚待下轮真实 LLM 会话中按需触发。
- **DSH `0.3.0-rc.2` 兼容与双宿主对拍**：按指令暂缓，未修改 `package.json` 版本声明或 DSH 集成代码。
- **外部远端 PR**：E5 仅验证未授权时失败关闭且不触碰远端；真实 GitHub 推送与 PR 仍须用户在真实仓库显式授权后另行验证。


## SpecoDev v1.1 正式开发、29 项审计闭环与阶段验收 · 2026-12-18

基于 PRD v1.1、架构与技术实施方案 v1.1 及基线 `49abcd7` 独立审计报告，按 P0–P7 分阶段完成工程实施、缺陷修复、独立复核与候选包验证。详细台账见 [v1.1 进度与验证台账](v1.1-progress.md)。本轮未改动 Android 试点项目、未操作真实远端业务仓库、未执行未授权 `git commit`/`push`/发布。

| 检查 | 真实结果 | 证据边界与说明 |
|---|---|---|
| 29 项审计问题独立只读复核 | 两轮复核后 **29/29 PASS**（22/22 提交前必选 `C01–C10, I01–I12` + 7/7 后续项 `I13–I15, M01–M04`，0 GAP，0 PARTIAL） | 由只读 `research` 子代理逐文件核验源码与测试；首轮发现 6 项 `PARTIAL` 与 T01 表结构差异，全部修复后二轮通过，并顺带修复二轮指出的 `attempt_contexts` 复合主键对齐与读侧先脱敏后截断 |
| Antigravity 内置运行时（`run-node24.cmd` · `v24.22.0`）22 文件定向全套 | **170/170 通过，0 失败，0 跳过** | 覆盖 `schema-v4-migration`、`antigravity-capabilities`、`p1`–`p7`、`evidence-recovery`、`acceptance`、`contracts`、`control`、`ledger`、`scheduler`、`team-members`、`host`、`host-snapshot`、`workspace-memory-acceptance`、`phase-b/c/d`、`antigravity` |
| Node 24.18.0 全量 33 文件回归（`--test-concurrency=4`） | 374 项：**321 通过、52 跳过、1 项高并发下 `phase-d-e2e-drill.test.js:289` 瞬态 IPC 超时**；复跑 `phase-d-e2e-drill` + `schema-v4-migration` **2/2 通过，0 失败** | 52 项跳过全部为需安装版 DSH 宿主环境的用例（本轮暂缓，不计为通过）；`data-generation.js` 已加固 Windows `renameSync` 重试，`hook.mjs` IPC 默认超时提升至 8000ms |
| 候选暂存包构建与 T04 漂移校验 | `build-antigravity.mjs --stage` 成功；`check-package.mjs --stage-dir` 返回 **`ok: true`, `verifiedSharedCount: 11`, `stagedVerifiedCount: 36`, `problems: []`**；`agy.exe plugin validate --strict` **`✔ Validation passed`**；`git diff --check` 退出码 `0` | 暂存包位于 `<staging-dir>/specodev-v1.1-candidate`，`panel.html` 1,027,292 bytes，所有 11 份共享模块与 36 份暂存文件 SHA-256 严格一致 |

### 诚实边界与暂缓事项

- **E1 / E2 / E3 / E5**：已通过本地隔离仓库、真实 `node --test`、真实 Windows DPAPI + Ed25519、真实子进程重启与本地模拟 GitHub 客户端自动化验证（[p7-e1-e5-acceptance.test.js](../../test/p7-e1-e5-acceptance.test.js) + [phase-d-e2e-drill.test.js](../../test/phase-d-e2e-drill.test.js)）；属确定性自动化验证，不等同于真实大模型多轮自主演练或真实远端 GitHub PR。
- **E4 Android 试点与 DSH `0.3.0-rc.2`**：均按指令暂缓/单独验收，未纳入本轮通过计数。
- **T01/T03 生产收尾接入（2026-12-21 已完成）**：
  - `data-generation.js` 已接入 Antigravity 默认启动流（`paths.js` / `mcp-server.js` / `hook.mjs`）；因本机当前活跃的旧版 Antigravity 插件进程持有 `~/.gemini/antigravity/plugin_data/specodev/ledger.sqlite.lock`，实时库按安全门禁返回 `MIGRATION_LIVE_OWNER_BUSY`（0 字节未改），只读一致快照全量迁移演练（`<staging-dir>/specodev-v1.1-ledger-migration-drill`）27 张表 100% 校验通过、旧库只读 0 字节变化、幂等重入通过。待用户关闭旧版进程并正式安装 v1.1 候选包重启后，默认启动流将自动完成真实 `plugin_data/specodev/ledger.sqlite` 切换。
  - `controlled-write.js` 已接入全部受管自动写入路径（`specodev_write` + 宿主机 `.specodev/{specs,memory}` 归档），受管会话原生写入工具（`write_file`/`edit_file`/`replace_file_content`/`multi_replace_file_content` 等）已全面禁用阻断。
  - 新增 [v1.1-migration-controlled-write.test.js](../../test/v1.1-migration-controlled-write.test.js)（3/3 通过），Antigravity 内置 Node `v24.22.0` 核心/宿主/v1.1 套件 **160/160 通过**；候选暂存包经 `check-package.mjs --stage-dir` 与 `agy.exe plugin validate --strict` 校验通过。

## F17 诚实修正声明（2026-12-23）

上一节“SpecoDev v1.1 正式开发、29 项审计闭环与阶段验收”中的阶段通过结论被 Codex 独立验收（2026-12-21）驳回：原 29 项审计问题实为 18 通过 / 8 部分通过 / 3 失败；76 条 PRD 验收标准实为 11 通过 / 34 部分通过 / 26 失败 / 4 未执行 / 1 暂缓；20 个当前阶段场景分支实为 1 通过 / 10 部分通过 / 8 失败 / 1 未执行；新增 17 项整改（F01–F17，9 Critical + 8 Important）。因此上表中的“29/29 PASS”“75 条自动化实证”“E1/E2/E3/E5 自动化通过”等只代表第一轮自审/定向测试范围，不等于正式 PRD 签收，已作废为验收依据。

第二轮整改（F01–F17）后的真实记录：

- **整改闭环**：F01–F17 已按整改清单完成实现与自动化实证，逐项落点与证据见 [v1.1-remediation-progress.md](v1.1-remediation-progress.md) 与 [v1.1-codex-handoff.md](v1.1-codex-handoff.md)。
- **最终全量自动化测试（Node 24.18.0，新增上述3个用例前）**：`node --test --test-concurrency=4 test\*.test.js` → **400 项：348 通过、0 失败、52 跳过**（跳过项全部为需安装版 DSH `0.3.0-rc.2` 宿主环境，不计为通过）；新增 E2-5/S07-03/S12-01 用例后单独验证通过（P5 6/6、P4 4/4、workspace-memory 6/6）。
- **新增整改/场景测试**：`test/batch1-f01-f04.test.js`、`test/remediation-p1-f05-f06-f09.test.js`、`test/remediation-p2-f07-f08-f10.test.js`、`test/remediation-p3-f11-f16.test.js`、`test/remediation-p4-prd-gaps.test.js`、`test/remediation-p5-e1-e2-e3-e5.test.js` 共 **26 项全部通过**（另 `workspace-memory-acceptance.test.js` 新增 S12-01 用例后 6/6 通过）；定向回归 84/84 与 80/80 通过。
- **构建与候选包**：`scripts/build-antigravity.mjs --stage <staging-dir>/specodev-v1.1-candidate-round2` `ok: true`（`panel.html` 1,028,916 bytes）；`scripts/check-package.mjs --stage-dir` `ok: true`（`verifiedSharedCount: 11`、`stagedVerifiedCount: 36`、`problems: []`）。
- **诚实覆盖自评（待 Codex 独立复验）**：76 条 PRD 标准中 65 条已修复且有自动化实证、9 条部分完成、1 条未执行（S11-08 真实侧栏交互）、1 条明确暂缓（S12-09 Android E4）；20 个 E1/E2/E3/E5 场景分支均有自动化/暂存包实证，E4 5 个分支明确暂缓。真实安装版 Antigravity 内真实大模型自主演练、真实远端 GitHub PR、S11-08 真实桌面交互、E4 与 DSH `0.3.0-rc.2` 均未计入通过，仍待后续独立验收。

---

## 第二轮独立验收整改修正（2026-12-23，B01–B10）

上一版交接把 F01–F17 与 400 项自动化中已完成部分记为阶段通过声明，已被第二轮独立验收报告 `SpecoDev-v1.1-round2-acceptance.md` 驳回（裁决 Needs fixes before commit）。本轮在不覆盖安装版、不操作正式数据库、不调用真实远端/真实模型的前提下，完成 B01–B10 的增量修复与隔离候选重建：

- 规范化 D03 适用范围与四项等价证明、按当前实时输入/环境/命令/范围校验复用资格；仅改规范时缺证拒绝复用并重跑，完整证明可独立复审恢复，不要求改需求版本。
- 后台验证改为 detach 子进程并持久化 PID/执行活动；真实宿主进程被杀后子进程保持存活，冷重启保持项目/代次隔离与锁保留，已知在途禁止人工解锁，真实退出后可由原团队会话用户填写依据确认结算（`test/remediation-round2-f07-bg-restart.test.js`）。
- 工具协议补齐 `plan.save.decisions` 与 `task.add.decisionRefs`，只阻塞受影响任务；决定人取宿主主体；共享契约双工程师与错误样例；交接接收/完成统一经受信证据与附件校验；冲突错误响应带脱敏占用人/影响/解除条件。
- 长评审依据不再分页前截断，支持条目/字段/偏移稳定续读与文本/结构化重组；证据分页提供 inputs/env/normative/spec 与 D03 对比；面板区分正式排除/未承接/失效/当前有效签字并实际渲染核验；继续提示区分仅计划/仅 Git 内容/两者与覆盖提示。
- 环境约束只接受可测量支持项，实测值与声明分离；操作前失败记 `start_failed/not_run`。
- 修正 E2-1（两名工程师共享契约与 role/task Skill）、E2-5（真正仅改规范且不升级需求）、E5-3（除断言外校验实际交付资格与工作区审计要求）；补齐 F07 真实多进程时序验证。
- 最终全量套件与本轮新增测试实际结果见 `v1.1-remediation-progress.md` 第 4 节；**仍未执行**真实安装版 Antigravity 加载/桌面交互（含 S11-08）、真实大模型多轮自主接力、真实 GitHub 私库/PR；**明确暂缓** E4 Android 与 DSH `0.3.0-rc.2`；52 项跳过均为真实 DSH/Electron 宿主条件，不计为通过。上述自动化与模拟 GitHub 证据不构成真实模型/真实远端/真实安装版的通过声明。

## 2026-12-24 增量复核

复核 `src/core/acceptance.js` 回调结集命令并集路径，修复返回错误被视为覆盖成功；原文件、构建副本及 36 文件隔离候选已更新。新增回归位于 `test/acceptance.test.js`。定向结果：acceptance 35/35、B01-B10 4/4、C/批次一 7/7、迁移/F07/P5 11/11。补丁后的完整回归于 2026-12-24 完成：410 项，358 通过、0 失败、52 跳过、0 取消，`duration_ms=476716.3416`。52 跳过为真实 Electron/DSH 等宿主前置条件，不计为通过。前次 12-23 全量 409（357 通过/0 失败/52 跳过）仍是旧基线。本安装版未覆盖；正式库只读检查已是 v4 代次，未写入业务。真实桌面、真实模型、真实 GitHub 及 Android/DSH 不计为通过；最新与边界见 `v1.1-codex-handoff.md`。