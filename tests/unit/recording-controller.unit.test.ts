import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Browser } from 'webdriverio'
import { nodeFileSystem, systemClock } from '../../src/service/boundaries.js'
import { CaptureSession } from '../../src/service/capture-session.js'
import type { ActiveSegment } from '../../src/service/constants.js'
import type { ServiceLogger } from '../../src/service/logging.js'
import type { MediaPipeline } from '../../src/service/media-pipeline.js'
import { resolveServiceConfiguration } from '../../src/service/options.js'
import { PuppeteerCaptureEngine } from '../../src/service/puppeteer-capture-engine.js'
import {
  RecordingController,
  type RecordingControllerOptions,
} from '../../src/service/recording-controller.js'
import { RecordingMediaCoordinator } from '../../src/service/recording-media-coordinator.js'
import {
  createInProcessRecordingSlotState,
  RecordingSlotScheduler,
} from '../../src/service/recording-slots.js'
import type { ScreencastRecorder } from '../../src/service/screencast-recorder.js'
import {
  type RecordingAllurePort,
  WorkerRecordingCoordinator,
} from '../../src/service/worker-recording-coordinator.js'
import type { WdioPuppeteerVideoServiceOptions } from '../../src/types.js'
import type { SlugMetadata } from '../../src/video-name-utils.js'

const METADATA: SlugMetadata = {
  fileToken: 'checkout_spec',
  hashInput: 'checkout|adds-item|2',
  retryToken: '_retry2',
  testNameToken: 'Adds an item!',
}

type LogCall = Readonly<{
  details: unknown
  level: Parameters<ServiceLogger>[0]
  message: string
}>

interface ControllerHarness {
  readonly acquireSlot: ReturnType<
    typeof vi.fn<
      RecordingControllerOptions['recordingSlotScheduler']['acquire']
    >
  >
  readonly captureEngine: RecordingControllerOptions['captureEngine']
  readonly controller: RecordingController
  readonly ensureReady: ReturnType<
    typeof vi.fn<RecordingControllerOptions['ffmpegRuntime']['ensureReady']>
  >
  readonly logs: LogCall[]
  readonly media: RecordingMediaCoordinator
  readonly releaseSlot: ReturnType<
    typeof vi.fn<
      RecordingControllerOptions['recordingSlotScheduler']['release']
    >
  >
  readonly session: CaptureSession
  readonly setSlotOwned: (owned: boolean) => void
  readonly shouldTranscode: ReturnType<
    typeof vi.fn<RecordingControllerOptions['ffmpegRuntime']['shouldTranscode']>
  >
  readonly startCapture: ReturnType<
    typeof vi.fn<RecordingControllerOptions['captureEngine']['startCapture']>
  >
  readonly transcode: ReturnType<
    typeof vi.fn<Pick<MediaPipeline, 'transcode'>['transcode']>
  >
}

const createHarness = (
  serviceOptions: WdioPuppeteerVideoServiceOptions = {},
  createCaptureEngine?: (
    session: CaptureSession,
    log: ServiceLogger,
  ) => RecordingControllerOptions['captureEngine'],
  scheduler?: RecordingSlotScheduler,
  isSessionShuttingDown = () => false,
): ControllerHarness => {
  const resolved = resolveServiceConfiguration(serviceOptions, 'linux')
  const session = new CaptureSession()
  const logs: LogCall[] = []
  const log: ServiceLogger = (level, message, details) => {
    logs.push({ details, level, message })
  }
  const ensureReady = vi.fn(async () => true)
  const shouldTranscode = vi.fn(() => false)
  const ffmpegRuntime: RecordingControllerOptions['ffmpegRuntime'] = {
    ensureReady,
    resolvePath: vi.fn(() => 'ffmpeg'),
    shouldTranscode,
  }
  const startCapture = vi.fn(async () => ({ started: false as const }))
  const captureEngine: RecordingControllerOptions['captureEngine'] =
    createCaptureEngine?.(session, log) ?? {
      afterWindowCommand: vi.fn(async () => {}),
      beforeWindowCommand: vi.fn(async () => {}),
      currentWindowHandle: vi.fn(async () => undefined),
      discardSpool: vi.fn(async () => {}),
      isRecordedPageClosed: false,
      resetRecording: vi.fn(async () => {
        session.resetRecording()
        return {}
      }),
      startCapture,
      stopCapture: vi.fn(async () => {
        const { segment } = session.detachCapture()
        return { capturedSeconds: 0, segment, streamOk: true }
      }),
    }
  let slotOwned = false
  const acquireSlot = vi.fn(async () => {
    slotOwned = true
    return true
  })
  const releaseSlot = vi.fn(async () => {
    slotOwned = false
  })
  const recordingSlotScheduler: RecordingControllerOptions['recordingSlotScheduler'] =
    {
      acquire: acquireSlot,
      get ownsGlobalRecordingSlot() {
        return false
      },
      get ownsRecordingSlot() {
        return slotOwned
      },
      release: releaseSlot,
    }
  const transcode = vi.fn(async () => undefined)
  const mediaPipeline: Pick<
    MediaPipeline,
    'merge' | 'reportFailure' | 'transcode'
  > = {
    merge: vi.fn(async () => undefined),
    reportFailure: vi.fn((message: string) => {
      if (resolved.options.failurePolicy === 'error') {
        throw new Error(message)
      }
    }),
    transcode,
  }
  const media = new RecordingMediaCoordinator({
    captureSession: session,
    ffmpegRuntime,
    fileSystem: nodeFileSystem,
    getManifestRecorder: () => undefined,
    log,
    mediaPipeline,
    options: resolved.options,
  })
  const controller = new RecordingController({
    captureEngine,
    captureSession: session,
    ffmpegRuntime,
    getManifestRecorder: () => undefined,
    isSessionShuttingDown,
    log,
    maxSlugLength: resolved.maxSlugLength,
    media,
    options: resolved.options,
    recordingSlotScheduler: scheduler ?? recordingSlotScheduler,
  })

  return {
    acquireSlot,
    captureEngine,
    controller,
    ensureReady,
    logs,
    media,
    releaseSlot,
    session,
    setSlotOwned: (owned) => {
      slotOwned = owned
    },
    shouldTranscode,
    startCapture,
    transcode,
  }
}

const createActiveSegment = (recordingPath: string): ActiveSegment => ({
  outputFormat: 'webm',
  outputPath: recordingPath,
  recordingFormat: 'webm',
  recordingPath,
  transcode: false,
  transcodeOptions: { deleteOriginal: true },
})

const attachTranscodedSegment = async (
  harness: ControllerHarness,
  recordingPath: string,
  outputPath: string,
): Promise<void> => {
  await fs.writeFile(recordingPath, 'captured-media')
  harness.session.beginRecording(path.parse(recordingPath).name)
  harness.session.attachCapture({
    recorder: {} as ScreencastRecorder,
    segment: {
      ...createActiveSegment(recordingPath),
      outputFormat: 'mp4',
      outputPath,
      transcode: true,
    },
    windowHandle: undefined,
  })
}

const createRealCaptureEngine =
  (serviceOptions: WdioPuppeteerVideoServiceOptions) =>
  (session: CaptureSession, log: ServiceLogger): PuppeteerCaptureEngine =>
    new PuppeteerCaptureEngine({
      capture: resolveServiceConfiguration(serviceOptions, 'linux').options
        .capture,
      clock: systemClock,
      connectPuppeteer: async () => {
        throw new Error('Capture is attached directly')
      },
      fileSystem: nodeFileSystem,
      getSessionToken: () => 'session',
      log,
      onConnectionFailure: () => {},
      onProtocolChanged: () => {},
      session,
      startScreencast: async () => {
        throw new Error('Capture is attached directly')
      },
      uuid: () => 'uuid',
    })

interface ControlledRecorder {
  abort: ReturnType<typeof vi.fn<() => Promise<void>>>
  stop: ReturnType<typeof vi.fn<() => Promise<void>>>
}

// A recorder whose encoder wrote a real file, as the engine attaches one, and
// whose capture has already failed for `incompleteReason` when that is set.
const attachControlledCapture = (
  session: CaptureSession,
  recordingPath: string,
  incompleteReason: string | undefined,
): ControlledRecorder => {
  const recorder = {
    abort: vi.fn(async () => {}),
    output: { kind: 'encoded' as const },
    ffmpegResult: { code: 0, diagnostic: '', signal: null },
    frameCount: 5,
    incompleteReason,
    queueStats: {
      highWaterBlocks: 0,
      highWaterBytes: 0,
      highWaterLagSeconds: 0,
      pendingBlocks: 0,
      pendingBytes: 0,
    },
    stop: vi.fn(async () => {}),
  }
  session.attachCapture({
    recorder: recorder as unknown as ScreencastRecorder,
    segment: createActiveSegment(recordingPath),
    windowHandle: undefined,
  })
  return recorder
}

const createEntityCoordinator = (
  harness: ControllerHarness,
  serviceOptions: WdioPuppeteerVideoServiceOptions,
  manifest: {
    completeCurrent: ReturnType<typeof vi.fn<() => Promise<string>>>
  },
  attachRetainedVideos: RecordingAllurePort['attachRetainedVideos'],
): WorkerRecordingCoordinator => {
  const coordinator = new WorkerRecordingCoordinator({
    actions: {
      finalizeMedia: (passed, keep) =>
        harness.controller.finalizeMedia(passed, keep),
      finalizeMediaWithoutOutcome: () =>
        harness.controller.finalizeWithoutOutcome(),
      getAvailability: () => ({ available: true }),
      getRecordedPaths: () => harness.session.filePaths,
      isRecordingActive: () => harness.session.isRecordingActive,
      resetRecording: () => harness.controller.reset(),
      runSerialized: (task) => harness.controller.runSerialized(task),
      startRecording: (metadata, retry) =>
        harness.controller.startForMetadata(metadata, retry),
    },
    allure: { attachRetainedVideos },
    getLogLevel: () => 'warn',
    log: vi.fn(),
    options: resolveServiceConfiguration(serviceOptions).options,
  })
  coordinator.configureSession({
    framework: 'mocha',
    specFileRetryAttempt: 0,
    manifest: {
      currentEntryId: 'entry',
      beginEntity: async () => 'entry',
      completeCurrent: manifest.completeCurrent,
      recordResult: async () => {},
      recordSkippedEntity: async () => 'entry',
    },
  })
  return coordinator
}

const withTempDir = async (
  run: (tempDir: string) => Promise<void>,
): Promise<void> => {
  const tempDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'wdio-recording-controller-'),
  )
  try {
    await run(tempDir)
  } finally {
    await fs.rm(tempDir, { force: true, recursive: true })
  }
}

describe('RecordingController', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('keeps FFmpeg lazy until a browser-backed recording starts', async () => {
    const harness = createHarness()

    await expect(
      harness.controller.startForMetadata(METADATA, 2),
    ).resolves.toBe(false)

    expect(harness.ensureReady).not.toHaveBeenCalled()
    expect(harness.startCapture).not.toHaveBeenCalled()
  })

  it('checks FFmpeg before acquiring a slot and starting capture', async () => {
    const harness = createHarness()
    const callOrder: string[] = []
    harness.session.setBrowser({} as Browser)
    harness.ensureReady.mockImplementation(async () => {
      callOrder.push('ensureReady')
      return true
    })
    harness.acquireSlot.mockImplementation(async () => {
      callOrder.push('acquire')
      harness.setSlotOwned(true)
      return true
    })
    harness.releaseSlot.mockImplementation(async () => {
      callOrder.push('release')
      harness.setSlotOwned(false)
    })
    harness.startCapture.mockImplementation(async () => {
      callOrder.push('startCapture')
      return { started: false }
    })

    await expect(
      harness.controller.startForMetadata(METADATA, 2),
    ).resolves.toBe(false)

    expect(callOrder).toEqual([
      'ensureReady',
      'acquire',
      'startCapture',
      'release',
    ])
  })

  it('starts capture when a contended slot is released within a short timeout', async () => {
    vi.useFakeTimers()
    const state = createInProcessRecordingSlotState()
    const create = () =>
      new RecordingSlotScheduler(
        {
          maxConcurrentRecordings: 1,
          recordingStartMode: 'fast-fail',
          recordingStartTimeoutMs: 20,
        },
        () => {},
        { inProcessState: state },
      )
    const holder = create()
    const harness = createHarness(
      {
        concurrency: {
          maxRecordingsPerProcess: 1,
          startMode: 'fast-fail',
          startTimeoutMs: 20,
        },
      },
      undefined,
      create(),
    )
    harness.session.setBrowser({} as Browser)
    harness.startCapture.mockImplementation(async () => {
      harness.session.attachCapture({
        recorder: {} as ScreencastRecorder,
        segment: createActiveSegment('contended.webm'),
        windowHandle: 'window-1',
      })
      return { started: true }
    })
    try {
      await holder.acquire()
      const starting = harness.controller.startForMetadata(METADATA, 1)
      await vi.advanceTimersByTimeAsync(10)
      expect(harness.startCapture).not.toHaveBeenCalled()
      expect(state.waiters).toHaveLength(1)
      await holder.release()
      await vi.advanceTimersByTimeAsync(20)
      await expect(starting).resolves.toBe(true)
      expect(harness.startCapture).toHaveBeenCalledOnce()
      expect(state.activeSlots).toBe(1)
      await harness.controller.reset()
      expect(state.activeSlots).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('skips capture when slot acquisition fails', async () => {
    const harness = createHarness({
      concurrency: { startMode: 'fast-fail', startTimeoutMs: 1234 },
    })
    harness.session.setBrowser({} as Browser)
    harness.acquireSlot.mockResolvedValue(false)

    await expect(
      harness.controller.startForMetadata(METADATA, 2),
    ).resolves.toBe(false)

    expect(harness.startCapture).not.toHaveBeenCalled()
    expect(harness.releaseSlot).not.toHaveBeenCalled()
    expect(
      harness.logs.some((entry) => entry.message.includes('within 1234ms')),
    ).toBe(true)
  })

  it('skips slot acquisition when FFmpeg is unavailable', async () => {
    const harness = createHarness()
    harness.session.setBrowser({} as Browser)
    harness.ensureReady.mockResolvedValue(false)

    await expect(
      harness.controller.startForMetadata(METADATA, 2),
    ).resolves.toBe(false)

    expect(harness.acquireSlot).not.toHaveBeenCalled()
    expect(harness.startCapture).not.toHaveBeenCalled()
  })

  it('keeps the slot while a capture is active', async () => {
    const harness = createHarness()
    harness.session.setBrowser({} as Browser)
    harness.startCapture.mockImplementation(async () => {
      harness.session.attachCapture({
        recorder: {} as ScreencastRecorder,
        segment: createActiveSegment('active.webm'),
        windowHandle: 'window-1',
      })
      return {
        started: true,
      }
    })

    await expect(
      harness.controller.startForMetadata(METADATA, 2),
    ).resolves.toBe(true)

    expect(harness.releaseSlot).not.toHaveBeenCalled()
    expect(harness.controller.ownsResources).toBe(true)
  })

  it('logs capture startup failures and releases the slot', async () => {
    const harness = createHarness()
    harness.session.setBrowser({} as Browser)
    const failure = new Error('capture unavailable')
    harness.startCapture.mockRejectedValue(failure)

    await expect(
      harness.controller.startForMetadata(METADATA, 2),
    ).resolves.toBe(false)

    expect(harness.releaseSlot).toHaveBeenCalledOnce()
    expect(
      harness.logs.some(
        (entry) => entry.level === 'error' && entry.details === failure,
      ),
    ).toBe(true)
  })

  it('preserves capture startup errors under the error policy', async () => {
    const harness = createHarness({ failurePolicy: 'error' })
    harness.session.setBrowser({} as Browser)
    const failure = new Error('capture unavailable')
    harness.startCapture.mockRejectedValue(failure)

    await expect(harness.controller.startForMetadata(METADATA, 2)).rejects.toBe(
      failure,
    )

    expect(harness.releaseSlot).toHaveBeenCalledOnce()
  })

  it('does not delegate window commands when segmentation is disabled', async () => {
    const harness = createHarness({
      recording: { windowChanges: 'ignore' },
    })
    harness.session.beginRecording('active_test')

    await harness.controller.beforeWindowCommand('closeWindow')
    await harness.controller.afterWindowCommand('switchWindow')

    expect(harness.captureEngine.beforeWindowCommand).not.toHaveBeenCalled()
    expect(harness.captureEngine.afterWindowCommand).not.toHaveBeenCalled()
  })

  it('delegates segmented window commands with serialized capture operations', async () => {
    const harness = createHarness()
    harness.session.setBrowser({} as Browser)
    harness.session.beginRecording('active_test')
    const operationOrder: string[] = []
    vi.mocked(harness.captureEngine.beforeWindowCommand).mockImplementation(
      async (_commandName, operations) => {
        await operations.runSerialized(async () => {
          operationOrder.push('serialized')
        })
        await operations.stopRecording()
        await operations.startRecording('tab-closed', 'tab-b')
      },
    )

    await harness.controller.beforeWindowCommand('closeWindow')
    await harness.controller.afterWindowCommand('switchWindow')

    expect(operationOrder).toEqual(['serialized'])
    expect(harness.captureEngine.beforeWindowCommand).toHaveBeenCalledOnce()
    expect(harness.captureEngine.afterWindowCommand).toHaveBeenCalledOnce()
  })

  it.each(['switchWindow', 'newWindow', 'closeWindow', 'switchToWindow'])(
    'records Classic gaps and reuses an unstarted part after %s',
    async (command) => {
      await withTempDir(async (outputDir) => {
        const options = { outputDir, failurePolicy: 'error' as const }
        const { session, controller, captureEngine } = createHarness(
          options,
          createRealCaptureEngine(options),
        )
        session.setBrowser({
          getWindowHandle: async () => 'tab-b',
          getWindowHandles: async () => ['tab-b'],
        } as unknown as Browser)
        session.beginRecording('classic')
        const file = path.join(outputDir, 'classic_part1.webm')
        await fs.writeFile(file, 'prior media')
        attachControlledCapture(session, file, undefined)
        const start = vi
          .spyOn(captureEngine, 'startCapture')
          .mockResolvedValueOnce({ started: false })
          .mockRejectedValueOnce(new Error('restart failed'))
        await controller.beforeWindowCommand(command)
        await controller.afterWindowCommand(command)
        expect(session.currentSegment).toBe(2)
        await expect(controller.afterWindowCommand(command)).rejects.toThrow(
          'restart failed',
        )
        expect(session.currentSegment).toBe(2)
        expect(start).toHaveBeenCalledTimes(2)
        const result = await controller.finalizeMedia(false, true)
        expect(result.captureFailure).toContain('tab-b')
        expect(result.paths).toEqual([file])
      })
    },
  )

  it('passes a rejected Classic close through to the resumed segment', async () => {
    const { session, controller, captureEngine } = createHarness(
      {},
      createRealCaptureEngine({}),
    )
    session.setBrowser({
      getWindowHandle: async () => 'tab-a',
      getWindowHandles: async () => ['tab-a'],
    } as unknown as Browser)
    session.beginRecording('classic')
    const start = vi
      .spyOn(captureEngine, 'startCapture')
      .mockResolvedValue({ started: true })
    await controller.afterWindowCommand('closeWindow', 'close-failed')
    expect(start).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ target: { reason: 'close-failed' } }),
    )
  })

  it('keeps an attached Classic capture if startup reports a later error', async () => {
    await withTempDir(async (outputDir) => {
      const harness = createHarness({ outputDir, failurePolicy: 'error' })
      harness.session.setBrowser({} as Browser)
      harness.session.beginRecording('attached')
      harness.startCapture.mockImplementationOnce(async () => {
        const file = path.join(outputDir, 'attached_part1.webm')
        await fs.writeFile(file, 'recording')
        attachControlledCapture(harness.session, file, undefined)
        throw new Error('after attach')
      })
      vi.mocked(harness.captureEngine.afterWindowCommand).mockImplementation(
        async (_command, operations) =>
          operations.startRecording('switch-to-window', 'tab-b'),
      )
      await expect(
        harness.controller.afterWindowCommand('switchWindow'),
      ).rejects.toThrow('after attach')
      expect(harness.session.hasCapture).toBe(true)
      expect(
        (await harness.controller.finalizeMedia(false, true)).captureFailure,
      ).toBeUndefined()
    })
  })

  it('does not report a Classic gap when shutdown starts during restart', async () => {
    let shuttingDown = false
    const harness = createHarness({}, undefined, undefined, () => shuttingDown)
    harness.session.setBrowser({} as Browser)
    harness.session.beginRecording('closing')
    harness.startCapture.mockImplementationOnce(async () => {
      shuttingDown = true
      return { started: false }
    })
    vi.mocked(harness.captureEngine.afterWindowCommand).mockImplementation(
      async (_command, operations) => {
        await operations.startRecording('switch-to-window', 'tab-b')
        await operations.startRecording('switch-to-window', 'tab-b')
      },
    )
    await harness.controller.afterWindowCommand('switchWindow')
    expect(harness.startCapture).toHaveBeenCalledOnce()
    expect(
      (await harness.controller.finalizeMedia(false, true)).captureFailure,
    ).toBeUndefined()
  })

  it('keeps an already initialized recording entity active', async () => {
    const harness = createHarness()
    harness.session.beginRecording('already-active')

    await expect(
      harness.controller.startForMetadata(METADATA, 2),
    ).resolves.toBe(true)

    expect(harness.ensureReady).not.toHaveBeenCalled()
  })

  it.each([
    {
      label: 'deletes unretained media',
      options: {},
      keepArtifacts: false,
      expectedMethod: 'deleteRecordedSegments',
    },
    {
      label: 'merges retained media immediately',
      options: { processing: { merge: { enabled: true } } },
      keepArtifacts: true,
      expectedMethod: 'mergeCurrentSegments',
    },
    {
      label: 'queues retained media for deferred merging',
      options: {
        processing: {
          merge: { enabled: true },
          timing: 'after-worker' as const,
        },
      },
      keepArtifacts: true,
      expectedMethod: 'queueDeferredMerge',
    },
  ])('$label', async ({ options, keepArtifacts, expectedMethod }) => {
    const harness = createHarness(options)
    harness.session.beginRecording('finalize')
    const deleteRecordedSegments = vi
      .spyOn(harness.media, 'deleteRecordedSegments')
      .mockResolvedValue(undefined)
    const mergeCurrentSegments = vi
      .spyOn(harness.media, 'mergeCurrentSegments')
      .mockResolvedValue({ kind: 'completed' })
    const queueDeferredMerge = vi
      .spyOn(harness.media, 'queueDeferredMerge')
      .mockImplementation(() => {
        harness.media.enqueue({
          kind: 'transcode',
          inputPath: 'input.webm',
          outputPath: 'output.mp4',
          deleteOriginal: true,
        })
        return { kind: 'queued' }
      })

    const result = await harness.controller.finalizeMedia(true, keepArtifacts)

    const calls = {
      deleteRecordedSegments: deleteRecordedSegments.mock.calls.length,
      mergeCurrentSegments: mergeCurrentSegments.mock.calls.length,
      queueDeferredMerge: queueDeferredMerge.mock.calls.length,
    }
    expect(calls[expectedMethod as keyof typeof calls]).toBe(1)
    expect(result.deferred).toBe(expectedMethod === 'queueDeferredMerge')
  })

  it('returns an empty snapshot when no recording entity is active', async () => {
    const harness = createHarness()

    await expect(harness.controller.finalizeMedia(true, true)).resolves.toEqual(
      { deferred: false, paths: [] },
    )
  })

  it('deletes an unretained raw capture without transcoding it', async () => {
    await withTempDir(async (tempDir) => {
      const recordingPath = path.join(tempDir, 'discarded.webm')
      const outputPath = path.join(tempDir, 'discarded.mp4')
      const harness = createHarness({
        outputDir: tempDir,
        processing: {
          format: 'mp4',
          transcode: { enabled: true },
        },
      })
      await attachTranscodedSegment(harness, recordingPath, outputPath)

      await expect(
        harness.controller.finalizeMedia(true, false),
      ).resolves.toEqual({ deferred: false, paths: [] })

      expect(harness.transcode).not.toHaveBeenCalled()
      await expect(fs.stat(recordingPath)).rejects.toThrow()
      await expect(fs.stat(outputPath)).rejects.toThrow()
    })
  })

  it('transcodes a retained final segment exactly once', async () => {
    await withTempDir(async (tempDir) => {
      const recordingPath = path.join(tempDir, 'failed.webm')
      const outputPath = path.join(tempDir, 'failed.mp4')
      const harness = createHarness({
        outputDir: tempDir,
        processing: {
          format: 'mp4',
          transcode: { enabled: true },
        },
      })
      harness.transcode.mockResolvedValue(outputPath)
      await attachTranscodedSegment(harness, recordingPath, outputPath)

      await expect(
        harness.controller.finalizeMedia(false, true),
      ).resolves.toEqual({
        deferred: false,
        processingOperation: 'transcode',
        paths: [outputPath],
      })

      expect(harness.transcode).toHaveBeenCalledOnce()
    })
  })

  it('transcodes a mid-test segment only once retention keeps it', async () => {
    await withTempDir(async (tempDir) => {
      const recordingPath = path.join(tempDir, 'retained.webm')
      const outputPath = path.join(tempDir, 'retained.mp4')
      const harness = createHarness({
        outputDir: tempDir,
        processing: {
          format: 'mp4',
          transcode: { enabled: true },
        },
      })
      harness.transcode.mockResolvedValue(outputPath)
      await attachTranscodedSegment(harness, recordingPath, outputPath)

      await harness.controller.stopRecording()

      expect(harness.transcode).not.toHaveBeenCalled()
      expect(harness.session.recordedPaths).toEqual([])
      expect(harness.session.filePaths).toEqual([recordingPath])

      await expect(
        harness.controller.finalizeMedia(false, true),
      ).resolves.toEqual({
        deferred: false,
        processingOperation: 'transcode',
        paths: [outputPath],
      })
      expect(harness.transcode).toHaveBeenCalledOnce()
    })
  })

  it('retains unmerged media without scheduling post-processing', async () => {
    const harness = createHarness()
    harness.session.beginRecording('retained')
    harness.session.addRecordedPath('retained.webm')
    const mergeCurrentSegments = vi.spyOn(harness.media, 'mergeCurrentSegments')
    const queueDeferredMerge = vi.spyOn(harness.media, 'queueDeferredMerge')

    await expect(harness.controller.finalizeMedia(true, true)).resolves.toEqual(
      { deferred: false, paths: ['retained.webm'] },
    )
    expect(mergeCurrentSegments).not.toHaveBeenCalled()
    expect(queueDeferredMerge).not.toHaveBeenCalled()
  })

  it('releases a stale recording slot when capture has no work', async () => {
    const harness = createHarness()
    harness.setSlotOwned(true)

    await harness.controller.stopRecording()

    expect(harness.releaseSlot).toHaveBeenCalledOnce()
  })

  it('logs warn-policy task failures and continues serialized work', async () => {
    const harness = createHarness({ failurePolicy: 'warn' })
    const seenTasks: string[] = []
    const failure = new Error('boom')

    await Promise.all([
      harness.controller.runSerialized(async () => {
        seenTasks.push('first')
        throw failure
      }),
      harness.controller.runSerialized(async () => {
        seenTasks.push('second')
      }),
    ])

    expect(seenTasks).toEqual(['first', 'second'])
    expect(
      harness.logs.filter(
        (entry) => entry.level === 'error' && entry.details === failure,
      ),
    ).toHaveLength(1)
  })

  it('rejects error-policy task failures without blocking later work', async () => {
    const harness = createHarness({ failurePolicy: 'error' })
    const seenTasks: string[] = []
    const failure = new Error('boom')

    const first = harness.controller.runSerialized(async () => {
      seenTasks.push('first')
      throw failure
    })
    const second = harness.controller.runSerialized(async () => {
      seenTasks.push('second')
    })

    await expect(first).rejects.toBe(failure)
    await expect(second).resolves.toBeUndefined()
    expect(seenTasks).toEqual(['first', 'second'])
  })

  it('refuses live reservation if the resolved root becomes a link', async () => {
    await withTempDir(async (base) => {
      const outputDir = path.join(base, 'video')
      const peer = path.join(base, 'peer')
      await fs.mkdir(outputDir)
      await fs.mkdir(peer)
      const harness = createHarness({ outputDir, failurePolicy: 'error' })
      harness.session.setBrowser({} as Browser)
      harness.startCapture.mockImplementation(async ({ createOutput }) => {
        await fs.rmdir(outputDir)
        await fs.symlink(peer, outputDir, 'junction')
        await createOutput()
        return { started: false }
      })
      await expect(
        harness.controller.startForMetadata(METADATA, 0),
      ).rejects.toThrow('not a plain directory')
      expect(await fs.readdir(peer)).toEqual([])
    })
  })

  it('builds a session-aware unique slug and reserves collision-safe output', async () => {
    await withTempDir(async (tempDir) => {
      const harness = createHarness({ outputDir: tempDir })
      harness.session.setBrowser({} as Browser)
      harness.controller.setSessionId('550e8400-e29b-41d4-a716-446655440000')
      let outputPath = ''
      harness.startCapture.mockImplementation(async ({ createOutput }) => {
        const desiredPath = path.join(
          tempDir,
          `${harness.session.currentTestSlug}_part1.webm`,
        )
        await fs.writeFile(desiredPath, 'existing')
        outputPath = (await createOutput()).recordingPath
        return { started: false }
      })

      await harness.controller.startForMetadata(METADATA, 2)

      expect(harness.session.currentTestSlug).toMatch(
        /^adds_an_item_550e8400_[a-f0-9]{8}_retry2$/u,
      )
      expect(outputPath).toBe(
        path.join(
          tempDir,
          `${harness.session.currentTestSlug}_run2_part1.webm`,
        ),
      )
    })
  })

  it('warns once when direct MP4 output is requested', async () => {
    await withTempDir(async (tempDir) => {
      const harness = createHarness({
        outputDir: tempDir,
        processing: { format: 'mp4', mp4Mode: 'direct' },
      })
      harness.session.setBrowser({} as Browser)
      harness.shouldTranscode.mockReturnValue(false)
      const outputs: Array<{
        recordingFormat: string
        recordingPath: string
      }> = []
      harness.startCapture.mockImplementation(async ({ createOutput }) => {
        outputs.push(await createOutput(), await createOutput())
        return { started: false }
      })

      await harness.controller.startForMetadata(METADATA, 2)

      expect(outputs.map((output) => output.recordingFormat)).toEqual([
        'mp4',
        'mp4',
      ])
      expect(outputs[0]?.recordingPath).toMatch(/_part1\.mp4$/u)
      expect(
        harness.logs.filter((entry) =>
          entry.message.includes('VP9-in-MP4 artifacts'),
        ),
      ).toHaveLength(1)
    })
  })

  it('captures WebM while reserving an MP4 destination for transcoding', async () => {
    await withTempDir(async (tempDir) => {
      const harness = createHarness({
        outputDir: tempDir,
        processing: {
          format: 'mp4',
          transcode: { enabled: true },
        },
      })
      harness.session.setBrowser({} as Browser)
      harness.shouldTranscode.mockReturnValue(true)
      let output:
        | Awaited<
            ReturnType<
              Parameters<
                RecordingControllerOptions['captureEngine']['startCapture']
              >[0]['createOutput']
            >
          >
        | undefined
      harness.startCapture.mockImplementation(async ({ createOutput }) => {
        output = await createOutput()
        return { started: false }
      })

      await harness.controller.startForMetadata(METADATA, 2)

      expect(output).toMatchObject({
        outputFormat: 'mp4',
        recordingFormat: 'webm',
        transcodeEnabled: true,
      })
      expect(output?.recordingPath).toMatch(/_part1\.webm$/u)
      expect(output?.outputPath).toMatch(/_part1\.mp4$/u)
      expect(
        harness.logs.some((entry) =>
          entry.message.includes('VP9-in-MP4 artifacts'),
        ),
      ).toBe(false)
    })
  })

  it('releases the recording slot when a segment stops, before finalizing it', async () => {
    const harness = createHarness()
    const order: string[] = []
    const segment = createActiveSegment('capture.webm')
    harness.session.beginRecording('capture')
    harness.session.attachCapture({
      recorder: {} as ScreencastRecorder,
      segment,
      windowHandle: undefined,
    })
    harness.setSlotOwned(true)
    harness.releaseSlot.mockImplementation(async () => {
      order.push('release')
      harness.setSlotOwned(false)
    })
    vi.spyOn(harness.media, 'finalizeSegment').mockImplementation(
      async (activeSegment) => {
        expect(activeSegment).toBe(segment)
        order.push('finalize')
        return undefined
      },
    )

    await harness.controller.stopRecording()

    expect(order).toEqual(['release'])
    expect(harness.session.heldSegments.map((held) => held.segment)).toEqual([
      segment,
    ])

    await harness.controller.finalizeMedia(false, true)

    expect(order).toEqual(['release', 'finalize'])
    expect(harness.releaseSlot).toHaveBeenCalledOnce()
  })

  it('warns when a stopped capture stream is incomplete', async () => {
    const harness = createHarness()
    const segment = createActiveSegment('incomplete.webm')
    harness.session.beginRecording('capture')
    harness.session.attachCapture({
      recorder: {} as ScreencastRecorder,
      segment,
      windowHandle: undefined,
    })
    harness.setSlotOwned(true)
    vi.mocked(harness.captureEngine.stopCapture).mockImplementation(
      async () => {
        harness.session.detachCapture()
        return { capturedSeconds: 0, segment, streamOk: false }
      },
    )
    vi.spyOn(harness.media, 'finalizeSegment').mockResolvedValue(undefined)

    await harness.controller.stopRecording()

    expect(
      harness.logs.some((entry) =>
        entry.message.includes('did not finish cleanly'),
      ),
    ).toBe(true)
  })

  it('releases the slot when capture stops without a segment', async () => {
    const harness = createHarness()
    harness.session.beginRecording('capture')
    harness.session.attachCapture({
      recorder: {} as ScreencastRecorder,
      segment: createActiveSegment('missing.webm'),
      windowHandle: undefined,
    })
    harness.setSlotOwned(true)
    vi.mocked(harness.captureEngine.stopCapture).mockImplementation(
      async () => {
        harness.session.detachCapture()
        return { capturedSeconds: 0, segment: undefined, streamOk: true }
      },
    )

    await harness.controller.stopRecording()

    expect(harness.media.pendingTaskCount).toBe(0)
    expect(harness.releaseSlot).toHaveBeenCalledOnce()
  })

  const overload =
    'The encoder fell behind the screencast (1024 frames waiting for the encoder reached the limit of 1024); capture stopped after 40.0s to bound memory.'
  const earlyExit =
    'FFmpeg exited with code 0 before the recording was stopped.'

  it.each([
    { failurePolicy: 'warn', reason: undefined },
    { failurePolicy: 'error', reason: undefined },
    { failurePolicy: 'warn', reason: overload },
    { failurePolicy: 'error', reason: overload },
  ] as const)(
    'records an unclean retained stream as failed with $failurePolicy and reason=$reason',
    async ({ failurePolicy, reason }) => {
      await withTempDir(async (tempDir) => {
        const options = { failurePolicy, outputDir: tempDir }
        const harness = createHarness(options)
        const recordingPath = path.join(tempDir, 'partial.webm')
        await fs.writeFile(recordingPath, 'recoverable-partial-media')
        harness.session.beginRecording('partial')
        harness.session.attachCapture({
          recorder: {} as ScreencastRecorder,
          segment: createActiveSegment(recordingPath),
          windowHandle: undefined,
        })
        harness.setSlotOwned(true)
        // A stream can be unclean without a recorder reason, for example
        // after a write error or a stop timeout.
        vi.mocked(harness.captureEngine.stopCapture).mockImplementation(
          async () => ({
            ...harness.session.detachCapture(),
            capturedSeconds: 0,
            ...(reason ? { incompleteReason: reason } : {}),
            streamOk: false,
          }),
        )
        const failure = `Recording stream did not finish cleanly for: ${recordingPath}${reason ? ` (${reason})` : ''}`
        const completeCurrent = vi.fn(async () => 'entry')
        const attachRetainedVideos = vi.fn(async () => ({ attachedPaths: [] }))
        const coordinator = createEntityCoordinator(
          harness,
          options,
          { completeCurrent },
          attachRetainedVideos,
        )

        const outcome = coordinator.endEntity({
          manifestResult: 'failed',
          passed: false,
        })
        if (failurePolicy === 'error') {
          await expect(outcome).rejects.toThrow(failure)
        } else {
          await expect(outcome).resolves.toBeUndefined()
        }
        expect(completeCurrent).toHaveBeenCalledWith({
          decision: 'failed',
          paths: [recordingPath],
          processingOperation: 'capture',
          processingOutcome: 'failed',
          reason: 'capture-incomplete',
          result: 'failed',
        })
        // The partial file is still what a failing test's report should show.
        expect(attachRetainedVideos).toHaveBeenCalledWith(
          [recordingPath],
          false,
        )
        expect(harness.logs.filter((entry) => entry.level !== 'debug')).toEqual(
          [
            expect.objectContaining({
              level: 'warn',
              message: `[WdioPuppeteerVideoService] ${failure}`,
            }),
            ...(failurePolicy === 'error'
              ? [expect.objectContaining({ level: 'error' })]
              : []),
          ],
        )
        expect(await fs.readFile(recordingPath, 'utf8')).toBe(
          'recoverable-partial-media',
        )
      })
    },
  )

  it.each(
    (['warn', 'error'] as const).flatMap((failurePolicy) =>
      [true, false].flatMap((keepArtifacts) =>
        [
          { cause: 'overload', reason: overload },
          { cause: 'early encoder exit', reason: earlyExit },
          { cause: 'nothing', reason: undefined },
        ].map((row) => ({ ...row, failurePolicy, keepArtifacts })),
      ),
    ),
  )(
    'reports a capture failed by $cause through the real engine with $failurePolicy and retention=$keepArtifacts',
    async ({ failurePolicy, keepArtifacts, reason }) => {
      await withTempDir(async (tempDir) => {
        const options = { failurePolicy, outputDir: tempDir }
        const harness = createHarness(options, createRealCaptureEngine(options))
        const resetRecording = vi.spyOn(harness.captureEngine, 'resetRecording')
        const recordingPath = path.join(tempDir, 'partial.webm')
        await fs.writeFile(recordingPath, 'recoverable-partial-media')
        harness.session.beginRecording('partial')
        const recorder = attachControlledCapture(
          harness.session,
          recordingPath,
          reason,
        )
        harness.setSlotOwned(true)
        const completeCurrent = vi.fn(async () => 'entry')
        const attachRetainedVideos = vi.fn(async () => ({ attachedPaths: [] }))
        const coordinator = createEntityCoordinator(
          harness,
          options,
          { completeCurrent },
          attachRetainedVideos,
        )
        const failure = keepArtifacts
          ? `Recording stream did not finish cleanly for: ${recordingPath} (${reason})`
          : `Recording was incomplete (${reason})`

        // Retention keeps a failing test's video and discards a passing one's.
        const outcome = coordinator.endEntity({
          manifestResult: keepArtifacts ? 'failed' : 'passed',
          passed: !keepArtifacts,
        })
        if (reason && failurePolicy === 'error') {
          await expect(outcome).rejects.toThrow(failure)
        } else {
          await expect(outcome).resolves.toBeUndefined()
        }

        // Kept media drains through a graceful stop; discarded media is
        // aborted without one, whether or not its capture had failed.
        expect(recorder.stop).toHaveBeenCalledTimes(keepArtifacts ? 1 : 0)
        expect(recorder.abort).toHaveBeenCalledTimes(keepArtifacts ? 0 : 1)
        const paths = keepArtifacts ? [recordingPath] : []
        if (reason) {
          expect(completeCurrent).toHaveBeenCalledWith({
            decision: 'failed',
            paths,
            processingOperation: 'capture',
            processingOutcome: 'failed',
            reason: 'capture-incomplete',
            result: keepArtifacts ? 'failed' : 'passed',
          })
        } else {
          expect(completeCurrent).toHaveBeenCalledWith(
            expect.objectContaining({
              decision: keepArtifacts ? 'recorded' : 'discarded',
              paths,
            }),
          )
        }
        expect(attachRetainedVideos).toHaveBeenCalledWith(paths, !keepArtifacts)
        // One warning for a failed capture, naming its cause; none otherwise.
        expect(harness.logs.filter((entry) => entry.level !== 'debug')).toEqual(
          reason
            ? [
                expect.objectContaining({
                  level: 'warn',
                  message: `[WdioPuppeteerVideoService] ${failure}`,
                }),
                ...(failurePolicy === 'error'
                  ? [expect.objectContaining({ level: 'error' })]
                  : []),
              ]
            : [],
        )
        // The slot is free before the entry completes, and the policy error
        // follows cleanup.
        expect(harness.releaseSlot.mock.invocationCallOrder[0]).toBeLessThan(
          completeCurrent.mock.invocationCallOrder[0] as number,
        )
        expect(completeCurrent.mock.invocationCallOrder[0]).toBeLessThan(
          resetRecording.mock.invocationCallOrder[0] as number,
        )
        expect(harness.session.isRecordingActive).toBe(false)
        expect(harness.media.pendingTaskCount).toBe(0)
        if (keepArtifacts) {
          expect(await fs.readFile(recordingPath, 'utf8')).toBe(
            'recoverable-partial-media',
          )
        } else {
          await expect(fs.stat(recordingPath)).rejects.toMatchObject({
            code: 'ENOENT',
          })
        }

        // Failure state must not leak into the next entity after reset.
        harness.session.beginRecording('next')
        await expect(
          harness.controller.finalizeMedia(true, false),
        ).resolves.toEqual({ deferred: false, paths: [] })
      })
    },
  )

  it.each(['after-test', 'after-worker'] as const)(
    'does not merge or queue incomplete media after a mid-test stop with timing=%s',
    async (timing) => {
      await withTempDir(async (tempDir) => {
        const harness = createHarness({
          processing: { timing, merge: { enabled: true } },
        })
        const recordingPath = path.join(tempDir, 'partial.webm')
        await fs.writeFile(recordingPath, 'partial-media')
        harness.session.beginRecording('partial')
        harness.session.attachCapture({
          recorder: {} as ScreencastRecorder,
          segment: createActiveSegment(recordingPath),
          windowHandle: undefined,
        })
        vi.mocked(harness.captureEngine.stopCapture).mockImplementation(
          async () => ({
            ...harness.session.detachCapture(),
            capturedSeconds: 0,
            streamOk: false,
          }),
        )
        const merge = vi.spyOn(harness.media, 'mergeCurrentSegments')
        const queue = vi.spyOn(harness.media, 'queueDeferredMerge')
        await harness.controller.stopRecording()
        const healthyPath = path.join(tempDir, 'healthy.webm')
        await fs.writeFile(healthyPath, 'healthy-media')
        harness.session.advanceSegment()
        harness.session.attachCapture({
          recorder: {} as ScreencastRecorder,
          segment: createActiveSegment(healthyPath),
          windowHandle: undefined,
        })
        vi.mocked(harness.captureEngine.stopCapture).mockImplementation(
          async () => ({
            ...harness.session.detachCapture(),
            capturedSeconds: 0,
            streamOk: true,
          }),
        )
        harness.media.enqueue({
          kind: 'transcode',
          inputPath: recordingPath,
          outputPath: 'partial.mp4',
          deleteOriginal: true,
        })

        await expect(
          harness.controller.finalizeMedia(false, true),
        ).resolves.toEqual({
          captureFailure: `Recording stream did not finish cleanly for: ${recordingPath}`,
          deferred: false,
          paths: [recordingPath, healthyPath],
        })
        expect(merge).not.toHaveBeenCalled()
        expect(queue).not.toHaveBeenCalled()
        expect(harness.media.pendingTaskCount).toBe(0)
        expect(harness.session.recordedPaths).toEqual([
          recordingPath,
          healthyPath,
        ])
        expect(await fs.readFile(recordingPath, 'utf8')).toBe('partial-media')
        expect(await fs.readFile(healthyPath, 'utf8')).toBe('healthy-media')
      })
    },
  )

  it('reset clears recording state and releases held slots', async () => {
    const harness = createHarness()
    harness.session.beginRecording('active')
    harness.session.advanceSegment()
    harness.session.setWindowHandle('window-1')
    harness.session.addRecordedPath('segment.webm')
    harness.setSlotOwned(true)

    await harness.controller.reset()

    expect(harness.captureEngine.resetRecording).toHaveBeenCalledOnce()
    expect(harness.session.isRecordingActive).toBe(false)
    expect(harness.session.currentSegment).toBe(0)
    expect(harness.session.currentWindowHandle).toBeUndefined()
    expect(harness.session.recordedPaths).toEqual([])
    expect(harness.releaseSlot).toHaveBeenCalledOnce()
  })

  it('ignores stale queued BiDi and Classic window commands across reset and next recording start', async () => {
    await withTempDir(async (tempDir) => {
      const harness = createHarness({
        outputDir: tempDir,
        recording: { windowChanges: 'segment' },
      })
      const startedTabs: string[] = []
      harness.session.setBrowser({
        getWindowHandle: vi.fn(async () => 'tab-new'),
        getWindowHandles: vi.fn(async () => ['tab-new']),
      } as never)
      harness.startCapture.mockImplementation(async (start) => {
        startedTabs.push(start.target?.contextId ?? 'current')
        const output = await start.createOutput()
        await fs.writeFile(output.recordingPath, 'media', 'utf8')
        harness.session.attachCapture({
          recorder: {} as ScreencastRecorder,
          segment: createActiveSegment(output.recordingPath),
          windowHandle: start.target?.contextId ?? 'tab-new',
        })
        return { started: true }
      })

      // Case 1: Stale followContext queued behind reset() is ignored when no recording is active.
      harness.session.beginRecording('previous')
      const resetting = harness.controller.runSerialized(() =>
        harness.controller.reset(),
      )
      const staleAfterReset = harness.controller.followContext(
        'former-tab',
        'command',
      )
      await Promise.all([resetting, staleAfterReset])
      expect(startedTabs).toEqual([])
      expect(harness.session.currentTestSlug).toBe('')

      // Case 2: Stale BiDi + Classic tasks queued before reset + next startForMetadata
      // must not mutate the new recording generation.
      const nextStartGate = Promise.withResolvers<void>()
      const holding = harness.controller.runSerialized(async () => {
        await nextStartGate.promise
      })
      await harness.controller.startForMetadata(METADATA, 0)
      const staleFollow = harness.controller.followContext('old-tab', 'command')
      const staleClose = harness.controller.stopClosingContext('old-tab')
      const staleClassic = harness.controller.beforeWindowCommand('closeWindow')
      // Advance recording generation via reset + new start before queued tasks execute.
      await harness.controller.reset()
      await harness.controller.startForMetadata(
        {
          ...METADATA,
          hashInput: 'new-recording',
          testNameToken: 'Second test',
        },
        0,
      )
      nextStartGate.resolve()
      await Promise.all([holding, staleFollow, staleClose, staleClassic])

      expect(startedTabs).toEqual(['current', 'current'])
      const finalized = await harness.controller.finalizeMedia(true, true)
      expect(finalized.captureFailure).toBeUndefined()
    })
  })

  it('clears captureFailure on true new start while preserving it across spec-scope continuation', async () => {
    const harness = createHarness()
    harness.session.setBrowser({} as Browser)
    harness.startCapture.mockResolvedValue({ started: true })

    await harness.controller.startForMetadata(METADATA, 0)
    // Inject a capture failure on the active recording (for example from a prior incomplete stop).
    ;(
      harness.controller as unknown as {
        reportCaptureFailure(message: string): void
      }
    ).reportCaptureFailure('prior incomplete capture')

    // Spec-scope continuation (`currentTestSlug` already active) preserves captureFailure.
    await expect(
      harness.controller.startForMetadata(
        { ...METADATA, testNameToken: 'second test in same spec' },
        0,
      ),
    ).resolves.toBe(true)
    const specResult = await harness.controller.finalizeMedia(true, true)
    expect(specResult.captureFailure).toBe('prior incomplete capture')

    // Even if a prior failure somehow survived reset, a true new start clears it.
    await harness.controller.reset()
    ;(
      harness.controller as unknown as {
        captureFailure: string | undefined
      }
    ).captureFailure = 'stale failure'
    await harness.controller.startForMetadata(
      { ...METADATA, hashInput: 'fresh', testNameToken: 'fresh test' },
      0,
    )
    const freshResult = await harness.controller.finalizeMedia(true, true)
    expect(freshResult.captureFailure).toBeUndefined()
  })

  it('preserves tab provenance and merges collision-renamed segments, while skipping merge if a held part is missing', async () => {
    await withTempDir(async (tempDir) => {
      const part1 = path.join(tempDir, 'collide_part1.webm')
      const part2Collision = path.join(tempDir, 'collide_run2_part2.webm')
      const part3 = path.join(tempDir, 'collide_part3.webm')
      await Promise.all([
        fs.writeFile(part1, 'part1', 'utf8'),
        fs.writeFile(part2Collision, 'part2', 'utf8'),
        fs.writeFile(part3, 'part3', 'utf8'),
      ])
      const harness = createHarness({
        outputDir: tempDir,
        processing: { merge: { deleteSegments: true, enabled: true } },
      })
      const mergeSpy = vi
        .spyOn(harness.media, 'mergeCurrentSegments')
        .mockResolvedValue({ kind: 'completed' })
      harness.session.beginRecording('collide')
      const attachAndHold = (
        segmentPath: string,
        windowHandle: string,
        reason?: 'start' | 'command',
      ) => {
        const seg = createActiveSegment(segmentPath)
        harness.session.attachCapture({
          recorder: {} as ScreencastRecorder,
          segment: seg,
          windowHandle,
          ...(reason ? { reason } : {}),
        })
        harness.session.detachCapture()
        harness.session.holdSegment(seg, { capturedSeconds: 1, clean: true })
      }
      attachAndHold(part1, 'tab-a', 'start')
      harness.session.advanceSegment()
      attachAndHold(part2Collision, 'tab-b', 'command')
      harness.session.advanceSegment()
      attachAndHold(part3, 'tab-a', 'command')

      const finalized = await harness.controller.finalizeMedia(true, true)

      expect(mergeSpy).toHaveBeenCalledOnce()
      expect(
        [...(finalized.tabs ?? [])].map(
          ([part, tab]) => `${part.toString()}:${tab.ordinal.toString()}`,
        ),
      ).toEqual(['1:1', '2:2', '3:1'])

      // Missing held part marks incomplete and skips merge, keeping surviving files.
      await harness.controller.reset()
      mergeSpy.mockClear()
      const missingPart2 = path.join(tempDir, 'missing_run2_part2.webm')
      harness.session.beginRecording('missing')
      attachAndHold(part1, 'tab-a', 'start')
      harness.session.advanceSegment()
      attachAndHold(missingPart2, 'tab-b', 'command')
      harness.session.advanceSegment()
      attachAndHold(part3, 'tab-a', 'command')

      const incomplete = await harness.controller.finalizeMedia(true, true)

      expect(mergeSpy).not.toHaveBeenCalled()
      expect(incomplete.captureFailure).toContain('part(s) 2')
      expect(incomplete.paths).toEqual([part1, part3])
      await expect(fs.readFile(part1, 'utf8')).resolves.toBe('part1')
      await expect(fs.readFile(part3, 'utf8')).resolves.toBe('part3')
    })
  })

  it('reports capture-incomplete for missing held parts on reload finalization and single empty captures, while exempting discards', async () => {
    await withTempDir(async (tempDir) => {
      const part1 = path.join(tempDir, 'reload_part1.webm')
      const missingPart2 = path.join(tempDir, 'reload_part2.webm')
      const part3 = path.join(tempDir, 'reload_part3.webm')
      await Promise.all([
        fs.writeFile(part1, 'part1', 'utf8'),
        fs.writeFile(part3, 'part3', 'utf8'),
      ])
      const harness = createHarness({
        outputDir: tempDir,
        processing: { merge: { enabled: true } },
      })
      const mergeSpy = vi.spyOn(harness.media, 'mergeCurrentSegments')
      const attachAndHold = (
        segmentPath: string,
        windowHandle: string,
        reason?: 'start' | 'command',
      ) => {
        const seg = createActiveSegment(segmentPath)
        harness.session.attachCapture({
          recorder: {} as ScreencastRecorder,
          segment: seg,
          windowHandle,
          ...(reason ? { reason } : {}),
        })
        harness.session.detachCapture()
        harness.session.holdSegment(seg, { capturedSeconds: 1, clean: true })
      }
      harness.session.beginRecording('reload')
      attachAndHold(part1, 'tab-a', 'start')
      harness.session.advanceSegment()
      attachAndHold(missingPart2, 'tab-b', 'command')
      harness.session.advanceSegment()
      attachAndHold(part3, 'tab-a', 'command')

      const interrupted = await harness.controller.finalizeWithoutOutcome()
      expect(mergeSpy).not.toHaveBeenCalled()
      expect(interrupted.captureFailure).toContain('part(s) 2')
      expect(interrupted.paths).toEqual([part1, part3])
      expect(
        [...(interrupted.tabs ?? [])].map(
          ([part, tab]) => `${part.toString()}:${tab.ordinal.toString()}`,
        ),
      ).toEqual(['1:1', '3:1'])

      // Single empty retained capture reports capture-incomplete.
      await harness.controller.reset()
      const emptyPart = path.join(tempDir, 'empty_part1.webm')
      await fs.writeFile(emptyPart, '')
      harness.session.beginRecording('empty')
      attachAndHold(emptyPart, 'tab-a', 'start')
      const emptyResult = await harness.controller.finalizeMedia(true, true)
      expect(emptyResult.captureFailure).toContain('part(s) 1')
      expect(emptyResult.paths).toEqual([])

      // Discarded recording stays exempt from missing-parts capture failure.
      await harness.controller.reset()
      harness.session.beginRecording('discarded')
      attachAndHold(missingPart2, 'tab-a', 'start')
      const discarded = await harness.controller.finalizeMedia(true, false)
      expect(discarded.captureFailure).toBeUndefined()
    })
  })

  it.each(['warn', 'error'] as const)(
    'propagates a late missing merge input or rejected concat as a failed merge outcome with failurePolicy=%s',
    async (failurePolicy) => {
      await withTempDir(async (tempDir) => {
        const part1 = path.join(tempDir, 'late_part1.webm')
        const part2 = path.join(tempDir, 'late_part2.webm')
        await Promise.all([
          fs.writeFile(part1, 'part1', 'utf8'),
          fs.writeFile(part2, 'part2', 'utf8'),
        ])
        const harness = createHarness({
          failurePolicy,
          outputDir: tempDir,
          processing: { merge: { deleteSegments: true, enabled: true } },
        })
        const realStat = nodeFileSystem.stat.bind(nodeFileSystem)
        let part2Reads = 0
        vi.spyOn(nodeFileSystem, 'stat').mockImplementation(
          async (filePath) => {
            if (filePath === part2) {
              part2Reads += 1
              if (part2Reads === 2) {
                await fs.unlink(part2)
              }
            }
            return realStat(filePath)
          },
        )
        harness.session.beginRecording('late')
        const attachAndHold = (
          segmentPath: string,
          windowHandle: string,
          reason?: 'start' | 'command',
        ) => {
          const seg = createActiveSegment(segmentPath)
          harness.session.attachCapture({
            recorder: {} as ScreencastRecorder,
            segment: seg,
            windowHandle,
            ...(reason ? { reason } : {}),
          })
          harness.session.detachCapture()
          harness.session.holdSegment(seg, { capturedSeconds: 1, clean: true })
        }
        attachAndHold(part1, 'tab-a', 'start')
        harness.session.advanceSegment()
        attachAndHold(part2, 'tab-b', 'command')

        const finalized = await harness.controller.finalizeMedia(true, true)
        expect(finalized.captureFailure).toBeUndefined()
        expect(finalized.processingFailure).toMatchObject({
          incomplete: true,
          operation: 'merge',
          ...(failurePolicy === 'warn' ? { warnOnly: true } : {}),
        })
        if (failurePolicy === 'error') {
          expect(finalized.processingFailure?.warnOnly).toBeUndefined()
        }
        expect(finalized.paths).toEqual([part1])
        expect([...(finalized.tabs?.keys() ?? [])]).toEqual([1])
        await expect(fs.readFile(part1, 'utf8')).resolves.toBe('part1')
      })
    },
  )
})
