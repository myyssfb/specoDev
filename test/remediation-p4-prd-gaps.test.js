import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createAcceptance } from '../src/core/acceptance.js'
import { freezeExecution } from '../src/core/execution.js'
import { openLedger } from '../src/core/ledger.js'
import { createScheduler } from '../src/core/scheduler.js'
import {
  inspectResumeWorkspace,
  reviewWorkspace,
} from '../hosts/antigravity/server/resume-workspace.js'

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))

function tempDir(prefix = 'specodev-p4-gaps-') {
  const root = mkdtempSync(join(tmpdir(), prefix))
  return {
    root,
    cleanup() {
      try { rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }) } catch { /* ignore */ }
    },
  }
}

test('S02-02 + S03-02 + S03-01: pending business decisions gate only dependent tasks, decision answers bind affected entries, uncovered/formal-excluded criteria are projected honestly', () => {
  const fixture = tempDir()
  const ledger = openLedger(':memory:')
  try {
    let project = ledger.createProject({ id: 'p-dec', name: 'Decision Project', workspace: fixture.root, goal: 'clarify rounding and unit contract' })
    project = ledger.startProject(project.id, project.revision)
    const rev = () => ledger.getProject('p-dec').revision

    // S03-01: formal exclusion requires exclusionReason + decisionBasis on requirement criteria.
    assert.throws(
      () => ledger.addRequirement({
        projectId: 'p-dec', expectedRevision: rev(), id: 'req-bad',
        title: 'bad exclusion',
        acceptanceCriteria: [{ id: 'ac-x', text: 'excluded without basis', required: false }],
      }),
      (err) => err?.code === 'INVALID_INPUT' && /exclusionReason|decisionBasis/u.test(err.message),
    )

    ledger.addRequirement({
      projectId: 'p-dec', expectedRevision: rev(), id: 'req-dec',
      title: '金额结算与页面布局',
      acceptanceCriteria: [
        { id: 'ac-round', text: '金额按确认的舍入规则呈现', commandIds: ['unit'] },
        { id: 'ac-layout', text: '不依赖舍入规则的布局保持稳定', commandIds: ['unit'] },
        { id: 'ac-ex', text: '本轮不纳入的导出样式', required: false, exclusionReason: '不在本需求范围内', decisionBasis: '产品负责人确认 v1 不包含导出样式' },
      ],
    })

    // Plan owns pending business decisions; task may reference them.
    let plan = ledger.upsertPlan({
      projectId: 'p-dec', expectedRevision: rev(), id: 'plan-dec', requirementId: 'req-dec',
      goal: '解决舍入规则与金额单位契约歧义',
      steps: [{ id: 's1', text: '实现金额舍入' }, { id: 's2', text: '实现独立布局' }],
      decisions: [{
        id: 'dec-round',
        question: '金额舍入规则（四舍五入 vs 银行家舍入）与前后端 amount-unit 枚举契约',
        status: 'pending',
      }],
    }).plan
    assert.equal(plan.decisions[0].status, 'pending')

    // Unknown decisionRef rejected.
    assert.throws(
      () => ledger.addTask({
        projectId: 'p-dec', expectedRevision: rev(), id: 't-unknown', requirementId: 'req-dec',
        title: 'bad ref', kind: 'implementation', decisionRefs: ['dec-missing'],
      }),
      (err) => err?.code === 'INVALID_INPUT' && /unknown decision/u.test(err.message),
    )

    ledger.addTask({
      projectId: 'p-dec', expectedRevision: rev(), id: 't-round', requirementId: 'req-dec',
      title: '实现金额舍入', kind: 'implementation', decisionRefs: ['dec-round'],
      inScope: ['src/round.js'], acceptanceCriteria: [{ id: 'ac-round', text: '舍入正确', commandIds: ['unit'] }],
      verifyCommands: [{ id: 'unit', executable: process.execPath, args: ['-e', '0'] }],
    })
    ledger.addTask({
      projectId: 'p-dec', expectedRevision: rev(), id: 't-layout', requirementId: 'req-dec',
      title: '实现独立页面布局', kind: 'implementation',
      inScope: ['src/layout.js'], acceptanceCriteria: [{ id: 'ac-layout', text: '布局稳定', commandIds: ['unit'] }],
      verifyCommands: [{ id: 'unit', executable: process.execPath, args: ['-e', '0'] }],
    })

    ledger.upsertMember({ projectId: 'p-dec', expectedRevision: rev(), id: 'eng-a', role: 'engineer', activity: 'idle' })
    ledger.upsertMember({ projectId: 'p-dec', expectedRevision: rev(), id: 'eng-b', role: 'engineer', activity: 'idle' })

    // Independent task proceeds immediately (parallel work not blocked by unrelated business decision).
    const layoutStarted = ledger.startTask({ projectId: 'p-dec', expectedRevision: rev(), taskId: 't-layout', memberId: 'eng-a' })
    assert.equal(layoutStarted.task.state, 'running')

    // Dependent task is blocked with decision ids, question, and affected tasks.
    assert.throws(
      () => ledger.startTask({ projectId: 'p-dec', expectedRevision: rev(), taskId: 't-round', memberId: 'eng-b' }),
      (err) => {
        assert.equal(err.code, 'DECISION_PENDING')
        assert.ok(err.blocker?.decisionIds?.includes('dec-round'), JSON.stringify(err.blocker))
        assert.ok(err.blocker?.questions?.[0]?.includes('舍入'))
        assert.ok(err.blocker?.affectedTaskIds?.includes('t-round'), JSON.stringify(err.blocker))
        assert.ok(err.blocker?.recoveryCondition)
        return true
      },
    )

    // A decided decision without answer or basis is rejected.
    assert.throws(
      () => ledger.upsertPlan({
        projectId: 'p-dec', expectedRevision: rev(), id: 'plan-dec', requirementId: 'req-dec',
        goal: 'resolve', steps: [{ id: 's1', text: 'x' }],
        decisions: [{ id: 'dec-round', question: 'q', status: 'decided', answer: 'ans', decidedBy: 'user' }],
      }),
      (err) => err?.code === 'INVALID_INPUT',
    )

    // Answer recorded with actor/decidedBy/basis; affectedTaskIds auto-bound to referencing task.
    plan = ledger.upsertPlan({
      projectId: 'p-dec', expectedRevision: rev(), id: 'plan-dec', requirementId: 'req-dec',
      goal: 'resolve rounding + shared contract',
      steps: [{ id: 's1', text: '实现金额舍入', taskIds: ['t-round'] }, { id: 's2', text: '实现独立布局', taskIds: ['t-layout'] }],
      decidedBy: 'user',
      decisions: [{
        id: 'dec-round',
        question: '金额舍入规则（四舍五入 vs 银行家舍入）与前后端 amount-unit 枚举契约',
        status: 'decided',
        answer: '统一四舍五入到分；共享契约 amount-unit v1 = { CNY, USD }，错误样例：未知单位返回 400 INVALID_UNIT',
        decisionBasis: '产品负责人与前后端确认 2026-12-23',
      }],
    }).plan
    const d = plan.decisions[0]
    assert.equal(d.status, 'decided')
    assert.equal(d.decidedBy, 'user')
    assert.match(d.answer, /四舍五入到分/u)
    assert.match(d.answer, /amount-unit v1/u)
    assert.ok(d.affectedTaskIds.includes('t-round'))
    assert.equal(typeof d.decidedAt, 'number')

    // Dropping a decision still referenced by an existing task is rejected.
    assert.throws(
      () => ledger.upsertPlan({
        projectId: 'p-dec', expectedRevision: rev(), id: 'plan-dec', requirementId: 'req-dec',
        goal: 'drop decision', steps: [{ id: 's1', text: 'x' }], decisions: [],
      }),
      (err) => err?.code === 'INVALID_INPUT' && /cannot remove decision/u.test(err.message),
    )

    // Now the dependent task can run in parallel while t-layout is still running.
    const roundStarted = ledger.startTask({ projectId: 'p-dec', expectedRevision: rev(), taskId: 't-round', memberId: 'eng-b' })
    assert.equal(roundStarted.task.state, 'running')
    assert.equal(ledger.getTask('p-dec', 't-layout').state, 'running')

    // S03-01: uncovered required criterion and formal exclusion in requirement total view.
    ledger.createProject({ id: 'p-gap', name: 'Gap Project', workspace: fixture.root, goal: 'criterion cover gap' })
    ledger.startProject('p-gap', ledger.getProject('p-gap').revision)
    const gapRev = () => ledger.getProject('p-gap').revision
    ledger.addRequirement({
      projectId: 'p-gap', expectedRevision: gapRev(), id: 'req-gap',
      title: '缺口与正式排除需求',
      acceptanceCriteria: [
        { id: 'ac-1', text: '已建任务覆盖条目', commandIds: ['unit'] },
        { id: 'ac-gap', text: '尚未建任务的必要条目', commandIds: ['gap-check'] },
        { id: 'ac-ex', text: '正式排除条目', required: false, exclusionReason: '用户确认本轮不做', decisionBasis: '需求评审记录 R-12' },
      ],
    })
    ledger.addTask({
      projectId: 'p-gap', expectedRevision: gapRev(), id: 't-req-gap', requirementId: 'req-gap',
      title: '覆盖 ac-1', kind: 'implementation',
      acceptanceCriteria: [{ id: 'ac-1', text: 'ok', commandIds: ['unit'] }],
      verifyCommands: [{ id: 'unit', executable: process.execPath, args: ['-e', '0'] }],
    })
    ledger.upsertMember({ projectId: 'p-gap', expectedRevision: gapRev(), id: 'eng-gap', role: 'engineer', activity: 'idle' })
    const gapStart = ledger.startTask({ projectId: 'p-gap', expectedRevision: gapRev(), taskId: 't-req-gap', memberId: 'eng-gap' })
    ledger.finishTask({
      projectId: 'p-gap', expectedRevision: gapRev(), taskId: 't-req-gap',
      attemptId: gapStart.attempt.id, memberId: 'eng-gap', status: 'completed',
    })
    const snapshot = ledger.recordSnapshot({
      projectId: 'p-gap', expectedRevision: gapRev(), requirementId: 'req-gap', id: 'snap-gap',
      repositoryRoot: fixture.root, headCommit: null, baseCommit: null,
      treeDigest: 'a'.repeat(64), dirtyDigest: 'b'.repeat(64),
    }).snapshot
    const acceptance = createAcceptance({ ledger, evidenceStore: { isTrusted: () => false, get: () => null } })
    const view = acceptance.projectRequirementAcceptance('p-gap', 'req-gap')
    assert.equal(view.criteriaById['ac-ex'].status, 'excluded')
    assert.equal(view.criteriaById['ac-ex'].excluded, true)
    assert.equal(view.criteriaById['ac-ex'].exclusionReason, '用户确认本轮不做')
    assert.equal(view.criteriaById['ac-ex'].decisionBasis, '需求评审记录 R-12')
    assert.equal(view.criteriaById['ac-1'].uncovered, false)
    assert.ok(view.criteriaById['ac-1'].coveringTaskIds.includes('t-req-gap'))
    assert.equal(view.criteriaById['ac-gap'].uncovered, true)
    assert.deepEqual(view.criteriaById['ac-gap'].coveringTaskIds, [])
    assert.equal(view.criteriaById['ac-gap'].blockerReason, 'NO_COVERING_TASK')
    assert.throws(
      () => acceptance.assertRequirementAccepted('p-gap', 'req-gap', snapshot.id),
      (err) => err?.code === 'ACCEPTANCE_BLOCKED' && /ac-gap/u.test(err.message) && /covering task/u.test(err.message),
    )
  } finally {
    ledger.close()
    fixture.cleanup()
  }
})

test('S05-03 + S05-05 + S06-02: resource conflicts reveal occupant/recovery, missing command gap listed before dispatch, handoff with unreadable evidence is blocked until readable', async () => {
  const fixture = tempDir()
  const ledger = openLedger(':memory:')
  try {
    let project = ledger.createProject({ id: 'p-res', name: 'Resource Project', workspace: fixture.root, goal: 'occupant and handoff truth' })
    project = ledger.startProject(project.id, project.revision)
    const rev = () => ledger.getProject('p-res').revision

    ledger.addRequirement({
      projectId: 'p-res', expectedRevision: rev(), id: 'req-res', title: '共享资源与命令',
      acceptanceCriteria: [{ id: 'ac-e2e', text: 'E2E 检查', commandIds: ['e2e'] }],
    })
    ledger.addTask({
      projectId: 'p-res', expectedRevision: rev(), id: 't-holder', requirementId: 'req-res', title: '占用模拟器与共享文件',
      kind: 'implementation', inScope: ['src/shared.js'], resources: ['simulator:ios-17'],
      acceptanceCriteria: [{ id: 'ac-holder', text: 'holder', commandIds: [] }],
    })
    ledger.addTask({
      projectId: 'p-res', expectedRevision: rev(), id: 't-rival', requirementId: 'req-res', title: '竞争模拟器',
      kind: 'implementation', inScope: ['src/other.js'], resources: ['simulator:ios-17'],
      acceptanceCriteria: [{ id: 'ac-rival', text: 'rival', commandIds: [] }],
    })
    ledger.addTask({
      projectId: 'p-res', expectedRevision: rev(), id: 't-file', requirementId: 'req-res', title: '竞争同一文件',
      kind: 'implementation', inScope: ['src/shared.js'],
      acceptanceCriteria: [{ id: 'ac-file', text: 'file', commandIds: [] }],
    })
    ledger.upsertMember({ projectId: 'p-res', expectedRevision: rev(), id: 'eng-h', role: 'engineer', activity: 'idle' })
    ledger.upsertMember({ projectId: 'p-res', expectedRevision: rev(), id: 'eng-r', role: 'engineer', activity: 'idle' })
    ledger.upsertMember({ projectId: 'p-res', expectedRevision: rev(), id: 'eng-f', role: 'engineer', activity: 'idle' })

    const started = ledger.startTask({ projectId: 'p-res', expectedRevision: rev(), taskId: 't-holder', memberId: 'eng-h' })

    assert.throws(
      () => ledger.startTask({ projectId: 'p-res', expectedRevision: rev(), taskId: 't-rival', memberId: 'eng-r' }),
      (err) => {
        assert.equal(err.code, 'RESOURCE_BUSY')
        assert.equal(err.blocker?.occupant?.taskId, 't-holder')
        assert.equal(err.blocker?.occupant?.attemptId, started.attempt.id)
        assert.equal(err.blocker?.occupant?.memberId, 'eng-h')
        assert.equal(err.blocker?.occupant?.attemptState, 'active')
        assert.equal(err.blocker?.occupant?.taskState, 'running')
        assert.ok(err.blocker?.recoveryCondition)
        return true
      },
    )
    assert.throws(
      () => ledger.startTask({ projectId: 'p-res', expectedRevision: rev(), taskId: 't-file', memberId: 'eng-f' }),
      (err) => {
        assert.equal(err.code, 'FILE_BUSY')
        assert.equal(err.blocker?.occupant?.taskId, 't-holder')
        assert.ok(err.blocker?.occupant?.attemptId)
        assert.ok(err.blocker?.recoveryCondition)
        return true
      },
    )

    // S05-05: missing command on the only covering task is reported before dispatch.
    ledger.createProject({ id: 'p-cmd', name: 'Cmd Project', workspace: fixture.root, goal: 'missing command gap' })
    let cmdProject = ledger.startProject('p-cmd', ledger.getProject('p-cmd').revision)
    const cmdRev = () => ledger.getProject('p-cmd').revision
    ledger.addRequirement({
      projectId: 'p-cmd', expectedRevision: cmdRev(), id: 'req-cmd', title: '缺命令需求',
      acceptanceCriteria: [{ id: 'ac-e2e', text: 'E2E 检查', commandIds: ['e2e'] }],
    })
    ledger.addTask({
      projectId: 'p-cmd', expectedRevision: cmdRev(), id: 't-impl-cmd', requirementId: 'req-cmd', title: '实现但缺 e2e 声明',
      kind: 'implementation', acceptanceCriteria: [{ id: 'ac-e2e', text: 'e2e', commandIds: ['e2e'] }],
      verifyCommands: [{ id: 'unit', executable: process.execPath, args: ['-e', '0'] }],
    })
    ledger.upsertMember({ projectId: 'p-cmd', expectedRevision: cmdRev(), id: 'eng-cmd', role: 'engineer', activity: 'idle' })
    const scheduler = createScheduler({
      ledger,
      host: {
        hasPersistentBinding: () => false,
        startMember: async () => ({ pending: true, launch: { kind: 'member' } }),
      },
      requireToolGuard: false,
    })
    await assert.rejects(
      () => scheduler.dispatchTask({ projectId: 'p-cmd', taskId: 't-impl-cmd', memberId: 'eng-cmd' }),
      (err) => err?.code === 'VERIFICATION_MISSING' && /e2e/u.test(err.message) && /ac-e2e/u.test(err.message),
    )
    const tickBlocked = await scheduler.tick({ projectId: 'p-cmd' })
    assert.ok(
      tickBlocked.blocked.some((b) => b.code === 'VERIFICATION_MISSING' && /e2e/u.test(b.message)),
      JSON.stringify(tickBlocked),
    )
    // Add a verification task declaring the command: the pre-dispatch gap closes and dispatch works.
    ledger.addTask({
      projectId: 'p-cmd', expectedRevision: cmdRev(), id: 't-ver-cmd', requirementId: 'req-cmd', title: '承接 e2e 命令的验证任务',
      kind: 'verification', verifyCommands: [{ id: 'e2e', executable: process.execPath, args: ['-e', '0'] }],
    })
    const dispatched = await scheduler.dispatchTask({ projectId: 'p-cmd', taskId: 't-impl-cmd', memberId: 'eng-cmd' })
    assert.equal(dispatched.taskId, 't-impl-cmd')

    // S06-02: handoff referencing missing/untrusted evidence is blocked, not marked received.
    ledger.createProject({ id: 'p-ho', name: 'Handoff Project', workspace: fixture.root, goal: 'handoff evidence readability' })
    ledger.startProject('p-ho', ledger.getProject('p-ho').revision)
    const hoRev = () => ledger.getProject('p-ho').revision
    ledger.addRequirement({ projectId: 'p-ho', expectedRevision: hoRev(), id: 'req-ho', title: 'handoff requirement' })
    ledger.addTask({
      projectId: 'p-ho', expectedRevision: hoRev(), id: 't-ho', requirementId: 'req-ho', title: 'handoff target',
      kind: 'implementation', acceptanceCriteria: [{ id: 'ac-ho', text: 'ok', commandIds: [] }],
    })
    ledger.upsertMember({ projectId: 'p-ho', expectedRevision: hoRev(), id: 'eng-ho', role: 'engineer', activity: 'idle' })
    const hoStart = ledger.startTask({ projectId: 'p-ho', expectedRevision: hoRev(), taskId: 't-ho', memberId: 'eng-ho' })
    const h1 = ledger.createHandoff({
      projectId: 'p-ho', expectedRevision: hoRev(), kind: 'captain_assignment', toTaskId: 't-ho', toAttemptId: hoStart.attempt.id,
      package: { goal: 'handoff with missing evidence', verificationEvidenceIds: ['ev-missing-1'] },
    }).handoff
    assert.equal(h1.state, 'sent')
    const receiveBlocked = ledger.receiveHandoff({
      projectId: 'p-ho', expectedRevision: hoRev(), handoffId: h1.id, attemptId: hoStart.attempt.id,
    })
    assert.equal(receiveBlocked.blocked, true)
    assert.match(receiveBlocked.blockedReason, /EVIDENCE_UNREADABLE/u)
    assert.match(receiveBlocked.blockedReason, /ev-missing-1/u)
    assert.equal(receiveBlocked.handoff.state, 'sent')
    assert.match(receiveBlocked.handoff.blockedReason, /ev-missing-1/u)
    assert.throws(
      () => ledger.handleHandoff({ projectId: 'p-ho', expectedRevision: hoRev(), handoffId: h1.id, attemptId: hoStart.attempt.id }),
      (err) => err?.code === 'INVALID_STATE',
    )

    // Once evidence is readable/trusted, a fresh handoff receives and handles cleanly.
    ledger.recordEvidence({
      projectId: 'p-ho', expectedRevision: hoRev(),
      evidence: {
        id: 'ev-good-ho', taskId: 't-ho', attemptId: hoStart.attempt.id, sessionId: null,
        snapshotId: 'snap-ho', kind: 'command', source: 'host_tool', commandId: 'unit',
        commandDigest: 'c'.repeat(64), envDigest: 'd'.repeat(64), inputsDigest: 'e'.repeat(64),
        specVersion: 1, startedAt: 1, endedAt: 2, exitCode: 0, artifactRefs: [], contentDigest: 'f'.repeat(64),
        status: 'passed', trustState: 'sealed_verified',
      },
    })
    const h2 = ledger.createHandoff({
      projectId: 'p-ho', expectedRevision: hoRev(), kind: 'captain_assignment', toTaskId: 't-ho', toAttemptId: hoStart.attempt.id,
      package: { goal: 'handoff with readable evidence', verificationEvidenceIds: ['ev-good-ho'] },
    }).handoff
    const received2 = ledger.receiveHandoff({ projectId: 'p-ho', expectedRevision: hoRev(), handoffId: h2.id, attemptId: hoStart.attempt.id })
    assert.equal(received2.blocked, false)
    assert.equal(received2.handoff.state, 'received')
    assert.equal(received2.handoff.blockedReason, null)
    assert.equal(typeof received2.handoff.receivedAt, 'number')
    const handled2 = ledger.handleHandoff({ projectId: 'p-ho', expectedRevision: hoRev(), handoffId: h2.id, attemptId: hoStart.attempt.id })
    assert.equal(handled2.handoff.state, 'handled')
    assert.equal(typeof handled2.handoff.handledAt, 'number')
  } finally {
    ledger.close()
    fixture.cleanup()
  }
})

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Resume Test', '-c', 'user.email=resume@example.invalid', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function gitMetaBytes(workspace) {
  const gitDir = join(workspace, '.git')
  const out = {}
  for (const name of ['index', 'config', 'HEAD', 'packed-refs']) {
    try { out[name] = readFileSync(join(gitDir, name)).toString('base64') } catch { /* optional */ }
  }
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) walk(abs)
      else if (entry.isFile()) out[`refs/${relative(gitDir, abs).replaceAll('\\', '/')}`] = readFileSync(abs).toString('base64')
    }
  }
  walk(join(gitDir, 'refs'))
  return out
}

test('S10-07 + S10-08 + S10-09 + E3-5: resume inspection marks non-Git/ignored coverage gaps, preserves Git index/config/refs bytes, and invalidates confirmation when plan revision changes', async () => {
  const fixture = tempDir()
  try {
    // Non-Git directory: explicit uncovered notice rather than silent equivalence.
    const plainDir = join(fixture.root, 'plain')
    mkdirSync(plainDir, { recursive: true })
    writeFileSync(join(plainDir, 'notes.txt'), 'local only\n', 'utf8')
    const plain = await inspectResumeWorkspace(plainDir)
    assert.equal(plain.kind, 'plain')
    assert.equal(plain.covered, false)
    assert.ok(plain.uncovered.includes('non_git_directory'))
    assert.match(plain.coverageNotice, /非 Git 目录/u)

    // Git workspace: byte-level read-only proof across index/config/HEAD/refs.
    const workspace = join(fixture.root, 'repo')
    mkdirSync(join(workspace, 'src'), { recursive: true })
    writeFileSync(join(workspace, '.gitignore'), 'ignored.log\n', 'utf8')
    writeFileSync(join(workspace, 'src', 'a.js'), 'export const a = 1\n', 'utf8')
    writeFileSync(join(workspace, 'ignored.log'), 'ignored content\n', 'utf8')
    git(workspace, 'init', '-b', 'main')
    git(workspace, 'add', '.gitignore', 'src/a.js')
    git(workspace, 'commit', '-m', 'init')
    // Preserve staged, unstaged, ignored, and untracked user work.
    writeFileSync(join(workspace, 'src', 'a.js'), 'export const a = 2\n', 'utf8')
    writeFileSync(join(workspace, 'staged.txt'), 'staged\n', 'utf8')
    git(workspace, 'add', 'staged.txt')
    writeFileSync(join(workspace, 'untracked.txt'), 'untracked\n', 'utf8')
    writeFileSync(join(workspace, 'ignored.log'), 'changed ignored content\n', 'utf8')

    const before = gitMetaBytes(workspace)
    const first = await inspectResumeWorkspace(workspace)
    const after = gitMetaBytes(workspace)
    assert.deepEqual(after, before, 'resume inspection must not mutate Git index, config, HEAD, or refs')
    assert.equal(first.kind, 'git')
    assert.equal(first.covered, true)
    assert.equal(first.coverage.ignoredFiles, false)
    assert.match(first.coverageNotice, /忽略文件/u)
    assert.equal(first.count, 3, 'modified tracked + staged + untracked are counted; ignored file excluded')

    const second = await inspectResumeWorkspace(workspace)
    assert.equal(second.digest, first.digest)
    assert.deepEqual(gitMetaBytes(workspace), before)

    const project = { id: 'p-resume', sessionId: 'session-1', revision: 4, workspace }
    const canonicalWs = resolve(workspace).replaceAll('\\', '/').replace(/\/+$/u, '')
    const previous = { ...first, workspace: canonicalWs, planRevision: 1 }

    // Same workspace, branch, HEAD and planRevision => no review needed.
    assert.equal(reviewWorkspace(project, previous, second, null, { planRevision: 1 }), null)

    // Plan revision changed while stopped => review required with explicit stale-plan notice.
    const planChanged = reviewWorkspace(project, previous, second, null, { planRevision: 2 })
    assert.ok(planChanged)
    assert.equal(planChanged.planChanged, true)
    assert.equal(planChanged.previousPlanRevision, 1)
    assert.equal(planChanged.planRevision, 2)
    assert.match(planChanged.planStaleNotice, /计划/u)
    assert.match(planChanged.coverageNotice, /忽略文件/u)
    assert.equal(reviewWorkspace(project, previous, second, planChanged.digest, { planRevision: 2 }), null)
    // Confirmation captured under plan revision 2 must be stale under plan revision 3.
    const staleConfirm = reviewWorkspace(project, previous, second, planChanged.digest, { planRevision: 3 })
    assert.ok(staleConfirm)
    assert.equal(staleConfirm.planChanged, true)
    assert.notEqual(staleConfirm.digest, planChanged.digest)

    // Cross-workspace confirmation remains rejected (F15) even with same content digest.
    const otherWs = join(fixture.root, 'other-repo')
    mkdirSync(otherWs, { recursive: true })
    const otherProject = { ...project, workspace: otherWs }
    const otherReview = reviewWorkspace(otherProject, previous, second, planChanged.digest, { planRevision: 2 })
    assert.ok(otherReview)
    assert.notEqual(otherReview.digest, planChanged.digest)
  } finally {
    fixture.cleanup()
  }
})

test('S07-03: outputRoots build artifacts do not invalidate identical source inputs, while concurrent source changes MUST invalidate the frozen snapshot', () => {
  const fixture = tempDir()
  try {
    mkdirSync(join(fixture.root, 'src'), { recursive: true })
    mkdirSync(join(fixture.root, 'dist', 'nested'), { recursive: true })
    writeFileSync(join(fixture.root, 'src', 'a.js'), 'export const a = 1\n', 'utf8')
    writeFileSync(join(fixture.root, 'dist', 'bundle.js'), 'build-v1\n', 'utf8')
    writeFileSync(join(fixture.root, 'dist', 'nested', 'chunk.js'), 'chunk-v1\n', 'utf8')
    const tasks = [{
      id: 't-build', inScope: ['src/a.js'],
      verifyCommands: [{ id: 'build', executable: process.execPath, args: ['-e', '0'], outputRoots: ['dist'] }],
    }]
    const first = freezeExecution(fixture.root, tasks)
    // Build outputs under outputRoots change repeatedly -> frozen source digest stays identical.
    writeFileSync(join(fixture.root, 'dist', 'bundle.js'), 'build-v2\n', 'utf8')
    writeFileSync(join(fixture.root, 'dist', 'nested', 'chunk.js'), 'chunk-v2\n', 'utf8')
    const afterBuild = freezeExecution(fixture.root, tasks)
    assert.equal(afterBuild.digest, first.digest, 'normal build outputs must not spuriously invalidate same source')
    // Source change under src/ MUST invalidate the frozen inputs.
    writeFileSync(join(fixture.root, 'src', 'a.js'), 'export const a = 2\n', 'utf8')
    const afterSource = freezeExecution(fixture.root, tasks)
    assert.notEqual(afterSource.digest, first.digest, 'changed source input must invalidate snapshot')
    // Further build output churn keeps the new source digest stable.
    writeFileSync(join(fixture.root, 'dist', 'bundle.js'), 'build-v3\n', 'utf8')
    assert.equal(freezeExecution(fixture.root, tasks).digest, afterSource.digest)
    // outputRoots overlapping protected inScope source is rejected.
    assert.throws(
      () => freezeExecution(fixture.root, [{
        id: 't-bad', inScope: ['src/a.js'],
        verifyCommands: [{ id: 'bad', executable: process.execPath, args: ['-e', '0'], outputRoots: ['src'] }],
      }]),
      (err) => err?.code === 'OUTPUT_OVERLAPS_INPUT',
    )
  } finally {
    fixture.cleanup()
  }
})
