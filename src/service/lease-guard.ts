import { createHash, randomBytes } from 'node:crypto'
import path from 'node:path'
import type {
  ClockBoundary,
  FileSystemBoundary,
  ProcessBoundary,
} from './boundaries.js'
import {
  hasReachedLeaseAge,
  isMissingFileError,
  isTransientLeaseFileError,
  OwnedFileLeaseOperationalError,
  readLeaseSnapshot,
} from './lease-files.js'

export interface LeaseEnvironment {
  clock: ClockBoundary
  fileSystem: FileSystemBoundary
  process: ProcessBoundary
}

const TOKEN_PATTERN = /^[a-f0-9]{24}$/u
const DESTINATION_ERRORS = new Set(['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'])

export const retryLeaseIO = async <T>(
  env: LeaseEnvironment,
  kind: 'inspect' | 'remove',
  operation: () => Promise<T>,
): Promise<T> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation()
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      const retryable =
        kind === 'inspect'
          ? isTransientLeaseFileError(error, env.process.platform)
          : env.process.platform === 'win32' &&
            (code === 'EBUSY' || code === 'EPERM')
      if (attempt >= 2 || !retryable) {
        throw error
      }
      await env.clock.delay(10 * (attempt + 1))
    }
  }
}

export const removeLeaseFile = async (
  file: string,
  env: LeaseEnvironment,
  stillOwned?: () => Promise<boolean>,
): Promise<boolean> => {
  try {
    return await retryLeaseIO(env, 'remove', async () => {
      // A peer may have taken the path during a sharing-violation backoff.
      if (stillOwned && !(await stillOwned())) {
        return false
      }
      await env.fileSystem.unlink(file)
      return true
    })
  } catch (error) {
    if (isMissingFileError(error)) {
      return false
    }
    throw error
  }
}

const removeEmptyDirectory = async (
  dir: string,
  env: LeaseEnvironment,
): Promise<void> => {
  try {
    await retryLeaseIO(env, 'remove', () => env.fileSystem.rmdir(dir))
  } catch (error) {
    // A successor may already have published a populated directory.
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') {
      throw error
    }
  }
}

const removeMarker = async (
  dir: string,
  token: string,
  env: LeaseEnvironment,
): Promise<void> => {
  await removeLeaseFile(path.join(dir, token), env)
  await removeEmptyDirectory(dir, env)
}

// A PID can be reused between launches. Never age out another live PID or
// infer death from incomplete metadata. Allow for clock precision at startup.
export const leaseOwnerAlive = (
  env: LeaseEnvironment,
  pid: number,
  createdAt?: number,
): boolean => {
  const { startedAt } = env.process
  if (
    pid === env.process.pid &&
    startedAt !== undefined &&
    createdAt !== undefined &&
    createdAt > 0 &&
    createdAt < startedAt - 1000 &&
    env.clock.now() >= startedAt
  ) {
    return false
  }
  return env.process.isAlive(pid)
}

const markerOwner = (
  contents: string,
  token: string,
): { pid: number; createdAt?: number } | undefined => {
  try {
    const record = JSON.parse(contents) as {
      ownerToken?: unknown
      pid?: unknown
      schemaVersion?: unknown
      createdAt?: unknown
    } | null
    if (
      record?.ownerToken === token &&
      typeof record.pid === 'number' &&
      Number.isInteger(record.pid) &&
      record.pid > 0
    ) {
      return {
        pid: record.pid,
        ...(record.schemaVersion === 1 && typeof record.createdAt === 'number'
          ? { createdAt: record.createdAt }
          : {}),
      }
    }
  } catch {
    // Give torn or foreign metadata the same grace period as a partial lease.
  }
  return undefined
}

const guardExists = async (
  dir: string,
  env: LeaseEnvironment,
  conflict: NodeJS.ErrnoException,
  attempt: number,
): Promise<boolean> => {
  try {
    const stats = await env.fileSystem.lstat(dir)
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new TypeError('Expected a plain lease guard directory.')
    }
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error
    }
    // Windows also reports EPERM when rename collides with a guard whose
    // owner removes it before lstat. Allow one fresh publication attempt.
    const { code } = conflict
    if (
      code === 'EACCES' ||
      (code === 'EPERM' && (env.process.platform !== 'win32' || attempt > 0))
    ) {
      throw conflict
    }
    return false
  }
  return true
}

const recoverGuard = async (
  dir: string,
  invalidStaleMs: number,
  env: LeaseEnvironment,
): Promise<boolean> => {
  const { fileSystem, clock } = env
  const entries = await fileSystem.readdir(dir).catch((error: unknown) => {
    if (isMissingFileError(error)) {
      return []
    }
    throw error
  })
  const [token] = entries
  if (token === undefined) {
    await removeEmptyDirectory(dir, env)
    return true
  }
  if (entries.length !== 1 || !TOKEN_PATTERN.test(token)) {
    throw new TypeError('Unexpected contents in lease guard directory.')
  }

  const marker = await readLeaseSnapshot(path.join(dir, token), fileSystem)
  if (marker) {
    const owner = markerOwner(marker.contents, token)
    const protectedMarker = owner
      ? leaseOwnerAlive(env, owner.pid, owner.createdAt)
      : !hasReachedLeaseAge(marker.stats, clock.now(), invalidStaleMs)
    if (protectedMarker) {
      return false
    }
  }
  // Never move the public directory. Only this exact token may be removed,
  // even if another reclaimer installs a successor while we are paused.
  await removeMarker(dir, token, env)
  return true
}

const publishGuard = async (
  dir: string,
  token: string,
  env: LeaseEnvironment,
): Promise<NodeJS.ErrnoException | undefined> => {
  const { fileSystem, clock } = env
  const staging = path.join(path.dirname(dir), `.ws-${token}`)
  await fileSystem.mkdirExclusive(staging)
  let published = false
  try {
    const handle = await fileSystem.openExclusive(path.join(staging, token))
    try {
      await handle.writeFile(
        JSON.stringify({
          schemaVersion: 1,
          ownerToken: token,
          pid: env.process.pid,
          createdAt: clock.now(),
        }),
      )
    } finally {
      await handle.close()
    }
    try {
      await fileSystem.rename(staging, dir)
      published = true
      return undefined
    } catch (error) {
      if (
        !DESTINATION_ERRORS.has((error as NodeJS.ErrnoException).code ?? '')
      ) {
        throw error
      }
      return error as NodeJS.ErrnoException
    }
  } finally {
    if (!published) {
      await removeMarker(staging, token, env)
    }
  }
}

const acquireGuard = async (
  dir: string,
  invalidStaleMs: number,
  env: LeaseEnvironment,
): Promise<string | undefined> => {
  // A peer can win between removal and rename. Retry publication only once.
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = randomBytes(12).toString('hex')
    const conflict = await publishGuard(dir, token, env)
    if (!conflict) {
      return token
    }
    const occupied = await guardExists(dir, env, conflict, attempt)
    if (
      occupied &&
      (attempt === 1 || !(await recoverGuard(dir, invalidStaleMs, env)))
    ) {
      return undefined
    }
  }
  return undefined
}

/** Only stale, stalled or failed candidates pay for a populated guard. */
export const withLeaseGuard = async <T>(
  options: { filePath: string; invalidStaleMs: number },
  env: LeaseEnvironment,
  operation: () => Promise<T>,
): Promise<T | undefined> => {
  const { filePath, invalidStaleMs } = options
  const key = createHash('sha256')
    .update(path.basename(filePath))
    .digest('hex')
    .slice(0, 16)
  const dir = path.join(path.dirname(filePath), `.wl-${key}`)
  let token: string | undefined
  try {
    token = await acquireGuard(dir, invalidStaleMs, env)
  } catch (error) {
    if (error instanceof OwnedFileLeaseOperationalError) {
      throw error
    }
    throw new OwnedFileLeaseOperationalError(
      filePath,
      'acquire recovery guard',
      error,
    )
  }
  if (!token) {
    return undefined
  }
  try {
    return await operation()
  } finally {
    await removeMarker(dir, token, env).catch((error: unknown) => {
      throw new OwnedFileLeaseOperationalError(
        filePath,
        'release recovery guard',
        error,
      )
    })
  }
}
