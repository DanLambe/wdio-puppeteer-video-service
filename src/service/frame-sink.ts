import type { ChildProcess } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import type { Writable } from 'node:stream'
import { type ClockBoundary, systemClock } from './boundaries.js'
import type { ScreencastEncodeSettings } from './screencast-arguments.js'
import {
  type FfmpegResult,
  ScreencastEncoder,
  type ScreencastEncoderDependencies,
} from './screencast-encoder.js'

/**
 * Where the recorder's Matroska stream goes. A sink accepts bytes until it is
 * ended, aborted, or fails on its own; `failure` then says why it stopped
 * taking them before it was ended.
 */
export interface FrameSink {
  readonly kind: 'encoder' | 'spool'
  /** Resolves once the sink can take no more bytes and has closed. */
  readonly closed: Promise<void>
  /** Why the sink stopped taking bytes on its own before it was ended. */
  readonly failure: string | undefined
  /** Resolves once the sink is ready for bytes. */
  readonly ready: Promise<void>
  /** Resolves with the error that ended the sink, if one does. */
  readonly failed: Promise<Error>
  readonly writable: boolean
  /** Stops taking bytes at once, discarding any not yet delivered. */
  abort(): Promise<void>
  /** Waits for delivery and close, or the end of a concurrent bounded abort. */
  end(): Promise<void>
  /** Startup handed the sink to a recorder. */
  markStarted(): void
  throwIfFailed(): void
  /** Resolves once buffered bytes drain, the sink stops, or the caller cancels. */
  waitForDrain(signal?: AbortSignal): Promise<void>
  /** Returns `false` when the caller should wait for drain. */
  write(chunk: Buffer): boolean
}

/** A live encoder: FFmpeg's standard input, owning its process. */
export class EncoderSink implements FrameSink {
  readonly kind = 'encoder'
  private readonly child: ChildProcess
  private readonly encoder: ScreencastEncoder
  private readonly stopped = new AbortController()
  private ending = false
  private aborting = false

  constructor(
    child: ChildProcess,
    dependencies: ScreencastEncoderDependencies = {},
    starting = false,
  ) {
    this.child = child
    this.encoder = new ScreencastEncoder(child, dependencies, starting)
    // A process can exit with no corresponding stdin event. Observe it once
    // per encoder, never once per write on a long-lived promise.
    void this.encoder.failed.then(() => this.stopped.abort())
  }

  get closed(): Promise<void> {
    return this.encoder.closed
  }

  get failed(): Promise<Error> {
    return this.encoder.failed
  }

  get ready(): Promise<void> {
    return this.encoder.spawned
  }

  /** How FFmpeg exited, once it has, and the end of its error output. */
  get result(): FfmpegResult {
    return this.encoder.result
  }

  // Only `end` finishes FFmpeg's input, so an encoder that exits before then
  // has not encoded the whole recording, whatever its exit code. `abort`
  // terminates it on purpose.
  get failure(): string | undefined {
    const exited =
      this.child.exitCode !== null || this.child.signalCode !== null
    if (this.aborting) {
      return undefined
    }
    if (this.ending) {
      return this.encoder.processError?.message
    }
    if (!exited) {
      return (
        this.encoder.processError?.message ??
        (this.writable
          ? undefined
          : 'FFmpeg closed its input before the recording was stopped.')
      )
    }
    const { code, diagnostic, signal } = this.encoder.result
    const exit = signal
      ? `was terminated by ${signal}`
      : `exited with code ${String(code)}`
    const detail = diagnostic ? `: ${diagnostic}` : '.'
    return `FFmpeg ${exit} before the recording was stopped${detail}`
  }

  get writable(): boolean {
    const stdin = this.child.stdin
    return Boolean(
      stdin &&
        !stdin.writableEnded &&
        !stdin.destroyed &&
        !this.stopped.signal.aborted,
    )
  }

  write(chunk: Buffer): boolean {
    const stdin = this.child.stdin
    if (!stdin || !this.writable) {
      return false
    }
    return stdin.write(chunk)
  }

  async waitForDrain(signal?: AbortSignal): Promise<void> {
    const stdin = this.child.stdin
    if (!stdin) {
      return
    }
    await waitForStreamDrain(stdin, this.stopped.signal, signal)
  }

  async end(): Promise<void> {
    this.ending = true
    this.child.stdin?.end()
    await this.encoder.completed
  }

  abort(): Promise<void> {
    this.aborting = true
    this.stopped.abort()
    return this.encoder.abort()
  }

  markStarted(): void {
    this.encoder.markStarted()
  }

  throwIfFailed(): void {
    this.encoder.throwIfFailed()
  }
}

/** A spool file: the stream a live encoder would be given, for a later encode. */
export interface ScreencastSpool {
  readonly path: string
  readonly settings: ScreencastEncodeSettings
}

/** The file a spool is written through; `fs.WriteStream` in production. */
export type SpoolFileStream = Writable & {
  /** Bytes the file system has accepted. */
  readonly bytesWritten: number
  /** `true` until the file is open. */
  readonly pending?: boolean
}

export type OpenSpoolFile = (path: string) => SpoolFileStream

// A new file only: a spool never replaces anything already at its path.
const openSpoolFile: OpenSpoolFile = (path) =>
  createWriteStream(path, { flags: 'wx' })

// Bounds how long an abort waits for the file to close. `closed` still
// reports the real close, which a caller awaits before deleting the file.
const SPOOL_CLOSE_TIMEOUT_MS = 1_000

export interface SpoolSinkDependencies {
  readonly clock?: ClockBoundary
  readonly openFile?: OpenSpoolFile
}

/**
 * Writes the recorder's stream to a new file. The file is never deleted
 * here: once `end` or `abort` has closed it, that is the caller's decision.
 */
export class SpoolSink implements FrameSink {
  readonly kind = 'spool'
  readonly closed: Promise<void>
  readonly failed: Promise<Error>
  readonly ready: Promise<void>
  readonly spool: ScreencastSpool
  private readonly stream: SpoolFileStream
  private readonly clock: ClockBoundary
  private readonly failedState = Promise.withResolvers<Error>()
  private error: Error | undefined
  private aborting: Promise<void> | undefined
  private accepted = 0
  private readonly flushWaiters = new Set<() => void>()
  private readonly stopped = new AbortController()
  private opened = false
  private closedState = false

  constructor(
    spool: ScreencastSpool,
    dependencies: SpoolSinkDependencies = {},
  ) {
    this.spool = spool
    this.clock = dependencies.clock ?? systemClock
    this.failed = this.failedState.promise
    const stream = (dependencies.openFile ?? openSpoolFile)(spool.path)
    this.stream = stream
    const closed = Promise.withResolvers<void>()
    this.closed = closed.promise
    const ready = Promise.withResolvers<void>()
    this.ready = ready.promise
    stream.on('error', this.onError)
    // A file stream opens even when it was destroyed while opening, so this
    // also records an open that completes after an abort.
    stream.once('open', () => {
      this.opened = true
    })
    stream.once('close', () => {
      this.closedState = true
      this.stopped.abort()
      closed.resolve()
      this.onFlushed()
    })
    if (stream.pending === true) {
      stream.once('ready', () => {
        ready.resolve()
      })
    } else {
      ready.resolve()
    }
  }

  /** Bytes the file system has accepted. */
  get bytesWritten(): number {
    return this.stream.bytesWritten
  }

  /**
   * Whether this sink's exclusive open created its file. Only then is the file
   * this recording's: an open refused with `EEXIST` found someone else's.
   */
  get created(): boolean {
    return this.opened
  }

  /** Whether the file has closed, so nothing holds it open any more. */
  get isClosed(): boolean {
    return this.closedState
  }

  /**
   * Bytes `write` has taken: those the file system has written and those it
   * has not yet. This is what the spool will hold once it is flushed.
   */
  get bytesAccepted(): number {
    return this.accepted
  }

  /** Bytes accepted by `write` that the file system has not yet taken. */
  get bytesBuffered(): number {
    return this.stream.writableLength
  }

  get failure(): string | undefined {
    return this.error?.message
  }

  get writable(): boolean {
    return this.stream.writable && !this.stopped.signal.aborted
  }

  write(chunk: Buffer): boolean {
    if (!this.writable) {
      return false
    }
    this.accepted += chunk.length
    return this.stream.write(chunk, this.onFlushed)
  }

  /**
   * Resolves once the file system has taken another write, or the file has
   * closed. A caller that finds bytes still buffered waits here for them.
   */
  waitForFlush(signal?: AbortSignal): Promise<void> {
    if (!this.writable || signal?.aborted || this.bytesBuffered === 0) {
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      const done = (): void => {
        this.flushWaiters.delete(done)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      this.flushWaiters.add(done)
      signal?.addEventListener('abort', done)
    })
  }

  waitForDrain(signal?: AbortSignal): Promise<void> {
    return waitForStreamDrain(this.stream, this.stopped.signal, signal)
  }

  async end(): Promise<void> {
    if (this.stream.writable) {
      this.stream.end()
    }
    await this.closed
  }

  abort(): Promise<void> {
    this.aborting ??= this.close()
    return this.aborting
  }

  markStarted(): void {
    // A file has no startup state to leave: aborting it is the same either way.
  }

  throwIfFailed(): void {
    if (this.error) {
      throw this.error
    }
  }

  private async close(): Promise<void> {
    this.stopped.abort()
    this.onFlushed()
    this.stream.destroy()
    const expired = Promise.withResolvers<void>()
    const timer = this.clock.setTimeout(expired.resolve, SPOOL_CLOSE_TIMEOUT_MS)
    timer.unref?.()
    try {
      await Promise.race([this.closed, expired.promise])
    } finally {
      this.clock.clearTimeout(timer)
    }
  }

  // Every write is told when it has been taken, so a waiter never misses one
  // that was already in flight.
  private readonly onFlushed = (): void => {
    for (const resolve of this.flushWaiters) {
      resolve()
    }
  }

  private readonly onError = (error: Error): void => {
    // Writes refused after an abort are not a failure of the spool.
    if (this.aborting !== undefined || this.error) {
      return
    }
    this.error = new Error(
      `The frame spool could not be written: ${error.message}`,
      { cause: error },
    )
    this.failedState.resolve(this.error)
    this.stopped.abort()
    this.onFlushed()
  }
}

/** One sink of either kind, as the recorder holds it. */
export type ScreencastSink = EncoderSink | SpoolSink

const waitForStreamDrain = (
  stream: Writable,
  stopped: AbortSignal,
  signal?: AbortSignal,
): Promise<void> => {
  // A drain, error or close can precede the wait. Neither a stream nor a
  // cancellation signal replays an event a waiter missed.
  if (
    !stream.writable ||
    !stream.writableNeedDrain ||
    stopped.aborted ||
    signal?.aborted
  ) {
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    const done = (): void => {
      stream.off('drain', done)
      stream.off('finish', done)
      stream.off('close', done)
      stream.off('error', done)
      stopped.removeEventListener('abort', done)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    stream.on('drain', done)
    stream.on('finish', done)
    stream.on('close', done)
    stream.on('error', done)
    stopped.addEventListener('abort', done)
    signal?.addEventListener('abort', done)
  })
}
