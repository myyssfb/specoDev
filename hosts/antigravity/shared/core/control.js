import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'

import {
  CONTRACT_VERSION,
  DRAFT_DIGEST_VERSION,
  START_STATES,
  LedgerError,
  OPEN_ATTEMPT_STATES,
  REVIEW_STATES,
  assertAction,
  isPlainObject,
  requireId,
  sha256,
  stableStringify,
  validateSessionDraftInput,
  validateSessionStart,
  validateSnapshot,
} from './contracts.js'
import { redactSensitiveObject, redactSensitiveText } from '../host/evidence.js'

const USER_ONLY = new Set([
  'project.create', 'project.authorize', 'project.start', 'project.resume', 'project.pause', 'project.stop',
  'project.settings', 'project.export', 'pr.feedback.decide', 'pr.merge.notice',
])
const USER_OR_CAPTAIN = new Set([
  'project.update', 'requirement.add', 'requirement.update', 'plan.save', 'task.add', 'task.edit', 'task.retry', 'task.supersede', 'task.reassign',
  'review.critic.request', 'pr.prepare', 'pr.feedback.refresh',
])
const CAPTAIN_ONLY = new Set(['task.dispatch', 'team.policy.get', 'team.scale', 'team.retire'])
const MEMBER_ACTIONS = new Set([
  'task.restate', 'task.result', 'message.handled', 'handoff.receive', 'handoff.handled',
  'review.draft', 'critic.submit', 'review.finalize', 'verification.run',
])
const RETRYABLE_CODES = new Set([
  'REVISION_CONFLICT', 'LEDGER_BUSY', 'MEMBER_BUSY', 'REQUIREMENT_BUSY', 'FILE_BUSY', 'RESOURCE_BUSY',
  'DEPENDENCY_BLOCKED', 'HOST_UNSUPPORTED', 'DISPATCH_UNCERTAIN', 'EXTERNAL_UNCERTAIN', 'QUEUE_BACKPRESSURE',
  'RECOVERY_UNSETTLED', 'RESUME_REQUIRED', 'MODEL_UNAVAILABLE',
])

function sanitizeBlockerForResponse(blocker) {
  if (!isPlainObject(blocker)) return null
  const scrub = (value) => {
    if (typeof value === 'string') {
      return redactSensitiveText(value)
        .replace(/[A-Za-z]:[\\/][^\s"',;}\]]*/gu, '<workspace>')
        .replace(/\\\\[^\s"',;}\]]*/gu, '<workspace>')
    }
    if (Array.isArray(value)) return value.map(scrub)
    if (isPlainObject(value)) {
      const out = {}
      for (const [k, v] of Object.entries(value)) out[k] = scrub(v)
      return out
    }
    return value
  }
  return scrub(redactSensitiveObject(blocker))
}

function projectView(project) {
  return {
    id: project.id,
    name: project.name,
    workspace: project.workspace,
    goal: project.goal,
    state: project.state,
    revision: project.revision,
    runId: project.runId ?? null,
    activeRequirementId: project.activeRequirementId ?? null,
    authorization: {
      capabilities: project.authorization?.capabilities ?? [],
      sourceRef: project.authorization?.sourceRef ?? null,
      authorizedAt: project.authorization?.authorizedAt ?? null,
    },
    settings: project.settings,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
  }
}

function requirementView(requirement) {
  return {
    id: requirement.id,
    projectId: requirement.projectId,
    title: requirement.title,
    sourceRefs: requirement.sourceRefs,
    acceptanceCriteria: requirement.acceptanceCriteria,
    dependencies: requirement.dependencies,
    state: requirement.state,
    specVersion: requirement.specVersion ?? 1,
    prId: requirement.pr?.id ?? null,
  }
}

function taskView(task) {
  return {
    id: task.id,
    projectId: task.projectId,
    requirementId: task.requirementId,
    title: task.title,
    kind: task.kind,
    state: task.state,
    dependencies: [],
    inScope: task.inScope,
    skills: Array.isArray(task.skills) ? task.skills : [],
    addressesFindingIds: Array.isArray(task.addressesFindingIds) ? task.addressesFindingIds : [],
    acceptanceCriteria: task.acceptanceCriteria,
    verifyCommands: task.verifyCommands,
    currentAttemptId: task.currentAttemptId ?? null,
    memberId: task.memberId ?? null,
    result: task.result,
    blockers: task.blockers,
    supersededBy: Array.isArray(task.supersededBy) ? task.supersededBy : [],
    supersededReason: task.supersededReason ?? null,
  }
}

function attemptView(attempt) {
  return {
    id: attempt.id,
    taskId: attempt.taskId,
    memberId: attempt.memberId,
    sessionId: attempt.sessionId ?? null,
    runId: attempt.runId,
    generation: attempt.generation,
    state: attempt.state,
    startedAt: attempt.startedAt,
    endedAt: attempt.endedAt ?? null,
    quiescentAt: attempt.quiescentAt ?? null,
    restatement: attempt.restatement,
  }
}

/**
 * The single business facade used by authenticated HTTP routes and host tools.
 * Identity arrives out of band as an `Actor`; payload identity/permission fields
 * are rejected by the contract validator. The control layer never lets a model
 * choose its own role, memberId, user approval or trusted evidence.
 */
export function createControl({ ledger, scheduler, acceptance, host, github, workspace, workspaceRoot = null, repository = null, requireToolGuard = false } = {}) {
  if (!ledger || typeof ledger.getProject !== 'function') throw new LedgerError('INVALID_INPUT', 'createControl requires a ledger')
  if (!acceptance) throw new LedgerError('INVALID_INPUT', 'createControl requires the acceptance module')
  if (workspaceRoot !== null && (typeof workspaceRoot !== 'string' || !isAbsolute(workspaceRoot))) {
    throw new LedgerError('INVALID_INPUT', 'workspaceRoot must be an absolute path when supplied')
  }

  function canonicalWorkspaceRoot(value, label) {
    if (typeof value !== 'string' || value.length === 0 || !isAbsolute(value)) {
      throw new LedgerError('INVALID_INPUT', `${label} must be an absolute path`)
    }
    let real
    try {
      real = realpathSync.native(resolve(value))
    } catch {
      throw new LedgerError('INVALID_INPUT', `${label} does not exist`)
    }
    return process.platform === 'win32' ? real.toLowerCase() : real
  }

  const expectedWorkspace = workspaceRoot === null ? null : canonicalWorkspaceRoot(workspaceRoot, 'host workspace')

  const now = () => Date.now()

  function hostInfo() {
    if (!host) {
      return {
        state: 'offline',
        version: 'unavailable',
        capabilities: { memberLifecycle: 'unverified', toolRestriction: 'unverified' },
        missing: ['host'],
        observedAt: now(),
      }
    }
    let raw = {}
    try {
      raw = typeof host.capabilities === 'function' ? host.capabilities() ?? {} : {}
    } catch {
      raw = {}
    }
    const capabilities = {}
    for (const [name, value] of Object.entries(raw)) {
      capabilities[name] = ['supported', 'unsupported', 'unverified'].includes(value) ? value : 'unverified'
    }
    let readiness = null
    try {
      readiness = typeof host.readiness === 'function' ? host.readiness() : null
    } catch {
      readiness = null
    }
    const state = readiness !== null && typeof readiness.state === 'string'
      ? readiness.state
      : (typeof host.state === 'string' ? host.state : 'unknown')
    return {
      state,
      version: typeof host.version === 'string' ? host.version : 'unknown',
      capabilities,
      missing: readiness !== null && Array.isArray(readiness.missing) ? [...readiness.missing] : [],
      diagnostics: readiness !== null && Array.isArray(readiness.diagnostics) ? [...readiness.diagnostics] : [],
      controlBound: readiness !== null ? readiness.controlBound === true : host.controlBound === true,
      disposed: readiness !== null ? readiness.disposed === true : host.disposed === true,
      observedAt: now(),
    }
  }

  function normalizeActor(projectId, actor) {
    if (!isPlainObject(actor)) throw new LedgerError('UNAUTHENTICATED', 'a host-injected actor is required')
    if (actor.kind === 'user') return { kind: 'user', key: 'user' }
    if (actor.kind !== 'member') throw new LedgerError('UNAUTHENTICATED', 'only user or member actors are accepted here')
    const project = ledger.getProject(projectId)
    if (project === undefined) throw new LedgerError('PROJECT_NOT_FOUND', 'project does not exist')
    const member = ledger.getMember(projectId, requireId(actor.memberId, 'memberId'))
    if (member === undefined) throw new LedgerError('UNAUTHENTICATED', 'actor is not a registered member of this project')
    if (typeof actor.sessionId === 'string' && member.sessionId !== null && member.sessionId !== actor.sessionId) {
      throw new LedgerError('FORBIDDEN', 'actor session does not match the registered member')
    }
    return {
      kind: 'member',
      memberId: member.id,
      role: member.role,
      sessionId: member.sessionId,
      attemptId: actor.attemptId === undefined || actor.attemptId === null ? null : requireId(actor.attemptId, 'attemptId'),
      key: `member:${member.id}`,
    }
  }

  function snapshotFor(actor, projectId) {
    const project = ledger.getProject(projectId)
    if (project === undefined) throw new LedgerError('PROJECT_NOT_FOUND', 'project does not exist')
    if (actor.kind === 'member') {
      const member = ledger.getMember(projectId, actor.memberId)
      if (member === undefined) throw new LedgerError('FORBIDDEN', 'member does not belong to this project')
    }
    const tasks = ledger.listTasks(projectId)
    const taskIds = new Set(tasks.map(task => task.id))
    const requirements = ledger.listRequirements(projectId)
    const attempts = ledger.listAttempts(projectId)
    const plan = ledger.getPlan(projectId, project.activeRequirementId) ?? ledger.getPlan(projectId)
    const messages = ledger.listMessages(projectId)
    const handoffs = ledger.listHandoffs(projectId)
    const evidence = ledger.listEvidence(projectId)
    const reviews = ledger.listReviews(projectId)
    const operations = ledger.listOperations(projectId)
    const snapshot = {
      contractVersion: CONTRACT_VERSION,
      revision: project.revision,
      host: hostInfo(),
      project: projectView(project),
      latestSnapshotId: project.activeRequirementId
        ? ledger.getLatestSnapshot(projectId, project.activeRequirementId)?.id ?? null
        : null,
      requirements: requirements.map(requirement => {
        const specHistory = typeof ledger.listRequirementRevisions === 'function'
          ? ledger.listRequirementRevisions(projectId, requirement.id)
          : []
        const view = { ...requirementView(requirement), specHistory, accepted: false }
        if (!acceptance?.assertRequirementAccepted || !reviews.some(r => r.requirementId === requirement.id && r.verdict === 'pass')) return view
        const latest = ledger.getLatestSnapshot(projectId, requirement.id)
        if (!latest) return view
        try {
          acceptance.assertRequirementAccepted(projectId, requirement.id, latest.id)
          view.accepted = true
        } catch (error) {
          if (!(error instanceof LedgerError)) throw error
          view.acceptanceBlocker = error.code
        }
        return view
      }),
      tasks: tasks.map(task => ({ ...taskView(task), dependencies: ledger.getTaskDependencies(projectId, task.id) })),
      attempts: attempts.filter(attempt => taskIds.has(attempt.taskId)).map(attemptView),
      members: ledger.listMembers(projectId).map(member => ({
        id: member.id,
        role: member.role,
        sessionId: member.sessionId,
        modelRoute: member.modelRoute,
        activity: member.activity,
        retireState: member.retireState ?? null,
        retiredAt: member.retiredAt ?? null,
        currentAttemptId: member.currentAttemptId,
        observedAt: member.observedAt,
        observations: ledger.listMemberObservations(projectId, member.id).slice(0, 20),
      })),
      plan: plan === undefined ? null : {
        id: plan.id,
        requirementId: plan.requirementId,
        goal: plan.goal,
        steps: plan.steps,
        decisions: Array.isArray(plan.decisions) ? plan.decisions : [],
        nextStepId: plan.nextStepId,
        waiting: plan.waiting,
        revision: plan.revision,
      },
      messages: messages.map(message => ({
        id: message.id,
        projectId: message.projectId,
        senderId: message.senderId,
        recipientId: message.recipientId,
        taskId: message.taskId,
        attemptId: message.attemptId,
        type: message.type,
        body: message.body,
        batchId: message.batchId,
        state: message.state,
        createdAt: message.createdAt,
        hostMessageId: message.hostMessageId,
        handledAt: message.handledAt,
      })),
      handoffs: handoffs.map(handoff => ({
        id: handoff.id,
        projectId: handoff.projectId,
        kind: handoff.kind,
        fromAttemptId: handoff.fromAttemptId,
        toTaskId: handoff.toTaskId,
        toAttemptId: handoff.toAttemptId,
        package: handoff.package,
        state: handoff.state,
        blockedReason: handoff.blockedReason ?? null,
        sentAt: handoff.sentAt,
        receivedAt: handoff.receivedAt,
        handledAt: handoff.handledAt,
      })),
      evidence: evidence.map(item => {
        const taskForEvidence = tasks.find(task => task.id === item.taskId)
        let currentInputsDigest = null
        if (taskForEvidence?.requirementId) {
          const latestSnap = ledger.getLatestSnapshot(projectId, taskForEvidence.requirementId)
          const snapInputs = latestSnap && typeof ledger.getSnapshotInputs === 'function'
            ? ledger.getSnapshotInputs(projectId, latestSnap.id)
            : null
          currentInputsDigest = snapInputs?.digest ?? latestSnap?.treeDigest ?? null
        }
        return {
          id: item.id,
          projectId: item.projectId,
          taskId: item.taskId,
          attemptId: item.attemptId,
          sessionId: item.sessionId,
          snapshotId: item.snapshotId,
          kind: item.kind,
          source: item.source,
          toolCallId: item.toolCallId,
          hostEventSeq: item.hostEventSeq,
          commandId: item.commandId,
          commandDigest: item.commandDigest ?? null,
          envDigest: item.envDigest ?? null,
          inputsDigest: item.inputsDigest ?? null,
          specVersion: item.specVersion ?? null,
          normativeSetDigest: item.normativeSetDigest ?? null,
          currentInputsDigest,
          startedAt: item.startedAt,
          endedAt: item.endedAt,
          exitCode: item.exitCode,
          artifactRefs: item.artifactRefs,
          contentDigest: item.contentDigest,
          status: item.status,
        }
      }),
      reviews: reviews.map(review => ({
        id: review.id,
        taskId: review.taskId,
        requirementId: review.requirementId,
        attemptId: review.attemptId,
        reviewerId: review.reviewerId,
        snapshotId: review.snapshotId,
        specVersion: review.specVersion ?? 1,
        dispatchedSpecVersion: review.dispatchedSpecVersion ?? review.specVersion ?? 1,
        criteria: review.criteria,
        findings: review.findings,
        resolvedFindingIds: Array.isArray(review.resolvedFindingIds) ? review.resolvedFindingIds : [],
        dismissedFindings: Array.isArray(review.dismissedFindings) ? review.dismissedFindings : [],
        normativeRefs: Array.isArray(review.normativeRefs) ? review.normativeRefs : [],
        evidenceReuseProofs: Array.isArray(review.evidenceReuseProofs) ? review.evidenceReuseProofs : [],
        criticResolution: review.criticResolution ?? null,
        evidenceIds: review.evidenceIds,
        state: REVIEW_STATES.includes(review.state) ? review.state : 'draft',
        critic: review.critic,
        criticState: review.critic?.position ?? (review.state === 'critic_pending' ? 'pending' : null),
        verdict: review.verdict,
        reason: review.reason,
        createdAt: review.createdAt,
        finalizedAt: review.finalizedAt ?? null,
      })),
      prs: requirements
        .filter(requirement => requirement.pr !== null)
        .map(requirement => ({
          id: requirement.pr.id,
          requirementId: requirement.id,
          owner: requirement.pr.owner,
          repo: requirement.pr.repo,
          number: requirement.pr.number,
          url: requirement.pr.url,
          headCommit: requirement.pr.headCommit,
          baseCommit: requirement.pr.baseCommit,
          state: requirement.pr.state,
          feedback: requirement.pr.feedback ?? [],
          feedbackTruncated: requirement.pr.feedbackTruncated === true,
          feedbackDecision: requirement.pr.feedbackDecision ?? null,
          mergeNotice: requirement.pr.mergeNotice ?? null,
        })),
      controls: ledger.listControls(projectId).map(control => ({
        id: control.id,
        type: control.type,
        requestedAt: control.requestedAt,
        state: control.state,
        settledAt: control.settledAt,
        errorCode: control.errorCode,
      })),
      operations: operations.map(operation => ({
        id: operation.id,
        type: operation.kind,
        state: operation.state,
        requirementId: operation.payload?.requirementId ?? null,
        attemptId: operation.attemptId,
        errorCode: operation.errorCode,
        status: operation.payload?.status ?? null,
        createdAt: operation.createdAt,
        updatedAt: operation.updatedAt,
      })),
      failures: ledger.listFailures(projectId).map(failure => ({
        id: failure.id,
        taskId: failure.taskId,
        attemptId: failure.attemptId,
        code: failure.code,
        summary: failure.summary,
        evidenceIds: failure.evidenceIds,
        createdAt: failure.createdAt,
      })),
      improvementSuggestions: ledger.listImprovements(projectId).map(item => ({
        id: item.id,
        failureIds: item.failureIds,
        text: item.text,
        state: item.state,
      })),
      requirementTraceability: typeof acceptance?.projectProjectAcceptance === 'function'
        ? acceptance.projectProjectAcceptance(projectId)
        : {},
    }
    const validation = validateSnapshot(snapshot)
    if (!validation.ok) {
      throw new LedgerError('INTERNAL_ERROR', `snapshot projection violates contractVersion 1: ${validation.errors[0].path} ${validation.errors[0].message}`)
    }
    return snapshot
  }

  function getSnapshot(actor, { projectId } = {}) {
    if (projectId === undefined || projectId === null) {
      if (!isPlainObject(actor) || (actor.kind !== 'user' && actor.kind !== 'member')) {
        throw new LedgerError('UNAUTHENTICATED', 'a host-injected actor is required')
      }
      const projects = actor.kind === 'member'
        ? []
        : ledger.listProjects().map(projectView)
      return { contractVersion: CONTRACT_VERSION, projects, host: hostInfo() }
    }
    // Formal read-only owning root session actor: may inspect its own project's
    // snapshot without gaining any write/mutation authority via act().
    if (isPlainObject(actor) && actor.kind === 'session' && typeof actor.sessionId === 'string' && actor.sessionId.length > 0) {
      const project = ledger.getProject(projectId)
      if (project === undefined) throw new LedgerError('PROJECT_NOT_FOUND', 'project does not exist')
      if (project.sessionId !== actor.sessionId) {
        throw new LedgerError('FORBIDDEN', 'session may only inspect its own bound project')
      }
      return snapshotFor({ kind: 'session', sessionId: actor.sessionId, key: `session:${actor.sessionId}` }, projectId)
    }
    const normalized = normalizeActor(projectId, actor)
    return snapshotFor(normalized, projectId)
  }

  function permission(actor, type) {
    if (type === 'message.send') {
      if (actor.kind === 'user' || actor.kind === 'member') return
      throw new LedgerError('FORBIDDEN', 'message.send requires the user, captain or an owning member')
    }
    if (USER_ONLY.has(type)) {
      if (actor.kind !== 'user') throw new LedgerError('FORBIDDEN', `${type} is reserved for the real user`)
      return
    }
    if (CAPTAIN_ONLY.has(type)) {
      if (actor.kind !== 'member' || actor.role !== 'captain') throw new LedgerError('FORBIDDEN', `${type} requires the captain`)
      return
    }
    if (USER_OR_CAPTAIN.has(type)) {
      if (actor.kind === 'user') return
      if (actor.kind === 'member' && actor.role === 'captain') return
      throw new LedgerError('FORBIDDEN', `${type} requires the user or captain`)
    }
    if (MEMBER_ACTIONS.has(type)) {
      if (actor.kind !== 'member') throw new LedgerError('FORBIDDEN', `${type} requires the owning member`)
      if (type === 'review.draft' || type === 'review.finalize') {
        if (actor.role !== 'reviewer') throw new LedgerError('FORBIDDEN', 'review verdicts require the reviewer role')
      }
      if (type === 'critic.submit' && actor.role !== 'critic') {
        throw new LedgerError('FORBIDDEN', 'critic results require the critic role')
      }
      return
    }
    throw new LedgerError('FORBIDDEN', 'unknown action permission')
  }

  function requireMemberActor(actor) {
    if (actor.kind !== 'member') throw new LedgerError('FORBIDDEN', 'this action requires the owning member')
    return actor
  }

  function ensureModelRoute(projectId, role) {
    const project = ledger.getProject(projectId)
    const settings = project.settings
    if (settings.roleModels?.[role] ?? settings.defaultModel) return
    throw new LedgerError('MODEL_UNAVAILABLE', `no model route is configured for the ${role} role`)
  }

  function prRecordId(owner, repo, number) {
    const value = `pr-${number}-${owner}-${repo}`.toLowerCase().replace(/[^a-z0-9._-]/gu, '-')
    return value.slice(0, 80)
  }

  function findRequirementByPr(projectId, prId) {
    const requirement = ledger.listRequirements(projectId).find((item) => item.pr?.id === prId)
    if (requirement === undefined) throw new LedgerError('PR_NOT_FOUND', 'no requirement has this pull request')
    return requirement
  }

  function settleOperation(projectId, operationId, state, errorCode = null) {
    ledger.updateOperation({
      projectId,
      expectedRevision: revisionOf(projectId),
      operationId,
      state,
      ...(errorCode === null ? {} : { errorCode }),
    })
  }

  function requirePrAdapters() {
    if (!github || typeof github.createPullRequest !== 'function' ||
        !workspace || typeof workspace.inspect !== 'function') {
      throw new LedgerError('HOST_UNSUPPORTED', 'the GitHub client and workspace adapter are not assembled')
    }
  }

  function uniquePullRequestMatch(candidates, { owner, repo, head, base, expectedHead = null }) {
    if (!Array.isArray(candidates)) return null
    const matches = candidates.filter((item) => item &&
      item.head?.ref === head && item.base?.ref === base &&
      (expectedHead === null || item.head?.sha === expectedHead) &&
      typeof item.base.repo?.name === 'string' && item.base.repo.name.toLowerCase() === repo.toLowerCase() &&
      typeof item.base.repo?.owner?.login === 'string' && item.base.repo.owner.login.toLowerCase() === owner.toLowerCase())
    return matches.length === 1 ? matches[0] : null
  }

  function safeGitHubRejection(error, operationCode) {
    const status = Number.isInteger(error?.status) ? error.status : null
    if (status === 403) {
      return new LedgerError('PR_PERMISSION_BLOCKED', 'GitHub rejected the operation; local work is preserved and must not be retried blindly')
    }
    if (status === 422) return new LedgerError('PR_REJECTED', 'GitHub rejected the pull request request')
    if (status !== null) return new LedgerError(operationCode, `GitHub rejected the request (status ${status})`)
    return new LedgerError(operationCode, 'GitHub rejected the request')
  }

  function summarizeFeedback(items) {
    const summary = { total: items.length, byType: {}, byAuthor: {}, bodies: [] }
    for (const item of items) {
      summary.byType[item.type] = (summary.byType[item.type] ?? 0) + 1
      const author = item.author ?? 'deleted-user'
      summary.byAuthor[author] = (summary.byAuthor[author] ?? 0) + 1
      if (typeof item.body === 'string' && item.body.length > 0) {
        summary.bodies.push({ id: item.id, author, type: item.type, body: item.body.slice(0, 2000) })
      }
    }
    return summary
  }

  function toolGuardSupported() {
    if (!requireToolGuard) return true
    let capabilities = {}
    try {
      capabilities = host?.capabilities?.() ?? {}
    } catch {
      capabilities = {}
    }
    return capabilities.toolRestriction === 'supported'
  }

  async function ensureCaptain(projectId) {
    let project = ledger.getProject(projectId)
    let members = ledger.listMembers(projectId)
    let captain = members.find((member) => member.role === 'captain')
    if (captain === undefined) {
      const created = ledger.upsertMember({
        projectId,
        expectedRevision: project.revision,
        id: 'captain',
        role: 'captain',
        sessionId: null,
        modelRoute: null,
        activity: 'starting',
      })
      project = created.project
      captain = created.member
    }
    if (typeof host?.startMember !== 'function') return { pending: false }
    const requirements = ledger.listRequirements(projectId)
    const requirement = requirements.find((item) => item.id === project.activeRequirementId)
      ?? requirements.find((item) => item.state === 'pending') ?? requirements[0] ?? null
    const tasks = ledger.listTasks(projectId).map((task) => ({
      id: task.id, title: task.title, kind: task.kind, state: task.state,
    }))
    const capabilities = Array.isArray(project.authorization?.capabilities)
      ? [...project.authorization.capabilities] : []
    const promptPackage = {
      role: 'captain',
      projectId,
      goal: project.goal,
      workspace: project.workspace,
      requirement: requirement === null ? null : {
        id: requirement.id,
        title: requirement.title,
        state: requirement.state,
        acceptanceCriteria: Array.isArray(requirement.acceptanceCriteria) ? requirement.acceptanceCriteria : [],
      },
      tasks,
      capabilities,
      expectedFirstActions: [
        'Read the real autodev_snapshot before planning; do not assume tasks exist.',
        'If there are no registered tasks, create a versioned plan and the first implementation task with autodev_plan/autodev_task before dispatching.',
        'Use only the granted capabilities; never request authorization or fabricate completion.',
        'Dispatch ready work to the appropriate member and keep the plan honest about blocked or waiting work.',
      ],
    }
    let started
    try {
      started = await host.startMember({
        projectId,
        memberId: captain.id,
        attemptId: `captain-${project.runId ?? randomUUID()}`,
        parentSessionId: project.sessionId ?? 'root',
        promptPackage,
      })
    } catch (error) {
      if (error?.code === 'SKILL_MISSING') throw error
      const failure = new LedgerError(
        error?.code === 'PARENT_UNAVAILABLE' || error?.code === 'PARENT_AMBIGUOUS' ? error.code : 'CAPTAIN_START_FAILED',
        'the project is running but its independent captain could not be started',
      )
      failure.causeCode = error?.code ?? null
      try {
        ledger.recordMemberObservation({
          projectId, memberId: captain.id, kind: 'failed', errorCode: failure.code,
          stopReason: 'error', payload: { causeCode: failure.causeCode },
        })
      } catch { /* the original start failure remains the surfaced error */ }
      throw failure
    }
    if (started?.pending === true) {
      return { pending: true, launch: started.launch ?? null }
    }
    if (typeof started?.sessionId !== 'string' || started.sessionId.length === 0) {
      try {
        ledger.recordMemberObservation({
          projectId, memberId: captain.id, kind: 'unknown', errorCode: 'CAPTAIN_START_FAILED',
          stopReason: 'unknown', payload: { reason: 'activation returned no durable session identity' },
        })
      } catch { /* the original start failure remains the surfaced error */ }
      throw new LedgerError('CAPTAIN_START_FAILED', 'the captain activation returned no durable session identity')
    }
    // The reservation row becomes the durable binding only after the host
    // returns the observed session/message identity.
    ledger.upsertMember({
      projectId,
      expectedRevision: revisionOf(projectId),
      id: captain.id,
      role: 'captain',
      sessionId: started.sessionId,
      modelRoute: captain.modelRoute ?? null,
      activity: 'idle',
    })
    return { pending: false, sessionId: started.sessionId }
  }

  function confirmCaptainLaunch({ projectId, operationId = null, memberId = 'captain', sessionId, coordinatorSessionId = null }) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new LedgerError('INVALID_INPUT', 'captain sessionId is required')
    }
    const project = ledger.getProject(projectId)
    if (project === undefined) throw new LedgerError('PROJECT_NOT_FOUND', 'project does not exist')
    const captain = ledger.listMembers(projectId).find((member) => member.id === memberId || member.role === 'captain')
    if (captain === undefined) throw new LedgerError('MEMBER_NOT_FOUND', 'captain reservation does not exist')
    const updated = ledger.upsertMember({
      projectId,
      expectedRevision: revisionOf(projectId),
      id: captain.id,
      role: 'captain',
      sessionId,
      modelRoute: captain.modelRoute ?? null,
      activity: captain.activity === 'starting' ? 'idle' : captain.activity,
    })
    ledger.recordMemberObservation({
      projectId,
      memberId: captain.id,
      sessionId,
      kind: 'started',
      payload: coordinatorSessionId ? { coordinatorSessionId } : {},
    })
    const targetOp = operationId !== null
      ? (project.sessionId ? ledger.findStartOperationForSession(project.sessionId) : null)
      : (project.sessionId ? ledger.findStartOperationForSession(project.sessionId) : null)
    const op = targetOp !== null && (operationId === null || targetOp.id === operationId) ? targetOp : null
    if (op !== null && ['reserved', 'project_created', 'authorized', 'starting'].includes(op.state)) {
      ledger.updateStartOperation({ operationId: op.id, state: 'completed', stage: 'settle', projectId })
    }
    return { ok: true, member: updated.member, project: updated.project }
  }

  function failCaptainLaunch({ projectId, operationId = null, memberId = 'captain', errorCode = 'CAPTAIN_START_FAILED', reason = null }) {
    const project = ledger.getProject(projectId)
    if (project === undefined) throw new LedgerError('PROJECT_NOT_FOUND', 'project does not exist')
    const captain = ledger.listMembers(projectId).find((member) => member.id === memberId || member.role === 'captain')
    if (captain !== undefined) {
      try {
        ledger.recordMemberObservation({
          projectId,
          memberId: captain.id,
          kind: 'failed',
          errorCode,
          stopReason: 'error',
          payload: reason ? { reason } : {},
        })
      } catch { /* preserve start operation transition */ }
    }
    const targetOp = project.sessionId ? ledger.findStartOperationForSession(project.sessionId) : null
    if (targetOp !== null && (operationId === null || targetOp.id === operationId)
      && ['reserved', 'project_created', 'authorized', 'starting'].includes(targetOp.state)) {
      ledger.updateStartOperation({ operationId: targetOp.id, state: 'uncertain', stage: 'captain', errorCode, projectId })
    }
    return { ok: false, errorCode }
  }

  async function settleSessionControl(request, reason) {
    const { project, control } = request
    const projectId = project.id
    const interrupted = await interruptManagedMembers(projectId, reason)
    if (!project.sessionId) return { result: { project, interrupted }, operationId: control.id }
    if (interrupted.some(item => ['unknown', 'failed', 'rejected'].includes(item.state))) {
      throw new LedgerError('STOP_REQUEST_FAILED', '宿主未确认停止请求，工作区仍保留。请重试停止。')
    }
    // A revoked binding alone cannot settle an attempt or release its locks.
    for (const item of interrupted) {
      if (item.state === 'revoked') continue
      if (!item.controlId || !host?.awaitQuiescence || !host?.verifyQuiescenceReceipt) {
        throw new LedgerError('RECOVERY_UNSETTLED', '等待宿主确认成员已停止。')
      }
      const receipt = await host.awaitQuiescence({ sessionId: item.sessionId, controlId: item.controlId })
      if (host.verifyQuiescenceReceipt(receipt) !== true || receipt?.kind !== 'quiescence_receipt'
        || receipt.projectId !== projectId || receipt.sessionId !== item.sessionId || receipt.controlId !== item.controlId) {
        throw new LedgerError('RECOVERY_UNSETTLED', '无法确认成员停止回执。')
      }
      if (receipt.attemptId == null) continue
      const attempt = ledger.getAttempt(projectId, receipt.attemptId)
      if (!attempt || receipt.attemptId !== item.attemptId || attempt.sessionId !== item.sessionId
        || receipt.memberId !== attempt.memberId || receipt.runId !== attempt.runId
        || (receipt.generation != null && receipt.generation !== attempt.generation)) {
        throw new LedgerError('RECOVERY_UNSETTLED', '停止回执与原执行不匹配。')
      }
      if (attempt.quiescentAt == null) ledger.recordAttemptQuiescence({
        projectId, expectedRevision: ledger.getProject(projectId).revision, attemptId: attempt.id,
      })
    }
    const settled = ledger.recordControlSettled({
      projectId, expectedRevision: ledger.getProject(projectId).revision, controlId: control.id, status: 'settled',
    })
    return { result: { project: settled.project, interrupted }, operationId: control.id }
  }

  async function interruptManagedMembers(projectId, reason) {
    if (typeof host?.stopMember !== 'function') return []
    const targets = new Map()
    for (const attempt of ledger.listAttempts(projectId)) {
      if (OPEN_ATTEMPT_STATES.includes(attempt.state) && typeof attempt.sessionId === 'string') {
        targets.set(attempt.sessionId, { sessionId: attempt.sessionId, attemptId: attempt.id })
      }
    }
    for (const member of ledger.listMembers(projectId)) {
      if (typeof member.sessionId === 'string' && member.sessionId.length > 0 && !targets.has(member.sessionId)) {
        targets.set(member.sessionId, {
          sessionId: member.sessionId,
          attemptId: member.currentAttemptId ?? `member-${member.id}`,
        })
      }
    }
    const results = []
    for (const target of targets.values()) {
      try {
        const result = await host.stopMember({
          sessionId: target.sessionId,
          attemptId: target.attemptId,
          reason,
        })
        results.push({ sessionId: target.sessionId, attemptId: target.attemptId, controlId: result?.controlId ?? null,
          state: result?.stopped === false ? 'failed' : result?.state ?? (result?.stopped === true ? 'revoked' : 'unknown') })
      } catch (error) {
        results.push({ sessionId: target.sessionId, attemptId: target.attemptId, state: 'unknown', errorCode: error?.code ?? 'STOP_UNKNOWN' })
      }
    }
    return results
  }

  function matchingPrOperation(projectId, identity) {
    return ledger.listOperations(projectId).find((operation) => operation.kind === 'pr_create' &&
      operation.payload?.requirementId === identity.requirementId &&
      operation.payload?.snapshotId === identity.snapshotId &&
      operation.payload?.owner === identity.owner &&
      operation.payload?.repo === identity.repo &&
      (identity.expectedHead == null || operation.payload?.expectedHead == null ||
        operation.payload.expectedHead === identity.expectedHead))
  }

  function matchingRepositoryOperation(projectId, identity) {
    return ledger.listOperations(projectId).find((operation) => operation.kind === 'repository_create' &&
      operation.payload?.owner === identity.owner &&
      operation.payload?.repo === identity.repo &&
      operation.payload?.private === true)
  }

  async function ensurePrivateRepository(projectId, identity, requirementId, snapshotId) {
    let operation = matchingRepositoryOperation(projectId, identity)
    const verify = async () => {
      const data = await github.getRepository({ owner: identity.owner, repo: identity.repo })
      if (!data || typeof data !== 'object' || data.private !== true ||
          String(data.name).toLowerCase() !== identity.repo.toLowerCase() ||
          String(data.owner?.login ?? data.owner).toLowerCase() !== identity.owner.toLowerCase()) {
        throw new LedgerError('PR_REPOSITORY_UNVERIFIED', 'the repository GET did not verify privacy/owner/name')
      }
      return data
    }
    if (operation?.state === 'completed') {
      try {
        return await verify()
      } catch {
        throw new LedgerError('PR_REPOSITORY_UNVERIFIED', 'the previously created repository no longer verifies')
      }
    }
    if (operation !== undefined) {
      let observed = null
      try {
        observed = await verify()
      } catch (error) {
        if (error?.status === 403) {
          throw new LedgerError('PR_PERMISSION_BLOCKED', 'the repository cannot be read with the current authorization')
        }
        observed = null
      }
      if (observed !== null) {
        settleOperation(projectId, operation.id, 'completed')
        return observed
      }
      const blocked = new LedgerError(
        operation.state === 'permission_blocked' ? 'PR_PERMISSION_BLOCKED' : 'PR_REPOSITORY_UNCERTAIN',
        'an earlier private-repository write is unconfirmed; no new create POST was sent',
      )
      blocked.operationId = operation.id
      throw blocked
    }
    operation = ledger.recordOperation({
      projectId,
      expectedRevision: revisionOf(projectId),
      kind: 'repository_create',
      payload: {
        requirementId,
        snapshotId,
        owner: identity.owner,
        repo: identity.repo,
        private: true,
        status: 'reserved',
      },
    }).operation
    try {
      let observed = null
      try {
        observed = await verify()
      } catch (error) {
        if (error?.status === 403) {
          settleOperation(projectId, operation.id, 'permission_blocked', 'PERMISSION_DENIED')
          throw new LedgerError('PR_PERMISSION_BLOCKED', 'the private repository cannot be read or created with the current authorization')
        }
        if (error?.status !== 404) {
          settleOperation(projectId, operation.id, 'failed', 'REPOSITORY_READ_FAILED')
          throw new LedgerError('PR_REPOSITORY_UNVERIFIED', 'the private repository could not be verified before creation')
        }
      }
      if (observed === null) {
        try {
          await github.createPrivateRepository({ name: identity.repo })
          observed = await verify()
        } catch (error) {
          if (error?.name === 'GitHubMutationUncertainError') {
            settleOperation(projectId, operation.id, 'uncertain', 'EXTERNAL_UNCERTAIN')
            throw new LedgerError('PR_REPOSITORY_UNCERTAIN', 'the private repository creation outcome is unknown; no retry is allowed')
          }
          if (error?.status === 403) {
            settleOperation(projectId, operation.id, 'permission_blocked', 'PERMISSION_DENIED')
            throw new LedgerError('PR_PERMISSION_BLOCKED', 'creating the private repository is not permitted')
          }
          settleOperation(projectId, operation.id, 'failed', 'REPOSITORY_CREATE_FAILED')
          throw new LedgerError('PR_REPOSITORY_UNVERIFIED', 'the private repository was not verified after creation')
        }
      }
      settleOperation(projectId, operation.id, 'completed')
      return observed
    } catch (error) {
      if (error instanceof LedgerError) throw error
      settleOperation(projectId, operation.id, 'failed', 'REPOSITORY_CREATE_FAILED')
      throw new LedgerError('PR_REPOSITORY_UNVERIFIED', 'the private repository could not be established safely')
    }
  }

  async function linkPullRequest(projectId, requirementId, { owner, repo, pr, snapshot, fallbackHead }) {
    const headCommit = typeof pr.head?.sha === 'string' && /^[0-9a-f]{7,64}$/iu.test(pr.head.sha)
      ? pr.head.sha
      : fallbackHead
    const baseCommit = snapshot?.baseCommit ?? snapshot?.base ?? fallbackHead
    const linked = ledger.setRequirementPr({
      projectId,
      expectedRevision: revisionOf(projectId),
      requirementId,
      pr: {
        id: prRecordId(owner, repo, pr.number),
        owner,
        repo,
        number: pr.number,
        url: pr.html_url,
        headCommit,
        baseCommit,
        state: 'awaiting_merge',
        feedback: [],
        feedbackTruncated: false,
        feedbackDecision: null,
        mergeNotice: null,
      },
    })
    return linked.requirement
  }

  async function reconcilePullRequest(projectId, requirementId, identity, snapshot, fallbackHead) {
    if (!github || typeof github.findPullRequests !== 'function') return null
    let candidates
    try {
      candidates = await github.findPullRequests({ owner: identity.owner, repo: identity.repo, head: identity.head, base: identity.base })
    } catch {
      return null
    }
    const match = uniquePullRequestMatch(candidates, identity)
    if (match === null) return null
    await linkPullRequest(projectId, requirementId, {
      owner: identity.owner, repo: identity.repo, pr: match, snapshot, fallbackHead,
    })
    return match
  }

  function sessionActorId(actor, requested) {
    if (!isPlainObject(actor)) throw new LedgerError('FORBIDDEN', 'a session or owner actor is required')
    if (actor.kind === 'session') {
      if (typeof actor.sessionId !== 'string' || actor.sessionId.length === 0) throw new LedgerError('FORBIDDEN', 'exact session identity is required')
      if (requested !== undefined && requested !== null && requested !== actor.sessionId) throw new LedgerError('FORBIDDEN', 'cross-session access is not allowed')
      return actor.sessionId
    }
    if (actor.kind !== 'user') throw new LedgerError('FORBIDDEN', 'only the owner or the exact root session may read this view')
    if (typeof requested !== 'string' || requested.length === 0) throw new LedgerError('INVALID_INPUT', 'sessionId is required')
    return requested
  }

  function missingDraftFields(draft) {
    const missing = []
    if (typeof draft?.name !== 'string' || draft.name.trim().length === 0) missing.push('name')
    if (typeof draft?.goal !== 'string' || draft.goal.trim().length === 0) missing.push('goal')
    if (!isPlainObject(draft?.models?.default)) missing.push('models.default')
    if (!isPlainObject(draft?.models?.roles)) missing.push('models.roles')
    if (!isPlainObject(draft?.team) || draft.team.mode !== 'adaptive') missing.push('team')
    return missing
  }

  function toSessionDraftView(raw) {
    return {
      contractVersion: CONTRACT_VERSION,
      sessionId: raw.sessionId,
      revision: raw.revision,
      digest: raw.digest,
      digestVersion: DRAFT_DIGEST_VERSION,
      workspace: raw.workspace,
      workspaceSource: raw.workspaceSource ?? 'session_working_directory',
      draft: raw.draft,
      missing: missingDraftFields(raw.draft),
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
    }
  }

  function recordSessionDraft(actor, input = {}) {
    if (actor?.kind !== 'session') throw new LedgerError('FORBIDDEN', 'session draft prepare requires the exact receiving session')
    if (!isPlainObject(input)) throw new LedgerError('INVALID_INPUT', 'session draft input must be an object')
    const expectedRevision = input.expectedRevision
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new LedgerError('INVALID_INPUT', 'expectedRevision must be a non-negative integer')
    if (typeof input.requestId !== 'string' || input.requestId.length < 8 || input.requestId.length > 80) throw new LedgerError('INVALID_INPUT', 'requestId must be 8..80 characters')
    const workspace = canonicalWorkspaceRoot(input.workspace, 'session workspace')
    const draft = validateSessionDraftInput(input.draft)
    return toSessionDraftView(ledger.recordSessionDraft({
      sessionId: actor.sessionId,
      expectedRevision,
      requestId: input.requestId,
      workspace,
      draft,
      authorSessionId: actor.sessionId,
    }))
  }

  function getSessionDraft(actor, { sessionId } = {}) {
    const id = sessionActorId(actor, sessionId)
    const raw = ledger.getSessionDraft(id)
    if (raw === null) throw new LedgerError('DRAFT_NOT_FOUND', 'this session has no draft')
    return toSessionDraftView(raw)
  }

  function getSessionView(actor, { sessionId } = {}) {
    const id = sessionActorId(actor, sessionId)
    const rawDraft = ledger.getSessionDraft(id)
    const draft = rawDraft === null ? null : toSessionDraftView(rawDraft)
    const project = ledger.getSessionTeam(id)
    const projectId = project?.id ?? null
    const live = typeof host?.sessionIsLive === 'function' ? host.sessionIsLive(id) : false
    let current = project?.workspace ?? draft?.workspace ?? null
    let workspaceDrift = false
    if (project !== null && typeof host?.currentSessionWorkspace === 'function') {
      const observed = host.currentSessionWorkspace(id)
      workspaceDrift = observed !== null && observed !== project.workspace
      if (observed !== null) current = observed
    }
    return {
      contractVersion: CONTRACT_VERSION,
      session: {
        id,
        workspace: current,
        workspaceSource: project?.workspaceSource ?? draft?.workspaceSource ?? 'session_working_directory',
        live,
        workspaceDrift,
      },
      draft,
      team: projectId === null ? null : { projectId, snapshot: snapshotFor({ kind: 'user' }, projectId) },
      startOperation: ledger.findStartOperationForSession(id),
    }
  }

  async function startSessionTeam(actor, input) {
    if (actor?.kind !== 'user') throw new LedgerError('FORBIDDEN', 'only the owner may start a session team')
    const request = validateSessionStart(input)
    const existing = ledger.findStartOperation(request.sessionId, request.requestId)
    if (existing !== null) {
      return { ok: true, operation: existing, duplicate: true, view: getSessionView(actor, { sessionId: request.sessionId }) }
    }
    if (ledger.getSessionTeam(request.sessionId) !== null) throw new LedgerError('SESSION_TEAM_EXISTS', 'this session already owns a team')
    const inFlight = ledger.findStartOperationForSession(request.sessionId)
    if (inFlight !== null && ['reserved', 'project_created', 'authorized', 'starting', 'uncertain'].includes(inFlight.state)) {
      throw new LedgerError(inFlight.state === 'uncertain' ? 'START_UNCERTAIN' : 'START_IN_PROGRESS', 'a start operation is already in progress or uncertain')
    }
    const rawDraft = ledger.getSessionDraft(request.sessionId)
    if (rawDraft === null) throw new LedgerError('DRAFT_NOT_FOUND', 'prepare the draft in the conversation first')
    if (rawDraft.revision !== request.expectedDraftRevision) throw new LedgerError('DRAFT_STALE', 'the draft moved; review the current summary')
    if (rawDraft.digest !== request.draftDigest) throw new LedgerError('DRAFT_DIGEST_MISMATCH', 'the draft digest does not match the current summary')
    const viewDraft = toSessionDraftView(rawDraft)
    if (viewDraft.missing.length > 0) throw new LedgerError('DRAFT_INCOMPLETE', `missing draft fields: ${viewDraft.missing.join(',')}`)
    if (typeof host?.resolveSessionStart !== 'function') throw new LedgerError('HOST_UNSUPPORTED', 'the host cannot verify the session working directory')
    if (typeof host?.startMember !== 'function') throw new LedgerError('HOST_UNSUPPORTED', 'the host cannot start the captain activation')
    const resolved = await host.resolveSessionStart({ sessionId: request.sessionId })
    let resolvedWorkspace = null
    try {
      resolvedWorkspace = resolved?.workspace === undefined ? null : canonicalWorkspaceRoot(resolved.workspace, 'session workspace')
    } catch {
      resolvedWorkspace = null
    }
    if (resolvedWorkspace === null || resolvedWorkspace !== canonicalWorkspaceRoot(rawDraft.workspace, 'draft workspace')) {
      throw new LedgerError('SESSION_WORKSPACE_DRIFT', 'the session directory changed since the draft was prepared')
    }
    // The await above can yield while another session/model write changes the
    // draft. Re-read inside the same logical start boundary and refuse an old
    // version before reserving a start operation or creating a project.
    const currentDraft = ledger.getSessionDraft(request.sessionId)
    if (currentDraft === null
      || currentDraft.revision !== request.expectedDraftRevision
      || currentDraft.digest !== request.draftDigest
      || currentDraft.revision !== rawDraft.revision
      || currentDraft.digest !== rawDraft.digest) {
      throw new LedgerError('DRAFT_STALE', 'the draft changed while the session directory was being verified; review the current summary')
    }
    const declaredCapabilities = Array.isArray(currentDraft.draft?.capabilities) ? currentDraft.draft.capabilities : []
    if (!request.capabilities.every((capability) => declaredCapabilities.includes(capability))) {
      throw new LedgerError('CAPABILITY_NOT_ALLOWED', 'requested capabilities exceed the capabilities shown in the current draft')
    }
    if (!request.capabilities.includes('dispatch')) {
      throw new LedgerError('CAPABILITY_NOT_ALLOWED', 'session start requires an explicit dispatch capability')
    }
    const operation = ledger.recordStartOperation({
      sessionId: request.sessionId, requestId: request.requestId, draftRevision: rawDraft.revision,
      draftDigest: rawDraft.digest, state: 'reserved', stage: 'reserve',
    })
    let created
    try {
      created = ledger.createProjectFromDraft({
        sessionId: request.sessionId, workspace: rawDraft.workspace, draft: rawDraft.draft,
        capabilities: request.capabilities, requestId: request.requestId,
        expectedDraftRevision: request.expectedDraftRevision, draftDigest: request.draftDigest,
      })
      ledger.updateStartOperation({ operationId: operation.id, state: 'project_created', stage: 'project', projectId: created.project.id })
      ledger.updateStartOperation({ operationId: operation.id, state: 'authorized', stage: 'authorize', projectId: created.project.id })
    } catch (error) {
      ledger.updateStartOperation({ operationId: operation.id, state: 'failed', stage: 'project', errorCode: error.code ?? 'START_FAILED' })
      throw error
    }
    let captainOutcome
    try {
      ledger.updateStartOperation({ operationId: operation.id, state: 'starting', stage: 'captain', projectId: created.project.id })
      captainOutcome = await ensureCaptain(created.project.id)
      if (!captainOutcome?.pending) {
        ledger.updateStartOperation({ operationId: operation.id, state: 'completed', stage: 'settle', projectId: created.project.id })
      }
    } catch (error) {
      ledger.updateStartOperation({ operationId: operation.id, state: 'uncertain', stage: 'captain', errorCode: error.code ?? 'CAPTAIN_START_FAILED', projectId: created.project.id })
      return {
        ok: false,
        error: {
          code: error?.code === 'SKILL_MISSING' ? 'SKILL_MISSING' : 'START_UNCERTAIN',
          message: error?.code === 'SKILL_MISSING' ? error.message : 'the project and authorization exist but the captain activation is uncertain; inspect the session before retrying',
          retryable: false,
          operationId: operation.id,
        },
        operation: ledger.findStartOperation(request.sessionId, request.requestId),
        view: getSessionView(actor, { sessionId: request.sessionId }),
      }
    }
    return {
      ok: true,
      ...(captainOutcome?.pending ? { pendingCaptain: true, launch: captainOutcome.launch ?? null } : {}),
      operation: ledger.findStartOperation(request.sessionId, request.requestId),
      view: getSessionView(actor, { sessionId: request.sessionId }),
    }
  }

  function revisionOf(projectId) {
    return ledger.getProject(projectId).revision
  }

  async function handle(actor, envelope) {
    const { type, payload, expectedRevision } = envelope
    const projectId = envelope.projectId
    const project = type === 'project.create' ? undefined : ledger.getProject(projectId)
    if (type !== 'project.create' && project === undefined) throw new LedgerError('PROJECT_NOT_FOUND', 'project does not exist')

    switch (type) {
      case 'project.create': {
        // A project may only be created inside the host/plugin's own workspace:
        // the model or HTTP caller cannot point the ledger at another directory.
        if (expectedWorkspace !== null) {
          const requested = canonicalWorkspaceRoot(payload.workspace, 'project.workspace')
          if (requested !== expectedWorkspace) {
            throw new LedgerError('WORKSPACE_MISMATCH', 'project.workspace must be the host current workspace')
          }
        }
        const created = ledger.createProject(payload)
        return { projectId: created.id, result: { project: created } }
      }
      case 'project.authorize': {
        const updated = ledger.updateAuthorization(projectId, expectedRevision, payload)
        return { result: { project: updated } }
      }
      case 'project.start': {
        const capabilities = project.authorization?.capabilities ?? []
        if (!capabilities.includes('dispatch')) {
          throw new LedgerError('AUTHORIZATION_REQUIRED', 'project.start requires an explicit dispatch authorization')
        }
        if (typeof host.verifyProjectNormativeReadiness === 'function') {
          await host.verifyProjectNormativeReadiness(projectId)
        }
        const started = ledger.startProject(projectId, expectedRevision)
        const captainOutcome = await ensureCaptain(projectId)
        return {
          result: {
            project: started,
            ...(captainOutcome?.pending ? { pendingCaptain: true, launch: captainOutcome.launch ?? null } : {}),
          },
        }
      }
      case 'project.resume': {
        // F05 (S04-02 / S10-06): Validate all mounted role & task skills BEFORE transitioning project to running.
        if (typeof host.verifyProjectNormativeReadiness === 'function') {
          await host.verifyProjectNormativeReadiness(projectId)
        }
        const resumed = ledger.resumeProject(projectId, expectedRevision)
        const captainOutcome = await ensureCaptain(projectId)
        return {
          result: {
            project: resumed,
            ...(captainOutcome?.pending ? { pendingCaptain: true, launch: captainOutcome.launch ?? null } : {}),
          },
        }
      }
      case 'project.pause': {
        const paused = ledger.pauseProject(projectId, expectedRevision)
        return settleSessionControl(paused, payload.reason ?? 'project pause')
      }
      case 'project.stop': {
        const stopped = ledger.stopProject(projectId, expectedRevision, payload.reason)
        return settleSessionControl(stopped, payload.reason ?? 'project stop')
      }
      case 'project.update': {
        const updated = ledger.updateProject(projectId, expectedRevision, payload)
        return { result: { project: updated } }
      }
      case 'project.settings': {
        const updated = ledger.updateSettings(projectId, expectedRevision, payload)
        return { result: { project: updated } }
      }
      case 'project.export': {
        if (payload.format !== 'json') throw new LedgerError('INVALID_INPUT', 'only JSON export is supported')
        const rawExport = ledger.exportProject(projectId)
        const { sha256: _origHash, ...rawBody } = rawExport
        const sanitizedBody = redactSensitiveObject(rawBody)
        const exportData = { ...sanitizedBody, sha256: sha256(stableStringify(sanitizedBody)) }
        return { result: {}, exportData }
      }
      case 'requirement.add': {
        const added = ledger.addRequirement({
          projectId,
          expectedRevision,
          id: payload.id,
          title: payload.title,
          sourceRefs: payload.sourceRefs,
          acceptanceCriteria: payload.acceptanceCriteria,
          dependencies: payload.dependencies,
        })
        return { result: { requirement: added.requirement } }
      }
      case 'requirement.update': {
        const decidedBy = actor.kind === 'user' ? 'user' : `member:${actor.memberId}`
        const updated = ledger.updateRequirement({
          projectId,
          expectedRevision,
          requirementId: payload.requirementId,
          reason: payload.reason,
          sourceRef: payload.sourceRef,
          title: payload.title,
          sourceRefs: payload.sourceRefs,
          acceptanceCriteria: payload.acceptanceCriteria,
          decisionBasis: payload.decisionBasis ?? payload.reason ?? null,
          impactAssessment: payload.impactAssessment,
          decidedBy,
        })
        return {
          result: {
            requirement: updated.requirement,
            revisionRecord: updated.revisionRecord,
            impact: updated.impact,
          },
        }
      }
      case 'plan.save': {
        const saved = ledger.upsertPlan({
          ...payload,
          projectId,
          expectedRevision,
          decidedBy: actor.kind === 'user' ? 'user' : `member:${actor.memberId}`,
        })
        return { result: { plan: saved.plan } }
      }
      case 'task.add': {
        const added = ledger.addTask({ ...payload, projectId, expectedRevision })
        return { result: { task: added.task } }
      }
      case 'task.edit': {
        const edited = ledger.updatePendingTask({
          projectId, expectedRevision, taskId: payload.taskId, patch: payload.patch,
        })
        return { result: { task: edited.task } }
      }
      case 'task.retry': {
        const retried = ledger.requestRetry({
          projectId,
          expectedRevision,
          taskId: payload.taskId,
        })
        return {
          result: {
            task: retried.task,
            retriesUsed: retried.retriesUsed,
            retryLimit: retried.retryLimit,
          },
        }
      }
      case 'task.supersede': {
        const superseded = ledger.supersedeTask({
          projectId,
          expectedRevision,
          taskId: payload.taskId,
          replacementTaskIds: payload.replacementTaskIds,
          reason: payload.reason,
        })
        return { result: { task: superseded.task } }
      }
      case 'task.dispatch': {
        if (!scheduler || typeof scheduler.dispatchTask !== 'function') {
          throw new LedgerError('HOST_UNSUPPORTED', 'the scheduler/host adapter is not assembled')
        }
        if (!toolGuardSupported()) {
          throw new LedgerError('HOST_UNSUPPORTED', 'no verified native tool allowlist/guard is installed for the member context')
        }
        const member = ledger.getMember(projectId, payload.memberId)
        if (member === undefined) throw new LedgerError('MEMBER_NOT_FOUND', 'target member is not registered')
        ensureModelRoute(projectId, member.role)
        const dispatched = await scheduler.dispatchTask({ projectId, taskId: payload.taskId, memberId: payload.memberId })
        return {
          result: {
            taskId: dispatched.taskId,
            attemptId: dispatched.attemptId,
            ...(dispatched.pending ? { pendingMember: true, launch: dispatched.launch ?? null } : {}),
            ...(dispatched.invocation ? { invocation: dispatched.invocation } : {}),
          },
          operationId: dispatched.operationId,
        }
      }
      case 'task.reassign': {
        const reassigned = ledger.reassignTask({ projectId, expectedRevision, ...payload })
        return { result: { task: reassigned.task } }
      }
      case 'task.restate': {
        const memberActor = requireMemberActor(actor)
        if (memberActor.attemptId === null) throw new LedgerError('FORBIDDEN', 'the member actor carries no attempt')
        const restated = ledger.recordRestatement({
          projectId,
          expectedRevision,
          taskId: payload.taskId,
          attemptId: memberActor.attemptId,
          implements: payload.implements,
          acceptance: payload.acceptance,
          excluded: payload.excluded,
        })
        return { result: { attempt: restated.attempt } }
      }
      case 'task.result': {
        const memberActor = requireMemberActor(actor)
        if (memberActor.attemptId === null) throw new LedgerError('FORBIDDEN', 'the member actor carries no attempt')
        if (payload.attemptId !== memberActor.attemptId) throw new LedgerError('STALE_ATTEMPT', 'result must be reported by the current attempt')
        const task = ledger.getTask(projectId, payload.taskId)
        if (task === undefined) throw new LedgerError('TASK_NOT_FOUND', 'task does not exist')
        if (['work', 'implementation', 'repair', 'integration'].includes(task.kind)) {
          const attempt = ledger.getAttempt(projectId, memberActor.attemptId)
          if (attempt.restatement === null) {
            throw new LedgerError('RESTATEMENT_REQUIRED', 'record implements/acceptance/excluded before reporting a result')
          }
        }
        let verifiedQualityEvidence = false
        if (payload.status === 'completed' && ['verification', 'integration'].includes(task.kind)) {
          if (!acceptance || typeof acceptance.verifyQualityTaskEvidence !== 'function') {
            throw new LedgerError('EVIDENCE_REQUIRED', `${task.kind} task requires trusted host verification evidence`)
          }
          acceptance.verifyQualityTaskEvidence({
            projectId,
            task,
            evidenceIds: payload.evidenceIds,
          })
          verifiedQualityEvidence = true
        }
        const finished = ledger.finishTask({
          projectId,
          expectedRevision,
          taskId: payload.taskId,
          attemptId: memberActor.attemptId,
          memberId: memberActor.memberId,
          status: payload.status,
          summary: payload.summary,
          evidenceIds: payload.evidenceIds,
          failure: payload.failure,
          verifiedQualityEvidence,
        })
        return { result: { task: finished.task } }
      }
      case 'message.send': {
        const senderId = actor.kind === 'user' ? 'user' : actor.memberId
        if (actor.kind === 'member' && actor.attemptId !== null && payload.attemptId !== undefined
          && payload.attemptId !== null && payload.attemptId !== actor.attemptId) {
          throw new LedgerError('FORBIDDEN', 'a member may only send from its own attempt')
        }
        const enqueued = ledger.enqueueMessage({
          projectId,
          senderId,
          recipientId: payload.recipientId,
          taskId: payload.taskId,
          attemptId: payload.attemptId,
          type: payload.type,
          body: payload.body,
          idempotencyKey: payload.idempotencyKey,
        })
        // Ordinary guidance is delivered through the host when the recipient
        // already has a live session. Delivery failures leave the message
        // reserved in the ledger; they are never reported as delivered.
        if (typeof scheduler?.deliverMessages === 'function') {
          Promise.resolve()
            .then(() => scheduler.deliverMessages({ projectId, recipientId: payload.recipientId }))
            .catch(() => {})
        }
        return { result: { message: enqueued.message, stats: enqueued.stats } }
      }
      case 'message.handled': {
        const memberActor = requireMemberActor(actor)
        if (memberActor.attemptId === null) throw new LedgerError('FORBIDDEN', 'the member actor carries no attempt')
        const handled = ledger.acknowledgeHandled({
          projectId,
          batchId: payload.batchId,
          attemptId: memberActor.attemptId,
          handledMessageIds: payload.handledMessageIds,
        })
        return { result: { batch: handled.batch, remaining: handled.remaining } }
      }
      case 'handoff.receive': {
        const memberActor = requireMemberActor(actor)
        if (memberActor.attemptId === null) throw new LedgerError('FORBIDDEN', 'the member actor carries no attempt')
        const received = ledger.receiveHandoff({
          projectId, expectedRevision, handoffId: payload.handoffId, attemptId: memberActor.attemptId,
        })
        if (received.blocked) {
          const blocked = new LedgerError('EVIDENCE_UNREADABLE', received.blockedReason || 'handoff references unreadable evidence')
          blocked.blocker = { handoffId: payload.handoffId, blockedReason: received.blockedReason }
          throw blocked
        }
        return {
          result: {
            handoff: received.handoff,
          },
        }
      }
      case 'handoff.handled': {
        const memberActor = requireMemberActor(actor)
        if (memberActor.attemptId === null) throw new LedgerError('FORBIDDEN', 'the member actor carries no attempt')
        const handled = ledger.handleHandoff({
          projectId,
          expectedRevision,
          handoffId: payload.handoffId,
          attemptId: memberActor.attemptId,
          evidenceIds: payload.evidenceIds,
        })
        if (handled.blocked) {
          const blocked = new LedgerError('EVIDENCE_UNREADABLE', handled.blockedReason || 'handoff references unreadable evidence')
          blocked.blocker = { handoffId: payload.handoffId, blockedReason: handled.blockedReason }
          throw blocked
        }
        return { result: { handoff: handled.handoff } }
      }
      case 'review.draft': {
        const memberActor = requireMemberActor(actor)
        const submitted = acceptance.submitDraft({
          kind: 'member',
          projectId,
          memberId: memberActor.memberId,
          sessionId: memberActor.sessionId,
          attemptId: memberActor.attemptId,
        }, { projectId, ...payload })
        return { result: { review: submitted.review, critic: submitted.critic } }
      }
      case 'review.critic.request': {
        const reasonCodes = actor.kind === 'user' ? ['user_requested'] : ['substantive_dispute']
        const requested = acceptance.decideCritic(
          actor.kind === 'user' ? { kind: 'user' } : { kind: 'member', projectId, memberId: actor.memberId },
          { projectId, draftId: payload.draftId, reasonCodes },
        )
        return { result: { review: requested.review, critic: requested.critic } }
      }
      case 'critic.submit': {
        const memberActor = requireMemberActor(actor)
        const submitted = acceptance.submitCritic({
          kind: 'member',
          projectId,
          memberId: memberActor.memberId,
          sessionId: memberActor.sessionId,
          attemptId: memberActor.attemptId,
        }, { projectId, ...payload })
        return { result: { review: submitted.review } }
      }
      case 'review.finalize': {
        const memberActor = requireMemberActor(actor)
        const finalized = acceptance.finalize({
          kind: 'member',
          projectId,
          memberId: memberActor.memberId,
          sessionId: memberActor.sessionId,
          attemptId: memberActor.attemptId,
        }, { projectId, ...payload })
        return { result: { review: finalized.review } }
      }
      case 'verification.run': {
        if (!['engineer', 'reviewer', 'critic'].includes(actor.role) || actor.attemptId !== payload.attemptId) throw new LedgerError('FORBIDDEN', 'verification requires the current task-owning member')
        const project = ledger.getProject(projectId)
        const caps = Array.isArray(project?.authorization?.capabilities) ? project.authorization.capabilities : []
        if (!caps.includes('verification')) {
          throw new LedgerError('CAPABILITY_NOT_ALLOWED', 'project lacks authorized verification capability')
        }
        if (typeof host?.runVerification !== 'function') throw new LedgerError('HOST_UNSUPPORTED', 'the host verification producer is unavailable')
        if (payload.background !== undefined && typeof payload.background !== 'boolean') throw new LedgerError('INVALID_INPUT', 'background must be a boolean')
        return host.runVerification(actor, { projectId, ...payload, requestId: envelope.requestId })
      }
      case 'pr.prepare': {
        const projAuth = ledger.getProject(projectId)?.authorization?.capabilities ?? []
        for (const cap of ['workspace_write', 'github_push', 'github_pr']) {
          if (!projAuth.includes(cap)) {
            throw new LedgerError('AUTHORIZATION_REQUIRED', `project authorization is missing ${cap}`)
          }
        }
        requirePrAdapters()
        if (typeof acceptance?.assertPrEligible !== 'function') {
          throw new LedgerError('HOST_UNSUPPORTED', 'acceptance is not assembled; PR preparation cannot be gated')
        }
        const eligibility = acceptance.assertPrEligible(projectId, payload.requirementId, payload.snapshotId)
        let workspaceSnapshot = await workspace.inspect({ projectId, requirementId: payload.requirementId })
        if (workspaceSnapshot === null || typeof workspaceSnapshot !== 'object') {
          throw new LedgerError('PR_PRECONDITION_MISSING', 'the workspace has no usable snapshot')
        }
        const blockers = Array.isArray(workspaceSnapshot.blockers) ? workspaceSnapshot.blockers : []
        const basePreparable = blockers.length > 0 && blockers.every((blocker) => blocker.code === 'BASE_REQUIRED') &&
          typeof workspace.prepareBranch === 'function'
        if (blockers.length > 0 && !basePreparable) {
          const blocker = blockers[0]
          throw new LedgerError(blocker.code ?? 'WORKSPACE_BLOCKED', blocker.message ?? 'the workspace is not ready for a pull request')
        }
        const settings = ledger.getSettings(projectId)
        const configuredRepository = settings.repository
          ?? (repository !== null ? { owner: repository.owner, name: repository.name, private: repository.private === true } : null)
        const target = configuredRepository
          ? { owner: configuredRepository.owner, repo: configuredRepository.name }
          : workspaceSnapshot.repository
        if (!target || typeof target.owner !== 'string' || typeof target.repo !== 'string') {
          throw new LedgerError('PR_REMOTE_REQUIRED', 'a configured repository target or verified GitHub remote is required')
        }
        const targetRepository = target
        if (configuredRepository?.private === true) {
          if (typeof github?.getRepository !== 'function' || typeof github?.createPrivateRepository !== 'function') {
            throw new LedgerError('HOST_UNSUPPORTED', 'the GitHub client cannot verify or create the configured private repository')
          }
          await ensurePrivateRepository(projectId, targetRepository, payload.requirementId, payload.snapshotId)
        }
        const base = typeof workspaceSnapshot.baseRef === 'string' && workspaceSnapshot.baseRef.length > 0 ? workspaceSnapshot.baseRef : 'main'
        const snapshotRecord = typeof ledger.getSnapshot === 'function'
          ? ledger.getSnapshot(projectId, payload.snapshotId)
          : undefined
        if (snapshotRecord !== undefined && snapshotRecord !== null) {
          if (typeof workspaceSnapshot.head === 'string' && typeof snapshotRecord.headCommit === 'string' &&
              workspaceSnapshot.head !== snapshotRecord.headCommit) {
            throw new LedgerError('VERSION_MISMATCH', 'the live workspace HEAD differs from the reviewed snapshot')
          }
          if (typeof workspaceSnapshot.base === 'string' && typeof snapshotRecord.baseCommit === 'string' &&
              workspaceSnapshot.base !== snapshotRecord.baseCommit) {
            throw new LedgerError('VERSION_MISMATCH', 'the live base differs from the reviewed snapshot')
          }
          if (typeof workspaceSnapshot.digest === 'string' && typeof snapshotRecord.treeDigest === 'string' &&
              workspaceSnapshot.digest !== snapshotRecord.treeDigest) {
            throw new LedgerError('VERSION_MISMATCH', 'the live workspace content digest differs from the reviewed snapshot')
          }
        }
        let expectedHead = typeof workspaceSnapshot.head === 'string'
          ? workspaceSnapshot.head
          : (snapshotRecord?.headCommit ?? null)
        const identity = {
          requirementId: payload.requirementId,
          snapshotId: payload.snapshotId,
          owner: targetRepository.owner,
          repo: targetRepository.repo,
          head: typeof workspaceSnapshot.branch === 'string' ? workspaceSnapshot.branch : '',
          base,
          expectedHead,
        }
        const existingOperation = matchingPrOperation(projectId, identity)
        if (existingOperation !== undefined) {
          if (existingOperation.state === 'completed') {
            const requirement = ledger.getRequirement(projectId, payload.requirementId)
            if (requirement.pr) return { result: { pr: requirement.pr, eligibility, reconciled: true }, operationId: existingOperation.id }
          }
          const persistedHead = existingOperation.payload?.expectedHead ?? expectedHead
          const reconciled = await reconcilePullRequest(
            projectId, payload.requirementId, { ...identity, expectedHead: persistedHead }, workspaceSnapshot, persistedHead,
          )
          if (reconciled !== null) {
            settleOperation(projectId, existingOperation.id, 'completed')
            return { result: { pr: reconciled, eligibility, reconciled: true }, operationId: existingOperation.id }
          }
          if (existingOperation.state === 'permission_blocked') {
            const blocked = new LedgerError('PR_PERMISSION_BLOCKED', 'the earlier PR write was permission-blocked; verify with GET and recover before retrying')
            blocked.operationId = existingOperation.id
            throw blocked
          }
          if (existingOperation.state === 'uncertain') {
            const uncertain = new LedgerError('PR_UNCERTAIN', 'an earlier PR write is still unconfirmed; no new POST was sent')
            uncertain.operationId = existingOperation.id
            throw uncertain
          }
          const inProgress = new LedgerError('OPERATION_IN_PROGRESS', 'a persisted PR operation already owns this business identity')
          inProgress.operationId = existingOperation.id
          throw inProgress
        }
        const operation = ledger.recordOperation({
          projectId,
          expectedRevision: revisionOf(projectId),
          kind: 'pr_create',
          payload: {
            requirementId: payload.requirementId,
            snapshotId: payload.snapshotId,
            owner: targetRepository.owner,
            repo: targetRepository.repo,
            head: identity.head,
            base,
            expectedHead,
            status: 'reserved',
          },
        })
        const operationId = operation.operation.id
        let pr
        try {
          if (typeof workspace.prepareBranch === 'function') {
            const prepared = await workspace.prepareBranch({ projectId, requirementId: payload.requirementId, repository: targetRepository })
            if (prepared?.snapshot) workspaceSnapshot = prepared.snapshot
            const preparedBlockers = Array.isArray(workspaceSnapshot.blockers) ? workspaceSnapshot.blockers : []
            if (preparedBlockers.length > 0) {
              throw new LedgerError(preparedBlockers[0].code ?? 'WORKSPACE_BLOCKED', preparedBlockers[0].message ?? 'the workspace is not ready after base/branch preparation')
            }
            if (typeof workspaceSnapshot.branch !== 'string' || workspaceSnapshot.branch.length === 0 ||
                typeof workspaceSnapshot.head !== 'string' || typeof workspaceSnapshot.base !== 'string') {
              throw new LedgerError('PR_PRECONDITION_MISSING', 'a real branch and commit range are required after base/branch preparation')
            }
            expectedHead = workspaceSnapshot.head
            ledger.updateOperation({
              projectId,
              expectedRevision: revisionOf(projectId),
              operationId,
              state: 'reserved',
              payload: {
                requirementId: payload.requirementId,
                snapshotId: payload.snapshotId,
                owner: targetRepository.owner,
                repo: targetRepository.repo,
                head: workspaceSnapshot.branch,
                base,
                expectedHead,
                status: 'reserved',
              },
            })
          } else if (typeof workspaceSnapshot.branch !== 'string' || workspaceSnapshot.branch.length === 0 ||
              typeof workspaceSnapshot.head !== 'string' || typeof workspaceSnapshot.base !== 'string') {
            throw new LedgerError('PR_PRECONDITION_MISSING', 'a real branch and commit range are required before preparing a pull request')
          }
          if (typeof workspace.commitAndPush === 'function') {
            const tasks = ledger.listTasks(projectId).filter((task) => task.requirementId === payload.requirementId)
            const paths = [...new Set(tasks.flatMap((task) => task.inScope ?? []))]
            if (paths.length === 0) throw new LedgerError('WORKSPACE_REQUIREMENT_UNKNOWN', 'the requirement has no declared file scope')
            const committed = await workspace.commitAndPush({
              projectId,
              requirementId: payload.requirementId,
              snapshotId: payload.snapshotId,
              paths,
              message: payload.title,
              operationId,
            })
            if (committed?.pushed !== true || typeof committed?.commit !== 'string') {
              throw new LedgerError('PR_COMMIT_REQUIRED', 'the reviewed commit was not pushed; no pull request was created')
            }
            expectedHead = committed.commit
            if (committed.snapshot) workspaceSnapshot = committed.snapshot
            ledger.updateOperation({
              projectId,
              expectedRevision: revisionOf(projectId),
              operationId,
              state: 'reserved',
              payload: {
                requirementId: payload.requirementId,
                snapshotId: payload.snapshotId,
                owner: targetRepository.owner,
                repo: targetRepository.repo,
                head: workspaceSnapshot.branch,
                base,
                expectedHead,
                commit: committed.commit,
                status: 'reserved',
              },
            })
          }
          pr = await github.createPullRequest({
            owner: targetRepository.owner,
            repo: targetRepository.repo,
            title: payload.title,
            head: workspaceSnapshot.branch,
            base,
            body: payload.body,
          })
          if (typeof pr?.head?.sha === 'string' && expectedHead !== null && pr.head.sha !== expectedHead) {
            settleOperation(projectId, operationId, 'uncertain', 'HEAD_MISMATCH')
            const mismatch = new LedgerError('VERSION_MISMATCH', 'the created pull request head does not match the reviewed commit')
            mismatch.operationId = operationId
            throw mismatch
          }
        } catch (error) {
          if (error instanceof LedgerError) {
            if (error.code === 'VERSION_MISMATCH') {
              settleOperation(projectId, operationId, 'uncertain', 'VERSION_MISMATCH')
            } else {
              settleOperation(projectId, operationId, 'failed', error.code)
            }
            error.operationId = error.operationId ?? operationId
            throw error
          }
          if (error?.name === 'GitHubMutationUncertainError') {
            settleOperation(projectId, operationId, 'uncertain', 'EXTERNAL_UNCERTAIN')
            const reconciled = await reconcilePullRequest(
              projectId, payload.requirementId, identity, workspaceSnapshot, expectedHead,
            )
            if (reconciled === null) {
              const uncertain = new LedgerError('PR_UNCERTAIN', 'the pull request outcome is unknown; read-only reconciliation found no unique match')
              uncertain.operationId = operationId
              throw uncertain
            }
            pr = reconciled
          } else if (error?.name === 'GitHubRequestError') {
            settleOperation(
              projectId, operationId,
              error.status === 403 ? 'permission_blocked' : 'failed',
              error.status === 403 ? 'PERMISSION_DENIED' : 'EXTERNAL_REJECTED',
            )
            const rejection = safeGitHubRejection(error, 'PR_REJECTED')
            rejection.operationId = operationId
            throw rejection
          } else {
            settleOperation(projectId, operationId, 'failed', 'PR_FAILED')
            throw new LedgerError('PR_FAILED', 'pull request preparation failed safely')
          }
        }
        const headCommit = typeof pr.head?.sha === 'string' && /^[0-9a-f]{7,64}$/iu.test(pr.head.sha)
          ? pr.head.sha
          : expectedHead
        settleOperation(projectId, operationId, 'completed')
        try {
          await linkPullRequest(projectId, payload.requirementId, {
            owner: targetRepository.owner,
            repo: targetRepository.repo,
            pr,
            snapshot: workspaceSnapshot,
            fallbackHead: headCommit,
          })
        } catch {
          const linkError = new LedgerError('PR_LINK_FAILED', 'the pull request exists but could not be linked to the requirement; reconcile before retrying')
          linkError.operationId = operationId
          throw linkError
        }
        return { result: { pr, eligibility }, operationId }
      }
      case 'pr.feedback.refresh': {
        if (!github || typeof github.listReviewFeedback !== 'function') {
          throw new LedgerError('HOST_UNSUPPORTED', 'the GitHub client is not assembled')
        }
        const requirement = findRequirementByPr(projectId, payload.prId)
        const pr = requirement.pr
        if (!['awaiting_merge', 'created'].includes(pr.state)) {
          throw new LedgerError('INVALID_STATE', 'feedback can only be refreshed for an open pull request')
        }
        if (!Number.isSafeInteger(pr.number)) throw new LedgerError('PR_NOT_FOUND', 'the pull request has no number')
        let feedback
        try {
          feedback = await github.listReviewFeedback({ owner: pr.owner, repo: pr.repo, pullNumber: pr.number })
        } catch (error) {
          throw safeGitHubRejection(error, 'PR_FEEDBACK_UNAVAILABLE')
        }
        const updated = ledger.setRequirementPr({
          projectId,
          expectedRevision: revisionOf(projectId),
          requirementId: requirement.id,
          pr: {
            ...pr,
            feedback: feedback.items,
            feedbackTruncated: feedback.truncated,
          },
        })
        return {
          result: {
            feedback: { items: feedback.items, truncated: feedback.truncated },
            summary: summarizeFeedback(feedback.items),
            autoRepair: false,
            autoReply: false,
            pr: updated.requirement.pr,
          },
        }
      }
      case 'pr.feedback.decide': {
        const requirement = findRequirementByPr(projectId, payload.prId)
        const decided = ledger.recordPrFeedbackDecision({
          projectId,
          expectedRevision: revisionOf(projectId),
          requirementId: requirement.id,
          prId: payload.prId,
          feedbackIds: payload.feedbackIds,
          decision: payload.decision,
        })
        const repairTaskIds = []
        let reverifyTaskId = null
        let engineerId = null
        let reviewerId = null
        if (payload.decision === 'repair') {
          const ids = [...payload.feedbackIds].sort((left, right) => left - right)
          const seed = sha256(`${projectId}|${payload.prId}|${ids.join(',')}`)
          const tasks = ledger.listTasks(projectId).filter((task) => task.requirementId === requirement.id)
          const implementation = tasks.filter((task) => ['implementation', 'repair'].includes(task.kind)).at(-1)
          const review = tasks.filter((task) => task.kind === 'review').at(-1)
          const implementationAttempts = implementation
            ? ledger.listAttempts(projectId).filter((attempt) => attempt.taskId === implementation.id)
            : []
          const reviewAttempts = review
            ? ledger.listAttempts(projectId).filter((attempt) => attempt.taskId === review.id)
            : []
          engineerId = implementationAttempts.at(-1)?.memberId ?? null
          reviewerId = reviewAttempts.at(-1)?.memberId ?? null
          const dependencies = [implementation, review]
            .filter((task) => task !== undefined && task.state === 'completed')
            .map((task) => task.id)
          const repairId = `repair-${seed.slice(0, 20)}`
          const existingRepair = tasks.find((task) => task.id === repairId)
          if (existingRepair === undefined) {
            const added = ledger.addTask({
              projectId,
              expectedRevision: revisionOf(projectId),
              id: repairId,
              requirementId: requirement.id,
              title: `修复 PR #${decided.requirement.pr.number} 反馈 ${ids.join(',')}`,
              kind: 'repair',
              dependencies,
              inScope: implementation?.inScope ?? [],
              acceptanceCriteria: implementation?.acceptanceCriteria ?? [],
              preferredMemberId: engineerId,
            })
            repairTaskIds.push(added.task.id)
          } else {
            repairTaskIds.push(existingRepair.id)
          }
          const reverifyId = `reverify-${seed.slice(0, 20)}`
          const existingReverify = tasks.find((task) => task.id === reverifyId)
          if (existingReverify === undefined) {
            const added = ledger.addTask({
              projectId,
              expectedRevision: revisionOf(projectId),
              id: reverifyId,
              requirementId: requirement.id,
              title: `复验 PR #${decided.requirement.pr.number} 返修`,
              kind: 'review',
              dependencies: [repairId],
              inScope: [],
              acceptanceCriteria: implementation?.acceptanceCriteria ?? [],
              preferredMemberId: reviewerId,
            })
            reverifyTaskId = added.task.id
          } else {
            reverifyTaskId = existingReverify.id
          }
          if (decided.requirement.state === 'awaiting_merge') {
            try {
              ledger.setRequirementState({
                projectId,
                expectedRevision: revisionOf(projectId),
                requirementId: requirement.id,
                state: 'active',
              })
            } catch {
              // Another business requirement may currently own the slot; the
              // repair tasks stay pending and dispatch stays gated.
            }
          }
        }
        return {
          result: {
            decision: payload.decision,
            repairRequested: payload.decision === 'repair',
            repairTaskIds,
            reverifyTaskId,
            engineerId,
            reviewerId,
            autoReply: false,
            pr: decided.requirement.pr,
          },
        }
      }
      case 'pr.merge.notice': {
        if (!github || typeof github.getPullRequest !== 'function') {
          throw new LedgerError('HOST_UNSUPPORTED', 'the GitHub client is not assembled')
        }
        const requirement = findRequirementByPr(projectId, payload.prId)
        const pr = requirement.pr
        if (pr.state === 'merged') {
          return { result: { merged: true, alreadyRecorded: true, pr } }
        }
        if (!Number.isSafeInteger(pr.number)) throw new LedgerError('PR_NOT_FOUND', 'the pull request has no number')
        let data
        try {
          data = await github.getPullRequest({ owner: pr.owner, repo: pr.repo, pullNumber: pr.number })
        } catch (error) {
          throw safeGitHubRejection(error, 'PR_VERIFY_FAILED')
        }
        if (data.merged !== true) {
          throw new LedgerError('MERGE_NOT_VERIFIED', 'GitHub reports the pull request is not merged; no local state was changed')
        }
        if (data.head?.sha !== pr.headCommit) {
          throw new LedgerError('VERSION_MISMATCH', 'the merged head does not match the independently accepted version')
        }
        const recorded = ledger.recordUserMergeNotice({
          projectId,
          expectedRevision: revisionOf(projectId),
          requirementId: requirement.id,
          prId: payload.prId,
          headCommit: pr.headCommit,
        })
        return { result: { merged: true, pr: data, requirement: recorded.requirement } }
      }
      case 'team.policy.get': {
        const team = project.settings.team ?? { mode: 'adaptive', maxEngineers: 4, maxReviewers: 1, maxCritics: 1, autoScale: true, continuousMembers: true }
        return { result: { team } }
      }
      case 'team.scale': {
        if (!isPlainObject(payload) || !['engineer', 'reviewer', 'critic'].includes(payload.role)) throw new LedgerError('INVALID_INPUT', 'team.scale role is invalid')
        if (!Number.isSafeInteger(payload.count) || payload.count < 1 || payload.count > 8) throw new LedgerError('INVALID_INPUT', 'team.scale count must be 1..8')
        if (typeof payload.reason !== 'string' || payload.reason.trim().length === 0) throw new LedgerError('INVALID_INPUT', 'team.scale reason is required')
        const scaled = ledger.requestMemberSlot({ projectId, role: payload.role, count: payload.count, reason: payload.reason, actorMemberId: actor.memberId })
        const started = []
        try {
          for (const member of scaled.members) {
            if (typeof host?.startMemberAgent !== 'function') throw new LedgerError('HOST_UNSUPPORTED', 'the host cannot start persistent members')
            const value = await host.startMemberAgent({
              projectId, memberId: member.id, parentSessionId: project.sessionId, cwd: project.workspace,
            })
            started.push(value)
          }
        } catch (error) {
          for (const member of scaled.members) {
            try { ledger.requestMemberRetirement({ projectId, memberId: member.id, reason: 'scale rollback' }) } catch { /* preserve original failure */ }
          }
          throw new LedgerError('TEAM_SCALE_PARTIAL', 'some members were created before the host start failed; inspect pending retirements')
        }
        return { result: { members: ledger.listMembers(projectId).filter((member) => scaled.members.some((created) => created.id === member.id)), started, team: scaled.policy } }
      }
      case 'team.retire': {
        if (!isPlainObject(payload) || typeof payload.memberId !== 'string' || payload.memberId.length === 0) throw new LedgerError('INVALID_INPUT', 'team.retire memberId is required')
        if (typeof payload.reason !== 'string' || payload.reason.trim().length === 0) throw new LedgerError('INVALID_INPUT', 'team.retire reason is required')
        const retirement = ledger.requestMemberRetirement({ projectId, memberId: payload.memberId, reason: payload.reason })
        if (retirement.state === 'pending' && typeof host?.stopMember === 'function') {
          const stopped = await host.stopMember({
            projectId,
            memberId: retirement.member.id,
            attemptId: retirement.member.currentAttemptId ?? null,
            sessionId: retirement.member.sessionId,
            reason: payload.reason,
          })
          return { result: { retirement, quiescence: { state: 'requested', controlId: stopped?.controlId ?? null } } }
        }
        return { result: { retirement } }
      }
      default:
        throw new LedgerError('INVALID_INPUT', 'unsupported action')
    }
  }

  async function act(actor, envelope) {
    let normalized
    try {
      assertAction(envelope)
      if (envelope.type === 'project.create') {
        normalized = normalizeActor(null, actor)
      } else {
        normalized = normalizeActor(envelope.projectId, actor)
      }
      permission(normalized, envelope.type)
      const lookupProjectId = envelope.type === 'project.create' ? envelope.payload.id : envelope.projectId
      if (lookupProjectId !== null && lookupProjectId !== undefined && ledger.getProject(lookupProjectId) !== undefined) {
        const replay = ledger.findRequest({
          projectId: lookupProjectId, requestId: envelope.requestId, actorKey: normalized.key,
        })
        if (replay !== undefined) {
          const payloadHash = sha256(stableStringify({ type: envelope.type, payload: envelope.payload }))
          if (replay.type !== envelope.type || replay.payloadHash !== payloadHash) {
            throw new LedgerError('REQUEST_ID_REUSED', 'this requestId was used for a different action payload')
          }
          return replay.response
        }
      }
      if (envelope.type !== 'project.create') {
        const current = ledger.getProject(envelope.projectId)
        if (current !== undefined && envelope.expectedRevision !== current.revision) {
          throw new LedgerError('REVISION_CONFLICT', 'the action expectedRevision is stale; reload before acting')
        }
      }
      const outcome = await handle(normalized, envelope)
      const targetProjectId = outcome.projectId ?? envelope.projectId
      const project = ledger.getProject(targetProjectId)
      const response = {
        ok: true,
        contractVersion: CONTRACT_VERSION,
        projectId: targetProjectId,
        revision: project.revision,
        result: {
          ...(envelope.type.startsWith('team.') ? (outcome.result ?? {}) : {}),
          ...(outcome.result?.pendingCaptain ? { pendingCaptain: true, launch: outcome.result.launch ?? null } : {}),
          ...(outcome.result?.pendingMember ? { pendingMember: true, launch: outcome.result.launch ?? null } : {}),
          ...(outcome.result?.taskId ? { taskId: outcome.result.taskId } : {}),
          ...(outcome.result?.attemptId ? { attemptId: outcome.result.attemptId } : {}),
          ...(outcome.result?.invocation ? { invocation: outcome.result.invocation } : {}),
          ...(outcome.result?.requirement ? { requirement: outcome.result.requirement } : {}),
          ...(outcome.result?.revisionRecord ? { revisionRecord: outcome.result.revisionRecord } : {}),
          ...(outcome.result?.impact ? { impact: outcome.result.impact } : {}),
          ...(outcome.result?.plan ? { plan: outcome.result.plan } : {}),
          ...(outcome.result?.handoff ? { handoff: outcome.result.handoff } : {}),
          ...(outcome.result?.review ? { review: outcome.result.review } : {}),
          ...(outcome.result?.critic ? { critic: outcome.result.critic } : {}),
          ...(outcome.result?.evidenceId ? {
            evidenceId: outcome.result.evidenceId,
            commandId: outcome.result.commandId ?? null,
            snapshotId: outcome.result.snapshotId ?? null,
            status: outcome.result.status ?? null,
            outcome: outcome.result.outcome ?? null,
            exitCode: outcome.result.exitCode ?? null,
            envDigest: outcome.result.envDigest ?? null,
            inputsDigest: outcome.result.inputsDigest ?? null,
            normativeSetDigest: outcome.result.normativeSetDigest ?? null,
            observedEnv: outcome.result.observedEnv ?? null,
            ...(outcome.result.failureReason ? { failureReason: outcome.result.failureReason } : {}),
            outputPreview: outcome.result.outputPreview ?? '',
          } : {}),
          ...(outcome.result?.background ? {
            background: true,
            pending: true,
            activityId: outcome.result.activityId ?? null,
            verificationOperationId: outcome.result.operationId ?? null,
            commandId: outcome.result.commandId ?? null,
            snapshotId: outcome.result.snapshotId ?? null,
            status: outcome.result.status ?? null,
            outcome: outcome.result.outcome ?? null,
            inputsDigest: outcome.result.inputsDigest ?? null,
            envDigest: outcome.result.envDigest ?? null,
            normativeSetDigest: outcome.result.normativeSetDigest ?? null,
            observedEnv: outcome.result.observedEnv ?? null,
          } : {}),
          snapshot: snapshotFor(normalized.kind === 'user' ? { kind: 'user' } : normalized, targetProjectId),
          operationId: outcome.operationId ?? outcome.result?.operationId ?? null,
          exportData: outcome.exportData ?? null,
        },
      }
      ledger.recordRequest({
        projectId: targetProjectId,
        requestId: envelope.requestId,
        actorKey: normalized.key,
        type: envelope.type,
        payloadHash: sha256(stableStringify({ type: envelope.type, payload: envelope.payload })),
        response,
      })
      return response
    } catch (error) {
      const code = error instanceof LedgerError ? error.code : 'INTERNAL_ERROR'
      const blocker = sanitizeBlockerForResponse(error?.blocker)
      return {
        ok: false,
        contractVersion: CONTRACT_VERSION,
        projectId: envelope?.projectId ?? null,
        error: {
          code,
          message: redactSensitiveText(error instanceof LedgerError ? error.message : 'internal error')
            .replace(/[A-Za-z]:[\\/][^\s"',;}\]]*/gu, '<workspace>'),
          retryable: RETRYABLE_CODES.has(code),
          operationId: error?.operationId ?? null,
          ...(blocker ? { ...blocker, blocker } : {}),
        },
        revision: null,
      }
    }
  }

  function dispose() {
    return { disposed: true }
  }

  return {
    getSnapshot, act, dispose, contractVersion: CONTRACT_VERSION,
    recordSessionDraft, getSessionDraft, getSessionView, startSessionTeam,
    confirmCaptainLaunch, failCaptainLaunch,
  }
}
