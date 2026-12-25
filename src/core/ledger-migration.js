import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const SCHEMA_V4_VERSION = 4

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string') return fallback
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

function tableExists(db, name) {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name)
  return Boolean(row)
}

function columnSet(db, table) {
  if (!tableExists(db, table)) return new Set()
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name))
}

export function ensureV4Extensions(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_events (
      project_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      entity_type TEXT NOT NULL DEFAULT 'unknown',
      entity_id TEXT,
      parent_seq INTEGER,
      actor_id TEXT,
      reason TEXT,
      payload TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, seq)
    );
    CREATE INDEX IF NOT EXISTS idx_project_events_entity
      ON project_events (project_id, event_type, entity_id, seq);

    CREATE TABLE IF NOT EXISTS attempt_contexts (
      project_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      task_id TEXT NOT NULL DEFAULT '',
      requirement_id TEXT NOT NULL DEFAULT '',
      spec_version INTEGER NOT NULL DEFAULT 1,
      scope_digest TEXT,
      rules_digest TEXT,
      command_set_digest TEXT,
      target_task_ids TEXT NOT NULL DEFAULT '[]',
      normative_refs TEXT NOT NULL DEFAULT '[]',
      auth_revision INTEGER,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, attempt_id)
    );
  `)
  const acCols = columnSet(db, 'attempt_contexts')
  if (!acCols.has('task_id')) db.exec("ALTER TABLE attempt_contexts ADD COLUMN task_id TEXT NOT NULL DEFAULT ''")
  if (!acCols.has('requirement_id')) db.exec("ALTER TABLE attempt_contexts ADD COLUMN requirement_id TEXT NOT NULL DEFAULT ''")
  if (!acCols.has('scope_digest')) db.exec('ALTER TABLE attempt_contexts ADD COLUMN scope_digest TEXT')
  if (!acCols.has('rules_digest')) db.exec('ALTER TABLE attempt_contexts ADD COLUMN rules_digest TEXT')
  if (!acCols.has('command_set_digest')) db.exec('ALTER TABLE attempt_contexts ADD COLUMN command_set_digest TEXT')
  if (!acCols.has('target_task_ids')) db.exec("ALTER TABLE attempt_contexts ADD COLUMN target_task_ids TEXT NOT NULL DEFAULT '[]'")
  if (!acCols.has('auth_revision')) db.exec('ALTER TABLE attempt_contexts ADD COLUMN auth_revision INTEGER')
  if (tableExists(db, 'requirement_revisions')) {
    const revCols = columnSet(db, 'requirement_revisions')
    if (!revCols.has('decided_by')) db.exec('ALTER TABLE requirement_revisions ADD COLUMN decided_by TEXT')
    if (!revCols.has('decision_basis')) db.exec('ALTER TABLE requirement_revisions ADD COLUMN decision_basis TEXT')
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_attempt_contexts_project_task
      ON attempt_contexts (project_id, task_id, attempt_id);

    CREATE TABLE IF NOT EXISTS execution_activities (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      operation_id TEXT,
      host_pid INTEGER,
      state TEXT NOT NULL,
      exit_proof TEXT,
      settled_at INTEGER,
      settled_seq INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_execution_activities_attempt
      ON execution_activities (project_id, attempt_id, state);

    CREATE TABLE IF NOT EXISTS findings (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      requirement_id TEXT NOT NULL,
      review_id TEXT NOT NULL,
      external_id TEXT,
      author_role TEXT NOT NULL,
      author_id TEXT,
      target_task_ids TEXT NOT NULL DEFAULT '[]',
      criterion_id TEXT,
      severity TEXT NOT NULL,
      category TEXT NOT NULL,
      blocking INTEGER NOT NULL DEFAULT 1,
      rule_ref TEXT,
      file TEXT,
      problem TEXT NOT NULL,
      required_fix TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'open',
      needs_reconcile INTEGER NOT NULL DEFAULT 0,
      created_seq INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_findings_project_req_state
      ON findings (project_id, requirement_id, state);

    CREATE TABLE IF NOT EXISTS finding_actions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      finding_id TEXT NOT NULL,
      action TEXT NOT NULL,
      actor_id TEXT,
      actor_role TEXT,
      review_id TEXT,
      task_id TEXT,
      evidence_ids TEXT NOT NULL DEFAULT '[]',
      reason TEXT,
      event_seq INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_finding_actions_finding
      ON finding_actions (project_id, finding_id, created_at);

    CREATE TABLE IF NOT EXISTS repair_findings (
      project_id TEXT NOT NULL,
      repair_task_id TEXT NOT NULL,
      finding_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, repair_task_id, finding_id)
    );

    CREATE TABLE IF NOT EXISTS review_resolutions (
      project_id TEXT NOT NULL,
      review_id TEXT NOT NULL,
      finding_id TEXT NOT NULL,
      action TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, review_id, finding_id)
    );

    CREATE TABLE IF NOT EXISTS archive_manifests (
      project_id TEXT NOT NULL,
      requirement_id TEXT NOT NULL,
      snapshot_id TEXT NOT NULL,
      spec_version INTEGER NOT NULL,
      spec_path TEXT NOT NULL DEFAULT '',
      file_path TEXT NOT NULL DEFAULT '',
      body_sha256 TEXT NOT NULL,
      full_sha256 TEXT NOT NULL,
      review_id TEXT,
      template_version INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'verified',
      archived_at INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (project_id, requirement_id, snapshot_id, spec_version)
    );

    CREATE TABLE IF NOT EXISTS migration_batches (
      batch_id TEXT PRIMARY KEY,
      source_ledger_sha256 TEXT NOT NULL,
      source_schema_version INTEGER NOT NULL,
      target_schema_version INTEGER NOT NULL,
      imported_at INTEGER NOT NULL,
      reconcile_report TEXT NOT NULL DEFAULT '{}'
    );
  `)

  const addCol = (table, col, def) => {
    const cols = columnSet(db, table)
    if (cols.size > 0 && !cols.has(col)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`)
    }
  }

  addCol('evidence', 'command_digest_version', 'INTEGER')
  addCol('evidence', 'seal_version', 'INTEGER')
  addCol('evidence', 'seal_key_id', 'TEXT')
  addCol('evidence', 'seal_signature', 'TEXT')
  addCol('evidence', 'seal_payload_digest', 'TEXT')
  addCol('evidence', 'env_digest', 'TEXT')
  addCol('evidence', 'inputs_digest', 'TEXT')
  addCol('evidence', 'spec_version', 'INTEGER')
  addCol('evidence', 'normative_set_digest', 'TEXT')
  addCol('evidence', 'trust_state', "TEXT NOT NULL DEFAULT 'unverified_legacy'")
  addCol('evidence', 'reused_from_evidence_id', 'TEXT')
  addCol('evidence', 'reuse_proof_json', 'TEXT')
  addCol('evidence', 'event_seq', 'INTEGER')

  addCol('reviews', 'invalidated_at', 'INTEGER')
  addCol('reviews', 'invalidated_reason', 'TEXT')
  addCol('reviews', 'invalidated_by_seq', 'INTEGER')
  addCol('reviews', 'event_seq', 'INTEGER')
  addCol('reviews', 'finalized_seq', 'INTEGER')
  addCol('reviews', 'dispatched_spec_version', 'INTEGER')
  addCol('reviews', 'evidence_reuse_proofs', "TEXT NOT NULL DEFAULT '[]'")
  addCol('reviews', 'critic_resolution', 'TEXT')

  addCol('snapshots', 'event_seq', 'INTEGER')
  addCol('attempts', 'started_seq', 'INTEGER')
  addCol('attempts', 'ended_seq', 'INTEGER')
}

const REQUIRED_V4_TABLES = Object.freeze([
  'projects',
  'requirements',
  'requirement_revisions',
  'tasks',
  'task_dependencies',
  'attempts',
  'plans',
  'members',
  'resource_locks',
  'messages',
  'message_batches',
  'handoffs',
  'reviews',
  'evidence',
  'snapshots',
  'snapshot_inputs',
  'workspace_audits',
  'failures',
  'improvements',
  'outbox',
  'controls',
  'requests',
  'session_drafts',
  'session_draft_heads',
  'start_operations',
  'workspace_leases',
  'member_observations',
  'project_events',
  'attempt_contexts',
  'execution_activities',
  'findings',
  'finding_actions',
  'repair_findings',
  'review_resolutions',
  'archive_manifests',
  'migration_batches',
])

const REQUIRED_V4_COLUMNS = Object.freeze({
  evidence: ['command_digest_version', 'seal_version', 'seal_key_id', 'seal_signature', 'seal_payload_digest', 'env_digest', 'trust_state'],
  reviews: ['invalidated_at', 'invalidated_reason', 'invalidated_by_seq', 'event_seq', 'finalized_seq', 'dispatched_spec_version'],
  attempts: ['started_seq', 'ended_seq'],
  snapshots: ['event_seq'],
})

function collectDomainFingerprints(db) {
  const querySafe = (table, sql) => (tableExists(db, table) ? db.prepare(sql).all() : [])
  const tasks = querySafe('tasks', 'SELECT project_id, id, state FROM tasks ORDER BY project_id, id')
    .map((r) => ({ projectId: r.project_id, id: r.id, state: r.state }))
  const reviews = querySafe('reviews', 'SELECT project_id, id, state, verdict, findings, critic FROM reviews ORDER BY project_id, id')
  let expectedFindingsCount = 0
  const reviewSummaries = reviews.map((r) => {
    const revFindings = safeJsonParse(r.findings, [])
    const criticObj = safeJsonParse(r.critic, null)
    const criticFindings = Array.isArray(criticObj?.findings) ? criticObj.findings : []
    expectedFindingsCount += (Array.isArray(revFindings) ? revFindings.length : 0) + criticFindings.length
    return { projectId: r.project_id, id: r.id, state: r.state, verdict: r.verdict ?? null }
  })
  const resourceLocks = querySafe('resource_locks', 'SELECT project_id, resource_key, attempt_id FROM resource_locks ORDER BY project_id, resource_key')
    .map((r) => ({ projectId: r.project_id, resourceKey: r.resource_key, attemptId: r.attempt_id }))
  const outbox = querySafe('outbox', 'SELECT project_id, id, state FROM outbox ORDER BY project_id, id')
    .map((r) => ({ projectId: r.project_id, id: r.id, state: r.state }))
  const controls = querySafe('controls', 'SELECT project_id, id, state FROM controls ORDER BY project_id, id')
    .map((r) => ({ projectId: r.project_id, id: r.id, state: r.state }))
  const attempts = querySafe('attempts', 'SELECT project_id, id, state, quiescent_at FROM attempts ORDER BY project_id, id')
    .map((r) => ({ projectId: r.project_id, id: r.id, state: r.state, quiescentAt: r.quiescent_at ?? null }))
  const pendingOutbox = outbox.filter((o) => ['pending', 'uncertain', 'running'].includes(o.state))
  const pendingControls = controls.filter((c) => ['requested', 'unknown'].includes(c.state))
  const openAttempts = attempts.filter((a) => ['reserved', 'active', 'stopping', 'recovery_pending'].includes(a.state) || a.quiescentAt === null)
  return {
    tasks,
    reviews: reviewSummaries,
    expectedFindingsCount,
    resourceLocks,
    outbox,
    controls,
    attempts,
    pendingOutboxCount: pendingOutbox.length,
    pendingControlsCount: pendingControls.length,
    openAttemptsCount: openAttempts.length,
  }
}

export function inspectLegacyLedgerReadOnly(sourceLedgerPath) {
  const resolved = resolve(sourceLedgerPath)
  if (!existsSync(resolved)) {
    throw Object.assign(new Error(`legacy ledger missing: ${resolved}`), { code: 'LEGACY_NOT_FOUND' })
  }
  const sha256 = sha256File(resolved)
  const db = new DatabaseSync(resolved, { readOnly: true })
  try {
    const integrity = db.prepare('PRAGMA integrity_check').all().map((r) => r.integrity_check)
    if (integrity.length !== 1 || integrity[0] !== 'ok') {
      throw Object.assign(new Error(`legacy ledger integrity check failed: ${integrity.join(', ')}`), { code: 'LEGACY_CORRUPT' })
    }
    const fkViolations = db.prepare('PRAGMA foreign_key_check').all()
    if (fkViolations.length > 0) {
      throw Object.assign(
        new Error(`legacy ledger foreign key check failed (${fkViolations.length} violation(s))`),
        { code: 'LEGACY_FK_VIOLATION', violations: fkViolations },
      )
    }
    const schemaVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
    if (!Number.isSafeInteger(schemaVersion) || schemaVersion < 1 || schemaVersion > SCHEMA_V4_VERSION) {
      throw Object.assign(
        new Error(`unsupported legacy schema version: ${schemaVersion}`),
        { code: 'LEGACY_UNSUPPORTED_SCHEMA_VERSION', schemaVersion },
      )
    }
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name)
    const counts = {}
    for (const table of tables) {
      counts[table] = Number(db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get()?.c ?? 0)
    }
    const runningProjects = tableExists(db, 'projects')
      ? db.prepare("SELECT id, name, state FROM projects WHERE state IN ('running','pausing','stopping') ORDER BY id").all()
      : []
    const runningTasks = tableExists(db, 'tasks')
      ? db.prepare("SELECT project_id, id, title, state, current_attempt_id FROM tasks WHERE state IN ('running','dispatching') ORDER BY project_id, id").all()
      : []
    const openAttempts = tableExists(db, 'attempts')
      ? db.prepare("SELECT project_id, id, task_id, state, quiescent_at FROM attempts WHERE state IN ('reserved','active','stopping','recovery_pending') OR quiescent_at IS NULL ORDER BY project_id, id").all()
      : []
    const liveActiveAttempts = openAttempts.filter((a) => a.state === 'reserved' || a.state === 'active')
    const domainCheck = collectDomainFingerprints(db)
    return {
      path: resolved,
      sha256,
      schemaVersion,
      integrity: 'ok',
      foreignKeyViolations: 0,
      tables,
      counts,
      runningCheck: {
        runningProjects,
        runningTasks,
        openAttempts,
        liveActiveAttempts,
      },
      domainCheck,
    }
  } finally {
    db.close()
  }
}

export function backupSqliteConsistentReadOnly(sourceDbPath, targetBackupPath) {
  const srcResolved = resolve(sourceDbPath)
  const dstResolved = resolve(targetBackupPath)
  mkdirSync(dirname(dstResolved), { recursive: true })
  if (existsSync(dstResolved)) rmSync(dstResolved, { force: true })
  // Open source strictly read-only so we NEVER touch, write, checkpoint, or mutate the legacy DB
  const src = new DatabaseSync(srcResolved, { readOnly: true })
  try {
    const integrity = src.prepare('PRAGMA integrity_check').all().map((r) => r.integrity_check)
    if (integrity.length !== 1 || integrity[0] !== 'ok') {
      throw Object.assign(new Error(`source sqlite integrity failed: ${integrity.join(', ')}`), { code: 'SOURCE_CORRUPT' })
    }
    // Use SQLite VACUUM INTO on read-only connection if supported, otherwise copy via SQLite dump
    // Note: VACUUM INTO works on read-only connections in SQLite 3.27+ and captures committed WAL pages cleanly!
    const escaped = dstResolved.replaceAll("'", "''")
    src.exec(`VACUUM INTO '${escaped}'`)
  } catch (err) {
    if (err?.code === 'SOURCE_CORRUPT') throw err
    // Fallback: direct byte copy of main db + wal/shm if VACUUM INTO is restricted
    copyFileSync(srcResolved, dstResolved)
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(`${srcResolved}${suffix}`)) {
        copyFileSync(`${srcResolved}${suffix}`, `${dstResolved}${suffix}`)
      }
    }
  } finally {
    src.close()
  }
  return {
    sourcePath: srcResolved,
    backupPath: dstResolved,
    backupSha256: sha256File(dstResolved),
  }
}

function migrateRuntimeDbParallel(sourceRuntimePath, targetRuntimePath, { now = () => Date.now() } = {}) {
  const auditSummary = {
    sourcePresent: false,
    importedBindingsAsAuditOnly: 0,
    importedMarkersAsRevoked: 0,
    importedWorkspaces: 0,
    importedResumeChecks: 0,
  }
  mkdirSync(dirname(targetRuntimePath), { recursive: true })
  if (existsSync(targetRuntimePath)) rmSync(targetRuntimePath, { force: true })

  if (!sourceRuntimePath || !existsSync(sourceRuntimePath)) {
    // Initialize empty v4 runtime DB
    const target = new DatabaseSync(targetRuntimePath)
    try {
      target.exec('PRAGMA journal_mode = WAL; PRAGMA user_version = 4;')
    } finally {
      target.close()
    }
    return auditSummary
  }

  auditSummary.sourcePresent = true
  backupSqliteConsistentReadOnly(sourceRuntimePath, targetRuntimePath)
  const target = new DatabaseSync(targetRuntimePath)
  try {
    target.exec('BEGIN IMMEDIATE')
    if (tableExists(target, 'conversation_bindings')) {
      const activeCount = Number(target.prepare('SELECT COUNT(*) AS c FROM conversation_bindings WHERE active = 1').get()?.c ?? 0)
      auditSummary.importedBindingsAsAuditOnly = activeCount
      // Section 8.2: legacy conversation bindings are audit-only; NEVER import as active write bindings!
      target.prepare('UPDATE conversation_bindings SET active = 0, updated_at = ?').run(now())
    }
    if (tableExists(target, 'launch_markers')) {
      const unconsumed = Number(target.prepare('SELECT COUNT(*) AS c FROM launch_markers WHERE consumed_at IS NULL AND expires_at > 0').get()?.c ?? 0)
      auditSummary.importedMarkersAsRevoked = unconsumed
      target.prepare('UPDATE launch_markers SET expires_at = 0 WHERE consumed_at IS NULL').run()
    }
    if (tableExists(target, 'session_workspaces')) {
      auditSummary.importedWorkspaces = Number(target.prepare('SELECT COUNT(*) AS c FROM session_workspaces').get()?.c ?? 0)
    }
    if (tableExists(target, 'resume_workspace_checks')) {
      auditSummary.importedResumeChecks = Number(target.prepare('SELECT COUNT(*) AS c FROM resume_workspace_checks').get()?.c ?? 0)
    }
    target.exec('PRAGMA user_version = 4')
    target.exec('COMMIT')
  } catch (err) {
    try { target.exec('ROLLBACK') } catch { /* ignore */ }
    throw err
  } finally {
    target.close()
  }
  return auditSummary
}

export function migrateLedgerParallel({
  sourceLedgerPath,
  sourceRuntimePath = null,
  targetDir,
  batchId = `mig-${randomUUID()}`,
  now = () => Date.now(),
  injectFailureAt = null,
  requireQuiescentTasks = false,
}) {
  const sourceInspection = inspectLegacyLedgerReadOnly(sourceLedgerPath)
  const sourceRuntimeShaBefore = sourceRuntimePath && existsSync(sourceRuntimePath)
    ? sha256File(sourceRuntimePath)
    : null
  if (
    requireQuiescentTasks
    && (
      sourceInspection.runningCheck.runningTasks.length > 0
      || sourceInspection.runningCheck.liveActiveAttempts.length > 0
    )
  ) {
    throw Object.assign(
      new Error(
        `cannot migrate while running tasks or active attempts exist (runningTasks=${sourceInspection.runningCheck.runningTasks.length}, liveActiveAttempts=${sourceInspection.runningCheck.liveActiveAttempts.length})`,
      ),
      {
        code: 'MIGRATION_RUNNING_TASKS_ACTIVE',
        runningCheck: sourceInspection.runningCheck,
      },
    )
  }
  const resolvedTargetDir = resolve(targetDir)
  mkdirSync(resolvedTargetDir, { recursive: true })
  const targetLedgerPath = join(resolvedTargetDir, 'ledger.sqlite')
  const targetRuntimePath = join(resolvedTargetDir, 'antigravity-runtime.sqlite')

  // Idempotency: if this exact batchId already committed cleanly in targetLedgerPath, verify and return
  if (existsSync(targetLedgerPath)) {
    const existing = new DatabaseSync(targetLedgerPath, { readOnly: true })
    try {
      if (tableExists(existing, 'migration_batches')) {
        const prev = existing.prepare('SELECT * FROM migration_batches WHERE batch_id = ?').get(batchId)
        if (prev && prev.source_ledger_sha256 === sourceInspection.sha256) {
          return {
            ok: true,
            replayed: true,
            batchId,
            sourceInspection,
            targetLedgerPath,
            targetRuntimePath,
            reconcileReport: safeJsonParse(prev.reconcile_report, {}),
          }
        }
      }
    } finally {
      existing.close()
    }
  }

  // Step 2: Consistent read-only backup of legacy ledger (NEVER writes to source!)
  const ledgerBackup = backupSqliteConsistentReadOnly(sourceInspection.path, targetLedgerPath)
  if (injectFailureAt === 'after_copy') {
    throw Object.assign(new Error('injected failure after consistent copy'), { code: 'MIGRATION_INTERRUPTED' })
  }

  // Step 3: Upgrade copied ledger in-place inside isolated targetDir to Schema v4
  const db = new DatabaseSync(targetLedgerPath)
  const reconcileReport = {
    batchId,
    sourceSchemaVersion: sourceInspection.schemaVersion,
    targetSchemaVersion: SCHEMA_V4_VERSION,
    legacyEvidenceMarkedUnverified: 0,
    findingsExtracted: 0,
    collidingExternalIds: [],
    unsettledAttemptsPreserved: 0,
    openLocksPreserved: 0,
    openDraftsPreserved: 0,
    unknownOutboxPreserved: 0,
    runtimeAudit: null,
  }

  try {
    db.exec('PRAGMA foreign_keys = OFF')
    db.exec('BEGIN IMMEDIATE')
    ensureV4Extensions(db)

    // 8.2 Rule 1: Legacy evidence without seal/digest NEVER auto-upgrades to trusted
    if (tableExists(db, 'evidence')) {
      const evRows = db.prepare('SELECT id, command_digest, seal_signature FROM evidence').all()
      const markEv = db.prepare("UPDATE evidence SET trust_state = 'unverified_legacy' WHERE id = ?")
      for (const row of evRows) {
        if (!row.seal_signature || !row.command_digest) {
          markEv.run(row.id)
          reconcileReport.legacyEvidenceMarkedUnverified += 1
        }
      }
    }

    // 8.2 Rule 2: Extract embedded review/critic findings into normalized `findings` table with server-unique PKs
    if (tableExists(db, 'reviews')) {
      const reviews = db.prepare('SELECT * FROM reviews ORDER BY created_at ASC, id ASC').all()
      const externalIdMap = new Map()
      const insertFinding = db.prepare(`
        INSERT OR IGNORE INTO findings (
          id, project_id, requirement_id, review_id, external_id, author_role, author_id,
          target_task_ids, criterion_id, severity, category, blocking, rule_ref, file,
          problem, required_fix, state, needs_reconcile, created_seq, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
      `)
      const ts = now()
      for (const rev of reviews) {
        if (rev.state !== 'final') {
          reconcileReport.openDraftsPreserved += 1
        }
        const reviewerFindings = safeJsonParse(rev.findings, [])
        const criticObj = safeJsonParse(rev.critic, null)
        const criticFindings = Array.isArray(criticObj?.findings) ? criticObj.findings : []
        const combined = [
          ...reviewerFindings.map((f) => ({ f, role: 'reviewer', authorId: rev.reviewer_id ?? null })),
          ...criticFindings.map((f) => ({ f, role: 'critic', authorId: criticObj?.criticId ?? null })),
        ]
        for (const { f, role, authorId } of combined) {
          const extId = typeof f?.id === 'string' && f.id.trim().length > 0 ? f.id.trim() : null
          const key = extId ? `${rev.project_id}:${rev.requirement_id}:${extId}` : null
          let needsReconcile = 0
          if (key) {
            const seen = externalIdMap.get(key) ?? 0
            externalIdMap.set(key, seen + 1)
            if (seen > 0) {
              needsReconcile = 1
              reconcileReport.collidingExternalIds.push({
                projectId: rev.project_id,
                requirementId: rev.requirement_id,
                externalId: extId,
                reviewId: rev.id,
                authorRole: role,
              })
            }
          }
          const category = typeof f?.category === 'string' ? f.category : 'defect'
          const blocking = category === 'suggestion' ? 0 : 1
          const findingPk = `fnd-mig-${randomUUID()}`
          insertFinding.run(
            findingPk,
            rev.project_id,
            rev.requirement_id,
            rev.id,
            extId,
            role,
            authorId,
            JSON.stringify([rev.task_id]),
            typeof f?.criterionId === 'string' ? f.criterionId : null,
            typeof f?.severity === 'string' ? f.severity : 'medium',
            category,
            blocking,
            typeof f?.ruleRef === 'string' ? f.ruleRef : null,
            typeof f?.file === 'string' ? f.file : null,
            typeof f?.problem === 'string' ? f.problem : 'legacy migrated finding',
            typeof f?.requiredFix === 'string' ? f.requiredFix : 'verify during reconciliation',
            'open',
            needsReconcile,
            rev.created_at ?? ts,
            ts,
          )
          reconcileReport.findingsExtracted += 1
        }
      }
      // Mark earlier sibling of any colliding externalId as needs_reconcile too
      for (const col of reconcileReport.collidingExternalIds) {
        db.prepare('UPDATE findings SET needs_reconcile = 1 WHERE project_id = ? AND requirement_id = ? AND external_id = ?')
          .run(col.projectId, col.requirementId, col.externalId)
      }
    }

    // 8.2 Rule 3: Preserve unsettled attempts, open locks, unknown outbox operations verbatim
    if (tableExists(db, 'attempts')) {
      reconcileReport.unsettledAttemptsPreserved = Number(
        db.prepare("SELECT COUNT(*) AS c FROM attempts WHERE state IN ('reserved','active','stopping','recovery_pending') OR quiescent_at IS NULL").get()?.c ?? 0,
      )
    }
    if (tableExists(db, 'resource_locks')) {
      reconcileReport.openLocksPreserved = Number(db.prepare('SELECT COUNT(*) AS c FROM resource_locks').get()?.c ?? 0)
    }
    if (tableExists(db, 'outbox')) {
      reconcileReport.unknownOutboxPreserved = Number(
        db.prepare("SELECT COUNT(*) AS c FROM outbox WHERE state IN ('pending','uncertain','running')").get()?.c ?? 0,
      )
    }

    if (injectFailureAt === 'before_commit') {
      throw Object.assign(new Error('injected failure before migration commit'), { code: 'MIGRATION_INTERRUPTED' })
    }

    db.prepare(`
      INSERT INTO migration_batches (batch_id, source_ledger_sha256, source_schema_version, target_schema_version, imported_at, reconcile_report)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(batchId, sourceInspection.sha256, sourceInspection.schemaVersion, SCHEMA_V4_VERSION, now(), JSON.stringify(reconcileReport))

    db.exec(`PRAGMA user_version = ${SCHEMA_V4_VERSION}`)
    db.exec('COMMIT')
  } catch (err) {
    try { db.exec('ROLLBACK') } catch { /* ignore */ }
    db.close()
    // Clean up failed partial target so retries stay deterministic
    try { rmSync(targetLedgerPath, { force: true }) } catch { /* ignore */ }
    throw err
  }

  // Step 4: Comprehensive post-migration verification on target DB before switch is ever permitted
  let targetCounts = {}
  let targetAllCounts = {}
  let verificationReport = null
  try {
    const targetSchemaVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
    if (targetSchemaVersion !== SCHEMA_V4_VERSION) {
      throw Object.assign(
        new Error(`target schema version mismatch: expected ${SCHEMA_V4_VERSION}, got ${targetSchemaVersion}`),
        { code: 'MIGRATION_SCHEMA_INVALID' },
      )
    }
    const integrity = db.prepare('PRAGMA integrity_check').all().map((r) => r.integrity_check)
    if (integrity.length !== 1 || integrity[0] !== 'ok') {
      throw Object.assign(new Error(`target ledger integrity failed: ${integrity.join(', ')}`), { code: 'TARGET_CORRUPT' })
    }
    const fkViolations = db.prepare('PRAGMA foreign_key_check').all()
    if (fkViolations.length > 0) {
      throw Object.assign(
        new Error(`target ledger foreign key check failed (${fkViolations.length} violation(s))`),
        { code: 'TARGET_FK_VIOLATION', violations: fkViolations },
      )
    }
    const targetTables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name)
    const targetTableSet = new Set(targetTables)
    const missingTables = REQUIRED_V4_TABLES.filter((t) => !targetTableSet.has(t))
    if (missingTables.length > 0) {
      throw Object.assign(
        new Error(`target v4 ledger missing required tables: ${missingTables.join(', ')}`),
        { code: 'MIGRATION_SCHEMA_INVALID', missingTables },
      )
    }
    for (const [tbl, reqCols] of Object.entries(REQUIRED_V4_COLUMNS)) {
      const cols = columnSet(db, tbl)
      const missingCols = reqCols.filter((c) => !cols.has(c))
      if (missingCols.length > 0) {
        throw Object.assign(
          new Error(`target v4 table '${tbl}' missing columns: ${missingCols.join(', ')}`),
          { code: 'MIGRATION_SCHEMA_INVALID', table: tbl, missingCols },
        )
      }
    }
    for (const table of targetTables) {
      targetAllCounts[table] = Number(db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get()?.c ?? 0)
    }
    for (const table of sourceInspection.tables) {
      const actual = targetAllCounts[table] ?? 0
      targetCounts[table] = actual
      if (actual !== sourceInspection.counts[table]) {
        throw Object.assign(
          new Error(`row count mismatch for ${table}: source=${sourceInspection.counts[table]} target=${actual}`),
          { code: 'MIGRATION_PARITY_FAILED' },
        )
      }
    }
    if (injectFailureAt === 'verification_mismatch') {
      throw Object.assign(
        new Error('injected post-migration verification mismatch'),
        { code: 'MIGRATION_VERIFICATION_FAILED' },
      )
    }
    const targetDomain = collectDomainFingerprints(db)
    const srcDomain = sourceInspection.domainCheck
    const assertDeepEqualJson = (label, a, b) => {
      if (JSON.stringify(a) !== JSON.stringify(b)) {
        throw Object.assign(
          new Error(`migration domain verification mismatch for ${label}`),
          { code: 'MIGRATION_VERIFICATION_FAILED', label },
        )
      }
    }
    assertDeepEqualJson('tasks', srcDomain.tasks, targetDomain.tasks)
    assertDeepEqualJson('reviews', srcDomain.reviews, targetDomain.reviews)
    assertDeepEqualJson('resource_locks', srcDomain.resourceLocks, targetDomain.resourceLocks)
    assertDeepEqualJson('outbox', srcDomain.outbox, targetDomain.outbox)
    assertDeepEqualJson('controls', srcDomain.controls, targetDomain.controls)
    assertDeepEqualJson('attempts', srcDomain.attempts, targetDomain.attempts)
    const extractedFindingsCount = targetAllCounts.findings ?? 0
    if (extractedFindingsCount !== srcDomain.expectedFindingsCount) {
      throw Object.assign(
        new Error(`extracted findings mismatch: expected=${srcDomain.expectedFindingsCount} actual=${extractedFindingsCount}`),
        { code: 'MIGRATION_VERIFICATION_FAILED', label: 'findings' },
      )
    }
    verificationReport = {
      schemaVersion: targetSchemaVersion,
      integrity: 'ok',
      foreignKeyViolations: 0,
      requiredTablesVerified: REQUIRED_V4_TABLES.length,
      tableParityCount: sourceInspection.tables.length,
      tasksVerified: targetDomain.tasks.length,
      reviewsVerified: targetDomain.reviews.length,
      findingsVerified: extractedFindingsCount,
      resourceLocksVerified: targetDomain.resourceLocks.length,
      pendingOutboxVerified: targetDomain.pendingOutboxCount,
      pendingControlsVerified: targetDomain.pendingControlsCount,
      openAttemptsVerified: targetDomain.openAttemptsCount,
    }
  } catch (err) {
    try { db.close() } catch { /* ignore */ }
    try { rmSync(targetLedgerPath, { force: true }) } catch { /* ignore */ }
    throw err
  }
  db.close()

  // Migrate runtime DB in parallel (bindings revoked, markers revoked)
  reconcileReport.runtimeAudit = migrateRuntimeDbParallel(sourceRuntimePath, targetRuntimePath, { now })

  // Verify legacy source files SHA-256 did NOT change by a single byte!
  const postSourceSha = sha256File(sourceInspection.path)
  if (postSourceSha !== sourceInspection.sha256) {
    throw Object.assign(new Error('legacy ledger checksum changed unexpectedly'), { code: 'LEGACY_MUTATED' })
  }
  if (sourceRuntimeShaBefore !== null) {
    const postRuntimeSha = sha256File(sourceRuntimePath)
    if (postRuntimeSha !== sourceRuntimeShaBefore) {
      throw Object.assign(new Error('legacy runtime DB checksum changed unexpectedly'), { code: 'LEGACY_MUTATED' })
    }
  }

  const targetLedgerSha256 = sha256File(targetLedgerPath)
  const verifiedDigest = createHash('sha256')
    .update(JSON.stringify({ batchId, sourceSha: sourceInspection.sha256, targetLedgerSha256, targetCounts, verificationReport }))
    .digest('hex')

  // Save migration receipt inside targetDir
  writeFileSync(
    join(resolvedTargetDir, 'migration-receipt.json'),
    JSON.stringify({
      batchId,
      sourceInspection,
      ledgerBackup,
      targetCounts,
      targetAllCounts,
      reconcileReport,
      verificationReport,
      verifiedDigest,
    }, null, 2),
    'utf8',
  )

  return {
    ok: true,
    replayed: false,
    batchId,
    sourceInspection,
    targetLedgerPath,
    targetRuntimePath,
    targetLedgerSha256,
    targetCounts,
    targetAllCounts,
    reconcileReport,
    verificationReport,
    verifiedDigest,
  }
}
