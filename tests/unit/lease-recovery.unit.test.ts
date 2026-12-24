import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  nodeFileSystem,
  nodeProcess,
  systemClock,
} from '../../src/service/boundaries.js'
import { isSameFile } from '../../src/service/lease-files.js'
import {
  cleanupStaleOwnedFileLease,
  tryAcquireOwnedFileLease,
} from '../../src/service/owned-file-lease.js'

const dead = '{"pid":12345}'
const token = 'f'.repeat(24)
const guardName = `.wl-${createHash('sha256').update('lease').digest('hex').slice(0, 16)}`
const owner = {
  ...nodeProcess,
  pid: 123,
  isAlive: (pid: number) => pid === 123,
}
const windows = { ...owner, platform: 'win32' as const }
const failedIO = (code: string) => Object.assign(new Error(code), { code })

describe('owned file lease recovery interleavings', () => {
  let dir: string
  let guard: string
  let options: { filePath: string; invalidStaleMs: number }
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wdio-lease-race-'))
    guard = path.join(dir, guardName)
    options = { filePath: path.join(dir, 'lease'), invalidStaleMs: 5000 }
    await fs.writeFile(options.filePath, dead)
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await fs.rm(dir, { recursive: true, force: true })
  })

  it.each([
    ['legacy', { pid: 123, createdAt: 1 }, 12000],
    [
      'updated',
      {
        pid: 123,
        schemaVersion: 1,
        ownerToken: token,
        createdAt: 1,
        updatedAt: 11000,
      },
      12000,
    ],
    [
      'clock rollback',
      {
        pid: 123,
        schemaVersion: 1,
        ownerToken: token,
        createdAt: 1,
        updatedAt: 1,
      },
      9900,
    ],
    [
      'current launch',
      {
        pid: 123,
        schemaVersion: 1,
        ownerToken: token,
        createdAt: 9999,
        updatedAt: 9999,
      },
      12000,
    ],
  ] as const)(
    'preserves a same-PID lease with uncertain ownership (%s)',
    async (_, metadata, now) => {
      const original = JSON.stringify(metadata)
      await fs.writeFile(options.filePath, original)
      await expect(
        cleanupStaleOwnedFileLease(options, {
          process: { ...owner, startedAt: 10000 },
          clock: { ...systemClock, now: () => now },
        }),
      ).resolves.toBe(false)
      expect(await fs.readFile(options.filePath, 'utf8')).toBe(original)
    },
  )

  it.each([
    [123, 1, true],
    [123, 9999, false],
    [123, 10500, false],
    [123, undefined, false],
    [124, 1, false],
  ] as const)(
    'checks PID %i and start time against guard creation %s',
    async (pid, createdAt, expected) => {
      await fs.mkdir(guard)
      await fs.writeFile(
        path.join(guard, token),
        JSON.stringify({ schemaVersion: 1, ownerToken: token, pid, createdAt }),
      )
      const process = {
        ...owner,
        startedAt: 10000,
        isAlive: (candidate: number) => candidate !== 12345,
      }
      await expect(
        cleanupStaleOwnedFileLease(options, { process }),
      ).resolves.toBe(expected)
      if (!expected) {
        expect(await fs.readdir(guard)).toEqual([token])
      }
    },
  )

  it.each([
    'contended',
    'zero inode',
    'unlink failure',
    'guard failure',
  ] as const)(
    'does not strand a live PID after post-write verification fails (%s)',
    async (kind) => {
      const { filePath } = options
      await fs.unlink(filePath)
      if (kind === 'contended') {
        await fs.mkdir(guard)
        await fs.writeFile(
          path.join(guard, token),
          JSON.stringify({ pid: owner.pid, ownerToken: token }),
        )
      }
      const failure = failedIO('EIO')
      const fileSystem = {
        ...nodeFileSystem,
        async openExclusive(file: string) {
          const handle = await nodeFileSystem.openExclusive(file)
          if (file === filePath) {
            const stats = await handle.stat({ bigint: true })
            if (kind === 'zero inode') {
              stats.ino = 0n
            }
            vi.spyOn(handle, 'stat')
              .mockResolvedValueOnce(stats)
              .mockRejectedValueOnce(failure)
          }
          return handle
        },
        async openRead(file: string) {
          const handle = await nodeFileSystem.openRead(file)
          if (kind === 'zero inode' && file === filePath) {
            vi.spyOn(handle, 'stat').mockResolvedValue(
              Object.assign(await handle.stat({ bigint: true }), { ino: 0n }),
            )
          }
          return handle
        },
        async lstat(file: string) {
          const stats = await nodeFileSystem.lstat(file)
          if (kind === 'zero inode' && file === filePath) {
            stats.ino = 0n
          }
          return stats
        },
        async unlink(file: string) {
          if (kind === 'unlink failure' && file === filePath) {
            throw failedIO('EACCES')
          }
          return fs.unlink(file)
        },
        async mkdirExclusive(directory: string) {
          if (kind === 'guard failure') {
            throw failedIO('ENOSPC')
          }
          return nodeFileSystem.mkdirExclusive(directory)
        },
      }
      await expect(
        tryAcquireOwnedFileLease(options, { process: owner, fileSystem }),
      ).rejects.toMatchObject({ cause: failure })
      if (kind === 'contended') {
        await fs.unlink(path.join(guard, token))
        await fs.rmdir(guard)
      }
      if (kind === 'zero inode') {
        await expect(fs.stat(filePath)).rejects.toMatchObject({
          code: 'ENOENT',
        })
      } else {
        expect(await fs.readFile(filePath, 'utf8')).toBe('')
        await fs.utimes(filePath, 1, 1)
      }
      const peer = await tryAcquireOwnedFileLease(options, { process: owner })
      expect(await peer?.release()).toBe(true)
    },
  )

  it.each(['reclaim', 'fence'])(
    'retries Windows EPERM when the peer releases its guard before lstat (%s)',
    async (mode) => {
      const rename = vi
        .fn(nodeFileSystem.rename)
        .mockRejectedValueOnce(failedIO('EPERM'))
      const deps = {
        fileSystem: { ...nodeFileSystem, rename },
        process: windows,
      }
      if (mode === 'reclaim') {
        expect(await cleanupStaleOwnedFileLease(options, deps)).toBe(true)
      } else {
        await fs.unlink(options.filePath)
        const lease = await tryAcquireOwnedFileLease(
          { ...options, invalidStaleMs: 0 },
          deps,
        )
        expect(await lease?.release()).toBe(true)
      }
      expect(rename).toHaveBeenCalledTimes(2)
      expect(await fs.readdir(dir)).toEqual([])
    },
  )

  it.each(['openRead', 'mkdirExclusive'] as const)(
    'polls through a transient %s failure while fencing a stalled writer',
    async (method) => {
      await fs.unlink(options.filePath)
      const clock = {
        ...systemClock,
        now: () => Date.now() + 10000,
        delay: vi.fn().mockResolvedValue(undefined),
      }
      const fileSystem = {
        ...nodeFileSystem,
        [method]: vi
          .fn(nodeFileSystem[method])
          .mockRejectedValueOnce(failedIO('EAGAIN')),
      }
      const lease = await tryAcquireOwnedFileLease(options, {
        fileSystem,
        clock,
        process: windows,
      })
      expect(await lease?.release()).toBe(true)
      expect(clock.delay).toHaveBeenCalledExactlyOnceWith(25)
    },
  )

  it.each(['EBUSY', 'EPERM'])(
    'retries Windows %s when removing the empty recovery guard',
    async (code) => {
      const rmdir = vi
        .fn(nodeFileSystem.rmdir)
        .mockRejectedValueOnce(failedIO(code))
      expect(
        await cleanupStaleOwnedFileLease(options, {
          process: windows,
          fileSystem: { ...nodeFileSystem, rmdir },
        }),
      ).toBe(true)
      expect(rmdir).toHaveBeenCalledTimes(2)
      expect(await fs.readdir(dir)).toEqual([])
    },
  )

  it.each(['EBUSY', 'EPERM'])(
    'retries both release ownership checks and unlink after a brief Windows %s',
    async (code) => {
      await fs.unlink(options.filePath)
      const delay = vi.fn(systemClock.delay).mockResolvedValue(undefined)
      const openRead = vi.fn(nodeFileSystem.openRead)
      const unlink = vi
        .fn(nodeFileSystem.unlink)
        .mockRejectedValueOnce(failedIO(code))
      const lease = await tryAcquireOwnedFileLease(options, {
        process: windows,
        clock: { ...systemClock, delay },
        fileSystem: { ...nodeFileSystem, openRead, unlink },
      })
      openRead
        .mockRejectedValueOnce(failedIO(code))
        .mockImplementationOnce(nodeFileSystem.openRead)
        .mockRejectedValueOnce(failedIO(code))
      expect(await lease?.release()).toBe(true)
      expect(unlink).toHaveBeenCalledTimes(2)
      expect(delay.mock.calls).toEqual([[10], [10], [10]])
      expect(await fs.readdir(dir)).toEqual([])
    },
  )

  it.each([
    ['win32', 'EPERM', 3],
    ['win32', 'EACCES', 1],
    ['linux', 'EPERM', 1],
  ] as const)(
    'bounds release attempts on %s for persistent %s',
    async (platform, code, attempts) => {
      await fs.unlink(options.filePath)
      const delay = vi.fn(systemClock.delay).mockResolvedValue(undefined)
      const unlink = vi
        .fn(nodeFileSystem.unlink)
        .mockRejectedValue(failedIO(code))
      const lease = await tryAcquireOwnedFileLease(options, {
        process: { ...owner, platform },
        clock: { ...systemClock, delay },
        fileSystem: { ...nodeFileSystem, unlink },
      })
      expect(await lease?.release()).toBe(false)
      expect(unlink).toHaveBeenCalledTimes(attempts)
      expect(delay.mock.calls).toEqual(attempts === 3 ? [[10], [20]] : [])
      expect(await fs.readFile(options.filePath, 'utf8')).toContain(
        lease?.ownerToken,
      )
    },
  )

  it('rechecks ownership before retrying unlink after a Windows sharing violation', async () => {
    await fs.unlink(options.filePath)
    const unlink = vi
      .fn(nodeFileSystem.unlink)
      .mockRejectedValueOnce(failedIO('EBUSY'))
    const clock = {
      ...systemClock,
      delay: async () => {
        await fs.writeFile(options.filePath, dead)
      },
    }
    const lease = await tryAcquireOwnedFileLease(options, {
      process: windows,
      clock,
      fileSystem: { ...nodeFileSystem, unlink },
    })
    expect(await lease?.release()).toBe(false)
    expect(unlink).toHaveBeenCalledOnce()
    expect(await fs.readFile(options.filePath, 'utf8')).toBe(dead)
  })

  const pauseRemoval = (target: string) => {
    const paused = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const fileSystem = {
      ...nodeFileSystem,
      async unlink(file: string) {
        if (file === target) {
          paused.resolve()
          await resume.promise
        }
        await fs.unlink(file)
      },
    }
    return { paused: paused.promise, resume: resume.resolve, fileSystem }
  }

  it('serializes competing stale removals through the final unlink', async () => {
    const a = pauseRemoval(options.filePath)
    const first = cleanupStaleOwnedFileLease(options, {
      process: owner,
      fileSystem: a.fileSystem,
    })
    await Promise.race([a.paused, first])
    const second = await cleanupStaleOwnedFileLease(options, { process: owner })
    a.resume()
    expect(await first).toBe(true)
    expect(second).toBe(false)
    expect(await fs.readdir(dir)).toEqual([])
  })

  it('reports success even if a peer immediately replaces a released lease', async () => {
    await fs.unlink(options.filePath)
    const fileSystem = {
      ...nodeFileSystem,
      async unlink(file: string) {
        await fs.unlink(file)
        await fs.writeFile(file, 'replacement', { flag: 'wx' })
      },
    }
    const lease = await tryAcquireOwnedFileLease(options, {
      process: owner,
      fileSystem,
    })
    expect(await lease?.release()).toBe(true)
    expect(await fs.readFile(options.filePath, 'utf8')).toBe('replacement')
  })

  it.each(['dead', 'malformed'])(
    'a delayed reclaimer of a %s guard cannot remove its successor',
    async (kind) => {
      const marker = path.join(guard, token)
      await fs.mkdir(guard)
      await fs.writeFile(
        marker,
        kind === 'dead'
          ? JSON.stringify({ ownerToken: token, pid: 12345 })
          : '!',
      )
      await fs.utimes(marker, 1, 1)
      const b = pauseRemoval(marker)
      const delayed = cleanupStaleOwnedFileLease(options, {
        process: owner,
        fileSystem: b.fileSystem,
      })
      await Promise.race([b.paused, delayed])
      const a = pauseRemoval(options.filePath)
      const first = cleanupStaleOwnedFileLease(options, {
        process: owner,
        fileSystem: a.fileSystem,
      })
      await Promise.race([a.paused, first])
      b.resume()
      const second = await delayed
      const markers = await fs.readdir(guard)
      a.resume()
      expect(await first).toBe(true)
      expect(second).toBe(false)
      expect(markers).toEqual([expect.stringMatching(/^[0-9a-f]{24}$/)])
      expect(markers).not.toContain(token)
      const replacement = await tryAcquireOwnedFileLease(options, {
        process: owner,
      })
      expect(await replacement?.release()).toBe(true)
      expect(await fs.readdir(dir)).toEqual([])
    },
  )

  it.each(['write', 'fail'])(
    'fences a delayed %s behind an active reclaimer and keeps the successor',
    async (mode) => {
      await fs.unlink(options.filePath)
      const opened = Promise.withResolvers<void>()
      const write = Promise.withResolvers<void>()
      const polling = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      let now = Date.now()
      const clock = {
        ...systemClock,
        now: () => now,
        async delay() {
          polling.resolve()
          await resume.promise
        },
      }
      const fileSystem = {
        ...nodeFileSystem,
        async openExclusive(file: string) {
          const handle = await nodeFileSystem.openExclusive(file)
          if (file === options.filePath) {
            vi.spyOn(handle, 'truncate').mockImplementationOnce(async () => {
              opened.resolve()
              await write.promise
              if (mode === 'fail') {
                throw new Error('write failed')
              }
            })
          }
          return handle
        },
      }
      const writer = tryAcquireOwnedFileLease(options, {
        process: owner,
        clock,
        fileSystem,
      }).catch((error: unknown) => error)
      await Promise.race([opened.promise, writer])
      now += 2 * options.invalidStaleMs
      const a = pauseRemoval(options.filePath)
      const cleanup = cleanupStaleOwnedFileLease(options, {
        process: owner,
        clock,
        fileSystem: a.fileSystem,
      })
      await Promise.race([a.paused, cleanup])
      write.resolve()
      const waited = await Promise.race([
        polling.promise.then(() => true),
        writer.then(() => false),
      ])
      a.resume()
      expect(await cleanup).toBe(true)
      const next = await tryAcquireOwnedFileLease(options, { process: owner })
      resume.resolve()
      const result = await writer
      expect(await next?.isOwner()).toBe(true)
      expect(await next?.release()).toBe(true)
      if (mode === 'fail') {
        expect(result).toMatchObject({ operation: 'write ownership metadata' })
      } else {
        expect(waited).toBe(true)
        expect(result).toBeUndefined()
      }
      expect(await fs.readdir(dir)).toEqual([])
    },
  )

  it('uses no guard on fast acquisition and verifies a stalled writer inside its guard', async () => {
    await fs.unlink(options.filePath)
    const rename = vi.fn(nodeFileSystem.rename)
    const fileSystem = { ...nodeFileSystem, rename }
    const fast = await tryAcquireOwnedFileLease(options, { fileSystem })
    expect(await fast?.release()).toBe(true)
    expect(rename).not.toHaveBeenCalled()
    const slow = await tryAcquireOwnedFileLease(options, {
      fileSystem,
      clock: { ...systemClock, now: () => Date.now() + 5000 },
    })
    expect(await slow?.release()).toBe(true)
    expect(rename).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/\.ws-[a-f0-9]{24}$/),
      guard,
    )
  })

  it.each(['before-publish', 'after-marker', 'after-primary'])(
    'recovers from abrupt child exit %s',
    async (stage) => {
      if (stage === 'after-marker') {
        await fs.mkdir(guard)
        const marker = path.join(guard, token)
        await fs.writeFile(marker, '!')
        await fs.utimes(marker, 1, 1)
      }
      await expect(
        promisify(execFile)(
          process.execPath,
          [
            '--import',
            'tsx',
            path.resolve('tests/scripts/lease-crash-child.ts'),
            options.filePath,
            stage,
          ],
          { windowsHide: true },
        ),
      ).rejects.toMatchObject({ code: 86 })
      if (stage === 'after-primary') {
        await expect(fs.stat(options.filePath)).rejects.toMatchObject({
          code: 'ENOENT',
        })
        await fs.writeFile(options.filePath, dead, { flag: 'wx' })
      }
      if (stage === 'after-marker') {
        expect(await fs.readdir(guard)).toEqual([])
      }
      const lease = await tryAcquireOwnedFileLease(options, { process: owner })
      expect(await lease?.release()).toBe(true)
      expect(await fs.readdir(dir)).toEqual(
        stage === 'before-publish'
          ? [expect.stringMatching(/^\.ws-[a-f0-9]{24}$/)]
          : [],
      )
    },
  )

  it.each(['guard', 'marker', 'primary'])(
    'refuses a junction at the %s',
    async (location) => {
      const target = path.join(dir, 'target')
      await fs.mkdir(target)
      await fs.writeFile(path.join(target, token), dead)
      const link =
        location === 'guard'
          ? guard
          : location === 'primary'
            ? options.filePath
            : path.join(guard, token)
      if (location === 'primary') {
        await fs.unlink(options.filePath)
      }
      if (location === 'marker') {
        await fs.mkdir(guard)
      }
      await fs.symlink(
        target,
        link,
        process.platform === 'win32' ? 'junction' : 'dir',
      )
      await expect(
        cleanupStaleOwnedFileLease(options, { process: owner }),
      ).rejects.toMatchObject({ name: 'OwnedFileLeaseOperationalError' })
      expect(await fs.readFile(path.join(target, token), 'utf8')).toBe(dead)
      expect((await fs.lstat(link)).isSymbolicLink()).toBe(true)
    },
  )

  it.each(['foreign', 'multiple', 'subdirectory'])(
    'refuses %s entries in the recovery guard',
    async (kind) => {
      await fs.mkdir(guard)
      if (kind === 'subdirectory') {
        await fs.mkdir(path.join(guard, token))
      } else {
        await fs.writeFile(path.join(guard, 'foreign'), 'keep')
        if (kind === 'multiple') {
          await fs.writeFile(path.join(guard, token), dead)
        }
      }
      const before = await fs.readdir(guard)
      await expect(
        cleanupStaleOwnedFileLease(options, { process: owner }),
      ).rejects.toMatchObject({ name: 'OwnedFileLeaseOperationalError' })
      expect(await fs.readdir(guard)).toEqual(before)
      expect(await fs.readFile(options.filePath, 'utf8')).toBe(dead)
    },
  )

  it('honors the grace period for mismatched guard tokens', async () => {
    await fs.mkdir(guard)
    const marker = path.join(guard, token)
    await fs.writeFile(
      marker,
      JSON.stringify({ ownerToken: 'other', pid: 12345 }),
    )
    const clock = { ...systemClock, now: () => 10000 }
    // A fraction of a millisecond after the cutoff is still protected.
    await fs.utimes(marker, 5.0005, 5.0005)
    expect(
      await cleanupStaleOwnedFileLease(options, { process: owner, clock }),
    ).toBe(false)
    await fs.utimes(marker, 5, 5)
    expect(
      await cleanupStaleOwnedFileLease(options, { process: owner, clock }),
    ).toBe(true)
    expect(await fs.readdir(dir)).toEqual([])
  })

  it.each(['EPERM', 'EACCES', 'EIO'])(
    'cleans private staging on a %s rename failure without a destination',
    async (code) => {
      const cause = Object.assign(new Error(code), { code })
      const fileSystem = {
        ...nodeFileSystem,
        rename: vi.fn().mockRejectedValue(cause),
      }
      await expect(
        cleanupStaleOwnedFileLease(options, { process: owner, fileSystem }),
      ).rejects.toMatchObject({ cause })
      expect(await fs.readdir(dir)).toEqual(['lease'])
    },
  )

  it('bounds Windows sharing retries for the lease and marker separately', async () => {
    const delay = vi.fn(systemClock.delay).mockResolvedValue(undefined)
    const attempts = new Set<string>()
    const fileSystem = {
      ...nodeFileSystem,
      async unlink(file: string) {
        if (!attempts.has(file)) {
          attempts.add(file)
          throw Object.assign(new Error('busy'), {
            code: file === options.filePath ? 'EBUSY' : 'EPERM',
          })
        }
        return fs.unlink(file)
      },
    }
    expect(
      await cleanupStaleOwnedFileLease(options, {
        fileSystem,
        process: { ...owner, platform: 'win32' },
        clock: { ...systemClock, delay },
      }),
    ).toBe(true)
    expect(delay).toHaveBeenCalledTimes(2)
    expect(await fs.readdir(dir)).toEqual([])
  })

  it('does not round adjacent 64-bit IDs or identify two unknown files as the same', () => {
    const a = { dev: 1n, ino: 2n ** 53n }
    const b = { dev: 1n, ino: a.ino + 1n }
    expect(Number(a.ino)).toBe(Number(b.ino))
    expect(isSameFile(a, b)).toBe(false)
    expect(isSameFile({ ...a, ino: 0n }, { ...b, ino: 0n })).toBe(false)
  })

  it.each([false, true])(
    'requires a matching dead token when inode numbers are missing (token %s)',
    async (hasToken) => {
      const contents = hasToken ? '{"pid":12345,"ownerId":"dead"}' : dead
      await fs.writeFile(options.filePath, contents)
      const fileSystem = {
        ...nodeFileSystem,
        lstat: async (file: string) =>
          Object.assign(await nodeFileSystem.lstat(file), { ino: 0n }),
        async openRead(file: string) {
          const handle = await nodeFileSystem.openRead(file)
          vi.spyOn(handle, 'stat').mockResolvedValue(
            Object.assign(await handle.stat({ bigint: true }), { ino: 0n }),
          )
          return handle
        },
      }
      expect(
        await cleanupStaleOwnedFileLease(options, {
          fileSystem,
          process: owner,
        }),
      ).toBe(hasToken)
      expect(await fs.readdir(dir)).toEqual(hasToken ? [] : ['lease'])
    },
  )

  it('refuses a file swapped between lstat and open', async () => {
    const fileSystem = {
      ...nodeFileSystem,
      async openRead(file: string) {
        await fs.rename(file, `${file}.old`)
        await fs.writeFile(file, dead)
        return nodeFileSystem.openRead(file)
      },
    }
    await expect(
      cleanupStaleOwnedFileLease(options, { fileSystem, process: owner }),
    ).rejects.toMatchObject({ cause: { code: 'EAGAIN' } })
    expect(await fs.readFile(options.filePath, 'utf8')).toBe(dead)
  })

  it('leaves no valid live lease when a stalled writer cannot fence before its deadline', async () => {
    await fs.unlink(options.filePath)
    await fs.mkdir(guard)
    const marker = path.join(guard, token)
    await fs.writeFile(
      marker,
      JSON.stringify({ ownerToken: token, pid: owner.pid }),
    )
    let now = Date.now() + 5000
    const delay = vi.fn(async (ms: number) => {
      now += ms
    })
    const clock = { ...systemClock, now: () => now, delay }
    const short = { ...options, invalidStaleMs: 50 }
    expect(
      await tryAcquireOwnedFileLease(short, { process: owner, clock }),
    ).toBeUndefined()
    expect(delay).toHaveBeenCalledTimes(2)
    expect(await fs.readFile(options.filePath, 'utf8')).toBe('')
    expect(await fs.readdir(guard)).toEqual([token])
    await fs.unlink(marker)
    const peer = await tryAcquireOwnedFileLease(short, {
      process: owner,
      clock,
    })
    expect(await peer?.release()).toBe(true)
  })

  it.each(['missing', 'denied'])(
    'treats a %s guard listing as a race or operational failure respectively',
    async (state) => {
      const marker = path.join(guard, token)
      await fs.mkdir(guard)
      await fs.writeFile(marker, dead)
      const fileSystem = {
        ...nodeFileSystem,
        async readdir(directory: string) {
          if (state === 'denied') {
            throw Object.assign(new Error('denied'), { code: 'EACCES' })
          }
          await fs.unlink(marker)
          await fs.rmdir(directory)
          return fs.readdir(directory)
        },
      }
      const outcome = cleanupStaleOwnedFileLease(options, {
        process: owner,
        fileSystem,
      })
      if (state === 'missing') {
        await expect(outcome).resolves.toBe(true)
      } else {
        await expect(outcome).rejects.toMatchObject({
          cause: { code: 'EACCES' },
        })
        expect(await fs.readFile(options.filePath, 'utf8')).toBe(dead)
      }
    },
  )

  it('surfaces the original permission error when a publication retry has no destination', async () => {
    const cause = Object.assign(new Error('denied'), { code: 'EACCES' })
    const rename = vi
      .fn(nodeFileSystem.rename)
      .mockRejectedValueOnce(
        Object.assign(new Error('peer'), { code: 'EEXIST' }),
      )
      .mockRejectedValueOnce(cause)
    await expect(
      cleanupStaleOwnedFileLease(options, {
        process: owner,
        fileSystem: { ...nodeFileSystem, rename },
      }),
    ).rejects.toMatchObject({ cause })
    expect(rename).toHaveBeenCalledTimes(2)
    expect(await fs.readdir(dir)).toEqual(['lease'])
  })

  it('reports an unreleased guard without deleting an unknown marker', async () => {
    const fileSystem = {
      ...nodeFileSystem,
      async unlink(file: string) {
        if (file !== options.filePath) {
          throw Object.assign(new Error('denied'), { code: 'EACCES' })
        }
        await fs.unlink(file)
      },
    }
    await expect(
      cleanupStaleOwnedFileLease(options, { process: owner, fileSystem }),
    ).rejects.toMatchObject({
      operation: 'release recovery guard',
      cause: { code: 'EACCES' },
    })
    expect(await fs.readdir(guard)).toHaveLength(1)
  })
})
