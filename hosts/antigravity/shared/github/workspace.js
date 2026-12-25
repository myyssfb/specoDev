import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'

/**
 * Safe Git workspace adapter for the current project working tree.
 *
 * All Git access goes through the host-provided `runGit` executor as fixed
 * subcommand + argument arrays. This module never imports child_process, never
 * builds a shell string, never resets/cleans/overwrites user changes, and never
 * handles credentials: remote authentication belongs to the host executor.
 */

export class WorkspaceError extends Error {
  constructor(code, message, options = {}) {
    super(message)
    this.name = 'WorkspaceError'
    this.code = code
    if (options.blockers !== undefined) this.blockers = options.blockers
    if (options.exitCode !== undefined) this.exitCode = options.exitCode
  }
}

const ALLOWED_GIT_COMMANDS = new Set([
  'rev-parse', 'branch', 'status', 'diff', 'diff-tree', 'ls-files', 'ls-tree', 'merge-base', 'remote', 'switch', 'add', 'commit', 'push',
])
const HEX_COMMIT = /^[0-9a-f]{7,64}$/iu
const OWNER_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/iu
const REPO_PATTERN = /^[a-z0-9_.-]{1,100}$/iu
const MAX_REVIEWED_FILE_BYTES = 8 * 1024 * 1024
const MAX_REVIEWED_FILES = 4000

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function text(value, label, maximum) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maximum) {
    throw new WorkspaceError('INVALID_INPUT', `${label} must be a non-empty string of at most ${maximum} characters`)
  }
  return value.trim()
}

function normalizePath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096 || value.includes('\0')) {
    throw new WorkspaceError('INVALID_INPUT', 'workspace paths must be non-empty strings without NUL bytes')
  }
  const path = value.replaceAll('\\', '/')
  if (path.startsWith('/') || /^[A-Za-z]:/u.test(path)) {
    throw new WorkspaceError('INVALID_INPUT', 'workspace paths must be project-relative POSIX paths')
  }
  const segments = path.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new WorkspaceError('INVALID_INPUT', 'workspace paths cannot contain empty, "." or ".." segments')
  }
  return path
}

function normalizePaths(values) {
  if (!Array.isArray(values)) throw new WorkspaceError('INVALID_INPUT', 'paths must be an array')
  return [...new Set(values.map(normalizePath))]
}

function parsePorcelainZ(stdout) {
  const index = new Set()
  const worktree = new Set()
  const untracked = new Set()
  const tokens = String(stdout).split('\0')
  for (let position = 0; position < tokens.length; position += 1) {
    const entry = tokens[position]
    if (!entry) continue
    const status = entry.slice(0, 2)
    const path = entry.slice(3)
    if (status === '??') {
      untracked.add(path)
      continue
    }
    if (status[0] !== ' ' && status[0] !== '?') index.add(path)
    if (status[1] !== ' ' && status[1] !== '?') worktree.add(path)
    if (status.includes('R') || status.includes('C')) position += 1 // skip the rename source token
  }
  return {
    statusIndex: [...index].sort(),
    statusWorktree: [...worktree].sort(),
    untracked: [...untracked].sort(),
  }
}

function parseGitHubRemote(raw) {
  const value = String(raw).trim()
  if (!value) return { repository: null, unsafe: false }
  if (/^https?:\/\//iu.test(value)) {
    let url
    try {
      url = new URL(value)
    } catch {
      return { repository: null, unsafe: true }
    }
    if (url.protocol !== 'https:' || !/(^|\.)github\.com$/iu.test(url.hostname)) return { repository: null, unsafe: false }
    if (url.username || url.password) return { repository: null, unsafe: true }
    const parts = url.pathname.replace(/^\/+/u, '').replace(/\.git$/u, '').split('/')
    if (parts.length !== 2 || !OWNER_PATTERN.test(parts[0]) || !REPO_PATTERN.test(parts[1])) {
      return { repository: null, unsafe: true }
    }
    return { repository: { owner: parts[0], repo: parts[1] }, unsafe: false }
  }
  const match = /^(?:ssh:\/\/)?git@github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/iu.exec(value)
  if (match === null || !OWNER_PATTERN.test(match[1]) || !REPO_PATTERN.test(match[2])) {
    return { repository: null, unsafe: true }
  }
  return { repository: { owner: match[1], repo: match[2] }, unsafe: false }
}

function validBranchName(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 &&
    !value.startsWith('-') && !value.endsWith('/') && !value.endsWith('.') && !value.includes('..') &&
    !value.includes('@{') && !/[\u0000-\u0020\u007f-\u009f~^:?*[\\]/u.test(value) &&
    value.split('/').every((part) => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'))
}

function taskBranchName(requirementId) {
  const safe = String(requirementId).toLowerCase().replace(/[^a-z0-9._-]/gu, '-').replace(/^-+/u, '').slice(0, 60)
  return `autodev/${safe || 'requirement'}`
}

/**
 * @param {object} options
 * @param {object} options.host  must expose runGit({projectId,operationId,args,cwd})
 * @param {object} options.ledger read-only project/task/snapshot access and optional operation settlement
 */
export function createWorkspaceAdapter({ host, ledger, clock = Date.now, remote = 'origin', baseRef = 'main', allowedBaseFiles = ['README.md'] } = {}) {
  if (typeof host?.runGit !== 'function') throw new WorkspaceError('INVALID_INPUT', 'createWorkspaceAdapter requires host.runGit')
  if (!ledger || typeof ledger.getProject !== 'function' || typeof ledger.listTasks !== 'function') {
    throw new WorkspaceError('INVALID_INPUT', 'createWorkspaceAdapter requires the ledger read interface')
  }

  async function runGit(projectId, args, { operationId = null, allowFailure = false } = {}) {
    if (!Array.isArray(args) || args.length === 0) throw new WorkspaceError('INVALID_INPUT', 'git arguments are required')
    if (!ALLOWED_GIT_COMMANDS.has(args[0])) throw new WorkspaceError('GIT_UNSUPPORTED', 'this Git command is not allowed')
    for (const arg of args) {
      if (typeof arg !== 'string' || arg.length > 4096 || arg.includes('\0') || arg.includes('\n')) {
        throw new WorkspaceError('INVALID_INPUT', 'git arguments must be single-line strings')
      }
    }
    let result
    try {
      result = await host.runGit({ projectId, operationId, args: [...args], cwd: null })
    } catch {
      throw new WorkspaceError('GIT_EXECUTOR_FAILED', 'the host Git executor failed before returning a result')
    }
    if (result === null || typeof result !== 'object' || !Number.isInteger(result.exitCode) ||
        typeof result.stdout !== 'string' || (result.stderr !== undefined && typeof result.stderr !== 'string')) {
      throw new WorkspaceError('GIT_EXECUTOR_INVALID', 'the host Git executor returned an invalid result')
    }
    if (result.exitCode !== 0 && !allowFailure) {
      throw new WorkspaceError('GIT_COMMAND_FAILED', `git ${args[0]} failed with exit code ${result.exitCode}`, {
        exitCode: result.exitCode,
      })
    }
    return result
  }

  const deliveryProofs = new Map()

  async function readTree(projectId, commit) {
    const result = await runGit(projectId, ['ls-tree', '-r', '-z', commit])
    const tree = new Map()
    for (const line of result.stdout.split('\0').filter(Boolean)) {
      const match = /^([0-9]{6}) (blob|commit) ([0-9a-f]{40,64})\t([\s\S]+)$/u.exec(line)
      if (!match || match[2] !== 'blob') throw new WorkspaceError('COMMIT_TREE_UNSUPPORTED', 'the commit tree includes unsupported or unreadable entries')
      tree.set(normalizePath(match[4]), { mode: match[1], oid: match[3] })
    }
    return tree
  }

  function expectedEntry(projectId, path, format, previous) {
    const root = requireProject(projectId).workspace
    const absolute = resolve(root, path)
    if (!existsSync(absolute)) return null
    const stat = lstatSync(absolute)
    if (!stat.isFile() && !stat.isSymbolicLink()) throw new WorkspaceError('CONTENT_UNSUPPORTED', 'only files and symlinks can be committed')
    const bytes = stat.isSymbolicLink() ? Buffer.from(readlinkSync(absolute)) : readFileSync(absolute)
    const oid = createHash(format).update(Buffer.from(`blob ${bytes.length}\0`)).update(bytes).digest('hex')
    const mode = stat.isSymbolicLink() ? '120000' : process.platform === 'win32' ? (previous?.mode ?? '100644') : ((stat.mode & 0o111) ? '100755' : '100644')
    return { oid, mode }
  }

  function treesEqual(actual, expected) {
    return actual.size === expected.size && [...expected].every(([path, entry]) => actual.get(path)?.oid === entry.oid && actual.get(path)?.mode === entry.mode)
  }

  async function assertProof(proof) {
    const { projectId, requirementId, commit, parent, base, baseRef, expectedTree, manifest, digest } = proof
    if ((await runGit(projectId, ['rev-parse', 'HEAD'])).stdout.trim() !== commit ||
        (await runGit(projectId, ['rev-parse', `${baseRef}^{commit}`])).stdout.trim() !== base ||
        (await runGit(projectId, ['rev-parse', `${commit}^`])).stdout.trim() !== parent ||
        !treesEqual(await readTree(projectId, commit), expectedTree)) {
      throw new WorkspaceError('VERSION_MISMATCH', 'the actual commit tree, parent or base differs from the accepted delivery')
    }
    const current = await inspect({ projectId, requirementId, baseRef })
    const blockers = []
    const paths = [...new Set([...manifest.map(entry => entry.path), ...current.manifest.map(entry => entry.path)])]
    const content = reviewedContentDigest(requireProject(projectId).workspace, paths, blockers)
    if (blockers.length || sha256(JSON.stringify({ content: content.entries, truncated: content.truncated })) !== digest) throw new WorkspaceError('VERSION_MISMATCH', 'working content changed during the accepted commit operation')
    return { commit, base, treeVerified: true }
  }

  async function assertDelivery({ projectId, requirementId, commit }) {
    const proof = deliveryProofs.get(`${projectId}:${requirementId}:${commit}`)
    if (!proof) throw new WorkspaceError('VERSION_MISMATCH', 'there is no verified commit-to-review mapping for delivery')
    return assertProof(proof)
  }

  async function pathList(projectId, args, options) {
    const { stdout } = await runGit(projectId, args, options)
    return stdout.split('\0').filter(Boolean).map(normalizePath)
  }

  function reviewedContentDigest(root, paths, blockers) {
    const entries = []
    const sorted = [...new Set(paths)].sort()
    if (sorted.length > MAX_REVIEWED_FILES) {
      blockers.push({ code: 'CONTENT_TOO_LARGE', message: 'too many changed paths to review safely', count: sorted.length })
      return { entries, truncated: true }
    }
    for (const path of sorted) {
      const absolute = resolve(root, path)
      let stat
      try {
        stat = lstatSync(absolute)
      } catch {
        // A tracked deletion has no bytes; the path itself is the fact.
        entries.push({ path, kind: 'deleted' })
        continue
      }
      if (stat.isSymbolicLink()) {
        let target = ''
        try {
          target = readlinkSync(absolute)
        } catch {
          blockers.push({ code: 'CONTENT_UNREADABLE', message: 'a reviewed symbolic link could not be read', paths: [path] })
        }
        entries.push({ path, kind: 'symlink', target, bytes: Buffer.byteLength(target) })
        continue
      }
      if (!stat.isFile()) {
        blockers.push({ code: 'CONTENT_UNSUPPORTED', message: 'reviewed content includes a non-regular file', paths: [path] })
        entries.push({ path, kind: 'unsupported' })
        continue
      }
      if (stat.size > MAX_REVIEWED_FILE_BYTES) {
        blockers.push({ code: 'CONTENT_TOO_LARGE', message: 'a reviewed file exceeds the bounded digest size', paths: [path], sizeBytes: stat.size })
        entries.push({ path, kind: 'oversize', sizeBytes: stat.size })
        continue
      }
      try {
        const bytes = readFileSync(absolute)
        entries.push({ path, kind: 'file', sizeBytes: bytes.length, sha256: sha256(bytes) })
      } catch {
        blockers.push({ code: 'CONTENT_UNREADABLE', message: 'a reviewed file could not be read', paths: [path] })
        entries.push({ path, kind: 'unreadable', sizeBytes: stat.size })
      }
    }
    return { entries, truncated: false }
  }

  function requireProject(projectId) {
    const project = ledger.getProject(projectId)
    if (project === undefined) throw new WorkspaceError('PROJECT_NOT_FOUND', 'project does not exist')
    if (typeof project.workspace !== 'string' || !isAbsolute(project.workspace)) {
      throw new WorkspaceError('WORKSPACE_INVALID', 'the project workspace is not an absolute path')
    }
    return project
  }

  async function inspect({ projectId, requirementId, baseRef: baseName = baseRef } = {}) {
    const project = requireProject(projectId)
    if (!validBranchName(baseName)) throw new WorkspaceError('INVALID_INPUT', 'baseRef is not a valid branch name')
    const root = realpathSync.native(resolve(project.workspace))
    const top = (await runGit(projectId, ['rev-parse', '--show-toplevel'])).stdout.trim()
    let topReal
    try {
      topReal = realpathSync.native(resolve(top))
    } catch {
      throw new WorkspaceError('WORKSPACE_INVALID', 'the Git top-level directory cannot be resolved')
    }
    if (topReal !== root) throw new WorkspaceError('WORKSPACE_ROOT_MISMATCH', 'the project workspace is not the Git repository root')
    const branch = (await runGit(projectId, ['branch', '--show-current'])).stdout.trim()

    const headResult = await runGit(projectId, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true })
    const head = headResult.exitCode === 0 && HEX_COMMIT.test(headResult.stdout.trim()) ? headResult.stdout.trim() : null
    const baseResult = await runGit(projectId, ['rev-parse', '--verify', `${baseName}^{commit}`], { allowFailure: true })
    const base = baseResult.exitCode === 0 && HEX_COMMIT.test(baseResult.stdout.trim()) ? baseResult.stdout.trim() : null
    const blockers = []
    if (head === null) blockers.push({ code: 'BASE_REQUIRED', message: 'the repository has no commit yet; an authorized base must be established first' })
    if (base === null) blockers.push({ code: 'BASE_REQUIRED', message: `base ref ${baseName} does not resolve to a commit` })
    if (head !== null && base !== null) {
      const ancestor = await runGit(projectId, ['merge-base', '--is-ancestor', base, head], { allowFailure: true })
      if (ancestor.exitCode !== 0) {
        blockers.push({ code: 'BASE_NOT_ANCESTOR', message: 'the base commit is not an ancestor of HEAD; the PR range cannot be trusted' })
      }
    }

    const committed = head !== null && base !== null
      ? await pathList(projectId, ['diff', '--name-only', '-z', `${base}..${head}`])
      : []
    const status = parsePorcelainZ((await runGit(projectId, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])).stdout)
    const staged = await pathList(projectId, ['diff', '--cached', '--name-only', '-z'])
    const unstaged = await pathList(projectId, ['diff', '--name-only', '-z'])
    const untracked = await pathList(projectId, ['ls-files', '--others', '--exclude-standard', '-z'])
    const tracked = await pathList(projectId, ['ls-files', '-z'])

    let repository = null
    const remoteResult = await runGit(projectId, ['remote', 'get-url', remote], { allowFailure: true })
    if (remoteResult.exitCode === 0) {
      const parsed = parseGitHubRemote(remoteResult.stdout)
      repository = parsed.repository
      if (parsed.unsafe) blockers.push({ code: 'REMOTE_UNSAFE', message: 'the configured remote URL is not an acceptable GitHub HTTPS/SSH URL' })
    }

    const tasks = ledger.listTasks(projectId).filter((task) => task.requirementId === requirementId)
    const requirementPaths = [...new Set(tasks.flatMap((task) => task.inScope ?? []).map(normalizePath))].sort()
    const fullDiffPaths = [...new Set([...committed, ...staged, ...unstaged, ...untracked])].sort()
    const committedForeign = committed.filter((path) => !requirementPaths.includes(path))
    if (committedForeign.length > 0) {
      blockers.push({
        code: 'WORKSPACE_MIXED',
        message: 'commits between base and HEAD change paths outside this requirement',
        paths: committedForeign,
      })
    }
    // Both an index and a worktree modification on the same requirement file is
    // ambiguous: part of the file may be the user's unrelated edit. Do not guess.
    const sameFileMixed = requirementPaths.filter((path) => staged.includes(path) && unstaged.includes(path))
    if (sameFileMixed.length > 0) {
      blockers.push({
        code: 'WORKSPACE_MIXED',
        message: 'the same file has staged and unstaged changes that cannot be separated safely',
        paths: sameFileMixed,
      })
    }
    for (const path of status.statusIndex) if (!staged.includes(path)) staged.push(path)
    for (const path of status.statusWorktree) if (!unstaged.includes(path)) unstaged.push(path)
    for (const path of status.untracked) if (!untracked.includes(path)) untracked.push(path)

    const diffParts = []
    if (head !== null && base !== null) {
      diffParts.push((await runGit(projectId, ['diff', '--no-color', '--no-ext-diff', `${base}..${head}`])).stdout)
    }
    diffParts.push((await runGit(projectId, ['diff', '--no-color', '--no-ext-diff'])).stdout)
    diffParts.push((await runGit(projectId, ['diff', '--cached', '--no-color', '--no-ext-diff'])).stdout)
    const diffDigest = sha256(diffParts.join('\n---autodev---\n'))
    const reviewedPaths = [...new Set([...committed, ...staged, ...unstaged, ...untracked, ...tracked,
      ...status.statusIndex, ...status.statusWorktree])]
    const content = reviewedContentDigest(root, reviewedPaths, blockers)
    // Reviewed identity is the sorted manifest of actual bytes/kinds. Working
    // state (HEAD/base/branch/index) is checked separately so an authorized
    // base/branch transition keeps the same reviewed content identity.
    const digest = sha256(JSON.stringify({
      content: content.entries,
      truncated: content.truncated,
    }))

    return {
      projectId,
      requirementId,
      branch,
      baseRef: baseName,
      head,
      base,
      headCommit: head,
      baseCommit: base,
      statusIndex: [...new Set(staged)].sort(),
      statusWorktree: [...new Set(unstaged)].sort(),
      untracked: [...new Set(untracked)].sort(),
      committedPaths: [...committed].sort(),
      requirementPaths,
      fullDiffPaths,
      foreignPaths: fullDiffPaths.filter((path) => !requirementPaths.includes(path)),
      mixedPaths: [...new Set([...committedForeign, ...sameFileMixed])].sort(),
      repository,
      blockers,
      digest,
      manifest: content.entries,
      capturedAt: clock(),
    }
  }

  async function initializeBaseIfNeeded(projectId, proposedBaseRef) {
    const baseline = await inspect({ projectId, requirementId: null, baseRef: proposedBaseRef })
    if (baseline.head !== null) return baseline
    const allowlist = normalizePaths(allowedBaseFiles ?? [])
    if (allowlist.length === 0) {
      throw new WorkspaceError('BASE_FILES_UNAVAILABLE', 'an unborn repository needs an explicit non-empty allowed base file list')
    }
    const project = requireProject(projectId)
    const existing = allowlist.filter((relative) => existsSync(resolve(project.workspace, relative)))
    if (existing.length === 0) {
      throw new WorkspaceError('BASE_FILES_UNAVAILABLE', 'none of the allowed base files exists in the workspace')
    }
    // Only the explicitly allowed initialization files may become the base.
    // User files outside this narrow allowlist stay untracked and untouched.
    await runGit(projectId, ['add', '--', ...existing])
    const commitResult = await runGit(projectId, ['commit', '-m', 'chore: establish controlled base', '--', ...existing], { allowFailure: true })
    if (commitResult.exitCode !== 0) {
      throw new WorkspaceError('BASE_INIT_FAILED', 'the controlled base commit did not complete; no branch was created')
    }
    const after = await inspect({ projectId, requirementId: null, baseRef: proposedBaseRef })
    if (after.head === null || after.base === null) {
      throw new WorkspaceError('BASE_INIT_FAILED', 'the controlled base commit did not produce a resolvable base')
    }
    return after
  }

  async function ensureRemote(projectId, target) {
    if (!target || typeof target.owner !== 'string' || typeof target.repo !== 'string') return
    const expected = `https://github.com/${target.owner}/${target.repo}.git`
    const current = await runGit(projectId, ['remote', 'get-url', 'origin'], { allowFailure: true })
    if (current.exitCode === 0) {
      const normalize = (value) => value.trim().replace(/\.git$/u, '').replace(/\/+$/u, '').toLowerCase()
      if (normalize(current.stdout) !== normalize(expected)) {
        throw new WorkspaceError('PR_REMOTE_MISMATCH', 'the existing origin does not match the configured repository target')
      }
      return
    }
    const added = await runGit(projectId, ['remote', 'add', 'origin', expected], { allowFailure: true })
    if (added.exitCode !== 0) {
      throw new WorkspaceError('PR_REMOTE_FAILED', 'the controlled origin remote could not be established')
    }
  }

  async function prepareBranch({ projectId, requirementId, baseRef: baseName = baseRef, repository = null } = {}) {
    if (!validBranchName(baseName)) throw new WorkspaceError('INVALID_INPUT', 'baseRef is not a valid branch name')
    let snapshot = await inspect({ projectId, requirementId, baseRef: baseName })
    if (snapshot.head === null || snapshot.base === null) {
      if (snapshot.blockers.some((blocker) => blocker.code === 'BASE_REQUIRED')) {
        const initialized = await initializeBaseIfNeeded(projectId, baseName)
        snapshot = await inspect({ projectId, requirementId, baseRef: baseName })
        if (initialized.head === null || snapshot.head === null) {
          throw new WorkspaceError('BASE_REQUIRED', 'the authorized base files could not establish a commit base')
        }
      }
    }
    await ensureRemote(projectId, repository)
    const branchName = taskBranchName(requirementId)
    const onBase = snapshot.branch === '' || snapshot.branch === baseName || ['main', 'master'].includes(snapshot.branch)
    if (!onBase) {
      // An existing task branch is reused; uncommitted user changes stay untouched.
      return { created: false, branch: snapshot.branch, snapshot }
    }
    let switchResult = await runGit(projectId, ['switch', '-c', branchName], { allowFailure: true })
    let created = switchResult.exitCode === 0
    if (!created) {
      switchResult = await runGit(projectId, ['switch', branchName], { allowFailure: true })
      if (switchResult.exitCode !== 0) {
        throw new WorkspaceError('BRANCH_UNAVAILABLE', 'the task branch cannot be created or checked out safely')
      }
    }
    snapshot = await inspect({ projectId, requirementId, baseRef: baseName })
    return { created, branch: snapshot.branch, snapshot }
  }

  async function settleOperation(projectId, operationId, state, errorCode = null) {
    if (typeof ledger.updateOperation !== 'function' || operationId === null || operationId === undefined) return
    const project = ledger.getProject(projectId)
    ledger.updateOperation({
      projectId,
      expectedRevision: project.revision,
      operationId,
      state,
      ...(errorCode === null ? {} : { errorCode }),
    })
  }

  async function commitAndPush({ projectId, requirementId, snapshotId, paths, message, operationId, remote: remoteName = remote, beforePush } = {}) {
    if (!validBranchName(remoteName)) throw new WorkspaceError('INVALID_INPUT', 'remote is not a valid remote name')
    const operation = text(operationId, 'operationId', 200)
    const commitMessage = text(message, 'message', 4000)
    const selectedPaths = normalizePaths(paths)
    if (selectedPaths.length === 0) throw new WorkspaceError('INVALID_INPUT', 'at least one path must be committed')
    const snapshot = await inspect({ projectId, requirementId })
    const blockers = snapshot.blockers
    if (blockers.length > 0) {
      throw new WorkspaceError(blockers[0].code, blockers[0].message, { blockers })
    }
    if (snapshot.head === null) throw new WorkspaceError('BASE_REQUIRED', 'a PR requires a real commit base and HEAD')
    if (snapshot.requirementPaths.length === 0) {
      throw new WorkspaceError('WORKSPACE_REQUIREMENT_UNKNOWN', 'the requirement has no declared file scope')
    }
    const outside = selectedPaths.filter((path) => !snapshot.requirementPaths.includes(path))
    if (outside.length > 0) {
      throw new WorkspaceError('WORKSPACE_MIXED', 'paths outside the requirement scope cannot be committed', {
        blockers: [{ code: 'WORKSPACE_MIXED', message: 'paths outside the requirement scope', paths: outside }],
      })
    }
    const record = typeof ledger.getSnapshot === 'function' ? ledger.getSnapshot(projectId, snapshotId) : undefined
    if (record === undefined || record === null) throw new WorkspaceError('SNAPSHOT_NOT_FOUND', 'the reviewed workspace snapshot does not exist')
    if (record.treeDigest !== snapshot.digest) {
      throw new WorkspaceError('VERSION_MISMATCH', 'the workspace content changed after review; self-check and review again')
    }
    if ((record.headCommit && record.headCommit !== snapshot.head) || (record.baseCommit && record.baseCommit !== snapshot.base)) throw new WorkspaceError('VERSION_MISMATCH', 'reviewed HEAD or base changed before commit')
    const format = (await runGit(projectId, ['rev-parse', '--show-object-format'])).stdout.trim()
    if (!['sha1', 'sha256'].includes(format)) throw new WorkspaceError('COMMIT_TREE_UNSUPPORTED', 'the Git object format is unsupported')
    const expectedTree = await readTree(projectId, snapshot.head)
    for (const path of selectedPaths) {
      const expected = expectedEntry(projectId, path, format, expectedTree.get(path))
      if (expected === null) expectedTree.delete(path)
      else expectedTree.set(path, expected)
    }
    await runGit(projectId, ['add', '--', ...selectedPaths], { operationId: operation })
    let commitResult = await runGit(projectId, ['commit', '-m', commitMessage, '--', ...selectedPaths], {
      operationId: operation,
      allowFailure: true,
    })
    if (commitResult.exitCode !== 0) {
      throw new WorkspaceError('COMMIT_FAILED', 'git commit did not complete; no push was attempted')
    }
    const newHead = (await runGit(projectId, ['rev-parse', 'HEAD'])).stdout.trim()
    if (!HEX_COMMIT.test(newHead) || newHead === snapshot.head) {
      throw new WorkspaceError('NO_CHANGES', 'there was nothing new to commit for the selected paths')
    }
    const committedPaths = await pathList(projectId, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', newHead])
    const unexpected = committedPaths.filter((path) => !selectedPaths.includes(path))
    if (unexpected.length > 0) {
      // The commit exists; do not reset it. Refuse to push and report the fact.
      throw new WorkspaceError('COMMIT_SCOPE_VIOLATION', 'the created commit contains paths outside the selected scope', {
        blockers: [{ code: 'COMMIT_SCOPE_VIOLATION', message: 'commit contains unexpected paths', paths: unexpected, commit: newHead }],
      })
    }
    const branch = snapshot.branch
    if (!validBranchName(branch)) throw new WorkspaceError('BRANCH_UNAVAILABLE', 'cannot push from a detached or invalid branch')
    const proof = { projectId, requirementId, commit: newHead, parent: snapshot.head, base: snapshot.base,
      baseRef: snapshot.baseRef, expectedTree, manifest: snapshot.manifest, digest: snapshot.digest }
    await assertProof(proof)
    // Repository creation may write remotely. It is deliberately after the first tree proof.
    if (typeof beforePush === 'function') await beforePush()
    await assertProof(proof)
    const pushResult = await runGit(projectId, ['push', remoteName, `${newHead}:refs/heads/${branch}`], { operationId: operation, allowFailure: true })
    if (pushResult.exitCode !== 0) {
      throw new WorkspaceError('GIT_PUSH_FAILED', 'git push did not complete; the remote state is unknown and must be reconciled', {
        exitCode: pushResult.exitCode,
      })
    }
    await settleOperation(projectId, operation, 'completed')
    return {
      branch,
      commit: newHead,
      remote: remoteName,
      pushed: true,
      committedPaths,
      snapshot: await inspect({ projectId, requirementId }),
    }
  }

  return { inspect, prepareBranch, commitAndPush }
}
