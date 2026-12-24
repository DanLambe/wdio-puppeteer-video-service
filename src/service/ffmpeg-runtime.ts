import type {
  OutputFormat,
  ResolvedWdioPuppeteerVideoServiceOptions,
} from '../types.js'
import {
  type ClockBoundary,
  type ProcessBoundary,
  systemClock,
} from './boundaries.js'
import {
  getFfmpegCandidates,
  probeDirectMp4Support,
  resolveFfmpeg,
} from './ffmpeg.js'
import type {
  FfmpegProcessRegistry,
  RunFfmpegOptions,
} from './ffmpeg-runner.js'
import type { ServiceLogger } from './logging.js'
import {
  buildMediaMetadataArgs,
  type MediaDimensions,
  parseMediaDimensions,
} from './media-metadata.js'
import { resolveTimestampPassthroughArgs } from './post-process.js'
import type { PostProcessSlotScheduler } from './recording-slots.js'

export type FfmpegRunner = (
  options: RunFfmpegOptions,
  processRegistry: FfmpegProcessRegistry,
) => Promise<boolean>

type FfmpegRuntimeOptions = Pick<
  ResolvedWdioPuppeteerVideoServiceOptions,
  'concurrency' | 'processing'
>

/** Bounds how long, and while what, work waits for a post-processing slot. */
export interface PostProcessAdmission {
  /** Aborted when the work is no longer wanted. */
  readonly signal: AbortSignal
  /** The longest wait for a slot, in milliseconds. */
  readonly waitMs: number
}

export interface FfmpegRuntimeDependencies {
  readonly clock?: ClockBoundary
  readonly options: FfmpegRuntimeOptions
  readonly process: ProcessBoundary
  readonly processRegistry: FfmpegProcessRegistry
  readonly createPostProcessSlotScheduler: () => PostProcessSlotScheduler
  readonly runFfmpeg: FfmpegRunner
  readonly log: ServiceLogger
  readonly onVersion?: (version: string) => Promise<void> | void
  readonly getCandidates?: typeof getFfmpegCandidates
  readonly resolveFfmpeg?: typeof resolveFfmpeg
  readonly probeDirectMp4?: typeof probeDirectMp4Support
}

export class FfmpegRuntime {
  private readonly clock: ClockBoundary
  private readonly options: FfmpegRuntimeOptions
  private readonly process: ProcessBoundary
  private readonly processRegistry: FfmpegProcessRegistry
  private readonly activePostProcessSlotSchedulers =
    new Set<PostProcessSlotScheduler>()
  private readonly createPostProcessSlotScheduler: () => PostProcessSlotScheduler
  private readonly runFfmpegProcess: FfmpegRunner
  private readonly log: ServiceLogger
  private readonly onVersion:
    | ((version: string) => Promise<void> | void)
    | undefined
  private readonly getCandidates: typeof getFfmpegCandidates
  private readonly resolveFfmpeg: typeof resolveFfmpeg
  private readonly probeDirectMp4: typeof probeDirectMp4Support
  /** Undefined until discovery and all setup for this session finish. */
  private available: boolean | undefined
  private resolvedPath: string | undefined
  private candidates: string[] = []
  private initializationTask: Promise<boolean> | undefined
  private generation = 0
  private warnedAboutMp4AutoFallback = false
  private warnedAboutMissingFfmpeg = false
  private warnedAboutUnavailableMetadata = false
  private forceMp4Transcode = false
  private acceptingWork = true
  private version: string | undefined

  constructor(dependencies: FfmpegRuntimeDependencies) {
    this.clock = dependencies.clock ?? systemClock
    this.options = dependencies.options
    this.process = dependencies.process
    this.processRegistry = dependencies.processRegistry
    this.createPostProcessSlotScheduler =
      dependencies.createPostProcessSlotScheduler
    this.runFfmpegProcess = dependencies.runFfmpeg
    this.log = dependencies.log
    this.onVersion = dependencies.onVersion
    this.getCandidates = dependencies.getCandidates ?? getFfmpegCandidates
    this.resolveFfmpeg = dependencies.resolveFfmpeg ?? resolveFfmpeg
    this.probeDirectMp4 = dependencies.probeDirectMp4 ?? probeDirectMp4Support
  }

  resetForSession(): void {
    this.acceptingWork = true
    this.available = undefined
    this.resolvedPath = undefined
    this.candidates = []
    this.initializationTask = undefined
    this.generation += 1
    this.forceMp4Transcode = false
    this.warnedAboutUnavailableMetadata = false
    this.version = undefined
  }

  get timestampPassthroughArgs(): readonly string[] {
    return resolveTimestampPassthroughArgs(this.version)
  }

  async ensureReady(): Promise<boolean> {
    if (!this.acceptingWork) {
      return false
    }
    if (this.available !== undefined) {
      return this.available
    }

    const generation = this.generation
    this.initializationTask ??= this.initialize(generation).finally(() => {
      if (generation === this.generation) {
        this.initializationTask = undefined
      }
    })
    return this.initializationTask
  }

  resolvePath(): string {
    const configuredPath = this.options.processing.ffmpeg.path?.trim()
    const environmentPath = this.process.environment('FFMPEG_PATH')?.trim()
    return this.resolvedPath || configuredPath || environmentPath || 'ffmpeg'
  }

  shouldTranscode(outputFormat: OutputFormat): boolean {
    if (outputFormat !== 'mp4') {
      return false
    }
    if (this.options.processing.transcode.enabled) {
      return true
    }

    const mode = this.options.processing.mp4Mode
    return mode === 'transcode' || (mode === 'auto' && this.forceMp4Transcode)
  }

  async run(
    args: string[],
    operation: string,
    overrides: Partial<
      Pick<
        RunFfmpegOptions,
        | 'errorOnly'
        | 'markUnavailable'
        | 'onResult'
        | 'onStderr'
        | 'signal'
        | 'timeoutMs'
        | 'warnMissing'
      >
    > = {},
  ): Promise<boolean> {
    if (!this.acceptingWork) {
      return false
    }
    const generation = this.generation
    return this.runFfmpegProcess(
      {
        args,
        available: this.available === true,
        ffmpegPath: this.resolvePath(),
        log: this.log,
        markUnavailable: () => {
          if (generation === this.generation) {
            this.available = false
          }
        },
        operation,
        timeoutMs: this.options.processing.ffmpeg.timeoutMs,
        warnMissing: (reason) => {
          this.warnMissingFfmpeg(reason)
        },
        ...overrides,
      },
      this.processRegistry,
    )
  }

  async readMediaDimensions(
    inputPath: string,
  ): Promise<MediaDimensions | undefined> {
    try {
      if (!(await this.ensureReady())) {
        this.warnUnavailableMetadata()
        return undefined
      }
      return await this.withPostProcessSlot('metadata probe', async () => {
        let dimensions: MediaDimensions | undefined
        const configuredTimeout = this.options.processing.ffmpeg.timeoutMs
        const success = await this.run(
          buildMediaMetadataArgs(inputPath),
          'metadata probe',
          {
            // Optional inspection failures must not disable later media processing.
            markUnavailable: () => undefined,
            // The runner reports spawn details; installation guidance is not appropriate here.
            warnMissing: () => undefined,
            timeoutMs:
              configuredTimeout > 0
                ? Math.min(configuredTimeout, 5_000)
                : 5_000,
            onStderr: (output) => {
              dimensions = parseMediaDimensions(output)
            },
          },
        )
        if (!success || !dimensions) {
          this.log(
            'warn',
            `[WdioPuppeteerVideoService] Video dimensions unavailable for ${inputPath}; preserving media and omitting optional manifest dimensions.`,
          )
          return undefined
        }
        return dimensions
      })
    } catch (error) {
      this.log(
        'warn',
        `[WdioPuppeteerVideoService] Failed to read video dimensions for ${inputPath}; preserving media.`,
        error,
      )
      return undefined
    }
  }

  /** Whether new FFmpeg work may start; teardown stops accepting it. */
  get isAcceptingWork(): boolean {
    return this.acceptingWork
  }

  /**
   * Runs a task while holding a post-processing slot, or resolves
   * `undefined` without running it. With an admission, waiting for the slot
   * is bounded and cancellable: a slot granted after the wait ended, or after
   * the signal aborted, is released without running the task.
   */
  async withPostProcessSlot<T>(
    operation: string,
    task: () => Promise<T>,
    admission?: PostProcessAdmission,
  ): Promise<T | undefined> {
    if (!this.acceptingWork || admission?.signal.aborted) {
      return undefined
    }
    const slotScheduler = this.createPostProcessSlotScheduler()
    const acquire = (signal?: AbortSignal): Promise<boolean | undefined> =>
      slotScheduler
        .acquire(signal ? { signal } : {})
        .catch((error: unknown) => {
          this.log(
            'warn',
            `[WdioPuppeteerVideoService] Failed to acquire post-processing capacity for ${operation}:`,
            error,
          )
          return undefined
        })
    const acquired = admission
      ? await this.admit(slotScheduler, acquire, admission, operation)
      : await acquire()
    if (acquired === undefined) {
      // Let the media coordinator preserve sources and record the failed outcome
      // before applying failurePolicy, just as it does for FFmpeg failures.
      return undefined
    }
    if (!acquired) {
      const { postProcessStartMode, postProcessStartTimeoutMs } =
        this.options.concurrency
      const timing =
        postProcessStartMode === 'fast-fail'
          ? ` within ${postProcessStartTimeoutMs.toString()}ms`
          : ''
      this.log(
        'warn',
        `[WdioPuppeteerVideoService] Unable to start ${operation}${timing} because post-processing capacity is exhausted.`,
      )
      return undefined
    }
    this.activePostProcessSlotSchedulers.add(slotScheduler)

    try {
      if (!this.acceptingWork || admission?.signal.aborted) {
        return undefined
      }
      return await task()
    } finally {
      await this.releasePostProcessSlot(slotScheduler)
    }
  }

  /**
   * Waits for a slot until the admission's wait ends or its signal aborts,
   * then cancels the scheduler's own wait, so it stops polling. A grant that
   * arrives after that anyway is released, unused, when it arrives.
   */
  private async admit(
    slotScheduler: PostProcessSlotScheduler,
    acquire: (signal: AbortSignal) => Promise<boolean | undefined>,
    admission: PostProcessAdmission,
    operation: string,
  ): Promise<boolean | undefined> {
    const stopWaiting = new AbortController()
    const acquiring = acquire(stopWaiting.signal)
    const ended = Promise.withResolvers<'aborted' | 'expired'>()
    const onAbort = (): void => {
      ended.resolve('aborted')
    }
    admission.signal.addEventListener('abort', onAbort, { once: true })
    const timer = this.clock.setTimeout(() => {
      ended.resolve('expired')
    }, admission.waitMs)
    timer.unref?.()
    try {
      const outcome = await Promise.race([acquiring, ended.promise])
      if (outcome !== 'aborted' && outcome !== 'expired') {
        return outcome
      }
      stopWaiting.abort()
      void acquiring
        .then(async (granted) => {
          if (granted) {
            await slotScheduler.release()
          }
        })
        .catch((error: unknown) => {
          this.log(
            'warn',
            `[WdioPuppeteerVideoService] Failed to release late post-processing capacity for ${operation}:`,
            error,
          )
        })
      if (outcome === 'expired') {
        this.log(
          'warn',
          `[WdioPuppeteerVideoService] Unable to start ${operation} within ${admission.waitMs.toString()}ms because post-processing capacity is exhausted.`,
        )
      }
      return undefined
    } finally {
      this.clock.clearTimeout(timer)
      admission.signal.removeEventListener('abort', onAbort)
    }
  }

  async terminateAll(): Promise<void> {
    this.acceptingWork = false
    this.generation += 1
    this.initializationTask = undefined
    await this.processRegistry.terminateAll()
  }

  resumeAfterTeardown(): void {
    this.acceptingWork = true
  }

  async releaseHeldPostProcessSlots(): Promise<void> {
    await Promise.all(
      [...this.activePostProcessSlotSchedulers].map(async (slotScheduler) => {
        await this.releasePostProcessSlot(slotScheduler)
      }),
    )
  }

  private async releasePostProcessSlot(
    slotScheduler: PostProcessSlotScheduler,
  ): Promise<void> {
    if (!this.activePostProcessSlotSchedulers.delete(slotScheduler)) {
      return
    }
    await slotScheduler.release()
  }

  private warnUnavailableMetadata(): void {
    if (this.warnedAboutUnavailableMetadata) {
      return
    }
    this.warnedAboutUnavailableMetadata = true
    this.log(
      'warn',
      '[WdioPuppeteerVideoService] Skipping retained-video metadata because the FFmpeg runtime is unavailable; preserving media and omitting optional manifest dimensions.',
    )
  }

  private async initialize(generation: number): Promise<boolean> {
    this.candidates = this.getCandidates(
      this.options.processing.ffmpeg.path?.trim(),
      this.process.environment('FFMPEG_PATH')?.trim(),
    )
    // One `-version` spawn per candidate tried gives both the path and the
    // version.
    const resolved = await this.resolveFfmpeg(this.candidates)
    if (generation !== this.generation) {
      return false
    }
    if (!resolved) {
      this.warnMissingFfmpeg('Video recording is disabled for this worker.')
      this.available = false
      return false
    }

    this.log(
      'info',
      `[WdioPuppeteerVideoService] Using ffmpeg binary: ${resolved.path}`,
    )
    if (resolved.version) {
      await this.onVersion?.(resolved.version)
    }
    if (generation !== this.generation) {
      return false
    }
    const transcode = await this.configureMp4RecordingMode(
      resolved.path,
      generation,
    )
    if (generation !== this.generation) {
      return false
    }
    this.resolvedPath = resolved.path
    this.version = resolved.version
    this.forceMp4Transcode = transcode
    this.available = true
    return true
  }

  private async configureMp4RecordingMode(
    executablePath: string,
    generation: number,
  ): Promise<boolean> {
    const processing = this.options.processing
    if (processing.format !== 'mp4' || processing.transcode.enabled) {
      return false
    }

    const mode = processing.mp4Mode
    if (mode === 'transcode') {
      this.log(
        'info',
        '[WdioPuppeteerVideoService] MP4 strategy is set to transcode mode.',
      )
      return true
    }

    const supportsDirectMp4 =
      (await this.withPostProcessSlot('direct MP4 capability probe', () =>
        this.probeDirectMp4(executablePath, {
          onProbeFailure: (details) => {
            this.log(
              'debug',
              `[WdioPuppeteerVideoService] Direct MP4 probe failed: ${details}`,
            )
          },
        }),
      )) ?? false
    if (generation !== this.generation) {
      return false
    }
    if (supportsDirectMp4) {
      this.log(
        'info',
        '[WdioPuppeteerVideoService] Detected ffmpeg support for direct MP4 recording.',
      )
      return false
    }

    if (mode === 'direct') {
      this.log(
        'warn',
        "[WdioPuppeteerVideoService] MP4 strategy is `direct`, but detected ffmpeg may not support Puppeteer direct MP4 mode. Consider using `processing.mp4Mode: 'transcode'` or `processing.mp4Mode: 'auto'`.",
      )
      return false
    }

    if (this.warnedAboutMp4AutoFallback) {
      return true
    }
    this.warnedAboutMp4AutoFallback = true
    this.log(
      'warn',
      "[WdioPuppeteerVideoService] Direct MP4 compatibility probe failed. Falling back to MP4 transcode mode (`processing.mp4Mode: 'auto'`).",
    )
    return true
  }

  private warnMissingFfmpeg(reason: string): void {
    if (this.warnedAboutMissingFfmpeg) {
      return
    }
    this.warnedAboutMissingFfmpeg = true
    const configuredPath = this.options.processing.ffmpeg.path
      ? `Configured processing.ffmpeg.path: ${this.options.processing.ffmpeg.path}.`
      : 'No processing.ffmpeg.path was provided.'
    const candidateList =
      this.candidates.length > 0
        ? ` Checked candidates: ${this.candidates.join(', ')}.`
        : ''
    this.log(
      'warn',
      `[WdioPuppeteerVideoService] FFmpeg is required but unavailable. ${configuredPath}${candidateList} Install FFmpeg and make it available on PATH, set \`processing.ffmpeg.path\`, or install \`ffmpeg-static\` in your project. ${reason}`,
    )
  }
}
