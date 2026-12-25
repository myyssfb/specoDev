import { CONTRACT_VERSION, LedgerError, isPlainObject } from '../core/contracts.js'
import { HostUnsupportedError } from './subagents.js'

/**
 * Authenticated autodev HTTP surface.
 *
 * No server is started here: routes are registered on the existing DSH
 * Connection (fetch routes or webServer + explicit admit). Missing Connection or
 * missing owner principal fails closed before control is called. Both HTTP and
 * model tools use the same control facade; this module never writes business
 * state by itself.
 */

const MAX_BODY_BYTES = 256 * 1024

const STATUS_BY_CODE = Object.freeze({
  INVALID_INPUT: 400,
  WORKSPACE_MISMATCH: 400,
  REQUEST_ID_REUSED: 409,
  REVISION_CONFLICT: 409,
  STALE_ATTEMPT: 409,
  DEPENDENCY_BLOCKED: 409,
  REQUIREMENT_BUSY: 409,
  MEMBER_BUSY: 409,
  FILE_BUSY: 409,
  RESOURCE_BUSY: 409,
  RECOVERY_UNSETTLED: 409,
  RESUME_REQUIRED: 409,
  LEDGER_BUSY: 409,
  CONTROL_UNBOUND: 409,
  MODEL_UNAVAILABLE: 409,
  UNAUTHENTICATED: 401,
  AUTH_UNAVAILABLE: 503,
  FORBIDDEN: 403,
  PERMISSION_REQUIRED: 403,
  PR_PERMISSION_BLOCKED: 403,
  REQUEST_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  EVIDENCE_REQUIRED: 422,
  EVIDENCE_UNTRUSTED: 422,
  VERSION_MISMATCH: 422,
  ACCEPTANCE_BLOCKED: 422,
  MERGE_NOT_VERIFIED: 422,
  PR_REJECTED: 422,
  QUEUE_BACKPRESSURE: 429,
  BUDGET_EXHAUSTED: 429,
  HOST_UNSUPPORTED: 503,
  EXTERNAL_REJECTED: 502,
  EXTERNAL_UNCERTAIN: 502,
  PR_UNCERTAIN: 502,
  SESSION_NOT_LIVE: 409,
  SESSION_NOT_ROOT: 403,
  SESSION_WORKSPACE_UNAVAILABLE: 409,
  SESSION_WORKSPACE_DRIFT: 409,
  SESSION_DIRECTORY_BUSY: 409,
  DRAFT_NOT_FOUND: 404,
  DRAFT_INCOMPLETE: 409,
  DRAFT_REVISION_CONFLICT: 409,
  DRAFT_STALE: 409,
  DRAFT_DIGEST_MISMATCH: 409,
  DRAFT_INVALID: 400,
  SESSION_TEAM_EXISTS: 409,
  START_IN_PROGRESS: 409,
  START_UNCERTAIN: 409,
  START_INVALID_STAGE: 409,
  CAPABILITY_NOT_ALLOWED: 403,
  UNSUPPORTED_FIELD: 400,
  TEAM_LIMIT_REACHED: 409,
  TEAM_SCALE_PARTIAL: 409,
  MEMBER_NOT_READY: 409,
})

function statusFor(code) {
  if (typeof code !== 'string') return 500
  if (STATUS_BY_CODE[code] !== undefined) return STATUS_BY_CODE[code]
  if (code.endsWith('_NOT_FOUND')) return 404
  if (code.endsWith('_BUSY') || code.endsWith('_CONFLICT')) return 409
  return 500
}

function errorBody(projectId, code, message, retryable = false) {
  return {
    ok: false,
    contractVersion: CONTRACT_VERSION,
    projectId: projectId ?? null,
    error: { code, message, retryable, operationId: null },
    revision: null,
  }
}

function headerValue(headers, name) {
  if (!headers) return undefined
  if (typeof headers.get === 'function') return headers.get(name) ?? undefined
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return Array.isArray(value) ? value[0] : value
  }
  return undefined
}

function requestBytes(body) {
  if (body === undefined || body === null) return 0
  if (typeof body === 'string') return Buffer.byteLength(body, 'utf8')
  if (Buffer.isBuffer(body)) return body.length
  if (body instanceof Uint8Array) return body.byteLength
  return null
}

function decodeBody(body) {
  if (typeof body === 'string') return body
  if (Buffer.isBuffer(body)) return body.toString('utf8')
  if (body instanceof Uint8Array) return Buffer.from(body).toString('utf8')
  return null
}

function principalOf(request) {
  const principal = request?.principal ?? request?.peer?.principal
  if (principal === undefined || principal === null) return { error: errorBody(null, 'UNAUTHENTICATED', 'no authenticated owner principal') }
  if (principal.kind !== 'owner') return { error: errorBody(null, 'FORBIDDEN', 'only the current owner may use this surface') }
  return { principal }
}

function responseHeaders() {
  return {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  }
}

export function createRouteHandlers({ control, maxBodyBytes = MAX_BODY_BYTES } = {}) {
  if (!control || typeof control.getSnapshot !== 'function' || typeof control.act !== 'function') {
    throw new LedgerError('INVALID_INPUT', 'createRouteHandlers requires the control facade')
  }

  function handleSnapshot(request = {}) {
    const auth = principalOf(request)
    if (auth.error) return { status: auth.error.error.code === 'FORBIDDEN' ? 403 : 401, headers: responseHeaders(), body: auth.error }
    const query = request.query ?? {}
    const projectId = query.projectId
    if (projectId !== undefined && projectId !== null && typeof projectId !== 'string') {
      return { status: 400, headers: responseHeaders(), body: errorBody(null, 'INVALID_INPUT', 'projectId must be a string') }
    }
    try {
      const snapshot = control.getSnapshot(
        { kind: 'user', source: 'connection_owner' },
        projectId === undefined || projectId === null || projectId === '' ? {} : { projectId },
      )
      return { status: 200, headers: responseHeaders(), body: snapshot }
    } catch (error) {
      const code = error instanceof LedgerError ? error.code : 'INTERNAL_ERROR'
      return { status: statusFor(code), headers: responseHeaders(), body: errorBody(projectId, code, error instanceof LedgerError ? error.message : 'internal error') }
    }
  }

  function handleAction(request = {}) {
    const auth = principalOf(request)
    if (auth.error) return { status: auth.error.error.code === 'FORBIDDEN' ? 403 : 401, headers: responseHeaders(), body: auth.error }
    const contentType = headerValue(request.headers, 'content-type')
    if (typeof contentType !== 'string' || !/^application\/json(?:\s*;|$)/iu.test(contentType.trim())) {
      return { status: 415, headers: responseHeaders(), body: errorBody(null, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json') }
    }
    const bytes = requestBytes(request.body)
    if (bytes === null) {
      return { status: 400, headers: responseHeaders(), body: errorBody(null, 'INVALID_INPUT', 'request body must be buffered text or bytes') }
    }
    if (bytes > maxBodyBytes) {
      return { status: 413, headers: responseHeaders(), body: errorBody(null, 'REQUEST_TOO_LARGE', 'request body exceeds the 256 KiB limit') }
    }
    const text = decodeBody(request.body)
    if (text === null || text.trim().length === 0) {
      return { status: 400, headers: responseHeaders(), body: errorBody(null, 'INVALID_INPUT', 'request body is empty') }
    }
    let envelope
    try {
      envelope = JSON.parse(text)
    } catch {
      return { status: 400, headers: responseHeaders(), body: errorBody(null, 'INVALID_INPUT', 'request body is not valid JSON') }
    }
    if (!isPlainObject(envelope)) {
      return { status: 400, headers: responseHeaders(), body: errorBody(null, 'INVALID_INPUT', 'action envelope must be an object') }
    }
    const projectId = typeof envelope.projectId === 'string' ? envelope.projectId : null
    return Promise.resolve()
      .then(() => control.act({ kind: 'user', source: 'connection_owner' }, envelope))
      .then((response) => ({
        status: response?.ok === true ? 200 : statusFor(response?.error?.code),
        headers: responseHeaders(),
        body: response,
      }))
      .catch((error) => {
        const code = error instanceof LedgerError ? error.code : 'INTERNAL_ERROR'
        return { status: statusFor(code), headers: responseHeaders(), body: errorBody(projectId, code, error instanceof LedgerError ? error.message : 'internal error') }
      })
  }

  function handleSession(request = {}) {
    const auth = principalOf(request)
    if (auth.error) return { status: auth.error.error.code === 'FORBIDDEN' ? 403 : 401, headers: responseHeaders(), body: auth.error }
    const sessionId = request.query?.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { status: 400, headers: responseHeaders(), body: errorBody(null, 'INVALID_INPUT', 'sessionId is required') }
    }
    try {
      return { status: 200, headers: responseHeaders(), body: control.getSessionView({ kind: 'user', source: 'connection_owner' }, { sessionId }) }
    } catch (error) {
      const code = error instanceof LedgerError ? error.code : 'INTERNAL_ERROR'
      return { status: statusFor(code), headers: responseHeaders(), body: errorBody(sessionId, code, error instanceof LedgerError ? error.message : 'internal error') }
    }
  }

  async function handleSessionStart(request = {}) {
    const auth = principalOf(request)
    if (auth.error) return { status: auth.error.error.code === 'FORBIDDEN' ? 403 : 401, headers: responseHeaders(), body: auth.error }
    const contentType = headerValue(request.headers, 'content-type')
    if (typeof contentType !== 'string' || !/^application\/json(?:\s*;|$)/iu.test(contentType.trim())) {
      return { status: 415, headers: responseHeaders(), body: errorBody(null, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json') }
    }
    const bytes = requestBytes(request.body)
    if (bytes === null) return { status: 400, headers: responseHeaders(), body: errorBody(null, 'INVALID_INPUT', 'request body must be buffered text or bytes') }
    if (bytes > maxBodyBytes) return { status: 413, headers: responseHeaders(), body: errorBody(null, 'REQUEST_TOO_LARGE', 'request body exceeds the 256 KiB limit') }
    const text = decodeBody(request.body)
    if (text === null || text.trim().length === 0) return { status: 400, headers: responseHeaders(), body: errorBody(null, 'INVALID_INPUT', 'request body is empty') }
    let input
    try { input = JSON.parse(text) } catch { return { status: 400, headers: responseHeaders(), body: errorBody(null, 'INVALID_INPUT', 'request body is not valid JSON') } }
    if (!isPlainObject(input)) return { status: 400, headers: responseHeaders(), body: errorBody(null, 'INVALID_INPUT', 'start input must be an object') }
    try {
      const result = await control.startSessionTeam({ kind: 'user', source: 'connection_owner' }, input)
      return { status: result?.ok === true ? 200 : 409, headers: responseHeaders(), body: result }
    } catch (error) {
      const code = error instanceof LedgerError ? error.code : 'INTERNAL_ERROR'
      return { status: statusFor(code), headers: responseHeaders(), body: errorBody(input?.sessionId ?? null, code, error instanceof LedgerError ? error.message : 'internal error') }
    }
  }

  return { handleSnapshot, handleAction, handleSession, handleSessionStart, maxBodyBytes }
}

function disposeOf(result) {
  if (typeof result === 'function') return result
  if (result && typeof result.dispose === 'function') return () => result.dispose()
  return () => {}
}

function service(ctx, name) {
  if (ctx === null || typeof ctx !== 'object') return undefined
  if (typeof ctx.get === 'function') return ctx.get(name)
  return ctx[name]
}

function standardResponse(result) {
  return new Response(JSON.stringify(result.body), {
    status: result.status,
    headers: result.headers,
  })
}

function fetchAdapter(handler) {
  return async (request) => {
    if (request && typeof request.text === 'function' && typeof request.url === 'string') {
      // The real Connection already admitted the owner before calling an exact
      // route's fetch(request); no invented request.principal is available.
      let body
      if (request.method === 'POST') {
        try {
          body = await request.text()
        } catch {
          body = undefined
        }
      }
      const url = new URL(request.url)
      const query = {}
      for (const [key, value] of url.searchParams) query[key] = value
      const result = await handler({ principal: { kind: 'owner' }, headers: request.headers, body, query })
      return standardResponse(result)
    }
    return handler(request)
  }
}

/**
 * Registers exact GET/POST routes on the existing DSH Connection. Returns a
 * disposer; it never starts a second server or a raw loopback listener.
 */
export function registerRoutes({ ctx = {}, control, handlers = null } = {}) {
  if (!control || typeof control.act !== 'function') {
    throw new LedgerError('INVALID_INPUT', 'registerRoutes requires the control facade')
  }
  const connection = service(ctx, 'connection')
  if (!connection) {
    throw new HostUnsupportedError('the DSH Connection is unavailable; HTTP routes are not registered', ['ctx.connection is missing'])
  }
  const surface = handlers ?? createRouteHandlers({ control })
  const disposers = []
  if (typeof connection.fetch?.register === 'function') {
    disposers.push(disposeOf(connection.fetch.register({
      path: '/api/autodev/snapshot',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: fetchAdapter(surface.handleSnapshot),
    })))
    disposers.push(disposeOf(connection.fetch.register({
      path: '/api/autodev/action',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: fetchAdapter(surface.handleAction),
    })))
    disposers.push(disposeOf(connection.fetch.register({
      path: '/api/autodev/session',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: fetchAdapter(surface.handleSession),
    })))
    disposers.push(disposeOf(connection.fetch.register({
      path: '/api/autodev/session/start',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: fetchAdapter(surface.handleSessionStart),
    })))
    return {
      transport: 'connection.fetch',
      dispose() {
        while (disposers.length > 0) disposers.pop()()
      },
    }
  }
  const webServer = service(ctx, 'webServer')
  if (typeof connection.admit === 'function' && typeof webServer?.register === 'function') {
    const wrap = (handler) => async (request, response) => {
      let principal = null
      try {
        const admission = await connection.admit(request)
        if (admission && typeof admission === 'object' && 'rejection' in admission) principal = null
        else principal = admission?.peer?.principal ?? admission?.principal ?? null
      } catch {
        principal = null // fail closed; the handler returns 401
      }
      const result = await handler({
        principal,
        headers: request?.headers,
        body: request?.body,
        query: request?.query ?? {},
      })
      if (response && typeof response.writeHead === 'function') {
        response.writeHead(result.status, result.headers)
        response.end(JSON.stringify(result.body))
      }
      return result
    }
    disposers.push(disposeOf(webServer.register({ path: '/api/autodev/snapshot', method: 'GET', handler: wrap(surface.handleSnapshot) })))
    disposers.push(disposeOf(webServer.register({ path: '/api/autodev/action', method: 'POST', handler: wrap(surface.handleAction) })))
    disposers.push(disposeOf(webServer.register({ path: '/api/autodev/session', method: 'GET', handler: wrap(surface.handleSession) })))
    disposers.push(disposeOf(webServer.register({ path: '/api/autodev/session/start', method: 'POST', handler: wrap(surface.handleSessionStart) })))
    return {
      transport: 'connection.admit+webServer',
      dispose() {
        while (disposers.length > 0) disposers.pop()()
      },
    }
  }
  throw new HostUnsupportedError(
    'the DSH Connection exposes no supported route registration API',
    ['connection.fetch.register and connection.admit+webServer.register are both missing'],
  )
}

export { MAX_BODY_BYTES, statusFor }
