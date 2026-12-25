import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createReceiptProtector } from '../hosts/antigravity/server/receipt-protector.js'
import { createControlledWriteGate, probeToolInterceptionCapabilities } from '../hosts/antigravity/server/controlled-write.js'
import { stagePluginBundle } from '../scripts/build-antigravity.mjs'
import { verifyAntigravityDriftReadOnly } from '../scripts/check-package.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '..')

function sha256(str) {
  return createHash('sha256').update(Buffer.from(str, 'utf8')).digest('hex')
}

function copyTree(src, dst, skipDirs = new Set()) {
  mkdirSync(dst, { recursive: true })
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (skipDirs.has(entry.name)) continue
    const s = join(src, entry.name)
    const d = join(dst, entry.name)
    if (entry.isDirectory()) copyTree(s, d, skipDirs)
    else copyFileSync(s, d)
  }
}

test('T02: real Windows DPAPI + Ed25519 receipt protector handles creation, restart reload, rotation, tampering, and wrong-identity fail-closed', () => {
  const root = mkdtempSync(join(tmpdir(), 'specodev-p0-t02-'))
  try {
    let now = 1000
    const protector = createReceiptProtector({ dataDir: root, clock: () => now })
    const probe = protector.probeCapability()
    assert.equal(probe.available, true, JSON.stringify(probe))
    assert.equal(probe.backend, 'windows-dpapi-current-user')

    // Keyring file on disk must NOT contain plaintext private key PEM markers
    const ringText = readFileSync(protector.keyringPath, 'utf8')
    assert.ok(!ringText.includes('BEGIN PRIVATE KEY'))

    const receiptPayload = {
      projectId: 'p-1',
      requirementId: 'r-1',
      taskId: 't-1',
      attemptId: 'att-1',
      evidenceId: 'ev-1',
      snapshotId: 'snap-1',
      commandId: 'unit',
      commandDigest: 'a'.repeat(64),
      status: 'passed',
      exitCode: 0,
    }
    const seal1 = protector.sealReceipt(receiptPayload)
    assert.equal(seal1.sealVersion, 1)
    assert.match(seal1.payloadDigest, /^[0-9a-f]{64}$/u)

    // Simulate full process restart: brand new protector instance reading from same dataDir
    const restarted = createReceiptProtector({ dataDir: root, clock: () => now, autoCreate: false })
    const okAfterRestart = restarted.verifyReceipt(receiptPayload, seal1, { sealedAt: now })
    assert.equal(okAfterRestart.ok, true, JSON.stringify(okAfterRestart))
    assert.equal(okAfterRestart.keyId, seal1.keyId)

    // Tampered payload MUST fail
    const tamperedPayload = restarted.verifyReceipt({ ...receiptPayload, exitCode: 1 }, seal1, { sealedAt: now })
    assert.equal(tamperedPayload.ok, false)
    assert.equal(tamperedPayload.code, 'RECEIPT_SEAL_INVALID')

    // Tampered signature MUST fail
    const badSig = restarted.verifyReceipt(receiptPayload, { ...seal1, signature: Buffer.from('forged').toString('base64') }, { sealedAt: now })
    assert.equal(badSig.ok, false)
    assert.equal(badSig.code, 'RECEIPT_SEAL_INVALID')

    // Key rotation: pre-rotation receipt still verifies, post-rotation uses new keyId, post-retirement timestamp with old key fails
    now = 2000
    const rot = restarted.rotateKey()
    assert.equal(rot.ok, true)
    assert.notEqual(rot.activeKeyId, rot.previousKeyId)
    assert.equal(restarted.verifyReceipt(receiptPayload, seal1, { sealedAt: 1500 }).ok, true)
    assert.equal(restarted.verifyReceipt(receiptPayload, seal1, { sealedAt: 2500 }).ok, false)

    const seal2 = restarted.sealReceipt({ ...receiptPayload, evidenceId: 'ev-2' })
    assert.equal(seal2.keyId, rot.activeKeyId)
    assert.equal(restarted.verifyReceipt({ ...receiptPayload, evidenceId: 'ev-2' }, seal2, { sealedAt: 2000 }).ok, true)

    // Wrong OS identity / unavailable DPAPI backend MUST fail closed
    const wrongUser = createReceiptProtector({
      dataDir: root,
      autoCreate: false,
      backend: {
        kind: 'fault-wrong-user',
        protect() { throw new Error('access denied') },
        unprotect() { throw new Error('Key not valid for use in specified state') },
      },
    })
    const wrongRes = wrongUser.verifyReceipt(receiptPayload, seal1, { sealedAt: 1500 })
    assert.equal(wrongRes.ok, false)
    assert.equal(wrongRes.code, 'RECEIPT_TRUST_UNAVAILABLE')

    // Corrupted keyring JSON MUST fail closed
    writeFileSync(protector.keyringPath, '{corrupted', 'utf8')
    restarted.clearMemoryCache()
    const corruptRes = restarted.verifyReceipt(receiptPayload, seal1, { sealedAt: 1500 })
    assert.equal(corruptRes.ok, false)
    assert.equal(corruptRes.code, 'RECEIPT_TRUST_UNAVAILABLE')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('T03: tool interception probe identifies unobservable native writes, and controlled-write gate serializes revocation vs writes & protects concurrent user edits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'specodev-p0-t03-'))
  try {
    // 1. Tool capability matrix probe
    const matrix = probeToolInterceptionCapabilities(({ toolName, toolArgs, authorized }) => {
      if (toolName === 'run_command') return { decision: 'deny' }
      if (toolName === 'read_file') return { decision: 'allow' }
      if (!authorized) return { decision: 'deny' }
      const p = toolArgs?.Path ?? toolArgs?.TargetFile ?? ''
      return String(p).startsWith('src/') ? { decision: 'allow' } : { decision: 'deny' }
    })
    const editCap = matrix.find((m) => m.tool === 'edit_file')
    assert.equal(editCap.preEffectDeniable, true)
    assert.equal(editCap.scopeDeterminable, true)
    assert.equal(editCap.completionObservable, false)
    assert.equal(editCap.requiresControlledRouting, true)
    const shellCap = matrix.find((m) => m.tool === 'run_command')
    assert.equal(shellCap.mustRemainBlocked, true)

    // 2. Controlled write gate: revocation race, concurrent user edit, protected paths, and valid write
    const ws = join(root, 'ws')
    mkdirSync(join(ws, 'src'), { recursive: true })
    mkdirSync(join(ws, '.specodev'), { recursive: true })
    const fileA = join(ws, 'src', 'a.js')
    writeFileSync(fileA, 'export const v = 1\n', 'utf8')

    const gate = createControlledWriteGate()
    let active = true

    // Race test: revocation enters gate first; queued controlled write MUST fail with WRITE_REVOKED and 0 byte changes
    let releaseRevoke
    const revokeBarrier = new Promise((r) => { releaseRevoke = r })
    const revokeHolding = gate.withGate('p-1', async () => {
      await revokeBarrier
      active = false
    })
    const writeAttempt = gate.applyControlledWrite({
      projectId: 'p-1',
      workspace: ws,
      relativePath: 'src/a.js',
      expectedOriginalSha256: sha256('export const v = 1\n'),
      content: 'export const v = 999\n',
      verifyAuthorization: () => (active ? { ok: true } : { ok: false, code: 'WRITE_REVOKED' }),
    })
    releaseRevoke()
    await revokeHolding
    const revokedRes = await writeAttempt
    assert.equal(revokedRes.ok, false)
    assert.equal(revokedRes.code, 'WRITE_REVOKED')
    assert.equal(readFileSync(fileA, 'utf8'), 'export const v = 1\n')

    // Concurrent user edit protection
    active = true
    const staleSha = sha256('export const v = 0\n')
    const concurrentRes = await gate.applyControlledWrite({
      projectId: 'p-1',
      workspace: ws,
      relativePath: 'src/a.js',
      expectedOriginalSha256: staleSha,
      content: 'export const v = 2\n',
      verifyAuthorization: () => ({ ok: true }),
    })
    assert.equal(concurrentRes.ok, false)
    assert.equal(concurrentRes.code, 'CONCURRENT_USER_EDIT')
    assert.equal(readFileSync(fileA, 'utf8'), 'export const v = 1\n')

    // Protected directory (.specodev) & traversal (../escape.js) rejected
    await assert.rejects(
      () => gate.applyControlledWrite({
        projectId: 'p-1', workspace: ws, relativePath: '.specodev/constitution.md',
        content: 'hacked', verifyAuthorization: () => ({ ok: true }),
      }),
      (err) => err?.code === 'PROTECTED_PATH_FORBIDDEN',
    )
    await assert.rejects(
      () => gate.applyControlledWrite({
        projectId: 'p-1', workspace: ws, relativePath: '../escape.js',
        content: 'hacked', verifyAuthorization: () => ({ ok: true }),
      }),
      (err) => err?.code === 'PATH_OUT_OF_SCOPE',
    )

    // Valid authorized write with matching original SHA succeeds atomically
    const okWrite = await gate.applyControlledWrite({
      projectId: 'p-1',
      workspace: ws,
      relativePath: 'src/a.js',
      expectedOriginalSha256: sha256('export const v = 1\n'),
      content: 'export const v = 2\n',
      verifyAuthorization: () => ({ ok: true }),
    })
    assert.equal(okWrite.ok, true)
    assert.equal(readFileSync(fileA, 'utf8'), 'export const v = 2\n')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('T04: read-only drift checker catches missing shared file, extra file, 1-byte diff, stale panel, and drifted stage bundle without mutating anything', () => {
  const root = mkdtempSync(join(tmpdir(), 'specodev-p0-t04-'))
  try {
    const fakeRepo = join(root, 'repo')
    const stageDir = join(root, 'stage')
    copyTree(join(repoRoot, 'src'), join(fakeRepo, 'src'))
    copyTree(join(repoRoot, 'hosts', 'antigravity'), join(fakeRepo, 'hosts', 'antigravity'), new Set(['node_modules']))
    stagePluginBundle(stageDir)

    // Clean copy + clean stage passes
    const clean = verifyAntigravityDriftReadOnly(fakeRepo, { stageDir })
    assert.equal(clean.ok, true, JSON.stringify(clean.problems))
    assert.ok(clean.verifiedSharedCount >= 10)
    assert.ok(clean.stagedVerifiedCount >= 20)

    // 1. Inject 1-byte content diff in shared/core/ledger.js
    const sharedLedger = join(fakeRepo, 'hosts', 'antigravity', 'shared', 'core', 'ledger.js')
    const origLedger = readFileSync(sharedLedger, 'utf8')
    writeFileSync(sharedLedger, `${origLedger} `, 'utf8')
    const diffRes = verifyAntigravityDriftReadOnly(fakeRepo)
    assert.equal(diffRes.ok, false)
    assert.ok(diffRes.problems.some((p) => p.includes('shared/core/ledger.js SHA-256 differs')))
    writeFileSync(sharedLedger, origLedger, 'utf8')

    // 2. Inject missing shared file
    rmSync(sharedLedger)
    const missRes = verifyAntigravityDriftReadOnly(fakeRepo)
    assert.equal(missRes.ok, false)
    assert.ok(missRes.problems.some((p) => p.includes('shared/core/ledger.js is missing')))
    writeFileSync(sharedLedger, origLedger, 'utf8')

    // 3. Inject extra file in shared/core
    const extraFile = join(fakeRepo, 'hosts', 'antigravity', 'shared', 'core', 'rogue.js')
    writeFileSync(extraFile, 'export const rogue = true\n', 'utf8')
    const extraRes = verifyAntigravityDriftReadOnly(fakeRepo)
    assert.equal(extraRes.ok, false)
    assert.ok(extraRes.problems.some((p) => p.includes('rogue.js is an extra file')))
    rmSync(extraFile)

    // 4. Inject stale panel (modify 1 byte of app-build/src/styles.css without rebuilding panel.html)
    const stylesPath = join(fakeRepo, 'hosts', 'antigravity', 'app-build', 'src', 'styles.css')
    const origStyles = readFileSync(stylesPath, 'utf8')
    writeFileSync(stylesPath, `${origStyles}\n/* drift */\n`, 'utf8')
    const stalePanelRes = verifyAntigravityDriftReadOnly(fakeRepo)
    assert.equal(stalePanelRes.ok, false)
    assert.ok(stalePanelRes.problems.some((p) => p.includes('panel.html is stale')))
    writeFileSync(stylesPath, origStyles, 'utf8')

    // 5. Inject 1-byte drift in staged bundle
    const stagedMcp = join(stageDir, 'server', 'mcp-server.js')
    writeFileSync(stagedMcp, `${readFileSync(stagedMcp, 'utf8')}\n`, 'utf8')
    const stageDriftRes = verifyAntigravityDriftReadOnly(fakeRepo, { stageDir })
    assert.equal(stageDriftRes.ok, false)
    assert.ok(stageDriftRes.problems.some((p) => p.includes('staged bundle SHA-256 differs for server/mcp-server.js')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
