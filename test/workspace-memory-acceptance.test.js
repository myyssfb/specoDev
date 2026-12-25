import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { archiveAcceptedRequirement, readWorkspaceMemory, renderMemoryBrief } from '../hosts/antigravity/server/workspace-memory.js'

function fixture(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'specodev-memory-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))
  const projectId = 'project-12345678'
  const requirementId = 'req-1'
  const state = { latest: 'snap-1', verdict: 'pass' }
  const ledger = {
    getProject: id => id === projectId ? { id, workspace } : undefined,
    listRequirements: () => [{ id: requirementId, title: 'Generated archive' }],
    listReviews: () => [], listTasks: () => [], listEvidence: () => [], listFailures: () => [],
  }
  const acceptance = {
    assertRequirementAccepted(pid, rid, sid) {
      if (pid !== projectId || rid !== requirementId || sid !== state.latest || state.verdict !== 'pass') throw new Error('unaccepted')
      return { reviewIds: [], evidenceIds: [] }
    },
  }
  const archive = () => archiveAcceptedRequirement({ ledger, acceptance, projectId, requirementId, snapshotId: state.latest })
  const read = () => readWorkspaceMemory(workspace, { ledger, acceptance })
  const path = join(workspace, archive().specPath)
  return { workspace, read, archive, path, state }
}

for (const change of [{ verdict: 'needs_revision' }, { verdict: 'blocked' }, { latest: 'snap-2' }]) {
  test(`archive is rechecked after ${JSON.stringify(change)}`, t => {
    const { read, path, state } = fixture(t)
    const original = readFileSync(path, 'utf8')
    assert.match(renderMemoryBrief(read()), /已验收的历史规格/)
    Object.assign(state, change)
    assert.equal(read().specs.length, 0)
    assert.doesNotMatch(renderMemoryBrief(read()), /Generated archive/)
    assert.equal(readFileSync(path, 'utf8'), original)
  })
}

test('a new pass keeps the previous snapshot on disk and only reuses the latest', t => {
  const { read, path, state, archive } = fixture(t)
  state.latest = 'snap-2'
  assert.equal(archive().archived, true)
  assert.match(readFileSync(path, 'utf8'), /snap-1/)
  assert.equal(read().specs.length, 1)
  assert.match(read().specs[0].excerpt, /snap-2/)
})

test('unverified and legacy generated records cannot promote manual notes to accepted specs', t => {
  const { workspace, read, state } = fixture(t)
  const dir = join(workspace, '.specodev', 'specs')
  writeFileSync(join(dir, 'manual.md'), 'Manual convention')
  writeFileSync(join(dir, 'old.md'), '# Old archive\n- 需求 ID：`old`\n- 归档时间：yesterday\n- 独立验收：通过（1 次终裁）')
  state.verdict = 'blocked'
  for (const memory of [read(), readWorkspaceMemory(workspace)]) {
    const brief = renderMemoryBrief(memory)
    assert.match(brief, /Manual convention/)
    assert.doesNotMatch(brief, /已验收的历史规格|Old archive|Generated archive/)
  }
})

test('S12-01: multiple projects and requirements sharing one workspace stay isolated by project/requirement/specVersion/snapshot, with legacy .autodev fallback kept as reference', t => {
  const workspace = mkdtempSync(join(tmpdir(), 'specodev-memory-interleave-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))
  mkdirSync(join(workspace, '.autodev', 'specs'), { recursive: true })
  writeFileSync(join(workspace, '.autodev', 'constitution.md'), '# Legacy Constitution\n- Legacy rule\n', 'utf8')
  writeFileSync(join(workspace, '.autodev', 'specs', 'legacy-req.md'), '# Legacy archive\n- 归档时间：yesterday\n- 独立验收：通过', 'utf8')
  const projects = {
    'project-aaaa1111': { id: 'project-aaaa1111', workspace },
    'project-bbbb2222': { id: 'project-bbbb2222', workspace },
  }
  const requirements = {
    'project-aaaa1111': [{ id: 'req-alpha', title: 'Alpha Requirement' }, { id: 'req-shared', title: 'Alpha Shared' }],
    'project-bbbb2222': [{ id: 'req-beta', title: 'Beta Requirement' }, { id: 'req-shared', title: 'Beta Shared' }],
  }
  const valid = new Set([
    'project-aaaa1111|req-alpha|snap-a1',
    'project-aaaa1111|req-shared|snap-a2',
    'project-bbbb2222|req-beta|snap-b1',
    'project-bbbb2222|req-shared|snap-b2',
  ])
  const ledger = {
    getProject: id => projects[id],
    listRequirements: pid => requirements[pid] ?? [],
    listReviews: () => [], listTasks: () => [], listEvidence: () => [], listFailures: () => [],
    getRequirement: (pid, rid) => ({ specVersion: 1, title: `${pid}:${rid}` }),
  }
  const acceptance = {
    assertRequirementAccepted(pid, rid, sid) {
      if (!valid.has(`${pid}|${rid}|${sid}`)) throw new Error('unaccepted')
      return { reviewIds: [], evidenceIds: [], specVersion: 1 }
    },
  }
  for (const [pid, rid, sid] of [
    ['project-aaaa1111', 'req-alpha', 'snap-a1'],
    ['project-aaaa1111', 'req-shared', 'snap-a2'],
    ['project-bbbb2222', 'req-beta', 'snap-b1'],
    ['project-bbbb2222', 'req-shared', 'snap-b2'],
  ]) {
    const archived = archiveAcceptedRequirement({ ledger, acceptance, projectId: pid, requirementId: rid, snapshotId: sid })
    assert.equal(archived.archived, true, JSON.stringify(archived))
  }
  const memory = readWorkspaceMemory(workspace, { ledger, acceptance })
  assert.equal(memory.constitutionFile, '.autodev/constitution.md', 'legacy .autodev constitution fallback remains readable')
  assert.equal(memory.specs.length, 4, 'all four accepted archives across two projects/two requirements are kept separate')
  assert.equal(memory.specs.every(s => s.status === 'accepted'), true, JSON.stringify(memory.specs))
  const files = memory.specs.map(s => s.file)
  assert.equal(new Set(files).size, 4, 'same requirement id across two projects must not collide on disk')
  const brief = renderMemoryBrief(memory)
  assert.match(brief, /Alpha Requirement/u)
  assert.match(brief, /Beta Requirement/u)
  assert.match(brief, /Alpha Shared/u)
  assert.match(brief, /Beta Shared/u)
  assert.doesNotMatch(brief, /Legacy archive/u, 'legacy historical archive cannot be promoted to accepted')
  // Cross-project acceptance identity check: project A's archive cannot be validated by project B's acceptance.
  const strict = {
    assertRequirementAccepted(pid, rid, sid) {
      if (pid !== 'project-aaaa1111') throw new Error('cross-project rejected')
      return acceptance.assertRequirementAccepted(pid, rid, sid)
    },
  }
  const onlyA = readWorkspaceMemory(workspace, { ledger, acceptance: strict })
  assert.equal(onlyA.specs.length, 2)
  assert.equal(onlyA.specs.every(s => s.file.includes('aaaa1111')), true, JSON.stringify(onlyA.specs))
})
