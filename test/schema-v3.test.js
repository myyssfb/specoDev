import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'

import { openLedger } from '../src/core/ledger.js'
import { temporaryWorkspace } from './helpers/session-team-fixture.js'

function forceUserVersion(path, version) {
  const database = new DatabaseSync(path)
  database.exec(`PRAGMA user_version = ${Number(version)}`)
  database.close()
}

test('schema v2 migrates to v3 with backup, legacy rows unbound and idempotent reopen', () => {
  const dir = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'autodev-v3-')))
  const file = join(dir, 'ledger.sqlite')
  const legacy = openLedger(file)
  legacy.createProject({ id: 'legacy', name: '旧项目', workspace: dir, goal: 'legacy' })
  legacy.close()
  forceUserVersion(file, 2)
  const upgraded = openLedger(file)
  try {
    assert.equal(upgraded.getProject('legacy').id, 'legacy')
    assert.equal(upgraded.getProject('legacy').sessionId, null)
    assert.equal(upgraded.getProject('legacy').workspaceSource, 'configured')
    assert.equal(upgraded.getSessionDraft('s1'), null)
    assert.ok(readdirSync(dir).some((name) => name.includes('.v2-backup-')), 'a migration backup is retained')
  } finally {
    upgraded.close()
  }
  const again = openLedger(file)
  try {
    assert.equal(again.getProject('legacy').id, 'legacy')
  } finally {
    again.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a session binds one project and one workspace lease', () => {
  const workspace = temporaryWorkspace('autodev-v3-lease-')
  const ledger = openLedger(':memory:')
  try {
    ledger.createProject({ id: 'p1', name: 'p', workspace, goal: 'g', sessionId: 's1' })
    assert.throws(() => ledger.createProject({ id: 'p2', name: 'p2', workspace, goal: 'g', sessionId: 's1' }),
      (error) => error.code === 'SESSION_TEAM_EXISTS')
    ledger.acquireWorkspaceLease({ workspace, sessionId: 's1', projectId: 'p1' })
    assert.throws(() => ledger.acquireWorkspaceLease({ workspace, sessionId: 's2', projectId: 'p2' }),
      (error) => error.code === 'SESSION_DIRECTORY_BUSY')
    ledger.releaseWorkspaceLease('p1')
    assert.equal(ledger.acquireWorkspaceLease({ workspace, sessionId: 's2', projectId: 'p2' }).acquired, true)
  } finally {
    ledger.close()
    rmSync(workspace, { recursive: true, force: true })
  }
})
