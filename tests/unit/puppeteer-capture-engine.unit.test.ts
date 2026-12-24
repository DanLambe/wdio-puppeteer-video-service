import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Page, Viewport } from 'puppeteer-core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type ClockBoundary,
  type FileSystemBoundary,
  nodeFileSystem,
  systemClock,
} from '../../src/service/boundaries.js'
import {
  type StartScreencastOptions,
  startScreencast,
} from '../../src/service/capture.js'
import { CaptureSession } from '../../src/service/capture-session.js'
import type { ActiveSegment } from '../../src/service/constants.js'
import { FfmpegCloseUnconfirmedError } from '../../src/service/ffmpeg-outcome.js'
import { resolveServiceConfiguration } from '../../src/service/options.js'
import { PAGE_MARKER_PROPERTY } from '../../src/service/page-lookup.js'
import {
  type CaptureWindowOperations,
  PuppeteerCaptureEngine,
} from '../../src/service/puppeteer-capture-engine.js'
import type {
  FfmpegResult,
  ScreencastOutput,
  ScreencastQueueStats,
  ScreencastRecorder,
} from '../../src/service/screencast-recorder.js'
import {
  DEFAULT_SPOOL_LIMITS,
  SpoolBudget,
} from '../../src/service/spool-budget.js'
import type { PromotionPlan } from '../../src/service/spool-promotion.js'

interface FakeRecorder {
  abort: ReturnType<typeof vi.fn<() => Promise<void>>>
  output: ScreencastOutput
  ffmpegResult: FfmpegResult
  frameCount: number
  incompleteReason: string | undefined
  queueStats: ScreencastQueueStats
  stop: ReturnType<typeof vi.fn<() => Promise<void>>>
}

// FFmpeg writes the segment file itself; the engine never streams into it.
const encode = async (filePath: string, bytes: string): Promise<void> => {
  await fs.appendFile(filePath, bytes)
}

const lockedError = (code: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`${code}: resource busy or locked, unlink`), {
    code,
  })

const idleQueueStats: ScreencastQueueStats = {
  highWaterBlocks: 0,
  highWaterBytes: 0,
  highWaterLagSeconds: 0,
  pendingBlocks: 0,
  pendingBytes: 0,
}

const tempDirs: string[] = []

const createTempDir = async (): Promise<string> => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'capture-engine-'))
  tempDirs.push(tempDir)
  return tempDir
}

const createRecorder = (): FakeRecorder => ({
  abort: vi.fn(async () => {}),
  frameCount: 1,
  output: { kind: 'encoded' as const },
  ffmpegResult: { code: 0, diagnostic: '', signal: null },
  incompleteReason: undefined,
  queueStats: idleQueueStats,
  stop: vi.fn(async () => {}),
})

const createHarness = (
  options: {
    clock?: ClockBoundary
    connectError?: Error
    fileSystem?: FileSystemBoundary
    framePriming?: boolean
    recorder?: FakeRecorder
    reserveOutput?: (plannedPath: string) => Promise<string>
    sessionToken?: string
  } = {},
) => {
  const session = new CaptureSession()
  const recorder = options.recorder ?? createRecorder()
  const descriptors: Array<PropertyDescriptor | undefined> = []
  const markerIds: string[] = []
  const page = {
    bringToFront: vi.fn(async () => {}),
    evaluate: vi.fn(
      async (callback: (property: string) => unknown, property: string) => {
        descriptors.push(Object.getOwnPropertyDescriptor(globalThis, property))
        return callback(property)
      },
    ),
    setViewport: vi.fn(async () => {}),
    viewport: vi.fn(() => ({ height: 600, width: 800 })),
  } as unknown as Page
  const puppeteerBrowser = {
    connected: true,
    pages: vi.fn(async () => [page]),
  }
  const connectPuppeteer = vi.fn(async () => {
    if (options.connectError) {
      throw options.connectError
    }
    return puppeteerBrowser as never
  })
  const browser = {
    capabilities: {
      browserName: 'chrome',
      webSocketUrl: 'ws://localhost/bidi',
    },
    execute: vi.fn(
      async (
        callback: (property: string, id: string) => void,
        property: string,
        id: string,
      ) => {
        markerIds.push(id)
        callback(property, id)
      },
    ),
    getWindowHandle: vi.fn(async () => 'window-1'),
    getWindowHandles: vi.fn(async () => ['window-1']),
    options: { hostname: 'localhost' },
  }
  session.setBrowser(browser as never)
  const failures: string[] = []
  const logs: Array<{ level: string; message: string }> = []
  const protocols: string[] = []
  let uuidIndex = 0
  const capture = resolveServiceConfiguration({
    capture: { framePriming: options.framePriming ?? false },
  }).options.capture
  const startScreencast = vi.fn(
    async (_page: Page, _options: StartScreencastOptions) => recorder as never,
  )
  const engine = new PuppeteerCaptureEngine({
    capture,
    clock: options.clock ?? systemClock,
    connectPuppeteer,
    fileSystem: options.fileSystem ?? nodeFileSystem,
    getSessionToken: () => options.sessionToken ?? 'session-token',
    log: (level, message) => {
      logs.push({ level, message })
    },
    onConnectionFailure: (reason) => {
      failures.push(reason)
    },
    onProtocolChanged: (protocol) => {
      protocols.push(protocol)
    },
    ...(options.reserveOutput ? { reserveOutput: options.reserveOutput } : {}),
    session,
    startScreencast,
    uuid: () => {
      uuidIndex += 1
      return `uuid-${uuidIndex.toString()}`
    },
  })

  return {
    browser,
    connectPuppeteer,
    descriptors,
    engine,
    failures,
    logs,
    markerIds,
    page,
    protocols,
    puppeteerBrowser,
    recorder,
    session,
    startScreencast,
  }
}

// Give the harness page what frame priming touches. The recorder has received
// the screencast's initial frame when it starts; `onWarmup` decides which
// priming warmups deliver another.
const attachFramePage = (
  harness: ReturnType<typeof createHarness>,
  onWarmup: (warmup: number, recorder: FakeRecorder) => void,
): { warmups: () => number } => {
  let warmups = 0
  Object.assign(harness.page, {
    screenshot: async () => new Uint8Array(),
    setViewport: vi.fn(async (viewport: Viewport | null) => {
      if (viewport?.width === 801) {
        warmups += 1
        onWarmup(warmups, harness.recorder)
      }
    }),
  })
  harness.startScreencast.mockImplementation(async () => {
    harness.recorder.frameCount = 1
    return harness.recorder as never
  })
  return { warmups: () => warmups }
}
const createAdvancingClock = (): ClockBoundary => {
  let now = 0
  return {
    clearInterval: () => {},
    clearTimeout: () => {},
    delay: async (milliseconds) => {
      now += milliseconds
    },
    now: () => now,
    queueMicrotask,
    setInterval: () => ({}) as NodeJS.Timeout,
    setTimeout: () => ({}) as NodeJS.Timeout,
  }
}

const startCapture = async (
  harness: ReturnType<typeof createHarness>,
  outputPath: string,
) => {
  harness.session.beginRecording('checkout')
  return harness.engine.startCapture({
    createOutput: async () => {
      await fs.writeFile(outputPath, '')
      return {
        outputFormat: 'webm',
        outputPath,
        recordingFormat: 'webm',
        recordingPath: outputPath,
        transcodeEnabled: false,
      }
    },
    ffmpegPath: 'ffmpeg.exe',
    transcodeOptions: { deleteOriginal: true },
  })
}

afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  Reflect.deleteProperty(globalThis, PAGE_MARKER_PROPERTY)
  await Promise.all(
    tempDirs
      .splice(0)
      .map((tempDir) => fs.rm(tempDir, { force: true, recursive: true })),
  )
})

describe('Puppeteer capture engine', () => {
  it('connects once and uses unique non-enumerable page markers', async () => {
    const harness = createHarness()

    await expect(harness.engine.preparePage()).resolves.toMatchObject({
      page: harness.page,
      windowHandle: 'window-1',
    })
    await expect(harness.engine.preparePage()).resolves.toBeDefined()

    expect(harness.connectPuppeteer).toHaveBeenCalledOnce()
    expect(harness.descriptors).toHaveLength(2)
    expect(
      harness.descriptors.every(
        (descriptor) => descriptor?.enumerable === false,
      ),
    ).toBe(true)
    expect(harness.markerIds[0]).not.toBe(harness.markerIds[2])
    expect(Reflect.has(globalThis, PAGE_MARKER_PROPERTY)).toBe(false)
    expect(harness.session.protocol).toBe('bidi+cdp')
    expect(harness.protocols).toEqual(['bidi+cdp'])
  })

  it('classifies connection failures and leaves the session unsupported', async () => {
    const harness = createHarness({
      connectError: new Error('CDP unavailable'),
    })

    await expect(harness.engine.preparePage()).resolves.toBeUndefined()

    expect(harness.failures[0]).toContain('CDP endpoint')
    expect(harness.session.puppeteerBrowser).toBeUndefined()
    expect(harness.session.protocol).toBe('unsupported')
    expect(harness.protocols).toEqual(['unsupported'])
  })

  it('skips page lookup when no WDIO browser is attached', async () => {
    const harness = createHarness()
    harness.session.clearBrowser()

    await expect(harness.engine.preparePage()).resolves.toBeUndefined()

    expect(harness.connectPuppeteer).not.toHaveBeenCalled()
  })

  it('reconnects a disconnected Puppeteer browser and classifies classic WebDriver', async () => {
    const harness = createHarness()
    Reflect.deleteProperty(harness.browser.capabilities, 'webSocketUrl')
    harness.session.setConnection(
      { ...harness.puppeteerBrowser, connected: false } as never,
      'bidi+cdp',
    )

    await expect(harness.engine.preparePage()).resolves.toBeDefined()

    expect(harness.connectPuppeteer).toHaveBeenCalledOnce()
    expect(harness.session.protocol).toBe('classic+cdp')
    expect(harness.logs.at(-1)?.message).toContain('classic WebDriver')
  })

  it('bounds missing-page lookup and skips output creation', async () => {
    let now = 0
    const clock: ClockBoundary = {
      ...systemClock,
      delay: vi.fn(async (milliseconds: number) => {
        now += milliseconds
      }),
      now: () => now,
    }
    const harness = createHarness({ clock })
    harness.puppeteerBrowser.pages.mockResolvedValue([])
    harness.session.beginRecording('missing-page')
    const createOutput = vi.fn(async () => {
      throw new Error('output must not be created')
    })

    await expect(
      harness.engine.startCapture({
        createOutput,
        ffmpegPath: 'ffmpeg.exe',
        transcodeOptions: { deleteOriginal: true },
      }),
    ).resolves.toEqual({ started: false })

    expect(createOutput).not.toHaveBeenCalled()
    expect(harness.logs.at(-1)?.message).toContain(
      'Could not find puppeteer page match',
    )
  })

  it('uses a pending marker token and contains marker cleanup failures', async () => {
    const harness = createHarness({ sessionToken: '' })
    const execute = harness.browser.execute.getMockImplementation()
    if (!execute) {
      throw new Error('Expected execute implementation')
    }
    harness.browser.execute
      .mockImplementationOnce(execute)
      .mockRejectedValueOnce(new Error('target closed during cleanup'))

    await expect(harness.engine.preparePage()).resolves.toBeDefined()

    expect(harness.markerIds[0]).toContain('wdio-video-pending-')
  })

  it('gives the encoder an absolute path for a relative output directory', async () => {
    const tempDir = await createTempDir()
    const absolutePath = path.join(tempDir, 'capture.webm')
    const relativePath = path.relative(process.cwd(), absolutePath)
    const harness = createHarness()

    await expect(startCapture(harness, relativePath)).resolves.toEqual({
      started: true,
    })
    expect(harness.startScreencast).toHaveBeenCalledWith(
      harness.page,
      expect.objectContaining({ outputPath: absolutePath }),
    )
    await encode(absolutePath, 'recorded-bytes')
    const stopped = await harness.engine.stopCapture()

    // The segment keeps the path it was planned with.
    expect(stopped.segment?.recordingPath).toBe(relativePath)
  })

  it('has the encoder write its reserved segment file and returns a clean stopped capture', async () => {
    const tempDir = await createTempDir()
    const outputPath = path.join(tempDir, 'capture.webm')
    const harness = createHarness()

    await expect(startCapture(harness, outputPath)).resolves.toEqual({
      started: true,
    })
    // The encoder gets the path itself: a file it can seek in carries the
    // recording's duration and seek index.
    expect(harness.startScreencast).toHaveBeenCalledWith(
      harness.page,
      expect.objectContaining({ format: 'webm', outputPath }),
    )
    await encode(outputPath, 'recorded-bytes')
    const stopped = await harness.engine.stopCapture()

    expect(stopped.streamOk).toBe(true)
    expect(stopped.segment?.recordingPath).toBe(outputPath)
    expect(harness.session.hasCapture).toBe(false)
    // A kept segment waits for a frame still on its way.
    expect(harness.recorder.stop).toHaveBeenCalledWith({})
    await expect(fs.readFile(outputPath, 'utf8')).resolves.toBe(
      'recorded-bytes',
    )
  })

  it('bounds screencast startup paints with the engine clock', async () => {
    const tempDir = await createTempDir()
    const clock = createAdvancingClock()
    const harness = createHarness({ clock })

    await startCapture(harness, path.join(tempDir, 'capture.webm'))

    expect(harness.startScreencast).toHaveBeenCalledWith(
      harness.page,
      expect.objectContaining({ clock }),
    )
  })

  it('terminates the encoder instead of draining it for a discarded recording', async () => {
    const tempDir = await createTempDir()
    const outputPath = path.join(tempDir, 'capture.webm')
    const harness = createHarness()
    await expect(startCapture(harness, outputPath)).resolves.toEqual({
      started: true,
    })
    await encode(outputPath, 'partial-bytes')
    // FFmpeg holds the file open until it has closed; Windows cannot delete
    // it before then.
    const aborted = Promise.withResolvers<void>()
    harness.recorder.abort.mockReturnValue(aborted.promise)

    const stopping = harness.engine.stopCapture({ discard: true })
    await vi.waitFor(() => expect(harness.recorder.abort).toHaveBeenCalled())
    await new Promise((resolve) => setImmediate(resolve))
    await expect(fs.readFile(outputPath, 'utf8')).resolves.toBe('partial-bytes')
    aborted.resolve()
    const stopped = await stopping

    // Retention already decided nothing will read this file. A graceful stop
    // would drain whatever is still queued, flush, and finish writing bytes
    // that are deleted moments later. Encoding already done during the test is
    // not reclaimed; this removes the tail.
    expect(harness.recorder.abort).toHaveBeenCalledOnce()
    expect(harness.recorder.stop).not.toHaveBeenCalled()
    // A healthy discard is not a failure, and the abort is not one either.
    expect(stopped).toEqual({
      capturedSeconds: expect.any(Number),
      segment: undefined,
      streamOk: true,
    })
    expect(harness.session.hasCapture).toBe(false)
    await expect(fs.access(outputPath)).rejects.toThrow()
    expect(harness.logs.filter(({ level }) => level === 'warn')).toEqual([])
  })

  it.each([
    ['before the discard', false],
    ['by the abort that discards it', true],
  ])(
    'carries a capture failure known %s past the discarded media',
    async (_label, reportedByAbort) => {
      const tempDir = await createTempDir()
      const outputPath = path.join(tempDir, 'capture.webm')
      const harness = createHarness()
      await startCapture(harness, outputPath)
      const reason = reportedByAbort
        ? 'FFmpeg exited with code 0 before the recording was stopped.'
        : 'The encoder fell behind the screencast (1024 frames waiting for the encoder reached the limit of 1024); capture stopped after 40.0s to bound memory.'
      harness.recorder.queueStats = {
        ...idleQueueStats,
        highWaterBlocks: 1_024,
      }
      if (reportedByAbort) {
        // The encoder exited just before retention discarded the recording;
        // the abort notices the exit its close event has not reported yet.
        harness.recorder.abort.mockImplementation(async () => {
          harness.recorder.incompleteReason = reason
        })
      } else {
        harness.recorder.incompleteReason = reason
      }

      await expect(
        harness.engine.stopCapture({ discard: true }),
      ).resolves.toEqual({
        capturedSeconds: expect.any(Number),
        incompleteReason: reason,
        segment: undefined,
        streamOk: true,
      })
      // Still discarded fast: the failure travels with the result instead.
      expect(harness.recorder.stop).not.toHaveBeenCalled()
      await expect(fs.access(outputPath)).rejects.toThrow()
      expect(harness.logs).toEqual([
        expect.objectContaining({ level: 'info' }),
        {
          level: 'debug',
          message:
            '[WdioPuppeteerVideoService] Encoder queue high-water: 1024 frames, 0.0 MiB, 0.00s behind capture.',
        },
      ])
    },
  )

  it('still drains the encoder when the recording is kept', async () => {
    const tempDir = await createTempDir()
    const outputPath = path.join(tempDir, 'capture.webm')
    const harness = createHarness()
    await expect(startCapture(harness, outputPath)).resolves.toEqual({
      started: true,
    })
    await encode(outputPath, 'recorded-bytes')

    const stopped = await harness.engine.stopCapture({ discard: false })

    expect(harness.recorder.stop).toHaveBeenCalledOnce()
    expect(harness.recorder.abort).not.toHaveBeenCalled()
    expect(stopped.streamOk).toBe(true)
    await expect(fs.readFile(outputPath, 'utf8')).resolves.toBe(
      'recorded-bytes',
    )
  })

  it('clears and unreferences the stop deadline after clean completion', async () => {
    const tempDir = await createTempDir()
    const outputPath = path.join(tempDir, 'capture.webm')
    const timers: Array<{ unref: ReturnType<typeof vi.fn> }> = []
    const clearTimeout = vi.fn()
    const clock: ClockBoundary = {
      ...systemClock,
      clearTimeout,
      setTimeout: vi.fn(() => {
        const timer = { unref: vi.fn() }
        timers.push(timer)
        return timer as unknown as NodeJS.Timeout
      }),
    }
    const harness = createHarness({ clock })

    await startCapture(harness, outputPath)
    await encode(outputPath, 'recorded-bytes')
    await expect(harness.engine.stopCapture()).resolves.toMatchObject({
      streamOk: true,
    })

    // The page lookup's deadlines (listing pages, reading one marker) and the
    // recorder's stop deadline. Nothing waits on a write stream any more.
    expect(timers).toHaveLength(3)
    expect(timers.every((timer) => timer.unref.mock.calls.length === 1)).toBe(
      true,
    )
    expect(clearTimeout.mock.calls.map(([timer]) => timer)).toEqual(timers)
  })

  it('handles unavailable priming viewport and reports viewport restore failures', async () => {
    const tempDir = await createTempDir()
    const outputPath = path.join(tempDir, 'capture.webm')
    const harness = createHarness({ framePriming: true })
    vi.mocked(harness.page.viewport).mockReturnValue(null)
    const evaluate = vi.mocked(harness.page.evaluate)
    const evaluateMarker = evaluate.getMockImplementation()
    if (!evaluateMarker) {
      throw new Error('Expected page evaluate implementation')
    }
    evaluate
      .mockImplementationOnce(evaluateMarker)
      .mockResolvedValueOnce({ height: 0, width: 0 })
    harness.startScreencast.mockImplementationOnce(async (_page, options) => {
      options.onViewportRestoreError?.(new Error('viewport closed'))
      return harness.recorder as never
    })

    await expect(startCapture(harness, outputPath)).resolves.toEqual({
      started: true,
    })
    await harness.engine.stopCapture()

    expect(
      harness.logs.some(({ message }) => message.includes('viewport closed')),
    ).toBe(true)
  })

  it('recovers a stalled screencast start from the recorder frame count', async () => {
    const tempDir = await createTempDir()
    const outputPath = path.join(tempDir, 'capture.webm')
    const harness = createHarness({ framePriming: true })
    const frames = attachFramePage(harness, (warmup, recorder) => {
      // A just-activated tab drops everything the first warmup produces.
      if (warmup === 2) {
        recorder.frameCount += 1
      }
    })

    await expect(startCapture(harness, outputPath)).resolves.toEqual({
      started: true,
    })
    await harness.engine.stopCapture()

    expect(frames.warmups()).toBe(2)
    expect(
      harness.logs.some(({ message }) => message.includes('fewer than two')),
    ).toBe(false)
  })

  it.each([
    [
      'no frames',
      { frameCount: 0, code: 0, diagnostic: '', signal: null },
      'delivered no frames before recording stopped',
    ],
    [
      'an FFmpeg failure',
      {
        frameCount: 12,
        code: 1,
        diagnostic: 'Invalid PNG signature',
        signal: null,
      },
      'FFmpeg exited with code 1 while recording: Invalid PNG signature',
    ],
    [
      'FFmpeg being killed',
      {
        frameCount: 12,
        code: null,
        diagnostic: '',
        signal: 'SIGKILL' as const,
      },
      'FFmpeg was terminated by SIGKILL while recording.',
    ],
  ])(
    'keeps a recording unclean and explains it when caused by %s',
    async (_label, result, message) => {
      const tempDir = await createTempDir()
      const outputPath = path.join(tempDir, 'capture.webm')
      const harness = createHarness()
      await expect(startCapture(harness, outputPath)).resolves.toEqual({
        started: true,
      })
      const segment = harness.session.activeSegment
      if (segment) {
        // A clean segment would be transcoded; an unclean one keeps its bytes.
        segment.transcode = true
        segment.outputPath = path.join(tempDir, 'capture.mp4')
      }
      harness.recorder.frameCount = result.frameCount
      harness.recorder.ffmpegResult = {
        code: result.code,
        diagnostic: result.diagnostic,
        signal: result.signal,
      }

      await expect(harness.engine.stopCapture()).resolves.toMatchObject({
        streamOk: false,
        segment: { outputPath, transcode: false },
      })
      expect(harness.logs.filter(({ level }) => level === 'warn')).toEqual([
        { level: 'warn', message: expect.stringContaining(message) },
      ])
    },
  )

  it('keeps an overloaded recording unclean and reports why capture stopped', async () => {
    const tempDir = await createTempDir()
    const outputPath = path.join(tempDir, 'capture.webm')
    const harness = createHarness()
    await startCapture(harness, outputPath)
    const segment = harness.session.activeSegment
    if (segment) {
      segment.transcode = true
      segment.outputPath = path.join(tempDir, 'capture.mp4')
    }
    const reason =
      'The encoder fell behind the screencast (65.0 MiB of frames waiting for the encoder exceeds 64.0 MiB); capture stopped after 12.0s to bound memory.'
    harness.recorder.incompleteReason = reason
    harness.recorder.queueStats = {
      highWaterBlocks: 211,
      highWaterBytes: 65 * 1024 * 1024,
      highWaterLagSeconds: 9.8,
      pendingBlocks: 0,
      pendingBytes: 0,
    }

    // The encoder exited cleanly with the frames it accepted, but the capture
    // is still incomplete: never transcode or merge it as a whole recording.
    await expect(harness.engine.stopCapture()).resolves.toEqual({
      capturedSeconds: expect.any(Number),
      incompleteReason: reason,
      segment: expect.objectContaining({ outputPath, transcode: false }),
      streamOk: false,
    })
    expect(harness.logs).toContainEqual({
      level: 'debug',
      message:
        '[WdioPuppeteerVideoService] Encoder queue high-water: 211 frames, 65.0 MiB, 9.80s behind capture.',
    })
    // The controller's warning for the segment names the reason; a second
    // warning here would repeat it.
    expect(harness.logs.filter(({ level }) => level === 'warn')).toEqual([])
  })

  it('stays quiet about a recorder that captured frames and exited cleanly', async () => {
    const tempDir = await createTempDir()
    const harness = createHarness()
    await startCapture(harness, path.join(tempDir, 'capture.webm'))

    await expect(harness.engine.stopCapture()).resolves.toMatchObject({
      streamOk: true,
    })

    expect(
      harness.logs.filter(({ message }) =>
        /no frames|FFmpeg (exited|was terminated)/u.test(message),
      ),
    ).toEqual([])
  })
  it('reports a screencast that never delivers a second frame', async () => {
    const tempDir = await createTempDir()
    const outputPath = path.join(tempDir, 'capture.webm')
    const harness = createHarness({
      clock: createAdvancingClock(),
      framePriming: true,
    })
    attachFramePage(harness, () => {})

    await expect(startCapture(harness, outputPath)).resolves.toEqual({
      started: true,
    })
    // The advancing clock only drives startup; release the segment directly.
    harness.session.detachCapture()

    expect(harness.logs).toContainEqual({
      level: 'debug',
      message: expect.stringContaining('fewer than two frames'),
    })
  })
  it('cleans reserved output when screencast startup fails', async () => {
    const tempDir = await createTempDir()
    const outputPath = path.join(tempDir, 'capture.webm')
    const harness = createHarness()
    // As when FFmpeg cannot open the output: the recorder has already
    // released its encoder when startup rejects.
    harness.startScreencast.mockRejectedValueOnce(
      new Error(
        'FFmpeg exited with code 1 during screencast startup: Error opening output file',
      ),
    )

    await expect(startCapture(harness, outputPath)).rejects.toThrow(
      'Error opening output file',
    )

    expect(harness.recorder.stop).not.toHaveBeenCalled()
    expect(harness.session.hasCapture).toBe(false)
    await expect(fs.stat(outputPath)).rejects.toThrow()
    expect(harness.logs.filter(({ level }) => level === 'warn')).toEqual([])
  })

  it('retains a failed startup reservation until FFmpeg close is certain', async () => {
    const output = path.join(await createTempDir(), 'starting.webm')
    const harness = createHarness()
    const error = new FfmpegCloseUnconfirmedError('startup')
    harness.startScreencast.mockRejectedValueOnce(error)
    await expect(startCapture(harness, output)).rejects.toBe(error)
    await expect(fs.readFile(output, 'utf8')).resolves.toBe('')
    expect(harness.logs).toContainEqual({
      level: 'warn',
      message: expect.stringContaining(output),
    })
  })

  it.each(['discard', 'reset', 'stop'] as const)(
    'never deletes or hands off an unconfirmed live output on %s',
    async (operation) => {
      const output = path.join(await createTempDir(), 'owned.webm')
      const harness = createHarness()
      await startCapture(harness, output)
      await encode(output, 'owned')
      harness.recorder.ffmpegResult = {
        code: null,
        diagnostic: '',
        signal: null,
        closeUnconfirmed: new FfmpegCloseUnconfirmedError('live encoder'),
      }
      if (operation === 'reset') {
        await harness.engine.resetRecording()
        expect(harness.logs).toContainEqual({
          level: 'warn',
          message: expect.stringContaining(output),
        })
      } else {
        await expect(
          harness.engine.stopCapture({ discard: operation === 'discard' }),
        ).resolves.toMatchObject({
          segment: undefined,
          streamOk: false,
          incompleteReason: expect.stringContaining(output),
        })
      }
      await expect(fs.readFile(output, 'utf8')).resolves.toBe('owned')
    },
  )

  it('keeps a corrupt exit-zero live recording as unclean when diagnostics rolled out of the tail', async () => {
    const output = path.join(await createTempDir(), 'corrupt.webm')
    const harness = createHarness()
    await startCapture(harness, output)
    await encode(output, 'corrupt')
    harness.recorder.ffmpegResult = {
      code: 0,
      diagnostic: '',
      signal: null,
      stderrError: true,
    }
    await expect(harness.engine.stopCapture()).resolves.toMatchObject({
      segment: { recordingPath: output, transcode: false },
      streamOk: false,
    })
    await expect(fs.readFile(output, 'utf8')).resolves.toBe('corrupt')
    expect(harness.logs).toContainEqual({
      level: 'warn',
      message: expect.stringContaining('reported an error'),
    })
  })

  it('releases a partially created segment and its reserved file exactly once', async () => {
    const outputPath = path.join(await createTempDir(), 'partial.webm')
    const unlink = vi.fn(nodeFileSystem.unlink)
    const harness = createHarness({
      fileSystem: { ...nodeFileSystem, unlink },
      framePriming: true,
    })
    // Startup fails after the encoder is running: frame priming throws.
    vi.mocked(harness.page.viewport).mockImplementation(() => {
      throw new Error('priming failed')
    })
    await expect(startCapture(harness, outputPath)).rejects.toThrow(
      'priming failed',
    )
    expect(harness.recorder.stop).toHaveBeenCalledOnce()
    expect(harness.session.hasCapture).toBe(false)
    expect(unlink).toHaveBeenCalledExactlyOnceWith(outputPath)
    await harness.engine.resetRecording()
    expect(unlink).toHaveBeenCalledOnce()
    await expect(fs.stat(outputPath)).rejects.toThrow()
  })

  it('propagates output creation failures without starting a recorder', async () => {
    const harness = createHarness()
    harness.session.beginRecording('output-failure')

    await expect(
      harness.engine.startCapture({
        createOutput: async () => {
          throw new Error('reservation failed')
        },
        ffmpegPath: 'ffmpeg.exe',
        transcodeOptions: { deleteOriginal: true },
      }),
    ).rejects.toThrow('reservation failed')

    expect(harness.startScreencast).not.toHaveBeenCalled()
  })

  it('removes a failed start file only once its encoder has stopped', async () => {
    const tempDir = await createTempDir()
    const outputPath = path.join(tempDir, 'capture.webm')
    const harness = createHarness({ framePriming: true })
    vi.mocked(harness.page.viewport).mockImplementation(() => {
      throw new Error('priming failed')
    })
    const stopped = Promise.withResolvers<void>()
    harness.recorder.stop.mockReturnValue(stopped.promise)

    const starting = startCapture(harness, outputPath).catch(
      (error: unknown) => error,
    )
    await vi.waitFor(() => expect(harness.recorder.stop).toHaveBeenCalled())
    await encode(outputPath, 'encoder-still-writing')
    await new Promise((resolve) => setImmediate(resolve))
    // FFmpeg still owns the file; on Windows it could not be deleted yet.
    await expect(fs.readFile(outputPath, 'utf8')).resolves.toBe(
      'encoder-still-writing',
    )
    stopped.resolve()

    expect(await starting).toMatchObject({ message: 'priming failed' })
    expect(harness.session.hasCapture).toBe(false)
    await expect(fs.stat(outputPath)).rejects.toThrow()
  })

  it('keeps the file an encoder failed to finish as unclean media', async () => {
    const tempDir = await createTempDir()
    const outputPath = path.join(tempDir, 'capture.webm')
    const harness = createHarness()
    await startCapture(harness, outputPath)
    await encode(outputPath, 'recoverable-media')
    // FFmpeg's own write failure, such as a full disk, replaces the stream
    // error Node used to report.
    harness.recorder.ffmpegResult = {
      code: 1,
      diagnostic: 'Error writing trailer: No space left on device',
      signal: null,
    }

    const stopped = await harness.engine.stopCapture()

    expect(stopped.streamOk).toBe(false)
    expect(stopped.segment).toMatchObject({
      outputFormat: 'webm',
      outputPath,
      recordingPath: outputPath,
      transcode: false,
    })
    await expect(fs.readFile(outputPath, 'utf8')).resolves.toBe(
      'recoverable-media',
    )
    expect(harness.logs.filter(({ level }) => level === 'warn')).toEqual([
      {
        level: 'warn',
        message:
          '[WdioPuppeteerVideoService] FFmpeg exited with code 1 while recording: Error writing trailer: No space left on device',
      },
    ])
  })

  it('returns an empty result when no capture is attached', async () => {
    const harness = createHarness()

    await expect(harness.engine.stopCapture()).resolves.toEqual({
      capturedSeconds: 0,
      segment: undefined,
      streamOk: false,
    })
  })

  it('aborts a stalled recorder and preserves the written file as unclean', async () => {
    vi.useFakeTimers()
    const unlink = vi.fn(async () => {})
    const harness = createHarness({
      fileSystem: { ...nodeFileSystem, unlink },
    })
    const stop = vi.fn(() => new Promise<void>(() => {}))
    const recorder = {
      abort: vi.fn(async () => {}),
      output: { kind: 'encoded' as const },
      ffmpegResult: { code: null, diagnostic: '', signal: 'SIGKILL' },
      frameCount: 1,
      queueStats: idleQueueStats,
      stop,
    } as unknown as ScreencastRecorder
    const segment: ActiveSegment = {
      outputFormat: 'mp4',
      outputPath: 'capture.mp4',
      recordingFormat: 'webm',
      recordingPath: 'capture.webm',
      transcode: true,
      transcodeOptions: { deleteOriginal: true },
    }
    harness.session.beginRecording('timeout')
    harness.session.attachCapture({
      recorder,
      segment,
      windowHandle: undefined,
    })

    const stopTask = harness.engine.stopCapture()
    await vi.advanceTimersByTimeAsync(5_000)
    await expect(stopTask).resolves.toMatchObject({
      streamOk: false,
      segment: {
        outputFormat: 'webm',
        outputPath: 'capture.webm',
        transcode: false,
      },
    })
    expect(stop).toHaveBeenCalledOnce()
    expect(recorder.abort).toHaveBeenCalledOnce()
    // What the killed encoder had written stays for diagnosis.
    expect(unlink).not.toHaveBeenCalled()
    // One readable line per timeout; the logger receives no Error to print a
    // stack for. The abort's own SIGKILL is not reported as an encoder failure.
    expect(harness.logs.filter(({ level }) => level === 'warn')).toEqual([
      {
        level: 'warn',
        message:
          '[WdioPuppeteerVideoService] Error stopping recorder: Recorder stop timed out after 5000ms',
      },
    ])
  })

  it('resets attached partial capture idempotently', async () => {
    const tempDir = await createTempDir()
    const outputPath = path.join(tempDir, 'capture.webm')
    const harness = createHarness()
    await startCapture(harness, outputPath)
    await encode(outputPath, 'partial-media')

    await harness.engine.resetRecording()
    await harness.engine.resetRecording()

    expect(harness.session.isRecordingActive).toBe(false)
    expect(harness.recorder.stop).toHaveBeenCalledOnce()
    // Its media is removed, so no frame on its way is waited for.
    expect(harness.recorder.stop).toHaveBeenCalledWith({ tailFrame: false })
    await expect(fs.stat(outputPath)).rejects.toThrow()
  })

  it('reports a partial file it cannot remove during reset', async () => {
    const tempDir = await createTempDir()
    const outputPath = path.join(tempDir, 'capture.webm')
    const unlink = vi.fn(async () => {
      throw new Error('file system unavailable')
    })
    const harness = createHarness({
      fileSystem: { ...nodeFileSystem, unlink },
    })
    await startCapture(harness, outputPath)

    await expect(harness.engine.resetRecording()).resolves.toEqual({})

    // Not a lock, so there is nothing to wait for.
    expect(unlink).toHaveBeenCalledExactlyOnceWith(outputPath)
    expect(harness.logs.filter(({ level }) => level === 'warn')).toEqual([
      {
        level: 'warn',
        message: `[WdioPuppeteerVideoService] Could not remove the unused recording file ${outputPath}: file system unavailable`,
      },
    ])
  })

  it.each(['EBUSY', 'EPERM', 'EACCES'])(
    'retries a discarded file that Windows still reports %s for',
    async (code) => {
      const tempDir = await createTempDir()
      const outputPath = path.join(tempDir, 'capture.webm')
      let attempts = 0
      const unlink = vi.fn(async (filePath: string) => {
        attempts += 1
        if (attempts <= 2) {
          throw lockedError(code)
        }
        await nodeFileSystem.unlink(filePath)
      })
      const delay = vi.fn(async () => {})
      const harness = createHarness({
        clock: { ...systemClock, delay },
        fileSystem: { ...nodeFileSystem, unlink },
      })
      await startCapture(harness, outputPath)
      await encode(outputPath, 'discarded-media')

      await expect(
        harness.engine.stopCapture({ discard: true }),
      ).resolves.toEqual({
        capturedSeconds: expect.any(Number),
        segment: undefined,
        streamOk: true,
      })

      expect(unlink).toHaveBeenCalledTimes(3)
      expect(delay.mock.calls).toEqual([[50], [50]])
      await expect(fs.stat(outputPath)).rejects.toThrow()
      expect(harness.logs.filter(({ level }) => level === 'warn')).toEqual([])
    },
  )

  it('gives up on a file that stays locked after a bounded number of attempts', async () => {
    const tempDir = await createTempDir()
    const outputPath = path.join(tempDir, 'capture.webm')
    const unlink = vi.fn(async () => {
      throw lockedError('EBUSY')
    })
    const delay = vi.fn(async () => {})
    const harness = createHarness({
      clock: { ...systemClock, delay },
      fileSystem: { ...nodeFileSystem, unlink },
    })
    await startCapture(harness, outputPath)

    await harness.engine.stopCapture({ discard: true })

    expect(unlink).toHaveBeenCalledTimes(10)
    expect(delay).toHaveBeenCalledTimes(9)
    expect(harness.logs.filter(({ level }) => level === 'warn')).toEqual([
      {
        level: 'warn',
        message: `[WdioPuppeteerVideoService] Could not remove the unused recording file ${outputPath}: EBUSY: resource busy or locked, unlink`,
      },
    ])
  })

  it('treats a discarded file that is already gone as removed', async () => {
    const tempDir = await createTempDir()
    const outputPath = path.join(tempDir, 'capture.webm')
    const unlink = vi.fn(async () => {
      throw lockedError('ENOENT')
    })
    const harness = createHarness({
      fileSystem: { ...nodeFileSystem, unlink },
    })
    await startCapture(harness, outputPath)

    await harness.engine.stopCapture({ discard: true })

    expect(unlink).toHaveBeenCalledOnce()
    expect(harness.logs.filter(({ level }) => level === 'warn')).toEqual([])
  })

  it('coordinates close and switch window segment transitions', async () => {
    const delay = vi.fn(async () => {})
    const harness = createHarness({ clock: { ...systemClock, delay } })
    harness.session.beginRecording('windows')
    harness.session.setWindowHandle('window-1')
    const runSerialized = vi.fn(async (task: () => Promise<void>) => task())
    const operations: CaptureWindowOperations = {
      runSerialized,
      startRecording: vi.fn(async () => {}),
      stopRecording: vi.fn(async () => {}),
    }

    await harness.engine.beforeWindowCommand('closeWindow', operations)
    await harness.engine.afterWindowCommand('closeWindow', operations)
    expect(operations.stopRecording).toHaveBeenCalledOnce()
    expect(operations.startRecording).toHaveBeenCalledOnce()
    expect(operations.startRecording).toHaveBeenCalledWith(
      'tab-closed',
      'window-1',
    )
    expect(delay).toHaveBeenCalledWith(50)

    harness.session.setWindowHandle('window-2')
    harness.browser.getWindowHandle.mockResolvedValue('window-3')
    await harness.engine.afterWindowCommand('switchWindow', operations)
    expect(operations.stopRecording).toHaveBeenCalledTimes(2)
    expect(operations.startRecording).toHaveBeenCalledTimes(2)
    expect(operations.startRecording).toHaveBeenLastCalledWith(
      'switch-to-window',
      'window-3',
    )

    await harness.engine.afterWindowCommand('url', operations)
    expect(runSerialized).toHaveBeenCalledTimes(3)

    await harness.engine.beforeWindowCommand('switchWindow', operations)
    expect(runSerialized).toHaveBeenCalledTimes(3)

    harness.session.clearBrowser()
    await harness.engine.afterWindowCommand('switchWindow', operations)
    expect(runSerialized).toHaveBeenCalledTimes(4)
  })

  it('ignores missing handles and resumes an unchanged handle without a recorder', async () => {
    const harness = createHarness()
    harness.session.beginRecording('windows')
    harness.session.setWindowHandle('window-1')
    const operations: CaptureWindowOperations = {
      runSerialized: async (task) => task(),
      startRecording: vi.fn(async () => {}),
      stopRecording: vi.fn(async () => {}),
    }

    harness.browser.getWindowHandle.mockRejectedValueOnce(
      new Error('window already closed'),
    )
    await harness.engine.afterWindowCommand('closeWindow', operations)
    expect(harness.session.currentWindowHandle).toBeUndefined()

    harness.session.setWindowHandle('window-1')
    harness.browser.getWindowHandle.mockResolvedValueOnce('window-1')
    await harness.engine.afterWindowCommand('switchWindow', operations)
    expect(operations.startRecording).toHaveBeenCalledOnce()
    harness.browser.getWindowHandle.mockRejectedValueOnce(
      new Error('target closed'),
    )
    await harness.engine.afterWindowCommand('newWindow', operations)

    expect(operations.stopRecording).toHaveBeenCalledOnce()
    expect(operations.startRecording).toHaveBeenCalledOnce()
  })

  it('checks the active survivor after the close delay and labels a rejected close', async () => {
    let remaining = ['window-1']
    const delay = async () => {
      remaining = []
    }
    const harness = createHarness({ clock: { ...systemClock, delay } })
    harness.browser.getWindowHandles.mockImplementation(async () => remaining)
    const operations: CaptureWindowOperations = {
      runSerialized: async (task) => task(),
      startRecording: vi.fn(async () => {}),
      stopRecording: vi.fn(async () => {}),
    }
    await harness.engine.afterWindowCommand('closeWindow', operations)
    expect(operations.startRecording).not.toHaveBeenCalled()

    harness.browser.getWindowHandles.mockResolvedValue(['window-1'])
    await harness.engine.afterWindowCommand(
      'closeWindow',
      operations,
      'close-failed',
    )
    expect(operations.startRecording).toHaveBeenCalledExactlyOnceWith(
      'close-failed',
      'window-1',
    )
  })

  it.each(['closed-handle', 'enumeration-failure'] as const)(
    'waits for a usable window after close with %s',
    async (mode) => {
      const harness = createHarness()
      harness.session.beginRecording('windows')
      harness.session.setWindowHandle('window-1')
      if (mode === 'enumeration-failure') {
        harness.browser.getWindowHandles.mockRejectedValueOnce(
          new Error('no context'),
        )
      } else {
        harness.browser.getWindowHandles.mockResolvedValueOnce(['window-2'])
      }
      const operations: CaptureWindowOperations = {
        runSerialized: async (task) => task(),
        startRecording: vi.fn(async () => {}),
        stopRecording: vi.fn(async () => {}),
      }
      await harness.engine.afterWindowCommand('closeWindow', operations)
      expect(operations.startRecording).not.toHaveBeenCalled()
      expect(harness.session.currentWindowHandle).toBeUndefined()
      harness.browser.getWindowHandle.mockResolvedValueOnce('window-2')
      await harness.engine.afterWindowCommand('switchToWindow', operations)
      expect(operations.startRecording).toHaveBeenCalledOnce()
    },
  )

  it('does not restart an active recorder after WDIO automatically returns to a live tab', async () => {
    const outputPath = path.join(await createTempDir(), 'automatic-return.webm')
    const harness = createHarness()
    await startCapture(harness, outputPath)
    const operations: CaptureWindowOperations = {
      runSerialized: async (task) => task(),
      startRecording: vi.fn(async () => {}),
      stopRecording: vi.fn(async () => {}),
    }
    await harness.engine.afterWindowCommand('closeWindow', operations)
    await harness.engine.afterWindowCommand('switchToWindow', operations)
    expect(operations.startRecording).not.toHaveBeenCalled()
    expect(operations.stopRecording).not.toHaveBeenCalled()
    await harness.engine.resetRecording()
  })

  it('contains target closure and focus failures during page lookup', async () => {
    const harness = createHarness()
    harness.browser.getWindowHandle = vi.fn(async () => {
      throw new Error('window closed')
    }) as never
    vi.mocked(harness.page.bringToFront).mockRejectedValueOnce(
      new Error('target closed'),
    )

    await expect(harness.engine.preparePage()).resolves.toEqual({
      page: harness.page,
      windowHandle: undefined,
    })
  })

  it.each([
    'Cannot find context with specified id',
    'Execution context was destroyed',
  ])(
    'recovers a navigation race during marker creation: %s',
    async (message) => {
      const delay = vi.fn(async () => {})
      const harness = createHarness({ clock: { ...systemClock, delay } })
      harness.browser.execute.mockRejectedValueOnce(new Error(message))
      await expect(harness.engine.preparePage()).resolves.toMatchObject({
        page: harness.page,
      })
      expect(delay).toHaveBeenCalledOnce()
      expect(harness.browser.execute).toHaveBeenCalledTimes(3) // retry and cleanup
      expect(Reflect.has(globalThis, PAGE_MARKER_PROPERTY)).toBe(false)
    },
  )

  it.each(['Cannot find context with specified id', 'session is closed'])(
    'bounds marker retries and preserves permanent errors: %s',
    async (message) => {
      const delay = vi.fn(async () => {})
      const harness = createHarness({ clock: { ...systemClock, delay } })
      const failure = new Error(message)
      harness.browser.execute.mockRejectedValue(failure)
      await expect(harness.engine.preparePage()).rejects.toBe(failure)
      expect(harness.browser.execute).toHaveBeenCalledTimes(
        message.startsWith('Cannot') ? 2 : 1,
      )
      expect(harness.startScreencast).not.toHaveBeenCalled()
    },
  )
})

describe('browser warm-up', () => {
  it('waits for the session page to render before any test records', async () => {
    const tempDir = await createTempDir()
    const harness = createHarness()
    const screenshot = vi.fn(async () => new Uint8Array())
    Object.assign(harness.page, {
      createCDPSession: async () => ({
        send: screenshot,
        detach: async () => {},
      }),
    })

    await harness.engine.warmUp()

    expect(harness.page.bringToFront).toHaveBeenCalledOnce()
    expect(screenshot).toHaveBeenCalledOnce()
    expect(harness.startScreencast).not.toHaveBeenCalled()
    expect(harness.logs.filter(({ level }) => level === 'warn')).toEqual([])
    // The page marker is removed again, and the first recording reuses the
    // connection.
    expect(Reflect.has(globalThis, PAGE_MARKER_PROPERTY)).toBe(false)
    await startCapture(harness, path.join(tempDir, 'capture.webm'))
    expect(harness.connectPuppeteer).toHaveBeenCalledOnce()
    await harness.engine.stopCapture()
  })

  it('warns when the browser draws nothing within its render budget', async () => {
    const harness = createHarness({
      clock: {
        ...systemClock,
        clearTimeout: () => {},
        setTimeout: (callback) => {
          queueMicrotask(callback)
          return { unref: () => {} } as unknown as NodeJS.Timeout
        },
      },
    })
    Object.assign(harness.page, {
      createCDPSession: async () => ({
        send: () => new Promise(() => {}),
        detach: async () => {},
      }),
    })

    await harness.engine.warmUp()

    expect(harness.logs).toContainEqual({
      level: 'warn',
      message:
        '[WdioPuppeteerVideoService] Timed out waiting 20s for browser render readiness. First recordings may be empty.',
    })
  })

  it('records a paint request that fails without warning about it', async () => {
    const harness = createHarness()
    Object.assign(harness.page, {
      createCDPSession: async () => {
        throw new Error('Session closed')
      },
    })

    await harness.engine.warmUp()

    expect(harness.logs).toContainEqual({
      level: 'debug',
      message:
        '[WdioPuppeteerVideoService] Browser render readiness could not be confirmed: the paint request failed.',
    })
    expect(harness.logs.filter(({ level }) => level === 'warn')).toEqual([])
  })

  it('leaves a page it cannot find for the first recording to report', async () => {
    const harness = createHarness({ clock: createAdvancingClock() })
    const screenshot = vi.fn(async () => new Uint8Array())
    Object.assign(harness.page, {
      createCDPSession: async () => ({
        send: screenshot,
        detach: async () => {},
      }),
    })
    vi.mocked(harness.page.evaluate).mockResolvedValue('another-page')

    await harness.engine.warmUp()

    expect(screenshot).not.toHaveBeenCalled()
    expect(harness.logs.filter(({ level }) => level === 'warn')).toEqual([])
  })

  it('leaves a connection failure for the first recording to report', async () => {
    const tempDir = await createTempDir()
    const harness = createHarness({ connectError: new Error('refused') })

    await harness.engine.warmUp()

    expect(harness.failures).toEqual([])
    expect(harness.page.bringToFront).not.toHaveBeenCalled()
    await expect(
      startCapture(harness, path.join(tempDir, 'capture.webm')),
    ).resolves.toEqual({ started: false })
    expect(harness.connectPuppeteer).toHaveBeenCalledTimes(2)
    expect(harness.failures).toHaveLength(1)
  })
})

describe('Puppeteer capture engine, deferred capture', () => {
  const spoolSettings = {
    canvas: { height: 600, width: 800 },
    format: 'webm' as const,
    quality: 30,
    scale: 1,
  }

  const spoolPathIn = (tempDir: string): string =>
    path.join(tempDir, 'spool', 'run', 'checkout_part1.u.mkv')

  // A deferred start: the output is planned, nothing is reserved at it, and
  // the recorder spools to its own new file.
  const startSpooled = async (
    harness: ReturnType<typeof createHarness>,
    tempDir: string,
    budget?: SpoolBudget,
  ) => {
    const plannedPath = path.join(tempDir, 'checkout_part1.webm')
    const spoolPath = spoolPathIn(tempDir)
    harness.recorder.output = {
      kind: 'spool',
      spool: { path: spoolPath, settings: spoolSettings },
    }
    harness.session.beginRecording('checkout')
    const result = await harness.engine.startCapture({
      createOutput: async () => ({
        outputFormat: 'webm',
        outputPath: plannedPath,
        recordingFormat: 'webm',
        recordingPath: plannedPath,
        transcodeEnabled: false,
      }),
      ffmpegPath: 'ffmpeg.exe',
      spoolPath,
      ...(budget ? { budget } : {}),
      transcodeOptions: { deleteOriginal: true },
    })
    return { plannedPath, result, spoolPath }
  }

  it('refuses to create a spool through a linked work directory', async () => {
    const tempDir = await createTempDir()
    const other = await createTempDir()
    const harness = createHarness()
    await fs.symlink(other, path.join(tempDir, 'spool'), 'junction')
    await expect(startSpooled(harness, tempDir)).rejects.toThrow(
      'Refusing to spool',
    )
    expect(harness.startScreencast).not.toHaveBeenCalled()
    expect(await fs.readdir(other)).toEqual([])
  })

  it('spools to a new file in a created directory and reserves no output', async () => {
    const tempDir = await createTempDir()
    const harness = createHarness()
    const { plannedPath, result, spoolPath } = await startSpooled(
      harness,
      tempDir,
    )

    expect(result).toEqual({ started: true })
    const options = harness.startScreencast.mock.calls[0]?.[1]
    expect(options).toMatchObject({ spoolPath: path.resolve(spoolPath) })
    expect(options).not.toHaveProperty('outputPath')
    await expect(fs.stat(path.dirname(spoolPath))).resolves.toBeDefined()
    await expect(fs.access(plannedPath)).rejects.toThrow()
  })

  it("starts a spooled capture under the recording's budget, and a live one without", async () => {
    const tempDir = await createTempDir()
    const harness = createHarness()
    const budget = new SpoolBudget(DEFAULT_SPOOL_LIMITS, {
      freeBytes: async () => 0,
    })
    await startSpooled(harness, tempDir, budget)

    expect(harness.startScreencast.mock.calls[0]?.[1]).toMatchObject({ budget })

    const live = createHarness()
    await startCapture(live, path.join(tempDir, 'capture.webm'))
    expect(live.startScreencast.mock.calls[0]?.[1]).not.toHaveProperty('budget')
  })

  it('returns a stopped spool without reading an encoder result', async () => {
    const tempDir = await createTempDir()
    let now = 1_000
    const clock = { ...systemClock, now: () => now }
    const harness = createHarness({ clock })
    const { spoolPath } = await startSpooled(harness, tempDir)
    Object.defineProperty(harness.recorder, 'ffmpegResult', {
      get: () => {
        throw new Error('a spool has no encoder result')
      },
    })
    now += 2_500

    await expect(harness.engine.stopCapture()).resolves.toEqual({
      capturedSeconds: 2.5,
      segment: expect.objectContaining({ transcode: false }),
      spool: { path: spoolPath, settings: spoolSettings },
      streamOk: true,
    })
    expect(harness.recorder.stop).toHaveBeenCalledOnce()
    expect(harness.logs.filter(({ level }) => level === 'warn')).toEqual([])
  })

  it('reports a spool that received no frames as unclean', async () => {
    const tempDir = await createTempDir()
    const harness = createHarness()
    await startSpooled(harness, tempDir)
    harness.recorder.frameCount = 0

    const stopped = await harness.engine.stopCapture()

    expect(stopped.streamOk).toBe(false)
    expect(stopped.spool).toBeDefined()
    expect(harness.logs.map(({ message }) => message)).toContainEqual(
      expect.stringContaining('delivered no frames'),
    )
  })

  it('aborts and deletes a discarded spool, never the planned output', async () => {
    const tempDir = await createTempDir()
    const harness = createHarness()
    const { plannedPath, spoolPath } = await startSpooled(harness, tempDir)
    // Another recording's file may sit at a planned, unreserved path.
    await fs.writeFile(plannedPath, 'someone else')
    await fs.writeFile(spoolPath, 'frames')

    await expect(
      harness.engine.stopCapture({ discard: true }),
    ).resolves.toEqual({
      capturedSeconds: expect.any(Number),
      segment: undefined,
      streamOk: true,
    })

    expect(harness.recorder.abort).toHaveBeenCalledOnce()
    expect(harness.recorder.stop).not.toHaveBeenCalled()
    await expect(fs.access(spoolPath)).rejects.toThrow()
    await expect(fs.readFile(plannedPath, 'utf8')).resolves.toBe('someone else')
  })

  // A segment whose spool was promoted: the recorder reports an encoded file
  // at the path its promotion reserved, which collision handling may have
  // renamed.
  const promoteTo = async (
    harness: ReturnType<typeof createHarness>,
    tempDir: string,
  ) => {
    const reserved = path.join(tempDir, 'checkout_part1_run2.webm')
    await fs.writeFile(reserved, '')
    harness.recorder.output = { kind: 'encoded', outputPath: reserved }
    return reserved
  }

  const promotionPlanOf = (
    harness: ReturnType<typeof createHarness>,
  ): PromotionPlan | undefined => {
    const options = harness.startScreencast.mock.calls[0]?.[1] as
      | (StartScreencastOptions & { promotion?: PromotionPlan })
      | undefined
    return options?.promotion
  }

  it('hands a promoted segment on as a live one at its reserved path', async () => {
    const tempDir = await createTempDir()
    const harness = createHarness()
    const { plannedPath } = await startSpooled(harness, tempDir)
    const segment = harness.session.activeSegment
    if (!segment) {
      throw new Error('no segment')
    }
    segment.transcode = true
    segment.outputFormat = 'mp4'
    const reserved = await promoteTo(harness, tempDir)

    const stopped = await harness.engine.stopCapture()

    expect(stopped.spool).toBeUndefined()
    expect(stopped.streamOk).toBe(true)
    expect(stopped.segment).toMatchObject({
      outputPath: path.join(tempDir, 'checkout_part1_run2.mp4'),
      recordingPath: reserved,
    })
    expect(stopped.segment?.recordingPath).not.toBe(plannedPath)
    expect(harness.logs.filter(({ level }) => level === 'warn')).toEqual([])
  })

  it('checks a promoted segment encoder exit as a live segment', async () => {
    const tempDir = await createTempDir()
    const harness = createHarness()
    await startSpooled(harness, tempDir)
    const reserved = await promoteTo(harness, tempDir)
    harness.recorder.ffmpegResult = {
      code: 1,
      diagnostic: 'disk full',
      signal: null,
    }

    const stopped = await harness.engine.stopCapture()

    expect(stopped.streamOk).toBe(false)
    expect(stopped.segment).toMatchObject({
      recordingPath: reserved,
      transcode: false,
    })
    expect(harness.logs.map(({ message }) => message)).toContainEqual(
      expect.stringContaining('FFmpeg exited with code 1 while recording'),
    )
  })

  it('deletes the output of a discarded recording that promoted', async () => {
    const tempDir = await createTempDir()
    const harness = createHarness()
    const { spoolPath } = await startSpooled(harness, tempDir)
    const reserved = await promoteTo(harness, tempDir)

    await harness.engine.stopCapture({ discard: true })

    expect(harness.recorder.abort).toHaveBeenCalledOnce()
    await expect(fs.access(reserved)).rejects.toThrow()
    await expect(fs.access(spoolPath)).rejects.toThrow()
  })

  it('removes the output of a promoted segment when the recording is reset', async () => {
    const tempDir = await createTempDir()
    const harness = createHarness()
    await startSpooled(harness, tempDir)
    const reserved = await promoteTo(harness, tempDir)

    await expect(harness.engine.resetRecording()).resolves.toEqual({})

    await expect(fs.access(reserved)).rejects.toThrow()
  })

  it('removes the output a promotion reserved when the start fails afterwards', async () => {
    const tempDir = await createTempDir()
    const harness = createHarness()
    harness.session.beginRecording('checkout')
    // A capture is already attached, so attaching this one fails.
    await startCapture(harness, path.join(tempDir, 'first.webm'))
    const reserved = await promoteTo(harness, tempDir)

    await expect(
      harness.engine.startCapture({
        createOutput: async () => ({
          outputFormat: 'webm',
          outputPath: path.join(tempDir, 'second.webm'),
          recordingFormat: 'webm',
          recordingPath: path.join(tempDir, 'second.webm'),
          transcodeEnabled: false,
        }),
        ffmpegPath: 'ffmpeg.exe',
        spoolPath: spoolPathIn(tempDir),
        transcodeOptions: { deleteOriginal: true },
      }),
    ).rejects.toThrow('Cannot attach more than one capture segment')

    await expect(fs.access(reserved)).rejects.toThrow()
  })

  it('gives a spooled capture the means to promote it: reserve, remove, warn', async () => {
    const tempDir = await createTempDir()
    const reserveOutput = vi.fn(async (planned: string) => {
      await fs.writeFile(planned, '')
      return planned
    })
    const harness = createHarness({ reserveOutput })
    const { plannedPath } = await startSpooled(harness, tempDir)
    const plan = promotionPlanOf(harness)

    expect(plan).toMatchObject({ ffmpegPath: 'ffmpeg.exe', plannedPath })
    await expect(plan?.reserveOutput(plannedPath)).resolves.toBe(plannedPath)
    expect(reserveOutput).toHaveBeenCalledWith(plannedPath)
    await plan?.remove(plannedPath, 'unused promoted recording output')
    await expect(fs.access(plannedPath)).rejects.toThrow()
    plan?.warn('promotion failed')
    expect(harness.logs).toContainEqual({
      level: 'warn',
      message: 'promotion failed',
    })
  })

  it('refuses to promote a spool after its output root is replaced', async () => {
    const base = await createTempDir()
    const outputDir = path.join(base, 'video')
    const peer = await createTempDir()
    const harness = createHarness()
    const { plannedPath } = await startSpooled(harness, outputDir)
    await fs.rename(outputDir, path.join(base, 'original'))
    await fs.symlink(peer, outputDir, 'junction')
    await expect(
      promotionPlanOf(harness)?.reserveOutput(plannedPath),
    ).rejects.toThrow('not a plain directory')
    expect(await fs.readdir(peer)).toEqual([])
  })

  it('reserves a promoted output the way a live start does by default', async () => {
    const tempDir = await createTempDir()
    const harness = createHarness()
    const { plannedPath } = await startSpooled(harness, tempDir)
    await fs.writeFile(plannedPath, 'someone else')

    const reserved = await promotionPlanOf(harness)?.reserveOutput(plannedPath)

    expect(reserved).not.toBe(plannedPath)
    await expect(fs.readFile(plannedPath, 'utf8')).resolves.toBe('someone else')
    expect(await fs.readFile(reserved ?? '', 'utf8')).toBe('')
  })

  // The real capture, recorder and spool sink behind the engine, over a page
  // whose CDP session the test controls.
  const useRealScreencast = (
    harness: ReturnType<typeof createHarness>,
    send: (method: string) => Promise<unknown>,
  ) => {
    const session = Object.assign(new EventEmitter(), {
      detach: vi.fn(async () => {}),
      send: vi.fn(send),
    })
    const page = Object.assign(new EventEmitter(), {
      createCDPSession: vi.fn(async () => session),
      evaluate: async () => ({ devicePixelRatio: 1, height: 64, width: 64 }),
      setViewport: async () => {},
      viewport: () => ({ height: 64, width: 64 }),
    })
    harness.startScreencast.mockImplementation(
      async (_page, options) =>
        (await startScreencast(page as unknown as Page, options)) as never,
    )
    return page
  }

  it('keeps a file already at the spool path when the exclusive open is refused', async () => {
    const tempDir = await createTempDir()
    const harness = createHarness()
    const page = useRealScreencast(harness, async () => ({}))
    const spoolPath = spoolPathIn(tempDir)
    const plannedPath = path.join(tempDir, 'checkout_part1.webm')
    await fs.mkdir(path.dirname(spoolPath), { recursive: true })
    await fs.writeFile(spoolPath, 'frames of another recording')
    await fs.writeFile(plannedPath, 'someone else')

    await expect(startSpooled(harness, tempDir)).rejects.toThrow('EEXIST')

    await expect(fs.readFile(spoolPath, 'utf8')).resolves.toBe(
      'frames of another recording',
    )
    await expect(fs.readFile(plannedPath, 'utf8')).resolves.toBe('someone else')
    expect(page.createCDPSession).not.toHaveBeenCalled()
    expect(harness.session.hasCapture).toBe(false)
  })

  it('removes a spool its own startup created when the screencast then fails', async () => {
    const tempDir = await createTempDir()
    const harness = createHarness()
    useRealScreencast(harness, async (method) => {
      if (method === 'Page.startScreencast') {
        throw new Error('Target closed')
      }
      return {}
    })
    const plannedPath = path.join(tempDir, 'checkout_part1.webm')
    await fs.writeFile(plannedPath, 'someone else')

    await expect(startSpooled(harness, tempDir)).rejects.toThrow(
      'Target closed',
    )

    // The spool had its Matroska header and nothing else.
    await expect(fs.access(spoolPathIn(tempDir))).rejects.toThrow()
    await expect(fs.readFile(plannedPath, 'utf8')).resolves.toBe('someone else')
    expect(harness.logs.filter(({ level }) => level === 'warn')).toEqual([])
  })

  it('removes nothing when the spool directory cannot be created', async () => {
    const tempDir = await createTempDir()
    const unlink = vi.fn(async () => {})
    const harness = createHarness({
      fileSystem: {
        ...nodeFileSystem,
        mkdir: async () => {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
        },
        unlink,
      },
    })

    await expect(startSpooled(harness, tempDir)).rejects.toThrow('EACCES')

    expect(harness.startScreencast).not.toHaveBeenCalled()
    expect(unlink).not.toHaveBeenCalled()
  })

  it('owns, and removes, a spool once its recorder started and the start then failed', async () => {
    const tempDir = await createTempDir()
    const harness = createHarness()
    vi.spyOn(harness.session, 'attachCapture').mockImplementation(() => {
      throw new Error('attach refused')
    })
    const spoolPath = spoolPathIn(tempDir)
    harness.startScreencast.mockImplementation(async () => {
      await fs.mkdir(path.dirname(spoolPath), { recursive: true })
      await fs.writeFile(spoolPath, 'header')
      return harness.recorder as never
    })

    await expect(startSpooled(harness, tempDir)).rejects.toThrow(
      'attach refused',
    )

    expect(harness.recorder.stop).toHaveBeenCalledOnce()
    await expect(fs.access(spoolPath)).rejects.toThrow()
  })

  it('stops an attached spool on reset and hands it back undeleted', async () => {
    const tempDir = await createTempDir()
    const harness = createHarness()
    const { plannedPath, spoolPath } = await startSpooled(harness, tempDir)
    await fs.writeFile(spoolPath, 'frames')

    await expect(harness.engine.resetRecording()).resolves.toEqual({
      spooled: {
        plannedPath,
        spool: { path: spoolPath, settings: spoolSettings },
      },
    })

    expect(harness.recorder.stop).toHaveBeenCalledOnce()
    expect(harness.session.isRecordingActive).toBe(false)
    await expect(fs.readFile(spoolPath, 'utf8')).resolves.toBe('frames')
  })

  it('deletes a held spool it is asked to discard, retrying a locked file', async () => {
    const tempDir = await createTempDir()
    const spoolPath = path.join(tempDir, 'held.mkv')
    await fs.writeFile(spoolPath, 'frames')
    let attempts = 0
    const harness = createHarness({
      fileSystem: {
        ...nodeFileSystem,
        unlink: async (filePath) => {
          attempts += 1
          if (attempts === 1) {
            throw lockedError('EBUSY')
          }
          await fs.unlink(filePath)
        },
      },
    })

    await harness.engine.discardSpool({
      path: spoolPath,
      settings: spoolSettings,
    })

    expect(attempts).toBe(2)
    await expect(fs.access(spoolPath)).rejects.toThrow()
  })
})

describe('PuppeteerCaptureEngine capture loss observation', () => {
  it.each(['close-then-detach', 'detach-then-close'] as const)(
    'emits one loss event per capture generation and timestamps loss immediately (%s)',
    async (order) => {
      const tempDir = await createTempDir()
      let now = 1_000
      const clock: ClockBoundary = {
        ...systemClock,
        now: () => now,
      }
      const pageEmitter = new EventEmitter()
      let closed = false
      const page = Object.assign(pageEmitter, {
        bringToFront: vi.fn(async () => {}),
        evaluate: vi.fn(
          async (callback: (property: string) => unknown, property: string) =>
            callback(property),
        ),
        isClosed: () => closed,
        setViewport: vi.fn(async () => {}),
        viewport: vi.fn(() => ({ height: 600, width: 800 })),
      }) as unknown as Page
      const browserEmitter = new EventEmitter()
      const puppeteerBrowser = Object.assign(browserEmitter, {
        connected: true,
        pages: vi.fn(async () => [page]),
      })
      const session = new CaptureSession()
      session.setBrowser({
        capabilities: { browserName: 'chrome', webSocketUrl: 'ws://bidi' },
        execute: vi.fn(
          async (
            callback: (property: string, id: string) => void,
            property: string,
            id: string,
          ) => {
            callback(property, id)
          },
        ),
        getWindowHandle: vi.fn(async () => 'tab-b'),
        getWindowHandles: vi.fn(async () => ['tab-a']),
        options: { hostname: 'localhost' },
      } as never)

      let detachCallback: (() => void) | undefined
      const markCaptureLost = vi.fn(() => true)
      const recorder = {
        ...createRecorder(),
        markCaptureLost,
        observeSessionDetach: vi.fn((callback: () => void) => {
          detachCallback = callback
          return () => {
            detachCallback = undefined
          }
        }),
      }
      const lostEvents: Array<
        Parameters<
          NonNullable<
            ConstructorParameters<
              typeof PuppeteerCaptureEngine
            >[0]['onCaptureLost']
          >
        >[0]
      > = []
      const engine = new PuppeteerCaptureEngine({
        capture: resolveServiceConfiguration({
          capture: { framePriming: false },
        }).options.capture,
        clock,
        connectPuppeteer: async () => puppeteerBrowser as never,
        fileSystem: nodeFileSystem,
        getSessionToken: () => 'tok',
        log: () => {},
        onCaptureLost: (event) => {
          lostEvents.push(event)
        },
        onConnectionFailure: () => {},
        onProtocolChanged: () => {},
        session,
        startScreencast: async () => recorder as never,
        uuid: () => 'u1',
      })

      session.beginRecording('popup')
      const segmentPath = path.join(tempDir, 'popup_part1.webm')
      await fs.writeFile(segmentPath, '')
      await engine.startCapture({
        createOutput: async () => ({
          outputFormat: 'webm',
          outputPath: segmentPath,
          recordingFormat: 'webm',
          recordingPath: segmentPath,
          transcodeEnabled: false,
        }),
        ffmpegPath: 'ffmpeg',
        transcodeOptions: { deleteOriginal: true },
      })

      now = 2_000
      if (order === 'close-then-detach') {
        closed = true
        pageEmitter.emit('close')
        detachCallback?.()
      } else {
        detachCallback?.()
        closed = true
        pageEmitter.emit('close')
      }

      expect(lostEvents).toHaveLength(1)
      expect(markCaptureLost).toHaveBeenCalledTimes(2)
      expect(lostEvents[0]?.captureGeneration).toBe(
        engine.currentCaptureGeneration,
      )
      expect(lostEvents[0]?.isPageClosed()).toBe(true)
      expect(lostEvents[0]?.isSessionDetached()).toBe(true)
      expect(lostEvents[0]?.isBrowserDisconnected()).toBe(false)

      // Wall clock advances 5s before stopCapture(); capturedSeconds reflects
      // the 1s before loss, not the 5s post-loss wait.
      now = 7_000
      const stopped = await engine.stopCapture()
      expect(stopped.capturedSeconds).toBe(1)

      // Late events from the stopped capture generation are ignored.
      browserEmitter.emit('disconnected')
      pageEmitter.emit('close')
      expect(lostEvents).toHaveLength(1)
    },
  )

  it('can invalidate a disconnected browser connection without wiping the recorded protocol', async () => {
    const harness = createHarness()
    await harness.engine.preparePage()
    expect(harness.session.puppeteerBrowser).toBeDefined()
    expect(harness.protocols).toEqual(['bidi+cdp'])

    harness.engine.resetConnection({ preserveProtocol: true })
    expect(harness.session.puppeteerBrowser).toBeUndefined()
    expect(harness.protocols).toEqual(['bidi+cdp'])

    harness.engine.resetConnection()
    expect(harness.protocols).toEqual(['bidi+cdp', 'unsupported'])
  })
})
