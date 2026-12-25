# 阶段 C 实施计划：规格版本、影响分析与规范追踪（S01–04、S07–09）

范围覆盖产品规格 S01–04、S07–09 及场景 E2（多角色工程与规范冲突返修闭环）。

## C1. 业务规格版本与变更影响分析
1. `requirements` 增加 `spec_version`（默认 1）与只追加表 `requirement_revisions`；`reviews` 增加 `spec_version`。
2. 新增 `requirement.update`（`USER_OR_CAPTAIN`，`specodev_plan`）：记录修改原因、来源、新旧值，计算新增/修改/移除条目、`affectedTaskIds` 与 `invalidatedReviewIds`。
3. 验收门禁（`finalizeReview`、`assertRequirementAccepted`）与归档重查（`workspace-memory`）拒绝旧规格版本上的通过结论（`SPEC_VERSION_STALE`）。

## C2. 发现（Finding）级返修闭环
1. `findings` 扩展可选追溯字段 `category`（`defect|spec_ambiguity|env_blocked|suggestion|rule_violation`）、`ruleRef`、`criterionId`、`taskId`、`file`。
2. `repair` 任务支持 `addressesFindingIds`；`review.draft` 支持 `resolvedFindingIds` 与 `normativeRefs`。
3. 针对带有 `category: 'rule_violation'` 或 `ruleRef` 的阻断发现（以及显式关联的返修任务），复审必须关联对应返修并逐条关闭发现，否则抛出 `FINDING_UNRESOLVED`。

## C3. 规范版本摘要、缺失规范拦截与命令定义摘要绑定
1. `skills-catalog` 计算每个挂载 `SKILL.md` 的 `contentDigest`；`workspace-memory` 计算项目宪法 `contentDigest`。
2. 派发成员时若显式挂载的 Skill 在本地与工作区均缺失，拒绝静默忽略，返回 `SKILL_MISSING`。
3. 所有宿主验证回执绑定 `commandDigest`（由 `id/executable/args/cwd/required` 稳定哈希计算）；验收时核对回执的 `commandDigest` 与任务当前声明一致。
