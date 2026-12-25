import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { LedgerError } from '../src/core/contracts.js'
import { createControl } from '../src/core/control.js'
import { openLedger } from '../src/core/ledger.js'
import { createScheduler } from '../src/core/scheduler.js'
import { createRouteHandlers, MAX_BODY_BYTES, registerRoutes } from '../src/host/routes.js'
import { registerAgentTools } from '../src/host/tools.js'
import { HostUnsupportedError } from '../src/host/subagents.js'

const OWNER = { kind: 'owner', principal: { id: 'owner-1' } }
const ENVELOPE = {
  contractVersion: 1,
  projectId: 'project-1',
  expectedRevision: 3,
  requestId: 'request-routes-1',
  type: 'plan.save',
  payload: {
    id: 'plan-1', requirementId: 'req-1', goal: '目标',
    steps: [{ id: 'step-1', text: '步骤', taskIds: [], dependencies: [], state: 'planned' }],
    nextStepId: 'step-1', waiting: [],
  },
}

function fakeControl(overrides = {}) {
  const calls = []
  return {
    calls,
    getSnapshot(actor, options) {
      calls.push({ kind: 'snapshot', actor, options })
      if (overrides.snapshotError) throw new LedgerError(overrides.snapshotError, 'snapshot failed')
      return { contractVersion: 1, revision: 3, project: { id: 'project-1', name: '项目', state: 'running', revision: 3 } }
    },
    async act(actor, envelope) {
      calls.push({ kind: 'action', actor, envelope })
      if (overrides.actionError) throw new LedgerError(overrides.actionError, 'action failed')
      return {
        ok: true,
        contractVersion: 1,
        projectId: envelope.projectId,
        revision: 4,
        result: { snapshot: { revision: 4 }, operationId: null, exportData: null },
      }
    },
    getSessionView(actor, { sessionId }) {
      calls.push({ kind: 'session', actor, sessionId })
      if (overrides.sessionError) throw new LedgerError(overrides.sessionError, 'session failed')
      return { contractVersion: 1, session: { id: sessionId, workspace: '/workspace', live: true, workspaceDrift: false }, draft: null, team: null, startOperation: null }
    },
    async startSessionTeam(actor, input) {
      calls.push({ kind: 'session_start', actor, input })
      if (overrides.startError) throw new LedgerError(overrides.startError, 'start failed')
      if (input.requestId === 'start-route-2') throw new LedgerError('DRAFT_STALE', 'stale')
      return { ok: true, operation: { id: 'start-1', state: 'completed', stage: 'settle' }, view: { session: { id: input.sessionId } } }
    },
  }
}

function actionRequest(overrides = {}) {
  return {
    principal: { kind: 'owner' },
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(ENVELOPE),
    ...overrides,
  }
}

test('snapshot reads are owner-only, no-store and use the same control facade', () => {
  const control = fakeControl()
  const { handleSnapshot } = createRouteHandlers({ control })
  const ok = handleSnapshot({ principal: { kind: 'owner' }, query: { projectId: 'project-1' } })
  assert.equal(ok.status, 200)
  assert.equal(ok.headers['cache-control'], 'no-store')
  assert.equal(ok.body.project.id, 'project-1')
  assert.deepEqual(control.calls[0].actor, { kind: 'user', source: 'connection_owner' })
  assert.deepEqual(control.calls[0].options, { projectId: 'project-1' })

  const list = handleSnapshot({ principal: { kind: 'owner' }, query: {} })
  assert.equal(list.status, 200)
  assert.deepEqual(control.calls[1].options, {})

  assert.equal(handleSnapshot({ query: {} }).status, 401)
  assert.equal(handleSnapshot({ principal: { kind: 'guest' } }).status, 403)
  assert.equal(control.calls.length, 2, 'unauthenticated requests never reach control')

  const failing = createRouteHandlers({ control: fakeControl({ snapshotError: 'FORBIDDEN' }) })
  const denied = failing.handleSnapshot({ principal: { kind: 'owner' }, query: { projectId: 'project-1' } })
  assert.equal(denied.status, 403)
  assert.equal(denied.body.error.code, 'FORBIDDEN')
})

test('action requests fail closed on principal, media type and body size before control is called', async () => {
  const control = fakeControl()
  const { handleAction } = createRouteHandlers({ control })
  assert.equal((await handleAction({ ...actionRequest(), principal: undefined })).status, 401)
  assert.equal((await handleAction({ ...actionRequest(), principal: { kind: 'member' } })).status, 403)
  assert.equal((await handleAction({ ...actionRequest(), headers: { 'content-type': 'text/plain' } })).status, 415)
  assert.equal((await handleAction({ ...actionRequest(), body: '{invalid' })).status, 400)
  assert.equal((await handleAction({ ...actionRequest(), body: '[]' })).status, 400)
  assert.equal((await handleAction({ ...actionRequest(), body: '' })).status, 400)
  const oversized = JSON.stringify({ ...ENVELOPE, payload: { padding: 'x'.repeat(MAX_BODY_BYTES) } })
  const tooLarge = await handleAction({ ...actionRequest(), body: oversized })
  assert.equal(tooLarge.status, 413)
  assert.equal(tooLarge.body.error.code, 'REQUEST_TOO_LARGE')
  assert.equal(control.calls.length, 0, 'no rejected request may write or call control')

  const accepted = await handleAction(actionRequest())
  assert.equal(accepted.status, 200)
  assert.equal(accepted.body.ok, true)
  assert.equal(accepted.headers['cache-control'], 'no-store')
  const call = control.calls.at(-1)
  assert.deepEqual(call.actor, { kind: 'user', source: 'connection_owner' })
  assert.deepEqual(call.envelope, ENVELOPE, 'the route does not inject model identity or rewrite the envelope')

  const withExtraIdentity = {
    ...ENVELOPE,
    payload: { ...ENVELOPE.payload, userApproved: true, role: 'captain' },
  }
  await handleAction(actionRequest({ body: JSON.stringify(withExtraIdentity) }))
  assert.equal(control.calls.at(-1).envelope.payload.role, 'captain', 'control/contract validation owns identity rejection')
})

test('control error codes map to safe HTTP statuses without leaking internals', async () => {
  for (const [code, status] of [
    ['INVALID_INPUT', 400],
    ['UNAUTHENTICATED', 401],
    ['FORBIDDEN', 403],
    ['PR_PERMISSION_BLOCKED', 403],
    ['REVISION_CONFLICT', 409],
    ['DEPENDENCY_BLOCKED', 409],
    ['EVIDENCE_REQUIRED', 422],
    ['VERSION_MISMATCH', 422],
    ['QUEUE_BACKPRESSURE', 429],
    ['HOST_UNSUPPORTED', 503],
    ['PR_UNCERTAIN', 502],
    ['SOMETHING_NOT_FOUND', 404],
  ]) {
    const { handleAction } = createRouteHandlers({ control: fakeControl({ actionError: code }) })
    const response = await handleAction(actionRequest())
    assert.equal(response.status, status, code)
    assert.equal(response.body.ok, false)
    assert.equal(response.body.error.code, code)
    assert.equal(JSON.stringify(response.body).includes('secret'), false)
  }
})

test('routes register on the existing Connection exactly once and the disposer removes them', () => {
  const registered = []
  const connection = {
    fetch: {
      register(definition) {
        registered.push(definition)
        return () => { registered.splice(registered.indexOf(definition), 1) }
      },
    },
  }
  const control = fakeControl()
  const routes = registerRoutes({ ctx: { connection }, control })
  assert.equal(routes.transport, 'connection.fetch')
  assert.deepEqual(registered.map((route) => [route.path, route.methods, route.requestBody]), [
    ['/api/autodev/snapshot', ['GET'], 'buffered'],
    ['/api/autodev/action', ['POST'], 'buffered'],
    ['/api/autodev/session', ['GET'], 'buffered'],
    ['/api/autodev/session/start', ['POST'], 'buffered'],
  ])
  routes.dispose()
  assert.equal(registered.length, 0)
  assert.throws(
    () => registerRoutes({ ctx: {}, control }),
    (error) => error instanceof HostUnsupportedError && error.code === 'HOST_UNSUPPORTED',
  )
  assert.throws(
    () => registerRoutes({ ctx: { connection: {} }, control }),
    (error) => error.code === 'HOST_UNSUPPORTED',
  )
})

test('webServer fallback explicitly admits the owner and fails closed when admission fails', async () => {
  const registered = []
  const connection = {
    admit: async (request) => {
      if (request.admitted === false) throw new Error('not admitted')
      return { principal: request.principal }
    },
  }
  const webServer = {
    register(definition) { registered.push(definition); return () => registered.splice(registered.indexOf(definition), 1) },
  }
  const routes = registerRoutes({ ctx: { connection, webServer }, control: fakeControl() })
  assert.equal(routes.transport, 'connection.admit+webServer')
  const snapshotRoute = registered.find((route) => route.path === '/api/autodev/snapshot')
  const actionRoute = registered.find((route) => route.path === '/api/autodev/action')
  assert.ok(snapshotRoute && actionRoute)

  const response = {
    status: null,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end(body) { this.body = body },
  }
  await snapshotRoute.handler({ principal: { kind: 'owner' }, query: {} }, response)
  assert.equal(response.status, 200)
  assert.equal(response.headers['cache-control'], 'no-store')

  const rejected = { writeHead() {}, end() {} }
  const denied = await actionRoute.handler({ admitted: false, headers: { 'content-type': 'application/json' }, body: JSON.stringify(ENVELOPE) }, rejected)
  assert.equal(denied.status, 401)
  const forbidden = await snapshotRoute.handler({ principal: { kind: 'guest' } }, rejected)
  assert.equal(forbidden.status, 403)
  routes.dispose()
  assert.equal(registered.length, 0)
})

test('HTTP routes and model tools call the exact same control instance', async () => {
  const control = fakeControl()
  const { handleAction } = createRouteHandlers({ control })
  const registeredTools = []
  const tools = { register(tool) { registeredTools.push(tool); return () => {} }, list() { return [] } }
  const host = {
    resolveActor({ projectId, sessionId }) {
      assert.equal(projectId, 'project-1')
      assert.equal(sessionId, 'sess-captain')
      return { kind: 'member', source: 'host_session', projectId, memberId: 'captain', role: 'captain', sessionId, attemptId: null }
    },
  }
  registerAgentTools({ ctx: { tools }, control, host })
  const planTool = registeredTools.find((tool) => tool.name === 'autodev_plan')
  const toolResult = await planTool.execute({
    projectId: 'project-1', type: 'requirement.add', expectedRevision: 3, requestId: 'request-tool-routes-1',
    payload: { id: 'req-2', title: '需求二' },
  }, { sessionId: 'sess-captain' })
  assert.equal(toolResult.ok, true)
  const httpResult = await handleAction(actionRequest())
  assert.equal(httpResult.status, 200)
  assert.equal(control.calls.filter((call) => call.kind === 'action').length, 2)
  assert.equal(control.calls[0].actor.role, 'captain')
  assert.equal(control.calls[1].actor.kind, 'user')
  assert.equal(control.calls[0].envelope.type, 'requirement.add')
  assert.equal(control.calls[1].envelope.type, 'plan.save')
})

test('the authenticated action route rejects a project outside the host workspace without writing', async () => {
  const workspace = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'autodev-route-ws-')))
  const other = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'autodev-route-other-')))
  const ledger = openLedger(':memory:')
  const host = { state: 'online', version: 'route-test', capabilities: () => ({}) }
  const control = createControl({
    ledger, scheduler: createScheduler({ ledger, host }), acceptance: {}, host, workspaceRoot: workspace,
  })
  const { handleAction } = createRouteHandlers({ control })
  const request = (id, target) => ({
    principal: { kind: 'owner' },
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      contractVersion: 1, projectId: id, expectedRevision: 0, requestId: `request-${id}`,
      type: 'project.create',
      payload: { id, name: id, workspace: target, goal: 'route workspace binding' },
    }),
  })
  try {
    const ok = await handleAction(request('route-ok', workspace))
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.equal(ledger.getProject('route-ok').workspace, workspace)

    const denied = await handleAction(request('route-other', other))
    assert.equal(denied.status, 400)
    assert.equal(denied.body.error.code, 'WORKSPACE_MISMATCH')
    assert.equal(ledger.getProject('route-other'), undefined, 'the rejected request must not create a project')
  } finally {
    try { ledger.close() } catch { /* closed */ }
    rmSync(workspace, { recursive: true, force: true, maxRetries: 10 })
    rmSync(other, { recursive: true, force: true, maxRetries: 10 })
  }
})

test('session read and start are owner-only, exact-envelope and map conflicts safely', async () => {
  const control = fakeControl()
  const { handleSession, handleSessionStart } = createRouteHandlers({ control })
  const read = handleSession({ principal: { kind: 'owner' }, query: { sessionId: 's1' } })
  assert.equal(read.status, 200)
  assert.equal(read.body.session.id, 's1')
  assert.equal(handleSession({ principal: { kind: 'anonymous' }, query: { sessionId: 's1' } }).status, 403)
  assert.equal(handleSession({ principal: { kind: 'owner' }, query: {} }).status, 400)

  const body = {
    contractVersion: 1, sessionId: 's1', expectedDraftRevision: 2, draftDigest: 'a'.repeat(64),
    requestId: 'start-route-1', capabilities: ['dispatch'],
  }
  const started = await handleSessionStart({
    principal: { kind: 'owner' }, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  assert.equal(started.status, 200, JSON.stringify(started.body))
  assert.equal(started.body.ok, true)

  const stale = await handleSessionStart({
    principal: { kind: 'owner' }, headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, requestId: 'start-route-2' }),
  })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.error.code, 'DRAFT_STALE')

  const wrongType = await handleSessionStart({
    principal: { kind: 'owner' }, headers: { 'content-type': 'text/plain' }, body: JSON.stringify(body),
  })
  assert.equal(wrongType.status, 415)
})
