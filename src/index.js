import { createHash } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'

import { CONTRACT_VERSION, LedgerError, isPlainObject } from './core/contracts.js'
import { openLedger } from './core/ledger.js'
import { createAcceptance } from './core/acceptance.js'
import { createScheduler } from './core/scheduler.js'
import { createControl } from './core/control.js'
import { GitHubClient } from './github/client.js'
import { createWorkspaceAdapter } from './github/workspace.js'
import { createEvidenceStore } from './host/evidence.js'
import { createHostAdapter, HostUnsupportedError } from './host/subagents.js'
import { registerRoutes } from './host/routes.js'
import { registerAgentTools } from './host/tools.js'

export const name = 'dsh-autonomous-dev-team'
// Draft tools and browser routes capture these services on activation; bind
// their availability and teardown so neither surface silently misses startup.
export const inject = ['tools', 'agents', 'workingDirectory', 'connection']
export const version = '0.1.0'

const ALLOWED_CONFIG_KEYS = new Set([
  'dataDir', 'workspace', 'allowedBaseFiles', 'repository',
  'githubTokenRef', 'subagentProvider', 'parentSessionId',
])

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function defaultDataDir(workspace) {
  return join(homedir(), '.dsh', 'autonomous-dev-team', sha256(resolve(workspace)))
}

function validateRepositoryConfig(value) {
  if (value === undefined) return null
  if (!isPlainObject(value) || Object.keys(value).some((key) => !['owner', 'name', 'private'].includes(key))) {
    throw new LedgerError('INVALID_INPUT', 'repository accepts only { owner, name, private }; credentials are never accepted')
  }
  if (typeof value.owner !== 'string' || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/iu.test(value.owner)) {
    throw new LedgerError('INVALID_INPUT', 'repository.owner is invalid')
  }
  if (typeof value.name !== 'string' || !/^[a-z0-9_.-]{1,100}$/iu.test(value.name)) {
    throw new LedgerError('INVALID_INPUT', 'repository.name is invalid')
  }
  return { owner: value.owner, name: value.name, private: value.private === true }
}

function validateAllowedBaseFiles(value) {
  if (value === undefined) return null
  if (!Array.isArray(value) || value.length === 0 || value.length > 50) {
    throw new LedgerError('INVALID_INPUT', 'allowedBaseFiles must be a non-empty bounded array')
  }
  return value.map((entry) => {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > 200 ||
        entry.startsWith('/') || entry.includes('\\') || entry.split('/').includes('..')) {
      throw new LedgerError('INVALID_INPUT', 'allowedBaseFiles entries must be safe relative POSIX paths')
    }
    return entry
  })
}

function validateConfig(config, ctx) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new LedgerError('INVALID_INPUT', 'plugin config must be an object')
  }
  for (const key of Object.keys(config)) {
    if (!ALLOWED_CONFIG_KEYS.has(key)) {
      throw new LedgerError('INVALID_INPUT', `unsupported plugin config field: ${key}`)
    }
  }
  const configuredWorkspace = config.workspace
  const workingDirectory = typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : undefined
  const workingDirectoryPath = typeof workingDirectory === 'string'
    ? workingDirectory
    : (typeof workingDirectory?.path === 'string'
      ? workingDirectory.path
      : (typeof workingDirectory?.cwd === 'string' ? workingDirectory.cwd : undefined))
  const hostWorkspace = Object.hasOwn(ctx ?? {}, 'cwd') ? ctx.cwd : undefined
  const workspace = configuredWorkspace ?? workingDirectoryPath ?? hostWorkspace ?? process.cwd()
  if (typeof workspace !== 'string' || !isAbsolute(workspace)) {
    throw new LedgerError('INVALID_INPUT', 'the project workspace must be an absolute path')
  }
  const dataDir = config.dataDir ?? defaultDataDir(workspace)
  if (typeof dataDir !== 'string' || !isAbsolute(dataDir)) {
    throw new LedgerError('INVALID_INPUT', 'dataDir must be an absolute path outside the business repository')
  }
  const resolvedDataDir = resolve(dataDir)
  if (resolvedDataDir === resolve(workspace) || resolvedDataDir.startsWith(`${resolve(workspace)}${sep}`)) {
    throw new LedgerError('INVALID_INPUT', 'dataDir must not be inside the business repository')
  }
  return {
    workspace: resolve(workspace),
    dataDir: resolvedDataDir,
    allowedBaseFiles: validateAllowedBaseFiles(config.allowedBaseFiles),
    repository: validateRepositoryConfig(config.repository),
    githubTokenRef: validateReference(config.githubTokenRef),
    subagentProvider: validateName(config.subagentProvider, 'subagentProvider'),
    parentSessionId: validateName(config.parentSessionId, 'parentSessionId', 400),
  }
}

function validateReference(value) {
  if (value === undefined) return null
  if (typeof value !== 'string' || !/^[A-Z_][A-Z0-9_]{0,127}$/u.test(value)) {
    throw new LedgerError('INVALID_INPUT', 'githubTokenRef must be a credential reference name, never a secret value')
  }
  return value
}

function validateName(value, label, maximum = 120) {
  if (value === undefined) return null
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maximum) {
    throw new LedgerError('INVALID_INPUT', `${label} must be a non-empty bounded name`)
  }
  return value.trim()
}

/**
 * Assembles the plugin. `ports` is the explicit, documented seam used by the
 * real DSH integration and by host-level contract tests. Nothing in `config`
 * may carry tokens or arbitrary commands.
 */
export function createPlugin({ ctx = {}, config = {}, ports = {} } = {}) {
  if (!isPlainObject(ctx)) throw new LedgerError('INVALID_INPUT', 'a Cordis host context is required')
  const { dataDir, workspace, allowedBaseFiles, repository, githubTokenRef, subagentProvider, parentSessionId } = validateConfig(config, ctx)
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true })
  const artifactRoot = join(dataDir, 'evidence')
  if (!existsSync(artifactRoot)) mkdirSync(artifactRoot, { recursive: true })

  let ledger
  try {
    ledger = openLedger(join(dataDir, 'ledger.sqlite'))
  } catch (error) {
    if (error instanceof LedgerError) throw error
    throw new LedgerError('LEDGER_OPEN_FAILED', 'the single-writer ledger could not be opened')
  }

  const diagnostics = []
  let evidenceStore
  let host
  let acceptance
  let scheduler
  let control
  let workspaceAdapter
  let githubClient
  let routes = null
  let tools = null
  let unsubscribe = null
  let disposed = false
  const disposers = []

  try {
    const service = (name) => (typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name])
    const hostPorts = {
      ...(ports.host ?? {}),
      ...(subagentProvider !== null && ports.host?.providerName === undefined ? { providerName: subagentProvider } : {}),
      ...(parentSessionId !== null && ports.host?.parentSessionId === undefined ? { parentSessionId } : {}),
    }
    evidenceStore = createEvidenceStore({ ledger, artifactRoot })
    host = createHostAdapter({
      ctx,
      ledger,
      evidenceStore,
      ports: hostPorts,
      version: ports.version,
    })
    acceptance = createAcceptance({ ledger, evidenceStore })
    scheduler = createScheduler({ ledger, host })
    let tokenProvider = typeof ports.tokenProvider === 'function' ? ports.tokenProvider : null
    const credentials = service('credentials')
    if (tokenProvider === null && credentials && typeof credentials.resolve === 'function') {
      const reference = githubTokenRef ?? 'GITHUB_TOKEN'
      tokenProvider = async () => {
        const hit = await credentials.resolve(reference)
        const value = typeof hit === 'string' ? hit : hit?.value
        if (typeof value !== 'string' || value.length === 0) {
          throw new Error(`GitHub credential reference ${reference} is not configured`)
        }
        return value
      }
    }
    githubClient = ports.githubClient ?? (tokenProvider !== null
      ? new GitHubClient({ tokenProvider, fetchImpl: ports.fetchImpl })
      : null)
    workspaceAdapter = ports.workspace ?? createWorkspaceAdapter({
      host,
      ledger,
      ...(allowedBaseFiles !== null ? { allowedBaseFiles } : {}),
    })
    control = createControl({
      ledger,
      scheduler,
      acceptance,
      host,
      github: githubClient,
      workspace: workspaceAdapter,
      workspaceRoot: workspace,
      repository: repository ?? undefined,
      requireToolGuard: true,
    })
    host.bindControl(control)

    const registerCommand = (commands) => {
      if (!commands || typeof commands.register !== 'function') return false
      const dispose = commands.register({
        definitionId: 'dsh-autonomous-dev-team/autodev',
        name: 'autodev',
        description: '打开当前会话的自主开发团队右侧面板',
        handler: (invocation) => host.handleAutodevCommand({
          agent: invocation?.agent ?? invocation?.context?.agent,
          rawInput: invocation?.rawInput ?? '',
          signal: invocation?.signal,
        }),
      })
      disposers.push(typeof dispose === 'function' ? dispose : () => {})
      return true
    }
    try {
      const commands = service('commands')
      if (!registerCommand(commands) && typeof ctx?.inject === 'function') {
        ctx.inject(['commands'], (commandCtx) => {
          registerCommand(commandCtx?.commands ?? (typeof commandCtx?.get === 'function' ? commandCtx.get('commands') : null))
        })
      }
    } catch (error) {
      diagnostics.push(`COMMAND_REGISTRATION_FAILED:${error?.code ?? 'UNKNOWN'}`)
    }

    unsubscribe = host.subscribe((event) => {
      if (!isPlainObject(event)) return
      if (event.type === 'tool_receipt' && event.execution !== undefined && event.result !== undefined) {
        try {
          evidenceStore.captureToolReceipt(event.execution, event.result)
        } catch (error) {
          diagnostics.push(`EVIDENCE_CAPTURE_FAILED:${error?.code ?? 'UNKNOWN'}`)
        }
        return
      }
      if (event.type === 'job_settled') {
        const job = isPlainObject(event.job) ? event.job : null
        if (job !== null && typeof job.projectId === 'string' && typeof job.taskId === 'string' &&
            typeof job.attemptId === 'string' && typeof job.snapshotId === 'string') {
          try {
            evidenceStore.captureRuntimeReceipt({
              ...job,
              outcome: job.outcome ?? event.outcome ?? 'unknown',
              endedAt: job.endedAt ?? event.endedAt,
              exitCode: job.exitCode ?? event.exitCode,
            })
          } catch (error) {
            diagnostics.push(`EVIDENCE_CAPTURE_FAILED:${error?.code ?? 'UNKNOWN'}`)
          }
        }
        return
      }
      if (typeof event.projectId !== 'string') return
      if (!['started', 'settled', 'failed', 'quiescent'].includes(event.type)) return
      const observationKind = event.type === 'quiescent' ? 'quiescent' : event.type
      let errorCode = typeof event.errorCode === 'string' ? event.errorCode : null
      let diagnostic = null
      try {
        if (observationKind === 'settled' && typeof event.memberId === 'string') {
          const project = ledger.getProject(event.projectId)
          const member = ledger.getMember(event.projectId, event.memberId)
          if (project?.state === 'running' && member?.role === 'captain' && ledger.listTasks(event.projectId).length === 0) {
            errorCode = 'CAPTAIN_BOOTSTRAP_NO_TASKS'
            diagnostic = 'the captain activation settled while the running project still has no registered task'
          }
        }
        ledger.recordMemberObservation({
          projectId: event.projectId,
          memberId: event.memberId,
          sessionId: event.sessionId ?? null,
          kind: observationKind,
          errorCode,
          stopReason: event.stopReason ?? null,
          payload: {
            ...(diagnostic === null ? {} : { diagnostic }),
            ...(event.messageId ? { messageId: event.messageId } : {}),
          },
        })
      } catch (error) {
        diagnostics.push(`MEMBER_OBSERVATION_FAILED:${error?.code ?? 'UNKNOWN'}`)
      }
      // Internal host events only wake the coordinator; they never bypass the
      // persisted running/resume/pause gates in the ledger.
      Promise.resolve()
        .then(() => scheduler.tick({ projectId: event.projectId, eventId: event.eventId ?? event.type }))
        .catch(() => {})
    })

    try {
      routes = registerRoutes({ ctx, control })
      disposers.push(() => routes.dispose())
    } catch (error) {
      if (!(error instanceof HostUnsupportedError)) throw error
      diagnostics.push(...(error.diagnostics ?? [error.message]))
    }
    try {
      tools = registerAgentTools({ ctx, control, host })
      disposers.push(() => tools.dispose())
    } catch (error) {
      if (!(error instanceof HostUnsupportedError)) throw error
      diagnostics.push(...(error.diagnostics ?? [error.message]))
    }
  } catch (error) {
    try { host?.dispose?.() } catch { /* preserve the original failure */ }
    try { ledger.close() } catch { /* preserve the original failure */ }
    if (error instanceof LedgerError || error instanceof HostUnsupportedError) throw error
    const failure = new LedgerError('PLUGIN_ASSEMBLY_FAILED', 'the plugin could not be assembled; no partial team was started')
    failure.cause = error
    throw failure
  }

  let hostSettlement = null

  function dispose() {
    if (disposed) return { disposed: true, membersStopped: true, settlement: hostSettlement }
    disposed = true
    try { if (typeof unsubscribe === 'function') unsubscribe() } catch { /* continue disposal */ }
    while (disposers.length > 0) {
      const disposeOne = disposers.pop()
      try { disposeOne() } catch { /* continue disposal */ }
    }
    try { scheduler?.shutdown?.() } catch { /* reported below via ledger close */ }
    try {
      hostSettlement = Promise.resolve(host?.dispose?.()).catch(() => ({ disposed: true, membersStopped: false }))
    } catch {
      hostSettlement = Promise.resolve({ disposed: true, membersStopped: false })
    }
    try { control?.dispose?.() } catch { /* continue */ }
    if (host?.verificationPending) {
      hostSettlement = hostSettlement.then(result => { ledger.close(); return result }, error => { ledger.close(); throw error })
    } else {
      try { ledger.close() } catch { /* the ledger close failure is not hidden from a retry */ }
    }
    return { disposed: true, membersStopped: false, settlement: hostSettlement }
  }

  async function disposeGracefully() {
    const result = dispose()
    const settled = await result.settlement
    return { ...result, membersStopped: settled?.membersStopped === true }
  }

  return {
    name,
    contractVersion: CONTRACT_VERSION,
    version,
    workspace,
    dataDir,
    artifactRoot,
    ledger,
    evidenceStore,
    host,
    acceptance,
    scheduler,
    control,
    workspaceAdapter,
    githubClient,
    routes,
    tools,
    capabilities: host.capabilities(),
    diagnostics,
    dispose,
    disposeGracefully,
    get disposed() {
      return disposed
    },
  }
}

export function apply(ctx, config = {}) {
  const plugin = createPlugin({ ctx, config })
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => plugin.dispose())
  }
  return plugin
}
