import test from 'node:test'
import assert from 'node:assert/strict'

import { createAcceptance } from '../src/core/acceptance.js'
import { computeVerifyCommandDigest } from '../src/core/contracts.js'
import { openLedger } from '../src/core/ledger.js'

/**
 * A fake host evidence store. Only receipts registered inside this closure are
 * trusted; the `register` function is never reachable from an action payload.
 */
function createEvidenceStore() {
  const trusted = new Set()
  const records = new Map()
  return {
    register(record) {
      records.set(record.id, record)
      trusted.add(record.id)
      return record
    },
    isTrusted(id) {
      return trusted.has(id)
    },
    get(id) {
      return records.get(id) ?? null
    },
  }
}

function registerMember(ledger, project, id, role) {
  return ledger.upsertMember({
    projectId: project.id,
    expectedRevision: project.revision,
    id,
    role,
    sessionId: `session-${id}`,
    activity: 'idle',
  }).project
}

function setupReview(options = {}) {
  const ledger = openLedger(':memory:', options.clock ? { now: options.clock } : {})
  const evidenceStore = createEvidenceStore()
  const acceptance = createAcceptance({ ledger, evidenceStore })
  const requirementId = 'req-1'
  let project = ledger.createProject({ id: 'project-acceptance', name: '验收项目', workspace: process.cwd(), goal: '验证独立验收' })
  project = ledger.startProject(project.id, project.revision)
  project = ledger.addRequirement({
    projectId: project.id,
    expectedRevision: project.revision,
    id: requirementId,
    title: '村户档案与本地存储',
    acceptanceCriteria: [{ id: 'crit-1', text: '本地存储可读写', required: true, commandIds: options.requirementCommands ?? ['cmd-1'] }],
  }).project
  if (options.criticalPaths) {
    project = ledger.updateSettings(project.id, project.revision, {
      critic: { criticalPaths: options.criticalPaths },
    })
  }
  const cmdDef = (id) => ({ id, executable: 'node', args: ['--version'] })
  const impl1CmdIds = [...new Set(['cmd-1', ...(options.taskCommands ?? []), ...(options.requirementCommands ?? [])])]
  project = ledger.addTask({
    projectId: project.id,
    expectedRevision: project.revision,
    id: 'impl-1',
    requirementId,
    title: '实现本地存储',
    kind: 'implementation',
    inScope: options.implInScope ?? ['src/core/ledger.js'],
    acceptanceCriteria: [{ id: 'crit-1', text: '本地存储可读写', required: true, commandIds: options.taskCommands ?? ['cmd-1'] }],
    verifyCommands: impl1CmdIds.map(cmdDef),
  }).project
  if (options.second) {
    const impl2Cmds = options.verifyCommands ?? (options.unmapped ? [cmdDef('cmd-1')] : [cmdDef('cmd-1')])
    project = ledger.addTask({ projectId: project.id, expectedRevision: project.revision,
      id: 'impl-2', requirementId, title: 'Second component', kind: options.secondKind ?? 'implementation',
      verifyCommands: impl2Cmds,
      acceptanceCriteria: options.unmapped ? [] : [{ id: options.second, text: 'Second check', commandIds: ['cmd-1'] }],
    }).project
  }
  project = ledger.addTask({
    projectId: project.id,
    expectedRevision: project.revision,
    id: 'review-1',
    requirementId,
    title: '独立验收',
    kind: 'review',
    dependencies: options.targets ?? ['impl-1'],
  }).project
  for (const [id, role] of [['engineer', 'engineer'], ['reviewer', 'reviewer'], ['critic', 'critic'], ['captain', 'captain']]) {
    project = registerMember(ledger, project, id, role)
  }
  let started = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'impl-1', memberId: 'engineer' })
  project = started.project
  const implAttemptId = started.attempt.id
  const snapshotId = options.snapshotId ?? 'snap-1'
  project = ledger.recordSnapshot({
    projectId: project.id,
    expectedRevision: project.revision,
    id: snapshotId,
    requirementId,
    repositoryRoot: import.meta.dirname,
    headCommit: 'head-commit-1',
    baseCommit: 'base-commit-1',
    treeDigest: 'tree-digest-1',
    dirtyDigest: 'dirty-digest-1',
  }).project
  const evidence = {
    id: options.evidenceId ?? 'ev-1',
    projectId: project.id,
    taskId: 'impl-1',
    attemptId: implAttemptId,
    sessionId: 'session-engineer',
    snapshotId,
    kind: 'command',
    source: 'host_tool',
    toolCallId: 'tool-call-1',
    commandId: 'cmd-1',
    commandDigest: computeVerifyCommandDigest(cmdDef('cmd-1')),
    exitCode: options.evidenceStatus === 'unknown' ? null : 0,
    status: options.evidenceStatus ?? 'passed',
  }
  evidenceStore.register(evidence)
  project = ledger.recordEvidence({ projectId: project.id, expectedRevision: project.revision, evidence }).project
  project = ledger.finishTask({
    projectId: project.id, expectedRevision: project.revision, taskId: 'impl-1',
    attemptId: implAttemptId, memberId: 'engineer', status: 'completed', evidenceIds: [evidence.id],
  }).project
  project = ledger.recordAttemptQuiescence({
    projectId: project.id, expectedRevision: project.revision, attemptId: implAttemptId,
  }).project
  if (options.second && !options.pending) {
    const memberId = options.secondKind === 'verification' ? 'reviewer' : 'engineer'
    const second = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'impl-2', memberId })
    const receipt = { ...evidence, id: 'ev-2', sessionId: `session-${memberId}`, taskId: 'impl-2', attemptId: second.attempt.id, toolCallId: 'tool-call-2' }
    evidenceStore.register(receipt)
    project = ledger.recordEvidence({ projectId: project.id, expectedRevision: second.project.revision, evidence: receipt }).project
    const verifiedQualityEvidence = options.secondKind === 'verification' && acceptance.verifyQualityTaskEvidence({
      projectId: project.id, task: ledger.getTask(project.id, 'impl-2'), evidenceIds: ['ev-2'],
    }).length === 1
    project = ledger.finishTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'impl-2', verifiedQualityEvidence,
      attemptId: second.attempt.id, memberId, status: 'completed', evidenceIds: ['ev-2'] }).project
    project = ledger.recordAttemptQuiescence({ projectId: project.id, expectedRevision: project.revision, attemptId: second.attempt.id }).project
  }
  started = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'review-1', memberId: 'reviewer' })
  project = started.project
  return {
    ledger,
    evidenceStore,
    acceptance,
    project,
    projectId: project.id,
    requirementId,
    implAttemptId,
    implTaskId: 'impl-1',
    reviewTaskId: 'review-1',
    reviewAttemptId: started.attempt.id,
    snapshotId,
    evidenceId: evidence.id,
    reviewerActor: {
      kind: 'member', projectId: project.id, memberId: 'reviewer', sessionId: 'session-reviewer', attemptId: started.attempt.id,
    },
  }
}

function draftInput(fixture, overrides = {}) {
  return {
    projectId: fixture.projectId,
    taskId: fixture.reviewTaskId,
    attemptId: fixture.reviewAttemptId,
    snapshotId: fixture.snapshotId,
    criteria: [{
      criterionId: 'crit-1',
      status: 'passed',
      evidenceIds: [fixture.evidenceId],
      commandIds: ['cmd-1'],
      reason: 'verified acceptance criterion against trusted host receipt',
      businessBasis: 'implementation matches requirement business specification',
      normativeCheck: 'none: no mounted norms',
    }],
    findings: [],
    evidenceIds: [],
    ...overrides,
  }
}

function settleAttempt(fixture, attemptId = fixture.reviewAttemptId) {
  const attempt = fixture.ledger.getAttempt(fixture.projectId, attemptId)
  if (attempt && attempt.quiescentAt == null) {
    fixture.project = fixture.ledger.recordAttemptQuiescence({
      projectId: fixture.projectId,
      expectedRevision: saveRevision(fixture),
      attemptId,
    }).project
  }
}

for (const [name, options, claimed] of [
  ['requirement commands cannot be weakened by the task', { requirementCommands: ['cmd-2'] }, ['cmd-1']],
  ['empty review command list cannot erase a task check', { taskCommands: ['cmd-2'] }, []],
  ['every listed check needs a passed receipt', { taskCommands: ['cmd-1', 'cmd-2'] }, ['cmd-1', 'cmd-2']],
]) {
  test(name, () => {
    const f = setupReview(options)
    try {
      const input = draftInput(f)
      input.criteria[0].commandIds = claimed
      assert.throws(() => f.acceptance.submitDraft(f.reviewerActor, input),
        error => error.code === 'EVIDENCE_REQUIRED' && error.message.includes('cmd-2'))
      assert.equal(f.ledger.listReviews(f.projectId).length, 0)
    } finally { f.ledger.close() }
  })
}

test('combined checks accept complete receipts and reject a failed second check', () => {
  const f = setupReview({ requirementCommands: ['cmd-2'] })
  try {
    const input = draftInput(f)
    const second = {
      ...f.evidenceStore.get(f.evidenceId),
      commandId: 'cmd-2',
      commandDigest: computeVerifyCommandDigest({ id: 'cmd-2', executable: 'node', args: ['--version'] }),
      toolCallId: 'tool-2',
      id: 'ev-2',
    }
    f.evidenceStore.register({ ...second, status: 'failed', exitCode: 1 })
    input.criteria[0].evidenceIds.push(second.id)
    assert.throws(() => f.acceptance.submitDraft(f.reviewerActor, input), { code: 'EVIDENCE_REQUIRED' })
    f.evidenceStore.register({ ...second, id: 'ev-3', toolCallId: 'tool-3' })
    input.criteria[0].evidenceIds.push('ev-3')
    const { review } = f.acceptance.submitDraft(f.reviewerActor, input)
    assert.equal(f.acceptance.finalize(f.reviewerActor, { projectId: f.projectId, draftId: review.id, verdict: 'pass' }).review.verdict, 'pass')
  } finally { f.ledger.close() }
})

test('extra requirement command cannot bypass D03 when the receipts are trusted and the target has no local criterion command list', () => {
  const f = setupReview({ requirementCommands: ['cmd-2'], taskCommands: [] })
  try {
    const first = { ...f.evidenceStore.get(f.evidenceId), specVersion: 1 }
    f.evidenceStore.register(first)
    const second = {
      ...first,
      commandId: 'cmd-2',
      commandDigest: computeVerifyCommandDigest({ id: 'cmd-2', executable: 'node', args: ['--version'] }),
      toolCallId: 'tool-extra-invalid',
      id: 'ev-extra-invalid',
    }
    f.evidenceStore.register(second)
    f.ledger.recordEvidence({ projectId: f.projectId, expectedRevision: saveRevision(f), evidence: second })
    const input = draftInput(f)
    input.criteria[0].commandIds = []
    input.criteria[0].evidenceIds.push(second.id)
    // Only a completed target receipt exists for cmd-2; neither it nor cmd-1 is
    // reusable for the next requirement version without explicit D03 proof.
    f.ledger.updateRequirement({
      projectId: f.projectId, expectedRevision: saveRevision(f), requirementId: f.requirementId,
      title: '需要重新验证的版本', sourceRef: 'user-request-v2', reason: 'new required check',
    })
    assert.throws(() => f.acceptance.submitDraft(f.reviewerActor, input), { code: 'EVIDENCE_REUSE_UNPROVEN' })
    assert.equal(f.ledger.listReviews(f.projectId).length, 0)
  } finally { f.ledger.close() }
})

test('unmapped criteria still require a trusted receipt', () => {
  const f = setupReview({ requirementCommands: [], taskCommands: [] })
  try {
    const input = draftInput(f)
    delete input.criteria[0].commandIds
    input.criteria[0].evidenceIds = []
    assert.throws(() => f.acceptance.submitDraft(f.reviewerActor, input), { code: 'EVIDENCE_REQUIRED' })
    input.criteria[0].evidenceIds.push(f.evidenceId)
    assert.equal(f.acceptance.submitDraft(f.reviewerActor, input).review.state, 'ready_for_verdict')
  } finally { f.ledger.close() }
})

for (const stage of ['finalize', 'PR', 'blocked', 'needs_revision']) {
  test(`legacy review with missing requirement evidence: ${stage}`, () => {
    const f = setupReview({ requirementCommands: ['cmd-2'] })
    const { ledger, projectId, requirementId, snapshotId, acceptance } = f
    try {
      // Seed the persisted representation produced by older plugin versions.
      const { review } = ledger.recordReviewDraft({ ...draftInput(f), expectedRevision: saveRevision(f) })
      const decision = { projectId, draftId: review.id, verdict: 'pass', snapshotId }
      ledger.markReviewReadyForVerdict({ projectId, draftId: review.id, expectedRevision: saveRevision(f) })
      if (stage === 'finalize') {
        assert.throws(() => acceptance.finalize(f.reviewerActor, decision), { code: 'EVIDENCE_REQUIRED' })
      } else if (stage !== 'PR') {
        const result = acceptance.finalize(f.reviewerActor, { ...decision, verdict: stage, reason: 'Missing cmd-2' })
        assert.equal(result.review.verdict, stage)
        assert.equal(result.review.state, 'final')
      } else {
        ledger.commitReviewDecision({ ...decision, expectedRevision: saveRevision(f) })
        settleAttempt(f)
        assert.throws(() => acceptance.assertPrEligible(projectId, requirementId, snapshotId), { code: 'EVIDENCE_REQUIRED' })
      }
    } finally { ledger.close() }
  })
}

function saveRevision(fixture) {
  fixture.project = fixture.ledger.getProject(fixture.projectId)
  return fixture.project.revision
}

test('independent acceptance rejects forged, unattributed, stale and self-produced evidence', () => {
  const fixture = setupReview()
  const { ledger, acceptance, reviewerActor, projectId, reviewTaskId, reviewAttemptId, snapshotId } = fixture
  try {
    // A crafted JSON receipt that was never registered by the host boundary.
    assert.throws(
      () => acceptance.submitDraft(reviewerActor, draftInput(fixture, {
        criteria: [{ criterionId: 'crit-1', status: 'passed', evidenceIds: ['forged-evidence'], commandIds: ['cmd-1'], reason: 'forged check', businessBasis: 'forged basis', normativeCheck: 'none' }],
      })),
      error => error.code === 'EVIDENCE_UNTRUSTED',
    )
    // `passed` alone, without any evidence, is not acceptance.
    assert.throws(
      () => acceptance.submitDraft(reviewerActor, draftInput(fixture, {
        criteria: [{ criterionId: 'crit-1', status: 'passed', evidenceIds: [], commandIds: ['cmd-1'], reason: 'empty evidence', businessBasis: 'basis', normativeCheck: 'none' }],
      })),
      error => error.code === 'EVIDENCE_REQUIRED',
    )
    // A trusted receipt with an unsettled/unknown status cannot satisfy a criterion.
    const unknown = {
      id: 'ev-unknown', projectId, taskId: 'impl-1', attemptId: fixture.implAttemptId, sessionId: 'session-engineer',
      snapshotId, kind: 'command', source: 'host_tool', toolCallId: 'tool-call-2', commandId: 'cmd-1',
      exitCode: null, status: 'unknown',
    }
    fixture.evidenceStore.register(unknown)
    ledger.recordEvidence({ projectId, expectedRevision: saveRevision(fixture), evidence: unknown })
    assert.throws(
      () => acceptance.submitDraft(reviewerActor, draftInput(fixture, {
        criteria: [{ criterionId: 'crit-1', status: 'passed', evidenceIds: ['ev-unknown'], commandIds: ['cmd-1'], reason: 'unknown status', businessBasis: 'basis', normativeCheck: 'none' }],
      })),
      error => error.code === 'EVIDENCE_REQUIRED',
    )
    // The draft must be bound to the current product snapshot.
    assert.throws(
      () => acceptance.submitDraft(reviewerActor, draftInput(fixture, { snapshotId: 'snap-old' })),
      error => error.code === 'VERSION_MISMATCH',
    )
    assert.throws(
      () => acceptance.submitDraft(reviewerActor, draftInput(fixture, { taskId: 'impl-1' })),
      error => error.code === 'INVALID_STATE',
    )

    // A reviewer session that also implemented this requirement is not independent.
    fixture.project = ledger.upsertMember({
      projectId, expectedRevision: saveRevision(fixture), id: 'reviewer-intruder', role: 'reviewer',
      sessionId: 'session-engineer', activity: 'idle',
    }).project
    fixture.project = ledger.addTask({
      projectId, expectedRevision: saveRevision(fixture), id: 'review-2', requirementId: fixture.requirementId,
      title: '冒充实测', kind: 'review', dependencies: ['impl-1'],
    }).project
    const intruderStart = ledger.startTask({
      projectId, expectedRevision: saveRevision(fixture), taskId: 'review-2', memberId: 'reviewer-intruder',
    })
    assert.throws(
      () => acceptance.submitDraft({
        kind: 'member', projectId, memberId: 'reviewer-intruder', sessionId: 'session-engineer',
        attemptId: intruderStart.attempt.id,
      }, {
        projectId, taskId: 'review-2', attemptId: intruderStart.attempt.id, snapshotId,
        criteria: [{ criterionId: 'crit-1', status: 'passed', evidenceIds: [fixture.evidenceId], commandIds: ['cmd-1'] }],
        findings: [],
      }),
      error => error.code === 'REVIEWER_NOT_INDEPENDENT',
    )
  } finally {
    ledger.close()
  }
})

test('a final pass is version-bound evidence, and PR eligibility needs the workspace and authorization gates', () => {
  const fixture = setupReview()
  const { ledger, acceptance, reviewerActor, projectId, requirementId, snapshotId } = fixture
  try {
    const submitted = acceptance.submitDraft(reviewerActor, draftInput(fixture))
    assert.equal(submitted.review.state, 'ready_for_verdict')
    assert.equal(submitted.critic.required, false)
    const finalized = acceptance.finalize(reviewerActor, {
      projectId, draftId: submitted.review.id, verdict: 'pass', reason: '本地存储命令通过',
    })
    assert.equal(finalized.review.state, 'final')
    assert.equal(finalized.review.verdict, 'pass')
    settleAttempt(fixture)

    assert.throws(
      () => acceptance.assertPrEligible(projectId, requirementId, snapshotId),
      error => error.code === 'WORKSPACE_AUDIT_REQUIRED',
    )
    fixture.project = ledger.recordWorkspaceAudit({
      projectId, expectedRevision: saveRevision(fixture), requirementId, snapshotId,
      status: 'passed', diffPaths: ['src/core/ledger.js'], expectedPaths: ['src/core/ledger.js'],
    }).project
    assert.throws(
      () => acceptance.assertPrEligible(projectId, requirementId, snapshotId),
      error => error.code === 'AUTHORIZATION_REQUIRED',
    )
    fixture.project = ledger.updateAuthorization(projectId, saveRevision(fixture), {
      capabilities: ['dispatch', 'workspace_write', 'verification', 'github_push', 'github_pr'],
      sourceRef: { kind: 'user_command', id: 'user-command-1' },
    })
    const eligibility = acceptance.assertPrEligible(projectId, requirementId, snapshotId)
    assert.equal(eligibility.eligible, true)
    assert.equal(eligibility.snapshotId, snapshotId)
    assert.deepEqual(eligibility.taskIds, ['impl-1'])
    assert.ok(eligibility.evidenceIds.includes(fixture.evidenceId))

    // Any change to the product snapshot invalidates the accepted version.
    fixture.project = ledger.recordSnapshot({
      projectId, expectedRevision: saveRevision(fixture), id: 'snap-2', requirementId,
      repositoryRoot: import.meta.dirname, headCommit: 'head-commit-2', baseCommit: 'base-commit-1',
      treeDigest: 'tree-digest-2', dirtyDigest: 'dirty-digest-2',
    }).project
    assert.throws(
      () => acceptance.assertPrEligible(projectId, requirementId, 'snap-2'),
      error => error.code === 'ACCEPTANCE_BLOCKED' || error.code === 'VERSION_MISMATCH',
    )
  } finally {
    ledger.close()
  }
})

test('the five confirmed conditions trigger a Critic round and only the real user can mark user_requested', () => {
  // 1. severe_finding
  let fixture = setupReview()
  try {
    const submitted = fixture.acceptance.submitDraft(fixture.reviewerActor, draftInput(fixture, {
      findings: [{ id: 'finding-1', severity: 'high', problem: '证据不足', requiredFix: '补充真实命令' }],
    }))
    assert.equal(submitted.critic.required, true)
    assert.ok(submitted.critic.reasons.includes('severe_finding'))
    assert.equal(submitted.review.state, 'critic_pending')
    assert.ok(submitted.critic.criticTaskId.startsWith('critic-'))
  } finally {
    fixture.ledger.close()
  }

  // 2. substantive_dispute: the engineer's own passed receipt contradicts a failed criterion.
  fixture = setupReview()
  try {
    const submitted = fixture.acceptance.submitDraft(fixture.reviewerActor, draftInput(fixture, {
      criteria: [{ criterionId: 'crit-1', status: 'failed', evidenceIds: [fixture.evidenceId], commandIds: ['cmd-1'] }],
    }))
    assert.ok(submitted.critic.reasons.includes('substantive_dispute'))
  } finally {
    fixture.ledger.close()
  }

  // 4. critical_rule_changed
  fixture = setupReview({ criticalPaths: ['src/core/merge.js'], implInScope: ['src/core/merge.js'] })
  try {
    const submitted = fixture.acceptance.submitDraft(fixture.reviewerActor, draftInput(fixture))
    assert.ok(submitted.critic.reasons.includes('critical_rule_changed'))
  } finally {
    fixture.ledger.close()
  }

  // 5. user_requested, with a real user vs captain distinction.
  fixture = setupReview()
  try {
    const submitted = fixture.acceptance.submitDraft(fixture.reviewerActor, draftInput(fixture))
    assert.equal(submitted.review.state, 'ready_for_verdict')
    assert.throws(
      () => fixture.acceptance.decideCritic(
        { kind: 'member', projectId: fixture.projectId, memberId: 'captain' },
        { projectId: fixture.projectId, draftId: submitted.review.id, reasonCodes: ['user_requested'] },
      ),
      error => error.code === 'FORBIDDEN',
    )
    const requested = fixture.acceptance.decideCritic(
      { kind: 'user' },
      { projectId: fixture.projectId, draftId: submitted.review.id, reasonCodes: ['user_requested'] },
    )
    assert.equal(requested.review.state, 'critic_pending')
    assert.ok(requested.review.criticReasons.includes('user_requested'))
  } finally {
    fixture.ledger.close()
  }
})

test('repeat failure triggers after a repair attempt still fails re-review', () => {
  const fixture = setupReview({ evidenceStatus: 'failed' })
  const { ledger, acceptance, reviewerActor, projectId, requirementId } = fixture
  try {
    const firstDraft = acceptance.submitDraft(reviewerActor, draftInput(fixture, {
      criteria: [{ criterionId: 'crit-1', status: 'failed', evidenceIds: [], commandIds: [] }],
      findings: [],
    }))
    assert.equal(firstDraft.review.state, 'ready_for_verdict')
    acceptance.finalize(reviewerActor, {
      projectId, draftId: firstDraft.review.id, verdict: 'needs_revision', reason: '本地存储未实现',
    })

    fixture.project = ledger.addTask({
      projectId, expectedRevision: saveRevision(fixture), id: 'repair-1', requirementId,
      title: '返修本地存储', kind: 'repair', dependencies: ['impl-1'],
    }).project
    let started = ledger.startTask({
      projectId, expectedRevision: saveRevision(fixture), taskId: 'repair-1', memberId: 'engineer',
    })
    fixture.project = ledger.finishTask({
      projectId, expectedRevision: started.project.revision, taskId: 'repair-1',
      attemptId: started.attempt.id, memberId: 'engineer', status: 'completed',
    }).project
    fixture.project = ledger.addTask({
      projectId, expectedRevision: saveRevision(fixture), id: 'review-2', requirementId,
      title: '复验本地存储', kind: 'review', dependencies: ['impl-1'],
    }).project
    fixture.project = ledger.recordSnapshot({
      projectId, expectedRevision: saveRevision(fixture), id: 'snap-2', requirementId,
      repositoryRoot: import.meta.dirname, headCommit: 'head-commit-2', baseCommit: 'base-commit-1',
      treeDigest: 'tree-digest-2', dirtyDigest: 'dirty-digest-2',
    }).project
    started = ledger.startTask({
      projectId, expectedRevision: saveRevision(fixture), taskId: 'review-2', memberId: 'reviewer',
    })
    fixture.project = started.project
    const secondDraft = acceptance.submitDraft({
      kind: 'member', projectId, memberId: 'reviewer', sessionId: 'session-reviewer', attemptId: started.attempt.id,
    }, {
      projectId, taskId: 'review-2', attemptId: started.attempt.id, snapshotId: 'snap-2',
      criteria: [{ criterionId: 'crit-1', status: 'failed', evidenceIds: [], commandIds: [] }],
      findings: [],
    })
    assert.ok(secondDraft.critic.reasons.includes('repeat_failure'), JSON.stringify(secondDraft.critic.reasons))
    assert.equal(secondDraft.review.state, 'critic_pending')
  } finally {
    ledger.close()
  }
})

test('Critic is independent, blocks passing with open blocking findings, and a challenged draft needs a recorded resolution (plus D02 rebuttal for Critic findings)', () => {
  const fixture = setupReview()
  const { ledger, acceptance, projectId, reviewerActor, requirementId } = fixture
  try {
    const submitted = acceptance.submitDraft(reviewerActor, draftInput(fixture, {
      findings: [{ id: 'finding-1', severity: 'blocker', problem: '未证明离线能力', requiredFix: '补充断网运行证据' }],
    }))
    const criticTaskId = submitted.critic.criticTaskId
    const criticTask = ledger.getTask(projectId, criticTaskId)
    assert.equal(criticTask.kind, 'critic')
    const started = ledger.startTask({
      projectId, expectedRevision: saveRevision(fixture), taskId: criticTaskId, memberId: 'critic',
    })
    fixture.project = started.project
    const criticActor = {
      kind: 'member', projectId, memberId: 'critic', sessionId: 'session-critic', attemptId: started.attempt.id,
    }
    // The reviewer cannot act as the critic of the same draft.
    fixture.project = ledger.upsertMember({
      projectId, expectedRevision: saveRevision(fixture), id: 'critic-second', role: 'critic',
      sessionId: 'session-critic-second', activity: 'idle',
    }).project
    assert.throws(
      () => acceptance.submitCritic({
        kind: 'member', projectId, memberId: 'reviewer', sessionId: 'session-reviewer', attemptId: started.attempt.id,
      }, { projectId, draftId: submitted.review.id, position: 'agree' }),
      error => error.code === 'FORBIDDEN',
    )
    const critique = acceptance.submitCritic(criticActor, {
      projectId, draftId: submitted.review.id, position: 'agree', findings: [], evidenceIds: [],
    })
    assert.equal(critique.review.state, 'ready_for_verdict')
    assert.equal(critique.review.critic.position, 'agree')
    // C03: Even when Critic agrees, an open blocker finding on the draft CANNOT finalize('pass')!
    assert.throws(
      () => acceptance.finalize(reviewerActor, {
        projectId, draftId: submitted.review.id, verdict: 'pass', reason: '试图带着 blocker 放行',
      }),
      error => error.code === 'FINDING_UNRESOLVED',
    )
    const returned = acceptance.finalize(reviewerActor, {
      projectId, draftId: submitted.review.id, verdict: 'needs_revision', reason: '存在阻塞问题需返修',
    })
    assert.equal(returned.review.verdict, 'needs_revision')
    assert.equal(ledger.getTask(projectId, criticTaskId).state, 'completed')
    assert.ok(requirementId)

    // Challenge without explanation blocks a pass; with Critic finding, D02 dismissedFindings rebuttal with trusted evidence is required.
    const second = setupReview()
    try {
      const draft = second.acceptance.submitDraft(second.reviewerActor, draftInput(second, {
        findings: [],
      }))
      const reqCrit = second.acceptance.decideCritic({ kind: 'user' }, {
        projectId: second.projectId, draftId: draft.review.id, reasonCodes: ['user_requested'],
      })
      const criticStart = second.ledger.startTask({
        projectId: second.projectId,
        expectedRevision: second.ledger.getProject(second.projectId).revision,
        taskId: reqCrit.critic.criticTaskId,
        memberId: 'critic',
      })
      const challenged = second.acceptance.submitCritic({
        kind: 'member', projectId: second.projectId, memberId: 'critic', sessionId: 'session-critic',
        attemptId: criticStart.attempt.id,
      }, {
        projectId: second.projectId, draftId: draft.review.id, position: 'challenge',
        findings: [{ severity: 'high', category: 'defect', problem: '疑似边界遗漏', requiredFix: '核查证据' }],
        evidenceIds: [],
      })
      assert.equal(challenged.review.critic.position, 'challenge')
      const criticFid = challenged.review.critic.findings[0].id
      assert.throws(
        () => second.acceptance.finalize(second.reviewerActor, {
          projectId: second.projectId, draftId: draft.review.id, verdict: 'pass', reason: '口头驳回但无结构化反驳',
        }),
        error => error.code === 'FINDING_UNRESOLVED',
      )
      assert.throws(
        () => second.acceptance.finalize(second.reviewerActor, {
          projectId: second.projectId, draftId: draft.review.id, verdict: 'pass', reason: '',
          dismissedFindings: [{ findingId: criticFid, disposition: 'false_positive', rebuttalReason: 'ev-1 已覆盖', evidenceIds: ['ev-1'] }],
        }),
        error => error.code === 'CRITIC_UNRESOLVED',
      )
      const passed = second.acceptance.finalize(second.reviewerActor, {
        projectId: second.projectId, draftId: draft.review.id, verdict: 'pass',
        reason: '已核对 Critic 反证并附主机证据',
        dismissedFindings: [{ findingId: criticFid, disposition: 'false_positive', rebuttalReason: 'ev-1 已证明该边界已覆盖', evidenceIds: ['ev-1'] }],
      })
      assert.equal(passed.review.verdict, 'pass')
    } finally {
      second.ledger.close()
    }
  } finally {
    ledger.close()
  }
})

test('retrying a rejected review cannot change the targets of its recorded verdict', () => {
  const fixture = setupReview({ evidenceStatus: 'failed' })
  const { ledger, acceptance, reviewerActor, projectId } = fixture
  try {
    const draft = acceptance.submitDraft(reviewerActor, draftInput(fixture, {
      criteria: [{ criterionId: 'crit-1', status: 'failed', evidenceIds: [], commandIds: [] }],
    }))
    acceptance.finalize(reviewerActor, { projectId, draftId: draft.review.id, verdict: 'needs_revision', reason: 'Missing behavior' })
    const taskId = draft.review.taskId
    const retry = ledger.requestRetry({ projectId, taskId, expectedRevision: ledger.getProject(projectId).revision })
    assert.throws(() => ledger.updatePendingTask({
      projectId, taskId, expectedRevision: retry.project.revision, patch: { dependencies: [] },
    }), { code: 'INVALID_STATE' })
    assert.deepEqual(ledger.getTaskDependencies(projectId, taskId), ['impl-1'])
    ledger.updatePendingTask({ projectId, taskId, expectedRevision: retry.project.revision, patch: { title: 'Retry review', dependencies: ['impl-1'] } })
  } finally {
    ledger.close()
  }
})

test('needs_revision verdicts require findings/reasons and continue to block PR eligibility', () => {
  const fixture = setupReview({ evidenceStatus: 'failed' })
  const { ledger, acceptance, reviewerActor, projectId, requirementId, snapshotId } = fixture
  try {
    const draft = acceptance.submitDraft(reviewerActor, draftInput(fixture, {
      criteria: [{ criterionId: 'crit-1', status: 'failed', evidenceIds: [], commandIds: [] }],
    }))
    assert.throws(
      () => acceptance.finalize(reviewerActor, { projectId, draftId: draft.review.id, verdict: 'needs_revision', reason: '' }),
      error => error.code === 'INVALID_INPUT',
    )
    const verdict = acceptance.finalize(reviewerActor, {
      projectId, draftId: draft.review.id, verdict: 'needs_revision', reason: '本地存储缺失删除逻辑',
    })
    assert.equal(verdict.review.verdict, 'needs_revision')
    settleAttempt(fixture)
    fixture.project = ledger.recordWorkspaceAudit({
      projectId, expectedRevision: saveRevision(fixture), requirementId, snapshotId,
      status: 'passed', diffPaths: [], expectedPaths: [],
    }).project
    fixture.project = ledger.updateAuthorization(projectId, saveRevision(fixture), {
      capabilities: ['workspace_write', 'github_push', 'github_pr'],
      sourceRef: { kind: 'user_command', id: 'user-command-1' },
    })
    assert.throws(
      () => acceptance.assertPrEligible(projectId, requirementId, snapshotId),
      error => error.code === 'ACCEPTANCE_BLOCKED',
    )
  } finally {
    ledger.close()
  }
})

function decide(f, input = draftInput(f), verdict = 'pass') {
  const { review } = f.acceptance.submitDraft(f.reviewerActor, input)
  const out = f.acceptance.finalize(f.reviewerActor, { projectId: f.projectId, draftId: review.id, verdict, reason: 'independent check' })
  const att = f.ledger.getAttempt(f.projectId, f.reviewerActor.attemptId)
  if (att && att.state !== 'active' && att.quiescentAt == null) {
    settleAttempt(f, f.reviewerActor.attemptId)
  }
  return out
}

for (const targets of [['impl-1', 'impl-2'], ['impl-2', 'impl-1']]) {
  test(`joint review covers both targets in order ${targets}`, () => {
    const f = setupReview({ second: 'crit-2', targets })
    try {
      const input = draftInput(f)
      assert.throws(() => f.acceptance.submitDraft(f.reviewerActor, input), { code: 'ACCEPTANCE_BLOCKED' })
      input.criteria.push({ criterionId: 'crit-2', status: 'passed', evidenceIds: ['ev-1'], reason: 'verified crit-2', businessBasis: 'second component ok', normativeCheck: 'none' })
      assert.throws(() => f.acceptance.submitDraft(f.reviewerActor, input), { code: 'EVIDENCE_REQUIRED' })
      input.criteria[1].evidenceIds = ['ev-2']
      decide(f, input)
      assert.throws(() => f.acceptance.assertPrEligible(f.projectId, f.requirementId, f.snapshotId), { code: 'WORKSPACE_AUDIT_REQUIRED' })
    } finally { f.ledger.close() }
  })
}

test('matching command and criterion IDs do not let one target certify another', () => {
  const f = setupReview({ second: 'crit-1', targets: ['impl-1', 'impl-2'] })
  try {
    const input = draftInput(f)
    input.criteria = [
      { criterionId: 'crit-1', targetTaskId: 'impl-1', status: 'passed', evidenceIds: ['ev-1'], commandIds: ['cmd-1'], reason: 'impl-1 verified', businessBasis: 'ok', normativeCheck: 'none' },
      { criterionId: 'crit-1', targetTaskId: 'impl-2', status: 'passed', evidenceIds: ['ev-1'], commandIds: ['cmd-1'], reason: 'impl-2 claimed', businessBasis: 'ok', normativeCheck: 'none' },
    ]
    assert.throws(() => f.acceptance.submitDraft(f.reviewerActor, input), { code: 'EVIDENCE_REQUIRED' })
    input.criteria[1].evidenceIds.push('ev-2')
    decide(f, input)
    assert.equal(f.acceptance.assertRequirementAccepted(f.projectId, f.requirementId, f.snapshotId).taskIds.length, 2)
  } finally { f.ledger.close() }
})

for (const secondKind of ['implementation', 'verification']) {
  test(`unreviewed ${secondKind} prevents delivery after partial pass`, () => {
    const f = setupReview({ second: 'crit-2', secondKind, pending: secondKind === 'verification' })
    try {
      decide(f)
      assert.throws(() => f.acceptance.assertPrEligible(f.projectId, f.requirementId, f.snapshotId), { code: 'ACCEPTANCE_BLOCKED' })
    } finally { f.ledger.close() }
  })
}

for (const verdict of ['blocked', 'needs_revision']) {
  test(`later ${verdict} overrides old pass on same snapshot`, () => {
    const f = setupReview()
    const { ledger, projectId, requirementId, snapshotId } = f
    try {
      decide(f)
      f.reviewTaskId = 'review-2'
      ledger.addTask({ projectId, expectedRevision: saveRevision(f), id: f.reviewTaskId, requirementId,
        title: 'Second review', kind: 'review', dependencies: ['impl-1'] })
      const started = ledger.startTask({ projectId, expectedRevision: saveRevision(f), taskId: f.reviewTaskId, memberId: 'reviewer' })
      f.reviewerActor.attemptId = f.reviewAttemptId = started.attempt.id
      decide(f, draftInput(f), verdict)
      assert.throws(() => f.acceptance.assertPrEligible(projectId, requirementId, snapshotId), { code: 'ACCEPTANCE_BLOCKED' })
    } finally { ledger.close() }
  })
}

test('unmapped joint target needs its own passed receipt', () => {
  const f = setupReview({ second: true, unmapped: true, targets: ['impl-1', 'impl-2'] })
  try {
    assert.throws(() => f.acceptance.submitDraft(f.reviewerActor, draftInput(f)), { code: 'EVIDENCE_REQUIRED' })
    const input = draftInput(f)
    input.criteria[0].evidenceIds.push('ev-2')
    decide(f, input)
  } finally { f.ledger.close() }
})

test('omitting command IDs cannot conceal a dispute with recorded checks', () => {
  const f = setupReview()
  try {
    const draft = f.acceptance.submitDraft(f.reviewerActor, draftInput(f, {
      criteria: [{ criterionId: 'crit-1', status: 'failed', evidenceIds: [] }],
    }))
    assert.ok(draft.critic.reasons.includes('substantive_dispute'))
  } finally { f.ledger.close() }
})

for (const mode of ['unrelated', 'linked', 'same-criterion', 'verification', 'different-command']) {
  const linked = mode !== 'unrelated'
  const verification = ['verification', 'different-command'].includes(mode)
  test(`new snapshot after rejection requires linked repair and fresh verification (${mode})`, () => {
    let time = 100
    const commands = [{ id: 'cmd-1', executable: 'node', args: ['--version'] }]
    const f = setupReview({ clock: () => ++time, ...(verification ? { second: true, secondKind: 'verification',
      unmapped: true, verifyCommands: commands, targets: ['impl-1', 'impl-2'] } : {}) })
    const { ledger, projectId, requirementId } = f
    const args = () => ({ projectId, expectedRevision: saveRevision(f) })
    try {
      const original = draftInput(f)
      if (verification) original.criteria[0].evidenceIds.push('ev-2')
      decide(f, original, 'needs_revision')
      const targets = verification ? ['impl-1', 'impl-2'] : ['impl-1']
      ledger.addTask({ ...args(), id: 'fix', kind: 'repair', title: 'Fix', requirementId, dependencies: linked ? targets : [],
        acceptanceCriteria: mode === 'same-criterion' ? [{ id: 'crit-1', text: 'Repeat', commandIds: ['cmd-1'] }] : [],
        verifyCommands: commands })
      const repair = ledger.startTask({ ...args(), taskId: 'fix', memberId: 'engineer' }).attempt
      const preSnapId = 'snap-fix-pre'
      ledger.recordSnapshot({ ...args(), id: preSnapId, requirementId, repositoryRoot: import.meta.dirname,
        headCommit: 'pre', baseCommit: 'base', treeDigest: 'pre-tree', dirtyDigest: 'pre-dirty' })
      const receipt = { ...f.evidenceStore.get('ev-1'), id: 'fresh', taskId: 'fix', attemptId: repair.id,
        toolCallId: 'tool-fix', snapshotId: preSnapId }
      ledger.recordEvidence({ ...args(), evidence: f.evidenceStore.register(receipt) })
      ledger.finishTask({ ...args(), taskId: 'fix', memberId: 'engineer', attemptId: repair.id, status: 'completed', evidenceIds: ['fresh'] })
      ledger.recordAttemptQuiescence({ ...args(), attemptId: repair.id })
      // Freeze post-handback snapshot AFTER repair handback (F09)
      f.snapshotId = 'snap-2'
      ledger.recordSnapshot({ ...args(), id: f.snapshotId, requirementId, repositoryRoot: import.meta.dirname,
        headCommit: 'new', baseCommit: 'base', treeDigest: 'new-tree', dirtyDigest: 'new-dirty' })
      f.reviewTaskId = 'review-2'
      const revCmds = mode === 'different-command' ? [{ ...commands[0], args: ['--help'] }] : commands
      ledger.addTask({ ...args(), id: f.reviewTaskId, requirementId, title: 'Retest', kind: 'review', dependencies: [...targets, 'fix'],
        verifyCommands: revCmds })
      f.reviewAttemptId = f.reviewerActor.attemptId = ledger.startTask({ ...args(), taskId: f.reviewTaskId, memberId: 'reviewer' }).attempt.id
      ledger.recordEvidence({ ...args(), evidence: f.evidenceStore.register({ ...receipt, id: 'retest', taskId: f.reviewTaskId,
        attemptId: f.reviewAttemptId, sessionId: 'session-reviewer', toolCallId: 'tool-retest', snapshotId: f.snapshotId,
        commandDigest: computeVerifyCommandDigest(revCmds[0]) }) })
      const input = draftInput(f)
      if (mode === 'same-criterion') {
        input.criteria = [
          { criterionId: 'crit-1', targetTaskId: 'impl-1', status: 'passed', evidenceIds: ['retest'], commandIds: ['cmd-1'], reason: 'impl-1 re-verified', businessBasis: 'ok', normativeCheck: 'none' },
          { criterionId: 'crit-1', targetTaskId: 'fix', status: 'passed', evidenceIds: ['retest'], commandIds: ['cmd-1'], reason: 'fix verified', businessBasis: 'bug fixed', normativeCheck: 'none' },
        ]
      } else {
        input.criteria[0].evidenceIds = ['retest']
      }
      if (mode === 'different-command') {
        assert.throws(() => decide(f, input), { code: 'EVIDENCE_REQUIRED' })
        return
      }
      decide(f, input)
      const check = () => f.acceptance.assertRequirementAccepted(projectId, requirementId, f.snapshotId)
      if (linked) assert.equal(check().taskIds.length, targets.length + 1)
      else assert.throws(check, { code: 'ACCEPTANCE_BLOCKED' })
    } finally { ledger.close() }
  })
}

for (const required of [true, false]) {
  test(`verification without local criteria honors required command flag ${required}`, () => {
    const f = setupReview({ second: true, secondKind: 'verification', unmapped: true, pending: true,
      verifyCommands: [{ id: 'cmd-2', executable: 'node', required }] })
    try {
      decide(f)
      const check = () => f.acceptance.assertRequirementAccepted(f.projectId, f.requirementId, f.snapshotId)
      if (required) assert.throws(check, { code: 'ACCEPTANCE_BLOCKED' })
      else assert.deepEqual(check().taskIds, ['impl-1'])
    } finally { f.ledger.close() }
  })
}

test('stale draft can close as blocked but never pass', () => {
  const f = setupReview()
  try {
    const { review } = f.acceptance.submitDraft(f.reviewerActor, draftInput(f))
    f.ledger.recordSnapshot({ projectId: f.projectId, expectedRevision: saveRevision(f), id: 'new', requirementId: f.requirementId,
      repositoryRoot: import.meta.dirname, treeDigest: 'next', dirtyDigest: 'next' })
    const close = verdict => f.acceptance.finalize(f.reviewerActor, { projectId: f.projectId, draftId: review.id, verdict, reason: 'version changed' })
    assert.throws(() => close('pass'), { code: 'VERSION_MISMATCH' })
    assert.equal(close('blocked').review.state, 'final')
  } finally { f.ledger.close() }
})

test('delivered requirements retain their verified history without permitting another PR', () => {
  const f = setupReview()
  try {
    decide(f)
    for (const state of ['awaiting_merge', 'completed']) {
      f.ledger.setRequirementState({ projectId: f.projectId, expectedRevision: saveRevision(f), requirementId: f.requirementId, state })
      assert.equal(f.acceptance.assertRequirementAccepted(f.projectId, f.requirementId, f.snapshotId).reviewIds.length, 1)
      assert.throws(() => f.acceptance.assertPrEligible(f.projectId, f.requirementId, f.snapshotId), { code: 'ACCEPTANCE_BLOCKED' })
    }
  } finally { f.ledger.close() }
})
