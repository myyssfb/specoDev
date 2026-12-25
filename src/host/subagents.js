import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'

import { CONTRACT_VERSION, LedgerError, MEMBER_ROLES, isPlainObject, sha256 } from '../core/contracts.js'
import { captureInputs, freezeExecution, canonicalPath } from '../core/execution.js'
import { createVerificationRunner } from './verification.js'

/**
 * DSH host adapter.
 *
 * The adapter deliberately consumes injected ports (the Cordis context or the
 * explicit `ports` object) instead of deep-importing unpublished upstream
 * modules. Every capability is reported as supported | unsupported | unverified
 * and a missing necessary capability fails closed with HOST_UNSUPPORTED instead
 * of pretending a member, route or Git operation exists.
 */

export class HostUnsupportedError extends Error {
  constructor(message, diagnostics = []) {
    super(message)
    this.name = 'HostUnsupportedError'
    this.code = 'HOST_UNSUPPORTED'
    this.diagnostics = diagnostics
  }
}

function supported(value) {
  return value === undefined || value === null ? 'unsupported' : 'supported'
}

function resolveVersion(ctx, explicit) {
  const fromContext = typeof ctx?.get === 'function'
    ? [ctx.get('version'), ctx.get('dshVersion')]
    : []
  const candidates = [explicit, ...fromContext, process.env.DSH_VERSION, process.env.DSH_APP_VERSION]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(candidate)) return candidate
  }
  return 'unknown'
}

function text(value, label, maximum) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maximum) {
    throw new LedgerError('INVALID_INPUT', `${label} must be a non-empty string of at most ${maximum} characters`)
  }
  return value.trim()
}

function isInside(root, candidate) {
  return candidate === root || candidate.startsWith(`${root}${root.includes('/') ? '/' : '\\'}`)
}

export function createHostAdapter({ ctx = {}, ledger, evidenceStore, ports = {}, version } = {}) {
  if (!ledger || typeof ledger.getProject !== 'function' || typeof ledger.getMember !== 'function') {
    throw new LedgerError('INVALID_INPUT', 'createHostAdapter requires the ledger member/project interface')
  }
  const service = (name) => {
    if (typeof ctx?.get === 'function') return ctx.get(name)
    return ctx?.[name]
  }
  const subagents = ports.subagents ?? service('subagents') ?? service('subagent') ?? null
  const gitPort = ports.gitExecutor ?? service('gitExecutor') ?? service('commands') ?? null
  const events = ports.events ?? service('events') ?? null
  const tools = ports.tools ?? service('tools') ?? null
  const connection = ports.connection ?? service('connection') ?? null
  const layout = ports.layout ?? service('layout') ?? null
  const shell = ports.shell ?? service('shell') ?? null
  const agents = ports.agents ?? service('agents') ?? null
  const workingDirectory = ports.workingDirectory ?? service('workingDirectory') ?? null
  const jobs = ports.jobs ?? service('jobs') ?? null
  const llmPort = ports.llm ?? null
  const parentAgent = ports.parentAgent ?? null
  const parentSessionId = ports.parentSessionId ?? null
  let providerName = ports.providerName ?? null
  const realRuntime = typeof subagents?.registerProvider === 'function' && typeof subagents?.getProvider === 'function'
  const resolvedVersion = resolveVersion(ctx, version ?? ports.version)
  const promptBuilder = typeof ports.promptBuilder === 'function' ? ports.promptBuilder : null

  let control = null
  let disposed = false
  const bindings = new Map()
  const quiescentReceipts = new WeakSet()
  const listeners = new Set()
  const guardDisposers = new Map()
  const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor'])
  const COMMAND_TOOLS = new Set(['bash', 'pwsh', 'terminal', 'shell', 'run_code', 'execute', 'process', 'kill', 'job_kill'])
  const READ_TOOLS = new Set(['read', 'grep', 'glob', 'ls', 'list_dir'])
  const AUTODEV_READ = ['autodev_snapshot']
  const trustedDefinitions = new Map()
  const processProducers = new Map()
  for (const name of [...READ_TOOLS, ...WRITE_TOOLS]) {
    const definition = typeof tools?.get === 'function' ? tools.get(name) : undefined
    if (definition) trustedDefinitions.set(name, definition)
  }
  const knownSessions = new Set()
  for (const project of ledger.listProjects()) {
    for (const member of ledger.listMembers(project.id)) if (member.sessionId) knownSessions.add(member.sessionId)
    for (const attempt of ledger.listAttempts(project.id)) if (attempt.sessionId) knownSessions.add(attempt.sessionId)
  }
  const ROLE_ALLOW = new Map([
    // The captain coordinates read-only: no session-todo/file/command tool is
    // in its capability set (architecture §6).
    ['captain', new Set([...READ_TOOLS, ...AUTODEV_READ,
      'autodev_plan', 'autodev_task', 'autodev_dispatch', 'autodev_guidance', 'autodev_review', 'autodev_team'])],
    ['engineer', new Set([...READ_TOOLS, ...WRITE_TOOLS, ...AUTODEV_READ,
      'autodev_plan', 'autodev_task', 'autodev_guidance', 'autodev_review', 'autodev_verify', 'todo_write'])],
    ['reviewer', new Set([...READ_TOOLS, ...AUTODEV_READ,
      'autodev_review', 'autodev_task', 'autodev_guidance', 'autodev_verify', 'todo_write'])],
    ['critic', new Set([...READ_TOOLS, ...AUTODEV_READ,
      'autodev_review', 'autodev_task', 'autodev_guidance', 'autodev_verify', 'todo_write'])],
  ])
  let defaultGuardDisposer = null
  let pendingActivations = 0
  const parentAgents = new Set()
  const executionCaptures = new WeakMap()
  const captureByCall = new Map()

  function agentSessionId(agent) {
    return agent?.session?.header?.id ?? agent?.session?.id ?? agent?.id ?? null
  }

  function bindingForAgent(agent) {
    const id = agentSessionId(agent)
    return id === null ? undefined : bindings.get(id)
  }

  function canonicalScopePath(workspace, candidate) {
    if (typeof candidate !== 'string' || candidate.trim().length === 0 ||
        candidate.includes('\0') || /^[A-Za-z]:(?![\\/])/u.test(candidate)) return null
    let root
    try {
      root = realpathSync.native(resolve(workspace))
    } catch {
      return null
    }
    const absolute = isAbsolute(candidate) ? resolve(candidate) : resolve(root, candidate)
    let realTarget
    try {
      if (existsSync(absolute)) {
        realTarget = realpathSync.native(absolute)
      } else {
        // Resolve the nearest existing parent so a directory junction/symlink
        // cannot redirect a not-yet-created file outside the project root.
        let parent = resolve(absolute, '..')
        const tail = [absolute.slice(parent.length).replace(/^[\\/]/u, '')]
        while (!existsSync(parent)) {
          const next = resolve(parent, '..')
          if (next === parent) return null
          tail.unshift(parent.slice(next.length).replace(/^[\\/]/u, ''))
          parent = next
        }
        realTarget = resolve(realpathSync.native(parent), ...tail)
      }
    } catch {
      return null
    }
    const rel = relative(root, realTarget)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null
    const normalized = rel.replaceAll('\\', '/')
    if (process.platform === 'win32' && normalized.split('/').some((segment) => segment.includes(':'))) return null
    return normalized
  }

  function pathAllowed(task, workspace, candidate) {
    const normalized = canonicalScopePath(workspace, candidate)
    if (normalized === null) return false
    const caseFold = process.platform === 'win32'
    const scope = (task?.inScope ?? []).map((item) => {
      const value = canonicalScopePath(workspace, item)
      return value ?? String(item).replaceAll('\\', '/').replace(/^\.\//u, '')
    })
    return scope.some((item) => (caseFold ? item.toLowerCase() === normalized.toLowerCase() : item === normalized))
  }

  function guardWriteArguments(exec, task, workspace) {
    if (exec.name === 'write' || exec.name === 'edit' || exec.name === 'str_replace_editor') {
      const path = exec.arguments?.file_path
      if (typeof path !== 'string' || path.length === 0) return 'write tools require a non-empty file_path'
      return pathAllowed(task, workspace, path) ? undefined : 'the file is outside the task file responsibility'
    }
    if (exec.name === 'apply_patch') {
      const input = exec.arguments?.input
      if (typeof input !== 'string' || input.length === 0) return 'apply_patch requires patch input'
      const paths = [...input.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gmu)].map((match) => match[1].trim())
      const moves = [...input.matchAll(/^\*\*\* Move to: (.+)$/gmu)].map((match) => match[1].trim())
      const all = [...paths, ...moves]
      if (all.length === 0) return 'apply_patch contains no verifiable file path'
      return all.every((path) => pathAllowed(task, workspace, path))
        ? undefined : 'the patch touches a file outside the task file responsibility'
    }
    return undefined
  }

  function persistentIdentity(sessionId) {
    if (knownSessions.has(sessionId)) return true
    for (const project of ledger.listProjects()) {
      if (ledger.listMembers(project.id).some(member => member.sessionId === sessionId) || ledger.listAttempts(project.id).some(attempt => attempt.sessionId === sessionId)) {
        knownSessions.add(sessionId); return true
      }
    }
    return false
  }

  function assertBinding(binding, agent) {
    if (!binding || disposed || binding.ready === false || binding.revoked) throw new LedgerError('STALE_ATTEMPT', 'managed execution is not admitted')
    if (agent) {
      if (agentSessionId(agent) !== binding.sessionId) throw new LedgerError('FORBIDDEN', 'execution session mismatch')
      if (binding.agent === undefined || binding.agent === null) {
        if (realRuntime) throw new LedgerError('FORBIDDEN', 'managed Agent initialization is incomplete')
        binding.agent = agent
      }
      if (binding.agent !== agent || (typeof agents?.get === 'function' && agents.get(binding.sessionId) !== agent)) throw new LedgerError('FORBIDDEN', 'execution requires the exact live Agent')
    }
    return ledger.assertExecutionLease(binding)
  }

  function trustTool(definition) {
    if (!definition || typeof definition.name !== 'string' || typeof definition.execute !== 'function') throw new LedgerError('INVALID_INPUT', 'a trusted tool definition is required')
    trustedDefinitions.set(definition.name, definition)
  }

  // Host-local capability registration. This is not a model tool or HTTP action.
  function registerProcessProducer({ name, definition, readResult }) {
    if (!definition || definition.name !== name || typeof readResult !== 'function' || tools?.get?.(name) !== definition) throw new LedgerError('INVALID_INPUT', 'producer must identify its exact registered global definition')
    if (processProducers.has(name)) throw new LedgerError('TOOL_EXISTS', 'producer already registered')
    processProducers.set(name, { definition, readResult }); trustTool(definition)
    return () => { processProducers.delete(name); trustedDefinitions.delete(name) }
  }

  function roleGuard(exec) {
    try {
      const id = agentSessionId(exec?.agent)
      const binding = bindingForAgent(exec?.agent)
      if (!binding) return id && (pendingByChildId.has(id) || persistentIdentity(id)) ? 'managed session is fenced pending current initialization' : undefined
      const { project, attempt, task } = assertBinding(binding, exec.agent)
      const role = binding.role
      const allowed = ROLE_ALLOW.get(role)
      if (!allowed) return 'the managed member role is not recognized'
      if (COMMAND_TOOLS.has(exec.name)) return 'arbitrary command execution is not available to managed members'
      const producer = processProducers.get(exec.name)
      if (!allowed.has(exec.name) && !(producer && ['engineer', 'reviewer', 'critic'].includes(role))) {
        return `the tool "${String(exec.name)}" is not in the managed role capability set for ${role}`
      }
      const actual = tools?.get?.(exec.name, exec.agent, exec.toolSet)
      if (!actual || trustedDefinitions.get(exec.name) !== actual) return 'the tool definition is unknown or shadowed'
      if (WRITE_TOOLS.has(exec.name)) {
        if (role !== 'engineer') return 'this role is read-only'
        if (!attempt?.restatement) return 'restate the task scope before writing files'
        const authorized = Array.isArray(project.authorization?.capabilities)
          ? project.authorization.capabilities
          : []
        if (!authorized.includes('workspace_write')) return 'workspace_write authorization is required before writing files'
        return guardWriteArguments(exec, task, project.workspace)
      }
      return undefined
    } catch { return 'the current execution lease is unavailable or no longer active' }
  }

  if (tools && typeof tools.guard === 'function') {
    try {
      const disposer = tools.guard(roleGuard)
      defaultGuardDisposer = typeof disposer === 'function' ? disposer : () => {}
    } catch {
      defaultGuardDisposer = null
    }
  }

  function captureExecution(exec) {
    const producer = processProducers.get(exec?.name)
    if (!producer) return
    const binding = bindingForAgent(exec.agent)
    const { project, attempt, task } = assertBinding(binding, exec.agent)
    if (!attempt || !task) return
    const snapshot = binding.snapshotId ? ledger.getSnapshot(project.id, binding.snapshotId) : ledger.getLatestSnapshot(project.id, task.requirementId)
    if (!snapshot || snapshot.requirementId !== task.requirementId) return
    const capture = {
      binding, attempt: { ...attempt }, snapshot, producer, startedAt: Date.now(),
      callId: exec.callId, commandId: null, agent: exec.agent,
      inputs: captureInputs(project.workspace, task.verifyCommands),
    }
    executionCaptures.set(exec, capture)
    return capture
  }

  function normalizeToolReceipt(exec, result) {
    const capture = executionCaptures.get(exec)
    if (!capture) return null
    const { binding, attempt, snapshot } = capture
    let outcome = 'unknown', exitCode = null
    try {
      const { project, task } = assertBinding(binding, capture.agent)
      const latest = ledger.getLatestSnapshot(project.id, task.requirementId)
      const unchanged = latest?.id === snapshot.id && captureInputs(project.workspace, task.verifyCommands).digest === capture.inputs.digest
      const actualDefinition = tools?.get?.(exec.name, exec.agent, exec.toolSet)
      if (unchanged && !result.isError && actualDefinition === capture.producer.definition) {
        const value = capture.producer.readResult(result.value)
        if (value?.timedOut) outcome = 'timed_out'
        else if (value?.aborted || value?.signal || value?.sandbox?.denied || value?.sandbox?.runnerFailed) outcome = 'cancelled'
        else if (Number.isInteger(value?.exitCode)) { outcome = 'exited'; exitCode = value.exitCode }
      }
    } catch { /* stale or unverifiable input remains unknown for the original snapshot */ }
    executionCaptures.delete(exec)
    return { execution: {
      projectId: binding.projectId, taskId: attempt.taskId, attemptId: attempt.id,
      sessionId: binding.sessionId, snapshotId: snapshot.id, toolCallId: capture.callId,
      commandId: capture.commandId, startedAt: capture.startedAt,
    }, result: { outcome, exitCode, endedAt: Date.now(), contentDigest: capture.inputs.digest } }
  }

  const toolEventTarget = typeof ctx?.on === 'function'
    ? ctx
    : (events && typeof events.on === 'function' ? events : null)
  const toolEventDisposers = []
  if (toolEventTarget !== null) {
    const onExecute = async (exec, next) => {
      try { captureExecution(exec) } catch { /* capture failure is reported at result time */ }
      return next()
    }
    toolEventTarget.on('tools/execute', onExecute)
    toolEventDisposers.push(() => {
      if (typeof toolEventTarget.off === 'function') toolEventTarget.off('tools/execute', onExecute)
      else if (typeof toolEventTarget.removeListener === 'function') toolEventTarget.removeListener('tools/execute', onExecute)
    })
  }

  const pendingByChildId = new Map()
  if (typeof ctx?.on === 'function') {
    const onAgentCreated = (event) => {
      const agent = event?.agent ?? event
      const childId = agent?.id ?? agent?.session?.header?.id
      if (typeof childId !== 'string') return
      let reservation = pendingByChildId.get(childId)
      if (reservation === undefined) {
        if (!persistentIdentity(childId)) return
        for (const project of ledger.listProjects()) {
          const member = ledger.listMembers(project.id).find(item => item.sessionId === childId)
          if (member) reservation = { projectId: project.id, memberId: member.id, role: member.role, attemptId: member.currentAttemptId, runId: null, ready: false, revoked: true }
        }
        if (!reservation) throw new LedgerError('STALE_ATTEMPT', 'historical managed identity cannot be restored as unrestricted')
      }
      knownSessions.add(childId)
      let scopedTools
      try {
        scopedTools = typeof agent.ctx?.get === 'function' ? agent.ctx.get('tools') : agent.ctx?.tools
      } catch {
        throw new Error('the child agent tools scope is unavailable')
      }
      if (!scopedTools || typeof scopedTools.guard !== 'function') {
        throw new Error('the child agent has no guard-capable tools scope')
      }
      const disposer = scopedTools.guard(roleGuard)
      const binding = {
        ...reservation,
        sessionId: childId,
        agent,
        ready: reservation.ready !== false,
        guardDisposers: [typeof disposer === 'function' ? disposer : () => {}],
        dispose: null,
        activationId: childId,
      }
      bindings.set(childId, binding)
      if (!binding.revoked) {
        if (binding.persistent === true && (binding.attemptId === null || binding.attemptId === undefined)) {
          // A persistent idle member has a durable Session identity but no task
          // attempt yet. Bind the identity only; the lease is attached later by
          // bindPersistentAttempt after a real task dispatch.
          binding.agent = agent
          ledger.markMemberSession({ projectId: binding.projectId, memberId: binding.memberId, sessionId: childId })
        } else {
          ledger.bindExecutionSession({ projectId: binding.projectId, memberId: binding.memberId, attemptId: binding.attemptId, sessionId: childId })
          assertBinding(binding, agent)
        }
      }
      pendingByChildId.delete(childId)
      notify({ type: 'identity_bound', projectId: binding.projectId, memberId: binding.memberId, attemptId: binding.attemptId, sessionId: childId })
    }
    ctx.on('agent/created', onAgentCreated)
    toolEventDisposers.push(() => {
      if (typeof ctx.off === 'function') ctx.off('agent/created', onAgentCreated)
      else if (typeof ctx.removeListener === 'function') ctx.removeListener('agent/created', onAgentCreated)
    })
  }

  function resolveParent(explicitSessionId = null) {
    if (explicitSessionId !== null) {
      const exact = typeof agents?.get === 'function' ? agents.get(explicitSessionId) : undefined
      if (!exact) throw new LedgerError('PARENT_UNAVAILABLE', 'the owning session Agent is not live')
      return exact
    }
    if (parentAgent !== null) return parentAgent
    if (!agents || typeof agents.list !== 'function') {
      throw new LedgerError('PARENT_UNAVAILABLE', 'no exact live parent agent is bound; the agents service is unavailable')
    }
    if (parentSessionId !== null) {
      const exact = typeof agents.get === 'function' ? agents.get(parentSessionId) : undefined
      if (!exact) throw new LedgerError('PARENT_UNAVAILABLE', 'the configured parent session is not live')
      return exact
    }
    const live = agents.list()
    const roots = (Array.isArray(live) ? live : []).filter((agent) =>
      agent?.session?.header?.origin !== 'subagent' &&
      !agent?.session?.header?.parentSession && !agent?.session?.header?.parentSessionId)
    if (roots.length === 1) return roots[0]
    if (roots.length === 0) throw new LedgerError('PARENT_UNAVAILABLE', 'no live root agent is available for member activation')
    throw new LedgerError('PARENT_AMBIGUOUS', 'more than one live root agent exists; configure parentSessionId explicitly')
  }

  function resolvePersistentOwner(binding) {
    if (!realRuntime || !binding || typeof binding.projectId !== 'string') return null
    const project = ledger.getProject(binding.projectId)
    const ownerSessionId = project?.sessionId
    if (typeof ownerSessionId === 'string' && ownerSessionId.length > 0) {
      const exact = typeof agents?.get === 'function' ? agents.get(ownerSessionId) : undefined
      if (!exact) throw new LedgerError('PARENT_UNAVAILABLE', 'the owning session Agent is not live; refusing to fall back to another session')
      if (exact.session?.header?.origin === 'subagent') {
        throw new LedgerError('PARENT_UNAVAILABLE', 'the bound owner is not a live root session')
      }
      return exact
    }
    if (binding.persistent === true) {
      throw new LedgerError('PARENT_UNAVAILABLE', 'the persistent member has no trusted owning root session')
    }
    return null
  }

  function resolveBindingParent(binding) {
    return resolvePersistentOwner(binding) ?? resolveParent()
  }

  function resolveProvider() {
    if (providerName !== null) {
      if (typeof subagents?.getProvider === 'function' && subagents.getProvider(providerName) === undefined) {
        throw new LedgerError('PROVIDER_UNAVAILABLE', `subagent provider ${providerName} is not registered`)
      }
      return providerName
    }
    if (!realRuntime) return null
    for (const candidate of ['spawn', 'in-process', 'fork']) {
      if (subagents.getProvider(candidate) !== undefined) {
        providerName = candidate
        return candidate
      }
    }
    throw new LedgerError('PROVIDER_UNAVAILABLE', 'no supported subagent provider is registered')
  }

  async function installGuard(member, projectId, attemptId) {
    const installer = ports.guardInstaller
    if (typeof installer !== 'function') {
      if (tools && defaultGuardDisposer === null) {
        throw new HostUnsupportedError('the host exposes tools but no verified member guard', ['tools.guard is missing'])
      }
      return
    }
    let disposer
    try {
      disposer = await installer({
        projectId,
        memberId: member.id,
        attemptId,
        role: member.role,
        tools,
        member,
      })
    } catch {
      throw new LedgerError('GUARD_INSTALL_FAILED', 'the member tool/file guard could not be installed; activation was not started')
    }
    if (disposer === undefined || disposer === null || disposer === false) {
      throw new LedgerError('GUARD_INSTALL_FAILED', 'the guard installer returned no installation receipt')
    }
    guardDisposers.set(member.id, typeof disposer === 'function' ? disposer : () => {})
    notify({ type: 'guard_installed', projectId, memberId: member.id, attemptId, role: member.role })
  }

  function capabilities() {
    const diagnostics = []
    if (resolvedVersion === 'unknown') diagnostics.push('DSH runtime version is not observable; capabilities are unverified')
    const memberLifecycle = subagents?.startActivation && subagents?.sendMessage && subagents?.interrupt
      ? 'supported' : 'unsupported'
    if (memberLifecycle !== 'supported') diagnostics.push('member lifecycle requires startActivation, sendMessage and interrupt')
    const quiescence = realRuntime || subagents?.drainChildren || subagents?.whenIdle ||
      subagents?.drainDescendants || subagents?.waitForTreeWork ? 'supported' : 'unsupported'
    if (quiescence !== 'supported') diagnostics.push('quiescence evidence requires an activation dispose/drain API')
    const eventStream = (events && typeof events.on === 'function') || typeof ports.subscribe === 'function'
      ? 'supported' : 'unsupported'
    const guardReady = (tools && typeof tools.guard === 'function' && (defaultGuardDisposer !== null || typeof ports.guardInstaller === 'function'))
    return {
      version: resolvedVersion,
      memberLifecycle,
      quiescence,
      toolRestriction: guardReady ? 'supported' : (tools?.register ? 'unverified' : 'unsupported'),
      authenticatedRoutes: connection?.fetch?.register || connection?.admit ? 'unverified' : 'unsupported',
      evidence: evidenceStore ? 'supported' : 'unsupported',
      clientSlots: layout?.selectPanel ? 'unverified' : 'unsupported',
      eventStream,
      realSubagentRuntime: realRuntime,
      diagnostics,
    }
  }

  function readiness() {
    const missing = []
    if (disposed) {
      return {
        state: 'offline', controlBound: control !== null, disposed: true,
        missing: ['disposed'], diagnostics: ['the host adapter has been disposed'], observedAt: Date.now(),
      }
    }
    if (control === null) missing.push('control')
    if (!subagents || typeof subagents.startActivation !== 'function'
      || typeof subagents.sendMessage !== 'function' || typeof subagents.interrupt !== 'function') {
      missing.push('subagents')
    }
    if (!agents || typeof agents.get !== 'function' || typeof agents.list !== 'function') missing.push('agents')
    if (!workingDirectory || typeof workingDirectory.ensure !== 'function') missing.push('workingDirectory')
    if (!(tools && typeof tools.guard === 'function') && typeof ports.guardInstaller !== 'function') missing.push('toolGuard')
    const caps = capabilities()
    return {
      state: missing.length === 0 ? 'online' : 'unknown',
      controlBound: control !== null,
      disposed: false,
      missing,
      diagnostics: [...caps.diagnostics, ...missing.map((name) => `missing required host service: ${name}`)],
      observedAt: Date.now(),
    }
  }

  function notify(event) {
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch {
        // A subscriber failure must not break member lifecycle bookkeeping.
      }
    }
  }

  function requireControl() {
    if (control === null) throw new LedgerError('CONTROL_UNBOUND', 'control is not bound to the host adapter yet')
  }

  function requireMember(projectId, memberId) {
    const member = ledger.getMember(projectId, memberId)
    if (member === undefined) throw new LedgerError('MEMBER_NOT_FOUND', 'member is not registered')
    return member
  }

  function requireBinding(sessionId) {
    const binding = bindings.get(sessionId)
    if (binding === undefined) throw new LedgerError('SESSION_UNKNOWN', 'host session is not managed by this adapter')
    return binding
  }

  function modelRouteFor(projectId, member) {
    const project = ledger.getProject(projectId)
    const settings = project?.settings ?? {}
    const route = member.modelRoute ?? settings.roleModels?.[member.role] ?? settings.defaultModel ?? null
    if (route === null) throw new LedgerError('MODEL_UNAVAILABLE', `no verified model route is configured for role ${member.role}`)
    return route
  }

  /**
   * Read-only projection of the live DSH model catalog. It deliberately uses
   * the public LlmRuntime registry only: provider routes, advertised models,
   * and exact model metadata for reasoning efforts. It never resolves
   * credentials, mutates the ledger, or becomes a whitelist for start/route
   * admission; the host still resolves the configured route when activating.
   */
  async function listModelCatalog({ signal } = {}) {
    const llm = llmPort ?? service('llm')
    if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function'
      || typeof llm.resolveModelInfo !== 'function') {
      throw new HostUnsupportedError(
        'the host model catalog is unavailable',
        ['llm service with listProviders, listModels and resolveModelInfo is missing'],
      )
    }
    let providers
    try {
      providers = await llm.listProviders()
    } catch {
      throw new LedgerError('MODEL_CATALOG_UNAVAILABLE', 'the host could not list model providers')
    }
    if (!Array.isArray(providers)) throw new LedgerError('MODEL_CATALOG_INVALID', 'the host returned an invalid provider list')
    const catalog = []
    for (const provider of providers) {
      if (!isPlainObject(provider) || typeof provider.id !== 'string' || provider.id.length === 0
        || typeof provider.name !== 'string' || provider.name.length === 0) {
        throw new LedgerError('MODEL_CATALOG_INVALID', 'the host returned invalid provider metadata')
      }
      let models
      try {
        models = await llm.listModels(provider.id)
      } catch {
        throw new LedgerError('MODEL_CATALOG_UNAVAILABLE', `the host could not list models for provider ${provider.id}`)
      }
      if (!Array.isArray(models)) throw new LedgerError('MODEL_CATALOG_INVALID', 'the host returned an invalid model list')
      const entries = []
      const seen = new Set()
      for (const model of models) {
        if (!isPlainObject(model) || model.provider !== provider.id
          || typeof model.id !== 'string' || model.id.length === 0
          || typeof model.name !== 'string' || model.name.length === 0 || seen.has(model.id)) {
          throw new LedgerError('MODEL_CATALOG_INVALID', `the host returned invalid model metadata for provider ${provider.id}`)
        }
        seen.add(model.id)
        let resolved
        try {
          resolved = await llm.resolveModelInfo(provider.id, model.id, signal)
        } catch {
          throw new LedgerError('MODEL_CATALOG_UNAVAILABLE', `the host could not resolve model ${provider.id}/${model.id}`)
        }
        if (!isPlainObject(resolved) || resolved.provider !== provider.id || resolved.id !== model.id) {
          throw new LedgerError('MODEL_CATALOG_INVALID', `the host returned invalid metadata for model ${provider.id}/${model.id}`)
        }
        const reasoning = isPlainObject(resolved.reasoning) && Array.isArray(resolved.reasoning.efforts)
          ? {
              efforts: resolved.reasoning.efforts.map((effort) => ({
                id: effort.id,
                name: effort.name,
                ...(typeof effort.description === 'string' ? { description: effort.description } : {}),
              })),
              defaultEffort: resolved.reasoning.defaultEffort ?? null,
            }
          : null
        entries.push({
          provider: provider.id,
          id: model.id,
          name: model.name,
          ...(typeof model.description === 'string' ? { description: model.description } : {}),
          ...(Array.isArray(model.inputModalities) ? { inputModalities: [...model.inputModalities] } : {}),
          ...(Number.isSafeInteger(resolved.context?.contextWindow) ? { contextWindow: resolved.context.contextWindow } : {}),
          ...(Number.isSafeInteger(resolved.defaultMaxTokens) ? { defaultMaxTokens: resolved.defaultMaxTokens } : {}),
          reasoning,
        })
      }
      catalog.push({ id: provider.id, name: provider.name, models: entries })
    }
    return { contractVersion: CONTRACT_VERSION, observedAt: Date.now(), providers: catalog }
  }

  async function startMember(input) {
    requireControl()
    if (!isPlainObject(input)) throw new LedgerError('INVALID_INPUT', 'startMember requires an input object')
    if (!subagents?.startActivation) {
      throw new HostUnsupportedError('the host cannot start subagent activations', capabilities().diagnostics)
    }
    const projectId = text(input.projectId, 'projectId', 80)
    const memberId = text(input.memberId, 'memberId', 80)
    const attemptId = text(input.attemptId, 'attemptId', 80)
    const parentSessionId = text(input.parentSessionId ?? 'root', 'parentSessionId', 400)
    const member = requireMember(projectId, memberId)
    if (!MEMBER_ROLES.includes(member.role)) throw new LedgerError('FORBIDDEN', 'member role is not recognised')
    const project = ledger.getProject(projectId)
    if (project === undefined) throw new LedgerError('PROJECT_NOT_FOUND', 'project does not exist')
    if (project.state !== 'running' || !project.runId) throw new LedgerError('NOT_RUNNING', 'project is not running')
    const modelRoute = modelRouteFor(projectId, member)
    const promptPackage = isPlainObject(input.promptPackage) ? input.promptPackage : {}
    const parent = realRuntime ? resolveParent(parentSessionId === 'root' ? null : parentSessionId) : null
    if (parent !== null) parentAgents.add(parent)
    const provider = realRuntime ? resolveProvider() : null
    const promptText = promptBuilder
      ? promptBuilder({ member, promptPackage })
      : (typeof promptPackage.prompt === 'string'
        ? promptPackage.prompt
        : (member.role === 'captain'
          ? [
              `You are the persistent captain for project ${projectId} (${project.workspace}).`,
              `User-confirmed goal: ${typeof promptPackage.goal === 'string' && promptPackage.goal.length > 0 ? promptPackage.goal : '(not recorded)'}`,
              promptPackage.requirement
                ? `First requirement: ${promptPackage.requirement.title ?? promptPackage.requirement.id}; acceptance criteria: ${JSON.stringify(promptPackage.requirement.acceptanceCriteria ?? []).slice(0, 4000)}`
                : 'No requirement has been recorded; read the real snapshot and do not invent one.',
              `Registered tasks: ${Array.isArray(promptPackage.tasks) && promptPackage.tasks.length > 0 ? JSON.stringify(promptPackage.tasks).slice(0, 4000) : 'none yet'}.`,
              `First actions: ${Array.isArray(promptPackage.expectedFirstActions) ? promptPackage.expectedFirstActions.join(' ') : 'Read autodev_snapshot; if no tasks, create a plan and first implementation task before dispatching.'}`,
              'Use only the granted capabilities. Do not claim planning or implementation complete merely because this activation started; persist real plan/tasks and report blockers honestly.',
            ].join('\n')
          : `You are the ${member.role} member for project ${projectId}. Task: ${promptPackage.task?.title ?? 'assigned work'}. Follow the frozen handoff and restate scope before writing.`))
    const childId = randomUUID()
    const attempt = member.role === 'captain' ? null : (() => { try { return ledger.getAttempt(projectId, attemptId) } catch { return null } })()
    const lease = { runId: project.runId, generation: attempt?.generation ?? null }
    const abortController = realRuntime ? new AbortController() : null
    if (realRuntime) {
      knownSessions.add(childId)
      pendingByChildId.set(childId, {
        ...lease,
        projectId,
        memberId,
        attemptId,
        role: member.role,
        snapshotId: typeof promptPackage.snapshotId === 'string' ? promptPackage.snapshotId : null,
      })
    }
    const spec = realRuntime
      ? {
          provider,
          childId,
          label: member.role,
          cwd: project.workspace,
          prompt: [{ type: 'text', text: promptText }],
          parent,
          ...(modelRoute !== null ? {
            agentOptions: {
              provider: modelRoute.provider,
              model: modelRoute.model,
              ...(modelRoute.reasoningEffort === null || modelRoute.reasoningEffort === undefined
                ? {}
                : { reasoningEffort: modelRoute.reasoningEffort }),
            },
          } : {}),
          delivery: 'parent',
          signal: input.signal ?? abortController.signal,
        }
      : {
          parentSessionId,
          projectId,
          memberId,
          attemptId,
          role: member.role,
          modelRoute,
          promptPackage,
        }
    let started
    pendingActivations += 1
    try {
      await installGuard(member, projectId, attemptId)
      started = await subagents.startActivation(spec)
    } catch (error) {
      pendingByChildId.delete(childId)
      const early = bindings.get(childId)
      if (early !== undefined) {
        for (const disposeGuard of early.guardDisposers ?? []) {
          try { disposeGuard() } catch { /* rollback continues */ }
        }
        bindings.delete(childId)
      }
      if (error instanceof LedgerError || error instanceof HostUnsupportedError) throw error
      throw new LedgerError('START_FAILED', 'the host did not start the member; no member is considered running')
    } finally {
      pendingActivations -= 1
    }
    pendingByChildId.delete(childId)
    const startedSessionId = started?.sessionId ?? started?.childId
    if (!isPlainObject(started) || typeof startedSessionId !== 'string') {
      throw new LedgerError('HOST_CONTRACT_VIOLATION', 'the host did not return a verifiable session identity')
    }
    const startedMessageId = typeof started.messageId === 'string' ? started.messageId : null
    const existing = bindings.get(startedSessionId)
    const binding = existing ?? {
      projectId,
      memberId,
      attemptId,
      role: member.role,
      sessionId: startedSessionId,
      guardDisposers: [],
    }
    binding.runId = lease.runId
    binding.generation = lease.generation
    binding.projectId = projectId
    binding.memberId = memberId
    binding.attemptId = attemptId
    binding.role = member.role
    binding.sessionId = startedSessionId
    binding.activationId = typeof started.id === 'string' ? started.id : startedSessionId
    binding.dispose = typeof started.dispose === 'function' ? started.dispose : (binding.dispose ?? null)
    binding.snapshotId = typeof promptPackage.snapshotId === 'string' ? promptPackage.snapshotId : (binding.snapshotId ?? null)
    binding.abortController = abortController
    knownSessions.add(startedSessionId)
    bindings.set(startedSessionId, binding)
    if (attempt || member.role === 'captain') ledger.bindExecutionSession({ projectId, memberId, attemptId, sessionId: startedSessionId })
    if (typeof started.result !== 'undefined' && typeof started.result?.then === 'function') {
      Promise.resolve(started.result).then((result) => {
        notify({
          type: result?.stopReason === 'error' ? 'failed' : 'settled',
          source: 'activation.result',
          projectId,
          memberId,
          attemptId,
          sessionId: startedSessionId,
          stopReason: result?.stopReason ?? null,
          errorCode: result?.error?.code ?? result?.errorCode ?? null,
          output: typeof result?.output === 'string' ? result.output.slice(0, 4000) : undefined,
        })
      }, (error) => {
        notify({ type: 'failed', source: 'activation.result', projectId, memberId, attemptId, sessionId: startedSessionId, stopReason: 'error', errorCode: error?.code ?? 'ACTIVATION_FAILED' })
      })
    }
    notify({ type: 'started', projectId, memberId, attemptId, sessionId: startedSessionId, messageId: startedMessageId })
    return { sessionId: startedSessionId, messageId: startedMessageId }
  }

  async function startMemberAgent({ projectId, memberId, parentSessionId, cwd, signal } = {}) {
    requireControl()
    if (typeof subagents?.startActivation !== 'function') throw new HostUnsupportedError('the host cannot start persistent members', capabilities().diagnostics)
    const project = ledger.getProject(text(projectId, 'projectId', 80))
    if (project === undefined) throw new LedgerError('PROJECT_NOT_FOUND', 'project does not exist')
    if (project.state !== 'running' || !project.runId) throw new LedgerError('NOT_RUNNING', 'project is not running')
    const member = requireMember(project.id, text(memberId, 'memberId', 80))
    if (member.role === 'captain') throw new LedgerError('FORBIDDEN', 'the captain is started by the session start flow')
    if (member.retireState === 'retired') throw new LedgerError('STALE_ATTEMPT', 'member is retired')
    const modelRoute = modelRouteFor(project.id, member)
    const parent = parentSessionId ? resolveParent(parentSessionId) : resolveParent()
    const provider = realRuntime ? resolveProvider() : null
    const childId = randomUUID()
    if (realRuntime) {
      knownSessions.add(childId)
      pendingByChildId.set(childId, {
        projectId: project.id,
        memberId: member.id,
        attemptId: null,
        role: member.role,
        snapshotId: null,
        persistent: true,
        runId: project.runId,
        generation: null,
        ready: true,
      })
    }
    let started
    try {
      await installGuard(member, project.id, null)
      started = await subagents.startActivation({
        provider,
        childId,
        label: member.role,
        cwd: cwd ?? project.workspace,
        prompt: [{ type: 'text', text: `You are the persistent ${member.role} member of this development team. Wait for task guidance; restate scope before writing.` }],
        parent,
        ...(modelRoute !== null ? { agentOptions: {
          provider: modelRoute.provider,
          model: modelRoute.model,
          ...(modelRoute.reasoningEffort === null || modelRoute.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: modelRoute.reasoningEffort }),
        } } : {}),
        delivery: 'parent',
        signal,
      })
    } catch (error) {
      pendingByChildId.delete(childId)
      if (error instanceof LedgerError || error instanceof HostUnsupportedError) throw error
      throw new LedgerError('START_FAILED', 'the host did not start the persistent member')
    }
    const sessionId = started?.sessionId ?? started?.childId
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new LedgerError('HOST_CONTRACT_VIOLATION', 'the host returned no persistent member session')
    const existing = bindings.get(sessionId) ?? bindings.get(childId) ?? null
    const binding = existing ?? {
      projectId: project.id, memberId: member.id, attemptId: null, role: member.role,
      sessionId, agent: null, ready: true, guardDisposers: [], dispose: null,
      activationId: sessionId,
    }
    binding.projectId = project.id
    binding.memberId = member.id
    binding.sessionId = sessionId
    binding.role = member.role
    binding.persistent = true
    binding.ready = true
    binding.runId = project.runId
    binding.attemptId = null
    binding.snapshotId = null
    if (typeof started.dispose === 'function') binding.dispose = started.dispose
    if (typeof started.id === 'string') binding.activationId = started.id
    bindings.set(sessionId, binding)
    if (existing !== null && childId !== sessionId) bindings.delete(childId)
    knownSessions.add(sessionId)
    ledger.markMemberSession({ projectId: project.id, memberId: member.id, sessionId })
    notify({ type: 'started', projectId: project.id, memberId: member.id, attemptId: null, sessionId })
    return { sessionId, dispose: binding.dispose }
  }

  function resolveSessionActor(agent) {
    if (!agent || typeof agent !== 'object') throw new LedgerError('UNAUTHENTICATED', 'an exact live Agent is required')
    const sessionId = agentSessionId(agent)
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new LedgerError('UNAUTHENTICATED', 'the Agent has no session id')
    if (typeof agents?.get !== 'function' || agents.get(sessionId) !== agent) throw new LedgerError('SESSION_NOT_LIVE', 'the exact live Agent is required')
    if (agent.session?.header?.origin === 'subagent') throw new LedgerError('SESSION_NOT_ROOT', 'a subagent session cannot prepare an owner session draft')
    return { kind: 'session', sessionId }
  }

  async function resolveSessionStart({ sessionId, signal } = {}) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new LedgerError('INVALID_INPUT', 'sessionId is required')
    const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
    if (!agent) throw new LedgerError('SESSION_NOT_LIVE', 'open or resume the session before starting the team')
    if (agent.session?.header?.origin === 'subagent') throw new LedgerError('SESSION_NOT_ROOT', 'a subagent session cannot own a team')
    if (typeof workingDirectory?.ensure !== 'function') throw new HostUnsupportedError('workingDirectory.ensure is unavailable', ['workingDirectory service is missing'])
    let workspace
    try {
      workspace = await workingDirectory.ensure(agent, signal)
    } catch {
      throw new LedgerError('SESSION_WORKSPACE_UNAVAILABLE', 'the session working directory is unavailable')
    }
    if (typeof workspace !== 'string' || workspace.length === 0) throw new LedgerError('SESSION_WORKSPACE_UNAVAILABLE', 'the session working directory is unavailable')
    return { sessionId, agent, workspace }
  }

  function sessionIsLive(sessionId) {
    return typeof agents?.get === 'function' && agents.get(sessionId) !== undefined
  }

  function currentSessionWorkspace(sessionId) {
    const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
    if (!agent || typeof workingDirectory?.get !== 'function') return null
    try { return workingDirectory.get(agent.session) ?? null } catch { return null }
  }

  async function handleAutodevCommand({ agent, rawInput, signal } = {}) {
    const actor = resolveSessionActor(agent)
    if (typeof rawInput === 'string' && rawInput.trim().length > 0) {
      return { kind: 'error', text: '请在对话中准备方案；/autodev 不带参数，只打开右栏摘要。' }
    }
    try {
      await resolveSessionStart({ sessionId: actor.sessionId, signal })
    } catch (error) {
      return { kind: 'error', text: `无法打开团队面板：${error.code ?? 'SESSION_WORKSPACE_UNAVAILABLE'}` }
    }
    return { kind: 'success', text: '已打开当前会话的自主开发团队面板' }
  }

  async function prepareSessionDraft({ agent, expectedRevision, requestId, draft, signal } = {}) {
    requireControl()
    const actor = resolveSessionActor(agent)
    const resolved = await resolveSessionStart({ sessionId: actor.sessionId, signal })
    return control.recordSessionDraft(actor, { expectedRevision, requestId, workspace: resolved.workspace, draft })
  }

  async function bindPersistentAttempt({ sessionId, projectId, memberId, attemptId, runId, generation, snapshotId } = {}) {
    const binding = requireBinding(sessionId)
    if (binding.persistent !== true) throw new LedgerError('STALE_ATTEMPT', 'the session is not a persistent member')
    if (binding.projectId !== projectId || binding.memberId !== memberId) throw new LedgerError('STALE_ATTEMPT', 'the persistent session belongs to another member')
    ledger.bindExecutionSession({ projectId, memberId, attemptId, sessionId })
    binding.attemptId = attemptId
    binding.runId = runId
    binding.generation = generation ?? null
    binding.snapshotId = snapshotId ?? null
    binding.ready = true
    return binding
  }

  function hasPersistentBinding(sessionId) {
    return bindings.get(sessionId)?.persistent === true
  }

  async function retireMember({ sessionId, reason } = {}) {
    if (typeof stopMember !== 'function') throw new HostUnsupportedError('member retirement requires stopMember')
    const stopped = await stopMember({ sessionId, reason })
    let receipt = null
    try {
      receipt = await awaitQuiescence({ sessionId, controlId: stopped.controlId })
    } catch {
      return { ...stopped, receipt: null }
    }
    return { ...stopped, receipt }
  }


  async function deliver(input) {
    requireControl()
    if (!isPlainObject(input)) throw new LedgerError('INVALID_INPUT', 'deliver requires an input object')
    if (!subagents?.sendMessage) throw new HostUnsupportedError('the host cannot deliver messages', capabilities().diagnostics)
    const sessionId = text(input.sessionId, 'sessionId', 400)
    const binding = requireBinding(sessionId)
    if (!Array.isArray(input.items) || input.items.length === 0) throw new LedgerError('INVALID_INPUT', 'delivery requires items')
    if (!['queue', 'steer'].includes(input.mode)) throw new LedgerError('INVALID_INPUT', 'delivery mode must be queue or steer')
    let total = 0
    const lines = []
    for (const item of input.items) {
      if (!isPlainObject(item) || typeof item.body !== 'string') throw new LedgerError('INVALID_INPUT', 'delivery items need a body')
      total += item.body.length
      if (total > 512 * 1024) throw new LedgerError('MESSAGE_TOO_LARGE', 'delivery batch exceeds the host message limit')
      lines.push(`[${item.type ?? 'guidance'} ${item.id ?? ''}]\n${item.body}`)
    }
    const content = lines.join('\n\n')
    let sent
    try {
      if (realRuntime) {
        sent = await subagents.sendMessage(resolveBindingParent(binding), sessionId, content, { signal: input.signal })
      } else {
        sent = await subagents.sendMessage('autodev', sessionId, content, { signal: input.signal })
      }
    } catch (error) {
      if (error instanceof LedgerError || error instanceof HostUnsupportedError) throw error
      throw new LedgerError('DELIVER_FAILED', 'the host did not confirm message delivery; the batch stays reserved')
    }
    const messageId = typeof sent === 'string' ? sent : sent?.messageId ?? sent?.id
    if (typeof messageId !== 'string') {
      throw new LedgerError('HOST_CONTRACT_VIOLATION', 'the host did not return a message id for the delivery')
    }
    notify({ type: 'accepted', projectId: binding.projectId, memberId: binding.memberId, attemptId: binding.attemptId, sessionId, messageId, mode: input.mode })
    return { messageId }
  }

  async function stopMember(input) {
    requireControl()
    if (!isPlainObject(input)) throw new LedgerError('INVALID_INPUT', 'stopMember requires an input object')
    const sessionId = text(input.sessionId, 'sessionId', 400)
    const binding = requireBinding(sessionId)
    binding.revoked = true
    await verification.cancelSession(sessionId)
    const controlId = randomUUID()
    if (!subagents?.interrupt) throw new HostUnsupportedError('the host cannot interrupt members', capabilities().diagnostics)
    let stopProven = false
    try {
      if (realRuntime && typeof binding.dispose === 'function') {
        // rc.5 returns the exact activation disposer: it cancels this activation
        // and waits for its resources. Never call a global stop instead.
        await binding.dispose()
        stopProven = true
      } else if (realRuntime) {
        await subagents.interrupt(binding.activationId ?? sessionId, resolveBindingParent(binding))
      } else {
        await subagents.interrupt(binding.activationId ?? sessionId, 'autodev')
      }
    } catch {
      throw new LedgerError('STOP_REQUEST_FAILED', 'the host did not accept the stop request; the member must be treated as running/unknown')
    }
    binding.stopProven = stopProven
    // A completed dispose proves cancellation; a bare interrupt is only a request.
    notify({ type: 'control_requested', projectId: binding.projectId, memberId: binding.memberId, attemptId: binding.attemptId, sessionId, controlId })
    return { controlId, state: 'requested', stopProven }
  }

  async function awaitQuiescence(input) {
    if (!realRuntime && !subagents?.drainChildren && !subagents?.whenIdle) {
      throw new HostUnsupportedError('the host cannot prove member quiescence', capabilities().diagnostics)
    }
    if (!isPlainObject(input)) throw new LedgerError('INVALID_INPUT', 'awaitQuiescence requires an input object')
    const sessionId = text(input.sessionId, 'sessionId', 400)
    const binding = requireBinding(sessionId)
    const expected = {
      attemptId: binding.attemptId ?? null,
      runId: binding.runId ?? null,
      generation: binding.generation ?? null,
    }
    const receipt = {
      kind: 'quiescence_receipt',
      projectId: binding.projectId,
      memberId: binding.memberId,
      attemptId: expected.attemptId,
      runId: expected.runId,
      sessionId,
      controlId: input.controlId ?? null,
      observedAt: Date.now(),
    }
    try {
      if (binding.stopProven === true) {
        // The exact activation dispose already completed and awaited resources.
      } else if (typeof binding.dispose === 'function') {
        await binding.dispose()
      } else if (typeof subagents.drainChildren === 'function') {
        if (realRuntime) {
          await subagents.drainChildren(resolveBindingParent(binding), [binding.activationId ?? sessionId])
        } else {
          await subagents.drainChildren('root', [binding.activationId ?? sessionId], { signal: input.signal })
        }
      } else {
        await subagents.whenIdle(binding.activationId ?? sessionId, { signal: input.signal })
      }
    } catch (error) {
      if (error instanceof LedgerError) throw error
      throw new LedgerError('QUIESCENCE_UNKNOWN', 'the host could not prove that the member stopped; old work must stay fenced')
    }
    if ((binding.attemptId ?? null) !== expected.attemptId
      || (binding.runId ?? null) !== expected.runId
      || (binding.generation ?? null) !== expected.generation) {
      throw new LedgerError('STALE_ATTEMPT', 'the member moved to another attempt while quiescence was being observed')
    }
    quiescentReceipts.add(receipt)
    const member = ledger.getMember(binding.projectId, binding.memberId)
    if (member?.retireState === 'pending') {
      // The trusted receipt is the settlement authority: revoke the old
      // attempt/generation, release its resources and keep history.
      ledger.confirmMemberRetired({
        projectId: binding.projectId,
        memberId: binding.memberId,
        quiescenceReceipt: receipt,
      })
    }
    notify({ type: 'quiescent', projectId: binding.projectId, memberId: binding.memberId, attemptId: binding.attemptId, sessionId, controlId: input.controlId ?? null })
    return receipt
  }

  function verifyQuiescenceReceipt(receipt) {
    return typeof receipt === 'object' && receipt !== null && quiescentReceipts.has(receipt)
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') throw new LedgerError('INVALID_INPUT', 'subscribe requires a listener')
    listeners.add(listener)
    const detachers = []
    if (events && typeof events.on === 'function') {
      const synthetic = (event) => listener(event)
      events.on('subagent', synthetic)
      const onStart = (identity, parent) => {
        const binding = [...bindings.values()].find((item) =>
          item.sessionId === identity?.id || item.activationId === identity?.id)
        listener({
          type: 'started',
          source: 'subagent/start',
          eventId: identity?.runId ?? null,
          provider: identity?.provider ?? null,
          local: identity?.local === true,
          parentSessionId: parent?.session?.header?.id ?? parent?.id ?? null,
          projectId: binding?.projectId,
          memberId: binding?.memberId,
          attemptId: binding?.attemptId,
          sessionId: identity?.id ?? binding?.sessionId ?? null,
        })
      }
      const onEnd = (end) => {
        const binding = [...bindings.values()].find((item) =>
          item.sessionId === end?.id || item.sessionId === end?.childId || item.activationId === end?.id || item.activationId === end?.childId)
        listener({
          type: end?.stopReason === 'error' ? 'failed' : 'settled',
          source: 'subagent/end',
          eventId: end?.runId ?? null,
          provider: end?.provider ?? null,
          stopReason: end?.stopReason ?? null,
          childId: end?.childId ?? end?.id ?? null,
          projectId: binding?.projectId,
          memberId: binding?.memberId,
          attemptId: binding?.attemptId,
          sessionId: binding?.sessionId ?? end?.childId ?? end?.id ?? null,
        })
      }
      events.on('subagent/start', onStart)
      events.on('subagent/end', onEnd)
      const onToolResult = (exec, result) => {
        const normalized = normalizeToolReceipt(exec, result)
        captureByCall.delete(`${agentSessionId(exec?.agent) ?? 'unknown'}:${exec?.callId ?? exec?.id ?? 'unknown'}`)
        if (normalized !== null) {
          listener({ type: 'tool_receipt', source: 'tools/result', execution: normalized.execution, result: normalized.result })
        } else {
          // T10's synthetic compatibility event already carries internal fields.
          listener({ type: 'tool_receipt', source: 'tools/result', execution: exec, result })
        }
      }
      const onJobSettled = (job, settled) => listener({
        type: 'job_settled',
        source: 'job/settled',
        job: job ?? settled ?? null,
      })
      events.on('tools/result', onToolResult)
      events.on('jobs/settled', onJobSettled)
      events.on('job/settled', onJobSettled)
      detachers.push(() => {
        if (typeof events.off === 'function') {
          events.off('subagent', synthetic)
          events.off('subagent/start', onStart)
          events.off('subagent/end', onEnd)
          events.off('tools/result', onToolResult)
          events.off('jobs/settled', onJobSettled)
          events.off('job/settled', onJobSettled)
        } else if (typeof events.removeListener === 'function') {
          events.removeListener('subagent', synthetic)
          events.removeListener('subagent/start', onStart)
          events.removeListener('subagent/end', onEnd)
          events.removeListener('tools/result', onToolResult)
          events.removeListener('jobs/settled', onJobSettled)
          events.removeListener('job/settled', onJobSettled)
        }
      })
    } else if (typeof ports.subscribe === 'function') {
      const detach = ports.subscribe(listener)
      if (typeof detach === 'function') detachers.push(detach)
    }
    if (jobs && typeof jobs.events?.subscribe === 'function') {
      try {
        const detach = jobs.events.subscribe({ owners: 'all' }, (event) => {
          if (event?.type !== 'settled') return
          const view = event.job ?? event
          const sessionId = typeof view?.owner === 'string'
            ? view.owner
            : (event.owner?.session?.header?.id ?? event.owner?.id ?? null)
          const binding = sessionId === null ? undefined : bindings.get(sessionId)
          if (binding === undefined) {
            listener({ type: 'job_settled', source: 'jobs.events', job: view })
            return
          }
          const attempt = typeof ledger.getAttempt === 'function' ? ledger.getAttempt(binding.projectId, binding.attemptId) : undefined
          const task = attempt?.taskId ? ledger.getTask(binding.projectId, attempt.taskId) : undefined
          const latest = binding.snapshotId === null && task?.requirementId && typeof ledger.getLatestSnapshot === 'function'
            ? ledger.getLatestSnapshot(binding.projectId, task.requirementId)
            : undefined
          const status = view?.status
          // A generic job settlement proves lifecycle only. It carries no
          // process exit code, so it must never become passed/exit 0.
          listener({
            type: 'job_settled',
            source: 'jobs.events',
            job: {
              projectId: binding.projectId,
              taskId: attempt?.taskId ?? task?.id,
              attemptId: binding.attemptId,
              snapshotId: binding.snapshotId ?? latest?.id,
              sessionId,
              commandId: null,
              startedAt: view?.startedAt,
              endedAt: view?.finishedAt,
              outcome: 'unknown',
              exitCode: null,
              jobId: view?.id,
              jobStatus: status ?? null,
            },
          })
        })
        if (typeof detach === 'function') detachers.push(detach)
      } catch {
        // A job-registry subscription failure is reported as a missing capability.
      }
    }
    return () => {
      listeners.delete(listener)
      for (const detach of detachers.reverse()) detach()
    }
  }

  async function runGit(input) {
    if (!isPlainObject(input)) throw new LedgerError('INVALID_INPUT', 'runGit requires an input object')
    const projectId = text(input.projectId, 'projectId', 80)
    if (!Array.isArray(input.args) || input.args.length === 0 || input.args.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) {
      throw new LedgerError('INVALID_INPUT', 'git args must be a non-empty array of strings')
    }
    if (input.args[0] === '-c' || input.args.some((arg) => arg.includes('\n'))) {
      throw new LedgerError('INVALID_INPUT', 'git configuration injection and multi-line args are not allowed')
    }
    const project = ledger.getProject(projectId)
    if (project === undefined) throw new LedgerError('PROJECT_NOT_FOUND', 'project does not exist')
    const direct = typeof gitPort?.run === 'function'
      ? (input) => gitPort.run(input)
      : (typeof gitPort === 'function' ? gitPort : null)
    if (direct === null && typeof shell?.execute !== 'function') {
      throw new HostUnsupportedError('the host has no controlled command executor', capabilities().diagnostics)
    }
    const cwd = input.cwd ?? project.workspace
    const runArgs = { executable: 'git', args: [...input.args], cwd, operationId: input.operationId ?? null, signal: input.signal }
    let result
    try {
      if (direct !== null) {
        result = await direct(runArgs)
      } else {
        if (typeof shell.resolve !== 'function') throw new Error('shell.resolve is missing')
        const psLiteral = (value) => {
          if (typeof value !== 'string' || /[\u0000\r\n]/u.test(value)) throw new Error('invalid Git argument')
          return `'${value.replaceAll("'", "''")}'`
        }
        const posixLiteral = (value) => {
          if (typeof value !== 'string' || /[\u0000\r\n]/u.test(value)) throw new Error('invalid Git argument')
          return `'${value.replaceAll("'", "'\\''")}'`
        }
        const command = process.platform === 'win32'
          ? `& ${['git', ...runArgs.args].map(psLiteral).join(' ')}\nexit $LASTEXITCODE`
          : ['git', ...runArgs.args].map(posixLiteral).join(' ')
        const resolved = typeof shell.resolve === 'function'
          ? shell.resolve({
              command,
              workdir: cwd,
              signal: input.signal,
              timeoutMs: 120_000,
              onExpiry: 'kill',
            })
          : { command, workdir: cwd }
        const execution = await shell.execute(resolved)
        const settled = await execution.result()
        if (settled?.timedOut === true || settled?.aborted === true) {
          throw new LedgerError('GIT_EXECUTOR_INTERRUPTED', 'the controlled Git command timed out or was cancelled')
        }
        const exitCode = Number.isInteger(settled?.exitCode) ? settled.exitCode : null
        if (exitCode === null) throw new LedgerError('GIT_EXECUTOR_INVALID', 'the controlled Git command has no exit code')
        result = {
          exitCode,
          stdout: typeof settled?.stdout === 'string' ? settled.stdout : (settled?.stdout?.text ?? ''),
          stderr: typeof settled?.stderr === 'string' ? settled.stderr : (settled?.stderr?.text ?? ''),
        }
      }
    } catch {
      throw new LedgerError('GIT_EXECUTOR_FAILED', 'the host command executor did not return a result')
    }
    if (!isPlainObject(result) || !Number.isInteger(result.exitCode) ||
        typeof result.stdout !== 'string' || (result.stderr !== undefined && typeof result.stderr !== 'string')) {
      throw new LedgerError('GIT_EXECUTOR_INVALID', 'the host executor returned an invalid result')
    }
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr ?? '' }
  }

  function resolveActor({ projectId, sessionId, agent } = {}) {
    if (!isPlainObject({ projectId, sessionId })) throw new LedgerError('UNAUTHENTICATED', 'a host session is required')
    const projectKey = text(projectId, 'projectId', 80)
    const sessionKey = text(sessionId, 'sessionId', 400)
    const binding = bindings.get(sessionKey)
    if (agent !== undefined) assertBinding(binding, agent)
    else if (realRuntime || typeof tools?.execute === 'function') throw new LedgerError('UNAUTHENTICATED', 'an exact live Agent is required at the model tool boundary')
    const member = binding !== undefined
      ? ledger.getMember(projectKey, binding.memberId)
      : (ledger.listMembers(projectKey) ?? []).find((item) => item.sessionId === sessionKey)
    if (member === undefined) throw new LedgerError('UNAUTHENTICATED', 'this session is not a registered member of the project')
    return {
      kind: 'member',
      source: 'host_session',
      projectId: projectKey,
      memberId: member.id,
      role: member.role,
      sessionId: sessionKey,
      attemptId: binding?.attemptId ?? member.currentAttemptId ?? null,
    }
  }

  function resolveUser(principal, projectId) {
    if (!isPlainObject(principal) || principal.kind !== 'owner') {
      throw new LedgerError(principal ? 'FORBIDDEN' : 'UNAUTHENTICATED', 'a real Connection owner principal is required')
    }
    return { kind: 'user', source: 'connection_owner', projectId }
  }

  function bindControl(next) {
    if (control !== null) throw new LedgerError('CONTROL_ALREADY_BOUND', 'control was already bound')
    if (!next || typeof next.act !== 'function' || typeof next.getSnapshot !== 'function') {
      throw new LedgerError('INVALID_INPUT', 'bindControl requires the control facade')
    }
    control = next
  }

  async function dispose() {
    if (disposed) return { disposed: true }
    disposed = true
    // Detach adapter-owned event listeners synchronously. The plugin's dispose
    // entry is synchronous, so a detach deferred past the first await leaks a
    // listener past disposal. These listeners are evidence/identity observers,
    // never the authorization gate, so removing them first fails closed.
    for (const disposeEvent of toolEventDisposers.splice(0)) {
      try { disposeEvent() } catch { /* harness shutdown continues */ }
    }
    await verification.dispose()
    let membersStopped = true
    const managed = [...bindings.values()]
    for (const binding of managed) {
      try {
        if (typeof binding.dispose === 'function') await binding.dispose()
      } catch {
        membersStopped = false
      }
      for (const disposeGuard of binding.guardDisposers ?? []) {
        try { disposeGuard() } catch { membersStopped = false }
      }
    }
    if (membersStopped && realRuntime && managed.length > 0 && typeof subagents?.drainDescendants === 'function') {
      try {
        await subagents.drainDescendants([resolveParent()])
      } catch {
        membersStopped = false
      }
    }
    for (const disposeGuard of guardDisposers.values()) {
      try { disposeGuard() } catch { membersStopped = false }
    }
    guardDisposers.clear()
    if (defaultGuardDisposer !== null) {
      try { defaultGuardDisposer() } catch { membersStopped = false }
      defaultGuardDisposer = null
    }
    for (const listener of listeners) listener({ type: 'host_disposed' })
    listeners.clear()
    bindings.clear()
    return { disposed: true, membersStopped }
  }

  const verification = createVerificationRunner({ ledger, evidenceStore, shell, jobs, sandboxPolicy: service('sandboxPolicy'),
    validate(actor, input) {
      if (actor.kind !== 'member' || !['engineer', 'reviewer', 'critic'].includes(actor.role)) throw new LedgerError('FORBIDDEN', 'verification requires a task-owning execution member')
      const binding = bindings.get(actor.sessionId)
      if (!binding || binding.projectId !== input.projectId || binding.memberId !== actor.memberId || binding.attemptId !== input.attemptId || actor.attemptId !== input.attemptId) throw new LedgerError('STALE_ATTEMPT', 'verification does not own this execution')
      const lease = assertBinding(binding, binding.agent)
      if (lease.task?.id !== input.taskId) throw new LedgerError('STALE_ATTEMPT', 'verification targets another task')
      return { ...lease, binding }
    },
  })

  return {
    capabilities,
    readiness,
    get state() {
      return readiness().state
    },
    bindControl,
    trustTool,
    registerProcessProducer,
    runVerification: verification.run,
    waitForVerification: verification.wait,
    get verificationPending() { return verification.pending },

    startMember,
    startMemberAgent,
    bindPersistentAttempt,
    hasPersistentBinding,
    resolveSessionActor,
    resolveSessionStart,
    sessionIsLive,
    currentSessionWorkspace,
    handleAutodevCommand,
    prepareSessionDraft,
    listModelCatalog,
    retireMember,
    deliver,
    stopMember,
    awaitQuiescence,
    verifyQuiescenceReceipt,
    subscribe,
    runGit,
    resolveActor,
    resolveUser,
    dispose,
    get disposed() {
      return disposed
    },
    get version() {
      return resolvedVersion
    },
    get controlBound() {
      return control !== null
    },
  }
}
