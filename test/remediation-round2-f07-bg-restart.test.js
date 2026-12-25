import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { createAntigravityRuntime } from '../hosts/antigravity/server/mcp-server.js'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const agyRoot = join(repoRoot, 'hosts', 'antigravity')

function makeEnv() {
  const root = mkdtempSync(join(tmpdir(), 'specodev-r2-f07-'))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const skillRoot = join(root, 'skills')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  mkdirSync(join(workspace, '.specodev'), { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(skillRoot, { recursive: true })
  writeFileSync(join(workspace, 'src', 'a.js'), 'export const a = 1\n', 'utf8')
  writeFileSync(join(workspace, '.specodev', 'constitution.md'), '# Constitution\n- verify truthfully\n', 'utf8')
  return { root, workspace, dataDir, skillRoot, cleanup() { try { rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 }) } catch { /* ignore */ } } }
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (err) { return err?.code === 'EPERM' }
}

async function waitFor(predicate, timeoutMs = 15000, intervalMs = 100) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (await predicate()) return true
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return false
}

test('F07/B10: real background verification survives host process termination; restarted host keeps old generation isolated and locked until real exit + audited user confirmation', async () => {
  const env = makeEnv()
  const helperPath = join(env.root, 'host-helper.mjs')
  const mcpUrl = pathToFileURL(join(repoRoot, 'hosts', 'antigravity', 'server', 'mcp-server.js')).href
  const policyUrl = pathToFileURL(join(repoRoot, 'hosts', 'antigravity', 'server', 'policy.js')).href
  const helperScript = `
import { createAntigravityRuntime } from ${JSON.stringify(mcpUrl)}
import { evaluatePreToolUse } from ${JSON.stringify(policyUrl)}
const meta = c => ({ 'antigravity.google/conversation_id': c })
const [workspace, dataDir, skillRoot] = process.argv.slice(2)
const rt = createAntigravityRuntime({ pluginRoot: ${JSON.stringify(agyRoot)}, dataDir, skillRoots: [{ dir: skillRoot, source: 'custom' }] })
const rootConv = 'conv-r2-f07-root'
const capConv = 'conv-r2-f07-cap'
const engConv = 'conv-r2-f07-eng'
rt.runtimeStore.recordWorkspace({ sessionId: rootConv, workspace, source: 'host_workspace_paths' })
const prep = await rt.callTool({ name: 'specodev_session', arguments: { action: 'prepare', expectedRevision: 0, requestId: 'r2-f07-prep-001',
  draft: { name: 'F07Bg', goal: 'background process across host restart',
    requirement: { title: 'Background isolation', acceptanceCriteria: [{ id: 'ac-1', text: 'command finishes', commandIds: ['long'] }] },
    capabilities: ['dispatch', 'workspace_write', 'verification'],
    models: { default: { provider: 'antigravity', model: 'flash' }, roles: { captain: { provider: 'antigravity', model: 'inherit' }, engineer: { provider: 'antigravity', model: 'flash' }, reviewer: { provider: 'antigravity', model: 'flash' }, critic: { provider: 'antigravity', model: 'inherit' } } },
    team: { mode: 'adaptive', maxEngineers: 2, maxReviewers: 1, maxCritics: 1, autoScale: true, continuousMembers: true } } }, _meta: meta(rootConv) })
if (!prep.structuredContent.ok) throw new Error('prep failed ' + JSON.stringify(prep.structuredContent))
const started = await rt.callTool({ name: 'specodev_ui_start_team', arguments: { requestId: 'r2-f07-start-001', expectedDraftRevision: prep.structuredContent.draft.revision, draftDigest: prep.structuredContent.draft.digest, capabilities: ['dispatch', 'workspace_write', 'verification'] }, _meta: meta(rootConv) })
if (!started.structuredContent.ok) throw new Error('start failed ' + JSON.stringify(started.structuredContent))
const projectId = started.structuredContent.launch.projectId
evaluatePreToolUse({ rawEvent: { hookEventName: 'PreToolUse', conversationId: capConv, lastUserInput: started.structuredContent.launch.captainMarker, toolCall: { name: 'mcp_specodev_specodev_specodev_snapshot', args: { projectId } } }, runtimeStore: rt.runtimeStore, ledger: rt.ledger,
  onCaptainBound({ projectId: pid, memberId, sessionId, operationId }) { rt.control.confirmCaptainLaunch({ projectId: pid, memberId, sessionId, operationId }) } })
const rev = () => rt.ledger.getProject(projectId).revision
await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: rev(), requestId: 'r2-f07-sc-eng-1', payload: { role: 'engineer', count: 2, reason: 'bg owner and competitor' } }, _meta: meta(capConv) })
const engs = rt.ledger.listMembers(projectId).filter(m => m.role === 'engineer')
const engId = engs[0].id
const longCmd = { id: 'long', executable: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'] }
for (const [id, title, scope, cmd] of [['t-bg-owner', 'Background owner', ['src/a.js'], longCmd]]) {
  const added = await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.add', expectedRevision: rev(), requestId: 'r2-f07-add-' + id, payload: { id, requirementId: 'req-session', title, kind: 'implementation', inScope: scope, acceptanceCriteria: [{ id: 'ac-1', text: 'command finishes', commandIds: ['long'] }], verifyCommands: [cmd] } }, _meta: meta(capConv) })
  if (!added.structuredContent.ok) throw new Error('task add failed ' + JSON.stringify(added.structuredContent))
}
const disp = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: rev(), requestId: 'r2-f07-disp-owner', payload: { taskId: 't-bg-owner', memberId: engId } }, _meta: meta(capConv) })
if (!disp.structuredContent.ok) throw new Error('dispatch failed ' + JSON.stringify(disp.structuredContent))
const attId = disp.structuredContent.result.attemptId
const launch = disp.structuredContent.result.launch ?? disp.structuredContent.result.invocation
evaluatePreToolUse({ rawEvent: { hookEventName: 'PreToolUse', conversationId: engConv, lastUserInput: launch.launchBrief, toolCall: { name: 'mcp_specodev_specodev_specodev_snapshot', args: { projectId } } }, runtimeStore: rt.runtimeStore, ledger: rt.ledger,
  onMemberBound({ projectId: pid, attemptId, sessionId, nonce }) { const p = rt.ledger.getProject(pid); rt.ledger.recordDispatchAccepted({ projectId: pid, expectedRevision: p.revision, attemptId, hostMessageId: nonce, sessionId }); rt.ledger.markMemberSession({ projectId: pid, memberId: engId, sessionId }) } })
await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.restate', expectedRevision: rev(), requestId: 'r2-f07-rest-001', payload: { taskId: 't-bg-owner', attemptId: attId, implements: 'bg', acceptance: 'ac-1', excluded: 'none' } }, _meta: meta(engConv) })
const ver = await rt.callTool({ name: 'specodev_verify', arguments: { projectId, type: 'verification.run', expectedRevision: rev(), requestId: 'r2-f07-ver-bg-01', payload: { taskId: 't-bg-owner', attemptId: attId, snapshotId: 'snap-req', commandId: 'long', background: true } }, _meta: meta(engConv) })
if (!ver.structuredContent.ok) throw new Error('background verify failed ' + JSON.stringify(ver.structuredContent))
const result = ver.structuredContent.result
const activityId = result.activityId ?? result.verificationOperationId ?? null
if (result.background !== true) throw new Error('expected background handle ' + JSON.stringify(result))
// Hand back result WHILE background command is still running: must not settle attempt or release lock.
const handed = await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.result', expectedRevision: rev(), requestId: 'r2-f07-res-001', payload: { taskId: 't-bg-owner', attemptId: attId, status: 'completed', summary: 'handed back while bg command runs', evidenceIds: [] } }, _meta: meta(engConv) })
if (!handed.structuredContent.ok) throw new Error('task.result failed ' + JSON.stringify(handed.structuredContent))
let activity = null
for (let i = 0; i < 40; i += 1) {
  activity = rt.ledger.listExecutionActivities(projectId, { openOnly: true }).find(a => a.kind === 'verification' && a.attemptId === attId) ?? null
  if (activity?.hostPid && activity.hostPid > 0) break
  await new Promise(r => setTimeout(r, 50))
}
if (!activity?.hostPid) throw new Error('background child pid was not persisted ' + JSON.stringify(activity))
process.stdout.write(JSON.stringify({ type: 'READY', projectId, attemptId: attId, activityId: activity.id, childPid: activity.hostPid, generation: rt.ledger.getAttempt(projectId, attId).generation, rootConv, engConv }) + '\\n')
setInterval(() => {}, 1000)
`
  writeFileSync(helperPath, helperScript, 'utf8')
  let helper = null
  let rt2 = null
  let childPid = 0
  try {
    helper = spawn(process.execPath, [helperPath, env.workspace, env.dataDir, env.skillRoot], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    helper.stderr?.on('data', (chunk) => { stderr += String(chunk) })
    const ready = await new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => rejectPromise(new Error(`helper timeout; stdout=${stdout} stderr=${stderr}`)), 30000)
      helper.stdout?.on('data', (chunk) => {
        stdout += String(chunk)
        const line = stdout.split(/\r?\n/u).find((l) => l.trim().startsWith('{'))
        if (line) {
          clearTimeout(timer)
          try { resolvePromise(JSON.parse(line)) } catch { /* wait for full line */ }
        }
      })
      helper.once('exit', (code, signal) => {
        clearTimeout(timer)
        rejectPromise(new Error(`helper exited early code=${code} signal=${signal} stderr=${stderr}`))
      })
    })
    const { projectId, attemptId, activityId, generation, rootConv } = ready
    childPid = ready.childPid
    assert.equal(pidAlive(childPid), true, 'background verification child process must be alive before host interruption')

    // Real interruption: kill the host process, leaving the independent background command process alive.
    const exited = new Promise((resolvePromise) => helper.once('exit', resolvePromise))
    helper.kill('SIGKILL')
    await exited
    helper = null
    await waitFor(() => !pidAlive(ready.childPid) ? true : true, 100)
    assert.equal(pidAlive(childPid), true, 'background command must remain alive after host process killed')

    // Restart a fresh host runtime on the same data directory.
    rt2 = createAntigravityRuntime({ pluginRoot: agyRoot, dataDir: env.dataDir, skillRoots: [{ dir: env.skillRoot, source: 'custom' }] })
    const fenced = rt2.ledger.getAttempt(projectId, attemptId)
    assert.equal(rt2.ledger.getProject(projectId).state, 'resume_required', 'cold open must fence running project')
    // The member already handed back (task.result) before the host crashed, so the
    // attempt remains a terminal result with NO quiescence proof; it is still unsettled.
    assert.equal(fenced.state, 'completed')
    assert.equal(fenced.quiescentAt ?? null, null, 'old generation must NOT be settled on restart')
    const latestSnap = rt2.ledger.getLatestSnapshot(projectId, 'req-session')
    assert.ok(latestSnap)
    assert.throws(
      () => rt2.acceptance.assertRequirementAccepted(projectId, 'req-session', latestSnap.id),
      (err) => err?.code === 'RESOURCE_UNRESOLVED',
      'requirement acceptance must still reject the terminal unsettled generation after restart',
    )
    assert.equal(rt2.host.hasInFlightVerification({ projectId, attemptId }), true, 'live persisted background PID must keep verification in-flight')
    const openActs = rt2.ledger.listExecutionActivities(projectId, { openOnly: true })
    assert.ok(openActs.some((a) => a.id === activityId && a.hostPid === childPid), JSON.stringify(openActs))
    assert.equal(rt2.ledger.listEvidence(projectId).some((e) => e.status === 'passed' && e.commandId === 'long'), false, 'killed host must not have produced passed background evidence')

    // Resource lock must still exist in DB.
    const db = new DatabaseSync(rt2.paths.ledgerPath, { readOnly: true })
    const lockCount = () => db.prepare('SELECT COUNT(*) AS c FROM resource_locks WHERE project_id = ? AND attempt_id = ?').get(projectId, attemptId).c
    assert.ok(lockCount() > 0, 'resource lock must remain held for unsettled old generation')
    db.close()

    // Known live process: manual unlock MUST be refused (even with concrete user basis).
    const attemptNow = rt2.ledger.getAttempt(projectId, attemptId)
    const blocked = await rt2.callTool({
      name: 'specodev_ui_confirm_quiescence',
      arguments: {
        projectId, expectedRevision: rt2.ledger.getProject(projectId).revision,
        requestId: 'r2-f07-confirm-blocked', attemptId, expectedGeneration: attemptNow.generation,
        reason: '已核对后台验证子进程仍在运行，尝试解锁应被拒绝',
      },
      _meta: { 'antigravity.google/conversation_id': rootConv },
    })
    assert.equal(blocked.isError, true, JSON.stringify(blocked.structuredContent))
    assert.equal(blocked.structuredContent.error.code, 'RECOVERY_UNSETTLED')
    assert.equal(rt2.ledger.getAttempt(projectId, attemptId).quiescentAt ?? null, null, 'blocked manual unlock must not settle attempt')
    const db2 = new DatabaseSync(rt2.paths.ledgerPath, { readOnly: true })
    assert.ok(db2.prepare('SELECT COUNT(*) AS c FROM resource_locks WHERE project_id = ? AND attempt_id = ?').get(projectId, attemptId).c > 0)
    db2.close()

    // Wait for child process to really exit (abort signal from refused confirmation or external wait).
    const dead = await waitFor(() => !pidAlive(childPid), 10000, 100)
    assert.equal(dead, true, 'background verification process should have exited/been terminated')
    // Restarted host observes dead PID, marks activity unknown-settled, but attempt still needs audited user confirmation.
    assert.equal(rt2.host.hasInFlightVerification({ projectId, attemptId }), false)
    const afterDead = rt2.ledger.getAttempt(projectId, attemptId)
    assert.equal(afterDead.quiescentAt ?? null, null, 'real exit does not auto-settle old generation')
    const settled = await rt2.callTool({
      name: 'specodev_ui_confirm_quiescence',
      arguments: {
        projectId, expectedRevision: rt2.ledger.getProject(projectId).revision,
        requestId: 'r2-f07-confirm-ok', attemptId, expectedGeneration: generation,
        reason: '已核实后台验证进程 PID 已退出且终端无残留子进程，执行代次可结算',
      },
      _meta: { 'antigravity.google/conversation_id': rootConv },
    })
    assert.equal(settled.structuredContent.ok, true, JSON.stringify(settled.structuredContent))
    const finalAttempt = rt2.ledger.getAttempt(projectId, attemptId)
    assert.ok(finalAttempt.quiescentAt != null)
    assert.equal(finalAttempt.state, 'completed')
    assert.equal(rt2.ledger.listAttempts(projectId).some((a) => a.quiescentAt == null), false)
    const db3 = new DatabaseSync(rt2.paths.ledgerPath, { readOnly: true })
    assert.equal(db3.prepare('SELECT COUNT(*) AS c FROM resource_locks WHERE project_id = ? AND attempt_id = ?').get(projectId, attemptId).c, 0)
    db3.close()
  } finally {
    if (helper && !helper.killed) {
      try { helper.kill('SIGKILL') } catch { /* ignore */ }
    }
    if (childPid && pidAlive(childPid)) {
      try { process.kill(childPid, 'SIGKILL') } catch { /* ignore */ }
    }
    try { rt2?.close() } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 200))
    env.cleanup()
  }
})
