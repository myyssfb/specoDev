import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createAcceptance } from '../src/core/acceptance.js'
import { computeVerifyCommandDigest, sha256 } from '../src/core/contracts.js'
import { openLedger } from '../src/core/ledger.js'
import { createEvidenceStore } from '../src/host/evidence.js'
import { createAntigravityRuntime } from '../hosts/antigravity/server/mcp-server.js'
import { evaluatePreToolUse } from '../hosts/antigravity/server/policy.js'
import { createReceiptProtector } from '../hosts/antigravity/server/receipt-protector.js'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const agyRoot = join(repoRoot, 'hosts', 'antigravity')

function makeTempEnv(prefix = 'specodev-p4-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const artifactRoot = join(dataDir, 'artifacts')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  mkdirSync(artifactRoot, { recursive: true })
  writeFileSync(join(workspace, 'src', 'app.js'), 'export const v = 1\n', 'utf8')
  return {
    root,
    workspace,
    dataDir,
    artifactRoot,
    cleanup() {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }) } catch { /* ignore */ }
    },
  }
}

test('I01: cold restart & quiescence settlement during draft / critic_pending / ready_for_verdict invalidates orphan drafts & cancels critic tasks without erasing findings', () => {
  for (const interruptStage of ['draft', 'critic_pending', 'ready_for_verdict']) {
    const env = makeTempEnv(`specodev-p4-i01-${interruptStage}-`)
    const dbPath = join(env.dataDir, 'ledger.sqlite')
    const unitCmd = { id: 'unit', executable: 'node', args: ['-e', '0'] }
    const unitDigest = computeVerifyCommandDigest(unitCmd)
    let ledger = openLedger(dbPath)
    let protector = createReceiptProtector({ dataDir: env.dataDir })
    let evidenceStore = createEvidenceStore({ ledger, artifactRoot: env.artifactRoot, protector })
    let acceptance = createAcceptance({ ledger, evidenceStore })

    try {
      let p = ledger.createProject({ id: 'p-i01', name: 'I01', workspace: env.workspace, goal: 'test i01' })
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
        title: 'Impl', kind: 'implementation', inScope: ['src/app.js'],
        acceptanceCriteria: [{ id: 'ac-1', text: 'works', commandIds: ['unit'] }],
        verifyCommands: [unitCmd],
      }).project
      p = ledger.addTask({
        projectId: p.id, expectedRevision: p.revision, id: 't-rev-1', requirementId: 'r1',
        title: 'Rev1', kind: 'review', dependencies: ['t-impl'],
      }).project

      const stImpl = ledger.startTask({ projectId: p.id, expectedRevision: p.revision, taskId: 't-impl', memberId: 'eng' })
      p = ledger.recordSnapshot({ projectId: p.id, expectedRevision: stImpl.project.revision, id: 'snap-1', requirementId: 'r1', repositoryRoot: env.workspace, treeDigest: 'a'.repeat(64), dirtyDigest: 'b'.repeat(64) }).project
      const evId = evidenceStore.captureRuntimeReceipt({
        projectId: p.id, taskId: 't-impl', attemptId: stImpl.attempt.id, sessionId: 's-eng',
        snapshotId: 'snap-1', commandId: 'unit', commandDigest: unitDigest,
        outcome: 'exited', exitCode: 0, startedAt: 100, endedAt: 110,
      })
      p = ledger.getProject(p.id)
      p = ledger.finishTask({ projectId: p.id, expectedRevision: p.revision, taskId: 't-impl', attemptId: stImpl.attempt.id, memberId: 'eng', status: 'completed', evidenceIds: [evId] }).project
      p = ledger.recordAttemptQuiescence({ projectId: p.id, expectedRevision: p.revision, attemptId: stImpl.attempt.id }).project

      const stRev = ledger.startTask({ projectId: p.id, expectedRevision: p.revision, taskId: 't-rev-1', memberId: 'rev' })
      const revActor = { kind: 'member', projectId: p.id, memberId: 'rev', sessionId: 's-rev', attemptId: stRev.attempt.id }
      p = stRev.project

      let draftId
      let criticAttemptId = null
      if (interruptStage === 'draft') {
        // Direct ledger draft (unclassified 'draft' state)
        const rec = ledger.recordReviewDraft({
          projectId: p.id, expectedRevision: p.revision, taskId: 't-rev-1', attemptId: stRev.attempt.id,
          snapshotId: 'snap-1', criteria: [{ criterionId: 'ac-1', status: 'passed', evidenceIds: [evId] }],
          findings: [{ severity: 'low', category: 'suggestion', problem: 'minor note', requiredFix: 'optional' }],
          evidenceIds: [evId],
        })
        draftId = rec.review.id
        assert.equal(rec.review.state, 'draft')
      } else if (interruptStage === 'critic_pending') {
        const sub = acceptance.submitDraft(revActor, {
          projectId: p.id, taskId: 't-rev-1', attemptId: stRev.attempt.id, snapshotId: 'snap-1',
          criteria: [{ criterionId: 'ac-1', status: 'passed', evidenceIds: [evId], reason: 'verified unit', businessBasis: 'matches ac-1', normativeCheck: 'none' }],
          findings: [{ severity: 'high', category: 'defect', problem: 'needs critic', requiredFix: 'fix it' }],
          evidenceIds: [evId],
        })
        draftId = sub.review.id
        assert.equal(sub.review.state, 'critic_pending')
        const stCrit = ledger.startTask({ projectId: p.id, expectedRevision: ledger.getProject(p.id).revision, taskId: sub.critic.criticTaskId, memberId: 'crit' })
        criticAttemptId = stCrit.attempt.id
      } else {
        const sub = acceptance.submitDraft(revActor, {
          projectId: p.id, taskId: 't-rev-1', attemptId: stRev.attempt.id, snapshotId: 'snap-1',
          criteria: [{ criterionId: 'ac-1', status: 'passed', evidenceIds: [evId], reason: 'verified unit', businessBasis: 'matches ac-1', normativeCheck: 'none' }],
          findings: [{ severity: 'low', category: 'suggestion', problem: 'style note', requiredFix: 'none' }],
          evidenceIds: [evId],
        })
        draftId = sub.review.id
        assert.equal(sub.review.state, 'ready_for_verdict')
      }

      // Simulate cold crash & restart!
      ledger.close()
      ledger = openLedger(dbPath)
      protector = createReceiptProtector({ dataDir: env.dataDir })
      evidenceStore = createEvidenceStore({ ledger, artifactRoot: env.artifactRoot, protector })
      acceptance = createAcceptance({ ledger, evidenceStore })

      // Confirm quiescence of fenced attempts (reviewer + critic if present)
      for (const att of ledger.listAttempts(p.id).filter((a) => a.state === 'recovery_pending')) {
        ledger.recordAttemptQuiescence({ projectId: p.id, expectedRevision: ledger.getProject(p.id).revision, attemptId: att.id })
      }
      // Resume project
      ledger.resumeProject(p.id, ledger.getProject(p.id).revision)

      // I01: Orphan non-final draft MUST now be finalized as 'blocked', preserving its findings, and any critic task cancelled!
      const invalidated = ledger.getReview(p.id, draftId)
      assert.equal(invalidated.state, 'final', `${interruptStage}: draft must be finalized on recovery settlement`)
      assert.equal(invalidated.verdict, 'blocked', `${interruptStage}: invalidated draft must have verdict=blocked`)
      assert.equal(invalidated.findings.length, 1, `${interruptStage}: recorded findings must NOT be erased`)
      if (criticAttemptId) {
        const cTask = ledger.getTask(p.id, `critic-${draftId}`)
        assert.equal(cTask.state, 'cancelled', 'linked critic task must be cancelled after parent draft invalidation')
      }

      if (interruptStage === 'critic_pending') {
        // Blocking defect recorded in critic_pending MUST NOT silently vanish on same-snapshot re-review!
        const stRev2 = ledger.startTask({ projectId: p.id, expectedRevision: ledger.getProject(p.id).revision, taskId: 't-rev-1', memberId: 'rev' })
        const revActor2 = { kind: 'member', projectId: p.id, memberId: 'rev', sessionId: 's-rev', attemptId: stRev2.attempt.id }
        const d2 = acceptance.submitDraft(revActor2, {
          projectId: p.id, taskId: 't-rev-1', attemptId: stRev2.attempt.id, snapshotId: 'snap-1',
          criteria: [{ criterionId: 'ac-1', status: 'passed', evidenceIds: [evId], reason: 'trying bypass', businessBasis: 'matches ac-1', normativeCheck: 'none' }],
          findings: [], evidenceIds: [evId],
        })
        assert.throws(
          () => acceptance.finalize(revActor2, { projectId: p.id, draftId: d2.review.id, verdict: 'pass', reason: 'trying to bypass interrupted blocking finding', evidenceIds: [evId] }),
          (err) => err?.code === 'FINDING_UNRESOLVED',
        )
      } else {
        // Non-blocking suggestion on invalidated draft: re-dispatching the review task & passing succeeds cleanly!
        const stRev2 = ledger.startTask({ projectId: p.id, expectedRevision: ledger.getProject(p.id).revision, taskId: 't-rev-1', memberId: 'rev' })
        const revActor2 = { kind: 'member', projectId: p.id, memberId: 'rev', sessionId: 's-rev', attemptId: stRev2.attempt.id }
        const d2 = acceptance.submitDraft(revActor2, {
          projectId: p.id, taskId: 't-rev-1', attemptId: stRev2.attempt.id, snapshotId: 'snap-1',
          criteria: [{ criterionId: 'ac-1', status: 'passed', evidenceIds: [evId], reason: 'verified unit after recovery', businessBasis: 'matches ac-1', normativeCheck: 'none' }],
          findings: [], evidenceIds: [evId],
        })
        const fin2 = acceptance.finalize(revActor2, { projectId: p.id, draftId: d2.review.id, verdict: 'pass', reason: 'clean post-recovery review', evidenceIds: [evId] })
        assert.equal(fin2.review.verdict, 'pass')
        ledger.recordAttemptQuiescence({ projectId: p.id, expectedRevision: ledger.getProject(p.id).revision, attemptId: stRev2.attempt.id })
        const accepted = acceptance.assertRequirementAccepted(p.id, 'r1', 'snap-1')
        assert.equal(accepted.snapshotId, 'snap-1')
      }
    } finally {
      try { ledger.close() } catch { /* ignore */ }
      env.cleanup()
    }
  }
})

test('I02: sealed host receipts survive process restart & LRU cache eviction via DPAPI+Ed25519 verification, while rejecting forged/tampered/missing-key receipts', () => {
  const env = makeTempEnv('specodev-p4-i02-')
  const dbPath = join(env.dataDir, 'ledger.sqlite')
  const unitCmd = { id: 'unit', executable: 'node', args: ['-e', '0'] }
  const unitDigest = computeVerifyCommandDigest(unitCmd)

  let ledger = openLedger(dbPath)
  let protector = createReceiptProtector({ dataDir: env.dataDir })
  // Tiny maxRecords = 2 to prove LRU cache eviction re-verifies persisted seal cleanly!
  let evidenceStore = createEvidenceStore({ ledger, artifactRoot: env.artifactRoot, protector, maxRecords: 2 })

  try {
    let p = ledger.createProject({ id: 'p-i02', name: 'I02', workspace: env.workspace, goal: 'test i02' })
    p = ledger.startProject(p.id, p.revision)
    p = ledger.addRequirement({ projectId: p.id, expectedRevision: p.revision, id: 'r1', title: 'R1', acceptanceCriteria: [{ id: 'ac-1', text: 'ok', commandIds: ['unit'] }] }).project
    p = ledger.upsertMember({ projectId: p.id, expectedRevision: p.revision, id: 'eng', role: 'engineer', sessionId: 's-eng', activity: 'idle' }).project
    p = ledger.addTask({ projectId: p.id, expectedRevision: p.revision, id: 't-impl', requirementId: 'r1', title: 'Impl', kind: 'implementation', inScope: ['src/app.js'], acceptanceCriteria: [{ id: 'ac-1', text: 'ok', commandIds: ['unit'] }], verifyCommands: [unitCmd] }).project
    const st = ledger.startTask({ projectId: p.id, expectedRevision: p.revision, taskId: 't-impl', memberId: 'eng' })
    p = ledger.recordSnapshot({ projectId: p.id, expectedRevision: st.project.revision, id: 'snap-1', requirementId: 'r1', repositoryRoot: env.workspace, treeDigest: 'a'.repeat(64), dirtyDigest: 'b'.repeat(64) }).project

    const artifactRel = 'run-1.log'
    const artifactAbs = join(env.artifactRoot, artifactRel)
    const artifactContent = 'PASS 10/10\n'
    writeFileSync(artifactAbs, artifactContent, 'utf8')
    const artifactHash = sha256(artifactContent)

    const ev1 = evidenceStore.captureRuntimeReceipt({
      projectId: p.id, taskId: 't-impl', attemptId: st.attempt.id, sessionId: 's-eng',
      snapshotId: 'snap-1', commandId: 'unit', commandDigest: unitDigest,
      outcome: 'exited', exitCode: 0, startedAt: 100, endedAt: 110,
      artifactRefs: [{ relativePath: artifactRel, sha256: artifactHash, sizeBytes: Buffer.byteLength(artifactContent), mediaType: 'text/plain' }],
      contentDigest: artifactHash,
    })
    // Push 2 more receipts so ev1 is evicted from the 2-entry memory cache
    evidenceStore.captureRuntimeReceipt({
      projectId: p.id, taskId: 't-impl', attemptId: st.attempt.id, sessionId: 's-eng',
      snapshotId: 'snap-1', commandId: 'unit', commandDigest: unitDigest,
      outcome: 'exited', exitCode: 0, startedAt: 120, endedAt: 130,
    })
    evidenceStore.captureRuntimeReceipt({
      projectId: p.id, taskId: 't-impl', attemptId: st.attempt.id, sessionId: 's-eng',
      snapshotId: 'snap-1', commandId: 'unit', commandDigest: unitDigest,
      outcome: 'exited', exitCode: 0, startedAt: 140, endedAt: 150,
    })

    // 1. Evicted ev1 MUST still be trusted via persisted cryptographic seal + artifact SHA-256!
    assert.equal(evidenceStore.isTrusted(ev1), true, 'evicted sealed receipt must re-verify from persisted seal')
    assert.equal(evidenceStore.get(ev1)?.id, ev1)

    // 2. Restart entire ledger + fresh evidenceStore + fresh protector (simulating cold process restart!)
    ledger.close()
    ledger = openLedger(dbPath)
    protector = createReceiptProtector({ dataDir: env.dataDir })
    evidenceStore = createEvidenceStore({ ledger, artifactRoot: env.artifactRoot, protector })
    assert.equal(evidenceStore.isTrusted(ev1), true, 'sealed receipt must survive cold restart')

    // 3. Direct forged row inserted into SQLite without a valid DPAPI+Ed25519 seal MUST be rejected!
    const rawDb = new DatabaseSync(dbPath)
    rawDb.prepare(`
      INSERT INTO evidence (
        project_id, id, task_id, attempt_id, session_id, snapshot_id, kind, source, command_id, command_digest,
        started_at, ended_at, exit_code, artifact_refs, content_digest, status, created_at,
        seal_version, seal_key_id, seal_payload_digest, seal_signature, trust_state
      ) VALUES (?, 'ev-forged', 't-impl', ?, 's-eng', 'snap-1', 'host_runtime', 'host_runtime', 'unit', ?,
        100, 110, 0, '[]', NULL, 'passed', 200, 1, 'rk-fake', '0000', 'ZmFrZQ==', 'sealed_verified')
    `).run(p.id, st.attempt.id, unitDigest)
    assert.equal(evidenceStore.isTrusted('ev-forged'), false, 'forged SQLite row must never be trusted')
    assert.equal(evidenceStore.get('ev-forged'), null)

    // 4. Tampering artifact bytes on disk invalidates ev1 on fresh verification!
    writeFileSync(artifactAbs, 'TAMPERED LOG\n', 'utf8')
    const freshStoreAfterArtifactTamper = createEvidenceStore({ ledger, artifactRoot: env.artifactRoot, protector })
    assert.equal(freshStoreAfterArtifactTamper.isTrusted(ev1), false, 'tampered artifact file must invalidate receipt trust')

    // Restore artifact, then tamper status in SQLite -> MUST fail seal verification!
    writeFileSync(artifactAbs, artifactContent, 'utf8')
    assert.equal(createEvidenceStore({ ledger, artifactRoot: env.artifactRoot, protector }).isTrusted(ev1), true)
    rawDb.prepare("UPDATE evidence SET exit_code = 1 WHERE id = ?").run(ev1)
    assert.equal(createEvidenceStore({ ledger, artifactRoot: env.artifactRoot, protector }).isTrusted(ev1), false, 'tampered SQLite metadata must fail seal verification')
    rawDb.prepare("UPDATE evidence SET exit_code = 0 WHERE id = ?").run(ev1)
    rawDb.close()

    // 5. Missing/unreadable DPAPI key fails closed!
    const brokenProtector = createReceiptProtector({
      dataDir: env.dataDir,
      autoCreate: false,
      backend: {
        kind: 'broken-dpapi',
        protect() { throw new Error('denied') },
        unprotect() { throw new Error('wrong user DPAPI denied') },
      },
    })
    const brokenStore = createEvidenceStore({ ledger, artifactRoot: env.artifactRoot, protector: brokenProtector })
    assert.equal(brokenStore.isTrusted(ev1), false, 'unavailable DPAPI key must fail closed')
  } finally {
    try { ledger.close() } catch { /* ignore */ }
    env.cleanup()
  }
})
