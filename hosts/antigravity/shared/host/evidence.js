import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

import { LedgerError } from '../core/contracts.js'

/**
 * Host-owned evidence store.
 *
 * Trust is a WeakSet membership created only by captureToolReceipt /
 * captureRuntimeReceipt inside this closure. A JSON object that merely contains
 * `status: "passed"` or a copied evidence id is never trusted. Only relative
 * artifact paths inside the dedicated artifact root are accepted; stdout,
 * environment values and Authorization headers are never stored.
 */

export class EvidenceError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'EvidenceError'
    this.code = code
  }
}

// F10 (S12-03 / I12): Canonical secret key fragments including hyphenated, dotted, and underscored forms
// (e.g. X-Api-Key, Api-Key, X-Auth-Token, Private-Key, Access-Key, Client-Secret, Session-Token).
const SECRET_KEY_FRAGMENT = '(?:TOKEN|SECRET|PASS(?:WORD|WD)?|API[-_.]?KEY|APIKEY|PRIVATE[-_.]?KEY|ACCESS[-_.]?KEY|SIGNING[-_.]?KEY|ENCRYPTION[-_.]?KEY|MASTER[-_.]?KEY|SESSION[-_.]?(?:ID|KEY|TOKEN)|AUTH(?:ORIZATION)?|CREDENTIAL)'
// Require a token boundary so long word/number runs without secret keywords are not
// re-scanned from every character (avoiding O(n^2) regex backtracking on long logs),
// while still matching a keyword embedded inside an arbitrary-length identifier token.
const SECRET_KEY_BOUNDARY = '(?<![A-Za-z0-9_.-])'
const SECRET_KEY_WORD = `[A-Za-z0-9_.-]*?${SECRET_KEY_FRAGMENT}[A-Za-z0-9_.-]*`
const SECRET_KEY_PREFIX = `${SECRET_KEY_BOUNDARY}["']?${SECRET_KEY_WORD}["']?`
const SECRET_UNQUOTED_PREFIX = `${SECRET_KEY_BOUNDARY}${SECRET_KEY_WORD}`
const SECRET_HEADER_PREFIX = `${SECRET_KEY_BOUNDARY}(["'])${SECRET_KEY_WORD}["']?`
const PEM_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu
const AUTH_SCHEME_QUOTED_RE = /\b(Authorization\s*[:=]\s*(?:Bearer|Basic|Token|Digest)\s+)(["'])((?:\\.|(?!\2)[^\\\r\n])*)\2/giu
const AUTH_SCHEME_RE = /\b(Authorization\s*[:=]\s*(["']?)(?:Bearer|Basic|Token|Digest)\s+)([^\s"',}\]\r\n;]+)\2/giu
const COOKIE_HEADER_RE = /\b((?:Set-)?Cookie\s*[:=]\s*)([^\r\n]+)/giu
const KNOWN_TOKEN_PREFIX_RE = /\b(Bearer\s+|Basic\s+|ghp_|gho_|github_pat_|sk-|xox[baprs]-|AKIA[0-9A-Z]{4})[A-Za-z0-9._+/=-]{6,}/giu
const QUOTED_SECRET_KV_RE = new RegExp(
  `(${SECRET_KEY_PREFIX}\\s*[=:]\\s*)(["'])((?:\\\\.|(?!\\2)[^\\\\\\r\\n])*)\\2`,
  'giu',
)
const HEADER_QUOTED_VALUE_RE = new RegExp(
  `(${SECRET_HEADER_PREFIX}\\s*[=:]\\s*)((?:\\\\.|(?!\\2)[^\\\\\\r\\n])*)\\2`,
  'giu',
)
const UNQUOTED_SECRET_KV_RE = new RegExp(
  `(${SECRET_UNQUOTED_PREFIX}\\s*[=:]\\s*)([^\\s"'}\\]\\r\\n;]+)`,
  'giu',
)

/**
 * I12 / F10: Single canonical secret redaction helper shared across evidence store,
 * host adapter, MCP server, control export, and workspace memory. Always run on the full
 * payload BEFORE writing to disk or slicing/chunking to prevent cross-boundary secret leaks.
 */
export function redactSensitiveText(raw) {
  return String(raw ?? '')
    .replace(PEM_KEY_RE, '[REDACTED_PRIVATE_KEY]')
    .replace(AUTH_SCHEME_QUOTED_RE, '$1$2[REDACTED]$2')
    .replace(AUTH_SCHEME_RE, '$1[REDACTED]$2')
    .replace(COOKIE_HEADER_RE, '$1[REDACTED]')
    .replace(KNOWN_TOKEN_PREFIX_RE, '$1[REDACTED]')
    .replace(QUOTED_SECRET_KV_RE, '$1$2[REDACTED]$2')
    .replace(HEADER_QUOTED_VALUE_RE, '$1[REDACTED]$2')
    .replace(UNQUOTED_SECRET_KV_RE, '$1[REDACTED]')
}

export function redactSensitiveObject(value) {
  if (typeof value === 'string') return redactSensitiveText(value)
  if (Array.isArray(value)) return value.map(redactSensitiveObject)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (new RegExp(SECRET_KEY_FRAGMENT, 'iu').test(k) && typeof v === 'string') {
        out[k] = '[REDACTED]'
      } else {
        out[k] = redactSensitiveObject(v)
      }
    }
    return out
  }
  return value
}

const HEX = /^[0-9a-f]{8,128}$/iu
const ARTIFACT_MEDIA = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/iu
const MAX_ARTIFACTS = 32

function integerOrNull(value, label, { positive = false } = {}) {
  if (value === null || value === undefined) return null
  if (!Number.isSafeInteger(value) || value < (positive ? 1 : 0)) {
    throw new EvidenceError('INVALID_INPUT', `${label} must be a non-negative safe integer or null`)
  }
  return value
}

function text(value, label, maximum) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maximum) {
    throw new EvidenceError('INVALID_INPUT', `${label} must be a non-empty string of at most ${maximum} characters`)
  }
  return value.trim()
}

function sha256(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
}

function isInside(root, candidate) {
  return candidate === root || candidate.startsWith(`${root}${sep}`)
}

export function createEvidenceStore({ ledger, artifactRoot, protector = null, clock = Date.now, maxRecords = 10_000 } = {}) {
  if (!ledger || typeof ledger.recordEvidence !== 'function' || typeof ledger.getProject !== 'function' ||
      typeof ledger.getEvidence !== 'function') {
    throw new EvidenceError('INVALID_INPUT', 'createEvidenceStore requires the ledger evidence interface')
  }
  if (typeof artifactRoot !== 'string' || !isAbsolute(artifactRoot)) {
    throw new EvidenceError('INVALID_INPUT', 'artifactRoot must be an absolute directory')
  }
  const artifactRootResolved = resolve(artifactRoot)
  const trustedReceipts = new WeakSet()
  const trustedIds = new Set()
  const records = new Map()

  function receiptSealPayload(receipt) {
    return {
      id: receipt.id,
      projectId: receipt.projectId,
      taskId: receipt.taskId,
      attemptId: receipt.attemptId,
      sessionId: receipt.sessionId ?? null,
      snapshotId: receipt.snapshotId,
      kind: receipt.kind,
      source: receipt.source,
      toolCallId: receipt.toolCallId ?? null,
      hostEventSeq: receipt.hostEventSeq ?? null,
      commandId: receipt.commandId ?? null,
      commandDigest: receipt.commandDigest ?? null,
      envDigest: receipt.envDigest ?? null,
      inputsDigest: receipt.inputsDigest ?? null,
      specVersion: receipt.specVersion ?? null,
      ...(receipt.normativeSetDigest ? { normativeSetDigest: receipt.normativeSetDigest } : {}),
      startedAt: receipt.startedAt ?? null,
      endedAt: receipt.endedAt ?? null,
      exitCode: receipt.exitCode ?? null,
      artifactRefs: Array.isArray(receipt.artifactRefs) ? receipt.artifactRefs : [],
      contentDigest: receipt.contentDigest ?? null,
      status: receipt.status,
    }
  }

  function verifyArtifactFilesIntact(artifactRefs) {
    if (!Array.isArray(artifactRefs) || artifactRefs.length === 0) return true
    for (const ref of artifactRefs) {
      if (!ref || typeof ref.relativePath !== 'string' || typeof ref.sha256 !== 'string') return false
      const normalized = ref.relativePath.replaceAll('\\', '/')
      if (normalized.startsWith('/') || /^[A-Za-z]:/u.test(normalized)
        || normalized.split('/').some((part) => part === '' || part === '.' || part === '..')) {
        return false
      }
      const candidate = resolve(artifactRootResolved, normalized)
      if (!isInside(artifactRootResolved, candidate) || !existsSync(candidate)) return false
      try {
        const st = statSync(candidate)
        if (!st.isFile()) return false
        if (Number.isSafeInteger(ref.sizeBytes) && ref.sizeBytes > 0 && st.size !== ref.sizeBytes) return false
        const bytes = readFileSync(candidate)
        if (Number.isSafeInteger(ref.sizeBytes) && ref.sizeBytes > 0 && bytes.length !== ref.sizeBytes) return false
        const digest = createHash('sha256').update(bytes).digest('hex')
        if (digest !== ref.sha256.toLowerCase()) return false
      } catch {
        return false
      }
    }
    return true
  }

  function invalidateCachedRecord(evidenceId) {
    trustedIds.delete(evidenceId)
    records.delete(evidenceId)
  }

  function verifyCachedTrust(evidenceId) {
    const cached = records.get(evidenceId)
    if (!cached) {
      invalidateCachedRecord(evidenceId)
      return null
    }
    // F06 (S07-04 / S12-02): Re-verify artifact existence, size, and SHA-256 even on hot cache hit!
    if (!verifyArtifactFilesIntact(cached.artifactRefs)) {
      invalidateCachedRecord(evidenceId)
      return null
    }
    // If sealed with a protector, also confirm the persisted row has not been removed or tampered in ledger.
    if (protector && cached.trustState === 'sealed_verified' && typeof ledger.getEvidenceById === 'function') {
      let row = null
      try {
        row = ledger.getEvidenceById(evidenceId)
      } catch {
        row = null
      }
      if (!row || row.trustState !== 'sealed_verified'
        || row.sealSignature !== cached.sealSignature
        || row.sealPayloadDigest !== cached.sealPayloadDigest) {
        invalidateCachedRecord(evidenceId)
        return null
      }
    }
    return cached
  }

  function cacheTrustedRecord(receipt) {
    trustedIds.add(receipt.id)
    records.set(receipt.id, { ...receipt, trusted: true })
    if (records.size > maxRecords) {
      const oldest = trustedIds.values().next().value
      trustedIds.delete(oldest)
      records.delete(oldest)
    }
  }

  // I02: Re-verify persisted cryptographic receipt seal + artifact SHA-256 on restart or cache miss.
  function verifyPersisted(evidenceId) {
    if (typeof evidenceId !== 'string' || evidenceId.length === 0) return null
    if (!protector || typeof protector.verifyReceipt !== 'function') return null
    if (typeof ledger.getEvidenceById !== 'function') return null
    let row
    try {
      row = ledger.getEvidenceById(evidenceId)
    } catch {
      return null
    }
    if (!row || row.trustState !== 'sealed_verified') return null
    if (row.source !== 'host_tool' && row.source !== 'host_runtime') return null
    if (!row.sealSignature || !row.sealKeyId || !row.sealPayloadDigest) return null
    if (!verifyArtifactFilesIntact(row.artifactRefs)) return null
    const verified = protector.verifyReceipt(
      receiptSealPayload(row),
      {
        sealVersion: row.sealVersion,
        installationId: row.sealInstallationId ?? undefined,
        keyId: row.sealKeyId,
        payloadDigest: row.sealPayloadDigest,
        signature: row.sealSignature,
      },
      { sealedAt: row.createdAt },
    )
    if (!verified || verified.ok !== true) return null
    cacheTrustedRecord(row)
    return records.get(row.id) ?? null
  }

  function validateArtifactRefs(refs) {
    if (refs === undefined) return []
    if (!Array.isArray(refs) || refs.length > MAX_ARTIFACTS) {
      throw new EvidenceError('INVALID_INPUT', `artifactRefs must be an array of at most ${MAX_ARTIFACTS} items`)
    }
    return refs.map((ref, index) => {
      if (ref === null || typeof ref !== 'object' || Array.isArray(ref)) {
        throw new EvidenceError('EVIDENCE_ARTIFACT_INVALID', `artifactRefs[${index}] must be an object`)
      }
      if (typeof ref.relativePath !== 'string' || ref.relativePath.length === 0 || ref.relativePath.length > 1024) {
        throw new EvidenceError('EVIDENCE_ARTIFACT_INVALID', `artifactRefs[${index}].relativePath is invalid`)
      }
      const relativePath = ref.relativePath.replaceAll('\\', '/')
      if (relativePath.startsWith('/') || /^[A-Za-z]:/u.test(relativePath) ||
          relativePath.split('/').some((part) => part === '' || part === '.' || part === '..')) {
        throw new EvidenceError('EVIDENCE_ARTIFACT_INVALID', 'artifact paths must stay inside the artifact root')
      }
      const resolved = resolve(artifactRootResolved, relativePath)
      if (!isInside(artifactRootResolved, resolved)) {
        throw new EvidenceError('EVIDENCE_ARTIFACT_INVALID', 'artifact path escapes the artifact root')
      }
      if (typeof ref.sha256 !== 'string' || !HEX.test(ref.sha256)) {
        throw new EvidenceError('EVIDENCE_ARTIFACT_INVALID', 'artifact sha256 is required')
      }
      if (ref.sizeBytes !== undefined && (!Number.isSafeInteger(ref.sizeBytes) || ref.sizeBytes < 0)) {
        throw new EvidenceError('EVIDENCE_ARTIFACT_INVALID', 'artifact sizeBytes is invalid')
      }
      const mediaType = ref.mediaType === undefined ? 'application/octet-stream' : ref.mediaType
      if (typeof mediaType !== 'string' || !ARTIFACT_MEDIA.test(mediaType)) {
        throw new EvidenceError('EVIDENCE_ARTIFACT_INVALID', 'artifact mediaType is invalid')
      }
      return {
        id: ref.id === undefined ? `artifact-${index + 1}` : text(ref.id, 'artifact id', 200),
        relativePath,
        sha256: ref.sha256.toLowerCase(),
        sizeBytes: ref.sizeBytes ?? 0,
        mediaType,
      }
    })
  }

  function assertArtifactRootOutsideWorkspace(projectId) {
    const project = ledger.getProject(projectId)
    if (project === undefined) throw new EvidenceError('PROJECT_NOT_FOUND', 'project does not exist')
    let workspace
    try {
      workspace = resolve(project.workspace)
    } catch {
      throw new EvidenceError('EVIDENCE_ARTIFACT_INVALID', 'project workspace is not a usable path')
    }
    if (isInside(workspace, artifactRootResolved)) {
      throw new EvidenceError('EVIDENCE_ARTIFACT_IN_WORKSPACE', 'evidence artifacts must live outside the business repository')
    }
    return project
  }

  function normalizeCapture(base, result, kind) {
    const projectId = text(base.projectId, 'projectId', 80)
    const taskId = text(base.taskId, 'taskId', 80)
    const attemptId = text(base.attemptId, 'attemptId', 80)
    const snapshotId = text(base.snapshotId, 'snapshotId', 80)
    if (typeof result !== 'object' || result === null) {
      throw new EvidenceError('EVIDENCE_INCOMPLETE', 'the host execution result is missing; evidence cannot be marked passed')
    }
    const outcome = result.outcome
    if (!['exited', 'timed_out', 'cancelled', 'start_failed', 'unknown'].includes(outcome)) {
      throw new EvidenceError('EVIDENCE_INCOMPLETE', 'the host execution outcome is unknown')
    }
    const startedAt = base.startedAt === undefined ? null : integerOrNull(base.startedAt, 'startedAt')
    const endedAt = result.endedAt === undefined ? null : integerOrNull(result.endedAt, 'endedAt')
    if (startedAt !== null && endedAt !== null && endedAt < startedAt) {
      throw new EvidenceError('EVIDENCE_INCOMPLETE', 'the completion time precedes the start time')
    }
    const exitCode = integerOrNull(result.exitCode, 'exitCode')
    let status
    if (outcome === 'exited' && exitCode === 0 && endedAt !== null) status = 'passed'
    else if (outcome === 'exited' && exitCode !== null && exitCode !== 0) status = 'failed'
    else if (outcome === 'timed_out' || outcome === 'cancelled' || outcome === 'start_failed') status = 'not_run'
    else status = 'unknown'
    const rawFailureReason = base.failureReason ?? result.failureReason
    const failureReason = rawFailureReason === undefined || rawFailureReason === null || rawFailureReason === ''
      ? null
      : redactSensitiveText(String(rawFailureReason)).trim().slice(0, 500) || null
    // A jobId without a settled final state is never enough to pass acceptance.
    if (outcome === 'unknown' && result.jobId !== undefined && endedAt === null) status = 'unknown'
    const artifactRefs = validateArtifactRefs(result.artifactRefs ?? base.artifactRefs)
    const contentDigest = result.contentDigest === undefined || result.contentDigest === null
      ? null
      : (typeof result.contentDigest === 'string' && HEX.test(result.contentDigest)
        ? result.contentDigest.toLowerCase()
        : (() => { throw new EvidenceError('EVIDENCE_INCOMPLETE', 'contentDigest must be a hex digest') })())
    const commandDigest = base.commandDigest === undefined || base.commandDigest === null
      ? null
      : (typeof base.commandDigest === 'string' && HEX.test(base.commandDigest)
        ? base.commandDigest.toLowerCase()
        : (() => { throw new EvidenceError('EVIDENCE_INCOMPLETE', 'commandDigest must be a hex digest') })())
    const rawEnvDigest = base.envDigest ?? result.envDigest
    const envDigest = rawEnvDigest === undefined || rawEnvDigest === null
      ? null
      : (typeof rawEnvDigest === 'string' && HEX.test(rawEnvDigest)
        ? rawEnvDigest.toLowerCase()
        : (() => { throw new EvidenceError('EVIDENCE_INCOMPLETE', 'envDigest must be a hex digest') })())
    const rawInputsDigest = base.inputsDigest ?? result.inputsDigest
    const inputsDigest = rawInputsDigest === undefined || rawInputsDigest === null
      ? null
      : (typeof rawInputsDigest === 'string' && HEX.test(rawInputsDigest)
        ? rawInputsDigest.toLowerCase()
        : (() => { throw new EvidenceError('EVIDENCE_INCOMPLETE', 'inputsDigest must be a hex digest') })())
    const rawSpecVersion = base.specVersion ?? result.specVersion
    const specVersion = rawSpecVersion === undefined || rawSpecVersion === null
      ? null
      : integerOrNull(rawSpecVersion, 'specVersion', { positive: true })
    const rawNormativeSetDigest = base.normativeSetDigest ?? result.normativeSetDigest
    const normativeSetDigest = rawNormativeSetDigest === undefined || rawNormativeSetDigest === null
      ? null
      : (typeof rawNormativeSetDigest === 'string' && HEX.test(rawNormativeSetDigest)
        ? rawNormativeSetDigest.toLowerCase()
        : (() => { throw new EvidenceError('EVIDENCE_INCOMPLETE', 'normativeSetDigest must be a hex digest') })())
    return {
      id: `ev-${randomUUID()}`,
      projectId,
      taskId,
      attemptId,
      sessionId: base.sessionId === undefined || base.sessionId === null ? null : text(base.sessionId, 'sessionId', 400),
      snapshotId,
      kind,
      source: kind === 'host_runtime' ? 'host_runtime' : 'host_tool',
      toolCallId: base.toolCallId === undefined || base.toolCallId === null ? null : text(base.toolCallId, 'toolCallId', 400),
      hostEventSeq: base.hostEventSeq === undefined || base.hostEventSeq === null
        ? null
        : integerOrNull(base.hostEventSeq, 'hostEventSeq'),
      commandId: base.commandId === undefined || base.commandId === null ? null : text(base.commandId, 'commandId', 80),
      commandDigest,
      envDigest,
      inputsDigest,
      specVersion,
      normativeSetDigest,
      startedAt,
      endedAt,
      exitCode,
      failureReason,
      artifactRefs,
      contentDigest,
      status,
    }
  }

  function persist(receipt) {
    const project = assertArtifactRootOutsideWorkspace(receipt.projectId)
    const sealedReceipt = { ...receipt }
    // Align specVersion BEFORE sealing so persisted effectiveSpecVersion matches seal payload on re-verification!
    if (sealedReceipt.specVersion === null || sealedReceipt.specVersion === undefined) {
      let effectiveSpecVersion = 1
      try {
        const task = typeof ledger.getTask === 'function' ? ledger.getTask(receipt.projectId, receipt.taskId) : null
        const req = task && typeof ledger.getRequirement === 'function' ? ledger.getRequirement(receipt.projectId, task.requirementId) : null
        if (Number.isSafeInteger(req?.specVersion) && req.specVersion >= 1) effectiveSpecVersion = req.specVersion
      } catch { /* default to 1 matching ledger.recordEvidence */ }
      sealedReceipt.specVersion = effectiveSpecVersion
      receipt.specVersion = effectiveSpecVersion
    }
    if (protector && typeof protector.sealReceipt === 'function') {
      const seal = protector.sealReceipt(receiptSealPayload(sealedReceipt))
      sealedReceipt.sealVersion = seal.sealVersion
      sealedReceipt.sealInstallationId = seal.installationId ?? null
      sealedReceipt.sealKeyId = seal.keyId
      sealedReceipt.sealPayloadDigest = seal.payloadDigest
      sealedReceipt.sealSignature = seal.signature
      sealedReceipt.trustState = 'sealed_verified'
    } else {
      sealedReceipt.trustState = 'session_memory'
    }
    const persisted = ledger.recordEvidence({
      projectId: sealedReceipt.projectId,
      expectedRevision: project.revision,
      evidence: sealedReceipt,
    })
    trustedReceipts.add(receipt)
    cacheTrustedRecord(persisted.evidence)
    return persisted.evidence
  }

  function captureToolReceipt(exec, result) {
    if (exec === null || typeof exec !== 'object') throw new EvidenceError('INVALID_INPUT', 'tool execution context is required')
    const receipt = normalizeCapture(exec, result, 'host_tool')
    persist(receipt)
    return receipt.id
  }

  function captureRuntimeReceipt(event) {
    if (event === null || typeof event !== 'object') throw new EvidenceError('INVALID_INPUT', 'runtime event is required')
    const receipt = normalizeCapture({
      ...event,
      toolCallId: event.toolCallId ?? null,
      commandId: event.commandId ?? null,
    }, event, 'host_runtime')
    persist(receipt)
    return receipt.id
  }

  function recordReceipt(receipt) {
    if (typeof receipt !== 'object' || receipt === null || !trustedReceipts.has(receipt)) {
      throw new EvidenceError('EVIDENCE_UNTRUSTED', 'only a host-captured receipt object may be recorded')
    }
    return receipt.id
  }

  function isTrusted(evidenceId) {
    if (typeof evidenceId !== 'string') return false
    if (trustedIds.has(evidenceId) && records.has(evidenceId)) {
      return verifyCachedTrust(evidenceId) !== null
    }
    return verifyPersisted(evidenceId) !== null
  }

  function get(evidenceId) {
    if (typeof evidenceId !== 'string') return null
    if (trustedIds.has(evidenceId) && records.has(evidenceId)) {
      return verifyCachedTrust(evidenceId)
    }
    return verifyPersisted(evidenceId)
  }

  function listTrustedIds() {
    return [...trustedIds]
  }

  function redactText(raw) {
    return redactSensitiveText(raw)
  }

  function redactPreview(raw, maxChars) {
    const sanitized = redactText(raw).trim()
    return sanitized.length > maxChars ? `${sanitized.slice(0, maxChars)}…` : sanitized
  }

  function resolveFirstArtifact(artifactRefs) {
    if (!Array.isArray(artifactRefs)) return null
    for (const ref of artifactRefs) {
      const rel = typeof ref === 'string'
        ? ref
        : (typeof ref?.relativePath === 'string' ? ref.relativePath : (typeof ref?.path === 'string' ? ref.path : null))
      if (!rel || rel.length === 0 || rel.length > 1024) continue
      const normalized = rel.replaceAll('\\', '/')
      if (normalized.startsWith('/') || /^[A-Za-z]:/u.test(normalized)
        || normalized.split('/').some((part) => part === '' || part === '.' || part === '..')) {
        continue
      }
      const candidate = resolve(artifactRootResolved, normalized)
      if (!isInside(artifactRootResolved, candidate) || !existsSync(candidate)) continue
      return { filePath: candidate, relativePath: normalized }
    }
    return null
  }

  function readArtifactPreview(artifactRefs, { maxChars = 2400 } = {}) {
    const found = resolveFirstArtifact(artifactRefs)
    if (!found) return null
    try {
      return {
        filePath: found.filePath,
        relativePath: found.relativePath,
        text: redactPreview(readFileSync(found.filePath, 'utf8'), maxChars),
      }
    } catch {
      return null
    }
  }

  function readArtifactChunk(artifactRefs, { offset = 0, maxChars = 3000 } = {}) {
    const safeOffset = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0
    const safeMax = Number.isSafeInteger(maxChars) && maxChars >= 1 ? Math.min(maxChars, 16_000) : 3000
    const found = resolveFirstArtifact(artifactRefs)
    if (!found) return null
    try {
      const sanitized = redactText(readFileSync(found.filePath, 'utf8'))
      const totalChars = sanitized.length
      const start = Math.min(safeOffset, totalChars)
      const end = Math.min(start + safeMax, totalChars)
      return {
        filePath: found.filePath,
        relativePath: found.relativePath,
        totalChars,
        offset: start,
        maxChars: safeMax,
        text: sanitized.slice(start, end),
        hasMore: end < totalChars,
        nextOffset: end < totalChars ? end : null,
      }
    } catch {
      return null
    }
  }

  return {
    artifactRoot: artifactRootResolved,
    captureToolReceipt,
    captureRuntimeReceipt,
    recordReceipt,
    isTrusted,
    get,
    listTrustedIds,
    readArtifactPreview,
    readArtifactChunk,
    hash: sha256,
    clock: () => clock(),
    relativeToRoot(absolutePath) {
      if (typeof absolutePath !== 'string' || !isAbsolute(absolutePath)) {
        throw new EvidenceError('EVIDENCE_ARTIFACT_INVALID', 'artifact path must be absolute before relativising')
      }
      const resolved = resolve(absolutePath)
      if (!isInside(artifactRootResolved, resolved)) {
        throw new EvidenceError('EVIDENCE_ARTIFACT_INVALID', 'artifact path is outside the artifact root')
      }
      return relative(artifactRootResolved, resolved).replaceAll('\\', '/')
    },
  }
}

export { LedgerError }
