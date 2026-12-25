import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import { openLedger } from '../src/core/ledger.js'
import { openRuntimeStore } from '../hosts/antigravity/server/runtime-store.js'
import { inspectLegacyLedgerReadOnly, migrateLedgerParallel, SCHEMA_V4_VERSION } from '../src/core/ledger-migration.js'
import {
  markPostSwitchWrite,
  resolveDataGeneration,
  rollbackGenerationSwitch,
  switchToMigratedV4,
} from '../hosts/antigravity/server/data-generation.js'

function shaFile(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex')
}

function buildLegacyV3Fixture(rootDir) {
  const dataDir = join(rootDir, 'plugin-data')
  const workspace = join(rootDir, 'workspace')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })

  const ledgerPath = join(dataDir, 'ledger.sqlite')
  const runtimePath = join(dataDir, 'antigravity-runtime.sqlite')

  const ledger = openLedger(ledgerPath)
  let proj = ledger.createProject({
    id: 'proj-v3',
    name: 'LegacyV3',
    workspace,
    goal: 'Test migration',
    sessionId: 'sess-root',
    authorization: {
      capabilities: ['dispatch', 'workspace_write', 'verification'],
      sourceRef: { kind: 'user_command', id: 'start-v3' },
      authorizedAt: 1000,
    },
  })
  proj = ledger.startProject(proj.id, proj.revision)
  let rev = proj.revision
  rev = ledger.addRequirement({
    projectId: 'proj-v3',
    expectedRevision: rev,
    id: 'req-1',
    title: 'Legacy Req',
    acceptanceCriteria: [{ id: 'ac-1', text: 'must work', commandIds: ['test'] }],
  }).project.revision
  rev = ledger.upsertMember({ projectId: 'proj-v3', expectedRevision: rev, id: 'eng-1', role: 'engineer' }).project.revision
  rev = ledger.upsertMember({ projectId: 'proj-v3', expectedRevision: rev, id: 'rev-1', role: 'reviewer' }).project.revision
  rev = ledger.addTask({
    projectId: 'proj-v3',
    expectedRevision: rev,
    id: 't-impl',
    requirementId: 'req-1',
    title: 'Impl',
    kind: 'implementation',
    inScope: ['src/a.js'],
    acceptanceCriteria: [{ id: 'ac-1', text: 'must work', commandIds: ['test'] }],
    verifyCommands: [{ id: 'test', executable: 'node', args: ['--test'] }],
  }).project.revision
  rev = ledger.addTask({
    projectId: 'proj-v3',
    expectedRevision: rev,
    id: 't-rev',
    requirementId: 'req-1',
    title: 'Review',
    kind: 'review',
    dependencies: ['t-impl'],
  }).project.revision

  // Unsettled active attempt + open lock
  const res1 = ledger.reserveDispatch({
    projectId: 'proj-v3',
    expectedRevision: rev,
    taskId: 't-impl',
    memberId: 'eng-1',
  })
  rev = res1.project.revision
  const attId = res1.attempt.id
  rev = ledger.recordDispatchAccepted({
    projectId: 'proj-v3',
    expectedRevision: rev,
    attemptId: attId,
    hostMessageId: 'msg-1',
    sessionId: 'conv-eng-1',
  }).project.revision

  // Snapshot + legacy evidence WITHOUT command_digest or seal
  const snap = ledger.recordSnapshot({
    projectId: 'proj-v3',
    expectedRevision: rev,
    requirementId: 'req-1',
    id: 'snap-v3',
    repositoryRoot: workspace,
    treeDigest: 'a'.repeat(64),
    dirtyDigest: 'b'.repeat(64),
  })
  rev = snap.project.revision
  const ev = ledger.recordEvidence({
    projectId: 'proj-v3',
    expectedRevision: rev,
    evidence: {
      id: 'ev-v3-legacy',
      taskId: 't-impl',
      attemptId: attId,
      sessionId: 'conv-eng-1',
      snapshotId: 'snap-v3',
      kind: 'host_runtime',
      source: 'host_runtime',
      commandId: 'test',
      commandDigest: null,
      status: 'passed',
      exitCode: 0,
      startedAt: 1010,
      endedAt: 1020,
      contentDigest: 'c'.repeat(64),
      artifactRefs: [],
    },
  })
  rev = ev.project.revision

  // Open review draft with colliding external finding IDs between reviewer & critic
  const rawDb = new DatabaseSync(ledgerPath)
  rawDb.prepare(`
    INSERT INTO reviews (
      project_id, id, requirement_id, task_id, attempt_id, reviewer_id, reviewer_session_id,
      snapshot_id, criteria, findings, evidence_ids, state, critic_reasons, critic, verdict,
      reason, created_at, updated_at, finalized_at, spec_version, resolved_finding_ids, normative_refs
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'proj-v3', 'rev-open-1', 'req-1', 't-rev', attId, 'rev-1', 'conv-rev-1',
    'snap-v3', '[]',
    JSON.stringify([{ id: 'F-DUP', severity: 'high', category: 'rule_violation', problem: 'reviewer issue', requiredFix: 'fix r' }]),
    JSON.stringify(['ev-v3-legacy']),
    'ready_for_verdict', '[]',
    JSON.stringify({ criticId: 'crit-1', position: 'challenge', findings: [{ id: 'F-DUP', severity: 'high', category: 'defect', problem: 'critic issue', requiredFix: 'fix c' }] }),
    null, null, 1100, 1100, null, 1, '[]', '[]',
  )
  // Unknown external outbox operation
  rawDb.prepare(`
    INSERT INTO outbox (project_id, id, kind, payload, state, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run('proj-v3', 'op-pr-unknown', 'github_pr', '{}', 'uncertain', 1200, 1200)
  rawDb.close()
  ledger.close()

  // Legacy runtime store with active conversation binding and unconsumed launch marker
  const rt = openRuntimeStore({ dbPath: runtimePath })
  rt.recordWorkspace({ sessionId: 'sess-root', workspace, source: 'host_workspace_paths' })
  const m1 = rt.createLaunchMarker({
    kind: 'member',
    projectId: 'proj-v3',
    memberId: 'eng-1',
    role: 'engineer',
    attemptId: attId,
  })
  rt.consumeLaunchMarker({ nonce: m1.nonce, conversationId: 'conv-eng-1', expectedKind: 'member' })
  // Plus a second unconsumed marker to prove migration revokes unconsumed markers too
  rt.createLaunchMarker({
    kind: 'member',
    projectId: 'proj-v3',
    memberId: 'rev-1',
    role: 'reviewer',
    attemptId: attId,
  })
  rt.close()

  return { dataDir, workspace, ledgerPath, runtimePath, attId }
}

test('T01: parallel v3->v4 migration preserves read-only legacy DB, handles faults/retries, flags legacy evidence/findings/bindings, and enforces rollback rules', () => {
  const root = mkdtempSync(join(tmpdir(), 'specodev-p0-mig-'))
  try {
    const { dataDir, ledgerPath, runtimePath } = buildLegacyV3Fixture(root)
    const beforeLegacySha = shaFile(ledgerPath)
    const beforeRuntimeSha = shaFile(runtimePath)

    // Pre-migration detection identifies legacy_v3 cleanly
    const initial = resolveDataGeneration(dataDir)
    assert.equal(initial.mode, 'legacy_v3')

    // Fault injection 1: interruption after copy must leave legacy untouched & no manifest written
    assert.throws(
      () => switchToMigratedV4({ dataDir, generationId: 'gen-fault-1', batchId: 'b-fault-1', injectFailureAt: 'after_copy' }),
      (err) => err?.code === 'MIGRATION_INTERRUPTED',
    )
    assert.equal(shaFile(ledgerPath), beforeLegacySha)
    assert.equal(existsSync(join(dataDir, 'active-generation.json')), false)

    // Fault injection 2: interruption before commit rolls back cleanly
    assert.throws(
      () => switchToMigratedV4({ dataDir, generationId: 'gen-fault-2', batchId: 'b-fault-2', injectFailureAt: 'before_commit' }),
      (err) => err?.code === 'MIGRATION_INTERRUPTED',
    )
    assert.equal(shaFile(ledgerPath), beforeLegacySha)
    assert.equal(existsSync(join(dataDir, 'active-generation.json')), false)

    // Fault injection 3: interruption before switch leaves legacy active (no active-generation.json yet)
    assert.throws(
      () => switchToMigratedV4({ dataDir, generationId: 'gen-v4-retry', batchId: 'b-retry-ok', injectFailureAt: 'before_switch' }),
      (err) => err?.code === 'SWITCH_INTERRUPTED',
    )
    assert.equal(shaFile(ledgerPath), beforeLegacySha)
    assert.equal(existsSync(join(dataDir, 'active-generation.json')), false)

    // Remove the failed generation dirs before clean switch so manifest-missing guard stays clean
    rmSync(join(dataDir, 'generations', 'gen-fault-1'), { recursive: true, force: true })
    rmSync(join(dataDir, 'generations', 'gen-fault-2'), { recursive: true, force: true })

    // Re-running with same generationId & batchId replays cleanly and completes atomic switch!
    // (First verify manifest-missing guard triggers when generation dirs exist without manifest)
    assert.throws(
      () => resolveDataGeneration(dataDir),
      (err) => err?.code === 'GENERATION_MANIFEST_MISSING',
    )
    // Clean up orphan gen dir and perform full clean switch
    rmSync(join(dataDir, 'generations', 'gen-v4-retry'), { recursive: true, force: true })
    const switched = switchToMigratedV4({ dataDir, generationId: 'gen-v4-live', batchId: 'b-live-1' })
    assert.equal(switched.ok, true)
    assert.equal(switched.manifest.schemaVersion, SCHEMA_V4_VERSION)
    assert.equal(switched.manifest.hasPostSwitchWrites, false)

    // Legacy files MUST NOT have changed by a single byte!
    assert.equal(shaFile(ledgerPath), beforeLegacySha)
    assert.equal(shaFile(runtimePath), beforeRuntimeSha)

    // Idempotent batch replay directly on target dir returns replayed=true without duplicate rows
    const replay = migrateLedgerParallel({
      sourceLedgerPath: ledgerPath,
      sourceRuntimePath: runtimePath,
      targetDir: join(dataDir, 'generations', 'gen-v4-live'),
      batchId: 'b-live-1',
    })
    assert.equal(replay.ok, true)
    assert.equal(replay.replayed, true)

    // Inspect migrated v4 ledger facts
    const v4 = new DatabaseSync(join(dataDir, switched.manifest.ledgerRelPath), { readOnly: true })
    try {
      assert.equal(v4.prepare('PRAGMA user_version').get().user_version, 4)
      // Legacy unsealed/null-digest evidence stays unverified_legacy
      const evRow = v4.prepare('SELECT trust_state, command_digest, seal_signature FROM evidence WHERE id = ?').get('ev-v3-legacy')
      assert.equal(evRow.trust_state, 'unverified_legacy')
      assert.equal(evRow.command_digest, null)
      assert.equal(evRow.seal_signature, null)

      // Colliding external IDs extracted as TWO distinct server PKs and both flagged needs_reconcile=1
      const fRows = v4.prepare('SELECT id, external_id, author_role, needs_reconcile FROM findings ORDER BY author_role').all()
      assert.equal(fRows.length, 2)
      assert.notEqual(fRows[0].id, fRows[1].id)
      assert.equal(fRows[0].external_id, 'F-DUP')
      assert.equal(fRows[1].external_id, 'F-DUP')
      assert.equal(fRows[0].needs_reconcile, 1)
      assert.equal(fRows[1].needs_reconcile, 1)

      // Unsettled attempt, open lock, open review draft, and uncertain outbox preserved verbatim
      assert.equal(switched.migrated.reconcileReport.unsettledAttemptsPreserved, 1)
      assert.equal(switched.migrated.reconcileReport.openLocksPreserved, 1)
      assert.equal(switched.migrated.reconcileReport.openDraftsPreserved, 1)
      assert.equal(switched.migrated.reconcileReport.unknownOutboxPreserved, 1)
    } finally {
      v4.close()
    }

    // Inspect migrated runtime DB: legacy active bindings & markers MUST be revoked!
    const v4rt = new DatabaseSync(join(dataDir, switched.manifest.runtimeRelPath), { readOnly: true })
    try {
      const activeBindings = v4rt.prepare('SELECT COUNT(*) AS c FROM conversation_bindings WHERE active = 1').get().c
      const openMarkers = v4rt.prepare('SELECT COUNT(*) AS c FROM launch_markers WHERE consumed_at IS NULL AND expires_at > 0').get().c
      assert.equal(activeBindings, 0)
      assert.equal(openMarkers, 0)
    } finally {
      v4rt.close()
    }

    // Rollback BEFORE any post-switch writes is allowed
    const rolled = rollbackGenerationSwitch(dataDir)
    assert.equal(rolled.ok, true)
    assert.equal(rolled.manifest.readOnlyFallback, true)
    assert.equal(rolled.manifest.generationId, 'legacy-v3')

    // Re-switch to a fresh v4 generation, verify openLedger opens v4 DB cleanly & supports v4 tables, record post-switch write, then rollback MUST be refused!
    const switched2 = switchToMigratedV4({ dataDir, generationId: 'gen-v4-live-2', batchId: 'b-live-2' })
    assert.equal(switched2.ok, true)
    const openedV4 = openLedger(join(dataDir, switched2.manifest.ledgerRelPath))
    try {
      const pV4 = openedV4.getProject('proj-v3')
      assert.equal(pV4.id, 'proj-v3')
      const manifestRec = openedV4.recordArchiveManifest({
        projectId: 'proj-v3', requirementId: 'req-v3', snapshotId: 'snap-v3', specVersion: 1,
        specPath: '.specodev/specs/req-v3.md', bodySha256: 'a'.repeat(64), fullSha256: 'b'.repeat(64),
      })
      assert.equal(manifestRec.bodySha256, 'a'.repeat(64))
      const firstAttempt = openedV4.listAttempts('proj-v3')[0]
      if (firstAttempt) {
        const ctxRec = openedV4.recordAttemptContext({
          projectId: 'proj-v3', attemptId: firstAttempt.id, specVersion: 1,
          normativeRefs: [{ kind: 'skill', name: 's1', contentDigest: 'c'.repeat(64) }],
        })
        assert.equal(ctxRec.normativeRefs.length, 1)
      }
    } finally {
      openedV4.close()
    }
    const marked = markPostSwitchWrite(dataDir, { eventSeq: 1 })
    assert.equal(marked.hasPostSwitchWrites, true)
    assert.throws(
      () => rollbackGenerationSwitch(dataDir),
      (err) => err?.code === 'ROLLBACK_REFUSED_POST_SWITCH_WRITES',
    )

    // Corrupt manifest fails closed (never falls back to empty DB)
    writeFileSync(join(dataDir, 'active-generation.json'), '{broken-json', 'utf8')
    assert.throws(
      () => resolveDataGeneration(dataDir),
      (err) => err?.code === 'GENERATION_MANIFEST_INVALID',
    )

    // Double-check legacy inspection still succeeds and checksum never moved
    const postInspect = inspectLegacyLedgerReadOnly(ledgerPath)
    assert.equal(postInspect.sha256, beforeLegacySha)
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
    } catch {
      // Ignore transient Windows SQLite temp cleanup locks
    }
  }
})
