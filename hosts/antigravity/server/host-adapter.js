import { execFile, spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  CONTRACT_VERSION,
  DEFAULT_VERIFY_TIMEOUT_MS,
  LedgerError,
  computeNormativeSetDigest,
  computeRuntimeEnvDigest,
  computeVerifyCommandDigest,
  sha256,
} from '../shared/core/contracts.js'
import { captureInputs, canonicalPath, freezeExecution } from '../shared/core/execution.js'
import {
  OBLIGATION_TARGET_KINDS,
  collectEffectiveTaskAndAncestorSkills,
  collectEffectiveTaskSkills,
  resolveEffectiveTaskLeaves,
} from '../shared/core/obligations.js'
import { redactSensitiveText } from '../shared/host/evidence.js'
import {
  collectEffectiveSkillNames,
  discoverAvailableSkills,
  renderMountedSkillsBrief,
  resolveMountedSkills,
} from './skills-catalog.js'
import { readWorkspaceMemory, renderMemoryBrief } from './workspace-memory.js'

const execFileAsync = promisify(execFile)

const ANTIGRAVITY_MODEL_TIERS = Object.freeze([
  {
    provider: 'antigravity',
    model: 'inherit',
    reasoningEffort: null,
    label: '跟随当前会话模型 (inherit)',
    description: '使用当前 Antigravity 会话选定的模型，不额外降档或升档。',
  },
  {
    provider: 'antigravity',
    model: 'pro',
    reasoningEffort: null,
    label: 'Pro 深度规划档 (pro)',
    description: 'Antigravity 官方高阶推理档位，适合队长拆解、复杂排查与 Critic。',
  },
  {
    provider: 'antigravity',
    model: 'flash',
    reasoningEffort: null,
    label: 'Flash 标准执行档 (flash)',
    description: 'Antigravity 官方平衡档位，适合常规编码实现与独立验收。',
  },
  {
    provider: 'antigravity',
    model: 'flash_lite',
    reasoningEffort: null,
    label: 'Flash Lite 轻量档 (flash_lite)',
    description: 'Antigravity 官方轻量高速档位，适合简单、高吞吐机械任务。',
  },
])

const ALLOWED_GIT_SUBCOMMANDS = new Set([
  'rev-parse', 'branch', 'status', 'diff', 'diff-tree', 'ls-files', 'ls-tree',
  'merge-base', 'remote', 'switch', 'add', 'commit', 'push',
])

const MAX_LOG_BYTES = 256 * 1024
const VERIFY_TIMEOUT_MS = 120_000
const GIT_TIMEOUT_MS = 60_000

function sanitizeLogText(text) {
  return redactSensitiveText(text).slice(0, MAX_LOG_BYTES)
}

function compareVersion(expected, actual) {
  const exp = String(expected ?? '').trim()
  const act = String(actual ?? '').trim()
  if (!exp || !act) return false
  if (exp.endsWith('*')) {
    return act.toLowerCase().startsWith(exp.slice(0, -1).toLowerCase())
  }
  const strip = value => value.replace(/^v/iu, '').toLowerCase()
  return strip(exp) === strip(act)
}

function probeToolVersion(executable, cwd = null) {
  const exe = String(executable ?? '').trim()
  if (!exe) return null
  const base = basename(exe).toLowerCase().replace(/\.(?:exe|cmd|bat)$/u, '')
  if (base === 'node' || base === 'nodejs' || exe.toLowerCase() === String(process.execPath).toLowerCase()) {
    return process.version
  }
  try {
    const result = spawnSync(exe, ['--version'], {
      ...(cwd ? { cwd } : {}),
      timeout: 3000,
      encoding: 'utf8',
      windowsHide: true,
      shell: false,
      env: { ...process.env },
    })
    if (result && result.status === 0) {
      const text = [result.stdout ?? '', result.stderr ?? ''].join('\n')
      const matched = text.match(/\bv?(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?)/u)
      if (matched) return matched[0].startsWith('v') ? matched[0] : `v${matched[0]}`
    }
  } catch { /* unmeasurable */ }
  return null
}

/**
 * B05: Measure actual runtime/tool environment separately from declared
 * constraints. Only measurable values enter the observed snapshot/digest.
 */
export function measureCommandEnvironment(command, { cwd = null } = {}) {
  const ec = command?.envConstraints && typeof command.envConstraints === 'object'
    ? command.envConstraints
    : null
  let toolVersion = null
  let toolVersionError = null
  if (ec && typeof ec.toolVersion === 'string') {
    toolVersion = probeToolVersion(command?.executable, cwd ?? null)
    if (!toolVersion) {
      const exeLabel = basename(String(command?.executable ?? '')) || String(command?.executable ?? '')
      toolVersionError = `toolVersion could not be measured for executable '${exeLabel}'`
    }
  }
  const base = {
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    cwd: command?.cwd ?? '.',
    ...(toolVersion ? { toolVersion } : {}),
    ...(ec ? { envConstraints: ec } : {}),
  }
  const observedEnv = {
    ...base,
    measured: {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      ...(toolVersion ? { toolVersion } : {}),
    },
  }
  const digest = computeRuntimeEnvDigest(base)
  return { observedEnv, digest, toolVersion, toolVersionError, envConstraints: ec }
}

export function computeObservedEnvDigest(command) {
  const measured = measureCommandEnvironment(command)
  return measured.toolVersionError ? null : measured.digest
}

export function resolveLiveNormativeRefsForTask({ ledger, projectId, task, role = 'engineer', skillRoots = null } = {}) {
  return resolveLiveNormativeRefsForReview({ ledger, projectId, reviewTask: task, role, skillRoots })
}

function buildCoordinatorLaunchPrompt({ projectId, memberId, captainMarker, modelTier, promptPackage, memorySection = '', roleSkillsSection = '' }) {
  const req = promptPackage?.requirement
  const criteria = Array.isArray(req?.acceptanceCriteria) ? req.acceptanceCriteria : []
  const caps = Array.isArray(promptPackage?.capabilities) ? promptPackage.capabilities : []
  const tasks = Array.isArray(promptPackage?.tasks) ? promptPackage.tasks : []

  const captainPrompt = [
    captainMarker,
    `你已被激活为项目 ${projectId} 的只读独立队长（memberId: ${memberId}）。`,
    `项目目标: ${promptPackage?.goal ?? ''}`,
    `工作区: ${promptPackage?.workspace ?? ''}`,
    `已授权能力: ${caps.join(', ') || '(无)'}`,
    req ? `当前需求 (${req.id}): ${req.title}\n验收标准:\n${criteria.map((c, i) => `${i + 1}. ${c?.text ?? c}`).join('\n') || '(未列出)'}` : '当前需求: 请先读取 specodev_snapshot',
    ...(roleSkillsSection ? [roleSkillsSection] : []),
    ...(memorySection ? [memorySection] : []),
    `当前任务数: ${tasks.length}（若为 0，请先规划并创建任务，不要假设已有任务）。`,
    '请遵循 /specodev-captain 技能规范：',
    '1. 首先调用 specodev_snapshot 读取真实账本与成员状态；',
    '2. 使用 specodev_plan / specodev_task 创建或补全计划、依赖关系、可选按任务 skills 与带 verifyCommands 的任务；',
    '3. 使用 specodev_team 按需扩缩 engineer / reviewer / critic，并用 specodev_dispatch 获取一次性 [specodev-member:...] 启动包后调用 invoke_subagent（同需求复用已有 sessionId 时用 send_message）；',
    '4. 其他成员只向你汇报，绝不直接向用户发起新对话；由你统一向主会话汇报关键进展、阻塞与最终验收结果。',
  ].join('\n\n')

  return [
    '用户在右侧栏点击了「开启团队 / 继续团队」。请直接在当前主会话中拉起只读独立队长子代理（不要新开顶层对话，也不要直接编辑工作区代码）：',
    '请立即调用 `invoke_subagent`：',
    '- `TypeName`: `"specodev-captain"`',
    '- `Role`: `"SpecoDev Team Captain"`',
    `- \`Model\`: \`"${modelTier}"\``,
    `- \`Prompt\`: 完整原样转发下方区块（必须保留首行标记 \`${captainMarker}\` 与 projectId \`${projectId}\`）：`,
    '--- BEGIN CAPTAIN BRIEF ---',
    captainPrompt,
    '--- END CAPTAIN BRIEF ---',
    '拉起后在当前主会话等待独立队长汇报并向用户转达真实进展；若用户后续在主会话继续下达指令，可通过 `send_message` 转发给该队长会话。',
  ].join('\n')
}

function resolveUpstreamObligationContext(ledger, projectId, taskId, role = null) {
  if (!ledger || !projectId || !taskId) {
    return { tasksById: new Map(), leaves: [], lineageByLeafId: new Map(), directReviewTask: null }
  }
  try {
    const curTask = ledger.getTask(projectId, taskId)
    if (!curTask) return { tasksById: new Map(), leaves: [], lineageByLeafId: new Map(), directReviewTask: null }
    const reqTasks = ledger.listTasks(projectId).filter((t) => t.requirementId === curTask.requirementId)
    const tasksById = new Map(reqTasks.map((t) => [t.id, t]))
    const rootDepIds = new Set(ledger.getTaskDependencies(projectId, taskId))
    let directReviewTask = null
    if (role === 'critic' && curTask.subjectReviewId) {
      const subjectReview = ledger.getReview(projectId, curTask.subjectReviewId)
      if (subjectReview?.taskId) {
        directReviewTask = tasksById.get(subjectReview.taskId) ?? ledger.getTask(projectId, subjectReview.taskId) ?? null
        for (const subDep of ledger.getTaskDependencies(projectId, subjectReview.taskId)) {
          rootDepIds.add(subDep)
        }
      }
    }
    const { leaves, lineageByLeafId } = resolveEffectiveTaskLeaves(tasksById, [...rootDepIds], {
      requirementId: curTask.requirementId,
      allowedKinds: OBLIGATION_TARGET_KINDS,
    })
    return { tasksById, leaves, lineageByLeafId, directReviewTask }
  } catch {
    return { tasksById: new Map(), leaves: [], lineageByLeafId: new Map(), directReviewTask: null }
  }
}

function collectCompletedDependencyOutputs(ledger, projectId, taskId, role = null) {
  if (!ledger || !projectId || !taskId) return []
  try {
    const { leaves } = resolveUpstreamObligationContext(ledger, projectId, taskId, role)
    const seen = new Set()
    const items = []
    const pushTask = (depTask) => {
      if (!depTask || depTask.state !== 'completed' || seen.has(depTask.id)) return
      seen.add(depTask.id)
      items.push({
        id: depTask.id,
        title: depTask.title,
        kind: depTask.kind,
        inScope: Array.isArray(depTask.inScope) ? depTask.inScope : [],
        summary: typeof depTask.result?.summary === 'string' ? depTask.result.summary.slice(0, 600) : null,
        evidenceIds: Array.isArray(depTask.result?.evidenceIds) ? depTask.result.evidenceIds : [],
      })
    }
    for (const leaf of leaves) pushTask(leaf)
    for (const depId of ledger.getTaskDependencies(projectId, taskId)) {
      pushTask(ledger.getTask(projectId, depId))
    }
    return items
  } catch {
    return []
  }
}

function collectTaskAndUpstreamSkills(ledger, projectId, taskId, currentRole, declaredSkills = []) {
  const merged = []
  const addSkill = (sk) => {
    if (typeof sk === 'string' && sk.trim() && !merged.includes(sk.trim())) merged.push(sk.trim())
  }
  for (const sk of (Array.isArray(declaredSkills) ? declaredSkills : [])) addSkill(sk)
  if (!taskId) return merged
  const curTask = ledger.getTask(projectId, taskId)
  if (!curTask) return merged
  const reqTasks = ledger.listTasks(projectId).filter((t) => t.requirementId === curTask.requirementId)
  const reqTasksById = new Map(reqTasks.map((t) => [t.id, t]))
  // F05 (S04-03 / S05-04): ALL roles (including replacement engineers) inherit mandatory skills
  // from any cancelled ancestor tasks superseded by the current task (e.g. A -> B -> C).
  for (const sk of collectEffectiveTaskAndAncestorSkills(reqTasksById, curTask)) addSkill(sk)
  if (currentRole !== 'reviewer' && currentRole !== 'critic') return merged
  const { tasksById, leaves, lineageByLeafId, directReviewTask } = resolveUpstreamObligationContext(ledger, projectId, taskId, currentRole)
  if (directReviewTask) {
    for (const sk of collectEffectiveTaskAndAncestorSkills(tasksById, directReviewTask)) addSkill(sk)
  }
  for (const leaf of leaves) {
    const lineage = lineageByLeafId.get(leaf.id) ?? []
    for (const sk of collectEffectiveTaskSkills(tasksById, leaf, lineage)) addSkill(sk)
    for (const sk of collectEffectiveTaskAndAncestorSkills(tasksById, leaf)) addSkill(sk)
  }
  return merged
}

/**
 * F01: Live re-resolution of all currently mounted skills and workspace constitution
 * for a review/critic task directly from disk (never trusting cached dispatch digests).
 */
export function resolveLiveNormativeRefsForReview({ ledger, projectId, reviewTask, role = 'reviewer', skillRoots = null } = {}) {
  if (!ledger || !projectId || !reviewTask) return { refs: [], missing: [] }
  const project = ledger.getProject(projectId)
  if (!project) return { refs: [], missing: [] }
  const inheritedSkills = collectTaskAndUpstreamSkills(
    ledger,
    projectId,
    reviewTask.id,
    role,
    Array.isArray(reviewTask.skills) ? reviewTask.skills : [],
  )
  const effectiveNames = collectEffectiveSkillNames({
    role,
    roleSkills: project.settings?.roleSkills ?? {},
    taskSkills: inheritedSkills,
  })
  const skillResolution = resolveMountedSkills({
    skillNames: effectiveNames,
    workspace: project.workspace ?? null,
    roots: skillRoots,
  })
  const memoryObj = readWorkspaceMemory(project.workspace)
  const refs = [
    ...skillResolution.resolved
      .filter((s) => typeof s.contentDigest === 'string' && /^[0-9a-f]{64}$/iu.test(s.contentDigest))
      .map((s) => ({
        kind: 'skill',
        name: s.name,
        contentDigest: s.contentDigest.toLowerCase(),
      })),
    ...(memoryObj.constitution && memoryObj.constitutionFile && typeof memoryObj.constitutionDigest === 'string' && /^[0-9a-f]{64}$/iu.test(memoryObj.constitutionDigest)
      ? [{
          kind: 'constitution',
          name: memoryObj.constitutionFile,
          contentDigest: memoryObj.constitutionDigest.toLowerCase(),
        }]
      : []),
  ]
  return {
    refs,
    missing: [...skillResolution.missing],
  }
}

function renderCaptainRoleSkillsSummary(roleSkills) {
  if (!roleSkills || typeof roleSkills !== 'object') return ''
  const lines = []
  for (const [role, list] of Object.entries(roleSkills)) {
    if (Array.isArray(list) && list.length > 0) {
      lines.push(`- ${role}: ${list.join(', ')}`)
    }
  }
  if (lines.length === 0) return ''
  return `【用户按角色显式挂载的技能白名单（派单时宿主会自动附上精确 SKILL.md 路径）】\n${lines.join('\n')}`
}

function buildMemberLaunchBrief({ role, projectId, memberId, attemptId, modelTier, memberMarker, promptPackage, dependencyOutputs = [], memorySection = '', skillsSection = '', mountedNormativeRefs = [] }) {
  const task = promptPackage?.task ?? {}
  const agentType = `specodev-${role}`
  const depLines = Array.isArray(dependencyOutputs) && dependencyOutputs.length > 0
    ? [
        '前置已完成任务产出与验证证据（参考，不替代独立核验）:',
        ...dependencyOutputs.map((dep) => {
          const files = dep.inScope.length > 0 ? ` | 文件: ${dep.inScope.join(', ')}` : ''
          const evs = dep.evidenceIds.length > 0 ? ` | evidenceIds: ${dep.evidenceIds.join(', ')}` : ''
          const sum = dep.summary ? `\n  摘要: ${dep.summary}` : ''
          return `- ${dep.id} (${dep.kind}): ${dep.title}${files}${evs}${sum}`
        }),
      ].join('\n')
    : null

  let workflowInstruction = ''
  if (role === 'engineer') {
    workflowInstruction = task.kind === 'integration'
      ? '执行步骤：先调用 specodev_snapshot（若有挂载技能则先用 read_file 完整阅读其 SKILL.md）-> 调用 specodev_task 提交 task.restate -> 仅通过受控工具 specodev_write 在 inScope 内完成集成改动（原生 write_file/edit_file 已禁用）-> 调用 specodev_verify 运行冻结验证命令 -> 调用 specodev_task 提交 task.result（status="completed" 时必须附带主机验证 passed 的 evidenceIds）。'
      : '执行步骤：先调用 specodev_snapshot（若有挂载技能则先用 read_file 完整阅读其 SKILL.md）-> 调用 specodev_task 提交 task.restate -> 仅通过受控工具 specodev_write 在 inScope 内修改代码（原生 write_file/edit_file 已禁用）-> 调用 specodev_verify 运行冻结验证命令 -> 调用 specodev_task 提交 task.result（附真实 evidenceIds）。'
  } else if (role === 'reviewer' && task.kind === 'verification') {
    workflowInstruction = '执行步骤：先调用 specodev_snapshot -> 只读核对改动、前置产物与关联挂载技能规范 -> 调用 specodev_verify 运行冻结验证命令获取主机 passed 证据 -> 调用 specodev_task 提交 task.result（验证通过则 status="completed" 并附带真实 passed evidenceIds；未通过则 status="failed"）。不要对 verification 任务调用 review.draft。'
  } else if (role === 'reviewer') {
    workflowInstruction = '执行步骤：先调用 specodev_snapshot -> 只读审阅代码改动、挂载技能规范红线与主机验证证据（必要时调用 specodev_verify）-> 调用 specodev_review 提交 review.draft（若自动触发 Critic，等待队长调度 Critic 完成后再调用 review.finalize；若未触发则直接 review.finalize）。'
  } else {
    workflowInstruction = '执行步骤：先调用 specodev_snapshot -> 只读审阅审阅草案、挂载技能规范、分歧与高风险路径 -> 调用 specodev_review 提交 critic.submit。'
  }

  const normativeRefsSection = (role === 'reviewer' || role === 'critic') && Array.isArray(mountedNormativeRefs) && mountedNormativeRefs.length > 0
    ? `【本次派发关联的完整规范摘要 normativeRefs（review.draft 必须原样回传完整 64 位 SHA-256）】\n${JSON.stringify(mountedNormativeRefs.map((r) => ({ kind: r.kind, name: r.name, contentDigest: r.contentDigest })))}`
    : ''

  return [
    ...(memberMarker ? [memberMarker] : []),
    `你已被派发执行项目 ${projectId} 的任务（role: ${role}, memberId: ${memberId}, attemptId: ${attemptId}）。`,
    `任务 ${task.id ?? ''} (${task.kind ?? role}): ${task.title ?? ''}`,
    `允许范围 inScope: ${JSON.stringify(task.inScope ?? [])}`,
    `验收标准:\n${Array.isArray(task.acceptanceCriteria) ? task.acceptanceCriteria.map((c, i) => `${i + 1}. ${c?.text ?? c}`).join('\n') : '(以 specodev_snapshot 为准)'}`,
    `验证命令:\n${JSON.stringify(task.verifyCommands ?? [])}`,
    ...(skillsSection ? [skillsSection] : []),
    ...(normativeRefsSection ? [normativeRefsSection] : []),
    ...(memorySection ? [memorySection] : []),
    ...(depLines ? [depLines] : []),
    `快照 snapshotId: ${promptPackage?.snapshotId ?? 'null'} | handoffId: ${promptPackage?.handoffId ?? 'null'}`,
    workflowInstruction,
    '沟通约束：只向独立队长回报执行结果与阻塞，不要直接向用户发起新对话。',
    `（队长 invoke_subagent / send_message 参考: TypeName="${agentType}", Model="${modelTier}"）`,
  ].join('\n\n')
}

export function createAntigravityHostAdapter({
  ledger,
  acceptance,
  runtimeStore,
  evidenceStore,
  clock = Date.now,
  execCommand = null,
  skillRoots = null,
} = {}) {
  if (!ledger || !runtimeStore || !evidenceStore) {
    throw new LedgerError('INVALID_INPUT', 'createAntigravityHostAdapter requires ledger, runtimeStore and evidenceStore')
  }
  let disposed = false

  function capabilities() {
    return {
      modelCatalog: 'supported',
      modelRouting: 'supported',
      toolRestriction: 'supported',
      executionControl: 'supported',
      runtimeEvidence: 'supported',
    }
  }

  function readiness() {
    return {
      state: disposed ? 'offline' : 'online',
      missing: [],
      diagnostics: [],
      controlBound: !disposed,
      disposed,
    }
  }

  function markDisposed() {
    disposed = true
  }

  function listModelCatalog() {
    return {
      contractVersion: CONTRACT_VERSION,
      source: 'antigravity_host_tiers',
      models: ANTIGRAVITY_MODEL_TIERS.map((entry) => ({ ...entry })),
    }
  }

  function listSkillCatalog(workspace = null) {
    return {
      contractVersion: CONTRACT_VERSION,
      ...discoverAvailableSkills({ workspace, roots: skillRoots }),
    }
  }

  function sessionIsLive(sessionId) {
    return runtimeStore.getWorkspace(sessionId) !== null
  }

  function currentSessionWorkspace(sessionId) {
    const ws = runtimeStore.getWorkspace(sessionId)
    if (!ws) return null
    try {
      return canonicalPath(ws.workspace, '.', { directory: true })
    } catch {
      return resolve(ws.workspace)
    }
  }

  async function resolveSessionStart({ sessionId }) {
    const ws = runtimeStore.getWorkspace(sessionId)
    if (!ws) {
      throw new LedgerError('SESSION_WORKSPACE_DRIFT', 'the Antigravity host has not observed a live workspace for this session yet')
    }
    return { workspace: ws.workspace, source: ws.source }
  }

  function resolveSessionActor(conversationId) {
    if (typeof conversationId !== 'string' || conversationId.length === 0) {
      throw new LedgerError('UNAUTHENTICATED', 'exact Antigravity conversation_id metadata is required')
    }
    return { kind: 'session', sessionId: conversationId }
  }

  function resolveActor({ projectId, conversationId, isAppOnly = false }) {
    if (typeof conversationId !== 'string' || conversationId.length === 0) {
      throw new LedgerError('UNAUTHENTICATED', 'exact Antigravity conversation_id metadata is required')
    }
    if (isAppOnly) {
      return { kind: 'user', sessionId: conversationId }
    }
    const binding = runtimeStore.getConversation(conversationId)
    if (binding && binding.kind === 'member') {
      if (projectId && binding.projectId !== projectId) {
        throw new LedgerError('FORBIDDEN', 'member session belongs to a different project')
      }
      if (!binding.active) {
        throw new LedgerError('FORBIDDEN', 'member session has been stopped or retired')
      }
      const member = ledger.getMember(binding.projectId, binding.memberId)
      if (!member || member.retireState === 'retired') {
        throw new LedgerError('FORBIDDEN', 'member is no longer active in this project')
      }
      return {
        kind: 'member',
        memberId: member.id,
        role: member.role,
        attemptId: member.currentAttemptId ?? binding.attemptId ?? null,
        sessionId: conversationId,
      }
    }
    // Model tools invoked from the root assistant conversation are NOT privileged
    // team members and must NOT spoof { kind: 'user' } ownership writes.
    const team = projectId ? ledger.getProject(projectId) : ledger.getSessionTeam(conversationId)
    if (team && team.sessionId === conversationId) {
      return { kind: 'session', sessionId: conversationId }
    }
    return { kind: 'external', sessionId: conversationId }
  }

  async function startMember({
    projectId,
    memberId,
    role = 'captain',
    attemptId = null,
    taskId = null,
    generation = null,
    modelRoute = null,
    parentSessionId = null,
    promptPackage = null,
  }) {
    const project = ledger.getProject(projectId)
    const configuredTier = modelRoute?.model
      ?? project?.settings?.roleModels?.[role]?.model
      ?? project?.settings?.defaultModel?.model
      ?? 'inherit'

    if (role === 'captain') {
      const captainSkillNames = collectEffectiveSkillNames({
        role: 'captain',
        roleSkills: project?.settings?.roleSkills ?? {},
        taskSkills: [],
        includeEngineerForReview: false,
      })
      const captainSkills = resolveMountedSkills({
        skillNames: captainSkillNames,
        workspace: project?.workspace ?? null,
        roots: skillRoots,
      })
      if (captainSkills.missing.length > 0) {
        throw new LedgerError('SKILL_MISSING', `队长显式挂载的技能规范缺失，无法启动：${captainSkills.missing.join(', ')}`)
      }
      const activeOp = project?.sessionId ? ledger.findStartOperationForSession(project.sessionId) : null
      const captainMarkerObj = runtimeStore.createLaunchMarker({
        kind: 'member',
        projectId,
        memberId,
        role: 'captain',
        attemptId,
        operationId: activeOp?.id ?? null,
        expectedAgentType: 'specodev-captain',
      })
      const coordMarkerObj = runtimeStore.createLaunchMarker({
        kind: 'coordinator',
        projectId,
        memberId,
        role: 'coordinator',
        operationId: activeOp?.id ?? null,
        captainNonce: captainMarkerObj.nonce,
      })
      const memorySection = renderMemoryBrief(readWorkspaceMemory(project?.workspace, { ledger, acceptance }), { includeSpecs: true })
      const captainSkillBrief = renderMountedSkillsBrief({
        role: 'captain',
        roleSkills: project?.settings?.roleSkills ?? {},
        taskSkills: [],
        workspace: project?.workspace ?? null,
        roots: skillRoots,
        strict: true,
      })
      const roleSkillsSection = [renderCaptainRoleSkillsSummary(project?.settings?.roleSkills), captainSkillBrief].filter(Boolean).join('\n\n')
      const message = buildCoordinatorLaunchPrompt({
        projectId,
        memberId,
        captainMarker: captainMarkerObj.marker,
        modelTier: configuredTier,
        promptPackage,
        memorySection,
        roleSkillsSection,
      })
      return {
        pending: true,
        launch: {
          kind: 'coordinator',
          target: 'current',
          projectId,
          memberId,
          operationId: activeOp?.id ?? null,
          model: configuredTier,
          coordinatorMarker: coordMarkerObj.marker,
          captainMarker: captainMarkerObj.marker,
          message,
        },
      }
    }

    const activeTaskId = taskId ?? promptPackage?.task?.id ?? null
    const inheritedTaskSkills = collectTaskAndUpstreamSkills(ledger, projectId, activeTaskId, role, promptPackage?.task?.skills ?? [])
    const dependencyOutputs = collectCompletedDependencyOutputs(ledger, projectId, activeTaskId, role)
    const memoryObj = readWorkspaceMemory(project?.workspace, { ledger, acceptance })
    const memorySection = renderMemoryBrief(memoryObj, {
      includeSpecs: role === 'reviewer' || role === 'critic',
    })
    const effectiveSkillNames = collectEffectiveSkillNames({
      role,
      roleSkills: project?.settings?.roleSkills ?? {},
      taskSkills: inheritedTaskSkills,
    })
    const skillResolution = resolveMountedSkills({
      skillNames: effectiveSkillNames,
      workspace: project?.workspace ?? null,
      roots: skillRoots,
    })
    if (skillResolution.missing.length > 0) {
      throw new LedgerError('SKILL_MISSING', `显式挂载的技能规范缺失，无法派发：${skillResolution.missing.join(', ')}`)
    }
    const mountedNormativeRefs = [
      ...skillResolution.resolved.map((s) => ({
        kind: 'skill',
        name: s.name,
        source: s.source,
        contentDigest: s.contentDigest ?? null,
      })),
      ...(memoryObj.constitution && memoryObj.constitutionFile ? [{
        kind: 'constitution',
        name: memoryObj.constitutionFile,
        contentDigest: memoryObj.constitutionDigest ?? null,
      }] : []),
    ]
    if (attemptId && typeof ledger.recordAttemptContext === 'function') {
      const validRefs = mountedNormativeRefs
        .filter((r) => typeof r.contentDigest === 'string' && /^[0-9a-f]{64}$/iu.test(r.contentDigest))
        .map((r) => ({ kind: r.kind, name: r.name, contentDigest: r.contentDigest.toLowerCase() }))
      ledger.recordAttemptContext({ projectId, attemptId, normativeRefs: validRefs })
    }
    const skillsSection = renderMountedSkillsBrief({
      role,
      roleSkills: project?.settings?.roleSkills ?? {},
      taskSkills: inheritedTaskSkills,
      workspace: project?.workspace ?? null,
      roots: skillRoots,
      strict: true,
    })
    const memberMarkerObj = runtimeStore.createLaunchMarker({
      kind: 'member',
      projectId,
      memberId,
      role,
      attemptId,
      expectedAgentType: `specodev-${role}`,
    })
    const launchBrief = buildMemberLaunchBrief({
      role,
      projectId,
      memberId,
      attemptId,
      modelTier: configuredTier,
      memberMarker: memberMarkerObj.marker,
      promptPackage,
      dependencyOutputs,
      memorySection,
      skillsSection,
      mountedNormativeRefs,
    })
    return {
      pending: true,
      launch: {
        kind: 'member',
        mode: 'invoke_subagent',
        agentType: `specodev-${role}`,
        model: configuredTier,
        projectId,
        memberId,
        role,
        taskId,
        attemptId,
        generation,
        memberMarker: memberMarkerObj.marker,
        mountedNormativeRefs,
        launchBrief,
      },
    }
  }

  async function startMemberAgent({ projectId, memberId }) {
    return {
      memberId,
      projectId,
      status: 'reserved_pending_dispatch',
    }
  }

  function hasPersistentBinding(sessionId) {
    const binding = runtimeStore.getConversation(sessionId)
    return Boolean(binding && binding.kind === 'member' && binding.active)
  }

  async function bindPersistentAttempt({ sessionId, projectId, memberId, attemptId, runId = null, generation = null, snapshotId = null }) {
    runtimeStore.bindPersistentAttempt({
      sessionId,
      projectId,
      memberId,
      attemptId,
      runId,
      generation,
      snapshotId,
    })
    return { bound: true }
  }

  async function deliver({ sessionId, mode = 'queue', items = [] }) {
    const binding = runtimeStore.getConversation(sessionId)
    if (!binding || !binding.active) {
      throw new LedgerError('HOST_REJECTED', 'member session is not bound or has been stopped')
    }
    const persistent = runtimeStore.getPersistentAttempt(sessionId)
    const ticket = `msg-${randomUUID()}`
    let parsedPkg = null
    if (Array.isArray(items) && items[0]?.package && typeof items[0].package === 'object') {
      parsedPkg = items[0].package
    } else if (Array.isArray(items) && items[0]?.body) {
      const bodyStr = String(items[0].body)
      for (let pos = bodyStr.lastIndexOf('\n{'); pos >= 0; pos = bodyStr.lastIndexOf('\n{', pos - 1)) {
        try {
          const candidate = JSON.parse(bodyStr.slice(pos + 1))
          if (candidate && typeof candidate === 'object' && candidate.task) {
            parsedPkg = candidate
            break
          }
        } catch { /* keep scanning earlier newline boundaries */ }
      }
    }
    const project = ledger.getProject(binding.projectId)
    const member = ledger.getMember(binding.projectId, binding.memberId)
    const modelTier = member?.modelRoute?.model
      ?? project?.settings?.roleModels?.[binding.role]?.model
      ?? project?.settings?.defaultModel?.model
      ?? 'inherit'
    const dependencyOutputs = parsedPkg?.task?.id
      ? collectCompletedDependencyOutputs(ledger, binding.projectId, parsedPkg.task.id, binding.role)
      : []
    const memoryObj = readWorkspaceMemory(project?.workspace, { ledger, acceptance })
    const memorySection = renderMemoryBrief(memoryObj, {
      includeSpecs: binding.role === 'reviewer' || binding.role === 'critic',
    })
    let mountedNormativeRefs = []
    let inheritedDeliverSkills = parsedPkg?.task?.id
      ? collectTaskAndUpstreamSkills(ledger, binding.projectId, parsedPkg.task.id, binding.role, parsedPkg?.task?.skills ?? [])
      : (parsedPkg?.task?.skills ?? [])
    if (parsedPkg) {
      const effectiveNames = collectEffectiveSkillNames({
        role: binding.role,
        roleSkills: project?.settings?.roleSkills ?? {},
        taskSkills: inheritedDeliverSkills,
      })
      const skillRes = resolveMountedSkills({
        skillNames: effectiveNames,
        workspace: project?.workspace ?? null,
        roots: skillRoots,
      })
      if (skillRes.missing.length > 0) {
        runtimeStore.updateBindingAttempt({ conversationId: sessionId, attemptId: null })
        throw new LedgerError('SKILL_MISSING', `显式挂载的技能规范缺失，无法派发：${skillRes.missing.join(', ')}`)
      }
      mountedNormativeRefs = [
        ...skillRes.resolved.map((s) => ({
          kind: 'skill',
          name: s.name,
          source: s.source,
          contentDigest: s.contentDigest ?? null,
        })),
        ...(memoryObj.constitution && memoryObj.constitutionFile ? [{
          kind: 'constitution',
          name: memoryObj.constitutionFile,
          contentDigest: memoryObj.constitutionDigest ?? null,
        }] : []),
      ]
      const targetAttemptId = persistent?.attemptId ?? binding.attemptId
      if (targetAttemptId && typeof ledger.recordAttemptContext === 'function') {
        const validRefs = mountedNormativeRefs
          .filter((r) => typeof r.contentDigest === 'string' && /^[0-9a-f]{64}$/iu.test(r.contentDigest))
          .map((r) => ({ kind: r.kind, name: r.name, contentDigest: r.contentDigest.toLowerCase() }))
        ledger.recordAttemptContext({ projectId: binding.projectId, attemptId: targetAttemptId, normativeRefs: validRefs })
      }
    }
    const skillsSection = parsedPkg
      ? renderMountedSkillsBrief({
          role: binding.role,
          roleSkills: project?.settings?.roleSkills ?? {},
          taskSkills: inheritedDeliverSkills,
          workspace: project?.workspace ?? null,
          roots: skillRoots,
          strict: true,
        })
      : ''
    // I08: Reusing an already-bound persistent member session MUST NOT issue a new bindable launch marker.
    const reuseAttemptId = persistent?.attemptId ?? binding.attemptId
    const reuseHeader = `[specodev-reuse:${binding.memberId}:${reuseAttemptId ?? 'none'}]`
    const launchBrief = parsedPkg
      ? buildMemberLaunchBrief({
          role: binding.role,
          projectId: binding.projectId,
          memberId: binding.memberId,
          attemptId: reuseAttemptId,
          modelTier,
          memberMarker: reuseHeader,
          promptPackage: parsedPkg,
          dependencyOutputs,
          memorySection,
          skillsSection,
          mountedNormativeRefs,
        })
      : `${reuseHeader}\n${items.map((item) => item?.body ?? '').join('\n')}`
    return {
      messageId: ticket,
      mode,
      invocation: {
        mode: 'send_message',
        recipientSessionId: sessionId,
        agentType: `specodev-${binding.role}`,
        model: modelTier,
        attemptId: reuseAttemptId,
        mountedNormativeRefs,
        launchBrief,
      },
    }
  }

  const inFlightVerifications = new Set()

  function isProcessAlive(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false
    try {
      process.kill(pid, 0)
      return true
    } catch (err) {
      return err?.code === 'EPERM'
    }
  }

  function matchInFlight(entry, { projectId = null, attemptId = null, memberId = null, sessionId = null } = {}) {
    if (!projectId && !attemptId && !memberId && !sessionId) return false
    if (projectId && entry.projectId !== projectId) return false
    if (attemptId && entry.attemptId !== attemptId) return false
    if (memberId && entry.memberId !== memberId) return false
    if (sessionId && entry.sessionId !== sessionId) return false
    return true
  }

  function persistentOpenActivities({ projectId = null, attemptId = null, memberId = null } = {}) {
    if (!projectId || typeof ledger.listExecutionActivities !== 'function') return []
    try {
      const open = ledger.listExecutionActivities(projectId, {
        ...(attemptId ? { attemptId } : {}),
        ...(memberId ? { memberId } : {}),
        openOnly: true,
      })
      return open.filter((act) => {
        if (act.hostPid != null && !isProcessAlive(act.hostPid)) {
          // Process verified dead across restart — mark activity settled so it doesn't deadlock forever
          try {
            ledger.recordExecutionActivityEnd({
              projectId,
              id: act.id,
              state: 'unknown',
              exitProof: { source: 'pid_not_alive', hostPid: act.hostPid },
            })
          } catch { /* ignore */ }
          return false
        }
        return true
      })
    } catch {
      return []
    }
  }

  function hasInFlightVerification(filter = {}) {
    for (const entry of inFlightVerifications) {
      if (matchInFlight(entry, filter)) return true
    }
    if (filter.projectId && persistentOpenActivities(filter).length > 0) {
      return true
    }
    return false
  }

  function listInFlightVerificationAttempts(projectId = null) {
    const ids = new Set()
    for (const entry of inFlightVerifications) {
      if (!projectId || entry.projectId === projectId) ids.add(entry.attemptId)
    }
    if (projectId) {
      for (const act of persistentOpenActivities({ projectId })) {
        ids.add(act.attemptId)
      }
    }
    return [...ids]
  }

  function abortInFlightVerifications(filter = {}) {
    let aborted = 0
    for (const entry of inFlightVerifications) {
      if (matchInFlight(entry, filter)) {
        try { entry.controller.abort() } catch { /* ignore */ }
        if (entry.childPid && isProcessAlive(entry.childPid)) {
          try { process.kill(entry.childPid, 'SIGTERM') } catch { /* ignore */ }
        }
        aborted += 1
      }
    }
    if (filter.projectId) {
      for (const act of persistentOpenActivities(filter)) {
        if (act.hostPid && isProcessAlive(act.hostPid)) {
          try { process.kill(act.hostPid, 'SIGTERM') } catch { /* ignore */ }
          aborted += 1
        }
      }
    }
    return { aborted }
  }

  async function stopMember({ sessionId, projectId = null, attemptId = null, memberId = null } = {}) {
    abortInFlightVerifications({ projectId, attemptId, memberId, sessionId })
    if (typeof attemptId === 'string' && attemptId.length > 0) {
      runtimeStore.revokeLaunchMarkersByAttempt(attemptId)
    }
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      runtimeStore.revokeBySession(sessionId)
    }
    return { controlId: `stop-${randomUUID()}`, stopped: true }
  }

  async function runVerification(actor, { projectId, taskId, attemptId, snapshotId, commandId = null, background = false }) {
    const project = ledger.getProject(projectId)
    if (!project) throw new LedgerError('PROJECT_NOT_FOUND', 'project does not exist')
    // C10: Host adapter MUST enforce live verification capability authorization before spawning any command
    const caps = Array.isArray(project.authorization?.capabilities) ? project.authorization.capabilities : []
    if (!caps.includes('verification')) {
      throw new LedgerError('CAPABILITY_NOT_ALLOWED', 'project lacks authorized verification capability')
    }
    const task = ledger.getTask(projectId, taskId)
    if (!task) throw new LedgerError('TASK_NOT_FOUND', 'task does not exist')
    const attempt = ledger.getAttempt(projectId, attemptId)
    const member = ledger.getMember(projectId, actor.memberId)
    if (!attempt || attempt.taskId !== taskId || attempt.memberId !== actor.memberId
      || attempt.state !== 'active' || project.state !== 'running'
      || (project.runId && attempt.runId !== project.runId)
      || (member && ['pending', 'retired'].includes(member.retireState))) {
      throw new LedgerError('STALE_ATTEMPT', 'verification requires the current active task attempt')
    }
    const commands = Array.isArray(task.verifyCommands) ? task.verifyCommands : []
    if (commands.length === 0) {
      throw new LedgerError('VERIFICATION_MISSING', 'task declares no frozen verifyCommands')
    }
    const command = commandId
      ? commands.find((item) => item.id === commandId)
      : commands[0]
    if (!command) {
      throw new LedgerError('INVALID_INPUT', `unknown verifyCommand '${commandId}'`)
    }

    // Match recordSnapshot's requirement-wide manifest and ledger order.
    const reqTasks = ledger.listTasks(projectId).filter(item => item.requirementId === task.requirementId)
    const freezeRequirement = () => freezeExecution(project.workspace, reqTasks)
    const beforeFreeze = freezeRequirement()
    let resolvedSnapshot = ledger.getLatestSnapshot(projectId, task.requirementId)
    const existingInputs = resolvedSnapshot ? ledger.getSnapshotInputs(projectId, resolvedSnapshot.id) : null
    // F09 (S09-06): If a repair task was handed back AFTER resolvedSnapshot was frozen,
    // we MUST freeze a fresh post-handback snapshot so re-verification causally follows handback.
    const repairTaskIds = new Set(reqTasks.filter((t) => t.kind === 'repair').map((t) => t.id))
    const hasPostSnapshotRepairHandback = Boolean(resolvedSnapshot && repairTaskIds.size > 0
      && ledger.listAttempts(projectId).some((a) => repairTaskIds.has(a.taskId) && a.state === 'completed'
        && ((a.endedSeq != null && resolvedSnapshot.eventSeq != null && a.endedSeq > resolvedSnapshot.eventSeq)
          || (a.endedSeq == null && a.endedAt != null && resolvedSnapshot.capturedAt != null && a.endedAt > resolvedSnapshot.capturedAt))))
    if (!resolvedSnapshot
      || existingInputs?.digest !== beforeFreeze.digest
      || existingInputs?.commandsDigest !== beforeFreeze.commandsDigest
      || hasPostSnapshotRepairHandback) {
      const currentProject = ledger.getProject(projectId)
      const recorded = ledger.recordSnapshot({
        projectId,
        expectedRevision: currentProject.revision,
        requirementId: task.requirementId,
        id: `snap-${randomUUID()}`,
        repositoryRoot: project.workspace,
        headCommit: null,
        baseCommit: null,
        treeDigest: beforeFreeze.digest,
        dirtyDigest: beforeFreeze.commandsDigest,
      })
      resolvedSnapshot = recorded.snapshot
    }
    const resolvedSnapshotId = resolvedSnapshot.id
    const cwd = command.cwd
      ? canonicalPath(project.workspace, command.cwd, { directory: true })
      : canonicalPath(project.workspace, '.', { directory: true })
    const args = Array.isArray(command.args) ? command.args.map(String) : []
    const startedAt = clock()
    const envMeasurement = measureCommandEnvironment(command, { cwdForProbe: cwd })

    // B01: Bind the currently applicable normative set identity to execution facts.
    let initialNormativeSetDigest = null
    {
      const role = member?.role ?? (task.kind === 'review' || task.kind === 'verification' ? 'reviewer' : 'engineer')
      const liveNorm = resolveLiveNormativeRefsForReview({ ledger, projectId, reviewTask: task, role, skillRoots })
      if (Array.isArray(liveNorm?.missing) && liveNorm.missing.length > 0) {
        throw new LedgerError('NORMATIVE_MISSING', `mounted normative skill(s) missing or unreadable: ${liveNorm.missing.join(', ')}`)
      }
      initialNormativeSetDigest = computeNormativeSetDigest(liveNorm?.refs ?? [])
    }

    const controller = new AbortController()
    const activityId = `act-ver-${randomUUID()}`
    const inFlightEntry = {
      id: activityId,
      projectId,
      taskId,
      attemptId,
      memberId: actor.memberId ?? null,
      sessionId: actor.sessionId ?? null,
      commandId: command.id ?? null,
      startedAt,
      controller,
      childPid: null,
    }
    inFlightVerifications.add(inFlightEntry)
    if (typeof ledger.recordExecutionActivityStart === 'function') {
      try {
        ledger.recordExecutionActivityStart({
          id: activityId,
          projectId,
          attemptId,
          taskId,
          memberId: actor.memberId ?? 'unknown',
          kind: 'verification',
          operationId: command.id ?? null,
          hostPid: null,
        })
      } catch { /* ignore */ }
    }

    let resolveSpawned = null
    const spawnedPromise = new Promise((resolvePromise) => { resolveSpawned = resolvePromise })
    const executeAndFinalize = async () => {
      let exitCode = null
      let outcome = 'unknown'
      let rawOutput = ''
      let failureReason = null
      let spawnNotified = false
      const markSpawned = () => {
        if (spawnNotified) return
        spawnNotified = true
        try { resolveSpawned?.() } catch { /* ignore */ }
      }
      try {
        const runExecFileTracked = (exe, cmdArgs, opts) => new Promise((resolvePromise, rejectPromise) => {
          const child = execFile(exe, cmdArgs, opts, (error, stdout, stderr) => {
            if (error) {
              error.stdout = stdout
              error.stderr = stderr
              rejectPromise(error)
            } else {
              resolvePromise({ stdout, stderr, exitCode: 0 })
            }
          })
          if (Number.isSafeInteger(child?.pid) && child.pid > 0) {
            inFlightEntry.childPid = child.pid
            if (typeof ledger.recordExecutionActivityStart === 'function') {
              try {
                ledger.recordExecutionActivityStart({
                  id: activityId,
                  projectId,
                  attemptId,
                  taskId,
                  memberId: actor.memberId ?? 'unknown',
                  kind: 'verification',
                  operationId: command.id ?? null,
                  hostPid: child.pid,
                })
              } catch { /* ignore */ }
            }
          }
          markSpawned()
        })
        // F07: background verification uses a detached spawned process so killing the
        // host process does not tear down the still-running command. Output is still
        // collected to produce the host receipt if the host stays alive to completion.
        const runDetachedSpawnTracked = (exe, cmdArgs, opts) => new Promise((resolvePromise, rejectPromise) => {
          let settled = false
          let stdout = ''
          let stderr = ''
          let timer = null
          const child = spawn(exe, cmdArgs, {
            cwd: opts.cwd,
            env: opts.env ?? process.env,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            detached: true,
          })
          if (Number.isSafeInteger(child?.pid) && child.pid > 0) {
            inFlightEntry.childPid = child.pid
            if (typeof ledger.recordExecutionActivityStart === 'function') {
              try {
                ledger.recordExecutionActivityStart({
                  id: activityId,
                  projectId,
                  attemptId,
                  taskId,
                  memberId: actor.memberId ?? 'unknown',
                  kind: 'verification',
                  operationId: command.id ?? null,
                  hostPid: child.pid,
                })
              } catch { /* ignore */ }
            }
          }
          markSpawned()
          const cleanup = () => {
            if (timer) clearTimeout(timer)
            try { opts.signal?.removeEventListener?.('abort', onAbort) } catch { /* ignore */ }
          }
          const fail = (error) => {
            if (settled) return
            settled = true
            cleanup()
            rejectPromise(error)
          }
          const onAbort = () => {
            try { child.kill('SIGTERM') } catch { /* ignore */ }
            const err = new Error('aborted')
            err.name = 'AbortError'
            err.code = 'ABORT_ERR'
            fail(err)
          }
          if (opts.signal?.aborted) {
            onAbort()
            return
          }
          try { opts.signal?.addEventListener?.('abort', onAbort, { once: true }) } catch { /* ignore */ }
          if (Number.isFinite(opts.timeout) && opts.timeout > 0) {
            timer = setTimeout(() => {
              try { child.kill('SIGTERM') } catch { /* ignore */ }
              const err = new Error('timed out')
              err.killed = true
              err.code = 'ETIMEDOUT'
              fail(err)
            }, opts.timeout)
            try { timer.unref?.() } catch { /* ignore */ }
          }
          child.stdout?.setEncoding?.('utf8')
          child.stderr?.setEncoding?.('utf8')
          child.stdout?.on('data', (chunk) => { if (stdout.length < 2 * 1024 * 1024) stdout += String(chunk) })
          child.stderr?.on('data', (chunk) => { if (stderr.length < 2 * 1024 * 1024) stderr += String(chunk) })
          child.once('error', (error) => fail(error))
          child.once('close', (code) => {
            if (settled) return
            if (code === 0) {
              settled = true
              cleanup()
              resolvePromise({ stdout, stderr, exitCode: 0 })
              return
            }
            const err = new Error(`process exited with code ${code}`)
            err.code = typeof code === 'number' ? code : 1
            err.stdout = stdout
            err.stderr = stderr
            fail(err)
          })
          try { child.unref() } catch { /* ignore */ }
        })
        const defaultExec = async (exe, cmdArgs, opts) => {
          if (opts?.detached === true) {
            if (process.platform === 'win32') {
              const lower = String(exe).trim().toLowerCase()
              if (lower === 'node' || lower === 'node.exe') {
                return runDetachedSpawnTracked(process.execPath, cmdArgs, {
                  ...opts,
                  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
                })
              }
            }
            return runDetachedSpawnTracked(exe, cmdArgs, opts)
          }
          if (process.platform === 'win32') {
            const lower = String(exe).trim().toLowerCase()
            if (lower === 'node' || lower === 'node.exe') {
              return runExecFileTracked(process.execPath, cmdArgs, {
                ...opts,
                env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
                shell: false,
                maxBuffer: 2 * 1024 * 1024,
                windowsHide: true,
              })
            }
            if (lower === 'npm' || lower === 'npm.cmd' || lower === 'npx' || lower === 'npx.cmd') {
              const nvmNode24 = join(process.env.LOCALAPPDATA || '', 'nvm', 'v24.18.0')
              const agyBin = join(process.env.APPDATA || '', 'Antigravity', 'bin')
              const extraDirs = [nvmNode24, agyBin].filter((d) => d && existsSync(d))
              const nextPath = extraDirs.length > 0 ? `${extraDirs.join(';')};${process.env.PATH || ''}` : process.env.PATH
              const bin = lower.startsWith('npx') ? 'npx.cmd' : 'npm.cmd'
              return runExecFileTracked('cmd.exe', ['/d', '/s', '/c', bin, ...cmdArgs], {
                ...opts,
                env: { ...process.env, PATH: nextPath },
                shell: false,
                maxBuffer: 2 * 1024 * 1024,
                windowsHide: true,
              })
            }
          }
          return runExecFileTracked(exe, cmdArgs, {
            ...opts,
            shell: false,
            maxBuffer: 2 * 1024 * 1024,
            windowsHide: true,
          })
        }
        const execFn = execCommand ?? defaultExec
        const effectiveTimeoutMs = Number.isSafeInteger(command.timeoutMs) && command.timeoutMs > 0
          ? command.timeoutMs
          : DEFAULT_VERIFY_TIMEOUT_MS
        // F12 / B05: Verify declared constraints against measured runtime/tool values before spawning.
        const constraintViolations = []
        const ec = envMeasurement.envConstraints
        if (ec) {
          if (typeof ec.platform === 'string' && ec.platform.toLowerCase() !== process.platform.toLowerCase()) {
            constraintViolations.push(`platform expected ${ec.platform}, actual ${process.platform}`)
          }
          if (typeof ec.arch === 'string' && ec.arch.toLowerCase() !== process.arch.toLowerCase()) {
            constraintViolations.push(`arch expected ${ec.arch}, actual ${process.arch}`)
          }
          if (typeof ec.nodeVersion === 'string' && !compareVersion(ec.nodeVersion, process.version)) {
            constraintViolations.push(`nodeVersion expected ${ec.nodeVersion}, actual ${process.version}`)
          }
          if (typeof ec.runtime === 'string') {
            const rtLower = ec.runtime.toLowerCase()
            const okRt = (rtLower === 'node' || rtLower === 'node24') && process.version.startsWith('v24.')
              || (rtLower === 'node18' && process.version.startsWith('v18.'))
              || (rtLower === 'node20' && process.version.startsWith('v20.'))
              || (rtLower === 'node22' && process.version.startsWith('v22.'))
            if (!okRt) constraintViolations.push(`runtime expected ${ec.runtime}, actual node ${process.version}`)
          }
          if (typeof ec.toolVersion === 'string') {
            if (envMeasurement.toolVersionError) {
              constraintViolations.push(envMeasurement.toolVersionError)
            } else if (!compareVersion(ec.toolVersion, envMeasurement.toolVersion)) {
              constraintViolations.push(`toolVersion expected ${ec.toolVersion}, actual ${envMeasurement.toolVersion}`)
            }
          }
        }
        if (constraintViolations.length > 0) {
          outcome = 'start_failed'
          exitCode = null
          failureReason = `environment constraint unsatisfied: ${constraintViolations.join('; ')}`
          markSpawned()
        } else {
          const out = await execFn(command.executable, args, {
            cwd,
            timeout: effectiveTimeoutMs,
            signal: controller.signal,
            // Pending background verification must remain an independently observable
            // child process when the host is interrupted (F07); foreground commands stay attached.
            ...(background === true ? { detached: true } : {}),
          })
          exitCode = typeof out?.exitCode === 'number' ? out.exitCode : 0
          outcome = 'exited'
          rawOutput = [out?.stdout ?? '', out?.stderr ?? ''].filter(Boolean).join('\n')
          markSpawned()
        }
      } catch (error) {
        rawOutput = [error?.stdout ?? '', error?.stderr ?? '', error?.message ?? ''].filter(Boolean).join('\n')
        const isSpawnError = !controller.signal.aborted
          && error?.name !== 'AbortError'
          && error?.code !== 'ABORT_ERR'
          && !error?.killed
          && error?.signal !== 'SIGTERM'
          && error?.code !== 'ETIMEDOUT'
          && (
            ['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOTDIR', 'E2BIG', 'ENOEXEC', 'ERR_INVALID_ARG_VALUE', 'ERR_INVALID_ARG_TYPE'].includes(error?.code)
            || (typeof error?.syscall === 'string' && error.syscall.toLowerCase().startsWith('spawn'))
            || (typeof error?.errno === 'number' && error?.status === undefined && error?.signal == null && typeof error?.code !== 'number')
          )
        if (controller.signal.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
          outcome = 'cancelled'
          exitCode = null
        } else if (isSpawnError) {
          outcome = 'start_failed'
          exitCode = null
          const codeLabel = typeof error?.code === 'string' ? error.code : (typeof error?.errno === 'number' ? `ERRNO_${error.errno}` : 'SPAWN_FAILED')
          failureReason = `process failed to start (${codeLabel}): ${redactSensitiveText(String(error?.message ?? 'spawn error')).slice(0, 240)}`
        } else if (error?.killed || error?.signal === 'SIGTERM' || error?.code === 'ETIMEDOUT') {
          outcome = 'timed_out'
          exitCode = null
        } else if (typeof error?.code === 'number') {
          outcome = 'exited'
          exitCode = error.code
        } else {
          outcome = 'start_failed'
          exitCode = null
          failureReason = `process execution failed before exit: ${redactSensitiveText(String(error?.message ?? 'unknown error')).slice(0, 240)}`
        }
        markSpawned()
      } finally {
        inFlightVerifications.delete(inFlightEntry)
        if (!disposed && typeof ledger.recordExecutionActivityEnd === 'function') {
          try {
            ledger.recordExecutionActivityEnd({
              projectId,
              id: activityId,
              state: outcome === 'cancelled' ? 'cancelled' : (outcome === 'exited' ? 'exited' : 'failed'),
              exitProof: { outcome, exitCode, hostPid: inFlightEntry.childPid ?? null },
            })
          } catch { /* ignore */ }
        }
      }
      if (disposed) return null
      const endedAt = Math.max(clock(), startedAt)
      const afterFreeze = freezeRequirement()
      if (afterFreeze.digest !== beforeFreeze.digest || afterFreeze.commandsDigest !== beforeFreeze.commandsDigest) {
        outcome = 'unknown'
      }
      // Never certify a verification whose attempt, run, member, capability, or project was stopped/reassigned/retired/revoked mid-flight.
      let latestProject = null
      let latestAttempt = null
      let latestMember = null
      try {
        latestProject = ledger.getProject(projectId)
        latestAttempt = ledger.getAttempt(projectId, attemptId)
        latestMember = ledger.getMember(projectId, actor.memberId)
      } catch {
        return null
      }
      const latestCaps = Array.isArray(latestProject?.authorization?.capabilities) ? latestProject.authorization.capabilities : []
      if (controller.signal.aborted || !latestProject || latestProject.state !== 'running'
        || !latestCaps.includes('verification')
        || !latestAttempt || latestAttempt.state !== 'active'
        || (latestProject.runId && latestAttempt.runId !== latestProject.runId)
        || (latestMember && ['pending', 'retired'].includes(latestMember.retireState))) {
        outcome = 'cancelled'
        exitCode = null
      }
      // A normative file change during execution invalidates the result.
      try {
        const roleNow = latestMember?.role ?? (task.kind === 'review' || task.kind === 'verification' ? 'reviewer' : 'engineer')
        const normNow = resolveLiveNormativeRefsForReview({ ledger, projectId, reviewTask: task, role: roleNow, skillRoots })
        if ((normNow?.missing?.length ?? 0) > 0 || computeNormativeSetDigest(normNow?.refs ?? []) !== initialNormativeSetDigest) {
          outcome = 'unknown'
        }
      } catch {
        outcome = 'unknown'
      }

      const sanitized = sanitizeLogText(rawOutput)
      const logId = randomUUID()
      const relativePath = `verify-${logId}.log`
      mkdirSync(evidenceStore.artifactRoot, { recursive: true })
      const absLogPath = resolve(evidenceStore.artifactRoot, relativePath)
      const logBytes = Buffer.from(sanitized, 'utf8')
      writeFileSync(absLogPath, logBytes)
      const logHash = createHash('sha256').update(logBytes).digest('hex')

      const commandDigest = computeVerifyCommandDigest(command)
      const envDigest = envMeasurement.digest
      const reqSpecVersion = ledger.getRequirement(projectId, task.requirementId)?.specVersion ?? 1
      const evidenceId = evidenceStore.captureRuntimeReceipt({
        projectId,
        taskId,
        attemptId,
        sessionId: actor.sessionId ?? null,
        snapshotId: resolvedSnapshotId,
        commandId: command.id ?? null,
        commandDigest,
        envDigest,
        inputsDigest: beforeFreeze.digest,
        specVersion: reqSpecVersion,
        normativeSetDigest: initialNormativeSetDigest,
        startedAt,
        endedAt,
        exitCode,
        outcome,
        ...(failureReason ? { failureReason } : {}),
        contentDigest: sha256({ commandId: command.id ?? null, commandDigest, inputsDigest: beforeFreeze.digest, exitCode, logHash }),
        artifactRefs: [{
          id: 'verify-log',
          relativePath,
          sha256: logHash,
          sizeBytes: logBytes.length,
          mediaType: 'text/plain',
        }],
      })
      const receipt = evidenceStore.get(evidenceId)
      return {
        result: {
          evidenceId,
          snapshotId: resolvedSnapshotId,
          status: receipt?.status ?? 'unknown',
          outcome,
          exitCode,
          commandId: command.id ?? null,
          inputsDigest: beforeFreeze.digest,
          envDigest,
          normativeSetDigest: initialNormativeSetDigest,
          observedEnv: envMeasurement.observedEnv,
          ...(failureReason ? { failureReason } : {}),
          contentDigest: receipt?.contentDigest ?? null,
          artifactRefs: receipt?.artifactRefs ?? [],
          outputPreview: sanitized.slice(0, 800),
        },
      }
    }

    const finalPromise = executeAndFinalize()
    finalPromise.catch(() => {})
    if (background === true) {
      const raced = await Promise.race([
        finalPromise.then((settled) => ({ kind: 'settled', settled })),
        spawnedPromise.then(() => ({ kind: 'spawned' })),
        new Promise((resolvePromise) => setTimeout(() => resolvePromise({ kind: 'timeout' }), 150)),
      ])
      if (raced.kind === 'settled') {
        return raced.settled ?? { result: { outcome: 'unknown', status: 'unknown', snapshotId: resolvedSnapshotId, commandId: command.id ?? null } }
      }
      return {
        result: {
          operationId: activityId,
          activityId,
          background: true,
          pending: true,
          snapshotId: resolvedSnapshotId,
          commandId: command.id ?? null,
          outcome: 'running',
          status: 'unknown',
          inputsDigest: beforeFreeze.digest,
          envDigest: envMeasurement.digest,
          normativeSetDigest: initialNormativeSetDigest,
          observedEnv: envMeasurement.observedEnv,
        },
        activityId,
      }
    }
    const settled = await finalPromise
    return settled ?? {
      result: { outcome: 'unknown', status: 'unknown', snapshotId: resolvedSnapshotId, commandId: command.id ?? null },
    }
  }

  async function runGit({ args, cwd }) {
    if (!Array.isArray(args) || args.length === 0 || !ALLOWED_GIT_SUBCOMMANDS.has(args[0])) {
      throw new LedgerError('INVALID_INPUT', 'unsupported git subcommand')
    }
    try {
      const { stdout, stderr } = await execFileAsync('git', args.map(String), {
        cwd: resolve(cwd),
        shell: false,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      })
      return { exitCode: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }
    } catch (error) {
      return {
        exitCode: typeof error?.code === 'number' ? error.code : 1,
        stdout: String(error?.stdout ?? ''),
        stderr: String(error?.stderr ?? error?.message ?? ''),
      }
    }
  }

  /**
   * F05 (S04-02 / S10-06): Pre-flight normative check BEFORE starting or resuming a project
   * into `running`. Validates every mounted role skill across ALL roles plus every non-cancelled
   * task's effective skills (including superseded ancestors). Throws SKILL_MISSING without
   * mutating project state if any mandatory skill is missing or unreadable.
   */
  function verifyProjectNormativeReadiness(projectId) {
    const project = ledger.getProject(projectId)
    if (!project) return { ok: true, missing: [], resolved: [] }
    const requiredSkills = new Set()
    const roleSkills = project.settings?.roleSkills ?? {}
    for (const list of Object.values(roleSkills)) {
      if (Array.isArray(list)) {
        for (const sk of list) {
          if (typeof sk === 'string' && sk.trim()) requiredSkills.add(sk.trim())
        }
      }
    }
    const allTasks = ledger.listTasks(projectId)
    const tasksById = new Map(allTasks.map((t) => [t.id, t]))
    for (const t of allTasks) {
      if (t.state === 'cancelled') continue
      for (const sk of collectEffectiveTaskAndAncestorSkills(tasksById, t)) {
        requiredSkills.add(sk)
      }
    }
    if (requiredSkills.size === 0) return { ok: true, missing: [], resolved: [] }
    const res = resolveMountedSkills({
      skillNames: [...requiredSkills],
      workspace: project.workspace ?? null,
      roots: skillRoots,
    })
    if (res.missing.length > 0) {
      throw new LedgerError(
        'SKILL_MISSING',
        `显式挂载的必需技能规范缺失或不可读，拒绝进入运行态：${res.missing.join(', ')}`,
      )
    }
    return { ok: true, missing: [], resolved: res.resolved }
  }

  function resolveCurrentInputsDigest({ projectId, requirement = null, target = null } = {}) {
    const project = ledger.getProject(projectId)
    if (!project) return null
    const requirementId = target?.requirementId ?? requirement?.id ?? project.activeRequirementId
    if (!requirementId) return null
    const reqTasks = ledger.listTasks(projectId).filter((item) => item.requirementId === requirementId)
    return freezeExecution(project.workspace, reqTasks).digest
  }

  function resolveCurrentEnvDigest({ projectId, row = null, target = null } = {}) {
    let task = target
    if (!task && row?.taskId) {
      try { task = ledger.getTask(projectId, row.taskId) } catch { task = null }
    }
    const command = task?.verifyCommands?.find((c) => c.id === row?.commandId) ?? null
    return computeObservedEnvDigest(command)
  }

  return {
    version: 'antigravity-2.39',
    capabilities,
    readiness,
    markDisposed,
    listModelCatalog,
    listSkillCatalog,
    verifyProjectNormativeReadiness,
    sessionIsLive,
    currentSessionWorkspace,
    resolveSessionStart,
    resolveSessionActor,
    resolveActor,
    startMember,
    startMemberAgent,
    hasPersistentBinding,
    bindPersistentAttempt,
    deliver,
    stopMember,
    hasInFlightVerification,
    listInFlightVerificationAttempts,
    abortInFlightVerifications,
    runVerification,
    resolveCurrentInputsDigest,
    resolveCurrentEnvDigest,
    runGit,
    captureInputs,
  }
}

export { ANTIGRAVITY_MODEL_TIERS }
