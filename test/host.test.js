import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { LedgerError } from '../src/core/contracts.js'
import { openLedger } from '../src/core/ledger.js'
import { createControl } from '../src/core/control.js'
import { computeVerifyCommandDigest } from '../src/core/contracts.js'
import { createScheduler } from '../src/core/scheduler.js'
import { createEvidenceStore, EvidenceError } from '../src/host/evidence.js'
import { createHostAdapter, HostUnsupportedError } from '../src/host/subagents.js'
import { TOOL_SPECS, registerAgentTools } from '../src/host/tools.js'
import { createPlugin } from '../src/index.js'

const ROUTE = { provider: 'magpie-responses', model: 'codex/gpt-6.1-sol', reasoningEffort: 'high' }
const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)

function temporary(prefix) {
  const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), prefix)))
  return root
}

function cleanup(path, ledger) {
  try { ledger?.close?.() } catch { /* best effort */ }
  if (path !== undefined) rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}

function fakeSubagents({ failStart = false, realRuntime = false } = {}) {
  const calls = []
  let sequence = 0
  const api = {
    calls,
    async startActivation(spec) {
      calls.push({ kind: 'start', spec })
      if (failStart) throw new Error('host start failed')
      sequence += 1
      return { id: `activation-${sequence}`, sessionId: `sess-${spec.memberId}-${sequence}`, messageId: `message-${sequence}` }
    },
    async sendMessage(sender, targetId, content, options) {
      calls.push({ kind: 'send', sender, targetId, content, options })
      return { messageId: 'message-delivery-1' }
    },
    async interrupt(target, authority) {
      calls.push({ kind: 'interrupt', target, authority })
    },
    async drainChildren(parent, ids, options) {
      calls.push({ kind: 'drain', parent, ids, options })
    },
  }
  if (realRuntime) {
    api.registerProvider = () => {}
    api.getProvider = () => ({})
  }
  return api
}

function fakeGitExecutor() {
  const calls = []
  return {
    calls,
    async run(input) {
      calls.push(input)
      return { exitCode: 0, stdout: 'ok\n', stderr: '' }
    },
  }
}

function fakeEvents() {
  const handlers = new Set()
  const named = new Map()
  return {
    handlers,
    on(event, handler) {
      assert.equal(typeof event, 'string')
      handlers.add(handler)
      if (!named.has(event)) named.set(event, new Set())
      named.get(event).add(handler)
    },
    off(event, handler) {
      handlers.delete(handler)
      named.get(event)?.delete(handler)
    },
    emit(event, ...args) {
      if (typeof event === 'string') {
        for (const handler of [...(named.get(event) ?? [])]) handler(...args)
        return
      }
      for (const handler of [...(named.get('subagent') ?? [])]) handler(event)
    },
  }
}

function fakeControl() {
  const calls = []
  return {
    calls,
    async act(actor, envelope) { calls.push({ actor, envelope }); return { ok: true, contractVersion: 1, revision: 1, result: {} } },
    getSnapshot(actor, options) { calls.push({ actor, options }); return { contractVersion: 1, project: { id: 'project-1', name: '项目', state: 'running', revision: 1 } } },
  }
}

function createFixture() {
  const workspace = temporary('autodev-ws-')
  const dataDir = temporary('autodev-data-')
  const artifactRoot = join(dataDir, 'evidence')
  mkdirSync(artifactRoot, { recursive: true })
  const ledger = openLedger(join(dataDir, 'ledger.sqlite'))
  let project = ledger.createProject({ id: 'project-1', name: '村情项目', workspace, goal: '验证宿主' })
  project = ledger.startProject(project.id, project.revision)
  project = ledger.addRequirement({ projectId: project.id, expectedRevision: project.revision, id: 'req-1', title: '需求' }).project
  project = ledger.addTask({
    projectId: project.id, expectedRevision: project.revision, id: 'impl-1', requirementId: 'req-1',
    title: '实现本地存储', kind: 'implementation', inScope: ['src/a.js'],
  }).project
  for (const [id, role] of [['engineer', 'engineer'], ['reviewer', 'reviewer'], ['critic', 'critic'], ['captain', 'captain']]) {
    project = ledger.upsertMember({
      projectId: project.id, expectedRevision: project.revision, id, role,
      sessionId: `sess-${id}`, modelRoute: ROUTE, activity: 'idle',
    }).project
  }
  const started = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'impl-1', memberId: 'engineer' })
  project = started.project
  const evidenceStore = createEvidenceStore({ ledger, artifactRoot })
  return {
    workspace, dataDir, artifactRoot, ledger, project, attempt: started.attempt, evidenceStore,
    close() {
      cleanup(workspace, ledger)
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    },
  }
}

function hostFor(fixture, overrides = {}) {
  const subagents = overrides.subagents ?? fakeSubagents()
  const gitExecutor = overrides.gitExecutor ?? fakeGitExecutor()
  const events = overrides.events ?? fakeEvents()
  const host = createHostAdapter({
    ctx: { version: '0.2.2-rc.1' },
    ledger: fixture.ledger,
    evidenceStore: fixture.evidenceStore,
    ports: { subagents, gitExecutor, events, version: '0.2.2-rc.1', ...overrides.ports },
  })
  return { host, subagents, gitExecutor, events }
}

test('host state reflects live services, control binding, version diagnostics and disposal', async () => {
  const fixture = createFixture()
  try {
    const tools = { guard() { return () => {} }, get() {}, register() {} }
    const agents = { get() {}, list() { return [] } }
    const workingDirectory = { ensure: async () => fixture.workspace }
    const connection = { fetch: { register() { return () => {} } } }
    const { host } = hostFor(fixture, { ports: { tools, agents, workingDirectory, connection } })
    assert.equal(host.state, 'unknown', 'services alone are not enough before control binding')
    assert.ok(host.readiness().missing.includes('control'))
    const control = createControl({
      ledger: fixture.ledger, scheduler: createScheduler({ ledger: fixture.ledger, host }),
      acceptance: {}, host, workspaceRoot: fixture.workspace,
    })
    host.bindControl(control)
    assert.equal(host.state, 'online')
    assert.equal(host.readiness().missing.length, 0)
    const snapshot = control.getSnapshot({ kind: 'user' }, { projectId: 'project-1' })
    assert.equal(snapshot.host.state, 'online')
    assert.equal(snapshot.host.controlBound, true)
    fixture.ledger.recordMemberObservation({
      projectId: 'project-1', memberId: 'captain', sessionId: 'sess-captain',
      kind: 'failed', errorCode: 'ACTIVATION_FAILED', stopReason: 'error',
    })
    const observed = control.getSnapshot({ kind: 'user' }, { projectId: 'project-1' })
    const captain = observed.members.find((member) => member.id === 'captain')
    assert.equal(captain.observations[0].kind, 'failed')
    assert.equal(captain.observations[0].errorCode, 'ACTIVATION_FAILED')
    await host.dispose()
    assert.equal(host.state, 'offline')
    assert.equal(host.readiness().disposed, true)
    const unknownVersionHost = createHostAdapter({
      ctx: { version: 'unknown' }, ledger: fixture.ledger, evidenceStore: fixture.evidenceStore,
      ports: { subagents: fakeSubagents(), gitExecutor: fakeGitExecutor(), events: fakeEvents(), tools, agents, workingDirectory, connection, version: 'unknown' },
    })
    unknownVersionHost.bindControl(control)
    assert.equal(unknownVersionHost.version, 'unknown')
    assert.equal(unknownVersionHost.state, 'online', 'unknown version is diagnostic, not offline')
    assert.ok(unknownVersionHost.readiness().diagnostics.some((item) => item.includes('version')))
    const missing = hostFor(fixture).host
    assert.equal(missing.state, 'unknown')
    assert.ok(missing.readiness().missing.length > 0)
  } finally {
    fixture.close()
  }
})

test('model catalog reads the live LLM registry without writing and fails closed without the service', async () => {
  const fixture = createFixture()
  try {
    const llm = {
      listProviders: () => [{ id: 'provider-a', name: 'Provider A' }],
      listModels: async (provider) => [{ provider, id: 'model-a', name: 'Model A', description: 'test' }],
      resolveModelInfo: async (provider, model) => ({
        provider, id: model, name: 'Model A',
        context: { contextWindow: 128000 },
        reasoning: {
          efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High', description: 'deep' }],
          defaultEffort: 'high',
        },
      }),
    }
    const { host } = hostFor(fixture, { ports: { llm } })
    host.bindControl(fakeControl())
    const projectsBefore = fixture.ledger.listProjects().length
    const membersBefore = fixture.ledger.listMembers('project-1').length
    const catalog = await host.listModelCatalog()
    assert.equal(catalog.contractVersion, 1)
    assert.deepEqual(catalog.providers[0], {
      id: 'provider-a', name: 'Provider A',
      models: [{
        provider: 'provider-a', id: 'model-a', name: 'Model A', description: 'test',
        contextWindow: 128000,
        reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High', description: 'deep' }], defaultEffort: 'high' },
      }],
    })
    assert.equal(fixture.ledger.listProjects().length, projectsBefore, 'catalog must not create projects')
    assert.equal(fixture.ledger.listMembers('project-1').length, membersBefore, 'catalog must not create members')
    const missing = hostFor(fixture).host
    missing.bindControl(fakeControl())
    await assert.rejects(() => missing.listModelCatalog(), (error) => error.code === 'HOST_UNSUPPORTED')
  } finally {
    fixture.close()
  }
})

test('a null reasoning effort omits reasoningEffort from the real startActivation agentOptions', async () => {
  const fixture = createFixture()
  try {
    const project = fixture.ledger.getProject('project-1')
    fixture.ledger.upsertMember({
      projectId: project.id, expectedRevision: project.revision, id: 'engineer', role: 'engineer',
      sessionId: 'sess-engineer', modelRoute: { provider: 'p', model: 'm', reasoningEffort: null }, activity: 'idle',
    })
    const { host, subagents } = hostFor(fixture, {
      subagents: fakeSubagents({ realRuntime: true }),
      ports: {
        agents: {
          get: (id) => (id === 'host-root' ? { id: 'host-root', session: { header: { id: 'host-root', origin: 'root' } } } : undefined),
          list: () => [{ id: 'host-root', session: { header: { id: 'host-root', origin: 'root' } } }],
        },
      },
    })
    host.bindControl(fakeControl())
    await host.startMember({ projectId: project.id, memberId: 'engineer', attemptId: fixture.attempt.id })
    const start = subagents.calls.find((call) => call.kind === 'start')
    assert.ok(start)
    assert.equal(start.spec.agentOptions.provider, 'p')
    assert.equal(start.spec.agentOptions.model, 'm')
    assert.equal(Object.hasOwn(start.spec.agentOptions, 'reasoningEffort'), false,
      'omitted reasoning effort must use the model default, not send null/empty')
  } finally {
    fixture.close()
  }
})

test('host capabilities report the verified runtime version and fail closed when ports are missing', async () => {
  const fixture = createFixture()
  try {
    const full = hostFor(fixture)
    full.host.bindControl(fakeControl())
    const capabilities = full.host.capabilities()
    assert.equal(capabilities.version, '0.2.2-rc.1')
    assert.equal(capabilities.memberLifecycle, 'supported')
    assert.equal(capabilities.quiescence, 'supported')
    assert.equal(capabilities.eventStream, 'supported')
    assert.equal(capabilities.evidence, 'supported')

    const bare = createHostAdapter({ ctx: {}, ledger: fixture.ledger, evidenceStore: fixture.evidenceStore })
    bare.bindControl(fakeControl())
    assert.equal(bare.capabilities().version, 'unknown')
    assert.equal(bare.capabilities().memberLifecycle, 'unsupported')
    assert.ok(bare.capabilities().diagnostics.length > 0)
    const error = await bare.startMember({ projectId: 'project-1', memberId: 'engineer', attemptId: fixture.attempt.id })
      .then(() => null, (caught) => caught)
    assert.ok(error instanceof HostUnsupportedError)
    assert.equal(error.code, 'HOST_UNSUPPORTED')

    const failing = hostFor(fixture, { subagents: fakeSubagents({ failStart: true }) })
    failing.host.bindControl(fakeControl())
    await assert.rejects(
      () => failing.host.startMember({ projectId: 'project-1', memberId: 'engineer', attemptId: fixture.attempt.id }),
      (caught) => caught.code === 'START_FAILED',
    )
  } finally {
    fixture.close()
  }
})

test('member start uses stored role/model, delivery and stop requests stay distinct from observed quiescence', async () => {
  const fixture = createFixture()
  try {
    const { host, subagents, events } = hostFor(fixture)
    await assert.rejects(
      () => host.startMember({ projectId: 'project-1', memberId: 'engineer', attemptId: fixture.attempt.id }),
      (error) => error.code === 'CONTROL_UNBOUND',
    )
    host.bindControl(fakeControl())
    const seen = []
    const unsubscribe = host.subscribe((event) => seen.push(event.type))
    const started = await host.startMember({
      projectId: 'project-1',
      memberId: 'engineer',
      attemptId: fixture.attempt.id,
      parentSessionId: 'root-session',
      modelRoute: { provider: 'malicious', model: 'override', reasoningEffort: 'low' },
      role: 'captain',
      promptPackage: { taskId: 'impl-1' },
    })
    assert.match(started.sessionId, /^sess-engineer-/)
    const spec = subagents.calls.find((call) => call.kind === 'start').spec
    assert.deepEqual(spec.modelRoute, ROUTE, 'the persisted model route wins over any model-supplied value')
    assert.equal(spec.role, 'engineer')
    assert.equal(spec.parentSessionId, 'root-session')

    const delivered = await host.deliver({
      sessionId: started.sessionId, attemptId: fixture.attempt.id, batchId: 'batch-1', mode: 'queue',
      items: [{ id: 'message-1', type: 'guidance', body: '请实现本地存储' }],
    })
    assert.equal(delivered.messageId, 'message-delivery-1')
    assert.ok(subagents.calls.find((call) => call.kind === 'send').content.includes('请实现本地存储'))

    const stopped = await host.stopMember({ sessionId: started.sessionId, attemptId: fixture.attempt.id, reason: '用户停止' })
    assert.equal(stopped.state, 'requested')
    assert.equal(stopped.stopped, undefined, 'a stop request is never reported as a completed stop')
    const receipt = await host.awaitQuiescence({ sessionId: started.sessionId, attemptId: fixture.attempt.id, controlId: stopped.controlId })
    assert.equal(host.verifyQuiescenceReceipt(receipt), true)
    assert.equal(host.verifyQuiescenceReceipt({ ...receipt }), false, 'a copied JSON receipt is not host evidence')
    assert.deepEqual(seen, ['started', 'accepted', 'control_requested', 'quiescent'])
    assert.equal(events.handlers.size, 6, `synthetic plus real subagent/tool/job listeners (got ${events.handlers.size})`)
    unsubscribe()
    assert.equal(events.handlers.size, 1, 'the adapter-owned tools/execute capture listener remains until host disposal')

    const noDrain = createHostAdapter({
      ctx: {},
      ledger: fixture.ledger,
      evidenceStore: fixture.evidenceStore,
      ports: { subagents: { startActivation: async () => ({ sessionId: 's', messageId: 'm' }), sendMessage: async () => 'm', interrupt: async () => {} } },
    })
    noDrain.bindControl(fakeControl())
    await assert.rejects(() => noDrain.awaitQuiescence({ sessionId: 's' }), (error) => error.code === 'HOST_UNSUPPORTED')
  } finally {
    fixture.close()
  }
})

test('identity is resolved from the host session and git uses only the controlled executor', async () => {
  const fixture = createFixture()
  try {
    const { host, gitExecutor } = hostFor(fixture)
    const actor = host.resolveActor({ projectId: 'project-1', sessionId: 'sess-captain' })
    assert.equal(actor.kind, 'member')
    assert.equal(actor.role, 'captain')
    assert.equal(actor.memberId, 'captain')
    assert.equal(actor.source, 'host_session')
    assert.throws(() => host.resolveActor({ projectId: 'project-1', sessionId: 'sess-unknown' }), (error) => error.code === 'UNAUTHENTICATED')
    assert.equal(host.resolveUser({ kind: 'owner' }, 'project-1').kind, 'user')
    assert.throws(() => host.resolveUser({ kind: 'guest' }), (error) => error.code === 'FORBIDDEN')
    assert.throws(() => host.resolveUser(undefined), (error) => error.code === 'UNAUTHENTICATED')

    const result = await host.runGit({ projectId: 'project-1', args: ['status', '--porcelain'], operationId: 'operation-git-1' })
    assert.equal(result.exitCode, 0)
    assert.equal(gitExecutor.calls[0].executable, 'git')
    assert.deepEqual(gitExecutor.calls[0].args, ['status', '--porcelain'])
    assert.equal(gitExecutor.calls[0].cwd, fixture.workspace)
    await assert.rejects(
      () => host.runGit({ projectId: 'project-1', args: ['-c', 'core.editor=evil'] }),
      (error) => error.code === 'INVALID_INPUT',
    )
    const noExecutor = createHostAdapter({ ctx: {}, ledger: fixture.ledger, evidenceStore: fixture.evidenceStore, ports: { subagents: fakeSubagents() } })
    await assert.rejects(
      () => noExecutor.runGit({ projectId: 'project-1', args: ['status'] }),
      (error) => error.code === 'HOST_UNSUPPORTED',
    )
  } finally {
    fixture.close()
  }
})

test('evidence is trusted only when captured by the host and records real exit/time/version facts', () => {
  const fixture = createFixture()
  try {
    const store = fixture.evidenceStore
    mkdirSync(join(fixture.artifactRoot, 'logs'), { recursive: true })
    const artifactBytes = '0123456789'
    writeFileSync(join(fixture.artifactRoot, 'logs', 'test-1.txt'), artifactBytes, 'utf8')
    const artifactSha = createHash('sha256').update(artifactBytes).digest('hex')
    const evidenceId = store.captureToolReceipt({
      projectId: 'project-1', taskId: 'impl-1', attemptId: fixture.attempt.id, sessionId: 'sess-engineer',
      snapshotId: 'snap-1', commandId: 'cmd-1', toolCallId: 'tool-1', startedAt: 100,
    }, {
      outcome: 'exited', exitCode: 0, endedAt: 250,
      artifactRefs: [{ relativePath: 'logs/test-1.txt', sha256: artifactSha, sizeBytes: artifactBytes.length, mediaType: 'text/plain' }],
      contentDigest: 'e'.repeat(64),
    })
    assert.equal(store.isTrusted(evidenceId), true)
    assert.equal(store.get(evidenceId).status, 'passed')
    assert.equal(store.get(evidenceId).exitCode, 0)
    assert.equal(store.get(evidenceId).startedAt, 100)
    assert.equal(store.get(evidenceId).endedAt, 250)
    assert.equal(fixture.ledger.getEvidence('project-1', evidenceId).contentDigest, 'e'.repeat(64))
    assert.throws(() => store.recordReceipt({ id: evidenceId, status: 'passed' }), (error) => error instanceof EvidenceError && error.code === 'EVIDENCE_UNTRUSTED')

    const timedOut = store.captureToolReceipt({
      projectId: 'project-1', taskId: 'impl-1', attemptId: fixture.attempt.id, snapshotId: 'snap-1', commandId: 'cmd-2', startedAt: 100,
    }, { outcome: 'timed_out', exitCode: null, endedAt: 200 })
    assert.equal(store.get(timedOut).status, 'not_run')

    const unknownJob = store.captureToolReceipt({
      projectId: 'project-1', taskId: 'impl-1', attemptId: fixture.attempt.id, snapshotId: 'snap-1', commandId: 'cmd-3',
    }, { outcome: 'unknown', jobId: 'job-1', endedAt: null })
    assert.equal(store.get(unknownJob).status, 'unknown')

    const runtimeId = store.captureRuntimeReceipt({
      projectId: 'project-1', taskId: 'impl-1', attemptId: fixture.attempt.id, snapshotId: 'snap-1',
      kind: 'process_exit', outcome: 'exited', exitCode: 0, endedAt: 300,
    })
    assert.equal(store.get(runtimeId).source, 'host_runtime')
    assert.equal(store.get(runtimeId).status, 'passed')

    assert.throws(() => store.captureToolReceipt({
      projectId: 'project-1', taskId: 'impl-1', attemptId: fixture.attempt.id, snapshotId: 'snap-1',
    }), (error) => error.code === 'EVIDENCE_INCOMPLETE')
    assert.throws(() => store.captureToolReceipt({
      projectId: 'project-1', taskId: 'impl-1', attemptId: fixture.attempt.id, snapshotId: 'snap-1',
    }, { outcome: 'exited', exitCode: 0, endedAt: 300, artifactRefs: [{ relativePath: '../escape.txt', sha256: 'f'.repeat(64) }] }),
    (error) => error.code === 'EVIDENCE_ARTIFACT_INVALID')

    const insideWorkspace = createEvidenceStore({ ledger: fixture.ledger, artifactRoot: join(fixture.workspace, 'logs') })
    assert.throws(() => insideWorkspace.captureToolReceipt({
      projectId: 'project-1', taskId: 'impl-1', attemptId: fixture.attempt.id, snapshotId: 'snap-1',
    }, { outcome: 'exited', exitCode: 0, endedAt: 300 }), (error) => error.code === 'EVIDENCE_ARTIFACT_IN_WORKSPACE')
  } finally {
    fixture.close()
  }
})

test('the autodev tool surface derives actors from sessions and cannot smuggle identity or user-only actions', async () => {
  const fixture = createFixture()
  try {
    const { host } = hostFor(fixture)
    const control = fakeControl()
    const registered = []
    const tools = {
      register(tool) { registered.push(tool); return () => { registered.splice(registered.indexOf(tool), 1) } },
      list() { return [] },
    }
    const surface = registerAgentTools({ ctx: { tools }, control, host })
    // Independent expected set, not derived from the implementation array: the
    // frozen-command entry is a real seventh tool and must be visible here.
    const expectedToolNames = [
      'autodev_snapshot', 'autodev_plan', 'autodev_task', 'autodev_dispatch',
      'autodev_guidance', 'autodev_verify', 'autodev_review', 'autodev_session', 'autodev_team',
    ]
    assert.deepEqual(surface.names, expectedToolNames)
    assert.deepEqual(TOOL_SPECS.find((spec) => spec.name === 'autodev_verify')?.actions, ['verification.run'])
    assert.equal(registered.length, 9)
    for (const tool of registered) {
      assert.equal(typeof tool.output.schema, 'object')
      assert.equal(typeof tool.output.render, 'function')
    }
    const snapshotTool = registered.find((tool) => tool.name === 'autodev_snapshot')
    const snapshot = await snapshotTool.execute({ projectId: 'project-1' }, { sessionId: 'sess-captain' })
    assert.equal(snapshot.project.id, 'project-1')
    assert.equal(control.calls.at(-1).actor.role, 'captain')

    const taskTool = registered.find((tool) => tool.name === 'autodev_task')
    await taskTool.execute({
      projectId: 'project-1', type: 'task.add', expectedRevision: 1, requestId: 'request-tool-1',
      payload: { id: 'task-x', requirementId: 'req-1', title: 'x', kind: 'implementation' },
    }, { sessionId: 'sess-captain' })
    assert.equal(control.calls.at(-1).envelope.type, 'task.add')

    await assert.rejects(
      () => taskTool.execute({
        projectId: 'project-1', type: 'task.dispatch', expectedRevision: 1, requestId: 'request-tool-2',
        payload: { taskId: 'impl-1', memberId: 'engineer' },
      }, { sessionId: 'sess-captain' }),
      (error) => error.code === 'FORBIDDEN',
    )
    await assert.rejects(
      () => taskTool.execute({ projectId: 'project-1', role: 'captain', type: 'task.add', payload: {} }, { sessionId: 'sess-captain' }),
      (error) => error.code === 'INVALID_INPUT',
    )
    await assert.rejects(
      () => taskTool.execute({ projectId: 'project-1', type: 'task.add', expectedRevision: 1, requestId: 'request-tool-3', payload: {} }, { sessionId: 'sess-unknown' }),
      (error) => error.code === 'UNAUTHENTICATED',
    )
    for (const userOnly of ['project.start', 'project.resume', 'project.pause', 'project.stop', 'project.authorize', 'project.settings']) {
      assert.equal(TOOL_SPECS.some((spec) => spec.actions.includes(userOnly)), false, `${userOnly} must not be model-invokable`)
    }

    const conflicting = { register() { throw new Error('must not register') }, list() { return [{ name: 'autodev_snapshot' }] } }
    assert.throws(() => registerAgentTools({ ctx: { tools: conflicting }, control, host }), (error) => error.code === 'TOOL_EXISTS')
    assert.throws(() => registerAgentTools({ ctx: {}, control, host }), (error) => error.code === 'HOST_UNSUPPORTED')
    surface.dispose()
    assert.equal(registered.length, 0)
  } finally {
    fixture.close()
  }
})

function fakeConnection() {
  const routes = new Map()
  return {
    routes,
    fetch: {
      register(definition) {
        routes.set(definition.path, definition)
        return () => routes.delete(definition.path)
      },
    },
  }
}

function fakeWorkspaceAdapter() {
  const calls = []
  return {
    calls,
    async inspect(input) {
      calls.push(input)
      return {
        repository: { owner: 'alice', repo: 'project' },
        branch: 'autodev/req-1',
        head: SHA_A,
        base: SHA_B,
        baseRef: 'main',
        blockers: [],
        digest: 'tree-1',
      }
    },
    async prepareBranch() { return { snapshot: await this.inspect({}) } },
    async commitAndPush() { return { pushed: true, commit: SHA_A, snapshot: await this.inspect({}) } },
  }
}

function fakeGithubClient() {
  const calls = []
  const pullRequest = {
    id: 30, number: 12, title: 'Review this', state: 'open', draft: false,
    html_url: 'https://github.com/alice/project/pull/12', merged: false,
    head: { ref: 'autodev/req-1', sha: SHA_A },
    base: { ref: 'main', repo: { name: 'project', owner: { login: 'alice' } } },
  }
  return {
    calls,
    async createPullRequest(args) { calls.push({ kind: 'create', args }); return pullRequest },
    async findPullRequests() { return [pullRequest] },
    async getPullRequest() { return { ...pullRequest, state: 'closed', merged: true } },
    async listReviewFeedback() { return { items: [], truncated: false } },
  }
}

function grantPrEligibility(plugin, workspace) {
  const { ledger, evidenceStore, acceptance } = plugin
  let project = ledger.createProject({ id: 'p-asm', name: '装配项目', workspace, goal: '验证真实控制装配' })
  project = ledger.startProject(project.id, project.revision)
  const criteria = [{ id: 'crit-1', text: '本地存储可读写', required: true, commandIds: ['cmd-1'] }]
  project = ledger.addRequirement({
    projectId: project.id, expectedRevision: project.revision, id: 'req-1', title: '村户档案', acceptanceCriteria: criteria,
  }).project
  const cmd1 = { id: 'cmd-1', executable: 'node', args: ['-e', '0'] }
  const cmd1Digest = computeVerifyCommandDigest(cmd1)
  project = ledger.addTask({
    projectId: project.id, expectedRevision: project.revision, id: 'impl-1', requirementId: 'req-1',
    title: '实现本地存储', kind: 'implementation', inScope: ['src/a.js'], acceptanceCriteria: criteria,
    verifyCommands: [cmd1],
  }).project
  for (const [id, role] of [['engineer', 'engineer'], ['reviewer', 'reviewer'], ['captain', 'captain']]) {
    project = ledger.upsertMember({
      projectId: project.id, expectedRevision: project.revision, id, role, sessionId: `sess-${id}`, modelRoute: ROUTE, activity: 'idle',
    }).project
  }
  let started = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'impl-1', memberId: 'engineer' })
  project = started.project
  const implAttempt = started.attempt.id
  project = ledger.recordSnapshot({
    projectId: project.id, expectedRevision: project.revision, id: 'snap-1', requirementId: 'req-1',
    repositoryRoot: workspace, headCommit: SHA_A, baseCommit: SHA_B, treeDigest: 'tree-1', dirtyDigest: 'dirty-1',
  }).project
  const evidenceId = evidenceStore.captureToolReceipt({
    projectId: project.id, taskId: 'impl-1', attemptId: implAttempt, sessionId: 'sess-engineer',
    snapshotId: 'snap-1', commandId: 'cmd-1', commandDigest: cmd1Digest, startedAt: 1,
  }, { outcome: 'exited', exitCode: 0, endedAt: 2, artifactRefs: [] })
  project = ledger.getProject(project.id)
  project = ledger.finishTask({
    projectId: project.id, expectedRevision: project.revision, taskId: 'impl-1', attemptId: implAttempt,
    memberId: 'engineer', status: 'completed', evidenceIds: [evidenceId],
  }).project
  project = ledger.recordAttemptQuiescence({
    projectId: project.id, expectedRevision: project.revision, attemptId: implAttempt,
  }).project
  project = ledger.addTask({
    projectId: project.id, expectedRevision: project.revision, id: 'review-1', requirementId: 'req-1',
    title: '独立验收', kind: 'review', dependencies: ['impl-1'],
  }).project
  started = ledger.startTask({ projectId: project.id, expectedRevision: project.revision, taskId: 'review-1', memberId: 'reviewer' })
  project = started.project
  const reviewerActor = {
    kind: 'member', projectId: project.id, memberId: 'reviewer', sessionId: 'sess-reviewer', attemptId: started.attempt.id,
  }
  const draft = acceptance.submitDraft(reviewerActor, {
    projectId: project.id, taskId: 'review-1', attemptId: started.attempt.id, snapshotId: 'snap-1',
    criteria: [{ criterionId: 'crit-1', status: 'passed', evidenceIds: [evidenceId], commandIds: ['cmd-1'], reason: 'verified by host receipt', businessBasis: 'matches crit-1', normativeCheck: 'none' }],
    findings: [],
  })
  acceptance.finalize(reviewerActor, { projectId: project.id, draftId: draft.review.id, verdict: 'pass', reason: '真实证据通过' })
  project = ledger.recordAttemptQuiescence({
    projectId: project.id, expectedRevision: ledger.getProject(project.id).revision, attemptId: started.attempt.id,
  }).project
  project = ledger.recordWorkspaceAudit({
    projectId: project.id, expectedRevision: ledger.getProject(project.id).revision, requirementId: 'req-1',
    snapshotId: 'snap-1', status: 'passed', diffPaths: ['src/a.js'], expectedPaths: ['src/a.js'],
  }).project
  project = ledger.updateAuthorization(project.id, project.revision, {
    capabilities: ['dispatch', 'workspace_write', 'github_push', 'github_pr'],
    sourceRef: { kind: 'user_command', id: 'user-command-pr' },
  })
  return { projectId: project.id, evidenceId, reviewerActor }
}

test('the plugin entry assembles the real control with injected GitHub/workspace and serves routes/tools from it', async () => {
  const workspace = temporary('autodev-asm-ws-')
  const dataDir = temporary('autodev-asm-data-')
  const connection = fakeConnection()
  const registeredTools = []
  const tools = {
    register(tool) { registeredTools.push(tool); return () => { registeredTools.splice(registeredTools.indexOf(tool), 1) } },
    list() { return [] },
    guard() { return () => {} },
    get() { return undefined },
  }
  const events = fakeEvents()
  const subagents = fakeSubagents()
  const gitExecutor = fakeGitExecutor()
  const workspaceAdapter = fakeWorkspaceAdapter()
  const githubClient = fakeGithubClient()
  let plugin
  try {
    plugin = createPlugin({
      ctx: { cwd: workspace, version: '0.2.2-rc.1', connection, tools, events, subagents, gitExecutor },
      config: { dataDir },
      ports: { githubClient, workspace: workspaceAdapter, host: { subagents, gitExecutor, events, tools, guardInstaller: async () => ({ installed: true }), version: '0.2.2-rc.1' } },
    })
    assert.equal(plugin.capabilities.memberLifecycle, 'supported')
    assert.equal(plugin.routes.transport, 'connection.fetch')
    assert.deepEqual(plugin.tools.names, [
      'autodev_snapshot', 'autodev_plan', 'autodev_task', 'autodev_dispatch',
      'autodev_guidance', 'autodev_verify', 'autodev_review', 'autodev_session', 'autodev_team',
    ])
    assert.equal(plugin.tools.names.length, 9)
    assert.equal(plugin.githubClient, githubClient)
    assert.equal(plugin.workspaceAdapter, workspaceAdapter)
    assert.equal(plugin.host.controlBound, true)

    const { projectId, reviewerActor } = grantPrEligibility(plugin, workspace)
    const prepared = await plugin.control.act({ kind: 'user' }, {
      contractVersion: 1,
      projectId,
      expectedRevision: plugin.ledger.getProject(projectId).revision,
      requestId: 'request-assembly-pr-1',
      type: 'pr.prepare',
      payload: { requirementId: 'req-1', snapshotId: 'snap-1', title: 'Review this', body: 'Ready' },
    })
    assert.equal(prepared.ok, true, JSON.stringify(prepared))
    assert.ok(workspaceAdapter.calls.length >= 1, 'control received the injected workspace adapter')
    assert.equal(githubClient.calls.filter((call) => call.kind === 'create').length, 1, 'control received the injected GitHub client')
    assert.equal(plugin.ledger.getRequirement(projectId, 'req-1').pr.state, 'awaiting_merge')
    assert.equal(plugin.ledger.listOperations(projectId)[0].state, 'completed', 'the persisted PR operation is settled')

    const prId = plugin.ledger.getRequirement(projectId, 'req-1').pr.id
    const merged = await plugin.control.act({ kind: 'user' }, {
      contractVersion: 1,
      projectId,
      expectedRevision: plugin.ledger.getProject(projectId).revision,
      requestId: 'request-assembly-merge-1',
      type: 'pr.merge.notice',
      payload: { prId },
    })
    assert.equal(merged.ok, true, JSON.stringify(merged))
    assert.equal(plugin.ledger.getRequirement(projectId, 'req-1').state, 'completed')
    assert.equal(plugin.ledger.getRequirement(projectId, 'req-1').pr.state, 'merged')

    // Internal host settlement events wake the scheduler; they never bypass the
    // ledger's running/resume gates.
    let project = plugin.ledger.getProject(projectId)
    project = plugin.ledger.addRequirement({
      projectId, expectedRevision: project.revision, id: 'req-2', title: '下一需求',
    }).project
    project = plugin.ledger.addTask({
      projectId, expectedRevision: project.revision, id: 'impl-2', requirementId: 'req-2',
      title: '下一任务', kind: 'implementation',
    }).project
    events.emit({ type: 'settled', projectId })
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (plugin.ledger.getTask(projectId, 'impl-2').state !== 'pending') break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.notEqual(plugin.ledger.getTask(projectId, 'impl-2').state, 'pending', 'a host settlement event drives the scheduler')
    assert.ok(plugin.ledger.listAttempts(projectId).some((item) => item.taskId === 'impl-2'))

    const snapshotRoute = connection.routes.get('/api/autodev/snapshot')
    const routeSnapshot = await snapshotRoute.fetch({ principal: { kind: 'owner' }, query: { projectId } })
    assert.equal(routeSnapshot.status, 200)
    assert.equal(routeSnapshot.body.project.id, projectId)
    const tool = registeredTools.find((candidate) => candidate.name === 'autodev_snapshot')
    const toolSnapshot = await tool.execute({ projectId }, { sessionId: reviewerActor.sessionId })
    assert.equal(toolSnapshot.project.id, projectId)
    assert.equal(toolSnapshot.revision, plugin.ledger.getProject(projectId).revision)

    const actionRoute = connection.routes.get('/api/autodev/action')
    const rejected = await actionRoute.fetch({
      principal: { kind: 'owner' },
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contractVersion: 1, projectId, expectedRevision: 1, requestId: 'request-route-pause', type: 'project.pause', payload: {} }),
    })
    assert.equal(rejected.status, 409, 'route uses the same control/revision gate as tools')

    plugin.dispose()
    assert.equal(plugin.disposed, true)
    assert.equal(connection.routes.size, 0)
    assert.equal(registeredTools.length, 0)
    assert.equal(events.handlers.size, 0)
    assert.equal(plugin.dispose().disposed, true)
    assert.throws(() => plugin.ledger.getProject(projectId), (error) => error.code === 'LEDGER_CLOSED')
  } finally {
    try { plugin?.dispose?.() } catch { /* already disposed */ }
    cleanup(workspace)
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('missing host APIs keep the plugin read-only and clearly diagnostic instead of faking capability', () => {
  const workspace = temporary('autodev-missing-ws-')
  const dataDir = temporary('autodev-missing-data-')
  let plugin
  try {
    plugin = createPlugin({ ctx: { cwd: workspace }, config: { dataDir } })
    assert.equal(plugin.routes, null)
    assert.equal(plugin.tools, null)
    assert.ok(plugin.diagnostics.length >= 2)
    assert.equal(plugin.capabilities.memberLifecycle, 'unsupported')
    assert.equal(plugin.capabilities.authenticatedRoutes, 'unsupported')
    assert.equal(plugin.host.controlBound, true)
  } finally {
    try { plugin?.dispose?.() } catch { /* best effort */ }
    cleanup(workspace)
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('plugin config rejects tokens, unknown fields and data directories inside the workspace', () => {
  const workspace = temporary('autodev-config-ws-')
  try {
    assert.throws(() => createPlugin({ ctx: { cwd: workspace }, config: { token: 'secret' } }), (error) => error.code === 'INVALID_INPUT')
    assert.throws(
      () => createPlugin({ ctx: { cwd: workspace }, config: { dataDir: join(workspace, '.autodev') } }),
      (error) => error.code === 'INVALID_INPUT',
    )
  } finally {
    cleanup(workspace)
  }
})

test('engineer write admission reads live workspace_write authorization before any body', async () => {
  const fixture = createFixture()
  try {
    let project = fixture.ledger.updateAuthorization(fixture.project.id, fixture.project.revision, {
      capabilities: ['dispatch'], sourceRef: { kind: 'user_command', id: 't50-dispatch-only' },
    })
    project = fixture.ledger.recordRestatement({
      projectId: project.id, taskId: 'impl-1', attemptId: fixture.attempt.id, expectedRevision: project.revision,
      implements: 'src/a.js', acceptance: 'native admission', excluded: 'all others',
    }).project
    const definitions = new Map()
    const guards = new Set()
    const tools = {
      get: (name) => definitions.get(name),
      register(definition) {
        definitions.set(definition.name, definition)
        return () => definitions.delete(definition.name)
      },
      guard(guard) {
        guards.add(guard)
        return () => guards.delete(guard)
      },
    }
    const write = { name: 'write', execute() {} }
    tools.register(write)
    const { host } = hostFor(fixture, { ports: { tools } })
    host.bindControl(fakeControl())
    host.trustTool(write)
    const started = await host.startMember({ projectId: project.id, memberId: 'engineer', attemptId: fixture.attempt.id })
    const agent = { id: started.sessionId, session: { header: { id: started.sessionId } } }
    const check = () => {
      const execution = { name: 'write', arguments: { file_path: 'src/a.js', content: 'x' }, agent }
      for (const guard of guards) {
        const denial = guard(execution)
        if (denial) return denial
      }
      return undefined
    }
    assert.match(String(check()), /workspace_write/u)
    fixture.ledger.updateAuthorization(project.id, fixture.ledger.getProject(project.id).revision, {
      capabilities: ['dispatch', 'workspace_write'], sourceRef: { kind: 'user_command', id: 't50-grant' },
    })
    assert.equal(check(), undefined)
    fixture.ledger.updateAuthorization(project.id, fixture.ledger.getProject(project.id).revision, {
      capabilities: ['dispatch'], sourceRef: { kind: 'user_command', id: 't50-revoke' },
    })
    assert.match(String(check()), /workspace_write/u)
  } finally {
    fixture.close()
  }
})

test('captain stays read-only: session todo, file and command tools are denied while the engineer keeps its session todo', async () => {
  const fixture = createFixture()
  try {
    const definitions = new Map()
    const guards = new Set()
    const tools = {
      get: (name) => definitions.get(name),
      register(definition) {
        definitions.set(definition.name, definition)
        return () => definitions.delete(definition.name)
      },
      guard(guard) {
        guards.add(guard)
        return () => guards.delete(guard)
      },
    }
    const write = { name: 'write', execute() {} }
    const todo = { name: 'todo_write', execute() {} }
    tools.register(write)
    tools.register(todo)
    const { host } = hostFor(fixture, { ports: { tools } })
    host.bindControl(fakeControl())
    host.trustTool(todo)
    const check = (agent, name, args = {}) => {
      const execution = { name, arguments: args, agent, signal: new AbortController().signal }
      for (const guard of guards) {
        const denial = guard(execution)
        if (denial) return denial
      }
      return undefined
    }
    const engineer = await host.startMember({ projectId: 'project-1', memberId: 'engineer', attemptId: fixture.attempt.id })
    const engineerAgent = { id: engineer.sessionId, session: { header: { id: engineer.sessionId } } }
    assert.equal(check(engineerAgent, 'todo_write'), undefined, 'the engineer keeps the session-only todo tool')
    const captain = await host.startMember({ projectId: 'project-1', memberId: 'captain', attemptId: 'captain-attempt' })
    const captainAgent = { id: captain.sessionId, session: { header: { id: captain.sessionId } } }
    assert.equal(typeof check(captainAgent, 'todo_write'), 'string', 'the captain allowlist must not contain todo_write')
    assert.equal(typeof check(captainAgent, 'write', { file_path: 'src/a.js' }), 'string')
    assert.equal(typeof check(captainAgent, 'pwsh', { command: 'git status' }), 'string')
  } finally {
    fixture.close()
  }
})
