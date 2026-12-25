import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { computeVerifyCommandDigest } from '../src/core/contracts.js'
import { createAntigravityRuntime } from '../hosts/antigravity/server/mcp-server.js'
import { evaluatePreToolUse } from '../hosts/antigravity/server/policy.js'
import { discoverAvailableSkills } from '../hosts/antigravity/server/skills-catalog.js'
import { readWorkspaceMemory } from '../hosts/antigravity/server/workspace-memory.js'
import { buildSddTraceability } from '../hosts/antigravity/app-build/src/view-model.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const agyRoot = resolve(__dirname, '..', 'hosts', 'antigravity')

function makeTempDirs(prefix = 'specodev-c-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'plugin-data')
  const userSkillsDir = join(root, 'user-skills')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  mkdirSync(join(workspace, '.specodev'), { recursive: true })
  mkdirSync(join(userSkillsDir, 'corp-backend'), { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(workspace, 'src', 'app.js'), 'export const version = 1\n', 'utf8')
  writeFileSync(join(workspace, '.specodev', 'constitution.md'), '# Project Constitution\n- Always validate input\n', 'utf8')
  writeFileSync(
    join(userSkillsDir, 'corp-backend', 'SKILL.md'),
    '---\nname: corp-backend\ndescription: Corporate backend compliance rules\n---\n# Red Lines\n- All endpoints must audit writes\n',
    'utf8',
  )
  return {
    root,
    workspace,
    dataDir,
    skillRoots: [{ dir: userSkillsDir, source: 'user' }],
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

async function bootstrapTeam(runtime, { sessionId, workspace, captainConv, roleSkills = {} }) {
  runtime.runtimeStore.recordWorkspace({ sessionId, workspace })
  const prep = await runtime.callTool({
    name: 'specodev_session',
    arguments: {
      action: 'prepare',
      expectedRevision: 0,
      requestId: 'prep-phasec',
      draft: {
        name: 'PhaseCDemo',
        goal: 'SDD spec versioning and rule compliance',
        requirement: {
          title: 'Order API v1',
          sourceRefs: ['doc:prd-v1'],
          acceptanceCriteria: [
            { id: 'ac-1', text: '创建订单返回 201', commandIds: ['unit'] },
          ],
        },
        roleSkills,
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
    },
    _meta: metaFor(sessionId),
  })
  const draft = prep.structuredContent.draft
  const start = await runtime.callTool({
    name: 'specodev_ui_start_team',
    arguments: {
      requestId: 'start-phasec',
      expectedDraftRevision: draft.revision,
      draftDigest: draft.digest,
      capabilities: ['dispatch', 'workspace_write', 'verification'],
    },
    _meta: metaFor(sessionId),
  })
  assert.equal(start.structuredContent.ok, true, JSON.stringify(start.structuredContent))
  const projectId = start.structuredContent.launch.projectId
  evaluatePreToolUse({
    rawEvent: {
      hookEventName: 'PreToolUse',
      conversationId: captainConv,
      lastUserInput: start.structuredContent.launch.captainMarker,
      toolCall: { name: 'specodev_snapshot', args: { projectId } },
    },
    runtimeStore: runtime.runtimeStore,
    ledger: runtime.ledger,
    onCaptainBound({ projectId: pId, memberId, sessionId: sId, operationId }) {
      runtime.control.confirmCaptainLaunch({ projectId: pId, memberId, sessionId: sId, operationId })
    },
  })
  await runtime.callTool({
    name: 'specodev_team',
    arguments: { projectId, type: 'team.scale', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c-scale-eng', payload: { role: 'engineer', count: 1, reason: 'eng' } },
    _meta: metaFor(captainConv),
  })
  await runtime.callTool({
    name: 'specodev_team',
    arguments: { projectId, type: 'team.scale', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c-scale-rev', payload: { role: 'reviewer', count: 1, reason: 'rev' } },
    _meta: metaFor(captainConv),
  })
  const members = runtime.ledger.listMembers(projectId)
  return {
    projectId,
    engineerId: members.find((m) => m.role === 'engineer').id,
    reviewerId: members.find((m) => m.role === 'reviewer').id,
  }
}

function bindMember(runtime, { conversationId, launchBrief, projectId, memberId }) {
  const out = evaluatePreToolUse({
    rawEvent: {
      hookEventName: 'PreToolUse',
      conversationId,
      lastUserInput: launchBrief,
      toolCall: { name: 'specodev_snapshot', args: { projectId } },
    },
    runtimeStore: runtime.runtimeStore,
    ledger: runtime.ledger,
    onMemberBound({ projectId: pId, attemptId: aId, sessionId: sId, nonce }) {
      const cur = runtime.ledger.getProject(pId)
      runtime.ledger.recordDispatchAccepted({ projectId: pId, expectedRevision: cur.revision, attemptId: aId, hostMessageId: nonce, sessionId: sId })
      runtime.ledger.markMemberSession({ projectId: pId, memberId, sessionId: sId, activity: 'running', attemptId: aId })
    },
  })
  assert.equal(out.decision, 'allow', JSON.stringify(out))
}

test('C1: requirement.update versions business specs, computes change impact, and invalidates prior spec-version passes', async () => {
  const { workspace, dataDir, skillRoots, cleanup } = makeTempDirs('specodev-c1-')
  const runtime = createAntigravityRuntime({
    pluginRoot: agyRoot,
    dataDir,
    skillRoots,
    execCommand: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
  })
  const rootConv = 'conv-c1-root'
  const captainConv = 'conv-c1-captain'
  const engConv = 'conv-c1-eng'
  const revConv = 'conv-c1-rev'
  try {
    const { projectId, engineerId, reviewerId } = await bootstrapTeam(runtime, { sessionId: rootConv, workspace, captainConv })
    assert.equal(runtime.ledger.getRequirement(projectId, 'req-session').specVersion, 1)

    await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'c1-add-impl',
        payload: {
          id: 't-impl',
          requirementId: 'req-session',
          title: 'Implement order API',
          kind: 'implementation',
          inScope: ['src/app.js'],
          acceptanceCriteria: [{ id: 'ac-1', text: '创建订单返回 201', commandIds: ['unit'] }],
          verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'] }],
        },
      },
      _meta: metaFor(captainConv),
    })

    // Complete implementation + verification + passing review on specVersion 1
    const disp1 = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c1-disp-1', payload: { taskId: 't-impl', memberId: engineerId } },
      _meta: metaFor(captainConv),
    })
    const att1 = disp1.structuredContent.result.attemptId
    bindMember(runtime, { conversationId: engConv, launchBrief: disp1.structuredContent.result.launch.launchBrief, projectId, memberId: engineerId })
    await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.restate', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c1-rest-1', payload: { taskId: 't-impl', attemptId: att1, implements: 'order', acceptance: 'ac-1', excluded: 'none' } },
      _meta: metaFor(engConv),
    })
    const ver1 = await runtime.callTool({
      name: 'specodev_verify',
      arguments: { projectId, type: 'verification.run', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c1-ver-1', payload: { taskId: 't-impl', attemptId: att1, snapshotId: 'snap-req', commandId: 'unit' } },
      _meta: metaFor(engConv),
    })
    const ev1 = ver1.structuredContent.result.evidenceId
    const snap1 = ver1.structuredContent.result.snapshotId
    await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.result', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c1-done-1', payload: { taskId: 't-impl', attemptId: att1, status: 'completed', summary: 'done', evidenceIds: [ev1] } },
      _meta: metaFor(engConv),
    })
    await runtime.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })

    await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.add', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c1-add-rev1', payload: { id: 't-rev-1', requirementId: 'req-session', title: 'Review v1', kind: 'review', dependencies: ['t-impl'] } },
      _meta: metaFor(captainConv),
    })
    const dispRev1 = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c1-disp-rev1', payload: { taskId: 't-rev-1', memberId: reviewerId } },
      _meta: metaFor(captainConv),
    })
    const attRev1 = dispRev1.structuredContent.result.attemptId
    const rev1Refs = (dispRev1.structuredContent.result.launch.mountedNormativeRefs ?? []).map((r) => ({ kind: r.kind, name: r.name, contentDigest: r.contentDigest }))
    bindMember(runtime, { conversationId: revConv, launchBrief: dispRev1.structuredContent.result.launch.launchBrief, projectId, memberId: reviewerId })
    await runtime.callTool({
      name: 'specodev_review',
      arguments: {
        projectId,
        type: 'review.draft',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'c1-draft-1',
        payload: { taskId: 't-rev-1', attemptId: attRev1, snapshotId: snap1, criteria: [{ criterionId: 'ac-1', status: 'passed', commandIds: ['unit'], evidenceIds: [ev1], reason: 'verified order endpoint', businessBasis: 'matches ac-1', normativeCheck: 'checked constitution' }], findings: [], normativeRefs: rev1Refs, evidenceIds: [ev1] },
      },
      _meta: metaFor(revConv),
    })
    const rev1Id = runtime.ledger.listReviews(projectId)[0].id
    const fin1 = await runtime.callTool({
      name: 'specodev_review',
      arguments: { projectId, type: 'review.finalize', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c1-fin-1', payload: { draftId: rev1Id, verdict: 'pass', reason: 'v1 passes', evidenceIds: [ev1] } },
      _meta: metaFor(revConv),
    })
    assert.equal(fin1.structuredContent.ok, true)
    await runtime.handleStopHook({ conversationId: revConv, rawEvent: { hookEventName: 'Stop' } })
    assert.equal(runtime.acceptance.assertRequirementAccepted(projectId, 'req-session', snap1).specVersion, 1)

    // Now update the requirement specification (business rule change -> specVersion 2)
    const upd = await runtime.callTool({
      name: 'specodev_plan',
      arguments: {
        projectId,
        type: 'requirement.update',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'c1-req-upd-v2',
        payload: {
          requirementId: 'req-session',
          reason: '业务补充：创建订单必须同时写审计日志',
          sourceRef: 'user:msg-2026-12-18',
          acceptanceCriteria: [
            { id: 'ac-1', text: '创建订单返回 201 且返回订单号', commandIds: ['unit'] },
            { id: 'ac-2', text: '写入操作审计日志', commandIds: ['unit'] },
          ],
        },
      },
      _meta: metaFor(captainConv),
    })
    assert.equal(upd.structuredContent.ok, true, JSON.stringify(upd.structuredContent))
    assert.equal(upd.structuredContent.result.requirement.specVersion, 2)
    const impact = upd.structuredContent.result.impact
    assert.deepEqual(impact.addedCriteria, ['ac-2'])
    assert.deepEqual(impact.modifiedCriteria.map((c) => c.id), ['ac-1'])
    assert.ok(impact.affectedTaskIds.includes('t-impl'))
    assert.ok(impact.invalidatedReviewIds.includes(rev1Id))

    // Revision history retains v1 and v2
    const history = runtime.ledger.listRequirementRevisions(projectId, 'req-session')
    assert.equal(history.length, 2)
    assert.equal(history[0].specVersion, 1)
    assert.equal(history[1].specVersion, 2)
    assert.equal(history[1].sourceRef, 'user:msg-2026-12-18')

    // Old v1 pass MUST NO LONGER satisfy acceptance or workspace memory archive!
    assert.throws(
      () => runtime.acceptance.assertRequirementAccepted(projectId, 'req-session', snap1),
      (err) => err?.code === 'SPEC_VERSION_STALE',
    )
    const memAfterUpdate = readWorkspaceMemory(workspace, { ledger: runtime.ledger, acceptance: runtime.acceptance })
    assert.equal(memAfterUpdate.specs.length, 0)
  } finally {
    runtime.close()
    cleanup()
  }
})

test('C2 + C3: mounted skill/constitution digests, missing skill fail-closed, finding-level rule_violation repair closure, and commandDigest binding', async () => {
  const { workspace, dataDir, skillRoots, cleanup } = makeTempDirs('specodev-c23-')
  const runtime = createAntigravityRuntime({
    pluginRoot: agyRoot,
    dataDir,
    skillRoots,
    execCommand: async () => ({ exitCode: 0, stdout: 'all unit tests green', stderr: '' }),
  })
  const rootConv = 'conv-c23-root'
  const captainConv = 'conv-c23-captain'
  const engConv = 'conv-c23-eng'
  const revConv = 'conv-c23-rev'
  try {
    // Verify skill catalog & workspace memory compute real SHA-256 content digests
    const cat = discoverAvailableSkills({ workspace, roots: skillRoots })
    const corpSkill = cat.skills.find((s) => s.name === 'corp-backend')
    assert.match(corpSkill.contentDigest, /^[0-9a-f]{64}$/u)
    const mem = readWorkspaceMemory(workspace)
    assert.match(mem.constitutionDigest, /^[0-9a-f]{64}$/u)

    const { projectId, engineerId, reviewerId } = await bootstrapTeam(runtime, {
      sessionId: rootConv,
      workspace,
      captainConv,
      roleSkills: { engineer: ['corp-backend'], reviewer: ['corp-backend'] },
    })

    // C3a: Missing mounted skill MUST NOT be silently ignored during dispatch!
    await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'c3-add-missing-skill',
        payload: {
          id: 't-missing-skill',
          requirementId: 'req-session',
          title: 'Task with missing skill',
          kind: 'implementation',
          inScope: ['src/app.js'],
          skills: ['does-not-exist-rule'],
          verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'] }],
        },
      },
      _meta: metaFor(captainConv),
    })
    const badDisp = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c3-disp-missing', payload: { taskId: 't-missing-skill', memberId: engineerId } },
      _meta: metaFor(captainConv),
    })
    assert.equal(badDisp.isError, true)
    assert.equal(badDisp.structuredContent.error.code, 'SKILL_MISSING')
    // Restore the inherited mandatory skill so replacement t-impl (which inherits it per F05) can dispatch cleanly
    const restoredSkillDir = join(skillRoots[0].dir, 'does-not-exist-rule')
    mkdirSync(restoredSkillDir, { recursive: true })
    writeFileSync(join(restoredSkillDir, 'SKILL.md'), '---\nname: does-not-exist-rule\ndescription: Restored skill\n---\n# Restored rule\n', 'utf8')

    // Supersede t-missing-skill with a valid task t-impl
    await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'c2-add-impl',
        payload: {
          id: 't-impl',
          requirementId: 'req-session',
          title: 'Implement order endpoint',
          kind: 'implementation',
          inScope: ['src/app.js'],
          acceptanceCriteria: [{ id: 'ac-1', text: '创建订单返回 201', commandIds: ['unit'] }],
          verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'] }],
        },
      },
      _meta: metaFor(captainConv),
    })
    await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.supersede', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c2-sup-miss', payload: { taskId: 't-missing-skill', replacementTaskIds: ['t-impl'], reason: 'fix skill mount' } },
      _meta: metaFor(captainConv),
    })

    // Dispatch t-impl -> brief includes exact skill contentDigest & mountedNormativeRefs
    const disp1 = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c2-disp-1', payload: { taskId: 't-impl', memberId: engineerId } },
      _meta: metaFor(captainConv),
    })
    assert.equal(disp1.structuredContent.ok, true)
    assert.ok(disp1.structuredContent.result.launch.launchBrief.includes(corpSkill.contentDigest.slice(0, 12)))
    assert.ok(disp1.structuredContent.result.launch.mountedNormativeRefs.some((r) => r.name === 'corp-backend' && r.contentDigest === corpSkill.contentDigest))
    const att1 = disp1.structuredContent.result.attemptId
    bindMember(runtime, { conversationId: engConv, launchBrief: disp1.structuredContent.result.launch.launchBrief, projectId, memberId: engineerId })
    await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.restate', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c2-rest-1', payload: { taskId: 't-impl', attemptId: att1, implements: 'order', acceptance: 'ac-1', excluded: 'none' } },
      _meta: metaFor(engConv),
    })

    // Run verification -> receipt binds commandDigest!
    const ver1 = await runtime.callTool({
      name: 'specodev_verify',
      arguments: { projectId, type: 'verification.run', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c2-ver-1', payload: { taskId: 't-impl', attemptId: att1, snapshotId: 'snap-req', commandId: 'unit' } },
      _meta: metaFor(engConv),
    })
    const ev1 = ver1.structuredContent.result.evidenceId
    const snap1 = ver1.structuredContent.result.snapshotId
    const expectedCmdDigest = computeVerifyCommandDigest({ id: 'unit', executable: 'node', args: ['-e', '0'], cwd: '.', required: true })
    assert.equal(runtime.evidenceStore.get(ev1).commandDigest, expectedCmdDigest)

    // C3b: A receipt with a mismatched commandDigest for command 'unit' MUST be rejected by acceptance!
    const tamperedEv = runtime.evidenceStore.captureRuntimeReceipt({
      projectId,
      taskId: 't-impl',
      attemptId: att1,
      sessionId: engConv,
      snapshotId: snap1,
      commandId: 'unit',
      commandDigest: 'f'.repeat(64),
      startedAt: 1000,
      endedAt: 1001,
      exitCode: 0,
      outcome: 'exited',
    })

    await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.result', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c2-done-1', payload: { taskId: 't-impl', attemptId: att1, status: 'completed', summary: 'done', evidenceIds: [ev1] } },
      _meta: metaFor(engConv),
    })
    await runtime.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })

    // Reviewer rejects due to rule_violation (even though unit tests passed!)
    await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.add', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c2-add-rev1', payload: { id: 't-rev-1', requirementId: 'req-session', title: 'Independent compliance review', kind: 'review', dependencies: ['t-impl'] } },
      _meta: metaFor(captainConv),
    })
    const dispRev1 = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c2-disp-rev1', payload: { taskId: 't-rev-1', memberId: reviewerId } },
      _meta: metaFor(captainConv),
    })
    const attRev1 = dispRev1.structuredContent.result.attemptId
    const rev1Refs = (dispRev1.structuredContent.result.launch.mountedNormativeRefs ?? []).map((r) => ({ kind: r.kind, name: r.name, contentDigest: r.contentDigest }))
    bindMember(runtime, { conversationId: revConv, launchBrief: dispRev1.structuredContent.result.launch.launchBrief, projectId, memberId: reviewerId })

    // First verify tampered commandDigest receipt cannot pass review draft
    const badDraftCmd = await runtime.callTool({
      name: 'specodev_review',
      arguments: {
        projectId,
        type: 'review.draft',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'c3-bad-cmd-draft',
        payload: { taskId: 't-rev-1', attemptId: attRev1, snapshotId: snap1, criteria: [{ criterionId: 'ac-1', status: 'passed', commandIds: ['unit'], evidenceIds: [tamperedEv], reason: 'checked unit', businessBasis: 'matches ac-1', normativeCheck: 'none' }], findings: [], evidenceIds: [tamperedEv] },
      },
      _meta: metaFor(revConv),
    })
    assert.equal(badDraftCmd.isError, true)
    assert.equal(badDraftCmd.structuredContent.error.code, 'EVIDENCE_REQUIRED')

    // Now submit genuine compliance rejection with rule_violation + ruleRef
    const rejDraft = await runtime.callTool({
      name: 'specodev_review',
      arguments: {
        projectId,
        type: 'review.draft',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'c2-draft-rej',
        payload: {
          taskId: 't-rev-1',
          attemptId: attRev1,
          snapshotId: snap1,
          criteria: [{ criterionId: 'ac-1', status: 'failed', commandIds: ['unit'], evidenceIds: [ev1], notes: 'missing write audit' }],
          findings: [{
            id: 'f-rule-audit',
            severity: 'medium',
            category: 'rule_violation',
            ruleRef: 'skill:corp-backend',
            criterionId: 'ac-1',
            taskId: 't-impl',
            file: 'src/app.js',
            problem: 'Endpoint violates corp-backend audit rule',
            requiredFix: 'Write audit log on order creation',
          }],
          normativeRefs: rev1Refs,
          evidenceIds: [ev1],
        },
      },
      _meta: metaFor(revConv),
    })
    assert.equal(rejDraft.structuredContent.ok, true, JSON.stringify(rejDraft.structuredContent))
    const rejReview = runtime.ledger.listReviews(projectId)[0]
    const rejId = rejReview.id
    const serverFindingId = rejReview.findings[0].id
    assert.equal(rejReview.findings[0].externalId, 'f-rule-audit')
    // Submit critic agreement (substantive_dispute triggered because unit passed while ac-1 failed)
    await runtime.callTool({
      name: 'specodev_team',
      arguments: { projectId, type: 'team.scale', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c2-scale-critic', payload: { role: 'critic', count: 1, reason: 'critic' } },
      _meta: metaFor(captainConv),
    })
    const criticId = runtime.ledger.listMembers(projectId).find((m) => m.role === 'critic').id
    const criticTaskId = runtime.ledger.listTasks(projectId).find((t) => t.kind === 'critic').id
    const dispCrit = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c2-disp-crit', payload: { taskId: criticTaskId, memberId: criticId } },
      _meta: metaFor(captainConv),
    })
    bindMember(runtime, { conversationId: 'conv-c23-critic', launchBrief: dispCrit.structuredContent.result.launch.launchBrief, projectId, memberId: criticId })
    await runtime.callTool({
      name: 'specodev_review',
      arguments: { projectId, type: 'critic.submit', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c2-crit-agree', payload: { draftId: rejId, position: 'agree', findings: [], evidenceIds: [] } },
      _meta: metaFor('conv-c23-critic'),
    })
    const finRej = await runtime.callTool({
      name: 'specodev_review',
      arguments: { projectId, type: 'review.finalize', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c2-fin-rej', payload: { draftId: rejId, verdict: 'needs_revision', reason: 'violates corp-backend rule', evidenceIds: [ev1] } },
      _meta: metaFor(revConv),
    })
    assert.equal(finRej.structuredContent.ok, true, JSON.stringify(finRej.structuredContent))
    await runtime.handleStopHook({ conversationId: revConv, rawEvent: { hookEventName: 'Stop' } })
    await runtime.handleStopHook({ conversationId: 'conv-c23-critic', rawEvent: { hookEventName: 'Stop' } })

    // Wait 5ms so repair starts strictly after rejection timestamp
    await new Promise((r) => setTimeout(r, 5))

    // Linked repair task WITH addressesFindingIds: ['f-rule-audit']
    await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'c2-add-repair',
        payload: {
          id: 't-repair',
          requirementId: 'req-session',
          title: 'Add write audit per corp-backend',
          kind: 'repair',
          dependencies: ['t-impl'],
          inScope: ['src/app.js'],
          addressesFindingIds: [serverFindingId],
          acceptanceCriteria: [{ id: 'ac-1', text: '创建订单返回 201', commandIds: ['unit'] }],
          verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'] }],
        },
      },
      _meta: metaFor(captainConv),
    })
    // Register re-review tasks before repair verification so commandsDigest stays frozen on one snapshot
    await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'c2-add-rev2',
        payload: {
          id: 't-rev-2',
          requirementId: 'req-session',
          title: 'Re-review compliance',
          kind: 'review',
          dependencies: ['t-impl', 't-repair'],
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
        requestId: 'c2-add-rev3',
        payload: {
          id: 't-rev-3',
          requirementId: 'req-session',
          title: 'Final compliance re-review',
          kind: 'review',
          dependencies: ['t-impl', 't-repair'],
          verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'] }],
        },
      },
      _meta: metaFor(captainConv),
    })
    const dispRep = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c2-disp-rep', payload: { taskId: 't-repair', memberId: engineerId } },
      _meta: metaFor(captainConv),
    })
    const attRep = dispRep.structuredContent.result.attemptId
    await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.restate', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c2-rest-rep', payload: { taskId: 't-repair', attemptId: attRep, implements: 'audit', acceptance: 'ac-1 + f-rule-audit', excluded: 'none' } },
      _meta: metaFor(engConv),
    })
    // Change source so a new snapshot snap2 is captured
    writeFileSync(join(workspace, 'src', 'app.js'), 'export const version = 2\nexport const audited = true\n', 'utf8')
    const verRep = await runtime.callTool({
      name: 'specodev_verify',
      arguments: { projectId, type: 'verification.run', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c2-ver-rep', payload: { taskId: 't-repair', attemptId: attRep, snapshotId: 'snap-req', commandId: 'unit' } },
      _meta: metaFor(engConv),
    })
    const evRep = verRep.structuredContent.result.evidenceId
    const snap2 = verRep.structuredContent.result.snapshotId
    assert.notEqual(snap2, snap1)
    await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.result', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c2-done-rep', payload: { taskId: 't-repair', attemptId: attRep, status: 'completed', summary: 'fixed rule violation', evidenceIds: [evRep] } },
      _meta: metaFor(engConv),
    })
    await runtime.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })

    const dispRev2 = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c2-disp-rev2', payload: { taskId: 't-rev-2', memberId: reviewerId } },
      _meta: metaFor(captainConv),
    })
    const attRev2 = dispRev2.structuredContent.result.attemptId
    const rev2Launch = dispRev2.structuredContent.result?.launch ?? dispRev2.structuredContent.result?.invocation ?? {}
    const rev2Refs = (rev2Launch.mountedNormativeRefs ?? []).map((r) => ({ kind: r.kind, name: r.name, contentDigest: r.contentDigest }))
    const verRev2 = await runtime.callTool({
      name: 'specodev_verify',
      arguments: { projectId, type: 'verification.run', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c2-ver-rev2', payload: { taskId: 't-rev-2', attemptId: attRev2, snapshotId: snap2, commandId: 'unit' } },
      _meta: metaFor(revConv),
    })
    const evRev2 = verRev2.structuredContent.result.evidenceId
    const snap3 = verRev2.structuredContent.result.snapshotId
    assert.notEqual(snap3, snap2, 'post-handback verification must freeze fresh snapshot after repair handback')

    // Bogus resolvedFindingIds rejected
    const bogusDraft = await runtime.callTool({
      name: 'specodev_review',
      arguments: {
        projectId,
        type: 'review.draft',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'c2-draft-bogus',
        payload: {
          taskId: 't-rev-2',
          attemptId: attRev2,
          snapshotId: snap3,
          criteria: [
            { criterionId: 'ac-1', targetTaskId: 't-impl', status: 'passed', commandIds: ['unit'], evidenceIds: [evRev2], reason: 'verified impl', businessBasis: 'matches ac-1', normativeCheck: 'checked corp-backend' },
            { criterionId: 'ac-1', targetTaskId: 't-repair', status: 'passed', commandIds: ['unit'], evidenceIds: [evRev2], reason: 'verified repair', businessBasis: 'matches ac-1', normativeCheck: 'checked corp-backend' },
          ],
          findings: [],
          resolvedFindingIds: ['f-does-not-exist'],
          normativeRefs: rev2Refs,
          evidenceIds: [evRev2],
        },
      },
      _meta: metaFor(revConv),
    })
    assert.equal(bogusDraft.isError, true)
    assert.equal(bogusDraft.structuredContent.error.code, 'INVALID_INPUT')

    // Missing resolvedFindingIds for f-rule-audit -> finalize fails with FINDING_UNRESOLVED!
    const passDraft = await runtime.callTool({
      name: 'specodev_review',
      arguments: {
        projectId,
        type: 'review.draft',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'c2-draft-unclosed',
        payload: {
          taskId: 't-rev-2',
          attemptId: attRev2,
          snapshotId: snap3,
          criteria: [
            { criterionId: 'ac-1', targetTaskId: 't-impl', status: 'passed', commandIds: ['unit'], evidenceIds: [evRev2], reason: 'verified impl', businessBasis: 'matches ac-1', normativeCheck: 'checked corp-backend' },
            { criterionId: 'ac-1', targetTaskId: 't-repair', status: 'passed', commandIds: ['unit'], evidenceIds: [evRev2], reason: 'verified repair', businessBasis: 'matches ac-1', normativeCheck: 'checked corp-backend' },
          ],
          findings: [],
          resolvedFindingIds: [],
          normativeRefs: rev2Refs,
          evidenceIds: [evRev2],
        },
      },
      _meta: metaFor(revConv),
    })
    assert.equal(passDraft.structuredContent.ok, true, JSON.stringify(passDraft.structuredContent))
    const unclosedId = runtime.ledger.listReviews(projectId).find((r) => r.taskId === 't-rev-2').id
    const blockedPass = await runtime.callTool({
      name: 'specodev_review',
      arguments: { projectId, type: 'review.finalize', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c2-fin-unclosed', payload: { draftId: unclosedId, verdict: 'pass', reason: 'forgot finding', evidenceIds: [evRev2] } },
      _meta: metaFor(revConv),
    })
    assert.equal(blockedPass.isError, true)
    assert.equal(blockedPass.structuredContent.error.code, 'FINDING_UNRESOLVED')

    // Close unclosed draft as blocked, then submit proper re-review resolving f-rule-audit
    await runtime.callTool({
      name: 'specodev_review',
      arguments: { projectId, type: 'review.finalize', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c2-fin-blk', payload: { draftId: unclosedId, verdict: 'blocked', reason: 'must explicitly verify f-rule-audit', evidenceIds: [] } },
      _meta: metaFor(revConv),
    })
    await runtime.handleStopHook({ conversationId: revConv, rawEvent: { hookEventName: 'Stop' } })
    const dispRev3 = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c2-disp-rev3', payload: { taskId: 't-rev-3', memberId: reviewerId } },
      _meta: metaFor(captainConv),
    })
    const attRev3 = dispRev3.structuredContent.result.attemptId
    const rev3Launch = dispRev3.structuredContent.result?.launch ?? dispRev3.structuredContent.result?.invocation ?? {}
    const rev3Refs = (rev3Launch.mountedNormativeRefs ?? []).map((r) => ({ kind: r.kind, name: r.name, contentDigest: r.contentDigest }))
    const verRev3 = await runtime.callTool({
      name: 'specodev_verify',
      arguments: { projectId, type: 'verification.run', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c2-ver-rev3', payload: { taskId: 't-rev-3', attemptId: attRev3, snapshotId: snap3, commandId: 'unit' } },
      _meta: metaFor(revConv),
    })
    const evRev3 = verRev3.structuredContent.result.evidenceId
    const goodDraft = await runtime.callTool({
      name: 'specodev_review',
      arguments: {
        projectId,
        type: 'review.draft',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'c2-draft-good',
        payload: {
          taskId: 't-rev-3',
          attemptId: attRev3,
          snapshotId: snap3,
          criteria: [
            { criterionId: 'ac-1', targetTaskId: 't-impl', status: 'passed', commandIds: ['unit'], evidenceIds: [evRev3], reason: 'verified impl', businessBasis: 'matches ac-1', normativeCheck: 'checked corp-backend' },
            { criterionId: 'ac-1', targetTaskId: 't-repair', status: 'passed', commandIds: ['unit'], evidenceIds: [evRev3], reason: 'verified audit fix', businessBasis: 'matches ac-1', normativeCheck: 'checked corp-backend' },
          ],
          findings: [],
          resolvedFindingIds: [serverFindingId],
          normativeRefs: rev3Refs,
          evidenceIds: [evRev3],
        },
      },
      _meta: metaFor(revConv),
    })
    assert.equal(goodDraft.structuredContent.ok, true, JSON.stringify(goodDraft.structuredContent))
    const goodDraftId = runtime.ledger.listReviews(projectId).find((r) => r.taskId === 't-rev-3').id
    const finGood = await runtime.callTool({
      name: 'specodev_review',
      arguments: { projectId, type: 'review.finalize', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'c2-fin-good', payload: { draftId: goodDraftId, verdict: 'pass', reason: 'f-rule-audit verified fixed', evidenceIds: [evRev3] } },
      _meta: metaFor(revConv),
    })
    assert.equal(finGood.structuredContent.ok, true, JSON.stringify(finGood.structuredContent))
    const stopGood = await runtime.handleStopHook({ conversationId: revConv, rawEvent: { hookEventName: 'Stop' } })
    assert.ok(stopGood.archivedRequirements.length >= 1, 'Stop hook settlement must archive accepted requirement')

    // Acceptance succeeds and archive captures specVersion & normativeRefs!
    const accepted = runtime.acceptance.assertRequirementAccepted(projectId, 'req-session', snap3)
    assert.equal(accepted.specVersion, 1)
    assert.ok(accepted.resolvedFindingIds.includes(serverFindingId))
    const archivedSpec = readFileSync(stopGood.archivedRequirements[0].specFile, 'utf8')
    assert.ok(archivedSpec.includes('corp-backend'))
    assert.ok(archivedSpec.includes(corpSkill.contentDigest.slice(0, 12)))
  } finally {
    runtime.close()
    cleanup()
  }
})


test('C-review hardening: blocks reviewer command substitution, critic finding bypass, captain/deliver missing skills, stale UI traceability, and exposes finding IDs in MCP snapshots', async () => {
  const { workspace, dataDir, skillRoots, cleanup } = makeTempDirs('specodev-c-harden-')
  const runtime = createAntigravityRuntime({
    pluginRoot: agyRoot,
    dataDir,
    skillRoots,
    execCommand: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
  })
  const rootConv = 'conv-ch-root'
  const captainConv = 'conv-ch-captain'
  const engConv = 'conv-ch-eng'
  const revConv = 'conv-ch-rev'
  try {
    // 1. Missing skill in roleSkills.captain must fail closed with SKILL_MISSING
    runtime.runtimeStore.recordWorkspace({ sessionId: 'conv-ch-capmiss', workspace })
    const prepCap = await runtime.callTool({
      name: 'specodev_session',
      arguments: {
        action: 'prepare',
        expectedRevision: 0,
        requestId: 'ch-prep-capmiss',
        draft: {
          name: 'CapMiss',
          goal: 'test captain skill',
          roleSkills: { captain: ['missing-captain-skill'] },
          capabilities: ['dispatch'],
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
      },
      _meta: metaFor('conv-ch-capmiss'),
    })
    const startCap = await runtime.callTool({
      name: 'specodev_ui_start_team',
      arguments: {
        requestId: 'ch-start-capmiss',
        expectedDraftRevision: prepCap.structuredContent.draft.revision,
        draftDigest: prepCap.structuredContent.draft.digest,
        capabilities: ['dispatch'],
      },
      _meta: metaFor('conv-ch-capmiss'),
    })
    assert.equal(startCap.isError, true)
    assert.equal(startCap.structuredContent.error.code, 'SKILL_MISSING')
    // Release workspace from failed start project before bootstrapping the main project
    const failedProj = runtime.ledger.getSessionTeam('conv-ch-capmiss')
    if (failedProj) {
      await runtime.callTool({
        name: 'specodev_ui_action',
        arguments: { projectId: failedProj.id, type: 'project.stop', expectedRevision: failedProj.revision, requestId: 'ch-stop-capmiss', payload: {} },
        _meta: metaFor('conv-ch-capmiss'),
      })
    }

    const { projectId, engineerId, reviewerId } = await bootstrapTeam(runtime, { sessionId: rootConv, workspace, captainConv })

    // 2. requirement.update accepts string sourceRefs seamlessly
    const updSrc = await runtime.callTool({
      name: 'specodev_plan',
      arguments: {
        projectId,
        type: 'requirement.update',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'ch-upd-src',
        payload: { requirementId: 'req-session', reason: 'add doc ref', sourceRefs: ['doc:prd-v2'] },
      },
      _meta: metaFor(captainConv),
    })
    assert.equal(updSrc.structuredContent.ok, true, JSON.stringify(updSrc.structuredContent))

    // 3. Persistent member deliver() with \n{ in task.title still enforces SKILL_MISSING
    await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'ch-add-t1',
        payload: {
          id: 't-impl',
          requirementId: 'req-session',
          title: 'Impl task',
          kind: 'implementation',
          inScope: ['src/app.js'],
          skills: ['corp-backend'],
          verifyCommands: [{ id: 'unit', executable: 'npm', args: ['test'] }],
        },
      },
      _meta: metaFor(captainConv),
    })
    const disp1 = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'ch-disp-t1', payload: { taskId: 't-impl', memberId: engineerId } },
      _meta: metaFor(captainConv),
    })
    const att1 = disp1.structuredContent.result.attemptId
    bindMember(runtime, { conversationId: engConv, launchBrief: disp1.structuredContent.result.launch.launchBrief, projectId, memberId: engineerId })
    await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.restate', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'ch-rest-1', payload: { taskId: 't-impl', attemptId: att1, implements: 'x', acceptance: 'ac-1', excluded: 'none' } },
      _meta: metaFor(engConv),
    })
    await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.result', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'ch-done-1', payload: { taskId: 't-impl', attemptId: att1, status: 'completed', summary: 'done' } },
      _meta: metaFor(engConv),
    })
    await runtime.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })

    // Add task 2 with \n{ in title and missing skill -> deliver() MUST throw SKILL_MISSING
    await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'ch-add-t2',
        payload: {
          id: 't-newline',
          requirementId: 'req-session',
          title: 'Implement\n{tricky}',
          kind: 'implementation',
          inScope: ['src/app.js'],
          skills: ['ghost-skill'],
          verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'] }],
        },
      },
      _meta: metaFor(captainConv),
    })
    const dispNewline = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'ch-disp-nl', payload: { taskId: 't-newline', memberId: engineerId } },
      _meta: metaFor(captainConv),
    })
    assert.equal(dispNewline.isError, true)
    assert.equal(dispNewline.structuredContent.error.code, 'SKILL_MISSING')

    // 4. Reviewer inherits task-level skill corp-backend from t-impl, AND cannot substitute 'node -e 0' for t-impl's 'npm test'!
    await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'ch-add-rev',
        payload: {
          id: 't-rev',
          requirementId: 'req-session',
          title: 'Review with substituted command',
          kind: 'review',
          dependencies: ['t-impl'],
          verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'] }],
        },
      },
      _meta: metaFor(captainConv),
    })
    const dispRev = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'ch-disp-rev', payload: { taskId: 't-rev', memberId: reviewerId } },
      _meta: metaFor(captainConv),
    })
    assert.equal(dispRev.structuredContent.ok, true)
    assert.ok(dispRev.structuredContent.result.launch.launchBrief.includes('corp-backend'))
    const attRev = dispRev.structuredContent.result.attemptId
    bindMember(runtime, { conversationId: revConv, launchBrief: dispRev.structuredContent.result.launch.launchBrief, projectId, memberId: reviewerId })
    const verRev = await runtime.callTool({
      name: 'specodev_verify',
      arguments: { projectId, type: 'verification.run', expectedRevision: runtime.ledger.getProject(projectId).revision, requestId: 'ch-ver-rev', payload: { taskId: 't-rev', attemptId: attRev, snapshotId: 'snap-req', commandId: 'unit' } },
      _meta: metaFor(revConv),
    })
    const evRev = verRev.structuredContent.result.evidenceId
    const snapRev = verRev.structuredContent.result.snapshotId

    // Substituted command receipt on reviewer cannot certify requirement-level ac-1 against t-impl's 'npm test'!
    const subDraft = await runtime.callTool({
      name: 'specodev_review',
      arguments: {
        projectId,
        type: 'review.draft',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'ch-sub-draft',
        payload: {
          taskId: 't-rev',
          attemptId: attRev,
          snapshotId: snapRev,
          criteria: [{ criterionId: 'ac-1', status: 'passed', commandIds: ['unit'], evidenceIds: [evRev], reason: 'substituted check', businessBasis: 'matches ac-1', normativeCheck: 'none' }],
          findings: [],
          evidenceIds: [evRev],
        },
      },
      _meta: metaFor(revConv),
    })
    assert.equal(subDraft.isError, true)
    assert.equal(subDraft.structuredContent.error.code, 'EVIDENCE_REQUIRED')

    const revMountedRefs = (dispRev.structuredContent.result.launch.mountedNormativeRefs ?? []).map((r) => ({ kind: r.kind, name: r.name, contentDigest: r.contentDigest }))
    // 5. Submit review draft with auto-generated finding ID -> discoverable via specodev_snapshot!
    const failDraft = await runtime.callTool({
      name: 'specodev_review',
      arguments: {
        projectId,
        type: 'review.draft',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'ch-fail-draft',
        payload: {
          taskId: 't-rev',
          attemptId: attRev,
          snapshotId: snapRev,
          criteria: [{ criterionId: 'ac-1', status: 'failed', commandIds: ['unit'], evidenceIds: [], notes: 'rule fail' }],
          findings: [{ severity: 'medium', category: 'rule_violation', ruleRef: 'skill:corp-backend', problem: 'auto id finding', requiredFix: 'fix it' }],
          normativeRefs: revMountedRefs,
          evidenceIds: [],
        },
      },
      _meta: metaFor(revConv),
    })
    assert.equal(failDraft.structuredContent.ok, true)
    const snapPage = (await runtime.callTool({
      name: 'specodev_snapshot',
      arguments: { projectId, section: 'reviews', offset: 0, limit: 10 },
      _meta: metaFor(captainConv),
    })).structuredContent
    assert.equal(snapPage.items[0].findings.length, 1)
    assert.ok(snapPage.items[0].findings[0].id.length > 0)
    assert.equal(snapPage.items[0].findings[0].ruleRef, 'skill:corp-backend')

    // 6. buildSddTraceability does NOT mark ac-1 accepted from stale specVersion 1 review when requirement is v2
    const trace = buildSddTraceability({
      requirements: [{ id: 'r1', specVersion: 2, acceptanceCriteria: [{ id: 'ac-1', text: 'v2 rule' }] }],
      tasks: [{ id: 't1', requirementId: 'r1', title: 'Impl', kind: 'implementation', state: 'completed', inScope: ['src/app.js'] }],
      evidence: [{ id: 'ev1', taskId: 't1', status: 'passed' }],
      reviews: [{ id: 'rev1', requirementId: 'r1', state: 'final', verdict: 'pass', specVersion: 1, criteria: [{ criterionId: 'ac-1', status: 'passed', evidenceIds: ['ev1'] }] }],
    })
    assert.notEqual(trace.criteriaCards[0].status, 'accepted')
  } finally {
    runtime.close()
    cleanup()
  }
})
