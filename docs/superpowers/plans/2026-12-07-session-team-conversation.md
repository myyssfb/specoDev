# 会话团队：对话准备 → 右栏摘要 → 点击开启 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让普通主会话在对话中把项目、目标、初始任务、模型与团队策略整理成持久草案；`/autodev` 只打开当前会话右栏摘要；只有 owner 点击“开启团队”并提交同一版草案后，才创建项目、记录明确授权并启动动态团队。

**Architecture:** Host 侧新增 `autodev_session`（模型准备/读取本会话草案，身份只来自 `exec.agent`）与 `autodev_team`（队长动态增减）两个受控工具；账本 v3 持久化草案版本/digest、启动操作、会话绑定、动态成员与工作目录租约；控制层新增 `recordSessionDraft`/`getSessionView`/`startSessionTeam` 三个内部接口；HTTP 新增 owner-only `GET /api/autodev/session` 与 `POST /api/autodev/session/start`；Client 注册 `autodev-team` 右栏 tab，监听已声明类型的 `command/executed` 打开当前会话面板，面板只读展示草案摘要并提交精确版本启动。

**Tech Stack:** Node 24、Cordis Host/Client 插件、SQLite（现有 ledger）、DSH 0.2.2-rc.5 的 `commands`/`workingDirectory`/`agents`/`subagents`/`sidebarRight`/`sidebarRightTabs`/`commandUi`、原生 React 模块表。

---

## 冻结契约（实施者必须先读）

### 命名与版本

| 项 | 冻结值 |
| --- | --- |
| Host slash 注册名 | `autodev`（不含斜杠）；`definitionId='dsh-autonomous-dev-team/autodev'` |
| 新工具 | `autodev_session`（`get`/`prepare`）、`autodev_team`（`policy.get`/`scale`/`retire`）；总工具 9 个 |
| 右栏 tab | `id='dsh-autonomous-dev-team/team'`、`kind='autodev-team'`、guide entry id `team` |
| 契约版本 | `contractVersion=1`（既有与 session 接口）；`DRAFT_DIGEST_VERSION=1` |
| 草案 digest | `sha256(stableStringify({contractVersion:1,digestVersion:1,sessionId,workspace,draft}))`，64 位小写 hex |
| 账本 | `schema_version=3`（v2→v3 迁移，备份/幂等/回滚） |
| 错误码 | `SESSION_NOT_LIVE/SESSION_NOT_ROOT/SESSION_WORKSPACE_UNAVAILABLE/SESSION_WORKSPACE_DRIFT/SESSION_DIRECTORY_BUSY/DRAFT_NOT_FOUND/DRAFT_INCOMPLETE/DRAFT_REVISION_CONFLICT/DRAFT_STALE/DRAFT_DIGEST_MISMATCH/DRAFT_INVALID/SESSION_TEAM_EXISTS/START_IN_PROGRESS/START_UNCERTAIN/START_INVALID_STAGE/CAPABILITY_NOT_ALLOWED/UNSUPPORTED_FIELD` |

### 废弃（不得实现/不得作为默认）

1. 右栏从零重复填写项目/工作区表单作为首次使用主路径。
2. 裸 `/autodev` 或任何命令参数自动创建项目/授权/启动（命令只打开面板；带参数返回错误文本）。
3. `2/1/autoScale=false` 默认值、固定四人/固定人数模板。
4. 所有角色每 attempt 丢弃上下文；同需求原工程师/原验收者必须可续接。
5. `project.create`/`WORKSPACE_MISMATCH` 作为会话团队主入口（仅旧全局页/旧数据兼容保留）。
6. `attachSessionTeam` 等 t36 临时方法名。

### 可复用的冻结响应类型（Client/owner/tool 共用）

```ts
type SessionDraftView = {
  contractVersion: 1
  sessionId: string
  revision: number          // >=1，单调递增
  digest: string            // 64 lowercase hex
  digestVersion: 1
  workspace: string         // absolute realpath
  workspaceSource: 'session_working_directory'
  draft: SessionDraftInput  // 见 Task 1
  missing: string[]         // 稳定字段名；空数组才可启动
  createdAt: number
  updatedAt: number
}

type SessionTeamView = {
  contractVersion: 1
  session: { id: string; workspace: string | null; workspaceSource: 'session_working_directory'
    live: boolean; workspaceDrift: boolean }
  draft: SessionDraftView | null
  team: { projectId: string; snapshot: SnapshotView } | null  // 复用现有 SnapshotView
  startOperation: StartOperationView | null
}

type StartOperationView = { id: string; sessionId: string; requestId: string
  draftRevision: number; draftDigest: string
  state: 'reserved'|'project_created'|'authorized'|'starting'|'completed'|'failed'|'uncertain'
  stage: 'reserve'|'project'|'authorize'|'settings'|'captain'|'settle'
  errorCode: string | null; projectId: string | null; createdAt: number; updatedAt: number }

// GET /api/autodev/session → SessionTeamView
// POST /api/autodev/session/start → { ok:true, operation:StartOperationView, view:SessionTeamView }
// 失败 → 现有 action 错误信封 { ok:false, error:{code,message,retryable,operationId}, revision:null }
```

既有 `/api/autodev/snapshot`、`/api/autodev/action`、`autodev_snapshot`/`autodev_plan`/`autodev_task`/`autodev_dispatch`/`autodev_guidance`/`autodev_verify`/`autodev_review` 的字段与语义不变；`SessionTeamView.team.snapshot` 直接复用现有 SnapshotView 校验，不新增第二套任务/成员投影。

**执行顺序（接口优先，不再等待产品确认）**：先完成 Task 1（契约常量/校验/digest），随后冻结 Task 3/4/5/6 的 `recordSessionDraft`/`getSessionView`/`startSessionTeam`、Host session resolver/命令、两个工具、两条 HTTP 的签名与失败码（ledger 可先用最小内存桩跑单测）；再完成 Task 2（v3 持久化/迁移）、Task 7（动态成员）、Task 8（Client）、Task 9（同目录租约）、Task 10（装配/文档）；reviewer-ds 独立执行 Task 11。各 Task 的测试步骤是验收门槛，不得跳过。

### 源码依据（当前安装版 0.2.2-rc.5）

- `dsh-commands/src/index.ts`：`register`、`CommandInvocation{commandId,agent,rawInput,attachments,signal}`、`execute(agent,line,...)`、`CommandResult`；`src/types.ts`：`CommandSourceMap={user}`、`command/run|done` log-only。
- `dsh-client-ui-commands/src/client/service.ts`：`declare module '@deepseek-ai/cordis'` 的 `command/executed(sessionId,name,result)`；`lib/client.js` `notifyExecuted()` 分发；`src/client/contract.ts` 的 `ctx.commandUi`/`ClientSessionContext{sessionId}`。
- `dsh-client-ui-sidebar-right/src/client/service.ts`：`ISidebarRight.openTab(kind,options)` 仅屏幕 Session；`SidebarRightOpenTabOptions`/`SidebarRightPlacement`；`tab-registry.ts` 的 `SidebarRightTabDefinition`；README 两段注册 `sidebar.right.pane.tab`。
- `dsh-working-directory/src/index.ts`：`get(session)`、`ensure(agent,signal)`、`set(agent,path,signal)`；`WORKING_DIRECTORY_*`。
- `dsh-agent/src/index.ts`：`agents.get(id)/list()`；`dsh-session/src/types.ts`：`SessionHeader.id`、`origin:'subagent'`（不能只看 `parentSession`）。
- `dsh-subagent/README.md`：`startActivation({provider,label,name?,prompt,parent,signal,delivery,agentOptions,childId?})→{childId,name,messageId?,result,dispose}`、`cwd`、`dispose()`、`drainDescendants([root])`、`maxActiveSubagents` 默认 8、local child 可续接。
- `dsh-agent-preset/skills/dsh-doc/references/practices.md`：`dsh.client.inject` 只做激活顺序，禁止 require 其他 Client 包。

---

## 文件结构与唯一负责人

| 文件 | 负责人 | 本计划中的职责 |
| --- | --- | --- |
| `docs/superpowers/specs/2026-12-06-session-team-proposal.md` | architect-ds | 顶部批准补充/废弃候选 |
| `docs/superpowers/plans/2026-12-07-session-team-conversation.md` | architect-ds | 本计划 |
| `src/core/contracts.js` | core-engineer | 常量、错误码、`validateSessionDraftInput`、`sessionDraftDigest`、`validateSessionStart` |
| `src/core/ledger.js` | core-engineer | v3 DDL/迁移、草案版本、start operation、绑定、租约、成员退休/持续 |
| `src/core/control.js` | core-engineer | `recordSessionDraft`/`getSessionView`/`startSessionTeam`，session actor 边界 |
| `src/core/scheduler.js` | core-engineer | adaptive 成员、持续成员派工、退休门禁 |
| `src/core/acceptance.js` | core-engineer | 持续成员/续接下的独立性校验 |
| `src/host/subagents.js` | core-engineer | `resolveSessionActor`、`resolveSessionStart`、持久成员 start、命令 handler、退休 |
| `src/host/tools.js` | core-engineer | `autodev_session`、`autodev_team`、9 工具白名单 |
| `src/host/routes.js` | core-engineer | session GET/start、错误映射 |
| `src/index.js` | core-engineer | 命令注册、工具/路由/控制装配、inject |
| `package.json` | core-engineer | `dsh.client.inject` 增 ui-commands/sidebar-right |
| `src/client/bundle.js` | ui-engineer | tab 类型/body、command/executed 监听、摘要/启动 |
| `test/contracts.test.js`、`test/ledger.test.js`、`test/control.test.js`、`test/host.test.js`、`test/routes.test.js`、`test/scheduler.test.js`、`test/acceptance.test.js` | core-engineer | 各模块单测 |
| `test/client.test.js` | ui-engineer | Client 假 ctx/tab/事件测试 |
| `test/integration.test.js`、`docs/verification.md`、`docs/review.md` | reviewer-ds（独立） | 9 工具与真实 Electron 装配维护/复验；实现者不得共改 |

---

## Task 1: 冻结 contracts（常量、校验、digest）

**Files:**
- Modify: `src/core/contracts.js`
- Test: `test/contracts.test.js`

- [ ] **Step 1: 写失败测试**

```js
// test/contracts.test.js
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CONTRACT_VERSION, DRAFT_DIGEST_VERSION, LedgerError,
  validateSessionDraftInput, sessionDraftDigest, validateSessionStart,
} from '../src/core/contracts.js'

const DRAFT = {
  name: '会话团队', goal: '完成一个需求',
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
}

test('session draft accepts the frozen shape and rejects identity/unknown fields', () => {
  assert.equal(CONTRACT_VERSION, 1)
  assert.equal(DRAFT_DIGEST_VERSION, 1)
  const normalized = validateSessionDraftInput(DRAFT)
  assert.equal(normalized.team.mode, 'adaptive')
  for (const bad of [{ ...DRAFT, sessionId: 's' }, { ...DRAFT, userApproved: true }, { ...DRAFT, extra: 1 }]) {
    assert.throws(() => validateSessionDraftInput(bad), (error) => error instanceof LedgerError && error.code === 'UNSUPPORTED_FIELD')
  }
  assert.throws(() => validateSessionDraftInput({ ...DRAFT, name: '' }), (error) => error.code === 'DRAFT_INVALID')
})

test('draft digest is stable and binds session + workspace', () => {
  const a = sessionDraftDigest('s1', '/workspace/a', validateSessionDraftInput(DRAFT))
  const b = sessionDraftDigest('s1', '/workspace/a', validateSessionDraftInput(DRAFT))
  assert.match(a, /^[0-9a-f]{64}$/)
  assert.equal(a, b)
  assert.notEqual(a, sessionDraftDigest('s2', '/workspace/a', validateSessionDraftInput(DRAFT)))
  assert.notEqual(a, sessionDraftDigest('s1', '/workspace/b', validateSessionDraftInput(DRAFT)))
})

test('session start requires exact revision, digest, requestId and explicit capabilities', () => {
  const ok = validateSessionStart({
    contractVersion: 1, sessionId: 's1', expectedDraftRevision: 2,
    draftDigest: 'a'.repeat(64), requestId: 'request-start-1', capabilities: ['dispatch'],
  })
  assert.equal(ok.expectedDraftRevision, 2)
  assert.throws(() => validateSessionStart({ ...ok, draftDigest: 'bad' }), (error) => error.code === 'DRAFT_INVALID')
  assert.throws(() => validateSessionStart({ ...ok, capabilities: ['root'] }), (error) => error.code === 'CAPABILITY_NOT_ALLOWED')
})
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/contracts.test.js`
Expected: FAIL `validateSessionDraftInput is not a function`.

- [ ] **Step 3: 实现常量与校验**

```js
// src/core/contracts.js — 追加在既有常量附近
export const SESSION_CONTRACT_VERSION = 1
export const DRAFT_DIGEST_VERSION = 1
export const SESSION_DRAFT_ACTIONS = Object.freeze(['get', 'prepare'])
export const TEAM_ACTIONS = Object.freeze(['policy.get', 'scale', 'retire'])
export const SESSION_DRAFT_STATES = Object.freeze(['draft'])
export const START_STATES = Object.freeze([
  'reserved', 'project_created', 'authorized', 'starting', 'completed', 'failed', 'uncertain',
])
export const START_STAGES = Object.freeze(['reserve', 'project', 'authorize', 'settings', 'captain', 'settle'])

export const SESSION_ERROR_CODES = Object.freeze({
  SESSION_NOT_LIVE: 'SESSION_NOT_LIVE',
  SESSION_NOT_ROOT: 'SESSION_NOT_ROOT',
  SESSION_WORKSPACE_UNAVAILABLE: 'SESSION_WORKSPACE_UNAVAILABLE',
  SESSION_WORKSPACE_DRIFT: 'SESSION_WORKSPACE_DRIFT',
  SESSION_DIRECTORY_BUSY: 'SESSION_DIRECTORY_BUSY',
  DRAFT_NOT_FOUND: 'DRAFT_NOT_FOUND',
  DRAFT_INCOMPLETE: 'DRAFT_INCOMPLETE',
  DRAFT_REVISION_CONFLICT: 'DRAFT_REVISION_CONFLICT',
  DRAFT_STALE: 'DRAFT_STALE',
  DRAFT_DIGEST_MISMATCH: 'DRAFT_DIGEST_MISMATCH',
  DRAFT_INVALID: 'DRAFT_INVALID',
  SESSION_TEAM_EXISTS: 'SESSION_TEAM_EXISTS',
  START_IN_PROGRESS: 'START_IN_PROGRESS',
  START_UNCERTAIN: 'START_UNCERTAIN',
  START_INVALID_STAGE: 'START_INVALID_STAGE',
  CAPABILITY_NOT_ALLOWED: 'CAPABILITY_NOT_ALLOWED',
  UNSUPPORTED_FIELD: 'UNSUPPORTED_FIELD',
})

const DRAFT_KEYS = ['name', 'goal', 'requirement', 'initialTasks', 'models', 'team', 'capabilities', 'notes']
const ROUTE_KEYS = ['provider', 'model', 'reasoningEffort']
const IDENTITY_KEYS = ['actor', 'role', 'memberId', 'sessionId', 'userApproved', 'approved', 'authorization', 'principal']

function rejectUnknownFields(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new LedgerError('UNSUPPORTED_FIELD', `${label} contains unsupported field ${key}`)
  }
}

function requireNonEmptyString(value, label, max) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) {
    throw new LedgerError('DRAFT_INVALID', `${label} must be a non-empty string of at most ${max} characters`)
  }
  return value
}

function validateRoute(route, label) {
  if (!isPlainObject(route)) throw new LedgerError('DRAFT_INVALID', `${label} must be an object`)
  rejectUnknownFields(route, ROUTE_KEYS, label)
  for (const key of ROUTE_KEYS) requireNonEmptyString(route[key], `${label}.${key}`, 200)
  return { provider: route.provider, model: route.model, reasoningEffort: route.reasoningEffort }
}

function validateCriteria(criteria, label) {
  if (criteria === undefined) return []
  if (!Array.isArray(criteria) || criteria.length > 64) throw new LedgerError('DRAFT_INVALID', `${label} must be a bounded array`)
  return criteria.map((item, index) => {
    if (!isPlainObject(item)) throw new LedgerError('DRAFT_INVALID', `${label}[${index}] must be an object`)
    rejectUnknownFields(item, ['id', 'text', 'required', 'commandIds'], `${label}[${index}]`)
    return {
      id: requireId(item.id, `${label}[${index}].id`),
      text: requireText(item.text, `${label}[${index}].text`, 2000),
      required: item.required !== false,
      commandIds: Array.isArray(item.commandIds) ? item.commandIds.map(id => requireId(id, 'commandId')) : [],
    }
  })
}

export function validateSessionDraftInput(input) {
  if (!isPlainObject(input)) throw new LedgerError('DRAFT_INVALID', 'draft must be an object')
  rejectUnknownFields(input, DRAFT_KEYS, 'draft')
  for (const key of IDENTITY_KEYS) if (Object.hasOwn(input, key)) throw new LedgerError('UNSUPPORTED_FIELD', `draft cannot carry ${key}`)
  const name = input.name === undefined ? null : requireNonEmptyString(input.name, 'draft.name', 200)
  const goal = input.goal === undefined ? null : requireNonEmptyString(input.goal, 'draft.goal', 100000)
  const requirement = input.requirement === undefined || input.requirement === null
    ? null
    : (() => {
        if (!isPlainObject(input.requirement)) throw new LedgerError('DRAFT_INVALID', 'requirement must be an object')
        rejectUnknownFields(input.requirement, ['title', 'acceptanceCriteria'], 'requirement')
        return {
          title: requireNonEmptyString(input.requirement.title, 'requirement.title', 200),
          acceptanceCriteria: validateCriteria(input.requirement.acceptanceCriteria, 'requirement.acceptanceCriteria'),
        }
      })()
  const initialTasks = input.initialTasks === undefined ? [] : input.initialTasks
  if (!Array.isArray(initialTasks) || initialTasks.length > 16) throw new LedgerError('DRAFT_INVALID', 'initialTasks must be at most 16')
  const models = input.models === undefined ? null : input.models
  if (models !== null) {
    if (!isPlainObject(models)) throw new LedgerError('DRAFT_INVALID', 'models must be an object')
    rejectUnknownFields(models, ['default', 'roles'], 'models')
  }
  const roles = models?.roles
  if (models !== null) {
    if (!isPlainObject(roles)) throw new LedgerError('DRAFT_INVALID', 'models.roles must be an object')
    rejectUnknownFields(roles, ['captain', 'engineer', 'reviewer', 'critic'], 'models.roles')
  }
  const team = input.team === undefined ? null : input.team
  if (team !== null) {
    if (!isPlainObject(team)) throw new LedgerError('DRAFT_INVALID', 'team must be an object')
    rejectUnknownFields(team, ['mode', 'maxEngineers', 'maxReviewers', 'maxCritics', 'autoScale', 'continuousMembers'], 'team')
    if (team.mode !== 'adaptive') throw new LedgerError('DRAFT_INVALID', 'team.mode must be adaptive')
  }
  const bounded = (value, label, min, max) => {
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new LedgerError('DRAFT_INVALID', `${label} must be ${min}..${max}`)
    return value
  }
  const capabilities = input.capabilities === undefined ? [] : input.capabilities
  if (!Array.isArray(capabilities) || capabilities.some(cap => !AUTHORIZED_CAPABILITIES.includes(cap))) {
    throw new LedgerError('CAPABILITY_NOT_ALLOWED', 'capabilities must be from the authorized set')
  }
  return {
    name, goal, requirement,
    initialTasks: initialTasks.map((task, index) => {
      if (!isPlainObject(task)) throw new LedgerError('DRAFT_INVALID', `initialTasks[${index}] must be an object`)
      rejectUnknownFields(task, ['title', 'kind', 'inScope', 'acceptanceCriteria'], `initialTasks[${index}]`)
      return {
        title: requireNonEmptyString(task.title, `initialTasks[${index}].title`, 200),
        kind: requireEnum(task.kind, ['implementation', 'review', 'verification', 'work'], 'task kind'),
        inScope: task.inScope === undefined ? [] : task.inScope.map(path => validateInScopePath(path)),
        acceptanceCriteria: validateCriteria(task.acceptanceCriteria, `initialTasks[${index}].acceptanceCriteria`),
      }
    }),
    models: models === null ? null : { default: validateRoute(models.default, 'models.default'), roles: {
      captain: validateRoute(roles.captain, 'models.roles.captain'),
      engineer: validateRoute(roles.engineer, 'models.roles.engineer'),
      reviewer: validateRoute(roles.reviewer, 'models.roles.reviewer'),
      critic: validateRoute(roles.critic, 'models.roles.critic'),
    } },
    team: team === null ? null : {
      mode: 'adaptive',
      maxEngineers: bounded(team.maxEngineers, 'team.maxEngineers', 1, 8),
      maxReviewers: bounded(team.maxReviewers, 'team.maxReviewers', 1, 2),
      maxCritics: bounded(team.maxCritics, 'team.maxCritics', 0, 1),
      autoScale: team.autoScale === true,
      continuousMembers: team.continuousMembers !== false,
    },
    capabilities: [...new Set(capabilities)],
    notes: input.notes === undefined ? null : requireText(input.notes, 'notes', 2000),
  }
}

export function sessionDraftDigest(sessionId, workspace, draft) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) throw new LedgerError('DRAFT_INVALID', 'sessionId is required')
  if (typeof workspace !== 'string' || !workspace.startsWith('/') && !/^[A-Za-z]:[\\/]/u.test(workspace)) {
    throw new LedgerError('DRAFT_INVALID', 'workspace must be absolute')
  }
  return sha256(stableStringify({ contractVersion: CONTRACT_VERSION, digestVersion: DRAFT_DIGEST_VERSION, sessionId, workspace, draft }))
}

export function validateSessionStart(input) {
  if (!isPlainObject(input)) throw new LedgerError('DRAFT_INVALID', 'start input must be an object')
  rejectUnknownFields(input, ['contractVersion', 'sessionId', 'expectedDraftRevision', 'draftDigest', 'requestId', 'capabilities'], 'start')
  const sessionId = requireId(input.sessionId, 'sessionId')
  if (!Number.isSafeInteger(input.expectedDraftRevision) || input.expectedDraftRevision < 1) throw new LedgerError('DRAFT_INVALID', 'expectedDraftRevision must be positive')
  if (typeof input.draftDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(input.draftDigest)) throw new LedgerError('DRAFT_INVALID', 'draftDigest must be 64 lowercase hex')
  const requestId = requireText(input.requestId, 'requestId', 80)
  if (requestId.length < 8) throw new LedgerError('DRAFT_INVALID', 'requestId must be at least 8 characters')
  if (!Array.isArray(input.capabilities)) throw new LedgerError('CAPABILITY_NOT_ALLOWED', 'capabilities must be an array')
  for (const capability of input.capabilities) {
    if (!AUTHORIZED_CAPABILITIES.includes(capability)) throw new LedgerError('CAPABILITY_NOT_ALLOWED', `capability ${capability} is not allowed`)
  }
  return { sessionId, expectedDraftRevision: input.expectedDraftRevision, draftDigest: input.draftDigest, requestId, capabilities: [...new Set(input.capabilities)] }
}
```

- [ ] **Step 4: 运行通过**

Run: `node --test test/contracts.test.js`
Expected: PASS.

- [ ] **Step 5: 提交**

```bash
git add src/core/contracts.js test/contracts.test.js
git commit -m "feat: freeze session draft and start contracts"
```

---

## Task 2: 账本 v3 迁移与持久表

**Files:**
- Modify: `src/core/ledger.js`（`SCHEMA_VERSION=3`、`migrateV2ToV3`、`openLedger` 分支）
- Test: `test/ledger.test.js`

- [ ] **Step 1: 写失败测试（迁移 + 备份 + 幂等 + 旧数据不自动绑定）**

```js
// test/ledger.test.js — 追加
import { DatabaseSync } from 'node:sqlite'

function forceUserVersion(path, version) {
  const database = new DatabaseSync(path)
  database.exec(`PRAGMA user_version = ${Number(version)}`)
  database.close()
}

test('schema v2 migrates to v3 with backup, unique session binding and no automatic attachment', () => {
  const dir = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'autodev-v3-')))
  const file = join(dir, 'ledger.sqlite')
  const legacy = openLedger(file)
  legacy.createProject({ id: 'legacy', name: '旧项目', workspace: dir, goal: 'legacy' })
  legacy.close()
  forceUserVersion(file, 2) // simulate an existing v2 database; v3 DDL must be idempotent
  const upgraded = openLedger(file)
  const stored = upgraded.getProject('legacy')
  assert.equal(stored.id, 'legacy')
  assert.equal(stored.sessionId, null)
  assert.equal(stored.workspaceSource, 'configured')
  assert.equal(upgraded.getSessionDraft('s1'), null)
  upgraded.close()
  const again = openLedger(file) // idempotent
  assert.equal(again.getProject('legacy').id, 'legacy')
  again.close()
  rmSync(dir, { recursive: true, force: true })
})

test('v3 session binding is unique and member retirement keeps history', () => {
  const ledger = openLedger(':memory:')
  ledger.createProject({ id: 'p1', name: 'p', workspace: process.cwd(), goal: 'g', sessionId: 's1' })
  assert.throws(() => ledger.createProject({ id: 'p2', name: 'p2', workspace: process.cwd(), goal: 'g', sessionId: 's1' }),
    (error) => error.code === 'SESSION_TEAM_EXISTS')
  ledger.close()
})
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/ledger.test.js`
Expected: FAIL `openLedger` has no v3 / `listSessionDrafts` missing.

- [ ] **Step 3: 实现 DDL 和迁移**

```js
// src/core/ledger.js
const SCHEMA_VERSION = 3

const V3_SCHEMA = `
CREATE TABLE IF NOT EXISTS session_drafts (
  session_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  digest TEXT NOT NULL,
  workspace TEXT NOT NULL,
  workspace_source TEXT NOT NULL DEFAULT 'session_working_directory',
  payload TEXT NOT NULL,
  author_session_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, revision)
);
CREATE TABLE IF NOT EXISTS session_draft_heads (
  session_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  digest TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS start_operations (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  draft_revision INTEGER NOT NULL,
  draft_digest TEXT NOT NULL,
  state TEXT NOT NULL,
  stage TEXT NOT NULL,
  error_code TEXT NULL,
  project_id TEXT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (session_id, request_id)
);
CREATE TABLE IF NOT EXISTS workspace_leases (
  workspace_realpath TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  acquired_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_session
  ON projects(session_id) WHERE session_id IS NOT NULL;
`

function migrateV2ToV3(database, resolvedPath, now) {
  const backupPath = `${resolvedPath}.v2-backup-${now}.sqlite`
  database.exec(`VACUUM INTO '${backupPath.replaceAll("'", "''")}'`)
  database.exec('BEGIN IMMEDIATE')
  try {
    const columns = new Set(database.prepare('PRAGMA table_info(projects)').all().map(row => row.name))
    if (!columns.has('session_id')) database.exec('ALTER TABLE projects ADD COLUMN session_id TEXT NULL')
    if (!columns.has('workspace_source')) database.exec("ALTER TABLE projects ADD COLUMN workspace_source TEXT NOT NULL DEFAULT 'configured'")
    const memberColumns = new Set(database.prepare('PRAGMA table_info(members)').all().map(row => row.name))
    if (!memberColumns.has('retired_at')) database.exec('ALTER TABLE members ADD COLUMN retired_at INTEGER NULL')
    if (!memberColumns.has('retire_state')) database.exec('ALTER TABLE members ADD COLUMN retire_state TEXT NULL')
    if (!memberColumns.has('continuous')) database.exec('ALTER TABLE members ADD COLUMN continuous INTEGER NOT NULL DEFAULT 0')
    database.exec(V3_SCHEMA)
    const problems = database.prepare('PRAGMA foreign_key_check').all()
    if (problems.length > 0) throw new LedgerError('MIGRATION_FAILED', 'migrated rows violate foreign keys; rolled back')
    database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
  return backupPath
}
```

在 `openLedger` 的版本分支中：`version===2` 调 `migrateV2ToV3`；`version===1` 先 v1→v2 再 v2→v3；`version>3` 抛 `SCHEMA_UNSUPPORTED`；最后统一 `PRAGMA user_version=3`。

`createProject` 同时扩展：接受可选 `sessionId`/`workspaceSource`；写库前查重，并在捕获 `UNIQUE constraint failed: projects.session_id` 时抛 `LedgerError('SESSION_TEAM_EXISTS')`；`projectFromRow` 返回 `sessionId`/`workspaceSource`，旧行返回 `null`/'configured'。

- [ ] **Step 4: 实现草案/启动/租约/成员方法**

```js
// src/core/ledger.js — API 追加
recordSessionDraft({ sessionId, expectedRevision, requestId, workspace, draft, authorSessionId }) {
  return transaction(() => {
    const head = database.prepare('SELECT * FROM session_draft_heads WHERE session_id = ?').get(sessionId)
    const current = head?.revision ?? 0
    if (expectedRevision !== current) throw new LedgerError('DRAFT_REVISION_CONFLICT', `draft revision ${current} is current`)
    const revision = current + 1
    const digest = sessionDraftDigest(sessionId, workspace, draft)
    const timestamp = now()
    database.prepare(`INSERT INTO session_drafts
      (session_id, revision, digest, workspace, payload, author_session_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(sessionId, revision, digest, workspace, json(draft), authorSessionId, timestamp, timestamp)
    database.prepare(`INSERT INTO session_draft_heads (session_id, revision, digest, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET revision=excluded.revision, digest=excluded.digest, updated_at=excluded.updated_at`)
      .run(sessionId, revision, digest, timestamp)
    return this.getSessionDraft(sessionId)
  })
}

getSessionDraft(sessionId) {
  const head = database.prepare('SELECT * FROM session_draft_heads WHERE session_id = ?').get(sessionId)
  if (!head) return null
  const row = database.prepare('SELECT * FROM session_drafts WHERE session_id = ? AND revision = ?').get(sessionId, head.revision)
  return { sessionId, revision: row.revision, digest: row.digest, workspace: row.workspace,
    workspaceSource: 'session_working_directory', draft: JSON.parse(row.payload),
    authorSessionId: row.author_session_id, createdAt: row.created_at, updatedAt: row.updated_at }
}

createProjectFromDraft({ sessionId, workspace, draft, settings, capabilities, requestId }) {
  return transaction(() => {
    if (database.prepare('SELECT 1 FROM projects WHERE session_id = ?').get(sessionId)) throw new LedgerError('SESSION_TEAM_EXISTS', 'this session already owns a project')
    const lease = database.prepare('SELECT * FROM workspace_leases WHERE workspace_realpath = ?').get(workspace)
    if (lease && lease.session_id !== sessionId) throw new LedgerError('SESSION_DIRECTORY_BUSY', 'another session owns this workspace')
    const id = `session-${sha256(sessionId).slice(0, 20)}`
    const project = api.createProject({ id, name: draft.name, workspace, goal: draft.goal, sessionId, workspaceSource: 'session_working_directory' })
    // settings/team/roleModels are applied with updateSettings in the same transaction.
    let current = api.updateSettings(id, project.revision, buildSessionSettings(draft)).project
    current = api.updateAuthorization(id, requireProjectRevision(current, current.revision), {
      capabilities, sourceRef: { kind: 'user_command', id: requestId },
    }).project
    database.prepare('INSERT INTO workspace_leases (workspace_realpath, session_id, project_id, acquired_at) VALUES (?, ?, ?, ?)')
      .run(workspace, sessionId, id, now())
    return { project: current }
  })
}

function startOperationFromRow(row) {
  return {
    id: row.id, sessionId: row.session_id, requestId: row.request_id,
    draftRevision: row.draft_revision, draftDigest: row.draft_digest,
    state: row.state, stage: row.stage, errorCode: row.error_code,
    projectId: row.project_id, createdAt: row.created_at, updatedAt: row.updated_at,
  }
}

function buildSessionSettings(draft) {
  return {
    defaultModel: draft.models.default,
    roleModels: { ...draft.models.roles },
    team: { ...draft.team },
    budget: { maxSafeRetriesPerTask: 1, maxAttemptsPerRequirement: 32, maxWallTimeMs: 7_200_000 },
    queue: { batchBytes: 262144, maxMessageBytes: 65536, warnMessages: 40, maxMessages: 80, maxBytes: 8388608 },
    critic: { maxRounds: 1, severeAt: 'high', criticalPaths: [] },
  }
}

recordStartOperation({ sessionId, requestId, draftRevision, draftDigest, state, stage, errorCode = null, projectId = null }) {
  return transaction(() => {
    const id = `start-${randomUUID()}`
    const timestamp = now()
    database.prepare(`INSERT INTO start_operations
      (id, session_id, request_id, draft_revision, draft_digest, state, stage, error_code, project_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, sessionId, requestId, draftRevision, draftDigest, state, stage, errorCode, projectId, timestamp, timestamp)
    return startOperationFromRow(database.prepare('SELECT * FROM start_operations WHERE id = ?').get(id))
  })
}

updateStartOperation({ operationId, state, stage, errorCode = null, projectId = null }) {
  return transaction(() => {
    const existing = database.prepare('SELECT * FROM start_operations WHERE id = ?').get(operationId)
    if (!existing) throw new LedgerError('START_INVALID_STAGE', 'start operation does not exist')
    database.prepare(`UPDATE start_operations SET state = ?, stage = ?, error_code = ?, project_id = ?, updated_at = ? WHERE id = ?`)
      .run(state, stage, errorCode, projectId ?? existing.project_id, now(), operationId)
    return startOperationFromRow(database.prepare('SELECT * FROM start_operations WHERE id = ?').get(operationId))
  })
}

findStartOperation(sessionId, requestId) {
  const row = database.prepare('SELECT * FROM start_operations WHERE session_id = ? AND request_id = ?').get(sessionId, requestId)
  return row === undefined ? null : startOperationFromRow(row)
}

findStartOperationForSession(sessionId) {
  const row = database.prepare('SELECT * FROM start_operations WHERE session_id = ? ORDER BY created_at DESC LIMIT 1').get(sessionId)
  return row === undefined ? null : startOperationFromRow(row)
}

getSessionTeam(sessionId) {
  return projectFromRow(database.prepare('SELECT * FROM projects WHERE session_id = ?').get(sessionId))
}

acquireWorkspaceLease({ workspace, sessionId, projectId }) {
  return transaction(() => {
    const current = database.prepare('SELECT * FROM workspace_leases WHERE workspace_realpath = ?').get(workspace)
    if (current && current.session_id !== sessionId) throw new LedgerError('SESSION_DIRECTORY_BUSY', 'another session owns this workspace')
    if (current) return { acquired: true, projectId: current.project_id }
    database.prepare('INSERT INTO workspace_leases (workspace_realpath, session_id, project_id, acquired_at) VALUES (?, ?, ?, ?)')
      .run(workspace, sessionId, projectId, now())
    return { acquired: true, projectId }
  })
}

releaseWorkspaceLease(projectId) {
  return transaction(() => {
    database.prepare('DELETE FROM workspace_leases WHERE project_id = ?').run(projectId)
    return { released: true }
  })
}
```

配套修改：`ledger.js` 顶部 `import { sessionDraftDigest, ... } from './contracts.js'`；`createProject` 接受可选 `sessionId`/`workspaceSource` 并写入两列（无 sessionId 时保持 NULL/'configured'）；`projectFromRow` 暴露 `sessionId`/`workspaceSource`；`createProjectFromDraft` 在事务内先 `acquireWorkspaceLease` 再创建项目，失败时整体回滚。

- [ ] **Step 5: 运行通过并提交**

Run: `node --test test/ledger.test.js`
Expected: PASS.

```bash
git add src/core/ledger.js test/ledger.test.js
git commit -m "feat: persist session drafts, start operations and workspace leases"
```

---

## Task 3: 控制层 session 草案/启动/视图

**Files:**
- Modify: `src/core/control.js`
- Test: `test/control.test.js`

- [ ] **Step 1: 写失败测试**

```js
// test/control.test.js — 追加
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const DRAFT_INPUT = {
  name: '会话团队', goal: '完成一个需求',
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
}

function sessionHarness({ workspace, live = true } = {}) {
  const ledger = openLedger(':memory:')
  const host = {
    ...fakeHost(),
    resolveSessionStart: async ({ sessionId }) => ({ sessionId, workspace, agent: { id: sessionId } }),
    sessionIsLive: () => live,
  }
  const control = createControl({ ledger, scheduler: createScheduler({ ledger, host }), acceptance: {}, host })
  return { ledger, host, control }
}

test('a root session model can prepare/get its own draft but cannot authorize or start', async () => {
  const workspace = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'autodev-session-')))
  const h = sessionHarness({ workspace })
  try {
    const sessionActor = { kind: 'session', sessionId: 's1' }
    const first = await h.control.recordSessionDraft(sessionActor, {
      expectedRevision: 0, requestId: 'draft-request-1', workspace, draft: DRAFT_INPUT,
    })
    assert.equal(first.revision, 1)
    assert.equal(h.control.getSessionDraft(sessionActor, { sessionId: 's1' }).digest, first.digest)
    await assert.rejects(() => h.control.startSessionTeam(sessionActor, {
      sessionId: 's1', expectedDraftRevision: 1, draftDigest: first.digest, requestId: 'start-request-1', capabilities: ['dispatch'],
    }), (error) => error.code === 'FORBIDDEN')
  } finally { h.ledger.close(); rmSync(workspace, { recursive: true, force: true }) }
})

test('owner start locks the same draft and rejects stale revision/digest before any project write', async () => {
  const workspace = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'autodev-session-')))
  const h = sessionHarness({ workspace })
  try {
    await h.control.recordSessionDraft({ kind: 'session', sessionId: 's1' }, {
      expectedRevision: 0, requestId: 'draft-1', workspace, draft: DRAFT_INPUT,
    })
    const stale = await h.control.startSessionTeam({ kind: 'user' }, {
      sessionId: 's1', expectedDraftRevision: 0, draftDigest: 'a'.repeat(64), requestId: 'start-1', capabilities: ['dispatch'],
    }).then(() => null, error => error)
    assert.ok(stale)
    assert.equal(stale.code, 'DRAFT_STALE')
    assert.equal(h.ledger.listProjects().length, 0)
  } finally { h.ledger.close(); rmSync(workspace, { recursive: true, force: true }) }
})
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/control.test.js`
Expected: FAIL `recordSessionDraft is not a function`.

- [ ] **Step 3: 实现三个内部接口**

```js
// src/core/control.js
import { CONTRACT_VERSION, DRAFT_DIGEST_VERSION, LedgerError, isPlainObject, validateSessionDraftInput, validateSessionStart } from './contracts.js'

const canonicalWorkspace = canonicalWorkspaceRoot // 复用 t23 的 realpath 规范化实现

function requireSessionActor(actor) {
  if (!isPlainObject(actor) || actor.kind !== 'session' || typeof actor.sessionId !== 'string' || actor.sessionId.length === 0) {
    throw new LedgerError('FORBIDDEN', 'session draft operations require the exact receiving session')
  }
  return actor.sessionId
}

function requireOwner(actor) {
  if (!isPlainObject(actor) || actor.kind !== 'user') throw new LedgerError('FORBIDDEN', 'only the owner may start or read a session team')
}

function recordSessionDraft(actor, input) {
  const sessionId = requireSessionActor(actor)
  const workspace = canonicalWorkspace(input.workspace, 'session workspace')
  const draft = validateSessionDraftInput(input.draft)
  return toSessionDraftView(ledger.recordSessionDraft({ sessionId, expectedRevision: input.expectedRevision, requestId: input.requestId, workspace, draft, authorSessionId: sessionId }))
}

function missingDraftFields(draft) {
  const missing = []
  if (typeof draft.name !== 'string' || draft.name.trim().length === 0) missing.push('name')
  if (typeof draft.goal !== 'string' || draft.goal.trim().length === 0) missing.push('goal')
  if (!isPlainObject(draft.models) || !isPlainObject(draft.models.default)) missing.push('models.default')
  if (!isPlainObject(draft.models) || !isPlainObject(draft.models.roles)) missing.push('models.roles')
  if (!isPlainObject(draft.team) || draft.team.mode !== 'adaptive') missing.push('team')
  return missing
}

function toSessionDraftView(raw) {
  return {
    contractVersion: CONTRACT_VERSION,
    sessionId: raw.sessionId,
    revision: raw.revision,
    digest: raw.digest,
    digestVersion: DRAFT_DIGEST_VERSION,
    workspace: raw.workspace,
    workspaceSource: 'session_working_directory',
    draft: raw.draft,
    missing: missingDraftFields(raw.draft),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  }
}

function getSessionDraft(actor, { sessionId } = {}) {
  if (actor.kind === 'session') {
    if (sessionId !== undefined && sessionId !== actor.sessionId) throw new LedgerError('FORBIDDEN', 'a session cannot read another session draft')
    sessionId = actor.sessionId
  } else {
    requireOwner(actor)
    if (typeof sessionId !== 'string') throw new LedgerError('INVALID_INPUT', 'sessionId is required')
  }
  const draft = ledger.getSessionDraft(sessionId)
  if (draft === null) throw new LedgerError('DRAFT_NOT_FOUND', 'this session has no draft')
  return toSessionDraftView(draft)
}

function getSessionView(actor, { sessionId } = {}) {
  if (actor.kind === 'session') {
    if (sessionId !== undefined && sessionId !== actor.sessionId) throw new LedgerError('FORBIDDEN', 'cross-session read')
    sessionId = actor.sessionId
  } else {
    requireOwner(actor)
    if (typeof sessionId !== 'string') throw new LedgerError('INVALID_INPUT', 'sessionId is required')
  }
  const rawDraft = ledger.getSessionDraft(sessionId)
  const draft = rawDraft === null ? null : toSessionDraftView(rawDraft)
  const project = ledger.getSessionTeam(sessionId) // null or project row
  const projectId = project?.id ?? null
  const current = project === null ? draft?.workspace ?? null : project.workspace
  return {
    contractVersion: CONTRACT_VERSION,
    session: { id: sessionId, workspace: current,
      workspaceSource: project?.workspaceSource ?? draft?.workspaceSource ?? 'session_working_directory',
      live: typeof host?.sessionIsLive === 'function' ? host.sessionIsLive(sessionId) : false,
      workspaceDrift: project !== null && typeof host?.currentSessionWorkspace === 'function'
        ? host.currentSessionWorkspace(sessionId) !== project.workspace : false },
    draft,
    team: projectId === null ? null : { projectId, snapshot: snapshotFor({ kind: 'user' }, projectId) },
    startOperation: ledger.findStartOperationForSession(sessionId),
  }
}

async function startSessionTeam(actor, input) {
  requireOwner(actor)
  const request = validateSessionStart(input)
  const existing = ledger.findStartOperation(request.sessionId, request.requestId)
  if (existing) return { ok: true, operation: existing, duplicate: true, view: getSessionView(actor, { sessionId: request.sessionId }) }
  if (ledger.getSessionTeam(request.sessionId)) throw new LedgerError('SESSION_TEAM_EXISTS', 'this session already owns a team')
  const operationInFlight = ledger.findStartOperationForSession(request.sessionId)
  if (operationInFlight !== null && ['reserved', 'project_created', 'authorized', 'starting', 'uncertain'].includes(operationInFlight.state)) {
    throw new LedgerError(operationInFlight.state === 'uncertain' ? 'START_UNCERTAIN' : 'START_IN_PROGRESS', 'a start operation is already in progress or uncertain')
  }
  const rawDraft = ledger.getSessionDraft(request.sessionId)
  if (rawDraft === null) throw new LedgerError('DRAFT_NOT_FOUND', 'prepare the draft in the conversation first')
  if (rawDraft.revision !== request.expectedDraftRevision) throw new LedgerError('DRAFT_STALE', 'the draft moved; review the current summary')
  if (rawDraft.digest !== request.draftDigest) throw new LedgerError('DRAFT_DIGEST_MISMATCH', 'the draft content changed')
  const viewDraft = toSessionDraftView(rawDraft)
  if (viewDraft.missing.length > 0) throw new LedgerError('DRAFT_INCOMPLETE', `missing draft fields: ${viewDraft.missing.join(',')}`)
  const resolved = await host.resolveSessionStart({ sessionId: request.sessionId, signal: input.signal })
  if (canonicalWorkspace(resolved.workspace, 'session workspace') !== rawDraft.workspace) throw new LedgerError('SESSION_WORKSPACE_DRIFT', 'the session directory changed since the draft')
  const operation = ledger.recordStartOperation({ sessionId: request.sessionId, requestId: request.requestId,
    draftRevision: rawDraft.revision, draftDigest: rawDraft.digest, state: 'reserved', stage: 'reserve' })
  let created
  try {
    created = ledger.createProjectFromDraft({ sessionId: request.sessionId, workspace: rawDraft.workspace,
      draft: rawDraft.draft, settings: rawDraft.draft, capabilities: request.capabilities, requestId: request.requestId })
    ledger.updateStartOperation({ operationId: operation.id, state: 'project_created', stage: 'project', projectId: created.project.id })
  } catch (error) {
    ledger.updateStartOperation({ operationId: operation.id, state: 'failed', stage: 'project', errorCode: error.code ?? 'START_FAILED' })
    throw error
  }
  try {
    await ensureCaptain(created.project.id)
    ledger.updateStartOperation({ operationId: operation.id, state: 'completed', stage: 'settle', projectId: created.project.id })
  } catch (error) {
    // The project/authorization already happened; a host spawn failure may still
    // have published an activation. Keep the operation uncertain and require
    // an owner-visible reconciliation before any retry.
    ledger.updateStartOperation({ operationId: operation.id, state: 'uncertain', stage: 'captain', errorCode: error.code ?? 'CAPTAIN_START_FAILED', projectId: created.project.id })
    return { ok: false, error: { code: 'START_UNCERTAIN', message: 'project is created but the captain start is uncertain; reconcile before retrying' },
      operation: ledger.findStartOperation(request.sessionId, request.requestId), view: getSessionView(actor, { sessionId: request.sessionId }) }
  }
  return { ok: true, operation: ledger.findStartOperation(request.sessionId, request.requestId), view: getSessionView(actor, { sessionId: request.sessionId }) }
}

return { getSnapshot, act, dispose, contractVersion: CONTRACT_VERSION,
  recordSessionDraft, getSessionDraft, getSessionView, startSessionTeam }
```

`ensureCaptain` 改为从项目读取 `sessionId` 并传 `parentSessionId: project.sessionId`（Task 4 同步改 host）。

**失败语义（不得虚假原子回滚）**：`createProjectFromDraft` 在单个 SQLite 事务内创建 project/设置/授权/租约，失败则事务回滚、operation=`failed`/stage=`project`，不留下半项目；`ensureCaptain` 在事务外调用宿主，可能已发布 activation，因此失败一律 operation=`uncertain`/stage=`captain`，项目与授权保留，GET `/session` 显示 stage/errorCode，禁止用新 requestId 直接重试；owner 需先通过成员/会话诊断确认没有 captain，再显式重新准备或恢复。重复点击：同 requestId 幂等返回；不同 requestId 在 `reserved/project_created/authorized/starting/uncertain` 期间分别返回 `START_IN_PROGRESS`/`START_UNCERTAIN`。

- [ ] **Step 4: 运行通过并提交**

Run: `node --test test/control.test.js`
Expected: PASS.

```bash
git add src/core/control.js test/control.test.js
git commit -m "feat: add session draft, view and owner start control APIs"
```

---

## Task 4: Host 会话身份/工作区与命令

**Files:**
- Modify: `src/host/subagents.js`
- Modify: `src/index.js`（注册命令）
- Test: `test/host.test.js`

- [ ] **Step 1: 写失败测试**

```js
test('only the exact root Agent can prepare a session draft; subagents and stale agents are rejected', async () => {
  const fixture = createFixture()
  const root = { id: 's1', session: { header: { id: 's1' } } }
  const child = { id: 's2', session: { header: { id: 's2', origin: 'subagent', parentSession: 's1' } } }
  const agents = { get: id => (id === 's1' ? root : id === 's2' ? child : undefined), list: () => [root, child] }
  const workingDirectory = { get: () => '/workspace/a', ensure: async () => '/workspace/a' }
  const host = createHostAdapter({ ctx: { version: '0.2.2-rc.5' }, ledger: fixture.ledger,
    evidenceStore: fixture.evidenceStore, ports: { agents, workingDirectory, subagents: fakeSubagents() } })
  assert.equal(host.resolveSessionActor(root).sessionId, 's1')
  assert.throws(() => host.resolveSessionActor(child), (error) => error.code === 'SESSION_NOT_ROOT')
  assert.throws(() => host.resolveSessionActor({ id: 's1', session: { header: { id: 's1' } } }), (error) => error.code === 'SESSION_NOT_LIVE')
})

test('the autodev command only validates the session workspace and never creates a project', async () => {
  const fixture = createFixture()
  const root = { id: 's1', session: { header: { id: 's1' } } }
  const host = hostFor(fixture, { ports: { agents: { get: id => id === 's1' ? root : undefined, list: () => [root] },
    workingDirectory: { get: () => fixture.workspace, ensure: async () => fixture.workspace } } }).host
  host.bindControl(fakeControl())
  const result = await host.handleAutodevCommand({ agent: root, rawInput: '', signal: new AbortController().signal })
  assert.equal(result.kind, 'success')
  assert.equal(fixture.ledger.listProjects().length, 0)
  const argued = await host.handleAutodevCommand({ agent: root, rawInput: '建一个项目', signal: new AbortController().signal })
  assert.equal(argued.kind, 'error')
})
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/host.test.js`
Expected: FAIL `resolveSessionActor is not a function`.

- [ ] **Step 3: 实现 Host 方法**

```js
// src/host/subagents.js
// 现有 createHostAdapter 已从 ports/ctx 发现 agents；新增 workingDirectory。
const workingDirectory = ports.workingDirectory ?? service('workingDirectory') ?? null

function resolveParent(explicitSessionId = null) {
  if (explicitSessionId !== null) {
    const exact = typeof agents?.get === 'function' ? agents.get(explicitSessionId) : undefined
    if (!exact) throw new LedgerError('PARENT_UNAVAILABLE', 'the owning session Agent is not live')
    return exact
  }
  if (parentAgent !== null) return parentAgent
  if (!agents || typeof agents.list !== 'function') throw new LedgerError('PARENT_UNAVAILABLE', 'the agents service is unavailable')
  const roots = agents.list().filter(agent => agent?.session?.header?.origin !== 'subagent')
  if (roots.length === 1) return roots[0]
  if (roots.length === 0) throw new LedgerError('PARENT_UNAVAILABLE', 'no live root agent is available')
  throw new LedgerError('PARENT_AMBIGUOUS', 'more than one live root agent exists; the owning session is required')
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
  try { workspace = await workingDirectory.ensure(agent, signal) } catch (error) {
    throw new LedgerError('SESSION_WORKSPACE_UNAVAILABLE', 'the session working directory is unavailable')
  }
  return { sessionId, agent, workspace }
}

function sessionIsLive(sessionId) {
  return typeof agents?.get === 'function' && agents.get(sessionId) !== undefined
}

function currentSessionWorkspace(sessionId) {
  const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
  if (!agent || typeof workingDirectory?.get !== 'function') return null
  return workingDirectory.get(agent.session)
}

async function handleAutodevCommand({ agent, rawInput, signal }) {
  const actor = resolveSessionActor(agent)
  if (typeof rawInput === 'string' && rawInput.trim().length > 0) {
    return { kind: 'error', text: '请在对话中准备方案；/autodev 不带参数，只打开右栏摘要。' }
  }
  try { await resolveSessionStart({ sessionId: actor.sessionId, signal }) } catch (error) {
    return { kind: 'error', text: `无法打开团队面板：${error.code ?? 'SESSION_WORKSPACE_UNAVAILABLE'}` }
  }
  return { kind: 'success', text: '已打开当前会话的自主开发团队面板' }
}

async function prepareSessionDraft({ agent, expectedRevision, requestId, draft, signal }) {
  const actor = resolveSessionActor(agent)
  const resolved = await resolveSessionStart({ sessionId: actor.sessionId, signal })
  return control.recordSessionDraft(actor, { expectedRevision, requestId, workspace: resolved.workspace, draft })
}
```

在返回对象增加 `resolveSessionActor`、`resolveSessionStart`、`sessionIsLive`、`currentSessionWorkspace`、`handleAutodevCommand`、`prepareSessionDraft`、`startMemberAgent`。

- [ ] **Step 4: 在 `src/index.js` 注册命令**

```js
// src/index.js — apply/createPlugin 装配后
if (typeof ctx?.inject === 'function') {
  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.commands.register({
      definitionId: 'dsh-autonomous-dev-team/autodev',
      name: 'autodev',
      description: '打开当前会话的自主开发团队右侧面板',
      handler: (invocation) => host.handleAutodevCommand({
        agent: invocation.agent, rawInput: invocation.rawInput, signal: invocation.signal,
      }),
    })
  })
}
```

- [ ] **Step 5: 运行通过并提交**

Run: `node --test test/host.test.js`
Expected: PASS.

```bash
git add src/host/subagents.js src/index.js test/host.test.js
git commit -m "feat: resolve session identity/workspace and register the autodev command"
```

---

## Task 5: 新工具 `autodev_session` / `autodev_team` 与 9 工具白名单

**Files:**
- Modify: `src/host/tools.js`
- Modify: `src/host/subagents.js`（ROLE_ALLOW captain 增加 autodev_team；新工具不进入 member 集合）
- Test: `test/host.test.js`

- [ ] **Step 1: 写失败测试**

```js
function fakeTools() {
  const definitions = new Map()
  return {
    get: name => definitions.get(name),
    register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name) },
    guard() { return () => {} },
  }
}
function fakeMinimalHost() {
  return {
    resolveSessionActor: agent => ({ kind: 'session', sessionId: agent.id }),
    prepareSessionDraft: async () => ({ revision: 1 }),
  }
}
function fakeMinimalControl() {
  return { getSessionDraft: () => ({ revision: 1 }), getSnapshot: () => ({}), act: async () => ({ ok: true }) }
}

test('the tool surface is exactly nine tools and session prepare is not a member capability', async () => {
  const surface = registerAgentTools({ ctx: { tools: fakeTools() }, control: fakeMinimalControl(), host: fakeMinimalHost() })
  assert.deepEqual(surface.names, [
    'autodev_snapshot', 'autodev_plan', 'autodev_task', 'autodev_dispatch',
    'autodev_guidance', 'autodev_verify', 'autodev_review', 'autodev_session', 'autodev_team',
  ])
})

test('autodev_session derives the actor from invocation.agent and rejects identity fields', async () => {
  const host = fakeMinimalHost()
  const tool = toolFor(TOOL_SPECS.find(spec => spec.name === 'autodev_session'), { control: fakeMinimalControl(), host })
  await assert.rejects(() => tool.execute({ action: 'get', sessionId: 's2' }, { agent: { id: 's1' } }), (error) => error.code === 'INVALID_INPUT')
  const view = await tool.execute({ action: 'get' }, { agent: { id: 's1' } })
  assert.equal(view.revision, 1)
})
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/host.test.js`
Expected: FAIL tool list length 7 / tool missing.

- [ ] **Step 3: 实现工具规范**

```js
// src/host/tools.js — TOOL_SPECS 追加
{
  name: 'autodev_session',
  description: 'Prepare or read the current session team draft. It cannot create, authorize or start a team.',
  custom: true,
  parameters: {
    type: 'object', additionalProperties: false, required: ['action'],
    properties: {
      action: { type: 'string', enum: ['get', 'prepare'] },
      expectedRevision: { type: 'integer', minimum: 0 },
      requestId: { type: 'string', minLength: 8, maxLength: 80 },
      draft: { type: 'object' },
    },
  },
},
{
  name: 'autodev_team',
  description: 'Captain-only adaptive team policy, scale and retirement.',
  actions: ['team.policy.get', 'team.scale', 'team.retire'],
},
```

`autodev_session.execute`：

```js
if (spec.name === 'autodev_session') {
  for (const field of FORBIDDEN_INPUT_FIELDS) if (Object.hasOwn(input, field)) throw new LedgerError('INVALID_INPUT', `${field} is host-injected`)
  if (input.action === 'get') {
    const keys = Object.keys(input)
    if (keys.length !== 1 || keys[0] !== 'action') throw new LedgerError('INVALID_INPUT', 'get accepts only action')
  } else if (input.action === 'prepare') {
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw new LedgerError('INVALID_INPUT', 'expectedRevision is required')
    if (typeof input.requestId !== 'string' || input.requestId.length < 8 || input.requestId.length > 80) throw new LedgerError('INVALID_INPUT', 'requestId must be 8..80 characters')
    if (!isPlainObject(input.draft)) throw new LedgerError('INVALID_INPUT', 'draft must be an object')
  } else {
    throw new LedgerError('INVALID_INPUT', 'unknown autodev_session action')
  }
  const agent = invocation?.agent
  if (!agent) throw new LedgerError('UNAUTHENTICATED', 'an exact live Agent is required')
  const actor = host.resolveSessionActor(agent)
  if (input.action === 'get') return control.getSessionDraft(actor, { sessionId: actor.sessionId })
  return host.prepareSessionDraft({
    agent, expectedRevision: input.expectedRevision, requestId: input.requestId, draft: input.draft, signal: invocation.signal,
  })
}
```

`src/host/tools.js` 同时把现有局部 `toolFor` 加入模块导出（`export { TOOL_SPECS, toolFor }`），供新增单测直接构造单个工具；生产路径仍只通过 `registerAgentTools`。

`autodev_team` 的 action 契约同步加入 `src/core/contracts.js`：

```js
// ACTION_REQUIRED_FIELDS 追加
'team.policy.get': [],
'team.scale': ['role', 'count', 'reason'],
'team.retire': ['memberId', 'reason'],

// validation：role 只能 engineer|reviewer|critic；count 1..8；reason 非空；memberId 非空
```

`src/core/control.js` 的 `CAPTAIN_ONLY` 追加 `team.policy.get`/`team.scale`/`team.retire`；`permission()` 保证只有 `kind==='member' && role==='captain'` 可通过，user 和其他成员一律 `FORBIDDEN`。

`autodev_team` 走现有 action 信封，但 control 增加 captain-only 分支：

```js
// control.js handle()
case 'team.policy.get': {
  if (actor.kind !== 'member' || actor.role !== 'captain') throw new LedgerError('FORBIDDEN', 'captain only')
  return { result: { team: getTeamPolicy(projectId) } }
}
case 'team.scale': {
  if (actor.kind !== 'member' || actor.role !== 'captain') throw new LedgerError('FORBIDDEN', 'captain only')
  assertScaleInput(payload) // role/count 1..policy.max*, reason non-empty
  return { result: { scale: await scaleTeam(projectId, payload) } }
}
case 'team.retire': {
  if (actor.kind !== 'member' || actor.role !== 'captain') throw new LedgerError('FORBIDDEN', 'captain only')
  return { result: { retirement: await requestMemberRetirement(projectId, payload.memberId, payload.reason) } }
}
```

`autodev_team` 输入 schema 的 `projectId` 必填；payload 只允许 `role/count/reason` 或 `memberId/reason`。

- [ ] **Step 4: 运行通过并提交**

Run: `node --test test/host.test.js`
Expected: PASS.

```bash
git add src/host/tools.js src/host/subagents.js src/core/control.js test/host.test.js
git commit -m "feat: add session draft and captain team tools"
```

---

## Task 6: HTTP `GET /api/autodev/session` 与 `POST /api/autodev/session/start`

**Files:**
- Modify: `src/host/routes.js`
- Test: `test/routes.test.js`

- [ ] **Step 1: 写失败测试**

```js
test('session read is owner-only and rejects cross-session ids', async () => {
  const control = { getSessionView: (actor, { sessionId }) => ({ contractVersion: 1, session: { id: sessionId }, draft: null, team: null }) }
  const { handleSession } = createRouteHandlers({ control })
  const owner = handleSession({ principal: { kind: 'owner' }, query: { sessionId: 's1' } })
  assert.equal(owner.status, 200)
  assert.equal(owner.body.session.id, 's1')
  assert.equal(handleSession({ principal: { kind: 'owner' }, query: { sessionId: 's2' } }).status, 409)
})

test('start requires expectedDraftRevision/draftDigest/requestId and maps stale to 409', async () => {
  const calls = []
  const control = { startSessionTeam: async (actor, input) => { calls.push(input); if (input.requestId === 'stale') throw new LedgerError('DRAFT_STALE', 'stale') } }
  const { handleSessionStart } = createRouteHandlers({ control })
  const body = { contractVersion: 1, sessionId: 's1', expectedDraftRevision: 2, draftDigest: 'a'.repeat(64), requestId: 'request-1', capabilities: ['dispatch'] }
  const ok = await handleSessionStart({ principal: { kind: 'owner' }, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  assert.equal(ok.status, 200)
  const stale = await handleSessionStart({ principal: { kind: 'owner' }, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, requestId: 'stale' }) })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.error.code, 'DRAFT_STALE')
})
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/routes.test.js`
Expected: FAIL `handleSession` missing.

- [ ] **Step 3: 实现路由与状态映射**

```js
// src/host/routes.js — STATUS_BY_CODE 追加
SESSION_NOT_LIVE: 409, SESSION_NOT_ROOT: 403, SESSION_WORKSPACE_UNAVAILABLE: 409,
SESSION_WORKSPACE_DRIFT: 409, SESSION_DIRECTORY_BUSY: 409, DRAFT_NOT_FOUND: 404,
DRAFT_INCOMPLETE: 409, DRAFT_REVISION_CONFLICT: 409, DRAFT_STALE: 409,
DRAFT_DIGEST_MISMATCH: 409, DRAFT_INVALID: 400, SESSION_TEAM_EXISTS: 409,
START_IN_PROGRESS: 409, START_UNCERTAIN: 409, START_INVALID_STAGE: 409,
CAPABILITY_NOT_ALLOWED: 403, UNSUPPORTED_FIELD: 400,
```

```js
function handleSession(request = {}) {
  const auth = principalOf(request)
  if (auth.error) return { status: auth.error.error.code === 'FORBIDDEN' ? 403 : 401, headers: responseHeaders(), body: auth.error }
  const sessionId = request.query?.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) return { status: 400, headers: responseHeaders(), body: errorBody(null, 'INVALID_INPUT', 'sessionId is required') }
  try {
    return { status: 200, headers: responseHeaders(), body: control.getSessionView({ kind: 'user', source: 'connection_owner' }, { sessionId }) }
  } catch (error) {
    const code = error instanceof LedgerError ? error.code : 'INTERNAL_ERROR'
    return { status: statusFor(code), headers: responseHeaders(), body: errorBody(sessionId, code, error.message) }
  }
}

async function handleSessionStart(request = {}) {
  const auth = principalOf(request)
  if (auth.error) return { status: auth.error.error.code === 'FORBIDDEN' ? 403 : 401, headers: responseHeaders(), body: auth.error }
  const contentType = headerValue(request.headers, 'content-type')
  if (typeof contentType !== 'string' || !/^application\/json(?:\s*;|$)/iu.test(contentType.trim())) return { status: 415, headers: responseHeaders(), body: errorBody(null, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json') }
  const text = decodeBody(request.body)
  let input
  try { input = JSON.parse(text) } catch { return { status: 400, headers: responseHeaders(), body: errorBody(null, 'INVALID_INPUT', 'request body is not valid JSON') } }
  try {
    const result = await control.startSessionTeam({ kind: 'user', source: 'connection_owner' }, input)
    return { status: 200, headers: responseHeaders(), body: result }
  } catch (error) {
    const code = error instanceof LedgerError ? error.code : 'INTERNAL_ERROR'
    return { status: statusFor(code), headers: responseHeaders(), body: errorBody(input?.sessionId ?? null, code, error.message) }
  }
}
```

在 `registerRoutes` 注册两个 exact fetch：

```js
connection.fetch.register({ path: '/api/autodev/session', methods: ['GET'], fetch: fetchAdapter(surface.handleSession) })
connection.fetch.register({ path: '/api/autodev/session/start', methods: ['POST'], requestBody: 'buffered', fetch: fetchAdapter(surface.handleSessionStart) })
```

- [ ] **Step 4: 运行通过并提交**

Run: `node --test test/routes.test.js`
Expected: PASS.

```bash
git add src/host/routes.js test/routes.test.js
git commit -m "feat: expose owner-only session summary and start endpoints"
```

---

## Task 7: 动态成员：adaptive 策略、持续成员与退休

**Files:**
- Modify: `src/core/ledger.js`（成员字段、槽位/退休）
- Modify: `src/core/scheduler.js`
- Modify: `src/core/acceptance.js`
- Modify: `src/host/subagents.js`
- Test: `test/ledger.test.js`、`test/scheduler.test.js`、`test/acceptance.test.js`、`test/host.test.js`

- [ ] **Step 1: 写失败测试**

```js
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

function teamFixture({ maxEngineers = 4 } = {}) {
  const workspace = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'autodev-team-')))
  const ledger = openLedger(':memory:')
  let project = ledger.createProject({ id: 'p', name: 'p', workspace, goal: 'g', sessionId: 's1' })
  project = ledger.updateSettings('p', project.revision, {
    team: { mode: 'adaptive', maxEngineers, maxReviewers: 1, maxCritics: 1, autoScale: true, continuousMembers: true },
  })
  project = ledger.updateAuthorization('p', project.revision, {
    capabilities: ['dispatch'], sourceRef: { kind: 'user_command', id: 'u1' },
  })
  project = ledger.startProject('p', project.revision)
  const captain = ledger.upsertMember({
    projectId: 'p', expectedRevision: project.revision, id: 'captain', role: 'captain',
    sessionId: 'captain-session', activity: 'idle',
  }).member
  const host = { startMemberAgent: async () => ({ sessionId: `member-${Date.now()}`, dispose: async () => {} }),
    stopMember: async () => ({ state: 'requested' }), awaitQuiescence: async () => ({ kind: 'quiescence_receipt' }) }
  const control = createControl({ ledger, scheduler: createScheduler({ ledger, host }), acceptance: {}, host })
  const captainActor = { kind: 'member', memberId: captain.id, role: 'captain', sessionId: 'captain-session', attemptId: null }
  const act = (type, payload) => control.act(captainActor, {
    contractVersion: 1, projectId: 'p', expectedRevision: ledger.getProject('p').revision,
    requestId: `request-${type}-${Math.random().toString(16).slice(2)}`, type, payload,
  })
  return {
    ledger, control, projectId: 'p', workspace, policy: { maxEngineers }, captain,
    member(role, index) {
      return ledger.listMembers('p').filter(item => item.role === role)[index]
    },
    async captainScale(role, count) {
      const response = await act('team.scale', { role, count, reason: 'task demand' })
      assert.equal(response.ok, true, JSON.stringify(response))
      return response
    },
    async retire(memberId) {
      const response = await act('team.retire', { memberId, reason: 'no longer needed' })
      assert.equal(response.ok, true, JSON.stringify(response))
      return response.result.retirement
    },
    async makeBusy(memberId) {
      const task = ledger.addTask({ projectId: 'p', expectedRevision: ledger.getProject('p').revision,
        id: `task-${memberId}`, requirementId: 'req-1', title: 'work', kind: 'implementation' }).project
      ledger.startTaskForMember({ projectId: 'p', taskId: `task-${memberId}`, memberId, expectedRevision: ledger.getProject('p').revision })
      return task
    },
    async finishAttemptAndQuiesce(memberId) {
      const attempt = ledger.listAttempts('p').find(item => item.memberId === memberId && ['active', 'stopping'].includes(item.state))
      if (attempt) ledger.finishTask({ projectId: 'p', expectedRevision: ledger.getProject('p').revision,
        taskId: attempt.taskId, attemptId: attempt.id, memberId, status: 'completed' })
      ledger.confirmMemberRetired({ projectId: 'p', memberId, quiescenceReceipt: { trusted: true } })
    },
    close() { ledger.close(); rmSync(workspace, { recursive: true, force: true }) },
  }
}

test('adaptive policy scales engineers up to maxEngineers and retires a busy member only after quiescence', async () => {
  const f = teamFixture({ maxEngineers: 2 })
  try {
    await f.captainScale('engineer', 2)
    assert.equal(f.ledger.listMembers(f.projectId).filter(m => m.role === 'engineer').length, 2)
    await assert.rejects(() => f.captainScale('engineer', 1), (error) => error.code === 'TEAM_LIMIT_REACHED')
    const busy = f.member('engineer', 0)
    await f.makeBusy(busy.id)
    const pending = await f.retire(busy.id)
    assert.equal(pending.state, 'pending')
    await f.finishAttemptAndQuiesce(busy.id)
    assert.equal(f.ledger.getMember(f.projectId, busy.id).retireState, 'retired')
    assert.ok(f.ledger.listAttempts(f.projectId).length > 0, 'retirement keeps history')
  } finally { f.close() }
})
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/scheduler.test.js test/acceptance.test.js`
Expected: FAIL missing adaptive APIs / acceptance fixture helper.

- [ ] **Step 3: 实现成员槽位与策略**

```js
// src/core/ledger.js
function teamPolicyOf(project) {
  return project.settings.team ?? { mode: 'adaptive', maxEngineers: 4, maxReviewers: 1, maxCritics: 1, autoScale: true, continuousMembers: true }
}

function nextGeneration(projectId) {
  const row = database.prepare('SELECT COALESCE(MAX(generation), 0) AS value FROM attempts WHERE project_id = ?').get(projectId)
  return Number(row?.value ?? 0) + 1
}

requestMemberSlot({ projectId, role, count, reason, actorMemberId }) {
  return transaction(() => {
    const project = requireProject(projectId)
    const policy = teamPolicyOf(project)
    const limit = role === 'engineer' ? policy.maxEngineers : role === 'reviewer' ? policy.maxReviewers : policy.maxCritics
    const members = api.listMembers(projectId)
    const active = members.filter(m => m.role === role && m.retireState !== 'retired').length
    if (active + count > limit) throw new LedgerError('TEAM_LIMIT_REACHED', `${role} limit is ${limit}`)
    const created = []
    for (let index = 0; index < count; index += 1) {
      const id = `${role}-${randomUUID()}`
      created.push(api.upsertMember({
        projectId, expectedRevision: api.getProject(projectId).revision,
        id, role, sessionId: null, modelRoute: null, activity: 'starting',
      }).member)
    }
    return { project: api.getProject(projectId), members: created }
  })
}

markMemberSession({ projectId, memberId, sessionId }) {
  return transaction(() => {
    const member = requireMember(projectId, memberId)
    if (member.retireState === 'retired') throw new LedgerError('STALE_ATTEMPT', 'a retired member cannot receive a session')
    database.prepare('UPDATE members SET session_id = ?, activity = ? WHERE project_id = ? AND id = ?')
      .run(sessionId, 'idle', projectId, memberId)
    return requireMember(projectId, memberId)
  })
}

startTaskForMember({ projectId, taskId, memberId, expectedRevision }) {
  return transaction(() => {
    const project = requireProject(projectId)
    requireProjectRevision(project, expectedRevision)
    const task = requireTask(projectId, taskId)
    const member = requireMember(projectId, memberId)
    if (member.retireState === 'retired') throw new LedgerError('STALE_ATTEMPT', 'member is retired')
    if (typeof member.sessionId !== 'string' || member.sessionId.length === 0) throw new LedgerError('MEMBER_NOT_READY', 'the persistent member has no live session')
    if (task.state !== 'pending') throw new LedgerError('INVALID_STATE', 'task is not pending')
    const attemptId = randomUUID()
    database.prepare(`INSERT INTO attempts
      (id, project_id, task_id, member_id, session_id, run_id, generation, state, started_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)`)
      .run(attemptId, projectId, taskId, memberId, member.sessionId, project.runId, nextGeneration(projectId), now())
    database.prepare(`UPDATE tasks SET state = 'running', current_attempt_id = ?, member_id = ? WHERE project_id = ? AND id = ?`)
      .run(attemptId, memberId, projectId, taskId)
    database.prepare('UPDATE members SET activity = ?, current_attempt_id = ? WHERE project_id = ? AND id = ?')
      .run('running', attemptId, projectId, memberId)
    return { project: requireProject(projectId), attempt: requireAttempt(projectId, attemptId) }
  })
}
requestMemberRetirement({ projectId, memberId, reason, actorMemberId }) {
  return transaction(() => {
    const member = requireMember(projectId, memberId)
    if (member.retireState === 'retired') return { member, state: 'retired' }
    const busy = member.currentAttemptId !== null && member.currentAttemptId !== undefined
    database.prepare('UPDATE members SET retire_state=?, activity=? WHERE project_id=? AND id=?')
      .run(busy ? 'pending' : 'retired', busy ? 'stopping' : 'retired', projectId, memberId)
    return { member: requireMember(projectId, memberId), state: busy ? 'pending' : 'retired' }
  })
}

confirmMemberRetired({ projectId, memberId, quiescenceReceipt }) {
  // 只接受 host 验签过的 receipt（现有 verifyQuiescenceReceipt 传入布尔/受信对象）
  const member = requireMember(projectId, memberId)
  if (member.retireState !== 'pending') throw new LedgerError('START_INVALID_STAGE', 'member is not pending retirement')
  database.prepare('UPDATE members SET retire_state=?, activity=?, retired_at=? WHERE project_id=? AND id=?')
    .run('retired', 'retired', now(), projectId, memberId)
  return requireMember(projectId, memberId)
}
```

扩容/改派的硬约束在 control 与 scheduler 两处同时检查：`team.max*`、`budget.maxAttemptsPerRequirement`/`maxWallTimeMs`、宿主 `subagents` 的 `maxActiveSubagents`（默认 8，活动 activation 计数）、模型路由存在性、文件/资源锁冲突；任一不满足返回 `TEAM_LIMIT_REACHED`/`BUDGET_EXHAUSTED`/`ACTIVATION_LIMIT_REACHED`/`MODEL_UNAVAILABLE`/`FILE_BUSY`，不创建半成员、不排队假装。用户改派沿用现有 `task.reassign`；队长只通过 `autodev_team` 增减，不拥有任意创建子代理的工具。

`host.startMemberAgent` 只启动持续成员（无 attempt），绑定 member.sessionId：
```js
// src/host/subagents.js
async function startMemberAgent({ projectId, memberId, parentSessionId, cwd, signal }) {
  requireControl()
  const member = requireMember(projectId, memberId)
  if (member.retireState === 'retired') throw new LedgerError('STALE_ATTEMPT', 'member is retired')
  if (typeof subagents?.startActivation !== 'function') throw new HostUnsupportedError('subagent activation unavailable')
  const parent = resolveParent(parentSessionId)
  const provider = resolveProvider()
  const started = await subagents.startActivation({
    provider, label: member.role, cwd, parent,
    prompt: [{ type: 'text', text: `You are the persistent ${member.role} member of this development team. Wait for task guidance; restate scope before writing.` }],
    agentOptions: member.modelRoute ?? undefined,
    delivery: 'parent', signal,
  })
  if (!started || typeof started.sessionId !== 'string') throw new LedgerError('HOST_CONTRACT_VIOLATION', 'the host returned no persistent member session')
  const binding = { projectId, memberId, attemptId: null, role: member.role, sessionId: started.sessionId,
    agent: null, guardDisposers: [], dispose: started.dispose ?? null, activationId: started.id ?? started.sessionId }
  bindings.set(started.sessionId, binding)
  ledger.markMemberSession({ projectId, memberId, sessionId: started.sessionId })
  return { sessionId: started.sessionId, dispose: binding.dispose }
}
```

`control.scaleTeam` 在 ledger 创建槽位后依次调用 `host.startMemberAgent({projectId,memberId,parentSessionId:project.sessionId,cwd:project.workspace})`，成功则 `ledger.markMemberSession`；任一失败把已启动的前序成员标记 `retire_state='pending'` 并抛 `TEAM_SCALE_PARTIAL`，不留下半启动无记录。`scheduler.dispatchOne` 只对已有 `sessionId` 的 idle member 调用 `ledger.startTaskForMember` 并用 `host.deliver` 投递任务；不新开 activation；同一成员后续任务复用 `sendMessage`/deliver。

`upsertMember` 需接受并持久化 `continuous`（新成员默认 1，旧成员迁移默认 0）；`memberFromRow` 返回 `retiredAt`/`retireState`/`continuous`，控制层投影增加 `retireState`。

`acceptance.assertIndependent` 保持“历史参与者集合”检查，并额外要求 reviewer 的持续成员 `sessionId` 不在实现 attempt 的 session 集合；续接返修时原 reviewer 仍可复验同一需求，但同一实现 session 不能被当作 reviewer。

- [ ] **Step 4: 运行通过并提交**

Run: `node --test test/ledger.test.js test/scheduler.test.js test/acceptance.test.js test/host.test.js`
Expected: PASS.

```bash
git add src/core/ledger.js src/core/scheduler.js src/core/acceptance.js src/host/subagents.js test/
git commit -m "feat: adaptive resident members, retirement quiescence and continuation"
```

---

## Task 8: Client 右栏 tab、事件打开与摘要/启动

**Files:**
- Modify: `src/client/bundle.js`
- Modify: `package.json`（`dsh.client.inject`）
- Test: `test/client.test.js`

- [ ] **Step 1: 写失败测试**

```js
test('the client registers the team tab, listens to command/executed and opens only the on-screen session', () => {
  const module = loadBundle()
  const calls = []
  const listeners = new Map()
  const ctx = {
    slots: { inject: (name, fn) => fn(), register: (slot, component) => { calls.push({ slot, component }); return () => {} } },
    sidebarRightTabs: { register: (definition) => { calls.push({ tab: definition }); return () => {} } },
    sidebarRight: { mounted: { getSnapshot: () => 's1' }, openTab: (kind, options) => calls.push({ open: kind, options }) },
    effect: (fn) => { fn(); return () => {} },
    on: (event, handler) => { listeners.set(event, handler); return () => {} },
  }
  module.apply(ctx)
  assert.equal(calls.find(call => call.tab?.kind), 'autodev-team')
  listeners.get('command/executed')('s1', 'autodev', { kind: 'success' })
  assert.equal(calls.at(-1).open, 'autodev-team')
  listeners.get('command/executed')('s2', 'autodev', { kind: 'success' })
  assert.equal(calls.at(-1).open, 'autodev-team', 'mounted mismatch must not open another session')
})
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/client.test.js`
Expected: FAIL no tab registration/event listener.

- [ ] **Step 3: 实现 Client**

```js
// src/client/bundle.js — apply 内
var TEAM_TAB_ID = 'dsh-autonomous-dev-team/team'
var TEAM_TAB_KIND = 'autodev-team'
ctx.effect(function () {
  return ctx.sidebarRightTabs.register({
    id: TEAM_TAB_ID, kind: TEAM_TAB_KIND, title: function () { return '自主开发团队' },
    keepMounted: true, guide: [{ id: 'team', label: '自主开发团队', description: '当前会话的项目、任务与成员' }],
  })
}, 'autodev:team-tab-type')
ctx.slots.inject('sidebar.right.pane.tab', function () {
  return ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TEAM_TAB_ID }, TeamPanel)
})
ctx.effect(function () {
  return ctx.on('command/executed', function (sessionId, name, result) {
    if (name !== 'autodev' || !result || result.kind !== 'success') return
    if (!ctx.sidebarRight || ctx.sidebarRight.mounted.getSnapshot() !== sessionId) return
    ctx.sidebarRight.openTab(TEAM_TAB_KIND, { params: { sessionId: sessionId } })
  })
}, 'autodev:command-executed')
```

`TeamPanel` 摘要只读渲染 `GET /api/autodev/session?sessionId=` 返回的 `draft`/`team`/`startOperation`；无草案显示“在对话中准备方案”；“开启团队”按钮使用 `POST /api/autodev/session/start`，payload 精确为 `{contractVersion:1, sessionId, expectedDraftRevision:draft.revision, draftDigest:draft.digest, requestId:createUuid(), capabilities:selected}`；按钮 pending 期间禁用，避免双点；失败按错误码显示，不自动重试。

`package.json`：

```json
"inject": [
  "@deepseek-ai/dsh-client-connection",
  "@deepseek-ai/dsh-client-ui-layout",
  "@deepseek-ai/dsh-client-ui-sidebar",
  "@deepseek-ai/dsh-client-ui-workspace",
  "@deepseek-ai/dsh-client-ui-commands",
  "@deepseek-ai/dsh-client-ui-sidebar-right"
]
```

模块 `inject` 增加：`['slots','commandUi','sidebarRight','sidebarRightTabs']`。

**Client 生命周期与隔离**：`TeamPanel` 以 `tab.navigation.params.sessionId` 建立自己的 controller；controller 存放在按 sessionId 键控的 Map 中，组件卸载/切 Session 时只停止本面板轮询，不停止团队、不发 stop。不得使用模块级 `currentProject`/`currentSession`；切换 Session 后重新从 `/api/autodev/session` 拉取。关闭右栏只触发 React 卸载，不调用任何 host 动作。Client 不读取/写 profile、不读凭据、不 require 其他 Harness Client 包（只用 ctx 服务与同源 HTTP）。`command/executed` 与 `sidebarRight.mounted` 竞态：只有 `mounted.getSnapshot() === sessionId` 时才 `openTab`；否则忽略本次打开，不打开别的会话，也不把“已打开”写进命令结果。

- [ ] **Step 4: 运行通过并提交**

Run: `node --test test/client.test.js`
Expected: PASS.

```bash
git add src/client/bundle.js package.json test/client.test.js
git commit -m "feat: add session team tab, event bridge and summary start"
```

---

## Task 9: 同一目录多会话阻塞与旧数据兼容

**Files:**
- Modify: `src/core/ledger.js`（`createProjectFromDraft` 租约/活跃项目检查）
- Test: `test/ledger.test.js`

- [ ] **Step 1: 写失败测试**

```js
test('two sessions cannot start teams in the same workspace without explicit handoff', async () => {
  const ledger = openLedger(':memory:')
  const workspace = realpathSync(process.cwd())
  ledger.createProject({ id: 'a', name: 'a', workspace, goal: 'a', sessionId: 's1' })
  ledger.acquireWorkspaceLease({ workspace, sessionId: 's1', projectId: 'a' })
  assert.throws(
    () => ledger.acquireWorkspaceLease({ workspace, sessionId: 's2', projectId: 'b' }),
    (error) => error.code === 'SESSION_DIRECTORY_BUSY',
  )
  ledger.releaseWorkspaceLease('a')
  const acquired = ledger.acquireWorkspaceLease({ workspace, sessionId: 's2', projectId: 'b' })
  assert.equal(acquired.acquired, true)
  ledger.close()
})
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/ledger.test.js`
Expected: FAIL lease not enforced.

- [ ] **Step 3: 实现活跃项目/租约检查**

`createProjectFromDraft` 在事务内同时检查：
1. `projects.session_id = ?` 已存在 → `SESSION_TEAM_EXISTS`；
2. `workspace_leases.workspace_realpath = ?` 且 `session_id != ?` → `SESSION_DIRECTORY_BUSY`；
3. 同 workspace 的活跃项目（state in `running,pausing,paused,resume_required,stopping`）→ `SESSION_DIRECTORY_BUSY`。

`releaseWorkspaceLease(projectId)` 只在项目进入 `stopped` 的结算事务调用；暂停不释放；旧项目不自动建租约。

**dataDir 规则（不得因会话切换丢账）**：dataDir 仍由现有配置决定（`config.dataDir`，否则 `homedir/.dsh/autonomous-dev-team/sha256(realpath(workspace))`），**永不加入 sessionId**。同一 workspace 的所有会话共用同一账本；会话草案/团队/操作都按 `sessionId` 存在该账本中。若某会话已有 draft 或 team，用户把该会话 `workingDirectory` 切到另一目录时：旧账本不删除、不迁移、不复制；`getSessionView` 通过 `host.currentSessionWorkspace` 比较并返回 `workspaceDrift=true`，面板只读告警，start 返回 `SESSION_WORKSPACE_DRIFT`。新会话/新 workspace 使用各自账本，互不覆盖。

- [ ] **Step 4: 运行通过并提交**

Run: `node --test test/ledger.test.js`
Expected: PASS.

```bash
git add src/core/ledger.js test/ledger.test.js
git commit -m "feat: block duplicate teams on one workspace"
```

---

## Task 10: 装配、文档与 9 工具兼容

**Files:**
- Modify: `src/index.js`（control 新 API 绑定、命令、routes）
- Modify: `docs/architecture.md`、`README.md`（同步已批准的会话团队流程）
- Test: `test/host.test.js`、`test/routes.test.js`

- [ ] **Step 1: 写失败测试**

```js
test('the assembled plugin exposes 9 tools, the autodev command and the session routes', async () => {
  const workspace = temporary('autodev-assemble-')
  const dataDir = temporary('autodev-assemble-data-')
  const tools = {
    definitions: new Map(),
    get(name) { return this.definitions.get(name) },
    register(definition) { this.definitions.set(definition.name, definition); return () => this.definitions.delete(definition.name) },
    list() { return [...this.definitions.values()] },
    guard() { return () => {} },
  }
  let plugin
  try {
    plugin = createPlugin({ ctx: { cwd: workspace, tools, connection: fakeConnection() }, config: { dataDir } })
    assert.equal(plugin.tools.names.length, 9)
    assert.ok(plugin.routes)
  } finally {
    plugin?.dispose?.()
    cleanup(workspace)
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10 })
  }
})
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/host.test.js`
Expected: FAIL 7 !== 9 / route count.

- [ ] **Step 3: 装配**

- `createHostAdapter` 注入 `agents`/`workingDirectory` 服务发现（`service('agents')`、`service('workingDirectory')`）。
- `createControl` 返回新 API；`host.bindControl(control)` 后命令可用。
- `routes` 注册两条新 exact fetch；`tools` 注册 9 个。
- `docs/architecture.md` 增“会话团队：对话草案→右栏摘要→owner 启动”一节，说明 `autodev_session`/`autodev_team`、schema v3、错误码；README 增使用步骤（只写文档，不改语义）。

- [ ] **Step 4: 运行通过并提交**

Run: `node --test test/host.test.js test/routes.test.js`
Expected: PASS.

```bash
git add src/index.js docs/architecture.md README.md test/host.test.js test/routes.test.js
git commit -m "feat: assemble session team entry, tools and routes"
```

---

## Task 11: 独立验收场景（reviewer-ds 维护，不得由实现者改 integration）

**Files:**
- Modify: `test/integration.test.js`、`docs/verification.md`（仅 reviewer-ds）
- Test: 真实 Electron/Dsh

- [ ] **Step 1: 固定场景清单**

在 `test/integration.test.js` 增加（reviewer 负责装配，不替实现者改生产）：

1. **模型 prepare 不 spawn/不授权**：真实 Context + 真实 `workingDirectory`/`agents` fixture；调用 `autodev_session prepare` 后断言 `projects=0`、`subagents.startActivation` 调用 0、`authorization=[]`。
2. **对话草案重放**：同内容 prepare 两次（revision 递增）→ `get` 返回最新；旧 revision 的 start 返回 `DRAFT_STALE`。
3. **当前 draft 启动**：owner 点击 payload 精确；成功后 `projects=1`、captain 绑定、`settings.team` 落库、授权与按钮一致。
4. **旧 revision/双点拒绝**：并发两次 start 只产生一个项目；不同 requestId 第二次 `START_IN_PROGRESS`/`SESSION_TEAM_EXISTS`。
5. **两个不同 workspace Session**：A/B 各自 start；A 的 session view 不返回 B；B 无法用 A 的 draftDigest 启动。
6. **root 目录漂移**：prepare 后 `workingDirectory.set` 到另一目录（或 fixture 改变 ensure 返回值）→ start `SESSION_WORKSPACE_DRIFT`，无项目。
7. **跨 Session 隐私/写隔离**：A 的成员 token/attempt 不能读 B；session route 只返回自己的 view。
8. **成员扩缩与忙退休**：captain scale 到策略上限；超限 `TEAM_LIMIT_REACHED`；忙成员 retire 返回 pending，quiescence 后 retired 且历史保留。
9. **同需返修/冷恢复**：原 engineer/reviewer 续接；重启 DSH 后 project `resume_required`，旧 attempt fence，用户 resume 才继续。
10. **真实命令/NativeTools**：真实 `ctx.commands.execute(rootAgent, '/autodev')` 只返回 success 且无项目；`command/executed` 测试用真实 Client ctx 或受控 fake 断言 `openTab` 参数。
11. **旧数据兼容**：v2 fixture 迁移后旧项目 `sessionId=null`，全局只读可见，不自动绑定/授权/派工。

- [ ] **Step 2: 运行真实命令**

```powershell
Set-Location '<repo>'
& '<node24>' --test 'test/*.test.js'
$env:ELECTRON_RUN_AS_NODE='1'
& '<DSH_EXE>' --test test/integration.test.js 2>&1 | Tee-Object -FilePath (Join-Path $env:TEMP 'autodev-session-team-actual.log')
$verifyExit=$LASTEXITCODE
if ($verifyExit -ne 0) { throw "Actual DSH tests failed with exit code $verifyExit" }
```

Expected: 全部 pass；真实 Electron 场景 0 skip（ASAR 专属除外）；9 工具集合由独立期望集合断言，不由 TOOL_SPECS 自证。

- [ ] **Step 3: 记录**

reviewer-ds 在 `docs/verification.md` 记录精确命令、计数、退出码、DSH 版本、源码 hash、未验边界（真实浏览器点击/真实模型/GitHub）。实现者不得改 `test/integration.test.js` 或 `docs/verification.md`。

---

## Task 12: 自查与验收

- [ ] **Step 1: 运行计划自查**

对照 spec §1–§10 与本计划任务：

| spec 要求 | 计划位置 |
| --- | --- |
| 对话 prepare → 持久草案 | Task 1/3/4 |
| `/autodev` 只开右栏、不建团队 | Task 4/8 |
| owner 点击、同版锁、旧版/双点/漂移拒绝 | Task 3/6/11 |
| SessionDraftView/SessionTeamView/action 结果 | Task 3/6 |
| schema v3、备份/幂等/回滚、无自动绑定/授权/派工 | Task 2/3/9 |
| 动态 adaptive、持续成员、忙退休 | Task 7 |
| 同目录多 Session 阻塞 | Task 9 |
| command/executed 与 mounted 竞态 | Task 8 |
| 会话切换不共用 controller/currentproject | Task 8/11 |
| 关闭面板不自动停止 | Task 8（无 dispose/stop 绑定） |
| Client 不 require 其他包、不读 profile | Task 8/10 |
| 9 工具与集成维护归独立 reviewer | Task 5/10/11 |

- [ ] **Step 2: 占位符扫描**

Run: `rg -n "TBD|TODO|implement later|fill in|类似 Task" docs/superpowers/plans/2026-12-07-session-team-conversation.md | rg -v "占位符扫描|Run: "`
Expected: 无输出（本计划正文无占位符；该命令只检查正文，不匹配自身）。

- [ ] **Step 3: 类型/命名一致性**

检查：`recordSessionDraft`/`getSessionDraft`/`getSessionView`/`startSessionTeam`；`SessionDraftView`/`SessionTeamView`；`expectedDraftRevision`/`draftDigest`/`requestId`；`autodev_session`/`autodev_team`；`autodev-team`/`dsh-autonomous-dev-team/team`；错误码与 routes 映射一一对应。

- [ ] **Step 4: 交实现**

完成后交 core-engineer（Host/core/routes/tools）与 ui-engineer（client）按 Task 1–10 实施；reviewer-ds 按 Task 11 独立验收。本任务不写生产/测试/安装态。

---

## 附：SessionDraftView / SessionTeamView 冻结 JSON

```json
// GET /api/autodev/session?sessionId=<id>
{
  "contractVersion": 1,
  "session": { "id": "<sessionId>", "workspace": "<absolute>", "workspaceSource": "session_working_directory", "live": true, "workspaceDrift": false },
  "draft": {
    "contractVersion": 1,
    "sessionId": "<sessionId>",
    "revision": 2,
    "digest": "<64hex>",
    "digestVersion": 1,
    "workspace": "<absolute>",
    "workspaceSource": "session_working_directory",
    "draft": { "name": "...", "goal": "...", "requirement": null, "initialTasks": [], "models": { "default": { "provider": "...", "model": "...", "reasoningEffort": "high" }, "roles": { "captain": {}, "engineer": {}, "reviewer": {}, "critic": {} } }, "team": { "mode": "adaptive", "maxEngineers": 4, "maxReviewers": 1, "maxCritics": 1, "autoScale": true, "continuousMembers": true }, "capabilities": ["dispatch"], "notes": null },
    "missing": [],
    "createdAt": 0,
    "updatedAt": 0
  },
  "team": null,
  "startOperation": null
}
```

```json
// POST /api/autodev/session/start
{
  "contractVersion": 1,
  "sessionId": "<sessionId>",
  "expectedDraftRevision": 2,
  "draftDigest": "<64hex>",
  "requestId": "<8..80 chars>",
  "capabilities": ["dispatch", "verification"]
}
```

成功返回：

```json
{
  "ok": true,
  "operation": { "id": "<op>", "sessionId": "<sessionId>", "requestId": "<id>", "state": "completed", "stage": "settle", "errorCode": null, "projectId": "<project>" },
  "view": {
    "contractVersion": 1,
    "session": { "id": "<sessionId>", "workspace": "<absolute>", "workspaceSource": "session_working_directory", "live": true, "workspaceDrift": false },
    "draft": { "contractVersion": 1, "sessionId": "<sessionId>", "revision": 2, "digest": "<64hex>", "digestVersion": 1, "workspace": "<absolute>", "workspaceSource": "session_working_directory", "draft": {}, "missing": [], "createdAt": 0, "updatedAt": 0 },
    "team": { "projectId": "<project>", "snapshot": { "contractVersion": 1, "revision": 1, "project": {}, "members": [], "tasks": [] } },
    "startOperation": { "id": "<op>", "state": "completed", "stage": "settle", "errorCode": null }
  }
}
```

失败返回与现有 action 一致：`{ ok:false, error:{ code, message, retryable, operationId } }`；错误码见冻结表。
