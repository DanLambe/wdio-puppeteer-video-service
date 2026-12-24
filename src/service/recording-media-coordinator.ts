import type { ResolvedWdioPuppeteerVideoServiceOptions } from '../types.js'
import {
  type ClockBoundary,
  type FileSystemBoundary,
  systemClock,
} from './boundaries.js'
import { drainBoundedTaskQueue } from './bounded-task-queue.js'
import type { CaptureSession, HeldSegment } from './capture-session.js'
import type {
  ActiveSegment,
  DeferredMergeTask,
  DeferredPostProcessTask,
  DeferredTranscodeTask,
} from './constants.js'
import type { FfmpegRuntime } from './ffmpeg-runtime.js'
import { removeFileWithRetry } from './file-removal.js'
import type { ServiceLogger } from './logging.js'
import type { ManifestWorkerRecorder } from './manifest-runtime.js'
import type { MediaPipeline } from './media-pipeline.js'
import { describeError } from './normalization.js'
import * as artifactPaths from './paths.js'
import * as postProcess from './post-process.js'

export type MergeOutcome =
  | Readonly<{ kind: 'completed' | 'queued' | 'skipped' }>
  | Readonly<{ kind: 'failed'; reason: string }>

interface MediaInspection {
  readonly empty: readonly string[]
  readonly missing: readonly string[]
  readonly ok: boolean
  readonly surviving: readonly string[]
  readonly unreadable: readonly string[]
  readonly valid: readonly string[]
}

type MergeSegmentSelection =
  | Readonly<{ kind: 'none' }>
  | Readonly<{ kind: 'failed'; reason: string }>
  | Readonly<{ kind: 'ready'; segmentPaths: string[] }>

export interface RecordingMediaCoordinatorOptions {
  readonly captureSession: CaptureSession
  /** Paces retries of a locked file's removal; the system's by default. */
  readonly clock?: ClockBoundary
  readonly ffmpegRuntime: Pick<FfmpegRuntime, 'shouldTranscode'>
  readonly fileSystem: FileSystemBoundary
  readonly getManifestRecorder: () => ManifestWorkerRecorder | undefined
  readonly log: ServiceLogger
  readonly mediaPipeline: Pick<
    MediaPipeline,
    'merge' | 'reportFailure' | 'transcode'
  >
  readonly options: ResolvedWdioPuppeteerVideoServiceOptions
}

/** Owns immediate and deferred publication of captured media. */
export class RecordingMediaCoordinator {
  private readonly captureSession: CaptureSession
  private readonly clock: ClockBoundary
  private readonly ffmpegRuntime: Pick<FfmpegRuntime, 'shouldTranscode'>
  private readonly fileSystem: FileSystemBoundary
  private readonly getManifestRecorder: () => ManifestWorkerRecorder | undefined
  private readonly log: ServiceLogger
  private readonly mediaPipeline: Pick<
    MediaPipeline,
    'merge' | 'reportFailure' | 'transcode'
  >
  private readonly options: ResolvedWdioPuppeteerVideoServiceOptions
  // Where each task published its output. Collision renaming can move it off
  // the planned path, which may hold another recording.
  private readonly publishedPaths = new WeakMap<
    DeferredPostProcessTask,
    string
  >()
  // Tasks that have reported their result to the manifest.
  private readonly settledTasks = new WeakSet<DeferredPostProcessTask>()
  private readonly tasks: DeferredPostProcessTask[] = []

  constructor(options: RecordingMediaCoordinatorOptions) {
    this.captureSession = options.captureSession
    this.clock = options.clock ?? systemClock
    this.ffmpegRuntime = options.ffmpegRuntime
    this.fileSystem = options.fileSystem
    this.getManifestRecorder = options.getManifestRecorder
    this.log = options.log
    this.mediaPipeline = options.mediaPipeline
    this.options = options.options
  }

  get pendingTaskCount(): number {
    return this.tasks.length
  }

  get pendingTasks(): readonly DeferredPostProcessTask[] {
    return Object.freeze([...this.tasks])
  }

  get hasPendingTasks(): boolean {
    return this.tasks.length > 0
  }

  get shouldDefer(): boolean {
    return this.options.processing.timing === 'after-worker'
  }

  enqueue(task: DeferredPostProcessTask): void {
    this.tasks.push(task)
  }

  /**
   * Deletes every file of the recording, finalized or still held. A file
   * FFmpeg has just closed can stay locked on Windows for a moment, so a lock
   * is retried; one that outlasts the retries leaves the file, with a warning.
   */
  async deleteRecordedSegments(): Promise<void> {
    const filesToDelete = [...this.captureSession.filePaths]
    await Promise.all(
      filesToDelete.map((file) =>
        removeFileWithRetry(
          { clock: this.clock, fileSystem: this.fileSystem, log: this.log },
          file,
          'discarded recording segment',
        ),
      ),
    )
    this.dropTasksForPaths(filesToDelete)
    this.captureSession.clearRecordedPaths()
    this.captureSession.clearHeldSegments()
  }

  /**
   * Settles the segments of a kept recording that is not merged, given as
   * they were held before finalization. An unclean file is never processed.
   * A healthy segment is transcoded as at the end of a test: under
   * `after-worker`, one whose transcode a merge would have done gets a task
   * of its own, so both timings leave the same files.
   */
  keepUnmerged(held: readonly HeldSegment[]): void {
    this.dropTasksForPaths(
      held
        .filter((segment) => !segment.clean)
        .flatMap(({ segment }) => [segment.recordingPath, segment.outputPath]),
    )
    if (!this.shouldDefer || !this.options.processing.merge.enabled) {
      return
    }
    const recorded = new Set(this.captureSession.recordedPaths)
    for (const { clean, segment } of held) {
      if (clean && segment.transcode && recorded.has(segment.recordingPath)) {
        this.enqueueSegmentTranscode(segment)
      }
    }
  }

  queueDeferredMerge(): MergeOutcome {
    const currentTestSlug = this.captureSession.currentTestSlug
    const selection = this.resolveCurrentMergeSegments('deferred merge')
    if (selection.kind === 'failed') {
      return { kind: 'failed', reason: selection.reason }
    }
    if (!currentTestSlug || selection.kind === 'none') {
      return { kind: 'skipped' }
    }
    const { segmentPaths } = selection

    const mergedFormat = artifactPaths.resolveMergeFormat(
      segmentPaths,
      'deferred merge',
      (message) => {
        this.log('warn', message)
      },
    )
    if (!mergedFormat) {
      return { kind: 'skipped' }
    }

    const mergeTask = postProcess.createDeferredMergeTask({
      deleteSegments: this.options.processing.merge.deleteSegments,
      getMergedOutputPath: (format) =>
        artifactPaths.getMergedOutputPath(
          this.options.outputDir,
          currentTestSlug,
          format,
        ),
      mergedFormat,
      outputFormat: this.options.processing.format,
      segmentPaths,
      shouldTranscodeMergedOutput: this.ffmpegRuntime.shouldTranscode('mp4'),
      transcodeOptions: this.options.processing.transcode,
    })
    const manifestEntryId = this.getManifestRecorder()?.currentEntryId
    if (manifestEntryId) {
      mergeTask.manifestEntryId = manifestEntryId
    }

    this.dropTasksForPaths(segmentPaths)
    this.tasks.push(mergeTask)
    this.log(
      'debug',
      `[WdioPuppeteerVideoService] Queued deferred merge for ${segmentPaths.length} segments into ${mergeTask.mergedPath}.`,
    )
    return { kind: 'queued' }
  }

  async mergeCurrentSegments(): Promise<MergeOutcome> {
    const currentTestSlug = this.captureSession.currentTestSlug
    const selection = this.resolveCurrentMergeSegments('merge')
    if (selection.kind === 'failed') {
      return { kind: 'failed', reason: selection.reason }
    }
    if (!currentTestSlug || selection.kind === 'none') {
      return { kind: 'skipped' }
    }
    const { segmentPaths } = selection

    const mergedFormat = artifactPaths.resolveMergeFormat(
      segmentPaths,
      'merge',
      (message) => {
        this.log('warn', message)
      },
    )
    if (!mergedFormat) {
      return { kind: 'skipped' }
    }

    const inspection = await this.inspectMedia(segmentPaths)
    if (!inspection.ok) {
      this.pruneInvalidPaths(inspection)
      const reason = formatInvalidMergeMessage(
        'Merge',
        inspection,
        segmentPaths.length,
      )
      this.mediaPipeline.reportFailure(reason)
      return { kind: 'failed', reason }
    }

    const mergedPath = artifactPaths.getMergedOutputPath(
      this.options.outputDir,
      currentTestSlug,
      mergedFormat,
    )
    this.log(
      'debug',
      `[WdioPuppeteerVideoService] Attempting merge for ${segmentPaths.length} segments into ${mergedPath}`,
    )

    const publishedMergedPath = await this.mediaPipeline.merge({
      segmentPaths,
      mergedPath,
      deleteSegments: this.options.processing.merge.deleteSegments,
      writeFailureContext: 'merge',
      ffmpegOperation: 'segment merge',
    })
    if (!publishedMergedPath) {
      const afterFailure = await this.inspectMedia(segmentPaths)
      this.pruneInvalidPaths(afterFailure)
      const reason = `Merge failed, keeping ${afterFailure.surviving.length.toString()} original segment(s).`
      this.mediaPipeline.reportFailure(reason)
      return { kind: 'failed', reason }
    }

    this.captureSession.addRecordedPath(publishedMergedPath)
    if (this.options.processing.merge.deleteSegments) {
      for (const segmentPath of segmentPaths) {
        this.captureSession.deleteRecordedPath(segmentPath)
      }
    }
    return { kind: 'completed' }
  }

  private resolveCurrentMergeSegments(
    operationName: 'deferred merge' | 'merge',
  ): MergeSegmentSelection {
    const currentTestSlug = this.captureSession.currentTestSlug
    if (!currentTestSlug) {
      return { kind: 'none' }
    }

    const missingParts = this.captureSession.missingSegmentParts
    const ownedSegments = this.captureSession.retainedSegments
    if (missingParts.length > 0) {
      const label =
        operationName === 'deferred merge' ? 'Deferred merge' : 'Merge'
      const reason = `${label} skipped because expected segment part(s) ${missingParts.join(', ')} are missing, keeping ${ownedSegments.length.toString()} original segment(s).`
      this.mediaPipeline.reportFailure(reason)
      return { kind: 'failed', reason }
    }

    const segmentPaths =
      ownedSegments.length > 0
        ? ownedSegments.map((segment) => segment.path)
        : artifactPaths.collectCurrentTestSegmentPaths(
            currentTestSlug,
            this.captureSession.recordedPaths,
          )
    if (segmentPaths.length === 0) {
      return { kind: 'none' }
    }
    return { kind: 'ready', segmentPaths }
  }

  private pruneInvalidPaths(inspection: MediaInspection): void {
    for (const filePath of [...inspection.missing, ...inspection.empty]) {
      this.captureSession.deleteRecordedPath(filePath)
    }
  }

  async inspectMedia(paths: readonly string[]): Promise<MediaInspection> {
    const empty: string[] = []
    const missing: string[] = []
    const unreadable: string[] = []
    const valid: string[] = []
    const surviving: string[] = []

    const results = await Promise.all(
      paths.map(async (filePath) => {
        try {
          const stats = await this.fileSystem.stat(filePath)
          return (stats.size ?? 0) > 0
            ? { filePath, status: 'valid' as const }
            : { filePath, status: 'empty' as const }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return { filePath, status: 'missing' as const }
          }
          return { filePath, status: 'unreadable' as const }
        }
      }),
    )

    for (const result of results) {
      switch (result.status) {
        case 'valid':
          valid.push(result.filePath)
          surviving.push(result.filePath)
          break
        case 'empty':
          empty.push(result.filePath)
          break
        case 'missing':
          missing.push(result.filePath)
          break
        case 'unreadable':
          unreadable.push(result.filePath)
          surviving.push(result.filePath)
          break
      }
    }

    return {
      empty,
      missing,
      ok: empty.length === 0 && missing.length === 0 && unreadable.length === 0,
      surviving,
      unreadable,
      valid,
    }
  }

  /** Processes a stopped segment of a recording that is being kept. */
  async finalizeSegment(
    segment: ActiveSegment,
    held?: Pick<HeldSegment, 'part' | 'tab'>,
  ): Promise<undefined | 'transcoded' | 'transcode-failed'> {
    let recordedSize: number
    try {
      const stats = await this.fileSystem.stat(segment.recordingPath)
      recordedSize = stats.size ?? 0
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (held) {
          this.captureSession.markSegmentMissing(held.part)
        }
        this.mediaPipeline.reportFailure(
          `Recording file is missing: ${segment.recordingPath}`,
        )
        return
      }
      this.recordRetainedSegment(segment.recordingPath, held)
      if (held) {
        this.captureSession.markSegmentMissing(held.part)
      }
      this.mediaPipeline.reportFailure(
        `Failed to inspect recording file, preserving the original capture: ${segment.recordingPath}. ${describeError(error)}`,
      )
      return
    }

    if (recordedSize === 0) {
      if (held) {
        this.captureSession.markSegmentMissing(held.part)
      }
      this.log(
        'warn',
        `[WdioPuppeteerVideoService] Recording file is empty: ${segment.recordingPath}`,
      )
      await this.fileSystem.unlink(segment.recordingPath).catch(() => {
        // Best-effort cleanup of an empty capture.
      })
      return
    }

    if (!segment.transcode) {
      this.recordRetainedSegment(segment.outputPath, held)
      return
    }

    if (this.shouldDefer) {
      this.queueSegmentTranscode(segment, held)
      return
    }

    return this.transcodeSegment(segment, held)
  }

  async flush(): Promise<void> {
    if (!this.hasPendingTasks) {
      return
    }

    this.log(
      'info',
      `[WdioPuppeteerVideoService] Processing ${this.tasks.length} deferred post-processing task(s).`,
    )
    this.expectEntryTasks(this.tasks)
    const failures = await drainBoundedTaskQueue(
      this.tasks,
      this.options.concurrency.maxPostProcessesPerProcess,
      async (task) => {
        try {
          if (task.kind === 'merge') {
            await this.executeMerge(task)
            return
          }
          await this.executeTranscode(task)
        } catch (error) {
          await this.completeAbandonedTask(task, readInputPaths(task))
          throw error
        }
      },
    )
    for (const failure of failures) {
      this.log(
        'error',
        `[WdioPuppeteerVideoService] Deferred ${failure.task.kind} task failed:`,
        failure.error,
      )
    }

    const firstFailure = failures[0]
    if (firstFailure) {
      throw firstFailure.error
    }
  }

  async executeTranscode(task: DeferredTranscodeTask): Promise<void> {
    // A segment's output stands in for that segment alone.
    await this.transcodeDeferred(task, [task.inputPath])
  }

  private async transcodeDeferred(
    task: DeferredTranscodeTask,
    replaces: readonly string[] | undefined,
  ): Promise<void> {
    const inspection = await this.inspectMedia([task.inputPath])
    if (!inspection.ok) {
      await this.completeProcessingFailure(task, inspection, replaces)
      this.mediaPipeline.reportFailure(
        `Deferred transcode input is ${inputProblem(inspection)}: ${task.inputPath}`,
      )
      return
    }

    const transcodedPath = await this.mediaPipeline.transcode({
      deleteOriginal: task.deleteOriginal,
      ...(task.ffmpegArgs === undefined ? {} : { ffmpegArgs: task.ffmpegArgs }),
      inputPath: task.inputPath,
      onPublished: (publishedPath) => {
        this.publishedPaths.set(task, publishedPath)
      },
      outputPath: task.outputPath,
    })
    if (!transcodedPath) {
      const evidence = await this.inspectMedia([task.inputPath])
      await this.completeProcessingFailure(task, evidence, replaces)
      this.mediaPipeline.reportFailure(
        evidence.ok
          ? `Deferred transcode failed, keeping original recording: ${task.inputPath}`
          : `Deferred transcode input is ${inputProblem(evidence)}: ${task.inputPath}`,
      )
      return
    }

    await this.completeSuccessfulTranscode(task, transcodedPath, replaces)
  }

  async executeMerge(task: DeferredMergeTask): Promise<void> {
    const inspection = await this.inspectMedia(task.segmentPaths)
    if (!inspection.ok) {
      await this.completeProcessingFailure(task, inspection)
      this.mediaPipeline.reportFailure(
        formatInvalidMergeMessage(
          'Deferred merge',
          inspection,
          task.segmentPaths.length,
        ),
      )
      return
    }

    const mergedPath = await this.mediaPipeline.merge({
      segmentPaths: task.segmentPaths,
      mergedPath: task.mergedPath,
      deleteSegments: task.deleteSegments,
      writeFailureContext: 'deferred merge',
      ffmpegOperation: 'deferred segment merge',
      onPublished: (publishedPath) => {
        this.publishedPaths.set(task, publishedPath)
      },
    })
    if (!mergedPath) {
      const afterFailure = await this.inspectMedia(task.segmentPaths)
      await this.completeProcessingFailure(task, afterFailure)
      this.mediaPipeline.reportFailure(
        afterFailure.ok
          ? `Deferred merge failed, keeping ${afterFailure.surviving.length.toString()} original segment(s).`
          : formatInvalidMergeMessage(
              'Deferred merge',
              afterFailure,
              task.segmentPaths.length,
            ),
      )
      return
    }

    if (!task.transcodeToMp4) {
      await this.completeSuccessfulMerge(task, mergedPath)
      return
    }

    // The merged output replaces every segment the entry listed.
    const followUp = createFollowUpTranscodeTask(
      task,
      mergedPath,
      task.transcodeToMp4,
    )
    try {
      await this.transcodeDeferred(followUp, undefined)
    } catch (error) {
      // The merge succeeded, so the files it left stand in for every segment.
      await this.completeAbandonedTask(followUp, undefined)
      throw error
    } finally {
      if (this.settledTasks.has(followUp)) {
        this.settledTasks.add(task)
      }
    }
  }

  dropTasksForPaths(paths: readonly string[]): void {
    if (paths.length === 0 || this.tasks.length === 0) {
      return
    }

    const blockedPaths = new Set(paths)
    const filteredTasks = this.tasks.filter(
      (task) => !taskTouchesPaths(task, blockedPaths),
    )
    this.tasks.length = 0
    this.tasks.push(...filteredTasks)
  }

  private recordRetainedSegment(
    filePath: string,
    held?: Pick<HeldSegment, 'part' | 'tab'>,
  ): void {
    if (held) {
      this.captureSession.retainSegment(held, filePath)
      return
    }
    this.captureSession.addRecordedPath(filePath)
  }

  private queueSegmentTranscode(
    segment: ActiveSegment,
    held?: Pick<HeldSegment, 'part' | 'tab'>,
  ): void {
    this.recordRetainedSegment(segment.recordingPath, held)
    if (this.options.processing.merge.enabled) {
      // The merge transcodes its output instead.
      return
    }
    this.enqueueSegmentTranscode(segment)
  }

  private enqueueSegmentTranscode(segment: ActiveSegment): void {
    const task = postProcess.createDeferredTranscodeTask(
      segment.recordingPath,
      segment.outputPath,
      segment.transcodeOptions,
    )
    const manifestEntryId = this.getManifestRecorder()?.currentEntryId
    if (manifestEntryId) {
      task.manifestEntryId = manifestEntryId
    }
    this.tasks.push(task)
    this.log(
      'debug',
      `[WdioPuppeteerVideoService] Queued deferred transcode: ${segment.recordingPath} -> ${segment.outputPath}`,
    )
  }

  private async transcodeSegment(
    segment: ActiveSegment,
    held?: Pick<HeldSegment, 'part' | 'tab'>,
  ): Promise<'transcoded' | 'transcode-failed'> {
    const transcodedPath = await this.mediaPipeline.transcode({
      deleteOriginal: segment.transcodeOptions.deleteOriginal,
      ...(segment.transcodeOptions.ffmpegArgs === undefined
        ? {}
        : { ffmpegArgs: segment.transcodeOptions.ffmpegArgs }),
      inputPath: segment.recordingPath,
      outputPath: segment.outputPath,
    })
    if (transcodedPath) {
      segment.outputPath = transcodedPath
      this.recordRetainedSegment(transcodedPath, held)
      return 'transcoded'
    }

    this.log(
      'warn',
      `[WdioPuppeteerVideoService] Transcode failed, keeping original recording: ${segment.recordingPath}`,
    )
    this.recordRetainedSegment(segment.recordingPath, held)
    this.mediaPipeline.reportFailure(
      `Transcode failed, keeping original recording: ${segment.recordingPath}`,
      true,
    )
    return 'transcode-failed'
  }

  /** Each manifest entry waits for all of its deferred tasks. */
  private expectEntryTasks(tasks: readonly DeferredPostProcessTask[]): void {
    const recorder = this.getManifestRecorder()
    const counts = new Map<string, number>()
    for (const task of tasks) {
      if (task.manifestEntryId) {
        counts.set(
          task.manifestEntryId,
          (counts.get(task.manifestEntryId) ?? 0) + 1,
        )
      }
    }
    for (const [entryId, count] of counts) {
      recorder?.expectDeferredTasks(entryId, count)
    }
  }

  /**
   * A task that threw still settles its entry, as a failure. It lists the
   * files that survived: an output it published before the error replaces its
   * inputs, which may already be deleted. A file at the planned output path is
   * not evidence of publication.
   */
  private async completeAbandonedTask(
    task: DeferredPostProcessTask,
    replaces: readonly string[] | undefined,
  ): Promise<void> {
    if (!task.manifestEntryId || this.settledTasks.has(task)) {
      return
    }
    const publishedPath = this.publishedPaths.get(task)
    const published = publishedPath
      ? await this.inspectMedia([publishedPath])
      : undefined
    const evidence = published?.ok
      ? published
      : await this.inspectMedia(readInputPaths(task))
    await this.completeProcessingFailure(
      task,
      evidence,
      replaces,
      'deferred-processing-error',
    ).catch(() => undefined)
  }

  private async completeProcessingFailure(
    task: DeferredPostProcessTask,
    evidence: MediaInspection,
    replaces?: readonly string[],
    reason?: string,
  ): Promise<void> {
    this.settledTasks.add(task)
    if (!task.manifestEntryId) {
      return
    }
    const recorded = evidence.ok && evidence.valid.length > 0
    const preservedReason =
      task.kind === 'merge'
        ? 'deferred-merge-failed-segments-preserved'
        : 'deferred-transcode-failed-original-preserved'
    await this.getManifestRecorder()?.completeDeferred(task.manifestEntryId, {
      decision: recorded ? 'recorded' : 'failed',
      paths: [...evidence.surviving],
      reason: recorded
        ? (reason ?? preservedReason)
        : `deferred-${task.kind}-input-${inputProblem(evidence)}`,
      processingOutcome: 'failed',
      processingOperation: task.kind,
      ...(replaces ? { replaces } : {}),
    })
  }

  private async completeSuccessfulTranscode(
    task: DeferredTranscodeTask,
    transcodedPath: string,
    replaces: readonly string[] | undefined,
  ): Promise<void> {
    this.settledTasks.add(task)
    if (!task.manifestEntryId) {
      return
    }
    await this.getManifestRecorder()?.completeDeferred(task.manifestEntryId, {
      decision: 'recorded',
      paths: [transcodedPath],
      processingOutcome: 'completed',
      // The follow-up transcode replaces the entire merge on success.
      processingOperation: replaces ? 'transcode' : 'merge',
      ...(replaces ? { replaces } : {}),
    })
  }

  private async completeSuccessfulMerge(
    task: DeferredMergeTask,
    mergedPath: string,
  ): Promise<void> {
    this.settledTasks.add(task)
    if (!task.manifestEntryId) {
      return
    }
    await this.getManifestRecorder()?.completeDeferred(task.manifestEntryId, {
      decision: 'recorded',
      paths: [mergedPath],
      processingOutcome: 'completed',
      processingOperation: 'merge',
    })
  }
}

/**
 * A task's own inputs. They are also the entry paths its result supersedes,
 * as its completions report them.
 */
const readInputPaths = (task: DeferredPostProcessTask): string[] =>
  task.kind === 'merge' ? [...task.segmentPaths] : [task.inputPath]

const createFollowUpTranscodeTask = (
  task: DeferredMergeTask,
  mergedPath: string,
  transcode: NonNullable<DeferredMergeTask['transcodeToMp4']>,
): DeferredTranscodeTask => ({
  kind: 'transcode',
  inputPath: mergedPath,
  outputPath: transcode.outputPath,
  deleteOriginal: transcode.deleteOriginal,
  ...(transcode.ffmpegArgs === undefined
    ? {}
    : { ffmpegArgs: transcode.ffmpegArgs }),
  ...(task.manifestEntryId ? { manifestEntryId: task.manifestEntryId } : {}),
})

const inputProblem = (
  inspection: MediaInspection,
): 'missing' | 'empty' | 'unreadable' => {
  if (inspection.missing.length > 0) {
    return 'missing'
  }
  if (inspection.empty.length > 0) {
    return 'empty'
  }
  return inspection.unreadable.length > 0 ? 'unreadable' : 'missing'
}

const formatInvalidMergeMessage = (
  label: 'Deferred merge' | 'Merge',
  inspection: MediaInspection,
  expectedCount: number,
): string => {
  const problems: string[] = []
  if (inspection.missing.length > 0) {
    problems.push(`${inspection.missing.length.toString()} missing`)
  }
  if (inspection.empty.length > 0) {
    problems.push(`${inspection.empty.length.toString()} empty`)
  }
  if (inspection.unreadable.length > 0) {
    problems.push(`${inspection.unreadable.length.toString()} unreadable`)
  }
  const suffix = problems.length > 0 ? problems.join(', ') : 'invalid'
  return `${label} failed because expected segment(s) are ${suffix}, keeping ${inspection.surviving.length.toString()} of ${expectedCount.toString()} original segment(s).`
}

const taskTouchesPaths = (
  task: DeferredPostProcessTask,
  blockedPaths: ReadonlySet<string>,
): boolean => {
  if (task.kind === 'transcode') {
    return blockedPaths.has(task.inputPath) || blockedPaths.has(task.outputPath)
  }
  return (
    blockedPaths.has(task.mergedPath) ||
    task.segmentPaths.some((segmentPath) => blockedPaths.has(segmentPath)) ||
    (task.transcodeToMp4 !== undefined &&
      blockedPaths.has(task.transcodeToMp4.outputPath))
  )
}
