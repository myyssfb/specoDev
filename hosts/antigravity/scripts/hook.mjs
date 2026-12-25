import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { request } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import {
  EXEC_BLOCKED_TOOL_NAMES,
  WRITE_TOOL_NAMES,
  normalizeEffectiveTool,
  normalizeHookEvent,
  requiresTeamBinding,
} from '../server/policy.js'
import { resolveDataDir, resolveDataPaths } from '../server/paths.js'

function parseCliArg(argv, flag) {
  const idx = argv.indexOf(flag)
  return idx >= 0 && typeof argv[idx + 1] === 'string' ? argv[idx + 1] : null
}

/**
 * I09: Three-state offline identity check ('managed' | 'ordinary' | 'unknown').
 * Falls back to read-only SQLite conversation_bindings if managed-sessions.json is corrupt or missing
 * alongside existing SpecoDev DB files; fails closed ('unknown') if neither authoritative source is readable.
 */
function resolveOfflineIdentity(paths, conversationId) {
  if (!conversationId) return 'unknown'
  const queryRuntimeDbFallback = () => {
    if (!existsSync(paths.runtimeDbPath)) return 'unknown'
    let db = null
    try {
      db = new DatabaseSync(paths.runtimeDbPath, { readOnly: true })
      const row = db.prepare('SELECT 1 AS hit FROM conversation_bindings WHERE conversation_id = ? LIMIT 1').get(conversationId)
      return row ? 'managed' : 'ordinary'
    } catch {
      return 'unknown'
    } finally {
      try { db?.close() } catch { /* ignore */ }
    }
  }

  if (existsSync(paths.managedSessionsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(paths.managedSessionsPath, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.sessions)) {
        return queryRuntimeDbFallback()
      }
      return parsed.sessions.some((s) => s?.conversationId === conversationId) ? 'managed' : 'ordinary'
    } catch {
      return queryRuntimeDbFallback()
    }
  }

  // No managed-sessions.json: if SpecoDev DBs exist, verify via runtimeDb or remain unknown
  if (existsSync(paths.runtimeDbPath) || existsSync(paths.ledgerPath)) {
    return queryRuntimeDbFallback()
  }
  return 'ordinary'
}

const LEADING_MARKER_RE = /^\s*(?:<USER_REQUEST>\s*)?\[specodev-(coordinator|member):[0-9a-f-]+\]/iu
const SUBAGENT_ENVELOPE_MARKER_RE = /\[Message\][^\n]*?\bcontent=\[specodev-(coordinator|member):[0-9a-f-]+\]/iu

function containsMarkerHint(evt) {
  const direct = String(evt?.lastUserInput ?? evt?.last_user_input ?? '')
  if (LEADING_MARKER_RE.test(direct) || SUBAGENT_ENVELOPE_MARKER_RE.test(direct)) return true
  const tp = evt?.transcriptPath ?? evt?.transcript_path ?? null
  if (typeof tp === 'string' && tp.length > 0) {
    let fd = null
    try {
      const st = statSync(tp)
      if (st.isFile() && st.size > 0) {
        const len = Math.min(st.size, 65_536)
        const buf = Buffer.allocUnsafe(len)
        fd = openSync(tp, 'r')
        const n = readSync(fd, buf, 0, len, 0)
        const lines = buf.subarray(0, n).toString('utf8').split(/\r?\n/u).slice(0, 6)
        for (const rawLine of lines) {
          const line = rawLine.trim()
          if (!line) continue
          let entry = null
          try { entry = JSON.parse(line) } catch {
            if (rawLine === lines[0] && (LEADING_MARKER_RE.test(line) || SUBAGENT_ENVELOPE_MARKER_RE.test(line))) return true
            continue
          }
          if (!entry || typeof entry !== 'object') continue
          if (entry.type === 'PLANNER_RESPONSE' || entry.type === 'GENERIC') break
          const content = String(entry.content ?? '')
          if (entry.type === 'USER_INPUT' && LEADING_MARKER_RE.test(content)) return true
          if (entry.type === 'SYSTEM_MESSAGE' && entry.source === 'SYSTEM' && SUBAGENT_ENVELOPE_MARKER_RE.test(content)) return true
        }
      }
    } catch { /* ignore unreadable transcript */ } finally {
      if (fd !== null) {
        try { closeSync(fd) } catch { /* ignore */ }
      }
    }
  }
  return false
}

function postIpcOnce(ipcMeta, payload, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    const req = request({
      hostname: '127.0.0.1',
      port: ipcMeta.port,
      path: '/hook/event',
      method: 'POST',
      agent: false,
      headers: {
        'content-type': 'application/json',
        'content-length': String(body.length),
        'x-specodev-token': ipcMeta.token,
        connection: 'close',
      },
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(text || '{}') })
        } catch (err) {
          reject(err)
        }
      })
    })
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('IPC timeout'), { code: 'ETIMEDOUT' })))
    req.on('error', reject)
    req.end(body)
  })
}

async function postIpc(ipcMeta, payload, timeoutMs = 3000) {
  let lastErr = null
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await postIpcOnce(ipcMeta, payload, timeoutMs)
    } catch (err) {
      lastErr = err
      const retryable = ['ETIMEDOUT', 'ECONNRESET', 'EPIPE'].includes(err?.code)
      if (!retryable || attempt >= 2) throw err
      await new Promise((r) => setTimeout(r, 40 * (attempt + 1)))
    }
  }
  throw lastErr
}

async function main() {
  const cliEvent = parseCliArg(process.argv.slice(2), '--event')
  const cliDataDir = parseCliArg(process.argv.slice(2), '--data-dir')
  let raw = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) {
    raw += chunk
  }
  let evt = {}
  try {
    evt = JSON.parse(raw || '{}')
  } catch {
    evt = {}
  }
  if (!evt.hookEventName && !evt.hook_event_name && cliEvent) {
    evt.hookEventName = cliEvent
  }

  const eventName = String(evt.hookEventName ?? evt.hook_event_name ?? cliEvent ?? '')
  const isPreToolUse = eventName === 'PreToolUse'
  const conversationId = String(evt.conversationId ?? evt.conversation_id ?? '')

  const dataDir = resolveDataDir({ cliDataDir, env: process.env })
  let paths
  try {
    paths = resolveDataPaths(dataDir)
  } catch (err) {
    if (isPreToolUse) {
      process.stdout.write(JSON.stringify({
        decision: 'deny',
        reason: `[specodev] data generation guard failed closed (${err?.code || 'GENERATION_ERROR'}): ${err?.message || 'invalid generation state'}`,
      }) + '\n')
    }
    return
  }
  const offlineIdentity = resolveOfflineIdentity(paths, conversationId)
  const hasMarker = containsMarkerHint(evt)
  const isManaged = offlineIdentity === 'managed' || hasMarker

  const { toolName, toolArgs } = normalizeHookEvent(evt)
  const normalized = normalizeEffectiveTool(toolName, toolArgs)
  const isProtectedWriteOrExec = WRITE_TOOL_NAMES.has(normalized.effectiveName)
    || EXEC_BLOCKED_TOOL_NAMES.has(normalized.effectiveName)
    || (normalized.isSpecodevTool && normalized.effectiveName !== 'specodev_snapshot')
  const needsGuard = isManaged
    || requiresTeamBinding(normalized)
    || (offlineIdentity === 'unknown' && isProtectedWriteOrExec)
  let ipcMeta = null
  if (existsSync(paths.ipcMetaPath)) {
    try {
      ipcMeta = JSON.parse(readFileSync(paths.ipcMetaPath, 'utf8'))
    } catch {
      ipcMeta = null
    }
  }

  if (!ipcMeta || typeof ipcMeta.port !== 'number' || typeof ipcMeta.token !== 'string') {
    if (isPreToolUse) {
      if (needsGuard) {
        process.stdout.write(JSON.stringify({
          decision: 'deny',
          reason: '[specodev] managed team guard IPC is offline; refusing unprotected execution',
        }) + '\n')
      } else {
        process.stdout.write(JSON.stringify({ decision: 'allow' }) + '\n')
      }
    }
    return
  }

  let ipcFailDetail = ''
  try {
    const res = await postIpc(ipcMeta, evt)
    if (res.status === 200 && res.body && typeof res.body === 'object') {
      if (isPreToolUse) {
        const out = ['allow', 'deny'].includes(res.body.decision) ? res.body
          : needsGuard ? { decision: 'deny', reason: '[specodev] missing guard decision' } : { decision: 'allow' }
        process.stdout.write(JSON.stringify(out) + '\n')
      } else if (Object.keys(res.body).length > 0) {
        process.stdout.write(JSON.stringify(res.body) + '\n')
      }
      return
    }
    ipcFailDetail = `HTTP ${res.status}${res.body?.reason ? `: ${res.body.reason}` : ''}`
  } catch (err) {
    ipcFailDetail = err?.code || err?.message || 'error'
  }

  if (isPreToolUse) {
    if (needsGuard) {
      process.stdout.write(JSON.stringify({
        decision: 'deny',
        reason: `[specodev] managed team guard IPC failed${ipcFailDetail ? ` (${ipcFailDetail})` : ''}; refusing unprotected execution`,
      }) + '\n')
    } else {
      process.stdout.write(JSON.stringify({ decision: 'allow' }) + '\n')
    }
  }
}

main().catch(() => {
  process.stdout.write(JSON.stringify({ decision: 'deny', reason: '[specodev] unable to evaluate hook' }) + '\n')
})
