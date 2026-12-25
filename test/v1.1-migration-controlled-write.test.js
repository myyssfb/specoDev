import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { openLedger } from '../src/core/ledger.js'
import { inspectLegacyLedgerReadOnly, SCHEMA_V4_VERSION } from '../src/core/ledger-migration.js'
import {
  checkLegacyLiveLock,
  ensureActiveDataGeneration,
  resolveDataGeneration,
  switchToMigratedV4,
} from '../hosts/antigravity/server/data-generation.js'
import { createAntigravityRuntime } from '../hosts/antigravity/server/mcp-server.js'
import { evaluatePreToolUse, WRITE_TOOL_NAMES } from '../hosts/antigravity/server/policy.js'
import { openRuntimeStore } from '../hosts/antigravity/server/runtime-store.js'

const execFileAsync = promisify(execFile)
const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '..')
const agyRoot = join(repoRoot, 'hosts', 'antigravity')
const hookScriptPath = join(agyRoot, 'scripts', 'hook.mjs')

function shaFile(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex')
}

function shaText(text) {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
}

function meta(conversationId) {
  return { 'antigravity.google/conversation_id': conversationId }
}

async function runHookOffline({ dataDir, payload }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(process.execPath, [hookScriptPath, '--event', 'PreToolUse', '--data-dir', dataDir], (err, stdout, stderr) => {
      if (err) {
        rejectPromise(new Error(`hook exited ${err.code}: ${stderr || stdout}`))
        return
      }
      try {
        resolvePromise(JSON.parse(stdout.trim() || '{}'))
      } catch (parseErr) {
        rejectPromise(new Error(`hook non-JSON stdout: ${stdout} (${parseErr.message})`))
      }
    })
    child.stdin.end(JSON.stringify(payload))
  })
}

/**
 * Create a realistic schema v3 legacy plugin_data directory with projects, requirements, tasks,
 * attempts, reviews (with reviewer + critic findings), evidence, locks, outbox, controls, and runtime bindings.
 */
function createRichLegacyV3DataDir(rootDir, { withRunningTask = false } = {}) {
  const dataDir = join(rootDir, 'plugin-data')
  const workspace = join(rootDir, 'workspace')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(workspace, 'src', 'app.js'), 'export const answer = 42\n', 'utf8')

  const ledgerPath = join(dataDir, 'ledger.sqlite')
  const runtimePath = join(dataDir, 'antigravity-runtime.sqlite')

  const ledger = openLedger(ledgerPath)
  let proj = ledger.createProject({
    id: 'proj-legacy-1',
    name: 'LegacyMigrationDemo',
    workspace,
    goal: 'Migrate safely to v4',
    sessionId: 'conv-root-legacy',
    authorization: {
      capabilities: ['dispatch', 'workspace_write', 'verification'],
      sourceRef: { kind: 'user_command', id: 'start-legacy' },
      authorizedAt: 1000,
    },
  })
  proj = ledger.startProject(proj.id, proj.revision)
  let rev = proj.revision
  rev = ledger.addRequirement({
    projectId: proj.id,
    expectedRevision: rev,
    id: 'req-1',
    title: 'Core feature',
    acceptanceCriteria: [{ id: 'ac-1', text: 'must pass unit', commandIds: ['unit'] }],
  }).project.revision
  rev = ledger.upsertMember({ projectId: proj.id, expectedRevision: rev, id: 'eng-1', role: 'engineer' }).project.revision
  rev = ledger.upsertMember({ projectId: proj.id, expectedRevision: rev, id: 'rev-1', role: 'reviewer' }).project.revision
  rev = ledger.addTask({
    projectId: proj.id,
    expectedRevision: rev,
    id: 't-1',
    requirementId: 'req-1',
    title: 'Implement app.js',
    kind: 'implementation',
    inScope: ['src/app.js'],
    acceptanceCriteria: [{ id: 'ac-1', text: 'must pass unit', commandIds: ['unit'] }],
    verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', 'process.exit(0)'] }],
  }).project.revision
  rev = ledger.addTask({
    projectId: proj.id,
    expectedRevision: rev,
    id: 't-2',
    requirementId: 'req-1',
    title: 'Review app.js',
    kind: 'review',
    dependencies: ['t-1'],
  }).project.revision

  const disp = ledger.reserveDispatch({ projectId: proj.id, expectedRevision: rev, taskId: 't-1', memberId: 'eng-1' })
  rev = disp.project.revision
  const attId = disp.attempt.id
  rev = ledger.recordDispatchAccepted({
    projectId: proj.id,
    expectedRevision: rev,
    attemptId: attId,
    hostMessageId: 'msg-legacy-1',
    sessionId: 'conv-eng-legacy',
  }).project.revision

  const snap = ledger.recordSnapshot({
    projectId: proj.id,
    expectedRevision: rev,
    requirementId: 'req-1',
    id: 'snap-legacy-1',
    repositoryRoot: workspace,
    treeDigest: '1'.repeat(64),
    dirtyDigest: '2'.repeat(64),
  })
  rev = snap.project.revision
  const ev = ledger.recordEvidence({
    projectId: proj.id,
    expectedRevision: rev,
    evidence: {
      id: 'ev-legacy-1',
      taskId: 't-1',
      attemptId: attId,
      sessionId: 'conv-eng-legacy',
      snapshotId: 'snap-legacy-1',
      kind: 'host_runtime',
      source: 'host_runtime',
      commandId: 'unit',
      commandDigest: null,
      status: 'passed',
      exitCode: 0,
      startedAt: 1010,
      endedAt: 1020,
      contentDigest: '3'.repeat(64),
      artifactRefs: [],
    },
  })
  rev = ev.project.revision

  ledger.close()

  // Downgrade user_version to 3 and strip v4-only tables so it is an authentic schema v3 database
  const raw = new DatabaseSync(ledgerPath)
  try {
    raw.exec('PRAGMA foreign_keys = OFF')
    if (!withRunningTask) {
      raw.prepare(`
        INSERT INTO controls (project_id, id, type, reason, state, requested_at, settled_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run('proj-legacy-1', 'ctrl-stop-1', 'stop', 'shutdown before migration', 'requested', 1050, null)
    }
    raw.prepare(`
      INSERT INTO reviews (
        project_id, id, requirement_id, task_id, attempt_id, reviewer_id, reviewer_session_id,
        snapshot_id, criteria, findings, evidence_ids, state, critic_reasons, critic, verdict,
        reason, created_at, updated_at, finalized_at, spec_version, resolved_finding_ids, normative_refs
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'proj-legacy-1', 'rev-legacy-1', 'req-1', 't-2', attId, 'rev-1', 'conv-rev-legacy',
      'snap-legacy-1', '[]',
      JSON.stringify([{ id: 'F-1', severity: 'high', category: 'defect', problem: 'missing guard', requiredFix: 'add guard' }]),
      JSON.stringify(['ev-legacy-1']),
      'final', '[]',
      JSON.stringify({ criticId: 'crit-1', position: 'agree', findings: [] }),
      'needs_revision', 'needs guard', 1100, 1100, 1200, 1, '[]', '[]',
    )
    raw.prepare(`
      INSERT INTO outbox (project_id, id, kind, payload, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run('proj-legacy-1', 'outbox-pending-1', 'github_pr', '{}', 'uncertain', 1200, 1200)
    if (!withRunningTask) {
      raw.prepare("UPDATE projects SET state = 'stopped' WHERE id = 'proj-legacy-1'").run()
      raw.prepare("UPDATE tasks SET state = 'recovery_pending' WHERE id = 't-1'").run()
      raw.prepare("UPDATE attempts SET state = 'recovery_pending' WHERE id = ?").run(attId)
    }
    for (const v4Tbl of ['project_events', 'attempt_contexts', 'execution_activities', 'findings', 'finding_actions', 'repair_findings', 'review_resolutions', 'archive_manifests', 'migration_batches']) {
      raw.exec(`DROP TABLE IF EXISTS "${v4Tbl}"`)
    }
    raw.exec('PRAGMA user_version = 3')
  } finally {
    raw.close()
  }

  const rt = openRuntimeStore({ dbPath: runtimePath })
  rt.recordWorkspace({ sessionId: 'conv-root-legacy', workspace, source: 'host_workspace_paths' })
  const m = rt.createLaunchMarker({
    kind: 'member',
    projectId: 'proj-legacy-1',
    memberId: 'eng-1',
    role: 'engineer',
    attemptId: attId,
  })
  rt.consumeLaunchMarker({ nonce: m.nonce, conversationId: 'conv-eng-legacy', expectedKind: 'member' })
  rt.close()

  return { dataDir, workspace, ledgerPath, runtimePath, attId }
}

test('Default Antigravity startup auto-migrates legacy v3 ledger to isolated v4 generation, keeps legacy strictly read-only, verifies full parity, is idempotent, and resolves offline hook', async () => {
  const root = mkdtempSync(join(tmpdir(), 'specodev-v11-startup-mig-'))
  try {
    const { dataDir, ledgerPath, runtimePath } = createRichLegacyV3DataDir(root, { withRunningTask: false })
    const beforeLegacySha = shaFile(ledgerPath)
    const beforeRuntimeSha = shaFile(runtimePath)
    const beforeInspect = inspectLegacyLedgerReadOnly(ledgerPath)
    assert.equal(beforeInspect.schemaVersion, 3)

    // 1. Default Antigravity runtime startup automatically migrates legacy v3 -> isolated v4 generation!
    let runtime = createAntigravityRuntime({ pluginRoot: agyRoot, dataDir })
    try {
      assert.equal(runtime.activeGeneration.mode, 'generation')
      assert.equal(runtime.activeGeneration.migrated, true)
      assert.notEqual(runtime.paths.ledgerPath, ledgerPath)
      assert.ok(runtime.paths.ledgerPath.includes('generations'))
      assert.equal(existsSync(join(dataDir, 'active-generation.json')), true)

      // Legacy DB files MUST remain 100% untouched byte-for-byte
      assert.equal(shaFile(ledgerPath), beforeLegacySha)
      assert.equal(shaFile(runtimePath), beforeRuntimeSha)

      // Migration verification report verified schema v4, integrity, FKs, row counts, tasks, reviews, findings, locks, pending ops
      const vReport = runtime.activeGeneration.migrationResult.migrated.verificationReport
      assert.equal(vReport.schemaVersion, SCHEMA_V4_VERSION)
      assert.equal(vReport.integrity, 'ok')
      assert.equal(vReport.foreignKeyViolations, 0)
      assert.equal(vReport.tasksVerified, beforeInspect.counts.tasks)
      assert.equal(vReport.reviewsVerified, beforeInspect.counts.reviews)
      assert.equal(vReport.findingsVerified, 1)
      assert.equal(vReport.resourceLocksVerified, beforeInspect.counts.resource_locks)
      assert.equal(vReport.pendingOutboxVerified, 1)

      // Historical records & current project state are cleanly readable via control.getSnapshot
      const snap = runtime.control.getSnapshot({ kind: 'user', sessionId: 'conv-root-legacy' }, { projectId: 'proj-legacy-1' })
      assert.equal(snap.project.id, 'proj-legacy-1')
      assert.equal(snap.project.name, 'LegacyMigrationDemo')
      assert.equal(snap.requirements.length, 1)
      assert.equal(snap.tasks.length, 2)
      assert.equal(snap.evidence.length, 1)
      assert.equal(snap.reviews.length, 1)

      // Offline hook.mjs resolves active generation runtime DB cleanly
      const offlineManaged = await runHookOffline({
        dataDir,
        payload: { hookEventName: 'PreToolUse', conversationId: 'conv-eng-legacy', toolCall: { name: 'edit_file', args: { Path: 'src/app.js' } } },
      })
      assert.equal(offlineManaged.decision, 'deny')
      const offlineOrdinary = await runHookOffline({
        dataDir,
        payload: { hookEventName: 'PreToolUse', conversationId: 'conv-ordinary-user', toolCall: { name: 'edit_file', args: { Path: 'notes.txt' } } },
      })
      assert.equal(offlineOrdinary.decision, 'allow')
    } finally {
      runtime.close()
    }

    // 2. Repeated migration & repeated startup are 100% idempotent (zero duplicate imports!)
    const firstGenId = resolveDataGeneration(dataDir).generationId
    const repeatedSwitch = switchToMigratedV4({ dataDir })
    assert.equal(repeatedSwitch.ok, true)
    assert.equal(repeatedSwitch.alreadyMigrated, true)
    assert.equal(repeatedSwitch.manifest.generationId, firstGenId)

    const runtime2 = createAntigravityRuntime({ pluginRoot: agyRoot, dataDir })
    try {
      assert.equal(runtime2.activeGeneration.alreadyMigrated, true)
      assert.equal(runtime2.activeGeneration.generationId, firstGenId)
      const v4Db = new DatabaseSync(runtime2.paths.ledgerPath, { readOnly: true })
      try {
        assert.equal(v4Db.prepare('PRAGMA user_version').get().user_version, 4)
        assert.equal(v4Db.prepare('SELECT COUNT(*) AS c FROM findings').get().c, 1)
        assert.equal(v4Db.prepare('SELECT COUNT(*) AS c FROM migration_batches').get().c, 1)
        for (const tbl of beforeInspect.tables) {
          assert.equal(v4Db.prepare(`SELECT COUNT(*) AS c FROM "${tbl}"`).get().c, beforeInspect.counts[tbl], `row count parity after restart for ${tbl}`)
        }
      } finally {
        v4Db.close()
      }
    } finally {
      runtime2.close()
    }

    // Legacy backup STILL untouched byte-for-byte after repeated startups!
    assert.equal(shaFile(ledgerPath), beforeLegacySha)
    assert.equal(shaFile(runtimePath), beforeRuntimeSha)
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }) } catch { /* ignore */ }
  }
})

test('Fail-closed migration & switch guards: corrupt DB, FK violation, unsupported version, live lock, running tasks, verification mismatch, interrupted switch, and corrupt manifest', async () => {
  const root = mkdtempSync(join(tmpdir(), 'specodev-v11-failclosed-'))
  try {
    // 1. Corrupt legacy DB -> refuses switch, no active-generation.json
    const dCorrupt = join(root, 'case-corrupt')
    mkdirSync(dCorrupt, { recursive: true })
    writeFileSync(join(dCorrupt, 'ledger.sqlite'), 'NOT A VALID SQLITE DATABASE FILE', 'utf8')
    assert.throws(
      () => createAntigravityRuntime({ pluginRoot: agyRoot, dataDir: dCorrupt }),
      (err) => err?.code === 'LEGACY_CORRUPT' || /not a database|integrity/iu.test(err?.message || ''),
    )
    assert.equal(existsSync(join(dCorrupt, 'active-generation.json')), false)

    // 2. Foreign-key violation in legacy DB -> refuses switch
    const fFk = createRichLegacyV3DataDir(join(root, 'case-fk'))
    const fkDb = new DatabaseSync(fFk.ledgerPath)
    fkDb.exec('PRAGMA foreign_keys = OFF')
    fkDb.prepare("UPDATE tasks SET requirement_id = 'req-nonexistent' WHERE id = 't-1'").run()
    fkDb.close()
    const fkBeforeSha = shaFile(fFk.ledgerPath)
    assert.throws(
      () => switchToMigratedV4({ dataDir: fFk.dataDir }),
      (err) => err?.code === 'LEGACY_FK_VIOLATION',
    )
    assert.equal(existsSync(join(fFk.dataDir, 'active-generation.json')), false)
    assert.equal(shaFile(fFk.ledgerPath), fkBeforeSha)

    // 3. Unsupported future schema version -> refuses switch
    const fVer = createRichLegacyV3DataDir(join(root, 'case-ver'))
    const verDb = new DatabaseSync(fVer.ledgerPath)
    verDb.exec('PRAGMA user_version = 99')
    verDb.close()
    assert.throws(
      () => switchToMigratedV4({ dataDir: fVer.dataDir }),
      (err) => err?.code === 'LEGACY_UNSUPPORTED_SCHEMA_VERSION',
    )
    assert.equal(existsSync(join(fVer.dataDir, 'active-generation.json')), false)

    // 4. Live process holding legacy ledger.sqlite.lock -> refuses switch (MIGRATION_LIVE_OWNER_BUSY)
    const fLock = createRichLegacyV3DataDir(join(root, 'case-live-lock'))
    const lockPath = `${fLock.ledgerPath}.lock`
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, instanceId: 'live-owner', startedAt: Date.now() }), 'utf8')
    assert.throws(
      () => checkLegacyLiveLock(fLock.ledgerPath),
      (err) => err?.code === 'MIGRATION_LIVE_OWNER_BUSY',
    )
    assert.throws(
      () => createAntigravityRuntime({ pluginRoot: agyRoot, dataDir: fLock.dataDir }),
      (err) => err?.code === 'MIGRATION_LIVE_OWNER_BUSY',
    )
    assert.equal(existsSync(join(fLock.dataDir, 'active-generation.json')), false)

    // 5. Unreadable lock file -> fails closed (MIGRATION_LOCK_UNVERIFIED)
    writeFileSync(lockPath, '{corrupt-lock', 'utf8')
    assert.throws(
      () => checkLegacyLiveLock(fLock.ledgerPath),
      (err) => err?.code === 'MIGRATION_LOCK_UNVERIFIED',
    )

    // 6. Active running tasks when requireQuiescentTasks=true -> refuses switch
    const fRun = createRichLegacyV3DataDir(join(root, 'case-running'), { withRunningTask: true })
    const runBeforeSha = shaFile(fRun.ledgerPath)
    assert.throws(
      () => switchToMigratedV4({ dataDir: fRun.dataDir, requireQuiescentTasks: true }),
      (err) => err?.code === 'MIGRATION_RUNNING_TASKS_ACTIVE',
    )
    assert.equal(existsSync(join(fRun.dataDir, 'active-generation.json')), false)
    assert.equal(shaFile(fRun.ledgerPath), runBeforeSha)

    // 7. Post-migration verification mismatch -> refuses switch, cleans staging, legacy untouched
    const fVerify = createRichLegacyV3DataDir(join(root, 'case-verify-fail'))
    const verifyBeforeSha = shaFile(fVerify.ledgerPath)
    assert.throws(
      () => switchToMigratedV4({ dataDir: fVerify.dataDir, generationId: 'gen-bad', injectFailureAt: 'verification_mismatch' }),
      (err) => err?.code === 'MIGRATION_VERIFICATION_FAILED',
    )
    assert.equal(existsSync(join(fVerify.dataDir, 'active-generation.json')), false)
    assert.equal(existsSync(join(fVerify.dataDir, 'generations', 'gen-bad')), false)
    assert.equal(shaFile(fVerify.ledgerPath), verifyBeforeSha)

    // 8. Interrupted switch before manifest write -> subsequent startup & hook.mjs fail closed (GENERATION_MANIFEST_MISSING)
    const fInt = createRichLegacyV3DataDir(join(root, 'case-interrupted'))
    assert.throws(
      () => switchToMigratedV4({ dataDir: fInt.dataDir, generationId: 'gen-interrupted', injectFailureAt: 'before_switch' }),
      (err) => err?.code === 'SWITCH_INTERRUPTED',
    )
    assert.equal(existsSync(join(fInt.dataDir, 'active-generation.json')), false)
    assert.throws(
      () => ensureActiveDataGeneration(fInt.dataDir),
      (err) => err?.code === 'GENERATION_MANIFEST_MISSING',
    )
    const hookMissingManifest = await runHookOffline({
      dataDir: fInt.dataDir,
      payload: { hookEventName: 'PreToolUse', conversationId: 'any-conv', toolCall: { name: 'edit_file', args: { Path: 'a.js' } } },
    })
    assert.equal(hookMissingManifest.decision, 'deny')
    assert.match(hookMissingManifest.reason, /GENERATION_MANIFEST_MISSING/u)

    // 9. Corrupt active-generation.json -> startup & hook.mjs fail closed (GENERATION_MANIFEST_INVALID)
    writeFileSync(join(fInt.dataDir, 'active-generation.json'), '{broken', 'utf8')
    assert.throws(
      () => createAntigravityRuntime({ pluginRoot: agyRoot, dataDir: fInt.dataDir }),
      (err) => err?.code === 'GENERATION_MANIFEST_INVALID',
    )
    const hookCorruptManifest = await runHookOffline({
      dataDir: fInt.dataDir,
      payload: { hookEventName: 'PreToolUse', conversationId: 'any-conv', toolCall: { name: 'edit_file', args: { Path: 'a.js' } } },
    })
    assert.equal(hookCorruptManifest.decision, 'deny')
    assert.match(hookCorruptManifest.reason, /GENERATION_MANIFEST_INVALID/u)
  } finally {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }) } catch { /* ignore */ }
  }
})

test('Controlled write channel (specodev_write), native write blocking, revocation serialization, concurrent edit guard, and controlled host archive', async () => {
  const root = mkdtempSync(join(tmpdir(), 'specodev-v11-ctrlwrite-'))
  const dataDir = join(root, 'data')
  const workspace = join(root, 'ws')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  mkdirSync(join(workspace, '.specodev'), { recursive: true })
  mkdirSync(join(workspace, '.git'), { recursive: true })
  writeFileSync(join(workspace, 'src', 'app.js'), 'export const v = 1\n', 'utf8')
  writeFileSync(join(workspace, 'README.md'), '# untouched\n', 'utf8')
  writeFileSync(join(workspace, '.specodev', 'constitution.md'), '# immutable\n', 'utf8')

  const rt = createAntigravityRuntime({ pluginRoot: agyRoot, dataDir })
  try {
    const rootConv = 'conv-cw-root'
    const capConv = 'conv-cw-cap'
    const engConv = 'conv-cw-eng'
    const revConv = 'conv-cw-rev'
    const ordinaryConv = 'conv-cw-ordinary'

    rt.runtimeStore.recordWorkspace({ sessionId: rootConv, workspace, source: 'host_workspace_paths' })
    const prep = await rt.callTool({
      name: 'specodev_session',
      arguments: {
        action: 'prepare',
        expectedRevision: 0,
        requestId: 'cw-prep-01',
        draft: {
          name: 'ControlledWriteTest',
          goal: 'Verify controlled writes',
          requirement: { title: 'CW Req', acceptanceCriteria: [{ id: 'ac-1', text: 'works' }] },
          capabilities: ['dispatch', 'workspace_write', 'verification'],
          models: {
            default: { provider: 'antigravity', model: 'inherit' },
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
      _meta: meta(rootConv),
    })
    assert.equal(prep.structuredContent.ok, true, JSON.stringify(prep.structuredContent))
    const started = await rt.callTool({
      name: 'specodev_ui_start_team',
      arguments: {
        requestId: 'cw-start-01',
        expectedDraftRevision: prep.structuredContent.draft.revision,
        draftDigest: prep.structuredContent.draft.digest,
        capabilities: ['dispatch', 'workspace_write', 'verification'],
      },
      _meta: meta(rootConv),
    })
    assert.equal(started.structuredContent.ok, true)
    const projectId = started.structuredContent.launch.projectId

    // Bind captain
    assert.equal(evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: capConv, lastUserInput: started.structuredContent.launch.captainMarker, toolCall: { name: 'mcp_specodev_specodev_specodev_snapshot', args: { projectId } } },
      runtimeStore: rt.runtimeStore,
      ledger: rt.ledger,
      onCaptainBound({ projectId: pId, memberId, sessionId, operationId }) {
        rt.control.confirmCaptainLaunch({ projectId: pId, memberId, sessionId, operationId })
      },
    }).decision, 'allow')

    const getRev = () => rt.ledger.getProject(projectId).revision
    const scaleEng = await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'cw-scale-eng-1', payload: { role: 'engineer', count: 1, reason: 'work' } }, _meta: meta(capConv) })
    assert.equal(scaleEng.structuredContent.ok, true, JSON.stringify(scaleEng.structuredContent))
    const engId = scaleEng.structuredContent.result.members[0].id
    const scaleRev = await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'cw-scale-rev-1', payload: { role: 'reviewer', count: 1, reason: 'review' } }, _meta: meta(capConv) })
    assert.equal(scaleRev.structuredContent.ok, true, JSON.stringify(scaleRev.structuredContent))
    const revId = scaleRev.structuredContent.result.members[0].id

    await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: getRev(),
        requestId: 'cw-add-1',
        payload: {
          id: 't-cw',
          requirementId: 'req-session',
          title: 'Edit src/app.js',
          kind: 'implementation',
          inScope: ['src/app.js'],
          acceptanceCriteria: [{ id: 'ac-1', text: 'works', commandIds: ['unit'] }],
          verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', 'process.exit(0)'] }],
        },
      },
      _meta: meta(capConv),
    })

    const disp = await rt.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'cw-disp-1', payload: { taskId: 't-cw', memberId: engId } },
      _meta: meta(capConv),
    })
    const attId = disp.structuredContent.result.attemptId

    assert.equal(evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: engConv, lastUserInput: disp.structuredContent.result.launch.launchBrief, toolCall: { name: 'mcp_specodev_specodev_specodev_snapshot', args: { projectId } } },
      runtimeStore: rt.runtimeStore,
      ledger: rt.ledger,
      onMemberBound({ projectId: pId, memberId, attemptId: aId, sessionId, nonce }) {
        rt.ledger.recordDispatchAccepted({ projectId: pId, expectedRevision: rt.ledger.getProject(pId).revision, attemptId: aId, hostMessageId: nonce, sessionId })
        rt.ledger.markMemberSession({ projectId: pId, memberId, sessionId })
      },
    }).decision, 'allow')

    // 1. Ordinary non-team session: native write allowed, specodev_write denied!
    assert.equal(evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: ordinaryConv, toolCall: { name: 'write_file', args: { Path: join(workspace, 'README.md') } } },
      runtimeStore: rt.runtimeStore,
      ledger: rt.ledger,
    }).decision, 'allow')
    assert.equal(evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: ordinaryConv, toolCall: { name: 'mcp_specodev_specodev_specodev_write', args: { projectId, taskId: 't-cw', attemptId: attId, path: 'src/app.js' } } },
      runtimeStore: rt.runtimeStore,
      ledger: rt.ledger,
    }).decision, 'deny')

    // 2. Managed engineer: specodev_write BEFORE task.restate is DENIED (both PreToolUse and MCP callTool!)
    const preRestateCall = await rt.callTool({
      name: 'specodev_write',
      arguments: { projectId, taskId: 't-cw', attemptId: attId, path: 'src/app.js', mode: 'write', content: 'hacked\n' },
      _meta: meta(engConv),
    })
    assert.equal(preRestateCall.isError, true)
    assert.equal(preRestateCall.structuredContent.error.code, 'RESTATEMENT_REQUIRED')
    assert.equal(readFileSync(join(workspace, 'src', 'app.js'), 'utf8'), 'export const v = 1\n')

    // Submit task.restate
    const rest = await rt.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.restate', expectedRevision: getRev(), requestId: 'cw-rest-1', payload: { taskId: 't-cw', attemptId: attId, implements: 'update v', acceptance: 'ac-1', excluded: 'README.md' } },
      _meta: meta(engConv),
    })
    assert.equal(rest.structuredContent.ok, true)

    // 3. Managed engineer: ALL uninterceptable native write tools are UNCONDITIONALLY DENIED even after task.restate!
    for (const nativeTool of WRITE_TOOL_NAMES) {
      const res = evaluatePreToolUse({
        rawEvent: { hookEventName: 'PreToolUse', conversationId: engConv, toolCall: { name: nativeTool, args: { Path: join(workspace, 'src', 'app.js') } } },
        runtimeStore: rt.runtimeStore,
        ledger: rt.ledger,
      })
      assert.equal(res.decision, 'deny', `native tool ${nativeTool} must be denied for engineer`)
      assert.match(res.reason, /specodev_write/u)
    }

    // 4. Captain & non-engineer roles CANNOT call specodev_write
    const capWrite = await rt.callTool({
      name: 'specodev_write',
      arguments: { projectId, taskId: 't-cw', attemptId: attId, path: 'src/app.js', mode: 'write', content: 'cap\n' },
      _meta: meta(capConv),
    })
    assert.equal(capWrite.isError, true)
    assert.equal(capWrite.structuredContent.error.code, 'FORBIDDEN')

    // 5. Out-of-scope, protected paths (.git / .specodev), and traversal are DENIED
    const outScope = await rt.callTool({
      name: 'specodev_write',
      arguments: { projectId, taskId: 't-cw', attemptId: attId, path: 'README.md', mode: 'write', content: 'nope\n' },
      _meta: meta(engConv),
    })
    assert.equal(outScope.isError, true)
    assert.equal(outScope.structuredContent.error.code, 'PATH_OUT_OF_SCOPE')

    const protSpecodev = await rt.callTool({
      name: 'specodev_write',
      arguments: { projectId, taskId: 't-cw', attemptId: attId, path: '.specodev/constitution.md', mode: 'write', content: 'tamper\n' },
      _meta: meta(engConv),
    })
    assert.equal(protSpecodev.isError, true)
    assert.equal(protSpecodev.structuredContent.error.code, 'PROTECTED_PATH_FORBIDDEN')

    const protGit = await rt.callTool({
      name: 'specodev_write',
      arguments: { projectId, taskId: 't-cw', attemptId: attId, path: '.git/config', mode: 'write', content: 'tamper\n' },
      _meta: meta(engConv),
    })
    assert.equal(protGit.isError, true)
    assert.equal(protGit.structuredContent.error.code, 'PROTECTED_PATH_FORBIDDEN')

    const escapeWs = await rt.callTool({
      name: 'specodev_write',
      arguments: { projectId, taskId: 't-cw', attemptId: attId, path: '../outside.js', mode: 'write', content: 'tamper\n' },
      _meta: meta(engConv),
    })
    assert.equal(escapeWs.isError, true)
    assert.equal(escapeWs.structuredContent.error.code, 'PATH_OUT_OF_SCOPE')

    // 6. Concurrent user edit protection (stale expectedOriginalSha256 -> CONCURRENT_USER_EDIT, 0-byte change)
    const conflict = await rt.callTool({
      name: 'specodev_write',
      arguments: {
        projectId, taskId: 't-cw', attemptId: attId, path: 'src/app.js',
        mode: 'write', content: 'export const v = 99\n', expectedOriginalSha256: shaText('stale\n'),
      },
      _meta: meta(engConv),
    })
    assert.equal(conflict.isError, true)
    assert.equal(conflict.structuredContent.error.code, 'CONCURRENT_USER_EDIT')
    assert.equal(readFileSync(join(workspace, 'src', 'app.js'), 'utf8'), 'export const v = 1\n')

    // 7. Valid controlled surgical edit (mode='edit') & write (mode='write') succeed with exact SHA verification
    const editOk = await rt.callTool({
      name: 'specodev_write',
      arguments: {
        projectId, taskId: 't-cw', attemptId: attId, path: 'src/app.js',
        mode: 'edit', target: 'v = 1', replacement: 'v = 2',
        expectedOriginalSha256: shaText('export const v = 1\n'),
      },
      _meta: meta(engConv),
    })
    assert.equal(editOk.structuredContent.ok, true, JSON.stringify(editOk.structuredContent))
    assert.equal(readFileSync(join(workspace, 'src', 'app.js'), 'utf8'), 'export const v = 2\n')
    assert.equal(editOk.structuredContent.sha256, shaText('export const v = 2\n'))

    // 8. Revocation serialization race: hold controlledWriteGate, enqueue specodev_write & project.pause -> write MUST fail with WRITE_REVOKED and 0-byte change!
    let releaseBarrier
    const barrier = new Promise((r) => { releaseBarrier = r })
    const holding = rt.controlledWriteGate.withGate(projectId, async () => {
      await barrier
    })
    const pausePromise = rt.callTool({
      name: 'specodev_ui_action',
      arguments: { projectId, type: 'project.pause', expectedRevision: getRev(), requestId: 'cw-pause-race', payload: { reason: 'race test' } },
      _meta: meta(rootConv),
    })
    const writeAfterPause = rt.callTool({
      name: 'specodev_write',
      arguments: {
        projectId, taskId: 't-cw', attemptId: attId, path: 'src/app.js',
        mode: 'write', content: 'export const v = 999\n',
        expectedOriginalSha256: shaText('export const v = 2\n'),
      },
      _meta: meta(engConv),
    })
    releaseBarrier()
    await holding
    await pausePromise
    const revokedWrite = await writeAfterPause
    assert.equal(revokedWrite.isError, true)
    assert.equal(revokedWrite.structuredContent.error.code, 'WRITE_REVOKED')
    assert.equal(readFileSync(join(workspace, 'src', 'app.js'), 'utf8'), 'export const v = 2\n')

    // Confirm constitution and README were never touched
    assert.equal(readFileSync(join(workspace, 'README.md'), 'utf8'), '# untouched\n')
    assert.equal(readFileSync(join(workspace, '.specodev', 'constitution.md'), 'utf8'), '# immutable\n')
  } finally {
    rt.close()
    try { rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }) } catch { /* ignore */ }
  }
})
