# 会话化团队安装、迁移与回退（schema v3）

更新：2026-12-07（Asia/Shanghai）
适用版本：`dsh-autonomous-dev-team@0.1.0`，DSH `>=0.2.2-rc.1 <0.3`（当前验证基线 `0.2.2-rc.5`）。

本文只描述**已实现并审查**的会话化安装与数据边界，不把 Host active、单元测试或组合测试当作真实浏览器/模型/GitHub 验收。

## 1. 安装边界

- 只使用 DSH 官方 `plugin_manager` 安装/更新当前包；不手工修改 profile 的 patch、slot 或 `config`，不另起 Web/GUI 服务器。
- 插件包根目录包含 `package.json`、`cordis.patch.yml`、`src/`、`locale/`、`icon.svg`，无第三方运行时依赖；`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`。
- 安装后是否必须重载以官方 manager 的实际返回为准；若 manager 返回 `application=applied`，仍需用户自行确认当前浏览器已加载新 Client。
- 插件数据目录在业务仓库之外：默认 `~/.dsh/autonomous-dev-team/<workspace-hash>`；可用绝对 `dataDir` 覆盖。`ledger.sqlite`、证据 artifact、锁文件不得放进业务仓库，也不得提交。

## 2. 首次使用主流程

1. 在 DSH 当前会话中与模型确认项目名称、目标、首个需求/验收、模型路由、团队容量和拟申请能力。
2. 模型通过 `autodev_session` 的 `prepare`，把确认内容写成**当前 root Session** 的受控草案；`prepare` 只写草案，不创建项目、不授权、不启动、不派工。工作区由 `workingDirectory.ensure` 从该 Session 取得，不接受模型另填全局 workspace。
3. 用户执行 `/autodev`（无参数）打开当前会话右栏；右栏只读展示草案摘要、当前 Session 目录、版本/摘要、拟申请能力和待补项，不重复填全局表单。
4. 用户点击“开启团队”。请求携带 `expectedDraftRevision`、`draftDigest`、`requestId` 和明确 capabilities；服务端要求同版且包含 `dispatch`，并在最终事务前再次核对草案版本、摘要和会话目录。
5. 项目阶段创建项目、授权、模型设置和初始任务；之后启动 captain。任何阶段失败都按真实阶段返回，不把“请求已提交”写成成功。
6. 团队按需建立成员：默认 `adaptive`，容量上限可配置（默认 4 工程师 / 1 reviewer / 1 critic）；不预先创建固定四人，也不要求用户逐个登记。持续成员在同一需求内续接原上下文，首次独立验收使用独立 reviewer 上下文。
7. 停止/暂停先关闭 admission，再发送真实 stop；忙成员保持 `pending`，只有收到该成员当前 attempt/run 的可信 quiescence 回执，才结算 `retired`、撤销旧 attempt 写租约并释放资源。旧 attempt 的迟到回执不能退休新 attempt。
8. DSH 重启后账本进入 `resume_required`/`recovery_pending`；必须由真实用户执行恢复/继续。旧会话、旧代次和模型消息不能自动恢复或越过停止。

## 3. schema v3 与迁移

- 当前 `SCHEMA_VERSION=3`。v3 新增 `session_drafts`、`session_draft_heads`、`start_operations`、`workspace_leases`；项目增加 `session_id/workspace_source`，成员增加退休和持续成员字段；`session_drafts` 使用 `(session_id, request_id)` 幂等键。
- v1→v2 和 v2→v3 都是**打开账本时自动迁移**：先 `VACUUM INTO` 生成备份，再事务升级；失败回滚并保留备份。v1 备份名形如 `<ledger>.schema-v1-<epoch>.bak`，v2→v3 备份名形如 `<ledger>.v2-backup-<epoch>.sqlite`。备份与账本同目录，属于本机数据，不入仓。
- 迁移**不删除旧账本、不自动绑定旧数据到某个 Session、不自动授权、不自动派工**。旧项目若没有 `session_id` 只保留为只读/历史入口；不能因为存在旧项目就推断当前会话已开启团队。
- 新会话的草案、启动操作、项目和目录租约均持久化；同一 Session 只能绑定一个团队，同一目录的第二 Session 会得到目录占用错误，而不是静默并行写。

## 4. 回退限制

- 插件没有自动降级迁移。需要回退到 schema v2 时，必须先停止 DSH 中正在使用该账本的团队/服务，保存当前 `ledger.sqlite`，再用迁移前备份替换；回退会丢失 v3 的草案、启动操作、会话绑定、目录租约和退休/持续成员状态。
- 不要只改 `PRAGMA user_version` 或删除 v3 表；这会破坏事务历史和恢复证据。
- 回退/恢复前先备份业务仓库与账本；不要用旧备份覆盖仍有活跃成员/未结算 stop 的运行实例。恢复后仍需真实用户重新确认授权与继续，不从备份恢复授权票据或自动派工。

## 5. 包与命令检查

```powershell
node scripts/check-package.mjs
```

只校验 manifest、入口、客户端 inject、locale/icon 与 patch 声明一致；**不证明**已安装、已加载到浏览器或真实模型可用。

Host 注册的模型入口（以实际注册结果为准）：

- 工具：`autodev_snapshot`、`autodev_plan`、`autodev_task`、`autodev_dispatch`、`autodev_guidance`、`autodev_verify`、`autodev_review`、`autodev_session`、`autodev_team`。
- 命令：`autodev`（无参数，仅打开当前会话右栏；不创建/不授权/不启动）。
- HTTP（Connection 认证，owner-only，不另起服务器）：`GET /api/autodev/snapshot`、`POST /api/autodev/action`、`GET /api/autodev/session`、`POST /api/autodev/session/start`。

## 6. 仍未验证

真实浏览器面板/DOM、`/autodev` 的实际 slash 投递、owner 点击、真实模型成员执行、活跃 profile job 采集、真实 GitHub PR/远端 head 对账仍未取得；Host active、check-package、Node/Electron 集成测试都不能替代这些证据。
