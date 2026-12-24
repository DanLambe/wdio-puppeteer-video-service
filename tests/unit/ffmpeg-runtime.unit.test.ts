import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import type { ProcessBoundary } from '../../src/service/boundaries.js'
import {
  type FfmpegVersionProbe,
  type getFfmpegCandidates,
  type probeDirectMp4Support,
  type ResolvedFfmpeg,
  resolveFfmpeg as resolveFirstFfmpeg,
} from '../../src/service/ffmpeg.js'
import {
  FfmpegProcessRegistry,
  runFfmpeg as runSupervisedFfmpeg,
  type SpawnFfmpegProcess,
} from '../../src/service/ffmpeg-runner.js'
import {
  type FfmpegRunner,
  FfmpegRuntime,
} from '../../src/service/ffmpeg-runtime.js'
import type { ServiceLogger } from '../../src/service/logging.js'
import { resolveServiceConfiguration } from '../../src/service/options.js'
import type {
  PostProcessSlotScheduler,
  SlotWaitOptions,
} from '../../src/service/recording-slots.js'
import type { WdioPuppeteerVideoServiceOptions } from '../../src/types.js'

interface SchedulerHarness {
  acquire: ReturnType<
    typeof vi.fn<(options?: SlotWaitOptions) => Promise<boolean>>
  >
  ownsGlobalPostProcessSlot: boolean
  ownsPostProcessSlot: boolean
  release: ReturnType<typeof vi.fn<() => Promise<void>>>
}

const createScheduler = (): SchedulerHarness => ({
  acquire: vi.fn(async () => true),
  ownsGlobalPostProcessSlot: false,
  ownsPostProcessSlot: false,
  release: vi.fn(async () => {}),
})

const createDeferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

const createHarness = (
  serviceOptions: WdioPuppeteerVideoServiceOptions = {},
  environment: Readonly<Record<string, string | undefined>> = {},
) => {
  const scheduler = createScheduler()
  const processRegistry = new FfmpegProcessRegistry()
  const processBoundary: ProcessBoundary = {
    environment: (name) => environment[name],
    isAlive: () => true,
    pid: 123,
    platform: 'linux',
  }
  const getCandidates = vi.fn<typeof getFfmpegCandidates>(
    (
      _configuredPath: string | undefined,
      _environmentPath: string | undefined,
    ) => ['/detected/ffmpeg'],
  )
  const resolveFfmpeg = vi.fn<typeof resolveFirstFfmpeg>(async () => ({
    path: '/detected/ffmpeg',
    version: '7.1',
  }))
  const probeDirectMp4 = vi.fn<typeof probeDirectMp4Support>(async () => true)
  const runFfmpeg = vi.fn<FfmpegRunner>(async () => true)
  const log = vi.fn<ServiceLogger>()
  const onVersion = vi.fn(async () => {})
  const createPostProcessSlotScheduler = vi.fn(
    () => scheduler as unknown as PostProcessSlotScheduler,
  )
  const runtime = new FfmpegRuntime({
    createPostProcessSlotScheduler,
    getCandidates,
    log,
    onVersion,
    options: resolveServiceConfiguration(serviceOptions).options,
    probeDirectMp4,
    process: processBoundary,
    processRegistry,
    resolveFfmpeg,
    runFfmpeg,
  })

  return {
    createPostProcessSlotScheduler,
    getCandidates,
    log,
    onVersion,
    probeDirectMp4,
    processRegistry,
    resolveFfmpeg,
    runFfmpeg,
    runtime,
    scheduler,
  }
}

describe('FfmpegRuntime', () => {
  it.each(['throw', 'event'] as const)(
    'isolates metadata spawn %s failures from later probes, transcodes, and merges',
    async (failureMode) => {
      const harness = createHarness()
      const failure = Object.assign(new Error('metadata spawn denied'), {
        code: 'EACCES',
      })
      const spawnProcess = vi.fn<SpawnFfmpegProcess>(() => {
        const child = Object.assign(new EventEmitter(), {
          stderr: new PassThrough(),
          kill: () => true,
        })
        queueMicrotask(() => {
          child.stderr.write('Stream #0:0: Video: vp9, 800x600')
          child.emit('close', 0)
        })
        return child
      })
      spawnProcess.mockImplementationOnce(() => {
        if (failureMode === 'throw') {
          throw failure
        }
        const child = Object.assign(new EventEmitter(), { kill: () => true })
        queueMicrotask(() => {
          child.emit('error', failure)
          child.emit('close', 1)
        })
        return child
      })
      harness.runFfmpeg.mockImplementation((options, processRegistry) =>
        runSupervisedFfmpeg(options, { processRegistry, spawnProcess }),
      )

      await expect(
        harness.runtime.readMediaDimensions('/first.webm'),
      ).resolves.toBeUndefined()
      expect(harness.scheduler.release).toHaveBeenCalledOnce()
      expect(harness.processRegistry.size).toBe(0)
      await expect(harness.runtime.ensureReady()).resolves.toBe(true)
      await expect(
        harness.runtime.readMediaDimensions('/second.webm'),
      ).resolves.toEqual({ width: 800, height: 600 })
      await expect(harness.runtime.run([], 'transcode')).resolves.toBe(true)
      await expect(harness.runtime.run([], 'merge')).resolves.toBe(true)
      expect(spawnProcess).toHaveBeenCalledTimes(4)
      expect(harness.scheduler.release).toHaveBeenCalledTimes(2)
      expect(harness.processRegistry.size).toBe(0)
      expect(harness.resolveFfmpeg).toHaveBeenCalledOnce()
      expect(harness.log).toHaveBeenCalledWith(
        'warn',
        expect.stringContaining('Failed to spawn ffmpeg for metadata probe'),
      )
      expect(
        harness.log.mock.calls.some(([, message]) =>
          message.includes('Install FFmpeg'),
        ),
      ).toBe(false)

      // Only a permanent binary error in an essential operation disables FFmpeg.
      spawnProcess.mockImplementationOnce(() => {
        throw Object.assign(new Error('no executable'), { code: 'ENOEXEC' })
      })
      await expect(harness.runtime.run([], 'transcode')).resolves.toBe(false)
      await expect(harness.runtime.ensureReady()).resolves.toBe(false)
      expect(harness.log).toHaveBeenCalledWith(
        'warn',
        expect.stringContaining('Install FFmpeg'),
      )
      expect(harness.processRegistry.size).toBe(0)
    },
  )

  it('warns once per session when metadata is skipped for unavailable FFmpeg', async () => {
    const harness = createHarness()
    harness.resolveFfmpeg.mockResolvedValue(undefined)
    const metadataWarnings = () =>
      harness.log.mock.calls.filter(([, message]) =>
        message.includes('Skipping retained-video metadata'),
      )

    await harness.runtime.ensureReady()
    harness.log.mockClear()
    await harness.runtime.readMediaDimensions('/first.webm')
    await harness.runtime.readMediaDimensions('/second.webm')
    expect(metadataWarnings()).toHaveLength(1)
    expect(metadataWarnings()[0]?.[1]).toContain(
      'preserving media and omitting optional manifest dimensions',
    )
    expect(harness.scheduler.acquire).not.toHaveBeenCalled()
    expect(harness.runFfmpeg).not.toHaveBeenCalled()

    harness.runtime.resetForSession()
    await harness.runtime.readMediaDimensions('/next-session.webm')
    expect(metadataWarnings()).toHaveLength(2)
  })

  it.each([
    [0, 5_000],
    [250, 250],
    [30_000, 5_000],
  ])(
    'reads dimensions under the post-process lease with timeout %i bounded to %i',
    async (configuredTimeout, expectedTimeout) => {
      const harness = createHarness({
        processing: { ffmpeg: { timeoutMs: configuredTimeout } },
      })
      harness.runFfmpeg.mockImplementation(async (options) => {
        expect(harness.scheduler.acquire).toHaveBeenCalledOnce()
        expect(harness.scheduler.release).not.toHaveBeenCalled()
        options.onStderr?.('Stream #0:0: Video: h264, yuv420p, 802x402')
        return true
      })

      await expect(
        harness.runtime.readMediaDimensions('/video.mp4'),
      ).resolves.toEqual({ width: 802, height: 402 })
      expect(harness.runFfmpeg).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: 'metadata probe',
          timeoutMs: expectedTimeout,
        }),
        harness.processRegistry,
      )
      expect(harness.scheduler.release).toHaveBeenCalledOnce()
    },
  )

  it.each([false, true])(
    'omits dimensions when the probe success is %s but metadata is unavailable',
    async (success) => {
      const harness = createHarness()
      harness.runFfmpeg.mockImplementation(async (options) => {
        options.onStderr?.(
          success ? 'no video stream' : 'Stream #0:0: Video: vp9, 800x600',
        )
        return success
      })
      await expect(
        harness.runtime.readMediaDimensions('/video.webm'),
      ).resolves.toBeUndefined()
      expect(harness.scheduler.release).toHaveBeenCalledOnce()
      expect(harness.log).toHaveBeenCalledWith(
        'warn',
        expect.stringContaining('omitting optional manifest dimensions'),
      )
    },
  )

  it('preserves media when dimension probing throws', async () => {
    const harness = createHarness()
    const failure = new Error('probe failed')
    harness.runFfmpeg.mockRejectedValue(failure)
    await expect(
      harness.runtime.readMediaDimensions('/video.webm'),
    ).resolves.toBeUndefined()
    expect(harness.scheduler.release).toHaveBeenCalledOnce()
    expect(harness.log).toHaveBeenCalledWith(
      'warn',
      expect.stringContaining('preserving media'),
      failure,
    )
  })

  it('does not start a metadata probe without FFmpeg or post-processing capacity', async () => {
    const unavailable = createHarness()
    unavailable.resolveFfmpeg.mockResolvedValue(undefined)
    await expect(
      unavailable.runtime.readMediaDimensions('/video.webm'),
    ).resolves.toBeUndefined()
    expect(unavailable.scheduler.acquire).not.toHaveBeenCalled()
    expect(unavailable.runFfmpeg).not.toHaveBeenCalled()

    const noCapacity = createHarness()
    noCapacity.scheduler.acquire.mockResolvedValue(false)
    await expect(
      noCapacity.runtime.readMediaDimensions('/video.webm'),
    ).resolves.toBeUndefined()
    expect(noCapacity.runFfmpeg).not.toHaveBeenCalled()
    expect(noCapacity.scheduler.release).not.toHaveBeenCalled()
  })

  it('initializes lazily, deduplicates concurrent discovery, and reports the version', async () => {
    const harness = createHarness()
    let finishDiscovery:
      | ((resolved: ResolvedFfmpeg | undefined) => void)
      | undefined
    harness.resolveFfmpeg.mockReturnValue(
      new Promise<ResolvedFfmpeg | undefined>((resolve) => {
        finishDiscovery = (resolved) => {
          resolve(resolved)
        }
      }),
    )

    expect(harness.getCandidates).not.toHaveBeenCalled()
    const first = harness.runtime.ensureReady()
    const second = harness.runtime.ensureReady()
    expect(harness.getCandidates).toHaveBeenCalledOnce()
    expect(harness.resolveFfmpeg).toHaveBeenCalledOnce()

    finishDiscovery?.({ path: '/detected/ffmpeg', version: '7.1' })
    await expect(Promise.all([first, second])).resolves.toEqual([true, true])
    expect(harness.resolveFfmpeg).toHaveBeenCalledWith(['/detected/ffmpeg'])
    expect(harness.onVersion).toHaveBeenCalledWith('7.1')
    expect(harness.log).toHaveBeenCalledWith(
      'info',
      '[WdioPuppeteerVideoService] Using ffmpeg binary: /detected/ffmpeg',
    )

    await expect(harness.runtime.ensureReady()).resolves.toBe(true)
    expect(harness.resolveFfmpeg).toHaveBeenCalledOnce()
  })

  it('probes each candidate it tries once and takes the version from that probe', async () => {
    const harness = createHarness()
    harness.getCandidates.mockReturnValue(['/missing/ffmpeg', '/found/ffmpeg'])
    const probe = vi.fn(
      async (candidate: string): Promise<FfmpegVersionProbe> =>
        candidate === '/found/ffmpeg'
          ? { ran: true, version: '6.1.1' }
          : { ran: false, version: undefined },
    )
    harness.resolveFfmpeg.mockImplementation((candidates) =>
      resolveFirstFfmpeg(candidates, probe),
    )

    await expect(harness.runtime.ensureReady()).resolves.toBe(true)
    await expect(harness.runtime.ensureReady()).resolves.toBe(true)

    expect(probe.mock.calls).toEqual([['/missing/ffmpeg'], ['/found/ffmpeg']])
    expect(harness.runtime.resolvePath()).toBe('/found/ffmpeg')
    expect(harness.onVersion).toHaveBeenCalledExactlyOnceWith('6.1.1')
    expect(harness.runtime.timestampPassthroughArgs).toEqual([
      '-fps_mode',
      'passthrough',
    ])
  })

  it('waits for version reporting and the MP4 probe before any caller sees readiness', async () => {
    const harness = createHarness({ processing: { format: 'mp4' } })
    const reported = createDeferred<void>()
    const probed = createDeferred<boolean>()
    harness.onVersion.mockReturnValueOnce(reported.promise)
    harness.probeDirectMp4.mockReturnValueOnce(probed.promise)
    const first = harness.runtime.ensureReady()
    await vi.waitFor(() => expect(harness.onVersion).toHaveBeenCalledOnce())
    const ready = vi.fn()
    const second = harness.runtime.ensureReady().then(ready)
    reported.resolve()
    await vi.waitFor(() =>
      expect(harness.probeDirectMp4).toHaveBeenCalledOnce(),
    )
    const third = harness.runtime.ensureReady().then(ready)
    await new Promise((resolve) => setImmediate(resolve))
    expect(ready).not.toHaveBeenCalled()
    probed.resolve(false)
    await Promise.all([first, second, third])
    expect(ready.mock.calls).toEqual([[true], [true]])
    expect(harness.runtime.shouldTranscode('mp4')).toBe(true)
    expect(harness.resolveFfmpeg).toHaveBeenCalledOnce()
  })

  it.each(['version', 'probe'])(
    'retries after a %s exception without exposing partial state',
    async (phase) => {
      const harness = createHarness({ processing: { format: 'mp4' } })
      const failing =
        phase === 'version' ? harness.onVersion : harness.probeDirectMp4
      failing.mockRejectedValueOnce(new Error('initialization failed'))
      await expect(harness.runtime.ensureReady()).rejects.toThrow(
        'initialization failed',
      )
      expect(harness.runtime.resolvePath()).toBe('ffmpeg')
      await expect(harness.runtime.ensureReady()).resolves.toBe(true)
      expect(harness.resolveFfmpeg).toHaveBeenCalledTimes(2)
    },
  )

  it('discards the result of an old MP4 probe after reset', async () => {
    const harness = createHarness({ processing: { format: 'mp4' } })
    const oldProbe = createDeferred<boolean>()
    harness.probeDirectMp4.mockReturnValueOnce(oldProbe.promise)
    const stale = harness.runtime.ensureReady()
    await vi.waitFor(() =>
      expect(harness.probeDirectMp4).toHaveBeenCalledOnce(),
    )
    harness.runtime.resetForSession()
    await expect(harness.runtime.ensureReady()).resolves.toBe(true)
    oldProbe.resolve(false)
    await expect(stale).resolves.toBe(false)
    expect(harness.runtime.shouldTranscode('mp4')).toBe(false)
  })

  it('prevents an old version callback from starting a probe or clearing a newer initialization', async () => {
    const harness = createHarness({ processing: { format: 'mp4' } })
    const oldVersion = createDeferred<void>()
    const newVersion = createDeferred<void>()
    harness.onVersion
      .mockReturnValueOnce(oldVersion.promise)
      .mockReturnValueOnce(newVersion.promise)
    const stale = harness.runtime.ensureReady()
    await vi.waitFor(() => expect(harness.onVersion).toHaveBeenCalledOnce())
    harness.runtime.resetForSession()
    const fresh = harness.runtime.ensureReady()
    oldVersion.resolve()
    await expect(stale).resolves.toBe(false)
    expect(harness.probeDirectMp4).not.toHaveBeenCalled()
    const concurrent = harness.runtime.ensureReady()
    newVersion.resolve()
    await expect(Promise.all([fresh, concurrent])).resolves.toEqual([
      true,
      true,
    ])
    expect(harness.resolveFfmpeg).toHaveBeenCalledTimes(2)
    expect(harness.probeDirectMp4).toHaveBeenCalledOnce()
  })

  it('retries discovery after teardown interrupts initialization', async () => {
    const harness = createHarness()
    let finishDiscovery:
      | ((resolved: ResolvedFfmpeg | undefined) => void)
      | undefined
    harness.resolveFfmpeg.mockReturnValueOnce(
      new Promise<ResolvedFfmpeg | undefined>((resolve) => {
        finishDiscovery = resolve
      }),
    )

    const initialization = harness.runtime.ensureReady()
    await harness.runtime.terminateAll()
    finishDiscovery?.({ path: '/detected/ffmpeg', version: '7.1' })
    await expect(initialization).resolves.toBe(false)

    harness.runtime.resumeAfterTeardown()
    await expect(harness.runtime.ensureReady()).resolves.toBe(true)
    expect(harness.resolveFfmpeg).toHaveBeenCalledTimes(2)
  })

  it('resolves discovered, configured, environment, and PATH binaries in order', async () => {
    const configured = createHarness(
      { processing: { ffmpeg: { path: ' /configured/ffmpeg ' } } },
      { FFMPEG_PATH: ' /environment/ffmpeg ' },
    )
    expect(configured.runtime.resolvePath()).toBe('/configured/ffmpeg')
    await configured.runtime.ensureReady()
    expect(configured.runtime.resolvePath()).toBe('/detected/ffmpeg')
    expect(configured.getCandidates).toHaveBeenCalledWith(
      '/configured/ffmpeg',
      '/environment/ffmpeg',
    )

    const environmentOnly = createHarness({}, { FFMPEG_PATH: ' /env/ffmpeg ' })
    expect(environmentOnly.runtime.resolvePath()).toBe('/env/ffmpeg')
    expect(createHarness().runtime.resolvePath()).toBe('ffmpeg')
  })

  it('reports an unavailable binary once and does not repeat failed discovery', async () => {
    const harness = createHarness(
      { processing: { ffmpeg: { path: '/missing/ffmpeg' } } },
      { FFMPEG_PATH: '/also/missing' },
    )
    harness.getCandidates.mockReturnValue([
      '/missing/ffmpeg',
      '/also/missing',
      'ffmpeg',
    ])
    harness.resolveFfmpeg.mockResolvedValue(undefined)

    await expect(harness.runtime.ensureReady()).resolves.toBe(false)
    await expect(harness.runtime.ensureReady()).resolves.toBe(false)
    expect(harness.resolveFfmpeg).toHaveBeenCalledOnce()
    expect(harness.log).toHaveBeenCalledWith(
      'warn',
      expect.stringContaining(
        'Configured processing.ffmpeg.path: /missing/ffmpeg. Checked candidates: /missing/ffmpeg, /also/missing, ffmpeg.',
      ),
    )
    expect(
      harness.log.mock.calls.filter(([, message]) =>
        message.includes('FFmpeg is required but unavailable'),
      ),
    ).toHaveLength(1)
  })

  it('handles unavailable default discovery and an absent version', async () => {
    const unavailable = createHarness()
    unavailable.getCandidates.mockReturnValue([])
    unavailable.resolveFfmpeg.mockResolvedValue(undefined)
    await unavailable.runtime.ensureReady()
    expect(unavailable.log).toHaveBeenCalledWith(
      'warn',
      expect.stringContaining(
        'No processing.ffmpeg.path was provided. Install FFmpeg and make it available',
      ),
    )

    const unversioned = createHarness()
    unversioned.resolveFfmpeg.mockResolvedValue({
      path: '/detected/ffmpeg',
      version: undefined,
    })
    await unversioned.runtime.ensureReady()
    expect(unversioned.onVersion).not.toHaveBeenCalled()
  })

  it('resets only per-session discovery state', async () => {
    const harness = createHarness({ processing: { format: 'mp4' } })
    harness.probeDirectMp4.mockResolvedValue(false)

    await harness.runtime.ensureReady()
    expect(harness.runtime.shouldTranscode('mp4')).toBe(true)
    harness.runtime.resetForSession()
    await harness.runtime.ensureReady()

    expect(harness.resolveFfmpeg).toHaveBeenCalledTimes(2)
    expect(harness.probeDirectMp4).toHaveBeenCalledTimes(2)
    expect(
      harness.log.mock.calls.filter(([, message]) =>
        message.includes('Falling back to MP4 transcode mode'),
      ),
    ).toHaveLength(1)
  })

  it('passes execution state to the runner and marks spawn failures unavailable', async () => {
    const harness = createHarness({
      processing: { ffmpeg: { timeoutMs: 321 } },
    })
    await harness.runtime.ensureReady()
    harness.runFfmpeg.mockImplementation(async (options) => {
      options.markUnavailable()
      options.warnMissing('spawn failed')
      options.warnMissing('duplicate failure')
      return false
    })

    await expect(harness.runtime.run(['-version'], 'test probe')).resolves.toBe(
      false,
    )
    expect(harness.runFfmpeg).toHaveBeenCalledWith(
      expect.objectContaining({
        args: ['-version'],
        available: true,
        ffmpegPath: '/detected/ffmpeg',
        operation: 'test probe',
        timeoutMs: 321,
      }),
      harness.processRegistry,
    )
    await expect(harness.runtime.ensureReady()).resolves.toBe(false)
    expect(
      harness.log.mock.calls.filter(([, message]) =>
        message.includes('FFmpeg is required but unavailable'),
      ),
    ).toHaveLength(1)
  })

  it('does not transcode webm or probe direct MP4 support', async () => {
    const harness = createHarness()
    await harness.runtime.ensureReady()

    expect(harness.runtime.shouldTranscode('webm')).toBe(false)
    expect(harness.runtime.shouldTranscode('mp4')).toBe(false)
    expect(harness.probeDirectMp4).not.toHaveBeenCalled()
    expect(harness.scheduler.acquire).not.toHaveBeenCalled()
  })

  it('honors explicit transcode configuration without probing', async () => {
    const harness = createHarness({
      processing: {
        format: 'mp4',
        mp4Mode: 'auto',
        transcode: { enabled: true },
      },
    })
    await harness.runtime.ensureReady()

    expect(harness.runtime.shouldTranscode('mp4')).toBe(true)
    expect(harness.probeDirectMp4).not.toHaveBeenCalled()
  })

  it('honors transcode mode without probing', async () => {
    const harness = createHarness({
      processing: { format: 'mp4', mp4Mode: 'transcode' },
    })
    await harness.runtime.ensureReady()

    expect(harness.runtime.shouldTranscode('mp4')).toBe(true)
    expect(harness.probeDirectMp4).not.toHaveBeenCalled()
    expect(harness.log).toHaveBeenCalledWith(
      'info',
      '[WdioPuppeteerVideoService] MP4 strategy is set to transcode mode.',
    )
  })

  it('keeps direct mode when capability probing fails', async () => {
    const harness = createHarness({
      processing: { format: 'mp4', mp4Mode: 'direct' },
    })
    harness.probeDirectMp4.mockImplementation(async (_path, options) => {
      options?.onProbeFailure?.('unsupported muxer')
      return false
    })
    await harness.runtime.ensureReady()

    expect(harness.runtime.shouldTranscode('mp4')).toBe(false)
    expect(harness.scheduler.acquire).toHaveBeenCalledOnce()
    expect(harness.scheduler.release).toHaveBeenCalledOnce()
    expect(harness.log).toHaveBeenCalledWith(
      'debug',
      '[WdioPuppeteerVideoService] Direct MP4 probe failed: unsupported muxer',
    )
    expect(harness.log).toHaveBeenCalledWith(
      'warn',
      expect.stringContaining('MP4 strategy is `direct`'),
    )
  })

  it('uses direct MP4 when the capability probe succeeds', async () => {
    const harness = createHarness({ processing: { format: 'mp4' } })
    await harness.runtime.ensureReady()

    expect(harness.runtime.shouldTranscode('mp4')).toBe(false)
    expect(harness.log).toHaveBeenCalledWith(
      'info',
      '[WdioPuppeteerVideoService] Detected ffmpeg support for direct MP4 recording.',
    )
  })

  it('falls back to transcode when auto-mode probing or slot acquisition fails', async () => {
    const failedProbe = createHarness({ processing: { format: 'mp4' } })
    failedProbe.probeDirectMp4.mockResolvedValue(false)
    await failedProbe.runtime.ensureReady()
    expect(failedProbe.runtime.shouldTranscode('mp4')).toBe(true)

    const noCapacity = createHarness({
      processing: { format: 'mp4' },
      concurrency: {
        postProcessStartMode: 'fast-fail',
        postProcessStartTimeoutMs: 456,
      },
    })
    noCapacity.scheduler.acquire.mockResolvedValue(false)
    await noCapacity.runtime.ensureReady()
    expect(noCapacity.runtime.shouldTranscode('mp4')).toBe(true)
    expect(noCapacity.probeDirectMp4).not.toHaveBeenCalled()
    expect(noCapacity.log).toHaveBeenCalledWith(
      'warn',
      expect.stringContaining('within 456ms'),
    )
  })

  it('does not claim a fast-fail timeout in blocking mode', async () => {
    const harness = createHarness()
    harness.scheduler.acquire.mockResolvedValue(false)
    await harness.runtime.withPostProcessSlot('merge', async () => true)
    expect(harness.log).toHaveBeenCalledWith(
      'warn',
      expect.stringContaining('Unable to start merge because'),
    )
  })

  it('releases post-processing capacity after success and failure', async () => {
    const harness = createHarness()
    const task = vi.fn(async () => 'done')
    await expect(
      harness.runtime.withPostProcessSlot('transcode', task),
    ).resolves.toBe('done')
    expect(harness.scheduler.release).toHaveBeenCalledOnce()

    await expect(
      harness.runtime.withPostProcessSlot('merge', async () => {
        throw new Error('merge failed')
      }),
    ).rejects.toThrow('merge failed')
    expect(harness.scheduler.release).toHaveBeenCalledTimes(2)
  })

  it.each(['transcode', 'merge', 'direct MP4 capability probe'])(
    'reports operational acquisition failure for %s without starting work or reporting contention',
    async (operation) => {
      const harness = createHarness()
      const failure = Object.assign(new Error('lease directory denied'), {
        code: 'EACCES',
      })
      harness.scheduler.acquire.mockRejectedValue(failure)
      const task = vi.fn(async () => 'unexpected work')

      await expect(
        harness.runtime.withPostProcessSlot(operation, task),
      ).resolves.toBeUndefined()
      expect(harness.scheduler.acquire).toHaveBeenCalledOnce()
      expect(task).not.toHaveBeenCalled()
      expect(harness.scheduler.release).not.toHaveBeenCalled()
      expect(harness.log).toHaveBeenCalledExactlyOnceWith(
        'warn',
        `[WdioPuppeteerVideoService] Failed to acquire post-processing capacity for ${operation}:`,
        failure,
      )
    },
  )

  it('creates an independently owned scheduler for every concurrent operation', async () => {
    const harness = createHarness()
    const firstScheduler = createScheduler()
    const secondScheduler = createScheduler()
    harness.createPostProcessSlotScheduler
      .mockReturnValueOnce(
        firstScheduler as unknown as PostProcessSlotScheduler,
      )
      .mockReturnValueOnce(
        secondScheduler as unknown as PostProcessSlotScheduler,
      )
    const firstGate = createDeferred<void>()
    const secondGate = createDeferred<void>()

    const first = harness.runtime.withPostProcessSlot('first', async () => {
      await firstGate.promise
      return 'first'
    })
    const second = harness.runtime.withPostProcessSlot('second', async () => {
      await secondGate.promise
      return 'second'
    })
    await vi.waitFor(() => {
      expect(firstScheduler.acquire).toHaveBeenCalledOnce()
      expect(secondScheduler.acquire).toHaveBeenCalledOnce()
    })
    firstGate.resolve()
    secondGate.resolve()

    await expect(Promise.all([first, second])).resolves.toEqual([
      'first',
      'second',
    ])
    expect(firstScheduler.release).toHaveBeenCalledOnce()
    expect(secondScheduler.release).toHaveBeenCalledOnce()
  })

  it('terminates registered processes and releases every held operation slot', async () => {
    const harness = createHarness()
    const terminate = vi.fn()
    harness.processRegistry.register({ terminate })

    const taskGate = createDeferred<void>()
    const runningTask = harness.runtime.withPostProcessSlot(
      'held operation',
      async () => {
        await taskGate.promise
      },
    )
    await vi.waitFor(() => {
      expect(harness.scheduler.acquire).toHaveBeenCalledOnce()
    })

    await harness.runtime.terminateAll()
    expect(terminate).toHaveBeenCalledOnce()

    await harness.runtime.releaseHeldPostProcessSlots()
    expect(harness.scheduler.release).toHaveBeenCalledOnce()
    taskGate.resolve()
    await runningTask
    expect(harness.scheduler.release).toHaveBeenCalledOnce()
  })

  it('rejects work that arrives during teardown and releases a late slot', async () => {
    const harness = createHarness()
    await harness.runtime.ensureReady()
    let finishAcquire: ((acquired: boolean) => void) | undefined
    harness.scheduler.acquire.mockReturnValue(
      new Promise<boolean>((resolve) => {
        finishAcquire = resolve
      }),
    )
    const lateTask = vi.fn(async () => 'late-result')
    const waitingForSlot = harness.runtime.withPostProcessSlot(
      'late transcode',
      lateTask,
    )

    await harness.runtime.terminateAll()
    await expect(harness.runtime.ensureReady()).resolves.toBe(false)
    await expect(harness.runtime.run(['-version'], 'late probe')).resolves.toBe(
      false,
    )
    await expect(
      harness.runtime.withPostProcessSlot('rejected merge', lateTask),
    ).resolves.toBeUndefined()
    expect(harness.runFfmpeg).not.toHaveBeenCalled()

    finishAcquire?.(true)
    await expect(waitingForSlot).resolves.toBeUndefined()
    expect(lateTask).not.toHaveBeenCalled()
    expect(harness.scheduler.release).toHaveBeenCalledOnce()

    harness.runtime.resumeAfterTeardown()
    await expect(
      harness.runtime.run(['-version'], 'resumed probe'),
    ).resolves.toBe(true)
    expect(harness.runFfmpeg).toHaveBeenCalledOnce()
  })
})

describe('FfmpegRuntime cancellable admission', () => {
  const pendingGrant = (harness: ReturnType<typeof createHarness>) => {
    const grant = createDeferred<boolean>()
    harness.scheduler.acquire.mockReturnValue(grant.promise)
    return grant
  }

  it('runs the task when a slot is granted within the wait', async () => {
    const harness = createHarness()
    const task = vi.fn(async () => 'encoded')

    await expect(
      harness.runtime.withPostProcessSlot('spool encode', task, {
        signal: new AbortController().signal,
        waitMs: 1_000,
      }),
    ).resolves.toBe('encoded')
    expect(task).toHaveBeenCalledOnce()
    expect(harness.scheduler.release).toHaveBeenCalledOnce()
  })

  it('stops waiting at the wait limit and releases a later grant unused', async () => {
    vi.useFakeTimers()
    try {
      const harness = createHarness()
      const grant = pendingGrant(harness)
      const task = vi.fn(async () => 'encoded')

      const waiting = harness.runtime.withPostProcessSlot(
        'spool encode',
        task,
        {
          signal: new AbortController().signal,
          waitMs: 30_000,
        },
      )
      await vi.advanceTimersByTimeAsync(30_000)
      await expect(waiting).resolves.toBeUndefined()
      expect(harness.log).toHaveBeenCalledWith(
        'warn',
        '[WdioPuppeteerVideoService] Unable to start spool encode within 30000ms because post-processing capacity is exhausted.',
      )

      grant.resolve(true)
      await vi.waitFor(() => {
        expect(harness.scheduler.release).toHaveBeenCalledOnce()
      })
      expect(task).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops waiting when cancelled and releases a later grant unused', async () => {
    const harness = createHarness()
    const grant = pendingGrant(harness)
    const task = vi.fn(async () => 'encoded')
    const controller = new AbortController()

    const waiting = harness.runtime.withPostProcessSlot('spool encode', task, {
      signal: controller.signal,
      waitMs: 60_000,
    })
    controller.abort()
    await expect(waiting).resolves.toBeUndefined()
    grant.resolve(true)
    await vi.waitFor(() => {
      expect(harness.scheduler.release).toHaveBeenCalledOnce()
    })
    expect(task).not.toHaveBeenCalled()
    // A cancellation is not a capacity problem.
    expect(harness.log).not.toHaveBeenCalled()
  })

  it('logs a failed release of a late grant without rejecting an unobserved promise', async () => {
    const harness = createHarness()
    const grant = pendingGrant(harness)
    const failure = new Error('release failed')
    harness.scheduler.release.mockRejectedValueOnce(failure)
    const controller = new AbortController()
    const waiting = harness.runtime.withPostProcessSlot(
      'spool encode',
      async () => true,
      {
        signal: controller.signal,
        waitMs: 1000,
      },
    )
    controller.abort()
    await waiting
    grant.resolve(true)
    await new Promise((resolve) => setImmediate(resolve))
    expect(harness.log).toHaveBeenCalledWith(
      'warn',
      expect.stringContaining('release'),
      failure,
    )
  })

  it('cancels the slot wait itself when the admission ends', async () => {
    vi.useFakeTimers()
    try {
      const expired = createHarness()
      pendingGrant(expired)
      const expiring = expired.runtime.withPostProcessSlot(
        'spool encode',
        async () => 'never',
        { signal: new AbortController().signal, waitMs: 30_000 },
      )
      const expiredWait = expired.scheduler.acquire.mock.calls[0]?.[0]
      expect(expiredWait?.signal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(30_000)
      await expect(expiring).resolves.toBeUndefined()
      expect(expiredWait?.signal?.aborted).toBe(true)

      const cancelled = createHarness()
      pendingGrant(cancelled)
      const controller = new AbortController()
      const cancelling = cancelled.runtime.withPostProcessSlot(
        'spool encode',
        async () => 'never',
        { signal: controller.signal, waitMs: 30_000 },
      )
      controller.abort()
      await expect(cancelling).resolves.toBeUndefined()
      expect(
        cancelled.scheduler.acquire.mock.calls[0]?.[0]?.signal?.aborted,
      ).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('releases nothing for a late refusal or a late storage error', async () => {
    const harness = createHarness()
    const refusal = pendingGrant(harness)
    const controller = new AbortController()
    const refused = harness.runtime.withPostProcessSlot(
      'spool encode',
      async () => 'never',
      { signal: controller.signal, waitMs: 60_000 },
    )
    controller.abort()
    await expect(refused).resolves.toBeUndefined()
    refusal.resolve(false)

    const failing = createDeferred<boolean>()
    harness.scheduler.acquire.mockReturnValue(
      failing.promise.then(() => {
        throw new Error('lease storage failed')
      }),
    )
    const second = new AbortController()
    const storage = harness.runtime.withPostProcessSlot(
      'spool encode',
      async () => 'never',
      { signal: second.signal, waitMs: 60_000 },
    )
    second.abort()
    await expect(storage).resolves.toBeUndefined()
    failing.resolve(true)
    await new Promise((resolve) => setImmediate(resolve))

    expect(harness.scheduler.release).not.toHaveBeenCalled()
  })

  it('never asks for a slot once cancelled', async () => {
    const harness = createHarness()
    const controller = new AbortController()
    controller.abort()

    await expect(
      harness.runtime.withPostProcessSlot('spool encode', async () => 'x', {
        signal: controller.signal,
        waitMs: 1_000,
      }),
    ).resolves.toBeUndefined()
    expect(harness.scheduler.acquire).not.toHaveBeenCalled()
  })

  it('checks the signal again when a slot is granted in time', async () => {
    const harness = createHarness()
    const controller = new AbortController()
    harness.scheduler.acquire.mockImplementation(async () => {
      // Cancelled in the same turn the slot is granted.
      controller.abort()
      return true
    })
    const task = vi.fn(async () => 'encoded')

    await expect(
      harness.runtime.withPostProcessSlot('spool encode', task, {
        signal: controller.signal,
        waitMs: 1_000,
      }),
    ).resolves.toBeUndefined()
    expect(task).not.toHaveBeenCalled()
    expect(harness.scheduler.release).toHaveBeenCalledOnce()
  })

  it('passes a result callback and a signal through to the runner', async () => {
    const harness = createHarness()
    await harness.runtime.ensureReady()
    const onResult = vi.fn()
    const { signal } = new AbortController()

    await harness.runtime.run(['-i', 'spool.mkv'], 'spool encode', {
      onResult,
      signal,
    })

    expect(harness.runFfmpeg).toHaveBeenCalledWith(
      expect.objectContaining({ onResult, operation: 'spool encode', signal }),
      harness.processRegistry,
    )
    expect(harness.runtime.isAcceptingWork).toBe(true)
    await harness.runtime.terminateAll()
    expect(harness.runtime.isAcceptingWork).toBe(false)
  })
})
