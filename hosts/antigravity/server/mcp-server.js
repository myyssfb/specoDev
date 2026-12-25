import { createHash } from 'node:crypto'
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { createAcceptance } from '../shared/core/acceptance.js'
import {
  ACTION_PAYLOAD_FIELDS,
  ACTION_REQUIRED_FIELDS,
  CONTRACT_VERSION,
  LedgerError,
  ROLE_FOR_TASK_KIND,
  computeVerifyCommandDigest,
  isPlainObject,
} from '../shared/core/contracts.js'
import { freezeExecution } from '../shared/core/execution.js'
import { createControl } from '../shared/core/control.js'
import { openLedger } from '../shared/core/ledger.js'
import { createScheduler } from '../shared/core/scheduler.js'
import { GitHubClient } from '../shared/github/client.js'
import { createWorkspaceAdapter } from '../shared/github/workspace.js'
import { createEvidenceStore, redactSensitiveObject, redactSensitiveText } from '../shared/host/evidence.js'
import { createAntigravityHostAdapter, computeObservedEnvDigest, resolveLiveNormativeRefsForReview } from './host-adapter.js'
import { createControlledWriteGate } from './controlled-write.js'
import {
  cleanupFailedFreshGeneration,
  ensureActiveDataGeneration,
  finalizeFreshGenerationManifest,
  markPostSwitchWrite,
} from './data-generation.js'
import { requestPrimaryIpc, startHookIpcServer } from './ipc.js'
import { resolveDataDir, resolveDataPaths, resolvePluginRoot } from './paths.js'
import { isPathInTaskScope } from './policy.js'
import { openRuntimeStore } from './runtime-store.js'
import { createReceiptProtector } from './receipt-protector.js'
import { inspectResumeWorkspace, reviewWorkspace } from './resume-workspace.js'
import { resolveMountedSkills } from './skills-catalog.js'
import {
  archiveAcceptedRequirement,
  lintAcceptanceCriteria,
  readWorkspaceMemory,
} from './workspace-memory.js'

const UI_RESOURCE_URI = 'ui://specodev/panel.html'
const PROTOCOL_VERSION = '2025-11-25'
const MODEL_TEXT_LIMIT = 24_000

const FORBIDDEN_INPUT_FIELDS = Object.freeze([
  'actor', 'role', 'memberId', 'sessionId', 'userApproved', 'approved', 'authorization', 'evidenceIdsRaw',
])

const MODEL_TOOL_SPECS = Object.freeze([
  {
    name: 'specodev_panel',
    description: 'Open or refresh the SpecoDev autonomous development team side pane in Antigravity.',
    panelOnly: true,
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        projectId: { type: 'string', maxLength: 80 },
      },
    },
    _meta: {
      ui: { resourceUri: UI_RESOURCE_URI, visibility: ['model', 'app'] },
      'com.google.antigravity/ui': {
        entrypoints: [{ type: 'aux_pane', title: 'SpecoDev' }],
      },
    },
  },
  {
    name: 'specodev_session',
    description: 'Inspect Antigravity host model tiers or available local/workspace skills, read current session team draft/state, or prepare a controlled team draft before user confirmation.',
    sessionTool: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['get', 'prepare', 'models', 'skills'] },
        expectedRevision: { type: 'integer', minimum: 0 },
        requestId: { type: 'string', minLength: 8, maxLength: 80 },
        draft: { type: 'object' },
      },
    },
  },
  {
    name: 'specodev_snapshot',
    description: 'Read current project state, requirements, tasks, plan, members, roleSkills, evidence, reviews, and host readiness. Supports revision-locked pagination via cursor/expectedRevision, section (summary|requirements|tasks|plan|evidence|handoffs|messages|reviews|evidence_output|item_detail), offset, limit, itemId, charOffset, maxChars, and filters.',
    readOnly: true,
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    actions: [],
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['projectId'],
      properties: {
        projectId: { type: 'string', minLength: 1, maxLength: 80 },
        section: { type: 'string', enum: ['summary', 'requirements', 'tasks', 'plan', 'evidence', 'handoffs', 'messages', 'reviews', 'evidence_output', 'item_detail'] },
        offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        expectedRevision: { type: 'integer', minimum: 1 },
        cursor: { type: 'string', minLength: 4, maxLength: 1024 },
        itemId: { type: 'string', minLength: 1, maxLength: 80 },
        charOffset: { type: 'integer', minimum: 0 },
        taskId: { type: 'string', minLength: 1, maxLength: 80 },
        requirementId: { type: 'string', minLength: 1, maxLength: 80 },
        snapshotId: { type: 'string', minLength: 1, maxLength: 80 },
        evidenceId: { type: 'string', minLength: 1, maxLength: 80 },
        maxChars: { type: 'integer', minimum: 200, maximum: 16000 },
        field: { type: 'string', minLength: 1, maxLength: 120 },
      },
    },
  },
  {
    name: 'specodev_plan',
    description: 'Captain-only: maintain project goal, versioned requirements (with change impact), and versioned plan.',
    actions: ['project.update', 'requirement.add', 'requirement.update', 'plan.save'],
  },
  {
    name: 'specodev_task',
    description: 'Maintain tasks, retry or supersede failed tasks, submit required restatement/results, or receive/handle handoffs.',
    actions: ['task.add', 'task.edit', 'task.retry', 'task.supersede', 'task.reassign', 'task.restate', 'task.result', 'handoff.receive', 'handoff.handled'],
  },
  {
    name: 'specodev_dispatch',
    description: 'Captain-only: dispatch ready work to a member (returns launch marker/brief with mounted skills) or prepare an accepted PR.',
    actions: ['task.dispatch', 'pr.prepare'],
  },
  {
    name: 'specodev_guidance',
    description: 'Send tracked guidance or fetch PR feedback summary.',
    actions: ['message.send', 'message.handled', 'pr.feedback.refresh'],
  },
  {
    name: 'specodev_verify',
    description: 'Run a frozen verification command for the active task attempt and capture a host evidence receipt.',
    actions: ['verification.run'],
  },
  {
    name: 'specodev_review',
    description: 'Independent reviewer/critic: draft review, request critic, submit critic, or finalize verdict.',
    actions: ['review.draft', 'review.critic.request', 'review.finalize', 'critic.submit'],
  },
  {
    name: 'specodev_team',
    description: 'Captain-only adaptive team policy lookup, scaling, and retirement.',
    actions: ['team.policy.get', 'team.scale', 'team.retire'],
  },
  {
    name: 'specodev_write',
    description: 'Engineer-only controlled workspace file writer. Native file write tools are disabled; all managed edits must go through specodev_write after task.restate.',
    controlledWrite: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['projectId', 'taskId', 'attemptId', 'path'],
      properties: {
        projectId: { type: 'string', minLength: 1, maxLength: 80 },
        taskId: { type: 'string', minLength: 1, maxLength: 80 },
        attemptId: { type: 'string', minLength: 1, maxLength: 80 },
        path: { type: 'string', minLength: 1, maxLength: 500 },
        mode: { type: 'string', enum: ['write', 'edit', 'delete'] },
        content: { type: 'string' },
        target: { type: 'string' },
        replacement: { type: 'string' },
        replaceAll: { type: 'boolean' },
        expectedOriginalSha256: { type: ['string', 'null'] },
      },
    },
  },
])

const APP_ONLY_TOOLS = Object.freeze([
  {
    name: 'specodev_ui_poll',
    description: 'App-only UI state poll bound to host conversation identity.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'specodev_ui_start_team',
    description: 'App-only user click handler to authorize draft and initiate captain start.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['requestId', 'expectedDraftRevision', 'draftDigest', 'capabilities'],
      properties: {
        requestId: { type: 'string', minLength: 8, maxLength: 80 },
        expectedDraftRevision: { type: 'integer', minimum: 0 },
        draftDigest: { type: 'string', minLength: 16, maxLength: 128 },
        capabilities: { type: 'array', items: { type: 'string' } },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'specodev_ui_confirm_captain',
    description: 'App-only confirmation callback after coordinator dispatch.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['projectId', 'outcome'],
      properties: {
        projectId: { type: 'string', minLength: 1, maxLength: 80 },
        operationId: { type: ['string', 'null'] },
        outcome: { type: 'string', enum: ['dispatched', 'failed'] },
        errorCode: { type: ['string', 'null'] },
        reason: { type: ['string', 'null'] },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'specodev_ui_action',
    description: 'App-only user control envelope action (pause, stop, resume, guidance, settings, authorize, PR feedback decision, merge notice).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['projectId', 'type', 'expectedRevision', 'requestId', 'payload'],
      properties: {
        projectId: { type: 'string', minLength: 1, maxLength: 80 },
        type: { type: 'string' },
        expectedRevision: { type: 'integer', minimum: 1 },
        requestId: { type: 'string', minLength: 8, maxLength: 80 },
        payload: { type: 'object' },
        resumeDigest: { type: 'string', pattern: '^[0-9a-f]{64}$' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'specodev_ui_release_workspace',
    description: 'App-only user click handler to stop another session team holding this workspace lease while preserving all its ledger history.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['projectId', 'requestId'],
      properties: {
        projectId: { type: 'string', minLength: 1, maxLength: 80 },
        requestId: { type: 'string', minLength: 8, maxLength: 80 },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'specodev_ui_confirm_quiescence',
    description: 'App-only explicit user attestation confirming an unsettled execution has exited, recording an audit observation and settling quiescence.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['projectId', 'expectedRevision', 'requestId', 'attemptId', 'expectedGeneration', 'reason'],
      properties: {
        projectId: { type: 'string', minLength: 1, maxLength: 80 },
        expectedRevision: { type: 'integer', minimum: 1 },
        requestId: { type: 'string', minLength: 8, maxLength: 80 },
        attemptId: { type: 'string', minLength: 1, maxLength: 80 },
        expectedGeneration: { type: 'integer', minimum: 1 },
        reason: { type: 'string', minLength: 1, maxLength: 500 },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
])

function parseCliArg(argv, flag) {
  const idx = argv.indexOf(flag)
  return idx >= 0 && typeof argv[idx + 1] === 'string' ? argv[idx + 1] : null
}

function describeActionPayloads(actions) {
  if (!Array.isArray(actions) || actions.length === 0) return ''
  return actions.map((act) => {
    const req = ACTION_REQUIRED_FIELDS[act] ?? []
    const allowed = ACTION_PAYLOAD_FIELDS[act] ?? []
    const opt = allowed.filter((k) => !req.includes(k))
    const parts = []
    if (req.length > 0) parts.push(`required: ${req.join(', ')}`)
    if (opt.length > 0) parts.push(`optional: ${opt.join(', ')}`)
    return `${act}({ ${parts.join('; ') || 'empty'} })`
  }).join(' | ')
}

const PAYLOAD_FIELD_SCHEMAS = Object.freeze({
  id: { type: 'string' },
  name: { type: 'string' },
  goal: { type: 'string' },
  title: { type: 'string' },
  body: { type: 'string' },
  reason: { type: 'string' },
  summary: { type: 'string' },
  requirementId: { type: 'string' },
  taskId: { type: 'string' },
  attemptId: { type: 'string' },
  memberId: { type: 'string' },
  toMemberId: { type: 'string' },
  recipientId: { type: 'string' },
  handoffId: { type: 'string' },
  batchId: { type: 'string' },
  draftId: { type: 'string' },
  snapshotId: { type: 'string' },
  commandId: { type: 'string' },
  prId: { type: 'string' },
  nextStepId: { type: 'string' },
  idempotencyKey: { type: 'string' },
  implements: { type: 'string', description: 'Plain text summary of what will be implemented (string, not array)' },
  acceptance: { type: 'string', description: 'Plain text restatement of acceptance criteria (string, not array)' },
  excluded: { type: 'string', description: 'Plain text list of out-of-scope items (string, not array)' },
  kind: { type: 'string', enum: ['work', 'implementation', 'verification', 'review', 'critic', 'repair', 'integration'] },
  status: { type: 'string', enum: ['completed', 'failed'] },
  verdict: { type: 'string', enum: ['pass', 'needs_revision', 'blocked'] },
  position: { type: 'string', enum: ['agree', 'challenge', 'needs_evidence'] },
  role: { type: 'string', enum: ['engineer', 'reviewer', 'critic'] },
  type: { type: 'string', enum: ['guidance', 'replaceable-status', 'decision', 'evidence', 'stop'] },
  count: { type: 'integer', minimum: 0, maximum: 8 },
  background: { type: 'boolean' },
  dependencies: { type: 'array', items: { type: 'string' } },
  replacementTaskIds: { type: 'array', items: { type: 'string' }, description: 'Existing non-cancelled replacement task IDs covering the superseded task' },
  inScope: { type: 'array', items: { type: 'string' } },
  skills: { type: 'array', items: { type: 'string' }, description: 'Optional whitelist of skill names mounted for this task' },
  evidenceIds: { type: 'array', items: { type: 'string' } },
  handledMessageIds: { type: 'array', items: { type: 'string' } },
  waiting: { type: 'array', items: { type: 'string' } },
  decisions: { type: 'array', items: { type: 'object' }, description: 'Business decision records (id, question, status, answer, decisionBasis, affectedTaskIds); decidedBy is derived from the host actor' },
  decisionRefs: { type: 'array', items: { type: 'string' }, description: 'IDs of pending/decided business decisions this task depends on' },
  sourceRef: { type: 'string' },
  sourceRefs: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'object' }] } },
  addressesFindingIds: { type: 'array', items: { type: 'string' }, description: 'Finding IDs this repair task explicitly addresses' },
  resolvedFindingIds: { type: 'array', items: { type: 'string' }, description: 'Finding IDs verified closed in this re-review' },
  normativeRefs: { type: 'array', items: { type: 'object' }, description: 'Applied skill/constitution version references' },
  steps: { type: 'array', items: { type: 'object' } },
  acceptanceCriteria: { type: 'array', items: { type: 'object' } },
  verifyCommands: { type: 'array', items: { type: 'object' } },
  criteria: { type: 'array', items: { type: 'object' }, description: 'Per-target per-criterion evaluations; passed entries MUST include non-empty reason, businessBasis, normativeCheck, and evidenceIds (plus targetTaskId when shared across multiple targets)' },
  findings: { type: 'array', items: { type: 'object' } },
  evidenceReuseProofs: { type: 'array', items: { type: 'object' }, description: 'D03 4-part equivalence proofs (inputs, command, environment, scope) required when reusing prior-spec execution receipts' },
  dismissedFindings: { type: 'array', items: { type: 'object' }, description: 'Formal false-positive rebuttals for Critic findings (requires findingId, disposition="false_positive", rebuttalReason, evidenceIds)' },
  criticResolution: { type: 'object', description: 'Required resolution for Critic needs_evidence / challenge (mode: supplemental_evidence|written_rebuttal|escalate_to_user with verifiable host evidenceIds)' },
  notes: { type: 'string', description: 'Optional Critic notes or requested evidence description' },
  decisionBasis: { type: 'string', description: 'Decision maker rationale recorded on requirement revisions' },
  impactAssessment: { type: 'object', description: 'Optional explicit affectedTaskIds narrowing and basis when sourceRefs change' },
  patch: { type: 'object' },
  failure: { type: 'object' },
})

function actionInputSchema(actions) {
  const allFields = new Set()
  for (const act of actions ?? []) {
    for (const field of ACTION_PAYLOAD_FIELDS[act] ?? []) allFields.add(field)
  }
  const payloadProperties = {}
  for (const field of allFields) {
    payloadProperties[field] = PAYLOAD_FIELD_SCHEMAS[field] ?? {}
  }
  return {
    type: 'object',
    additionalProperties: false,
    required: ['projectId', 'type', 'expectedRevision', 'requestId', 'payload'],
    properties: {
      projectId: { type: 'string', minLength: 1, maxLength: 80 },
      type: { type: 'string', enum: actions },
      expectedRevision: { type: 'integer', minimum: 0 },
      requestId: { type: 'string', minLength: 8, maxLength: 80 },
      payload: {
        type: 'object',
        description: `Action-specific payload fields — ${describeActionPayloads(actions)}`,
        ...(Object.keys(payloadProperties).length > 0 ? { properties: payloadProperties } : {}),
      },
    },
  }
}

function clipped(value, limit = 2500) {
  if (typeof value !== 'string') return value ?? null
  // I12: Always redact sensitive secrets on full text BEFORE clipping!
  const redacted = redactSensitiveText(value)
  return redacted.length > limit ? `${redacted.slice(0, limit)}…` : redacted
}

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]{8,80}$/u

function unquoteArgValue(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    try { return String(JSON.parse(trimmed)) } catch { return trimmed.slice(1, -1) }
  }
  return trimmed
}

function summarizeToolCall(call) {
  const rawName = String(call?.name ?? '').trim()
  const shortName = rawName.replace(/^mcp_[a-z0-9_-]+_(?:specodev|autodev)_/iu, 'specodev_')
  const args = isPlainObject(call?.args) ? call.args : {}
  const actionType = unquoteArgValue(args.type)
  const pathVal = unquoteArgValue(args.Path ?? args.path ?? args.TargetFile ?? '')
  const fileLabel = pathVal ? basename(pathVal.replace(/\\/gu, '/')) : ''

  if (shortName === 'read_file') return { label: `读取 ${fileLabel || '文件'}`, detail: pathVal }
  if (shortName === 'specodev_write') return { label: `受控写入 ${fileLabel || '文件'}`, detail: pathVal }
  if (shortName === 'edit_file' || shortName === 'write_file') return { label: `编辑 ${fileLabel || '文件'}`, detail: pathVal }
  if (shortName === 'specodev_snapshot') return { label: '读取项目账本快照', detail: '' }
  if (shortName === 'specodev_plan') return { label: `规划操作 (${actionType || 'plan'})`, detail: '' }
  if (shortName === 'specodev_task') {
    if (actionType === 'task.restate') return { label: '提交开工复述 (task.restate)', detail: '' }
    if (actionType === 'task.result') return { label: '提交任务结果 (task.result)', detail: '' }
    if (actionType === 'task.add') return { label: '新建任务卡', detail: '' }
    if (actionType === 'task.retry') return { label: '重置失败任务重试', detail: '' }
    return { label: `任务操作 (${actionType || 'task'})`, detail: '' }
  }
  if (shortName === 'specodev_verify') return { label: '执行主机验证命令 (specodev_verify)', detail: '' }
  if (shortName === 'specodev_review') return { label: `独立验收 (${actionType || 'review'})`, detail: '' }
  if (shortName === 'specodev_dispatch') return { label: `派发任务 (${actionType || 'dispatch'})`, detail: '' }
  if (shortName === 'specodev_team') return { label: `团队编制调整 (${actionType || 'team'})`, detail: '' }
  if (shortName === 'invoke_subagent') return { label: `拉起子代理 ${unquoteArgValue(args.TypeName) || ''}`.trim(), detail: unquoteArgValue(args.Role) }
  if (shortName === 'send_message') return { label: '向成员/队长发送消息', detail: '' }
  return { label: `调用 ${shortName || 'tool'}`, detail: '' }
}

export function readMemberLiveTrajectory(sessionId, { brainRoot = null, maxSteps = 8, tailBytes = 48_000 } = {}) {
  if (typeof sessionId !== 'string' || !SAFE_SESSION_ID_RE.test(sessionId)) {
    return { sessionId: sessionId ?? null, steps: [], lastAt: null, observedModel: null }
  }
  const root = brainRoot ?? join(homedir(), '.gemini', 'antigravity', 'brain')
  const transcriptPath = join(root, sessionId, '.system_generated', 'logs', 'transcript.jsonl')
  if (!existsSync(transcriptPath)) {
    return { sessionId, steps: [], lastAt: null, observedModel: null }
  }
  let fd = null
  try {
    const stat = statSync(transcriptPath)
    if (!stat.isFile() || stat.size === 0) return { sessionId, steps: [], lastAt: null, observedModel: null }
    const start = Math.max(0, stat.size - tailBytes)
    const length = stat.size - start
    const buf = Buffer.allocUnsafe(length)
    fd = openSync(transcriptPath, 'r')
    const bytesRead = readSync(fd, buf, 0, length, start)
    const text = buf.subarray(0, bytesRead).toString('utf8')
    const lines = text.split(/\r?\n/u)
    if (start > 0 && lines.length > 1) lines.shift()
    const steps = []
    let observedModel = null
    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!line) continue
      let entry = null
      try { entry = JSON.parse(line) } catch { continue }
      if (!entry || typeof entry !== 'object') continue
      if (typeof entry.model === 'string' && entry.model.trim().length > 0) {
        observedModel = entry.model.trim()
      }
      const at = typeof entry.created_at === 'string' ? entry.created_at : null
      const status = String(entry.status ?? 'DONE')
      if (entry.type === 'PLANNER_RESPONSE') {
        const calls = Array.isArray(entry.tool_calls) ? entry.tool_calls : []
        if (calls.length > 0) {
          for (const call of calls) {
            const summary = summarizeToolCall(call)
            steps.push({
              at,
              kind: 'tool',
              label: summary.label,
              detail: clipped(redactSensitiveText(summary.detail), 120),
              status: status === 'ERROR' ? 'error' : 'done',
            })
          }
        } else if (typeof entry.content === 'string' && entry.content.trim().length > 0) {
          const clean = redactSensitiveText(entry.content.replace(/\s+/gu, ' ').trim())
          steps.push({
            at,
            kind: 'message',
            label: '阶段汇报',
            detail: clipped(clean, 140),
            status: status === 'ERROR' ? 'error' : 'done',
          })
        }
      } else if (entry.type === 'ERROR_MESSAGE' || status === 'ERROR') {
        const errText = redactSensitiveText(String(entry.error ?? entry.content ?? '执行出错').replace(/\s+/gu, ' ').trim())
        steps.push({
          at,
          kind: 'error',
          label: '执行遇到错误',
          detail: clipped(errText, 140),
          status: 'error',
        })
      }
    }
    const recent = steps.slice(-maxSteps)
    return {
      sessionId,
      steps: recent,
      lastAt: recent.length > 0 ? recent[recent.length - 1].at : null,
      observedModel,
    }
  } catch {
    return { sessionId, steps: [], lastAt: null, observedModel: null }
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

export function readEvidenceOutputs(evidenceStore, evidenceList, maxChars = 2400, { activeSnapshotId = null, maxPreviews = 30 } = {}) {
  const outputs = {}
  if (!evidenceStore || typeof evidenceStore.readArtifactPreview !== 'function' || !Array.isArray(evidenceList)) {
    return outputs
  }
  // M04: Prioritize active snapshot receipts and newest entries rather than slicing oldest 30.
  const indexed = evidenceList.map((ev, idx) => ({ ev, idx }))
  indexed.sort((a, b) => {
    const aActive = activeSnapshotId && a.ev?.snapshotId === activeSnapshotId ? 1 : 0
    const bActive = activeSnapshotId && b.ev?.snapshotId === activeSnapshotId ? 1 : 0
    if (aActive !== bActive) return bActive - aActive
    const aTs = Number.isFinite(a.ev?.createdAt) ? a.ev.createdAt : a.idx
    const bTs = Number.isFinite(b.ev?.createdAt) ? b.ev.createdAt : b.idx
    if (aTs !== bTs) return bTs - aTs
    return b.idx - a.idx
  })
  for (const { ev } of indexed.slice(0, maxPreviews)) {
    const preview = evidenceStore.readArtifactPreview(ev?.artifactRefs, { maxChars })
    if (preview) {
      outputs[ev.id] = preview
    }
  }
  return outputs
}

export function formatSnapshotForModel(snap) {
  if (!isPlainObject(snap)) return snap
  const project = isPlainObject(snap.project) ? snap.project : {}
  return {
    contractVersion: snap.contractVersion ?? CONTRACT_VERSION,
    projectId: project.id ?? null,
    revision: project.revision ?? null,
    project: {
      id: project.id ?? null,
      name: project.name ?? null,
      state: project.state ?? null,
      revision: project.revision ?? null,
      goal: clipped(project.goal, 2500),
      workspace: clipped(project.workspace, 500),
      activeRequirementId: project.activeRequirementId ?? null,
      capabilities: Array.isArray(project.authorization?.capabilities) ? project.authorization.capabilities : [],
      roleSkills: isPlainObject(project.settings?.roleSkills) ? project.settings.roleSkills : {},
    },
    host: snap.host ?? { state: 'unknown', missing: [] },
    requirementsCount: Array.isArray(snap.requirements) ? snap.requirements.length : 0,
    requirements: Array.isArray(snap.requirements) ? snap.requirements.slice(0, 15).map((r) => ({
      id: r.id,
      title: clipped(r.title, 300),
      state: r.state,
      specVersion: r.specVersion ?? 1,
      acceptanceCriteria: Array.isArray(r.acceptanceCriteria) ? r.acceptanceCriteria.slice(0, 15) : [],
    })) : [],
    tasksCount: Array.isArray(snap.tasks) ? snap.tasks.length : 0,
    tasks: Array.isArray(snap.tasks) ? snap.tasks.slice(0, 50).map((t) => ({
      id: t.id,
      title: clipped(t.title, 300),
      requirementId: t.requirementId ?? null,
      acceptanceCriteria: t.acceptanceCriteria ?? [],
      kind: t.kind,
      state: t.state,
      memberId: t.memberId ?? null,
      currentAttemptId: t.currentAttemptId ?? null,
      dependencies: Array.isArray(t.dependencies) ? t.dependencies : [],
      inScope: t.inScope ?? [],
      skills: Array.isArray(t.skills) ? t.skills : [],
      addressesFindingIds: Array.isArray(t.addressesFindingIds) ? t.addressesFindingIds : [],
      verifyCommands: t.verifyCommands ?? [],
      evidenceIds: t.evidenceIds ?? [],
      blockers: t.blockers ?? [],
      supersededBy: Array.isArray(t.supersededBy) ? t.supersededBy : [],
      supersededReason: t.supersededReason ?? null,
    })) : [],
    members: Array.isArray(snap.members) ? snap.members.slice(0, 20).map((m) => ({
      id: m.id,
      role: m.role,
      activity: m.activity,
      retireState: m.retireState ?? 'none',
      sessionId: m.sessionId ?? null,
      currentAttemptId: m.currentAttemptId ?? null,
      modelRoute: m.modelRoute ?? null,
    })) : [],
    plan: snap.plan ? {
      id: snap.plan.id,
      requirementId: snap.plan.requirementId,
      goal: clipped(snap.plan.goal, 1200),
      revision: snap.plan.revision,
      nextStepId: snap.plan.nextStepId ?? null,
      steps: Array.isArray(snap.plan.steps) ? snap.plan.steps.slice(0, 30) : [],
      waiting: Array.isArray(snap.plan.waiting) ? snap.plan.waiting.slice(0, 10) : [],
    } : null,
    evidenceCount: Array.isArray(snap.evidence) ? snap.evidence.length : 0,
    evidence: Array.isArray(snap.evidence) ? snap.evidence.slice(-20).reverse().map((e) => ({
      id: e.id,
      taskId: e.taskId,
      attemptId: e.attemptId,
      snapshotId: e.snapshotId ?? null,
      commandId: e.commandId ?? null,
      status: e.status,
      exitCode: e.exitCode ?? null,
      contentDigest: e.contentDigest ?? null,
    })) : [],
    latestSnapshotId: snap.latestSnapshotId ?? null,
    reviewsCount: Array.isArray(snap.reviews) ? snap.reviews.length : 0,
    reviews: Array.isArray(snap.reviews) ? snap.reviews.slice(0, 15).map((r) => ({
      id: r.id,
      requirementId: r.requirementId,
      taskId: r.taskId,
      specVersion: r.specVersion ?? 1,
      state: r.state,
      verdict: r.verdict,
      criticState: r.criticState ?? null,
      findings: Array.isArray(r.findings) ? r.findings.slice(0, 10).map((f) => ({
        id: f.id,
        severity: f.severity,
        ...(f.category ? { category: f.category } : {}),
        ...(f.ruleRef ? { ruleRef: f.ruleRef } : {}),
        problem: clipped(f.problem, 200),
      })) : [],
      criticFindings: Array.isArray(r.critic?.findings) ? r.critic.findings.slice(0, 10).map((f) => ({
        id: f.id,
        severity: f.severity,
        ...(f.category ? { category: f.category } : {}),
        ...(f.ruleRef ? { ruleRef: f.ruleRef } : {}),
        problem: clipped(f.problem, 200),
      })) : [],
      resolvedFindingIds: Array.isArray(r.resolvedFindingIds) ? r.resolvedFindingIds : [],
    })) : [],
    handoffsCount: Array.isArray(snap.handoffs) ? snap.handoffs.length : 0,
    unhandledHandoffCount: Array.isArray(snap.handoffs) ? snap.handoffs.filter((h) => h.state !== 'handled').length : 0,
    unhandledHandoffs: Array.isArray(snap.handoffs) ? snap.handoffs.filter((h) => h.state !== 'handled').slice(-10).reverse().map((h) => ({
      id: h.id,
      kind: h.kind,
      fromAttemptId: h.fromAttemptId ?? null,
      toTaskId: h.toTaskId,
      toAttemptId: h.toAttemptId ?? null,
      state: h.state,
      blockedReason: h.blockedReason ?? null,
      sentAt: h.sentAt,
    })) : [],
    messagesCount: Array.isArray(snap.messages) ? snap.messages.length : 0,
    unhandledMessageCount: Array.isArray(snap.messages) ? snap.messages.filter((m) => ['queued', 'reserved', 'accepted'].includes(m.state)).length : 0,
    omitted: {
      requirements: Math.max(0, (Array.isArray(snap.requirements) ? snap.requirements.length : 0) - 15),
      tasks: Math.max(0, (Array.isArray(snap.tasks) ? snap.tasks.length : 0) - 50),
      evidence: Math.max(0, (Array.isArray(snap.evidence) ? snap.evidence.length : 0) - 20),
      reviews: Math.max(0, (Array.isArray(snap.reviews) ? snap.reviews.length : 0) - 15),
      unhandledHandoffs: Math.max(0, (Array.isArray(snap.handoffs) ? snap.handoffs.filter((h) => h.state !== 'handled').length : 0) - 10),
      planSteps: snap.plan && Array.isArray(snap.plan.steps) ? Math.max(0, snap.plan.steps.length - 30) : 0,
    },
  }
}

function encodeSnapshotCursor(obj) {
  return Buffer.from(JSON.stringify({ v: 1, ...obj }), 'utf8').toString('base64url')
}

function decodeSnapshotCursor(raw) {
  if (typeof raw !== 'string' || raw.length < 4 || raw.length > 1024) {
    throw new LedgerError('INVALID_INPUT', 'cursor must be a valid snapshot cursor string')
  }
  let parsed
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    throw new LedgerError('INVALID_INPUT', 'cursor is malformed')
  }
  if (!isPlainObject(parsed) || parsed.v !== 1 || typeof parsed.section !== 'string'
    || !Number.isSafeInteger(parsed.revision) || parsed.revision < 1) {
    throw new LedgerError('INVALID_INPUT', 'cursor payload is invalid')
  }
  return parsed
}

export function formatSnapshotPage(snap, args = {}, { evidenceStore = null } = {}) {
  const project = isPlainObject(snap?.project) ? snap.project : {}
  const cursor = args.cursor ? decodeSnapshotCursor(args.cursor) : null
  const section = args.section ?? cursor?.section ?? 'summary'
  const currentRevision = project.revision ?? null
  const expectedRevision = cursor?.revision ?? (Number.isSafeInteger(args.expectedRevision) ? args.expectedRevision : null)
  if (expectedRevision !== null && currentRevision !== expectedRevision) {
    return {
      ok: false,
      contractVersion: snap?.contractVersion ?? CONTRACT_VERSION,
      projectId: project.id ?? null,
      revision: currentRevision,
      section,
      error: {
        code: 'SNAPSHOT_CURSOR_STALE',
        message: `Snapshot revision changed from ${expectedRevision} to ${currentRevision}; re-fetch snapshot without the stale cursor.`,
        retryable: false,
        operationId: null,
        expectedRevision,
        currentRevision,
        requireRefresh: true,
      },
    }
  }
  if (section === 'summary') return { ok: true, ...formatSnapshotForModel(snap) }
  const offset = cursor && Number.isSafeInteger(cursor.offset)
    ? cursor.offset
    : (Number.isSafeInteger(args.offset) && args.offset >= 0 ? args.offset : 0)
  const limit = cursor && Number.isSafeInteger(cursor.limit)
    ? Math.min(Math.max(1, cursor.limit), 50)
    : (Number.isSafeInteger(args.limit) && args.limit >= 1 ? Math.min(args.limit, 50) : 20)
  const base = {
    ok: true,
    contractVersion: snap?.contractVersion ?? CONTRACT_VERSION,
    projectId: project.id ?? null,
    revision: currentRevision,
    section,
  }
  const requestedItemId = args.itemId ?? cursor?.itemId ?? null
  const requestedField = (typeof args.field === 'string' && args.field.trim().length > 0)
    ? args.field.trim()
    : (typeof cursor?.field === 'string' && cursor.field.trim().length > 0 ? cursor.field.trim() : null)
  const requestedCharOffset = Number.isSafeInteger(args.charOffset)
    ? args.charOffset
    : (cursor && Number.isSafeInteger(cursor.charOffset) ? cursor.charOffset : 0)
  const requestedMaxChars = Number.isSafeInteger(args.maxChars) ? args.maxChars : 12_000

  const resolveFieldValue = (item, field) => {
    let current = item
    for (const part of field.split('.')) {
      if (current === null || current === undefined) return undefined
      if (Array.isArray(current)) {
        let next = current.find((entry) => entry && String(entry.id ?? entry.criterionId ?? '') === part)
        if (next === undefined && /^\d+$/u.test(part)) next = current[Number(part)]
        if (next === undefined) return undefined
        current = next
      } else if (typeof current === 'object') {
        if (!Object.hasOwn(current, part)) return undefined
        current = current[part]
      } else {
        return undefined
      }
    }
    return current
  }

  const sliceItemDetail = (rows) => {
    const found = rows.find((row) => String(row?.id ?? row?.criterionId ?? '') === requestedItemId)
    if (!found) throw new LedgerError('INVALID_INPUT', `item '${requestedItemId}' was not found in section '${section}'`)
    const safeFound = redactSensitiveObject(found)
    if (requestedField) {
      const value = resolveFieldValue(safeFound, requestedField)
      if (typeof value !== 'string') {
        throw new LedgerError('INVALID_INPUT', `field '${requestedField}' is not a readable text field on item '${requestedItemId}'`)
      }
      const safeText = redactSensitiveText(value)
      const safeStart = Math.min(Math.max(0, requestedCharOffset), safeText.length)
      const safeMax = Math.min(Math.max(200, requestedMaxChars), 16_000)
      const end = Math.min(safeStart + safeMax, safeText.length)
      const hasMoreChars = end < safeText.length
      const chunkText = safeText.slice(safeStart, end)
      return {
        ...base,
        itemId: requestedItemId,
        field: requestedField,
        charOffset: safeStart,
        totalChars: safeText.length,
        maxChars: safeMax,
        textChunk: chunkText,
        fieldText: chunkText,
        hasMoreChars,
        nextCharOffset: hasMoreChars ? end : null,
        nextCursor: hasMoreChars
          ? encodeSnapshotCursor({ section, revision: currentRevision, itemId: requestedItemId, field: requestedField, charOffset: end })
          : null,
      }
    }
    const rawJson = JSON.stringify(safeFound)
    const safeStart = Math.min(Math.max(0, requestedCharOffset), rawJson.length)
    const safeMax = Math.min(Math.max(200, requestedMaxChars), 12_000)
    const end = Math.min(safeStart + safeMax, rawJson.length)
    const hasMoreChars = end < rawJson.length
    return {
      ...base,
      itemId: requestedItemId,
      charOffset: safeStart,
      totalChars: rawJson.length,
      maxChars: safeMax,
      textChunk: rawJson.slice(safeStart, end),
      hasMoreChars,
      nextCharOffset: hasMoreChars ? end : null,
      nextCursor: hasMoreChars
        ? encodeSnapshotCursor({ section, revision: currentRevision, itemId: requestedItemId, charOffset: end })
        : null,
    }
  }

  if (section === 'item_detail') {
    if (!requestedItemId) throw new LedgerError('INVALID_INPUT', 'itemId is required when section is item_detail')
    const allRows = [
      ...(Array.isArray(snap?.requirements) ? snap.requirements : []),
      ...(Array.isArray(snap?.tasks) ? snap.tasks : []),
      ...(Array.isArray(snap?.evidence) ? snap.evidence : []),
      ...(Array.isArray(snap?.reviews) ? snap.reviews : []),
      ...(Array.isArray(snap?.handoffs) ? snap.handoffs : []),
      ...(Array.isArray(snap?.messages) ? snap.messages : []),
      ...(Array.isArray(snap?.plan?.steps) ? snap.plan.steps : []),
    ]
    return sliceItemDetail(allRows)
  }

  if (section === 'evidence_output') {
    const evidenceId = (typeof args.evidenceId === 'string' && args.evidenceId.trim().length > 0)
      ? args.evidenceId.trim()
      : (typeof cursor?.evidenceId === 'string' && cursor.evidenceId.trim().length > 0 ? cursor.evidenceId.trim() : null)
    if (!evidenceId) throw new LedgerError('INVALID_INPUT', 'evidenceId is required when section is evidence_output')
    const ev = (Array.isArray(snap?.evidence) ? snap.evidence : []).find((item) => item.id === evidenceId)
    if (!ev) throw new LedgerError('EVIDENCE_NOT_FOUND', `evidence '${evidenceId}' does not exist in this project`)
    const maxChars = Number.isSafeInteger(args.maxChars) && args.maxChars >= 200 ? Math.min(args.maxChars, 8000) : 3000
    const chunk = evidenceStore?.readArtifactChunk?.(ev.artifactRefs, { offset, maxChars }) ?? null
    return {
      ...base,
      evidenceId: ev.id,
      taskId: ev.taskId,
      attemptId: ev.attemptId,
      snapshotId: ev.snapshotId ?? null,
      commandId: ev.commandId ?? null,
      status: ev.status,
      exitCode: ev.exitCode ?? null,
      chunk: chunk ? {
        relativePath: chunk.relativePath,
        totalChars: chunk.totalChars,
        offset: chunk.offset,
        maxChars: chunk.maxChars,
        text: chunk.text,
        hasMore: chunk.hasMore,
        nextOffset: chunk.nextOffset,
        nextCursor: chunk.hasMore
          ? encodeSnapshotCursor({ section: 'evidence_output', revision: currentRevision, evidenceId: ev.id, offset: chunk.nextOffset, maxChars })
          : null,
      } : null,
    }
  }

  const paginate = (rows) => {
    if (requestedItemId) return sliceItemDetail(rows)
    const total = rows.length
    const items = rows.slice(offset, offset + limit)
    const hasMore = offset + items.length < total
    const nextOffset = hasMore ? offset + items.length : null
    return {
      ...base,
      total,
      offset,
      limit,
      hasMore,
      nextOffset,
      nextCursor: hasMore
        ? encodeSnapshotCursor({ section, revision: currentRevision, offset: nextOffset, limit })
        : null,
      items,
    }
  }

  if (section === 'requirements') {
    let rows = Array.isArray(snap?.requirements) ? [...snap.requirements] : []
    if (args.requirementId) rows = rows.filter((r) => r.id === args.requirementId)
    return paginate(rows.map((r) => ({
      id: r.id,
      title: r.title,
      state: r.state,
      specVersion: r.specVersion ?? 1,
      accepted: r.accepted === true,
      acceptanceBlocker: r.acceptanceBlocker ?? null,
      sourceRefs: Array.isArray(r.sourceRefs) ? r.sourceRefs : [],
      acceptanceCriteria: Array.isArray(r.acceptanceCriteria) ? r.acceptanceCriteria : [],
      dependencies: Array.isArray(r.dependencies) ? r.dependencies : [],
      specHistory: Array.isArray(r.specHistory) ? r.specHistory : [],
      pr: r.pr ?? null,
    })))
  }

  if (section === 'tasks') {
    let rows = Array.isArray(snap?.tasks) ? [...snap.tasks] : []
    if (args.requirementId) rows = rows.filter((t) => t.requirementId === args.requirementId)
    if (args.taskId) rows = rows.filter((t) => t.id === args.taskId)
    return paginate(rows.map((t) => ({
      id: t.id,
      title: t.title,
      requirementId: t.requirementId ?? null,
      kind: t.kind,
      state: t.state,
      memberId: t.memberId ?? null,
      currentAttemptId: t.currentAttemptId ?? null,
      dependencies: Array.isArray(t.dependencies) ? t.dependencies : [],
      inScope: Array.isArray(t.inScope) ? t.inScope : [],
      skills: Array.isArray(t.skills) ? t.skills : [],
      addressesFindingIds: Array.isArray(t.addressesFindingIds) ? t.addressesFindingIds : [],
      acceptanceCriteria: Array.isArray(t.acceptanceCriteria) ? t.acceptanceCriteria : [],
      verifyCommands: Array.isArray(t.verifyCommands) ? t.verifyCommands : [],
      blockers: Array.isArray(t.blockers) ? t.blockers : [],
      supersededBy: Array.isArray(t.supersededBy) ? t.supersededBy : [],
      supersededReason: t.supersededReason ?? null,
      result: t.result ?? null,
    })))
  }

  if (section === 'plan') {
    const plan = snap?.plan ?? null
    const steps = Array.isArray(plan?.steps) ? plan.steps : []
    return {
      ...paginate(steps),
      plan: plan ? {
        id: plan.id,
        requirementId: plan.requirementId,
        goal: plan.goal,
        revision: plan.revision,
        nextStepId: plan.nextStepId ?? null,
        waiting: Array.isArray(plan.waiting) ? plan.waiting : [],
        decisions: Array.isArray(plan.decisions) ? plan.decisions : [],
      } : null,
    }
  }

  if (section === 'evidence') {
    let rows = Array.isArray(snap?.evidence) ? [...snap.evidence].reverse() : []
    if (args.taskId) rows = rows.filter((e) => e.taskId === args.taskId)
    if (args.snapshotId) rows = rows.filter((e) => e.snapshotId === args.snapshotId)
    const taskMap = new Map((Array.isArray(snap?.tasks) ? snap.tasks : []).map((t) => [t.id, t]))
    const reqMap = new Map((Array.isArray(snap?.requirements) ? snap.requirements : []).map((r) => [r.id, r]))
    return paginate(rows.map((e) => {
      const task = taskMap.get(e.taskId) ?? null
      const req = task ? (reqMap.get(task.requirementId) ?? null) : null
      const declared = task?.verifyCommands?.find((c) => c.id === e.commandId) ?? null
      const currentCommandDigest = declared ? computeVerifyCommandDigest(declared) : null
      let currentEnvDigest = null
      try {
        currentEnvDigest = declared ? computeObservedEnvDigest(declared) : null
      } catch { currentEnvDigest = null }
      const previous = {
        inputsDigest: e.inputsDigest ?? null,
        envDigest: e.envDigest ?? null,
        commandDigest: e.commandDigest ?? null,
        specVersion: e.specVersion ?? null,
        normativeSetDigest: e.normativeSetDigest ?? null,
        inScope: Array.isArray(task?.inScope) ? task.inScope : [],
      }
      const current = {
        inputsDigest: e.currentInputsDigest ?? null,
        envDigest: currentEnvDigest,
        commandDigest: currentCommandDigest,
        specVersion: req?.specVersion ?? null,
        inScope: Array.isArray(task?.inScope) ? task.inScope : [],
      }
      return {
        id: e.id,
        taskId: e.taskId,
        attemptId: e.attemptId,
        snapshotId: e.snapshotId ?? null,
        commandId: e.commandId ?? null,
        commandDigest: e.commandDigest ?? null,
        inputsDigest: e.inputsDigest ?? null,
        envDigest: e.envDigest ?? null,
        specVersion: e.specVersion ?? null,
        normativeSetDigest: e.normativeSetDigest ?? null,
        source: e.source ?? null,
        status: e.status,
        exitCode: e.exitCode ?? null,
        contentDigest: e.contentDigest ?? null,
        hasArtifact: Array.isArray(e.artifactRefs) && e.artifactRefs.length > 0,
        d03Comparison: {
          evidenceId: e.id,
          targetTaskId: e.taskId,
          commandId: e.commandId ?? null,
          previous,
          current,
          checks: {
            inputsMatch: Boolean(previous.inputsDigest && current.inputsDigest && previous.inputsDigest === current.inputsDigest),
            commandMatch: Boolean(previous.commandDigest && current.commandDigest && previous.commandDigest === current.commandDigest),
            environmentMatch: Boolean(previous.envDigest && current.envDigest && previous.envDigest === current.envDigest),
            specVersionMatch: previous.specVersion === current.specVersion,
          },
          note: 'Host-generated D03 comparison from current ledger snapshot and measured environment; missing/mismatch requires re-run.',
        },
      }
    }))
  }

  if (section === 'handoffs') {
    let rows = Array.isArray(snap?.handoffs) ? [...snap.handoffs].reverse() : []
    if (args.taskId) rows = rows.filter((h) => h.toTaskId === args.taskId)
    return paginate(rows.map((h) => ({
      id: h.id,
      kind: h.kind,
      fromAttemptId: h.fromAttemptId ?? null,
      toTaskId: h.toTaskId,
      toAttemptId: h.toAttemptId ?? null,
      state: h.state,
      blockedReason: h.blockedReason ?? null,
      sentAt: h.sentAt,
      receivedAt: h.receivedAt ?? null,
      handledAt: h.handledAt ?? null,
      reason: typeof h.package?.reason === 'string' ? redactSensitiveText(h.package.reason) : (h.package?.reason ?? null),
    })))
  }

  if (section === 'messages') {
    let rows = Array.isArray(snap?.messages) ? [...snap.messages].reverse() : []
    if (args.taskId) rows = rows.filter((m) => m.taskId === args.taskId)
    return paginate(rows.map((m) => ({
      id: m.id,
      senderId: m.senderId,
      recipientId: m.recipientId,
      taskId: m.taskId ?? null,
      attemptId: m.attemptId ?? null,
      type: m.type,
      state: m.state,
      body: typeof m.body === 'string' ? redactSensitiveText(m.body) : (m.body ?? null),
      createdAt: m.createdAt,
      handledAt: m.handledAt ?? null,
    })))
  }

  if (section === 'reviews') {
    let rows = Array.isArray(snap?.reviews) ? [...snap.reviews].reverse() : []
    if (args.requirementId) rows = rows.filter((r) => r.requirementId === args.requirementId)
    if (args.taskId) rows = rows.filter((r) => r.taskId === args.taskId)
    if (args.snapshotId) rows = rows.filter((r) => r.snapshotId === args.snapshotId)
    return paginate(rows.map((r) => ({
      id: r.id,
      requirementId: r.requirementId,
      taskId: r.taskId,
      attemptId: r.attemptId,
      snapshotId: r.snapshotId,
      specVersion: r.specVersion ?? 1,
      state: r.state,
      verdict: r.verdict ?? null,
      reason: typeof r.reason === 'string' ? redactSensitiveText(r.reason) : (r.reason ?? null),
      criticState: r.criticState ?? null,
      criteriaCount: Array.isArray(r.criteria) ? r.criteria.length : 0,
      criteria: Array.isArray(r.criteria) ? r.criteria.map((c) => ({
        criterionId: c.criterionId,
        ...(c.targetTaskId ? { targetTaskId: c.targetTaskId } : {}),
        status: c.status,
        evidenceIds: Array.isArray(c.evidenceIds) ? c.evidenceIds : [],
        reason: typeof c.reason === 'string' ? redactSensitiveText(c.reason) : (c.reason ?? null),
        ...(c.businessBasis ? { businessBasis: redactSensitiveText(c.businessBasis) } : {}),
        ...(c.normativeCheck ? { normativeCheck: redactSensitiveText(c.normativeCheck) } : {}),
      })) : [],
      findingsCount: Array.isArray(r.findings) ? r.findings.length : 0,
      findings: Array.isArray(r.findings) ? r.findings.map((f) => ({
        id: f.id,
        ...(f.externalId ? { externalId: f.externalId } : {}),
        ...(f.authorRole ? { authorRole: f.authorRole } : {}),
        severity: f.severity,
        ...(f.category ? { category: f.category } : {}),
        ...(f.ruleRef ? { ruleRef: f.ruleRef } : {}),
        ...(f.criterionId ? { criterionId: f.criterionId } : {}),
        ...(f.taskId ? { taskId: f.taskId } : {}),
        ...(f.file ? { file: f.file } : {}),
        problem: typeof f.problem === 'string' ? redactSensitiveText(f.problem) : (f.problem ?? null),
        requiredFix: typeof f.requiredFix === 'string' ? redactSensitiveText(f.requiredFix) : (f.requiredFix ?? null),
      })) : [],
      criticFindings: Array.isArray(r.critic?.findings) ? r.critic.findings.map((f) => ({
        id: f.id,
        ...(f.externalId ? { externalId: f.externalId } : {}),
        ...(f.authorRole ? { authorRole: f.authorRole } : {}),
        severity: f.severity,
        ...(f.category ? { category: f.category } : {}),
        ...(f.ruleRef ? { ruleRef: f.ruleRef } : {}),
        problem: typeof f.problem === 'string' ? redactSensitiveText(f.problem) : (f.problem ?? null),
        requiredFix: typeof f.requiredFix === 'string' ? redactSensitiveText(f.requiredFix) : (f.requiredFix ?? null),
      })) : [],
      dismissedFindings: Array.isArray(r.dismissedFindings) ? r.dismissedFindings : [],
      criticResolution: r.criticResolution ?? null,
      evidenceReuseProofs: Array.isArray(r.evidenceReuseProofs) ? r.evidenceReuseProofs : [],
      resolvedFindingIds: Array.isArray(r.resolvedFindingIds) ? r.resolvedFindingIds : [],
      normativeRefs: Array.isArray(r.normativeRefs) ? r.normativeRefs : [],
      createdAt: r.createdAt,
      finalizedAt: r.finalizedAt ?? null,
    })))
  }

  throw new LedgerError('INVALID_INPUT', `unsupported snapshot section '${section}'`)
}

export function formatActionForModel(args, out) {
  if (out?.ok === false) {
    return {
      ok: false,
      contractVersion: out.contractVersion ?? CONTRACT_VERSION,
      type: args?.type ?? null,
      projectId: out.projectId ?? args?.projectId ?? null,
      revision: out.revision ?? null,
      error: out.error ?? { code: 'UNKNOWN', message: 'action failed' },
    }
  }
  const result = isPlainObject(out?.result) ? { ...out.result } : {}
  if (result.snapshot) {
    result.snapshot = formatSnapshotForModel(result.snapshot)
  }
  return {
    ok: true,
    contractVersion: out?.contractVersion ?? CONTRACT_VERSION,
    type: args?.type ?? null,
    projectId: out?.projectId ?? args?.projectId ?? null,
    revision: out?.revision ?? result.snapshot?.revision ?? null,
    result,
  }
}

export function mcpTextResult(payload, { isError = false } = {}) {
  let serialized = JSON.stringify(payload)
  if (serialized.length > MODEL_TEXT_LIMIT) {
    const result = payload?.result
    const verification = payload?.type === 'verification.run' && result?.evidenceId
    const summary = {
      ok: payload?.ok ?? true,
      truncated: true,
      projectId: payload?.projectId ?? null,
      revision: payload?.revision ?? null,
      type: payload?.type,
      note: 'Text shortened. See structuredContent for details.',
    }
    if (verification) {
      const { evidenceId, commandId, snapshotId, status, exitCode, outcome, failureReason } = result
      summary.result = {
        evidenceId, commandId, snapshotId, status, exitCode,
        ...(outcome !== undefined ? { outcome } : {}),
        ...(failureReason ? { failureReason } : {}),
      }
    } else if (result?.snapshot || result?.launch) {
      const { snapshot, ...action } = result
      if (JSON.stringify({ ...summary, result: action }).length <= MODEL_TEXT_LIMIT) {
        summary.result = action
      } else if (action.launch?.launchBrief) {
        // Never present a partial instruction set as a usable launch brief.
        const { launchBrief, ...metadata } = action.launch
        const compact = { launch: { ...metadata, launchBriefOmitted: true } }
        summary.note = 'Read the complete structuredContent.result.launch.launchBrief before launching.'
        if (JSON.stringify({ ...summary, result: compact }).length <= MODEL_TEXT_LIMIT) summary.result = compact
      }
    } else if (Array.isArray(payload?.evidence)) {
      summary.latestSnapshotId = payload.latestSnapshotId ?? null
      summary.evidenceCount = payload.evidenceCount
      const activeRequirementId = payload.project?.activeRequirementId ?? null
      summary.project = { activeRequirementId }
      summary.tasks = []
      for (const { id, requirementId, state, currentAttemptId } of payload.tasks ?? []) {
        if (activeRequirementId && requirementId !== activeRequirementId) continue
        summary.tasks.push({ id, requirementId, state, currentAttemptId })
        if (JSON.stringify(summary).length > MODEL_TEXT_LIMIT / 2) {
          summary.tasks.pop()
          break
        }
      }
      summary.evidence = []
      for (const receipt of payload.evidence) {
        summary.evidence.push(receipt)
        if (JSON.stringify(summary).length > MODEL_TEXT_LIMIT) {
          summary.evidence.pop()
          break
        }
      }
    } else if (typeof payload?.section === 'string' && Array.isArray(payload?.items)) {
      const total = payload.total ?? payload.items.length
      const offset = payload.offset ?? 0
      summary.section = payload.section
      summary.total = total
      summary.offset = offset
      summary.limit = payload.limit ?? payload.items.length
      summary.hasMore = false
      summary.nextOffset = null
      summary.items = []
      for (const item of payload.items) {
        summary.items.push(item)
        if (JSON.stringify(summary).length > MODEL_TEXT_LIMIT) {
          summary.items.pop()
          break
        }
      }
      // F13 (S11-06 / I13 / I14): Single oversized item in text channel must be resumable via stable itemId + charOffset + revision-bound cursor.
      let consumed = summary.items.length
      summary.revision = payload.revision ?? null
      summary.nextCursor = payload.nextCursor ?? null
      if (consumed === 0 && payload.items.length > 0) {
        const first = payload.items[0]
        const firstId = first?.id ?? first?.criterionId ?? null
        const rawJson = JSON.stringify(first)
        const totalChars = rawJson.length
        const makeOversized = (take) => {
          const hasMoreChars = take < totalChars
          const nextCursor = hasMoreChars && firstId
            ? encodeSnapshotCursor({ section: payload.section, revision: payload.revision ?? 1, itemId: firstId, charOffset: take })
            : null
          return {
            id: firstId,
            oversized: true,
            totalChars,
            charOffset: 0,
            nextCharOffset: hasMoreChars ? take : null,
            hasMoreChars,
            nextCursor,
            itemTextChunk: rawJson.slice(0, take),
          }
        }
        let take = Math.min(rawJson.length, Math.max(512, MODEL_TEXT_LIMIT - 2000))
        while (take > 64 && JSON.stringify({ ...summary, items: [makeOversized(take)] }).length > MODEL_TEXT_LIMIT) {
          take = Math.floor(take * 0.85)
        }
        summary.items.push(makeOversized(take))
        consumed = 1
      }
      summary.hasMore = (offset + consumed) < total
      summary.nextOffset = summary.hasMore ? (offset + consumed) : null
      if (summary.hasMore && !(consumed === 1 && summary.items[0]?.oversized) && consumed < payload.items.length) {
        // Text budget trimmed the page before the server page ended: continue from the exact
        // returned count so no item is skipped in the text channel.
        summary.nextCursor = encodeSnapshotCursor({
          section: payload.section,
          revision: payload.revision ?? 1,
          offset: offset + consumed,
          limit: payload.limit ?? payload.items.length,
        })
      } else {
        summary.nextCursor = payload.nextCursor ?? null
      }
    } else if (typeof payload?.textChunk === 'string') {
      summary.section = payload.section ?? null
      summary.itemId = payload.itemId ?? null
      summary.field = payload.field ?? null
      summary.charOffset = payload.charOffset ?? 0
      summary.totalChars = payload.totalChars ?? payload.textChunk.length
      const baseOffset = payload.charOffset ?? 0
      const totalChars = summary.totalChars
      const makeChunk = (n) => {
        const consumedChars = baseOffset + n
        const stillMore = consumedChars < totalChars
        return {
          nextCharOffset: stillMore ? consumedChars : null,
          hasMoreChars: stillMore,
          nextCursor: stillMore && payload.itemId
            ? encodeSnapshotCursor({
                section: payload.section,
                revision: payload.revision ?? 1,
                itemId: payload.itemId,
                ...(payload.field ? { field: payload.field } : {}),
                charOffset: consumedChars,
              })
            : null,
          textChunk: payload.textChunk.slice(0, n),
        }
      }
      let take = Math.min(payload.textChunk.length, MODEL_TEXT_LIMIT - 1500)
      while (take > 64 && JSON.stringify({ ...summary, ...makeChunk(take) }).length > MODEL_TEXT_LIMIT) {
        take = Math.floor(take * 0.85)
      }
      Object.assign(summary, makeChunk(take))
    }
    serialized = JSON.stringify(summary)
  }
  return {
    isError,
    content: [{ type: 'text', text: serialized }],
    structuredContent: payload,
  }
}

function mcpErrorResult(error, context = {}) {
  const code = error instanceof LedgerError
    ? error.code
    : (typeof error?.code === 'string' && error.code.length > 0 ? error.code : 'INTERNAL_ERROR')
  const rawMessage = error instanceof Error ? error.message : String(error)
  const message = redactSensitiveText(rawMessage)
  return mcpTextResult({
    ok: false,
    contractVersion: CONTRACT_VERSION,
    projectId: context.projectId ?? null,
    error: { code, message },
  }, { isError: true })
}

const GENERIC_QUIESCENCE_REASONS_RE = /^(ok|okay|yes|done|confirm|confirmed|stopped|exited|finished|pass|true|1|确认|已停止|已退出|完成|好的|已确认)$/iu
const AUTO_FILLED_QUIESCENCE_RE = /(用户在侧栏确认\s+\S+（第\s*\d+\s*次执行）已退出|用户已在\s*Antigravity\s*中核实)/u

function validateUserQuiescenceReason(raw) {
  if (typeof raw !== 'string') return { ok: false }
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 500) return { ok: false }
  const meaningful = trimmed.replace(/[\s\p{P}\p{S}]+/gu, '')
  if (meaningful.length < 10) {
    return {
      ok: false,
      message: '请填写具体的观察依据（至少 10 个有效字符，说明你在宿主中观察到的退出事实，禁止使用通用短句或自动代填模板）。',
    }
  }
  if (GENERIC_QUIESCENCE_REASONS_RE.test(trimmed) || AUTO_FILLED_QUIESCENCE_RE.test(trimmed)) {
    return {
      ok: false,
      message: '禁止使用通用短句或侧栏自动代填模板，请由你亲自填写具体的退出观察依据。',
    }
  }
  return { ok: true, reason: trimmed }
}

export function createAntigravityRuntime({
  pluginRoot,
  dataDir,
  github = null,
  execCommand = null,
  panelHtmlLoader = null,
  skillRoots = null,
  receiptProtector = null,
  autoMigrateLegacy = true,
  requireQuiescentTasksOnMigrate = false,
  controlledWriteGate: externalWriteGate = null,
} = {}) {
  const activeGeneration = ensureActiveDataGeneration(dataDir, {
    autoMigrateLegacy,
    requireQuiescentTasks: requireQuiescentTasksOnMigrate,
  })
  const paths = resolveDataPaths(dataDir, { generation: activeGeneration })
  let ledger = null
  let runtimeStore = null
  try {
    ledger = openLedger(paths.ledgerPath)
    runtimeStore = openRuntimeStore({
      dbPath: paths.runtimeDbPath,
      managedSessionsPath: paths.managedSessionsPath,
    })
    if (activeGeneration.needsFreshManifest) {
      finalizeFreshGenerationManifest(dataDir, activeGeneration)
    }
  } catch (err) {
    try { runtimeStore?.close() } catch { /* ignore */ }
    try { ledger?.close() } catch { /* ignore */ }
    cleanupFailedFreshGeneration(activeGeneration)
    throw err
  }
  const controlledWriteGate = externalWriteGate ?? createControlledWriteGate()
  // Cold startup boundary: revoke stale conversation bindings and unconsumed launch markers
  // for projects fenced into resume_required/stopping/pausing/stopped/paused.
  for (const project of ledger.listProjects()) {
    if (['resume_required', 'stopping', 'pausing', 'stopped', 'paused'].includes(project.state)) {
      runtimeStore.revokeByProject(project.id)
    }
  }
  const effectiveReceiptProtector = receiptProtector ?? createReceiptProtector({ dataDir: paths.dataDir })
  const evidenceStore = createEvidenceStore({
    ledger,
    artifactRoot: paths.artifactRoot,
    protector: effectiveReceiptProtector,
  })
  const acceptance = createAcceptance({
    ledger,
    evidenceStore,
    resolveCurrentNormativeRefs: (ctx = {}) => {
      const task = ctx.reviewTask ?? ctx.task ?? null
      if (!task) return { refs: [], missing: [] }
      const role = ctx.role ?? (ctx.reviewTask ? 'reviewer' : (ROLE_FOR_TASK_KIND[task.kind] ?? 'engineer'))
      return resolveLiveNormativeRefsForReview({
        ledger,
        projectId: ctx.projectId,
        reviewTask: task,
        role,
        skillRoots,
      })
    },
    resolveCurrentInputsDigest: ({ projectId, requirement = null, target = null } = {}) => {
      const project = ledger.getProject(projectId)
      if (!project) return null
      const requirementId = target?.requirementId ?? requirement?.id ?? project.activeRequirementId
      if (!requirementId) return null
      const reqTasks = ledger.listTasks(projectId).filter((item) => item.requirementId === requirementId)
      return freezeExecution(project.workspace, reqTasks).digest
    },
    resolveCurrentEnvDigest: ({ projectId, row = null, target = null } = {}) => {
      let task = target
      if (!task && row?.taskId) {
        try { task = ledger.getTask(projectId, row.taskId) } catch { task = null }
      }
      const command = task?.verifyCommands?.find((c) => c.id === row?.commandId) ?? null
      return computeObservedEnvDigest(command)
    },
  })
  if (typeof ledger.setEvidenceAccessVerifier === 'function') {
    ledger.setEvidenceAccessVerifier((projectId, evidenceId) => {
      if (!evidenceStore.isTrusted(evidenceId)) return { ok: false, code: 'EVIDENCE_UNREADABLE' }
      const ev = evidenceStore.get(evidenceId)
      if (!ev) return { ok: false, code: 'EVIDENCE_UNREADABLE' }
      if (ev.projectId !== projectId) return { ok: false, code: 'EVIDENCE_MISMATCH' }
      return { ok: true }
    })
  }
  const host = createAntigravityHostAdapter({
    ledger,
    acceptance,
    runtimeStore,
    evidenceStore,
    execCommand,
    skillRoots,
  })
  const scheduler = createScheduler({ ledger, host, requireToolGuard: true })
  const workspace = createWorkspaceAdapter({ host, ledger })
  const envToken = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim()
  const effectiveGithub = github ?? (envToken
    ? new GitHubClient({ tokenProvider: () => (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim() })
    : null)
  const control = createControl({
    ledger,
    scheduler,
    acceptance,
    host,
    github: effectiveGithub,
    workspace,
    requireToolGuard: true,
  })

  async function captureResumeBaseline(projectId) {
    try {
      const project = ledger.getProject(projectId)
      if (!project || !['paused', 'stopped'].includes(project.state)) return null
      runtimeStore.clearResumeBaseline(projectId)
      const plan = ledger.getPlan(project.id, project.activeRequirementId ?? undefined) ?? ledger.getPlan(project.id)
      const snapshot = { ...(await inspectResumeWorkspace(project.workspace)), planRevision: plan?.revision ?? null }
      const latest = ledger.getProject(projectId)
      if (!latest || latest.revision !== project.revision || latest.workspace !== project.workspace
        || latest.sessionId !== project.sessionId || !['paused', 'stopped'].includes(latest.state)) return null
      return runtimeStore.recordResumeBaseline({
        projectId: project.id,
        sessionId: project.sessionId ?? null,
        workspace: project.workspace,
        snapshot,
      })
    } catch {
      try { runtimeStore.clearResumeBaseline(projectId) } catch { /* store already closing */ }
      return null
    }
  }

  async function checkResumeWorkspace(actor, args, conversationId) {
    if (args?.type !== 'project.resume') return null
    if (typeof args.projectId !== 'string' || typeof args.requestId !== 'string'
      || args.requestId.length < 8 || args.requestId.length > 80) return null
    if (!Number.isSafeInteger(args.expectedRevision)) return null
    if (args.payload === null || typeof args.payload !== 'object' || Array.isArray(args.payload)) return null
    const project = ledger.getProject(args.projectId)
    if (!project || project.revision !== args.expectedRevision) return null
    if (!['resume_required', 'paused', 'stopped'].includes(project.state)) return null
    if (ledger.findRequest({ projectId: project.id, requestId: args.requestId, actorKey: 'user' }) !== undefined) return null
    const unsettled = ledger.listAttempts(project.id).some((attempt) => attempt.state === 'recovery_pending'
      || attempt.state === 'stopping' || (Boolean(project.sessionId) && attempt.quiescentAt == null))
    if (unsettled) return null
    const baseline = runtimeStore.getResumeBaseline(project.id)
    const previous = baseline && baseline.sessionId === (project.sessionId ?? null)
      && baseline.workspace === project.workspace ? baseline.snapshot : null
    const current = await inspectResumeWorkspace(project.workspace)
    const plan = ledger.getPlan(project.id, project.activeRequirementId ?? undefined) ?? ledger.getPlan(project.id)
    const review = reviewWorkspace(project, previous, current, typeof args.resumeDigest === 'string' ? args.resumeDigest : null, {
      planRevision: plan?.revision ?? null,
    })
    if (review === null) return null
    return {
      ok: false,
      contractVersion: CONTRACT_VERSION,
      type: args.type,
      projectId: project.id,
      revision: project.revision,
      error: {
        code: 'WORKSPACE_REVIEW_REQUIRED',
        message: review.message || '工作区、计划或 Git 状态与上次暂停、停止时不同，请核对当前状态并明确确认继续。',
        retryable: false,
        operationId: null,
      },
      workspaceReview: review,
      view: control.getSessionView(actor, { sessionId: conversationId }),
    }
  }

  function listTools() {
    const publicTools = MODEL_TOOL_SPECS.map((spec) => {
      const contractSummary = Array.isArray(spec.actions) && spec.actions.length > 0
        ? ` Payloads: ${describeActionPayloads(spec.actions)}`
        : ''
      return {
        name: spec.name,
        description: `${spec.description}${contractSummary}`,
        inputSchema: spec.inputSchema ?? actionInputSchema(spec.actions),
        ...(spec.annotations ? { annotations: spec.annotations } : {}),
        ...(spec._meta ? { _meta: spec._meta } : {}),
      }
    })
    const appTools = APP_ONLY_TOOLS.map((spec) => ({
      name: spec.name,
      description: spec.description,
      inputSchema: spec.inputSchema,
      _meta: spec._meta,
    }))
    return [...publicTools, ...appTools]
  }

  function readPanelHtml() {
    if (typeof panelHtmlLoader === 'function') return panelHtmlLoader()
    const htmlPath = join(pluginRoot, 'ui', 'panel.html')
    if (existsSync(htmlPath)) {
      return readFileSync(htmlPath, 'utf8')
    }
    return '<!doctype html><html><body><p>SpecoDev panel.html not built yet.</p></body></html>'
  }

  function extractConversationId(meta) {
    if (!isPlainObject(meta)) return null
    const id = meta['antigravity.google/conversation_id'] ?? meta.conversation_id ?? null
    return typeof id === 'string' && id.trim().length > 0 ? id.trim() : null
  }

  async function callTool({ name, arguments: rawArgs = {}, _meta = {} }) {
    const args = isPlainObject(rawArgs) ? rawArgs : {}
    const conversationId = extractConversationId(_meta)

    for (const field of FORBIDDEN_INPUT_FIELDS) {
      if (Object.hasOwn(args, field)) {
        return mcpErrorResult(new LedgerError('INVALID_INPUT', `${field} is host-derived and forbidden in tool arguments`))
      }
    }

    try {
      // ---- App-only tools (hidden from models via _meta.ui.visibility: ['app']) ----
      if (name === 'specodev_ui_poll') {
        if (!conversationId) throw new LedgerError('UNAUTHENTICATED', 'host conversation_id metadata is missing')
        const actor = host.resolveActor({ conversationId, isAppOnly: true })
        const view = control.getSessionView(actor, { sessionId: conversationId })
        const teamSnap = view?.team?.snapshot ?? view?.snapshot ?? null
        const members = Array.isArray(teamSnap?.members) ? teamSnap.members : []
        const liveActivityByMember = {}
        for (const m of members) {
          if (m?.sessionId) {
            liveActivityByMember[m.id] = readMemberLiveTrajectory(m.sessionId)
          }
        }
        const evidenceOutputs = readEvidenceOutputs(evidenceStore, teamSnap?.evidence ?? [], 2400, {
          activeSnapshotId: teamSnap?.latestSnapshotId ?? null,
        })
        const activeWorkspace = teamSnap?.project?.workspace ?? view?.draft?.workspace ?? null
        let workspaceLeaseOwner = null
        if (activeWorkspace && (!teamSnap || ['paused', 'stopped', 'resume_required'].includes(teamSnap.project.state))) {
          const normWs = resolve(activeWorkspace).toLowerCase()
          const occupying = ledger.listProjects().find((p) => {
            if (p.sessionId === conversationId) return false
            if (resolve(p.workspace).toLowerCase() !== normWs) return false
            return ['running', 'pausing', 'paused', 'resume_required', 'stopping', 'blocked'].includes(p.state)
              || ledger.listAttempts(p.id).some(attempt => attempt.quiescentAt == null)
          })
          if (occupying) {
            workspaceLeaseOwner = {
              projectId: occupying.id,
              name: occupying.name,
              state: occupying.state,
              revision: occupying.revision,
              sessionId: occupying.sessionId ?? null,
              unsettledCount: ledger.listAttempts(occupying.id).filter(attempt => attempt.quiescentAt == null).length,
            }
          }
        }
        const mem = readWorkspaceMemory(activeWorkspace, { ledger, acceptance })
        const workspaceMemory = {
          hasConstitution: Boolean(mem.constitution),
          constitutionFile: mem.constitutionFile,
          specCount: mem.specs.length,
          specs: mem.specs.map((s) => s.file),
          hasLessons: Boolean(mem.lessons),
          lessonsFile: mem.lessonsFile,
        }
        return mcpTextResult({
          ok: true,
          contractVersion: CONTRACT_VERSION,
          conversationId,
          serverNow: Date.now(),
          models: host.listModelCatalog().models,
          availableSkills: host.listSkillCatalog(activeWorkspace).skills,
          view,
          liveActivityByMember,
          evidenceOutputs,
          workspaceMemory,
          workspaceLeaseOwner,
          inFlightVerificationAttemptIds: teamSnap?.project?.id ? host.listInFlightVerificationAttempts(teamSnap.project.id) : [],
        })
      }

      if (name === 'specodev_ui_start_team') {
        if (!conversationId) throw new LedgerError('UNAUTHENTICATED', 'host conversation_id metadata is missing')
        const actor = host.resolveActor({ conversationId, isAppOnly: true })
        const draftPre = ledger.getSessionDraft(conversationId)
        if (draftPre?.draft) {
          const requestedSkills = []
          if (isPlainObject(draftPre.draft.roleSkills)) {
            for (const list of Object.values(draftPre.draft.roleSkills)) {
              if (Array.isArray(list)) requestedSkills.push(...list)
            }
          }
          for (const task of draftPre.draft.initialTasks ?? []) {
            if (Array.isArray(task?.skills)) requestedSkills.push(...task.skills)
          }
          if (requestedSkills.length > 0) {
            const resolvedPre = resolveMountedSkills({
              skillNames: requestedSkills,
              workspace: draftPre.workspace,
              roots: skillRoots,
            })
            if (resolvedPre.missing.length > 0) {
              throw new LedgerError('SKILL_MISSING', `草案中显式挂载的技能规范缺失，无法开启团队：${resolvedPre.missing.join(', ')}`)
            }
          }
        }
        const result = await control.startSessionTeam(actor, {
          contractVersion: CONTRACT_VERSION,
          sessionId: conversationId,
          requestId: args.requestId,
          expectedDraftRevision: args.expectedDraftRevision,
          draftDigest: args.draftDigest,
          capabilities: args.capabilities,
        })
        if (result?.ok !== false) {
          try { markPostSwitchWrite(paths.dataDir) } catch { /* ignore */ }
        }
        return mcpTextResult(result, { isError: result?.ok === false })
      }

      if (name === 'specodev_ui_confirm_captain') {
        if (!conversationId) throw new LedgerError('UNAUTHENTICATED', 'host conversation_id metadata is missing')
        if (args.outcome === 'failed') {
          const out = control.failCaptainLaunch({
            projectId: args.projectId,
            operationId: args.operationId ?? null,
            errorCode: args.errorCode ?? 'CAPTAIN_START_FAILED',
            reason: args.reason ?? null,
          })
          return mcpTextResult({
            ok: false,
            ...out,
            view: control.getSessionView({ kind: 'user', sessionId: conversationId }, { sessionId: conversationId }),
          })
        }
        return mcpTextResult({
          ok: true,
          dispatched: true,
          view: control.getSessionView({ kind: 'user', sessionId: conversationId }, { sessionId: conversationId }),
        })
      }

      if (name === 'specodev_ui_action') {
        if (!conversationId) throw new LedgerError('UNAUTHENTICATED', 'host conversation_id metadata is missing')
        const targetProject = typeof args.projectId === 'string' ? ledger.getProject(args.projectId) : null
        if (targetProject?.sessionId && targetProject.sessionId !== conversationId) {
          throw new LedgerError('FORBIDDEN', '该操作仅限此团队所属会话执行。')
        }
        const actor = host.resolveActor({ projectId: args.projectId, conversationId, isAppOnly: true })
        const wasReplay = Boolean(targetProject && typeof args.requestId === 'string'
          && ledger.findRequest({ projectId: targetProject.id, requestId: args.requestId, actorKey: 'user' }) !== undefined)
        const resumeReview = (wasReplay || args.type !== 'project.resume')
          ? null
          : await checkResumeWorkspace(actor, args, conversationId)
        if (resumeReview) return mcpTextResult(resumeReview, { isError: true })
        const runUiAction = async () => {
          let outcome = await control.act(actor, {
            contractVersion: CONTRACT_VERSION,
            projectId: args.projectId,
            expectedRevision: args.expectedRevision,
            requestId: args.requestId,
            type: args.type,
            payload: args.payload,
          })
          const afterProject = typeof args.projectId === 'string' ? ledger.getProject(args.projectId) : null
          // Always revoke bindings & unconsumed launch markers whenever pause/stop moved project out of running,
          // even when control.act returned RECOVERY_UNSETTLED awaiting host quiescence.
          if (!wasReplay && (args.type === 'project.pause' || args.type === 'project.stop')
            && afterProject && ['pausing', 'paused', 'stopping', 'stopped'].includes(afterProject.state)) {
            runtimeStore.revokeByProject(args.projectId)
          }
          if (!wasReplay && outcome?.ok === true && (args.type === 'project.pause' || args.type === 'project.stop')) {
            const controlId = outcome.result?.operationId ?? null
            const currentProject = ledger.getProject(args.projectId)
            if (currentProject.revision !== outcome.revision) throw new LedgerError('REVISION_CONFLICT', '团队状态已更新，请刷新。')
            if (!currentProject.sessionId && controlId && ['pausing', 'stopping'].includes(currentProject.state)) {
              if (ledger.listAttempts(args.projectId).some(a => a.quiescentAt == null)) {
                throw new LedgerError('RECOVERY_UNSETTLED', '旧任务尚未确认停止，工作区仍保留。')
              }
              const settled = ledger.recordControlSettled({
                projectId: args.projectId,
                expectedRevision: currentProject.revision,
                controlId,
                status: 'settled',
              })
              outcome = {
                ...outcome,
                revision: settled.project.revision,
                result: {
                  ...outcome.result,
                  snapshot: control.getSnapshot(actor, { projectId: args.projectId }),
                },
              }
            }
          }
          return { outcome, afterProject }
        }
        const isRevokingUiAction = args.type === 'project.pause' || args.type === 'project.stop'
        const { outcome, afterProject } = isRevokingUiAction && typeof args.projectId === 'string'
          ? await controlledWriteGate.withGate(args.projectId, runUiAction)
          : await runUiAction()
        // Clear resume baseline whenever resumeProject committed 'running' (even if ensureCaptain failed afterward).
        if (!wasReplay && args.type === 'project.resume' && afterProject?.state === 'running') {
          runtimeStore.clearResumeBaseline(args.projectId)
        }
        if (!wasReplay && outcome?.ok === true && (args.type === 'project.pause' || args.type === 'project.stop')) {
          await captureResumeBaseline(args.projectId)
        }
        if (!wasReplay && outcome?.ok === true) {
          try { markPostSwitchWrite(paths.dataDir) } catch { /* ignore */ }
        }
        if (!wasReplay && args.type === 'project.resume' && outcome?.ok === true && afterProject?.workspace) {
          try {
            const cov = await inspectResumeWorkspace(afterProject.workspace)
            outcome = {
              ...outcome,
              result: {
                ...(outcome.result ?? {}),
                workspaceCoverage: {
                  kind: cov.kind,
                  covered: cov.covered ?? cov.kind === 'git',
                  coverage: cov.coverage ?? null,
                  coverageNotice: cov.coverageNotice ?? null,
                  uncovered: cov.uncovered ?? null,
                },
              },
            }
          } catch { /* inspection failure already blocks resume earlier */ }
        }
        const view = control.getSessionView(actor, { sessionId: conversationId })
        return mcpTextResult({ ...outcome, view }, { isError: outcome?.ok === false })
      }

      if (name === 'specodev_ui_release_workspace') {
        if (!conversationId) throw new LedgerError('UNAUTHENTICATED', 'host conversation_id metadata is missing')
        const target = ledger.getProject(args.projectId)
        if (!target) throw new LedgerError('PROJECT_NOT_FOUND', 'occupying project does not exist')
        const actor = host.resolveActor({ projectId: target.id, conversationId, isAppOnly: true })
        const workspace = host.currentSessionWorkspace(conversationId)
        if (!workspace || workspace !== target.workspace || target.sessionId === conversationId) {
          throw new LedgerError('SESSION_DIRECTORY_BUSY', '目标团队与当前工作区不匹配，请刷新后重试。')
        }
        const releaseOutcome = await controlledWriteGate.withGate(target.id, async () => {
          if (target.state !== 'stopped') {
            const outcome = await control.act(actor, {
              contractVersion: CONTRACT_VERSION,
              projectId: target.id,
              expectedRevision: target.revision,
              requestId: args.requestId,
              type: 'project.stop',
              payload: { reason: 'user released workspace lease from new session' },
            })
            if (!outcome.ok) return { errorResult: mcpTextResult({ ok: false, error: outcome.error }, { isError: true }) }
            const cur = ledger.getProject(target.id)
            if (!cur.sessionId && cur.state === 'stopping' && !ledger.listAttempts(cur.id).some(a => a.quiescentAt == null)) {
              ledger.recordControlSettled({ projectId: cur.id, expectedRevision: cur.revision, controlId: outcome.result.operationId, status: 'settled' })
            }
          }
          if (ledger.getProject(target.id).state !== 'stopped' || !ledger.releaseWorkspaceLease(target.id).released) {
            throw new LedgerError('RECOVERY_UNSETTLED', '旧团队尚未确认停止，工作区仍保留。')
          }
          runtimeStore.revokeByProject(target.id)
          return { errorResult: null }
        })
        if (releaseOutcome.errorResult) return releaseOutcome.errorResult
        try { markPostSwitchWrite(paths.dataDir) } catch { /* ignore */ }
        await captureResumeBaseline(target.id)
        const view = control.getSessionView(actor, { sessionId: conversationId })
        return mcpTextResult({ ok: true, releasedProjectId: target.id, view })
      }

      if (name === 'specodev_ui_confirm_quiescence') {
        if (!conversationId) throw new LedgerError('UNAUTHENTICATED', 'host conversation_id metadata is missing')
        const actor = host.resolveActor({ projectId: args.projectId, conversationId, isAppOnly: true })
        const projectId = typeof args.projectId === 'string' && args.projectId.trim().length > 0 ? args.projectId.trim() : null
        const attemptId = typeof args.attemptId === 'string' && args.attemptId.trim().length > 0 ? args.attemptId.trim() : null
        const requestId = typeof args.requestId === 'string' && args.requestId.length >= 8 && args.requestId.length <= 80 ? args.requestId : null
        if (!projectId || !attemptId || !requestId
          || !Number.isSafeInteger(args.expectedRevision) || args.expectedRevision < 1
          || !Number.isSafeInteger(args.expectedGeneration) || args.expectedGeneration < 1) {
          throw new LedgerError('INVALID_INPUT', 'projectId, expectedRevision, requestId, attemptId, expectedGeneration, and reason are required')
        }
        const project = ledger.getProject(projectId)
        if (!project) throw new LedgerError('PROJECT_NOT_FOUND', 'project does not exist')
        // Enforce owner-session authorization BEFORE validating user-supplied reason text
        if (project.sessionId && project.sessionId !== conversationId) {
          throw new LedgerError('FORBIDDEN', '该操作仅限此团队所属会话执行。')
        }
        const reasonCheck = validateUserQuiescenceReason(args.reason)
        if (!reasonCheck.ok) {
          throw new LedgerError('INVALID_INPUT', reasonCheck.message || '请填写具体的观察依据（至少 10 个有效字符）。')
        }
        const reason = reasonCheck.reason
        const payloadHash = createHash('sha256').update(JSON.stringify({
          type: 'ui.confirm_quiescence',
          attemptId,
          expectedGeneration: args.expectedGeneration,
          reason,
        })).digest('hex')
        const replay = ledger.findRequest({ projectId, requestId, actorKey: 'user' })
        if (replay !== undefined) {
          if (replay.type !== 'ui.confirm_quiescence' || replay.payloadHash !== payloadHash) {
            throw new LedgerError('REQUEST_ID_REUSED', 'this requestId was used for a different confirmation payload')
          }
          const view = control.getSessionView(actor, { sessionId: conversationId })
          return mcpTextResult({ ...replay.response, view })
        }
        if (project.revision !== args.expectedRevision) {
          throw new LedgerError('REVISION_CONFLICT', '团队状态已更新，请刷新后重试。')
        }
        const attempt = ledger.getAttempt(projectId, attemptId)
        if (!attempt) throw new LedgerError('INVALID_INPUT', `attempt '${attemptId}' does not exist`)
        if (attempt.generation !== args.expectedGeneration) {
          throw new LedgerError('STALE_ATTEMPT', `attempt generation mismatch (expected ${args.expectedGeneration}, actual ${attempt.generation})`)
        }
        if (attempt.quiescentAt != null) {
          throw new LedgerError('INVALID_STATE', '该执行已确认结束，无需重复结算。')
        }
        const member = ledger.getMember(projectId, attempt.memberId)
        const pendingRetireForAttempt = member?.retireState === 'pending'
          && member.currentAttemptId === attemptId
          && ['reserved', 'active', 'stopping', 'recovery_pending'].includes(attempt.state)
        // While running, allow settling stopping attempts (reassign), unsettled terminal attempts (post-verification C08),
        // or open attempts belonging to a pending-retirement member (C09/D04).
        const projectAllowed = ['resume_required', 'stopping', 'pausing', 'paused', 'stopped'].includes(project.state)
          || (project.state === 'running' && (
            attempt.state === 'stopping'
            || ['completed', 'failed'].includes(attempt.state)
            || pendingRetireForAttempt
          ))
        if (!projectAllowed) {
          throw new LedgerError('INVALID_STATE', '仅可在暂停、停止、等待恢复状态，或运行中待停止的改派/退役/未结算任务上确认退出。')
        }
        // Validate ledger attempt state BEFORE revoking sessions or writing audit observations.
        if (!pendingRetireForAttempt && !['completed', 'failed', 'recovery_pending', 'revoked', 'stopping'].includes(attempt.state)) {
          throw new LedgerError('INVALID_STATE', 'attempt is not awaiting quiescence')
        }
        if (host.hasInFlightVerification({ projectId, attemptId })) {
          host.abortInFlightVerifications({ projectId, attemptId })
          throw new LedgerError('RECOVERY_UNSETTLED', '该执行仍有主机验证命令在运行，已发送中断信号，请稍候退出后再确认。')
        }
        const settled = await controlledWriteGate.withGate(projectId, async () => {
          runtimeStore.revokeLaunchMarkersByAttempt(attemptId)
          runtimeStore.revokeByMember({ projectId, memberId: attempt.memberId, attemptId })
          if (attempt.sessionId) runtimeStore.revokeBySession(attempt.sessionId)
          if (member?.sessionId) runtimeStore.revokeBySession(member.sessionId)
          if (pendingRetireForAttempt) {
            const retired = ledger.confirmMemberRetired({
              projectId,
              memberId: member.id,
              quiescenceReceipt: {
                kind: 'quiescence_receipt',
                projectId,
                memberId: member.id,
                sessionId: member.sessionId ?? null,
                attemptId,
                runId: project.runId,
                observedAt: Date.now(),
                source: 'user_confirmed_quiescence',
                reason,
                confirmedBy: conversationId,
              },
            })
            return {
              project: ledger.getProject(projectId),
              task: ledger.getTask(projectId, attempt.taskId),
              attempt: ledger.getAttempt(projectId, attemptId),
              member: retired,
            }
          }
          return ledger.recordAttemptQuiescence({
            projectId,
            expectedRevision: project.revision,
            attemptId,
          })
        })
        ledger.recordMemberObservation({
          projectId,
          memberId: attempt.memberId,
          sessionId: attempt.sessionId ?? member?.sessionId ?? null,
          kind: 'quiescent',
          stopReason: 'user_confirmed_quiescence',
          payload: {
            attemptId,
            taskId: attempt.taskId,
            generation: attempt.generation,
            reason,
            confirmedBy: 'user',
            conversationId,
          },
        })
        let controlSettled = false
        let curProject = settled.project
        if (['stopping', 'pausing'].includes(curProject.state)
          && !ledger.listAttempts(projectId).some((a) => a.quiescentAt == null)) {
          const expectedControlType = curProject.state === 'stopping' ? 'stop' : 'pause'
          const pendingControl = [...ledger.listControls(projectId)]
            .reverse()
            .find((c) => c.type === expectedControlType && c.state === 'requested')
          if (pendingControl) {
            const ctrlOut = ledger.recordControlSettled({
              projectId,
              expectedRevision: curProject.revision,
              controlId: pendingControl.id,
              status: 'settled',
            })
            curProject = ctrlOut.project
            controlSettled = true
            runtimeStore.revokeByProject(projectId)
            await captureResumeBaseline(projectId)
          }
        }
        let archiveResult = null
        try {
          const settledTask = ledger.getTask(projectId, attempt.taskId)
          if (settledTask?.requirementId) {
            const latestSnap = ledger.getLatestSnapshot(projectId, settledTask.requirementId)
            if (latestSnap) {
              archiveResult = await controlledWriteGate.withGate(projectId, () => archiveAcceptedRequirement({
                ledger, acceptance, projectId, requirementId: settledTask.requirementId, snapshotId: latestSnap.id,
              }))
            }
          }
        } catch { /* ignore */ }
        const storedResponse = {
          ok: true,
          contractVersion: CONTRACT_VERSION,
          projectId,
          revision: curProject.revision,
          settledAttemptId: attemptId,
          projectState: curProject.state,
          controlSettled,
          auditRecord: {
            attemptId,
            generation: attempt.generation,
            reason,
            confirmedBy: 'user',
            conversationId,
          },
          ...(archiveResult?.archived ? { archive: archiveResult } : {}),
        }
        ledger.recordRequest({
          projectId,
          requestId,
          actorKey: 'user',
          type: 'ui.confirm_quiescence',
          payloadHash,
          response: storedResponse,
        })
        try { markPostSwitchWrite(paths.dataDir) } catch { /* ignore */ }
        const view = control.getSessionView(actor, { sessionId: conversationId })
        return mcpTextResult({ ...storedResponse, view })
      }

      // ---- Model-visible tools ----
      if (name === 'specodev_panel') {
        if (!conversationId) {
          return mcpTextResult({ ok: true, opened: true, note: 'panel ready in host sidebar' })
        }
        const actor = host.resolveActor({ projectId: args.projectId ?? null, conversationId, isAppOnly: false })
        const team = ledger.getSessionTeam(conversationId)
        if (team) {
          const snap = control.getSnapshot(actor, { projectId: team.id })
          return mcpTextResult({ ok: true, opened: true, view: control.getSessionView({ kind: 'user', sessionId: conversationId }, { sessionId: conversationId }), snapshot: formatSnapshotForModel(snap) })
        }
        return mcpTextResult({
          ok: true,
          opened: true,
          conversationId,
          draft: ledger.getSessionDraft(conversationId) ? control.getSessionDraft({ kind: 'session', sessionId: conversationId }, { sessionId: conversationId }) : null,
        })
      }

      if (name === 'specodev_session') {
        if (!conversationId) throw new LedgerError('UNAUTHENTICATED', 'host conversation_id metadata is missing')
        if (args.action === 'models') {
          return mcpTextResult(host.listModelCatalog())
        }
        if (args.action === 'skills') {
          const observedWs = runtimeStore.getWorkspace(conversationId)?.workspace ?? null
          const catalog = host.listSkillCatalog(observedWs)
          return mcpTextResult({
            ok: true,
            ...catalog,
            note: 'Whitelist only: skills are never auto-mounted unless explicitly listed in draft.roleSkills or task.skills.',
          })
        }
        const sessionActor = host.resolveSessionActor(conversationId)
        if (args.action === 'get') {
          try {
            return mcpTextResult({ ok: true, draft: control.getSessionDraft(sessionActor, { sessionId: conversationId }) })
          } catch (err) {
            if (err instanceof LedgerError && err.code === 'DRAFT_NOT_FOUND') {
              return mcpTextResult({
                ok: true,
                draft: null,
                workspace: runtimeStore.getWorkspace(conversationId)?.workspace ?? null,
                models: host.listModelCatalog().models,
              })
            }
            throw err
          }
        }
        if (args.action === 'prepare') {
          const observedWs = runtimeStore.getWorkspace(conversationId)?.workspace ?? null
          if (!observedWs) {
            throw new LedgerError('SESSION_WORKSPACE_DRIFT', 'host has not observed workspacePaths for this conversation yet')
          }
          const saved = control.recordSessionDraft(sessionActor, {
            expectedRevision: args.expectedRevision,
            requestId: args.requestId,
            workspace: observedWs,
            draft: args.draft,
          })
          const earsHints = lintAcceptanceCriteria(args.draft?.requirement?.acceptanceCriteria)
          const requestedSkills = []
          if (isPlainObject(saved?.draft?.roleSkills)) {
            for (const list of Object.values(saved.draft.roleSkills)) {
              if (Array.isArray(list)) requestedSkills.push(...list)
            }
          }
          for (const task of saved?.draft?.initialTasks ?? []) {
            if (Array.isArray(task?.skills)) requestedSkills.push(...task.skills)
          }
          const mountedSkills = resolveMountedSkills({
            skillNames: requestedSkills,
            workspace: observedWs,
            roots: skillRoots,
          })
          const mem = readWorkspaceMemory(observedWs, { ledger, acceptance })
          return mcpTextResult({
            ok: true,
            draft: saved,
            earsHints,
            mountedSkills,
            workspaceMemory: {
              hasConstitution: Boolean(mem.constitution),
              specCount: mem.specs.length,
              hasLessons: Boolean(mem.lessons),
            },
          })
        }
        throw new LedgerError('INVALID_INPUT', 'unsupported specodev_session action')
      }

      // ---- Controlled workspace write tool (T03: serialized with revocation, scope & concurrent-edit checks) ----
      if (name === 'specodev_write') {
        if (!conversationId) throw new LedgerError('UNAUTHENTICATED', 'host conversation_id metadata is missing')
        const projectId = typeof args.projectId === 'string' && args.projectId.trim().length > 0 ? args.projectId.trim() : null
        const taskId = typeof args.taskId === 'string' && args.taskId.trim().length > 0 ? args.taskId.trim() : null
        const attemptId = typeof args.attemptId === 'string' && args.attemptId.trim().length > 0 ? args.attemptId.trim() : null
        const relPath = typeof args.path === 'string' && args.path.trim().length > 0 ? args.path.trim() : null
        const mode = typeof args.mode === 'string' ? args.mode : 'write'
        if (!projectId || !taskId || !attemptId || !relPath) {
          throw new LedgerError('INVALID_INPUT', 'projectId, taskId, attemptId, and path are required for specodev_write')
        }
        if (mode === 'write' && typeof args.content !== 'string') {
          throw new LedgerError('INVALID_INPUT', 'content string is required when mode is write')
        }
        const initialProject = ledger.getProject(projectId)
        if (!initialProject) throw new LedgerError('PROJECT_NOT_FOUND', 'project does not exist')

        const writeResult = await controlledWriteGate.applyControlledWrite({
          projectId,
          workspace: initialProject.workspace,
          relativePath: relPath,
          mode,
          content: args.content,
          target: args.target,
          replacement: args.replacement,
          replaceAll: args.replaceAll === true,
          expectedOriginalSha256: Object.hasOwn(args, 'expectedOriginalSha256') ? args.expectedOriginalSha256 : undefined,
          verifyAuthorization: ({ relativePath: normalizedRel }) => {
            const binding = runtimeStore.getConversation(conversationId)
            if (!binding || !binding.active || binding.kind !== 'member' || binding.projectId !== projectId) {
              return { ok: false, code: 'WRITE_REVOKED', reason: 'member session binding is inactive or revoked' }
            }
            const liveProject = ledger.getProject(projectId)
            if (!liveProject || liveProject.state !== 'running') {
              return { ok: false, code: 'WRITE_REVOKED', reason: `project is in state '${liveProject?.state ?? 'missing'}'; workspace writes blocked` }
            }
            const caps = Array.isArray(liveProject.authorization?.capabilities) ? liveProject.authorization.capabilities : []
            if (!caps.includes('workspace_write')) {
              return { ok: false, code: 'CAPABILITY_NOT_ALLOWED', reason: 'project lacks authorized workspace_write capability' }
            }
            const member = ledger.getMember(projectId, binding.memberId)
            if (!member || member.role !== 'engineer') {
              return { ok: false, code: 'FORBIDDEN', reason: 'only active engineer members may invoke specodev_write' }
            }
            if (member.retireState === 'pending' || member.retireState === 'retired') {
              return { ok: false, code: 'WRITE_REVOKED', reason: 'member is retired or pending retirement' }
            }
            if (typeof member.sessionId !== 'string' || member.sessionId !== conversationId) {
              return { ok: false, code: 'WRITE_REVOKED', reason: 'conversation is no longer the active session for this member' }
            }
            if (member.currentAttemptId !== attemptId || binding.attemptId !== attemptId) {
              return { ok: false, code: 'STALE_ATTEMPT', reason: 'attemptId does not match the member current active attempt' }
            }
            const attempt = ledger.getAttempt(projectId, attemptId)
            if (!attempt || attempt.state !== 'active' || attempt.taskId !== taskId || attempt.memberId !== member.id) {
              return { ok: false, code: 'STALE_ATTEMPT', reason: 'engineer attempt is no longer active or has been fenced' }
            }
            if (!liveProject.runId || !attempt.runId || attempt.runId !== liveProject.runId) {
              return { ok: false, code: 'STALE_ATTEMPT', reason: 'engineer attempt belongs to an outdated run generation' }
            }
            if (typeof attempt.sessionId !== 'string' || attempt.sessionId !== conversationId) {
              return { ok: false, code: 'WRITE_REVOKED', reason: 'engineer attempt belongs to a different session' }
            }
            if (attempt.restatement === null) {
              return { ok: false, code: 'RESTATEMENT_REQUIRED', reason: 'submit task.restate via specodev_task before editing workspace files' }
            }
            const task = ledger.getTask(projectId, taskId)
            if (!task || task.state !== 'running' || task.currentAttemptId !== attempt.id) {
              return { ok: false, code: 'INVALID_STATE', reason: 'assigned task is not actively running on this attempt' }
            }
            const scopeCheck = isPathInTaskScope({
              workspaceRoot: liveProject.workspace,
              targetPath: normalizedRel,
              inScope: task.inScope,
            })
            if (!scopeCheck.ok) {
              return { ok: false, code: 'PATH_OUT_OF_SCOPE', reason: scopeCheck.reason }
            }
            return { ok: true }
          },
        })
        if (!writeResult.ok) {
          return mcpTextResult({
            ok: false,
            contractVersion: CONTRACT_VERSION,
            projectId,
            error: {
              code: writeResult.code || 'WRITE_DENIED',
              message: writeResult.reason || 'controlled write denied',
              ...(writeResult.currentSha256 !== undefined ? { currentSha256: writeResult.currentSha256 } : {}),
            },
          }, { isError: true })
        }
        try { markPostSwitchWrite(paths.dataDir) } catch { /* ignore */ }
        return mcpTextResult({
          ok: true,
          contractVersion: CONTRACT_VERSION,
          projectId,
          taskId,
          attemptId,
          path: writeResult.relativePath,
          mode: writeResult.mode,
          previousSha256: writeResult.previousSha256,
          sha256: writeResult.newSha256,
          bytes: writeResult.bytes,
        })
      }

      const spec = MODEL_TOOL_SPECS.find((item) => item.name === name && !item.panelOnly && !item.sessionTool && !item.controlledWrite)
      if (!spec) {
        throw new LedgerError('INVALID_INPUT', `unknown tool '${name}'`)
      }
      if (!conversationId) throw new LedgerError('UNAUTHENTICATED', 'host conversation_id metadata is missing')

      if (spec.readOnly) {
        const actor = host.resolveActor({ projectId: args.projectId, conversationId, isAppOnly: false })
        const snap = control.getSnapshot(actor, { projectId: args.projectId })
        const page = formatSnapshotPage(snap, args, { evidenceStore })
        return mcpTextResult(page, { isError: page?.ok === false })
      }

      if (!spec.actions.includes(args.type)) {
        throw new LedgerError('FORBIDDEN', `${name} cannot perform action '${args.type}'`)
      }

      const actor = host.resolveActor({ projectId: args.projectId, conversationId, isAppOnly: false })
      const actorKey = actor.kind === 'user' ? 'user' : `member:${actor.memberId}`
      const wasModelReplay = Boolean(args.projectId && args.requestId && ledger.getProject(args.projectId)
        && ledger.findRequest({ projectId: args.projectId, requestId: args.requestId, actorKey }) !== undefined)
      const preTask = args.type === 'task.reassign' && args.payload?.taskId
        ? ledger.getTask(args.projectId, args.payload.taskId)
        : null
      const preReview = args.type === 'review.finalize' && args.payload?.draftId
        ? ledger.getReview(args.projectId, args.payload.draftId)
        : null

      const isRevokingModelAction = args.type === 'task.reassign' || args.type === 'team.retire'
      const runModelAct = async () => {
        let actOut = await control.act(actor, {
          contractVersion: CONTRACT_VERSION,
          projectId: args.projectId,
          expectedRevision: args.expectedRevision,
          requestId: args.requestId,
          type: args.type,
          payload: args.payload,
        })
        if (!wasModelReplay && actOut?.ok === true && args.type === 'task.reassign' && preTask?.currentAttemptId) {
          const prevMember = preTask.memberId ? ledger.getMember(args.projectId, preTask.memberId) : null
          runtimeStore.revokeLaunchMarkersByAttempt(preTask.currentAttemptId)
          if (prevMember?.sessionId) {
            runtimeStore.revokeBySession(prevMember.sessionId)
          }
          const verificationInFlight = host.hasInFlightVerification({ projectId: args.projectId, attemptId: preTask.currentAttemptId })
          if (verificationInFlight) {
            host.abortInFlightVerifications({ projectId: args.projectId, attemptId: preTask.currentAttemptId })
          }
          actOut = {
            ...actOut,
            result: {
              ...(actOut.result ?? {}),
              quiescenceRequired: true,
              unsettledAttemptId: preTask.currentAttemptId,
              verificationInFlight,
            },
          }
        }
        if (!wasModelReplay && actOut?.ok === true && args.type === 'team.retire' && args.payload?.memberId) {
          const targetMember = ledger.getMember(args.projectId, args.payload.memberId)
          if (targetMember?.currentAttemptId) {
            runtimeStore.revokeLaunchMarkersByAttempt(targetMember.currentAttemptId)
          }
          if (targetMember?.sessionId) {
            runtimeStore.revokeBySession(targetMember.sessionId)
          }
          const verificationInFlight = targetMember
            ? host.hasInFlightVerification({ projectId: args.projectId, memberId: targetMember.id })
            : false
          if (verificationInFlight && targetMember) {
            host.abortInFlightVerifications({ projectId: args.projectId, memberId: targetMember.id })
          }
          if (targetMember?.retireState === 'pending') {
            actOut = {
              ...actOut,
              result: {
                ...(actOut.result ?? {}),
                state: 'pending',
                quiescenceRequired: true,
                unsettledAttemptId: targetMember.currentAttemptId ?? null,
                verificationInFlight,
              },
            }
          }
        }
        return actOut
      }

      let out = isRevokingModelAction && typeof args.projectId === 'string'
        ? await controlledWriteGate.withGate(args.projectId, runModelAct)
        : await runModelAct()

      if (!wasModelReplay && out?.ok === true) {
        try { markPostSwitchWrite(paths.dataDir) } catch { /* ignore */ }
        // F07 (S08-06 / S10-03): Task handback ONLY records the business result; it NEVER auto-settles
        // quiescence or releases locks. Settlement requires a trusted host exit event (Stop hook) or
        // audited D04 user confirmation (specodev_ui_confirm_quiescence).
        if (['task.result', 'review.finalize', 'critic.submit'].includes(args.type)) {
          const settledAttemptId = args.type === 'task.result'
            ? (args.payload?.attemptId ?? actor.attemptId ?? null)
            : (args.type === 'review.finalize'
              ? (preReview?.attemptId ?? actor.attemptId ?? null)
              : (actor.attemptId ?? null))
          if (settledAttemptId) {
            const att = ledger.getAttempt(args.projectId, settledAttemptId)
            if (att && ['completed', 'failed'].includes(att.state) && att.quiescentAt == null) {
              const verificationInFlight = host.hasInFlightVerification({ projectId: args.projectId, attemptId: att.id })
              out = {
                ...out,
                result: {
                  ...(out.result ?? {}),
                  verificationInFlight,
                  quiescenceRequired: true,
                  unsettledAttemptId: att.id,
                },
              }
            }
          }
        }

        // Post-acceptance host-side archival into <workspace>/.specodev/{specs,memory} via controlled-write gate
        // (Will return { archived: false, reason: 'RESOURCE_UNRESOLVED' } until all attempts including reviewer are proven quiescent;
        // then archival automatically runs on trusted Stop hook or D04 confirmation.)
        if (args.type === 'review.finalize' && args.payload?.verdict === 'pass' && preReview?.requirementId) {
          try {
            const archive = await controlledWriteGate.withGate(args.projectId, () => archiveAcceptedRequirement({
              ledger, acceptance, snapshotId: preReview.snapshotId,
              projectId: args.projectId,
              requirementId: preReview.requirementId,
            }))
            out = {
              ...out,
              result: {
                ...(out.result ?? {}),
                archive,
              },
            }
          } catch {
            // Archival failure never corrupts an already finalized ledger verdict
          }
        }
      }

      const formatted = formatActionForModel(args, out)
      return mcpTextResult(formatted, { isError: formatted.ok === false })
    } catch (error) {
      return mcpErrorResult(error, { projectId: args?.projectId })
    }
  }

  // F07: Trusted host Stop-hook settlement handler. Only settles attempts whose member session
  // received an authentic host Stop event AND has NO in-flight verification/execution activity.
  async function handleStopHook({ conversationId, rawEvent = {} } = {}) {
    if (!conversationId) return { settledAttemptIds: [], archivedRequirements: [] }
    const binding = runtimeStore.getConversation(conversationId)
    if (!binding || binding.kind !== 'member') return { settledAttemptIds: [], archivedRequirements: [] }
    const { projectId, memberId } = binding
    const project = ledger.getProject(projectId)
    if (!project) return { settledAttemptIds: [], archivedRequirements: [] }
    try {
      ledger.recordMemberObservation({
        projectId,
        memberId,
        sessionId: conversationId,
        kind: 'quiescent',
        stopReason: 'stop_hook',
        payload: { event: rawEvent?.hookEventName ?? 'Stop' },
      })
    } catch { /* ignore */ }
    const settledAttemptIds = []
    const touchedRequirementIds = new Set()
    const candidates = ledger.listAttempts(projectId).filter((a) => (
      a.memberId === memberId
      && (a.sessionId === conversationId || a.sessionId == null)
      && a.quiescentAt == null
      && ['completed', 'failed', 'stopping', 'recovery_pending', 'revoked'].includes(a.state)
    ))
    for (const att of candidates) {
      if (host.hasInFlightVerification({ projectId, attemptId: att.id })) continue
      await controlledWriteGate.withGate(projectId, async () => {
        const liveProj = ledger.getProject(projectId)
        const liveAtt = ledger.getAttempt(projectId, att.id)
        if (!liveProj || !liveAtt || liveAtt.quiescentAt != null) return
        if (host.hasInFlightVerification({ projectId, attemptId: liveAtt.id })) return
        runtimeStore.updateBindingAttempt({ conversationId, attemptId: null })
        ledger.recordAttemptQuiescence({
          projectId,
          expectedRevision: liveProj.revision,
          attemptId: liveAtt.id,
        })
        settledAttemptIds.push(liveAtt.id)
        const t = ledger.getTask(projectId, liveAtt.taskId)
        if (t?.requirementId) touchedRequirementIds.add(t.requirementId)
      })
    }
    const curProj = ledger.getProject(projectId)
    if (curProj && ['stopping', 'pausing'].includes(curProj.state)
      && !ledger.listAttempts(projectId).some((a) => a.quiescentAt == null)) {
      const expectedControlType = curProj.state === 'stopping' ? 'stop' : 'pause'
      const pendingControl = [...ledger.listControls(projectId)]
        .reverse()
        .find((c) => c.type === expectedControlType && c.state === 'requested')
      if (pendingControl) {
        ledger.recordControlSettled({
          projectId,
          expectedRevision: curProj.revision,
          controlId: pendingControl.id,
          status: 'settled',
        })
        runtimeStore.revokeByProject(projectId)
        await captureResumeBaseline(projectId)
      }
    }
    const archivedRequirements = []
    for (const reqId of touchedRequirementIds) {
      const latestSnap = ledger.getLatestSnapshot(projectId, reqId)
      if (!latestSnap) continue
      try {
        const arch = await controlledWriteGate.withGate(projectId, () => archiveAcceptedRequirement({
          ledger, acceptance, projectId, requirementId: reqId, snapshotId: latestSnap.id,
        }))
        if (arch?.archived) archivedRequirements.push({ requirementId: reqId, ...arch })
      } catch { /* ignore */ }
    }
    return { settledAttemptIds, archivedRequirements }
  }

  return {
    paths,
    activeGeneration,
    controlledWriteGate,
    ledger,
    runtimeStore,
    evidenceStore,
    acceptance,
    host,
    control,
    listTools,
    readPanelHtml,
    callTool,
    handleStopHook,
    async startIpc() {
      return startHookIpcServer({
        ipcMetaPath: paths.ipcMetaPath,
        runtimeStore,
        ledger,
        getControl: () => control,
        onStopHook: handleStopHook,
        mcpBridge: { listTools, callTool, readPanelHtml },
      })
    },
    close() {
      host.markDisposed()
      control.dispose()
      runtimeStore.close()
      ledger.close()
    },
  }
}

async function runStdioServer() {
  const argv = process.argv.slice(2)
  const pluginRoot = resolvePluginRoot({ cliRoot: parseCliArg(argv, '--plugin-root'), importMetaUrl: import.meta.url })
  const dataDir = resolveDataDir({ cliDataDir: parseCliArg(argv, '--data-dir'), env: process.env })
  const dataPaths = resolveDataPaths(dataDir)

  let primaryRuntime = null
  let primaryIpc = null
  let transportInitPromise = null

  async function primaryHealthy() {
    try {
      const h = await requestPrimaryIpc({
        ipcMetaPath: dataPaths.ipcMetaPath,
        method: 'GET',
        path: '/mcp/health',
        timeoutMs: 1200,
      })
      return h?.ok === true
    } catch {
      return false
    }
  }

  async function ensureTransport() {
    if (primaryRuntime) return 'primary'
    if (transportInitPromise) return transportInitPromise
    transportInitPromise = (async () => {
      // Fast-path: attach as authenticated loopback proxy when a live Primary already owns the ledger
      if (await primaryHealthy()) return 'proxy'

      // Attempt to acquire single-writer ledger lock and become the Primary process
      for (let attempt = 0; attempt < 8; attempt += 1) {
        try {
          const rt = createAntigravityRuntime({ pluginRoot, dataDir })
          const ipc = await rt.startIpc()
          primaryRuntime = rt
          primaryIpc = ipc
          return 'primary'
        } catch (err) {
          if (err?.code !== 'LEDGER_BUSY') throw err
          // Another live process owns or is acquiring the lock; wait briefly for its IPC server
          await new Promise((r) => setTimeout(r, 250))
          if (await primaryHealthy()) return 'proxy'
        }
      }
      throw new LedgerError('LEDGER_BUSY', 'another live process holds the ledger lock and its IPC bridge is unreachable')
    })().finally(() => {
      transportInitPromise = null
    })
    return transportInitPromise
  }

  async function callWithFailover(primaryFn, proxyRequest) {
    const mode = await ensureTransport()
    if (mode === 'primary') return primaryFn()
    try {
      return await proxyRequest()
    } catch (err) {
      // If Primary exited, promote cleanly (or attach to the new Primary) and retry once
      const retryableNet = ['ECONNREFUSED', 'ECONNRESET', 'ENOENT', 'ETIMEDOUT'].includes(err?.code)
      if (!retryableNet) throw err
      const nextMode = await ensureTransport()
      if (nextMode === 'primary') return primaryFn()
      return proxyRequest()
    }
  }

  await ensureTransport()

  function send(msg) {
    process.stdout.write(`${JSON.stringify(msg)}\n`)
  }
  function respond(id, result) {
    send({ jsonrpc: '2.0', id, result })
  }
  function respondError(id, code, message) {
    send({ jsonrpc: '2.0', id, error: { code, message } })
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg
    try {
      msg = JSON.parse(trimmed)
    } catch {
      return
    }
    const { id, method, params } = msg
    if (id === undefined || id === null) {
      return
    }
    try {
      if (method === 'initialize') {
        respond(id, {
          protocolVersion: params?.protocolVersion ?? PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: { name: 'specodev', version: '0.1.0' },
        })
        return
      }
      if (method === 'ping') {
        respond(id, {})
        return
      }
      if (method === 'resources/list') {
        respond(id, {
          resources: [{
            uri: UI_RESOURCE_URI,
            name: 'SpecoDev Autonomous Team Sidebar',
            mimeType: 'text/html;profile=mcp-app',
          }],
        })
        return
      }
      if (method === 'resources/read') {
        if (params?.uri !== UI_RESOURCE_URI) {
          respondError(id, -32602, `Unknown resource URI: ${params?.uri}`)
          return
        }
        const html = await callWithFailover(
          () => primaryRuntime.readPanelHtml(),
          async () => {
            const res = await requestPrimaryIpc({ ipcMetaPath: dataPaths.ipcMetaPath, method: 'GET', path: '/mcp/panel-html' })
            return res.html
          },
        )
        respond(id, {
          contents: [{
            uri: UI_RESOURCE_URI,
            mimeType: 'text/html;profile=mcp-app',
            text: html,
            _meta: {
              ui: {
                csp: { connectDomains: [], resourceDomains: [] },
                prefersBorder: false,
              },
            },
          }],
        })
        return
      }
      if (method === 'tools/list') {
        const tools = await callWithFailover(
          () => primaryRuntime.listTools(),
          async () => {
            const res = await requestPrimaryIpc({ ipcMetaPath: dataPaths.ipcMetaPath, method: 'GET', path: '/mcp/tools-list' })
            return res.tools
          },
        )
        respond(id, { tools })
        return
      }
      if (method === 'tools/call') {
        const result = await callWithFailover(
          () => primaryRuntime.callTool({
            name: params?.name,
            arguments: params?.arguments,
            _meta: params?._meta,
          }),
          async () => {
            const res = await requestPrimaryIpc({
              ipcMetaPath: dataPaths.ipcMetaPath,
              method: 'POST',
              path: '/mcp/call-tool',
              body: {
                name: params?.name,
                arguments: params?.arguments,
                _meta: params?._meta,
              },
            })
            return res.result
          },
        )
        respond(id, result)
        return
      }
      respondError(id, -32601, `Method not found: ${method}`)
    } catch (error) {
      respondError(id, -32603, error instanceof Error ? error.message : String(error))
    }
  })

  async function shutdown() {
    if (primaryIpc) {
      try { await primaryIpc.close() } catch { /* ignore */ }
    }
    if (primaryRuntime) {
      try { primaryRuntime.close() } catch { /* ignore */ }
    }
    process.exit(0)
  }
  rl.on('close', shutdown)
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

const isEntrypoint = Boolean(process.argv[1])
  && fileURLToPath(import.meta.url).toLowerCase() === resolve(process.argv[1]).toLowerCase()
if (isEntrypoint) {
  runStdioServer().catch((err) => {
    process.stderr.write(`[specodev] fatal MCP startup error: ${err?.stack || err}\n`)
    process.exit(1)
  })
}

export { UI_RESOURCE_URI, MODEL_TOOL_SPECS, APP_ONLY_TOOLS }
