import type { BigIntStats } from 'node:fs'
import { type FileSystemBoundary, readPlainFileSnapshot } from './boundaries.js'

export type FileIdentity = Pick<BigIntStats, 'dev' | 'ino'>
export interface LeaseSnapshot {
  contents: string
  stats: BigIntStats
}

// BigIntStats.mtimeMs rounds down. Keep the fractional millisecond so a
// writer just inside its grace period cannot be reclaimed early.
export const hasReachedLeaseAge = (
  stats: BigIntStats,
  nowMs: number,
  ageMs: number,
): boolean => stats.mtimeNs <= BigInt(Math.floor(nowMs - ageMs)) * 1_000_000n

export const isMissingFileError = (error: unknown): boolean => {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

export class OwnedFileLeaseOperationalError extends Error {
  readonly filePath: string
  readonly operation: string

  constructor(filePath: string, operation: string, cause?: unknown) {
    super(
      `[WdioPuppeteerVideoService] Failed to ${operation} for owned-file lease ${filePath}.`,
      cause === undefined ? undefined : { cause },
    )
    this.name = 'OwnedFileLeaseOperationalError'
    this.filePath = filePath
    this.operation = operation
  }
}

/**
 * Distinguishes a momentary filesystem refusal from a real fault. Antivirus
 * scanners, indexers, and descriptor shortages hold a lease file open for a
 * moment; callers that already poll should treat that as contention instead of
 * failing on the first attempt. Windows reports a sharing violation as `EPERM`,
 * which is a permanent condition everywhere else.
 */
export const isTransientLeaseFileError = (
  error: unknown,
  platform: NodeJS.Platform,
): boolean => {
  const cause =
    error instanceof OwnedFileLeaseOperationalError ? error.cause : error
  if (!(cause instanceof Error)) {
    return false
  }
  const code = (cause as NodeJS.ErrnoException).code
  return (
    code === 'EBUSY' ||
    code === 'EAGAIN' ||
    code === 'EMFILE' ||
    code === 'ENFILE' ||
    (platform === 'win32' && code === 'EPERM')
  )
}

export const isSameFile = (a: FileIdentity, b: FileIdentity): boolean =>
  a.ino !== 0n && a.ino === b.ino && a.dev === b.dev

/** On filesystems without inode numbers a matching random token is required. */
export const matchesIdentity = (
  a: FileIdentity,
  b: FileIdentity,
  hasMatchingToken: boolean,
): boolean =>
  isSameFile(a, b) ||
  (hasMatchingToken && a.ino === 0n && b.ino === 0n && a.dev === b.dev)

export const readLeaseSnapshot = async (
  filePath: string,
  fileSystem: FileSystemBoundary,
): Promise<LeaseSnapshot | undefined> => {
  try {
    return await readPlainFileSnapshot(filePath, fileSystem)
  } catch (error) {
    if (isMissingFileError(error)) {
      return undefined
    }
    throw new OwnedFileLeaseOperationalError(
      filePath,
      'inspect existing lease metadata',
      error,
    )
  }
}
