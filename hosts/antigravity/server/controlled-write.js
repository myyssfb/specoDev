import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const PROTECTED_SEGMENTS = new Set(['.git', '.specodev', '.autodev'])
const ALLOWED_SYSTEM_ARCHIVE_PREFIXES = Object.freeze(['.specodev/specs/', '.specodev/memory/'])

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function renameWithRetry(src, dst) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      renameSync(src, dst)
      return
    } catch (err) {
      if ((err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') && attempt < 7) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1))
        continue
      }
      throw err
    }
  }
}

function isInsideRoot(rootReal, targetPath) {
  const rel = relative(rootReal, targetPath)
  if (rel === '') return true
  if (rel.startsWith('..') || isAbsolute(rel)) return false
  return true
}

function isAllowedSystemArchiveRelPath(relPath) {
  const lowered = relPath.toLowerCase()
  return ALLOWED_SYSTEM_ARCHIVE_PREFIXES.some((prefix) => lowered.startsWith(prefix) && lowered.length > prefix.length)
}

function assertNoSymlinkEscape(workspaceReal, relPath, { allowSystemArchivePaths = false } = {}) {
  const segments = relPath.split('/').filter(Boolean)
  const allowSpecodevArchive = allowSystemArchivePaths === true && isAllowedSystemArchiveRelPath(relPath)
  let current = workspaceReal
  for (let idx = 0; idx < segments.length; idx += 1) {
    const seg = segments[idx]
    if (seg === '.' || seg === '..') {
      throw Object.assign(new Error(`invalid path segment '${seg}'`), { code: 'PATH_OUT_OF_SCOPE' })
    }
    const lowerSeg = seg.toLowerCase()
    if (PROTECTED_SEGMENTS.has(lowerSeg)) {
      if (!(allowSpecodevArchive && idx === 0 && lowerSeg === '.specodev')) {
        throw Object.assign(new Error(`protected directory '${seg}' is forbidden for controlled writes`), {
          code: 'PROTECTED_PATH_FORBIDDEN',
        })
      }
    }
    current = join(current, seg)
    if (existsSync(current)) {
      const lst = lstatSync(current)
      if (lst.isSymbolicLink()) {
        throw Object.assign(new Error(`symbolic link or reparse point '${relPath}' is forbidden`), {
          code: 'SYMLINK_FORBIDDEN',
        })
      }
      const realCurrent = realpathSync(current)
      if (!isInsideRoot(workspaceReal, realCurrent)) {
        throw Object.assign(new Error(`path '${relPath}' resolves outside workspace`), {
          code: 'PATH_OUT_OF_SCOPE',
        })
      }
    }
  }
  return current
}

export function normalizeRelativeWritePath(workspace, targetPath, { allowSystemArchivePaths = false } = {}) {
  if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
    throw Object.assign(new Error('relativePath must be a non-empty string'), { code: 'INVALID_INPUT' })
  }
  const workspaceReal = realpathSync(resolve(workspace))
  const raw = targetPath.trim()
  const resolvedTarget = isAbsolute(raw) ? resolve(raw) : resolve(workspaceReal, raw)
  if (!isInsideRoot(workspaceReal, resolvedTarget)) {
    throw Object.assign(new Error(`target path '${targetPath}' escapes workspace`), { code: 'PATH_OUT_OF_SCOPE' })
  }
  const rel = relative(workspaceReal, resolvedTarget).split(sep).join('/')
  if (!rel || rel === '.') {
    throw Object.assign(new Error('cannot write to workspace root directory'), { code: 'INVALID_INPUT' })
  }
  const safeTarget = assertNoSymlinkEscape(workspaceReal, rel, { allowSystemArchivePaths })
  return { workspaceReal, relativePath: rel, absolutePath: safeTarget }
}

function atomicWriteBuffer(absolutePath, buf) {
  mkdirSync(dirname(absolutePath), { recursive: true })
  const tmp = `${absolutePath}.specodev-${process.pid}-${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, buf)
    renameWithRetry(tmp, absolutePath)
  } catch (err) {
    try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
    throw err
  }
}

/**
 * Host-only synchronous controlled write for post-acceptance archive files under
 * `.specodev/specs/*` and `.specodev/memory/*`. Never exposed to agent MCP tools.
 */
export function applyControlledArchiveWriteSync({
  workspace,
  relativePath,
  content,
  verifyAuthorization,
}) {
  if (typeof verifyAuthorization !== 'function') {
    throw Object.assign(new Error('verifyAuthorization callback is required'), { code: 'INVALID_INPUT' })
  }
  const { relativePath: normRel, absolutePath } = normalizeRelativeWritePath(workspace, relativePath, {
    allowSystemArchivePaths: true,
  })
  const auth = verifyAuthorization({ relativePath: normRel, absolutePath, mode: 'archive_write' })
  if (!auth || auth.ok !== true) {
    return {
      ok: false,
      code: auth?.code || 'WRITE_REVOKED',
      reason: auth?.reason || 'archive write authorization denied inside controlled channel',
      relativePath: normRel,
    }
  }
  const fileExists = existsSync(absolutePath)
  const previousSha256 = fileExists ? sha256Buffer(readFileSync(absolutePath)) : null
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8')
  const newSha256 = sha256Buffer(buf)
  atomicWriteBuffer(absolutePath, buf)
  return {
    ok: true,
    mode: 'archive_write',
    relativePath: normRel,
    absolutePath,
    previousSha256,
    newSha256,
    bytes: buf.length,
  }
}

/**
 * T03: Serialized critical section shared between controlled file mutations and revocation.
 * Ensures revocation and writes cannot race across an unguarded check-then-write gap.
 */
export function createControlledWriteGate() {
  const queues = new Map()

  function withGate(projectId, fn) {
    const key = String(projectId || '__global__')
    const prev = queues.get(key) ?? Promise.resolve()
    let releaseNext
    const next = new Promise((r) => { releaseNext = r })
    const chained = prev.then(() => next)
    queues.set(key, chained)
    return prev.then(async () => {
      try {
        return await fn()
      } finally {
        releaseNext()
        if (queues.get(key) === chained) {
          queues.delete(key)
        }
      }
    })
  }

  async function applyControlledWrite({
    projectId,
    workspace,
    relativePath,
    expectedOriginalSha256 = undefined,
    content,
    target = undefined,
    replacement = undefined,
    replaceAll = false,
    mode = 'write',
    verifyAuthorization,
    onCommitted = null,
  }) {
    if (typeof verifyAuthorization !== 'function') {
      throw Object.assign(new Error('verifyAuthorization callback is required'), { code: 'INVALID_INPUT' })
    }
    if (!['write', 'edit', 'delete'].includes(mode)) {
      throw Object.assign(new Error(`unsupported controlled write mode '${mode}'`), { code: 'INVALID_INPUT' })
    }
    return withGate(projectId, async () => {
      // 1. Validate canonical path & symlink/protected-dir safety (agent writes NEVER allow protected dirs)
      const { relativePath: normRel, absolutePath } = normalizeRelativeWritePath(workspace, relativePath, {
        allowSystemArchivePaths: false,
      })

      // 2. Re-verify authorization inside the serialized gate immediately before disk mutation
      const auth = await verifyAuthorization({ relativePath: normRel, absolutePath, mode })
      if (!auth || auth.ok !== true) {
        return {
          ok: false,
          code: auth?.code || 'WRITE_REVOKED',
          reason: auth?.reason || 'write authorization denied inside controlled gate',
          relativePath: normRel,
        }
      }

      // 3. Compare current file bytes against expectedOriginalSha256 to protect concurrent user edits
      const fileExists = existsSync(absolutePath)
      const currentBytes = fileExists ? readFileSync(absolutePath) : null
      const currentSha256 = currentBytes ? sha256Buffer(currentBytes) : null
      if (expectedOriginalSha256 !== undefined && expectedOriginalSha256 !== currentSha256) {
        return {
          ok: false,
          code: 'CONCURRENT_USER_EDIT',
          reason: 'file on disk changed since expectedOriginalSha256 was captured; refusing to overwrite',
          relativePath: normRel,
          currentSha256,
        }
      }

      if (mode === 'delete') {
        if (fileExists) rmSync(absolutePath, { force: true })
        const result = { ok: true, mode: 'delete', relativePath: normRel, previousSha256: currentSha256, newSha256: null, bytes: 0 }
        if (onCommitted) await onCommitted(result)
        return result
      }

      let buf
      if (mode === 'edit') {
        if (!fileExists) {
          return {
            ok: false,
            code: 'FILE_NOT_FOUND',
            reason: `cannot edit non-existent file '${normRel}'`,
            relativePath: normRel,
          }
        }
        if (typeof target !== 'string' || target.length === 0 || typeof replacement !== 'string') {
          throw Object.assign(new Error('mode="edit" requires non-empty string target and string replacement'), {
            code: 'INVALID_INPUT',
          })
        }
        const currentText = currentBytes.toString('utf8')
        const firstIdx = currentText.indexOf(target)
        if (firstIdx === -1) {
          return {
            ok: false,
            code: 'TARGET_NOT_FOUND',
            reason: `edit target text was not found in '${normRel}'`,
            relativePath: normRel,
            currentSha256,
          }
        }
        if (!replaceAll && currentText.indexOf(target, firstIdx + target.length) !== -1) {
          return {
            ok: false,
            code: 'AMBIGUOUS_TARGET',
            reason: `edit target text matched multiple locations in '${normRel}'; pass replaceAll=true or a more specific target`,
            relativePath: normRel,
            currentSha256,
          }
        }
        const nextText = replaceAll
          ? currentText.split(target).join(replacement)
          : `${currentText.slice(0, firstIdx)}${replacement}${currentText.slice(firstIdx + target.length)}`
        buf = Buffer.from(nextText, 'utf8')
      } else {
        buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8')
      }

      const newSha256 = sha256Buffer(buf)
      atomicWriteBuffer(absolutePath, buf)
      const result = {
        ok: true,
        mode,
        relativePath: normRel,
        previousSha256: currentSha256,
        newSha256,
        bytes: buf.length,
      }
      if (onCommitted) await onCommitted(result)
      return result
    })
  }

  return {
    withGate,
    applyControlledWrite,
  }
}

/**
 * T03 capability probe matrix: inspects whether each Antigravity tool has reliable
 * caller identification, pre-effect denial, scope determination, and completion/revocation isolation.
 */
export function probeToolInterceptionCapabilities(evaluateTool) {
  const probes = [
    { tool: 'write_file', args: { Path: 'src/a.js', Content: 'x' }, kind: 'native_write', completionObservable: false },
    { tool: 'edit_file', args: { Path: 'src/a.js', Target: 'a', Replacement: 'b' }, kind: 'native_write', completionObservable: false },
    { tool: 'replace_file_content', args: { TargetFile: 'src/a.js' }, kind: 'native_write', completionObservable: false },
    { tool: 'multi_replace_file_content', args: { TargetFile: 'src/a.js' }, kind: 'native_write', completionObservable: false },
    { tool: 'run_command', args: { CommandLine: 'echo hi' }, kind: 'shell', completionObservable: false },
    { tool: 'read_file', args: { Path: 'src/a.js' }, kind: 'read', completionObservable: true },
  ]
  return probes.map((p) => {
    const deniedWhenUnauth = evaluateTool({ toolName: p.tool, toolArgs: p.args, authorized: false })
    const allowedWhenAuth = evaluateTool({ toolName: p.tool, toolArgs: p.args, authorized: true })
    const preEffectDeniable = deniedWhenUnauth?.decision === 'deny'
    const scopeDeterminable = p.kind === 'native_write'
      ? evaluateTool({ toolName: p.tool, toolArgs: { ...p.args, Path: 'outside/x.js', TargetFile: 'outside/x.js' }, authorized: true })?.decision === 'deny'
      : p.kind === 'shell'
        ? preEffectDeniable
        : true
    const requiresControlledRouting = p.kind === 'native_write' && !p.completionObservable
    const mustRemainBlocked = p.kind === 'shell' || requiresControlledRouting
    return {
      tool: p.tool,
      kind: p.kind,
      callerIdentifiable: true,
      preEffectDeniable,
      scopeDeterminable,
      completionObservable: p.completionObservable,
      allowedWhenAuthorized: allowedWhenAuth?.decision === 'allow',
      requiresControlledRouting,
      mustRemainBlocked,
    }
  })
}
