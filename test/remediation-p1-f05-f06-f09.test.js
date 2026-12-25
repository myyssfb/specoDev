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

function makeEnv(prefix = 'specodev-p1-rem-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const skillRoot = join(root, 'skills')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  mkdirSync(join(workspace, '.specodev'), { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(skillRoot, { recursive: true })
  writeFileSync(join(workspace, 'src', 'app.js'), 'export const v = 1\n', 'utf8')
  writeFileSync(join(workspace, '.specodev', 'constitution.md'), '# Constitution\n- Enforce all guardrails\n', 'utf8')
  for (const name of ['leaf-guard', 'quality', 'extra-c']) {
    const dir = join(skillRoot, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} rules\n---\n# ${name}\n- Follow ${name}\n`, 'utf8')
  }
  return {
    root,
    workspace,
    dataDir,
    skillRoot,
    skillFile: (name) => join(skillRoot, name, 'SKILL.md'),
    cleanup() {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }) } catch { /* ignore */ }
    },
  }
}

async function bootTeam(env, { roleSkills = {} } = {}) {
  const rt = createAntigravityRuntime({
    pluginRoot: agyRoot,
    dataDir: env.dataDir,
    skillRoots: [env.skillRoot],
    execCommand: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
  })
  const rootConv = 'conv-p1r-root'
  const capConv = 'conv-p1r-cap'
  rt.runtimeStore.recordWorkspace({ sessionId: rootConv, workspace: env.workspace, source: 'host_workspace_paths' })
  const prep = await rt.callTool({
    name: 'specodev_session',
    arguments: {
      action: 'prepare',
      expectedRevision: 0,
      requestId: 'p1r-prep-0001',
      draft: {
        name: 'P1Remediation',
        goal: 'Verify F05 F06 F09',
        requirement: {
          title: 'Core req',
          sourceRefs: ['doc:req-v1'],
          acceptanceCriteria: [{ id: 'ac-1', text: 'works cleanly', commandIds: ['unit'] }],
        },
        roleSkills,
        capabilities: ['dispatch', 'workspace_write', 'verification'],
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
      requestId: 'p1r-start-001',
      expectedDraftRevision: prep.structuredContent.draft.revision,
      draftDigest: prep.structuredContent.draft.digest,
      capabilities: ['dispatch', 'workspace_write', 'verification'],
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

  return { rt, projectId, getRev, rootConv, capConv, bindMember }
}

// ============================================================================
// F05: Superseded ancestor skill inheritance for engineers + resume pre-check
// ============================================================================
test('F05: replacement engineers inherit mandatory ancestor skills across A->B->C, missing ancestor skill blocks dispatch, and resume pre-checks all role/task skills before entering running', async () => {
  const env = makeEnv('specodev-f05-')
  const { rt, projectId, getRev, rootConv, capConv, bindMember } = await bootTeam(env, { roleSkills: { engineer: ['quality'] } })
  try {
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'f05-sc-eng01', payload: { role: 'engineer', count: 1, reason: 'impl' } }, _meta: meta(capConv) })
    const engId = rt.ledger.listMembers(projectId).find((m) => m.role === 'engineer').id
    const unitCmd = { id: 'unit', executable: 'node', args: ['-e', '0'] }

    // Create task A with mandatory skill `leaf-guard`, dispatch & fail A, then supersede A -> B -> C where B has NO declared skills and C only has `extra-c`.
    await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'f05-add-a001',
        payload: {
          id: 't-a', requirementId: 'req-session', title: 'Task A', kind: 'implementation',
          inScope: ['src/app.js'], skills: ['leaf-guard'],
          acceptanceCriteria: [{ id: 'ac-1', text: 'works cleanly', commandIds: ['unit'] }],
          verifyCommands: [unitCmd],
        },
      },
      _meta: meta(capConv),
    })
    const dispA = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'f05-disp-a01', payload: { taskId: 't-a', memberId: engId } }, _meta: meta(capConv) })
    assert.equal(dispA.structuredContent.ok, true)
    const attA = dispA.structuredContent.result.attemptId
    const engConvA = 'conv-f05-eng-a'
    bindMember(engConvA, dispA.structuredContent.result.launch.launchBrief, engId)
    const restA = await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.restate', expectedRevision: getRev(), requestId: 'f05-rest-a01',
        payload: { taskId: 't-a', attemptId: attA, implements: 'app A', acceptance: 'ac-1', excluded: 'none' },
      },
      _meta: meta(engConvA),
    })
    assert.equal(restA.structuredContent.ok, true, JSON.stringify(restA.structuredContent))
    const failA = await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.result', expectedRevision: getRev(), requestId: 'f05-fail-a01',
        payload: { taskId: 't-a', attemptId: attA, status: 'failed', summary: 'split needed', failure: { code: 'TEST_FAILED', summary: 'split', retryable: true, uncertain: false } },
      },
      _meta: meta(engConvA),
    })
    assert.equal(failA.structuredContent.ok, true, JSON.stringify(failA.structuredContent))
    const stopA = await rt.handleStopHook({ conversationId: engConvA, rawEvent: { hookEventName: 'Stop' } })
    assert.ok(stopA.settledAttemptIds.includes(attA))

    // Add B (declaring NO skills!) and supersede A -> B
    await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'f05-add-b001',
        payload: {
          id: 't-b', requirementId: 'req-session', title: 'Task B', kind: 'implementation',
          inScope: ['src/app.js'], skills: [],
          acceptanceCriteria: [{ id: 'ac-1', text: 'works cleanly', commandIds: ['unit'] }],
          verifyCommands: [unitCmd],
        },
      },
      _meta: meta(capConv),
    })
    const supAB = await rt.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.supersede', expectedRevision: getRev(), requestId: 'f05-sup-ab01', payload: { taskId: 't-a', replacementTaskIds: ['t-b'], reason: 'replace A with B' } },
      _meta: meta(capConv),
    })
    assert.equal(supAB.structuredContent.ok, true, JSON.stringify(supAB.structuredContent))

    // Negative 1: Remove ancestor skill `leaf-guard` before dispatching B -> MUST fail with SKILL_MISSING!
    const leafGuardText = '---\nname: leaf-guard\ndescription: leaf-guard rules\n---\n# leaf-guard\n- Follow leaf-guard\n'
    unlinkSync(env.skillFile('leaf-guard'))
    const dispBMissing = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'f05-disp-bm1', payload: { taskId: 't-b', memberId: engId } }, _meta: meta(capConv) })
    assert.equal(dispBMissing.isError, true)
    assert.equal(dispBMissing.structuredContent.error.code, 'SKILL_MISSING')
    assert.match(dispBMissing.structuredContent.error.message, /leaf-guard/u)

    // Restore `leaf-guard` -> dispatching B (reusing persistent eng session!) succeeds AND carries `leaf-guard` + `quality` + constitution!
    writeFileSync(env.skillFile('leaf-guard'), leafGuardText, 'utf8')
    const dispBOk = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'f05-disp-bok', payload: { taskId: 't-b', memberId: engId } }, _meta: meta(capConv) })
    assert.equal(dispBOk.structuredContent.ok, true, JSON.stringify(dispBOk.structuredContent))
    const bNormNames = (dispBOk.structuredContent.result.invocation?.mountedNormativeRefs ?? dispBOk.structuredContent.result.launch?.mountedNormativeRefs ?? []).map((r) => r.name)
    assert.ok(bNormNames.includes('leaf-guard'), `replacement engineer B must inherit ancestor skill leaf-guard; got ${JSON.stringify(bNormNames)}`)
    assert.ok(bNormNames.includes('quality'), `replacement engineer B must keep role skill quality; got ${JSON.stringify(bNormNames)}`)

    // Fail B -> supersede B -> C (with `extra-c`) -> engineer C inherits leaf-guard + extra-c + quality
    const attB = dispBOk.structuredContent.result.attemptId
    const restB = await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.restate', expectedRevision: getRev(), requestId: 'f05-rest-b01',
        payload: { taskId: 't-b', attemptId: attB, implements: 'app B', acceptance: 'ac-1', excluded: 'none' },
      },
      _meta: meta(engConvA),
    })
    assert.equal(restB.structuredContent.ok, true, JSON.stringify(restB.structuredContent))
    const failB = await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.result', expectedRevision: getRev(), requestId: 'f05-fail-b01',
        payload: { taskId: 't-b', attemptId: attB, status: 'failed', summary: 'split B', failure: { code: 'TEST_FAILED', summary: 'split B', retryable: true, uncertain: false } },
      },
      _meta: meta(engConvA),
    })
    assert.equal(failB.structuredContent.ok, true, JSON.stringify(failB.structuredContent))
    const stopB = await rt.handleStopHook({ conversationId: engConvA, rawEvent: { hookEventName: 'Stop' } })
    assert.ok(stopB.settledAttemptIds.includes(attB))
    await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'f05-add-c001',
        payload: {
          id: 't-c', requirementId: 'req-session', title: 'Task C', kind: 'implementation',
          inScope: ['src/app.js'], skills: ['extra-c'],
          acceptanceCriteria: [{ id: 'ac-1', text: 'works cleanly', commandIds: ['unit'] }],
          verifyCommands: [unitCmd],
        },
      },
      _meta: meta(capConv),
    })
    await rt.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.supersede', expectedRevision: getRev(), requestId: 'f05-sup-bc01', payload: { taskId: 't-b', replacementTaskIds: ['t-c'], reason: 'replace B with C' } },
      _meta: meta(capConv),
    })

    // Pause project cleanly (no active attempts!)
    const paused = await rt.callTool({
      name: 'specodev_ui_action',
      arguments: { projectId, type: 'project.pause', expectedRevision: getRev(), requestId: 'f05-pause-01', payload: { reason: 'check resume pre-flight' } },
      _meta: meta(rootConv),
    })
    assert.equal(paused.structuredContent.ok, true, JSON.stringify(paused.structuredContent))
    assert.equal(rt.ledger.getProject(projectId).state, 'paused')

    // Negative 2: Delete engineer role skill `quality` while paused -> project.resume MUST fail with SKILL_MISSING and project MUST STAY `paused` (NOT `running`)!
    const qualityText = '---\nname: quality\ndescription: quality rules\n---\n# quality\n- Follow quality\n'
    unlinkSync(env.skillFile('quality'))
    const resumeMissingRole = await rt.callTool({
      name: 'specodev_ui_action',
      arguments: { projectId, type: 'project.resume', expectedRevision: getRev(), requestId: 'f05-res-mq01', payload: {} },
      _meta: meta(rootConv),
    })
    assert.equal(resumeMissingRole.isError, true)
    assert.equal(resumeMissingRole.structuredContent.error.code, 'SKILL_MISSING')
    assert.match(resumeMissingRole.structuredContent.error.message, /quality/u)
    assert.equal(rt.ledger.getProject(projectId).state, 'paused', 'project must remain paused when resume fails SKILL_MISSING')

    // Negative 3: Restore `quality` but delete ancestor skill `leaf-guard` -> project.resume MUST STILL fail with SKILL_MISSING!
    writeFileSync(env.skillFile('quality'), qualityText, 'utf8')
    unlinkSync(env.skillFile('leaf-guard'))
    const resumeMissingAncestor = await rt.callTool({
      name: 'specodev_ui_action',
      arguments: { projectId, type: 'project.resume', expectedRevision: getRev(), requestId: 'f05-res-ml01', payload: {} },
      _meta: meta(rootConv),
    })
    assert.equal(resumeMissingAncestor.isError, true)
    assert.equal(resumeMissingAncestor.structuredContent.error.code, 'SKILL_MISSING')
    assert.match(resumeMissingAncestor.structuredContent.error.message, /leaf-guard/u)
    assert.equal(rt.ledger.getProject(projectId).state, 'paused')

    // Positive: Restore `leaf-guard` -> project.resume succeeds and moves to `running`!
    writeFileSync(env.skillFile('leaf-guard'), leafGuardText, 'utf8')
    const resumeOk = await rt.callTool({
      name: 'specodev_ui_action',
      arguments: { projectId, type: 'project.resume', expectedRevision: getRev(), requestId: 'f05-res-ok01', payload: {} },
      _meta: meta(rootConv),
    })
    assert.equal(resumeOk.structuredContent.ok, true, JSON.stringify(resumeOk.structuredContent))
    assert.equal(rt.ledger.getProject(projectId).state, 'running')
  } finally {
    rt.close()
    env.cleanup()
  }
})

// ============================================================================
// F06: Hot cache MUST re-verify artifact existence/size/hash & evict on loss
// ============================================================================
test('F06: deleting or tampering with verification artifact file invalidates hot in-memory trust cache, acceptance, and archive readback immediately (same process)', async () => {
  const env = makeEnv('specodev-f06-')
  const { rt, projectId, getRev, capConv, bindMember } = await bootTeam(env, { roleSkills: {} })
  try {
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'f06-sc-eng01', payload: { role: 'engineer', count: 1, reason: 'impl' } }, _meta: meta(capConv) })
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'f06-sc-rev01', payload: { role: 'reviewer', count: 1, reason: 'review' } }, _meta: meta(capConv) })
    const engId = rt.ledger.listMembers(projectId).find((m) => m.role === 'engineer').id
    const revId = rt.ledger.listMembers(projectId).find((m) => m.role === 'reviewer').id

    await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'f06-add-imp1',
        payload: {
          id: 't-impl', requirementId: 'req-session', title: 'Impl', kind: 'implementation',
          inScope: ['src/app.js'],
          acceptanceCriteria: [{ id: 'ac-1', text: 'works cleanly', commandIds: ['unit'] }],
          verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'] }],
        },
      },
      _meta: meta(capConv),
    })
    const dispImp = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'f06-disp-im1', payload: { taskId: 't-impl', memberId: engId } }, _meta: meta(capConv) })
    const attImp = dispImp.structuredContent.result.attemptId
    const engConv = 'conv-f06-eng'
    bindMember(engConv, dispImp.structuredContent.result.launch.launchBrief, engId)
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.restate', expectedRevision: getRev(), requestId: 'f06-rest-im1', payload: { taskId: 't-impl', attemptId: attImp, implements: 'app', acceptance: 'ac-1', excluded: 'none' } }, _meta: meta(engConv) })
    const ver = await rt.callTool({ name: 'specodev_verify', arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'f06-ver-0001', payload: { taskId: 't-impl', attemptId: attImp, snapshotId: 'snap-req', commandId: 'unit' } }, _meta: meta(engConv) })
    const evId = ver.structuredContent.result.evidenceId
    const snapId = ver.structuredContent.result.snapshotId
    const receiptBefore = rt.evidenceStore.get(evId)
    assert.ok(receiptBefore && Array.isArray(receiptBefore.artifactRefs) && receiptBefore.artifactRefs.length > 0)
    const artifactRel = receiptBefore.artifactRefs[0].relativePath
    const artifactAbs = join(rt.evidenceStore.artifactRoot, artifactRel)
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.result', expectedRevision: getRev(), requestId: 'f06-res-imp1', payload: { taskId: 't-impl', attemptId: attImp, status: 'completed', summary: 'done', evidenceIds: [evId] } }, _meta: meta(engConv) })
    const stopEng = await rt.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })
    assert.ok(stopEng.settledAttemptIds.includes(attImp))

    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'f06-add-rev1', payload: { id: 't-rev', requirementId: 'req-session', title: 'Rev', kind: 'review', dependencies: ['t-impl'] } }, _meta: meta(capConv) })
    const dispRev = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'f06-disp-rv1', payload: { taskId: 't-rev', memberId: revId } }, _meta: meta(capConv) })
    const attRev = dispRev.structuredContent.result.attemptId
    const mountedRefs = (dispRev.structuredContent.result.launch.mountedNormativeRefs ?? []).map((r) => ({ kind: r.kind, name: r.name, contentDigest: r.contentDigest }))
    const revConv = 'conv-f06-rev'
    bindMember(revConv, dispRev.structuredContent.result.launch.launchBrief, revId)

    const draft = await rt.callTool({
      name: 'specodev_review',
      arguments: {
        projectId, type: 'review.draft', expectedRevision: getRev(), requestId: 'f06-draft-01',
        payload: {
          taskId: 't-rev', attemptId: attRev, snapshotId: snapId,
          criteria: [{
            criterionId: 'ac-1', status: 'passed', commandIds: ['unit'], evidenceIds: [evId],
            reason: 'verified cleanly', businessBasis: 'matches ac-1', normativeCheck: 'checked constitution',
          }],
          findings: [], normativeRefs: mountedRefs, evidenceIds: [evId],
        },
      },
      _meta: meta(revConv),
    })
    const fin = await rt.callTool({
      name: 'specodev_review',
      arguments: { projectId, type: 'review.finalize', expectedRevision: getRev(), requestId: 'f06-fin-0001', payload: { draftId: draft.structuredContent.result.review.id, verdict: 'pass', reason: 'passed', evidenceIds: [evId] } },
      _meta: meta(revConv),
    })
    assert.equal(fin.structuredContent.ok, true)
    assert.equal(fin.structuredContent.result.quiescenceRequired, true)
    const stopRev = await rt.handleStopHook({ conversationId: revConv, rawEvent: { hookEventName: 'Stop' } })
    assert.ok(stopRev.settledAttemptIds.includes(attRev))
    assert.equal(stopRev.archivedRequirements.length, 1)

    // Pre-deletion sanity: trusted in hot cache & archive accepted
    assert.equal(rt.evidenceStore.isTrusted(evId), true)
    assert.equal(readWorkspaceMemory(env.workspace, { ledger: rt.ledger, acceptance: rt.acceptance }).specs.filter((s) => s.status === 'accepted').length, 1)

    // F06: Delete ONLY the verification artifact log file on disk (same process, same ledger, same evidenceStore!)
    unlinkSync(artifactAbs)

    // Hot cache MUST immediately detect missing file, evict trust, fail acceptance, and drop archive from 'accepted'!
    assert.equal(rt.evidenceStore.isTrusted(evId), false, 'hot cache must not return true after artifact file is deleted')
    assert.equal(rt.evidenceStore.get(evId), null)
    assert.throws(
      () => rt.acceptance.assertRequirementAccepted(projectId, 'req-session', snapId),
      (err) => err?.code === 'EVIDENCE_UNTRUSTED',
    )
    assert.equal(
      readWorkspaceMemory(env.workspace, { ledger: rt.ledger, acceptance: rt.acceptance }).specs.filter((s) => s.status === 'accepted').length,
      0,
      'archive readback in same process must downgrade when receipt artifact is deleted',
    )
    assert.equal(
      archiveAcceptedRequirement({ ledger: rt.ledger, acceptance: rt.acceptance, projectId, requirementId: 'req-session', snapshotId: snapId }).archived,
      false,
    )
  } finally {
    rt.close()
    env.cleanup()
  }
})

// ============================================================================
// F09: Post-repair snapshot MUST be frozen strictly AFTER repair handback
// ============================================================================
test('F09: snapshot frozen BEFORE repair handback (even same ms) is rejected for re-review; post-handback snapshot + fresh verification passes', () => {
  const root = mkdtempSync(join(tmpdir(), 'specodev-f09-'))
  const workspace = join(root, 'workspace')
  const artifactRoot = join(root, 'artifacts')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  mkdirSync(artifactRoot, { recursive: true })
  writeFileSync(join(workspace, 'src', 'a.js'), 'export const x = 1\n', 'utf8')

  let fixedNow = 1_700_000_000_000
  const ledger = openLedger(':memory:', { now: () => fixedNow })
  const evidenceStore = createEvidenceStore({ ledger, artifactRoot, clock: () => fixedNow })
  const acceptance = createAcceptance({ ledger, evidenceStore })
  const unitCmd = { id: 'unit', executable: 'node', args: ['-e', '0'] }
  const unitDigest = computeVerifyCommandDigest(unitCmd)
  const envDigest = sha256(stableStringify({ node: process.version }))

  try {
    let p = ledger.createProject({ id: 'p-f09', name: 'F09Order', workspace, goal: 'Strict post-handback snapshot order' })
    p = ledger.startProject(p.id, p.revision)
    const rev = () => ledger.getProject(p.id).revision
    ledger.addRequirement({ projectId: p.id, expectedRevision: rev(), id: 'r1', title: 'Req', acceptanceCriteria: [{ id: 'ac-1', text: 'works', commandIds: ['unit'] }] })
    for (const [id, role] of [['eng', 'engineer'], ['rev1', 'reviewer'], ['rev2', 'reviewer'], ['rev3', 'reviewer'], ['crit', 'critic']]) {
      ledger.upsertMember({ projectId: p.id, expectedRevision: rev(), id, role, sessionId: `s-${id}`, activity: 'idle' })
    }
    ledger.addTask({
      projectId: p.id, expectedRevision: rev(), id: 't-impl', requirementId: 'r1', title: 'Impl', kind: 'implementation',
      inScope: ['src/a.js'], acceptanceCriteria: [{ id: 'ac-1', text: 'works', commandIds: ['unit'] }], verifyCommands: [unitCmd],
    })
    const st1 = ledger.startTask({ projectId: p.id, expectedRevision: rev(), taskId: 't-impl', memberId: 'eng' })
    ledger.recordSnapshot({ projectId: p.id, expectedRevision: rev(), id: 'snap-1', requirementId: 'r1', repositoryRoot: workspace, treeDigest: '1'.repeat(64), dirtyDigest: '1'.repeat(64) })
    const ev1 = evidenceStore.captureRuntimeReceipt({
      projectId: p.id, taskId: 't-impl', attemptId: st1.attempt.id, sessionId: 's-eng',
      snapshotId: 'snap-1', commandId: 'unit', commandDigest: unitDigest, envDigest, specVersion: 1,
      outcome: 'exited', exitCode: 0, startedAt: fixedNow, endedAt: fixedNow,
    })
    ledger.finishTask({ projectId: p.id, expectedRevision: rev(), taskId: 't-impl', attemptId: st1.attempt.id, memberId: 'eng', status: 'completed', evidenceIds: [ev1] })
    ledger.recordAttemptQuiescence({ projectId: p.id, expectedRevision: rev(), attemptId: st1.attempt.id })

    // Review 1 rejects with a blocking defect finding
    ledger.addTask({ projectId: p.id, expectedRevision: rev(), id: 't-rev-1', requirementId: 'r1', title: 'Rev 1', kind: 'review', dependencies: ['t-impl'] })
    const stR1 = ledger.startTask({ projectId: p.id, expectedRevision: rev(), taskId: 't-rev-1', memberId: 'rev1' })
    const r1Actor = { kind: 'member', projectId: p.id, memberId: 'rev1', sessionId: 's-rev1', attemptId: stR1.attempt.id }
    const d1 = acceptance.submitDraft(r1Actor, {
      projectId: p.id, taskId: 't-rev-1', attemptId: stR1.attempt.id, snapshotId: 'snap-1',
      criteria: [{ criterionId: 'ac-1', status: 'failed', commandIds: ['unit'], evidenceIds: [ev1], reason: 'bug found' }],
      findings: [{ severity: 'medium', category: 'defect', problem: 'wrong calc', requiredFix: 'fix calc' }],
      evidenceIds: [ev1],
    })
    if (d1.review.state === 'critic_pending') {
      const stC1 = ledger.startTask({ projectId: p.id, expectedRevision: rev(), taskId: `critic-${d1.review.id}`, memberId: 'crit' })
      acceptance.submitCritic(
        { kind: 'member', projectId: p.id, memberId: 'crit', sessionId: 's-crit', attemptId: stC1.attempt.id },
        { projectId: p.id, draftId: d1.review.id, position: 'agree', findings: [], evidenceIds: [ev1] },
      )
      ledger.recordAttemptQuiescence({ projectId: p.id, expectedRevision: rev(), attemptId: stC1.attempt.id })
    }
    const fin1 = acceptance.finalize(r1Actor, { projectId: p.id, draftId: d1.review.id, verdict: 'needs_revision', reason: 'fix bug', evidenceIds: [ev1] })
    const findingId = fin1.review.findings[0].id
    ledger.recordAttemptQuiescence({ projectId: p.id, expectedRevision: rev(), attemptId: stR1.attempt.id })

    // Repair starts (same ms!), freezes snap-pre-handback BEFORE handback, captures self-test evPre, THEN hands back repair!
    ledger.addTask({
      projectId: p.id, expectedRevision: rev(), id: 't-repair', requirementId: 'r1', title: 'Repair', kind: 'repair',
      dependencies: ['t-impl'], inScope: ['src/a.js'], addressesFindingIds: [findingId],
      acceptanceCriteria: [{ id: 'ac-1', text: 'works', commandIds: ['unit'] }], verifyCommands: [unitCmd],
    })
    const stFix = ledger.startTask({ projectId: p.id, expectedRevision: rev(), taskId: 't-repair', memberId: 'eng' })
    // Freeze snapshot BEFORE repair handback (same ms):
    ledger.recordSnapshot({ projectId: p.id, expectedRevision: rev(), id: 'snap-pre-handback', requirementId: 'r1', repositoryRoot: workspace, treeDigest: '2'.repeat(64), dirtyDigest: '2'.repeat(64) })
    const evPre = evidenceStore.captureRuntimeReceipt({
      projectId: p.id, taskId: 't-repair', attemptId: stFix.attempt.id, sessionId: 's-eng',
      snapshotId: 'snap-pre-handback', commandId: 'unit', commandDigest: unitDigest, envDigest, specVersion: 1,
      outcome: 'exited', exitCode: 0, startedAt: fixedNow, endedAt: fixedNow,
    })
    // Now repair hands back AFTER snap-pre-handback was already frozen!
    ledger.finishTask({ projectId: p.id, expectedRevision: rev(), taskId: 't-repair', attemptId: stFix.attempt.id, memberId: 'eng', status: 'completed', evidenceIds: [evPre] })
    ledger.recordAttemptQuiescence({ projectId: p.id, expectedRevision: rev(), attemptId: stFix.attempt.id })

    // Negative: Re-review using snap-pre-handback (frozen BEFORE repair handback) MUST fail with FINDING_UNRESOLVED!
    ledger.addTask({ projectId: p.id, expectedRevision: rev(), id: 't-rev-pre', requirementId: 'r1', title: 'Rev pre', kind: 'review', dependencies: ['t-impl', 't-repair'], verifyCommands: [unitCmd] })
    const stRPre = ledger.startTask({ projectId: p.id, expectedRevision: rev(), taskId: 't-rev-pre', memberId: 'rev2' })
    const r2Actor = { kind: 'member', projectId: p.id, memberId: 'rev2', sessionId: 's-rev2', attemptId: stRPre.attempt.id }
    const evPreImpl = evidenceStore.captureRuntimeReceipt({
      projectId: p.id, taskId: 't-rev-pre', attemptId: stRPre.attempt.id, sessionId: 's-rev2',
      snapshotId: 'snap-pre-handback', commandId: 'unit', commandDigest: unitDigest, envDigest, specVersion: 1,
      outcome: 'exited', exitCode: 0, startedAt: fixedNow, endedAt: fixedNow,
    })
    const dPre = acceptance.submitDraft(r2Actor, {
      projectId: p.id, taskId: 't-rev-pre', attemptId: stRPre.attempt.id, snapshotId: 'snap-pre-handback',
      criteria: [
        { criterionId: 'ac-1', targetTaskId: 't-impl', status: 'passed', commandIds: ['unit'], evidenceIds: [evPreImpl], reason: 're-checked impl', businessBasis: 'ok', normativeCheck: 'none' },
        { criterionId: 'ac-1', targetTaskId: 't-repair', status: 'passed', commandIds: ['unit'], evidenceIds: [evPre], reason: 're-checked repair', businessBasis: 'ok', normativeCheck: 'none' },
      ],
      findings: [], resolvedFindingIds: [findingId], evidenceIds: [evPre, evPreImpl],
    })
    assert.throws(
      () => acceptance.finalize(r2Actor, { projectId: p.id, draftId: dPre.review.id, verdict: 'pass', reason: 'trying pre-handback snapshot', evidenceIds: [evPre, evPreImpl] }),
      (err) => err?.code === 'FINDING_UNRESOLVED',
      'snapshot frozen before repair handback must be rejected with FINDING_UNRESOLVED',
    )
    // Close blocked draft cleanly
    acceptance.finalize(r2Actor, { projectId: p.id, draftId: dPre.review.id, verdict: 'blocked', reason: 'stale pre-handback snapshot', evidenceIds: [evPre] })
    ledger.recordAttemptQuiescence({ projectId: p.id, expectedRevision: rev(), attemptId: stRPre.attempt.id })

    // Positive: Freeze fresh snapshot AFTER repair handback (still same ms!), capture post-handback receipt, re-review passes!
    ledger.recordSnapshot({ projectId: p.id, expectedRevision: rev(), id: 'snap-post-handback', requirementId: 'r1', repositoryRoot: workspace, treeDigest: '3'.repeat(64), dirtyDigest: '3'.repeat(64) })
    ledger.addTask({ projectId: p.id, expectedRevision: rev(), id: 't-rev-post', requirementId: 'r1', title: 'Rev post', kind: 'review', dependencies: ['t-impl', 't-repair'], verifyCommands: [unitCmd] })
    const stRPost = ledger.startTask({ projectId: p.id, expectedRevision: rev(), taskId: 't-rev-post', memberId: 'rev3' })
    const r3Actor = { kind: 'member', projectId: p.id, memberId: 'rev3', sessionId: 's-rev3', attemptId: stRPost.attempt.id }
    const evPost = evidenceStore.captureRuntimeReceipt({
      projectId: p.id, taskId: 't-rev-post', attemptId: stRPost.attempt.id, sessionId: 's-rev3',
      snapshotId: 'snap-post-handback', commandId: 'unit', commandDigest: unitDigest, envDigest, specVersion: 1,
      outcome: 'exited', exitCode: 0, startedAt: fixedNow, endedAt: fixedNow,
    })
    const dPost = acceptance.submitDraft(r3Actor, {
      projectId: p.id, taskId: 't-rev-post', attemptId: stRPost.attempt.id, snapshotId: 'snap-post-handback',
      criteria: [
        { criterionId: 'ac-1', targetTaskId: 't-impl', status: 'passed', commandIds: ['unit'], evidenceIds: [evPost], reason: 'post-handback impl verified', businessBasis: 'matches ac-1', normativeCheck: 'none' },
        { criterionId: 'ac-1', targetTaskId: 't-repair', status: 'passed', commandIds: ['unit'], evidenceIds: [evPost], reason: 'post-handback repair verified', businessBasis: 'bug fixed', normativeCheck: 'none' },
      ],
      findings: [], resolvedFindingIds: [findingId], evidenceIds: [evPost],
    })
    const finPost = acceptance.finalize(r3Actor, { projectId: p.id, draftId: dPost.review.id, verdict: 'pass', reason: 'verified after repair handback', evidenceIds: [evPost] })
    assert.equal(finPost.review.verdict, 'pass')
    ledger.recordAttemptQuiescence({ projectId: p.id, expectedRevision: rev(), attemptId: stRPost.attempt.id })
    assert.equal(acceptance.assertRequirementAccepted(p.id, 'r1', 'snap-post-handback').specVersion, 1)
  } finally {
    ledger.close()
    try { rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }) } catch { /* ignore */ }
  }
})
