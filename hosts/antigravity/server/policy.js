import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { sep } from 'node:path'
import { canonicalPath } from '../shared/core/execution.js'
import { OPEN_ATTEMPT_STATES } from '../shared/core/contracts.js'

const LEADING_MARKER_RE = /^\s*(?:<USER_REQUEST>\s*)?\[specodev-(coordinator|member):([0-9a-f-]+)\]/iu
const SUBAGENT_ENVELOPE_MARKER_RE = /\[Message\][^\n]*?\bcontent=\[specodev-(coordinator|member):([0-9a-f-]+)\]/iu

export const WRITE_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'create_file',
  'delete_file',
  'patch_file',
  'apply_patch',
])

export const EXEC_BLOCKED_TOOL_NAMES = new Set([
  'run_command',
  'run_workflow',
  'swarm',
  'define_subagent',
])

const CAPTAIN_HOST_TOOLS = new Set([
  'read_file',
  'send_message',
  'invoke_subagent',
  'manage_subagents',
])

// Native file write tools cannot be reliably completion-intercepted or serialized with revocation
// in Antigravity, so engineers are restricted to read_file + send_message + controlled MCP specodev_write.
const ENGINEER_HOST_TOOLS = new Set([
  'read_file',
  'send_message',
])

const READONLY_MEMBER_HOST_TOOLS = new Set([
  'read_file',
  'send_message',
])

const COORDINATOR_HOST_TOOLS = new Set([
  'read_file',
  'invoke_subagent',
  'send_message',
  'manage_subagents',
])

const INTERNAL_SPECODEV_TOOLS = new Set([
  'specodev_snapshot',
  'specodev_plan',
  'specodev_task',
  'specodev_dispatch',
  'specodev_guidance',
  'specodev_verify',
  'specodev_review',
  'specodev_team',
  'specodev_write',
])

const MEMBER_TASK_ACTIONS = new Set([
  'task.restate',
  'task.result',
  'handoff.receive',
  'handoff.handled',
])

const ROLE_MCP_TOOLS = {
  coordinator: new Set(['specodev_snapshot']),
  captain: new Set([
    'specodev_snapshot',
    'specodev_plan',
    'specodev_task',
    'specodev_dispatch',
    'specodev_guidance',
    'specodev_verify',
    'specodev_review',
    'specodev_team',
  ]),
  engineer: new Set([
    'specodev_snapshot',
    'specodev_task',
    'specodev_write',
    'specodev_verify',
    'specodev_guidance',
  ]),
  reviewer: new Set([
    'specodev_snapshot',
    'specodev_task',
    'specodev_review',
    'specodev_verify',
    'specodev_guidance',
  ]),
  critic: new Set([
    'specodev_snapshot',
    'specodev_task',
    'specodev_review',
    'specodev_guidance',
  ]),
}

export function extractLaunchMarker(text) {
  if (typeof text !== 'string' || text.length === 0) return null
  const match = LEADING_MARKER_RE.exec(text) ?? SUBAGENT_ENVELOPE_MARKER_RE.exec(text)
  if (!match) return null
  return {
    kind: match[1].toLowerCase(),
    nonce: match[2].toLowerCase(),
    raw: `[specodev-${match[1].toLowerCase()}:${match[2].toLowerCase()}]`,
  }
}

export function readTranscriptMarker(transcriptPath, maxBytes = 65_536) {
  if (typeof transcriptPath !== 'string' || transcriptPath.length === 0) return null
  let fd = null
  try {
    const stat = statSync(transcriptPath)
    if (!stat.isFile() || stat.size === 0) return null
    const length = Math.min(stat.size, maxBytes)
    const buf = Buffer.allocUnsafe(length)
    fd = openSync(transcriptPath, 'r')
    const bytesRead = readSync(fd, buf, 0, length, 0)
    const head = buf.subarray(0, bytesRead).toString('utf8')
    const lines = head.split(/\r?\n/u).slice(0, 6)
    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!line) continue
      let entry = null
      try {
        entry = JSON.parse(line)
      } catch {
        // Plain-text fallback only on line 0
        if (rawLine === lines[0]) return extractLaunchMarker(line)
        continue
      }
      if (!entry || typeof entry !== 'object') continue
      // Stop once the model has started responding; never scan tool outputs or later turns
      if (entry.type === 'PLANNER_RESPONSE' || entry.type === 'GENERIC') break
      const content = typeof entry.content === 'string' ? entry.content : ''
      if (entry.type === 'USER_INPUT') {
        const m = LEADING_MARKER_RE.exec(content)
        if (m) return { kind: m[1].toLowerCase(), nonce: m[2].toLowerCase(), raw: `[specodev-${m[1].toLowerCase()}:${m[2].toLowerCase()}]` }
      } else if (entry.type === 'SYSTEM_MESSAGE' && entry.source === 'SYSTEM') {
        const m = SUBAGENT_ENVELOPE_MARKER_RE.exec(content)
        if (m) return { kind: m[1].toLowerCase(), nonce: m[2].toLowerCase(), raw: `[specodev-${m[1].toLowerCase()}:${m[2].toLowerCase()}]` }
      }
    }
    return null
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

export function normalizeHookEvent(rawEvent) {
  const evt = rawEvent && typeof rawEvent === 'object' ? rawEvent : {}
  const toolCall = evt.toolCall && typeof evt.toolCall === 'object' ? evt.toolCall : {}
  const toolName = String(toolCall.name ?? evt.toolName ?? evt.tool_name ?? '').trim()
  const args = toolCall.args ?? evt.toolInput ?? evt.tool_input ?? {}
  const parsedArgs = typeof args === 'string'
    ? (() => { try { return JSON.parse(args) } catch { return {} } })()
    : (args && typeof args === 'object' ? args : {})
  const workspacePaths = Array.isArray(evt.workspacePaths)
    ? evt.workspacePaths
    : (Array.isArray(evt.workspace_paths) ? evt.workspace_paths : [])
  return {
    hookEventName: String(evt.hookEventName ?? evt.hook_event_name ?? ''),
    conversationId: String(evt.conversationId ?? evt.conversation_id ?? ''),
    transcriptPath: evt.transcriptPath ?? evt.transcript_path ?? null,
    lastUserInput: evt.lastUserInput ?? evt.last_user_input ?? null,
    workspacePaths: workspacePaths.filter((p) => typeof p === 'string' && p.length > 0),
    cwd: typeof evt.cwd === 'string' ? evt.cwd : null,
    toolName,
    toolArgs: parsedArgs,
  }
}

export function normalizeEffectiveTool(toolName, toolArgs) {
  let effectiveName = toolName
  let effectiveArgs = toolArgs && typeof toolArgs === 'object' ? toolArgs : {}
  if (effectiveName === 'call_mcp_tool') {
    const nested = typeof effectiveArgs.ToolName === 'string'
      ? effectiveArgs.ToolName
      : (typeof effectiveArgs.toolName === 'string' ? effectiveArgs.toolName : '')
    if (nested) {
      effectiveName = nested
      effectiveArgs = effectiveArgs.Arguments && typeof effectiveArgs.Arguments === 'object'
        ? effectiveArgs.Arguments
        : (effectiveArgs.arguments && typeof effectiveArgs.arguments === 'object' ? effectiveArgs.arguments : {})
    }
  }
  const specodevMatch = effectiveName.match(/^(?:mcp_[a-z0-9_-]+_)?(specodev_[a-z0-9_]+)$/iu)
  const canonicalSpecodev = specodevMatch ? specodevMatch[1].toLowerCase() : null
  return {
    rawName: toolName,
    effectiveName: canonicalSpecodev ?? effectiveName,
    effectiveArgs,
    isSpecodevTool: canonicalSpecodev !== null,
  }
}

function normCase(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p
}

export function requiresTeamBinding(tool) {
  return tool.isSpecodevTool && INTERNAL_SPECODEV_TOOLS.has(tool.effectiveName)
    && tool.effectiveName !== 'specodev_snapshot'
}

export function extractTargetWritePath(args) {
  if (!args || typeof args !== 'object') return null
  const candidate = args.Path ?? args.TargetFile ?? args.path ?? args.targetFile ?? args.file_path ?? null
  return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate.trim() : null
}

export function isPathInTaskScope({ workspaceRoot, targetPath, inScope }) {
  if (typeof workspaceRoot !== 'string' || workspaceRoot.length === 0) return { ok: false, reason: 'missing project workspace root' }
  if (typeof targetPath !== 'string' || targetPath.length === 0) return { ok: false, reason: 'missing target file path' }
  if (!Array.isArray(inScope) || inScope.length === 0) return { ok: false, reason: 'task defines no inScope paths' }
  let resolvedTarget
  try {
    resolvedTarget = canonicalPath(workspaceRoot, targetPath)
  } catch (error) {
    return { ok: false, reason: error?.message || 'target path is outside workspace or invalid' }
  }
  const normTarget = normCase(resolvedTarget)
  for (const rawScope of inScope) {
    if (typeof rawScope !== 'string' || rawScope.trim().length === 0) continue
    const cleaned = rawScope.trim()
    let resolvedScope
    try {
      resolvedScope = canonicalPath(workspaceRoot, cleaned === '.' ? '.' : cleaned.replace(/[\\/]+$/u, ''))
    } catch {
      continue
    }
    const normScope = normCase(resolvedScope)
    if (normTarget === normScope || normTarget.startsWith(normScope + sep)) {
      return { ok: true, resolvedTarget }
    }
  }
  return { ok: false, reason: `target path '${targetPath}' is outside task inScope` }
}

function deny(reason) {
  return { decision: 'deny', reason: `[specodev] ${reason}` }
}

const allow = () => ({ decision: 'allow' })

export function evaluatePreToolUse({
  rawEvent,
  runtimeStore,
  ledger,
  onCaptainBound = null,
  onMemberBound = null,
}) {
  const evt = normalizeHookEvent(rawEvent)
  const { conversationId } = evt
  const normalizedTool = normalizeEffectiveTool(evt.toolName, evt.toolArgs)

  // Always record observed workspace path for unbound root sessions
  let binding = conversationId ? runtimeStore.getConversation(conversationId) : null
  if (!binding && conversationId) {
    const marker = extractLaunchMarker(evt.lastUserInput) ?? readTranscriptMarker(evt.transcriptPath)
    if (marker) {
      const preMarker = typeof runtimeStore.getLaunchMarker === 'function'
        ? runtimeStore.getLaunchMarker(marker.nonce)
        : null
      if (preMarker) {
        const preProject = ledger.getProject(preMarker.projectId)
        if (!preProject || preProject.state !== 'running') {
          return deny(`project is in state '${preProject?.state ?? 'missing'}'; cannot bind launch marker`)
        }
        if (preMarker.kind === 'member' && preMarker.role !== 'captain' && preMarker.attemptId) {
          let preAttempt = null
          try { preAttempt = ledger.getAttempt(preMarker.projectId, preMarker.attemptId) } catch { preAttempt = null }
          // I08: Only an unactivated 'reserved' attempt can establish a new conversation binding
          if (!preAttempt || preAttempt.state !== 'reserved') {
            return deny(`attempt '${preMarker.attemptId}' is no longer bindable (state '${preAttempt?.state ?? 'missing'}')`)
          }
        }
      }
      const consumed = runtimeStore.consumeLaunchMarker({
        nonce: marker.nonce,
        conversationId,
        expectedKind: marker.kind,
      })
      if (!consumed.ok) {
        return deny(`launch marker rejected (${consumed.code})`)
      }
      binding = consumed.binding
      if (!consumed.reused) {
        if (binding.kind === 'member' && binding.role === 'captain') {
          onCaptainBound?.({
            projectId: binding.projectId,
            memberId: binding.memberId,
            sessionId: conversationId,
            operationId: consumed.marker.operationId ?? null,
          })
        } else if (binding.kind === 'member') {
          onMemberBound?.({
            projectId: binding.projectId,
            memberId: binding.memberId,
            role: binding.role,
            attemptId: binding.attemptId,
            sessionId: conversationId,
            nonce: marker.nonce,
          })
        }
      }
    }
  }

  // Record root/unmanaged workspacePaths for resolveSessionStart
  if (!binding && conversationId && evt.workspacePaths.length > 0) {
    runtimeStore.recordWorkspace({
      sessionId: conversationId,
      workspace: evt.workspacePaths[0],
      source: 'host_workspace_paths',
    })
  }

  // Unrelated ordinary Antigravity session
  if (!binding) {
    if (requiresTeamBinding(normalizedTool)) {
      return deny(`${normalizedTool.effectiveName} is reserved for bound team members`)
    }
    return allow()
  }

  if (!binding.active) {
    return deny('member binding has been revoked or stopped')
  }

  const project = ledger.getProject(binding.projectId)
  if (!project) {
    return deny('bound project no longer exists in ledger')
  }

  // Coordinator wrapper guard
  if (binding.kind === 'coordinator') {
    if (normalizedTool.effectiveName === 'read_file' || normalizedTool.effectiveName === 'specodev_snapshot') {
      return allow()
    }
    if (normalizedTool.effectiveName === 'manage_subagents') {
      const action = String(normalizedTool.effectiveArgs?.Action ?? '')
      return action === 'list' ? allow() : deny('coordinator may only list subagents')
    }
    if (project.state !== 'running') {
      return deny(`project is in state '${project.state}'; coordinator cannot launch captain`)
    }
    if (normalizedTool.effectiveName === 'invoke_subagent') {
      const typeName = String(normalizedTool.effectiveArgs?.TypeName ?? '')
      if (typeName !== 'specodev-captain') {
        return deny(`coordinator may only invoke specodev-captain, not '${typeName}'`)
      }
      const expected = runtimeStore.findCaptainNonceForCoordinator(conversationId)
      const prompt = String(normalizedTool.effectiveArgs?.Prompt ?? '')
      const marker = extractLaunchMarker(prompt)
      if (expected?.captainNonce && marker?.nonce !== expected.captainNonce) {
        return deny('coordinator must forward the issued captain launch marker verbatim')
      }
      return allow()
    }
    if (normalizedTool.effectiveName === 'send_message') {
      const captain = ledger.listMembers(project.id).find((m) => m.role === 'captain')
      const recipient = String(normalizedTool.effectiveArgs?.Recipient ?? '')
      if (!captain?.sessionId || recipient !== captain.sessionId) {
        return deny('coordinator may only message the bound captain subagent session')
      }
      return allow()
    }
    return deny(`tool '${normalizedTool.effectiveName}' is forbidden in coordinator session`)
  }

  // Member subagent guard
  const member = ledger.getMember(project.id, binding.memberId)
  if (!member || member.retireState === 'retired' || member.retireState === 'pending') {
    if (normalizedTool.effectiveName === 'specodev_snapshot' || normalizedTool.effectiveName === 'read_file') {
      return allow()
    }
    return deny('member is retired or pending retirement')
  }

  const role = member.role
  if (normalizedTool.isSpecodevTool) {
    const allowedMcp = ROLE_MCP_TOOLS[role]
    if (!allowedMcp || !allowedMcp.has(normalizedTool.effectiveName)) {
      return deny(`role '${role}' cannot call '${normalizedTool.effectiveName}'`)
    }
    if (normalizedTool.effectiveName === 'specodev_task' && role !== 'captain') {
      const actionType = String(normalizedTool.effectiveArgs?.type ?? '')
      if (!MEMBER_TASK_ACTIONS.has(actionType)) {
        return deny(`role '${role}' cannot perform '${actionType || 'unknown'}' via specodev_task`)
      }
    }
    if (normalizedTool.effectiveName !== 'specodev_snapshot' && project.state !== 'running') {
      return deny(`project is in state '${project.state}'; mutations blocked until explicit user resume`)
    }
    if (normalizedTool.effectiveName === 'specodev_verify') {
      const caps = Array.isArray(project.authorization?.capabilities) ? project.authorization.capabilities : []
      if (!caps.includes('verification')) {
        return deny('project lacks authorized verification capability')
      }
    }
    if (normalizedTool.effectiveName === 'specodev_write') {
      if (role !== 'engineer') {
        return deny(`role '${role}' cannot call 'specodev_write'`)
      }
      if (member.retireState === 'pending' || member.retireState === 'retired') {
        return deny('member is retired or pending retirement')
      }
      if (typeof member.sessionId !== 'string' || member.sessionId !== conversationId) {
        return deny('conversation is no longer the active session for this member')
      }
      const caps = Array.isArray(project.authorization?.capabilities) ? project.authorization.capabilities : []
      if (!caps.includes('workspace_write')) {
        return deny('project lacks authorized workspace_write capability')
      }
      const attemptId = member.currentAttemptId
      if (!attemptId) {
        return deny('engineer has no active dispatched attempt')
      }
      if (typeof binding.attemptId !== 'string' || binding.attemptId !== attemptId) {
        return deny('binding attemptId does not match the member current active attempt')
      }
      if (normalizedTool.effectiveArgs?.attemptId && normalizedTool.effectiveArgs.attemptId !== attemptId) {
        return deny('requested attemptId does not match the member current active attempt')
      }
      const attempt = ledger.getAttempt(project.id, attemptId)
      if (!attempt || attempt.state !== 'active' || attempt.memberId !== member.id) {
        return deny('engineer attempt is no longer active or has been fenced')
      }
      if (!project.runId || !attempt.runId || attempt.runId !== project.runId) {
        return deny('engineer attempt belongs to an outdated run generation')
      }
      if (typeof attempt.sessionId !== 'string' || attempt.sessionId !== conversationId) {
        return deny('engineer attempt belongs to a different session')
      }
      if (attempt.restatement === null) {
        return deny('submit task.restate via specodev_task before editing workspace files')
      }
      const task = ledger.getTask(project.id, attempt.taskId)
      if (!task || task.state !== 'running' || task.currentAttemptId !== attempt.id) {
        return deny('assigned task is not actively running on this attempt')
      }
      const targetPath = extractTargetWritePath(normalizedTool.effectiveArgs)
      const scopeCheck = isPathInTaskScope({
        workspaceRoot: project.workspace,
        targetPath,
        inScope: task.inScope,
      })
      if (!scopeCheck.ok) {
        return deny(scopeCheck.reason)
      }
    }
    return allow()
  }

  if (EXEC_BLOCKED_TOOL_NAMES.has(normalizedTool.effectiveName)) {
    return deny(`tool '${normalizedTool.effectiveName}' is disabled; verification must run via specodev_verify`)
  }

  if (WRITE_TOOL_NAMES.has(normalizedTool.effectiveName)) {
    return deny(
      `native write tool '${normalizedTool.effectiveName}' is disabled for managed team members because it cannot be reliably intercepted; use controlled MCP tool 'specodev_write'`,
    )
  }

  if (role === 'captain') {
    if (!CAPTAIN_HOST_TOOLS.has(normalizedTool.effectiveName)) {
      return deny(`read-only captain cannot use '${normalizedTool.effectiveName}'`)
    }
    if (normalizedTool.effectiveName !== 'read_file' && project.state !== 'running') {
      return deny(`project is in state '${project.state}'; captain dispatch blocked`)
    }
    if (normalizedTool.effectiveName === 'invoke_subagent') {
      const typeName = String(normalizedTool.effectiveArgs?.TypeName ?? '')
      if (!['specodev-engineer', 'specodev-reviewer', 'specodev-critic'].includes(typeName)) {
        return deny(`captain cannot invoke '${typeName}'`)
      }
      const marker = extractLaunchMarker(String(normalizedTool.effectiveArgs?.Prompt ?? ''))
      if (!marker || marker.kind !== 'member') {
        return deny('captain must call specodev_dispatch and embed the issued [specodev-member:...] launch marker')
      }
    }
    return allow()
  }

  if (role === 'reviewer' || role === 'critic') {
    if (!READONLY_MEMBER_HOST_TOOLS.has(normalizedTool.effectiveName)) {
      return deny(`read-only role '${role}' cannot use '${normalizedTool.effectiveName}'`)
    }
    return allow()
  }

  if (role === 'engineer') {
    if (!ENGINEER_HOST_TOOLS.has(normalizedTool.effectiveName)) {
      return deny(`engineer cannot use '${normalizedTool.effectiveName}'`)
    }
    return allow()
  }

  return deny(`unsupported member role '${role}'`)
}
