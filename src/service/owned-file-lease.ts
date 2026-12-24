import { randomUUID } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import {
  type ClockBoundary,
  type FileSystemBoundary,
  nodeFileSystem,
  nodeProcess,
  type ProcessBoundary,
  systemClock,
} from './boundaries.js'
import {
  type FileIdentity,
  hasReachedLeaseAge,
  isTransientLeaseFileError,
  type LeaseSnapshot,
  matchesIdentity,
  OwnedFileLeaseOperationalError,
  readLeaseSnapshot,
} from './lease-files.js'
import {
  type LeaseEnvironment,
  leaseOwnerAlive,
  removeLeaseFile,
  retryLeaseIO,
  withLeaseGuard,
} from './lease-guard.js'

export {
  isTransientLeaseFileError,
  OwnedFileLeaseOperationalError,
} from './lease-files.js'

export const OWNED_FILE_LEASE_SCHEMA_VERSION = 1 as const

export interface OwnedFileLeaseMetadata<TPayload = unknown> {
  readonly schemaVersion: typeof OWNED_FILE_LEASE_SCHEMA_VERSION
  readonly ownerToken: string
  readonly pid: number
  readonly createdAt: number
  readonly updatedAt: number
  readonly payload?: TPayload
}

export interface ParsedOwnedFileLeaseMetadata {
  readonly createdAt?: number
  readonly format: 'future' | 'v1' | 'legacy'
  readonly ownerToken?: string
  readonly payload?: unknown
  readonly pid: number
  readonly updatedAt?: number
}

export interface OwnedFileLeaseDependencies {
  readonly clock?: ClockBoundary
  readonly fileSystem?: FileSystemBoundary
  readonly process?: ProcessBoundary
  readonly randomId?: () => string
}

export interface TryAcquireOwnedFileLeaseOptions<TPayload> {
  readonly filePath: string
  readonly invalidStaleMs: number
  readonly onReclaimed?: (
    metadata: ParsedOwnedFileLeaseMetadata | undefined,
  ) => Promise<void>
  readonly payload?: TPayload
}

type RecoveryOptions = Omit<TryAcquireOwnedFileLeaseOptions<unknown>, 'payload'>
const ignoreFileError = (): undefined => undefined
const environment = (
  dependencies: OwnedFileLeaseDependencies,
): LeaseEnvironment => ({
  clock: dependencies.clock ?? systemClock,
  fileSystem: dependencies.fileSystem ?? nodeFileSystem,
  process: dependencies.process ?? nodeProcess,
})

export class OwnedFileLease {
  readonly createdAt: number
  readonly filePath: string
  readonly ownerToken: string
  readonly pid: number
  private readonly fileHandle: FileHandle
  private readonly fileIdentity: FileIdentity
  private readonly env: LeaseEnvironment
  private releaseTask: Promise<boolean> | undefined
  private released = false

  constructor(options: {
    createdAt: number
    fileHandle: FileHandle
    fileIdentity: FileIdentity
    filePath: string
    env: LeaseEnvironment
    ownerToken: string
    pid: number
  }) {
    this.createdAt = options.createdAt
    this.fileHandle = options.fileHandle
    this.fileIdentity = options.fileIdentity
    this.filePath = options.filePath
    this.env = options.env
    this.ownerToken = options.ownerToken
    this.pid = options.pid
  }

  async isOwner(): Promise<boolean> {
    return !this.released && (await this.matchesCurrentFile())
  }

  release(): Promise<boolean> {
    this.releaseTask ??= this.releaseNow()
    return this.releaseTask
  }

  private async releaseNow(): Promise<boolean> {
    const stillOwned = () =>
      retryLeaseIO(this.env, 'inspect', () => this.matchesCurrentFile()).catch(
        () => false,
      )
    const ownedBeforeClose = await stillOwned()
    this.released = true
    await this.fileHandle.close().catch(ignoreFileError)
    if (!ownedBeforeClose) {
      return false
    }
    return removeLeaseFile(this.filePath, this.env, stillOwned).catch(
      () => false,
    )
  }

  private async matchesCurrentFile(): Promise<boolean> {
    const snapshot = await readLeaseSnapshot(this.filePath, this.env.fileSystem)
    if (!snapshot) {
      return false
    }

    const metadata = parseOwnedFileLeaseMetadata(snapshot.contents)
    return (
      metadata?.format === 'v1' &&
      metadata.ownerToken === this.ownerToken &&
      metadata.pid === this.pid &&
      matchesIdentity(this.fileIdentity, snapshot.stats, true)
    )
  }
}

export const tryAcquireOwnedFileLease = async <TPayload>(
  options: TryAcquireOwnedFileLeaseOptions<TPayload>,
  dependencies: OwnedFileLeaseDependencies = {},
): Promise<OwnedFileLease | undefined> => {
  const env = environment(dependencies)
  const { clock } = env
  const openedAt = clock.now()
  const fileHandle = await openLeaseCandidate(options, env)
  if (!fileHandle) {
    return undefined
  }

  let candidate: BigIntStats
  try {
    candidate = await fileHandle.stat({ bigint: true })
  } catch (error) {
    await fileHandle.close().catch(ignoreFileError)
    throw new OwnedFileLeaseOperationalError(
      options.filePath,
      'inspect the exclusive lease candidate',
      error,
    )
  }

  const createdAt = clock.now()
  const ownerToken = (dependencies.randomId ?? randomUUID)()
  const lease = new OwnedFileLease({
    createdAt,
    fileHandle,
    fileIdentity: candidate,
    filePath: options.filePath,
    env,
    ownerToken,
    pid: env.process.pid,
  })
  let operation = 'write ownership metadata'
  try {
    await writeLeaseMetadata(
      fileHandle,
      createLeaseMetadata({
        createdAt,
        ownerToken,
        payload: options.payload,
        pid: env.process.pid,
        updatedAt: createdAt,
      }),
    )
    operation = 'verify written ownership metadata'
    const written = await fileHandle.stat({ bigint: true })
    if (written.dev !== candidate.dev || written.ino !== candidate.ino) {
      throw new Error('The exclusive lease handle changed identity.')
    }
    const now = clock.now()
    const threshold = Math.floor(options.invalidStaleMs / 2)
    const stalled =
      now - openedAt >= threshold ||
      hasReachedLeaseAge(candidate, now, threshold)
    const owned = stalled
      ? await fenceStalledWriter(options, env, lease, fileHandle)
      : await lease.isOwner()
    if (owned) {
      return lease
    }
  } catch (error) {
    await discardLeaseCandidate(options, env, fileHandle, candidate, ownerToken)
    if (error instanceof OwnedFileLeaseOperationalError) {
      throw error
    }
    throw new OwnedFileLeaseOperationalError(options.filePath, operation, error)
  }
  // Never unlink a path that a reclaimer or its successor may now own.
  await fileHandle.close().catch(ignoreFileError)
  return undefined
}

// A reclaimer may already have verified a stalled writer's empty file and
// paused just before unlink. Serialize the writer's final check with that unlink.
const fenceStalledWriter = async (
  options: RecoveryOptions,
  env: LeaseEnvironment,
  lease: OwnedFileLease,
  handle: FileHandle,
): Promise<boolean> => {
  const deadline = env.clock.now() + options.invalidStaleMs
  const pollMs = 25
  for (let elapsed = 0; elapsed <= options.invalidStaleMs; elapsed += pollMs) {
    try {
      if (!(await lease.isOwner())) {
        return false
      }
      const owned = await withLeaseGuard(options, env, () => lease.isOwner())
      if (owned !== undefined) {
        return owned
      }
    } catch (error) {
      if (!isTransientLeaseFileError(error, env.process.platform)) {
        throw error
      }
    }
    const remaining = Math.min(
      deadline - env.clock.now(),
      options.invalidStaleMs - elapsed,
    )
    if (remaining <= 0) {
      break
    }
    await env.clock.delay(Math.min(pollMs, remaining))
  }
  // The candidate never became a lease. Leaving our live PID here would
  // block every retry until this process exits. Invalidate only our own
  // still-open file, never a successor that now occupies the path.
  if (await lease.isOwner()) {
    await handle.truncate(0)
  }
  return false
}

const discardLeaseCandidate = async (
  options: RecoveryOptions,
  env: LeaseEnvironment,
  handle: FileHandle,
  identity: FileIdentity,
  ownerToken: string,
): Promise<void> => {
  // Keep the handle open through the comparison to prevent inode recycling.
  let closed = false
  // A failed acquisition has no caller to release it. Clear our live PID
  // through the exclusive handle even if guard publication or unlink fails.
  let invalidate = true
  const closeCandidate = async (): Promise<void> => {
    if (invalidate) {
      await handle.truncate(0).catch(ignoreFileError)
    }
    await handle.close()
    closed = true
  }
  try {
    await withLeaseGuard(options, env, async () => {
      const current = await readLeaseSnapshot(options.filePath, env.fileSystem)
      const tokenMatches =
        current !== undefined &&
        parseOwnedFileLeaseMetadata(current.contents)?.ownerToken === ownerToken
      if (
        !current ||
        !matchesIdentity(identity, current.stats, tokenMatches) ||
        (current.contents !== '' && !tokenMatches)
      ) {
        // Preserve partial or replaced metadata we cannot identify as ours.
        invalidate = false
        return
      }
      await closeCandidate()
      await removeLeaseFile(options.filePath, env)
    }).catch(ignoreFileError)
  } finally {
    if (!closed) {
      await closeCandidate().catch(ignoreFileError)
    }
  }
}

const openLeaseCandidate = async (
  options: RecoveryOptions,
  env: LeaseEnvironment,
): Promise<FileHandle | undefined> => {
  const { fileSystem } = env
  const candidate = await openLeaseCandidateOnce(options.filePath, fileSystem)
  if (candidate) {
    return candidate
  }
  if (!(await cleanupStaleOwnedFileLease(options, env))) {
    return undefined
  }
  // A peer can win after reclamation. Yield to the caller's contention policy.
  return openLeaseCandidateOnce(options.filePath, fileSystem)
}

const openLeaseCandidateOnce = async (
  filePath: string,
  fileSystem: FileSystemBoundary,
): Promise<FileHandle | undefined> => {
  try {
    return await fileSystem.openExclusive(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return undefined
    }
    throw new OwnedFileLeaseOperationalError(
      filePath,
      'open an exclusive candidate',
      error,
    )
  }
}

const reclaimable = (
  snapshot: LeaseSnapshot,
  invalidStaleMs: number,
  env: LeaseEnvironment,
): boolean => {
  const metadata = parseOwnedFileLeaseMetadata(snapshot.contents)
  if (metadata) {
    const createdAt =
      metadata.format === 'v1' && metadata.updatedAt === metadata.createdAt
        ? metadata.createdAt
        : undefined
    return !leaseOwnerAlive(env, metadata.pid, createdAt)
  }
  return hasReachedLeaseAge(snapshot.stats, env.clock.now(), invalidStaleMs)
}

export const cleanupStaleOwnedFileLease = async (
  options: RecoveryOptions,
  dependencies: OwnedFileLeaseDependencies = {},
): Promise<boolean> => {
  const env = environment(dependencies)
  const { filePath, invalidStaleMs } = options
  const initial = await readLeaseSnapshot(filePath, env.fileSystem)
  if (!initial) {
    return true
  }
  if (!reclaimable(initial, invalidStaleMs, env)) {
    return false
  }

  const reclaimed = await withLeaseGuard(options, env, async () => {
    const current = await readLeaseSnapshot(filePath, env.fileSystem)
    if (!current) {
      return true
    }
    const metadata = parseOwnedFileLeaseMetadata(current.contents)
    if (
      current.contents !== initial.contents ||
      !matchesIdentity(
        initial.stats,
        current.stats,
        metadata?.ownerToken !== undefined,
      ) ||
      !reclaimable(current, invalidStaleMs, env)
    ) {
      return false
    }
    let removed: boolean
    try {
      removed = await removeLeaseFile(filePath, env)
    } catch (error) {
      throw new OwnedFileLeaseOperationalError(
        filePath,
        'remove a reclaimable lease',
        error,
      )
    }
    if (removed) {
      await options.onReclaimed?.(metadata)
    }
    return true
  })
  return reclaimed ?? false
}

export const parseOwnedFileLeaseMetadata = (
  contents: string,
): ParsedOwnedFileLeaseMetadata | undefined => {
  let value: unknown
  try {
    value = JSON.parse(contents)
  } catch {
    return undefined
  }
  if (!isRecord(value)) {
    return undefined
  }

  if (value.schemaVersion !== undefined) {
    if (value.schemaVersion !== OWNED_FILE_LEASE_SCHEMA_VERSION) {
      return parseFutureLeaseMetadata(value)
    }
    if (
      !isNonEmptyString(value.ownerToken) ||
      !isPositiveInteger(value.pid) ||
      !isFiniteTimestamp(value.createdAt) ||
      !isFiniteTimestamp(value.updatedAt)
    ) {
      return undefined
    }
    return {
      createdAt: value.createdAt,
      format: 'v1',
      ownerToken: value.ownerToken,
      ...(value.payload === undefined ? {} : { payload: value.payload }),
      pid: value.pid,
      updatedAt: value.updatedAt,
    }
  }

  if (!isPositiveInteger(value.pid)) {
    return undefined
  }
  const ownerToken = isNonEmptyString(value.ownerId) ? value.ownerId : undefined
  const createdAt = firstTimestamp(value.createdAt, value.startedAt)
  const updatedAt = firstTimestamp(
    value.updatedAt,
    value.lastUpdatedAt,
    createdAt,
  )
  return {
    ...(createdAt === undefined ? {} : { createdAt }),
    format: 'legacy',
    ...(ownerToken === undefined ? {} : { ownerToken }),
    payload: value,
    pid: value.pid,
    ...(updatedAt === undefined ? {} : { updatedAt }),
  }
}

const parseFutureLeaseMetadata = (
  value: Record<string, unknown>,
): ParsedOwnedFileLeaseMetadata | undefined => {
  // Preserve live owners even when this version cannot validate their schema.
  if (!isPositiveInteger(value.pid)) {
    return undefined
  }
  return {
    format: 'future',
    ...(isNonEmptyString(value.ownerToken)
      ? { ownerToken: value.ownerToken }
      : {}),
    payload: value,
    pid: value.pid,
  }
}

const createLeaseMetadata = <TPayload>(options: {
  createdAt: number
  ownerToken: string
  payload: TPayload | undefined
  pid: number
  updatedAt: number
}): OwnedFileLeaseMetadata<TPayload> => ({
  schemaVersion: OWNED_FILE_LEASE_SCHEMA_VERSION,
  ownerToken: options.ownerToken,
  pid: options.pid,
  createdAt: options.createdAt,
  updatedAt: options.updatedAt,
  ...(options.payload === undefined ? {} : { payload: options.payload }),
})

const writeLeaseMetadata = async (
  fileHandle: FileHandle,
  metadata: OwnedFileLeaseMetadata,
): Promise<void> => {
  const bytes = Buffer.from(JSON.stringify(metadata), 'utf8')
  await fileHandle.truncate(0)
  let offset = 0
  while (offset < bytes.length) {
    const result = await fileHandle.write(
      bytes,
      offset,
      bytes.length - offset,
      offset,
    )
    if (result.bytesWritten <= 0) {
      throw new Error('The lease metadata write made no forward progress.')
    }
    offset += result.bytesWritten
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const isNonEmptyString = (value: unknown): value is string => {
  return typeof value === 'string' && value.trim().length > 0
}

const isPositiveInteger = (value: unknown): value is number => {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

const isFiniteTimestamp = (value: unknown): value is number => {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

const firstTimestamp = (...values: unknown[]): number | undefined => {
  return values.find(isFiniteTimestamp) as number | undefined
}
