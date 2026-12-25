import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  MODEL_TOOL_SPECS,
  createAntigravityRuntime,
} from '../hosts/antigravity/server/mcp-server.js'
import { evaluatePreToolUse } from '../hosts/antigravity/server/policy.js'
import {
  canResumeProject,
  listUnsettledAttempts,
} from '../hosts/antigravity/app-build/src/view-model.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const agyRoot = resolve(__dirname, '..', 'hosts', 'antigravity')

function makeTempDirs(prefix = 'specodev-b-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'plugin-data')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(workspace, 'src', 'app.js'), 'export const value = 1\n', 'utf8')
  return {
    root,
    workspace,
    dataDir,
    cleanup() {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
      } catch {
        // Ignore transient Windows SQLite temp cleanup locks
      }
    },
  }
}

const metaFor = (conversationId) => ({ 'antigravity.google/conversation_id': conversationId })

function sampleDraft(goal = 'Phase B test') {
  return {
    name: 'PhaseBDemo',
    goal,
    requirement: {
      title: goal,
      acceptanceCriteria: [{ id: 'ac-1', text: '验证命令返回退出码 0' }],
    },
    capabilities: ['dispatch', 'workspace_write', 'verification'],
    models: {
      default: { provider: 'antigravity', model: 'flash' },
      roles: {
        captain: { provider: 'antigravity', model: 'pro' },
        engineer: { provider: 'antigravity', model: 'flash' },
        reviewer: { provider: 'antigravity', model: 'flash' },
        critic: { provider: 'antigravity', model: 'pro' },
      },
    },
    team: { mode: 'adaptive', maxEngineers: 2, maxReviewers: 1, maxCritics: 1, autoScale: true, continuousMembers: true },
  }
}

async function bootstrapTeam(runtime, { sessionId, workspace, captainConv }) {
  runtime.runtimeStore.recordWorkspace({ sessionId, workspace })
  const prep = await runtime.callTool({
    name: 'specodev_session',
    arguments: { action: 'prepare', expectedRevision: 0, requestId: 'prep-phaseb', draft: sampleDraft() },
    _meta: metaFor(sessionId),
  })
  const draft = prep.structuredContent.draft
  const start = await runtime.callTool({
    name: 'specodev_ui_start_team',
    arguments: {
      requestId: 'start-phaseb',
      expectedDraftRevision: draft.revision,
      draftDigest: draft.digest,
      capabilities: ['dispatch', 'workspace_write', 'verification'],
    },
    _meta: metaFor(sessionId),
  })
  assert.equal(start.structuredContent.ok, true, JSON.stringify(start.structuredContent))
  const projectId = start.structuredContent.launch.projectId
  const captainMarker = start.structuredContent.launch.captainMarker
  const bindCap = evaluatePreToolUse({
    rawEvent: {
      hookEventName: 'PreToolUse',
      conversationId: captainConv,
      lastUserInput: captainMarker,
      toolCall: { name: 'specodev_snapshot', args: { projectId } },
    },
    runtimeStore: runtime.runtimeStore,
    ledger: runtime.ledger,
    onCaptainBound({ projectId: pId, memberId, sessionId: sId, operationId }) {
      runtime.control.confirmCaptainLaunch({ projectId: pId, memberId, sessionId: sId, operationId })
    },
  })
  assert.equal(bindCap.decision, 'allow')
  const scaled = await runtime.callTool({
    name: 'specodev_team',
    arguments: {
      projectId,
      type: 'team.scale',
      expectedRevision: runtime.ledger.getProject(projectId).revision,
      requestId: 'scale-eng-phaseb',
      payload: { role: 'engineer', count: 1, reason: 'start phase B engineer' },
    },
    _meta: metaFor(captainConv),
  })
  assert.equal(scaled.structuredContent.ok, true, JSON.stringify(scaled.structuredContent))
  return { projectId }
}

test('B1: audited user quiescence confirmation settles RECOVERY_UNSETTLED, audits observation, and prevents marker resurrection', async () => {
  const { workspace, dataDir, cleanup } = makeTempDirs('specodev-b1-')
  let runtime = createAntigravityRuntime({ pluginRoot: agyRoot, dataDir })
  const rootConv = 'conv-b1-root'
  const captainConv = 'conv-b1-captain'
  const engConv = 'conv-b1-eng'
  try {
    // App-only confirm tool must never be exposed to model tool specs
    assert.equal(MODEL_TOOL_SPECS.some((spec) => spec.name === 'specodev_ui_confirm_quiescence'), false)

    const { projectId } = await bootstrapTeam(runtime, { sessionId: rootConv, workspace, captainConv })
    let rev = runtime.ledger.getProject(projectId).revision

    const addTask = await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: rev,
        requestId: 'b1-add-t1',
        payload: {
          requirementId: 'req-session',
          title: 'Build feature',
          kind: 'implementation',
          inScope: ['src/app.js'],
          verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', 'process.exit(0)'] }],
        },
      },
      _meta: metaFor(captainConv),
    })
    assert.equal(addTask.structuredContent.ok, true)
    const taskId = addTask.structuredContent.result.snapshot.tasks[0].id
    rev = addTask.structuredContent.revision

    const engineerId = runtime.ledger.listMembers(projectId).find((m) => m.role === 'engineer').id
    const disp = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: rev, requestId: 'b1-disp-1', payload: { taskId, memberId: engineerId } },
      _meta: metaFor(captainConv),
    })
    assert.equal(disp.structuredContent.ok, true)
    const attemptId = disp.structuredContent.result.attemptId
    const launchBrief = disp.structuredContent.result.launch.launchBrief
    const memberNonce = disp.structuredContent.result.launch.nonce

    // Bind engineer conversation
    const bindEng = evaluatePreToolUse({
      rawEvent: {
        hookEventName: 'PreToolUse',
        conversationId: engConv,
        lastUserInput: launchBrief,
        toolCall: { name: 'specodev_snapshot', args: { projectId } },
      },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
      onMemberBound({ projectId: pId, attemptId: aId, sessionId: sId, nonce }) {
        const cur = runtime.ledger.getProject(pId)
        runtime.ledger.recordDispatchAccepted({ projectId: pId, expectedRevision: cur.revision, attemptId: aId, hostMessageId: nonce, sessionId: sId })
        runtime.ledger.markMemberSession({ projectId: pId, memberId: engineerId, sessionId: sId, activity: 'running', attemptId: aId })
      },
    })
    assert.equal(bindEng.decision, 'allow')

    // Stop team while attempt is active -> stays stopping with RECOVERY_UNSETTLED
    rev = runtime.ledger.getProject(projectId).revision
    const stopRes = await runtime.callTool({
      name: 'specodev_ui_action',
      arguments: { projectId, type: 'project.stop', expectedRevision: rev, requestId: 'b1-stop-1', payload: { reason: 'user stop' } },
      _meta: metaFor(rootConv),
    })
    assert.equal(stopRes.structuredContent.ok, false)
    assert.equal(stopRes.structuredContent.error.code, 'RECOVERY_UNSETTLED')
    assert.equal(runtime.ledger.getProject(projectId).state, 'stopping')

    // View-model surfaces unsettled attempt cleanly and withholds resume
    const poll1 = await runtime.callTool({ name: 'specodev_ui_poll', arguments: {}, _meta: metaFor(rootConv) })
    const snap1 = poll1.structuredContent.view.team.snapshot
    assert.equal(canResumeProject(snap1.project.state, snap1.attempts), false)
    const unsettled = listUnsettledAttempts(snap1)
    assert.equal(unsettled.length, 1)
    assert.equal(unsettled[0].attemptId, attemptId)
    assert.equal(unsettled[0].generation, 1)
    assert.equal(unsettled[0].taskTitle, 'Build feature')

    // Wrong generation must be rejected
    rev = runtime.ledger.getProject(projectId).revision
    const badGen = await runtime.callTool({
      name: 'specodev_ui_confirm_quiescence',
      arguments: {
        projectId,
        expectedRevision: rev,
        requestId: 'b1-confirm-bad-gen',
        attemptId,
        expectedGeneration: 99,
        reason: 'wrong generation',
      },
      _meta: metaFor(rootConv),
    })
    assert.equal(badGen.isError, true)
    assert.equal(badGen.structuredContent.error.code, 'STALE_ATTEMPT')

    // Valid audited user confirmation settles attempt, settles stop control, and releases lease
    const confirm = await runtime.callTool({
      name: 'specodev_ui_confirm_quiescence',
      arguments: {
        projectId,
        expectedRevision: rev,
        requestId: 'b1-confirm-ok',
        attemptId,
        expectedGeneration: 1,
        reason: 'confirmed no engineer subagent running',
      },
      _meta: metaFor(rootConv),
    })
    assert.equal(confirm.structuredContent.ok, true, JSON.stringify(confirm.structuredContent))
    assert.equal(confirm.structuredContent.settledAttemptId, attemptId)
    assert.equal(confirm.structuredContent.controlSettled, true)
    assert.equal(runtime.ledger.getProject(projectId).state, 'stopped')
    assert.equal(runtime.ledger.getTask(projectId, taskId).state, 'pending')
    // Workspace lease was released on settled stop
    const pollOther = await runtime.callTool({ name: 'specodev_ui_poll', arguments: {}, _meta: metaFor('conv-b1-other') })
    assert.equal(pollOther.structuredContent.workspaceLeaseOwner, null)

    // Audit trail recorded in member_observations
    const obs = runtime.ledger.listMemberObservations(projectId, engineerId)
    assert.ok(obs.some((o) => o.kind === 'quiescent' && o.stopReason === 'user_confirmed_quiescence' && o.payload?.attemptId === attemptId && o.payload?.confirmedBy === 'user'))

    // Idempotent replay with same requestId succeeds without error
    const replay = await runtime.callTool({
      name: 'specodev_ui_confirm_quiescence',
      arguments: {
        projectId,
        expectedRevision: rev,
        requestId: 'b1-confirm-ok',
        attemptId,
        expectedGeneration: 1,
        reason: 'confirmed no engineer subagent running',
      },
      _meta: metaFor(rootConv),
    })
    assert.equal(replay.structuredContent.ok, true)

    // Replaying old launch marker for revoked conversation MUST NOT resurrect active=1
    const resurrect = runtime.runtimeStore.consumeLaunchMarker({
      nonce: memberNonce,
      conversationId: engConv,
      expectedKind: 'member',
    })
    assert.equal(resurrect.ok, false)
    assert.equal(runtime.runtimeStore.getConversation(engConv).active, false)

    // Now user can resume cleanly!
    rev = runtime.ledger.getProject(projectId).revision
    const resumed = await runtime.callTool({
      name: 'specodev_ui_action',
      arguments: { projectId, type: 'project.resume', expectedRevision: rev, requestId: 'b1-resume-1', payload: { reason: 'safe resume' } },
      _meta: metaFor(rootConv),
    })
    assert.equal(resumed.structuredContent.ok, true, JSON.stringify(resumed.structuredContent))
    assert.equal(runtime.ledger.getProject(projectId).state, 'running')

    // Bind new captain session after resume (previous captain session was revoked on stop)
    const captainConv2 = 'conv-b1-captain-2'
    const bindCap2 = evaluatePreToolUse({
      rawEvent: {
        hookEventName: 'PreToolUse',
        conversationId: captainConv2,
        lastUserInput: resumed.structuredContent.result.launch.captainMarker,
        toolCall: { name: 'specodev_snapshot', args: { projectId } },
      },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
      onCaptainBound({ projectId: pId, memberId, sessionId: sId, operationId }) {
        runtime.control.confirmCaptainLaunch({ projectId: pId, memberId, sessionId: sId, operationId })
      },
    })
    assert.equal(bindCap2.decision, 'allow')

    // Cold restart with an active attempt -> resume_required -> user confirms quiescence -> can resume
    const disp2 = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'b1-disp-2', payload: { taskId, memberId: engineerId } },
      _meta: metaFor(captainConv2),
    })
    assert.equal(disp2.structuredContent.ok, true, JSON.stringify(disp2.structuredContent))
    const att2 = disp2.structuredContent.result.attemptId
    const nonce2 = disp2.structuredContent.result.launch.nonce
    runtime.close()
    runtime = createAntigravityRuntime({ pluginRoot: agyRoot, dataDir })
    assert.equal(runtime.ledger.getProject(projectId).state, 'resume_required')
    const confirm2 = await runtime.callTool({
      name: 'specodev_ui_confirm_quiescence',
      arguments: {
        projectId,
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'b1-confirm-cold',
        attemptId: att2,
        expectedGeneration: 2,
        reason: 'confirmed cold restart clean',
      },
      _meta: metaFor(rootConv),
    })
    assert.equal(confirm2.structuredContent.ok, true, JSON.stringify(confirm2.structuredContent))
    // Unconsumed marker for att2 was also revoked so a late subagent cannot bind
    const lateBind = runtime.runtimeStore.consumeLaunchMarker({
      nonce: nonce2,
      conversationId: 'conv-late-eng',
      expectedKind: 'member',
    })
    assert.equal(lateBind.ok, false)
    const resumeAfterCold = await runtime.callTool({
      name: 'specodev_ui_action',
      arguments: { projectId, type: 'project.resume', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'b1-resume-cold', payload: { reason: 'resume after cold settle' } },
      _meta: metaFor(rootConv),
    })
    assert.equal(resumeAfterCold.structuredContent.ok, true, JSON.stringify(resumeAfterCold.structuredContent))
  } finally {
    runtime.close()
    cleanup()
  }
})

test('B2: specodev_snapshot supports paginated evidence, handoffs, messages, reviews, and chunked redacted artifact logs', async () => {
  const { workspace, dataDir, cleanup } = makeTempDirs('specodev-b2-')
  const longOutput = `${'LINE_A_'.repeat(350)} Authorization: Bearer secret-token-999999 ${'LINE_B_'.repeat(350)}END_MARKER`
  const runtime = createAntigravityRuntime({
    pluginRoot: agyRoot,
    dataDir,
    execCommand: async () => ({ exitCode: 0, stdout: longOutput, stderr: '' }),
  })
  const rootConv = 'conv-b2-root'
  const captainConv = 'conv-b2-captain'
  const engConv = 'conv-b2-eng'
  try {
    const { projectId } = await bootstrapTeam(runtime, { sessionId: rootConv, workspace, captainConv })
    let rev = runtime.ledger.getProject(projectId).revision

    const addTask = await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: rev,
        requestId: 'b2-add-t1',
        payload: {
          requirementId: 'req-session',
          title: 'Long history task',
          kind: 'implementation',
          inScope: ['src/app.js'],
          verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', 'process.exit(0)'] }],
        },
      },
      _meta: metaFor(captainConv),
    })
    const taskId = addTask.structuredContent.result.snapshot.tasks[0].id
    rev = addTask.structuredContent.revision
    const engineerId = runtime.ledger.listMembers(projectId).find((m) => m.role === 'engineer').id

    const disp = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: rev, requestId: 'b2-disp-1', payload: { taskId, memberId: engineerId } },
      _meta: metaFor(captainConv),
    })
    const attemptId = disp.structuredContent.result.attemptId
    evaluatePreToolUse({
      rawEvent: {
        hookEventName: 'PreToolUse',
        conversationId: engConv,
        lastUserInput: disp.structuredContent.result.launch.launchBrief,
        toolCall: { name: 'specodev_snapshot', args: { projectId } },
      },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
      onMemberBound({ projectId: pId, attemptId: aId, sessionId: sId, nonce }) {
        const cur = runtime.ledger.getProject(pId)
        runtime.ledger.recordDispatchAccepted({ projectId: pId, expectedRevision: cur.revision, attemptId: aId, hostMessageId: nonce, sessionId: sId })
        runtime.ledger.markMemberSession({ projectId: pId, memberId: engineerId, sessionId: sId, activity: 'running', attemptId: aId })
      },
    })

    // Run 1 real verification producing a >5000-char log artifact
    rev = runtime.ledger.getProject(projectId).revision
    const ver = await runtime.callTool({
      name: 'specodev_verify',
      arguments: { projectId, type: 'verification.run', expectedRevision: rev, requestId: 'b2-ver-1', payload: { taskId, attemptId, snapshotId: 'snap-req', commandId: 'unit' } },
      _meta: metaFor(engConv),
    })
    assert.equal(ver.structuredContent.ok, true)
    const firstEvId = ver.structuredContent.result.evidenceId
    const snapId = ver.structuredContent.result.snapshotId

    // Capture 24 additional trusted receipts so total = 25 > default 20 cap
    for (let i = 0; i < 24; i += 1) {
      runtime.evidenceStore.captureRuntimeReceipt({
        projectId,
        taskId,
        attemptId,
        sessionId: engConv,
        snapshotId: snapId,
        commandId: 'unit',
        startedAt: 1000 + i,
        endedAt: 1001 + i,
        exitCode: 0,
        outcome: 'exited',
      })
    }

    // Send 3 guidance messages to verify message pagination
    for (let i = 1; i <= 3; i += 1) {
      await runtime.callTool({
        name: 'specodev_guidance',
        arguments: {
          projectId,
          type: 'message.send',
          expectedRevision: runtime.ledger.getProject(projectId).revision,
          requestId: `b2-msg-${i}-req`,
          payload: { recipientId: engineerId, type: 'guidance', body: `Guidance message #${i}` },
        },
        _meta: metaFor(captainConv),
      })
    }

    // 1. Default summary snapshot preserves recent 20 + exposes counts & unhandled handoffs
    const summary = (await runtime.callTool({
      name: 'specodev_snapshot',
      arguments: { projectId },
      _meta: metaFor(captainConv),
    })).structuredContent
    assert.equal(summary.evidenceCount, 25)
    assert.equal(summary.evidence.length, 20)
    assert.ok(summary.handoffsCount >= 1)
    assert.ok(summary.unhandledHandoffCount >= 1)
    assert.ok(Array.isArray(summary.unhandledHandoffs) && summary.unhandledHandoffs.length >= 1)
    assert.equal(summary.messagesCount, 3)

    // 2. Paginate evidence beyond the 20-item summary cap
    const evPage2 = (await runtime.callTool({
      name: 'specodev_snapshot',
      arguments: { projectId, section: 'evidence', offset: 20, limit: 10, taskId },
      _meta: metaFor(captainConv),
    })).structuredContent
    assert.equal(evPage2.section, 'evidence')
    assert.equal(evPage2.total, 25)
    assert.equal(evPage2.items.length, 5)
    assert.equal(evPage2.hasMore, false)
    assert.ok(evPage2.items.some((e) => e.id === firstEvId))

    // 3. Paginate handoffs and messages
    const handoffPage = (await runtime.callTool({
      name: 'specodev_snapshot',
      arguments: { projectId, section: 'handoffs', offset: 0, limit: 5 },
      _meta: metaFor(captainConv),
    })).structuredContent
    assert.equal(handoffPage.section, 'handoffs')
    assert.ok(handoffPage.total >= 1)
    assert.ok(handoffPage.items.length >= 1)

    const msgPage1 = (await runtime.callTool({
      name: 'specodev_snapshot',
      arguments: { projectId, section: 'messages', offset: 0, limit: 2 },
      _meta: metaFor(captainConv),
    })).structuredContent
    assert.equal(msgPage1.section, 'messages')
    assert.equal(msgPage1.total, 3)
    assert.equal(msgPage1.items.length, 2)
    assert.equal(msgPage1.hasMore, true)
    assert.equal(msgPage1.nextOffset, 2)

    // 4. Chunked artifact output reading reaches END_MARKER and redacts secrets
    let offset = 0
    let combined = ''
    let pages = 0
    while (pages < 10) {
      const res = (await runtime.callTool({
        name: 'specodev_snapshot',
        arguments: { projectId, section: 'evidence_output', evidenceId: firstEvId, offset, maxChars: 2000 },
        _meta: metaFor(captainConv),
      })).structuredContent
      assert.equal(res.section, 'evidence_output')
      assert.equal(res.evidenceId, firstEvId)
      combined += res.chunk.text
      pages += 1
      if (!res.chunk.hasMore) break
      offset = res.chunk.nextOffset
    }
    assert.ok(pages >= 3, `expected multi-page log, got ${pages}`)
    assert.ok(combined.includes('END_MARKER'))
    assert.ok(!combined.includes('secret-token-999999'))
    assert.ok(combined.includes('[REDACTED]'))
  } finally {
    runtime.close()
    cleanup()
  }
})


test('B3a: in-flight verification racing with task.reassign, team.retire, and confirm_quiescence aborts and never certifies passed', async () => {
  const { workspace, dataDir, cleanup } = makeTempDirs('specodev-b3a-')
  let releaseExec = null
  let observedSignal = null
  let execEntered = null
  const execStarted = new Promise((res) => { execEntered = res })
  const runtime = createAntigravityRuntime({
    pluginRoot: agyRoot,
    dataDir,
    execCommand: async (_exe, _args, opts) => {
      observedSignal = opts?.signal ?? null
      execEntered()
      await new Promise((res) => { releaseExec = res })
      // Even if the subprocess exits 0 right as it was aborted/raced, host must NOT certify passed
      return { exitCode: 0, stdout: 'late exit 0', stderr: '' }
    },
  })
  const rootConv = 'conv-b3a-root'
  const captainConv = 'conv-b3a-captain'
  const engConv = 'conv-b3a-eng'
  try {
    const { projectId } = await bootstrapTeam(runtime, { sessionId: rootConv, workspace, captainConv })
    let rev = runtime.ledger.getProject(projectId).revision
    const addTask = await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: rev,
        requestId: 'b3a-add-t1',
        payload: {
          requirementId: 'req-session',
          title: 'Slow verification task',
          kind: 'implementation',
          inScope: ['src/app.js'],
          verifyCommands: [{ id: 'slow-check', executable: 'node', args: ['-e', '0'] }],
        },
      },
      _meta: metaFor(captainConv),
    })
    const taskId = addTask.structuredContent.result.snapshot.tasks[0].id
    rev = addTask.structuredContent.revision
    const engineerId = runtime.ledger.listMembers(projectId).find((m) => m.role === 'engineer').id

    const disp = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: rev, requestId: 'b3a-disp-1', payload: { taskId, memberId: engineerId } },
      _meta: metaFor(captainConv),
    })
    const attemptId = disp.structuredContent.result.attemptId
    evaluatePreToolUse({
      rawEvent: {
        hookEventName: 'PreToolUse',
        conversationId: engConv,
        lastUserInput: disp.structuredContent.result.launch.launchBrief,
        toolCall: { name: 'specodev_snapshot', args: { projectId } },
      },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
      onMemberBound({ projectId: pId, attemptId: aId, sessionId: sId, nonce }) {
        const cur = runtime.ledger.getProject(pId)
        runtime.ledger.recordDispatchAccepted({ projectId: pId, expectedRevision: cur.revision, attemptId: aId, hostMessageId: nonce, sessionId: sId })
        runtime.ledger.markMemberSession({ projectId: pId, memberId: engineerId, sessionId: sId, activity: 'running', attemptId: aId })
      },
    })

    // Start slow verification in background
    const verPromise = runtime.callTool({
      name: 'specodev_verify',
      arguments: {
        projectId,
        type: 'verification.run',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'b3a-ver-slow',
        payload: { taskId, attemptId, snapshotId: 'snap-req', commandId: 'slow-check' },
      },
      _meta: metaFor(engConv),
    })
    await execStarted

    // Poll reports the in-flight verification attempt
    const poll = await runtime.callTool({ name: 'specodev_ui_poll', arguments: {}, _meta: metaFor(rootConv) })
    assert.ok(poll.structuredContent.inFlightVerificationAttemptIds.includes(attemptId))

    // Concurrent task.reassign while verification is in-flight must abort signal AND refuse premature quiescence
    const reass = await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.reassign',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'b3a-reassign-race',
        payload: { taskId, toMemberId: engineerId, reason: 'concurrent reassign during verify' },
      },
      _meta: metaFor(captainConv),
    })
    assert.equal(reass.structuredContent.ok, true)
    assert.equal(observedSignal?.aborted, true)
    assert.equal(reass.structuredContent.result.verificationInFlight, true)
    assert.equal(runtime.ledger.getTask(projectId, taskId).state, 'recovery_pending')
    assert.equal(runtime.ledger.getAttempt(projectId, attemptId).quiescentAt, undefined)

    // Stopping project and attempting manual confirm while verification is still running must be blocked
    await runtime.callTool({
      name: 'specodev_ui_action',
      arguments: { projectId, type: 'project.stop', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'b3a-stop-race', payload: { reason: 'stop during verify' } },
      _meta: metaFor(rootConv),
    })
    const earlyConfirm = await runtime.callTool({
      name: 'specodev_ui_confirm_quiescence',
      arguments: {
        projectId,
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'b3a-confirm-early',
        attemptId,
        expectedGeneration: 1,
        reason: 'trying too early',
      },
      _meta: metaFor(rootConv),
    })
    assert.equal(earlyConfirm.isError, true)
    assert.equal(earlyConfirm.structuredContent.error.code, 'RECOVERY_UNSETTLED')

    // Now let the raced verification finish -> its receipt MUST NOT be 'passed'
    releaseExec()
    const verOut = await verPromise
    assert.equal(verOut.structuredContent.ok, true)
    assert.notEqual(verOut.structuredContent.result.status, 'passed')
    assert.equal(verOut.structuredContent.result.status, 'not_run')

    // Once exited, audited user confirmation succeeds cleanly
    const lateConfirm = await runtime.callTool({
      name: 'specodev_ui_confirm_quiescence',
      arguments: {
        projectId,
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'b3a-confirm-after-exit',
        attemptId,
        expectedGeneration: 1,
        reason: 'verification exited',
      },
      _meta: metaFor(rootConv),
    })
    assert.equal(lateConfirm.structuredContent.ok, true, JSON.stringify(lateConfirm.structuredContent))
    assert.equal(runtime.ledger.getProject(projectId).state, 'stopped')
  } finally {
    if (releaseExec) releaseExec()
    runtime.close()
    cleanup()
  }
})

test('B3b: task.supersede links a failed task to explicit replacement tasks, unblocks downstream dependencies, and keeps acceptance strict', async () => {
  const { workspace, dataDir, cleanup } = makeTempDirs('specodev-b3b-')
  const runtime = createAntigravityRuntime({
    pluginRoot: agyRoot,
    dataDir,
    execCommand: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
  })
  const rootConv = 'conv-b3b-root'
  const captainConv = 'conv-b3b-captain'
  const engConv = 'conv-b3b-eng'
  const revConv = 'conv-b3b-rev'
  try {
    const { projectId } = await bootstrapTeam(runtime, { sessionId: rootConv, workspace, captainConv })
    // Scale 1 reviewer too
    await runtime.callTool({
      name: 'specodev_team',
      arguments: { projectId, type: 'team.scale', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'b3b-scale-rev', payload: { role: 'reviewer', count: 1, reason: 'review' } },
      _meta: metaFor(captainConv),
    })
    const engineerId = runtime.ledger.listMembers(projectId).find((m) => m.role === 'engineer').id
    const reviewerId = runtime.ledger.listMembers(projectId).find((m) => m.role === 'reviewer').id

    // Add original task T1 and fail it
    const addT1 = await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'b3b-add-t1',
        payload: {
          id: 't-old',
          requirementId: 'req-session',
          title: 'Old monolithic task',
          kind: 'implementation',
          inScope: ['src/app.js'],
          acceptanceCriteria: [{ id: 'ac-1', text: '验证命令返回退出码 0', commandIds: ['unit'] }],
          verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'] }],
        },
      },
      _meta: metaFor(captainConv),
    })
    assert.equal(addT1.structuredContent.ok, true)

    const disp1 = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'b3b-disp-1', payload: { taskId: 't-old', memberId: engineerId } },
      _meta: metaFor(captainConv),
    })
    const att1 = disp1.structuredContent.result.attemptId
    evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: engConv, lastUserInput: disp1.structuredContent.result.launch.launchBrief, toolCall: { name: 'specodev_snapshot', args: { projectId } } },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
      onMemberBound({ projectId: pId, attemptId: aId, sessionId: sId, nonce }) {
        const cur = runtime.ledger.getProject(pId)
        runtime.ledger.recordDispatchAccepted({ projectId: pId, expectedRevision: cur.revision, attemptId: aId, hostMessageId: nonce, sessionId: sId })
        runtime.ledger.markMemberSession({ projectId: pId, memberId: engineerId, sessionId: sId, activity: 'running', attemptId: aId })
      },
    })
    await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.restate', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'b3b-rest-1', payload: { taskId: 't-old', attemptId: att1, implements: 'old', acceptance: 'ac-1', excluded: 'none' } },
      _meta: metaFor(engConv),
    })
    await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.result', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'b3b-fail-1', payload: { taskId: 't-old', attemptId: att1, status: 'failed', failure: { code: 'SPLIT_NEEDED', summary: 'split into replacement task', uncertain: false } } },
      _meta: metaFor(engConv),
    })
    await runtime.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })

    // Replacement task without required criterion must be rejected by task.supersede
    await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'b3b-add-bad-rep',
        payload: { id: 't-rep-bad', requirementId: 'req-session', title: 'Incomplete replacement', kind: 'implementation', inScope: ['src/app.js'] },
      },
      _meta: metaFor(captainConv),
    })
    const badSup = await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.supersede',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'b3b-sup-bad',
        payload: { taskId: 't-old', replacementTaskIds: ['t-rep-bad'], reason: 'missing ac-1' },
      },
      _meta: metaFor(captainConv),
    })
    assert.equal(badSup.isError, true)
    assert.equal(badSup.structuredContent.error.code, 'INVALID_INPUT')

    // Proper replacement task carries ac-1 and unit
    await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'b3b-add-rep',
        payload: {
          id: 't-rep',
          requirementId: 'req-session',
          title: 'Replacement task',
          kind: 'implementation',
          inScope: ['src/app.js'],
          acceptanceCriteria: [{ id: 'ac-1', text: '验证命令返回退出码 0', commandIds: ['unit'] }],
          verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'] }],
        },
      },
      _meta: metaFor(captainConv),
    })
    // Also supersede t-rep-bad with t-rep so no stray pending engineering task remains
    const supOld = await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.supersede',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'b3b-sup-old',
        payload: { taskId: 't-old', replacementTaskIds: ['t-rep'], reason: 'replaced failed task with clean implementation' },
      },
      _meta: metaFor(captainConv),
    })
    assert.equal(supOld.structuredContent.ok, true, JSON.stringify(supOld.structuredContent))
    assert.equal(runtime.ledger.getTask(projectId, 't-old').state, 'cancelled')
    assert.deepEqual(runtime.ledger.getTask(projectId, 't-old').supersededBy, ['t-rep'])

    const supBad = await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.supersede',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'b3b-sup-bad-ok',
        payload: { taskId: 't-rep-bad', replacementTaskIds: ['t-rep'], reason: 'consolidated into t-rep' },
      },
      _meta: metaFor(captainConv),
    })
    assert.equal(supBad.structuredContent.ok, true)

    // A downstream task depending on t-old is blocked until t-rep completes
    await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'b3b-add-rev',
        payload: { id: 't-review', requirementId: 'req-session', title: 'Review replacement', kind: 'review', dependencies: ['t-rep'] },
      },
      _meta: metaFor(captainConv),
    })
    assert.equal(runtime.ledger.explainDispatch({ projectId, taskId: 't-review' }).blocked, true)

    // Complete t-rep with real verification
    const dispRep = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'b3b-disp-rep', payload: { taskId: 't-rep', memberId: engineerId } },
      _meta: metaFor(captainConv),
    })
    const attRep = dispRep.structuredContent.result.attemptId
    await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.restate', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'b3b-rest-rep', payload: { taskId: 't-rep', attemptId: attRep, implements: 'rep', acceptance: 'ac-1', excluded: 'none' } },
      _meta: metaFor(engConv),
    })
    const verRep = await runtime.callTool({
      name: 'specodev_verify',
      arguments: { projectId, type: 'verification.run', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'b3b-ver-rep', payload: { taskId: 't-rep', attemptId: attRep, snapshotId: 'snap-req', commandId: 'unit' } },
      _meta: metaFor(engConv),
    })
    const evRepId = verRep.structuredContent.result.evidenceId
    const snapId = verRep.structuredContent.result.snapshotId
    await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.result', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'b3b-done-rep', payload: { taskId: 't-rep', attemptId: attRep, status: 'completed', summary: 'done rep', evidenceIds: [evRepId] } },
      _meta: metaFor(engConv),
    })
    await runtime.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })

    // Independent review passes t-rep -> requirement acceptance succeeds despite cancelled t-old!
    const dispRev = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'b3b-disp-rev', payload: { taskId: 't-review', memberId: reviewerId } },
      _meta: metaFor(captainConv),
    })
    const attRev = dispRev.structuredContent.result.attemptId
    evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: revConv, lastUserInput: dispRev.structuredContent.result.launch.launchBrief, toolCall: { name: 'specodev_snapshot', args: { projectId } } },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
      onMemberBound({ projectId: pId, attemptId: aId, sessionId: sId, nonce }) {
        const cur = runtime.ledger.getProject(pId)
        runtime.ledger.recordDispatchAccepted({ projectId: pId, expectedRevision: cur.revision, attemptId: aId, hostMessageId: nonce, sessionId: sId })
        runtime.ledger.markMemberSession({ projectId: pId, memberId: reviewerId, sessionId: sId, activity: 'running', attemptId: aId })
      },
    })
    const draftRev = await runtime.callTool({
      name: 'specodev_review',
      arguments: {
        projectId,
        type: 'review.draft',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'b3b-draft-rev',
        payload: {
          taskId: 't-review',
          attemptId: attRev,
          snapshotId: snapId,
          criteria: [{ criterionId: 'ac-1', status: 'passed', commandIds: ['unit'], evidenceIds: [evRepId], reason: 'verified replacement', businessBasis: 'matches ac-1', normativeCheck: 'none' }],
          findings: [],
          evidenceIds: [evRepId],
        },
      },
      _meta: metaFor(revConv),
    })
    assert.equal(draftRev.structuredContent.ok, true, JSON.stringify(draftRev.structuredContent))
    const draftId = runtime.ledger.listReviews(projectId)[0].id
    const finRev = await runtime.callTool({
      name: 'specodev_review',
      arguments: {
        projectId,
        type: 'review.finalize',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'b3b-fin-rev',
        payload: { draftId, verdict: 'pass', reason: 'replacement passes ac-1', evidenceIds: [evRepId] },
      },
      _meta: metaFor(revConv),
    })
    assert.equal(finRev.structuredContent.ok, true, JSON.stringify(finRev.structuredContent))
    await runtime.handleStopHook({ conversationId: revConv, rawEvent: { hookEventName: 'Stop' } })

    const accepted = runtime.acceptance.assertRequirementAccepted(projectId, 'req-session', snapId)
    assert.deepEqual(accepted.taskIds, ['t-rep'])
  } finally {
    runtime.close()
    cleanup()
  }
})


test('B-review hardening: blocks supersede bypasses, cross-session actions, delayed marker binding, null-filter aborts, running-state deadlock, and quoted/base64 secret leaks', async () => {
  const { workspace, dataDir, cleanup } = makeTempDirs('specodev-b-harden-')
  let releaseExec = null
  let execEntered = null
  const execStarted = new Promise((res) => { execEntered = res })
  const secretLog = 'PASSWORD="my-super-secret" {"api_key": "secret-val-123"} Authorization: Bearer abc+def/ghi=xyz123456'
  let holdNext = false
  const runtime = createAntigravityRuntime({
    pluginRoot: agyRoot,
    dataDir,
    execCommand: async () => {
      if (holdNext) {
        holdNext = false
        execEntered()
        await new Promise((res) => { releaseExec = res })
      }
      return { exitCode: 0, stdout: secretLog, stderr: '' }
    },
  })
  const rootConv = 'conv-bh-root'
  const otherConv = 'conv-bh-intruder'
  const captainConv = 'conv-bh-captain'
  const engConv = 'conv-bh-eng'
  try {
    const { projectId } = await bootstrapTeam(runtime, { sessionId: rootConv, workspace, captainConv })
    const engineerId = runtime.ledger.listMembers(projectId).find((m) => m.role === 'engineer').id

    // 1. Cross-session specodev_ui_action must be FORBIDDEN
    const crossPause = await runtime.callTool({
      name: 'specodev_ui_action',
      arguments: { projectId, type: 'project.pause', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'bh-cross-pause', payload: {} },
      _meta: metaFor(otherConv),
    })
    assert.equal(crossPause.isError, true)
    assert.equal(crossPause.structuredContent.error.code, 'FORBIDDEN')

    // 2. Supersede hardening: weak replacement, post-supersede task.edit wipe, and verification->implementation drop
    await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'bh-add-orig',
        payload: {
          id: 't-orig',
          requirementId: 'req-session',
          title: 'Original task',
          kind: 'implementation',
          inScope: ['src/app.js'],
          acceptanceCriteria: [{ id: 'ac-1', text: 'must pass', commandIds: ['unit'] }],
          verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'] }],
        },
      },
      _meta: metaFor(captainConv),
    })
    await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'bh-add-weak',
        payload: {
          id: 't-weak',
          requirementId: 'req-session',
          title: 'Weak replacement',
          kind: 'implementation',
          inScope: ['src/app.js'],
          acceptanceCriteria: [{ id: 'ac-1', text: 'weak', required: false, commandIds: [] }],
          verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'], required: false }],
        },
      },
      _meta: metaFor(captainConv),
    })
    const weakSup = await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.supersede',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'bh-sup-weak',
        payload: { taskId: 't-orig', replacementTaskIds: ['t-weak'], reason: 'try weakening' },
      },
      _meta: metaFor(captainConv),
    })
    assert.equal(weakSup.isError, true)
    assert.equal(weakSup.structuredContent.error.code, 'INVALID_INPUT')

    // Valid replacement, then attempting task.edit to wipe criteria/commands must fail
    await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'bh-add-good',
        payload: {
          id: 't-good',
          requirementId: 'req-session',
          title: 'Good replacement',
          kind: 'implementation',
          inScope: ['src/app.js'],
          acceptanceCriteria: [{ id: 'ac-1', text: 'must pass', commandIds: ['unit'] }],
          verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'] }],
        },
      },
      _meta: metaFor(captainConv),
    })
    const goodSup = await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.supersede',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'bh-sup-good',
        payload: { taskId: 't-orig', replacementTaskIds: ['t-good'], reason: 'valid replacement' },
      },
      _meta: metaFor(captainConv),
    })
    assert.equal(goodSup.structuredContent.ok, true)

    const wipeEdit = await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.edit',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'bh-wipe-edit',
        payload: { taskId: 't-good', patch: { acceptanceCriteria: [], verifyCommands: [] } },
      },
      _meta: metaFor(captainConv),
    })
    assert.equal(wipeEdit.isError, true)
    assert.equal(wipeEdit.structuredContent.error.code, 'INVALID_STATE')

    // 3. Running-state verification race + null-filter stopMember isolation + secret redaction
    const disp = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'bh-disp-good', payload: { taskId: 't-good', memberId: engineerId } },
      _meta: metaFor(captainConv),
    })
    const attId = disp.structuredContent.result.attemptId
    evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: engConv, lastUserInput: disp.structuredContent.result.launch.launchBrief, toolCall: { name: 'specodev_snapshot', args: { projectId } } },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
      onMemberBound({ projectId: pId, attemptId: aId, sessionId: sId, nonce }) {
        const cur = runtime.ledger.getProject(pId)
        runtime.ledger.recordDispatchAccepted({ projectId: pId, expectedRevision: cur.revision, attemptId: aId, hostMessageId: nonce, sessionId: sId })
        runtime.ledger.markMemberSession({ projectId: pId, memberId: engineerId, sessionId: sId, activity: 'running', attemptId: aId })
      },
    })

    // First verify completes normally -> check quoted + base64 secret redaction
    const verClean = await runtime.callTool({
      name: 'specodev_verify',
      arguments: { projectId, type: 'verification.run', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'bh-ver-sec', payload: { taskId: 't-good', attemptId: attId, snapshotId: 'snap-req', commandId: 'unit' } },
      _meta: metaFor(engConv),
    })
    const evChunk = (await runtime.callTool({
      name: 'specodev_snapshot',
      arguments: { projectId, section: 'evidence_output', evidenceId: verClean.structuredContent.result.evidenceId, offset: 0, maxChars: 2000 },
      _meta: metaFor(captainConv),
    })).structuredContent.chunk.text
    assert.ok(!evChunk.includes('my-super-secret'), evChunk)
    assert.ok(!evChunk.includes('secret-val-123'), evChunk)
    assert.ok(!evChunk.includes('abc+def/ghi=xyz123456'), evChunk)

    // Now start an in-flight verification, test stopMember({ sessionId: null }) does NOT abort it!
    holdNext = true
    const slowVer = runtime.callTool({
      name: 'specodev_verify',
      arguments: { projectId, type: 'verification.run', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'bh-ver-slow', payload: { taskId: 't-good', attemptId: attId, snapshotId: 'snap-req', commandId: 'unit' } },
      _meta: metaFor(engConv),
    })
    await execStarted
    await runtime.host.stopMember({ sessionId: null })
    assert.equal(runtime.host.hasInFlightVerification({ projectId, attemptId: attId }), true)

    // Race with task.reassign while running, let verification exit, then confirm_quiescence succeeds WHILE STILL RUNNING!
    const reass = await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.reassign', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'bh-reassign', payload: { taskId: 't-good', toMemberId: engineerId, reason: 'race test' } },
      _meta: metaFor(captainConv),
    })
    assert.equal(reass.structuredContent.result.verificationInFlight, true)
    releaseExec()
    const slowOut = await slowVer
    assert.equal(slowOut.structuredContent.result.status, 'not_run')

    // Cross-session confirm_quiescence must be FORBIDDEN
    const crossConfirm = await runtime.callTool({
      name: 'specodev_ui_confirm_quiescence',
      arguments: { projectId, expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'bh-cross-conf', attemptId: attId, expectedGeneration: 1, reason: 'intruder' },
      _meta: metaFor(otherConv),
    })
    assert.equal(crossConfirm.isError, true)
    assert.equal(crossConfirm.structuredContent.error.code, 'FORBIDDEN')

    // Same-session user confirms quiescence while project is STILL running (unblocks task without stopping whole team!)
    const runningConfirm = await runtime.callTool({
      name: 'specodev_ui_confirm_quiescence',
      arguments: { projectId, expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'bh-run-conf', attemptId: attId, expectedGeneration: 1, reason: 'raced verification exited' },
      _meta: metaFor(rootConv),
    })
    assert.equal(runningConfirm.structuredContent.ok, true, JSON.stringify(runningConfirm.structuredContent))
    assert.equal(runtime.ledger.getProject(projectId).state, 'running')
    assert.equal(runtime.ledger.getTask(projectId, 't-good').state, 'pending')

    // 4. Delayed launch marker MUST NOT bind when project is stopping
    const disp2 = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'bh-disp-2', payload: { taskId: 't-good', memberId: engineerId } },
      _meta: metaFor(captainConv),
    })
    const stopBlocked = await runtime.callTool({
      name: 'specodev_ui_action',
      arguments: { projectId, type: 'project.stop', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'bh-stop-unsettled', payload: {} },
      _meta: metaFor(rootConv),
    })
    assert.equal(stopBlocked.structuredContent.error?.code, 'RECOVERY_UNSETTLED')
    const delayed = evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: 'conv-bh-delayed', lastUserInput: disp2.structuredContent.result.launch.launchBrief, toolCall: { name: 'specodev_snapshot', args: { projectId } } },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
    })
    assert.equal(delayed.decision, 'deny')
    assert.equal(runtime.runtimeStore.getConversation('conv-bh-delayed'), null)
  } finally {
    if (releaseExec) releaseExec()
    runtime.close()
    cleanup()
  }
})
