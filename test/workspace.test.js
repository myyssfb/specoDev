import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

import { WorkspaceError, createWorkspaceAdapter } from '../src/github/workspace.js'

const GITHUB_HTTPS = 'https://github.com/alice/project.git'

function cleanup(path) {
  if (path === undefined) return
  rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

function createFixture({ commit = true, files = { 'src/a.js': 'export const a = 1\n', 'README.md': 'hello\n' } } = {}) {
  const tempRoot = realpathSync(tmpdir())
  const root = realpathSync(mkdtempSync(join(tempRoot, 'autodev-workspace-')))
  const remoteRoot = `${root}-remote.git`
  const run = (args, options = {}) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
    if (result.status !== 0 && options.allowFailure !== true) {
      throw new Error(`git ${args.join(' ')} failed: ${result.stderr ?? result.error}`)
    }
    return result
  }
  run(['init', '-b', 'main'])
  run(['config', 'user.email', 'test@example.test'])
  run(['config', 'user.name', 'Test User'])
  run(['config', 'commit.gpgsign', 'false'])
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  if (commit) {
    run(['add', '--', '.'])
    run(['commit', '-m', 'initial'])
  }
  run(['init', '--bare', remoteRoot])
  run(['remote', 'add', 'origin', GITHUB_HTTPS])
  run(['remote', 'add', 'local', remoteRoot])
  if (commit) run(['push', 'local', 'HEAD:main'])
  return {
    root,
    remoteRoot,
    run,
    write(path, content) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), content)
    },
    read(path) {
      return readFileSync(join(root, path), 'utf8')
    },
    cleanup() {
      cleanup(root)
      cleanup(remoteRoot)
    },
  }
}

function createExecutor(fixture, projectId = 'project-1') {
  const calls = []
  return {
    calls,
    async runGit(input) {
      assert.equal(input.projectId, projectId)
      assert.ok(Array.isArray(input.args))
      assert.equal(typeof input.args[0], 'string')
      calls.push({ args: [...input.args], operationId: input.operationId ?? null })
      const result = spawnSync('git', input.args, { cwd: fixture.root, encoding: 'utf8' })
      return {
        exitCode: result.status ?? 1,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
      }
    },
  }
}

function createLedger(fixture, tasks, { projectId = 'project-1' } = {}) {
  const snapshots = new Map()
  const operations = new Map()
  return {
    projectId,
    project: { id: projectId, workspace: fixture.root },
    snapshots,
    operations,
    putSnapshot(snapshot) {
      snapshots.set(snapshot.id, snapshot)
      return snapshot
    },
    getProject(id) {
      return id === projectId ? { id: projectId, workspace: fixture.root } : undefined
    },
    listTasks(id) {
      return id === projectId ? tasks : []
    },
    getSnapshot(id, snapshotId) {
      return id === projectId ? snapshots.get(snapshotId) : undefined
    },
    updateOperation({ operationId, state, errorCode }) {
      operations.set(operationId, { state, errorCode: errorCode ?? null })
      return { operation: { id: operationId, state } }
    },
  }
}

function adapterFor(fixture, ledger) {
  return createWorkspaceAdapter({
    host: createExecutor(fixture, ledger.projectId),
    ledger,
    baseRef: 'main',
    clock: () => 1_000,
  })
}

test('inspect reports the real commit range, requirement paths and preserved user changes', async () => {
  const fixture = createFixture()
  try {
    fixture.write('notes.txt', 'user notes\n')
    fixture.write('README.md', 'user edit\n')
    fixture.write('src/staged.js', 'staged user file\n')
    fixture.run(['add', '--', 'src/staged.js'])
    const ledger = createLedger(fixture, [{ requirementId: 'req-1', inScope: ['src/a.js'] }])
    const workspace = adapterFor(fixture, ledger)
    const snapshot = await workspace.inspect({ projectId: ledger.projectId, requirementId: 'req-1' })
    assert.equal(snapshot.branch, 'main')
    assert.match(snapshot.head, /^[0-9a-f]{40}$/)
    assert.match(snapshot.base, /^[0-9a-f]{40}$/)
    assert.deepEqual(snapshot.requirementPaths, ['src/a.js'])
    assert.deepEqual(snapshot.repository, { owner: 'alice', repo: 'project' })
    assert.ok(snapshot.foreignPaths.includes('README.md'))
    assert.ok(snapshot.foreignPaths.includes('notes.txt'))
    assert.ok(snapshot.foreignPaths.includes('src/staged.js'))
    assert.ok(snapshot.statusIndex.includes('src/staged.js'))
    assert.ok(snapshot.statusWorktree.includes('README.md'))
    assert.ok(snapshot.untracked.includes('notes.txt'))
    assert.deepEqual(snapshot.blockers, [], 'disjoint user changes are protected, not a blocker')
    const digest = snapshot.digest
    const again = await workspace.inspect({ projectId: ledger.projectId, requirementId: 'req-1' })
    assert.equal(again.digest, digest)
  } finally {
    fixture.cleanup()
  }
})

test('same-file staged plus unstaged edits and foreign commits block the requirement diff', async () => {
  const fixture = createFixture()
  try {
    const ledger = createLedger(fixture, [{ requirementId: 'req-1', inScope: ['src/a.js'] }])
    const workspace = adapterFor(fixture, ledger)
    fixture.write('src/a.js', 'export const a = 2\n')
    fixture.run(['add', '--', 'src/a.js'])
    fixture.write('src/a.js', 'export const a = 3\n')
    const mixed = await workspace.inspect({ projectId: ledger.projectId, requirementId: 'req-1' })
    assert.ok(mixed.mixedPaths.includes('src/a.js'))
    assert.ok(mixed.blockers.some((blocker) => blocker.code === 'WORKSPACE_MIXED'))
    const before = fixture.run(['rev-parse', 'HEAD']).stdout.trim()
    const snapshotRecord = ledger.putSnapshot({ id: 'snap-mixed', treeDigest: mixed.digest })
    await assert.rejects(
      () => workspace.commitAndPush({
        projectId: ledger.projectId, requirementId: 'req-1', snapshotId: snapshotRecord.id,
        paths: ['src/a.js'], message: 'should not commit', operationId: 'op-mixed',
      }),
      (error) => error instanceof WorkspaceError && error.code === 'WORKSPACE_MIXED',
    )
    assert.equal(fixture.run(['rev-parse', 'HEAD']).stdout.trim(), before)
  } finally {
    fixture.cleanup()
  }
})

test('foreign commits between the base and HEAD block the PR range', async () => {
  const fixture = createFixture()
  try {
    fixture.run(['switch', '-c', 'feature/mixed'])
    fixture.write('README.md', 'unrelated commit\n')
    fixture.run(['add', '--', 'README.md'])
    fixture.run(['commit', '-m', 'unrelated change'])
    const ledger = createLedger(fixture, [{ requirementId: 'req-1', inScope: ['src/a.js'] }])
    const workspace = adapterFor(fixture, ledger)
    const snapshot = await workspace.inspect({ projectId: ledger.projectId, requirementId: 'req-1' })
    assert.deepEqual(snapshot.committedPaths, ['README.md'])
    const mixed = snapshot.blockers.find((blocker) => blocker.code === 'WORKSPACE_MIXED')
    assert.ok(mixed)
    assert.deepEqual(mixed.paths, ['README.md'])
  } finally {
    fixture.cleanup()
  }
})

test('prepareBranch switches from main only when needed and reuses an existing task branch', async () => {
  const fixture = createFixture()
  try {
    const ledger = createLedger(fixture, [{ requirementId: 'req-1', inScope: ['src/a.js'] }])
    const workspace = adapterFor(fixture, ledger)
    const prepared = await workspace.prepareBranch({ projectId: ledger.projectId, requirementId: 'req-1' })
    assert.equal(prepared.created, true)
    assert.equal(prepared.branch, 'autodev/req-1')
    assert.equal(prepared.snapshot.branch, 'autodev/req-1')
    const reused = await workspace.prepareBranch({ projectId: ledger.projectId, requirementId: 'req-1' })
    assert.equal(reused.created, false)
    assert.equal(reused.branch, 'autodev/req-1')
    fixture.run(['switch', '-c', 'feature/existing'])
    const existing = await workspace.prepareBranch({ projectId: ledger.projectId, requirementId: 'req-1' })
    assert.equal(existing.created, false)
    assert.equal(existing.branch, 'feature/existing')
  } finally {
    fixture.cleanup()
  }
})

test('commitAndPush commits only requirement paths, protects user content and pushes to the fixture remote', async () => {
  const fixture = createFixture()
  try {
    fixture.write('src/a.js', 'export const a = 42\n')
    fixture.write('notes.txt', 'untracked user content\n')
    fixture.write('README.md', 'unstaged user edit\n')
    fixture.write('src/user-staged.js', 'staged user content\n')
    fixture.run(['add', '--', 'src/user-staged.js'])
    const ledger = createLedger(fixture, [{ requirementId: 'req-1', inScope: ['src/a.js'] }])
    const workspace = adapterFor(fixture, ledger)
    const prepared = await workspace.prepareBranch({ projectId: ledger.projectId, requirementId: 'req-1' })
    assert.equal(prepared.branch, 'autodev/req-1')
    const snapshot = prepared.snapshot
    ledger.putSnapshot({ id: 'snap-commit', treeDigest: snapshot.digest })
    const pushed = await workspace.commitAndPush({
      projectId: ledger.projectId,
      requirementId: 'req-1',
      snapshotId: 'snap-commit',
      paths: ['src/a.js'],
      message: 'feat: local storage',
      operationId: 'operation-commit-1',
      remote: 'local',
    })
    assert.equal(pushed.pushed, true)
    assert.deepEqual(pushed.committedPaths, ['src/a.js'])
    assert.equal(pushed.branch, 'autodev/req-1')
    assert.equal(pushed.commit, fixture.run(['rev-parse', 'HEAD']).stdout.trim())
    const commitPaths = fixture.run(['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']).stdout
      .split('\n').filter(Boolean)
    assert.deepEqual(commitPaths, ['src/a.js'])
    assert.equal(fixture.read('src/a.js'), 'export const a = 42\n')
    assert.equal(fixture.read('README.md'), 'unstaged user edit\n')
    assert.equal(fixture.read('notes.txt'), 'untracked user content\n')
    const status = fixture.run(['status', '--porcelain=v1']).stdout
    assert.match(status, /^ M README\.md$/mu)
    assert.match(status, /^A {2}src\/user-staged\.js$/mu)
    assert.match(status, /^\?\? notes\.txt$/mu)
    const remoteHead = spawnSync('git', ['--git-dir', fixture.remoteRoot, 'rev-parse', 'autodev/req-1'], {
      encoding: 'utf8',
    }).stdout.trim()
    assert.equal(remoteHead, pushed.commit)
    assert.equal(ledger.operations.get('operation-commit-1').state, 'completed')
  } finally {
    fixture.cleanup()
  }
})

test('commitAndPush refuses stale snapshots and paths outside the requirement without writing', async () => {
  const fixture = createFixture()
  try {
    fixture.write('src/a.js', 'export const a = 7\n')
    const ledger = createLedger(fixture, [{ requirementId: 'req-1', inScope: ['src/a.js'] }])
    const workspace = adapterFor(fixture, ledger)
    const prepared = await workspace.prepareBranch({ projectId: ledger.projectId, requirementId: 'req-1' })
    ledger.putSnapshot({ id: 'snap-stale', treeDigest: prepared.snapshot.digest })
    fixture.write('src/a.js', 'export const a = 8\n')
    const headBefore = fixture.run(['rev-parse', 'HEAD']).stdout.trim()
    await assert.rejects(
      () => workspace.commitAndPush({
        projectId: ledger.projectId, requirementId: 'req-1', snapshotId: 'snap-stale',
        paths: ['src/a.js'], message: 'stale', operationId: 'operation-stale', remote: 'local',
      }),
      (error) => error.code === 'VERSION_MISMATCH',
    )
    assert.equal(fixture.run(['rev-parse', 'HEAD']).stdout.trim(), headBefore)

    const fresh = await workspace.inspect({ projectId: ledger.projectId, requirementId: 'req-1' })
    ledger.putSnapshot({ id: 'snap-outside', treeDigest: fresh.digest })
    await assert.rejects(
      () => workspace.commitAndPush({
        projectId: ledger.projectId, requirementId: 'req-1', snapshotId: 'snap-outside',
        paths: ['README.md'], message: 'outside', operationId: 'operation-outside', remote: 'local',
      }),
      (error) => error.code === 'WORKSPACE_MIXED',
    )
    assert.equal(fixture.run(['rev-parse', 'HEAD']).stdout.trim(), headBefore)
  } finally {
    fixture.cleanup()
  }
})

test('a repository with no commit reports BASE_REQUIRED and refuses to invent a base or PR', async () => {
  const fixture = createFixture({ commit: false })
  try {
    const ledger = createLedger(fixture, [{ requirementId: 'req-1', inScope: ['src/a.js'] }])
    const workspace = adapterFor(fixture, ledger)
    const snapshot = await workspace.inspect({ projectId: ledger.projectId, requirementId: 'req-1' })
    assert.equal(snapshot.head, null)
    assert.equal(snapshot.base, null)
    assert.ok(snapshot.blockers.some((blocker) => blocker.code === 'BASE_REQUIRED'))
    ledger.putSnapshot({ id: 'snap-none', treeDigest: snapshot.digest })
    await assert.rejects(
      () => workspace.commitAndPush({
        projectId: ledger.projectId, requirementId: 'req-1', snapshotId: 'snap-none',
        paths: ['src/a.js'], message: 'initial', operationId: 'operation-empty', remote: 'local',
      }),
      (error) => error.code === 'BASE_REQUIRED',
    )
    assert.equal(fixture.run(['rev-parse', '--verify', 'HEAD'], { allowFailure: true }).status, 128)
  } finally {
    fixture.cleanup()
  }
})

test('a remote carrying embedded credentials is refused without leaking it into the snapshot', async () => {
  const fixture = createFixture()
  const credential = ['synthetic', 'credential', 'value'].join('-')
  try {
    fixture.run(['remote', 'set-url', 'origin', `https://${credential}@github.com/alice/project.git`])
    const ledger = createLedger(fixture, [{ requirementId: 'req-1', inScope: ['src/a.js'] }])
    const workspace = adapterFor(fixture, ledger)
    const snapshot = await workspace.inspect({ projectId: ledger.projectId, requirementId: 'req-1' })
    assert.equal(snapshot.repository, null)
    assert.ok(snapshot.blockers.some((blocker) => blocker.code === 'REMOTE_UNSAFE'))
    assert.equal(JSON.stringify(snapshot).includes(credential), false)
  } finally {
    fixture.cleanup()
  }
})

test('the adapter only asks the host for an allowed fixed Git command set', async () => {
  const fixture = createFixture()
  try {
    const ledger = createLedger(fixture, [{ requirementId: 'req-1', inScope: ['src/a.js'] }])
    const executor = createExecutor(fixture, ledger.projectId)
    const workspace = createWorkspaceAdapter({ host: executor, ledger, baseRef: 'main' })
    await workspace.inspect({ projectId: ledger.projectId, requirementId: 'req-1' })
    const allowed = new Set([
      'rev-parse', 'branch', 'status', 'diff', 'diff-tree', 'ls-files', 'merge-base', 'remote', 'switch', 'add', 'commit', 'push',
    ])
    assert.ok(executor.calls.length > 0)
    for (const call of executor.calls) {
      assert.equal(allowed.has(call.args[0]), true, `unexpected git command ${call.args[0]}`)
      assert.equal(call.args.some((arg) => typeof arg !== 'string' || arg.includes('\n')), false)
    }
    assert.throws(
      () => createWorkspaceAdapter({ host: {}, ledger }),
      (error) => error instanceof WorkspaceError && error.code === 'INVALID_INPUT',
    )
  } finally {
    fixture.cleanup()
  }
})

test('post-commit tree rejects hook mutations and preserves the commit without pushing', async () => {
  const fixture = createFixture()
  try {
    const ledger = createLedger(fixture, [{ requirementId: 'req-1', inScope: ['src/a.js'] }])
    const executor = createExecutor(fixture)
    const workspace = createWorkspaceAdapter({ host: executor, ledger })
    await workspace.prepareBranch({ projectId: ledger.projectId, requirementId: 'req-1' })
    fixture.write('src/a.js', 'export const a = 42\n')
    const reviewed = await workspace.inspect({ projectId: ledger.projectId, requirementId: 'req-1' })
    ledger.putSnapshot({ id: 'reviewed', treeDigest: reviewed.digest })
    const hook = join(fixture.root, '.git', 'hooks', 'pre-commit')
    writeFileSync(hook, '#!/bin/sh\nprintf "export const a = 999\\n" > src/a.js\ngit add -- src/a.js\n')
    chmodSync(hook, 0o755)
    const oldHead = fixture.run(['rev-parse', 'HEAD']).stdout.trim()
    await assert.rejects(() => workspace.commitAndPush({ projectId: ledger.projectId, requirementId: 'req-1', snapshotId: 'reviewed', paths: ['src/a.js'], message: 'reviewed delivery', operationId: 'op-hook', remote: 'local' }), error => error.code === 'VERSION_MISMATCH')
    assert.notEqual(fixture.run(['rev-parse', 'HEAD']).stdout.trim(), oldHead, 'keep the actual local commit for diagnosis')
    assert.equal(fixture.read('src/a.js'), 'export const a = 999\n')
    assert.equal(executor.calls.some(call => call.args[0] === 'push'), false)
  } finally { fixture.cleanup() }
})

test('binary commit blobs are compared byte for byte before a local push', async () => {
  const fixture = createFixture()
  try {
    const ledger = createLedger(fixture, [{ requirementId: 'req-1', inScope: ['src/data.bin'] }])
    const workspace = adapterFor(fixture, ledger)
    fixture.write('src/data.bin', Buffer.from([0, 255, 128, 13, 10, 7]))
    const prepared = await workspace.prepareBranch({ projectId: ledger.projectId, requirementId: 'req-1' })
    ledger.putSnapshot({ id: 'binary', treeDigest: prepared.snapshot.digest })
    const result = await workspace.commitAndPush({ projectId: ledger.projectId, requirementId: 'req-1', snapshotId: 'binary', paths: ['src/data.bin'], message: 'binary', operationId: 'op-bin', remote: 'local' })
    assert.equal(result.pushed, true)
  } finally { fixture.cleanup() }
})

void basename
void existsSync
