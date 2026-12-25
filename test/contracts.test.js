import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CONTRACT_VERSION,
  LedgerError,
  applySettingsPatch,
  cloneSettings,
  sha256,
  stableStringify,
  validateAction,
  validateModelRoute,
  validateSessionDraftInput,
  validateSnapshot,
} from '../src/core/contracts.js'

const validEnvelope = {
  contractVersion: 1,
  projectId: 'project-a',
  expectedRevision: 3,
  requestId: 'request-0001',
  type: 'task.add',
  payload: {
    id: 'task-1',
    requirementId: 'req-1',
    title: '实现村户列表',
    kind: 'implementation',
  },
}

function validSnapshot() {
  return {
    contractVersion: 1,
    revision: 2,
    host: {
      state: 'offline',
      version: 'unavailable',
      capabilities: { memberLifecycle: 'unverified' },
      observedAt: 1,
    },
    project: {
      id: 'project-a',
      name: '项目',
      workspace: 'C:/work/project',
      goal: '目标',
      state: 'ready',
      revision: 2,
      runId: null,
      activeRequirementId: null,
      authorization: { capabilities: [], sourceRef: null, authorizedAt: null },
      settings: cloneSettings(),
      createdAt: 1,
      updatedAt: 1,
    },
    requirements: [],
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
  }
}

test('contractVersion 1 validates the frozen action envelope and rejects identity smuggling', () => {
  assert.equal(CONTRACT_VERSION, 1)
  assert.equal(validateAction(validEnvelope).ok, true)

  const identityInPayload = structuredClone(validEnvelope)
  identityInPayload.payload.userApproved = true
  const identityResult = validateAction(identityInPayload)
  assert.equal(identityResult.ok, false)
  assert.ok(identityResult.errors.some(error => error.path === 'payload.userApproved'))

  const roleInPayload = structuredClone(validEnvelope)
  roleInPayload.payload.role = 'captain'
  assert.equal(validateAction(roleInPayload).ok, false)

  const extraEnvelopeField = { ...validEnvelope, actor: { kind: 'user' } }
  assert.equal(validateAction(extraEnvelopeField).ok, false)

  const createWithRevision = {
    ...validEnvelope,
    type: 'project.create',
    payload: { id: 'project-create', name: '项目', workspace: 'C:/work/project', goal: '目标' },
  }
  assert.equal(validateAction(createWithRevision).ok, false)
  assert.equal(validateAction({ ...createWithRevision, expectedRevision: 0 }).ok, true)

  const editWithZero = { ...validEnvelope, expectedRevision: 0 }
  assert.equal(validateAction(editWithZero).ok, false)

  const unknownType = { ...validEnvelope, type: 'project.destroy' }
  assert.equal(validateAction(unknownType).ok, false)

  const shortRequestId = { ...validEnvelope, requestId: 'short' }
  assert.equal(validateAction(shortRequestId).ok, false)

  const noPayload = { ...validEnvelope, payload: undefined }
  assert.equal(validateAction(noPayload).ok, false)

  const missingField = structuredClone(validEnvelope)
  delete missingField.payload.kind
  assert.equal(validateAction(missingField).ok, false)
})

test('settings defaults are bounded and validated before persistence', () => {
  const defaults = cloneSettings()
  const next = applySettingsPatch({ queue: { maxMessages: 10, warnMessages: 5 } }, defaults)
  assert.equal(next.queue.maxMessages, 10)
  assert.equal(next.queue.warnMessages, 5)
  assert.equal(defaults.queue.maxMessages, 1024, 'the base object is not mutated')

  assert.throws(
    () => applySettingsPatch({ queue: { warnMessages: 10, maxMessages: 5 } }, defaults),
    error => error instanceof LedgerError && error.code === 'INVALID_INPUT',
  )
  assert.throws(
    () => applySettingsPatch({ budget: { maxWallTimeMs: 1 } }, defaults),
    error => error.code === 'INVALID_INPUT',
  )
  assert.throws(
    () => applySettingsPatch({ critic: { maxRounds: 2 } }, defaults),
    error => error.code === 'INVALID_INPUT',
  )
  assert.throws(
    () => applySettingsPatch({ roleModels: { captain: { provider: '', model: 'x', reasoningEffort: 'high' } } }, defaults),
    error => error.code === 'INVALID_INPUT',
  )
  const withRoutes = applySettingsPatch({
    defaultModel: { provider: 'magpie-responses', model: 'codex/gpt-6.1-sol', reasoningEffort: 'high' },
    roleModels: { reviewer: { provider: 'magpie-responses', model: 'codex/gpt-6.1-sol', reasoningEffort: 'high' } },
  }, defaults)
  assert.equal(withRoutes.defaultModel.model, 'codex/gpt-6.1-sol')
  assert.equal(withRoutes.roleModels.reviewer.reasoningEffort, 'high')
})

test('model routes and session drafts accept an omitted reasoning effort as the model default', () => {
  const omitted = validateModelRoute({ provider: 'p', model: 'm' }, 'route')
  assert.deepEqual(omitted, { provider: 'p', model: 'm', reasoningEffort: null })
  const explicitNull = validateModelRoute({ provider: 'p', model: 'm', reasoningEffort: null }, 'route')
  assert.equal(explicitNull.reasoningEffort, null)
  assert.throws(() => validateModelRoute({ provider: 'p', model: 'm', reasoningEffort: '' }, 'route'),
    (error) => error.code === 'INVALID_INPUT')
  const draft = validateSessionDraftInput({
    models: {
      default: { provider: 'p', model: 'm' },
      roles: {
        captain: { provider: 'p', model: 'm', reasoningEffort: null },
        engineer: { provider: 'p', model: 'm' },
        reviewer: { provider: 'p', model: 'm', reasoningEffort: 'high' },
        critic: { provider: 'p', model: 'm' },
      },
    },
  })
  assert.equal(draft.models.default.reasoningEffort, null)
  assert.equal(draft.models.roles.engineer.reasoningEffort, null)
  assert.equal(draft.models.roles.reviewer.reasoningEffort, 'high')
})

test('snapshot validation catches shape drift and invalid states', () => {
  const snapshot = validSnapshot()
  assert.equal(validateSnapshot(snapshot).ok, true)

  const badState = structuredClone(snapshot)
  badState.tasks.push({ id: 't1', kind: 'implementation', state: 'running-now' })
  const badStateResult = validateSnapshot(badState)
  assert.equal(badStateResult.ok, false)
  assert.ok(badStateResult.errors.some(error => error.path.startsWith('tasks[0].state')))

  const missingPlan = structuredClone(snapshot)
  delete missingPlan.plan
  assert.equal(validateSnapshot(missingPlan).ok, false)

  const badPlanStep = structuredClone(snapshot)
  badPlanStep.plan = { steps: [{ id: 's1', state: 'executing' }] }
  assert.equal(validateSnapshot(badPlanStep).ok, false)

  const badHost = structuredClone(snapshot)
  badHost.host.capabilities.memberLifecycle = 'maybe'
  assert.equal(validateSnapshot(badHost).ok, false)

  const badMessage = structuredClone(snapshot)
  badMessage.messages.push({ id: 'm1', type: 'guidance', state: 'running' })
  assert.equal(validateSnapshot(badMessage).ok, false)
})

test('stable serialization gives a deterministic digest independent of key order', () => {
  const left = { b: 2, a: [1, { d: 4, c: 3 }] }
  const right = { a: [1, { c: 3, d: 4 }], b: 2 }
  assert.equal(stableStringify(left), stableStringify(right))
  assert.equal(sha256(left), sha256(right))
  assert.match(sha256(left), /^[0-9a-f]{64}$/)
})
