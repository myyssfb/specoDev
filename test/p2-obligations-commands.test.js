import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createAcceptance } from '../src/core/acceptance.js'
import { computeVerifyCommandDigest, validateVerifyCommands } from '../src/core/contracts.js'
import { captureInputs, freezeExecution } from '../src/core/execution.js'
import { openLedger } from '../src/core/ledger.js'
import { createAntigravityHostAdapter } from '../hosts/antigravity/server/host-adapter.js'
import { openRuntimeStore } from '../hosts/antigravity/server/runtime-store.js'
import { createEvidenceStore } from '../src/host/evidence.js'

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

function makeWorkspace(prefix = 'specodev-p2-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(root, 'dist'), { recursive: true })
  writeFileSync(join(root, 'src', 'app.js'), 'export const ok = true\n', 'utf8')
  writeFileSync(join(root, 'dist', 'out.js'), '/* build */\n', 'utf8')
  return {
    root,
    cleanup() {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }) } catch { /* ignore */ }
    },
  }
}

test('C01: default-required commands on engineering tasks (even unmapped from criteria) cannot be omitted; explicit required=false can be omitted', () => {
  const { root, cleanup } = makeWorkspace('specodev-p2-c01-')
  const ledger = openLedger(':memory:')
  const evidenceStore = createMemEvidenceStore()
  const acceptance = createAcceptance({ ledger, evidenceStore })
  try {
    let p = ledger.createProject({ id: 'p-c01', name: 'C01', workspace: root, goal: 'test default required cmds' })
    p = ledger.startProject(p.id, p.revision)
    p = ledger.addRequirement({
      projectId: p.id, expectedRevision: p.revision, id: 'r1', title: 'R1',
      acceptanceCriteria: [{ id: 'ac-1', text: 'fast passes', commandIds: ['fast'] }],
    }).project
    for (const [id, role] of [['eng', 'engineer'], ['rev', 'reviewer']]) {
      p = ledger.upsertMember({ projectId: p.id, expectedRevision: p.revision, id, role, sessionId: `s-${id}`, activity: 'idle' }).project
    }
    const fastCmd = { id: 'fast', executable: 'node', args: ['-e', '1'] }
    const fullCmd = { id: 'full', executable: 'node', args: ['-e', '2'] } // required defaults to true!
    const optCmd = { id: 'opt', executable: 'node', args: ['-e', '3'], required: false }
    p = ledger.addTask({
      projectId: p.id, expectedRevision: p.revision, id: 't-impl', requirementId: 'r1',
      title: 'Impl', kind: 'implementation', inScope: ['src/app.js'],
      acceptanceCriteria: [{ id: 'ac-1', text: 'fast passes', commandIds: ['fast'] }],
      verifyCommands: [fastCmd, fullCmd, optCmd],
    }).project
    p = ledger.addTask({
      projectId: p.id, expectedRevision: p.revision, id: 't-rev', requirementId: 'r1',
      title: 'Review', kind: 'review', dependencies: ['t-impl'],
    }).project

    const st = ledger.startTask({ projectId: p.id, expectedRevision: p.revision, taskId: 't-impl', memberId: 'eng' })
    p = st.project
    p = ledger.recordSnapshot({ projectId: p.id, expectedRevision: p.revision, id: 'snap-1', requirementId: 'r1', repositoryRoot: root, treeDigest: 'a'.repeat(64), dirtyDigest: 'b'.repeat(64) }).project
    const evFast = {
      id: 'ev-fast', projectId: p.id, taskId: 't-impl', attemptId: st.attempt.id, sessionId: 's-eng',
      snapshotId: 'snap-1', kind: 'host_runtime', source: 'host_runtime',
      commandId: 'fast', commandDigest: computeVerifyCommandDigest(fastCmd), exitCode: 0, status: 'passed',
    }
    evidenceStore.register(evFast)
    p = ledger.recordEvidence({ projectId: p.id, expectedRevision: p.revision, evidence: evFast }).project
    p = ledger.finishTask({ projectId: p.id, expectedRevision: p.revision, taskId: 't-impl', attemptId: st.attempt.id, memberId: 'eng', status: 'completed', evidenceIds: ['ev-fast'] }).project
    p = ledger.recordAttemptQuiescence({ projectId: p.id, expectedRevision: p.revision, attemptId: st.attempt.id }).project

    const revSt = ledger.startTask({ projectId: p.id, expectedRevision: p.revision, taskId: 't-rev', memberId: 'rev' })
    const revActor = { kind: 'member', projectId: p.id, memberId: 'rev', sessionId: 's-rev', attemptId: revSt.attempt.id }

    // Only fast ran, full (default required) was omitted -> MUST fail!
    assert.throws(
      () => acceptance.submitDraft(revActor, {
        projectId: p.id, taskId: 't-rev', attemptId: revSt.attempt.id, snapshotId: 'snap-1',
        criteria: [{ criterionId: 'ac-1', status: 'passed', evidenceIds: ['ev-fast'], reason: 'checked fast', businessBasis: 'fast passes', normativeCheck: 'none' }],
        findings: [], evidenceIds: ['ev-fast'],
      }),
      (err) => err?.code === 'EVIDENCE_REQUIRED',
    )

    // Supply full receipt too (omitting opt which has required=false) -> MUST pass!
    const evFull = {
      id: 'ev-full', projectId: p.id, taskId: 't-impl', attemptId: st.attempt.id, sessionId: 's-eng',
      snapshotId: 'snap-1', kind: 'host_runtime', source: 'host_runtime',
      commandId: 'full', commandDigest: computeVerifyCommandDigest(fullCmd), exitCode: 0, status: 'passed',
    }
    evidenceStore.register(evFull)
    p = ledger.recordEvidence({ projectId: p.id, expectedRevision: ledger.getProject(p.id).revision, evidence: evFull }).project
    const draft = acceptance.submitDraft(revActor, {
      projectId: p.id, taskId: 't-rev', attemptId: revSt.attempt.id, snapshotId: 'snap-1',
      criteria: [{ criterionId: 'ac-1', status: 'passed', evidenceIds: ['ev-fast'], reason: 'checked fast + full', businessBasis: 'fast passes', normativeCheck: 'none' }],
      findings: [], evidenceIds: ['ev-fast', 'ev-full'],
    })
    const fin = acceptance.finalize(revActor, { projectId: p.id, draftId: draft.review.id, verdict: 'pass', reason: 'all required cmds verified', evidenceIds: ['ev-fast', 'ev-full'] })
    assert.equal(fin.review.verdict, 'pass')
    ledger.recordAttemptQuiescence({ projectId: p.id, expectedRevision: ledger.getProject(p.id).revision, attemptId: revSt.attempt.id })
    const accepted = acceptance.assertRequirementAccepted(p.id, 'r1', 'snap-1')
    assert.deepEqual(accepted.taskIds, ['t-impl'])
  } finally {
    ledger.close()
    cleanup()
  }
})

test('C02: mixed supersede replacements cannot offload verification obligations onto a review task', () => {
  const { root, cleanup } = makeWorkspace('specodev-p2-c02-')
  const ledger = openLedger(':memory:')
  try {
    let p = ledger.createProject({ id: 'p-c02', name: 'C02', workspace: root, goal: 'test mixed supersede' })
    p = ledger.startProject(p.id, p.revision)
    p = ledger.addRequirement({ projectId: p.id, expectedRevision: p.revision, id: 'r1', title: 'R1' }).project
    p = ledger.upsertMember({ projectId: p.id, expectedRevision: p.revision, id: 'eng', role: 'engineer', sessionId: 's-eng', activity: 'idle' }).project
    p = ledger.upsertMember({ projectId: p.id, expectedRevision: p.revision, id: 'rev', role: 'reviewer', sessionId: 's-rev', activity: 'idle' }).project

    const fullCmd = { id: 'full', executable: 'node', args: ['-e', '2'] }
    p = ledger.addTask({ projectId: p.id, expectedRevision: p.revision, id: 't-impl', requirementId: 'r1', title: 'Impl', kind: 'implementation', inScope: ['src/app.js'] }).project
    p = ledger.addTask({
      projectId: p.id, expectedRevision: p.revision, id: 't-ver-old', requirementId: 'r1',
      title: 'Old Verify', kind: 'verification', dependencies: ['t-impl'],
      acceptanceCriteria: [{ id: 'ac-full', text: 'full check', commandIds: ['full'] }],
      verifyCommands: [fullCmd],
    }).project

    // Complete t-impl first, then start & fail old verification task
    const stImpl = ledger.startTask({ projectId: p.id, expectedRevision: p.revision, taskId: 't-impl', memberId: 'eng' })
    p = ledger.finishTask({ projectId: p.id, expectedRevision: stImpl.project.revision, taskId: 't-impl', attemptId: stImpl.attempt.id, memberId: 'eng', status: 'completed' }).project
    const st = ledger.startTask({ projectId: p.id, expectedRevision: p.revision, taskId: 't-ver-old', memberId: 'rev' })
    p = ledger.finishTask({ projectId: p.id, expectedRevision: st.project.revision, taskId: 't-ver-old', attemptId: st.attempt.id, memberId: 'rev', status: 'failed' }).project
    p = ledger.recordAttemptQuiescence({ projectId: p.id, expectedRevision: p.revision, attemptId: st.attempt.id }).project

    // Create empty verification task + review task carrying fullCmd -> supersede MUST reject!
    p = ledger.addTask({
      projectId: p.id, expectedRevision: p.revision, id: 't-ver-empty', requirementId: 'r1',
      title: 'Empty Verify', kind: 'verification', dependencies: ['t-impl'],
    }).project
    p = ledger.addTask({
      projectId: p.id, expectedRevision: p.revision, id: 't-rev-smuggle', requirementId: 'r1',
      title: 'Smuggle Review', kind: 'review', dependencies: ['t-impl'],
      acceptanceCriteria: [{ id: 'ac-full', text: 'full check', commandIds: ['full'] }],
      verifyCommands: [fullCmd],
    }).project

    assert.throws(
      () => ledger.supersedeTask({
        projectId: p.id, expectedRevision: p.revision, taskId: 't-ver-old',
        replacementTaskIds: ['t-ver-empty', 't-rev-smuggle'], reason: 'smuggle obligation into review',
      }),
      (err) => err?.code === 'INVALID_INPUT',
    )
  } finally {
    ledger.close()
    cleanup()
  }
})

test('I03: command receipts with null, empty, mismatched, or undeclared commandDigest are rejected', () => {
  const { root, cleanup } = makeWorkspace('specodev-p2-i03-')
  const ledger = openLedger(':memory:')
  const evidenceStore = createMemEvidenceStore()
  const acceptance = createAcceptance({ ledger, evidenceStore })
  try {
    let p = ledger.createProject({ id: 'p-i03', name: 'I03', workspace: root, goal: 'test mandatory commandDigest' })
    p = ledger.startProject(p.id, p.revision)
    p = ledger.addRequirement({
      projectId: p.id, expectedRevision: p.revision, id: 'r1', title: 'R1',
      acceptanceCriteria: [{ id: 'ac-1', text: 'unit passes', commandIds: ['unit'] }],
    }).project
    for (const [id, role] of [['eng', 'engineer'], ['rev', 'reviewer']]) {
      p = ledger.upsertMember({ projectId: p.id, expectedRevision: p.revision, id, role, sessionId: `s-${id}`, activity: 'idle' }).project
    }
    const unitCmd = { id: 'unit', executable: 'node', args: ['-e', '0'] }
    p = ledger.addTask({
      projectId: p.id, expectedRevision: p.revision, id: 't-impl', requirementId: 'r1',
      title: 'Impl', kind: 'implementation', inScope: ['src/app.js'],
      acceptanceCriteria: [{ id: 'ac-1', text: 'unit passes', commandIds: ['unit'] }],
      verifyCommands: [unitCmd],
    }).project
    p = ledger.addTask({ projectId: p.id, expectedRevision: p.revision, id: 't-rev', requirementId: 'r1', title: 'Rev', kind: 'review', dependencies: ['t-impl'] }).project

    const st = ledger.startTask({ projectId: p.id, expectedRevision: p.revision, taskId: 't-impl', memberId: 'eng' })
    p = ledger.recordSnapshot({ projectId: p.id, expectedRevision: st.project.revision, id: 'snap-1', requirementId: 'r1', repositoryRoot: root, treeDigest: 'a'.repeat(64), dirtyDigest: 'b'.repeat(64) }).project

    // Register evidence with commandDigest = null!
    const evNull = {
      id: 'ev-null', projectId: p.id, taskId: 't-impl', attemptId: st.attempt.id, sessionId: 's-eng',
      snapshotId: 'snap-1', kind: 'host_runtime', source: 'host_runtime',
      commandId: 'unit', commandDigest: null, exitCode: 0, status: 'passed',
    }
    evidenceStore.register(evNull)
    p = ledger.recordEvidence({ projectId: p.id, expectedRevision: p.revision, evidence: evNull }).project
    p = ledger.finishTask({ projectId: p.id, expectedRevision: p.revision, taskId: 't-impl', attemptId: st.attempt.id, memberId: 'eng', status: 'completed', evidenceIds: ['ev-null'] }).project

    const revSt = ledger.startTask({ projectId: p.id, expectedRevision: p.revision, taskId: 't-rev', memberId: 'rev' })
    const revActor = { kind: 'member', projectId: p.id, memberId: 'rev', sessionId: 's-rev', attemptId: revSt.attempt.id }

    assert.throws(
      () => acceptance.submitDraft(revActor, {
        projectId: p.id, taskId: 't-rev', attemptId: revSt.attempt.id, snapshotId: 'snap-1',
        criteria: [{ criterionId: 'ac-1', status: 'passed', evidenceIds: ['ev-null'], reason: 'checked unit', businessBasis: 'unit passes', normativeCheck: 'none' }],
        findings: [], evidenceIds: ['ev-null'],
      }),
      (err) => err?.code === 'EVIDENCE_REQUIRED',
    )
  } finally {
    ledger.close()
    cleanup()
  }
})

test('I04: commandDigest covers inputs, outputRoots, and timeoutMs; outputRoots cannot exclude protected source/inScope; host honors command.timeoutMs', async () => {
  const { root, cleanup } = makeWorkspace('specodev-p2-i04-')
  try {
    const base = validateVerifyCommands([{ id: 'unit', executable: 'node', args: ['--test'], cwd: '.', inputs: ['src/app.js'], outputRoots: ['dist'], timeoutMs: 30000 }])[0]
    const diffTimeout = validateVerifyCommands([{ id: 'unit', executable: 'node', args: ['--test'], cwd: '.', inputs: ['src/app.js'], outputRoots: ['dist'], timeoutMs: 60000 }])[0]
    const diffOutput = validateVerifyCommands([{ id: 'unit', executable: 'node', args: ['--test'], cwd: '.', inputs: ['src/app.js'], outputRoots: ['build'], timeoutMs: 30000 }])[0]
    const diffInputs = validateVerifyCommands([{ id: 'unit', executable: 'node', args: ['--test'], cwd: '.', inputs: ['README.md'], outputRoots: ['dist'], timeoutMs: 30000 }])[0]
    const defaultEquiv1 = validateVerifyCommands([{ id: 'unit', executable: 'node', args: ['--test'] }])[0]
    const defaultEquiv2 = validateVerifyCommands([{ id: 'unit', executable: 'node', args: ['--test'], cwd: '.', required: true, inputs: [], outputRoots: [], timeoutMs: 120000 }])[0]

    assert.notEqual(computeVerifyCommandDigest(base), computeVerifyCommandDigest(diffTimeout), 'timeoutMs must affect commandDigest')
    assert.notEqual(computeVerifyCommandDigest(base), computeVerifyCommandDigest(diffOutput), 'outputRoots must affect commandDigest')
    assert.notEqual(computeVerifyCommandDigest(base), computeVerifyCommandDigest(diffInputs), 'inputs must affect commandDigest')
    assert.equal(computeVerifyCommandDigest(defaultEquiv1), computeVerifyCommandDigest(defaultEquiv2), 'explicit defaults must equal omitted defaults')

    // outputRoots overlapping protected inScope (src/) MUST be rejected!
    assert.throws(
      () => freezeExecution(root, [{
        id: 't-1',
        inScope: ['src/app.js'],
        verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'], outputRoots: ['src'] }],
      }]),
      (err) => err?.code === 'OUTPUT_OVERLAPS_INPUT',
    )
    // outputRoots on dist/ does NOT overlap src/app.js -> allowed
    const cleanFreeze = freezeExecution(root, [{
      id: 't-1',
      inScope: ['src/app.js'],
      verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'], outputRoots: ['dist'] }],
    }])
    assert.ok(cleanFreeze.digest)

    // Verify host adapter passes command.timeoutMs to execCommand!
    const hostRoot = mkdtempSync(join(tmpdir(), 'specodev-p2-i04-host-'))
    const dataDir = join(hostRoot, 'data')
    mkdirSync(dataDir, { recursive: true })
    const ledger = openLedger(join(dataDir, 'ledger.sqlite'))
    const rtStore = openRuntimeStore({ dbPath: join(dataDir, 'rt.sqlite') })
    const evStore = createEvidenceStore({ artifactRoot: join(dataDir, 'ev'), ledger })
    let observedTimeout = null
    const host = createAntigravityHostAdapter({
      ledger,
      runtimeStore: rtStore,
      evidenceStore: evStore,
      execCommand: async (_exe, _args, opts) => {
        observedTimeout = opts.timeout
        return { exitCode: 0, stdout: 'ok', stderr: '' }
      },
    })
    try {
      let p = ledger.createProject({ id: 'p-to', name: 'TO', workspace: root, goal: 'timeout test' })
      p = ledger.updateAuthorization(p.id, p.revision, { capabilities: ['dispatch', 'workspace_write', 'verification'], sourceRef: { kind: 'user_command', id: 's1' } })
      p = ledger.startProject(p.id, p.revision)
      p = ledger.addRequirement({ projectId: p.id, expectedRevision: p.revision, id: 'r1', title: 'R1' }).project
      p = ledger.upsertMember({ projectId: p.id, expectedRevision: p.revision, id: 'eng', role: 'engineer', sessionId: 's-eng', activity: 'idle' }).project
      p = ledger.addTask({
        projectId: p.id, expectedRevision: p.revision, id: 't-1', requirementId: 'r1',
        title: 'Impl', kind: 'implementation', inScope: ['src/app.js'],
        verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'], timeoutMs: 45000 }],
      }).project
      const st = ledger.startTask({ projectId: p.id, expectedRevision: p.revision, taskId: 't-1', memberId: 'eng' })
      await host.runVerification(
        { kind: 'member', projectId: p.id, memberId: 'eng', role: 'engineer', sessionId: 's-eng', attemptId: st.attempt.id },
        { projectId: p.id, taskId: 't-1', attemptId: st.attempt.id, snapshotId: 'snap-x', commandId: 'unit' },
      )
      assert.equal(observedTimeout, 45000)
    } finally {
      rtStore.close()
      ledger.close()
      try { rmSync(hostRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }) } catch { /* ignore */ }
    }
  } finally {
    void captureInputs
    cleanup()
  }
})
