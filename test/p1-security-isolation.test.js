import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { openLedger } from '../src/core/ledger.js'
import { createAntigravityRuntime } from '../hosts/antigravity/server/mcp-server.js'
import { evaluatePreToolUse, extractLaunchMarker } from '../hosts/antigravity/server/policy.js'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const agyRoot = join(repoRoot, 'hosts', 'antigravity')
const hookScript = join(agyRoot, 'scripts', 'hook.mjs')

function makeEnv(prefix = 'specodev-p1-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'plugin-data')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  mkdirSync(join(workspace, 'src2'), { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(workspace, 'src', 'app.js'), 'export const a = 1\n', 'utf8')
  writeFileSync(join(workspace, 'src2', 'b.js'), 'export const b = 2\n', 'utf8')
  return {
    root,
    workspace,
    dataDir,
    cleanup() {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }) } catch { /* ignore */ }
    },
  }
}

function meta(conversationId) {
  return { 'antigravity.google/conversation_id': conversationId }
}

async function setupRunningTeam({
  workspace,
  dataDir,
  capabilities = ['dispatch', 'workspace_write', 'verification'],
  execCommand = null,
}) {
  const rt = createAntigravityRuntime({ pluginRoot: agyRoot, dataDir, execCommand })
  const rootConv = 'conv-p1-root'
  const capConv = 'conv-p1-cap'
  rt.runtimeStore.recordWorkspace({ sessionId: rootConv, workspace, source: 'host_workspace_paths' })

  const prep = await rt.callTool({
    name: 'specodev_session',
    arguments: {
      action: 'prepare',
      expectedRevision: 0,
      requestId: 'p1-prep-0001',
      draft: {
        name: 'P1Proj',
        goal: 'Verify P1 security & isolation',
        requirement: {
          title: 'P1 Req',
          acceptanceCriteria: [{ id: 'ac-1', text: 'must work', commandIds: ['unit'] }],
        },
        capabilities,
        models: {
          default: { provider: 'antigravity', model: 'flash' },
          roles: {
            captain: { provider: 'antigravity', model: 'inherit' },
            engineer: { provider: 'antigravity', model: 'flash' },
            reviewer: { provider: 'antigravity', model: 'flash' },
            critic: { provider: 'antigravity', model: 'inherit' },
          },
        },
        team: { mode: 'adaptive', maxEngineers: 2, maxReviewers: 1, maxCritics: 1, autoScale: true, continuousMembers: true },
      },
    },
    _meta: meta(rootConv),
  })
  assert.equal(prep.structuredContent.ok, true, JSON.stringify(prep.structuredContent))
  const draft = prep.structuredContent.draft

  const started = await rt.callTool({
    name: 'specodev_ui_start_team',
    arguments: {
      requestId: 'p1-start-0001',
      expectedDraftRevision: draft.revision,
      draftDigest: draft.digest,
      capabilities,
    },
    _meta: meta(rootConv),
  })
  assert.equal(started.structuredContent.ok, true, JSON.stringify(started.structuredContent))
  const projectId = started.structuredContent.launch.projectId

  // Bind captain
  const capBind = evaluatePreToolUse({
    rawEvent: {
      hookEventName: 'PreToolUse',
      conversationId: capConv,
      lastUserInput: started.structuredContent.launch.captainMarker,
      toolCall: { name: 'mcp_specodev_specodev_specodev_snapshot', args: { projectId } },
    },
    runtimeStore: rt.runtimeStore,
    ledger: rt.ledger,
    onCaptainBound({ projectId: pid, memberId, sessionId, operationId }) {
      rt.control.confirmCaptainLaunch({ projectId: pid, memberId, sessionId, operationId })
    },
  })
  assert.equal(capBind.decision, 'allow')

  const getRev = () => rt.ledger.getProject(projectId).revision

  const bindMember = (convId, brief, memberId) => {
    return evaluatePreToolUse({
      rawEvent: {
        hookEventName: 'PreToolUse',
        conversationId: convId,
        lastUserInput: brief,
        toolCall: { name: 'mcp_specodev_specodev_specodev_snapshot', args: { projectId } },
      },
      runtimeStore: rt.runtimeStore,
      ledger: rt.ledger,
      onMemberBound({ projectId: pid, attemptId, sessionId, nonce }) {
        const p = rt.ledger.getProject(pid)
        const a = attemptId ? rt.ledger.getAttempt(pid, attemptId) : null
        if (a && a.state === 'reserved') {
          rt.ledger.recordDispatchAccepted({ projectId: pid, expectedRevision: p.revision, attemptId, hostMessageId: nonce, sessionId })
        }
        rt.ledger.markMemberSession({ projectId: pid, memberId, sessionId })
      },
    })
  }

  return { rt, rootConv, capConv, projectId, getRev, bindMember }
}

test('I10: directory lock and descendant file lock conflict in both orders, while sibling src/src2 allow concurrency and Windows case aliases collide', () => {
  const { workspace, cleanup } = makeEnv('specodev-p1-i10-')
  const ledger = openLedger(':memory:')
  try {
    let p = ledger.createProject({ id: 'p-i10', name: 'Locks', workspace, goal: 'test locks' })
    p = ledger.startProject(p.id, p.revision)
    p = ledger.addRequirement({ projectId: p.id, expectedRevision: p.revision, id: 'r1', title: 'R1' }).project
    p = ledger.upsertMember({ projectId: p.id, expectedRevision: p.revision, id: 'eng-1', role: 'engineer' }).project
    p = ledger.upsertMember({ projectId: p.id, expectedRevision: p.revision, id: 'eng-2', role: 'engineer' }).project

    p = ledger.addTask({ projectId: p.id, expectedRevision: p.revision, id: 't-dir', requirementId: 'r1', title: 'Dir', kind: 'implementation', inScope: ['src'] }).project
    p = ledger.addTask({ projectId: p.id, expectedRevision: p.revision, id: 't-child', requirementId: 'r1', title: 'Child', kind: 'implementation', inScope: ['src/app.js'] }).project
    p = ledger.addTask({ projectId: p.id, expectedRevision: p.revision, id: 't-sib', requirementId: 'r1', title: 'Sibling', kind: 'implementation', inScope: ['src2/b.js'] }).project

    // Order 1: dir first -> child blocked, sibling allowed!
    const rDir = ledger.reserveDispatch({ projectId: p.id, expectedRevision: p.revision, taskId: 't-dir', memberId: 'eng-1' })
    p = rDir.project
    assert.throws(
      () => ledger.reserveDispatch({ projectId: p.id, expectedRevision: p.revision, taskId: 't-child', memberId: 'eng-2' }),
      (err) => err?.code === 'FILE_BUSY',
    )
    const rSib = ledger.reserveDispatch({ projectId: p.id, expectedRevision: p.revision, taskId: 't-sib', memberId: 'eng-2' })
    p = rSib.project

    // Release both locks via finish + quiescence
    p = ledger.recordDispatchAccepted({ projectId: p.id, expectedRevision: p.revision, attemptId: rDir.attempt.id, hostMessageId: 'm1', sessionId: 's1' }).project
    p = ledger.finishTask({ projectId: p.id, expectedRevision: p.revision, taskId: 't-dir', attemptId: rDir.attempt.id, memberId: 'eng-1', status: 'completed' }).project
    p = ledger.recordAttemptQuiescence({ projectId: p.id, expectedRevision: p.revision, attemptId: rDir.attempt.id }).project
    p = ledger.recordDispatchAccepted({ projectId: p.id, expectedRevision: p.revision, attemptId: rSib.attempt.id, hostMessageId: 'm2', sessionId: 's2' }).project
    p = ledger.finishTask({ projectId: p.id, expectedRevision: p.revision, taskId: 't-sib', attemptId: rSib.attempt.id, memberId: 'eng-2', status: 'completed' }).project
    p = ledger.recordAttemptQuiescence({ projectId: p.id, expectedRevision: p.revision, attemptId: rSib.attempt.id }).project

    // Order 2: child first -> dir blocked!
    p = ledger.addTask({ projectId: p.id, expectedRevision: p.revision, id: 't-dir-2', requirementId: 'r1', title: 'Dir2', kind: 'implementation', inScope: ['src'] }).project
    const rChild = ledger.reserveDispatch({ projectId: p.id, expectedRevision: p.revision, taskId: 't-child', memberId: 'eng-1' })
    p = rChild.project
    assert.throws(
      () => ledger.reserveDispatch({ projectId: p.id, expectedRevision: p.revision, taskId: 't-dir-2', memberId: 'eng-2' }),
      (err) => err?.code === 'FILE_BUSY',
    )

    // Case alias on Windows: SRC/APP.JS collides with src/app.js
    if (process.platform === 'win32') {
      p = ledger.addTask({ projectId: p.id, expectedRevision: p.revision, id: 't-case', requirementId: 'r1', title: 'Case', kind: 'implementation', inScope: ['SRC/APP.JS'] }).project
      assert.throws(
        () => ledger.reserveDispatch({ projectId: p.id, expectedRevision: p.revision, taskId: 't-case', memberId: 'eng-2' }),
        (err) => err?.code === 'FILE_BUSY',
      )
    }
  } finally {
    ledger.close()
    cleanup()
  }
})

test('C10: verification.run enforces verification capability at both control layer and host adapter with zero subprocess calls when unauthorized', async () => {
  const { workspace, dataDir, cleanup } = makeEnv('specodev-p1-c10-')
  let execCount = 0
  const { rt, capConv, projectId, getRev, bindMember } = await setupRunningTeam({
    workspace,
    dataDir,
    capabilities: ['dispatch', 'workspace_write'], // NO verification capability!
    execCommand: async () => {
      execCount += 1
      return { exitCode: 0, stdout: 'ok', stderr: '' }
    },
  })
  try {
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'c10-scale-1', payload: { role: 'engineer', count: 1, reason: 'impl' } }, _meta: meta(capConv) })
    const engId = rt.ledger.listMembers(projectId).find((m) => m.role === 'engineer').id
    await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'c10-add-1',
        payload: { id: 't-1', requirementId: 'req-session', title: 'Impl', kind: 'implementation', inScope: ['src/app.js'], verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'] }] },
      },
      _meta: meta(capConv),
    })
    const disp = await rt.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'c10-disp-1', payload: { taskId: 't-1', memberId: engId } },
      _meta: meta(capConv),
    })
    const attId = disp.structuredContent.result.attemptId
    const engConv = 'conv-p1-eng-c10'
    assert.equal(bindMember(engConv, disp.structuredContent.result.launch.launchBrief, engId).decision, 'allow')

    // 1. Control layer via MCP tool MUST reject with CAPABILITY_NOT_ALLOWED and 0 exec calls
    const res = await rt.callTool({
      name: 'specodev_verify',
      arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'c10-ver-1', payload: { taskId: 't-1', attemptId: attId, snapshotId: 'snap-x', commandId: 'unit' } },
      _meta: meta(engConv),
    })
    assert.equal(res.isError, true)
    assert.equal(res.structuredContent.error.code, 'CAPABILITY_NOT_ALLOWED')
    assert.equal(execCount, 0)

    // 2. Direct host.runVerification call MUST also reject with CAPABILITY_NOT_ALLOWED and 0 exec calls
    await assert.rejects(
      () => rt.host.runVerification({ kind: 'member', projectId, memberId: engId, role: 'engineer', sessionId: engConv, attemptId: attId }, { projectId, taskId: 't-1', attemptId: attId, snapshotId: 'snap-x', commandId: 'unit' }),
      (err) => err?.code === 'CAPABILITY_NOT_ALLOWED',
    )
    assert.equal(execCount, 0)
  } finally {
    rt.close()
    cleanup()
  }
})

test('C07 + C09: stopping old attempt after reassign or retire CANNOT write, and neither reassign nor retire auto-settles without audited confirmation', async () => {
  const { workspace, dataDir, cleanup } = makeEnv('specodev-p1-c07-c09-')
  const { rt, rootConv, capConv, projectId, getRev, bindMember } = await setupRunningTeam({
    workspace,
    dataDir,
    execCommand: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
  })
  try {
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'c07-scale-1', payload: { role: 'engineer', count: 2, reason: 'two engs' } }, _meta: meta(capConv) })
    const engs = rt.ledger.listMembers(projectId).filter((m) => m.role === 'engineer')
    const [eng1, eng2] = engs
    await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'c07-add-1',
        payload: { id: 't-1', requirementId: 'req-session', title: 'Impl', kind: 'implementation', inScope: ['src/app.js'], verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'] }] },
      },
      _meta: meta(capConv),
    })
    const disp1 = await rt.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'c07-disp-1', payload: { taskId: 't-1', memberId: eng1.id } },
      _meta: meta(capConv),
    })
    const att1 = disp1.structuredContent.result.attemptId
    const eng1Conv = 'conv-p1-eng1'
    assert.equal(bindMember(eng1Conv, disp1.structuredContent.result.launch.launchBrief, eng1.id).decision, 'allow')
    await rt.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.restate', expectedRevision: getRev(), requestId: 'c07-rest-1', payload: { taskId: 't-1', attemptId: att1, implements: 'x', acceptance: 'y', excluded: 'z' } },
      _meta: meta(eng1Conv),
    })

    // Native edit_file is unconditionally disabled for managed engineers
    const denyNative = evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: eng1Conv, toolCall: { name: 'edit_file', args: { Path: join(workspace, 'src', 'app.js') } } },
      runtimeStore: rt.runtimeStore,
      ledger: rt.ledger,
    })
    assert.equal(denyNative.decision, 'deny')

    // Sanity control: while active & restated, eng1 CAN call controlled specodev_write on src/app.js
    const allowActive = evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: eng1Conv, toolCall: { name: 'mcp_specodev_specodev_specodev_write', args: { projectId, taskId: 't-1', attemptId: att1, path: 'src/app.js' } } },
      runtimeStore: rt.runtimeStore,
      ledger: rt.ledger,
    })
    assert.equal(allowActive.decision, 'allow')

    // Reassign task to eng2 (with NO verification in flight -> native work may still be running!)
    const reass = await rt.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.reassign', expectedRevision: getRev(), requestId: 'c07-reass-1', payload: { taskId: 't-1', toMemberId: eng2.id, reason: 'switch' } },
      _meta: meta(capConv),
    })
    assert.equal(reass.structuredContent.ok, true, JSON.stringify(reass.structuredContent))

    // C09: Reassign MUST NOT auto-settle without host exit proof or D04 confirmation!
    assert.equal(rt.ledger.getAttempt(projectId, att1).state, 'stopping')
    assert.equal(rt.ledger.getAttempt(projectId, att1).quiescentAt ?? null, null)
    assert.equal(rt.ledger.getTask(projectId, 't-1').state, 'recovery_pending')

    // C07: Even if binding were still active, stopping old attempt MUST be denied controlled specodev_write too!
    const denyStopping = evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: eng1Conv, toolCall: { name: 'mcp_specodev_specodev_specodev_write', args: { projectId, taskId: 't-1', attemptId: att1, path: 'src/app.js' } } },
      runtimeStore: {
        getConversation: () => ({ conversationId: eng1Conv, kind: 'member', projectId, memberId: eng1.id, role: 'engineer', attemptId: att1, active: true }),
      },
      ledger: rt.ledger,
    })
    assert.equal(denyStopping.decision, 'deny')

    // User confirms quiescence for att1 -> settles cleanly, task returns to pending
    const conf1 = await rt.callTool({
      name: 'specodev_ui_confirm_quiescence',
      arguments: { projectId, expectedRevision: getRev(), requestId: 'c09-conf-1', attemptId: att1, expectedGeneration: 1, reason: 'confirmed eng1 exited' },
      _meta: meta(rootConv),
    })
    assert.equal(conf1.structuredContent.ok, true, JSON.stringify(conf1.structuredContent))
    assert.equal(rt.ledger.getTask(projectId, 't-1').state, 'pending')

    // Now dispatch to eng2, then call team.retire on busy eng2 (NO verification in flight!)
    const disp2 = await rt.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'c09-disp-2', payload: { taskId: 't-1', memberId: eng2.id } },
      _meta: meta(capConv),
    })
    const att2 = disp2.structuredContent.result.attemptId
    const eng2Conv = 'conv-p1-eng2'
    assert.equal(bindMember(eng2Conv, disp2.structuredContent.result.launch.launchBrief, eng2.id).decision, 'allow')

    const retireRes = await rt.callTool({
      name: 'specodev_team',
      arguments: { projectId, type: 'team.retire', expectedRevision: getRev(), requestId: 'c09-retire-1', payload: { memberId: eng2.id, reason: 'scale down' } },
      _meta: meta(capConv),
    })
    assert.equal(retireRes.structuredContent.ok, true, JSON.stringify(retireRes.structuredContent))
    // C09: Busy member MUST remain pending retirement until explicit quiescence confirmation!
    assert.equal(rt.ledger.getMember(projectId, eng2.id).retireState, 'pending')
    assert.equal(rt.ledger.getAttempt(projectId, att2).quiescentAt ?? null, null)

    // User confirms quiescence for att2 -> retires eng2 & frees task
    const conf2 = await rt.callTool({
      name: 'specodev_ui_confirm_quiescence',
      arguments: { projectId, expectedRevision: getRev(), requestId: 'c09-conf-2', attemptId: att2, expectedGeneration: 2, reason: 'confirmed eng2 exited before retirement' },
      _meta: meta(rootConv),
    })
    assert.equal(conf2.structuredContent.ok, true, JSON.stringify(conf2.structuredContent))
    assert.equal(rt.ledger.getMember(projectId, eng2.id).retireState, 'retired')
    assert.equal(rt.ledger.getTask(projectId, 't-1').state, 'pending')
  } finally {
    rt.close()
    cleanup()
  }
})

test('C08: task.result submitted while verification is in flight MUST NOT release file locks until verification exits and quiescence settles', async () => {
  const { workspace, dataDir, cleanup } = makeEnv('specodev-p1-c08-')
  let releaseVerify
  const verifyStarted = new Promise((resolveStart) => {
    // captured in execCommand
    releaseVerify = resolveStart
  })
  let resolveVerifyDone
  const verifyBarrier = new Promise((r) => { resolveVerifyDone = r })

  let onStarted
  const startedPromise = new Promise((r) => { onStarted = r })

  const { rt, rootConv, capConv, projectId, getRev, bindMember } = await setupRunningTeam({
    workspace,
    dataDir,
    execCommand: async () => {
      onStarted()
      await verifyBarrier
      return { exitCode: 0, stdout: 'late ok', stderr: '' }
    },
  })
  try {
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'c08-scale-1', payload: { role: 'engineer', count: 2, reason: 'two' } }, _meta: meta(capConv) })
    const [eng1, eng2] = rt.ledger.listMembers(projectId).filter((m) => m.role === 'engineer')
    await rt.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'c08-add-1', payload: { id: 't-1', requirementId: 'req-session', title: 'Impl1', kind: 'implementation', inScope: ['src/app.js'], verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'] }] } },
      _meta: meta(capConv),
    })
    await rt.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'c08-add-2', payload: { id: 't-2', requirementId: 'req-session', title: 'Impl2', kind: 'implementation', inScope: ['src/app.js'], verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'] }] } },
      _meta: meta(capConv),
    })
    const disp1 = await rt.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'c08-disp-1', payload: { taskId: 't-1', memberId: eng1.id } },
      _meta: meta(capConv),
    })
    const att1 = disp1.structuredContent.result.attemptId
    const eng1Conv = 'conv-p1-c08-eng1'
    assert.equal(bindMember(eng1Conv, disp1.structuredContent.result.launch.launchBrief, eng1.id).decision, 'allow')
    await rt.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.restate', expectedRevision: getRev(), requestId: 'c08-rest-1', payload: { taskId: 't-1', attemptId: att1, implements: 'x', acceptance: 'y', excluded: 'z' } },
      _meta: meta(eng1Conv),
    })

    // Start verification and pause inside barrier
    const verPromise = rt.callTool({
      name: 'specodev_verify',
      arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'c08-ver-1', payload: { taskId: 't-1', attemptId: att1, snapshotId: 'snap-x', commandId: 'unit' } },
      _meta: meta(eng1Conv),
    })
    await startedPromise

    // Concurrently submit task.result while verification is STILL running!
    const doneRes = await rt.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.result', expectedRevision: getRev(), requestId: 'c08-done-1', payload: { taskId: 't-1', attemptId: att1, status: 'completed', summary: 'done early', evidenceIds: [] } },
      _meta: meta(eng1Conv),
    })
    assert.equal(doneRes.structuredContent.ok, true, JSON.stringify(doneRes.structuredContent))

    // C08: Attempt MUST NOT be quiesced yet, and second writer on src/app.js MUST get FILE_BUSY!
    assert.equal(rt.ledger.getAttempt(projectId, att1).quiescentAt ?? null, null)
    const disp2Blocked = await rt.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'c08-disp-2-blk', payload: { taskId: 't-2', memberId: eng2.id } },
      _meta: meta(capConv),
    })
    assert.equal(disp2Blocked.isError, true)
    assert.equal(disp2Blocked.structuredContent.error.code, 'FILE_BUSY')

    // Release verification -> late receipt MUST NOT be 'passed'
    resolveVerifyDone()
    const verOut = await verPromise
    assert.notEqual(verOut.structuredContent?.result?.status, 'passed')

    // Now settle via audited user confirmation -> lock released and t-2 can dispatch
    const settled = await rt.callTool({
      name: 'specodev_ui_confirm_quiescence',
      arguments: { projectId, expectedRevision: getRev(), requestId: 'c08-conf-1', attemptId: att1, expectedGeneration: 1, reason: 'verification process exited' },
      _meta: meta(rootConv),
    })
    assert.equal(settled.structuredContent.ok, true, JSON.stringify(settled.structuredContent))
    const disp2Ok = await rt.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'c08-disp-2-ok', payload: { taskId: 't-2', memberId: eng2.id } },
      _meta: meta(capConv),
    })
    assert.equal(disp2Ok.structuredContent.ok, true, JSON.stringify(disp2Ok.structuredContent))
  } finally {
    void releaseVerify
    rt.close()
    cleanup()
  }
})

test('I08: persistent session reuse brief carries no bindable launch marker and cannot double-bind a second conversation', async () => {
  const { workspace, dataDir, cleanup } = makeEnv('specodev-p1-i08-')
  const { rt, capConv, projectId, getRev, bindMember } = await setupRunningTeam({
    workspace,
    dataDir,
    execCommand: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
  })
  try {
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'i08-scale-1', payload: { role: 'engineer', count: 1, reason: 'impl' } }, _meta: meta(capConv) })
    const engId = rt.ledger.listMembers(projectId).find((m) => m.role === 'engineer').id
    await rt.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'i08-add-1', payload: { id: 't-1', requirementId: 'req-session', title: 'T1', kind: 'implementation', inScope: ['src/app.js'], verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'] }] } },
      _meta: meta(capConv),
    })
    await rt.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'i08-add-2', payload: { id: 't-2', requirementId: 'req-session', title: 'T2', kind: 'implementation', inScope: ['src2/b.js'], verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'] }] } },
      _meta: meta(capConv),
    })

    // First dispatch -> first launch has bindable marker
    const disp1 = await rt.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'i08-disp-1', payload: { taskId: 't-1', memberId: engId } },
      _meta: meta(capConv),
    })
    const att1 = disp1.structuredContent.result.attemptId
    const engConv = 'conv-p1-i08-eng'
    assert.equal(bindMember(engConv, disp1.structuredContent.result.launch.launchBrief, engId).decision, 'allow')
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.restate', expectedRevision: getRev(), requestId: 'i08-rest-1', payload: { taskId: 't-1', attemptId: att1, implements: 'x', acceptance: 'y', excluded: 'z' } }, _meta: meta(engConv) })
    const done1 = await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.result', expectedRevision: getRev(), requestId: 'i08-done-1', payload: { taskId: 't-1', attemptId: att1, status: 'completed', summary: 'done', evidenceIds: [] } }, _meta: meta(engConv) })
    assert.equal(done1.structuredContent.ok, true, JSON.stringify(done1.structuredContent))

    // Second dispatch reuses persistent engConv -> MUST NOT emit a bindable [specodev-member:...] launch marker!
    const disp2 = await rt.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'i08-disp-2', payload: { taskId: 't-2', memberId: engId } },
      _meta: meta(capConv),
    })
    assert.equal(disp2.structuredContent.ok, true, JSON.stringify(disp2.structuredContent))
    const reuseBrief = disp2.structuredContent.result.invocation?.launchBrief
      ?? disp2.structuredContent.result.launch?.launchBrief
    assert.ok(typeof reuseBrief === 'string' && reuseBrief.length > 0, JSON.stringify(disp2.structuredContent))
    assert.equal(extractLaunchMarker(reuseBrief), null, 'reused session brief must not carry a bindable launch marker')

    // Forwarding reuseBrief to an unrelated unbound conversation MUST NOT bind it!
    const intruderConv = 'conv-p1-intruder'
    evaluatePreToolUse({
      rawEvent: {
        hookEventName: 'PreToolUse',
        conversationId: intruderConv,
        lastUserInput: reuseBrief,
        toolCall: { name: 'mcp_specodev_specodev_specodev_snapshot', args: { projectId } },
      },
      runtimeStore: rt.runtimeStore,
      ledger: rt.ledger,
    })
    assert.equal(rt.runtimeStore.getConversation(intruderConv), null)
  } finally {
    rt.close()
    cleanup()
  }
})

test('I09: offline hook denies native edits when managed-sessions index is corrupt or missing alongside existing DBs, while allowing confirmed ordinary sessions', () => {
  const { workspace, dataDir, cleanup } = makeEnv('specodev-p1-i09-')
  const nodeBin = process.execPath
  const runHook = (evt) => {
    const out = spawnSync(nodeBin, [hookScript, '--event', 'PreToolUse', '--data-dir', dataDir], {
      input: JSON.stringify(evt),
      encoding: 'utf8',
      windowsHide: true,
    })
    assert.equal(out.status, 0, out.stderr)
    return JSON.parse(out.stdout.trim())
  }
  try {
    const editEvt = {
      hookEventName: 'PreToolUse',
      conversationId: 'conv-maybe-managed',
      toolCall: { name: 'edit_file', args: { Path: join(workspace, 'src', 'app.js') } },
    }

    // 1. Fresh empty dataDir (no DBs, no index) -> confirmed ordinary -> allow
    assert.deepEqual(runHook(editEvt), { decision: 'allow' })

    // 2. Corrupt managed-sessions.json while IPC is offline -> identity unknown -> MUST DENY native edit!
    writeFileSync(join(dataDir, 'managed-sessions.json'), '{broken-json', 'utf8')
    const corruptDeny = runHook(editEvt)
    assert.equal(corruptDeny.decision, 'deny')

    // 3. Valid managed-sessions.json excluding conv-ordinary -> confirmed ordinary -> allow
    writeFileSync(join(dataDir, 'managed-sessions.json'), JSON.stringify({ updatedAt: 1, sessions: [{ conversationId: 'conv-other', active: true }] }), 'utf8')
    assert.deepEqual(runHook({ ...editEvt, conversationId: 'conv-ordinary' }), { decision: 'allow' })

    // 4. Missing managed-sessions.json while ledger.sqlite exists (no runtime DB readable) -> unknown -> MUST DENY native edit!
    rmSync(join(dataDir, 'managed-sessions.json'))
    writeFileSync(join(dataDir, 'ledger.sqlite'), 'non-empty-placeholder', 'utf8')
    const missingIdxDeny = runHook(editEvt)
    assert.equal(missingIdxDeny.decision, 'deny')
  } finally {
    cleanup()
  }
})
