import { randomUUID } from 'node:crypto'
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { isAbsolute, dirname, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileKey, fileKeysOverlap, freezeExecution } from './execution.js'
import { assertSupersedeObligationsCovered } from './obligations.js'

import {
  ATTEMPT_STATES,
  AUTHORIZED_CAPABILITIES,
  CONTRACT_VERSION,
  CRITERION_STATUSES,
  CRITIC_POSITIONS,
  CRITIC_TRIGGERS,
  EVIDENCE_SOURCES,
  EVIDENCE_STATUSES,
  FINDING_CATEGORIES,
  FINDING_SEVERITIES,
  HANDOFF_KINDS,
  HANDOFF_STATES,
  LedgerError,
  MEMBER_ACTIVITIES,
  MEMBER_ROLES,
  MESSAGE_TYPES,
  OPEN_ATTEMPT_STATES,
  PLAN_STEP_STATES,
  PR_STATES,
  PROJECT_STATES,
  REQUIREMENT_STATES,
  REVIEW_STATES,
  REVIEW_VERDICTS,
  ROLE_FOR_TASK_KIND,
  TASK_KINDS,
  TASK_STATES,
  applySettingsPatch,
  cloneSettings,
  isPlainObject,
  requireEnum,
  requireId,
  requireRevision,
  requireText,
  sha256,
  stableStringify,
  validateAcceptanceCriteria,
  validateInScopePath,
  validateModelRoute,
  validateRoleSkills,
  validateSkillNames,
  validateSourceRefsOrEmpty,
  validateTeamPolicy,
  validateVerifyCommands,
  sessionDraftDigest,
} from './contracts.js'

export { LedgerError }

const SCHEMA_VERSION = 4
const activeLedgerPaths = new Set()

function parseJson(text, fallback) {
  if (typeof text !== 'string' || text.length === 0) return fallback
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

function json(value) {
  return JSON.stringify(value)
}

function byteLength(value) {
  return Buffer.byteLength(value, 'utf8')
}

function requiredObject(value, label) {
  if (!isPlainObject(value)) throw new LedgerError('INVALID_INPUT', `${label} must be an object`)
  return value
}

function requireNonNegativeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new LedgerError('INVALID_INPUT', `${label} must be a non-negative safe integer`)
  return value
}

function dispatchBlocker(code, message, extra = {}) {
  const error = new LedgerError(code, message)
  error.blocker = { code, message, ...extra }
  return error
}

function validateDecisionRefs(value, label = 'decisionRefs') {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > 64) {
    throw new LedgerError('INVALID_INPUT', `${label} must be an array of at most 64 decision ids`)
  }
  const seen = new Set()
  return value.map((item, index) => {
    const id = requireId(item, `${label}[${index}]`)
    if (seen.has(id)) throw new LedgerError('INVALID_INPUT', `${label} contains duplicate decision id '${id}'`)
    seen.add(id)
    return id
  })
}

function latestPlanDecisionRecord(database, projectId, requirementId) {
  const row = requirementId
    ? (database.prepare(`SELECT * FROM plans WHERE project_id = ? AND requirement_id = ?
          ORDER BY updated_at DESC, rowid DESC LIMIT 1`).get(projectId, requirementId)
      ?? database.prepare(`SELECT * FROM plans WHERE project_id = ? AND requirement_id IS NULL
          ORDER BY updated_at DESC, rowid DESC LIMIT 1`).get(projectId))
    : database.prepare(`SELECT * FROM plans WHERE project_id = ?
          ORDER BY updated_at DESC, rowid DESC LIMIT 1`).get(projectId)
  return { row: row ?? null, decisions: parseJson(row?.decisions, []) }
}

function projectFromRow(row) {
  if (row === undefined) return undefined
  const parsedSettings = parseJson(row.settings, cloneSettings())
  if (parsedSettings && typeof parsedSettings === 'object' && !Object.hasOwn(parsedSettings, 'roleSkills')) {
    parsedSettings.roleSkills = {}
  }
  return {
    id: row.id,
    name: row.name,
    workspace: row.workspace,
    goal: row.goal,
    sourceRefs: parseJson(row.source_refs, []),
    state: row.state,
    revision: row.revision,
    runId: row.run_id ?? undefined,
    activeRequirementId: row.active_requirement_id ?? undefined,
    authorization: parseJson(row.authorization, {}),
    settings: parsedSettings,
    sessionId: row.session_id ?? null,
    workspaceSource: row.workspace_source ?? 'configured',
    runStartedAt: row.run_started_at ?? undefined,
    stopReason: row.stop_reason ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function requirementFromRow(row) {
  if (row === undefined) return undefined
  return {
    projectId: row.project_id,
    id: row.id,
    title: row.title,
    sourceRefs: parseJson(row.source_refs, []),
    acceptanceCriteria: parseJson(row.acceptance_criteria, []),
    dependencies: parseJson(row.dependencies, []),
    state: row.state,
    specVersion: Number.isSafeInteger(row.spec_version) ? row.spec_version : 1,
    pr: parseJson(row.pr, null),
    updatedAt: row.updated_at,
  }
}

function requirementRevisionFromRow(row) {
  if (row === undefined) return undefined
  return {
    projectId: row.project_id,
    requirementId: row.requirement_id,
    specVersion: row.spec_version,
    title: row.title,
    sourceRefs: parseJson(row.source_refs, []),
    acceptanceCriteria: parseJson(row.acceptance_criteria, []),
    reason: row.reason ?? null,
    sourceRef: row.source_ref ?? null,
    diff: parseJson(row.diff, null),
    affectedTaskIds: parseJson(row.affected_task_ids, []),
    invalidatedReviewIds: parseJson(row.invalidated_review_ids, []),
    decidedBy: row.decided_by ?? null,
    decisionBasis: row.decision_basis ?? null,
    changedAt: row.changed_at,
  }
}

function taskFromRow(row) {
  if (row === undefined) return undefined
  return {
    projectId: row.project_id,
    id: row.id,
    requirementId: row.requirement_id,
    title: row.title,
    kind: row.kind,
    state: row.state,
    inScope: parseJson(row.in_scope, []),
    skills: parseJson(row.skills, []),
    decisionRefs: parseJson(row.decision_refs, []),
    addressesFindingIds: parseJson(row.addresses_finding_ids, []),
    acceptanceCriteria: parseJson(row.acceptance_criteria, []),
    verifyCommands: parseJson(row.verify_commands, []),
    resources: parseJson(row.resources, []),
    result: parseJson(row.result, null),
    blockers: parseJson(row.blockers, []),
    preferredMemberId: row.preferred_member_id ?? undefined,
    subjectReviewId: row.subject_review_id ?? undefined,
    currentAttemptId: row.current_attempt_id ?? undefined,
    memberId: row.member_id ?? undefined,
    supersededBy: parseJson(row.superseded_by, []),
    supersededReason: row.superseded_reason ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function attemptFromRow(row) {
  if (row === undefined) return undefined
  return {
    id: row.id,
    projectId: row.project_id,
    taskId: row.task_id,
    memberId: row.member_id,
    sessionId: row.session_id ?? undefined,
    runId: row.run_id,
    generation: row.generation,
    state: row.state,
    restatement: parseJson(row.restatement, null),
    hostMessageId: row.host_message_id ?? undefined,
    startedAt: row.started_at,
    endedAt: row.ended_at ?? undefined,
    quiescentAt: row.quiescent_at ?? undefined,
    startedSeq: Number.isSafeInteger(row.started_seq) ? row.started_seq : null,
    endedSeq: Number.isSafeInteger(row.ended_seq) ? row.ended_seq : null,
  }
}

function planFromRow(row) {
  if (row === undefined) return undefined
  return {
    projectId: row.project_id,
    id: row.id,
    requirementId: row.requirement_id,
    goal: row.goal,
    steps: parseJson(row.steps, []),
    decisions: parseJson(row.decisions, []),
    nextStepId: row.next_step_id ?? null,
    waiting: parseJson(row.waiting, []),
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function sessionDraftFromRow(row) {
  if (row === undefined) return null
  return {
    sessionId: row.session_id,
    revision: row.revision,
    digest: row.digest,
    workspace: row.workspace,
    workspaceSource: row.workspace_source,
    draft: parseJson(row.payload, {}),
    authorSessionId: row.author_session_id,
    requestId: row.request_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function startOperationFromRow(row) {  if (row === undefined) return null
  return {
    id: row.id,
    sessionId: row.session_id,
    requestId: row.request_id,
    draftRevision: row.draft_revision,
    draftDigest: row.draft_digest,
    state: row.state,
    stage: row.stage,
    errorCode: row.error_code ?? null,
    projectId: row.project_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function memberFromRow(row) {  if (row === undefined) return undefined
  return {
    id: row.id,
    projectId: row.project_id,
    role: row.role,
    sessionId: row.session_id ?? null,
    modelRoute: parseJson(row.model_route, null),
    activity: row.activity,
    currentAttemptId: row.current_attempt_id ?? null,
    retiredAt: row.retired_at ?? null,
    retireState: row.retire_state ?? null,
    continuous: row.continuous === 1,
    observedAt: row.observed_at,
  }
}

function memberObservationFromRow(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    memberId: row.member_id,
    sessionId: row.session_id ?? null,
    kind: row.kind,
    errorCode: row.error_code ?? null,
    stopReason: row.stop_reason ?? null,
    payload: parseJson(row.payload, {}),
    observedAt: row.observed_at,
  }
}

function messageFromRow(row) {
  if (row === undefined) return undefined
  return {
    id: row.id,
    projectId: row.project_id,
    senderId: row.sender_id,
    recipientId: row.recipient_id,
    taskId: row.task_id ?? null,
    attemptId: row.attempt_id ?? null,
    type: row.type,
    body: row.body,
    batchId: row.batch_id ?? null,
    state: row.state,
    idempotencyKey: row.idempotency_key ?? null,
    hostMessageId: row.host_message_id ?? null,
    rejectionCode: row.rejection_code ?? null,
    supersededBy: row.superseded_by ?? null,
    createdAt: row.created_at,
    handledAt: row.handled_at ?? null,
  }
}

function batchFromRow(row) {
  if (row === undefined) return undefined
  return {
    id: row.id,
    projectId: row.project_id,
    recipientId: row.recipient_id,
    attemptId: row.attempt_id ?? null,
    priority: row.priority,
    state: row.state,
    messageIds: parseJson(row.message_ids, []),
    byteSize: row.byte_size,
    uncertain: row.uncertain === 1,
    hostMessageId: row.host_message_id ?? null,
    createdAt: row.created_at,
    acceptedAt: row.accepted_at ?? null,
    handledAt: row.handled_at ?? null,
  }
}

function handoffFromRow(row) {
  if (row === undefined) return undefined
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind,
    fromAttemptId: row.from_attempt_id ?? null,
    toTaskId: row.to_task_id,
    toAttemptId: row.to_attempt_id ?? null,
    package: parseJson(row.package, {}),
    state: row.state,
    blockedReason: row.blocked_reason ?? null,
    sentAt: row.sent_at,
    receivedAt: row.received_at ?? null,
    handledAt: row.handled_at ?? null,
  }
}

function reviewFromRow(row) {
  if (row === undefined) return undefined
  return {
    id: row.id,
    projectId: row.project_id,
    requirementId: row.requirement_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    reviewerId: row.reviewer_id,
    reviewerSessionId: row.reviewer_session_id ?? null,
    snapshotId: row.snapshot_id,
    specVersion: Number.isSafeInteger(row.spec_version) ? row.spec_version : 1,
    dispatchedSpecVersion: Number.isSafeInteger(row.dispatched_spec_version)
      ? row.dispatched_spec_version
      : (Number.isSafeInteger(row.spec_version) ? row.spec_version : 1),
    criteria: parseJson(row.criteria, []),
    findings: parseJson(row.findings, []),
    resolvedFindingIds: parseJson(row.resolved_finding_ids, []),
    dismissedFindings: parseJson(row.dismissed_findings, []),
    normativeRefs: parseJson(row.normative_refs, []),
    evidenceReuseProofs: parseJson(row.evidence_reuse_proofs, []),
    evidenceIds: parseJson(row.evidence_ids, []),
    state: row.state,
    criticReasons: parseJson(row.critic_reasons, []),
    critic: parseJson(row.critic, null),
    criticResolution: parseJson(row.critic_resolution, null),
    verdict: row.verdict ?? null,
    reason: row.reason ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finalizedAt: row.finalized_at ?? null,
    eventSeq: Number.isSafeInteger(row.event_seq) ? row.event_seq : null,
    finalizedSeq: Number.isSafeInteger(row.finalized_seq) ? row.finalized_seq : null,
  }
}

function evidenceFromRow(row) {
  if (row === undefined) return undefined
  return {
    id: row.id,
    projectId: row.project_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    sessionId: row.session_id ?? null,
    snapshotId: row.snapshot_id,
    kind: row.kind,
    source: row.source,
    toolCallId: row.tool_call_id ?? null,
    hostEventSeq: row.host_event_seq ?? null,
    commandId: row.command_id ?? null,
    commandDigest: row.command_digest ?? null,
    envDigest: row.env_digest ?? null,
    inputsDigest: row.inputs_digest ?? null,
    specVersion: Number.isSafeInteger(row.spec_version) ? row.spec_version : null,
    normativeSetDigest: row.normative_set_digest ?? null,
    startedAt: row.started_at ?? null,
    endedAt: row.ended_at ?? null,
    exitCode: row.exit_code ?? null,
    artifactRefs: parseJson(row.artifact_refs, []),
    contentDigest: row.content_digest ?? null,
    status: row.status,
    sealVersion: Number.isSafeInteger(row.seal_version) ? row.seal_version : null,
    sealInstallationId: row.seal_installation_id ?? null,
    sealKeyId: row.seal_key_id ?? null,
    sealPayloadDigest: row.seal_payload_digest ?? null,
    sealSignature: row.seal_signature ?? null,
    trustState: row.trust_state ?? 'unverified_legacy',
    createdAt: row.created_at,
  }
}

function snapshotFromRow(row) {
  if (row === undefined) return undefined
  return {
    id: row.id,
    projectId: row.project_id,
    requirementId: row.requirement_id,
    repositoryRoot: row.repository_root,
    headCommit: row.head_commit ?? null,
    baseCommit: row.base_commit ?? null,
    treeDigest: row.tree_digest,
    dirtyDigest: row.dirty_digest,
    capturedAt: row.captured_at,
    eventSeq: Number.isSafeInteger(row.event_seq) ? row.event_seq : null,
  }
}

function workspaceAuditFromRow(row) {
  if (row === undefined) return undefined
  return {
    id: row.id,
    projectId: row.project_id,
    requirementId: row.requirement_id,
    snapshotId: row.snapshot_id,
    status: row.status,
    reason: row.reason ?? null,
    diffPaths: parseJson(row.diff_paths, []),
    expectedPaths: parseJson(row.expected_paths, []),
    createdAt: row.created_at,
  }
}

function failureFromRow(row) {
  if (row === undefined) return undefined
  return {
    id: row.id,
    projectId: row.project_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    code: row.code,
    summary: row.summary,
    evidenceIds: parseJson(row.evidence_ids, []),
    uncertain: row.uncertain === 1,
    createdAt: row.created_at,
  }
}

function outboxFromRow(row) {
  if (row === undefined) return undefined
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind,
    attemptId: row.attempt_id ?? null,
    payload: parseJson(row.payload, {}),
    state: row.state,
    hostMessageId: row.host_message_id ?? null,
    errorCode: row.error_code ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function controlFromRow(row) {
  if (row === undefined) return undefined
  return {
    id: row.id,
    projectId: row.project_id,
    type: row.type,
    reason: row.reason ?? null,
    state: row.state,
    errorCode: row.error_code ?? null,
    requestedAt: row.requested_at,
    settledAt: row.settled_at ?? null,
  }
}

function ensureSessionDraftRequestColumn(database) {
  const table = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_drafts'").get()
  if (table === undefined) return
  const columns = new Set(database.prepare('PRAGMA table_info(session_drafts)').all().map((row) => row.name))
  if (!columns.has('request_id')) database.exec('ALTER TABLE session_drafts ADD COLUMN request_id TEXT')
}

function ensureRequirementRevisionColumns(database) {
  const hasTable = (name) => database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined
  if (!hasTable('requirement_revisions')) return
  const columns = new Set(database.prepare('PRAGMA table_info(requirement_revisions)').all().map((row) => row.name))
  if (!columns.has('decided_by')) database.exec('ALTER TABLE requirement_revisions ADD COLUMN decided_by TEXT')
  if (!columns.has('decision_basis')) database.exec('ALTER TABLE requirement_revisions ADD COLUMN decision_basis TEXT')
}

function ensureTaskSkillsColumn(database) {
  const hasTable = (name) => database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined
  const cols = (name) => new Set(database.prepare(`PRAGMA table_info(${name})`).all().map((row) => row.name))
  if (hasTable('tasks')) {
    const columns = cols('tasks')
    if (!columns.has('skills')) database.exec("ALTER TABLE tasks ADD COLUMN skills TEXT NOT NULL DEFAULT '[]'")
    if (!columns.has('decision_refs')) database.exec("ALTER TABLE tasks ADD COLUMN decision_refs TEXT NOT NULL DEFAULT '[]'")
    if (!columns.has('superseded_by')) database.exec("ALTER TABLE tasks ADD COLUMN superseded_by TEXT NOT NULL DEFAULT '[]'")
    if (!columns.has('superseded_reason')) database.exec('ALTER TABLE tasks ADD COLUMN superseded_reason TEXT')
    if (!columns.has('addresses_finding_ids')) database.exec("ALTER TABLE tasks ADD COLUMN addresses_finding_ids TEXT NOT NULL DEFAULT '[]'")
  }
  if (hasTable('plans')) {
    const columns = cols('plans')
    if (!columns.has('decisions')) database.exec("ALTER TABLE plans ADD COLUMN decisions TEXT NOT NULL DEFAULT '[]'")
  }
  if (hasTable('handoffs')) {
    const columns = cols('handoffs')
    if (!columns.has('blocked_reason')) database.exec('ALTER TABLE handoffs ADD COLUMN blocked_reason TEXT')
  }
  if (hasTable('requirements')) {
    const columns = cols('requirements')
    if (!columns.has('spec_version')) database.exec('ALTER TABLE requirements ADD COLUMN spec_version INTEGER NOT NULL DEFAULT 1')
  }
  if (hasTable('reviews')) {
    const columns = cols('reviews')
    if (!columns.has('spec_version')) database.exec('ALTER TABLE reviews ADD COLUMN spec_version INTEGER NOT NULL DEFAULT 1')
    if (!columns.has('dispatched_spec_version')) database.exec('ALTER TABLE reviews ADD COLUMN dispatched_spec_version INTEGER')
    if (!columns.has('resolved_finding_ids')) database.exec("ALTER TABLE reviews ADD COLUMN resolved_finding_ids TEXT NOT NULL DEFAULT '[]'")
    if (!columns.has('dismissed_findings')) database.exec("ALTER TABLE reviews ADD COLUMN dismissed_findings TEXT NOT NULL DEFAULT '[]'")
    if (!columns.has('normative_refs')) database.exec("ALTER TABLE reviews ADD COLUMN normative_refs TEXT NOT NULL DEFAULT '[]'")
    if (!columns.has('evidence_reuse_proofs')) database.exec("ALTER TABLE reviews ADD COLUMN evidence_reuse_proofs TEXT NOT NULL DEFAULT '[]'")
    if (!columns.has('critic_resolution')) database.exec('ALTER TABLE reviews ADD COLUMN critic_resolution TEXT')
    if (!columns.has('event_seq')) database.exec('ALTER TABLE reviews ADD COLUMN event_seq INTEGER')
    if (!columns.has('finalized_seq')) database.exec('ALTER TABLE reviews ADD COLUMN finalized_seq INTEGER')
  }
  if (hasTable('attempts')) {
    const columns = cols('attempts')
    if (!columns.has('started_seq')) database.exec('ALTER TABLE attempts ADD COLUMN started_seq INTEGER')
    if (!columns.has('ended_seq')) database.exec('ALTER TABLE attempts ADD COLUMN ended_seq INTEGER')
  }
  if (hasTable('snapshots')) {
    const columns = cols('snapshots')
    if (!columns.has('event_seq')) database.exec('ALTER TABLE snapshots ADD COLUMN event_seq INTEGER')
  }
  if (hasTable('evidence')) {
    const columns = cols('evidence')
    if (!columns.has('command_digest')) database.exec('ALTER TABLE evidence ADD COLUMN command_digest TEXT')
    if (!columns.has('env_digest')) database.exec('ALTER TABLE evidence ADD COLUMN env_digest TEXT')
    if (!columns.has('inputs_digest')) database.exec('ALTER TABLE evidence ADD COLUMN inputs_digest TEXT')
    if (!columns.has('spec_version')) database.exec('ALTER TABLE evidence ADD COLUMN spec_version INTEGER')
    if (!columns.has('normative_set_digest')) database.exec('ALTER TABLE evidence ADD COLUMN normative_set_digest TEXT')
    if (!columns.has('seal_version')) database.exec('ALTER TABLE evidence ADD COLUMN seal_version INTEGER')
    if (!columns.has('seal_installation_id')) database.exec('ALTER TABLE evidence ADD COLUMN seal_installation_id TEXT')
    if (!columns.has('seal_key_id')) database.exec('ALTER TABLE evidence ADD COLUMN seal_key_id TEXT')
    if (!columns.has('seal_payload_digest')) database.exec('ALTER TABLE evidence ADD COLUMN seal_payload_digest TEXT')
    if (!columns.has('seal_signature')) database.exec('ALTER TABLE evidence ADD COLUMN seal_signature TEXT')
    if (!columns.has('trust_state')) database.exec("ALTER TABLE evidence ADD COLUMN trust_state TEXT NOT NULL DEFAULT 'unverified_legacy'")
  }
  if (hasTable('project_events')) {
    const columns = cols('project_events')
    if (!columns.has('entity_type')) database.exec("ALTER TABLE project_events ADD COLUMN entity_type TEXT NOT NULL DEFAULT 'unknown'")
  }
  if (hasTable('attempt_contexts')) {
    const columns = cols('attempt_contexts')
    if (!columns.has('task_id')) database.exec("ALTER TABLE attempt_contexts ADD COLUMN task_id TEXT NOT NULL DEFAULT ''")
    if (!columns.has('requirement_id')) database.exec("ALTER TABLE attempt_contexts ADD COLUMN requirement_id TEXT NOT NULL DEFAULT ''")
  }
  if (hasTable('archive_manifests')) {
    const columns = cols('archive_manifests')
    if (!columns.has('spec_path')) database.exec("ALTER TABLE archive_manifests ADD COLUMN spec_path TEXT NOT NULL DEFAULT ''")
    if (!columns.has('archived_at')) database.exec('ALTER TABLE archive_manifests ADD COLUMN archived_at INTEGER NOT NULL DEFAULT 0')
    if (!columns.has('file_path')) database.exec("ALTER TABLE archive_manifests ADD COLUMN file_path TEXT NOT NULL DEFAULT ''")
    if (!columns.has('created_at')) database.exec('ALTER TABLE archive_manifests ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0')
    if (!columns.has('updated_at')) database.exec('ALTER TABLE archive_manifests ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0')
  }
}

function v3SchemaSql() {
  return `
    CREATE TABLE IF NOT EXISTS session_drafts (
      session_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      digest TEXT NOT NULL,
      workspace TEXT NOT NULL,
      workspace_source TEXT NOT NULL DEFAULT 'session_working_directory',
      payload TEXT NOT NULL,
      author_session_id TEXT NOT NULL,
      request_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, revision)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_session_drafts_request
      ON session_drafts(session_id, request_id) WHERE request_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS session_draft_heads (
      session_id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL,
      digest TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS start_operations (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      draft_revision INTEGER NOT NULL,
      draft_digest TEXT NOT NULL,
      state TEXT NOT NULL,
      stage TEXT NOT NULL,
      error_code TEXT NULL,
      project_id TEXT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (session_id, request_id)
    );
    CREATE TABLE IF NOT EXISTS workspace_leases (
      workspace_realpath TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      acquired_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_session
      ON projects(session_id) WHERE session_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS member_observations (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      member_id TEXT NOT NULL,
      session_id TEXT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('started','settled','failed','quiescent','unknown')),
      error_code TEXT NULL,
      stop_reason TEXT NULL,
      payload TEXT NOT NULL DEFAULT '{}',
      observed_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_member_observations_member
      ON member_observations(project_id, member_id, observed_at DESC);
    CREATE TABLE IF NOT EXISTS project_events (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL CHECK (seq >= 1),
      event_type TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      payload TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, seq)
    );
    CREATE TABLE IF NOT EXISTS attempt_contexts (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      attempt_id TEXT NOT NULL,
      task_id TEXT NOT NULL DEFAULT '',
      requirement_id TEXT NOT NULL DEFAULT '',
      spec_version INTEGER NOT NULL DEFAULT 1,
      normative_refs TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, attempt_id)
    );
    CREATE TABLE IF NOT EXISTS archive_manifests (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      requirement_id TEXT NOT NULL,
      snapshot_id TEXT NOT NULL,
      spec_version INTEGER NOT NULL DEFAULT 1,
      spec_path TEXT NOT NULL,
      file_path TEXT NOT NULL DEFAULT '',
      body_sha256 TEXT NOT NULL,
      full_sha256 TEXT NOT NULL,
      archived_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (project_id, requirement_id, snapshot_id, spec_version)
    );
    CREATE TABLE IF NOT EXISTS execution_activities (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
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
  `
}

function schemaSql(prefix = '') {
  const t = name => `${prefix}${name}`
  return `
    CREATE TABLE IF NOT EXISTS ${t('projects')} (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      workspace TEXT NOT NULL,
      goal TEXT NOT NULL,
      source_refs TEXT NOT NULL DEFAULT '[]',
      session_id TEXT,
      workspace_source TEXT NOT NULL DEFAULT 'configured',
      state TEXT NOT NULL CHECK (state IN ('ready','running','pausing','paused','stopping','stopped','resume_required','blocked')),
      revision INTEGER NOT NULL CHECK (revision >= 1),
      run_id TEXT,
      active_requirement_id TEXT,
      authorization TEXT NOT NULL DEFAULT '{}',
      settings TEXT NOT NULL DEFAULT '{}',
      run_started_at INTEGER,
      stop_reason TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ${t('requirements')} (
      project_id TEXT NOT NULL REFERENCES ${t('projects')}(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      title TEXT NOT NULL,
      source_refs TEXT NOT NULL DEFAULT '[]',
      acceptance_criteria TEXT NOT NULL DEFAULT '[]',
      dependencies TEXT NOT NULL DEFAULT '[]',
      state TEXT NOT NULL CHECK (state IN ('pending','active','awaiting_merge','completed','cancelled','blocked')),
      spec_version INTEGER NOT NULL DEFAULT 1,
      pr TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, id)
    );
    CREATE TABLE IF NOT EXISTS ${t('requirement_revisions')} (
      project_id TEXT NOT NULL REFERENCES ${t('projects')}(id) ON DELETE CASCADE,
      requirement_id TEXT NOT NULL,
      spec_version INTEGER NOT NULL CHECK (spec_version >= 1),
      title TEXT NOT NULL,
      source_refs TEXT NOT NULL DEFAULT '[]',
      acceptance_criteria TEXT NOT NULL DEFAULT '[]',
      reason TEXT,
      source_ref TEXT,
      diff TEXT,
      affected_task_ids TEXT NOT NULL DEFAULT '[]',
      invalidated_review_ids TEXT NOT NULL DEFAULT '[]',
      decided_by TEXT,
      decision_basis TEXT,
      changed_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, requirement_id, spec_version),
      FOREIGN KEY (project_id, requirement_id) REFERENCES ${t('requirements')}(project_id, id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS ${t('tasks')} (
      project_id TEXT NOT NULL,
      id TEXT NOT NULL,
      requirement_id TEXT NOT NULL,
      title TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('work','implementation','verification','review','critic','repair','integration')),
      state TEXT NOT NULL CHECK (state IN ('pending','dispatching','running','recovery_pending','completed','failed','cancelled','blocked')),
      in_scope TEXT NOT NULL DEFAULT '[]',
      skills TEXT NOT NULL DEFAULT '[]',
      decision_refs TEXT NOT NULL DEFAULT '[]',
      addresses_finding_ids TEXT NOT NULL DEFAULT '[]',
      acceptance_criteria TEXT NOT NULL DEFAULT '[]',
      verify_commands TEXT NOT NULL DEFAULT '[]',
      resources TEXT NOT NULL DEFAULT '[]',
      result TEXT,
      blockers TEXT NOT NULL DEFAULT '[]',
      preferred_member_id TEXT,
      subject_review_id TEXT,
      current_attempt_id TEXT,
      member_id TEXT,
      superseded_by TEXT NOT NULL DEFAULT '[]',
      superseded_reason TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, id),
      FOREIGN KEY (project_id, requirement_id) REFERENCES ${t('requirements')}(project_id, id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS ${t('task_dependencies')} (
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      depends_on_id TEXT NOT NULL,
      PRIMARY KEY (project_id, task_id, depends_on_id),
      FOREIGN KEY (project_id, task_id) REFERENCES ${t('tasks')}(project_id, id) ON DELETE CASCADE,
      FOREIGN KEY (project_id, depends_on_id) REFERENCES ${t('tasks')}(project_id, id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS ${t('attempts')} (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      session_id TEXT,
      run_id TEXT NOT NULL,
      generation INTEGER NOT NULL CHECK (generation >= 1),
      state TEXT NOT NULL CHECK (state IN ('reserved','active','stopping','recovery_pending','revoked','completed','failed')),
      restatement TEXT,
      host_message_id TEXT,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      quiescent_at INTEGER,
      started_seq INTEGER,
      ended_seq INTEGER,
      FOREIGN KEY (project_id, task_id) REFERENCES ${t('tasks')}(project_id, id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS ${t('plans')} (
      project_id TEXT NOT NULL REFERENCES ${t('projects')}(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      requirement_id TEXT NOT NULL,
      goal TEXT NOT NULL,
      steps TEXT NOT NULL DEFAULT '[]',
      decisions TEXT NOT NULL DEFAULT '[]',
      next_step_id TEXT,
      waiting TEXT NOT NULL DEFAULT '[]',
      revision INTEGER NOT NULL CHECK (revision >= 1),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, id)
    );
    CREATE TABLE IF NOT EXISTS ${t('members')} (
      project_id TEXT NOT NULL REFERENCES ${t('projects')}(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('captain','engineer','reviewer','critic')),
      session_id TEXT,
      model_route TEXT,
      activity TEXT NOT NULL CHECK (activity IN ('unknown','offline','idle','starting','running','stopping')),
      current_attempt_id TEXT,
      retired_at INTEGER,
      retire_state TEXT,
      continuous INTEGER NOT NULL DEFAULT 0,
      observed_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, id)
    );
    CREATE TABLE IF NOT EXISTS ${t('resource_locks')} (
      project_id TEXT NOT NULL,
      resource_key TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      path TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, resource_key)
    );
    CREATE TABLE IF NOT EXISTS ${t('messages')} (
      project_id TEXT NOT NULL REFERENCES ${t('projects')}(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      recipient_id TEXT NOT NULL,
      task_id TEXT,
      attempt_id TEXT,
      type TEXT NOT NULL CHECK (type IN ('guidance','replaceable-status','decision','evidence','stop')),
      body TEXT NOT NULL,
      batch_id TEXT,
      state TEXT NOT NULL CHECK (state IN ('queued','reserved','accepted','handled','rejected')),
      idempotency_key TEXT,
      host_message_id TEXT,
      rejection_code TEXT,
      superseded_by TEXT,
      created_at INTEGER NOT NULL,
      handled_at INTEGER,
      PRIMARY KEY (project_id, id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ${t('idx_messages_idempotency')}
      ON ${t('messages')}(project_id, sender_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS ${t('idx_messages_queue')}
      ON ${t('messages')}(project_id, recipient_id, state, created_at);
    CREATE TABLE IF NOT EXISTS ${t('message_batches')} (
      project_id TEXT NOT NULL REFERENCES ${t('projects')}(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      recipient_id TEXT NOT NULL,
      attempt_id TEXT,
      priority TEXT NOT NULL CHECK (priority IN ('normal','stop')),
      state TEXT NOT NULL CHECK (state IN ('reserved','accepted','handled','rejected')),
      message_ids TEXT NOT NULL DEFAULT '[]',
      byte_size INTEGER NOT NULL,
      uncertain INTEGER NOT NULL DEFAULT 0,
      host_message_id TEXT,
      created_at INTEGER NOT NULL,
      accepted_at INTEGER,
      handled_at INTEGER,
      PRIMARY KEY (project_id, id)
    );
    CREATE TABLE IF NOT EXISTS ${t('handoffs')} (
      project_id TEXT NOT NULL REFERENCES ${t('projects')}(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('captain_assignment','engineering_review','reassignment')),
      from_attempt_id TEXT,
      to_task_id TEXT NOT NULL,
      to_attempt_id TEXT,
      package TEXT NOT NULL DEFAULT '{}',
      state TEXT NOT NULL CHECK (state IN ('sent','received','handled')),
      blocked_reason TEXT,
      sent_at INTEGER NOT NULL,
      received_at INTEGER,
      handled_at INTEGER,
      PRIMARY KEY (project_id, id)
    );
    CREATE TABLE IF NOT EXISTS ${t('reviews')} (
      project_id TEXT NOT NULL REFERENCES ${t('projects')}(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      requirement_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      reviewer_id TEXT NOT NULL,
      reviewer_session_id TEXT,
      snapshot_id TEXT NOT NULL,
      spec_version INTEGER NOT NULL DEFAULT 1,
      dispatched_spec_version INTEGER,
      criteria TEXT NOT NULL DEFAULT '[]',
      findings TEXT NOT NULL DEFAULT '[]',
      resolved_finding_ids TEXT NOT NULL DEFAULT '[]',
      dismissed_findings TEXT NOT NULL DEFAULT '[]',
      normative_refs TEXT NOT NULL DEFAULT '[]',
      evidence_reuse_proofs TEXT NOT NULL DEFAULT '[]',
      evidence_ids TEXT NOT NULL DEFAULT '[]',
      state TEXT NOT NULL CHECK (state IN ('draft','critic_pending','ready_for_verdict','final')),
      critic_reasons TEXT NOT NULL DEFAULT '[]',
      critic TEXT,
      critic_resolution TEXT,
      verdict TEXT,
      reason TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      finalized_at INTEGER,
      event_seq INTEGER,
      finalized_seq INTEGER,
      PRIMARY KEY (project_id, id)
    );
    CREATE TABLE IF NOT EXISTS ${t('evidence')} (
      project_id TEXT NOT NULL REFERENCES ${t('projects')}(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      session_id TEXT,
      snapshot_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('host_tool','host_runtime','user_attestation')),
      tool_call_id TEXT,
      host_event_seq INTEGER,
      command_id TEXT,
      command_digest TEXT,
      env_digest TEXT,
      inputs_digest TEXT,
      spec_version INTEGER,
      normative_set_digest TEXT,
      started_at INTEGER,
      ended_at INTEGER,
      exit_code INTEGER,
      artifact_refs TEXT NOT NULL DEFAULT '[]',
      content_digest TEXT,
      status TEXT NOT NULL CHECK (status IN ('passed','failed','not_run','unknown')),
      seal_version INTEGER,
      seal_installation_id TEXT,
      seal_key_id TEXT,
      seal_payload_digest TEXT,
      seal_signature TEXT,
      trust_state TEXT NOT NULL DEFAULT 'unverified_legacy',
      created_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, id)
    );
    CREATE TABLE IF NOT EXISTS ${t('snapshots')} (
      project_id TEXT NOT NULL REFERENCES ${t('projects')}(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      requirement_id TEXT NOT NULL,
      repository_root TEXT NOT NULL,
      head_commit TEXT,
      base_commit TEXT,
      tree_digest TEXT NOT NULL,
      dirty_digest TEXT NOT NULL,
      captured_at INTEGER NOT NULL,
      event_seq INTEGER,
      PRIMARY KEY (project_id, id)
    );
    CREATE TABLE IF NOT EXISTS ${t('workspace_audits')} (
      project_id TEXT NOT NULL REFERENCES ${t('projects')}(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      requirement_id TEXT NOT NULL,
      snapshot_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('passed','blocked')),
      reason TEXT,
      diff_paths TEXT NOT NULL DEFAULT '[]',
      expected_paths TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, id)
    );
    CREATE TABLE IF NOT EXISTS ${t('failures')} (
      project_id TEXT NOT NULL REFERENCES ${t('projects')}(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      code TEXT NOT NULL,
      summary TEXT NOT NULL,
      evidence_ids TEXT NOT NULL DEFAULT '[]',
      uncertain INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, id)
    );
    CREATE TABLE IF NOT EXISTS ${t('improvements')} (
      project_id TEXT NOT NULL REFERENCES ${t('projects')}(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      failure_ids TEXT NOT NULL DEFAULT '[]',
      text TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('proposed')),
      created_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, id)
    );
    CREATE TABLE IF NOT EXISTS ${t('outbox')} (
      project_id TEXT NOT NULL REFERENCES ${t('projects')}(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      kind TEXT NOT NULL,
      attempt_id TEXT,
      payload TEXT NOT NULL DEFAULT '{}',
      state TEXT NOT NULL CHECK (state IN ('reserved','running','permission_blocked','uncertain','completed','failed')),
      host_message_id TEXT,
      error_code TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, id)
    );
    CREATE TABLE IF NOT EXISTS ${t('controls')} (
      project_id TEXT NOT NULL REFERENCES ${t('projects')}(id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('pause','stop','resume')),
      reason TEXT,
      state TEXT NOT NULL CHECK (state IN ('requested','settled','failed','unknown')),
      error_code TEXT,
      requested_at INTEGER NOT NULL,
      settled_at INTEGER,
      PRIMARY KEY (project_id, id)
    );
    CREATE TABLE IF NOT EXISTS ${t('requests')} (
      project_id TEXT NOT NULL REFERENCES ${t('projects')}(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL,
      actor_key TEXT NOT NULL,
      type TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      response TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, request_id, actor_key)
    );
    ${prefix === '' ? v3SchemaSql() : ''}
  `
}

function acquireServiceLock(resolvedPath) {
  if (activeLedgerPaths.has(resolvedPath)) {
    throw new LedgerError('LEDGER_BUSY', 'another service instance in this process already owns the ledger')
  }
  const lockPath = `${resolvedPath}.lock`
  const instanceId = randomUUID()
  const payload = JSON.stringify({ pid: process.pid, instanceId, startedAt: Date.now(), path: resolvedPath })

  const tryCreate = () => {
    let fd
    try {
      fd = openSync(lockPath, 'wx')
      writeFileSync(fd, payload, 'utf8')
      return true
    } catch (error) {
      if (error.code === 'EEXIST') return false
      throw new LedgerError('LEDGER_LOCK_FAILED', `cannot create the single-writer lock (${error.code ?? 'unknown'})`)
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }

  if (!tryCreate()) {
    let owner
    try {
      owner = JSON.parse(readFileSync(lockPath, 'utf8'))
    } catch {
      throw new LedgerError('OWNER_UNVERIFIED', 'the existing service lock is unreadable; a human must verify the previous owner')
    }
    if (!isPlainObject(owner) || !Number.isSafeInteger(owner.pid) || typeof owner.instanceId !== 'string') {
      throw new LedgerError('OWNER_UNVERIFIED', 'the existing service lock has an unrecognised owner')
    }
    if (owner.pid === process.pid) {
      throw new LedgerError('LEDGER_BUSY', 'this process already holds the ledger lock')
    }
    let alive = true
    try {
      process.kill(owner.pid, 0)
    } catch (error) {
      if (error.code === 'ESRCH') alive = false
      else throw new LedgerError('OWNER_UNVERIFIED', 'cannot verify whether the lock owner process is alive')
    }
    if (alive) throw new LedgerError('LEDGER_BUSY', 'another live process holds the ledger lock')
    // The OS confirmed the owner is gone. Only take over if the lock identity did not change meanwhile.
    let current
    try {
      current = JSON.parse(readFileSync(lockPath, 'utf8'))
    } catch {
      throw new LedgerError('OWNER_UNVERIFIED', 'the stale lock changed while being verified')
    }
    if (current?.pid !== owner.pid || current?.instanceId !== owner.instanceId) {
      throw new LedgerError('OWNER_UNVERIFIED', 'the stale lock changed while being verified')
    }
    try {
      unlinkSync(lockPath)
    } catch {
      throw new LedgerError('OWNER_UNVERIFIED', 'the stale lock cannot be removed safely')
    }
    if (!tryCreate()) throw new LedgerError('LEDGER_BUSY', 'another process acquired the ledger lock first')
  }

  activeLedgerPaths.add(resolvedPath)
  let released = false
  return {
    path: lockPath,
    instanceId,
    release() {
      if (released) return
      released = true
      try {
        const current = JSON.parse(readFileSync(lockPath, 'utf8'))
        if (current?.instanceId === instanceId) unlinkSync(lockPath)
      } catch {
        // A missing or replaced lock is not silently deleted; the next open reports its owner state.
      }
      activeLedgerPaths.delete(resolvedPath)
    },
  }
}

function migrateV1ToV2(database, resolvedPath, now) {
  const backupPath = `${resolvedPath}.schema-v1-${now()}.bak`
  try {
    mkdirSync(dirname(backupPath), { recursive: true })
    database.exec(`VACUUM INTO '${backupPath.replaceAll("'", "''")}'`)
  } catch {
    throw new LedgerError('MIGRATION_BACKUP_FAILED', 'could not create the pre-migration backup; the database was not changed')
  }
  database.exec('PRAGMA foreign_keys = OFF')
  try {
    database.exec('BEGIN IMMEDIATE')
    database.exec(schemaSql('new_'))
    database.exec(`
      INSERT INTO new_projects (
        id, name, workspace, goal, source_refs, state, revision, run_id, active_requirement_id,
        authorization, settings, run_started_at, stop_reason, created_at, updated_at
      )
      SELECT id, name, workspace, goal, '[]', state, revision, run_id, active_requirement_id,
        '{}', '{}', created_at, NULL, created_at, updated_at FROM projects;
      INSERT INTO new_requirements (project_id, id, title, source_refs, acceptance_criteria, dependencies, state, pr, updated_at)
      SELECT r.project_id, r.id, r.title, '[]', '[]', '[]', r.state, NULL, p.created_at
      FROM requirements r JOIN projects p ON p.id = r.project_id;
      INSERT INTO new_tasks (
        project_id, id, requirement_id, title, kind, state, in_scope, acceptance_criteria, verify_commands,
        resources, result, blockers, preferred_member_id, subject_review_id, current_attempt_id, member_id,
        created_at, updated_at
      )
      SELECT t.project_id, t.id, t.requirement_id, t.title, t.kind, t.state, '[]', '[]', '[]', '[]', NULL, '[]',
        NULL, NULL, t.current_attempt_id, t.member_id, p.created_at, p.created_at
      FROM tasks t JOIN projects p ON p.id = t.project_id;
      INSERT INTO new_task_dependencies (project_id, task_id, depends_on_id)
      SELECT project_id, task_id, depends_on_id FROM task_dependencies;
      INSERT INTO new_attempts (
        id, project_id, task_id, member_id, session_id, run_id, generation, state, restatement,
        host_message_id, started_at, ended_at, quiescent_at
      )
      SELECT id, project_id, task_id, member_id, NULL, run_id, 1, state, NULL, NULL, started_at, ended_at, NULL
      FROM attempts;
    `)
    database.exec(`
      DROP TABLE attempts;
      DROP TABLE task_dependencies;
      DROP TABLE tasks;
      DROP TABLE requirements;
      DROP TABLE projects;
      ALTER TABLE new_projects RENAME TO projects;
      ALTER TABLE new_requirements RENAME TO requirements;
      ALTER TABLE new_tasks RENAME TO tasks;
      ALTER TABLE new_task_dependencies RENAME TO task_dependencies;
      ALTER TABLE new_attempts RENAME TO attempts;
      PRAGMA user_version = 2;
    `)
    const problems = database.prepare('PRAGMA foreign_key_check').all()
    if (problems.length > 0) throw new LedgerError('MIGRATION_FAILED', 'migrated rows violate foreign keys; rolled back')
    database.exec('COMMIT')
  } catch (error) {
    try { database.exec('ROLLBACK') } catch { /* the original error is more useful */ }
    database.exec('PRAGMA foreign_keys = ON')
    if (error instanceof LedgerError) throw error
    throw new LedgerError('MIGRATION_FAILED', 'schema migration failed and was rolled back; the pre-migration backup is retained')
  }
  database.exec('PRAGMA foreign_keys = ON')
}

function migrateV2ToV3(database, resolvedPath, now) {
  let backupPath = null
  if (resolvedPath !== ':memory:') {
    backupPath = `${resolvedPath}.v2-backup-${now()}.sqlite`
    try {
      mkdirSync(dirname(backupPath), { recursive: true })
      database.exec(`VACUUM INTO '${backupPath.replaceAll("'", "''")}'`)
    } catch {
      throw new LedgerError('MIGRATION_BACKUP_FAILED', 'could not create the pre-v3 backup; the database was not changed')
    }
  }
  database.exec('BEGIN IMMEDIATE')
  try {
    const hasMembers = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'members'").get() !== undefined
    if (!hasMembers) database.exec(schemaSql())
    const columns = new Set(database.prepare('PRAGMA table_info(projects)').all().map((row) => row.name))
    if (!columns.has('session_id')) database.exec('ALTER TABLE projects ADD COLUMN session_id TEXT NULL')
    if (!columns.has('workspace_source')) database.exec("ALTER TABLE projects ADD COLUMN workspace_source TEXT NOT NULL DEFAULT 'configured'")
    const memberColumns = new Set(database.prepare('PRAGMA table_info(members)').all().map((row) => row.name))
    if (!memberColumns.has('retired_at')) database.exec('ALTER TABLE members ADD COLUMN retired_at INTEGER NULL')
    if (!memberColumns.has('retire_state')) database.exec('ALTER TABLE members ADD COLUMN retire_state TEXT NULL')
    if (!memberColumns.has('continuous')) database.exec('ALTER TABLE members ADD COLUMN continuous INTEGER NOT NULL DEFAULT 0')
    database.exec(v3SchemaSql())
    const problems = database.prepare('PRAGMA foreign_key_check').all()
    if (problems.length > 0) throw new LedgerError('MIGRATION_FAILED', 'migrated rows violate foreign keys; rolled back')
    database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    database.exec('COMMIT')
  } catch (error) {
    try { database.exec('ROLLBACK') } catch { /* the original error wins */ }
    if (error instanceof LedgerError) throw error
    const failure = new LedgerError('MIGRATION_FAILED', 'schema v3 migration failed and was rolled back; the pre-migration backup is retained')
    failure.cause = error
    throw failure
  }
  return backupPath
}

function initialiseSchema(database, resolvedPath, now) {
  let version
  try {
    version = Number(database.prepare('PRAGMA user_version').get()?.user_version ?? 0)
  } catch {
    throw new LedgerError('LEDGER_CORRUPT', 'the ledger database is not readable; it was preserved for manual recovery')
  }
  if (version > SCHEMA_VERSION) {
    throw new LedgerError('SCHEMA_UNSUPPORTED', `ledger schema version ${version} is newer than this plugin supports`)
  }
  const hasProjects = database.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'projects'",
  ).get() !== undefined
  if (version === 0 && hasProjects) {
    migrateV1ToV2(database, resolvedPath, now)
    version = 2
  }
  if (version === 2) {
    migrateV2ToV3(database, resolvedPath, now)
  }
  ensureSessionDraftRequestColumn(database)
  ensureTaskSkillsColumn(database)
  ensureRequirementRevisionColumns(database)
  database.exec(schemaSql())
  database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
}

/**
 * Opens the single-writer project ledger.
 *
 * `options` (all optional) supports `now` (clock injection for tests) and
 * `backupDirectory`. Every cold open is a recovery boundary: active work is
 * fenced as recovery_pending and the project becomes resume_required until the
 * real user resumes it. The service lock is an exclusive lock file next to the
 * database; :memory: databases are independent test instances.
 */
export function openLedger(path, options = {}) {
  if (typeof path !== 'string' || path.length === 0) {
    throw new LedgerError('INVALID_INPUT', 'ledger path is required')
  }
  const now = typeof options.now === 'function' ? options.now : Date.now
  const inMemory = path === ':memory:'
  const resolvedPath = inMemory ? ':memory:' : resolve(path)
  const lock = inMemory ? null : acquireServiceLock(resolvedPath)
  let database
  try {
    database = new DatabaseSync(resolvedPath)
    database.exec('PRAGMA busy_timeout = 5000')
    database.exec('PRAGMA foreign_keys = ON')
    if (!inMemory) database.exec('PRAGMA journal_mode = WAL')
    initialiseSchema(database, resolvedPath, now)
    database.exec(`CREATE TABLE IF NOT EXISTS snapshot_inputs (
      project_id TEXT NOT NULL, snapshot_id TEXT NOT NULL, manifest TEXT NOT NULL,
      PRIMARY KEY(project_id, snapshot_id),
      FOREIGN KEY(project_id, snapshot_id) REFERENCES snapshots(project_id, id)
    )`)
    // Cold boundary: a fresh service instance never inherits the right to run
    // previously active work.
    database.exec('BEGIN IMMEDIATE')
    try {
      database.exec(`
        UPDATE attempts SET state = 'recovery_pending'
          WHERE state IN ('reserved','active','stopping')
          AND project_id IN (SELECT id FROM projects WHERE state IN ('running','pausing','stopping'));
        UPDATE tasks SET state = 'recovery_pending'
          WHERE state IN ('running','dispatching')
          AND project_id IN (SELECT id FROM projects WHERE state IN ('running','pausing','stopping'));
        UPDATE members SET activity = 'unknown', current_attempt_id = NULL
          WHERE activity IN ('starting','running','stopping')
          AND project_id IN (SELECT id FROM projects WHERE state IN ('running','pausing','stopping'));
      `)
      database.prepare(`
        UPDATE projects SET state = 'resume_required', run_id = NULL,
          revision = revision + 1, updated_at = ? WHERE state IN ('running','pausing','stopping')
      `).run(now())
      database.exec('COMMIT')
    } catch (error) {
      database.exec('ROLLBACK')
      throw error
    }
  } catch (error) {
    try { database?.close() } catch { /* preserve the original failure */ }
    lock?.release()
    if (error instanceof LedgerError) throw error
    throw new LedgerError('LEDGER_CORRUPT', 'the ledger database cannot be opened; it was preserved for manual recovery')
  }

  let closed = false
  let evidenceAccessVerifier = null

  function ensureOpen() {
    if (closed) throw new LedgerError('LEDGER_CLOSED', 'ledger is closed')
  }

  function transaction(operation) {
    ensureOpen()
    database.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      database.exec('COMMIT')
      return result
    } catch (error) {
      try { database.exec('ROLLBACK') } catch { /* the original error wins */ }
      throw error
    }
  }

  function getProject(id) {
    ensureOpen()
    return projectFromRow(database.prepare('SELECT * FROM projects WHERE id = ?').get(requireId(id)))
  }

  function requireProject(id) {
    const project = getProject(id)
    if (project === undefined) throw new LedgerError('PROJECT_NOT_FOUND', 'project does not exist')
    return project
  }

  function requireProjectRevision(project, expectedRevision) {
    requireRevision(expectedRevision)
    if (project.revision !== expectedRevision) {
      throw new LedgerError('REVISION_CONFLICT', 'project changed; reload before editing')
    }
  }

  function bumpRevision(project) {
    const result = database.prepare('UPDATE projects SET revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?')
      .run(now(), project.id, project.revision)
    if (result.changes !== 1) throw new LedgerError('REVISION_CONFLICT', 'project changed; reload before editing')
    return requireProject(project.id)
  }

  function requireRequirement(projectId, requirementId) {
    const row = database.prepare('SELECT * FROM requirements WHERE project_id = ? AND id = ?')
      .get(requireId(projectId), requireId(requirementId))
    if (row === undefined) throw new LedgerError('REQUIREMENT_NOT_FOUND', 'requirement does not exist')
    return requirementFromRow(row)
  }

  function requireTask(projectId, taskId) {
    const row = database.prepare('SELECT * FROM tasks WHERE project_id = ? AND id = ?')
      .get(requireId(projectId), requireId(taskId))
    if (row === undefined) throw new LedgerError('TASK_NOT_FOUND', 'task does not exist')
    return taskFromRow(row)
  }

  function requireAttempt(projectId, attemptId) {
    const row = database.prepare('SELECT * FROM attempts WHERE project_id = ? AND id = ?')
      .get(requireId(projectId), requireId(attemptId))
    if (row === undefined) throw new LedgerError('ATTEMPT_NOT_FOUND', 'attempt does not exist')
    return attemptFromRow(row)
  }

  function requireMember(projectId, memberId) {
    const row = database.prepare('SELECT * FROM members WHERE project_id = ? AND id = ?')
      .get(requireId(projectId), requireId(memberId))
    return memberFromRow(row)
  }

  function settingsOf(project) {
    return project.settings && typeof project.settings === 'object' ? project.settings : cloneSettings()
  }

  function dependenciesOfTask(projectId, taskId) {
    return database.prepare(`
      SELECT t.* FROM tasks t JOIN task_dependencies d
        ON d.project_id = t.project_id AND d.depends_on_id = t.id
      WHERE d.project_id = ? AND d.task_id = ? ORDER BY t.rowid
    `).all(projectId, taskId).map(taskFromRow)
  }

  function assertNoTaskCycle(projectId, taskId, dependencies) {
    const seen = new Set()
    const stack = [...dependencies]
    while (stack.length > 0) {
      const current = stack.pop()
      if (current === taskId) throw new LedgerError('INVALID_INPUT', 'task dependencies would form a cycle')
      if (seen.has(current)) continue
      seen.add(current)
      const rows = database.prepare('SELECT depends_on_id FROM task_dependencies WHERE project_id = ? AND task_id = ?')
        .all(projectId, current)
      for (const row of rows) stack.push(row.depends_on_id)
    }
  }

  function assertNoRequirementCycle(projectId, requirementId, dependencies) {
    const seen = new Set()
    const stack = dependencies.map(dependency => dependency.requirementId)
    while (stack.length > 0) {
      const current = stack.pop()
      if (current === requirementId) throw new LedgerError('INVALID_INPUT', 'requirement dependencies would form a cycle')
      if (seen.has(current)) continue
      seen.add(current)
      const row = database.prepare('SELECT dependencies FROM requirements WHERE project_id = ? AND id = ?')
        .get(projectId, current)
      const parsed = row === undefined ? [] : parseJson(row.dependencies, [])
      for (const dependency of parsed) stack.push(dependency.requirementId)
    }
  }

  function hasUnsettledWork(projectId) {
    return Boolean(database.prepare('SELECT 1 FROM attempts WHERE project_id = ? AND quiescent_at IS NULL LIMIT 1').get(projectId))
      || Boolean(database.prepare("SELECT 1 FROM execution_activities WHERE project_id = ? AND state = 'running' LIMIT 1").get(projectId))
  }

  function freezeSessionWork(project) {
    if (!project.sessionId) return
    database.prepare(`UPDATE attempts SET state = 'recovery_pending'
      WHERE project_id = ? AND state IN ('reserved','active')`).run(project.id)
    database.prepare(`UPDATE tasks SET state = 'recovery_pending'
      WHERE project_id = ? AND state IN ('running','dispatching')`).run(project.id)
  }

  // Caller holds the same write transaction as the project state transition.
  function claimSessionWorkspace(workspace, sessionId, projectId, timestamp) {
    const lease = database.prepare('SELECT * FROM workspace_leases WHERE workspace_realpath = ?').get(workspace)
    if (lease && (lease.session_id !== sessionId || lease.project_id !== projectId)) {
      throw new LedgerError('SESSION_DIRECTORY_BUSY', 'another project owns this workspace')
    }
    // A stopping team may already have released its lease before host settlement.
    const active = database.prepare(`
      SELECT p.id FROM projects p WHERE p.workspace = ? AND (p.id <> ? OR p.session_id IS NOT ?)
        AND (p.state IN ('running','pausing','paused','resume_required','stopping')
          OR EXISTS (SELECT 1 FROM attempts a WHERE a.project_id = p.id AND a.quiescent_at IS NULL))
      LIMIT 1
    `).get(workspace, projectId, sessionId)
    if (active) throw new LedgerError('SESSION_DIRECTORY_BUSY', 'another active team already owns this workspace')
    if (!lease) {
      database.prepare('INSERT INTO workspace_leases (workspace_realpath, session_id, project_id, acquired_at) VALUES (?, ?, ?, ?)')
        .run(workspace, sessionId, projectId, timestamp)
    }
  }

  function canonicalWorkspace(workspace) {
    if (typeof workspace !== 'string' || !isAbsolute(workspace)) {
      throw new LedgerError('INVALID_INPUT', 'workspace must be an absolute path')
    }
    const resolved = resolve(workspace)
    try {
      if (!statSync(resolved).isDirectory()) throw new LedgerError('INVALID_INPUT', 'workspace must be an existing directory')
      return realpathSync.native(resolved)
    } catch (error) {
      if (error instanceof LedgerError) throw error
      throw new LedgerError('INVALID_INPUT', 'workspace must be an existing directory')
    }
  }

  function sanitizeResourceKey(project, key) {
    const raw = String(key ?? '')
    if (!raw.startsWith('file:')) return raw
    let p = raw.slice(5)
    try {
      const root = resolve(project.workspace)
      const normP = process.platform === 'win32' ? p.toLowerCase() : p
      const normRoot = process.platform === 'win32' ? root.toLowerCase() : root
      if (normP === normRoot || normP.startsWith(`${normRoot}${sep}`)) {
        p = p.slice(root.length).replace(/^[\\/]+/u, '')
      }
    } catch { /* keep basename fallback */ }
    p = p.replaceAll('\\', '/')
    // Never leak absolute host paths in error responses.
    if (/^[A-Za-z]:\//u.test(p) || p.startsWith('/')) p = p.split('/').slice(-1)[0]
    return `file:${p}`
  }

  function resourceKeysForTask(project, task) {
    const root = project.workspace
    const fold = process.platform === 'win32' ? value => value.toLowerCase() : value => value
    const foldedRoot = fold(root)
    const keys = []
    for (const relativePath of task.inScope) {
      const canonical = fileKey(root, relativePath)
      if (canonical !== foldedRoot && !canonical.startsWith(foldedRoot + fold(sep))) {
        throw new LedgerError('INVALID_INPUT', 'inScope path escapes the project workspace')
      }
      keys.push({ key: `file:${canonical}`, kind: 'file', path: relativePath })
    }
    for (const resource of task.resources) {
      keys.push({ key: `resource:${resource}`, kind: 'resource', path: null })
    }
    return keys
  }

  function budgetUsage(project, requirementId) {
    const attempts = database.prepare(`
      SELECT COUNT(*) AS count FROM attempts a JOIN tasks t
        ON t.project_id = a.project_id AND t.id = a.task_id
      WHERE a.project_id = ? AND t.requirement_id = ?
    `).get(project.id, requirementId)?.count ?? 0
    const since = project.runStartedAt ?? project.createdAt
    return {
      attempts,
      maxAttempts: settingsOf(project).budget.maxAttemptsPerRequirement,
      wallTimeMs: Math.max(0, now() - since),
      maxWallTimeMs: settingsOf(project).budget.maxWallTimeMs,
    }
  }

  /**
   * Shared dispatch gate used by startTask, reserveDispatch and explainDispatch.
   * Ordering follows the frozen contract: running gate, task state, dependencies,
   * requirement dependency/occupancy, member ownership, budget, file/resource locks.
   */
  function evaluateDispatch(project, task, memberId) {
    if (project.state === 'resume_required') {
      throw dispatchBlocker('RESUME_REQUIRED', 'the real user must resume this project after a host restart')
    }
    if (project.state !== 'running' || !project.runId) {
      throw dispatchBlocker('NOT_RUNNING', 'project is not running')
    }
    if (task.state !== 'pending') throw dispatchBlocker('INVALID_STATE', 'task is not pending')

    const dependencies = dependenciesOfTask(project.id, task.id)
    const isDepSatisfied = (dep, visiting = new Set()) => {
      if (dep.state === 'completed') return true
      if (dep.state !== 'cancelled' || !Array.isArray(dep.supersededBy) || dep.supersededBy.length === 0) return false
      if (visiting.has(dep.id)) return false
      visiting.add(dep.id)
      return dep.supersededBy.every((repId) => {
        const rep = taskFromRow(database.prepare('SELECT * FROM tasks WHERE project_id = ? AND id = ?').get(project.id, repId))
        return rep !== undefined && rep.requirementId === dep.requirementId && isDepSatisfied(rep, new Set(visiting))
      })
    }
    const unmet = dependencies.filter(dependency => !isDepSatisfied(dependency))
    if (unmet.length > 0) {
      throw dispatchBlocker('DEPENDENCY_BLOCKED', 'task dependencies are not completed', {
        dependencyIds: unmet.map(dependency => dependency.id),
      })
    }

    const requirement = requireRequirement(project.id, task.requirementId)
    if (!['pending', 'active'].includes(requirement.state)) {
      throw dispatchBlocker('INVALID_STATE', 'requirement is not available for work', { requirementId: requirement.id })
    }
    for (const dependency of requirement.dependencies) {
      const target = database.prepare('SELECT state FROM requirements WHERE project_id = ? AND id = ?')
        .get(project.id, dependency.requirementId)
      const satisfied = dependency.condition === 'merged'
        ? target?.state === 'completed'
        : target?.state === 'completed'
      if (!satisfied) {
        throw dispatchBlocker('REQUIREMENT_DEPENDENCY_BLOCKED', 'requirement dependency is not satisfied', {
          dependencyIds: [dependency.requirementId],
        })
      }
    }

    if (project.activeRequirementId && project.activeRequirementId !== task.requirementId) {
      const active = database.prepare('SELECT state FROM requirements WHERE project_id = ? AND id = ?')
        .get(project.id, project.activeRequirementId)
      if (active && ['pending', 'active'].includes(active.state)) {
        throw dispatchBlocker('REQUIREMENT_BUSY', 'another business requirement is currently active', {
          requirementId: project.activeRequirementId,
        })
      }
    }

    // S02-02 / S03-02: pending business decisions block ONLY tasks that reference them;
    // independent tasks without decisionRefs stay dispatchable in parallel.
    const decisionRefs = Array.isArray(task.decisionRefs) ? task.decisionRefs : []
    if (decisionRefs.length > 0) {
      const { decisions } = latestPlanDecisionRecord(database, project.id, task.requirementId)
      const missingDecisions = decisionRefs.filter((ref) => !decisions.some((d) => d?.id === ref))
      if (missingDecisions.length > 0) {
        throw dispatchBlocker('DECISION_PENDING', `task '${task.id}' references unknown decision(s): ${missingDecisions.join(', ')}`, {
          taskId: task.id,
          decisionIds: missingDecisions,
        })
      }
      const pendingDecisions = decisionRefs
        .map((ref) => decisions.find((d) => d?.id === ref))
        .filter((d) => d?.status === 'pending')
      if (pendingDecisions.length > 0) {
        throw dispatchBlocker(
          'DECISION_PENDING',
          `task '${task.id}' waits for pending business decision(s): ${pendingDecisions.map((d) => `${d.id} (${d.question})`).join('; ')}`,
          {
            taskId: task.id,
            decisionIds: pendingDecisions.map((d) => d.id),
            questions: pendingDecisions.map((d) => d.question ?? ''),
            affectedTaskIds: [...new Set(pendingDecisions.flatMap((d) => (
              Array.isArray(d.affectedTaskIds) && d.affectedTaskIds.length > 0 ? d.affectedTaskIds : [task.id]
            )))],
            recoveryCondition: 'record the business decision answer, decidedBy, and decisionBasis before dispatch',
          },
        )
      }
    }

    let member
    if (memberId !== undefined && memberId !== null) {
      member = requireMember(project.id, memberId)
      const open = database.prepare(`
        SELECT id FROM attempts WHERE project_id = ? AND member_id = ? AND state IN ('reserved','active','stopping','recovery_pending')
        LIMIT 1
      `).get(project.id, memberId)
      if (member === undefined) {
        // Legacy/internal startTask keeps accepting an unregistered member key, but
        // the member-occupancy gate still applies. Production dispatch goes through
        // reserveDispatch, which requires a registered host member.
        if (open !== undefined) throw dispatchBlocker('MEMBER_BUSY', 'member already owns unfinished work')
      } else {
        const expectedRole = ROLE_FOR_TASK_KIND[task.kind]
        if (member.role !== expectedRole) {
          throw dispatchBlocker('MEMBER_ROLE_MISMATCH', `task kind ${task.kind} requires the ${expectedRole} role`)
        }
        if (open !== undefined) throw dispatchBlocker('MEMBER_BUSY', 'member already owns unfinished work', { memberId: member.id })
        if (['offline', 'running', 'stopping'].includes(member.activity)) {
          throw dispatchBlocker('MEMBER_BUSY', 'member is not idle', { memberId: member.id })
        }
      }
    }

    const usage = budgetUsage(project, task.requirementId)
    if (usage.wallTimeMs > usage.maxWallTimeMs) {
      throw dispatchBlocker('BUDGET_EXHAUSTED', 'project wall-time budget is exhausted', { limit: 'maxWallTimeMs' })
    }
    if (usage.attempts >= usage.maxAttempts) {
      throw dispatchBlocker('BUDGET_EXHAUSTED', 'requirement attempt budget is exhausted', { limit: 'maxAttemptsPerRequirement' })
    }

    const resourceKeys = resourceKeysForTask(project, task)
    const existingLocks = database.prepare(`
      SELECT resource_key, attempt_id, task_id FROM resource_locks WHERE project_id = ?
    `).all(project.id)
    for (const resource of resourceKeys) {
      const conflict = existingLocks.find((lock) => (
        resource.kind === 'file'
          ? fileKeysOverlap(lock.resource_key, resource.key)
          : lock.resource_key === resource.key
      ))
      if (conflict !== undefined) {
        const occupantAttempt = database.prepare('SELECT id, task_id, member_id, generation, state FROM attempts WHERE id = ?')
          .get(conflict.attempt_id)
        const occupantTask = database.prepare('SELECT id, title, state FROM tasks WHERE project_id = ? AND id = ?')
          .get(project.id, conflict.task_id)
        throw dispatchBlocker(resource.kind === 'file' ? 'FILE_BUSY' : 'RESOURCE_BUSY', 'resource has a single writer', {
          resourceKey: sanitizeResourceKey(project, resource.key),
          conflictingResourceKey: sanitizeResourceKey(project, conflict.resource_key),
          occupant: {
            attemptId: conflict.attempt_id,
            attemptState: occupantAttempt?.state ?? null,
            generation: occupantAttempt?.generation ?? null,
            taskId: conflict.task_id,
            taskTitle: occupantTask?.title ?? null,
            taskState: occupantTask?.state ?? null,
            memberId: occupantAttempt?.member_id ?? null,
          },
          recoveryCondition: 'wait until the occupant hands back and is settled by a trusted host Stop hook or audited D04 user confirmation',
        })
      }
    }
    return { project, task, requirement, member, resourceKeys, usage }
  }

  function releaseResourceLocks(projectId, attemptId) {
    database.prepare('DELETE FROM resource_locks WHERE project_id = ? AND attempt_id = ?').run(projectId, attemptId)
  }

  // I01: When an attempt is revoked/quiesced after interruption, finalize any non-final review draft it owned
  // as 'blocked' (preserving recorded findings) and cancel any orphaned critic task cleanly.
  function invalidateDraftsForRevokedAttempt(projectId, attemptId, timestamp, reason) {
    const openDrafts = database.prepare(`
      SELECT id FROM reviews
      WHERE project_id = ? AND attempt_id = ? AND state IN ('draft','critic_pending','ready_for_verdict')
    `).all(projectId, attemptId)
    for (const row of openDrafts) {
      const finalizedSeq = appendProjectEvent(projectId, 'review.invalidated', 'review', row.id, { attemptId, reason })
      database.prepare(`
        UPDATE reviews
        SET state = 'final', verdict = 'blocked', reason = ?, finalized_at = ?, finalized_seq = ?, updated_at = ?
        WHERE project_id = ? AND id = ?
      `).run(reason, timestamp, finalizedSeq, timestamp, projectId, row.id)
      const criticTaskId = `critic-${row.id}`
      const criticTask = database.prepare('SELECT * FROM tasks WHERE project_id = ? AND id = ?').get(projectId, criticTaskId)
      if (criticTask && !['completed', 'cancelled'].includes(criticTask.state)) {
        const openCriticAttempts = database.prepare(`
          SELECT id, state FROM attempts
          WHERE project_id = ? AND task_id = ? AND state IN ('reserved','active','stopping','recovery_pending')
        `).all(projectId, criticTaskId)
        if (openCriticAttempts.length === 0) {
          database.prepare(`
            UPDATE tasks SET state = 'cancelled', current_attempt_id = NULL, member_id = NULL,
              superseded_reason = ?, blockers = '[]', updated_at = ?
            WHERE project_id = ? AND id = ?
          `).run(reason, timestamp, projectId, criticTaskId)
        } else {
          // I01: Stop any live Critic attempt cleanly so it never strands in 'active' after parent draft invalidation.
          for (const ca of openCriticAttempts) {
            if (ca.state === 'active' || ca.state === 'reserved') {
              database.prepare("UPDATE attempts SET state = 'stopping' WHERE id = ?").run(ca.id)
            }
          }
          database.prepare(`
            UPDATE tasks SET state = 'recovery_pending', updated_at = ? WHERE project_id = ? AND id = ?
          `).run(timestamp, projectId, criticTaskId)
        }
      }
    }
    const attRow = database.prepare('SELECT task_id FROM attempts WHERE project_id = ? AND id = ?').get(projectId, attemptId)
    if (attRow) {
      const taskRow = database.prepare('SELECT * FROM tasks WHERE project_id = ? AND id = ?').get(projectId, attRow.task_id)
      if (taskRow && taskRow.kind === 'critic' && taskRow.subject_review_id) {
        const parentReview = database.prepare('SELECT state FROM reviews WHERE project_id = ? AND id = ?')
          .get(projectId, taskRow.subject_review_id)
        if (parentReview && parentReview.state === 'final' && !['completed', 'cancelled'].includes(taskRow.state)) {
          database.prepare(`
            UPDATE tasks SET state = 'cancelled', current_attempt_id = NULL, member_id = NULL,
              superseded_reason = ?, blockers = '[]', updated_at = ?
            WHERE project_id = ? AND id = ?
          `).run('parent review draft already finalized', timestamp, projectId, taskRow.id)
          return { cancelledTask: true }
        }
      }
    }
    return { cancelledTask: false }
  }

  function setMemberActivity(projectId, memberId, activity, attemptId) {
    if (memberId === undefined || memberId === null) return
    database.prepare(`
      UPDATE members SET activity = ?, current_attempt_id = ?, observed_at = ? WHERE project_id = ? AND id = ?
    `).run(activity, attemptId ?? null, now(), projectId, memberId)
  }

  function nextGeneration(projectId, taskId) {
    const row = database.prepare('SELECT MAX(generation) AS generation FROM attempts WHERE project_id = ? AND task_id = ?')
      .get(projectId, taskId)
    return (row?.generation ?? 0) + 1
  }

  function appendProjectEvent(projectId, eventType, entityType, entityId, payload = {}) {
    const row = database.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM project_events WHERE project_id = ?').get(projectId)
    const seq = Number(row?.max_seq ?? 0) + 1
    database.prepare(`
      INSERT INTO project_events (project_id, seq, event_type, entity_type, entity_id, payload, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(projectId, seq, eventType, entityType, String(entityId), json(payload), now())
    return seq
  }

  function readAttemptContext(projectId, attemptId) {
    const row = database.prepare('SELECT * FROM attempt_contexts WHERE project_id = ? AND attempt_id = ?')
      .get(projectId, attemptId)
    if (row === undefined) return null
    return {
      projectId: row.project_id,
      attemptId: row.attempt_id,
      specVersion: Number.isSafeInteger(row.spec_version) ? row.spec_version : 1,
      normativeRefs: parseJson(row.normative_refs, []),
      createdAt: row.created_at,
    }
  }

  function upsertAttemptContext(projectId, attemptId, specVersion, normativeRefs) {
    const existing = readAttemptContext(projectId, attemptId)
    const effectiveSpecVersion = Number.isSafeInteger(specVersion)
      ? specVersion
      : (existing?.specVersion ?? 1)
    const effectiveRefs = Array.isArray(normativeRefs)
      ? normativeRefs
      : (existing?.normativeRefs ?? [])
    const attRow = database.prepare('SELECT task_id FROM attempts WHERE project_id = ? AND id = ?').get(projectId, attemptId)
    const taskId = attRow?.task_id ?? ''
    const taskRow = taskId ? database.prepare('SELECT requirement_id FROM tasks WHERE project_id = ? AND id = ?').get(projectId, taskId) : null
    const reqId = taskRow?.requirement_id ?? ''
    database.prepare(`
      INSERT INTO attempt_contexts (project_id, attempt_id, task_id, requirement_id, spec_version, normative_refs, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (project_id, attempt_id) DO UPDATE SET
        task_id = CASE WHEN excluded.task_id <> '' THEN excluded.task_id ELSE attempt_contexts.task_id END,
        requirement_id = CASE WHEN excluded.requirement_id <> '' THEN excluded.requirement_id ELSE attempt_contexts.requirement_id END,
        spec_version = excluded.spec_version,
        normative_refs = excluded.normative_refs
    `).run(projectId, attemptId, taskId, reqId, effectiveSpecVersion, json(effectiveRefs), existing?.createdAt ?? now())
    return readAttemptContext(projectId, attemptId)
  }

  // C04: Verify every addressesFindingIds entry exists on a review in the same (projectId, requirementId).
  function assertKnownRequirementFindingIds(projectId, requirementId, findingIds) {
    if (!Array.isArray(findingIds) || findingIds.length === 0) return
    const rows = database.prepare('SELECT findings, critic FROM reviews WHERE project_id = ? AND requirement_id = ?')
      .all(projectId, requirementId)
    const known = new Set()
    for (const row of rows) {
      for (const f of parseJson(row.findings, [])) {
        if (typeof f?.id === 'string') known.add(f.id)
      }
      const critic = parseJson(row.critic, null)
      for (const f of (Array.isArray(critic?.findings) ? critic.findings : [])) {
        if (typeof f?.id === 'string') known.add(f.id)
      }
    }
    for (const fid of findingIds) {
      if (!known.has(fid)) {
        throw new LedgerError('INVALID_INPUT', `addressesFindingIds references unknown or cross-requirement finding '${fid}'`)
      }
    }
  }

  function insertOutbox(projectId, kind, attemptId, payload) {
    const id = randomUUID()
    const timestamp = now()
    database.prepare(`
      INSERT INTO outbox (project_id, id, kind, attempt_id, payload, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'reserved', ?, ?)
    `).run(projectId, id, kind, attemptId ?? null, json(payload), timestamp, timestamp)
    return id
  }

  function buildHandoffPackage(project, task, reason) {
    const latest = latestSnapshot(project.id, task.requirementId)
    return {
      goal: task.title,
      sourceRefs: [],
      decisions: reason ? [reason] : [],
      snapshotId: latest?.id ?? null,
      verificationEvidenceIds: [],
      unresolved: task.blockers.map(blocker => blocker.message ?? blocker.code).filter(Boolean),
      recoverySteps: ['confirm the previous attempt is quiescent', 'start a new attempt generation'],
    }
  }

  function createHandoffRow(projectId, kind, fromAttemptId, toTaskId, toAttemptId, handoffPackage) {
    const id = randomUUID()
    const validated = validateHandoffPackage(handoffPackage)
    database.prepare(`
      INSERT INTO handoffs (project_id, id, kind, from_attempt_id, to_task_id, to_attempt_id, package, state, sent_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'sent', ?)
    `).run(projectId, id, kind, fromAttemptId ?? null, toTaskId, toAttemptId ?? null, json(validated), now())
    return id
  }

  function validateHandoffPackage(handoffPackage) {
    const value = requiredObject(handoffPackage, 'handoff package')
    const allowed = ['goal', 'sourceRefs', 'decisions', 'snapshotId', 'verificationEvidenceIds', 'unresolved', 'recoverySteps']
    if (Object.keys(value).some(key => !allowed.includes(key))) {
      throw new LedgerError('INVALID_INPUT', `handoff package accepts only: ${allowed.join(', ')}`)
    }
    const asStringArray = (input, label, maximum) => {
      if (!Array.isArray(input) || input.length > maximum || input.some(item => typeof item !== 'string' || item.length > 2000)) {
        throw new LedgerError('INVALID_INPUT', `${label} must be an array of at most ${maximum} strings`)
      }
      return [...input]
    }
    const evidenceIds = handoffPackage.verificationEvidenceIds ?? []
    evidenceIds.forEach(id => requireId(id, 'verificationEvidenceIds'))
    return {
      goal: requireText(value.goal, 'handoff.goal', 4000),
      sourceRefs: validateSourceRefsOrEmpty(value.sourceRefs ?? []),
      decisions: asStringArray(value.decisions ?? [], 'handoff.decisions', 128),
      snapshotId: value.snapshotId === undefined || value.snapshotId === null ? null : requireId(value.snapshotId, 'handoff.snapshotId'),
      verificationEvidenceIds: evidenceIds,
      unresolved: asStringArray(value.unresolved ?? [], 'handoff.unresolved', 128),
      recoverySteps: asStringArray(value.recoverySteps ?? [], 'handoff.recoverySteps', 128),
    }
  }

  function latestSnapshot(projectId, requirementId) {
    const row = database.prepare(`
      SELECT * FROM snapshots WHERE project_id = ? AND requirement_id = ?
      ORDER BY captured_at DESC, rowid DESC LIMIT 1
    `).get(projectId, requirementId)
    return snapshotFromRow(row)
  }

  function queueStats(project, recipientId) {
    const queue = settingsOf(project).queue
    const rows = database.prepare(`
      SELECT type, LENGTH(CAST(body AS BLOB)) AS bytes FROM messages
      WHERE project_id = ? AND recipient_id = ? AND state IN ('queued','reserved')
    `).all(project.id, recipientId)
    let normalCount = 0
    let normalBytes = 0
    let stopCount = 0
    for (const row of rows) {
      if (row.type === 'stop') stopCount += 1
      else {
        normalCount += 1
        normalBytes += row.bytes
      }
    }
    const warnings = []
    if (normalCount >= queue.warnMessages) {
      warnings.push({ code: 'QUEUE_WARN', queuedMessages: normalCount, warnMessages: queue.warnMessages })
    }
    return {
      queuedMessages: normalCount,
      queuedBytes: normalBytes,
      stopMessages: stopCount,
      warnMessages: queue.warnMessages,
      maxMessages: queue.maxMessages,
      maxBytes: queue.maxBytes,
      backpressured: normalCount >= queue.maxMessages || normalBytes >= queue.maxBytes,
      warnings,
      limits: queue,
    }
  }

  function createDeliveryBatch(batchProjectId, batchRecipientId, attemptId, priority, messageRows, maxBytes) {
    if (messageRows.length === 0) return null
    const selected = []
    let total = 0
    for (const row of messageRows) {
      const size = byteLength(row.body)
      if (total + size > maxBytes) break
      selected.push(row)
      total += size
    }
    if (selected.length === 0) {
      throw new LedgerError('MESSAGE_TOO_LARGE', 'the first queued message does not fit the delivery batch limit')
    }
    const batchId = randomUUID()
    const timestamp = now()
    const ids = selected.map(row => row.id)
    database.prepare(`
      INSERT INTO message_batches (project_id, id, recipient_id, attempt_id, priority, state, message_ids, byte_size, created_at)
      VALUES (?, ?, ?, ?, ?, 'reserved', ?, ?, ?)
    `).run(batchProjectId, batchId, batchRecipientId, attemptId, priority, json(ids), total, timestamp)
    const update = database.prepare('UPDATE messages SET state = \'reserved\', batch_id = ? WHERE project_id = ? AND id = ?')
    for (const id of ids) update.run(batchId, batchProjectId, id)
    return {
      batch: batchFromRow(database.prepare('SELECT * FROM message_batches WHERE project_id = ? AND id = ?').get(batchProjectId, batchId)),
      items: selected.map(messageFromRow),
    }
  }

  function validateReviewCriteria(criteria) {
    if (!Array.isArray(criteria) || criteria.length === 0 || criteria.length > 256) {
      throw new LedgerError('INVALID_INPUT', 'review criteria must be a non-empty array of at most 256 items')
    }
    const seen = new Set()
    return criteria.map((criterion, index) => {
      requiredObject(criterion, `criteria[${index}]`)
      const criterionId = requireId(criterion.criterionId, `criteria[${index}].criterionId`)
      const targetTaskId = criterion.targetTaskId === undefined || criterion.targetTaskId === null
        ? null
        : requireId(criterion.targetTaskId, `criteria[${index}].targetTaskId`)
      const uniqueKey = `${criterionId}::${targetTaskId ?? ''}`
      if (seen.has(uniqueKey)) {
        throw new LedgerError('INVALID_INPUT', 'review criterion ids (per target) must be unique')
      }
      seen.add(uniqueKey)
      const evidenceIds = criterion.evidenceIds ?? []
      if (!Array.isArray(evidenceIds) || evidenceIds.length > 64) {
        throw new LedgerError('INVALID_INPUT', `criteria[${index}].evidenceIds must be an array`)
      }
      evidenceIds.forEach(id => requireId(id, 'evidenceId'))
      const commandIds = criterion.commandIds ?? []
      if (!Array.isArray(commandIds) || commandIds.length > 64) {
        throw new LedgerError('INVALID_INPUT', `criteria[${index}].commandIds must be an array`)
      }
      commandIds.forEach(id => requireId(id, 'commandId'))
      const cleanOptionalText = (val) => (typeof val === 'string' && val.trim().length > 0 ? val.trim().slice(0, 2000) : null)
      return {
        criterionId,
        ...(targetTaskId !== null ? { targetTaskId } : {}),
        status: requireEnum(criterion.status, CRITERION_STATUSES, `criteria[${index}].status`),
        evidenceIds,
        ...(commandIds.length > 0 ? { commandIds } : {}),
        reason: cleanOptionalText(criterion.reason),
        ...(cleanOptionalText(criterion.businessBasis) !== null ? { businessBasis: cleanOptionalText(criterion.businessBasis) } : {}),
        ...(cleanOptionalText(criterion.normativeCheck) !== null ? { normativeCheck: cleanOptionalText(criterion.normativeCheck) } : {}),
      }
    })
  }

  function validateFindings(findings, { authorRole = 'reviewer' } = {}) {
    if (!Array.isArray(findings) || findings.length > 256) {
      throw new LedgerError('INVALID_INPUT', 'findings must be an array of at most 256 items')
    }
    return findings.map((finding, index) => {
      requiredObject(finding, `findings[${index}]`)
      const evidenceIds = finding.evidenceIds ?? []
      if (!Array.isArray(evidenceIds) || evidenceIds.length > 64) {
        throw new LedgerError('INVALID_INPUT', `findings[${index}].evidenceIds must be an array`)
      }
      evidenceIds.forEach(id => requireId(id, 'evidenceId'))
      // C04: Server always assigns a globally unique finding PK; model-provided id is stored only as externalId.
      const rawExternalId = finding.externalId ?? finding.id
      const externalId = rawExternalId !== undefined && rawExternalId !== null
        ? requireId(rawExternalId, `findings[${index}].externalId`)
        : null
      const findingId = `fnd-${randomUUID()}`
      return {
        id: findingId,
        ...(externalId !== null ? { externalId } : {}),
        authorRole: requireEnum(finding.authorRole ?? authorRole, ['reviewer', 'critic'], `findings[${index}].authorRole`),
        severity: requireEnum(finding.severity, FINDING_SEVERITIES, `findings[${index}].severity`),
        problem: requireText(finding.problem, `findings[${index}].problem`, 4000),
        requiredFix: requireText(finding.requiredFix ?? 'not specified', `findings[${index}].requiredFix`, 4000),
        ...(finding.category !== undefined && finding.category !== null
          ? { category: requireEnum(finding.category, FINDING_CATEGORIES, `findings[${index}].category`) }
          : {}),
        ...(finding.ruleRef !== undefined && finding.ruleRef !== null
          ? { ruleRef: requireText(finding.ruleRef, `findings[${index}].ruleRef`, 200) }
          : {}),
        ...(finding.criterionId !== undefined && finding.criterionId !== null
          ? { criterionId: requireId(finding.criterionId, `findings[${index}].criterionId`) }
          : {}),
        ...(finding.taskId !== undefined && finding.taskId !== null
          ? { taskId: requireId(finding.taskId, `findings[${index}].taskId`) }
          : {}),
        ...(finding.file !== undefined && finding.file !== null
          ? { file: requireText(finding.file, `findings[${index}].file`, 500) }
          : {}),
        evidenceIds,
        resolved: finding.resolved === true,
      }
    })
  }

  function validateFindingIds(list, label = 'findingIds') {
    if (!Array.isArray(list) || list.length > 128) {
      throw new LedgerError('INVALID_INPUT', `${label} must be an array of at most 128 ids`)
    }
    const out = []
    const seen = new Set()
    for (let i = 0; i < list.length; i += 1) {
      const norm = requireId(list[i], `${label}[${i}]`)
      if (seen.has(norm)) {
        throw new LedgerError('INVALID_INPUT', `${label} contains duplicate finding id '${norm}'`)
      }
      seen.add(norm)
      out.push(norm)
    }
    return out
  }

  function validateNormativeRefs(refs) {
    if (!Array.isArray(refs) || refs.length > 64) {
      throw new LedgerError('INVALID_INPUT', 'normativeRefs must be an array of at most 64 items')
    }
    return refs.map((ref, index) => {
      requiredObject(ref, `normativeRefs[${index}]`)
      // I06: Normative references MUST carry a full 64-character lowercase SHA-256 hex digest.
      if (typeof ref.contentDigest !== 'string' || !/^[0-9a-f]{64}$/iu.test(ref.contentDigest)) {
        throw new LedgerError('INVALID_INPUT', `normativeRefs[${index}].contentDigest must be a full 64-hex SHA-256 digest`)
      }
      const contentDigest = ref.contentDigest.toLowerCase()
      return {
        kind: requireEnum(ref.kind ?? 'skill', ['skill', 'constitution', 'spec', 'rule'], `normativeRefs[${index}].kind`),
        name: requireText(ref.name, `normativeRefs[${index}].name`, 200),
        contentDigest,
      }
    })
  }

  function projectForExport(project) {
    const settings = settingsOf(project)
    return {
      id: project.id,
      name: project.name,
      workspaceDigest: sha256(project.workspace),
      goal: project.goal,
      sourceRefs: project.sourceRefs,
      state: project.state,
      revision: project.revision,
      runId: project.runId ?? null,
      activeRequirementId: project.activeRequirementId ?? null,
      // Only capability names and the authorization event reference are exported;
      // an export is never an authorization ticket.
      authorization: {
        capabilities: project.authorization?.capabilities ?? [],
        sourceRef: project.authorization?.sourceRef ?? null,
        authorizedAt: project.authorization?.authorizedAt ?? null,
      },
      settings,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
    }
  }

  function handoffUnreadableEvidenceIds(projectId, handoff) {
    const referencedEvidenceIds = Array.isArray(handoff.package?.verificationEvidenceIds)
      ? handoff.package.verificationEvidenceIds
      : []
    const unreadable = []
    for (const evId of referencedEvidenceIds) {
      let readable = false
      if (typeof evidenceAccessVerifier === 'function') {
        try {
          const verdict = evidenceAccessVerifier(projectId, evId)
          readable = verdict === true || verdict?.ok === true
        } catch {
          readable = false
        }
      } else {
        const row = database.prepare('SELECT id, status, trust_state FROM evidence WHERE project_id = ? AND id = ?')
          .get(projectId, evId)
        readable = Boolean(row && row.trust_state !== 'unverified_legacy')
      }
      if (!readable) unreadable.push(evId)
    }
    return unreadable
  }

  const api = {
    // ---- host trust hooks -------------------------------------------------
    setEvidenceAccessVerifier(verifier) {
      if (verifier !== null && typeof verifier !== 'function') {
        throw new LedgerError('INVALID_INPUT', 'evidence access verifier must be a function')
      }
      evidenceAccessVerifier = verifier
      return { ok: true }
    },

    // ---- project lifecycle -------------------------------------------------

    createProject(input) {
      requiredObject(input, 'project input')
      const id = requireId(input.id ?? randomUUID(), 'project id')
      const name = requireText(input.name, 'name', 200)
      const goal = requireText(input.goal, 'goal', 100_000)
      const workspace = canonicalWorkspace(input.workspace)
      const sourceRefs = validateSourceRefsOrEmpty(input.sourceRefs ?? [])
      const sessionId = input.sessionId === undefined || input.sessionId === null ? null : requireText(input.sessionId, 'sessionId', 200)
      const workspaceSource = input.workspaceSource === undefined ? 'configured' : requireText(input.workspaceSource, 'workspaceSource', 80)
      const timestamp = now()
      return transaction(() => {
        if (getProject(id) !== undefined) throw new LedgerError('PROJECT_EXISTS', 'project id already exists')
        try {
          database.prepare(`
            INSERT INTO projects (
              id, name, workspace, goal, source_refs, session_id, workspace_source, state, revision, run_id, active_requirement_id,
              authorization, settings, run_started_at, stop_reason, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ready', 1, NULL, NULL, '{}', ?, NULL, NULL, ?, ?)
          `).run(id, name, workspace, goal, json(sourceRefs), sessionId, workspaceSource, json(cloneSettings()), timestamp, timestamp)
        } catch (error) {
          if (/UNIQUE constraint failed: projects\.session_id/iu.test(error?.message ?? '')) {
            throw new LedgerError('SESSION_TEAM_EXISTS', 'this session already owns a project')
          }
          throw error
        }
        return requireProject(id)
      })
    },

    getProject,

    listProjects() {
      ensureOpen()
      return database.prepare('SELECT * FROM projects ORDER BY created_at ASC, id ASC').all().map(projectFromRow)
    },

    updateProject(id, expectedRevision, patch) {
      requiredObject(patch, 'project patch')
      const fields = Object.keys(patch)
      if (fields.length === 0 || fields.some(field => field !== 'name' && field !== 'goal')) {
        throw new LedgerError('INVALID_INPUT', 'only name and goal may be edited')
      }
      return transaction(() => {
        const project = requireProject(id)
        requireProjectRevision(project, expectedRevision)
        const name = Object.hasOwn(patch, 'name') ? requireText(patch.name, 'name', 200) : project.name
        const goal = Object.hasOwn(patch, 'goal') ? requireText(patch.goal, 'goal', 100_000) : project.goal
        database.prepare(`
          UPDATE projects SET name = ?, goal = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?
        `).run(name, goal, now(), id, expectedRevision)
        return requireProject(id)
      })
    },

    updateSettings(id, expectedRevision, patch) {
      return transaction(() => {
        const project = requireProject(id)
        requireProjectRevision(project, expectedRevision)
        const settings = applySettingsPatch(patch, settingsOf(project))
        database.prepare(`
          UPDATE projects SET settings = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?
        `).run(json(settings), now(), id, expectedRevision)
        return requireProject(id)
      })
    },

    updateAuthorization(id, expectedRevision, input) {
      requiredObject(input, 'authorization input')
      const capabilities = input.capabilities
      if (!Array.isArray(capabilities) || capabilities.length > AUTHORIZED_CAPABILITIES.length
        || new Set(capabilities).size !== capabilities.length) {
        throw new LedgerError('INVALID_INPUT', 'capabilities must be a unique array of authorized capability names')
      }
      capabilities.forEach(capability => requireEnum(capability, AUTHORIZED_CAPABILITIES, 'capability'))
      const sourceRef = requiredObject(input.sourceRef, 'sourceRef')
      const authorization = {
        capabilities: [...capabilities],
        sourceRef: {
          kind: requireEnum(sourceRef.kind, ['user_command', 'host_event'], 'sourceRef.kind'),
          id: requireText(sourceRef.id, 'sourceRef.id', 400),
        },
        authorizedAt: now(),
      }
      return transaction(() => {
        const project = requireProject(id)
        requireProjectRevision(project, expectedRevision)
        database.prepare(`
          UPDATE projects SET authorization = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?
        `).run(json(authorization), now(), id, expectedRevision)
        return requireProject(id)
      })
    },

    getAuthorization(id) {
      return requireProject(id).authorization
    },

    getSettings(id) {
      return settingsOf(requireProject(id))
    },

    startProject(id, expectedRevision) {
      return transaction(() => {
        const project = requireProject(id)
        requireProjectRevision(project, expectedRevision)
        if (project.state !== 'ready') throw new LedgerError('INVALID_STATE', `project cannot start from ${project.state}`)
        const runId = randomUUID()
        database.prepare(`
          UPDATE projects SET state = 'running', run_id = ?, run_started_at = ?, revision = revision + 1,
            updated_at = ? WHERE id = ? AND revision = ?
        `).run(runId, now(), now(), id, expectedRevision)
        return requireProject(id)
      })
    },

    resumeProject(id, expectedRevision) {
      return transaction(() => {
        const project = requireProject(id)
        requireProjectRevision(project, expectedRevision)
        if (!['resume_required', 'paused', 'stopped'].includes(project.state)) {
          throw new LedgerError('INVALID_STATE', 'project is not awaiting user resume')
        }
        const unsettled = database.prepare(`
          SELECT id FROM attempts WHERE project_id = ? AND state IN ('recovery_pending','stopping') LIMIT 1
        `).get(id)
        const openActivity = database.prepare(`
          SELECT id FROM execution_activities WHERE project_id = ? AND state = 'running' LIMIT 1
        `).get(id)
        if (unsettled !== undefined || openActivity !== undefined || (project.sessionId && hasUnsettledWork(id))) {
          throw new LedgerError('RECOVERY_UNSETTLED', 'old work must be confirmed stopped before resuming')
        }
        const runId = randomUUID()
        const timestamp = now()
        if (project.sessionId !== null) claimSessionWorkspace(project.workspace, project.sessionId, id, timestamp)
        database.prepare(`
          UPDATE projects SET state = 'running', run_id = ?, run_started_at = COALESCE(run_started_at, ?),
            stop_reason = NULL, revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?
        `).run(runId, timestamp, timestamp, id, expectedRevision)
        const controlId = randomUUID()
        database.prepare(`
          INSERT INTO controls (project_id, id, type, reason, state, requested_at, settled_at)
          VALUES (?, ?, 'resume', NULL, 'settled', ?, ?)
        `).run(id, controlId, timestamp, timestamp)
        return requireProject(id)
      })
    },

    pauseProject(id, expectedRevision) {
      return transaction(() => {
        const project = requireProject(id)
        requireProjectRevision(project, expectedRevision)
        if (project.state !== 'running') throw new LedgerError('INVALID_STATE', 'only a running project can pause')
        freezeSessionWork(project)
        const controlId = randomUUID()
        const timestamp = now()
        database.prepare(`
          INSERT INTO controls (project_id, id, type, reason, state, requested_at) VALUES (?, ?, 'pause', NULL, 'requested', ?)
        `).run(id, controlId, timestamp)
        database.prepare(`
          UPDATE projects SET state = 'pausing', revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?
        `).run(timestamp, id, expectedRevision)
        return { project: requireProject(id), control: controlFromRow(database.prepare('SELECT * FROM controls WHERE project_id = ? AND id = ?').get(id, controlId)) }
      })
    },

    stopProject(id, expectedRevision, reason) {
      return transaction(() => {
        const project = requireProject(id)
        requireProjectRevision(project, expectedRevision)
        if (project.sessionId && project.state === 'stopping') {
          const pending = database.prepare(`SELECT * FROM controls WHERE project_id = ? AND type = 'stop' AND state = 'requested' ORDER BY rowid DESC LIMIT 1`).get(id)
          if (pending) return { project, control: controlFromRow(pending) }
        }
        if (!['running', 'pausing', 'paused', 'resume_required', 'blocked'].includes(project.state)) {
          throw new LedgerError('INVALID_STATE', 'project cannot stop from its current state')
        }
        freezeSessionWork(project)
        const controlId = randomUUID()
        const timestamp = now()
        database.prepare(`
          INSERT INTO controls (project_id, id, type, reason, state, requested_at) VALUES (?, ?, 'stop', ?, 'requested', ?)
        `).run(id, controlId, typeof reason === 'string' ? reason.slice(0, 2000) : null, timestamp)
        database.prepare(`
          UPDATE projects SET state = 'stopping', stop_reason = ?, revision = revision + 1, updated_at = ?
          WHERE id = ? AND revision = ?
        `).run(typeof reason === 'string' ? reason.slice(0, 2000) : null, timestamp, id, expectedRevision)
        return { project: requireProject(id), control: controlFromRow(database.prepare('SELECT * FROM controls WHERE project_id = ? AND id = ?').get(id, controlId)) }
      })
    },

    /**
     * Frozen lifecycle facade: pause/stop are requests that stay pausing/stopping
     * until the host-side settlement is recorded. Resume is only meaningful for a
     * real user entry point and still requires old attempts to be quiescent.
     */
    requestControl(input) {
      requiredObject(input, 'control input')
      const type = requireEnum(input.type, ['pause', 'stop', 'resume'], 'control type')
      if (type === 'pause') return api.pauseProject(input.projectId, input.expectedRevision)
      if (type === 'stop') return api.stopProject(input.projectId, input.expectedRevision, input.reason)
      const project = api.resumeProject(input.projectId, input.expectedRevision)
      return { project, control: null }
    },

    recordControlSettled(input) {
      requiredObject(input, 'control settlement input')
      const projectId = requireId(input.projectId)
      const controlId = requireId(input.controlId)
      const status = requireEnum(input.status, ['settled', 'failed', 'unknown'], 'status')
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        const control = controlFromRow(database.prepare('SELECT * FROM controls WHERE project_id = ? AND id = ?').get(projectId, controlId))
        if (control === undefined) throw new LedgerError('CONTROL_NOT_FOUND', 'control request does not exist')
        if (control.state !== 'requested') throw new LedgerError('INVALID_STATE', 'control request already settled')
        const timestamp = now()
        if (status === 'settled') {
          const target = control.type === 'pause' ? 'paused' : 'stopped'
          const expected = control.type === 'pause' ? 'pausing' : 'stopping'
          if (project.state !== expected) throw new LedgerError('INVALID_STATE', 'project is not in the expected control state')
          if (project.sessionId && hasUnsettledWork(projectId)) {
            throw new LedgerError('RECOVERY_UNSETTLED', '旧任务尚未确认结束，工作区仍保留。')
          }
          if (project.sessionId && target === 'stopped') {
            database.prepare('DELETE FROM workspace_leases WHERE project_id = ? AND session_id = ?').run(projectId, project.sessionId)
          }
          database.prepare(`
            UPDATE projects SET state = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?
          `).run(target, timestamp, projectId, input.expectedRevision)
          database.prepare(`
            UPDATE controls SET state = 'settled', settled_at = ?, error_code = NULL WHERE project_id = ? AND id = ?
          `).run(timestamp, projectId, controlId)
        } else {
          database.prepare(`
            UPDATE controls SET state = ?, settled_at = ?, error_code = ? WHERE project_id = ? AND id = ?
          `).run(status === 'failed' ? 'failed' : 'unknown', timestamp,
            typeof input.errorCode === 'string' ? input.errorCode.slice(0, 200) : null, projectId, controlId)
          database.prepare('UPDATE projects SET revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?')
            .run(timestamp, projectId, input.expectedRevision)
        }
        return {
          project: requireProject(projectId),
          control: controlFromRow(database.prepare('SELECT * FROM controls WHERE project_id = ? AND id = ?').get(projectId, controlId)),
        }
      })
    },

    listControls(projectId) {
      requireProject(projectId)
      return database.prepare('SELECT * FROM controls WHERE project_id = ? ORDER BY requested_at ASC').all(projectId).map(controlFromRow)
    },

    assertDispatchAllowed(id) {
      const project = requireProject(id)
      if (project.state === 'resume_required') {
        throw new LedgerError('RESUME_REQUIRED', 'the user must resume this project after host restart')
      }
      if (project.state !== 'running' || !project.runId) throw new LedgerError('NOT_RUNNING', 'project is not running')
      return project
    },

    // ---- requirements, tasks, plans ---------------------------------------

    addRequirement(input) {
      requiredObject(input, 'requirement input')
      const projectId = requireId(input.projectId)
      const id = requireId(input.id ?? randomUUID(), 'requirement id')
      const title = requireText(input.title, 'requirement title', 500)
      const sourceRefs = validateSourceRefsOrEmpty(input.sourceRefs ?? [])
      const acceptanceCriteria = validateAcceptanceCriteria(input.acceptanceCriteria ?? [], 'acceptanceCriteria', { requireExclusionForOptional: true })
      const dependencies = input.dependencies ?? []
      if (!Array.isArray(dependencies) || dependencies.length > 64) {
        throw new LedgerError('INVALID_INPUT', 'requirement dependencies must be an array of at most 64 items')
      }
      const normalizedDependencies = dependencies.map((dependency, index) => {
        requiredObject(dependency, `dependencies[${index}]`)
        return {
          requirementId: requireId(dependency.requirementId, `dependencies[${index}].requirementId`),
          condition: requireEnum(dependency.condition ?? 'completed', ['completed', 'merged'], `dependencies[${index}].condition`),
        }
      })
      if (normalizedDependencies.some(dependency => dependency.requirementId === id)) {
        throw new LedgerError('INVALID_INPUT', 'a requirement cannot depend on itself')
      }
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        if (database.prepare('SELECT id FROM requirements WHERE project_id = ? AND id = ?').get(projectId, id) !== undefined) {
          throw new LedgerError('REQUIREMENT_EXISTS', 'requirement id already exists')
        }
        for (const dependency of normalizedDependencies) {
          if (database.prepare('SELECT id FROM requirements WHERE project_id = ? AND id = ?').get(projectId, dependency.requirementId) === undefined) {
            throw new LedgerError('REQUIREMENT_NOT_FOUND', 'requirement dependency does not exist')
          }
        }
        assertNoRequirementCycle(projectId, id, normalizedDependencies)
        const timestamp = now()
        database.prepare(`
          INSERT INTO requirements (project_id, id, title, source_refs, acceptance_criteria, dependencies, state, spec_version, pr, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 'pending', 1, NULL, ?)
        `).run(projectId, id, title, json(sourceRefs), json(acceptanceCriteria), json(normalizedDependencies), timestamp)
        database.prepare(`
          INSERT INTO requirement_revisions (
            project_id, requirement_id, spec_version, title, source_refs, acceptance_criteria,
            reason, source_ref, diff, affected_task_ids, invalidated_review_ids, decided_by, decision_basis, changed_at
          ) VALUES (?, ?, 1, ?, ?, ?, 'initial specification', NULL, NULL, '[]', '[]', ?, ?, ?)
        `).run(projectId, id, title, json(sourceRefs), json(acceptanceCriteria), input.decidedBy ?? 'user', input.decisionBasis ?? 'initial specification', timestamp)
        return { project: bumpRevision(project), requirement: requireRequirement(projectId, id) }
      })
    },

    updateRequirement(input) {
      requiredObject(input, 'requirement update input')
      const projectId = requireId(input.projectId)
      const requirementId = requireId(input.requirementId, 'requirementId')
      const reason = requireText(input.reason, 'requirement update reason', 2000)
      const sourceRef = input.sourceRef === undefined || input.sourceRef === null
        ? null
        : requireText(input.sourceRef, 'sourceRef', 500)
      const decidedBy = typeof input.decidedBy === 'string' && input.decidedBy.trim().length > 0
        ? input.decidedBy.trim().slice(0, 120)
        : 'user'
      const decisionBasis = typeof input.decisionBasis === 'string' && input.decisionBasis.trim().length > 0
        ? input.decisionBasis.trim().slice(0, 2000)
        : reason
      const hasTitle = Object.hasOwn(input, 'title') && input.title !== undefined
      const hasSourceRefs = Object.hasOwn(input, 'sourceRefs') && input.sourceRefs !== undefined
      const hasCriteria = Object.hasOwn(input, 'acceptanceCriteria') && input.acceptanceCriteria !== undefined
      if (!hasTitle && !hasSourceRefs && !hasCriteria) {
        throw new LedgerError('INVALID_INPUT', 'requirement.update must change title, sourceRefs, or acceptanceCriteria')
      }
      const nextTitle = hasTitle ? requireText(input.title, 'requirement title', 500) : null
      const nextSourceRefs = hasSourceRefs ? validateSourceRefsOrEmpty(input.sourceRefs) : null
      const nextCriteria = hasCriteria ? validateAcceptanceCriteria(input.acceptanceCriteria, 'acceptanceCriteria', { requireExclusionForOptional: true }) : null
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        const current = requireRequirement(projectId, requirementId)
        if (!['pending', 'active', 'blocked'].includes(current.state)) {
          throw new LedgerError('INVALID_STATE', `cannot update specification of a ${current.state} requirement`)
        }
        const timestamp = now()
        // Backfill v1 revision row if requirement was created before requirement_revisions existed
        const hasV1 = database.prepare(
          'SELECT 1 FROM requirement_revisions WHERE project_id = ? AND requirement_id = ? AND spec_version = ?',
        ).get(projectId, requirementId, current.specVersion)
        if (hasV1 === undefined) {
          database.prepare(`
            INSERT INTO requirement_revisions (
              project_id, requirement_id, spec_version, title, source_refs, acceptance_criteria,
              reason, source_ref, diff, affected_task_ids, invalidated_review_ids, decided_by, decision_basis, changed_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'baseline snapshot', NULL, NULL, '[]', '[]', ?, ?, ?)
          `).run(projectId, requirementId, current.specVersion, current.title, json(current.sourceRefs), json(current.acceptanceCriteria), 'system', 'baseline snapshot', current.updatedAt)
        }
        const finalTitle = nextTitle ?? current.title
        const finalSourceRefs = nextSourceRefs ?? current.sourceRefs
        const finalCriteria = nextCriteria ?? current.acceptanceCriteria

        // Compute deterministic criterion diff
        const prevById = new Map((current.acceptanceCriteria ?? []).map((c) => [c.id, c]))
        const nextById = new Map((finalCriteria ?? []).map((c) => [c.id, c]))
        const addedCriteria = []
        const modifiedCriteria = []
        const removedCriteria = []
        for (const [cid, item] of nextById.entries()) {
          if (!prevById.has(cid)) {
            addedCriteria.push(cid)
          } else if (JSON.stringify(prevById.get(cid)) !== JSON.stringify(item)) {
            modifiedCriteria.push({ id: cid, previous: prevById.get(cid), next: item })
          }
        }
        for (const cid of prevById.keys()) {
          if (!nextById.has(cid)) removedCriteria.push(cid)
        }
        const changedCriterionIds = new Set([
          ...addedCriteria,
          ...modifiedCriteria.map((m) => m.id),
          ...removedCriteria,
        ])
        const sourceRefsChanged = JSON.stringify(finalSourceRefs) !== JSON.stringify(current.sourceRefs)
        const tasks = database.prepare('SELECT * FROM tasks WHERE project_id = ? AND requirement_id = ? ORDER BY rowid ASC')
          .all(projectId, requirementId)
          .map(taskFromRow)
          .filter((t) => t.state !== 'cancelled')
        const affectedSet = new Set(tasks.filter((t) => {
          const refsChanged = (t.acceptanceCriteria ?? []).some((c) => changedCriterionIds.has(c.id))
          if (refsChanged) return true
          // Added/removed requirement criteria or title/source changes impact already-completed/reviewed work
          if (changedCriterionIds.size > 0 && ['completed', 'running', 'dispatching'].includes(t.state)) return true
          return false
        }).map((t) => t.id))
        // F14 (S02-03): When sourceRefs change, map source-linked tasks or conservatively mark all non-cancelled tasks
        // unless caller explicitly narrowed the impact with a recorded basis.
        let impactBasis = 'criterion_or_state_change'
        if (sourceRefsChanged) {
          const assessment = input.impactAssessment
          if (isPlainObject(assessment) && Array.isArray(assessment.affectedTaskIds)
            && typeof assessment.basis === 'string' && assessment.basis.trim().length >= 3) {
            const validTaskIds = new Set(tasks.map((t) => t.id))
            const narrowed = []
            for (const tid of assessment.affectedTaskIds) {
              const norm = requireId(tid, 'impactAssessment.affectedTaskIds')
              if (!validTaskIds.has(norm)) {
                throw new LedgerError('INVALID_INPUT', `impactAssessment.affectedTaskIds references unknown or cancelled task '${norm}'`)
              }
              narrowed.push(norm)
            }
            impactBasis = `narrowed:${assessment.basis.trim().slice(0, 200)}`
            for (const tid of narrowed) affectedSet.add(tid)
          } else {
            // Conservative: cannot prove unaffected tasks without an explicit impact assessment
            impactBasis = 'conservative_source_ref_change'
            for (const t of tasks) affectedSet.add(t.id)
          }
        }
        const affectedTaskIds = [...affectedSet]
        const nextVersion = current.specVersion + 1
        const invalidatedReviewIds = database.prepare(`
          SELECT id FROM reviews WHERE project_id = ? AND requirement_id = ? AND state = 'final' AND verdict = 'pass' AND spec_version < ?
        `).all(projectId, requirementId, nextVersion).map((r) => r.id)
        const diff = {
          titleChanged: finalTitle !== current.title,
          sourceRefsChanged,
          addedCriteria,
          modifiedCriteria,
          removedCriteria,
          impactBasis,
          decidedBy,
          decisionBasis,
        }
        database.prepare(`
          UPDATE requirements SET title = ?, source_refs = ?, acceptance_criteria = ?, spec_version = ?, updated_at = ?
          WHERE project_id = ? AND id = ?
        `).run(finalTitle, json(finalSourceRefs), json(finalCriteria), nextVersion, timestamp, projectId, requirementId)
        database.prepare(`
          INSERT INTO requirement_revisions (
            project_id, requirement_id, spec_version, title, source_refs, acceptance_criteria,
            reason, source_ref, diff, affected_task_ids, invalidated_review_ids, decided_by, decision_basis, changed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(projectId, requirementId, nextVersion, finalTitle, json(finalSourceRefs), json(finalCriteria),
          reason, sourceRef, json(diff), json(affectedTaskIds), json(invalidatedReviewIds), decidedBy, decisionBasis, timestamp)
        const revisionRecord = requirementRevisionFromRow(database.prepare(
          'SELECT * FROM requirement_revisions WHERE project_id = ? AND requirement_id = ? AND spec_version = ?',
        ).get(projectId, requirementId, nextVersion))
        return {
          project: bumpRevision(project),
          requirement: requireRequirement(projectId, requirementId),
          revisionRecord,
          impact: {
            specVersion: nextVersion,
            ...diff,
            affectedTaskIds,
            invalidatedReviewIds,
          },
        }
      })
    },

    listRequirementRevisions(projectId, requirementId) {
      requireProject(projectId)
      requireRequirement(projectId, requireId(requirementId, 'requirementId'))
      return database.prepare(
        'SELECT * FROM requirement_revisions WHERE project_id = ? AND requirement_id = ? ORDER BY spec_version ASC',
      ).all(projectId, requirementId).map(requirementRevisionFromRow)
    },

    getRequirement(projectId, requirementId) {
      ensureOpen()
      return requireRequirement(projectId, requirementId)
    },

    listRequirements(projectId) {
      requireProject(projectId)
      return database.prepare('SELECT * FROM requirements WHERE project_id = ? ORDER BY rowid ASC').all(projectId).map(requirementFromRow)
    },

    setRequirementState(input) {
      requiredObject(input, 'requirement state input')
      const projectId = requireId(input.projectId)
      const requirementId = requireId(input.requirementId)
      const state = requireEnum(input.state, REQUIREMENT_STATES, 'requirement state')
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        const requirement = requireRequirement(projectId, requirementId)
        const allowed = {
          pending: ['active', 'cancelled', 'blocked'],
          active: ['awaiting_merge', 'completed', 'cancelled', 'blocked'],
          awaiting_merge: ['active', 'completed', 'cancelled', 'blocked'],
          blocked: ['active', 'awaiting_merge', 'completed', 'cancelled'],
          completed: [],
          cancelled: [],
        }
        if (!allowed[requirement.state].includes(state)) {
          throw new LedgerError('INVALID_STATE', `requirement cannot move from ${requirement.state} to ${state}`)
        }
        database.prepare('UPDATE requirements SET state = ?, updated_at = ? WHERE project_id = ? AND id = ?')
          .run(state, now(), projectId, requirementId)
        let updatedProject = project
        if (['awaiting_merge', 'completed', 'cancelled'].includes(state) && project.activeRequirementId === requirementId) {
          database.prepare('UPDATE projects SET active_requirement_id = NULL WHERE id = ?').run(projectId)
          updatedProject = requireProject(projectId)
        }
        if (state === 'active' && updatedProject.activeRequirementId !== requirementId) {
          if (updatedProject.activeRequirementId) throw new LedgerError('REQUIREMENT_BUSY', 'another requirement is active')
          database.prepare('UPDATE projects SET active_requirement_id = ? WHERE id = ?').run(requirementId, projectId)
        }
        return { project: bumpRevision(project), requirement: requireRequirement(projectId, requirementId) }
      })
    },

    addTask(input) {
      requiredObject(input, 'task input')
      const projectId = requireId(input.projectId)
      const id = requireId(input.id ?? randomUUID(), 'task id')
      const requirementId = requireId(input.requirementId, 'requirementId')
      const title = requireText(input.title, 'task title', 500)
      const kind = requireEnum(input.kind, TASK_KINDS, 'task kind')
      const dependencies = input.dependencies ?? []
      if (!Array.isArray(dependencies) || dependencies.length > 128 || new Set(dependencies).size !== dependencies.length) {
        throw new LedgerError('INVALID_INPUT', 'dependencies must be a unique array of at most 128 task ids')
      }
      dependencies.forEach(dependency => requireId(dependency, 'dependency id'))
      if (dependencies.includes(id)) throw new LedgerError('INVALID_INPUT', 'a task cannot depend on itself')
      const inScope = input.inScope ?? []
      if (!Array.isArray(inScope) || inScope.length > 64) {
        throw new LedgerError('INVALID_INPUT', 'inScope must be an array of at most 64 paths')
      }
      inScope.forEach(validateInScopePath)
      const skills = validateSkillNames(input.skills ?? [], 'task skills')
      const decisionRefs = validateDecisionRefs(input.decisionRefs ?? [], 'task decisionRefs')
      const addressesFindingIds = validateFindingIds(input.addressesFindingIds ?? [], 'addressesFindingIds')
      const resources = input.resources ?? []
      if (!Array.isArray(resources) || resources.length > 32
        || resources.some(resource => typeof resource !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(resource))) {
        throw new LedgerError('INVALID_INPUT', 'resources must be an array of at most 32 resource keys')
      }
      const acceptanceCriteria = validateAcceptanceCriteria(input.acceptanceCriteria ?? [])
      const verifyCommands = validateVerifyCommands(input.verifyCommands ?? [])
      const preferredMemberId = input.preferredMemberId === undefined || input.preferredMemberId === null
        ? null
        : requireId(input.preferredMemberId, 'preferredMemberId')
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        requireRequirement(projectId, requirementId)
        if (preferredMemberId !== null) {
          const member = requireMember(projectId, preferredMemberId)
          if (member === undefined) throw new LedgerError('MEMBER_NOT_FOUND', 'preferred member is not registered')
          if (ROLE_FOR_TASK_KIND[kind] !== member.role) throw new LedgerError('MEMBER_ROLE_MISMATCH', 'preferred member role does not fit the task')
        }
        if (database.prepare('SELECT id FROM tasks WHERE project_id = ? AND id = ?').get(projectId, id) !== undefined) {
          throw new LedgerError('TASK_EXISTS', 'task id already exists')
        }
        for (const dependency of dependencies) requireTask(projectId, dependency)
        assertNoTaskCycle(projectId, id, dependencies)
        if (decisionRefs.length > 0) {
          const { decisions } = latestPlanDecisionRecord(database, projectId, requirementId)
          const missingDecisionIds = decisionRefs.filter((ref) => !decisions.some((d) => d?.id === ref))
          if (missingDecisionIds.length > 0) {
            throw new LedgerError('INVALID_INPUT', `task references unknown decision id(s): ${missingDecisionIds.join(', ')}`)
          }
        }
        assertKnownRequirementFindingIds(projectId, requirementId, addressesFindingIds)
        const timestamp = now()
        database.prepare(`
          INSERT INTO tasks (
            project_id, id, requirement_id, title, kind, state, in_scope, skills, decision_refs, addresses_finding_ids, acceptance_criteria,
            verify_commands, resources, result, blockers, preferred_member_id, subject_review_id,
            current_attempt_id, member_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, NULL, '[]', ?, NULL, NULL, NULL, ?, ?)
        `).run(projectId, id, requirementId, title, kind, json([...inScope]), json(skills), json(decisionRefs), json(addressesFindingIds), json(acceptanceCriteria),
          json(verifyCommands), json([...resources]), preferredMemberId, timestamp, timestamp)
        const insertDependency = database.prepare(
          'INSERT INTO task_dependencies (project_id, task_id, depends_on_id) VALUES (?, ?, ?)',
        )
        for (const dependency of dependencies) insertDependency.run(projectId, id, dependency)
        return { project: bumpRevision(project), task: requireTask(projectId, id) }
      })
    },

    getTask(projectId, taskId) {
      ensureOpen()
      return requireTask(projectId, taskId)
    },

    listTasks(projectId) {
      requireProject(projectId)
      return database.prepare('SELECT * FROM tasks WHERE project_id = ? ORDER BY rowid ASC').all(projectId).map(taskFromRow)
    },

    getTaskDependencies(projectId, taskId) {
      requireTask(projectId, taskId)
      return dependenciesOfTask(projectId, taskId).map(task => task.id)
    },

    updatePendingTask(input) {
      requiredObject(input, 'task edit input')
      const projectId = requireId(input.projectId)
      const taskId = requireId(input.taskId)
      const patch = requiredObject(input.patch, 'task patch')
      const allowed = ['title', 'dependencies', 'inScope', 'skills', 'decisionRefs', 'addressesFindingIds', 'acceptanceCriteria', 'verifyCommands', 'resources']
      if (Object.keys(patch).length === 0 || Object.keys(patch).some(field => !allowed.includes(field))) {
        throw new LedgerError('INVALID_INPUT', `task.edit accepts only: ${allowed.join(', ')}`)
      }
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        const task = requireTask(projectId, taskId)
        if (task.state !== 'pending') throw new LedgerError('INVALID_STATE', 'only a pending task may be edited')
        let dependencies = dependenciesOfTask(projectId, taskId).map(dependency => dependency.id)
        if (Object.hasOwn(patch, 'dependencies')) {
          if (!Array.isArray(patch.dependencies) || patch.dependencies.length > 128
            || new Set(patch.dependencies).size !== patch.dependencies.length) {
            throw new LedgerError('INVALID_INPUT', 'dependencies must be a unique array of at most 128 task ids')
          }
          patch.dependencies.forEach(dependency => requireId(dependency, 'dependency id'))
          if (patch.dependencies.includes(taskId)) throw new LedgerError('INVALID_INPUT', 'a task cannot depend on itself')
          for (const dependency of patch.dependencies) requireTask(projectId, dependency)
          if (task.kind === 'review' && (dependencies.length !== patch.dependencies.length || dependencies.some(id => !patch.dependencies.includes(id)))
            && database.prepare('SELECT 1 FROM reviews WHERE project_id = ? AND task_id = ? LIMIT 1').get(projectId, taskId)) {
            throw new LedgerError('INVALID_STATE', 'a recorded review must retain its original targets')
          }
          assertNoTaskCycle(projectId, taskId, patch.dependencies)
          dependencies = [...patch.dependencies]
        }
        const title = Object.hasOwn(patch, 'title') ? requireText(patch.title, 'task title', 500) : task.title
        let inScope = task.inScope
        if (Object.hasOwn(patch, 'inScope')) {
          if (!Array.isArray(patch.inScope) || patch.inScope.length > 64) {
            throw new LedgerError('INVALID_INPUT', 'inScope must be an array of at most 64 paths')
          }
          patch.inScope.forEach(validateInScopePath)
          inScope = [...patch.inScope]
        }
        const skills = Object.hasOwn(patch, 'skills')
          ? validateSkillNames(patch.skills, 'task.skills')
          : (Array.isArray(task.skills) ? task.skills : [])
        const decisionRefs = Object.hasOwn(patch, 'decisionRefs')
          ? validateDecisionRefs(patch.decisionRefs, 'task.decisionRefs')
          : (Array.isArray(task.decisionRefs) ? task.decisionRefs : [])
        if (Object.hasOwn(patch, 'decisionRefs') && decisionRefs.length > 0) {
          const { decisions } = latestPlanDecisionRecord(database, projectId, task.requirementId)
          const missingDecisionIds = decisionRefs.filter((ref) => !decisions.some((d) => d?.id === ref))
          if (missingDecisionIds.length > 0) {
            throw new LedgerError('INVALID_INPUT', `task references unknown decision id(s): ${missingDecisionIds.join(', ')}`)
          }
        }
        const addressesFindingIds = Object.hasOwn(patch, 'addressesFindingIds')
          ? validateFindingIds(patch.addressesFindingIds, 'task.addressesFindingIds')
          : (Array.isArray(task.addressesFindingIds) ? task.addressesFindingIds : [])
        if (Object.hasOwn(patch, 'addressesFindingIds')) {
          assertKnownRequirementFindingIds(projectId, task.requirementId, addressesFindingIds)
        }
        const acceptanceCriteria = Object.hasOwn(patch, 'acceptanceCriteria')
          ? validateAcceptanceCriteria(patch.acceptanceCriteria)
          : task.acceptanceCriteria
        const verifyCommands = Object.hasOwn(patch, 'verifyCommands')
          ? validateVerifyCommands(patch.verifyCommands)
          : task.verifyCommands
        let resources = task.resources
        if (Object.hasOwn(patch, 'resources')) {
          if (!Array.isArray(patch.resources) || patch.resources.length > 32
            || patch.resources.some(resource => typeof resource !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(resource))) {
            throw new LedgerError('INVALID_INPUT', 'resources must be an array of at most 32 resource keys')
          }
          resources = [...patch.resources]
        }
        // C02: Prevent task.edit from eroding criteria/commands inherited across single or multi-level supersede chains.
        if (Object.hasOwn(patch, 'acceptanceCriteria') || Object.hasOwn(patch, 'verifyCommands')) {
          const sameReq = database.prepare('SELECT * FROM tasks WHERE project_id = ? AND requirement_id = ?')
            .all(projectId, task.requirementId)
            .map(taskFromRow)
          const byId = new Map(sameReq.map((t) => [t.id, t.id === taskId ? { ...t, acceptanceCriteria, verifyCommands } : t]))
          for (const candidate of sameReq) {
            if (candidate.state !== 'cancelled' || !Array.isArray(candidate.supersededBy) || candidate.supersededBy.length === 0) continue
            assertSupersedeObligationsCovered({
              sourceTask: candidate,
              replacementIds: candidate.supersededBy,
              tasksById: byId,
              errorCode: 'INVALID_STATE',
              contextLabel: `editing ${taskId}`,
            })
          }
        }
        database.prepare(`
          UPDATE tasks SET title = ?, in_scope = ?, skills = ?, decision_refs = ?, addresses_finding_ids = ?, acceptance_criteria = ?, verify_commands = ?, resources = ?,
            updated_at = ? WHERE project_id = ? AND id = ?
        `).run(title, json(inScope), json(skills), json(decisionRefs), json(addressesFindingIds), json(acceptanceCriteria), json(verifyCommands), json(resources), now(), projectId, taskId)
        if (Object.hasOwn(patch, 'dependencies')) {
          database.prepare('DELETE FROM task_dependencies WHERE project_id = ? AND task_id = ?').run(projectId, taskId)
          const insert = database.prepare('INSERT INTO task_dependencies (project_id, task_id, depends_on_id) VALUES (?, ?, ?)')
          for (const dependency of dependencies) insert.run(projectId, taskId, dependency)
        }
        return { project: bumpRevision(project), task: requireTask(projectId, taskId) }
      })
    },

    upsertPlan(input) {
      requiredObject(input, 'plan input')
      const projectId = requireId(input.projectId)
      const id = requireId(input.id ?? randomUUID(), 'plan id')
      const goal = requireText(input.goal, 'plan goal', 4000)
      const requirementId = input.requirementId === undefined || input.requirementId === null
        ? null
        : requireId(input.requirementId, 'requirementId')
      if (!Array.isArray(input.steps) || input.steps.length === 0 || input.steps.length > 128) {
        throw new LedgerError('INVALID_INPUT', 'plan steps must be a non-empty array of at most 128 steps')
      }
      const seen = new Set()
      const steps = input.steps.map((step, index) => {
        requiredObject(step, `steps[${index}]`)
        const stepId = requireId(step.id, `steps[${index}].id`)
        if (seen.has(stepId)) throw new LedgerError('INVALID_INPUT', 'plan step ids must be unique')
        seen.add(stepId)
        const taskIds = step.taskIds ?? []
        if (!Array.isArray(taskIds) || taskIds.length > 64) throw new LedgerError('INVALID_INPUT', `steps[${index}].taskIds must be an array`)
        taskIds.forEach(taskId => requireId(taskId, `steps[${index}].taskIds`))
        const dependencies = step.dependencies ?? []
        if (!Array.isArray(dependencies) || dependencies.length > 64) {
          throw new LedgerError('INVALID_INPUT', `steps[${index}].dependencies must be an array`)
        }
        dependencies.forEach(dependency => requireId(dependency, `steps[${index}].dependencies`))
        return {
          id: stepId,
          text: requireText(step.text, `steps[${index}].text`, 2000),
          taskIds,
          dependencies,
          state: requireEnum(step.state ?? 'planned', PLAN_STEP_STATES, `steps[${index}].state`),
        }
      })
      for (const step of steps) {
        for (const dependency of step.dependencies) {
          if (!seen.has(dependency)) throw new LedgerError('INVALID_INPUT', 'plan step dependency does not exist')
        }
      }
      const waiting = input.waiting ?? []
      if (!Array.isArray(waiting) || waiting.length > 128 || waiting.some(item => typeof item !== 'string' || item.length > 2000)) {
        throw new LedgerError('INVALID_INPUT', 'plan waiting must be an array of at most 128 strings')
      }
      const nextStepId = input.nextStepId === undefined || input.nextStepId === null
        ? null
        : requireId(input.nextStepId, 'nextStepId')
      if (nextStepId !== null && !seen.has(nextStepId)) throw new LedgerError('INVALID_INPUT', 'nextStepId must reference a plan step')
      const rawDecisions = input.decisions ?? []
      if (!Array.isArray(rawDecisions) || rawDecisions.length > 64) {
        throw new LedgerError('INVALID_INPUT', 'plan decisions must be an array of at most 64 items')
      }
      const decisionSeen = new Set()
      const normalizedDecisions = rawDecisions.map((decision, index) => {
        requiredObject(decision, `decisions[${index}]`)
        const decisionId = requireId(decision.id, `decisions[${index}].id`)
        if (decisionSeen.has(decisionId)) throw new LedgerError('INVALID_INPUT', `plan decision ids must be unique (${decisionId})`)
        decisionSeen.add(decisionId)
        const status = requireEnum(decision.status ?? 'pending', ['pending', 'decided'], `decisions[${index}].status`)
        const question = requireText(decision.question, `decisions[${index}].question`, 2000)
        const affectedInput = decision.affectedTaskIds ?? []
        if (!Array.isArray(affectedInput) || affectedInput.length > 128) {
          throw new LedgerError('INVALID_INPUT', `decisions[${index}].affectedTaskIds must be an array of at most 128 task ids`)
        }
        const affectedTaskIds = [...new Set(affectedInput.map((tid, ti) => requireId(tid, `decisions[${index}].affectedTaskIds[${ti}]`)))]
        if (status === 'decided') {
          const answer = requireText(decision.answer, `decisions[${index}].answer`, 4000)
          const decidedBy = requireText(input.decidedBy ?? 'user', `decisions[${index}].decidedBy`, 200)
          const basisRaw = decision.decisionBasis ?? input.decisionBasis
          if (basisRaw === undefined || basisRaw === null) {
            throw new LedgerError('INVALID_INPUT', `decisions[${index}] ('${decisionId}') requires an explicit decisionBasis when decided`)
          }
          const decisionBasis = requireText(basisRaw, `decisions[${index}].decisionBasis`, 2000)
          const decidedAt = Number.isSafeInteger(decision.decidedAt) ? decision.decidedAt : now()
          return { id: decisionId, question, status, answer, decidedBy, decisionBasis, decidedAt, affectedTaskIds }
        }
        return { id: decisionId, question, status: 'pending', answer: null, decidedBy: null, decisionBasis: null, decidedAt: null, affectedTaskIds }
      })
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        // Plans are stored per requirement. When the caller omits requirementId
        // (e.g. a captain saving a project-level plan with pending decisions),
        // bind to the active requirement (or the project's sole requirement)
        // instead of letting the NOT NULL column fail with an internal error.
        const resolvedRequirementId = requirementId
          ?? project.activeRequirementId
          ?? database.prepare('SELECT id FROM requirements WHERE project_id = ? ORDER BY rowid ASC LIMIT 1').get(projectId)?.id
          ?? null
        if (resolvedRequirementId === null) {
          throw new LedgerError('INVALID_INPUT', 'plan requires requirementId or an existing project requirement')
        }
        requireRequirement(projectId, resolvedRequirementId)
        for (const step of steps) {
          for (const taskId of step.taskIds) {
            const task = requireTask(projectId, taskId)
            if (step.state === 'dispatched') {
              const attempt = database.prepare('SELECT id FROM attempts WHERE project_id = ? AND task_id = ? LIMIT 1')
                .get(projectId, taskId)
              if (attempt === undefined) {
                throw new LedgerError('INVALID_STATE', 'a plan step cannot be dispatched without a real task attempt')
              }
            }
            if (task.requirementId !== resolvedRequirementId) {
              throw new LedgerError('INVALID_INPUT', 'plan step task belongs to another requirement')
            }
          }
        }
        // S02-02 / S03-02: plans own business decision records. Existing task decisionRefs
        // cannot be dropped, and a decided decision automatically associates every task
        // that references it so the decision answer is traceable to all impacted entries.
        const existingTasks = database.prepare('SELECT * FROM tasks WHERE project_id = ? AND requirement_id = ?')
          .all(projectId, resolvedRequirementId).map(taskFromRow)
        const tasksByDecisionId = new Map()
        for (const task of existingTasks) {
          for (const ref of task.decisionRefs ?? []) {
            if (!decisionSeen.has(ref)) {
              throw new LedgerError('INVALID_INPUT', `plan cannot remove decision '${ref}' referenced by task '${task.id}'`)
            }
            if (!tasksByDecisionId.has(ref)) tasksByDecisionId.set(ref, [])
            tasksByDecisionId.get(ref).push(task.id)
          }
        }
        for (const decision of normalizedDecisions) {
          const linked = tasksByDecisionId.get(decision.id) ?? []
          if (linked.length > 0) {
            decision.affectedTaskIds = [...new Set([...(decision.affectedTaskIds ?? []), ...linked])]
          }
        }
        const existing = database.prepare('SELECT * FROM plans WHERE project_id = ? AND id = ?').get(projectId, id)
        const timestamp = now()
        const revision = existing === undefined ? 1 : (existing.revision ?? 1) + 1
        const decisionsJson = json(normalizedDecisions)
        if (existing === undefined) {
          database.prepare(`
            INSERT INTO plans (project_id, id, requirement_id, goal, steps, decisions, next_step_id, waiting, revision, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(projectId, id, resolvedRequirementId, goal, json(steps), decisionsJson, nextStepId, json(waiting), revision, timestamp, timestamp)
        } else {
          database.prepare(`
            UPDATE plans SET requirement_id = ?, goal = ?, steps = ?, decisions = ?, next_step_id = ?, waiting = ?, revision = ?, updated_at = ?
            WHERE project_id = ? AND id = ?
          `).run(resolvedRequirementId, goal, json(steps), decisionsJson, nextStepId, json(waiting), revision, timestamp, projectId, id)
        }
        return { project: bumpRevision(project), plan: planFromRow(database.prepare('SELECT * FROM plans WHERE project_id = ? AND id = ?').get(projectId, id)) }
      })
    },

    getPlan(projectId, requirementId) {
      requireProject(projectId)
      const row = requirementId === undefined
        ? database.prepare('SELECT * FROM plans WHERE project_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1').get(projectId)
        : database.prepare(`SELECT * FROM plans WHERE project_id = ? AND requirement_id = ?
            ORDER BY updated_at DESC, rowid DESC LIMIT 1`).get(projectId, requireId(requirementId))
      return planFromRow(row)
    },

    listPlans(projectId) {
      requireProject(projectId)
      return database.prepare('SELECT * FROM plans WHERE project_id = ? ORDER BY updated_at DESC').all(projectId).map(planFromRow)
    },

    // ---- members -----------------------------------------------------------

    upsertMember(input) {
      requiredObject(input, 'member input')
      const projectId = requireId(input.projectId)
      const id = requireId(input.id, 'member id')
      const role = requireEnum(input.role, MEMBER_ROLES, 'member role')
      const activity = requireEnum(input.activity ?? 'unknown', MEMBER_ACTIVITIES, 'member activity')
      const sessionId = input.sessionId === undefined || input.sessionId === null ? null : requireText(input.sessionId, 'sessionId', 400)
      const modelRoute = input.modelRoute === undefined ? null : validateModelRoute(input.modelRoute, 'modelRoute')
      const continuous = input.continuous === true
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        const existing = database.prepare('SELECT * FROM members WHERE project_id = ? AND id = ?').get(projectId, id)
        if (existing === undefined) {
          database.prepare(`
            INSERT INTO members (project_id, id, role, session_id, model_route, activity, current_attempt_id, continuous, observed_at)
            VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)
          `).run(projectId, id, role, sessionId, modelRoute === null ? null : json(modelRoute), activity, continuous ? 1 : 0, now())
        } else {
          if (existing.role !== role) throw new LedgerError('INVALID_INPUT', 'a registered member role cannot change')
          database.prepare(`
            UPDATE members SET session_id = ?, model_route = ?, activity = ?, current_attempt_id = ?, continuous = ?, observed_at = ?
            WHERE project_id = ? AND id = ?
          `).run(sessionId, modelRoute === null ? null : json(modelRoute), activity,
            input.currentAttemptId ?? existing.current_attempt_id ?? null, input.continuous === undefined ? existing.continuous : (continuous ? 1 : 0), now(), projectId, id)
        }
        return {
          project: bumpRevision(project),
          member: memberFromRow(database.prepare('SELECT * FROM members WHERE project_id = ? AND id = ?').get(projectId, id)),
        }
      })
    },

    getMember(projectId, memberId) {
      ensureOpen()
      return requireMember(projectId, memberId)
    },

    listMembers(projectId) {
      requireProject(projectId)
      return database.prepare('SELECT * FROM members WHERE project_id = ? ORDER BY rowid ASC').all(projectId).map(memberFromRow)
    },

    /**
     * Host observation of activation/execution lifecycle. This is diagnostic
     * evidence, never a substitute for a task result or quiescence receipt.
     */
    recordMemberObservation({ projectId, memberId, sessionId = null, kind, errorCode = null, stopReason = null, payload = {} }) {
      const project = requireProject(projectId)
      requireMember(projectId, memberId)
      const observedKind = requireEnum(kind, ['started', 'settled', 'failed', 'quiescent', 'unknown'], 'member observation kind')
      const id = randomUUID()
      const observedAt = now()
      database.prepare(`
        INSERT INTO member_observations
          (id, project_id, member_id, session_id, kind, error_code, stop_reason, payload, observed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, project.id, memberId, sessionId === null ? null : requireText(sessionId, 'sessionId', 400),
        observedKind, errorCode === null ? null : requireText(errorCode, 'errorCode', 120),
        stopReason === null ? null : requireText(stopReason, 'stopReason', 120), json(payload), observedAt)
      return memberObservationFromRow(database.prepare('SELECT * FROM member_observations WHERE id = ?').get(id))
    },

    listMemberObservations(projectId, memberId = null) {
      requireProject(projectId)
      if (memberId !== null) requireMember(projectId, memberId)
      const rows = memberId === null
        ? database.prepare('SELECT * FROM member_observations WHERE project_id = ? ORDER BY observed_at DESC, rowid DESC').all(projectId)
        : database.prepare('SELECT * FROM member_observations WHERE project_id = ? AND member_id = ? ORDER BY observed_at DESC, rowid DESC').all(projectId, memberId)
      return rows.map(memberObservationFromRow)
    },

    // Host-only identity binding. Never registered as a model action.
    bindExecutionSession({ projectId, memberId, attemptId, sessionId }) {
      return transaction(() => {
        const project = requireProject(projectId)
        if (project.state !== 'running' || !project.runId) throw new LedgerError('NOT_RUNNING', 'execution admission is closed')
        const member = requireMember(projectId, memberId)
        if (!member) throw new LedgerError('MEMBER_NOT_FOUND', 'member is missing')
        if (member.role !== 'captain') {
          const attempt = requireAttempt(projectId, attemptId)
          const task = requireTask(projectId, attempt.taskId)
          if (!['active', 'reserved'].includes(attempt.state) || attempt.memberId !== memberId || attempt.runId !== project.runId || task.currentAttemptId !== attemptId || member.currentAttemptId !== attemptId) throw new LedgerError('STALE_ATTEMPT', 'execution attempt is no longer current')
          database.prepare('UPDATE attempts SET session_id = ? WHERE id = ?').run(sessionId, attemptId)
        }
        database.prepare('UPDATE members SET session_id = ?, current_attempt_id = ? WHERE project_id = ? AND id = ?').run(sessionId, attemptId, projectId, memberId)
        return { project: bumpRevision(project), member: requireMember(projectId, memberId) }
      })
    },

    assertExecutionLease({ projectId, memberId, attemptId, sessionId, runId, generation }) {
      const project = requireProject(projectId)
      if (project.state !== 'running' || project.runId !== runId) throw new LedgerError('NOT_RUNNING', 'execution admission is closed')
      const member = requireMember(projectId, memberId)
      if (!member || member.sessionId !== sessionId || member.currentAttemptId !== attemptId) throw new LedgerError('STALE_ATTEMPT', 'the persistent session owner changed')
      if (member.role === 'captain') return { project, member, task: null, attempt: null }
      const attempt = requireAttempt(projectId, attemptId)
      const task = requireTask(projectId, attempt.taskId)
      if (!['active', 'reserved'].includes(attempt.state) || attempt.sessionId !== sessionId || attempt.memberId !== memberId || attempt.runId !== runId || attempt.generation !== generation || task.currentAttemptId !== attemptId || task.memberId !== memberId || !['running', 'dispatching'].includes(task.state)) throw new LedgerError('STALE_ATTEMPT', 'the current execution lease has ended')
      const expected = resourceKeysForTask(project, task)
      for (const resource of expected) {
        const lock = database.prepare('SELECT attempt_id FROM resource_locks WHERE project_id = ? AND resource_key = ?').get(projectId, resource.key)
        if (lock?.attempt_id !== attemptId) throw new LedgerError('RESOURCE_BUSY', 'the execution no longer owns its file or resource')
      }
      return { project, member, task, attempt }
    },

    findIdleMember(projectId, role) {
      requireProject(projectId)
      requireEnum(role, MEMBER_ROLES, 'member role')
      const row = database.prepare(`
        SELECT m.* FROM members m
        WHERE m.project_id = ? AND m.role = ? AND m.activity IN ('idle','starting','unknown')
          AND NOT EXISTS (
            SELECT 1 FROM attempts a WHERE a.project_id = m.project_id AND a.member_id = m.id
              AND a.state IN ('reserved','active','stopping','recovery_pending')
          )
        ORDER BY m.rowid ASC LIMIT 1
      `).get(projectId, role)
      return memberFromRow(row)
    },

    // ---- dispatch ----------------------------------------------------------

    explainDispatch({ projectId, taskId, memberId }) {
      const project = requireProject(requireId(projectId))
      const task = requireTask(project.id, requireId(taskId))
      try {
        evaluateDispatch(project, task, memberId ?? null)
        return { blocked: false, blocker: null }
      } catch (error) {
        if (error instanceof LedgerError && error.blocker) return { blocked: true, blocker: error.blocker }
        throw error
      }
    },

    startTask(input) {
      requiredObject(input, 'task start input')
      const projectId = requireId(input.projectId)
      const taskId = requireId(input.taskId)
      const memberId = requireId(input.memberId)
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        const task = requireTask(projectId, taskId)
        const { requirement, member, resourceKeys } = evaluateDispatch(project, task, memberId)
        const attemptId = randomUUID()
        const generation = nextGeneration(projectId, taskId)
        const timestamp = now()
        const startedSeq = appendProjectEvent(projectId, 'attempt.started', 'attempt', attemptId, { taskId, memberId })
        database.prepare(`
          INSERT INTO attempts (id, project_id, task_id, member_id, session_id, run_id, generation, state, started_at, started_seq)
          VALUES (?, ?, ?, ?, NULL, ?, ?, 'active', ?, ?)
        `).run(attemptId, projectId, taskId, memberId, project.runId, generation, timestamp, startedSeq)
        upsertAttemptContext(projectId, attemptId, requirement.specVersion ?? 1, [])
        database.prepare(`
          UPDATE tasks SET state = 'running', current_attempt_id = ?, member_id = ?, updated_at = ?
          WHERE project_id = ? AND id = ?
        `).run(attemptId, memberId, timestamp, projectId, taskId)
        database.prepare(`UPDATE requirements SET state = 'active', updated_at = ? WHERE project_id = ? AND id = ? AND state = 'pending'`)
          .run(timestamp, projectId, task.requirementId)
        database.prepare('UPDATE projects SET active_requirement_id = ? WHERE id = ?').run(task.requirementId, projectId)
        const insertLock = database.prepare(`
          INSERT INTO resource_locks (project_id, resource_key, attempt_id, task_id, kind, path, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        for (const resource of resourceKeys) {
          insertLock.run(projectId, resource.key, attemptId, taskId, resource.kind, resource.path, timestamp)
        }
        setMemberActivity(projectId, memberId, 'running', attemptId)
        return {
          project: bumpRevision(project),
          task: requireTask(projectId, taskId),
          attempt: requireAttempt(projectId, attemptId),
          requirement,
        }
      })
    },

    reserveDispatch(input) {
      requiredObject(input, 'dispatch input')
      const projectId = requireId(input.projectId)
      const taskId = requireId(input.taskId)
      const memberId = requireId(input.memberId, 'memberId')
      const handoffPackage = input.handoffPackage
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        const task = requireTask(projectId, taskId)
        const { requirement, member, resourceKeys } = evaluateDispatch(project, task, memberId)
        if (member === undefined) throw new LedgerError('MEMBER_NOT_FOUND', 'dispatch requires a registered member')
        const attemptId = randomUUID()
        const generation = nextGeneration(projectId, taskId)
        const timestamp = now()
        const startedSeq = appendProjectEvent(projectId, 'attempt.reserved', 'attempt', attemptId, { taskId, memberId })
        database.prepare(`
          INSERT INTO attempts (id, project_id, task_id, member_id, session_id, run_id, generation, state, started_at, started_seq)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?)
        `).run(attemptId, projectId, taskId, memberId, member.sessionId, project.runId, generation, timestamp, startedSeq)
        upsertAttemptContext(projectId, attemptId, requirement.specVersion ?? 1, [])
        database.prepare(`
          UPDATE tasks SET state = 'dispatching', current_attempt_id = ?, member_id = ?, updated_at = ?
          WHERE project_id = ? AND id = ?
        `).run(attemptId, memberId, timestamp, projectId, taskId)
        database.prepare(`UPDATE requirements SET state = 'active', updated_at = ? WHERE project_id = ? AND id = ? AND state = 'pending'`)
          .run(timestamp, projectId, task.requirementId)
        database.prepare('UPDATE projects SET active_requirement_id = ? WHERE id = ?').run(task.requirementId, projectId)
        const insertLock = database.prepare(`
          INSERT INTO resource_locks (project_id, resource_key, attempt_id, task_id, kind, path, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        for (const resource of resourceKeys) {
          insertLock.run(projectId, resource.key, attemptId, taskId, resource.kind, resource.path, timestamp)
        }
        const effectiveHandoff = handoffPackage ?? buildHandoffPackage(project, task, null)
        const handoffId = createHandoffRow(projectId, 'captain_assignment', null, taskId, attemptId, effectiveHandoff)
        const outboxId = insertOutbox(projectId, 'dispatch', attemptId, { taskId, memberId, handoffId })
        setMemberActivity(projectId, memberId, 'starting', attemptId)
        return {
          project: bumpRevision(project),
          task: requireTask(projectId, taskId),
          attempt: requireAttempt(projectId, attemptId),
          outboxId,
          handoffId,
        }
      })
    },

    recordDispatchAccepted({ projectId, expectedRevision, attemptId, hostMessageId, sessionId }) {
      const attemptKey = requireId(attemptId)
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, expectedRevision)
        const attempt = requireAttempt(projectId, attemptKey)
        if (attempt.state !== 'reserved') throw new LedgerError('STALE_ATTEMPT', 'dispatch reservation is no longer current')
        const task = requireTask(projectId, attempt.taskId)
        if (task.currentAttemptId !== attempt.id) throw new LedgerError('STALE_ATTEMPT', 'attempt is not the current task owner')
        const timestamp = now()
        const startedSeq = appendProjectEvent(projectId, 'attempt.started', 'attempt', attempt.id, { taskId: attempt.taskId, memberId: attempt.memberId })
        database.prepare(`
          UPDATE attempts SET state = 'active', session_id = ?, host_message_id = ?, started_at = ?, started_seq = ? WHERE id = ?
        `).run(sessionId === undefined ? attempt.sessionId ?? null : requireText(sessionId, 'sessionId', 400),
          requireText(hostMessageId, 'hostMessageId', 400), timestamp, startedSeq, attempt.id)
        database.prepare(`
          UPDATE tasks SET state = 'running', updated_at = ? WHERE project_id = ? AND id = ?
        `).run(timestamp, projectId, attempt.taskId)
        setMemberActivity(projectId, attempt.memberId, 'running', attempt.id)
        database.prepare(`
          UPDATE outbox SET state = 'completed', host_message_id = ?, updated_at = ? WHERE project_id = ? AND attempt_id = ? AND kind = 'dispatch'
        `).run(hostMessageId, timestamp, projectId, attempt.id)
        return { project: bumpRevision(project), task: requireTask(projectId, attempt.taskId), attempt: requireAttempt(projectId, attempt.id) }
      })
    },

    recordDispatchFailed({ projectId, expectedRevision, attemptId, code, outcome }) {
      const attemptKey = requireId(attemptId)
      const result = requireEnum(outcome, ['rejected', 'uncertain'], 'dispatch outcome')
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, expectedRevision)
        const attempt = requireAttempt(projectId, attemptKey)
        if (!['reserved', 'active'].includes(attempt.state)) throw new LedgerError('STALE_ATTEMPT', 'dispatch attempt is no longer current')
        const timestamp = now()
        if (result === 'rejected') {
          database.prepare(`UPDATE attempts SET state = 'revoked', ended_at = ?, quiescent_at = ? WHERE id = ?`)
            .run(timestamp, timestamp, attempt.id)
          database.prepare(`
            UPDATE tasks SET state = 'pending', current_attempt_id = NULL, member_id = NULL, updated_at = ?
            WHERE project_id = ? AND id = ?
          `).run(timestamp, projectId, attempt.taskId)
          releaseResourceLocks(projectId, attempt.id)
          setMemberActivity(projectId, attempt.memberId, 'idle', null)
          database.prepare(`
            UPDATE outbox SET state = 'failed', error_code = ?, updated_at = ? WHERE project_id = ? AND attempt_id = ? AND kind = 'dispatch'
          `).run(typeof code === 'string' ? code.slice(0, 120) : 'DISPATCH_REJECTED', timestamp, projectId, attempt.id)
        } else {
          database.prepare(`UPDATE attempts SET state = 'recovery_pending' WHERE id = ?`).run(attempt.id)
          database.prepare(`UPDATE tasks SET state = 'recovery_pending', updated_at = ? WHERE project_id = ? AND id = ?`)
            .run(timestamp, projectId, attempt.taskId)
          setMemberActivity(projectId, attempt.memberId, 'unknown', attempt.id)
          database.prepare(`
            UPDATE outbox SET state = 'uncertain', error_code = ?, updated_at = ? WHERE project_id = ? AND attempt_id = ? AND kind = 'dispatch'
          `).run(typeof code === 'string' ? code.slice(0, 120) : 'DISPATCH_UNCERTAIN', timestamp, projectId, attempt.id)
        }
        return {
          project: bumpRevision(project),
          task: requireTask(projectId, attempt.taskId),
          attempt: requireAttempt(projectId, attempt.id),
        }
      })
    },

    finishTask(input) {
      requiredObject(input, 'task result input')
      const projectId = requireId(input.projectId)
      const taskId = requireId(input.taskId)
      const attemptId = requireId(input.attemptId)
      const memberId = requireId(input.memberId)
      const status = requireEnum(input.status, ['completed', 'failed'], 'task result status')
      return transaction(() => {
        const project = requireProject(projectId)
        const task = requireTask(projectId, taskId)
        const attempt = requireAttempt(projectId, attemptId)
        if (attempt.state !== 'active' || task.currentAttemptId !== attemptId
          || attempt.memberId !== memberId || attempt.runId !== project.runId) {
          throw new LedgerError('STALE_ATTEMPT', 'attempt is no longer the current task owner')
        }
        requireProjectRevision(project, input.expectedRevision)
        if (project.state !== 'running') throw new LedgerError('NOT_RUNNING', 'project is not running')
        if (status === 'completed' && ['review', 'critic'].includes(task.kind)) {
          throw new LedgerError('EVIDENCE_REQUIRED', 'review and critic tasks require independently finalized acceptance verdicts')
        }
        if (status === 'completed' && ['verification', 'integration'].includes(task.kind) && input.verifiedQualityEvidence !== true) {
          throw new LedgerError('EVIDENCE_REQUIRED', 'quality tasks require independently verified evidence')
        }
        const timestamp = now()
        const endedSeq = appendProjectEvent(projectId, 'attempt.finished', 'attempt', attemptId, { taskId, status })
        database.prepare('UPDATE attempts SET state = ?, ended_at = ?, ended_seq = ? WHERE id = ?').run(status, timestamp, endedSeq, attemptId)
        database.prepare(`
          UPDATE tasks SET state = ?, current_attempt_id = NULL, member_id = NULL, result = ?, updated_at = ?
          WHERE project_id = ? AND id = ?
        `).run(status, json({
          status,
          summary: typeof input.summary === 'string' ? input.summary.slice(0, 8000) : null,
          evidenceIds: Array.isArray(input.evidenceIds) ? input.evidenceIds : [],
        }), timestamp, projectId, taskId)
        setMemberActivity(projectId, memberId, 'idle', null)
        if (status === 'failed') {
          const failure = isPlainObject(input.failure) ? input.failure : {}
          database.prepare(`
            INSERT INTO failures (project_id, id, task_id, attempt_id, code, summary, evidence_ids, uncertain, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(projectId, randomUUID(), taskId, attemptId,
            requireText(failure.code ?? 'TASK_FAILED', 'failure code', 120),
            requireText(failure.summary ?? 'task failed', 'failure summary', 4000),
            json(Array.isArray(input.evidenceIds) ? input.evidenceIds : []),
            failure.uncertain === true ? 1 : 0, timestamp)
        }
        return { project: bumpRevision(project), task: requireTask(projectId, taskId) }
      })
    },

    /**
     * Host-confirmed quiescence. This is the only path that releases a member's
     * file/resource locks after a terminal result; a member's reported result
     * alone is not evidence that external work stopped.
     */
    recordAttemptQuiescence(input) {
      requiredObject(input, 'quiescence input')
      const projectId = requireId(input.projectId)
      const attemptId = requireId(input.attemptId)
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        const attempt = requireAttempt(projectId, attemptId)
        if (!['completed', 'failed', 'recovery_pending', 'revoked', 'stopping'].includes(attempt.state)) {
          throw new LedgerError('INVALID_STATE', 'attempt is not awaiting quiescence')
        }
        const openActivity = database.prepare(
          "SELECT id FROM execution_activities WHERE project_id = ? AND attempt_id = ? AND state = 'running' LIMIT 1",
        ).get(projectId, attemptId)
        if (openActivity !== undefined) {
          throw new LedgerError('RECOVERY_UNSETTLED', `verification activity ${openActivity.id} is still running; host must confirm process exit before settling`)
        }
        const timestamp = now()
        if (attempt.state === 'recovery_pending' || attempt.state === 'stopping') {
          database.prepare(`UPDATE attempts SET state = 'revoked', ended_at = COALESCE(ended_at, ?), quiescent_at = ? WHERE id = ?`)
            .run(timestamp, timestamp, attempt.id)
          const inv = invalidateDraftsForRevokedAttempt(
            projectId, attempt.id, timestamp, 'review attempt interrupted and invalidated on quiescence settlement',
          )
          const task = requireTask(projectId, attempt.taskId)
          if (!inv.cancelledTask && task.currentAttemptId === attempt.id && ['recovery_pending', 'dispatching'].includes(task.state)) {
            database.prepare(`
              UPDATE tasks SET state = 'pending', current_attempt_id = NULL, member_id = NULL, updated_at = ?
              WHERE project_id = ? AND id = ?
            `).run(timestamp, projectId, attempt.taskId)
          }
        } else {
          database.prepare('UPDATE attempts SET quiescent_at = ? WHERE id = ?').run(timestamp, attempt.id)
        }
        releaseResourceLocks(projectId, attempt.id)
        setMemberActivity(projectId, attempt.memberId, 'idle', null)
        return {
          project: bumpRevision(project),
          task: requireTask(projectId, attempt.taskId),
          attempt: requireAttempt(projectId, attempt.id),
        }
      })
    },

    confirmAttemptQuiescence(input) {
      return api.recordAttemptQuiescence(input)
    },

    // F07: Persistent execution activity tracking across restarts/processes
    recordExecutionActivityStart(input) {
      requiredObject(input, 'execution activity input')
      const id = input.id ? requireId(input.id, 'activityId') : randomUUID()
      const projectId = requireId(input.projectId)
      const attemptId = requireId(input.attemptId, 'attemptId')
      const taskId = requireId(input.taskId, 'taskId')
      const memberId = requireId(input.memberId, 'memberId')
      const kind = requireText(input.kind ?? 'verification', 'activity.kind', 64)
      const operationId = input.operationId ? requireText(String(input.operationId), 'operationId', 128) : null
      const hostPid = Number.isSafeInteger(input.hostPid) && input.hostPid > 0 ? input.hostPid : null
      return transaction(() => {
        requireProject(projectId)
        const ts = now()
        database.prepare(`
          INSERT OR REPLACE INTO execution_activities (
            id, project_id, attempt_id, task_id, member_id, kind, operation_id,
            host_pid, state, exit_proof, settled_at, settled_seq, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', NULL, NULL, NULL, ?, ?)
        `).run(id, projectId, attemptId, taskId, memberId, kind, operationId, hostPid, ts, ts)
        return { id, projectId, attemptId, taskId, memberId, kind, operationId, hostPid, state: 'running', createdAt: ts, updatedAt: ts }
      })
    },

    recordExecutionActivityEnd(input) {
      requiredObject(input, 'execution activity end input')
      const id = requireId(input.id, 'activityId')
      const projectId = requireId(input.projectId)
      const state = ['exited', 'cancelled', 'failed', 'unknown'].includes(input.state) ? input.state : 'exited'
      const exitProof = input.exitProof ? json(input.exitProof) : null
      return transaction(() => {
        requireProject(projectId)
        const ts = now()
        const seq = appendProjectEvent(projectId, 'execution_activity.settled', 'execution_activity', id, { state })
        database.prepare(`
          UPDATE execution_activities
          SET state = ?, exit_proof = COALESCE(?, exit_proof), settled_at = ?, settled_seq = ?, updated_at = ?
          WHERE project_id = ? AND id = ?
        `).run(state, exitProof, ts, seq, ts, projectId, id)
        return { id, projectId, state, settledAt: ts, settledSeq: seq }
      })
    },

    listExecutionActivities(projectId, filter = {}) {
      ensureOpen()
      requireProject(projectId)
      const clauses = ['project_id = ?']
      const params = [projectId]
      if (filter.attemptId) {
        clauses.push('attempt_id = ?')
        params.push(filter.attemptId)
      }
      if (filter.memberId) {
        clauses.push('member_id = ?')
        params.push(filter.memberId)
      }
      if (filter.taskId) {
        clauses.push('task_id = ?')
        params.push(filter.taskId)
      }
      if (filter.openOnly) {
        clauses.push("state = 'running'")
      }
      return database.prepare(`
        SELECT * FROM execution_activities WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC, id ASC
      `).all(...params).map((row) => ({
        id: row.id,
        projectId: row.project_id,
        attemptId: row.attempt_id,
        taskId: row.task_id,
        memberId: row.member_id,
        kind: row.kind,
        operationId: row.operation_id ?? null,
        hostPid: row.host_pid ?? null,
        state: row.state,
        exitProof: parseJson(row.exit_proof, null),
        settledAt: row.settled_at ?? null,
        settledSeq: row.settled_seq ?? null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }))
    },

    reassignTask(input) {
      requiredObject(input, 'reassignment input')
      const projectId = requireId(input.projectId)
      const taskId = requireId(input.taskId)
      const toMemberId = requireId(input.toMemberId, 'toMemberId')
      const reason = requireText(input.reason, 'reassignment reason', 2000)
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        const task = requireTask(projectId, taskId)
        if (!['running', 'dispatching'].includes(task.state) || !task.currentAttemptId) {
          throw new LedgerError('INVALID_STATE', 'only running work can be reassigned')
        }
        const member = requireMember(projectId, toMemberId)
        if (member === undefined) throw new LedgerError('MEMBER_NOT_FOUND', 'target member is not registered')
        if (ROLE_FOR_TASK_KIND[task.kind] !== member.role) throw new LedgerError('MEMBER_ROLE_MISMATCH', 'target member role does not fit the task')
        const attempt = requireAttempt(projectId, task.currentAttemptId)
        if (!['active', 'reserved'].includes(attempt.state)) throw new LedgerError('RECOVERY_UNSETTLED', 'old execution is awaiting host confirmation')
        const timestamp = now()
        database.prepare(`UPDATE attempts SET state = 'stopping' WHERE id = ?`).run(attempt.id)
        database.prepare(`
          UPDATE tasks SET state = 'recovery_pending', preferred_member_id = ?, blockers = ?, updated_at = ?
          WHERE project_id = ? AND id = ?
        `).run(toMemberId, json([{ code: 'REASSIGN_PENDING', toMemberId, reason }]), timestamp, projectId, taskId)
        const handoffId = createHandoffRow(
          projectId, 'reassignment', attempt.id, taskId, null, buildHandoffPackage(project, task, reason),
        )
        return {
          project: bumpRevision(project),
          task: requireTask(projectId, taskId),
          attempt: requireAttempt(projectId, attempt.id),
          handoffId,
        }
      })
    },

    requestRetry(input) {
      requiredObject(input, 'retry input')
      const projectId = requireId(input.projectId)
      const taskId = requireId(input.taskId)
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        const task = requireTask(projectId, taskId)
        if (task.state !== 'failed') throw new LedgerError('INVALID_STATE', 'only a failed task can be retried')
        const open = database.prepare(`
          SELECT id FROM attempts WHERE project_id = ? AND task_id = ? AND state IN ('reserved','active','stopping','recovery_pending') LIMIT 1
        `).get(projectId, taskId)
        if (open !== undefined) throw new LedgerError('RECOVERY_UNSETTLED', 'a previous attempt is still open')
        const lastFailure = failureFromRow(database.prepare(`
          SELECT * FROM failures WHERE project_id = ? AND task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1
        `).get(projectId, taskId))
        if (lastFailure?.uncertain) {
          throw new LedgerError('RETRY_UNSAFE', 'the previous failure has an unknown external side effect; a human must decide')
        }
        const failedAttempts = database.prepare(`
          SELECT COUNT(*) AS count FROM attempts WHERE project_id = ? AND task_id = ? AND state = 'failed'
        `).get(projectId, taskId)?.count ?? 0
        const retriesUsed = Math.max(0, failedAttempts - 1)
        const limit = settingsOf(project).budget.maxSafeRetriesPerTask
        if (retriesUsed >= limit) throw new LedgerError('BUDGET_EXHAUSTED', 'safe retry budget for this task is exhausted')
        database.prepare(`
          UPDATE tasks SET state = 'pending', result = NULL, blockers = '[]', updated_at = ? WHERE project_id = ? AND id = ?
        `).run(now(), projectId, taskId)
        return {
          project: bumpRevision(project),
          task: requireTask(projectId, taskId),
          retriesUsed: retriesUsed + 1,
          retryLimit: limit,
        }
      })
    },

    supersedeTask(input) {
      requiredObject(input, 'supersede input')
      const projectId = requireId(input.projectId)
      const taskId = requireId(input.taskId)
      const reason = requireText(input.reason, 'supersede reason', 2000)
      if (!Array.isArray(input.replacementTaskIds) || input.replacementTaskIds.length === 0 || input.replacementTaskIds.length > 16) {
        throw new LedgerError('INVALID_INPUT', 'replacementTaskIds must be a non-empty array of at most 16 task ids')
      }
      const replacementIds = [...new Set(input.replacementTaskIds.map((id) => requireId(id, 'replacementTaskId')))]
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        const task = requireTask(projectId, taskId)
        if (!['failed', 'pending', 'blocked'].includes(task.state)) {
          throw new LedgerError('INVALID_STATE', 'only a failed, pending, or blocked task can be superseded')
        }
        const open = database.prepare(`
          SELECT id FROM attempts WHERE project_id = ? AND task_id = ?
            AND (state IN ('reserved','active','stopping','recovery_pending') OR quiescent_at IS NULL) LIMIT 1
        `).get(projectId, taskId)
        if (open !== undefined) {
          throw new LedgerError('RECOVERY_UNSETTLED', 'a previous attempt is still open or awaiting quiescence')
        }
        const lastFailure = failureFromRow(database.prepare(`
          SELECT * FROM failures WHERE project_id = ? AND task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1
        `).get(projectId, taskId))
        if (lastFailure?.uncertain) {
          throw new LedgerError('RETRY_UNSAFE', 'the previous failure has an unknown external side effect; a human must decide before superseding')
        }
        const sameReqTasks = database.prepare('SELECT * FROM tasks WHERE project_id = ? AND requirement_id = ?')
          .all(projectId, task.requirementId)
          .map(taskFromRow)
        const byId = new Map(sameReqTasks.map((t) => [t.id, t]))
        // Collect ancestors (transitive dependencies) of task so an already-completed upstream task cannot supersede downstream work
        const ancestors = new Set()
        const depStack = dependenciesOfTask(projectId, taskId).map((d) => d.id)
        while (depStack.length > 0) {
          const depId = depStack.pop()
          if (ancestors.has(depId)) continue
          ancestors.add(depId)
          for (const parent of dependenciesOfTask(projectId, depId)) depStack.push(parent.id)
        }
        const replacements = replacementIds.map((repId) => {
          if (repId === taskId) throw new LedgerError('INVALID_INPUT', 'a task cannot supersede itself')
          const rep = byId.get(repId)
          if (!rep) throw new LedgerError('INVALID_INPUT', `replacement task '${repId}' does not exist in requirement ${task.requirementId}`)
          if (rep.state === 'cancelled') throw new LedgerError('INVALID_INPUT', `replacement task '${repId}' is cancelled`)
          if (rep.state === 'completed') throw new LedgerError('INVALID_INPUT', `replacement task '${repId}' is already completed; create a new task to replace failed or pending work`)
          if (ancestors.has(repId)) throw new LedgerError('INVALID_INPUT', `replacement task '${repId}' is an upstream dependency of '${taskId}'`)
          return rep
        })
        // Guard against superseding cycles
        const stack = [...replacementIds]
        const visited = new Set()
        while (stack.length > 0) {
          const curId = stack.pop()
          if (curId === taskId) throw new LedgerError('INVALID_INPUT', 'task superseding would form a cycle')
          if (visited.has(curId)) continue
          visited.add(curId)
          const cur = byId.get(curId)
          for (const nextId of cur?.supersededBy ?? []) stack.push(nextId)
        }
        // C02: Validate eligible replacement kinds and transitive effective leaf coverage via shared obligations module.
        assertSupersedeObligationsCovered({
          sourceTask: task,
          replacementIds,
          tasksById: byId,
          errorCode: 'INVALID_INPUT',
          contextLabel: 'replacement tasks',
        })
        database.prepare(`
          UPDATE tasks SET state = 'cancelled', superseded_by = ?, superseded_reason = ?, blockers = '[]', updated_at = ?
          WHERE project_id = ? AND id = ?
        `).run(json(replacementIds), reason, now(), projectId, taskId)
        return {
          project: bumpRevision(project),
          task: requireTask(projectId, taskId),
        }
      })
    },

    recordRestatement(input) {
      requiredObject(input, 'restatement input')
      const projectId = requireId(input.projectId)
      const taskId = requireId(input.taskId)
      const attemptId = requireId(input.attemptId)
      const attempt = requireAttempt(projectId, attemptId)
      const task = requireTask(projectId, taskId)
      if (attempt.state !== 'active' || task.currentAttemptId !== attemptId) {
        throw new LedgerError('STALE_ATTEMPT', 'restatement requires the current active attempt')
      }
      if (!['work', 'implementation', 'verification', 'repair', 'integration'].includes(task.kind)) {
        throw new LedgerError('INVALID_STATE', 'this task kind has no pre-work restatement')
      }
      const restatement = {
        implements: requireText(input.implements, 'restatement.implements', 4000),
        acceptance: requireText(input.acceptance, 'restatement.acceptance', 4000),
        excluded: requireText(input.excluded, 'restatement.excluded', 4000),
        acknowledgedAt: now(),
      }
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        database.prepare('UPDATE attempts SET restatement = ? WHERE id = ?').run(json(restatement), attemptId)
        return { project: bumpRevision(project), attempt: requireAttempt(projectId, attemptId) }
      })
    },

    getAttempt(projectId, attemptId) {
      ensureOpen()
      return requireAttempt(projectId, attemptId)
    },

    recordAttemptContext(input) {
      requiredObject(input, 'attempt context input')
      const projectId = requireId(input.projectId)
      const attemptId = requireId(input.attemptId)
      const normativeRefs = input.normativeRefs === undefined
        ? undefined
        : validateNormativeRefs(input.normativeRefs)
      return transaction(() => {
        requireProject(projectId)
        const attempt = requireAttempt(projectId, attemptId)
        const task = requireTask(projectId, attempt.taskId)
        const req = requireRequirement(projectId, task.requirementId)
        const existing = readAttemptContext(projectId, attemptId)
        const specVersion = Number.isSafeInteger(input.specVersion)
          ? input.specVersion
          : (existing?.specVersion ?? req.specVersion ?? 1)
        return upsertAttemptContext(projectId, attemptId, specVersion, normativeRefs)
      })
    },

    getAttemptContext(projectId, attemptId) {
      ensureOpen()
      requireProject(projectId)
      return readAttemptContext(projectId, requireId(attemptId))
    },

    // I15: Archive manifest integrity records (body & full SHA-256 bound to ledger)
    recordArchiveManifest({ projectId, requirementId, snapshotId, specVersion = 1, specPath, bodySha256, fullSha256 }) {
      const pid = requireId(projectId, 'projectId')
      const rid = requireId(requirementId, 'requirementId')
      const sid = requireId(snapshotId, 'snapshotId')
      const ver = Number.isSafeInteger(specVersion) && specVersion >= 1 ? specVersion : 1
      const pathText = requireText(specPath, 'specPath', 512)
      const bodyHash = requireText(bodySha256, 'bodySha256', 128).toLowerCase()
      const fullHash = requireText(fullSha256, 'fullSha256', 128).toLowerCase()
      return transaction(() => {
        requireProject(pid)
        const ts = now()
        database.prepare(`
          INSERT INTO archive_manifests (project_id, requirement_id, snapshot_id, spec_version, spec_path, file_path, body_sha256, full_sha256, archived_at, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (project_id, requirement_id, snapshot_id, spec_version) DO UPDATE SET
            spec_path = excluded.spec_path,
            file_path = excluded.file_path,
            body_sha256 = excluded.body_sha256,
            full_sha256 = excluded.full_sha256,
            archived_at = excluded.archived_at,
            updated_at = excluded.updated_at
        `).run(pid, rid, sid, ver, pathText, pathText, bodyHash, fullHash, ts, ts, ts)
        return { projectId: pid, requirementId: rid, snapshotId: sid, specVersion: ver, specPath: pathText, bodySha256: bodyHash, fullSha256: fullHash, archivedAt: ts }
      })
    },

    getArchiveManifest({ projectId, requirementId, snapshotId, specVersion = 1 }) {
      ensureOpen()
      const pid = requireId(projectId, 'projectId')
      const rid = requireId(requirementId, 'requirementId')
      const sid = requireId(snapshotId, 'snapshotId')
      const ver = Number.isSafeInteger(specVersion) && specVersion >= 1 ? specVersion : 1
      const row = database.prepare(`
        SELECT * FROM archive_manifests
        WHERE project_id = ? AND requirement_id = ? AND snapshot_id = ? AND spec_version = ?
      `).get(pid, rid, sid, ver)
      if (!row) return null
      return {
        projectId: row.project_id,
        requirementId: row.requirement_id,
        snapshotId: row.snapshot_id,
        specVersion: row.spec_version,
        specPath: row.spec_path,
        bodySha256: row.body_sha256,
        fullSha256: row.full_sha256,
        archivedAt: row.archived_at,
      }
    },

    listAttempts(projectId, taskId) {
      requireProject(projectId)
      const rows = taskId === undefined
        ? database.prepare('SELECT * FROM attempts WHERE project_id = ? ORDER BY rowid ASC').all(projectId)
        : database.prepare('SELECT * FROM attempts WHERE project_id = ? AND task_id = ? ORDER BY rowid ASC')
          .all(projectId, requireId(taskId))
      return rows.map(attemptFromRow)
    },

    // ---- requirement PR lifecycle -----------------------------------------

    setRequirementPr(input) {
      requiredObject(input, 'requirement PR input')
      const projectId = requireId(input.projectId)
      const requirementId = requireId(input.requirementId)
      const pr = requiredObject(input.pr, 'pr')
      const state = requireEnum(pr.state, PR_STATES, 'pr.state')
      const record = {
        id: requireId(pr.id, 'pr.id'),
        owner: requireText(pr.owner, 'pr.owner', 200),
        repo: requireText(pr.repo, 'pr.repo', 200),
        number: Number.isSafeInteger(pr.number) && pr.number > 0 ? pr.number : null,
        url: requireText(pr.url, 'pr.url', 2048),
        headCommit: requireText(pr.headCommit, 'pr.headCommit', 64),
        baseCommit: requireText(pr.baseCommit, 'pr.baseCommit', 64),
        state,
        feedback: Array.isArray(pr.feedback) ? pr.feedback : [],
        feedbackTruncated: pr.feedbackTruncated === true,
        feedbackDecision: isPlainObject(pr.feedbackDecision) ? pr.feedbackDecision : null,
        mergeNotice: pr.mergeNotice ?? null,
      }
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        requireRequirement(projectId, requirementId)
        database.prepare('UPDATE requirements SET pr = ?, state = ?, updated_at = ? WHERE project_id = ? AND id = ?')
          .run(json(record), state === 'awaiting_merge' ? 'awaiting_merge' : 'active', now(), projectId, requirementId)
        let updatedProject = project
        if (state === 'awaiting_merge' && project.activeRequirementId === requirementId) {
          database.prepare('UPDATE projects SET active_requirement_id = NULL WHERE id = ?').run(projectId)
          updatedProject = requireProject(projectId)
        }
        return { project: bumpRevision(project), requirement: requireRequirement(projectId, requirementId) }
      })
    },

    recordPrFeedbackDecision(input) {
      requiredObject(input, 'feedback decision input')
      const projectId = requireId(input.projectId)
      const requirementId = requireId(input.requirementId)
      const prId = requireId(input.prId, 'prId')
      const decision = requireEnum(input.decision, ['repair', 'defer'], 'feedback decision')
      const feedbackIds = input.feedbackIds
      if (!Array.isArray(feedbackIds) || feedbackIds.length === 0 || feedbackIds.length > 128) {
        throw new LedgerError('INVALID_INPUT', 'feedbackIds must be a non-empty array of at most 128 ids')
      }
      const normalizedIds = feedbackIds.map((id) => {
        if (!Number.isSafeInteger(id) || id <= 0) {
          throw new LedgerError('INVALID_INPUT', 'feedback ids must be positive safe integers')
        }
        return id
      })
      if (new Set(normalizedIds).size !== normalizedIds.length) {
        throw new LedgerError('INVALID_INPUT', 'feedback ids must be unique')
      }
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        const requirement = requireRequirement(projectId, requirementId)
        if (!requirement.pr) throw new LedgerError('PR_NOT_FOUND', 'requirement has no recorded PR')
        if (requirement.pr.id !== prId) throw new LedgerError('PR_NOT_FOUND', 'PR does not match the requirement')
        if (requirement.pr.state === 'merged') throw new LedgerError('INVALID_STATE', 'feedback decisions cannot change a merged PR')
        const known = new Set((requirement.pr.feedback ?? []).map((item) => item?.id))
        for (const id of normalizedIds) {
          if (!known.has(id)) throw new LedgerError('FEEDBACK_NOT_FOUND', 'feedback item is not part of the last fetched PR feedback')
        }
        const pr = {
          ...requirement.pr,
          feedbackDecision: {
            feedbackIds: normalizedIds,
            decision,
            decidedAt: now(),
          },
        }
        database.prepare('UPDATE requirements SET pr = ?, updated_at = ? WHERE project_id = ? AND id = ?')
          .run(json(pr), now(), projectId, requirementId)
        return { project: bumpRevision(project), requirement: requireRequirement(projectId, requirementId) }
      })
    },

    recordUserMergeNotice(input) {
      requiredObject(input, 'merge notice input')
      const projectId = requireId(input.projectId)
      const requirementId = requireId(input.requirementId)
      const prId = requireId(input.prId, 'prId')
      const headCommit = requireText(input.headCommit, 'headCommit', 64)
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        const requirement = requireRequirement(projectId, requirementId)
        if (!requirement.pr) throw new LedgerError('PR_NOT_FOUND', 'requirement has no recorded PR')
        if (requirement.pr.id !== prId) throw new LedgerError('PR_NOT_FOUND', 'PR does not match the requirement')
        if (requirement.pr.headCommit !== headCommit) {
          throw new LedgerError('VERSION_MISMATCH', 'the user-reported merge commit does not match the accepted version')
        }
        // The host must have verified the merge with a real read before calling
        // this; the ledger only records the verified fact and unlocks dependencies.
        const pr = { ...requirement.pr, state: 'merged', mergeNotice: { headCommit, recordedAt: now() } }
        database.prepare('UPDATE requirements SET pr = ?, state = \'completed\', updated_at = ? WHERE project_id = ? AND id = ?')
          .run(json(pr), now(), projectId, requirementId)
        if (project.activeRequirementId === requirementId) {
          database.prepare('UPDATE projects SET active_requirement_id = NULL WHERE id = ?').run(projectId)
        }
        return { project: bumpRevision(project), requirement: requireRequirement(projectId, requirementId) }
      })
    },

    // ---- messages ----------------------------------------------------------

    enqueueMessage(input) {
      requiredObject(input, 'message input')
      const projectId = requireId(input.projectId)
      const id = randomUUID()
      const senderId = requireId(input.senderId, 'senderId')
      const recipientId = requireId(input.recipientId, 'recipientId')
      const type = requireEnum(input.type, MESSAGE_TYPES, 'message type')
      const body = requireText(input.body, 'message body', 65_536)
      const taskId = input.taskId === undefined || input.taskId === null ? null : requireId(input.taskId, 'taskId')
      const attemptId = input.attemptId === undefined || input.attemptId === null ? null : requireId(input.attemptId, 'attemptId')
      const idempotencyKey = input.idempotencyKey === undefined || input.idempotencyKey === null
        ? null
        : requireText(input.idempotencyKey, 'idempotencyKey', 200)
      return transaction(() => {
        const project = requireProject(projectId)
        const bytes = byteLength(body)
        const queue = settingsOf(project).queue
        if (bytes > queue.maxMessageBytes) {
          throw new LedgerError('MESSAGE_TOO_LARGE', `message exceeds the ${queue.maxMessageBytes}-byte single message limit`)
        }
        if (idempotencyKey !== null) {
          const existing = database.prepare(`
            SELECT * FROM messages WHERE project_id = ? AND sender_id = ? AND idempotency_key = ?
          `).get(projectId, senderId, idempotencyKey)
          if (existing !== undefined) {
            return { message: messageFromRow(existing), stats: queueStats(project, recipientId), duplicate: true }
          }
        }
        if (attemptId !== null) {
          const attempt = requireAttempt(projectId, attemptId)
          if (attempt.memberId !== senderId && type !== 'stop') {
            throw new LedgerError('FORBIDDEN', 'a member may only send from its own attempt')
          }
          if (taskId !== null && attempt.taskId !== taskId) throw new LedgerError('INVALID_INPUT', 'attempt does not belong to the message task')
        }
        const stats = queueStats(project, recipientId)
        if (type === 'stop') {
          if (stats.stopMessages >= stats.maxMessages) {
            throw new LedgerError('QUEUE_BACKPRESSURE', 'the stop control channel is at its hard capacity')
          }
        } else if (stats.queuedMessages >= stats.maxMessages || stats.queuedBytes + bytes > stats.maxBytes) {
          throw new LedgerError('QUEUE_BACKPRESSURE', 'the recipient message queue is at its protection limit; nothing was silently dropped')
        }
        if (type === 'replaceable-status') {
          const previous = database.prepare(`
            SELECT * FROM messages
            WHERE project_id = ? AND sender_id = ? AND recipient_id = ? AND type = 'replaceable-status'
              AND state IN ('queued','reserved')
              AND COALESCE(task_id, '') = ? AND COALESCE(attempt_id, '') = ?
            ORDER BY created_at DESC, rowid DESC LIMIT 1
          `).get(projectId, senderId, recipientId, taskId ?? '', attemptId ?? '')
          if (previous !== undefined) {
            database.prepare(`
              UPDATE messages SET state = 'rejected', rejection_code = 'SUPERSEDED', superseded_by = ? WHERE project_id = ? AND id = ?
            `).run(id, projectId, previous.id)
          }
        }
        database.prepare(`
          INSERT INTO messages (project_id, id, sender_id, recipient_id, task_id, attempt_id, type, body, state, idempotency_key, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)
        `).run(projectId, id, senderId, recipientId, taskId, attemptId, type, body, idempotencyKey, now())
        const updated = queueStats(project, recipientId)
        return { message: messageFromRow(database.prepare('SELECT * FROM messages WHERE project_id = ? AND id = ?').get(projectId, id)), stats: updated, duplicate: false }
      })
    },

    getQueueStats(projectId, recipientId) {
      return queueStats(requireProject(projectId), requireId(recipientId, 'recipientId'))
    },

    listMessages(projectId, filters = {}) {
      requireProject(projectId)
      const clauses = ['project_id = ?']
      const params = [projectId]
      if (filters.recipientId !== undefined) {
        clauses.push('recipient_id = ?')
        params.push(requireId(filters.recipientId, 'recipientId'))
      }
      if (filters.batchId !== undefined) {
        clauses.push('batch_id = ?')
        params.push(requireId(filters.batchId, 'batchId'))
      }
      return database.prepare(`SELECT * FROM messages WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC, rowid ASC`)
        .all(...params).map(messageFromRow)
    },

    reserveDelivery(input) {
      requiredObject(input, 'delivery reservation input')
      const projectId = requireId(input.projectId)
      const recipientId = requireId(input.recipientId, 'recipientId')
      return transaction(() => {
        const project = requireProject(projectId)
        const queue = settingsOf(project).queue
        const maxBytes = input.maxBytes === undefined ? queue.batchBytes : input.maxBytes
        if (!Number.isSafeInteger(maxBytes) || maxBytes < queue.maxMessageBytes) {
          throw new LedgerError('INVALID_INPUT', 'delivery batch size must be a safe integer at least queue.maxMessageBytes')
        }
        const rows = database.prepare(`
          SELECT * FROM messages
          WHERE project_id = ? AND recipient_id = ? AND state = 'queued' AND type <> 'stop'
          ORDER BY created_at ASC, rowid ASC
        `).all(projectId, recipientId)
        return createDeliveryBatch(projectId, recipientId, null, 'normal', rows, maxBytes)
      })
    },

    reserveControlDelivery(input) {
      requiredObject(input, 'control delivery input')
      const projectId = requireId(input.projectId)
      const recipientId = requireId(input.recipientId, 'recipientId')
      return transaction(() => {
        requireProject(projectId)
        const rows = database.prepare(`
          SELECT * FROM messages
          WHERE project_id = ? AND recipient_id = ? AND state = 'queued' AND type = 'stop'
          ORDER BY created_at ASC, rowid ASC
        `).all(projectId, recipientId)
        return createDeliveryBatch(projectId, recipientId, null, 'stop', rows, 4 * 1024 * 1024)
      })
    },

    acknowledgeDelivery({ projectId, batchId, hostMessageId }) {
      const projectKey = requireId(projectId)
      const batchKey = requireId(batchId)
      return transaction(() => {
        const project = requireProject(projectKey)
        const batch = batchFromRow(database.prepare('SELECT * FROM message_batches WHERE project_id = ? AND id = ?').get(projectKey, batchKey))
        if (batch === undefined) throw new LedgerError('BATCH_NOT_FOUND', 'delivery batch does not exist')
        const messageId = requireText(hostMessageId, 'hostMessageId', 400)
        if (batch.state !== 'reserved') {
          if (batch.state === 'accepted' && batch.hostMessageId === messageId) return { project, batch }
          throw new LedgerError('INVALID_STATE', 'delivery batch is not awaiting acceptance')
        }
        const timestamp = now()
        database.prepare(`
          UPDATE message_batches SET state = 'accepted', host_message_id = ?, accepted_at = ? WHERE project_id = ? AND id = ?
        `).run(messageId, timestamp, projectKey, batchKey)
        const update = database.prepare(`
          UPDATE messages SET state = 'accepted', host_message_id = ? WHERE project_id = ? AND id = ? AND state = 'reserved'
        `)
        for (const id of batch.messageIds) update.run(messageId, projectKey, id)
        return { project: bumpRevision(project), batch: batchFromRow(database.prepare('SELECT * FROM message_batches WHERE project_id = ? AND id = ?').get(projectKey, batchKey)) }
      })
    },

    acknowledgeHandled({ projectId, batchId, attemptId, handledMessageIds }) {
      const projectKey = requireId(projectId)
      const batchKey = requireId(batchId)
      const attemptKey = requireId(attemptId)
      if (!Array.isArray(handledMessageIds) || handledMessageIds.length === 0) {
        throw new LedgerError('INVALID_INPUT', 'handledMessageIds must be a non-empty array')
      }
      handledMessageIds.forEach(id => requireId(id, 'handledMessageId'))
      return transaction(() => {
        const project = requireProject(projectKey)
        const batch = batchFromRow(database.prepare('SELECT * FROM message_batches WHERE project_id = ? AND id = ?').get(projectKey, batchKey))
        if (batch === undefined) throw new LedgerError('BATCH_NOT_FOUND', 'delivery batch does not exist')
        if (batch.state === 'handled' || batch.state === 'accepted' || batch.state === 'reserved') {
          // allowed: handling may be reported right after acceptance
        } else {
          throw new LedgerError('INVALID_STATE', 'delivery batch was rejected')
        }
        const attempt = requireAttempt(projectKey, attemptKey)
        if (attempt.state !== 'active') throw new LedgerError('STALE_ATTEMPT', 'handling must be reported by the active attempt')
        if (attempt.memberId !== batch.recipientId) throw new LedgerError('FORBIDDEN', 'only the recipient may report handling')
        for (const id of handledMessageIds) {
          if (!batch.messageIds.includes(id)) throw new LedgerError('INVALID_INPUT', 'handled message is not part of this batch')
        }
        const timestamp = now()
        const update = database.prepare(`
          UPDATE messages SET state = 'handled', handled_at = ? WHERE project_id = ? AND id = ? AND state = 'accepted'
        `)
        for (const id of handledMessageIds) update.run(timestamp, projectKey, id)
        const remaining = batch.messageIds.filter(id => !handledMessageIds.includes(id))
        database.prepare(`
          UPDATE message_batches SET state = ?, handled_at = ? WHERE project_id = ? AND id = ?
        `).run(remaining.length === 0 ? 'handled' : 'accepted', remaining.length === 0 ? timestamp : null, projectKey, batchKey)
        const messages = batch.messageIds.map(id => messageFromRow(database.prepare('SELECT * FROM messages WHERE project_id = ? AND id = ?').get(projectKey, id)))
        return {
          project: bumpRevision(project),
          batch: batchFromRow(database.prepare('SELECT * FROM message_batches WHERE project_id = ? AND id = ?').get(projectKey, batchKey)),
          messages,
          remaining,
        }
      })
    },

    markDeliveryUncertain({ projectId, batchId, code }) {
      return transaction(() => {
        const project = requireProject(requireId(projectId))
        const batchKey = requireId(batchId)
        database.prepare(`
          UPDATE message_batches SET uncertain = 1 WHERE project_id = ? AND id = ? AND state = 'reserved'
        `).run(project.id, batchKey)
        return { project, batch: batchFromRow(database.prepare('SELECT * FROM message_batches WHERE project_id = ? AND id = ?').get(project.id, batchKey)) }
      })
    },

    rejectDelivery({ projectId, batchId, code }) {
      return transaction(() => {
        const project = requireProject(requireId(projectId))
        const batchKey = requireId(batchId)
        const batch = batchFromRow(database.prepare('SELECT * FROM message_batches WHERE project_id = ? AND id = ?').get(project.id, batchKey))
        if (batch === undefined) throw new LedgerError('BATCH_NOT_FOUND', 'delivery batch does not exist')
        if (batch.state !== 'reserved') throw new LedgerError('INVALID_STATE', 'only a reserved batch can be rejected')
        database.prepare('UPDATE message_batches SET state = \'rejected\' WHERE project_id = ? AND id = ?').run(project.id, batchKey)
        const reset = database.prepare(`
          UPDATE messages SET state = 'queued', batch_id = NULL WHERE project_id = ? AND id = ? AND state = 'reserved'
        `)
        for (const id of batch.messageIds) reset.run(project.id, id)
        return { project: bumpRevision(project), batch: batchFromRow(database.prepare('SELECT * FROM message_batches WHERE project_id = ? AND id = ?').get(project.id, batchKey)) }
      })
    },

    listBatches(projectId) {
      requireProject(projectId)
      return database.prepare('SELECT * FROM message_batches WHERE project_id = ? ORDER BY created_at ASC').all(projectId).map(batchFromRow)
    },

    // ---- handoffs ----------------------------------------------------------

    createHandoff(input) {
      requiredObject(input, 'handoff input')
      const projectId = requireId(input.projectId)
      const kind = requireEnum(input.kind, HANDOFF_KINDS, 'handoff kind')
      const toTaskId = requireId(input.toTaskId, 'toTaskId')
      const handoffPackage = validateHandoffPackage(input.package)
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        requireTask(projectId, toTaskId)
        let fromAttemptId = null
        if (input.fromAttemptId !== undefined && input.fromAttemptId !== null) {
          fromAttemptId = requireId(input.fromAttemptId, 'fromAttemptId')
          requireAttempt(projectId, fromAttemptId)
        }
        let toAttemptId = null
        if (input.toAttemptId !== undefined && input.toAttemptId !== null) {
          toAttemptId = requireId(input.toAttemptId, 'toAttemptId')
          const attempt = requireAttempt(projectId, toAttemptId)
          if (attempt.taskId !== toTaskId) throw new LedgerError('INVALID_INPUT', 'toAttemptId does not belong to toTaskId')
        }
        const id = createHandoffRow(projectId, kind, fromAttemptId, toTaskId, toAttemptId, handoffPackage)
        return {
          project: bumpRevision(project),
          handoff: handoffFromRow(database.prepare('SELECT * FROM handoffs WHERE project_id = ? AND id = ?').get(projectId, id)),
        }
      })
    },

    receiveHandoff(input) {
      requiredObject(input, 'handoff receive input')
      const projectId = requireId(input.projectId)
      const handoffId = requireId(input.handoffId)
      const attemptId = requireId(input.attemptId)
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        const handoff = handoffFromRow(database.prepare('SELECT * FROM handoffs WHERE project_id = ? AND id = ?').get(projectId, handoffId))
        if (handoff === undefined) throw new LedgerError('HANDOFF_NOT_FOUND', 'handoff does not exist')
        if (handoff.state !== 'sent') throw new LedgerError('INVALID_STATE', 'handoff was already received')
        const attempt = requireAttempt(projectId, attemptId)
        if (attempt.state !== 'active') throw new LedgerError('STALE_ATTEMPT', 'receipt requires an active attempt')
        if (attempt.taskId !== handoff.toTaskId) throw new LedgerError('INVALID_INPUT', 'attempt does not belong to the handoff target task')
        if (handoff.toAttemptId !== null && handoff.toAttemptId !== attempt.id) {
          throw new LedgerError('STALE_ATTEMPT', 'handoff targets another attempt generation')
        }
        // S06-02: receiving the message is not processing completion; referenced evidence must
        // still be readable and trusted (including its artifact bytes/hash via the host store).
        const unreadableEvidenceIds = handoffUnreadableEvidenceIds(projectId, handoff)
        if (unreadableEvidenceIds.length > 0) {
          const blockedReason = `EVIDENCE_UNREADABLE: ${unreadableEvidenceIds.join(', ')}`
          database.prepare('UPDATE handoffs SET blocked_reason = ? WHERE project_id = ? AND id = ?').run(blockedReason, projectId, handoffId)
          return {
            project: bumpRevision(project),
            blocked: true,
            blockedReason,
            handoff: handoffFromRow(database.prepare('SELECT * FROM handoffs WHERE project_id = ? AND id = ?').get(projectId, handoffId)),
          }
        }
        // Receiving a handoff never releases resource locks; only host-confirmed
        // quiescence of the previous attempt does.
        database.prepare(`
          UPDATE handoffs SET state = 'received', to_attempt_id = ?, received_at = ?, blocked_reason = NULL WHERE project_id = ? AND id = ?
        `).run(attempt.id, now(), projectId, handoffId)
        return {
          project: bumpRevision(project),
          blocked: false,
          handoff: handoffFromRow(database.prepare('SELECT * FROM handoffs WHERE project_id = ? AND id = ?').get(projectId, handoffId)),
        }
      })
    },

    handleHandoff(input) {
      requiredObject(input, 'handoff handle input')
      const projectId = requireId(input.projectId)
      const handoffId = requireId(input.handoffId)
      const attemptId = requireId(input.attemptId)
      const evidenceIds = input.evidenceIds ?? []
      if (!Array.isArray(evidenceIds)) throw new LedgerError('INVALID_INPUT', 'evidenceIds must be an array')
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        const handoff = handoffFromRow(database.prepare('SELECT * FROM handoffs WHERE project_id = ? AND id = ?').get(projectId, handoffId))
        if (handoff === undefined) throw new LedgerError('HANDOFF_NOT_FOUND', 'handoff does not exist')
        if (handoff.state !== 'received') throw new LedgerError('INVALID_STATE', 'handoff must be received before it is handled')
        const attempt = requireAttempt(projectId, attemptId)
        if (attempt.id !== handoff.toAttemptId) throw new LedgerError('STALE_ATTEMPT', 'handoff belongs to another attempt')
        if (attempt.state !== 'active') throw new LedgerError('STALE_ATTEMPT', 'handling requires an active attempt')
        const unreadableEvidenceIds = handoffUnreadableEvidenceIds(projectId, handoff)
        if (unreadableEvidenceIds.length > 0) {
          const blockedReason = `EVIDENCE_UNREADABLE: ${unreadableEvidenceIds.join(', ')}`
          database.prepare('UPDATE handoffs SET blocked_reason = ? WHERE project_id = ? AND id = ?').run(blockedReason, projectId, handoffId)
          return {
            project: bumpRevision(project),
            blocked: true,
            blockedReason,
            handoff: handoffFromRow(database.prepare('SELECT * FROM handoffs WHERE project_id = ? AND id = ?').get(projectId, handoffId)),
          }
        }
        database.prepare(`
          UPDATE handoffs SET state = 'handled', handled_at = ?, blocked_reason = NULL WHERE project_id = ? AND id = ?
        `).run(now(), projectId, handoffId)
        return {
          project: bumpRevision(project),
          handoff: handoffFromRow(database.prepare('SELECT * FROM handoffs WHERE project_id = ? AND id = ?').get(projectId, handoffId)),
        }
      })
    },

    listHandoffs(projectId) {
      requireProject(projectId)
      return database.prepare('SELECT * FROM handoffs WHERE project_id = ? ORDER BY sent_at ASC').all(projectId).map(handoffFromRow)
    },

    // ---- snapshots, evidence, reviews -------------------------------------

    recordSnapshot(input) {
      requiredObject(input, 'snapshot input')
      const projectId = requireId(input.projectId)
      const requirementId = requireId(input.requirementId, 'requirementId')
      const id = requireId(input.id ?? randomUUID(), 'snapshot id')
      const repositoryRoot = requireText(input.repositoryRoot, 'snapshot.repositoryRoot', 4096)
      const headCommit = input.headCommit === null || input.headCommit === undefined ? null : requireText(input.headCommit, 'snapshot.headCommit', 64)
      const baseCommit = input.baseCommit === null || input.baseCommit === undefined ? null : requireText(input.baseCommit, 'snapshot.baseCommit', 64)
      const treeDigest = requireText(input.treeDigest, 'snapshot.treeDigest', 128)
      const dirtyDigest = requireText(input.dirtyDigest, 'snapshot.dirtyDigest', 128)
      const executionTasks = api.listTasks(projectId).filter(task => task.requirementId === requirementId)
      const executionManifest = executionTasks.some(task => task.verifyCommands.length > 0)
        ? freezeExecution(repositoryRoot, executionTasks) : null
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        requireRequirement(projectId, requirementId)
        if (database.prepare('SELECT id FROM snapshots WHERE project_id = ? AND id = ?').get(projectId, id) !== undefined) {
          throw new LedgerError('SNAPSHOT_EXISTS', 'snapshot id already exists')
        }
        const eventSeq = appendProjectEvent(projectId, 'snapshot.recorded', 'snapshot', id, { requirementId })
        database.prepare(`
          INSERT INTO snapshots (project_id, id, requirement_id, repository_root, head_commit, base_commit, tree_digest, dirty_digest, captured_at, event_seq)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(projectId, id, requirementId, repositoryRoot, headCommit, baseCommit, treeDigest, dirtyDigest,
          input.capturedAt === undefined ? now() : requireNonNegativeInteger(input.capturedAt, 'capturedAt'), eventSeq)
        if (executionManifest !== null) database.prepare('INSERT INTO snapshot_inputs (project_id, snapshot_id, manifest) VALUES (?, ?, ?)').run(projectId, id, json(executionManifest))
        return {
          project: bumpRevision(project),
          snapshot: snapshotFromRow(database.prepare('SELECT * FROM snapshots WHERE project_id = ? AND id = ?').get(projectId, id)),
        }
      })
    },

    getSnapshot(projectId, snapshotId) {
      requireProject(projectId)
      return snapshotFromRow(database.prepare('SELECT * FROM snapshots WHERE project_id = ? AND id = ?')
        .get(projectId, requireId(snapshotId)))
    },

    getSnapshotInputs(projectId, snapshotId) {
      requireProject(projectId)
      return parseJson(database.prepare('SELECT manifest FROM snapshot_inputs WHERE project_id = ? AND snapshot_id = ?').get(projectId, snapshotId)?.manifest, null)
    },

    getLatestSnapshot(projectId, requirementId) {
      requireProject(projectId)
      return latestSnapshot(projectId, requireId(requirementId))
    },

    listSnapshots(projectId) {
      requireProject(projectId)
      return database.prepare('SELECT * FROM snapshots WHERE project_id = ? ORDER BY captured_at ASC').all(projectId).map(snapshotFromRow)
    },

    recordEvidence(input) {
      requiredObject(input, 'evidence input')
      const projectId = requireId(input.projectId)
      const evidence = requiredObject(input.evidence, 'evidence')
      const id = requireId(evidence.id, 'evidence.id')
      const record = {
        id,
        projectId,
        taskId: requireId(evidence.taskId, 'evidence.taskId'),
        attemptId: requireId(evidence.attemptId, 'evidence.attemptId'),
        sessionId: evidence.sessionId === undefined || evidence.sessionId === null ? null : requireText(evidence.sessionId, 'evidence.sessionId', 400),
        snapshotId: requireId(evidence.snapshotId, 'evidence.snapshotId'),
        kind: requireText(evidence.kind, 'evidence.kind', 120),
        source: requireEnum(evidence.source, EVIDENCE_SOURCES, 'evidence.source'),
        toolCallId: evidence.toolCallId === undefined || evidence.toolCallId === null ? null : requireText(evidence.toolCallId, 'evidence.toolCallId', 400),
        hostEventSeq: evidence.hostEventSeq === undefined || evidence.hostEventSeq === null ? null : requireNonNegativeInteger(evidence.hostEventSeq, 'evidence.hostEventSeq'),
        commandId: evidence.commandId === undefined || evidence.commandId === null ? null : requireId(evidence.commandId, 'evidence.commandId'),
        commandDigest: evidence.commandDigest === undefined || evidence.commandDigest === null ? null : requireText(evidence.commandDigest, 'evidence.commandDigest', 128),
        envDigest: evidence.envDigest === undefined || evidence.envDigest === null ? null : requireText(evidence.envDigest, 'evidence.envDigest', 128),
        inputsDigest: evidence.inputsDigest === undefined || evidence.inputsDigest === null ? null : requireText(evidence.inputsDigest, 'evidence.inputsDigest', 128),
        specVersion: Number.isSafeInteger(evidence.specVersion) && evidence.specVersion >= 1 ? evidence.specVersion : null,
        normativeSetDigest: evidence.normativeSetDigest === undefined || evidence.normativeSetDigest === null
          ? null
          : requireText(evidence.normativeSetDigest, 'evidence.normativeSetDigest', 128),
        startedAt: evidence.startedAt === undefined || evidence.startedAt === null ? null : requireNonNegativeInteger(evidence.startedAt, 'evidence.startedAt'),
        endedAt: evidence.endedAt === undefined || evidence.endedAt === null ? null : requireNonNegativeInteger(evidence.endedAt, 'evidence.endedAt'),
        exitCode: evidence.exitCode === undefined || evidence.exitCode === null ? null : Number(evidence.exitCode),
        artifactRefs: Array.isArray(evidence.artifactRefs) ? evidence.artifactRefs : [],
        contentDigest: evidence.contentDigest === undefined || evidence.contentDigest === null ? null : requireText(evidence.contentDigest, 'evidence.contentDigest', 128),
        status: requireEnum(evidence.status, EVIDENCE_STATUSES, 'evidence.status'),
        sealVersion: Number.isSafeInteger(evidence.sealVersion) ? evidence.sealVersion : null,
        sealInstallationId: typeof evidence.sealInstallationId === 'string' ? evidence.sealInstallationId.slice(0, 128) : null,
        sealKeyId: typeof evidence.sealKeyId === 'string' ? evidence.sealKeyId.slice(0, 128) : null,
        sealPayloadDigest: typeof evidence.sealPayloadDigest === 'string' ? evidence.sealPayloadDigest.slice(0, 128) : null,
        sealSignature: typeof evidence.sealSignature === 'string' ? evidence.sealSignature.slice(0, 512) : null,
        trustState: typeof evidence.trustState === 'string' ? evidence.trustState.slice(0, 64) : 'unverified_legacy',
      }
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        const task = requireTask(projectId, record.taskId)
        requireAttempt(projectId, record.attemptId)
        if (database.prepare('SELECT id FROM evidence WHERE project_id = ? AND id = ?').get(projectId, id) !== undefined) {
          throw new LedgerError('EVIDENCE_EXISTS', 'evidence id already exists')
        }
        const effectiveSpecVersion = record.specVersion ?? (requireRequirement(projectId, task.requirementId).specVersion ?? 1)
        database.prepare(`
          INSERT INTO evidence (
            project_id, id, task_id, attempt_id, session_id, snapshot_id, kind, source, tool_call_id, host_event_seq,
            command_id, command_digest, env_digest, inputs_digest, spec_version, normative_set_digest, started_at, ended_at, exit_code, artifact_refs, content_digest, status,
            seal_version, seal_installation_id, seal_key_id, seal_payload_digest, seal_signature, trust_state, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(projectId, record.id, record.taskId, record.attemptId, record.sessionId, record.snapshotId,
          record.kind, record.source, record.toolCallId, record.hostEventSeq, record.commandId, record.commandDigest,
          record.envDigest, record.inputsDigest, effectiveSpecVersion, record.normativeSetDigest, record.startedAt,
          record.endedAt, record.exitCode, json(record.artifactRefs), record.contentDigest, record.status,
          record.sealVersion, record.sealInstallationId, record.sealKeyId, record.sealPayloadDigest, record.sealSignature, record.trustState, now())
        return {
          project: bumpRevision(project),
          evidence: evidenceFromRow(database.prepare('SELECT * FROM evidence WHERE project_id = ? AND id = ?').get(projectId, id)),
        }
      })
    },

    getEvidence(projectId, evidenceId) {
      requireProject(projectId)
      return evidenceFromRow(database.prepare('SELECT * FROM evidence WHERE project_id = ? AND id = ?')
        .get(projectId, requireId(evidenceId)))
    },

    getEvidenceById(evidenceId) {
      ensureOpen()
      return evidenceFromRow(database.prepare('SELECT * FROM evidence WHERE id = ?').get(requireId(evidenceId)))
    },

    listEvidence(projectId) {
      requireProject(projectId)
      return database.prepare('SELECT * FROM evidence WHERE project_id = ? ORDER BY created_at ASC').all(projectId).map(evidenceFromRow)
    },

    recordWorkspaceAudit(input) {
      requiredObject(input, 'workspace audit input')
      const projectId = requireId(input.projectId)
      const requirementId = requireId(input.requirementId, 'requirementId')
      const snapshotId = requireId(input.snapshotId, 'snapshotId')
      const status = requireEnum(input.status, ['passed', 'blocked'], 'workspace audit status')
      const diffPaths = input.diffPaths ?? []
      const expectedPaths = input.expectedPaths ?? []
      if (!Array.isArray(diffPaths) || !Array.isArray(expectedPaths)) {
        throw new LedgerError('INVALID_INPUT', 'diffPaths and expectedPaths must be arrays')
      }
      diffPaths.forEach(validateInScopePath)
      expectedPaths.forEach(validateInScopePath)
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        requireRequirement(projectId, requirementId)
        const snapshot = snapshotFromRow(database.prepare('SELECT * FROM snapshots WHERE project_id = ? AND id = ?').get(projectId, snapshotId))
        if (snapshot === undefined) throw new LedgerError('SNAPSHOT_NOT_FOUND', 'workspace audit requires a recorded snapshot')
        const id = randomUUID()
        database.prepare(`
          INSERT INTO workspace_audits (project_id, id, requirement_id, snapshot_id, status, reason, diff_paths, expected_paths, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(projectId, id, requirementId, snapshotId, status,
          typeof input.reason === 'string' ? input.reason.slice(0, 2000) : null, json(diffPaths), json(expectedPaths), now())
        return {
          project: bumpRevision(project),
          audit: workspaceAuditFromRow(database.prepare('SELECT * FROM workspace_audits WHERE project_id = ? AND id = ?').get(projectId, id)),
        }
      })
    },

    listWorkspaceAudits(projectId) {
      requireProject(projectId)
      return database.prepare('SELECT * FROM workspace_audits WHERE project_id = ? ORDER BY created_at ASC').all(projectId).map(workspaceAuditFromRow)
    },

    recordReviewDraft(input) {
      requiredObject(input, 'review draft input')
      const projectId = requireId(input.projectId)
      const taskId = requireId(input.taskId)
      const attemptId = requireId(input.attemptId)
      const snapshotId = requireId(input.snapshotId, 'snapshotId')
      const criteria = validateReviewCriteria(input.criteria)
      const findings = validateFindings(input.findings ?? [], { authorRole: 'reviewer' })
      const resolvedFindingIds = validateFindingIds(input.resolvedFindingIds ?? [], 'resolvedFindingIds')
      const normativeRefs = validateNormativeRefs(input.normativeRefs ?? [])
      const evidenceReuseProofs = Array.isArray(input.evidenceReuseProofs) ? input.evidenceReuseProofs : []
      if (input.evidenceReuseProofs !== undefined && (!Array.isArray(input.evidenceReuseProofs) || input.evidenceReuseProofs.length > 128)) {
        throw new LedgerError('INVALID_INPUT', 'evidenceReuseProofs must be an array of at most 128 items')
      }
      const evidenceIds = input.evidenceIds ?? []
      evidenceIds.forEach(id => requireId(id, 'evidenceId'))
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        const task = requireTask(projectId, taskId)
        if (task.kind !== 'review') throw new LedgerError('INVALID_STATE', 'only a review task can submit a review draft')
        const requirement = requireRequirement(projectId, task.requirementId)
        const attempt = requireAttempt(projectId, attemptId)
        if (attempt.state !== 'active' || task.currentAttemptId !== attemptId) {
          throw new LedgerError('STALE_ATTEMPT', 'review draft requires the current active attempt')
        }
        const member = requireMember(projectId, attempt.memberId)
        if (member?.role !== 'reviewer') throw new LedgerError('FORBIDDEN', 'only a reviewer member can draft a review')
        const latest = latestSnapshot(projectId, task.requirementId)
        if (latest === undefined) throw new LedgerError('SNAPSHOT_REQUIRED', 'a recorded snapshot is required for review')
        if (latest.id !== snapshotId) {
          throw new LedgerError('VERSION_MISMATCH', 'review must reference the current requirement snapshot')
        }
        const existing = database.prepare('SELECT id FROM reviews WHERE project_id = ? AND attempt_id = ?').get(projectId, attemptId)
        if (existing !== undefined) throw new LedgerError('REVIEW_EXISTS', 'this review attempt already submitted a draft')
        const id = randomUUID()
        const timestamp = now()
        const attemptCtx = readAttemptContext(projectId, attemptId)
        // I05: Bind review.specVersion strictly to the specVersion in effect when the reviewer attempt was dispatched.
        const boundSpecVersion = attemptCtx?.specVersion ?? requirement.specVersion ?? 1
        const eventSeq = appendProjectEvent(projectId, 'review.drafted', 'review', id, { taskId, snapshotId, specVersion: boundSpecVersion })
        database.prepare(`
          INSERT INTO reviews (
            project_id, id, requirement_id, task_id, attempt_id, reviewer_id, reviewer_session_id, snapshot_id, spec_version, dispatched_spec_version,
            criteria, findings, resolved_finding_ids, dismissed_findings, normative_refs, evidence_reuse_proofs, evidence_ids, state, critic_reasons, critic, critic_resolution, verdict, reason, created_at, updated_at, event_seq
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, 'draft', '[]', NULL, NULL, NULL, NULL, ?, ?, ?)
        `).run(projectId, id, task.requirementId, taskId, attemptId, attempt.memberId, attempt.sessionId ?? null,
          snapshotId, boundSpecVersion, boundSpecVersion, json(criteria), json(findings), json(resolvedFindingIds), json(normativeRefs), json(evidenceReuseProofs), json(evidenceIds), timestamp, timestamp, eventSeq)
        return {
          project: bumpRevision(project),
          review: reviewFromRow(database.prepare('SELECT * FROM reviews WHERE project_id = ? AND id = ?').get(projectId, id)),
        }
      })
    },

    markReviewCriticPending(input) {
      requiredObject(input, 'critic pending input')
      const projectId = requireId(input.projectId)
      const draftId = requireId(input.draftId)
      const reasons = input.reasonCodes ?? []
      if (!Array.isArray(reasons) || reasons.length === 0) throw new LedgerError('INVALID_INPUT', 'critic reasons must be non-empty')
      reasons.forEach(reason => requireEnum(reason, CRITIC_TRIGGERS, 'critic reason'))
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        const review = reviewFromRow(database.prepare('SELECT * FROM reviews WHERE project_id = ? AND id = ?').get(projectId, draftId))
        if (review === undefined) throw new LedgerError('REVIEW_NOT_FOUND', 'review draft does not exist')
        if (!['draft', 'ready_for_verdict'].includes(review.state)) {
          throw new LedgerError('INVALID_STATE', 'review is not open for a critic request')
        }
        const timestamp = now()
        database.prepare(`
          UPDATE reviews SET state = 'critic_pending', critic_reasons = ?, updated_at = ? WHERE project_id = ? AND id = ?
        `).run(json([...new Set(reasons)]), timestamp, projectId, draftId)
        const criticTaskId = `critic-${draftId}`
        const existingTask = database.prepare('SELECT id FROM tasks WHERE project_id = ? AND id = ?').get(projectId, criticTaskId)
        if (existingTask === undefined) {
          database.prepare(`
            INSERT INTO tasks (
              project_id, id, requirement_id, title, kind, state, in_scope, acceptance_criteria,
              verify_commands, resources, result, blockers, preferred_member_id, subject_review_id,
              current_attempt_id, member_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, 'critic', 'pending', '[]', '[]', '[]', '[]', NULL, '[]', NULL, ?, NULL, NULL, ?, ?)
          `).run(projectId, criticTaskId, review.requirementId, `Critic review ${draftId}`, draftId, timestamp, timestamp)
        }
        return {
          project: bumpRevision(project),
          review: reviewFromRow(database.prepare('SELECT * FROM reviews WHERE project_id = ? AND id = ?').get(projectId, draftId)),
          criticTaskId,
        }
      })
    },

    markReviewReadyForVerdict(input) {
      requiredObject(input, 'review ready input')
      const projectId = requireId(input.projectId)
      const draftId = requireId(input.draftId)
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        const review = reviewFromRow(database.prepare('SELECT * FROM reviews WHERE project_id = ? AND id = ?').get(projectId, draftId))
        if (review === undefined) throw new LedgerError('REVIEW_NOT_FOUND', 'review draft does not exist')
        if (review.state !== 'draft') throw new LedgerError('INVALID_STATE', 'review is not an unclassified draft')
        database.prepare(`
          UPDATE reviews SET state = 'ready_for_verdict', critic_reasons = '[]', updated_at = ? WHERE project_id = ? AND id = ?
        `).run(now(), projectId, draftId)
        return {
          project: bumpRevision(project),
          review: reviewFromRow(database.prepare('SELECT * FROM reviews WHERE project_id = ? AND id = ?').get(projectId, draftId)),
        }
      })
    },

    recordCriticResult(input) {
      requiredObject(input, 'critic result input')
      const projectId = requireId(input.projectId)
      const draftId = requireId(input.draftId)
      const critic = requiredObject(input.critic, 'critic result')
      const position = requireEnum(critic.position, CRITIC_POSITIONS, 'critic.position')
      const findings = validateFindings(critic.findings ?? [], { authorRole: 'critic' })
      const evidenceIds = critic.evidenceIds ?? []
      evidenceIds.forEach(id => requireId(id, 'evidenceId'))
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        const review = reviewFromRow(database.prepare('SELECT * FROM reviews WHERE project_id = ? AND id = ?').get(projectId, draftId))
        if (review === undefined) throw new LedgerError('REVIEW_NOT_FOUND', 'review draft does not exist')
        if (review.state !== 'critic_pending') throw new LedgerError('INVALID_STATE', 'review is not awaiting a critic')
        if (review.critic !== null) throw new LedgerError('INVALID_STATE', 'the single critic round is already recorded')
        const criticTaskId = `critic-${draftId}`
        const criticTask = requireTask(projectId, criticTaskId)
        if (criticTask.subjectReviewId !== draftId) throw new LedgerError('INVALID_STATE', 'critic task does not match this review')
        const attempt = requireAttempt(projectId, requireId(critic.attemptId ?? input.attemptId, 'attemptId'))
        if (attempt.state !== 'active' || criticTask.currentAttemptId !== attempt.id) {
          throw new LedgerError('STALE_ATTEMPT', 'critic result requires the current active attempt')
        }
        const member = requireMember(projectId, attempt.memberId)
        if (member?.role !== 'critic') throw new LedgerError('FORBIDDEN', 'only a critic member can submit the critic result')
        const preCriticEvidenceIds = [...new Set([
          ...(Array.isArray(review.evidenceIds) ? review.evidenceIds : []),
          ...(Array.isArray(review.criteria) ? review.criteria.flatMap((c) => Array.isArray(c.evidenceIds) ? c.evidenceIds : []) : []),
        ])]
        const timestamp = now()
        const endedSeq = appendProjectEvent(projectId, 'attempt.finished', 'attempt', attempt.id, { taskId: criticTaskId, position })
        const record = {
          reasonCodes: review.criticReasons,
          memberId: attempt.memberId,
          position,
          findings,
          evidenceIds,
          notes: typeof critic.notes === 'string' && critic.notes.trim().length > 0 ? critic.notes.trim().slice(0, 4000) : null,
          preCriticEvidenceIds,
          respondedSeq: endedSeq,
          respondedAt: timestamp,
        }
        database.prepare(`
          UPDATE reviews SET critic = ?, state = 'ready_for_verdict', updated_at = ? WHERE project_id = ? AND id = ?
        `).run(json(record), timestamp, projectId, draftId)
        database.prepare('UPDATE attempts SET state = \'completed\', ended_at = ?, ended_seq = ? WHERE id = ?').run(timestamp, endedSeq, attempt.id)
        database.prepare(`
          UPDATE tasks SET state = 'completed', current_attempt_id = NULL, member_id = NULL, result = ?, updated_at = ?
          WHERE project_id = ? AND id = ?
        `).run(json({ status: 'completed', position }), timestamp, projectId, criticTaskId)
        setMemberActivity(projectId, attempt.memberId, 'idle', null)
        return {
          project: bumpRevision(project),
          review: reviewFromRow(database.prepare('SELECT * FROM reviews WHERE project_id = ? AND id = ?').get(projectId, draftId)),
        }
      })
    },

    commitReviewDecision(input) {
      requiredObject(input, 'review decision input')
      const projectId = requireId(input.projectId)
      const draftId = requireId(input.draftId)
      const verdict = requireEnum(input.verdict, REVIEW_VERDICTS, 'review verdict')
      const reason = typeof input.reason === 'string' ? input.reason.slice(0, 4000) : ''
      if ((verdict === 'needs_revision' || verdict === 'blocked') && reason.trim().length === 0) {
        throw new LedgerError('INVALID_INPUT', 'a non-pass verdict requires a reason')
      }
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        const review = reviewFromRow(database.prepare('SELECT * FROM reviews WHERE project_id = ? AND id = ?').get(projectId, draftId))
        if (review === undefined) throw new LedgerError('REVIEW_NOT_FOUND', 'review draft does not exist')
        if (review.state !== 'ready_for_verdict') throw new LedgerError('INVALID_STATE', 'review is not ready for its final verdict')
        if (input.snapshotId !== undefined && input.snapshotId !== null && requireId(input.snapshotId) !== review.snapshotId) {
          throw new LedgerError('VERSION_MISMATCH', 'the verdict is bound to another snapshot')
        }
        const attempt = requireAttempt(projectId, review.attemptId)
        if (attempt.state !== 'active') throw new LedgerError('STALE_ATTEMPT', 'the reviewer attempt is no longer active')
        const dismissedFindings = Array.isArray(input.dismissedFindings) ? input.dismissedFindings : []
        const criticResolution = isPlainObject(input.criticResolution) ? input.criticResolution : null
        const timestamp = now()
        const finalizedSeq = appendProjectEvent(projectId, 'review.finalized', 'review', draftId, { verdict })
        const endedSeq = appendProjectEvent(projectId, 'attempt.finished', 'attempt', attempt.id, { taskId: review.taskId, verdict })
        database.prepare(`
          UPDATE reviews SET state = 'final', verdict = ?, reason = ?, dismissed_findings = ?, critic_resolution = ?, finalized_at = ?, finalized_seq = ?, updated_at = ? WHERE project_id = ? AND id = ?
        `).run(verdict, reason, json(dismissedFindings), criticResolution === null ? null : json(criticResolution), timestamp, finalizedSeq, timestamp, projectId, draftId)
        database.prepare('UPDATE attempts SET state = \'completed\', ended_at = ?, ended_seq = ? WHERE id = ?').run(timestamp, endedSeq, attempt.id)
        database.prepare(`
          UPDATE tasks SET state = ?, current_attempt_id = NULL, member_id = NULL, result = ?, updated_at = ?
          WHERE project_id = ? AND id = ?
        `).run(verdict === 'pass' ? 'completed' : 'failed', json({ status: verdict, reason }),
          timestamp, projectId, review.taskId)
        setMemberActivity(projectId, attempt.memberId, 'idle', null)
        return {
          project: bumpRevision(project),
          review: reviewFromRow(database.prepare('SELECT * FROM reviews WHERE project_id = ? AND id = ?').get(projectId, draftId)),
        }
      })
    },

    listReviews(projectId, filters = {}) {
      requireProject(projectId)
      const clauses = ['project_id = ?']
      const params = [projectId]
      if (filters.taskId !== undefined) {
        clauses.push('task_id = ?')
        params.push(requireId(filters.taskId))
      }
      if (filters.requirementId !== undefined) {
        clauses.push('requirement_id = ?')
        params.push(requireId(filters.requirementId))
      }
      return database.prepare(`SELECT * FROM reviews WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC, rowid ASC`)
        .all(...params).map(reviewFromRow)
    },

    getReview(projectId, reviewId) {
      requireProject(projectId)
      return reviewFromRow(database.prepare('SELECT * FROM reviews WHERE project_id = ? AND id = ?')
        .get(projectId, requireId(reviewId)))
    },

    // ---- failures, suggestions, operations --------------------------------

    recordFailure(input) {
      requiredObject(input, 'failure input')
      const projectId = requireId(input.projectId)
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        const taskId = requireId(input.taskId)
        const attemptId = requireId(input.attemptId)
        requireTask(projectId, taskId)
        requireAttempt(projectId, attemptId)
        const evidenceIds = input.evidenceIds ?? []
        evidenceIds.forEach(id => requireId(id))
        const id = randomUUID()
        database.prepare(`
          INSERT INTO failures (project_id, id, task_id, attempt_id, code, summary, evidence_ids, uncertain, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(projectId, id, taskId, attemptId, requireText(input.code, 'failure code', 120),
          requireText(input.summary, 'failure summary', 4000), json(evidenceIds), input.uncertain === true ? 1 : 0, now())
        return {
          project: bumpRevision(project),
          failure: failureFromRow(database.prepare('SELECT * FROM failures WHERE project_id = ? AND id = ?').get(projectId, id)),
        }
      })
    },

    proposeImprovement(input) {
      requiredObject(input, 'improvement input')
      const projectId = requireId(input.projectId)
      const failureIds = input.failureIds ?? []
      if (!Array.isArray(failureIds) || failureIds.length === 0) throw new LedgerError('INVALID_INPUT', 'failureIds must be non-empty')
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        for (const failureId of failureIds) {
          if (database.prepare('SELECT id FROM failures WHERE project_id = ? AND id = ?').get(projectId, requireId(failureId)) === undefined) {
            throw new LedgerError('FAILURE_NOT_FOUND', 'failure does not exist')
          }
        }
        const id = randomUUID()
        database.prepare(`
          INSERT INTO improvements (project_id, id, failure_ids, text, state, created_at) VALUES (?, ?, ?, ?, 'proposed', ?)
        `).run(projectId, id, json(failureIds), requireText(input.text, 'improvement text', 4000), now())
        return {
          project: bumpRevision(project),
          improvement: {
            id,
            projectId,
            failureIds,
            text: input.text,
            state: 'proposed',
          },
        }
      })
    },

    listFailures(projectId) {
      requireProject(projectId)
      return database.prepare('SELECT * FROM failures WHERE project_id = ? ORDER BY created_at ASC').all(projectId).map(failureFromRow)
    },

    listImprovements(projectId) {
      requireProject(projectId)
      return database.prepare('SELECT * FROM improvements WHERE project_id = ? ORDER BY created_at ASC').all(projectId).map(row => ({
        id: row.id,
        projectId: row.project_id,
        failureIds: parseJson(row.failure_ids, []),
        text: row.text,
        state: row.state,
        createdAt: row.created_at,
      }))
    },

    listOperations(projectId) {
      requireProject(projectId)
      return database.prepare('SELECT * FROM outbox WHERE project_id = ? ORDER BY created_at ASC').all(projectId).map(outboxFromRow)
    },

    recordOperation(input) {
      requiredObject(input, 'operation input')
      const projectId = requireId(input.projectId)
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        const id = insertOutbox(projectId, requireText(input.kind, 'operation kind', 60), input.attemptId ?? null, input.payload ?? {})
        return { project: bumpRevision(project), operation: outboxFromRow(database.prepare('SELECT * FROM outbox WHERE project_id = ? AND id = ?').get(projectId, id)) }
      })
    },

    updateOperation(input) {
      requiredObject(input, 'operation update input')
      const projectId = requireId(input.projectId)
      const operationId = requireId(input.operationId)
      const state = requireEnum(input.state, ['reserved', 'running', 'permission_blocked', 'uncertain', 'completed', 'failed'], 'operation state')
      const payload = input.payload === undefined ? undefined : requiredObject(input.payload, 'operation payload')
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, input.expectedRevision)
        const result = database.prepare(`
          UPDATE outbox SET state = ?, error_code = ?, host_message_id = COALESCE(?, host_message_id),
            payload = COALESCE(?, payload), updated_at = ?
          WHERE project_id = ? AND id = ?
        `).run(state, typeof input.errorCode === 'string' ? input.errorCode.slice(0, 120) : null,
          input.hostMessageId ?? null, payload === undefined ? null : json(payload), now(), projectId, operationId)
        if (result.changes !== 1) throw new LedgerError('OPERATION_NOT_FOUND', 'operation does not exist')
        return { project: bumpRevision(project), operation: outboxFromRow(database.prepare('SELECT * FROM outbox WHERE project_id = ? AND id = ?').get(projectId, operationId)) }
      })
    },

    // ---- request idempotency (used by the control facade) -----------------

    findRequest({ projectId, requestId, actorKey }) {
      requireProject(projectId)
      const row = database.prepare(`
        SELECT * FROM requests WHERE project_id = ? AND request_id = ? AND actor_key = ?
      `).get(requireId(projectId), requireId(requestId), requireText(actorKey, 'actorKey', 200))
      if (row === undefined) return undefined
      return { type: row.type, payloadHash: row.payload_hash, response: parseJson(row.response, null) }
    },

    recordRequest({ projectId, requestId, actorKey, type, payloadHash, response }) {
      return transaction(() => {
        const project = requireProject(projectId)
        database.prepare(`
          INSERT INTO requests (project_id, request_id, actor_key, type, payload_hash, response, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(projectId, requireId(requestId), requireText(actorKey, 'actorKey', 200), requireText(type, 'type', 80),
          requireText(payloadHash, 'payloadHash', 128), json(response), now())
        return { project, requestId }
      })
    },

    // ---- session team (schema v3) -----------------------------------------

    recordSessionDraft({ sessionId, expectedRevision, requestId, workspace, draft, authorSessionId }) {
      const ownerSession = requireText(sessionId, 'sessionId', 200)
      const author = requireText(authorSessionId, 'authorSessionId', 200)
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new LedgerError('INVALID_INPUT', 'expectedRevision must be a non-negative safe integer')
      const request = requireText(requestId, 'requestId', 80)
      if (request.length < 8) throw new LedgerError('INVALID_INPUT', 'requestId must be at least 8 characters')
      const canonical = canonicalWorkspace(workspace)
      const digest = sessionDraftDigest(ownerSession, canonical, draft)
      return transaction(() => {
        const existing = database.prepare('SELECT * FROM session_drafts WHERE session_id = ? AND request_id = ? ORDER BY revision DESC LIMIT 1')
          .get(ownerSession, request)
        if (existing !== undefined) {
          if (existing.digest !== digest || existing.workspace !== canonical) {
            throw new LedgerError('REQUEST_ID_REUSED', 'this draft requestId was used for different draft content')
          }
          return sessionDraftFromRow(existing)
        }
        const head = database.prepare('SELECT * FROM session_draft_heads WHERE session_id = ?').get(ownerSession)
        const current = head?.revision ?? 0
        if (expectedRevision !== current) throw new LedgerError('DRAFT_REVISION_CONFLICT', `draft revision ${current} is current`)
        const revision = current + 1
        const timestamp = now()
        try {
          database.prepare(`INSERT INTO session_drafts
            (session_id, revision, digest, workspace, workspace_source, payload, author_session_id, request_id, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'session_working_directory', ?, ?, ?, ?, ?)`)
            .run(ownerSession, revision, digest, canonical, json(draft), author, request, timestamp, timestamp)
        } catch (error) {
          if (!/UNIQUE constraint failed: session_drafts\.session_id, session_drafts\.request_id/iu.test(error?.message ?? '')) throw error
          const raced = database.prepare('SELECT * FROM session_drafts WHERE session_id = ? AND request_id = ? ORDER BY revision DESC LIMIT 1')
            .get(ownerSession, request)
          if (raced !== undefined && raced.digest === digest && raced.workspace === canonical) return sessionDraftFromRow(raced)
          throw new LedgerError('REQUEST_ID_REUSED', 'this draft requestId was used for different draft content')
        }
        database.prepare(`INSERT INTO session_draft_heads (session_id, revision, digest, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(session_id) DO UPDATE SET revision=excluded.revision, digest=excluded.digest, updated_at=excluded.updated_at`)
          .run(ownerSession, revision, digest, timestamp)
        return sessionDraftFromRow(database.prepare('SELECT * FROM session_drafts WHERE session_id = ? AND revision = ?').get(ownerSession, revision))
      })
    },

    getSessionDraft(sessionId) {
      ensureOpen()
      const ownerSession = requireText(sessionId, 'sessionId', 200)
      const head = database.prepare('SELECT * FROM session_draft_heads WHERE session_id = ?').get(ownerSession)
      if (head === undefined) return null
      const row = database.prepare('SELECT * FROM session_drafts WHERE session_id = ? AND revision = ?').get(ownerSession, head.revision)
      return sessionDraftFromRow(row)
    },

    createProjectFromDraft({ sessionId, workspace, draft, capabilities, requestId, expectedDraftRevision, draftDigest }) {
      const ownerSession = requireText(sessionId, 'sessionId', 200)
      const canonical = canonicalWorkspace(workspace)
      return transaction(() => {
        // This is the final write boundary: the host await may have yielded since
        // the owner clicked. Re-check the exact persisted draft version before any
        // project, authorization, task, member, or lease side effect.
        const head = database.prepare('SELECT * FROM session_draft_heads WHERE session_id = ?').get(ownerSession)
        if (head === undefined) throw new LedgerError('DRAFT_NOT_FOUND', 'the session draft disappeared before start')
        if (expectedDraftRevision !== undefined && head.revision !== expectedDraftRevision) {
          throw new LedgerError('DRAFT_STALE', 'the draft revision changed before the start transaction')
        }
        if (draftDigest !== undefined && head.digest !== draftDigest) {
          throw new LedgerError('DRAFT_STALE', 'the draft digest changed before the start transaction')
        }
        const persisted = database.prepare('SELECT * FROM session_drafts WHERE session_id = ? AND revision = ?').get(ownerSession, head.revision)
        if (persisted === undefined) throw new LedgerError('DRAFT_STALE', 'the current draft could not be re-read')
        if (sessionDraftDigest(ownerSession, canonical, draft) !== persisted.digest) {
          throw new LedgerError('DRAFT_STALE', 'the submitted draft differs from the persisted draft')
        }
        if (database.prepare('SELECT 1 FROM projects WHERE session_id = ?').get(ownerSession) !== undefined) {
          throw new LedgerError('SESSION_TEAM_EXISTS', 'this session already owns a project')
        }
        const id = `session-${sha256(ownerSession).slice(0, 20)}`
        claimSessionWorkspace(canonical, ownerSession, id, now())
        const base = cloneSettings()
        const settings = {
          ...base,
          defaultModel: draft.models?.default ?? null,
          roleModels: draft.models?.roles ? { ...draft.models.roles } : {},
          roleSkills: draft.roleSkills ? validateRoleSkills(draft.roleSkills, 'draft.roleSkills') : {},
          team: draft.team ?? { mode: 'adaptive', maxEngineers: 4, maxReviewers: 1, maxCritics: 1, autoScale: true, continuousMembers: true },
        }
        const authorization = {
          capabilities: [...new Set(capabilities)],
          sourceRef: { kind: 'user_command', id: requestId },
          authorizedAt: now(),
        }
        const timestamp = now()
        const runId = randomUUID()
        try {
          database.prepare(`INSERT INTO projects (
            id, name, workspace, goal, source_refs, session_id, workspace_source, state, revision, run_id,
            active_requirement_id, authorization, settings, run_started_at, stop_reason, created_at, updated_at
          ) VALUES (?, ?, ?, ?, '[]', ?, 'session_working_directory', 'running', 1, ?, NULL, ?, ?, ?, NULL, ?, ?)`)
            .run(id, draft.name, canonical, draft.goal, ownerSession, runId, json(authorization), json(settings), timestamp, timestamp, timestamp)
        } catch (error) {
          if (/UNIQUE constraint failed: projects\.session_id/iu.test(error?.message ?? '')) {
            throw new LedgerError('SESSION_TEAM_EXISTS', 'this session already owns a project')
          }
          throw error
        }
        let requirementId = null
        if (draft.requirement !== null || draft.initialTasks.length > 0) {
          requirementId = 'req-session'
          const reqTitle = draft.requirement?.title ?? draft.name
          const reqSourceRefs = validateSourceRefsOrEmpty(draft.requirement?.sourceRefs ?? [])
          const reqCriteria = draft.requirement?.acceptanceCriteria ?? []
          database.prepare(`INSERT INTO requirements
            (project_id, id, title, source_refs, acceptance_criteria, dependencies, state, spec_version, pr, updated_at)
            VALUES (?, ?, ?, ?, ?, '[]', 'pending', 1, NULL, ?)`)
            .run(id, requirementId, reqTitle, json(reqSourceRefs), json(reqCriteria), timestamp)
          database.prepare(`INSERT INTO requirement_revisions
            (project_id, requirement_id, spec_version, title, source_refs, acceptance_criteria, reason, source_ref, diff, affected_task_ids, invalidated_review_ids, changed_at)
            VALUES (?, ?, 1, ?, ?, ?, 'initial session draft', NULL, NULL, '[]', '[]', ?)`)
            .run(id, requirementId, reqTitle, json(reqSourceRefs), json(reqCriteria), timestamp)
          draft.initialTasks.forEach((task, index) => {
            database.prepare(`INSERT INTO tasks
              (project_id, id, requirement_id, title, kind, state, in_scope, skills, acceptance_criteria, verify_commands,
               resources, result, blockers, preferred_member_id, subject_review_id, current_attempt_id, member_id, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, '[]', '[]', NULL, '[]', NULL, NULL, NULL, NULL, ?, ?)`)
              .run(id, `task-session-${index + 1}`, requirementId, task.title, task.kind, json(task.inScope), json(task.skills ?? []), json(task.acceptanceCriteria), timestamp, timestamp)
          })
        }
        return { project: requireProject(id), requirementId }
      })
    },

    recordStartOperation({ sessionId, requestId, draftRevision, draftDigest, state, stage, errorCode = null, projectId = null }) {
      const ownerSession = requireText(sessionId, 'sessionId', 200)
      return transaction(() => {
        const id = `start-${randomUUID()}`
        const timestamp = now()
        database.prepare(`INSERT INTO start_operations
          (id, session_id, request_id, draft_revision, draft_digest, state, stage, error_code, project_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(id, ownerSession, requestId, draftRevision, draftDigest, state, stage, errorCode, projectId, timestamp, timestamp)
        return api.findStartOperation(ownerSession, requestId)
      })
    },

    updateStartOperation({ operationId, state, stage, errorCode = null, projectId = null }) {
      return transaction(() => {
        const existing = database.prepare('SELECT * FROM start_operations WHERE id = ?').get(operationId)
        if (existing === undefined) throw new LedgerError('START_INVALID_STAGE', 'start operation does not exist')
        database.prepare('UPDATE start_operations SET state = ?, stage = ?, error_code = ?, project_id = ?, updated_at = ? WHERE id = ?')
          .run(state, stage, errorCode, projectId ?? existing.project_id, now(), operationId)
        return startOperationFromRow(database.prepare('SELECT * FROM start_operations WHERE id = ?').get(operationId))
      })
    },

    findStartOperation(sessionId, requestId) {
      ensureOpen()
      const row = database.prepare('SELECT * FROM start_operations WHERE session_id = ? AND request_id = ?').get(sessionId, requestId)
      return row === undefined ? null : startOperationFromRow(row)
    },

    findStartOperationForSession(sessionId) {
      ensureOpen()
      const row = database.prepare('SELECT * FROM start_operations WHERE session_id = ? ORDER BY created_at DESC LIMIT 1').get(sessionId)
      return row === undefined ? null : startOperationFromRow(row)
    },

    getSessionTeam(sessionId) {
      ensureOpen()
      const row = database.prepare('SELECT * FROM projects WHERE session_id = ?').get(sessionId)
      return row === undefined ? null : projectFromRow(row)
    },

    acquireWorkspaceLease({ workspace, sessionId, projectId }) {
      const canonical = canonicalWorkspace(workspace)
      return transaction(() => {
        claimSessionWorkspace(canonical, sessionId, projectId, now())
        return { acquired: true, projectId }
      })
    },

    releaseWorkspaceLease(projectId) {
      return transaction(() => {
        const project = getProject(projectId)
        if (project && ((project.sessionId && !['ready', 'stopped'].includes(project.state)) || hasUnsettledWork(projectId))) {
          return { released: false }
        }
        database.prepare('DELETE FROM workspace_leases WHERE project_id = ?').run(projectId)
        return { released: true }
      })
    },

    // ---- adaptive members --------------------------------------------------

    requestMemberSlot({ projectId, role, count, reason, actorMemberId }) {
      const project = requireProject(projectId)
      const policy = settingsOf(project).team ?? { mode: 'adaptive', maxEngineers: 4, maxReviewers: 1, maxCritics: 1, autoScale: true, continuousMembers: true }
      const limit = role === 'engineer' ? policy.maxEngineers : role === 'reviewer' ? policy.maxReviewers : policy.maxCritics
      const active = api.listMembers(projectId).filter((member) => member.role === role && member.retireState !== 'retired').length
      if (active + count > limit) throw new LedgerError('TEAM_LIMIT_REACHED', `${role} limit is ${limit}`)
      const created = []
      let revision = project.revision
      for (let index = 0; index < count; index += 1) {
        const id = `${role}-${randomUUID()}`
        const result = api.upsertMember({ projectId, expectedRevision: revision, id, role, sessionId: null, modelRoute: null, activity: 'starting', continuous: true })
        revision = result.project.revision
        created.push(result.member)
      }
      return { project: requireProject(projectId), members: created, policy, reason }
    },

    markMemberSession({ projectId, memberId, sessionId }) {
      return transaction(() => {
        const member = requireMember(projectId, memberId)
        if (member.retireState === 'retired') throw new LedgerError('STALE_ATTEMPT', 'a retired member cannot receive a session')
        // M03: Preserve 'running' or 'stopping' activity when an active attempt is already bound!
        const nextActivity = (member.activity === 'running' || member.activity === 'stopping' || member.currentAttemptId !== null)
          ? member.activity
          : 'idle'
        database.prepare('UPDATE members SET session_id = ?, activity = ?, observed_at = ? WHERE project_id = ? AND id = ?')
          .run(sessionId, nextActivity, now(), projectId, memberId)
        return requireMember(projectId, memberId)
      })
    },

    startTaskForMember({ projectId, taskId, memberId, expectedRevision }) {
      return transaction(() => {
        const project = requireProject(projectId)
        requireProjectRevision(project, expectedRevision)
        const task = requireTask(projectId, taskId)
        const member = requireMember(projectId, memberId)
        if (member.retireState === 'retired') throw new LedgerError('STALE_ATTEMPT', 'member is retired')
        if (typeof member.sessionId !== 'string' || member.sessionId.length === 0) throw new LedgerError('MEMBER_NOT_READY', 'the persistent member has no live session')
        if (task.state !== 'pending') throw new LedgerError('INVALID_STATE', 'task is not pending')
        const attemptId = randomUUID()
        const timestamp = now()
        const startedSeq = appendProjectEvent(projectId, 'attempt.started', 'attempt', attemptId, { taskId, memberId })
        const req = requireRequirement(projectId, task.requirementId)
        database.prepare(`INSERT INTO attempts
          (id, project_id, task_id, member_id, session_id, run_id, generation, state, started_at, started_seq)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`)
          .run(attemptId, projectId, taskId, memberId, member.sessionId, project.runId, nextGeneration(projectId, taskId), timestamp, startedSeq)
        upsertAttemptContext(projectId, attemptId, req.specVersion ?? 1, [])
        database.prepare(`UPDATE tasks SET state = 'running', current_attempt_id = ?, member_id = ? WHERE project_id = ? AND id = ?`)
          .run(attemptId, memberId, projectId, taskId)
        database.prepare('UPDATE members SET activity = ?, current_attempt_id = ? WHERE project_id = ? AND id = ?')
          .run('running', attemptId, projectId, memberId)
        return { project: requireProject(projectId), attempt: requireAttempt(projectId, attemptId) }
      })
    },

    requestMemberRetirement({ projectId, memberId, reason }) {
      return transaction(() => {
        const member = requireMember(projectId, memberId)
        if (member.retireState === 'retired') return { member, state: 'retired' }
        if (database.prepare(`SELECT 1 FROM attempts WHERE project_id = ? AND member_id = ?
          AND state IN ('recovery_pending','stopping') LIMIT 1`).get(projectId, memberId)) {
          throw new LedgerError('RECOVERY_UNSETTLED', 'retirement must wait for the previous execution to settle')
        }
        const hasUnsettledAttempt = Boolean(database.prepare(`
          SELECT 1 FROM attempts WHERE project_id = ? AND member_id = ?
            AND (state IN ('reserved','active','stopping','recovery_pending') OR quiescent_at IS NULL) LIMIT 1
        `).get(projectId, memberId))
        const busy = (member.currentAttemptId !== null && member.currentAttemptId !== undefined) || hasUnsettledAttempt
        database.prepare('UPDATE members SET retire_state=?, activity=? WHERE project_id=? AND id=?')
          .run(busy ? 'pending' : 'retired', busy ? 'stopping' : 'offline', projectId, memberId)
        return { member: requireMember(projectId, memberId), state: busy ? 'pending' : 'retired', reason }
      })
    },

    confirmMemberRetired({ projectId, memberId, quiescenceReceipt }) {
      const member = requireMember(projectId, memberId)
      if (member.retireState !== 'pending') throw new LedgerError('START_INVALID_STAGE', 'member is not pending retirement')
      if (!quiescenceReceipt || quiescenceReceipt.kind !== 'quiescence_receipt'
        || quiescenceReceipt.projectId !== projectId || quiescenceReceipt.memberId !== memberId
        || quiescenceReceipt.sessionId !== member.sessionId
        || !Number.isFinite(quiescenceReceipt.observedAt)) {
        throw new LedgerError('EVIDENCE_UNTRUSTED', 'a host quiescence receipt is required')
      }
      const project = requireProject(projectId)
      if (quiescenceReceipt.runId !== undefined && quiescenceReceipt.runId !== null && quiescenceReceipt.runId !== project.runId) {
        throw new LedgerError('STALE_ATTEMPT', 'the quiescence receipt belongs to an old run generation')
      }
      if ((quiescenceReceipt.attemptId ?? null) !== (member.currentAttemptId ?? null)) {
        throw new LedgerError('STALE_ATTEMPT', 'the quiescence receipt belongs to an old attempt generation')
      }
      if (quiescenceReceipt.attemptId !== undefined && quiescenceReceipt.attemptId !== null) {
        const receiptAttempt = database.prepare('SELECT * FROM attempts WHERE project_id = ? AND id = ?').get(projectId, quiescenceReceipt.attemptId)
        if (receiptAttempt === undefined || receiptAttempt.member_id !== memberId || receiptAttempt.run_id !== project.runId) {
          throw new LedgerError('STALE_ATTEMPT', 'the quiescence receipt belongs to an old attempt generation')
        }
      }
      return transaction(() => {
        const open = database.prepare("SELECT id FROM attempts WHERE project_id = ? AND member_id = ? AND state IN ('reserved','active','stopping','recovery_pending')").all(projectId, memberId)
        if (open.some(attempt => attempt.id !== quiescenceReceipt.attemptId)) {
          throw new LedgerError('RECOVERY_UNSETTLED', 'a retirement receipt cannot settle another execution')
        }
        const timestamp = now()
        for (const attempt of open) {
          database.prepare("UPDATE attempts SET state = 'revoked', ended_at = ?, quiescent_at = ? WHERE id = ?").run(timestamp, timestamp, attempt.id)
          database.prepare('DELETE FROM resource_locks WHERE project_id = ? AND attempt_id = ?').run(projectId, attempt.id)
          const inv = invalidateDraftsForRevokedAttempt(
            projectId, attempt.id, timestamp, 'review attempt invalidated on member retirement',
          )
          if (!inv.cancelledTask) {
            database.prepare("UPDATE tasks SET state = 'pending', current_attempt_id = NULL, member_id = NULL WHERE project_id = ? AND current_attempt_id = ? AND state IN ('dispatching','running','recovery_pending')")
              .run(projectId, attempt.id)
          }
        }
        database.prepare('UPDATE members SET retire_state=?, activity=?, current_attempt_id=NULL, retired_at=? WHERE project_id=? AND id=?')
          .run('retired', 'offline', timestamp, projectId, memberId)
        bumpRevision(project)
        return requireMember(projectId, memberId)
      })
    },



    getBudgetUsage(projectId, requirementId) {
      const project = requireProject(projectId)
      return budgetUsage(project, requireId(requirementId, 'requirementId'))
    },

    exportProject(projectId) {
      const project = requireProject(projectId)
      ensureOpen()
      database.exec('BEGIN')
      try {
        const data = {
          contractVersion: CONTRACT_VERSION,
          exportedAt: now(),
          workspaceDigest: sha256(project.workspace),
          project: projectForExport(project),
          requirements: api.listRequirements(projectId),
          requirementRevisions: api.listRequirements(projectId).flatMap((req) => api.listRequirementRevisions(projectId, req.id)),
          tasks: api.listTasks(projectId),
          attempts: api.listAttempts(projectId),
          plans: api.listPlans(projectId),
          messages: api.listMessages(projectId),
          handoffs: api.listHandoffs(projectId),
          reviews: api.listReviews(projectId),
          evidence: api.listEvidence(projectId),
          snapshots: api.listSnapshots(projectId),
          workspaceAudits: api.listWorkspaceAudits(projectId),
          failures: api.listFailures(projectId),
          improvements: api.listImprovements(projectId),
          controls: api.listControls(projectId),
          operations: api.listOperations(projectId),
        }
        database.exec('COMMIT')
        const digest = sha256(stableStringify(data))
        return { ...data, sha256: digest }
      } catch (error) {
        try { database.exec('ROLLBACK') } catch { /* the original error wins */ }
        throw error
      }
    },

    backup(destinationPath) {
      ensureOpen()
      if (typeof destinationPath !== 'string' || !isAbsolute(destinationPath)) {
        throw new LedgerError('INVALID_INPUT', 'backup destination must be an absolute path')
      }
      if (existsSync(destinationPath)) throw new LedgerError('BACKUP_EXISTS', 'backup destination already exists')
      try {
        mkdirSync(dirname(destinationPath), { recursive: true })
        database.exec(`VACUUM INTO '${destinationPath.replaceAll("'", "''")}'`)
        return { path: destinationPath, bytes: statSync(destinationPath).size }
      } catch (error) {
        if (error instanceof LedgerError) throw error
        throw new LedgerError('BACKUP_FAILED', 'backup could not be created; the live database was not modified')
      }
    },

    close() {
      if (closed) return
      closed = true
      try { database.close() } finally { lock?.release() }
    },
  }
  return api
}
