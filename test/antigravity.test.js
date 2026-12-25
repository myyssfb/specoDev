import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { evaluatePreToolUse } from '../hosts/antigravity/server/policy.js'
import { resolveDataDir, resolveDataPaths } from '../hosts/antigravity/server/paths.js'
import {
  createAntigravityRuntime,
  formatSnapshotForModel,
  formatActionForModel,
  mcpTextResult,
  readMemberLiveTrajectory,
  UI_RESOURCE_URI,
} from '../hosts/antigravity/server/mcp-server.js'
import {
  TABS,
  buildSddTraceability,
  buildTaskDagLayout,
  buildTaskSegments,
  canPauseProject,
  canResumeProject,
  canStopProject,
  collectPendingDecisions,
  describeStartOperation,
  detectStalledTasks,
  extractActionError,
  extractWorkspaceReview,
  filterTasks,
  normalizeMemberDisplay,
  reduceTransitiveEdges,
  relatedTaskIds,
  resolveRequirementDisplayState,
  resolveTaskExecutorId,
  truncateDisplayWidth,
} from '../hosts/antigravity/app-build/src/view-model.js'
import {
  archiveAcceptedRequirement,
  lintAcceptanceCriteria,
  readWorkspaceMemory,
} from '../hosts/antigravity/server/workspace-memory.js'
import {
  discoverAvailableSkills,
  renderMountedSkillsBrief,
} from '../hosts/antigravity/server/skills-catalog.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '..')
const agyRoot = join(repoRoot, 'hosts', 'antigravity')

function shaFile(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex')
}

function makeTempDirs(prefix = 'autodev-agy-test-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'plugin-data')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(workspace, 'src', 'app.js'), 'export const ok = true\n', 'utf8')
  writeFileSync(join(workspace, 'README.md'), '# Sample Workspace\n', 'utf8')
  return {
    root,
    workspace,
    dataDir,
    cleanup() {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })
      } catch {
        // Ignore transient Windows antivirus/SQLite temp cleanup locks
      }
    },
  }
}

function metaFor(conversationId) {
  return { 'antigravity.google/conversation_id': conversationId }
}

test('Antigravity packaged assets sync cleanly, exclude reserve roles, and enforce agent allowlists', () => {
  for (const sub of ['core', 'github']) {
    for (const file of readdirSync(join(repoRoot, 'src', sub))) {
      if (!file.endsWith('.js')) continue
      assert.equal(
        shaFile(join(agyRoot, 'shared', sub, file)),
        shaFile(join(repoRoot, 'src', sub, file)),
        `shared/${sub}/${file} must match src/${sub}/${file}`,
      )
    }
  }
  assert.equal(
    shaFile(join(agyRoot, 'shared', 'host', 'evidence.js')),
    shaFile(join(repoRoot, 'src', 'host', 'evidence.js')),
    'shared/host/evidence.js must match src/host/evidence.js',
  )

  const panelHtml = readFileSync(join(agyRoot, 'ui', 'panel.html'), 'utf8')
  assert.ok(Buffer.byteLength(panelHtml, 'utf8') < 9 * 1024 * 1024)
  assert.ok(!/https?:\/\/cdn\./iu.test(panelHtml))

  const avatars = JSON.parse(readFileSync(join(agyRoot, 'app-build', 'src', 'avatars.json'), 'utf8'))
  assert.deepEqual(Object.keys(avatars).sort(), ['captain', 'critic', 'engineer', 'reviewer'])
  for (const role of Object.keys(avatars)) {
    assert.match(avatars[role], /^data:image\/png;base64,/u)
  }

  for (const agent of ['specodev-captain', 'specodev-engineer', 'specodev-reviewer', 'specodev-critic']) {
    const md = readFileSync(join(agyRoot, 'agents', `${agent}.md`), 'utf8')
    const fmMatch = md.match(/^---\r?\n([\s\S]*?)\r?\n---/u)
    assert.ok(fmMatch, `${agent} must have valid YAML frontmatter`)
    const frontmatter = fmMatch[1]
    const toolsBlockMatch = frontmatter.match(/^tools:\r?\n((?:\s+-\s+[^\r\n]+\r?\n?)*)/mu)
    const declaredTools = toolsBlockMatch
      ? toolsBlockMatch[1].split(/\r?\n/u).map((line) => line.replace(/^\s*-\s*/u, '').trim()).filter(Boolean)
      : []
    assert.ok(!declaredTools.includes('call_mcp_tool'), `${agent} must not place call_mcp_tool in tools`)
    assert.ok(!declaredTools.includes('run_command'), `${agent} must not list run_command in frontmatter tools`)
    assert.ok(/^commandExecutionPolicy:\s*off$/mu.test(frontmatter), `${agent} must disable direct shell execution`)
    assert.ok(/^inheritMcp:\s*true$/mu.test(frontmatter), `${agent} must inherit MCP tools`)
    assert.ok(!declaredTools.includes('write_file'), `${agent} must not have write_file`)
    assert.ok(!declaredTools.includes('edit_file'), `${agent} must not have edit_file`)
  }

  const resolvedDefault = resolveDataDir({ env: { PLUGIN_DATA: '' } })
  assert.ok(resolvedDefault.endsWith(join('.gemini', 'antigravity', 'plugin_data', 'specodev')))
  const paths = resolveDataPaths(resolvedDefault)
  assert.ok(paths.artifactRoot.startsWith(resolvedDefault))
})

test('UI view-model handles tabs, start statuses, zero tasks, mismatches, and action errors', () => {
  assert.deepEqual(TABS.map((t) => t.id), ['station', 'tasks', 'plan', 'evidence', 'decisions'])

  const uncertain = describeStartOperation({ id: 'op-1', state: 'uncertain', stage: 'captain', errorCode: 'CAPTAIN_START_FAILED' })
  assert.equal(uncertain.active, true)
  assert.equal(uncertain.kind, 'uncertain')

  const completed = describeStartOperation({ id: 'op-2', state: 'completed', stage: 'settle' })
  assert.equal(completed.active, false)
  assert.equal(completed.kind, 'completed')

  assert.deepEqual(buildTaskSegments([]), { total: 0, done: 0, active: 0, blocked: 0, pending: 0, capsules: [] })
  const seg4 = buildTaskSegments([
    { state: 'done' }, { state: 'running' }, { state: 'blocked' }, { state: 'pending' },
  ])
  assert.equal(seg4.total, 4)
  assert.deepEqual(seg4.capsules, ['done', 'active', 'blocked', 'pending'])

  assert.equal(canPauseProject('running'), true)
  assert.equal(canPauseProject('pausing'), false)
  assert.equal(canStopProject('pausing'), true)
  assert.equal(canResumeProject('pausing'), false)
  assert.equal(canResumeProject('paused'), true)
  assert.equal(canResumeProject('resume_required'), true)

  const dag = buildTaskDagLayout([
    { id: 't1', title: 'Base', state: 'completed', dependencies: [] },
    { id: 't2', title: 'Child A', state: 'running', dependencies: ['t1'] },
    { id: 't3', title: 'Review', state: 'pending', dependencies: ['t1', 't2'] },
  ])
  assert.equal(dag.nodes.length, 3)
  // Transitive reduction drops redundant t1->t3 edge when t1->t2->t3 exists
  assert.equal(dag.edges.length, 2)
  assert.equal(dag.hasDependencies, true)
  assert.equal(dag.nodes.find((n) => n.id === 't1').level, 0)
  assert.equal(dag.nodes.find((n) => n.id === 't2').level, 1)
  assert.equal(dag.nodes.find((n) => n.id === 't3').level, 2)

  // No-dependency tasks stack vertically (1 column) and CJK truncation counts double-width
  const noDepDag = buildTaskDagLayout([
    { id: 'a', title: '在 src/math.js 新增并导出 multiply 函数', state: 'pending', dependencies: [] },
    { id: 'b', title: '在 test/math.test.js 补充单元测试', state: 'pending', dependencies: [] },
  ])
  assert.equal(noDepDag.hasDependencies, false)
  assert.equal(noDepDag.nodes[0].x, noDepDag.nodes[1].x)
  assert.ok(noDepDag.nodes[1].y > noDepDag.nodes[0].y)
  assert.ok(truncateDisplayWidth('一二三四五六七八九十', 10).endsWith('…'))

  assert.equal(filterTasks([{ state: 'running' }, { state: 'done' }], 'active').length, 1)

  const bogus = normalizeMemberDisplay({ id: 'eng-1', role: 'engineer', activity: 'running', currentAttemptId: 'att-1' }, [])
  assert.equal(bogus.isClaimedRunning, true)

  const decisions = collectPendingDecisions({
    project: { state: 'resume_required' },
    plan: { waiting: ['确认发布'] },
    tasks: [{ id: 't-1', title: 'Task 1', blockers: [{ code: 'BLOCKED' }] }],
    reviews: [{ id: 'r-1', verdict: 'needs_revision', findings: ['缺单元测试'] }],
    prs: [{ id: 'pr-1', number: 12, state: 'awaiting_merge' }],
  })
  assert.equal(decisions.length, 5)
  assert.match(extractActionError({ ok: false, error: { code: 'FORBIDDEN', message: '拒绝' } }), /FORBIDDEN/u)
})

test('End-to-end Antigravity lifecycle: session isolation, async captain launch, engineer scope/restatement fence, verify, reviewer, stop/restart/resume', async () => {
  const { workspace, dataDir, cleanup } = makeTempDirs()
  const runtime = createAntigravityRuntime({
    pluginRoot: agyRoot,
    dataDir,
    execCommand: async (exe, args) => ({ exitCode: 0, stdout: `ran ${exe} ${args.join(' ')}`, stderr: '' }),
  })

  const rootA = 'conv-root-a'
  const rootB = 'conv-root-b'
  const coordConv = 'conv-coord-1'
  const captainConv = 'conv-captain-1'
  const engConv = 'conv-eng-1'
  const revConv = 'conv-rev-1'

  try {
    // 1. SessionStart / PreToolUse records workspacePaths for ordinary root sessions without blocking
    const rootAllow = evaluatePreToolUse({
      rawEvent: {
        hookEventName: 'PreToolUse',
        conversationId: rootA,
        workspacePaths: [workspace],
        toolCall: { name: 'read_file', args: { Path: join(workspace, 'README.md') } },
      },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
    })
    assert.deepEqual(rootAllow, { decision: 'allow' })

    // Ordinary root session cannot directly call internal captain tools
    const rootBlockedCaptainTool = evaluatePreToolUse({
      rawEvent: {
        hookEventName: 'PreToolUse',
        conversationId: rootA,
        workspacePaths: [workspace],
        toolCall: { name: 'specodev_dispatch', args: {} },
      },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
    })
    assert.equal(rootBlockedCaptainTool.decision, 'deny')

    // App-only visibility check: hidden from model list or tested explicitly
    const tools = runtime.listTools()
    const uiPollTool = tools.find((t) => t.name === 'specodev_ui_poll')
    assert.deepEqual(uiPollTool._meta.ui.visibility, ['app'])

    // Forbidden identity field rejection
    const spoofed = await runtime.callTool({
      name: 'specodev_session',
      arguments: { action: 'get', sessionId: rootB },
      _meta: metaFor(rootA),
    })
    assert.equal(spoofed.isError, true)
    assert.equal(spoofed.structuredContent.error.code, 'INVALID_INPUT')

    // Model catalog returns Antigravity official tiers only
    const catalog = await runtime.callTool({
      name: 'specodev_session',
      arguments: { action: 'models' },
      _meta: metaFor(rootA),
    })
    assert.deepEqual(catalog.structuredContent.models.map((m) => m.model), ['inherit', 'pro', 'flash', 'flash_lite'])

    // 2. Root assistant prepares controlled draft in session A
    const prep = await runtime.callTool({
      name: 'specodev_session',
      arguments: {
        action: 'prepare',
        expectedRevision: 0,
        requestId: 'prep-req-0001',
        draft: {
          name: 'Antigravity Port Demo',
          goal: 'Deliver verified feature inside src/app.js',
          requirement: { title: 'Add helper', acceptanceCriteria: [{ id: 'ac-1', text: 'Helper works and passes verification', commandIds: ['unit'] }] },
          capabilities: ['dispatch', 'workspace_write', 'verification'],
          team: { mode: 'adaptive', maxEngineers: 2, maxReviewers: 1, maxCritics: 1, autoScale: true, continuousMembers: true },
          models: {
            default: { provider: 'antigravity', model: 'flash' },
            roles: {
              captain: { provider: 'antigravity', model: 'pro' },
              engineer: { provider: 'antigravity', model: 'flash' },
              reviewer: { provider: 'antigravity', model: 'flash' },
              critic: { provider: 'antigravity', model: 'pro' },
            },
          },
        },
      },
      _meta: metaFor(rootA),
    })
    assert.equal(prep.structuredContent.ok, true, JSON.stringify(prep.structuredContent))
    const draft = prep.structuredContent.draft

    // Session B isolation check
    const pollB = await runtime.callTool({
      name: 'specodev_ui_poll',
      arguments: {},
      _meta: metaFor(rootB),
    })
    assert.equal(pollB.structuredContent.view.draft, null)
    assert.equal(pollB.structuredContent.view.team, null)

    // Root model tool cannot masquerade as captain or owner to mutate plan
    const startRes = await runtime.callTool({
      name: 'specodev_ui_start_team',
      arguments: {
        requestId: 'start-req-0001',
        expectedDraftRevision: draft.revision,
        draftDigest: draft.digest,
        capabilities: ['dispatch', 'workspace_write', 'verification'],
      },
      _meta: metaFor(rootA),
    })
    assert.equal(startRes.structuredContent.ok, true, JSON.stringify(startRes.structuredContent))
    assert.equal(startRes.structuredContent.pendingCaptain, true)
    assert.equal(startRes.structuredContent.operation.state, 'starting')
    const projectId = startRes.structuredContent.launch.projectId

    // Captain is NOT completed just because UI start returned pending launch
    const pollBeforeCaptain = await runtime.callTool({ name: 'specodev_ui_poll', arguments: {}, _meta: metaFor(rootA) })
    assert.equal(pollBeforeCaptain.structuredContent.view.startOperation.state, 'starting')
    assert.equal(pollBeforeCaptain.structuredContent.view.team.snapshot.members[0].sessionId, null)

    // Root conversation calling specodev_plan is denied as external/session actor
    const rootModelWrite = await runtime.callTool({
      name: 'specodev_plan',
      arguments: {
        projectId,
        type: 'plan.save',
        expectedRevision: 1,
        requestId: 'forged-plan-01',
        payload: { requirementId: 'req-1', goal: 'spoof', steps: [{ title: 's1' }] },
      },
      _meta: metaFor(rootA),
    })
    assert.equal(rootModelWrite.isError, true)
    assert.ok(['FORBIDDEN', 'UNAUTHENTICATED'].includes(rootModelWrite.structuredContent.error.code))

    // 3. Launch targets current main conversation (no unwanted extra top-level chat) and coordinator marker guard still enforces strict fence if used
    const launch = startRes.structuredContent.launch
    assert.equal(launch.target, 'current')
    assert.ok(launch.message.includes(launch.captainMarker))
    const coordWriteDeny = evaluatePreToolUse({
      rawEvent: {
        hookEventName: 'PreToolUse',
        conversationId: coordConv,
        lastUserInput: `${launch.coordinatorMarker}\n${launch.message}`,
        toolCall: { name: 'write_file', args: { Path: join(workspace, 'src', 'app.js') } },
      },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
    })
    assert.equal(coordWriteDeny.decision, 'deny')

    const coordWrongSubagent = evaluatePreToolUse({
      rawEvent: {
        hookEventName: 'PreToolUse',
        conversationId: coordConv,
        toolCall: { name: 'invoke_subagent', args: { TypeName: 'specodev-engineer', Prompt: launch.captainMarker } },
      },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
    })
    assert.equal(coordWrongSubagent.decision, 'deny')

    const coordCaptainInvokeAllow = evaluatePreToolUse({
      rawEvent: {
        hookEventName: 'PreToolUse',
        conversationId: coordConv,
        toolCall: { name: 'invoke_subagent', args: { TypeName: 'specodev-captain', Prompt: `${launch.captainMarker}\nProject ${projectId}` } },
      },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
    })
    assert.deepEqual(coordCaptainInvokeAllow, { decision: 'allow' })

    // 4. Captain binds on its first tool call even when ai-memory injects consumed coordinator marker at step_index 0
    const captainTranscript = join(dataDir, 'captain-transcript.jsonl')
    writeFileSync(captainTranscript, [
      JSON.stringify({
        step_index: 0,
        source: 'SYSTEM_SDK',
        type: 'SYSTEM_MESSAGE',
        content: `<!-- ai-memory:untrusted-history:start -->\n- ${launch.coordinatorMarker}\n<!-- ai-memory:untrusted-history:end -->`,
      }),
      JSON.stringify({
        step_index: 1,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-11T03:07:15Z sender=${coordConv} priority=MESSAGE_PRIORITY_HIGH content=${launch.captainMarker}\nStart captain\n</SYSTEM_MESSAGE>`,
      }),
    ].join('\n') + '\n', 'utf8')

    let boundCaptainInfo = null
    const captainSnapAllow = evaluatePreToolUse({
      rawEvent: {
        hookEventName: 'PreToolUse',
        conversationId: captainConv,
        transcriptPath: captainTranscript,
        toolCall: { name: 'mcp_specodev_specodev_specodev_snapshot', args: { projectId } },
      },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
      onCaptainBound(info) {
        boundCaptainInfo = info
        runtime.control.confirmCaptainLaunch(info)
      },
    })
    assert.deepEqual(captainSnapAllow, { decision: 'allow' })
    assert.equal(boundCaptainInfo.sessionId, captainConv)

    // Unrelated ordinary conversation whose transcript contains a consumed marker in a tool output is NEVER blocked
    const ordinaryTranscript = join(dataDir, 'ordinary-transcript.jsonl')
    writeFileSync(ordinaryTranscript, [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n帮我查日志\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Reading log' }),
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', content: `Read output: ${launch.coordinatorMarker}` }),
    ].join('\n') + '\n', 'utf8')
    const ordinaryNotBlocked = evaluatePreToolUse({
      rawEvent: {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-ordinary-reader',
        transcriptPath: ordinaryTranscript,
        toolCall: { name: 'run_command', args: { CommandLine: 'echo ok' } },
      },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
    })
    assert.deepEqual(ordinaryNotBlocked, { decision: 'allow' })

    const pollAfterCaptain = await runtime.callTool({ name: 'specodev_ui_poll', arguments: {}, _meta: metaFor(rootA) })
    assert.equal(pollAfterCaptain.structuredContent.view.startOperation.state, 'completed')
    assert.equal(pollAfterCaptain.structuredContent.view.team.snapshot.members[0].sessionId, captainConv)
    assert.equal(pollAfterCaptain.structuredContent.view.team.snapshot.host.state, 'online')
    assert.equal(pollAfterCaptain.structuredContent.view.team.snapshot.host.version, 'antigravity-2.39')

    // Replay of captain launch marker from another conversation fails closed
    const replayDeny = evaluatePreToolUse({
      rawEvent: {
        hookEventName: 'PreToolUse',
        conversationId: 'conv-attacker',
        lastUserInput: `${launch.captainMarker}\nSteal`,
        toolCall: { name: 'read_file', args: { Path: join(workspace, 'README.md') } },
      },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
    })
    assert.equal(replayDeny.decision, 'deny')

    // Captain is blocked from write_file and run_command
    const capWriteDeny = evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: captainConv, toolCall: { name: 'write_file', args: { Path: join(workspace, 'src', 'app.js') } } },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
    })
    assert.equal(capWriteDeny.decision, 'deny')

    // 5. Captain reads snapshot, creates plan, task, scales engineer & reviewer, dispatches task
    const snapRes = await runtime.callTool({ name: 'specodev_snapshot', arguments: { projectId }, _meta: metaFor(captainConv) })
    const snap = snapRes.structuredContent
    const reqId = snap.requirements[0].id
    let rev = snap.revision

    const planRes = await runtime.callTool({
      name: 'specodev_plan',
      arguments: {
        projectId,
        type: 'plan.save',
        expectedRevision: rev,
        requestId: 'cap-plan-0001',
        payload: { requirementId: reqId, goal: 'Implement src/app.js helper', steps: [{ id: 's1', text: 'Implement helper', state: 'planned' }] },
      },
      _meta: metaFor(captainConv),
    })
    assert.equal(planRes.structuredContent.ok, true, JSON.stringify(planRes.structuredContent))
    rev = planRes.structuredContent.revision

    const taskRes = await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: rev,
        requestId: 'cap-task-0001',
        payload: {
          requirementId: reqId,
          title: 'Update src/app.js',
          kind: 'implementation',
          inScope: ['src/app.js'],
          acceptanceCriteria: [{ id: 'ac-1', text: 'Helper exported and verified', commandIds: ['unit'] }],
          verifyCommands: [{ id: 'unit', executable: 'node', args: ['--version'] }],
        },
      },
      _meta: metaFor(captainConv),
    })
    assert.equal(taskRes.structuredContent.ok, true, JSON.stringify(taskRes.structuredContent))
    rev = taskRes.structuredContent.revision
    const taskId = taskRes.structuredContent.result.snapshot.tasks[0].id

    const scaleEng = await runtime.callTool({
      name: 'specodev_team',
      arguments: { projectId, type: 'team.scale', expectedRevision: rev, requestId: 'cap-scale-eng-1', payload: { role: 'engineer', count: 1, reason: 'Implement scoped task' } },
      _meta: metaFor(captainConv),
    })
    assert.equal(scaleEng.structuredContent.ok, true)
    const engineerId = scaleEng.structuredContent.result.members[0].id
    rev = scaleEng.structuredContent.revision

    const scaleRev = await runtime.callTool({
      name: 'specodev_team',
      arguments: { projectId, type: 'team.scale', expectedRevision: rev, requestId: 'cap-scale-rev-1', payload: { role: 'reviewer', count: 1, reason: 'Independent acceptance' } },
      _meta: metaFor(captainConv),
    })
    assert.equal(scaleRev.structuredContent.ok, true)
    const reviewerId = scaleRev.structuredContent.result.members[0].id
    rev = scaleRev.structuredContent.revision

    const dispatchRes = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: rev, requestId: 'cap-disp-0001', payload: { taskId, memberId: engineerId } },
      _meta: metaFor(captainConv),
    })
    assert.equal(dispatchRes.structuredContent.ok, true)
    assert.equal(dispatchRes.structuredContent.result.pendingMember, true)
    const engLaunch = dispatchRes.structuredContent.result.launch
    const attemptId = dispatchRes.structuredContent.result.attemptId

    // 6. Engineer binds on tool #0 -> PreToolUse blocks native write_file AND blocks specodev_write before restatement
    const engNativeWriteDeny = evaluatePreToolUse({
      rawEvent: {
        hookEventName: 'PreToolUse',
        conversationId: engConv,
        lastUserInput: engLaunch.launchBrief,
        toolCall: { name: 'write_file', args: { Path: join(workspace, 'src', 'app.js') } },
      },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
      onMemberBound({ projectId: pId, memberId: mId, attemptId: aId, sessionId: sId, nonce }) {
        const cur = runtime.ledger.getProject(pId)
        runtime.ledger.recordDispatchAccepted({ projectId: pId, expectedRevision: cur.revision, attemptId: aId, hostMessageId: nonce, sessionId: sId })
        runtime.ledger.markMemberSession({ projectId: pId, memberId: mId, sessionId: sId })
      },
    })
    assert.equal(engNativeWriteDeny.decision, 'deny')
    assert.match(engNativeWriteDeny.reason, /specodev_write/u)
    assert.equal(runtime.ledger.getMember(projectId, engineerId).sessionId, engConv)

    const engPreRestateWrite = evaluatePreToolUse({
      rawEvent: {
        hookEventName: 'PreToolUse',
        conversationId: engConv,
        toolCall: { name: 'mcp_specodev_specodev_specodev_write', args: { projectId, taskId, attemptId, path: 'src/app.js' } },
      },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
    })
    assert.equal(engPreRestateWrite.decision, 'deny')
    assert.match(engPreRestateWrite.reason, /task\.restate/u)

    // Engineer submits task.restate
    const engSnap = await runtime.callTool({ name: 'specodev_snapshot', arguments: { projectId }, _meta: metaFor(engConv) })
    const restateRes = await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.restate',
        expectedRevision: engSnap.structuredContent.revision,
        requestId: 'eng-restate-0001',
        payload: { taskId, attemptId, implements: 'src/app.js helper', acceptance: 'passes node --version check', excluded: 'README.md' },
      },
      _meta: metaFor(engConv),
    })
    assert.equal(restateRes.structuredContent.ok, true, JSON.stringify(restateRes.structuredContent))

    // Native edit_file remains unconditionally DENIED even after task.restate
    const nativeEditDeny = evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: engConv, toolCall: { name: 'edit_file', args: { Path: join(workspace, 'src', 'app.js') } } },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
    })
    assert.equal(nativeEditDeny.decision, 'deny')
    assert.match(nativeEditDeny.reason, /specodev_write/u)

    // Controlled specodev_write outside inScope is DENIED
    const outOfScopeDeny = evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: engConv, toolCall: { name: 'mcp_specodev_specodev_specodev_write', args: { projectId, taskId, attemptId, path: 'README.md' } } },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
    })
    assert.equal(outOfScopeDeny.decision, 'deny')
    assert.match(outOfScopeDeny.reason, /inScope/u)

    // Controlled specodev_write inside inScope is ALLOWED
    const inScopeAllow = evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: engConv, toolCall: { name: 'mcp_specodev_specodev_specodev_write', args: { projectId, taskId, attemptId, path: 'src/app.js' } } },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
    })
    assert.deepEqual(inScopeAllow, { decision: 'allow' })

    // Run frozen verification via specodev_verify and submit task.result
    const verRes = await runtime.callTool({
      name: 'specodev_verify',
      arguments: {
        projectId,
        type: 'verification.run',
        expectedRevision: restateRes.structuredContent.revision,
        requestId: 'eng-verify-0001',
        payload: { taskId, attemptId, snapshotId: `snap-${reqId}`, commandId: 'unit' },
      },
      _meta: metaFor(engConv),
    })
    assert.equal(verRes.structuredContent.ok, true)
    assert.equal(verRes.structuredContent.result.commandId, 'unit')
    const snapAfterVer = await runtime.callTool({ name: 'specodev_snapshot', arguments: { projectId }, _meta: metaFor(engConv) })
    const verified = snapAfterVer.structuredContent
    assert.equal(verified.project.activeRequirementId, reqId)
    assert.ok(verified.latestSnapshotId)
    assert.equal(verified.latestSnapshotId, verRes.structuredContent.result.snapshotId)
    assert.equal(verified.evidence[0].commandId, 'unit')
    assert.equal(verified.tasks[0].requirementId, reqId)
    assert.deepEqual(verified.tasks[0].acceptanceCriteria[0].commandIds, ['unit'])
    const evId = snapAfterVer.structuredContent.evidence[0].id
    assert.equal(snapAfterVer.structuredContent.evidence[0].status, 'passed')

    const resSubmit = await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.result',
        expectedRevision: snapAfterVer.structuredContent.revision,
        requestId: 'eng-result-0001',
        payload: { taskId, attemptId, status: 'completed', summary: 'Implemented helper and verified', evidenceIds: [evId] },
      },
      _meta: metaFor(engConv),
    })
    assert.equal(resSubmit.structuredContent.ok, true)

    // Engineer cannot finalize acceptance review
    const engSelfApprove = await runtime.callTool({
      name: 'specodev_review',
      arguments: {
        projectId,
        type: 'review.finalize',
        expectedRevision: resSubmit.structuredContent.revision,
        requestId: 'eng-rev-forbid',
        payload: { draftId: 'rev-fake-1', verdict: 'pass', reason: 'Attempted self-approval' },
      },
      _meta: metaFor(engConv),
    })
    assert.equal(engSelfApprove.isError, true)
    assert.equal(engSelfApprove.structuredContent.error.code, 'FORBIDDEN')

    // Captain creates review task & dispatches independent reviewer
    const revTaskRes = await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: resSubmit.structuredContent.revision,
        requestId: 'cap-revtask-01',
        payload: {
          requirementId: reqId,
          title: 'Independent acceptance review',
          kind: 'review',
          dependencies: [taskId],
          inScope: [],
          acceptanceCriteria: [{ id: 'ac-1', text: 'Helper verified with host receipt', commandIds: ['unit'] }],
          verifyCommands: [{ id: 'unit', executable: 'node', args: ['--version'] }],
        },
      },
      _meta: metaFor(captainConv),
    })
    assert.equal(revTaskRes.structuredContent.ok, true)
    const revTaskId = revTaskRes.structuredContent.result.snapshot.tasks.find((t) => t.kind === 'review').id

    const revDispatch = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: {
        projectId,
        type: 'task.dispatch',
        expectedRevision: revTaskRes.structuredContent.revision,
        requestId: 'cap-revdisp-01',
        payload: { taskId: revTaskId, memberId: reviewerId },
      },
      _meta: metaFor(captainConv),
    })
    assert.equal(revDispatch.structuredContent.ok, true, JSON.stringify(revDispatch.structuredContent))
    const revLaunch = revDispatch.structuredContent.result.launch
    const revAttemptId = revDispatch.structuredContent.result.attemptId
    // Settle engineer attempt via authentic host Stop hook after handback (F07)
    await runtime.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })

    // Reviewer binds via PreToolUse -> cannot write_file, submits review.draft & review.finalize
    const revWriteDeny = evaluatePreToolUse({
      rawEvent: {
        hookEventName: 'PreToolUse',
        conversationId: revConv,
        lastUserInput: revLaunch.launchBrief,
        toolCall: { name: 'write_file', args: { Path: join(workspace, 'src', 'app.js') } },
      },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
      onMemberBound({ projectId: pId, attemptId: aId, sessionId: sId, nonce }) {
        const cur = runtime.ledger.getProject(pId)
        runtime.ledger.recordDispatchAccepted({ projectId: pId, expectedRevision: cur.revision, attemptId: aId, hostMessageId: nonce, sessionId: sId })
      },
    })
    assert.equal(revWriteDeny.decision, 'deny')

    const revSnap = await runtime.callTool({ name: 'specodev_snapshot', arguments: { projectId }, _meta: metaFor(revConv) })
    const latestSnapId = revSnap.structuredContent.latestSnapshotId
    const revDraft = await runtime.callTool({
      name: 'specodev_review',
      arguments: {
        projectId,
        type: 'review.draft',
        expectedRevision: revSnap.structuredContent.revision,
        requestId: 'rev-draft-01',
        payload: {
          taskId: revTaskId,
          attemptId: revAttemptId,
          snapshotId: latestSnapId,
          criteria: [{ criterionId: 'ac-1', status: 'passed', evidenceIds: [evId], reason: 'verified helper output', businessBasis: 'matches ac-1', normativeCheck: 'checked constitution' }],
          findings: [],
          evidenceIds: [evId],
        },
      },
      _meta: metaFor(revConv),
    })
    assert.equal(revDraft.structuredContent.ok, true, JSON.stringify(revDraft.structuredContent))
    const reviewDraftId = revDraft.structuredContent.result.snapshot.reviews.at(-1).id

    const extra = runtime.ledger.addTask({ projectId, expectedRevision: revDraft.structuredContent.revision,
      id: 'pending-component', requirementId: reqId, kind: 'implementation', title: 'Pending component' })
    const revFinal = await runtime.callTool({
      name: 'specodev_review',
      arguments: {
        projectId,
        type: 'review.finalize',
        expectedRevision: extra.project.revision,
        requestId: 'rev-final-01',
        payload: { draftId: reviewDraftId, verdict: 'pass', reason: 'Independent acceptance passed with host evidence', evidenceIds: [evId] },
      },
      _meta: metaFor(revConv),
    })
    assert.equal(revFinal.structuredContent.ok, true, JSON.stringify(revFinal.structuredContent))
    assert.equal(revFinal.structuredContent.result.snapshot.reviews.at(-1).verdict, 'pass')
    assert.equal(revFinal.structuredContent.result.quiescenceRequired, true)
    const stopRevLifecycle = await runtime.handleStopHook({ conversationId: revConv, rawEvent: { hookEventName: 'Stop' } })
    assert.ok(stopRevLifecycle.settledAttemptIds.includes(revAttemptId))
    const blockedArchive = archiveAcceptedRequirement({ ledger: runtime.ledger, acceptance: runtime.acceptance, projectId, requirementId: reqId, snapshotId: latestSnapId })
    assert.equal(blockedArchive.archived, false)
    assert.equal(blockedArchive.reason, 'ACCEPTANCE_BLOCKED')
    assert.equal(existsSync(join(workspace, '.specodev', 'specs')), false)
    let latestRev = runtime.ledger.getProject(projectId).revision

    // 7. Pause settles immediately to paused (not stuck in pausing) and can resume cleanly
    const pauseRes = await runtime.callTool({
      name: 'specodev_ui_action',
      arguments: { projectId, type: 'project.pause', expectedRevision: latestRev, requestId: 'ui-pause-0001', payload: { reason: 'User pause' } },
      _meta: metaFor(rootA),
    })
    assert.equal(pauseRes.structuredContent.ok, true)
    assert.equal(pauseRes.structuredContent.view.team.snapshot.project.state, 'paused')

    // Captain dispatch while paused is denied by PreToolUse
    const pausedCaptainDeny = evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: captainConv, toolCall: { name: 'specodev_dispatch', args: { projectId } } },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
    })
    assert.equal(pausedCaptainDeny.decision, 'deny')

    // Resuming directly from settled paused state succeeds
    const resumeFromPaused = await runtime.callTool({
      name: 'specodev_ui_action',
      arguments: {
        projectId,
        type: 'project.resume',
        expectedRevision: pauseRes.structuredContent.view.team.snapshot.project.revision,
        requestId: 'ui-resume-pause1',
        payload: {},
      },
      _meta: metaFor(rootA),
    })
    assert.equal(resumeFromPaused.structuredContent.ok, true, JSON.stringify(resumeFromPaused.structuredContent))
    assert.equal(resumeFromPaused.structuredContent.view.team.snapshot.project.state, 'running')

    // Cold restart on same dataDir requires manual resume
    runtime.close()
    const restarted = createAntigravityRuntime({ pluginRoot: agyRoot, dataDir })
    try {
      const restartedPoll = await restarted.callTool({ name: 'specodev_ui_poll', arguments: {}, _meta: metaFor(rootA) })
      assert.equal(restartedPoll.structuredContent.view.team.snapshot.project.state, 'resume_required')

      const resumeRes = await restarted.callTool({
        name: 'specodev_ui_action',
        arguments: {
          projectId,
          type: 'project.resume',
          expectedRevision: restartedPoll.structuredContent.view.team.snapshot.project.revision,
          requestId: 'ui-resume-0001',
          payload: {},
        },
        _meta: metaFor(rootA),
      })
      assert.equal(resumeRes.structuredContent.ok, true)
      assert.equal(resumeRes.structuredContent.result.pendingCaptain, true)
      assert.equal(resumeRes.structuredContent.result.snapshot.project.state, 'running')
    } finally {
      restarted.close()
    }
  } finally {
    try { runtime.close() } catch { /* already closed */ }
    cleanup()
  }
})

test('Subprocess stdio MCP server + hook.mjs enforce IPC auth and ordinary vs managed guards', async () => {
  const { workspace, dataDir, cleanup } = makeTempDirs('autodev-agy-proc-')
  const nodeBin = process.execPath
  const nodeEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  const mcpScript = join(agyRoot, 'server', 'mcp-server.js')
  const hookScript = join(agyRoot, 'scripts', 'hook.mjs')

  const child = spawn(nodeBin, [mcpScript, '--plugin-root', agyRoot, '--data-dir', dataDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: nodeEnv,
    windowsHide: true,
  })

  function rpc(id, method, params) {
    return new Promise((resolvePromise, rejectPromise) => {
      let buf = ''
      const onData = (chunk) => {
        buf += chunk.toString('utf8')
        const lines = buf.split(/\r?\n/u)
        buf = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.trim()) continue
          const msg = JSON.parse(line)
          if (msg.id === id) {
            child.stdout.off('data', onData)
            resolvePromise(msg)
            return
          }
        }
      }
      child.stdout.on('data', onData)
      child.once('error', rejectPromise)
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  function runHook(stdinObj) {
    return new Promise((resolvePromise, rejectPromise) => {
      const h = spawn(nodeBin, [hookScript, '--event', 'PreToolUse', '--data-dir', dataDir], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: nodeEnv,
        windowsHide: true,
      })
      let out = ''
      h.stdout.on('data', (c) => { out += c.toString('utf8') })
      h.once('error', rejectPromise)
      h.once('close', (code) => resolvePromise({ code, body: JSON.parse(out.trim()) }))
      h.stdin.end(JSON.stringify(stdinObj))
    })
  }

  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {} })
    assert.equal(init.result.serverInfo.name, 'specodev')

    const toolsList = await rpc(2, 'tools/list', {})
    assert.ok(toolsList.result.tools.some((t) => t.name === 'specodev_panel' && t._meta?.['com.google.antigravity/ui']?.entrypoints?.[0]?.type === 'aux_pane'))
    assert.ok(toolsList.result.tools.some((t) => t.name === 'specodev_ui_start_team' && t._meta?.ui?.visibility?.[0] === 'app'))

    const resRead = await rpc(3, 'resources/read', { uri: UI_RESOURCE_URI })
    assert.equal(resRead.result.contents[0].mimeType, 'text/html;profile=mcp-app')
    assert.ok(resRead.result.contents[0].text.includes('starlight') || resRead.result.contents[0].text.includes('<div id="root">'))

    assert.ok(existsSync(join(dataDir, 'hook-ipc.json')))

    // Ordinary conversation tool passes
    const normalHook = await runHook({
      hookEventName: 'PreToolUse',
      conversationId: 'conv-ordinary-user',
      workspacePaths: [workspace],
      toolCall: { name: 'write_file', args: { Path: join(workspace, 'README.md') } },
    })
    assert.deepEqual(normalHook.body, { decision: 'allow' })

    // Ordinary conversation trying internal specodev_dispatch fails
    const deniedHook = await runHook({
      hookEventName: 'PreToolUse',
      conversationId: 'conv-ordinary-user',
      workspacePaths: [workspace],
      toolCall: { name: 'specodev_dispatch', args: {} },
    })
    assert.equal(deniedHook.body.decision, 'deny')
  } finally {
    child.stdin.end()
    await new Promise((r) => child.once('close', r))
    cleanup()
  }
})

test('deadlocks #1-#4 fixed: verification closure, FILE_BUSY release, task.retry, team.retire & task.reassign settlement, upstream launchBrief', async () => {
  const { workspace, dataDir, cleanup } = makeTempDirs('autodev-agy-deadlocks-')
  const runtime = createAntigravityRuntime({
    pluginRoot: agyRoot,
    dataDir,
    execCommand: async () => ({ exitCode: 0, stdout: 'ok 4/4 tests passed', stderr: '' }),
  })
  const rootConv = 'conv-deadlock-root'
  const captainConv = 'conv-deadlock-captain'
  const engConv = 'conv-deadlock-eng'
  const revConv1 = 'conv-deadlock-rev1'
  const revConv2 = 'conv-deadlock-rev2'

  try {
    runtime.runtimeStore.recordWorkspace({ sessionId: rootConv, workspace, source: 'host_workspace_paths' })
    const prep = await runtime.callTool({
      name: 'specodev_session',
      arguments: {
        action: 'prepare',
        expectedRevision: 0,
        requestId: 'dl-prep-0001',
        draft: {
          name: 'DeadlockCheck',
          goal: 'Verify all 4 lifecycle deadlocks are fixed',
          requirement: {
            title: 'Add multiply',
            acceptanceCriteria: [{ id: 'ac-1', text: 'src/app.js implements multiply and passes tests', commandIds: ['unit'] }],
          },
          capabilities: ['dispatch', 'workspace_write', 'verification'],
          models: {
            default: { provider: 'antigravity', model: 'inherit' },
            roles: {
              captain: { provider: 'antigravity', model: 'pro' },
              engineer: { provider: 'antigravity', model: 'flash' },
              reviewer: { provider: 'antigravity', model: 'flash' },
              critic: { provider: 'antigravity', model: 'pro' },
            },
          },
          team: { mode: 'adaptive', maxEngineers: 2, maxReviewers: 1, maxCritics: 1, autoScale: true, continuousMembers: true },
        },
      },
      _meta: metaFor(rootConv),
    })
    const draft = prep.structuredContent.draft
    const started = await runtime.callTool({
      name: 'specodev_ui_start_team',
      arguments: {
        requestId: 'dl-start-0001',
        expectedDraftRevision: draft.revision,
        draftDigest: draft.digest,
        capabilities: ['dispatch', 'workspace_write', 'verification'],
      },
      _meta: metaFor(rootConv),
    })
    assert.equal(started.structuredContent.ok, true, JSON.stringify(started.structuredContent))
    const launch = started.structuredContent.launch
    const projectId = launch.projectId

    // Bind captain
    const capBind = evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: captainConv, lastUserInput: launch.captainMarker, toolCall: { name: 'specodev_snapshot', args: { projectId } } },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
      onCaptainBound({ projectId: pId, memberId, sessionId }) {
        runtime.control.confirmCaptainLaunch({ projectId: pId, memberId, sessionId })
      },
    })
    assert.deepEqual(capBind, { decision: 'allow' })

    const snap0 = await runtime.callTool({ name: 'specodev_snapshot', arguments: { projectId }, _meta: metaFor(captainConv) })
    const reqId = snap0.structuredContent.requirements[0].id
    let rev = snap0.structuredContent.revision

    // Scale 1 engineer + 1 reviewer (maxReviewers: 1)
    const scEng = await runtime.callTool({
      name: 'specodev_team',
      arguments: { projectId, type: 'team.scale', expectedRevision: rev, requestId: 'dl-scale-eng', payload: { role: 'engineer', count: 1, reason: 'impl' } },
      _meta: metaFor(captainConv),
    })
    const engineerId = scEng.structuredContent.result.members.find((m) => m.role === 'engineer').id
    rev = scEng.structuredContent.revision

    const scRev = await runtime.callTool({
      name: 'specodev_team',
      arguments: { projectId, type: 'team.scale', expectedRevision: rev, requestId: 'dl-scale-rev', payload: { role: 'reviewer', count: 1, reason: 'verify' } },
      _meta: metaFor(captainConv),
    })
    const reviewerId1 = scRev.structuredContent.result.members.find((m) => m.role === 'reviewer').id
    rev = scRev.structuredContent.revision

    // Add T1 (implementation) touching src/app.js
    const addT1 = await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: rev,
        requestId: 'dl-add-t1',
        payload: {
          requirementId: reqId,
          title: 'Implement multiply in src/app.js',
          kind: 'implementation',
          inScope: ['src/app.js'],
          verifyCommands: [{ id: 'unit', executable: 'node', args: ['--test'] }],
        },
      },
      _meta: metaFor(captainConv),
    })
    const t1Id = addT1.structuredContent.result.snapshot.tasks[0].id
    rev = addT1.structuredContent.revision

    // Dispatch T1 to engineer -> bind -> restate -> fail first (tests Deadlock #3 task.retry!)
    const disp1 = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: rev, requestId: 'dl-disp-t1-1', payload: { taskId: t1Id, memberId: engineerId } },
      _meta: metaFor(captainConv),
    })
    const att1 = disp1.structuredContent.result.attemptId
    evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: engConv, lastUserInput: disp1.structuredContent.result.launch.launchBrief, toolCall: { name: 'specodev_snapshot', args: { projectId } } },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
      onMemberBound({ projectId: pId, attemptId: aId, sessionId: sId, nonce }) {
        const cur = runtime.ledger.getProject(pId)
        runtime.ledger.recordDispatchAccepted({ projectId: pId, expectedRevision: cur.revision, attemptId: aId, hostMessageId: nonce, sessionId: sId })
        runtime.ledger.markMemberSession({ projectId: pId, memberId: engineerId, sessionId: sId, activity: 'running', attemptId: aId })
      },
    })
    rev = runtime.ledger.getProject(projectId).revision
    const rest1 = await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.restate', expectedRevision: rev, requestId: 'dl-rest-1', payload: { taskId: t1Id, attemptId: att1, implements: 'multiply', acceptance: 'tests pass', excluded: 'none' } },
      _meta: metaFor(engConv),
    })
    rev = rest1.structuredContent.revision
    const fail1 = await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.result', expectedRevision: rev, requestId: 'dl-fail-1', payload: { taskId: t1Id, attemptId: att1, status: 'failed', failure: { code: 'BAD_CMD', summary: 'transient fail', uncertain: false } } },
      _meta: metaFor(engConv),
    })
    assert.equal(fail1.structuredContent.ok, true)
    await runtime.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })
    rev = runtime.ledger.getProject(projectId).revision

    // Deadlock #3: Captain retries failed task via specodev_task(task.retry)
    const retry1 = await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.retry', expectedRevision: rev, requestId: 'dl-retry-t1', payload: { taskId: t1Id } },
      _meta: metaFor(captainConv),
    })
    assert.equal(retry1.structuredContent.ok, true, JSON.stringify(retry1.structuredContent))
    assert.equal(runtime.ledger.getTask(projectId, t1Id).state, 'pending')
    rev = retry1.structuredContent.revision

    // Re-dispatch T1 to same engineer (reused session), restate, verify, complete
    const disp1b = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: rev, requestId: 'dl-disp-t1-2', payload: { taskId: t1Id, memberId: engineerId } },
      _meta: metaFor(captainConv),
    })
    assert.equal(disp1b.structuredContent.ok, true, JSON.stringify(disp1b.structuredContent))
    const att1b = disp1b.structuredContent.result.attemptId
    rev = runtime.ledger.getProject(projectId).revision
    const rest1b = await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.restate', expectedRevision: rev, requestId: 'dl-rest-1b', payload: { taskId: t1Id, attemptId: att1b, implements: 'multiply', acceptance: 'tests pass', excluded: 'none' } },
      _meta: metaFor(engConv),
    })
    rev = rest1b.structuredContent.revision
    const ver1 = await runtime.callTool({
      name: 'specodev_verify',
      arguments: { projectId, type: 'verification.run', expectedRevision: rev, requestId: 'dl-ver-1', payload: { taskId: t1Id, attemptId: att1b, snapshotId: `snap-${reqId}`, commandId: 'unit' } },
      _meta: metaFor(engConv),
    })
    assert.equal(ver1.structuredContent.ok, true)
    const ev1Id = ver1.structuredContent.result.evidenceId
    rev = runtime.ledger.getProject(projectId).revision
    const done1 = await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.result', expectedRevision: rev, requestId: 'dl-done-1', payload: { taskId: t1Id, attemptId: att1b, status: 'completed', summary: 'Implemented multiply in src/app.js', evidenceIds: [ev1Id] } },
      _meta: metaFor(engConv),
    })
    assert.equal(done1.structuredContent.ok, true)
    assert.equal(done1.structuredContent.result.quiescenceRequired, true)
    const stop1b = await runtime.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })
    assert.ok(stop1b.settledAttemptIds.includes(att1b))
    rev = runtime.ledger.getProject(projectId).revision

    // Deadlock #2: A follow-up repair task touching the SAME src/app.js dispatches with ZERO FILE_BUSY!
    const addRepair = await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: rev,
        requestId: 'dl-add-repair',
        payload: { requirementId: reqId, title: 'Polish src/app.js edge case', kind: 'repair', dependencies: [t1Id], inScope: ['src/app.js'] },
      },
      _meta: metaFor(captainConv),
    })
    const repairId = addRepair.structuredContent.result.snapshot.tasks.find((t) => t.kind === 'repair').id
    rev = addRepair.structuredContent.revision
    const dispRepair = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: rev, requestId: 'dl-disp-repair', payload: { taskId: repairId, memberId: engineerId } },
      _meta: metaFor(captainConv),
    })
    assert.equal(dispRepair.structuredContent.ok, true, JSON.stringify(dispRepair.structuredContent))
    // Upstream completed dependency summary & evidenceIds propagated into launchBrief!
    const repairBrief = dispRepair.structuredContent.result.invocation?.launchBrief
      ?? dispRepair.structuredContent.result.launch?.launchBrief
      ?? ''
    assert.ok(repairBrief.includes('Implemented multiply in src/app.js'), repairBrief)
    assert.ok(repairBrief.includes(ev1Id), repairBrief)

    // Deadlock #4b (hardened by C09/D04): Reassign freezes old attempt in stopping/recovery_pending until audited user quiescence confirmation
    rev = runtime.ledger.getProject(projectId).revision
    const reass = await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.reassign', expectedRevision: rev, requestId: 'dl-reassign', payload: { taskId: repairId, toMemberId: engineerId, reason: 'reset attempt' } },
      _meta: metaFor(captainConv),
    })
    assert.equal(reass.structuredContent.ok, true, JSON.stringify(reass.structuredContent))
    assert.equal(reass.structuredContent.result.quiescenceRequired, true)
    assert.equal(runtime.ledger.getTask(projectId, repairId).state, 'recovery_pending')
    const reassAttId = reass.structuredContent.result.unsettledAttemptId
    const reassAtt = runtime.ledger.getAttempt(projectId, reassAttId)
    rev = runtime.ledger.getProject(projectId).revision
    const confirmReass = await runtime.callTool({
      name: 'specodev_ui_confirm_quiescence',
      arguments: { projectId, expectedRevision: rev, requestId: 'dl-confirm-reassign', attemptId: reassAttId, expectedGeneration: reassAtt.generation, reason: 'confirmed old attempt exited' },
      _meta: metaFor(rootConv),
    })
    assert.equal(confirmReass.structuredContent.ok, true, JSON.stringify(confirmReass.structuredContent))
    assert.equal(runtime.ledger.getTask(projectId, repairId).state, 'pending')
    rev = runtime.ledger.getProject(projectId).revision

    // Deadlock #1: kind="verification" dispatched to reviewer closes cleanly with trusted passed evidence!
    const addVerTask = await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: rev,
        requestId: 'dl-add-ver',
        payload: {
          requirementId: reqId,
          title: 'Run npm test verification',
          kind: 'verification',
          dependencies: [t1Id],
          inScope: [],
          verifyCommands: [{ id: 'unit', executable: 'node', args: ['--test'] }],
        },
      },
      _meta: metaFor(captainConv),
    })
    const verTaskId = addVerTask.structuredContent.result.snapshot.tasks.find((t) => t.kind === 'verification').id
    rev = addVerTask.structuredContent.revision

    const dispVer = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: rev, requestId: 'dl-disp-ver', payload: { taskId: verTaskId, memberId: reviewerId1 } },
      _meta: metaFor(captainConv),
    })
    assert.equal(dispVer.structuredContent.ok, true)
    const verAttId = dispVer.structuredContent.result.attemptId
    const verBrief = dispVer.structuredContent.result.launch.launchBrief
    assert.ok(verBrief.includes('specodev_task 提交 task.result'))

    // Bind reviewer1 via PreToolUse -> verify hook allows specodev_task(task.result) and DENIES specodev_task(task.add)
    const hookRevResultAllow = evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: revConv1, lastUserInput: verBrief, toolCall: { name: 'mcp_specodev_specodev_specodev_task', args: { type: 'task.result' } } },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
      onMemberBound({ projectId: pId, attemptId: aId, sessionId: sId, nonce }) {
        const cur = runtime.ledger.getProject(pId)
        runtime.ledger.recordDispatchAccepted({ projectId: pId, expectedRevision: cur.revision, attemptId: aId, hostMessageId: nonce, sessionId: sId })
        runtime.ledger.markMemberSession({ projectId: pId, memberId: reviewerId1, sessionId: sId, activity: 'running', attemptId: aId })
      },
    })
    assert.deepEqual(hookRevResultAllow, { decision: 'allow' })

    const hookRevAddDeny = evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: revConv1, toolCall: { name: 'mcp_specodev_specodev_specodev_task', args: { type: 'task.add' } } },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
    })
    assert.equal(hookRevAddDeny.decision, 'deny')

    // Closing verification WITHOUT evidenceIds MUST fail with EVIDENCE_REQUIRED
    rev = runtime.ledger.getProject(projectId).revision
    const badClose = await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.result', expectedRevision: rev, requestId: 'dl-ver-bad', payload: { taskId: verTaskId, attemptId: verAttId, status: 'completed', summary: 'no proof', evidenceIds: [] } },
      _meta: metaFor(revConv1),
    })
    assert.equal(badClose.isError, true)
    assert.equal(badClose.structuredContent.error.code, 'EVIDENCE_REQUIRED')

    // Closing verification WITH trusted host evidence succeeds!
    const verRun2 = await runtime.callTool({
      name: 'specodev_verify',
      arguments: { projectId, type: 'verification.run', expectedRevision: rev, requestId: 'dl-ver-run2', payload: { taskId: verTaskId, attemptId: verAttId, snapshotId: `snap-${reqId}`, commandId: 'unit' } },
      _meta: metaFor(revConv1),
    })
    assert.equal(verRun2.structuredContent.ok, true)
    const ev2Id = verRun2.structuredContent.result.evidenceId
    rev = runtime.ledger.getProject(projectId).revision
    const goodClose = await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.result', expectedRevision: rev, requestId: 'dl-ver-good', payload: { taskId: verTaskId, attemptId: verAttId, status: 'completed', summary: 'All tests passed', evidenceIds: [ev2Id] } },
      _meta: metaFor(revConv1),
    })
    assert.equal(goodClose.structuredContent.ok, true, JSON.stringify(goodClose.structuredContent))
    assert.equal(runtime.ledger.getTask(projectId, verTaskId).state, 'completed')
    rev = goodClose.structuredContent.revision

    // Deadlock #4a: Add a review task, dispatch to reviewer1, then RETIRE busy reviewer1 -> immediately retires & frees maxReviewers=1!
    const addRev2 = await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.add', expectedRevision: rev, requestId: 'dl-add-rev2', payload: { requirementId: reqId, title: 'Independent review', kind: 'review', dependencies: [verTaskId], inScope: [] } },
      _meta: metaFor(captainConv),
    })
    const revTaskId = addRev2.structuredContent.result.snapshot.tasks.find((t) => t.kind === 'review').id
    rev = addRev2.structuredContent.revision
    const dispRev2 = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: rev, requestId: 'dl-disp-rev2', payload: { taskId: revTaskId, memberId: reviewerId1 } },
      _meta: metaFor(captainConv),
    })
    assert.equal(dispRev2.structuredContent.ok, true)
    rev = runtime.ledger.getProject(projectId).revision

    const retireRes = await runtime.callTool({
      name: 'specodev_team',
      arguments: { projectId, type: 'team.retire', expectedRevision: rev, requestId: 'dl-retire-rev1', payload: { memberId: reviewerId1, reason: 'replace reviewer' } },
      _meta: metaFor(captainConv),
    })
    assert.equal(retireRes.structuredContent.ok, true, JSON.stringify(retireRes.structuredContent))
    // C09/D04: Busy reviewer retirement stays pending until audited user quiescence confirmation
    assert.equal(retireRes.structuredContent.result.state, 'pending')
    assert.equal(retireRes.structuredContent.result.quiescenceRequired, true)
    assert.equal(runtime.runtimeStore.getConversation(revConv1).active, false)
    const retireAttId = retireRes.structuredContent.result.unsettledAttemptId
    const retireAtt = runtime.ledger.getAttempt(projectId, retireAttId)
    rev = runtime.ledger.getProject(projectId).revision
    const confirmRetire = await runtime.callTool({
      name: 'specodev_ui_confirm_quiescence',
      arguments: { projectId, expectedRevision: rev, requestId: 'dl-confirm-retire-rev1', attemptId: retireAttId, expectedGeneration: retireAtt.generation, reason: 'confirmed reviewer1 exited' },
      _meta: metaFor(rootConv),
    })
    assert.equal(confirmRetire.structuredContent.ok, true, JSON.stringify(confirmRetire.structuredContent))
    assert.equal(runtime.ledger.getMember(projectId, reviewerId1).retireState, 'retired')
    assert.equal(runtime.ledger.getTask(projectId, revTaskId).state, 'pending')

    // Scaling a new reviewer succeeds after audited retirement under maxReviewers=1!
    rev = runtime.ledger.getProject(projectId).revision
    const scaleNewRev = await runtime.callTool({
      name: 'specodev_team',
      arguments: { projectId, type: 'team.scale', expectedRevision: rev, requestId: 'dl-scale-rev2', payload: { role: 'reviewer', count: 1, reason: 'replacement' } },
      _meta: metaFor(captainConv),
    })
    assert.equal(scaleNewRev.structuredContent.ok, true, JSON.stringify(scaleNewRev.structuredContent))
    assert.ok(scaleNewRev.structuredContent.result.members.some((m) => m.role === 'reviewer' && m.id !== reviewerId1))
    void revConv2
  } finally {
    runtime.close()
    cleanup()
  }
})

test('v3 UI helpers: DAG transitive reduction, SDD traceability builder, and live trajectory transcript reader', () => {
  // 1. DAG transitive reduction drops T1->T3 when T1->T2->T3 exists
  const tasks = [
    { id: 't1', title: 'Impl', kind: 'implementation', state: 'completed', dependencies: [], inScope: ['src/math.js'] },
    { id: 't2', title: 'Test', kind: 'implementation', state: 'completed', dependencies: ['t1'], inScope: ['test/math.test.js'] },
    { id: 't3', title: 'Verify', kind: 'verification', state: 'running', dependencies: ['t1', 't2'], inScope: [] },
    { id: 't4', title: 'Review', kind: 'review', state: 'pending', dependencies: ['t1', 't2', 't3'], inScope: [] },
  ]
  const edges = reduceTransitiveEdges(tasks)
  assert.deepEqual(
    edges.map((e) => `${e.fromId}->${e.toId}`),
    ['t1->t2', 't2->t3', 't3->t4'],
  )
  const dag = buildTaskDagLayout(tasks)
  assert.equal(dag.edges.length, 3)
  assert.equal(dag.nodes[0].shortId, 'T1')

  // 2. SDD traceability maps requirement spec text -> tasks, files, evidence + output preview
  const snap = {
    requirements: [{
      id: 'req-1',
      title: 'Multiply feature',
      state: 'active',
      acceptanceCriteria: [
        { id: 'ac-1', text: '在 src/math.js 中新增并导出 multiply(a, b) 函数' },
        { id: 'ac-2', text: '运行 npm test 所有测试用例全部通过' },
      ],
    }],
    tasks: [
      { id: 't1', requirementId: 'req-1', title: 'Add multiply', kind: 'implementation', state: 'completed', inScope: ['src/math.js'], result: { evidenceIds: ['ev-1'] } },
      { id: 't3', requirementId: 'req-1', title: 'Run npm test', kind: 'verification', state: 'completed', inScope: [], result: { evidenceIds: ['ev-2'] } },
    ],
    evidence: [
      { id: 'ev-1', taskId: 't1', status: 'passed', exitCode: 0, commandId: 'unit' },
      { id: 'ev-2', taskId: 't3', status: 'passed', exitCode: 0, commandId: 'test' },
    ],
    reviews: [],
    members: [],
  }
  const sdd = buildSddTraceability(snap, { 'ev-1': { text: '4/4 passed' }, 'ev-2': { text: 'all green' } })
  assert.equal(sdd.totalCriteria, 2)
  assert.equal(sdd.coveredCount, 2)
  assert.equal(sdd.criteriaCards[0].acTag, 'AC-1')
  assert.deepEqual(sdd.criteriaCards[0].files, ['src/math.js'])
  assert.equal(sdd.criteriaCards[0].receipts[0].outputPreview, '4/4 passed')

  // 3. Live trajectory parser decodes Antigravity transcript.jsonl & redacts tokens
  const tempRoot = mkdtempSync(join(tmpdir(), 'autodev-traj-'))
  try {
    const sess = '12345678-aaaa-bbbb-cccc-1234567890ab'
    const logDir = join(tempRoot, sess, '.system_generated', 'logs')
    mkdirSync(logDir, { recursive: true })
    writeFileSync(join(logDir, 'transcript.jsonl'), [
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-14T01:00:00Z', tool_calls: [{ name: 'edit_file', args: { Path: '"src/math.js"' } }] }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-14T01:00:05Z', tool_calls: [{ name: 'mcp_specodev_specodev_specodev_verify', args: { type: '"verification.run"' } }] }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-14T01:00:10Z', content: 'Done with token ghp_secret1234567890' }),
    ].join('\n'))
    const traj = readMemberLiveTrajectory(sess, { brainRoot: tempRoot })
    assert.equal(traj.steps.length, 3)
    assert.equal(traj.steps[0].label, '编辑 math.js')
    assert.equal(traj.steps[1].label, '执行主机验证命令 (specodev_verify)')
    assert.ok(!traj.steps[2].detail.includes('ghp_secret1234567890'))
    assert.ok(traj.steps[2].detail.includes('[REDACTED]'))
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('SDD constitution, EARS lint, post-acceptance archive, UI task.retry, and stall watchdog', async () => {
  // 1. EARS advisory linter
  const hints = lintAcceptanceCriteria([
    { id: 'ac-1', text: '把乘法做好一点' },
    { id: 'ac-2', text: '当输入 (2, 3) 时，multiply(a, b) 应返回 6' },
    { id: 'ac-3', text: '当输入负数时，系统应适当优化返回结果' },
  ])
  assert.equal(hints.length, 2)
  assert.equal(hints[0].criterionId, 'ac-1')
  assert.equal(hints[0].issue, 'NOT_EARS')
  assert.equal(hints[1].criterionId, 'ac-3')
  assert.equal(hints[1].issue, 'VAGUE')

  // 2. Stall watchdog: purely advisory, never triggers when paused or below threshold
  const now = Date.parse('2026-12-14T12:00:00Z')
  const runningSnap = {
    project: { state: 'running' },
    members: [{ id: 'eng-1', role: 'engineer', observedAt: now - 20 * 60_000 }],
    tasks: [{ id: 't-1', title: 'Implement multiply', state: 'running', memberId: 'eng-1', currentAttemptId: 'att-1' }],
    attempts: [{ id: 'att-1', taskId: 't-1', memberId: 'eng-1', startedAt: now - 15 * 60_000 }],
  }
  const freshAlerts = detectStalledTasks(runningSnap, { 'eng-1': { lastAt: new Date(now - 3 * 60_000).toISOString(), steps: [{ label: '编辑 math.js' }] } }, now)
  assert.equal(freshAlerts.length, 0)

  const stalledAlerts = detectStalledTasks(runningSnap, { 'eng-1': { lastAt: new Date(now - 12 * 60_000).toISOString(), steps: [{ label: '读取 math.js' }] } }, now)
  assert.equal(stalledAlerts.length, 1)
  assert.equal(stalledAlerts[0].shortId, 'T1')
  assert.equal(stalledAlerts[0].idleMinutes, 12)
  assert.equal(stalledAlerts[0].lastStepLabel, '读取 math.js')
  const decisions = collectPendingDecisions(runningSnap, { stalledAlerts })
  assert.ok(decisions.some((d) => d.actionKind === 'stall' && d.taskId === 't-1'))
  assert.equal(detectStalledTasks({ ...runningSnap, project: { state: 'paused' } }, {}, now).length, 0)

  // 3. Full Antigravity lifecycle: constitution injection -> UI task.retry -> independent pass -> automatic .autodev archive -> poll summary
  const { workspace, dataDir, cleanup } = makeTempDirs('autodev-agy-sdd-')
  mkdirSync(join(workspace, '.autodev'), { recursive: true })
  writeFileSync(join(workspace, '.autodev', 'constitution.md'), '# 项目宪法\n- 所有导出函数必须包含 JSDoc 并通过 node --test\n', 'utf8')

  const runtime = createAntigravityRuntime({
    pluginRoot: agyRoot,
    dataDir,
    execCommand: async () => ({ exitCode: 0, stdout: 'ok 2/2 passed', stderr: '' }),
  })
  const rootConv = 'conv-sdd-root'
  const captainConv = 'conv-sdd-captain'
  const engConv = 'conv-sdd-eng'
  const revConv = 'conv-sdd-rev'

  try {
    runtime.runtimeStore.recordWorkspace({ sessionId: rootConv, workspace, source: 'host_workspace_paths' })
    const prep = await runtime.callTool({
      name: 'specodev_session',
      arguments: {
        action: 'prepare',
        expectedRevision: 0,
        requestId: 'sdd-prep-0001',
        draft: {
          name: 'SddArchiveDemo',
          goal: 'Verify constitution, EARS hints, UI retry, and post-pass archival',
          requirement: {
            title: 'Add multiply with EARS spec',
            acceptanceCriteria: [
              { id: 'ac-1', text: '当调用 multiply(2, 3) 时，src/app.js 应返回 6', commandIds: ['unit'] },
            ],
          },
          capabilities: ['dispatch', 'workspace_write', 'verification'],
          models: {
            default: { provider: 'antigravity', model: 'inherit' },
            roles: {
              captain: { provider: 'antigravity', model: 'pro' },
              engineer: { provider: 'antigravity', model: 'flash' },
              reviewer: { provider: 'antigravity', model: 'flash' },
              critic: { provider: 'antigravity', model: 'pro' },
            },
          },
          team: { mode: 'adaptive', maxEngineers: 1, maxReviewers: 1, maxCritics: 1, autoScale: true, continuousMembers: true },
        },
      },
      _meta: metaFor(rootConv),
    })
    assert.equal(prep.structuredContent.ok, true)
    assert.deepEqual(prep.structuredContent.earsHints, [])
    assert.equal(prep.structuredContent.workspaceMemory.hasConstitution, true)

    const draft = prep.structuredContent.draft
    const started = await runtime.callTool({
      name: 'specodev_ui_start_team',
      arguments: {
        requestId: 'sdd-start-0001',
        expectedDraftRevision: draft.revision,
        draftDigest: draft.digest,
        capabilities: ['dispatch', 'workspace_write', 'verification'],
      },
      _meta: metaFor(rootConv),
    })
    assert.equal(started.structuredContent.ok, true)
    const launch = started.structuredContent.launch
    const projectId = launch.projectId
    // Constitution automatically injected into Captain startup brief
    assert.ok(launch.message.includes('项目宪法 .autodev/constitution.md'))
    assert.ok(launch.message.includes('所有导出函数必须包含 JSDoc'))

    // Bind captain
    evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: captainConv, lastUserInput: launch.captainMarker, toolCall: { name: 'specodev_snapshot', args: { projectId } } },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
      onCaptainBound({ projectId: pId, memberId, sessionId }) {
        runtime.control.confirmCaptainLaunch({ projectId: pId, memberId, sessionId })
      },
    })

    const snap0 = await runtime.callTool({ name: 'specodev_snapshot', arguments: { projectId }, _meta: metaFor(captainConv) })
    const reqId = snap0.structuredContent.requirements[0].id
    let rev = snap0.structuredContent.revision

    const scEng = await runtime.callTool({
      name: 'specodev_team',
      arguments: { projectId, type: 'team.scale', expectedRevision: rev, requestId: 'sdd-scale-e', payload: { role: 'engineer', count: 1, reason: 'impl' } },
      _meta: metaFor(captainConv),
    })
    const engId = scEng.structuredContent.result.members.find((m) => m.role === 'engineer').id
    rev = scEng.structuredContent.revision

    const scRev = await runtime.callTool({
      name: 'specodev_team',
      arguments: { projectId, type: 'team.scale', expectedRevision: rev, requestId: 'sdd-scale-r', payload: { role: 'reviewer', count: 1, reason: 'review' } },
      _meta: metaFor(captainConv),
    })
    const revId = scRev.structuredContent.result.members.find((m) => m.role === 'reviewer').id
    rev = scRev.structuredContent.revision

    const addImpl = await runtime.callTool({
      name: 'specodev_task',
      arguments: {
        projectId,
        type: 'task.add',
        expectedRevision: rev,
        requestId: 'sdd-add-impl',
        payload: { requirementId: reqId, title: 'Implement multiply', kind: 'implementation', inScope: ['src/app.js'], verifyCommands: [{ id: 'unit', executable: 'node', args: ['--test'] }] },
      },
      _meta: metaFor(captainConv),
    })
    const implId = addImpl.structuredContent.result.snapshot.tasks[0].id
    rev = addImpl.structuredContent.revision

    // Dispatch impl -> engineer launchBrief includes constitution -> fail once -> user retries via specodev_ui_action!
    const disp1 = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: rev, requestId: 'sdd-disp-1', payload: { taskId: implId, memberId: engId } },
      _meta: metaFor(captainConv),
    })
    assert.ok(disp1.structuredContent.result.launch.launchBrief.includes('项目宪法 .autodev/constitution.md'))
    const att1 = disp1.structuredContent.result.attemptId
    evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: engConv, lastUserInput: disp1.structuredContent.result.launch.launchBrief, toolCall: { name: 'specodev_snapshot', args: { projectId } } },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
      onMemberBound({ projectId: pId, attemptId: aId, sessionId: sId, nonce }) {
        const cur = runtime.ledger.getProject(pId)
        runtime.ledger.recordDispatchAccepted({ projectId: pId, expectedRevision: cur.revision, attemptId: aId, hostMessageId: nonce, sessionId: sId })
        runtime.ledger.markMemberSession({ projectId: pId, memberId: engId, sessionId: sId, activity: 'running', attemptId: aId })
      },
    })
    rev = runtime.ledger.getProject(projectId).revision
    const rest1 = await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.restate', expectedRevision: rev, requestId: 'sdd-rest-1', payload: { taskId: implId, attemptId: att1, implements: 'multiply', acceptance: 'returns 6', excluded: 'none' } },
      _meta: metaFor(engConv),
    })
    rev = rest1.structuredContent.revision
    const fail1 = await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.result', expectedRevision: rev, requestId: 'sdd-fail-1', payload: { taskId: implId, attemptId: att1, status: 'failed', failure: { code: 'NODE_PATH', summary: 'Forgot export keyword', uncertain: false } } },
      _meta: metaFor(engConv),
    })
    await runtime.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })
    rev = runtime.ledger.getProject(projectId).revision

    // User clicks Retry button in panel (specodev_ui_action -> task.retry)
    const uiRetry = await runtime.callTool({
      name: 'specodev_ui_action',
      arguments: { projectId, type: 'task.retry', expectedRevision: rev, requestId: 'sdd-ui-retry-1', payload: { taskId: implId } },
      _meta: metaFor(rootConv),
    })
    assert.equal(uiRetry.structuredContent.ok, true, JSON.stringify(uiRetry.structuredContent))
    assert.equal(runtime.ledger.getTask(projectId, implId).state, 'pending')
    rev = uiRetry.structuredContent.revision

    // Re-dispatch impl, verify, complete
    const disp2 = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: rev, requestId: 'sdd-disp-2', payload: { taskId: implId, memberId: engId } },
      _meta: metaFor(captainConv),
    })
    const att2 = disp2.structuredContent.result.attemptId
    rev = runtime.ledger.getProject(projectId).revision
    const rest2 = await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.restate', expectedRevision: rev, requestId: 'sdd-rest-2', payload: { taskId: implId, attemptId: att2, implements: 'multiply', acceptance: 'returns 6', excluded: 'none' } },
      _meta: metaFor(engConv),
    })
    rev = rest2.structuredContent.revision
    const ver2 = await runtime.callTool({
      name: 'specodev_verify',
      arguments: { projectId, type: 'verification.run', expectedRevision: rev, requestId: 'sdd-ver-2', payload: { taskId: implId, attemptId: att2, snapshotId: `snap-${reqId}`, commandId: 'unit' } },
      _meta: metaFor(engConv),
    })
    const evId = ver2.structuredContent.result.evidenceId
    rev = runtime.ledger.getProject(projectId).revision
    const done2 = await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.result', expectedRevision: rev, requestId: 'sdd-done-2', payload: { taskId: implId, attemptId: att2, status: 'completed', summary: 'Exported multiply with JSDoc', evidenceIds: [evId] } },
      _meta: metaFor(engConv),
    })
    await runtime.handleStopHook({ conversationId: engConv, rawEvent: { hookEventName: 'Stop' } })
    rev = runtime.ledger.getProject(projectId).revision

    // Independent review -> pass -> automatic archival into .autodev/specs/<reqId>.md & .autodev/memory/lessons.md!
    const addRev = await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.add', expectedRevision: rev, requestId: 'sdd-add-rev', payload: { requirementId: reqId, title: 'Independent review', kind: 'review', dependencies: [implId], inScope: [] } },
      _meta: metaFor(captainConv),
    })
    const revTaskId = addRev.structuredContent.result.snapshot.tasks.find((t) => t.kind === 'review').id
    rev = addRev.structuredContent.revision

    const dispRev = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: rev, requestId: 'sdd-disp-rev', payload: { taskId: revTaskId, memberId: revId } },
      _meta: metaFor(captainConv),
    })
    const revAttId = dispRev.structuredContent.result.attemptId
    const revMountedRefs = (dispRev.structuredContent.result.launch.mountedNormativeRefs ?? []).map((r) => ({ kind: r.kind, name: r.name, contentDigest: r.contentDigest }))
    evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: revConv, lastUserInput: dispRev.structuredContent.result.launch.launchBrief, toolCall: { name: 'specodev_snapshot', args: { projectId } } },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
      onMemberBound({ projectId: pId, attemptId: aId, sessionId: sId, nonce }) {
        const cur = runtime.ledger.getProject(pId)
        runtime.ledger.recordDispatchAccepted({ projectId: pId, expectedRevision: cur.revision, attemptId: aId, hostMessageId: nonce, sessionId: sId })
        runtime.ledger.markMemberSession({ projectId: pId, memberId: revId, sessionId: sId, activity: 'running', attemptId: aId })
      },
    })
    const revSnap = await runtime.callTool({ name: 'specodev_snapshot', arguments: { projectId }, _meta: metaFor(revConv) })
    const revDraft = await runtime.callTool({
      name: 'specodev_review',
      arguments: {
        projectId,
        type: 'review.draft',
        expectedRevision: revSnap.structuredContent.revision,
        requestId: 'sdd-rev-draft',
        payload: {
          taskId: revTaskId,
          attemptId: revAttId,
          snapshotId: revSnap.structuredContent.latestSnapshotId,
          criteria: [{ criterionId: 'ac-1', status: 'passed', evidenceIds: [evId], reason: 'verified multiply export', businessBasis: 'matches ac-1', normativeCheck: 'checked constitution' }],
          findings: [],
          normativeRefs: revMountedRefs,
          evidenceIds: [evId],
        },
      },
      _meta: metaFor(revConv),
    })
    const draftId = revDraft.structuredContent.result.snapshot.reviews.at(-1).id
    const revFinal = await runtime.callTool({
      name: 'specodev_review',
      arguments: {
        projectId,
        type: 'review.finalize',
        expectedRevision: revDraft.structuredContent.revision,
        requestId: 'sdd-rev-final',
        payload: { draftId, verdict: 'pass', reason: 'Verified against constitution and EARS ac-1', evidenceIds: [evId] },
      },
      _meta: metaFor(revConv),
    })
    assert.equal(revFinal.structuredContent.ok, true, JSON.stringify(revFinal.structuredContent))
    assert.equal(revFinal.structuredContent.result.quiescenceRequired, true)
    const stopSddRev = await runtime.handleStopHook({ conversationId: revConv, rawEvent: { hookEventName: 'Stop' } })
    assert.ok(stopSddRev.settledAttemptIds.includes(revAttId))
    assert.equal(stopSddRev.archivedRequirements.length, 1)
    const archivedSpecRel = stopSddRev.archivedRequirements[0].specPath
    assert.ok(archivedSpecRel.includes(projectId.slice(-8)), archivedSpecRel)
    assert.ok(existsSync(join(workspace, archivedSpecRel)))
    assert.ok(existsSync(join(workspace, '.specodev', 'memory', 'lessons.md')))
    const lessonsBody = readFileSync(join(workspace, '.specodev', 'memory', 'lessons.md'), 'utf8')
    assert.ok(lessonsBody.includes('Forgot export keyword'))

    // Idempotent second call does not duplicate lessons
    const secondArchive = archiveAcceptedRequirement({ ledger: runtime.ledger, acceptance: runtime.acceptance, projectId, requirementId: reqId, snapshotId: revSnap.structuredContent.latestSnapshotId })
    assert.equal(secondArchive.lessonsAdded, 0)

    // UI poll reports workspaceMemory summary + serverNow
    const poll = await runtime.callTool({ name: 'specodev_ui_poll', arguments: {}, _meta: metaFor(rootConv) })
    assert.equal(poll.structuredContent.workspaceMemory.hasConstitution, true)
    assert.equal(poll.structuredContent.workspaceMemory.specCount, 1)
    assert.equal(poll.structuredContent.workspaceMemory.hasLessons, true)
    assert.ok(Number.isFinite(poll.structuredContent.serverNow))

    // Subsequent readWorkspaceMemory loads all three layers for the next requirement
    const mem = readWorkspaceMemory(workspace)
    assert.ok(mem.constitution.includes('JSDoc'))
    assert.equal(mem.specs.length, 1)
    assert.ok(mem.lessons.includes('Forgot export keyword'))

    // Framework Fix #1: Contract-driven typed MCP schemas & self-healing validation hints
    const tools = runtime.listTools()
    const revTool = tools.find((t) => t.name === 'specodev_review')
    const taskTool = tools.find((t) => t.name === 'specodev_task')
    assert.ok(revTool.description.includes('review.finalize'))
    assert.equal(revTool.inputSchema.properties.payload.properties.draftId.type, 'string')
    assert.equal(taskTool.inputSchema.properties.payload.properties.acceptance.type, 'string')
    const badFinal = await runtime.callTool({
      name: 'specodev_review',
      arguments: {
        projectId,
        type: 'review.finalize',
        expectedRevision: runtime.ledger.getProject(projectId).revision,
        requestId: 'sdd-bad-final',
        payload: { verdict: 'pass' },
      },
      _meta: metaFor(revConv),
    })
    assert.equal(badFinal.isError, true)
    assert.ok(badFinal.structuredContent.error.message.includes('draftId'))
    assert.ok(badFinal.structuredContent.error.message.includes('reason'))

    // Framework Fix #2: evidenceStore.readArtifactPreview reads real relativePath verify logs
    assert.ok(poll.structuredContent.evidenceOutputs[evId]?.text?.includes('ok 2/2 passed'))

    // Framework Fix #3: Owning root session can read-only specodev_snapshot, cross-session & writes denied
    const rootSnap = await runtime.callTool({
      name: 'specodev_snapshot',
      arguments: { projectId },
      _meta: metaFor(rootConv),
    })
    assert.equal(rootSnap.isError, false)
    assert.equal(rootSnap.structuredContent.projectId, projectId)
    const foreignSnap = await runtime.callTool({
      name: 'specodev_snapshot',
      arguments: { projectId },
      _meta: metaFor('conv-unrelated-stranger'),
    })
    assert.equal(foreignSnap.isError, true)
    const rootWriteDeny = await runtime.callTool({
      name: 'specodev_plan',
      arguments: { projectId, type: 'plan.save', expectedRevision: rootSnap.structuredContent.revision, requestId: 'sdd-root-write', payload: { goal: 'hack', steps: [] } },
      _meta: metaFor(rootConv),
    })
    assert.equal(rootWriteDeny.isError, true)

    // Framework Fix #5: Initial launchBrief carries deterministic non-null snapshotId
    assert.ok(disp1.structuredContent.result.launch.launchBrief.includes(`snap-${reqId}-init`))
  } finally {
    runtime.close()
    cleanup()
  }
})

test('framework UI upgrades: left-to-right focus DAG, completed executor resolution, requirement accepted badge, observedModel', () => {
  const tasks = [
    { id: 't1', requirementId: 'r1', title: 'Impl multiply', kind: 'implementation', state: 'completed', memberId: null, dependencies: [] },
    { id: 't2', requirementId: 'r1', title: 'Unit tests', kind: 'implementation', state: 'completed', memberId: null, dependencies: ['t1'] },
    { id: 't3', requirementId: 'r1', title: 'Independent review', kind: 'review', state: 'completed', memberId: null, dependencies: ['t2'] },
    { id: 't4', requirementId: 'r1', title: 'Side task', kind: 'work', state: 'pending', memberId: null, dependencies: [] },
  ]
  const attempts = [
    { id: 'a1', taskId: 't1', memberId: 'eng-1', startedAt: 100 },
    { id: 'a2', taskId: 't2', memberId: 'eng-1', startedAt: 200 },
    { id: 'a3', taskId: 't3', memberId: 'rev-1', startedAt: 300 },
  ]
  assert.equal(resolveTaskExecutorId(tasks[0], attempts), 'eng-1')
  assert.equal(resolveTaskExecutorId(tasks[2], attempts), 'rev-1')
  assert.equal(resolveTaskExecutorId(tasks[3], attempts), null)

  const labelMaps = {
    taskShortById: new Map([['t1', 'T1'], ['t2', 'T2'], ['t3', 'T3'], ['t4', 'T4']]),
    memberLabelById: new Map([['eng-1', '工程师 #1'], ['rev-1', '独立验收 #1']]),
  }
  const dag = buildTaskDagLayout(tasks, labelMaps, attempts)
  const n1 = dag.nodes.find((n) => n.id === 't1')
  const n2 = dag.nodes.find((n) => n.id === 't2')
  const n3 = dag.nodes.find((n) => n.id === 't3')
  // Left-to-right columns strictly increasing X
  assert.ok(n2.x > n1.x && n3.x > n2.x)
  // Completed tasks display actual executor instead of '待派发'
  assert.equal(n1.memberLabel, '工程师 #1')
  assert.equal(n3.memberLabel, '独立验收 #1')
  // Related focus chain highlights t1-t2-t3 and excludes unrelated t4
  const chain = relatedTaskIds('t2', tasks)
  assert.equal(chain.has('t1'), true)
  assert.equal(chain.has('t2'), true)
  assert.equal(chain.has('t3'), true)
  assert.equal(chain.has('t4'), false)

  // Requirement display badge shows '✓ 已验收' once final pass review & all tasks completed
  assert.notEqual(resolveRequirementDisplayState({ id: 'r1', state: 'active', accepted: false }, tasks.slice(0, 3),
    [{ requirementId: 'r1', state: 'final', verdict: 'pass' }]).tone, 'ok')
  const reqState = resolveRequirementDisplayState(
    { id: 'r1', state: 'active', accepted: true },
    tasks.slice(0, 3),
    [{ requirementId: 'r1', state: 'final', verdict: 'pass' }],
  )
  assert.equal(reqState.tone, 'ok')
  assert.ok(reqState.text.includes('已验收'))

  // Universal semantic status tones (non-gray standby tones for captain & workers)
  const capDisp = normalizeMemberDisplay({ id: 'captain', role: 'captain', activity: 'idle' }, [])
  const engDisp = normalizeMemberDisplay({ id: 'eng-1', role: 'engineer', activity: 'idle' }, [])
  const runDisp = normalizeMemberDisplay({ id: 'eng-2', role: 'engineer', activity: 'running', currentAttemptId: 'a1' }, [{ id: 'a1', state: 'active' }])
  assert.equal(capDisp.activityTone, 'lead')
  assert.equal(engDisp.activityTone, 'standby')
  assert.equal(runDisp.activityTone, 'accent')

  // readMemberLiveTrajectory extracts observedModel
  const tempRoot = mkdtempSync(join(tmpdir(), 'autodev-model-'))
  try {
    const sess = '87654321-aaaa-bbbb-cccc-1234567890ab'
    const logDir = join(tempRoot, sess, '.system_generated', 'logs')
    mkdirSync(logDir, { recursive: true })
    writeFileSync(join(logDir, 'transcript.jsonl'), JSON.stringify({
      type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-flash', created_at: '2026-12-14T02:00:00Z', content: 'hi',
    }))
    const traj = readMemberLiveTrajectory(sess, { brainRoot: tempRoot })
    assert.equal(traj.observedModel, 'gemini-4-flash')
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('Multi-process MCP stdio: secondary window proxies through primary lock owner and promotes cleanly on primary exit', async () => {
  const { dataDir, cleanup } = makeTempDirs('autodev-agy-multiprocess-')
  const serverScript = join(agyRoot, 'server', 'mcp-server.js')
  const nodeBin = process.execPath
  const nodeEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }

  function spawnMcp() {
    const child = spawn(nodeBin, [serverScript, '--plugin-root', agyRoot, '--data-dir', dataDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: nodeEnv,
      windowsHide: true,
    })
    let stderr = ''
    child.stderr.on('data', (c) => { stderr += c.toString('utf8') })
    function rpc(id, method, params) {
      return new Promise((resolvePromise, rejectPromise) => {
        let buf = ''
        const onData = (chunk) => {
          buf += chunk.toString('utf8')
          const lines = buf.split(/\r?\n/u)
          buf = lines.pop() ?? ''
          for (const line of lines) {
            if (!line.trim()) continue
            const msg = JSON.parse(line)
            if (msg.id === id) {
              child.stdout.off('data', onData)
              resolvePromise(msg)
              return
            }
          }
        }
        child.stdout.on('data', onData)
        child.once('error', rejectPromise)
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      })
    }
    return { child, rpc, getStderr: () => stderr }
  }

  const primary = spawnMcp()
  let secondary = null
  try {
    const pInit = await primary.rpc(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {} })
    assert.equal(pInit.result.serverInfo.name, 'specodev')

    // Spawn second concurrent MCP server pointing at the SAME dataDir
    secondary = spawnMcp()
    const sInit = await secondary.rpc(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {} })
    assert.equal(sInit.result.serverInfo.name, 'specodev')

    const sTools = await secondary.rpc(2, 'tools/list', {})
    assert.ok(sTools.result.tools.some((t) => t.name === 'specodev_session'), secondary.getStderr())

    const sPanel = await secondary.rpc(3, 'resources/read', { uri: UI_RESOURCE_URI })
    assert.equal(sPanel.result.contents[0].mimeType, 'text/html;profile=mcp-app')

    const sModels = await secondary.rpc(4, 'tools/call', {
      name: 'specodev_session',
      arguments: { action: 'models' },
      _meta: { 'antigravity.google/conversation_id': 'conv-window-2' },
    })
    assert.equal(sModels.result.isError, false)
    assert.ok(Array.isArray(sModels.result.structuredContent.models))

    // Shut down primary -> secondary automatically promotes to Primary and continues serving!
    primary.child.stdin.end()
    await new Promise((r) => primary.child.once('close', r))

    const sAfterFailover = await secondary.rpc(5, 'tools/call', {
      name: 'specodev_session',
      arguments: { action: 'models' },
      _meta: { 'antigravity.google/conversation_id': 'conv-window-2' },
    })
    assert.equal(sAfterFailover.result.isError, false)
    assert.ok(Array.isArray(sAfterFailover.result.structuredContent.models))
  } finally {
    if (primary.child.exitCode === null) {
      primary.child.stdin.end()
      await new Promise((r) => primary.child.once('close', r))
    }
    if (secondary && secondary.child.exitCode === null) {
      secondary.child.stdin.end()
      await new Promise((r) => secondary.child.once('close', r))
    }
    cleanup()
  }
})

test('recovery UI names unsettled tasks and withholds resume until host evidence arrives', () => {
  const snapshot = {
    project: { state: 'resume_required' }, tasks: [{ id: 'task-a', title: 'Check build' }],
    attempts: [{ taskId: 'task-a', generation: 3, state: 'completed', quiescentAt: null }],
  }
  assert.equal(canResumeProject('resume_required', snapshot.attempts), false)
  const decision = collectPendingDecisions(snapshot)[0]
  assert.notEqual(decision.actionKind, 'resume')
  assert.match(decision.detail, /Check build/)
  snapshot.attempts[0].quiescentAt = 10
  assert.equal(canResumeProject('resume_required', snapshot.attempts), true)
  assert.equal(collectPendingDecisions(snapshot)[0].actionKind, 'resume')
})

const leaseDraft = (goal) => ({
    name: 'LeaseDemo',
    goal,
    requirement: { title: goal, acceptanceCriteria: [{ id: 'ac-1', text: '当执行 node --test 时，系统应以退出码 0 通过' }] },
    capabilities: ['dispatch', 'workspace_write', 'verification'],
    models: {
      default: { provider: 'antigravity', model: 'flash' },
      roles: {
        captain: { provider: 'antigravity', model: 'pro' },
        engineer: { provider: 'antigravity', model: 'flash' },
        reviewer: { provider: 'antigravity', model: 'flash' },
        critic: { provider: 'antigravity', model: 'pro' },
      },
    },
    team: { mode: 'adaptive', maxEngineers: 1, maxReviewers: 1, maxCritics: 1, autoScale: true, continuousMembers: true },
  })

test('Paused session workspace lease can be detected and explicitly stopped/released by user from a new session', async () => {
  const { workspace, dataDir, cleanup } = makeTempDirs('autodev-agy-lease-')
  const runtime = createAntigravityRuntime({ pluginRoot: agyRoot, dataDir })
  const convA = 'conv-lease-old'
  const convB = 'conv-lease-new'
  try {
    // Session A starts and then pauses (still holds workspace lease)
    runtime.runtimeStore.recordWorkspace({ sessionId: convA, workspace, source: 'host_workspace_paths' })
    const prepA = await runtime.callTool({
      name: 'specodev_session',
      arguments: { action: 'prepare', expectedRevision: 0, requestId: 'lease-prep-a', draft: leaseDraft('Feature A') },
      _meta: metaFor(convA),
    })
    const startA = await runtime.callTool({
      name: 'specodev_ui_start_team',
      arguments: { requestId: 'lease-start-a', expectedDraftRevision: prepA.structuredContent.draft.revision, draftDigest: prepA.structuredContent.draft.digest, capabilities: ['dispatch', 'workspace_write', 'verification'] },
      _meta: metaFor(convA),
    })
    const projA = startA.structuredContent.launch.projectId
    const curA = runtime.ledger.getProject(projA)
    const pauseA = await runtime.callTool({
      name: 'specodev_ui_action',
      arguments: { projectId: projA, type: 'project.pause', expectedRevision: curA.revision, requestId: 'lease-pause-a', payload: { reason: 'user pause' } },
      _meta: metaFor(convA),
    })
    assert.equal(pauseA.structuredContent.ok, true)
    assert.equal(runtime.ledger.getProject(projA).state, 'paused')
    assert.equal(canStopProject('paused'), true)

    // Session B prepares a draft on the same workspace -> poll reports workspaceLeaseOwner = projA
    runtime.runtimeStore.recordWorkspace({ sessionId: convB, workspace, source: 'host_workspace_paths' })
    const prepB = await runtime.callTool({
      name: 'specodev_session',
      arguments: { action: 'prepare', expectedRevision: 0, requestId: 'lease-prep-b', draft: leaseDraft('Feature B') },
      _meta: metaFor(convB),
    })
    const pollB1 = await runtime.callTool({ name: 'specodev_ui_poll', arguments: {}, _meta: metaFor(convB) })
    assert.equal(pollB1.structuredContent.workspaceLeaseOwner.projectId, projA)
    assert.equal(pollB1.structuredContent.workspaceLeaseOwner.state, 'paused')

    const failed = await runtime.callTool({
      name: 'specodev_ui_release_workspace',
      arguments: { projectId: projA, requestId: 'lease-pause-a' },
      _meta: metaFor(convB),
    })
    assert.equal(failed.structuredContent.ok, false)
    assert.equal(failed.structuredContent.releasedProjectId, undefined)
    assert.equal(runtime.ledger.getProject(projA).state, 'paused')
    assert.throws(() => runtime.ledger.acquireWorkspaceLease({ workspace, sessionId: convB, projectId: 'b' }), { code: 'SESSION_DIRECTORY_BUSY' })

    // User clicks "停止旧团队并释放工作区" (app-only specodev_ui_release_workspace)
    const rel = await runtime.callTool({
      name: 'specodev_ui_release_workspace',
      arguments: { projectId: projA, requestId: 'lease-release-1' },
      _meta: metaFor(convB),
    })
    assert.equal(rel.structuredContent.ok, true)
    assert.equal(runtime.ledger.getProject(projA).state, 'stopped')

    // Now Session B starts cleanly with ZERO SESSION_DIRECTORY_BUSY!
    const pollB2 = await runtime.callTool({ name: 'specodev_ui_poll', arguments: {}, _meta: metaFor(convB) })
    assert.equal(pollB2.structuredContent.workspaceLeaseOwner, null)
    const startB = await runtime.callTool({
      name: 'specodev_ui_start_team',
      arguments: { requestId: 'lease-start-b', expectedDraftRevision: prepB.structuredContent.draft.revision, draftDigest: prepB.structuredContent.draft.digest, capabilities: ['dispatch', 'workspace_write', 'verification'] },
      _meta: metaFor(convB),
    })
    assert.equal(startB.structuredContent.ok, true, JSON.stringify(startB.structuredContent))
    const projectId = startB.structuredContent.launch.projectId
    const ledger = runtime.ledger
    const project = ledger.getProject(projectId)
    const task = ledger.addTask({ projectId, expectedRevision: project.revision, id: 'open-task', requirementId: 'req-session', title: 'Build', kind: 'implementation' })
    const started = ledger.startTask({ projectId, expectedRevision: task.project.revision, taskId: task.task.id, memberId: 'eng' })
    const stop = () => runtime.callTool({
      name: 'specodev_ui_action',
      arguments: { projectId, expectedRevision: ledger.getProject(projectId).revision, type: 'project.stop', requestId: `stop-lease-${ledger.getProject(projectId).revision}`, payload: {} },
      _meta: metaFor(convB),
    })
    const blocked = await stop()
    assert.equal(blocked.structuredContent.error?.code, 'RECOVERY_UNSETTLED')
    assert.equal(ledger.getProject(projectId).state, 'stopping')
    const poll = await runtime.callTool({ name: 'specodev_ui_poll', arguments: {}, _meta: metaFor(convB) })
    assert.equal(poll.structuredContent.view.team.snapshot.attempts[0].quiescentAt, null)
    ledger.confirmAttemptQuiescence({ projectId, expectedRevision: ledger.getProject(projectId).revision, attemptId: started.attempt.id })
    assert.equal((await stop()).structuredContent.ok, true)
    assert.equal(ledger.getProject(projectId).state, 'stopped')
    assert.equal(ledger.acquireWorkspaceLease({ workspace, sessionId: convA, projectId: projA }).acquired, true)
  } finally {
    runtime.close()
    cleanup()
  }
})

test('Whitelist-only role & task skill mounting: discovers catalog, never auto-mounts, injects exact SKILL.md paths into engineer & reviewer briefs, and updates live via settings', async () => {
  const { root, workspace, dataDir, cleanup } = makeTempDirs('specodev-skills-')
  const userSkillsDir = join(root, 'user-skills')
  const wsSkillsDir = join(workspace, '.agents', 'skills')
  mkdirSync(join(userSkillsDir, 'corp-backend'), { recursive: true })
  mkdirSync(join(userSkillsDir, 'unrelated-ppt'), { recursive: true })
  mkdirSync(join(userSkillsDir, 'specodev'), { recursive: true })
  mkdirSync(join(wsSkillsDir, 'corp-frontend'), { recursive: true })

  writeFileSync(join(userSkillsDir, 'corp-backend', 'SKILL.md'), '---\nname: corp-backend\ndescription: Company Java backend conventions\n---\n# Rules\n', 'utf8')
  writeFileSync(join(userSkillsDir, 'unrelated-ppt', 'SKILL.md'), '---\nname: unrelated-ppt\ndescription: Slide deck maker\n---\n# PPT\n', 'utf8')
  writeFileSync(join(userSkillsDir, 'specodev', 'SKILL.md'), '---\nname: specodev\ndescription: Internal orchestration\n---\n', 'utf8')
  writeFileSync(join(wsSkillsDir, 'corp-frontend', 'SKILL.md'), '---\nname: corp-frontend\ndescription: Company Angular frontend conventions\n---\n# FE\n', 'utf8')

  const skillRoots = [
    { dir: wsSkillsDir, source: 'workspace' },
    { dir: userSkillsDir, source: 'user' },
  ]

  // 1. Catalog excludes internal specodev skill and lists workspace skills first
  const cat = discoverAvailableSkills({ workspace, roots: skillRoots })
  assert.deepEqual(cat.skills.map((s) => s.name), ['corp-frontend', 'corp-backend', 'unrelated-ppt'])
  assert.equal(cat.skills[0].source, 'workspace')

  // 2. Empty whitelist yields empty brief (never auto-mounts all local skills!)
  assert.equal(renderMountedSkillsBrief({ role: 'engineer', roleSkills: {}, taskSkills: [], workspace, roots: skillRoots }), '')

  const runtime = createAntigravityRuntime({
    pluginRoot: agyRoot,
    dataDir,
    skillRoots,
    execCommand: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
  })
  const rootConv = 'conv-skill-root'
  const capConv = 'conv-skill-cap'

  try {
    runtime.runtimeStore.recordWorkspace({ sessionId: rootConv, workspace, source: 'host_workspace_paths' })

    // 3. specodev_session(skills) returns address-book catalog with whitelist note
    const skillsTool = await runtime.callTool({
      name: 'specodev_session',
      arguments: { action: 'skills' },
      _meta: metaFor(rootConv),
    })
    assert.equal(skillsTool.structuredContent.ok, true)
    assert.equal(skillsTool.structuredContent.skills.length, 3)

    // 4. Draft explicitly mounts corp-backend ONLY for engineer (never unrelated-ppt)
    const prep = await runtime.callTool({
      name: 'specodev_session',
      arguments: {
        action: 'prepare',
        expectedRevision: 0,
        requestId: 'skill-prep-001',
        draft: {
          name: 'SkillMountDemo',
          goal: 'Implement backend endpoint following corp-backend skill',
          requirement: {
            title: 'Add order endpoint',
            acceptanceCriteria: [{ id: 'ac-1', text: '当调用接口时，服务应返回 200' }],
          },
          roleSkills: {
            engineer: ['corp-backend'],
          },
          initialTasks: [
            { title: 'Build UI view', kind: 'implementation', inScope: ['src/app.js'], skills: ['corp-frontend'] },
          ],
          capabilities: ['dispatch', 'workspace_write', 'verification'],
          models: {
            default: { provider: 'antigravity', model: 'flash' },
            roles: {
              captain: { provider: 'antigravity', model: 'pro' },
              engineer: { provider: 'antigravity', model: 'flash' },
              reviewer: { provider: 'antigravity', model: 'flash' },
              critic: { provider: 'antigravity', model: 'pro' },
            },
          },
          team: { mode: 'adaptive', maxEngineers: 1, maxReviewers: 1, maxCritics: 1, autoScale: true, continuousMembers: true },
        },
      },
      _meta: metaFor(rootConv),
    })
    assert.equal(prep.structuredContent.ok, true, JSON.stringify(prep.structuredContent))
    assert.equal(prep.structuredContent.mountedSkills.resolved.length, 2)
    assert.deepEqual(prep.structuredContent.mountedSkills.missing, [])

    const startRes = await runtime.callTool({
      name: 'specodev_ui_start_team',
      arguments: {
        requestId: 'skill-start-001',
        expectedDraftRevision: prep.structuredContent.draft.revision,
        draftDigest: prep.structuredContent.draft.digest,
        capabilities: ['dispatch', 'workspace_write', 'verification'],
      },
      _meta: metaFor(rootConv),
    })
    assert.equal(startRes.structuredContent.ok, true)
    const launch = startRes.structuredContent.launch
    const projectId = launch.projectId
    // Captain brief mentions role whitelist and NEVER mentions unrelated-ppt
    assert.ok(launch.message.includes('corp-backend'))
    assert.ok(!launch.message.includes('unrelated-ppt'))

    // Bind captain
    evaluatePreToolUse({
      rawEvent: { hookEventName: 'PreToolUse', conversationId: capConv, lastUserInput: launch.captainMarker, toolCall: { name: 'specodev_snapshot', args: { projectId } } },
      runtimeStore: runtime.runtimeStore,
      ledger: runtime.ledger,
      onCaptainBound({ projectId: pId, memberId, sessionId }) {
        runtime.control.confirmCaptainLaunch({ projectId: pId, memberId, sessionId })
      },
    })

    // Poll returns availableSkills + persisted roleSkills
    const poll = await runtime.callTool({ name: 'specodev_ui_poll', arguments: {}, _meta: metaFor(rootConv) })
    assert.equal(poll.structuredContent.availableSkills.length, 3)
    assert.deepEqual(poll.structuredContent.view.team.snapshot.project.settings.roleSkills.engineer, ['corp-backend'])

    // Scale engineer & reviewer, dispatch task -> engineer brief carries BOTH role skill (corp-backend) and task skill (corp-frontend) exact SKILL.md paths!
    const snap = await runtime.callTool({ name: 'specodev_snapshot', arguments: { projectId }, _meta: metaFor(capConv) })
    assert.deepEqual(snap.structuredContent.project.roleSkills.engineer, ['corp-backend'])
    assert.deepEqual(snap.structuredContent.tasks[0].skills, ['corp-frontend'])
    let rev = snap.structuredContent.revision

    const scE = await runtime.callTool({
      name: 'specodev_team',
      arguments: { projectId, type: 'team.scale', expectedRevision: rev, requestId: 'skill-sc-e', payload: { role: 'engineer', count: 1, reason: 'impl' } },
      _meta: metaFor(capConv),
    })
    const engId = scE.structuredContent.result.members.find((m) => m.role === 'engineer').id
    rev = scE.structuredContent.revision

    const scR = await runtime.callTool({
      name: 'specodev_team',
      arguments: { projectId, type: 'team.scale', expectedRevision: rev, requestId: 'skill-sc-r', payload: { role: 'reviewer', count: 1, reason: 'rev' } },
      _meta: metaFor(capConv),
    })
    const revId = scR.structuredContent.result.members.find((m) => m.role === 'reviewer').id
    rev = scR.structuredContent.revision

    const dispE = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: rev, requestId: 'skill-disp-e', payload: { taskId: snap.structuredContent.tasks[0].id, memberId: engId } },
      _meta: metaFor(capConv),
    })
    const engBrief = dispE.structuredContent.result.launch.launchBrief
    assert.ok(engBrief.includes(join(userSkillsDir, 'corp-backend', 'SKILL.md')))
    assert.ok(engBrief.includes(join(wsSkillsDir, 'corp-frontend', 'SKILL.md')))
    assert.ok(!engBrief.includes('unrelated-ppt'))

    // Reviewer task also automatically receives engineer's mounted corp-backend skill for compliance review
    rev = runtime.ledger.getProject(projectId).revision
    const addRev = await runtime.callTool({
      name: 'specodev_task',
      arguments: { projectId, type: 'task.add', expectedRevision: rev, requestId: 'skill-add-rev', payload: { requirementId: 'req-session', title: 'Review compliance', kind: 'review', inScope: [] } },
      _meta: metaFor(capConv),
    })
    const revTaskId = addRev.structuredContent.result.snapshot.tasks.find((t) => t.kind === 'review').id
    rev = addRev.structuredContent.revision
    const dispR = await runtime.callTool({
      name: 'specodev_dispatch',
      arguments: { projectId, type: 'task.dispatch', expectedRevision: rev, requestId: 'skill-disp-r', payload: { taskId: revTaskId, memberId: revId } },
      _meta: metaFor(capConv),
    })
    const revBrief = dispR.structuredContent.result.launch.launchBrief
    assert.ok(revBrief.includes(join(userSkillsDir, 'corp-backend', 'SKILL.md')))
    assert.ok(!revBrief.includes('unrelated-ppt'))

    // Live UI update via project.settings({ roleSkills }) updates role whitelist cleanly
    rev = runtime.ledger.getProject(projectId).revision
    const uiSet = await runtime.callTool({
      name: 'specodev_ui_action',
      arguments: { projectId, type: 'project.settings', expectedRevision: rev, requestId: 'skill-ui-set', payload: { roleSkills: { engineer: ['corp-backend', 'corp-frontend'] } } },
      _meta: metaFor(rootConv),
    })
    assert.equal(uiSet.structuredContent.ok, true, JSON.stringify(uiSet.structuredContent))
    assert.deepEqual(uiSet.structuredContent.view.team.snapshot.project.settings.roleSkills.engineer, ['corp-backend', 'corp-frontend'])
  } finally {
    runtime.close()
    cleanup()
  }
})

test('model receipt history respects active snapshot even when another requirement ran last', () => {
  const evidence = Array.from({ length: 25 }, (_, i) => ({ id: `e${i}`, commandId: `c${i}`, snapshotId: `old${i}` }))
  const view = formatSnapshotForModel({ latestSnapshotId: 'active', evidence })
  assert.equal(view.latestSnapshotId, 'active')
  assert.equal(formatSnapshotForModel({ evidence }).latestSnapshotId, null)
  assert.equal(view.evidence.length, 20)
  assert.equal(view.evidence[0].commandId, 'c24')
  assert.equal(view.evidence.at(-1).id, 'e5')
  assert.equal(evidence[0].id, 'e0')
  assert.equal(view.evidenceCount, 25)
})

test('model receipt survives oversized text alongside structured snapshot', () => {
  const receipt = { evidenceId: 'e', commandId: 'unit', snapshotId: 'v', status: 'passed', exitCode: 0 }
  const snapshot = { projectId: 'p', revision: 3, latestSnapshotId: 'v', tasks: [{ title: 'x'.repeat(30000) }], evidence: [{ id: 'e', commandId: 'unit' }] }
  const response = mcpTextResult({ type: 'verification.run', result: { ...receipt, snapshot } })
  assert.deepEqual(JSON.parse(response.content[0].text).result, receipt)
  assert.equal(response.structuredContent.result.snapshot, snapshot)
  const brief = JSON.parse(mcpTextResult(snapshot).content[0].text)
  assert.equal(brief.truncated, true)
  assert.equal(brief.latestSnapshotId, 'v')
  assert.equal(brief.evidence[0].id, 'e')
  const raw = { project: { id: 'p', activeRequirementId: 'r' }, tasks: [{ id: 't', requirementId: 'r', acceptanceCriteria: Array.from({ length: 13 }, (_, i) => ({ id: `a${i}`, text: 'x'.repeat(2000) })) }] }
  const dispatch = mcpTextResult(formatActionForModel({ type: 'task.dispatch' }, { result: { launch: { marker: 'keep' }, snapshot: raw } }))
  assert.equal(JSON.parse(dispatch.content[0].text).result.launch.marker, 'keep')
  const launch = { memberMarker: 'keep', attemptId: 'a', agentType: 'specodev-engineer', model: 'flash', launchBrief: 'y'.repeat(30000) }
  const large = mcpTextResult(formatActionForModel({ type: 'task.dispatch' }, { result: { launch, snapshot: raw } }))
  const compact = JSON.parse(large.content[0].text).result.launch
  assert.equal(compact.memberMarker, 'keep')
  assert.equal(compact.attemptId, 'a')
  assert.equal(compact.launchBriefOmitted, true)
  assert.equal(large.structuredContent.result.launch.launchBrief, launch.launchBrief)
  assert.ok(large.content[0].text.length <= 24000)
  const view = JSON.parse(mcpTextResult(formatSnapshotForModel(raw)).content[0].text)
  assert.equal(view.project.activeRequirementId, 'r')
  assert.equal(view.tasks[0].id, 't')
})

test('offline hook denies internal dispatch while allowing ordinary work and public snapshot', () => {
  const { dataDir, cleanup } = makeTempDirs()
  try {
    for (const [name, decision] of [['write_file', 'allow'], ['specodev_snapshot', 'allow'], ['specodev_dispatch', 'deny']]) {
      const result = spawnSync(process.execPath, [join(agyRoot, 'scripts', 'hook.mjs'), '--event', 'PreToolUse', '--data-dir', dataDir], {
        input: JSON.stringify({ conversationId: 'ordinary', toolCall: { name, args: {} } }),
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', windowsHide: true,
      })
      assert.equal(result.status, 0, result.stderr)
      assert.equal(JSON.parse(result.stdout).decision, decision, name)
    }
  } finally { cleanup() }
})


test('Git resume checks branch, HEAD, index and dirty bytes before relaunch, including after restart', async () => {
  const { workspace, dataDir, cleanup } = makeTempDirs('specodev-resume-')
  const git = (...args) => {
    const out = spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args], { cwd: workspace, encoding: 'utf8' })
    assert.equal(out.status, 0, out.stderr)
  }
  const sessionId = 'conv-git-resume'
  let runtime = createAntigravityRuntime({ pluginRoot: agyRoot, dataDir })
  const call = async (name, args) => (await runtime.callTool({ name, arguments: args, _meta: metaFor(sessionId) })).structuredContent
  try {
    git('init', '-b', 'main')
    git('add', '.')
    git('commit', '-m', 'initial')
    runtime.runtimeStore.recordWorkspace({ sessionId, workspace })
    const { draft } = await call('specodev_session', { action: 'prepare', expectedRevision: 0, requestId: 'prepare-git', draft: leaseDraft('Check Git') })
    const { launch: { projectId } } = await call('specodev_ui_start_team', { requestId: 'start-git', expectedDraftRevision: draft.revision, draftDigest: draft.digest, capabilities: draft.capabilities ?? ['dispatch', 'workspace_write', 'verification'] })
    let serial = 0
    const project = () => runtime.ledger.getProject(projectId)
    const act = (type, resumeDigest) => call('specodev_ui_action', { projectId, expectedRevision: project().revision, requestId: `git-action-${++serial}`, type: `project.${type}`, payload: {}, ...(resumeDigest ? { resumeDigest } : {}) })
    const file = join(workspace, 'README.md')
    writeFileSync(file, 'dirty-1')
    assert.equal((await act('pause')).ok, true)
    assert.equal((await act('resume')).ok, true)
    assert.equal((await act('pause')).ok, true)
    runtime.close()
    runtime = createAntigravityRuntime({ pluginRoot: agyRoot, dataDir })
    writeFileSync(file, 'dirty-2')
    const first = await act('resume')
    assert.equal(first.error?.code, 'WORKSPACE_REVIEW_REQUIRED')
    assert.equal(first.workspaceReview.previous.branch, 'main')
    assert.equal(project().state, 'paused')
    git('add', 'README.md')
    const staged = await act('resume', first.workspaceReview.digest)
    assert.equal(staged.error?.code, 'WORKSPACE_REVIEW_REQUIRED')
    git('switch', '-c', 'feature')
    const branch = await act('resume', staged.workspaceReview.digest)
    assert.equal(branch.workspaceReview.current.branch, 'feature')
    git('commit', '-m', 'next')
    const head = await act('resume', branch.workspaceReview.digest)
    assert.notEqual(head.workspaceReview.current.head, branch.workspaceReview.current.head)
    writeFileSync(join(workspace, 'local.txt'), 'private-A')
    const local = await act('resume', head.workspaceReview.digest)
    writeFileSync(join(workspace, 'local.txt'), 'private-B')
    const changed = await act('resume', local.workspaceReview.digest)
    assert.equal(changed.error?.code, 'WORKSPACE_REVIEW_REQUIRED')
    assert.ok(!JSON.stringify(changed).includes('private-B'))
    assert.equal((await act('resume', changed.workspaceReview.digest)).ok, true)
    assert.equal(readFileSync(join(workspace, 'local.txt'), 'utf8'), 'private-B')
    runtime.close()
    runtime = createAntigravityRuntime({ pluginRoot: agyRoot, dataDir })
    const cold = await act('resume', changed.workspaceReview.digest)
    assert.equal(cold.workspaceReview.previous, null)
    assert.equal((await act('resume', cold.workspaceReview.digest)).ok, true)
    assert.equal((await act('stop')).ok, true)
    writeFileSync(file, 'after stop')
    assert.equal((await act('resume')).error?.code, 'WORKSPACE_REVIEW_REQUIRED')
    assert.equal(project().state, 'stopped')
    writeFileSync(join(workspace, '.git', 'index'), 'broken')
    assert.equal((await act('resume')).error?.code, 'WORKSPACE_CHECK_FAILED')
  } finally { runtime.close(); cleanup() }
})


test('workspace review UI parser accepts only complete Git baseline and current snapshots', () => {
  const digest = 'a'.repeat(64)
  const current = { kind: 'git', branch: 'feature', head: 'b'.repeat(40), count: 1, digest }
  const review = { projectId: 'project-1', revision: 3, previous: null, current, digest }
  const response = { ok: false, error: { code: 'WORKSPACE_REVIEW_REQUIRED' }, workspaceReview: review }
  assert.equal(extractWorkspaceReview(response), review)
  assert.equal(extractWorkspaceReview({ ...response, error: { code: 'RECOVERY_UNSETTLED' } }), null)
  assert.equal(extractWorkspaceReview({ ...response, workspaceReview: { ...review, digest: 'short' } }), null)
  assert.equal(extractWorkspaceReview({ ...response, workspaceReview: { ...review, current: null } }), null)
  assert.equal(extractWorkspaceReview({ ...response, workspaceReview: { ...review, previous: { ...current, count: -1 } } }), null)
  assert.equal(extractActionError({ ok: false, error: { code: 'WORKSPACE_CHECK_FAILED', message: 'bad index' } }), 'bad index (WORKSPACE_CHECK_FAILED)')
})
