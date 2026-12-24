import path from 'node:path'
import type { Frameworks, Services } from '@wdio/types'
import type { Browser } from 'webdriverio'
import type {
  LogLevel,
  ResolvedWdioPuppeteerVideoServiceOptions,
  WdioPuppeteerVideoServiceOptions,
} from '../types.js'
import { buildSessionIdToken } from '../video-name-utils.js'
import type { FileSystemBoundary } from './boundaries.js'
import { CaptureSession } from './capture-session.js'
import {
  createWorkerCompositionRoot,
  type WorkerCompositionOverrides,
} from './composition.js'
import { SPOOL_DIR_NAME } from './constants.js'
import { ContextFollower } from './context-follower.js'
import { DeferredEncoder } from './deferred-encode.js'
import { FfmpegRuntime } from './ffmpeg-runtime.js'
import { isInternalOperation } from './internal-operation.js'
import {
  createLauncherRegistrationError,
  inspectLauncherWorkerContext,
  type LauncherWorkerContext,
} from './launcher-context.js'
import * as logging from './logging.js'
import {
  hasManifestWorkerContexts,
  ManifestWorkerRecorder,
  normalizeManifestFramework,
  readManifestRunContext,
  readManifestWorkerContext,
} from './manifest-runtime.js'
import { MediaPipeline } from './media-pipeline.js'
import * as normalization from './normalization.js'
import { resolveServiceConfiguration } from './options.js'
import {
  isInParallelContext,
  PARALLEL_MODE_UNSUPPORTED_REASON,
  usesParallelMode,
} from './parallel-mode.js'
import { isChromiumSession, readCapabilities } from './protocol.js'
import { PuppeteerCaptureEngine } from './puppeteer-capture-engine.js'
import { RecordingController } from './recording-controller.js'
import {
  normalizeScenarioEntity,
  normalizeScenarioOutcome,
  normalizeTestEntity,
  normalizeTestOutcome,
  type ScenarioResultOptions,
} from './recording-entity.js'
import { RecordingMediaCoordinator } from './recording-media-coordinator.js'
import type { WorkerRecordingCoordinatorPort } from './worker-recording-coordinator.js'

const validateLauncherWorkerConfiguration = (
  config: unknown,
): LauncherWorkerContext => {
  const launcherContext = inspectLauncherWorkerContext(config)
  if (launcherContext.status !== 'valid') {
    throw createLauncherRegistrationError(launcherContext.status)
  }
  if (!hasManifestWorkerContexts(config)) {
    throw createLauncherRegistrationError('malformed')
  }
  if (
    launcherContext.context.manifestContextAvailable &&
    readManifestRunContext(config)?.runId !== launcherContext.context.runId
  ) {
    throw createLauncherRegistrationError('malformed')
  }
  return launcherContext.context
}

/**
 * WebdriverIO Service to record videos using Puppeteer and FFmpeg
 */
export class WdioPuppeteerVideoWorkerRuntime
  implements Services.ServiceInstance
{
  private readonly _options: ResolvedWdioPuppeteerVideoServiceOptions
  private readonly _fileSystem: FileSystemBoundary
  private readonly _writeLog: typeof logging.writeLog
  private readonly _captureSession: CaptureSession
  private readonly _captureEngine: PuppeteerCaptureEngine
  private readonly _ffmpegRuntime: FfmpegRuntime
  private readonly _mediaCoordinator: RecordingMediaCoordinator
  private readonly _recordingController: RecordingController
  private readonly _contextFollower: ContextFollower
  private readonly _config: unknown
  private _cucumberOpts: ScenarioResultOptions | undefined
  private _followContexts = false
  private _removeRefreshHook: (() => void) | undefined
  private _isChromium = false
  private _persistentDisabledReason: string | undefined
  private _recordingDisabledReason: string | undefined
  // Set by `deleteSession`: the session's commands no longer drive recording
  // until a reload or a new worker session replaces it.
  private _sessionDeleted = false
  private _logLevel: LogLevel = 'warn'
  private readonly _hasExplicitLogLevel: boolean
  private _teardownTask: Promise<void> | undefined
  private _manifestRecorder: ManifestWorkerRecorder | undefined
  private readonly _recordingCoordinator: WorkerRecordingCoordinatorPort

  constructor(
    options: WdioPuppeteerVideoServiceOptions = {},
    _capabilities?: unknown,
    config?: unknown,
    compositionOverrides?: WorkerCompositionOverrides,
  ) {
    const launcherContext =
      config === undefined
        ? undefined
        : validateLauncherWorkerConfiguration(config)
    const directories = launcherContext?.directories
    const resolvedConfiguration = resolveServiceConfiguration(
      directories
        ? {
            ...options,
            outputDir: directories.outputDir,
            ...(directories.lockDir
              ? {
                  concurrency: {
                    ...options.concurrency,
                    lockDir: directories.lockDir,
                  },
                }
              : {}),
          }
        : options,
    )
    this._config = config
    this._hasExplicitLogLevel = resolvedConfiguration.hasExplicitLogLevel
    this._logLevel = resolvedConfiguration.logLevel
    this._options = resolvedConfiguration.options
    const composition = createWorkerCompositionRoot(compositionOverrides)
    this._fileSystem = composition.fileSystem
    this._writeLog = composition.writeLog
    this._captureSession = new CaptureSession()
    let recordingController: RecordingController | undefined
    let contextFollower: ContextFollower | undefined
    this._captureEngine = new PuppeteerCaptureEngine({
      capture: this._options.capture,
      clock: composition.clock,
      connectPuppeteer: composition.connectPuppeteer,
      fileSystem: this._fileSystem,
      getSessionToken: () => recordingController?.sessionIdToken ?? '',
      log: (level, message, details) => {
        this._log(level, message, details)
      },
      onCaptureLost: (event) => {
        recordingController?.handleCaptureLoss(event)
      },
      onConnectionFailure: (reason) => {
        this._disableRecordingForWorker(reason, false)
      },
      onProtocolChanged: (protocol) => {
        this._manifestRecorder?.updateProtocol(protocol)
      },
      session: this._captureSession,
      startScreencast: composition.startScreencast,
      uuid: composition.uuid,
    })
    const allureIntegration = composition.createAllureIntegration(
      this._options.integrations.allure,
      (level, message, details) => {
        this._log(level, message, details)
      },
    )
    const recordingSlotScheduler = composition.createRecordingSlotScheduler(
      this._options,
      (level, message, details) => {
        this._log(level, message, details)
      },
      launcherContext?.runId,
    )
    const ffmpegProcessRegistry = composition.createFfmpegProcessRegistry()
    this._ffmpegRuntime = new FfmpegRuntime({
      clock: composition.clock,
      createPostProcessSlotScheduler: () =>
        composition.createPostProcessSlotScheduler(
          this._options,
          (level, message, details) => {
            this._log(level, message, details)
          },
          launcherContext?.runId,
        ),
      log: (level, message, details) => {
        this._log(level, message, details)
      },
      onVersion: async (version) => {
        await this._manifestRecorder?.noteFfmpegVersion(version)
      },
      options: this._options,
      process: composition.process,
      processRegistry: ffmpegProcessRegistry,
      runFfmpeg: composition.runFfmpeg,
    })
    const mediaPipeline = new MediaPipeline({
      clock: composition.clock,
      failurePolicy: this._options.failurePolicy,
      fileSystem: this._fileSystem,
      log: (level, message, details) => {
        this._log(level, message, details)
      },
      outputDir: this._options.outputDir,
      process: composition.process,
      runtime: this._ffmpegRuntime,
    })
    this._mediaCoordinator = new RecordingMediaCoordinator({
      captureSession: this._captureSession,
      clock: composition.clock,
      ffmpegRuntime: this._ffmpegRuntime,
      fileSystem: this._fileSystem,
      getManifestRecorder: () => this._manifestRecorder,
      log: (level, message, details) => {
        this._log(level, message, details)
      },
      mediaPipeline,
      options: this._options,
    })
    this._recordingController = new RecordingController({
      captureEngine: this._captureEngine,
      captureSession: this._captureSession,
      ffmpegRuntime: this._ffmpegRuntime,
      getManifestRecorder: () => this._manifestRecorder,
      isSessionShuttingDown: () =>
        this._sessionDeleted || this._teardownTask !== undefined,
      log: (level, message, details) => {
        this._log(level, message, details)
      },
      maxSlugLength: resolvedConfiguration.maxSlugLength,
      media: this._mediaCoordinator,
      onContextClosed: (contextId) => {
        contextFollower?.forgetClosedContext(contextId)
      },
      options: this._options,
      recordingSlotScheduler,
      ...(launcherContext
        ? {
            spoolStorage: {
              directory: path.join(
                this._options.outputDir,
                SPOOL_DIR_NAME,
                launcherContext.runId,
              ),
              encoder: new DeferredEncoder({
                clock: composition.clock,
                concurrency: this._options.concurrency,
                ffmpeg: this._ffmpegRuntime,
                fileSystem: this._fileSystem,
                log: (level, message, details) => {
                  this._log(level, message, details)
                },
              }),
              diskSpace: composition.diskSpace,
              limits: composition.spoolLimits,
              uuid: composition.uuid,
            },
          }
        : {}),
    })
    recordingController = this._recordingController
    this._contextFollower = new ContextFollower({
      getBrowser: () => this._captureSession.browser,
      isTabClosed: (contextId) => this._captureSession.isTabClosed(contextId),
      log: (level, message, details) => {
        this._log(level, message, details)
      },
      target: this._recordingController,
    })
    contextFollower = this._contextFollower
    this._recordingCoordinator = composition.createRecordingCoordinator({
      actions: {
        finalizeMedia: (passed, keepArtifacts) =>
          this._recordingController.finalizeMedia(passed, keepArtifacts),
        finalizeMediaWithoutOutcome: () =>
          this._recordingController.finalizeWithoutOutcome(),
        getAvailability: () => ({
          available: this._canUseRecordingHooks(),
          ...(this._recordingDisabledReason
            ? { reason: this._recordingDisabledReason }
            : {}),
        }),
        getRecordedPaths: () => this._captureSession.filePaths,
        isRecordingActive: () => this._captureSession.isRecordingActive,
        resetRecording: () => this._recordingController.reset(),
        runSerialized: (task) => this._recordingController.runSerialized(task),
        startRecording: (metadata, retryCount) =>
          this._recordingController.startForMetadata(metadata, retryCount),
      },
      ...(allureIntegration ? { allure: allureIntegration } : {}),
      getLogLevel: () => this._logLevel,
      log: (level, message, details) => {
        this._log(level, message, details)
      },
      options: this._options,
    })
  }

  beforeSession(
    config: unknown,
    _capabilities: WebdriverIO.Capabilities,
    _specs: string[],
    cid: string,
  ): Promise<void> {
    // Nothing here waits, but an invalid configuration still rejects the hook.
    return new Promise((resolve) => {
      this.configureSession(config, cid)
      resolve()
    })
  }

  private configureSession(config: unknown, cid: string): void {
    validateLauncherWorkerConfiguration(config)
    this._cucumberOpts = (
      config as { cucumberOpts?: ScenarioResultOptions } | undefined
    )?.cucumberOpts
    const manifestContext = readManifestRunContext(config)
    const framework = normalizeManifestFramework(
      (config as { framework?: unknown } | undefined)?.framework,
    )
    this._manifestRecorder = manifestContext
      ? new ManifestWorkerRecorder({
          context: manifestContext,
          cid,
          framework,
          processingTiming: this._options.processing.timing,
          failurePolicy: this._options.failurePolicy,
          readDimensions: (filePath) =>
            this._ffmpegRuntime.readMediaDimensions(filePath),
          onJournalError: (operation, error) => {
            this._log(
              'warn',
              `[WdioPuppeteerVideoService] Failed to ${operation}: ${normalization.describeError(error)}.`,
            )
          },
        })
      : undefined
    const workerContext = readManifestWorkerContext(config, cid)
    if (!workerContext) {
      throw createLauncherRegistrationError('malformed')
    }
    const specFileRetryAttempt = workerContext.specFileRetryAttempt
    this._recordingCoordinator.configureSession({
      framework,
      ...(this._manifestRecorder ? { manifest: this._manifestRecorder } : {}),
      specFileRetryAttempt,
    })
    this._log(
      'debug',
      `[WdioPuppeteerVideoService] Hydrated launcher retry context for cid=${cid}: ${specFileRetryAttempt.toString()}`,
    )
  }

  async before(
    _capabilities: WebdriverIO.Capabilities,
    specs: string[],
    browser: Browser,
  ): Promise<void> {
    this._captureSession.setBrowser(browser)
    this._persistentDisabledReason = undefined
    this._recordingDisabledReason = undefined
    this._sessionDeleted = false
    this._recordingCoordinator.beginWorker(specs)

    if (!this._hasExplicitLogLevel) {
      const inheritedLogLevel = logging.resolveWdioLogLevel(browser)
      this._logLevel = logging.normalizeLogLevel(inheritedLogLevel)
    }

    this._recordingController.setSessionId(browser.sessionId)
    const caps = readCapabilities(browser.capabilities)
    this._isChromium = isChromiumSession(browser.capabilities)
    this._captureEngine.resetConnection()
    const browserVersion = caps.browserVersion
    const browserName = caps.browserName
    this._manifestRecorder?.configureSession({
      sessionId: browser.sessionId,
      ...(typeof browserName === 'string' ? { browserName } : {}),
      ...(typeof browserVersion === 'string' ? { browserVersion } : {}),
      protocol: this._captureSession.protocol,
    })

    // Multiremote capabilities never look like one Chromium session, so check
    // it first: the Chromium warning alone would leave recording enabled.
    if (browser.isMultiRemote) {
      this._disableRecordingForWorker(
        'multiremote sessions are not supported; configure recording for a single-browser WDIO worker',
      )
      return
    }
    if (!this._isChromium) {
      this._log(
        'warn',
        '[WdioPuppeteerVideoService] Video recording is only supported on Chromium-based browsers.',
      )
      return
    }
    if (usesParallelMode(this._config, browser)) {
      this._disableRecordingForWorker(PARALLEL_MODE_UNSUPPORTED_REASON)
      return
    }
    this._ffmpegRuntime.resetForSession()

    await this._fileSystem.mkdir(this._options.outputDir).catch((error) => {
      this._log(
        'warn',
        `[WdioPuppeteerVideoService] Failed to create output directory (${this._options.outputDir}): ${normalization.describeError(error)}`,
      )
      this._disableRecordingForWorker('output directory is unavailable')
    })
    if (this._recordingDisabledReason !== undefined) {
      return
    }
    this._configureContextFollowing(browser)
    // Wait here, outside every test's timeout, for a just-launched browser to
    // render, and look for FFmpeg meanwhile so the first recording finds it
    // ready.
    await Promise.all([
      this._captureEngine.warmUp().catch((error: unknown) => {
        this._log(
          'debug',
          `[WdioPuppeteerVideoService] Browser warm-up skipped: ${normalization.describeError(error)}`,
        )
      }),
      this._prepareFfmpeg(),
    ])
  }

  /**
   * Missing FFmpeg is reported once by the runtime, and each recording start
   * then finds it unavailable; nothing else changes here.
   */
  private async _prepareFfmpeg(): Promise<void> {
    await this._ffmpegRuntime.ensureReady().catch((error: unknown) => {
      this._log(
        'warn',
        `[WdioPuppeteerVideoService] FFmpeg readiness check failed: ${normalization.describeError(error)}`,
      )
    })
  }

  async beforeTest(test: Frameworks.Test, context: unknown): Promise<void> {
    this._rejectParallelContext()
    await this._recordingCoordinator.beginEntity(
      normalizeTestEntity(
        test,
        context,
        this._recordingCoordinator.framework,
        this._options.artifacts.naming.style,
      ),
    )
  }

  async afterTest(
    test: Frameworks.Test,
    _context: unknown,
    result: Frameworks.TestResult,
  ): Promise<void> {
    await this._recordingCoordinator.endEntity(
      normalizeTestOutcome(test, result),
    )
  }

  async beforeScenario(
    world: Frameworks.World,
    context: unknown,
  ): Promise<void> {
    this._rejectParallelContext()
    await this._recordingCoordinator.beginEntity(
      normalizeScenarioEntity(
        world,
        context,
        this._options.artifacts.naming.style,
      ),
    )
  }

  async afterScenario(
    world: Frameworks.World,
    result: Frameworks.PickleResult,
  ): Promise<void> {
    await this._recordingCoordinator.endEntity(
      normalizeScenarioOutcome(
        result,
        world?.result?.status,
        this._cucumberOpts,
      ),
    )
  }

  async after(): Promise<void> {
    await this._teardownRecording('after')
  }

  async afterSession(): Promise<void> {
    let failure: { error: unknown } | undefined
    try {
      await this._teardownRecording('afterSession')
    } catch (error) {
      failure = { error }
    }
    try {
      await this._manifestRecorder?.flush()
    } catch (error) {
      failure ??= { error }
    } finally {
      this._configureContextFollowing(undefined)
      this._captureSession.clearBrowser()
      this._isChromium = false
    }
    if (failure) {
      throw failure.error
    }
  }

  async onReload(oldSessionId: string, newSessionId: string): Promise<void> {
    try {
      await this._teardownRecording('onReload')
    } finally {
      this._rebindReloadedSession(oldSessionId, newSessionId)
    }
  }

  private _rebindReloadedSession(
    oldSessionId: string,
    newSessionId: string,
  ): void {
    this._sessionDeleted = false
    this._ffmpegRuntime.resumeAfterTeardown()
    this._captureEngine.resetConnection()
    this._recordingController.setSessionId(newSessionId)
    // Preserve worker-level restrictions (multiremote, parallel mode,
    // unavailable outputDir) while clearing any per-session connection failure.
    this._recordingDisabledReason = this._persistentDisabledReason
    const reloadedBrowser = this._captureSession.browser
    if (reloadedBrowser) {
      // A reloaded session may differ from the old one, for example by being
      // started with different capabilities; check eligibility again.
      if (reloadedBrowser.isMultiRemote) {
        this._disableRecordingForWorker(
          'multiremote sessions are not supported; configure recording for a single-browser WDIO worker',
        )
      }
      this._isChromium = isChromiumSession(reloadedBrowser.capabilities)
      if (usesParallelMode(this._config, reloadedBrowser)) {
        this._disableRecordingForWorker(PARALLEL_MODE_UNSUPPORTED_REASON)
      }
    }
    this._configureContextFollowing(reloadedBrowser)
    const { browserName, browserVersion } = readCapabilities(
      reloadedBrowser?.capabilities,
    )
    this._manifestRecorder?.configureSession({
      sessionId: newSessionId,
      ...(typeof browserName === 'string' ? { browserName } : {}),
      ...(typeof browserVersion === 'string' ? { browserVersion } : {}),
      protocol: this._captureSession.protocol,
    })
    this._log(
      'debug',
      `[WdioPuppeteerVideoService] Reset recording lifecycle for session reload ${buildSessionIdToken(oldSessionId)} -> ${this._recordingController.sessionIdToken}.`,
    )
  }

  private async _teardownRecording(
    source: 'after' | 'afterSession' | 'onReload',
  ): Promise<void> {
    if (this._teardownTask) {
      await this._teardownTask
      return
    }

    const task = this._performRecordingTeardown(source)
    this._teardownTask = task
    try {
      await task
    } finally {
      if (this._teardownTask === task) {
        this._teardownTask = undefined
      }
    }
  }

  private async _performRecordingTeardown(
    source: 'after' | 'afterSession' | 'onReload',
  ): Promise<void> {
    await this._ffmpegRuntime.terminateAll()
    try {
      await this._recordingController.runSerialized(async () => {
        this._ffmpegRuntime.resumeAfterTeardown()
        try {
          if (this._captureSession.isRecordingActive) {
            // Only the worker's end leaves a spec recording with its outcome.
            // A reload interrupts the test in flight, whose result is not
            // known yet, so its recording is kept as a test-scoped one is.
            if (
              source !== 'onReload' &&
              this._recordingCoordinator.isSpecScope &&
              this._captureSession.currentTestSlug
            ) {
              await this._recordingCoordinator.finalizeSpecRecording()
            } else {
              // Its entry lists the kept media; a result that arrives after a
              // reload is added to that entry.
              await this._recordingCoordinator.finalizeInterruptedRecording()
            }
          }

          await this._mediaCoordinator.flush()
        } finally {
          if (this._recordingController.ownsResources) {
            await this._recordingController.reset()
          }
          // A reload continues the same spec, so what the worker has counted,
          // such as each Cucumber scenario's runs for retries, stays.
          if (source !== 'onReload') {
            this._recordingCoordinator.resetWorkerState()
          }
          this._log(
            'trace',
            `[WdioPuppeteerVideoService] Recording teardown completed from ${source}.`,
          )
        }
      })
    } finally {
      try {
        await this._ffmpegRuntime.terminateAll()
      } finally {
        await this._ffmpegRuntime.releaseHeldPostProcessSlots()
      }
    }
  }

  async beforeCommand(
    commandName: string,
    args: readonly unknown[] = [],
  ): Promise<void> {
    if (commandName === 'deleteSession') {
      // `browser.reloadSession()` sets the new session up with commands of its
      // own before onReload ends this recording; they must not move it.
      this._sessionDeleted = true
    }
    if (!this._canRouteCommand()) {
      return
    }
    if (
      commandName === 'closeWindow' ||
      commandName === 'browsingContextClose'
    ) {
      await this._recordingController.beginIntentionalClose(commandName, args)
    }
    if (this._followContexts) {
      await this._contextFollower.beforeCommand(commandName, args)
      return
    }
    await this._recordingController.beforeWindowCommand(commandName)
  }

  async afterCommand(
    commandName: string,
    args: readonly unknown[] = [],
    result?: unknown,
    error?: unknown,
  ): Promise<void> {
    if (
      commandName === 'closeWindow' ||
      commandName === 'browsingContextClose'
    ) {
      this._recordingController.finishIntentionalClose(commandName, args, error)
    }
    if (!this._canRouteCommand()) {
      return
    }
    if (this._followContexts) {
      await this._contextFollower.afterCommand(commandName, args, result, error)
      return
    }
    // A rejected switch did not select a destination. Closing is different:
    // beforeCommand stopped capture, so even a failed close needs a restart.
    if (error !== undefined && error !== null) {
      if (commandName === 'closeWindow') {
        await this._recordingController.afterWindowCommand(
          commandName,
          'close-failed',
        )
      }
      return
    }
    await this._recordingController.afterWindowCommand(commandName)
  }

  /**
   * The configuration check covers the documented options; this catches a
   * test or scenario that runs in a parallel-mode context regardless.
   */
  private _rejectParallelContext(): void {
    if (isInParallelContext(this._captureSession.browser)) {
      this._disableRecordingForWorker(PARALLEL_MODE_UNSUPPORTED_REASON)
    }
  }

  /**
   * A WebDriver BiDi test can drive a tab it holds without switching to it,
   * so recording follows the commands' browsing contexts. Classic sessions
   * keep following WDIO's window commands.
   */
  private _configureContextFollowing(browser: Browser | undefined): void {
    this._removeRefreshHook?.()
    this._removeRefreshHook = undefined
    this._contextFollower.reset()
    this._followContexts = false
    if (
      browser?.isBidi !== true ||
      this._options.recording.windowChanges !== 'segment' ||
      !this._canUseRecordingHooks()
    ) {
      return
    }
    this._followContexts = true
    // WDIO binds service hooks to the service, hiding the command receiver.
    // A plain hook sees the browser for root refresh and the held context for
    // tab.refresh(). The latter already sends a targeted browsingContextReload.
    const hooks = browser.options?.beforeCommand
    if (!Array.isArray(hooks)) {
      return
    }
    const followRoot = () => {
      if (this._canRouteCommand()) {
        return this._contextFollower.followCurrentWindow()
      }
    }
    function beforeRefresh(this: unknown, name: string) {
      if (name === 'refresh' && this === browser) {
        return followRoot()
      }
    }
    hooks.push(beforeRefresh)
    this._removeRefreshHook = () => {
      const index = hooks.indexOf(beforeRefresh)
      if (index >= 0) {
        hooks.splice(index, 1)
      }
    }
  }

  private _log(level: LogLevel, message: string, details?: unknown): void {
    this._writeLog(this._logLevel, level, message, details)
  }

  private _canRouteCommand(): boolean {
    return (
      !isInternalOperation() &&
      !this._sessionDeleted &&
      this._canUseRecordingHooks()
    )
  }

  private _canUseRecordingHooks(): boolean {
    return (
      this._isChromium &&
      !!this._captureSession.browser &&
      this._recordingDisabledReason === undefined
    )
  }

  private _disableRecordingForWorker(reason: string, persistent = true): void {
    if (persistent) {
      this._persistentDisabledReason ??= reason
    }
    if (this._recordingDisabledReason !== undefined) {
      return
    }
    this._recordingDisabledReason = reason
    this._log(
      'warn',
      `[WdioPuppeteerVideoService] Recording disabled for this worker: ${reason}.`,
    )
  }
}
