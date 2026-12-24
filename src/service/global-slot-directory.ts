import fs from 'node:fs/promises'
import path from 'node:path'
import { DEFAULT_OUTPUT_DIR } from './constants.js'
import { resolveGlobalRecordingLockDir } from './retry-state.js'

const POST_PROCESS_DIRECTORY_NAME = 'post-process'
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u

export interface GlobalSlotRunDirectories {
  readonly recording: string
  readonly postProcess: string
  readonly root: string
  readonly run: string
}

export interface GlobalSlotRunDirectoryOptions {
  readonly lockDir?: string
  readonly outputDir?: string
  readonly runId: string
}

export const isSafeGlobalSlotRunId = (runId: string): boolean => {
  return RUN_ID_PATTERN.test(runId)
}

export type OutputRootKind = 'plain' | 'configured-output'

export interface RunDirectories {
  readonly outputDir: string
  readonly lockDir?: string
}

/** Resolve only the configured root. A missing directory is created later. */
export const resolveConfiguredDirectory = async (
  directory: string,
): Promise<string> => {
  const absolute = path.resolve(directory)
  try {
    return await fs.realpath(absolute)
  } catch (error) {
    // Some volumes cannot canonicalize ordinary directories. Resolve from
    // the closest usable ancestor, checking each unresolved step with lstat.
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT'
    const stats = await statIfPresent(absolute, false)
    if (missing && stats?.isSymbolicLink()) {
      throw new TypeError(
        `[WdioPuppeteerVideoService] The configured directory link target does not exist: ${absolute}`,
        { cause: error },
      )
    }
    if ((stats && !stats.isDirectory()) || (!stats && !missing)) {
      throw error
    }
    const parent = path.dirname(absolute)
    if (parent === absolute) {
      return absolute
    }
    return path.join(
      await resolveConfiguredDirectory(parent),
      path.basename(absolute),
    )
  }
}

/** Keep paths below outputDir lexical so junction checks still see every step. */
export const resolveRunDirectories = async (
  configured: string,
  lockDir?: string,
  resolveExternalLock: (
    directory: string,
  ) => Promise<string | undefined> = resolveConfiguredDirectory,
): Promise<RunDirectories> => {
  const outputDir = await resolveConfiguredDirectory(configured)
  if (!lockDir) {
    return { outputDir }
  }
  const relative = path.relative(configured, lockDir)
  if (!isOutside(relative)) {
    return { outputDir, lockDir: path.join(outputDir, relative) }
  }
  // An absolute pool can also name a child of the physical target directly.
  if (!isOutside(path.relative(outputDir, lockDir))) {
    return { outputDir, lockDir: path.resolve(lockDir) }
  }
  // A warning about a separate lock pool must not discard the pinned output.
  const external = await resolveExternalLock(lockDir)
  return external ? { outputDir, lockDir: external } : { outputDir }
}

/** Whether `directory` is, once resolved, a direct child of `root`. */
export const isDirectChildDirectory = (
  root: string,
  directory: string,
): boolean => path.dirname(path.resolve(directory)) === path.resolve(root)

const isOutside = (relative: string): boolean =>
  path.isAbsolute(relative) ||
  relative === '..' ||
  relative.startsWith(`..${path.sep}`)

/**
 * Check the configured root and each step down to the last directory. An
 * lstat of only the leaf would follow a junction higher up the tree. `false`
 * at the first missing directory. Only a caller handling a raw configured
 * output path can follow the first link. Pinned roots and all descendants
 * must be ordinary directories.
 */
export const arePlainDirectories = async (
  directories: readonly string[],
  refusal: (directory: string) => string,
  rootKind: OutputRootKind = 'plain',
): Promise<boolean> => {
  const steps: string[] = []
  for (const directory of directories) {
    let parent = steps.at(-1)
    if (parent === undefined) {
      steps.push(path.resolve(directory))
      continue
    }
    const relative = path.relative(parent, directory)
    if (!relative) {
      continue
    }
    if (isOutside(relative)) {
      throw new TypeError(
        `${refusal(directory)}: it is outside its parent directory.`,
      )
    }
    for (const segment of relative.split(path.sep)) {
      parent = path.join(parent, segment)
      steps.push(parent)
    }
  }
  for (const directory of steps) {
    const followRoot =
      rootKind === 'configured-output' && directory === steps[0]
    const stats = await statIfPresent(directory, followRoot)
    if (stats === undefined) {
      return false
    }
    if (!stats.isDirectory()) {
      throw new TypeError(`${refusal(directory)}: it is not a plain directory.`)
    }
  }
  return true
}

/** Recheck the pinned root before a live or deferred recording writes to it. */
export const checkRecordingDirectory = (
  plannedPath: string,
): Promise<boolean> =>
  arePlainDirectories(
    [path.dirname(plannedPath)],
    (unsafe) => `[WdioPuppeteerVideoService] Refusing to record in ${unsafe}`,
  )

/** Explicit lock pools may live outside outputDir. For a pool inside it,
 * also check any intermediate directories from outputDir to the pool. */
export const checkGlobalSlotDirectories = (
  outputDir: string | undefined,
  lockDir: string | undefined,
  directory: string,
  rootKind: OutputRootKind = 'configured-output',
): Promise<boolean> => {
  const output = outputDir || DEFAULT_OUTPUT_DIR
  const root = resolveGlobalRecordingLockDir(output, lockDir)
  const external = isOutside(path.relative(output, root))
  return arePlainDirectories(
    external ? [root, directory] : [output, root, directory],
    (unsafe) =>
      `[WdioPuppeteerVideoService] Refusing to access global slots in ${unsafe}`,
    external ? 'plain' : rootKind,
  )
}

const statIfPresent = async (
  filePath: string,
  followRoot: boolean,
): Promise<Awaited<ReturnType<typeof fs.lstat>> | undefined> => {
  try {
    return await (followRoot ? fs.stat(filePath) : fs.lstat(filePath))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined
    }
    throw error
  }
}

export const resolveGlobalSlotRunDirectories = (
  options: GlobalSlotRunDirectoryOptions,
): GlobalSlotRunDirectories => {
  if (!isSafeGlobalSlotRunId(options.runId)) {
    throw new TypeError(
      '[WdioPuppeteerVideoService] The launcher run ID is unsafe for global-slot path construction.',
    )
  }

  const root = resolveGlobalRecordingLockDir(options.outputDir, options.lockDir)
  const run = path.join(root, options.runId)
  return {
    recording: run,
    postProcess: path.join(run, POST_PROCESS_DIRECTORY_NAME),
    root,
    run,
  }
}

export const cleanupGlobalSlotRunDirectory = async (
  options: GlobalSlotRunDirectoryOptions,
): Promise<void> => {
  const directories = resolveGlobalSlotRunDirectories(options)
  if (!isDirectChildDirectory(directories.root, directories.run)) {
    throw new TypeError(
      '[WdioPuppeteerVideoService] Refusing to clean a global-slot path outside its configured root.',
    )
  }
  const present = await checkGlobalSlotDirectories(
    options.outputDir,
    options.lockDir,
    directories.run,
  )
  if (!present) {
    return
  }
  await fs.rm(path.resolve(directories.run), { force: true, recursive: true })
}
