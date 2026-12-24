import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type ClockBoundary,
  nodeFileSystem,
  type ProcessBoundary,
  systemClock,
} from '../../src/service/boundaries.js'
import { OWNED_FILE_LEASE_SCHEMA_VERSION } from '../../src/service/owned-file-lease.js'
import {
  createInProcessRecordingSlotState,
  PostProcessSlotScheduler,
  RecordingSlotScheduler,
} from '../../src/service/recording-slots.js'

const noopLogger = () => {}

const withTempDir = async (
  run: (tempDir: string) => Promise<void>,
): Promise<void> => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wdio-slots-'))
  try {
    await run(tempDir)
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true })
  }
}

const createClock = (
  initialNow = 0,
): ClockBoundary & {
  setNow(value: number): void
} => {
  let now = initialNow
  return {
    clearInterval: () => {},
    clearTimeout: () => {},
    delay: async (milliseconds) => {
      now += milliseconds
    },
    now: () => now,
    queueMicrotask,
    setInterval: () => ({}) as NodeJS.Timeout,
    setNow(value): void {
      now = value
    },
    setTimeout: () => ({}) as NodeJS.Timeout,
  }
}

const createProcess = (
  isAlive: (pid: number) => boolean = () => true,
): ProcessBoundary => ({
  environment: () => undefined,
  isAlive,
  pid: 12345,
  platform: 'linux',
})

describe('recording slot scheduler', () => {
  it('shares capacity within a run and isolates a later run from live-looking old locks', async () => {
    await withTempDir(async (tempDir) => {
      const createScheduler = (runId: string) =>
        new RecordingSlotScheduler(
          {
            globalRecordingLockDir: tempDir,
            maxGlobalRecordings: 1,
            recordingStartMode: 'fast-fail',
            recordingStartTimeoutMs: 25,
            runId,
          },
          noopLogger,
          { clock: createClock() },
        )
      const oldRun = createScheduler('old-run')
      const sameRun = createScheduler('old-run')
      const nextRun = createScheduler('next-run')
      try {
        await expect(oldRun.acquire()).resolves.toBe(true)
        await expect(sameRun.acquire()).resolves.toBe(false)
        await expect(nextRun.acquire()).resolves.toBe(true)
        expect(oldRun.resolveLockDir()).toBe(sameRun.resolveLockDir())
        expect(nextRun.resolveLockDir()).not.toBe(oldRun.resolveLockDir())
        await expect(
          fs.stat(oldRun.ownedGlobalRecordingSlotPath ?? ''),
        ).resolves.toBeDefined()
      } finally {
        await Promise.all([
          oldRun.release(),
          sameRun.release(),
          nextRun.release(),
        ])
      }
    })
  })

  it('uses later healthy capacity after an unusable candidate', async () => {
    await withTempDir(async (tempDir) => {
      const lockDir = path.join(tempDir, 'test-run')
      await fs.mkdir(lockDir)
      await fs.mkdir(path.join(lockDir, 'slot-1.lock'))
      const scheduler = new RecordingSlotScheduler(
        {
          globalRecordingLockDir: tempDir,
          runId: 'test-run',
          maxGlobalRecordings: 2,
        },
        noopLogger,
      )
      try {
        await expect(scheduler.acquire()).resolves.toBe(true)
        expect(scheduler.ownedGlobalRecordingSlotPath).toBe(
          path.join(lockDir, 'slot-2.lock'),
        )
      } finally {
        await scheduler.release()
      }
    })
  })

  it('releases local capacity when creating the global directory fails', async () => {
    const state = createInProcessRecordingSlotState()
    const failure = new Error('permission denied')
    const scheduler = new RecordingSlotScheduler(
      { maxConcurrentRecordings: 1, maxGlobalRecordings: 1, runId: 'test-run' },
      noopLogger,
      {
        inProcessState: state,
        fileSystem: {
          ...nodeFileSystem,
          mkdir: async () => {
            throw failure
          },
        },
      },
    )
    await expect(scheduler.acquire()).rejects.toMatchObject({
      name: 'OwnedFileLeaseOperationalError',
      operation: 'create the global slot directory',
      cause: failure,
    })
    expect(state.activeSlots).toBe(0)
  })

  it('refuses to create post-process locks through a linked run directory', async () => {
    await withTempDir(async (root) => {
      const outside = path.join(root, 'outside')
      await fs.mkdir(outside)
      await fs.symlink(
        outside,
        path.join(root, 'run'),
        process.platform === 'win32' ? 'junction' : 'dir',
      )
      const scheduler = new PostProcessSlotScheduler(
        {
          globalRecordingLockDir: root,
          maxGlobalPostProcesses: 1,
          runId: 'run',
        },
        noopLogger,
      )
      await expect(scheduler.acquire()).rejects.toThrow('not a plain directory')
      expect(await fs.readdir(outside)).toEqual([])
    })
  })

  it('keeps post-processing capacity independent from recording capacity', async () => {
    const recordingState = createInProcessRecordingSlotState()
    const postProcessState = createInProcessRecordingSlotState()
    const recording = new RecordingSlotScheduler(
      { maxConcurrentRecordings: 1 },
      noopLogger,
      { inProcessState: recordingState },
    )
    const postProcess = new PostProcessSlotScheduler(
      { maxConcurrentPostProcesses: 1 },
      noopLogger,
      { inProcessState: postProcessState },
    )

    await expect(recording.acquire()).resolves.toBe(true)
    await expect(postProcess.acquire()).resolves.toBe(true)
    expect(recordingState.activeSlots).toBe(1)
    expect(postProcessState.activeSlots).toBe(1)

    await recording.release()
    await postProcess.release()
  })

  it('fast-fails post-processing contention and recovers exited-worker locks', async () => {
    await withTempDir(async (tempDir) => {
      const clock = createClock(100)
      const state = createInProcessRecordingSlotState()
      const lockDir = path.join(tempDir, 'test-run', 'post-process')
      await fs.mkdir(lockDir, { recursive: true })
      await fs.writeFile(
        path.join(lockDir, 'slot-1.lock'),
        JSON.stringify({ pid: 99, startedAt: 1, lastUpdatedAt: 1 }),
      )
      const scheduler = new PostProcessSlotScheduler(
        {
          globalRecordingLockDir: tempDir,
          runId: 'test-run',
          maxConcurrentPostProcesses: 1,
          maxGlobalPostProcesses: 1,
          postProcessStartMode: 'fast-fail',
          postProcessStartTimeoutMs: 150,
        },
        noopLogger,
        {
          clock,
          inProcessState: state,
          process: createProcess(() => false),
        },
      )

      await expect(scheduler.acquire()).resolves.toBe(true)
      expect(scheduler.ownedGlobalPostProcessSlotPath).toBe(
        path.join(lockDir, 'slot-1.lock'),
      )

      const blocked = new PostProcessSlotScheduler(
        {
          maxConcurrentPostProcesses: 1,
          postProcessStartMode: 'fast-fail',
          postProcessStartTimeoutMs: 20,
        },
        noopLogger,
        { inProcessState: state },
      )
      await expect(blocked.acquire()).resolves.toBe(false)
      await scheduler.release()
    })
  })

  it('uses no start timeout in blocking mode', () => {
    const scheduler = new RecordingSlotScheduler(
      { recordingStartMode: 'blocking', recordingStartTimeoutMs: 20 },
      noopLogger,
    )

    expect(scheduler.startTimeoutMs).toBeUndefined()
  })

  it('coordinates blocking in-process ownership across service adapters', async () => {
    const state = createInProcessRecordingSlotState()
    const first = new RecordingSlotScheduler(
      { maxConcurrentRecordings: 1 },
      noopLogger,
      { inProcessState: state },
    )
    const second = new RecordingSlotScheduler(
      { maxConcurrentRecordings: 1 },
      noopLogger,
      { inProcessState: state },
    )

    await expect(first.acquire()).resolves.toBe(true)
    const secondAcquire = second.acquire()
    await Promise.resolve()
    expect(second.ownsRecordingSlot).toBe(false)

    await first.release()
    await expect(secondAcquire).resolves.toBe(true)
    expect(second.ownsRecordingSlot).toBe(true)
    await second.release()
    expect(state.activeSlots).toBe(0)
  })

  it('treats unlimited slots and repeated ownership as immediately available', async () => {
    const unlimited = new RecordingSlotScheduler({}, noopLogger)
    await expect(unlimited.acquire()).resolves.toBe(true)

    const state = createInProcessRecordingSlotState()
    const limited = new RecordingSlotScheduler(
      { maxConcurrentRecordings: 1 },
      noopLogger,
      { inProcessState: state },
    )
    await expect(limited.acquire()).resolves.toBe(true)
    await expect(limited.acquire()).resolves.toBe(true)
    expect(state.activeSlots).toBe(1)
    await limited.release()
  })

  it('resolves explicit and output-relative global lock directories', () => {
    const explicit = new RecordingSlotScheduler(
      {
        globalRecordingLockDir: 'lock-dir',
        runId: 'test-run',
        outputDir: 'videos-output',
      },
      noopLogger,
    )
    const fallback = new RecordingSlotScheduler(
      { outputDir: 'videos-output', runId: 'test-run' },
      noopLogger,
    )

    expect(explicit.resolveLockDir()).toBe(path.join('lock-dir', 'test-run'))
    expect(fallback.resolveLockDir()).toBe(
      path.join('videos-output', '.wdio-video-global-slots', 'test-run'),
    )
  })

  it('writes global ownership metadata and releases the reserved file', async () => {
    await withTempDir(async (tempDir) => {
      const clock = createClock(100)
      const scheduler = new RecordingSlotScheduler(
        {
          globalRecordingLockDir: tempDir,
          maxGlobalRecordings: 1,
          runId: 'test-run',
        },
        noopLogger,
        { clock, process: createProcess() },
      )

      await expect(scheduler.acquire()).resolves.toBe(true)
      const slotPath = scheduler.ownedGlobalRecordingSlotPath
      expect(slotPath).toBe(path.join(tempDir, 'test-run', 'slot-1.lock'))
      const metadata = JSON.parse(
        await fs.readFile(slotPath ?? '', 'utf8'),
      ) as Record<string, unknown>
      expect(metadata).toMatchObject({
        schemaVersion: OWNED_FILE_LEASE_SCHEMA_VERSION,
        ownerToken: expect.any(String),
        pid: 12345,
        createdAt: 100,
        updatedAt: 100,
        payload: { resource: 'recording' },
      })

      await scheduler.release()
      await expect(fs.stat(slotPath ?? '')).rejects.toThrow()
      expect(scheduler.ownsGlobalRecordingSlot).toBe(false)
    })
  })

  it('discards a global slot candidate when metadata cannot be written', async () => {
    await withTempDir(async (directory) => {
      const slot = path.join(directory, 'slot.lock')
      const handle = await nodeFileSystem.openExclusive(slot)
      const close = vi.spyOn(handle, 'close')
      vi.spyOn(handle, 'write').mockRejectedValue(new Error('disk full'))
      const scheduler = new RecordingSlotScheduler(
        { maxGlobalRecordings: 1 },
        noopLogger,
        {
          fileSystem: {
            ...nodeFileSystem,
            openExclusive: async (file) =>
              file === slot ? handle : nodeFileSystem.openExclusive(file),
          },
        },
      )
      await expect(scheduler.openOwnedGlobalSlot(slot)).rejects.toMatchObject({
        name: 'OwnedFileLeaseOperationalError',
        cause: { message: 'disk full' },
      })
      expect(close).toHaveBeenCalledOnce()
      expect(await fs.readdir(directory)).toEqual([])
      expect(scheduler.ownsGlobalRecordingSlot).toBe(false)
    })
  })

  it('keeps live-process slots even when their heartbeat is stale', async () => {
    await withTempDir(async (tempDir) => {
      const slotPath = path.join(tempDir, 'slot.lock')
      const clock = createClock(50_000)
      const scheduler = new RecordingSlotScheduler({}, noopLogger, {
        clock,
        process: createProcess(() => true),
      })

      await fs.writeFile(
        slotPath,
        JSON.stringify({ pid: 99, lastUpdatedAt: clock.now() }),
      )
      await expect(scheduler.openOwnedGlobalSlot(slotPath)).resolves.toBe(false)
      await expect(fs.stat(slotPath)).resolves.toBeDefined()

      await fs.writeFile(
        slotPath,
        JSON.stringify({
          pid: 99,
          lastUpdatedAt: 1,
        }),
      )
      await expect(scheduler.openOwnedGlobalSlot(slotPath)).resolves.toBe(false)
      await expect(fs.stat(slotPath)).resolves.toBeDefined()
    })
  })

  it('does not remove a replacement lock when an old owner releases', async () => {
    await withTempDir(async (tempDir) => {
      const scheduler = new RecordingSlotScheduler(
        {
          globalRecordingLockDir: tempDir,
          maxGlobalRecordings: 1,
          runId: 'test-run',
        },
        noopLogger,
        { clock: createClock(100), process: createProcess() },
      )
      await scheduler.acquire()
      const slotPath = scheduler.ownedGlobalRecordingSlotPath
      expect(slotPath).toBeDefined()
      await fs.writeFile(
        slotPath ?? '',
        JSON.stringify({
          ownerId: 'replacement-owner',
          pid: 22222,
          startedAt: 200,
          lastUpdatedAt: 200,
        }),
      )

      await scheduler.release()

      await expect(fs.readFile(slotPath ?? '', 'utf8')).resolves.toContain(
        'replacement-owner',
      )
    })
  })

  it('removes exited-process slots through the process boundary', async () => {
    await withTempDir(async (tempDir) => {
      const slotPath = path.join(tempDir, 'slot.lock')
      await fs.writeFile(slotPath, JSON.stringify({ pid: 99 }))
      const scheduler = new RecordingSlotScheduler({}, noopLogger, {
        process: createProcess(() => false),
      })

      await expect(scheduler.openOwnedGlobalSlot(slotPath)).resolves.toBe(true)
      await scheduler.release()
      await expect(fs.stat(slotPath)).rejects.toThrow()
    })
  })

  it('allows repeated release calls when no slot is owned', async () => {
    const scheduler = new RecordingSlotScheduler({}, noopLogger)

    await expect(scheduler.release()).resolves.toBeUndefined()
    await expect(scheduler.release()).resolves.toBeUndefined()
  })

  it('diagnoses missing launcher context separately from unsafe run identities', async () => {
    const state = createInProcessRecordingSlotState()
    const scheduler = new RecordingSlotScheduler(
      { maxConcurrentRecordings: 1, maxGlobalRecordings: 1 },
      noopLogger,
      { inProcessState: state },
    )
    await expect(scheduler.acquire()).rejects.toThrow(
      "services: [['puppeteer-video', options]]",
    )
    expect(state.activeSlots).toBe(0)
    expect(() =>
      new RecordingSlotScheduler(
        { runId: '../unsafe' },
        noopLogger,
      ).resolveLockDir(),
    ).toThrow('unsafe')
  })

  it('surfaces global I/O failure and releases its in-process slot', async () => {
    const state = createInProcessRecordingSlotState()
    const clock = createClock()
    const scheduler = new RecordingSlotScheduler(
      {
        maxConcurrentRecordings: 1,
        maxGlobalRecordings: 1,
        runId: 'test-run',
        recordingStartMode: 'fast-fail',
        recordingStartTimeoutMs: 0,
      },
      noopLogger,
      {
        clock,
        fileSystem: {
          ...nodeFileSystem,
          mkdir: async () => {},
          openExclusive: async () => {
            const error = new Error('occupied') as NodeJS.ErrnoException
            error.code = 'EACCES'
            throw error
          },
        },
        inProcessState: state,
      },
    )

    await expect(scheduler.acquire()).rejects.toBeInstanceOf(AggregateError)
    expect(state.activeSlots).toBe(0)
    expect(scheduler.ownsRecordingSlot).toBe(false)
  })
})

describe('timed in-process slot waits', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  const setup = () => {
    vi.useFakeTimers()
    const state = createInProcessRecordingSlotState()
    const create = (timeoutMs?: number, limit = 1) =>
      new RecordingSlotScheduler(
        {
          maxConcurrentRecordings: limit,
          ...(timeoutMs === undefined
            ? {}
            : {
                recordingStartMode: 'fast-fail' as const,
                recordingStartTimeoutMs: timeoutMs,
              }),
        },
        noopLogger,
        { inProcessState: state },
      )
    return { state, create }
  }

  it.each([20, 37])(
    'takes a slot released just before a %i ms deadline',
    async (timeoutMs) => {
      const { state, create } = setup()
      const holder = create()
      const next = create(timeoutMs)
      await holder.acquire()
      const waiting = next.acquire()
      await vi.advanceTimersByTimeAsync(timeoutMs - 1)
      await holder.release()
      await vi.advanceTimersByTimeAsync(30)
      await expect(waiting).resolves.toBe(true)
      expect(state.activeSlots).toBe(1)
      expect(state.waiters).toHaveLength(0)
      expect(vi.getTimerCount()).toBe(0)
      await next.release()
    },
  )

  it.each([1, 20, 25, 37, 2500])(
    'expires at %i ms and never takes a later release',
    async (timeoutMs) => {
      const { state, create } = setup()
      const holder = create()
      const expired = create(timeoutMs)
      await holder.acquire()
      const waiting = expired.acquire()
      await vi.advanceTimersByTimeAsync(timeoutMs - 1)
      expect(state.waiters).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(state.waiters).toHaveLength(0)
      await expect(waiting).resolves.toBe(false)
      await holder.release()
      expect(expired.ownsRecordingSlot).toBe(false)
      expect(state.activeSlots).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it('passes a queued wake-up on if its deadline elapsed before the timer ran', async () => {
    const { state, create } = setup()
    const holder = create()
    await holder.acquire()
    const expired = create(20)
    const next = create()
    const waiting = expired.acquire()
    const following = next.acquire()
    holder.releaseInProcess()
    vi.setSystemTime(Date.now() + 21)
    await expect(waiting).resolves.toBe(false)
    await expect(following).resolves.toBe(true)
    expect(state.activeSlots).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
    await next.release()
  })

  it('does not let a longer-than-native timeout overflow into a 1 ms wait', async () => {
    const { create } = setup()
    const holder = create()
    const next = create(2_147_483_650)
    await holder.acquire()
    const waiting = next.acquire()
    await vi.advanceTimersByTimeAsync(2_147_483_648)
    await holder.release()
    await expect(waiting).resolves.toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    await next.release()
  })

  it('removes a timed waiter cancelled between release and dispatch', async () => {
    const { create, state } = setup()
    const holder = create()
    const cancelled = create(20)
    const next = create(30)
    const controller = new AbortController()
    await holder.acquire()
    const waiting = cancelled.acquire({ signal: controller.signal })
    const following = next.acquire()
    holder.releaseInProcess()
    controller.abort()
    await expect(waiting).resolves.toBe(false)
    await expect(following).resolves.toBe(true)
    expect(cancelled.ownsRecordingSlot).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    expect(state.waiters).toHaveLength(0)
    await next.release()
  })

  it('wakes the first eligible waiter when schedulers have different limits', async () => {
    const { create } = setup()
    const one = create()
    const two = create(undefined, 2)
    await one.acquire()
    await two.acquire()
    const strict = create()
    const flexible = create(20, 2)
    const first = strict.acquire()
    const second = flexible.acquire()
    await two.release()
    await vi.advanceTimersByTimeAsync(25)
    await expect(second).resolves.toBe(true)
    await flexible.release()
    expect(strict.ownsRecordingSlot).toBe(false)
    await one.release()
    await expect(first).resolves.toBe(true)
    await strict.release()
  })
})

// A wait the caller has given up on must stop: a poll that kept going would
// hold the worker's event loop open and could take a slot nobody uses.
describe('cancelling a slot wait', () => {
  it.each([true, false])(
    'stops a global scan if cancelled while a slot opens (acquired: %s)',
    async (acquired) => {
      await withTempDir(async (tempDir) => {
        const controller = new AbortController()
        const scheduler = new RecordingSlotScheduler(
          {
            globalRecordingLockDir: tempDir,
            maxConcurrentRecordings: 1,
            maxGlobalRecordings: 5,
            runId: 'cancel-scan',
          },
          noopLogger,
          { inProcessState: createInProcessRecordingSlotState() },
        )
        const open = scheduler.openOwnedGlobalSlot.bind(scheduler)
        const attempts = vi
          .spyOn(scheduler, 'openOwnedGlobalSlot')
          .mockImplementation(async (slotPath) => {
            const result = acquired && (await open(slotPath))
            controller.abort()
            return result
          })
        try {
          await expect(
            scheduler.acquire({ signal: controller.signal }),
          ).resolves.toBe(false)
          expect(attempts).toHaveBeenCalledOnce()
          expect(scheduler.ownsRecordingSlot).toBe(false)
          expect(scheduler.ownsGlobalRecordingSlot).toBe(false)
          expect(await fs.readdir(scheduler.resolveLockDir())).toEqual([])
        } finally {
          await scheduler.release()
        }
      })
    },
  )

  const sleep = (milliseconds: number): Promise<void> =>
    new Promise((resolve) => {
      setTimeout(resolve, milliseconds)
    })

  it('stops polling a contended global slot as soon as the wait is cancelled', async () => {
    await withTempDir(async (tempDir) => {
      const options = {
        globalRecordingLockDir: tempDir,
        maxGlobalRecordings: 1,
        recordingStartMode: 'blocking' as const,
        resourceLabel: 'post-processing' as const,
        runId: 'cancel-run',
      }
      const holder = new RecordingSlotScheduler(options, noopLogger, {
        clock: systemClock,
        inProcessState: createInProcessRecordingSlotState(),
      })
      await expect(holder.acquire()).resolves.toBe(true)
      let opens = 0
      const waiter = new RecordingSlotScheduler(options, noopLogger, {
        clock: systemClock,
        fileSystem: {
          ...nodeFileSystem,
          openExclusive: async (filePath) => {
            opens += 1
            return nodeFileSystem.openExclusive(filePath)
          },
        },
        inProcessState: createInProcessRecordingSlotState(),
      })
      const controller = new AbortController()

      const waiting = waiter.acquire({ signal: controller.signal })
      await vi.waitFor(() => {
        expect(opens).toBeGreaterThan(0)
      })
      const started = Date.now()
      controller.abort()
      await expect(waiting).resolves.toBe(false)
      // Woken by the abort, not by the next 100 ms poll.
      expect(Date.now() - started).toBeLessThan(80)
      const opensAtCancel = opens

      await sleep(250)
      await holder.release()
      await sleep(150)
      expect(opens).toBe(opensAtCancel)
      expect(waiter.ownsGlobalRecordingSlot).toBe(false)
      expect(waiter.ownsRecordingSlot).toBe(false)
    })
  })

  it('never asks for a slot once the wait is cancelled', async () => {
    await withTempDir(async (tempDir) => {
      const state = createInProcessRecordingSlotState()
      const openExclusive = vi.fn(nodeFileSystem.openExclusive)
      const scheduler = new RecordingSlotScheduler(
        {
          globalRecordingLockDir: tempDir,
          maxConcurrentRecordings: 1,
          maxGlobalRecordings: 1,
          runId: 'run',
        },
        noopLogger,
        {
          fileSystem: { ...nodeFileSystem, openExclusive },
          inProcessState: state,
        },
      )
      const controller = new AbortController()
      controller.abort()

      await expect(
        scheduler.acquire({ signal: controller.signal }),
      ).resolves.toBe(false)
      expect(state.activeSlots).toBe(0)
      expect(openExclusive).not.toHaveBeenCalled()
    })
  })

  it('removes a cancelled in-process waiter so a freed slot is never taken for it', async () => {
    const state = createInProcessRecordingSlotState()
    const create = () =>
      new RecordingSlotScheduler({ maxConcurrentRecordings: 1 }, noopLogger, {
        inProcessState: state,
      })
    const holder = create()
    const cancelled = create()
    await holder.acquire()
    const controller = new AbortController()

    const waiting = cancelled.acquire({ signal: controller.signal })
    await Promise.resolve()
    expect(state.waiters).toHaveLength(1)
    controller.abort()
    await expect(waiting).resolves.toBe(false)
    expect(state.waiters).toHaveLength(0)

    await holder.release()
    await Promise.resolve()
    expect(cancelled.ownsRecordingSlot).toBe(false)
    expect(state.activeSlots).toBe(0)
  })

  it('passes a wake-up to the next waiter when the woken one was cancelled', async () => {
    const state = createInProcessRecordingSlotState()
    const create = () =>
      new RecordingSlotScheduler({ maxConcurrentRecordings: 1 }, noopLogger, {
        inProcessState: state,
      })
    const holder = create()
    const cancelled = create()
    const next = create()
    await holder.acquire()
    const controller = new AbortController()
    const cancelledWait = cancelled.acquire({ signal: controller.signal })
    const nextWait = next.acquire()
    await Promise.resolve()
    expect(state.waiters).toHaveLength(2)

    // The release queues the first waiter's wake-up; the abort lands before
    // it runs.
    const released = holder.release()
    controller.abort()
    await released

    await expect(cancelledWait).resolves.toBe(false)
    await expect(nextWait).resolves.toBe(true)
    expect(cancelled.ownsRecordingSlot).toBe(false)
    expect(next.ownsRecordingSlot).toBe(true)
    expect(state.activeSlots).toBe(1)
    await next.release()
  })

  it('settles an unbounded in-process wait that was cancelled before it began', async () => {
    const state = createInProcessRecordingSlotState()
    state.activeSlots = 1
    const scheduler = new RecordingSlotScheduler(
      { maxConcurrentRecordings: 1 },
      noopLogger,
      { inProcessState: state },
    )
    const controller = new AbortController()
    controller.abort()

    const settled = await Promise.race([
      scheduler.acquireInProcess(undefined, controller.signal),
      sleep(200).then(() => 'unsettled' as const),
    ])

    expect(settled).toBe(false)
    expect(state.waiters).toHaveLength(0)
  })

  it('does not create a lock directory for an already cancelled global wait', async () => {
    await withTempDir(async (tempDir) => {
      const scheduler = new RecordingSlotScheduler(
        {
          globalRecordingLockDir: tempDir,
          maxGlobalRecordings: 1,
          runId: 'cancelled',
        },
        noopLogger,
      )
      expect(
        await scheduler.acquireGlobal(undefined, AbortSignal.abort()),
      ).toBe(false)
      expect(await fs.readdir(tempDir)).toEqual([])
    })
  })

  it('takes no global slot when the wait is cancelled while its directory is made', async () => {
    await withTempDir(async (tempDir) => {
      const controller = new AbortController()
      const openExclusive = vi.fn(nodeFileSystem.openExclusive)
      const scheduler = new RecordingSlotScheduler(
        {
          globalRecordingLockDir: tempDir,
          maxGlobalRecordings: 1,
          runId: 'cancel-mkdir',
        },
        noopLogger,
        {
          fileSystem: {
            ...nodeFileSystem,
            mkdir: async (directory) => {
              await nodeFileSystem.mkdir(directory)
              controller.abort()
            },
            openExclusive,
          },
          inProcessState: createInProcessRecordingSlotState(),
        },
      )

      await expect(
        scheduler.acquireGlobal(undefined, controller.signal),
      ).resolves.toBe(false)
      expect(openExclusive).not.toHaveBeenCalled()
      expect(scheduler.ownsGlobalRecordingSlot).toBe(false)
    })
  })

  it('stops a fast-fail in-process wait when cancelled', async () => {
    const state = createInProcessRecordingSlotState()
    state.activeSlots = 1
    const scheduler = new RecordingSlotScheduler(
      {
        maxConcurrentRecordings: 1,
        recordingStartMode: 'fast-fail',
        recordingStartTimeoutMs: 60_000,
      },
      noopLogger,
      { clock: systemClock, inProcessState: state },
    )
    const controller = new AbortController()

    const waiting = scheduler.acquire({ signal: controller.signal })
    await sleep(40)
    const started = Date.now()
    controller.abort()
    await expect(waiting).resolves.toBe(false)
    expect(Date.now() - started).toBeLessThan(80)
  })

  it('passes the signal through the post-processing scheduler', async () => {
    const state = createInProcessRecordingSlotState()
    state.activeSlots = 1
    const scheduler = new PostProcessSlotScheduler(
      { maxConcurrentPostProcesses: 1 },
      noopLogger,
      { inProcessState: state },
    )
    const controller = new AbortController()

    const waiting = scheduler.acquire({ signal: controller.signal })
    controller.abort()
    await expect(waiting).resolves.toBe(false)
    expect(state.waiters).toHaveLength(0)
  })
})
