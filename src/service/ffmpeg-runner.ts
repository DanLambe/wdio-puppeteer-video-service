import { type ChildProcess, spawn } from 'node:child_process'
import { type ClockBoundary, systemClock } from './boundaries.js'
import { FFMPEG_TERMINATION_GRACE_MS } from './constants.js'
import {
  FFMPEG_CLOSE_TIMEOUT_MS,
  FfmpegCloseUnconfirmedError,
  FfmpegDiagnostics,
} from './ffmpeg-outcome.js'
import type { ServiceLogger } from './logging.js'
import {
  type FfmpegProcess,
  guardLateErrors,
  runBoundedTermination,
  type TerminateFfmpegProcessTree,
  terminateFfmpegProcessTree,
  waitForTaskOrTimeout,
} from './process-supervisor.js'
import { Utf8TailBuffer } from './utf8-tail-buffer.js'

// A failed kill may emit after the caller has stopped waiting. Keep no job state.
const ignoreLateProcessError = (): void => {}

export type SpawnFfmpegProcess = (
  ffmpegPath: string,
  args: string[],
) => FfmpegProcess

/** How one FFmpeg run ended, for a caller that needs more than success. */
export type FfmpegRunResult =
  | {
      readonly kind: 'exited'
      readonly code: number | null
      /** The end of FFmpeg's error output. */
      readonly diagnostic: string
      readonly signal: NodeJS.Signals | null
      /** Error-level output anywhere in the invocation, even outside the tail. */
      readonly stderrError?: boolean
    }
  | {
      readonly kind: 'spawn-failed'
      readonly message: string
      readonly error?: unknown
      readonly retryable?: boolean
    }
  | {
      readonly kind: 'stopped'
      /** Its own timeout, or a cancellation: `signal`, or every process stopped at shutdown. */
      readonly reason: 'cancelled' | 'timeout'
      readonly closeUnconfirmed?: true
    }

export interface RunFfmpegOptions {
  args: string[]
  available: boolean
  /** Service-controlled -loglevel error jobs treat stderr as a failed encode. */
  errorOnly?: boolean
  ffmpegPath: string
  log: ServiceLogger
  markUnavailable: () => void
  operation: string
  /** Called once with how the run ended, whether or not it succeeded. */
  onResult?: (result: FfmpegRunResult) => void
  onStderr?: (output: string) => void
  /** Cancels the run: checked before the spawn, and stops a running process. */
  signal?: AbortSignal
  timeoutMs: number
  warnMissing: (reason: string) => void
}

export interface FfmpegRunnerDependencies {
  clock?: ClockBoundary
  processRegistry?: FfmpegProcessRegistry
  spawnProcess?: SpawnFfmpegProcess
  terminateProcessTree?: TerminateFfmpegProcessTree
}

interface RegisteredFfmpegProcess {
  terminate: () => Promise<void>
}

export class FfmpegProcessRegistry {
  private readonly activeProcesses = new Set<RegisteredFfmpegProcess>()

  get size(): number {
    return this.activeProcesses.size
  }

  register(process: RegisteredFfmpegProcess): () => void {
    this.activeProcesses.add(process)
    return () => {
      this.activeProcesses.delete(process)
    }
  }

  async terminateAll(): Promise<void> {
    await Promise.allSettled(
      [...this.activeProcesses].map((process) => process.terminate()),
    )
  }
}

export const spawnFfmpegProcess: SpawnFfmpegProcess = (
  ffmpegPath,
  args,
): ChildProcess => {
  return spawn(ffmpegPath, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  })
}

/** Rejects on an unconfirmed close so callers cannot discard files still in use. */
export const runFfmpeg = async (
  options: RunFfmpegOptions,
  dependencies: FfmpegRunnerDependencies = {},
): Promise<boolean> => {
  if (!options.available) {
    const message = `Skipping ffmpeg ${options.operation} because ffmpeg is unavailable.`
    options.warnMissing(message)
    options.onResult?.({ kind: 'spawn-failed', message })
    return false
  }
  if (options.signal?.aborted) {
    options.onResult?.({ kind: 'stopped', reason: 'cancelled' })
    return false
  }

  const clock = dependencies.clock ?? systemClock
  const processRegistry = dependencies.processRegistry
  const spawnProcess = dependencies.spawnProcess ?? spawnFfmpegProcess
  const terminateProcessTree =
    dependencies.terminateProcessTree ?? terminateFfmpegProcessTree

  let proc: FfmpegProcess
  try {
    proc = spawnProcess(options.ffmpegPath, options.args)
  } catch (error) {
    reportSpawnFailure(options, error)
    return false
  }

  return new Promise<boolean>((resolve, reject) => {
    const stderr = options.errorOnly
      ? new FfmpegDiagnostics(32_768)
      : new Utf8TailBuffer(32_768)
    let settled = false
    let timeout: NodeJS.Timeout | undefined
    let stopReason: 'cancelled' | 'timeout' | undefined
    let terminationTask: Promise<void> | undefined
    let unregisterProcess = (): void => {}
    let resolveSettlement = (): void => {}
    const settlement = new Promise<void>((resolveSettlementPromise) => {
      resolveSettlement = resolveSettlementPromise
    })

    const settle = (
      value: boolean,
      error?: FfmpegCloseUnconfirmedError,
    ): void => {
      if (settled) {
        return
      }

      settled = true
      if (timeout) {
        clock.clearTimeout(timeout)
      }
      options.signal?.removeEventListener('abort', onAbort)
      unregisterProcess()
      resolveSettlement()
      if (error) {
        // The child or an inherited pipe could otherwise keep the worker alive.
        proc.off?.('close', onClose)
        proc.off?.('error', onProcessError)
        proc.on('error', ignoreLateProcessError)
        if (proc.stderr) {
          proc.stderr.off('data', onDiagnostic)
          guardLateErrors(proc.stderr)
        }
        proc.unref?.()
        proc.stderr?.destroy?.()
        reject(error)
        return
      }
      resolve(value)
    }
    const settleStopped = (error?: FfmpegCloseUnconfirmedError): void => {
      if (!settled) {
        options.onResult?.({
          kind: 'stopped',
          reason: stopReason ?? 'cancelled',
          ...(error && { closeUnconfirmed: true }),
        })
      }
      settle(false, error)
    }
    const isSettled = (): boolean => settled

    const terminate = (reason: 'cancelled' | 'timeout' = 'cancelled') => {
      if (settled) {
        return Promise.resolve()
      }
      if (terminationTask) {
        return terminationTask
      }

      stopReason = reason
      terminationTask = terminateFfmpegAfterGrace({
        clock,
        ffmpegProcess: proc,
        isSettled,
        onCloseTimeout: () =>
          settleStopped(new FfmpegCloseUnconfirmedError(options.operation)),
        settlement,
        terminateProcessTree,
      })
      return terminationTask
    }
    const onAbort = (): void => {
      void terminate()
    }
    unregisterProcess =
      processRegistry?.register({ terminate: () => terminate() }) ?? (() => {})
    options.signal?.addEventListener('abort', onAbort, { once: true })

    if (options.timeoutMs > 0) {
      timeout = clock.setTimeout(() => {
        options.log(
          'warn',
          `[WdioPuppeteerVideoService] ffmpeg ${options.operation} timed out after ${options.timeoutMs.toString()}ms`,
        )
        void terminate('timeout')
      }, options.timeoutMs)
      timeout.unref?.()
    }

    const onDiagnostic = (chunk: Buffer): void => {
      stderr.append(chunk)
    }

    const onProcessError = (error: Error): void => {
      if (settled || stopReason) {
        return
      }
      if (proc.pid !== undefined) {
        // Failed kill or IPC is not evidence that a running child has closed.
        options.log('warn', 'FFmpeg process error:', error)
        void terminate()
        return
      }

      reportSpawnFailure(options, error)
      settle(false)
    }

    const onClose = (
      code: number | null,
      signal?: NodeJS.Signals | null,
    ): void => {
      if (settled) {
        return
      }
      if (stopReason) {
        settleStopped()
        return
      }

      const output = stderr.finish()
      const stderrError = stderr instanceof FfmpegDiagnostics && stderr.hasError
      if (
        stderr instanceof FfmpegDiagnostics &&
        stderr.ignoredLoaderWarnings > 0
      ) {
        options.log(
          'debug',
          `[WdioPuppeteerVideoService] Ignored dynamic loader warnings during ffmpeg ${options.operation} (${stderr.ignoredLoaderWarnings.toString()}).`,
        )
      }
      options.onResult?.({
        kind: 'exited',
        code,
        diagnostic: output.trim(),
        signal: signal ?? null,
        ...(stderrError && { stderrError }),
      })
      if (code === 0 && !stderrError) {
        try {
          options.onStderr?.(output)
        } catch (error) {
          options.log('warn', 'Failed to read FFmpeg diagnostics:', error)
          settle(false)
          return
        }
        settle(true)
        return
      }

      const details = output.trim()
      const suffix = details ? `: ${details}` : ''
      const exit =
        code === 0
          ? 'reported errors despite exiting successfully'
          : `exited with code ${String(code)}`
      options.log(
        'warn',
        `[WdioPuppeteerVideoService] ffmpeg ${options.operation} ${exit}${suffix}`,
      )
      settle(false)
    }
    proc.stderr?.on('data', onDiagnostic)
    proc.on('error', onProcessError)
    proc.on('close', onClose)
  })
}

const reportSpawnFailure = (
  options: RunFfmpegOptions,
  error: unknown,
): void => {
  const message = error instanceof Error ? error.message : String(error)
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOENT' || code === 'EACCES' || code === 'ENOEXEC') {
    options.markUnavailable()
    options.warnMissing(
      `ffmpeg ${options.operation} failed to start: ${message}`,
    )
  }
  options.log(
    'warn',
    `[WdioPuppeteerVideoService] Failed to spawn ffmpeg for ${options.operation}: ${message}`,
  )
  options.onResult?.({
    kind: 'spawn-failed',
    error,
    ...((code === 'EAGAIN' || code === 'EMFILE' || code === 'ENFILE') && {
      retryable: true,
    }),
    message: `FFmpeg failed to start: ${message}`,
  })
}

interface TerminateFfmpegAfterGraceOptions {
  clock: ClockBoundary
  ffmpegProcess: FfmpegProcess
  isSettled: () => boolean
  onCloseTimeout: () => void
  settlement: Promise<void>
  terminateProcessTree: TerminateFfmpegProcessTree
}

const terminateFfmpegAfterGrace = async (
  options: TerminateFfmpegAfterGraceOptions,
): Promise<void> => {
  await runBoundedTermination(
    () => options.terminateProcessTree(options.ffmpegProcess, false),
    options.clock,
  )
  if (options.isSettled()) {
    return
  }

  await waitForTaskOrTimeout(
    options.settlement,
    FFMPEG_TERMINATION_GRACE_MS,
    options.clock,
  )
  if (options.isSettled()) {
    return
  }

  await runBoundedTermination(
    () => options.terminateProcessTree(options.ffmpegProcess, true),
    options.clock,
  )
  if (!options.isSettled()) {
    // A successful taskkill can return before Node receives the close event.
    await waitForTaskOrTimeout(
      options.settlement,
      FFMPEG_CLOSE_TIMEOUT_MS,
      options.clock,
    )
    if (!options.isSettled()) {
      options.onCloseTimeout()
    }
  }
}
