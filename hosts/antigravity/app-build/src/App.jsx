import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  App as McpApp,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps'
import avatars from './avatars.json'
import {
  CAPABILITY_LABELS,
  CORE_ROLE_META,
  PLAN_STEP_LABELS,
  PROJECT_STATE_LABELS,
  TABS,
  TASK_KIND_ICONS,
  TASK_KIND_LABELS,
  TASK_STATE_LABELS,
  buildMemberActivityFeed,
  buildSddTraceability,
  buildShortLabelMaps,
  buildTaskDagLayout,
  buildTaskSegments,
  canPauseProject,
  canResumeProject,
  canStopProject,
  collectPendingDecisions,
  describeNextStep,
  describeResumeWorkspaceReview,
  describeStartOperation,
  describeWorkspaceCoverage,
  detectStalledTasks,
  extractActionError,
  extractWorkspaceReview,
  filterTasks,
  humanizeStepText,
  listUnsettledAttempts,
  normalizeMemberDisplay,
  relatedTaskIds,
  resolveRequirementDisplayState,
  resolveTaskExecutorId,
  toWorkspaceFileUri,
  truncateDisplayWidth,
  workspaceDisplayName,
} from './view-model.js'
import { CriterionStatusDetails } from './CriterionStatusDetails.js'

function newRequestId(prefix = 'ui') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
}

function formatWorkspaceCheckSide(side) {
  if (!side) return '未记录（插件重启或缺少基线）'
  const head = side.head.length > 12 ? side.head.slice(0, 12) : side.head
  return `${side.branch} · ${head} · ${side.count} 处未提交或已暂存变更`
}

function formatShortTime(iso) {
  if (!iso) return ''
  try {
    return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
  } catch {
    return ''
  }
}

function applyHostContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return
  if (ctx.theme === 'dark' || ctx.theme === 'light') {
    applyDocumentTheme(ctx.theme)
  }
  if (ctx.styles?.variables && typeof ctx.styles.variables === 'object') {
    applyHostStyleVariables(ctx.styles.variables)
  }
  if (typeof ctx.styles?.css?.fonts === 'string' && ctx.styles.css.fonts.length > 0) {
    applyHostFonts(ctx.styles.css.fonts)
  }
}

function Portrait({ role, size = 44 }) {
  const src = avatars[role] ?? null
  const label = CORE_ROLE_META[role]?.label ?? role
  const radius = size >= 44 ? 13 : 10
  return (
    <div
      className={`ad-portrait ${role}`}
      style={{ width: size, height: size, borderRadius: radius }}
      aria-label={label}
    >
      {src ? <img src={src} alt={label} width={size} height={size} /> : <span>{label.slice(0, 1)}</span>}
    </div>
  )
}

function TaskDagView({ tasks, attempts, labelMaps, onSelectTask }) {
  const [hoverId, setHoverId] = useState(null)
  const layout = useMemo(() => buildTaskDagLayout(tasks, labelMaps, attempts), [tasks, labelMaps, attempts])
  const related = useMemo(
    () => (hoverId ? relatedTaskIds(hoverId, tasks) : null),
    [hoverId, tasks],
  )

  if (layout.nodes.length === 0) {
    return (
      <div className="ad-card" style={{ textAlign: 'center', padding: 18 }}>
        <div style={{ fontWeight: 700 }}>暂无任务（0 项）</div>
        <div className="ad-muted ad-small" style={{ marginTop: 4 }}>独立队长尚未注册任务，此处如实展示为空。</div>
      </div>
    )
  }

  return (
    <div className="ad-card">
      <div className="ad-card-hd">
        <span style={{ fontWeight: 700 }}>⑂ 任务依赖</span>
        <span className="ad-muted ad-small">
          {layout.hasDependencies ? '从左到右解锁 · 悬停高亮依赖链' : '无前置依赖 · 点击查看详情'}
        </span>
      </div>
      <div className="ad-dag-scroll">
        <div className="ad-dag-canvas" style={{ width: layout.width, height: layout.height }}>
          <svg
            className="ad-dag-svg"
            width={layout.width}
            height={layout.height}
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            aria-hidden="true"
          >
            {layout.edges.map((e) => {
              const isHighlighted = related ? (related.has(e.fromId) && related.has(e.toId)) : false
              const isDimmed = related ? !isHighlighted : false
              return (
                <path
                  key={e.id}
                  d={e.path}
                  className={`ad-dag-edge${isHighlighted ? ' highlighted' : ''}${isDimmed ? ' dimmed' : ''}`}
                />
              )
            })}
          </svg>
          {layout.nodes.map((node) => {
            const t = node.task
            const st = TASK_STATE_LABELS[t.state] ?? { text: t.state, tone: '' }
            const isDashed = ['review', 'verification', 'critic'].includes(t.kind)
            const isDimmed = related ? !related.has(node.id) : false
            const isFocused = hoverId === node.id
            const kindIcon = TASK_KIND_ICONS[t.kind] ?? '◆'
            return (
              <button
                type="button"
                key={node.id}
                className={`ad-dag-node${isDashed ? ' dashed' : ''}${st.tone ? ` tone-${st.tone}` : ''}${isFocused ? ' focused' : ''}${isDimmed ? ' dimmed' : ''}`}
                style={{ left: node.x, top: node.y, width: node.w, height: node.h }}
                onMouseEnter={() => setHoverId(node.id)}
                onMouseLeave={() => setHoverId((cur) => (cur === node.id ? null : cur))}
                onFocus={() => setHoverId(node.id)}
                onBlur={() => setHoverId((cur) => (cur === node.id ? null : cur))}
                onClick={() => onSelectTask(t.id)}
                title={`${node.shortId} (${TASK_KIND_LABELS[t.kind] ?? t.kind}) · ${node.memberLabel} · ${st.text}\n${t.title}`}
              >
                <div className="ad-dag-node-top">
                  <span className="ad-dag-id">
                    <span className={`ad-dag-dot ${st.tone || ''}`} />
                    <span>{node.shortId}</span>
                  </span>
                  <span className="ad-dag-role">{kindIcon} {node.memberLabel}</span>
                </div>
                <div className="ad-dag-title">{t.title}</div>
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}

function LiveTrajectoryCard({ member, liveActivity, isRunning, onOpenSession, onSendDirect, busy }) {
  const [quickText, setQuickText] = useState('')
  const steps = Array.isArray(liveActivity?.steps) ? liveActivity.steps : []
  const hasSession = Boolean(member?.sessionId)

  async function handleQuickSend(e) {
    e.preventDefault()
    if (!quickText.trim() || !member) return
    const ok = await onSendDirect(member.id, quickText.trim())
    if (ok) setQuickText('')
  }

  return (
    <div className="ad-card">
      <div className="ad-card-hd">
        <div className="ad-row" style={{ gap: 6 }}>
          {isRunning && <span className="ad-pulse" />}
          <span style={{ fontWeight: 700 }}>{isRunning ? '正在执行实况' : '最近执行轨迹'}</span>
        </div>
        {hasSession && (
          <button
            type="button"
            className="ad-btn sm active"
            onClick={() => onOpenSession(member)}
            title="在主对话中生成可一键跳入该子代理会话的入口"
          >
            ↗ 打开成员会话
          </button>
        )}
      </div>

      {steps.length === 0 ? (
        <div className="ad-muted ad-small" style={{ padding: '4px 0' }}>
          {hasSession
            ? '已绑定宿主会话，等待下一步工具动作写入轨迹…'
            : '该成员尚未启动独立子代理会话，派单后将在此实时显示读写文件与测试动作。'}
        </div>
      ) : (
        <div className="ad-stepper" style={{ marginTop: 6 }}>
          {steps.slice().reverse().slice(0, 6).map((step, i) => {
            const isLatest = i === 0
            const isErr = step.status === 'error'
            const bg = isErr ? 'var(--ad-danger-bg)' : (isLatest && isRunning ? 'var(--ad-accent-bg)' : 'var(--ad-ok-bg)')
            const fg = isErr ? 'var(--ad-danger)' : (isLatest && isRunning ? 'var(--ad-accent)' : 'var(--ad-ok)')
            const sym = isErr ? '!' : (isLatest && isRunning ? '●' : '✓')
            return (
              <div className="ad-step" key={`${step.at || i}-${i}`}>
                <div className="ad-step-rail">
                  <div className="ad-step-circle" style={{ background: bg, color: fg }}>{sym}</div>
                  <div className="ad-step-line" />
                </div>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="ad-row-between" style={{ gap: 6 }}>
                    <span style={{ fontWeight: 600, fontSize: 12 }}>{step.label}</span>
                    {step.at && <span className="ad-muted ad-small">{formatShortTime(step.at)}</span>}
                  </div>
                  {step.detail && (
                    <div className="ad-muted ad-small" style={{ marginTop: 2, wordBreak: 'break-word' }}>
                      {step.detail}
                    </div>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}

      {member && (
        <form onSubmit={handleQuickSend} className="ad-row" style={{ marginTop: 10, flexWrap: 'nowrap' }}>
          <input
            type="text"
            className="ad-input"
            style={{ flex: 1, minWidth: 0 }}
            value={quickText}
            onChange={(e) => setQuickText(e.target.value)}
            placeholder={`向 ${member.displayName} 发送补充指示…`}
          />
          <button type="submit" className="ad-btn sm primary" disabled={busy || !quickText.trim()}>
            发送
          </button>
        </form>
      )}
    </div>
  )
}

export default function App() {
  const appRef = useRef(null)
  const toastTimerRef = useRef(null)
  const [connected, setConnected] = useState(false)
  const [connError, setConnError] = useState(null)
  const [theme, setTheme] = useState('light')
  const [activeTab, setActiveTab] = useState('station')
  const [taskViewMode, setTaskViewMode] = useState('list')
  const [taskFilter, setTaskFilter] = useState('all')
  const [detailMemberId, setDetailMemberId] = useState(null)
  const [detailTaskId, setDetailTaskId] = useState(null)
  const [view, setView] = useState(null)
  const [models, setModels] = useState([])
  const [availableSkills, setAvailableSkills] = useState([])
  const [skillTargetRole, setSkillTargetRole] = useState('engineer')
  const [skillToAdd, setSkillToAdd] = useState('')
  const [conversationId, setConversationId] = useState(null)
  const [liveActivityByMember, setLiveActivityByMember] = useState({})
  const [evidenceOutputs, setEvidenceOutputs] = useState({})
  const [workspaceMemory, setWorkspaceMemory] = useState(null)
  const [workspaceLeaseOwner, setWorkspaceLeaseOwner] = useState(null)
  const [inFlightVerificationAttemptIds, setInFlightVerificationAttemptIds] = useState([])
  const [serverNow, setServerNow] = useState(() => Date.now())
  const [selectedCaps, setSelectedCaps] = useState(null)
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState(null)
  const [workspaceReview, setWorkspaceReview] = useState(null)
  const [workspaceCoverageNotice, setWorkspaceCoverageNotice] = useState(null)
  const [toastText, setToastText] = useState(null)
  const [guidanceText, setGuidanceText] = useState('')
  const [guidanceRecipient, setGuidanceRecipient] = useState('captain')
  const [prNumberInput, setPrNumberInput] = useState('')
  const [mergeShaInput, setMergeShaInput] = useState('')
  const [captainModel, setCaptainModel] = useState('inherit')
  const [engineerModel, setEngineerModel] = useState('inherit')
  const [reviewerModel, setReviewerModel] = useState('inherit')
  const [criticModel, setCriticModel] = useState('inherit')
  const [quiescenceReasons, setQuiescenceReasons] = useState({})
  const [quiescenceChecks, setQuiescenceChecks] = useState({})

  const showToast = useCallback((msg) => {
    setToastText(msg)
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
    toastTimerRef.current = setTimeout(() => setToastText(null), 2800)
  }, [])

  const pollNow = useCallback(async () => {
    const client = appRef.current
    if (!client) return
    try {
      const res = await client.callServerTool({ name: 'specodev_ui_poll', arguments: {} })
      const sc = res?.structuredContent
      if (sc?.ok && sc.view) {
        setView(sc.view)
        if (Array.isArray(sc.models)) setModels(sc.models)
        if (Array.isArray(sc.availableSkills)) setAvailableSkills(sc.availableSkills)
        if (sc.conversationId) setConversationId(sc.conversationId)
        if (sc.liveActivityByMember && typeof sc.liveActivityByMember === 'object') {
          setLiveActivityByMember(sc.liveActivityByMember)
        }
        if (sc.evidenceOutputs && typeof sc.evidenceOutputs === 'object') {
          setEvidenceOutputs(sc.evidenceOutputs)
        }
        if (sc.workspaceMemory && typeof sc.workspaceMemory === 'object') {
          setWorkspaceMemory(sc.workspaceMemory)
        }
        setWorkspaceLeaseOwner(sc.workspaceLeaseOwner ?? null)
        setInFlightVerificationAttemptIds(Array.isArray(sc.inFlightVerificationAttemptIds) ? sc.inFlightVerificationAttemptIds : [])
        if (Number.isFinite(sc.serverNow)) {
          setServerNow(sc.serverNow)
        } else {
          setServerNow(Date.now())
        }
        setConnError(null)
      }
    } catch (err) {
      setConnError(err?.message || '同步侧栏状态失败')
    }
  }, [])

  useEffect(() => {
    let disposed = false
    const client = new McpApp(
      { name: 'specodev-panel', version: '0.1.0' },
      {},
      { autoResize: false },
    )
    appRef.current = client

    client.onhostcontextchanged = (ctx) => {
      if (disposed) return
      applyHostContext(ctx)
      if (ctx?.theme) setTheme(ctx.theme)
    }

    client.ontoolresult = (params) => {
      if (disposed) return
      const sc = params?.structuredContent
      if (sc?.view) {
        setView(sc.view)
      } else {
        void pollNow()
      }
    }

    client.connect().then(() => {
      if (disposed) return
      const ctx = client.getHostContext()
      applyHostContext(ctx)
      if (ctx?.theme) setTheme(ctx.theme)
      setConnected(true)
      void pollNow()
    }).catch((err) => {
      if (disposed) return
      setConnError(err?.message || '无法连接 Antigravity 宿主')
    })

    const timer = setInterval(() => {
      if (document.visibilityState === 'visible' && client && !disposed) {
        void pollNow()
      }
    }, 2200)

    const onVis = () => {
      if (document.visibilityState === 'visible' && !disposed) {
        void pollNow()
      }
    }
    document.addEventListener('visibilitychange', onVis)

    return () => {
      disposed = true
      clearInterval(timer)
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
      document.removeEventListener('visibilitychange', onVis)
      try { client.close?.() } catch { /* ignore */ }
    }
  }, [pollNow])

  const draft = view?.draft ?? null
  const team = view?.team ?? null
  const snapshot = team?.snapshot ?? null
  const startOpBanner = useMemo(() => describeStartOperation(view?.startOperation), [view?.startOperation])

  useEffect(() => {
    if (draft?.draft?.capabilities && selectedCaps === null) {
      setSelectedCaps([...draft.draft.capabilities])
    }
  }, [draft, selectedCaps])

  useEffect(() => {
    const roleModels = snapshot?.project?.settings?.roleModels
    if (roleModels) {
      setCaptainModel(roleModels.captain?.model ?? 'inherit')
      setEngineerModel(roleModels.engineer?.model ?? 'inherit')
      setReviewerModel(roleModels.reviewer?.model ?? 'inherit')
      setCriticModel(roleModels.critic?.model ?? 'inherit')
    }
  }, [snapshot?.project?.revision])

  const labelMaps = useMemo(() => buildShortLabelMaps(snapshot), [snapshot])
  const tasks = snapshot?.tasks ?? []
  const attempts = snapshot?.attempts ?? []
  const roleModels = snapshot?.project?.settings?.roleModels ?? {}
  const members = useMemo(
    () => (snapshot?.members ?? []).map((m) => normalizeMemberDisplay(m, attempts, roleModels, labelMaps)),
    [snapshot?.members, attempts, roleModels, labelMaps],
  )
  const membersById = useMemo(() => new Map(members.map((m) => [m.id, m])), [members])
  const captain = members.find((m) => m.role === 'captain') ?? null
  const workers = members.filter((m) => m.role !== 'captain' && m.retireState !== 'retired')
  const segments = useMemo(() => buildTaskSegments(tasks), [tasks])
  const stalledAlerts = useMemo(
    () => detectStalledTasks(snapshot, liveActivityByMember, serverNow),
    [snapshot, liveActivityByMember, serverNow],
  )
  const pendingDecisions = useMemo(
    () => collectPendingDecisions(snapshot, { stalledAlerts }),
    [snapshot, stalledAlerts],
  )
  const sdd = useMemo(() => buildSddTraceability(snapshot, evidenceOutputs), [snapshot, evidenceOutputs])
  const resumeReviewView = useMemo(() => describeResumeWorkspaceReview(workspaceReview), [workspaceReview])
  const activeReqAccepted = useMemo(() => {
    const reqs = snapshot?.requirements ?? []
    if (reqs.length === 0) return false
    const activeReq = reqs.find((r) => r.id === snapshot?.project?.activeRequirementId) ?? reqs[reqs.length - 1]
    return resolveRequirementDisplayState(activeReq, tasks, snapshot?.reviews ?? []).tone === 'ok'
  }, [snapshot, tasks])
  const projectState = snapshot?.project?.state ?? null
  const canContinue = !workspaceLeaseOwner && canResumeProject(projectState, snapshot?.attempts)
  const unsettledList = useMemo(
    () => listUnsettledAttempts(snapshot),
    [snapshot],
  )
  const projectStateMeta = projectState
    ? (PROJECT_STATE_LABELS[projectState] ?? { text: projectState, tone: '' })
    : (draft ? { text: '草案待确认', tone: 'accent' } : { text: '未开启', tone: '' })

  async function openWorkspaceFile(relPath) {
    const client = appRef.current
    const ws = snapshot?.project?.workspace ?? draft?.workspace
    const uri = toWorkspaceFileUri(ws, relPath)
    if (!client || !uri) {
      showToast(`文件路径：${relPath}`)
      return
    }
    try {
      await client.request({
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri },
      })
      showToast(`已在侧栏打开 ${relPath}`)
    } catch {
      showToast(`请于工作区查看：${relPath}`)
    }
  }

  async function openMemberSession(member) {
    const client = appRef.current
    if (!client || !member?.sessionId) {
      showToast('该成员尚未绑定宿主会话')
      return
    }
    try {
      await client.sendMessage({
        role: 'user',
        content: [{
          type: 'text',
          text: `请在主对话中直接回复一条简洁链接供我一键点开查看 ${member.displayName} 的子代理会话（无需触发其他工具）：[打开 ${member.displayName} 会话](conversation://${member.sessionId})`,
        }],
      })
      showToast(`已在主对话投递 ${member.displayName} 会话入口`)
    } catch {
      showToast(`会话标识：${member.sessionId}`)
    }
  }

  async function dispatchCoordinatorMessage(launch) {
    const client = appRef.current
    if (!client || !launch?.message) return
    try {
      const payload = {
        role: 'user',
        content: [{ type: 'text', text: launch.message }],
        ...(launch.target === 'new' ? { _meta: { 'com.google.antigravity/message': { target: 'new' } } } : {}),
      }
      const msgRes = await client.sendMessage(payload)
      if (msgRes?.isError) {
        await client.callServerTool({
          name: 'specodev_ui_confirm_captain',
          arguments: {
            projectId: launch.projectId,
            operationId: launch.operationId ?? null,
            outcome: 'failed',
            errorCode: 'CAPTAIN_START_FAILED',
            reason: 'host returned isError on captain launch dispatch',
          },
        })
      }
    } catch (err) {
      await client.callServerTool({
        name: 'specodev_ui_confirm_captain',
        arguments: {
          projectId: launch.projectId,
          operationId: launch.operationId ?? null,
          outcome: 'failed',
          errorCode: 'CAPTAIN_START_FAILED',
          reason: err?.message || 'captain launch dispatch threw',
        },
      })
    } finally {
      await pollNow()
    }
  }

  async function handleReleaseWorkspaceLease() {
    const client = appRef.current
    if (!client || !workspaceLeaseOwner?.projectId) return
    setBusy(true)
    setActionError(null)
    try {
      const res = await client.callServerTool({
        name: 'specodev_ui_release_workspace',
        arguments: {
          projectId: workspaceLeaseOwner.projectId,
          requestId: newRequestId('rel'),
        },
      })
      const sc = res?.structuredContent
      const err = extractActionError(sc)
      if (err || res?.isError || !sc?.ok || sc.releasedProjectId !== workspaceLeaseOwner.projectId) {
        setActionError(err || '未能确认工作区已释放，请刷新查看团队状态。')
      } else {
        setWorkspaceLeaseOwner(null)
        showToast('已停止旧会话团队并释放工作区，现在可以点击「开启团队」')
      }
      await pollNow()
    } catch (err) {
      setActionError(err?.message || '释放工作区占用失败')
    } finally {
      setBusy(false)
    }
  }

  async function handleStartTeam() {
    const client = appRef.current
    if (!client || !draft) return
    setBusy(true)
    setActionError(null)
    try {
      const caps = selectedCaps ?? draft.draft?.capabilities ?? ['dispatch']
      const res = await client.callServerTool({
        name: 'specodev_ui_start_team',
        arguments: {
          requestId: newRequestId('start'),
          expectedDraftRevision: draft.revision,
          draftDigest: draft.digest,
          capabilities: caps,
        },
      })
      const sc = res?.structuredContent
      const err = extractActionError(sc)
      if (err) {
        setActionError(err)
      } else {
        showToast('已确认授权，正在当前主会话唤醒独立队长…')
      }
      const launchObj = sc?.launch ?? sc?.result?.launch
      if (launchObj?.message) {
        await dispatchCoordinatorMessage(launchObj)
      } else {
        await pollNow()
      }
    } catch (err) {
      setActionError(err?.message || '开启团队失败')
    } finally {
      setBusy(false)
    }
  }

  async function handleConfirmQuiescence(item) {
    const client = appRef.current
    if (!client || !snapshot?.project || !item) return false
    const userReason = String(quiescenceReasons[item.attemptId] ?? '').trim()
    const checked = quiescenceChecks[item.attemptId] === true
    const meaningfulLen = userReason.replace(/[\s\p{P}\p{S}]+/gu, '').length
    if (!checked || meaningfulLen < 10) {
      setActionError('请先勾选状态复核，并亲自填写至少 10 个有效字符的具体退出观察依据。')
      return false
    }
    setBusy(true)
    setActionError(null)
    try {
      const res = await client.callServerTool({
        name: 'specodev_ui_confirm_quiescence',
        arguments: {
          projectId: snapshot.project.id,
          expectedRevision: snapshot.project.revision,
          requestId: newRequestId('quiesce'),
          attemptId: item.attemptId,
          expectedGeneration: item.generation,
          reason: userReason,
        },
      })
      const sc = res?.structuredContent
      const err = extractActionError(sc)
      if (err || res?.isError || !sc?.ok) {
        setActionError(err || '未能确认旧执行已退出，请刷新查看状态。')
        await pollNow()
        return false
      }
      if (sc?.view) setView(sc.view)
      setQuiescenceReasons((prev) => {
        const next = { ...prev }
        delete next[item.attemptId]
        return next
      })
      setQuiescenceChecks((prev) => {
        const next = { ...prev }
        delete next[item.attemptId]
        return next
      })
      showToast(`已审计结算 ${item.shortTaskId}（第 ${item.generation} 次执行）`)
      await pollNow()
      return true
    } catch (err) {
      setActionError(err?.message || '手动确认旧执行退出失败')
      return false
    } finally {
      setBusy(false)
    }
  }

  async function runUiAction(type, payload = {}, extraArgs = {}) {
    const client = appRef.current
    if (!client || !snapshot?.project) return false
    setBusy(true)
    setActionError(null)
    setWorkspaceReview(null)
    try {
      const res = await client.callServerTool({
        name: 'specodev_ui_action',
        arguments: {
          projectId: snapshot.project.id,
          type,
          expectedRevision: snapshot.project.revision,
          requestId: newRequestId('act'),
          payload,
          ...(extraArgs.resumeDigest ? { resumeDigest: extraArgs.resumeDigest } : {}),
        },
      })
      const sc = res?.structuredContent
      const review = extractWorkspaceReview(sc)
      if (review) {
        if (sc?.view) setView(sc.view)
        setWorkspaceReview(review)
        await pollNow()
        return false
      }
      const err = extractActionError(sc)
      if (err || res?.isError || !sc?.ok) {
        setActionError(err || '操作未确认，请检查团队状态。')
        await pollNow()
        return false
      }
      if (sc?.view) setView(sc.view)
      if (type === 'project.resume') {
        const covView = describeWorkspaceCoverage(sc?.result?.workspaceCoverage)
        setWorkspaceCoverageNotice(covView)
      }
      const launchObj = sc?.launch ?? sc?.result?.launch
      if (launchObj?.message) {
        await dispatchCoordinatorMessage(launchObj)
      } else {
        await pollNow()
      }
      return true
    } catch (err) {
      setActionError(err?.message || `执行 ${type} 失败`)
      return false
    } finally {
      setBusy(false)
    }
  }

  async function handleSendDirectGuidance(recipientId, body) {
    const ok = await runUiAction('message.send', {
      recipientId,
      type: 'guidance',
      body,
    })
    if (ok) showToast('已写入受控指导队列')
    return ok
  }

  async function handleSendGuidanceForm(e) {
    e.preventDefault()
    if (!guidanceText.trim()) return
    const ok = await handleSendDirectGuidance(guidanceRecipient || 'captain', guidanceText.trim())
    if (ok) setGuidanceText('')
  }

  async function handleSaveModels(e) {
    e.preventDefault()
    const ok = await runUiAction('project.settings', {
      roleModels: {
        captain: { provider: 'antigravity', model: captainModel },
        engineer: { provider: 'antigravity', model: engineerModel },
        reviewer: { provider: 'antigravity', model: reviewerModel },
        critic: { provider: 'antigravity', model: criticModel },
      },
    })
    if (ok) showToast('已保存角色模型档位')
  }

  async function handleAddRoleSkill(e) {
    e.preventDefault()
    const skillName = skillToAdd.trim()
    if (!skillName) return
    const current = snapshot?.project?.settings?.roleSkills ?? {}
    const existing = Array.isArray(current[skillTargetRole]) ? current[skillTargetRole] : []
    if (existing.includes(skillName)) {
      showToast(`${CORE_ROLE_META[skillTargetRole]?.label ?? skillTargetRole} 已挂载 ${skillName}`)
      return
    }
    const ok = await runUiAction('project.settings', {
      roleSkills: {
        [skillTargetRole]: [...existing, skillName],
      },
    })
    if (ok) {
      setSkillToAdd('')
      showToast(`已为${CORE_ROLE_META[skillTargetRole]?.label ?? skillTargetRole}挂载技能 ${skillName}`)
    }
  }

  async function handleRemoveRoleSkill(role, skillName) {
    const current = snapshot?.project?.settings?.roleSkills ?? {}
    const existing = Array.isArray(current[role]) ? current[role] : []
    const ok = await runUiAction('project.settings', {
      roleSkills: {
        [role]: existing.filter((s) => s !== skillName),
      },
    })
    if (ok) showToast(`已移除${CORE_ROLE_META[role]?.label ?? role}的技能 ${skillName}`)
  }

  async function handleRequestReassignFromStall(stall) {
    if (!stall) return
    const ok = await handleSendDirectGuidance(
      'captain',
      `【疑似卡住巡查】任务 ${stall.shortId}（${stall.taskTitle}）负责人 ${stall.memberName} 已超过 ${stall.idleMinutes} 分钟无新轨迹，请检查其状态；如确认停滞，请通过 task.reassign 改派或隔离后重新安排。`,
    )
    if (ok) showToast(`已向队长发送 ${stall.shortId} 核查与改派指令`)
  }

  function renderWorkspaceMemoryCard() {
    if (!workspaceMemory || (!workspaceMemory.hasConstitution && !workspaceMemory.specCount && !workspaceMemory.hasLessons)) {
      return null
    }
    const constitutionPath = workspaceMemory.constitutionFile || '.specodev/constitution.md'
    const lessonsPath = workspaceMemory.lessonsFile || '.specodev/memory/lessons.md'
    return (
      <div className="ad-card">
        <div className="ad-card-hd">
          <span style={{ fontWeight: 700 }}>项目持久记忆（.specodev/）</span>
          <span className="ad-muted ad-small">随 Git 留存 · 自动注入队长</span>
        </div>
        <div className="ad-chip-row">
          {workspaceMemory.hasConstitution && (
            <button type="button" className="ad-file-chip" onClick={() => openWorkspaceFile(constitutionPath)}>
              📜 constitution.md
            </button>
          )}
          {(workspaceMemory.specs ?? []).slice(0, 4).map((specPath) => (
            <button type="button" key={specPath} className="ad-file-chip" onClick={() => openWorkspaceFile(specPath)}>
              📁 {specPath.replace(/^\.(?:specodev|autodev)\/specs\//u, '')}
            </button>
          ))}
          {workspaceMemory.hasLessons && (
            <button type="button" className="ad-file-chip" onClick={() => openWorkspaceFile(lessonsPath)}>
              📝 lessons.md
            </button>
          )}
        </div>
      </div>
    )
  }

  function jumpToTask(taskId) {
    setDetailMemberId(null)
    setDetailTaskId(taskId)
    setActiveTab('tasks')
  }

  function jumpToMember(memberId) {
    setDetailTaskId(null)
    setDetailMemberId(memberId)
    setActiveTab('station')
  }

  const modelChoices = models.length > 0
    ? models
    : [
        { model: 'inherit', label: '继承会话默认 (inherit)' },
        { model: 'pro', label: '强规划 / 审阅 (pro)' },
        { model: 'flash', label: '标准执行 (flash)' },
        { model: 'flash_lite', label: '轻量快速 (flash_lite)' },
      ]

  const activeWorkspaceName = workspaceDisplayName(snapshot?.project?.workspace ?? draft?.workspace)

  // ---- Detail Views ----
  function renderMemberDetail(memberId) {
    const member = membersById.get(memberId)
    if (!member) {
      setDetailMemberId(null)
      return null
    }
    const feed = buildMemberActivityFeed(member, tasks, attempts, labelMaps)
    const live = liveActivityByMember[member.id] ?? null
    const isRunning = member.activity === 'running' || member.activity === 'starting'
    const assignedTasks = tasks.filter((t) => t.memberId === member.id)
    return (
      <>
        <button type="button" className="ad-back-btn" onClick={() => setDetailMemberId(null)}>
          ← 返回工位
        </button>

        <div className="ad-card">
          <div className="ad-row" style={{ alignItems: 'flex-start', flexWrap: 'nowrap' }}>
            <Portrait role={member.role} size={52} />
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="ad-row-between">
                <span style={{ fontWeight: 700, fontSize: 14 }}>{member.displayName}</span>
                <span className={`ad-badge ${member.activityTone}`}>
                  {isRunning ? <span className="ad-pulse" /> : (member.activityTone ? <span className="ad-status-dot" /> : null)}
                  {member.activityLabel}
                </span>
              </div>
              <div className="ad-row" style={{ marginTop: 4, gap: 5 }}>
                <span className="ad-code-tag">配置: {member.modelTier}</span>
                {live?.observedModel && (
                  <span className="ad-code-tag" title="从宿主子代理真实轨迹观测到的运行模型">
                    实跑: {live.observedModel}
                  </span>
                )}
                <span className="ad-badge">{member.roleMeta.badge}</span>
              </div>
              <div className="ad-muted ad-small" style={{ marginTop: 6 }}>{member.roleMeta.scopeHint}</div>
            </div>
          </div>
          {Array.isArray(snapshot?.project?.settings?.roleSkills?.[member.role]) && snapshot.project.settings.roleSkills[member.role].length > 0 && (
            <div className="ad-row" style={{ marginTop: 9, gap: 5 }}>
              <span className="ad-muted ad-small">挂载技能：</span>
              {snapshot.project.settings.roleSkills[member.role].map((skill) => (
                <span key={skill} className="ad-badge lead">📘 {skill}</span>
              ))}
            </div>
          )}
          {assignedTasks.length > 0 && (
            <div className="ad-row" style={{ marginTop: 10 }}>
              <span className="ad-muted ad-small">当前任务：</span>
              {assignedTasks.map((t) => (
                <button
                  type="button"
                  key={t.id}
                  className="ad-file-chip"
                  onClick={() => jumpToTask(t.id)}
                >
                  {labelMaps.taskShortById.get(t.id)} · {truncateDisplayWidth(t.title, 20)}
                </button>
              ))}
            </div>
          )}
        </div>

        <LiveTrajectoryCard
          member={member}
          liveActivity={live}
          isRunning={isRunning}
          onOpenSession={openMemberSession}
          onSendDirect={handleSendDirectGuidance}
          busy={busy}
        />

        <div className="ad-card">
          <div className="ad-card-hd">
            <span style={{ fontWeight: 700 }}>账本观测记录</span>
            <span className="ad-muted ad-small">{feed.length} 条</span>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {feed.map((item, idx) => (
              <div key={idx} style={{ padding: '6px 8px', borderRadius: 8, background: 'var(--ad-surface-2)' }}>
                <div style={{ fontWeight: 600, fontSize: 12 }}>{item.label}</div>
                {item.detail && <div className="ad-muted ad-small" style={{ marginTop: 2 }}>{item.detail}</div>}
              </div>
            ))}
          </div>
        </div>
      </>
    )
  }

  function renderTaskDetail(taskId) {
    const task = tasks.find((t) => t.id === taskId)
    if (!task) {
      setDetailTaskId(null)
      return null
    }
    const shortId = labelMaps.taskShortById.get(task.id) ?? task.id
    const st = TASK_STATE_LABELS[task.state] ?? { text: task.state, tone: '' }
    const execMemberId = resolveTaskExecutorId(task, attempts)
    const member = execMemberId ? membersById.get(execMemberId) : null
    const isRunning = ['running', 'dispatching', 'dispatched'].includes(task.state)
    const live = member ? (liveActivityByMember[member.id] ?? null) : null
    const taskEvidence = (snapshot?.evidence ?? []).filter((e) => e.taskId === task.id)
    const deps = Array.isArray(task.dependencies) ? task.dependencies : []

    return (
      <>
        <button type="button" className="ad-back-btn" onClick={() => setDetailTaskId(null)}>
          ← 返回任务列表
        </button>

        <div className="ad-card">
          <div className="ad-row-between">
            <div className="ad-row" style={{ gap: 5 }}>
              <span className="ad-code-tag">{shortId}</span>
              <span className="ad-badge">{TASK_KIND_LABELS[task.kind] ?? task.kind}</span>
            </div>
            <span className={`ad-badge ${st.tone}`}>{st.text}</span>
          </div>
          <div style={{ fontWeight: 700, fontSize: 14, marginTop: 8 }}>{task.title}</div>

          <div className="ad-row" style={{ marginTop: 8 }}>
            {member ? (
              <button type="button" className="ad-btn sm" onClick={() => jumpToMember(member.id)}>
                负责人：{member.displayName} ({member.modelTier}) ↗
              </button>
            ) : (
              <span className="ad-muted ad-small">负责人：尚未派发</span>
            )}
            {task.state === 'failed' && (
              <button
                type="button"
                className="ad-btn sm primary"
                disabled={busy}
                onClick={async () => {
                  const ok = await runUiAction('task.retry', { taskId: task.id })
                  if (ok) showToast(`${shortId} 已重置为待处理，等待队长重新派发`)
                }}
              >
                ↻ 重试此任务
              </button>
            )}
          </div>

          {deps.length > 0 && (
            <div className="ad-row" style={{ marginTop: 8 }}>
              <span className="ad-muted ad-small">前置依赖：</span>
              {deps.map((depId) => (
                <button
                  type="button"
                  key={depId}
                  className="ad-code-tag"
                  style={{ cursor: 'pointer' }}
                  onClick={() => setDetailTaskId(depId)}
                >
                  {labelMaps.taskShortById.get(depId) ?? depId}
                </button>
              ))}
            </div>
          )}

          <div style={{ marginTop: 10 }}>
            <div className="ad-muted ad-small" style={{ marginBottom: 4 }}>允许写改范围 (inScope)：</div>
            {Array.isArray(task.inScope) && task.inScope.length > 0 ? (
              <div className="ad-chip-row">
                {task.inScope.map((filePath) => (
                  <button
                    type="button"
                    key={filePath}
                    className="ad-file-chip"
                    onClick={() => openWorkspaceFile(filePath)}
                    title="在 Antigravity 侧栏直接打开该文件"
                  >
                    📄 {filePath}
                  </button>
                ))}
              </div>
            ) : (
              <div className="ad-muted ad-small">只读核验任务（无文件写改权限）</div>
            )}
          </div>
          {Array.isArray(task.skills) && task.skills.length > 0 && (
            <div className="ad-row" style={{ marginTop: 9, gap: 5 }}>
              <span className="ad-muted ad-small">任务挂载技能：</span>
              {task.skills.map((skill) => (
                <span key={skill} className="ad-badge lead">📘 {skill}</span>
              ))}
            </div>
          )}
        </div>

        <LiveTrajectoryCard
          member={member ?? captain}
          liveActivity={member ? live : (captain ? liveActivityByMember[captain.id] : null)}
          isRunning={isRunning}
          onOpenSession={openMemberSession}
          onSendDirect={handleSendDirectGuidance}
          busy={busy}
        />

        <div className="ad-card">
          <div className="ad-card-hd">
            <span style={{ fontWeight: 700 }}>验收条件与验证命令</span>
          </div>
          {Array.isArray(task.acceptanceCriteria) && task.acceptanceCriteria.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {task.acceptanceCriteria.map((c, idx) => (
                <div key={c.id || idx} className="ad-spec-quote" style={{ fontSize: 12 }}>
                  {c.text || String(c)}
                </div>
              ))}
            </div>
          ) : (
            <div className="ad-muted ad-small">以所属需求的验收标准为准。</div>
          )}
          {Array.isArray(task.verifyCommands) && task.verifyCommands.length > 0 && (
            <div className="ad-chip-row" style={{ marginTop: 8 }}>
              {task.verifyCommands.map((cmd) => (
                <span key={cmd.id} className="ad-code-tag">
                  $ {cmd.executable} {(cmd.args || []).join(' ')}
                </span>
              ))}
            </div>
          )}
          {task.result?.summary && (
            <div style={{ marginTop: 9, padding: '7px 9px', borderRadius: 8, background: 'var(--ad-surface-2)' }}>
              <div className="ad-small" style={{ fontWeight: 700 }}>成员提交摘要</div>
              <div className="ad-sub" style={{ marginTop: 2 }}>{task.result.summary}</div>
            </div>
          )}
        </div>

        {taskEvidence.length > 0 && (
          <div className="ad-card">
            <div className="ad-card-hd">
              <span style={{ fontWeight: 700 }}>本任务主机验证输出</span>
              <span className="ad-badge ok">{taskEvidence.length} 条</span>
            </div>
            {taskEvidence.map((ev) => (
              <div key={ev.id} style={{ marginTop: 6 }}>
                <div className="ad-row-between">
                  <span className={`ad-badge ${ev.status === 'passed' ? 'ok' : 'danger'}`}>
                    {ev.status === 'passed' ? '✓ 验证通过' : `✕ ${ev.status}`} (exit {ev.exitCode ?? '?'})
                  </span>
                  <span className="ad-muted ad-small">{ev.commandId || 'verify'}</span>
                </div>
                {evidenceOutputs[ev.id]?.text && (
                  <pre className="ad-log-box">{evidenceOutputs[ev.id].text}</pre>
                )}
              </div>
            ))}
          </div>
        )}
      </>
    )
  }

  // ---- Tab 1: Station ----
  function renderStationTab() {
    if (!snapshot) {
      if (!draft) {
        return (
          <div className="ad-card">
            <div className="ad-row" style={{ flexWrap: 'nowrap' }}>
              <Portrait role="captain" size={48} />
              <div>
                <div style={{ fontWeight: 700, fontSize: 14 }}>等待在当前会话形成受控草案</div>
                <div className="ad-muted ad-small" style={{ marginTop: 3 }}>
                  请在左侧主会话先与助手讨论目标、首个需求验收标准、角色模型档位与最小权限。确认后，此处将呈现草案摘要与「开启团队」按钮。
                </div>
              </div>
            </div>
          </div>
        )
      }
      const d = draft.draft ?? {}
      const req = d.requirement ?? null
      const draftCaps = selectedCaps ?? d.capabilities ?? []
      return (
        <>
          {workspaceLeaseOwner && (
            <div className="ad-hero-decision">
              <div className="ad-row-between">
                <span style={{ fontWeight: 700, fontSize: 13 }}>⚠ 工作区当前被另一会话的团队占用</span>
                <span className="ad-badge warn">
                  {PROJECT_STATE_LABELS[workspaceLeaseOwner.state]?.text ?? workspaceLeaseOwner.state}
                </span>
              </div>
              <div className="ad-sub" style={{ marginTop: 5 }}>
                旧团队「{workspaceLeaseOwner.name}」仍占用此目录。暂停会保留工作区，停止后会保留历史记录。
                {workspaceLeaseOwner.unsettledCount > 0 && <div role="status">宿主尚未确认 {workspaceLeaseOwner.unsettledCount} 次执行已结束。确认后才能释放工作区。</div>}
              </div>
              <div className="ad-row" style={{ marginTop: 9 }}>
                <button
                  type="button"
                  className="ad-btn sm primary"
                  disabled={busy}
                  onClick={handleReleaseWorkspaceLease}
                >
                  ■ 停止旧团队并释放工作区
                </button>
              </div>
            </div>
          )}

          <div className="ad-card">
            <div className="ad-row-between">
              <span style={{ fontWeight: 700, fontSize: 14 }}>{d.name || activeWorkspaceName}</span>
              <span className="ad-badge accent">草案 v{draft.revision}</span>
            </div>
            <div className="ad-sub" style={{ marginTop: 6 }}>{d.goal}</div>
            {req && (
              <div style={{ marginTop: 9 }}>
                <div className="ad-muted ad-small" style={{ marginBottom: 5 }}>首个需求：{req.title}</div>
                {(req.acceptanceCriteria ?? []).map((c, idx) => (
                  <div key={c.id || idx} className="ad-spec-quote" style={{ marginTop: 5 }}>
                    <div className="ad-ac-row">
                      <span className="ad-ac-tag">AC-{idx + 1}</span>
                      <span>{c.text || String(c)}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
            {d.roleSkills && Object.values(d.roleSkills).some((list) => Array.isArray(list) && list.length > 0) && (
              <div style={{ marginTop: 10, paddingTop: 8, borderTop: '1px solid var(--ad-border)' }}>
                <div className="ad-muted ad-small" style={{ marginBottom: 5 }}>已挂载角色技能（白名单）：</div>
                <div className="ad-chip-row">
                  {Object.entries(d.roleSkills).flatMap(([role, list]) =>
                    (Array.isArray(list) ? list : []).map((skill) => (
                      <span key={`${role}:${skill}`} className="ad-badge lead">
                        {CORE_ROLE_META[role]?.label ?? role} · 📘 {skill}
                      </span>
                    )),
                  )}
                </div>
              </div>
            )}
          </div>

          <div className="ad-card">
            <div className="ad-card-hd">
              <span style={{ fontWeight: 700 }}>最小必要授权确认</span>
              <span className="ad-muted ad-small">由你本人点击开启生效</span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              {Object.entries(CAPABILITY_LABELS).map(([cap, label]) => {
                const checked = draftCaps.includes(cap)
                return (
                  <label key={cap} className="ad-checkbox-item">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => {
                        setSelectedCaps((prev) => {
                          const base = prev ?? draftCaps
                          return base.includes(cap) ? base.filter((x) => x !== cap) : [...base, cap]
                        })
                      }}
                    />
                    <span>{label}</span>
                    <span className="ad-muted ad-small" style={{ marginLeft: 'auto', fontFamily: 'var(--ad-mono)' }}>{cap}</span>
                  </label>
                )
              })}
            </div>
            <div className="ad-row-between" style={{ marginTop: 10 }}>
              <span className="ad-muted ad-small">关闭侧栏不会停止团队</span>
              <button
                type="button"
                className="ad-btn primary"
                disabled={busy || Boolean(workspaceLeaseOwner) || draftCaps.length === 0}
                onClick={handleStartTeam}
              >
                {busy ? '正在开启…' : '开启团队'}
              </button>
            </div>
          </div>
        </>
      )
    }

    if (detailMemberId) return renderMemberDetail(detailMemberId)

    const captainLive = captain ? liveActivityByMember[captain.id] : null
    const captainLastStep = captainLive?.steps?.[captainLive.steps.length - 1] ?? null

    return (
      <>
        <div className="ad-card">
          <div className="ad-row-between">
            <span style={{ fontWeight: 700, fontSize: 14 }}>{snapshot.project.name}</span>
            <span className="ad-code-tag">rev {snapshot.project.revision}</span>
          </div>
          <div className="ad-sub" style={{ marginTop: 4 }}>{snapshot.project.goal}</div>

          <div className="ad-row-between" style={{ marginTop: 10 }}>
            <span className="ad-small" style={{ fontWeight: 700 }}>总体进度</span>
            <span className="ad-small" style={{ fontWeight: 700 }}>{segments.done} / {segments.total}</span>
          </div>
          {segments.total > 0 ? (
            <>
              <div className="ad-seg-bar">
                {segments.capsules.map((kind, i) => (
                  <div key={i} className={`ad-seg-item ${kind}`} />
                ))}
              </div>
              <div className="ad-muted ad-small">
                已完成 {segments.done} · 进行中 {segments.active} · 阻塞 {segments.blocked} · 待处理 {segments.pending}
              </div>
            </>
          ) : (
            <div className="ad-muted ad-small" style={{ marginTop: 4 }}>
              当前 0 项任务（独立队长正在规划拆解，不填充演示任务）。
            </div>
          )}
        </div>

        <div className="ad-section-hd">
          <span>团队工位（按需激活）</span>
          <span className="ad-muted ad-small">当前 {members.filter((m) => m.retireState !== 'retired').length} 名成员</span>
        </div>

        {captain && (
          <div className="ad-card interactive" onClick={() => setDetailMemberId(captain.id)}>
            <div className="ad-row" style={{ flexWrap: 'nowrap' }}>
              <Portrait role="captain" size={46} />
              <div style={{ minWidth: 0, flex: 1 }}>
                <div className="ad-row-between">
                  <div className="ad-row" style={{ gap: 6 }}>
                    <span style={{ fontWeight: 700 }}>{captain.displayName}</span>
                    <span className="ad-code-tag">{captain.modelTier}</span>
                  </div>
                  <span className={`ad-badge ${captain.activityTone}`}>
                    {captain.activity === 'running' ? <span className="ad-pulse" /> : <span className="ad-status-dot" />}
                    {captain.activityLabel}
                  </span>
                </div>
                <div className="ad-muted ad-small" style={{ marginTop: 4, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {captainLastStep ? `最近动作：${captainLastStep.label}` : '只读协调规划、派发与独立验收进度'}
                </div>
              </div>
            </div>
          </div>
        )}

        {workers.length > 0 && (
          <div className="ad-tree">
            {workers.map((w) => {
              const wTask = tasks.find((t) => t.memberId === w.id && ['running', 'dispatching', 'dispatched'].includes(t.state))
                ?? tasks.find((t) => t.memberId === w.id)
              const wLive = liveActivityByMember[w.id]
              const wLast = wLive?.steps?.[wLive.steps.length - 1] ?? null
              const isActive = w.activity === 'running' || w.activity === 'starting'
              return (
                <div key={w.id} className="ad-tree-item">
                  <span className="ad-tree-dot" style={{ background: w.roleMeta.color }} />
                  <div className="ad-card interactive" onClick={() => setDetailMemberId(w.id)}>
                    <div className="ad-row" style={{ flexWrap: 'nowrap' }}>
                      <Portrait role={w.role} size={42} />
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="ad-row-between">
                          <div className="ad-row" style={{ gap: 5 }}>
                            <span style={{ fontWeight: 700 }}>{w.displayName}</span>
                            <span className="ad-code-tag">{w.modelTier}</span>
                          </div>
                          <span className={`ad-badge ${w.activityTone}`}>
                            {isActive ? <span className="ad-pulse" /> : (w.activityTone ? <span className="ad-status-dot" /> : null)}
                            {w.activityLabel}
                          </span>
                        </div>
                        <div className="ad-muted ad-small" style={{ marginTop: 4, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {wTask
                            ? `${labelMaps.taskShortById.get(wTask.id)} · ${wTask.title}`
                            : (wLast ? `最近动作：${wLast.label}` : w.roleMeta.scopeHint)}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {activeReqAccepted && projectState === 'running' ? (
          <div className="ad-banner ok">
            <div className="ad-row-between">
              <span style={{ fontWeight: 700 }}>✓ 当前需求已通过独立验收</span>
              <span className="ad-badge ok">规格已归档</span>
            </div>
            <div className="ad-sub" style={{ marginTop: 4 }}>
              全部交付物与主机实测证据已核验通过。如需在本工作区开启新会话团队，可一键收摊释放目录租约（历史记录全保留）。
            </div>
            <div className="ad-row" style={{ marginTop: 8 }}>
              <button
                type="button"
                className="ad-btn sm primary"
                disabled={busy}
                onClick={() => runUiAction('project.stop', { reason: 'requirement accepted; user released workspace' })}
              >
                ■ 停止并释放工作区
              </button>
              <button type="button" className="ad-btn sm" onClick={() => setActiveTab('evidence')}>
                查看 SDD 证据 →
              </button>
            </div>
          </div>
        ) : (
          <div className="ad-banner info">
            <div style={{ fontWeight: 700, marginBottom: 2 }}>接下来</div>
            <div className="ad-sub">{describeNextStep(snapshot)}</div>
          </div>
        )}

        {renderWorkspaceMemoryCard()}
      </>
    )
  }

  // ---- Tab 2: Tasks ----
  function renderTasksTab() {
    if (!snapshot) {
      return (
        <div className="ad-card" style={{ textAlign: 'center', padding: 18 }}>
          <div style={{ fontWeight: 700 }}>团队尚未开启</div>
          <div className="ad-muted ad-small" style={{ marginTop: 4 }}>开启团队后，独立队长拆解的任务列表与依赖图将显示在此处。</div>
        </div>
      )
    }
    if (detailTaskId) return renderTaskDetail(detailTaskId)

    const shown = filterTasks(tasks, taskFilter)

    return (
      <>
        <div className="ad-row-between">
          <div className="ad-row" style={{ gap: 5 }}>
            <button
              type="button"
              className={`ad-btn sm ${taskViewMode === 'list' ? 'active' : ''}`}
              onClick={() => setTaskViewMode('list')}
            >
              列表视图
            </button>
            <button
              type="button"
              className={`ad-btn sm ${taskViewMode === 'dag' ? 'active' : ''}`}
              onClick={() => setTaskViewMode('dag')}
            >
              依赖图 (DAG)
            </button>
          </div>
          <span className="ad-muted ad-small">共 {tasks.length} 项</span>
        </div>

        {taskViewMode === 'dag' ? (
          <TaskDagView tasks={tasks} attempts={attempts} labelMaps={labelMaps} onSelectTask={(id) => setDetailTaskId(id)} />
        ) : (
          <>
            <div className="ad-chip-row">
              {[
                ['all', `全部 ${tasks.length}`],
                ['active', `进行中 ${segments.active}`],
                ['pending', `待处理 ${segments.pending}`],
                ['blocked', `阻塞 ${segments.blocked}`],
                ['done', `已完成 ${segments.done}`],
              ].map(([key, label]) => (
                <button
                  type="button"
                  key={key}
                  className={`ad-btn sm ${taskFilter === key ? 'active' : ''}`}
                  onClick={() => setTaskFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>

            {shown.length === 0 ? (
              <div className="ad-card" style={{ textAlign: 'center', padding: 18 }}>
                <div style={{ fontWeight: 700 }}>当前筛选下暂无任务</div>
                <div className="ad-muted ad-small" style={{ marginTop: 4 }}>
                  {tasks.length === 0 ? '独立队长尚未创建任务，此处如实显示 0 项。' : '切换上方筛选条件查看其他任务。'}
                </div>
              </div>
            ) : (
              shown.map((t) => {
                const shortId = labelMaps.taskShortById.get(t.id) ?? t.id
                const st = TASK_STATE_LABELS[t.state] ?? { text: t.state, tone: '' }
                const execId = resolveTaskExecutorId(t, attempts)
                const assignee = execId ? (labelMaps.memberLabelById.get(execId) ?? '已指派') : '待派发'
                const kindIcon = TASK_KIND_ICONS[t.kind] ?? '◆'
                const isRunning = ['running', 'dispatching', 'dispatched'].includes(t.state)
                const memberLive = execId ? liveActivityByMember[execId] : null
                const lastStep = isRunning ? memberLive?.steps?.[memberLive.steps.length - 1] : null
                return (
                  <div key={t.id} className="ad-card interactive" onClick={() => setDetailTaskId(t.id)}>
                    <div className="ad-row-between">
                      <div className="ad-row" style={{ gap: 5 }}>
                        <span className="ad-code-tag">{shortId}</span>
                        <span className="ad-badge">{kindIcon} {TASK_KIND_LABELS[t.kind] ?? t.kind}</span>
                        <span className="ad-muted ad-small">{assignee}</span>
                      </div>
                      <span className={`ad-badge ${st.tone}`}>
                        {isRunning && <span className="ad-pulse" />}
                        {st.text}
                      </span>
                    </div>
                    <div style={{ fontWeight: 500, fontSize: 13, lineHeight: 1.45, marginTop: 6 }}>{t.title}</div>
                    {lastStep && (
                      <div className="ad-small" style={{ color: 'var(--ad-accent)', marginTop: 4 }}>
                        ⚡ {lastStep.label}
                      </div>
                    )}
                    <div className="ad-row" style={{ marginTop: 7, gap: 5 }}>
                      {(t.inScope ?? []).slice(0, 3).map((filePath) => (
                        <button
                          type="button"
                          key={filePath}
                          className="ad-file-chip"
                          onClick={(e) => {
                            e.stopPropagation()
                            void openWorkspaceFile(filePath)
                          }}
                        >
                          📄 {filePath}
                        </button>
                      ))}
                      {(t.dependencies ?? []).length > 0 && (
                        <span className="ad-muted ad-small" style={{ marginLeft: 'auto' }}>
                          依赖 {(t.dependencies ?? []).map((d) => labelMaps.taskShortById.get(d) ?? d).join(', ')}
                        </span>
                      )}
                    </div>
                  </div>
                )
              })
            )}
          </>
        )}
      </>
    )
  }

  // ---- Tab 3: Plan ----
  function renderPlanTab() {
    if (!snapshot) {
      return (
        <div className="ad-card" style={{ textAlign: 'center', padding: 18 }}>
          <div style={{ fontWeight: 700 }}>尚未生成版本化计划</div>
          <div className="ad-muted ad-small" style={{ marginTop: 4 }}>开启团队后，独立队长会读取真实工作区并保存版本化计划。</div>
        </div>
      )
    }
    const reqs = snapshot.requirements ?? []
    const plan = snapshot.plan ?? null

    return (
      <>
        {reqs.map((r) => {
          const reqBadge = resolveRequirementDisplayState(r, tasks, snapshot.reviews ?? [])
          return (
            <div key={r.id} className="ad-card">
              <div className="ad-row-between">
                <span style={{ fontWeight: 700, fontSize: 13.5 }}>{r.title}</span>
                <span className={`ad-badge ${reqBadge.tone}`}>{reqBadge.text}</span>
              </div>
              {(r.acceptanceCriteria ?? []).length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 9 }}>
                  {r.acceptanceCriteria.map((c, idx) => (
                    <div key={c.id || idx} className={`ad-spec-quote ${reqBadge.tone === 'ok' ? 'ok' : ''}`}>
                      <div className="ad-ac-row">
                        <span className="ad-ac-tag">AC-{idx + 1}</span>
                        <span>{c.text || String(c)}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )
        })}

        <div className="ad-card">
          <div className="ad-card-hd">
            <span style={{ fontWeight: 700 }}>队长执行计划</span>
            {plan && <span className="ad-badge accent">v{plan.revision}</span>}
          </div>
          {!plan ? (
            <div className="ad-muted ad-small">独立队长尚未保存版本化计划。</div>
          ) : (
            <>
              <div className="ad-banner info" style={{ marginBottom: 10 }}>
                <div className="ad-small" style={{ fontWeight: 700 }}>当前目标</div>
                <div className="ad-sub" style={{ marginTop: 2 }}>{plan.goal}</div>
              </div>
              <div className="ad-stepper">
                {(plan.steps ?? []).map((step, idx) => {
                  const meta = PLAN_STEP_LABELS[step.state] ?? { text: step.state, tone: '', symbol: '○' }
                  const bg = meta.tone === 'ok'
                    ? 'var(--ad-ok-bg)'
                    : meta.tone === 'accent'
                      ? 'var(--ad-accent-bg)'
                      : meta.tone === 'warn'
                        ? 'var(--ad-warn-bg)'
                        : 'var(--ad-surface-2)'
                  const fg = meta.tone === 'ok'
                    ? 'var(--ad-ok)'
                    : meta.tone === 'accent'
                      ? 'var(--ad-accent)'
                      : meta.tone === 'warn'
                        ? 'var(--ad-warn)'
                        : 'var(--ad-text-3)'
                  return (
                    <div className="ad-step" key={step.id || idx}>
                      <div className="ad-step-rail">
                        <div className="ad-step-circle" style={{ background: bg, color: fg }}>{meta.symbol}</div>
                        <div className="ad-step-line" />
                      </div>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="ad-row-between" style={{ alignItems: 'flex-start', gap: 8 }}>
                          <span className="ad-step-text">
                            {humanizeStepText(step.text || step.title, labelMaps.taskShortById)}
                          </span>
                          <span className={`ad-badge ${meta.tone}`}>{meta.text}</span>
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            </>
          )}
        </div>
      </>
    )
  }

  // ---- Tab 4: Evidence (SDD Spec-Driven Traceability!) ----
  function renderEvidenceTab() {
    if (!snapshot) {
      return (
        <div className="ad-card" style={{ textAlign: 'center', padding: 18 }}>
          <div style={{ fontWeight: 700 }}>暂无需求实证记录</div>
          <div className="ad-muted ad-small" style={{ marginTop: 4 }}>团队运行并通过 specodev_verify 后，将按 SDD 需求规格原文逐条呈现代码、实测输出与独立验收结论。</div>
        </div>
      )
    }

    const evidence = snapshot.evidence ?? []
    const reviews = snapshot.reviews ?? []

    return (
      <>
        <div className="ad-card">
          <div className="ad-row-between">
            <span style={{ fontWeight: 700, fontSize: 13.5 }}>SDD 需求规格实证追踪</span>
            <span className={`ad-badge ${sdd.coveredCount === sdd.totalCriteria && sdd.totalCriteria > 0 ? 'ok' : 'accent'}`}>
              已覆盖 {sdd.coveredCount} / {sdd.totalCriteria}
            </span>
          </div>
          <div className="ad-muted ad-small" style={{ marginTop: 4 }}>
            每条卡片直接对应需求规格说明书原文 → 关联实现与变更文件 → 主机实测输出 → 独立验收签字。
          </div>
          <div className="ad-row" style={{ marginTop: 8 }}>
            <span className="ad-badge ok">主机验证通过 {sdd.passedEvidenceCount} 次</span>
            <span className={`ad-badge ${sdd.passedReviewCount > 0 ? 'ok' : ''}`}>
              独立验收通过 {sdd.passedReviewCount} 次
            </span>
          </div>
        </div>

        {sdd.criteriaCards.length === 0 ? (
          <div className="ad-card" style={{ textAlign: 'center', padding: 16 }}>
            <div className="ad-muted ad-small">当前需求尚未录入逐条验收标准原文。</div>
          </div>
        ) : (
          sdd.criteriaCards.map((card) => {
            const latestPassed = card.receipts.find((r) => r.status === 'passed') ?? card.receipts[0] ?? null
            return (
              <div key={card.key} className="ad-card">
                <div className="ad-row-between" style={{ marginBottom: 6 }}>
                  <div className="ad-row" style={{ gap: 5 }}>
                    <span className="ad-code-tag">{card.acTag}</span>
                    <span className="ad-muted ad-small">需求规格原文</span>
                  </div>
                  <span className={`ad-badge ${card.tone}`}>{card.statusLabel}</span>
                </div>

                <div className={`ad-spec-quote ${card.tone}`}>
                  {card.specText}
                </div>

                <div className="ad-row" style={{ marginTop: 9, gap: 5 }}>
                  {card.tasks.map((t) => (
                    <button
                      type="button"
                      key={t.id}
                      className="ad-btn sm"
                      onClick={() => jumpToTask(t.id)}
                    >
                      {t.shortId} · {TASK_STATE_LABELS[t.state]?.text ?? t.state}
                    </button>
                  ))}
                  {card.files.map((f) => (
                    <button
                      type="button"
                      key={f}
                      className="ad-file-chip"
                      onClick={() => openWorkspaceFile(f)}
                    >
                      📄 {f}
                    </button>
                  ))}
                </div>

                <div style={{ marginTop: 9, paddingTop: 8, borderTop: '1px solid var(--ad-border)' }}>
                  {latestPassed ? (
                    <>
                      <div className="ad-row-between">
                        <span className={`ad-badge ${latestPassed.status === 'passed' ? 'ok' : 'danger'}`}>
                          {latestPassed.status === 'passed' ? '✓ 主机实测通过' : `✕ ${latestPassed.status}`} (exit {latestPassed.exitCode ?? '?'})
                        </span>
                        <span className="ad-muted ad-small">
                          来自 {latestPassed.taskShortId} · {latestPassed.commandId || 'verify'}
                        </span>
                      </div>
                      {latestPassed.outputPreview && (
                        <details className="ad-fold" style={{ marginTop: 6, padding: '6px 9px' }}>
                          <summary>
                            <span>查看主机实测输出原文</span>
                            <span className="ad-muted ad-small">展开</span>
                          </summary>
                          <pre className="ad-log-box">{latestPassed.outputPreview}</pre>
                        </details>
                      )}
                    </>
                  ) : (
                    <div className="ad-muted ad-small">尚未捕获主机验证收据（待执行 specodev_verify）。</div>
                  )}

                  <CriterionStatusDetails card={card} />
                </div>
              </div>
            )
          })
        )}

        {reviews.length > 0 && (
          <div className="ad-card">
            <div className="ad-card-hd">
              <span style={{ fontWeight: 700 }}>独立验收与 Critic 结论</span>
              <span className="ad-badge">{reviews.length}</span>
            </div>
            {reviews.map((r) => (
              <div key={r.id} style={{ padding: '7px 9px', borderRadius: 8, background: 'var(--ad-surface-2)', marginTop: 6 }}>
                <div className="ad-row-between">
                  <span style={{ fontWeight: 700 }}>
                    {r.verdict === 'pass' ? '✓ 独立验收通过' : (r.verdict === 'needs_revision' ? '⚠ 要求返修' : (r.verdict || r.state))}
                  </span>
                  <span className={`ad-badge ${r.verdict === 'pass' ? 'ok' : (r.verdict === 'needs_revision' ? 'warn' : 'accent')}`}>
                    {r.state === 'final' ? '终裁' : r.state}
                  </span>
                </div>
                {r.reason && <div className="ad-sub" style={{ marginTop: 4 }}>{r.reason}</div>}
                {r.critic && (
                  <div className="ad-small ad-muted" style={{ marginTop: 4 }}>
                    Critic 立场：{r.critic.position}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        {renderWorkspaceMemoryCard()}

        <details className="ad-fold">
          <summary>
            <span>底层主机存证凭据（{evidence.length} 条，默认折叠）</span>
            <span className="ad-muted ad-small">机器审计 ID</span>
          </summary>
          {evidence.length === 0 ? (
            <div className="ad-muted ad-small">暂无主机验证收据。</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {evidence.map((ev) => (
                <div key={ev.id} style={{ padding: '6px 8px', borderRadius: 8, background: 'var(--ad-surface-2)', fontFamily: 'var(--ad-mono)', fontSize: 10.5 }}>
                  <div>{ev.id} · {ev.status} (exit {ev.exitCode ?? '?'})</div>
                  <div className="ad-muted">task={labelMaps.taskShortById.get(ev.taskId) ?? ev.taskId} · snapshot={ev.snapshotId ?? 'none'}</div>
                </div>
              ))}
            </div>
          )}
        </details>
      </>
    )
  }

  // ---- Tab 5: Decisions (Focal Hierarchy!) ----
  function renderDecisionsTab() {
    if (!snapshot) {
      return (
        <div className="ad-card">
          <div style={{ fontWeight: 700 }}>团队尚未开启</div>
          <div className="ad-muted ad-small" style={{ marginTop: 4 }}>
            请先在「工位」核对受控草案并由你亲自点击「开启团队」。
          </div>
          {draft && (
            <button type="button" className="ad-btn primary" style={{ marginTop: 10 }} onClick={() => setActiveTab('station')}>
              前往工位确认草案
            </button>
          )}
        </div>
      )
    }

    const prs = snapshot.prs ?? []
    const topDecision = pendingDecisions[0] ?? null

    return (
      <>
        {topDecision ? (
          <div className={`ad-hero-decision ${topDecision.severity === 'danger' ? 'danger' : ''}`}>
            <div className="ad-row-between">
              <span style={{ fontWeight: 700, fontSize: 13.5 }}>⚡ 需要你关注的事项（{pendingDecisions.length}）</span>
              <span className={`ad-badge ${topDecision.severity === 'danger' ? 'danger' : 'warn'}`}>待处理</span>
            </div>
            <div style={{ fontWeight: 700, marginTop: 7 }}>{topDecision.title}</div>
            <div className="ad-sub" style={{ marginTop: 3 }}>{topDecision.detail}</div>
            <div className="ad-row" style={{ marginTop: 10 }}>
              {topDecision.actionKind === 'resume' && canContinue && (
                <button
                  type="button"
                  className="ad-btn primary sm"
                  disabled={busy}
                  onClick={() => runUiAction('project.resume', { reason: 'user explicit resume' })}
                >
                  ▶ 立即继续团队
                </button>
              )}
              {topDecision.actionKind === 'wait' && unsettledList.length > 0 && (
                <div style={{ width: '100%', display: 'grid', gap: 6, marginTop: 4 }}>
                  <div className="ad-muted ad-small">
                    Antigravity 无法自动证明旧子代理进程已退出。请先确认没有旧子代理仍在修改代码或执行命令，再逐项审计结算：
                  </div>
                  {unsettledList.map((item) => {
                    const verifying = inFlightVerificationAttemptIds.includes(item.attemptId)
                    const reasonVal = quiescenceReasons[item.attemptId] ?? ''
                    const checkedVal = quiescenceChecks[item.attemptId] === true
                    const meaningfulLen = reasonVal.trim().replace(/[\s\p{P}\p{S}]+/gu, '').length
                    const canConfirm = !busy && !verifying && checkedVal && meaningfulLen >= 10
                    return (
                      <div key={item.attemptId} style={{ padding: '8px 10px', borderRadius: 6, border: '1px solid var(--ad-border)', display: 'grid', gap: 6 }}>
                        <div className="ad-row-between" style={{ gap: 8 }}>
                          <div className="ad-small">
                            <strong>{item.shortTaskId}</strong> {item.taskTitle} · {item.memberLabel} · 第 {item.generation} 次执行
                            <span className="ad-muted" style={{ marginLeft: 6 }}>({item.state})</span>
                            {verifying && <span className="ad-badge danger" style={{ marginLeft: 6 }}>验证命令运行中</span>}
                          </div>
                        </div>
                        <textarea
                          className="ad-input"
                          rows={2}
                          disabled={busy || verifying}
                          value={reasonVal}
                          placeholder="请亲自填写观察到的退出依据（至少 10 个有效字符，如：已核实子代理会话已结束且终端无残留进程）"
                          onChange={(e) => setQuiescenceReasons((prev) => ({ ...prev, [item.attemptId]: e.target.value }))}
                          style={{ width: '100%', fontSize: 12, resize: 'vertical' }}
                        />
                        <div className="ad-row-between" style={{ gap: 8, alignItems: 'center' }}>
                          <label className="ad-small" style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: verifying ? 'not-allowed' : 'pointer' }}>
                            <input
                              type="checkbox"
                              disabled={busy || verifying}
                              checked={checkedVal}
                              onChange={(e) => setQuiescenceChecks((prev) => ({ ...prev, [item.attemptId]: e.target.checked }))}
                            />
                            <span>我已逐代次复核该旧执行无残留写入与后台命令</span>
                          </label>
                          <button
                            type="button"
                            className="ad-btn sm"
                            disabled={!canConfirm}
                            onClick={() => handleConfirmQuiescence(item)}
                          >
                            {verifying ? '等待验证退出' : '提交观察依据并结算'}
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
              {topDecision.actionKind === 'task' && topDecision.taskId && (
                <button type="button" className="ad-btn sm" onClick={() => jumpToTask(topDecision.taskId)}>
                  查看该任务详情 →
                </button>
              )}
              {topDecision.actionKind === 'stall' && topDecision.taskId && (
                <>
                  <button type="button" className="ad-btn sm" onClick={() => jumpToTask(topDecision.taskId)}>
                    回看轨迹 →
                  </button>
                  <button
                    type="button"
                    className="ad-btn sm primary"
                    disabled={busy}
                    onClick={() => {
                      const s = stalledAlerts.find((item) => item.taskId === topDecision.taskId)
                      void handleRequestReassignFromStall(s)
                    }}
                  >
                    通知队长改派
                  </button>
                </>
              )}
              {topDecision.actionKind === 'evidence' && (
                <button type="button" className="ad-btn sm" onClick={() => setActiveTab('evidence')}>
                  查看 SDD 证据与返修意见 →
                </button>
              )}
            </div>
            {pendingDecisions.length > 1 && (
              <details className="ad-fold" style={{ marginTop: 9, padding: '6px 9px' }}>
                <summary>查看其余 {pendingDecisions.length - 1} 项待关注事项</summary>
                {pendingDecisions.slice(1).map((item) => (
                  <div key={item.id} style={{ marginTop: 6 }}>
                    <div style={{ fontWeight: 600, fontSize: 12 }}>{item.title}</div>
                    <div className="ad-muted ad-small">{item.detail}</div>
                  </div>
                ))}
              </details>
            )}
          </div>
        ) : (
          <div className="ad-banner ok">
            <div className="ad-row-between">
              <span style={{ fontWeight: 700 }}>✓ 当前无阻塞待拍板事项</span>
              <span className="ad-badge ok">运转正常</span>
            </div>
          </div>
        )}

        <div className="ad-card">
          <div className="ad-card-hd">
            <span style={{ fontWeight: 700 }}>团队运行控制</span>
            <span className={`ad-badge ${projectStateMeta.tone}`}>{projectStateMeta.text}</span>
          </div>

          <div className="ad-row">
            {canPauseProject(projectState) && (
              <button
                type="button"
                className="ad-btn"
                disabled={busy}
                onClick={() => runUiAction('project.pause', { reason: 'user pause' })}
              >
                ⏸ 暂停团队
              </button>
            )}
            {workspaceLeaseOwner && <div role="status" className="ad-small">工作区已由「{workspaceLeaseOwner.name}」占用。请等待该团队停止并释放工作区后再继续。</div>}
            {canStopProject(projectState) && (
              <button
                type="button"
                className="ad-btn danger-ghost"
                disabled={busy}
                onClick={() => runUiAction('project.stop', { reason: 'user stop' })}
              >
                {projectState === 'stopping' ? '重试停止并释放工作区' : '停止并释放工作区'}
              </button>
            )}
            {canContinue && (
              <button
                type="button"
                className="ad-btn primary"
                disabled={busy}
                onClick={() => runUiAction('project.resume', { reason: 'user explicit resume' })}
              >
                ▶ 继续团队
              </button>
            )}
          </div>

          <form onSubmit={handleSendGuidanceForm} style={{ marginTop: 11, paddingTop: 10, borderTop: '1px solid var(--ad-border)' }}>
            <div className="ad-small" style={{ fontWeight: 600, marginBottom: 6 }}>向队长或成员发送人工指导</div>
            <div className="ad-row" style={{ flexWrap: 'nowrap' }}>
              <select
                className="ad-select"
                style={{ maxWidth: 116 }}
                value={guidanceRecipient}
                onChange={(e) => setGuidanceRecipient(e.target.value)}
              >
                {members.filter((m) => m.retireState !== 'retired').map((m) => (
                  <option key={m.id} value={m.id}>{m.displayName}</option>
                ))}
              </select>
              <input
                type="text"
                className="ad-input"
                style={{ flex: 1, minWidth: 0 }}
                value={guidanceText}
                onChange={(e) => setGuidanceText(e.target.value)}
                placeholder="补充约束或优先级…"
              />
              <button type="submit" className="ad-btn primary sm" disabled={busy || !guidanceText.trim()}>
                发送
              </button>
            </div>
          </form>
        </div>

        <details className="ad-fold">
          <summary>
            <span>角色模型档位设置</span>
            <span className="ad-muted ad-small">队长 {captainModel} · 工程 {engineerModel}</span>
          </summary>
          <form onSubmit={handleSaveModels}>
            <div className="ad-model-grid">
              {[
                ['队长', captainModel, setCaptainModel],
                ['工程师', engineerModel, setEngineerModel],
                ['独立验收', reviewerModel, setReviewerModel],
                ['Critic', criticModel, setCriticModel],
              ].map(([label, val, setter]) => (
                <label key={label} className="ad-model-cell">
                  <span>{label}</span>
                  <select className="ad-select" value={val} onChange={(e) => setter(e.target.value)}>
                    {modelChoices.map((m) => (
                      <option key={m.model} value={m.model}>{m.model}</option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
            <button type="submit" className="ad-btn sm primary" style={{ marginTop: 9 }} disabled={busy}>
              保存模型档位
            </button>
          </form>
        </details>

        <details className="ad-fold">
          <summary>
            <span>角色技能挂载（白名单）</span>
            <span className="ad-muted ad-small">
              已挂 {Object.values(snapshot?.project?.settings?.roleSkills ?? {}).reduce((n, l) => n + (Array.isArray(l) ? l.length : 0), 0)} 项
            </span>
          </summary>
          <div className="ad-muted ad-small" style={{ marginBottom: 8 }}>
            默认不挂载任何技能；仅你明确添加的技能会在派单时附带 SKILL.md 路径要求先读再开发/验收。
          </div>
          {['engineer', 'reviewer', 'critic', 'captain'].map((role) => {
            const list = Array.isArray(snapshot?.project?.settings?.roleSkills?.[role])
              ? snapshot.project.settings.roleSkills[role]
              : []
            if (list.length === 0) return null
            return (
              <div key={role} className="ad-row" style={{ marginBottom: 6, gap: 5 }}>
                <span className="ad-small" style={{ fontWeight: 600, minWidth: 52 }}>{CORE_ROLE_META[role]?.label ?? role}</span>
                {list.map((skill) => (
                  <button
                    type="button"
                    key={skill}
                    className="ad-badge lead"
                    style={{ cursor: 'pointer' }}
                    disabled={busy}
                    onClick={() => handleRemoveRoleSkill(role, skill)}
                    title="点击移除该挂载技能"
                  >
                    📘 {skill} ×
                  </button>
                ))}
              </div>
            )
          })}
          <form onSubmit={handleAddRoleSkill} className="ad-row" style={{ marginTop: 8, flexWrap: 'nowrap' }}>
            <select
              className="ad-select"
              style={{ maxWidth: 96 }}
              value={skillTargetRole}
              onChange={(e) => setSkillTargetRole(e.target.value)}
            >
              <option value="engineer">工程师</option>
              <option value="reviewer">独立验收</option>
              <option value="critic">Critic</option>
              <option value="captain">队长</option>
            </select>
            {availableSkills.length > 0 ? (
              <select
                className="ad-select"
                style={{ flex: 1, minWidth: 0 }}
                value={skillToAdd}
                onChange={(e) => setSkillToAdd(e.target.value)}
              >
                <option value="">选择本机/工作区技能…</option>
                {availableSkills.map((s) => (
                  <option key={s.name} value={s.name}>
                    {s.name} ({s.source === 'workspace' ? '工作区' : '本机'})
                  </option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                className="ad-input"
                style={{ flex: 1, minWidth: 0 }}
                value={skillToAdd}
                onChange={(e) => setSkillToAdd(e.target.value)}
                placeholder="输入技能名（如 dap-backend）"
              />
            )}
            <button type="submit" className="ad-btn sm primary" disabled={busy || !skillToAdd.trim()}>
              挂载
            </button>
          </form>
        </details>

        {prs.length > 0 && (
          <div className="ad-card">
            <div className="ad-card-hd">
              <span style={{ fontWeight: 700 }}>PR 交付与人工合并边界</span>
              <span className="ad-badge accent">{prs.length}</span>
            </div>
            {prs.map((pr) => (
              <div key={pr.id} style={{ padding: '8px 9px', borderRadius: 8, background: 'var(--ad-surface-2)', marginTop: 6 }}>
                <div className="ad-row-between">
                  <span style={{ fontWeight: 700 }}>PR #{pr.number || '?'} · {pr.title}</span>
                  <span className="ad-badge">{pr.state}</span>
                </div>
                <div className="ad-row" style={{ marginTop: 7 }}>
                  <input
                    type="text"
                    className="ad-input"
                    style={{ width: 76 }}
                    value={prNumberInput}
                    onChange={(e) => setPrNumberInput(e.target.value)}
                    placeholder="PR #"
                  />
                  <input
                    type="text"
                    className="ad-input"
                    style={{ flex: 1, minWidth: 90 }}
                    value={mergeShaInput}
                    onChange={(e) => setMergeShaInput(e.target.value)}
                    placeholder="合并 commit SHA（可选）"
                  />
                  <button
                    type="button"
                    className="ad-btn sm primary"
                    disabled={busy}
                    onClick={() => runUiAction('pr.merge.notice', {
                      prId: pr.id,
                      number: prNumberInput ? Number(prNumberInput) : pr.number,
                      mergeCommitSha: mergeShaInput || undefined,
                    })}
                  >
                    确认已合并
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {startOpBanner && !startOpBanner.active && (
          <details className="ad-fold">
            <summary>
              <span>已成功的开启记录（默认折叠）</span>
              <span className="ad-badge ok">已完成</span>
            </summary>
            <div className="ad-small ad-sub">{startOpBanner.text}</div>
          </details>
        )}
      </>
    )
  }

  return (
    <div className="ad-shell" data-theme={theme}>
      <header className="ad-top">
        <div className="ad-header-row">
          <div className="ad-brand">
            <Portrait role="captain" size={34} />
            <div style={{ minWidth: 0 }}>
              <div className="ad-brand-title">SpecoDev</div>
              <div className="ad-brand-sub">{activeWorkspaceName} · 当前会话</div>
            </div>
          </div>
          <div className="ad-row" style={{ gap: 5, flexShrink: 0 }}>
            <span className={`ad-badge ${projectStateMeta.tone}`}>{projectStateMeta.text}</span>
            <button
              type="button"
              className="ad-btn sm"
              onClick={() => {
                void pollNow()
                showToast('已同步最新快照与子代理轨迹')
              }}
              title="刷新状态"
              aria-label="刷新状态"
            >
              ↻
            </button>
          </div>
        </div>

        <nav className="ad-tabs" role="tablist" aria-label="团队面板导航">
          {TABS.map((tab) => (
            <button
              type="button"
              key={tab.id}
              role="tab"
              aria-selected={activeTab === tab.id}
              className={`ad-tab ${activeTab === tab.id ? 'active' : ''}`}
              onClick={() => {
                setActiveTab(tab.id)
                setDetailMemberId(null)
                setDetailTaskId(null)
              }}
            >
              <span>{tab.label}</span>
              {tab.id === 'decisions' && pendingDecisions.length > 0 && (
                <span className="ad-tab-dot" title={`${pendingDecisions.length} 项待关注`} />
              )}
            </button>
          ))}
        </nav>
      </header>

      <main className="ad-body">
        {connError && (
          <div className="ad-banner danger" role="alert">宿主连接异常：{connError}</div>
        )}
        {actionError && (
          <div className="ad-banner danger" role="alert">
            <div className="ad-row-between">
              <span>{actionError}</span>
              <button type="button" className="ad-btn sm" onClick={() => setActionError(null)}>关闭</button>
            </div>
          </div>
        )}
        {resumeReviewView && workspaceReview && workspaceReview.projectId === snapshot?.project?.id
          && workspaceReview.revision === snapshot?.project?.revision && (
          <div className="ad-hero-decision" role="alert">
            <div className="ad-row-between">
              <span style={{ fontWeight: 700, fontSize: 13.5 }}>{resumeReviewView.title}</span>
              <span className="ad-badge warn">待确认</span>
            </div>
            <div className="ad-sub" style={{ marginTop: 4 }}>
              {resumeReviewView.message}
            </div>
            <div style={{ marginTop: 8, fontSize: 12, display: 'grid', gap: 4 }}>
              {resumeReviewView.planLine && <div>{resumeReviewView.planLine}</div>}
              {resumeReviewView.gitLines.map((line, idx) => <div key={`git-${idx}`}>{line}</div>)}
              {resumeReviewView.coverageLines.map((line, idx) => <div key={`cov-${idx}`}>{line}</div>)}
              <div>上次：{formatWorkspaceCheckSide(workspaceReview.previous)}</div>
              <div>当前：{formatWorkspaceCheckSide(workspaceReview.current)}</div>
            </div>
            <div className="ad-row" style={{ marginTop: 10 }}>
              <button
                type="button"
                className="ad-btn primary sm"
                disabled={busy}
                onClick={() => runUiAction('project.resume', { reason: 'user confirmed workspace change' }, { resumeDigest: workspaceReview.digest })}
              >
                确认当前状态并继续
              </button>
              <button type="button" className="ad-btn sm" disabled={busy} onClick={() => setWorkspaceReview(null)}>
                取消
              </button>
            </div>
          </div>
        )}
        {workspaceCoverageNotice && workspaceCoverageNotice.lines.length > 0 && (
          <div className="ad-banner warn" role="status">
            {workspaceCoverageNotice.lines.map((line, idx) => (
              <div key={`success-cov-${idx}`}>{line}</div>
            ))}
          </div>
        )}
        {startOpBanner && startOpBanner.active && (
          <div className={`ad-banner ${startOpBanner.tone}`} role="status">
            <div style={{ fontWeight: 700 }}>{startOpBanner.text}</div>
            <div className="ad-row" style={{ marginTop: 6 }}>
              {startOpBanner.stages.map((s) => (
                <span key={s.label} className={`ad-badge ${s.tone}`}>{s.label}: {s.status}</span>
              ))}
            </div>
          </div>
        )}
        {stalledAlerts.length > 0 && (
          <div className="ad-banner warn" role="status">
            <div className="ad-row-between">
              <span style={{ fontWeight: 700 }}>
                ⚠ 疑似卡住：{stalledAlerts[0].shortId}（{stalledAlerts[0].memberName} 已 {stalledAlerts[0].idleMinutes} 分钟无新轨迹）
              </span>
            </div>
            <div className="ad-row" style={{ marginTop: 6 }}>
              <button type="button" className="ad-btn sm" onClick={() => jumpToTask(stalledAlerts[0].taskId)}>
                回看轨迹
              </button>
              <button
                type="button"
                className="ad-btn sm primary"
                disabled={busy}
                onClick={() => void handleRequestReassignFromStall(stalledAlerts[0])}
              >
                通知队长改派
              </button>
            </div>
          </div>
        )}

        {activeTab === 'station' && renderStationTab()}
        {activeTab === 'tasks' && renderTasksTab()}
        {activeTab === 'plan' && renderPlanTab()}
        {activeTab === 'evidence' && renderEvidenceTab()}
        {activeTab === 'decisions' && renderDecisionsTab()}

        <details className="ad-fold" style={{ marginTop: 'auto' }}>
          <summary>
            <span>会话与宿主诊断（默认折叠）</span>
            <span className={`ad-badge ${connected ? 'ok' : 'warn'}`}>{connected ? '已连接' : '连接中'}</span>
          </summary>
          <div className="ad-muted ad-small" style={{ fontFamily: 'var(--ad-mono)', lineHeight: 1.6 }}>
            <div>host: {snapshot?.host?.state ?? (connected ? 'online' : 'connecting')} ({snapshot?.host?.version ?? 'antigravity-2.39'})</div>
            <div>session: {conversationId ? `${conversationId.slice(0, 14)}…` : 'binding'}</div>
            <div>theme: {theme}</div>
          </div>
        </details>
      </main>

      {toastText && <div className="ad-toast" role="status">{toastText}</div>}
    </div>
  )
}
