import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createAcceptance } from '../src/core/acceptance.js'
import { computeVerifyCommandDigest, sha256, stableStringify } from '../src/core/contracts.js'
import { openLedger } from '../src/core/ledger.js'
import { createEvidenceStore } from '../src/host/evidence.js'
import { createAntigravityRuntime } from '../hosts/antigravity/server/mcp-server.js'
import { evaluatePreToolUse } from '../hosts/antigravity/server/policy.js'
import { archiveAcceptedRequirement, readWorkspaceMemory } from '../hosts/antigravity/server/workspace-memory.js'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const agyRoot = join(repoRoot, 'hosts', 'antigravity')

function meta(c) {
  return { 'antigravity.google/conversation_id': c }
}

function makeEnv(prefix = 'specodev-b1-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const skillRoot = join(root, 'skills')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  mkdirSync(join(workspace, '.specodev'), { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(skillRoot, { recursive: true })
  writeFileSync(join(workspace, 'src', 'calc.js'), 'export function add(a, b) { return a + b }\n', 'utf8')
  writeFileSync(join(workspace, '.specodev', 'constitution.md'), '# Constitution v1\n- Validate finite numbers\n', 'utf8')
  const skillDir = join(skillRoot, 'corp-guard')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    '---\nname: corp-guard\ndescription: Corp guardrails\n---\n# Corp Guard v1\n- Must reject NaN\n',
    'utf8',
  )
  return {
    root,
    workspace,
    dataDir,
    skillRoot,
    constitutionPath: join(workspace, '.specodev', 'constitution.md'),
    skillPath: join(skillDir, 'SKILL.md'),
    cleanup() {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }) } catch { /* ignore */ }
    },
  }
}

async function bootAntigravityFixture(env, { capabilities = ['dispatch', 'workspace_write', 'verification', 'github_push', 'github_pr'], roleSkills = { engineer: ['corp-guard'], reviewer: ['corp-guard'] } } = {}) {
  const rt = createAntigravityRuntime({
    pluginRoot: agyRoot,
    dataDir: env.dataDir,
    skillRoots: [env.skillRoot],
    execCommand: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
  })
  const rootConv = 'conv-b1-root'
  const capConv = 'conv-b1-cap'
  const engConv = 'conv-b1-eng'
  const revConv = 'conv-b1-rev'

  rt.runtimeStore.recordWorkspace({ sessionId: rootConv, workspace: env.workspace, source: 'host_workspace_paths' })
  const prep = await rt.callTool({
    name: 'specodev_session',
    arguments: {
      action: 'prepare',
      expectedRevision: 0,
      requestId: 'b1-prep-0001',
      draft: {
        name: 'Batch1Fix',
        goal: 'Verify F01-F04',
        requirement: {
          title: 'Finite add',
          sourceRefs: ['doc:spec-v1'],
          acceptanceCriteria: [{ id: 'ac-1', text: 'add returns finite sum', commandIds: ['unit'] }],
        },
        roleSkills,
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
        team: { mode: 'adaptive', maxEngineers: 1, maxReviewers: 1, maxCritics: 1, autoScale: true, continuousMembers: true },
      },
    },
    _meta: meta(rootConv),
  })
  assert.equal(prep.structuredContent.ok, true, JSON.stringify(prep.structuredContent))
  const started = await rt.callTool({
    name: 'specodev_ui_start_team',
    arguments: {
      requestId: 'b1-start-0001',
      expectedDraftRevision: prep.structuredContent.draft.revision,
      draftDigest: prep.structuredContent.draft.digest,
      capabilities,
    },
    _meta: meta(rootConv),
  })
  assert.equal(started.structuredContent.ok, true, JSON.stringify(started.structuredContent))
  const projectId = started.structuredContent.launch.projectId
  const getRev = () => rt.ledger.getProject(projectId).revision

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

  const bindMember = (conv, brief, memberId) => evaluatePreToolUse({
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

  await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'b1-sc-eng01', payload: { role: 'engineer', count: 1, reason: 'impl' } }, _meta: meta(capConv) })
  await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'b1-sc-rev01', payload: { role: 'reviewer', count: 1, reason: 'review' } }, _meta: meta(capConv) })
  const engId = rt.ledger.listMembers(projectId).find((m) => m.role === 'engineer').id
  const revId = rt.ledger.listMembers(projectId).find((m) => m.role === 'reviewer').id
  const unitCmd = { id: 'unit', executable: 'node', args: ['-e', '0'] }

  await rt.callTool({
    name: 'specodev_task',
    arguments: {
      projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'b1-add-impl1',
      payload: {
        id: 't-impl', requirementId: 'req-session', title: 'Impl add', kind: 'implementation',
        inScope: ['src/calc.js'],
        acceptanceCriteria: [{ id: 'ac-1', text: 'add returns finite sum', commandIds: ['unit'] }],
        verifyCommands: [unitCmd],
      },
    },
    _meta: meta(capConv),
  })
  const dispImpl = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'b1-disp-imp1', payload: { taskId: 't-impl', memberId: engId } }, _meta: meta(capConv) })
  const attImpl = dispImpl.structuredContent.result.attemptId
  bindMember(engConv, dispImpl.structuredContent.result.launch.launchBrief, engId)
  await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.restate', expectedRevision: getRev(), requestId: 'b1-rest-imp1', payload: { taskId: 't-impl', attemptId: attImpl, implements: 'calc add', acceptance: 'ac-1', excluded: 'none' } }, _meta: meta(engConv) })
  const ver1 = await rt.callTool({ name: 'specodev_verify', arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'b1-ver-imp01', payload: { taskId: 't-impl', attemptId: attImpl, snapshotId: 'snap-req', commandId: 'unit' } }, _meta: meta(engConv) })
  const ev1 = ver1.structuredContent.result.evidenceId
  const snap1 = ver1.structuredContent.result.snapshotId
  await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.result', expectedRevision: getRev(), requestId: 'b1-res-imp01', payload: { taskId: 't-impl', attemptId: attImpl, status: 'completed', summary: 'implemented add', evidenceIds: [ev1] } }, _meta: meta(engConv) })
  const stopEng = await rt.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })
  assert.ok(stopEng.settledAttemptIds.includes(attImpl))

  await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'b1-add-rev01', payload: { id: 't-rev', requirementId: 'req-session', title: 'Review add', kind: 'review', dependencies: ['t-impl'] } }, _meta: meta(capConv) })
  const dispRev = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'b1-disp-rev1', payload: { taskId: 't-rev', memberId: revId } }, _meta: meta(capConv) })
  const attRev = dispRev.structuredContent.result.attemptId
  const mountedRefs = (dispRev.structuredContent.result.launch.mountedNormativeRefs ?? []).map((r) => ({ kind: r.kind, name: r.name, contentDigest: r.contentDigest }))
  bindMember(revConv, dispRev.structuredContent.result.launch.launchBrief, revId)

  return { rt, projectId, getRev, rootConv, capConv, engConv, revConv, engId, revId, attImpl, attRev, ev1, snap1, mountedRefs, unitCmd }
}

function makeCoreEnv(prefix = 'specodev-b1-core-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const workspace = join(root, 'workspace')
  const artifactRoot = join(root, 'artifacts')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  mkdirSync(artifactRoot, { recursive: true })
  writeFileSync(join(workspace, 'src', 'math.js'), 'export const add = (a, b) => a + b\n', 'utf8')
  const ledger = openLedger(':memory:')
  const evidenceStore = createEvidenceStore({ ledger, artifactRoot })
  const acceptance = createAcceptance({ ledger, evidenceStore })
  const unitCmd = { id: 'unit', executable: 'node', args: ['-e', '0'] }
  const unitDigest = computeVerifyCommandDigest(unitCmd)
  const envDigest = sha256(stableStringify({ platform: process.platform, arch: process.arch, nodeVersion: process.version, cwd: '.' }))

  let p = ledger.createProject({ id: 'p-b1', name: 'Batch1Core', workspace, goal: 'Core F01-F04' })
  p = ledger.startProject(p.id, p.revision)
  const rev = () => ledger.getProject(p.id).revision
  ledger.addRequirement({
    projectId: p.id, expectedRevision: rev(), id: 'r1', title: 'Finite add',
    sourceRefs: ['doc:v1'],
    acceptanceCriteria: [{ id: 'ac-1', text: 'finite add', commandIds: ['unit'] }],
  })
  for (const [id, role] of [['eng', 'engineer'], ['rev', 'reviewer'], ['crit', 'critic']]) {
    ledger.upsertMember({ projectId: p.id, expectedRevision: rev(), id, role, sessionId: `s-${id}`, activity: 'idle' })
  }
  ledger.addTask({
    projectId: p.id, expectedRevision: rev(), id: 't-impl', requirementId: 'r1',
    title: 'Impl', kind: 'implementation', inScope: ['src/math.js'],
    acceptanceCriteria: [{ id: 'ac-1', text: 'finite add', commandIds: ['unit'] }],
    verifyCommands: [unitCmd],
  })
  const st = ledger.startTask({ projectId: p.id, expectedRevision: rev(), taskId: 't-impl', memberId: 'eng' })
  const snap = ledger.recordSnapshot({
    projectId: p.id, expectedRevision: rev(), id: 'snap-1', requirementId: 'r1',
    repositoryRoot: workspace, treeDigest: 'a'.repeat(64), dirtyDigest: 'b'.repeat(64),
  }).snapshot
  const inputsDigest = ledger.getSnapshotInputs(p.id, 'snap-1')?.digest ?? snap.treeDigest
  const ev1 = evidenceStore.captureRuntimeReceipt({
    projectId: p.id, taskId: 't-impl', attemptId: st.attempt.id, sessionId: 's-eng',
    snapshotId: 'snap-1', commandId: 'unit', commandDigest: unitDigest,
    envDigest, inputsDigest, specVersion: 1,
    outcome: 'exited', exitCode: 0, startedAt: 10, endedAt: 20,
  })
  ledger.finishTask({ projectId: p.id, expectedRevision: rev(), taskId: 't-impl', attemptId: st.attempt.id, memberId: 'eng', status: 'completed', evidenceIds: [ev1] })
  ledger.recordAttemptQuiescence({ projectId: p.id, expectedRevision: rev(), attemptId: st.attempt.id })

  return {
    root, workspace, ledger, evidenceStore, acceptance, projectId: p.id, unitCmd, unitDigest, envDigest, inputsDigest, ev1, rev,
    cleanup() {
      ledger.close()
      try { rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }) } catch { /* ignore */ }
    },
  }
}

// ============================================================================
// F01: Live normative re-resolution at finalize, acceptance, archive, delivery
// ============================================================================
test('F01: modifying or deleting mounted constitution or SKILL.md invalidates finalize, acceptance, archive readback, and PR eligibility', async () => {
  const env = makeEnv('specodev-f01-')
  const ctx = await bootAntigravityFixture(env)
  const { rt, projectId, getRev, revConv, attRev, ev1, snap1, mountedRefs } = ctx
  const origConstitution = '# Constitution v1\n- Validate finite numbers\n'
  const origSkill = '---\nname: corp-guard\ndescription: Corp guardrails\n---\n# Corp Guard v1\n- Must reject NaN\n'

  try {
    // Submit valid draft with full 64-hex normativeRefs and full per-criterion justification
    const draft = await rt.callTool({
      name: 'specodev_review',
      arguments: {
        projectId, type: 'review.draft', expectedRevision: getRev(), requestId: 'f01-draft-01',
        payload: {
          taskId: 't-rev', attemptId: attRev, snapshotId: snap1,
          criteria: [{
            criterionId: 'ac-1',
            status: 'passed',
            commandIds: ['unit'],
            evidenceIds: [ev1],
            reason: 'Verified add returns finite sum via unit receipt ev1.',
            businessBasis: 'Spec requires finite addition; src/calc.js matches expected output.',
            normativeCheck: 'Checked .specodev/constitution.md and corp-guard SKILL.md rules.',
          }],
          findings: [],
          normativeRefs: mountedRefs,
          evidenceIds: [ev1],
        },
      },
      _meta: meta(revConv),
    })
    assert.equal(draft.structuredContent.ok, true, JSON.stringify(draft.structuredContent))
    const draftId = draft.structuredContent.result.review.id

    // Negative 1: Mutate .specodev/constitution.md AFTER draft, BEFORE finalize -> MUST fail with NORMATIVE_STALE!
    writeFileSync(env.constitutionPath, '# Constitution v2\n- Validate finite numbers AND disallow negative zero\n', 'utf8')
    const finConstStale = await rt.callTool({
      name: 'specodev_review',
      arguments: { projectId, type: 'review.finalize', expectedRevision: getRev(), requestId: 'f01-fin-const', payload: { draftId, verdict: 'pass', reason: 'trying to pass after constitution changed', evidenceIds: [ev1] } },
      _meta: meta(revConv),
    })
    assert.equal(finConstStale.isError, true)
    assert.equal(finConstStale.structuredContent.error.code, 'NORMATIVE_STALE')
    assert.match(finConstStale.structuredContent.error.message, /constitution\.md/u)

    // Restore constitution, then mutate mounted SKILL.md BEFORE finalize -> MUST fail with NORMATIVE_STALE!
    writeFileSync(env.constitutionPath, origConstitution, 'utf8')
    writeFileSync(env.skillPath, '---\nname: corp-guard\ndescription: Corp guardrails\n---\n# Corp Guard v2\n- Must reject NaN and Infinity\n', 'utf8')
    const finSkillStale = await rt.callTool({
      name: 'specodev_review',
      arguments: { projectId, type: 'review.finalize', expectedRevision: getRev(), requestId: 'f01-fin-skill', payload: { draftId, verdict: 'pass', reason: 'trying to pass after skill changed', evidenceIds: [ev1] } },
      _meta: meta(revConv),
    })
    assert.equal(finSkillStale.isError, true)
    assert.equal(finSkillStale.structuredContent.error.code, 'NORMATIVE_STALE')
    assert.match(finSkillStale.structuredContent.error.message, /corp-guard/u)

    // Positive control: restore exact SKILL.md -> finalize succeeds; host Stop hook settles quiescence + archives + PR eligibility pass!
    writeFileSync(env.skillPath, origSkill, 'utf8')
    const finOk = await rt.callTool({
      name: 'specodev_review',
      arguments: { projectId, type: 'review.finalize', expectedRevision: getRev(), requestId: 'f01-fin-ok01', payload: { draftId, verdict: 'pass', reason: 'verified against current rules', evidenceIds: [ev1] } },
      _meta: meta(revConv),
    })
    assert.equal(finOk.structuredContent.ok, true, JSON.stringify(finOk.structuredContent))
    assert.equal(finOk.structuredContent.result.quiescenceRequired, true)
    const stopRev = await rt.handleStopHook({ conversationId: revConv, rawEvent: { hookEventName: 'Stop' } })
    assert.ok(stopRev.settledAttemptIds.includes(attRev))
    assert.equal(stopRev.archivedRequirements.length, 1)
    rt.ledger.recordWorkspaceAudit({
      projectId, expectedRevision: getRev(), requirementId: 'req-session', snapshotId: snap1,
      status: 'passed', diffPaths: ['src/calc.js'], expectedPaths: ['src/calc.js'],
    })
    assert.equal(rt.acceptance.assertPrEligible(projectId, 'req-session', snap1).eligible, true)
    assert.equal(readWorkspaceMemory(env.workspace, { ledger: rt.ledger, acceptance: rt.acceptance }).specs.filter((s) => s.status === 'accepted').length, 1)

    // Negative 2: Mutate SKILL.md AFTER acceptance & archival -> acceptance, archive, archive readback, and PR delivery ALL invalidate!
    writeFileSync(env.skillPath, '---\nname: corp-guard\ndescription: Corp guardrails\n---\n# Corp Guard v3\n- New mandatory audit header\n', 'utf8')
    assert.throws(
      () => rt.acceptance.assertRequirementAccepted(projectId, 'req-session', snap1),
      (err) => err?.code === 'NORMATIVE_STALE' && /corp-guard/u.test(err.message),
    )
    assert.throws(
      () => rt.acceptance.assertPrEligible(projectId, 'req-session', snap1),
      (err) => err?.code === 'NORMATIVE_STALE' && /corp-guard/u.test(err.message),
    )
    const archAfterChange = archiveAcceptedRequirement({
      ledger: rt.ledger, acceptance: rt.acceptance, projectId, requirementId: 'req-session', snapshotId: snap1,
    })
    assert.equal(archAfterChange.archived, false)
    assert.equal(archAfterChange.reason, 'NORMATIVE_STALE')
    assert.equal(
      readWorkspaceMemory(env.workspace, { ledger: rt.ledger, acceptance: rt.acceptance }).specs.filter((s) => s.status === 'accepted').length,
      0,
      'archive readback must invalidate previously accepted archive when mounted skill changed',
    )

    // Negative 3: Delete mounted SKILL.md -> MUST fail specifically with NORMATIVE_MISSING!
    unlinkSync(env.skillPath)
    assert.throws(
      () => rt.acceptance.assertRequirementAccepted(projectId, 'req-session', snap1),
      (err) => err?.code === 'NORMATIVE_MISSING' && /corp-guard/u.test(err.message),
    )
    assert.throws(
      () => rt.acceptance.assertPrEligible(projectId, 'req-session', snap1),
      (err) => err?.code === 'NORMATIVE_MISSING' && /corp-guard/u.test(err.message),
    )
  } finally {
    rt.close()
    env.cleanup()
  }
})

// ============================================================================
// F02: D03 4-part verifiable equivalence proof for reusing prior-spec facts
// ============================================================================
test('F02 (D03): reusing prior-spec execution fact without complete verified 4-part equivalence proof is rejected; complete proof + independent v2 re-review passes', () => {
  const ctx = makeCoreEnv('specodev-f02-')
  const { ledger, evidenceStore, acceptance, projectId, unitCmd, unitDigest, envDigest, inputsDigest, ev1, rev } = ctx
  try {
    // First pass v1 cleanly
    ledger.addTask({ projectId, expectedRevision: rev(), id: 't-rev-v1', requirementId: 'r1', title: 'Rev v1', kind: 'review', dependencies: ['t-impl'] })
    const stR1 = ledger.startTask({ projectId, expectedRevision: rev(), taskId: 't-rev-v1', memberId: 'rev' })
    const revActor1 = { kind: 'member', projectId, memberId: 'rev', sessionId: 's-rev', attemptId: stR1.attempt.id }
    const dv1 = acceptance.submitDraft(revActor1, {
      projectId, taskId: 't-rev-v1', attemptId: stR1.attempt.id, snapshotId: 'snap-1',
      criteria: [{
        criterionId: 'ac-1', status: 'passed', commandIds: ['unit'], evidenceIds: [ev1],
        reason: 'v1 unit check passed', businessBasis: 'matches finite add spec v1', normativeCheck: 'none: no mounted norms',
      }],
      findings: [], evidenceIds: [ev1],
    })
    acceptance.finalize(revActor1, { projectId, draftId: dv1.review.id, verdict: 'pass', reason: 'v1 accepted', evidenceIds: [ev1] })
    ledger.recordAttemptQuiescence({ projectId, expectedRevision: rev(), attemptId: stR1.attempt.id })
    assert.equal(acceptance.assertRequirementAccepted(projectId, 'r1', 'snap-1').specVersion, 1)

    // Bump requirement to v2 (wording-only change) while keeping snap-1 & ev1 (captured at specVersion=1)
    ledger.updateRequirement({
      projectId, expectedRevision: rev(), requirementId: 'r1', reason: 'clarify wording',
      acceptanceCriteria: [{ id: 'ac-1', text: 'finite add (clarified wording)', commandIds: ['unit'] }],
    })
    // D03: old v1 pass is ALWAYS stale; affected item MUST be independently re-reviewed!
    assert.throws(() => acceptance.assertRequirementAccepted(projectId, 'r1', 'snap-1'), { code: 'SPEC_VERSION_STALE' })

    ledger.addTask({ projectId, expectedRevision: rev(), id: 't-rev-v2', requirementId: 'r1', title: 'Rev v2', kind: 'review', dependencies: ['t-impl'] })
    const stR2 = ledger.startTask({ projectId, expectedRevision: rev(), taskId: 't-rev-v2', memberId: 'rev' })
    const revActor2 = { kind: 'member', projectId, memberId: 'rev', sessionId: 's-rev', attemptId: stR2.attempt.id }

    const baseDraftV2 = () => ({
      projectId, taskId: 't-rev-v2', attemptId: stR2.attempt.id, snapshotId: 'snap-1',
      criteria: [{
        criterionId: 'ac-1', status: 'passed', commandIds: ['unit'], evidenceIds: [ev1],
        reason: 'independently re-evaluated against clarified v2 wording',
        businessBasis: 'clarified v2 wording preserves finite sum contract',
        normativeCheck: 'none: no mounted norms',
      }],
      findings: [],
      evidenceIds: [ev1],
    })

    const validProof = () => ({
      evidenceId: ev1,
      targetTaskId: 't-impl',
      criterionIds: ['ac-1'],
      inputs: { previousDigest: inputsDigest, currentDigest: inputsDigest, basis: 'same snap-1 frozen inputs' },
      command: { commandId: 'unit', previousDigest: unitDigest, currentDigest: unitDigest, basis: 'identical node -e 0 command definition' },
      environment: { previousDigest: envDigest, currentDigest: envDigest, basis: 'identical host OS/Node runtime environment' },
      scope: {
        previousTargetTaskId: 't-impl',
        currentTargetTaskId: 't-impl',
        previousInScope: ['src/math.js'],
        currentInScope: ['src/math.js'],
        basis: 'same target task and inScope file set',
      },
    })

    // Negative 1: No evidenceReuseProofs at all -> MUST fail with EVIDENCE_REUSE_UNPROVEN!
    assert.throws(
      () => acceptance.submitDraft(revActor2, baseDraftV2()),
      (err) => err?.code === 'EVIDENCE_REUSE_UNPROVEN',
    )

    // Negative 2: Missing each of the 4 dimensions individually -> MUST fail with EVIDENCE_REUSE_UNPROVEN naming that dimension!
    for (const missingDim of ['inputs', 'command', 'environment', 'scope']) {
      const partial = validProof()
      delete partial[missingDim]
      assert.throws(
        () => acceptance.submitDraft(revActor2, { ...baseDraftV2(), evidenceReuseProofs: [partial] }),
        (err) => err?.code === 'EVIDENCE_REUSE_UNPROVEN' && new RegExp(missingDim, 'iu').test(err.message),
        `missing ${missingDim} must fail with EVIDENCE_REUSE_UNPROVEN`,
      )
    }

    // Negative 3: Environment digest mismatch (fabricated previous/current digest) -> MUST fail with EVIDENCE_REUSE_UNPROVEN!
    const badEnv = validProof()
    badEnv.environment.currentDigest = 'f'.repeat(64)
    assert.throws(
      () => acceptance.submitDraft(revActor2, { ...baseDraftV2(), evidenceReuseProofs: [badEnv] }),
      (err) => err?.code === 'EVIDENCE_REUSE_UNPROVEN' && /environment/iu.test(err.message),
    )

    // Positive 1: Complete verified 4-part equivalence proof + independent v2 re-review PASSES!
    const dv2 = acceptance.submitDraft(revActor2, { ...baseDraftV2(), evidenceReuseProofs: [validProof()] })
    const fin2 = acceptance.finalize(revActor2, { projectId, draftId: dv2.review.id, verdict: 'pass', reason: 'v2 independently re-adjudicated with verified D03 reuse proof', evidenceIds: [ev1] })
    assert.equal(fin2.review.verdict, 'pass')
    ledger.recordAttemptQuiescence({ projectId, expectedRevision: rev(), attemptId: stR2.attempt.id })
    assert.equal(acceptance.assertRequirementAccepted(projectId, 'r1', 'snap-1').specVersion, 2)

    // Negative 4: sourceRefs-only bump (v2 -> v3) ALSO requires 4-part proof or fresh execution!
    ledger.updateRequirement({
      projectId, expectedRevision: rev(), requirementId: 'r1', reason: 'update source document ref',
      sourceRefs: ['doc:v3'],
    })
    assert.throws(() => acceptance.assertRequirementAccepted(projectId, 'r1', 'snap-1'), { code: 'SPEC_VERSION_STALE' })
    ledger.addTask({ projectId, expectedRevision: rev(), id: 't-rev-v3', requirementId: 'r1', title: 'Rev v3', kind: 'review', dependencies: ['t-impl'], verifyCommands: [unitCmd] })
    const stR3 = ledger.startTask({ projectId, expectedRevision: rev(), taskId: 't-rev-v3', memberId: 'rev' })
    const revActor3 = { kind: 'member', projectId, memberId: 'rev', sessionId: 's-rev', attemptId: stR3.attempt.id }
    assert.throws(
      () => acceptance.submitDraft(revActor3, {
        projectId, taskId: 't-rev-v3', attemptId: stR3.attempt.id, snapshotId: 'snap-1',
        criteria: [{
          criterionId: 'ac-1', status: 'passed', commandIds: ['unit'], evidenceIds: [ev1],
          reason: 'checked against doc:v3', businessBasis: 'doc:v3 matches implementation', normativeCheck: 'none: no mounted norms',
        }],
        findings: [], evidenceIds: [ev1],
      }),
      (err) => err?.code === 'EVIDENCE_REUSE_UNPROVEN',
    )

    // Positive 2: Fresh execution receipt ev3 captured under specVersion=3 passes WITHOUT needing reuse proof!
    const ev3 = evidenceStore.captureRuntimeReceipt({
      projectId, taskId: 't-rev-v3', attemptId: stR3.attempt.id, sessionId: 's-rev',
      snapshotId: 'snap-1', commandId: 'unit', commandDigest: unitDigest,
      envDigest, inputsDigest, specVersion: 3,
      outcome: 'exited', exitCode: 0, startedAt: 30, endedAt: 40,
    })
    const dv3 = acceptance.submitDraft(revActor3, {
      projectId, taskId: 't-rev-v3', attemptId: stR3.attempt.id, snapshotId: 'snap-1',
      criteria: [{
        criterionId: 'ac-1', status: 'passed', commandIds: ['unit'], evidenceIds: [ev3],
        reason: 'freshly executed unit under v3', businessBasis: 'doc:v3 verified by fresh run ev3', normativeCheck: 'none: no mounted norms',
      }],
      findings: [], evidenceIds: [ev3],
    })
    acceptance.finalize(revActor3, { projectId, draftId: dv3.review.id, verdict: 'pass', reason: 'v3 passed with fresh receipt', evidenceIds: [ev3] })
    ledger.recordAttemptQuiescence({ projectId, expectedRevision: rev(), attemptId: stR3.attempt.id })
    assert.equal(acceptance.assertRequirementAccepted(projectId, 'r1', 'snap-1').specVersion, 3)
  } finally {
    ctx.cleanup()
  }
})

// ============================================================================
// F03: Mandatory per-target per-criterion reason, businessBasis, normativeCheck
// ============================================================================
test('F03: passed criteria require independent reason, businessBasis, normativeCheck, and per-target separation on both mapped and unmapped criteria', () => {
  const ctx = makeCoreEnv('specodev-f03-')
  const { ledger, evidenceStore, acceptance, projectId, unitCmd, unitDigest, envDigest, inputsDigest, ev1, rev } = ctx
  try {
    // Add second implementation target t-impl-2 sharing the SAME criterion ID ac-1 to test per-target enforcement
    ledger.addTask({
      projectId, expectedRevision: rev(), id: 't-impl-2', requirementId: 'r1',
      title: 'Impl 2', kind: 'implementation', inScope: ['src/math2.js'],
      acceptanceCriteria: [{ id: 'ac-1', text: 'finite add', commandIds: ['unit'] }],
      verifyCommands: [unitCmd],
    })
    const st2 = ledger.startTask({ projectId, expectedRevision: rev(), taskId: 't-impl-2', memberId: 'eng' })
    const ev2 = evidenceStore.captureRuntimeReceipt({
      projectId, taskId: 't-impl-2', attemptId: st2.attempt.id, sessionId: 's-eng',
      snapshotId: 'snap-1', commandId: 'unit', commandDigest: unitDigest,
      envDigest, inputsDigest, specVersion: 1,
      outcome: 'exited', exitCode: 0, startedAt: 11, endedAt: 21,
    })
    ledger.finishTask({ projectId, expectedRevision: rev(), taskId: 't-impl-2', attemptId: st2.attempt.id, memberId: 'eng', status: 'completed', evidenceIds: [ev2] })
    ledger.recordAttemptQuiescence({ projectId, expectedRevision: rev(), attemptId: st2.attempt.id })

    // Single-target review first: test omitting reason / businessBasis / normativeCheck surgically
    ledger.addTask({ projectId, expectedRevision: rev(), id: 't-rev-1', requirementId: 'r1', title: 'Rev single', kind: 'review', dependencies: ['t-impl'] })
    const stR1 = ledger.startTask({ projectId, expectedRevision: rev(), taskId: 't-rev-1', memberId: 'rev' })
    const revActor1 = { kind: 'member', projectId, memberId: 'rev', sessionId: 's-rev', attemptId: stR1.attempt.id }

    const validSingleCriterion = () => ({
      criterionId: 'ac-1',
      status: 'passed',
      commandIds: ['unit'],
      evidenceIds: [ev1],
      reason: 'verified finite add behavior',
      businessBasis: 'output matches requirement ac-1',
      normativeCheck: 'none: no mounted norms',
    })

    // Missing ONLY reason -> CRITERION_REASON_REQUIRED
    const noReason = validSingleCriterion()
    delete noReason.reason
    assert.throws(
      () => acceptance.submitDraft(revActor1, { projectId, taskId: 't-rev-1', attemptId: stR1.attempt.id, snapshotId: 'snap-1', criteria: [noReason], findings: [], evidenceIds: [ev1] }),
      (err) => err?.code === 'CRITERION_REASON_REQUIRED',
    )

    // Missing ONLY businessBasis -> CRITERION_BUSINESS_BASIS_REQUIRED
    const noBusiness = validSingleCriterion()
    delete noBusiness.businessBasis
    assert.throws(
      () => acceptance.submitDraft(revActor1, { projectId, taskId: 't-rev-1', attemptId: stR1.attempt.id, snapshotId: 'snap-1', criteria: [noBusiness], findings: [], evidenceIds: [ev1] }),
      (err) => err?.code === 'CRITERION_BUSINESS_BASIS_REQUIRED',
    )

    // Missing ONLY normativeCheck -> NORMATIVE_CHECK_REQUIRED
    const noNorm = validSingleCriterion()
    delete noNorm.normativeCheck
    assert.throws(
      () => acceptance.submitDraft(revActor1, { projectId, taskId: 't-rev-1', attemptId: stR1.attempt.id, snapshotId: 'snap-1', criteria: [noNorm], findings: [], evidenceIds: [ev1] }),
      (err) => err?.code === 'NORMATIVE_CHECK_REQUIRED',
    )

    // Close out t-rev-1 cleanly via valid draft + finalize so no open attempt blocks requirement acceptance below
    const dR1Valid = acceptance.submitDraft(revActor1, {
      projectId, taskId: 't-rev-1', attemptId: stR1.attempt.id, snapshotId: 'snap-1',
      criteria: [validSingleCriterion()],
      findings: [], evidenceIds: [ev1],
    })
    acceptance.finalize(revActor1, { projectId, draftId: dR1Valid.review.id, verdict: 'pass', reason: 'single target verified', evidenceIds: [ev1] })
    ledger.recordAttemptQuiescence({ projectId, expectedRevision: rev(), attemptId: stR1.attempt.id })

    // Joint review covering BOTH t-impl and t-impl-2 sharing ac-1:
    // Single combined entry without per-target entries MUST fail with CRITERION_TARGET_REQUIRED!
    ledger.upsertMember({ projectId, expectedRevision: rev(), id: 'rev-joint', role: 'reviewer', sessionId: 's-rev-joint', activity: 'idle' })
    ledger.addTask({ projectId, expectedRevision: rev(), id: 't-rev-joint', requirementId: 'r1', title: 'Rev joint', kind: 'review', dependencies: ['t-impl', 't-impl-2'] })
    const stJoint = ledger.startTask({ projectId, expectedRevision: rev(), taskId: 't-rev-joint', memberId: 'rev-joint' })
    const revJoint = { kind: 'member', projectId, memberId: 'rev-joint', sessionId: 's-rev-joint', attemptId: stJoint.attempt.id }
    assert.throws(
      () => acceptance.submitDraft(revJoint, {
        projectId, taskId: 't-rev-joint', attemptId: stJoint.attempt.id, snapshotId: 'snap-1',
        criteria: [{
          criterionId: 'ac-1', status: 'passed', commandIds: ['unit'], evidenceIds: [ev1, ev2],
          reason: 'combined reason', businessBasis: 'combined basis', normativeCheck: 'none: no mounted norms',
        }],
        findings: [], evidenceIds: [ev1, ev2],
      }),
      (err) => err?.code === 'CRITERION_TARGET_REQUIRED',
    )

    // Separate per-target entries with complete reason + businessBasis + normativeCheck + evidence -> PASSES!
    const jointDraft = acceptance.submitDraft(revJoint, {
      projectId, taskId: 't-rev-joint', attemptId: stJoint.attempt.id, snapshotId: 'snap-1',
      criteria: [
        {
          criterionId: 'ac-1', targetTaskId: 't-impl', status: 'passed', commandIds: ['unit'], evidenceIds: [ev1],
          reason: 't-impl verified independently', businessBasis: 'src/math.js satisfies ac-1', normativeCheck: 'none: no mounted norms',
        },
        {
          criterionId: 'ac-1', targetTaskId: 't-impl-2', status: 'passed', commandIds: ['unit'], evidenceIds: [ev2],
          reason: 't-impl-2 verified independently', businessBasis: 'src/math2.js satisfies ac-1', normativeCheck: 'none: no mounted norms',
        },
      ],
      findings: [], evidenceIds: [ev1, ev2],
    })
    const jointFin = acceptance.finalize(revJoint, { projectId, draftId: jointDraft.review.id, verdict: 'pass', reason: 'both targets independently verified', evidenceIds: [ev1, ev2] })
    assert.equal(jointFin.review.verdict, 'pass')
    ledger.recordAttemptQuiescence({ projectId, expectedRevision: rev(), attemptId: stJoint.attempt.id })
    assert.equal(acceptance.assertRequirementAccepted(projectId, 'r1', 'snap-1').taskIds.length, 2)

    // Unmapped criterion (commandIds: []) ALSO enforces reason, businessBasis, normativeCheck!
    const uCtx = makeCoreEnv('specodev-f03-unmapped-')
    try {
      const uProj = uCtx.ledger.createProject({ id: 'p-unmap', name: 'UnmappedTest', workspace: uCtx.workspace, goal: 'Unmapped criterion gate' })
      uCtx.ledger.startProject(uProj.id, uProj.revision)
      const uRev = () => uCtx.ledger.getProject(uProj.id).revision
      uCtx.ledger.upsertMember({ projectId: uProj.id, expectedRevision: uRev(), id: 'eng', role: 'engineer', sessionId: 's-u-eng', activity: 'idle' })
      uCtx.ledger.upsertMember({ projectId: uProj.id, expectedRevision: uRev(), id: 'rev', role: 'reviewer', sessionId: 's-u-rev', activity: 'idle' })
      uCtx.ledger.addRequirement({
        projectId: uProj.id, expectedRevision: uRev(), id: 'r-unmap', title: 'Unmapped',
        acceptanceCriteria: [{ id: 'ac-u', text: 'unmapped rule', commandIds: [] }],
      })
      uCtx.ledger.addTask({
        projectId: uProj.id, expectedRevision: uRev(), id: 't-u', requirementId: 'r-unmap',
        title: 'Impl u', kind: 'implementation', inScope: ['src/math.js'],
        acceptanceCriteria: [{ id: 'ac-u', text: 'unmapped rule', commandIds: [] }],
        verifyCommands: [],
      })
      const stU = uCtx.ledger.startTask({ projectId: uProj.id, expectedRevision: uRev(), taskId: 't-u', memberId: 'eng' })
      uCtx.ledger.recordSnapshot({ projectId: uProj.id, expectedRevision: uRev(), id: 'snap-u', requirementId: 'r-unmap', repositoryRoot: uCtx.workspace, treeDigest: 'c'.repeat(64), dirtyDigest: 'd'.repeat(64) })
      const evU = uCtx.evidenceStore.captureRuntimeReceipt({
        projectId: uProj.id, taskId: 't-u', attemptId: stU.attempt.id, sessionId: 's-u-eng',
        snapshotId: 'snap-u', commandId: null, commandDigest: null, envDigest: uCtx.envDigest, specVersion: 1,
        outcome: 'exited', exitCode: 0, startedAt: 1, endedAt: 2,
      })
      uCtx.ledger.finishTask({ projectId: uProj.id, expectedRevision: uRev(), taskId: 't-u', attemptId: stU.attempt.id, memberId: 'eng', status: 'completed', evidenceIds: [evU] })
      uCtx.ledger.recordAttemptQuiescence({ projectId: uProj.id, expectedRevision: uRev(), attemptId: stU.attempt.id })
      uCtx.ledger.addTask({ projectId: uProj.id, expectedRevision: uRev(), id: 't-rev-u', requirementId: 'r-unmap', title: 'Rev u', kind: 'review', dependencies: ['t-u'] })
      const stRU = uCtx.ledger.startTask({ projectId: uProj.id, expectedRevision: uRev(), taskId: 't-rev-u', memberId: 'rev' })
      const revU = { kind: 'member', projectId: uProj.id, memberId: 'rev', sessionId: 's-u-rev', attemptId: stRU.attempt.id }

      assert.throws(
        () => uCtx.acceptance.submitDraft(revU, {
          projectId: uProj.id, taskId: 't-rev-u', attemptId: stRU.attempt.id, snapshotId: 'snap-u',
          criteria: [{ criterionId: 'ac-u', status: 'passed', evidenceIds: [evU], businessBasis: 'ok', normativeCheck: 'none' }],
          findings: [], evidenceIds: [evU],
        }),
        (err) => err?.code === 'CRITERION_REASON_REQUIRED',
      )
      const dU = uCtx.acceptance.submitDraft(revU, {
        projectId: uProj.id, taskId: 't-rev-u', attemptId: stRU.attempt.id, snapshotId: 'snap-u',
        criteria: [{ criterionId: 'ac-u', status: 'passed', evidenceIds: [evU], reason: 'inspected unmapped rule manually + receipt evU', businessBasis: 'behavior matches unmapped spec', normativeCheck: 'none: no mounted norms' }],
        findings: [], evidenceIds: [evU],
      })
      assert.equal(uCtx.acceptance.finalize(revU, { projectId: uProj.id, draftId: dU.review.id, verdict: 'pass', reason: 'unmapped verified', evidenceIds: [evU] }).review.verdict, 'pass')
    } finally {
      uCtx.cleanup()
    }
  } finally {
    ctx.cleanup()
  }
})

// ============================================================================
// F04: Critic needs_evidence cannot be dismissed by a one-line reason
// ============================================================================
test('F04: Critic needs_evidence blocks passing on bare reason or stale evidence; passes only with supplemental evidence or verifiable written rebuttal', () => {
  const ctx = makeCoreEnv('specodev-f04-')
  const { ledger, evidenceStore, acceptance, projectId, unitCmd, unitDigest, envDigest, inputsDigest, ev1, rev } = ctx
  try {
    ledger.addTask({ projectId, expectedRevision: rev(), id: 't-rev-1', requirementId: 'r1', title: 'Rev F04', kind: 'review', dependencies: ['t-impl'], verifyCommands: [unitCmd] })
    const stR = ledger.startTask({ projectId, expectedRevision: rev(), taskId: 't-rev-1', memberId: 'rev' })
    const revActor = { kind: 'member', projectId, memberId: 'rev', sessionId: 's-rev', attemptId: stR.attempt.id }

    const draft = acceptance.submitDraft(revActor, {
      projectId, taskId: 't-rev-1', attemptId: stR.attempt.id, snapshotId: 'snap-1',
      criteria: [{
        criterionId: 'ac-1', status: 'passed', commandIds: ['unit'], evidenceIds: [ev1],
        reason: 'initial unit run passed', businessBasis: 'finite add verified', normativeCheck: 'none: no mounted norms',
      }],
      findings: [], evidenceIds: [ev1],
    })
    const reqC = acceptance.decideCritic({ kind: 'user' }, { projectId, draftId: draft.review.id, reasonCodes: ['user_requested'] })
    const stC = ledger.startTask({ projectId, expectedRevision: rev(), taskId: reqC.critic.criticTaskId, memberId: 'crit' })
    const critActor = { kind: 'member', projectId, memberId: 'crit', sessionId: 's-crit', attemptId: stC.attempt.id }

    // Critic selects needs_evidence WITHOUT standalone blocking findings
    acceptance.submitCritic(critActor, {
      projectId, draftId: draft.review.id, position: 'needs_evidence', findings: [], evidenceIds: [],
    })

    // Negative 1: Bare one-line reason "ok" MUST fail with CRITIC_UNRESOLVED!
    assert.throws(
      () => acceptance.finalize(revActor, { projectId, draftId: draft.review.id, verdict: 'pass', reason: 'ok', evidenceIds: [ev1] }),
      (err) => err?.code === 'CRITIC_UNRESOLVED',
    )

    // Negative 2: supplemental_evidence quoting ONLY old pre-critic ev1 MUST fail with CRITIC_UNRESOLVED!
    assert.throws(
      () => acceptance.finalize(revActor, {
        projectId, draftId: draft.review.id, verdict: 'pass', reason: 're-quoted old receipt',
        criticResolution: { mode: 'supplemental_evidence', summary: 're-attached ev1', evidenceIds: [ev1] },
      }),
      (err) => err?.code === 'CRITIC_UNRESOLVED',
    )

    // Negative 3: written_rebuttal with NO counter-evidence MUST fail with EVIDENCE_REQUIRED!
    assert.throws(
      () => acceptance.finalize(revActor, {
        projectId, draftId: draft.review.id, verdict: 'pass', reason: 'no counter evidence',
        criticResolution: { mode: 'written_rebuttal', rebuttalReason: 'not needed', evidenceIds: [] },
      }),
      (err) => err?.code === 'EVIDENCE_REQUIRED',
    )

    // Negative 4: escalate_to_user CANNOT finalize as 'pass' (must block for user decision)!
    assert.throws(
      () => acceptance.finalize(revActor, {
        projectId, draftId: draft.review.id, verdict: 'pass', reason: 'escalated',
        criticResolution: { mode: 'escalate_to_user', summary: 'substantive dispute needs user' },
      }),
      (err) => err?.code === 'CRITIC_UNRESOLVED',
    )

    // Positive 1: Supply NEW supplemental host receipt ev2 -> passes finalize AND assertRequirementAccepted!
    const ev2 = evidenceStore.captureRuntimeReceipt({
      projectId, taskId: 't-rev-1', attemptId: stR.attempt.id, sessionId: 's-rev',
      snapshotId: 'snap-1', commandId: 'unit', commandDigest: unitDigest,
      envDigest, inputsDigest, specVersion: 1,
      outcome: 'exited', exitCode: 0, startedAt: 25, endedAt: 30,
    })
    const finSupp = acceptance.finalize(revActor, {
      projectId, draftId: draft.review.id, verdict: 'pass', reason: 'ran supplemental verification ev2',
      evidenceIds: [ev1, ev2],
      criticResolution: { mode: 'supplemental_evidence', summary: 'independent rerun ev2 confirms edge case', evidenceIds: [ev2] },
    })
    assert.equal(finSupp.review.verdict, 'pass')
    ledger.recordAttemptQuiescence({ projectId, expectedRevision: rev(), attemptId: stC.attempt.id })
    ledger.recordAttemptQuiescence({ projectId, expectedRevision: rev(), attemptId: stR.attempt.id })
    assert.equal(acceptance.assertRequirementAccepted(projectId, 'r1', 'snap-1').reviewIds.length, 1)

    // Positive 2 (separate clean env): verifiable written_rebuttal WITH trusted passed host receipt passes!
    const ctx2 = makeCoreEnv('specodev-f04-rebuttal-')
    try {
      ctx2.ledger.addTask({ projectId: ctx2.projectId, expectedRevision: ctx2.rev(), id: 't-rev-r', requirementId: 'r1', title: 'Rev F04 rebut', kind: 'review', dependencies: ['t-impl'] })
      const stRR = ctx2.ledger.startTask({ projectId: ctx2.projectId, expectedRevision: ctx2.rev(), taskId: 't-rev-r', memberId: 'rev' })
      const revR = { kind: 'member', projectId: ctx2.projectId, memberId: 'rev', sessionId: 's-rev', attemptId: stRR.attempt.id }
      const dR = ctx2.acceptance.submitDraft(revR, {
        projectId: ctx2.projectId, taskId: 't-rev-r', attemptId: stRR.attempt.id, snapshotId: 'snap-1',
        criteria: [{
          criterionId: 'ac-1', status: 'passed', commandIds: ['unit'], evidenceIds: [ctx2.ev1],
          reason: 'unit passed', businessBasis: 'finite add ok', normativeCheck: 'none: no mounted norms',
        }],
        findings: [], evidenceIds: [ctx2.ev1],
      })
      const askC2 = ctx2.acceptance.decideCritic({ kind: 'user' }, { projectId: ctx2.projectId, draftId: dR.review.id, reasonCodes: ['user_requested'] })
      const stC2 = ctx2.ledger.startTask({ projectId: ctx2.projectId, expectedRevision: ctx2.rev(), taskId: askC2.critic.criticTaskId, memberId: 'crit' })
      ctx2.acceptance.submitCritic(
        { kind: 'member', projectId: ctx2.projectId, memberId: 'crit', sessionId: 's-crit', attemptId: stC2.attempt.id },
        { projectId: ctx2.projectId, draftId: dR.review.id, position: 'needs_evidence', findings: [], evidenceIds: [] },
      )
      const finReb = ctx2.acceptance.finalize(revR, {
        projectId: ctx2.projectId, draftId: dR.review.id, verdict: 'pass', reason: 'rebutted with verifiable receipt ev1',
        evidenceIds: [ctx2.ev1],
        criticResolution: {
          mode: 'written_rebuttal',
          rebuttalReason: 'Receipt ev1 already ran full finite-number test suite with exitCode 0.',
          evidenceIds: [ctx2.ev1],
        },
      })
      assert.equal(finReb.review.verdict, 'pass')
      ctx2.ledger.recordAttemptQuiescence({ projectId: ctx2.projectId, expectedRevision: ctx2.rev(), attemptId: stC2.attempt.id })
      ctx2.ledger.recordAttemptQuiescence({ projectId: ctx2.projectId, expectedRevision: ctx2.rev(), attemptId: stRR.attempt.id })
      assert.equal(ctx2.acceptance.assertRequirementAccepted(ctx2.projectId, 'r1', 'snap-1').reviewIds.length, 1)
    } finally {
      ctx2.cleanup()
    }
  } finally {
    ctx.cleanup()
  }
})
