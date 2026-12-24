import path from 'node:path'
import type { Page, Browser as PuppeteerBrowser } from 'puppeteer-core'
import type { Browser } from 'webdriverio'
import type { OutputFormat, ResolvedCaptureOptions } from '../types.js'
import { reserveArtifactPath } from './artifact-integrity.js'
import type { ClockBoundary, FileSystemBoundary } from './boundaries.js'
import {
  BROWSER_RENDER_TIMEOUT_MS,
  primeScreencastFrames,
  type StartScreencastOptions,
  waitForBrowserToRender,
} from './capture.js'
import type { CaptureSession, SegmentTabReason } from './capture-session.js'
import {
  ACTIVE_PAGE_POLL_MS,
  ACTIVE_PAGE_TIMEOUT_MS,
  type ActiveSegment,
  RECORDER_STOP_TIMEOUT_MS,
  type ResolvedTranscodeOptions,
  SEGMENT_SWITCH_DELAY_MS,
  WINDOW_SEGMENT_COMMANDS,
} from './constants.js'
import { isFfmpegCloseUnconfirmed } from './ffmpeg-outcome.js'
import { removeFileWithRetry } from './file-removal.js'
import type { ScreencastSpool } from './frame-sink.js'
import {
  arePlainDirectories,
  checkRecordingDirectory,
} from './global-slot-directory.js'
import { runInternal } from './internal-operation.js'
import type { ServiceLogger } from './logging.js'
import { describeError } from './normalization.js'
import {
  beforeDeadline,
  findActivePage,
  findPageByTargetId,
  PAGE_MARKER_PROPERTY,
} from './page-lookup.js'
import {
  classifySessionProtocol,
  describePuppeteerConnectionFailure,
  type ProtocolBrowser,
  type SessionProtocol,
} from './protocol.js'
import type { ScreencastRecorder } from './screencast-recorder.js'
import type { SpoolBudget } from './spool-budget.js'
import type { PromotionPlan } from './spool-promotion.js'

export interface CaptureSegmentOutput {
  readonly outputFormat: OutputFormat
  readonly outputPath: string
  readonly recordingFormat: OutputFormat
  readonly recordingPath: string
  readonly transcodeEnabled: boolean
}

/** Which tab a segment records, and why it starts there. */
export interface CaptureTarget {
  /** A WebDriver BiDi browsing context; omitted, WDIO's current window. */
  readonly contextId?: string
  readonly reason?: SegmentTabReason
}

export interface CaptureStartOptions {
  /**
   * The segment's output. A live segment's is reserved; a spooled segment's is
   * only planned, and reserved when it is encoded.
   */
  readonly createOutput: () => Promise<CaptureSegmentOutput>
  readonly ffmpegPath: string
  /**
   * Spool the stream to this new file instead of encoding it now. Its
   * directory is created; a start that fails removes the file.
   */
  readonly spoolPath?: string
  /** The recording's spool budget, for a spooled segment. */
  readonly budget?: SpoolBudget
  readonly target?: CaptureTarget
  readonly transcodeOptions: ResolvedTranscodeOptions
}

export interface CaptureStartResult {
  readonly started: boolean
}

export interface CaptureStopResult {
  /** How long the segment was captured, in seconds of wall-clock time. */
  readonly capturedSeconds: number
  /**
   * Why capture was incomplete, when the recorder knows. Reported for a
   * discarded segment too: retention does not make a failed capture healthy.
   */
  readonly incompleteReason?: string
  readonly segment: ActiveSegment | undefined
  /** A spooled segment's frames, sealed and still to be encoded. */
  readonly spool?: ScreencastSpool
  /**
   * Whether the segment was captured whole: its encoder finished the file, or
   * its spool holds every frame.
   */
  readonly streamOk: boolean
}

/** A capture a reset stopped without deciding what happens to its frames. */
export interface CaptureResetResult {
  /** A stopped spooled capture, whose spool the caller now owns. */
  readonly spooled?: {
    /** The segment's planned, unreserved file. */
    readonly plannedPath: string
    readonly spool: ScreencastSpool
  }
}

export type ClassicCloseReason = 'tab-closed' | 'close-failed'

export interface CaptureWindowOperations {
  runSerialized(task: () => Promise<void>): Promise<void>
  startRecording(reason: SegmentTabReason, handle: string): Promise<void>
  stopRecording(): Promise<void>
}

/**
 * Reports an unexpected loss of the currently attached capture (page close,
 * CDP session detach, or Puppeteer browser disconnect), bound to the capture
 * generation so stale events from replaced captures are ignored.
 */
export interface CaptureLossEvent {
  readonly captureGeneration: number
  readonly contextId: string | undefined
  readonly isBrowserDisconnected: () => boolean
  readonly isPageClosed: () => boolean
  readonly isSessionDetached: () => boolean
}

export interface PuppeteerCaptureEngineOptions {
  readonly capture: ResolvedCaptureOptions
  readonly clock: ClockBoundary
  readonly connectPuppeteer: (
    browser: ProtocolBrowser,
    timeoutMs: number,
  ) => Promise<PuppeteerBrowser>
  readonly fileSystem: FileSystemBoundary
  readonly getSessionToken: () => string
  readonly log: ServiceLogger
  readonly onCaptureLost?: (event: CaptureLossEvent) => void
  readonly onConnectionFailure: (reason: string) => void
  readonly onProtocolChanged: (protocol: SessionProtocol) => void
  /**
   * Reserves a promoted segment's output, as a live segment's is reserved at
   * its start; `reserveArtifactPath` by default.
   */
  readonly reserveOutput?: (plannedPath: string) => Promise<string>
  readonly session: CaptureSession
  readonly startScreencast: (
    page: Page,
    options: StartScreencastOptions,
  ) => Promise<ScreencastRecorder>
  readonly uuid: () => string
}

export class PuppeteerCaptureEngine {
  private readonly capture: ResolvedCaptureOptions
  private readonly clock: ClockBoundary
  private readonly connectPuppeteer: PuppeteerCaptureEngineOptions['connectPuppeteer']
  private readonly fileSystem: FileSystemBoundary
  private readonly getSessionToken: () => string
  private readonly log: ServiceLogger
  private readonly onCaptureLost:
    | ((event: CaptureLossEvent) => void)
    | undefined
  private readonly onConnectionFailure: (reason: string) => void
  private readonly onProtocolChanged: (protocol: SessionProtocol) => void
  private readonly reserveOutput: (plannedPath: string) => Promise<string>
  private activePage: Page | undefined
  private captureGeneration = 0
  private captureLostWallAt: number | undefined
  private captureStartedAt: number | undefined
  private markerCounter = 0
  private readonly session: CaptureSession
  private readonly startScreencast: PuppeteerCaptureEngineOptions['startScreencast']
  private stopObservingCapture: (() => void) | undefined
  private readonly uuid: () => string

  constructor(options: PuppeteerCaptureEngineOptions) {
    this.capture = options.capture
    this.clock = options.clock
    this.connectPuppeteer = options.connectPuppeteer
    this.fileSystem = options.fileSystem
    this.getSessionToken = options.getSessionToken
    this.log = options.log
    this.onCaptureLost = options.onCaptureLost
    this.onConnectionFailure = options.onConnectionFailure
    this.onProtocolChanged = options.onProtocolChanged
    this.reserveOutput = options.reserveOutput ?? reserveArtifactPath
    this.session = options.session
    this.startScreencast = options.startScreencast
    this.uuid = options.uuid
  }

  async preparePage(
    target: CaptureTarget = {},
  ): Promise<
    | { readonly page: Page; readonly windowHandle: string | undefined }
    | undefined
  > {
    const browser = this.session.browser
    if (!browser) {
      return undefined
    }
    const puppeteerBrowser = await this.getPuppeteerBrowser(browser)
    if (!puppeteerBrowser) {
      return undefined
    }
    const windowHandle =
      target.contextId ??
      (await browser.getWindowHandle().catch(() => undefined))
    const page = await this.findPage(browser, puppeteerBrowser, windowHandle)
    if (!page) {
      this.log(
        'warn',
        '[WdioPuppeteerVideoService] Could not find puppeteer page match. Recording skipped.',
      )
      return undefined
    }

    // Chrome does not paint a tab that is not in front, headless or not, so
    // the recorded tab is brought forward as WebDriver's switchToWindow does.
    await page.bringToFront().catch(() => undefined)
    return { page, windowHandle }
  }

  /** Whether the page of the attached capture has closed underneath it. */
  get isRecordedPageClosed(): boolean {
    return this.activePage?.isClosed() ?? false
  }

  /** Monotonic generation of the current capture attachment/detachment. */
  get currentCaptureGeneration(): number {
    return this.captureGeneration
  }

  private async findPage(
    browser: Browser,
    puppeteerBrowser: PuppeteerBrowser,
    windowHandle: string | undefined,
  ): Promise<Page | undefined> {
    if (!browser.isBidi) {
      return this.findSessionPage(browser, puppeteerBrowser)
    }
    if (!windowHandle) {
      return undefined
    }
    // A BiDi window handle is its top-level browsing context, whose id
    // Chromium shares with the CDP target.
    const page = await findPageByTargetId(puppeteerBrowser, windowHandle, {
      clock: this.clock,
    })
    if (page) {
      return page
    }
    this.log(
      'debug',
      `[WdioPuppeteerVideoService] No page has the target id of browsing context ${windowHandle}; finding it by a marker instead.`,
    )
    // After a rejected switch WDIO's root execute can target a stale context.
    // Mark only the handle we resolved, including on the first capture.
    return this.findContextPage(browser, puppeteerBrowser, windowHandle)
  }

  private async findContextPage(
    browser: Browser,
    puppeteerBrowser: PuppeteerBrowser,
    contextId: string,
  ): Promise<Page | undefined> {
    const markerId = this.nextPageMarkerId()
    const setMarker = async (value: string | null): Promise<void> => {
      await browser.scriptCallFunction({
        functionDeclaration: `(property, id, value) => {
          if (value === null) {
            if (Reflect.get(globalThis, property) === id) {
              Reflect.deleteProperty(globalThis, property)
            }
            return
          }
          Object.defineProperty(globalThis, property, {
            configurable: true,
            enumerable: false,
            value,
            writable: false,
          })
        }`,
        target: { context: contextId },
        awaitPromise: false,
        arguments: [
          { type: 'string', value: PAGE_MARKER_PROPERTY },
          { type: 'string', value: markerId },
          value === null ? { type: 'null' } : { type: 'string', value },
        ],
      })
    }
    // Marking and the search share one deadline. The marker is removed once
    // it is set and the search is over, however late the browser sets it, and
    // the removal never holds up the command waiting for this page.
    const deadline = this.clock.now() + ACTIVE_PAGE_TIMEOUT_MS
    const marking = setMarker(markerId)
    const searched = Promise.withResolvers<void>()
    void Promise.allSettled([marking, searched.promise])
      .then(async ([marked]) => {
        if (marked.status === 'fulfilled') {
          await setMarker(null)
        }
      })
      .catch(() => undefined)
    try {
      const marked = await beforeDeadline(
        marking.then(() => true),
        this.clock,
        deadline,
      )
      if (!marked) {
        this.log(
          'debug',
          '[WdioPuppeteerVideoService] Marking the browsing context to record timed out.',
        )
        return undefined
      }
      return await findActivePage(puppeteerBrowser, markerId, {
        clock: this.clock,
        timeoutMs: deadline - this.clock.now(),
      })
    } catch (error) {
      this.log(
        'debug',
        `[WdioPuppeteerVideoService] Could not mark the browsing context to record: ${describeError(error)}`,
      )
      return undefined
    } finally {
      searched.resolve()
    }
  }

  /**
   * Waits, before any test runs, for a browser that has just launched to
   * render, so its first recording does not start before anything is drawn.
   * Best effort: a connection or page lookup failure is left for the first
   * recording to report, as it would be without this wait.
   */
  async warmUp(): Promise<void> {
    const browser = this.session.browser
    if (!browser) {
      return
    }
    const puppeteerBrowser = await this.getPuppeteerBrowser(browser, false)
    if (!puppeteerBrowser) {
      return
    }
    const page = await runInternal(async () =>
      this.findPage(
        browser,
        puppeteerBrowser,
        browser.isBidi ? await this.currentWindowHandle() : undefined,
      ),
    )
    if (!page) {
      return
    }
    await page.bringToFront().catch(() => undefined)
    const rendered = await waitForBrowserToRender(page, this.clock)
    if (rendered === 'timed-out') {
      this.log(
        'warn',
        `[WdioPuppeteerVideoService] Timed out waiting ${String(BROWSER_RENDER_TIMEOUT_MS / 1_000)}s for browser render readiness. First recordings may be empty.`,
      )
    } else if (rendered === 'failed') {
      // A page that closed or a protocol error is not a rendering delay, and
      // the first recording reports it. Leave a trace of the unconfirmed paint.
      this.log(
        'debug',
        '[WdioPuppeteerVideoService] Browser render readiness could not be confirmed: the paint request failed.',
      )
    }
  }

  private async findSessionPage(
    browser: Browser,
    puppeteerBrowser: PuppeteerBrowser,
  ): Promise<Page | undefined> {
    const markerId = this.nextPageMarkerId()
    await this.markPageContext(browser, markerId)
    return findActivePage(puppeteerBrowser, markerId, {
      clock: this.clock,
    }).finally(async () => {
      await this.removePageMarker(browser, markerId)
    })
  }

  private async markPageContext(
    browser: Browser,
    markerId: string,
  ): Promise<void> {
    const mark = async (): Promise<void> => {
      await browser.execute(
        (property: string, id: string) => {
          Object.defineProperty(globalThis, property, {
            configurable: true,
            enumerable: false,
            value: id,
            writable: false,
          })
        },
        PAGE_MARKER_PROPERTY,
        markerId,
      )
    }

    try {
      await mark()
    } catch (error) {
      if (
        !/Cannot find context with specified id|Execution context was destroyed/iu.test(
          describeError(error),
        )
      ) {
        throw error
      }
      // WDIO's automatic tab switch can overlap the next navigation. Retry only
      // the marker in its replacement context, once, before allocating media.
      await this.clock.delay(ACTIVE_PAGE_POLL_MS)
      await mark()
    }
  }

  async startCapture(
    options: CaptureStartOptions,
  ): Promise<CaptureStartResult> {
    let pendingRecorder: ScreencastRecorder | undefined
    let pendingRecordingPath: string | undefined
    try {
      const activePage = await this.preparePage(options.target)
      if (!activePage) {
        return { started: false }
      }

      const { page, windowHandle } = activePage
      const output = await options.createOutput()
      const { spoolPath } = options
      // A failed start removes only a file this start owns. A live output was
      // reserved for it. A spooled segment's output is only planned and may
      // be someone else's, and its spool is this start's only once the
      // recorder whose exclusive open created it exists; before that, the
      // recorder's own startup removes a spool it created.
      if (spoolPath === undefined) {
        pendingRecordingPath = output.recordingPath
      } else {
        const spoolDir = path.dirname(spoolPath)
        await arePlainDirectories(
          [path.dirname(output.recordingPath), spoolDir],
          (unsafe) =>
            `[WdioPuppeteerVideoService] Refusing to spool frames in ${unsafe}`,
        )
        await this.fileSystem.mkdir(spoolDir)
      }
      // FFmpeg reads a name that starts with `-` as an option, and one with a
      // colon as a protocol. An absolute path is neither.
      const target =
        spoolPath === undefined
          ? { outputPath: path.resolve(output.recordingPath) }
          : {
              ...(options.budget ? { budget: options.budget } : {}),
              onSpoolCleanupFailure: (message: string) => {
                this.log('warn', message)
              },
              promotion: this.createPromotionPlan(
                options.ffmpegPath,
                output.recordingPath,
              ),
              spoolPath: path.resolve(spoolPath),
            }
      const recorder = await this.startScreencast(page, {
        capture: this.capture,
        clock: this.clock,
        ffmpegPath: options.ffmpegPath,
        format: output.recordingFormat,
        ...target,
        onViewportRestoreError: (error) => {
          this.log(
            'warn',
            `[WdioPuppeteerVideoService] Failed to restore the browser viewport after capture initialization: ${describeError(error)}`,
          )
        },
      })
      pendingRecorder = recorder
      const recorderOutput = recorder.output
      if (recorderOutput.kind === 'spool') {
        pendingRecordingPath = recorderOutput.spool.path
      }
      if (
        this.capture.framePriming &&
        !(await primeScreencastFrames(page, this.clock, recorder))
      ) {
        this.log(
          'debug',
          '[WdioPuppeteerVideoService] Screencast delivered fewer than two frames after frame priming; the recording may show only its first frame.',
        )
      }

      this.session.attachCapture({
        page,
        recorder,
        segment: createActiveSegment(output, options.transcodeOptions),
        windowHandle,
        ...(options.target?.reason ? { reason: options.target.reason } : {}),
      })
      this.activePage = page
      this.captureStartedAt = this.clock.now()
      this.captureLostWallAt = undefined
      this.captureGeneration += 1
      const puppeteerBrowser = this.session.puppeteerBrowser
      if (puppeteerBrowser) {
        this.observeAttachedCapture({
          contextId: windowHandle,
          generation: this.captureGeneration,
          page,
          puppeteerBrowser,
          recorder,
        })
      }
      pendingRecorder = undefined
      pendingRecordingPath = undefined
      return { started: true }
    } catch (error) {
      if (pendingRecordingPath && isFfmpegCloseUnconfirmed(error)) {
        this.log(
          'warn',
          `[WdioPuppeteerVideoService] FFmpeg did not confirm close after startup failed. Preserved ${pendingRecordingPath}.`,
        )
      } else {
        await this.cleanupPartialCapture(pendingRecorder, pendingRecordingPath)
      }
      throw error
    }
  }

  // What a promotion needs from the layer that owns files: it reserves the
  // segment's planned output like a live start, and removes what it made.
  private createPromotionPlan(
    ffmpegPath: string,
    plannedPath: string,
  ): PromotionPlan {
    return {
      ffmpegPath,
      plannedPath,
      remove: async (filePath, description) => {
        await removeFileWithRetry(
          { clock: this.clock, fileSystem: this.fileSystem, log: this.log },
          filePath,
          description,
        )
      },
      reserveOutput: async (planned) => {
        await checkRecordingDirectory(planned)
        return this.reserveOutput(planned)
      },
      warn: (message) => {
        this.log('warn', message)
      },
    }
  }

  // A promoted segment is live in every respect, at the path its promotion
  // reserved: that may differ from the planned one by a collision suffix.
  private adoptPromotedOutput(
    recorder: ScreencastRecorder,
    segment: ActiveSegment,
  ): void {
    const { output } = recorder
    if (output.kind !== 'encoded' || output.outputPath === undefined) {
      return
    }
    segment.recordingPath = output.outputPath
    segment.outputPath = segment.transcode
      ? replaceFileExtension(output.outputPath, segment.outputFormat)
      : output.outputPath
  }

  async stopCapture(
    options: Readonly<{ discard?: boolean }> = {},
  ): Promise<CaptureStopResult> {
    this.captureGeneration += 1
    this.detachCaptureObservers()
    const { recorder, segment } = this.session.detachCapture()
    const capturedSeconds = this.endCaptureClock()
    if (!recorder) {
      return { capturedSeconds, segment: undefined, streamOk: false }
    }
    this.adoptPromotedOutput(recorder, segment)
    // Read first: a spool has no encoder, and so no encoder result to check.
    const { output } = recorder
    const spool = output.kind === 'spool' ? output.spool : undefined
    // Even a timed-out stop or discard can return while the child still owns
    // its output. Never give such a path to retention, processing or reporting.
    let recorderStopped = false
    if (options.discard) {
      // Retention already decided this recording is not being kept. Skip
      // draining and flushing the remaining queue just to delete it.
      await recorder.abort()
    } else {
      recorderStopped = await this.stopRecorder(recorder)
    }
    this.logQueueStats(recorder)
    const uncertain = !spool && recorder.ffmpegResult.closeUnconfirmed
    if (uncertain) {
      return {
        capturedSeconds,
        incompleteReason: `${uncertain.message} Preserved ${segment.recordingPath}.`,
        segment: undefined,
        streamOk: false,
      }
    }
    if (options.discard) {
      await this.removeRecordingFile(spool?.path ?? segment.recordingPath)
      // Read after the abort, which reports an encoder exit that preceded it.
      const incompleteReason = recorder.incompleteReason
      return {
        capturedSeconds,
        ...(incompleteReason ? { incompleteReason } : {}),
        segment: undefined,
        streamOk: true,
      }
    }
    // A stop that missed its deadline was already reported and aborted, which
    // leaves what the encoder had written; only a completed stop has an
    // encoder result of its own to check.
    const streamOk = recorderStopped && this.checkRecorderResult(recorder)
    if (!streamOk) {
      this.markSegmentAsUnclean(segment)
    }
    const incompleteReason = recorder.incompleteReason
    return {
      capturedSeconds,
      ...(incompleteReason ? { incompleteReason } : {}),
      segment,
      ...(spool ? { spool } : {}),
      streamOk,
    }
  }

  /**
   * Stops any attached capture and resets the recording. A live segment's
   * file is removed; a spool is stopped and handed back, since its recording's
   * outcome is not known here.
   */
  async resetRecording(): Promise<CaptureResetResult> {
    this.captureGeneration += 1
    this.detachCaptureObservers()
    const { recorder, segment } = this.session.detachCapture()
    this.endCaptureClock()
    if (recorder) {
      this.adoptPromotedOutput(recorder, segment)
    }
    const output = recorder?.output
    if (recorder && output?.kind === 'spool') {
      await this.stopRecorder(recorder)
      this.session.resetRecording()
      return {
        spooled: { plannedPath: segment.recordingPath, spool: output.spool },
      }
    }
    await this.cleanupPartialCapture(recorder, segment?.recordingPath)
    this.session.resetRecording()
    return {}
  }

  private observeAttachedCapture(params: {
    readonly contextId: string | undefined
    readonly generation: number
    readonly page: Page
    readonly puppeteerBrowser: PuppeteerBrowser
    readonly recorder: ScreencastRecorder
  }): void {
    this.detachCaptureObservers()
    const { contextId, generation, page, puppeteerBrowser, recorder } = params
    let disposed = false
    let browserDisconnected = puppeteerBrowser.connected === false
    let pageClosed = page.isClosed?.() ?? false
    let sessionDetached = false
    let notified = false

    const event: CaptureLossEvent = {
      captureGeneration: generation,
      contextId,
      isBrowserDisconnected: () =>
        browserDisconnected || puppeteerBrowser.connected === false,
      isPageClosed: () => pageClosed || (page.isClosed?.() ?? false),
      isSessionDetached: () => sessionDetached,
    }

    const notifyLoss = (): void => {
      if (disposed || generation !== this.captureGeneration) {
        return
      }
      recorder.markCaptureLost?.()
      this.captureLostWallAt ??= this.clock.now()
      if (notified) {
        return
      }
      notified = true
      this.onCaptureLost?.(event)
    }

    const onPageClose = (): void => {
      pageClosed = true
      notifyLoss()
    }
    const onBrowserDisconnected = (): void => {
      browserDisconnected = true
      notifyLoss()
    }
    const onSessionDetached = (): void => {
      sessionDetached = true
      notifyLoss()
    }

    page.on?.('close', onPageClose)
    puppeteerBrowser.on?.('disconnected', onBrowserDisconnected)
    const stopSessionWatch = recorder.observeSessionDetach?.(onSessionDetached)

    this.stopObservingCapture = () => {
      disposed = true
      page.off?.('close', onPageClose)
      puppeteerBrowser.off?.('disconnected', onBrowserDisconnected)
      stopSessionWatch?.()
    }

    if (pageClosed || browserDisconnected) {
      this.clock.queueMicrotask(notifyLoss)
    }
  }

  private detachCaptureObservers(): void {
    const stop = this.stopObservingCapture
    this.stopObservingCapture = undefined
    stop?.()
  }

  private endCaptureClock(): number {
    const startedAt = this.captureStartedAt
    const endedAt = this.captureLostWallAt ?? this.clock.now()
    this.activePage = undefined
    this.captureStartedAt = undefined
    this.captureLostWallAt = undefined
    return startedAt === undefined
      ? 0
      : Math.max(0, endedAt - startedAt) / 1_000
  }

  resetConnection(
    options: Readonly<{ preserveProtocol?: boolean }> = {},
  ): void {
    this.session.invalidateConnection()
    if (!options.preserveProtocol) {
      this.onProtocolChanged('unsupported')
    }
  }

  async beforeWindowCommand(
    commandName: string,
    operations: CaptureWindowOperations,
  ): Promise<void> {
    if (commandName !== 'closeWindow') {
      return
    }
    await operations.runSerialized(operations.stopRecording)
  }

  async afterWindowCommand(
    commandName: string,
    operations: CaptureWindowOperations,
    closeReason: ClassicCloseReason = 'tab-closed',
  ): Promise<void> {
    if (!WINDOW_SEGMENT_COMMANDS.has(commandName)) {
      return
    }
    await operations.runSerialized(async () => {
      const browser = this.session.browser
      if (!browser) {
        return
      }
      if (commandName === 'closeWindow') {
        await this.startAfterWindowClose(browser, operations, closeReason)
        return
      }
      await this.switchWindowSegment(browser, operations)
    })
  }

  private async getPuppeteerBrowser(
    browser: Browser,
    reportFailure = true,
  ): Promise<PuppeteerBrowser | undefined> {
    const current = this.session.puppeteerBrowser
    if (current && current.connected !== false) {
      return current
    }
    try {
      const puppeteerBrowser = await this.connectPuppeteer(
        browser,
        this.capture.connectionTimeoutMs,
      )
      const protocol = classifySessionProtocol(
        browser.capabilities,
        true,
        browser.isBidi,
      )
      this.session.setConnection(puppeteerBrowser, protocol)
      this.onProtocolChanged(protocol)
      this.log(
        'info',
        `[WdioPuppeteerVideoService] Session protocol classified as ${protocol}: WDIO controls the browser through ${protocol === 'bidi+cdp' ? 'WebDriver BiDi' : 'classic WebDriver'}, while Puppeteer capture attaches through CDP.`,
      )
      return puppeteerBrowser
    } catch (error) {
      this.resetConnection()
      if (reportFailure) {
        this.onConnectionFailure(
          describePuppeteerConnectionFailure(browser, error),
        )
      }
      return undefined
    }
  }

  // FFmpeg owns the segment file, so it is removed only once the encoder has
  // closed: the stop or abort awaited before the removal.
  private async cleanupPartialCapture(
    recorder: ScreencastRecorder | undefined,
    recordingPath: string | undefined,
  ): Promise<void> {
    if (recorder) {
      // The media is removed below: no frame on its way is worth waiting for.
      await this.stopRecorder(recorder, { tailFrame: false })
      // A promotion that finished before the start failed wrote elsewhere.
      const { output } = recorder
      if (output.kind === 'encoded') {
        const uncertain = recorder.ffmpegResult.closeUnconfirmed
        if (uncertain) {
          this.log(
            'warn',
            `[WdioPuppeteerVideoService] ${uncertain.message} Preserved ${output.outputPath ?? recordingPath}.`,
          )
          return
        }
        if (output.outputPath !== undefined) {
          await this.removeRecordingFile(output.outputPath)
        }
      }
    }
    if (recordingPath) {
      await this.removeRecordingFile(recordingPath)
    }
  }

  private async removeRecordingFile(filePath: string): Promise<void> {
    await removeFileWithRetry(
      { clock: this.clock, fileSystem: this.fileSystem, log: this.log },
      filePath,
      'unused recording file',
    )
  }

  /** Deletes the spool of a stopped segment that is not being kept. */
  async discardSpool(spool: ScreencastSpool): Promise<void> {
    await this.removeRecordingFile(spool.path)
  }

  private async stopRecorder(
    recorder: ScreencastRecorder,
    options: Readonly<{ tailFrame?: boolean }> = {},
  ): Promise<boolean> {
    const { promise: timeoutTask, reject: rejectTimeout } =
      Promise.withResolvers<never>()
    const timeout = this.clock.setTimeout(() => {
      rejectTimeout(
        new Error(
          `Recorder stop timed out after ${RECORDER_STOP_TIMEOUT_MS.toString()}ms`,
        ),
      )
    }, RECORDER_STOP_TIMEOUT_MS)
    timeout.unref()
    try {
      await Promise.race([recorder.stop(options), timeoutTask])
      return true
    } catch (error) {
      // An expected deadline, not a crash: a stack trace only adds noise.
      this.log(
        'warn',
        `[WdioPuppeteerVideoService] Error stopping recorder: ${describeError(error)}`,
      )
      await recorder.abort()
      return false
    } finally {
      this.clock.clearTimeout(timeout)
    }
  }

  private logQueueStats(recorder: ScreencastRecorder): void {
    const stats = recorder.queueStats
    this.log(
      'debug',
      `[WdioPuppeteerVideoService] Encoder queue high-water: ${stats.highWaterBlocks.toString()} frames, ${(stats.highWaterBytes / (1024 * 1024)).toFixed(1)} MiB, ${stats.highWaterLagSeconds.toFixed(2)}s behind capture.`,
    )
  }

  // A file that finished writing is not a complete recording if the encoder
  // failed: keep its bytes as an unclean segment instead of transcoding them.
  // A spool has had no encoder yet; its encode is checked when it runs.
  private checkRecorderResult(recorder: ScreencastRecorder): boolean {
    if (recorder.incompleteReason) {
      // Frames already accepted were still encoded, so the segment is kept as
      // unclean media rather than processed as a complete recording. The
      // stop result carries the reason into the segment's one warning.
      return false
    }
    if (recorder.frameCount === 0) {
      this.log(
        'warn',
        '[WdioPuppeteerVideoService] The screencast delivered no frames before recording stopped, so the recording is empty.',
      )
      return false
    }
    if (recorder.output.kind === 'spool') {
      return true
    }
    const { code, diagnostic, signal, stderrError } = recorder.ffmpegResult
    if (code === 0 && signal === null && !stderrError && !diagnostic.trim()) {
      return true
    }
    const exit = signal
      ? `was terminated by ${signal}`
      : code === 0
        ? 'reported an error'
        : `exited with code ${String(code)}`
    const details = diagnostic ? `: ${diagnostic}` : '.'
    this.log(
      'warn',
      `[WdioPuppeteerVideoService] FFmpeg ${exit} while recording${details}`,
    )
    return false
  }

  private markSegmentAsUnclean(segment: ActiveSegment): void {
    segment.transcode = false
    segment.outputPath = segment.recordingPath
    segment.outputFormat = segment.recordingFormat
  }

  private async removePageMarker(
    browser: Browser,
    markerId: string,
  ): Promise<void> {
    await browser
      .execute(
        (property: string, id: string) => {
          if (Reflect.get(globalThis, property) === id) {
            Reflect.deleteProperty(globalThis, property)
          }
        },
        PAGE_MARKER_PROPERTY,
        markerId,
      )
      .catch(() => undefined)
  }

  private nextPageMarkerId(): string {
    this.markerCounter += 1
    const sessionToken = this.getSessionToken() || 'pending'
    return `wdio-video-${sessionToken}-${this.markerCounter.toString(36)}-${this.uuid()}`
  }

  private async startAfterWindowClose(
    browser: Browser,
    operations: CaptureWindowOperations,
    reason: ClassicCloseReason,
  ): Promise<void> {
    // WDIO may already have switched and resumed capture while closing a tab.
    if (this.session.hasCapture) {
      return
    }
    this.session.setWindowHandle(undefined)
    // A surviving tab can close or change while WebDriver settles the switch.
    await this.clock.delay(SEGMENT_SWITCH_DELAY_MS)
    const handle = await browser.getWindowHandle().catch(() => undefined)
    const handles = await browser.getWindowHandles().catch((): string[] => [])
    if (handle && handles.includes(handle)) {
      await operations.startRecording(reason, handle)
    }
  }

  private async switchWindowSegment(
    browser: Browser,
    operations: CaptureWindowOperations,
  ): Promise<void> {
    const handle = await browser.getWindowHandle().catch(() => undefined)
    if (
      !handle ||
      (this.session.currentWindowHandle === handle && this.session.hasCapture)
    ) {
      return
    }
    await operations.stopRecording()
    await operations.startRecording('switch-to-window', handle)
  }

  /** WDIO's current window, which in a BiDi session is its context id. */
  async currentWindowHandle(): Promise<string | undefined> {
    const browser = this.session.browser
    if (!browser || typeof browser.getWindowHandle !== 'function') {
      return undefined
    }
    return browser.getWindowHandle().catch(() => undefined)
  }

  /** Open window handles reported by WDIO, or `undefined` if unavailable. */
  async listOpenWindowHandles(): Promise<readonly string[] | undefined> {
    const browser = this.session.browser
    if (!browser || typeof browser.getWindowHandles !== 'function') {
      return undefined
    }
    return browser.getWindowHandles().catch(() => undefined)
  }

  /** Bounded pause allowing a closing tab's handle list or close event to settle. */
  async waitForDetachConfirmation(): Promise<void> {
    await this.clock.delay(50)
  }
}

const replaceFileExtension = (
  filePath: string,
  format: OutputFormat,
): string => {
  const parsed = path.parse(filePath)
  return path.join(parsed.dir, `${parsed.name}.${format}`)
}

const createActiveSegment = (
  output: CaptureSegmentOutput,
  transcodeOptions: ResolvedTranscodeOptions,
): ActiveSegment => ({
  outputFormat: output.outputFormat,
  outputPath: output.outputPath,
  recordingFormat: output.recordingFormat,
  recordingPath: output.recordingPath,
  transcode: output.transcodeEnabled,
  transcodeOptions,
})
