import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { lstat, readlink, realpath } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { LedgerError } from '../shared/core/contracts.js'

const run = promisify(execFile)
const hash = value => createHash('sha256').update(value).digest('hex')
const unavailable = () => new LedgerError('WORKSPACE_CHECK_FAILED', '无法安全核对 Git 工作区。请检查仓库根目录、索引、冲突和文件权限后重试。')
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIR|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|PREFIX|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM)$/iu.test(key)))
gitEnv.GIT_OPTIONAL_LOCKS = '0'
gitEnv.GIT_TERMINAL_PROMPT = '0'

async function dirtyFile(root, name, budget) {
  const path = resolve(root, name)
  if (!path.startsWith(root + sep)) throw unavailable()
  try {
    const stat = await lstat(path)
    if (await realpath(dirname(path)) !== dirname(path)) throw unavailable()
    if (stat.isSymbolicLink()) return ['link', hash(await readlink(path))]
    if (!stat.isFile()) throw unavailable()
    const digest = createHash('sha256')
    for await (const chunk of createReadStream(path)) {
      budget.remaining -= chunk.length
      if (budget.remaining < 0) throw unavailable()
      digest.update(chunk)
    }
    return [stat.mode, digest.digest('hex')]
  } catch (error) {
    if (error.code === 'ENOENT') return ['missing']
    throw error
  }
}

// Read-only byte digest of Git index/config/refs metadata. The resume inspection must not
// mutate these files; hashing before and after proves the inspection itself was read-only.
function gitMetadataDigest(gitDir) {
  const entries = []
  const addFile = (absPath, label) => {
    if (!existsSync(absPath)) return
    const stat = statSync(absPath)
    if (!stat.isFile()) return
    entries.push([label, hash(readFileSync(absPath))])
  }
  addFile(join(gitDir, 'index'), 'index')
  addFile(join(gitDir, 'config'), 'config')
  addFile(join(gitDir, 'HEAD'), 'HEAD')
  addFile(join(gitDir, 'packed-refs'), 'packed-refs')
  const walkRefs = (dir) => {
    if (!existsSync(dir)) return
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name)
      const stat = statSync(abs)
      if (stat.isDirectory()) walkRefs(abs)
      else if (stat.isFile()) {
        entries.push([`refs/${relative(join(gitDir, 'refs'), abs).replaceAll('\\', '/')}`, hash(readFileSync(abs))])
      }
    }
  }
  walkRefs(join(gitDir, 'refs'))
  return hash(JSON.stringify(entries))
}

// Porcelain v2 includes HEAD and index object IDs. Hash actual dirty bytes too,
// since editing an already modified or untracked path need not change its status.
export async function inspectResumeWorkspace(workspace) {
  try {
    const root = await realpath(workspace)
    const gitDir = join(root, '.git')
    for (let dir = root; ; dir = dirname(dir)) {
      const marker = await lstat(join(dir, '.git')).catch(error => {
        if (error.code !== 'ENOENT') throw error
        return null
      })
      if (marker) {
        if (dir !== root || marker.isSymbolicLink()) throw unavailable()
        break
      }
      if (dirname(dir) === dir) {
        return {
          kind: 'plain',
          covered: false,
          uncovered: ['non_git_directory'],
          coverageNotice: '非 Git 目录：未纳入 Git 基线比对，不能宣称工作区文件完全一致',
        }
      }
    }
    const metaBefore = gitMetadataDigest(gitDir)
    const { stdout, stderr } = await run('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false',
      'status', '--porcelain=v2', '--branch', '--no-ahead-behind', '--no-renames', '--untracked-files=all', '--ignore-submodules=none', '-z'],
    { cwd: root, env: gitEnv, windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024, encoding: 'buffer' })
    const metaAfter = gitMetadataDigest(gitDir)
    if (metaBefore !== metaAfter) throw unavailable()
    if (stderr.length) throw unavailable()
    const records = new TextDecoder('utf-8', { fatal: true }).decode(stdout).split('\0').filter(Boolean)
    const branch = records.find(line => line.startsWith('# branch.head '))?.slice(14)
    const head = records.find(line => line.startsWith('# branch.oid '))?.slice(13)
    if (!branch || !head) throw unavailable()
    const changes = []
    const budget = { remaining: 128 * 1024 * 1024 }
    for (const line of records) {
      if (line.startsWith('# ')) continue
      const match = /^1 (\S{2}) \S+ (?:\S+ ){5}([\s\S]+)$/u.exec(line)
      const name = line.startsWith('? ') ? line.slice(2) : match?.[2]
      if (!name || changes.length >= 4096) throw unavailable()
      changes.push([line, await dirtyFile(root, name, budget)])
    }
    return {
      kind: 'git',
      branch,
      head,
      count: changes.length,
      digest: hash(JSON.stringify(changes)),
      covered: true,
      coverage: {
        gitTrackedAndUntracked: true,
        ignoredFiles: false,
        ignoredFilesNotice: 'Git 忽略文件未纳入本次比对',
      },
      coverageNotice: 'Git 忽略文件未纳入本次比对',
    }
  } catch { throw unavailable() }
}

export function reviewWorkspace(project, previous, current, confirmation, options = {}) {
  if (current.kind === 'plain') {
    if (previous && previous.kind !== 'plain') throw unavailable()
    return null
  }
  // F15 (S10-08): Canonicalize workspace identity and bind it directly into the confirmation digest.
  const workspace = typeof project.workspace === 'string' && project.workspace.trim().length > 0
    ? resolve(project.workspace).replaceAll('\\', '/').replace(/\/+$/u, '')
    : ''
  const planRevision = Number.isSafeInteger(options?.planRevision) ? options.planRevision : null
  const previousPlanRevision = Number.isSafeInteger(previous?.planRevision) ? previous.planRevision : null
  const planChanged = Boolean(previous && previousPlanRevision !== planRevision)
  const branchChanged = previous?.kind === 'git' && previous.branch !== current.branch
  const headChanged = previous?.kind === 'git' && previous.head !== current.head
  const contentChanged = previous?.kind === 'git' && previous.digest !== current.digest
  const gitChanged = Boolean(branchChanged || headChanged || contentChanged)
  const unknownBaseline = previous === null || previous === undefined
  const unchanged = previous?.kind === 'git' && !branchChanged && !headChanged && !contentChanged
    && !planChanged
    && (previous.workspace === undefined || previous.workspace === workspace)
    && (previous.planRevision === undefined || previous.planRevision === planRevision)
  if (unchanged) return null
  const digest = hash(JSON.stringify([project.id, project.sessionId, project.revision, workspace, planRevision, previous, current]))
  if (confirmation === digest) return null
  const changeKinds = []
  if (planChanged) changeKinds.push('plan')
  if (branchChanged) changeKinds.push('git_branch')
  if (headChanged) changeKinds.push('git_head')
  if (contentChanged) changeKinds.push('git_content')
  if (previous && previous.kind !== 'git' && current.kind === 'git') changeKinds.push('baseline_unknown')
  if (changeKinds.length === 0) changeKinds.push(unknownBaseline ? 'baseline_unknown' : 'workspace_metadata')
  let message
  if (planChanged && gitChanged) {
    message = `队长计划修订（v${previousPlanRevision ?? '?'} → v${planRevision}）与 Git 状态均已变化：请同时核对当前计划是否仍适用，以及下方 Git 实际差异。`
  } else if (planChanged) {
    message = `队长计划修订已从 v${previousPlanRevision ?? '?'} 更新为 v${planRevision}；工作区 Git 分支、HEAD 与内容未变化。请核对当前计划是否仍适用于本次继续。`
  } else if (branchChanged || headChanged) {
    message = 'Git 分支或 HEAD 提交与上次暂停、停止时不同；请核对下方分支/提交差异。'
  } else if (contentChanged) {
    message = 'Git 工作区未提交或已暂存内容与上次暂停、停止时不同；请核对下方文件数量与差异。'
  } else if (unknownBaseline) {
    message = '缺少可比较的暂停/停止基线（可能是插件重启或首次记录）；请核对当前工作区与计划后确认继续。'
  } else {
    message = '本次继续前需核对工作区、计划版本及覆盖范围。'
  }
  return {
    projectId: project.id,
    revision: project.revision,
    workspace,
    previous: previous?.kind === 'git'
      ? { ...previous, workspace: previous.workspace ?? workspace, planRevision: previousPlanRevision }
      : null,
    current,
    planRevision,
    previousPlanRevision,
    planChanged,
    gitChanged,
    changeKinds,
    gitChanges: {
      branchChanged: Boolean(branchChanged),
      headChanged: Boolean(headChanged),
      contentChanged: Boolean(contentChanged),
      previousBranch: previous?.branch ?? null,
      currentBranch: current?.branch ?? null,
      previousHead: previous?.head ?? null,
      currentHead: current?.head ?? null,
      previousCount: previous?.count ?? null,
      currentCount: current?.count ?? null,
    },
    message,
    planStaleNotice: planChanged
      ? `队长计划修订 v${previousPlanRevision ?? '?'} → v${planRevision}：请核对当前计划是否仍适用于本次继续`
      : null,
    coverageNotice: current?.coverageNotice ?? null,
    uncovered: Array.isArray(current?.uncovered) ? current.uncovered : [],
    digest,
  }
}
