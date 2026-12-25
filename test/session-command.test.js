import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'

import { openLedger } from '../src/core/ledger.js'
import { createControl } from '../src/core/control.js'
import { createScheduler } from '../src/core/scheduler.js'
import { createHostAdapter } from '../src/host/subagents.js'
import { TOOL_SPECS, toolFor } from '../src/host/tools.js'
import { createPlugin } from '../src/index.js'
import { temporaryWorkspace, draftInput } from './helpers/session-team-fixture.js'

function commandFixture() {
  const workspace = temporaryWorkspace()
  const ledger = openLedger(':memory:')
  const root = { id: 's1', session: { header: { id: 's1' } } }
  const child = { id: 's2', session: { header: { id: 's2', origin: 'subagent', parentSession: 's1' } } }
  const agents = { get: (id) => (id === 's1' ? root : id === 's2' ? child : undefined), list: () => [root, child] }
  const workingDirectory = { get: () => workspace, ensure: async () => workspace }
  const host = createHostAdapter({
    ctx: { version: '0.2.2-rc.5' },
    ledger,
    evidenceStore: null,
    ports: { agents, workingDirectory, subagents: { startActivation: async () => ({}), sendMessage: async () => 'm1', interrupt: async () => {} } },
  })
  const control = createControl({ ledger, scheduler: createScheduler({ ledger, host }), acceptance: {}, host, workspaceRoot: workspace })
  host.bindControl(control)
  return {
    workspace,
    ledger,
    root,
    child,
    host,
    control,
    close() { ledger.close() },
  }
}

test('only the exact root Agent can prepare; a subagent or stale duplicate is rejected', async () => {
  const f = commandFixture()
  try {
    assert.equal(f.host.resolveSessionActor(f.root).sessionId, 's1')
    assert.throws(() => f.host.resolveSessionActor(f.child), (error) => error.code === 'SESSION_NOT_ROOT')
    assert.throws(() => f.host.resolveSessionActor({ id: 's1', session: { header: { id: 's1' } } }), (error) => error.code === 'SESSION_NOT_LIVE')
    const draft = await f.host.prepareSessionDraft({
      agent: f.root, expectedRevision: 0, requestId: 'draft-command-1', draft: draftInput(),
    })
    assert.equal(draft.revision, 1)
    assert.equal(f.ledger.listProjects().length, 0)
  } finally {
    f.close()
  }
})

test('the autodev command only validates the workspace and never creates a project', async () => {
  const f = commandFixture()
  try {
    const ok = await f.host.handleAutodevCommand({ agent: f.root, rawInput: '', signal: new AbortController().signal })
    assert.equal(ok.kind, 'success')
    assert.equal(f.ledger.listProjects().length, 0)
    const argued = await f.host.handleAutodevCommand({ agent: f.root, rawInput: '建一个项目', signal: new AbortController().signal })
    assert.equal(argued.kind, 'error')
    assert.equal(f.ledger.listProjects().length, 0)
  } finally {
    f.close()
  }
})

test('autodev_session get/prepare derives identity from invocation.agent and rejects sessionId fields', async () => {
  const f = commandFixture()
  try {
    await f.host.prepareSessionDraft({ agent: f.root, expectedRevision: 0, requestId: 'draft-tool-1', draft: draftInput() })
    const spec = TOOL_SPECS.find((item) => item.name === 'autodev_session')
    const tool = toolFor(spec, { control: f.control, host: f.host })
    const view = await tool.execute({ action: 'get' }, { agent: f.root })
    assert.equal(view.revision, 1)
    await assert.rejects(() => tool.execute({ action: 'get', sessionId: 's2' }, { agent: f.root }), (error) => error.code === 'INVALID_INPUT')
    await assert.rejects(() => tool.execute({ action: 'prepare', expectedRevision: 1, requestId: 'draft-tool-2', draft: draftInput(), sessionId: 's2' }, { agent: f.root }), (error) => error.code === 'INVALID_INPUT')
    assert.equal(TOOL_SPECS.length, 9)
  } finally {
    f.close()
  }
})

test('autodev model catalog rendering exposes exact routes and reasoning metadata', () => {
  const spec = TOOL_SPECS.find(item => item.name === 'autodev_session')
  const tool = toolFor(spec, { control: {}, host: {} })
  const catalog = { contractVersion: 1, observedAt: 1, providers: [{
    id: 'fixture-provider', name: 'Fixture provider', models: [{
      provider: 'fixture-provider', id: 'fixture-model', name: 'Fixture model',
      reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' },
    }],
  }] }
  const rendered = tool.output.render({ action: 'models' }, catalog)
  assert.deepEqual(JSON.parse(rendered[0].text), catalog)
})

test('model-visible snapshot and action renders carry goals, acceptance, entity ids, revisions and errors', () => {
  const snapshot = {
    contractVersion: 1,
    project: { id: 'project-a', name: 'Village', state: 'running', revision: 7, goal: 'ship safely', workspace: 'C:/work/village' },
    host: { state: 'online', version: 'unknown', missing: [] },
    requirements: [{ id: 'req-a', title: 'First requirement', state: 'pending', acceptanceCriteria: [{ id: 'c1', text: 'works' }] }],
    tasks: [{ id: 'task-a', title: 'Implement', kind: 'implementation', state: 'pending', memberId: null, currentAttemptId: null, blockers: [] }],
    plan: { id: 'plan-a', requirementId: 'req-a', goal: 'ship', steps: [{ id: 'step-a', title: 'write', state: 'pending' }], nextStepId: 'step-a', waiting: [], revision: 2 },
    members: [{ id: 'captain', role: 'captain', activity: 'idle', sessionId: 's-captain', currentAttemptId: null, observations: [{ kind: 'settled', errorCode: 'CAPTAIN_BOOTSTRAP_NO_TASKS' }] }],
  }
  const snapshotTool = toolFor(TOOL_SPECS.find(item => item.name === 'autodev_snapshot'), { control: {}, host: {} })
  const rendered = JSON.parse(snapshotTool.output.render({}, snapshot)[0].text)
  assert.equal(rendered.project.goal, 'ship safely')
  assert.equal(rendered.requirements[0].acceptanceCriteria[0], 'works')
  assert.equal(rendered.tasks[0].id, 'task-a')
  assert.equal(rendered.plan.steps[0].id, 'step-a')
  assert.equal(rendered.members[0].observations[0].errorCode, 'CAPTAIN_BOOTSTRAP_NO_TASKS')

  const taskTool = toolFor(TOOL_SPECS.find(item => item.name === 'autodev_task'), { control: {}, host: {} })
  const failed = JSON.parse(taskTool.output.render({ type: 'task.add', projectId: 'project-a' }, {
    ok: false, contractVersion: 1, projectId: 'project-a', revision: 7,
    error: { code: 'INVALID_STATE', message: 'not allowed', retryable: false, operationId: 'op-1' },
  })[0].text)
  assert.equal(failed.error.code, 'INVALID_STATE')
  assert.equal(failed.error.operationId, 'op-1')
  assert.equal(failed.revision, 7)
  const succeeded = JSON.parse(taskTool.output.render({ type: 'task.add', projectId: 'project-a' }, {
    ok: true, contractVersion: 1, projectId: 'project-a', revision: 8, result: { task: { id: 'task-b' } },
  })[0].text)
  assert.equal(succeeded.result.task.id, 'task-b')
  assert.equal(succeeded.revision, 8)
})

test('the assembled plugin registers bare autodev and exposes nine tools', async () => {
  const workspace = temporaryWorkspace('autodev-command-assembly-')
  const dataDir = temporaryWorkspace('autodev-command-data-')
  const registered = []
  const tools = {
    definitions: new Map(),
    get(name) { return this.definitions.get(name) },
    register(definition) { this.definitions.set(definition.name, definition); return () => this.definitions.delete(definition.name) },
    list() { return [...this.definitions.values()] },
    guard() { return () => {} },
  }
  const commands = {
    register(definition) { registered.push(definition); return () => {} },
  }
  const ctx = {
    cwd: workspace,
    tools,
    commands,
    get(name) { return this[name] },
  }
  let plugin
  try {
    plugin = createPlugin({ ctx, config: { dataDir } })
    assert.equal(plugin.tools.names.length, 9)
    assert.equal(registered.length, 1)
    assert.equal(registered[0].name, 'autodev')
    assert.equal(registered[0].definitionId, 'dsh-autonomous-dev-team/autodev')
  } finally {
    await plugin?.disposeGracefully()
    rmSync(workspace, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  }
})

