import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { nodeFileSystem } from '../../src/service/boundaries.js'
import { CaptureSession } from '../../src/service/capture-session.js'
import { ContextFollower } from '../../src/service/context-follower.js'
import { FfmpegRuntime } from '../../src/service/ffmpeg-runtime.js'
import { assignLauncherWorkerContext } from '../../src/service/launcher-context.js'
import {
  assignManifestRunContext,
  assignManifestWorkerContext,
  ManifestWorkerRecorder,
} from '../../src/service/manifest-runtime.js'
import { PuppeteerCaptureEngine } from '../../src/service/puppeteer-capture-engine.js'
import { RecordingController } from '../../src/service/recording-controller.js'
import { RecordingMediaCoordinator } from '../../src/service/recording-media-coordinator.js'
import type { WorkerRecordingCoordinatorPort } from '../../src/service/worker-recording-coordinator.js'
import { WdioPuppeteerVideoWorkerRuntime } from '../../src/service/worker-runtime.js'

// Observe public component boundaries; the worker's hook sequencing stays real.
const createHarness = () => {
  const events: string[] = []
  const terminate = vi
    .spyOn(FfmpegRuntime.prototype, 'terminateAll')
    .mockImplementation(async () => {
      events.push('terminate')
    })
  const resume = vi
    .spyOn(FfmpegRuntime.prototype, 'resumeAfterTeardown')
    .mockImplementation(() => {
      events.push('resume')
    })
  const release = vi
    .spyOn(FfmpegRuntime.prototype, 'releaseHeldPostProcessSlots')
    .mockImplementation(async () => {
      events.push('release')
    })
  const reset = vi
    .spyOn(RecordingController.prototype, 'reset')
    .mockImplementation(async () => {
      events.push('reset')
    })
  const flushMedia = vi
    .spyOn(RecordingMediaCoordinator.prototype, 'flush')
    .mockImplementation(async () => {
      events.push('media')
    })
  const flushManifest = vi
    .spyOn(ManifestWorkerRecorder.prototype, 'flush')
    .mockImplementation(async () => {
      events.push('manifest')
    })
  const active = vi
    .spyOn(CaptureSession.prototype, 'isRecordingActive', 'get')
    .mockReturnValue(false)
  const slug = vi
    .spyOn(CaptureSession.prototype, 'currentTestSlug', 'get')
    .mockReturnValue('')
  const ownsResources = vi
    .spyOn(RecordingController.prototype, 'ownsResources', 'get')
    .mockReturnValue(false)
  const ensureReady = vi
    .spyOn(FfmpegRuntime.prototype, 'ensureReady')
    .mockResolvedValue(true)
  const coordinator: WorkerRecordingCoordinatorPort = {
    framework: 'mocha',
    isSpecScope: false,
    beginEntity: vi.fn(async () => {}),
    beginWorker: vi.fn(),
    configureSession: vi.fn(),
    endEntity: vi.fn(async () => {}),
    finalizeInterruptedRecording: vi.fn(async () => {
      events.push('interrupted')
    }),
    finalizeSpecRecording: vi.fn(async () => {
      events.push('spec')
    }),
    resetWorkerState: vi.fn(() => {
      events.push('worker')
    }),
  }
  const writeLog = vi.fn()
  const mkdir = vi.fn(async () => {})
  const worker = new WdioPuppeteerVideoWorkerRuntime(
    { failurePolicy: 'error', logLevel: 'trace' },
    undefined,
    undefined,
    {
      createRecordingCoordinator: () => coordinator,
      fileSystem: { ...nodeFileSystem, mkdir },
      writeLog,
    },
  )
  return {
    worker,
    mkdir,
    coordinator,
    events,
    terminate,
    resume,
    release,
    reset,
    flushMedia,
    flushManifest,
    active,
    slug,
    ownsResources,
    ensureReady,
    writeLog,
  }
}

const initializeWorker = async (worker: WdioPuppeteerVideoWorkerRuntime) => {
  const config = { framework: 'mocha' }
  assignLauncherWorkerContext(config, true, 'worker-sequencing')
  assignManifestRunContext(config, {
    runId: 'worker-sequencing',
    outputDir: path.resolve('tests/results/worker-sequencing'),
    startedAt: '2026-09-05T00:00:00.000Z',
    tools: {
      service: '1.0.0-rc.1',
      node: process.version,
      webdriverio: '9.31.5',
      puppeteer: '24.43.1',
    },
  })
  assignManifestWorkerContext(config, '0-0', { specFileRetryAttempt: 0 })
  const capabilities = { browserName: 'chrome', browserVersion: '152' }
  await worker.beforeSession(config, capabilities, ['example.spec.ts'], '0-0')
  await worker.before(capabilities, ['example.spec.ts'], {
    sessionId: 'old-session',
    capabilities,
    isMultiRemote: false,
  } as Parameters<WdioPuppeteerVideoWorkerRuntime['before']>[2])
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('worker runtime hook sequencing', () => {
  it.each(['missing', 'unsupported', 'multiremote', 'disabled'])(
    'leaves no refresh hook after a reload with a %s browser or worker',
    async (mode) => {
      const { worker, mkdir } = createHarness()
      vi.spyOn(PuppeteerCaptureEngine.prototype, 'warmUp').mockResolvedValue()
      const existing = vi.fn()
      const hooks = [existing]
      const browser = {
        sessionId: 'first',
        capabilities: { browserName: 'chrome' },
        isBidi: true,
        isMultiRemote: false,
        options: { beforeCommand: hooks },
      }
      if (mode === 'disabled') {
        mkdir.mockRejectedValueOnce(new Error('unavailable output directory'))
      }
      await worker.before(browser.capabilities, [], browser as never)
      expect(hooks).toHaveLength(mode === 'disabled' ? 1 : 2)
      if (mode === 'missing') {
        vi.spyOn(CaptureSession.prototype, 'browser', 'get').mockReturnValue(
          undefined,
        )
      } else if (mode === 'unsupported') {
        browser.capabilities.browserName = 'firefox'
      } else if (mode === 'multiremote') {
        browser.isMultiRemote = true
      }
      await worker.onReload('first', 'second')
      expect(hooks).toEqual([existing])
      await worker.afterSession()
    },
  )

  it('follows only root refresh and releases the receiver hook across reload and teardown', async () => {
    const { worker } = createHarness()
    vi.spyOn(PuppeteerCaptureEngine.prototype, 'warmUp').mockResolvedValue()
    const follow = vi
      .spyOn(ContextFollower.prototype, 'followCurrentWindow')
      .mockResolvedValue()
    const existing = vi.fn()
    const hooks: Array<(this: unknown, name: string) => unknown> = [existing]
    const browser = {
      sessionId: 'first',
      isBidi: true,
      capabilities: { browserName: 'chrome' },
      options: { beforeCommand: hooks },
    }
    await worker.before(browser.capabilities, [], browser as never)
    const command = async (receiver: unknown, name: string) => {
      await Promise.all(hooks.map((hook) => hook.call(receiver, name)))
    }
    await command({ contextId: 'held' }, 'refresh')
    await command(browser, 'takeScreenshot')
    expect(follow).not.toHaveBeenCalled()
    await command(browser, 'refresh')
    expect(follow).toHaveBeenCalledOnce()
    await worker.beforeCommand('deleteSession')
    await command(browser, 'refresh')
    expect(follow).toHaveBeenCalledOnce()
    await worker.onReload('first', 'second')
    await command(browser, 'refresh')
    expect(follow).toHaveBeenCalledTimes(2)
    expect(hooks).toHaveLength(2)
    await worker.afterSession()
    expect(hooks).toEqual([existing])
  })

  it('rechecks the negotiated browser even after an eligible W3C request', async () => {
    const { worker, ensureReady } = createHarness()
    const warm = vi
      .spyOn(PuppeteerCaptureEngine.prototype, 'warmUp')
      .mockResolvedValue()
    await worker.before(
      { alwaysMatch: { browserName: 'chrome' } } as WebdriverIO.Capabilities,
      [],
      {
        sessionId: 'unsupported',
        capabilities: { browserName: 'firefox' },
      } as never,
    )
    expect(warm).not.toHaveBeenCalled()
    expect(ensureReady).not.toHaveBeenCalled()
    await worker.afterSession()
  })

  it('drains media before manifest flush and clears browser state after repeated hooks', async () => {
    const harness = createHarness()
    await initializeWorker(harness.worker)
    const beforeWindow = vi
      .spyOn(RecordingController.prototype, 'beforeWindowCommand')
      .mockResolvedValue(undefined)
    const afterWindow = vi
      .spyOn(RecordingController.prototype, 'afterWindowCommand')
      .mockResolvedValue(undefined)
    await harness.worker.beforeCommand('closeWindow')
    await harness.worker.afterCommand('switchToWindow')
    expect(beforeWindow).toHaveBeenCalledOnce()
    expect(afterWindow).toHaveBeenCalledOnce()

    await harness.worker.after()
    await harness.worker.afterSession()
    await harness.worker.afterSession()

    expect(harness.events).toEqual([
      'terminate',
      'resume',
      'media',
      'worker',
      'terminate',
      'release',
      'terminate',
      'resume',
      'media',
      'worker',
      'terminate',
      'release',
      'manifest',
      'terminate',
      'resume',
      'media',
      'worker',
      'terminate',
      'release',
      'manifest',
    ])
    await harness.worker.beforeCommand('closeWindow')
    await harness.worker.afterCommand('switchToWindow')
    expect(beforeWindow).toHaveBeenCalledOnce()
    expect(afterWindow).toHaveBeenCalledOnce()
  })

  it.each([
    { specScope: false, slug: 'test', expected: ['interrupted'] },
    { specScope: true, slug: 'spec', expected: ['spec'] },
    { specScope: true, slug: '', expected: ['interrupted'] },
  ])(
    'finalizes active capture for scope=$specScope slug=$slug',
    async ({ specScope, slug, expected }) => {
      const harness = createHarness()
      Object.assign(harness.coordinator, { isSpecScope: specScope })
      harness.active.mockReturnValue(true)
      harness.slug.mockReturnValue(slug)

      await harness.worker.after()

      expect(harness.events).toEqual([
        'terminate',
        'resume',
        ...expected,
        'media',
        'worker',
        'terminate',
        'release',
      ])
    },
  )

  it('resets owned capture resources and releases capacity when deferred media fails', async () => {
    const harness = createHarness()
    const failure = new Error('deferred processing failed')
    harness.ownsResources.mockReturnValue(true)
    harness.flushMedia.mockImplementation(async () => {
      harness.events.push('media')
      throw failure
    })

    await expect(harness.worker.after()).rejects.toBe(failure)

    expect(harness.events).toEqual([
      'terminate',
      'resume',
      'media',
      'reset',
      'worker',
      'terminate',
      'release',
    ])
  })

  it.each([false, true])(
    'flushes the manifest and preserves error priority when teardown fails=%s',
    async (teardownFails) => {
      const harness = createHarness()
      await initializeWorker(harness.worker)
      const teardownFailure = new Error('media failure')
      const manifestFailure = new Error('journal failure')
      if (teardownFails) {
        harness.flushMedia.mockRejectedValueOnce(teardownFailure)
      }
      harness.flushManifest.mockRejectedValueOnce(manifestFailure)
      const clearBrowser = vi.spyOn(CaptureSession.prototype, 'clearBrowser')

      await expect(harness.worker.afterSession()).rejects.toBe(
        teardownFails ? teardownFailure : manifestFailure,
      )

      expect(harness.flushManifest).toHaveBeenCalledOnce()
      expect(harness.release).toHaveBeenCalledOnce()
      expect(clearBrowser).toHaveBeenCalledOnce()
      await expect(harness.worker.afterSession()).resolves.toBeUndefined()
    },
  )

  it('awaits pending teardown before resetting a reloaded session', async () => {
    const harness = createHarness()
    await initializeWorker(harness.worker)
    const pendingMedia = Promise.withResolvers<void>()
    const mediaStarted = Promise.withResolvers<void>()
    harness.flushMedia.mockImplementationOnce(async () => {
      harness.events.push('media-start')
      mediaStarted.resolve()
      await pendingMedia.promise
      harness.events.push('media-end')
    })
    const resetConnection = vi.spyOn(
      PuppeteerCaptureEngine.prototype,
      'resetConnection',
    )
    const sessionId = vi.spyOn(RecordingController.prototype, 'setSessionId')
    const manifestSession = vi.spyOn(
      ManifestWorkerRecorder.prototype,
      'configureSession',
    )

    const after = harness.worker.after()
    await mediaStarted.promise
    const reload = harness.worker.onReload('old-session', 'new-session')
    expect(sessionId).not.toHaveBeenCalled()
    expect(resetConnection).not.toHaveBeenCalled()
    pendingMedia.resolve()
    await Promise.all([after, reload])

    expect(harness.events).toEqual([
      'terminate',
      'resume',
      'media-start',
      'media-end',
      'worker',
      'terminate',
      'release',
      'resume',
    ])
    expect(sessionId).toHaveBeenCalledExactlyOnceWith('new-session')
    expect(resetConnection).toHaveBeenCalledOnce()
    expect(manifestSession).toHaveBeenCalledWith({
      sessionId: 'new-session',
      browserName: 'chrome',
      browserVersion: '152',
      protocol: 'unsupported',
    })
    await harness.worker.afterSession()
  })

  it('rebinds the reloaded session, preserves worker state, and rethrows when reload teardown fails', async () => {
    const harness = createHarness()
    await initializeWorker(harness.worker)
    await harness.worker.beforeCommand('deleteSession')
    const failure = new Error('reload teardown failed')
    harness.flushMedia.mockRejectedValueOnce(failure)
    const sessionId = vi.spyOn(RecordingController.prototype, 'setSessionId')
    const resetConnection = vi.spyOn(
      PuppeteerCaptureEngine.prototype,
      'resetConnection',
    )
    const manifestSession = vi.spyOn(
      ManifestWorkerRecorder.prototype,
      'configureSession',
    )

    await expect(harness.worker.onReload('old', 'new')).rejects.toBe(failure)
    expect(sessionId).toHaveBeenCalledExactlyOnceWith('new')
    expect(resetConnection).toHaveBeenCalledOnce()
    expect(manifestSession).toHaveBeenCalledWith({
      sessionId: 'new',
      browserName: 'chrome',
      browserVersion: '152',
      protocol: 'unsupported',
    })
    expect(harness.resume).toHaveBeenCalled()
    expect(harness.release).toHaveBeenCalledOnce()
    expect(harness.coordinator.resetWorkerState).not.toHaveBeenCalled()
    // Commands in the reloaded session are routed again instead of staying
    // stuck behind the prior session's `deleteSession`.
    const beforeWindow = vi
      .spyOn(RecordingController.prototype, 'beforeWindowCommand')
      .mockResolvedValue(undefined)
    await harness.worker.beforeCommand('closeWindow')
    expect(beforeWindow).toHaveBeenCalledWith('closeWindow')
    await expect(harness.worker.afterSession()).resolves.toBeUndefined()
  })

  it('clears per-session connection failure on reload while retaining persistent worker restrictions', async () => {
    const connectError = new Error('transient CDP connection failure')
    const writeLog = vi.fn()
    const worker = new WdioPuppeteerVideoWorkerRuntime(
      { logLevel: 'trace' },
      undefined,
      undefined,
      {
        connectPuppeteer: async () => {
          throw connectError
        },
        fileSystem: { ...nodeFileSystem, mkdir: vi.fn(async () => {}) },
        writeLog,
      },
    )
    const browser = {
      capabilities: { browserName: 'chrome', browserVersion: '152' },
      isMultiRemote: false,
      options: { logLevel: 'warn' },
      sessionId: 'session-1',
    } as never
    await worker.before({}, ['test.spec.ts'], browser)
    const internal = worker as unknown as {
      _captureEngine: PuppeteerCaptureEngine
      _recordingDisabledReason: string | undefined
    }
    // Trigger per-session connection failure via preparePage -> connectPuppeteer.
    await internal._captureEngine.preparePage()
    expect(internal._recordingDisabledReason).toContain(
      'transient CDP connection failure',
    )

    await worker.onReload('session-1', 'session-2')
    expect(internal._recordingDisabledReason).toBeUndefined()

    // Persistent worker restriction (unavailable output directory) survives reload.
    const persistentWorker = new WdioPuppeteerVideoWorkerRuntime(
      { logLevel: 'trace' },
      undefined,
      undefined,
      {
        fileSystem: {
          ...nodeFileSystem,
          mkdir: vi.fn(async () => {
            throw new Error('EACCES')
          }),
        },
        writeLog,
      },
    )
    await persistentWorker.before({}, ['test.spec.ts'], browser)
    const persistentInternal = persistentWorker as unknown as {
      _recordingDisabledReason: string | undefined
    }
    expect(persistentInternal._recordingDisabledReason).toBe(
      'output directory is unavailable',
    )
    await persistentWorker.onReload('session-1', 'session-2')
    expect(persistentInternal._recordingDisabledReason).toBe(
      'output directory is unavailable',
    )
  })

  it('releases held capacity even when final process cleanup fails', async () => {
    const harness = createHarness()
    const failure = new Error('termination cleanup failed')
    harness.terminate
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(failure)

    await expect(harness.worker.after()).rejects.toBe(failure)
    expect(harness.release).toHaveBeenCalledOnce()
  })

  it('waits for a just-launched browser to render before the first test', async () => {
    const warmUp = vi
      .spyOn(PuppeteerCaptureEngine.prototype, 'warmUp')
      .mockResolvedValue(undefined)
    const harness = createHarness()

    await initializeWorker(harness.worker)

    expect(warmUp).toHaveBeenCalledOnce()
  })

  it('looks for FFmpeg after the session reset, alongside the browser warm-up', async () => {
    const harness = createHarness()
    const order: string[] = []
    const warmUpDone = Promise.withResolvers<void>()
    vi.spyOn(FfmpegRuntime.prototype, 'resetForSession').mockImplementation(
      () => {
        order.push('reset')
      },
    )
    vi.spyOn(PuppeteerCaptureEngine.prototype, 'warmUp').mockImplementation(
      async () => {
        order.push('warm-up start')
        await warmUpDone.promise
        order.push('warm-up end')
      },
    )
    const ffmpegDone = Promise.withResolvers<boolean>()
    harness.ensureReady.mockImplementation(async () => {
      order.push('ffmpeg start')
      const ready = await ffmpegDone.promise
      order.push('ffmpeg end')
      return ready
    })

    let started = false
    const initialization = initializeWorker(harness.worker).then(() => {
      started = true
    })
    await vi.waitFor(() => {
      expect(order).toEqual(['reset', 'warm-up start', 'ffmpeg start'])
    })
    warmUpDone.resolve()
    await vi.waitFor(() => {
      expect(order).toContain('warm-up end')
    })
    expect(started).toBe(false)
    ffmpegDone.resolve(true)
    await initialization

    expect(order.at(-1)).toBe('ffmpeg end')
    expect(harness.ensureReady).toHaveBeenCalledOnce()
  })

  it('leaves recording enabled and quiet when FFmpeg is missing at session start', async () => {
    const harness = createHarness()
    harness.ensureReady.mockResolvedValue(false)

    await expect(initializeWorker(harness.worker)).resolves.toBeUndefined()

    // The runtime's own warning is the only report; recording starts still ask
    // the runtime, which answers from the finished check.
    expect(harness.writeLog).not.toHaveBeenCalledWith(
      expect.anything(),
      'warn',
      expect.stringContaining('Recording disabled for this worker'),
      undefined,
    )
  })

  it('does not fail the session when the FFmpeg check throws', async () => {
    const harness = createHarness()
    harness.ensureReady.mockRejectedValue(new Error('version hook failed'))

    await expect(initializeWorker(harness.worker)).resolves.toBeUndefined()

    expect(harness.writeLog).toHaveBeenCalledWith(
      expect.anything(),
      'warn',
      expect.stringContaining(
        'FFmpeg readiness check failed: version hook failed',
      ),
      undefined,
    )
  })

  it('starts the session when the browser warm-up fails', async () => {
    vi.spyOn(PuppeteerCaptureEngine.prototype, 'warmUp').mockRejectedValue(
      new Error('execute failed'),
    )
    const harness = createHarness()

    await expect(initializeWorker(harness.worker)).resolves.toBeUndefined()
  })

  it('does not warm up or look for FFmpeg in a browser that cannot record', async () => {
    const warmUp = vi.spyOn(PuppeteerCaptureEngine.prototype, 'warmUp')
    const ensureReady = vi.spyOn(FfmpegRuntime.prototype, 'ensureReady')
    const mkdir = vi.fn(async () => {
      throw new Error('read-only file system')
    })
    const worker = new WdioPuppeteerVideoWorkerRuntime(
      {},
      undefined,
      undefined,
      { fileSystem: { ...nodeFileSystem, mkdir }, writeLog: vi.fn() },
    )

    await worker.before({}, [], {
      sessionId: 'no-output',
      capabilities: { browserName: 'chrome' },
      isMultiRemote: false,
    } as unknown as Parameters<WdioPuppeteerVideoWorkerRuntime['before']>[2])
    await worker.before({}, [], {
      sessionId: 'firefox',
      capabilities: { browserName: 'firefox' },
      isMultiRemote: false,
    } as unknown as Parameters<WdioPuppeteerVideoWorkerRuntime['before']>[2])

    expect(warmUp).not.toHaveBeenCalled()
    expect(ensureReady).not.toHaveBeenCalled()
  })

  it('rejects multiremote capture without touching output files or capture commands', async () => {
    const mkdir = vi.fn(async () => {})
    const writeLog = vi.fn()
    const beforeWindow = vi.spyOn(
      RecordingController.prototype,
      'beforeWindowCommand',
    )
    const ensureReady = vi.spyOn(FfmpegRuntime.prototype, 'ensureReady')
    const worker = new WdioPuppeteerVideoWorkerRuntime(
      {},
      undefined,
      undefined,
      {
        fileSystem: { ...nodeFileSystem, mkdir },
        writeLog,
      },
    )
    await worker.before({}, [], {
      sessionId: 'multi',
      capabilities: { browserName: 'chrome' },
      isMultiRemote: true,
    } as unknown as Parameters<WdioPuppeteerVideoWorkerRuntime['before']>[2])
    await worker.beforeCommand('closeWindow')
    await worker.afterSession()

    expect(mkdir).not.toHaveBeenCalled()
    expect(beforeWindow).not.toHaveBeenCalled()
    expect(ensureReady).not.toHaveBeenCalled()
    expect(writeLog).toHaveBeenCalledWith(
      'warn',
      'warn',
      expect.stringContaining('multiremote sessions are not supported'),
      undefined,
    )
  })
})
