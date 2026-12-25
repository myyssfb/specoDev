import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { openLedger } from '../../src/core/ledger.js'
import { createControl } from '../../src/core/control.js'
import { createScheduler } from '../../src/core/scheduler.js'

export function temporaryWorkspace(prefix = 'autodev-session-') {
  return realpathSync(mkdtempSync(join(realpathSync(tmpdir()), prefix)))
}

export function createSessionFixture({ live = true } = {}) {
  const workspace = temporaryWorkspace()
  const ledger = openLedger(':memory:')
  const calls = { startMember: 0, startMemberAgent: 0, recipients: [] }
  const host = {
    resolveSessionStart: async ({ sessionId }) => ({ sessionId, workspace, agent: { id: sessionId } }),
    sessionIsLive: () => live,
    currentSessionWorkspace: () => workspace,
    async startMember(input) {
      calls.startMember += 1
      calls.recipients.push(input)
      return { sessionId: `captain-${calls.startMember}` }
    },
    async startMemberAgent(input) {
      calls.startMemberAgent += 1
      ledger.markMemberSession({ projectId: input.projectId, memberId: input.memberId, sessionId: `member-${calls.startMemberAgent}` })
      return { sessionId: `member-${calls.startMemberAgent}` }
    },
    async retireMember() { return { state: 'requested' } },
    capabilities: () => ({ memberLifecycle: 'supported', toolRestriction: 'supported' }),
    subscribe: () => () => {},
  }
  const control = createControl({ ledger, scheduler: createScheduler({ ledger, host }), acceptance: {}, host, workspaceRoot: workspace })
  return {
    workspace,
    ledger,
    host,
    calls,
    control,
    close() {
      ledger.close()
      rmSync(workspace, { recursive: true, force: true })
    },
  }
}

export function draftInput(overrides = {}) {
  return {
    name: '会话团队',
    goal: '完成一个需求',
    requirement: { title: '首个需求', acceptanceCriteria: [{ id: 'crit-1', text: '可运行', required: true }] },
    initialTasks: [{ title: '实现', kind: 'implementation', inScope: ['src/a.js'] }],
    models: {
      default: { provider: 'p', model: 'm', reasoningEffort: 'high' },
      roles: {
        captain: { provider: 'p', model: 'm', reasoningEffort: 'high' },
        engineer: { provider: 'p', model: 'm', reasoningEffort: 'high' },
        reviewer: { provider: 'p', model: 'm', reasoningEffort: 'high' },
        critic: { provider: 'p', model: 'm', reasoningEffort: 'high' },
      },
    },
    team: { mode: 'adaptive', maxEngineers: 4, maxReviewers: 1, maxCritics: 1, autoScale: true, continuousMembers: true },
    capabilities: ['dispatch', 'verification'],
    ...overrides,
  }
}
