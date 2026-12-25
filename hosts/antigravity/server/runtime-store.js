import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/**
 * Antigravity-specific persistent runtime store.
 *
 * Lives alongside (not inside) ledger.sqlite under the plugin data directory
 * so Antigravity conversation bindings, one-time launch markers, and host
 * workspace observations remain crash-safe without altering DSH ledger schema.
 */
export function openRuntimeStore({ dbPath, managedSessionsPath = null, clock = Date.now } = {}) {
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS session_workspaces (
      session_id TEXT PRIMARY KEY,
      workspace TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'host_workspace_paths',
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conversation_bindings (
      conversation_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('coordinator', 'member')),
      project_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      role TEXT NOT NULL,
      attempt_id TEXT NULL,
      parent_conversation_id TEXT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      bound_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS launch_markers (
      nonce TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('coordinator', 'member')),
      project_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      role TEXT NOT NULL,
      attempt_id TEXT NULL,
      operation_id TEXT NULL,
      captain_nonce TEXT NULL,
      expected_agent_type TEXT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER NULL,
      bound_conversation_id TEXT NULL
    );

    CREATE TABLE IF NOT EXISTS persistent_attempts (
      session_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      run_id TEXT NULL,
      generation INTEGER NULL,
      snapshot_id TEXT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS resume_workspace_checks (
      project_id TEXT PRIMARY KEY,
      session_id TEXT NULL,
      workspace TEXT NOT NULL,
      snapshot TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `)

  function tx(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* ignore rollback errors */ }
      throw error
    }
  }

  function syncManagedSessionsFile() {
    if (!managedSessionsPath) return
    const rows = db.prepare('SELECT conversation_id, kind, project_id, member_id, role, active FROM conversation_bindings').all()
    const payload = JSON.stringify({
      updatedAt: clock(),
      sessions: rows.map((r) => ({
        conversationId: r.conversation_id,
        kind: r.kind,
        projectId: r.project_id,
        memberId: r.member_id,
        role: r.role,
        active: r.active === 1,
      })),
    }, null, 2)
    mkdirSync(dirname(managedSessionsPath), { recursive: true })
    const tmp = `${managedSessionsPath}.${process.pid}.${randomUUID()}.tmp`
    writeFileSync(tmp, payload, 'utf8')
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        renameSync(tmp, managedSessionsPath)
        return
      } catch (err) {
        if ((err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') && attempt < 7) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1))
          continue
        }
        throw err
      }
    }
  }

  function recordWorkspace({ sessionId, workspace, source = 'host_workspace_paths' }) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null
    if (typeof workspace !== 'string' || workspace.length === 0) return null
    const now = clock()
    db.prepare(`
      INSERT INTO session_workspaces (session_id, workspace, source, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        workspace = excluded.workspace,
        source = excluded.source,
        updated_at = excluded.updated_at
    `).run(sessionId, workspace, source, now)
    return { sessionId, workspace, source, updatedAt: now }
  }

  function getWorkspace(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null
    const row = db.prepare('SELECT session_id, workspace, source, updated_at FROM session_workspaces WHERE session_id = ?').get(sessionId)
    if (!row) return null
    return {
      sessionId: row.session_id,
      workspace: row.workspace,
      source: row.source,
      updatedAt: row.updated_at,
    }
  }

  function recordResumeBaseline({ projectId, sessionId = null, workspace, snapshot }) {
    if (typeof projectId !== 'string' || projectId.length === 0) return null
    if (typeof workspace !== 'string' || workspace.length === 0) return null
    if (!snapshot || typeof snapshot !== 'object') return null
    const now = clock()
    db.prepare(`
      INSERT INTO resume_workspace_checks (project_id, session_id, workspace, snapshot, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        session_id = excluded.session_id,
        workspace = excluded.workspace,
        snapshot = excluded.snapshot,
        updated_at = excluded.updated_at
    `).run(projectId, sessionId, workspace, JSON.stringify(snapshot), now)
    return { projectId, sessionId, workspace, snapshot, updatedAt: now }
  }

  function getResumeBaseline(projectId) {
    if (typeof projectId !== 'string' || projectId.length === 0) return null
    const row = db.prepare('SELECT * FROM resume_workspace_checks WHERE project_id = ?').get(projectId)
    if (!row) return null
    let snapshot
    try { snapshot = JSON.parse(row.snapshot) } catch { return null }
    if (!snapshot || typeof snapshot !== 'object') return null
    return {
      projectId: row.project_id,
      sessionId: row.session_id,
      workspace: row.workspace,
      snapshot,
      updatedAt: row.updated_at,
    }
  }

  function clearResumeBaseline(projectId) {
    if (typeof projectId !== 'string' || projectId.length === 0) return { cleared: false }
    const result = db.prepare('DELETE FROM resume_workspace_checks WHERE project_id = ?').run(projectId)
    return { cleared: Number(result.changes) > 0 }
  }

  function createLaunchMarker({
    kind,
    projectId,
    memberId,
    role,
    attemptId = null,
    operationId = null,
    captainNonce = null,
    expectedAgentType = null,
    ttlMs = 60 * 60 * 1000,
  }) {
    const nonce = randomUUID()
    const createdAt = clock()
    const expiresAt = createdAt + ttlMs
    db.prepare(`
      INSERT INTO launch_markers (
        nonce, kind, project_id, member_id, role, attempt_id, operation_id,
        captain_nonce, expected_agent_type, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(nonce, kind, projectId, memberId, role, attemptId, operationId, captainNonce, expectedAgentType, createdAt, expiresAt)
    return {
      nonce,
      marker: kind === 'coordinator' ? `[specodev-coordinator:${nonce}]` : `[specodev-member:${nonce}]`,
      kind,
      projectId,
      memberId,
      role,
      attemptId,
      operationId,
      captainNonce,
      expectedAgentType,
      expiresAt,
    }
  }

  function getLaunchMarker(nonce) {
    const row = db.prepare('SELECT * FROM launch_markers WHERE nonce = ?').get(nonce)
    if (!row) return null
    return {
      nonce: row.nonce,
      kind: row.kind,
      projectId: row.project_id,
      memberId: row.member_id,
      role: row.role,
      attemptId: row.attempt_id,
      operationId: row.operation_id,
      captainNonce: row.captain_nonce,
      expectedAgentType: row.expected_agent_type,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      consumedAt: row.consumed_at,
      boundConversationId: row.bound_conversation_id,
    }
  }

  function consumeLaunchMarker({ nonce, conversationId, expectedKind = null, parentConversationId = null }) {
    if (typeof nonce !== 'string' || nonce.length === 0 || typeof conversationId !== 'string' || conversationId.length === 0) {
      return { ok: false, code: 'MARKER_INVALID' }
    }
    const result = tx(() => {
      const marker = getLaunchMarker(nonce)
      if (!marker) return { ok: false, code: 'MARKER_UNKNOWN' }
      if (expectedKind && marker.kind !== expectedKind) return { ok: false, code: 'MARKER_KIND_MISMATCH' }
      const now = clock()
      if (marker.consumedAt !== null) {
        if (marker.boundConversationId !== conversationId) {
          return { ok: false, code: 'MARKER_REPLAYED' }
        }
        const existingBinding = getConversation(conversationId)
        if (!existingBinding || !existingBinding.active) {
          return { ok: false, code: 'BINDING_REVOKED' }
        }
        // Idempotent re-observation of an already-active bound conversation
        if (marker.attemptId && existingBinding.attemptId !== marker.attemptId) {
          db.prepare('UPDATE conversation_bindings SET attempt_id = ?, updated_at = ? WHERE conversation_id = ?')
            .run(marker.attemptId, now, conversationId)
        }
        return { ok: true, reused: true, marker, binding: getConversation(conversationId) }
      }
      if (marker.expiresAt < now) return { ok: false, code: 'MARKER_EXPIRED' }
      db.prepare('UPDATE launch_markers SET consumed_at = ?, bound_conversation_id = ? WHERE nonce = ?')
        .run(now, conversationId, nonce)
      // I08: Atomically revoke any other active binding for the same member so double-binding is impossible
      if (marker.kind === 'member' && marker.projectId && marker.memberId) {
        db.prepare(`
          UPDATE conversation_bindings
          SET active = 0, updated_at = ?
          WHERE project_id = ? AND member_id = ? AND conversation_id != ? AND active = 1
        `).run(now, marker.projectId, marker.memberId, conversationId)
      }
      db.prepare(`
        INSERT INTO conversation_bindings (
          conversation_id, kind, project_id, member_id, role, attempt_id, parent_conversation_id, active, bound_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
          kind = excluded.kind,
          project_id = excluded.project_id,
          member_id = excluded.member_id,
          role = excluded.role,
          attempt_id = COALESCE(excluded.attempt_id, conversation_bindings.attempt_id),
          active = 1,
          updated_at = excluded.updated_at
      `).run(conversationId, marker.kind, marker.projectId, marker.memberId, marker.role, marker.attemptId, parentConversationId, now, now)
      return { ok: true, reused: false, marker: getLaunchMarker(nonce), binding: getConversation(conversationId) }
    })
    if (result.ok) syncManagedSessionsFile()
    return result
  }

  function getConversation(conversationId) {
    if (typeof conversationId !== 'string' || conversationId.length === 0) return null
    const row = db.prepare('SELECT * FROM conversation_bindings WHERE conversation_id = ?').get(conversationId)
    if (!row) return null
    return {
      conversationId: row.conversation_id,
      kind: row.kind,
      projectId: row.project_id,
      memberId: row.member_id,
      role: row.role,
      attemptId: row.attempt_id,
      parentConversationId: row.parent_conversation_id,
      active: row.active === 1,
      boundAt: row.bound_at,
      updatedAt: row.updated_at,
    }
  }

  function findCaptainNonceForCoordinator(coordinatorConversationId) {
    const row = db.prepare(`
      SELECT captain_nonce, project_id, member_id, operation_id
      FROM launch_markers
      WHERE bound_conversation_id = ? AND kind = 'coordinator' AND captain_nonce IS NOT NULL
      ORDER BY created_at DESC LIMIT 1
    `).get(coordinatorConversationId)
    if (!row) return null
    return {
      captainNonce: row.captain_nonce,
      projectId: row.project_id,
      memberId: row.member_id,
      operationId: row.operation_id,
    }
  }

  function updateBindingAttempt({ conversationId, attemptId }) {
    const now = clock()
    db.prepare('UPDATE conversation_bindings SET attempt_id = ?, updated_at = ? WHERE conversation_id = ?')
      .run(attemptId ?? null, now, conversationId)
    return getConversation(conversationId)
  }

  function bindPersistentAttempt({ sessionId, projectId, memberId, attemptId, runId = null, generation = null, snapshotId = null }) {
    const now = clock()
    tx(() => {
      db.prepare(`
        INSERT INTO persistent_attempts (session_id, project_id, member_id, attempt_id, run_id, generation, snapshot_id, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          project_id = excluded.project_id,
          member_id = excluded.member_id,
          attempt_id = excluded.attempt_id,
          run_id = excluded.run_id,
          generation = excluded.generation,
          snapshot_id = excluded.snapshot_id,
          updated_at = excluded.updated_at
      `).run(sessionId, projectId, memberId, attemptId, runId, generation, snapshotId, now)
      db.prepare('UPDATE conversation_bindings SET attempt_id = ?, updated_at = ? WHERE conversation_id = ?')
        .run(attemptId, now, sessionId)
    })
  }

  function getPersistentAttempt(sessionId) {
    const row = db.prepare('SELECT * FROM persistent_attempts WHERE session_id = ?').get(sessionId)
    if (!row) return null
    return {
      sessionId: row.session_id,
      projectId: row.project_id,
      memberId: row.member_id,
      attemptId: row.attempt_id,
      runId: row.run_id,
      generation: row.generation,
      snapshotId: row.snapshot_id,
      updatedAt: row.updated_at,
    }
  }

  function revokeLaunchMarkersByAttempt(attemptId) {
    if (typeof attemptId !== 'string' || attemptId.length === 0) return { revoked: 0 }
    const expiredAt = clock() - 1
    const result = tx(() => db.prepare(
      'UPDATE launch_markers SET expires_at = MIN(expires_at, ?) WHERE attempt_id = ? AND consumed_at IS NULL',
    ).run(expiredAt, attemptId))
    return { revoked: Number(result.changes) }
  }

  function revokeLaunchMarkersByProject(projectId) {
    if (typeof projectId !== 'string' || projectId.length === 0) return { revoked: 0 }
    const expiredAt = clock() - 1
    const result = tx(() => db.prepare(
      'UPDATE launch_markers SET expires_at = MIN(expires_at, ?) WHERE project_id = ? AND consumed_at IS NULL',
    ).run(expiredAt, projectId))
    return { revoked: Number(result.changes) }
  }

  function revokeBySession(sessionId) {
    const now = clock()
    tx(() => {
      db.prepare('UPDATE conversation_bindings SET active = 0, updated_at = ? WHERE conversation_id = ?').run(now, sessionId)
    })
    syncManagedSessionsFile()
  }

  function revokeByMember({ projectId, memberId = null, attemptId = null } = {}) {
    if (typeof projectId !== 'string' || projectId.length === 0) return
    if (!memberId && !attemptId) return
    const now = clock()
    tx(() => {
      if (memberId && attemptId) {
        db.prepare('UPDATE conversation_bindings SET active = 0, updated_at = ? WHERE project_id = ? AND (member_id = ? OR attempt_id = ?)')
          .run(now, projectId, memberId, attemptId)
        db.prepare('UPDATE launch_markers SET expires_at = MIN(expires_at, ?) WHERE project_id = ? AND (member_id = ? OR attempt_id = ?) AND consumed_at IS NULL')
          .run(now - 1, projectId, memberId, attemptId)
      } else if (memberId) {
        db.prepare('UPDATE conversation_bindings SET active = 0, updated_at = ? WHERE project_id = ? AND member_id = ?')
          .run(now, projectId, memberId)
        db.prepare('UPDATE launch_markers SET expires_at = MIN(expires_at, ?) WHERE project_id = ? AND member_id = ? AND consumed_at IS NULL')
          .run(now - 1, projectId, memberId)
      } else {
        db.prepare('UPDATE conversation_bindings SET active = 0, updated_at = ? WHERE project_id = ? AND attempt_id = ?')
          .run(now, projectId, attemptId)
        db.prepare('UPDATE launch_markers SET expires_at = MIN(expires_at, ?) WHERE project_id = ? AND attempt_id = ? AND consumed_at IS NULL')
          .run(now - 1, projectId, attemptId)
      }
    })
    syncManagedSessionsFile()
  }

  function revokeByProject(projectId) {
    const now = clock()
    tx(() => {
      db.prepare('UPDATE conversation_bindings SET active = 0, updated_at = ? WHERE project_id = ?').run(now, projectId)
      db.prepare('UPDATE launch_markers SET expires_at = MIN(expires_at, ?) WHERE project_id = ? AND consumed_at IS NULL')
        .run(now - 1, projectId)
    })
    syncManagedSessionsFile()
  }

  function close() {
    db.close()
  }

  syncManagedSessionsFile()

  return {
    recordWorkspace,
    getWorkspace,
    recordResumeBaseline,
    getResumeBaseline,
    clearResumeBaseline,
    createLaunchMarker,
    getLaunchMarker,
    consumeLaunchMarker,
    getConversation,
    findCaptainNonceForCoordinator,
    updateBindingAttempt,
    bindPersistentAttempt,
    getPersistentAttempt,
    revokeLaunchMarkersByAttempt,
    revokeLaunchMarkersByProject,
    revokeByMember,
    revokeBySession,
    revokeByProject,
    close,
  }
}
