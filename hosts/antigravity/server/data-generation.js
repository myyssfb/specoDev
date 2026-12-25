import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { migrateLedgerParallel, SCHEMA_V4_VERSION } from '../shared/core/ledger-migration.js'

const MANIFEST_FILENAME = 'active-generation.json'
const GENERATIONS_DIR = 'generations'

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

function atomicWriteJson(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  try {
    renameWithRetry(tmp, filePath)
  } catch (err) {
    try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
    throw err
  }
}

function cleanStaleStagingDirs(dataDir) {
  const dir = join(dataDir, GENERATIONS_DIR)
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.startsWith('.staging-')) {
      try { rmSync(join(dir, entry.name), { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }
}

/**
 * Inspect legacy single-writer lock strictly read-only. Never deletes or mutates legacy lock files.
 * Fails closed if another live process currently owns the legacy ledger or if the lock is unreadable.
 */
export function checkLegacyLiveLock(ledgerPath) {
  const lockPath = `${resolve(ledgerPath)}.lock`
  if (!existsSync(lockPath)) {
    return { hasLock: false, stale: false, ownerPid: null }
  }
  let owner
  try {
    owner = JSON.parse(readFileSync(lockPath, 'utf8'))
  } catch {
    throw Object.assign(
      new Error(`legacy ledger lock '${lockPath}' is unreadable; refusing migration`),
      { code: 'MIGRATION_LOCK_UNVERIFIED', lockPath },
    )
  }
  if (!owner || typeof owner !== 'object' || !Number.isSafeInteger(owner.pid) || typeof owner.instanceId !== 'string') {
    throw Object.assign(
      new Error(`legacy ledger lock '${lockPath}' has unrecognized owner metadata; refusing migration`),
      { code: 'MIGRATION_LOCK_UNVERIFIED', lockPath },
    )
  }
  let alive = true
  try {
    process.kill(owner.pid, 0)
  } catch (err) {
    if (err?.code === 'ESRCH') alive = false
    else {
      throw Object.assign(
        new Error(`cannot verify whether legacy lock owner PID ${owner.pid} is alive; refusing migration`),
        { code: 'MIGRATION_LOCK_UNVERIFIED', ownerPid: owner.pid, lockPath },
      )
    }
  }
  if (alive) {
    throw Object.assign(
      new Error(`legacy ledger is actively locked by live PID ${owner.pid}; stop the running process before migrating`),
      { code: 'MIGRATION_LIVE_OWNER_BUSY', ownerPid: owner.pid, lockPath },
    )
  }
  return { hasLock: true, stale: true, ownerPid: owner.pid }
}

function hasExistingGenerationDirs(dataDir) {
  const dir = join(dataDir, GENERATIONS_DIR)
  if (!existsSync(dir)) return false
  return readdirSync(dir, { withFileTypes: true }).some((e) => e.isDirectory() && !e.name.startsWith('.staging-'))
}

function hasLegacyDbs(dataDir) {
  return existsSync(join(dataDir, 'ledger.sqlite')) || existsSync(join(dataDir, 'antigravity-runtime.sqlite'))
}

export function resolveDataGeneration(dataDir) {
  const root = resolve(dataDir)
  const manifestPath = join(root, MANIFEST_FILENAME)

  if (existsSync(manifestPath)) {
    let manifest
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    } catch {
      throw Object.assign(new Error('active-generation.json is corrupt; refusing silent fallback to empty DB'), {
        code: 'GENERATION_MANIFEST_INVALID',
      })
    }
    if (
      !manifest
      || manifest.formatVersion !== 1
      || typeof manifest.generationId !== 'string'
      || !manifest.generationId
      || typeof manifest.ledgerRelPath !== 'string'
      || typeof manifest.runtimeRelPath !== 'string'
    ) {
      throw Object.assign(new Error('active-generation.json is missing required fields'), {
        code: 'GENERATION_MANIFEST_INVALID',
      })
    }
    const ledgerPath = resolve(root, manifest.ledgerRelPath)
    const runtimeDbPath = resolve(root, manifest.runtimeRelPath)
    if (!existsSync(ledgerPath)) {
      throw Object.assign(new Error(`active generation ledger missing: ${manifest.ledgerRelPath}`), {
        code: 'GENERATION_LEDGER_MISSING',
      })
    }
    return {
      mode: 'generation',
      root,
      manifestPath,
      manifest,
      generationId: manifest.generationId,
      ledgerPath,
      runtimeDbPath,
    }
  }

  // Manifest missing: distinguish fresh install vs existing history!
  if (hasExistingGenerationDirs(root)) {
    throw Object.assign(new Error('generation directories exist without active-generation.json; refusing silent reset'), {
      code: 'GENERATION_MANIFEST_MISSING',
    })
  }
  if (hasLegacyDbs(root)) {
    return {
      mode: 'legacy_v3',
      root,
      manifestPath,
      manifest: null,
      generationId: 'legacy-v3',
      ledgerPath: join(root, 'ledger.sqlite'),
      runtimeDbPath: join(root, 'antigravity-runtime.sqlite'),
    }
  }
  return {
    mode: 'fresh',
    root,
    manifestPath,
    manifest: null,
    generationId: null,
    ledgerPath: join(root, 'ledger.sqlite'),
    runtimeDbPath: join(root, 'antigravity-runtime.sqlite'),
  }
}

export function switchToMigratedV4({
  dataDir,
  generationId = `gen-v4-${randomUUID().slice(0, 8)}`,
  batchId = `mig-${randomUUID()}`,
  now = () => Date.now(),
  injectFailureAt = null,
  requireQuiescentTasks = false,
  forceRemigrate = false,
}) {
  const root = resolve(dataDir)
  const current = resolveDataGeneration(root)
  if (current.mode === 'fresh') {
    throw Object.assign(new Error('cannot migrate a fresh dataDir with no legacy DB'), { code: 'NO_LEGACY_DB' })
  }

  // Idempotency: if active-generation.json already points to a valid v4 generation (not a rolled-back v3 fallback),
  // return cleanly without re-importing or duplicating any rows.
  if (
    current.mode === 'generation'
    && current.manifest?.schemaVersion === SCHEMA_V4_VERSION
    && current.manifest?.readOnlyFallback !== true
    && !forceRemigrate
  ) {
    const verifyDb = new DatabaseSync(current.ledgerPath, { readOnly: true })
    try {
      const uv = Number(verifyDb.prepare('PRAGMA user_version').get()?.user_version ?? 0)
      if (uv !== SCHEMA_V4_VERSION) {
        throw Object.assign(
          new Error(`active generation ledger has unexpected schema version ${uv}`),
          { code: 'GENERATION_SCHEMA_MISMATCH' },
        )
      }
    } finally {
      verifyDb.close()
    }
    return {
      ok: true,
      alreadyMigrated: true,
      manifest: current.manifest,
      migrated: null,
      resolved: current,
    }
  }

  // Pre-migration live owner check (read-only; refuses migration if another live process owns legacy ledger)
  checkLegacyLiveLock(current.ledgerPath)
  cleanStaleStagingDirs(root)

  const stagingDir = join(root, GENERATIONS_DIR, `.staging-${generationId}-${randomUUID().slice(0, 6)}`)
  const genDir = join(root, GENERATIONS_DIR, generationId)
  let migrated
  try {
    migrated = migrateLedgerParallel({
      sourceLedgerPath: current.ledgerPath,
      sourceRuntimePath: existsSync(current.runtimeDbPath) ? current.runtimeDbPath : null,
      targetDir: stagingDir,
      batchId,
      now,
      injectFailureAt,
      requireQuiescentTasks,
    })
    if (existsSync(genDir)) rmSync(genDir, { recursive: true, force: true })
    renameWithRetry(stagingDir, genDir)
  } catch (err) {
    try { rmSync(stagingDir, { recursive: true, force: true }) } catch { /* ignore */ }
    throw err
  }

  if (injectFailureAt === 'before_switch') {
    throw Object.assign(new Error('injected failure before atomic manifest switch'), { code: 'SWITCH_INTERRUPTED' })
  }

  const finalLedgerPath = join(genDir, 'ledger.sqlite')
  const finalRuntimePath = join(genDir, 'antigravity-runtime.sqlite')
  if (!existsSync(finalLedgerPath)) {
    throw Object.assign(new Error('migrated generation ledger missing after staging promotion'), {
      code: 'MIGRATION_VERIFICATION_FAILED',
    })
  }
  const manifest = {
    formatVersion: 1,
    generationId,
    schemaVersion: SCHEMA_V4_VERSION,
    ledgerRelPath: relative(root, finalLedgerPath).replaceAll('\\', '/'),
    runtimeRelPath: relative(root, finalRuntimePath).replaceAll('\\', '/'),
    migrationBatchId: migrated.batchId,
    verifiedDigest: migrated.verifiedDigest,
    switchedAt: now(),
    previousGeneration: {
      mode: current.mode,
      generationId: current.generationId,
      ledgerRelPath: relative(root, current.ledgerPath).replaceAll('\\', '/'),
      runtimeRelPath: relative(root, current.runtimeDbPath).replaceAll('\\', '/'),
      ledgerSha256: migrated.sourceInspection.sha256,
    },
    hasPostSwitchWrites: false,
    firstPostSwitchEventSeq: null,
  }
  mkdirSync(root, { recursive: true })
  atomicWriteJson(join(root, MANIFEST_FILENAME), manifest)
  return {
    ok: true,
    alreadyMigrated: false,
    manifest,
    migrated,
    resolved: resolveDataGeneration(root),
  }
}

/**
 * Default Antigravity startup bootstrap for data-generation management:
 * - Existing valid v4 generation -> opens active generation directly (idempotent)
 * - Existing legacy v3 DB -> automatically migrates in parallel, verifies, switches manifest, keeps legacy read-only
 * - Fresh empty dataDir -> allocates isolated v4 generation path; caller writes manifest after DBs initialize
 * - Corrupt/missing manifest alongside existing generations -> fails closed!
 */
export function ensureActiveDataGeneration(dataDir, {
  autoMigrateLegacy = true,
  requireQuiescentTasks = false,
  generationId = undefined,
  batchId = undefined,
  now = () => Date.now(),
  injectFailureAt = null,
} = {}) {
  const root = resolve(dataDir)
  const current = resolveDataGeneration(root)

  if (current.mode === 'generation') {
    if (current.manifest?.readOnlyFallback === true && autoMigrateLegacy) {
      const switched = switchToMigratedV4({
        dataDir: root,
        generationId,
        batchId,
        now,
        injectFailureAt,
        requireQuiescentTasks,
      })
      return {
        ...switched.resolved,
        migrated: !switched.alreadyMigrated,
        alreadyMigrated: Boolean(switched.alreadyMigrated),
        needsFreshManifest: false,
        migrationResult: switched,
      }
    }
    return {
      ...current,
      migrated: false,
      alreadyMigrated: true,
      needsFreshManifest: false,
      migrationResult: null,
    }
  }

  if (current.mode === 'legacy_v3') {
    if (!autoMigrateLegacy) {
      return {
        ...current,
        migrated: false,
        alreadyMigrated: false,
        needsFreshManifest: false,
        migrationResult: null,
      }
    }
    const switched = switchToMigratedV4({
      dataDir: root,
      generationId,
      batchId,
      now,
      injectFailureAt,
      requireQuiescentTasks,
    })
    return {
      ...switched.resolved,
      migrated: !switched.alreadyMigrated,
      alreadyMigrated: Boolean(switched.alreadyMigrated),
      needsFreshManifest: false,
      migrationResult: switched,
    }
  }

  // Fresh empty dataDir: prepare generation directory under generations/gen-v4-init
  const freshId = generationId ?? 'gen-v4-init'
  const genDir = join(root, GENERATIONS_DIR, freshId)
  mkdirSync(genDir, { recursive: true })
  return {
    mode: 'fresh',
    root,
    manifestPath: join(root, MANIFEST_FILENAME),
    manifest: null,
    generationId: freshId,
    generationDir: genDir,
    ledgerPath: join(genDir, 'ledger.sqlite'),
    runtimeDbPath: join(genDir, 'antigravity-runtime.sqlite'),
    migrated: false,
    alreadyMigrated: false,
    needsFreshManifest: true,
    migrationResult: null,
  }
}

export function finalizeFreshGenerationManifest(dataDir, gen, { now = () => Date.now() } = {}) {
  if (!gen || !gen.needsFreshManifest) return null
  const root = resolve(dataDir)
  if (!existsSync(gen.ledgerPath)) {
    throw Object.assign(new Error('fresh generation ledger was not initialized'), { code: 'GENERATION_LEDGER_MISSING' })
  }
  const manifest = {
    formatVersion: 1,
    generationId: gen.generationId,
    schemaVersion: SCHEMA_V4_VERSION,
    ledgerRelPath: relative(root, gen.ledgerPath).replaceAll('\\', '/'),
    runtimeRelPath: relative(root, gen.runtimeDbPath).replaceAll('\\', '/'),
    migrationBatchId: null,
    verifiedDigest: null,
    switchedAt: now(),
    previousGeneration: null,
    hasPostSwitchWrites: false,
    firstPostSwitchEventSeq: null,
  }
  mkdirSync(root, { recursive: true })
  atomicWriteJson(join(root, MANIFEST_FILENAME), manifest)
  return manifest
}

export function cleanupFailedFreshGeneration(gen) {
  if (!gen || !gen.needsFreshManifest || !gen.generationDir) return
  try { rmSync(gen.generationDir, { recursive: true, force: true }) } catch { /* ignore */ }
}

export function markPostSwitchWrite(dataDir, { eventSeq = 1, now = () => Date.now() } = {}) {
  const resolved = resolveDataGeneration(dataDir)
  if (resolved.mode !== 'generation' || !resolved.manifest) return null
  if (resolved.manifest.hasPostSwitchWrites && resolved.manifest.firstPostSwitchEventSeq !== null) {
    return resolved.manifest
  }
  const updated = {
    ...resolved.manifest,
    hasPostSwitchWrites: true,
    firstPostSwitchEventSeq: resolved.manifest.firstPostSwitchEventSeq ?? eventSeq,
    lastWriteMarkedAt: now(),
  }
  atomicWriteJson(resolved.manifestPath, updated)
  return updated
}

export function rollbackGenerationSwitch(dataDir, { now = () => Date.now() } = {}) {
  const resolved = resolveDataGeneration(dataDir)
  if (resolved.mode !== 'generation' || !resolved.manifest) {
    throw Object.assign(new Error('no active generation switch to roll back'), { code: 'ROLLBACK_NOT_APPLICABLE' })
  }
  if (resolved.manifest.hasPostSwitchWrites) {
    throw Object.assign(
      new Error('post-switch writes or side effects have occurred; refusing naive rollback to legacy generation'),
      { code: 'ROLLBACK_REFUSED_POST_SWITCH_WRITES' },
    )
  }
  const prev = resolved.manifest.previousGeneration
  if (!prev || typeof prev.ledgerRelPath !== 'string') {
    throw Object.assign(new Error('previous generation metadata missing'), { code: 'ROLLBACK_METADATA_MISSING' })
  }
  const restored = {
    formatVersion: 1,
    generationId: prev.generationId ?? 'legacy-v3',
    schemaVersion: 3,
    ledgerRelPath: prev.ledgerRelPath,
    runtimeRelPath: prev.runtimeRelPath,
    migrationBatchId: null,
    verifiedDigest: prev.ledgerSha256 ?? null,
    switchedAt: now(),
    previousGeneration: null,
    hasPostSwitchWrites: false,
    firstPostSwitchEventSeq: null,
    readOnlyFallback: true,
  }
  atomicWriteJson(resolved.manifestPath, restored)
  return { ok: true, manifest: restored }
}
