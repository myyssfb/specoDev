import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createAcceptance } from '../src/core/acceptance.js'
import { computeVerifyCommandDigest, sha256 } from '../src/core/contracts.js'
import { createControl } from '../src/core/control.js'
import { openLedger } from '../src/core/ledger.js'
import { createEvidenceStore } from '../src/host/evidence.js'
import { buildSddTraceability } from '../hosts/antigravity/app-build/src/view-model.js'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))

function makeEnv(prefix = 'specodev-p5-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const workspace = join(root, 'workspace')
  const artifactRoot = join(root, 'artifacts')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  mkdirSync(artifactRoot, { recursive: true })
  writeFileSync(join(workspace, 'src', 'a.js'), 'export const a = 1\n', 'utf8')
  writeFileSync(join(workspace, 'src', 'b.js'), 'export const b = 2\n', 'utf8')
  return {
    root,
    workspace,
    artifactRoot,
    cleanup() {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }) } catch { /* ignore */ }
    },
  }
}

test('I11: panel SDD traceability reflects backend acceptance truth — never marks stale-snapshot, unreviewed, or overridden criteria as accepted', () => {
  const env = makeEnv('specodev-p5-i11-')
  const ledger = openLedger(':memory:')
  const evidenceStore = createEvidenceStore({ ledger, artifactRoot: env.artifactRoot })
  const acceptance = createAcceptance({ ledger, evidenceStore })
  const control = createControl({
    ledger,
    acceptance,
    scheduler: { dispatchTask: async () => ({}) },
    host: {
      capabilities: () => ({ modelCatalog: 'supported', modelRouting: 'supported', toolRestriction: 'supported', executionControl: 'supported', runtimeEvidence: 'supported' }),
      readiness: () => ({ state: 'online', missing: [], diagnostics: [] }),
    },
  })
  const unitCmd = { id: 'unit', executable: 'node', args: ['-e', '0'] }
  const unitDigest = computeVerifyCommandDigest(unitCmd)

  try {
    let p = ledger.createProject({ id: 'p-i11', name: 'I11', workspace: env.workspace, goal: 'test panel truth' })
    p = ledger.startProject(p.id, p.revision)
    p = ledger.addRequirement({
      projectId: p.id, expectedRevision: p.revision, id: 'r1', title: 'R1',
      acceptanceCriteria: [
        { id: 'ac-1', text: 'Feature A works', commandIds: ['unit'] },
        { id: 'ac-2', text: 'Feature B works', commandIds: ['unit'] },
      ],
    }).project
    for (const [id, role] of [['eng', 'engineer'], ['rev', 'reviewer']]) {
      p = ledger.upsertMember({ projectId: p.id, expectedRevision: p.revision, id, role, sessionId: `s-${id}`, activity: 'idle' }).project
    }
    p = ledger.addTask({
      projectId: p.id, expectedRevision: p.revision, id: 't-a', requirementId: 'r1',
      title: 'Impl A', kind: 'implementation', inScope: ['src/a.js'],
      acceptanceCriteria: [{ id: 'ac-1', text: 'Feature A works', commandIds: ['unit'] }],
      verifyCommands: [unitCmd],
    }).project
    p = ledger.addTask({
      projectId: p.id, expectedRevision: p.revision, id: 't-b', requirementId: 'r1',
      title: 'Impl B', kind: 'implementation', inScope: ['src/b.js'],
      acceptanceCriteria: [{ id: 'ac-2', text: 'Feature B works', commandIds: ['unit'] }],
      verifyCommands: [unitCmd],
    }).project
    p = ledger.addTask({
      projectId: p.id, expectedRevision: p.revision, id: 't-rev-a', requirementId: 'r1',
      title: 'Rev A only', kind: 'review', dependencies: ['t-a'],
    }).project

    const stA = ledger.startTask({ projectId: p.id, expectedRevision: p.revision, taskId: 't-a', memberId: 'eng' })
    p = ledger.recordSnapshot({ projectId: p.id, expectedRevision: stA.project.revision, id: 'snap-1', requirementId: 'r1', repositoryRoot: env.workspace, treeDigest: 'a'.repeat(64), dirtyDigest: 'b'.repeat(64) }).project
    const evA = evidenceStore.captureRuntimeReceipt({
      projectId: p.id, taskId: 't-a', attemptId: stA.attempt.id, sessionId: 's-eng',
      snapshotId: 'snap-1', commandId: 'unit', commandDigest: unitDigest,
      outcome: 'exited', exitCode: 0, startedAt: 10, endedAt: 20,
    })
    p = ledger.getProject(p.id)
    p = ledger.finishTask({ projectId: p.id, expectedRevision: p.revision, taskId: 't-a', attemptId: stA.attempt.id, memberId: 'eng', status: 'completed', evidenceIds: [evA] }).project
    p = ledger.recordAttemptQuiescence({ projectId: p.id, expectedRevision: p.revision, attemptId: stA.attempt.id }).project

    const stB = ledger.startTask({ projectId: p.id, expectedRevision: p.revision, taskId: 't-b', memberId: 'eng' })
    const evB = evidenceStore.captureRuntimeReceipt({
      projectId: p.id, taskId: 't-b', attemptId: stB.attempt.id, sessionId: 's-eng',
      snapshotId: 'snap-1', commandId: 'unit', commandDigest: unitDigest,
      outcome: 'exited', exitCode: 0, startedAt: 30, endedAt: 40,
    })
    p = ledger.getProject(p.id)
    p = ledger.finishTask({ projectId: p.id, expectedRevision: p.revision, taskId: 't-b', attemptId: stB.attempt.id, memberId: 'eng', status: 'completed', evidenceIds: [evB] }).project
    p = ledger.recordAttemptQuiescence({ projectId: p.id, expectedRevision: p.revision, attemptId: stB.attempt.id }).project

    // Independent reviewer ONLY reviews t-a (ac-1), NOT t-b (ac-2)!
    const stRevA = ledger.startTask({ projectId: p.id, expectedRevision: p.revision, taskId: 't-rev-a', memberId: 'rev' })
    const revActor = { kind: 'member', projectId: p.id, memberId: 'rev', sessionId: 's-rev', attemptId: stRevA.attempt.id }
    const dA = acceptance.submitDraft(revActor, {
      projectId: p.id, taskId: 't-rev-a', attemptId: stRevA.attempt.id, snapshotId: 'snap-1',
      criteria: [{ criterionId: 'ac-1', status: 'passed', evidenceIds: [evA], reason: 'verified ac-1', businessBasis: 'matches ac-1', normativeCheck: 'none' }],
      findings: [], evidenceIds: [evA],
    })
    acceptance.finalize(revActor, { projectId: p.id, draftId: dA.review.id, verdict: 'pass', reason: 'ac-1 passed', evidenceIds: [evA] })

    // 1. Snapshot MUST include backend requirementTraceability!
    const snap1View = control.getSnapshot({ kind: 'user' }, { projectId: p.id })
    assert.ok(snap1View.requirementTraceability?.r1, 'control snapshot must project backend requirementTraceability')
    const trace1 = buildSddTraceability(snap1View)
    const card1A = trace1.criteriaCards.find((c) => c.criterionId === 'ac-1')
    const card1B = trace1.criteriaCards.find((c) => c.criterionId === 'ac-2')
    assert.equal(card1A.status, 'accepted', 'reviewed ac-1 on current snap-1 should be accepted')
    assert.notEqual(card1B.status, 'accepted', 'unreviewed ac-2 MUST NOT be marked accepted just because another review passed and ac-2 has a green receipt!')
    assert.equal(snap1View.requirementTraceability.r1.accepted, false)

    // 2. Now a newer snapshot snap-2 is captured -> old snap-1 pass MUST immediately stop showing ac-1 as accepted!
    ledger.recordSnapshot({ projectId: p.id, expectedRevision: ledger.getProject(p.id).revision, id: 'snap-2', requirementId: 'r1', repositoryRoot: env.workspace, treeDigest: 'c'.repeat(64), dirtyDigest: 'd'.repeat(64) })
    const snap2View = control.getSnapshot({ kind: 'user' }, { projectId: p.id })
    const trace2 = buildSddTraceability(snap2View)
    const card2A = trace2.criteriaCards.find((c) => c.criterionId === 'ac-1')
    assert.notEqual(card2A.status, 'accepted', 'stale-snapshot pass MUST NOT render as accepted once snap-2 is captured!')

    // 3. Standalone view-model fallback (no requirementTraceability) ALSO must not falsely mark ac-2 accepted via finalPassReview && hasPassedReceipt!
    const rawViewNoProjection = { ...snap1View }
    delete rawViewNoProjection.requirementTraceability
    const fallbackTrace = buildSddTraceability(rawViewNoProjection)
    assert.notEqual(fallbackTrace.criteriaCards.find((c) => c.criterionId === 'ac-2').status, 'accepted')
  } finally {
    ledger.close()
    env.cleanup()
  }
})

test('I12: centralized secret redaction scrubs quoted spaces, Basic auth, comma lists, and cross-chunk boundary secrets with zero copy-pasted regexes', async () => {
  const evidenceMod = await import('../src/host/evidence.js')
  assert.equal(typeof evidenceMod.redactSensitiveText, 'function', 'src/host/evidence.js must export redactSensitiveText')

  const samples = [
    { input: '{"api_key": "secret value with spaces 999"}', forbidden: ['secret value', 'with spaces', '999'] },
    { input: 'Authorization: Basic dXNlcjpzZWNyZXRwYXNzMTIz', forbidden: ['dXNlcjpzZWNyZXRwYXNzMTIz'] },
    { input: 'API_KEY=alpha_key_111,beta_key_222', forbidden: ['alpha_key_111', 'beta_key_222'] },
    { input: 'DB_PASSWORD="my super secret pass"', forbidden: ['my super', 'secret pass'] },
    { input: 'Authorization: Bearer tok_live_abc123456789', forbidden: ['tok_live_abc123456789'] },
  ]
  for (const s of samples) {
    const out = evidenceMod.redactSensitiveText(s.input)
    for (const bad of s.forbidden) {
      assert.equal(out.includes(bad), false, `secret fragment '${bad}' leaked in: ${out}`)
    }
    assert.ok(out.includes('[REDACTED]'), `expected [REDACTED] in: ${out}`)
  }

  // Cross-chunk boundary test: place secret across char offset 2990..3030 and read 3000-char chunks
  const env = makeEnv('specodev-p5-i12-')
  const ledger = openLedger(':memory:')
  const store = createEvidenceStore({ ledger, artifactRoot: env.artifactRoot })
  try {
    const pad = 'x'.repeat(2990)
    const secretPayload = `${pad}API_KEY=cross_chunk_part1,cross_chunk_part2\n${'y'.repeat(100)}`
    const rel = 'boundary.log'
    writeFileSync(join(env.artifactRoot, rel), secretPayload, 'utf8')
    const refs = [{ relativePath: rel, sha256: sha256(secretPayload), sizeBytes: Buffer.byteLength(secretPayload), mediaType: 'text/plain' }]
    const c1 = store.readArtifactChunk(refs, { offset: 0, maxChars: 3000 })
    const c2 = store.readArtifactChunk(refs, { offset: c1.nextOffset, maxChars: 3000 })
    assert.equal(c1.text.includes('cross_chunk_part1'), false)
    assert.equal(c1.text.includes('cross_chunk_part2'), false)
    assert.equal(c2.text.includes('cross_chunk_part1'), false)
    assert.equal(c2.text.includes('cross_chunk_part2'), false)
    assert.ok(`${c1.text}${c2.text}`.includes('[REDACTED]'))
  } finally {
    ledger.close()
    env.cleanup()
  }

  // Source check: host-adapter.js, mcp-server.js, workspace-memory.js must NOT keep copy-pasted redaction regexes
  // and workspace-memory.js must NEVER clip before redacting (`sanitize(clip(`)
  for (const relFile of [
    'hosts/antigravity/server/host-adapter.js',
    'hosts/antigravity/server/mcp-server.js',
    'hosts/antigravity/server/workspace-memory.js',
  ]) {
    const src = readFileSync(join(repoRoot, relFile), 'utf8')
    assert.equal(src.includes('github_pat_'), false, `${relFile} must reuse centralized redactSensitiveText instead of copy-pasting regexes`)
    assert.equal(src.includes('sanitize(clip('), false, `${relFile} must redact BEFORE clipping to avoid boundary secret leaks`)
  }
})
