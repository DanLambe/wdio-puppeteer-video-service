import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  nodeDiskSpace,
  nodeFileSystem,
  nodeProcess,
  readPlainFileSnapshot,
  systemClock,
} from '../../src/service/boundaries.js'

describe('service runtime boundaries', () => {
  it('rejects a non-file opened after lstat without reading or retrying it', async () => {
    const filePath = import.meta.filename
    const handle = await nodeFileSystem.openRead(filePath)
    const read = vi.spyOn(handle, 'readFile')
    const close = vi.spyOn(handle, 'close')
    vi.spyOn(handle, 'stat').mockResolvedValue(
      await nodeFileSystem.lstat(path.dirname(filePath)),
    )
    await expect(
      readPlainFileSnapshot(filePath, {
        ...nodeFileSystem,
        openRead: async () => handle,
      }),
    ).rejects.toThrow(TypeError)
    expect(read).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledOnce()
  })

  it('delegates clock and microtask operations to Node', async () => {
    vi.useFakeTimers()
    try {
      const timeoutCallback = vi.fn()
      const intervalCallback = vi.fn()
      const microtaskCallback = vi.fn()
      const timeout = systemClock.setTimeout(timeoutCallback, 5)
      const interval = systemClock.setInterval(intervalCallback, 5)
      systemClock.queueMicrotask(microtaskCallback)

      await vi.advanceTimersByTimeAsync(5)
      systemClock.clearTimeout(timeout)
      systemClock.clearInterval(interval)
      const delayTask = systemClock.delay(1)
      await vi.advanceTimersByTimeAsync(1)
      await delayTask

      expect(timeoutCallback).toHaveBeenCalledOnce()
      expect(intervalCallback).toHaveBeenCalledOnce()
      expect(microtaskCallback).toHaveBeenCalledOnce()
      expect(systemClock.now()).toBeGreaterThan(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('ends a delay early and quietly when its signal aborts', async () => {
    vi.useFakeTimers()
    try {
      const expiry = new AbortController()
      const settled = vi.fn()
      const delayTask = systemClock.delay(10_000, expiry.signal).then(settled)

      await vi.advanceTimersByTimeAsync(1)
      expect(settled).not.toHaveBeenCalled()
      expiry.abort()
      await delayTask

      expect(settled).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('performs filesystem operations through the injected contract', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wdio-boundary-'))
    const nestedDir = path.join(tempDir, 'nested')
    const filePath = path.join(nestedDir, 'exclusive.txt')
    try {
      await nodeFileSystem.mkdir(nestedDir)
      const handle = await nodeFileSystem.openExclusive(filePath)
      await handle.writeFile('boundary')
      await handle.close()

      const reader = await nodeFileSystem.openRead(filePath)
      try {
        await expect(reader.readFile('utf8')).resolves.toBe('boundary')
      } finally {
        await reader.close()
      }
      await expect(nodeFileSystem.stat(filePath)).resolves.toMatchObject({
        mtimeMs: expect.any(Number),
      })
      await nodeFileSystem.unlink(filePath)
      await expect(fs.stat(filePath)).rejects.toThrow()
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  })

  it('reads the free space of the volume holding a directory', async () => {
    const free = await nodeDiskSpace.freeBytes(os.tmpdir())

    expect(Number.isFinite(free)).toBe(true)
    expect(free).toBeGreaterThanOrEqual(0)
    await expect(
      nodeDiskSpace.freeBytes(
        path.join(os.tmpdir(), 'wdio-no-such-directory-1'),
      ),
    ).rejects.toThrow()
  })

  it('exposes process properties and environment lookup', () => {
    const variableName = 'WDIO_VIDEO_BOUNDARY_TEST'
    const previousValue = process.env[variableName]
    process.env[variableName] = 'configured'
    try {
      expect(nodeProcess.pid).toBe(process.pid)
      expect(nodeProcess.platform).toBe(process.platform)
      expect(nodeProcess.environment(variableName)).toBe('configured')
      expect(nodeProcess.isAlive(process.pid)).toBe(true)
    } finally {
      if (previousValue === undefined) {
        delete process.env[variableName]
      } else {
        process.env[variableName] = previousValue
      }
    }
  })
})
