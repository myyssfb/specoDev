import test from 'node:test'
import assert from 'node:assert/strict'

import { openLedger } from '../src/core/ledger.js'
import { createScheduler } from '../src/core/scheduler.js'

function setupProject(ledger, id = 'project-scheduler') {
  let project = ledger.createProject({ id, name: '村情试点', workspace: process.cwd(), goal: '验证受控调度' })
  project = ledger.startProject(project.id, project.revision)
  return project
}

function addRequirement(ledger, project, id) {
  const result = ledger.addRequirement({ projectId: project.id, expectedRevision: project.revision, id, title: `需求 ${id}` })
  return result.project
}

function addTask(ledger, project, requirementId, id, extra = {}) {
  const result = ledger.addTask({
    projectId: project.id,
    expectedRevision: project.revision,
    id,
    requirementId,
    title: `任务 ${id}`,
    kind: 'implementation',
    ...extra,
  })
  return result.project
}

function registerMember(ledger, project, id, role, activity = 'idle') {
  return ledger.upsertMember({
    projectId: project.id,
    expectedRevision: project.revision,
    id,
    role,
    sessionId: `session-${id}`,
    activity,
  }).project
}

function fakeHost(mode = 'accept') {
  const calls = []
  return {
    calls,
    state: 'online',
    version: 'fake-host-0.1',
    capabilities: () => ({ memberLifecycle: 'supported', evidence: 'unverified' }),
    async startMember(input) {
      calls.push({ kind: 'start', ...input })
      if (mode === 'reject') {
        const error = new Error('host refused')
        error.code = 'HOST_REJECTED'
        throw error
      }
      if (mode === 'uncertain') throw new Error('socket closed before acknowledgement')
      return { sessionId: `session-${input.memberId}`, messageId: `message-${input.attemptId}` }
    },
    async deliver(input) {
      calls.push({ kind: 'deliver', ...input })
      if (mode === 'reject') {
        const error = new Error('host refused delivery')
        error.code = 'HOST_REJECTED'
        throw error
      }
      return { messageId: `delivery-${input.batchId}` }
    },
  }
}

test('tick dispatches parallel work inside one requirement and reports honest blockers', async () => {
  const ledger = openLedger(':memory:')
  try {
    let project = setupProject(ledger)
    project = addRequirement(ledger, project, 'req-1')
    project = addRequirement(ledger, project, 'req-2')
    project = addTask(ledger, project, 'req-1', 'impl-a', { inScope: ['src/core/ledger.js'] })
    project = addTask(ledger, project, 'req-1', 'dep-b', { dependencies: ['impl-a'] })
    project = addTask(ledger, project, 'req-2', 'other-c')
    project = addTask(ledger, project, 'req-1', 'impl-d', { inScope: ['src/core/contracts.js'] })
    project = registerMember(ledger, project, 'engineer-a', 'engineer')
    project = registerMember(ledger, project, 'engineer-b', 'engineer')

    const host = fakeHost()
    const scheduler = createScheduler({ ledger, host })
    const result = await scheduler.tick({ projectId: project.id, eventId: 'event-1' })
    assert.deepEqual([...result.dispatched].sort(), ['impl-a', 'impl-d'])
    const codes = result.blocked.map(blocker => blocker.code)
    assert.ok(codes.includes('DEPENDENCY_BLOCKED'))
    assert.ok(codes.includes('REQUIREMENT_BUSY'))
    assert.equal(host.calls.length, 2)
    assert.equal(ledger.getTask(project.id, 'impl-a').state, 'running')
    assert.equal(ledger.getTask(project.id, 'impl-d').state, 'running')
    const attempts = ledger.listAttempts(project.id)
    assert.equal(attempts.filter(attempt => attempt.state === 'active').length, 2)
    for (const attempt of attempts) assert.equal(attempt.generation, 1)
    const handoffs = ledger.listHandoffs(project.id)
    assert.equal(handoffs.length, 2)
    for (const handoff of handoffs) {
      assert.equal(handoff.kind, 'captain_assignment')
      assert.equal(handoff.state, 'sent')
      assert.equal(typeof handoff.package.goal, 'string')
      assert.ok(Array.isArray(handoff.package.recoverySteps))
    }

    const second = await scheduler.tick({ projectId: project.id, eventId: 'event-2' })
    assert.deepEqual(second.dispatched, [])
    assert.equal(host.calls.length, 2, 'a second tick does not duplicate live work')
    await scheduler.shutdown()
    const afterShutdown = await scheduler.tick({ projectId: project.id })
    assert.equal(afterShutdown.blocked[0].code, 'SCHEDULER_CLOSED')
  } finally {
    ledger.close()
  }
})

test('rejected and uncertain host starts are recorded without blind re-dispatch', async () => {
  const ledger = openLedger(':memory:')
  try {
    let project = setupProject(ledger, 'reject-project')
    project = addRequirement(ledger, project, 'req-1')
    project = addTask(ledger, project, 'req-1', 'task-1')
    project = registerMember(ledger, project, 'engineer-a', 'engineer')
    const rejecting = fakeHost('reject')
    const rejectingScheduler = createScheduler({ ledger, host: rejecting })
    const rejected = await rejectingScheduler.tick({ projectId: project.id })
    assert.deepEqual(rejected.dispatched, [])
    assert.equal(rejected.blocked[0].code, 'HOST_REJECTED')
    assert.equal(ledger.getTask(project.id, 'task-1').state, 'pending')
    assert.equal(ledger.listAttempts(project.id)[0].state, 'revoked')
    assert.equal(ledger.listOperations(project.id)[0].state, 'failed')
    await rejectingScheduler.shutdown()

    const uncertainHost = fakeHost('uncertain')
    const uncertainScheduler = createScheduler({ ledger, host: uncertainHost })
    const uncertain = await uncertainScheduler.tick({ projectId: project.id })
    assert.equal(uncertain.blocked[0].code, 'DISPATCH_UNCERTAIN')
    assert.equal(ledger.getTask(project.id, 'task-1').state, 'recovery_pending')
    const attempts = ledger.listAttempts(project.id)
    assert.equal(attempts.at(-1).state, 'recovery_pending')
    assert.equal(ledger.listOperations(project.id).at(-1).state, 'uncertain')
    const again = await uncertainScheduler.tick({ projectId: project.id })
    assert.deepEqual(again.dispatched, [])
    assert.equal(uncertainHost.calls.length, 1, 'an unknown dispatch outcome is not retried automatically')
    await uncertainScheduler.shutdown()
  } finally {
    ledger.close()
  }
})

test('paused and stopped projects admit no dispatch until the real user resumes', async () => {
  const ledger = openLedger(':memory:')
  try {
    let project = setupProject(ledger, 'paused-project')
    project = addRequirement(ledger, project, 'req-1')
    project = addTask(ledger, project, 'req-1', 'task-1')
    project = registerMember(ledger, project, 'engineer-a', 'engineer')
    const host = fakeHost()
    const scheduler = createScheduler({ ledger, host })

    const paused = ledger.pauseProject(project.id, project.revision)
    project = paused.project
    assert.equal(project.state, 'pausing')
    const blocked = await scheduler.tick({ projectId: project.id })
    assert.equal(blocked.blocked[0].code, 'NOT_RUNNING')
    assert.equal(host.calls.length, 0)
    project = ledger.recordControlSettled({
      projectId: project.id, expectedRevision: project.revision, controlId: paused.control.id, status: 'settled',
    }).project
    assert.equal(project.state, 'paused')
    assert.equal((await scheduler.tick({ projectId: project.id })).dispatched.length, 0)

    project = ledger.resumeProject(project.id, project.revision)
    const running = await scheduler.tick({ projectId: project.id })
    assert.deepEqual(running.dispatched, ['task-1'])
    await scheduler.shutdown()
  } finally {
    ledger.close()
  }
})

test('messages merge safely, preserve originals, batch by bytes and separate acceptance from handling', async () => {
  const ledger = openLedger(':memory:')
  try {
    let project = setupProject(ledger, 'messages-project')
    project = addRequirement(ledger, project, 'req-1')
    project = addTask(ledger, project, 'req-1', 'task-1')
    project = registerMember(ledger, project, 'engineer-a', 'engineer')
    const started = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-1', memberId: 'engineer-a' })
    project = started.project
    const attemptId = started.attempt.id

    const first = ledger.enqueueMessage({
      projectId: project.id, senderId: 'captain-1', recipientId: 'engineer-a', taskId: 'task-1',
      attemptId: null, type: 'guidance', body: '先实现本地存储', idempotencyKey: 'guidance-1',
    })
    const duplicate = ledger.enqueueMessage({
      projectId: project.id, senderId: 'captain-1', recipientId: 'engineer-a', taskId: 'task-1',
      attemptId: null, type: 'guidance', body: '先实现本地存储', idempotencyKey: 'guidance-1',
    })
    assert.equal(duplicate.message.id, first.message.id)
    assert.equal(duplicate.duplicate, true)
    const second = ledger.enqueueMessage({
      projectId: project.id, senderId: 'captain-1', recipientId: 'engineer-a', taskId: 'task-1',
      attemptId: null, type: 'guidance', body: '再补字段校验',
    })
    const decision = ledger.enqueueMessage({
      projectId: project.id, senderId: 'captain-1', recipientId: 'engineer-a', taskId: 'task-1',
      attemptId: null, type: 'decision', body: '字段以身份证去重',
    })
    const statusOld = ledger.enqueueMessage({
      projectId: project.id, senderId: 'captain-1', recipientId: 'engineer-a', taskId: 'task-1',
      attemptId: null, type: 'replaceable-status', body: '状态：草稿',
    })
    const statusNew = ledger.enqueueMessage({
      projectId: project.id, senderId: 'captain-1', recipientId: 'engineer-a', taskId: 'task-1',
      attemptId: null, type: 'replaceable-status', body: '状态：实现中',
    })
    const originals = ledger.listMessages(project.id)
    const superseded = originals.find(message => message.id === statusOld.message.id)
    assert.equal(superseded.state, 'rejected')
    assert.equal(superseded.rejectionCode, 'SUPERSEDED')
    assert.equal(superseded.supersededBy, statusNew.message.id)
    assert.equal(superseded.body, '状态：草稿', 'the superseded original text remains traceable')
    assert.equal(originals.find(message => message.id === decision.message.id).state, 'queued')

    const host = fakeHost()
    const scheduler = createScheduler({ ledger, host })
    const delivered = await scheduler.deliverMessages({ projectId: project.id, recipientId: 'engineer-a' })
    assert.equal(delivered.accepted, true)
    assert.deepEqual(host.calls[0].items.map(item => item.id), [
      first.message.id, second.message.id, decision.message.id, statusNew.message.id,
    ])
    assert.equal(host.calls[0].mode, 'queue')
    const batch = delivered.batch
    assert.equal(batch.state, 'accepted')
    assert.equal(ledger.listMessages(project.id, { recipientId: 'engineer-a' })
      .filter(message => message.state === 'accepted').length, 4)
    assert.equal(ledger.listMessages(project.id, { recipientId: 'engineer-a' })
      .filter(message => message.state === 'handled').length, 0)

    const handled = ledger.acknowledgeHandled({
      projectId: project.id, batchId: batch.id, attemptId, handledMessageIds: [first.message.id, decision.message.id],
    })
    assert.deepEqual(handled.remaining.sort(), [second.message.id, statusNew.message.id].sort())
    const handledRows = ledger.listMessages(project.id).filter(message => message.state === 'handled')
    assert.equal(handledRows.length, 2)
    assert.notEqual(handledRows[0].handledAt, null)
    assert.throws(
      () => ledger.acknowledgeHandled({
        projectId: project.id, batchId: batch.id, attemptId, handledMessageIds: ['not-in-batch'],
      }),
      error => error.code === 'INVALID_INPUT',
    )
    await scheduler.shutdown()
  } finally {
    ledger.close()
  }
})

test('byte batching never splits a message and warning/backpressure limits stay visible', () => {
  const ledger = openLedger(':memory:')
  try {
    let project = setupProject(ledger, 'capacity-project')
    project = addRequirement(ledger, project, 'req-1')
    project = addTask(ledger, project, 'req-1', 'task-1')
    project = registerMember(ledger, project, 'engineer-a', 'engineer')
    project = ledger.updateSettings(project.id, project.revision, {
      queue: { batchBytes: 128, maxMessageBytes: 64, warnMessages: 2, maxMessages: 3, maxBytes: 4096 },
    })
    project = ledger.upsertMember({
      projectId: project.id, expectedRevision: project.revision, id: 'engineer-b', role: 'engineer',
      sessionId: 'session-engineer-b', activity: 'idle',
    }).project

    const bodies = ['a'.repeat(60), 'b'.repeat(60), 'c'.repeat(60)]
    const ids = bodies.map((body, index) => ledger.enqueueMessage({
      projectId: project.id, senderId: 'captain-1', recipientId: 'engineer-b', type: 'guidance', body,
    }).message.id)
    const stats = ledger.getQueueStats(project.id, 'engineer-b')
    assert.equal(stats.queuedMessages, 3)
    assert.ok(stats.warnings.some(warning => warning.code === 'QUEUE_WARN'))
    assert.throws(
      () => ledger.enqueueMessage({
        projectId: project.id, senderId: 'captain-1', recipientId: 'engineer-b', type: 'guidance', body: 'd'.repeat(10),
      }),
      error => error.code === 'QUEUE_BACKPRESSURE',
    )
    const stop = ledger.enqueueMessage({
      projectId: project.id, senderId: 'captain-1', recipientId: 'engineer-b', type: 'stop', body: '立即停止当前写入',
    })
    assert.equal(stop.message.state, 'queued', 'the stop control channel is independent of normal backpressure')
    assert.equal(ledger.getQueueStats(project.id, 'engineer-b').stopMessages, 1)
    assert.throws(
      () => ledger.reserveDelivery({ projectId: project.id, recipientId: 'engineer-b', maxBytes: 32 }),
      error => error.code === 'INVALID_INPUT',
      'a batch cannot be smaller than a single allowed message',
    )

    const firstBatch = ledger.reserveDelivery({ projectId: project.id, recipientId: 'engineer-b' })
    assert.deepEqual(firstBatch.items.map(item => item.id), [ids[0], ids[1]])
    assert.equal(firstBatch.items.some(item => item.type === 'stop'), false)
    const secondBatch = ledger.reserveDelivery({ projectId: project.id, recipientId: 'engineer-b' })
    assert.deepEqual(secondBatch.items.map(item => item.id), [ids[2]])
    const thirdBatch = ledger.reserveDelivery({ projectId: project.id, recipientId: 'engineer-b' })
    assert.equal(thirdBatch, null)
    const controlBatch = ledger.reserveControlDelivery({ projectId: project.id, recipientId: 'engineer-b' })
    assert.equal(controlBatch.batch.priority, 'stop')
    assert.deepEqual(controlBatch.items.map(item => item.id), [stop.message.id])
  } finally {
    ledger.close()
  }
})

test('missing mandatory verification blocks automatic and explicit dispatch before reservation', async () => {
  const ledger = openLedger(':memory:')
  try {
    let project = setupProject(ledger)
    const projectId = project.id
    project = ledger.addRequirement({ projectId, expectedRevision: project.revision, id: 'req', title: 'Offline',
      acceptanceCriteria: [{ id: 'offline', text: 'Validate offline', commandIds: ['avd-offline-verify'] }] }).project
    project = addTask(ledger, project, 'req', 'impl')
    project = registerMember(ledger, project, 'eng', 'engineer')
    const host = fakeHost()
    const scheduler = createScheduler({ ledger, host })
    const dispatch = () => scheduler.dispatchTask({ projectId, taskId: 'impl', memberId: 'eng' })
    await assert.rejects(dispatch, { code: 'VERIFICATION_MISSING', message: /avd-offline-verify/ })
    const tick = await scheduler.tick({ projectId, eventId: 'missing' })
    assert.equal(tick.blocked[0].code, 'VERIFICATION_MISSING')
    assert.equal(ledger.listAttempts(projectId).length, 0)
    assert.equal(host.calls.length, 0)
    addTask(ledger, ledger.getProject(projectId), 'req', 'verify', { kind: 'verification', dependencies: ['impl'],
      verifyCommands: [{ id: 'avd-offline-verify', executable: 'node', args: ['--version'] }] })
    assert.equal((await dispatch()).taskId, 'impl')
  } finally { ledger.close() }
})
