import test from 'node:test'
import assert from 'node:assert/strict'

import { createSessionFixture, draftInput } from './helpers/session-team-fixture.js'
import { createHostAdapter } from '../src/host/subagents.js'

async function startTeam(f, team = {}) {
  const draft = await f.control.recordSessionDraft({ kind: 'session', sessionId: 's-team' }, {
    expectedRevision: 0,
    requestId: 'draft-team-1',
    workspace: f.workspace,
    draft: draftInput({ team: { mode: 'adaptive', maxEngineers: 2, maxReviewers: 1, maxCritics: 1, autoScale: true, continuousMembers: true, ...team } }),
  })
  const result = await f.control.startSessionTeam({ kind: 'user' }, {
    contractVersion: 1,
    sessionId: 's-team',
    expectedDraftRevision: draft.revision,
    draftDigest: draft.digest,
    requestId: 'start-team-1',
    capabilities: ['dispatch'],
  })
  assert.equal(result.ok, true)
  const project = f.ledger.getProject(result.operation.projectId)
  const captain = f.ledger.listMembers(project.id).find((member) => member.role === 'captain')
  return { project, captain }
}

function act(f, project, captain, type, payload, requestId) {
  return f.control.act({
    kind: 'member', memberId: captain.id, role: 'captain', sessionId: captain.sessionId, attemptId: null,
  }, {
    contractVersion: 1,
    projectId: project.id,
    expectedRevision: f.ledger.getProject(project.id).revision,
    requestId,
    type,
    payload,
  })
}

function attachRetirementHost(f) {
  const receipts = new WeakSet()
  f.host.stopMember = async () => ({ state: 'requested', controlId: 'fixture-stop' })
  f.host.awaitQuiescence = async ({ sessionId }) => {
    const project = f.ledger.listProjects().find((item) => f.ledger.listMembers(item.id).some((member) => member.sessionId === sessionId))
    const member = f.ledger.listMembers(project.id).find((item) => item.sessionId === sessionId)
    const receipt = {
      kind: 'quiescence_receipt', projectId: project.id, memberId: member.id, sessionId,
      attemptId: member.currentAttemptId ?? null, runId: project.runId,
      observedAt: Date.now(), controlId: 'fixture-stop',
    }
    receipts.add(receipt)
    if (member.retireState === 'pending') {
      f.ledger.confirmMemberRetired({ projectId: project.id, memberId: member.id, quiescenceReceipt: receipt })
    }
    return receipt
  }
  f.host.verifyQuiescenceReceipt = (receipt) => typeof receipt === 'object' && receipt !== null && receipts.has(receipt)
}

test('adaptive scale is bounded by policy and starts persistent members without a fixed default team', async () => {
  const f = createSessionFixture()
  try {
    const { project, captain } = await startTeam(f)
    assert.equal(f.ledger.listMembers(project.id).filter((member) => member.role === 'engineer').length, 0)
    const policy = await act(f, project, captain, 'team.policy.get', {}, 'policy-request-1')
    assert.equal(policy.ok, true)
    assert.equal(policy.result.team.maxEngineers, 2)

    const scaled = await act(f, project, captain, 'team.scale', { role: 'engineer', count: 2, reason: 'task demand' }, 'scale-request-1')
    assert.equal(scaled.ok, true, JSON.stringify(scaled))
    assert.equal(f.ledger.listMembers(project.id).filter((member) => member.role === 'engineer').length, 2)
    assert.equal(f.calls.startMemberAgent, 2)
    for (const member of f.ledger.listMembers(project.id).filter((item) => item.role === 'engineer')) {
      assert.match(member.sessionId, /^member-/u)
      assert.equal(member.continuous, true)
    }

    const over = await act(f, project, captain, 'team.scale', { role: 'engineer', count: 1, reason: 'more' }, 'scale-request-2')
    assert.equal(over.ok, false)
    assert.equal(over.error.code, 'TEAM_LIMIT_REACHED')
  } finally {
    f.close()
  }
})

test('a busy member retires only after quiescence and keeps attempt history', async () => {
  const f = createSessionFixture()
  attachRetirementHost(f)
  try {
    const { project, captain } = await startTeam(f)
    const scaled = await act(f, project, captain, 'team.scale', { role: 'engineer', count: 1, reason: 'work' }, 'scale-request-3')
    assert.equal(scaled.ok, true, JSON.stringify(scaled))
    const engineer = f.ledger.listMembers(project.id).find((member) => member.role === 'engineer')
    const task = f.ledger.listTasks(project.id)[0]
    f.ledger.startTaskForMember({
      projectId: project.id,
      taskId: task.id,
      memberId: engineer.id,
      expectedRevision: f.ledger.getProject(project.id).revision,
    })
    assert.equal(f.ledger.getMember(project.id, engineer.id).currentAttemptId !== null, true)

    const requested = await act(f, project, captain, 'team.retire', { memberId: engineer.id, reason: 'work done' }, 'retire-request-1')
    assert.equal(requested.ok, true, JSON.stringify(requested))
    assert.equal(requested.result.retirement.state, 'pending')
    assert.equal(f.ledger.getMember(project.id, engineer.id).retireState, 'pending')
    const receipt = await f.host.awaitQuiescence({ sessionId: engineer.sessionId })
    assert.equal(f.host.verifyQuiescenceReceipt(receipt), true)
    assert.equal(f.ledger.getMember(project.id, engineer.id).retireState, 'retired')
    const attempts = f.ledger.listAttempts(project.id)
    assert.ok(attempts.length > 0)
    assert.equal(attempts[0].state, 'revoked')
    assert.throws(() => f.ledger.assertExecutionLease({
      projectId: project.id, memberId: engineer.id, attemptId: attempts[0].id,
      sessionId: engineer.sessionId, runId: project.runId, generation: attempts[0].generation,
    }), (error) => error.code === 'STALE_ATTEMPT')
  } finally {
    f.close()
  }
})

test('requested retirement cannot be finalized with a forged trusted flag', async () => {
  const f = createSessionFixture()
  try {
    const { project, captain } = await startTeam(f)
    const scaled = await act(f, project, captain, 'team.scale', { role: 'engineer', count: 1, reason: 'work' }, 'scale-request-4')
    assert.equal(scaled.ok, true)
    const engineer = f.ledger.listMembers(project.id).find((member) => member.role === 'engineer')
    const task = f.ledger.listTasks(project.id)[0]
    f.ledger.startTaskForMember({
      projectId: project.id, taskId: task.id, memberId: engineer.id,
      expectedRevision: f.ledger.getProject(project.id).revision,
    })
    f.ledger.requestMemberRetirement({ projectId: project.id, memberId: engineer.id, reason: 'request only' })
    assert.equal(f.ledger.getMember(project.id, engineer.id).retireState, 'pending')
    assert.throws(() => f.ledger.confirmMemberRetired({
      projectId: project.id, memberId: engineer.id, quiescenceReceipt: { trusted: true },
    }), (error) => error.code === 'EVIDENCE_UNTRUSTED')
    assert.equal(f.ledger.getMember(project.id, engineer.id).retireState, 'pending')
  } finally {
    f.close()
  }
})

test('idle members retire through the same policy without a fake busy receipt', async () => {
  const f = createSessionFixture()
  try {
    const { project, captain } = await startTeam(f)
    const scaled = await act(f, project, captain, 'team.scale', { role: 'engineer', count: 1, reason: 'idle' }, 'scale-request-idle')
    assert.equal(scaled.ok, true)
    const engineer = f.ledger.listMembers(project.id).find((member) => member.role === 'engineer')
    const retired = await act(f, project, captain, 'team.retire', { memberId: engineer.id, reason: 'no demand' }, 'retire-request-idle')
    assert.equal(retired.ok, true)
    assert.equal(retired.result.retirement.state, 'retired')
    assert.equal(f.ledger.getMember(project.id, engineer.id).retireState, 'retired')
    assert.equal(f.ledger.listAttempts(project.id).length, 0)
  } finally {
    f.close()
  }
})

test('late quiescence from a previous attempt cannot settle the current generation', async () => {
  const f = createSessionFixture()
  try {
    const { project, captain } = await startTeam(f)
    const scaled = await act(f, project, captain, 'team.scale', { role: 'engineer', count: 1, reason: 'work' }, 'scale-request-late')
    assert.equal(scaled.ok, true)
    const engineer = f.ledger.listMembers(project.id).find((member) => member.role === 'engineer')
    const firstTask = f.ledger.listTasks(project.id)[0]
    const first = f.ledger.startTaskForMember({
      projectId: project.id, taskId: firstTask.id, memberId: engineer.id,
      expectedRevision: f.ledger.getProject(project.id).revision,
    })
    f.ledger.finishTask({
      projectId: project.id, taskId: firstTask.id, attemptId: first.attempt.id, memberId: engineer.id,
      expectedRevision: f.ledger.getProject(project.id).revision, status: 'completed',
    })
    const added = f.ledger.addTask({
      projectId: project.id, expectedRevision: f.ledger.getProject(project.id).revision,
      id: 'late-current', requirementId: firstTask.requirementId, title: 'current', kind: 'repair',
      inScope: ['src/current.js'],
    })
    const second = f.ledger.startTaskForMember({
      projectId: project.id, taskId: 'late-current', memberId: engineer.id,
      expectedRevision: added.project.revision,
    })
    f.ledger.requestMemberRetirement({ projectId: project.id, memberId: engineer.id, reason: 'current request' })
    assert.equal(f.ledger.getMember(project.id, engineer.id).retireState, 'pending')
    const oldReceipt = {
      kind: 'quiescence_receipt', projectId: project.id, memberId: engineer.id,
      sessionId: engineer.sessionId, attemptId: first.attempt.id,
      runId: f.ledger.getProject(project.id).runId, observedAt: Date.now(),
    }
    assert.throws(() => f.ledger.confirmMemberRetired({
      projectId: project.id, memberId: engineer.id, quiescenceReceipt: oldReceipt,
    }), (error) => error.code === 'STALE_ATTEMPT')
    assert.equal(f.ledger.getMember(project.id, engineer.id).retireState, 'pending')
    assert.equal(f.ledger.getAttempt(project.id, second.attempt.id).state, 'active')
    const currentReceipt = { ...oldReceipt, attemptId: second.attempt.id, observedAt: Date.now() }
    assert.equal(f.ledger.confirmMemberRetired({
      projectId: project.id, memberId: engineer.id, quiescenceReceipt: currentReceipt,
    }).retireState, 'retired')
    assert.equal(f.ledger.getAttempt(project.id, second.attempt.id).state, 'revoked')
    assert.equal(f.ledger.getAttempt(project.id, first.attempt.id).state, 'completed')
  } finally {
    f.close()
  }
})

test('persistent delivery uses the exact project owner even when two roots are live', async () => {
  const f = createSessionFixture()
  try {
    const { project, captain } = await startTeam(f)
    const scaled = await act(f, project, captain, 'team.scale', { role: 'engineer', count: 1, reason: 'work' }, 'scale-request-root')
    assert.equal(scaled.ok, true)
    const engineer = f.ledger.listMembers(project.id).find((member) => member.role === 'engineer')
    const sent = []
    const rootA = { id: project.sessionId, session: { header: { id: project.sessionId, origin: 'root' } } }
    const rootB = { id: 'other-root', session: { header: { id: 'other-root', origin: 'root' } } }
    const roots = [rootA, rootB]
    const subagents = {
      registerProvider() {}, getProvider() { return {} },
      async startActivation(spec) {
        return { id: 'activation-persistent', sessionId: 'persistent-engineer', dispose: async () => {} }
      },
      async sendMessage(sender, target, content) {
        sent.push({ sender, target, content })
        return { messageId: 'message-owner' }
      },
      async interrupt() {},
      async drainChildren() {},
    }
    const host = createHostAdapter({
      ctx: { version: '0.2.2-rc.1' },
      ledger: f.ledger,
      ports: {
        version: '0.2.2-rc.1', subagents,
        agents: { get: (id) => roots.find((root) => root.id === id), list: () => roots },
        events: { on() { return () => {} }, off() {} },
      },
    })
    host.bindControl(f.control)
    const started = await host.startMemberAgent({
      projectId: project.id, memberId: engineer.id, parentSessionId: rootA.id,
    })
    const delivered = await host.deliver({
      sessionId: started.sessionId, mode: 'queue', items: [{ body: 'task' }],
    })
    assert.equal(delivered.messageId, 'message-owner')
    assert.equal(sent.length, 1)
    assert.equal(sent[0].sender, rootA)
    roots.splice(0, 1)
    await assert.rejects(() => host.deliver({
      sessionId: started.sessionId, mode: 'queue', items: [{ body: 'must not fall back' }],
    }), (error) => error.code === 'PARENT_UNAVAILABLE')
    assert.equal(sent.length, 1)
  } finally {
    f.close()
  }
})

test('team controls are captain-only and do not expose arbitrary member creation to engineers', async () => {
  const f = createSessionFixture()
  try {
    const { project, captain } = await startTeam(f)
    const created = f.ledger.upsertMember({
      projectId: project.id, expectedRevision: f.ledger.getProject(project.id).revision,
      id: 'engineer-restricted', role: 'engineer', sessionId: 'engineer-session', activity: 'idle',
    })
    const engineer = { kind: 'member', memberId: created.member.id, role: 'engineer', sessionId: 'engineer-session', attemptId: null }
    const denied = await f.control.act(engineer, {
      contractVersion: 1, projectId: project.id, expectedRevision: f.ledger.getProject(project.id).revision,
      requestId: 'scale-denied-1', type: 'team.scale', payload: { role: 'engineer', count: 1, reason: 'x' },
    })
    assert.equal(denied.ok, false)
    assert.equal(denied.error.code, 'FORBIDDEN')
    assert.equal(f.ledger.listMembers(project.id).filter((member) => member.role === 'engineer').length, 1)
  } finally {
    f.close()
  }
})
