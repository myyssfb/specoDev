import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, realpathSync, existsSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
import { createPlugin } from '../src/index.js'
import * as pluginEntry from '../src/index.js'
import { registerAgentTools, toolFor, TOOL_SPECS } from '../src/host/tools.js'
import { createHostAdapter } from '../src/host/subagents.js'
import { registerRoutes } from '../src/host/routes.js'
import { createControl } from '../src/core/control.js'
import { createWorkspaceAdapter } from '../src/github/workspace.js'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// Both paths resolve from the environment so no personal directory is baked in.
// Set AUTODEV_DSH_ROOT to the installed DSH package directory (inside a DSH
// process DSH_INSTALL_DIR already points there); when it is absent the
// actual-host tests skip rather than fail.
const HOST_ROOT = process.env.AUTODEV_DSH_ROOT ?? process.env.DSH_INSTALL_DIR ?? ''
// Electron's process.execPath is a GUI-subsystem image whose exit status is not
// preserved through a shell, so a frozen command fixture needs an explicit
// console Node there. Under plain Node the running binary is already correct.
const COMMAND_NODE = process.env.AUTODEV_TEST_NODE ?? (process.versions.electron ? '' : process.execPath)
const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
const ROUTE = { provider: 'magpie-responses', model: 'codex/gpt-6.1-sol', reasoningEffort: 'high' }

function temporary(label) {
  return realpathSync(mkdtempSync(join(tmpdir(), `autodev-t6-${label}-`)))
}

// These directories are OS-temp fixtures only. Their paths are emitted for
// audit/reproduction; no production repository, live profile or remote is changed.
function fixture({ git = false, commit = true, ports = {}, context = null } = {}) {
  const workspace = temporary('workspace')
  const dataDir = temporary('data')
  const calls = []
  const events = new EventEmitter()
  const run = (args) => {
    const result = spawnSync('git', args, { cwd: workspace, encoding: 'utf8', timeout: 10000,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: 'NUL' } })
    if (result.error) throw result.error
    return { exitCode: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
  }
  if (git) {
    assert.equal(run(['init', '-b', 'main']).exitCode, 0)
    assert.equal(run(['config', 'user.name', 'T6 Fixture']).exitCode, 0)
    assert.equal(run(['config', 'user.email', 'fixture@example.test']).exitCode, 0)
    writeFileSync(join(workspace, 'README.md'), 'fixture base\n')
    if (commit) {
      assert.equal(run(['add', '--', 'README.md']).exitCode, 0)
      assert.equal(run(['commit', '-m', 'fixture base']).exitCode, 0)
    }
    // Inspection only. There is no network executor or push to this URL.
    assert.equal(run(['remote', 'add', 'origin', 'https://github.com/alice/project.git']).exitCode, 0)
    mkdirSync(join(workspace, 'src'))
    writeFileSync(join(workspace, 'src/a.js'), 'export const a = 1\n')
  }
  const subagents = {
    async startActivation(spec) { calls.push({ kind: 'start', spec }); return { sessionId: `session-${spec.memberId}`, messageId: randomUUID() } },
    async sendMessage(...args) { calls.push({ kind: 'send', args }); return randomUUID() },
    async interrupt(...args) { calls.push({ kind: 'interrupt', args }) },
    async drainChildren(...args) { calls.push({ kind: 'drain', args }) },
  }
  const gitExecutor = { async run(input) { calls.push({ kind: 'git', args: input.args }); return run(input.args) } }
  const plugin = createPlugin({ ctx: context ?? { cwd: workspace, events }, config: { dataDir, ...(context !== null ? { workspace } : {}) },
    ports: { host: { subagents, gitExecutor, events }, ...ports } })
  const { ledger } = plugin
  let project = ledger.createProject({ id: 'p-t6', name: 'T6独立验收fixture', workspace, goal: 'independent integration verification' })
  project = ledger.updateSettings(project.id, project.revision, { defaultModel: ROUTE })
  project = ledger.updateAuthorization(project.id, project.revision, {
    capabilities: ['dispatch', 'workspace_write', 'verification', 'github_repository', 'github_push', 'github_pr', 'github_feedback_read'],
    sourceRef: { kind: 'user_command', id: 'isolated-fixture-authorization' },
  })
  project = ledger.startProject(project.id, project.revision)
  project = ledger.addRequirement({ projectId: project.id, expectedRevision: project.revision, id: 'req-1', title: 'fixture需求' }).project
  project = ledger.addTask({ projectId: project.id, expectedRevision: project.revision, id: 'impl-1', requirementId: 'req-1', title: 'fixture实现', kind: 'implementation', inScope: ['src/a.js'] }).project
  function act(type, payload = {}, actor = { kind: 'user' }) {
    return plugin.control.act(actor, { contractVersion: 1, projectId: project.id,
      expectedRevision: ledger.getProject(project.id).revision, requestId: randomUUID(), type, payload })
  }
  function member(id, role) {
    return ledger.upsertMember({ projectId: project.id, expectedRevision: ledger.getProject(project.id).revision,
      id, role, sessionId: `session-${id}`, modelRoute: ROUTE, activity: 'idle' }).member
  }
  function setPr(id = 'req-1', number = 12) {
    return ledger.setRequirementPr({ projectId: project.id, expectedRevision: ledger.getProject(project.id).revision, requirementId: id,
      pr: { id: `pr-${number}`, owner: 'alice', repo: 'project', number, url: `https://github.com/alice/project/pull/${number}`,
        headCommit: SHA_A, baseCommit: SHA_B, state: 'awaiting_merge', feedback: [{ id: 101, type: 'review', body: 'fix storage', author: 'reviewer' }] } })
  }
  return { plugin, ledger, workspace, dataDir, calls, events, run, act, member, setPr, projectId: project.id,
    close() { plugin.dispose() } }
}

function prPayload() { return { requirementId: 'req-1', snapshotId: 'snap-1', title: 'Fixture PR', body: 'Synthetic evidence only' } }

function controlWithSyntheticPrGate(f, workspace, github) {
  // Deliberately isolate delivery orchestration from acceptance for these tests.
  // No test below calls this an actual independent review or actual GitHub.
  return createControl({ ledger: f.ledger, host: f.plugin.host, scheduler: f.plugin.scheduler,
    acceptance: { assertPrEligible() { return { eligible: true, snapshotId: 'snap-1' } } }, workspace, github })
}

function envelope(f, type, payload, extra = {}) {
  return { contractVersion: 1, projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision,
    requestId: randomUUID(), type, payload, ...extra }
}

if (!process.argv.includes('--inspect-host')) {
  test('T6: PR feedback repair authorization creates a traceable pending repair task; defer does not', async () => {
    const f = fixture()
    try {
      f.setPr()
      const deferred = await f.act('pr.feedback.decide', { prId: 'pr-12', feedbackIds: [101], decision: 'defer' })
      assert.equal(deferred.ok, true)
      assert.equal(f.ledger.listTasks(f.projectId).filter(t => t.kind === 'repair').length, 0)
      const repaired = await f.act('pr.feedback.decide', { prId: 'pr-12', feedbackIds: [101], decision: 'repair' })
      assert.equal(repaired.ok, true)
      const tasks = f.ledger.listTasks(f.projectId).filter(t => t.kind === 'repair')
      assert.ok(tasks.length > 0, 'explicit user repair must create a durable repair work item, not only feedbackDecision')
      assert.equal(tasks[0].requirementId, 'req-1')
      assert.equal(tasks[0].state, 'pending')
    } finally { f.close() }
  })

  test('T6: stale user feedback decision cannot overwrite a newer project revision', async () => {
    const f = fixture()
    try {
      f.setPr()
      const staleRevision = f.ledger.getProject(f.projectId).revision
      assert.equal((await f.act('project.update', { goal: 'newer user choice' })).ok, true)
      const result = await f.plugin.control.act({ kind: 'user' }, envelope(f, 'pr.feedback.decide',
        { prId: 'pr-12', feedbackIds: [101], decision: 'repair' }, { expectedRevision: staleRevision }))
      assert.equal(result.ok, false, 'feedback decision must honor the revision sent by the user')
      assert.equal(result.error.code, 'REVISION_CONFLICT')
      assert.equal(f.ledger.getRequirement(f.projectId, 'req-1').pr.feedbackDecision, null)
    } finally { f.close() }
  })

  test('T6: authorized unborn repository establishes a base and task branch before PR preparation', async () => {
    const f = fixture({ git: true, commit: false })
    try {
      const prepared = await f.plugin.workspaceAdapter.prepareBranch({ projectId: f.projectId, requirementId: 'req-1' })
      assert.ok(prepared.snapshot.head && prepared.snapshot.base, `authorized init still blocked: ${JSON.stringify(prepared.snapshot.blockers)}`)
      assert.notEqual(prepared.branch, 'main')
      assert.equal(readFileSync(join(f.workspace, 'src/a.js'), 'utf8'), 'export const a = 1\n')
    } finally { f.close() }
  })

  test('T6: public project settings provide a safe owner/repository target without accepting credentials', async () => {
    const f = fixture()
    try {
      const result = await f.act('project.settings', { repository: { owner: 'alice', name: 'project', private: true } })
      assert.equal(result.ok, true, JSON.stringify(result.error))
      assert.deepEqual(f.ledger.getProject(f.projectId).settings.repository, { owner: 'alice', name: 'project', private: true })
    } finally { f.close() }
  })

  test('T6: PR preparation orchestrates task branch, reviewed commit and push before the GitHub POST', async () => {
    const f = fixture()
    const steps = []
    const snap = { repository: { owner: 'alice', repo: 'project' }, branch: 'main', head: SHA_A, base: SHA_B, baseRef: 'main', blockers: [] }
    const workspace = {
      async inspect() { steps.push('inspect'); return snap },
      async prepareBranch() { steps.push('branch'); snap.branch = 'autodev/req-1'; return { branch: snap.branch, snapshot: snap } },
      async commitAndPush() { steps.push('commit-push'); return { branch: snap.branch, commit: SHA_A, pushed: true, snapshot: snap } },
    }
    const github = { async createPullRequest() { steps.push('post'); return { number: 12, html_url: 'https://github.com/alice/project/pull/12', head: { sha: SHA_A } } } }
    try {
      const control = controlWithSyntheticPrGate(f, workspace, github)
      const result = await control.act({ kind: 'user' }, envelope(f, 'pr.prepare', prPayload()))
      assert.equal(result.ok, true, JSON.stringify(result.error))
      assert.ok(steps.includes('branch') && steps.includes('commit-push'), `missing safe Git preparation: ${steps.join(', ')}`)
      assert.ok(steps.indexOf('commit-push') < steps.indexOf('post'))
    } finally { f.close() }
  })

  test('T6: post-review workspace changes block a PR before any external write', async () => {
    const f = fixture()
    let posts = 0
    try {
      f.ledger.recordSnapshot({ projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision,
        id: 'snap-1', requirementId: 'req-1', repositoryRoot: f.workspace, headCommit: SHA_A, baseCommit: SHA_B,
        treeDigest: 'reviewed-digest', dirtyDigest: 'reviewed-dirty' })
      const workspace = { async inspect() { return { repository: { owner: 'alice', repo: 'project' }, branch: 'autodev/req-1',
        head: 'c'.repeat(40), base: SHA_B, baseRef: 'main', digest: 'changed-after-review', blockers: [] } } }
      const github = { async createPullRequest() { posts++; return { number: 12, html_url: 'https://github.com/alice/project/pull/12', head: { sha: 'c'.repeat(40) } } } }
      const control = controlWithSyntheticPrGate(f, workspace, github)
      const result = await control.act({ kind: 'user' }, envelope(f, 'pr.prepare', prPayload()))
      assert.equal(posts, 0, 'a valid review of snap-1 cannot authorize a different real workspace head/digest')
      assert.equal(result.ok, false)
      assert.equal(result.error.code, 'VERSION_MISMATCH')
    } finally { f.close() }
  })

  test('T6: unverified role tool restrictions prevent member dispatch instead of reporting running', async () => {
    const f = fixture()
    try {
      f.member('engineer', 'engineer')
      f.member('captain', 'captain')
      assert.notEqual(f.plugin.capabilities.toolRestriction, 'supported')
      const result = await f.act('task.dispatch', { taskId: 'impl-1', memberId: 'engineer' },
        { kind: 'member', memberId: 'captain', sessionId: 'session-captain' })
      assert.equal(result.ok, false, 'no native tool filter/guard was installed, so dispatch cannot be admitted')
      assert.equal(f.calls.filter(c => c.kind === 'start').length, 0)
    } finally { f.close() }
  })

  test('T6: unresolved PR mutation is reconciled before any later user request can POST again', async () => {
    const f = fixture()
    let posts = 0
    const workspace = { async inspect() { return { repository: { owner: 'alice', repo: 'project' }, branch: 'autodev/req-1', head: SHA_A, base: SHA_B, blockers: [] } } }
    const github = {
      async createPullRequest() { posts++; const e = new Error('synthetic uncertain response'); e.name = 'GitHubMutationUncertainError'; throw e },
      async findPullRequests() { return [] },
    }
    try {
      const control = controlWithSyntheticPrGate(f, workspace, github)
      const first = await control.act({ kind: 'user' }, envelope(f, 'pr.prepare', prPayload()))
      assert.equal(first.error.code, 'PR_UNCERTAIN')
      const second = await control.act({ kind: 'user' }, envelope(f, 'pr.prepare', prPayload()))
      assert.equal(second.ok, false)
      assert.equal(posts, 1, 'a different requestId is not permission to repeat an unresolved external write')
    } finally { f.close() }
  })

  test('T6: user merge notice verifies GET head and releases only the matching requirement dependency', async () => {
    let mode = 'wrong'
    const calls = []
    const f = fixture({ ports: { githubClient: { async getPullRequest(input) {
      calls.push(input); return { merged: true, head: { sha: mode === 'wrong' ? SHA_B : SHA_A } }
    } } } })
    try {
      f.setPr()
      for (const [id, dependency] of [['req-2', 'req-1'], ['req-3', 'req-4'], ['req-4', null]]) {
        // Create referenced requirements before adding dependent ones below.
        if (dependency) continue
        f.ledger.addRequirement({ projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision, id, title: id })
      }
      f.setPr('req-4', 14)
      for (const [id, dependency] of [['req-2', 'req-1'], ['req-3', 'req-4']]) {
        f.ledger.addRequirement({ projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision, id, title: id,
          dependencies: [{ requirementId: dependency, condition: 'merged' }] })
        f.ledger.addTask({ projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision,
          id: `task-${id}`, requirementId: id, title: id, kind: 'implementation' })
      }
      assert.equal(f.ledger.explainDispatch({ projectId: f.projectId, taskId: 'task-req-2' }).blocked, true)
      const rejected = await f.act('pr.merge.notice', { prId: 'pr-12' })
      assert.equal(rejected.error.code, 'VERSION_MISMATCH')
      assert.equal(f.ledger.getRequirement(f.projectId, 'req-1').state, 'awaiting_merge')
      mode = 'correct'
      assert.equal((await f.act('pr.merge.notice', { prId: 'pr-12' })).ok, true)
      assert.equal(f.ledger.explainDispatch({ projectId: f.projectId, taskId: 'task-req-2' }).blocked, false)
      assert.equal(f.ledger.explainDispatch({ projectId: f.projectId, taskId: 'task-req-3' }).blocked, true)
      assert.equal(calls.length, 2)
      assert.deepEqual(calls[0], { owner: 'alice', repo: 'project', pullNumber: 12 })
    } finally { f.close() }
  })

  test('T6: stop action reaches the host interrupt channel and remains requested until observed idle', async () => {
    const f = fixture()
    try {
      f.member('engineer', 'engineer')
      const dispatched = await f.plugin.scheduler.dispatchTask({ projectId: f.projectId, taskId: 'impl-1', memberId: 'engineer' })
      assert.ok(dispatched.attemptId)
      assert.equal((await f.act('project.stop', { reason: 'fixture user stop' })).ok, true)
      assert.equal(f.ledger.getProject(f.projectId).state, 'stopping')
      assert.ok(f.calls.some(c => c.kind === 'interrupt'), 'persisting stopping alone does not actually send a stop request')
    } finally { f.close() }
  })

  test('T6: starting an authorized configured project materializes its independent captain', async () => {
    const f = fixture()
    try {
      // New project is created through exactly the same public control used by UI.
      const created = await f.plugin.control.act({ kind: 'user' }, { contractVersion: 1, projectId: 'p-start', expectedRevision: 0,
        requestId: randomUUID(), type: 'project.create', payload: { id: 'p-start', name: 'start', workspace: f.workspace, goal: 'goal' } })
      assert.equal(created.ok, true)
      for (const [type, payload] of [['project.settings', { defaultModel: ROUTE }], ['project.authorize', { capabilities: ['dispatch'], sourceRef: { kind: 'user_command', id: 'fixture-start' } }], ['project.start', {}]]) {
        const result = await f.plugin.control.act({ kind: 'user' }, { contractVersion: 1, projectId: 'p-start',
          expectedRevision: f.ledger.getProject('p-start').revision, requestId: randomUUID(), type, payload })
        assert.equal(result.ok, true, JSON.stringify(result.error))
      }
      assert.ok(f.ledger.listMembers('p-start').some(m => m.role === 'captain'), 'a successful start must create the promised independent captain')
      assert.ok(f.calls.some(c => c.kind === 'start' && c.spec.role === 'captain'))
    } finally { f.close() }
  })

  test('T6: composed plugin cold reopen fences old attempts and ordinary events cannot resume it', async () => {
    const f = fixture()
    let reopened
    try {
      f.member('engineer', 'engineer')
      const dispatched = await f.plugin.scheduler.dispatchTask({ projectId: f.projectId, taskId: 'impl-1', memberId: 'engineer' })
      writeFileSync(join(f.workspace, 'user-notes.txt'), 'user content must survive\n')
      f.plugin.dispose()
      reopened = createPlugin({ ctx: { cwd: f.workspace }, config: { dataDir: f.dataDir } })
      assert.equal(reopened.ledger.getProject(f.projectId).state, 'resume_required')
      assert.equal(reopened.ledger.getTask(f.projectId, 'impl-1').state, 'recovery_pending')
      assert.equal((await reopened.scheduler.tick({ projectId: f.projectId, eventId: 'ordinary-fixture-event' })).dispatched.length, 0)
      const result = await reopened.control.act({ kind: 'member', memberId: 'engineer', sessionId: 'session-engineer', attemptId: dispatched.attemptId },
        { contractVersion: 1, projectId: f.projectId, expectedRevision: reopened.ledger.getProject(f.projectId).revision,
          requestId: randomUUID(), type: 'task.result', payload: { taskId: 'impl-1', attemptId: dispatched.attemptId, status: 'completed', summary: 'late result' } })
      assert.equal(result.ok, false)
      assert.equal(reopened.ledger.getTask(f.projectId, 'impl-1').state, 'recovery_pending')
      assert.equal(readFileSync(join(f.workspace, 'user-notes.txt'), 'utf8'), 'user content must survive\n')
    } finally { reopened?.dispose(); f.close() }
  })

  test('T10: the automatically started captain has a durable session binding and receives user stop', async () => {
    const f = fixture()
    try {
      const control = f.plugin.control
      const projectId = 'p-captain-t10'
      const act = (type, payload) => control.act({ kind: 'user' }, { contractVersion: 1, projectId,
        expectedRevision: f.ledger.getProject(projectId)?.revision ?? 0, requestId: randomUUID(), type, payload })
      assert.equal((await act('project.create', { id: projectId, name: 'captain lifecycle', workspace: f.workspace, goal: 'captain lifecycle' })).ok, true)
      assert.equal((await act('project.settings', { defaultModel: ROUTE })).ok, true)
      assert.equal((await act('project.authorize', { capabilities: ['dispatch'], sourceRef: { kind: 'user_command', id: 'fixture-captain' } })).ok, true)
      assert.equal((await act('project.start', {})).ok, true)
      const captain = f.ledger.listMembers(projectId).find(m => m.role === 'captain')
      assert.equal(typeof captain?.sessionId, 'string', 'start response must bind the observed captain session durably')
      assert.equal((await act('project.stop', { reason: 'stop including coordinator' })).ok, true)
      assert.ok(f.calls.some(call => call.kind === 'interrupt' && call.args.includes(captain.sessionId)), 'the captain is a managed member too')
    } finally { f.close() }
  })

  // t10 closes the gaps that can stay hidden when each adapter is replaced
  // independently. All remote writes below are counters; Git push is denied.
  test('T10: changing untracked implementation bytes invalidates the reviewed workspace digest', async () => {
    const f = fixture({ git: true })
    try {
      const before = await f.plugin.workspaceAdapter.inspect({ projectId: f.projectId, requirementId: 'req-1' })
      writeFileSync(join(f.workspace, 'src/a.js'), 'export const a = 999 // changed after review\n')
      const after = await f.plugin.workspaceAdapter.inspect({ projectId: f.projectId, requirementId: 'req-1' })
      assert.notEqual(after.digest, before.digest, 'untracked file names alone cannot bind reviewed source content')
    } finally { f.close() }
  })

  test('T10: actual main-to-task branch preparation preserves the reviewed content identity through commit', async t => {
    const f = fixture({ git: true })
    let pushes = 0
    let posts = 0
    try {
      const workspace = createWorkspaceAdapter({ ledger: f.ledger, host: { async runGit({ args }) {
        if (args[0] === 'push') { pushes++; return { exitCode: 0, stdout: '', stderr: '' } }
        return f.run(args)
      } } })
      const snap = await workspace.inspect({ projectId: f.projectId, requirementId: 'req-1' })
      f.ledger.recordSnapshot({ projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision,
        id: 'snap-1', requirementId: 'req-1', repositoryRoot: f.workspace, headCommit: snap.head, baseCommit: snap.base,
        treeDigest: snap.digest, dirtyDigest: snap.digest })
      const commitAndPush = workspace.commitAndPush
      workspace.commitAndPush = async input => {
        try { return await commitAndPush(input) }
        catch (error) { t.diagnostic(JSON.stringify({ workspaceFailure: error.code, safeMessage: error.message })); throw error }
      }
      const github = { async createPullRequest() { posts++; return { number: 12, html_url: 'https://github.com/alice/project/pull/12',
        head: { sha: f.run(['rev-parse', 'HEAD']).stdout.trim() } } } }
      const result = await controlWithSyntheticPrGate(f, workspace, github).act({ kind: 'user' }, envelope(f, 'pr.prepare', prPayload()))
      assert.equal(result.ok, true, `real workspace composition blocked: ${JSON.stringify(result.error)}`)
      assert.equal(pushes, 1, 'push success is synthetic; no network executor exists in this test')
      assert.equal(posts, 1)
      assert.equal(f.run(['branch', '--show-current']).stdout.trim(), 'autodev/req-1')
    } finally { f.close() }
  })

  test('T10: a new no-commit project reaches authorized base preparation through the public PR path', async () => {
    const f = fixture({ git: true, commit: false })
    const stages = []
    try {
      const snap = await f.plugin.workspaceAdapter.inspect({ projectId: f.projectId, requirementId: 'req-1' })
      const workspace = {
        async inspect() { return snap },
        async prepareBranch() { stages.push('authorized-base'); return { snapshot: { ...snap, head: SHA_A, base: SHA_B, blockers: [], branch: 'autodev/req-1' } } },
        async commitAndPush() { stages.push('commit-push'); return { pushed: true, commit: SHA_A } },
      }
      const github = { async createPullRequest() { stages.push('post'); return { number: 12, html_url: 'https://github.com/alice/project/pull/12', head: { sha: SHA_A } } } }
      const result = await controlWithSyntheticPrGate(f, workspace, github).act({ kind: 'user' }, envelope(f, 'pr.prepare', prPayload()))
      assert.equal(result.ok, true, JSON.stringify(result.error))
      assert.deepEqual(stages, ['authorized-base', 'commit-push', 'post'], 'BASE_REQUIRED must route into authorized preparation, not permanently reject before it')
    } finally { f.close() }
  })

  test('T10: unknown private repository creation is persisted and never POSTed again under a new requestId', async () => {
    const f = fixture()
    let repositoryPosts = 0
    let prPosts = 0
    try {
      assert.equal((await f.act('project.settings', { repository: { owner: 'alice', name: 'project', private: true } })).ok, true)
      const workspace = { async inspect() { return { repository: null, branch: 'autodev/req-1', head: SHA_A, base: SHA_B, baseRef: 'main', blockers: [] } } }
      const github = {
        async getRepository() { const e = new Error('fixture missing'); e.status = 404; throw e },
        async createPrivateRepository() { repositoryPosts++; const e = new Error('fixture uncertain'); e.name = 'GitHubMutationUncertainError'; throw e },
        async createPullRequest() { prPosts++; throw new Error('must not reach PR') },
      }
      const control = controlWithSyntheticPrGate(f, workspace, github)
      assert.equal((await control.act({ kind: 'user' }, envelope(f, 'pr.prepare', prPayload()))).ok, false)
      assert.equal((await control.act({ kind: 'user' }, envelope(f, 'pr.prepare', prPayload()))).ok, false)
      assert.equal(repositoryPosts, 1, 'repository writes need their own persisted business identity before POST')
      assert.equal(prPosts, 0)
      assert.ok(f.ledger.listOperations(f.projectId).some(op => op.kind === 'repository_create' && op.state === 'uncertain'))
    } finally { f.close() }
  })

  test('T10: GET reconciliation cannot accept a matching branch whose head changed after review', async () => {
    const f = fixture()
    try {
      const workspace = { async inspect() { return { repository: { owner: 'alice', repo: 'project' }, branch: 'autodev/req-1', head: SHA_A, base: SHA_B, baseRef: 'main', blockers: [] } } }
      const github = {
        async createPullRequest() { const e = new Error('fixture unknown'); e.name = 'GitHubMutationUncertainError'; throw e },
        async findPullRequests() { return [{ number: 12, html_url: 'https://github.com/alice/project/pull/12', head: { ref: 'autodev/req-1', sha: 'c'.repeat(40) },
          base: { ref: 'main', repo: { name: 'project', owner: { login: 'alice' } } } }] },
      }
      const result = await controlWithSyntheticPrGate(f, workspace, github).act({ kind: 'user' }, envelope(f, 'pr.prepare', prPayload()))
      assert.equal(result.ok, false, 'a same-ref PR at unreviewed head=c is not a reconciliation match for reviewed head=a')
      assert.equal(f.ledger.getRequirement(f.projectId, 'req-1').pr, null)
    } finally { f.close() }
  })

  test('T12: no-commit public PR orchestration uses the real base/branch/commit adapter, not a prepared snapshot stub', async t => {
    const f = fixture({ git: true, commit: false })
    let pushes = 0
    let posts = 0
    try {
      const workspace = createWorkspaceAdapter({ ledger: f.ledger, allowedBaseFiles: ['README.md'], host: { async runGit({ args }) {
        if (args[0] === 'push') { pushes++; return { exitCode: 0, stdout: '', stderr: '' } }
        return f.run(args)
      } } })
      const snap = await workspace.inspect({ projectId: f.projectId, requirementId: 'req-1' })
      f.ledger.recordSnapshot({ projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision,
        id: 'snap-1', requirementId: 'req-1', repositoryRoot: f.workspace, headCommit: null, baseCommit: null,
        treeDigest: snap.digest, dirtyDigest: snap.digest })
      const original = workspace.commitAndPush
      workspace.commitAndPush = async input => {
        try { return await original(input) }
        catch (error) { t.diagnostic(JSON.stringify({ workspaceFailure: error.code, message: error.message })); throw error }
      }
      const github = { async createPullRequest() { posts++; return { number: 12, html_url: 'https://github.com/alice/project/pull/12',
        head: { sha: f.run(['rev-parse', 'HEAD']).stdout.trim() } } } }
      const result = await controlWithSyntheticPrGate(f, workspace, github).act({ kind: 'user' }, envelope(f, 'pr.prepare', prPayload()))
      assert.equal(result.ok, true, `real unborn Git path did not close: ${JSON.stringify(result.error)}`)
      assert.equal(pushes, 1)
      assert.equal(posts, 1)
    } finally { f.close() }
  })

  test('T15: a Git hook changing reviewed bytes cannot be pushed or linked as accepted', async t => {
    const f = fixture({ git: true })
    let pushes = 0
    let posts = 0
    try {
      assert.equal(f.run(['switch', '-c', 'autodev/req-1']).exitCode, 0)
      const workspace = createWorkspaceAdapter({ ledger: f.ledger, host: { async runGit({ args }) {
        if (args[0] === 'push') { pushes++; return { exitCode: 0, stdout: '', stderr: '' } }
        return f.run(args)
      } } })
      const snap = await workspace.inspect({ projectId: f.projectId, requirementId: 'req-1' })
      f.ledger.recordSnapshot({ projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision,
        id: 'snap-1', requirementId: 'req-1', repositoryRoot: f.workspace, headCommit: snap.head, baseCommit: snap.base,
        treeDigest: snap.digest, dirtyDigest: snap.digest })
      writeFileSync(join(f.workspace, '.git/hooks/pre-commit'), "#!/bin/sh\nprintf '%s\\n' 'export const a = 999' > src/a.js\ngit add -- src/a.js\n")
      const github = { async createPullRequest() { posts++; return { number: 12, html_url: 'https://github.com/alice/project/pull/12',
        head: { sha: f.run(['rev-parse', 'HEAD']).stdout.trim() } } } }
      const result = await controlWithSyntheticPrGate(f, workspace, github).act({ kind: 'user' }, envelope(f, 'pr.prepare', prPayload()))
      t.diagnostic(JSON.stringify({ pushes, posts, ok: result.ok, committedBytes: f.run(['show', 'HEAD:src/a.js']).stdout.trim() }))
      assert.equal(pushes, 0, 'the actual commit tree must still match reviewed bytes after hooks and filters')
      assert.equal(posts, 0)
      assert.equal(result.ok, false)
    } finally { f.close() }
  })

  const actual = {
    skip: !process.versions.electron
      ? 'Run with the installed Electron + ELECTRON_RUN_AS_NODE=1 to access actual ASAR packages'
      : (!HOST_ROOT || !COMMAND_NODE
        ? 'Set AUTODEV_DSH_ROOT and AUTODEV_TEST_NODE to run actual-host fixtures'
        : false),
  }
  function hostModules() {
    const requireHost = createRequire(`${HOST_ROOT}/package.json`)
    return { requireHost, Context: requireHost('@deepseek-ai/cordis').Context }
  }
  function hostContext() {
    const { requireHost, Context } = hostModules()
    const ctx = new Context()
    new (requireHost('@deepseek-ai/dsh-system-prompt').SystemPrompt)(ctx, { includeHarnessIdentity: false, includeRuntimeContext: false })
    new (requireHost('@deepseek-ai/dsh-tools').ToolsService)(ctx)
    // DSH 0.3 separates the registry from ToolsService. Use its native plugin
    // in the isolated host context, retaining 0.2's executor path below.
    if (typeof ctx.tools.setRoot === 'function' && typeof ctx.tools.setExecutor !== 'function') {
      requireHost('@deepseek-ai/dsh-tool-registry-native').apply(ctx)
    }
    return { ctx, requireHost }
  }

  test('T6 actual DSH: installed package version and source hashes are observed, never fixture injected', actual, t => {
    const { requireHost } = hostModules()
    const pkg = JSON.parse(readFileSync(`${HOST_ROOT}/package.json`, 'utf8'))
    // Runtime may have upgraded since t6; compare two installed manifests,
    // never a fixture-injected version or the historical rc.1 literal.
    const cliPkg = JSON.parse(readFileSync(`${HOST_ROOT}/node_modules/@deepseek-ai/dsh/package.json`, 'utf8'))
    assert.equal(pkg.version, cliPkg.version)
    assert.match(pkg.version, /^0\.2\./u)
    const hashes = {}
    for (const id of ['@deepseek-ai/cordis-plugin-loader', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-subagent', '@deepseek-ai/dsh-client-connection']) {
      hashes[id] = createHash('sha256').update(readFileSync(requireHost.resolve(id))).digest('hex')
    }
    t.diagnostic(JSON.stringify({ dsh: pkg.version, node: process.version, electron: process.versions.electron, hashes }))
  })

  test('T6 actual DSH: all plugin tools register in actual ToolsService', actual, async () => {
    const { ctx } = hostContext()
    try {
      const control = { getSnapshot() { return {} }, async act() { return {} } }
      const surface = registerAgentTools({ ctx, control, host: { resolveActor() { return { kind: 'member' } } } })
      assert.deepEqual([...surface.names].sort(), ['autodev_snapshot', 'autodev_plan', 'autodev_task', 'autodev_dispatch',
        'autodev_guidance', 'autodev_review', 'autodev_verify', 'autodev_session', 'autodev_team'].sort(),
      'the session/team tools join the eight existing tools; the exact set is asserted independently of TOOL_SPECS')
      for (const name of surface.names) assert.ok(ctx.tools.get(name))
      surface.dispose()
    } finally { await ctx.fiber.dispose() }
  })

  test('T6 actual DSH: authenticated exact Fetch route handles standard Request and returns Response', actual, async t => {
    const { ctx, requireHost } = hostContext()
    let surface
    try {
      const Connection = requireHost('@deepseek-ai/dsh-client-connection').HostConnectionService
      // Synthetic authentication only inside this isolated Context, never a real
      // cookie, signing secret or live 57532 connection.
      const connection = new Connection(ctx, [], { isAuthenticated: () => true, authenticateApi: () => undefined })
      let reads = 0
      surface = registerRoutes({ ctx, control: { getSnapshot() { reads++; return { contractVersion: 1, projects: [] } }, async act() {} } })
      const fetchHandler = connection.createSharedFetchHandler('/api')
      const response = await fetchHandler.fetch(new Request('http://fixture.invalid/api/autodev/snapshot'), connection.browserPeer)
      t.diagnostic(JSON.stringify({ responseConstructor: response?.constructor?.name, status: response?.status, controlReads: reads }))
      assert.equal(response.status, 200, 'the real Connection already admitted the owner; an invented request.principal is unavailable')
      assert.ok(response instanceof Response)
      assert.equal(reads, 1)
    } finally { surface?.dispose(); await ctx.fiber.dispose() }
  })

  test('T6 actual DSH: session Fetch routes handle owner GET and POST through the shared control', actual, async t => {
    const { ctx, requireHost } = hostContext()
    let surface
    try {
      const Connection = requireHost('@deepseek-ai/dsh-client-connection').HostConnectionService
      const connection = new Connection(ctx, [], { isAuthenticated: () => true, authenticateApi: () => undefined })
      const reads = []
      const starts = []
      const view = (sessionId) => ({
        contractVersion: 1,
        session: { id: sessionId, workspace: null, workspaceSource: 'session_working_directory', live: false, workspaceDrift: false },
        draft: null,
        team: null,
        startOperation: null,
      })
      surface = registerRoutes({ ctx, control: {
        getSnapshot() { return { contractVersion: 1, projects: [] } },
        async act() { return {} },
        getSessionView(actor, { sessionId }) { reads.push({ actor, sessionId }); return view(sessionId) },
        async startSessionTeam(actor, input) { starts.push({ actor, input }); return { ok: true, operation: { id: 'op-1' }, view: view(input.sessionId) } },
      } })
      const fetchHandler = connection.createSharedFetchHandler('/api')
      const get = await fetchHandler.fetch(new Request('http://fixture.invalid/api/autodev/session?sessionId=session-fetch'), connection.browserPeer)
      const post = await fetchHandler.fetch(new Request('http://fixture.invalid/api/autodev/session/start', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contractVersion: 1, sessionId: 'session-fetch', expectedDraftRevision: 1,
          draftDigest: 'a'.repeat(64), requestId: 'request-start-fetch', capabilities: ['dispatch'] }),
      }), connection.browserPeer)
      const getBody = await get.json()
      t.diagnostic(JSON.stringify({ getStatus: get.status, postStatus: post.status, reads: reads.length, starts: starts.length }))
      assert.equal(get.status, 200)
      assert.equal(post.status, 200)
      assert.equal(getBody.session.id, 'session-fetch')
      assert.equal(reads.length, 1)
      assert.equal(starts.length, 1)
      assert.equal(starts[0].actor.kind, 'user')
    } finally { surface?.dispose(); await ctx.fiber.dispose() }
  })

  test('T6 actual DSH: standard POST Request body and revision reach shared control', actual, async t => {
    const { ctx, requireHost } = hostContext()
    let surface
    try {
      const connection = new (requireHost('@deepseek-ai/dsh-client-connection').HostConnectionService)(ctx, [], { isAuthenticated: () => true, authenticateApi: () => undefined })
      let actions = 0
      surface = registerRoutes({ ctx, control: { getSnapshot() { return {} }, async act() { actions++; return { ok: true, contractVersion: 1 } } } })
      const request = new Request('http://fixture.invalid/api/autodev/action', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contractVersion: 1, projectId: 'p-t6', expectedRevision: 1, requestId: randomUUID(), type: 'project.pause', payload: {} }) })
      const response = await connection.createSharedFetchHandler('/api').fetch(request, connection.browserPeer)
      t.diagnostic(JSON.stringify({ responseConstructor: response?.constructor?.name, status: response?.status, controlActions: actions }))
      assert.equal(response.status, 200)
      assert.ok(response instanceof Response)
      assert.equal(actions, 1)
    } finally { surface?.dispose(); await ctx.fiber.dispose() }
  })

  test('T6 actual DSH: missing exact live parent is rejected before dispatching a fixture-only spec', actual, async t => {
    const { ctx, requireHost } = hostContext()
    const SubagentRuntime = requireHost('@deepseek-ai/dsh-subagent').SubagentRuntime
    const subagents = new SubagentRuntime(ctx, { maxDepth: { get: () => 1 }, maxActiveSubagents: { get: () => 8 } })
    let providerCalls = 0
    subagents.registerProvider({ name: 'in-process', capabilities: {}, async start() { providerCalls++; throw new Error('model execution is intentionally not available') } })
    const f = fixture({ ports: { host: { subagents } } })
    try {
      f.member('engineer', 'engineer')
      let observed = null
      try { await f.plugin.host.startMember({ projectId: f.projectId, memberId: 'engineer', attemptId: 'fixture-attempt' }) }
      catch (error) { observed = { code: error.code, message: error.message } }
      let rawMismatch = null
      try { await subagents.startActivation({ parentSessionId: 'root', projectId: f.projectId, memberId: 'engineer', role: 'engineer', modelRoute: ROUTE, promptPackage: {} }) }
      catch (error) { rawMismatch = { code: error.code, message: error.message } }
      t.diagnostic(JSON.stringify({ observed, rawMismatch, providerCalls, actualProviders: typeof subagents.list === 'function' ? subagents.list() : ['in-process'].filter(name => subagents.getProvider(name) !== undefined) }))
      assert.equal(observed?.code, 'PARENT_UNAVAILABLE', 'no exact live parent is bound: reject before asking the runtime to interpret a fixture-only spec')
      assert.equal(providerCalls, 0)
    } finally { f.close(); await ctx.fiber.dispose() }
  })

  test('T6 actual DSH: host lifecycle end event reaches the plugin subscription', actual, async () => {
    const { ctx } = hostContext()
    const f = fixture({ ports: { host: { events: ctx.events } } })
    try {
      const seen = []
      const detach = f.plugin.host.subscribe(event => seen.push(event))
      ctx.emit('subagent/end', { childId: 'fixture-child', parentId: 'fixture-root', provider: 'in-process', outcome: 'completed' })
      assert.ok(seen.length > 0, 'actual DSH publishes subagent/start and subagent/end, not a synthetic subagent event')
      detach()
    } finally { f.close(); await ctx.fiber.dispose() }
  })

  test('T10 actual DSH: normal Context service discovery finds the installed subagents service without test ports', actual, async t => {
    const { ctx, requireHost } = hostContext()
    const SubagentRuntime = requireHost('@deepseek-ai/dsh-subagent').SubagentRuntime
    const runtime = new SubagentRuntime(ctx, { maxDepth: { get: () => 1 }, maxActiveSubagents: { get: () => 8 } })
    const workspace = temporary('service-workspace')
    const dataDir = temporary('service-data')
    let plugin
    try {
      // Cordis returns a context-bound service proxy, not the constructor's
      // reference; the real service's callable method is the observable fact.
      assert.equal(typeof ctx.get('subagents')?.startActivation, 'function')
      plugin = pluginEntry.apply(ctx, { workspace, dataDir })
      t.diagnostic(JSON.stringify({ capabilities: plugin.capabilities, githubAssembled: plugin.githubClient !== null }))
      assert.equal(plugin.capabilities.memberLifecycle, 'supported', 'the real service is named subagents, not subagent')
    } finally { plugin?.dispose(); await ctx.fiber.dispose() }
  })

  test('T10 actual DSH: a claimed supported guard is actually installed before member activation', actual, async t => {
    const { ctx } = hostContext()
    let installed = 0
    const starts = []
    const subagents = { async startActivation(spec) { starts.push(spec); return { sessionId: 'session-engineer', messageId: 'fixture-message' } },
      async sendMessage() { return 'fixture-message' }, async interrupt() {}, async drainChildren() {} }
    const f = fixture({ ports: { host: { subagents, tools: ctx.tools,
      guardInstaller() { installed++; return ctx.tools.guard(exec => exec.name === 'write' ? 'captain write denied' : undefined) } } } })
    try {
      f.member('engineer', 'engineer')
      assert.equal(f.plugin.host.capabilities().toolRestriction, 'supported')
      await f.plugin.host.startMember({ projectId: f.projectId, memberId: 'engineer', attemptId: 'fixture-attempt' })
      t.diagnostic(JSON.stringify({ guardInstallerCalls: installed, actualGuardDenial: ctx.tools.checkGuards({ name: 'write' }) ?? null, starts: starts.length }))
      assert.equal(installed, 1, 'function presence is not evidence that the guard was applied')
      assert.ok(ctx.tools.checkGuards({ name: 'write' }))
    } finally { f.close(); await ctx.fiber.dispose() }
  })

  test('T10 actual DSH: native tools/result completion reaches evidence capture without a synthetic subagent event', actual, async t => {
    const { ctx } = hostContext()
    const f = fixture({ ports: { host: { events: ctx.events } } })
    try {
      f.member('engineer', 'engineer')
      const started = f.ledger.startTask({ projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision,
        taskId: 'impl-1', memberId: 'engineer' })
      f.ledger.recordSnapshot({ projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision,
        id: 'snap-1', requirementId: 'req-1', repositoryRoot: f.workspace, headCommit: SHA_A, baseCommit: SHA_B,
        treeDigest: 'fixture-content', dirtyDigest: 'fixture-dirty' })
      const startedAt = Date.now()
      const command = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', timeout: 10000 })
      assert.equal(command.status, 0)
      const exec = { projectId: f.projectId, taskId: 'impl-1', attemptId: started.attempt.id, snapshotId: 'snap-1',
        agent: { id: 'session-engineer' }, sessionId: 'session-engineer', commandId: 'cmd-t10', toolCallId: 'call-t10', name: 'fixture-command', startedAt }
      // This is actual Context event dispatch with a real completed command;
      // it is not a live model/native executor run and is recorded as such.
      ctx.emit('tools/result', exec, { isError: false, outcome: 'exited', exitCode: command.status, endedAt: Date.now() })
      await new Promise(setImmediate)
      const evidence = f.ledger.listEvidence(f.projectId)
      t.diagnostic(JSON.stringify({ actualCommandExitCode: command.status, evidenceCount: evidence.length }))
      assert.ok(evidence.some(record => record.commandId === 'cmd-t10' && record.status === 'passed'), 'only listening for synthetic subagent.tool_receipt leaves real tool completion uncaptured')
    } finally { f.close(); await ctx.fiber.dispose() }
  })

  // t12 uses the actual native executor/pipeline; the model and tool bodies
  // are deterministic local fixtures, so no AI dispatch or remote write occurs.
  function installNative(ctx, requireHost) {
    if (typeof ctx.tools.setRoot === 'function' && typeof ctx.tools.setExecutor !== 'function') return
    const { NativeToolExecutor } = requireHost('@deepseek-ai/dsh-tool-executor-native')
    ctx.tools.setExecutor(new NativeToolExecutor(ctx))
  }
  function nativeTool(ctx, name, body) {
    ctx.tools.register({ name, description: 'Independent local verification fixture',
      parameters: { type: 'object', additionalProperties: true },
      output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: body })
  }
  function nativeAgent(ctx, id) {
    return { id, ctx, session: { header: { id }, append() { return { seq: 1 } } } }
  }
  async function nativeCall(ctx, agent, name, args) {
    const batch = await ctx.tools.execute({ calls: [{ id: randomUUID(), name, arguments: JSON.stringify(args) }], agent,
      signal: new AbortController().signal })
    return batch.results[0].result
  }
  function localActivations(onStart) {
    return { async startActivation(spec) {
      const sessionId = `session-${spec.memberId}`
      if (onStart) await onStart(spec, sessionId)
      return { sessionId, messageId: randomUUID() }
    }, async sendMessage() { return randomUUID() }, async interrupt() {}, async drainChildren() {} }
  }

  // Explicit product verification action, not a global tool named "verify".
  // Keep the installed PowerShell resolve/argv behavior and back ShellExecution
  // with a real local process; no model-supplied result or hand-minted receipt.
  async function fixedCommandFixture({ exitCode = 0, lateSnapshot = false, onStarted = null, delayMs = 200 } = {}) {
    const { ctx, requireHost } = hostContext()
    installNative(ctx, requireHost)
    const agent = nativeAgent(ctx, 'session-engineer')
    ctx.reflect.provide('agents', { get: id => id === agent.id ? agent : undefined, list: () => [agent] })
    const { LocalJobRegistry } = requireHost('@deepseek-ai/dsh-jobs-local')
    const jobs = new LocalJobRegistry(ctx, { maxConcurrentJobsPerOwner: 10, retainBytes: 8192, settledRetainBytes: 8192, pumpPollMs: 10 })
    jobs.attachController('fixed-command-integration')
    const volatile = value => ({ get: () => value })
    const Shell = requireHost('@deepseek-ai/dsh-pwsh-local').default
    const shell = new Shell(ctx, { cwd: volatile(tmpdir()), timeoutMs: volatile(10000), maxTimeoutMs: volatile(10000),
      maxOutputBytes: volatile(8192), maxSpillBytes: volatile(8192), graceMs: volatile(500), pwshPath: volatile(undefined) })
    const observations = { starts: 0, exits: [], requests: [], cursorReads: 0 }
    const readJob = jobs.read.bind(jobs)
    jobs.read = (...args) => { observations.cursorReads++; return readJob(...args) }
    let f
    shell.execute = async spec => {
      const [executable, ...args] = shell.argv(spec)
      const child = spawn(executable, args, { cwd: spec.workdir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      let stdout = ''
      let stderr = ''
      let aborted = false
      let timedOut = false
      let startedHook = Promise.resolve()
      child.stdout.on('data', data => { stdout += data.toString('utf8') })
      child.stderr.on('data', data => { stderr += data.toString('utf8') })
      child.once('spawn', () => {
        if (spec.command.includes('command.cjs')) {
          observations.starts++
          observations.requests.push({ workdir: spec.workdir, onExpiry: spec.onExpiry })
          startedHook = Promise.resolve().then(() => onStarted?.(f))
        }
      })
      const kill = () => { aborted = true; return child.kill() }
      const abort = () => { aborted = true; child.kill() }
      spec.signal?.addEventListener('abort', abort, { once: true })
      const timer = setTimeout(() => { timedOut = true; child.kill() }, spec.timeoutMs ?? 10000)
      const result = new Promise((resolveResult, rejectResult) => {
        child.once('error', error => { clearTimeout(timer); rejectResult(error) })
        child.once('close', (code, signal) => {
          clearTimeout(timer)
          spec.signal?.removeEventListener('abort', abort)
          observations.exits.push({ exitCode: code, signal })
          resolveResult({ exitCode: code, ...(signal ? { signal } : {}), timedOut, aborted,
            stdout: { text: stdout, truncated: false }, stderr: { text: stderr, truncated: false } })
        })
      })
      const settled = result.then(async value => { await startedHook; return value })
      return { result: () => settled, done: settled, kill, readOutput: async () => ({ stdout: '', stderr: '' }) }
    }
    f = fixture({ git: true, context: ctx, ports: { host: { subagents: localActivations(), tools: ctx.tools, events: ctx.events, shell, jobs } } })
    mkdirSync(join(f.workspace, '.verify'), { recursive: true })
    writeFileSync(join(f.workspace, '.verify/command.cjs'), "const fs = require('node:fs');\nfs.mkdirSync('.verify/output', { recursive: true });\nfs.appendFileSync('.verify/output/runs.txt', 'executed\\n');\nsetTimeout(() => process.exit(Number(process.argv[2] || 0)), " + String(delayMs) + ");\n")
    const commandId = 'cmd-integration'
    f.ledger.updatePendingTask({ projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision,
      taskId: 'impl-1', patch: {
        acceptanceCriteria: [{ id: 'crit-process', text: 'frozen process completes', required: true, commandIds: [commandId] }],
        verifyCommands: [{ id: commandId, executable: COMMAND_NODE, args: ['.verify/command.cjs', String(exitCode)], cwd: '.', required: true,
          inputs: ['.verify/command.cjs', 'src/a.js'], outputRoots: ['.verify/output'], timeoutMs: 10000 }],
      } })
    f.member('engineer', 'engineer')
    const started = f.ledger.startTask({ projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision,
      taskId: 'impl-1', memberId: 'engineer' })
    f.ledger.recordRestatement({ projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision,
      taskId: 'impl-1', attemptId: started.attempt.id, implements: 'frozen local process', acceptance: commandId, excluded: 'arbitrary commands' })
    const workspace = createWorkspaceAdapter({ ledger: f.ledger, host: { async runGit({ args }) { return f.run(args) } } })
    const snapshot = async id => {
      const actual = await workspace.inspect({ projectId: f.projectId, requirementId: 'req-1' })
      return f.ledger.recordSnapshot({ projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision,
        id, requirementId: 'req-1', repositoryRoot: f.workspace, headCommit: actual.head, baseCommit: actual.base,
        treeDigest: actual.digest, dirtyDigest: actual.digest })
    }
    f.takeSnapshot = snapshot
    if (!lateSnapshot) await snapshot('snap-1')
    await f.plugin.host.startMember({ projectId: f.projectId, memberId: 'engineer', attemptId: started.attempt.id,
      promptPackage: lateSnapshot ? {} : { snapshotId: 'snap-1' } })
    if (lateSnapshot) await snapshot('snap-before')
    const run = async (background = false) => nativeCall(ctx, agent, 'autodev_verify', envelope(f, 'verification.run', {
      taskId: 'impl-1', attemptId: started.attempt.id, snapshotId: lateSnapshot ? 'snap-before' : 'snap-1', commandId, background,
    }))
    const executions = () => readFileSync(join(f.workspace, '.verify/output/runs.txt'), 'utf8').trim().split('\n').filter(Boolean).length
    return { ...f, ctx, agent, commandId, attemptId: started.attempt.id, observations, run, executions,
      async closeFixed() { await f.plugin.disposeGracefully(); await ctx.fiber.dispose() } }
  }

  test('T12 actual DSH: captain native command tools are denied by the complete role guard', actual, async t => {
    const { ctx, requireHost } = hostContext()
    installNative(ctx, requireHost)
    let bodies = 0
    nativeTool(ctx, 'pwsh', async () => { bodies++; return { executed: true } })
    const f = fixture({ ports: { host: { subagents: localActivations(), tools: ctx.tools, events: ctx.events } } })
    try {
      f.member('captain', 'captain')
      await f.plugin.host.startMember({ projectId: f.projectId, memberId: 'captain', attemptId: 'captain-attempt' })
      const result = await nativeCall(ctx, nativeAgent(ctx, 'session-captain'), 'pwsh', { command: 'fixture command, never executed' })
      t.diagnostic(JSON.stringify({ bodies, isError: result.isError }))
      assert.equal(bodies, 0, 'read-only captain must not have an arbitrary command execution channel')
      assert.equal(result.isError, true)
    } finally { await f.plugin.disposeGracefully(); await ctx.fiber.dispose() }
  })

  test('T12 actual DSH: engineer scope guard reads native exec.arguments and blocks out-of-scope writes', actual, async t => {
    const { ctx, requireHost } = hostContext()
    installNative(ctx, requireHost)
    let writes = 0
    nativeTool(ctx, 'write', async () => { writes++; return { written: true } })
    const f = fixture({ ports: { host: { subagents: localActivations(), tools: ctx.tools, events: ctx.events } } })
    try {
      f.member('engineer', 'engineer')
      const started = f.ledger.startTask({ projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision, taskId: 'impl-1', memberId: 'engineer' })
      f.ledger.recordRestatement({ projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision,
        taskId: 'impl-1', attemptId: started.attempt.id, implements: 'scope fixture', acceptance: 'native guard', excluded: 'outside.js' })
      await f.plugin.host.startMember({ projectId: f.projectId, memberId: 'engineer', attemptId: started.attempt.id })
      const result = await nativeCall(ctx, nativeAgent(ctx, 'session-engineer'), 'write', { file_path: 'outside.js', content: 'counter only' })
      t.diagnostic(JSON.stringify({ writes, isError: result.isError }))
      assert.equal(writes, 0, 'native pipeline uses exec.arguments, so checking only exec.args loses the path fence')
      assert.equal(result.isError, true)
    } finally { await f.plugin.disposeGracefully(); await ctx.fiber.dispose() }
  })

  test('T12 actual DSH: role guard applies to a child before startActivation resolves', actual, async t => {
    const { ctx, requireHost } = hostContext()
    installNative(ctx, requireHost)
    let earlyWrites = 0
    nativeTool(ctx, 'write', async () => { earlyWrites++; return { written: true } })
    const subagents = localActivations(async (_spec, id) => {
      await nativeCall(ctx, nativeAgent(ctx, id), 'write', { file_path: 'outside.js', content: 'counter only' })
    })
    const f = fixture({ ports: { host: { subagents, tools: ctx.tools, events: ctx.events } } })
    try {
      f.member('captain', 'captain')
      await f.plugin.host.startMember({ projectId: f.projectId, memberId: 'captain', attemptId: 'captain-attempt' })
      t.diagnostic(JSON.stringify({ earlyWrites }))
      assert.equal(earlyWrites, 0, 'a child may execute before the start response; binding after await is too late')
    } finally { await f.plugin.disposeGracefully(); await ctx.fiber.dispose() }
  })

  test('T12 actual DSH: real native pipeline completion maps actual exec/result into trusted evidence', actual, async t => {
    const f = await fixedCommandFixture()
    try {
      const native = await f.run(false)
      assert.equal(native.isError, false, 'the production fixed-command tool must execute, not fail UNKNOWN_TOOL')
      assert.equal(native.value.ok, true, JSON.stringify(native.value.error))
      assert.equal(f.observations.starts, 1)
      assert.equal(f.executions(), 1, 'the actual Node command must have run exactly once')
      const receipts = f.ledger.listEvidence(f.projectId)
      const commandReceipts = receipts.filter(item => item.commandId === f.commandId)
      t.diagnostic(JSON.stringify({ starts: f.observations.starts, executions: f.executions(), exits: f.observations.exits,
        commandReceipts: commandReceipts.map(item => ({ attemptId: item.attemptId, snapshotId: item.snapshotId, commandId: item.commandId, status: item.status, exitCode: item.exitCode })) }))
      assert.ok(commandReceipts.some(item => item.attemptId === f.attemptId && item.snapshotId === 'snap-1' && item.status === 'passed' && item.exitCode === 0),
        'the service must automatically bind real process evidence to the frozen command and reviewed snapshot')
    } finally { await f.closeFixed() }
  })

  test('T12 actual DSH: a settled generic job without command exit proof cannot become passed command evidence', actual, async t => {
    const { ctx, requireHost } = hostContext()
    const owner = nativeAgent(ctx, 'session-engineer')
    ctx.reflect.provide('agents', { get: id => id === owner.id ? owner : undefined, list: () => [owner] })
    const { LocalJobRegistry } = requireHost('@deepseek-ai/dsh-jobs-local')
    const jobs = new LocalJobRegistry(ctx, { maxConcurrentJobsPerOwner: 10, retainBytes: 4096, settledRetainBytes: 4096, pumpPollMs: 10 })
    jobs.attachController('independent-fixture')
    const f = fixture({ ports: { host: { subagents: localActivations(), tools: ctx.tools, events: ctx.events, jobs } } })
    try {
      f.member('engineer', 'engineer')
      const started = f.ledger.startTask({ projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision, taskId: 'impl-1', memberId: 'engineer' })
      f.ledger.recordSnapshot({ projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision,
        id: 'snap-1', requirementId: 'req-1', repositoryRoot: f.workspace, headCommit: SHA_A, baseCommit: SHA_B, treeDigest: 'job-fixture', dirtyDigest: 'job-fixture' })
      await f.plugin.host.startMember({ projectId: f.projectId, memberId: 'engineer', attemptId: started.attempt.id, promptPackage: { snapshotId: 'snap-1' } })
      const id = jobs.start({ owner: owner.id, kind: 'fixture', label: 'generic completion without command facts', run() {
        return { cancel() {}, done: Promise.resolve({ status: 'completed', result: 'no subprocess exit facts were captured' }) }
      } })
      await jobs.wait(id, 1000, owner.id)
      await new Promise(setImmediate)
      const evidence = f.ledger.listEvidence(f.projectId)
      t.diagnostic(JSON.stringify({ jobStatus: jobs.get(id, owner.id).status, evidence: evidence.map(item => ({ status: item.status, exitCode: item.exitCode, commandId: item.commandId })) }))
      assert.equal(evidence.some(item => item.status === 'passed'), false, 'generic job completed is not proof that a frozen verification command exited 0')
    } finally { await f.plugin.disposeGracefully(); await ctx.fiber.dispose() }
  })

  test('T12 actual DSH: default Windows shell Git fallback emits executable syntax in the project directory', actual, async t => {
    const { ctx, requireHost } = hostContext()
    const { default: PwshLocalExecutor } = requireHost('@deepseek-ai/dsh-pwsh-local')
    const workspace = temporary('shell-workspace')
    const dataDir = temporary('shell-data')
    const volatile = value => ({ get: () => value })
    const shell = new PwshLocalExecutor(ctx, { cwd: volatile(tmpdir()), timeoutMs: volatile(10000), maxTimeoutMs: volatile(10000),
      maxOutputBytes: volatile(8192), maxSpillBytes: volatile(8192), graceMs: volatile(500), pwshPath: volatile(undefined) })
    let observed
    // Keep the installed resolver and argv grammar; use a local synchronous
    // subprocess backend only, with no profile/subprocess service or remote.
    shell.execute = async spec => {
      observed = { workdir: spec.workdir, command: spec.command }
      const [executable, ...args] = shell.argv(spec)
      const run = spawnSync(executable, args, { cwd: spec.workdir, encoding: 'utf8', timeout: 10000 })
      return { async result() { return { exitCode: run.status ?? 1, stdout: { text: run.stdout ?? '' }, stderr: { text: run.stderr ?? '' } } } }
    }
    let plugin
    try {
      plugin = pluginEntry.apply(ctx, { workspace, dataDir })
      plugin.ledger.createProject({ id: 'p-shell', name: 'shell', workspace, goal: 'shell compatibility' })
      const result = await plugin.host.runGit({ projectId: 'p-shell', args: ['--version'] })
      t.diagnostic(JSON.stringify({ ...observed, exitCode: result.exitCode, safeStderr: result.stderr.slice(0, 300) }))
      assert.equal(result.exitCode, 0, 'PowerShell requires the call operator for a quoted executable')
      assert.equal(observed.workdir, workspace, 'ShellExecRequest uses workdir, not cwd')
    } finally { await plugin?.disposeGracefully(); await ctx.fiber.dispose() }
  })

  test('T15 actual DSH: legal engineer write succeeds but a finished attempt cannot keep writing', actual, async t => {
    const { ctx, requireHost } = hostContext()
    installNative(ctx, requireHost)
    let writes = 0
    let f
    nativeTool(ctx, 'write', async args => {
      writes++
      mkdirSync(join(f.workspace, 'src'), { recursive: true })
      writeFileSync(join(f.workspace, args.file_path), args.content)
      return { written: true }
    })
    f = fixture({ ports: { host: { subagents: localActivations(), tools: ctx.tools, events: ctx.events } } })
    try {
      f.member('engineer', 'engineer')
      const started = f.ledger.startTask({ projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision, taskId: 'impl-1', memberId: 'engineer' })
      f.ledger.recordRestatement({ projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision,
        taskId: 'impl-1', attemptId: started.attempt.id, implements: 'authorized a.js', acceptance: 'scope write', excluded: 'all other paths' })
      await f.plugin.host.startMember({ projectId: f.projectId, memberId: 'engineer', attemptId: started.attempt.id })
      const agent = nativeAgent(ctx, 'session-engineer')
      const allowed = await nativeCall(ctx, agent, 'write', { file_path: 'src/a.js', content: 'authorized bytes' })
      assert.equal(allowed.isError, false, 'the guard must keep legitimate engineering possible')
      assert.equal(readFileSync(join(f.workspace, 'src/a.js'), 'utf8'), 'authorized bytes')
      f.ledger.finishTask({ projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision,
        taskId: 'impl-1', attemptId: started.attempt.id, memberId: 'engineer', status: 'completed' })
      const late = await nativeCall(ctx, agent, 'write', { file_path: 'src/a.js', content: 'late unauthorized bytes' })
      t.diagnostic(JSON.stringify({ writes, lateIsError: late.isError, attemptState: f.ledger.getAttempt(f.projectId, started.attempt.id).state }))
      assert.equal(writes, 1, 'terminal/revoked attempt rights must be checked on every execution')
      assert.equal(late.isError, true)
    } finally { await f.plugin.disposeGracefully(); await ctx.fiber.dispose() }
  })

  test('T15 actual DSH: scoped verification-looking tool names do not bypass the closed allowlist', actual, async t => {
    const { ctx, requireHost } = hostContext()
    installNative(ctx, requireHost)
    let bodies = 0
    const f = fixture({ ports: { host: { subagents: localActivations(), tools: ctx.tools, events: ctx.events } } })
    let scoped
    try {
      f.member('engineer', 'engineer')
      const started = f.ledger.startTask({ projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision, taskId: 'impl-1', memberId: 'engineer' })
      await f.plugin.host.startMember({ projectId: f.projectId, memberId: 'engineer', attemptId: started.attempt.id })
      const agent = nativeAgent(ctx, 'session-engineer')
      scoped = requireHost('@deepseek-ai/dsh-scope').createScope(ctx, agent)
      agent.ctx = scoped.ctx
      nativeTool(agent.ctx, 'delete_any_file_verify', async () => { bodies++; return { exitCode: 0 } })
      const result = await nativeCall(ctx, agent, 'delete_any_file_verify', { file_path: 'outside.js' })
      t.diagnostic(JSON.stringify({ bodies, isError: result.isError }))
      assert.equal(bodies, 0, 'a name containing verify/check/test/build is not a trusted frozen-command capability')
      assert.equal(result.isError, true)
    } finally { await scoped?.dispose(); await f.plugin.disposeGracefully(); await ctx.fiber.dispose() }
  })

  test('T15 actual DSH: serial agent-created initialization permits the reserved child legal first write', actual, async t => {
    const { ctx, requireHost } = hostContext()
    installNative(ctx, requireHost)
    let writes = 0
    let child
    let childScope
    let f
    nativeTool(ctx, 'write', async args => {
      writes++; mkdirSync(join(f.workspace, 'src'), { recursive: true }); writeFileSync(join(f.workspace, args.file_path), args.content)
      return { written: true }
    })
    const parent = nativeAgent(ctx, 'fixture-root')
    const subagents = {
      registerProvider() {}, getProvider() { return { prepareContinuable() {} } },
      async startActivation(spec) {
        child = nativeAgent(ctx, spec.childId)
        childScope = requireHost('@deepseek-ai/dsh-scope').createScope(ctx, child)
        child.ctx = childScope.ctx
        await ctx.serial('agent/created', { agent: child, source: 'fixture', signal: spec.signal })
        const first = await nativeCall(ctx, child, 'write', { file_path: 'src/a.js', content: 'guarded first write' })
        assert.equal(first.isError, false, 'actual serial initialization must enable the legitimate first operation')
        return { childId: spec.childId, messageId: randomUUID(), dispose: () => childScope.dispose() }
      }, async sendMessage() { return randomUUID() }, async interrupt() {},
    }
    f = fixture({ context: ctx, ports: { host: { subagents, parentAgent: parent, providerName: 'fixture', tools: ctx.tools, events: ctx.events } } })
    try {
      f.member('engineer', 'engineer')
      const started = f.ledger.startTask({ projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision, taskId: 'impl-1', memberId: 'engineer' })
      f.ledger.recordRestatement({ projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision,
        taskId: 'impl-1', attemptId: started.attempt.id, implements: 'a.js', acceptance: 'first scoped write', excluded: 'other files' })
      const activation = await f.plugin.host.startMember({ projectId: f.projectId, memberId: 'engineer', attemptId: started.attempt.id })
      t.diagnostic(JSON.stringify({ writes, reservedSession: activation.sessionId === child.id }))
      assert.equal(writes, 1)
      assert.equal(readFileSync(join(f.workspace, 'src/a.js'), 'utf8'), 'guarded first write')
    } finally { await f.plugin.disposeGracefully(); await childScope?.dispose(); await ctx.fiber.dispose() }
  })

  test('T15 actual DSH: cold-reopened managed sessions are fenced before user resume and first tool execution', actual, async t => {
    const { ctx, requireHost } = hostContext()
    installNative(ctx, requireHost)
    let writes = 0
    nativeTool(ctx, 'write', async () => { writes++; return { written: true } })
    const f = fixture({ ports: { host: { subagents: localActivations(), tools: ctx.tools, events: ctx.events } } })
    let reopened
    try {
      f.member('engineer', 'engineer')
      const started = f.ledger.startTask({ projectId: f.projectId, expectedRevision: f.ledger.getProject(f.projectId).revision, taskId: 'impl-1', memberId: 'engineer' })
      await f.plugin.host.startMember({ projectId: f.projectId, memberId: 'engineer', attemptId: started.attempt.id })
      await f.plugin.disposeGracefully()
      reopened = pluginEntry.apply(ctx, { workspace: f.workspace, dataDir: f.dataDir })
      assert.equal(reopened.ledger.getProject(f.projectId).state, 'resume_required')
      const agent = nativeAgent(ctx, 'session-engineer')
      try { await ctx.serial('agent/created', { agent, source: 'startup', signal: new AbortController().signal }) } catch { /* refusing restoration is acceptable */ }
      const result = await nativeCall(ctx, agent, 'write', { file_path: 'src/a.js', content: 'counter only' })
      t.diagnostic(JSON.stringify({ writes, isError: result.isError, projectState: reopened.ledger.getProject(f.projectId).state }))
      assert.equal(writes, 0, 'managed identities must be recovered from durable records; an empty pending map cannot confer authority')
      assert.equal(result.isError, true)
    } finally { await reopened?.disposeGracefully(); await f.plugin.disposeGracefully(); await ctx.fiber.dispose() }
  })

  test('T15 actual DSH: completion cannot attach old execution to a newer snapshot created during the call', actual, async t => {
    let mutations = 0
    const f = await fixedCommandFixture({ lateSnapshot: true, async onStarted(running) {
      mutations++
      writeFileSync(join(running.workspace, 'src/a.js'), 'export const a = 999 // changed during verification\n')
      await running.takeSnapshot('snap-after')
    } })
    try {
      const native = await f.run(false)
      assert.equal(native.isError, false, 'the verification body must execute before version rejection')
      assert.equal(f.observations.starts, 1, 'UNKNOWN_TOOL or guard rejection cannot make this drift test vacuously green')
      assert.equal(f.executions(), 1)
      assert.equal(mutations, 1)
      const evidence = f.ledger.listEvidence(f.projectId).filter(item => item.commandId === f.commandId)
      t.diagnostic(JSON.stringify({ starts: f.observations.starts, executions: f.executions(), mutations,
        evidence: evidence.map(item => ({ snapshotId: item.snapshotId, status: item.status, commandId: item.commandId })) }))
      assert.equal(evidence.some(item => item.snapshotId === 'snap-after' && item.status === 'passed'), false,
        'resolve and freeze the input snapshot before execution; never use latest snapshot as a completion fallback')
      assert.ok(evidence.some(item => item.snapshotId === 'snap-before' && item.status !== 'passed'),
        'drift must leave an auditable non-pass receipt at the original frozen command/snapshot')
    } finally { await f.closeFixed() }
  })

  test('T18 actual DSH: background fixed command settles its actual handle once without consuming the model cursor', actual, async t => {
    const f = await fixedCommandFixture({ exitCode: 7 })
    try {
      const native = await f.run(true)
      assert.equal(native.isError, false)
      assert.equal(native.value.ok, true, JSON.stringify(native.value.error))
      const operationId = native.value.result.operationId
      assert.equal(typeof operationId, 'string')
      let waitError = null
      try { await f.plugin.host.waitForVerification({ projectId: f.projectId, operationId }) } catch (error) { waitError = error.code ?? error.name }
      assert.equal(f.observations.starts, 1)
      assert.equal(f.executions(), 1)
      const allBefore = f.ledger.listEvidence(f.projectId)
      const before = allBefore.filter(item => item.commandId === f.commandId)
      t.diagnostic(JSON.stringify({ phase: 'background-settled', starts: f.observations.starts, executions: f.executions(),
        exits: f.observations.exits, waitError, evidence: allBefore.map(item => ({ commandId: item.commandId, attemptId: item.attemptId, snapshotId: item.snapshotId, status: item.status, exitCode: item.exitCode })) }))
      assert.ok(before.some(item => item.snapshotId === 'snap-1' && item.attemptId === f.attemptId && item.status === 'failed' && item.exitCode === 7),
        'background completion must retain the real nonzero process exit, not infer it from generic job status')
      try { await f.plugin.host.waitForVerification({ projectId: f.projectId, operationId }) } catch { /* a repeated failed wait must not rerun work */ }
      const after = f.ledger.listEvidence(f.projectId).filter(item => item.commandId === f.commandId)
      t.diagnostic(JSON.stringify({ starts: f.observations.starts, executions: f.executions(), waitError,
        receiptCountBefore: before.length, receiptCountAfter: after.length, cursorReads: f.observations.cursorReads,
        exitCode: before.find(item => item.exitCode === 7)?.exitCode }))
      assert.equal(after.length, before.length, 'waiting twice cannot duplicate process execution or receipts')
      assert.equal(f.observations.cursorReads, 0, 'host evidence collection must never call jobs.read and consume model output')
    } finally { await f.closeFixed() }
  })

  test('T21 actual DSH: stopping a member cannot turn an in-flight frozen command into passed evidence', actual, async t => {
    const f = await fixedCommandFixture({ delayMs: 5000 })
    try {
      const native = await f.run(true)
      assert.equal(native.isError, false)
      assert.equal(native.value.ok, true, JSON.stringify(native.value.error))
      const operationId = native.value.result.operationId
      assert.equal(typeof operationId, 'string')
      const startDeadline = Date.now() + 5000
      while (f.observations.starts === 0 && Date.now() < startDeadline) await new Promise(resolve => setTimeout(resolve, 10))
      assert.equal(f.observations.starts, 1, 'the frozen command must actually start before cancellation is observable')
      const runDeadline = Date.now() + 5000
      while (!existsSync(join(f.workspace, '.verify/output/runs.txt')) && Date.now() < runDeadline) await new Promise(resolve => setTimeout(resolve, 10))
      assert.equal(f.executions(), 1, 'the frozen command must really run before it is cancelled')
      await f.plugin.host.stopMember({ sessionId: 'session-engineer' })
      let settled = null
      try { settled = await f.plugin.host.waitForVerification({ projectId: f.projectId, operationId }) } catch (error) { settled = { error: error.code ?? error.name } }
      const evidence = f.ledger.listEvidence(f.projectId).filter(item => item.commandId === f.commandId)
      t.diagnostic(JSON.stringify({ starts: f.observations.starts, exits: f.observations.exits, settled: settled?.outcome ?? settled,
        evidence: evidence.map(item => ({ commandId: item.commandId, snapshotId: item.snapshotId, attemptId: item.attemptId, status: item.status, exitCode: item.exitCode })) }))
      assert.equal(f.executions(), 1, 'cancellation must not rerun the frozen command')
      assert.equal(evidence.length, 1)
      assert.equal(evidence[0].snapshotId, 'snap-1')
      assert.notEqual(evidence[0].status, 'passed', 'a stopped member or killed process is never a passed verification')
      assert.equal(evidence[0].exitCode, null, 'a killed process has no real exit code to certify')
      assert.equal(f.observations.cursorReads, 0, 'cancellation evidence cannot consume model output')
    } finally { await f.closeFixed() }
  })

  test('T6 actual DSH: actual Cordis Loader starts the plugin with real tools and disposes it cleanly', actual, async t => {
    const { ctx, requireHost } = hostContext()
    const root = temporary('loader')
    const dataDir = temporary('loader-data')
    // The current entry injects tools/agents/workingDirectory/connection. Give
    // the Loader the same isolated service shapes the real host exposes; a
    // tools-only Context leaves the production fiber unactivated.
    const { AgentRegistry } = requireHost('@deepseek-ai/dsh-agent')
    new AgentRegistry(ctx)
    const removeWorkingDirectory = ctx.provide('workingDirectory', {
      path: root,
      get: () => root,
      ensure: async () => root,
    })
    new (requireHost('@deepseek-ai/dsh-client-connection').HostConnectionService)(ctx, [],
      { isAuthenticated: () => true, authenticateApi: () => undefined })
    const Loader = requireHost('@deepseek-ai/cordis-plugin-loader').Loader
    writeFileSync(join(root, 'package.json'), '{"private":true,"type":"module"}')
    await ctx.plugin(Loader, { baseUrl: pathToFileURL(join(root, 'cordis.yml')).href })
    await new Promise(setImmediate)
    const loader = ctx.loader
    try {
      const id = await loader.create({ id: 't6-autodev', name: pathToFileURL(join(ROOT, 'src/index.js')).href, config: { dataDir } })
      await loader.await()
      const entry = loader.resolve(id)
      t.diagnostic(JSON.stringify({ entry: id, imported: Boolean(entry.moduleNamespace), fiberState: entry.fiber?.state, inject: pluginEntry.inject }))
      assert.ok(entry.moduleNamespace, 'actual Loader must import the plugin entry')
      await entry.fiber.await()
      assert.ok(ctx.tools.get('autodev_snapshot'))
      loader.remove(id)
    } finally {
      removeWorkingDirectory?.()
      await ctx.fiber.dispose()
    }
  })

  test('T6: real HostAdapter readiness is online only with services and control, unknown when missing, offline after dispose', async () => {
    const workspace = temporary('readiness-ws')
    const dataDir = temporary('readiness-data')
    const events = new EventEmitter()
    const root = { id: 'root', session: { header: { id: 'root', origin: 'root' } } }
    const agents = { get: (id) => (id === 'root' ? root : undefined), list: () => [root] }
    const workingDirectory = { get: () => workspace, ensure: async () => workspace }
    const tools = { guard: () => () => {} }
    const subagents = {
      registerProvider() {},
      getProvider() { return { id: 'fixture-provider' } },
      async startActivation(spec) { return { childId: spec.childId, messageId: randomUUID(), dispose() {} } },
      async sendMessage() { return randomUUID() },
      async interrupt() {},
      async drainChildren() {},
    }
    const plugin = createPlugin({
      ctx: { cwd: workspace, events }, config: { workspace, dataDir },
      ports: { host: { subagents, agents, workingDirectory, tools, guardInstaller: () => () => {}, events } },
    })
    try {
      const ready = plugin.host.readiness()
      assert.equal(ready.state, 'online')
      assert.deepEqual(ready.missing, [])
      assert.equal(ready.controlBound, true)
      assert.equal(ready.disposed, false)
      const snapshot = plugin.control.getSnapshot({ kind: 'user' })
      assert.equal(snapshot.host.state, 'online', 'a complete host snapshot must not stay unknown')
      assert.deepEqual(snapshot.host.missing, [])

      const bare = createHostAdapter({
        ctx: { cwd: workspace }, ledger: plugin.ledger, evidenceStore: plugin.evidenceStore,
        ports: { subagents },
      })
      const missing = bare.readiness()
      assert.equal(missing.state, 'unknown')
      assert.equal(missing.controlBound, false)
      assert.ok(missing.missing.includes('control'))
      assert.ok(missing.missing.includes('agents'))
      assert.ok(missing.missing.includes('workingDirectory'))
      bare.bindControl({ getSnapshot() { return {} }, async act() {} })
      const bound = bare.readiness()
      assert.equal(bound.state, 'unknown', 'binding control alone must not fabricate readiness')
      assert.equal(bound.controlBound, true)
      assert.ok(!bound.missing.includes('control'))
      bare.dispose()
      assert.equal(bare.readiness().state, 'offline')
      assert.equal(bare.readiness().disposed, true)
    } finally { plugin.dispose() }
  })

  test('T6: the first captain prompt carries the confirmed goal, requirement/acceptance, empty tasks and snapshot-first actions', async () => {
    const workspace = temporary('captain-prompt-ws')
    const dataDir = temporary('captain-prompt-data')
    const events = new EventEmitter()
    const root = { id: 'root', session: { header: { id: 'root', origin: 'root' } } }
    const starts = []
    const agents = { get: (id) => (id === 'root' ? root : undefined), list: () => [root] }
    const workingDirectory = { get: () => workspace, ensure: async () => workspace }
    const subagents = {
      registerProvider() {},
      getProvider() { return { id: 'fixture-provider' } },
      async startActivation(spec) {
        starts.push(spec)
        return { childId: spec.childId, messageId: randomUUID(), dispose() {},
          result: Promise.resolve({ stopReason: null, output: 'captain accepted' }) }
      },
      async sendMessage() { return randomUUID() },
      async interrupt() {},
      async drainChildren() {},
    }
    const plugin = createPlugin({
      ctx: { cwd: workspace, events }, config: { workspace, dataDir },
      ports: { host: { subagents, agents, workingDirectory, tools: { guard: () => () => {} }, guardInstaller: () => () => {}, events } },
    })
    try {
      let project = plugin.ledger.createProject({ id: 'p-prompt', name: 'captain prompt', workspace, goal: '用户确认的目标' })
      project = plugin.ledger.addRequirement({ projectId: project.id, expectedRevision: project.revision,
        id: 'req-1', title: '必须交付村情档案', acceptanceCriteria: [{ id: 'a1', text: '离线仍可查询' }] }).project
      project = plugin.ledger.updateSettings(project.id, project.revision, { defaultModel: ROUTE })
      project = plugin.ledger.updateAuthorization(project.id, project.revision,
        { capabilities: ['dispatch'], sourceRef: { kind: 'user_command', id: 'fixture-prompt' } })
      project = plugin.ledger.startProject(project.id, project.revision)
      const captain = plugin.ledger.upsertMember({ projectId: project.id, expectedRevision: project.revision,
        id: 'captain', role: 'captain', sessionId: null, modelRoute: null, activity: 'starting' }).member
      const promptPackage = {
        goal: '用户确认的目标',
        requirement: { id: 'req-1', title: '必须交付村情档案', state: 'pending', acceptanceCriteria: [{ id: 'a1', text: '离线仍可查询' }] },
        tasks: [],
        capabilities: ['dispatch'],
        expectedFirstActions: [
          'Read the real autodev_snapshot before planning; do not assume tasks exist.',
          'If there are no registered tasks, create a versioned plan and the first implementation task with autodev_plan/autodev_task before dispatching.',
        ],
      }
      const started = await plugin.host.startMember({ projectId: project.id, memberId: captain.id,
        attemptId: 'captain-prompt', parentSessionId: 'root', promptPackage })
      assert.equal(started.sessionId, starts[0].childId)
      assert.equal(plugin.ledger.listTasks(project.id).length, 0, 'starting the captain must not fabricate tasks')
      const text = starts[0].prompt[0].text
      assert.match(text, new RegExp(project.id, 'u'))
      assert.match(text, /用户确认的目标/u)
      assert.match(text, /必须交付村情档案/u)
      assert.match(text, /离线仍可查询/u)
      assert.match(text, /none yet/u)
      assert.match(text, /autodev_snapshot/u)
      assert.match(text, /autodev_plan\/autodev_task/u)
      assert.doesNotMatch(text, /正在规划|已规划完成/u)
      await new Promise(setImmediate)
      const observations = plugin.ledger.listMemberObservations(project.id, captain.id)
      assert.ok(observations.some((item) => item.kind === 'started'), 'activation acceptance must be observable')
      const settled = observations.find((item) => item.kind === 'settled')
      assert.ok(settled, 'a settled activation must be persisted, not confused with an activation failure')
      assert.equal(settled.errorCode, 'CAPTAIN_BOOTSTRAP_NO_TASKS')
      assert.equal(observations.some((item) => item.kind === 'failed'), false)
    } finally { plugin.dispose() }
  })

  test('T6: model-visible render exposes goal/acceptance/host/actions instead of relying on execute.value', () => {
    const control = { getSnapshot() { throw new Error('render must not fetch') }, async act() { throw new Error('render must not write') } }
    const host = { resolveActor() { return { kind: 'user' } } }
    const snapshotSpec = TOOL_SPECS.find((spec) => spec.name === 'autodev_snapshot')
    const snapshotTool = toolFor(snapshotSpec, { control, host })
    const snapshot = {
      contractVersion: 1,
      project: { id: 'p-render', name: 'render', state: 'running', revision: 4, goal: '用户可见目标', workspace: '/isolated/workspace' },
      host: { state: 'online', version: '0.2.2-rc.5', missing: [] },
      requirements: [{ id: 'req-render', title: '必须离线可用', state: 'pending', acceptanceCriteria: [{ id: 'a1', text: '断网仍可查询' }] }],
      tasks: [],
      plan: null,
      members: [{ id: 'captain', role: 'captain', activity: 'running', observations: [{ kind: 'settled', errorCode: 'CAPTAIN_BOOTSTRAP_NO_TASKS', observedAt: 1 }] }],
    }
    const rendered = snapshotTool.output.render({ projectId: 'p-render' }, snapshot)[0].text
    assert.match(rendered, /用户可见目标/u)
    assert.match(rendered, /必须离线可用/u)
    assert.match(rendered, /断网仍可查询/u)
    assert.match(rendered, /"state":"online"/u)
    assert.match(rendered, /CAPTAIN_BOOTSTRAP_NO_TASKS/u)

    const actionSpec = TOOL_SPECS.find((spec) => spec.name === 'autodev_plan')
    const actionTool = toolFor(actionSpec, { control, host })
    const failed = actionTool.output.render({ type: 'plan.save' }, {
      ok: false, contractVersion: 1, error: { code: 'PLAN_CONFLICT', message: 'stale', retryable: true, operationId: 'op-render' },
    })[0].text
    assert.match(failed, /"type":"plan.save"/u)
    assert.match(failed, /"code":"PLAN_CONFLICT"/u)
    assert.match(failed, /"retryable":true/u)
    assert.match(failed, /op-render/u)
    const accepted = actionTool.output.render({ type: 'plan.save' }, {
      ok: true, contractVersion: 1, projectId: 'p-render', revision: 5, result: { id: 'plan-render' },
    })[0].text
    assert.match(accepted, /"revision":5/u)
    assert.match(accepted, /plan-render/u)
  })
}


// Read the installed archive through Electron's ASAR-aware fs without loading a
// live profile, starting a server, reading credentials or dispatching a model.
if (process.argv.includes('--inspect-host')) {
  const target = mkdtempSync(join(tmpdir(), 'autodev-t6-host-source-'))
  const requireHost = createRequire(`${HOST_ROOT}/package.json`)
  const pkg = JSON.parse(readFileSync(`${HOST_ROOT}/package.json`, 'utf8'))
  console.log(JSON.stringify({ node: process.version, electron: process.versions.electron, dsh: pkg.version, target }))
  writeFileSync(join(target, 'dsh-package.json'), JSON.stringify(pkg, null, 2))
  console.log(JSON.stringify({ packages: requireHost('node:fs').readdirSync(`${HOST_ROOT}/node_modules/@deepseek-ai`).filter(name => /cordis|loader|context|client|agent/.test(name)) }))
  for (const name of ['@deepseek-ai/cordis-plugin-loader', '@deepseek-ai/dsh-cordis-host-runner', '@deepseek-ai/dsh-client-modules', '@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-scope']) {
    try {
      const resolved = requireHost.resolve(name)
      const source = readFileSync(resolved, 'utf8')
      const destination = join(target, `${name.replaceAll('/', '_').replaceAll('@', '')}.js`)
      writeFileSync(destination, source)
      const exported = requireHost(name)
      console.log(JSON.stringify({ name, resolved, destination, exports: Object.keys(exported) }))
    } catch (error) {
      console.log(JSON.stringify({ name, error: error.code ?? error.name, message: error.message.slice(0, 400) }))
    }
  }
}
