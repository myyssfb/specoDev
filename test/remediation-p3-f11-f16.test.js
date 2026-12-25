import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createAcceptance } from '../src/core/acceptance.js'
import { computeVerifyCommandDigest, sha256, stableStringify, validateVerifyCommands } from '../src/core/contracts.js'
import { openLedger } from '../src/core/ledger.js'
import { createEvidenceStore } from '../src/host/evidence.js'
import { createAntigravityRuntime } from '../hosts/antigravity/server/mcp-server.js'
import { evaluatePreToolUse } from '../hosts/antigravity/server/policy.js'
import { reviewWorkspace } from '../hosts/antigravity/server/resume-workspace.js'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const agyRoot = join(repoRoot, 'hosts', 'antigravity')

function meta(c) {
  return { 'antigravity.google/conversation_id': c }
}

function makeCoreEnv(prefix = 'specodev-p3-core-') {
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
  const mandatory2Cmd = { id: 'mandatory2', executable: 'node', args: ['-e', '0'] }
  const unitDigest = computeVerifyCommandDigest(unitCmd)
  const envDigest = sha256(stableStringify({ platform: process.platform, arch: process.arch, nodeVersion: process.version, cwd: '.' }))

  let p = ledger.createProject({ id: 'p-p3', name: 'P3Core', workspace, goal: 'Core F11-F16' })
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
    root, workspace, ledger, evidenceStore, acceptance, projectId: p.id, unitCmd, mandatory2Cmd, unitDigest, envDigest, inputsDigest, ev1, rev,
    cleanup() {
      ledger.close()
      try { rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }) } catch { /* ignore */ }
    },
  }
}

function makeAgEnv(prefix = 'specodev-p3-ag-', execCommand = null) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const skillRoot = join(root, 'skills')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  mkdirSync(join(workspace, '.specodev'), { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(skillRoot, { recursive: true })
  writeFileSync(join(workspace, 'src', 'calc.js'), 'export function add(a, b) { return a + b }\n', 'utf8')
  writeFileSync(join(workspace, '.specodev', 'constitution.md'), '# Constitution v1\n', 'utf8')
  return {
    root, workspace, dataDir, skillRoot, execCommand,
    cleanup() { try { rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }) } catch { /* ignore */ } },
  }
}

async function bootAgFixture(env, { github = null, execCommand = null } = {}) {
  const rt = createAntigravityRuntime({
    pluginRoot: agyRoot,
    dataDir: env.dataDir,
    github,
    skillRoots: [env.skillRoot],
    execCommand: execCommand ?? env.execCommand ?? (async () => ({ exitCode: 0, stdout: 'ok', stderr: '' })),
  })
  const rootConv = 'conv-p3-root'
  const capConv = 'conv-p3-cap'
  rt.runtimeStore.recordWorkspace({ sessionId: rootConv, workspace: env.workspace, source: 'host_workspace_paths' })
  const prep = await rt.callTool({
    name: 'specodev_session',
    arguments: {
      action: 'prepare', expectedRevision: 0, requestId: 'p3-prep-0001',
      draft: {
        name: 'P3Fix', goal: 'Verify F11-F16',
        requirement: {
          title: 'Finite add', sourceRefs: ['doc:spec-v1'],
          acceptanceCriteria: [{ id: 'ac-1', text: 'add returns finite sum', commandIds: ['unit'] }],
        },
        roleSkills: {},
        capabilities: ['dispatch', 'workspace_write', 'verification', 'github_push', 'github_pr'],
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
      requestId: 'p3-start-0001',
      expectedDraftRevision: prep.structuredContent.draft.revision,
      draftDigest: prep.structuredContent.draft.digest,
      capabilities: ['dispatch', 'workspace_write', 'verification', 'github_push', 'github_pr'],
    },
    _meta: meta(rootConv),
  })
  assert.equal(started.structuredContent.ok, true, JSON.stringify(started.structuredContent))
  const projectId = started.structuredContent.launch.projectId
  const getRev = () => rt.ledger.getProject(projectId).revision

  evaluatePreToolUse({
    rawEvent: {
      hookEventName: 'PreToolUse', conversationId: capConv,
      lastUserInput: started.structuredContent.launch.captainMarker,
      toolCall: { name: 'mcp_specodev_specodev_specodev_snapshot', args: { projectId } },
    },
    runtimeStore: rt.runtimeStore, ledger: rt.ledger,
    onCaptainBound({ projectId: pid, memberId, sessionId, operationId }) {
      rt.control.confirmCaptainLaunch({ projectId: pid, memberId, sessionId, operationId })
    },
  })
  const bindMember = (conv, brief, memberId) => evaluatePreToolUse({
    rawEvent: {
      hookEventName: 'PreToolUse', conversationId: conv,
      lastUserInput: brief,
      toolCall: { name: 'mcp_specodev_specodev_specodev_snapshot', args: { projectId } },
    },
    runtimeStore: rt.runtimeStore, ledger: rt.ledger,
    onMemberBound({ projectId: pid, attemptId, sessionId, nonce }) {
      const p = rt.ledger.getProject(pid)
      rt.ledger.recordDispatchAccepted({ projectId: pid, expectedRevision: p.revision, attemptId, hostMessageId: nonce, sessionId })
      rt.ledger.markMemberSession({ projectId: pid, memberId, sessionId })
    },
  })
  return { rt, projectId, getRev, rootConv, capConv, bindMember }
}

// ============================================================================
// F11: Duplicate finding IDs MUST be rejected, never silently deduped
// ============================================================================
test('F11: duplicate resolvedFindingIds and addressesFindingIds are rejected with INVALID_INPUT before Set deduplication', () => {
  const ctx = makeCoreEnv('specodev-f11-')
  const { ledger, evidenceStore, acceptance, projectId, unitCmd, unitDigest, envDigest, inputsDigest, ev1, rev } = ctx
  try {
    // Review 1 rejects with finding fid
    ledger.addTask({ projectId, expectedRevision: rev(), id: 't-rev-1', requirementId: 'r1', title: 'Rev1', kind: 'review', dependencies: ['t-impl'] })
    const st1 = ledger.startTask({ projectId, expectedRevision: rev(), taskId: 't-rev-1', memberId: 'rev' })
    const revA1 = { kind: 'member', projectId, memberId: 'rev', sessionId: 's-rev', attemptId: st1.attempt.id }
    const d1 = acceptance.submitDraft(revA1, {
      projectId, taskId: 't-rev-1', attemptId: st1.attempt.id, snapshotId: 'snap-1',
      criteria: [{ criterionId: 'ac-1', status: 'failed', commandIds: ['unit'], evidenceIds: [ev1], reason: 'defect' }],
      findings: [{ severity: 'medium', category: 'defect', problem: 'bad edge', requiredFix: 'fix edge' }],
      evidenceIds: [ev1],
    })
    if (d1.review.state === 'critic_pending') {
      const stC = ledger.startTask({ projectId, expectedRevision: rev(), taskId: `critic-${d1.review.id}`, memberId: 'crit' })
      acceptance.submitCritic({ kind: 'member', projectId, memberId: 'crit', sessionId: 's-crit', attemptId: stC.attempt.id }, {
        projectId, draftId: d1.review.id, position: 'agree', findings: [], evidenceIds: [ev1],
      })
      ledger.recordAttemptQuiescence({ projectId, expectedRevision: rev(), attemptId: stC.attempt.id })
    }
    const fin1 = acceptance.finalize(revA1, { projectId, draftId: d1.review.id, verdict: 'needs_revision', reason: 'fix edge', evidenceIds: [ev1] })
    const fid = fin1.review.findings[0].id
    ledger.recordAttemptQuiescence({ projectId, expectedRevision: rev(), attemptId: st1.attempt.id })

    // F11: Duplicate addressesFindingIds on repair task add MUST fail!
    assert.throws(
      () => ledger.addTask({
        projectId, expectedRevision: rev(), id: 't-fix-dup', requirementId: 'r1', title: 'Repair dup', kind: 'repair',
        dependencies: ['t-impl'], inScope: ['src/math.js'], addressesFindingIds: [fid, fid],
        acceptanceCriteria: [{ id: 'ac-1', text: 'finite add', commandIds: ['unit'] }], verifyCommands: [unitCmd],
      }),
      (err) => err?.code === 'INVALID_INPUT' && /duplicate/u.test(err.message),
      'duplicate addressesFindingIds must be rejected',
    )

    // Positive control: single valid addressesFindingIds works
    ledger.addTask({
      projectId, expectedRevision: rev(), id: 't-fix-ok', requirementId: 'r1', title: 'Repair ok', kind: 'repair',
      dependencies: ['t-impl'], inScope: ['src/math.js'], addressesFindingIds: [fid],
      acceptanceCriteria: [{ id: 'ac-1', text: 'finite add', commandIds: ['unit'] }], verifyCommands: [unitCmd],
    })
    // Duplicate on task.edit (updatePendingTask) MUST fail
    assert.throws(
      () => ledger.updatePendingTask({ projectId, expectedRevision: rev(), taskId: 't-fix-ok', patch: { addressesFindingIds: [fid, fid] } }),
      (err) => err?.code === 'INVALID_INPUT' && /duplicate/u.test(err.message),
    )

    // Complete repair (with pre-handback snapshot), then freeze post-handback snapshot snap-2
    const stFix = ledger.startTask({ projectId, expectedRevision: rev(), taskId: 't-fix-ok', memberId: 'eng' })
    ledger.recordSnapshot({ projectId, expectedRevision: rev(), id: 'snap-pre', requirementId: 'r1', repositoryRoot: ctx.workspace, treeDigest: 'c'.repeat(64), dirtyDigest: 'd'.repeat(64) })
    const inputsDigestPre = ledger.getSnapshotInputs(projectId, 'snap-pre')?.digest ?? 'c'.repeat(64)
    const evFixPre = evidenceStore.captureRuntimeReceipt({
      projectId, taskId: 't-fix-ok', attemptId: stFix.attempt.id, sessionId: 's-eng',
      snapshotId: 'snap-pre', commandId: 'unit', commandDigest: unitDigest, envDigest, inputsDigest: inputsDigestPre, specVersion: 1,
      outcome: 'exited', exitCode: 0, startedAt: 30, endedAt: 40,
    })
    ledger.finishTask({ projectId, expectedRevision: rev(), taskId: 't-fix-ok', attemptId: stFix.attempt.id, memberId: 'eng', status: 'completed', evidenceIds: [evFixPre] })
    ledger.recordAttemptQuiescence({ projectId, expectedRevision: rev(), attemptId: stFix.attempt.id })
    // Freeze post-handback snapshot AFTER repair handback (F09)
    ledger.recordSnapshot({ projectId, expectedRevision: rev(), id: 'snap-2', requirementId: 'r1', repositoryRoot: ctx.workspace, treeDigest: 'e'.repeat(64), dirtyDigest: 'f'.repeat(64) })
    const inputsDigest2 = ledger.getSnapshotInputs(projectId, 'snap-2')?.digest ?? 'e'.repeat(64)

    ledger.addTask({ projectId, expectedRevision: rev(), id: 't-rev-2', requirementId: 'r1', title: 'Rev2', kind: 'review', dependencies: ['t-impl', 't-fix-ok'], verifyCommands: [unitCmd] })
    const st2 = ledger.startTask({ projectId, expectedRevision: rev(), taskId: 't-rev-2', memberId: 'rev' })
    const revA2 = { kind: 'member', projectId, memberId: 'rev', sessionId: 's-rev', attemptId: st2.attempt.id }
    const evRev2 = evidenceStore.captureRuntimeReceipt({
      projectId, taskId: 't-rev-2', attemptId: st2.attempt.id, sessionId: 's-rev',
      snapshotId: 'snap-2', commandId: 'unit', commandDigest: unitDigest, envDigest, inputsDigest: inputsDigest2, specVersion: 1,
      outcome: 'exited', exitCode: 0, startedAt: 50, endedAt: 60,
    })

    // F11: Duplicate resolvedFindingIds on re-review MUST fail with INVALID_INPUT (not silently deduped)!
    assert.throws(
      () => acceptance.submitDraft(revA2, {
        projectId, taskId: 't-rev-2', attemptId: st2.attempt.id, snapshotId: 'snap-2',
        criteria: [
          {
            criterionId: 'ac-1', targetTaskId: 't-impl', status: 'passed', commandIds: ['unit'], evidenceIds: [evRev2],
            reason: 'verified impl', businessBasis: 'edge fixed', normativeCheck: 'none',
          },
          {
            criterionId: 'ac-1', targetTaskId: 't-fix-ok', status: 'passed', commandIds: ['unit'], evidenceIds: [evRev2],
            reason: 'verified repair', businessBasis: 'edge fixed', normativeCheck: 'none',
          },
        ],
        findings: [], resolvedFindingIds: [fid, fid], evidenceIds: [evRev2],
      }),
      (err) => err?.code === 'INVALID_INPUT' && /duplicate/u.test(err.message),
      'duplicate resolvedFindingIds must be rejected',
    )

    // Positive control: single valid resolvedFindingIds passes
    const d2 = acceptance.submitDraft(revA2, {
      projectId, taskId: 't-rev-2', attemptId: st2.attempt.id, snapshotId: 'snap-2',
      criteria: [
        { criterionId: 'ac-1', targetTaskId: 't-impl', status: 'passed', commandIds: ['unit'], evidenceIds: [evRev2], reason: 'ok', businessBasis: 'ok', normativeCheck: 'none' },
        { criterionId: 'ac-1', targetTaskId: 't-fix-ok', status: 'passed', commandIds: ['unit'], evidenceIds: [evRev2], reason: 'fixed', businessBasis: 'ok', normativeCheck: 'none' },
      ],
      findings: [], resolvedFindingIds: [fid], evidenceIds: [evRev2],
    })
    const fin2 = acceptance.finalize(revA2, { projectId, draftId: d2.review.id, verdict: 'pass', reason: 'fixed', evidenceIds: [evRev2] })
    assert.equal(fin2.review.verdict, 'pass')
    assert.deepEqual(fin2.review.resolvedFindingIds, [fid])
  } finally {
    ctx.cleanup()
  }
})

// ============================================================================
// F12: Spawn failure -> start_failed / not_run (never failed exitCode=1);
// verifyCommand envConstraints bound to digest and enforced
// ============================================================================
test('F12: spawn failure records start_failed/not_run with safe reason; envConstraints validated, digested, and enforced before spawn', async () => {
  // 1. Unit contract checks for envConstraints
  assert.throws(
    () => validateVerifyCommands([{ id: 'u', executable: 'node', args: ['-e', '0'], envConstraints: { apiKey: 'fake' } }]),
    (err) => err?.code === 'INVALID_INPUT' && /sensitive/u.test(err.message),
  )
  const cmdA = validateVerifyCommands([{ id: 'u', executable: 'node', args: ['-e', '0'], envConstraints: { platform: 'linux' } }])[0]
  const cmdB = validateVerifyCommands([{ id: 'u', executable: 'node', args: ['-e', '0'], envConstraints: { platform: 'win32' } }])[0]
  assert.notEqual(computeVerifyCommandDigest(cmdA), computeVerifyCommandDigest(cmdB), 'envConstraints must be bound into commandDigest')

  // 2. Spawn failure in host-adapter via specodev_verify
  const spawnErrEnv = makeAgEnv('specodev-f12-spawn-', async () => {
    const err = new Error('spawn definitely_missing_tool ENOENT')
    err.code = 'ENOENT'
    err.errno = -4058
    err.syscall = 'spawn definitely_missing_tool'
    throw err
  })
  const { rt, projectId, getRev, capConv, bindMember } = await bootAgFixture(spawnErrEnv)
  try {
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'f12-sc-eng01', payload: { role: 'engineer', count: 1, reason: 'impl' } }, _meta: meta(capConv) })
    const engId = rt.ledger.listMembers(projectId).find((m) => m.role === 'engineer').id
    await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'f12-add-imp1',
        payload: {
          id: 't-impl', requirementId: 'req-session', title: 'Impl', kind: 'implementation',
          inScope: ['src/calc.js'],
          acceptanceCriteria: [{ id: 'ac-1', text: 'works', commandIds: ['unit', 'badplatform'] }],
          verifyCommands: [
            { id: 'unit', executable: 'definitely_missing_tool', args: [] },
            { id: 'badplatform', executable: 'node', args: ['-e', '0'], envConstraints: { platform: 'plan9-nonexistent' } },
          ],
        },
      },
      _meta: meta(capConv),
    })
    const disp = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'f12-disp-im1', payload: { taskId: 't-impl', memberId: engId } }, _meta: meta(capConv) })
    const attId = disp.structuredContent.result.attemptId
    const engConv = 'conv-f12-eng'
    bindMember(engConv, disp.structuredContent.result.launch.launchBrief, engId)
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.restate', expectedRevision: getRev(), requestId: 'f12-rest-im1', payload: { taskId: 't-impl', attemptId: attId, implements: 'impl', acceptance: 'ac-1', excluded: 'none' } }, _meta: meta(engConv) })

    const verSpawn = await rt.callTool({
      name: 'specodev_verify',
      arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'f12-ver-spawn1', payload: { taskId: 't-impl', attemptId: attId, snapshotId: 'snap-req', commandId: 'unit' } },
      _meta: meta(engConv),
    })
    const resSpawn = verSpawn.structuredContent.result
    assert.equal(resSpawn.outcome, 'start_failed', JSON.stringify(resSpawn))
    assert.equal(resSpawn.exitCode, null)
    assert.equal(resSpawn.status, 'not_run', 'spawn failure must be not_run, NOT failed')
    assert.match(resSpawn.failureReason, /ENOENT/u)
    assert.ok(resSpawn.observedEnv && resSpawn.observedEnv.platform === process.platform)

    // Environment constraint mismatch: must NOT spawn; outcome=start_failed, status=not_run, reason names constraint
    const verEnvMismatch = await rt.callTool({
      name: 'specodev_verify',
      arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'f12-ver-envmm1', payload: { taskId: 't-impl', attemptId: attId, snapshotId: 'snap-req', commandId: 'badplatform' } },
      _meta: meta(engConv),
    })
    const resEnv = verEnvMismatch.structuredContent.result
    assert.equal(resEnv.outcome, 'start_failed')
    assert.equal(resEnv.exitCode, null)
    assert.equal(resEnv.status, 'not_run')
    assert.match(resEnv.failureReason, /environment constraint unsatisfied/u)
    assert.match(resEnv.failureReason, /platform expected plan9-nonexistent/u)
  } finally {
    rt.close()
    spawnErrEnv.cleanup()
  }
})

// ============================================================================
// F13: Revision-locked pagination cursor + oversized item text continuation
// ============================================================================
test('F13: revision-locked cursor rejects stale revision and 30,000-char oversized item is fully reconstructible via text channel chunks', async () => {
  const env = makeAgEnv('specodev-f13-')
  const { rt, projectId, getRev, rootConv, capConv } = await bootAgFixture(env)
  try {
    // Add 50 Chinese tasks + 1 oversized task (>30,000 chars via frozen verifyCommands args)
    for (let i = 1; i <= 50; i += 1) {
      await rt.callTool({
        name: 'specodev_task',
        arguments: {
          projectId, type: 'task.add', expectedRevision: getRev(), requestId: `f13-add-t${String(i).padStart(3, '0')}`,
          payload: { id: `t-${String(i).padStart(2, '0')}`, requirementId: 'req-session', title: `中文任务标题-${i}`, kind: 'implementation', inScope: [`src/f${i}.js`] },
        },
        _meta: meta(capConv),
      })
    }
    const hugeArgs = Array.from({ length: 14 }, () => '超长说明参数'.repeat(400)) // 14 * 2400 = 33,600+ chars
    const addHuge = await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'f13-add-huge1',
        payload: {
          id: 't-huge', requirementId: 'req-session', title: '超长任务', kind: 'implementation', inScope: ['src/huge.js'],
          verifyCommands: [{ id: 'huge', executable: 'node', args: hugeArgs }],
        },
      },
      _meta: meta(capConv),
    })
    assert.equal(addHuge.structuredContent.ok, true, JSON.stringify(addHuge.structuredContent))

    // Page 1: 30 tasks + nextCursor locked to current revision
    const p1 = await rt.callTool({
      name: 'specodev_snapshot',
      arguments: { projectId, section: 'tasks', offset: 0, limit: 30, expectedRevision: getRev() },
      _meta: meta(capConv),
    })
    assert.equal(p1.structuredContent.ok, true)
    assert.equal(p1.structuredContent.items.length, 30)
    assert.equal(p1.structuredContent.hasMore, true)
    assert.ok(typeof p1.structuredContent.nextCursor === 'string')

    // Follow cursor -> page 2 returns remaining 21 items (total 51)
    const p2 = await rt.callTool({
      name: 'specodev_snapshot',
      arguments: { projectId, cursor: p1.structuredContent.nextCursor },
      _meta: meta(capConv),
    })
    assert.equal(p2.structuredContent.ok, true)
    assert.equal(p2.structuredContent.items.length, 21)
    const allIds = new Set([...p1.structuredContent.items, ...p2.structuredContent.items].map((x) => x.id))
    assert.equal(allIds.size, 51)

    // F13 stale cursor / expectedRevision mismatch -> SNAPSHOT_CURSOR_STALE with requireRefresh=true
    const staleExpected = await rt.callTool({
      name: 'specodev_snapshot',
      arguments: { projectId, section: 'tasks', expectedRevision: getRev() - 1 },
      _meta: meta(capConv),
    })
    assert.equal(staleExpected.isError, true)
    assert.equal(staleExpected.structuredContent.error.code, 'SNAPSHOT_CURSOR_STALE')
    assert.equal(staleExpected.structuredContent.error.requireRefresh, true)

    // Advance project revision (requirement.update) -> old cursor MUST be rejected as stale!
    await rt.callTool({
      name: 'specodev_plan',
      arguments: {
        projectId, type: 'requirement.update', expectedRevision: getRev(), requestId: 'f13-req-update1',
        payload: { requirementId: 'req-session', reason: 'bump revision to test cursor staleness', title: 'Finite add v2' },
      },
      _meta: meta(capConv),
    })
    const staleCursor = await rt.callTool({
      name: 'specodev_snapshot',
      arguments: { projectId, cursor: p1.structuredContent.nextCursor },
      _meta: meta(capConv),
    })
    assert.equal(staleCursor.isError, true)
    assert.equal(staleCursor.structuredContent.error.code, 'SNAPSHOT_CURSOR_STALE')
    assert.equal(staleCursor.structuredContent.error.requireRefresh, true)

    // Oversized item text channel continuation: filter to only t-huge using offset 50 or section tasks with itemId
    const hugeFirst = await rt.callTool({
      name: 'specodev_snapshot',
      arguments: { projectId, section: 'tasks', offset: 50, limit: 1, expectedRevision: getRev() },
      _meta: meta(capConv),
    })
    const text1 = JSON.parse(hugeFirst.content[0].text)
    assert.equal(text1.truncated, true)
    assert.equal(text1.items.length, 1)
    const chunk1 = text1.items[0]
    assert.equal(chunk1.id, 't-huge')
    assert.equal(chunk1.oversized, true)
    assert.equal(chunk1.totalChars > 29_000, true)
    assert.equal(chunk1.hasMoreChars, true)
    assert.ok(chunk1.itemTextChunk.length > 1000)
    assert.ok(typeof chunk1.nextCursor === 'string')

    // Continue reading via cursor until hasMoreChars=false
    let assembled = chunk1.itemTextChunk
    let curCursor = chunk1.nextCursor
    let guard = 0
    while (curCursor && guard < 10) {
      const nextPage = await rt.callTool({
        name: 'specodev_snapshot',
        arguments: { projectId, cursor: curCursor },
        _meta: meta(capConv),
      })
      const textNext = JSON.parse(nextPage.content[0].text)
      assert.ok(typeof textNext.textChunk === 'string' && textNext.textChunk.length > 0)
      assembled += textNext.textChunk
      if (!textNext.hasMoreChars) {
        curCursor = null
        break
      }
      curCursor = textNext.nextCursor
      guard += 1
    }
    assert.equal(curCursor, null, 'must reach end of oversized item')
    assert.equal(assembled.length, chunk1.totalChars, 'reassembled text channel length must equal totalChars')
    const parsedHuge = JSON.parse(assembled)
    assert.equal(parsedHuge.id, 't-huge')
    assert.deepEqual(parsedHuge.verifyCommands[0].args, hugeArgs, 'reassembled text channel must faithfully reconstruct all oversized args')
  } finally {
    rt.close()
    env.cleanup()
  }
})

// ============================================================================
// F14: sourceRefs-only change marks affected tasks conservatively + records decidedBy/basis
// ============================================================================
test('F14: sourceRefs-only update conservatively marks affectedTaskIds with decidedBy and decisionBasis; explicit impactAssessment can narrow', () => {
  const ctx = makeCoreEnv('specodev-f14-')
  const { ledger, projectId, rev } = ctx
  try {
    // Add a second active task + a cancelled task
    ledger.addTask({
      projectId, expectedRevision: rev(), id: 't-impl-2', requirementId: 'r1', title: 'Impl 2', kind: 'implementation',
      inScope: ['src/math2.js'], acceptanceCriteria: [{ id: 'ac-1', text: 'finite add', commandIds: ['unit'] }], verifyCommands: [ctx.unitCmd],
    })
    ledger.addTask({
      projectId, expectedRevision: rev(), id: 't-cancel', requirementId: 'r1', title: 'Cancelled', kind: 'work', inScope: ['src/x.js'],
    })
    ledger.supersedeTask({ projectId, expectedRevision: rev(), taskId: 't-cancel', replacementTaskIds: ['t-impl-2'], reason: 'merged' })

    // SourceRefs-only change: title & criteria unchanged
    const out = ledger.updateRequirement({
      projectId, expectedRevision: rev(), requirementId: 'r1',
      reason: 'switch spec source document', sourceRefs: ['doc:v2-new-source'],
      decidedBy: 'user', decisionBasis: 'Updated upstream requirement doc reference',
    })
    assert.equal(out.impact.sourceRefsChanged, true)
    assert.equal(out.impact.impactBasis, 'conservative_source_ref_change')
    assert.equal(out.impact.decidedBy, 'user')
    assert.equal(out.impact.decisionBasis, 'Updated upstream requirement doc reference')
    assert.ok(out.impact.affectedTaskIds.includes('t-impl'), JSON.stringify(out.impact))
    assert.ok(out.impact.affectedTaskIds.includes('t-impl-2'), JSON.stringify(out.impact))
    assert.equal(out.impact.affectedTaskIds.includes('t-cancel'), false, 'cancelled tasks excluded')
    assert.equal(out.revisionRecord.decidedBy, 'user')
    assert.equal(out.revisionRecord.decisionBasis, 'Updated upstream requirement doc reference')

    // Explicit narrowing with basis
    const outNarrow = ledger.updateRequirement({
      projectId, expectedRevision: rev(), requirementId: 'r1',
      reason: 'refine source doc link', sourceRefs: ['doc:v3-final'],
      decidedBy: 'member:captain-1', decisionBasis: 'Reviewed mapping of new doc',
      impactAssessment: { affectedTaskIds: ['t-impl-2'], basis: 'only t-impl-2 implements changed section 3.2' },
    })
    assert.deepEqual(outNarrow.impact.affectedTaskIds, ['t-impl-2'])
    assert.match(outNarrow.impact.impactBasis, /^narrowed:/u)
    assert.equal(outNarrow.impact.decidedBy, 'member:captain-1')

    // Unknown task in impactAssessment rejected
    assert.throws(
      () => ledger.updateRequirement({
        projectId, expectedRevision: rev(), requirementId: 'r1',
        reason: 'bad narrowing', sourceRefs: ['doc:v4'],
        impactAssessment: { affectedTaskIds: ['t-nonexistent'], basis: 'made up' },
      }),
      (err) => err?.code === 'INVALID_INPUT',
    )
  } finally {
    ctx.cleanup()
  }
})

// ============================================================================
// F15: reviewWorkspace digest directly binds canonicalized workspace identity
// ============================================================================
test('F15: reviewWorkspace binds canonicalized workspace identity into confirmation digest; cross-workspace confirmation is rejected', () => {
  const current = { kind: 'git', branch: 'main', head: 'a'.repeat(40), count: 0, digest: 'b'.repeat(64) }
  const projA = { id: 'p1', sessionId: 's1', revision: 5, workspace: 'C:\\work\\repoA' }
  const projB = { id: 'p1', sessionId: 's1', revision: 5, workspace: 'C:\\work\\repoB' }
  const rA = reviewWorkspace(projA, null, current, null)
  const rB = reviewWorkspace(projB, null, current, null)
  assert.ok(rA && rB)
  assert.notEqual(rA.digest, rB.digest, 'different workspace identities must yield different confirmation digests')
  assert.equal(rA.workspace, 'C:/work/repoA')
  // Same workspace trailing slash/separators canonicalize identically
  const rA2 = reviewWorkspace({ ...projA, workspace: 'C:/work/repoA/' }, null, current, null)
  assert.equal(rA.digest, rA2.digest)
  // Confirmation digest from workspace A MUST NOT confirm workspace B
  assert.notEqual(reviewWorkspace(projB, null, current, rA.digest), null, 'digest from workspace A must not validate workspace B')
  // Confirmation digest for matching workspace passes
  assert.equal(reviewWorkspace(projA, null, current, rA.digest), null)
})

// ============================================================================
// F16: Delivery / acceptance rejection explicitly names missing required commands
// ============================================================================
test('F16: PR eligibility / delivery rejection names specific missing required verifyCommands alongside missing independent pass, with zero external GitHub calls', async () => {
  let githubCalls = 0
  const mockGithub = {
    getRepository: async () => { githubCalls += 1; return { owner: 'o', name: 'r' } },
    createPrivateRepository: async () => { githubCalls += 1; return { owner: 'o', name: 'r' } },
    createPullRequest: async () => { githubCalls += 1; return {} },
    listPullRequests: async () => { githubCalls += 1; return [] },
  }
  const env = makeAgEnv('specodev-f16-')
  const { rt, projectId, getRev, capConv, bindMember } = await bootAgFixture(env, { github: mockGithub })
  try {
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'f16-sc-eng01', payload: { role: 'engineer', count: 1, reason: 'impl' } }, _meta: meta(capConv) })
    const engId = rt.ledger.listMembers(projectId).find((m) => m.role === 'engineer').id
    await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'f16-add-imp1',
        payload: {
          id: 't1', requirementId: 'req-session', title: 'Impl with 2 required cmds', kind: 'implementation',
          inScope: ['src/calc.js'],
          acceptanceCriteria: [{ id: 'ac-1', text: 'works', commandIds: ['unit', 'mandatory2'] }],
          verifyCommands: [
            { id: 'unit', executable: 'node', args: ['-e', '0'] },
            { id: 'mandatory2', executable: 'node', args: ['-e', '0'] },
          ],
        },
      },
      _meta: meta(capConv),
    })
    const disp = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'f16-disp-im1', payload: { taskId: 't1', memberId: engId } }, _meta: meta(capConv) })
    const attId = disp.structuredContent.result.attemptId
    const engConv = 'conv-f16-eng'
    bindMember(engConv, disp.structuredContent.result.launch.launchBrief, engId)
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.restate', expectedRevision: getRev(), requestId: 'f16-rest-im1', payload: { taskId: 't1', attemptId: attId, implements: 'calc', acceptance: 'ac-1', excluded: 'none' } }, _meta: meta(engConv) })
    const ver1 = await rt.callTool({
      name: 'specodev_verify',
      arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'f16-ver-unit1', payload: { taskId: 't1', attemptId: attId, snapshotId: 'snap-req', commandId: 'unit' } },
      _meta: meta(engConv),
    })
    const evUnit = ver1.structuredContent.result.evidenceId
    const snapId = ver1.structuredContent.result.snapshotId
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.result', expectedRevision: getRev(), requestId: 'f16-res-im1', payload: { taskId: 't1', attemptId: attId, status: 'completed', summary: 'ran only unit', evidenceIds: [evUnit] } }, _meta: meta(engConv) })
    await rt.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })

    // Attempt delivery (pr.prepare via specodev_dispatch) WITHOUT running mandatory2 or independent review -> must fail naming mandatory2 AND zero GitHub calls!
    const prRes = await rt.callTool({
      name: 'specodev_dispatch',
      arguments: {
        projectId, type: 'pr.prepare', expectedRevision: getRev(), requestId: 'f16-pr-block01',
        payload: { requirementId: 'req-session', snapshotId: snapId, title: 'PR', body: 'body' },
      },
      _meta: meta(capConv),
    })
    assert.equal(prRes.isError, true, JSON.stringify(prRes.structuredContent))
    assert.equal(prRes.structuredContent.error.code, 'ACCEPTANCE_BLOCKED')
    assert.match(prRes.structuredContent.error.message, /no independent pass for t1/u)
    assert.match(prRes.structuredContent.error.message, /mandatory2/u, 'error must specifically identify missing command mandatory2')
    assert.equal(githubCalls, 0, 'zero external GitHub calls allowed when delivery gate blocks')
  } finally {
    rt.close()
    env.cleanup()
  }
})
