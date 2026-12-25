# SpecoDev A1 逐条证据校验 Implementation Plan

> **For agentic workers:** Use superpowers:subagent-driven-development or superpowers:executing-plans for task-by-task execution. Steps use checkbox (`- [ ]`) syntax for tracking.

**目标**　落实 [S07–S08](../../product/specodev-v1.md)。防止较弱的评审输入或单个成功命令替代规格要求的全部检查。

**设计**　Node.js 共享验收模块按条目 ID 读取账本的需求和目标任务。复用原有信任、角色和快照检查，不改数据库格式。未指定命令的条目仍需可信回执。新增规则见[决策说明](../../product/architecture.md)。

- [x] 在 `test/acceptance.test.js` 参数化需求与任务命令。用 `cmd-1` 成功、`cmd-2` 缺失重现弱化，覆盖评审传空列表、跨层同 ID、多命令、完整证据、历史裁决与无命令场景。
- [x] 运行 `node --test test/acceptance.test.js`，确认旧实现误放，记录实际失败断言。
- [x] 在 `src/core/acceptance.js` 合并约束，三处统一检查，报告缺失命令。针对失败条目仅保留事实，允许记录退回。
- [x] 运行同组测试和共享核心回归。构建 `node scripts/build-antigravity.mjs --stage $stage`，检查生成副本一致性，运行 `node scripts/check-package.mjs` 和 `agy plugin validate --strict $stage`。
- [x] 独立复核改动，记录证据和剩余限制。本批不改变任务依赖选择、宿主停止协议或线上项目数据。详见[验证记录](../../product/validation.md)。
