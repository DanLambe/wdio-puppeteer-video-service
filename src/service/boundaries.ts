import { type BigIntStats, constants } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import fs from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { isProcessAlive } from './retry-state.js'

export interface ClockBoundary {
  clearInterval(timer: NodeJS.Timeout): void
  clearTimeout(timer: NodeJS.Timeout): void
  /** Resolves after `milliseconds`, or early, quietly, once `signal` aborts. */
  delay(milliseconds: number, signal?: AbortSignal): Promise<void>
  now(): number
  queueMicrotask(callback: () => void): void
  setInterval(callback: () => void, milliseconds: number): NodeJS.Timeout
  setTimeout(callback: () => void, milliseconds: number): NodeJS.Timeout
}

/** Free space on the volume that holds a directory. */
export interface DiskSpaceBoundary {
  /** Bytes available to this process; rejects when they cannot be read. */
  freeBytes(directory: string): Promise<number>
}

export interface FileStatsBoundary {
  birthtimeMs?: number
  dev?: number
  ino?: number
  mtimeMs: number
  size?: number
}

export interface FileSystemBoundary {
  lstat(filePath: string): Promise<BigIntStats>
  mkdir(dirPath: string): Promise<void>
  mkdirExclusive(dirPath: string): Promise<void>
  openExclusive(filePath: string): Promise<FileHandle>
  openRead(filePath: string): Promise<FileHandle>
  readdir(dirPath: string): Promise<string[]>
  rename(from: string, to: string): Promise<void>
  rmdir(dirPath: string): Promise<void>
  stat(filePath: string): Promise<FileStatsBoundary>
  unlink(filePath: string): Promise<void>
}

export interface ProcessBoundary {
  /** Enable same-PID recovery only for leases shared across launcher runs. */
  readonly startedAt?: number
  readonly pid: number
  readonly platform: NodeJS.Platform
  environment(name: string): string | undefined
  isAlive(pid: number): boolean
}

export const systemClock: ClockBoundary = {
  clearInterval(timer): void {
    clearInterval(timer)
  },
  clearTimeout(timer): void {
    clearTimeout(timer)
  },
  async delay(milliseconds, signal): Promise<void> {
    // Node rejects the wait only when it is aborted, which ends it early by
    // design rather than failing it.
    await delay(milliseconds, undefined, { signal }).catch(() => undefined)
  },
  now(): number {
    return Date.now()
  },
  queueMicrotask(callback): void {
    queueMicrotask(callback)
  },
  setInterval(callback, milliseconds): NodeJS.Timeout {
    return setInterval(callback, milliseconds)
  },
  setTimeout(callback, milliseconds): NodeJS.Timeout {
    return setTimeout(callback, milliseconds)
  },
}

export const nodeFileSystem: FileSystemBoundary = {
  lstat: (filePath) => fs.lstat(filePath, { bigint: true }),
  async mkdir(dirPath): Promise<void> {
    await fs.mkdir(dirPath, { recursive: true })
  },
  mkdirExclusive: (dirPath) => fs.mkdir(dirPath),
  async openExclusive(filePath): Promise<FileHandle> {
    return fs.open(filePath, 'wx')
  },
  openRead(filePath): Promise<FileHandle> {
    const flags =
      process.platform === 'win32'
        ? constants.O_RDONLY
        : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    return fs.open(filePath, flags)
  },
  readdir: (dirPath) => fs.readdir(dirPath),
  rename: (from, to) => fs.rename(from, to),
  rmdir: (dirPath) => fs.rmdir(dirPath),
  async stat(filePath): Promise<FileStatsBoundary> {
    return fs.stat(filePath)
  },
  async unlink(filePath): Promise<void> {
    await fs.unlink(filePath)
  },
}

/** Bind identity and contents to one handle, refusing links and special files. */
export const readPlainFileSnapshot = async (
  filePath: string,
  fileSystem: FileSystemBoundary = nodeFileSystem,
): Promise<{ contents: string; stats: BigIntStats }> => {
  const entry = await fileSystem.lstat(filePath)
  if (entry.isSymbolicLink() || !entry.isFile()) {
    throw new TypeError('Expected a plain file.')
  }
  const handle = await fileSystem.openRead(filePath)
  try {
    const stats = await handle.stat({ bigint: true })
    if (!stats.isFile()) {
      throw new TypeError('Expected a plain file.')
    }
    if (entry.dev !== stats.dev || entry.ino !== stats.ino) {
      throw Object.assign(new Error('File changed during open.'), {
        code: 'EAGAIN',
      })
    }
    return { contents: await handle.readFile('utf8'), stats }
  } finally {
    await handle.close()
  }
}

export const nodeDiskSpace: DiskSpaceBoundary = {
  async freeBytes(directory): Promise<number> {
    const stats = await fs.statfs(directory)
    return Number(stats.bavail) * Number(stats.bsize)
  },
}

export const nodeProcess: ProcessBoundary = {
  environment(name): string | undefined {
    return process.env[name]
  },
  isAlive: isProcessAlive,
  pid: process.pid,
  platform: process.platform,
}
