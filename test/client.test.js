import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createContext, runInContext } from 'node:vm'

const projectRoot = new URL('../', import.meta.url)
const packageJson = JSON.parse(readFileSync(new URL('package.json', projectRoot), 'utf8'))

let bundleModule

/**
 * Load the real browser artifact the way the DSH ModuleLoader does: run the
 * closure-factory script once, then execute its factory with the platform
 * module table. This is a packaging/behaviour test, not a live-host GUI test.
 */
function loadBundle() {
  if (bundleModule !== undefined) return bundleModule
  const source = readFileSync(new URL('src/client/bundle.js', projectRoot), 'utf8')
  const registrations = []
  const styleTags = []
  const fakeDocument = {
    head: {
      appendChild(tag) {
        styleTags.push(tag)
      },
    },
    createElement(tagName) {
      return {
        tagName,
        dataset: {},
        textContent: '',
        id: '',
        remove() {
          const index = styleTags.indexOf(this)
          if (index !== -1) styleTags.splice(index, 1)
        },
      }
    },
    getElementById() {
      return null
    },
    querySelector() {
      return null
    },
  }
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(registration) {
          registrations.push(registration)
        },
      },
    },
    document: fakeDocument,
    console: { warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000000' },
    URL,
    Date,
    Intl,
    Math,
  }
  const context = createContext(sandbox)
  runInContext(source, context, { filename: 'src/client/bundle.js' })
  assert.equal(registrations.length, 1, 'the artifact registers exactly one ModuleLoader factory')
  const [registration] = registrations
  assert.equal(typeof registration.factory, 'function', 'the registration carries a closure factory')
  const fakeReact = {
    createElement(type, props, ...children) {
      const flatChildren = children.flat(Infinity)
      return { type, props: { ...(props || {}), ...(flatChildren.length > 0 ? { children: flatChildren } : {}) }, children: flatChildren }
    },
    Fragment: 'fragment',
    useState(initial) {
      return [typeof initial === 'function' ? initial() : initial, () => {}]
    },
    useEffect() {},
    useCallback(fn) {
      return fn
    },
    useMemo(fn) {
      return fn()
    },
    useRef() {
      return { current: null }
    },
    useSyncExternalStore() {
      return undefined
    },
  }
  const moduleExports = registration.factory(name => {
    if (name === 'react') return fakeReact
    throw new Error(`unexpected platform module: ${name}`)
  })
  bundleModule = { registration, moduleExports, styleTags, fakeDocument }
  return bundleModule
}

function fakeContext(styleTags) {
  const injected = []
  const slots = []
  let flushed = 0
  const ctx = {
    slots: {
      inject(name, callback) {
        injected.push({ name, callback })
      },
      register(options, component) {
        slots.push({ options, component })
        return () => {}
      },
    },
    effect(callback) {
      const dispose = callback()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    layout: {
      selectPanel() {},
    },
  }
  return {
    injected,
    slots,
    ctx,
    flush() {
      while (flushed < injected.length) {
        injected[flushed].callback(ctx)
        flushed += 1
      }
    },
  }
}

function fakeTeamContext() {
  const injected = []
  const slots = []
  const calls = []
  const listeners = new Map()
  let mountedSession = 's1'
  const ctx = {
    slots: {
      inject(name, callback) { injected.push({ name, callback }) },
      register(options, component) {
        slots.push({ options, component })
        return () => {}
      },
    },
    effect(callback) {
      const dispose = callback()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    on(name, handler) {
      listeners.set(name, handler)
      return () => listeners.delete(name)
    },
    sidebarRightTabs: {
      register(definition) {
        calls.push({ tab: definition })
        return () => {}
      },
    },
    sidebarRight: {
      mounted: { getSnapshot: () => mountedSession },
      openTab(kind, options) { calls.push({ open: kind, options }) },
    },
  }
  let flushed = 0
  return {
    calls,
    ctx,
    injected,
    listeners,
    slots,
    setMountedSession(value) { mountedSession = value },
    flush() {
      while (flushed < injected.length) {
        injected[flushed].callback(ctx)
        flushed += 1
      }
    },
  }
}

function renderNode(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (Array.isArray(node)) return node.map(renderNode).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (typeof node.type === 'function') return renderNode(node.type(node.props))
  return renderNode(node.children)
}

function renderComponent(component, props) {
  return renderNode({ type: component, props: props || {}, children: [] })
}

function expandElement(node) {
  if (Array.isArray(node)) return node.map(expandElement)
  if (node && typeof node.type === 'function') return expandElement(node.type(node.props))
  return node
}

function findElements(node, predicate, found = []) {
  const expanded = expandElement(node)
  if (Array.isArray(expanded)) {
    for (const child of expanded) findElements(child, predicate, found)
    return found
  }
  if (expanded === null || typeof expanded !== 'object') return found
  if (predicate(expanded)) found.push(expanded)
  if (expanded.children) findElements(expanded.children, predicate, found)
  return found
}

function renderElement(component, props) {
  return expandElement({ type: component, props: props || {}, children: [] })
}

function settingsFixture(overrides = {}) {
  return {
    defaultModel: null,
    roleModels: {},
    repository: null,
    budget: { maxSafeRetriesPerTask: 1, maxAttemptsPerRequirement: 32, maxWallTimeMs: 7_200_000 },
    queue: { batchBytes: 131_072, maxMessageBytes: 65_536, warnMessages: 256, maxMessages: 1024, maxBytes: 4_194_304 },
    critic: { maxRounds: 1, severeAt: 'high', criticalPaths: [] },
    ...overrides,
  }
}

function baseSnapshot(overrides = {}) {
  return {
    contractVersion: 1,
    revision: 7,
    host: {
      state: 'online',
      version: '0.2.2-rc.1',
      capabilities: {
        memberLifecycle: 'supported',
        toolRestriction: 'supported',
        authenticatedRoutes: 'supported',
        evidence: 'supported',
        clientSlots: 'supported',
      },
      observedAt: 1_790_000_000_000,
      diagnostics: [],
    },
    project: {
      id: 'project-village',
      name: '离线村情项目',
      workspace: 'D:/work/village',
      goal: '实现村户档案与本地存储的最小闭环',
      state: 'running',
      revision: 7,
      runId: 'run-1',
      activeRequirementId: 'req-village',
      authorization: { capabilities: ['dispatch', 'verification'], sourceRef: { kind: 'user_command', id: 'fixture-authorization' }, authorizedAt: 1_789_500_000_000 },
      settings: settingsFixture({
        defaultModel: { provider: 'fixture-provider', model: 'fixture-model', reasoningEffort: 'high' },
      }),
      createdAt: 1_789_000_000_000,
      updatedAt: 1_790_000_000_000,
    },
    requirements: [
      {
        id: 'req-village',
        projectId: 'project-village',
        title: '村户档案与本地存储',
        sourceRefs: [{ id: 'src-1', kind: 'user_message', uri: null, excerptDigest: 'abc' }],
        acceptanceCriteria: [{ id: 'ac-1', text: '离线可新增村户', required: true, commandIds: [] }],
        dependencies: [],
        state: 'active',
        prId: null,
      },
    ],
    tasks: [],
    attempts: [],
    members: [],
    plan: null,
    messages: [],
    handoffs: [],
    evidence: [],
    reviews: [],
    prs: [],
    controls: [],
    operations: [],
    failures: [],
    improvementSuggestions: [],
    ...overrides,
  }
}

function member(overrides = {}) {
  return {
    id: 'member-ui',
    role: 'engineer',
    sessionId: 'session-ui',
    modelRoute: { provider: 'magpie', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
    activity: 'idle',
    currentAttemptId: null,
    observedAt: 1_790_000_000_000,
    ...overrides,
  }
}

function task(overrides = {}) {
  return {
    id: 'task-a',
    projectId: 'project-village',
    requirementId: 'req-village',
    title: '村户列表与本地存储',
    kind: 'implementation',
    state: 'pending',
    dependencies: [],
    inScope: ['src/village/storage.js'],
    acceptanceCriteria: [{ id: 'ac-1', text: '离线可新增村户', required: true, commandIds: [] }],
    verifyCommands: [{ id: 'cmd-1', executable: 'node', args: ['--test'], cwd: '.', required: true }],
    currentAttemptId: null,
    memberId: null,
    result: null,
    blockers: [],
    ...overrides,
  }
}

function attempt(overrides = {}) {
  return {
    id: 'attempt-1',
    taskId: 'task-a',
    memberId: 'member-ui',
    sessionId: 'session-ui',
    runId: 'run-1',
    generation: 1,
    state: 'active',
    startedAt: 1_789_900_000_000,
    endedAt: null,
    restatement: {
      implements: '村户列表',
      acceptance: '离线新增村户',
      excluded: '不做导入导出',
      acknowledgedAt: 1_789_900_000_000,
    },
    ...overrides,
  }
}

test('bundle is a package-name-matched DSH ModuleLoader artifact and registers native panels', () => {
  const { registration, moduleExports, styleTags } = loadBundle()
  assert.equal(registration.id, packageJson.name, 'ModuleLoader id equals the independent package name')
  assert.equal(packageJson.exports['./client'], './src/client/bundle.js', 'the package client export points at this artifact')
  assert.equal(typeof moduleExports.apply, 'function')
  assert.deepEqual(Array.from(moduleExports.inject), ['slots', 'commandUi', 'sidebarRight', 'sidebarRightTabs'], 'the team tab and command event services are declared')
  assert.equal(moduleExports.PANEL_KEY, 'autonomous-dev-team')

  const view = fakeContext(styleTags)
  moduleExports.apply(view.ctx)
  view.flush()
  assert.equal(view.slots.length, 2, 'one main panel plus one sidebar navigation entry')
  const main = view.slots.find(entry => entry.options.name === 'main')
  assert.ok(main, 'registers the host main keyed slot')
  assert.equal(main.options.key, 'autonomous-dev-team')
  assert.equal(typeof main.component, 'function')
  const sidebar = view.slots.find(entry => entry.options.name === 'sidebar.panellist')
  assert.ok(sidebar, 'registers a native sidebar navigation entry')
  assert.equal(sidebar.options.id, 'autonomous-dev-team')
  assert.equal(typeof sidebar.options.label, 'function')
  assert.match(sidebar.options.label(), /自主开发团队/)

  assert.equal(styleTags.length, 1, 'styles are injected once through the host document')
  assert.equal(styleTags[0].dataset.plugin, packageJson.name)
  assert.match(styleTags[0].textContent, /prefers-reduced-motion/)
  assert.match(styleTags[0].textContent, /max-width:\s*720px/)

  moduleExports.apply(view.ctx)
  view.flush()
  assert.equal(view.slots.length, 2, 'repeated apply does not duplicate registrations')
})

test('an unassigned task is never presented as running and missing state is honest', () => {
  const { moduleExports } = loadBundle()
  const snapshot = baseSnapshot({
    tasks: [task()],
    members: [member()],
    attempts: [],
  })
  const description = moduleExports.describeTask(snapshot.tasks[0], { snapshot })
  assert.equal(description.stateLabel, '未开始')
  assert.equal(description.ownerLabel, '未派工')
  assert.equal(description.isRunning, false)
  assert.match(description.assignmentNote, /未派工/)

  const unknown = moduleExports.describeTask(task({ state: 'blocked', memberId: 'ghost' }), { snapshot })
  assert.equal(unknown.isRunning, false)
  assert.match(unknown.ownerLabel, /未登记/)

  const running = moduleExports.describeTask(task({ state: 'running', memberId: 'member-ui', currentAttemptId: 'attempt-1' }), {
    snapshot,
    attempts: [attempt()],
  })
  assert.equal(running.isRunning, true)
  assert.match(running.stateLabel, /进行中/)
})

test('a member reported running without an active attempt is flagged instead of animated as working', () => {
  const { moduleExports } = loadBundle()
  const inconsistent = moduleExports.describeMember(member({ activity: 'running', currentAttemptId: null }), {
    snapshot: baseSnapshot(),
    attempts: [],
  })
  assert.equal(inconsistent.isRunning, false)
  assert.match(inconsistent.activityLabel, /未核实|异常/)

  const real = moduleExports.describeMember(member({ activity: 'running', currentAttemptId: 'attempt-1' }), {
    snapshot: baseSnapshot({ tasks: [task({ state: 'running', memberId: 'member-ui', currentAttemptId: 'attempt-1' })] }),
    attempts: [attempt()],
  })
  assert.equal(real.isRunning, true)
  assert.equal(real.currentTaskTitle, '村户列表与本地存储')

  const offline = moduleExports.describeMember(member({ activity: 'offline' }), {
    snapshot: baseSnapshot(), attempts: [],
  })
  assert.equal(offline.isRunning, false)
  assert.equal(offline.activityLabel, '离线')

  const idle = moduleExports.describeMember(member({ activity: 'idle' }), {
    snapshot: baseSnapshot(), attempts: [],
  })
  assert.equal(idle.currentTaskTitle, '未派工')
  assert.equal(moduleExports.describeMember(member({ role: 'captain', id: 'captain' }), { snapshot: baseSnapshot(), attempts: [] }).roleLabel, '队长')
})

test('task dependencies, blockers and attempt detail stay readable and never imply execution', () => {
  const { moduleExports } = loadBundle()
  const dependency = task({ id: 'task-dep', state: 'running', title: '本地数据层', memberId: 'member-data' })
  const blocked = task({ id: 'task-b', dependencies: ['task-dep'], state: 'blocked', blockers: [{ code: 'DEPENDENCY_BLOCKED', taskId: 'task-b', dependencyIds: ['task-dep'], resourceKeys: [], message: '等待依赖完成' }] })
  const description = moduleExports.describeTask(blocked, {
    snapshot: baseSnapshot({ tasks: [dependency, blocked] }),
  })
  assert.equal(description.isRunning, false)
  assert.match(description.dependencyLabel, /task-dep/)
  assert.match(description.dependencyLabel, /进行中/)
  assert.equal(description.blockers.length, 1)
  assert.equal(description.verifyCommandCount, 1)
  assert.equal(description.acceptance.length, 1)
  assert.equal(description.canEdit, false, 'a blocked task cannot be text-edited into running')
})

test('captain plan separates planned, dispatched and unverified steps without inventing tasks', () => {
  const { moduleExports } = loadBundle()
  const empty = moduleExports.describePlan(null, [])
  assert.equal(empty.present, false)
  assert.match(empty.emptyText, /暂无当前计划/)

  const plan = {
    id: 'plan-1',
    requirementId: 'req-village',
    goal: '先完成村户档案闭环',
    nextStepId: 'step-2',
    waiting: ['等待用户确认村户字段'],
    revision: 4,
    steps: [
      { id: 'step-1', text: '登记需求与验收', taskIds: ['task-a'], dependencies: [], state: 'completed' },
      { id: 'step-2', text: '实现本地存储', taskIds: ['task-b'], dependencies: ['step-1'], state: 'planned' },
      { id: 'step-3', text: '尚未创建的任务', taskIds: [], dependencies: [], state: 'planned' },
      { id: 'step-4', text: '被误标派发的步骤', taskIds: [], dependencies: [], state: 'dispatched' },
    ],
  }
  const tasks = [
    task({ id: 'task-a', state: 'completed' }),
    task({ id: 'task-b', state: 'pending' }),
  ]
  const description = moduleExports.describePlan(plan, tasks)
  assert.equal(description.present, true)
  assert.equal(description.goal, '先完成村户档案闭环')
  assert.match(description.nextStepLabel, /实现本地存储/)
  assert.equal(description.steps[1].stateLabel, '规划中')
  assert.equal(description.steps[1].isRunning, false)
  assert.equal(description.steps[2].unverified, true, 'a step with no task is explicitly unverified')
  assert.equal(description.steps[3].unverified, true, 'dispatched without a task is flagged')
  assert.equal(description.canEdit, false, 'a plan with a dispatched step is no longer edit-only')
  assert.match(description.waiting[0], /村户字段/)

  const editable = moduleExports.describePlan({ ...plan, steps: plan.steps.slice(0, 2) }, tasks)
  assert.equal(editable.canEdit, false, 'a started task blocks direct plan rewrite')
  const draftOnly = moduleExports.describePlan({ ...plan, steps: [plan.steps[1], plan.steps[2]] }, [task({ id: 'task-b', state: 'pending' })])
  assert.equal(draftOnly.canEdit, true)
})

test('evidence, reviews, PRs and operations expose unknown/not-run/uncertain truthfully', () => {
  const { moduleExports } = loadBundle()
  assert.equal(moduleExports.describeEvidence({ id: 'e1', status: 'not_run', kind: 'command', exitCode: null }).statusLabel, '未运行')
  assert.match(moduleExports.describeEvidence({ id: 'e2', status: 'passed', kind: 'host_tool', exitCode: 0 }).statusLabel, /通过/)

  const review = moduleExports.describeReview({
    id: 'review-1', taskId: 'task-a', attemptId: 'attempt-1', reviewerId: 'reviewer', snapshotId: 'snap-1',
    criteria: [{ criterionId: 'ac-1', status: 'not_run', evidenceIds: [], reason: '尚未运行' }],
    findings: [], evidenceIds: [], state: 'critic_pending', verdict: null,
    critic: { reasonCodes: ['severe_finding'], memberId: 'critic', position: null, findings: [], evidenceIds: [], respondedAt: null },
  })
  assert.equal(review.stateLabel, '等待 Critic')
  assert.equal(review.criteria[0].statusLabel, '未运行')
  assert.match(review.criticLabel, /severe_finding/)

  const uncertain = moduleExports.describePr({ id: 'pr-1', requirementId: 'req-village', owner: 'o', repo: 'r', number: null, url: null, headCommit: null, baseCommit: null, state: 'uncertain', feedback: [], feedbackTruncated: false, mergeNotice: null })
  assert.match(uncertain.stateLabel, /结果不明/)
  assert.match(uncertain.note, /只读核对/)

  const awaiting = moduleExports.describePr({ id: 'pr-2', requirementId: 'req-village', owner: 'o', repo: 'r', number: 3, url: 'https://github.com/o/r/pull/3', headCommit: 'abc', baseCommit: 'def', state: 'awaiting_merge', feedback: [{ id: 'f1', type: 'review', author: 'reviewer', body: '请修复', url: null, createdAt: 1, updatedAt: 1, submittedAt: null }], feedbackTruncated: true, mergeNotice: null })
  assert.equal(awaiting.feedbackCount, 1)
  assert.equal(awaiting.feedbackTruncated, true)
  assert.match(awaiting.stateLabel, /等待合并/)
})

test('pending decisions combine plan waits, blockers, critic and PR feedback without duplicates', () => {
  const { moduleExports } = loadBundle()
  const snapshot = baseSnapshot({
    plan: {
      id: 'plan-1', requirementId: 'req-village', goal: '目标', revision: 2, nextStepId: null,
      waiting: ['等待用户确认字段'],
      steps: [],
    },
    tasks: [task({ id: 'task-b', state: 'blocked', blockers: [{ code: 'DEPENDENCY_BLOCKED', taskId: 'task-b', dependencyIds: ['task-a'], resourceKeys: [], message: '等待 task-a' }] })],
    reviews: [{
      id: 'review-1', taskId: 'task-b', attemptId: null, reviewerId: 'reviewer', snapshotId: 'snap-1', criteria: [], findings: [], evidenceIds: [],
      state: 'critic_pending', verdict: null,
      critic: { reasonCodes: ['severe_finding'], memberId: 'critic', position: null, findings: [], evidenceIds: [], respondedAt: null },
    }],
    prs: [{ id: 'pr-1', requirementId: 'req-village', owner: 'o', repo: 'r', number: 1, url: null, headCommit: 'a', baseCommit: 'b', state: 'awaiting_merge', feedback: [{ id: 'f1', type: 'review', author: 'r', body: 'x', url: null, createdAt: 1, updatedAt: 1, submittedAt: null }], feedbackTruncated: false, mergeNotice: null }],
    operations: [{ id: 'op-1', type: 'pr_create', state: 'uncertain', requirementId: 'req-village', attemptId: null, errorCode: 'EXTERNAL_UNCERTAIN', status: null, createdAt: 1, updatedAt: 2 }],
  })
  const decisions = moduleExports.listPendingDecisions(snapshot)
  assert.equal(decisions.filter(item => item.source === 'plan').length, 1)
  assert.equal(decisions.filter(item => item.source === 'task').length, 1)
  const review = decisions.find(item => item.source === 'review')
  assert.equal(review.actionType, 'review.critic.request')
  const pr = decisions.find(item => item.source === 'pr')
  assert.equal(pr.actionType, 'pr.feedback.decide')
  assert.equal(decisions.filter(item => item.source === 'operation').length, 1)
  assert.equal(new Set(decisions.map(item => item.key)).size, decisions.length)
})

test('action envelopes are revision-bound, identity-free and exclude captain/reviewer-only powers', () => {
  const { moduleExports } = loadBundle()
  const snapshot = baseSnapshot()
  const action = moduleExports.buildAction(snapshot, 'project.pause', { reason: '用户暂停' }, { requestId: 'req-1' })
  assert.deepEqual(Object.keys(action).sort(), ['contractVersion', 'expectedRevision', 'payload', 'projectId', 'requestId', 'type'])
  assert.equal(action.contractVersion, 1)
  assert.equal(action.projectId, 'project-village')
  assert.equal(action.expectedRevision, 7)
  assert.equal(action.requestId, 'req-1')
  assert.equal(action.type, 'project.pause')
  assert.equal('actor' in action, false)
  assert.equal('role' in action, false)
  assert.equal('userApproved' in action, false)

  for (const type of ['task.dispatch', 'review.finalize', 'pr.prepare', 'critic.submit', 'pr.merge', 'project.publish']) {
    assert.throws(() => moduleExports.buildAction(snapshot, type, {}), /不允许|not allowed|CLIENT_ACTION/, `${type} is not a user client action`)
  }
  const authorize = moduleExports.buildAction(snapshot, 'project.authorize', {
    capabilities: ['dispatch'], sourceRef: { kind: 'user_command', id: 'ui-authorize-fixture' },
  }, { requestId: 'req-authorize' })
  assert.equal(authorize.expectedRevision, 7)
  assert.equal(authorize.projectId, 'project-village')
  const start = moduleExports.buildAction(snapshot, 'project.start', { reason: '用户启动' }, { requestId: 'req-start' })
  assert.equal(start.type, 'project.start')
  assert.equal(start.expectedRevision, 7)
  const settingsAction = moduleExports.buildAction(snapshot, 'project.settings', {
    defaultModel: { provider: 'fixture-provider', model: 'fixture-model', reasoningEffort: 'high' },
  }, { requestId: 'req-settings' })
  assert.equal(settingsAction.type, 'project.settings')
  assert.equal(settingsAction.expectedRevision, 7)
  const offered = moduleExports.availableActions(snapshot, { connection: 'online' })
  assert.ok(offered.every(action => ['pr.merge', 'project.publish', 'project.release'].indexOf(action.type) === -1), 'the client never offers automatic merge or publish')
  assert.throws(() => moduleExports.buildAction(snapshot, 'project.export', { format: 'zip' }), /格式|format/)
  assert.throws(() => moduleExports.buildAction({ ...snapshot, revision: null }, 'project.pause', { reason: 'x' }), /revision/)

  const reassign = moduleExports.buildAction(snapshot, 'task.reassign', { taskId: 'task-b', toMemberId: 'member-2', reason: '需要 UI 工程师' }, { requestId: 'req-2' })
  assert.equal(reassign.payload.toMemberId, 'member-2')
  const disable = moduleExports.buildAction(snapshot, 'pr.feedback.decide', { prId: 'pr-1', feedbackIds: ['f1'], decision: 'defer' }, { requestId: 'req-3' })
  assert.equal(disable.payload.decision, 'defer')
  assert.throws(() => moduleExports.buildAction(snapshot, 'pr.feedback.decide', { prId: 'pr-1', feedbackIds: [], decision: 'merge' }, { requestId: 'req-4' }), /decision|decision/)
})

test('available actions disable writes while offline, stale or for started tasks, and explain why', () => {
  const { moduleExports } = loadBundle()
  const snapshot = baseSnapshot({ tasks: [task()] })
  const online = moduleExports.availableActions(snapshot, { connection: 'online', selectedTask: snapshot.tasks[0] })
  assert.equal(online.find(action => action.type === 'project.pause').enabled, true)
  assert.equal(online.find(action => action.type === 'task.edit').enabled, true)
  assert.equal(online.find(action => action.type === 'task.reassign').enabled, true)

  const offline = moduleExports.availableActions(snapshot, { connection: 'offline', selectedTask: snapshot.tasks[0] })
  assert.ok(offline.every(action => action.enabled === false))
  assert.match(offline[0].reason, /离线|未连接/)

  const started = baseSnapshot({ tasks: [task({ state: 'running', memberId: 'member-ui', currentAttemptId: 'attempt-1' })] })
  const startedActions = moduleExports.availableActions(started, { connection: 'online', selectedTask: started.tasks[0] })
  assert.equal(startedActions.find(action => action.type === 'task.edit').enabled, false)
  assert.match(startedActions.find(action => action.type === 'task.edit').reason, /未开始|pending|运行/)

  const paused = baseSnapshot({ project: { ...baseSnapshot().project, state: 'paused' } })
  const pausedActions = moduleExports.availableActions(paused, { connection: 'online' })
  assert.equal(pausedActions.find(action => action.type === 'project.resume').enabled, true)
  assert.equal(pausedActions.find(action => action.type === 'project.pause').enabled, false)
})

test('controller refreshes with same-origin credentials, retains the last snapshot offline and never retries a conflicted POST', async () => {
  const { moduleExports } = loadBundle()
  const snapshot = baseSnapshot()
  const calls = []
  let failGet = false
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options })
    if (options.method === 'POST') {
      return { status: 409, ok: false, async json() { return { ok: false, error: { code: 'REVISION_CONFLICT', message: 'revision changed', retryable: true }, revision: null } } }
    }
    if (failGet) throw new Error('socket closed')
    return { status: 200, ok: true, async json() { return snapshot } }
  }
  const controller = moduleExports.createController({
    fetchImpl,
    now: () => 1_790_000_100_000,
    requestIdFactory: () => 'req-controller',
    intervalFactory: () => 0,
  })
  await controller.refresh()
  let state = controller.getState()
  assert.equal(state.connection, 'online')
  assert.equal(state.snapshot.project.id, 'project-village')
  assert.equal(calls[0].url, '/api/autodev/snapshot')
  assert.equal(calls[0].options.credentials, 'same-origin')
  assert.equal(calls[0].options.cache, 'no-store')
  assert.equal(calls[0].options.headers.Authorization, undefined)

  failGet = true
  await controller.refresh()
  state = controller.getState()
  assert.equal(state.connection, 'offline')
  assert.equal(state.stale, true)
  assert.equal(state.snapshot.project.id, 'project-village', 'last committed snapshot stays visible while offline')
  assert.match(state.error.message, /保留|连接|离线/)

  failGet = false
  controller.setProject('project-village')
  await controller.refresh()
  const result = await controller.act('project.pause', { reason: '暂停处理' })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'REVISION_CONFLICT')
  const postCalls = calls.filter(call => call.options.method === 'POST')
  assert.equal(postCalls.length, 1, 'a 409 is not retried as a second write')
  const getCallsAfterPost = calls.slice(calls.indexOf(postCalls[0]) + 1).filter(call => call.options.method !== 'POST')
  assert.ok(getCallsAfterPost.length <= 2, 'conflict reread is bounded')
  assert.equal(controller.getState().conflict, 'REVISION_CONFLICT')
  assert.equal(controller.getState().actionStatus, 'idle')
})

test('successful action updates the snapshot, tracks an async operation id and sends no actor identity', async () => {
  const { moduleExports } = loadBundle()
  let snapshot = baseSnapshot()
  const posts = []
  const fetchImpl = async (url, options = {}) => {
    if (options.method === 'POST') {
      posts.push(JSON.parse(options.body))
      return {
        status: 200,
        ok: true,
        async json() {
          return {
            ok: true,
            contractVersion: 1,
            projectId: 'project-village',
            revision: 8,
            result: { snapshot: { ...snapshot, revision: 8 }, operationId: 'op-1', exportData: null },
          }
        },
      }
    }
    return { status: 200, ok: true, async json() { return snapshot } }
  }
  const controller = moduleExports.createController({ fetchImpl, requestIdFactory: () => 'req-action', intervalFactory: () => 0 })
  controller.setProject('project-village')
  await controller.refresh()
  const result = await controller.act('plan.save', {
    id: 'plan-1', requirementId: 'req-village', goal: '目标', steps: [], nextStepId: null, waiting: [],
  })
  assert.equal(result.ok, true)
  assert.equal(posts.length, 1)
  assert.equal(posts[0].requestId, 'req-action')
  assert.equal(posts[0].expectedRevision, 7)
  assert.equal(posts[0].payload.goal, '目标')
  assert.equal('actor' in posts[0], false)
  assert.equal('memberId' in posts[0], false)
  assert.equal(controller.getState().snapshot.revision, 8)
  assert.equal(controller.getState().trackedOperationId, 'op-1')
  assert.equal(controller.getState().trackedOperationState, 'unknown')
})

test('controller polling starts at two seconds, stops on dispose and pauses while hidden', () => {
  const { moduleExports } = loadBundle()
  const timers = []
  const cleared = []
  const controller = moduleExports.createController({
    fetchImpl: async () => ({ status: 200, ok: true, async json() { return baseSnapshot() } }),
    intervalFactory: (fn, ms) => {
      timers.push({ fn, ms })
      return timers.length
    },
    clearIntervalImpl: id => cleared.push(id),
    intervalMs: 2000,
  })
  controller.start()
  assert.equal(timers.length, 1)
  assert.equal(timers[0].ms, 2000)
  controller.setVisible(false)
  assert.equal(cleared.length, 1)
  controller.setVisible(true)
  assert.equal(timers.length, 2)
  controller.dispose()
  assert.equal(cleared.length, 2)
})

test('untrusted text is bounded and credential-like content is never rendered raw', () => {
  const { moduleExports } = loadBundle()
  const malicious = '<img src=x onerror="alert(1)"> 请修复\nAuthorization: Bearer supersecretvalue'
  const safe = moduleExports.safeDisplayText(malicious)
  assert.match(safe, /<img/, 'React owns escaping; the model keeps the raw user text')
  assert.match(safe, /\[已隐藏\]/)
  assert.equal(safe.includes('supersecretvalue'), false)
  assert.ok(moduleExports.truncateText('字'.repeat(5000), 100).length <= 110)
  assert.equal(moduleExports.safeExternalHref('javascript:alert(1)'), null)
  assert.equal(moduleExports.safeExternalHref('https://github.com/o/r/pull/1'), 'https://github.com/o/r/pull/1')
  assert.equal(moduleExports.safeExternalHref('https://evil.example/pull/1'), null)

  const sources = readFileSync(new URL('src/client/bundle.js', projectRoot), 'utf8')
  assert.equal(/dangerouslySetInnerHTML|\.innerHTML\s*=/.test(sources), false, 'no HTML injection surface')
  assert.equal(/https?:\/\/(?:localhost|127\.0\.0\.1)/.test(sources), false, 'the client never starts or calls a replacement server')
  assert.match(sources, /prefers-reduced-motion/)
})

test('tabs are keyboard navigable and reduce-motion preference is explicit', () => {
  const { moduleExports } = loadBundle()
  assert.ok(moduleExports.TABS.length >= 5)
  assert.ok(moduleExports.TABS.every(tab => tab.label.length > 0 && tab.id.length > 0))
  assert.ok(moduleExports.TABS.some(tab => tab.id === 'setup' && /设置|授权/.test(tab.label)), 'the owner setup flow has a discoverable tab')
  assert.equal(moduleExports.nextTabIndex(0, 'ArrowRight', moduleExports.TABS.length), 1)
  assert.equal(moduleExports.nextTabIndex(moduleExports.TABS.length - 1, 'ArrowRight', moduleExports.TABS.length), 0)
  assert.equal(moduleExports.nextTabIndex(0, 'ArrowLeft', moduleExports.TABS.length), moduleExports.TABS.length - 1)
  assert.equal(moduleExports.resolveReduceMotion(true, false), true)
  assert.equal(moduleExports.resolveReduceMotion(false, false), false)
  assert.equal(moduleExports.resolveReduceMotion(null, true), true)
  assert.equal(moduleExports.resolveReduceMotion(undefined, false), false)
})

test('stale snapshots disable writes and task detail carries requirement and pre-work restatement', () => {
  const { moduleExports } = loadBundle()
  const snapshot = baseSnapshot({
    tasks: [task({ state: 'running', memberId: 'member-ui', currentAttemptId: 'attempt-1', requirementId: 'req-village' })],
    members: [member()],
    attempts: [attempt()],
  })
  const actions = moduleExports.availableActions(snapshot, {
    connection: 'online',
    stale: true,
    selectedTask: snapshot.tasks[0],
  })
  assert.ok(actions.every(action => action.enabled === false), 'a stale snapshot cannot drive live writes')
  assert.match(actions[0].reason, /过期|stale|刷新/)

  const description = moduleExports.describeTask(snapshot.tasks[0], { snapshot })
  assert.equal(description.requirementTitle, '村户档案与本地存储')
  assert.equal(description.restatement.implements, '村户列表')
  assert.equal(description.restatement.acceptance, '离线新增村户')
  assert.equal(description.restatement.excluded, '不做导入导出')
  assert.match(description.restatement.acknowledgedLabel, /\d/)
})

test('empty-ledger project creation validates fields and builds expectedRevision 0', () => {
  const { moduleExports } = loadBundle()
  const good = { id: 'project-new', name: '新项目', workspace: 'D:/work/new-project', goal: '实现新项目的最小闭环' }
  const validation = moduleExports.validateProjectCreate(good)
  assert.equal(validation.ok, true)
  assert.equal(validation.payload.id, 'project-new')

  for (const bad of [
    { ...good, id: 'bad id' },
    { ...good, name: '   ' },
    { ...good, goal: '' },
    { ...good, workspace: 'relative/path' },
  ]) {
    assert.equal(moduleExports.validateProjectCreate(bad).ok, false, JSON.stringify(bad))
  }

  const action = moduleExports.buildAction(null, 'project.create', good, { requestId: 'req-create' })
  assert.equal(action.contractVersion, 1)
  assert.equal(action.projectId, 'project-new', 'create uses projectId=payload.id, not a previously selected project')
  assert.equal(action.expectedRevision, 0)
  assert.equal(action.requestId, 'req-create')
  assert.deepEqual(JSON.parse(JSON.stringify(action.payload)), good)
  assert.equal('actor' in action, false)
  assert.equal('role' in action, false)
  assert.throws(() => moduleExports.buildAction(null, 'project.create', { ...good, workspace: '../other' }, { requestId: 'req-bad' }), /绝对|workspace|工作区/)
  assert.throws(() => moduleExports.buildAction(baseSnapshot(), 'project.create', good, { requestId: 'req-create-snap' }), /已有项目|project.create/)
})

test('authorization defaults are least privilege and the UI cannot forge a host source', () => {
  const { moduleExports } = loadBundle()
  const capabilities = moduleExports.defaultAuthorizationCapabilities()
  assert.deepEqual(Array.from(capabilities), ['dispatch', 'workspace_write', 'verification'])
  for (const forbidden of ['github_repository', 'github_push', 'github_pr', 'github_feedback_read']) {
    assert.equal(capabilities.includes(forbidden), false, `${forbidden} must not be preselected`)
  }
  assert.equal(moduleExports.ALLOWED_CAPABILITIES.length, 7)
  assert.equal(new Set(moduleExports.ALLOWED_CAPABILITIES).size, 7)
  for (const capability of capabilities) {
    assert.equal(capabilities.filter(item => item === capability).length, 1, 'capabilities are unique')
    assert.ok(moduleExports.CAPABILITY_DESCRIPTIONS[capability], `description exists for ${capability}`)
  }

  const payload = moduleExports.buildAuthorizePayload(capabilities)
  assert.equal(payload.sourceRef.kind, 'user_command')
  assert.equal('id' in payload.sourceRef, false, 'the envelope requestId becomes the trusted user source id')
  const action = moduleExports.buildAction(baseSnapshot(), 'project.authorize', payload, { requestId: 'req-auth-real' })
  assert.equal(action.expectedRevision, 7)
  assert.equal(action.payload.sourceRef.kind, 'user_command')
  assert.equal(action.payload.sourceRef.id, 'req-auth-real', 'sourceRef.id is the real requestId, not user-editable')
  assert.deepEqual(Array.from(action.payload.capabilities), Array.from(capabilities))

  assert.throws(() => moduleExports.buildAction(baseSnapshot(), 'project.authorize', {
    capabilities: ['dispatch', 'dispatch'], sourceRef: { kind: 'user_command' },
  }, { requestId: 'req-dup' }), /capabilit|重复/)
  assert.throws(() => moduleExports.buildAction(baseSnapshot(), 'project.authorize', {
    capabilities: ['github_merge'], sourceRef: { kind: 'user_command' },
  }, { requestId: 'req-unknown' }), /capabilit|未知/)
  assert.throws(() => moduleExports.buildAuthorizePayload(capabilities, 'host_event'), /user_command|host_event/)
})

test('settings form builds a schema-valid patch without hardcoding a model provider', () => {
  const { moduleExports } = loadBundle()
  const settings = settingsFixture()
  const form = moduleExports.settingsFormFrom(settings)
  assert.equal(form.defaultModel.provider, '')
  assert.equal(form.roleModels.captain.inherit, true)
  assert.equal(form.budget.maxSafeRetriesPerTask, '1')
  assert.equal(form.queue.batchBytes, '131072')

  const blankPatch = moduleExports.buildSettingsPatch(moduleExports.settingsFormFrom(settings))
  assert.equal(blankPatch.defaultModel, null, 'no provider/model is invented')
  for (const role of ['captain', 'engineer', 'reviewer', 'critic']) assert.equal(blankPatch.roleModels[role], null)

  form.defaultModel = { provider: 'fixture-provider', model: 'fixture-model', reasoningEffort: 'high' }
  form.roleModels.engineer = { inherit: false, provider: 'fixture-provider', model: 'engineer-model', reasoningEffort: 'low' }
  form.budget.maxSafeRetriesPerTask = '2'
  form.queue.maxMessages = '512'
  form.critic.severeAt = 'blocker'
  form.critic.criticalPaths = 'src/core/ledger.js\nsrc/host/subagents.js'
  const patch = moduleExports.buildSettingsPatch(form)
  assert.equal(patch.defaultModel.provider, 'fixture-provider')
  assert.equal(patch.defaultModel.model, 'fixture-model')
  assert.equal(patch.defaultModel.reasoningEffort, 'high')
  assert.equal(patch.roleModels.captain, null)
  assert.equal(patch.roleModels.engineer.model, 'engineer-model')
  assert.equal(patch.budget.maxSafeRetriesPerTask, 2)
  assert.equal(patch.queue.maxMessages, 512)
  assert.deepEqual(Array.from(patch.critic.criticalPaths), ['src/core/ledger.js', 'src/host/subagents.js'])

  const action = moduleExports.buildAction(baseSnapshot(), 'project.settings', patch, { requestId: 'req-settings-patch' })
  assert.equal(action.expectedRevision, 7)
  assert.equal(action.type, 'project.settings')
  assert.throws(() => moduleExports.buildAction(baseSnapshot(), 'project.settings', {}, { requestId: 'req-empty-settings' }), /不能为空|至少/)

  const invalidModel = moduleExports.settingsFormFrom(settings)
  invalidModel.defaultModel = { provider: 'only-provider', model: '', reasoningEffort: '' }
  assert.throws(() => moduleExports.buildSettingsPatch(invalidModel), /provider|model|模型/)
  const invalidBudget = moduleExports.settingsFormFrom(settings)
  invalidBudget.budget.maxSafeRetriesPerTask = '9'
  assert.throws(() => moduleExports.buildSettingsPatch(invalidBudget), /budget|0|3/)
  const invalidQueue = moduleExports.settingsFormFrom(settings)
  invalidQueue.queue.batchBytes = '10'
  invalidQueue.queue.maxMessageBytes = '20'
  assert.throws(() => moduleExports.buildSettingsPatch(invalidQueue), /batch|queue|maxMessage/)
})

test('available actions cover create, setup, authorize and start while blocking unsafe starts', () => {
  const { moduleExports } = loadBundle()
  const route = { provider: 'fixture-provider', model: 'fixture-model', reasoningEffort: 'high' }
  const baseProject = baseSnapshot().project
  const ready = baseSnapshot({
    project: {
      ...baseProject,
      state: 'ready',
      authorization: { capabilities: ['dispatch'], sourceRef: { kind: 'user_command', id: 'u' }, authorizedAt: 1 },
      settings: settingsFixture({ defaultModel: route }),
    },
  })
  const actions = moduleExports.availableActions(ready, { connection: 'online' })
  for (const type of ['project.settings', 'project.authorize', 'project.start']) {
    assert.equal(actions.find(action => action.type === type)?.enabled, true, `${type} should be reachable`)
  }
  assert.equal(actions.find(action => action.type === 'project.create'), undefined, 'create is only offered when no project is selected')

  const noDispatch = baseSnapshot({
    project: { ...baseProject, state: 'ready', authorization: { capabilities: [], sourceRef: null, authorizedAt: null }, settings: settingsFixture({ defaultModel: route }) },
  })
  const noDispatchStart = moduleExports.availableActions(noDispatch, { connection: 'online' }).find(action => action.type === 'project.start')
  assert.equal(noDispatchStart.enabled, false)
  assert.match(noDispatchStart.reason, /dispatch|授权/)
  const pausedNoDispatch = baseSnapshot({
    project: { ...baseProject, state: 'paused', authorization: { capabilities: [], sourceRef: null, authorizedAt: null }, settings: settingsFixture({ defaultModel: route }) },
  })
  const resumeWithoutDispatch = moduleExports.availableActions(pausedNoDispatch, { connection: 'online' }).find(action => action.type === 'project.resume')
  assert.equal(resumeWithoutDispatch.enabled, false)
  assert.match(resumeWithoutDispatch.reason, /dispatch|授权/)

  const noModel = baseSnapshot({
    project: { ...baseProject, state: 'ready', authorization: { capabilities: ['dispatch'], sourceRef: { kind: 'user_command', id: 'u' }, authorizedAt: 1 }, settings: settingsFixture() },
  })
  const noModelStart = moduleExports.availableActions(noModel, { connection: 'online' }).find(action => action.type === 'project.start')
  assert.equal(noModelStart.enabled, true, 'start stays reachable so the real MODEL_UNAVAILABLE error can be shown and fixed')
  assert.equal(moduleExports.describeProjectSetup(noModel.project, noModel.host).modelConfigured, false)

  const runningStart = moduleExports.availableActions(baseSnapshot(), { connection: 'online' }).find(action => action.type === 'project.start')
  assert.equal(runningStart.enabled, false)
  assert.match(runningStart.reason, /就绪|ready|运行/)

  const emptyOnline = moduleExports.availableActions(null, { connection: 'online' })
  assert.equal(emptyOnline.length, 1)
  assert.equal(emptyOnline[0].type, 'project.create')
  assert.equal(emptyOnline[0].enabled, true)
  const emptyOffline = moduleExports.availableActions(null, { connection: 'offline' })
  assert.equal(emptyOffline[0].enabled, false)
  assert.match(emptyOffline[0].reason, /离线|连接|刷新/)

  const offlineReady = moduleExports.availableActions(ready, { connection: 'offline' })
  assert.ok(offlineReady.every(action => action.enabled === false), 'offline disables every project write')
})

test('controller creates a project through the server, refreshes the list and selects it', async () => {
  const { moduleExports } = loadBundle()
  const createdProject = {
    ...baseSnapshot().project,
    id: 'project-new', name: '新项目', workspace: 'D:/work/new-project', goal: '实现新项目',
    state: 'ready', revision: 1, runId: null, activeRequirementId: null,
    authorization: { capabilities: [], sourceRef: null, authorizedAt: null },
    settings: settingsFixture(),
  }
  const createdSnapshot = baseSnapshot({ revision: 1, project: createdProject, requirements: [], tasks: [], members: [] })
  const projectsView = { contractVersion: 1, projects: [], host: baseSnapshot().host }
  const calls = []
  const posts = []
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options })
    if (options.method === 'POST') {
      posts.push(JSON.parse(options.body))
      return {
        status: 200,
        ok: true,
        async json() {
          return { ok: true, contractVersion: 1, projectId: 'project-new', revision: 1,
            result: { snapshot: createdSnapshot, operationId: null, exportData: null } }
        },
      }
    }
    if (String(url).includes('projectId=project-new')) {
      return { status: 200, ok: true, async json() { return createdSnapshot } }
    }
    return { status: 200, ok: true, async json() { return projectsView } }
  }
  const controller = moduleExports.createController({ fetchImpl, requestIdFactory: () => 'req-create-controller', intervalFactory: () => 0 })
  await controller.refresh()
  assert.equal(controller.getState().snapshot, null)
  const result = await controller.act('project.create', {
    id: 'project-new', name: '新项目', workspace: 'D:/work/new-project', goal: '实现新项目',
  })
  assert.equal(result.ok, true, JSON.stringify(result.error))
  assert.equal(posts.length, 1)
  assert.equal(posts[0].contractVersion, 1)
  assert.equal(posts[0].projectId, 'project-new')
  assert.equal(posts[0].expectedRevision, 0)
  assert.equal(posts[0].requestId, 'req-create-controller')
  assert.equal(posts[0].payload.workspace, 'D:/work/new-project')
  assert.equal('actor' in posts[0], false)
  assert.ok(calls.some(call => call.options.method !== 'POST' && call.url === '/api/autodev/snapshot?projectId=project-new'), 'create must re-read the server project')
  const state = controller.getState()
  assert.equal(state.projectId, 'project-new')
  assert.equal(state.snapshot.project.id, 'project-new')
  assert.equal(state.snapshot.project.workspace, 'D:/work/new-project')
  assert.equal(state.projects.length, 0)
})

test('controller keeps the form on WORKSPACE_MISMATCH and does not create a local fake project', async () => {
  const { moduleExports } = loadBundle()
  const projectsView = { contractVersion: 1, projects: [], host: baseSnapshot().host }
  let repositoryPosts = 0
  const fetchImpl = async (url, options = {}) => {
    if (options.method === 'POST') {
      repositoryPosts += 1
      return {
        status: 400,
        ok: false,
        async json() {
          return { ok: false, contractVersion: 1, projectId: 'project-new', revision: null,
            error: { code: 'WORKSPACE_MISMATCH', message: 'project.workspace must be the host current workspace', retryable: false } }
        },
      }
    }
    return { status: 200, ok: true, async json() { return projectsView } }
  }
  const controller = moduleExports.createController({ fetchImpl, requestIdFactory: () => 'req-workspace-fail', intervalFactory: () => 0 })
  await controller.refresh()
  const result = await controller.act('project.create', {
    id: 'project-new', name: '新项目', workspace: 'D:/work/not-current', goal: '目标',
  })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'WORKSPACE_MISMATCH')
  assert.equal(repositoryPosts, 1, 'a failed create is not retried')
  assert.equal(controller.getState().snapshot, null)
  assert.equal(controller.getState().projects.length, 0)
  assert.match(moduleExports.describeActionError(result.error).hint, /工作区|workspace/)
})

test('start failure with real side effects refreshes the snapshot and maps a recovery hint', async () => {
  const { moduleExports } = loadBundle()
  const ready = baseSnapshot({
    project: {
      ...baseSnapshot().project, state: 'ready',
      authorization: { capabilities: ['dispatch'], sourceRef: { kind: 'user_command', id: 'u' }, authorizedAt: 1 },
    },
  })
  const runningWithoutCaptain = baseSnapshot({
    project: { ...ready.project, state: 'running', revision: 8 },
    members: [], revision: 8,
  })
  let reads = 0
  const fetchImpl = async (url, options = {}) => {
    if (options.method === 'POST') {
      return {
        status: 409,
        ok: false,
        async json() {
          return { ok: false, contractVersion: 1, projectId: 'project-village', revision: null,
            error: { code: 'MODEL_UNAVAILABLE', message: 'no verified model route is configured for role captain', retryable: true } }
        },
      }
    }
    reads += 1
    return { status: 200, ok: true, async json() { return reads === 1 ? ready : runningWithoutCaptain } }
  }
  const controller = moduleExports.createController({ fetchImpl, requestIdFactory: () => 'req-start-fail', intervalFactory: () => 0 })
  controller.setProject('project-village')
  await controller.refresh()
  const result = await controller.act('project.start', { reason: '用户在界面启动' })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'MODEL_UNAVAILABLE')
  assert.ok(reads >= 2, 'start may have persisted running before captain failure; the UI must re-read the truth')
  assert.equal(controller.getState().snapshot.project.state, 'running')
  assert.match(moduleExports.describeActionError(result.error).hint, /项目设置|模型|MODEL_UNAVAILABLE/)
})

test('project setup summary names missing dispatch, model and host state without fake readiness', () => {
  const { moduleExports } = loadBundle()
  const project = {
    ...baseSnapshot().project, state: 'ready',
    authorization: { capabilities: [], sourceRef: null, authorizedAt: null },
    settings: settingsFixture(),
  }
  const setup = moduleExports.describeProjectSetup(project, baseSnapshot().host)
  assert.equal(setup.canStart, false)
  assert.match(setup.startBlockedReason, /dispatch|授权/)
  assert.equal(setup.modelConfigured, false)
  assert.ok(setup.issues.some(issue => /模型|MODEL_UNAVAILABLE/.test(issue)))
  assert.ok(setup.capabilityItems.some(item => item.id === 'github_push' && /不自动|推送/.test(item.description)))

  const configured = moduleExports.describeProjectSetup({
    ...project,
    authorization: { capabilities: ['dispatch'], sourceRef: { kind: 'user_command', id: 'u' }, authorizedAt: 1 },
    settings: settingsFixture({ defaultModel: { provider: 'p', model: 'm', reasoningEffort: 'high' } }),
  }, baseSnapshot().host)
  assert.equal(configured.canStart, true)
  assert.equal(configured.modelConfigured, true)

  const offlineHost = moduleExports.describeProjectSetup({
    ...project,
    authorization: { capabilities: ['dispatch'], sourceRef: { kind: 'user_command', id: 'u' }, authorizedAt: 1 },
    settings: settingsFixture({ defaultModel: { provider: 'p', model: 'm', reasoningEffort: 'high' } }),
  }, { ...baseSnapshot().host, state: 'offline' })
  assert.equal(offlineHost.canStart, false)
  assert.match(offlineHost.startBlockedReason, /宿主|在线|offline/)
})

test('owner flow create -> settings -> authorize -> start uses one revision-bound server path', async () => {
  const { moduleExports } = loadBundle()
  let revision = 1
  let projectState = 'ready'
  let capabilities = []
  let settings = settingsFixture()
  let members = []
  let snapshot = null
  const buildSnapshot = () => {
    const project = {
      ...baseSnapshot().project, id: 'project-flow', name: '流程项目', workspace: 'D:/work/flow', goal: '流程目标',
      state: projectState, revision, runId: projectState === 'running' ? 'run-flow' : null,
      authorization: { capabilities: capabilities.slice(), sourceRef: capabilities.length > 0 ? { kind: 'user_command', id: 'req-authorize' } : null, authorizedAt: capabilities.length > 0 ? 1 : null },
      settings,
    }
    snapshot = baseSnapshot({ revision, project, requirements: [], tasks: [], members })
    return snapshot
  }
  buildSnapshot()
  const calls = []
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options })
    if (options.method === 'POST') {
      const action = JSON.parse(options.body)
      if (action.type === 'project.create') {
        revision = 1
        buildSnapshot()
        return { status: 200, ok: true, async json() { return { ok: true, contractVersion: 1, projectId: 'project-flow', revision, result: { snapshot, operationId: null, exportData: null } } } }
      }
      if (action.type === 'project.settings') {
        settings = { ...settings, ...action.payload }
        revision += 1
        buildSnapshot()
        return { status: 200, ok: true, async json() { return { ok: true, contractVersion: 1, projectId: 'project-flow', revision, result: { snapshot, operationId: null, exportData: null } } } }
      }
      if (action.type === 'project.authorize') {
        capabilities = Array.from(action.payload.capabilities)
        revision += 1
        buildSnapshot()
        return { status: 200, ok: true, async json() { return { ok: true, contractVersion: 1, projectId: 'project-flow', revision, result: { snapshot, operationId: null, exportData: null } } } }
      }
      if (action.type === 'project.start') {
        projectState = 'running'
        revision += 1
        members = [{ id: 'captain', role: 'captain', sessionId: 'session-captain', modelRoute: null, activity: 'idle', currentAttemptId: null, observedAt: 1790000000000 }]
        buildSnapshot()
        return { status: 200, ok: true, async json() { return { ok: true, contractVersion: 1, projectId: 'project-flow', revision, result: { snapshot, operationId: 'op-captain', exportData: null } } } }
      }
      throw new Error('unexpected action ' + action.type)
    }
    if (String(url).includes('projectId=project-flow')) return { status: 200, ok: true, async json() { return snapshot } }
    return { status: 200, ok: true, async json() { return { contractVersion: 1, projects: [], host: baseSnapshot().host } } }
  }
  const controller = moduleExports.createController({ fetchImpl, requestIdFactory: () => 'req-flow', intervalFactory: () => 0 })
  await controller.refresh()
  await controller.act('project.create', { id: 'project-flow', name: '流程项目', workspace: 'D:/work/flow', goal: '流程目标' })
  const settingsForm = moduleExports.settingsFormFrom(settingsFixture())
  settingsForm.defaultModel = { provider: 'fixture-provider', model: 'fixture-model', reasoningEffort: 'high' }
  await controller.act('project.settings', moduleExports.buildSettingsPatch(settingsForm))
  await controller.act('project.authorize', moduleExports.buildAuthorizePayload(moduleExports.defaultAuthorizationCapabilities()))
  const started = await controller.act('project.start', { reason: '用户在界面启动' })
  assert.equal(started.ok, true)
  assert.equal(controller.getState().snapshot.project.state, 'running')
  assert.equal(controller.getState().snapshot.members[0].role, 'captain')
  const posts = calls.filter(call => call.options.method === 'POST').map(call => JSON.parse(call.options.body))
  assert.deepEqual(posts.map(action => action.type), ['project.create', 'project.settings', 'project.authorize', 'project.start'])
  assert.deepEqual(posts.map(action => action.expectedRevision), [0, 1, 2, 3])
  assert.equal(posts[2].payload.sourceRef.kind, 'user_command')
  assert.equal(posts[2].payload.sourceRef.id, 'req-flow')
  assert.equal(posts[3].payload.reason, '用户在界面启动')
})

test('action errors for start codes are shown in Chinese with a recovery path', () => {
  const { moduleExports } = loadBundle()
  for (const code of ['MODEL_UNAVAILABLE', 'PARENT_UNAVAILABLE', 'CAPTAIN_START_FAILED', 'HOST_UNSUPPORTED']) {
    const described = moduleExports.describeActionError({ code, message: 'server detail' })
    assert.equal(described.code, code)
    assert.ok(described.text.length > 0, code)
    assert.match(described.text, /模型|父|队长|宿主|设置|重试|刷新/, code)
  }
  const workspace = moduleExports.describeActionError({ code: 'WORKSPACE_MISMATCH', message: 'bad workspace' })
  assert.match(workspace.text, /工作区|workspace/)
})

test('product client source contains no personal workspace or deployment secret', () => {
  const { moduleExports } = loadBundle()
  const source = readFileSync(new URL('src/client/bundle.js', projectRoot), 'utf8')
  assert.equal(/[A-Za-z]:[\\/](?:Users|Work)[\\/]/u.test(source), false, 'no personal absolute workspace is hardcoded')
  assert.equal(/github_pat_[A-Za-z0-9_]{10,}|ghp_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{20,}/u.test(source), false, 'no token/deployment credential literal')
  assert.equal(moduleExports.describeProjectSetup(baseSnapshot().project, baseSnapshot().host).workspace, 'D:/work/village')
})

test('theme CSS uses installed DSH aliases, no dark fallbacks, and is rooted at the panel', () => {
  const { moduleExports } = loadBundle()
  const css = moduleExports.CSS
  for (const invalid of [
    '--dsw-alias-bg-elevated',
    '--dsw-alias-text-primary',
    '--dsw-alias-text-secondary',
    '--dsw-alias-border-default',
    '--dsw-alias-accent',
  ]) {
    assert.equal(css.includes(invalid), false, `${invalid} is not an installed alias`)
  }
  for (const token of [
    '--dsw-alias-bg-base',
    '--dsw-alias-card-fill',
    '--dsw-alias-label-primary',
    '--dsw-alias-label-secondary',
    '--dsw-alias-border-l2',
    '--dsw-alias-state-business-primary',
    '--dsw-alias-button-primary-fill',
    '--dsw-alias-button-primary-hover',
    '--dsw-alias-label-primary-inverted',
    '--dsw-alias-state-success-primary',
    '--dsw-alias-state-warn-primary',
    '--dsw-alias-state-error-primary',
  ]) {
    assert.ok(css.includes(token), `theme token ${token} is used`)
  }
  for (const retired of ['--dsw-alias-button-info-fill', '--dsw-alias-button-info-hover', '--dsw-alias-label-on-color']) {
    assert.equal(css.includes(retired), false, `${retired} is the t32 low-contrast pair and is no longer used`)
  }
  assert.equal(/#[0-9a-f]{3,8}\b/i.test(css), false, 'no hardcoded color fallback remains')
  assert.equal(/var\(--dsw-alias-[^)]*,/u.test(css), false, 'theme aliases are not wrapped in dark fallbacks')
  assert.equal(/Microsoft YaHei|PingFang|Noto Sans CJK/u.test(css), false, 'font stack follows the host')
  assert.match(css, /font-family:\s*var\(--dsw-font-family\)/u)
  assert.match(css, /font-size:\s*inherit/u)
  assert.match(css, /max-width:\s*960px/u)
  assert.match(css, /min-height:\s*150px/u)
  assert.match(css, /color:\s*var\(--dsw-alias-label-primary-inverted\)/u)
  assert.match(css, /background:\s*var\(--dsw-alias-button-primary-fill\)/u)
  assert.match(css, /background:\s*var\(--dsw-alias-button-primary-hover\)/u)
  assert.match(css, /\.autodev-root \.autodev-button\[data-variant="danger"\]\{color:var\(--autodev-text\);border-color:var\(--autodev-danger\)\}/u)
  assert.match(css, /\.autodev-root \.autodev-inline-error[^}]*color:var\(--autodev-text\)/u)
  assert.match(css, /\.autodev-root \.autodev-error\{color:var\(--autodev-text\);[^}]*text-decoration-color:var\(--autodev-danger\)/u)
  const source = readFileSync(new URL('src/client/bundle.js', projectRoot), 'utf8')
  assert.match(source, /armedStop \? '确认停止（保留记录）' : '停止团队'/u, 'danger stop keeps its two-step confirmation')
  assert.match(css, /@media \(max-width:720px\)/u)
  assert.match(css, /@media \(max-width:560px\)/u)
  assert.match(css, /\.autodev-root\.autodev-team-root\{padding:12px/u)
  assert.match(css, /\.autodev-root\.autodev-team-root \.autodev-content\{max-width:none\}/u)
  assert.match(css, /\.autodev-root \.autodev-avatar\{[^}]*border-radius:14px/u)
  assert.match(css, /\.autodev-root \.autodev-station-branch\{[^}]*grid-template-columns:22px/u)
  assert.match(css, /\.autodev-root \.autodev-progress-segment\{[^}]*height:10px/u)
  assert.match(css, /\.autodev-root \.autodev-project-card--compact\{/u)
  assert.match(css, /\.autodev-root \.autodev-start-history>summary\{/u)
  assert.match(css, /\.autodev-root \.autodev-control-reasons>summary\{/u)
  assert.match(css, /\.autodev-root\.autodev-team-root \.autodev-button[^}]*min-height:44px/u)
  assert.match(css, /\.autodev-root \.autodev-create-fields\{display:grid;grid-template-columns:minmax\(0,1fr\)/u)
  assert.match(css, /\.autodev-root \.autodev-form-grid\{grid-template-columns:1fr\}/u)
  const bundleSize = readFileSync(new URL('src/client/bundle.js', projectRoot)).length
  assert.ok(bundleSize > 400_000, 'embedded avatar assets are present')
  assert.ok(bundleSize < 500 * 1024, `bundle stays under 500 KiB, actual ${bundleSize}`)
  const toneRules = css.match(/\.autodev-badge\[data-tone="[^"]+"\]\{[^}]*\}/gu) || []
  assert.ok(toneRules.length >= 4)
  for (const rule of toneRules) {
    assert.equal(/[;{]color:/u.test(rule), false, 'status badges keep readable label text')
  }
  assert.match(css, /\.autodev-root \.autodev-warning-text\{color:var\(--autodev-text\)\}/u)

  const ruleLines = css.split('\n').filter(line => line.includes('{') && !line.trim().startsWith('@') && !line.trim().startsWith('}'))
  assert.ok(ruleLines.length > 10)
  for (const line of ruleLines) {
    const selectorText = line.slice(0, line.indexOf('{')).trim()
    for (const selector of selectorText.split(',')) {
      assert.ok(selector.trim().startsWith('.autodev-root'), `selector is rooted: ${selector}`)
    }
  }
  assert.equal(/(^|[\n}])\s*(summary|input|textarea|select|button|:focus-visible)\b/mu.test(css), false, 'no bare host selectors')
  assert.match(css, /\.autodev-root summary\b/u)
})

test('measured installed-palette primary and danger pairings meet contrast targets', () => {
  // Observed from installed dsh-client-ui-theme design-platform.css: body light/dark aliases.
  // These are palette observations, not a browser rendering or screenshot.
  const observed = {
    source: 'dsh-client-ui-theme/src/styles/design-platform.css',
    light: {
      card: [250, 250, 250],
      primaryFill: [15, 17, 21],
      primaryHover: [67, 69, 74],
      primaryInk: [255, 255, 255],
      focusRing: [65, 118, 230],
      danger: [236, 19, 19],
      labelPrimary: [15, 17, 21],
      labelSecondary: [97, 102, 107],
    },
    dark: {
      card: [33, 33, 35],
      primaryFill: [249, 250, 251],
      primaryHover: [235, 238, 242],
      primaryInk: [53, 54, 56],
      focusRing: [122, 170, 255],
      danger: [242, 90, 90],
      labelPrimary: [249, 250, 251],
      labelSecondary: [207, 211, 214],
    },
  }
  function channel(value) {
    const normalized = value / 255
    return normalized <= 0.04045 ? normalized / 12.92 : Math.pow((normalized + 0.055) / 1.055, 2.4)
  }
  function luminance(rgb) {
    return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2])
  }
  function contrast(a, b) {
    const one = luminance(a)
    const two = luminance(b)
    return (Math.max(one, two) + 0.05) / (Math.min(one, two) + 0.05)
  }
  const ratios = {
    primaryLight: contrast(observed.light.primaryInk, observed.light.primaryFill),
    primaryLightHover: contrast(observed.light.primaryInk, observed.light.primaryHover),
    primaryDark: contrast(observed.dark.primaryInk, observed.dark.primaryFill),
    primaryDarkHover: contrast(observed.dark.primaryInk, observed.dark.primaryHover),
    focusLight: contrast(observed.light.focusRing, observed.light.card),
    focusDark: contrast(observed.dark.focusRing, observed.dark.card),
    dangerLight: contrast(observed.light.danger, observed.light.card),
    dangerDark: contrast(observed.dark.danger, observed.dark.card),
    labelLight: contrast(observed.light.labelPrimary, observed.light.card),
    labelDark: contrast(observed.dark.labelPrimary, observed.dark.card),
    secondaryLight: contrast(observed.light.labelSecondary, observed.light.card),
    secondaryDark: contrast(observed.dark.labelSecondary, observed.dark.card),
  }
  for (const key of ['primaryLight', 'primaryLightHover', 'primaryDark', 'primaryDarkHover', 'labelLight', 'labelDark', 'secondaryLight', 'secondaryDark']) {
    assert.ok(ratios[key] >= 4.5, `${key} normal text contrast is ${ratios[key].toFixed(2)}`)
  }
  for (const key of ['focusLight', 'focusDark', 'dangerLight', 'dangerDark']) {
    assert.ok(ratios[key] >= 3, `${key} non-text contrast is ${ratios[key].toFixed(2)}`)
  }
  assert.ok(ratios.dangerLight < 4.5, 'danger red is not used as ordinary text in light mode')
  assert.equal(Number(ratios.primaryLight.toFixed(2)), 18.9)
  assert.equal(Number(ratios.primaryLightHover.toFixed(2)), 9.59)
  assert.equal(Number(ratios.primaryDark.toFixed(2)), 11.57)
  assert.equal(Number(ratios.primaryDarkHover.toFixed(2)), 10.39)
  assert.equal(Number(ratios.focusLight.toFixed(2)), 4.06)
  assert.equal(Number(ratios.focusDark.toFixed(2)), 6.91)
  assert.equal(Number(ratios.dangerLight.toFixed(2)), 4.31)
  assert.equal(Number(ratios.dangerDark.toFixed(2)), 4.89)
  assert.equal(observed.source, 'dsh-client-ui-theme/src/styles/design-platform.css')
})

function sessionDraft(overrides = {}) {
  return {
    contractVersion: 1,
    sessionId: 's1',
    revision: 2,
    digest: 'a'.repeat(64),
    digestVersion: 1,
    workspace: 'D:/work/village',
    workspaceSource: 'session_working_directory',
    draft: {
      name: '会话村情',
      goal: '完成会话团队首个需求',
      requirement: { title: '会话需求', acceptanceCriteria: [{ id: 'crit-1', text: '可运行', required: true }] },
      initialTasks: [{ title: '实现入口', kind: 'implementation', inScope: ['src/a.js'] }],
      models: {
        default: { provider: 'p', model: 'm', reasoningEffort: 'high' },
        roles: { captain: { provider: 'p', model: 'm', reasoningEffort: 'high' }, engineer: { provider: 'p', model: 'm', reasoningEffort: 'high' }, reviewer: { provider: 'p', model: 'm', reasoningEffort: 'high' }, critic: { provider: 'p', model: 'm', reasoningEffort: 'high' } },
      },
      team: { mode: 'adaptive', maxEngineers: 4, maxReviewers: 1, maxCritics: 1, autoScale: true, continuousMembers: true },
      capabilities: ['dispatch', 'verification'],
      notes: null,
    },
    missing: [],
    createdAt: 1_790_000_000_000,
    updatedAt: 1_790_000_000_000,
    ...overrides,
  }
}

function sessionView(overrides = {}) {
  return {
    contractVersion: 1,
    session: { id: 's1', workspace: 'D:/work/village', workspaceSource: 'session_working_directory', live: true, workspaceDrift: false },
    draft: null,
    team: null,
    startOperation: null,
    ...overrides,
  }
}

function startOperationFixture(overrides = {}) {
  return {
    id: 'start-op-1',
    sessionId: 's1',
    requestId: 'start-request-1',
    draftRevision: 2,
    draftDigest: 'a'.repeat(64),
    state: 'uncertain',
    stage: 'captain',
    errorCode: 'CAPTAIN_START_FAILED',
    projectId: 'project-village',
    createdAt: 1_790_000_000_000,
    updatedAt: 1_790_000_001_000,
    ...overrides,
  }
}

function sessionTeamView(projectState = 'running', operation = null, overrides = {}) {
  const project = { ...baseSnapshot().project, state: projectState }
  return sessionView({
    draft: sessionDraft(),
    team: { projectId: 'project-village', snapshot: baseSnapshot({ project, members: [member()], tasks: [task()] }) },
    startOperation: operation,
    ...overrides,
  })
}

test('the client registers the team tab, listens to command/executed and opens only the on-screen session', () => {
  const { moduleExports } = loadBundle()
  const view = fakeTeamContext()
  moduleExports.apply(view.ctx)
  view.flush()
  const tab = view.calls.find(call => call.tab)
  assert.ok(tab, 'team tab type is registered')
  assert.equal(tab.tab.id, 'dsh-autonomous-dev-team/team')
  assert.equal(tab.tab.kind, 'autodev-team')
  assert.equal(tab.tab.keepMounted, true)
  assert.equal(tab.tab.title(), '自主开发团队')
  assert.equal(tab.tab.guide[0].id, 'team')
  assert.equal(typeof tab.tab.guide[0].title, 'function')
  assert.equal(tab.tab.guide[0].title(), '自主开发团队')
  assert.equal(typeof tab.tab.guide[0].description, 'function')
  const body = view.slots.find(entry => entry.options.name === 'sidebar.right.pane.tab')
  assert.ok(body, 'team tab body is registered')
  assert.equal(body.options.key, moduleExports.SESSION_TEAM_TAB_ID)
  assert.equal(typeof body.component, 'function')
  const handler = view.listeners.get('command/executed')
  assert.equal(typeof handler, 'function')
  handler('s1', 'autodev', { kind: 'success' })
  assert.equal(view.calls.filter(call => call.open).length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(view.calls.find(call => call.open).options)), { params: { sessionId: 's1' } })
  view.setMountedSession('s2')
  handler('s1', 'autodev', { kind: 'success' })
  assert.equal(view.calls.filter(call => call.open).length, 1, 'mounted mismatch must not open another session')
  handler('s2', '/autodev', { kind: 'success' })
  handler('s2', 'autodev', { kind: 'error' })
  assert.equal(view.calls.filter(call => call.open).length, 1, 'slash names and failed commands do not open')
  handler('s2', 'autodev', { kind: 'success' })
  assert.equal(view.calls.filter(call => call.open).length, 2)
  assert.deepEqual(JSON.parse(JSON.stringify(view.calls.filter(call => call.open)[1].options)), { params: { sessionId: 's2' } })
})

test('session summary keeps draft summary, missing fields and proposed permissions separate from authorization', () => {
  const { moduleExports } = loadBundle()
  const empty = moduleExports.describeSessionDraftSummary(sessionView(), 'online', false)
  assert.equal(empty.hasDraft, false)
  assert.match(empty.emptyMessage, /对话/u)
  const view = sessionView({ draft: sessionDraft({ missing: ['models', 'capabilities'] }) })
  const summary = moduleExports.describeSessionDraftSummary(view, 'online', false)
  assert.equal(summary.hasDraft, true)
  assert.equal(summary.draft.name, '会话村情')
  assert.equal(summary.draft.goal, '完成会话团队首个需求')
  assert.equal(summary.draft.requirementTitle, '会话需求')
  assert.equal(summary.draft.tasks[0].title, '实现入口')
  assert.match(summary.draft.policyLabel, /adaptive/u)
  assert.match(summary.draft.policyLabel, /工程师上限 4/u)
  assert.match(summary.draft.capabilityLabel, /派工|验证/u)
  assert.equal(/已授权|授权时间/u.test(JSON.stringify(summary.draft)), false, 'proposed permissions are not authorization')
  assert.deepEqual(Array.from(summary.draft.missingLabels), ['模型', '拟申请权限'])
  assert.equal(summary.canStart, false)
  assert.match(summary.startBlockedReason, /模型|权限/u)
  assert.equal(summary.team, null)
  assert.match(summary.draft.versionLabel, /v2/u)
  assert.equal(summary.draft.digest, 'a'.repeat(64))
  assert.match(summary.draft.digestShort, /^aaaaaaaaaaaa/u)
})

test('session start gate requires a complete live draft and exact version fields', () => {
  const { moduleExports } = loadBundle()
  const complete = sessionView({ draft: sessionDraft() })
  assert.equal(moduleExports.describeSessionStartGate(complete, 'online', false).enabled, true)
  for (const bad of [
    { ...complete, session: { ...complete.session, live: false } },
    { ...complete, session: { ...complete.session, workspace: null } },
    { ...complete, session: { ...complete.session, workspaceDrift: true } },
    { ...complete, draft: sessionDraft({ missing: ['models'] }) },
    { ...complete, draft: sessionDraft({ draft: { ...sessionDraft().draft, capabilities: [] } }) },
    { ...complete, startOperation: { state: 'uncertain' } },
    { ...complete, startOperation: { state: 'starting' } },
  ]) {
    assert.equal(moduleExports.describeSessionStartGate(bad, 'online', false).enabled, false, JSON.stringify(bad).slice(0, 200))
  }
  assert.equal(moduleExports.describeSessionStartGate(complete, 'offline', false).enabled, false)
  assert.equal(moduleExports.describeSessionStartGate(complete, 'online', true).enabled, false)
  const teamView = sessionView({ team: { projectId: 'project-village', snapshot: baseSnapshot() } })
  assert.equal(moduleExports.describeSessionStartGate(teamView, 'online', false).enabled, false)
  const uncertain = sessionView({ draft: sessionDraft(), startOperation: { state: 'uncertain', stage: 'settle', errorCode: 'START_UNCERTAIN' } })
  const uncertainSummary = moduleExports.describeSessionDraftSummary(uncertain, 'online', false)
  assert.equal(uncertainSummary.startOperation.stateLabel, '结果不确定')
  assert.equal(uncertainSummary.canStart, false)
  assert.match(uncertainSummary.startBlockedReason, /不确定|核对/u)
})

test('session controller isolates sessions, posts exact start payload and never stops a team on view close', async () => {
  const { moduleExports } = loadBundle()
  const posts = []
  const gets = []
  const view = sessionView({ draft: sessionDraft() })
  const c1 = moduleExports.createSessionTeamController('s1', {
    requestIdFactory: () => 'req-start-1',
    intervalFactory: () => 0,
    clearIntervalImpl: () => {},
    fetchImpl: async (url, options) => {
      if (url.startsWith('/api/autodev/session?sessionId=s1')) { gets.push(url); return { status: 200, ok: true, async json() { return view } } }
      if (url === '/api/autodev/session/start') {
        posts.push(JSON.parse(options.body))
        return { status: 200, ok: true, async json() { return { ok: true, operation: { id: 'op-1', sessionId: 's1', requestId: 'req-start-1', draftRevision: 2, draftDigest: 'a'.repeat(64), state: 'completed', stage: 'settle', errorCode: null, projectId: 'project-village' }, view: { ...view, team: { projectId: 'project-village', snapshot: baseSnapshot({ project: { ...baseSnapshot().project, state: 'running' }, members: [member()], tasks: [task()] }) } } } } }
      }
      throw new Error('unexpected ' + url)
    },
  })
  await c1.refresh()
  assert.equal(c1.getState().view.session.id, 's1')
  assert.equal(c1.getState().connection, 'online')
  const started = await c1.startTeam()
  assert.equal(started.ok, true)
  assert.equal(posts.length, 1)
  assert.deepEqual(Object.keys(posts[0]).sort(), ['capabilities', 'contractVersion', 'draftDigest', 'expectedDraftRevision', 'requestId', 'sessionId'])
  assert.equal(posts[0].sessionId, 's1')
  assert.equal(posts[0].expectedDraftRevision, 2)
  assert.equal(posts[0].draftDigest, 'a'.repeat(64))
  assert.equal(posts[0].requestId, 'req-start-1')
  assert.deepEqual(Array.from(posts[0].capabilities), ['dispatch', 'verification'])
  assert.equal('workspace' in posts[0], false)
  assert.equal(c1.getState().view.team.snapshot.members.length, 1)
  c1.start()
  c1.stop()
  assert.equal(posts.length, 1, 'stopping the view does not submit project.stop')
  assert.ok(gets.length >= 1)

  const s2 = sessionView({ session: { ...view.session, id: 's2' }, draft: sessionDraft({ sessionId: 's2', draft: { ...sessionDraft().draft, name: 'S2' } }) })
  const c2 = moduleExports.createSessionTeamController('s2', {
    intervalFactory: () => 0, clearIntervalImpl: () => {},
    fetchImpl: async () => ({ status: 200, ok: true, async json() { return s2 } }),
  })
  await c2.refresh()
  assert.equal(c1.getState().view.session.id, 's1')
  assert.equal(c2.getState().view.session.id, 's2')
  assert.equal(c2.getState().view.draft.draft.name, 'S2')
})

test('session controller rejects cross-session responses and blocks double or uncertain starts', async () => {
  const { moduleExports } = loadBundle()
  const cross = moduleExports.createSessionTeamController('s1', {
    intervalFactory: () => 0, clearIntervalImpl: () => {},
    fetchImpl: async () => ({ status: 200, ok: true, async json() { return sessionView({ session: { ...sessionView().session, id: 's2' }, draft: sessionDraft({ sessionId: 's2' }) }) } }),
  })
  await cross.refresh()
  assert.equal(cross.getState().view, null)
  assert.equal(cross.getState().error.code, 'SESSION_SESSION_MISMATCH')

  let postCount = 0
  const view = sessionView({ draft: sessionDraft() })
  const c = moduleExports.createSessionTeamController('s1', {
    requestIdFactory: () => 'req-double',
    intervalFactory: () => 0, clearIntervalImpl: () => {},
    fetchImpl: async (url) => {
      if (url.startsWith('/api/autodev/session?')) return { status: 200, ok: true, async json() { return view } }
      postCount += 1
      return { status: 200, ok: true, async json() { return { ok: true, operation: { state: 'completed', stage: 'settle' }, view: { ...view, team: { projectId: 'project-village', snapshot: baseSnapshot() } } } } }
    },
  })
  await c.refresh()
  const first = c.startTeam()
  const second = c.startTeam()
  assert.equal((await second).error.code, 'START_IN_PROGRESS')
  assert.equal((await first).ok, true)
  assert.equal(postCount, 1)

  let uncertainPosts = 0
  const uncertain = moduleExports.createSessionTeamController('s1', {
    intervalFactory: () => 0, clearIntervalImpl: () => {},
    fetchImpl: async (url) => {
      if (url.startsWith('/api/autodev/session?')) return { status: 200, ok: true, async json() { return view } }
      uncertainPosts += 1
      return { status: 409, ok: false, async json() { return { ok: false, error: { code: 'START_UNCERTAIN', message: 'not sure', retryable: false } } } }
    },
  })
  await uncertain.refresh()
  const failed = await uncertain.startTeam()
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'START_UNCERTAIN')
  assert.equal(uncertainPosts, 1, 'uncertain result is not retried')
  assert.equal(uncertain.getState().startError.code, 'START_UNCERTAIN')
})

test('session registry caches one controller per session and release only stops that view', () => {
  const { moduleExports } = loadBundle()
  const registry = moduleExports.createSessionTeamRegistry({
    intervalFactory: () => 0, clearIntervalImpl: () => {},
    fetchImpl: async () => ({ status: 200, ok: true, async json() { return sessionView() } }),
  })
  const first = registry.acquire('s1')
  const same = registry.acquire('s1')
  const other = registry.acquire('s2')
  assert.equal(first, same)
  assert.notEqual(first, other)
  assert.equal(registry.size(), 2)
  registry.release('s1')
  assert.equal(registry.size(), 2, 'one remaining view keeps the shared controller')
  registry.release('s1')
  assert.equal(registry.size(), 1)
  registry.release('s2')
  assert.equal(registry.size(), 0)
})

test('team with a durable start operation keeps stage/error visible and never claims captain success', () => {
  const { moduleExports } = loadBundle()
  const cases = [
    { name: 'uncertain captain', projectState: 'running', operation: startOperationFixture({ state: 'uncertain', stage: 'captain', errorCode: 'CAPTAIN_START_FAILED', projectId: 'project-village' }) },
    { name: 'failed after project', projectState: 'running', operation: startOperationFixture({ state: 'failed', stage: 'project', errorCode: 'START_FAILED', projectId: 'project-village' }) },
    { name: 'starting captain', projectState: 'running', operation: startOperationFixture({ state: 'starting', stage: 'captain', errorCode: null, projectId: 'project-village' }) },
    { name: 'authorized', projectState: 'running', operation: startOperationFixture({ state: 'authorized', stage: 'authorize', errorCode: null, projectId: 'project-village' }) },
    { name: 'project created', projectState: 'running', operation: startOperationFixture({ state: 'project_created', stage: 'project', errorCode: null, projectId: 'project-village' }) },
    { name: 'reserved', projectState: 'running', operation: startOperationFixture({ state: 'reserved', stage: 'reserve', errorCode: null, projectId: null }) },
  ]
  for (const entry of cases) {
    const summary = moduleExports.describeSessionDraftSummary(sessionTeamView(entry.projectState, entry.operation), 'online', false)
    assert.equal(summary.hasTeam, true, entry.name)
    assert.equal(moduleExports.shouldShowStartOperationStatus(summary, null), true, entry.name)
    const truth = moduleExports.describeTeamStartState(summary, null)
    assert.equal(truth.pending, true, entry.name)
    assert.equal(truth.settled, false, entry.name)
    const status = renderComponent(moduleExports.StartOperationStatus, {
      summary, state: { startError: null }, onRefresh() {},
    })
    assert.ok(status.includes(summary.startOperation.stageLabel), `${entry.name}: stage ${status}`)
    if (truth.errorCode) assert.ok(status.includes(truth.errorCode), `${entry.name}: error ${status}`)
    assert.ok(status.includes('刷新服务端状态'), `${entry.name}: real refresh`)
    assert.match(status, /不会自动重试、重复开启或补授权/u)
    assert.doesNotMatch(status, /重试开启|一键重试/u)
    if (entry.name === 'uncertain captain') {
      assert.match(status, /项目与授权已记录/u)
      assert.match(status, /队长启动结果待核对/u)
    }
    if (entry.name === 'failed after project') assert.match(status, /项目已创建；授权或启动阶段失败/u)
    if (entry.name === 'starting captain') assert.match(status, /不能视为已完成/u)
    const header = renderComponent(moduleExports.TeamHeader, {
      summary, sessionId: 's1', state: { connection: 'online', loading: false, startError: null }, onRefresh() {},
    })
    assert.ok(header.includes(truth.teamLabel), `${entry.name}: header ${header}`)
    assert.doesNotMatch(header, /团队已开启/u, `${entry.name}: header must not claim captain success`)
    const project = renderComponent(moduleExports.TeamSummaryHeader, { summary, startError: null })
    assert.ok(project.includes(truth.projectLabel), `${entry.name}: project ${project}`)
    assert.doesNotMatch(project, /运行中/u, `${entry.name}: project label must not imply running`)
  }
})

test('start errors and team-open history remain truthful when the team view is re-fetched', async () => {
  const { moduleExports } = loadBundle()
  const uncertain = sessionTeamView('running', startOperationFixture())
  const paused = sessionTeamView('paused', startOperationFixture({ state: 'completed', stage: 'settle', errorCode: null }))
  const responses = [uncertain, paused]
  const controller = moduleExports.createSessionTeamController('s1', {
    intervalFactory: () => 0, clearIntervalImpl: () => {},
    fetchImpl: async () => ({ status: 200, ok: true, async json() { return responses.shift() } }),
  })
  await controller.refresh()
  const firstSummary = moduleExports.describeSessionDraftSummary(controller.getState().view, 'online', false)
  const firstHeader = renderComponent(moduleExports.TeamHeader, {
    summary: firstSummary, sessionId: 's1', state: controller.getState(), onRefresh() {},
  })
  assert.match(firstHeader, /开启待核对/u)
  assert.doesNotMatch(firstHeader, /团队已开启/u)
  await controller.refresh()
  const secondSummary = moduleExports.describeSessionDraftSummary(controller.getState().view, 'online', false)
  assert.equal(secondSummary.startOperation.state, 'completed')
  assert.equal(secondSummary.team.projectState, 'paused')
  const secondHeader = renderComponent(moduleExports.TeamHeader, {
    summary: secondSummary, sessionId: 's1', state: controller.getState(), onRefresh() {},
  })
  assert.match(secondHeader, /团队已暂停/u)
  assert.doesNotMatch(secondHeader, /团队已开启/u)
  const secondProject = renderComponent(moduleExports.TeamSummaryHeader, { summary: secondSummary, startError: null })
  assert.match(secondProject, /已暂停/u)
  assert.doesNotMatch(secondProject, /运行中/u)
  const secondStatus = renderComponent(moduleExports.StartOperationStatus, {
    summary: secondSummary, state: controller.getState(), onRefresh() {},
  })
  assert.match(secondStatus, /开启已完成/u)
  assert.match(secondStatus, /当前团队状态以上方项目字段为准/u)
})

test('transient start errors keep the persistent status visible without inventing a retry', () => {
  const { moduleExports } = loadBundle()
  const summary = moduleExports.describeSessionDraftSummary(sessionTeamView('running', null), 'online', false)
  assert.equal(moduleExports.shouldShowStartOperationStatus(summary, null), false)
  const noTeamOperation = moduleExports.describeSessionDraftSummary(sessionView({
    startOperation: startOperationFixture({ state: 'reserved', stage: 'reserve', projectId: null }),
  }), 'online', false)
  assert.equal(moduleExports.shouldShowStartOperationStatus(noTeamOperation, null), true, 'durable operation is not gated by !hasTeam')
  const noTeamStatus = renderComponent(moduleExports.StartOperationStatus, {
    summary: noTeamOperation, state: { startError: null }, onRefresh() {},
  })
  assert.match(noTeamStatus, /已预留/u)
  assert.match(noTeamStatus, /刷新服务端状态/u)
  const uncertainError = { code: 'START_UNCERTAIN', message: 'not sure', retryable: false }
  assert.equal(moduleExports.shouldShowStartOperationStatus(summary, uncertainError), true)
  const status = renderComponent(moduleExports.StartOperationStatus, {
    summary, state: { startError: uncertainError }, onRefresh() {},
  })
  assert.match(status, /结果不确定/u)
  assert.match(status, /请求结果不确定/u)
  assert.match(status, /刷新服务端状态/u)
  assert.match(status, /不会自动重试、重复开启或补授权/u)
  assert.doesNotMatch(status, /重试开启|一键重试/u)
  const header = renderComponent(moduleExports.TeamHeader, {
    summary, sessionId: 's1', state: { connection: 'online', loading: false, startError: uncertainError }, onRefresh() {},
  })
  assert.match(header, /开启待核对/u)
  assert.doesNotMatch(header, /团队已开启/u)
  const progress = moduleExports.describeTeamStartState(summary, { code: 'START_IN_PROGRESS' })
  assert.equal(progress.pending, true)
  assert.match(progress.teamLabel, /启动中/u)
})

test('completed start history does not hide paused, resume-required or offline project state', () => {
  const { moduleExports } = loadBundle()
  const completed = startOperationFixture({ state: 'completed', stage: 'settle', errorCode: null })
  for (const projectState of ['paused', 'resume_required']) {
    const summary = moduleExports.describeSessionDraftSummary(sessionTeamView(projectState, completed), 'online', false)
    const truth = moduleExports.describeTeamStartState(summary, null)
    assert.equal(truth.settled, true)
    assert.equal(truth.teamLabel, projectState === 'paused' ? '团队已暂停' : '等待用户继续')
    const header = renderComponent(moduleExports.TeamHeader, {
      summary, sessionId: 's1', state: { connection: 'online', loading: false, startError: null }, onRefresh() {},
    })
    assert.match(header, new RegExp(truth.teamLabel, 'u'))
    assert.doesNotMatch(header, /团队已开启/u)
    const project = renderComponent(moduleExports.TeamSummaryHeader, { summary, startError: null })
    assert.match(project, new RegExp(projectState === 'paused' ? '已暂停' : '等待用户继续', 'u'))
    assert.doesNotMatch(project, /运行中/u)
  }
  const running = moduleExports.describeSessionDraftSummary(sessionTeamView('running', completed), 'online', false)
  const runningHeader = renderComponent(moduleExports.TeamHeader, {
    summary: running, sessionId: 's1', state: { connection: 'online', loading: false, startError: null }, onRefresh() {},
  })
  assert.match(runningHeader, /团队已开启/u)
  const offlineHeader = renderComponent(moduleExports.TeamHeader, {
    summary: running, sessionId: 's1', state: { connection: 'offline', loading: false, startError: null }, onRefresh() {},
  })
  assert.match(offlineHeader, /离线/u)
  assert.match(offlineHeader, /团队状态待确认/u)
  assert.doesNotMatch(offlineHeader, /团队已开启/u)
  const offlineProject = renderComponent(moduleExports.TeamSummaryHeader, {
    summary: running, startError: null, connection: 'offline',
  })
  assert.match(offlineProject, /上次运行中（离线）/u)
})

test('team tab production branch keeps durable start status outside the draft-only summary', () => {
  const source = readFileSync(new URL('src/client/bundle.js', projectRoot), 'utf8')
  const start = source.indexOf('function TeamTabSession')
  const end = source.indexOf('function TeamHeader')
  assert.ok(start >= 0 && end > start)
  const body = source.slice(start, end)
  assert.match(body, /var showStartOperationStatus = shouldShowStartOperationStatus\(summary, state\.startError\)/u)
  assert.match(body, /!draftSummaryVisible/u)
  assert.match(body, /h\(StartOperationStatus, \{ summary: summary, state: state, onRefresh:/u)
})

test('core role avatars are embedded as local PNG data URIs with safe fallback', () => {
  const { moduleExports } = loadBundle()
  assert.deepEqual(Array.from(Object.keys(moduleExports.CHARACTER_AVATARS)).sort(), ['captain', 'critic', 'engineer', 'reviewer'])
  for (const role of ['captain', 'engineer', 'reviewer', 'critic']) {
    const source = moduleExports.CHARACTER_AVATARS[role]
    assert.match(source, /^data:image\/png;base64,/u)
    const bytes = Buffer.from(source.split(',')[1], 'base64')
    assert.deepEqual(Array.from(bytes.subarray(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10], `${role} keeps PNG signature`)
    assert.equal(bytes.length > 10_000, true, `${role} is a real embedded asset`)
  }
  assert.equal(moduleExports.avatarForRole('product'), null, 'prepared roles are not embedded')
  assert.equal(moduleExports.avatarForRole('captain'), moduleExports.CHARACTER_AVATARS.captain)
  assert.match(renderComponent(moduleExports.Avatar, { role: 'unknown', name: '赵六' }), /赵/u)
  const source = readFileSync(new URL('src/client/bundle.js', projectRoot), 'utf8')
  assert.doesNotMatch(source, /autodev-ui-design-v2|characters\/[a-z]+-160\.png/u, 'no runtime static asset path')
})

test('team progress summarizes completed, running, acceptance and decision counts', () => {
  const { moduleExports } = loadBundle()
  const snapshot = baseSnapshot({
    tasks: [
      task({ id: 'task-done-1', state: 'completed' }),
      task({ id: 'task-done-2', state: 'completed' }),
      task({ id: 'task-running', state: 'running' }),
      task({ id: 'task-pending', state: 'pending' }),
    ],
    reviews: [{ id: 'review-1', state: 'draft' }],
    plan: { waiting: ['等待用户确认范围'] },
  })
  const progress = moduleExports.describeTeamProgress(snapshot)
  assert.equal(progress.total, 4)
  assert.equal(progress.completed, 2)
  assert.equal(progress.running, 1)
  assert.equal(progress.pendingReviews, 1)
  assert.equal(progress.pendingDecisions, 1)
  assert.match(progress.summaryLabel, /完成 2/u)
  assert.match(progress.summaryLabel, /进行中 1/u)
  assert.match(progress.summaryLabel, /待验收 1/u)
  assert.match(progress.summaryLabel, /待决定 1/u)
  const html = renderComponent(moduleExports.TeamProgress, { progress })
  assert.match(html, /总体进度/u)
  assert.match(html, /完成 2 · 进行中 1 · 待验收 1 · 待决定 1/u)
  const summary = moduleExports.describeSessionDraftSummary(sessionTeamView('running', null, {
    team: { projectId: 'project-village', snapshot },
  }), 'online', false)
  const projectCard = renderComponent(moduleExports.TeamSummaryHeader, { summary, startError: null })
  assert.match(projectCard, /离线村情项目/u)
  assert.match(projectCard, /2 \/ 4 项任务已完成/u)
  assert.match(projectCard, /总体进度/u)
  assert.match(projectCard, /完成 2 · 进行中 1 · 待验收 1 · 待决定 1/u)
  assert.match(projectCard, /实际成员 0/u)
})

test('workstations render a real captain/member tree, current tasks and member capacity without fixed slots', () => {
  const { moduleExports } = loadBundle()
  const members = [
    member({ id: 'captain', role: 'captain', name: '队长', activity: 'idle' }),
    member({ id: 'eng-1', role: 'engineer', name: '工程师 01', activity: 'running', currentAttemptId: 'attempt-1' }),
    member({ id: 'reviewer-1', role: 'reviewer', name: '独立验收 01', activity: 'idle' }),
  ]
  const snapshot = baseSnapshot({
    members,
    tasks: [task({ id: 'task-a', state: 'running', memberId: 'eng-1', currentAttemptId: 'attempt-1' })],
    attempts: [attempt({ id: 'attempt-1', memberId: 'eng-1', taskId: 'task-a' })],
  })
  const html = renderComponent(moduleExports.StationsView, { snapshot })
  assert.match(html, /队长与成员/u)
  assert.match(html, /实际成员 3 · 按需增减/u)
  assert.match(html, /队长/u)
  assert.match(html, /工程师 01/u)
  assert.match(html, /独立验收 01/u)
  assert.match(html, /当前任务/u)
  assert.match(html, /magpie · deepseek-v4\.1-flash · high/u)
  assert.doesNotMatch(html, /工程师 02|固定四人/u)
})

test('empty reasoning effort is shown as model default, never null or an empty string', () => {
  const { moduleExports } = loadBundle()
  for (const reasoningEffort of [null, '', undefined]) {
    const description = moduleExports.describeMember(member({
      modelRoute: { provider: 'magpie', model: 'deepseek-v4.1-flash', reasoningEffort },
    }), { snapshot: baseSnapshot(), attempts: [] })
    assert.match(description.modelLabel, /magpie · deepseek-v4\.1-flash · 模型默认推理/u)
    assert.doesNotMatch(description.modelLabel, /null|undefined| · $/u)
  }
  const baseDraft = sessionDraft()
  const draft = {
    ...baseDraft,
    draft: {
      ...baseDraft.draft,
      models: {
        default: { provider: 'magpie', model: 'deepseek-v4.1-flash', reasoningEffort: null },
        roles: { captain: { provider: 'magpie', model: 'deepseek-v4.1-flash', reasoningEffort: null } },
      },
    },
  }
  const summary = moduleExports.describeSessionDraftSummary(sessionView({ draft }), 'online', false)
  assert.match(summary.draft.defaultModel, /模型默认推理/u)
  assert.match(summary.draft.roleRoutes.find(route => route.role === 'captain').route, /模型默认推理/u)
  assert.doesNotMatch(summary.draft.defaultModel, /null|undefined| · $/u)
})

function teamPanelProps(view, initialTab) {
  const { moduleExports } = loadBundle()
  return {
    sessionId: 's1',
    state: { view, connection: 'online', stale: false, startError: null, loading: false, error: null },
    summary: moduleExports.describeSessionDraftSummary(view, 'online', false),
    snapshot: view.team ? view.team.snapshot : null,
    notice: null,
    setNotice() {},
    onStart() {},
    onAction() {},
    onRefresh() {},
    initialTab,
  }
}

test('team tab keeps navigation first, completed start history out of first screen and controls in decisions', () => {
  const { moduleExports } = loadBundle()
  const completed = startOperationFixture({ state: 'completed', stage: 'settle', errorCode: null })
  const view = sessionTeamView('running', completed)
  const base = teamPanelProps(view, 'stations')
  const stations = renderComponent(moduleExports.TeamPanelView, base)
  assert.match(stations, /工位/u)
  assert.match(stations, /任务/u)
  assert.match(stations, /计划/u)
  assert.match(stations, /证据/u)
  assert.match(stations, /决定/u)
  assert.match(stations, /总体进度/u)
  assert.match(stations, /队长与成员/u)
  assert.doesNotMatch(stations, /开启记录|团队控制|开启操作/u)
  assert.ok(stations.indexOf('工位') < stations.indexOf('总体进度'), 'tabs precede project content')
  const compact = findElements(renderElement(moduleExports.TeamPanelView, base), node =>
    node.props && node.props.className === 'autodev-project-card autodev-project-card--compact'
  )
  assert.equal(compact.length, 1, 'project card uses the compact station treatment')
  const tasks = renderComponent(moduleExports.TeamPanelView, { ...base, initialTab: 'tasks' })
  assert.match(tasks, /任务/u)
  assert.doesNotMatch(tasks, /总体进度|队长与成员|团队控制|开启记录|开启操作/u)
  const decisions = renderComponent(moduleExports.TeamPanelView, { ...base, initialTab: 'decisions' })
  assert.match(decisions, /团队控制/u)
  assert.match(decisions, /停止团队/u)
  assert.match(decisions, /开启记录/u)
  assert.match(decisions, /不可用原因（/u)
  assert.doesNotMatch(decisions, /不可用原因：/u)
  const history = findElements(renderElement(moduleExports.TeamPanelView, { ...base, initialTab: 'decisions' }), node =>
    node.type === 'details' && node.props && node.props.className === 'autodev-item autodev-start-history'
  )
  assert.equal(history.length, 1, 'completed start operation is a folded history row')
  assert.equal(history[0].props.open, undefined, 'history is collapsed by default')
  assert.doesNotMatch(decisions, /总体进度|队长与成员/u)
})

test('active start uncertainty stays prominent in every tab while completed history is folded in decisions', () => {
  const { moduleExports } = loadBundle()
  const uncertainView = sessionTeamView('running', startOperationFixture())
  for (const tab of ['stations', 'tasks', 'plan', 'artifacts', 'decisions']) {
    const uncertain = teamPanelProps(uncertainView, tab)
    const uncertainHtml = renderComponent(moduleExports.TeamPanelView, uncertain)
    assert.match(uncertainHtml, /开启操作/u, tab)
    assert.match(uncertainHtml, /结果不确定/u, tab)
    assert.match(uncertainHtml, /刷新服务端状态/u, tab)
    assert.doesNotMatch(uncertainHtml, /开启记录/u, tab)
  }
  const completedView = sessionTeamView('running', startOperationFixture({ state: 'completed', stage: 'settle', errorCode: null }))
  const completed = teamPanelProps(completedView, 'tasks')
  assert.doesNotMatch(renderComponent(moduleExports.TeamPanelView, completed), /开启操作|开启记录/u)
})

test('zero-task single-captain state is honest and has no invented plan or progress', () => {
  const { moduleExports } = loadBundle()
  const snapshot = baseSnapshot({
    tasks: [],
    members: [member({ id: 'captain', role: 'captain', name: '队长', activity: 'idle' })],
    plan: null,
  })
  const view = sessionTeamView('running', null, { team: { projectId: 'project-village', snapshot } })
  const html = renderComponent(moduleExports.TeamPanelView, teamPanelProps(view, 'stations'))
  assert.match(html, /暂无已登记任务/u)
  assert.match(html, /实际成员 1 · 按需增减/u)
  assert.match(html, /队长计划/u)
  assert.match(html, /暂无/u)
  assert.doesNotMatch(html, /正在规划|工程师 01|固定四人/u)
  const taskHtml = renderComponent(moduleExports.TeamPanelView, teamPanelProps(view, 'tasks'))
  assert.match(taskHtml, /暂无已登记任务/u)
  assert.doesNotMatch(taskHtml, /正在规划|总体进度|队长与成员/u)
})

test('legacy global tabs are reduced to read-only overview and the session tab starts no fixed four-member roster', () => {
  const { moduleExports } = loadBundle()
  assert.equal(moduleExports.LEGACY_TABS.some(tab => tab.id === 'setup'), false)
  assert.equal(moduleExports.SESSION_TEAM_TABS.some(tab => tab.id === 'setup'), false)
  const view = sessionView({ team: { projectId: 'project-village', snapshot: baseSnapshot({ members: [member()], tasks: [task()] }) } })
  const summary = moduleExports.describeSessionDraftSummary(view, 'online', false)
  assert.equal(summary.hasTeam, true)
  assert.equal(summary.team.memberCount, 1)
  assert.equal(summary.team.memberNames[0], member().id)
  assert.equal(summary.team.taskCount, 1)
})

test('header keeps identity, connection and refresh primary while diagnostics are folded', () => {
  const { moduleExports } = loadBundle()
  const state = {
    snapshot: baseSnapshot(),
    projects: [],
    connection: 'online',
    stale: false,
    lastUpdatedAt: 1_790_000_100_000,
    loading: false,
    host: baseSnapshot().host,
  }
  const header = moduleExports.describeHeader(state)
  assert.equal(header.primary.title, '自主开发团队')
  assert.equal(header.primary.projectLabel, '离线村情项目')
  assert.match(header.primary.connectionLabel, /已连接/u)
  assert.match(header.primary.runtimeLabel, /未启动|运行/u)
  assert.equal(header.primary.contractVersion, undefined, 'protocol is not primary copy')
  assert.equal(header.primary.revision, undefined, 'revision is not primary copy')
  assert.equal(header.diagnostics.contractVersion, 1)
  assert.equal(header.diagnostics.revision, 7)
  assert.match(header.diagnostics.hostVersion, /0\.2\.2-rc\./u)
  assert.match(header.diagnostics.updatedLabel, /\d/u)
  assert.ok(header.diagnostics.capabilities.length > 0)
  assert.equal(/契约|revision|协议/u.test(JSON.stringify(header.primary)), false)

  assert.match(moduleExports.describeHeader({ ...state, connection: 'unknown' }).primary.connectionLabel, /未知/u)
  assert.match(moduleExports.describeHeader({ ...state, connection: 'offline' }).primary.connectionLabel, /离线/u)
  const unknown = moduleExports.describeHeader({
    ...state,
    snapshot: baseSnapshot({ host: { ...baseSnapshot().host, capabilities: { memberLifecycle: 'unverified' } } }),
  })
  assert.match(unknown.primary.capabilityLabel, /未核实/u)
  const offlineRunning = moduleExports.describeHeader({
    ...state,
    snapshot: baseSnapshot({ project: { ...baseSnapshot().project, state: 'running' }, host: { ...baseSnapshot().host, state: 'offline' } }),
  })
  assert.match(offlineRunning.primary.runtimeLabel, /未知|离线/u)
})

test('onboarding steps derive from real project, model and authorization state', () => {
  const { moduleExports } = loadBundle()
  const empty = moduleExports.buildOnboardingSteps(null, null)
  assert.deepEqual(Array.from(empty, step => step.status), ['current', 'pending', 'pending'])
  assert.match(empty[0].label, /创建项目/u)

  const ready = { ...baseSnapshot().project, state: 'ready', authorization: { capabilities: [], sourceRef: null, authorizedAt: null }, settings: settingsFixture() }
  const noSetup = moduleExports.describeProjectSetup(ready, baseSnapshot().host)
  const unconfigured = moduleExports.buildOnboardingSteps(ready, noSetup)
  assert.deepEqual(Array.from(unconfigured, step => step.status), ['done', 'current', 'pending'])
  assert.ok(unconfigured.every(step => step.label.length > 0 && step.detail.length > 0))

  const configuredProject = {
    ...ready,
    authorization: { capabilities: ['dispatch'], sourceRef: { kind: 'user_command', id: 'u' }, authorizedAt: 1 },
    settings: settingsFixture({ defaultModel: { provider: 'p', model: 'm', reasoningEffort: 'high' } }),
  }
  const configured = moduleExports.describeProjectSetup(configuredProject, baseSnapshot().host)
  const readySteps = moduleExports.buildOnboardingSteps(configuredProject, configured)
  assert.deepEqual(Array.from(readySteps, step => step.status), ['done', 'done', 'current'])

  const running = moduleExports.buildOnboardingSteps({ ...configuredProject, state: 'running' }, configured)
  assert.deepEqual(Array.from(running, step => step.status), ['done', 'done', 'done'])
  const offlineSetup = moduleExports.describeProjectSetup(configuredProject, { ...baseSnapshot().host, state: 'offline' })
  const offlineRunning = moduleExports.buildOnboardingSteps({ ...configuredProject, state: 'running' }, offlineSetup)
  assert.match(offlineRunning[2].detail, /启动记录|未确认|离线/u)
})

test('advanced project id is generated, folded, and revealed with a field error', () => {
  const { moduleExports } = loadBundle()
  assert.equal(moduleExports.shouldRevealAdvanced([{ path: 'id', message: 'bad' }]), true)
  assert.equal(moduleExports.shouldRevealAdvanced([{ path: 'name', message: 'bad' }]), false)
  assert.equal(moduleExports.shouldRevealAdvanced([]), false)
  const generated = moduleExports.createUuid()
  assert.match(generated, /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u)
  const source = readFileSync(new URL('src/client/bundle.js', projectRoot), 'utf8')
  const pickerStart = source.indexOf('function ProjectPicker')
  const pickerEnd = source.indexOf('function StationCard')
  assert.ok(pickerStart >= 0 && pickerEnd > pickerStart)
  const pickerSource = source.slice(pickerStart, pickerEnd)
  const order = ["'项目名称'", "'项目文件夹'", "'项目目标'"].map(label => pickerSource.indexOf(label))
  assert.ok(order[0] >= 0 && order[0] < order[1] && order[1] < order[2], 'create fields are name, workspace, goal')
  assert.match(source, /className: 'autodev-advanced',\s*\n\s*open: advancedOpen/u)
  assert.match(source, /setAdvancedOpen\(true\)/u)
  assert.match(source, /idRef\.current/u)
  assert.match(source, /target\.focus\(\)/u)
  assert.equal(source.includes("className: 'autodev-advanced', open: true"), false)
  assert.equal(source.includes("className: 'autodev-diagnostics', open: true"), false)
})

test('primary copy avoids implementation terms while exact codes stay in errors', () => {
  const { moduleExports } = loadBundle()
  const workspace = moduleExports.describeActionError({ code: 'WORKSPACE_MISMATCH', message: 'server detail' })
  assert.match(workspace.text, /工作区|文件夹/u)
  assert.equal(/realpath|owner|contract|revision/iu.test(workspace.text), false)
  const setup = moduleExports.describeProjectSetup(
    { ...baseSnapshot().project, state: 'ready', authorization: { capabilities: [], sourceRef: null, authorizedAt: null }, settings: settingsFixture() },
    baseSnapshot().host,
  )
  assert.equal(/MODEL_UNAVAILABLE|realpath|owner|contract/iu.test(setup.issues.join(' ')), false)
  const source = readFileSync(new URL('src/client/bundle.js', projectRoot), 'utf8')
  assert.equal(source.includes('真实 owner'), false)
  assert.equal(source.includes('realpath 校验'), false)
})

test('project list view and snapshot validation reject incompatible contract versions', async () => {
  const { moduleExports } = loadBundle()
  assert.throws(() => moduleExports.assertSnapshot({ contractVersion: 2 }), /contractVersion|契约/)
  assert.throws(() => moduleExports.assertSnapshot({ contractVersion: 1 }), /project|revision/)
  assert.doesNotThrow(() => moduleExports.assertSnapshot(baseSnapshot()))

  const fetchImpl = async () => ({ status: 200, ok: true, async json() { return { contractVersion: 1, projects: [{ id: 'p1', name: '项目', state: 'ready' }], host: { state: 'unknown', version: null, capabilities: {}, observedAt: null, diagnostics: [] } } } })
  const controller = moduleExports.createController({ fetchImpl, intervalFactory: () => 0 })
  await controller.refresh()
  const state = controller.getState()
  assert.equal(state.projects.length, 1)
  assert.equal(state.snapshot, null)
  assert.equal(state.connection, 'online')
  assert.equal(state.host.state, 'unknown', 'the project list keeps the host snapshot for an honest header')
  assert.equal(moduleExports.describeHost({ state: 'unknown' }).stateLabel, '状态未知')
})
