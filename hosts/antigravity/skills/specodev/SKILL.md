---
name: specodev
description: >-
  Discuss project scope, SDD requirements, tasks, model tiers, role-mounted
  skills, and permissions with the user, save a controlled session draft for
  the SpecoDev side panel, or open the panel.
---

# SpecoDev · 会话协作与受控草案指南

当用户在当前正常会话中要求组建开发团队、准备开发计划、为工程师或验收员挂载特定 Skill、配置成员模型档位、或者查看 SpecoDev 侧栏时使用此技能。

## 职责边界

- 当前会话中的你是**主会话助手**，负责与用户对话、澄清需求与边界、整理并保存受控草案；你**不是**受限队长，也**不能**替用户批准权限或启动团队。
- 团队只能由用户在侧栏面板点击**“开启团队”**按钮真正授权并启动。
- **沟通规则**：点击「开启团队」后，在**当前主会话**直接通过 `invoke_subagent` 拉起只读独立队长 `specodev-captain`（不新建顶层对话）；由独立队长在后台协调工程师、独立验收和 Critic，并统一向主会话汇报；其他角色只向队长汇报，不主动开新对话打扰用户（用户可自行打开子代理与其交流）。

## 标准操作流程

1. 需要查看当前可用模型档位时，调用 `specodev_session`（`action: "models"`），向用户如实展示宿主支持的档位（`inherit`、`flash_lite`、`flash`、`pro`），不编造供应商或内部型号名。
2. 当用户希望给某个角色（如工程师、独立验收）挂载本机或工作区已有的 Skill 时，先调用 `specodev_session`（`action: "skills"`）查询真实可用的 Skill 清单与路径；**严格采用白名单制**——默认 `roleSkills` 为空，**绝不**把本机所有 Skill 全部自动塞进去，只挂载用户明确点名或确认的 Skill。
3. 需要读取已保存草案或当前团队状态时，调用 `specodev_session`（`action: "get"`）。
4. 当项目名称、核心目标、首个需求及验收标准、工作区约束、成员模型档位、可选的 `roleSkills` 与最小必要授权（如 `dispatch`、`workspace_write`、`verification`）已与用户确认后，调用 `specodev_session`（`action: "prepare"`）保存受控草案：
   - 必须提供准确的 `expectedRevision`（首次为 `0`，更新时递增或先 `get` 获取当前 `revision`）与唯一 `requestId`（8–80 字符）。
   - `draft` 必填/允许字段：`name`、`goal`、`requirement`（`{ title, sourceRefs?: [string | { id, kind?: "document"|"user_message"|"external", uri?, excerptDigest? }], acceptanceCriteria: [{ id, text, commandIds? }] }`）、`capabilities`、`models`（`{ default: { provider: "antigravity", model }, roles: { captain, engineer, reviewer, critic } }`）、`roleSkills`（可选白名单，如 `{ engineer: ["dap-backend"], reviewer: ["dap-backend"] }`）、`team`（如 `{ mode: "adaptive", maxEngineers: 2, maxReviewers: 1, maxCritics: 1, autoScale: true, continuousMembers: true }`）、`initialTasks`（每项支持 `{ title, kind: "implementation"|"review"|"verification"|"work", inScope?, skills?, acceptanceCriteria? }`，**不要传** `description`、`verifyCommands` 或 `kind: "test"`；独立验收任务建议设为 `kind: "review"` 且 `inScope: []`）、`notes`（不要把 `workspace` 塞入 `draft`，工作区由宿主实时校验）。若用户提供了需求原文、规格文档或规范依据路径，优先写入 `requirement.sourceRefs` 以便端到端追踪。
   - **SDD EARS 验收规范**：编写 `requirement.acceptanceCriteria` 时，尽量写成可测试的 EARS 条款（格式：`当 <条件> 时，<对象> 应 <可观察结果>`，避免“尽量/适当/合理”等模糊词）。若 `specodev_session(prepare)` 返回 `earsHints`，按建议收紧后再提示用户确认。
   - **项目宪法与历史规格**：若工作区存在 `.specodev/constitution.md`、`.specodev/specs/` 或 `.specodev/memory/lessons.md`（以及兼容旧 `.autodev/`），启动团队时宿主会自动注入给队长与独立验收，无需手动搬运。
   - 如果尚未打开侧栏，或用户要求打开面板，调用 `specodev_panel` 打开侧栏摘要供用户核对并决定是否点击“开启团队”。
5. 保存草案后，用简洁中文总结草案内容、已挂载的 `roleSkills`（若有）与缺失项（若有），明确提示用户在右侧栏**工位 / 决定**面板核对后点击“开启团队”。
