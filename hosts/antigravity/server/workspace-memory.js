import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { redactSensitiveText } from '../shared/host/evidence.js'
import { applyControlledArchiveWriteSync } from './controlled-write.js'

/**
 * Workspace-resident, git-tracked project memory for the Antigravity host.
 *
 *   <workspace>/.specodev/constitution.md    project rules the captain/reviewer must read
 *   <workspace>/.specodev/specs/<req>.md     accepted requirement spec + evidence archive
 *   <workspace>/.specodev/memory/lessons.md  appended decisions / pitfalls (bounded, idempotent)
 *
 * Legacy `.autodev/` directories are read as a seamless fallback so existing
 * projects keep continuity; new archives are always written under `.specodev/`.
 */

export const SPECODEV_DIR = '.specodev'
export const LEGACY_AUTODEV_DIR = '.autodev'
export const AUTODEV_DIR = SPECODEV_DIR
const MAX_CONSTITUTION_CHARS = 4000
const MAX_SPEC_INDEX = 12
const MAX_SPEC_EXCERPT = 700
const MAX_LESSONS_CHARS = 3000
const SAFE_ID_RE = /[^A-Za-z0-9._-]+/gu

function specodevRoot(workspace, dirName = SPECODEV_DIR) {
  return resolve(workspace, dirName)
}

function insideRoot(root, candidate) {
  const full = resolve(candidate)
  return full === root || full.startsWith(`${root}${sep}`)
}

function safeName(id) {
  const cleaned = String(id ?? 'req').replace(SAFE_ID_RE, '-').replace(/^-+|-+$/gu, '').slice(0, 80)
  return cleaned.length > 0 ? cleaned : 'req'
}

function clip(text, limit) {
  const str = String(text ?? '')
  return str.length > limit ? `${str.slice(0, limit)}…` : str
}

function readBounded(path, limit) {
  try {
    if (!existsSync(path) || !statSync(path).isFile()) return null
    return clip(sanitize(readFileSync(path, 'utf8')).trim(), limit)
  } catch {
    return null
  }
}

function sanitize(text) {
  return redactSensitiveText(text)
}

const ARCHIVE_PREFIX = '<!-- specodev-archive '

function archiveStatus(body, workspace, context) {
  if (!body.startsWith(ARCHIVE_PREFIX)) {
    // Older generated files lack the full identity needed for an acceptance check.
    return body.includes('- 归档时间：') && body.includes('- 独立验收：通过') ? 'historical' : 'reference'
  }
  try {
    const nlIdx = body.indexOf('\n')
    const header = (nlIdx === -1 ? body : body.slice(0, nlIdx)).trimEnd()
    if (!header.endsWith(' -->')) return 'historical'
    const parsed = JSON.parse(header.slice(ARCHIVE_PREFIX.length, -4))
    const { projectId, requirementId, snapshotId } = parsed
    const archivedSpecVersion = Number.isSafeInteger(parsed.specVersion) ? parsed.specVersion : 1
    const project = context?.ledger?.getProject(projectId)
    if (!project || resolve(project.workspace) !== resolve(workspace)) return 'historical'
    const accepted = context.acceptance.assertRequirementAccepted(projectId, requirementId, snapshotId)
    const reqSpecVersion = accepted?.specVersion ?? context?.ledger?.getRequirement?.(projectId, requirementId)?.specVersion ?? 1
    if (archivedSpecVersion !== reqSpecVersion) return 'historical'

    // I15: Verify archive body & full-file SHA-256 against ledger manifest (and header bodySha256).
    const bodyWithoutHeader = nlIdx === -1 ? '' : body.slice(nlIdx + 1)
    const actualBodySha256 = createHash('sha256').update(bodyWithoutHeader, 'utf8').digest('hex')
    const actualFullSha256 = createHash('sha256').update(body, 'utf8').digest('hex')
    if (typeof parsed.bodySha256 === 'string' && parsed.bodySha256.toLowerCase() !== actualBodySha256) {
      return 'corrupt'
    }
    const manifest = typeof context?.ledger?.getArchiveManifest === 'function'
      ? context.ledger.getArchiveManifest({ projectId, requirementId, snapshotId, specVersion: archivedSpecVersion })
      : null
    if (manifest) {
      if (manifest.bodySha256 !== actualBodySha256 || manifest.fullSha256 !== actualFullSha256) {
        return 'corrupt'
      }
    } else if (typeof context?.ledger?.getArchiveManifest === 'function') {
      // I15: Never trust a self-signed bodySha256 inside an untrusted markdown header when the ledger has no manifest row!
      return 'historical'
    } else if (typeof parsed.bodySha256 !== 'string') {
      return 'historical'
    }
    return 'accepted'
  } catch {
    return 'historical'
  }
}

/** Without ledger context this is a raw disk index only. Briefs always require a verified status. */
export function readWorkspaceMemory(workspace, context) {
  if (typeof workspace !== 'string' || workspace.length === 0) {
    return { constitution: null, constitutionFile: null, constitutionDigest: null, specs: [], lessons: null, lessonsFile: null, empty: true }
  }
  const primary = specodevRoot(workspace, SPECODEV_DIR)
  const legacy = specodevRoot(workspace, LEGACY_AUTODEV_DIR)

  let constitutionAbs = join(primary, 'constitution.md')
  let constitution = readBounded(constitutionAbs, MAX_CONSTITUTION_CHARS)
  let constitutionFile = constitution ? `${SPECODEV_DIR}/constitution.md` : null
  if (!constitution) {
    constitutionAbs = join(legacy, 'constitution.md')
    constitution = readBounded(constitutionAbs, MAX_CONSTITUTION_CHARS)
    if (constitution) constitutionFile = `${LEGACY_AUTODEV_DIR}/constitution.md`
  }
  let constitutionDigest = null
  if (constitution && existsSync(constitutionAbs)) {
    try { constitutionDigest = createHash('sha256').update(readFileSync(constitutionAbs)).digest('hex') } catch { constitutionDigest = null }
  }

  let lessons = readBounded(join(primary, 'memory', 'lessons.md'), MAX_LESSONS_CHARS)
  let lessonsFile = lessons ? `${SPECODEV_DIR}/memory/lessons.md` : null
  if (!lessons) {
    lessons = readBounded(join(legacy, 'memory', 'lessons.md'), MAX_LESSONS_CHARS)
    if (lessons) lessonsFile = `${LEGACY_AUTODEV_DIR}/memory/lessons.md`
  }

  const collected = []
  for (const [dirName, root] of [[SPECODEV_DIR, primary], [LEGACY_AUTODEV_DIR, legacy]]) {
    const specDir = join(root, 'specs')
    try {
      if (!existsSync(specDir)) continue
      for (const name of readdirSync(specDir)) {
        if (!name.endsWith('.md')) continue
        const full = join(specDir, name)
        collected.push({ file: `${dirName}/specs/${name}`, full, mtime: statSync(full).mtimeMs })
      }
    } catch { /* unreadable archive is treated as empty */ }
  }
  collected.sort((a, b) => b.mtime - a.mtime)
  const specs = []
  for (const item of collected) {
    if (specs.length >= MAX_SPEC_INDEX) break
    let body = null
    try {
      if (existsSync(item.full) && statSync(item.full).isFile()) {
        body = readFileSync(item.full, 'utf8')
      }
    } catch { body = null }
    if (!body || body.trim().length === 0) continue
    const status = archiveStatus(body, workspace, context)
    if (context && (status === 'historical' || status === 'corrupt')) continue
    const text = body.startsWith(ARCHIVE_PREFIX) ? body.slice(body.indexOf('\n') + 1) : body
    specs.push({ file: item.file, excerpt: clip(sanitize(text).trim(), MAX_SPEC_EXCERPT), status })
  }
  return {
    constitution,
    constitutionFile,
    constitutionDigest,
    specs,
    lessons,
    lessonsFile,
    empty: !constitution && specs.length === 0 && !lessons,
  }
}

/** Render workspace memory as a bounded brief section (empty string when there is none). */
export function renderMemoryBrief(memory, { includeSpecs = true } = {}) {
  if (!memory || memory.empty) return ''
  const parts = []
  if (memory.constitution) {
    const cFile = memory.constitutionFile ?? `${SPECODEV_DIR}/constitution.md`
    const cDigest = memory.constitutionDigest ? ` [sha256:${memory.constitutionDigest}]` : ''
    parts.push(`【项目宪法 ${cFile}${cDigest} —— 拆卡与验收必须遵守，违反视为不通过】\n${sanitize(memory.constitution)}`)
  }
  if (includeSpecs) {
    for (const [status, heading] of [
      ['accepted', `已验收的历史规格（${SPECODEV_DIR}/specs/，改动前先确认不破坏）`],
      ['reference', '工作区参考资料（未经独立验收）'],
    ]) {
      const entries = memory.specs.filter(s => s.status === status)
      if (entries.length) parts.push([`【${heading}】`, ...entries.map(s => `- ${s.file}\n${sanitize(s.excerpt)}`)].join('\n'))
    }
  }
  if (includeSpecs && memory.lessons) {
    const lFile = memory.lessonsFile ?? `${SPECODEV_DIR}/memory/lessons.md`
    parts.push(`【既往决定与踩坑（${lFile}）】\n${sanitize(memory.lessons)}`)
  }
  return parts.join('\n\n')
}

function controlledArchiveWrite(workspace, relativePath, content, verifyAuthorization) {
  const res = applyControlledArchiveWriteSync({
    workspace,
    relativePath,
    content,
    verifyAuthorization,
  })
  if (!res.ok) {
    throw Object.assign(new Error(res.reason || 'controlled archive write denied'), { code: res.code })
  }
  return res
}

function fmtDate(ms) {
  try { return new Date(ms).toISOString() } catch { return '' }
}

/**
 * Archive an independently accepted requirement. Idempotent per requirement and snapshot:
 * the spec file is rewritten from the ledger, lessons are appended once per
 * marker. Returns { archived, specPath, lessonsAdded } or { archived: false, reason }.
 */
export function archiveAcceptedRequirement({ ledger, acceptance, projectId, requirementId, snapshotId, now = Date.now() }) {
  const project = ledger.getProject(projectId)
  if (!project || typeof project.workspace !== 'string') return { archived: false, reason: 'PROJECT_NOT_FOUND' }
  const requirement = ledger.listRequirements(projectId).find((r) => r.id === requirementId)
  if (!requirement) return { archived: false, reason: 'REQUIREMENT_NOT_FOUND' }
  const reviews = ledger.listReviews(projectId, { requirementId })
  let accepted
  try {
    accepted = acceptance.assertRequirementAccepted(projectId, requirementId, snapshotId)
  } catch (error) {
    return { archived: false, reason: error.code ?? 'ACCEPTANCE_CHECK_FAILED', detail: error.message }
  }
  const passed = reviews.filter(r => accepted.reviewIds.includes(r.id))

  const root = specodevRoot(project.workspace, SPECODEV_DIR)
  const specsDir = join(root, 'specs')
  const memoryDir = join(root, 'memory')
  const projectTag = safeName(String(projectId).slice(-8))
  const specVersion = accepted.specVersion ?? requirement.specVersion ?? 1
  const baseIdentity = JSON.stringify({ projectId, requirementId, snapshotId, specVersion })
  const version = createHash('sha256').update(baseIdentity).digest('hex').slice(0, 16)
  const specFileName = `${safeName(requirementId)}-${projectTag}-${version}.md`
  const specPath = join(specsDir, specFileName)
  const lessonsPath = join(memoryDir, 'lessons.md')
  if (!insideRoot(root, specPath) || !insideRoot(root, lessonsPath)) {
    return { archived: false, reason: 'PATH_ESCAPE' }
  }

  const tasks = ledger.listTasks(projectId).filter((t) => t.requirementId === requirementId)
  const taskIndex = new Map(tasks.map((t, i) => [t.id, `T${i + 1}`]))
  const taskIds = new Set(tasks.map((t) => t.id))
  const evidence = ledger.listEvidence(projectId).filter(e => accepted.evidenceIds.includes(e.id) && e.snapshotId === snapshotId)
  const criteria = Array.isArray(requirement.acceptanceCriteria) ? requirement.acceptanceCriteria : []

  if (existsSync(specPath)) {
    const existingHead = readBounded(specPath, 1024)?.split('\n', 1)[0]?.trimEnd() ?? ''
    let matchesIdentity = false
    if (existingHead.startsWith(ARCHIVE_PREFIX) && existingHead.endsWith(' -->')) {
      try {
        const parsed = JSON.parse(existingHead.slice(ARCHIVE_PREFIX.length, -4))
        matchesIdentity = parsed.projectId === projectId && parsed.requirementId === requirementId
          && parsed.snapshotId === snapshotId && (parsed.specVersion ?? 1) === specVersion
      } catch { matchesIdentity = false }
    }
    if (!matchesIdentity) {
      return { archived: false, reason: 'ARCHIVE_PATH_OCCUPIED' }
    }
  }
  const bodyLines = []
  bodyLines.push(`# ${sanitize(requirement.title)}`)
  bodyLines.push(`- Snapshot: ${snapshotId}`)
  bodyLines.push(`- SpecVersion: v${specVersion}`)
  bodyLines.push('')
  bodyLines.push(`- 需求 ID：\`${requirementId}\``)
  bodyLines.push(`- 归档时间：${fmtDate(now)}`)
  bodyLines.push(`- 独立验收：通过（${passed.length} 次终裁）`)
  bodyLines.push('')
  bodyLines.push('## 验收标准（规格原文）')
  criteria.forEach((c, i) => {
    const text = typeof c === 'string' ? c : (c?.text ?? '')
    const cid = typeof c === 'string' ? `ac-${i + 1}` : (c?.id ?? `ac-${i + 1}`)
    bodyLines.push(`${i + 1}. **${cid}**　${sanitize(text)}`)
  })
  bodyLines.push('')
  bodyLines.push('## 实现与文件')
  for (const t of tasks) {
    const files = Array.isArray(t.inScope) && t.inScope.length > 0 ? `　文件：${t.inScope.map((f) => `\`${f}\``).join('、')}` : ''
    const summary = typeof t.result?.summary === 'string' && t.result.summary ? `\n   - 摘要：${clip(sanitize(t.result.summary), 300)}` : ''
    bodyLines.push(`- ${taskIndex.get(t.id)}（${t.kind}，${t.state}）${sanitize(t.title)}${files}${summary}`)
  }
  bodyLines.push('')
  bodyLines.push('## 主机实测收据')
  if (evidence.length === 0) {
    bodyLines.push('- （无）')
  } else {
    for (const e of evidence) {
      bodyLines.push(`- ${taskIndex.get(e.taskId) ?? e.taskId} · ${e.commandId ?? 'verify'} · ${e.status} (exit ${e.exitCode ?? '?'})`)
    }
  }
  bodyLines.push('')
  bodyLines.push('## 独立验收结论')
  for (const r of passed) {
    bodyLines.push(`- ✓ 通过：${clip(sanitize(r.reason ?? ''), 400)}`)
  }
  const normativeRefs = Array.isArray(accepted.normativeRefs) ? accepted.normativeRefs : []
  if (normativeRefs.length > 0) {
    bodyLines.push('')
    bodyLines.push('## 适用工程规范与摘要')
    const seenRef = new Set()
    for (const ref of normativeRefs) {
      const key = `${ref.kind}:${ref.name}:${ref.contentDigest ?? ''}`
      if (seenRef.has(key)) continue
      seenRef.add(key)
      const digest = ref.contentDigest ? ` (sha256:${ref.contentDigest.slice(0, 12)})` : ''
      bodyLines.push(`- [${ref.kind}] ${sanitize(ref.name)}${digest}`)
    }
  }
  const resolvedFindings = Array.isArray(accepted.resolvedFindingIds) ? accepted.resolvedFindingIds : []
  if (resolvedFindings.length > 0) {
    bodyLines.push('')
    bodyLines.push(`## 已关闭验收发现：${resolvedFindings.map((id) => `\`${id}\``).join('、')}`)
  }
  bodyLines.push('')
  const bodyContent = `${bodyLines.join('\n')}\n`
  const bodySha256 = createHash('sha256').update(bodyContent, 'utf8').digest('hex')
  const marker = `${ARCHIVE_PREFIX}${JSON.stringify({ projectId, requirementId, snapshotId, specVersion, bodySha256 })} -->`
  const fullContent = `${marker}\n${bodyContent}`
  const fullSha256 = createHash('sha256').update(fullContent, 'utf8').digest('hex')

  const verifyArchiveAuth = () => {
    const liveProject = ledger.getProject(projectId)
    if (!liveProject || resolve(liveProject.workspace) !== resolve(project.workspace)) {
      return { ok: false, code: 'PROJECT_NOT_FOUND', reason: 'project workspace changed or missing' }
    }
    return { ok: true }
  }
  const specRelPath = `${SPECODEV_DIR}/specs/${specFileName}`
  controlledArchiveWrite(project.workspace, specRelPath, fullContent, verifyArchiveAuth)
  if (typeof ledger.recordArchiveManifest === 'function') {
    ledger.recordArchiveManifest({
      projectId,
      requirementId,
      snapshotId,
      specVersion,
      specPath: specRelPath,
      bodySha256,
      fullSha256,
    })
  }

  // Lessons: prior needs_revision findings and failed tasks become pitfalls; each marker is appended once.
  const lessonLines = []
  for (const r of reviews.filter((x) => x.state === 'final' && x.verdict === 'needs_revision')) {
    lessonLines.push({ marker: `review:${r.id}`, text: `返修意见：${clip(sanitize(r.reason ?? ''), 300)}` })
  }
  let failures = []
  try { failures = ledger.listFailures(projectId).filter((f) => taskIds.has(f.taskId)) } catch { failures = [] }
  for (const f of failures) {
    lessonLines.push({ marker: `failure:${f.id ?? `${f.taskId}:${f.code}`}`, text: `${taskIndex.get(f.taskId) ?? f.taskId} 失败（${f.code}）：${clip(sanitize(f.summary ?? ''), 240)}` })
  }
  let lessonsAdded = 0
  if (lessonLines.length > 0) {
    const existing = existsSync(lessonsPath) ? readFileSync(lessonsPath, 'utf8') : '# 既往决定与踩坑\n\n'
    let next = existing
    for (const l of lessonLines) {
      if (existing.includes(`<!-- ${l.marker} -->`)) continue
      next += `- [${requirementId}] ${l.text} <!-- ${l.marker} -->\n`
      lessonsAdded += 1
    }
    if (lessonsAdded > 0) {
      controlledArchiveWrite(project.workspace, `${SPECODEV_DIR}/memory/lessons.md`, next, verifyArchiveAuth)
    }
  }

  return {
    archived: true,
    specPath: `${SPECODEV_DIR}/specs/${specFileName}`,
    specFile: specPath,
    specVersion,
    lessonsAdded,
  }
}

const EARS_PATTERNS = [
  /^(当|如果|若|在).{1,}(时|后|情况下|的情况下).{0,}(系统|应用|服务|接口|函数|模块|[\w.()/-]+)?.{0,}(应|应当|必须|不得|不应)/u,
  /^(系统|应用|服务|接口|函数|模块|[\w.()/-]+).{0,}(应|应当|必须|不得|不应)/u,
  /^(when|if|while|where)\b.+\b(shall|must|should)\b/iu,
  /^(the\s+)?[\w\s.()/-]+\b(shall|must)\b/iu,
]

/** Advisory EARS lint: returns hints for criteria that are not testable-condition shaped. */
export function lintAcceptanceCriteria(criteria) {
  const list = Array.isArray(criteria) ? criteria : []
  const hints = []
  list.forEach((c, i) => {
    const text = String(typeof c === 'string' ? c : (c?.text ?? '')).trim()
    const id = typeof c === 'string' ? `ac-${i + 1}` : (c?.id ?? `ac-${i + 1}`)
    if (text.length === 0) {
      hints.push({ criterionId: id, issue: 'EMPTY', suggestion: '验收标准不能为空' })
      return
    }
    const vague = /(尽量|适当|合理|友好|良好|优化|更好|等等|相关|some|good|nice|appropriate)/iu.test(text)
    const earsShaped = EARS_PATTERNS.some((re) => re.test(text))
    if (!earsShaped) {
      hints.push({
        criterionId: id,
        issue: 'NOT_EARS',
        suggestion: '建议改写为“当〈条件〉时，〈对象〉应〈可观察结果〉”，例如：当输入 (2,3) 时，multiply 应返回 6',
      })
    } else if (vague) {
      hints.push({ criterionId: id, issue: 'VAGUE', suggestion: '含“适当/合理/尽量”等不可测词，请换成可断言的具体结果' })
    }
  })
  return hints
}
