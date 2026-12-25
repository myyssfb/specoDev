import {
  LedgerError,
  OPEN_ATTEMPT_STATES,
  ROLE_FOR_TASK_KIND,
} from './contracts.js'

/**
 * Controlled dispatcher and message delivery loop.
 *
 * One project tick is serialized per project. The ledger remains the only
 * writer: the scheduler reserves persisted work first (attempt + outbox +
 * assignment handoff), then calls the host outside any transaction. A host
 * acceptance/failure is recorded later with the current revision; an unknown
 * outcome is recorded as uncertain and is never blindly re-dispatched.
 */
export function createScheduler({ ledger, host, clock = Date.now, requireToolGuard = false } = {}) {
  if (!ledger || typeof ledger.reserveDispatch !== 'function') {
    throw new LedgerError('INVALID_INPUT', 'createScheduler requires a ledger')
  }
  let closed = false
  const projectQueues = new Map()

  function guardBlocked() {
    if (!requireToolGuard) return null
    let capabilities = {}
    try {
      capabilities = host?.capabilities?.() ?? {}
    } catch {
      capabilities = {}
    }
    if (capabilities.toolRestriction === 'supported') return null
    return {
      code: 'HOST_UNSUPPORTED',
      message: 'no verified native member tool guard is installed; dispatch is closed',
    }
  }

  function now() {
    return clock()
  }

  function serialize(projectId, operation) {
    const previous = projectQueues.get(projectId) ?? Promise.resolve()
    const run = previous.then(operation, operation)
    const tracked = run.catch(() => {})
    projectQueues.set(projectId, tracked)
    return run.finally(() => {
      if (projectQueues.get(projectId) === tracked) projectQueues.delete(projectId)
    })
  }

  function hostUnsupported(reason) {
    return { code: 'HOST_UNSUPPORTED', message: reason }
  }

  function openMemberIds(projectId) {
    return new Set(
      ledger.listAttempts(projectId)
        .filter(attempt => OPEN_ATTEMPT_STATES.includes(attempt.state))
        .map(attempt => attempt.memberId),
    )
  }

  function promptPackageFor(task, reservation) {
    const latest = ledger.getLatestSnapshot(reservation.project.id, task.requirementId)
    return {
      task: {
        id: task.id,
        requirementId: task.requirementId,
        title: task.title,
        kind: task.kind,
        inScope: task.inScope,
        skills: Array.isArray(task.skills) ? task.skills : [],
        acceptanceCriteria: task.acceptanceCriteria,
        verifyCommands: task.verifyCommands,
      },
      attemptId: reservation.attempt.id,
      generation: reservation.attempt.generation,
      handoffId: reservation.handoffId,
      snapshotId: latest?.id ?? `snap-${task.requirementId}-init`,
    }
  }

  function checkVerificationPlan(projectId, task) {
    if (task.kind === 'critic') return
    const requirement = ledger.getRequirement(projectId, task.requirementId)
    const tasks = ledger.listTasks(projectId).filter(t => t.requirementId === task.requirementId && t.state !== 'cancelled')
    const defined = new Set(tasks.flatMap(t => t.verifyCommands.map(c => c.id)))
    const required = new Map()
    for (const scope of [requirement, task]) {
      for (const criterion of scope.acceptanceCriteria) {
        if (criterion.required === false) continue
        const ids = required.get(criterion.id) ?? new Set()
        for (const id of criterion.commandIds) ids.add(id)
        required.set(criterion.id, ids)
      }
    }
    for (const [criterion, ids] of required) {
      if (ids.size > 64) throw new LedgerError('INVALID_INPUT', `split ${criterion}: more than 64 receipts required`)
      const missing = [...ids].filter(id => !defined.has(id))
      if (missing.length) throw new LedgerError('VERIFICATION_MISSING', `${criterion} needs verifyCommands: ${missing.join(', ')}`)
    }
  }

  async function dispatchOne(projectId, task, member) {
    if (typeof host?.startMember !== 'function') {
      throw new LedgerError('HOST_UNSUPPORTED', 'the host adapter cannot start members')
    }
    const project = ledger.getProject(projectId)
    task = ledger.getTask(projectId, task.id)
    checkVerificationPlan(projectId, task)
    const reservation = ledger.reserveDispatch({
      projectId,
      expectedRevision: project.revision,
      taskId: task.id,
      memberId: member.id,
    })
    const attemptId = reservation.attempt.id
    let started
    try {
      if (typeof member.sessionId === 'string' && member.sessionId.length > 0 &&
          typeof host.bindPersistentAttempt === 'function' && typeof host.deliver === 'function' &&
          (typeof host.hasPersistentBinding !== 'function' || host.hasPersistentBinding(member.sessionId) === true)) {
        if (typeof host.deliver !== 'function') {
          throw new LedgerError('HOST_UNSUPPORTED', 'the host cannot deliver work to a persistent member')
        }
        await host.bindPersistentAttempt({
          sessionId: member.sessionId,
          projectId,
          memberId: member.id,
          attemptId,
          runId: reservation.attempt.runId,
          generation: reservation.attempt.generation,
          snapshotId: promptPackageFor(task, reservation).snapshotId,
        })
        const packageValue = promptPackageFor(task, reservation)
        const delivered = await host.deliver({
          sessionId: member.sessionId,
          mode: 'queue',
          items: [{ body: `Task ${task.id}: ${task.title}\n${JSON.stringify(packageValue)}`, package: packageValue }],
        })
        started = {
          sessionId: member.sessionId,
          messageId: delivered.messageId,
          ...(delivered.invocation ? { invocation: delivered.invocation } : {}),
        }
      } else {
        started = await host.startMember({
          projectId,
          memberId: member.id,
          role: member.role,
          attemptId,
          taskId: task.id,
          generation: reservation.attempt.generation,
          modelRoute: member.modelRoute ?? project.settings?.roleModels?.[member.role] ?? project.settings?.defaultModel ?? null,
          promptPackage: promptPackageFor(task, reservation),
        })
      }
    } catch (error) {
      const current = ledger.getProject(projectId)
      const rejected = error?.code === 'HOST_REJECTED' || error?.code === 'SKILL_MISSING'
      try {
        ledger.recordDispatchFailed({
          projectId,
          expectedRevision: current.revision,
          attemptId,
          code: error?.code === 'SKILL_MISSING' ? 'SKILL_MISSING' : (rejected ? 'HOST_REJECTED' : 'DISPATCH_UNCERTAIN'),
          outcome: rejected ? 'rejected' : 'uncertain',
        })
      } catch {
        // The reservation may already have been fenced by a concurrent recovery;
        // still report the honest failure instead of retrying.
      }
      if (error?.code === 'SKILL_MISSING') throw error
      throw rejected
        ? new LedgerError('HOST_REJECTED', 'the host rejected starting the member')
        : new LedgerError('DISPATCH_UNCERTAIN', 'the host did not confirm member start; reconcile before retrying')
    }
    if (started?.pending === true && started.launch !== null && typeof started.launch === 'object') {
      return {
        pending: true,
        launch: started.launch,
        taskId: task.id,
        attemptId,
        operationId: reservation.outboxId,
        handoffId: reservation.handoffId,
        attempt: reservation.attempt,
        project: reservation.project,
      }
    }
    if (typeof started?.sessionId !== 'string' || typeof started?.messageId !== 'string') {
      const current = ledger.getProject(projectId)
      try {
        ledger.recordDispatchFailed({
          projectId,
          expectedRevision: current.revision,
          attemptId,
          code: 'HOST_CONTRACT_VIOLATION',
          outcome: 'uncertain',
        })
      } catch { /* reported below */ }
      throw new LedgerError('DISPATCH_UNCERTAIN', 'the host returned no verifiable session/message identity')
    }
    const current = ledger.getProject(projectId)
    const accepted = ledger.recordDispatchAccepted({
      projectId,
      expectedRevision: current.revision,
      attemptId,
      hostMessageId: started.messageId,
      sessionId: started.sessionId,
    })
    return {
      taskId: task.id,
      attemptId,
      operationId: reservation.outboxId,
      handoffId: reservation.handoffId,
      attempt: accepted.attempt,
      project: accepted.project,
      ...(started.invocation ? { invocation: started.invocation } : {}),
    }
  }

  async function tick({ projectId, eventId } = {}) {
    if (closed) {
      return { dispatched: [], blocked: [{ code: 'SCHEDULER_CLOSED', message: 'scheduler is shut down' }] }
    }
    if (typeof projectId !== 'string' || projectId.length === 0) {
      throw new LedgerError('INVALID_INPUT', 'tick requires a projectId')
    }
    const project = ledger.getProject(projectId)
    if (project === undefined) throw new LedgerError('PROJECT_NOT_FOUND', 'project does not exist')
    try {
      ledger.assertDispatchAllowed(projectId)
    } catch (error) {
      return {
        dispatched: [],
        blocked: [{ code: error.code ?? 'NOT_RUNNING', message: error.message, eventId: eventId ?? null }],
      }
    }
    if (typeof host?.startMember !== 'function') {
      return { dispatched: [], blocked: [hostUnsupported('the host adapter cannot start members')] }
    }
    const guard = guardBlocked()
    if (guard !== null) return { dispatched: [], blocked: [{ ...guard, eventId: eventId ?? null }] }
    return serialize(projectId, async () => {
      const dispatched = []
      const blocked = []
      const busyMembers = openMemberIds(projectId)
      const pending = ledger.listTasks(projectId).filter(task => task.state === 'pending')
      for (const task of pending) {
        if (closed) break
        let member
        if (task.preferredMemberId !== undefined) {
          const preferred = ledger.getMember(projectId, task.preferredMemberId)
          if (preferred !== undefined && !busyMembers.has(preferred.id)) member = preferred
        }
        if (member === undefined) member = ledger.findIdleMember(projectId, ROLE_FOR_TASK_KIND[task.kind])
        const explanation = ledger.explainDispatch({ projectId, taskId: task.id })
        if (explanation.blocked) {
          blocked.push(explanation.blocker)
          continue
        }
        if (member === undefined || busyMembers.has(member.id)) {
          blocked.push({
            code: 'MEMBER_UNAVAILABLE',
            message: `no idle ${ROLE_FOR_TASK_KIND[task.kind]} member is available`,
            taskId: task.id,
          })
          continue
        }
        try {
          const result = await dispatchOne(projectId, task, member)
          busyMembers.add(member.id)
          dispatched.push(result.taskId)
        } catch (error) {
          blocked.push({
            ...(error?.blocker && typeof error.blocker === 'object' ? error.blocker : {}),
            code: error.code ?? 'DISPATCH_FAILED',
            message: error.message,
            taskId: task.id,
          })
        }
      }
      return { dispatched, blocked }
    })
  }

  async function dispatchTask({ projectId, taskId, memberId }) {
    if (closed) throw new LedgerError('SCHEDULER_CLOSED', 'scheduler is shut down')
    ledger.assertDispatchAllowed(projectId)
    const guard = guardBlocked()
    if (guard !== null) throw new LedgerError(guard.code, guard.message)
    const task = ledger.getTask(projectId, taskId)
    const member = ledger.getMember(projectId, memberId)
    if (member === undefined) throw new LedgerError('MEMBER_NOT_FOUND', 'target member is not registered')
    return serialize(projectId, () => dispatchOne(projectId, task, member))
  }

  async function deliverMessages({ projectId, recipientId, maxBytes } = {}) {
    if (closed) return null
    const member = ledger.getMember(projectId, recipientId)
    if (member === undefined || typeof member.sessionId !== 'string') {
      throw new LedgerError('MEMBER_NOT_READY', 'recipient member has no host session')
    }
    if (typeof host?.deliver !== 'function') throw new LedgerError('HOST_UNSUPPORTED', 'the host adapter cannot deliver messages')
    return serialize(projectId, async () => {
      const reservation = ledger.reserveDelivery({ projectId, recipientId, maxBytes })
      if (reservation === null) return null
      try {
        const delivered = await host.deliver({
          sessionId: member.sessionId,
          attemptId: reservation.batch.attemptId,
          batchId: reservation.batch.id,
          items: reservation.items,
          mode: 'queue',
        })
        if (typeof delivered?.messageId !== 'string') throw new LedgerError('DISPATCH_UNCERTAIN', 'host did not return a message id')
        const acknowledged = ledger.acknowledgeDelivery({
          projectId, batchId: reservation.batch.id, hostMessageId: delivered.messageId,
        })
        return { accepted: true, batch: acknowledged.batch, items: reservation.items }
      } catch (error) {
        if (error?.code === 'HOST_REJECTED') {
          ledger.rejectDelivery({ projectId, batchId: reservation.batch.id, code: 'HOST_REJECTED' })
          throw new LedgerError('HOST_REJECTED', 'the host rejected the message batch; messages remain queued')
        }
        ledger.markDeliveryUncertain({ projectId, batchId: reservation.batch.id, code: 'DELIVERY_UNCERTAIN' })
        throw new LedgerError('DISPATCH_UNCERTAIN', 'message delivery outcome is unknown; the batch is not re-sent blindly')
      }
    })
  }

  /**
   * The emergency/stop channel is reserved separately from ordinary guidance.
   * Success here means only "request delivered"; the project is not stopped
   * until the host confirms quiescence and the ledger records that settlement.
   */
  async function deliverControl({ projectId, recipientId, maxBytes } = {}) {
    if (closed) return null
    const member = ledger.getMember(projectId, recipientId)
    if (member === undefined || typeof member.sessionId !== 'string') {
      throw new LedgerError('MEMBER_NOT_READY', 'recipient member has no host session')
    }
    if (typeof host?.deliver !== 'function') throw new LedgerError('HOST_UNSUPPORTED', 'the host adapter cannot deliver messages')
    return serialize(projectId, async () => {
      const reservation = ledger.reserveControlDelivery({ projectId, recipientId, maxBytes })
      if (reservation === null) return null
      try {
        const delivered = await host.deliver({
          sessionId: member.sessionId,
          attemptId: reservation.batch.attemptId,
          batchId: reservation.batch.id,
          items: reservation.items,
          mode: 'steer',
        })
        if (typeof delivered?.messageId !== 'string') throw new LedgerError('DISPATCH_UNCERTAIN', 'host did not return a message id')
        const acknowledged = ledger.acknowledgeDelivery({
          projectId, batchId: reservation.batch.id, hostMessageId: delivered.messageId,
        })
        const project = ledger.getProject(projectId)
        return {
          delivered: true,
          stopped: ['stopped'].includes(project.state),
          batch: acknowledged.batch,
          projectState: project.state,
          items: reservation.items,
        }
      } catch (error) {
        if (error?.code === 'HOST_REJECTED') {
          ledger.rejectDelivery({ projectId, batchId: reservation.batch.id, code: 'HOST_REJECTED' })
          throw new LedgerError('HOST_REJECTED', 'the host rejected the stop request; it was not delivered')
        }
        ledger.markDeliveryUncertain({ projectId, batchId: reservation.batch.id, code: 'CONTROL_UNCERTAIN' })
        throw new LedgerError('DISPATCH_UNCERTAIN', 'stop request delivery is unknown; do not claim the member stopped')
      }
    })
  }

  async function shutdown() {
    if (closed) return
    closed = true
    await Promise.allSettled([...projectQueues.values()])
  }

  return {
    tick,
    dispatchTask,
    deliverMessages,
    deliverControl,
    shutdown,
    get closed() {
      return closed
    },
    now,
  }
}
