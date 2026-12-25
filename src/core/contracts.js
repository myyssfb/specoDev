import { createHash } from 'node:crypto'

/**
 * Frozen public contract for contractVersion 1.
 *
 * This module is the single source of truth for enumerations, action payload
 * fields, engineering defaults and the snapshot/action validators. Consumers
 * (control, host tools, HTTP routes, client fixtures) must call the validators
 * instead of inventing compatible-looking fields. A fixture that passes the
 * validator is still not evidence that the real host integration works.
 */

export const CONTRACT_VERSION = 1

/** A safe, actionable failure without stored project content or secrets. */
export class LedgerError extends Error {
  constructor(code, message, options = {}) {
    super(message)
    this.name = 'LedgerError'
    this.code = code
    if (options.retryable !== undefined) this.retryable = options.retryable === true
  }
}

export const PROJECT_STATES = Object.freeze([
  'ready', 'running', 'pausing', 'paused', 'stopping', 'stopped', 'resume_required', 'blocked',
])
export const REQUIREMENT_STATES = Object.freeze([
  'pending', 'active', 'awaiting_merge', 'completed', 'cancelled', 'blocked',
])
export const TASK_KINDS = Object.freeze([
  'work', 'implementation', 'verification', 'review', 'critic', 'repair', 'integration',
])
export const TASK_STATES = Object.freeze([
  'pending', 'dispatching', 'running', 'recovery_pending', 'completed', 'failed', 'cancelled', 'blocked',
])
export const ATTEMPT_STATES = Object.freeze([
  'reserved', 'active', 'stopping', 'recovery_pending', 'revoked', 'completed', 'failed',
])
export const OPEN_ATTEMPT_STATES = Object.freeze(['reserved', 'active', 'stopping', 'recovery_pending'])
export const PLAN_STEP_STATES = Object.freeze(['planned', 'ready', 'dispatched', 'completed', 'blocked'])
export const MESSAGE_TYPES = Object.freeze(['guidance', 'replaceable-status', 'decision', 'evidence', 'stop'])
export const MERGEABLE_MESSAGE_TYPES = Object.freeze(['guidance', 'replaceable-status'])
export const MESSAGE_STATES = Object.freeze(['queued', 'reserved', 'accepted', 'handled', 'rejected'])
export const HANDOFF_KINDS = Object.freeze(['captain_assignment', 'engineering_review', 'reassignment'])
export const HANDOFF_STATES = Object.freeze(['sent', 'received', 'handled'])
export const REVIEW_STATES = Object.freeze(['draft', 'critic_pending', 'ready_for_verdict', 'final'])
export const REVIEW_VERDICTS = Object.freeze(['pass', 'needs_revision', 'blocked'])
export const CRITIC_POSITIONS = Object.freeze(['agree', 'challenge', 'needs_evidence'])
export const CRITIC_TRIGGERS = Object.freeze([
  'severe_finding', 'substantive_dispute', 'repeat_failure', 'critical_rule_changed', 'user_requested',
])
export const MEMBER_ROLES = Object.freeze(['captain', 'engineer', 'reviewer', 'critic'])
export const MEMBER_ACTIVITIES = Object.freeze(['unknown', 'offline', 'idle', 'starting', 'running', 'stopping'])
export const FINDING_SEVERITIES = Object.freeze(['low', 'medium', 'high', 'blocker'])
export const FINDING_CATEGORIES = Object.freeze(['defect', 'spec_ambiguity', 'env_blocked', 'suggestion', 'rule_violation'])
export const CRITERION_STATUSES = Object.freeze(['passed', 'failed', 'not_run', 'unknown'])
export const EVIDENCE_SOURCES = Object.freeze(['host_tool', 'host_runtime', 'user_attestation'])
export const EVIDENCE_STATUSES = Object.freeze(['passed', 'failed', 'not_run', 'unknown'])
export const PR_STATES = Object.freeze(['preparing', 'uncertain', 'created', 'awaiting_merge', 'merged'])
export const CONTROL_TYPES = Object.freeze(['pause', 'stop', 'resume'])
export const CONTROL_STATES = Object.freeze(['requested', 'settled', 'failed', 'unknown'])
export const OPERATION_STATES = Object.freeze([
  'reserved', 'running', 'permission_blocked', 'uncertain', 'completed', 'failed',
])
export const AUTHORIZED_CAPABILITIES = Object.freeze([
  'dispatch', 'workspace_write', 'verification', 'github_repository', 'github_push',
  'github_pr', 'github_feedback_read',
])
export const HOST_CAPABILITY_VALUES = Object.freeze(['supported', 'unsupported', 'unverified'])

export const ROLE_FOR_TASK_KIND = Object.freeze({
  work: 'engineer',
  implementation: 'engineer',
  repair: 'engineer',
  integration: 'engineer',
  verification: 'reviewer',
  review: 'reviewer',
  critic: 'critic',
})

/**
 * Engineering defaults, not user-confirmed budgets. Settings are editable by
 * the real user through project.settings; no amount/price data is invented.
 */
export const DEFAULT_SETTINGS = Object.freeze({
  defaultModel: null,
  roleModels: {},
  roleSkills: {},
  team: null,
  repository: null,
  budget: Object.freeze({ maxSafeRetriesPerTask: 1, maxAttemptsPerRequirement: 32, maxWallTimeMs: 7_200_000 }),
  queue: Object.freeze({
    batchBytes: 131_072, maxMessageBytes: 65_536, warnMessages: 256, maxMessages: 1024, maxBytes: 4_194_304,
  }),
  critic: Object.freeze({ maxRounds: 1, severeAt: 'high', criticalPaths: Object.freeze([]) }),
})

export function cloneSettings() {
  return {
    defaultModel: null,
    roleModels: {},
    roleSkills: {},
    team: null,
    repository: null,
    budget: { ...DEFAULT_SETTINGS.budget },
    queue: { ...DEFAULT_SETTINGS.queue },
    critic: { maxRounds: 1, severeAt: 'high', criticalPaths: [] },
  }
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function requireText(value, label, maximum = 10_000) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maximum) {
    throw new LedgerError('INVALID_INPUT', `${label} must be a non-empty string of at most ${maximum} characters`)
  }
  return value.trim()
}

export function requireId(value, label = 'id') {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(value)) {
    throw new LedgerError('INVALID_INPUT', `${label} must use letters, digits, dots, hyphens or underscores (max 80)`)
  }
  return value
}

export function requireRevision(value, label = 'expectedRevision') {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new LedgerError('INVALID_INPUT', `${label} must be a positive safe integer`)
  }
  return value
}

export function requireEnum(value, allowed, label) {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw new LedgerError('INVALID_INPUT', `${label} must be one of: ${allowed.join(', ')}`)
  }
  return value
}

/** Deterministic JSON used for payload hashes and export digests. */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(item => stableStringify(item)).join(',')}]`
  const keys = Object.keys(value).filter(key => value[key] !== undefined).sort()
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
}

export function sha256(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : stableStringify(value)).digest('hex')
}

function requireIntegerInRange(value, label, minimum, maximum) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new LedgerError('INVALID_INPUT', `${label} must be an integer between ${minimum} and ${maximum}`)
  }
  return value
}

export function validateModelRoute(value, label) {
  if (value === null) return null
  if (!isPlainObject(value)) throw new LedgerError('INVALID_INPUT', `${label} must be null or a model route object`)
  const fields = Object.keys(value)
  if (fields.some(field => !['provider', 'model', 'reasoningEffort'].includes(field))) {
    throw new LedgerError('INVALID_INPUT', `${label} accepts only provider, model and reasoningEffort`)
  }
  return {
    provider: requireText(value.provider, `${label}.provider`, 200),
    model: requireText(value.model, `${label}.model`, 200),
    reasoningEffort: value.reasoningEffort === undefined || value.reasoningEffort === null
      ? null
      : requireText(value.reasoningEffort, `${label}.reasoningEffort`, 40),
  }
}

function validateBudgetPatch(patch, base) {
  if (!isPlainObject(patch)) throw new LedgerError('INVALID_INPUT', 'budget must be an object')
  const allowed = ['maxSafeRetriesPerTask', 'maxAttemptsPerRequirement', 'maxWallTimeMs']
  if (Object.keys(patch).some(key => !allowed.includes(key))) {
    throw new LedgerError('INVALID_INPUT', `budget accepts only: ${allowed.join(', ')}`)
  }
  return {
    maxSafeRetriesPerTask: requireIntegerInRange(
      patch.maxSafeRetriesPerTask ?? base.maxSafeRetriesPerTask, 'budget.maxSafeRetriesPerTask', 0, 3,
    ),
    maxAttemptsPerRequirement: requireIntegerInRange(
      patch.maxAttemptsPerRequirement ?? base.maxAttemptsPerRequirement, 'budget.maxAttemptsPerRequirement', 1, 256,
    ),
    maxWallTimeMs: requireIntegerInRange(
      patch.maxWallTimeMs ?? base.maxWallTimeMs, 'budget.maxWallTimeMs', 60_000, 86_400_000,
    ),
  }
}

function validateQueuePatch(patch, base) {
  if (!isPlainObject(patch)) throw new LedgerError('INVALID_INPUT', 'queue must be an object')
  const allowed = ['batchBytes', 'maxMessageBytes', 'warnMessages', 'maxMessages', 'maxBytes']
  if (Object.keys(patch).some(key => !allowed.includes(key))) {
    throw new LedgerError('INVALID_INPUT', `queue accepts only: ${allowed.join(', ')}`)
  }
  const next = {
    batchBytes: requireIntegerInRange(patch.batchBytes ?? base.batchBytes, 'queue.batchBytes', 1, 16 * 1024 * 1024),
    maxMessageBytes: requireIntegerInRange(patch.maxMessageBytes ?? base.maxMessageBytes, 'queue.maxMessageBytes', 1, 16 * 1024 * 1024),
    warnMessages: requireIntegerInRange(patch.warnMessages ?? base.warnMessages, 'queue.warnMessages', 1, 65_536),
    maxMessages: requireIntegerInRange(patch.maxMessages ?? base.maxMessages, 'queue.maxMessages', 1, 65_536),
    maxBytes: requireIntegerInRange(patch.maxBytes ?? base.maxBytes, 'queue.maxBytes', 1, 16 * 1024 * 1024),
  }
  if (next.batchBytes < next.maxMessageBytes) throw new LedgerError('INVALID_INPUT', 'queue.batchBytes must be at least queue.maxMessageBytes')
  if (next.warnMessages >= next.maxMessages) throw new LedgerError('INVALID_INPUT', 'queue.warnMessages must be smaller than queue.maxMessages')
  if (next.maxBytes < next.batchBytes) throw new LedgerError('INVALID_INPUT', 'queue.maxBytes must be at least queue.batchBytes')
  return next
}

function validateCriticPatch(patch, base) {
  if (!isPlainObject(patch)) throw new LedgerError('INVALID_INPUT', 'critic must be an object')
  const allowed = ['maxRounds', 'severeAt', 'criticalPaths']
  if (Object.keys(patch).some(key => !allowed.includes(key))) {
    throw new LedgerError('INVALID_INPUT', `critic accepts only: ${allowed.join(', ')}`)
  }
  const maxRounds = patch.maxRounds ?? base.maxRounds
  if (maxRounds !== 1) throw new LedgerError('INVALID_INPUT', 'critic.maxRounds only supports one round in version 1')
  const severeAt = requireEnum(patch.severeAt ?? base.severeAt, ['high', 'blocker'], 'critic.severeAt')
  const criticalPaths = patch.criticalPaths ?? base.criticalPaths
  if (!Array.isArray(criticalPaths) || criticalPaths.length > 256) {
    throw new LedgerError('INVALID_INPUT', 'critic.criticalPaths must be an array of at most 256 paths')
  }
  for (const path of criticalPaths) validateInScopePath(path)
  return { maxRounds: 1, severeAt, criticalPaths: [...criticalPaths] }
}

function validateRepositoryTarget(value) {
  if (value === null) return null
  if (!isPlainObject(value)) throw new LedgerError('INVALID_INPUT', 'repository must be null or { owner, name, private }')
  const allowed = ['owner', 'name', 'private']
  if (Object.keys(value).some(key => !allowed.includes(key))) {
    throw new LedgerError('INVALID_INPUT', 'repository accepts only owner, name and private; credentials are never accepted here')
  }
  if (typeof value.owner !== 'string' || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/iu.test(value.owner) || value.owner.length > 39) {
    throw new LedgerError('INVALID_INPUT', 'repository.owner is not a valid GitHub owner')
  }
  if (typeof value.name !== 'string' || !/^[a-z0-9_.-]{1,100}$/iu.test(value.name) || value.name === '.' || value.name === '..') {
    throw new LedgerError('INVALID_INPUT', 'repository.name is not a valid GitHub repository name')
  }
  if (typeof value.private !== 'boolean') throw new LedgerError('INVALID_INPUT', 'repository.private must be a boolean')
  return { owner: value.owner, name: value.name, private: value.private }
}

/** Merge and validate a settings patch against current settings. */
export function validateTeamPolicy(value) {
  if (!isPlainObject(value)) throw new LedgerError('INVALID_INPUT', 'team policy must be an object')
  const allowed = ['mode', 'maxEngineers', 'maxReviewers', 'maxCritics', 'autoScale', 'continuousMembers']
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new LedgerError('INVALID_INPUT', 'team has unsupported fields')
  if (value.mode !== 'adaptive') throw new LedgerError('INVALID_INPUT', 'team.mode must be adaptive')
  const bounded = (item, minimum, maximum, label) => {
    if (!Number.isSafeInteger(item) || item < minimum || item > maximum) throw new LedgerError('INVALID_INPUT', `${label} must be ${minimum}..${maximum}`)
    return item
  }
  return {
    mode: 'adaptive',
    maxEngineers: bounded(value.maxEngineers, 1, 8, 'team.maxEngineers'),
    maxReviewers: bounded(value.maxReviewers, 1, 2, 'team.maxReviewers'),
    maxCritics: bounded(value.maxCritics, 0, 1, 'team.maxCritics'),
    autoScale: value.autoScale === true,
    continuousMembers: value.continuousMembers !== false,
  }
}

const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,119}$/u

export function validateSkillNames(skills, label = 'skills') {
  if (skills === undefined || skills === null) return []
  if (!Array.isArray(skills) || skills.length > 16) {
    throw new LedgerError('INVALID_INPUT', `${label} must be an array of at most 16 skill names`)
  }
  const seen = new Set()
  const result = []
  for (const raw of skills) {
    if (typeof raw !== 'string') {
      throw new LedgerError('INVALID_INPUT', `${label} items must be strings`)
    }
    const name = raw.trim()
    if (!SKILL_NAME_RE.test(name) || name.includes('..')) {
      throw new LedgerError('INVALID_INPUT', `${label} contains invalid skill name '${raw}'`)
    }
    if (!seen.has(name)) {
      seen.add(name)
      result.push(name)
    }
  }
  return result
}

export function validateRoleSkills(value, label = 'roleSkills') {
  if (value === undefined || value === null) return {}
  if (!isPlainObject(value)) throw new LedgerError('INVALID_INPUT', `${label} must be an object mapping role -> skill names`)
  const normalized = {}
  for (const [role, list] of Object.entries(value)) {
    if (!MEMBER_ROLES.includes(role)) {
      throw new LedgerError('INVALID_INPUT', `${label} has an unknown role: ${role}`)
    }
    normalized[role] = validateSkillNames(list, `${label}.${role}`)
  }
  return normalized
}

export function applySettingsPatch(patch, base) {
  if (!isPlainObject(patch) || Object.keys(patch).length === 0) {
    throw new LedgerError('INVALID_INPUT', 'settings patch must be a non-empty object')
  }
  const allowed = ['defaultModel', 'roleModels', 'roleSkills', 'team', 'repository', 'budget', 'queue', 'critic']
  if (Object.keys(patch).some(key => !allowed.includes(key))) {
    throw new LedgerError('INVALID_INPUT', `settings accepts only: ${allowed.join(', ')}`)
  }
  const baseRoleSkills = {}
  if (isPlainObject(base.roleSkills)) {
    for (const [role, list] of Object.entries(base.roleSkills)) {
      if (MEMBER_ROLES.includes(role) && Array.isArray(list)) baseRoleSkills[role] = [...list]
    }
  }
  const next = {
    defaultModel: base.defaultModel,
    roleModels: { ...base.roleModels },
    roleSkills: baseRoleSkills,
    team: base.team ?? null,
    repository: base.repository ?? null,
    budget: { ...base.budget },
    queue: { ...base.queue },
    critic: { ...base.critic, criticalPaths: [...base.critic.criticalPaths] },
  }
  if (Object.hasOwn(patch, 'defaultModel')) next.defaultModel = validateModelRoute(patch.defaultModel, 'settings.defaultModel')
  if (Object.hasOwn(patch, 'team')) next.team = validateTeamPolicy(patch.team)
  if (Object.hasOwn(patch, 'repository')) next.repository = validateRepositoryTarget(patch.repository)
  if (Object.hasOwn(patch, 'roleModels')) {
    if (!isPlainObject(patch.roleModels)) throw new LedgerError('INVALID_INPUT', 'roleModels must be an object')
    for (const [role, route] of Object.entries(patch.roleModels)) {
      if (!MEMBER_ROLES.includes(role)) throw new LedgerError('INVALID_INPUT', `roleModels has an unknown role: ${role}`)
      next.roleModels[role] = validateModelRoute(route, `roleModels.${role}`)
    }
  }
  if (Object.hasOwn(patch, 'roleSkills')) {
    const validated = validateRoleSkills(patch.roleSkills, 'settings.roleSkills')
    for (const [role, list] of Object.entries(validated)) {
      next.roleSkills[role] = list
    }
  }
  if (Object.hasOwn(patch, 'budget')) next.budget = validateBudgetPatch(patch.budget, base.budget)
  if (Object.hasOwn(patch, 'queue')) next.queue = validateQueuePatch(patch.queue, base.queue)
  if (Object.hasOwn(patch, 'critic')) next.critic = validateCriticPatch(patch.critic, base.critic)
  return next
}

/** Project-root relative POSIX path, no drive letters, no escapes. */
export function validateInScopePath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) {
    throw new LedgerError('INVALID_INPUT', 'inScope paths must be non-empty project-relative paths of at most 512 characters')
  }
  if (value.includes('\\') || value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    throw new LedgerError('INVALID_INPUT', 'inScope paths must be project-relative POSIX paths')
  }
  const segments = value.split('/')
  if (segments.some(segment => segment === '..' || segment === '' || segment === '.')) {
    throw new LedgerError('INVALID_INPUT', 'inScope paths cannot contain empty, "." or ".." segments')
  }
  return value
}

export function validateSourceRefsOrEmpty(refs) {
  return validateSourceRefs(refs ?? [])
}

function validateSourceRefs(refs, label = 'sourceRefs', { maxItems = 128, errorCode = 'INVALID_INPUT' } = {}) {
  if (refs === undefined) return []
  if (!Array.isArray(refs) || refs.length > maxItems) {
    throw new LedgerError(errorCode, `${label} must be an array of at most ${maxItems} items`)
  }
  return refs.map((ref, index) => {
    if (typeof ref === 'string') {
      if (ref.trim().length === 0 || ref.length > 200) {
        throw new LedgerError(errorCode, `${label}[${index}] must be a non-empty string of at most 200 characters`)
      }
      return {
        id: ref.trim(),
        kind: 'document',
        uri: null,
        excerptDigest: null,
      }
    }
    if (!isPlainObject(ref)) throw new LedgerError(errorCode, `${label}[${index}] must be an object or string`)
    const allowedKeys = ['id', 'kind', 'uri', 'excerptDigest']
    if (Object.keys(ref).some((k) => !allowedKeys.includes(k))) {
      throw new LedgerError(errorCode, `${label}[${index}] accepts only: ${allowedKeys.join(', ')}`)
    }
    const rawKind = ref.kind === undefined || ref.kind === null ? 'document' : ref.kind
    if (!['user_message', 'document', 'external'].includes(rawKind)) {
      throw new LedgerError(errorCode, `${label}[${index}].kind must be one of: user_message, document, external`)
    }
    if (typeof ref.id !== 'string' || ref.id.trim().length === 0 || ref.id.length > 200) {
      throw new LedgerError(errorCode, `${label}[${index}].id must be a non-empty string of at most 200 characters`)
    }
    if (ref.uri !== undefined && ref.uri !== null && (typeof ref.uri !== 'string' || ref.uri.trim().length === 0 || ref.uri.length > 4096)) {
      throw new LedgerError(errorCode, `${label}[${index}].uri must be a non-empty string of at most 4096 characters`)
    }
    if (ref.excerptDigest !== undefined && ref.excerptDigest !== null && (typeof ref.excerptDigest !== 'string' || ref.excerptDigest.trim().length === 0 || ref.excerptDigest.length > 200)) {
      throw new LedgerError(errorCode, `${label}[${index}].excerptDigest must be a non-empty string of at most 200 characters`)
    }
    return {
      id: ref.id.trim(),
      kind: rawKind,
      uri: ref.uri === undefined || ref.uri === null ? null : ref.uri.trim(),
      excerptDigest: ref.excerptDigest === undefined || ref.excerptDigest === null ? null : ref.excerptDigest.trim(),
    }
  })
}

export function validateAcceptanceCriteria(criteria, label = 'acceptanceCriteria', options = {}) {
  if (criteria === undefined) return []
  if (!Array.isArray(criteria) || criteria.length > 256) {
    throw new LedgerError('INVALID_INPUT', `${label} must be an array of at most 256 criteria`)
  }
  const requireExclusionForOptional = options?.requireExclusionForOptional === true
  const seen = new Set()
  return criteria.map((criterion, index) => {
    if (!isPlainObject(criterion)) throw new LedgerError('INVALID_INPUT', `${label}[${index}] must be an object`)
    const id = requireId(criterion.id, `${label}[${index}].id`)
    if (seen.has(id)) throw new LedgerError('INVALID_INPUT', `${label} has duplicate criterion id ${id}`)
    seen.add(id)
    const commandIds = criterion.commandIds ?? []
    if (!Array.isArray(commandIds) || commandIds.length > 64) {
      throw new LedgerError('INVALID_INPUT', `${label}[${index}].commandIds must be an array of at most 64 ids`)
    }
    commandIds.forEach(commandId => requireId(commandId, `${label}[${index}].commandIds`))
    const required = criterion.required !== false
    const exclusionReason = criterion.exclusionReason === undefined || criterion.exclusionReason === null
      ? null
      : requireText(criterion.exclusionReason, `${label}[${index}].exclusionReason`, 2000)
    const decisionBasis = criterion.decisionBasis === undefined || criterion.decisionBasis === null
      ? null
      : requireText(criterion.decisionBasis, `${label}[${index}].decisionBasis`, 2000)
    if (!required && requireExclusionForOptional && (!exclusionReason || !decisionBasis)) {
      throw new LedgerError(
        'INVALID_INPUT',
        `${label}[${index}] ('${id}') cannot be excluded without a formal exclusionReason and decisionBasis`,
      )
    }
    const normalized = {
      id,
      text: requireText(criterion.text, `${label}[${index}].text`, 2000),
      required,
      commandIds,
    }
    if (exclusionReason !== null) normalized.exclusionReason = exclusionReason
    if (decisionBasis !== null) normalized.decisionBasis = decisionBasis
    return normalized
  })
}

export const VERIFY_ENV_CONSTRAINT_KEYS = Object.freeze(['platform', 'arch', 'nodeVersion', 'runtime', 'toolVersion'])
export const VERIFY_ENV_RUNTIMES = Object.freeze(['node', 'node18', 'node20', 'node22', 'node24'])

export function normalizeVerifyCommandConstraints(raw) {
  if (raw === undefined || raw === null) return null
  if (!isPlainObject(raw)) throw new LedgerError('INVALID_INPUT', 'envConstraints must be an object')
  const entries = Object.entries(raw).filter(([, v]) => v !== undefined && v !== null)
  if (entries.length > 16) throw new LedgerError('INVALID_INPUT', 'envConstraints supports at most 16 fields')
  const forbiddenKeyRe = /(?:TOKEN|SECRET|PASS(?:WORD|WD)?|API[-_.]?KEY|APIKEY|PRIVATE[-_.]?KEY|ACCESS[-_.]?KEY|AUTH(?:ORIZATION)?|CREDENTIAL|COOKIE)/iu
  const out = {}
  for (const [k, v] of entries.sort(([a], [b]) => a.localeCompare(b))) {
    const key = String(k).trim()
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u.test(key)) {
      throw new LedgerError('INVALID_INPUT', `envConstraints key '${key}' is invalid`)
    }
    if (forbiddenKeyRe.test(key)) {
      throw new LedgerError('INVALID_INPUT', `envConstraints must not include sensitive key '${key}'`)
    }
    // B05: only explicitly supported, measurable constraint keys/types are accepted.
    if (!VERIFY_ENV_CONSTRAINT_KEYS.includes(key)) {
      throw new LedgerError(
        'INVALID_INPUT',
        `envConstraints key '${key}' is not supported; supported keys: ${VERIFY_ENV_CONSTRAINT_KEYS.join(', ')}`,
      )
    }
    if (typeof v !== 'string') {
      throw new LedgerError('INVALID_INPUT', `envConstraints.${key} must be a string`)
    }
    const s = v.trim()
    if (s.length === 0 || s.length > 200) {
      throw new LedgerError('INVALID_INPUT', `envConstraints.${key} must be a non-empty string of at most 200 characters`)
    }
    if (key === 'runtime') {
      const lower = s.toLowerCase()
      if (!VERIFY_ENV_RUNTIMES.includes(lower)) {
        throw new LedgerError('INVALID_INPUT', `envConstraints.runtime must be one of: ${VERIFY_ENV_RUNTIMES.join(', ')}`)
      }
      out[key] = lower
    } else {
      out[key] = s
    }
  }
  return Object.keys(out).length > 0 ? out : null
}

export function validateVerifyCommands(commands, label = 'verifyCommands') {
  if (commands === undefined) return []
  if (!Array.isArray(commands) || commands.length > 64) {
    throw new LedgerError('INVALID_INPUT', `${label} must be an array of at most 64 commands`)
  }
  const ids = new Set()
  return commands.map((command, index) => {
    if (!isPlainObject(command)) throw new LedgerError('INVALID_INPUT', `${label}[${index}] must be an object`)
    if (Object.keys(command).some(key => !['id', 'executable', 'args', 'cwd', 'required', 'inputs', 'outputRoots', 'timeoutMs', 'envConstraints'].includes(key))) throw new LedgerError('INVALID_INPUT', 'verification commands contain unsupported fields')
    if (ids.has(command.id)) throw new LedgerError('INVALID_INPUT', 'verification command ids must be unique')
    ids.add(command.id)
    for (const name of ['inputs', 'outputRoots']) {
      if (command[name] !== undefined && (!Array.isArray(command[name]) || command[name].length > 64)) throw new LedgerError('INVALID_INPUT', `${name} must be a bounded array`)
      for (const path of command[name] ?? []) validateInScopePath(path)
    }
    if (command.timeoutMs !== undefined) requireIntegerInRange(command.timeoutMs, 'timeoutMs', 1, 600000)
    const envConstraints = normalizeVerifyCommandConstraints(command.envConstraints)
    const args = command.args ?? []
    if (!Array.isArray(args) || args.length > 128 || args.some(arg => typeof arg !== 'string' || arg.length > 4096)) {
      throw new LedgerError('INVALID_INPUT', `${label}[${index}].args must be an array of at most 128 strings`)
    }
    return {
      id: requireId(command.id, `${label}[${index}].id`),
      executable: requireText(command.executable, `${label}[${index}].executable`, 1024),
      args: [...args],
      cwd: command.cwd === undefined || command.cwd === null || command.cwd === '.' ? '.' : validateInScopePath(command.cwd),
      required: command.required !== false,
      ...(command.inputs !== undefined ? { inputs: [...command.inputs] } : {}),
      ...(command.outputRoots !== undefined ? { outputRoots: [...command.outputRoots] } : {}),
      ...(command.timeoutMs !== undefined ? { timeoutMs: command.timeoutMs } : {}),
      ...(envConstraints ? { envConstraints } : {}),
    }
  })
}

export const ACTION_REQUIRED_FIELDS = Object.freeze({
  'project.create': ['id', 'name', 'workspace', 'goal'],
  'project.authorize': ['capabilities', 'sourceRef'],
  'project.start': [],
  'project.resume': [],
  'project.pause': [],
  'project.stop': [],
  'project.update': [],
  'project.settings': [],
  'project.export': ['format'],
  'requirement.add': ['id', 'title'],
  'requirement.update': ['requirementId', 'reason'],
  'plan.save': ['goal', 'steps'],
  'task.add': ['requirementId', 'title', 'kind'],
  'task.edit': ['taskId', 'patch'],
  'task.retry': ['taskId'],
  'task.supersede': ['taskId', 'replacementTaskIds', 'reason'],
  'task.dispatch': ['taskId', 'memberId'],
  'task.reassign': ['taskId', 'toMemberId', 'reason'],
  'task.restate': ['taskId', 'attemptId', 'implements', 'acceptance', 'excluded'],
  'task.result': ['taskId', 'attemptId', 'status'],
  'verification.run': ['taskId', 'attemptId', 'snapshotId', 'commandId'],
  'message.send': ['recipientId', 'type', 'body'],
  'message.handled': ['batchId', 'attemptId', 'handledMessageIds'],
  'handoff.receive': ['handoffId', 'attemptId'],
  'handoff.handled': ['handoffId', 'attemptId'],
  'review.draft': ['taskId', 'attemptId', 'snapshotId', 'criteria'],
  'review.critic.request': ['draftId', 'reason'],
  'critic.submit': ['draftId', 'position'],
  'review.finalize': ['draftId', 'verdict', 'reason'],
  'pr.prepare': ['requirementId', 'snapshotId', 'title', 'body'],
  'pr.feedback.refresh': ['prId'],
  'pr.feedback.decide': ['prId', 'feedbackIds', 'decision'],
  'pr.merge.notice': ['prId'],
  'team.policy.get': [],
  'team.scale': ['role', 'count', 'reason'],
  'team.retire': ['memberId', 'reason'],
})

export const ACTION_PAYLOAD_FIELDS = Object.freeze({
  'project.create': ['id', 'name', 'workspace', 'goal', 'sourceRefs'],
  'project.authorize': ['capabilities', 'sourceRef'],
  'project.start': ['reason'],
  'project.resume': ['reason'],
  'project.pause': ['reason'],
  'project.stop': ['reason'],
  'project.update': ['name', 'goal'],
  'project.settings': ['defaultModel', 'roleModels', 'roleSkills', 'repository', 'budget', 'queue', 'critic'],
  'project.export': ['format'],
  'requirement.add': ['id', 'title', 'sourceRefs', 'acceptanceCriteria', 'dependencies'],
  'requirement.update': ['requirementId', 'reason', 'sourceRef', 'title', 'sourceRefs', 'acceptanceCriteria', 'decisionBasis', 'impactAssessment'],
  'plan.save': ['id', 'requirementId', 'goal', 'steps', 'nextStepId', 'waiting', 'decisions'],
  'task.add': [
    'id', 'requirementId', 'title', 'kind', 'dependencies', 'inScope', 'skills', 'decisionRefs', 'addressesFindingIds', 'acceptanceCriteria', 'verifyCommands',
  ],
  'task.edit': ['taskId', 'patch'],
  'task.retry': ['taskId'],
  'task.supersede': ['taskId', 'replacementTaskIds', 'reason'],
  'task.dispatch': ['taskId', 'memberId'],
  'task.reassign': ['taskId', 'toMemberId', 'reason'],
  'task.restate': ['taskId', 'attemptId', 'implements', 'acceptance', 'excluded'],
  'task.result': ['taskId', 'attemptId', 'status', 'summary', 'evidenceIds', 'failure'],
  'verification.run': ['taskId', 'attemptId', 'snapshotId', 'commandId', 'background'],
  'message.send': ['recipientId', 'taskId', 'attemptId', 'type', 'body', 'idempotencyKey'],
  'message.handled': ['batchId', 'attemptId', 'handledMessageIds'],
  'handoff.receive': ['handoffId', 'attemptId'],
  'handoff.handled': ['handoffId', 'attemptId', 'evidenceIds'],
  'review.draft': ['taskId', 'attemptId', 'snapshotId', 'criteria', 'findings', 'resolvedFindingIds', 'normativeRefs', 'evidenceIds', 'evidenceReuseProofs'],
  'review.critic.request': ['draftId', 'reason'],
  'critic.submit': ['draftId', 'position', 'findings', 'evidenceIds', 'notes'],
  'review.finalize': ['draftId', 'verdict', 'reason', 'evidenceIds', 'dismissedFindings', 'criticResolution'],
  'pr.prepare': ['requirementId', 'snapshotId', 'title', 'body'],
  'pr.feedback.refresh': ['prId'],
  'pr.feedback.decide': ['prId', 'feedbackIds', 'decision'],
  'pr.merge.notice': ['prId'],
  'team.policy.get': [],
  'team.scale': ['role', 'count', 'reason'],
  'team.retire': ['memberId', 'reason'],
})

/** Identity-ish fields a model must never be able to smuggle into a payload. */
const FORBIDDEN_IDENTITY_FIELDS = Object.freeze([
  'actor', 'role', 'userApproved', 'approved', 'authorization', 'sessionId', 'toolCallId',
])

export function validateAction(envelope) {
  const errors = []
  if (!isPlainObject(envelope)) return { ok: false, errors: [{ path: '$', message: 'action envelope must be an object' }] }
  const allowedEnvelope = ['contractVersion', 'projectId', 'expectedRevision', 'requestId', 'type', 'payload']
  for (const key of Object.keys(envelope)) {
    if (!allowedEnvelope.includes(key)) errors.push({ path: key, message: 'unknown envelope field' })
  }
  if (envelope.contractVersion !== CONTRACT_VERSION) errors.push({ path: 'contractVersion', message: 'unsupported contract version' })
  if (typeof envelope.projectId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(envelope.projectId)) {
    errors.push({ path: 'projectId', message: 'projectId is required' })
  }
  if (!Number.isSafeInteger(envelope.expectedRevision) || envelope.expectedRevision < 0) {
    errors.push({ path: 'expectedRevision', message: 'expectedRevision must be a non-negative safe integer' })
  }
  if (typeof envelope.requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{7,79}$/.test(envelope.requestId)) {
    errors.push({ path: 'requestId', message: 'requestId must be 8-80 identifier characters' })
  }
  const spec = ACTION_PAYLOAD_FIELDS[envelope.type]
  if (spec === undefined) {
    errors.push({ path: 'type', message: 'unknown action type' })
    return { ok: false, errors }
  }
  if (envelope.type === 'project.create' && envelope.expectedRevision !== 0) {
    errors.push({ path: 'expectedRevision', message: 'project.create requires expectedRevision 0' })
  }
  if (envelope.type !== 'project.create' && envelope.expectedRevision === 0) {
    errors.push({ path: 'expectedRevision', message: 'only project.create may use expectedRevision 0' })
  }
  const payload = envelope.payload
  if (!isPlainObject(payload)) {
    errors.push({ path: 'payload', message: 'payload must be an object' })
    return { ok: false, errors }
  }
  for (const key of Object.keys(payload)) {
    if (!spec.includes(key)) errors.push({ path: `payload.${key}`, message: 'unknown payload field' })
    if (FORBIDDEN_IDENTITY_FIELDS.includes(key) && !(envelope.type.startsWith('team.') && (key === 'role' || key === 'memberId'))) {
      errors.push({ path: `payload.${key}`, message: 'caller identity and authorization are injected by the host boundary' })
    }
  }
  for (const key of ACTION_REQUIRED_FIELDS[envelope.type] ?? []) {
    if (payload[key] === undefined || payload[key] === null) {
      errors.push({ path: `payload.${key}`, message: 'required field is missing' })
    }
  }
  return errors.length === 0 ? { ok: true, action: envelope } : { ok: false, errors }
}

export function assertAction(envelope) {
  const validation = validateAction(envelope)
  if (!validation.ok) {
    const first = validation.errors[0]
    let hint = ''
    if (isPlainObject(envelope) && typeof envelope.type === 'string' && ACTION_PAYLOAD_FIELDS[envelope.type]) {
      const req = ACTION_REQUIRED_FIELDS[envelope.type] ?? []
      const allowed = ACTION_PAYLOAD_FIELDS[envelope.type] ?? []
      if (first.path === 'payload' || first.path.startsWith('payload.')) {
        hint = ` (type=${envelope.type}; required: [${req.join(', ')}]; allowed: [${allowed.join(', ')}])`
      }
    }
    throw new LedgerError('INVALID_INPUT', `invalid action: ${first.path} ${first.message}${hint}`)
  }
  return validation.action
}

const SNAPSHOT_COLLECTIONS = Object.freeze([
  'requirements', 'tasks', 'attempts', 'members', 'messages', 'handoffs', 'evidence', 'reviews', 'prs',
  'controls', 'operations', 'failures', 'improvementSuggestions',
])

function checkEnumField(value, allowed, path, errors) {
  if (!allowed.includes(value)) errors.push({ path, message: `must be one of: ${allowed.join(', ')}` })
}

/**
 * Validates a projected SnapshotView. The client uses this in fixtures; the
 * host integration must call it on real responses too (fixture equality is not
 * evidence of a live API).
 */
export function validateSnapshot(snapshot) {
  const errors = []
  if (!isPlainObject(snapshot)) return { ok: false, errors: [{ path: '$', message: 'snapshot must be an object' }] }
  if (snapshot.contractVersion !== CONTRACT_VERSION) errors.push({ path: 'contractVersion', message: 'unsupported contract version' })
  if (!Number.isSafeInteger(snapshot.revision) || snapshot.revision < 1) errors.push({ path: 'revision', message: 'revision must be positive' })
  for (const key of ['host', 'project', 'plan', ...SNAPSHOT_COLLECTIONS]) {
    if (!Object.hasOwn(snapshot, key)) errors.push({ path: key, message: 'missing field' })
  }
  const host = snapshot.host
  if (!isPlainObject(host)) {
    errors.push({ path: 'host', message: 'host must be an object' })
  } else {
    checkEnumField(host.state, ['online', 'offline', 'unknown'], 'host.state', errors)
    if (typeof host.version !== 'string') errors.push({ path: 'host.version', message: 'host.version must be a string' })
    if (!isPlainObject(host.capabilities)) errors.push({ path: 'host.capabilities', message: 'capabilities must be an object' })
    else {
      for (const [name, value] of Object.entries(host.capabilities)) {
        checkEnumField(value, HOST_CAPABILITY_VALUES, `host.capabilities.${name}`, errors)
      }
    }
  }
  const project = snapshot.project
  if (!isPlainObject(project)) {
    errors.push({ path: 'project', message: 'project must be an object' })
  } else {
    checkEnumField(project.state, PROJECT_STATES, 'project.state', errors)
    if (!Number.isSafeInteger(project.revision) || project.revision < 1) errors.push({ path: 'project.revision', message: 'invalid revision' })
    for (const key of ['id', 'name', 'workspace', 'goal']) {
      if (typeof project[key] !== 'string') errors.push({ path: `project.${key}`, message: 'must be a string' })
    }
  }
  for (const collection of SNAPSHOT_COLLECTIONS) {
    if (!Array.isArray(snapshot[collection])) errors.push({ path: collection, message: 'must be an array' })
  }
  if (Array.isArray(snapshot.requirements)) {
    snapshot.requirements.forEach((item, index) => {
      checkEnumField(item?.state, REQUIREMENT_STATES, `requirements[${index}].state`, errors)
    })
  }
  if (Array.isArray(snapshot.tasks)) {
    snapshot.tasks.forEach((item, index) => {
      checkEnumField(item?.state, TASK_STATES, `tasks[${index}].state`, errors)
      checkEnumField(item?.kind, TASK_KINDS, `tasks[${index}].kind`, errors)
    })
  }
  if (Array.isArray(snapshot.attempts)) {
    snapshot.attempts.forEach((item, index) => checkEnumField(item?.state, ATTEMPT_STATES, `attempts[${index}].state`, errors))
  }
  if (Array.isArray(snapshot.messages)) {
    snapshot.messages.forEach((item, index) => {
      checkEnumField(item?.state, MESSAGE_STATES, `messages[${index}].state`, errors)
      checkEnumField(item?.type, MESSAGE_TYPES, `messages[${index}].type`, errors)
    })
  }
  if (Array.isArray(snapshot.handoffs)) {
    snapshot.handoffs.forEach((item, index) => checkEnumField(item?.state, HANDOFF_STATES, `handoffs[${index}].state`, errors))
  }
  if (Array.isArray(snapshot.reviews)) {
    snapshot.reviews.forEach((item, index) => checkEnumField(item?.state, REVIEW_STATES, `reviews[${index}].state`, errors))
  }
  if (Array.isArray(snapshot.prs)) {
    snapshot.prs.forEach((item, index) => checkEnumField(item?.state, PR_STATES, `prs[${index}].state`, errors))
  }
  if (Array.isArray(snapshot.controls)) {
    snapshot.controls.forEach((item, index) => checkEnumField(item?.state, CONTROL_STATES, `controls[${index}].state`, errors))
  }
  if (Array.isArray(snapshot.operations)) {
    snapshot.operations.forEach((item, index) => checkEnumField(item?.state, OPERATION_STATES, `operations[${index}].state`, errors))
  }
  if (snapshot.plan !== null) {
    if (!isPlainObject(snapshot.plan)) errors.push({ path: 'plan', message: 'must be null or a plan object' })
    else if (!Array.isArray(snapshot.plan.steps)) errors.push({ path: 'plan.steps', message: 'must be an array' })
    else snapshot.plan.steps.forEach((step, index) => checkEnumField(step?.state, PLAN_STEP_STATES, `plan.steps[${index}].state`, errors))
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors: errors.slice(0, 50) }
}

// ---- Session team contracts (schema v3) ---------------------------------

export const DRAFT_DIGEST_VERSION = 1
export const SESSION_DRAFT_ACTIONS = Object.freeze(['get', 'prepare'])
export const TEAM_ACTIONS = Object.freeze(['team.policy.get', 'team.scale', 'team.retire'])
export const START_STATES = Object.freeze(['reserved', 'project_created', 'authorized', 'starting', 'completed', 'failed', 'uncertain'])
export const START_STAGES = Object.freeze(['reserve', 'project', 'authorize', 'settings', 'captain', 'settle'])

const SESSION_DRAFT_KEYS = ['name', 'goal', 'requirement', 'initialTasks', 'models', 'roleSkills', 'team', 'capabilities', 'notes']
const SESSION_ROUTE_KEYS = ['provider', 'model', 'reasoningEffort']
const SESSION_IDENTITY_KEYS = ['actor', 'role', 'memberId', 'sessionId', 'userApproved', 'approved', 'authorization', 'principal']
const SESSION_TEAM_ROLES = ['captain', 'engineer', 'reviewer', 'critic']

function sessionRejectUnknown(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new LedgerError('UNSUPPORTED_FIELD', `${label} contains unsupported field ${key}`)
  }
}

function sessionText(value, label, maximum) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maximum) {
    throw new LedgerError('DRAFT_INVALID', `${label} must be a non-empty string of at most ${maximum} characters`)
  }
  return value
}

function sessionRoute(route, label) {
  if (!isPlainObject(route)) throw new LedgerError('DRAFT_INVALID', `${label} must be an object`)
  sessionRejectUnknown(route, SESSION_ROUTE_KEYS, label)
  sessionText(route.provider, `${label}.provider`, 200)
  sessionText(route.model, `${label}.model`, 200)
  const reasoningEffort = route.reasoningEffort === undefined || route.reasoningEffort === null
    ? null
    : sessionText(route.reasoningEffort, `${label}.reasoningEffort`, 40)
  return { provider: route.provider, model: route.model, reasoningEffort }
}

function sessionInteger(value, label, minimum, maximum) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new LedgerError('DRAFT_INVALID', `${label} must be ${minimum}..${maximum}`)
  }
  return value
}

export function validateSessionDraftInput(input) {
  if (!isPlainObject(input)) throw new LedgerError('DRAFT_INVALID', 'draft must be an object')
  sessionRejectUnknown(input, SESSION_DRAFT_KEYS, 'draft')
  for (const key of SESSION_IDENTITY_KEYS) {
    if (Object.hasOwn(input, key)) throw new LedgerError('UNSUPPORTED_FIELD', `draft cannot carry ${key}`)
  }
  const name = input.name === undefined ? null : sessionText(input.name, 'draft.name', 200)
  const goal = input.goal === undefined ? null : sessionText(input.goal, 'draft.goal', 100_000)
  let requirement = null
  if (input.requirement !== undefined && input.requirement !== null) {
    if (!isPlainObject(input.requirement)) throw new LedgerError('DRAFT_INVALID', 'requirement must be an object')
    sessionRejectUnknown(input.requirement, ['title', 'sourceRefs', 'acceptanceCriteria'], 'requirement')
    let sourceRefs
    if (input.requirement.sourceRefs !== undefined) {
      sourceRefs = validateSourceRefs(input.requirement.sourceRefs, 'requirement.sourceRefs', { maxItems: 32, errorCode: 'DRAFT_INVALID' })
    }
    requirement = {
      title: sessionText(input.requirement.title, 'requirement.title', 200),
      ...(sourceRefs !== undefined ? { sourceRefs } : {}),
      acceptanceCriteria: validateAcceptanceCriteria(input.requirement.acceptanceCriteria, 'requirement.acceptanceCriteria'),
    }
  }
  const initialTasks = input.initialTasks === undefined ? [] : input.initialTasks
  if (!Array.isArray(initialTasks) || initialTasks.length > 16) throw new LedgerError('DRAFT_INVALID', 'initialTasks must be at most 16')
  const normalizedTasks = initialTasks.map((task, index) => {
    if (!isPlainObject(task)) throw new LedgerError('DRAFT_INVALID', `initialTasks[${index}] must be an object`)
    sessionRejectUnknown(task, ['title', 'kind', 'inScope', 'skills', 'acceptanceCriteria'], `initialTasks[${index}]`)
    const inScope = task.inScope === undefined ? [] : task.inScope
    if (!Array.isArray(inScope) || inScope.length > 64) throw new LedgerError('DRAFT_INVALID', 'initialTasks inScope must be bounded')
    const skills = task.skills === undefined ? undefined : validateSkillNames(task.skills, `initialTasks[${index}].skills`)
    return {
      title: sessionText(task.title, `initialTasks[${index}].title`, 200),
      kind: requireEnum(task.kind, ['implementation', 'review', 'verification', 'work'], 'task kind'),
      inScope: inScope.map(validateInScopePath),
      ...(skills !== undefined ? { skills } : {}),
      acceptanceCriteria: validateAcceptanceCriteria(task.acceptanceCriteria, `initialTasks[${index}].acceptanceCriteria`),
    }
  })
  let models = null
  if (input.models !== undefined && input.models !== null) {
    if (!isPlainObject(input.models)) throw new LedgerError('DRAFT_INVALID', 'models must be an object')
    sessionRejectUnknown(input.models, ['default', 'roles'], 'models')
    if (!isPlainObject(input.models.roles)) throw new LedgerError('DRAFT_INVALID', 'models.roles must be an object')
    sessionRejectUnknown(input.models.roles, SESSION_TEAM_ROLES, 'models.roles')
    models = {
      default: sessionRoute(input.models.default, 'models.default'),
      roles: Object.fromEntries(SESSION_TEAM_ROLES.map((role) => [role, sessionRoute(input.models.roles[role], `models.roles.${role}`)])),
    }
  }
  let team = null
  if (input.team !== undefined && input.team !== null) {
    if (!isPlainObject(input.team)) throw new LedgerError('DRAFT_INVALID', 'team must be an object')
    sessionRejectUnknown(input.team, ['mode', 'maxEngineers', 'maxReviewers', 'maxCritics', 'autoScale', 'continuousMembers'], 'team')
    if (input.team.mode !== 'adaptive') throw new LedgerError('DRAFT_INVALID', 'team.mode must be adaptive')
    team = {
      mode: 'adaptive',
      maxEngineers: sessionInteger(input.team.maxEngineers, 'team.maxEngineers', 1, 8),
      maxReviewers: sessionInteger(input.team.maxReviewers, 'team.maxReviewers', 1, 2),
      maxCritics: sessionInteger(input.team.maxCritics, 'team.maxCritics', 0, 1),
      autoScale: input.team.autoScale === true,
      continuousMembers: input.team.continuousMembers !== false,
    }
  }
  const roleSkills = input.roleSkills === undefined || input.roleSkills === null
    ? undefined
    : validateRoleSkills(input.roleSkills, 'draft.roleSkills')
  const capabilities = input.capabilities === undefined ? [] : input.capabilities
  if (!Array.isArray(capabilities) || capabilities.some((capability) => !AUTHORIZED_CAPABILITIES.includes(capability))) {
    throw new LedgerError('CAPABILITY_NOT_ALLOWED', 'capabilities must be from the authorized set')
  }
  return {
    name,
    goal,
    requirement,
    initialTasks: normalizedTasks,
    models,
    ...(roleSkills !== undefined ? { roleSkills } : {}),
    team,
    capabilities: [...new Set(capabilities)],
    notes: input.notes === undefined || input.notes === null ? null : sessionText(input.notes, 'notes', 2000),
  }
}

export function sessionDraftDigest(sessionId, workspace, draft) {
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 200) {
    throw new LedgerError('DRAFT_INVALID', 'sessionId is required')
  }
  if (typeof workspace !== 'string' || !(workspace.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(workspace))) {
    throw new LedgerError('DRAFT_INVALID', 'workspace must be absolute')
  }
  return sha256(stableStringify({ contractVersion: CONTRACT_VERSION, digestVersion: DRAFT_DIGEST_VERSION, sessionId, workspace, draft }))
}

export function validateSessionStart(input) {
  if (!isPlainObject(input)) throw new LedgerError('DRAFT_INVALID', 'start input must be an object')
  sessionRejectUnknown(input, ['contractVersion', 'sessionId', 'expectedDraftRevision', 'draftDigest', 'requestId', 'capabilities'], 'start')
  if (input.contractVersion !== CONTRACT_VERSION) throw new LedgerError('DRAFT_INVALID', 'unsupported contract version')
  const sessionId = requireId(input.sessionId, 'sessionId')
  if (!Number.isSafeInteger(input.expectedDraftRevision) || input.expectedDraftRevision < 0) {
    throw new LedgerError('DRAFT_INVALID', 'expectedDraftRevision must be non-negative')
  }
  if (typeof input.draftDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(input.draftDigest)) {
    throw new LedgerError('DRAFT_INVALID', 'draftDigest must be 64 lowercase hex')
  }
  const requestId = requireText(input.requestId, 'requestId', 80)
  if (requestId.length < 8) throw new LedgerError('DRAFT_INVALID', 'requestId must be at least 8 characters')
  if (!Array.isArray(input.capabilities)) throw new LedgerError('CAPABILITY_NOT_ALLOWED', 'capabilities must be an array')
  for (const capability of input.capabilities) {
    if (!AUTHORIZED_CAPABILITIES.includes(capability)) throw new LedgerError('CAPABILITY_NOT_ALLOWED', `capability ${capability} is not allowed`)
  }
  return {
    sessionId,
    expectedDraftRevision: input.expectedDraftRevision,
    draftDigest: input.draftDigest,
    requestId,
    capabilities: [...new Set(input.capabilities)],
  }
}

export const DEFAULT_VERIFY_TIMEOUT_MS = 120_000
export const VERIFY_COMMAND_DIGEST_VERSION = 2

function normalizeCommandPathList(list) {
  if (!Array.isArray(list) || list.length === 0) return []
  return [...new Set(list.map((p) => String(p).trim().replaceAll('\\', '/').replace(/\/+$/u, '')).filter(Boolean))].sort()
}

/**
 * Deterministic SHA-256 digest (v2) of a normalized frozen verifyCommand definition.
 * Covers all effective execution fields: id, executable, args (order-preserving),
 * cwd, required, sorted/deduped inputs & outputRoots, and effective timeoutMs.
 */
export function computeVerifyCommandDigest(command) {
  if (!isPlainObject(command)) throw new LedgerError('INVALID_INPUT', 'verifyCommand must be an object')
  const timeoutMs = Number.isSafeInteger(command.timeoutMs) && command.timeoutMs > 0
    ? command.timeoutMs
    : DEFAULT_VERIFY_TIMEOUT_MS
  const envConstraints = normalizeVerifyCommandConstraints(command.envConstraints)
  return sha256(stableStringify({
    digestVersion: VERIFY_COMMAND_DIGEST_VERSION,
    id: command.id ?? null,
    executable: command.executable ?? '',
    args: Array.isArray(command.args) ? command.args.map(String) : [],
    cwd: typeof command.cwd === 'string' && command.cwd.trim().length > 0 ? command.cwd.trim().replaceAll('\\', '/') : '.',
    required: command.required !== false,
    inputs: normalizeCommandPathList(command.inputs),
    outputRoots: normalizeCommandPathList(command.outputRoots),
    timeoutMs,
    ...(envConstraints ? { envConstraints } : {}),
  }))
}

/**
 * Deterministic non-sensitive runtime environment digest for D03 equivalence proof.
 * Never includes environment variable values or secrets.
 */
export function computeRuntimeEnvDigest({
  platform = process.platform,
  arch = process.arch,
  nodeVersion = process.version,
  cwd = '.',
  toolVersion = null,
  envConstraints = null,
} = {}) {
  const normCwd = typeof cwd === 'string' && cwd.trim().length > 0
    ? cwd.trim().replaceAll('\\', '/').replace(/\/+$/u, '') || '.'
    : '.'
  const normConstraints = normalizeVerifyCommandConstraints(envConstraints)
  return sha256(stableStringify({
    envDigestVersion: 1,
    platform: String(platform ?? ''),
    arch: String(arch ?? ''),
    nodeVersion: String(nodeVersion ?? ''),
    cwd: normCwd,
    ...(toolVersion ? { toolVersion: String(toolVersion) } : {}),
    ...(normConstraints ? { envConstraints: normConstraints } : {}),
  }))
}

/**
 * B01: Deterministic identity of the currently applicable normative set
 * (mounted whitelist skills + constitution). Execution receipts and review
 * adjudications bind this digest so a wording change invalidates prior reuse
 * until D03 proof or a fresh host execution under the current set.
 */
export function computeNormativeSetDigest(refs) {
  const list = Array.isArray(refs) ? refs : []
  const normalized = new Map()
  for (const ref of list) {
    if (!isPlainObject(ref)) continue
    if (typeof ref.kind !== 'string' || typeof ref.name !== 'string') continue
    if (typeof ref.contentDigest !== 'string' || !/^[0-9a-f]{64}$/iu.test(ref.contentDigest)) continue
    const key = `${ref.kind}:${ref.name}`
    normalized.set(key, {
      kind: ref.kind,
      name: ref.name,
      contentDigest: ref.contentDigest.toLowerCase(),
    })
  }
  const sorted = [...normalized.values()].sort((a, b) => `${a.kind}:${a.name}`.localeCompare(`${b.kind}:${b.name}`))
  return sha256(stableStringify(sorted))
}
