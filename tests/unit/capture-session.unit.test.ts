import { EventEmitter, type Browser as PuppeteerBrowser } from 'puppeteer-core'
import { describe, expect, it, vi } from 'vitest'
import { CaptureSession } from '../../src/service/capture-session.js'
import type { ActiveSegment } from '../../src/service/constants.js'
import type { ScreencastRecorder } from '../../src/service/screencast-recorder.js'

const createSegment = (recordingPath = 'capture.webm') =>
  ({ recordingPath }) as ActiveSegment

describe('capture session tab provenance', () => {
  it('keeps an observed close across recordings but forgets it on disconnect', () => {
    const session = new CaptureSession()
    const browser = { connected: true } as PuppeteerBrowser
    let closed = false
    const page = { isClosed: () => closed }
    const record = () => {
      session.attachCapture({
        page,
        recorder: {} as ScreencastRecorder,
        segment: createSegment(),
        windowHandle: 'tab-b',
      })
      session.detachCapture()
    }
    session.setConnection(browser, 'bidi+cdp')
    session.beginRecording('first')
    record()
    expect(session.isTabClosed('tab-b')).toBe(false)
    session.resetRecording()
    session.beginRecording('second')
    closed = true
    expect(session.isTabClosed('tab-b')).toBe(true)
    closed = false
    expect(session.isTabClosed('tab-b')).toBe(true)
    expect(session.isTabClosed('unknown')).toBe(false)
    session.invalidateConnection()
    expect(session.isTabClosed('tab-b')).toBe(false)
    session.setConnection(browser, 'classic+cdp')
    closed = true
    record()
    expect(session.isTabClosed('tab-b')).toBe(false)
  })

  it('observes each BiDi page once and releases its listener on close or replacement', () => {
    const session = new CaptureSession()
    const browser = { connected: true } as PuppeteerBrowser
    const createPage = () =>
      Object.assign(new EventEmitter<{ close: undefined }>(), {
        isClosed: vi.fn(() => false),
      })
    const attach = (
      page: ReturnType<typeof createPage>,
      windowHandle: string,
    ) => {
      session.attachCapture({
        page,
        recorder: {} as ScreencastRecorder,
        segment: createSegment(),
        windowHandle,
      })
      session.detachCapture()
    }
    const existing = vi.fn()
    const first = createPage()
    first.on('close', existing)
    session.setConnection(browser, 'bidi+cdp')
    for (const test of ['one', 'two', 'three']) {
      session.beginRecording(test)
      attach(first, 'tab-b')
      session.resetRecording()
      expect(first.listenerCount('close')).toBe(2)
    }
    session.beginRecording('four')
    const replacement = createPage()
    attach(replacement, 'tab-b')
    expect(first.listenerCount('close')).toBe(1)
    first.emit('close', undefined)
    expect(existing).toHaveBeenCalledOnce()
    expect(session.isTabClosed('tab-b')).toBe(false)
    replacement.emit('close', undefined)
    expect(replacement.listenerCount('close')).toBe(0)
    replacement.isClosed.mockClear()
    session.setConnection(browser, 'bidi+cdp')
    expect(session.isTabClosed('tab-b')).toBe(true)
    expect(replacement.isClosed).not.toHaveBeenCalled()

    const survivor = createPage()
    attach(survivor, 'tab-a')
    session.setConnection({ connected: true } as PuppeteerBrowser, 'bidi+cdp')
    expect(survivor.listenerCount('close')).toBe(0)
    expect(session.isTabClosed('tab-b')).toBe(false)
    attach(survivor, 'tab-a')
    session.clearBrowser()
    expect(survivor.listenerCount('close')).toBe(0)
  })

  it('numbers tabs by first use and records why each segment started', () => {
    const session = new CaptureSession()
    const attach = (windowHandle: string | undefined, reason?: 'command') => {
      session.attachCapture({
        recorder: {} as ScreencastRecorder,
        segment: {} as ActiveSegment,
        windowHandle,
        ...(reason ? { reason } : {}),
      })
      session.detachCapture()
    }
    session.beginRecording('tabs')
    expect(session.currentSegmentStarted).toBe(false)

    attach('tab-a')
    expect(session.currentSegmentStarted).toBe(true)
    session.advanceSegment()
    attach('tab-b')
    session.advanceSegment()
    attach('tab-a', 'command')
    session.advanceSegment()
    attach(undefined)

    expect([...session.segmentTabs]).toEqual([
      [1, { contextId: 'tab-a', ordinal: 1, reason: 'start' }],
      [2, { contextId: 'tab-b', ordinal: 2, reason: 'command' }],
      [3, { contextId: 'tab-a', ordinal: 1, reason: 'command' }],
    ])
    // Segment 4 attached without a window handle: started state is independent
    // of optional tab metadata so a marker fallback never reuses a part number.
    expect(session.currentSegmentStarted).toBe(true)
    session.advanceSegment()
    expect(session.currentSegmentStarted).toBe(false)

    session.resetRecording()
    expect(session.segmentTabs.size).toBe(0)
    expect(session.currentSegmentStarted).toBe(false)
  })
})

describe('capture session', () => {
  it('owns browser and protocol connection state', () => {
    const session = new CaptureSession()
    const browser = { sessionId: 'session-1' } as never
    const puppeteerBrowser = { connected: true } as PuppeteerBrowser

    session.setBrowser(browser)
    session.setConnection(puppeteerBrowser, 'bidi+cdp')

    expect(session.browser).toBe(browser)
    expect(session.puppeteerBrowser).toBe(puppeteerBrowser)
    expect(session.protocol).toBe('bidi+cdp')

    session.clearBrowser()
    expect(session.browser).toBeUndefined()
    expect(session.puppeteerBrowser).toBeUndefined()
    expect(session.protocol).toBe('unsupported')
  })

  it('enforces one attached capture for an initialized recording', () => {
    const session = new CaptureSession()
    const recorder = { id: 'recorder' } as unknown as ScreencastRecorder
    const segment = createSegment()

    expect(() =>
      session.attachCapture({
        recorder,
        segment,
        windowHandle: undefined,
      }),
    ).toThrow('before recording is initialized')

    session.beginRecording('checkout')
    session.attachCapture({
      recorder,
      segment,
      windowHandle: 'window-1',
    })

    expect(session.hasCapture).toBe(true)
    expect(session.isRecordingActive).toBe(true)
    expect(session.recorder).toBe(recorder)
    expect(session.activeSegment).toBe(segment)
    expect(session.currentWindowHandle).toBe('window-1')
    expect(() =>
      session.attachCapture({
        recorder,
        segment,
        windowHandle: undefined,
      }),
    ).toThrow('more than one capture')
    expect(() => session.beginRecording('other')).toThrow(
      'while capture is attached',
    )

    expect(session.detachCapture()).toEqual({ recorder, segment })
    expect(session.hasCapture).toBe(false)
    expect(session.isRecordingActive).toBe(true)
  })

  it('tracks segments and immutable retained-path snapshots', () => {
    const session = new CaptureSession()
    session.beginRecording('checkout')
    session.addRecordedPath('part1.webm')
    const firstSnapshot = session.recordedPaths

    expect(session.currentSegment).toBe(1)
    expect(session.advanceSegment()).toBe(2)
    expect(firstSnapshot).toEqual(['part1.webm'])
    expect(Object.isFrozen(firstSnapshot)).toBe(true)

    session.addRecordedPath('part2.webm')
    session.deleteRecordedPath('part1.webm')
    expect(session.recordedPaths).toEqual(['part2.webm'])
    session.clearRecordedPaths()
    expect(session.recordedPaths).toEqual([])
  })

  it('resets all recording invariants and returns any detached capture', () => {
    const session = new CaptureSession()
    const recorder = {} as ScreencastRecorder
    const segment = createSegment()
    session.beginRecording('checkout')
    session.attachCapture({
      recorder,
      segment,
      windowHandle: 'window-1',
    })
    session.addRecordedPath('part1.webm')
    session.setWindowHandle('window-2')

    expect(session.resetRecording()).toEqual({ recorder, segment })
    expect(session.currentSegment).toBe(0)
    expect(session.currentTestSlug).toBe('')
    expect(session.currentWindowHandle).toBeUndefined()
    expect(session.recordedPaths).toEqual([])
    expect(session.isRecordingActive).toBe(false)
    expect(() => session.advanceSegment()).toThrow(
      'without an active recording',
    )
  })
})

describe('capture session held segments', () => {
  it('holds stopped segments in part order until each is released', () => {
    const session = new CaptureSession()
    expect(() =>
      session.holdSegment(createSegment(), { capturedSeconds: 0, clean: true }),
    ).toThrow('without an active recording')
    session.beginRecording('held')
    const segment = createSegment('part1.webm')
    session.attachCapture({
      recorder: {} as ScreencastRecorder,
      segment,
      windowHandle: 'tab-a',
    })
    session.detachCapture()
    const first = session.holdSegment(segment, {
      capturedSeconds: 0,
      clean: true,
    })
    session.advanceSegment()
    const second = session.holdSegment(createSegment('part2.webm'), {
      capturedSeconds: 0,
      clean: false,
    })
    session.addRecordedPath('part1.webm')

    expect(first).toEqual({
      capturedSeconds: 0,
      clean: true,
      part: 1,
      segment,
      tab: { contextId: 'tab-a', ordinal: 1, reason: 'start' },
    })
    // A part that never attached a tab holds none.
    expect(second).toEqual({
      capturedSeconds: 0,
      clean: false,
      part: 2,
      segment: createSegment('part2.webm'),
    })
    expect(session.heldSegments).toEqual([first, second])
    expect(session.filePaths).toEqual(['part1.webm', 'part2.webm'])

    session.releaseHeldSegment(first)
    session.releaseHeldSegment(first)
    expect(session.heldSegments).toEqual([second])

    session.clearHeldSegments()
    expect(session.heldSegments).toEqual([])
    session.holdSegment(createSegment('part2.webm'), {
      capturedSeconds: 0,
      clean: true,
    })
    session.beginRecording('next')
    expect(session.heldSegments).toEqual([])
    session.holdSegment(createSegment('part1.webm'), {
      capturedSeconds: 0,
      clean: true,
    })
    session.resetRecording()
    expect(session.filePaths).toEqual([])
  })

  it('tracks ordered retained segments and missing parts independently of filenames', () => {
    const session = new CaptureSession()
    session.beginRecording('collision')

    session.retainSegment(
      {
        part: 3,
        tab: { contextId: 'tab-a', ordinal: 1, reason: 'command' },
      },
      'videos/collision_part3.webm',
    )
    session.retainSegment(
      {
        part: 2,
        tab: { contextId: 'tab-b', ordinal: 2, reason: 'command' },
      },
      'videos/collision_run2_part2.webm',
    )
    session.retainSegment(
      {
        part: 1,
        tab: { contextId: 'tab-a', ordinal: 1, reason: 'start' },
      },
      'videos/collision_part1.webm',
    )
    session.markSegmentMissing(4)

    expect(session.retainedSegments).toEqual([
      {
        part: 1,
        path: 'videos/collision_part1.webm',
        tab: { contextId: 'tab-a', ordinal: 1, reason: 'start' },
      },
      {
        part: 2,
        path: 'videos/collision_run2_part2.webm',
        tab: { contextId: 'tab-b', ordinal: 2, reason: 'command' },
      },
      {
        part: 3,
        path: 'videos/collision_part3.webm',
        tab: { contextId: 'tab-a', ordinal: 1, reason: 'command' },
      },
    ])
    expect(session.missingSegmentParts).toEqual([4])

    session.deleteRecordedPath('videos/collision_run2_part2.webm')
    expect(session.retainedSegments.map((entry) => entry.part)).toEqual([1, 3])

    session.resetRecording()
    expect(session.retainedSegments).toEqual([])
    expect(session.missingSegmentParts).toEqual([])
  })

  it('removes a superseded path from recordedPaths when re-retaining the same part', () => {
    const session = new CaptureSession()
    session.beginRecording('replace')

    session.retainSegment({ part: 1 }, 'videos/replace_part1.webm')
    session.retainSegment({ part: 1 }, 'videos/replace_run2_part1.webm')

    expect(session.recordedPaths).toEqual(['videos/replace_run2_part1.webm'])
    expect(session.retainedSegments).toEqual([
      { part: 1, path: 'videos/replace_run2_part1.webm' },
    ])

    // If another part shares the superseded path, keep it in recordedPaths.
    session.retainSegment({ part: 2 }, 'videos/shared.webm')
    session.retainSegment({ part: 3 }, 'videos/shared.webm')
    session.retainSegment({ part: 2 }, 'videos/replace_part2.webm')
    expect(session.recordedPaths).toEqual([
      'videos/replace_run2_part1.webm',
      'videos/shared.webm',
      'videos/replace_part2.webm',
    ])
  })
})
