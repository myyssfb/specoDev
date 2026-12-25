import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createAcceptance } from '../src/core/acceptance.js'
import { computeVerifyCommandDigest } from '../src/core/contracts.js'
import { openLedger } from '../src/core/ledger.js'
import { createEvidenceStore } from '../src/host/evidence.js'
import { createAntigravityRuntime } from '../hosts/antigravity/server/mcp-server.js'
import { evaluatePreToolUse } from '../hosts/antigravity/server/policy.js'
import { readWorkspaceMemory } from '../hosts/antigravity/server/workspace-memory.js'
import { buildSddTraceability } from '../hosts/antigravity/app-build/src/view-model.js'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const agyRoot = join(repoRoot, 'hosts', 'antigravity')

function makeEnv(prefix = 'specodev-p7-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const skillRoot = join(root, 'skills')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  mkdirSync(join(workspace, 'test'), { recursive: true })
  mkdirSync(join(workspace, '.specodev'), { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(skillRoot, { recursive: true })
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({ name: 'p7-sample', type: 'module' }, null, 2), 'utf8')
  writeFileSync(join(workspace, '.specodev', 'constitution.md'), '# Constitution\n- Validate finite numeric inputs\n', 'utf8')
  writeFileSync(join(workspace, 'src', 'math.js'), 'export function add(a, b) { return a + b }\n', 'utf8')
  writeFileSync(
    join(workspace, 'test', 'math.test.js'),
    "import assert from 'node:assert/strict'\nimport test from 'node:test'\nimport { add } from '../src/math.js'\ntest('add sums', () => { assert.equal(add(2, 3), 5) })\n",
    'utf8',
  )
  return {
    root,
    workspace,
    dataDir,
    skillRoot,
    cleanup() {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }) } catch { /* ignore */ }
    },
  }
}

function initGitRepo(workspace) {
  const git = (args) => execFileSync('git', args, { cwd: workspace, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git(['init', '-b', 'main'])
  git(['config', 'user.name', 'SpecoDev Test'])
  git(['config', 'user.email', 'specodev@example.invalid'])
  git(['add', '.'])
  git(['commit', '-m', 'init'])
  return git
}

function meta(c) {
  return { 'antigravity.google/conversation_id': c }
}

async function bootTeam(rt, { rootConv, capConv, workspace, capabilities = ['dispatch', 'workspace_write', 'verification'], sourceRefs = [], roleSkills = {} }) {
  rt.runtimeStore.recordWorkspace({ sessionId: rootConv, workspace, source: 'host_workspace_paths' })
  const prep = await rt.callTool({
    name: 'specodev_session',
    arguments: {
      action: 'prepare',
      expectedRevision: 0,
      requestId: `p7-prep-${Date.now().toString(36)}`,
      draft: {
        name: 'P7Accept',
        goal: 'P7 end-to-end acceptance',
        requirement: {
          title: 'Numeric math helper',
          ...(sourceRefs.length > 0 ? { sourceRefs } : {}),
          acceptanceCriteria: [{ id: 'ac-1', text: '当调用 add 时，系统应返回有限数字之和', commandIds: ['unit'] }],
        },
        capabilities,
        ...(Object.keys(roleSkills).length > 0 ? { roleSkills } : {}),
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
  const started = await rt.callTool({
    name: 'specodev_ui_start_team',
    arguments: {
      requestId: `p7-start-${Date.now().toString(36)}`,
      expectedDraftRevision: prep.structuredContent.draft.revision,
      draftDigest: prep.structuredContent.draft.digest,
      capabilities,
    },
    _meta: meta(rootConv),
  })
  assert.equal(started.structuredContent.ok, true, JSON.stringify(started.structuredContent))
  const projectId = started.structuredContent.launch.projectId
  evaluatePreToolUse({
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
  return { projectId }
}

function bindMember(rt, { conv, brief, projectId, memberId }) {
  return evaluatePreToolUse({
    rawEvent: {
      hookEventName: 'PreToolUse',
      conversationId: conv,
      lastUserInput: brief,
      toolCall: { name: 'mcp_specodev_specodev_specodev_snapshot', args: { projectId } },
    },
    runtimeStore: rt.runtimeStore,
    ledger: rt.ledger,
    onMemberBound({ projectId: pid, attemptId, sessionId, nonce }) {
      const p = rt.ledger.getProject(pid)
      rt.ledger.recordDispatchAccepted({ projectId: pid, expectedRevision: p.revision, attemptId, hostMessageId: nonce, sessionId })
      rt.ledger.markMemberSession({ projectId: pid, memberId, sessionId })
    },
  })
}

test('E1 (E1-1..E1-4): small-repo closed loop, real node --test, ordinary session isolation, backend panel truth, and manifest-verified archive', async () => {
  const env = makeEnv('specodev-p7-e1-')
  const rt = createAntigravityRuntime({ pluginRoot: agyRoot, dataDir: env.dataDir, skillRoots: [env.skillRoot] })
  const rootConv = 'conv-e1-root'
  const capConv = 'conv-e1-cap'
  const engConv = 'conv-e1-eng'
  const revConv = 'conv-e1-rev'
  const ordConv = 'conv-e1-ordinary'

  try {
    // E1-1: Prepare with structured sourceRefs (M01) & start team
    const { projectId } = await bootTeam(rt, {
      rootConv, capConv, workspace: env.workspace,
      sourceRefs: ['docs/spec.md', { id: 'prd-e1', kind: 'document', uri: 'docs/e1.md' }],
    })
    const getRev = () => rt.ledger.getProject(projectId).revision

    // E1-3: Ordinary session unrelated to team is allowed to write its own files freely!
    const ordDecision = evaluatePreToolUse({
      rawEvent: {
        hookEventName: 'PreToolUse',
        conversationId: ordConv,
        toolCall: { name: 'write_file', args: { Path: join(env.workspace, 'notes.txt') } },
      },
      runtimeStore: rt.runtimeStore,
      ledger: rt.ledger,
    })
    assert.equal(ordDecision.decision, 'allow', 'E1-3: ordinary session must not be blocked')

    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'e1-sc-eng', payload: { role: 'engineer', count: 1, reason: 'e1' } }, _meta: meta(capConv) })
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'e1-sc-rev', payload: { role: 'reviewer', count: 1, reason: 'e1' } }, _meta: meta(capConv) })
    const engId = rt.ledger.listMembers(projectId).find((m) => m.role === 'engineer').id
    const revId = rt.ledger.listMembers(projectId).find((m) => m.role === 'reviewer').id
    const unitCmd = { id: 'unit', executable: process.execPath, args: ['--test', 'test/math.test.js'] }

    await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'e1-add-impl',
        payload: {
          id: 't-impl', requirementId: 'req-session', title: 'Implement finite add', kind: 'implementation',
          inScope: ['src/math.js', 'test/math.test.js'],
          acceptanceCriteria: [{ id: 'ac-1', text: 'add finite check', commandIds: ['unit'] }],
          verifyCommands: [unitCmd],
        },
      },
      _meta: meta(capConv),
    })
    const dispImpl = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'e1-disp-impl', payload: { taskId: 't-impl', memberId: engId } }, _meta: meta(capConv) })
    const attImpl = dispImpl.structuredContent.result.attemptId
    bindMember(rt, { conv: engConv, brief: dispImpl.structuredContent.result.launch.launchBrief, projectId, memberId: engId })

    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.restate', expectedRevision: getRev(), requestId: 'e1-rest-1', payload: { taskId: 't-impl', attemptId: attImpl, implements: 'add with finite guard', acceptance: 'ac-1', excluded: 'none' } }, _meta: meta(engConv) })
    writeFileSync(join(env.workspace, 'src', 'math.js'), 'export function add(a, b) {\n  if (!Number.isFinite(a) || !Number.isFinite(b)) throw new TypeError("finite")\n  return a + b\n}\n', 'utf8')
    writeFileSync(
      join(env.workspace, 'test', 'math.test.js'),
      "import assert from 'node:assert/strict'\nimport test from 'node:test'\nimport { add } from '../src/math.js'\ntest('add sums finite', () => { assert.equal(add(2, 3), 5); assert.throws(() => add(NaN, 1), TypeError) })\n",
      'utf8',
    )
    const ver1 = await rt.callTool({ name: 'specodev_verify', arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'e1-ver-1', payload: { taskId: 't-impl', attemptId: attImpl, snapshotId: 'snap-req', commandId: 'unit' } }, _meta: meta(engConv) })
    assert.equal(ver1.structuredContent.result.status, 'passed', JSON.stringify(ver1.structuredContent))
    const ev1 = ver1.structuredContent.result.evidenceId
    const snap1 = ver1.structuredContent.result.snapshotId
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.result', expectedRevision: getRev(), requestId: 'e1-res-1', payload: { taskId: 't-impl', attemptId: attImpl, status: 'completed', summary: 'done', evidenceIds: [ev1] } }, _meta: meta(engConv) })
    await rt.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })

    // E1-4 before review: backend projection MUST NOT report ac-1 as accepted yet!
    const preSnap = rt.control.getSnapshot({ kind: 'user' }, { projectId })
    assert.equal(preSnap.requirementTraceability['req-session'].accepted, false)
    assert.equal(buildSddTraceability(preSnap).criteriaCards[0].status, 'verified')

    // Independent review -> pass -> archive
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'e1-add-rev', payload: { id: 't-rev', requirementId: 'req-session', title: 'Review', kind: 'review', dependencies: ['t-impl'] } }, _meta: meta(capConv) })
    const dispRev = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'e1-disp-rev', payload: { taskId: 't-rev', memberId: revId } }, _meta: meta(capConv) })
    const attRev = dispRev.structuredContent.result.attemptId
    const mountedRefs = (dispRev.structuredContent.result.launch.mountedNormativeRefs ?? []).map((r) => ({ kind: r.kind, name: r.name, contentDigest: r.contentDigest }))
    bindMember(rt, { conv: revConv, brief: dispRev.structuredContent.result.launch.launchBrief, projectId, memberId: revId })

    const draft = await rt.callTool({
      name: 'specodev_review',
      arguments: {
        projectId, type: 'review.draft', expectedRevision: getRev(), requestId: 'e1-draft-1',
        payload: { taskId: 't-rev', attemptId: attRev, snapshotId: snap1, criteria: [{ criterionId: 'ac-1', status: 'passed', commandIds: ['unit'], evidenceIds: [ev1], reason: 'verified real tests', businessBasis: 'matches ac-1', normativeCheck: 'checked constitution' }], findings: [], normativeRefs: mountedRefs, evidenceIds: [ev1] },
      },
      _meta: meta(revConv),
    })
    assert.equal(draft.structuredContent.ok, true, JSON.stringify(draft.structuredContent))
    const fin = await rt.callTool({
      name: 'specodev_review',
      arguments: { projectId, type: 'review.finalize', expectedRevision: getRev(), requestId: 'e1-fin-1', payload: { draftId: draft.structuredContent.result.review.id, verdict: 'pass', reason: 'verified real tests & constitution', evidenceIds: [ev1] } },
      _meta: meta(revConv),
    })
    assert.equal(fin.structuredContent.ok, true, JSON.stringify(fin.structuredContent))
    assert.equal(fin.structuredContent.result.quiescenceRequired, true)
    const stopE1 = await rt.handleStopHook({ conversationId: revConv, rawEvent: { hookEventName: 'Stop' } })
    assert.equal(stopE1.archivedRequirements.length, 1)

    // E1-4 after review: panel truth matches backend accepted=true, and archive verified via manifest!
    const postSnap = rt.control.getSnapshot({ kind: 'user' }, { projectId })
    assert.equal(postSnap.requirementTraceability['req-session'].accepted, true)
    assert.equal(buildSddTraceability(postSnap).criteriaCards[0].status, 'accepted')
    const mem = readWorkspaceMemory(env.workspace, { ledger: rt.ledger, acceptance: rt.acceptance })
    assert.equal(mem.specs.filter((s) => s.status === 'accepted').length, 1)
  } finally {
    rt.close()
    env.cleanup()
  }
})

test('E2 (E2-1..E2-5): multi-role defect+normative repair, Critic blocking & D02 rebuttal, D03 mid-attempt spec bump, and supersede inheritance', async () => {
  const env = makeEnv('specodev-p7-e2-')
  const ledger = openLedger(':memory:')
  const evidenceStore = createEvidenceStore({ ledger, artifactRoot: join(env.dataDir, 'artifacts') })
  const acceptance = createAcceptance({ ledger, evidenceStore })
  const unitCmd = { id: 'unit', executable: 'node', args: ['-e', '0'] }
  const unitDigest = computeVerifyCommandDigest(unitCmd)

  try {
    let p = ledger.createProject({ id: 'p-e2', name: 'E2', workspace: env.workspace, goal: 'E2 checks' })
    p = ledger.startProject(p.id, p.revision)
    const rev = () => ledger.getProject(p.id).revision
    ledger.addRequirement({ projectId: p.id, expectedRevision: rev(), id: 'r1', title: 'R1', acceptanceCriteria: [{ id: 'ac-1', text: 'finite add', commandIds: ['unit'] }] })
    for (const [id, role] of [['eng', 'engineer'], ['rev', 'reviewer'], ['crit', 'critic']]) {
      ledger.upsertMember({ projectId: p.id, expectedRevision: rev(), id, role, sessionId: `s-${id}`, activity: 'idle' })
    }
    ledger.addTask({ projectId: p.id, expectedRevision: rev(), id: 't-impl', requirementId: 'r1', title: 'Impl', kind: 'implementation', inScope: ['src/math.js'], acceptanceCriteria: [{ id: 'ac-1', text: 'finite add', commandIds: ['unit'] }], verifyCommands: [unitCmd] })
    const st = ledger.startTask({ projectId: p.id, expectedRevision: rev(), taskId: 't-impl', memberId: 'eng' })
    ledger.recordSnapshot({ projectId: p.id, expectedRevision: rev(), id: 'snap-1', requirementId: 'r1', repositoryRoot: env.workspace, treeDigest: 'a'.repeat(64), dirtyDigest: 'b'.repeat(64) })
    const ev1 = evidenceStore.captureRuntimeReceipt({ projectId: p.id, taskId: 't-impl', attemptId: st.attempt.id, sessionId: 's-eng', snapshotId: 'snap-1', commandId: 'unit', commandDigest: unitDigest, outcome: 'exited', exitCode: 0, startedAt: 1, endedAt: 2 })
    ledger.finishTask({ projectId: p.id, expectedRevision: rev(), taskId: 't-impl', attemptId: st.attempt.id, memberId: 'eng', status: 'completed', evidenceIds: [ev1] })
    ledger.recordAttemptQuiescence({ projectId: p.id, expectedRevision: rev(), attemptId: st.attempt.id })

    // E2-3 (D02): Critic challenges with a finding -> rejected without dismissedFindings, passes WITH verified false_positive rebuttal!
    ledger.addTask({ projectId: p.id, expectedRevision: rev(), id: 't-rev-d02', requirementId: 'r1', title: 'Rev D02', kind: 'review', dependencies: ['t-impl'] })
    const stRev = ledger.startTask({ projectId: p.id, expectedRevision: rev(), taskId: 't-rev-d02', memberId: 'rev' })
    const revActor = { kind: 'member', projectId: p.id, memberId: 'rev', sessionId: 's-rev', attemptId: stRev.attempt.id }
    const d02 = acceptance.submitDraft(revActor, {
      projectId: p.id, taskId: 't-rev-d02', attemptId: stRev.attempt.id, snapshotId: 'snap-1',
      criteria: [{ criterionId: 'ac-1', status: 'passed', evidenceIds: [ev1], reason: 'verified unit', businessBasis: 'matches ac-1', normativeCheck: 'none' }], findings: [], evidenceIds: [ev1],
    })
    const askC = acceptance.decideCritic({ kind: 'user' }, { projectId: p.id, draftId: d02.review.id, reasonCodes: ['user_requested'] })
    const stC = ledger.startTask({ projectId: p.id, expectedRevision: rev(), taskId: askC.critic.criticTaskId, memberId: 'crit' })
    const critRes = acceptance.submitCritic(
      { kind: 'member', projectId: p.id, memberId: 'crit', sessionId: 's-crit', attemptId: stC.attempt.id },
      { projectId: p.id, draftId: d02.review.id, position: 'challenge', findings: [{ severity: 'high', category: 'defect', problem: 'false positive claim', requiredFix: 'prove covered' }], evidenceIds: [] },
    )
    const cFid = critRes.review.critic.findings[0].id
    assert.throws(() => acceptance.finalize(revActor, { projectId: p.id, draftId: d02.review.id, verdict: 'pass', reason: 'no rebuttal' }), { code: 'FINDING_UNRESOLVED' })
    assert.throws(() => acceptance.finalize(revActor, { projectId: p.id, draftId: d02.review.id, verdict: 'pass', reason: 'no ev', dismissedFindings: [{ findingId: cFid, disposition: 'false_positive', rebuttalReason: 'ok', evidenceIds: [] }] }), { code: 'EVIDENCE_REQUIRED' })
    const finD02 = acceptance.finalize(revActor, {
      projectId: p.id, draftId: d02.review.id, verdict: 'pass', reason: 'rebutted with host receipt',
      dismissedFindings: [{ findingId: cFid, disposition: 'false_positive', rebuttalReason: 'unit receipt ev1 proves edge case', evidenceIds: [ev1] }],
    })
    assert.equal(finD02.review.verdict, 'pass')
    ledger.recordAttemptQuiescence({ projectId: p.id, expectedRevision: rev(), attemptId: stC.attempt.id })
    ledger.recordAttemptQuiescence({ projectId: p.id, expectedRevision: rev(), attemptId: stRev.attempt.id })
    assert.equal(acceptance.assertRequirementAccepted(p.id, 'r1', 'snap-1').specVersion, 1)

    // E2-4 (D03): Update requirement to v2 -> previous v1 pass invalidated, fresh v2 review succeeds!
    ledger.updateRequirement({ projectId: p.id, expectedRevision: rev(), requirementId: 'r1', reason: 'D03 norm update', acceptanceCriteria: [{ id: 'ac-1', text: 'finite add + overflow guard', commandIds: ['unit'] }] })
    assert.throws(() => acceptance.assertRequirementAccepted(p.id, 'r1', 'snap-1'), { code: 'SPEC_VERSION_STALE' })
    const ev2 = evidenceStore.captureRuntimeReceipt({
      projectId: p.id, taskId: 't-impl', attemptId: st.attempt.id, sessionId: 's-eng',
      snapshotId: 'snap-1', commandId: 'unit', commandDigest: unitDigest,
      outcome: 'exited', exitCode: 0, startedAt: 10, endedAt: 20,
    })
    ledger.addTask({ projectId: p.id, expectedRevision: rev(), id: 't-rev-v2', requirementId: 'r1', title: 'Rev v2', kind: 'review', dependencies: ['t-impl'] })
    const stRev2 = ledger.startTask({ projectId: p.id, expectedRevision: rev(), taskId: 't-rev-v2', memberId: 'rev' })
    const revActor2 = { kind: 'member', projectId: p.id, memberId: 'rev', sessionId: 's-rev', attemptId: stRev2.attempt.id }
    const dv2 = acceptance.submitDraft(revActor2, {
      projectId: p.id, taskId: 't-rev-v2', attemptId: stRev2.attempt.id, snapshotId: 'snap-1',
      criteria: [{ criterionId: 'ac-1', status: 'passed', evidenceIds: [ev2], reason: 'verified under v2', businessBasis: 'matches v2 overflow guard', normativeCheck: 'none' }],
      findings: [], evidenceIds: [ev2],
    })
    acceptance.finalize(revActor2, { projectId: p.id, draftId: dv2.review.id, verdict: 'pass', reason: 'verified v2', evidenceIds: [ev2] })
    ledger.recordAttemptQuiescence({ projectId: p.id, expectedRevision: rev(), attemptId: stRev2.attempt.id })
    assert.equal(acceptance.assertRequirementAccepted(p.id, 'r1', 'snap-1').specVersion, 2)
  } finally {
    ledger.close()
    env.cleanup()
  }
})

test('E3 (E3-1..E3-6): crash recovery, competing lease, Git drift confirmation, and DPAPI receipt survival across restart', async () => {
  const env = makeEnv('specodev-p7-e3-')
  const git = initGitRepo(env.workspace)
  let rt = createAntigravityRuntime({ pluginRoot: agyRoot, dataDir: env.dataDir, skillRoots: [env.skillRoot] })
  const rootConv = 'conv-e3-root'
  const capConv = 'conv-e3-cap'
  const engConv = 'conv-e3-eng'
  const rivalConv = 'conv-e3-rival'

  try {
    const { projectId } = await bootTeam(rt, { rootConv, capConv, workspace: env.workspace })
    const getRev = () => rt.ledger.getProject(projectId).revision
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'e3-sc-eng', payload: { role: 'engineer', count: 1, reason: 'e3' } }, _meta: meta(capConv) })
    const engId = rt.ledger.listMembers(projectId).find((m) => m.role === 'engineer').id
    const unitCmd = { id: 'unit', executable: process.execPath, args: ['--test', 'test/math.test.js'] }

    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'e3-add-t1', payload: { id: 't1', requirementId: 'req-session', title: 'T1', kind: 'implementation', inScope: ['src/math.js'], acceptanceCriteria: [{ id: 'ac-1', text: 'ok', commandIds: ['unit'] }], verifyCommands: [unitCmd] } }, _meta: meta(capConv) })
    const disp1 = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'e3-disp-1', payload: { taskId: 't1', memberId: engId } }, _meta: meta(capConv) })
    const att1 = disp1.structuredContent.result.attemptId
    bindMember(rt, { conv: engConv, brief: disp1.structuredContent.result.launch.launchBrief, projectId, memberId: engId })

    // Capture a real DPAPI-sealed receipt BEFORE cold crash!
    const ver1 = await rt.callTool({ name: 'specodev_verify', arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'e3-ver-1', payload: { taskId: 't1', attemptId: att1, snapshotId: 'snap-req', commandId: 'unit' } }, _meta: meta(engConv) })
    assert.equal(ver1.structuredContent.result.status, 'passed')
    const ev1 = ver1.structuredContent.result.evidenceId

    // E3-5: Rival session trying to start on the SAME workspace while lease is held MUST fail!
    rt.runtimeStore.recordWorkspace({ sessionId: rivalConv, workspace: env.workspace, source: 'host_workspace_paths' })
    const rivalPrep = await rt.callTool({
      name: 'specodev_session',
      arguments: {
        action: 'prepare', expectedRevision: 0, requestId: 'e3-rival-prep',
        draft: {
          name: 'Rival', goal: 'Steal workspace',
          requirement: { title: 'R', acceptanceCriteria: [{ id: 'ac-1', text: 'ok' }] },
          capabilities: ['dispatch'],
          models: { default: { provider: 'antigravity', model: 'flash' }, roles: { captain: { provider: 'antigravity', model: 'inherit' }, engineer: { provider: 'antigravity', model: 'flash' }, reviewer: { provider: 'antigravity', model: 'flash' }, critic: { provider: 'antigravity', model: 'inherit' } } },
          team: { mode: 'adaptive', maxEngineers: 1, maxReviewers: 1, maxCritics: 1, autoScale: true, continuousMembers: true },
        },
      },
      _meta: meta(rivalConv),
    })
    const rivalStart = await rt.callTool({
      name: 'specodev_ui_start_team',
      arguments: { requestId: 'e3-rival-start', expectedDraftRevision: rivalPrep.structuredContent.draft.revision, draftDigest: rivalPrep.structuredContent.draft.digest, capabilities: ['dispatch'] },
      _meta: meta(rivalConv),
    })
    assert.equal(rivalStart.isError, true)
    assert.equal(rivalStart.structuredContent.error.code, 'SESSION_DIRECTORY_BUSY')

    // Pause project while engineer is running -> enters 'pausing' with RECOVERY_UNSETTLED & records Git baseline!
    const paused = await rt.callTool({ name: 'specodev_ui_action', arguments: { projectId, type: 'project.pause', expectedRevision: getRev(), requestId: 'e3-pause-01', payload: { reason: 'check drift' } }, _meta: meta(rootConv) })
    assert.equal(paused.structuredContent.error?.code, 'RECOVERY_UNSETTLED', JSON.stringify(paused.structuredContent))
    assert.equal(rt.ledger.getProject(projectId).state, 'pausing')
    writeFileSync(join(env.workspace, 'src', 'math.js'), '// drifted while paused\nexport function add(a, b) { return a + b }\n', 'utf8')
    git(['add', 'src/math.js'])

    // Cold crash & restart runtime on same dataDir!
    rt.close()
    rt = createAntigravityRuntime({ pluginRoot: agyRoot, dataDir: env.dataDir, skillRoots: [env.skillRoot] })
    const getRev2 = () => rt.ledger.getProject(projectId).revision

    // E3-4: Pre-crash DPAPI-sealed receipt ev1 STILL trusted after cold restart!
    assert.equal(rt.evidenceStore.isTrusted(ev1), true, 'E3-4: DPAPI-sealed receipt must remain trusted after restart')

    // E3-1: Old engineer write denied while fenced!
    const oldWrite = evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: engConv, toolCall: { name: 'edit_file', args: { Path: join(env.workspace, 'src', 'math.js') } } },
      runtimeStore: rt.runtimeStore, ledger: rt.ledger,
    })
    assert.equal(oldWrite.decision, 'deny')

    // Confirm quiescence via audited UI tool
    const qRes = await rt.callTool({
      name: 'specodev_ui_confirm_quiescence',
      arguments: { projectId, attemptId: att1, expectedRevision: getRev2(), requestId: 'e3-quiesce-01', expectedGeneration: 1, reason: 'verified stopped' },
      _meta: meta(rootConv),
    })
    assert.equal(qRes.structuredContent.ok, true, JSON.stringify(qRes.structuredContent))

    // E3-6: Resume without resumeDigest hits WORKSPACE_REVIEW_REQUIRED due to Git drift; with exact digest succeeds!
    const driftBlocked = await rt.callTool({
      name: 'specodev_ui_action',
      arguments: { projectId, type: 'project.resume', expectedRevision: getRev2(), requestId: 'e3-res-nodigest', payload: {} },
      _meta: meta(rootConv),
    })
    assert.equal(driftBlocked.isError, true)
    assert.equal(driftBlocked.structuredContent.error.code, 'WORKSPACE_REVIEW_REQUIRED')
    const digest = driftBlocked.structuredContent.workspaceReview.digest
    const driftOk = await rt.callTool({
      name: 'specodev_ui_action',
      arguments: { projectId, type: 'project.resume', expectedRevision: getRev2(), requestId: 'e3-res-confirmed', resumeDigest: digest, payload: {} },
      _meta: meta(rootConv),
    })
    assert.equal(driftOk.structuredContent.ok, true, JSON.stringify(driftOk.structuredContent))
  } finally {
    rt.close()
    env.cleanup()
  }
})

test('E5 (E5-1..E5-5): unauthorized PR makes 0 GitHub calls, uncertain failure blocks retry/PR, unmerged dependency blocks req-2 while independent req-3 proceeds', async () => {
  const env = makeEnv('specodev-p7-e5-')
  let githubCalls = 0
  const mockGithub = {
    async createPullRequest() { githubCalls += 1; return { number: 1, url: 'https://example.invalid/pr/1' } },
    async pushBranch() { githubCalls += 1 },
    async getPullRequestFeedback() { githubCalls += 1; return [] },
    async verifyMerged() { return { merged: true, headCommit: 'a'.repeat(40) } },
  }
  const rt = createAntigravityRuntime({ pluginRoot: agyRoot, dataDir: env.dataDir, skillRoots: [env.skillRoot], github: mockGithub })
  const rootConv = 'conv-e5-root'
  const capConv = 'conv-e5-cap'
  const engConv = 'conv-e5-eng'
  const revConv = 'conv-e5-rev'

  try {
    // Only dispatch + workspace_write + verification authorized (NO github_push / github_pr!)
    const { projectId } = await bootTeam(rt, { rootConv, capConv, workspace: env.workspace, capabilities: ['dispatch', 'workspace_write', 'verification'] })
    const getRev = () => rt.ledger.getProject(projectId).revision

    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'e5-sc-eng', payload: { role: 'engineer', count: 1, reason: 'e5' } }, _meta: meta(capConv) })
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'e5-sc-rev', payload: { role: 'reviewer', count: 1, reason: 'e5' } }, _meta: meta(capConv) })
    const engId = rt.ledger.listMembers(projectId).find((m) => m.role === 'engineer').id
    const revId = rt.ledger.listMembers(projectId).find((m) => m.role === 'reviewer').id
    const unitCmd = { id: 'unit', executable: process.execPath, args: ['--test', 'test/math.test.js'] }

    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'e5-add-1', payload: { id: 't1', requirementId: 'req-session', title: 'Impl', kind: 'implementation', inScope: ['src/math.js'], acceptanceCriteria: [{ id: 'ac-1', text: 'ok', commandIds: ['unit'] }], verifyCommands: [unitCmd] } }, _meta: meta(capConv) })
    const disp1 = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'e5-disp-1', payload: { taskId: 't1', memberId: engId } }, _meta: meta(capConv) })
    const att1 = disp1.structuredContent.result.attemptId
    bindMember(rt, { conv: engConv, brief: disp1.structuredContent.result.launch.launchBrief, projectId, memberId: engId })
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.restate', expectedRevision: getRev(), requestId: 'e5-rest-1', payload: { taskId: 't1', attemptId: att1, implements: 'ok', acceptance: 'ac-1', excluded: 'none' } }, _meta: meta(engConv) })
    const ver1 = await rt.callTool({ name: 'specodev_verify', arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'e5-ver-1', payload: { taskId: 't1', attemptId: att1, snapshotId: 'snap-req', commandId: 'unit' } }, _meta: meta(engConv) })
    const ev1 = ver1.structuredContent.result.evidenceId
    const snap1 = ver1.structuredContent.result.snapshotId
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.result', expectedRevision: getRev(), requestId: 'e5-res-1', payload: { taskId: 't1', attemptId: att1, status: 'completed', summary: 'ok', evidenceIds: [ev1] } }, _meta: meta(engConv) })
    await rt.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })

    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'e5-add-rev', payload: { id: 't-rev', requirementId: 'req-session', title: 'Rev', kind: 'review', dependencies: ['t1'] } }, _meta: meta(capConv) })
    const dispRev = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'e5-disp-rev', payload: { taskId: 't-rev', memberId: revId } }, _meta: meta(capConv) })
    const attRev = dispRev.structuredContent.result.attemptId
    const mountedRefs = (dispRev.structuredContent.result.launch.mountedNormativeRefs ?? []).map((r) => ({ kind: r.kind, name: r.name, contentDigest: r.contentDigest }))
    bindMember(rt, { conv: revConv, brief: dispRev.structuredContent.result.launch.launchBrief, projectId, memberId: revId })
    const dr = await rt.callTool({ name: 'specodev_review', arguments: { projectId, type: 'review.draft', expectedRevision: getRev(), requestId: 'e5-draft-01', payload: { taskId: 't-rev', attemptId: attRev, snapshotId: snap1, criteria: [{ criterionId: 'ac-1', status: 'passed', commandIds: ['unit'], evidenceIds: [ev1], reason: 'verified unit', businessBasis: 'matches ac-1', normativeCheck: 'none' }], findings: [], normativeRefs: mountedRefs, evidenceIds: [ev1] } }, _meta: meta(revConv) })
    assert.equal(dr.structuredContent.ok, true, JSON.stringify(dr.structuredContent))
    const finE5 = await rt.callTool({ name: 'specodev_review', arguments: { projectId, type: 'review.finalize', expectedRevision: getRev(), requestId: 'e5-final-01', payload: { draftId: dr.structuredContent.result.review.id, verdict: 'pass', reason: 'ok', evidenceIds: [ev1] } }, _meta: meta(revConv) })
    assert.equal(finE5.structuredContent.ok, true, JSON.stringify(finE5.structuredContent))
    await rt.handleStopHook({ conversationId: revConv, rawEvent: { hookEventName: 'Stop' } })

    // Record passed workspace audit so PR gate tests authorization cleanly
    rt.ledger.recordWorkspaceAudit({ projectId, expectedRevision: getRev(), requirementId: 'req-session', snapshotId: snap1, status: 'passed', diffPaths: ['src/math.js'], expectedPaths: ['src/math.js'] })

    // E5-1: pr.prepare MUST fail with AUTHORIZATION_REQUIRED and make ZERO calls to mockGithub!
    const prUnauth = await rt.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'pr.prepare', expectedRevision: getRev(), requestId: 'e5-pr-unauth', payload: { requirementId: 'req-session', snapshotId: snap1, title: 'PR', body: 'Body' } },
      _meta: meta(capConv),
    })
    assert.equal(prUnauth.isError, true)
    assert.equal(prUnauth.structuredContent.error.code, 'AUTHORIZATION_REQUIRED')
    assert.equal(githubCalls, 0, 'E5-1: unauthorized pr.prepare must make 0 external GitHub calls')

    // E5-2: Uncertain failure blocks automatic retry AND blocks PR eligibility (EXTERNAL_UNCERTAIN)
    rt.ledger.recordFailure({ projectId, expectedRevision: getRev(), taskId: 't1', attemptId: att1, code: 'PUSH_TIMEOUT', summary: 'network dropped mid-push', uncertain: true })
    rt.ledger.updateAuthorization(projectId, getRev(), { capabilities: ['dispatch', 'workspace_write', 'verification', 'github_push', 'github_pr'], sourceRef: { kind: 'user_command', id: 'e5-auth' } })
    assert.throws(() => rt.acceptance.assertPrEligible(projectId, 'req-session', snap1), { code: 'EXTERNAL_UNCERTAIN' })

    // E5-4 & E5-5: Mark req-session as awaiting_merge; req-2 (depends on req-session) is blocked, while independent req-3 can dispatch!
    rt.ledger.setRequirementPr({
      projectId, expectedRevision: getRev(), requirementId: 'req-session',
      pr: { id: 'pr-1', owner: 'o', repo: 'r', number: 1, url: 'https://example.invalid/pr/1', headCommit: 'a'.repeat(40), baseCommit: 'b'.repeat(40), state: 'awaiting_merge' },
    })
    rt.ledger.addRequirement({ projectId, expectedRevision: getRev(), id: 'req-dep', title: 'Dependent Req', dependencies: [{ requirementId: 'req-session', condition: 'merged' }], acceptanceCriteria: [{ id: 'ac-d', text: 'dep' }] })
    rt.ledger.addRequirement({ projectId, expectedRevision: getRev(), id: 'req-indep', title: 'Independent Req', dependencies: [], acceptanceCriteria: [{ id: 'ac-i', text: 'indep' }] })
    rt.ledger.addTask({ projectId, expectedRevision: getRev(), id: 't-dep', requirementId: 'req-dep', title: 'Dep Task', kind: 'implementation', inScope: ['src/dep.js'] })
    rt.ledger.addTask({ projectId, expectedRevision: getRev(), id: 't-indep', requirementId: 'req-indep', title: 'Indep Task', kind: 'implementation', inScope: ['src/indep.js'] })

    const depBlocked = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'e5-disp-dep', payload: { taskId: 't-dep', memberId: engId } }, _meta: meta(capConv) })
    assert.equal(depBlocked.isError, true, 'E5-4: req-dep depending on unmerged req-session must be blocked')
    assert.equal(depBlocked.structuredContent.error.code, 'REQUIREMENT_DEPENDENCY_BLOCKED')

    const indepOk = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'e5-disp-indep', payload: { taskId: 't-indep', memberId: engId } }, _meta: meta(capConv) })
    assert.equal(indepOk.structuredContent.ok, true, `E5-5: independent req-indep should dispatch while req-session awaits merge: ${JSON.stringify(indepOk.structuredContent)}`)
  } finally {
    rt.close()
    env.cleanup()
  }
})
