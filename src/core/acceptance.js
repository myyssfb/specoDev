import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  CRITERION_STATUSES,
  CRITIC_POSITIONS,
  CRITIC_TRIGGERS,
  FINDING_SEVERITIES,
  LedgerError,
  REVIEW_VERDICTS,
  computeNormativeSetDigest,
  computeVerifyCommandDigest,
  isPlainObject,
  requireId,
} from './contracts.js'
import {
  ENGINEERING_TASK_KINDS,
  OBLIGATION_TARGET_KINDS,
  assertSupersedeObligationsCovered,
  eligibleReplacementKindsFor,
  requiredCommandsForTarget,
  resolveEffectiveTaskLeaves,
} from './obligations.js'

const SEVERITY_RANK = Object.freeze({ low: 1, medium: 2, high: 3, blocker: 4 })
const ENGINEERING_KINDS = ENGINEERING_TASK_KINDS

function requiredObject(value, label) {
  if (!isPlainObject(value)) throw new LedgerError('INVALID_INPUT', `${label} must be an object`)
  return value
}

function pathTouches(path, criticalPaths) {
  return criticalPaths.some(critical => {
    const normalized = critical.endsWith('/') ? critical.slice(0, -1) : critical
    return path === normalized || path.startsWith(`${normalized}/`)
  })
}

/**
 * Independent acceptance and on-demand Critic.
 *
 * Trust boundary: `evidenceStore` is the host-owned evidence store. It exposes
 * `isTrusted(evidenceId)` backed by the host's private receipt registration, and
 * `get(evidenceId)` returning the receipt metadata. A model-supplied JSON object
 * that merely says `status: "passed"` is not in that store and can never satisfy
 * acceptance. The ledger persists evidence metadata for projection, but trust is
 * never derived from the ledger row alone.
 */
export function createAcceptance({
  ledger,
  evidenceStore,
  resolveCurrentNormativeRefs = null,
  resolveCurrentInputsDigest = null,
  resolveCurrentEnvDigest = null,
} = {}) {
  if (!ledger || typeof ledger.recordReviewDraft !== 'function') {
    throw new LedgerError('INVALID_INPUT', 'createAcceptance requires a ledger')
  }
  if (!evidenceStore || typeof evidenceStore.isTrusted !== 'function' || typeof evidenceStore.get !== 'function') {
    throw new LedgerError('INVALID_INPUT', 'createAcceptance requires a host evidence store')
  }

  function revisionOf(projectId) {
    return ledger.getProject(projectId).revision
  }

  function actorMember(actor, projectId, expectedRole) {
    if (!isPlainObject(actor) || actor.kind !== 'member') {
      throw new LedgerError('UNAUTHENTICATED', 'acceptance actions require a host-verified member actor')
    }
    if (actor.projectId !== undefined && actor.projectId !== projectId) throw new LedgerError('FORBIDDEN', 'actor belongs to another project')
    const member = ledger.getMember(projectId, requireId(actor.memberId, 'memberId'))
    if (member === undefined) throw new LedgerError('UNAUTHENTICATED', 'actor is not a registered member')
    if (typeof actor.sessionId === 'string' && member.sessionId !== null && member.sessionId !== actor.sessionId) {
      throw new LedgerError('FORBIDDEN', 'actor session does not match the registered member')
    }
    if (expectedRole !== undefined && member.role !== expectedRole) {
      throw new LedgerError('FORBIDDEN', `this action requires the ${expectedRole} role`)
    }
    const attemptId = requireId(actor.attemptId, 'attemptId')
    return { member, attemptId }
  }

  function reviewTargets(projectId, reviewTask) {
    const reqTasks = ledger.listTasks(projectId).filter((t) => t.requirementId === reviewTask.requirementId)
    const tasksById = new Map(reqTasks.map((t) => [t.id, t]))
    const depIds = ledger.getTaskDependencies(projectId, reviewTask.id)
    const { leaves, errors } = resolveEffectiveTaskLeaves(tasksById, depIds, {
      requirementId: reviewTask.requirementId,
      allowedKinds: OBLIGATION_TARGET_KINDS,
    })
    if (errors.some((e) => e.code === 'SUPERSEDE_CYCLE')) {
      throw new LedgerError('ACCEPTANCE_BLOCKED', 'task superseding chain contains a cycle')
    }
    if (!leaves.length) throw new LedgerError('REVIEW_TARGET_MISSING', 'review needs a target in this requirement')
    return leaves
  }

  function reviewScope(projectId, task) {
    const targets = reviewTargets(projectId, task)
    const allowedTaskIds = [...targets.map(target => target.id), task.id]
    const required = targets.flatMap(target => target.acceptanceCriteria ?? []).filter(item => item.required !== false)
    const checks = criterionChecks(ledger.getRequirement(projectId, task.requirementId), targets)
    const repaired = new Set(targets.filter(t => t.kind === 'repair')
      .flatMap(t => ledger.getTaskDependencies(projectId, t.id)))
    return { targets, allowedTaskIds, required, checks: { ...checks, reviewTask: task, repaired } }
  }

  function engineeringParticipants(projectId, requirementId) {
    const tasks = ledger.listTasks(projectId)
      .filter(task => task.requirementId === requirementId && ENGINEERING_KINDS.includes(task.kind))
    const taskIds = new Set(tasks.map(task => task.id))
    const members = new Set()
    const sessions = new Set()
    for (const attempt of ledger.listAttempts(projectId)) {
      if (!taskIds.has(attempt.taskId)) continue
      members.add(attempt.memberId)
      if (typeof attempt.sessionId === 'string') sessions.add(attempt.sessionId)
    }
    for (const memberId of members) {
      const member = ledger.getMember(projectId, memberId)
      if (typeof member?.sessionId === 'string') sessions.add(member.sessionId)
    }
    return { members, sessions }
  }

  function assertIndependent(projectId, requirementId, actor, attempt) {
    const participants = engineeringParticipants(projectId, requirementId)
    if (participants.members.has(actor.memberId)) {
      throw new LedgerError('REVIEWER_NOT_INDEPENDENT', 'the reviewer implemented part of this requirement')
    }
    if (typeof actor.sessionId === 'string' && participants.sessions.has(actor.sessionId)) {
      throw new LedgerError('REVIEWER_NOT_INDEPENDENT', 'the reviewer session was used for implementation')
    }
    if (typeof attempt.sessionId === 'string' && participants.sessions.has(attempt.sessionId)) {
      throw new LedgerError('REVIEWER_NOT_INDEPENDENT', 'the reviewer session was used for implementation')
    }
  }

  function assertCriticIndependent(projectId, requirementId, actor, attempt, review) {
    if (actor.memberId === review.reviewerId) {
      throw new LedgerError('CRITIC_NOT_INDEPENDENT', 'the reviewer cannot be the critic of the same draft')
    }
    const participants = engineeringParticipants(projectId, requirementId)
    if (participants.members.has(actor.memberId)) {
      throw new LedgerError('CRITIC_NOT_INDEPENDENT', 'the critic implemented part of this requirement')
    }
    if (typeof actor.sessionId === 'string' && participants.sessions.has(actor.sessionId)) {
      throw new LedgerError('CRITIC_NOT_INDEPENDENT', 'the critic session was used for implementation')
    }
    if (typeof attempt.sessionId === 'string' && participants.sessions.has(attempt.sessionId)) {
      throw new LedgerError('CRITIC_NOT_INDEPENDENT', 'the critic session was used for implementation')
    }
  }

  function trustedEvidence(projectId, evidenceId, snapshotId, allowedTaskIds) {
    if (!evidenceStore.isTrusted(evidenceId)) {
      throw new LedgerError('EVIDENCE_UNTRUSTED', 'evidence was not produced by a host-verified receipt')
    }
    const evidence = evidenceStore.get(evidenceId)
    if (evidence === null || evidence === undefined) throw new LedgerError('EVIDENCE_NOT_FOUND', 'evidence does not exist')
    if (evidence.projectId !== projectId) throw new LedgerError('EVIDENCE_MISMATCH', 'evidence belongs to another project')
    if (!allowedTaskIds.includes(evidence.taskId)) {
      throw new LedgerError('EVIDENCE_MISMATCH', 'evidence does not belong to the reviewed or review task')
    }
    if (evidence.snapshotId !== snapshotId) {
      throw new LedgerError('VERSION_MISMATCH', 'evidence was captured for another product snapshot')
    }
    if (evidence.source === 'user_attestation') {
      throw new LedgerError('EVIDENCE_UNTRUSTED', 'a user/member statement is not independently executed evidence')
    }
    if (evidence.source !== 'host_tool' && evidence.source !== 'host_runtime') {
      throw new LedgerError('EVIDENCE_UNTRUSTED', 'evidence has an unknown host source')
    }
    return evidence
  }

  function validateEvidenceList(projectId, evidenceIds, snapshotId, allowedTaskIds) {
    if (!Array.isArray(evidenceIds)) throw new LedgerError('INVALID_INPUT', 'evidenceIds must be an array')
    return evidenceIds.map(id => trustedEvidence(projectId, requireId(id, 'evidenceId'), snapshotId, allowedTaskIds))
  }

  // Reviews persist evidence references, not the authoritative command list.
  // Resolve both scopes again at each gate, including for pre-upgrade reviews.
  function criterionChecks(requirement, targets) {
    const checks = new Map()
    for (const scope of [requirement, ...targets]) {
      for (const item of scope.acceptanceCriteria ?? []) {
        if (!checks.has(item.id)) checks.set(item.id, new Set())
        for (const id of item.commandIds ?? []) checks.get(item.id).add(id)
      }
    }
    return { commandsById: checks, targets }
  }

  // A completed target cannot run again. An independent reviewer may repeat
  // its frozen command, but a matching ID alone cannot substitute a different check.
  function reviewerRepeat(row, target, checks) {
    if (row.taskId !== checks.reviewTask.id || row.status !== 'passed') return false
    const original = target.verifyCommands.find(c => c.id === row.commandId)
    const repeated = checks.reviewTask.verifyCommands.find(c => c.id === row.commandId)
    if (!original) return target.verifyCommands.length === 0
    return Boolean(repeated) && computeVerifyCommandDigest(original) === computeVerifyCommandDigest(repeated)
  }

  function commandDigestMatches(row, checks) {
    if (!row.commandId) return true
    const ownerTask = row.taskId === checks.reviewTask?.id
      ? checks.reviewTask
      : checks.targets.find(t => t.id === row.taskId)
    const declared = ownerTask?.verifyCommands?.find(c => c.id === row.commandId)
    // I03: Command-bearing receipts MUST match a declared verifyCommand AND carry a valid 64-hex commandDigest.
    if (!declared) return false
    if (typeof row.commandDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(row.commandDigest)) return false
    if (computeVerifyCommandDigest(declared) !== row.commandDigest) return false
    // Reviewer receipts may never substitute a different command definition for a command declared on a reviewed target.
    if (row.taskId === checks.reviewTask?.id) {
      const targetDefs = checks.targets
        .map(t => t.verifyCommands?.find(c => c.id === row.commandId))
        .filter(Boolean)
      if (targetDefs.length > 0) {
        const revDigest = computeVerifyCommandDigest(declared)
        if (!targetDefs.some(td => computeVerifyCommandDigest(td) === revDigest)) return false
      }
    }
    return true
  }

  function normalizedScopePaths(list) {
    if (!Array.isArray(list)) return []
    return [...new Set(list.map((p) => String(p ?? '').trim().replaceAll('\\', '/').replace(/\/+$/u, '')).filter(Boolean))].sort()
  }

  function isHex64(val) {
    return typeof val === 'string' && /^[0-9a-f]{64}$/iu.test(val)
  }

  function isPriorSpecReceipt(projectId, requirement, row) {
    const currentSpecVersion = requirement?.specVersion ?? 1
    if (currentSpecVersion <= 1) return false
    if (Number.isSafeInteger(row.specVersion)) {
      return row.specVersion < currentSpecVersion
    }
    // Legacy receipt lacking specVersion cannot bypass D03 after a spec bump.
    return true
  }

  function resolveReceiptInputsDigest(projectId, row) {
    if (typeof row.inputsDigest === 'string' && row.inputsDigest.length > 0) return row.inputsDigest.toLowerCase()
    const snapInputs = typeof ledger.getSnapshotInputs === 'function'
      ? ledger.getSnapshotInputs(projectId, row.snapshotId)
      : null
    if (typeof snapInputs?.digest === 'string' && snapInputs.digest.length > 0) return snapInputs.digest.toLowerCase()
    const snap = typeof ledger.getSnapshot === 'function' ? ledger.getSnapshot(projectId, row.snapshotId) : null
    if (typeof snap?.treeDigest === 'string' && snap.treeDigest.length > 0) return snap.treeDigest.toLowerCase()
    return null
  }

  function resolveCurrentSnapshotInputsDigest(projectId, snapshotId) {
    const snapInputs = typeof ledger.getSnapshotInputs === 'function'
      ? ledger.getSnapshotInputs(projectId, snapshotId)
      : null
    if (typeof snapInputs?.digest === 'string' && snapInputs.digest.length > 0) return snapInputs.digest.toLowerCase()
    const snap = typeof ledger.getSnapshot === 'function' ? ledger.getSnapshot(projectId, snapshotId) : null
    if (typeof snap?.treeDigest === 'string' && snap.treeDigest.length > 0) return snap.treeDigest.toLowerCase()
    return null
  }

  function receiptNormativeDigest(projectId, row) {
    if (typeof row.normativeSetDigest === 'string' && isHex64(row.normativeSetDigest)) {
      return row.normativeSetDigest.toLowerCase()
    }
    if (typeof ledger.getAttemptContext !== 'function') return null
    try {
      const ctx = ledger.getAttemptContext(projectId, row.attemptId)
      if (Array.isArray(ctx?.normativeRefs)) return computeNormativeSetDigest(ctx.normativeRefs)
    } catch { /* ignore */ }
    return null
  }

  function resolveLiveNormativeDigestForTask(projectId, task, reviewTask = null) {
    if (typeof resolveCurrentNormativeRefs !== 'function') return null
    if (!task && !reviewTask) return null
    const live = resolveCurrentNormativeRefs({
      projectId,
      ...(task ? { task } : {}),
      ...(reviewTask ? { reviewTask } : {}),
      attemptId: null,
    })
    if (Array.isArray(live?.missing) && live.missing.length > 0) {
      throw new LedgerError('NORMATIVE_MISSING', `mounted normative skill(s) missing or unreadable: ${live.missing.join(', ')}`)
    }
    if (Array.isArray(live?.refs)) return computeNormativeSetDigest(live.refs)
    return null
  }

  function reuseProofRequirement({ projectId, requirement, row, ownerTarget, checks }) {
    if (isPriorSpecReceipt(projectId, requirement, row)) {
      return { required: true, reason: 'spec-version' }
    }
    const prevNorm = receiptNormativeDigest(projectId, row)
    if (prevNorm !== null) {
      const currentNorm = resolveLiveNormativeDigestForTask(
        projectId,
        ownerTarget ?? null,
        checks?.reviewTask ?? null,
      )
      if (currentNorm !== null && currentNorm !== prevNorm) {
        return { required: true, reason: 'normative-set' }
      }
    }
    return { required: false, reason: null }
  }

  function resolveLiveInputsDigest({ projectId, requirement, ownerTarget, snapshotId }) {
    if (typeof resolveCurrentInputsDigest === 'function') {
      const live = resolveCurrentInputsDigest({ projectId, requirement, target: ownerTarget })
      return {
        authoritative: true,
        digest: typeof live === 'string' && isHex64(live) ? live.toLowerCase() : null,
      }
    }
    return {
      authoritative: false,
      digest: resolveCurrentSnapshotInputsDigest(projectId, snapshotId),
    }
  }

  function resolveLiveEnvDigest({ projectId, row, ownerTarget }) {
    if (typeof resolveCurrentEnvDigest === 'function') {
      const live = resolveCurrentEnvDigest({ projectId, row, target: ownerTarget })
      return {
        authoritative: true,
        digest: typeof live === 'string' && isHex64(live) ? live.toLowerCase() : null,
      }
    }
    return { authoritative: false, digest: null }
  }

  /**
   * B01/B02/D03: A successful execution fact may only be reused for current
   * acceptance when:
   *  1. Its persisted inputs/command/environment actually match the CURRENT
   *     host-measured workspace inputs, declared command definition, and live
   *     environment (never old-record-vs-old-record).
   *  2. If the spec version OR applicable normative set changed since the
   *     receipt was captured, an explicit complete 4-part D03 equivalence proof
   *     (inputs, command, environment, scope) is present and matches those live
   *     values.
   * Missing or mismatched dimension => must re-run; old facts remain readable
   * history but cannot authorize current acceptance.
   */
  function assertEvidenceReuseAllowed({
    projectId,
    requirement,
    snapshotId,
    row,
    ownerTarget,
    criterionId = null,
    checks,
    reuseProofs = [],
  }) {
    const proofNeed = reuseProofRequirement({ projectId, requirement, row, ownerTarget, checks })
    const liveInputs = resolveLiveInputsDigest({ projectId, requirement, ownerTarget, snapshotId })
    const liveEnv = resolveLiveEnvDigest({ projectId, row, ownerTarget })
    const actualPrevInputs = resolveReceiptInputsDigest(projectId, row)

    // 1. Current inputs must match the receipt's recorded inputs.
    if (liveInputs.authoritative) {
      if (!actualPrevInputs || !isHex64(actualPrevInputs)) {
        throw new LedgerError(
          'EVIDENCE_REUSE_UNPROVEN',
          `receipt '${row.id}' lacks a verifiable inputsDigest; re-run required verification`,
        )
      }
      if (!liveInputs.digest) {
        throw new LedgerError(
          'EVIDENCE_REUSE_UNPROVEN',
          `current frozen task inputs could not be measured for receipt '${row.id}'; re-run required verification`,
        )
      }
      if (actualPrevInputs !== liveInputs.digest) {
        throw new LedgerError(
          'EVIDENCE_REUSE_UNPROVEN',
          `current inputs changed since receipt '${row.id}' was captured (receipt ${actualPrevInputs.slice(0, 12)}, live ${liveInputs.digest.slice(0, 12)}); re-run required verification`,
        )
      }
    } else if (actualPrevInputs && liveInputs.digest && actualPrevInputs !== liveInputs.digest) {
      throw new LedgerError(
        'EVIDENCE_REUSE_UNPROVEN',
        `current snapshot inputs differ from receipt '${row.id}'; re-run required verification`,
      )
    }

    // 2. Current environment must match the receipt's recorded environment.
    if (liveEnv.authoritative) {
      if (!isHex64(row.envDigest)) {
        throw new LedgerError('EVIDENCE_REUSE_UNPROVEN', `receipt '${row.id}' lacks envDigest; re-run required verification`)
      }
      if (!liveEnv.digest) {
        throw new LedgerError('EVIDENCE_REUSE_UNPROVEN', `current environment could not be measured for receipt '${row.id}'; re-run required verification`)
      }
      if (row.envDigest.toLowerCase() !== liveEnv.digest) {
        throw new LedgerError('EVIDENCE_REUSE_UNPROVEN', `current environment differs from receipt '${row.id}'; re-run required verification`)
      }
    }

    // 3. Command definition must still match the receipt's bound digest.
    if (row.commandId) {
      const ownerTask = row.taskId === checks.reviewTask?.id
        ? checks.reviewTask
        : checks.targets.find((t) => t.id === row.taskId)
      const declared = ownerTask?.verifyCommands?.find((c) => c.id === row.commandId)
        ?? ownerTarget?.verifyCommands?.find((c) => c.id === row.commandId)
      const expectedCmdDigest = declared ? computeVerifyCommandDigest(declared) : null
      if (!expectedCmdDigest
        || !isHex64(row.commandDigest)
        || row.commandDigest.toLowerCase() !== expectedCmdDigest.toLowerCase()) {
        throw new LedgerError('EVIDENCE_REUSE_UNPROVEN', `command definition mismatch for receipt '${row.id}' (command '${row.commandId}'); re-run required verification`)
      }
    }

    if (!proofNeed.required) return

    const currentSpecVersion = requirement?.specVersion ?? 1
    const proofs = Array.isArray(reuseProofs) ? reuseProofs : []
    const proof = proofs.find((item) => isPlainObject(item)
      && item.evidenceId === row.id
      && (ownerTarget === null || item.targetTaskId === ownerTarget.id)
      && (criterionId === null || (Array.isArray(item.criterionIds) && item.criterionIds.includes(criterionId))))
    if (!proof) {
      const why = proofNeed.reason === 'normative-set'
        ? `applicable normative set changed since receipt '${row.id}' was captured`
        : `prior-spec receipt '${row.id}' (v${row.specVersion ?? '?'} < v${currentSpecVersion})`
      throw new LedgerError(
        'EVIDENCE_REUSE_UNPROVEN',
        `${why} for command '${row.commandId ?? 'unmapped'}' cannot be reused without a complete 4-part D03 equivalence proof (inputs, command, environment, scope); re-run required verification`,
      )
    }
    const requireBasis = (obj, dim) => {
      if (!isPlainObject(obj)) {
        throw new LedgerError('EVIDENCE_REUSE_UNPROVEN', `D03 reuse proof for '${row.id}' is missing required '${dim}' equivalence record`)
      }
      if (typeof obj.basis !== 'string' || obj.basis.trim().length === 0) {
        throw new LedgerError('EVIDENCE_REUSE_UNPROVEN', `D03 reuse proof for '${row.id}' requires non-empty '${dim}.basis'`)
      }
    }

    // Proof dimension 1: inputs equivalence against live measured inputs.
    requireBasis(proof.inputs, 'inputs')
    if (!isHex64(proof.inputs.previousDigest) || !isHex64(proof.inputs.currentDigest)) {
      throw new LedgerError('EVIDENCE_REUSE_UNPROVEN', `D03 reuse proof for '${row.id}' requires 64-hex inputs previousDigest and currentDigest`)
    }
    const actualCurInputs = liveInputs.digest ?? resolveCurrentSnapshotInputsDigest(projectId, snapshotId)
    const prevIn = proof.inputs.previousDigest.toLowerCase()
    const curIn = proof.inputs.currentDigest.toLowerCase()
    if (!actualPrevInputs || !actualCurInputs || prevIn !== actualPrevInputs || curIn !== actualCurInputs || prevIn !== curIn) {
      throw new LedgerError('EVIDENCE_REUSE_UNPROVEN', `D03 inputs equivalence failed for '${row.id}'; re-run required verification`)
    }

    // Proof dimension 2: command equivalence.
    requireBasis(proof.command, 'command')
    if (row.commandId) {
      const ownerTask = row.taskId === checks.reviewTask?.id
        ? checks.reviewTask
        : checks.targets.find((t) => t.id === row.taskId)
      const declared = ownerTask?.verifyCommands?.find((c) => c.id === row.commandId)
        ?? ownerTarget?.verifyCommands?.find((c) => c.id === row.commandId)
      const expectedCmdDigest = declared ? computeVerifyCommandDigest(declared) : null
      if (proof.command.commandId !== row.commandId
        || !isHex64(proof.command.previousDigest) || !isHex64(proof.command.currentDigest)
        || !expectedCmdDigest
        || proof.command.previousDigest.toLowerCase() !== String(row.commandDigest ?? '').toLowerCase()
        || proof.command.currentDigest.toLowerCase() !== expectedCmdDigest.toLowerCase()
        || proof.command.previousDigest.toLowerCase() !== proof.command.currentDigest.toLowerCase()) {
        throw new LedgerError('EVIDENCE_REUSE_UNPROVEN', `D03 command equivalence failed for '${row.id}' (command '${row.commandId}'); re-run required verification`)
      }
    } else if (proof.command.commandId !== null && proof.command.commandId !== undefined) {
      throw new LedgerError('EVIDENCE_REUSE_UNPROVEN', `D03 command equivalence mismatch for unmapped receipt '${row.id}'`)
    }

    // Proof dimension 3: environment equivalence against live measured env.
    requireBasis(proof.environment, 'environment')
    if (!isHex64(row.envDigest)) {
      throw new LedgerError('EVIDENCE_REUSE_UNPROVEN', `D03 environment equivalence cannot be proven for '${row.id}' because original receipt lacks envDigest; re-run required verification`)
    }
    if (!isHex64(proof.environment.previousDigest) || !isHex64(proof.environment.currentDigest)) {
      throw new LedgerError('EVIDENCE_REUSE_UNPROVEN', `D03 reuse proof for '${row.id}' requires 64-hex environment previousDigest and currentDigest`)
    }
    const prevEnv = proof.environment.previousDigest.toLowerCase()
    const curEnv = proof.environment.currentDigest.toLowerCase()
    const measuredEnv = liveEnv.digest
    if (liveEnv.authoritative && !measuredEnv) {
      throw new LedgerError('EVIDENCE_REUSE_UNPROVEN', `D03 environment equivalence cannot be proven for '${row.id}' because live environment could not be measured; re-run required verification`)
    }
    if (prevEnv !== row.envDigest.toLowerCase()
      || (measuredEnv ? curEnv !== measuredEnv : prevEnv !== curEnv)) {
      throw new LedgerError('EVIDENCE_REUSE_UNPROVEN', `D03 environment equivalence failed for '${row.id}'; re-run required verification`)
    }

    // Proof dimension 4: applicable target scope equivalence.
    requireBasis(proof.scope, 'scope')
    if (ownerTarget) {
      const validPrevTask = proof.scope.previousTargetTaskId === row.taskId
        || (row.taskId === checks.reviewTask?.id && proof.scope.previousTargetTaskId === ownerTarget.id)
      const prevScope = normalizedScopePaths(proof.scope.previousInScope)
      const curScope = normalizedScopePaths(proof.scope.currentInScope)
      const actualScope = normalizedScopePaths(ownerTarget.inScope)
      if (!validPrevTask
        || proof.scope.currentTargetTaskId !== ownerTarget.id
        || JSON.stringify(prevScope) !== JSON.stringify(curScope)
        || JSON.stringify(curScope) !== JSON.stringify(actualScope)) {
        throw new LedgerError('EVIDENCE_REUSE_UNPROVEN', `D03 scope equivalence failed for '${row.id}' on target '${ownerTarget.id}'; re-run required verification`)
      }
    }
  }

  /**
   * F03: Every passed criterion MUST carry an independent justification reason,
   * businessBasis, and normativeCheck (explicitly recording checked empty set when no norms apply).
   */
  function assertCriterionAdjudication(criterion, checks) {
    if (criterion.targetTaskId !== undefined && criterion.targetTaskId !== null) {
      if (!checks.targets.some((t) => t.id === criterion.targetTaskId)) {
        throw new LedgerError('INVALID_INPUT', `criterion '${criterion.criterionId}' references unknown targetTaskId '${criterion.targetTaskId}'`)
      }
    }
    if (criterion.status !== 'passed') return
    if (typeof criterion.reason !== 'string' || criterion.reason.trim().length === 0) {
      throw new LedgerError('CRITERION_REASON_REQUIRED', `criterion '${criterion.criterionId}' requires a non-empty independent reason before passing`)
    }
    if (typeof criterion.businessBasis !== 'string' || criterion.businessBasis.trim().length === 0) {
      throw new LedgerError('CRITERION_BUSINESS_BASIS_REQUIRED', `criterion '${criterion.criterionId}' requires a non-empty businessBasis before passing`)
    }
    if (typeof criterion.normativeCheck !== 'string' || criterion.normativeCheck.trim().length === 0) {
      throw new LedgerError('NORMATIVE_CHECK_REQUIRED', `criterion '${criterion.criterionId}' requires a non-empty normativeCheck explaining rule compliance (or checked empty set)`)
    }
  }

  function assertRequiredCriteriaCoveredPerTarget(criteria, required, checks) {
    const reqIds = [...new Set(required.map((c) => c.id))]
    for (const cid of reqIds) {
      const owners = checks.targets.filter((t) => t.acceptanceCriteria?.some((c) => c.id === cid && c.required !== false))
      if (owners.length > 1) {
        for (const owner of owners) {
          const matched = criteria.find((entry) => entry.criterionId === cid && entry.targetTaskId === owner.id)
          if (!matched) {
            throw new LedgerError(
              'CRITERION_TARGET_REQUIRED',
              `shared criterion '${cid}' must be independently reviewed per target with targetTaskId='${owner.id}', reason, businessBasis, normativeCheck, and evidence`,
            )
          }
        }
      } else if (!criteria.some((entry) => entry.criterionId === cid)) {
        throw new LedgerError('ACCEPTANCE_BLOCKED', `required criterion ${cid} is missing from the review`)
      }
    }
  }

  function assertCriterionEvidence(projectId, criterion, snapshotId, allowedTaskIds, checks, { requirement = null, reuseProofs = [] } = {}) {
    assertCriterionAdjudication(criterion, checks)
    const records = validateEvidenceList(projectId, criterion.evidenceIds ?? [], snapshotId, allowedTaskIds)
    const commands = new Set(checks.commandsById.get(criterion.criterionId))
    const additional = criterion.commandIds ?? []
    if (!Array.isArray(additional) || additional.length > 64) {
      throw new LedgerError('INVALID_INPUT', 'criterion commandIds must be an array of at most 64 ids')
    }
    for (const id of additional) commands.add(requireId(id, 'commandId'))
    const passed = records.filter(record => record.status === 'passed' && commandDigestMatches(record, checks))
    // A matching label on a sibling task does not prove this target ran its check.
    const allOwners = checks.targets.filter(t => t.acceptanceCriteria?.some(c => c.id === criterion.criterionId))
    const owners = criterion.targetTaskId
      ? allOwners.filter((t) => t.id === criterion.targetTaskId)
      : allOwners
    if (criterion.targetTaskId && owners.length === 0) {
      const explicitTarget = checks.targets.find((t) => t.id === criterion.targetTaskId)
      if (explicitTarget) owners.push(explicitTarget)
    }
    const missingOwners = owners.filter(owner => !passed.some(row => row.taskId === owner.id))
    const validForCriterion = new Map()
    const evaluateRow = (row, owner) => {
      const cacheKey = `${row.id}:${owner?.id ?? 'none'}`
      if (validForCriterion.has(cacheKey)) return validForCriterion.get(cacheKey)
      let result = null
      if (requirement) {
        try {
          assertEvidenceReuseAllowed({
            projectId, requirement, snapshotId, row, ownerTarget: owner, criterionId: criterion.criterionId, checks, reuseProofs,
          })
        } catch (error) {
          result = error
        }
      }
      validForCriterion.set(cacheKey, result)
      return result
    }
    const usableRowIds = new Set()
    for (const owner of owners) {
      const canRepeat = allOwners.length === 1
        || Boolean(criterion.targetTaskId && owner.id === criterion.targetTaskId && (checks.repaired.has(owner.id) || owner.kind === 'repair'))
        || (missingOwners.length === 1 && missingOwners[0] === owner && (checks.repaired.has(owner.id) || owner.kind === 'repair'))
      const local = passed.filter(row => row.taskId === owner.id
        || (canRepeat && reviewerRepeat(row, owner, checks)))
      const ownerCrit = owner.acceptanceCriteria?.find(c => c.id === criterion.criterionId)
      const needed = ownerCrit?.commandIds ?? []
      if (!local.length) {
        throw new LedgerError('EVIDENCE_REQUIRED', `criterion ${criterion.criterionId} needs a receipt for ${owner.id}`)
      }
      if (needed.length > 0) {
        for (const commandId of needed) {
          const candidates = local.filter(row => row.commandId === commandId)
          if (!candidates.length) {
            throw new LedgerError('EVIDENCE_REQUIRED', `criterion ${criterion.criterionId} needs ${commandId} for ${owner.id}`)
          }
          let lastError = null
          let accepted = null
          for (const row of candidates) {
            const error = evaluateRow(row, owner)
            if (!error) { accepted = row; break }
            lastError = error
          }
          if (!accepted) throw lastError ?? new LedgerError('EVIDENCE_REQUIRED', `criterion ${criterion.criterionId} needs ${commandId} for ${owner.id}`)
          usableRowIds.add(accepted.id)
        }
      } else {
        let lastError = null
        let accepted = null
        for (const row of local) {
          const error = evaluateRow(row, owner)
          if (!error) { accepted = row; break }
          lastError = error
        }
        if (!accepted) throw lastError ?? new LedgerError('EVIDENCE_REQUIRED', `criterion ${criterion.criterionId} needs a receipt for ${owner.id}`)
        usableRowIds.add(accepted.id)
      }
    }
    if (owners.length === 0) {
      if (passed.length === 0) {
        throw new LedgerError('EVIDENCE_REQUIRED', `criterion ${criterion.criterionId} lacks trusted passed receipts`)
      }
      if (requirement) {
        let lastError = null
        let accepted = null
        for (const row of passed) {
          const ownerTarget = checks.targets.find((t) => t.id === row.taskId) ?? checks.targets[0] ?? null
          const error = evaluateRow(row, ownerTarget)
          if (!error) { accepted = row; break }
          lastError = error
        }
        if (!accepted) throw lastError ?? new LedgerError('EVIDENCE_REQUIRED', `criterion ${criterion.criterionId} lacks a reusable passed receipt`)
        usableRowIds.add(accepted.id)
      } else {
        for (const row of passed) usableRowIds.add(row.id)
      }
    }
    if (usableRowIds.size === 0) {
      throw new LedgerError('EVIDENCE_REQUIRED', `criterion ${criterion.criterionId} lacks trusted passed receipts`)
    }
    // Commands required at the requirement/target union may exceed a single target's
    // local criterion list (e.g. requirement adds cmd-2 while task lists cmd-1).
    // Every required command id must be backed by a reusable passed receipt; validate
    // each such receipt against its actual owner target before accepting coverage.
    if (commands.size > 0) {
      const missingCommands = []
      for (const commandId of commands) {
        const candidates = passed.filter(record => record.commandId === commandId)
        let covered = false
        let lastError = null
        for (const record of candidates) {
          if (usableRowIds.has(record.id)) {
            covered = true
            break
          }
          const ownerTarget = record.taskId === checks.reviewTask?.id
            ? (checks.targets.find(t => reviewerRepeat(record, t, checks)) ?? checks.targets[0] ?? null)
            : (checks.targets.find(t => t.id === record.taskId) ?? checks.targets[0] ?? null)
          const error = evaluateRow(record, ownerTarget)
          if (!error) {
            covered = true
            break
          }
          lastError = error
        }
        if (!covered) missingCommands.push({ commandId, error: lastError })
      }
      if (missingCommands.length > 0) {
        const first = missingCommands[0]
        if (first.error) throw first.error
        throw new LedgerError(
          'EVIDENCE_REQUIRED',
          `criterion ${criterion.criterionId} lacks trusted passed receipts for ${missingCommands.map(item => item.commandId).join(', ')}`,
        )
      }
    }
  }


  // C01: A dependency alone cannot supply evidence for an otherwise unmapped target,
  // and EVERY engineering/verification target's default-required verifyCommands must have trusted passed receipts.
  function assertTargetCoverage(criteria, checks, extraEvidenceIds = [], { projectId = null, snapshotId = null, allowedTaskIds = null, requirement = null, reuseProofs = [] } = {}) {
    const allIds = [...new Set([
      ...criteria.flatMap(c => c.evidenceIds ?? []),
      ...(Array.isArray(extraEvidenceIds) ? extraEvidenceIds : []),
    ])]
    const receipts = allIds
      .filter((id) => evidenceStore.isTrusted(id))
      .map((id) => evidenceStore.get(id))
      .filter((row) => Boolean(row)
        && (projectId === null || row.projectId === projectId)
        && (snapshotId === null || row.snapshotId === snapshotId)
        && (allowedTaskIds === null || allowedTaskIds.includes(row.taskId)))
    for (const target of checks.targets) {
      const local = receipts.filter(row => row.status === 'passed' && commandDigestMatches(row, checks) && (row.taskId === target.id
        || (checks.repaired.has(target.id) && reviewerRepeat(row, target, checks))
        || (target.state === 'completed' && reviewerRepeat(row, target, checks))))
      const requiredCmds = requiredCommandsForTarget(target)
      for (const command of requiredCmds) {
        const matching = local.filter(row => row.commandId === command.id)
        if (matching.length === 0) {
          throw new LedgerError('EVIDENCE_REQUIRED', `${target.id} needs a passed receipt for required command '${command.id}'`)
        }
        if (requirement && projectId && snapshotId) {
          // At least one matching receipt must be current-spec OR have a verified D03 4-part reuse proof
          let reuseErr = null
          let okOne = false
          for (const row of matching) {
            try {
              assertEvidenceReuseAllowed({
                projectId, requirement, snapshotId, row, ownerTarget: target, criterionId: null, checks, reuseProofs,
              })
              okOne = true
              break
            } catch (err) {
              reuseErr = err
            }
          }
          if (!okOne && reuseErr) throw reuseErr
        }
      }
      if (checks.targets.length < 2 || target.acceptanceCriteria?.some(c => c.required !== false)) continue
      if (!local.length) {
        throw new LedgerError('EVIDENCE_REQUIRED', `joint review needs a passed receipt for ${target.id}`)
      }
    }
  }

  function allReviewFindings(review) {
    return [...(review?.findings ?? []), ...(review?.critic?.findings ?? [])]
  }

  function isBlockingFinding(finding) {
    if (!finding || typeof finding !== 'object') return false
    if (finding.category === 'suggestion' && !['blocker', 'high'].includes(finding.severity)) {
      return false
    }
    return true
  }

  function validateDismissedFindings(projectId, review, rawDismissed, allowedTaskIds) {
    if (rawDismissed === undefined || rawDismissed === null) return []
    if (!Array.isArray(rawDismissed) || rawDismissed.length > 128) {
      throw new LedgerError('INVALID_INPUT', 'dismissedFindings must be an array of at most 128 items')
    }
    const criticFindings = new Map((review?.critic?.findings ?? []).map((f) => [f.id, f]))
    const seen = new Set()
    return rawDismissed.map((item, idx) => {
      requiredObject(item, `dismissedFindings[${idx}]`)
      const findingId = requireId(item.findingId, `dismissedFindings[${idx}].findingId`)
      if (seen.has(findingId)) {
        throw new LedgerError('INVALID_INPUT', `duplicate dismissedFindings entry '${findingId}'`)
      }
      seen.add(findingId)
      if (!criticFindings.has(findingId)) {
        throw new LedgerError('INVALID_INPUT', `dismissedFindings['${findingId}'] may only rebut a Critic finding on this review`)
      }
      if (item.disposition !== 'false_positive') {
        throw new LedgerError('INVALID_INPUT', `dismissedFindings[${idx}].disposition must be 'false_positive'`)
      }
      const rebuttalReason = typeof item.rebuttalReason === 'string' ? item.rebuttalReason.trim() : ''
      if (!rebuttalReason || rebuttalReason.length > 4000) {
        throw new LedgerError('INVALID_INPUT', `dismissedFindings[${idx}].rebuttalReason must be non-empty text (<= 4000 chars)`)
      }
      if (!Array.isArray(item.evidenceIds) || item.evidenceIds.length === 0) {
        throw new LedgerError('EVIDENCE_REQUIRED', `dismissedFindings['${findingId}'] requires at least one trusted evidenceId`)
      }
      const evRows = validateEvidenceList(projectId, item.evidenceIds, review.snapshotId, allowedTaskIds)
      if (!evRows.some((e) => e.status === 'passed')) {
        throw new LedgerError('EVIDENCE_REQUIRED', `dismissedFindings['${findingId}'] requires at least one passed host receipt`)
      }
      return {
        findingId,
        disposition: 'false_positive',
        rebuttalReason,
        evidenceIds: [...item.evidenceIds],
      }
    })
  }

  // C03 + D02: Current review cannot pass while holding any open blocking finding from Reviewer or Critic.
  function assertNoOpenFindingsOnReview(projectId, review, dismissedFindings, allowedTaskIds) {
    const validatedDismissed = validateDismissedFindings(projectId, review, dismissedFindings, allowedTaskIds)
    const dismissedIds = new Set(validatedDismissed.map((d) => d.findingId))
    for (const finding of (review.findings ?? [])) {
      if (isBlockingFinding(finding)) {
        throw new LedgerError('FINDING_UNRESOLVED', `review finding '${finding.id}' (${finding.severity}/${finding.category ?? 'defect'}) blocks passing`)
      }
    }
    for (const finding of (review.critic?.findings ?? [])) {
      if (isBlockingFinding(finding) && !dismissedIds.has(finding.id)) {
        throw new LedgerError('FINDING_UNRESOLVED', `critic finding '${finding.id}' (${finding.severity}/${finding.category ?? 'defect'}) blocks passing without repair or verified false_positive rebuttal`)
      }
    }
    return validatedDismissed
  }

  /**
   * F04 (S09-04 / D02): Critic `needs_evidence` (and finding-less `challenge`) is an
   * open unresolved request that CANNOT be closed by a bare text response. Passing
   * requires either genuine supplemental passed host evidence or a verifiable written
   * rebuttal backed by trusted passed host evidence; substantive disputes escalate to user (`blocked`).
   */
  function validateAndAssertCriticResolution({ projectId, review, rawResolution, allowedTaskIds, checks, verdict, reason }) {
    if (review.critic === null || !['challenge', 'needs_evidence'].includes(review.critic.position)) {
      return null
    }
    if (rawResolution !== undefined && rawResolution !== null) {
      requiredObject(rawResolution, 'criticResolution')
    }
    const position = review.critic.position
    const hasCriticFindings = Array.isArray(review.critic.findings) && review.critic.findings.length > 0
    const requiresStructuredResolution = position === 'needs_evidence' || (position === 'challenge' && !hasCriticFindings)

    if (verdict !== 'pass') {
      if (isPlainObject(rawResolution)) {
        const mode = rawResolution.mode
        if (!['supplemental_evidence', 'written_rebuttal', 'escalate_to_user'].includes(mode)) {
          throw new LedgerError('INVALID_INPUT', 'criticResolution.mode must be supplemental_evidence|written_rebuttal|escalate_to_user')
        }
        return { ...rawResolution }
      }
      return null
    }

    if (typeof reason !== 'string' || reason.trim().length === 0) {
      throw new LedgerError('CRITIC_UNRESOLVED', 'the reviewer must record how a challenged or needs_evidence draft was resolved')
    }

    if (!requiresStructuredResolution && (rawResolution === undefined || rawResolution === null)) {
      // Challenge with blocking findings already requires verified D02 dismissedFindings rebuttal.
      return null
    }

    if (!isPlainObject(rawResolution)) {
      throw new LedgerError(
        'CRITIC_UNRESOLVED',
        `critic position '${position}' is unresolved; passing requires criticResolution with supplemental_evidence or verifiable written_rebuttal (or finalize as blocked with escalate_to_user)`,
      )
    }

    const mode = rawResolution.mode
    if (!['supplemental_evidence', 'written_rebuttal', 'escalate_to_user'].includes(mode)) {
      throw new LedgerError('INVALID_INPUT', 'criticResolution.mode must be supplemental_evidence|written_rebuttal|escalate_to_user')
    }
    if (mode === 'escalate_to_user') {
      throw new LedgerError('CRITIC_UNRESOLVED', 'substantive dispute escalated to user cannot finalize as pass; finalize as blocked awaiting user decision')
    }

    if (mode === 'supplemental_evidence') {
      const summary = typeof rawResolution.summary === 'string'
        ? rawResolution.summary.trim()
        : (typeof rawResolution.reason === 'string' ? rawResolution.reason.trim() : '')
      if (!summary || summary.length > 4000) {
        throw new LedgerError('CRITIC_UNRESOLVED', 'criticResolution(supplemental_evidence) requires non-empty summary')
      }
      if (!Array.isArray(rawResolution.evidenceIds) || rawResolution.evidenceIds.length === 0) {
        throw new LedgerError('EVIDENCE_REQUIRED', 'criticResolution(supplemental_evidence) requires at least one new trusted passed host receipt')
      }
      const evRows = validateEvidenceList(projectId, rawResolution.evidenceIds, review.snapshotId, allowedTaskIds)
      const validPassed = evRows.filter((e) => e.status === 'passed' && commandDigestMatches(e, checks))
      if (validPassed.length === 0) {
        throw new LedgerError('EVIDENCE_REQUIRED', 'criticResolution(supplemental_evidence) requires at least one trusted passed host receipt')
      }
      const preSet = new Set(Array.isArray(review.critic.preCriticEvidenceIds)
        ? review.critic.preCriticEvidenceIds
        : [
            ...(Array.isArray(review.evidenceIds) ? review.evidenceIds : []),
            ...(Array.isArray(review.criteria) ? review.criteria.flatMap((c) => Array.isArray(c.evidenceIds) ? c.evidenceIds : []) : []),
          ])
      const hasNewReceipt = validPassed.some((e) => !preSet.has(e.id))
      if (!hasNewReceipt) {
        throw new LedgerError(
          'CRITIC_UNRESOLVED',
          'criticResolution(supplemental_evidence) must include at least one new trusted passed host receipt beyond the pre-critic draft evidence',
        )
      }
      return {
        mode: 'supplemental_evidence',
        summary,
        evidenceIds: [...rawResolution.evidenceIds],
      }
    }

    // mode === 'written_rebuttal' (D02: requires verifiable counter-evidence)
    const rebuttalReason = typeof rawResolution.rebuttalReason === 'string' ? rawResolution.rebuttalReason.trim() : ''
    if (!rebuttalReason || rebuttalReason.length > 4000) {
      throw new LedgerError('CRITIC_UNRESOLVED', 'criticResolution(written_rebuttal) requires non-empty rebuttalReason')
    }
    if (!Array.isArray(rawResolution.evidenceIds) || rawResolution.evidenceIds.length === 0) {
      throw new LedgerError('EVIDENCE_REQUIRED', 'criticResolution(written_rebuttal) requires verifiable trusted host counter-evidence')
    }
    const evRows = validateEvidenceList(projectId, rawResolution.evidenceIds, review.snapshotId, allowedTaskIds)
    const validPassed = evRows.filter((e) => e.status === 'passed' && commandDigestMatches(e, checks))
    if (validPassed.length === 0) {
      throw new LedgerError('EVIDENCE_REQUIRED', 'criticResolution(written_rebuttal) requires at least one trusted passed host receipt as counter-evidence')
    }
    return {
      mode: 'written_rebuttal',
      rebuttalReason,
      evidenceIds: [...rawResolution.evidenceIds],
    }
  }

  // F01 + I06: Verify normativeRefs matches BOTH the host-mounted dispatch set AND
  // the current live mounted skill/constitution files on disk (full 64-hex SHA-256).
  function assertNormativeRefsMatch(projectId, attemptId, submittedRefs, { reviewTask = null, requiredCriteria = [] } = {}) {
    const refs = Array.isArray(submittedRefs) ? submittedRefs : []
    for (const ref of refs) {
      if (!ref || typeof ref.contentDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(ref.contentDigest.toLowerCase())) {
        throw new LedgerError('INVALID_INPUT', 'normativeRefs must carry full 64-hex lowercase SHA-256 contentDigest')
      }
    }
    const ctx = typeof ledger.getAttemptContext === 'function'
      ? ledger.getAttemptContext(projectId, attemptId)
      : null
    const ctxRefs = Array.isArray(ctx?.normativeRefs) ? ctx.normativeRefs : []
    const affectedCriteria = Array.isArray(requiredCriteria) && requiredCriteria.length > 0
      ? [...new Set(requiredCriteria.map((c) => c.id))].join(', ')
      : 'all criteria'
    const idOf = (r) => `${r.kind}:${r.name}`
    const ctxById = new Map(ctxRefs.map((r) => [idOf(r), r]))
    const subById = new Map(refs.map((r) => [idOf(r), r]))

    // Live re-resolution via host callback when available (Antigravity runtime)
    if (typeof resolveCurrentNormativeRefs === 'function' && reviewTask) {
      const live = resolveCurrentNormativeRefs({ projectId, reviewTask, attemptId })
      const liveMissing = Array.isArray(live?.missing) ? live.missing : []
      if (liveMissing.length > 0) {
        throw new LedgerError(
          'NORMATIVE_MISSING',
          `mounted normative skill(s) missing or unreadable: ${liveMissing.join(', ')} (affected criteria: ${affectedCriteria})`,
        )
      }
      const liveRefs = Array.isArray(live?.refs) ? live.refs : []
      const liveById = new Map(liveRefs.map((r) => [idOf(r), r]))

      // Check if any previously mounted rule disappeared from disk
      for (const [key, ctxRef] of ctxById) {
        if (!liveById.has(key)) {
          throw new LedgerError(
            'NORMATIVE_MISSING',
            `mounted ${ctxRef.kind} '${ctxRef.name}' is missing or unreadable on disk (affected criteria: ${affectedCriteria})`,
          )
        }
      }
      // Check every current live rule against submitted normativeRefs
      for (const [key, liveRef] of liveById) {
        const liveDigest = String(liveRef.contentDigest ?? '').toLowerCase()
        const subRef = subById.get(key)
        const ctxRef = ctxById.get(key)
        if (!subRef) {
          if (ctxRef) {
            throw new LedgerError('INVALID_INPUT', `normativeRefs is missing host-mounted ${liveRef.kind} '${liveRef.name}' (${liveDigest.slice(0, 12)})`)
          }
          throw new LedgerError(
            'NORMATIVE_STALE',
            `normative ${liveRef.kind} '${liveRef.name}' was added after review dispatch; re-verify under D03 and re-review affected criteria (${affectedCriteria})`,
          )
        }
        const subDigest = String(subRef.contentDigest ?? '').toLowerCase()
        if (subDigest !== liveDigest) {
          if (ctxRef && String(ctxRef.contentDigest ?? '').toLowerCase() === subDigest) {
            throw new LedgerError(
              'NORMATIVE_STALE',
              `normative ${liveRef.kind} '${liveRef.name}' changed on disk (reviewed ${subDigest.slice(0, 12)}, current ${liveDigest.slice(0, 12)}); re-verify under D03 and re-review affected criteria (${affectedCriteria})`,
            )
          }
          throw new LedgerError('INVALID_INPUT', `normativeRefs digest mismatch for ${liveRef.kind} '${liveRef.name}'`)
        }
      }
      for (const [key, subRef] of subById) {
        if (!liveById.has(key)) {
          if (ctxById.has(key)) {
            throw new LedgerError('NORMATIVE_MISSING', `mounted ${subRef.kind} '${subRef.name}' is no longer present on disk (affected criteria: ${affectedCriteria})`)
          }
          throw new LedgerError('INVALID_INPUT', `normativeRefs includes unmounted or mismatched ${subRef.kind} '${subRef.name}'`)
        }
      }
      return
    }

    // Core fallback (without host skill callback): still verify against attemptContext AND live-check any recorded constitution file on disk!
    if (ctx) {
      const keyOf = (r) => `${r.kind}:${r.name}:${String(r.contentDigest ?? '').toLowerCase()}`
      const expectedMap = new Map(ctxRefs.map((r) => [keyOf(r), r]))
      const submittedMap = new Map(refs.map((r) => [keyOf(r), r]))
      for (const [k, exp] of expectedMap) {
        if (!submittedMap.has(k)) {
          throw new LedgerError('INVALID_INPUT', `normativeRefs is missing host-mounted ${exp.kind} '${exp.name}' (${exp.contentDigest.slice(0, 12)})`)
        }
      }
      for (const [k, sub] of submittedMap) {
        if (!expectedMap.has(k)) {
          throw new LedgerError('INVALID_INPUT', `normativeRefs includes unmounted or mismatched ${sub.kind} '${sub.name}'`)
        }
      }
    }
    const project = ledger.getProject(projectId)
    if (project?.workspace) {
      for (const ref of refs) {
        if (ref.kind !== 'constitution') continue
        const abs = resolve(project.workspace, ref.name)
        if (!existsSync(abs)) {
          throw new LedgerError('NORMATIVE_MISSING', `constitution '${ref.name}' is missing on disk (affected criteria: ${affectedCriteria})`)
        }
        const liveDigest = createHash('sha256').update(readFileSync(abs)).digest('hex')
        if (liveDigest !== ref.contentDigest.toLowerCase()) {
          throw new LedgerError(
            'NORMATIVE_STALE',
            `constitution '${ref.name}' changed on disk (reviewed ${ref.contentDigest.slice(0, 12)}, current ${liveDigest.slice(0, 12)}); re-verify under D03 and re-review affected criteria (${affectedCriteria})`,
          )
        }
      }
    }
  }

  // F09 + C06 (S09-06 / PRD §5.3 / Arch §6.3):
  // Strict causal ordering via per-project monotonic eventSeq:
  //   rejection (prior.finalizedSeq) < repair start (attempt.startedSeq)
  //   < repair handback (attempt.endedSeq) < post-repair snapshot (snap.eventSeq)
  //   < re-review draft (review.eventSeq).
  // A snapshot frozen BEFORE repair handback is NEVER valid re-verification evidence.
  function repairAttemptPrecedesReview({ prior, attempt, snap, review }) {
    if (prior.finalizedSeq !== null && prior.finalizedSeq !== undefined
      && attempt.startedSeq !== null && attempt.startedSeq !== undefined
      && attempt.endedSeq !== null && attempt.endedSeq !== undefined
      && snap?.eventSeq !== null && snap?.eventSeq !== undefined
      && review.eventSeq !== null && review.eventSeq !== undefined) {
      return prior.finalizedSeq < attempt.startedSeq
        && attempt.startedSeq < attempt.endedSeq
        && attempt.endedSeq < snap.eventSeq
        && snap.eventSeq < review.eventSeq
    }
    return prior.finalizedAt !== null
      && attempt.startedAt > prior.finalizedAt
      && attempt.endedAt !== null && attempt.endedAt !== undefined
      && attempt.endedAt > attempt.startedAt
      && snap?.capturedAt != null
      && snap.capturedAt > attempt.endedAt
      && review.createdAt > snap.capturedAt
  }

  function reviewPostdatesPrior(review, prior) {
    if (review.eventSeq !== null && review.eventSeq !== undefined
      && prior.finalizedSeq !== null && prior.finalizedSeq !== undefined) {
      return review.eventSeq > prior.finalizedSeq
    }
    return review.createdAt > prior.finalizedAt
  }

  // C05 + C06: Every blocking finding (business defect AND rule_violation, reviewer AND critic) from a prior
  // needs_revision review must be closed by a newer snapshot, a causally ordered linked repair task, and resolvedFindingIds.
  function assertFindingsClosed({ projectId, requirementId, targets, review, allReviews = null, attempts = null, reviewSnapshot = null }) {
    const reviews = allReviews ?? ledger.listReviews(projectId, { requirementId })
    const resolvedSet = new Set(Array.isArray(review.resolvedFindingIds) ? review.resolvedFindingIds : [])
    const targetIds = new Set(targets.map(t => t.id))
    const repairTasks = targets.filter(t => t.kind === 'repair')
    const addressedByRepairs = new Set(repairTasks.flatMap(t => Array.isArray(t.addressesFindingIds) ? t.addressesFindingIds : []))
    const snap = reviewSnapshot ?? (typeof ledger.getSnapshot === 'function' ? ledger.getSnapshot(projectId, review.snapshotId) : null)
    for (const prior of reviews) {
      if (prior.id === review.id || prior.state !== 'final') continue
      const isRevision = prior.verdict === 'needs_revision'
      // I01: Blocking findings recorded on an interrupted/invalidated 'blocked' draft must NOT silently vanish!
      const isInvalidatedWithBlocking = prior.verdict === 'blocked' && allReviewFindings(prior).some(isBlockingFinding)
      if (!isRevision && !isInvalidatedWithBlocking) continue
      const priorTargets = reviewTargets(projectId, ledger.getTask(projectId, prior.taskId))
      if (!priorTargets.some(t => targetIds.has(t.id))) continue
      for (const finding of allReviewFindings(prior)) {
        const blocking = isBlockingFinding(finding)
        const explicitlyAddressed = addressedByRepairs.has(finding.id)
        if (!blocking && !explicitlyAddressed) continue
        if (blocking) {
          if (prior.snapshotId === review.snapshotId) {
            throw new LedgerError('FINDING_UNRESOLVED', `blocking finding '${finding.id}' cannot be closed on the same rejected snapshot`)
          }
          const hasLinkedRepair = repairTasks.some(fix => {
            const deps = ledger.getTaskDependencies(projectId, fix.id)
            const coversTarget = priorTargets.some(t => deps.includes(t.id))
            const addressesIt = (fix.addressesFindingIds ?? []).includes(finding.id)
            if (!coversTarget || !addressesIt) return false
            if (!attempts) return true
            return attempts.some(a => a.taskId === fix.id && a.state === 'completed'
              && repairAttemptPrecedesReview({ prior, attempt: a, snap, review }))
          })
          if (!hasLinkedRepair) {
            throw new LedgerError('FINDING_UNRESOLVED', `blocking finding '${finding.id}' requires a causally ordered linked repair task declaring addressesFindingIds before the reviewed snapshot`)
          }
        }
        if (!resolvedSet.has(finding.id)) {
          throw new LedgerError('FINDING_UNRESOLVED', `finding '${finding.id}' must be explicitly verified in resolvedFindingIds before passing`)
        }
      }
    }
  }

  function currentSnapshot(projectId, requirementId, snapshotId) {
    const latest = ledger.getLatestSnapshot(projectId, requirementId)
    if (latest === undefined) throw new LedgerError('SNAPSHOT_REQUIRED', 'a recorded snapshot is required')
    if (latest.id !== snapshotId) throw new LedgerError('VERSION_MISMATCH', 'the review is bound to a stale product version')
    return latest
  }

  function priorNeedsRevision(projectId, requirementId, reviewedTaskId) {
    return ledger.listReviews(projectId, { requirementId }).some(review => {
      if (review.state !== 'final' || review.verdict !== 'needs_revision') return false
      const reviewTask = ledger.getTask(projectId, review.taskId)
      if (reviewTask === undefined) return false
      return reviewTargets(projectId, reviewTask).some(t => t.id === reviewedTaskId)
    })
  }

  function computeTriggers({ projectId, targets, reviewTask, criteria, findings, snapshotId, settings, checks }) {
    const reasons = new Set()
    const threshold = SEVERITY_RANK[settings.critic.severeAt] ?? SEVERITY_RANK.high
    if (findings.some(finding => (SEVERITY_RANK[finding.severity] ?? 0) >= threshold)) {
      reasons.add('severe_finding')
    }
    // A failed criterion that the implementer's own trusted receipt claims passed
    // is a substantive contradiction between engineer and verifier.
    const trustedRows = ledger.listEvidence(projectId)
      .filter(row => (targets.some(t => t.id === row.taskId) || row.taskId === reviewTask.id)
        && row.snapshotId === snapshotId
        && evidenceStore.isTrusted(row.id)
        && row.status === 'passed')
    const disputed = criteria.some(criterion => {
      if (criterion.status === 'passed') return false
      const commandIds = [...(checks.commandsById.get(criterion.criterionId) ?? []), ...(criterion.commandIds ?? [])]
      if (commandIds.length === 0) return false
      return trustedRows.some(row => row.commandId !== null && commandIds.includes(row.commandId))
    })
    if (disputed) reasons.add('substantive_dispute')

    const priorFailure = targets.some(t => priorNeedsRevision(projectId, reviewTask.requirementId, t.id))
    if (priorFailure && criteria.some(criterion => criterion.status !== 'passed')) {
      reasons.add('repeat_failure')
    }

    const paths = [...targets.flatMap(t => t.inScope ?? []), ...(reviewTask.inScope ?? [])]
    if (paths.some(path => pathTouches(path, settings.critic.criticalPaths))) {
      reasons.add('critical_rule_changed')
    }
    return [...reasons]
  }

  // Both local archival and PR preparation require the same independent decision.
  function assertRequirementAccepted(projectId, requirementId, snapshotId) {
    const project = ledger.getProject(requireId(projectId))
    if (project === undefined) throw new LedgerError('PROJECT_NOT_FOUND', 'project does not exist')
    const requirementIdValue = requireId(requirementId, 'requirementId')
    const requirement = ledger.getRequirement(projectId, requirementIdValue)
    if (requirement === undefined) throw new LedgerError('REQUIREMENT_NOT_FOUND', 'requirement does not exist')
    if (!['active', 'blocked', 'awaiting_merge', 'completed'].includes(requirement.state)) {
      throw new LedgerError('ACCEPTANCE_BLOCKED', `requirement is ${requirement.state}`)
    }
    const latest = ledger.getLatestSnapshot(projectId, requirementIdValue)
    if (latest === undefined) throw new LedgerError('SNAPSHOT_REQUIRED', 'no product snapshot is recorded')
    if (latest.id !== requireId(snapshotId, 'snapshotId')) {
      throw new LedgerError('VERSION_MISMATCH', 'the snapshot changed; run self-check and review again')
    }
    const tasks = ledger.listTasks(projectId).filter(task => task.requirementId === requirementIdValue)
    const tasksById = new Map(tasks.map(task => [task.id, task]))
    const failuresByTask = new Map()
    if (typeof ledger.listFailures === 'function') {
      for (const failure of ledger.listFailures(projectId)) {
        failuresByTask.set(failure.taskId, failure)
      }
    }
    // C02: Delegate supersede verification to shared obligations.js (filtering strictly by eligibleReplacementKindsFor
    // and comparing verifyCommands via computeVerifyCommandDigest, while also checking uncertain failures & completion).
    const isValidlySuperseded = (task) => {
      if (task.state !== 'cancelled' || !Array.isArray(task.supersededBy) || task.supersededBy.length === 0) return false
      if (failuresByTask.get(task.id)?.uncertain) return false
      const allowedKinds = eligibleReplacementKindsFor(task.kind)
      try {
        const { leaves } = assertSupersedeObligationsCovered({
          sourceTask: task,
          replacementIds: task.supersededBy,
          tasksById,
          errorCode: 'ACCEPTANCE_BLOCKED',
          contextLabel: 'superseded replacements',
        })
        if (!leaves.length || leaves.some((leaf) => leaf.state !== 'completed' || !allowedKinds.includes(leaf.kind))) {
          return false
        }
        // Also ensure no intermediate cancelled node in the supersede chain carries an uncertain failure
        const stack = [...task.supersededBy]
        const visited = new Set([task.id])
        while (stack.length > 0) {
          const curId = stack.pop()
          if (visited.has(curId)) continue
          visited.add(curId)
          if (failuresByTask.get(curId)?.uncertain) return false
          const cur = tasksById.get(curId)
          if (cur?.state === 'cancelled') {
            for (const nextId of cur.supersededBy ?? []) stack.push(nextId)
          }
        }
        return true
      } catch {
        return false
      }
    }
    const requiredTasks = tasks.filter(task => {
      const mandatory = ENGINEERING_KINDS.includes(task.kind)
        || (task.kind === 'verification' && (task.acceptanceCriteria.some(c => c.required !== false)
          || task.verifyCommands.some(c => c.required !== false)))
      if (!mandatory) return false
      return !isValidlySuperseded(task)
    })
    const incomplete = requiredTasks.filter(task => task.state !== 'completed')
    if (incomplete.length > 0) {
      throw new LedgerError('ACCEPTANCE_BLOCKED', `tasks are not completed: ${incomplete.map(task => task.id).join(', ')}`)
    }
    if (!requiredTasks.some(task => ENGINEERING_KINDS.includes(task.kind))) throw new LedgerError('ACCEPTANCE_BLOCKED', 'the requirement has no engineering tasks')
    // S03-01: Every required requirement-level criterion MUST have at least one active
    // covering engineering/verification task, or an explicit formal exclusion decision
    // (required=false + exclusionReason + decisionBasis). Cancelling the last covering
    // task cannot silently erase the requirement obligation.
    const requirementSpecCriteria = Array.isArray(requirement.acceptanceCriteria) ? requirement.acceptanceCriteria : []
    const uncoveredRequiredCriteria = []
    for (let idx = 0; idx < requirementSpecCriteria.length; idx += 1) {
      const rawC = requirementSpecCriteria[idx]
      if (rawC?.required === false) {
        if (!rawC.exclusionReason || !rawC.decisionBasis) {
          throw new LedgerError('ACCEPTANCE_BLOCKED', `excluded criterion '${rawC?.id ?? `ac-${idx + 1}`}' lacks exclusionReason or decisionBasis`)
        }
        continue
      }
      const criterionId = typeof rawC === 'string' ? `ac-${idx + 1}` : (rawC?.id || `ac-${idx + 1}`)
      const reqCmdIds = Array.isArray(rawC?.commandIds) ? rawC.commandIds : []
      const covering = tasks.some((task) => {
        if (task.state === 'cancelled' || task.kind === 'review' || task.kind === 'critic') return false
        const tc = Array.isArray(task.acceptanceCriteria) ? task.acceptanceCriteria : []
        if (tc.some((item) => item?.id === criterionId)) return true
        if (reqCmdIds.length > 0 && Array.isArray(task.verifyCommands) && task.verifyCommands.some((vc) => reqCmdIds.includes(vc.id))) return true
        return false
      })
      if (!covering) uncoveredRequiredCriteria.push(criterionId)
    }
    if (uncoveredRequiredCriteria.length > 0) {
      throw new LedgerError(
        'ACCEPTANCE_BLOCKED',
        `required criterion(s) have no active covering task: ${uncoveredRequiredCriteria.join(', ')}; add a covering task or formally exclude with required=false, exclusionReason, and decisionBasis`,
      )
    }
    const taskIds = new Set(tasks.map(task => task.id))
    const attempts = ledger.listAttempts(projectId)
    // F07 (S08-06 / S10-03 / G2): Block if ANY attempt on the requirement is open OR lacks quiescence proof (even terminal completed/failed/revoked).
    const open = attempts.filter(attempt => taskIds.has(attempt.taskId)
        && (['reserved', 'active', 'stopping', 'recovery_pending'].includes(attempt.state) || attempt.quiescentAt == null))
    if (open.length > 0) {
      const detail = open.map(a => `${a.taskId}:${a.id}(${a.state}${a.quiescentAt == null ? ',unsettled' : ''})`).join(', ')
      throw new LedgerError('RESOURCE_UNRESOLVED', `work is still active or has unsettled attempt(s) lacking quiescence proof: ${detail}`)
    }
    if (typeof ledger.listExecutionActivities === 'function') {
      const openActivities = ledger.listExecutionActivities(projectId, { openOnly: true })
        .filter((act) => taskIds.has(act.taskId))
      if (openActivities.length > 0) {
        const detail = openActivities.map((act) => `${act.taskId}:${act.kind}:${act.id}`).join(', ')
        throw new LedgerError('RESOURCE_UNRESOLVED', `work has unsettled in-flight execution activity: ${detail}`)
      }
    }
    const reviews = ledger.listReviews(projectId, { requirementId: requirementIdValue })
    if (reviews.some(review => review.state === 'critic_pending' || review.state === 'draft' || review.state === 'ready_for_verdict')) {
      throw new LedgerError('ACCEPTANCE_BLOCKED', 'a review is not final')
    }
    const currentAll = reviews.filter(review => review.state === 'final' && review.snapshotId === latest.id)
    const specVersion = requirement.specVersion ?? 1
    const current = currentAll.filter(review =>
      (review.specVersion ?? 1) === specVersion
      && (review.dispatchedSpecVersion ?? review.specVersion ?? 1) === specVersion)
    if (current.filter(r => r.verdict === 'pass').length === 0
      && currentAll.some(r => r.verdict === 'pass'
        && ((r.specVersion ?? 1) !== specVersion || (r.dispatchedSpecVersion ?? r.specVersion ?? 1) !== specVersion))) {
      throw new LedgerError('SPEC_VERSION_STALE', `requirement specification moved to v${specVersion}; re-review against current specVersion`)
    }

    // B01: Validate candidate passing reviews independently. Old passing reviews
    // whose normative set / evidence are stale remain preserved in the ledger as
    // history but MUST NOT permanently block a newer independent adjudication
    // that covers all required targets and criteria.
    const candidatePasses = current.filter(review => review.verdict === 'pass')
    const validPassed = []
    const invalidCandidates = []
    for (const review of candidatePasses) {
      try {
        if (review.criticReasons.length > 0 && review.critic === null) {
          throw new LedgerError('CRITIC_REQUIRED', 'a required critic response is missing')
        }
        const revTask = ledger.getTask(projectId, review.taskId)
        if (!revTask) throw new LedgerError('ACCEPTANCE_BLOCKED', `review task '${review.taskId}' does not exist`)
        const scope = reviewScope(projectId, revTask)
        const { targets: revTargets, allowedTaskIds, checks, required } = scope
        // F01 + I06: Live re-resolution of mounted skills and constitution at requirement acceptance/archive/delivery time.
        assertNormativeRefsMatch(projectId, review.attemptId, review.normativeRefs, { reviewTask: revTask, requiredCriteria: required })
        // C03 + D02: Verify no open blocking findings remain on this passing review.
        assertNoOpenFindingsOnReview(projectId, review, review.dismissedFindings, allowedTaskIds)
        // F04: Re-verify Critic needs_evidence / challenge resolution with same strict condition at requirement level.
        validateAndAssertCriticResolution({
          projectId,
          review,
          rawResolution: review.criticResolution,
          allowedTaskIds,
          checks,
          verdict: 'pass',
          reason: review.reason ?? '',
        })
        assertFindingsClosed({ projectId, requirementId: requirementIdValue, targets: revTargets, review, allReviews: reviews, attempts, reviewSnapshot: latest })
        // F03: Enforce per-target coverage of every required criterion.
        assertRequiredCriteriaCoveredPerTarget(review.criteria, required, checks)
        for (const criterion of review.criteria) {
          if (criterion.status !== 'passed') throw new LedgerError('ACCEPTANCE_BLOCKED', `criterion ${criterion.criterionId} did not pass`)
          assertCriterionEvidence(projectId, criterion, review.snapshotId, allowedTaskIds, checks, {
            requirement,
            reuseProofs: review.evidenceReuseProofs,
          })
        }
        assertTargetCoverage(review.criteria, checks, review.evidenceIds, {
          projectId, snapshotId: review.snapshotId, allowedTaskIds, requirement, reuseProofs: review.evidenceReuseProofs,
        })
        validPassed.push({ review, scope })
      } catch (error) {
        invalidCandidates.push({ review, error })
      }
    }
    const validById = new Map(validPassed.map(entry => [entry.review.id, entry.scope]))
    const passedReviews = validPassed.map(entry => entry.review)
    const coveredTasks = new Set(validPassed.flatMap(entry => entry.scope.targets.map(t => t.id)))
    const missingPassTasks = requiredTasks.filter(task => !coveredTasks.has(task.id))
    const requirementCriteria = (requirement.acceptanceCriteria ?? []).filter(criterion => criterion.required !== false)
    const coveredCriterionIds = new Set(validPassed.flatMap(entry =>
      entry.review.criteria.filter(item => item.status === 'passed').map(item => item.criterionId)))
    const missingRequirementCriteria = requirementCriteria.filter(criterion => !coveredCriterionIds.has(criterion.id))
    if (missingPassTasks.length > 0 || missingRequirementCriteria.length > 0) {
      // Prefer the concrete rejection reason from an invalid candidate that would have covered the gap.
      if (invalidCandidates.length > 0) {
        const reviewTargetsForSelection = (review) => {
          try {
            const reviewTask = ledger.getTask(projectId, review.taskId)
            return reviewTask ? reviewScope(projectId, reviewTask).targets.map(t => t.id) : []
          } catch { return [] }
        }
        const relevant = invalidCandidates.find(({ review }) => {
          const targetIds = reviewTargetsForSelection(review)
          return missingPassTasks.some(task => targetIds.includes(task.id))
            || missingRequirementCriteria.some(criterion => (review.criteria ?? []).some(item => item.criterionId === criterion.id))
        }) ?? (validPassed.length === 0 ? invalidCandidates[0] : null)
        if (relevant) throw relevant.error
      }
      if (missingPassTasks.length > 0) {
        // F16 (E5-3 / S12-04): Explicitly identify both missing independent pass AND specific missing required verifyCommands.
        const latestPassedReceipts = ledger.listEvidence(projectId)
          .filter(ev => ev.snapshotId === latest.id && evidenceStore.isTrusted(ev.id) && ev.status === 'passed')
        const gapNotes = []
        for (const task of missingPassTasks) {
          const needed = requiredCommandsForTarget(task)
          const missingCmds = []
          for (const cmd of needed) {
            const cmdDigest = computeVerifyCommandDigest(cmd)
            const coveredByReceipt = latestPassedReceipts.some((ev) => {
              if (ev.commandId !== cmd.id || ev.commandDigest !== cmdDigest) return false
              if (ev.taskId === task.id) return true
              const evTask = tasksById.get(ev.taskId)
              if (evTask?.kind === 'review') {
                const revDeps = ledger.getTaskDependencies(projectId, evTask.id)
                return revDeps.includes(task.id)
              }
              return false
            })
            if (!coveredByReceipt) missingCmds.push(cmd.id)
          }
          if (missingCmds.length > 0) {
            gapNotes.push(`${task.id} missing required command(s): ${missingCmds.join(', ')}`)
          }
        }
        const baseMsg = `no independent pass for ${missingPassTasks.map(t => t.id).join(', ')}`
        throw new LedgerError(
          'ACCEPTANCE_BLOCKED',
          gapNotes.length > 0 ? `${baseMsg}; missing verification commands: ${gapNotes.join('; ')}` : baseMsg,
        )
      }
      throw new LedgerError('ACCEPTANCE_BLOCKED', `requirement criterion ${missingRequirementCriteria[0].id} is not covered by a passing review`)
    }
    for (const rejected of reviews.filter(r => r.state === 'final' && r.verdict !== 'pass')) {
      const targets = reviewTargets(projectId, ledger.getTask(projectId, rejected.taskId))
      for (const target of targets) {
        const cleared = validPassed.some(({ review, scope }) => {
          const reviewed = scope.targets
          if (!reviewPostdatesPrior(review, rejected) || !reviewed.some(t => t.id === target.id)) return false
          if (rejected.verdict === 'blocked') return true
          // A different snapshot alone does not resolve a request for changes.
          if (rejected.snapshotId === latest.id) return false
          return reviewed.some(fix => fix.kind === 'repair'
            && ledger.getTaskDependencies(projectId, fix.id).includes(target.id)
            && attempts.some(a => a.taskId === fix.id && a.state === 'completed'
              && repairAttemptPrecedesReview({ prior: rejected, attempt: a, snap: latest, review })))
        })
        if (!cleared) throw new LedgerError('ACCEPTANCE_BLOCKED', `${target.id} has unresolved ${rejected.verdict}`)
      }
    }
    return {
      requirementId, snapshotId, specVersion,
      reviewIds: passedReviews.map(review => review.id),
      evidenceIds: [...new Set(validPassed.flatMap(({ review }) => review.criteria.flatMap(item => item.evidenceIds ?? [])))],
      taskIds: requiredTasks.map(task => task.id),
      resolvedFindingIds: [...new Set(passedReviews.flatMap(review => review.resolvedFindingIds ?? []))],
      normativeRefs: passedReviews.flatMap(review => review.normativeRefs ?? []),
    }
  }

  return {
    /**
     * A reviewer drafts criteria against the current snapshot. The draft is not a
     * verdict: it is classified for Critic and can be challenged or agreed with.
     */
    submitDraft(actor, input) {
      requiredObject(input, 'review draft')
      const projectId = requireId(input.projectId)
      const taskId = requireId(input.taskId)
      const snapshotId = requireId(input.snapshotId, 'snapshotId')
      const { member, attemptId } = actorMember(actor, projectId, 'reviewer')
      const task = ledger.getTask(projectId, taskId)
      if (task === undefined) throw new LedgerError('TASK_NOT_FOUND', 'review task does not exist')
      if (task.kind !== 'review') throw new LedgerError('INVALID_STATE', 'only a review task can submit a review draft')
      const attempt = ledger.getAttempt(projectId, attemptId)
      if (attempt.state !== 'active' || task.currentAttemptId !== attemptId || attempt.memberId !== member.id) {
        throw new LedgerError('STALE_ATTEMPT', 'review draft requires the current active review attempt')
      }
      const { targets, allowedTaskIds, required, checks } = reviewScope(projectId, task)
      assertIndependent(projectId, task.requirementId, { memberId: member.id, sessionId: member.sessionId }, attempt)
      const latest = currentSnapshot(projectId, task.requirementId, snapshotId)
      const requirement = ledger.getRequirement(projectId, task.requirementId)
      const settings = ledger.getSettings(projectId)
      const criteria = Array.isArray(input.criteria) ? input.criteria : []
      const evidenceReuseProofs = Array.isArray(input.evidenceReuseProofs) ? input.evidenceReuseProofs : []
      if (input.evidenceReuseProofs !== undefined && !Array.isArray(input.evidenceReuseProofs)) {
        throw new LedgerError('INVALID_INPUT', 'evidenceReuseProofs must be an array')
      }
      assertRequiredCriteriaCoveredPerTarget(criteria, required, checks)
      if (required.length === 0 && criteria.length === 0) {
        throw new LedgerError('ACCEPTANCE_BLOCKED', 'a review draft must state at least one criterion')
      }
      for (const criterion of criteria) {
        requiredObject(criterion, 'criterion')
        if (!CRITERION_STATUSES.includes(criterion.status)) {
          throw new LedgerError('INVALID_INPUT', 'criterion status must be passed|failed|not_run|unknown')
        }
        if (criterion.status === 'passed') {
          assertCriterionEvidence(projectId, criterion, snapshotId, allowedTaskIds, checks, {
            requirement,
            reuseProofs: evidenceReuseProofs,
          })
        } else {
          validateEvidenceList(projectId, criterion.evidenceIds ?? [], snapshotId, allowedTaskIds)
        }
      }
      if (criteria.every(c => c.status === 'passed')) {
        assertTargetCoverage(criteria, checks, input.evidenceIds ?? [], {
          projectId, snapshotId, allowedTaskIds, requirement, reuseProofs: evidenceReuseProofs,
        })
      }
      validateEvidenceList(projectId, input.evidenceIds ?? [], snapshotId, allowedTaskIds)
      const rawFindings = Array.isArray(input.findings) ? input.findings : []
      for (const finding of rawFindings) {
        requiredObject(finding, 'finding')
        if (!FINDING_SEVERITIES.includes(finding.severity)) throw new LedgerError('INVALID_INPUT', 'finding severity is invalid')
      }
      if (input.resolvedFindingIds !== undefined && !Array.isArray(input.resolvedFindingIds)) {
        throw new LedgerError('INVALID_INPUT', 'resolvedFindingIds must be an array')
      }
      if (input.normativeRefs !== undefined && !Array.isArray(input.normativeRefs)) {
        throw new LedgerError('INVALID_INPUT', 'normativeRefs must be an array')
      }
      const submittedNormativeRefs = Array.isArray(input.normativeRefs) ? input.normativeRefs : []
      // F01 + I06: Verify normativeRefs against live mounted skills/constitution AND full 64-hex SHA-256.
      assertNormativeRefsMatch(projectId, attemptId, submittedNormativeRefs, { reviewTask: task, requiredCriteria: required })
      const resolvedFindingIds = input.resolvedFindingIds ?? []
      if (resolvedFindingIds.length > 0) {
        const seenResolved = new Set()
        const knownFindingIds = new Set(ledger.listReviews(projectId, { requirementId: task.requirementId })
          .filter(r => r.state === 'final')
          .flatMap(r => allReviewFindings(r).map(f => f.id)))
        for (const fid of resolvedFindingIds) {
          if (typeof fid !== 'string' || fid.trim().length === 0) {
            throw new LedgerError('INVALID_INPUT', 'resolvedFindingIds entries must be non-empty strings')
          }
          // F11 (S09-02): Reject duplicate resolvedFindingIds before creating a Set instead of silently deduping.
          if (seenResolved.has(fid)) {
            throw new LedgerError('INVALID_INPUT', `resolvedFindingIds contains duplicate finding id '${fid}'`)
          }
          seenResolved.add(fid)
          if (!knownFindingIds.has(fid)) {
            throw new LedgerError('INVALID_INPUT', `resolvedFindingIds references unknown finding '${fid}'`)
          }
        }
      }
      const criticReasons = computeTriggers({
        projectId, targets, reviewTask: task, criteria, findings: rawFindings, snapshotId, settings, checks,
      })
      const recorded = ledger.recordReviewDraft({
        projectId,
        expectedRevision: revisionOf(projectId),
        taskId,
        attemptId,
        snapshotId,
        criteria: criteria.map(criterion => ({
          criterionId: criterion.criterionId,
          ...(criterion.targetTaskId !== undefined && criterion.targetTaskId !== null ? { targetTaskId: criterion.targetTaskId } : {}),
          status: criterion.status,
          evidenceIds: criterion.evidenceIds ?? [],
          reason: criterion.reason ?? null,
          ...(criterion.businessBasis !== undefined ? { businessBasis: criterion.businessBasis } : {}),
          ...(criterion.normativeCheck !== undefined ? { normativeCheck: criterion.normativeCheck } : {}),
          commandIds: criterion.commandIds ?? [],
        })),
        findings: rawFindings,
        resolvedFindingIds,
        normativeRefs: Array.isArray(input.normativeRefs) ? input.normativeRefs : [],
        evidenceReuseProofs,
        evidenceIds: input.evidenceIds ?? [],
      })
      if (criticReasons.length > 0) {
        const pending = ledger.markReviewCriticPending({
          projectId,
          expectedRevision: revisionOf(projectId),
          draftId: recorded.review.id,
          reasonCodes: criticReasons,
        })
        return {
          review: pending.review,
          snapshot: latest,
          critic: { required: true, reasons: criticReasons, criticTaskId: pending.criticTaskId },
        }
      }
      const ready = ledger.markReviewReadyForVerdict({
        projectId,
        expectedRevision: revisionOf(projectId),
        draftId: recorded.review.id,
      })
      return { review: ready.review, snapshot: latest, critic: { required: false, reasons: [], criticTaskId: null } }
    },

    /**
     * A real user (or the captain, with an explicitly recorded reason code) asks
     * for an independent critique. `user_requested` is reserved for the real user.
     */
    decideCritic(actor, input) {
      requiredObject(input, 'critic decision')
      const projectId = requireId(input.projectId)
      const draftId = requireId(input.draftId)
      const review = ledger.getReview(projectId, draftId)
      if (review === undefined) throw new LedgerError('REVIEW_NOT_FOUND', 'review draft does not exist')
      const reasons = input.reasonCodes ?? ['user_requested']
      if (!Array.isArray(reasons) || reasons.length === 0) throw new LedgerError('INVALID_INPUT', 'reasonCodes must be non-empty')
      reasons.forEach(reason => {
        if (!CRITIC_TRIGGERS.includes(reason)) throw new LedgerError('INVALID_INPUT', 'unknown critic reason code')
        if (reason === 'user_requested' && actor?.kind !== 'user') {
          throw new LedgerError('FORBIDDEN', 'only the real user may request a critic under user_requested')
        }
      })
      if (actor?.kind === 'member') {
        const member = ledger.getMember(projectId, requireId(actor.memberId, 'memberId'))
        if (member?.role !== 'captain') throw new LedgerError('FORBIDDEN', 'only the captain or user may request a critic')
      } else if (actor?.kind !== 'user') {
        throw new LedgerError('UNAUTHENTICATED', 'critic requests require a real user or captain actor')
      }
      const pending = ledger.markReviewCriticPending({
        projectId,
        expectedRevision: revisionOf(projectId),
        draftId,
        reasonCodes: reasons,
      })
      return { review: pending.review, critic: { required: true, reasons, criticTaskId: pending.criticTaskId } }
    },

    submitCritic(actor, input) {
      requiredObject(input, 'critic result')
      const projectId = requireId(input.projectId)
      const draftId = requireId(input.draftId)
      const position = input.position
      if (!CRITIC_POSITIONS.includes(position)) throw new LedgerError('INVALID_INPUT', 'critic position must be agree|challenge|needs_evidence')
      const { member, attemptId } = actorMember(actor, projectId, 'critic')
      const review = ledger.getReview(projectId, draftId)
      if (review === undefined) throw new LedgerError('REVIEW_NOT_FOUND', 'review draft does not exist')
      if (review.state !== 'critic_pending') throw new LedgerError('INVALID_STATE', 'review is not awaiting a critic')
      const criticTask = ledger.getTask(projectId, `critic-${draftId}`)
      if (criticTask === undefined || criticTask.subjectReviewId !== draftId) {
        throw new LedgerError('INVALID_STATE', 'critic task is missing for this draft')
      }
      const attempt = ledger.getAttempt(projectId, attemptId)
      if (attempt.state !== 'active' || criticTask.currentAttemptId !== attemptId || attempt.memberId !== member.id) {
        throw new LedgerError('STALE_ATTEMPT', 'critic result requires the current active critic attempt')
      }
      if (attempt.taskId !== criticTask.id) throw new LedgerError('INVALID_INPUT', 'attempt does not belong to the critic task')
      assertCriticIndependent(projectId, review.requirementId, { memberId: member.id, sessionId: member.sessionId }, attempt, review)
      const { allowedTaskIds } = reviewScope(projectId, ledger.getTask(projectId, review.taskId))
      validateEvidenceList(projectId, input.evidenceIds ?? [], review.snapshotId, allowedTaskIds)
      const recorded = ledger.recordCriticResult({
        projectId,
        expectedRevision: revisionOf(projectId),
        draftId,
        attemptId,
        critic: {
          position,
          findings: input.findings ?? [],
          evidenceIds: input.evidenceIds ?? [],
          notes: input.notes ?? null,
        },
      })
      return { review: recorded.review }
    },

    finalize(actor, input) {
      requiredObject(input, 'review verdict')
      const projectId = requireId(input.projectId)
      const draftId = requireId(input.draftId)
      const verdict = input.verdict
      if (!REVIEW_VERDICTS.includes(verdict)) throw new LedgerError('INVALID_INPUT', 'verdict must be pass|needs_revision|blocked')
      const { member, attemptId } = actorMember(actor, projectId, 'reviewer')
      const review = ledger.getReview(projectId, draftId)
      if (review === undefined) throw new LedgerError('REVIEW_NOT_FOUND', 'review draft does not exist')
      if (review.reviewerId !== member.id) throw new LedgerError('FORBIDDEN', 'only the original reviewer may finalize this draft')
      if (review.attemptId !== attemptId) throw new LedgerError('STALE_ATTEMPT', 'the reviewer attempt is no longer current')
      if (review.state === 'draft') throw new LedgerError('EVIDENCE_REQUIRED', 'the draft has not been classified for verdict')
      if (review.state === 'critic_pending') throw new LedgerError('CRITIC_REQUIRED', 'the requested critic has not submitted its position')
      if (review.state !== 'ready_for_verdict') throw new LedgerError('INVALID_STATE', 'review is already final')
      if (verdict !== 'blocked') {
        currentSnapshot(projectId, review.requirementId, review.snapshotId)
        const currentRequirement = ledger.getRequirement(projectId, review.requirementId)
        const currentSpecVersion = currentRequirement?.specVersion ?? 1
        const boundSpecVersion = review.dispatchedSpecVersion ?? review.specVersion ?? 1
        if (verdict === 'pass' && currentRequirement && ((review.specVersion ?? 1) !== currentSpecVersion || boundSpecVersion !== currentSpecVersion)) {
          throw new LedgerError('SPEC_VERSION_STALE', `requirement specification moved to v${currentSpecVersion}; re-review against current specVersion`)
        }
      }
      const reviewTask = ledger.getTask(projectId, review.taskId)
      const currentRequirement = ledger.getRequirement(projectId, review.requirementId)
      const { targets: reviewTargetList, allowedTaskIds, required, checks } = reviewScope(projectId, reviewTask)
      const reason = typeof input.reason === 'string' ? input.reason : ''
      let validatedDismissed = []
      let validatedCriticResolution = null
      if (verdict === 'pass') {
        // F01: Re-read current mounted normative files at finalize time; drift or missing invalidates pass!
        assertNormativeRefsMatch(projectId, review.attemptId, review.normativeRefs, { reviewTask, requiredCriteria: required })
        validatedDismissed = assertNoOpenFindingsOnReview(projectId, review, input.dismissedFindings, allowedTaskIds)
        validatedCriticResolution = validateAndAssertCriticResolution({
          projectId,
          review,
          rawResolution: input.criticResolution,
          allowedTaskIds,
          checks,
          verdict,
          reason,
        })
        assertFindingsClosed({
          projectId,
          requirementId: review.requirementId,
          targets: reviewTargetList,
          review,
          attempts: ledger.listAttempts(projectId),
        })
        assertRequiredCriteriaCoveredPerTarget(review.criteria, required, checks)
      } else {
        validatedCriticResolution = validateAndAssertCriticResolution({
          projectId,
          review,
          rawResolution: input.criticResolution,
          allowedTaskIds,
          checks,
          verdict,
          reason,
        })
      }
      const reasons = []
      for (const criterion of review.criteria) {
        if (criterion.status !== 'passed') reasons.push(`criterion ${criterion.criterionId} is ${criterion.status}`)
        if (criterion.status === 'passed' && verdict === 'pass') {
          assertCriterionEvidence(projectId, criterion, review.snapshotId, allowedTaskIds, checks, {
            requirement: currentRequirement,
            reuseProofs: review.evidenceReuseProofs,
          })
        } else {
          // Incomplete legacy drafts can still be returned for repair.
          validateEvidenceList(projectId, criterion.evidenceIds ?? [], review.snapshotId, allowedTaskIds)
        }
      }
      for (const criterion of required) {
        const recorded = review.criteria.find(item => item.criterionId === criterion.id)
        if (recorded === undefined) reasons.push(`required criterion ${criterion.id} was not reviewed`)
      }
      validateEvidenceList(projectId, input.evidenceIds ?? [], review.snapshotId, allowedTaskIds)
      if (verdict === 'pass') {
        assertTargetCoverage(review.criteria, checks, input.evidenceIds ?? review.evidenceIds, {
          projectId,
          snapshotId: review.snapshotId,
          allowedTaskIds,
          requirement: currentRequirement,
          reuseProofs: review.evidenceReuseProofs,
        })
      }
      if (verdict === 'pass' && reasons.length > 0) {
        throw new LedgerError('ACCEPTANCE_BLOCKED', `review cannot pass: ${reasons.join('; ')}`)
      }
      const decided = ledger.commitReviewDecision({
        projectId,
        expectedRevision: revisionOf(projectId),
        draftId,
        verdict,
        snapshotId: review.snapshotId,
        evidenceIds: input.evidenceIds ?? review.evidenceIds,
        dismissedFindings: validatedDismissed,
        criticResolution: validatedCriticResolution,
        reason,
      })
      return { review: decided.review }
    },

    assertRequirementAccepted,

    /**
     * I11: Backend-authoritative projection of requirement & per-criterion acceptance status.
     * Uses the exact same snapshot, specVersion, commandDigest, finding-closure, and normativeRef
     * rules as assertRequirementAccepted so UI panels never invent optimistic acceptance status.
     */
    projectRequirementAcceptance(projectId, requirementId) {
      const pid = requireId(projectId, 'projectId')
      const rid = requireId(requirementId, 'requirementId')
      const requirement = ledger.getRequirement(pid, rid)
      if (!requirement) return null
      const latest = ledger.getLatestSnapshot(pid, rid) ?? null
      const specVersion = requirement.specVersion ?? 1
      const tasks = ledger.listTasks(pid).filter((t) => t.requirementId === rid)
      const reviews = ledger.listReviews(pid, { requirementId: rid })
      const attempts = ledger.listAttempts(pid)
      const evidenceRows = ledger.listEvidence(pid)
      const evidenceById = new Map(evidenceRows.map((e) => [e.id, e]))

      let accepted = false
      let blockerCode = null
      let blockerMessage = null
      if (!latest) {
        blockerCode = 'SNAPSHOT_REQUIRED'
        blockerMessage = 'no product snapshot is recorded'
      } else {
        try {
          assertRequirementAccepted(pid, rid, latest.id)
          accepted = true
        } catch (err) {
          blockerCode = err instanceof LedgerError ? err.code : 'ACCEPTANCE_BLOCKED'
          blockerMessage = err instanceof Error ? err.message : String(err)
        }
      }

      // Identify valid current-snapshot & current-specVersion passing reviews (passing C03/C05/C06/I05/I06)
      const validPassingReviews = []
      const latestReviewsById = new Map()
      if (latest) {
        for (const rev of reviews) {
          if (rev.state !== 'final' || rev.verdict !== 'pass') continue
          if (rev.snapshotId !== latest.id) continue
          if ((rev.specVersion ?? 1) !== specVersion || (rev.dispatchedSpecVersion ?? rev.specVersion ?? 1) !== specVersion) continue
          if (rev.criticReasons.length > 0 && rev.critic === null) continue
          if (rev.critic !== null && ['challenge', 'needs_evidence'].includes(rev.critic.position) && (!rev.reason || rev.reason.trim().length === 0)) continue
          try {
            const revTask = ledger.getTask(pid, rev.taskId)
            if (!revTask) continue
            const scope = reviewScope(pid, revTask)
            assertNormativeRefsMatch(pid, rev.attemptId, rev.normativeRefs, { reviewTask: revTask, requiredCriteria: scope.required })
            assertNoOpenFindingsOnReview(pid, rev, rev.dismissedFindings, scope.allowedTaskIds)
            validateAndAssertCriticResolution({
              projectId: pid,
              review: rev,
              rawResolution: rev.criticResolution,
              allowedTaskIds: scope.allowedTaskIds,
              checks: scope.checks,
              verdict: 'pass',
              reason: rev.reason ?? '',
            })
            assertFindingsClosed({ projectId: pid, requirementId: rid, targets: scope.targets, review: rev, allReviews: reviews, attempts, reviewSnapshot: latest })
            assertRequiredCriteriaCoveredPerTarget(rev.criteria, scope.required, scope.checks)
            // Check no later non-pass final review overrides any target of this review on latest snapshot
            const overridden = reviews.some((other) => {
              if (other.id === rev.id || other.state !== 'final' || other.verdict === 'pass') return false
              if (!reviewPostdatesPrior(other, rev)) return false
              try {
                const otherTargets = reviewTargets(pid, ledger.getTask(pid, other.taskId))
                return otherTargets.some((ot) => scope.targets.some((st) => st.id === ot.id))
              } catch {
                return false
              }
            })
            if (overridden) continue
            validPassingReviews.push({ review: rev, scope })
            latestReviewsById.set(rev.id, { review: rev, scope })
          } catch {
            // Invalid passing review cannot certify criteria
          }
        }
      }

      const rawCriteria = Array.isArray(requirement.acceptanceCriteria) ? requirement.acceptanceCriteria : []
      const criteria = []
      const criteriaById = {}
      for (let idx = 0; idx < rawCriteria.length; idx += 1) {
        const rawC = rawCriteria[idx]
        const criterionId = typeof rawC === 'string' ? `ac-${idx + 1}` : (rawC?.id || `ac-${idx + 1}`)
        const required = rawC?.required !== false
        const excluded = !required && Boolean(rawC?.exclusionReason) && Boolean(rawC?.decisionBasis)
        const reqCmdIds = Array.isArray(rawC?.commandIds) ? rawC.commandIds : []
        const matchesCriterion = (t) => {
          const tc = Array.isArray(t.acceptanceCriteria) ? t.acceptanceCriteria : []
          if (tc.some((item) => item?.id === criterionId)) return true
          if (reqCmdIds.length > 0 && Array.isArray(t.verifyCommands) && t.verifyCommands.some((vc) => reqCmdIds.includes(vc.id))) return true
          return false
        }
        const owningTasks = tasks.filter((t) => {
          if (t.state === 'cancelled' || t.kind === 'review' || t.kind === 'critic') return false
          return matchesCriterion(t)
        })
        const cancelledCoveringTaskIds = tasks
          .filter((t) => t.state === 'cancelled' && t.kind !== 'review' && t.kind !== 'critic' && matchesCriterion(t))
          .map((t) => t.id)
        const uncovered = required && owningTasks.length === 0
        if (excluded) {
          const entry = {
            criterionId,
            status: 'excluded',
            required: false,
            excluded: true,
            exclusionReason: rawC.exclusionReason ?? null,
            decisionBasis: rawC.decisionBasis ?? null,
            snapshotId: latest?.id ?? null,
            specVersion,
            reviewId: null,
            blockerReason: null,
            evidenceIds: [],
            coveringTaskIds: [],
            cancelledCoveringTaskIds,
            uncovered: false,
          }
          criteria.push(entry)
          criteriaById[criterionId] = entry
          continue
        }
        const effectiveTasks = owningTasks.length > 0
          ? owningTasks
          : tasks.filter((t) => t.state !== 'cancelled' && t.kind !== 'review' && t.kind !== 'critic')

        // Check if any valid passing review on the current snapshot & specVersion explicitly certified this criterion
        let acceptedReview = null
        let acceptedCriterion = null
        for (const entry of validPassingReviews) {
          const critEntries = (entry.review.criteria ?? []).filter((c) => c.criterionId === criterionId && c.status === 'passed')
          if (critEntries.length === 0) continue
          try {
            for (const crit of critEntries) {
              assertCriterionEvidence(pid, crit, latest.id, entry.scope.allowedTaskIds, entry.scope.checks, {
                requirement,
                reuseProofs: entry.review.evidenceReuseProofs,
              })
            }
            acceptedReview = entry.review
            acceptedCriterion = critEntries[0]
            break
          } catch {
            // Evidence or adjudication insufficient for this criterion
          }
        }

        // Check if latest final review for this criterion requested revision
        const latestRejectingReview = [...reviews].reverse().find((r) => {
          if (r.state !== 'final' || r.verdict !== 'needs_revision') return false
          const crit = (r.criteria ?? []).find((c) => c.criterionId === criterionId)
          return crit !== undefined && crit.status !== 'passed'
        }) ?? null

        // Check current-snapshot trusted passed evidence on owning tasks.
        // B02: stale receipts (changed inputs/environment/spec/normative set without
        // an applicable proof) are historical only and must not project as verified.
        const projectionChecks = { targets: tasks, reviewTask: null }
        const currentPassedReceipts = latest
          ? evidenceRows.filter((ev) => {
              if (!(ev.snapshotId === latest.id
                && ev.status === 'passed'
                && effectiveTasks.some((t) => t.id === ev.taskId)
                && evidenceStore.isTrusted(ev.id))) return false
              const ownerTask = tasks.find((t) => t.id === ev.taskId) ?? effectiveTasks[0] ?? null
              const checksForReceipt = {
                ...projectionChecks,
                reviewTask: tasks.find((t) => t.id === ev.taskId && t.kind === 'review') ?? null,
              }
              try {
                assertEvidenceReuseAllowed({
                  projectId: pid,
                  requirement,
                  snapshotId: latest.id,
                  row: ev,
                  ownerTarget: ownerTask,
                  criterionId: null,
                  checks: checksForReceipt,
                  reuseProofs: [],
                })
                return true
              } catch {
                return false
              }
            })
          : []
        const allTasksDone = effectiveTasks.length > 0 && effectiveTasks.every((t) => t.state === 'completed')

        let status = 'pending'
        let blockerReason = null
        let reviewId = null
        let evidenceIds = currentPassedReceipts.map((e) => e.id)

        if (acceptedReview && acceptedCriterion) {
          status = 'accepted'
          reviewId = acceptedReview.id
          evidenceIds = [...new Set([...(acceptedCriterion.evidenceIds ?? []), ...evidenceIds])]
        } else if (latestRejectingReview && (!acceptedReview || reviewPostdatesPrior(latestRejectingReview, acceptedReview))) {
          status = 'needs_revision'
          reviewId = latestRejectingReview.id
          blockerReason = latestRejectingReview.reason || 'needs_revision'
        } else if (currentPassedReceipts.length > 0 && allTasksDone) {
          status = 'verified'
          blockerReason = latest ? 'awaiting_independent_review' : 'snapshot_required'
        } else if (effectiveTasks.some((t) => ['running', 'dispatching'].includes(t.state))) {
          status = 'running'
        } else if (effectiveTasks.some((t) => ['failed', 'blocked', 'recovery_pending'].includes(t.state))) {
          status = 'blocked'
          blockerReason = 'task_blocked_or_failed'
        } else if (reviews.some((r) => r.state === 'final' && r.verdict === 'pass' && (r.criteria ?? []).some((c) => c.criterionId === criterionId && c.status === 'passed'))) {
          // A prior pass exists, but on a stale snapshot or stale specVersion!
          status = 'pending'
          blockerReason = 'stale_snapshot_or_spec'
        }
        if (uncovered) {
          if (status === 'accepted' || status === 'verified') status = 'pending'
          if (status !== 'needs_revision') blockerReason = 'NO_COVERING_TASK'
        }

        const entry = {
          criterionId,
          status,
          required,
          excluded: false,
          exclusionReason: null,
          decisionBasis: null,
          snapshotId: latest?.id ?? null,
          specVersion,
          reviewId,
          blockerReason,
          evidenceIds: evidenceIds.filter((id) => evidenceById.has(id)),
          coveringTaskIds: owningTasks.map((t) => t.id),
          cancelledCoveringTaskIds,
          uncovered,
        }
        criteria.push(entry)
        criteriaById[criterionId] = entry
      }

      return {
        requirementId: rid,
        specVersion,
        latestSnapshotId: latest?.id ?? null,
        accepted,
        blockerCode,
        blockerMessage,
        criteria,
        criteriaById,
      }
    },

    projectProjectAcceptance(projectId) {
      const pid = requireId(projectId, 'projectId')
      const out = {}
      for (const req of ledger.listRequirements(pid)) {
        out[req.id] = this.projectRequirementAcceptance(pid, req.id)
      }
      return out
    },

    assertPrEligible(projectId, requirementId, snapshotId) {
      const accepted = assertRequirementAccepted(projectId, requirementId, snapshotId)
      if (!['active', 'blocked'].includes(ledger.getRequirement(projectId, requirementId).state)) {
        throw new LedgerError('ACCEPTANCE_BLOCKED', 'requirement is already submitted or completed')
      }
      const project = ledger.getProject(projectId)
      const taskIds = new Set(ledger.listTasks(projectId).filter(t => t.requirementId === requirementId).map(t => t.id))
      const audits = ledger.listWorkspaceAudits(projectId)
        .filter(audit => audit.requirementId === requirementId && audit.snapshotId === snapshotId)
      const latestAudit = audits.at(-1)
      if (latestAudit === undefined) throw new LedgerError('WORKSPACE_AUDIT_REQUIRED', 'the workspace difference has not been audited')
      if (latestAudit.status !== 'passed') throw new LedgerError('WORKSPACE_MIXED', 'the workspace audit blocked this requirement')
      const capabilities = project.authorization?.capabilities ?? []
      for (const capability of ['workspace_write', 'github_push', 'github_pr']) {
        if (!capabilities.includes(capability)) {
          throw new LedgerError('AUTHORIZATION_REQUIRED', `project authorization is missing ${capability}`)
        }
      }
      const uncertainFailure = ledger.listFailures(projectId)
        .some(failure => failure.uncertain && taskIds.has(failure.taskId))
      if (uncertainFailure) throw new LedgerError('EXTERNAL_UNCERTAIN', 'an external side effect is still unknown')
      return { ...accepted, eligible: true, workspaceAuditId: latestAudit.id }
    },

    verifyQualityTaskEvidence({ projectId, task, evidenceIds }) {
      const pid = requireId(projectId, 'projectId')
      if (!task || !['verification', 'integration'].includes(task.kind)) {
        throw new LedgerError('INVALID_STATE', 'quality evidence check applies only to verification or integration tasks')
      }
      if (!Array.isArray(evidenceIds) || evidenceIds.length === 0) {
        throw new LedgerError('EVIDENCE_REQUIRED', `${task.kind} task requires at least one trusted passed verification receipt`)
      }
      const latest = ledger.getLatestSnapshot(pid, task.requirementId)
      const deps = ledger.getTaskDependencies(pid, task.id)
      const allowedTaskIds = [task.id, ...deps]
      const verified = []
      for (const rawId of evidenceIds) {
        const evId = requireId(rawId, 'evidenceId')
        if (!evidenceStore.isTrusted(evId)) {
          throw new LedgerError('EVIDENCE_UNTRUSTED', 'evidence was not produced by a host-verified receipt')
        }
        const evidence = evidenceStore.get(evId)
        if (evidence === null || evidence === undefined) {
          throw new LedgerError('EVIDENCE_NOT_FOUND', 'evidence does not exist')
        }
        if (evidence.projectId !== pid) {
          throw new LedgerError('EVIDENCE_MISMATCH', 'evidence belongs to another project')
        }
        if (!allowedTaskIds.includes(evidence.taskId)) {
          throw new LedgerError('EVIDENCE_MISMATCH', 'evidence does not belong to this task or its prerequisite tasks')
        }
        if (latest !== undefined && evidence.snapshotId !== latest.id) {
          throw new LedgerError('VERSION_MISMATCH', 'evidence was captured for another product snapshot')
        }
        if (evidence.source !== 'host_tool' && evidence.source !== 'host_runtime') {
          throw new LedgerError('EVIDENCE_UNTRUSTED', 'a user/member statement is not independently executed evidence')
        }
        if (evidence.status !== 'passed') {
          throw new LedgerError('EVIDENCE_REQUIRED', `evidence ${evId} has status '${evidence.status}', not 'passed'`)
        }
        if (evidence.commandId) {
          const ownerTask = evidence.taskId === task.id ? task : ledger.getTask(pid, evidence.taskId)
          const declared = ownerTask?.verifyCommands?.find(c => c.id === evidence.commandId)
          if (!declared || typeof evidence.commandDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(evidence.commandDigest)
            || computeVerifyCommandDigest(declared) !== evidence.commandDigest) {
            throw new LedgerError('EVIDENCE_REQUIRED', `evidence ${evId} commandDigest is missing or does not match declared verifyCommand '${evidence.commandId}'`)
          }
        }
        verified.push(evidence)
      }
      return verified
    },
  }
}
