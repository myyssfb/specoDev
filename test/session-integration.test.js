import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, realpathSync, rmSync, readFileSync } from 'node:fs'
import { createContext, runInContext } from 'node:vm'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createPlugin } from '../src/index.js'

// Actual-host fixture for the session-team surface. It runs under the installed
// Electron DSH (ELECTRON_RUN_AS_NODE=1) with AUTODEV_DSH_ROOT set, and uses the
// real Context, ToolsService and CommandRuntime from the installed ASAR.
// `agents` and `workingDirectory` are isolated service instances with the real
// interface shape (the approved plan's Task 11 fixture design); no production
// profile, browser, model or remote is touched.
const HOST_ROOT = process.env.AUTODEV_DSH_ROOT ?? ''
const actual = {
  skip: !process.versions.electron
    ? 'Run with the installed Electron + ELECTRON_RUN_AS_NODE=1 to access actual ASAR packages'
    : (!HOST_ROOT ? 'Set AUTODEV_DSH_ROOT to run actual-host session fixtures' : false),
}

const ROUTE = { provider: 'fixture-provider', model: 'fixture-model', reasoningEffort: 'high' }
const DRAFT = {
  name: '会话内团队',
  goal: '验证对话准备草案、用户点击开工与会话隔离',
  models: { default: ROUTE, roles: { captain: ROUTE, engineer: ROUTE, reviewer: ROUTE, critic: ROUTE } },
  team: { mode: 'adaptive', maxEngineers: 4, maxReviewers: 1, maxCritics: 1, autoScale: true, continuousMembers: true },
  capabilities: ['dispatch', 'workspace_write', 'verification'],
}

function hostModules() {
  const requireHost = createRequire(`${HOST_ROOT}/package.json`)
  return { requireHost, Context: requireHost('@deepseek-ai/cordis').Context }
}

function sessionFixture({ serialChildren = false } = {}) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'autodev-session-ws-')))
  const other = realpathSync(mkdtempSync(join(tmpdir(), 'autodev-session-other-')))
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'autodev-session-data-')))
  const { requireHost, Context } = hostModules()
  const ctx = new Context()
  new (requireHost('@deepseek-ai/dsh-system-prompt').SystemPrompt)(ctx, { includeHarnessIdentity: false, includeRuntimeContext: false })
  new (requireHost('@deepseek-ai/dsh-tools').ToolsService)(ctx)
  const nativeCalls = []
  if (serialChildren) {
    const { NativeToolExecutor } = requireHost('@deepseek-ai/dsh-tool-executor-native')
    ctx.tools.setExecutor(new NativeToolExecutor(ctx))
    for (const name of ['read', 'write', 'edit', 'apply_patch']) ctx.tools.register({ name, description: 'Independent bounded lifecycle probe',
      parameters: { type: 'object', additionalProperties: true },
      output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async args => { nativeCalls.push({ name, args }); return { observed: true } },
    })
  }
  const nativeCall = async (agent, name, args) => {
    const batch = await ctx.tools.execute({ calls: [{ id: randomUUID(), name, arguments: JSON.stringify(args) }], agent,
      signal: new AbortController().signal })
    return batch.results[0].result
  }
  new (requireHost('@deepseek-ai/dsh-commands').CommandRuntime)(ctx)
  const commands = ctx.get('commands')
  const registrations = []
  if (commands && typeof commands.register === 'function') {
    const original = commands.register.bind(commands)
    commands.register = (definition) => { registrations.push(definition); return original(definition) }
  }
  const rootA = { id: 'session-a', session: { id: 'session-a', header: { id: 'session-a' } } }
  const rootB = { id: 'session-b', session: { id: 'session-b', header: { id: 'session-b' } } }
  const child = { id: 'session-child', session: { id: 'session-child', header: { id: 'session-child', origin: 'subagent', parentSession: 'session-a' } } }
  const liveChildren = new Map()
  const scopes = []
  const agents = {
    get: (id) => ({ 'session-a': rootA, 'session-b': rootB, 'session-child': child })[id] ?? liveChildren.get(id),
    list: () => [rootA, rootB, child, ...liveChildren.values()],
  }
  const wd = {
    current: workspace,
    perSession: null,
    get(agentSession) {
      if (this.perSession) {
        const id = agentSession?.header?.id ?? agentSession?.id
        const hit = this.perSession.get(id)
        if (hit) return hit
      }
      return this.current
    },
    async ensure(agent) {
      if (this.perSession) {
        const id = agent?.session?.id ?? agent?.id
        const hit = this.perSession.get(id)
        if (hit) return hit
      }
      return this.current
    },
  }
  const subagents = {
    ...(serialChildren ? { registerProvider() {}, getProvider() { return { prepareContinuable() {} } } } : {}),
    calls: [],
    startSeq: 0,
    async startActivation(spec) {
      this.calls.push({ kind: 'start', spec })
      this.startSeq += 1
      if (serialChildren) {
        const agent = { id: spec.childId, ctx, session: { header: { id: spec.childId, origin: 'subagent', parentSession: spec.parent.id }, append() { return { seq: 1 } } } }
        const scope = requireHost('@deepseek-ai/dsh-scope').createScope(ctx, agent)
        agent.ctx = scope.ctx
        scopes.push(scope)
        liveChildren.set(agent.id, agent)
        try {
          await ctx.serial('agent/created', { agent, source: 'isolated-provider', signal: spec.signal })
        } catch (error) {
          this.calls.push({ kind: 'initialization_error', code: error.code, message: error.message })
          throw error
        }
        const early = await nativeCall(agent, 'write', { file_path: 'src/idle-probe.js', content: 'must remain denied' })
        this.calls.push({ kind: 'early_write', role: spec.label, isError: early.isError })
        return { childId: spec.childId, messageId: randomUUID(), dispose: () => scope.dispose() }
      }
      return { id: `activation-${spec.memberId}-${this.startSeq}`, sessionId: `session-${spec.memberId}-${this.startSeq}`, messageId: randomUUID() }
    },
    async sendMessage(...args) { this.calls.push({ kind: 'send', args }); return randomUUID() },
    async interrupt(...args) { this.calls.push({ kind: 'interrupt', args }) },
    async drainChildren(...args) { this.calls.push({ kind: 'drain', args }) },
  }
  const events = new EventEmitter()
  const plugin = createPlugin({
    ctx,
    config: { workspace, dataDir },
    ports: { host: { agents, workingDirectory: wd, subagents, tools: ctx.tools, events } },
  })
  const sessionTool = ctx.tools.get('autodev_session')
  const user = { kind: 'user', source: 'connection_owner' }
  const prepare = (agent, expectedRevision, requestId, draft = DRAFT) => sessionTool.execute(
    { action: 'prepare', expectedRevision, requestId, draft },
    { agent, signal: new AbortController().signal },
  )
  const getDraft = (agent) => sessionTool.execute({ action: 'get' }, { agent, signal: new AbortController().signal })
  const start = (prepared, capabilities = DRAFT.capabilities, requestId = `request-start-${randomUUID().slice(0, 8)}`, overrides = {}) => plugin.control.startSessionTeam(user, {
    contractVersion: 1,
    sessionId: prepared.sessionId,
    expectedDraftRevision: prepared.revision,
    draftDigest: prepared.digest,
    requestId,
    capabilities,
    ...overrides,
  })
  return {
    ctx, plugin, ledger: plugin.ledger, workspace, other, dataDir, agents, wd, subagents, events,
    registrations, commands, sessionTool, rootA, rootB, child, user, prepare, getDraft, start,
    nativeCall, nativeCalls,
    async close() {
      try { await plugin.disposeGracefully() } catch { /* best effort */ }
      for (const scope of scopes) { try { await scope.dispose() } catch { /* best effort */ } }
      try { await ctx.fiber.dispose() } catch { /* best effort */ }
      for (const dir of [workspace, other, dataDir]) {
        try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
      }
    },
  }
}

test('true root prepare writes only the current draft and never spawns or authorizes', actual, async t => {
  const f = sessionFixture()
  try {
    const prepared = await f.prepare(f.rootA, 0, 'request-prepare-1')
    const fetched = await f.getDraft(f.rootA)
    t.diagnostic(JSON.stringify({ prepared: { sessionId: prepared.sessionId, revision: prepared.revision, missing: prepared.missing },
      fetchedDigestMatches: fetched.digest === prepared.digest, projects: f.ledger.listProjects().length, spawns: f.subagents.calls.length }))
    assert.equal(prepared.sessionId, 'session-a')
    assert.equal(prepared.revision, 1)
    assert.match(prepared.digest, /^[0-9a-f]{64}$/u)
    assert.equal(fetched.digest, prepared.digest)
    assert.equal(f.ledger.listProjects().length, 0, 'prepare must not create a project')
    assert.equal(f.subagents.calls.length, 0, 'prepare must not spawn any member')
    assert.equal(f.ledger.getSessionTeam('session-a'), null)
  } finally { await f.close() }
})

test('a subagent session or a non-live copy of the root is rejected before any draft write', actual, async t => {
  const f = sessionFixture()
  try {
    const forged = { id: 'session-a', session: { id: 'session-a', header: { id: 'session-a' } } }
    const subagentError = await f.prepare(f.child, 0, 'request-prepare-child').then(() => null, error => error)
    const forgedError = await f.prepare(forged, 0, 'request-prepare-forged').then(() => null, error => error)
    t.diagnostic(JSON.stringify({ subagent: subagentError?.code, forged: forgedError?.code, drafts: f.ledger.getSessionDraft('session-a') }))
    assert.equal(subagentError?.code, 'SESSION_NOT_ROOT')
    assert.equal(forgedError?.code, 'SESSION_NOT_LIVE')
    assert.equal(f.ledger.getSessionDraft('session-a'), null)
    assert.equal(f.ledger.listProjects().length, 0)
  } finally { await f.close() }
})

test('owner click starts only the current draft and binds the captain', actual, async t => {
  const f = sessionFixture()
  try {
    const prepared = await f.prepare(f.rootA, 0, 'request-prepare-start')
    const result = await f.start(prepared, DRAFT.capabilities, 'request-start-current')
    const team = f.ledger.getSessionTeam('session-a')
    const captain = f.ledger.listMembers(team.id).find(member => member.role === 'captain')
    t.diagnostic(JSON.stringify({ ok: result.ok, projects: f.ledger.listProjects().length, spawns: f.subagents.calls.length,
      workspace: team.workspace, captainSession: captain?.sessionId, teamPolicy: f.ledger.getProject(team.id).settings.team }))
    assert.equal(result.ok, true, JSON.stringify(result.error))
    assert.equal(f.ledger.listProjects().length, 1)
    assert.equal(team.workspace, f.workspace)
    assert.equal(f.subagents.calls.filter(call => call.kind === 'start').length, 1)
    assert.match(captain?.sessionId ?? '', /^session-captain/u)
    assert.deepEqual(f.ledger.getProject(team.id).settings.team, DRAFT.team)
  } finally { await f.close() }
})

test('stale revision, stale digest and an unknown session are fenced before project creation', actual, async t => {
  const f = sessionFixture()
  try {
    const prepared = await f.prepare(f.rootA, 0, 'request-prepare-fence')
    const staleRevision = await f.start({ ...prepared, revision: prepared.revision - 1 }, DRAFT.capabilities, 'request-stale-revision').then(() => null, error => error)
    const staleDigest = await f.start({ ...prepared, digest: 'b'.repeat(64) }, DRAFT.capabilities, 'request-stale-digest').then(() => null, error => error)
    const unknown = await f.plugin.control.startSessionTeam(f.user, { contractVersion: 1, sessionId: 'session-unknown',
      expectedDraftRevision: 1, draftDigest: prepared.digest, requestId: 'request-unknown-start', capabilities: ['dispatch'] }).then(() => null, error => error)
    t.diagnostic(JSON.stringify({ staleRevision: staleRevision?.code, staleDigest: staleDigest?.code, unknown: unknown?.code, projects: f.ledger.listProjects().length }))
    assert.equal(staleRevision?.code, 'DRAFT_STALE')
    assert.equal(staleDigest?.code, 'DRAFT_DIGEST_MISMATCH')
    assert.equal(unknown?.code, 'DRAFT_NOT_FOUND')
    assert.equal(f.ledger.listProjects().length, 0)
  } finally { await f.close() }
})

test('two concurrent owner clicks with different requestIds create at most one team', actual, async t => {
  const f = sessionFixture()
  try {
    const prepared = await f.prepare(f.rootA, 0, 'request-prepare-double')
    const results = await Promise.allSettled([
      f.start(prepared, DRAFT.capabilities, 'request-double-a'),
      f.start(prepared, DRAFT.capabilities, 'request-double-b'),
    ])
    const fulfilled = results.filter(item => item.status === 'fulfilled' && item.value?.ok === true).length
    const rejected = results.filter(item => item.status === 'rejected').map(item => item.reason?.code)
    t.diagnostic(JSON.stringify({ fulfilled, rejected, projects: f.ledger.listProjects().length }))
    assert.equal(f.ledger.listProjects().length, 1)
    assert.equal(fulfilled + rejected.length, 2)
    assert.ok(rejected.length === 1, `exactly one click must lose the race: ${JSON.stringify(rejected)}`)
  } finally { await f.close() }
})

test('a session directory drift after prepare is rejected without creating a project', actual, async t => {
  const f = sessionFixture()
  try {
    const prepared = await f.prepare(f.rootA, 0, 'request-prepare-drift')
    f.wd.current = f.other
    const error = await f.start(prepared, DRAFT.capabilities, 'request-start-drift').then(() => null, item => item)
    t.diagnostic(JSON.stringify({ error: error?.code, projects: f.ledger.listProjects().length }))
    assert.equal(error?.code, 'SESSION_WORKSPACE_DRIFT')
    assert.equal(f.ledger.listProjects().length, 0)
  } finally { await f.close() }
})

test('the real command registry opens the panel without creating a team and rejects non-root callers', actual, async t => {
  const f = sessionFixture()
  try {
    assert.equal(f.registrations.length, 1, 'the plugin registers exactly one command definition')
    const definition = f.registrations[0]
    assert.equal(definition.definitionId, 'dsh-autonomous-dev-team/autodev')
    assert.equal(definition.name, 'autodev')
    const success = await definition.handler({ agent: f.rootA, rawInput: '', signal: new AbortController().signal })
    const argued = await definition.handler({ agent: f.rootA, rawInput: '建一个项目', signal: new AbortController().signal })
    const subagentError = await definition.handler({ agent: f.child, rawInput: '', signal: new AbortController().signal }).then(() => null, error => error)
    const forgedError = await definition.handler({ agent: { id: 'session-a', session: { id: 'session-a', header: { id: 'session-a' } } }, rawInput: '', signal: new AbortController().signal }).then(() => null, error => error)
    t.diagnostic(JSON.stringify({ success: success.kind, argued: argued.kind, subagent: subagentError?.code, forged: forgedError?.code,
      projects: f.ledger.listProjects().length, diagnostics: f.plugin.diagnostics }))
    assert.equal(success.kind, 'success')
    assert.equal(argued.kind, 'error')
    assert.equal(subagentError?.code, 'SESSION_NOT_ROOT')
    assert.equal(forgedError?.code, 'SESSION_NOT_LIVE')
    assert.equal(f.ledger.listProjects().length, 0, '/autodev must not create a team')
    assert.equal(f.plugin.diagnostics.some(item => String(item).startsWith('COMMAND_REGISTRATION_FAILED')), false)
  } finally { await f.close() }
})

test('a session cannot read or start another session draft', actual, async t => {
  const f = sessionFixture()
  try {
    const a = await f.prepare(f.rootA, 0, 'request-cross-a')
    const b = await f.prepare(f.rootB, 0, 'request-cross-b')
    const aDraft = await f.getDraft(f.rootA)
    const bDraft = await f.getDraft(f.rootB)
    const crossDigest = await f.start({ ...a, digest: b.digest }, DRAFT.capabilities, 'request-cross-start').then(() => null, error => error)
    const bView = f.plugin.control.getSessionView(f.user, { sessionId: 'session-b' })
    t.diagnostic(JSON.stringify({ a: aDraft.sessionId, b: bDraft.sessionId, crossDigest: crossDigest?.code,
      viewSession: bView.session.id, viewDraft: bView.draft?.sessionId, projects: f.ledger.listProjects().length }))
    assert.equal(aDraft.sessionId, 'session-a')
    assert.equal(bDraft.sessionId, 'session-b')
    assert.equal(crossDigest?.code, 'DRAFT_DIGEST_MISMATCH')
    assert.equal(bView.session.id, 'session-b')
    assert.equal(bView.draft?.sessionId, 'session-b')
    assert.equal(f.ledger.listProjects().length, 0)
  } finally { await f.close() }
})

test('two sessions in different workspaces isolate drafts, projects, views and member sessions', actual, async t => {
  const f = sessionFixture()
  try {
    f.wd.perSession = new Map([['session-a', f.workspace], ['session-b', f.other]])
    const a = await f.prepare(f.rootA, 0, 'request-workspace-a')
    const b = await f.prepare(f.rootB, 0, 'request-workspace-b')
    const startedA = await f.start(a, DRAFT.capabilities, 'request-workspace-start-a')
    const startedB = await f.start(b, DRAFT.capabilities, 'request-workspace-start-b')
    const teamA = f.ledger.getSessionTeam('session-a')
    const teamB = f.ledger.getSessionTeam('session-b')
    const viewA = f.plugin.control.getSessionView(f.user, { sessionId: 'session-a' })
    const viewB = f.plugin.control.getSessionView(f.user, { sessionId: 'session-b' })
    const membersA = f.ledger.listMembers(teamA.id)
    const membersB = f.ledger.listMembers(teamB.id)
    t.diagnostic(JSON.stringify({ okA: startedA.ok, okB: startedB.ok, workspaceA: teamA.workspace, workspaceB: teamB.workspace,
      projects: f.ledger.listProjects().length, viewA: viewA.session.workspace, viewB: viewB.session.workspace,
      memberSessionsA: membersA.map(member => member.sessionId), memberSessionsB: membersB.map(member => member.sessionId) }))
    assert.equal(startedA.ok, true, JSON.stringify(startedA.error))
    assert.equal(startedB.ok, true, JSON.stringify(startedB.error))
    assert.equal(teamA.workspace, f.workspace)
    assert.equal(teamB.workspace, f.other)
    assert.notEqual(teamA.id, teamB.id)
    assert.equal(viewA.session.workspace, f.workspace)
    assert.equal(viewB.session.workspace, f.other)
    assert.equal(viewA.team.projectId, teamA.id)
    assert.equal(viewB.team.projectId, teamB.id)
    assert.ok(membersA.length > 0 && membersB.length > 0)
    assert.equal(membersA.some(member => membersB.some(other => other.sessionId === member.sessionId)), false,
      'two workspaces must not share member sessions')
  } finally { await f.close() }
})

test('a second session cannot start a team in an already leased directory', actual, async t => {
  const f = sessionFixture()
  try {
    const a = await f.prepare(f.rootA, 0, 'request-lease-a')
    assert.equal((await f.start(a, DRAFT.capabilities, 'request-lease-start-a')).ok, true)
    const b = await f.prepare(f.rootB, 0, 'request-lease-b')
    const error = await f.start(b, DRAFT.capabilities, 'request-lease-start-b').then(() => null, item => item)
    t.diagnostic(JSON.stringify({ error: error?.code, projects: f.ledger.listProjects().length }))
    assert.equal(error?.code, 'SESSION_DIRECTORY_BUSY')
    assert.equal(f.ledger.listProjects().length, 1)
  } finally { await f.close() }
})

// Original t41 blockers remain regression tests. t45 strengthens the assertions
// to prove all project/authorization/spawn side effects are absent on rejection.
test('repeating prepare with the same requestId must not advance the draft revision', actual, async t => {
  const f = sessionFixture()
  try {
    const first = await f.prepare(f.rootA, 0, 'request-idempotent-prepare')
    const second = await f.prepare(f.rootA, first.revision, 'request-idempotent-prepare')
    t.diagnostic(JSON.stringify({ first: { revision: first.revision, digest: first.digest }, second: { revision: second.revision, digest: second.digest } }))
    assert.equal(second.revision, first.revision, 'same requestId must be idempotent, not a second revision')
    assert.equal(second.digest, first.digest)
    const originalEnvelope = await f.prepare(f.rootA, 0, 'request-idempotent-prepare')
    assert.equal(originalEnvelope.revision, first.revision, 'a network retry keeps the original expectedRevision')
    const changed = await f.prepare(f.rootA, first.revision, 'request-idempotent-prepare', { ...DRAFT, goal: 'different payload' }).then(() => null, error => error)
    assert.equal(changed?.code, 'REQUEST_ID_REUSED')
    const newer = await f.prepare(f.rootA, first.revision, 'request-new-draft', { ...DRAFT, name: 'new current draft' })
    const lateReplay = await f.prepare(f.rootA, 0, 'request-idempotent-prepare')
    assert.equal(lateReplay.revision, first.revision)
    assert.equal((await f.getDraft(f.rootA)).revision, newer.revision, 'old replay must not replace the current head')
    const otherSession = await f.prepare(f.rootB, 0, 'request-idempotent-prepare', { ...DRAFT, name: 'session B' })
    assert.equal(otherSession.revision, 1)
    assert.equal(otherSession.sessionId, 'session-b')
    assert.notEqual(otherSession.digest, first.digest)
    assert.equal(f.ledger.listProjects().length, 0)
    assert.equal(f.subagents.calls.length, 0)
  } finally { await f.close() }
})

test('a draft updated while start awaits the live session must not start the stale snapshot', actual, async t => {
  const f = sessionFixture()
  try {
    const prepared = await f.prepare(f.rootA, 0, 'request-prepare-await')
    let releaseGate
    let enteredResolve
    const entered = new Promise(resolve => { enteredResolve = resolve })
    const gate = new Promise(resolve => { releaseGate = resolve })
    f.wd.ensure = async () => { enteredResolve(); await gate; return f.workspace }
    const startPromise = f.start(prepared, DRAFT.capabilities, 'request-await-stale')
    await entered
    f.wd.ensure = async () => f.workspace
    const updated = await f.prepare(f.rootA, prepared.revision, 'request-prepare-updated', { ...DRAFT, name: '更新后的会话团队' })
    releaseGate()
    const result = await startPromise.then(value => ({ value }), error => ({ error }))
    const team = f.ledger.getSessionTeam('session-a')
    t.diagnostic(JSON.stringify({ updatedRevision: updated.revision, startedOk: result.value?.ok, error: result.error?.code,
      projectName: team?.name, projects: f.ledger.listProjects().length }))
    assert.equal(result.error?.code, 'DRAFT_STALE')
    assert.equal(f.ledger.listProjects().length, 0, 'stale start must create no project or authorization')
    assert.equal(f.ledger.findStartOperationForSession('session-a'), null, 'stale start must not even reserve an operation')
    assert.equal(f.subagents.calls.length, 0)
    assert.equal((await f.getDraft(f.rootA)).revision, updated.revision)
    assert.equal((await f.start(updated, ['dispatch'], 'request-current-after-await')).ok, true)
    assert.equal(f.ledger.listProjects().length, 1)
  } finally { await f.close() }
})

test('starting without dispatch capability must not spawn the captain', actual, async t => {
  const f = sessionFixture()
  try {
    const prepared = await f.prepare(f.rootA, 0, 'request-prepare-nodispatch')
    const before = f.subagents.calls.filter(call => call.kind === 'start').length
    const result = await f.start(prepared, ['workspace_write'], 'request-start-nodispatch').then(value => ({ value }), error => ({ error }))
    const after = f.subagents.calls.filter(call => call.kind === 'start').length
    const team = f.ledger.getSessionTeam('session-a')
    t.diagnostic(JSON.stringify({ ok: result.value?.ok, error: result.error?.code, spawns: after - before,
      authorization: team ? f.ledger.getProject(team.id).authorization.capabilities : null }))
    assert.equal(result.error?.code, 'CAPABILITY_NOT_ALLOWED')
    assert.equal(after, before, 'a team without dispatch authorization must not spawn the captain')
    assert.equal(f.ledger.listProjects().length, 0, 'no project or authorization may be persisted')
    assert.equal(f.ledger.findStartOperationForSession('session-a'), null)
    const excess = await f.start(prepared, ['dispatch', 'github_push'], 'request-capability-excess').then(() => null, error => error)
    assert.equal(excess?.code, 'CAPABILITY_NOT_ALLOWED')
    assert.equal(f.ledger.listProjects().length, 0)
    const valid = await f.start(prepared, ['dispatch'], 'request-capability-subset')
    assert.equal(valid.ok, true)
    assert.deepEqual(f.ledger.getProject(valid.operation.projectId).authorization.capabilities, ['dispatch'])
    assert.equal(f.subagents.calls.filter(call => call.kind === 'start').length, before + 1)
  } finally { await f.close() }
})

// t45 additions: production control/ledger/scheduler/host + installed Cordis SDK.
// Only LLM/provider lifecycle endpoints are isolated; these are not model or UI E2E tests.
function act(f, projectId, actor, type, payload = {}) {
  return f.plugin.control.act(actor, { contractVersion: 1, projectId,
    expectedRevision: f.ledger.getProject(projectId).revision, requestId: randomUUID(), type, payload })
}
function asMember(member, attemptId = null) {
  return { kind: 'member', memberId: member.id, sessionId: member.sessionId, role: member.role, attemptId }
}
async function runningTeam(f) {
  const prepared = await f.prepare(f.rootA, 0, 'request-dynamic-draft')
  const started = await f.start(prepared, DRAFT.capabilities, 'request-dynamic-start')
  assert.equal(started.ok, true, JSON.stringify(started))
  const projectId = started.operation.projectId
  const captain = f.ledger.listMembers(projectId).find(member => member.role === 'captain')
  return { projectId, captain }
}
async function scale(f, projectId, captain, role, count = 1) {
  const result = await act(f, projectId, asMember(captain), 'team.scale', { role, count, reason: 'independent task demand' })
  assert.equal(result.ok, true, JSON.stringify(result))
  return result.result.members
}
function addTask(f, projectId, id, kind, dependencies = [], inScope = []) {
  return f.ledger.addTask({ projectId, expectedRevision: f.ledger.getProject(projectId).revision,
    id, requirementId: 'req-dynamic', title: id, kind, dependencies, inScope }).task
}
function addRequirement(f, projectId) {
  f.ledger.addRequirement({ projectId, expectedRevision: f.ledger.getProject(projectId).revision,
    id: 'req-dynamic', title: 'independent continuous lifecycle' })
}
function finish(f, projectId, taskId, member, attemptId, status) {
  return f.ledger.finishTask({ projectId, expectedRevision: f.ledger.getProject(projectId).revision,
    taskId, memberId: member.id, attemptId, status })
}

test('t45: final SQLite boundary rejects a draft changed after control recheck', actual, async t => {
  const f = sessionFixture()
  try {
    const original = await f.prepare(f.rootA, 0, 'request-final-original')
    const create = f.ledger.createProjectFromDraft.bind(f.ledger)
    f.ledger.createProjectFromDraft = input => {
      f.plugin.control.recordSessionDraft({ kind: 'session', sessionId: 'session-a' }, {
        expectedRevision: original.revision, requestId: 'request-final-mutated', workspace: f.workspace,
        draft: { ...DRAFT, goal: 'changed at final transaction boundary' },
      })
      return create(input)
    }
    const error = await f.start(original, ['dispatch'], 'request-final-start').then(() => null, error => error)
    assert.equal(error?.code, 'DRAFT_STALE')
    assert.equal(f.ledger.listProjects().length, 0)
    assert.equal(f.subagents.calls.length, 0)
    assert.equal(f.ledger.findStartOperationForSession('session-a').state, 'failed')
    assert.equal((await f.getDraft(f.rootA)).revision, 2)
    t.diagnostic('final transaction preserved rev2 and created zero projects/authorizations/activations')
  } finally { await f.close() }
})

test('t45: uncertain captain start is durable and never blindly spawns on retry', actual, async t => {
  const f = sessionFixture()
  try {
    const prepared = await f.prepare(f.rootA, 0, 'request-uncertain-prepare')
    let starts = 0
    f.subagents.startActivation = async () => { starts++; throw new Error('isolated provider uncertainty') }
    const result = await f.start(prepared, ['dispatch'], 'request-uncertain-start')
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'START_UNCERTAIN')
    assert.equal(f.ledger.listProjects().length, 1)
    assert.equal(f.ledger.findStartOperationForSession('session-a').state, 'uncertain')
    const retry = await f.start(prepared, ['dispatch'], 'request-uncertain-start')
    assert.equal(retry.duplicate, true)
    const other = await f.start(prepared, ['dispatch'], 'request-uncertain-second').then(() => null, error => error)
    assert.ok(['START_UNCERTAIN', 'SESSION_TEAM_EXISTS'].includes(other?.code))
    assert.equal(starts, 1)
    t.diagnostic(JSON.stringify({ durableState: retry.operation.state, duplicateOk: retry.ok, starts }))
  } finally { await f.close() }
})

test('t45: captain scales on demand, noncaptains cannot, and policy limits are upper bounds', actual, async t => {
  const f = sessionFixture()
  try {
    const { projectId, captain } = await runningTeam(f)
    assert.deepEqual(f.ledger.listMembers(projectId).map(member => member.role), ['captain'])
    const [engineer] = await scale(f, projectId, captain, 'engineer')
    assert.equal(engineer.continuous, true)
    assert.equal(f.ledger.listMembers(projectId).length, 2)
    for (const actor of [asMember(engineer), f.user]) {
      const denied = await act(f, projectId, actor, 'team.scale', { role: 'reviewer', count: 1, reason: 'not captain' })
      assert.equal(denied.ok, false)
      assert.equal(denied.error.code, 'FORBIDDEN')
    }
    await scale(f, projectId, captain, 'engineer', 3)
    const over = await act(f, projectId, asMember(captain), 'team.scale', { role: 'engineer', count: 1, reason: 'over policy' })
    assert.equal(over.error.code, 'TEAM_LIMIT_REACHED')
    assert.equal(f.ledger.listMembers(projectId).filter(member => member.role === 'engineer').length, 4)
    assert.equal(f.subagents.calls.filter(call => call.kind === 'start').length, 5)
    const policy = await act(f, projectId, asMember(captain), 'team.policy.get')
    assert.equal(policy.result.team.mode, 'adaptive')
    t.diagnostic('actual control/host: 1 initial captain -> 1 engineer -> 4 engineers; no fixed default roster')
  } finally { await f.close() }
})

test('t45: busy retirement stays pending on request, then actual host quiescence retires and fences writes', actual, async t => {
  const f = sessionFixture()
  try {
    const { projectId, captain } = await runningTeam(f)
    const [engineer] = await scale(f, projectId, captain, 'engineer')
    addRequirement(f, projectId)
    addTask(f, projectId, 'retire-work', 'implementation')
    const dispatched = await f.plugin.scheduler.dispatchTask({ projectId, taskId: 'retire-work', memberId: engineer.id })
    const old = f.ledger.getAttempt(projectId, dispatched.attemptId)
    const retired = await act(f, projectId, asMember(captain), 'team.retire', { memberId: engineer.id, reason: 'no remaining demand' })
    assert.equal(retired.ok, true, JSON.stringify(retired))
    assert.equal(retired.result.retirement.state, 'pending')
    assert.equal(f.ledger.getMember(projectId, engineer.id).retireState, 'pending')
    assert.equal(f.subagents.calls.filter(call => call.kind === 'interrupt').length, 1)
    const receipt = await f.plugin.host.awaitQuiescence({ sessionId: engineer.sessionId })
    assert.equal(f.plugin.host.verifyQuiescenceReceipt(receipt), true, 'receipt must be minted by the real adapter, never trusted:true by the test')
    await f.plugin.scheduler.tick({ projectId, eventId: 'after-quiescence' })
    const current = f.ledger.getMember(projectId, engineer.id)
    const leaseError = (() => { try { f.ledger.assertExecutionLease({ projectId, memberId: engineer.id, attemptId: old.id,
      sessionId: engineer.sessionId, runId: old.runId, generation: old.generation }); return null } catch (error) { return error.code } })()
    t.diagnostic(JSON.stringify({ requested: retired.result.retirement.state, afterReceipt: current.retireState,
      hostReceiptVerified: true, oldLeaseError: leaseError, attempts: f.ledger.listAttempts(projectId).length }))
    assert.equal(current.retireState, 'retired', 'verified host quiescence must settle retirement without test mutating the ledger')
    assert.ok(leaseError, 'old attempt must lose its write lease')
    assert.equal(f.ledger.listAttempts(projectId).length, 1, 'retirement preserves history')
  } finally { await f.close() }
})

test('t45: original engineer and reviewer continue the same requirement in distinct persistent sessions', actual, async t => {
  const f = sessionFixture()
  try {
    const { projectId, captain } = await runningTeam(f)
    const [engineer] = await scale(f, projectId, captain, 'engineer')
    const [reviewer] = await scale(f, projectId, captain, 'reviewer')
    assert.notEqual(engineer.sessionId, reviewer.sessionId)
    assert.equal(f.plugin.host.hasPersistentBinding(engineer.sessionId), true)
    assert.equal(f.plugin.host.hasPersistentBinding(reviewer.sessionId), true)
    addRequirement(f, projectId)
    const starts = f.subagents.calls.filter(call => call.kind === 'start').length
    const attempts = []
    for (const [id, kind, member, status] of [
      ['initial-impl', 'implementation', engineer, 'completed'],
      ['initial-review', 'review', reviewer, 'failed'],
      ['repair-impl', 'repair', engineer, 'completed'],
      ['repeat-review', 'review', reviewer, 'failed'],
    ]) {
      addTask(f, projectId, id, kind)
      const dispatched = await f.plugin.scheduler.dispatchTask({ projectId, taskId: id, memberId: member.id })
      const attempt = f.ledger.getAttempt(projectId, dispatched.attemptId)
      assert.equal(attempt.sessionId, member.sessionId)
      attempts.push(attempt)
      finish(f, projectId, id, member, attempt.id, status)
    }
    assert.equal(f.subagents.calls.filter(call => call.kind === 'start').length, starts, 'continuation must deliver, not recreate contexts')
    const deliveries = f.subagents.calls.filter(call => call.kind === 'send')
    assert.equal(deliveries.length, 4)
    assert.deepEqual(deliveries.map(call => call.args[1]), [engineer.sessionId, reviewer.sessionId, engineer.sessionId, reviewer.sessionId])
    assert.equal(new Set(attempts.map(attempt => attempt.id)).size, 4)
    assert.equal(f.ledger.listAttempts(projectId).length, 4)
    t.diagnostic('four real scheduler dispatches reuse original engineer/reviewer sessions; provider/model isolated')
  } finally { await f.close() }
})

test('t45: historical implementation session cannot submit an independent review after member replacement', actual, async t => {
  const f = sessionFixture()
  try {
    const { projectId, captain } = await runningTeam(f)
    const [engineer] = await scale(f, projectId, captain, 'engineer')
    const [reviewer] = await scale(f, projectId, captain, 'reviewer')
    addRequirement(f, projectId)
    addTask(f, projectId, 'historical-impl', 'implementation')
    const impl = await f.plugin.scheduler.dispatchTask({ projectId, taskId: 'historical-impl', memberId: engineer.id })
    finish(f, projectId, 'historical-impl', engineer, impl.attemptId, 'completed')
    // Simulate the same identity moving to a fresh session. The historical
    // implementation attempt still remembers the old one; it cannot be laundered.
    f.ledger.markMemberSession({ projectId, memberId: engineer.id, sessionId: 'replacement-engineer-session' })
    f.ledger.markMemberSession({ projectId, memberId: reviewer.id, sessionId: engineer.sessionId })
    addTask(f, projectId, 'historical-review', 'review', ['historical-impl'])
    const review = f.ledger.startTask({ projectId, expectedRevision: f.ledger.getProject(projectId).revision,
      taskId: 'historical-review', memberId: reviewer.id })
    assert.throws(() => f.plugin.acceptance.submitDraft(asMember({ ...reviewer, sessionId: engineer.sessionId }, review.attempt.id), {
      projectId, taskId: 'historical-review', snapshotId: 'unused-snapshot', criteria: [], findings: [],
    }), error => error.code === 'REVIEWER_NOT_INDEPENDENT')
    t.diagnostic('real acceptance rejects reuse of historical implementation session, before trusting any evidence')
  } finally { await f.close() }
})

test('t45: persistent scale survives the installed SDK serial agent-created initialization', actual, async t => {
  const f = sessionFixture({ serialChildren: true })
  try {
    const { projectId, captain } = await runningTeam(f)
    const result = await act(f, projectId, asMember(captain), 'team.scale', { role: 'engineer', count: 1, reason: 'SDK admission' })
    t.diagnostic(JSON.stringify({ ok: result.ok, error: result.error, initializationErrors: f.subagents.calls.filter(call => call.kind === 'initialization_error'), members: f.ledger.listMembers(projectId).map(member => ({ role: member.role, retireState: member.retireState })) }))
    assert.equal(result.ok, true, 'real child initialization must admit a persistent member before its first task: ' + JSON.stringify(result.error))
    assert.equal(f.ledger.listMembers(projectId).filter(member => member.role === 'engineer' && member.retireState !== 'retired').length, 1)
  } finally { await f.close() }
})

test('t47: production retirement keeps file locks until trusted drain, rejects forged/old-run receipts and settles once', actual, async t => {
  const f = sessionFixture()
  try {
    const { projectId, captain } = await runningTeam(f)
    const [engineer, spare] = await scale(f, projectId, captain, 'engineer', 2)
    addRequirement(f, projectId)
    addTask(f, projectId, 'locked-original', 'implementation', [], ['src/shared.js'])
    const dispatched = await f.plugin.scheduler.dispatchTask({ projectId, taskId: 'locked-original', memberId: engineer.id })
    const old = f.ledger.getAttempt(projectId, dispatched.attemptId)
    const retired = await act(f, projectId, asMember(captain), 'team.retire', { memberId: engineer.id, reason: 'test bounded stop' })
    assert.equal(retired.result.retirement.state, 'pending')
    assert.equal(f.ledger.getMember(projectId, engineer.id).retireState, 'pending')
    addTask(f, projectId, 'locked-contender', 'implementation', [], ['src/shared.js'])
    const lockState = () => f.ledger.explainDispatch({ projectId, taskId: 'locked-contender', memberId: spare.id })
    assert.equal(lockState().blocker.code, 'FILE_BUSY')
    assert.throws(() => f.ledger.confirmMemberRetired({ projectId, memberId: engineer.id, quiescenceReceipt: { trusted: true } }),
      error => error.code === 'EVIDENCE_UNTRUSTED')
    const oldRun = { kind: 'quiescence_receipt', projectId, memberId: engineer.id, sessionId: engineer.sessionId,
      attemptId: old.id, runId: 'previous-run', observedAt: Date.now() }
    assert.equal(f.plugin.host.verifyQuiescenceReceipt(oldRun), false)
    assert.throws(() => f.ledger.confirmMemberRetired({ projectId, memberId: engineer.id, quiescenceReceipt: oldRun }),
      error => error.code === 'STALE_ATTEMPT')
    let release, enter
    const gate = new Promise(resolve => { release = resolve })
    const entered = new Promise(resolve => { enter = resolve })
    f.subagents.drainChildren = async () => { enter(); await gate }
    const quiescing = f.plugin.host.awaitQuiescence({ sessionId: engineer.sessionId })
    await entered
    assert.equal(f.ledger.getMember(projectId, engineer.id).retireState, 'pending')
    assert.equal(lockState().blocker.code, 'FILE_BUSY', 'requested/draining cannot release resource locks')
    f.events.emit('subagent', { type: 'quiescent', projectId, memberId: engineer.id, sessionId: engineer.sessionId, trusted: true })
    await Promise.resolve()
    assert.equal(f.ledger.getMember(projectId, engineer.id).retireState, 'pending', 'untrusted event cannot settle retirement')
    release()
    const receipt = await quiescing
    assert.equal(f.plugin.host.verifyQuiescenceReceipt(receipt), true)
    assert.equal(f.plugin.host.verifyQuiescenceReceipt({ ...receipt }), false, 'serialized copies cannot gain host receipt provenance')
    assert.equal(f.ledger.getMember(projectId, engineer.id).retireState, 'retired')
    assert.equal(f.ledger.getAttempt(projectId, old.id).state, 'revoked')
    assert.equal(f.ledger.getTask(projectId, 'locked-original').state, 'pending')
    assert.equal(lockState().blocked, false)
    assert.throws(() => f.ledger.assertExecutionLease({ projectId, memberId: engineer.id, attemptId: old.id,
      sessionId: engineer.sessionId, runId: old.runId, generation: old.generation }), error => error.code === 'STALE_ATTEMPT')
    const repeated = await f.plugin.host.awaitQuiescence({ sessionId: engineer.sessionId })
    assert.equal(f.plugin.host.verifyQuiescenceReceipt(repeated), true)
    assert.equal(f.ledger.listAttempts(projectId).filter(attempt => attempt.memberId === engineer.id).length, 1,
      'replay cannot dispatch retired member; a live spare may legitimately resume the returned task')
    assert.equal(f.ledger.getAttempt(projectId, old.id).state, 'revoked')
    t.diagnostic('production stop/host drain/settlement: lock held until drain, then retired and old attempt revoked; replay retains history')
  } finally { await f.close() }
})

test('t47: late quiescence from a previous attempt cannot retire a newer same-session generation', actual, async t => {
  const f = sessionFixture()
  try {
    const { projectId, captain } = await runningTeam(f)
    const [engineer] = await scale(f, projectId, captain, 'engineer')
    addRequirement(f, projectId)
    addTask(f, projectId, 'previous-work', 'implementation')
    const previous = await f.plugin.scheduler.dispatchTask({ projectId, taskId: 'previous-work', memberId: engineer.id })
    let release, enter
    const gate = new Promise(resolve => { release = resolve })
    const entered = new Promise(resolve => { enter = resolve })
    f.subagents.drainChildren = async () => { enter(); await gate }
    const oldWait = f.plugin.host.awaitQuiescence({ sessionId: engineer.sessionId }).then(value => ({ value }), error => ({ error }))
    await entered
    finish(f, projectId, 'previous-work', engineer, previous.attemptId, 'completed')
    addTask(f, projectId, 'current-work', 'repair', [], ['src/current.js'])
    const current = await f.plugin.scheduler.dispatchTask({ projectId, taskId: 'current-work', memberId: engineer.id })
    const stopping = await act(f, projectId, asMember(captain), 'team.retire', { memberId: engineer.id, reason: 'current request' })
    assert.equal(stopping.result.retirement.state, 'pending')
    release()
    const result = await oldWait
    t.diagnostic(JSON.stringify({ previousAttempt: previous.attemptId, currentAttempt: current.attemptId,
      receiptAttempt: result.value?.attemptId, error: result.error?.code,
      memberState: f.ledger.getMember(projectId, engineer.id).retireState,
      currentAttemptState: f.ledger.getAttempt(projectId, current.attemptId).state }))
    assert.equal(result.error?.code, 'STALE_ATTEMPT', 'only the current attempt receipt can settle the current retirement')
    assert.equal(f.ledger.getMember(projectId, engineer.id).retireState, 'pending')
    assert.equal(f.ledger.getAttempt(projectId, current.attemptId).state, 'active')
    assert.equal(f.ledger.listAttempts(projectId).length, 2)
    addTask(f, projectId, 'current-contender', 'implementation', [], ['src/current.js'])
    assert.equal(f.ledger.explainDispatch({ projectId, taskId: 'current-contender' }).blocker.code, 'FILE_BUSY',
      'a stale receipt must leave current resources locked')
    const currentReceipt = await f.plugin.host.awaitQuiescence({ sessionId: engineer.sessionId })
    assert.equal(currentReceipt.attemptId, current.attemptId)
    assert.equal(f.plugin.host.verifyQuiescenceReceipt(currentReceipt), true)
    assert.equal(f.ledger.getMember(projectId, engineer.id).retireState, 'retired')
    assert.equal(f.ledger.getAttempt(projectId, current.attemptId).state, 'revoked')
    assert.equal(f.ledger.getAttempt(projectId, previous.attemptId).state, 'completed')
    assert.equal(f.ledger.explainDispatch({ projectId, taskId: 'current-contender' }).blocked, false)
    const repeatedReceipt = await f.plugin.host.awaitQuiescence({ sessionId: engineer.sessionId })
    assert.equal(f.plugin.host.verifyQuiescenceReceipt(repeatedReceipt), true)
    assert.equal(f.ledger.listAttempts(projectId).length, 2)
    t.diagnostic('attempt2: stale drain kept current pending/active and locked; current trusted receipt retired/revoked once and released resources')
  } finally { await f.close() }
})

test('t47: serial SDK engineer/reviewer perform idle-task-idle continuation with native guards within one live root', actual, async t => {
  const f = sessionFixture({ serialChildren: true })
  try {
    // Single-root positive case. A separate test below retains rootB and checks
    // owner selection; success here must not be reported as multi-root success.
    const list = f.agents.list
    f.agents.list = () => list().filter(agent => agent !== f.rootB)
    const { projectId, captain } = await runningTeam(f)
    const [engineer] = await scale(f, projectId, captain, 'engineer')
    const [reviewer] = await scale(f, projectId, captain, 'reviewer')
    assert.notEqual(engineer.sessionId, reviewer.sessionId)
    for (const member of [engineer, reviewer]) {
      assert.equal(f.ledger.getMember(projectId, member.id).currentAttemptId, null)
      const idleWrite = await f.nativeCall(f.agents.get(member.sessionId), 'write', { file_path: 'src/idle-probe.js', content: 'denied' })
      assert.equal(idleWrite.isError, true)
      assert.throws(() => f.plugin.acceptance.submitDraft(asMember(member), {
        projectId, taskId: 'not-started', snapshotId: 'no-snapshot', criteria: [], findings: [],
      }), error => ['FORBIDDEN', 'STALE_ATTEMPT', 'INVALID_INPUT'].includes(error.code), 'no attempt must be rejected before any review is accepted')
    }
    assert.equal(f.nativeCalls.filter(call => call.name === 'write').length, 0)
    assert.equal(f.subagents.calls.filter(call => call.kind === 'early_write').length, 3)
    assert.ok(f.subagents.calls.filter(call => call.kind === 'early_write').every(call => call.isError === true))
    addRequirement(f, projectId)
    const starts = f.subagents.calls.filter(call => call.kind === 'start').length
    const allAttempts = []
    for (const [id, kind, member, status] of [
      ['sdk-impl', 'implementation', engineer, 'completed'], ['sdk-review', 'review', reviewer, 'failed'],
      ['sdk-repair', 'repair', engineer, 'completed'], ['sdk-review-again', 'review', reviewer, 'failed'],
    ]) {
      const path = `src/${id}.js`
      addTask(f, projectId, id, kind, [], [path])
      const outcome = await f.plugin.scheduler.dispatchTask({ projectId, taskId: id, memberId: member.id }).then(value => ({ value }), error => ({ error }))
      t.diagnostic(JSON.stringify({ task: id, dispatchError: outcome.error?.code, message: outcome.error?.message }))
      assert.ok(outcome.value, 'SDK initialized persistent member must receive the task under its exact owning root: ' + outcome.error?.code)
      const attempt = f.ledger.getAttempt(projectId, outcome.value.attemptId)
      allAttempts.push(attempt)
      assert.equal(attempt.sessionId, member.sessionId)
      assert.equal(attempt.runId, f.ledger.getProject(projectId).runId)
      assert.ok(Number.isSafeInteger(attempt.generation))
      if (member.role === 'engineer') f.ledger.recordRestatement({ projectId, expectedRevision: f.ledger.getProject(projectId).revision,
        taskId: id, attemptId: attempt.id, implements: path, acceptance: 'native guard observation', excluded: 'other files' })
      const agent = f.agents.get(member.sessionId)
      const read = await f.nativeCall(agent, 'read', { file_path: path })
      assert.equal(read.isError, false, 'active exact lease must permit a legal read')
      const write = await f.nativeCall(agent, 'write', { file_path: path, content: 'bounded counter only' })
      assert.equal(write.isError, member.role !== 'engineer', 'reviewer remains read-only while engineer may write in scope')
      finish(f, projectId, id, member, attempt.id, status)
      assert.equal(f.ledger.getMember(projectId, member.id).currentAttemptId, null)
      const after = await f.nativeCall(agent, 'write', { file_path: path, content: 'after task denied' })
      assert.equal(after.isError, true)
      assert.throws(() => f.ledger.assertExecutionLease({ projectId, memberId: member.id, attemptId: attempt.id,
        sessionId: member.sessionId, runId: attempt.runId, generation: attempt.generation }), error => error.code === 'STALE_ATTEMPT')
    }
    assert.equal(f.subagents.calls.filter(call => call.kind === 'start').length, starts)
    const sends = f.subagents.calls.filter(call => call.kind === 'send')
    assert.equal(sends.length, 4)
    assert.ok(sends.every(call => call.args[0] === f.rootA), 'SDK sendMessage must use the exact owner root in this single-root case')
    assert.equal(new Set(allAttempts.map(attempt => attempt.id)).size, 4)
    assert.equal(f.nativeCalls.filter(call => call.name === 'write').length, 2)
  } finally { await f.close() }
})

test('t47: serial persistent task delivery selects its session owner when two root sessions are live', actual, async t => {
  const f = sessionFixture({ serialChildren: true })
  try {
    const { projectId, captain } = await runningTeam(f)
    const [engineer, idle] = await scale(f, projectId, captain, 'engineer', 2)
    addRequirement(f, projectId)
    addTask(f, projectId, 'sdk-two-roots', 'implementation')
    let underlyingError
    const deliver = f.plugin.host.deliver.bind(f.plugin.host)
    f.plugin.host.deliver = async input => {
      try { return await deliver(input) } catch (error) { underlyingError = error; throw error }
    }
    const dispatched = await f.plugin.scheduler.dispatchTask({ projectId, taskId: 'sdk-two-roots', memberId: engineer.id })
      .then(value => ({ value }), error => ({ error }))
    t.diagnostic(JSON.stringify({ dispatchError: dispatched.error?.code, underlyingError: underlyingError?.code,
      liveRoots: f.agents.list().filter(agent => agent.session.header.origin !== 'subagent').length,
      sends: f.subagents.calls.filter(call => call.kind === 'send').length }))
    assert.ok(dispatched.value, 'persistent task delivery must use project.sessionId instead of ambiguous global root discovery: ' + underlyingError?.code)
    assert.equal(f.subagents.calls.filter(call => call.kind === 'send').length, 1)
    assert.equal(f.subagents.calls.find(call => call.kind === 'send').args[0], f.rootA)
    assert.equal(f.subagents.calls.find(call => call.kind === 'send').args[1], engineer.sessionId)
    const idleRetirement = await act(f, projectId, asMember(captain), 'team.retire', { memberId: idle.id, reason: 'idle member not needed' })
    assert.equal(idleRetirement.ok, true, JSON.stringify(idleRetirement))
    assert.equal(idleRetirement.result.retirement.state, 'retired')
    assert.equal(f.ledger.getMember(projectId, idle.id).retireState, 'retired')
    assert.equal(f.ledger.getMember(projectId, idle.id).currentAttemptId, null)
    assert.equal(f.ledger.listAttempts(projectId).filter(attempt => attempt.memberId === idle.id).length, 0)
    const exactGet = f.agents.get
    f.agents.get = id => id === f.rootA.id ? undefined : exactGet(id)
    const absent = await f.plugin.host.deliver({ sessionId: engineer.sessionId, mode: 'queue', items: [{ body: 'owner absent must fail closed' }] })
      .then(() => null, error => error)
    assert.equal(absent?.code, 'PARENT_UNAVAILABLE')
    assert.equal(f.subagents.calls.filter(call => call.kind === 'send').length, 1, 'no fallback to still-live rootB')
    f.agents.get = exactGet
    t.diagnostic('attempt2: exact owner/child delivery succeeds with rootB live; idle retirement succeeds; missing owner refuses before any further send')
  } finally { await f.close() }
})

test('t51: actual Native write/edit/patch enforce dispatch-only, explicit grant and live-session revocation', actual, async t => {
  const f = sessionFixture({ serialChildren: true })
  try {
    const prepared = await f.prepare(f.rootA, 0, 'request-r1-draft')
    const started = await f.start(prepared, ['dispatch'], 'request-r1-dispatch-only')
    assert.equal(started.ok, true)
    const projectId = started.operation.projectId
    const captain = f.ledger.listMembers(projectId).find(member => member.role === 'captain')
    const [engineer] = await scale(f, projectId, captain, 'engineer')
    addRequirement(f, projectId)
    const path = 'src/authorization-counter.js'
    addTask(f, projectId, 'r1-native', 'implementation', [], [path])
    const dispatched = await f.plugin.scheduler.dispatchTask({ projectId, taskId: 'r1-native', memberId: engineer.id })
    f.ledger.recordRestatement({ projectId, expectedRevision: f.ledger.getProject(projectId).revision,
      taskId: 'r1-native', attemptId: dispatched.attemptId, implements: path, acceptance: 'native authorization counter', excluded: 'all other files' })
    const agent = f.agents.get(engineer.sessionId)
    const captainAgent = f.agents.get(captain.sessionId)
    const operations = [
      ['write', { file_path: path, content: 'counter only' }],
      ['edit', { file_path: path, old_string: 'old', new_string: 'new' }],
      ['apply_patch', { input: `*** Begin Patch\n*** Add File: ${path}\n+counter only\n*** End Patch` }],
    ]
    const bodies = () => f.nativeCalls.filter(call => ['write', 'edit', 'apply_patch'].includes(call.name)).length
    assert.deepEqual(f.ledger.getProject(projectId).authorization.capabilities, ['dispatch'])
    for (const [name, args] of operations) assert.equal((await f.nativeCall(agent, name, args)).isError, true, name + ' must refuse without workspace_write')
    assert.equal(bodies(), 0)
    // This is an explicit owner grant, not a fixture default or implicit fix.
    f.ledger.updateAuthorization(projectId, f.ledger.getProject(projectId).revision, {
      capabilities: ['dispatch', 'workspace_write'], sourceRef: { kind: 'user_command', id: 'independent-r1-grant' },
    })
    for (const [name, args] of operations) assert.equal((await f.nativeCall(agent, name, args)).isError, false, name + ' must execute under the explicit grant')
    assert.equal(bodies(), 3)
    assert.equal((await f.nativeCall(captainAgent, 'write', { file_path: path, content: 'denied captain' })).isError, true)
    assert.equal((await f.nativeCall(agent, 'write', { file_path: 'src/outside-scope.js', content: 'denied scope' })).isError, true)
    assert.equal((await f.nativeCall({ ...agent }, 'write', operations[0][1])).isError, true, 'same-id copy is not the live Agent')
    assert.equal(bodies(), 3)
    f.ledger.updateAuthorization(projectId, f.ledger.getProject(projectId).revision, {
      capabilities: ['dispatch'], sourceRef: { kind: 'user_command', id: 'independent-r1-revoke' },
    })
    for (const [name, args] of operations) assert.equal((await f.nativeCall(agent, name, args)).isError, true, name + ' must refuse immediately after revocation')
    assert.equal(bodies(), 3, 'same live Session cannot retain a cached authorization')
    assert.equal(f.agents.get(engineer.sessionId), agent)
    assert.equal(f.ledger.getMember(projectId, engineer.id).currentAttemptId, dispatched.attemptId)
    t.diagnostic('actual SDK/native body counts: dispatch-only 0 -> explicit owner grant 3 -> live-session revoke remains 3; counter bodies never write files')
  } finally { await f.close() }
})

test('t51: durable team start failure restores status through a fresh controller and remains reachable outside draft-only branch', actual, async t => {
  const f = sessionFixture()
  try {
    const prepared = await f.prepare(f.rootA, 0, 'request-r2-draft')
    f.subagents.startActivation = async () => { throw new Error('isolated captain failure') }
    const started = await f.start(prepared, ['dispatch'], 'request-r2-start')
    assert.equal(started.error.code, 'START_UNCERTAIN')
    const view = f.plugin.control.getSessionView(f.user, { sessionId: 'session-a' })
    const client = clientModule()
    const componentClient = clientModule({ createElement: element })
    let posts = 0
    const reopened = client.createSessionTeamController('session-a', {
      intervalFactory: () => 0, clearIntervalImpl() {},
      fetchImpl: async (_url, options) => { if (options.method !== 'GET') posts++; return response(view) },
    })
    await reopened.refresh()
    assert.equal(reopened.getState().startError, null, 'a reopened view has no ephemeral error state')
    const restored = client.describeSessionDraftSummary(reopened.getState().view, 'online', false)
    assert.equal(restored.hasTeam, true)
    assert.equal(client.shouldShowStartOperationStatus(restored, null), true)
    assert.equal(client.describeTeamStartState(restored, null).teamLabel, '开启待核对')
    assert.equal(client.describeTeamStartState(restored, null).errorCode, view.startOperation.errorCode)
    assert.equal((await reopened.startTeam()).ok, false)
    assert.equal(posts, 0, 'reopen/refresh/blocked start never replays an unknown operation')
    for (const state of ['uncertain', 'failed', 'starting']) {
      const changed = { ...view, startOperation: { ...view.startOperation, state, stage: 'captain', errorCode: state === 'starting' ? null : 'CAPTAIN_START_FAILED' } }
      const summary = client.describeSessionDraftSummary(changed, 'online', false)
      const truth = client.describeTeamStartState(summary, null)
      assert.equal(client.shouldShowStartOperationStatus(summary, null), true)
      assert.equal(truth.projectCreated, true)
      assert.equal(truth.authorized, true)
      assert.equal(truth.pending, true)
      assert.notEqual(truth.teamLabel, '团队已开启')
      const renderedStatus = renderText(componentClient.StartOperationStatus({
        summary, state: { startError: null }, onRefresh() {},
      }))
      assert.match(renderedStatus, /刷新服务端状态/u)
      assert.match(renderedStatus, state === 'starting' ? /启动中|开启进行中|队长启动中/u : /CAPTAIN_START_FAILED/u)
      assert.doesNotMatch(renderedStatus, /团队已开启/u)
    }
    const source = readFileSync(new URL('../src/client/bundle.js', import.meta.url), 'utf8')
    const panel = source.slice(source.indexOf('    function TeamPanelView(props)'), source.indexOf('    function TeamHeader(props)'))
    assert.ok(panel.includes('showStartOperationStatus'))
    assert.ok(panel.includes('h(StartOperationStatus, { summary: summary, state: state, onRefresh:'))
    assert.ok(panel.indexOf('activeStartStatus ? h(StartOperationStatus') < panel.indexOf("tab === 'stations'"),
      'the active start operation must stay ahead of every tab body')
    assert.ok(source.includes("state.connection === 'offline' && teamLabel === '团队已开启'"))
    reopened.dispose()
    t.diagnostic('real uncertain control view survives fresh pure controller; team branch exposes persistent start status, with no DOM or renderer')
  } finally { await f.close() }
})

// Pure controller/event units only. No DOM, renderer, screenshot or fake App.
function clientModule(react = {}) {
  let registration
  const sandbox = createContext({ window: { __ModuleLoader__: { load(value) { registration = value } } },
    setInterval, clearInterval, setTimeout, clearTimeout, console, URL, Date, Intl })
  runInContext(readFileSync(new URL('../src/client/bundle.js', import.meta.url), 'utf8'), sandbox)
  return registration.factory(name => { assert.equal(name, 'react'); return react })
}
// Component-tree helper only. It renders function components and static text,
// not a browser/DOM; used to prove the persistent status branch is reachable.
function element(type, props, ...children) {
  return { type, props: props || {}, children: children.flat(Infinity) }
}
function renderText(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(renderText).join('')
  if (node && typeof node === 'object' && node.children !== undefined) return renderText(node.children)
  return ''
}
function clientView(revision = 1) {
  return { contractVersion: 1, session: { id: 'session-a', workspace: 'fixture-workspace', workspaceSource: 'session_working_directory', live: true, workspaceDrift: false },
    draft: { contractVersion: 1, sessionId: 'session-a', revision, digest: 'a'.repeat(64), digestVersion: 1,
      workspace: 'fixture-workspace', workspaceSource: 'session_working_directory', draft: DRAFT, missing: [], createdAt: 1, updatedAt: 1 },
    team: null, startOperation: null }
}
function response(data) { return { ok: true, status: 200, json: async () => data } }

test('t45 client unit: late pre-start GET cannot overwrite newer start response, closing submits no stop', async () => {
  const module = clientModule()
  let reads = 0, posts = 0, releaseRead
  const view = clientView()
  const next = clientView(2)
  const controller = module.createSessionTeamController('session-a', {
    requestIdFactory: () => 'request-client-start', intervalFactory: () => 1, clearIntervalImpl() {},
    fetchImpl: async (url, options) => {
      if (options.method === 'GET') {
        reads++
        if (reads === 1) return response(view)
        return new Promise(resolve => { releaseRead = () => resolve(response(view)) })
      }
      assert.equal(url, '/api/autodev/session/start')
      posts++
      const payload = JSON.parse(options.body)
      assert.equal(payload.sessionId, 'session-a')
      assert.equal(payload.expectedDraftRevision, 1)
      assert.equal(payload.draftDigest, view.draft.digest)
      return response({ ok: true, operation: null, view: next })
    },
  })
  await controller.refresh()
  const late = controller.refresh()
  await Promise.resolve()
  assert.equal(typeof releaseRead, 'function')
  assert.equal((await controller.startTeam()).ok, true)
  releaseRead()
  await late
  assert.equal(controller.getState().view.draft.revision, 2)
  controller.start()
  controller.stop()
  controller.dispose()
  assert.equal(posts, 1)
})

test('t45 client unit: command completion before mount, after session switch, or unminted store cannot open another session', () => {
  const module = clientModule()
  const handlers = new Map(), injected = [], opens = []
  let mounted
  const ctx = {
    slots: { inject(name, callback) { injected.push(callback) }, register() { return () => {} } },
    effect(callback) { return callback() }, on(name, callback) { handlers.set(name, callback); return () => handlers.delete(name) },
    sidebarRightTabs: { register() { return () => {} } },
    sidebarRight: { mounted: { getSnapshot: () => mounted }, openTab(kind, options) { if (mounted === 'unminted') throw new Error('store unminted'); opens.push({ kind, options }) } },
  }
  module.apply(ctx)
  for (const inject of injected) inject(ctx)
  const complete = handlers.get('command/executed')
  assert.equal(typeof complete, 'function')
  complete('session-a', 'autodev', { kind: 'success' })
  mounted = 'session-b'
  complete('session-a', 'autodev', { kind: 'success' })
  assert.equal(opens.length, 0)
  mounted = 'unminted'
  assert.doesNotThrow(() => complete('unminted', 'autodev', { kind: 'success' }))
  mounted = 'session-a'
  complete('session-a', 'autodev', { kind: 'success' })
  assert.equal(opens.length, 1)
  assert.equal(opens[0].kind, 'autodev-team')
  assert.equal(opens[0].options.params.sessionId, 'session-a')
})
