import { randomUUID, createHash } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { readFileSync, writeFileSync, statSync } from 'node:fs'
import { LedgerError, sha256 } from '../core/contracts.js'
import { canonicalPath, freezeExecution, compileCommand } from '../core/execution.js'

/** The only command producer owned by this plugin. Model arguments never contain commands. */
export function createVerificationRunner({ ledger, evidenceStore, shell, jobs, sandboxPolicy, validate }) {
  const runs = new Map()
  let closing = false
  function inspect(actor, input) {
    if (closing) throw new LedgerError('NOT_RUNNING', 'verification admission is closed')
    const lease = validate(actor, input)
    const { project, task, attempt, binding } = lease
    if (!project.authorization?.capabilities?.includes('verification')) throw new LedgerError('PERMISSION_REQUIRED', 'the project has not authorized verification')
    if (binding.role === 'engineer' && !attempt.restatement) throw new LedgerError('RESTATEMENT_REQUIRED', 'restate the task before verification')
    const snapshot = ledger.getSnapshot(project.id, input.snapshotId)
    if (!snapshot || snapshot.requirementId !== task.requirementId || ledger.getLatestSnapshot(project.id, task.requirementId)?.id !== snapshot.id) throw new LedgerError('SNAPSHOT_NOT_FOUND', 'verification requires the current frozen requirement snapshot')
    const manifest = ledger.getSnapshotInputs(project.id, snapshot.id)
    if (!manifest) throw new LedgerError('SNAPSHOT_INPUTS_REQUIRED', 'this snapshot predates frozen command inputs; freeze and verify again')
    const current = freezeExecution(project.workspace, ledger.listTasks(project.id).filter(item => item.requirementId === task.requirementId))
    if (current.digest !== manifest.digest || current.commandsDigest !== manifest.commandsDigest) throw new LedgerError('VERSION_MISMATCH', 'the frozen verification inputs or commands changed')
    const command = manifest.commands.find(item => item.taskId === task.id && item.id === input.commandId)
    if (!command) throw new LedgerError('COMMAND_NOT_FOUND', 'the command is not frozen for this task')
    if (!isAbsolute(command.executable)) throw new LedgerError('COMMAND_EXECUTABLE_REQUIRED', 'verification requires an absolute executable path')
    const executable = statSync(command.executable)
    if (!executable.isFile()) throw new LedgerError('INVALID_COMMAND', 'the verification executable must be a file')
    if ((command.outputRoots ?? []).length && !project.authorization.capabilities.includes('workspace_write')) throw new LedgerError('PERMISSION_REQUIRED', 'verification output writes require workspace permission')
    const workdir = canonicalPath(project.workspace, command.cwd, { directory: true })
    if (!shell || typeof shell.resolve !== 'function' || typeof shell.execute !== 'function') throw new LedgerError('HOST_UNSUPPORTED', 'the host shell execution service is unavailable')
    return { ...lease, snapshot, manifest, command, workdir, executableIdentity: { size: executable.size, mtimeMs: executable.mtimeMs } }
  }
  function persistOperation(run, state, errorCode, extra = {}) {
    ledger.updateOperation({ projectId: run.projectId, expectedRevision: ledger.getProject(run.projectId).revision, operationId: run.id, state, ...(errorCode ? { errorCode } : {}), payload: { ...run.payload, ...extra } })
  }
  function artifact(run, actual) {
    const sanitize = text => String(text).replace(/\b(Bearer\s+)[^\s]+/giu, '$1[redacted]').replace(/\b(?:gh[pousr]_[a-z0-9_]+|github_pat_[a-z0-9_]+)\b/giu, '[redacted]')
    const text = sanitize((actual.stdout?.text ?? '') + '\n' + (actual.stderr?.text ?? ''))
    if (Buffer.byteLength(text) > 8 * 1024 * 1024) throw new LedgerError('OUTPUT_TOO_LARGE', 'verification output cannot be retained completely')
    const relativePath = `${run.id}.log`
    writeFileSync(join(evidenceStore.artifactRoot, relativePath), text, { encoding: 'utf8', flag: 'wx' })
    return [{ id: `artifact-${run.id}`.slice(0, 80), relativePath, sha256: createHash('sha256').update(text).digest('hex'), sizeBytes: Buffer.byteLength(text), mediaType: 'text/plain' }]
  }
  async function execute(run, actor, input, captured) {
    const { project, task, attempt, binding, snapshot, manifest, command, workdir, executableIdentity } = captured
    const startedAt = Date.now()
    let actual = null, outcome = 'unknown', exitCode = null, errorCode = null, artifactRefs = []
    let timer
    try {
      // resolve(session) applies exactly the standing host policy; there is no model mode override.
      const policy = sandboxPolicy && typeof sandboxPolicy.resolve === 'function'
        ? sandboxPolicy.resolve({ session: binding.agent?.session }) : undefined
      if (sandboxPolicy && !binding.agent?.session) throw new LedgerError('FORBIDDEN', 'a live host session is required for sandbox resolution')
      const spec = shell.resolve({ command: compileCommand(command.executable, command.args), workdir,
        timeoutMs: command.timeoutMs ?? 120000, onExpiry: 'kill', signal: run.controller.signal,
        ...(policy ? { sandboxPolicy: policy } : {}) })
      if (canonicalPath(project.workspace, spec.workdir ?? workdir, { directory: true }) !== workdir) throw new LedgerError('WORKSPACE_ROOT_MISMATCH', 'the shell changed the frozen working directory')
      timer = setTimeout(() => { run.timedOut = true; run.controller.abort(); run.handle?.kill?.() }, command.timeoutMs ?? 120000)
      run.handle = await shell.execute(spec)
      if (run.controller.signal.aborted) run.handle?.kill?.()
      if (!run.handle || typeof run.handle.result !== 'function') throw new LedgerError('EXECUTION_PROOF_MISSING', 'the shell returned no process result handle')
      actual = await run.handle.result()
      if (run.timedOut || actual?.timedOut) outcome = 'timed_out'
      else if (run.controller.signal.aborted || actual?.aborted || actual?.signal || actual?.sandbox?.denied || actual?.sandbox?.runnerFailed) outcome = 'cancelled'
      else if (Number.isSafeInteger(actual?.exitCode)) { outcome = 'exited'; exitCode = actual.exitCode }
      else errorCode = 'EXECUTION_PROOF_MISSING'
      try {
        validate(actor, input)
        const latest = ledger.getLatestSnapshot(project.id, task.requirementId)
        const after = freezeExecution(project.workspace, ledger.listTasks(project.id).filter(item => item.requirementId === task.requirementId))
        const exe = statSync(command.executable)
        if (latest?.id !== snapshot.id || after.digest !== manifest.digest || after.commandsDigest !== manifest.commandsDigest || exe.size !== executableIdentity.size || exe.mtimeMs !== executableIdentity.mtimeMs) throw new LedgerError('VERSION_MISMATCH', 'verification input changed during execution')
      } catch {
        outcome = 'unknown'; exitCode = null; errorCode = 'VERSION_MISMATCH'
      }
      if (actual?.stdout?.truncated || actual?.stderr?.truncated) { outcome = 'unknown'; exitCode = null; errorCode = 'OUTPUT_INCOMPLETE' }
      artifactRefs = artifact(run, actual ?? {})
    } catch (error) {
      outcome = run.timedOut ? 'timed_out' : run.controller.signal.aborted ? 'cancelled' : 'unknown'
      errorCode = error instanceof LedgerError ? error.code : 'EXECUTION_FAILED'
    } finally { clearTimeout(timer) }
    const evidenceId = evidenceStore.captureRuntimeReceipt({ projectId: project.id, taskId: task.id, attemptId: attempt.id,
      sessionId: binding.sessionId, snapshotId: snapshot.id, commandId: command.id, toolCallId: run.callId,
      startedAt, endedAt: Date.now(), outcome, exitCode, artifactRefs, contentDigest: manifest.digest })
    persistOperation(run, outcome === 'exited' && exitCode === 0 ? 'completed' : 'failed', errorCode ?? (outcome === 'exited' ? 'COMMAND_FAILED' : 'EXECUTION_INCOMPLETE'), { evidenceId, outcome, exitCode, jobId: run.jobId ?? null })
    return { operationId: run.id, evidenceId, outcome, exitCode }
  }
  async function run(actor, input) {
    const captured = inspect(actor, input)
    const identity = { taskId: input.taskId, attemptId: input.attemptId, snapshotId: input.snapshotId, commandId: input.commandId, requestId: input.requestId }
    const existing = ledger.listOperations(input.projectId).find(op => op.kind === 'verification' && op.payload?.requestId === input.requestId && op.payload?.attemptId === input.attemptId)
    if (existing) return { operationId: existing.id }
    const operation = ledger.recordOperation({ projectId: input.projectId, expectedRevision: ledger.getProject(input.projectId).revision, kind: 'verification', payload: identity }).operation
    const run = { id: operation.id, projectId: input.projectId, payload: identity, callId: input.requestId ?? randomUUID(), controller: new AbortController(), handle: null, sessionId: captured.binding.sessionId }
    runs.set(run.id, run)
    persistOperation(run, 'running')
    const begin = () => {
      run.promise = execute(run, actor, input, captured).finally(() => { run.settled = true })
      run.promise.catch(() => {})
      return run.promise
    }
    if (input.background === true && jobs && typeof jobs.start === 'function') {
      try {
        run.jobId = jobs.start({ owner: captured.binding.sessionId, kind: 'autodev-command', label: captured.command.id,
          run: () => ({ cancel() { run.controller.abort(); run.handle?.kill?.() }, done: begin().then(result => ({ status: result.outcome === 'cancelled' || result.outcome === 'timed_out' ? 'killed' : 'completed', detail: 'verification receipt recorded' }), () => ({ status: 'failed', detail: 'verification result unavailable' })) }) })
      } catch {
        run.controller.abort(); if (!run.promise) begin()
      }
    } else begin()
    if (input.background !== true) await run.promise
    return { operationId: run.id }
  }
  return {
    run,
    async wait({ projectId, operationId }) { const run = runs.get(operationId); if (!run || run.projectId !== projectId) throw new LedgerError('OPERATION_NOT_FOUND', 'verification operation is not held by this host'); return run.promise },
    async cancelSession(sessionId) { const selected = [...runs.values()].filter(run => run.sessionId === sessionId); for (const run of selected) { run.controller.abort(); run.handle?.kill?.() } await Promise.allSettled(selected.map(run => run.promise)) },
    async dispose() { closing = true; for (const run of runs.values()) { run.controller.abort(); run.handle?.kill?.() } await Promise.allSettled([...runs.values()].map(run => run.promise)) },
    get pending() { return [...runs.values()].some(run => !run.settled) },
  }
}
