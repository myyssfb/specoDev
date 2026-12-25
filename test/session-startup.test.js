import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import * as pluginEntry from '../src/index.js'
import { draftInput } from './helpers/session-team-fixture.js'

const HOST_ROOT = process.env.AUTODEV_DSH_ROOT ?? process.env.DSH_INSTALL_DIR ?? ''
const actual = {
  skip: !process.versions.electron || !HOST_ROOT
    ? 'Requires the installed Electron runtime and AUTODEV_DSH_ROOT'
    : false,
}
const tick = () => new Promise(resolve => setImmediate(resolve))

test('session tools and HTTP routes wait for services and expose the draft through the installed bridge', actual, async () => {
  const requireHost = createRequire(`${HOST_ROOT}/package.json`)
  const { Context } = requireHost('@deepseek-ai/cordis')
  const { AgentRegistry } = requireHost('@deepseek-ai/dsh-agent')
  const { ToolsService } = requireHost('@deepseek-ai/dsh-tools')
  const { NativeToolExecutor } = requireHost('@deepseek-ai/dsh-tool-executor-native')
  const { SystemPrompt } = requireHost('@deepseek-ai/dsh-system-prompt')
  const { HostConnectionService } = requireHost('@deepseek-ai/dsh-client-connection')
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'autodev-startup-ws-')))
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'autodev-startup-data-')))
  const ctx = new Context()
  new SystemPrompt(ctx, { includeHarnessIdentity: false, includeRuntimeContext: false })
  new ToolsService(ctx)
  ctx.tools.setExecutor(new NativeToolExecutor(ctx))
  let starts = 0
  ctx.provide('subagents', {
    async startActivation() { starts += 1; throw new Error('draft preparation must not spawn') },
    async sendMessage() {},
    async interrupt() {},
  })
  let detachRoot
  let detachChild
  let removeDirectory
  try {
    const fiber = ctx.plugin(pluginEntry, { workspace, dataDir })
    await tick()
    assert.equal(ctx.tools.get('autodev_session'), undefined,
      'tools alone must not activate a plugin that snapshots the live Agent registry')

    const agents = new AgentRegistry(ctx)
    const root = { id: 'startup-root', session: { id: 'startup-root', header: { id: 'startup-root' } } }
    const child = { id: 'startup-child', session: { id: 'startup-child', header: { id: 'startup-child', origin: 'subagent' } } }
    detachRoot = agents.enter(root)
    detachChild = agents.enter(child)
    assert.equal(ctx.agents.get(root.id), root)
    await tick()
    assert.equal(ctx.tools.get('autodev_session'), undefined,
      'the working directory service must also be active before draft tools register')

    removeDirectory = ctx.provide('workingDirectory', {
      get: () => workspace,
      ensure: async agent => {
        assert.equal(agent, root, 'workspace lookup must receive the exact calling root')
        return workspace
      },
    })
    await tick()
    assert.equal(ctx.tools.get('autodev_session'), undefined,
      'the browser Connection must be ready so session routes are not silently skipped')
    const connection = new HostConnectionService(ctx, [], {})
    ctx.provide('llm', {
      listProviders: () => [{ id: 'native-provider', name: 'Native Provider' }],
      listModels: async (provider) => [{ provider, id: 'native-model', name: 'Native Model' }],
      resolveModelInfo: async (provider, model) => ({
        provider, id: model, name: 'Native Model',
        reasoning: { efforts: [{ id: 'default', name: 'Default' }, { id: 'high', name: 'High' }] },
      }),
    })
    await fiber
    const call = async (agent, args) => {
      const batch = await ctx.tools.execute({
        calls: [{ id: randomUUID(), name: 'autodev_session', arguments: JSON.stringify(args) }],
        agent,
        signal: new AbortController().signal,
      })
      return batch.results[0].result
    }
    const prepared = await call(root, {
      action: 'prepare', expectedRevision: 0, requestId: 'startup-native-prepare', draft: draftInput(),
    })
    assert.equal(prepared.isError, false, JSON.stringify(prepared))
    assert.equal(prepared.value.sessionId, root.id)
    assert.equal(prepared.value.workspace, workspace)
    assert.equal(prepared.value.revision, 1)
    const fetched = await call(root, { action: 'get' })
    assert.equal(fetched.isError, false, JSON.stringify(fetched))
    assert.equal(fetched.value.digest, prepared.value.digest)
    const catalog = await call(root, { action: 'models' })
    assert.equal(catalog.isError, false, JSON.stringify(catalog))
    assert.equal(catalog.value.contractVersion, 1)
    assert.equal(catalog.value.providers[0].id, 'native-provider')
    assert.equal(catalog.value.providers[0].models[0].reasoning.efforts[1].id, 'high')
    const nestedCatalog = await call(child, { action: 'models' })
    assert.equal(nestedCatalog.isError, true, 'a subagent session cannot query through the root owner')

    const http = connection.createSharedFetchHandler('/api')
    const routeUrl = `http://localhost/api/autodev/session?sessionId=${root.id}`
    // Exercise the installed bridge, not only its downstream Fetch handler:
    // an omitted body mode otherwise turns this bodyless GET into a TypeError.
    const connectionRoot = dirname(requireHost.resolve('@deepseek-ai/dsh-client-connection/package.json'))
    const bridgeSource = stripTypeScriptTypes(readFileSync(join(connectionRoot, 'src/http-bridge.ts'), 'utf8'))
    const { bridge } = await import(`data:text/javascript;base64,${Buffer.from(bridgeSource).toString('base64')}`)
    const req = Object.assign(Readable.from([]), { url: new URL(routeUrl).pathname + new URL(routeUrl).search, method: 'GET', headers: {} })
    const chunks = []
    const res = Object.assign(new EventEmitter(), {
      destroyed: false, writableEnded: false,
      writeHead(status, headers) { this.statusCode = status; this.headers = headers },
      write(chunk) { chunks.push(Buffer.from(chunk)); return true },
      end() { this.writableEnded = true },
    })
    await bridge(req, res, http, connection.browserPeer)
    assert.equal(res.statusCode, 200, 'the actual browser HTTP bridge must expose the prepared draft')
    assert.equal(http.requestBodyMode({ method: 'GET', url: new URL(routeUrl) }), 'buffered')
    const view = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    assert.equal(view.session.id, root.id)
    assert.equal(view.session.live, true)
    assert.equal(view.session.workspaceDrift, false)
    assert.deepEqual(view.draft.missing, [])
    assert.equal(view.team, null)
    assert.equal(view.draft.revision, prepared.value.revision)
    assert.equal(view.draft.digest, prepared.value.digest)
    const deniedPeer = { principal: { kind: 'non-owner' } }
    const denied = await http.fetch(new Request(routeUrl), deniedPeer)
    assert.equal(denied.status, 403, 'the browser route must retain the Connection owner fence')

    const forged = { id: root.id, session: root.session }
    const duplicate = await call(forged, { action: 'get' })
    assert.equal(duplicate.isError, true)
    assert.match(duplicate.error.message, /exact live Agent/u)
    const nested = await call(child, {
      action: 'prepare', expectedRevision: 0, requestId: 'startup-child-denied', draft: draftInput(),
    })
    assert.equal(nested.isError, true)
    assert.match(nested.error.message, /subagent session/u)
    assert.equal(starts, 0)

    await removeDirectory()
    removeDirectory = undefined
    await tick()
    assert.equal(ctx.tools.get('autodev_session'), undefined,
      'unloading a required service must unregister tools rather than retain stale service captures')
  } finally {
    detachRoot?.()
    detachChild?.()
    await ctx.fiber.dispose()
    for (const dir of [workspace, dataDir]) rmSync(dir, { recursive: true, force: true })
  }
})
