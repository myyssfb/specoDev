import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { LedgerError, sha256 } from './contracts.js'

export function canonicalPath(root, candidate, { directory = false } = {}) {
  if (typeof candidate !== 'string' || !candidate || /[\u0000\r\n]/u.test(candidate) || /^[A-Za-z]:(?![\\/])/u.test(candidate) || /^\\\\[?.]/u.test(candidate)) throw new LedgerError('INVALID_PATH', 'the execution path is invalid')
  const actualRoot = realpathSync.native(resolve(root))
  let path = isAbsolute(candidate) ? resolve(candidate) : resolve(actualRoot, candidate)
  const tail = []
  while (!existsSync(path)) {
    const parent = dirname(path)
    if (parent === path) throw new LedgerError('INVALID_PATH', 'the execution path has no accessible parent')
    tail.unshift(path.slice(parent.length).replace(/^[\\/]/u, '')); path = parent
  }
  path = resolve(realpathSync.native(path), ...tail)
  const rel = relative(actualRoot, path)
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`) || (process.platform === 'win32' && rel.includes(':'))) throw new LedgerError('SCOPE_VIOLATION', 'the execution path leaves the project')
  if (directory && (!existsSync(path) || !lstatSync(path).isDirectory())) throw new LedgerError('INVALID_PATH', 'the execution directory must exist')
  return path
}

export function fileKey(root, path) {
  const canonical = canonicalPath(root, path)
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical
}

export function fileKeysOverlap(keyA, keyB) {
  if (typeof keyA !== 'string' || typeof keyB !== 'string') return false
  if (!keyA.startsWith('file:') || !keyB.startsWith('file:')) return keyA === keyB
  const pathA = keyA.slice(5)
  const pathB = keyB.slice(5)
  if (pathA === pathB) return true
  return pathA.startsWith(pathB + sep) || pathB.startsWith(pathA + sep)
}

/** Bounded, byte-based input identity. Git metadata is state, never program input. */
export function captureInputs(root, commands = [], protectedPaths = []) {
  const actualRoot = realpathSync.native(resolve(root))
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p)
  const foldedRoot = fold(actualRoot)
  const outputs = commands.flatMap(command => command.outputRoots ?? []).map(path => canonicalPath(actualRoot, path))
  const foldedOutputs = outputs.map(fold)

  // I04: Prevent outputRoots from excluding the workspace root, command inputs, or protected task inScope source paths
  const overlapsOutput = (candidatePath) => {
    const fc = fold(candidatePath)
    return foldedOutputs.some((fo) => fo === foldedRoot || fc === fo || fc.startsWith(fo + sep) || fo.startsWith(fc + sep))
  }
  for (const fo of foldedOutputs) {
    if (fo === foldedRoot) {
      throw new LedgerError('OUTPUT_OVERLAPS_INPUT', 'command outputRoots must not exclude the entire workspace root')
    }
  }
  for (const p of protectedPaths) {
    const canonical = canonicalPath(actualRoot, p)
    if (overlapsOutput(canonical)) {
      throw new LedgerError('OUTPUT_OVERLAPS_INPUT', `command outputRoots must not overlap protected source/inScope path '${p}'`)
    }
  }
  for (const command of commands) {
    for (const input of command.inputs ?? []) {
      const path = canonicalPath(actualRoot, input)
      if (overlapsOutput(path)) {
        throw new LedgerError('OUTPUT_OVERLAPS_INPUT', `command outputRoots must not overlap command input '${input}'`)
      }
    }
  }

  const excluded = path => {
    const fp = fold(path)
    return foldedOutputs.some(output => fp === output || fp.startsWith(output + sep))
  }
  const entries = []
  let total = 0
  function visit(directory) {
    for (const name of readdirSync(directory).sort()) {
      // Git internals and SpecoDev's own generated workspace metadata (archives/lessons)
      // are not business execution inputs; otherwise writing an archive would invalidate
      // every prior verification receipt.
      if (directory === actualRoot && (name === '.git' || name === '.specodev' || name === '.autodev' || name === '.agents' || name === '.gemini')) continue
      const absolute = resolve(directory, name)
      if (excluded(absolute)) continue
      const stat = lstatSync(absolute)
      const path = relative(actualRoot, absolute).replaceAll('\\', '/')
      if (stat.isDirectory()) { visit(absolute); continue }
      if (entries.length >= 4000 || stat.size > 8 * 1024 * 1024 || total + stat.size > 64 * 1024 * 1024) throw new LedgerError('INPUT_TOO_LARGE', 'verification inputs exceed the configured bounded capture')
      total += stat.size
      if (stat.isSymbolicLink()) {
        canonicalPath(actualRoot, path)
        entries.push({ path, kind: 'symlink', target: readlinkSync(absolute) })
      } else if (stat.isFile()) {
        if (stat.nlink > 1) throw new LedgerError('INPUT_ALIAS_UNSUPPORTED', 'hard-linked verification inputs are not supported')
        const data = readFileSync(absolute)
        entries.push({ path, kind: 'file', sha256: createHash('sha256').update(data).digest('hex'), sizeBytes: data.length })
      } else throw new LedgerError('INPUT_UNSUPPORTED', 'verification inputs must be ordinary files')
    }
  }
  visit(actualRoot)
  for (const command of commands) {
    for (const input of command.inputs ?? []) {
      const path = canonicalPath(actualRoot, input)
      if (excluded(path) || !lstatSync(path).isFile()) throw new LedgerError('INPUT_INVALID', 'command inputs must be files outside output directories')
    }
  }
  return { digest: sha256(entries), entries }
}

export function freezeExecution(root, tasks) {
  const commands = tasks.flatMap(task => (task.verifyCommands ?? []).map(command => ({ taskId: task.id, ...command })))
  const protectedPaths = tasks.flatMap(task => (Array.isArray(task.inScope) ? task.inScope : []))
  const input = captureInputs(root, commands, protectedPaths)
  return { ...input, commands, commandsDigest: sha256(commands) }
}

export function compileCommand(executable, args) {
  const literal = value => {
    if (typeof value !== 'string' || /[\u0000\r\n]/u.test(value)) throw new LedgerError('INVALID_COMMAND', 'command arguments must be single-line strings')
    if (process.platform === 'win32') return "'" + value.replaceAll("'", "''") + "'"
    return "'" + value.replaceAll("'", "'\\''") + "'"
  }
  const text = [executable, ...args].map(literal).join(' ')
  return process.platform === 'win32' ? `& ${text}\nexit $LASTEXITCODE` : text
}
