import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'

import { sha256, stableStringify } from '../src/core/contracts.js'

let ledgerModule
try {
  ledgerModule = await import('../src/core/ledger.js')
} catch (error) {
  if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.message.includes('ledger.js')) throw error
}

function openLedger(path, options) {
  assert.equal(typeof ledgerModule?.openLedger, 'function', 'the durable project ledger is available')
  return ledgerModule.openLedger(path, options)
}

function temporaryDirectory() {
  const tempRoot = realpathSync(tmpdir())
  const root = realpathSync(mkdtempSync(join(tempRoot, 'dsh-autodev-ledger-')))
  return {
    root,
    cleanup() {
      assert.equal(dirname(root), tempRoot, 'cleanup stays directly inside the temporary directory')
      assert.ok(basename(root).startsWith('dsh-autodev-ledger-'), 'cleanup targets only this test fixture')
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    },
  }
}

test('project edits use revisions and reject stale writes without overwriting newer data', () => {
  const ledger = openLedger(':memory:')
  try {
    const created = ledger.createProject({ id: 'project-a', name: '村情项目', workspace: process.cwd(), goal: '离线村户管理' })
    assert.equal(created.state, 'ready')
    assert.equal(created.revision, 1)
    const updated = ledger.updateProject('project-a', created.revision, { name: '村情项目一期' })
    assert.equal(updated.revision, 2)
    assert.throws(
      () => ledger.updateProject('project-a', created.revision, { name: '过期修改' }),
      error => error.code === 'REVISION_CONFLICT',
    )
    assert.equal(ledger.getProject('project-a').name, '村情项目一期')
    assert.deepEqual(ledger.listProjects().map(project => project.id), ['project-a'])
  } finally {
    ledger.close()
  }
})

test('a team can parallelize one requirement but respects dependencies and member ownership', () => {
  const ledger = openLedger(':memory:')
  try {
    let project = ledger.createProject({ id: 'project-d', name: '任务项目', workspace: process.cwd(), goal: '验证任务依赖' })
    project = ledger.startProject(project.id, project.revision)
    let result = ledger.addRequirement({ projectId: project.id, expectedRevision: project.revision, id: 'req-a', title: '村户管理' })
    project = result.project
    result = ledger.addRequirement({ projectId: project.id, expectedRevision: project.revision, id: 'req-b', title: '走访记录' })
    project = result.project
    result = ledger.addTask({ projectId: project.id, expectedRevision: project.revision, id: 'task-a', requirementId: 'req-a', title: '本地数据', kind: 'implementation' })
    project = result.project
    result = ledger.addTask({ projectId: project.id, expectedRevision: project.revision, id: 'task-b', requirementId: 'req-a', title: '依赖数据的界面', kind: 'implementation', dependencies: ['task-a'] })
    project = result.project
    result = ledger.addTask({ projectId: project.id, expectedRevision: project.revision, id: 'task-c', requirementId: 'req-b', title: '走访界面', kind: 'implementation' })
    project = result.project
    result = ledger.addTask({ projectId: project.id, expectedRevision: project.revision, id: 'task-d', requirementId: 'req-a', title: '独立界面', kind: 'implementation' })
    project = result.project

    assert.throws(() => ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-b', memberId: 'ui' }), error => error.code === 'DEPENDENCY_BLOCKED')
    result = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-a', memberId: 'data' })
    project = result.project
    const firstAttempt = result.attempt.id
    assert.throws(() => ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-c', memberId: 'ui' }), error => error.code === 'REQUIREMENT_BUSY')
    result = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-d', memberId: 'ui' })
    project = result.project
    assert.throws(() => ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-b', memberId: 'ui' }), error => error.code === 'DEPENDENCY_BLOCKED')
    result = ledger.finishTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-a', attemptId: firstAttempt, memberId: 'data', status: 'completed' })
    project = result.project
    result = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-b', memberId: 'data' })
    assert.equal(result.task.state, 'running')
    assert.equal(result.project.activeRequirementId, 'req-a')
  } finally {
    ledger.close()
  }
})

test('a recovered task rejects late results and remains fenced until quiescence is confirmed', () => {
  const fixture = temporaryDirectory()
  const databasePath = join(fixture.root, 'recovery.sqlite')
  let ledger
  try {
    ledger = openLedger(databasePath)
    let project = ledger.createProject({ id: 'project-c', name: '恢复项目', workspace: process.cwd(), goal: '验证代次' })
    project = ledger.startProject(project.id, project.revision)
    assert.equal(typeof ledger.addRequirement, 'function', 'requirements can be recorded')
    let result = ledger.addRequirement({ projectId: project.id, expectedRevision: project.revision, id: 'requirement-1', title: '村户管理' })
    project = result.project
    result = ledger.addTask({ projectId: project.id, expectedRevision: project.revision, id: 'task-1', requirementId: 'requirement-1', title: '实现村户列表', kind: 'implementation' })
    project = result.project
    result = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-1', memberId: 'engineer' })
    const oldAttempt = result.attempt.id
    ledger.close()
    ledger = undefined

    ledger = openLedger(databasePath)
    project = ledger.getProject('project-c')
    assert.equal(project.state, 'resume_required')
    assert.throws(
      () => ledger.finishTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-1', attemptId: oldAttempt, memberId: 'engineer', status: 'completed' }),
      error => error.code === 'STALE_ATTEMPT',
    )
    assert.throws(() => ledger.resumeProject(project.id, project.revision), error => error.code === 'RECOVERY_UNSETTLED')
    result = ledger.confirmAttemptQuiescence({ projectId: project.id, expectedRevision: project.revision, attemptId: oldAttempt })
    project = result.project
    assert.equal(result.task.state, 'pending')
    project = ledger.resumeProject(project.id, project.revision)
    result = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-1', memberId: 'engineer' })
    assert.notEqual(result.attempt.id, oldAttempt)
  } finally {
    ledger?.close()
    fixture.cleanup()
  }
})

function startSession(ledger, sessionId) {
  const draft = { name: sessionId, goal: 'test lease ownership', requirement: null, initialTasks: [] }
  const input = { sessionId, workspace: process.cwd(), draft, requestId: `request-${sessionId}` }
  ledger.recordSessionDraft({ ...input, expectedRevision: 0, authorSessionId: sessionId })
  return ledger.createProjectFromDraft({ ...input, capabilities: ['dispatch'] }).project
}

function settleStop(ledger, project) {
  const stop = ledger.stopProject(project.id, project.revision, 'done')
  return ledger.recordControlSettled({
    projectId: project.id, expectedRevision: stop.project.revision, controlId: stop.control.id, status: 'settled',
  }).project
}

test('after stop and release an old session cannot resume over the new workspace owner', () => {
  const ledger = openLedger(':memory:')
  try {
    const stopped = settleStop(ledger, startSession(ledger, 'owner-a'))
    ledger.releaseWorkspaceLease(stopped.id)
    const other = startSession(ledger, 'owner-b')
    const controls = ledger.listControls(stopped.id)
    assert.throws(() => ledger.requestControl({
      type: 'resume', projectId: stopped.id, expectedRevision: stopped.revision,
    }), { code: 'SESSION_DIRECTORY_BUSY' })
    assert.deepEqual(ledger.getProject(stopped.id), stopped)
    assert.deepEqual(ledger.listControls(stopped.id), controls)
    assert.deepEqual(ledger.getProject(other.id), other)
  } finally {
    ledger.close()
  }
})

test('uncontested session resume reacquires an exclusive workspace lease', () => {
  const ledger = openLedger(':memory:')
  try {
    const stopped = settleStop(ledger, startSession(ledger, 'owner-a'))
    ledger.releaseWorkspaceLease(stopped.id)
    const resumed = ledger.resumeProject(stopped.id, stopped.revision)
    assert.equal(resumed.state, 'running')
    assert.throws(() => ledger.acquireWorkspaceLease({
      workspace: resumed.workspace, sessionId: 'owner-b', projectId: 'project-b',
    }), { code: 'SESSION_DIRECTORY_BUSY' })
  } finally {
    ledger.close()
  }
})

for (const type of ['pause', 'stop']) {
  test(`session ${type} freezes live work until host confirms the old attempt`, () => {
    const ledger = openLedger(':memory:')
    try {
      let project = startSession(ledger, 'old')
      const projectId = project.id
      project = ledger.addRequirement({ projectId, expectedRevision: project.revision, id: 'req', title: 'Drain' }).project
      project = ledger.addTask({ projectId, expectedRevision: project.revision, id: 'task', requirementId: 'req', title: 'Work', kind: 'implementation' }).project
      const started = ledger.startTask({ projectId, taskId: 'task', memberId: 'worker', expectedRevision: project.revision })
      const request = ledger.requestControl({ projectId, type, expectedRevision: started.project.revision })
      const settle = () => ledger.recordControlSettled({ projectId, controlId: request.control.id, expectedRevision: ledger.getProject(projectId).revision, status: 'settled' })
      assert.throws(settle, { code: 'RECOVERY_UNSETTLED' })
      assert.equal(ledger.releaseWorkspaceLease(projectId).released, false)
      const attemptId = started.attempt.id
      assert.equal(ledger.getAttempt(projectId, attemptId).state, 'recovery_pending')
      ledger.confirmAttemptQuiescence({ projectId, expectedRevision: request.project.revision, attemptId })
      project = settle().project
      assert.equal(ledger.getTask(projectId, 'task').state, 'pending')
      if (type === 'stop') startSession(ledger, 'new')
      else assert.equal(ledger.resumeProject(projectId, project.revision).state, 'running')
    } finally {
      ledger.close()
    }
  })
}

test('stopping owner cannot release its session lease before settlement', () => {
  const ledger = openLedger(':memory:')
  try {
    const stopped = settleStop(ledger, startSession(ledger, 'owner-a'))
    ledger.releaseWorkspaceLease(stopped.id)
    const other = startSession(ledger, 'owner-b')
    ledger.stopProject(other.id, other.revision, 'done')
    assert.equal(ledger.releaseWorkspaceLease(other.id).released, false)
    assert.throws(() => ledger.resumeProject(stopped.id, stopped.revision), { code: 'SESSION_DIRECTORY_BUSY' })
  } finally {
    ledger.close()
  }
})

test('resume requires both session and project ownership of an existing workspace lease', () => {
  const ledger = openLedger(':memory:')
  try {
    const stopped = settleStop(ledger, startSession(ledger, 'owner-a'))
    ledger.releaseWorkspaceLease(stopped.id)
    ledger.acquireWorkspaceLease({ workspace: stopped.workspace, sessionId: stopped.sessionId, projectId: 'other' })
    assert.throws(() => ledger.resumeProject(stopped.id, stopped.revision), { code: 'SESSION_DIRECTORY_BUSY' })
  } finally {
    ledger.close()
  }
})

for (const entry of ['start', 'resume', 'acquire']) {
  test(`${entry} waits for quiescence of a stopped legacy project without a workspace lease`, () => {
    const ledger = openLedger(':memory:')
    try {
      const stopped = settleStop(ledger, startSession(ledger, 'owner-a'))
      ledger.releaseWorkspaceLease(stopped.id)
      const workspace = stopped.workspace
      const projectId = 'legacy'
      let project = ledger.createProject({ id: projectId, name: 'Legacy', goal: 'test drain', workspace })
      project = ledger.startProject(projectId, project.revision)
      project = ledger.addRequirement({ projectId, expectedRevision: project.revision, id: 'req', title: 'Drain' }).project
      project = ledger.addTask({ projectId, expectedRevision: project.revision, id: 'task', requirementId: 'req', title: 'Work', kind: 'implementation' }).project
      const work = { projectId, taskId: 'task', memberId: 'worker' }
      const started = ledger.startTask({ ...work, expectedRevision: project.revision })
      const attemptId = started.attempt.id
      project = ledger.finishTask({ ...work, attemptId, expectedRevision: started.project.revision, status: 'completed' }).project
      project = settleStop(ledger, project)
      const claim = {
        start: () => startSession(ledger, 'owner-b'),
        resume: () => ledger.resumeProject(stopped.id, stopped.revision),
        acquire: () => ledger.acquireWorkspaceLease({ workspace, sessionId: 'owner-b', projectId: 'other' }),
      }[entry]
      assert.throws(claim, { code: 'SESSION_DIRECTORY_BUSY' })
      ledger.confirmAttemptQuiescence({ projectId, attemptId, expectedRevision: project.revision })
      assert.doesNotThrow(claim)
    } finally {
      ledger.close()
    }
  })
}

test('reopening an active project restores state but requires an explicit user resume', () => {
  const fixture = temporaryDirectory()
  const databasePath = join(fixture.root, 'ledger.sqlite')
  let ledger
  try {
    ledger = openLedger(databasePath)
    const created = ledger.createProject({ id: 'project-b', name: '插件试点', workspace: process.cwd(), goal: '验证恢复' })
    const started = ledger.startProject('project-b', created.revision)
    assert.equal(started.state, 'running')
    ledger.close()
    ledger = undefined

    ledger = openLedger(databasePath)
    const restored = ledger.getProject('project-b')
    assert.equal(restored.state, 'resume_required')
    assert.ok(restored.revision > started.revision)
    assert.throws(() => ledger.assertDispatchAllowed('project-b'), error => error.code === 'RESUME_REQUIRED')

    const resumed = ledger.resumeProject('project-b', restored.revision)
    assert.equal(resumed.state, 'running')
    assert.doesNotThrow(() => ledger.assertDispatchAllowed('project-b'))
  } finally {
    ledger?.close()
    fixture.cleanup()
  }
})

// ---------------------------------------------------------------------------
// Additional real-behavior coverage for the v1 core contract.
// ---------------------------------------------------------------------------

function createRunningProject(ledger, id = 'project-core') {
  let project = ledger.createProject({ id, name: '村情项目', workspace: process.cwd(), goal: '离线村户管理' })
  project = ledger.startProject(project.id, project.revision)
  return project
}

function addRequirement(ledger, project, id, title = '村户档案') {
  const result = ledger.addRequirement({ projectId: project.id, expectedRevision: project.revision, id, title })
  return { project: result.project, requirement: result.requirement }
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
  return { project: result.project, task: result.task }
}

function registerMember(ledger, project, id, role, activity = 'idle') {
  const result = ledger.upsertMember({
    projectId: project.id,
    expectedRevision: project.revision,
    id,
    role,
    sessionId: `session-${id}`,
    activity,
  })
  return { project: result.project, member: result.member }
}

test('dispatch gates cover dependencies, single-requirement parallelism, member occupancy and canonical files', () => {
  const ledger = openLedger(':memory:')
  try {
    let project = createRunningProject(ledger, 'ownership')
    let result = addRequirement(ledger, project, 'req-1')
    project = result.project
    result = addRequirement(ledger, project, 'req-2')
    project = result.project
    for (const [id, requirementId, extra] of [
      ['impl-a', 'req-1', { inScope: ['src/core/ledger.js'] }],
      ['dep-b', 'req-1', { dependencies: ['impl-a'] }],
      ['other-c', 'req-2', {}],
      ['parallel-d', 'req-1', { inScope: ['src/core/contracts.js'] }],
      ['file-e', 'req-1', { inScope: ['src/core/ledger.js'] }],
      ['member-f', 'req-1', { inScope: ['src/core/acceptance.js'] }],
      ['alias-g', 'req-1', { inScope: ['SRC/CORE/LEDGER.JS'] }],
    ]) {
      project = addTask(ledger, project, requirementId, id, extra).project
    }

    assert.throws(
      () => ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'dep-b', memberId: 'ui' }),
      error => error.code === 'DEPENDENCY_BLOCKED',
    )
    result = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'impl-a', memberId: 'data' })
    project = result.project
    const firstAttempt = result.attempt
    result = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'parallel-d', memberId: 'ui' })
    project = result.project
    assert.equal(result.task.state, 'running', 'two independent tasks of one requirement run in parallel')

    assert.throws(
      () => ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'other-c', memberId: 'worker' }),
      error => error.code === 'REQUIREMENT_BUSY',
    )
    assert.throws(
      () => ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'file-e', memberId: 'worker' }),
      error => error.code === 'FILE_BUSY',
    )
    assert.throws(
      () => ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'member-f', memberId: 'data' }),
      error => error.code === 'MEMBER_BUSY',
    )
    assert.throws(
      () => ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'dep-b', memberId: 'data' }),
      error => error.code === 'DEPENDENCY_BLOCKED',
      'a blocking dependency is reported before member occupancy',
    )
    if (process.platform === 'win32') {
      assert.throws(
        () => ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'alias-g', memberId: 'ui2' }),
        error => error.code === 'FILE_BUSY',
        'Windows path case aliases resolve to the same single writer',
      )
    }
    assert.equal(ledger.getTask(project.id, 'impl-a').state, 'running')
    assert.equal(ledger.listAttempts(project.id).filter(attempt => attempt.state === 'active').length, 2)
    // A rejected start must not leave a hidden attempt or lock behind.
    assert.equal(ledger.listAttempts(project.id).filter(attempt => attempt.taskId === 'other-c').length, 0)
    assert.equal(ledger.getTask(project.id, 'other-c').state, 'pending')
    assert.ok(firstAttempt.generation >= 1)
  } finally {
    ledger.close()
  }
})

test('a late result from an older generation cannot overwrite the current attempt', () => {
  const ledger = openLedger(':memory:')
  try {
    let project = createRunningProject(ledger, 'generations')
    let result = addRequirement(ledger, project, 'req-1')
    project = result.project
    project = addTask(ledger, project, 'req-1', 'task-1').project

    result = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-1', memberId: 'engineer' })
    project = result.project
    const first = result.attempt
    assert.equal(first.generation, 1)
    project = ledger.finishTask({
      projectId: project.id, expectedRevision: project.revision, taskId: 'task-1',
      attemptId: first.id, memberId: 'engineer', status: 'failed',
      failure: { code: 'FIRST_FAILURE', summary: '第一次失败' },
    }).project
    project = ledger.recordAttemptQuiescence({
      projectId: project.id, expectedRevision: project.revision, attemptId: first.id,
    }).project
    project = ledger.requestRetry({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-1' }).project

    result = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-1', memberId: 'engineer' })
    project = result.project
    assert.equal(result.attempt.generation, 2)
    assert.throws(
      () => ledger.finishTask({
        projectId: project.id, expectedRevision: project.revision, taskId: 'task-1',
        attemptId: first.id, memberId: 'engineer', status: 'completed',
      }),
      error => error.code === 'STALE_ATTEMPT',
    )
    assert.equal(ledger.getTask(project.id, 'task-1').currentAttemptId, result.attempt.id)
  } finally {
    ledger.close()
  }
})

test('the service lock keeps a single writer, recovers only proven-dead owners and refuses unknown owners', () => {
  const fixture = temporaryDirectory()
  const databasePath = join(fixture.root, 'locked.sqlite')
  let first
  try {
    first = openLedger(databasePath)
    const lockedProject = first.createProject({ id: 'project-lock', name: '锁项目', workspace: process.cwd(), goal: '验证单写者' })
    first.startProject(lockedProject.id, lockedProject.revision)
    assert.throws(() => openLedger(databasePath), error => error.code === 'LEDGER_BUSY')
    assert.equal(first.getProject('project-lock').name, '锁项目', 'the active owner is untouched by a rejected open')
    first.close()
    first = undefined

    const reopened = openLedger(databasePath)
    assert.equal(reopened.getProject('project-lock').state, 'resume_required')
    reopened.close()

    const dead = spawnSync(process.execPath, ['-e', '0'])
    assert.ok(Number.isSafeInteger(dead.pid))
    writeFileSync(`${databasePath}.lock`, JSON.stringify({
      pid: dead.pid, instanceId: 'dead-instance', startedAt: 1, path: databasePath,
    }))
    const recovered = openLedger(databasePath)
    assert.equal(recovered.getProject('project-lock').name, '锁项目')
    recovered.close()

    writeFileSync(`${databasePath}.lock`, 'not a valid lock')
    assert.throws(() => openLedger(databasePath), error => error.code === 'OWNER_UNVERIFIED')
    assert.equal(readFileSync(`${databasePath}.lock`, 'utf8'), 'not a valid lock', 'an unverified lock is preserved for a human')
    rmSync(`${databasePath}.lock`)
  } finally {
    first?.close()
    fixture.cleanup()
  }
})

test('cold restart fences active work, keeps paused/stopped states and only resumes on explicit user action', () => {
  const fixture = temporaryDirectory()
  const databasePath = join(fixture.root, 'recovery.sqlite')
  let ledger
  try {
    ledger = openLedger(databasePath)
    let project = createRunningProject(ledger, 'restart')
    project = addRequirement(ledger, project, 'req-1').project
    project = addTask(ledger, project, 'req-1', 'task-1', { inScope: ['src/core/ledger.js'] }).project
    let result = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-1', memberId: 'engineer' })
    project = result.project
    const oldAttempt = result.attempt
    ledger.close()
    ledger = undefined

    ledger = openLedger(databasePath)
    project = ledger.getProject('restart')
    assert.equal(project.state, 'resume_required')
    assert.equal(ledger.getAttempt(project.id, oldAttempt.id).state, 'recovery_pending')
    assert.equal(ledger.getTask(project.id, 'task-1').state, 'recovery_pending')
    assert.throws(() => ledger.resumeProject(project.id, project.revision), error => error.code === 'RECOVERY_UNSETTLED')
    // An ordinary message does not resume anything.
    ledger.enqueueMessage({
      projectId: project.id, senderId: 'user', recipientId: 'engineer', type: 'guidance', body: '请继续',
    })
    assert.throws(() => ledger.assertDispatchAllowed(project.id), error => error.code === 'RESUME_REQUIRED')
    result = ledger.confirmAttemptQuiescence({ projectId: project.id, expectedRevision: project.revision, attemptId: oldAttempt.id })
    project = ledger.resumeProject(project.id, result.project.revision)
    assert.equal(project.state, 'running')
    result = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-1', memberId: 'engineer' })
    assert.equal(result.attempt.generation, 2)

    let paused = ledger.pauseProject(project.id, result.project.revision)
    assert.equal(paused.project.state, 'pausing')
    assert.throws(() => ledger.assertDispatchAllowed(project.id), error => error.code === 'NOT_RUNNING')
    paused = ledger.recordControlSettled({
      projectId: project.id, expectedRevision: paused.project.revision, controlId: paused.control.id, status: 'settled',
    })
    assert.equal(paused.project.state, 'paused')
    ledger.close()
    ledger = undefined

    ledger = openLedger(databasePath)
    assert.equal(ledger.getProject('restart').state, 'paused', 'a settled pause survives restart without auto-resume')
    assert.throws(() => ledger.assertDispatchAllowed('restart'), error => error.code === 'NOT_RUNNING')
    let resumed = ledger.resumeProject('restart', ledger.getProject('restart').revision)
    const stopped = ledger.stopProject(resumed.id, resumed.revision, '用户停止')
    assert.equal(stopped.project.state, 'stopping')
    const settled = ledger.recordControlSettled({
      projectId: resumed.id, expectedRevision: stopped.project.revision, controlId: stopped.control.id, status: 'settled',
    })
    assert.equal(settled.project.state, 'stopped')
    ledger.close()
    ledger = undefined
    ledger = openLedger(databasePath)
    assert.equal(ledger.getProject('restart').state, 'stopped')
    resumed = ledger.resumeProject('restart', ledger.getProject('restart').revision)
    assert.equal(resumed.state, 'running')
  } finally {
    ledger?.close()
    fixture.cleanup()
  }
})

test('schema v1 databases migrate with a backup and preserve their recorded facts', () => {
  const fixture = temporaryDirectory()
  const databasePath = join(fixture.root, 'legacy.sqlite')
  const legacy = new DatabaseSync(databasePath)
  legacy.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, workspace TEXT NOT NULL, goal TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('ready','running','resume_required')),
      revision INTEGER NOT NULL CHECK (revision >= 1), run_id TEXT, active_requirement_id TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE requirements (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, id TEXT NOT NULL, title TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending','active','awaiting_merge','completed','cancelled')),
      PRIMARY KEY (project_id, id)
    );
    CREATE TABLE tasks (
      project_id TEXT NOT NULL, id TEXT NOT NULL, requirement_id TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending','running','recovery_pending','completed','failed')),
      current_attempt_id TEXT, member_id TEXT, PRIMARY KEY (project_id, id),
      FOREIGN KEY (project_id, requirement_id) REFERENCES requirements(project_id, id) ON DELETE CASCADE
    );
    CREATE TABLE task_dependencies (
      project_id TEXT NOT NULL, task_id TEXT NOT NULL, depends_on_id TEXT NOT NULL,
      PRIMARY KEY (project_id, task_id, depends_on_id),
      FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, id) ON DELETE CASCADE,
      FOREIGN KEY (project_id, depends_on_id) REFERENCES tasks(project_id, id) ON DELETE CASCADE
    );
    CREATE TABLE attempts (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, member_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('active','recovery_pending','revoked','completed','failed')),
      started_at INTEGER NOT NULL, ended_at INTEGER,
      FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, id) ON DELETE CASCADE
    );
    INSERT INTO projects VALUES ('legacy', '旧项目', '${process.cwd().replaceAll("'", "''")}', '迁移验证', 'running', 3, 'run-old', 'req-old', 100, 100);
    INSERT INTO requirements VALUES ('legacy', 'req-old', '旧需求', 'active');
    INSERT INTO tasks VALUES ('legacy', 'task-old', 'req-old', '旧任务', 'implementation', 'running', 'attempt-old', 'old-engineer');
    INSERT INTO attempts VALUES ('attempt-old', 'legacy', 'task-old', 'old-engineer', 'run-old', 'active', 100, NULL);
  `)
  legacy.close()
  assert.ok(existsSync(databasePath))

  let ledger
  try {
    ledger = openLedger(databasePath)
    const project = ledger.getProject('legacy')
    assert.equal(project.name, '旧项目')
    assert.equal(project.state, 'resume_required')
    assert.ok(project.revision > 3)
    assert.equal(ledger.getRequirement('legacy', 'req-old').title, '旧需求')
    assert.equal(ledger.getTask('legacy', 'task-old').state, 'recovery_pending')
    assert.equal(ledger.getAttempt('legacy', 'attempt-old').state, 'recovery_pending')
    const backups = readdirSync(fixture.root).filter(name => name.startsWith('legacy.sqlite.schema-v1-'))
    assert.equal(backups.length, 1, 'a pre-migration backup is retained')
  } finally {
    ledger?.close()
  }

  const corruptPath = join(fixture.root, 'corrupt.sqlite')
  const corruptBytes = Buffer.from('this is not a sqlite database, it must be preserved')
  writeFileSync(corruptPath, corruptBytes)
  assert.throws(() => openLedger(corruptPath), error => error.code === 'LEDGER_CORRUPT')
  assert.deepEqual(readFileSync(corruptPath), corruptBytes, 'a corrupt database is never silently replaced')
  assert.equal(existsSync(`${corruptPath}.lock`), false, 'a failed open releases its service lock')
  fixture.cleanup()
})

test('export and backup are consistent snapshots of stored facts without credentials', () => {
  const fixture = temporaryDirectory()
  const ledger = openLedger(':memory:')
  try {
    let project = createRunningProject(ledger, 'exportable')
    project = addRequirement(ledger, project, 'req-1').project
    project = addTask(ledger, project, 'req-1', 'task-1').project
    project = ledger.updateAuthorization(project.id, project.revision, {
      capabilities: ['dispatch', 'workspace_write', 'github_push', 'github_pr'],
      sourceRef: { kind: 'user_command', id: 'user-command-1' },
    })
    const exported = ledger.exportProject(project.id)
    const { sha256: digest, ...rest } = exported
    assert.equal(exported.contractVersion, 1)
    assert.equal(digest, sha256(stableStringify(rest)))
    assert.equal(exported.project.name, '村情项目')
    assert.deepEqual(exported.project.authorization.capabilities, ['dispatch', 'workspace_write', 'github_push', 'github_pr'])
    assert.equal(JSON.stringify(exported).includes('token'), false)
    assert.equal(exported.tasks.length, 1)

    const backupPath = join(fixture.root, 'backup.sqlite')
    const backup = ledger.backup(backupPath)
    assert.ok(backup.bytes > 0)
    const backupLedger = openLedger(backupPath)
    try {
      assert.equal(backupLedger.getProject('exportable').name, '村情项目')
      assert.equal(backupLedger.getTask('exportable', 'task-1').title, '任务 task-1')
    } finally {
      backupLedger.close()
    }
  } finally {
    ledger.close()
    fixture.cleanup()
  }
})

test('plans are versioned, cannot fake dispatch, and handoffs keep sent/received/handled apart', () => {
  const ledger = openLedger(':memory:')
  try {
    let project = createRunningProject(ledger, 'plans')
    project = addRequirement(ledger, project, 'req-1').project
    project = addTask(ledger, project, 'req-1', 'task-1').project
    project = addTask(ledger, project, 'req-1', 'task-2', { inScope: ['src/core/ledger.js'] }).project

    assert.throws(
      () => ledger.updateSettings(project.id, project.revision, { queue: { warnMessages: 10, maxMessages: 5 } }),
      error => error.code === 'INVALID_INPUT',
    )
    project = ledger.updateSettings(project.id, project.revision, {
      queue: { batchBytes: 512, maxMessageBytes: 64, warnMessages: 2, maxMessages: 6, maxBytes: 2048 },
    })
    assert.equal(ledger.getSettings(project.id).queue.maxMessages, 6)

    const basePlan = {
      projectId: project.id, expectedRevision: project.revision, id: 'plan-1', requirementId: 'req-1',
      goal: '完成村户档案最小闭环',
      steps: [{ id: 'step-1', text: '实现本地存储', taskIds: ['task-1'], dependencies: [], state: 'planned' }],
      nextStepId: 'step-1', waiting: ['等待用户确认字段'],
    }
    let planResult = ledger.upsertPlan(basePlan)
    project = planResult.project
    assert.equal(planResult.plan.revision, 1)
    assert.equal(planResult.plan.steps[0].state, 'planned')
    assert.throws(
      () => ledger.upsertPlan({
        ...basePlan,
        expectedRevision: project.revision,
        steps: [{ id: 'step-1', text: '实现本地存储', taskIds: ['task-1'], dependencies: [], state: 'dispatched' }],
      }),
      error => error.code === 'INVALID_STATE',
      'a plan step cannot claim dispatch before a real attempt exists',
    )

    let result = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-1', memberId: 'engineer' })
    project = result.project
    const assignmentAttempt = result.attempt
    planResult = ledger.upsertPlan({
      ...basePlan,
      expectedRevision: project.revision,
      steps: [{ id: 'step-1', text: '实现本地存储', taskIds: ['task-1'], dependencies: [], state: 'dispatched' }],
    })
    project = planResult.project
    assert.equal(planResult.plan.revision, 2)
    assert.equal(planResult.plan.steps[0].state, 'dispatched')
    assert.equal(ledger.getPlan(project.id, 'req-1').id, 'plan-1')

    const handoffPackage = {
      goal: '实现本地存储',
      sourceRefs: [],
      decisions: ['使用 SQLite'],
      snapshotId: null,
      verificationEvidenceIds: [],
      unresolved: [],
      recoverySteps: ['读取需求后开工'],
    }
    let handoffResult = ledger.createHandoff({
      projectId: project.id, expectedRevision: project.revision, kind: 'captain_assignment',
      fromAttemptId: assignmentAttempt.id, toTaskId: 'task-1', toAttemptId: assignmentAttempt.id, package: handoffPackage,
    })
    project = handoffResult.project
    assert.equal(handoffResult.handoff.state, 'sent')
    assert.equal(handoffResult.handoff.receivedAt, null)
    handoffResult = ledger.receiveHandoff({
      projectId: project.id, expectedRevision: project.revision,
      handoffId: handoffResult.handoff.id, attemptId: assignmentAttempt.id,
    })
    project = handoffResult.project
    assert.equal(handoffResult.handoff.state, 'received')
    assert.notEqual(handoffResult.handoff.receivedAt, null)
    assert.equal(handoffResult.handoff.handledAt, null)
    handoffResult = ledger.handleHandoff({
      projectId: project.id, expectedRevision: project.revision,
      handoffId: handoffResult.handoff.id, attemptId: assignmentAttempt.id, evidenceIds: [],
    })
    assert.equal(handoffResult.handoff.state, 'handled')
    assert.notEqual(handoffResult.handoff.handledAt, null)
    assert.throws(
      () => ledger.createHandoff({
        projectId: project.id, expectedRevision: handoffResult.project.revision, kind: 'captain_assignment',
        toTaskId: 'task-1', package: { sourceRefs: [] },
      }),
      error => error.code === 'INVALID_INPUT',
    )
  } finally {
    ledger.close()
  }
})

test('reassignment revokes old write rights but keeps resource locks until host-confirmed quiescence', () => {
  const ledger = openLedger(':memory:')
  try {
    let project = createRunningProject(ledger, 'reassign')
    project = addRequirement(ledger, project, 'req-1').project
    project = addTask(ledger, project, 'req-1', 'task-1', { inScope: ['src/core/ledger.js'] }).project
    project = addTask(ledger, project, 'req-1', 'task-2', { inScope: ['src/core/ledger.js'] }).project
    const registered = registerMember(ledger, project, 'backup-engineer', 'engineer')
    project = registered.project

    let result = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-1', memberId: 'engineer' })
    project = result.project
    const oldAttempt = result.attempt

    result = ledger.reassignTask({
      projectId: project.id, expectedRevision: project.revision, taskId: 'task-1',
      toMemberId: 'backup-engineer', reason: '原成员停滞',
    })
    project = result.project
    const reassignment = result.handoffId
    assert.equal(result.attempt.state, 'stopping')
    assert.equal(result.task.state, 'recovery_pending')

    assert.throws(
      () => ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-2', memberId: 'other' }),
      error => error.code === 'FILE_BUSY',
      'the old attempt still owns the file until quiescence is confirmed',
    )
    assert.throws(
      () => ledger.finishTask({
        projectId: project.id, expectedRevision: project.revision, taskId: 'task-1',
        attemptId: oldAttempt.id, memberId: 'engineer', status: 'completed',
      }),
      error => error.code === 'STALE_ATTEMPT',
    )
    assert.throws(
      () => ledger.receiveHandoff({
        projectId: project.id, expectedRevision: project.revision,
        handoffId: reassignment, attemptId: oldAttempt.id,
      }),
      error => error.code === 'STALE_ATTEMPT',
      'a stopping attempt cannot pretend to be the new receiver',
    )

    result = ledger.recordAttemptQuiescence({
      projectId: project.id, expectedRevision: project.revision, attemptId: oldAttempt.id,
    })
    project = result.project
    assert.equal(result.attempt.state, 'revoked')
    assert.equal(ledger.getTask(project.id, 'task-1').state, 'pending')
    result = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-1', memberId: 'backup-engineer' })
    project = result.project
    assert.equal(result.attempt.generation, 2)
    const received = ledger.receiveHandoff({
      projectId: project.id, expectedRevision: project.revision,
      handoffId: reassignment, attemptId: result.attempt.id,
    })
    assert.equal(received.handoff.state, 'received')
    assert.equal(received.handoff.toAttemptId, result.attempt.id)
  } finally {
    ledger.close()
  }
})

test('safe retry is bounded and unknown side effects are never retried', () => {
  const ledger = openLedger(':memory:')
  try {
    let project = createRunningProject(ledger, 'retry')
    project = addRequirement(ledger, project, 'req-1').project
    for (const id of ['task-1', 'task-2']) project = addTask(ledger, project, 'req-1', id).project
    project = ledger.updateSettings(project.id, project.revision, { budget: { maxSafeRetriesPerTask: 1 } })

    let result = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-1', memberId: 'engineer' })
    project = result.project
    project = ledger.finishTask({
      projectId: project.id, expectedRevision: project.revision, taskId: 'task-1', attemptId: result.attempt.id,
      memberId: 'engineer', status: 'failed', failure: { code: 'TEST_FAILED', summary: '自测失败' },
    }).project
    project = ledger.recordAttemptQuiescence({
      projectId: project.id, expectedRevision: project.revision, attemptId: result.attempt.id,
    }).project
    result = ledger.requestRetry({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-1' })
    project = result.project
    assert.equal(result.task.state, 'pending')
    assert.equal(result.retriesUsed, 1)
    result = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-1', memberId: 'engineer' })
    project = result.project
    project = ledger.finishTask({
      projectId: project.id, expectedRevision: project.revision, taskId: 'task-1', attemptId: result.attempt.id,
      memberId: 'engineer', status: 'failed', failure: { code: 'TEST_FAILED', summary: '再次失败' },
    }).project
    project = ledger.recordAttemptQuiescence({
      projectId: project.id, expectedRevision: project.revision, attemptId: result.attempt.id,
    }).project
    assert.throws(
      () => ledger.requestRetry({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-1' }),
      error => error.code === 'BUDGET_EXHAUSTED',
    )

    result = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-2', memberId: 'engineer' })
    project = result.project
    project = ledger.finishTask({
      projectId: project.id, expectedRevision: project.revision, taskId: 'task-2', attemptId: result.attempt.id,
      memberId: 'engineer', status: 'failed',
      failure: { code: 'EXTERNAL_UNKNOWN', summary: '外部写入结果不明', uncertain: true },
    }).project
    project = ledger.recordAttemptQuiescence({
      projectId: project.id, expectedRevision: project.revision, attemptId: result.attempt.id,
    }).project
    assert.throws(
      () => ledger.requestRetry({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-2' }),
      error => error.code === 'RETRY_UNSAFE',
    )
  } finally {
    ledger.close()
  }
})

test('PR feedback decisions and user merge notices are persisted with version checks', () => {
  const ledger = openLedger(':memory:')
  try {
    let project = createRunningProject(ledger, 'pr-ledger')
    project = addRequirement(ledger, project, 'req-pr').project
    const pr = {
      id: 'pr-12-alice-project',
      owner: 'alice',
      repo: 'project',
      number: 12,
      url: 'https://github.com/alice/project/pull/12',
      headCommit: 'a'.repeat(40),
      baseCommit: 'b'.repeat(40),
      state: 'awaiting_merge',
      feedback: [{ id: 101, type: 'review', author: 'reviewer', body: '请修复' }],
      feedbackTruncated: false,
      mergeNotice: null,
    }
    let result = ledger.setRequirementPr({ projectId: project.id, expectedRevision: project.revision, requirementId: 'req-pr', pr })
    project = result.project
    assert.equal(result.requirement.state, 'awaiting_merge')
    assert.equal(result.requirement.pr.feedback.length, 1)

    result = ledger.recordPrFeedbackDecision({
      projectId: project.id, expectedRevision: project.revision, requirementId: 'req-pr',
      prId: pr.id, feedbackIds: [101], decision: 'repair',
    })
    project = result.project
    assert.equal(result.requirement.pr.feedbackDecision.decision, 'repair')
    assert.deepEqual(result.requirement.pr.feedbackDecision.feedbackIds, [101])
    assert.throws(
      () => ledger.recordPrFeedbackDecision({
        projectId: project.id, expectedRevision: project.revision, requirementId: 'req-pr',
        prId: pr.id, feedbackIds: [999], decision: 'defer',
      }),
      error => error.code === 'FEEDBACK_NOT_FOUND',
    )

    // Refreshing feedback must not silently drop the user decision.
    result = ledger.setRequirementPr({
      projectId: project.id, expectedRevision: project.revision, requirementId: 'req-pr',
      pr: { ...result.requirement.pr, feedback: [...pr.feedback], feedbackTruncated: true },
    })
    project = result.project
    assert.equal(result.requirement.pr.feedbackDecision.decision, 'repair')

    assert.throws(
      () => ledger.recordUserMergeNotice({
        projectId: project.id, expectedRevision: project.revision, requirementId: 'req-pr',
        prId: pr.id, headCommit: 'c'.repeat(40),
      }),
      error => error.code === 'VERSION_MISMATCH',
    )
    result = ledger.recordUserMergeNotice({
      projectId: project.id, expectedRevision: project.revision, requirementId: 'req-pr',
      prId: pr.id, headCommit: pr.headCommit,
    })
    project = result.project
    assert.equal(result.requirement.state, 'completed')
    assert.equal(result.requirement.pr.state, 'merged')
    assert.equal(result.requirement.pr.mergeNotice.headCommit, pr.headCommit)
    assert.equal(project.activeRequirementId, undefined)
    assert.throws(
      () => ledger.recordPrFeedbackDecision({
        projectId: project.id, expectedRevision: project.revision, requirementId: 'req-pr',
        prId: pr.id, feedbackIds: [101], decision: 'defer',
      }),
      error => error.code === 'INVALID_STATE',
    )
  } finally {
    ledger.close()
  }
})

test('attempt count and wall-time budgets stop dispatch without pretending work started', () => {
  let clock = 1_000
  const ledger = openLedger(':memory:', { now: () => clock })
  try {
    let project = createRunningProject(ledger, 'budget')
    project = addRequirement(ledger, project, 'req-1').project
    for (const id of ['task-1', 'task-2']) project = addTask(ledger, project, 'req-1', id).project
    project = ledger.updateSettings(project.id, project.revision, {
      budget: { maxAttemptsPerRequirement: 1, maxWallTimeMs: 60_000 },
    })
    let result = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-1', memberId: 'engineer' })
    project = result.project
    project = ledger.finishTask({
      projectId: project.id, expectedRevision: project.revision, taskId: 'task-1', attemptId: result.attempt.id,
      memberId: 'engineer', status: 'failed', failure: { code: 'BUILD_FAILED', summary: '构建失败' },
    }).project
    project = ledger.recordAttemptQuiescence({
      projectId: project.id, expectedRevision: project.revision, attemptId: result.attempt.id,
    }).project
    assert.throws(
      () => ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'task-2', memberId: 'engineer' }),
      error => error.code === 'BUDGET_EXHAUSTED',
    )

    const secondProject = createRunningProject(ledger, 'walltime')
    let wallProject = addRequirement(ledger, secondProject, 'req-wall').project
    wallProject = addTask(ledger, wallProject, 'req-wall', 'wall-task').project
    wallProject = ledger.updateSettings(wallProject.id, wallProject.revision, {
      budget: { maxWallTimeMs: 60_000 },
    })
    clock += 60_001
    assert.throws(
      () => ledger.startTask({ projectId: wallProject.id, expectedRevision: wallProject.revision, taskId: 'wall-task', memberId: 'engineer' }),
      error => error.code === 'BUDGET_EXHAUSTED',
    )
    assert.equal(ledger.getTask(wallProject.id, 'wall-task').state, 'pending')
    assert.equal(ledger.listAttempts(wallProject.id).length, 0)
  } finally {
    ledger.close()
  }
})
