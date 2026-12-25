import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAntigravityHostAdapter } from '../hosts/antigravity/server/host-adapter.js'
import { archiveAcceptedRequirement } from '../hosts/antigravity/server/workspace-memory.js'
import { createAcceptance } from '../hosts/antigravity/shared/core/acceptance.js'
import { openLedger } from '../hosts/antigravity/shared/core/ledger.js'
import { createEvidenceStore } from '../hosts/antigravity/shared/host/evidence.js'

for (const changed of [false, true]) {
  test(`Antigravity joint review ${changed ? 'rejects evidence across code changes' : 'archives two checks on one snapshot'}`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'host-snapshot-'))
    const workspace = join(root, 'workspace')
    mkdirSync(workspace)
    const source = join(workspace, 'app.js')
    writeFileSync(source, 'module.exports = 1')
    const ledger = openLedger(':memory:')
    t.after(() => {
      ledger.close()
      rmSync(root, { recursive: true, force: true, maxRetries: 5 })
    })
    const evidenceStore = createEvidenceStore({ ledger, artifactRoot: join(root, 'logs') })
    const host = createAntigravityHostAdapter({ ledger, evidenceStore, runtimeStore: {} })
    const acceptance = createAcceptance({ ledger, evidenceStore })
    const projectId = 'project'
    const requirementId = 'req'
    const revision = () => ({ projectId, expectedRevision: ledger.getProject(projectId).revision })
    const project = ledger.createProject({ id: projectId, workspace, name: 'Snapshot', goal: 'Check both tasks' })
    ledger.updateAuthorization(projectId, project.revision, { capabilities: ['dispatch', 'workspace_write', 'verification'], sourceRef: { kind: 'user_command', id: 'test' } })
    ledger.startProject(projectId, ledger.getProject(projectId).revision)
    const tasks = ['second', 'first']
    const acceptanceCriteria = tasks.map(id => ({ id, text: `Check ${id}`, commandIds: [id] }))
    ledger.addRequirement({ ...revision(), id: requirementId, title: 'Both checks', acceptanceCriteria })
    for (const criterion of acceptanceCriteria) {
      const id = criterion.id
      ledger.addTask({ ...revision(), requirementId, id, title: id, kind: 'implementation',
        acceptanceCriteria: [criterion], verifyCommands: [{ id, executable: 'node', args: ['app.js', id] }] })
    }
    ledger.addTask({ ...revision(), requirementId, id: 'review', title: 'Review', kind: 'review', dependencies: tasks })
    for (const role of ['engineer', 'reviewer']) {
      ledger.upsertMember({ ...revision(), id: role, role, sessionId: `session-${role}`, activity: 'idle' })
    }
    const start = (taskId, memberId) => ({ kind: 'member', projectId, memberId, sessionId: `session-${memberId}`,
      attemptId: ledger.startTask({ ...revision(), taskId, memberId }).attempt.id })
    const results = []
    for (const taskId of tasks) {
      if (changed && results.length) writeFileSync(source, 'module.exports = 2')
      const actor = start(taskId, 'engineer')
      const { result } = await host.runVerification(actor, { projectId, taskId, attemptId: actor.attemptId, commandId: taskId })
      assert.equal(result.status, 'passed', result.outputPreview)
      results.push(result)
      ledger.finishTask({ ...revision(), taskId, attemptId: actor.attemptId, memberId: actor.memberId,
        status: 'completed', evidenceIds: [result.evidenceId] })
      ledger.recordAttemptQuiescence({ ...revision(), attemptId: actor.attemptId })
    }
    const reviewer = start('review', 'reviewer')
    const snapshotId = results[1].snapshotId
    const submit = () => acceptance.submitDraft(reviewer, { projectId, taskId: 'review', attemptId: reviewer.attemptId, snapshotId,
      criteria: results.map(r => ({
        criterionId: r.commandId, commandIds: [r.commandId], status: 'passed', evidenceIds: [r.evidenceId],
        reason: `verified ${r.commandId}`, businessBasis: `matches ${r.commandId} check`, normativeCheck: 'none: no mounted norms',
      })),
      findings: [], evidenceIds: [] })
    if (changed) {
      assert.notEqual(snapshotId, results[0].snapshotId)
      assert.throws(submit, { code: 'VERSION_MISMATCH' })
      return
    }
    assert.equal(snapshotId, results[0].snapshotId)
    const draft = submit()
    acceptance.finalize(reviewer, { projectId, draftId: draft.review.id, verdict: 'pass', reason: 'Both checks passed' })
    ledger.recordAttemptQuiescence({ ...revision(), attemptId: reviewer.attemptId })
    const archive = archiveAcceptedRequirement({ ledger, acceptance, projectId, requirementId, snapshotId })
    assert.equal(archive.archived, true, archive.reason)
  })
}
