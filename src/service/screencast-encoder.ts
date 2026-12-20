import { type ChildProcess, spawn } from 'node:child_process'
import { type ClockBoundary, systemClock } from './boundaries.js'
import {
  FFMPEG_CLOSE_TIMEOUT_MS,
  FfmpegCloseUnconfirmedError,
  hasFfmpegError,
} from './ffmpeg-outcome.js'
import {
  guardLateErrors,
  runBoundedTermination,
  type TerminateFfmpegProcessTree,
  terminateFfmpegProcessTree,
  waitForTaskOrTimeout,
} from './process-supervisor.js'
import { Utf8TailBuffer } from './utf8-tail-buffer.js'

export interface FfmpegResult {
  readonly code: number | null
  readonly diagnostic: string
  readonly signal: NodeJS.Signals | null
  /** An error anywhere in a service-controlled, error-only invocation. */
  readonly stderrError?: boolean
  /** The abort deadline expired without proof the child released its files. */
  readonly closeUnconfirmed?: FfmpegCloseUnconfirmedError
}

export interface ScreencastEncoderDependencies {
  readonly clock?: ClockBoundary
  readonly terminateProcessTree?: TerminateFfmpegProcessTree
}

/**
 * Starts FFmpeg on a segment file: it reads the recorder's stream from its
 * standard input and writes the file itself, so its standard output is unused.
 */
export const spawnFfmpegEncoder = (
  command: string,
  args: string[],
): ChildProcess => {
  return spawn(command, args, {
    stdio: ['pipe', 'ignore', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  })
}

// Own the process from spawn, including the interval before CDP attaches.
export class ScreencastEncoder {
  private readonly child: ChildProcess
  private readonly spawnedState = Promise.withResolvers<void>()
  private readonly closedState = Promise.withResolvers<void>()
  private readonly completedState = Promise.withResolvers<void>()
  private readonly failedState = Promise.withResolvers<Error>()
  private readonly stderr = new Utf8TailBuffer(4_000)
  private finishedDiagnostic: string | undefined
  private stderrError = false
  private closeUnconfirmed: FfmpegCloseUnconfirmedError | undefined
  private exitFailure: Error | undefined
  private failure: Error | undefined
  private didClose = false
  private starting: boolean
  private aborting: Promise<void> | undefined
  private readonly clock: ClockBoundary
  private readonly terminate: TerminateFfmpegProcessTree
  readonly closed: Promise<void> = this.closedState.promise
  /** A real close or the end of a bounded abort. Check result before cleanup. */
  readonly completed: Promise<void> = this.completedState.promise
  readonly failed: Promise<Error> = this.failedState.promise
  readonly spawned: Promise<void> = this.spawnedState.promise

  constructor(
    child: ChildProcess,
    dependencies: ScreencastEncoderDependencies = {},
    starting = false,
  ) {
    this.child = child
    this.starting = starting
    this.clock = dependencies.clock ?? systemClock
    this.terminate =
      dependencies.terminateProcessTree ?? terminateFfmpegProcessTree
    child.once('spawn', this.onSpawn)
    child.on('error', this.onError)
    child.once('exit', this.onExit)
    child.once('close', this.onClose)
    child.stdin?.on('error', this.onError)
    child.stderr?.on('data', this.onDiagnostic)
  }

  get result(): FfmpegResult {
    return {
      code: this.child.exitCode,
      diagnostic: (this.finishedDiagnostic ?? this.stderr.peek()).trim(),
      signal: this.child.signalCode,
      ...(this.stderrError ? { stderrError: true } : {}),
      ...(this.closeUnconfirmed
        ? { closeUnconfirmed: this.closeUnconfirmed }
        : {}),
    }
  }

  /** A child or input error, distinct from the exit reported in result. */
  get processError(): Error | undefined {
    return this.failure === this.exitFailure ? undefined : this.failure
  }

  abort(): Promise<void> {
    this.aborting ??= this.terminateOwnedProcess()
    return this.aborting
  }

  markStarted(): void {
    this.starting = false
  }

  throwIfFailed(): void {
    if (this.failure) {
      throw this.failure
    }
  }

  private readonly onDiagnostic = (chunk: Buffer): void => {
    this.stderrError ||= hasFfmpegError(chunk)
    this.stderr.append(chunk)
  }

  private readonly onSpawn = (): void => {
    this.spawnedState.resolve()
  }

  private readonly onError = (error: Error): void => {
    this.failure ??= error
    this.failedState.resolve(this.failure)
  }

  private readonly onExit = (): void => {
    const { code, signal, diagnostic } = this.result
    const ended = signal
      ? `was terminated by ${signal}`
      : `exited with code ${String(code)}`
    const detail = diagnostic ? `: ${diagnostic}` : '.'
    const stage = this.starting
      ? 'during screencast startup'
      : 'while recording'
    const message = `FFmpeg ${ended} ${stage}${detail}`
    this.exitFailure ??= new Error(message)
    this.exitFailure.message = message
    this.onError(this.exitFailure)
  }

  private readonly onClose = (): void => {
    this.didClose = true
    this.finishedDiagnostic ??= this.stderr.finish()
    this.onExit()
    this.closedState.resolve()
    this.completedState.resolve()
    this.removeListeners()
  }

  private removeListeners(): void {
    this.child.off('error', this.onError)
    this.child.off('spawn', this.onSpawn)
    this.child.off('exit', this.onExit)
    this.child.off('close', this.onClose)
    this.child.stderr?.off('data', this.onDiagnostic)
    const input = this.child.stdin
    input?.off('error', this.onError)
    if (input) {
      guardLateErrors(input)
    }
  }

  private async terminateOwnedProcess(): Promise<void> {
    this.child.stdin?.destroy()
    try {
      if (
        !this.didClose &&
        this.child.exitCode === null &&
        this.child.signalCode === null
      ) {
        // A failed termination attempt cannot establish that the files are free.
        await runBoundedTermination(
          () => this.terminate(this.child, true),
          this.clock,
        )
      }
      // Exit can precede the final stderr chunks and close. Drain that tail
      // within the existing cleanup budget, even if the process already exited.
      if (!this.didClose) {
        await waitForTaskOrTimeout(
          this.closed,
          FFMPEG_CLOSE_TIMEOUT_MS,
          this.clock,
        )
      }
    } finally {
      if (!this.didClose) {
        this.closeUnconfirmed = new FfmpegCloseUnconfirmedError('live encoder')
        this.onError(this.closeUnconfirmed)
        this.completedState.resolve()
        this.removeListeners()
        // A missing close must not retain the recorder through its listeners.
        // Keep only stateless guards for delayed errors from the killed child.
        guardLateErrors(this.child)
        if (this.child.stderr) {
          guardLateErrors(this.child.stderr)
        }
      }
      this.child.stderr?.destroy()
      this.child.unref?.()
    }
  }
}
