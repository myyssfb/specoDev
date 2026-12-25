import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createAcceptance } from '../src/core/acceptance.js'
import { computeVerifyCommandDigest, sha256, stableStringify } from '../src/core/contracts.js'
import { openLedger } from '../src/core/ledger.js'
import { createEvidenceStore, redactSensitiveText } from '../src/host/evidence.js'
import { createAntigravityRuntime } from '../hosts/antigravity/server/mcp-server.js'
import { evaluatePreToolUse } from '../hosts/antigravity/server/policy.js'
import { readWorkspaceMemory } from '../hosts/antigravity/server/workspace-memory.js'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const agyRoot = join(repoRoot, 'hosts', 'antigravity')

function meta(c) {
  return { 'antigravity.google/conversation_id': c }
}

function makeEnv(prefix = 'specodev-p2-', execCommand = null) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const skillRoot = join(root, 'skills')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  mkdirSync(join(workspace, '.specodev'), { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(skillRoot, { recursive: true })
  writeFileSync(join(workspace, 'src', 'calc.js'), 'export function add(a, b) { return a + b }\n', 'utf8')
  writeFileSync(join(workspace, '.specodev', 'constitution.md'), '# Constitution v1\n- Validate finite numbers\n', 'utf8')
  const skillDir = join(skillRoot, 'corp-guard')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    '---\nname: corp-guard\ndescription: Corp guardrails\n---\n# Corp Guard v1\n- Must reject NaN\n',
    'utf8',
  )
  return {
    root,
    workspace,
    dataDir,
    skillRoot,
    execCommand,
    cleanup() {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }) } catch { /* ignore */ }
    },
  }
}

async function bootFixture(env, { capabilities = ['dispatch', 'workspace_write', 'verification', 'github_push', 'github_pr'] } = {}) {
  const rt = createAntigravityRuntime({
    pluginRoot: agyRoot,
    dataDir: env.dataDir,
    skillRoots: [env.skillRoot],
    execCommand: env.execCommand ?? (async () => ({ exitCode: 0, stdout: 'ok', stderr: '' })),
  })
  const rootConv = 'conv-p2-root'
  const capConv = 'conv-p2-cap'

  rt.runtimeStore.recordWorkspace({ sessionId: rootConv, workspace: env.workspace, source: 'host_workspace_paths' })
  const prep = await rt.callTool({
    name: 'specodev_session',
    arguments: {
      action: 'prepare',
      expectedRevision: 0,
      requestId: 'p2-prep-0001',
      draft: {
        name: 'P2Fix',
        goal: 'Verify F07-F10',
        requirement: {
          title: 'Finite add',
          sourceRefs: ['doc:spec-v1'],
          acceptanceCriteria: [{ id: 'ac-1', text: 'add returns finite sum', commandIds: ['unit'] }],
        },
        roleSkills: { engineer: ['corp-guard'], reviewer: ['corp-guard'] },
        capabilities,
        models: {
          default: { provider: 'antigravity', model: 'flash' },
          roles: {
            captain: { provider: 'antigravity', model: 'inherit' },
            engineer: { provider: 'antigravity', model: 'flash' },
            reviewer: { provider: 'antigravity', model: 'flash' },
            critic: { provider: 'antigravity', model: 'inherit' },
          },
        },
        team: { mode: 'adaptive', maxEngineers: 1, maxReviewers: 1, maxCritics: 1, autoScale: true, continuousMembers: true },
      },
    },
    _meta: meta(rootConv),
  })
  assert.equal(prep.structuredContent.ok, true, JSON.stringify(prep.structuredContent))
  const started = await rt.callTool({
    name: 'specodev_ui_start_team',
    arguments: {
      requestId: 'p2-start-0001',
      expectedDraftRevision: prep.structuredContent.draft.revision,
      draftDigest: prep.structuredContent.draft.digest,
      capabilities,
    },
    _meta: meta(rootConv),
  })
  assert.equal(started.structuredContent.ok, true, JSON.stringify(started.structuredContent))
  const projectId = started.structuredContent.launch.projectId
  const getRev = () => rt.ledger.getProject(projectId).revision

  evaluatePreToolUse({
    rawEvent: {
      hookEventName: 'PreToolUse',
      conversationId: capConv,
      lastUserInput: started.structuredContent.launch.captainMarker,
      toolCall: { name: 'mcp_specodev_specodev_specodev_snapshot', args: { projectId } },
    },
    runtimeStore: rt.runtimeStore,
    ledger: rt.ledger,
    onCaptainBound({ projectId: pid, memberId, sessionId, operationId }) {
      rt.control.confirmCaptainLaunch({ projectId: pid, memberId, sessionId, operationId })
    },
  })

  const bindMember = (conv, brief, memberId) => evaluatePreToolUse({
    rawEvent: {
      hookEventName: 'PreToolUse',
      conversationId: conv,
      lastUserInput: brief,
      toolCall: { name: 'mcp_specodev_specodev_specodev_snapshot', args: { projectId } },
    },
    runtimeStore: rt.runtimeStore,
    ledger: rt.ledger,
    onMemberBound({ projectId: pid, attemptId, sessionId, nonce }) {
      const p = rt.ledger.getProject(pid)
      rt.ledger.recordDispatchAccepted({ projectId: pid, expectedRevision: p.revision, attemptId, hostMessageId: nonce, sessionId })
      rt.ledger.markMemberSession({ projectId: pid, memberId, sessionId })
    },
  })

  return { rt, projectId, getRev, rootConv, capConv, bindMember }
}

// ============================================================================
// F07: Handback MUST NOT auto-settle quiescence; G2 blocks unsettled terminal attempts;
// cross-process open execution_activity blocks settlement
// ============================================================================
test('F07: task.result only records result and keeps attempt unsettled until trusted host Stop hook; G2 rejects unsettled completed attempt; live cross-process activity blocks settlement', async () => {
  const env = makeEnv('specodev-f07-')
  const { rt, projectId, getRev, rootConv, capConv, bindMember } = await bootFixture(env)
  let childProc = null
  try {
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'f07-sc-eng01', payload: { role: 'engineer', count: 1, reason: 'impl' } }, _meta: meta(capConv) })
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'f07-sc-rev01', payload: { role: 'reviewer', count: 1, reason: 'review' } }, _meta: meta(capConv) })
    const engId = rt.ledger.listMembers(projectId).find((m) => m.role === 'engineer').id
    const revId = rt.ledger.listMembers(projectId).find((m) => m.role === 'reviewer').id

    await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'f07-add-imp1',
        payload: {
          id: 't-impl', requirementId: 'req-session', title: 'Impl', kind: 'implementation',
          inScope: ['src/calc.js'],
          acceptanceCriteria: [{ id: 'ac-1', text: 'add returns finite sum', commandIds: ['unit'] }],
          verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'] }],
        },
      },
      _meta: meta(capConv),
    })
    const dispImp = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'f07-disp-im1', payload: { taskId: 't-impl', memberId: engId } }, _meta: meta(capConv) })
    const attImp = dispImp.structuredContent.result.attemptId
    const engConv = 'conv-f07-eng'
    bindMember(engConv, dispImp.structuredContent.result.launch.launchBrief, engId)
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.restate', expectedRevision: getRev(), requestId: 'f07-rest-im1', payload: { taskId: 't-impl', attemptId: attImp, implements: 'add', acceptance: 'ac-1', excluded: 'none' } }, _meta: meta(engConv) })
    const ver = await rt.callTool({ name: 'specodev_verify', arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'f07-ver-0001', payload: { taskId: 't-impl', attemptId: attImp, snapshotId: 'snap-req', commandId: 'unit' } }, _meta: meta(engConv) })
    const evId = ver.structuredContent.result.evidenceId
    const snapId = ver.structuredContent.result.snapshotId

    // qstop: Normal task.result handback with NO in-flight verification MUST NOT auto-settle quiescence!
    const resImp = await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.result', expectedRevision: getRev(), requestId: 'f07-res-imp1',
        payload: { taskId: 't-impl', attemptId: attImp, status: 'completed', summary: 'done', evidenceIds: [evId] },
      },
      _meta: meta(engConv),
    })
    assert.equal(resImp.structuredContent.ok, true, JSON.stringify(resImp.structuredContent))
    assert.equal(resImp.structuredContent.result.quiescenceRequired, true, 'handback must report quiescenceRequired=true')
    assert.equal(resImp.structuredContent.result.unsettledAttemptId, attImp)
    const attAfterHandback = rt.ledger.getAttempt(projectId, attImp)
    assert.equal(attAfterHandback.state, 'completed')
    assert.equal(attAfterHandback.quiescentAt ?? null, null, 'qstop: task.result must NOT auto-fill quiescentAt')

    // F08: Backend rejects empty, short, generic, and old auto-filled template reasons!
    const badReasons = [
      '',
      'ok',
      'done',
      'stopped',
      'confirmed',
      '确认已退出',
      `用户在侧栏确认 ${attImp}（第 1 次执行）已退出`,
      `用户在侧栏确认 t-impl（第 ${attAfterHandback.generation} 次执行）已退出`,
      '用户已在 Antigravity 中核实 t-impl（第 1 次执行）已退出',
    ]
    for (let i = 0; i < badReasons.length; i += 1) {
      const bad = await rt.callTool({
        name: 'specodev_ui_confirm_quiescence',
        arguments: {
          projectId, expectedRevision: getRev(), requestId: `f07-bad-r-${String(i).padStart(4, '0')}`,
          attemptId: attImp, expectedGeneration: attAfterHandback.generation, reason: badReasons[i],
        },
        _meta: meta(rootConv),
      })
      assert.equal(bad.isError, true, `bad reason '${badReasons[i]}' must be rejected`)
      assert.equal(bad.structuredContent.error.code, 'INVALID_INPUT', JSON.stringify(bad.structuredContent))
    }

    // Cross-process in-flight verification: insert persistent running execution_activity tied to a LIVE child PID!
    childProc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' })
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 150))
    const liveAct = rt.ledger.recordExecutionActivityStart({
      projectId, attemptId: attImp, taskId: 't-impl', memberId: engId, kind: 'verification',
      operationId: 'unit', hostPid: childProc.pid,
    })
    assert.equal(rt.host.hasInFlightVerification({ projectId, attemptId: attImp }), true, 'persistent live activity must count as in-flight')
    const blockedByActivity = await rt.callTool({
      name: 'specodev_ui_confirm_quiescence',
      arguments: {
        projectId, expectedRevision: getRev(), requestId: 'f07-act-block01',
        attemptId: attImp, expectedGeneration: attAfterHandback.generation,
        reason: '已核实当前终端有残留验证子进程仍在运行，等待其退出',
      },
      _meta: meta(rootConv),
    })
    assert.equal(blockedByActivity.isError, true)
    assert.equal(blockedByActivity.structuredContent.error.code, 'RECOVERY_UNSETTLED')

    // Kill the child process and settle the activity cleanly
    childProc.kill('SIGTERM')
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 150))
    childProc = null
    rt.ledger.recordExecutionActivityEnd({ projectId, id: liveAct.id, state: 'exited', exitProof: { source: 'test_cleanup' } })
    assert.equal(rt.host.hasInFlightVerification({ projectId, attemptId: attImp }), false)

    // F08 positive: Concrete observed basis succeeds via D04 user confirmation
    const confOk = await rt.callTool({
      name: 'specodev_ui_confirm_quiescence',
      arguments: {
        projectId, expectedRevision: getRev(), requestId: 'f07-user-ok001',
        attemptId: attImp, expectedGeneration: attAfterHandback.generation,
        reason: '已核对 Antigravity 子代理会话已关闭且终端无残留验证进程',
      },
      _meta: meta(rootConv),
    })
    assert.equal(confOk.structuredContent.ok, true, JSON.stringify(confOk.structuredContent))
    assert.ok(rt.ledger.getAttempt(projectId, attImp).quiescentAt != null)

    // Now test qunsettled (G2): create review, finalize pass, but DO NOT settle reviewer attempt!
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'f07-add-rev1', payload: { id: 't-rev', requirementId: 'req-session', title: 'Rev', kind: 'review', dependencies: ['t-impl'] } }, _meta: meta(capConv) })
    const dispRev = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'f07-disp-rv1', payload: { taskId: 't-rev', memberId: revId } }, _meta: meta(capConv) })
    const attRev = dispRev.structuredContent.result.attemptId
    const mountedRefs = (dispRev.structuredContent.result.launch.mountedNormativeRefs ?? []).map((r) => ({ kind: r.kind, name: r.name, contentDigest: r.contentDigest }))
    const revConv = 'conv-f07-rev'
    bindMember(revConv, dispRev.structuredContent.result.launch.launchBrief, revId)

    const draft = await rt.callTool({
      name: 'specodev_review',
      arguments: {
        projectId, type: 'review.draft', expectedRevision: getRev(), requestId: 'f07-draft-01',
        payload: {
          taskId: 't-rev', attemptId: attRev, snapshotId: snapId,
          criteria: [{
            criterionId: 'ac-1', status: 'passed', commandIds: ['unit'], evidenceIds: [evId],
            reason: 'verified finite sum', businessBasis: 'matches ac-1', normativeCheck: 'checked constitution',
          }],
          findings: [], normativeRefs: mountedRefs, evidenceIds: [evId],
        },
      },
      _meta: meta(revConv),
    })
    const fin = await rt.callTool({
      name: 'specodev_review',
      arguments: { projectId, type: 'review.finalize', expectedRevision: getRev(), requestId: 'f07-fin-0001', payload: { draftId: draft.structuredContent.result.review.id, verdict: 'pass', reason: 'passed', evidenceIds: [evId] } },
      _meta: meta(revConv),
    })
    assert.equal(fin.structuredContent.ok, true, JSON.stringify(fin.structuredContent))
    assert.equal(fin.structuredContent.result.quiescenceRequired, true, 'reviewer finalize must also require quiescence settlement')

    // qunsettled: Requirement acceptance MUST fail with RESOURCE_UNRESOLVED while reviewer attempt is unsettled!
    assert.throws(
      () => rt.acceptance.assertRequirementAccepted(projectId, 'req-session', snapId),
      (err) => err?.code === 'RESOURCE_UNRESOLVED' && /unsettled/u.test(err.message),
      'G2 must reject requirement with terminal unsettled attempt',
    )

    // Trusted host Stop hook for reviewer settles quiescence, releases locks, and archives accepted requirement!
    const stopResult = await rt.handleStopHook({ conversationId: revConv, rawEvent: { hookEventName: 'Stop' } })
    assert.ok(stopResult.settledAttemptIds.includes(attRev), JSON.stringify(stopResult))
    assert.ok(rt.ledger.getAttempt(projectId, attRev).quiescentAt != null)
    assert.equal(rt.acceptance.assertRequirementAccepted(projectId, 'req-session', snapId).taskIds.length, 1)
    assert.ok(stopResult.archivedRequirements.length >= 1, 'Stop hook settlement must trigger post-acceptance archive once G2 passes')
    assert.equal(
      readWorkspaceMemory(env.workspace, { ledger: rt.ledger, acceptance: rt.acceptance }).specs.filter((s) => s.status === 'accepted').length,
      1,
    )
  } finally {
    if (childProc && !childProc.killed) {
      try { childProc.kill('SIGTERM') } catch { /* ignore */ }
    }
    rt.close()
    env.cleanup()
  }
})

// ============================================================================
// F08: UI source and built panel.html never auto-fill quiescence reason
// ============================================================================
test('F08: sidebar UI requires explicit user-entered quiescence basis and status check (no auto-filled template)', () => {
  const appSrc = readFileSync(join(agyRoot, 'app-build', 'src', 'App.jsx'), 'utf8')
  assert.equal(/用户在侧栏确认.*已退出/u.test(appSrc), false, 'App.jsx must not auto-synthesize quiescence reason')
  assert.equal(/用户已在\\s*Antigravity\\s*中核实/u.test(appSrc), false)
  assert.match(appSrc, /quiescenceReasons\[item\.attemptId\]/u)
  assert.match(appSrc, /meaningfulLen\s*>=\s*10/u)
  assert.match(appSrc, /quiescenceChecks\[item\.attemptId\]/u)
  const panelHtml = readFileSync(join(agyRoot, 'ui', 'panel.html'), 'utf8')
  assert.equal(panelHtml.includes('用户在侧栏确认'), false, 'built panel.html must not contain auto-fill template')
  assert.equal(panelHtml.includes('用户已在 Antigravity 中核实'), false)
})

// ============================================================================
// F10: Hyphenated X-Api-Key and quoted multi-word fake secret straddling 3000-char
// chunk boundary is redacted across raw log on disk, preview, paginated chunks,
// archive memory, and project.export
// ============================================================================
test('F10: hyphenated X-Api-Key with quoted spaces at 3000-char chunk boundary is redacted everywhere (disk log, preview, pagination, memory, archive, export)', async () => {
  const fakeSecret = 'fake secret value with spaces 9876543210'
  const padBefore = 'A'.repeat(2965)
  const padAfter = 'B'.repeat(200)
  const fakeOutput = `${padBefore}\nX-Api-Key: "${fakeSecret}"\nX-Auth-Token: "another fake token value"\nAuthorization: Bearer fake_bearer_token_1234567890\n${padAfter}`
  // Verify boundary truly straddles 3000 chars!
  const idx = fakeOutput.indexOf(fakeSecret)
  assert.ok(idx < 3000 && idx + fakeSecret.length > 3000, `expected secret around 3000 boundary, got ${idx}`)

  // Unit redaction check for hyphenated and header-quoted forms
  const unitRedacted = redactSensitiveText(fakeOutput)
  assert.equal(unitRedacted.includes(fakeSecret), false)
  assert.equal(unitRedacted.includes('another fake token value'), false)
  assert.equal(unitRedacted.includes('fake_bearer_token_1234567890'), false)
  assert.equal(redactSensitiveText('curl -H "X-Api-Key: inline fake header value"').includes('inline fake header value'), false)
  assert.equal(redactSensitiveText('Private-Key: "fake private key material"').includes('fake private key material'), false)

  const env = makeEnv('specodev-f10-', async () => ({ exitCode: 0, stdout: fakeOutput, stderr: '' }))
  const { rt, projectId, getRev, capConv, bindMember } = await bootFixture(env)
  try {
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'f10-sc-eng01', payload: { role: 'engineer', count: 1, reason: 'impl' } }, _meta: meta(capConv) })
    const engId = rt.ledger.listMembers(projectId).find((m) => m.role === 'engineer').id

    await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'f10-add-imp1',
        payload: {
          id: 't-impl', requirementId: 'req-session', title: 'Impl', kind: 'implementation',
          inScope: ['src/calc.js'],
          acceptanceCriteria: [{ id: 'ac-1', text: 'add returns finite sum', commandIds: ['unit'] }],
          verifyCommands: [{ id: 'unit', executable: 'node', args: ['-e', '0'] }],
        },
      },
      _meta: meta(capConv),
    })
    const disp = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'f10-disp-im1', payload: { taskId: 't-impl', memberId: engId } }, _meta: meta(capConv) })
    const attId = disp.structuredContent.result.attemptId
    const engConv = 'conv-f10-eng'
    bindMember(engConv, disp.structuredContent.result.launch.launchBrief, engId)
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.restate', expectedRevision: getRev(), requestId: 'f10-rest-im1', payload: { taskId: 't-impl', attemptId: attId, implements: 'add', acceptance: 'ac-1', excluded: 'none' } }, _meta: meta(engConv) })

    const ver = await rt.callTool({
      name: 'specodev_verify',
      arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'f10-ver-0001', payload: { taskId: 't-impl', attemptId: attId, snapshotId: 'snap-req', commandId: 'unit' } },
      _meta: meta(engConv),
    })
    assert.equal(ver.structuredContent.ok, true, JSON.stringify(ver.structuredContent))
    const evId = ver.structuredContent.result.evidenceId
    const receipt = rt.evidenceStore.get(evId)
    const artifactAbs = join(rt.evidenceStore.artifactRoot, receipt.artifactRefs[0].relativePath)

    // 1. Raw log on disk
    const rawOnDisk = readFileSync(artifactAbs, 'utf8')
    assert.equal(rawOnDisk.includes(fakeSecret), false, 'raw log on disk must redact X-Api-Key quoted value')
    assert.equal(rawOnDisk.includes('another fake token value'), false, 'raw log on disk must redact X-Auth-Token')
    assert.equal(rawOnDisk.includes('fake_bearer_token_1234567890'), false, 'raw log on disk must redact Bearer token')

    // 2. Preview
    const preview = rt.evidenceStore.readArtifactPreview(receipt.artifactRefs, { maxChars: 4000 })
    assert.ok(preview)
    assert.equal(preview.text.includes(fakeSecret), false)
    assert.equal(preview.text.includes('another fake token value'), false)

    // 3. Paginated evidence_output (2 chunks concatenated)
    const page1 = await rt.callTool({
      name: 'specodev_snapshot',
      arguments: { projectId, section: 'evidence_output', evidenceId: evId, offset: 0, maxChars: 3000 },
      _meta: meta(engConv),
    })
    const c1 = page1.structuredContent.chunk
    assert.ok(c1 && c1.hasMore === true, JSON.stringify(page1.structuredContent))
    const page2 = await rt.callTool({
      name: 'specodev_snapshot',
      arguments: { projectId, section: 'evidence_output', evidenceId: evId, offset: c1.nextOffset, maxChars: 3000 },
      _meta: meta(engConv),
    })
    const c2 = page2.structuredContent.chunk
    const combined = `${c1.text}${c2.text}`
    assert.equal(combined.includes(fakeSecret), false, 'combined pages must not leak secret')
    assert.equal(combined.includes('another fake token value'), false)
    assert.equal(combined.includes('fake_bearer_token_1234567890'), false)
    assert.ok(combined.includes('[REDACTED]'))

    // 4. Workspace memory & project.export redaction
    const mem = readWorkspaceMemory(env.workspace, { ledger: rt.ledger, acceptance: rt.acceptance })
    assert.equal(JSON.stringify(mem).includes(fakeSecret), false)
    const exp = await rt.callTool({
      name: 'specodev_ui_action',
      arguments: { projectId, type: 'project.export', expectedRevision: getRev(), requestId: 'f10-export-01', payload: { format: 'json' } },
      _meta: meta('conv-p2-root'),
    })
    assert.equal(exp.structuredContent.ok, true)
    assert.ok(exp.structuredContent.result.exportData)
    assert.equal(JSON.stringify(exp.structuredContent.result.exportData).includes(fakeSecret), false, 'project.export must redact secrets')
  } finally {
    rt.close()
    env.cleanup()
  }
})
