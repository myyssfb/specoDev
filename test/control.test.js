import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { LedgerError, validateSnapshot } from '../src/core/contracts.js'
import { createControl } from '../src/core/control.js'
import { openLedger } from '../src/core/ledger.js'
import { createScheduler } from '../src/core/scheduler.js'

let requestCounter = 0

function action(type, { projectId, expectedRevision, payload = {}, requestId } = {}) {
  requestCounter += 1
  return {
    contractVersion: 1,
    projectId,
    expectedRevision,
    requestId: requestId ?? `request-${String(requestCounter).padStart(4, '0')}`,
    type,
    payload,
  }
}

function fakeHost() {
  const calls = []
  return {
    calls,
    state: 'online',
    version: 'fake-host-0.1',
    capabilities: () => ({ memberLifecycle: 'supported', toolRestriction: 'unverified', evidence: 'unverified' }),
    async startMember(input) {
      calls.push({ kind: 'start', ...input })
      return { sessionId: `session-${input.memberId}`, messageId: `message-${input.attemptId}` }
    },
    async deliver(input) {
      calls.push({ kind: 'deliver', ...input })
      return { messageId: `delivery-${input.batchId}` }
    },
  }
}

function harness(deps = {}) {
  const ledger = openLedger(':memory:')
  const host = fakeHost()
  const scheduler = createScheduler({ ledger, host })
  const control = createControl({
    ledger,
    scheduler,
    acceptance: deps.acceptance ?? {},
    host,
    github: deps.github,
    workspace: deps.workspace,
  })
  return { ledger, host, scheduler, control }
}

async function createProject(control, id, name = '控制项目') {
  const response = await control.act({ kind: 'user' }, action('project.create', {
    projectId: id,
    expectedRevision: 0,
    payload: { id, name, workspace: process.cwd(), goal: '验证统一控制门面' },
  }))
  assert.equal(response.ok, true, JSON.stringify(response))
  return response
}

async function authorizeAndStart(control, projectId) {
  let response = await control.act({ kind: 'user' }, action('project.authorize', {
    projectId,
    expectedRevision: 1,
    payload: {
      capabilities: ['dispatch', 'workspace_write', 'verification', 'github_push', 'github_pr'],
      sourceRef: { kind: 'user_command', id: 'user-command-1' },
    },
  }))
  assert.equal(response.ok, true, JSON.stringify(response))
  response = await control.act({ kind: 'user' }, action('project.start', {
    projectId, expectedRevision: response.revision, payload: { reason: '用户预授权启动' },
  }))
  assert.equal(response.ok, true, JSON.stringify(response))
  return response
}

function registerMember(ledger, projectId, id, role) {
  return ledger.upsertMember({
    projectId,
    expectedRevision: ledger.getProject(projectId).revision,
    id,
    role,
    sessionId: `session-${id}`,
    activity: 'idle',
  }).project
}

test('control rejects payload identity, enforces user-only authority and validates its snapshot', async () => {
  const { ledger, control } = harness()
  try {
    const created = await createProject(control, 'p-control')
    assert.equal(created.result.snapshot.project.state, 'ready')
    assert.equal(validateSnapshot(created.result.snapshot).ok, true)

    const forgedApproval = await control.act({ kind: 'user' }, action('project.update', {
      projectId: 'p-control', expectedRevision: 1, payload: { goal: '伪造目标', userApproved: true },
    }))
    assert.equal(forgedApproval.ok, false)
    assert.equal(forgedApproval.error.code, 'INVALID_INPUT')
    assert.equal(forgedApproval.revision, null)

    const forgedEnvelope = await control.act({ kind: 'user' }, {
      ...action('project.update', { projectId: 'p-control', expectedRevision: 1, payload: { goal: 'x' } }),
      role: 'captain',
    })
    assert.equal(forgedEnvelope.ok, false)
    assert.equal(forgedEnvelope.error.code, 'INVALID_INPUT')

    const unauthenticated = await control.act({ kind: 'stranger' }, action('project.update', {
      projectId: 'p-control', expectedRevision: 1, payload: { goal: 'x' },
    }))
    assert.equal(unauthenticated.ok, false)
    assert.equal(unauthenticated.error.code, 'UNAUTHENTICATED')

    registerMember(ledger, 'p-control', 'captain-1', 'captain')
    const captainPause = await control.act(
      { kind: 'member', memberId: 'captain-1', sessionId: 'session-captain-1' },
      action('project.pause', { projectId: 'p-control', expectedRevision: ledger.getProject('p-control').revision, payload: {} }),
    )
    assert.equal(captainPause.ok, false)
    assert.equal(captainPause.error.code, 'FORBIDDEN')

    const captainSettings = await control.act(
      { kind: 'member', memberId: 'captain-1', sessionId: 'session-captain-1' },
      action('project.settings', {
        projectId: 'p-control', expectedRevision: ledger.getProject('p-control').revision,
        payload: { queue: { maxMessages: 10 } },
      }),
    )
    assert.equal(captainSettings.ok, false)
    assert.equal(captainSettings.error.code, 'FORBIDDEN')

    const userDispatch = await control.act({ kind: 'user' }, action('task.dispatch', {
      projectId: 'p-control', expectedRevision: ledger.getProject('p-control').revision,
      payload: { taskId: 'task-1', memberId: 'captain-1' },
    }))
    assert.equal(userDispatch.ok, false)
    assert.equal(userDispatch.error.code, 'FORBIDDEN')
  } finally {
    ledger.close()
  }
})

test('project start, requestId replay and revision conflicts follow the frozen envelope', async () => {
  const { ledger, control } = harness()
  try {
    await createProject(control, 'p-gates')
    const unauthorizedStart = await control.act({ kind: 'user' }, action('project.start', {
      projectId: 'p-gates', expectedRevision: 1, payload: {},
    }))
    assert.equal(unauthorizedStart.ok, false)
    assert.equal(unauthorizedStart.error.code, 'AUTHORIZATION_REQUIRED')

    let started = await authorizeAndStart(control, 'p-gates')
    assert.equal(started.result.snapshot.project.state, 'running')

    const updateEnvelope = action('project.update', {
      projectId: 'p-gates', expectedRevision: started.revision, payload: { goal: '更新后的目标' }, requestId: 'request-replay-1',
    })
    const first = await control.act({ kind: 'user' }, updateEnvelope)
    assert.equal(first.ok, true)
    const replay = await control.act({ kind: 'user' }, updateEnvelope)
    assert.deepEqual(replay, first, 'a repeated requestId with the same payload returns the first result')
    assert.equal(ledger.getProject('p-gates').goal, '更新后的目标')

    const reused = await control.act({ kind: 'user' }, {
      ...updateEnvelope,
      payload: { goal: '另一个目标' },
    })
    assert.equal(reused.ok, false)
    assert.equal(reused.error.code, 'REQUEST_ID_REUSED')
    assert.equal(ledger.getProject('p-gates').goal, '更新后的目标')

    const stale = await control.act({ kind: 'user' }, action('project.update', {
      projectId: 'p-gates', expectedRevision: started.revision, payload: { goal: '过期写入' },
    }))
    assert.equal(stale.ok, false)
    assert.equal(stale.error.code, 'REVISION_CONFLICT')
    assert.equal(stale.error.retryable, true)
    assert.equal(ledger.getProject('p-gates').goal, '更新后的目标')
    started = { revision: ledger.getProject('p-gates').revision }
    assert.ok(started.revision > 0)
  } finally {
    ledger.close()
  }
})

test('plans, dispatch and results share one gate; a planned step never pretends to run', async () => {
  const { ledger, host, control } = harness()
  try {
    await createProject(control, 'p-exec')
    let state = await authorizeAndStart(control, 'p-exec')
    state = { revision: ledger.getProject('p-exec').revision }
    registerMember(ledger, 'p-exec', 'engineer-1', 'engineer')
    registerMember(ledger, 'p-exec', 'captain-1', 'captain')
    state = { revision: ledger.getProject('p-exec').revision }

    let response = await control.act({ kind: 'user' }, action('project.settings', {
      projectId: 'p-exec', expectedRevision: state.revision,
      payload: { defaultModel: { provider: 'magpie-responses', model: 'codex/gpt-6.1-sol', reasoningEffort: 'high' } },
    }))
    assert.equal(response.ok, true, JSON.stringify(response))
    state = { revision: response.revision }

    response = await control.act({ kind: 'user' }, action('requirement.add', {
      projectId: 'p-exec', expectedRevision: state.revision,
      payload: {
        id: 'req-1', title: '村户档案',
        acceptanceCriteria: [{ id: 'crit-1', text: '本地存储可读写', required: true, commandIds: ['cmd-1'] }],
      },
    }))
    assert.equal(response.ok, true, JSON.stringify(response))
    response = await control.act({ kind: 'user' }, action('task.add', {
      projectId: 'p-exec', expectedRevision: response.revision,
      payload: {
        id: 'task-1', requirementId: 'req-1', title: '实现本地存储', kind: 'implementation',
        inScope: ['src/core/ledger.js'],
        verifyCommands: [{ id: 'cmd-1', executable: 'node', args: ['--version'] }],
        acceptanceCriteria: [{ id: 'crit-1', text: '本地存储可读写', required: true, commandIds: ['cmd-1'] }],
      },
    }))
    assert.equal(response.ok, true, JSON.stringify(response))
    response = await control.act({ kind: 'user' }, action('plan.save', {
      projectId: 'p-exec', expectedRevision: response.revision,
      payload: {
        id: 'plan-1', requirementId: 'req-1', goal: '完成村户档案最小闭环',
        steps: [{ id: 'step-1', text: '实现本地存储', taskIds: ['task-1'], dependencies: [], state: 'planned' }],
        nextStepId: 'step-1', waiting: [],
      },
    }))
    assert.equal(response.ok, true, JSON.stringify(response))
    state = { revision: response.revision }
    assert.equal(response.result.snapshot.plan.steps[0].state, 'planned')
    assert.equal(response.result.snapshot.tasks[0].state, 'pending')
    assert.equal(validateSnapshot(response.result.snapshot).ok, true)

    const captain = { kind: 'member', memberId: 'captain-1', sessionId: 'session-captain-1' }
    response = await control.act(captain, action('task.dispatch', {
      projectId: 'p-exec', expectedRevision: state.revision,
      payload: { taskId: 'task-1', memberId: 'engineer-1' },
    }))
    assert.equal(response.ok, true, JSON.stringify(response))
    assert.equal(host.calls.filter((call) => call.kind === 'start' && call.role === 'engineer').length, 1)
    assert.equal(host.calls.find((call) => call.kind === 'start' && call.role === 'engineer').role, 'engineer')
    assert.equal(typeof response.result.operationId, 'string')
    const attemptId = response.result.result?.attemptId ?? response.result.snapshot.tasks[0].currentAttemptId
    assert.equal(response.result.snapshot.tasks[0].state, 'running')
    assert.equal(response.result.snapshot.plan.steps[0].state, 'planned', 'the plan is a separate fact, not a running animation')
    state = { revision: response.revision }

    const engineer = {
      kind: 'member', memberId: 'engineer-1', sessionId: 'session-engineer-1', attemptId,
    }
    const earlyResult = await control.act(engineer, action('task.result', {
      projectId: 'p-exec', expectedRevision: state.revision,
      payload: { taskId: 'task-1', attemptId, status: 'completed', summary: '完成' },
    }))
    assert.equal(earlyResult.ok, false)
    assert.equal(earlyResult.error.code, 'RESTATEMENT_REQUIRED')

    response = await control.act(engineer, action('task.restate', {
      projectId: 'p-exec', expectedRevision: state.revision,
      payload: {
        taskId: 'task-1', attemptId,
        implements: '村户档案本地存储', acceptance: '真实命令通过', excluded: '不实现同步',
      },
    }))
    assert.equal(response.ok, true, JSON.stringify(response))
    state = { revision: response.revision }
    const restatement = response.result.snapshot.attempts.find(attempt => attempt.id === attemptId).restatement
    assert.equal(restatement.implements, '村户档案本地存储')

    response = await control.act(engineer, action('task.result', {
      projectId: 'p-exec', expectedRevision: state.revision,
      payload: { taskId: 'task-1', attemptId, status: 'completed', summary: '完成' },
    }))
    assert.equal(response.ok, true, JSON.stringify(response))
    assert.equal(response.result.snapshot.tasks[0].state, 'completed')
    state = { revision: response.revision }

    response = await control.act({ kind: 'user' }, action('project.export', {
      projectId: 'p-exec', expectedRevision: state.revision, payload: { format: 'json' },
    }))
    assert.equal(response.ok, true, JSON.stringify(response))
    assert.match(response.result.exportData.sha256, /^[0-9a-f]{64}$/)
    assert.equal(response.result.exportData.contractVersion, 1)
    assert.equal(validateSnapshot(response.result.snapshot).ok, true)
  } finally {
    ledger.close()
  }
})

test('session stop requires a verified host receipt bound to the exact attempt before releasing', async () => {
  const { ledger, host, control } = harness()
  try {
    const projectId = 'drain'
    const workspace = process.cwd()
    const sessionId = 'owner'
    let p = ledger.createProject({ id: projectId, workspace, sessionId, name: 'drain', goal: 'drain' })
    ledger.acquireWorkspaceLease({ workspace, sessionId, projectId })
    p = ledger.startProject(projectId, p.revision)
    p = ledger.addRequirement({ projectId, expectedRevision: p.revision, id: 'req', title: 'Work' }).project
    p = ledger.addTask({ projectId, expectedRevision: p.revision, requirementId: 'req', id: 'task', title: 'Work', kind: 'implementation' }).project
    p = ledger.upsertMember({ projectId, expectedRevision: p.revision, role: 'engineer', id: 'worker', sessionId: 'worker-session', activity: 'idle' }).project
    const { attempt } = ledger.reserveDispatch({ projectId, expectedRevision: p.revision, taskId: 'task', memberId: 'worker' })
    const stop = () => control.act({ kind: 'user' }, action('project.stop', { projectId, expectedRevision: ledger.getProject(projectId).revision }))
    host.stopMember = async () => { throw new Error('not stopped') }
    assert.equal((await stop()).error?.code, 'STOP_REQUEST_FAILED')
    assert.throws(() => ledger.reassignTask({
      projectId, expectedRevision: ledger.getProject(projectId).revision, taskId: 'task', toMemberId: 'worker', reason: 'retry',
    }), { code: 'INVALID_STATE' })
    assert.throws(() => ledger.requestMemberRetirement({ projectId, memberId: 'worker', reason: 'retry' }), { code: 'RECOVERY_UNSETTLED' })
    assert.equal(ledger.getAttempt(projectId, attempt.id).state, 'recovery_pending')
    host.stopMember = async () => ({ controlId: 'stop-1', state: 'requested' })
    const receipt = { kind: 'quiescence_receipt', projectId, memberId: 'worker', sessionId: 'worker-session', attemptId: attempt.id, runId: attempt.runId, controlId: 'stop-1' }
    host.awaitQuiescence = async () => receipt
    host.verifyQuiescenceReceipt = () => false
    assert.equal((await stop()).error?.code, 'RECOVERY_UNSETTLED')
    host.verifyQuiescenceReceipt = () => true
    host.awaitQuiescence = async () => ({ ...receipt, runId: 'stale' })
    assert.equal((await stop()).error?.code, 'RECOVERY_UNSETTLED')
    assert.equal(ledger.getAttempt(projectId, attempt.id).quiescentAt, undefined)
    host.awaitQuiescence = async () => receipt
    const response = await stop()
    assert.equal(response.ok, true, JSON.stringify(response.error))
    assert.equal(response.result.snapshot.project.state, 'stopped')
    assert.ok(response.result.snapshot.attempts[0].quiescentAt)
    assert.equal(ledger.acquireWorkspaceLease({ workspace, sessionId: 'other', projectId: 'other' }).acquired, true)
  } finally {
    ledger.close()
  }
})

test('stop control is persisted separately from ordinary guidance and never claims the host stopped', async () => {
  const { ledger, control } = harness()
  try {
    await createProject(control, 'p-stop')
    let state = await authorizeAndStart(control, 'p-stop')
    const stopped = await control.act({ kind: 'user' }, action('project.stop', {
      projectId: 'p-stop', expectedRevision: state.revision, payload: { reason: '用户停止' },
    }))
    assert.equal(stopped.ok, true, JSON.stringify(stopped))
    assert.equal(stopped.result.snapshot.project.state, 'stopping')
    assert.equal(stopped.result.snapshot.controls[0].state, 'requested')
    assert.equal(stopped.result.snapshot.controls[0].type, 'stop')

    const guidance = await control.act({ kind: 'user' }, action('message.send', {
      projectId: 'p-stop', expectedRevision: stopped.revision,
      payload: { recipientId: 'captain-1', type: 'guidance', body: '停止期间临时说明' },
    }))
    assert.equal(guidance.ok, true, JSON.stringify(guidance))
    assert.equal(guidance.result.snapshot.project.state, 'stopping', 'an ordinary message cannot resume or override a stop')

    const resumed = await control.act({ kind: 'user' }, action('project.resume', {
      projectId: 'p-stop', expectedRevision: guidance.revision, payload: { reason: '用户显式继续' },
    }))
    assert.equal(resumed.ok, false, 'resume waits for host-confirmed quiescence, not a message')

    state = { revision: ledger.getProject('p-stop').revision }
    const settled = ledger.recordControlSettled({
      projectId: 'p-stop', expectedRevision: state.revision, controlId: stopped.result.operationId, status: 'settled',
    })
    assert.equal(settled.project.state, 'stopped')
    const resumedAfterSettle = await control.act({ kind: 'user' }, action('project.resume', {
      projectId: 'p-stop', expectedRevision: settled.project.revision, payload: { reason: '用户显式继续' },
    }))
    assert.equal(resumedAfterSettle.ok, true, JSON.stringify(resumedAfterSettle))
    assert.equal(resumedAfterSettle.result.snapshot.project.state, 'running')
  } finally {
    ledger.close()
  }
})

test('dispatch requires a configured model route instead of silently switching models', async () => {
  const { ledger, control } = harness()
  try {
    await createProject(control, 'p-model')
    let state = await authorizeAndStart(control, 'p-model')
    registerMember(ledger, 'p-model', 'engineer-1', 'engineer')
    registerMember(ledger, 'p-model', 'captain-1', 'captain')
    state = { revision: ledger.getProject('p-model').revision }
    let response = await control.act({ kind: 'user' }, action('requirement.add', {
      projectId: 'p-model', expectedRevision: state.revision, payload: { id: 'req-1', title: '需求' },
    }))
    response = await control.act({ kind: 'user' }, action('task.add', {
      projectId: 'p-model', expectedRevision: response.revision,
      payload: { id: 'task-1', requirementId: 'req-1', title: '任务', kind: 'implementation' },
    }))
    state = { revision: response.revision }
    const dispatched = await control.act(
      { kind: 'member', memberId: 'captain-1', sessionId: 'session-captain-1' },
      action('task.dispatch', {
        projectId: 'p-model', expectedRevision: state.revision,
        payload: { taskId: 'task-1', memberId: 'engineer-1' },
      }),
    )
    assert.equal(dispatched.ok, false, JSON.stringify(dispatched))
    assert.equal(dispatched.error.code, 'MODEL_UNAVAILABLE')
    assert.equal(ledger.listAttempts('p-model').length, 0)
  } finally {
    ledger.close()
  }
})

// ---------------------------------------------------------------------------
// PR lifecycle wiring: control -> GitHub/workspace adapters, with explicit
// persistent operation settlement and no merge/publish capability.
// ---------------------------------------------------------------------------

const HEAD_SHA = 'a'.repeat(40)
const BASE_SHA = 'b'.repeat(40)
const MERGE_SHA = 'b'.repeat(40)

function samplePullRequest(overrides = {}) {
  return {
    id: 30,
    number: 12,
    title: 'Review this',
    state: 'open',
    draft: false,
    html_url: 'https://github.com/alice/project/pull/12',
    merged: false,
    merge_commit_sha: null,
    head: { ref: 'autodev/req-1', sha: HEAD_SHA },
    base: { ref: 'main', repo: { name: 'project', owner: { login: 'alice' } } },
    ...overrides,
  }
}

function createPrHarness({
  mode = 'ok',
  reconciliation = 'unique',
  acceptanceError = null,
  repository = { owner: 'alice', repo: 'project' },
  blockers = [],
} = {}) {
  const calls = []
  const pullRequest = samplePullRequest()
  const feedback = {
    items: [{
      id: 101,
      type: 'review',
      author: 'reviewer',
      body: '请修复离线合并去重',
      url: 'https://github.com/alice/project/pull/12#review-101',
      createdAt: null,
      updatedAt: null,
      submittedAt: null,
    }],
    truncated: false,
  }
  const github = {
    async createPullRequest(args) {
      calls.push({ kind: 'create', args })
      if (mode === '403') {
        const error = new Error('denied')
        error.name = 'GitHubRequestError'
        error.status = 403
        throw error
      }
      if (mode === 'uncertain') {
        const error = new Error('unknown write outcome')
        error.name = 'GitHubMutationUncertainError'
        throw error
      }
      return pullRequest
    },
    async findPullRequests(args) {
      calls.push({ kind: 'find', args })
      return reconciliation === 'unique' ? [pullRequest] : []
    },
    async getPullRequest(args) {
      calls.push({ kind: 'get', args })
      if (mode === 'not-merged') return samplePullRequest({ state: 'open', merged: false })
      if (mode === 'wrong-head') return samplePullRequest({ state: 'closed', merged: true, merge_commit_sha: MERGE_SHA, head: { ref: 'autodev/req-1', sha: 'c'.repeat(40) } })
      return samplePullRequest({ state: 'closed', merged: true, merge_commit_sha: MERGE_SHA })
    },
    async listReviewFeedback(args) {
      calls.push({ kind: 'feedback', args })
      return feedback
    },
  }
  const workspace = {
    async inspect() {
      return {
        repository,
        branch: 'autodev/req-1',
        head: HEAD_SHA,
        base: BASE_SHA,
        baseRef: 'main',
        blockers,
        digest: 'digest-1',
      }
    },
  }
  const acceptance = {
    assertPrEligible(projectId, requirementId, snapshotId) {
      if (acceptanceError !== null) {
        throw new LedgerError(acceptanceError, 'acceptance gate refused')
      }
      return {
        eligible: true, requirementId, snapshotId,
        reviewIds: ['review-1'], evidenceIds: ['ev-1'], taskIds: ['task-1'], workspaceAuditId: 'audit-1',
      }
    },
  }
  return {
    ...harness({ github, workspace, acceptance }),
    github,
    workspace,
    acceptance,
    calls,
    pullRequest,
    feedback,
  }
}

async function preparePrRequirement(context, projectId = 'p-pr') {
  await createProject(context.control, projectId, 'PR 项目')
  const state = await authorizeAndStart(context.control, projectId)
  const response = await context.control.act({ kind: 'user' }, action('requirement.add', {
    projectId, expectedRevision: state.revision, payload: { id: 'req-1', title: '村户档案与本地存储' },
  }))
  assert.equal(response.ok, true, JSON.stringify(response))
  return response.revision
}

function prPrepareEnvelope(projectId, revision) {
  return action('pr.prepare', {
    projectId, expectedRevision: revision,
    payload: { requirementId: 'req-1', snapshotId: 'snap-1', title: 'Review this', body: 'Ready for human review' },
  })
}

test('pr.prepare gates on acceptance, creates the PR once and settles the persisted operation', async () => {
  const context = createPrHarness()
  try {
    const revision = await preparePrRequirement(context)
    const response = await context.control.act({ kind: 'user' }, prPrepareEnvelope('p-pr', revision))
    assert.equal(response.ok, true, JSON.stringify(response))
    assert.equal(context.calls.filter((call) => call.kind === 'create').length, 1)
    const createCall = context.calls.find((call) => call.kind === 'create')
    assert.deepEqual(createCall.args, {
      owner: 'alice', repo: 'project', title: 'Review this',
      head: 'autodev/req-1', base: 'main', body: 'Ready for human review',
    })
    const operations = context.ledger.listOperations('p-pr')
    assert.equal(operations.length, 1)
    assert.equal(operations[0].kind, 'pr_create')
    assert.equal(operations[0].state, 'completed')
    const requirement = context.ledger.getRequirement('p-pr', 'req-1')
    assert.equal(requirement.state, 'awaiting_merge')
    assert.equal(requirement.pr.state, 'awaiting_merge')
    assert.equal(requirement.pr.headCommit, HEAD_SHA)
    assert.equal(requirement.pr.baseCommit, BASE_SHA)
    assert.equal(response.result.snapshot.prs[0].id, requirement.pr.id)
    assert.equal(response.result.snapshot.prs[0].state, 'awaiting_merge')
    assert.equal(response.result.snapshot.prs[0].mergeNotice, null)
    for (const method of ['mergePullRequest', 'merge', 'publish', 'createReviewComment', 'replyToReviewComment']) {
      assert.equal(typeof context.github[method], 'undefined')
    }
  } finally {
    context.ledger.close()
  }
})

test('a 403 PR rejection is permission_blocked and preserves local work without retrying', async () => {
  const context = createPrHarness({ mode: '403' })
  try {
    const revision = await preparePrRequirement(context)
    const response = await context.control.act({ kind: 'user' }, prPrepareEnvelope('p-pr', revision))
    assert.equal(response.ok, false)
    assert.equal(response.error.code, 'PR_PERMISSION_BLOCKED')
    assert.equal(context.calls.filter((call) => call.kind === 'create').length, 1)
    const operations = context.ledger.listOperations('p-pr')
    assert.equal(operations.length, 1)
    assert.equal(operations[0].state, 'permission_blocked')
    assert.equal(operations[0].errorCode, 'PERMISSION_DENIED')
    assert.equal(context.ledger.getRequirement('p-pr', 'req-1').pr, null, 'a rejected PR is not recorded as created')
    assert.equal(context.ledger.getProject('p-pr').authorization.capabilities.includes('github_pr'), true)
  } finally {
    context.ledger.close()
  }
})

test('an uncertain PR write is reconciled by GET and is never blindly re-POSTed', async () => {
  const context = createPrHarness({ mode: 'uncertain', reconciliation: 'unique' })
  try {
    const revision = await preparePrRequirement(context)
    const response = await context.control.act({ kind: 'user' }, prPrepareEnvelope('p-pr', revision))
    assert.equal(response.ok, true, JSON.stringify(response))
    assert.equal(context.calls.filter((call) => call.kind === 'create').length, 1)
    assert.equal(context.calls.filter((call) => call.kind === 'find').length, 1)
    const operation = context.ledger.listOperations('p-pr')[0]
    assert.equal(operation.state, 'completed')
    assert.equal(context.ledger.getRequirement('p-pr', 'req-1').pr.state, 'awaiting_merge')
  } finally {
    context.ledger.close()
  }
})

test('an uncertain PR write with no unique reconciliation match stays uncertain and blocks', async () => {
  const context = createPrHarness({ mode: 'uncertain', reconciliation: 'none' })
  try {
    const revision = await preparePrRequirement(context)
    const response = await context.control.act({ kind: 'user' }, prPrepareEnvelope('p-pr', revision))
    assert.equal(response.ok, false)
    assert.equal(response.error.code, 'PR_UNCERTAIN')
    assert.equal(context.calls.filter((call) => call.kind === 'create').length, 1)
    assert.equal(context.calls.filter((call) => call.kind === 'find').length, 1)
    assert.equal(context.ledger.listOperations('p-pr')[0].state, 'uncertain')
    assert.equal(context.ledger.getRequirement('p-pr', 'req-1').pr, null)
  } finally {
    context.ledger.close()
  }
})

test('feedback is fetched and summarized but never auto-repaired or auto-replied', async () => {
  const context = createPrHarness()
  try {
    const revision = await preparePrRequirement(context)
    const prepared = await context.control.act({ kind: 'user' }, prPrepareEnvelope('p-pr', revision))
    assert.equal(prepared.ok, true, JSON.stringify(prepared))
    const prId = prepared.result.snapshot.prs[0].id
    const taskCount = context.ledger.listTasks('p-pr').length
    const refreshed = await context.control.act({ kind: 'user' }, action('pr.feedback.refresh', {
      projectId: 'p-pr', expectedRevision: prepared.revision, payload: { prId },
    }))
    assert.equal(refreshed.ok, true, JSON.stringify(refreshed))
    assert.equal(context.calls.filter((call) => call.kind === 'feedback').length, 1)
    assert.equal(context.ledger.listTasks('p-pr').length, taskCount, 'feedback alone creates no repair task')
    assert.equal(refreshed.result.snapshot.prs[0].feedback.length, 1)
    assert.equal(refreshed.result.snapshot.prs[0].feedback[0].id, 101)
    assert.equal(refreshed.result.snapshot.prs[0].feedback[0].author, 'reviewer')

    const decided = await context.control.act({ kind: 'user' }, action('pr.feedback.decide', {
      projectId: 'p-pr', expectedRevision: refreshed.revision,
      payload: { prId, feedbackIds: [101], decision: 'repair' },
    }))
    assert.equal(decided.ok, true, JSON.stringify(decided))
    assert.equal(decided.result.snapshot.prs[0].feedbackDecision.decision, 'repair')
    assert.deepEqual(decided.result.snapshot.prs[0].feedbackDecision.feedbackIds, [101])
    const repairTasks = context.ledger.listTasks('p-pr').filter((task) => task.kind === 'repair' || task.kind === 'review')
    assert.ok(repairTasks.length >= 2, 'an explicit user repair request creates durable repair and re-verification work')
    assert.ok(repairTasks.some((task) => task.kind === 'repair' && task.state === 'pending'))
    assert.ok(repairTasks.some((task) => task.kind === 'review' && task.state === 'pending'))
  } finally {
    context.ledger.close()
  }
})

test('the user merge notice is verified by GET and mismatches never unlock dependencies', async () => {
  const context = createPrHarness()
  try {
    const revision = await preparePrRequirement(context)
    const prepared = await context.control.act({ kind: 'user' }, prPrepareEnvelope('p-pr', revision))
    const prId = prepared.result.snapshot.prs[0].id
    const merged = await context.control.act({ kind: 'user' }, action('pr.merge.notice', {
      projectId: 'p-pr', expectedRevision: prepared.revision, payload: { prId },
    }))
    assert.equal(merged.ok, true, JSON.stringify(merged))
    assert.equal(context.calls.filter((call) => call.kind === 'get').length, 1)
    const requirement = context.ledger.getRequirement('p-pr', 'req-1')
    assert.equal(requirement.state, 'completed')
    assert.equal(requirement.pr.state, 'merged')
    assert.equal(requirement.pr.mergeNotice.headCommit, HEAD_SHA)
    assert.equal(context.ledger.getProject('p-pr').activeRequirementId, undefined)
  } finally {
    context.ledger.close()
  }
})

test('merge notice rejects unmerged or version-mismatched GET results without local mutation', async () => {
  for (const [mode, code] of [['not-merged', 'MERGE_NOT_VERIFIED'], ['wrong-head', 'VERSION_MISMATCH']]) {
    const context = createPrHarness({ mode })
    try {
      const revision = await preparePrRequirement(context)
      const prepared = await context.control.act({ kind: 'user' }, prPrepareEnvelope('p-pr', revision))
      const prId = prepared.result.snapshot.prs[0].id
      const response = await context.control.act({ kind: 'user' }, action('pr.merge.notice', {
        projectId: 'p-pr', expectedRevision: prepared.revision, payload: { prId },
      }))
      assert.equal(response.ok, false, `${mode} ${JSON.stringify(response)}`)
      assert.equal(response.error.code, code)
      const requirement = context.ledger.getRequirement('p-pr', 'req-1')
      assert.equal(requirement.state, 'awaiting_merge')
      assert.equal(requirement.pr.state, 'awaiting_merge')
      assert.equal(context.calls.filter((call) => call.kind === 'get').length, 1)
    } finally {
      context.ledger.close()
    }
  }
})

test('without adapters the control boundary fails explicitly instead of leaving a reserved operation', async () => {
  const context = harness()
  try {
    const revision = await preparePrRequirement(context)
    const response = await context.control.act({ kind: 'user' }, prPrepareEnvelope('p-pr', revision))
    assert.equal(response.ok, false)
    assert.equal(response.error.code, 'HOST_UNSUPPORTED')
    assert.equal(context.ledger.listOperations('p-pr').length, 0)
    assert.equal(context.ledger.getRequirement('p-pr', 'req-1').pr, null)
  } finally {
    context.ledger.close()
  }
})

test('missing acceptance, remote or a blocked workspace prevents any PR write or reserved operation', async () => {
  for (const [options, expectedCode] of [
    [{ acceptanceError: 'ACCEPTANCE_BLOCKED' }, 'ACCEPTANCE_BLOCKED'],
    [{ repository: null }, 'PR_REMOTE_REQUIRED'],
    [{ blockers: [{ code: 'WORKSPACE_MIXED', message: 'unrelated paths' }] }, 'WORKSPACE_MIXED'],
  ]) {
    const context = createPrHarness(options)
    try {
      const revision = await preparePrRequirement(context)
      const response = await context.control.act({ kind: 'user' }, prPrepareEnvelope('p-pr', revision))
      assert.equal(response.ok, false, JSON.stringify(response))
      assert.equal(response.error.code, expectedCode)
      assert.equal(context.calls.filter((call) => call.kind === 'create').length, 0, 'no PR POST is attempted')
      assert.equal(context.ledger.listOperations('p-pr').length, 0, 'no reserved operation is left behind')
      assert.equal(context.ledger.getRequirement('p-pr', 'req-1').pr, null)
    } finally {
      context.ledger.close()
    }
  }
})

test('the user may defer feedback without any repair, reply or PR write', async () => {
  const context = createPrHarness()
  try {
    const revision = await preparePrRequirement(context)
    const prepared = await context.control.act({ kind: 'user' }, prPrepareEnvelope('p-pr', revision))
    const prId = prepared.result.snapshot.prs[0].id
    const refreshed = await context.control.act({ kind: 'user' }, action('pr.feedback.refresh', {
      projectId: 'p-pr', expectedRevision: prepared.revision, payload: { prId },
    }))
    const taskCount = context.ledger.listTasks('p-pr').length
    const deferred = await context.control.act({ kind: 'user' }, action('pr.feedback.decide', {
      projectId: 'p-pr', expectedRevision: refreshed.revision,
      payload: { prId, feedbackIds: [101], decision: 'defer' },
    }))
    assert.equal(deferred.ok, true, JSON.stringify(deferred))
    assert.equal(deferred.result.snapshot.prs[0].feedbackDecision.decision, 'defer')
    assert.equal(context.ledger.listTasks('p-pr').filter((task) => task.kind === 'repair').length, 0)
    assert.equal(context.calls.filter((call) => call.kind === 'create').length, 1, 'no extra PR write')
  } finally {
    context.ledger.close()
  }
})


test('project.create is bound to the host current workspace root', async () => {
  const workspace = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'autodev-control-ws-')))
  const other = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'autodev-control-other-')))
  const ledger = openLedger(':memory:')
  const host = fakeHost()
  const scheduler = createScheduler({ ledger, host })
  const control = createControl({ ledger, scheduler, acceptance: {}, host, workspaceRoot: workspace })
  try {
    const ok = await control.act({ kind: 'user' }, action('project.create', {
      projectId: 'ws-ok', expectedRevision: 0,
      payload: { id: 'ws-ok', name: '当前工作区', workspace, goal: '绑定工作区' },
    }))
    assert.equal(ok.ok, true, JSON.stringify(ok))
    assert.equal(ledger.getProject('ws-ok').workspace, workspace)

    const before = ledger.listProjects().length
    const denied = await control.act({ kind: 'user' }, action('project.create', {
      projectId: 'ws-other', expectedRevision: 0,
      payload: { id: 'ws-other', name: '其他工作区', workspace: other, goal: 'Խ界' },
    }))
    assert.equal(denied.ok, false)
    assert.equal(denied.error.code, 'WORKSPACE_MISMATCH')
    assert.equal(ledger.getProject('ws-other'), undefined, 'a denied create must not persist a project')
    assert.equal(ledger.listProjects().length, before, 'a denied create must not change stored state')
  } finally {
    try { ledger.close() } catch { /* closed */ }
    rmSync(workspace, { recursive: true, force: true, maxRetries: 10 })
    rmSync(other, { recursive: true, force: true, maxRetries: 10 })
  }
})
