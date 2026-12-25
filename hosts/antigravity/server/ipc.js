import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { dirname } from 'node:path'
import { evaluatePreToolUse, normalizeHookEvent } from './policy.js'

const MAX_HOOK_BODY_BYTES = 256 * 1024
const MAX_MCP_BODY_BYTES = 4 * 1024 * 1024

function readJsonBody(req, maxBytes) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = []
    let bytes = 0
    let tooLarge = false
    req.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > maxBytes) {
        tooLarge = true
        req.destroy()
        rejectPromise(Object.assign(new Error('payload too large'), { statusCode: 413 }))
        return
      }
      chunks.push(chunk)
    })
    req.on('error', (err) => {
      if (!tooLarge) rejectPromise(err)
    })
    req.on('end', () => {
      if (tooLarge) return
      try {
        resolvePromise(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch (err) {
        rejectPromise(Object.assign(err, { statusCode: 400 }))
      }
    })
  })
}

export function requestPrimaryIpc({ ipcMetaPath, method = 'GET', path = '/mcp/health', body = null, timeoutMs = 120_000 }) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (!ipcMetaPath || !existsSync(ipcMetaPath)) {
      rejectPromise(Object.assign(new Error('IPC metadata file missing'), { code: 'ENOENT' }))
      return
    }
    let meta
    try {
      meta = JSON.parse(readFileSync(ipcMetaPath, 'utf8'))
    } catch (err) {
      rejectPromise(err)
      return
    }
    if (!meta?.port || !meta?.token) {
      rejectPromise(new Error('IPC metadata incomplete'))
      return
    }
    const payload = body !== null && body !== undefined ? JSON.stringify(body) : null
    const req = httpRequest({
      hostname: '127.0.0.1',
      port: meta.port,
      path,
      method,
      headers: {
        'x-specodev-token': meta.token,
        ...(payload !== null ? {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        } : {}),
      },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        try {
          const parsed = JSON.parse(text || '{}')
          if (res.statusCode && res.statusCode >= 400) {
            rejectPromise(Object.assign(new Error(parsed?.error || `IPC HTTP ${res.statusCode}`), { statusCode: res.statusCode }))
            return
          }
          resolvePromise(parsed)
        } catch (err) {
          rejectPromise(err)
        }
      })
    })
    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('IPC request timed out'), { code: 'ETIMEDOUT' }))
    })
    req.on('error', rejectPromise)
    if (payload !== null) req.write(payload)
    req.end()
  })
}

function timingSafeEqualsText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export async function startHookIpcServer({
  ipcMetaPath,
  runtimeStore,
  ledger,
  getControl,
  onStopHook = null,
  mcpBridge = null,
}) {
  const token = randomBytes(32).toString('hex')
  const server = createServer(async (req, res) => {
    const authHeader = String(req.headers['x-specodev-token'] ?? '')
    if (!timingSafeEqualsText(authHeader, token)) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'UNAUTHORIZED' }))
      return
    }

    if (req.method === 'GET' && req.url === '/mcp/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, pid: process.pid }))
      return
    }

    if (mcpBridge && req.method === 'GET' && req.url === '/mcp/tools-list') {
      try {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, tools: mcpBridge.listTools() }))
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: error?.message || 'tools-list failed' }))
      }
      return
    }

    if (mcpBridge && req.method === 'GET' && req.url === '/mcp/panel-html') {
      try {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, html: mcpBridge.readPanelHtml() }))
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: error?.message || 'panel-html failed' }))
      }
      return
    }

    if (mcpBridge && req.method === 'POST' && req.url === '/mcp/call-tool') {
      try {
        const payload = await readJsonBody(req, MAX_MCP_BODY_BYTES)
        const result = await mcpBridge.callTool({
          name: payload?.name,
          arguments: payload?.arguments,
          _meta: payload?._meta,
        })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, result }))
      } catch (error) {
        const status = error?.statusCode || 500
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: error?.message || 'call-tool failed' }))
      }
      return
    }

    if (req.method !== 'POST' || req.url !== '/hook/event') {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }))
      return
    }
    try {
      const rawEvent = await readJsonBody(req, MAX_HOOK_BODY_BYTES)
      const normalized = normalizeHookEvent(rawEvent)
      let response = {}

      if (normalized.hookEventName === 'PreToolUse' || rawEvent.hookEventName === 'PreToolUse') {
        const control = getControl?.()
        response = evaluatePreToolUse({
          rawEvent,
          runtimeStore,
          ledger,
          onCaptainBound({ projectId, memberId, sessionId, operationId }) {
            try {
              control?.confirmCaptainLaunch?.({
                projectId,
                memberId,
                sessionId,
                operationId,
              })
            } catch {
              // Keep hook response deterministic; control errors remain observable in snapshot
            }
          },
          onMemberBound({ projectId, memberId, attemptId, sessionId, nonce }) {
            try {
              const project = ledger.getProject(projectId)
              if (!project) return
              const attempt = attemptId ? ledger.getAttempt(projectId, attemptId) : null
              if (attempt && attempt.state === 'reserved') {
                ledger.recordDispatchAccepted({
                  projectId,
                  expectedRevision: project.revision,
                  attemptId,
                  hostMessageId: nonce,
                  sessionId,
                })
              }
              // Always persist sessionId onto member row so subsequent tasks in the same
              // requirement can reuse the live member subagent context via send_message.
              ledger.markMemberSession({ projectId, memberId, sessionId })
              ledger.recordMemberObservation({
                projectId,
                memberId,
                sessionId,
                kind: 'started',
                payload: { attemptId: attemptId ?? null },
              })
            } catch {
              // Binding recorded in runtimeStore even if ledger observation conflicts
            }
          },
        })
      } else {
        // SessionStart / PreInvocation / Stop: observe workspacePaths & session telemetry cleanly
        if (normalized.conversationId && normalized.workspacePaths.length > 0) {
          const existingBinding = runtimeStore.getConversation(normalized.conversationId)
          if (!existingBinding) {
            runtimeStore.recordWorkspace({
              sessionId: normalized.conversationId,
              workspace: normalized.workspacePaths[0],
              source: 'host_workspace_paths',
            })
          }
        }
        if (normalized.hookEventName === 'Stop' && normalized.conversationId) {
          if (typeof onStopHook === 'function') {
            try {
              await onStopHook({ conversationId: normalized.conversationId, rawEvent })
            } catch { /* ignore */ }
          } else {
            const binding = runtimeStore.getConversation(normalized.conversationId)
            if (binding?.kind === 'member') {
              try {
                ledger.recordMemberObservation({
                  projectId: binding.projectId,
                  memberId: binding.memberId,
                  sessionId: normalized.conversationId,
                  kind: 'quiescent',
                  stopReason: 'stop_hook',
                  payload: {},
                })
              } catch { /* ignore */ }
            }
          }
        }
        response = {}
      }

      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(response))
    } catch (error) {
      const status = error?.statusCode === 413 ? 413 : 500
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ decision: 'deny', reason: `[specodev] guard IPC error: ${error?.message || 'unknown'}` }))
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })

  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : null
  if (!port) throw new Error('failed to bind loopback IPC server')

  mkdirSync(dirname(ipcMetaPath), { recursive: true })
  const tmp = `${ipcMetaPath}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(tmp, JSON.stringify({
    pid: process.pid,
    port,
    token,
    startedAt: Date.now(),
  }), { encoding: 'utf8', mode: 0o600 })
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      renameSync(tmp, ipcMetaPath)
      break
    } catch (err) {
      if ((err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') && attempt < 7) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1))
        continue
      }
      try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
      throw err
    }
  }

  return {
    port,
    token,
    ipcMetaPath,
    async close() {
      try { rmSync(ipcMetaPath, { force: true }) } catch { /* ignore */ }
      await new Promise((resolve) => server.close(resolve))
    },
  }
}
