import type { FailurePolicy } from '../types.js'
import { publishAtomicArtifact } from './artifact-integrity.js'
import {
  type ClockBoundary,
  type FileSystemBoundary,
  type ProcessBoundary,
  systemClock,
} from './boundaries.js'
import type { MergeExecutionOptions } from './constants.js'
import {
  type FileRemovalDependencies,
  removeFileWithRetry,
} from './file-removal.js'
import type { ServiceLogger } from './logging.js'
import {
  buildH264TranscodeArgs,
  buildMediaValidationArgs,
  mergeSegmentPathsToOutput,
  type RunMediaProcess,
} from './post-process.js'

export interface MediaPipelineRuntime {
  /** How the detected FFmpeg keeps frame timestamps when transcoding. */
  readonly timestampPassthroughArgs: readonly string[]
  run: RunMediaProcess
  withPostProcessSlot<T>(
    operation: string,
    task: () => Promise<T>,
  ): Promise<T | undefined>
}

export interface MediaPipelineOptions {
  readonly clock?: ClockBoundary
  readonly failurePolicy: FailurePolicy
  readonly fileSystem: FileSystemBoundary
  readonly log: ServiceLogger
  readonly outputDir: string
  readonly process: ProcessBoundary
  readonly runtime: MediaPipelineRuntime
}

export interface TranscodeRequest {
  readonly deleteOriginal: boolean
  readonly ffmpegArgs?: readonly string[]
  readonly inputPath: string
  /** Runs once the output is published, even if a later step throws. */
  readonly onPublished?: (outputPath: string) => void
  readonly outputPath: string
}

export class MediaPipeline {
  private readonly failurePolicy: FailurePolicy
  private readonly removal: FileRemovalDependencies
  private readonly log: ServiceLogger
  private readonly outputDir: string
  private readonly process: ProcessBoundary
  private readonly runtime: MediaPipelineRuntime

  constructor(options: MediaPipelineOptions) {
    this.failurePolicy = options.failurePolicy
    this.removal = {
      clock: options.clock ?? systemClock,
      fileSystem: options.fileSystem,
      log: options.log,
    }
    this.log = options.log
    this.outputDir = options.outputDir
    this.process = options.process
    this.runtime = options.runtime
  }

  async transcode(options: TranscodeRequest): Promise<string | undefined> {
    const publishedPath = await this.runtime.withPostProcessSlot(
      'transcode',
      () =>
        publishAtomicArtifact({
          clock: this.removal.clock,
          desiredPath: options.outputPath,
          ...(options.onPublished === undefined
            ? {}
            : { onPublished: options.onPublished }),
          process: this.process,
          produce: (temporaryPath) =>
            this.runtime.run(
              buildH264TranscodeArgs(
                options.inputPath,
                temporaryPath,
                options.ffmpegArgs === undefined
                  ? undefined
                  : [...options.ffmpegArgs],
                this.runtime.timestampPassthroughArgs,
              ),
              'transcode',
            ),
          validate: (temporaryPath) =>
            this.runtime.run(
              buildMediaValidationArgs(temporaryPath),
              'transcode validation',
              { errorOnly: true },
            ),
          warn: (message) => {
            this.log('warn', message)
          },
        }),
    )
    if (!publishedPath) {
      return undefined
    }

    if (options.deleteOriginal && options.inputPath !== publishedPath) {
      await removeFileWithRetry(
        this.removal,
        options.inputPath,
        'transcode source',
      )
    }
    return publishedPath
  }

  async merge(options: MergeExecutionOptions): Promise<string | undefined> {
    return this.runtime.withPostProcessSlot(options.ffmpegOperation, () =>
      mergeSegmentPathsToOutput({
        ...options,
        outputDir: this.outputDir,
        process: this.process,
        removal: this.removal,
        runFfmpeg: this.runtime.run.bind(this.runtime),
        warn: (message) => {
          this.log('warn', message)
        },
      }),
    )
  }

  reportFailure(message: string, alreadyLogged = false): void {
    if (!alreadyLogged) {
      this.log('warn', `[WdioPuppeteerVideoService] ${message}`)
    }
    if (this.failurePolicy === 'error') {
      throw new Error(`[WdioPuppeteerVideoService] ${message}`)
    }
  }
}
