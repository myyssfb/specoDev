import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { LedgerError } from '../shared/core/contracts.js'

const MAX_FRONTMATTER_BYTES = 8192
const MAX_SKILLS_TOTAL = 200
const INTERNAL_ORCHESTRATION_SKILLS = new Set([
  'specodev',
  'specodev-captain',
  'autodev',
  'autodev-captain',
])

function defaultSkillRoots(workspace = null) {
  const roots = []
  if (typeof workspace === 'string' && workspace.trim().length > 0) {
    roots.push({ dir: resolve(workspace, '.agents', 'skills'), source: 'workspace' })
    roots.push({ dir: resolve(workspace, '.gemini', 'skills'), source: 'workspace' })
  }
  const home = homedir()
  if (home) {
    roots.push({ dir: resolve(home, '.agents', 'skills'), source: 'user' })
    roots.push({ dir: resolve(home, '.gemini', 'config', 'skills'), source: 'user' })
    roots.push({ dir: resolve(home, '.gemini', 'antigravity', 'skills'), source: 'user' })
  }
  return roots
}

function parseSkillFrontmatter(skillPath, fallbackName) {
  try {
    const raw = readFileSync(skillPath, 'utf8').slice(0, MAX_FRONTMATTER_BYTES)
    const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/u)
    if (!match) {
      return { name: fallbackName, description: '' }
    }
    const fm = match[1]
    let name = fallbackName
    let description = ''
    const lines = fm.split(/\r?\n/u)
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      const nameMatch = line.match(/^name:\s*(.+?)\s*$/u)
      if (nameMatch) {
        const cleaned = nameMatch[1].replace(/^['"]|['"]$/gu, '').trim()
        if (cleaned) name = cleaned
        continue
      }
      const descMatch = line.match(/^description:\s*(.*)$/u)
      if (descMatch) {
        const inline = descMatch[1].trim()
        if (inline === '>' || inline === '>-' || inline === '|' || inline === '|-') {
          const collected = []
          for (let j = i + 1; j < lines.length; j += 1) {
            if (/^\s+/u.test(lines[j])) {
              collected.push(lines[j].trim())
              i = j
            } else {
              break
            }
          }
          description = collected.join(' ').trim()
        } else {
          description = inline.replace(/^['"]|['"]$/gu, '').trim()
        }
      }
    }
    return {
      name,
      description: description.length > 220 ? `${description.slice(0, 219)}…` : description,
    }
  } catch {
    return { name: fallbackName, description: '' }
  }
}

/**
 * Read-only discovery of available local & workspace Agent Skills.
 * Never mounts anything automatically — strictly an address book for explicit user selection.
 */
export function discoverAvailableSkills({ workspace = null, roots = null } = {}) {
  const scanRoots = Array.isArray(roots) ? roots : defaultSkillRoots(workspace)
  const byName = new Map()

  for (const root of scanRoots) {
    const dir = typeof root === 'string' ? root : root?.dir
    const source = typeof root === 'string' ? 'custom' : (root?.source ?? 'user')
    if (!dir || !existsSync(dir)) continue
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (byName.size >= MAX_SKILLS_TOTAL) break
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      const skillFile = join(dir, entry.name, 'SKILL.md')
      try {
        if (!existsSync(skillFile) || !statSync(skillFile).isFile()) continue
      } catch {
        continue
      }
      const meta = parseSkillFrontmatter(skillFile, entry.name)
      if (INTERNAL_ORCHESTRATION_SKILLS.has(meta.name.toLowerCase())) continue
      const key = meta.name.toLowerCase()
      if (!byName.has(key)) {
        let contentDigest = null
        try {
          contentDigest = createHash('sha256').update(readFileSync(skillFile)).digest('hex')
        } catch {
          // Unreadable SKILL.md must not be reported as resolved
          continue
        }
        byName.set(key, {
          name: meta.name,
          description: meta.description,
          skillPath: resolve(skillFile),
          contentDigest,
          source,
        })
      }
    }
  }

  const skills = [...byName.values()].sort((a, b) => {
    if (a.source !== b.source) return a.source === 'workspace' ? -1 : 1
    return a.name.localeCompare(b.name)
  })
  return {
    source: 'host_skills_catalog',
    skills,
  }
}

export function resolveMountedSkills({ skillNames = [], workspace = null, roots = null } = {}) {
  const requested = Array.isArray(skillNames)
    ? [...new Set(skillNames.map((s) => String(s ?? '').trim()).filter(Boolean))]
    : []
  if (requested.length === 0) return { resolved: [], missing: [] }

  const catalog = discoverAvailableSkills({ workspace, roots })
  const byLower = new Map(catalog.skills.map((s) => [s.name.toLowerCase(), s]))
  const resolved = []
  const missing = []
  for (const name of requested) {
    const found = byLower.get(name.toLowerCase())
    if (found) resolved.push(found)
    else missing.push(name)
  }
  return { resolved, missing }
}

export function collectEffectiveSkillNames({ role, roleSkills = {}, taskSkills = [], includeEngineerForReview = true } = {}) {
  const names = []
  const add = (list) => {
    if (!Array.isArray(list)) return
    for (const item of list) {
      const cleaned = typeof item === 'string' ? item.trim() : ''
      if (cleaned && !names.includes(cleaned)) names.push(cleaned)
    }
  }
  add(roleSkills?.[role])
  add(taskSkills)
  if (includeEngineerForReview && (role === 'reviewer' || role === 'critic')) {
    add(roleSkills?.engineer)
  }
  return names
}

/**
 * Render an explicit whitelist skill-compliance block for a member launch brief.
 * Returns empty string when no skills were explicitly mounted for this role/task.
 */
export function renderMountedSkillsBrief({ role, roleSkills = {}, taskSkills = [], workspace = null, roots = null, strict = false } = {}) {
  const effectiveNames = collectEffectiveSkillNames({ role, roleSkills, taskSkills })
  if (effectiveNames.length === 0) return ''

  const { resolved, missing } = resolveMountedSkills({ skillNames: effectiveNames, workspace, roots })
  if (strict && missing.length > 0) {
    throw new LedgerError('SKILL_MISSING', `显式挂载的技能规范缺失，无法静默忽略：${missing.join(', ')}`)
  }
  const lines = []
  if (role === 'engineer') {
    lines.push('【用户为本角色/任务显式挂载的技能规范（白名单必读）】')
    lines.push('在提交 task.restate 或修改任何代码前，你必须先用 read_file 完整阅读下方挂载技能的 SKILL.md，并在 task.restate 中写明本任务遵循的关键规范红线：')
  } else if (role === 'reviewer' || role === 'critic') {
    lines.push('【本任务关联的挂载技能规范（验收须逐条核对红线）】')
    lines.push('请用 read_file 查阅下方与实现关联的 SKILL.md，独立核验代码与测试是否遵守了对应规范红线（违反规范不得放行）：')
  } else {
    lines.push('【项目当前按角色挂载的技能规范（白名单）】')
  }

  for (const item of resolved) {
    const desc = item.description ? ` — ${item.description}` : ''
    const digestTag = item.contentDigest ? ` [sha256:${item.contentDigest}]` : ''
    lines.push(`- ${item.name} (${item.source})${digestTag}: ${item.skillPath}${desc}`)
  }
  for (const name of missing) {
    lines.push(`- ${name}: (未在标准本地目录解析到 SKILL.md 路径，请按名称核对宿主已加载技能)`)
  }
  return lines.join('\n')
}
