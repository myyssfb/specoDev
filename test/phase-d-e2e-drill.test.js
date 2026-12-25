import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { stagePluginBundle } from '../scripts/build-antigravity.mjs'

function makeEnv(prefix = 'specodev-d-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'plugin-data')
  const stageDir = join(root, 'staged-plugin')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  mkdirSync(join(workspace, 'test'), { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  stagePluginBundle(stageDir)
  return {
    root,
    workspace,
    dataDir,
    stageDir,
    cleanup() {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 })
      } catch {
        // Ignore transient Windows SQLite temp cleanup locks
      }
    },
  }
}

function git(cwd, ...args) {
  const out = spawnSync('git', ['-c', 'user.name=Drill', '-c', 'user.email=drill@example.invalid', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  })
  assert.equal(out.status, 0, `git ${args.join(' ')} failed: ${out.stderr}`)
  return out.stdout.trim()
}

function startMcpServer({ stageDir, dataDir }) {
  const nodeBin = process.execPath
  const nodeEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  delete nodeEnv.NODE_TEST_CONTEXT
  const mcpScript = join(stageDir, 'server', 'mcp-server.js')
  const hookScript = join(stageDir, 'scripts', 'hook.mjs')
  const child = spawn(nodeBin, [mcpScript, '--plugin-root', stageDir, '--data-dir', dataDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: nodeEnv,
    windowsHide: true,
  })
  let nextId = 0
  let stderr = ''
  child.stderr.on('data', (c) => { stderr += c.toString('utf8') })
  const pending = new Map()
  child.on('error', (err) => {
    for (const rejectPromise of pending.values()) rejectPromise.reject(err)
    pending.clear()
  })
  let buf = ''
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8')
    const lines = buf.split(/\r?\n/u)
    buf = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim()) continue
      const msg = JSON.parse(line)
      const entry = pending.get(msg.id)
      if (entry) {
        pending.delete(msg.id)
        entry.resolve(msg)
      }
    }
  })

  function rpc(method, params) {
    const id = ++nextId
    return new Promise((resolvePromise, rejectPromise) => {
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  async function callTool(name, args, conversationId) {
    const res = await rpc('tools/call', {
      name,
      arguments: args,
      _meta: { 'antigravity.google/conversation_id': conversationId },
    })
    assert.ok(!res.error, `JSON-RPC error: ${JSON.stringify(res.error)} stderr=${stderr}`)
    return res.result
  }

  function runHook(stdinObj) {
    return new Promise((resolvePromise, rejectPromise) => {
      const h = spawn(nodeBin, [hookScript, '--event', 'PreToolUse', '--data-dir', dataDir], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: nodeEnv,
        windowsHide: true,
      })
      let out = ''
      h.stdout.on('data', (c) => { out += c.toString('utf8') })
      h.once('error', rejectPromise)
      h.once('close', (code) => resolvePromise({ code, body: JSON.parse(out.trim()) }))
      h.stdin.end(JSON.stringify(stdinObj))
    })
  }

  function runStop(conversationId) {
    return new Promise((resolvePromise, rejectPromise) => {
      const h = spawn(nodeBin, [hookScript, '--event', 'Stop', '--data-dir', dataDir], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: nodeEnv,
        windowsHide: true,
      })
      let out = ''
      h.stdout.on('data', (c) => { out += c.toString('utf8') })
      h.once('error', rejectPromise)
      h.once('close', (code) => resolvePromise({ code, body: out.trim() ? JSON.parse(out.trim()) : {} }))
      h.stdin.end(JSON.stringify({ hookEventName: 'Stop', conversationId }))
    })
  }

  async function stop() {
    if (child.exitCode === null) {
      child.kill()
      await new Promise((r) => child.once('close', r))
    }
  }

  return { rpc, callTool, runHook, runStop, stop, getStderr: () => stderr }
}

test('Phase D E1+E2+E3+E5 real staged plugin drill: stdio MCP + hook IPC + real node --test + rule_violation repair + crash recovery + Git drift + unauthorized PR block', async () => {
  const { workspace, dataDir, stageDir, cleanup } = makeEnv('specodev-d-e2e-')
  writeFileSync(join(workspace, 'src', 'calc.js'), 'export function add(a, b) { return a - b }\n', 'utf8')
  writeFileSync(join(workspace, 'test', 'calc.test.js'), [
    "import assert from 'node:assert/strict'",
    "import test from 'node:test'",
    "import { add } from '../src/calc.js'",
    "test('add sums numbers', () => { assert.equal(add(2, 3), 5) })",
  ].join('\n') + '\n', 'utf8')
  writeFileSync(join(workspace, 'README.md'), '# Calc Repo\n', 'utf8')
  mkdirSync(join(workspace, '.specodev'), { recursive: true })
  mkdirSync(join(workspace, '.agents', 'skills', 'corp-compliance'), { recursive: true })
  writeFileSync(join(workspace, '.specodev', 'constitution.md'), '# Constitution\n- Exported math functions must validate finite numbers\n', 'utf8')
  writeFileSync(
    join(workspace, '.agents', 'skills', 'corp-compliance', 'SKILL.md'),
    '---\nname: corp-compliance\ndescription: Math input guard compliance\n---\n# Red Line\n- Reject NaN/Infinity inputs with TypeError\n',
    'utf8',
  )
  git(workspace, 'init', '-b', 'main')
  git(workspace, 'add', '.')
  git(workspace, 'commit', '-m', 'init calc repo')

  let srv = startMcpServer({ stageDir, dataDir })
  const rootConv = 'conv-d-root'
  const capConv = 'conv-d-captain'
  const engConv = 'conv-d-eng'
  const revConv = 'conv-d-rev'
  const critConv = 'conv-d-critic'

  try {
    // Initialize staged MCP server
    const init = await srv.rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {} })
    assert.equal(init.result.serverInfo.name, 'specodev')

    // Hook observes workspacePaths for root session
    const wsHook = await srv.runHook({
      hookEventName: 'PreToolUse',
      conversationId: rootConv,
      workspacePaths: [workspace],
      toolCall: { name: 'read_file', args: { Path: join(workspace, 'README.md') } },
    })
    assert.deepEqual(wsHook.body, { decision: 'allow' })

    // Prepare controlled session draft with explicit workspace skill corp-compliance
    const prep = await srv.callTool('specodev_session', {
      action: 'prepare',
      expectedRevision: 0,
      requestId: 'd-prep-001',
      draft: {
        name: 'CalcSDD',
        goal: 'Implement compliant add(a, b) with real tests and compliance review',
        requirement: {
          title: 'Compliant add function',
          sourceRefs: ['doc:calc-spec-v1'],
          acceptanceCriteria: [
            { id: 'ac-add', text: '当调用 add(2, 3) 时，系统应返回 5 且校验有限数字', commandIds: ['unit'] },
          ],
        },
        roleSkills: { engineer: ['corp-compliance'], reviewer: ['corp-compliance'] },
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
        team: { mode: 'adaptive', maxEngineers: 1, maxReviewers: 1, maxCritics: 1, autoScale: true, continuousMembers: true },
      },
    }, rootConv)
    assert.equal(prep.structuredContent.ok, true, JSON.stringify(prep.structuredContent))
    const draft = prep.structuredContent.draft

    // User clicks Start Team
    const started = await srv.callTool('specodev_ui_start_team', {
      requestId: 'd-start-001',
      expectedDraftRevision: draft.revision,
      draftDigest: draft.digest,
      capabilities: ['dispatch', 'workspace_write', 'verification'],
    }, rootConv)
    assert.equal(started.structuredContent.ok, true, JSON.stringify(started.structuredContent))
    const projectId = started.structuredContent.launch.projectId

    // Bind captain via real hook.mjs IPC!
    const capHook = await srv.runHook({
      hookEventName: 'PreToolUse',
      conversationId: capConv,
      lastUserInput: started.structuredContent.launch.captainMarker,
      toolCall: { name: 'mcp_specodev_specodev_specodev_snapshot', args: { projectId } },
    })
    assert.deepEqual(capHook.body, { decision: 'allow' })

    const getSnap = async (conv = capConv, extra = {}) => (await srv.callTool('specodev_snapshot', { projectId, ...extra }, conv)).structuredContent
    let snap = await getSnap()

    // Captain scales engineer + reviewer + adds implementation task
    const scaleEng = await srv.callTool('specodev_team', {
      projectId, type: 'team.scale', expectedRevision: snap.revision, requestId: 'd-scale-eng',
      payload: { role: 'engineer', count: 1, reason: 'impl' },
    }, capConv)
    assert.equal(scaleEng.structuredContent.ok, true)
    snap = await getSnap()
    const scaleRev = await srv.callTool('specodev_team', {
      projectId, type: 'team.scale', expectedRevision: snap.revision, requestId: 'd-scale-rev',
      payload: { role: 'reviewer', count: 1, reason: 'review' },
    }, capConv)
    assert.equal(scaleRev.structuredContent.ok, true)
    snap = await getSnap()
    const engId = snap.members.find((m) => m.role === 'engineer').id
    const revId = snap.members.find((m) => m.role === 'reviewer').id

    const addImpl = await srv.callTool('specodev_task', {
      projectId, type: 'task.add', expectedRevision: snap.revision, requestId: 'd-add-impl',
      payload: {
        id: 't-impl',
        requirementId: 'req-session',
        title: 'Fix add in src/calc.js',
        kind: 'implementation',
        inScope: ['src/calc.js'],
        acceptanceCriteria: [{ id: 'ac-add', text: 'add(2,3)===5', commandIds: ['unit'] }],
        verifyCommands: [{ id: 'unit', executable: 'node', args: ['--test', 'test/calc.test.js'] }],
      },
    }, capConv)
    assert.equal(addImpl.structuredContent.ok, true)
    snap = await getSnap()

    // Dispatch t-impl -> bind engineer via hook.mjs -> test inScope allow/deny
    const disp1 = await srv.callTool('specodev_dispatch', {
      projectId, type: 'task.dispatch', expectedRevision: snap.revision, requestId: 'd-disp-impl',
      payload: { taskId: 't-impl', memberId: engId },
    }, capConv)
    assert.equal(disp1.structuredContent.ok, true)
    const att1 = disp1.structuredContent.result.attemptId
    const engBrief = disp1.structuredContent.result.launch.launchBrief
    assert.ok(engBrief.includes('corp-compliance'))
    const skillDigest = disp1.structuredContent.result.launch.mountedNormativeRefs.find((r) => r.name === 'corp-compliance')?.contentDigest
    assert.match(skillDigest, /^[0-9a-f]{64}$/u)

    const engBind = await srv.runHook({
      hookEventName: 'PreToolUse',
      conversationId: engConv,
      lastUserInput: engBrief,
      toolCall: { name: 'mcp_specodev_specodev_specodev_snapshot', args: { projectId } },
    })
    assert.deepEqual(engBind.body, { decision: 'allow' })
    // Native edit_file is unconditionally disabled; controlled specodev_write before task.restate MUST also be denied
    const nativeDeny = await srv.runHook({
      hookEventName: 'PreToolUse',
      conversationId: engConv,
      toolCall: { name: 'edit_file', args: { Path: join(workspace, 'src', 'calc.js') } },
    })
    assert.equal(nativeDeny.body.decision, 'deny')
    assert.match(nativeDeny.body.reason, /specodev_write/u)
    const beforeRestate = await srv.runHook({
      hookEventName: 'PreToolUse',
      conversationId: engConv,
      toolCall: { name: 'mcp_specodev_specodev_specodev_write', args: { projectId, taskId: 't-impl', attemptId: att1, path: 'src/calc.js' } },
    })
    assert.equal(beforeRestate.body.decision, 'deny')
    assert.match(beforeRestate.body.reason, /task\.restate/u)
    // Submit task.restate -> controlled specodev_write inScope allowed, out-of-scope denied
    snap = await getSnap(engConv)
    const rest1 = await srv.callTool('specodev_task', {
      projectId, type: 'task.restate', expectedRevision: snap.revision, requestId: 'd-rest-1',
      payload: { taskId: 't-impl', attemptId: att1, implements: 'fix add', acceptance: 'ac-add', excluded: 'README.md' },
    }, engConv)
    assert.equal(rest1.structuredContent.ok, true)
    const inScopeAllow = await srv.runHook({
      hookEventName: 'PreToolUse',
      conversationId: engConv,
      toolCall: { name: 'mcp_specodev_specodev_specodev_write', args: { projectId, taskId: 't-impl', attemptId: att1, path: 'src/calc.js' } },
    })
    assert.deepEqual(inScopeAllow.body, { decision: 'allow' })
    const outOfScope = await srv.runHook({
      hookEventName: 'PreToolUse',
      conversationId: engConv,
      toolCall: { name: 'mcp_specodev_specodev_specodev_write', args: { projectId, taskId: 't-impl', attemptId: att1, path: 'README.md' } },
    })
    assert.equal(outOfScope.body.decision, 'deny')

    // ---- E3: Real crash/restart of stdio MCP server process while engineer is active! ----
    await srv.stop()
    srv = startMcpServer({ stageDir, dataDir })
    await srv.rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {} })

    // Old engineer tool call MUST be denied after restart
    const postCrashHook = await srv.runHook({
      hookEventName: 'PreToolUse',
      conversationId: engConv,
      toolCall: { name: 'edit_file', args: { Path: join(workspace, 'src', 'calc.js') } },
    })
    assert.equal(postCrashHook.body.decision, 'deny')

    // Poll confirms resume_required + unsettled attempt
    const pollCrash = (await srv.callTool('specodev_ui_poll', {}, rootConv)).structuredContent
    assert.equal(pollCrash.view.team.snapshot.project.state, 'resume_required')
    const crashRev = pollCrash.view.team.snapshot.project.revision

    // Direct resume blocked by RECOVERY_UNSETTLED
    const blockedRes = await srv.callTool('specodev_ui_action', {
      projectId, type: 'project.resume', expectedRevision: crashRev, requestId: 'd-resume-blk', payload: {},
    }, rootConv)
    assert.equal(blockedRes.structuredContent.error.code, 'RECOVERY_UNSETTLED')

    // Audited user confirmation settles attempt 1 cleanly
    const confirmed = await srv.callTool('specodev_ui_confirm_quiescence', {
      projectId, expectedRevision: crashRev, requestId: 'd-confirm-q1',
      attemptId: att1, expectedGeneration: 1, reason: 'confirmed old engineer exited after crash',
    }, rootConv)
    assert.equal(confirmed.structuredContent.ok, true, JSON.stringify(confirmed.structuredContent))

    // User edits README.md before resuming -> Git drift check requires explicit confirmation without touching README.md
    writeFileSync(join(workspace, 'README.md'), '# Calc Repo (user edit)\n', 'utf8')
    const reviewReq = await srv.callTool('specodev_ui_action', {
      projectId, type: 'project.resume', expectedRevision: confirmed.structuredContent.revision, requestId: 'd-resume-drift', payload: {},
    }, rootConv)
    assert.equal(reviewReq.structuredContent.error.code, 'WORKSPACE_REVIEW_REQUIRED')
    const resumeOk = await srv.callTool('specodev_ui_action', {
      projectId, type: 'project.resume', expectedRevision: confirmed.structuredContent.revision, requestId: 'd-resume-ok',
      payload: {}, resumeDigest: reviewReq.structuredContent.workspaceReview.digest,
    }, rootConv)
    assert.equal(resumeOk.structuredContent.ok, true, JSON.stringify(resumeOk.structuredContent))
    assert.equal(readFileSync(join(workspace, 'README.md'), 'utf8'), '# Calc Repo (user edit)\n')

    // Re-bind fresh captain after resume
    const capConv2 = 'conv-d-captain-2'
    const capHook2 = await srv.runHook({
      hookEventName: 'PreToolUse',
      conversationId: capConv2,
      lastUserInput: resumeOk.structuredContent.result.launch.captainMarker,
      toolCall: { name: 'mcp_specodev_specodev_specodev_snapshot', args: { projectId } },
    })
    assert.deepEqual(capHook2.body, { decision: 'allow' })

    // ---- E1 + E2: Re-dispatch t-impl, pass real `node --test`, get caught for rule_violation, repair & pass ----
    snap = await getSnap(capConv2)
    const engConv2 = 'conv-d-eng-2'
    const disp2 = await srv.callTool('specodev_dispatch', {
      projectId, type: 'task.dispatch', expectedRevision: snap.revision, requestId: 'd-disp-impl-2',
      payload: { taskId: 't-impl', memberId: engId },
    }, capConv2)
    assert.equal(disp2.structuredContent.ok, true, JSON.stringify(disp2.structuredContent))
    const att2 = disp2.structuredContent.result.attemptId
    assert.deepEqual((await srv.runHook({
      hookEventName: 'PreToolUse', conversationId: engConv2, lastUserInput: disp2.structuredContent.result.launch.launchBrief,
      toolCall: { name: 'mcp_specodev_specodev_specodev_snapshot', args: { projectId } },
    })).body, { decision: 'allow' })

    // Engineer restates, verifies hook allows controlled specodev_write, writes src/calc.js through specodev_write so real node --test passes, BUT omits NaN guard (violating corp-compliance!)
    snap = await getSnap(engConv2)
    await srv.callTool('specodev_task', {
      projectId, type: 'task.restate', expectedRevision: snap.revision, requestId: 'd-rest-2',
      payload: { taskId: 't-impl', attemptId: att2, implements: 'fix add', acceptance: 'ac-add', excluded: 'none' },
    }, engConv2)
    assert.deepEqual((await srv.runHook({
      hookEventName: 'PreToolUse', conversationId: engConv2,
      toolCall: { name: 'mcp_specodev_specodev_specodev_write', args: { projectId, taskId: 't-impl', attemptId: att2, path: 'src/calc.js' } },
    })).body, { decision: 'allow' })
    const controlledWrite1 = await srv.callTool('specodev_write', {
      projectId,
      taskId: 't-impl',
      attemptId: att2,
      path: 'src/calc.js',
      mode: 'write',
      content: 'export function add(a, b) { return a + b }\n',
    }, engConv2)
    assert.equal(controlledWrite1.structuredContent.ok, true, JSON.stringify(controlledWrite1.structuredContent))
    snap = await getSnap(engConv2)
    const ver1 = await srv.callTool('specodev_verify', {
      projectId, type: 'verification.run', expectedRevision: snap.revision, requestId: 'd-ver-real-1',
      payload: { taskId: 't-impl', attemptId: att2, snapshotId: 'snap-req', commandId: 'unit' },
    }, engConv2)
    assert.equal(ver1.structuredContent.ok, true, JSON.stringify(ver1.structuredContent))
    assert.equal(ver1.structuredContent.result.status, 'passed')
    assert.equal(ver1.structuredContent.result.exitCode, 0)
    const ev1 = ver1.structuredContent.result.evidenceId
    const snap1 = ver1.structuredContent.result.snapshotId

    snap = await getSnap(engConv2)
    await srv.callTool('specodev_task', {
      projectId, type: 'task.result', expectedRevision: snap.revision, requestId: 'd-done-2',
      payload: { taskId: 't-impl', attemptId: att2, status: 'completed', summary: 'fixed add', evidenceIds: [ev1] },
    }, engConv2)
    // F07: handback alone does not settle quiescence; authentic host Stop hook settles the attempt
    await srv.runStop(engConv2)

    // Reviewer catches corp-compliance violation even though real node --test is green!
    snap = await getSnap(capConv2)
    await srv.callTool('specodev_task', {
      projectId, type: 'task.add', expectedRevision: snap.revision, requestId: 'd-add-rev1',
      payload: { id: 't-rev-1', requirementId: 'req-session', title: 'Review add compliance', kind: 'review', dependencies: ['t-impl'] },
    }, capConv2)
    snap = await getSnap(capConv2)
    const dispRev1 = await srv.callTool('specodev_dispatch', {
      projectId, type: 'task.dispatch', expectedRevision: snap.revision, requestId: 'd-disp-rev1',
      payload: { taskId: 't-rev-1', memberId: revId },
    }, capConv2)
    const attRev1 = dispRev1.structuredContent.result.attemptId
    const rev1NormRefs = (dispRev1.structuredContent.result.launch.mountedNormativeRefs ?? []).map((r) => ({ kind: r.kind, name: r.name, contentDigest: r.contentDigest }))
    assert.deepEqual((await srv.runHook({
      hookEventName: 'PreToolUse', conversationId: revConv, lastUserInput: dispRev1.structuredContent.result.launch.launchBrief,
      toolCall: { name: 'mcp_specodev_specodev_specodev_snapshot', args: { projectId } },
    })).body, { decision: 'allow' })

    snap = await getSnap(revConv)
    const rejDraft = await srv.callTool('specodev_review', {
      projectId, type: 'review.draft', expectedRevision: snap.revision, requestId: 'd-rej-draft',
      payload: {
        taskId: 't-rev-1', attemptId: attRev1, snapshotId: snap1,
        criteria: [{ criterionId: 'ac-add', status: 'failed', commandIds: ['unit'], evidenceIds: [ev1], notes: 'missing finite check' }],
        findings: [{ severity: 'medium', category: 'rule_violation', ruleRef: 'skill:corp-compliance', problem: 'add allows NaN', requiredFix: 'throw TypeError for non-finite inputs' }],
        normativeRefs: rev1NormRefs,
        evidenceIds: [ev1],
      },
    }, revConv)
    assert.equal(rejDraft.structuredContent.ok, true, JSON.stringify(rejDraft.structuredContent))
    const rejId = rejDraft.structuredContent.result.review.id

    // Scale critic, agree on dispute, finalize needs_revision
    snap = await getSnap(capConv2)
    await srv.callTool('specodev_team', {
      projectId, type: 'team.scale', expectedRevision: snap.revision, requestId: 'd-scale-crit',
      payload: { role: 'critic', count: 1, reason: 'dispute' },
    }, capConv2)
    snap = await getSnap(capConv2)
    const critId = snap.members.find((m) => m.role === 'critic').id
    const critTaskId = snap.tasks.find((t) => t.kind === 'critic').id
    const dispCrit = await srv.callTool('specodev_dispatch', {
      projectId, type: 'task.dispatch', expectedRevision: snap.revision, requestId: 'd-disp-crit',
      payload: { taskId: critTaskId, memberId: critId },
    }, capConv2)
    assert.deepEqual((await srv.runHook({
      hookEventName: 'PreToolUse', conversationId: critConv, lastUserInput: dispCrit.structuredContent.result.launch.launchBrief,
      toolCall: { name: 'mcp_specodev_specodev_specodev_snapshot', args: { projectId } },
    })).body, { decision: 'allow' })
    snap = await getSnap(critConv)
    await srv.callTool('specodev_review', {
      projectId, type: 'critic.submit', expectedRevision: snap.revision, requestId: 'd-crit-sub',
      payload: { draftId: rejId, position: 'agree', findings: [], evidenceIds: [] },
    }, critConv)
    await srv.runStop(critConv)
    snap = await getSnap(revConv)
    await srv.callTool('specodev_review', {
      projectId, type: 'review.finalize', expectedRevision: snap.revision, requestId: 'd-fin-rej',
      payload: { draftId: rejId, verdict: 'needs_revision', reason: 'must reject non-finite inputs', evidenceIds: [ev1] },
    }, revConv)
    await srv.runStop(revConv)

    // Captain discovers auto-generated finding ID through paginated MCP snapshot!
    const revPage = await getSnap(capConv2, { section: 'reviews', offset: 0, limit: 10 })
    const findingId = revPage.items[0].findings[0].id
    assert.ok(findingId)

    // Captain creates linked repair task addressing findingId + re-review task BEFORE verification
    snap = await getSnap(capConv2)
    await srv.callTool('specodev_task', {
      projectId, type: 'task.add', expectedRevision: snap.revision, requestId: 'd-add-rep',
      payload: {
        id: 't-rep', requirementId: 'req-session', title: 'Validate finite inputs', kind: 'repair',
        dependencies: ['t-impl'], inScope: ['src/calc.js'], addressesFindingIds: [findingId],
        acceptanceCriteria: [{ id: 'ac-add', text: 'add(2,3)===5', commandIds: ['unit'] }],
        verifyCommands: [{ id: 'unit', executable: 'node', args: ['--test', 'test/calc.test.js'] }],
      },
    }, capConv2)
    snap = await getSnap(capConv2)
    await srv.callTool('specodev_task', {
      projectId, type: 'task.add', expectedRevision: snap.revision, requestId: 'd-add-rev2',
      payload: {
        id: 't-rev-2', requirementId: 'req-session', title: 'Re-review compliance', kind: 'review',
        dependencies: ['t-impl', 't-rep'],
        verifyCommands: [{ id: 'unit', executable: 'node', args: ['--test', 'test/calc.test.js'] }],
      },
    }, capConv2)

    snap = await getSnap(capConv2)
    const dispRep = await srv.callTool('specodev_dispatch', {
      projectId, type: 'task.dispatch', expectedRevision: snap.revision, requestId: 'd-disp-rep',
      payload: { taskId: 't-rep', memberId: engId },
    }, capConv2)
    assert.equal(dispRep.structuredContent.ok, true, JSON.stringify(dispRep.structuredContent))
    const attRep = dispRep.structuredContent.result.attemptId
    const repBrief = dispRep.structuredContent.result.invocation?.launchBrief
      ?? dispRep.structuredContent.result.launch?.launchBrief
      ?? ''
    assert.ok(repBrief.includes('finite'))
    writeFileSync(join(workspace, 'src', 'calc.js'), 'export function add(a, b) {\n  if (!Number.isFinite(a) || !Number.isFinite(b)) throw new TypeError("finite required")\n  return a + b\n}\n', 'utf8')
    snap = await getSnap(engConv2)
    await srv.callTool('specodev_task', {
      projectId, type: 'task.restate', expectedRevision: snap.revision, requestId: 'd-rest-rep',
      payload: { taskId: 't-rep', attemptId: attRep, implements: 'finite guard', acceptance: `ac-add + ${findingId}`, excluded: 'none' },
    }, engConv2)
    snap = await getSnap(engConv2)
    const verRep = await srv.callTool('specodev_verify', {
      projectId, type: 'verification.run', expectedRevision: snap.revision, requestId: 'd-ver-rep',
      payload: { taskId: 't-rep', attemptId: attRep, snapshotId: 'snap-req', commandId: 'unit' },
    }, engConv2)
    assert.equal(verRep.structuredContent.result.status, 'passed')
    const evRep = verRep.structuredContent.result.evidenceId
    const snap2 = verRep.structuredContent.result.snapshotId
    assert.notEqual(snap2, snap1)
    snap = await getSnap(engConv2)
    await srv.callTool('specodev_task', {
      projectId, type: 'task.result', expectedRevision: snap.revision, requestId: 'd-done-rep',
      payload: { taskId: 't-rep', attemptId: attRep, status: 'completed', summary: 'added finite guard', evidenceIds: [evRep] },
    }, engConv2)
    await srv.runStop(engConv2)

    // Re-review runs real node --test, closes findingId, passes, and writes verified archive!
    snap = await getSnap(capConv2)
    const dispRev2 = await srv.callTool('specodev_dispatch', {
      projectId, type: 'task.dispatch', expectedRevision: snap.revision, requestId: 'd-disp-rev2',
      payload: { taskId: 't-rev-2', memberId: revId },
    }, capConv2)
    assert.equal(dispRev2.structuredContent.ok, true, JSON.stringify(dispRev2.structuredContent))
    const attRev2 = dispRev2.structuredContent.result.attemptId
    const rev2NormRefs = (dispRev2.structuredContent.result.invocation?.mountedNormativeRefs
      ?? dispRev2.structuredContent.result.launch?.mountedNormativeRefs
      ?? rev1NormRefs).map((r) => ({ kind: r.kind, name: r.name, contentDigest: r.contentDigest }))
    snap = await getSnap(revConv)
    const verRev2 = await srv.callTool('specodev_verify', {
      projectId, type: 'verification.run', expectedRevision: snap.revision, requestId: 'd-ver-rev2',
      payload: { taskId: 't-rev-2', attemptId: attRev2, snapshotId: snap2, commandId: 'unit' },
    }, revConv)
    assert.equal(verRev2.structuredContent.ok, true, JSON.stringify(verRev2.structuredContent))
    const evRev2 = verRev2.structuredContent.result.evidenceId
    const snap3 = verRev2.structuredContent.result.snapshotId
    assert.notEqual(snap3, snap2)

    // Verify paginated log output is readable over stdio MCP
    const logChunk = await getSnap(revConv, { section: 'evidence_output', evidenceId: evRev2, offset: 0, maxChars: 1000 })
    assert.ok(logChunk.chunk?.text?.includes('add sums numbers'), `unexpected logChunk: ${JSON.stringify(logChunk)}`)

    snap = await getSnap(revConv)
    const passDraft = await srv.callTool('specodev_review', {
      projectId, type: 'review.draft', expectedRevision: snap.revision, requestId: 'd-pass-draft',
      payload: {
        taskId: 't-rev-2', attemptId: attRev2, snapshotId: snap3,
        criteria: [
          {
            criterionId: 'ac-add', targetTaskId: 't-impl', status: 'passed', commandIds: ['unit'], evidenceIds: [evRev2],
            reason: 're-verified impl after repair handback with real node --test',
            businessBasis: 'add(2,3)===5 with finite input guard',
            normativeCheck: 'corp-compliance finite check present',
          },
          {
            criterionId: 'ac-add', targetTaskId: 't-rep', status: 'passed', commandIds: ['unit'], evidenceIds: [evRev2],
            reason: 're-verified repair task with real node --test',
            businessBasis: 'repair added finite guard and tests pass',
            normativeCheck: 'corp-compliance finite check present',
          },
        ],
        findings: [],
        resolvedFindingIds: [findingId],
        normativeRefs: rev2NormRefs,
        evidenceIds: [evRev2],
      },
    }, revConv)
    assert.equal(passDraft.structuredContent.ok, true, JSON.stringify(passDraft.structuredContent))
    const passDraftId = passDraft.structuredContent.result.review.id
    snap = await getSnap(revConv)
    const finPass = await srv.callTool('specodev_review', {
      projectId, type: 'review.finalize', expectedRevision: snap.revision, requestId: 'd-fin-pass',
      payload: { draftId: passDraftId, verdict: 'pass', reason: 'verified finite guard and real tests', evidenceIds: [evRev2] },
    }, revConv)
    assert.equal(finPass.structuredContent.ok, true, JSON.stringify(finPass.structuredContent))
    // F07: reviewer attempt is still unsettled at finalize time, so archival waits for trusted Stop hook settlement
    assert.equal(finPass.structuredContent.result.archive.archived, false)
    assert.equal(finPass.structuredContent.result.archive.reason, 'RESOURCE_UNRESOLVED')
    await srv.runStop(revConv)
    const specsDir = join(workspace, '.specodev', 'specs')
    assert.ok(existsSync(specsDir), 'Stop-hook settlement must trigger post-acceptance archival')
    const specFiles = readdirSync(specsDir).filter((name) => name.endsWith('.md'))
    assert.ok(specFiles.length > 0, `expected archived spec file in ${specsDir}`)
    const specDoc = readFileSync(join(specsDir, specFiles[0]), 'utf8')
    assert.ok(specDoc.includes('SpecVersion: v1'))
    assert.ok(specDoc.includes('corp-compliance'))
    assert.ok(specDoc.includes(findingId))

    // ---- E5: Unauthorized pr.prepare fails closed without touching any remote ----
    snap = await getSnap(capConv2)
    const unauthPr = await srv.callTool('specodev_dispatch', {
      projectId, type: 'pr.prepare', expectedRevision: snap.revision, requestId: 'd-pr-unauth',
      payload: { requirementId: 'req-session', snapshotId: snap3, title: 'PR', body: 'Body' },
    }, capConv2)
    assert.equal(unauthPr.isError, true)
    assert.equal(unauthPr.structuredContent.error.code, 'AUTHORIZATION_REQUIRED')
  } finally {
    await srv.stop()
    cleanup()
  }
})
