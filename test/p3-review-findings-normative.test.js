import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createAcceptance } from '../src/core/acceptance.js'
import { computeVerifyCommandDigest } from '../src/core/contracts.js'
import { openLedger } from '../src/core/ledger.js'
import { createAntigravityRuntime } from '../hosts/antigravity/server/mcp-server.js'
import { evaluatePreToolUse } from '../hosts/antigravity/server/policy.js'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const agyRoot = join(repoRoot, 'hosts', 'antigravity')

function createMemEvidenceStore() {
  const trusted = new Set()
  const records = new Map()
  return {
    register(record) {
      records.set(record.id, record)
      trusted.add(record.id)
      return record
    },
    isTrusted: (id) => trusted.has(id),
    get: (id) => records.get(id) ?? null,
  }
}

function makeWorkspace(prefix = 'specodev-p3-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const skillRoot = join(root, 'skills')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  mkdirSync(join(workspace, '.specodev'), { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(skillRoot, { recursive: true })
  writeFileSync(join(workspace, 'src', 'a.js'), 'export const a = 1\n', 'utf8')
  writeFileSync(join(workspace, '.specodev', 'constitution.md'), '# Constitution\n- Always validate inputs\n', 'utf8')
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

function setupBasic({ workspace, clock }) {
  const ledger = openLedger(':memory:', clock ? { now: clock } : {})
  const evidenceStore = createMemEvidenceStore()
  const acceptance = createAcceptance({ ledger, evidenceStore })
  const unitCmd = { id: 'unit', executable: 'node', args: ['-e', '0'] }
  const unitDigest = computeVerifyCommandDigest(unitCmd)

  let p = ledger.createProject({ id: 'p-p3', name: 'P3', workspace, goal: 'test p3' })
  p = ledger.startProject(p.id, p.revision)
  p = ledger.addRequirement({
    projectId: p.id, expectedRevision: p.revision, id: 'r1', title: 'R1',
    acceptanceCriteria: [{ id: 'ac-1', text: 'works', commandIds: ['unit'] }],
  }).project
  for (const [id, role] of [['eng', 'engineer'], ['rev', 'reviewer'], ['crit', 'critic']]) {
    p = ledger.upsertMember({ projectId: p.id, expectedRevision: p.revision, id, role, sessionId: `s-${id}`, activity: 'idle' }).project
  }
  p = ledger.addTask({
    projectId: p.id, expectedRevision: p.revision, id: 't-impl', requirementId: 'r1',
    title: 'Impl', kind: 'implementation', inScope: ['src/a.js'],
    acceptanceCriteria: [{ id: 'ac-1', text: 'works', commandIds: ['unit'] }],
    verifyCommands: [unitCmd],
  }).project
  p = ledger.addTask({
    projectId: p.id, expectedRevision: p.revision, id: 't-rev-1', requirementId: 'r1',
    title: 'Rev1', kind: 'review', dependencies: ['t-impl'],
  }).project

  const stImpl = ledger.startTask({ projectId: p.id, expectedRevision: p.revision, taskId: 't-impl', memberId: 'eng' })
  p = ledger.recordSnapshot({ projectId: p.id, expectedRevision: stImpl.project.revision, id: 'snap-1', requirementId: 'r1', repositoryRoot: workspace, treeDigest: 'a'.repeat(64), dirtyDigest: 'b'.repeat(64) }).project
  const ev1 = {
    id: 'ev-1', projectId: p.id, taskId: 't-impl', attemptId: stImpl.attempt.id, sessionId: 's-eng',
    snapshotId: 'snap-1', kind: 'host_runtime', source: 'host_runtime',
    commandId: 'unit', commandDigest: unitDigest, exitCode: 0, status: 'passed',
  }
  evidenceStore.register(ev1)
  p = ledger.recordEvidence({ projectId: p.id, expectedRevision: p.revision, evidence: ev1 }).project
  p = ledger.finishTask({ projectId: p.id, expectedRevision: p.revision, taskId: 't-impl', attemptId: stImpl.attempt.id, memberId: 'eng', status: 'completed', evidenceIds: ['ev-1'] }).project
  p = ledger.recordAttemptQuiescence({ projectId: p.id, expectedRevision: p.revision, attemptId: stImpl.attempt.id }).project
  return { ledger, evidenceStore, acceptance, projectId: p.id, unitCmd, unitDigest, rev: () => ledger.getProject(p.id).revision }
}

test('C03: current review with open rule_violation or blocking defect CANNOT pass even when all tests are green; suggestion does not block; Critic challenge requires D02 rebuttal', () => {
  const { workspace, cleanup } = makeWorkspace('specodev-p3-c03-')
  const { ledger, acceptance, projectId, rev } = setupBasic({ workspace })
  try {
    const stRev = ledger.startTask({ projectId, expectedRevision: rev(), taskId: 't-rev-1', memberId: 'rev' })
    const revActor = { kind: 'member', projectId, memberId: 'rev', sessionId: 's-rev', attemptId: stRev.attempt.id }

    // 1. Medium rule_violation in current draft -> finalize('pass') MUST throw FINDING_UNRESOLVED!
    const d1 = acceptance.submitDraft(revActor, {
      projectId, taskId: 't-rev-1', attemptId: stRev.attempt.id, snapshotId: 'snap-1',
      criteria: [{ criterionId: 'ac-1', status: 'passed', evidenceIds: ['ev-1'], reason: 'unit passed', businessBasis: 'matches ac-1', normativeCheck: 'none' }],
      findings: [{ severity: 'medium', category: 'rule_violation', ruleRef: 'skill:corp', problem: 'violates rule', requiredFix: 'fix it' }],
      evidenceIds: ['ev-1'],
    })
    assert.throws(
      () => acceptance.finalize(revActor, { projectId, draftId: d1.review.id, verdict: 'pass', reason: 'trying to pass despite rule violation', evidenceIds: ['ev-1'] }),
      (err) => err?.code === 'FINDING_UNRESOLVED',
    )
    // Close as blocked; verify clean project with a non-blocking suggestion only CAN pass!
    acceptance.finalize(revActor, { projectId, draftId: d1.review.id, verdict: 'blocked', reason: 'close', evidenceIds: ['ev-1'] })
    const { workspace: wsSug, cleanup: cleanupSug } = makeWorkspace('specodev-p3-c03-sug-')
    const sugCtx = setupBasic({ workspace: wsSug })
    try {
      const stSug = sugCtx.ledger.startTask({ projectId: sugCtx.projectId, expectedRevision: sugCtx.rev(), taskId: 't-rev-1', memberId: 'rev' })
      const sugActor = { kind: 'member', projectId: sugCtx.projectId, memberId: 'rev', sessionId: 's-rev', attemptId: stSug.attempt.id }
      const dSug = sugCtx.acceptance.submitDraft(sugActor, {
        projectId: sugCtx.projectId, taskId: 't-rev-1', attemptId: stSug.attempt.id, snapshotId: 'snap-1',
        criteria: [{ criterionId: 'ac-1', status: 'passed', evidenceIds: ['ev-1'], reason: 'unit passed', businessBasis: 'matches ac-1', normativeCheck: 'none' }],
        findings: [{ severity: 'low', category: 'suggestion', problem: 'optional naming polish', requiredFix: 'optional' }],
        evidenceIds: ['ev-1'],
      })
      const finSug = sugCtx.acceptance.finalize(sugActor, { projectId: sugCtx.projectId, draftId: dSug.review.id, verdict: 'pass', reason: 'only non-blocking suggestion', evidenceIds: ['ev-1'] })
      assert.equal(finSug.review.verdict, 'pass')
    } finally {
      sugCtx.ledger.close()
      cleanupSug()
    }
  } finally {
    ledger.close()
    cleanup()
  }
})

test('C04 + C05: Reviewer and Critic findings with same externalId get distinct server PKs; BOTH business defect and rule_violation require finding-level repair closure', () => {
  let clock = 100
  const { workspace, cleanup } = makeWorkspace('specodev-p3-c04-c05-')
  const { ledger, evidenceStore, acceptance, projectId, unitCmd, unitDigest, rev } = setupBasic({ workspace, clock: () => ++clock })
  try {
    const stRev1 = ledger.startTask({ projectId, expectedRevision: rev(), taskId: 't-rev-1', memberId: 'rev' })
    const revActor1 = { kind: 'member', projectId, memberId: 'rev', sessionId: 's-rev', attemptId: stRev1.attempt.id }
    // Reviewer submits a high-severity business DEFECT with id 'F-SAME' (triggers Critic!)
    const d1 = acceptance.submitDraft(revActor1, {
      projectId, taskId: 't-rev-1', attemptId: stRev1.attempt.id, snapshotId: 'snap-1',
      criteria: [{ criterionId: 'ac-1', status: 'failed', evidenceIds: ['ev-1'] }],
      findings: [{ id: 'F-SAME', severity: 'high', category: 'defect', problem: 'business defect A', requiredFix: 'fix A' }],
      evidenceIds: ['ev-1'],
    })
    assert.equal(d1.critic.required, true)
    const stCrit = ledger.startTask({ projectId, expectedRevision: rev(), taskId: d1.critic.criticTaskId, memberId: 'crit' })
    const critActor = { kind: 'member', projectId, memberId: 'crit', sessionId: 's-crit', attemptId: stCrit.attempt.id }
    // Critic submits a DIFFERENT finding ALSO using model id 'F-SAME'!
    const critSub = acceptance.submitCritic(critActor, {
      projectId, draftId: d1.review.id, position: 'agree',
      findings: [{ id: 'F-SAME', severity: 'high', category: 'rule_violation', ruleRef: 'skill:corp', problem: 'normative violation B', requiredFix: 'fix B' }],
      evidenceIds: [],
    })
    const revFinding = critSub.review.findings[0]
    const critFinding = critSub.review.critic.findings[0]
    // C04: Distinct server-generated primary keys, both preserving externalId='F-SAME'
    assert.notEqual(revFinding.id, critFinding.id, 'Reviewer and Critic findings must have distinct server PKs')
    assert.equal(revFinding.externalId, 'F-SAME')
    assert.equal(critFinding.externalId, 'F-SAME')

    acceptance.finalize(revActor1, { projectId, draftId: d1.review.id, verdict: 'needs_revision', reason: 'two issues', evidenceIds: ['ev-1'] })

    // C04: Unknown/bogus finding ID in addressesFindingIds MUST be rejected on task.add!
    assert.throws(
      () => ledger.addTask({
        projectId, expectedRevision: rev(), id: 't-rep-bogus', requirementId: 'r1', title: 'Bogus', kind: 'repair',
        dependencies: ['t-impl'], inScope: ['src/a.js'], addressesFindingIds: ['fnd-does-not-exist'],
      }),
      (err) => err?.code === 'INVALID_INPUT',
    )

    // C05: Repair addresses ONLY critFinding.id (omitting business defect revFinding.id) -> MUST STAY BLOCKED!
    ledger.addTask({
      projectId, expectedRevision: rev(), id: 't-rep-partial', requirementId: 'r1', title: 'Partial fix', kind: 'repair',
      dependencies: ['t-impl'], inScope: ['src/a.js'], addressesFindingIds: [critFinding.id],
      acceptanceCriteria: [{ id: 'ac-1', text: 'works', commandIds: ['unit'] }], verifyCommands: [unitCmd],
    })
    const stRep = ledger.startTask({ projectId, expectedRevision: rev(), taskId: 't-rep-partial', memberId: 'eng' })
    ledger.recordSnapshot({ projectId, expectedRevision: rev(), id: 'snap-2', requirementId: 'r1', repositoryRoot: workspace, treeDigest: 'd'.repeat(64), dirtyDigest: 'e'.repeat(64) })
    const evRep = { id: 'ev-rep', projectId, taskId: 't-rep-partial', attemptId: stRep.attempt.id, sessionId: 's-eng', snapshotId: 'snap-2', kind: 'host_runtime', source: 'host_runtime', commandId: 'unit', commandDigest: unitDigest, exitCode: 0, status: 'passed' }
    evidenceStore.register(evRep)
    ledger.recordEvidence({ projectId, expectedRevision: rev(), evidence: evRep })
    ledger.finishTask({ projectId, expectedRevision: rev(), taskId: 't-rep-partial', attemptId: stRep.attempt.id, memberId: 'eng', status: 'completed', evidenceIds: ['ev-rep'] })
    ledger.recordAttemptQuiescence({ projectId, expectedRevision: rev(), attemptId: stRep.attempt.id })

    ledger.addTask({ projectId, expectedRevision: rev(), id: 't-rev-2', requirementId: 'r1', title: 'Rev2', kind: 'review', dependencies: ['t-impl', 't-rep-partial'], verifyCommands: [unitCmd] })
    const stRev2 = ledger.startTask({ projectId, expectedRevision: rev(), taskId: 't-rev-2', memberId: 'rev' })
    const revActor2 = { kind: 'member', projectId, memberId: 'rev', sessionId: 's-rev', attemptId: stRev2.attempt.id }
    const evRev2 = { id: 'ev-rev-2', projectId, taskId: 't-rev-2', attemptId: stRev2.attempt.id, sessionId: 's-rev', snapshotId: 'snap-2', kind: 'host_runtime', source: 'host_runtime', commandId: 'unit', commandDigest: unitDigest, exitCode: 0, status: 'passed' }
    evidenceStore.register(evRev2)
    ledger.recordEvidence({ projectId, expectedRevision: rev(), evidence: evRev2 })

    const d2 = acceptance.submitDraft(revActor2, {
      projectId, taskId: 't-rev-2', attemptId: stRev2.attempt.id, snapshotId: 'snap-2',
      criteria: [
        { criterionId: 'ac-1', targetTaskId: 't-impl', status: 'passed', evidenceIds: ['ev-rev-2'], reason: 're-checked impl', businessBasis: 'matches ac-1', normativeCheck: 'none' },
        { criterionId: 'ac-1', targetTaskId: 't-rep-partial', status: 'passed', evidenceIds: ['ev-rep', 'ev-rev-2'], reason: 're-checked repair', businessBasis: 'matches ac-1', normativeCheck: 'none' },
      ],
      findings: [], resolvedFindingIds: [critFinding.id], evidenceIds: ['ev-rep', 'ev-rev-2'],
    })
    // Business defect revFinding.id was NEVER addressed/resolved -> MUST throw FINDING_UNRESOLVED!
    assert.throws(
      () => acceptance.finalize(revActor2, { projectId, draftId: d2.review.id, verdict: 'pass', reason: 'only fixed B', evidenceIds: ['ev-rep', 'ev-rev-2'] }),
      (err) => err?.code === 'FINDING_UNRESOLVED',
    )
  } finally {
    ledger.close()
    cleanup()
  }
})

test('C06: same-millisecond reverse order (snapshot frozen BEFORE repair started) is rejected via monotonic eventSeq, while true forward order passes even on same ms', () => {
  let nowVal = 100
  const { workspace, cleanup } = makeWorkspace('specodev-p3-c06-')
  const { ledger, evidenceStore, acceptance, projectId, unitCmd, unitDigest, rev } = setupBasic({ workspace, clock: () => nowVal })
  try {
    const stRev1 = ledger.startTask({ projectId, expectedRevision: rev(), taskId: 't-rev-1', memberId: 'rev' })
    const revActor1 = { kind: 'member', projectId, memberId: 'rev', sessionId: 's-rev', attemptId: stRev1.attempt.id }
    const d1 = acceptance.submitDraft(revActor1, {
      projectId, taskId: 't-rev-1', attemptId: stRev1.attempt.id, snapshotId: 'snap-1',
      criteria: [{ criterionId: 'ac-1', status: 'failed', evidenceIds: ['ev-1'] }],
      findings: [{ severity: 'medium', category: 'rule_violation', ruleRef: 'skill:corp', problem: 'bug', requiredFix: 'fix' }],
      evidenceIds: ['ev-1'],
    })
    const fid = d1.review.findings[0].id
    if (d1.critic.required) {
      const stCrit = ledger.startTask({ projectId, expectedRevision: rev(), taskId: d1.critic.criticTaskId, memberId: 'crit' })
      acceptance.submitCritic({ kind: 'member', projectId, memberId: 'crit', sessionId: 's-crit', attemptId: stCrit.attempt.id }, {
        projectId, draftId: d1.review.id, position: 'agree', findings: [], evidenceIds: [],
      })
    }
    acceptance.finalize(revActor1, { projectId, draftId: d1.review.id, verdict: 'needs_revision', reason: 'fix it', evidenceIds: ['ev-1'] })

    // Same millisecond 110: FIRST freeze snap-bad, THEN start repair!
    nowVal = 110
    ledger.recordSnapshot({ projectId, expectedRevision: rev(), id: 'snap-bad', requirementId: 'r1', repositoryRoot: workspace, treeDigest: 'f'.repeat(64), dirtyDigest: '0'.repeat(64) })
    ledger.addTask({
      projectId, expectedRevision: rev(), id: 't-rep', requirementId: 'r1', title: 'Rep', kind: 'repair',
      dependencies: ['t-impl'], inScope: ['src/a.js'], addressesFindingIds: [fid],
      acceptanceCriteria: [{ id: 'ac-1', text: 'works', commandIds: ['unit'] }], verifyCommands: [unitCmd],
    })
    const stRep = ledger.startTask({ projectId, expectedRevision: rev(), taskId: 't-rep', memberId: 'eng' })
    nowVal = 120
    const evRep = { id: 'ev-rep-bad', projectId, taskId: 't-rep', attemptId: stRep.attempt.id, sessionId: 's-eng', snapshotId: 'snap-bad', kind: 'host_runtime', source: 'host_runtime', commandId: 'unit', commandDigest: unitDigest, exitCode: 0, status: 'passed' }
    evidenceStore.register(evRep)
    ledger.recordEvidence({ projectId, expectedRevision: rev(), evidence: evRep })
    ledger.finishTask({ projectId, expectedRevision: rev(), taskId: 't-rep', attemptId: stRep.attempt.id, memberId: 'eng', status: 'completed', evidenceIds: ['ev-rep-bad'] })
    ledger.recordAttemptQuiescence({ projectId, expectedRevision: rev(), attemptId: stRep.attempt.id })

    nowVal = 140
    ledger.addTask({ projectId, expectedRevision: rev(), id: 't-rev-2', requirementId: 'r1', title: 'Rev2', kind: 'review', dependencies: ['t-impl', 't-rep'], verifyCommands: [unitCmd] })
    const stRev2 = ledger.startTask({ projectId, expectedRevision: rev(), taskId: 't-rev-2', memberId: 'rev' })
    const revActor2 = { kind: 'member', projectId, memberId: 'rev', sessionId: 's-rev', attemptId: stRev2.attempt.id }
    const evRev2 = { id: 'ev-rev-bad', projectId, taskId: 't-rev-2', attemptId: stRev2.attempt.id, sessionId: 's-rev', snapshotId: 'snap-bad', kind: 'host_runtime', source: 'host_runtime', commandId: 'unit', commandDigest: unitDigest, exitCode: 0, status: 'passed' }
    evidenceStore.register(evRev2)
    ledger.recordEvidence({ projectId, expectedRevision: rev(), evidence: evRev2 })

    const d2 = acceptance.submitDraft(revActor2, {
      projectId, taskId: 't-rev-2', attemptId: stRev2.attempt.id, snapshotId: 'snap-bad',
      criteria: [
        { criterionId: 'ac-1', targetTaskId: 't-impl', status: 'passed', evidenceIds: ['ev-rep-bad', 'ev-rev-bad'], reason: 're-check impl', businessBasis: 'matches ac-1', normativeCheck: 'none' },
        { criterionId: 'ac-1', targetTaskId: 't-rep', status: 'passed', evidenceIds: ['ev-rep-bad', 'ev-rev-bad'], reason: 're-check rep', businessBasis: 'matches ac-1', normativeCheck: 'none' },
      ],
      findings: [], resolvedFindingIds: [fid], evidenceIds: ['ev-rep-bad', 'ev-rev-bad'],
    })
    assert.throws(
      () => acceptance.finalize(revActor2, { projectId, draftId: d2.review.id, verdict: 'pass', reason: 'same-ms reverse snap', evidenceIds: ['ev-rep-bad', 'ev-rev-bad'] }),
      (err) => err?.code === 'FINDING_UNRESOLVED',
    )

    // Positive control: true forward causal order ALL on the EXACT SAME millisecond (clock frozen at 500) PASSES!
    const { workspace: ws2, cleanup: cleanup2 } = makeWorkspace('specodev-p3-c06-good-')
    const goodCtx = setupBasic({ workspace: ws2, clock: () => 500 })
    try {
      const gRev = goodCtx.rev
      const stR1 = goodCtx.ledger.startTask({ projectId: goodCtx.projectId, expectedRevision: gRev(), taskId: 't-rev-1', memberId: 'rev' })
      const rActor1 = { kind: 'member', projectId: goodCtx.projectId, memberId: 'rev', sessionId: 's-rev', attemptId: stR1.attempt.id }
      const gd1 = goodCtx.acceptance.submitDraft(rActor1, {
        projectId: goodCtx.projectId, taskId: 't-rev-1', attemptId: stR1.attempt.id, snapshotId: 'snap-1',
        criteria: [{ criterionId: 'ac-1', status: 'failed', evidenceIds: ['ev-1'] }],
        findings: [{ severity: 'medium', category: 'rule_violation', ruleRef: 'skill:corp', problem: 'bug', requiredFix: 'fix' }],
        evidenceIds: ['ev-1'],
      })
      const gFid = gd1.review.findings[0].id
      let stC = null
      if (gd1.critic.required) {
        stC = goodCtx.ledger.startTask({ projectId: goodCtx.projectId, expectedRevision: gRev(), taskId: gd1.critic.criticTaskId, memberId: 'crit' })
        goodCtx.acceptance.submitCritic({ kind: 'member', projectId: goodCtx.projectId, memberId: 'crit', sessionId: 's-crit', attemptId: stC.attempt.id }, {
          projectId: goodCtx.projectId, draftId: gd1.review.id, position: 'agree', findings: [], evidenceIds: [],
        })
      }
      goodCtx.acceptance.finalize(rActor1, { projectId: goodCtx.projectId, draftId: gd1.review.id, verdict: 'needs_revision', reason: 'fix it', evidenceIds: ['ev-1'] })
      goodCtx.ledger.recordAttemptQuiescence({ projectId: goodCtx.projectId, expectedRevision: gRev(), attemptId: stR1.attempt.id })
      if (stC) goodCtx.ledger.recordAttemptQuiescence({ projectId: goodCtx.projectId, expectedRevision: gRev(), attemptId: stC.attempt.id })

      goodCtx.ledger.addTask({
        projectId: goodCtx.projectId, expectedRevision: gRev(), id: 't-rep-good', requirementId: 'r1', title: 'Rep good', kind: 'repair',
        dependencies: ['t-impl'], inScope: ['src/a.js'], addressesFindingIds: [gFid],
        acceptanceCriteria: [{ id: 'ac-1', text: 'works', commandIds: ['unit'] }], verifyCommands: [goodCtx.unitCmd],
      })
      const stRepGood = goodCtx.ledger.startTask({ projectId: goodCtx.projectId, expectedRevision: gRev(), taskId: 't-rep-good', memberId: 'eng' })
      // Pre-handback self-test snapshot, then handback, then freeze post-handback snapshot snap-good (all at same ms 500!)
      goodCtx.ledger.recordSnapshot({ projectId: goodCtx.projectId, expectedRevision: gRev(), id: 'snap-pre-good', requirementId: 'r1', repositoryRoot: ws2, treeDigest: '0'.repeat(64), dirtyDigest: '0'.repeat(64) })
      const evRepGood = { id: 'ev-rep-good', projectId: goodCtx.projectId, taskId: 't-rep-good', attemptId: stRepGood.attempt.id, sessionId: 's-eng', snapshotId: 'snap-pre-good', kind: 'host_runtime', source: 'host_runtime', commandId: 'unit', commandDigest: goodCtx.unitDigest, exitCode: 0, status: 'passed' }
      goodCtx.evidenceStore.register(evRepGood)
      goodCtx.ledger.recordEvidence({ projectId: goodCtx.projectId, expectedRevision: gRev(), evidence: evRepGood })
      goodCtx.ledger.finishTask({ projectId: goodCtx.projectId, expectedRevision: gRev(), taskId: 't-rep-good', attemptId: stRepGood.attempt.id, memberId: 'eng', status: 'completed', evidenceIds: ['ev-rep-good'] })
      goodCtx.ledger.recordAttemptQuiescence({ projectId: goodCtx.projectId, expectedRevision: gRev(), attemptId: stRepGood.attempt.id })
      goodCtx.ledger.recordSnapshot({ projectId: goodCtx.projectId, expectedRevision: gRev(), id: 'snap-good', requirementId: 'r1', repositoryRoot: ws2, treeDigest: '1'.repeat(64), dirtyDigest: '2'.repeat(64) })

      goodCtx.ledger.addTask({ projectId: goodCtx.projectId, expectedRevision: gRev(), id: 't-rev-2', requirementId: 'r1', title: 'Rev2', kind: 'review', dependencies: ['t-impl', 't-rep-good'], verifyCommands: [goodCtx.unitCmd] })
      const stR2 = goodCtx.ledger.startTask({ projectId: goodCtx.projectId, expectedRevision: gRev(), taskId: 't-rev-2', memberId: 'rev' })
      const rActor2 = { kind: 'member', projectId: goodCtx.projectId, memberId: 'rev', sessionId: 's-rev', attemptId: stR2.attempt.id }
      const evR2 = { id: 'ev-rev-good', projectId: goodCtx.projectId, taskId: 't-rev-2', attemptId: stR2.attempt.id, sessionId: 's-rev', snapshotId: 'snap-good', kind: 'host_runtime', source: 'host_runtime', commandId: 'unit', commandDigest: goodCtx.unitDigest, exitCode: 0, status: 'passed' }
      goodCtx.evidenceStore.register(evR2)
      goodCtx.ledger.recordEvidence({ projectId: goodCtx.projectId, expectedRevision: gRev(), evidence: evR2 })
      const gd2 = goodCtx.acceptance.submitDraft(rActor2, {
        projectId: goodCtx.projectId, taskId: 't-rev-2', attemptId: stR2.attempt.id, snapshotId: 'snap-good',
        criteria: [
          { criterionId: 'ac-1', targetTaskId: 't-impl', status: 'passed', evidenceIds: ['ev-rev-good'], reason: 're-verified impl', businessBasis: 'matches ac-1', normativeCheck: 'none' },
          { criterionId: 'ac-1', targetTaskId: 't-rep-good', status: 'passed', evidenceIds: ['ev-rev-good'], reason: 're-verified repair', businessBasis: 'bug fixed', normativeCheck: 'none' },
        ],
        findings: [], resolvedFindingIds: [gFid], evidenceIds: ['ev-rev-good'],
      })
      const finGood = goodCtx.acceptance.finalize(rActor2, { projectId: goodCtx.projectId, draftId: gd2.review.id, verdict: 'pass', reason: 'same-ms forward causal order ok', evidenceIds: ['ev-rev-good'] })
      assert.equal(finGood.review.verdict, 'pass')
      goodCtx.ledger.recordAttemptQuiescence({ projectId: goodCtx.projectId, expectedRevision: gRev(), attemptId: stR2.attempt.id })
      assert.ok(goodCtx.acceptance.assertRequirementAccepted(goodCtx.projectId, 'r1', 'snap-good'))
    } finally {
      goodCtx.ledger.close()
      cleanup2()
    }
  } finally {
    ledger.close()
    cleanup()
  }
})

test('I05: reviewer dispatched under specVersion v1 CANNOT silently upgrade to v2 when requirement updates mid-attempt', () => {
  const { workspace, cleanup } = makeWorkspace('specodev-p3-i05-')
  const { ledger, evidenceStore, acceptance, projectId, unitDigest, rev } = setupBasic({ workspace })
  try {
    // Register v1 receipt carrying envDigest & inputsDigest so D03 reuse proof can be evaluated
    const snapInputsDigest = ledger.getSnapshotInputs(projectId, 'snap-1')?.digest ?? 'a'.repeat(64)
    const tImplAttempts = ledger.listAttempts(projectId).filter((a) => a.taskId === 't-impl')
    const evV1 = {
      id: 'ev-v1-env', projectId, taskId: 't-impl', attemptId: tImplAttempts[0].id,
      sessionId: 's-eng', snapshotId: 'snap-1', kind: 'host_runtime', source: 'host_runtime',
      commandId: 'unit', commandDigest: unitDigest, inputsDigest: snapInputsDigest, envDigest: 'c'.repeat(64), exitCode: 0, status: 'passed',
    }
    evidenceStore.register(evV1)
    ledger.recordEvidence({ projectId, expectedRevision: rev(), evidence: evV1 })

    // Reviewer attempt starts under specVersion v1
    const stRev1 = ledger.startTask({ projectId, expectedRevision: rev(), taskId: 't-rev-1', memberId: 'rev' })
    const revActor1 = { kind: 'member', projectId, memberId: 'rev', sessionId: 's-rev', attemptId: stRev1.attempt.id }

    // While rev1 is active, requirement updates to v2 (same criterion ID ac-1, changed text!)
    ledger.updateRequirement({
      projectId, expectedRevision: rev(), requirementId: 'r1', reason: 'tighten business rule',
      acceptanceCriteria: [{ id: 'ac-1', text: 'works AND rejects NaN', commandIds: ['unit'] }],
    })
    assert.equal(ledger.getRequirement(projectId, 'r1').specVersion, 2)

    // Old v1 reviewer submits draft with verified D03 reuse proof -> draft stays bound to specVersion 1, finalize pass rejects SPEC_VERSION_STALE!
    const d1 = acceptance.submitDraft(revActor1, {
      projectId, taskId: 't-rev-1', attemptId: stRev1.attempt.id, snapshotId: 'snap-1',
      criteria: [{ criterionId: 'ac-1', status: 'passed', evidenceIds: ['ev-v1-env'], reason: 'checked under v1', businessBasis: 'matches v1', normativeCheck: 'none' }],
      findings: [], evidenceIds: ['ev-v1-env'],
      evidenceReuseProofs: [{
        evidenceId: 'ev-v1-env', targetTaskId: 't-impl', criterionIds: ['ac-1'],
        inputs: { previousDigest: snapInputsDigest, currentDigest: snapInputsDigest, basis: 'same snap-1 inputs' },
        command: { commandId: 'unit', previousDigest: unitDigest, currentDigest: unitDigest, basis: 'identical unit command' },
        environment: { previousDigest: 'c'.repeat(64), currentDigest: 'c'.repeat(64), basis: 'identical runtime env' },
        scope: { previousTargetTaskId: 't-impl', currentTargetTaskId: 't-impl', previousInScope: ['src/a.js'], currentInScope: ['src/a.js'], basis: 'same target scope' },
      }],
    })
    assert.equal(d1.review.specVersion, 1, 'old attempt must stay bound to dispatched specVersion 1')
    assert.throws(
      () => acceptance.finalize(revActor1, { projectId, draftId: d1.review.id, verdict: 'pass', reason: 'stale v1 review', evidenceIds: ['ev-v1-env'] }),
      (err) => err?.code === 'SPEC_VERSION_STALE',
    )
  } finally {
    ledger.close()
    cleanup()
  }
})

test('I06 + I07: normativeRefs enforces full 64-hex SHA-256 against host-mounted set (rejecting fabricated/short/missing refs), and reviewer/critic inherit skills & outputs across A->B->C supersede chains', async () => {
  const { workspace, dataDir, skillRoot, cleanup } = makeWorkspace('specodev-p3-i06-i07-')
  const skillDir = join(skillRoot, 'leaf-guard')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: leaf-guard\ndescription: Leaf C guard\n---\n# Rule\nMust obey C\n', 'utf8')

  const rt = createAntigravityRuntime({
    pluginRoot: agyRoot,
    dataDir,
    skillRoots: [skillRoot],
    execCommand: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
  })
  const meta = (c) => ({ 'antigravity.google/conversation_id': c })
  const rootConv = 'conv-p3-root'
  const capConv = 'conv-p3-cap'
  const engConv = 'conv-p3-eng'
  const revConv = 'conv-p3-rev'
  try {
    rt.runtimeStore.recordWorkspace({ sessionId: rootConv, workspace, source: 'host_workspace_paths' })
    const prep = await rt.callTool({
      name: 'specodev_session',
      arguments: {
        action: 'prepare', expectedRevision: 0, requestId: 'p3-prep-01',
        draft: {
          name: 'P3Norm', goal: 'Test I06 and I07',
          requirement: { title: 'Req', acceptanceCriteria: [{ id: 'ac-1', text: 'ok', commandIds: ['unit'] }] },
          capabilities: ['dispatch', 'workspace_write', 'verification'],
          models: { default: { provider: 'antigravity', model: 'flash' }, roles: { captain: { provider: 'antigravity', model: 'inherit' }, engineer: { provider: 'antigravity', model: 'flash' }, reviewer: { provider: 'antigravity', model: 'flash' }, critic: { provider: 'antigravity', model: 'inherit' } } },
          team: { mode: 'adaptive', maxEngineers: 1, maxReviewers: 1, maxCritics: 1, autoScale: true, continuousMembers: true },
        },
      },
      _meta: meta(rootConv),
    })
    const started = await rt.callTool({
      name: 'specodev_ui_start_team',
      arguments: { requestId: 'p3-start-01', expectedDraftRevision: prep.structuredContent.draft.revision, draftDigest: prep.structuredContent.draft.digest, capabilities: ['dispatch', 'workspace_write', 'verification'] },
      _meta: meta(rootConv),
    })
    const projectId = started.structuredContent.launch.projectId
    const getRev = () => rt.ledger.getProject(projectId).revision
    evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: capConv, lastUserInput: started.structuredContent.launch.captainMarker, toolCall: { name: 'mcp_specodev_specodev_specodev_snapshot', args: { projectId } } },
      runtimeStore: rt.runtimeStore, ledger: rt.ledger,
      onCaptainBound({ projectId: pid, memberId, sessionId, operationId }) { rt.control.confirmCaptainLaunch({ projectId: pid, memberId, sessionId, operationId }) },
    })
    const bindMem = (conv, brief, memberId) => evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: conv, lastUserInput: brief, toolCall: { name: 'mcp_specodev_specodev_specodev_snapshot', args: { projectId } } },
      runtimeStore: rt.runtimeStore, ledger: rt.ledger,
      onMemberBound({ projectId: pid, attemptId, sessionId, nonce }) {
        const p = rt.ledger.getProject(pid)
        rt.ledger.recordDispatchAccepted({ projectId: pid, expectedRevision: p.revision, attemptId, hostMessageId: nonce, sessionId })
        rt.ledger.markMemberSession({ projectId: pid, memberId, sessionId })
      },
    })

    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'p3-sc-eng', payload: { role: 'engineer', count: 1, reason: 'e' } }, _meta: meta(capConv) })
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'p3-sc-rev', payload: { role: 'reviewer', count: 1, reason: 'r' } }, _meta: meta(capConv) })
    const engId = rt.ledger.listMembers(projectId).find((m) => m.role === 'engineer').id
    const revId = rt.ledger.listMembers(projectId).find((m) => m.role === 'reviewer').id
    const unitCmd = { id: 'unit', executable: 'node', args: ['-e', '0'] }

    // Chain A -> B -> C where C declares task-level skill 'leaf-guard'
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'p3-add-a', payload: { id: 't-a', requirementId: 'req-session', title: 'A', kind: 'implementation', inScope: ['src/a.js'], acceptanceCriteria: [{ id: 'ac-1', text: 'ok', commandIds: ['unit'] }], verifyCommands: [unitCmd] } }, _meta: meta(capConv) })
    const dispA = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'p3-disp-a', payload: { taskId: 't-a', memberId: engId } }, _meta: meta(capConv) })
    const attA = dispA.structuredContent.result.attemptId
    bindMem(engConv, dispA.structuredContent.result.launch.launchBrief, engId)
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.restate', expectedRevision: getRev(), requestId: 'p3-rest-a', payload: { taskId: 't-a', attemptId: attA, implements: 'a', acceptance: 'ac-1', excluded: 'none' } }, _meta: meta(engConv) })
    const failA = await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.result', expectedRevision: getRev(), requestId: 'p3-fail-a', payload: { taskId: 't-a', attemptId: attA, status: 'failed', summary: 'failed A', failure: { code: 'TEST_FAIL', summary: 'failed', uncertain: false } } }, _meta: meta(engConv) })
    assert.equal(failA.structuredContent.ok, true, JSON.stringify(failA.structuredContent))
    await rt.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })

    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'p3-add-b', payload: { id: 't-b', requirementId: 'req-session', title: 'B', kind: 'implementation', inScope: ['src/a.js'], acceptanceCriteria: [{ id: 'ac-1', text: 'ok', commandIds: ['unit'] }], verifyCommands: [unitCmd] } }, _meta: meta(capConv) })
    const supAB = await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.supersede', expectedRevision: getRev(), requestId: 'p3-sup-ab', payload: { taskId: 't-a', replacementTaskIds: ['t-b'], reason: 'A->B' } }, _meta: meta(capConv) })
    assert.equal(supAB.structuredContent.ok, true, JSON.stringify(supAB.structuredContent))
    const dispB = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'p3-disp-b', payload: { taskId: 't-b', memberId: engId } }, _meta: meta(capConv) })
    assert.equal(dispB.structuredContent.ok, true, JSON.stringify(dispB.structuredContent))
    const attB = dispB.structuredContent.result.attemptId
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.restate', expectedRevision: getRev(), requestId: 'p3-rest-b', payload: { taskId: 't-b', attemptId: attB, implements: 'b', acceptance: 'ac-1', excluded: 'none' } }, _meta: meta(engConv) })
    const failB = await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.result', expectedRevision: getRev(), requestId: 'p3-fail-b', payload: { taskId: 't-b', attemptId: attB, status: 'failed', summary: 'failed B', failure: { code: 'TEST_FAIL', summary: 'failed', uncertain: false } } }, _meta: meta(engConv) })
    assert.equal(failB.structuredContent.ok, true, JSON.stringify(failB.structuredContent))
    await rt.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })

    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'p3-add-c', payload: { id: 't-c', requirementId: 'req-session', title: 'C leaf', kind: 'implementation', inScope: ['src/a.js'], skills: ['leaf-guard'], acceptanceCriteria: [{ id: 'ac-1', text: 'ok', commandIds: ['unit'] }], verifyCommands: [unitCmd] } }, _meta: meta(capConv) })
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.supersede', expectedRevision: getRev(), requestId: 'p3-sup-bc', payload: { taskId: 't-b', replacementTaskIds: ['t-c'], reason: 'B->C' } }, _meta: meta(capConv) })
    const dispC = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'p3-disp-c', payload: { taskId: 't-c', memberId: engId } }, _meta: meta(capConv) })
    const attC = dispC.structuredContent.result.attemptId
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.restate', expectedRevision: getRev(), requestId: 'p3-rest-c', payload: { taskId: 't-c', attemptId: attC, implements: 'c', acceptance: 'ac-1', excluded: 'none' } }, _meta: meta(engConv) })
    const verC = await rt.callTool({ name: 'specodev_verify', arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'p3-ver-c', payload: { taskId: 't-c', attemptId: attC, snapshotId: 'snap-x', commandId: 'unit' } }, _meta: meta(engConv) })
    const evC = verC.structuredContent.result.evidenceId
    const snapC = verC.structuredContent.result.snapshotId
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.result', expectedRevision: getRev(), requestId: 'p3-done-c', payload: { taskId: 't-c', attemptId: attC, status: 'completed', summary: 'completed C leaf output', evidenceIds: [evC] } }, _meta: meta(engConv) })
    await rt.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })

    // Review task depends directly on cancelled t-a!
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'p3-add-rev', payload: { id: 't-rev', requirementId: 'req-session', title: 'Review A chain', kind: 'review', dependencies: ['t-a'] } }, _meta: meta(capConv) })
    const dispRev = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'p3-disp-rev', payload: { taskId: 't-rev', memberId: revId } }, _meta: meta(capConv) })
    assert.equal(dispRev.structuredContent.ok, true, JSON.stringify(dispRev.structuredContent))
    const revLaunch = dispRev.structuredContent.result.launch
    const attRev = dispRev.structuredContent.result.attemptId
    // I07 + I06: Reviewer launchBrief MUST include leaf C's skill 'leaf-guard', leaf C's output summary, AND full 64-hex digests!
    assert.ok(revLaunch.launchBrief.includes('leaf-guard'), 'I07: reviewer must inherit leaf C skill')
    assert.ok(revLaunch.launchBrief.includes('completed C leaf output'), 'I07: reviewer must inherit leaf C output')
    const leafRef = revLaunch.mountedNormativeRefs.find((r) => r.name === 'leaf-guard')
    const constRef = revLaunch.mountedNormativeRefs.find((r) => r.kind === 'constitution')
    assert.ok(leafRef && /^[0-9a-f]{64}$/u.test(leafRef.contentDigest))
    assert.ok(constRef && /^[0-9a-f]{64}$/u.test(constRef.contentDigest))
    assert.ok(revLaunch.launchBrief.includes(leafRef.contentDigest), 'I06: launchBrief must expose full 64-hex skill digest to read-only reviewer')
    assert.ok(revLaunch.launchBrief.includes(constRef.contentDigest), 'I06: launchBrief must expose full 64-hex constitution digest to read-only reviewer')

    bindMem(revConv, revLaunch.launchBrief, revId)

    // I06: Short 8-hex digest or fabricated 'absent' skill MUST be rejected!
    const shortRes = await rt.callTool({
      name: 'specodev_review',
      arguments: {
        projectId, type: 'review.draft', expectedRevision: getRev(), requestId: 'p3-short-ref',
        payload: {
          taskId: 't-rev', attemptId: attRev, snapshotId: snapC,
          criteria: [{ criterionId: 'ac-1', status: 'passed', evidenceIds: [evC], reason: 'checked leaf C', businessBasis: 'matches ac-1', normativeCheck: 'none' }],
          findings: [], normativeRefs: [{ kind: 'skill', name: 'absent', contentDigest: 'deadbeef' }], evidenceIds: [evC],
        },
      },
      _meta: meta(revConv),
    })
    assert.equal(shortRes.isError, true)

    // I06: Omitting mounted normativeRefs when skills/constitution were mounted MUST be rejected!
    const omitRes = await rt.callTool({
      name: 'specodev_review',
      arguments: {
        projectId, type: 'review.draft', expectedRevision: getRev(), requestId: 'p3-omit-ref',
        payload: {
          taskId: 't-rev', attemptId: attRev, snapshotId: snapC,
          criteria: [{ criterionId: 'ac-1', status: 'passed', evidenceIds: [evC], reason: 'checked leaf C', businessBasis: 'matches ac-1', normativeCheck: 'none' }],
          findings: [], normativeRefs: [], evidenceIds: [evC],
        },
      },
      _meta: meta(revConv),
    })
    assert.equal(omitRes.isError, true)

    // Exact host-mounted 64-hex normativeRefs passes!
    const goodRefs = revLaunch.mountedNormativeRefs.map((r) => ({ kind: r.kind, name: r.name, contentDigest: r.contentDigest }))
    const goodDraft = await rt.callTool({
      name: 'specodev_review',
      arguments: {
        projectId, type: 'review.draft', expectedRevision: getRev(), requestId: 'p3-good-ref',
        payload: {
          taskId: 't-rev', attemptId: attRev, snapshotId: snapC,
          criteria: [{ criterionId: 'ac-1', status: 'passed', evidenceIds: [evC], reason: 'checked leaf C and mounted rules', businessBasis: 'matches ac-1', normativeCheck: 'checked leaf-guard and constitution' }],
          findings: [], normativeRefs: goodRefs, evidenceIds: [evC],
        },
      },
      _meta: meta(revConv),
    })
    assert.equal(goodDraft.structuredContent.ok, true, JSON.stringify(goodDraft.structuredContent))
    const fin = await rt.callTool({
      name: 'specodev_review',
      arguments: { projectId, type: 'review.finalize', expectedRevision: getRev(), requestId: 'p3-fin-good', payload: { draftId: goodDraft.structuredContent.result.review.id, verdict: 'pass', reason: 'verified leaf C and mounted rules', evidenceIds: [evC] } },
      _meta: meta(revConv),
    })
    assert.equal(fin.structuredContent.ok, true, JSON.stringify(fin.structuredContent))
  } finally {
    rt.close()
    cleanup()
  }
})
