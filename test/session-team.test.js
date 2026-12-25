import test from 'node:test'
import assert from 'node:assert/strict'

import { createSessionFixture, draftInput } from './helpers/session-team-fixture.js'

test('session prepare is draft-only; owner start uses the exact revision and digest', async () => {
  const f = createSessionFixture()
  try {
    const session = { kind: 'session', sessionId: 'session-1' }
    const draft = await f.control.recordSessionDraft(session, {
      expectedRevision: 0, requestId: 'draft-request-1', workspace: f.workspace, draft: draftInput(),
    })
    assert.equal(draft.revision, 1)
    assert.match(draft.digest, /^[0-9a-f]{64}$/)
    assert.deepEqual(draft.missing, [])
    assert.equal(f.ledger.listProjects().length, 0, 'prepare must not create a project')
    assert.equal(f.calls.startMember, 0, 'prepare must not spawn a captain')

    const started = await f.control.startSessionTeam({ kind: 'user' }, {
      contractVersion: 1,
      sessionId: 'session-1',
      expectedDraftRevision: draft.revision,
      draftDigest: draft.digest,
      requestId: 'start-request-1',
      capabilities: ['dispatch', 'verification'],
    })
    assert.equal(started.ok, true)
    assert.equal(started.operation.state, 'completed')
    assert.equal(started.operation.stage, 'settle')
    const project = f.ledger.getProject(started.operation.projectId)
    assert.equal(project.sessionId, 'session-1')
    assert.equal(project.workspaceSource, 'session_working_directory')
    assert.equal(project.state, 'running')
    assert.deepEqual(project.authorization.capabilities, ['dispatch', 'verification'])
    assert.deepEqual(project.authorization.sourceRef, { kind: 'user_command', id: 'start-request-1' })
    assert.equal(project.settings.team.mode, 'adaptive')
    assert.equal(project.settings.team.maxEngineers, 4)
    assert.equal(f.ledger.listTasks(project.id).length, 1)
    assert.equal(f.calls.startMember, 1)
    assert.equal(f.calls.recipients[0].parentSessionId, 'session-1')
    assert.equal(f.calls.recipients[0].promptPackage.tasks.length, 1)
    assert.equal(f.ledger.listTasks(project.id).length, 1, 'the handoff must not duplicate the initial task')
    assert.equal(started.view.team.projectId, project.id)
    assert.equal(started.view.team.snapshot.project.id, project.id)
    assert.equal(started.view.session.id, 'session-1')
  } finally {
    f.close()
  }
})

test('a null reasoning effort is persisted as the model default through session start', async () => {
  const f = createSessionFixture()
  try {
    const models = {
      default: { provider: 'p', model: 'm', reasoningEffort: null },
      roles: {
        captain: { provider: 'p', model: 'm' },
        engineer: { provider: 'p', model: 'm', reasoningEffort: null },
        reviewer: { provider: 'p', model: 'm', reasoningEffort: 'high' },
        critic: { provider: 'p', model: 'm' },
      },
    }
    const draft = await f.control.recordSessionDraft({ kind: 'session', sessionId: 's-null-effort' }, {
      expectedRevision: 0, requestId: 'draft-null-effort-1', workspace: f.workspace,
      draft: draftInput({ models }),
    })
    const persisted = f.ledger.getSessionDraft('s-null-effort')
    assert.equal(persisted.draft.models.default.reasoningEffort, null)
    assert.equal(persisted.draft.models.roles.engineer.reasoningEffort, null)
    assert.equal(persisted.draft.models.roles.reviewer.reasoningEffort, 'high')
    const started = await f.control.startSessionTeam({ kind: 'user' }, {
      contractVersion: 1, sessionId: 's-null-effort', expectedDraftRevision: draft.revision,
      draftDigest: draft.digest, requestId: 'start-null-effort-1', capabilities: ['dispatch'],
    })
    assert.equal(started.ok, true, JSON.stringify(started))
    const project = f.ledger.getProject(started.operation.projectId)
    assert.equal(project.settings.defaultModel.reasoningEffort, null)
    assert.equal(project.settings.roleModels.engineer.reasoningEffort, null)
    assert.equal(project.settings.roleModels.reviewer.reasoningEffort, 'high')
  } finally {
    f.close()
  }
})

test('captain handoff carries the confirmed goal, acceptance, tasks and bootstrap steps', async () => {
  const f = createSessionFixture()
  try {
    const draft = await f.control.recordSessionDraft({ kind: 'session', sessionId: 's-captain-handoff' }, {
      expectedRevision: 0, requestId: 'draft-captain-handoff', workspace: f.workspace,
      draft: draftInput({ initialTasks: [] }),
    })
    const started = await f.control.startSessionTeam({ kind: 'user' }, {
      contractVersion: 1, sessionId: 's-captain-handoff', expectedDraftRevision: draft.revision,
      draftDigest: draft.digest, requestId: 'start-captain-handoff', capabilities: ['dispatch'],
    })
    assert.equal(started.ok, true, JSON.stringify(started))
    const pkg = f.calls.recipients[0].promptPackage
    assert.equal(pkg.role, 'captain')
    assert.equal(pkg.goal, draftInput().goal)
    assert.equal(pkg.requirement.title, draftInput().requirement.title)
    assert.equal(pkg.requirement.acceptanceCriteria[0].id, draftInput().requirement.acceptanceCriteria[0].id)
    assert.equal(pkg.requirement.acceptanceCriteria[0].text, draftInput().requirement.acceptanceCriteria[0].text)
    assert.deepEqual(pkg.tasks, [], 'empty initialTasks must stay empty until the captain creates real tasks')
    assert.equal(f.ledger.listTasks(started.operation.projectId).length, 0, 'handoff must not fabricate tasks')
    assert.ok(pkg.expectedFirstActions.some((action) => action.includes('autodev_plan')))
    assert.ok(pkg.expectedFirstActions.some((action) => action.includes('autodev_task')))
  } finally {
    f.close()
  }
})

test('owner start rejects stale revision/digest/workspace drift without creating a project', async () => {
  const f = createSessionFixture()
  try {
    const first = await f.control.recordSessionDraft({ kind: 'session', sessionId: 's1' }, {
      expectedRevision: 0, requestId: 'draft-request-1', workspace: f.workspace, draft: draftInput(),
    })
    await assert.rejects(() => f.control.startSessionTeam({ kind: 'user' }, {
      contractVersion: 1, sessionId: 's1', expectedDraftRevision: 0, draftDigest: first.digest,
      requestId: 'start-stale-1', capabilities: ['dispatch'],
    }), (error) => error.code === 'DRAFT_STALE')
    await assert.rejects(() => f.control.startSessionTeam({ kind: 'user' }, {
      contractVersion: 1, sessionId: 's1', expectedDraftRevision: 1, draftDigest: 'a'.repeat(64),
      requestId: 'start-digest-1', capabilities: ['dispatch'],
    }), (error) => error.code === 'DRAFT_DIGEST_MISMATCH')
    f.host.resolveSessionStart = async ({ sessionId }) => ({
      sessionId, workspace: `${f.workspace}-other`, agent: { id: sessionId },
    })
    await assert.rejects(() => f.control.startSessionTeam({ kind: 'user' }, {
      contractVersion: 1, sessionId: 's1', expectedDraftRevision: 1, draftDigest: first.digest,
      requestId: 'start-drift-1', capabilities: ['dispatch'],
    }), (error) => error.code === 'SESSION_WORKSPACE_DRIFT')
    assert.equal(f.ledger.listProjects().length, 0)
    assert.equal(f.calls.startMember, 0)
  } finally {
    f.close()
  }
})

test('session drafts are private to their session and member sessions cannot prepare them', async () => {
  const f = createSessionFixture()
  try {
    const draft = await f.control.recordSessionDraft({ kind: 'session', sessionId: 's1' }, {
      expectedRevision: 0, requestId: 'draft-private-1', workspace: f.workspace, draft: draftInput(),
    })
    assert.equal(f.control.getSessionDraft({ kind: 'session', sessionId: 's1' }).digest, draft.digest)
    assert.throws(() => f.control.getSessionDraft({ kind: 'session', sessionId: 's2' }, { sessionId: 's1' }), (error) => error.code === 'FORBIDDEN')
    assert.throws(() => f.control.getSessionDraft({ kind: 'session', sessionId: 's2' }), (error) => error.code === 'DRAFT_NOT_FOUND')
    assert.throws(() => f.control.getSessionDraft({ kind: 'member', memberId: 'm1', sessionId: 's1' }), (error) => error.code === 'FORBIDDEN')
    await assert.rejects(() => f.control.startSessionTeam({ kind: 'session', sessionId: 's1' }, {
      contractVersion: 1, sessionId: 's1', expectedDraftRevision: 1, draftDigest: draft.digest,
      requestId: 'start-forbidden-1', capabilities: ['dispatch'],
    }), (error) => error.code === 'FORBIDDEN')
  } finally {
    f.close()
  }
})

test('the same start request is idempotent while a new request cannot create a second team', async () => {
  const f = createSessionFixture()
  try {
    const draft = await f.control.recordSessionDraft({ kind: 'session', sessionId: 's-idem' }, {
      expectedRevision: 0, requestId: 'draft-idem-1', workspace: f.workspace, draft: draftInput(),
    })
    const input = {
      contractVersion: 1, sessionId: 's-idem', expectedDraftRevision: draft.revision, draftDigest: draft.digest,
      requestId: 'start-idem-1', capabilities: ['dispatch'],
    }
    const first = await f.control.startSessionTeam({ kind: 'user' }, input)
    const replay = await f.control.startSessionTeam({ kind: 'user' }, input)
    assert.equal(replay.duplicate, true)
    assert.equal(f.ledger.listProjects().length, 1)
    await assert.rejects(() => f.control.startSessionTeam({ kind: 'user' }, { ...input, requestId: 'start-idem-2' }),
      (error) => error.code === 'SESSION_TEAM_EXISTS')
  } finally {
    f.close()
  }
})

test('a captain start failure leaves an uncertain operation and refuses blind retry', async () => {
  const f = createSessionFixture()
  try {
    const draft = await f.control.recordSessionDraft({ kind: 'session', sessionId: 's-uncertain' }, {
      expectedRevision: 0, requestId: 'draft-uncertain-1', workspace: f.workspace, draft: draftInput(),
    })
    f.host.startMember = async () => { throw new Error('activation transport unknown') }
    const input = {
      contractVersion: 1, sessionId: 's-uncertain', expectedDraftRevision: draft.revision, draftDigest: draft.digest,
      requestId: 'start-uncertain-1', capabilities: ['dispatch'],
    }
    const result = await f.control.startSessionTeam({ kind: 'user' }, input)
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'START_UNCERTAIN')
    assert.equal(f.ledger.listProjects().length, 1, 'project/authorization are retained for reconciliation')
    const projectId = f.ledger.listProjects()[0].id
    const observations = f.ledger.listMemberObservations(projectId, 'captain')
    assert.equal(observations[0].kind, 'failed')
    assert.equal(observations[0].errorCode, 'CAPTAIN_START_FAILED')
    await assert.rejects(() => f.control.startSessionTeam({ kind: 'user' }, { ...input, requestId: 'start-uncertain-2' }),
      (error) => error.code === 'SESSION_TEAM_EXISTS')
  } finally {
    f.close()
  }
})

test('draft requestId is idempotent even after a newer draft, and cannot be reused with different content', async () => {
  const f = createSessionFixture()
  try {
    const session = { kind: 'session', sessionId: 's-request-id' }
    const first = await f.control.recordSessionDraft(session, {
      expectedRevision: 0, requestId: 'draft-request-id-1', workspace: f.workspace, draft: draftInput(),
    })
    const second = await f.control.recordSessionDraft(session, {
      expectedRevision: 1, requestId: 'draft-request-id-2', workspace: f.workspace, draft: draftInput({ goal: 'newer goal' }),
    })
    assert.equal(second.revision, 2)
    const replay = await f.control.recordSessionDraft(session, {
      expectedRevision: 0, requestId: 'draft-request-id-1', workspace: f.workspace, draft: draftInput(),
    })
    assert.equal(replay.revision, 1)
    assert.equal(replay.digest, first.digest)
    assert.equal(f.ledger.getSessionDraft('s-request-id').revision, 2, 'replay must not advance or overwrite the head')
    assert.throws(() => f.control.recordSessionDraft(session, {
      expectedRevision: 2, requestId: 'draft-request-id-1', workspace: f.workspace, draft: draftInput({ goal: 'different' }),
    }), (error) => error.code === 'REQUEST_ID_REUSED')
  } finally {
    f.close()
  }
})

test('start rejects capabilities not shown in the same draft and never creates side effects', async () => {
  const f = createSessionFixture()
  try {
    const draft = await f.control.recordSessionDraft({ kind: 'session', sessionId: 's-caps' }, {
      expectedRevision: 0, requestId: 'draft-caps-1', workspace: f.workspace,
      draft: draftInput({ capabilities: ['dispatch'] }),
    })
    const base = {
      contractVersion: 1, sessionId: 's-caps', expectedDraftRevision: draft.revision, draftDigest: draft.digest,
      requestId: 'start-caps-1', capabilities: ['dispatch', 'verification'],
    }
    await assert.rejects(() => f.control.startSessionTeam({ kind: 'user' }, base), (error) => error.code === 'CAPABILITY_NOT_ALLOWED')
    await assert.rejects(() => f.control.startSessionTeam({ kind: 'user' }, { ...base, requestId: 'start-caps-2', capabilities: [] }),
      (error) => error.code === 'CAPABILITY_NOT_ALLOWED')
    assert.equal(f.ledger.listProjects().length, 0)
    assert.equal(f.calls.startMember, 0)
  } finally {
    f.close()
  }
})

test('a draft change during the host await is fenced before the final project transaction', async () => {
  const f = createSessionFixture()
  try {
    const draft = await f.control.recordSessionDraft({ kind: 'session', sessionId: 's-race' }, {
      expectedRevision: 0, requestId: 'draft-race-1', workspace: f.workspace, draft: draftInput(),
    })
    let release
    const gate = new Promise((resolve) => { release = resolve })
    f.host.resolveSessionStart = async ({ sessionId }) => {
      await gate
      return { sessionId, workspace: f.workspace, agent: { id: sessionId } }
    }
    const pending = f.control.startSessionTeam({ kind: 'user' }, {
      contractVersion: 1, sessionId: 's-race', expectedDraftRevision: draft.revision, draftDigest: draft.digest,
      requestId: 'start-race-1', capabilities: ['dispatch'],
    })
    await new Promise((resolve) => setTimeout(resolve, 5))
    await f.control.recordSessionDraft({ kind: 'session', sessionId: 's-race' }, {
      expectedRevision: draft.revision, requestId: 'draft-race-2', workspace: f.workspace,
      draft: draftInput({ goal: 'changed during await' }),
    })
    release()
    await assert.rejects(() => pending, (error) => error.code === 'DRAFT_STALE')
    assert.equal(f.ledger.listProjects().length, 0)
    assert.equal(f.calls.startMember, 0)
  } finally {
    f.close()
  }
})
