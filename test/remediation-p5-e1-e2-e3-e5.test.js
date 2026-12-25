import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { LedgerError, computeVerifyCommandDigest } from '../src/core/contracts.js'
import { createControl } from '../src/core/control.js'
import { openLedger } from '../src/core/ledger.js'
import { createScheduler } from '../src/core/scheduler.js'
import { createAntigravityRuntime } from '../hosts/antigravity/server/mcp-server.js'
import { evaluatePreToolUse } from '../hosts/antigravity/server/policy.js'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const agyRoot = join(repoRoot, 'hosts', 'antigravity')

function makeEnv(prefix = 'specodev-p5-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const skillRoot = join(root, 'skills')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  mkdirSync(join(workspace, 'test'), { recursive: true })
  mkdirSync(join(workspace, '.specodev'), { recursive: true })
  mkdirSync(join(workspace, '.agents', 'skills'), { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(skillRoot, { recursive: true })
  writeFileSync(join(workspace, '.specodev', 'constitution.md'), '# Constitution\n- Never fabricate verification outcomes\n', 'utf8')
  return {
    root, workspace, dataDir, skillRoot,
    cleanup() {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }) } catch { /* ignore */ }
    },
  }
}

function meta(c) {
  return { 'antigravity.google/conversation_id': c }
}

async function bootTeam(rt, { rootConv, capConv, workspace, capabilities = ['dispatch', 'workspace_write', 'verification'], requirement, roleSkills = {}, maxEngineers = 2 }) {
  rt.runtimeStore.recordWorkspace({ sessionId: rootConv, workspace, source: 'host_workspace_paths' })
  const prep = await rt.callTool({
    name: 'specodev_session',
    arguments: {
      action: 'prepare',
      expectedRevision: 0,
      requestId: `p5-prep-${Date.now().toString(36)}`,
      draft: {
        name: 'P5Accept',
        goal: 'P5 scenario verification',
        requirement,
        capabilities,
        ...(Object.keys(roleSkills).length > 0 ? { roleSkills } : {}),
        models: {
          default: { provider: 'antigravity', model: 'flash' },
          roles: {
            captain: { provider: 'antigravity', model: 'inherit' },
            engineer: { provider: 'antigravity', model: 'flash' },
            reviewer: { provider: 'antigravity', model: 'flash' },
            critic: { provider: 'antigravity', model: 'inherit' },
          },
        },
        team: { mode: 'adaptive', maxEngineers, maxReviewers: 1, maxCritics: 1, autoScale: true, continuousMembers: true },
      },
    },
    _meta: meta(rootConv),
  })
  assert.equal(prep.structuredContent.ok, true, JSON.stringify(prep.structuredContent))
  const started = await rt.callTool({
    name: 'specodev_ui_start_team',
    arguments: {
      requestId: `p5-start-${Date.now().toString(36)}`,
      expectedDraftRevision: prep.structuredContent.draft.revision,
      draftDigest: prep.structuredContent.draft.digest,
      capabilities,
    },
    _meta: meta(rootConv),
  })
  assert.equal(started.structuredContent.ok, true, JSON.stringify(started.structuredContent))
  const projectId = started.structuredContent.launch.projectId
  evaluatePreToolUse({
    rawEvent: {
      hookEventName: 'PreToolUse', conversationId: capConv,
      lastUserInput: started.structuredContent.launch.captainMarker,
      toolCall: { name: 'mcp_specodev_specodev_specodev_snapshot', args: { projectId } },
    },
    runtimeStore: rt.runtimeStore,
    ledger: rt.ledger,
    onCaptainBound({ projectId: pid, memberId, sessionId, operationId }) {
      rt.control.confirmCaptainLaunch({ projectId: pid, memberId, sessionId, operationId })
    },
  })
  return { projectId }
}

function bindMember(rt, { conv, brief, projectId, memberId }) {
  return evaluatePreToolUse({
    rawEvent: {
      hookEventName: 'PreToolUse', conversationId: conv, lastUserInput: brief,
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
}

function launchBriefOf(res) {
  return res.structuredContent.result.launch?.launchBrief
    ?? res.structuredContent.result.invocation?.launchBrief
    ?? ''
}

function mountedRefsOf(res) {
  const refs = res.structuredContent.result.launch?.mountedNormativeRefs
    ?? res.structuredContent.result.invocation?.mountedNormativeRefs
    ?? []
  return refs.map((r) => ({ kind: r.kind, name: r.name, contentDigest: r.contentDigest }))
}

// ============================================================================
// E1-1/E1-2/S01-02: prepare -> edit draft -> stale digest rejected -> double start creates one team
// ============================================================================
test('P5 E1-1 + E1-2 + S01-02: modified draft rejects stale start digest; duplicate start request creates only one team', async () => {
  const env = makeEnv('specodev-p5-e1-')
  const rt = createAntigravityRuntime({ pluginRoot: agyRoot, dataDir: env.dataDir, skillRoots: [{ dir: env.skillRoot, source: 'custom' }] })
  const rootConv = 'conv-p5-e1-root'
  try {
    rt.runtimeStore.recordWorkspace({ sessionId: rootConv, workspace: env.workspace, source: 'host_workspace_paths' })
    const baseDraft = {
      name: 'E1 Draft', goal: 'verify stale digest and double start',
      requirement: { title: 'Req', acceptanceCriteria: [{ id: 'ac-1', text: 'ok', commandIds: ['unit'] }] },
      capabilities: ['dispatch', 'workspace_write', 'verification'],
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
    }
    const p1 = await rt.callTool({ name: 'specodev_session', arguments: { action: 'prepare', expectedRevision: 0, requestId: 'e1-prep-1', draft: baseDraft }, _meta: meta(rootConv) })
    assert.equal(p1.structuredContent.ok, true, JSON.stringify(p1.structuredContent))
    const d1 = p1.structuredContent.draft
    const p2 = await rt.callTool({ name: 'specodev_session', arguments: { action: 'prepare', expectedRevision: d1.revision, requestId: 'e1-prep-2', draft: { ...baseDraft, goal: 'edited goal after preview' } }, _meta: meta(rootConv) })
    assert.equal(p2.structuredContent.ok, true, JSON.stringify(p2.structuredContent))
    const d2 = p2.structuredContent.draft

    // Clicking old draft confirmation MUST fail
    const staleStart = await rt.callTool({
      name: 'specodev_ui_start_team',
      arguments: { requestId: 'e1-start-stale', expectedDraftRevision: d1.revision, draftDigest: d1.digest, capabilities: ['dispatch', 'workspace_write', 'verification'] },
      _meta: meta(rootConv),
    })
    assert.equal(staleStart.isError, true)
    assert.equal(staleStart.structuredContent.error.code, 'DRAFT_STALE')
    assert.equal(rt.ledger.listProjects().length, 0)

    // Valid draft start succeeds once; repeating same request creates no second team
    const startArgs = { requestId: 'e1-start-ok', expectedDraftRevision: d2.revision, draftDigest: d2.digest, capabilities: ['dispatch', 'workspace_write', 'verification'] }
    const okStart = await rt.callTool({ name: 'specodev_ui_start_team', arguments: startArgs, _meta: meta(rootConv) })
    assert.equal(okStart.structuredContent.ok, true, JSON.stringify(okStart.structuredContent))
    const replay = await rt.callTool({ name: 'specodev_ui_start_team', arguments: startArgs, _meta: meta(rootConv) })
    assert.equal(replay.structuredContent.ok, true, JSON.stringify(replay.structuredContent))
    assert.equal(rt.ledger.listProjects().length, 1)
  } finally {
    rt.close()
    env.cleanup()
  }
})

// ============================================================================
// E2-1: missing task skill blocks dispatch, restoring passes with role+task skills
// ============================================================================
test('P5 E2-1: missing task skill blocks dispatch with SKILL_MISSING; restoring it mounts both role and task skills', async () => {
  const env = makeEnv('specodev-p5-e2skill-')
  const skillDir = join(env.workspace, '.agents', 'skills', 'contract-types')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: contract-types\ndescription: shared contract\n---\n# Contract\n- amount-unit enum {CNY,USD}\n', 'utf8')
  mkdirSync(join(env.workspace, '.agents', 'skills', 'pricing-quality'), { recursive: true })
  writeFileSync(join(env.workspace, '.agents', 'skills', 'pricing-quality', 'SKILL.md'), '---\nname: pricing-quality\ndescription: pricing guard\n---\n# Red Line\n- reject non-finite values\n', 'utf8')
  const rt = createAntigravityRuntime({ pluginRoot: agyRoot, dataDir: env.dataDir, skillRoots: [{ dir: join(env.workspace, '.agents', 'skills'), source: 'workspace' }, { dir: env.skillRoot, source: 'custom' }] })
  const rootConv = 'conv-p5-e2s-root'
  const capConv = 'conv-p5-e2s-cap'
  try {
    const { projectId } = await bootTeam(rt, {
      rootConv, capConv, workspace: env.workspace,
      requirement: { title: 'Shared contract', acceptanceCriteria: [{ id: 'ac-1', text: 'ok', commandIds: ['unit'] }] },
      roleSkills: { engineer: ['pricing-quality'], reviewer: ['pricing-quality'] },
    })
    const getRev = () => rt.ledger.getProject(projectId).revision
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'e2s-sc-eng', payload: { role: 'engineer', count: 2, reason: 'two implementers sharing contract' } }, _meta: meta(capConv) })
    const engMembers = rt.ledger.listMembers(projectId).filter((m) => m.role === 'engineer')
    assert.equal(engMembers.length, 2, 'scenario requires two real implementers')
    const [engId, engId2] = engMembers.map((m) => m.id)
    assert.notEqual(engId, engId2)
    for (const [taskId, scope, reqId] of [['t-contract', 'src/contract-a.js', 'e2s-add-1'], ['t-contract-b', 'src/contract-b.js', 'e2s-add-2']]) {
      const added = await rt.callTool({
        name: 'specodev_task',
        arguments: {
          projectId, type: 'task.add', expectedRevision: getRev(), requestId: reqId,
          payload: {
            id: taskId, requirementId: 'req-session', title: `Shared contract task ${taskId}`, kind: 'implementation',
            skills: ['contract-types'], inScope: [scope],
            acceptanceCriteria: [{ id: 'ac-1', text: 'ok', commandIds: ['unit'] }],
            verifyCommands: [{ id: 'unit', executable: process.execPath, args: ['-e', '0'] }],
          },
        },
        _meta: meta(capConv),
      })
      assert.equal(added.structuredContent.ok, true, JSON.stringify(added.structuredContent))
    }
    // Missing shared contract skill blocks dispatch
    rmSync(join(skillDir, 'SKILL.md'), { force: true })
    const blocked = await rt.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'e2s-disp-missing', payload: { taskId: 't-contract', memberId: engId } },
      _meta: meta(capConv),
    })
    assert.equal(blocked.isError, true)
    assert.equal(blocked.structuredContent.error.code, 'SKILL_MISSING')
    assert.match(blocked.structuredContent.error.message, /contract-types/u)
    assert.equal(rt.ledger.listAttempts(projectId).filter((a) => a.state === 'active' && ['t-contract', 't-contract-b'].includes(a.taskId)).length, 0)
    assert.notEqual(rt.ledger.getTask(projectId, 't-contract').state, 'running')

    // Restore shared skill -> both implementers receive full role + task skill refs and independent attempts
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: contract-types\ndescription: shared contract\n---\n# Contract\n- amount-unit enum {CNY,USD}\n- error sample: 400 INVALID_UNIT\n', 'utf8')
    const dispA = await rt.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'e2s-disp-ok-a', payload: { taskId: 't-contract', memberId: engId } },
      _meta: meta(capConv),
    })
    const dispB = await rt.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'e2s-disp-ok-b', payload: { taskId: 't-contract-b', memberId: engId2 } },
      _meta: meta(capConv),
    })
    assert.equal(dispA.structuredContent.ok, true, JSON.stringify(dispA.structuredContent))
    assert.equal(dispB.structuredContent.ok, true, JSON.stringify(dispB.structuredContent))
    assert.notEqual(dispA.structuredContent.result.attemptId, dispB.structuredContent.result.attemptId)
    const refsA = mountedRefsOf(dispA)
    const refsB = mountedRefsOf(dispB)
    for (const refs of [refsA, refsB]) {
      assert.ok(refs.some((r) => r.name === 'pricing-quality'), JSON.stringify(refs))
      assert.ok(refs.some((r) => r.name === 'contract-types'), JSON.stringify(refs))
    }
    assert.equal(refsA.find((r) => r.name === 'contract-types').contentDigest, refsB.find((r) => r.name === 'contract-types').contentDigest, 'both implementers receive same contract version digest')
    assert.match(launchBriefOf(dispA), /contract-types/u)
    assert.match(launchBriefOf(dispB), /contract-types/u)
  } finally {
    rt.close()
    env.cleanup()
  }
})

// ============================================================================
// E2-2/E2-3/E2-4: real independent oracle catches same-wrong-formula defect,
// two findings fixed in two rounds, Critic needs_evidence blocks bare pass
// ============================================================================
test('P5 E2-2 + E2-3 + E2-4: independent oracle catches same-wrong-formula bug; Critic needs_evidence blocks pass; two findings closed in two repair rounds with fresh post-handback snapshots', async () => {
  const env = makeEnv('specodev-p5-e2-')
  mkdirSync(join(env.workspace, '.agents', 'skills', 'pricing-quality'), { recursive: true })
  writeFileSync(join(env.workspace, '.agents', 'skills', 'pricing-quality', 'SKILL.md'),
    '---\nname: pricing-quality\ndescription: pricing guard\n---\n# Red Line\n- roundPrice must reject non-finite numbers with TypeError\n', 'utf8')
  // Implementation and repository test share the SAME WRONG formula (floor -> 1.005 => 1.00), so node --test is green.
  writeFileSync(join(env.workspace, 'src', 'price.js'), 'export function roundPrice(v) { return Math.floor(v * 100) / 100 }\n', 'utf8')
  writeFileSync(join(env.workspace, 'test', 'price.test.js'),
    "import assert from 'node:assert/strict'\nimport test from 'node:test'\nimport { roundPrice } from '../src/price.js'\ntest('wrong shared formula stays green', () => { assert.equal(roundPrice(1.005), 1.00) })\n", 'utf8')
  // Independent oracle derives expected value from confirmed requirement sample (1.005 -> 1.01), not from implementation output.
  mkdirSync(join(env.workspace, 'test-oracle'), { recursive: true })
  writeFileSync(join(env.workspace, 'test-oracle', 'oracle.mjs'),
    "import { roundPrice } from '../src/price.js'\nconst got = roundPrice(1.005)\nif (got !== 1.01) { console.error(`confirmed sample 1.005 expected 1.01 got ${got}`); process.exit(9) }\n", 'utf8')

  const rt = createAntigravityRuntime({ pluginRoot: agyRoot, dataDir: env.dataDir, skillRoots: [{ dir: join(env.workspace, '.agents', 'skills'), source: 'workspace' }, { dir: env.skillRoot, source: 'custom' }] })
  const rootConv = 'conv-p5-e2-root'
  const capConv = 'conv-p5-e2-cap'
  const engConv = 'conv-p5-e2-eng'
  const revConv = 'conv-p5-e2-rev'
  const critConv = 'conv-p5-e2-crit'
  try {
    const { projectId } = await bootTeam(rt, {
      rootConv, capConv, workspace: env.workspace,
      requirement: {
        title: 'Round price to cents',
        acceptanceCriteria: [{ id: 'ac-price', text: '当调用 roundPrice(1.005) 时，系统应返回 1.01，并向非有限输入抛出 TypeError', commandIds: ['unit', 'oracle'] }],
      },
      roleSkills: { engineer: ['pricing-quality'], reviewer: ['pricing-quality'] },
    })
    const getRev = () => rt.ledger.getProject(projectId).revision
    const unitCmd = { id: 'unit', executable: process.execPath, args: ['--test', 'test/price.test.js'] }
    const oracleCmd = { id: 'oracle', executable: process.execPath, args: ['test-oracle/oracle.mjs'] }

    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'e2-sc-eng', payload: { role: 'engineer', count: 1, reason: 'impl' } }, _meta: meta(capConv) })
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'e2-sc-rev', payload: { role: 'reviewer', count: 1, reason: 'review' } }, _meta: meta(capConv) })
    const engId = rt.ledger.listMembers(projectId).find((m) => m.role === 'engineer').id
    const revId = rt.ledger.listMembers(projectId).find((m) => m.role === 'reviewer').id

    // Both tasks added before dispatch so verification plan sees both unit & oracle commands.
    await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'e2-add-impl',
        payload: {
          id: 't-impl', requirementId: 'req-session', title: 'Implement roundPrice', kind: 'implementation',
          inScope: ['src/price.js'], acceptanceCriteria: [{ id: 'ac-price', text: '1.005 -> 1.01 and finite guard', commandIds: ['unit', 'oracle'] }],
          verifyCommands: [unitCmd, oracleCmd],
        },
      },
      _meta: meta(capConv),
    })
    await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'e2-add-rev',
        payload: {
          id: 't-rev', requirementId: 'req-session', title: 'Independent review with oracle', kind: 'review',
          dependencies: ['t-impl'], verifyCommands: [unitCmd, oracleCmd],
        },
      },
      _meta: meta(capConv),
    })

    const disp1 = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'e2-disp-impl', payload: { taskId: 't-impl', memberId: engId } }, _meta: meta(capConv) })
    assert.equal(disp1.structuredContent.ok, true, JSON.stringify(disp1.structuredContent))
    const att1 = disp1.structuredContent.result.attemptId
    bindMember(rt, { conv: engConv, brief: launchBriefOf(disp1), projectId, memberId: engId })
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.restate', expectedRevision: getRev(), requestId: 'e2-rest-1', payload: { taskId: 't-impl', attemptId: att1, implements: 'floor rounding', acceptance: 'ac-price', excluded: 'none' } }, _meta: meta(engConv) })
    const verUnit1 = await rt.callTool({ name: 'specodev_verify', arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'e2-ver-unit1', payload: { taskId: 't-impl', attemptId: att1, snapshotId: 'snap-req', commandId: 'unit' } }, _meta: meta(engConv) })
    assert.equal(verUnit1.structuredContent.result.status, 'passed', 'same-wrong-formula repo test is green')
    const evUnit1 = verUnit1.structuredContent.result.evidenceId
    const snap1 = verUnit1.structuredContent.result.snapshotId
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.result', expectedRevision: getRev(), requestId: 'e2-res-1', payload: { taskId: 't-impl', attemptId: att1, status: 'completed', summary: 'floor formula, repo test green', evidenceIds: [evUnit1] } }, _meta: meta(engConv) })
    await rt.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })

    // Reviewer dispatches and runs independent oracle: catches wrong formula even though repo tests are green!
    const dispRev1 = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'e2-disp-rev', payload: { taskId: 't-rev', memberId: revId } }, _meta: meta(capConv) })
    assert.equal(dispRev1.structuredContent.ok, true, JSON.stringify(dispRev1.structuredContent))
    const attRev1 = dispRev1.structuredContent.result.attemptId
    const revNormRefs = mountedRefsOf(dispRev1)
    bindMember(rt, { conv: revConv, brief: launchBriefOf(dispRev1), projectId, memberId: revId })
    const verOracle1 = await rt.callTool({ name: 'specodev_verify', arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'e2-ver-oracle1', payload: { taskId: 't-rev', attemptId: attRev1, snapshotId: snap1, commandId: 'oracle' } }, _meta: meta(revConv) })
    assert.equal(verOracle1.structuredContent.result.status, 'failed')
    assert.equal(verOracle1.structuredContent.result.exitCode, 9)
    const evOracle1 = verOracle1.structuredContent.result.evidenceId

    const draft1 = await rt.callTool({
      name: 'specodev_review',
      arguments: {
        projectId, type: 'review.draft', expectedRevision: getRev(), requestId: 'e2-draft-1',
        payload: {
          taskId: 't-rev', attemptId: attRev1, snapshotId: snap1,
          criteria: [{
            criterionId: 'ac-price', status: 'failed', commandIds: ['unit', 'oracle'], evidenceIds: [evUnit1, evOracle1],
            reason: 'confirmed sample 1.005 must return 1.01 but oracle observed 1.00',
            businessBasis: 'requirement text explicitly confirms 1.005 -> 1.01',
            normativeCheck: 'pricing-quality finite guard missing too',
          }],
          findings: [
            { severity: 'high', category: 'defect', problem: 'roundPrice(1.005) returns 1.00; repo test shares the same wrong floor formula', requiredFix: 'round half up to cents and update test to confirmed sample 1.01' },
            { severity: 'high', category: 'rule_violation', ruleRef: 'skill:pricing-quality', problem: 'roundPrice does not reject non-finite inputs', requiredFix: 'throw TypeError for non-finite inputs' },
          ],
          normativeRefs: revNormRefs,
          evidenceIds: [evUnit1, evOracle1],
        },
      },
      _meta: meta(revConv),
    })
    assert.equal(draft1.structuredContent.ok, true, JSON.stringify(draft1.structuredContent))
    const draftId1 = draft1.structuredContent.result.review.id
    let criticInfo = draft1.structuredContent.result.critic
    if (!criticInfo?.required) {
      const reqCritic = await rt.callTool({ name: 'specodev_review', arguments: { projectId, type: 'review.critic.request', expectedRevision: getRev(), requestId: 'e2-req-critic', payload: { draftId: draftId1 } }, _meta: meta(capConv) })
      assert.equal(reqCritic.structuredContent.ok, true, JSON.stringify(reqCritic.structuredContent))
      criticInfo = reqCritic.structuredContent.result.critic
    }
    const critTaskId = criticInfo?.criticTaskId ?? rt.ledger.listTasks(projectId).find((t) => t.kind === 'critic').id
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'e2-sc-crit', payload: { role: 'critic', count: 1, reason: 'dispute' } }, _meta: meta(capConv) })
    const critId = rt.ledger.listMembers(projectId).find((m) => m.role === 'critic').id
    const dispCrit = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'e2-disp-crit', payload: { taskId: critTaskId, memberId: critId } }, _meta: meta(capConv) })
    assert.equal(dispCrit.structuredContent.ok, true, JSON.stringify(dispCrit.structuredContent))
    bindMember(rt, { conv: critConv, brief: launchBriefOf(dispCrit), projectId, memberId: critId })
    const critSub = await rt.callTool({ name: 'specodev_review', arguments: { projectId, type: 'critic.submit', expectedRevision: getRev(), requestId: 'e2-crit-sub', payload: { draftId: draftId1, position: 'needs_evidence', findings: [], evidenceIds: [], notes: 'need independent sample evidence' } }, _meta: meta(critConv) })
    assert.equal(critSub.structuredContent.ok, true, JSON.stringify(critSub.structuredContent))

    // E2-3: unresolved Critic needs_evidence with bare reason cannot pass
    const barePass = await rt.callTool({ name: 'specodev_review', arguments: { projectId, type: 'review.finalize', expectedRevision: getRev(), requestId: 'e2-fin-bare', payload: { draftId: draftId1, verdict: 'pass', reason: 'ok', evidenceIds: [evOracle1] } }, _meta: meta(revConv) })
    assert.equal(barePass.isError, true)
    assert.ok(['CRITIC_UNRESOLVED', 'FINDING_UNRESOLVED'].includes(barePass.structuredContent.error.code), JSON.stringify(barePass.structuredContent))

    const fin1 = await rt.callTool({ name: 'specodev_review', arguments: { projectId, type: 'review.finalize', expectedRevision: getRev(), requestId: 'e2-fin-rej1', payload: { draftId: draftId1, verdict: 'needs_revision', reason: 'fix formula defect and missing finite guard', evidenceIds: [evOracle1] } }, _meta: meta(revConv) })
    assert.equal(fin1.structuredContent.ok, true, JSON.stringify(fin1.structuredContent))
    const findings = rt.ledger.getReview(projectId, draftId1).findings
    assert.equal(findings.length, 2)
    const f1 = findings.find((f) => f.category === 'defect').id
    const f2 = findings.find((f) => f.category === 'rule_violation').id
    await rt.handleStopHook({ conversationId: critConv, rawEvent: { hookEventName: 'Stop' } })
    await rt.handleStopHook({ conversationId: revConv, rawEvent: { hookEventName: 'Stop' } })
    assert.equal(rt.control.getSnapshot({ kind: 'user' }, { projectId }).requirementTraceability['req-session'].accepted, false)

    // ---- Round 1: repair ONLY business formula finding (f1), keep f2 open ----
    await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'e2-add-rep1',
        payload: {
          id: 't-rep1', requirementId: 'req-session', title: 'Fix rounding formula only', kind: 'repair',
          dependencies: ['t-impl'], inScope: ['src/price.js', 'test/price.test.js'], addressesFindingIds: [f1],
          verifyCommands: [unitCmd],
        },
      },
      _meta: meta(capConv),
    })
    const dispRep1 = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'e2-disp-rep1', payload: { taskId: 't-rep1', memberId: engId } }, _meta: meta(capConv) })
    assert.equal(dispRep1.structuredContent.ok, true, JSON.stringify(dispRep1.structuredContent))
    const attRep1 = dispRep1.structuredContent.result.attemptId
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.restate', expectedRevision: getRev(), requestId: 'e2-rest-rep1', payload: { taskId: 't-rep1', attemptId: attRep1, implements: 'round half up only', acceptance: f1, excluded: f2 } }, _meta: meta(engConv) })
    writeFileSync(join(env.workspace, 'src', 'price.js'), 'export function roundPrice(v) { return Math.round((v + Number.EPSILON) * 100) / 100 }\n', 'utf8')
    writeFileSync(join(env.workspace, 'test', 'price.test.js'),
      "import assert from 'node:assert/strict'\nimport test from 'node:test'\nimport { roundPrice } from '../src/price.js'\ntest('confirmed sample 1.005 -> 1.01', () => { assert.equal(roundPrice(1.005), 1.01) })\n", 'utf8')
    const verRep1 = await rt.callTool({ name: 'specodev_verify', arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'e2-ver-rep1', payload: { taskId: 't-rep1', attemptId: attRep1, snapshotId: snap1, commandId: 'unit' } }, _meta: meta(engConv) })
    assert.equal(verRep1.structuredContent.result.status, 'passed', JSON.stringify(verRep1.structuredContent))
    const evRep1 = verRep1.structuredContent.result.evidenceId
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.result', expectedRevision: getRev(), requestId: 'e2-res-rep1', payload: { taskId: 't-rep1', attemptId: attRep1, status: 'completed', summary: 'fixed rounding formula; finite guard still pending', evidenceIds: [evRep1] } }, _meta: meta(engConv) })
    await rt.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })

    await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'e2-add-rev2',
        payload: {
          id: 't-rev2', requirementId: 'req-session', title: 'Re-review formula only', kind: 'review',
          dependencies: ['t-impl', 't-rep1'], verifyCommands: [unitCmd, oracleCmd],
        },
      },
      _meta: meta(capConv),
    })
    const dispRev2 = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'e2-disp-rev2', payload: { taskId: 't-rev2', memberId: revId } }, _meta: meta(capConv) })
    assert.equal(dispRev2.structuredContent.ok, true, JSON.stringify(dispRev2.structuredContent))
    const attRev2 = dispRev2.structuredContent.result.attemptId
    // Old pre-handback snapshot MUST be rejected for draft binding
    const staleSnapDraft = await rt.callTool({ name: 'specodev_review', arguments: { projectId, type: 'review.draft', expectedRevision: getRev(), requestId: 'e2-draft-stale-snap', payload: { taskId: 't-rev2', attemptId: attRev2, snapshotId: snap1, criteria: [{ criterionId: 'ac-price', status: 'passed', commandIds: ['unit', 'oracle'], evidenceIds: [evRep1], reason: 'x', businessBasis: 'x', normativeCheck: 'x' }], findings: [], resolvedFindingIds: [f1], normativeRefs: revNormRefs, evidenceIds: [evRep1] } }, _meta: meta(revConv) })
    assert.equal(staleSnapDraft.isError, true, 'pre-handback old snapshot must be rejected (F09)')

    const verRev2Unit = await rt.callTool({ name: 'specodev_verify', arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'e2-ver-rev2-u', payload: { taskId: 't-rev2', attemptId: attRev2, snapshotId: snap1, commandId: 'unit' } }, _meta: meta(revConv) })
    const verRev2Oracle = await rt.callTool({ name: 'specodev_verify', arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'e2-ver-rev2-o', payload: { taskId: 't-rev2', attemptId: attRev2, snapshotId: snap1, commandId: 'oracle' } }, _meta: meta(revConv) })
    assert.equal(verRev2Unit.structuredContent.result.status, 'passed')
    assert.equal(verRev2Oracle.structuredContent.result.status, 'passed')
    const evRev2Unit = verRev2Unit.structuredContent.result.evidenceId
    const evRev2Oracle = verRev2Oracle.structuredContent.result.evidenceId
    const snap2 = verRev2Unit.structuredContent.result.snapshotId
    assert.notEqual(snap2, snap1, 're-review verification must freeze fresh post-handback snapshot')

    const draft2 = await rt.callTool({
      name: 'specodev_review',
      arguments: {
        projectId, type: 'review.draft', expectedRevision: getRev(), requestId: 'e2-draft-2',
        payload: {
          taskId: 't-rev2', attemptId: attRev2, snapshotId: snap2,
          criteria: [{ criterionId: 'ac-price', status: 'passed', commandIds: ['unit', 'oracle'], evidenceIds: [evRev2Unit, evRev2Oracle], reason: 'formula now returns 1.01 on confirmed sample', businessBasis: 'ac-price confirmed sample matches', normativeCheck: 'pricing-quality finite guard STILL MISSING (see open finding)' }],
          findings: [], resolvedFindingIds: [f1], normativeRefs: revNormRefs, evidenceIds: [evRev2Unit, evRev2Oracle],
        },
      },
      _meta: meta(revConv),
    })
    assert.equal(draft2.structuredContent.ok, true, JSON.stringify(draft2.structuredContent))
    const draftId2 = draft2.structuredContent.result.review.id
    // Passing while f2 remains open MUST fail
    const partialPass = await rt.callTool({ name: 'specodev_review', arguments: { projectId, type: 'review.finalize', expectedRevision: getRev(), requestId: 'e2-fin-partial', payload: { draftId: draftId2, verdict: 'pass', reason: 'formula fixed', evidenceIds: [evRev2Oracle] } }, _meta: meta(revConv) })
    assert.equal(partialPass.isError, true)
    assert.equal(partialPass.structuredContent.error.code, 'FINDING_UNRESOLVED')
    const fin2 = await rt.callTool({ name: 'specodev_review', arguments: { projectId, type: 'review.finalize', expectedRevision: getRev(), requestId: 'e2-fin-rej2', payload: { draftId: draftId2, verdict: 'needs_revision', reason: 'formula fixed; finite guard finding remains open', evidenceIds: [evRev2Oracle] } }, _meta: meta(revConv) })
    assert.equal(fin2.structuredContent.ok, true, JSON.stringify(fin2.structuredContent))
    await rt.handleStopHook({ conversationId: revConv, rawEvent: { hookEventName: 'Stop' } })

    // ---- Round 2: repair f2 (finite guard) ----
    await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'e2-add-rep2',
        payload: {
          id: 't-rep2', requirementId: 'req-session', title: 'Add finite input guard', kind: 'repair',
          dependencies: ['t-impl', 't-rep1'], inScope: ['src/price.js'], addressesFindingIds: [f2],
          verifyCommands: [unitCmd],
        },
      },
      _meta: meta(capConv),
    })
    const dispRep2 = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'e2-disp-rep2', payload: { taskId: 't-rep2', memberId: engId } }, _meta: meta(capConv) })
    assert.equal(dispRep2.structuredContent.ok, true, JSON.stringify(dispRep2.structuredContent))
    const attRep2 = dispRep2.structuredContent.result.attemptId
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.restate', expectedRevision: getRev(), requestId: 'e2-rest-rep2', payload: { taskId: 't-rep2', attemptId: attRep2, implements: 'finite guard', acceptance: f2, excluded: 'none' } }, _meta: meta(engConv) })
    writeFileSync(join(env.workspace, 'src', 'price.js'), 'export function roundPrice(v) {\n  if (!Number.isFinite(v)) throw new TypeError("finite number required")\n  return Math.round((v + Number.EPSILON) * 100) / 100\n}\n', 'utf8')
    writeFileSync(join(env.workspace, 'test', 'price.test.js'),
      "import assert from 'node:assert/strict'\nimport test from 'node:test'\nimport { roundPrice } from '../src/price.js'\ntest('rounds confirmed sample and rejects NaN', () => { assert.equal(roundPrice(1.005), 1.01); assert.throws(() => roundPrice(NaN), TypeError) })\n", 'utf8')
    const verRep2 = await rt.callTool({ name: 'specodev_verify', arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'e2-ver-rep2', payload: { taskId: 't-rep2', attemptId: attRep2, snapshotId: snap2, commandId: 'unit' } }, _meta: meta(engConv) })
    assert.equal(verRep2.structuredContent.result.status, 'passed', JSON.stringify(verRep2.structuredContent))
    const evRep2 = verRep2.structuredContent.result.evidenceId
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.result', expectedRevision: getRev(), requestId: 'e2-res-rep2', payload: { taskId: 't-rep2', attemptId: attRep2, status: 'completed', summary: 'added finite guard', evidenceIds: [evRep2] } }, _meta: meta(engConv) })
    await rt.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })

    await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'e2-add-rev3',
        payload: {
          id: 't-rev3', requirementId: 'req-session', title: 'Final re-review both fixes', kind: 'review',
          dependencies: ['t-impl', 't-rep1', 't-rep2'], verifyCommands: [unitCmd, oracleCmd],
        },
      },
      _meta: meta(capConv),
    })
    const dispRev3 = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'e2-disp-rev3', payload: { taskId: 't-rev3', memberId: revId } }, _meta: meta(capConv) })
    assert.equal(dispRev3.structuredContent.ok, true, JSON.stringify(dispRev3.structuredContent))
    const attRev3 = dispRev3.structuredContent.result.attemptId
    const verRev3Unit = await rt.callTool({ name: 'specodev_verify', arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'e2-ver-rev3-u', payload: { taskId: 't-rev3', attemptId: attRev3, snapshotId: snap2, commandId: 'unit' } }, _meta: meta(revConv) })
    const verRev3Oracle = await rt.callTool({ name: 'specodev_verify', arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'e2-ver-rev3-o', payload: { taskId: 't-rev3', attemptId: attRev3, snapshotId: snap2, commandId: 'oracle' } }, _meta: meta(revConv) })
    assert.equal(verRev3Unit.structuredContent.result.status, 'passed')
    assert.equal(verRev3Oracle.structuredContent.result.status, 'passed')
    const evRev3Unit = verRev3Unit.structuredContent.result.evidenceId
    const evRev3Oracle = verRev3Oracle.structuredContent.result.evidenceId
    const snap3 = verRev3Unit.structuredContent.result.snapshotId
    assert.notEqual(snap3, snap2)

    const draft3 = await rt.callTool({
      name: 'specodev_review',
      arguments: {
        projectId, type: 'review.draft', expectedRevision: getRev(), requestId: 'e2-draft-3',
        payload: {
          taskId: 't-rev3', attemptId: attRev3, snapshotId: snap3,
          criteria: [{ criterionId: 'ac-price', status: 'passed', commandIds: ['unit', 'oracle'], evidenceIds: [evRev3Unit, evRev3Oracle], reason: 'confirmed sample 1.005 -> 1.01 and NaN throws TypeError', businessBasis: 'ac-price requirement fully satisfied', normativeCheck: 'pricing-quality finite guard verified in code and tests' }],
          findings: [], resolvedFindingIds: [f1, f2], normativeRefs: revNormRefs, evidenceIds: [evRev3Unit, evRev3Oracle],
        },
      },
      _meta: meta(revConv),
    })
    assert.equal(draft3.structuredContent.ok, true, JSON.stringify(draft3.structuredContent))
    const draftId3 = draft3.structuredContent.result.review.id
    const fin3 = await rt.callTool({ name: 'specodev_review', arguments: { projectId, type: 'review.finalize', expectedRevision: getRev(), requestId: 'e2-fin-pass', payload: { draftId: draftId3, verdict: 'pass', reason: 'both findings fixed and independently re-verified', evidenceIds: [evRev3Unit, evRev3Oracle] } }, _meta: meta(revConv) })
    assert.equal(fin3.structuredContent.ok, true, JSON.stringify(fin3.structuredContent))
    await rt.handleStopHook({ conversationId: revConv, rawEvent: { hookEventName: 'Stop' } })
    const snapAfter = rt.control.getSnapshot({ kind: 'user' }, { projectId })
    assert.equal(snapAfter.requirementTraceability['req-session'].accepted, true)
    assert.equal(rt.acceptance.assertRequirementAccepted(projectId, 'req-session', snap3).specVersion, 1)
  } finally {
    rt.close()
    env.cleanup()
  }
})

// ============================================================================
// E5-2 + E5-4 + E5-5 + S12-07/08: uncertain PR recovery counts, dependency merge gating,
// PR feedback without auto repair/reply/merge, independent next requirement dispatchable
// ============================================================================
const HEAD_SHA = 'a'.repeat(40)
const BASE_SHA = 'b'.repeat(40)

function samplePr(overrides = {}) {
  return {
    id: 30, number: 12, title: 'Review this', state: 'open', draft: false,
    html_url: 'https://github.com/alice/project/pull/12', merged: false, merge_commit_sha: null,
    head: { ref: 'autodev/req-1', sha: HEAD_SHA },
    base: { ref: 'main', repo: { name: 'project', owner: { login: 'alice' } } },
    ...overrides,
  }
}

let p5ReqCounter = 0
function p5Action(type, { projectId, expectedRevision, payload = {}, requestId } = {}) {
  p5ReqCounter += 1
  return {
    contractVersion: 1, projectId, expectedRevision,
    requestId: requestId ?? `p5-req-${String(p5ReqCounter).padStart(4, '0')}`,
    type, payload,
  }
}

test('P5 E5-2 + E5-4 + E5-5 + S12-07/08: uncertain PR response loss reconciles with create=1 across replay; unmerged dependency blocks while independent requirement dispatches; PR feedback creates no auto repair/reply/merge', async () => {
  const calls = []
  const pullRequest = samplePr()
  const feedback = { items: [{ id: 101, type: 'review', author: 'reviewer', body: '请补充离线合并说明', url: 'https://example.invalid/pull/12#review-101', createdAt: null, updatedAt: null, submittedAt: null }], truncated: false }
  const github = {
    async createPullRequest(args) { calls.push({ kind: 'create', args }); const err = new Error('unknown write outcome'); err.name = 'GitHubMutationUncertainError'; throw err },
    async findPullRequests(args) { calls.push({ kind: 'find', args }); return [pullRequest] },
    async getPullRequest(args) { calls.push({ kind: 'get', args }); return samplePr({ state: 'closed', merged: true, merge_commit_sha: BASE_SHA }) },
    async listReviewFeedback(args) { calls.push({ kind: 'feedback', args }); return feedback },
  }
  for (const forbidden of ['mergePullRequest', 'merge', 'publish', 'createReviewComment', 'replyToReviewComment']) {
    assert.equal(typeof github[forbidden], 'undefined')
  }
  const workspace = {
    async inspect() {
      return { repository: { owner: 'alice', repo: 'project' }, branch: 'autodev/req-1', head: HEAD_SHA, base: BASE_SHA, baseRef: 'main', blockers: [], digest: 'digest-1' }
    },
  }
  const ledger = openLedger(':memory:')
  const host = {
    state: 'online', version: 'fake-host',
    capabilities: () => ({ memberLifecycle: 'supported', toolRestriction: 'unverified', evidence: 'unverified' }),
    async startMember(input) { return { sessionId: `session-${input.memberId}`, messageId: `message-${input.attemptId}` } },
    async deliver(input) { return { messageId: `delivery-${input.batchId}` } },
  }
  const scheduler = createScheduler({ ledger, host })
  const acceptance = {
    assertPrEligible(projectId, requirementId, snapshotId) {
      return { eligible: true, requirementId, snapshotId, reviewIds: ['review-1'], evidenceIds: ['ev-1'], taskIds: ['task-1'], workspaceAuditId: 'audit-1' }
    },
  }
  const control = createControl({ ledger, scheduler, acceptance, host, github, workspace })
  try {
    let res = await control.act({ kind: 'user' }, p5Action('project.create', { projectId: 'p-e5', expectedRevision: 0, requestId: 'e5-create', payload: { id: 'p-e5', name: 'E5 Project', workspace: process.cwd(), goal: 'PR lifecycle' } }))
    assert.equal(res.ok, true, JSON.stringify(res))
    res = await control.act({ kind: 'user' }, p5Action('project.authorize', { projectId: 'p-e5', expectedRevision: 1, requestId: 'e5-auth-01', payload: { capabilities: ['dispatch', 'workspace_write', 'verification', 'github_push', 'github_pr'], sourceRef: { kind: 'user_command', id: 'cmd-e5' } } }))
    assert.equal(res.ok, true, JSON.stringify(res))
    res = await control.act({ kind: 'user' }, p5Action('project.start', { projectId: 'p-e5', expectedRevision: res.revision, requestId: 'e5-start-01', payload: { reason: 'start' } }))
    assert.equal(res.ok, true, JSON.stringify(res))
    res = await control.act({ kind: 'user' }, p5Action('requirement.add', { projectId: 'p-e5', expectedRevision: res.revision, requestId: 'e5-req1-01', payload: { id: 'req-1', title: 'First requirement' } }))
    assert.equal(res.ok, true, JSON.stringify(res))

    // E5-2: write succeeded but response lost -> reconcile by GET; create=1, find=1, completed
    const prReq = p5Action('pr.prepare', {
      projectId: 'p-e5', expectedRevision: res.revision, requestId: 'e5-pr-prepare-1',
      payload: { requirementId: 'req-1', snapshotId: 'snap-1', title: 'Review this', body: 'Ready for human review' },
    })
    const prepared = await control.act({ kind: 'user' }, prReq)
    assert.equal(prepared.ok, true, JSON.stringify(prepared))
    assert.equal(calls.filter((c) => c.kind === 'create').length, 1)
    assert.equal(calls.filter((c) => c.kind === 'find').length, 1)
    assert.equal(ledger.listOperations('p-e5')[0].state, 'completed')
    assert.equal(ledger.getRequirement('p-e5', 'req-1').pr.state, 'awaiting_merge')

    // Cross-request replay with same requestId makes zero additional external calls
    const replay = await control.act({ kind: 'user' }, prReq)
    assert.equal(replay.ok, true, JSON.stringify(replay))
    assert.equal(calls.filter((c) => c.kind === 'create').length, 1, 'replay must not create a second PR')
    assert.equal(calls.filter((c) => c.kind === 'find').length, 1)

    // E5-4 + E5-5: independent next requirement can dispatch while dependent one waits for merge verification
    res = await control.act({ kind: 'user' }, p5Action('requirement.add', { projectId: 'p-e5', expectedRevision: ledger.getProject('p-e5').revision, requestId: 'e5-req-dep', payload: { id: 'req-dep', title: 'Dependent requirement', dependencies: [{ requirementId: 'req-1', condition: 'merged' }], acceptanceCriteria: [{ id: 'ac-d', text: 'dep' }] } }))
    assert.equal(res.ok, true, JSON.stringify(res))
    res = await control.act({ kind: 'user' }, p5Action('requirement.add', { projectId: 'p-e5', expectedRevision: ledger.getProject('p-e5').revision, requestId: 'e5-req-indep', payload: { id: 'req-indep', title: 'Independent requirement', acceptanceCriteria: [{ id: 'ac-i', text: 'indep' }] } }))
    assert.equal(res.ok, true, JSON.stringify(res))
    ledger.addTask({ projectId: 'p-e5', expectedRevision: ledger.getProject('p-e5').revision, id: 't-dep', requirementId: 'req-dep', title: 'Dep task', kind: 'implementation', inScope: ['src/dep.js'] })
    ledger.addTask({ projectId: 'p-e5', expectedRevision: ledger.getProject('p-e5').revision, id: 't-indep', requirementId: 'req-indep', title: 'Indep task', kind: 'implementation', inScope: ['src/indep.js'] })
    ledger.upsertMember({ projectId: 'p-e5', expectedRevision: ledger.getProject('p-e5').revision, id: 'eng-e5', role: 'engineer', activity: 'idle', modelRoute: { provider: 'antigravity', model: 'flash' } })

    const depExplainBefore = ledger.explainDispatch({ projectId: 'p-e5', taskId: 't-dep' })
    assert.equal(depExplainBefore.blocked, true)
    assert.equal(depExplainBefore.blocker.code, 'REQUIREMENT_DEPENDENCY_BLOCKED')
    const indepExplain = ledger.explainDispatch({ projectId: 'p-e5', taskId: 't-indep' })
    assert.equal(indepExplain.blocked, false, JSON.stringify(indepExplain))

    // PR feedback is summarized by GET but creates no repair task, reply, merge or new external write
    const prId = ledger.getRequirement('p-e5', 'req-1').pr.id
    const taskCountBefore = ledger.listTasks('p-e5').length
    const prState = ledger.getRequirement('p-e5', 'req-1').state
    res = await control.act({ kind: 'user' }, p5Action('pr.feedback.refresh', { projectId: 'p-e5', expectedRevision: ledger.getProject('p-e5').revision, requestId: 'e5-feedback-refresh', payload: { prId } }))
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(calls.filter((c) => c.kind === 'feedback').length, 1)
    assert.equal(calls.filter((c) => c.kind === 'create').length, 1, 'feedback refresh makes zero PR writes')
    assert.equal(ledger.listTasks('p-e5').length, taskCountBefore, 'feedback alone creates no repair task')
    assert.equal(ledger.getRequirement('p-e5', 'req-1').state, prState)

    // Merge notice with mismatched head is rejected; valid head unlocks dependency with zero auto-merge calls
    res = await control.act({ kind: 'user' }, p5Action('pr.merge.notice', { projectId: 'p-e5', expectedRevision: ledger.getProject('p-e5').revision, requestId: 'e5-merge', payload: { prId } }))
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(calls.filter((c) => c.kind === 'get').length, 1)
    assert.equal(ledger.getRequirement('p-e5', 'req-1').state, 'completed')
    const depExplainAfter = ledger.explainDispatch({ projectId: 'p-e5', taskId: 't-dep' })
    assert.equal(depExplainAfter.blocked, false, JSON.stringify(depExplainAfter))
    assert.equal(typeof github.mergePullRequest, 'undefined')
  } finally {
    ledger.close()
  }
})

// ============================================================================
// E5-3: authorized delivery with a missing mandatory command blocks naming the
// command/qtarget with zero GitHub writes; supplying that receipt + independent
// review restores acceptance and delivery eligibility.
// ============================================================================
test('P5 E5-3: missing mandatory command blocks delivery naming command and target with zero GitHub calls; completing receipt + independent review restores eligibility', async () => {
  const env = makeEnv('specodev-p5-e53-')
  writeFileSync(join(env.workspace, 'src', 'calc.js'), 'export function add(a, b) { return a + b }\n', 'utf8')
  let githubCalls = 0
  const mockGithub = {
    getRepository: async () => { githubCalls += 1; return { owner: 'o', name: 'r' } },
    createPrivateRepository: async () => { githubCalls += 1; return { owner: 'o', name: 'r' } },
    createPullRequest: async () => { githubCalls += 1; return {} },
    findPullRequests: async () => { githubCalls += 1; return [] },
  }
  const rt = createAntigravityRuntime({ pluginRoot: agyRoot, dataDir: env.dataDir, skillRoots: [{ dir: env.skillRoot, source: 'custom' }], github: mockGithub })
  const rootConv = 'conv-p5-e53-root'
  const capConv = 'conv-p5-e53-cap'
  const engConv = 'conv-p5-e53-eng'
  const revConv = 'conv-p5-e53-rev'
  try {
    const { projectId } = await bootTeam(rt, {
      rootConv, capConv, workspace: env.workspace,
      capabilities: ['dispatch', 'workspace_write', 'verification', 'github_push', 'github_pr'],
      requirement: { title: 'Delivery input', acceptanceCriteria: [{ id: 'ac-1', text: 'add and mandatory check', commandIds: ['unit', 'mandatory2'] }] },
    })
    const getRev = () => rt.ledger.getProject(projectId).revision
    const unitCmd = { id: 'unit', executable: process.execPath, args: ['-e', '0'] }
    const mandCmd = { id: 'mandatory2', executable: process.execPath, args: ['-e', '0'] }
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'e53-sc-eng01', payload: { role: 'engineer', count: 1, reason: 'impl' } }, _meta: meta(capConv) })
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'e53-sc-rev01', payload: { role: 'reviewer', count: 1, reason: 'review' } }, _meta: meta(capConv) })
    const engId = rt.ledger.listMembers(projectId).find((m) => m.role === 'engineer').id
    const revId = rt.ledger.listMembers(projectId).find((m) => m.role === 'reviewer').id
    await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'e53-add-t1',
        payload: {
          id: 't1', requirementId: 'req-session', title: 'Impl with two required commands', kind: 'implementation',
          inScope: ['src/calc.js'], acceptanceCriteria: [{ id: 'ac-1', text: 'add and mandatory check', commandIds: ['unit', 'mandatory2'] }],
          verifyCommands: [unitCmd, mandCmd],
        },
      },
      _meta: meta(capConv),
    })
    await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'e53-add-rev',
        payload: { id: 't-rev', requirementId: 'req-session', title: 'Independent review', kind: 'review', dependencies: ['t1'], verifyCommands: [unitCmd, mandCmd] },
      },
      _meta: meta(capConv),
    })
    const disp = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'e53-disp-t1', payload: { taskId: 't1', memberId: engId } }, _meta: meta(capConv) })
    const att1 = disp.structuredContent.result.attemptId
    bindMember(rt, { conv: engConv, brief: launchBriefOf(disp), projectId, memberId: engId })
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.restate', expectedRevision: getRev(), requestId: 'e53-rest-t1', payload: { taskId: 't1', attemptId: att1, implements: 'calc', acceptance: 'ac-1', excluded: 'none' } }, _meta: meta(engConv) })
    const verUnit = await rt.callTool({ name: 'specodev_verify', arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'e53-ver-unit', payload: { taskId: 't1', attemptId: att1, snapshotId: 'snap-req', commandId: 'unit' } }, _meta: meta(engConv) })
    assert.equal(verUnit.structuredContent.result.status, 'passed')
    const evUnit = verUnit.structuredContent.result.evidenceId
    const snap1 = verUnit.structuredContent.result.snapshotId
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.result', expectedRevision: getRev(), requestId: 'e53-res-t1', payload: { taskId: 't1', attemptId: att1, status: 'completed', summary: 'only ran unit', evidenceIds: [evUnit] } }, _meta: meta(engConv) })
    await rt.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })

    // Authorized delivery attempt MUST plainly state missing command + target and make zero GitHub calls.
    const prBlocked = await rt.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'pr.prepare', expectedRevision: getRev(), requestId: 'e53-pr-block', payload: { requirementId: 'req-session', snapshotId: snap1, title: 'PR', body: 'Body' } },
      _meta: meta(capConv),
    })
    assert.equal(prBlocked.isError, true)
    assert.equal(prBlocked.structuredContent.error.code, 'ACCEPTANCE_BLOCKED')
    assert.match(prBlocked.structuredContent.error.message, /mandatory2/u)
    assert.match(prBlocked.structuredContent.error.message, /t1/u)
    assert.equal(githubCalls, 0)

    // Reviewer supplies the missing mandatory command receipt through the same frozen command definition,
    // and independent review passes covering t1's criteria/target with both receipts.
    const dispRev = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'e53-disp-rev', payload: { taskId: 't-rev', memberId: revId } }, _meta: meta(capConv) })
    const attRev = dispRev.structuredContent.result.attemptId
    const revRefs = mountedRefsOf(dispRev)
    bindMember(rt, { conv: revConv, brief: launchBriefOf(dispRev), projectId, memberId: revId })
    const verMand = await rt.callTool({ name: 'specodev_verify', arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'e53-ver-mand', payload: { taskId: 't-rev', attemptId: attRev, snapshotId: snap1, commandId: 'mandatory2' } }, _meta: meta(revConv) })
    assert.equal(verMand.structuredContent.result.status, 'passed')
    const evMand = verMand.structuredContent.result.evidenceId
    const draft = await rt.callTool({
      name: 'specodev_review',
      arguments: {
        projectId, type: 'review.draft', expectedRevision: getRev(), requestId: 'e53-draft-1',
        payload: {
          taskId: 't-rev', attemptId: attRev, snapshotId: snap1,
          criteria: [{ criterionId: 'ac-1', status: 'passed', commandIds: ['unit', 'mandatory2'], evidenceIds: [evUnit, evMand], reason: 'unit receipt from t1 plus independent mandatory2 receipt', businessBasis: 'ac-1 add + mandatory check satisfied', normativeCheck: 'none' }],
          findings: [], normativeRefs: revRefs, evidenceIds: [evUnit, evMand],
        },
      },
      _meta: meta(revConv),
    })
    assert.equal(draft.structuredContent.ok, true, JSON.stringify(draft.structuredContent))
    const fin = await rt.callTool({ name: 'specodev_review', arguments: { projectId, type: 'review.finalize', expectedRevision: getRev(), requestId: 'e53-fin-pass', payload: { draftId: draft.structuredContent.result.review.id, verdict: 'pass', reason: 'mandatory2 receipt supplied and independently verified', evidenceIds: [evUnit, evMand] } }, _meta: meta(revConv) })
    assert.equal(fin.structuredContent.ok, true, JSON.stringify(fin.structuredContent))
    await rt.handleStopHook({ conversationId: revConv, rawEvent: { hookEventName: 'Stop' } })
    assert.equal(rt.control.getSnapshot({ kind: 'user' }, { projectId }).requirementTraceability['req-session'].accepted, true)
    assert.equal(rt.acceptance.assertRequirementAccepted(projectId, 'req-session', snap1).specVersion, 1)
    // Actual delivery eligibility still requires a passed workspace audit; add it then re-check.
    assert.throws(
      () => rt.acceptance.assertPrEligible(projectId, 'req-session', snap1),
      (err) => err?.code === 'WORKSPACE_AUDIT_REQUIRED',
    )
    rt.ledger.recordWorkspaceAudit({
      projectId, requirementId: 'req-session', snapshotId: snap1, status: 'passed',
      expectedRevision: getRev(), diffPaths: ['src/calc.js'], expectedPaths: ['src/calc.js'], reason: 'workspace difference matches accepted task scope',
    })
    const eligible = rt.acceptance.assertPrEligible(projectId, 'req-session', snap1)
    assert.equal(eligible.eligible, true)
    assert.ok(eligible.workspaceAuditId)
    assert.equal(githubCalls, 0, 'no external GitHub calls without a real workspace-delivery path')
  } finally {
    rt.close()
    env.cleanup()
  }
})

// ============================================================================
// E2-5: only mounted normative wording changes; old archive/acceptance is
// invalidated; v2 re-adjudication cannot reuse v1 fact without complete D03
// four-part proof, while complete proof + new normative digest restores it.
// ============================================================================
test('P5 E2-5: pure normative wording change invalidates prior acceptance without requirement version bump; re-review requires complete D03 proof (missing or partial rejected, complete proof restores eligibility)', async () => {
  const env = makeEnv('specodev-p5-e25-')
  const skillDir = join(env.workspace, '.agents', 'skills', 'pricing-quality')
  mkdirSync(skillDir, { recursive: true })
  const skillPath = join(skillDir, 'SKILL.md')
  writeFileSync(skillPath, '---\nname: pricing-quality\ndescription: pricing guard\n---\n# Pricing Guard v1\n- Validate finite inputs\n', 'utf8')
  writeFileSync(join(env.workspace, 'src', 'math.js'), 'export function add(a, b) { return a + b }\n', 'utf8')
  writeFileSync(join(env.workspace, 'test', 'math.test.js'),
    "import assert from 'node:assert/strict'\nimport test from 'node:test'\nimport { add } from '../src/math.js'\ntest('add finite', () => { assert.equal(add(2, 3), 5) })\n", 'utf8')
  const rt = createAntigravityRuntime({ pluginRoot: agyRoot, dataDir: env.dataDir, skillRoots: [{ dir: join(env.workspace, '.agents', 'skills'), source: 'workspace' }, { dir: env.skillRoot, source: 'custom' }] })
  const rootConv = 'conv-p5-e25-root'
  const capConv = 'conv-p5-e25-cap'
  const engConv = 'conv-p5-e25-eng'
  const revConv = 'conv-p5-e25-rev'
  try {
    const { projectId } = await bootTeam(rt, {
      rootConv, capConv, workspace: env.workspace,
      requirement: {
        title: 'Finite add v1', sourceRefs: ['doc:finite-add-v1'],
        acceptanceCriteria: [{ id: 'ac-1', text: 'add returns finite sum', commandIds: ['unit'] }],
      },
      roleSkills: { engineer: ['pricing-quality'], reviewer: ['pricing-quality'] },
    })
    const getRev = () => rt.ledger.getProject(projectId).revision
    const unitCmd = { id: 'unit', executable: process.execPath, args: ['--test', 'test/math.test.js'] }
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'e25-sc-eng01', payload: { role: 'engineer', count: 1, reason: 'impl' } }, _meta: meta(capConv) })
    await rt.callTool({ name: 'specodev_team', arguments: { projectId, type: 'team.scale', expectedRevision: getRev(), requestId: 'e25-sc-rev01', payload: { role: 'reviewer', count: 1, reason: 'review' } }, _meta: meta(capConv) })
    const engId = rt.ledger.listMembers(projectId).find((m) => m.role === 'engineer').id
    const revId = rt.ledger.listMembers(projectId).find((m) => m.role === 'reviewer').id
    await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'e25-add-impl1',
        payload: {
          id: 't-impl', requirementId: 'req-session', title: 'Implement finite add', kind: 'implementation',
          inScope: ['src/math.js'], acceptanceCriteria: [{ id: 'ac-1', text: 'add returns finite sum', commandIds: ['unit'] }],
          verifyCommands: [unitCmd],
        },
      },
      _meta: meta(capConv),
    })
    await rt.callTool({
      name: 'specodev_task',
      arguments: {
        projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'e25-add-rev1',
        payload: { id: 't-rev', requirementId: 'req-session', title: 'Review v1', kind: 'review', dependencies: ['t-impl'] },
      },
      _meta: meta(capConv),
    })
    const dispImpl = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'e25-disp-impl1', payload: { taskId: 't-impl', memberId: engId } }, _meta: meta(capConv) })
    const attImpl = dispImpl.structuredContent.result.attemptId
    bindMember(rt, { conv: engConv, brief: launchBriefOf(dispImpl), projectId, memberId: engId })
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.restate', expectedRevision: getRev(), requestId: 'e25-rest-impl1', payload: { taskId: 't-impl', attemptId: attImpl, implements: 'add', acceptance: 'ac-1', excluded: 'none' } }, _meta: meta(engConv) })
    const ver1 = await rt.callTool({ name: 'specodev_verify', arguments: { projectId, type: 'verification.run', expectedRevision: getRev(), requestId: 'e25-ver-unit1', payload: { taskId: 't-impl', attemptId: attImpl, snapshotId: 'snap-req', commandId: 'unit' } }, _meta: meta(engConv) })
    assert.equal(ver1.structuredContent.result.status, 'passed')
    const ev1 = ver1.structuredContent.result.evidenceId
    const snap1 = ver1.structuredContent.result.snapshotId
    await rt.callTool({ name: 'specodev_task', arguments: { projectId, type: 'task.result', expectedRevision: getRev(), requestId: 'e25-res-impl1', payload: { taskId: 't-impl', attemptId: attImpl, status: 'completed', summary: 'add done', evidenceIds: [ev1] } }, _meta: meta(engConv) })
    await rt.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })

    const dispRev1 = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'e25-disp-rev1', payload: { taskId: 't-rev', memberId: revId } }, _meta: meta(capConv) })
    const attRev1 = dispRev1.structuredContent.result.attemptId
    const refsV1 = mountedRefsOf(dispRev1)
    bindMember(rt, { conv: revConv, brief: launchBriefOf(dispRev1), projectId, memberId: revId })
    const draft1 = await rt.callTool({
      name: 'specodev_review',
      arguments: {
        projectId, type: 'review.draft', expectedRevision: getRev(), requestId: 'e25-draft-v1',
        payload: {
          taskId: 't-rev', attemptId: attRev1, snapshotId: snap1,
          criteria: [{ criterionId: 'ac-1', status: 'passed', commandIds: ['unit'], evidenceIds: [ev1], reason: 'v1 unit test verified add', businessBasis: 'matches v1 acceptance', normativeCheck: 'pricing-quality v1 reviewed; no behavior change' }],
          findings: [], normativeRefs: refsV1, evidenceIds: [ev1],
        },
      },
      _meta: meta(revConv),
    })
    assert.equal(draft1.structuredContent.ok, true, JSON.stringify(draft1.structuredContent))
    const fin1 = await rt.callTool({ name: 'specodev_review', arguments: { projectId, type: 'review.finalize', expectedRevision: getRev(), requestId: 'e25-fin-v1', payload: { draftId: draft1.structuredContent.result.review.id, verdict: 'pass', reason: 'v1 accepted', evidenceIds: [ev1] } }, _meta: meta(revConv) })
    assert.equal(fin1.structuredContent.ok, true, JSON.stringify(fin1.structuredContent))
    await rt.handleStopHook({ conversationId: revConv, rawEvent: { hookEventName: 'Stop' } })
    assert.equal(rt.acceptance.assertRequirementAccepted(projectId, 'req-session', snap1).specVersion, 1)

    // Modify ONLY the mounted normative wording.
    writeFileSync(skillPath, '---\nname: pricing-quality\ndescription: pricing guard\n---\n# Pricing Guard v2\n- Validate finite inputs before computation (clarified wording)\n', 'utf8')
    assert.throws(
      () => rt.acceptance.assertRequirementAccepted(projectId, 'req-session', snap1),
      (err) => err?.code === 'NORMATIVE_STALE' && /pricing-quality/u.test(err.message),
    )
    // Pure normative wording change: do NOT bump requirement title/source/specVersion.
    const reqBefore = rt.ledger.getRequirement(projectId, 'req-session')
    await rt.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.add', expectedRevision: getRev(), requestId: 'e25-add-rev2', payload: { id: 't-rev2', requirementId: 'req-session', title: 'Re-review v2 under new norm wording', kind: 'review', dependencies: ['t-impl'] } },
      _meta: meta(capConv),
    })
    const dispRev2 = await rt.callTool({ name: 'specodev_dispatch', arguments: { projectId, type: 'task.dispatch', expectedRevision: getRev(), requestId: 'e25-disp-rev2', payload: { taskId: 't-rev2', memberId: revId } }, _meta: meta(capConv) })
    assert.equal(dispRev2.structuredContent.ok, true, JSON.stringify(dispRev2.structuredContent))
    const attRev2 = dispRev2.structuredContent.result.attemptId
    const refsV2 = mountedRefsOf(dispRev2)
    assert.notDeepEqual(refsV2.find((r) => r.name === 'pricing-quality')?.contentDigest, refsV1.find((r) => r.name === 'pricing-quality')?.contentDigest)
    const ev1Row = rt.ledger.listEvidence(projectId).find((e) => e.id === ev1)
    const unitDigest = computeVerifyCommandDigest(unitCmd)
    const proofBase = () => ({
      evidenceId: ev1,
      targetTaskId: 't-impl',
      criterionIds: ['ac-1'],
      inputs: { previousDigest: ev1Row.inputsDigest, currentDigest: ev1Row.inputsDigest, basis: 'same frozen workspace inputs; no source file change' },
      command: { commandId: 'unit', previousDigest: unitDigest, currentDigest: ev1Row.commandDigest, basis: 'identical frozen unit command definition' },
      environment: { previousDigest: ev1Row.envDigest, currentDigest: ev1Row.envDigest, basis: 'identical host OS/Node environment' },
      scope: { previousTargetTaskId: 't-impl', currentTargetTaskId: 't-impl', previousInScope: ['src/math.js'], currentInScope: ['src/math.js'], basis: 'same target task and inScope' },
    })
    const baseDraftV2 = (proofs) => ({
      taskId: 't-rev2', attemptId: attRev2, snapshotId: snap1,
      criteria: [{ criterionId: 'ac-1', status: 'passed', commandIds: ['unit'], evidenceIds: [ev1], reason: 're-adjudicated under norm wording v2 using equivalent v1 host receipt', businessBasis: 'norm wording clarification does not change finite add contract', normativeCheck: 'checked pricing-quality v2 wording diff; no behavior red line added' }],
      findings: [], normativeRefs: refsV2, evidenceIds: [ev1],
      ...(proofs ? { evidenceReuseProofs: proofs } : {}),
    })
    // Missing proof rejected
    const noProof = await rt.callTool({ name: 'specodev_review', arguments: { projectId, type: 'review.draft', expectedRevision: getRev(), requestId: 'e25-draft-noproof', payload: baseDraftV2(null) }, _meta: meta(revConv) })
    assert.equal(noProof.isError, true)
    assert.equal(noProof.structuredContent.error.code, 'EVIDENCE_REUSE_UNPROVEN')
    // Partial proof (missing environment) rejected naming dimension
    const partial = proofBase()
    delete partial.environment
    const partialRes = await rt.callTool({ name: 'specodev_review', arguments: { projectId, type: 'review.draft', expectedRevision: getRev(), requestId: 'e25-draft-partial', payload: baseDraftV2([partial]) }, _meta: meta(revConv) })
    assert.equal(partialRes.isError, true)
    assert.equal(partialRes.structuredContent.error.code, 'EVIDENCE_REUSE_UNPROVEN')
    assert.match(partialRes.structuredContent.error.message, /environment/u)
    // Complete proof accepted, finalize pass and archive restore v2 eligibility
    const fullDraft = await rt.callTool({ name: 'specodev_review', arguments: { projectId, type: 'review.draft', expectedRevision: getRev(), requestId: 'e25-draft-v2', payload: baseDraftV2([proofBase()]) }, _meta: meta(revConv) })
    assert.equal(fullDraft.structuredContent.ok, true, JSON.stringify(fullDraft.structuredContent))
    const fin2 = await rt.callTool({ name: 'specodev_review', arguments: { projectId, type: 'review.finalize', expectedRevision: getRev(), requestId: 'e25-fin-v2', payload: { draftId: fullDraft.structuredContent.result.review.id, verdict: 'pass', reason: 'v2 independent re-adjudication with complete D03 proof', evidenceIds: [ev1] } }, _meta: meta(revConv) })
    assert.equal(fin2.structuredContent.ok, true, JSON.stringify(fin2.structuredContent))
    await rt.handleStopHook({ conversationId: revConv, rawEvent: { hookEventName: 'Stop' } })
    assert.equal(rt.acceptance.assertRequirementAccepted(projectId, 'req-session', snap1).specVersion, 1, 'pure normative wording change must recover without requirement version bump')
    assert.equal(rt.ledger.getRequirement(projectId, 'req-session').title, reqBefore.title, 'requirement title must remain unchanged')
  } finally {
    rt.close()
    env.cleanup()
  }
})
