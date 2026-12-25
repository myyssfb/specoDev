import { CONTRACT_VERSION, LedgerError, isPlainObject } from '../core/contracts.js'
import { HostUnsupportedError } from './subagents.js'

/**
 * Independent autodev tool surface.
 *
 * Tools are thin transports over the same control facade as HTTP. The actor is
 * derived from the real host session (ledger member mapping), never from a
 * model-supplied role. Each tool only permits its listed action types and
 * rejects identity/authorization fields before calling control.
 */

const TOOL_SPECS = Object.freeze([
  {
    name: 'autodev_snapshot',
    description: 'Read the current project, tasks, plan, evidence, reviews and PR state.',
    readOnly: true,
    actions: [],
  },
  {
    name: 'autodev_plan',
    description: 'Maintain the project goal, requirements and the captain plan.',
    actions: ['project.update', 'requirement.add', 'plan.save'],
  },
  {
    name: 'autodev_task',
    description: 'Maintain tasks and handoffs without overwriting running work.',
    actions: ['task.add', 'task.edit', 'task.retry', 'task.reassign', 'task.restate', 'task.result', 'handoff.receive', 'handoff.handled'],
  },
  {
    name: 'autodev_dispatch',
    description: 'Dispatch ready work to a registered member or prepare an eligible PR.',
    actions: ['task.dispatch', 'pr.prepare'],
  },
  {
    name: 'autodev_guidance',
    description: 'Send tracked guidance and fetch PR feedback for the user.',
    actions: ['message.send', 'message.handled', 'pr.feedback.refresh'],
  },
  {
    name: 'autodev_verify',
    description: 'Run a frozen verification command for the current task and collect its actual result.',
    actions: ['verification.run'],
  },
  {
    name: 'autodev_review',
    description: 'Draft independent reviews, request/submit a critic and record a verdict.',
    actions: ['review.draft', 'review.critic.request', 'review.finalize', 'critic.submit'],
  },
  {
    name: 'autodev_session',
    description: 'Read the live model catalog, or prepare/read the current root session team draft. It cannot create, authorize or start a team.',
    custom: true,
    actions: ['get', 'prepare', 'models'],
  },
  {
    name: 'autodev_team',
    description: 'Captain-only adaptive team policy, scale and retirement.',
    actions: ['team.policy.get', 'team.scale', 'team.retire'],
  },
])

const FORBIDDEN_INPUT_FIELDS = Object.freeze([
  'actor', 'role', 'memberId', 'sessionId', 'userApproved', 'approved', 'authorization', 'evidenceIdsRaw',
])

function actionSchema(actions) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['projectId', 'type', 'expectedRevision', 'requestId', 'payload'],
    properties: {
      projectId: { type: 'string', minLength: 1, maxLength: 80 },
      type: { type: 'string', enum: actions },
      expectedRevision: { type: 'integer', minimum: 0 },
      requestId: { type: 'string', minLength: 8, maxLength: 80 },
      payload: { type: 'object' },
    },
  }
}

const ACTION_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  required: ['ok', 'contractVersion'],
  properties: {
    ok: { type: 'boolean' },
    contractVersion: { type: 'integer' },
    error: { type: 'object' },
    result: { type: 'object' },
  },
}

const MODEL_TEXT_LIMIT = 24_000

function clipped(value, limit = 4000) {
  if (typeof value !== 'string') return value ?? null
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

function modelText(value) {
  let text
  try { text = JSON.stringify(value) } catch { text = undefined }
  if (typeof text !== 'string') return JSON.stringify({ ok: false, error: { code: 'EMPTY_RESULT', message: 'the host returned no renderable result' } })
  if (text.length <= MODEL_TEXT_LIMIT) return text
  return JSON.stringify({
    ...value,
    result: '[truncated: model-visible result exceeded the size limit]',
    note: 'read the current snapshot before continuing; use entity IDs already shown',
  })
}

function snapshotForModel(value) {
  const project = isPlainObject(value?.project) ? value.project : {}
  const host = isPlainObject(value?.host) ? value.host : {}
  const requirements = Array.isArray(value?.requirements) ? value.requirements.slice(0, 20).map((requirement) => ({
    id: requirement?.id ?? null,
    title: clipped(requirement?.title, 300),
    state: requirement?.state ?? null,
    acceptanceCriteria: Array.isArray(requirement?.acceptanceCriteria)
      ? requirement.acceptanceCriteria.slice(0, 20).map((criterion) => clipped(criterion?.text ?? criterion, 500))
      : [],
  })) : []
  const tasks = Array.isArray(value?.tasks) ? value.tasks.slice(0, 60).map((task) => ({
    id: task?.id ?? null,
    title: clipped(task?.title, 300),
    kind: task?.kind ?? null,
    state: task?.state ?? null,
    memberId: task?.memberId ?? null,
    currentAttemptId: task?.currentAttemptId ?? null,
    blockers: Array.isArray(task?.blockers) ? task.blockers.slice(0, 10).map((item) => clipped(item?.code ?? item, 200)) : [],
  })) : []
  const members = Array.isArray(value?.members) ? value.members.slice(0, 20).map((member) => ({
    id: member?.id ?? null,
    role: member?.role ?? null,
    activity: member?.activity ?? null,
    sessionId: member?.sessionId ?? null,
    currentAttemptId: member?.currentAttemptId ?? null,
    observations: Array.isArray(member?.observations) ? member.observations.slice(0, 3).map((item) => ({
      kind: item?.kind ?? null,
      errorCode: item?.errorCode ?? null,
      stopReason: item?.stopReason ?? null,
      observedAt: item?.observedAt ?? null,
    })) : [],
  })) : []
  const plan = isPlainObject(value?.plan) ? {
    id: value.plan.id ?? null,
    requirementId: value.plan.requirementId ?? null,
    goal: clipped(value.plan.goal, 2000),
    steps: Array.isArray(value.plan.steps) ? value.plan.steps.slice(0, 30).map((step) => ({
      id: step?.id ?? null, title: clipped(step?.title, 300), state: step?.state ?? null,
    })) : [],
    nextStepId: value.plan.nextStepId ?? null,
    waiting: Array.isArray(value.plan.waiting) ? value.plan.waiting.slice(0, 10).map((item) => clipped(item, 300)) : [],
    revision: value.plan.revision ?? null,
  } : null
  return {
    contractVersion: value?.contractVersion ?? CONTRACT_VERSION,
    projectId: project.id ?? null,
    project: {
      id: project.id ?? null,
      name: project.name ?? null,
      state: project.state ?? null,
      revision: project.revision ?? null,
      goal: clipped(project.goal, 4000),
      workspace: clipped(project.workspace, 1000),
    },
    host: { state: host.state ?? 'unknown', version: host.version ?? 'unknown', missing: Array.isArray(host.missing) ? host.missing : [] },
    requirements,
    tasks,
    plan,
    members,
  }
}

function actionForModel(args, output) {
  if (output?.ok === false) {
    return {
      ok: false,
      contractVersion: output.contractVersion ?? CONTRACT_VERSION,
      type: args?.type ?? null,
      projectId: output.projectId ?? args?.projectId ?? null,
      revision: output.revision ?? null,
      error: {
        code: output.error?.code ?? 'UNKNOWN',
        message: clipped(output.error?.message, 1200),
        retryable: output.error?.retryable === true,
        operationId: output.error?.operationId ?? null,
      },
    }
  }
  return {
    ok: true,
    contractVersion: output?.contractVersion ?? CONTRACT_VERSION,
    type: args?.type ?? null,
    projectId: output?.projectId ?? args?.projectId ?? null,
    revision: output?.revision ?? null,
    result: output?.result ?? null,
  }
}


function toolFor(spec, { control, host }) {
  const inputSchema = spec.custom
    ? {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: spec.actions },
          expectedRevision: { type: 'integer', minimum: 0 },
          requestId: { type: 'string', minLength: 8, maxLength: 80 },
          draft: { type: 'object' },
        },
      }
    : spec.readOnly
    ? {
        type: 'object',
        additionalProperties: false,
        required: ['projectId'],
        properties: { projectId: { type: 'string', minLength: 1, maxLength: 80 } },
      }
    : actionSchema(spec.actions)
  const outputSchema = spec.custom || spec.readOnly
    ? { type: 'object', additionalProperties: true }
    : ACTION_OUTPUT_SCHEMA
  return {
    name: spec.name,
    description: spec.description,
    parameters: inputSchema,
    output: {
      schema: outputSchema,
      render(args, value) {
        const output = value ?? args
        if (spec.name === 'autodev_session') {
          return [{ type: 'text', text: modelText(output) }]
        }
        if (spec.readOnly) {
          return [{ type: 'text', text: modelText(snapshotForModel(output)) }]
        }
        return [{ type: 'text', text: modelText(actionForModel(args, output)) }]
      },
    },
    async execute(input, invocation) {
      if (!isPlainObject(input)) throw new LedgerError('INVALID_INPUT', 'tool input must be an object')
      for (const field of FORBIDDEN_INPUT_FIELDS) {
        if (Object.hasOwn(input, field)) {
          throw new LedgerError('INVALID_INPUT', `${field} is injected by the host and cannot be supplied by the model`)
        }
      }
      if (spec.name === 'autodev_session') {
        const allowed = ['action', 'expectedRevision', 'requestId', 'draft']
        if (Object.keys(input).some((key) => !allowed.includes(key))) throw new LedgerError('INVALID_INPUT', 'autodev_session received an unsupported field')
        if (input.action === 'get' || input.action === 'models') {
          if (Object.keys(input).length !== 1) throw new LedgerError('INVALID_INPUT', `${input.action} accepts only action`)
        } else if (input.action === 'prepare') {
          if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw new LedgerError('INVALID_INPUT', 'expectedRevision is required')
          if (typeof input.requestId !== 'string' || input.requestId.length < 8 || input.requestId.length > 80) throw new LedgerError('INVALID_INPUT', 'requestId must be 8..80 characters')
          if (!isPlainObject(input.draft)) throw new LedgerError('INVALID_INPUT', 'draft must be an object')
        } else {
          throw new LedgerError('INVALID_INPUT', 'unknown autodev_session action')
        }
        const agent = invocation?.agent
        if (!agent) throw new LedgerError('UNAUTHENTICATED', 'an exact live Agent is required')
        if (typeof host.resolveSessionActor !== 'function') throw new LedgerError('HOST_UNSUPPORTED', 'session actor resolution is unavailable')
        const actor = host.resolveSessionActor(agent)
        if (input.action === 'get') return control.getSessionDraft(actor, { sessionId: actor.sessionId })
        if (input.action === 'models') {
          if (typeof host.listModelCatalog !== 'function') throw new LedgerError('HOST_UNSUPPORTED', 'the host model catalog is unavailable')
          return host.listModelCatalog({ signal: invocation.signal })
        }
        if (typeof host.prepareSessionDraft !== 'function') throw new LedgerError('HOST_UNSUPPORTED', 'session draft preparation is unavailable')
        return host.prepareSessionDraft({ agent, expectedRevision: input.expectedRevision, requestId: input.requestId, draft: input.draft, signal: invocation.signal })
      }
      const projectId = input.projectId
      const agent = invocation?.agent
      const sessionId = invocation?.sessionId
        ?? invocation?.context?.sessionId
        ?? agent?.session?.header?.id
        ?? agent?.session?.id
        ?? agent?.id
      const actor = host.resolveActor({ projectId, sessionId, agent })
      if (spec.readOnly) {
        return control.getSnapshot(actor, { projectId })
      }
      if (!spec.actions.includes(input.type)) {
        throw new LedgerError('FORBIDDEN', `this tool cannot perform ${String(input.type)}`)
      }
      const envelope = {
        contractVersion: CONTRACT_VERSION,
        projectId,
        expectedRevision: input.expectedRevision,
        requestId: input.requestId,
        type: input.type,
        payload: input.payload,
      }
      return control.act(actor, envelope)
    },
  }
}

export function registerAgentTools({ ctx, control, host, logger } = {}) {
  if (!control || typeof control.getSnapshot !== 'function' || typeof control.act !== 'function') {
    throw new LedgerError('INVALID_INPUT', 'registerAgentTools requires the control facade')
  }
  if (!host || typeof host.resolveActor !== 'function') {
    throw new LedgerError('INVALID_INPUT', 'registerAgentTools requires the host adapter')
  }
  const tools = typeof ctx?.get === 'function' ? ctx.get('tools') : ctx?.tools
  if (!tools || typeof tools.register !== 'function') {
    throw new HostUnsupportedError('the host does not expose a tool registration API', ['tools.register is missing'])
  }
  const existing = typeof tools.list === 'function'
    ? new Set((tools.list() ?? []).map((tool) => (typeof tool === 'string' ? tool : tool?.name)).filter(Boolean))
    : null
  const disposers = []
  for (const spec of TOOL_SPECS) {
    if (existing?.has(spec.name) || (typeof tools.get === 'function' && tools.get(spec.name) !== undefined)) {
      throw new LedgerError('TOOL_EXISTS', `tool ${spec.name} is already registered; the plugin never overwrites existing tools`)
    }
    const tool = toolFor(spec, { control, host })
    const dispose = tools.register(tool)
    host.trustTool?.(tool)
    disposers.push(typeof dispose === 'function' ? dispose : () => {})
  }
  logger?.('autodev-tools', TOOL_SPECS.map((spec) => spec.name))
  return {
    names: TOOL_SPECS.map((spec) => spec.name),
    dispose() {
      while (disposers.length > 0) {
        const dispose = disposers.pop()
        try { dispose() } catch { /* disposal continues for the remaining tools */ }
      }
    },
  }
}

export { TOOL_SPECS, toolFor }
