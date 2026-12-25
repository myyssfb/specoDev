import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { createPlugin } from '../src/index.js'

// A console Node executable is required because Electron's own binary is a
// GUI-subsystem image whose exit status is not preserved through a shell.
// Override with AUTODEV_TEST_NODE on other machines; the tests skip when unset
// under Electron and use the running binary under plain Node.
const NODE = process.env.AUTODEV_TEST_NODE ?? (process.versions.electron ? '' : process.execPath)
const NEEDS_NODE = NODE ? false : 'Set AUTODEV_TEST_NODE to a console Node executable'
const HOST_ROOT = process.env.AUTODEV_DSH_ROOT ?? process.env.DSH_INSTALL_DIR ?? ''
const ROUTE = { provider: 'test', model: 'test', reasoningEffort: 'high' }
function fixture({ shell, commands = [] } = {}) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'autodev-command-')))
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'autodev-command-data-')))
  mkdirSync(join(workspace, 'src'))
  writeFileSync(join(workspace, 'src/a.js'), 'export const a = 1\n')
  const definitions = new Map()
  const guards = new Set()
  const tools = { get: (name) => definitions.get(name), register(def) { definitions.set(def.name, def); return () => definitions.delete(def.name) },
    guard(fn) { guards.add(fn); return () => guards.delete(fn) } }
  const write = { name: 'write', execute() {} }
  tools.register(write)
  const events = new EventEmitter()
  const subagents = { async startActivation() { return { sessionId: 'engineer-session', messageId: 'm' } }, async sendMessage() {}, async interrupt() {}, async drainChildren() {} }
  const plugin = createPlugin({ ctx: { cwd: workspace, events, tools, shell }, config: { workspace, dataDir }, ports: { host: {
    subagents, tools, events, shell,
  } } })
  const ledger = plugin.ledger
  let p = ledger.createProject({ id: 'p', name: 'command test', workspace, goal: 'execution invariants' })
  p = ledger.updateSettings('p', p.revision, { defaultModel: ROUTE })
  p = ledger.updateAuthorization('p', p.revision, { capabilities: ['verification', 'workspace_write', 'dispatch'], sourceRef: { kind: 'user_command', id: 'test-user' } })
  p = ledger.startProject('p', p.revision)
  p = ledger.addRequirement({ projectId: 'p', expectedRevision: p.revision, id: 'r', title: 'r' }).project
  p = ledger.addTask({ projectId: 'p', expectedRevision: p.revision, id: 't', requirementId: 'r', title: 't', kind: 'implementation', inScope: ['src/a.js'], verifyCommands: commands }).project
  p = ledger.upsertMember({ projectId: 'p', expectedRevision: p.revision, id: 'e', role: 'engineer', sessionId: 'engineer-session', modelRoute: ROUTE, activity: 'idle' }).project
  const attempt = ledger.startTask({ projectId: 'p', expectedRevision: p.revision, taskId: 't', memberId: 'e' }).attempt
  ledger.recordRestatement({ projectId: 'p', expectedRevision: ledger.getProject('p').revision, taskId: 't', attemptId: attempt.id, implements: 'a', acceptance: 'a', excluded: 'all other paths' })
  const agent = { id: 'engineer-session', session: { id: 'engineer-session', header: { id: 'engineer-session', cwd: workspace } } }
  return { plugin, ledger, workspace, dataDir, tools, guards, definitions, agent, attempt, events, shell, subagents,
    async start() { await plugin.host.startMember({ projectId: 'p', memberId: 'e', attemptId: attempt.id }) },
    snapshot(id = 'before') { return ledger.recordSnapshot({ projectId: 'p', expectedRevision: ledger.getProject('p').revision, id, requirementId: 'r', repositoryRoot: workspace, headCommit: null, baseCommit: null, treeDigest: id, dirtyDigest: id }).snapshot },
    guard(name, args = {}, subject = agent) { const exec = { name, arguments: args, agent: subject, signal: new AbortController().signal }; for (const guard of guards) { const denial = guard(exec); if (denial) return denial } },
    run(extra = {}) { return plugin.control.act({ kind: 'member', memberId: 'e', sessionId: agent.id, attemptId: attempt.id }, { contractVersion: 1, projectId: 'p', expectedRevision: ledger.getProject('p').revision, requestId: randomUUID(), type: 'verification.run', payload: { taskId: 't', attemptId: attempt.id, snapshotId: 'before', commandId: 'cmd', ...extra } }) },
    async close() { await plugin.disposeGracefully(); rmSync(workspace, { recursive: true, force: true }); rmSync(dataDir, { recursive: true, force: true }) },
  }
}

test('execution lease rejects terminal, stopped and same-id substitute agents while preserving legal writes', async () => {
  const f = fixture()
  try {
    await f.start()
    assert.equal(f.guard('write', { file_path: 'src/a.js' }), undefined)
    assert.ok(f.guard('write', { file_path: 'src/a.js' }, { ...f.agent }))
    f.ledger.finishTask({ projectId: 'p', expectedRevision: f.ledger.getProject('p').revision, taskId: 't', attemptId: f.attempt.id, memberId: 'e', status: 'completed' })
    assert.ok(f.guard('write', { file_path: 'src/a.js' }))
    const stopped = f.ledger.stopProject('p', f.ledger.getProject('p').revision, 'user stop')
    assert.equal(stopped.project.state, 'stopping')
    assert.ok(f.guard('write', { file_path: 'src/a.js' }), 'a stop request must close execution admission immediately')
  } finally { await f.close() }
})

test('unknown names and same-name replacement definitions cannot gain process or write authority', async () => {
  const f = fixture()
  try {
    await f.start()
    assert.equal(f.guard('write', { file_path: 'src/a.js' }), undefined)
    assert.ok(f.guard('dangerous_verify'))
    f.definitions.set('write', { name: 'write', execute() {} })
    assert.ok(f.guard('write', { file_path: 'src/a.js' }))
  } finally { await f.close() }
})

test('a revoked managed member loses its execution lease immediately', async () => {
  const f = fixture()
  try {
    await f.start()
    assert.equal(f.guard('write', { file_path: 'src/a.js' }), undefined)
    await f.plugin.host.stopMember({ sessionId: 'engineer-session' })
    assert.ok(f.guard('write', { file_path: 'src/a.js' }), 'a revoked member must be denied on the next execution')
  } finally { await f.close() }
})

test('a cold-reopened project fences its persisted managed session before any user resume', async () => {  const f = fixture()
  let reopened
  try {
    await f.start()
    assert.equal(f.guard('write', { file_path: 'src/a.js' }), undefined)
    await f.plugin.disposeGracefully()
    reopened = createPlugin({
      ctx: { cwd: f.workspace, events: f.events, tools: f.tools, shell: f.shell },
      config: { workspace: f.workspace, dataDir: f.dataDir },
      ports: { host: { subagents: f.subagents, tools: f.tools, events: f.events, shell: f.shell } },
    })
    assert.equal(reopened.ledger.getProject('p').state, 'resume_required')
    // The durable member/attempt session must be fenced even though the fresh
    // adapter has no in-memory pending activation for it.
    const denial = f.guard('write', { file_path: 'src/a.js' })
    assert.equal(typeof denial, 'string')
  } finally {
    await reopened?.disposeGracefully()
    await f.close()
  }
})

function processShell() {
  let current
  return { resolve: request => request, async execute(spec) {
    const exe = process.platform === 'win32' ? 'powershell.exe' : 'bash'
    const args = process.platform === 'win32' ? ['-NoProfile', '-NonInteractive', '-Command', spec.command] : ['-c', spec.command]
    const child = spawn(exe, args, { cwd: spec.workdir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    current = child
    let stdout = '', stderr = ''
    child.stdout.on('data', bytes => { stdout += bytes }); child.stderr.on('data', bytes => { stderr += bytes })
    let aborted = false, timedOut = false
    const stop = () => { aborted = true; child.kill() }
    spec.signal?.addEventListener('abort', stop, { once: true })
    const timer = setTimeout(() => { timedOut = true; child.kill() }, spec.timeoutMs)
    const done = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (exitCode, signal) => { clearTimeout(timer); spec.signal?.removeEventListener('abort', stop); resolve({ exitCode, signal, timedOut, aborted, stdout: { text: stdout, truncated: false }, stderr: { text: stderr, truncated: false } }) }) })
    return { result: () => done, done, kill: stop }
  }, get child() { return current } }
}

for (const exit of [0, 7]) test(`public frozen command executes a real local process and records actual exit ${exit}`, { skip: NEEDS_NODE }, async () => {
  const f = fixture({ shell: processShell(), commands: [{ id: 'cmd', executable: NODE, args: ['-e', `process.exit(${exit})`], cwd: '.' }] })
  try {
    await f.start(); f.snapshot()
    assert.ok(f.tools.get('autodev_verify'))
    const result = await f.run()
    assert.equal(result.ok, true, JSON.stringify(result.error))
    const evidence = f.ledger.listEvidence('p')
    assert.equal(evidence.length, 1)
    assert.equal(evidence[0].commandId, 'cmd'); assert.equal(evidence[0].snapshotId, 'before')
    assert.equal(evidence[0].exitCode, exit); assert.equal(evidence[0].status, exit === 0 ? 'passed' : 'failed')
    const replay = await f.plugin.control.act({ kind: 'member', memberId: 'e', sessionId: f.agent.id, attemptId: f.attempt.id }, { contractVersion: 1, projectId: 'p', expectedRevision: 1, requestId: randomUUID(), type: 'verification.run', payload: { taskId: 't', attemptId: f.attempt.id, snapshotId: 'before', commandId: 'cmd' } })
    assert.equal(replay.error.code, 'REVISION_CONFLICT')
  } finally { await f.close() }
})

test('background handle stays bound to the pre-snapshot and cannot certify changed scripts or a later snapshot', { skip: NEEDS_NODE }, async () => {
  const f = fixture({ shell: processShell(), commands: [{ id: 'cmd', executable: NODE, args: ['-e', 'setTimeout(()=>process.exit(0),350)'], cwd: '.' }] })
  try {
    await f.start(); f.snapshot()
    const response = await f.run({ background: true })
    assert.equal(response.ok, true, JSON.stringify(response.error))
    writeFileSync(join(f.workspace, 'src/a.js'), 'export const a = 999\n')
    f.snapshot('after')
    await f.plugin.host.waitForVerification({ projectId: 'p', operationId: response.result.operationId })
    const evidence = f.ledger.listEvidence('p')
    assert.equal(evidence.length, 1); assert.equal(evidence[0].snapshotId, 'before'); assert.equal(evidence[0].status, 'unknown')
  } finally { await f.close() }
})

test('verification rejects changed frozen inputs and a missing snapshot before launching the shell', async () => {
  let calls = 0
  const f = fixture({ shell: { resolve: x => x, async execute() { calls++; throw new Error('must not run') } }, commands: [{ id: 'cmd', executable: NODE, args: ['-e', 'process.exit(0)'] }] })
  try {
    await f.start()
    assert.equal((await f.run()).ok, false)
    f.snapshot(); writeFileSync(join(f.workspace, 'src/a.js'), 'changed')
    const changed = await f.run()
    assert.equal(changed.ok, false); assert.equal(changed.error.code, 'VERSION_MISMATCH'); assert.equal(calls, 0)
  } finally { await f.close() }
})

test('a frozen command with no real process outcome never becomes passed evidence', { skip: NEEDS_NODE }, async () => {
  let phase = 'timeout'
  const shell = {
    resolve: request => request,
    async execute() {
      if (phase === 'timeout') {
        return { kill() {}, async result() { return { timedOut: true, stdout: { text: '' }, stderr: { text: '' } } } }
      }
      return { kill() {}, async result() { return { stdout: { text: 'no exit code facts' }, stderr: { text: '' } } } }
    },
  }
  const f = fixture({ shell, commands: [{ id: 'cmd', executable: NODE, args: ['-e', '0'], cwd: '.', timeoutMs: 500 }] })
  try {
    await f.start(); f.snapshot()
    assert.equal((await f.run()).ok, true)
    phase = 'missing'
    assert.equal((await f.run()).ok, true)
    const evidence = f.ledger.listEvidence('p')
    assert.deepEqual(evidence.map(item => item.status), ['not_run', 'unknown'])
    assert.ok(evidence.every(item => item.exitCode === null), 'timeout or missing process proof must not fabricate an exit code')
    assert.ok(evidence.every(item => item.commandId === 'cmd'))
  } finally { await f.close() }
})

// The installed SDK is exercised only by Electron; ordinary Node cannot read ASAR.
test('actual rc.5 PowerShell and subprocess service run a production frozen command and asynchronous handle', { skip: !process.versions.electron || !HOST_ROOT || !NODE ? 'Requires installed Electron DSH and a console Node; set AUTODEV_DSH_ROOT and AUTODEV_TEST_NODE' : false }, async () => {
  const hostRoot = HOST_ROOT
  const requireHost = createRequire(`${hostRoot}/package.json`)
  const { Context } = requireHost('@deepseek-ai/cordis')
  const ctx = new Context()
  const Provider = requireHost('@deepseek-ai/dsh-subprocess-local').default
  await ctx.plugin(Provider)
  const { PwshLocalExecutor } = requireHost('@deepseek-ai/dsh-pwsh-local')
  const v = value => ({ get: () => value })
  const shell = new PwshLocalExecutor(ctx, { cwd: v(tmpdir()), timeoutMs: v(10000), maxTimeoutMs: v(10000), maxOutputBytes: v(8192), maxSpillBytes: v(8192), graceMs: v(500), pwshPath: v(undefined) })
  const f = fixture({ shell, commands: [{ id: 'cmd', executable: NODE, args: ['-e', 'setTimeout(()=>process.exit(0),150)'] }] })
  try {
    await f.start(); f.snapshot()
    const response = await f.run({ background: true }); assert.equal(response.ok, true, JSON.stringify(response.error))
    await f.plugin.host.waitForVerification({ projectId: 'p', operationId: response.result.operationId })
    assert.equal(f.ledger.listEvidence('p')[0].status, 'passed')
    assert.equal(f.ledger.listEvidence('p')[0].commandId, 'cmd')
  } finally { await f.close(); await ctx.fiber.dispose() }
})
