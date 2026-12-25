import { computeVerifyCommandDigest, LedgerError } from './contracts.js'

export const ENGINEERING_TASK_KINDS = Object.freeze(['work', 'implementation', 'repair', 'integration'])
export const OBLIGATION_TARGET_KINDS = Object.freeze(['work', 'implementation', 'repair', 'integration', 'verification'])

export function isEngineeringKind(kind) {
  return ENGINEERING_TASK_KINDS.includes(kind)
}

export function isObligationTargetKind(kind) {
  return OBLIGATION_TARGET_KINDS.includes(kind)
}

/**
 * Pure transitive supersede leaf resolver shared by ledger, scheduler, acceptance, and host-adapter.
 * Expands cancelled tasks with non-empty supersededBy into their effective non-cancelled leaves
 * within the same requirement, preserving lineage and detecting cycles/empty chains.
 */
export function resolveEffectiveTaskLeaves(tasksById, rootTaskIds, {
  requirementId = null,
  allowedKinds = OBLIGATION_TARGET_KINDS,
} = {}) {
  const allowedSet = new Set(allowedKinds)
  const leaves = []
  const seenLeafIds = new Set()
  const lineageByLeafId = new Map()
  const errors = []

  const expand = (taskId, path = []) => {
    if (path.includes(taskId)) {
      errors.push({ code: 'SUPERSEDE_CYCLE', taskId, path: [...path, taskId] })
      return
    }
    const task = tasksById.get(taskId)
    if (!task) return
    if (requirementId !== null && task.requirementId !== requirementId) return
    if (!allowedSet.has(task.kind)) return

    if (task.state === 'cancelled') {
      const nextIds = Array.isArray(task.supersededBy) ? task.supersededBy : []
      if (nextIds.length === 0) return
      const nextPath = [...path, taskId]
      let yielded = 0
      for (const repId of nextIds) {
        const before = leaves.length
        const rep = tasksById.get(repId)
        if (!rep || !allowedSet.has(rep.kind)) continue
        expand(repId, nextPath)
        if (leaves.length > before || seenLeafIds.has(repId)) yielded += 1
      }
      if (yielded === 0) {
        errors.push({ code: 'SUPERSEDE_EMPTY', taskId, path: nextPath })
      }
      return
    }

    if (!seenLeafIds.has(task.id)) {
      seenLeafIds.add(task.id)
      leaves.push(task)
      lineageByLeafId.set(task.id, [...path])
    } else if (path.length > 0) {
      const prev = lineageByLeafId.get(task.id) ?? []
      lineageByLeafId.set(task.id, [...new Set([...prev, ...path])])
    }
  }

  for (const id of rootTaskIds) {
    expand(id, [])
  }

  return { leaves, lineageByLeafId, errors }
}

/**
 * Determine which replacement task kinds may legally absorb obligations of `task`.
 * C02: review and critic tasks can NEVER absorb engineering or verification obligations;
 * verification obligations must remain on verification leaves.
 */
export function eligibleReplacementKindsFor(taskKind) {
  if (taskKind === 'verification') return ['verification']
  if (isEngineeringKind(taskKind)) return ENGINEERING_TASK_KINDS
  return [taskKind]
}

/**
 * Validate that a cancelled/superseded task's required criteria and required verifyCommands
 * are completely covered by eligible non-cancelled effective leaf replacements.
 */
export function assertSupersedeObligationsCovered({
  sourceTask,
  replacementIds,
  tasksById,
  errorCode = 'INVALID_INPUT',
  contextLabel = 'replacement tasks',
}) {
  const allowedKinds = eligibleReplacementKindsFor(sourceTask.kind)
  const allowedSet = new Set(allowedKinds)

  // Reject any replacement whose kind cannot hold obligations when the source carries engineering/verification duties
  if (isObligationTargetKind(sourceTask.kind)) {
    const forbidden = replacementIds
      .map((id) => tasksById.get(id))
      .filter((t) => t && !allowedSet.has(t.kind))
    if (forbidden.length > 0 && forbidden.some((t) => t.kind === 'review' || t.kind === 'critic')) {
      throw new LedgerError(
        errorCode,
        `${sourceTask.kind} task '${sourceTask.id}' cannot be superseded by ${forbidden.map((t) => `${t.id}(${t.kind})`).join(', ')}`,
      )
    }
  }

  const { leaves, errors } = resolveEffectiveTaskLeaves(tasksById, replacementIds, {
    requirementId: sourceTask.requirementId,
    allowedKinds,
  })
  if (errors.some((e) => e.code === 'SUPERSEDE_CYCLE')) {
    throw new LedgerError(errorCode, 'task superseding would form a cycle')
  }
  if (leaves.length === 0) {
    throw new LedgerError(
      errorCode,
      `a ${sourceTask.kind} task must be superseded by at least one eligible ${allowedKinds.join('/')} task`,
    )
  }

  const missingCriteria = []
  for (const reqCrit of (sourceTask.acceptanceCriteria ?? []).filter((c) => c.required !== false)) {
    const reqCmds = reqCrit.commandIds ?? []
    const covered = leaves.some((rep) => (rep.acceptanceCriteria ?? []).some((rc) =>
      rc.id === reqCrit.id && rc.required !== false && reqCmds.every((id) => (rc.commandIds ?? []).includes(id))))
    if (!covered) missingCriteria.push(reqCrit.id)
  }
  if (missingCriteria.length > 0) {
    throw new LedgerError(
      errorCode,
      `${contextLabel} must preserve required criteria and commandIds from '${sourceTask.id}': ${missingCriteria.join(', ')}`,
    )
  }

  const missingCommands = []
  for (const reqCmd of (sourceTask.verifyCommands ?? []).filter((c) => c.required !== false)) {
    const expectedDigest = computeVerifyCommandDigest(reqCmd)
    const covered = leaves.some((rep) => (rep.verifyCommands ?? []).some((rc) =>
      rc.id === reqCmd.id && rc.required !== false && computeVerifyCommandDigest(rc) === expectedDigest))
    if (!covered) missingCommands.push(reqCmd.id)
  }
  if (missingCommands.length > 0) {
    throw new LedgerError(
      errorCode,
      `${contextLabel} must retain identical required verifyCommands from '${sourceTask.id}': ${missingCommands.join(', ')}`,
    )
  }

  return { leaves }
}

/**
 * C01: Return all default-required verifyCommands for any engineering or verification target task.
 * Only commands explicitly marked `required: false` are excluded from target-level mandatory coverage.
 */
export function requiredCommandsForTarget(task) {
  if (!task || !isObligationTargetKind(task.kind)) return []
  return (task.verifyCommands ?? []).filter((cmd) => cmd.required !== false)
}

/**
 * Collect effective skills across a target task and any cancelled ancestors it superseded (I07).
 */
export function collectEffectiveTaskSkills(tasksById, targetTask, lineageIds = []) {
  const skills = new Set()
  for (const id of lineageIds) {
    const ancestor = tasksById.get(id)
    for (const s of ancestor?.skills ?? []) skills.add(s)
  }
  for (const s of targetTask?.skills ?? []) skills.add(s)
  return [...skills]
}

/**
 * F05 (S04-03 / S05-04): Find all cancelled ancestor tasks in the same requirement
 * whose transitive `supersededBy` chain reaches `targetTaskId`.
 */
export function collectSupersedeAncestorIds(tasksById, targetTaskId, { requirementId = null } = {}) {
  if (!tasksById || !targetTaskId) return []
  const reverseParents = new Map()
  for (const task of tasksById.values()) {
    if (!task || task.state !== 'cancelled') continue
    if (requirementId !== null && task.requirementId !== requirementId) continue
    for (const repId of (Array.isArray(task.supersededBy) ? task.supersededBy : [])) {
      if (!reverseParents.has(repId)) reverseParents.set(repId, [])
      reverseParents.get(repId).push(task.id)
    }
  }
  const ancestors = []
  const visited = new Set([targetTaskId])
  const queue = [targetTaskId]
  while (queue.length > 0) {
    const cur = queue.shift()
    for (const parentId of reverseParents.get(cur) ?? []) {
      if (visited.has(parentId)) continue
      visited.add(parentId)
      ancestors.push(parentId)
      queue.push(parentId)
    }
  }
  return ancestors
}

/**
 * F05: Collect all mandatory skills for `targetTask`, including any mandatory skills
 * inherited from cancelled superseded ancestor tasks (for ALL execution roles: engineer, reviewer, critic).
 */
export function collectEffectiveTaskAndAncestorSkills(tasksById, targetTask) {
  if (!targetTask) return []
  const ancestorIds = collectSupersedeAncestorIds(tasksById, targetTask.id, {
    requirementId: targetTask.requirementId ?? null,
  })
  return collectEffectiveTaskSkills(tasksById, targetTask, ancestorIds)
}
