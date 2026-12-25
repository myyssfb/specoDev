import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createAcceptance } from '../src/core/acceptance.js'
import {
  computeVerifyCommandDigest,
  validateVerifyCommands,
} from '../src/core/contracts.js'
import { createControl } from '../src/core/control.js'
import { openLedger } from '../src/core/ledger.js'
import { createScheduler } from '../src/core/scheduler.js'
import { createEvidenceStore } from '../src/host/evidence.js'
import { createAntigravityRuntime, formatSnapshotPage, mcpTextResult } from '../hosts/antigravity/server/mcp-server.js'
import { evaluatePreToolUse } from '../hosts/antigravity/server/policy.js'
import { reviewWorkspace } from '../hosts/antigravity/server/resume-workspace.js'
import { readWorkspaceMemory } from '../hosts/antigravity/server/workspace-memory.js'
import {
  buildSddTraceability,
  describeResumeWorkspaceReview,
  describeWorkspaceCoverage,
} from '../hosts/antigravity/app-build/src/view-model.js'
import { CriterionStatusDetails } from '../hosts/antigravity/app-build/src/CriterionStatusDetails.js'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const agyRoot = join(repoRoot, 'hosts', 'antigravity')

function makeEnv(prefix = 'specodev-r2-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const skillRoot = join(root, 'skills')
  const artifactRoot = join(root, 'artifacts')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  mkdirSync(join(workspace, 'test'), { recursive: true })
  mkdirSync(join(workspace, '.specodev'), { recursive: true })
  mkdirSync(join(workspace, '.agents', 'skills'), { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(skillRoot, { recursive: true })
  mkdirSync(artifactRoot, { recursive: true })
  writeFileSync(join(workspace, '.specodev', 'constitution.md'), '# Constitution\n- Never fabricate verification outcomes\n', 'utf8')
  return {
    root, workspace, dataDir, skillRoot, artifactRoot,
    cleanup() {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }) } catch { /* ignore */ }
    },
  }
}

function meta(c) {
  return { 'antigravity.google/conversation_id': c }
}

async function bootTeam(rt, { rootConv, capConv, workspace, capabilities = ['dispatch', 'workspace_write', 'verification', 'github_push', 'github_pr'], requirement, roleSkills = {}, maxEngineers = 2 }) {
  rt.runtimeStore.recordWorkspace({ sessionId: rootConv, workspace, source: 'host_workspace_paths' })
  const prep = await rt.callTool({
    name: 'specodev_session',
    arguments: {
      action: 'prepare',
      expectedRevision: 0,
      requestId: `r2-prep-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      draft: {
        name: 'Round2Accept',
        goal: 'Round2 B01-B10 verification',
        requirement,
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
        team: { mode: 'adaptive', maxEngineers, maxReviewers: 2, maxCritics: 1, autoScale: true, continuousMembers: true },
      },
    },
    _meta: meta(rootConv),
  })
  assert.equal(prep.structuredContent.ok, true, JSON.stringify(prep.structuredContent))
  const started = await rt.callTool({
    name: 'specodev_ui_start_team',
    arguments: {
      requestId: `r2-start-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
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
      hookEventName: 'PreToolUse', conversationId: capConv,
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
      hookEventName: 'PreToolUse', conversationId: conv, lastUserInput: brief,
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

function launchBriefOf(res) {
  return res.structuredContent.result.launch?.launchBrief
    ?? res.structuredContent.result.invocation?.launchBrief
    ?? ''
}

function mountedRefsOf(res) {
  const refs = res.structuredContent.result.launch?.mountedNormativeRefs
    ?? res.structuredContent.result.invocation?.mountedNormativeRefs
    ?? []
  return refs.map((r) => ({ kind: r.kind, name: r.name, contentDigest: r.contentDigest }))
}

// ============================================================================
// B05: Unverifiable toolVersion must not pass as satisfied env constraint.
// ============================================================================
test('B05: envConstraints accepts only supported measurable keys/types; unmeasurable/mismatched toolVersion records start_failed/not_run with measured env separated from declaration', async () => {
  assert.throws(
    () => validateVerifyCommands([{ id: 'u', executable: process.execPath, args: ['-e', '0'], envConstraints: { unknownKey: 'x' } }]),
    (err) => err?.code === 'INVALID_INPUT' && /not supported/u.test(err.message),
  )
  assert.throws(
    () => validateVerifyCommands([{ id: 'u', executable: process.execPath, args: ['-e', '0'], envConstraints: { platform: 123 } }]),
    (err) => err?.code === 'INVALID_INPUT' && /must be a string/u.test(err.message),
  )
  assert.throws(
    () => validateVerifyCommands([{ id: 'u', executable: process.execPath, args: ['-e', '0'], envConstraints: { runtime: 'ruby' } }]),
    (err) => err?.code === 'INVALID_INPUT' && /runtime must be one of/u.test(err.message),
  )

  const env = makeEnv('specodev-r2-b05-')
  const rt = createAntigravityRuntime({ pluginRoot: agyRoot, dataDir: env.dataDir, skillRoots: [{ dir: env.skillRoot, source: 'custom' }] })
  const rootConv = 'conv-r2-b05-root'
  const capConv = 'conv-r2-b05-cap'
  const engConv = 'conv-r2-b05-eng'
  try {
    const { projectId } = await bootTeam(rt, {
      rootConv, capConv, workspace: env.workspace,
      requirement: { title: 'Env constraints', acceptanceCriteria: [{ id: 'ac-1', text: 'env checked', commandIds: ['badVer', 'goodVer'] }] },
    })
    const getRev = () => rt.ledger.getProject(projectId).revision
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'r2-b05-scale-1', payload: { role: 'engineer', count: 1, reason: 'env test' } }, _meta: meta(capConv) })
    const engId = rt.ledger.listMembers(projectId).find((m) => m.role === 'engineer').id
    const addTask = await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'r2-b05-add-1',
        payload: {
          id: 't-env', requirementId: 'req-session', title: 'Env task', kind: 'implementation',
          inScope: ['src/a.js'], acceptanceCriteria: [{ id: 'ac-1', text: 'env checked', commandIds: ['badVer', 'goodVer'] }],
          verifyCommands: [
            { id: 'badVer', executable: 'node', args: ['-e', '0'], envConstraints: { toolVersion: 'nonexistent-v888' } },
            { id: 'goodVer', executable: process.execPath, args: ['-e', '0'], envConstraints: { platform: process.platform, arch: process.arch, nodeVersion: process.version, toolVersion: process.version } },
          ],
        },
      },
      _meta: meta(capConv),
    })
    assert.equal(addTask.structuredContent.ok, true, JSON.stringify(addTask.structuredContent))
    const disp = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'r2-b05-disp-1', payload: { taskId: 't-env', memberId: engId } }, _meta: meta(capConv) })
    assert.equal(disp.structuredContent.ok, true, JSON.stringify(disp.structuredContent))
    const attId = disp.structuredContent.result.attemptId
    bindMember(rt, { conv: engConv, brief: launchBriefOf(disp), projectId, memberId: engId })
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.restate', expectedRevision: getRev(), requestId: 'r2-b05-rest-1', payload: { taskId: 't-env', attemptId: attId, implements: 'env', acceptance: 'ac-1', excluded: 'none' } }, _meta: meta(engConv) })

    const bad = await rt.callTool({
      name: 'specodev_verify',
      arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'r2-b05-ver-bad', payload: { taskId: 't-env', attemptId: attId, snapshotId: 'snap-x', commandId: 'badVer' } },
      _meta: meta(engConv),
    })
    const badRes = bad.structuredContent.result
    assert.equal(badRes.outcome, 'start_failed', JSON.stringify(badRes))
    assert.equal(badRes.status, 'not_run')
    assert.equal(badRes.exitCode, null)
    assert.match(badRes.failureReason, /toolVersion expected nonexistent-v888/u)
    assert.equal(badRes.observedEnv.measured.toolVersion, process.version, 'measured runtime version recorded separately from declared constraint')
    assert.equal(badRes.observedEnv.envConstraints.toolVersion, 'nonexistent-v888')
    assert.equal(rt.ledger.getEvidence(projectId, badRes.evidenceId).status, 'not_run')

    const good = await rt.callTool({
      name: 'specodev_verify',
      arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'r2-b05-ver-good', payload: { taskId: 't-env', attemptId: attId, snapshotId: 'snap-x', commandId: 'goodVer' } },
      _meta: meta(engConv),
    })
    const goodRes = good.structuredContent.result
    assert.equal(goodRes.status, 'passed', JSON.stringify(goodRes))
    assert.equal(goodRes.outcome, 'exited')
    assert.equal(goodRes.observedEnv.toolVersion, process.version)
    assert.ok(goodRes.envDigest)
  } finally {
    rt.close()
    env.cleanup()
  }
})

// ============================================================================
// B01 pure normative change + rerun / complete D03 proof; B02 changed inputs;
// B06 runtime long review text and evidence D03 fields.
// ============================================================================
test('B01 + B02 + B06: pure norm wording change needs D03 proof/rerun, complete proof restores without requirement bump; later changed inputs invalidate old snapshot receipts and archives; long review fields + evidence D03 fields are retrievable', async () => {
  const env = makeEnv('specodev-r2-b01-')
  const skillDir = join(env.workspace, '.agents', 'skills', 'pricing-quality')
  mkdirSync(skillDir, { recursive: true })
  const skillPath = join(skillDir, 'SKILL.md')
  writeFileSync(skillPath, '---\nname: pricing-quality\ndescription: pricing guard\n---\n# Pricing Guard v1\n- Validate finite inputs\n', 'utf8')
  writeFileSync(join(env.workspace, 'src', 'math.js'), 'export function add(a, b) { return a + b }\n', 'utf8')
  writeFileSync(join(env.workspace, 'test', 'math.test.js'),
    "import assert from 'node:assert/strict'\nimport test from 'node:test'\nimport { add } from '../src/math.js'\ntest('add finite', () => { assert.equal(add(2, 3), 5) })\n", 'utf8')

  const rt = createAntigravityRuntime({
    pluginRoot: agyRoot,
    dataDir: env.dataDir,
    skillRoots: [{ dir: join(env.workspace, '.agents', 'skills'), source: 'workspace' }, { dir: env.skillRoot, source: 'custom' }],
  })
  const rootConv = 'conv-r2-b01-root'
  const capConv = 'conv-r2-b01-cap'
  const engConv = 'conv-r2-b01-eng'
  const revConv = 'conv-r2-b01-rev'
  try {
    const { projectId } = await bootTeam(rt, {
      rootConv, capConv, workspace: env.workspace,
      requirement: {
        title: 'Finite add v1', sourceRefs: ['doc:finite-add-v1'],
        acceptanceCriteria: [{ id: 'ac-1', text: 'add returns finite sum', commandIds: ['unit'] }],
      },
      roleSkills: { engineer: ['pricing-quality'], reviewer: ['pricing-quality'] },
      maxEngineers: 2,
    })
    const getRev = () => rt.ledger.getProject(projectId).revision
    const unitCmd = { id: 'unit', executable: process.execPath, args: ['--test', 'test/math.test.js'] }
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'r2-b01-sc-eng', payload: { role: 'engineer', count: 1, reason: 'impl' } }, _meta: meta(capConv) })
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'r2-b01-sc-rev', payload: { role: 'reviewer', count: 2, reason: 'review' } }, _meta: meta(capConv) })
    const engineers = rt.ledger.listMembers(projectId).filter((m) => m.role === 'engineer')
    const reviewers = rt.ledger.listMembers(projectId).filter((m) => m.role === 'reviewer')
    assert.equal(engineers.length, 1)
    assert.equal(reviewers.length, 2)
    const engId = engineers[0].id
    const revId = reviewers[0].id

    await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'r2-b01-add-impl',
        payload: {
          id: 't-impl', requirementId: 'req-session', title: 'Implement finite add', kind: 'implementation',
          inScope: ['src/math.js'], acceptanceCriteria: [{ id: 'ac-1', text: 'add returns finite sum', commandIds: ['unit'] }],
          verifyCommands: [unitCmd],
        },
      },
      _meta: meta(capConv),
    })
    await rt.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'r2-b01-add-rev1', payload: { id: 't-rev1', requirementId: 'req-session', title: 'Review v1', kind: 'review', dependencies: ['t-impl'], verifyCommands: [unitCmd] } },
      _meta: meta(capConv),
    })
    // Pre-create later review tasks so the requirement-wide frozen command manifest
    // stays stable while we exercise pure normative wording changes and live input drift.
    await rt.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'r2-b01-add-rev0', payload: { id: 't-rev2', requirementId: 'req-session', title: 'Review v2 under norm wording change', kind: 'review', dependencies: ['t-impl'], verifyCommands: [unitCmd] } },
      _meta: meta(capConv),
    })
    await rt.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'r2-b01-add-rev3', payload: { id: 't-rev3', requirementId: 'req-session', title: 'Review v3 proof', kind: 'review', dependencies: ['t-impl'], verifyCommands: [unitCmd] } },
      _meta: meta(capConv),
    })
    await rt.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'r2-b02-add-rev4', payload: { id: 't-rev4', requirementId: 'req-session', title: 'Review old receipt against changed source', kind: 'review', dependencies: ['t-impl'], verifyCommands: [unitCmd] } },
      _meta: meta(capConv),
    })
    const dispImpl = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'r2-b01-disp-impl1', payload: { taskId: 't-impl', memberId: engId } }, _meta: meta(capConv) })
    const attImpl = dispImpl.structuredContent.result.attemptId
    bindMember(rt, { conv: engConv, brief: launchBriefOf(dispImpl), projectId, memberId: engId })
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.restate', expectedRevision: getRev(), requestId: 'r2-b01-rest-impl1', payload: { taskId: 't-impl', attemptId: attImpl, implements: 'add', acceptance: 'ac-1', excluded: 'none' } }, _meta: meta(engConv) })
    const ver1 = await rt.callTool({ name: 'specodev_verify', arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'r2-b01-ver-unit1', payload: { taskId: 't-impl', attemptId: attImpl, snapshotId: 'snap-req', commandId: 'unit' } }, _meta: meta(engConv) })
    assert.equal(ver1.structuredContent.result.status, 'passed', JSON.stringify(ver1.structuredContent))
    const ev1 = ver1.structuredContent.result.evidenceId
    const snap1 = ver1.structuredContent.result.snapshotId
    assert.ok(ver1.structuredContent.result.normativeSetDigest, 'execution fact binds normative set digest')
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.result', expectedRevision: getRev(), requestId: 'r2-b01-res-impl1', payload: { taskId: 't-impl', attemptId: attImpl, status: 'completed', summary: 'add done', evidenceIds: [ev1] } }, _meta: meta(engConv) })
    await rt.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })

    const longBasis = `START${'x'.repeat(650)}TAIL`
    const dispRev1 = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'r2-b01-disp-rev1', payload: { taskId: 't-rev1', memberId: revId } }, _meta: meta(capConv) })
    const attRev1 = dispRev1.structuredContent.result.attemptId
    const refsV1 = mountedRefsOf(dispRev1)
    bindMember(rt, { conv: revConv, brief: launchBriefOf(dispRev1), projectId, memberId: revId })
    const draft1 = await rt.callTool({
      name: 'specodev_review',
      arguments: {
        projectId, type: 'review.draft', expectedRevision: getRev(), requestId: 'r2-b01-draft-v1',
        payload: {
          taskId: 't-rev1', attemptId: attRev1, snapshotId: snap1,
          criteria: [{ criterionId: 'ac-1', status: 'passed', commandIds: ['unit'], evidenceIds: [ev1], reason: 'verified finite add', businessBasis: longBasis, normativeCheck: 'pricing-quality v1 reviewed' }],
          findings: [], normativeRefs: refsV1, evidenceIds: [ev1],
        },
      },
      _meta: meta(revConv),
    })
    assert.equal(draft1.structuredContent.ok, true, JSON.stringify(draft1.structuredContent))
    const rev1Id = draft1.structuredContent.result.review.id
    const fin1 = await rt.callTool({ name: 'specodev_review', arguments: { projectId, type: 'review.finalize', expectedRevision: getRev(), requestId: 'r2-b01-fin-v1', payload: { draftId: rev1Id, verdict: 'pass', reason: 'v1 accepted', evidenceIds: [ev1] } }, _meta: meta(revConv) })
    assert.equal(fin1.structuredContent.ok, true, JSON.stringify(fin1.structuredContent))
    await rt.handleStopHook({ conversationId: revConv, rawEvent: { hookEventName: 'Stop' } })
    assert.equal(rt.acceptance.assertRequirementAccepted(projectId, 'req-session', snap1).specVersion, 1)

    // B06 runtime: long review rationale is stored and returned intact, field chunks reconstruct.
    const reviewsPage = await rt.callTool({ name: 'specodev_snapshot', arguments: { projectId, section: 'reviews', limit: 10 }, _meta: meta(capConv) })
    assert.equal(reviewsPage.structuredContent.ok, true)
    const revItem = reviewsPage.structuredContent.items.find((r) => r.id === rev1Id)
    assert.equal(revItem.criteria[0].businessBasis, longBasis, 'long review businessBasis tail must not be clipped before pagination')
    let assembledBasis = ''
    let fieldCursor = null
    for (let i = 0; i < 10; i += 1) {
      const fieldRes = await rt.callTool({
        name: 'specodev_snapshot',
        arguments: fieldCursor ? { projectId, cursor: fieldCursor } : { projectId, section: 'reviews', itemId: rev1Id, field: 'criteria.ac-1.businessBasis', maxChars: 200 },
        _meta: meta(capConv),
      })
      assert.equal(fieldRes.structuredContent.ok, true, JSON.stringify(fieldRes.structuredContent))
      const parsedText = JSON.parse(fieldRes.content[0].text)
      assert.equal(parsedText.fieldText ?? parsedText.textChunk, fieldRes.structuredContent.fieldText)
      assembledBasis += fieldRes.structuredContent.fieldText
      if (!fieldRes.structuredContent.hasMoreChars) break
      fieldCursor = fieldRes.structuredContent.nextCursor
    }
    assert.equal(assembledBasis, longBasis, 'field/offset retrieval reconstructs exact redacted review basis')
    const evidencePage = await rt.callTool({ name: 'specodev_snapshot', arguments: { projectId, section: 'evidence', snapshotId: snap1, limit: 10 }, _meta: meta(capConv) })
    const evPageItem = evidencePage.structuredContent.items.find((e) => e.id === ev1)
    assert.ok(evPageItem.inputsDigest, JSON.stringify(evPageItem))
    assert.ok(evPageItem.envDigest, JSON.stringify(evPageItem))
    assert.ok(evPageItem.d03Comparison?.previous?.inputsDigest, JSON.stringify(evPageItem.d03Comparison))
    assert.ok(evPageItem.d03Comparison?.current, JSON.stringify(evPageItem.d03Comparison))

    // B01 pure normative wording change (NO requirement title/source/specVersion update).
    const reqBefore = rt.ledger.getRequirement(projectId, 'req-session')
    writeFileSync(skillPath, '---\nname: pricing-quality\ndescription: pricing guard\n---\n# Pricing Guard v2\n- Validate finite inputs before computation (clarified wording)\n', 'utf8')
    assert.throws(
      () => rt.acceptance.assertRequirementAccepted(projectId, 'req-session', snap1),
      (err) => err?.code === 'NORMATIVE_STALE' && /pricing-quality/u.test(err.message),
    )

    const dispRev2 = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'r2-b01-disp-rev2', payload: { taskId: 't-rev2', memberId: revId } }, _meta: meta(capConv) })
    assert.equal(dispRev2.structuredContent.ok, true, JSON.stringify(dispRev2.structuredContent))
    const attRev2 = dispRev2.structuredContent.result.attemptId
    const refsV2 = mountedRefsOf(dispRev2)
    assert.notDeepEqual(refsV2.find((r) => r.name === 'pricing-quality')?.contentDigest, refsV1.find((r) => r.name === 'pricing-quality')?.contentDigest)

    // Pure norm change WITHOUT proof must be rejected instead of silently passing.
    const draftNoProof = await rt.callTool({
      name: 'specodev_review',
      arguments: {
        projectId, type: 'review.draft', expectedRevision: getRev(), requestId: 'r2-b01-draft-noproof',
        payload: {
          taskId: 't-rev2', attemptId: attRev2, snapshotId: snap1,
          criteria: [{ criterionId: 'ac-1', status: 'passed', commandIds: ['unit'], evidenceIds: [ev1], reason: 're-adjudicated under v2', businessBasis: 'norm wording only', normativeCheck: 'pricing-quality v2 wording checked' }],
          findings: [], normativeRefs: refsV2, evidenceIds: [ev1],
        },
      },
      _meta: meta(revConv),
    })
    assert.equal(draftNoProof.isError, true, JSON.stringify(draftNoProof.structuredContent))
    assert.equal(draftNoProof.structuredContent.error.code, 'EVIDENCE_REUSE_UNPROVEN')
    assert.match(draftNoProof.structuredContent.error.message, /normative|D03|reuse/iu)

    // Rerun the affected command on this review attempt under the new normative set -> fresh receipt, no proof needed.
    const verFresh = await rt.callTool({
      name: 'specodev_verify',
      arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'r2-b01-ver-fresh2', payload: { taskId: 't-rev2', attemptId: attRev2, snapshotId: snap1, commandId: 'unit' } },
      _meta: meta(revConv),
    })
    assert.equal(verFresh.structuredContent.result.status, 'passed', JSON.stringify(verFresh.structuredContent))
    const evFresh = verFresh.structuredContent.result.evidenceId
    assert.notEqual(evFresh, ev1)
    const draftFresh = await rt.callTool({
      name: 'specodev_review',
      arguments: {
        projectId, type: 'review.draft', expectedRevision: getRev(), requestId: 'r2-b01-draft-fresh2',
        payload: {
          taskId: 't-rev2', attemptId: attRev2, snapshotId: snap1,
          criteria: [{ criterionId: 'ac-1', status: 'passed', commandIds: ['unit'], evidenceIds: [evFresh], reason: 'fresh rerun under pricing-quality v2', businessBasis: 'no business change', normativeCheck: 'pricing-quality v2 reviewed and rerun' }],
          findings: [], normativeRefs: refsV2, evidenceIds: [evFresh],
        },
      },
      _meta: meta(revConv),
    })
    assert.equal(draftFresh.structuredContent.ok, true, JSON.stringify(draftFresh.structuredContent))
    const finFresh = await rt.callTool({ name: 'specodev_review', arguments: { projectId, type: 'review.finalize', expectedRevision: getRev(), requestId: 'r2-b01-fin-fresh2', payload: { draftId: draftFresh.structuredContent.result.review.id, verdict: 'pass', reason: 'rerun under new norm', evidenceIds: [evFresh] } }, _meta: meta(revConv) })
    assert.equal(finFresh.structuredContent.ok, true, JSON.stringify(finFresh.structuredContent))
    await rt.handleStopHook({ conversationId: revConv, rawEvent: { hookEventName: 'Stop' } })
    const acceptedAfterRerun = rt.acceptance.assertRequirementAccepted(projectId, 'req-session', snap1)
    assert.equal(acceptedAfterRerun.specVersion, 1, 'pure norm change must not require requirement version/title update')
    assert.equal(rt.ledger.getRequirement(projectId, 'req-session').title, reqBefore.title)
    assert.ok(rt.ledger.listReviews(projectId).some((r) => r.id === rev1Id), 'old review preserved as history')

    // Second pure normative wording change: complete 4-part D03 proof on ev1 recovers without requirement update.
    writeFileSync(skillPath, '---\nname: pricing-quality\ndescription: pricing guard\n---\n# Pricing Guard v3\n- Validate finite inputs and document red lines\n', 'utf8')
    assert.throws(
      () => rt.acceptance.assertRequirementAccepted(projectId, 'req-session', snap1),
      (err) => err?.code === 'NORMATIVE_STALE',
    )
    const revId2 = reviewers[1].id
    const revConv2 = 'conv-r2-b01-rev2'
    const dispRev3 = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'r2-b01-disp-rev3', payload: { taskId: 't-rev3', memberId: revId2 } }, _meta: meta(capConv) })
    assert.equal(dispRev3.structuredContent.ok, true, JSON.stringify(dispRev3.structuredContent))
    const attRev3 = dispRev3.structuredContent.result.attemptId
    const refsV3 = mountedRefsOf(dispRev3)
    bindMember(rt, { conv: revConv2, brief: launchBriefOf(dispRev3), projectId, memberId: revId2 })
    const ev1Row = rt.ledger.getEvidence(projectId, ev1)
    const unitDigest = computeVerifyCommandDigest(unitCmd)
    const proofForEv1 = {
      evidenceId: ev1,
      targetTaskId: 't-impl',
      criterionIds: ['ac-1'],
      inputs: { previousDigest: ev1Row.inputsDigest, currentDigest: ev1Row.inputsDigest, basis: 'same frozen business inputs; only normative wording changed' },
      command: { commandId: 'unit', previousDigest: unitDigest, currentDigest: ev1Row.commandDigest, basis: 'identical frozen unit command definition' },
      environment: { previousDigest: ev1Row.envDigest, currentDigest: ev1Row.envDigest, basis: 'identical host OS/Node environment' },
      scope: { previousTargetTaskId: 't-impl', currentTargetTaskId: 't-impl', previousInScope: ['src/math.js'], currentInScope: ['src/math.js'], basis: 'same target task and inScope' },
    }
    const draftProof = await rt.callTool({
      name: 'specodev_review',
      arguments: {
        projectId, type: 'review.draft', expectedRevision: getRev(), requestId: 'r2-b01-draft-proof3',
        payload: {
          taskId: 't-rev3', attemptId: attRev3, snapshotId: snap1,
          criteria: [{ criterionId: 'ac-1', status: 'passed', commandIds: ['unit'], evidenceIds: [ev1], reason: 'independent v3 adjudication with D03 proof', businessBasis: 'finite add unchanged', normativeCheck: 'pricing-quality v3 wording diff reviewed; no behavioral red line added' }],
          findings: [], normativeRefs: refsV3, evidenceIds: [ev1], evidenceReuseProofs: [proofForEv1],
        },
      },
      _meta: meta(revConv2),
    })
    assert.equal(draftProof.structuredContent.ok, true, JSON.stringify(draftProof.structuredContent))
    const finProof = await rt.callTool({ name: 'specodev_review', arguments: { projectId, type: 'review.finalize', expectedRevision: getRev(), requestId: 'r2-b01-fin-proof3', payload: { draftId: draftProof.structuredContent.result.review.id, verdict: 'pass', reason: 'v3 independent re-adjudication with complete D03 proof', evidenceIds: [ev1] } }, _meta: meta(revConv2) })
    assert.equal(finProof.structuredContent.ok, true, JSON.stringify(finProof.structuredContent))
    await rt.handleStopHook({ conversationId: revConv2, rawEvent: { hookEventName: 'Stop' } })
    assert.equal(rt.acceptance.assertRequirementAccepted(projectId, 'req-session', snap1).specVersion, 1, 'complete proof restores acceptance without spec bump')

    // B02 environment dimension: live environment mismatch/unmeasurable invalidates reuse even when inputs match.
    const envRow = rt.ledger.getEvidence(projectId, ev1)
    const changedEnvDigest = envRow.envDigest === 'f'.repeat(64) ? 'e'.repeat(64) : 'f'.repeat(64)
    const envChangedAcceptance = createAcceptance({
      ledger: rt.ledger,
      evidenceStore: rt.evidenceStore,
      resolveCurrentInputsDigest: () => envRow.inputsDigest,
      resolveCurrentEnvDigest: () => changedEnvDigest,
    })
    assert.throws(
      () => envChangedAcceptance.assertRequirementAccepted(projectId, 'req-session', snap1),
      (err) => err?.code === 'EVIDENCE_REUSE_UNPROVEN' && /environment/iu.test(err.message),
    )
    assert.equal(envChangedAcceptance.projectRequirementAcceptance(projectId, 'req-session').accepted, false)
    const envUnmeasuredAcceptance = createAcceptance({
      ledger: rt.ledger,
      evidenceStore: rt.evidenceStore,
      resolveCurrentInputsDigest: () => envRow.inputsDigest,
      resolveCurrentEnvDigest: () => null,
    })
    assert.throws(
      () => envUnmeasuredAcceptance.assertRequirementAccepted(projectId, 'req-session', snap1),
      (err) => err?.code === 'EVIDENCE_REUSE_UNPROVEN' && /environment/iu.test(err.message),
    )

    // B02: requirement v2 + actual source change after receipt capture; old snapshot/receipt/proof must NOT pass.
    const reqUpdate = await rt.callTool({
      name: 'specodev_plan',
      arguments: {
        projectId, type: 'requirement.update', expectedRevision: getRev(), requestId: 'r2-b02-req-update',
        payload: {
          requirementId: 'req-session',
          title: 'Finite add v2',
          reason: 'contract clarification bump to v2',
          decisionBasis: 'input change must invalidate old proof',
        },
      },
      _meta: meta(capConv),
    })
    assert.equal(reqUpdate.structuredContent.ok, true, JSON.stringify(reqUpdate.structuredContent))
    writeFileSync(join(env.workspace, 'src', 'math.js'), 'export function add(a, b) { return 42 }\n', 'utf8')
    // reviewer revId2 still has active attempt t-rev3? It was settled via stop hook finalize? review.finalize completes attempt? verified in earlier patterns; use reviewer 1 if needed.
    const reviewersNow = rt.ledger.listMembers(projectId).filter((m) => m.role === 'reviewer' && m.activity === 'idle')
    const chosenRev = reviewersNow[0]
    assert.ok(chosenRev, JSON.stringify(rt.ledger.listMembers(projectId).filter((m) => m.role === 'reviewer')))
    const revConvUse = chosenRev.id === revId ? revConv : revConv2
    const dispRev4 = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'r2-b02-disp-rev4', payload: { taskId: 't-rev4', memberId: chosenRev.id } }, _meta: meta(capConv) })
    assert.equal(dispRev4.structuredContent.ok, true, JSON.stringify(dispRev4.structuredContent))
    const attRev4 = dispRev4.structuredContent.result.attemptId
    const refsV4 = mountedRefsOf(dispRev4)
    const staleProof = {
      evidenceId: ev1,
      targetTaskId: 't-impl',
      criterionIds: ['ac-1'],
      inputs: { previousDigest: ev1Row.inputsDigest, currentDigest: ev1Row.inputsDigest, basis: 'copied old snapshot digest' },
      command: { commandId: 'unit', previousDigest: unitDigest, currentDigest: ev1Row.commandDigest, basis: 'same command' },
      environment: { previousDigest: ev1Row.envDigest, currentDigest: ev1Row.envDigest, basis: 'same old env value' },
      scope: { previousTargetTaskId: 't-impl', currentTargetTaskId: 't-impl', previousInScope: ['src/math.js'], currentInScope: ['src/math.js'], basis: 'same scope' },
    }
    const draftCurrent = await rt.callTool({
      name: 'specodev_review',
      arguments: {
        projectId, type: 'review.draft', expectedRevision: getRev(), requestId: 'r2-b02-draft-current',
        payload: {
          taskId: 't-rev4', attemptId: attRev4, snapshotId: snap1,
          criteria: [{ criterionId: 'ac-1', status: 'passed', commandIds: ['unit'], evidenceIds: [ev1], reason: 'reuse old receipt against changed input', businessBasis: 'claimed unchanged', normativeCheck: 'claimed unchanged' }],
          findings: [], normativeRefs: refsV4, evidenceIds: [ev1], evidenceReuseProofs: [staleProof],
        },
      },
      _meta: meta(revConvUse),
    })
    assert.equal(draftCurrent.isError, true, JSON.stringify(draftCurrent.structuredContent))
    assert.equal(draftCurrent.structuredContent.error.code, 'EVIDENCE_REUSE_UNPROVEN')
    assert.match(draftCurrent.structuredContent.error.message, /inputs|changed|re-run/iu)
    // Close the rejected review attempt cleanly so acceptance is blocked by stale proof/version, not merely active work.
    const failedRev4 = await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.result', expectedRevision: getRev(), requestId: 'r2-b02-res-fail-rev4',
        payload: { taskId: 't-rev4', attemptId: attRev4, status: 'failed', summary: 'stale receipt rejected against changed input', failure: { kind: 'verification_failure', message: 'old receipt inputs changed' } },
      },
      _meta: meta(revConvUse),
    })
    assert.equal(failedRev4.structuredContent.ok, true, JSON.stringify(failedRev4.structuredContent))
    await rt.handleStopHook({ conversationId: revConvUse, rawEvent: { hookEventName: 'Stop' } })
    assert.throws(
      () => rt.acceptance.assertRequirementAccepted(projectId, 'req-session', snap1),
      (err) => ['SPEC_VERSION_STALE', 'EVIDENCE_REUSE_UNPROVEN', 'ACCEPTANCE_BLOCKED'].includes(err?.code),
    )
    assert.equal(rt.control.getSnapshot({ kind: 'user' }, { projectId }).requirementTraceability['req-session'].accepted, false)
    const memory = readWorkspaceMemory(env.workspace, { ledger: rt.ledger, acceptance: rt.acceptance })
    assert.equal(memory.specs.filter((s) => s.status === 'accepted').length, 0, 'changed inputs must not leave accepted archive memory')
  } finally {
    rt.close()
    env.cleanup()
  }
})

// ============================================================================
// B03 public-tool plan decisions + dual implementers; B04 handoff trusted refs;
// B09 conflict occupant/recovery through public tool response.
// ============================================================================
test('B03 + B04 + B09: public tools persist decisions with actor-derived decidedBy and partial blocking, handoff rejects unreadable/tampered evidence, FILE_BUSY returns sanitized occupant/recovery', async () => {
  const env = makeEnv('specodev-r2-b0349-')
  const contractSkillDir = join(env.workspace, '.agents', 'skills', 'contract-v1')
  mkdirSync(contractSkillDir, { recursive: true })
  writeFileSync(join(contractSkillDir, 'SKILL.md'), '---\nname: contract-v1\ndescription: shared contract\n---\n# Contract v1\n- amount-unit enum { CNY, USD }\n- invalid unit error sample: 400 INVALID_UNIT\n', 'utf8')
  const rt = createAntigravityRuntime({ pluginRoot: agyRoot, dataDir: env.dataDir, skillRoots: [{ dir: join(env.workspace, '.agents', 'skills'), source: 'workspace' }, { dir: env.skillRoot, source: 'custom' }] })
  const rootConv = 'conv-r2-b03-root'
  const capConv = 'conv-r2-b03-cap'
  try {
    const { projectId } = await bootTeam(rt, {
      rootConv, capConv, workspace: env.workspace,
      requirement: { title: 'Shared contract and layout', acceptanceCriteria: [{ id: 'ac-1', text: 'contract and layout work', commandIds: ['unit'] }] },
      roleSkills: { engineer: ['contract-v1'], reviewer: ['contract-v1'] },
      maxEngineers: 6,
    })
    const getRev = () => rt.ledger.getProject(projectId).revision
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'r2-b03-sc-eng6', payload: { role: 'engineer', count: 6, reason: 'parallel tasks' } }, _meta: meta(capConv) })
    const engs = rt.ledger.listMembers(projectId).filter((m) => m.role === 'engineer')
    assert.equal(engs.length, 6)
    const [engLayout, engRound, engFront, engBack, engHold, engRival] = engs.map((m) => m.id)
    const unitCmd = { id: 'unit', executable: process.execPath, args: ['-e', 'console.log("hold-check-output")'] }

    // B03: public plan.save with pending decisions; actor-derived decidedBy later.
    const plan1 = await rt.callTool({
      name: 'specodev_plan',
      arguments: {
        projectId, type: 'plan.save', expectedRevision: getRev(), requestId: 'r2-b03-plan-1',
        payload: {
          goal: 'resolve rounding policy and implement shared contract',
          steps: [{ id: 's1', text: '实现舍入相关结算' }, { id: 's2', text: '实现独立页面布局' }, { id: 's3', text: '实现前后端共享契约' }],
          decisions: [{ id: 'dec-round', question: '金额舍入规则与 amount-unit 枚举契约？', status: 'pending' }],
        },
      },
      _meta: meta(capConv),
    })
    assert.equal(plan1.structuredContent.ok, true, JSON.stringify(plan1.structuredContent))
    assert.equal(plan1.structuredContent.result.plan.decisions[0].status, 'pending')

    const addTasks = [
      { id: 't-round', title: '金额舍入实现', inScope: ['src/round.js'], decisionRefs: ['dec-round'] },
      { id: 't-layout', title: '独立页面布局', inScope: ['src/layout.js'] },
      { id: 't-contract-a', title: '共享契约实现 A', inScope: ['src/contract-a.js'], decisionRefs: ['dec-round'], skills: ['contract-v1'] },
      { id: 't-contract-b', title: '共享契约实现 B', inScope: ['src/contract-b.js'], decisionRefs: ['dec-round'], skills: ['contract-v1'] },
      { id: 't-hold', title: '占用共享文件', inScope: ['src/shared.js'] },
      { id: 't-rival', title: '竞争共享文件', inScope: ['src/shared.js'] },
    ]
    for (let i = 0; i < addTasks.length; i += 1) {
      const t = addTasks[i]
      const res = await rt.callTool({
        name: 'specodev_task',
        arguments: {
          projectId, type: 'task.add', expectedRevision: getRev(), requestId: `r2-b03-add-t${i + 1}`,
          payload: {
            id: t.id, requirementId: 'req-session', title: t.title, kind: 'implementation',
            inScope: t.inScope, ...(t.decisionRefs ? { decisionRefs: t.decisionRefs } : {}),
            ...(t.skills ? { skills: t.skills } : {}),
            acceptanceCriteria: [{ id: 'ac-1', text: 'contract and layout work', commandIds: ['unit'] }],
            verifyCommands: [unitCmd],
          },
        },
        _meta: meta(capConv),
      })
      assert.equal(res.structuredContent.ok, true, JSON.stringify(res.structuredContent))
    }
    // Tool description exposes decisions/decisionRefs protocol.
    const tools = rt.listTools()
    const planTool = tools.find((t) => t.name === 'specodev_plan')
    const taskTool = tools.find((t) => t.name === 'specodev_task')
    assert.match(planTool.description, /decision/iu)
    assert.match(taskTool.description, /decisionRefs/u)

    // Pending decision blocks ONLY dependent task; independent layout dispatch succeeds.
    const blockedRound = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'r2-b03-disp-blocked', payload: { taskId: 't-round', memberId: engRound } }, _meta: meta(capConv) })
    assert.equal(blockedRound.isError, true, JSON.stringify(blockedRound.structuredContent))
    assert.equal(blockedRound.structuredContent.error.code, 'DECISION_PENDING')
    assert.ok(blockedRound.structuredContent.error.decisionIds?.includes('dec-round'), JSON.stringify(blockedRound.structuredContent.error))
    assert.ok(blockedRound.structuredContent.error.recoveryCondition, JSON.stringify(blockedRound.structuredContent.error))
    const layoutDisp = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'r2-b03-disp-layout', payload: { taskId: 't-layout', memberId: engLayout } }, _meta: meta(capConv) })
    assert.equal(layoutDisp.structuredContent.ok, true, JSON.stringify(layoutDisp.structuredContent))

    // Answer decision through public plan.save; caller cannot spoof decidedBy.
    const plan2 = await rt.callTool({
      name: 'specodev_plan',
      arguments: {
        projectId, type: 'plan.save', expectedRevision: getRev(), requestId: 'r2-b03-plan-2',
        payload: {
          goal: 'resolve rounding policy and implement shared contract',
          steps: [{ id: 's1', text: '实现舍入相关结算', taskIds: ['t-round'] }, { id: 's2', text: '实现独立页面布局', taskIds: ['t-layout'] }, { id: 's3', text: '实现前后端共享契约', taskIds: ['t-contract-a', 't-contract-b'] }],
          decisions: [{
            id: 'dec-round',
            question: '金额舍入规则与 amount-unit 枚举契约？',
            status: 'decided',
            answer: '统一四舍五入到分；共享契约 amount-unit v1 = { CNY, USD }；错误样例：未知单位返回 400 INVALID_UNIT',
            decisionBasis: '产品与前后端共同确认',
            decidedBy: 'spoofed-caller',
          }],
        },
      },
      _meta: meta(capConv),
    })
    assert.equal(plan2.structuredContent.ok, true, JSON.stringify(plan2.structuredContent))
    const captain = rt.ledger.listMembers(projectId).find((m) => m.role === 'captain')
    const decided = plan2.structuredContent.result.plan.decisions.find((d) => d.id === 'dec-round')
    assert.equal(decided.status, 'decided')
    assert.equal(decided.decidedBy, `member:${captain.id}`, 'decidedBy must come from host actor, not caller payload')
    assert.ok(decided.affectedTaskIds.includes('t-round') && decided.affectedTaskIds.includes('t-contract-a') && decided.affectedTaskIds.includes('t-contract-b'), JSON.stringify(decided.affectedTaskIds))
    const roundDisp = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'r2-b03-disp-round', payload: { taskId: 't-round', memberId: engRound } }, _meta: meta(capConv) })
    assert.equal(roundDisp.structuredContent.ok, true, JSON.stringify(roundDisp.structuredContent))
    // Two implementers share the same contract skill content digest after decision answered.
    const dispA = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'r2-b03-disp-ca', payload: { taskId: 't-contract-a', memberId: engFront } }, _meta: meta(capConv) })
    const dispB = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'r2-b03-disp-cb', payload: { taskId: 't-contract-b', memberId: engBack } }, _meta: meta(capConv) })
    assert.equal(dispA.structuredContent.ok, true, JSON.stringify(dispA.structuredContent))
    assert.equal(dispB.structuredContent.ok, true, JSON.stringify(dispB.structuredContent))
    const contractA = mountedRefsOf(dispA).find((r) => r.name === 'contract-v1')
    const contractB = mountedRefsOf(dispB).find((r) => r.name === 'contract-v1')
    assert.ok(contractA?.contentDigest && contractA.contentDigest === contractB?.contentDigest)

    // B09: public conflict response carries sanitized occupant and recovery condition.
    const holdRes = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'r2-b09-disp-hold', payload: { taskId: 't-hold', memberId: engHold } }, _meta: meta(capConv) })
    assert.equal(holdRes.structuredContent.ok, true, JSON.stringify(holdRes.structuredContent))
    const holdAttempt = holdRes.structuredContent.result.attemptId
    const holdMember = holdRes.structuredContent.result.launch?.memberId ?? holdRes.structuredContent.result.invocation?.memberId ?? engHold
    const rival = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'r2-b09-disp-rival', payload: { taskId: 't-rival', memberId: engRival } }, _meta: meta(capConv) })
    assert.equal(rival.isError, true, JSON.stringify(rival.structuredContent))
    assert.equal(rival.structuredContent.error.code, 'FILE_BUSY')
    assert.equal(rival.structuredContent.error.occupant.taskId, 't-hold')
    assert.equal(rival.structuredContent.error.occupant.attemptId, holdAttempt)
    assert.equal(rival.structuredContent.error.occupant.memberId, holdMember)
    assert.ok(rival.structuredContent.error.recoveryCondition, JSON.stringify(rival.structuredContent.error))
    assert.match(rival.structuredContent.error.resourceKey, /^file:src\/shared\.js$/u)
    assert.equal(JSON.stringify(rival.structuredContent).includes(env.workspace), false, 'error response must not leak absolute workspace paths')

    // B04: handoff referencing real evidence rejects unreadable/tampered artifact until restored.
    const holdExp = rt.ledger.getAttempt(projectId, holdAttempt)
    const holdMemberObj = rt.ledger.getMember(projectId, holdExp.memberId)
    const holdConv = 'conv-r2-b04-hold'
    // Bind/accept persistent session or use a fresh binding for this active attempt
    const holdBrief = launchBriefOf(holdRes)
    if (holdBrief) bindMember(rt, { conv: holdConv, brief: holdBrief, projectId, memberId: holdExp.memberId })
    const verHold = await rt.callTool({
      name: 'specodev_verify',
      arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'r2-b04-ver-hold', payload: { taskId: 't-hold', attemptId: holdAttempt, snapshotId: 'snap-req', commandId: 'unit' } },
      _meta: meta(holdConv),
    })
    assert.equal(verHold.structuredContent.ok, true, JSON.stringify(verHold.structuredContent))
    assert.equal(verHold.structuredContent.result.status, 'passed', JSON.stringify(verHold.structuredContent))
    const evHold = verHold.structuredContent.result.evidenceId
    const receipt = rt.evidenceStore.get(evHold)
    assert.ok(receipt?.artifactRefs?.length > 0)
    const artifactAbs = join(rt.evidenceStore.artifactRoot, receipt.artifactRefs[0].relativePath)
    const originalBytes = readFileSync(artifactAbs)

    const handoff = rt.ledger.createHandoff({
      projectId, expectedRevision: getRev(), kind: 'captain_assignment', toTaskId: 't-hold', toAttemptId: holdAttempt,
      package: { goal: 'handoff with real verification evidence', verificationEvidenceIds: [evHold] },
    }).handoff

    rmSync(artifactAbs, { force: true })
    const receiveDeleted = await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'handoff.receive', expectedRevision: getRev(), requestId: 'r2-b04-ho-recv-del', payload: { handoffId: handoff.id, attemptId: holdAttempt } }, _meta: meta(holdConv) })
    assert.equal(receiveDeleted.isError, true, JSON.stringify(receiveDeleted.structuredContent))
    assert.equal(receiveDeleted.structuredContent.error.code, 'EVIDENCE_UNREADABLE')
    assert.match(receiveDeleted.structuredContent.error.message, new RegExp(evHold, 'u'))
    assert.equal(rt.ledger.listHandoffs(projectId).find((h) => h.id === handoff.id).state, 'sent')
    assert.match(rt.ledger.listHandoffs(projectId).find((h) => h.id === handoff.id).blockedReason ?? '', /EVIDENCE_UNREADABLE/u)

    writeFileSync(artifactAbs, originalBytes)
    const received = await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'handoff.receive', expectedRevision: getRev(), requestId: 'r2-b04-ho-recv-ok', payload: { handoffId: handoff.id, attemptId: holdAttempt } }, _meta: meta(holdConv) })
    assert.equal(received.structuredContent.ok, true, JSON.stringify(received.structuredContent))
    assert.equal(received.structuredContent.result.handoff.state, 'received')

    // Same-length tamper after receive must block handling.
    const tampered = Buffer.from(originalBytes)
    tampered[0] = tampered[0] === 0x41 ? 0x42 : 0x41
    writeFileSync(artifactAbs, tampered)
    assert.equal(tampered.length, originalBytes.length)
    const handledTampered = await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'handoff.handled', expectedRevision: getRev(), requestId: 'r2-b04-ho-handle-tamper', payload: { handoffId: handoff.id, attemptId: holdAttempt } }, _meta: meta(holdConv) })
    assert.equal(handledTampered.isError, true, JSON.stringify(handledTampered.structuredContent))
    assert.equal(handledTampered.structuredContent.error.code, 'EVIDENCE_UNREADABLE')
    assert.equal(rt.ledger.listHandoffs(projectId).find((h) => h.id === handoff.id).state, 'received')

    writeFileSync(artifactAbs, originalBytes)
    const handled = await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'handoff.handled', expectedRevision: getRev(), requestId: 'r2-b04-ho-handle-ok', payload: { handoffId: handoff.id, attemptId: holdAttempt } }, _meta: meta(holdConv) })
    assert.equal(handled.structuredContent.ok, true, JSON.stringify(handled.structuredContent))
    assert.equal(handled.structuredContent.result.handoff.state, 'handled')
  } finally {
    rt.close()
    env.cleanup()
  }
})

// ============================================================================
// B09 scheduler tick carries same conflict details; B07 card/signature truth and
// actual rendered text; B08 plan-only/content-only/both resume messaging.
// ============================================================================
test('B09 scheduler + B07 panel projection/render + B08 resume change-type messaging', async () => {
  // B09 scheduler tick propagation (core scheduler).
  const tmp = mkdtempSync(join(tmpdir(), 'specodev-r2-sched-'))
  const ledger = openLedger(':memory:')
  try {
    let p = ledger.createProject({ id: 'p-sched', name: 'Sched', workspace: tmp, goal: 'conflict tick' })
    p = ledger.startProject(p.id, p.revision)
    const rev = () => ledger.getProject(p.id).revision
    ledger.addRequirement({ projectId: p.id, expectedRevision: rev(), id: 'r1', title: 'R', acceptanceCriteria: [{ id: 'ac-1', text: 'x' }] })
    ledger.addTask({ projectId: p.id, expectedRevision: rev(), id: 't-hold', requirementId: 'r1', title: 'Hold', kind: 'implementation', inScope: ['src/s.js'], acceptanceCriteria: [{ id: 'ac-1', text: 'x' }] })
    ledger.addTask({ projectId: p.id, expectedRevision: rev(), id: 't-rival', requirementId: 'r1', title: 'Rival', kind: 'implementation', inScope: ['src/s.js'], acceptanceCriteria: [{ id: 'ac-1', text: 'x' }] })
    for (const [id, role] of [['eng-a', 'engineer'], ['eng-b', 'engineer']]) {
      ledger.upsertMember({ projectId: p.id, expectedRevision: rev(), id, role, sessionId: `s-${id}`, activity: 'idle' })
    }
    ledger.startTask({ projectId: p.id, expectedRevision: rev(), taskId: 't-hold', memberId: 'eng-a' })
    const scheduler = createScheduler({
      ledger,
      host: { startMember: async () => { throw new Error('must not dispatch when blocked') } },
      requireToolGuard: false,
    })
    const tick = await scheduler.tick({ projectId: p.id })
    assert.equal(tick.dispatched.length, 0)
    const busy = tick.blocked.find((b) => b.code === 'FILE_BUSY')
    assert.ok(busy, JSON.stringify(tick.blocked))
    assert.equal(busy.occupant.taskId, 't-hold')
    assert.ok(busy.recoveryCondition, JSON.stringify(busy))
    assert.equal(JSON.stringify(busy).includes(tmp), false, 'scheduler blocker must not expose absolute path')
  } finally {
    ledger.close()
  }

  // B07: backend projection -> cards -> rendered text.
  const root = mkdtempSync(join(tmpdir(), 'specodev-r2-panel-'))
  const workspace = join(root, 'ws')
  const artifactRoot = join(root, 'art')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  mkdirSync(artifactRoot, { recursive: true })
  writeFileSync(join(workspace, 'src', 'a.js'), 'export const a = 1\n', 'utf8')
  const coreLedger = openLedger(':memory:')
  try {
    const evStore = createEvidenceStore({ ledger: coreLedger, artifactRoot })
    const acceptance = createAcceptance({ ledger: coreLedger, evidenceStore: evStore })
    const control = createControl({
      ledger: coreLedger, acceptance,
      scheduler: { dispatchTask: async () => ({}) },
      host: {
        capabilities: () => ({ modelCatalog: 'supported', modelRouting: 'supported', toolRestriction: 'supported', executionControl: 'supported', runtimeEvidence: 'supported' }),
        readiness: () => ({ state: 'online', missing: [], diagnostics: [] }),
      },
    })
    let p = coreLedger.createProject({ id: 'p-cards', name: 'Cards', workspace, goal: 'truthful cards' })
    p = coreLedger.startProject(p.id, p.revision)
    const rev = () => coreLedger.getProject(p.id).revision
    coreLedger.addRequirement({
      projectId: p.id, expectedRevision: rev(), id: 'r1', title: 'Criteria truth',
      acceptanceCriteria: [
        { id: 'ac-1', text: 'covered', commandIds: ['unit'] },
        { id: 'ac-gap', text: 'uncovered necessary', commandIds: ['gap-check'] },
        { id: 'ac-ex', text: 'formally excluded', required: false, exclusionReason: '用户确认本轮不做', decisionBasis: '需求评审记录 R-12' },
      ],
    })
    coreLedger.addTask({
      projectId: p.id, expectedRevision: rev(), id: 't-1', requirementId: 'r1', title: 'Covered task', kind: 'implementation',
      inScope: ['src/a.js'], acceptanceCriteria: [{ id: 'ac-1', text: 'covered', commandIds: ['unit'] }],
      verifyCommands: [{ id: 'unit', executable: process.execPath, args: ['-e', '0'] }],
    })
    coreLedger.upsertMember({ projectId: p.id, expectedRevision: rev(), id: 'eng', role: 'engineer', sessionId: 's-eng', activity: 'idle' })
    const st = coreLedger.startTask({ projectId: p.id, expectedRevision: rev(), taskId: 't-1', memberId: 'eng' })
    coreLedger.finishTask({ projectId: p.id, expectedRevision: rev(), taskId: 't-1', attemptId: st.attempt.id, memberId: 'eng', status: 'completed' })
    coreLedger.recordAttemptQuiescence({ projectId: p.id, expectedRevision: rev(), attemptId: st.attempt.id })
    coreLedger.recordSnapshot({ projectId: p.id, expectedRevision: rev(), id: 'snap-c1', requirementId: 'r1', repositoryRoot: workspace, treeDigest: 'a'.repeat(64), dirtyDigest: 'b'.repeat(64) })
    const snapView = control.getSnapshot({ kind: 'user' }, { projectId: p.id })
    const trace = buildSddTraceability(snapView)
    const cardEx = trace.criteriaCards.find((c) => c.criterionId === 'ac-ex')
    const cardGap = trace.criteriaCards.find((c) => c.criterionId === 'ac-gap')
    assert.equal(cardEx.status, 'excluded')
    assert.equal(cardEx.statusLabel, '正式排除')
    assert.notEqual(cardEx.statusLabel, '待实现')
    assert.equal(cardEx.exclusionReason, '用户确认本轮不做')
    assert.equal(cardEx.decisionBasis, '需求评审记录 R-12')
    assert.equal(cardGap.status, 'uncovered')
    assert.equal(cardGap.statusLabel, '未分配承接任务')
    assert.notEqual(cardGap.statusLabel, '待实现')

    // Actual rendered text via React server renderer (not just badge fields).
    const React = await import(pathToFileURL(join(repoRoot, 'hosts', 'antigravity', 'app-build', 'node_modules', 'react', 'index.js')).href)
    const { renderToStaticMarkup } = await import(pathToFileURL(join(repoRoot, 'hosts', 'antigravity', 'app-build', 'node_modules', 'react-dom', 'server.node.js')).href)
    const exHtml = renderToStaticMarkup(React.createElement(CriterionStatusDetails, { card: cardEx }))
    assert.match(exHtml, /排除原因：用户确认本轮不做/u)
    assert.match(exHtml, /裁定依据：需求评审记录 R-12/u)
    const gapHtml = renderToStaticMarkup(React.createElement(CriterionStatusDetails, { card: cardGap }))
    assert.match(gapHtml, /尚无有效承接任务/u)

    // qSign: backend no longer accepts, old signature must only render as history, never as green current pass.
    const staleSnap = {
      requirementTraceability: {
        r1: {
          accepted: false,
          criteriaById: {
            'ac-1': { criterionId: 'ac-1', status: 'verified', required: true, excluded: false, exclusionReason: null, decisionBasis: null, blockerReason: 'awaiting_independent_review', reviewId: null, snapshotId: 'snap-old', specVersion: 1, evidenceIds: ['ev-1'], coveringTaskIds: ['t-1'], uncovered: false },
          },
        },
      },
      requirements: [{ id: 'r1', title: 'R', specVersion: 1, acceptanceCriteria: [{ id: 'ac-1', text: 'covered', commandIds: ['unit'] }] }],
      tasks: [{ id: 't-1', requirementId: 'r1', title: 'Covered task', kind: 'implementation', state: 'completed', inScope: ['src/a.js'], acceptanceCriteria: [{ id: 'ac-1', text: 'covered', commandIds: ['unit'] }], verifyCommands: [{ id: 'unit', executable: process.execPath, args: ['-e', '0'] }] }],
      evidence: [{ id: 'ev-1', taskId: 't-1', snapshotId: 'snap-old', status: 'passed', exitCode: 0, evidenceIds: [] }],
      reviews: [{ id: 'rev-old', requirementId: 'r1', taskId: 't-rev', snapshotId: 'snap-old', specVersion: 1, state: 'final', verdict: 'pass', criteria: [{ criterionId: 'ac-1', status: 'passed', evidenceIds: ['ev-1'], reason: 'old pass' }] }],
    }
    const staleTrace = buildSddTraceability(staleSnap)
    const staleCard = staleTrace.criteriaCards.find((c) => c.criterionId === 'ac-1')
    assert.equal(staleCard.status, 'verified')
    assert.equal(staleCard.reviewCriterion, null)
    assert.equal(staleCard.currentSignature, null)
    assert.equal(staleCard.historicalSignatures.length, 1)
    const staleHtml = renderToStaticMarkup(React.createElement(CriterionStatusDetails, { card: staleCard }))
    assert.equal(staleHtml.includes('当前有效核验通过'), false, staleHtml)
    assert.equal(staleHtml.includes('已核验通过'), false, staleHtml)
    assert.match(staleHtml, /历史签字/u)
    assert.match(staleHtml, /曾通过/u)
    assert.match(staleHtml, /已失效\/历史/u)
    const acceptedSnap = {
      ...staleSnap,
      requirementTraceability: { r1: { accepted: true, criteriaById: { 'ac-1': { ...staleSnap.requirementTraceability.r1.criteriaById['ac-1'], status: 'accepted', reviewId: 'rev-old', blockerReason: null } } } },
    }
    const acceptedCard = buildSddTraceability(acceptedSnap).criteriaCards.find((c) => c.criterionId === 'ac-1')
    assert.ok(acceptedCard.currentSignature)
    const acceptedHtml = renderToStaticMarkup(React.createElement(CriterionStatusDetails, { card: acceptedCard }))
    assert.match(acceptedHtml, /独立验收签字：✓ 当前有效核验通过/u)

    // B08: plan-only vs content-only vs both + non-Git coverage notice.
    const fakeProject = { id: 'p-resume', sessionId: 'sess-1', revision: 3, workspace: root }
    const canon = resolve(root)
    const prev = { kind: 'git', branch: 'main', head: '1'.repeat(40), count: 2, digest: 'd'.repeat(64), workspace: canon, planRevision: 1 }
    const same = { kind: 'git', branch: 'main', head: '1'.repeat(40), count: 2, digest: 'd'.repeat(64), coverageNotice: 'Git 忽略文件未纳入本次比对', covered: true }
    const planOnly = reviewWorkspace(fakeProject, prev, same, null, { planRevision: 2 })
    assert.ok(planOnly)
    assert.equal(planOnly.planChanged, true)
    assert.equal(planOnly.gitChanged, false)
    assert.deepEqual(planOnly.changeKinds, ['plan'])
    const planOnlyView = describeResumeWorkspaceReview(planOnly)
    assert.match(planOnlyView.message, /计划修订/u)
    assert.match(planOnlyView.message, /工作区 Git 分支、HEAD 与内容未变化/u)
    assert.equal(planOnlyView.message.includes('未提交或已暂存内容与上次暂停、停止时不同'), false)
    assert.match(planOnlyView.gitLines.join(' '), /工作区 Git 分支/u) // fallback line not claiming content changed
    assert.match(planOnlyView.coverageLines.join(' '), /忽略文件/u)

    const otherDigest = { ...same, digest: 'e'.repeat(64), count: 4 }
    const contentOnly = reviewWorkspace(fakeProject, prev, otherDigest, null, { planRevision: 1 })
    assert.ok(contentOnly)
    assert.equal(contentOnly.planChanged, false)
    assert.equal(contentOnly.gitChanged, true)
    assert.deepEqual(contentOnly.changeKinds, ['git_content'])
    const contentView = describeResumeWorkspaceReview(contentOnly)
    assert.match(contentView.gitLines.join(' '), /未提交\/已暂存内容变化/u)
    assert.equal(contentView.planLine, null)

    const bothCur = { ...otherDigest, branch: 'feature', head: '2'.repeat(40) }
    const both = reviewWorkspace(fakeProject, prev, bothCur, null, { planRevision: 2 })
    assert.ok(both)
    assert.deepEqual(both.changeKinds, ['plan', 'git_branch', 'git_head', 'git_content'])
    const bothView = describeResumeWorkspaceReview(both)
    assert.match(bothView.message, /计划修订/u)
    assert.match(bothView.message, /Git 状态均已变化/u)
    assert.match(bothView.planLine, /v1 → v2/u)
    assert.match(bothView.gitLines.join(' '), /分支变化/u)
    assert.match(bothView.gitLines.join(' '), /HEAD 提交变化/u)
    assert.match(bothView.gitLines.join(' '), /未提交\/已暂存内容变化/u)

    const plainCov = describeWorkspaceCoverage({ kind: 'plain', coverageNotice: '非 Git 目录：未纳入 Git 基线比对', uncovered: ['non_git_directory'] })
    assert.ok(plainCov)
    assert.match(plainCov.lines.join(' '), /非 Git 目录/u)
    assert.match(plainCov.lines.join(' '), /non_git_directory/u)
    const appSrc = readFileSync(join(agyRoot, 'app-build', 'src', 'App.jsx'), 'utf8')
    assert.match(appSrc, /<CriterionStatusDetails card=\{card\}/u)
    assert.match(appSrc, /workspaceCoverageNotice/u)
    assert.equal(appSrc.includes("'✓ 已核验通过'"), false)
  } finally {
    coreLedger.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
    rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
  }

  // B06 pure text/structured pagination reconstruction with oversized field.
  const huge = 'H'.repeat(30_000)
  const snap = {
    contractVersion: 1,
    project: { id: 'p-page', revision: 7 },
    tasks: [{ id: 't-impl', requirementId: 'r', kind: 'implementation', inScope: ['src/a.js'], verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'] }] }],
    requirements: [{ id: 'r', specVersion: 1 }],
    evidence: [{ id: 'ev-1', taskId: 't-impl', attemptId: 'a-1', snapshotId: 's-1', commandId: 'unit', commandDigest: computeVerifyCommandDigest({ id: 'unit', executable: 'node', args: ['-e', '0'] }), inputsDigest: '1'.repeat(64), envDigest: '2'.repeat(64), specVersion: 1, currentInputsDigest: '3'.repeat(64), status: 'passed', exitCode: 0, artifactRefs: [] }],
    reviews: [{ id: 'rev-1', requirementId: 'r', taskId: 't-rev', snapshotId: 's-1', specVersion: 1, state: 'final', verdict: 'pass', reason: huge, criteria: [{ criterionId: 'ac-1', status: 'passed', reason: huge, businessBasis: huge, normativeCheck: huge, evidenceIds: ['ev-1'] }] }],
  }
  const evPage = formatSnapshotPage(snap, { section: 'evidence', limit: 5 })
  assert.ok(evPage.items[0].inputsDigest)
  assert.ok(evPage.items[0].envDigest)
  assert.ok(evPage.items[0].d03Comparison.previous.inputsDigest)
  assert.ok(evPage.items[0].d03Comparison.current.inputsDigest)

  // Structured channel reconstruction through cursor.
  let structOut = ''
  let structCursor = null
  for (let i = 0; i < 10; i += 1) {
    const page = formatSnapshotPage(snap, structCursor ? { cursor: structCursor } : { section: 'reviews', itemId: 'rev-1', field: 'criteria.ac-1.businessBasis', maxChars: 16000 })
    assert.equal(page.ok, true)
    structOut += page.fieldText
    if (!page.hasMoreChars) break
    structCursor = page.nextCursor
  }
  // Text channel reconstruction: follow text summary cursors and page cursors as needed.
  let textOut = ''
  let nextArgs = { section: 'reviews', itemId: 'rev-1', field: 'criteria.ac-1.businessBasis', maxChars: 16000 }
  for (let i = 0; i < 10; i += 1) {
    const page = formatSnapshotPage(snap, nextArgs)
    const wrapped = mcpTextResult(page)
    const parsed = JSON.parse(wrapped.content[0].text)
    assert.equal(parsed.textChunk, page.textChunk)
    textOut += parsed.textChunk
    if (parsed.nextCursor) {
      nextArgs = { cursor: parsed.nextCursor }
      continue
    }
    if (page.hasMoreChars && page.nextCursor) {
      nextArgs = { cursor: page.nextCursor }
      continue
    }
    break
  }
  assert.equal(structOut, huge, 'structured field chunks must reconstruct whole redacted field')
  assert.equal(textOut, huge, 'text-channel chunks must reconstruct whole redacted field')
  assert.equal(structOut, textOut)
  const pageCheck = formatSnapshotPage(snap, { section: 'reviews', limit: 1 })
  assert.equal(pageCheck.items[0].criteria[0].businessBasis.length, huge.length)
})
