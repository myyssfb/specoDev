import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export const RECEIPT_SEAL_VERSION = 1
const RECEIPT_DOMAIN_PREFIX = 'SPECODEV_HOST_RECEIPT_SEAL_V1\n'
const DPAPI_ENTROPY_B64 = Buffer.from('specodev-antigravity-receipt-protector-v1', 'utf8').toString('base64')

function canonicalizeValue(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(canonicalizeValue)
  const out = {}
  for (const key of Object.keys(value).sort()) {
    if (value[key] === undefined) continue
    out[key] = canonicalizeValue(value[key])
  }
  return out
}

export function canonicalReceiptPayloadBytes(payload) {
  const canonicalJson = JSON.stringify(canonicalizeValue(payload))
  return Buffer.from(`${RECEIPT_DOMAIN_PREFIX}${canonicalJson}`, 'utf8')
}

export function computeReceiptPayloadDigest(payload) {
  return createHash('sha256').update(canonicalReceiptPayloadBytes(payload)).digest('hex')
}

function runWindowsDpapi(mode, inputBuffer) {
  if (process.platform !== 'win32') {
    throw Object.assign(new Error(`Windows DPAPI is unavailable on platform ${process.platform}`), {
      code: 'RECEIPT_TRUST_UNAVAILABLE',
    })
  }
  const script = mode === 'protect'
    ? [
        'Add-Type -AssemblyName System.Security',
        '$b64 = [Console]::In.ReadToEnd().Trim()',
        '$raw = [Convert]::FromBase64String($b64)',
        `$ent = [Convert]::FromBase64String('${DPAPI_ENTROPY_B64}')`,
        '$enc = [System.Security.Cryptography.ProtectedData]::Protect($raw, $ent, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
        '[Console]::Out.Write([Convert]::ToBase64String($enc))',
      ].join('; ')
    : [
        'Add-Type -AssemblyName System.Security',
        '$b64 = [Console]::In.ReadToEnd().Trim()',
        '$enc = [Convert]::FromBase64String($b64)',
        `$ent = [Convert]::FromBase64String('${DPAPI_ENTROPY_B64}')`,
        '$raw = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $ent, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
        '[Console]::Out.Write([Convert]::ToBase64String($raw))',
      ].join('; ')
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      input: inputBuffer.toString('base64'),
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    })
    const trimmed = String(out ?? '').trim()
    if (!trimmed) {
      throw new Error('empty DPAPI response')
    }
    return Buffer.from(trimmed, 'base64')
  } catch (err) {
    throw Object.assign(new Error(`DPAPI ${mode} failed: ${err?.message || 'unknown error'}`), {
      code: 'RECEIPT_TRUST_UNAVAILABLE',
    })
  }
}

export function createWindowsDpapiBackend() {
  return {
    kind: 'windows-dpapi-current-user',
    protect(rawBuffer) {
      return runWindowsDpapi('protect', rawBuffer)
    },
    unprotect(encBuffer) {
      return runWindowsDpapi('unprotect', encBuffer)
    },
  }
}

function atomicWriteJson(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      renameSync(tmp, filePath)
      return
    } catch (err) {
      if ((err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') && attempt < 7) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1))
        continue
      }
      throw err
    }
  }
}

export function createReceiptProtector({
  dataDir,
  keyringPath = null,
  backend = null,
  clock = () => Date.now(),
  autoCreate = true,
} = {}) {
  const resolvedPath = keyringPath
    ? resolve(keyringPath)
    : resolve(join(dataDir, 'receipt-keyring.json'))
  const dpapi = backend ?? createWindowsDpapiBackend()

  let cachedRing = null
  let cachedActiveKeyId = null
  let cachedActivePrivateKey = null
  const cachedPublicKeys = new Map()

  function clearMemoryCache() {
    cachedRing = null
    cachedActiveKeyId = null
    cachedActivePrivateKey = null
    cachedPublicKeys.clear()
  }

  function validateRingStructure(ring) {
    if (!ring || typeof ring !== 'object' || ring.formatVersion !== 1 || !Array.isArray(ring.keys) || ring.keys.length === 0) {
      throw Object.assign(new Error('receipt keyring format is invalid or corrupted'), {
        code: 'RECEIPT_TRUST_UNAVAILABLE',
      })
    }
    const active = ring.keys.find((k) => k.keyId === ring.activeKeyId && k.status === 'active')
    if (!active || typeof active.protectedPrivateKeyB64 !== 'string' || typeof active.publicKeyPem !== 'string') {
      throw Object.assign(new Error('receipt keyring has no valid active signing key'), {
        code: 'RECEIPT_TRUST_UNAVAILABLE',
      })
    }
    return active
  }

  function unwrapKeypair(entry) {
    let rawDer
    try {
      rawDer = dpapi.unprotect(Buffer.from(entry.protectedPrivateKeyB64, 'base64'))
    } catch (err) {
      throw Object.assign(new Error(`unable to unwrap protected receipt key '${entry.keyId}': ${err?.message || err}`), {
        code: 'RECEIPT_TRUST_UNAVAILABLE',
      })
    }
    let privateKey
    let derivedPublicPem
    try {
      privateKey = createPrivateKey({ key: rawDer, format: 'der', type: 'pkcs8' })
      derivedPublicPem = createPublicKey(privateKey).export({ format: 'pem', type: 'spki' }).toString('utf8').trim()
    } catch {
      throw Object.assign(new Error('unwrapped receipt private key is invalid'), {
        code: 'RECEIPT_TRUST_UNAVAILABLE',
      })
    } finally {
      rawDer.fill(0)
    }
    if (derivedPublicPem !== String(entry.publicKeyPem).trim()) {
      throw Object.assign(new Error('receipt keyring public key does not match protected private key'), {
        code: 'RECEIPT_TRUST_UNAVAILABLE',
      })
    }
    return privateKey
  }

  function createFreshKeyEntry() {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519')
    const rawDer = privateKey.export({ format: 'der', type: 'pkcs8' })
    let protectedBlob
    try {
      protectedBlob = dpapi.protect(rawDer)
    } finally {
      rawDer.fill(0)
    }
    const publicKeyPem = publicKey.export({ format: 'pem', type: 'spki' }).toString('utf8').trim()
    return {
      entry: {
        keyId: `rk-${randomUUID()}`,
        algorithm: 'ed25519',
        backend: dpapi.kind,
        status: 'active',
        createdAt: clock(),
        retiredAt: null,
        publicKeyPem,
        protectedPrivateKeyB64: protectedBlob.toString('base64'),
      },
      privateKey,
      publicKey,
    }
  }

  function loadRing({ allowCreate = autoCreate, needPrivateKey = false } = {}) {
    if (cachedRing && (!needPrivateKey || (cachedActivePrivateKey && cachedActiveKeyId === cachedRing.activeKeyId))) {
      return cachedRing
    }
    if (!existsSync(resolvedPath)) {
      if (!allowCreate) {
        throw Object.assign(new Error('receipt keyring does not exist'), {
          code: 'RECEIPT_TRUST_UNAVAILABLE',
        })
      }
      const { entry, privateKey, publicKey } = createFreshKeyEntry()
      const ring = {
        formatVersion: 1,
        installationId: `inst-${randomUUID()}`,
        activeKeyId: entry.keyId,
        keys: [entry],
      }
      atomicWriteJson(resolvedPath, ring)
      cachedRing = ring
      cachedActiveKeyId = entry.keyId
      cachedActivePrivateKey = privateKey
      cachedPublicKeys.set(entry.keyId, publicKey)
      return ring
    }

    let ring
    try {
      ring = JSON.parse(readFileSync(resolvedPath, 'utf8'))
    } catch {
      throw Object.assign(new Error('receipt keyring JSON is unreadable or corrupt'), {
        code: 'RECEIPT_TRUST_UNAVAILABLE',
      })
    }
    const active = validateRingStructure(ring)
    cachedPublicKeys.clear()
    for (const k of ring.keys) {
      if (typeof k.keyId !== 'string' || typeof k.publicKeyPem !== 'string') continue
      try {
        cachedPublicKeys.set(k.keyId, createPublicKey(k.publicKeyPem))
      } catch {
        throw Object.assign(new Error(`corrupt public key for keyId '${k.keyId}'`), {
          code: 'RECEIPT_TRUST_UNAVAILABLE',
        })
      }
    }
    if (needPrivateKey) {
      cachedActivePrivateKey = unwrapKeypair(active)
      cachedActiveKeyId = active.keyId
    }
    cachedRing = ring
    return ring
  }

  function probeCapability() {
    try {
      const ring = loadRing({ allowCreate: true, needPrivateKey: true })
      const probePayload = { probe: true, installationId: ring.installationId, at: clock() }
      const seal = sealReceipt(probePayload)
      const verified = verifyReceipt(probePayload, seal)
      return {
        available: verified.ok === true,
        backend: dpapi.kind,
        installationId: ring.installationId,
        activeKeyId: ring.activeKeyId,
        keyringPath: resolvedPath,
      }
    } catch (err) {
      return {
        available: false,
        backend: dpapi.kind,
        code: err?.code || 'RECEIPT_TRUST_UNAVAILABLE',
        error: err?.message || 'unknown error',
        keyringPath: resolvedPath,
      }
    }
  }

  function sealReceipt(payload) {
    const ring = loadRing({ allowCreate: autoCreate, needPrivateKey: true })
    const bytes = canonicalReceiptPayloadBytes({
      installationId: ring.installationId,
      ...payload,
    })
    const payloadDigest = createHash('sha256').update(bytes).digest('hex')
    const sig = sign(null, bytes, cachedActivePrivateKey)
    return {
      sealVersion: RECEIPT_SEAL_VERSION,
      installationId: ring.installationId,
      keyId: ring.activeKeyId,
      payloadDigest,
      signature: sig.toString('base64'),
    }
  }

  function verifyReceipt(payload, seal, { sealedAt = null } = {}) {
    if (!seal || typeof seal !== 'object') {
      return { ok: false, code: 'RECEIPT_SEAL_INVALID', reason: 'missing receipt seal' }
    }
    if (seal.sealVersion !== RECEIPT_SEAL_VERSION) {
      return { ok: false, code: 'RECEIPT_SEAL_INVALID', reason: `unsupported sealVersion ${String(seal.sealVersion)}` }
    }
    if (typeof seal.keyId !== 'string' || typeof seal.signature !== 'string' || typeof seal.payloadDigest !== 'string') {
      return { ok: false, code: 'RECEIPT_SEAL_INVALID', reason: 'incomplete receipt seal fields' }
    }

    let ring
    try {
      // Force verifying that the host's protected keyring is intact & accessible for this identity
      ring = loadRing({ allowCreate: false, needPrivateKey: true })
    } catch (err) {
      return {
        ok: false,
        code: err?.code || 'RECEIPT_TRUST_UNAVAILABLE',
        reason: err?.message || 'protected keyring unavailable',
      }
    }

    if (seal.installationId && seal.installationId !== ring.installationId) {
      return { ok: false, code: 'RECEIPT_KEY_UNKNOWN', reason: 'receipt belongs to a different installationId' }
    }
    const keyMeta = ring.keys.find((k) => k.keyId === seal.keyId)
    const pubKey = cachedPublicKeys.get(seal.keyId)
    if (!keyMeta || !pubKey) {
      return { ok: false, code: 'RECEIPT_KEY_UNKNOWN', reason: `unknown receipt signing key '${seal.keyId}'` }
    }
    if (keyMeta.status === 'revoked') {
      return { ok: false, code: 'RECEIPT_KEY_REVOKED', reason: `receipt signing key '${seal.keyId}' was revoked` }
    }
    if (typeof sealedAt === 'number' && keyMeta.retiredAt !== null && sealedAt > keyMeta.retiredAt) {
      return { ok: false, code: 'RECEIPT_SEAL_INVALID', reason: 'receipt timestamp is after signing key retirement' }
    }

    const bytes = canonicalReceiptPayloadBytes({
      installationId: ring.installationId,
      ...payload,
    })
    const expectedDigest = createHash('sha256').update(bytes).digest('hex')
    if (expectedDigest !== seal.payloadDigest) {
      return { ok: false, code: 'RECEIPT_SEAL_INVALID', reason: 'receipt payload digest mismatch' }
    }

    let validSig = false
    try {
      validSig = verify(null, bytes, pubKey, Buffer.from(seal.signature, 'base64'))
    } catch {
      validSig = false
    }
    if (!validSig) {
      return { ok: false, code: 'RECEIPT_SEAL_INVALID', reason: 'receipt Ed25519 signature verification failed' }
    }
    return {
      ok: true,
      keyId: keyMeta.keyId,
      keyStatus: keyMeta.status,
      installationId: ring.installationId,
    }
  }

  function rotateKey() {
    const ring = loadRing({ allowCreate: true, needPrivateKey: true })
    const rotatedAt = clock()
    const { entry, privateKey, publicKey } = createFreshKeyEntry()
    const nextKeys = ring.keys.map((k) => (
      k.status === 'active'
        ? { ...k, status: 'retired', retiredAt: rotatedAt, protectedPrivateKeyB64: null }
        : k
    ))
    nextKeys.push(entry)
    const nextRing = {
      ...ring,
      activeKeyId: entry.keyId,
      keys: nextKeys,
    }
    atomicWriteJson(resolvedPath, nextRing)
    cachedRing = nextRing
    cachedActiveKeyId = entry.keyId
    cachedActivePrivateKey = privateKey
    cachedPublicKeys.set(entry.keyId, publicKey)
    return {
      ok: true,
      previousKeyId: ring.activeKeyId,
      activeKeyId: entry.keyId,
      rotatedAt,
    }
  }

  return {
    keyringPath: resolvedPath,
    probeCapability,
    sealReceipt,
    verifyReceipt,
    rotateKey,
    clearMemoryCache,
  }
}
