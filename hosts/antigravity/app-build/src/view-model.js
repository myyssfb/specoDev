export const TABS = Object.freeze([
  { id: 'station', label: '工位' },
  { id: 'tasks', label: '任务' },
  { id: 'plan', label: '计划' },
  { id: 'evidence', label: '证据' },
  { id: 'decisions', label: '决定' },
])

export const CORE_ROLE_META = Object.freeze({
  captain: { label: '队长', badge: '只读协调', color: '#E8A33D', tint: '#FFF3E0', scopeHint: '只读规划与协调（禁止写改文件与执行命令）' },
  engineer: { label: '工程师', badge: '范围实现', color: '#2DC383', tint: '#E9F9F0', scopeHint: '须先提交 task.restate，仅可在 task.inScope 范围内修改代码' },
  reviewer: { label: '独立验收', badge: '独立核验', color: '#B072E8', tint: '#F4EBFD', scopeHint: '只读审阅改动与主机实证收据，独立给出验收结论' },
  critic: { label: 'Critic', badge: '深度质疑', color: '#D9A22B', tint: '#FDF4E0', scopeHint: '只读深度复核高风险/争议项并提交 agree 或 challenge' },
})

export const PROJECT_STATE_LABELS = Object.freeze({
  ready: { text: '就绪', tone: 'accent' },
  running: { text: '运行中', tone: 'ok' },
  pausing: { text: '暂停中', tone: 'warn' },
  paused: { text: '已暂停', tone: 'warn' },
  stopping: { text: '停止中', tone: 'warn' },
  stopped: { text: '已停止', tone: 'danger' },
  resume_required: { text: '需人工继续', tone: 'warn' },
  blocked: { text: '已阻塞', tone: 'danger' },
})

export const TASK_STATE_LABELS = Object.freeze({
  pending: { text: '待处理', tone: '' },
  dispatching: { text: '派发中', tone: 'accent' },
  dispatched: { text: '已派发', tone: 'accent' },
  running: { text: '执行中', tone: 'accent' },
  recovery_pending: { text: '待恢复核对', tone: 'warn' },
  completed: { text: '已完成', tone: 'ok' },
  done: { text: '已完成', tone: 'ok' },
  accepted: { text: '已验收', tone: 'ok' },
  failed: { text: '失败', tone: 'danger' },
  blocked: { text: '已阻塞', tone: 'danger' },
  cancelled: { text: '已取消', tone: '' },
})

export const TASK_KIND_LABELS = Object.freeze({
  work: '开发',
  implementation: '实现',
  verification: '验证',
  review: '独立验收',
  critic: '质疑复核',
  repair: '返修',
  integration: '集成',
})

export const TASK_KIND_ICONS = Object.freeze({
  work: '◆',
  implementation: '⚙',
  verification: '✓',
  review: '◎',
  critic: '⚖',
  repair: '↺',
  integration: '⇶',
})

export function resolveTaskExecutorId(task, attempts = []) {
  if (!task) return null
  if (task.memberId) return task.memberId
  if (!Array.isArray(attempts) || attempts.length === 0) return null
  let latest = null
  for (const att of attempts) {
    if (att?.taskId !== task.id || !att.memberId) continue
    if (!latest || (att.startedAt ?? 0) >= (latest.startedAt ?? 0)) {
      latest = att
    }
  }
  return latest?.memberId ?? null
}

export function resolveRequirementDisplayState(requirement, tasks = [], reviews = []) {
  if (!requirement) return { text: '未知', tone: '' }
  if (requirement.state === 'completed') return { text: '✓ 已完成', tone: 'ok' }
  if (requirement.accepted === true) return { text: '✓ 已验收', tone: 'ok' }
  if (requirement.state === 'blocked') return { text: '已阻塞', tone: 'danger' }
  if (requirement.state === 'awaiting_merge') return { text: '待合并', tone: 'accent' }
  if (requirement.state === 'active') return { text: '进行中', tone: 'accent' }
  return { text: requirement.state || '待处理', tone: '' }
}

export const PLAN_STEP_LABELS = Object.freeze({
  planned: { text: '待开始', tone: '', symbol: '○' },
  ready: { text: '就绪', tone: 'accent', symbol: '●' },
  dispatched: { text: '进行中', tone: 'accent', symbol: '●' },
  completed: { text: '已完成', tone: 'ok', symbol: '✓' },
  blocked: { text: '阻塞', tone: 'warn', symbol: '!' },
})

export const CAPABILITY_LABELS = Object.freeze({
  dispatch: '团队调度',
  workspace_write: '范围写改',
  verification: '冻结命令验证',
  github_repository: '建立 GitHub 仓库',
  github_push: '推送工作分支',
  github_pr: '创建 PR',
  github_feedback_read: '读取 PR 反馈',
})

export function canPauseProject(state) {
  return state === 'running'
}

export function canStopProject(state) {
  return ['running', 'pausing', 'paused', 'resume_required', 'blocked', 'stopping'].includes(state)
}

function unsettledAttempts(attempts = []) {
  return attempts.filter(a => a.quiescentAt == null)
}

function unsettledAttemptsForProject(snapshot) {
  const state = snapshot?.project?.state
  const all = snapshot?.attempts ?? []
  if (['paused', 'pausing', 'stopped', 'stopping', 'resume_required'].includes(state)) {
    return unsettledAttempts(all)
  }
  if (state === 'running') {
    const retiringIds = new Set(
      (snapshot?.members ?? [])
        .filter((m) => m.retireState === 'pending' && m.currentAttemptId)
        .map((m) => m.currentAttemptId),
    )
    return all.filter((a) => (
      a.quiescentAt == null
      && (a.state === 'stopping' || ['completed', 'failed'].includes(a.state) || retiringIds.has(a.id))
    ))
  }
  return []
}

export function listUnsettledAttempts(snapshot) {
  if (!snapshot) return []
  const waiting = unsettledAttemptsForProject(snapshot)
  if (waiting.length === 0) return []
  const { taskShortById, memberLabelById } = buildShortLabelMaps(snapshot)
  return waiting.map((a) => {
    const task = (snapshot.tasks ?? []).find((t) => t.id === a.taskId)
    return {
      attemptId: a.id,
      taskId: a.taskId,
      shortTaskId: taskShortById.get(a.taskId) ?? a.taskId,
      taskTitle: task?.title ?? a.taskId,
      memberId: a.memberId,
      memberLabel: memberLabelById.get(a.memberId) ?? a.memberId,
      generation: a.generation,
      state: a.state,
    }
  })
}

export function canResumeProject(state, attempts = []) {
  return ['paused', 'stopped', 'resume_required'].includes(state) && unsettledAttempts(attempts).length === 0
}

function recoveryWarning(snapshot) {
  const waiting = unsettledAttemptsForProject(snapshot)
  if (!waiting.length) return ''
  const names = waiting.slice(0, 3).map(a => {
    const title = snapshot.tasks?.find(t => t.id === a.taskId)?.title ?? a.taskId
    return `${title}（第 ${a.generation} 次执行）`
  })
  if (snapshot?.project?.state === 'running') {
    return `有 ${waiting.length} 次改派或退役中的旧执行尚未确认退出，包括${names.join('、')}。`
  }
  return `宿主尚未确认 ${waiting.length} 次执行已结束，包括${names.join('、')}。确认前无法继续或释放工作区。`
}

export function workspaceDisplayName(workspace) {
  if (typeof workspace !== 'string' || workspace.trim().length === 0) return '等待宿主工作区'
  const parts = workspace.replaceAll('\\', '/').replace(/\/+$/u, '').split('/')
  return parts[parts.length - 1] || workspace
}

export function toWorkspaceFileUri(workspace, relPath) {
  if (typeof workspace !== 'string' || workspace.trim().length === 0) return null
  const cleanWs = workspace.trim().replaceAll('\\', '/').replace(/\/+$/u, '')
  const cleanRel = typeof relPath === 'string' ? relPath.trim().replaceAll('\\', '/').replace(/^\/+/u, '') : ''
  const full = cleanRel ? `${cleanWs}/${cleanRel}` : cleanWs
  if (/^[A-Za-z]:\//u.test(full)) {
    return `file:///${encodeURI(full)}`
  }
  return `file://${encodeURI(full.startsWith('/') ? full : `/${full}`)}`
}

export function buildShortLabelMaps(snapshot) {
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : []
  const members = Array.isArray(snapshot?.members) ? snapshot.members : []
  const taskShortById = new Map()
  tasks.forEach((t, idx) => {
    taskShortById.set(t.id, `T${idx + 1}`)
  })
  const memberLabelById = new Map()
  const roleCounters = { captain: 0, engineer: 0, reviewer: 0, critic: 0 }
  for (const m of members) {
    const meta = CORE_ROLE_META[m.role] ?? { label: m.role }
    if (m.role === 'captain') {
      memberLabelById.set(m.id, meta.label)
    } else {
      roleCounters[m.role] = (roleCounters[m.role] ?? 0) + 1
      memberLabelById.set(m.id, `${meta.label} #${roleCounters[m.role]}`)
    }
  }
  return { taskShortById, memberLabelById }
}

export function humanizeStepText(text, taskShortById) {
  let out = String(text ?? '')
  if (taskShortById instanceof Map) {
    for (const [id, shortId] of taskShortById.entries()) {
      if (id.length >= 6 && out.includes(id)) {
        out = out.replaceAll(id, shortId)
      }
    }
  }
  // Clean raw evidence UUID prefixes in plan step notes for readability
  out = out.replace(/\bev-[0-9a-f]{8}-[0-9a-f-]{27}\b/giu, '主机验证收据')
  return out
}

export function describeStartOperation(op) {
  if (!op) return null
  if (op.state === 'completed') {
    return {
      kind: 'completed',
      tone: 'ok',
      text: `团队已开启（操作 ${op.id}）`,
      active: false,
      stages: [
        { label: '创建项目账本', status: '已确认', tone: 'ok' },
        { label: '记录用户授权', status: '已确认', tone: 'ok' },
        { label: '独立队长首调绑定', status: '已确认', tone: 'ok' },
      ],
    }
  }
  if (op.state === 'uncertain') {
    return {
      kind: 'uncertain',
      tone: 'warn',
      text: `已记录项目与授权，但独立队长激活结果不明（${op.errorCode || 'CAPTAIN_START_FAILED'}），请勿重复点击开启。`,
      active: true,
      stages: [
        { label: '创建项目账本', status: '已确认', tone: 'ok' },
        { label: '记录用户授权', status: '已确认', tone: 'ok' },
        { label: '独立队长首调绑定', status: '待核对', tone: 'warn' },
      ],
    }
  }
  if (op.state === 'failed') {
    return {
      kind: 'failed',
      tone: 'danger',
      text: `团队开启失败（${op.errorCode || 'START_FAILED'}），未启动执行。`,
      active: true,
      stages: [
        { label: '创建项目账本', status: op.stage === 'project' ? '失败' : '未完成', tone: 'danger' },
        { label: '记录用户授权', status: '未执行', tone: '' },
        { label: '独立队长首调绑定', status: '未启动', tone: '' },
      ],
    }
  }
  const projectOk = ['project_created', 'authorized', 'starting'].includes(op.state)
  const authOk = ['authorized', 'starting'].includes(op.state)
  return {
    kind: 'starting',
    tone: 'info',
    text: `正在开启独立队长（阶段: ${op.stage || op.state}）…`,
    active: true,
    stages: [
      { label: '创建项目账本', status: projectOk ? '已确认' : '进行中', tone: projectOk ? 'ok' : 'accent' },
      { label: '记录用户授权', status: authOk ? '已确认' : '等待中', tone: authOk ? 'ok' : '' },
      { label: '独立队长首调绑定', status: '等待首调', tone: 'accent' },
    ],
  }
}

export function buildTaskSegments(tasks) {
  const list = Array.isArray(tasks) ? tasks : []
  if (list.length === 0) return { total: 0, done: 0, active: 0, blocked: 0, pending: 0, capsules: [] }
  let done = 0
  let active = 0
  let blocked = 0
  let pending = 0
  for (const t of list) {
    if (['done', 'accepted', 'completed'].includes(t.state)) done += 1
    else if (['running', 'dispatched', 'dispatching'].includes(t.state)) active += 1
    else if (['blocked', 'failed', 'recovery_pending'].includes(t.state)) blocked += 1
    else pending += 1
  }
  const capCount = Math.min(list.length, 12)
  const scale = capCount / list.length
  const dCaps = Math.round(done * scale)
  const aCaps = Math.min(capCount - dCaps, Math.round(active * scale))
  const bCaps = Math.min(capCount - dCaps - aCaps, Math.round(blocked * scale))
  const pCaps = Math.max(0, capCount - dCaps - aCaps - bCaps)
  const capsules = [
    ...Array(dCaps).fill('done'),
    ...Array(aCaps).fill('active'),
    ...Array(bCaps).fill('blocked'),
    ...Array(pCaps).fill('pending'),
  ]
  return { total: list.length, done, active, blocked, pending, capsules }
}

export function filterTasks(tasks, filter) {
  const list = Array.isArray(tasks) ? tasks : []
  if (filter === 'active') return list.filter((t) => ['running', 'dispatched', 'dispatching'].includes(t.state))
  if (filter === 'pending') return list.filter((t) => ['pending', 'awaiting_review', 'needs_revision'].includes(t.state))
  if (filter === 'blocked') return list.filter((t) => ['blocked', 'failed', 'recovery_pending'].includes(t.state))
  if (filter === 'done') return list.filter((t) => ['done', 'accepted', 'completed'].includes(t.state))
  return list
}

export function truncateDisplayWidth(text, maxUnits = 28) {
  const str = String(text ?? '')
  let units = 0
  let out = ''
  for (const ch of str) {
    const w = ch.charCodeAt(0) > 0x2e7f ? 2 : 1
    if (units + w > maxUnits) return `${out}…`
    out += ch
    units += w
  }
  return out
}

/**
 * Transitive reduction on a DAG: if `to` depends on `from`, and another direct
 * dependency `mid` of `to` already transitively reaches `from`, drop `from -> to`
 * so long vertical lines never cut behind intermediate task cards.
 */
export function reduceTransitiveEdges(tasks) {
  const list = Array.isArray(tasks) ? tasks : []
  const byId = new Map(list.map((t) => [t.id, t]))
  const ancestorsMemo = new Map()

  function ancestorsOf(id, visiting = new Set()) {
    if (ancestorsMemo.has(id)) return ancestorsMemo.get(id)
    const set = new Set()
    if (visiting.has(id)) return set
    visiting.add(id)
    const t = byId.get(id)
    for (const dep of t?.dependencies ?? []) {
      if (!byId.has(dep)) continue
      set.add(dep)
      for (const grand of ancestorsOf(dep, visiting)) {
        set.add(grand)
      }
    }
    visiting.delete(id)
    ancestorsMemo.set(id, set)
    return set
  }

  const reduced = []
  for (const task of list) {
    const direct = (task.dependencies ?? []).filter((d) => byId.has(d))
    for (const dep of direct) {
      const redundant = direct.some((other) => other !== dep && ancestorsOf(other).has(dep))
      if (!redundant) {
        reduced.push({ fromId: dep, toId: task.id })
      }
    }
  }
  return reduced
}

/** Collect upstream and downstream connected task IDs for interactive DAG focus highlighting. */
export function relatedTaskIds(taskId, tasks) {
  const list = Array.isArray(tasks) ? tasks : []
  const byId = new Map(list.map((t) => [t.id, t]))
  if (!byId.has(taskId)) return new Set()
  const dependents = new Map()
  for (const t of list) {
    for (const dep of t.dependencies ?? []) {
      if (!byId.has(dep)) continue
      if (!dependents.has(dep)) dependents.set(dep, [])
      dependents.get(dep).push(t.id)
    }
  }
  const related = new Set()
  const upSeen = new Set()
  const downSeen = new Set()
  function visitUp(id) {
    if (upSeen.has(id)) return
    upSeen.add(id)
    related.add(id)
    for (const dep of byId.get(id)?.dependencies ?? []) {
      if (byId.has(dep)) visitUp(dep)
    }
  }
  function visitDown(id) {
    if (downSeen.has(id)) return
    downSeen.add(id)
    related.add(id)
    for (const child of dependents.get(id) ?? []) visitDown(child)
  }
  visitUp(taskId)
  visitDown(taskId)
  return related
}

export function buildTaskDagLayout(tasks, labelMaps = null, attempts = []) {
  const list = Array.isArray(tasks) ? tasks : []
  if (list.length === 0) return { nodes: [], edges: [], width: 320, height: 100, hasDependencies: false }
  const byId = new Map(list.map((t) => [t.id, t]))
  const shortMap = labelMaps?.taskShortById ?? new Map(list.map((t, i) => [t.id, `T${i + 1}`]))
  const memberMap = labelMaps?.memberLabelById ?? new Map()
  const depthMemo = new Map()

  function depthOf(id, visiting = new Set()) {
    if (depthMemo.has(id)) return depthMemo.get(id)
    if (visiting.has(id)) return 0
    visiting.add(id)
    const t = byId.get(id)
    const deps = Array.isArray(t?.dependencies) ? t.dependencies.filter((d) => byId.has(d)) : []
    const d = deps.length === 0 ? 0 : Math.max(...deps.map((dep) => depthOf(dep, visiting) + 1))
    visiting.delete(id)
    depthMemo.set(id, d)
    return d
  }

  const columns = new Map()
  let hasDependencies = false
  for (const t of list) {
    if (Array.isArray(t.dependencies) && t.dependencies.some((d) => byId.has(d))) hasDependencies = true
    const col = depthOf(t.id)
    if (!columns.has(col)) columns.set(col, [])
    columns.get(col).push(t)
  }

  const sortedCols = [...columns.keys()].sort((a, b) => a - b)
  const padX = 10
  const padY = 10
  const nodeW = hasDependencies ? 168 : 316
  const nodeH = 74
  const gapX = 32
  const gapY = 12
  const maxRows = Math.max(1, ...sortedCols.map((c) => columns.get(c).length))
  const width = padX * 2 + sortedCols.length * nodeW + Math.max(0, sortedCols.length - 1) * gapX
  const height = padY * 2 + maxRows * nodeH + Math.max(0, maxRows - 1) * gapY

  const nodes = []
  const posById = new Map()
  sortedCols.forEach((colKey, colIdx) => {
    const items = columns.get(colKey)
    const x = padX + colIdx * (nodeW + gapX)
    items.forEach((task, rowIdx) => {
      const y = padY + rowIdx * (nodeH + gapY)
      const execId = resolveTaskExecutorId(task, attempts)
      const memberLabel = execId ? (memberMap.get(execId) ?? '已指派') : '待派发'
      const node = {
        id: task.id,
        shortId: shortMap.get(task.id) ?? task.id,
        memberLabel,
        executorId: execId,
        task,
        x,
        y,
        w: nodeW,
        h: nodeH,
        level: colKey,
      }
      nodes.push(node)
      posById.set(task.id, node)
    })
  })

  const minimalEdges = reduceTransitiveEdges(list)
  const edges = []
  for (const { fromId, toId } of minimalEdges) {
    const from = posById.get(fromId)
    const to = posById.get(toId)
    if (!from || !to) continue
    const x1 = from.x + from.w
    const y1 = from.y + from.h / 2
    const x2 = to.x
    const y2 = to.y + to.h / 2
    const ctrl = Math.max(14, Math.min(24, Math.abs(x2 - x1) * 0.45))
    edges.push({
      id: `${from.id}->${to.id}`,
      fromId,
      toId,
      x1,
      y1,
      x2,
      y2,
      path: `M ${x1} ${y1} C ${x1 + ctrl} ${y1}, ${x2 - ctrl} ${y2}, ${x2} ${y2}`,
    })
  }

  return { nodes, edges, width, height, hasDependencies }
}

/**
 * SDD (Spec-Driven Development) Traceability Builder:
 * Maps each Requirement's Acceptance Criteria original text -> matching tasks,
 * touched files, host-verified command receipts + bounded outputs, and independent review sign-off.
 */
export function buildSddTraceability(snapshot, evidenceOutputs = {}) {
  const requirements = Array.isArray(snapshot?.requirements) ? snapshot.requirements : []
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : []
  const evidence = Array.isArray(snapshot?.evidence) ? snapshot.evidence : []
  const reviews = Array.isArray(snapshot?.reviews) ? snapshot.reviews : []
  const { taskShortById } = buildShortLabelMaps(snapshot)

  const evidenceById = new Map(evidence.map((e) => [e.id, e]))
  const evidenceByTaskId = new Map()
  for (const ev of evidence) {
    if (!evidenceByTaskId.has(ev.taskId)) evidenceByTaskId.set(ev.taskId, [])
    evidenceByTaskId.get(ev.taskId).push(ev)
  }

  const criteriaCards = []
  let coveredCount = 0

  const traceabilityByReq = snapshot?.requirementTraceability && typeof snapshot.requirementTraceability === 'object'
    ? snapshot.requirementTraceability
    : null

  for (const req of requirements) {
    const reqTasks = tasks.filter((t) => t.requirementId === req.id)
    const reqReviews = reviews.filter((r) => r.requirementId === req.id)
    const reqSpecVersion = req.specVersion ?? 1
    const backendReqTrace = traceabilityByReq?.[req.id] ?? null
    const latestSnapId = backendReqTrace?.latestSnapshotId ?? snapshot?.latestSnapshotId ?? null
    const revisionReview = [...reqReviews].reverse().find((r) => r.state === 'final' && r.verdict === 'needs_revision') ?? null
    const rawCriteria = Array.isArray(req.acceptanceCriteria) ? req.acceptanceCriteria : []

    rawCriteria.forEach((rawC, idx) => {
      const criterionId = typeof rawC === 'string' ? `ac-${idx + 1}` : (rawC?.id || `ac-${idx + 1}`)
      const specText = typeof rawC === 'string' ? rawC : (rawC?.text || criterionId)
      const commandIds = Array.isArray(rawC?.commandIds) ? rawC.commandIds : []
      const backendCrit = backendReqTrace?.criteriaById?.[criterionId] ?? null

      // Match tasks whose acceptanceCriteria reference this criterion ID/text, or share commandIds, or mention its files
      const matchedTasks = reqTasks.filter((t) => {
        const tCriteria = Array.isArray(t.acceptanceCriteria) ? t.acceptanceCriteria : []
        if (tCriteria.some((tc) => {
          const tcId = typeof tc === 'string' ? '' : (tc?.id || '')
          const tcText = typeof tc === 'string' ? tc : (tc?.text || '')
          return (tcId && tcId === criterionId)
            || (tcText && specText && (tcText.includes(specText.slice(0, 16)) || specText.includes(tcText.slice(0, 16))))
        })) return true
        const tFiles = Array.isArray(t.inScope) ? t.inScope : []
        if (tFiles.some((f) => f && specText.includes(f))) return true
        if (commandIds.length > 0 && Array.isArray(t.verifyCommands)
          && t.verifyCommands.some((vc) => commandIds.includes(vc.id))) return true
        if (t.kind === 'verification' && /test|测试|verify|验证|npm|node/iu.test(specText)) return true
        return false
      })

      const effectiveTasks = matchedTasks.length > 0 ? matchedTasks : reqTasks.filter((t) => t.kind !== 'review' && t.kind !== 'critic')

      // Collect files from matched tasks
      const files = [...new Set(effectiveTasks.flatMap((t) => Array.isArray(t.inScope) ? t.inScope : []))]

      // Collect host verification receipts from matched tasks & current-snapshot/current-spec reviews
      const evMap = new Map()
      for (const t of effectiveTasks) {
        for (const ev of evidenceByTaskId.get(t.id) ?? []) {
          if (latestSnapId && ev.snapshotId && ev.snapshotId !== latestSnapId) continue
          evMap.set(ev.id, ev)
        }
        for (const evId of t.result?.evidenceIds ?? []) {
          const ev = evidenceById.get(evId)
          if (ev && (!latestSnapId || !ev.snapshotId || ev.snapshotId === latestSnapId)) evMap.set(ev.id, ev)
        }
      }
      const matchedReviewCriteria = []
      for (const r of reqReviews) {
        if (r.state !== 'final' || (r.specVersion ?? 1) !== reqSpecVersion) continue
        if (latestSnapId && r.snapshotId && r.snapshotId !== latestSnapId) continue
        const found = (r.criteria ?? []).find((rc) => rc.criterionId === criterionId)
        if (found) {
          matchedReviewCriteria.push({
            ...found,
            reviewId: r.id,
            reviewVerdict: r.verdict,
            reviewState: r.state,
            snapshotId: r.snapshotId,
            finalizedAt: r.finalizedAt ?? null,
          })
          for (const evId of found.evidenceIds ?? []) {
            const ev = evidenceById.get(evId)
            if (ev) evMap.set(ev.id, ev)
          }
        }
      }
      const backendExcluded = backendCrit?.excluded === true || backendCrit?.status === 'excluded'
      const backendUncovered = backendCrit?.uncovered === true || backendCrit?.blockerReason === 'NO_COVERING_TASK'
      const exclusionReason = backendCrit?.exclusionReason
        ?? (backendCrit?.excluded === true && rawC && typeof rawC === 'object' ? rawC.exclusionReason ?? null : null)
      const decisionBasis = backendCrit?.decisionBasis
        ?? (backendCrit?.excluded === true && rawC && typeof rawC === 'object' ? rawC.decisionBasis ?? null : null)
      // B07: signatures are derived ONLY from the current valid adjudication. Old
      // passing/failing signatures on stale reviews are listed as history only.
      let reviewCriterion = null
      if (backendCrit) {
        if (backendCrit.status === 'accepted' && backendCrit.reviewId) {
          reviewCriterion = matchedReviewCriteria.find((x) =>
            x.reviewId === backendCrit.reviewId && x.reviewVerdict === 'pass') ?? null
        }
      } else {
        reviewCriterion = [...matchedReviewCriteria].reverse()
          .find((x) => x.status === 'passed' && x.reviewVerdict === 'pass') ?? null
      }
      if (reviewCriterion) {
        for (const evId of reviewCriterion.evidenceIds ?? []) {
          const ev = evidenceById.get(evId)
          if (ev) evMap.set(ev.id, ev)
        }
      }
      const historicalSignatures = matchedReviewCriteria
        .filter((x) => !reviewCriterion || x.reviewId !== reviewCriterion.reviewId)
        .map((x) => ({
          ...x,
          signoffStatus: x.reviewVerdict === 'pass' ? 'historical_or_stale' : x.status,
        }))
      for (const evId of backendCrit?.evidenceIds ?? []) {
        const ev = evidenceById.get(evId)
        if (ev) evMap.set(ev.id, ev)
      }

      const receipts = [...evMap.values()].map((ev) => ({
        ...ev,
        taskShortId: taskShortById.get(ev.taskId) ?? ev.taskId,
        outputPreview: evidenceOutputs?.[ev.id]?.text ?? null,
        outputFilePath: evidenceOutputs?.[ev.id]?.filePath ?? null,
      }))
      const hasPassedReceipt = receipts.some((ev) => ev.status === 'passed')
      const allTasksDone = effectiveTasks.length > 0 && effectiveTasks.every((t) => ['completed', 'done', 'accepted'].includes(t.state))

      let status = 'pending'
      let statusLabel = '待实现'
      let tone = ''
      let statusDetail = ''
      // I11 + B07: Prefer backend-authoritative acceptance projection when present;
      // distinguish formal exclusion, uncovered criteria, stale facts, and current acceptance.
      if (backendExcluded) {
        status = 'excluded'
        statusLabel = '正式排除'
        tone = ''
        statusDetail = [
          exclusionReason ? `排除原因：${exclusionReason}` : null,
          decisionBasis ? `裁定依据：${decisionBasis}` : null,
        ].filter(Boolean).join('；') || '已按正式排除决定记录，不纳入本轮验收。'
      } else if (backendCrit) {
        status = backendCrit.status
        if (backendUncovered) {
          status = 'uncovered'
          statusLabel = '未分配承接任务'
          tone = 'warn'
          statusDetail = '该必要验收标准尚无有效承接任务，请补齐覆盖任务或有依据地正式排除。'
        } else if (status === 'accepted') {
          statusLabel = '已实证并验收'
          tone = 'ok'
          coveredCount += 1
          statusDetail = '当前有效独立验收已通过。'
        } else if (status === 'needs_revision') {
          statusLabel = '验收要求返修'
          tone = 'danger'
          statusDetail = '独立验收要求返修，修复并复验前不得交付。'
        } else if (status === 'verified') {
          statusLabel = '实测通过 · 待独立验收'
          tone = 'accent'
          coveredCount += 1
          statusDetail = '已有当前有效主机实测回执，但仍待独立验收裁决。'
        } else if (status === 'running') {
          statusLabel = '推进中'
          tone = 'accent'
          statusDetail = '关联任务正在执行。'
        } else if (status === 'blocked') {
          statusLabel = '阻塞 / 失败'
          tone = 'warn'
          statusDetail = '关联任务阻塞或失败。'
        } else if (backendCrit.blockerReason === 'stale_snapshot_or_spec') {
          status = 'stale'
          statusLabel = '已失效 · 需重验'
          tone = 'warn'
          statusDetail = '旧快照、规格版本或规范/输入已失效，需重新实测并独立验收。'
        }
      } else if (reviewCriterion?.status === 'passed' && reviewCriterion?.reviewVerdict === 'pass') {
        status = 'accepted'
        statusLabel = '已实证并验收'
        tone = 'ok'
        coveredCount += 1
      } else if (reviewCriterion?.status === 'failed' || (revisionReview && !reviewCriterion)) {
        status = 'needs_revision'
        statusLabel = '验收要求返修'
        tone = 'danger'
      } else if (hasPassedReceipt && allTasksDone) {
        status = 'verified'
        statusLabel = '实测通过 · 待独立验收'
        tone = 'accent'
        coveredCount += 1
      } else if (effectiveTasks.some((t) => ['running', 'dispatched', 'dispatching'].includes(t.state))) {
        status = 'running'
        statusLabel = '推进中'
        tone = 'accent'
      } else if (effectiveTasks.some((t) => ['failed', 'blocked'].includes(t.state))) {
        status = 'blocked'
        statusLabel = '阻塞 / 失败'
        tone = 'warn'
      }

      const acceptedReviewObj = status === 'accepted'
        ? (reqReviews.find((r) => r.id === (backendCrit?.reviewId ?? reviewCriterion?.reviewId)) ?? null)
        : null

      criteriaCards.push({
        key: `${req.id}:${criterionId}`,
        requirementId: req.id,
        requirementTitle: req.title,
        acTag: `AC-${idx + 1}`,
        criterionId,
        specText,
        tasks: effectiveTasks.map((t) => ({
          id: t.id,
          shortId: taskShortById.get(t.id) ?? t.id,
          title: t.title,
          state: t.state,
          kind: t.kind,
        })),
        files,
        receipts,
        reviewCriterion,
        currentSignature: reviewCriterion,
        historicalSignatures,
        finalPassReview: acceptedReviewObj,
        excluded: backendExcluded,
        exclusionReason,
        decisionBasis,
        uncovered: backendUncovered,
        blockerReason: backendCrit?.blockerReason ?? null,
        statusDetail,
        snapshotId: backendCrit?.snapshotId ?? latestSnapId,
        status,
        statusLabel,
        tone,
      })
    })
  }

  const passedEvidenceCount = evidence.filter((e) => e.status === 'passed').length
  const passedReviewCount = reviews.filter((r) => r.state === 'final' && r.verdict === 'pass').length

  return {
    criteriaCards,
    totalCriteria: criteriaCards.length,
    coveredCount,
    passedEvidenceCount,
    totalEvidenceCount: evidence.length,
    passedReviewCount,
  }
}

export function normalizeMemberDisplay(member, attempts, roleModels = null, labelMaps = null) {
  const attempt = Array.isArray(attempts)
    ? attempts.find((a) => a.id === member.currentAttemptId)
    : null
  const isClaimedRunning = member.activity === 'running' && (!attempt || !['active', 'reserved'].includes(attempt.state))
  const configuredModel = member.modelRoute?.model ?? roleModels?.[member.role]?.model ?? 'inherit'
  const roleMeta = CORE_ROLE_META[member.role] ?? { label: member.role, badge: '', color: '#64748b', scopeHint: '' }
  const displayName = labelMaps?.memberLabelById?.get(member.id) ?? roleMeta.label
  const activityLabelMap = {
    idle: member.role === 'captain' ? '待命协调' : '待命',
    starting: '激活中',
    running: member.role === 'captain' ? '协调中' : '执行中',
    stopping: '隔离中',
    offline: member.retireState === 'retired' ? '已隔离' : '离线',
    unknown: '未知',
    unknown_mismatch: '状态待核查',
  }
  const activityKey = isClaimedRunning ? 'unknown_mismatch' : (member.activity || 'idle')
  let activityTone = ''
  if (activityKey === 'running' || activityKey === 'starting') activityTone = 'accent'
  else if (activityKey === 'idle') activityTone = member.role === 'captain' ? 'lead' : 'standby'
  else if (activityKey === 'stopping' || activityKey === 'unknown_mismatch' || activityKey === 'unknown') activityTone = 'warn'
  return {
    id: member.id,
    displayName,
    role: member.role,
    roleMeta,
    activity: activityKey,
    activityLabel: activityLabelMap[activityKey] || activityKey,
    activityTone,
    isClaimedRunning,
    sessionId: member.sessionId ?? null,
    currentAttemptId: member.currentAttemptId ?? null,
    attempt,
    modelTier: configuredModel,
    retireState: member.retireState ?? 'none',
    observations: Array.isArray(member.observations) ? member.observations : [],
  }
}

export function buildMemberActivityFeed(member, tasks, attempts, labelMaps = null) {
  const feed = []
  if (member.attempt?.restatement) {
    feed.push({ label: '已提交开工复述 (task.restate)', detail: member.attempt.restatement.implements || '' })
  }
  const memberTasks = (tasks ?? []).filter((t) => t.memberId === member.id)
  for (const t of memberTasks.slice(0, 4)) {
    const st = TASK_STATE_LABELS[t.state]?.text || t.state
    const shortId = labelMaps?.taskShortById?.get(t.id) ?? t.id
    feed.push({ label: `当前负责 ${shortId} · ${st}`, detail: t.title })
  }
  for (const obs of (member.observations ?? []).slice(0, 5)) {
    const time = obs.observedAt ? new Date(obs.observedAt).toLocaleTimeString('zh-CN', { hour12: false }) : ''
    feed.push({
      label: `${time ? `${time} · ` : ''}宿主观测: ${obs.kind}`,
      detail: obs.errorCode || obs.stopReason || (obs.sessionId ? `会话已绑定` : ''),
    })
  }
  if (feed.length === 0) {
    feed.push({ label: '等待队长派发任务', detail: member.roleMeta.scopeHint })
  }
  return feed
}

export function describeNextStep(snapshot) {
  if (!snapshot?.project) return ''
  const st = snapshot.project.state
  const warning = recoveryWarning(snapshot)
  if (warning) return warning
  if (st === 'stopping') return '团队正在停止，工作区仍保留。请到「决定」页重试停止。'
  if (st === 'pausing') return '暂停请求尚未完成，工作区仍保留。'
  if (st === 'resume_required') return '应用重启已冻结执行，请到「决定」页由你手动点击继续团队。'
  if (st === 'paused' || st === 'pausing') return '团队已暂停，不会继续派发任务；需要时可在「决定」页继续。'
  if (st === 'stopped' || st === 'stopping') return '团队已停止并保留全部记录与证据。'
  const tasks = snapshot.tasks ?? []
  if (tasks.length === 0) return '独立队长正在读取真实账本并规划拆解，尚未创建任务；确认计划后将按需唤醒成员。'
  const running = tasks.filter((t) => ['running', 'dispatched', 'dispatching'].includes(t.state))
  if (running.length > 0) return `正在推进 ${running.length} 项任务；完成后将通过 specodev_verify 留证并交由独立验收核查。`
  const failed = tasks.filter((t) => ['failed', 'blocked'].includes(t.state))
  if (failed.length > 0) return `有 ${failed.length} 项任务受阻或失败，请在「任务」或「决定」页查看详情与重试选项。`
  const pending = tasks.filter((t) => t.state === 'pending')
  if (pending.length > 0) return `尚有 ${pending.length} 项任务等待派发或前置依赖完成。`
  return '当前任务已全部推进完成，请在「证据」与「决定」页核对 SDD 需求覆盖与交付结论。'
}

export const DEFAULT_STALL_THRESHOLD_MS = 10 * 60 * 1000

export function detectStalledTasks(snapshot, liveActivityByMember = {}, nowMs = Date.now(), thresholdMs = DEFAULT_STALL_THRESHOLD_MS) {
  if (!snapshot || snapshot.project?.state !== 'running') return []
  const tasks = Array.isArray(snapshot.tasks) ? snapshot.tasks : []
  const attempts = Array.isArray(snapshot.attempts) ? snapshot.attempts : []
  const members = Array.isArray(snapshot.members) ? snapshot.members : []
  const { taskShortById, memberLabelById } = buildShortLabelMaps(snapshot)
  const membersById = new Map(members.map((m) => [m.id, m]))
  const attemptsById = new Map(attempts.map((a) => [a.id, a]))
  const alerts = []

  for (const task of tasks) {
    if (!['running', 'dispatching', 'dispatched'].includes(task.state)) continue
    if (!task.memberId) continue
    const member = membersById.get(task.memberId)
    const attempt = task.currentAttemptId ? attemptsById.get(task.currentAttemptId) : null
    const live = liveActivityByMember?.[task.memberId] ?? null
    const candidates = []
    if (live?.lastAt) {
      const parsed = Date.parse(live.lastAt)
      if (Number.isFinite(parsed)) candidates.push(parsed)
    }
    if (Number.isFinite(attempt?.startedAt)) candidates.push(attempt.startedAt)
    if (Number.isFinite(member?.observedAt)) candidates.push(member.observedAt)
    if (candidates.length === 0) continue
    const lastActivityMs = Math.max(...candidates)
    const idleMs = nowMs - lastActivityMs
    if (idleMs >= thresholdMs) {
      const steps = Array.isArray(live?.steps) ? live.steps : []
      alerts.push({
        taskId: task.id,
        shortId: taskShortById.get(task.id) ?? task.id,
        taskTitle: task.title,
        memberId: task.memberId,
        memberName: memberLabelById.get(task.memberId) ?? (CORE_ROLE_META[member?.role]?.label || '成员'),
        idleMinutes: Math.max(1, Math.floor(idleMs / 60_000)),
        lastStepLabel: steps.length > 0 ? steps[steps.length - 1].label : null,
      })
    }
  }
  return alerts
}

export function collectPendingDecisions(snapshot, { stalledAlerts = [] } = {}) {
  if (!snapshot) return []
  const items = []
  const { taskShortById } = buildShortLabelMaps(snapshot)
  const projectState = snapshot.project?.state
  const warning = recoveryWarning(snapshot)
  if (warning) {
    items.push({ id: 'recovery', severity: 'warn', actionKind: 'wait', title: '等待宿主确认执行结束', detail: warning })
  } else if (projectState === 'resume_required') {
    items.push({ id: 'resume', severity: 'warn', actionKind: 'resume', title: '重启后等待人工继续', detail: '应用重启已冻结未完成动作，需你明确点击「继续团队」后才恢复派发。' })
  }
  if (!warning && (projectState === 'paused' || projectState === 'stopped')) {
    items.push({ id: `state-${projectState}`, severity: 'info', actionKind: 'resume', title: `团队当前${PROJECT_STATE_LABELS[projectState]?.text || projectState}`, detail: '成员执行权限已隔离在门禁外（不代表底层进程已退出），需恢复后才会派发新任务。' })
  }
  for (const s of stalledAlerts) {
    items.push({
      id: `stall-${s.taskId}`,
      severity: 'warn',
      actionKind: 'stall',
      taskId: s.taskId,
      memberId: s.memberId,
      title: `疑似卡住：${s.shortId}（${s.memberName} 已 ${s.idleMinutes} 分钟无新轨迹）`,
      detail: s.lastStepLabel ? `最后记录动作：${s.lastStepLabel}。系统不会自动改派，请回看轨迹或手动通知队长改派。` : '尚未观测到新的工具轨迹。系统不会自动改派，请回看轨迹或手动通知队长改派。',
    })
  }
  for (const w of snapshot.plan?.waiting ?? []) {
    items.push({ id: `wait-${items.length}`, severity: 'warn', actionKind: 'guidance', title: '计划等待确认', detail: humanizeStepText(String(w), taskShortById) })
  }
  for (const t of snapshot.tasks ?? []) {
    if (Array.isArray(t.blockers) && t.blockers.length > 0) {
      const shortId = taskShortById.get(t.id) ?? t.id
      items.push({ id: `task-${t.id}`, severity: 'danger', actionKind: 'task', taskId: t.id, title: `${shortId} 任务阻塞: ${t.title}`, detail: t.blockers.map((b) => b.code || b.message || b).join(' / ') })
    }
  }
  for (const r of snapshot.reviews ?? []) {
    if (r.verdict === 'needs_revision') {
      items.push({ id: `rev-${r.id}`, severity: 'warn', actionKind: 'evidence', title: '独立验收要求返修', detail: (r.findings || []).map((f) => f.message || f).join('；') || '请查看证据页详情。' })
    }
  }
  for (const pr of snapshot.prs ?? []) {
    if (pr.state === 'awaiting_merge' || (Array.isArray(pr.feedback) && pr.feedback.length > 0 && !pr.feedbackDecision)) {
      items.push({ id: `pr-${pr.id}`, severity: 'info', actionKind: 'pr', title: `PR #${pr.number} 待用户决定`, detail: '合并、关闭或采纳 PR 反馈需由用户明确决定。' })
    }
  }
  return items
}

export function extractActionError(res) {
  if (!res || res.ok !== false) return null
  const code = res.error?.code ?? 'ACTION_FAILED'
  const msg = res.error?.message ?? '操作未成功'
  return `${msg} (${code})`
}

export function extractWorkspaceReview(res) {
  if (!res || res.ok !== false || res.error?.code !== 'WORKSPACE_REVIEW_REQUIRED') return null
  const review = res.workspaceReview
  if (!review || typeof review !== 'object') return null
  if (typeof review.projectId !== 'string' || !Number.isSafeInteger(review.revision)) return null
  if (typeof review.digest !== 'string' || !/^[0-9a-f]{64}$/u.test(review.digest)) return null
  const validSide = (side) => side === null || (side && typeof side === 'object'
    && side.kind === 'git' && typeof side.branch === 'string' && typeof side.head === 'string'
    && Number.isInteger(side.count) && side.count >= 0
    && typeof side.digest === 'string' && /^[0-9a-f]{64}$/u.test(side.digest))
  if (!validSide(review.previous) || !validSide(review.current) || review.current === null) return null
  return review
}

/** B08: Render truthful resume review text by change kind (plan vs Git vs non-Git coverage). */
export function describeResumeWorkspaceReview(review) {
  if (!review || typeof review !== 'object') return null
  const changeKinds = Array.isArray(review.changeKinds) ? review.changeKinds : []
  const planChanged = review.planChanged === true || changeKinds.includes('plan')
  const gc = review.gitChanges && typeof review.gitChanges === 'object' ? review.gitChanges : {}
  const branchChanged = gc.branchChanged === true || changeKinds.includes('git_branch')
  const headChanged = gc.headChanged === true || changeKinds.includes('git_head')
  const contentChanged = gc.contentChanged === true || changeKinds.includes('git_content')
  const gitChanged = review.gitChanged === true || branchChanged || headChanged || contentChanged
  const prevBranch = gc.previousBranch ?? review.previous?.branch ?? null
  const curBranch = gc.currentBranch ?? review.current?.branch ?? null
  const prevHead = gc.previousHead ?? review.previous?.head ?? null
  const curHead = gc.currentHead ?? review.current?.head ?? null
  const prevCount = gc.previousCount ?? review.previous?.count ?? null
  const curCount = gc.currentCount ?? review.current?.count ?? null
  const short = (v) => (typeof v === 'string' && v.length > 12 ? v.slice(0, 12) : (v ?? '未知'))
  const gitLines = []
  if (branchChanged) gitLines.push(`Git 分支变化：${prevBranch ?? '未知'} → ${curBranch ?? '未知'}`)
  if (headChanged) gitLines.push(`Git HEAD 提交变化：${short(prevHead)} → ${short(curHead)}`)
  if (contentChanged) gitLines.push(`Git 未提交/已暂存内容变化：${prevCount ?? '?'} → ${curCount ?? '?'} 处`)
  if (!gitChanged && planChanged) gitLines.push('工作区 Git 分支、HEAD 与未提交/已暂存内容未变化')
  if (!planChanged && !gitChanged) gitLines.push('缺少可比较基线或工作区元数据变化，请核对当前状态。')
  const planLine = planChanged
    ? `计划修订变化：v${review.previousPlanRevision ?? '?'} → v${review.planRevision ?? '?'}；请核对队长计划是否仍适用于本次继续。`
    : null
  const coverageNotice = review.coverageNotice ?? review.current?.coverageNotice ?? null
  const uncovered = Array.isArray(review.uncovered)
    ? review.uncovered
    : (Array.isArray(review.current?.uncovered) ? review.current.uncovered : [])
  const coverageLines = []
  if (coverageNotice) coverageLines.push(`覆盖范围提示：${coverageNotice}`)
  if (uncovered.length > 0) coverageLines.push(`未覆盖范围：${uncovered.join('、')}`)
  return {
    title: '继续前请核对工作区与计划',
    message: review.message || '请核对当前工作区、计划版本与覆盖范围后确认继续。',
    planChanged,
    gitChanged,
    changeKinds,
    planLine,
    gitLines,
    coverageLines,
    coverageNotice,
    uncovered,
  }
}

export function describeWorkspaceCoverage(coverage) {
  if (!coverage || typeof coverage !== 'object') return null
  const lines = []
  const notice = coverage.coverageNotice ?? null
  if (notice) lines.push(`覆盖范围提示：${notice}`)
  if (Array.isArray(coverage.uncovered) && coverage.uncovered.length > 0) {
    lines.push(`未覆盖范围：${coverage.uncovered.join('、')}`)
  }
  return lines.length > 0 ? { lines, notice, uncovered: Array.isArray(coverage.uncovered) ? coverage.uncovered : [] } : null
}
