import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { readPlainFileSnapshot } from '../service/boundaries.js'
import {
  arePlainDirectories,
  isDirectChildDirectory,
  isSafeGlobalSlotRunId,
  type OutputRootKind,
} from '../service/global-slot-directory.js'
import { writeFileAtomically } from './atomic-write.js'
import {
  DEFAULT_REPORT_FILE_NAME,
  REPORTER_FRAGMENT_SCHEMA_VERSION,
  type ReporterFragmentV1,
} from './types.js'

const REPORTER_WORK_DIR = '.wdio-video-report'
const REPORTER_FRAGMENT_DIR = 'fragments'

export const normalizeReportFileName = (value: unknown): string => {
  if (value === undefined) {
    return DEFAULT_REPORT_FILE_NAME
  }
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    value !== value.trim() ||
    path.extname(value).toLowerCase() !== '.html' ||
    containsInvalidFileNameCharacter(value)
  ) {
    throw new TypeError(
      'reportFileName must be a non-empty .html filename without directory segments',
    )
  }
  return value
}

const containsInvalidFileNameCharacter = (value: string): boolean => {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0
    return codePoint < 32 || '<>:"|?*/\\'.includes(character)
  })
}

export const getReporterFragmentDirectory = (
  outputDir: string,
  runId: string,
): string => {
  return path.join(
    path.resolve(outputDir),
    REPORTER_WORK_DIR,
    sanitizeFileToken(runId),
    REPORTER_FRAGMENT_DIR,
  )
}

const checkReporterDirectory = (
  outputDir: string,
  directory: string,
  rootKind: OutputRootKind,
): Promise<boolean> =>
  arePlainDirectories(
    [outputDir, directory],
    (unsafe) =>
      `[WdioPuppeteerVideoService] Refusing to access reporter fragments in ${unsafe}`,
    rootKind,
  )

export const writeReporterFragment = async (
  outputDir: string,
  fragment: ReporterFragmentV1,
  rootKind: OutputRootKind = 'configured-output',
): Promise<string> => {
  const fragmentDir = getReporterFragmentDirectory(outputDir, fragment.runId)
  await arePlainDirectories(
    [outputDir, fragmentDir],
    (unsafe) =>
      `[WdioPuppeteerVideoService] Refusing to write reporter fragments in ${unsafe}`,
    rootKind,
  )
  await fs.mkdir(fragmentDir, { recursive: true })
  const fileName = `${sanitizeFileToken(fragment.cid)}-${process.pid.toString()}-${randomUUID()}.json`
  const fragmentPath = path.join(fragmentDir, fileName)
  await writeFileAtomically(fragmentPath, `${JSON.stringify(fragment)}\n`)
  return fragmentPath
}

/**
 * Removes a run's fragments, and the reporter's work directory once no other
 * run's fragments remain in it. Only a run ID the launcher could have made is
 * accepted, and only plain directories are removed: a work or run directory
 * that is a link or junction could lead anywhere, so it is refused, as spool
 * recovery refuses one.
 */
export const removeReporterFragments = async (
  outputDir: string,
  runId: string,
  rootKind: OutputRootKind = 'configured-output',
): Promise<void> => {
  if (!isSafeGlobalSlotRunId(runId)) {
    throw new TypeError(
      '[WdioPuppeteerVideoService] The run ID is unsafe for reporter fragment cleanup.',
    )
  }
  const workDirectory = path.join(path.resolve(outputDir), REPORTER_WORK_DIR)
  const runDirectory = path.dirname(
    getReporterFragmentDirectory(outputDir, runId),
  )
  if (!isDirectChildDirectory(workDirectory, runDirectory)) {
    throw new TypeError(
      '[WdioPuppeteerVideoService] Refusing to remove reporter fragments outside their work directory.',
    )
  }
  const present = await checkReporterDirectory(
    outputDir,
    runDirectory,
    rootKind,
  )
  if (!present) {
    return
  }
  await fs.rm(runDirectory, { force: true, recursive: true })
  await fs.rmdir(workDirectory).catch(() => undefined)
}

export const readReporterFragments = async (
  outputDir: string,
  runId: string,
  rootKind: OutputRootKind = 'configured-output',
): Promise<{
  fragments: ReporterFragmentV1[]
  invalidFiles: string[]
}> => {
  const fragmentDir = getReporterFragmentDirectory(outputDir, runId)
  if (!(await checkReporterDirectory(outputDir, fragmentDir, rootKind))) {
    return { fragments: [], invalidFiles: [] }
  }
  const files = await fs
    .readdir(fragmentDir, { withFileTypes: true })
    .catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return []
      }
      throw error
    })
  const fragments: ReporterFragmentV1[] = []
  const invalidFiles: string[] = []
  for (const file of files.sort((left, right) =>
    left.name.localeCompare(right.name),
  )) {
    const fileName = file.name
    if (!fileName.endsWith('.json')) {
      continue
    }
    if (!file.isFile()) {
      throw new TypeError(
        `Refusing to read reporter fragment ${fileName}: expected a plain file.`,
      )
    }
    // A read error can be transient. Let publication fail so the launcher
    // keeps this run's fragments for recovery.
    const { contents } = await readPlainFileSnapshot(
      path.join(fragmentDir, fileName),
    )
    try {
      const parsed = JSON.parse(contents) as unknown
      if (!isReporterFragment(parsed, runId)) {
        invalidFiles.push(fileName)
        continue
      }
      fragments.push(parsed)
    } catch {
      invalidFiles.push(fileName)
    }
  }
  return { fragments, invalidFiles }
}

const isReporterFragment = (
  value: unknown,
  expectedRunId: string,
): value is ReporterFragmentV1 => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  const fragment = value as Partial<ReporterFragmentV1>
  const reportFileNameIsValid = (() => {
    try {
      return (
        normalizeReportFileName(fragment.reportFileName) ===
        fragment.reportFileName
      )
    } catch {
      return false
    }
  })()
  return (
    fragment.schemaVersion === REPORTER_FRAGMENT_SCHEMA_VERSION &&
    fragment.runId === expectedRunId &&
    typeof fragment.cid === 'string' &&
    Array.isArray(fragment.specs) &&
    fragment.specs.every((spec) => typeof spec === 'string') &&
    !!fragment.browser &&
    typeof fragment.browser.name === 'string' &&
    (fragment.browser.version === undefined ||
      typeof fragment.browser.version === 'string') &&
    reportFileNameIsValid &&
    typeof fragment.startedAt === 'string' &&
    typeof fragment.completedAt === 'string' &&
    (fragment.notRecordedReason === undefined ||
      typeof fragment.notRecordedReason === 'string') &&
    (fragment.hookFailures === undefined ||
      (Array.isArray(fragment.hookFailures) &&
        fragment.hookFailures.every(
          (failure) => typeof failure === 'string',
        ))) &&
    Array.isArray(fragment.outcomes) &&
    fragment.outcomes.every((outcome) =>
      isReporterOutcome(outcome, expectedRunId, fragment.cid),
    )
  )
}

const isReporterOutcome = (
  value: unknown,
  expectedRunId: string,
  expectedCid: string | undefined,
): boolean => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  const outcome = value as Record<string, unknown>
  const test = outcome.test as Record<string, unknown> | undefined
  const browser = outcome.browser as Record<string, unknown> | undefined
  const errors = outcome.errors as unknown[] | undefined
  return (
    typeof outcome.uid === 'string' &&
    (outcome.manifestEntryId === undefined ||
      outcome.manifestEntryId === null ||
      (typeof outcome.manifestEntryId === 'string' &&
        outcome.manifestEntryId.length > 0)) &&
    (outcome.specEntryId === undefined ||
      outcome.specEntryId === null ||
      (typeof outcome.specEntryId === 'string' &&
        outcome.specEntryId.length > 0)) &&
    (outcome.scenarioRetry === undefined ||
      (Number.isSafeInteger(outcome.scenarioRetry) &&
        (outcome.scenarioRetry as number) > 0)) &&
    outcome.runId === expectedRunId &&
    outcome.cid === expectedCid &&
    typeof outcome.spec === 'string' &&
    !!test &&
    typeof test.name === 'string' &&
    (test.fullName === undefined || typeof test.fullName === 'string') &&
    (test.parent === undefined || typeof test.parent === 'string') &&
    (test.containerName === undefined ||
      typeof test.containerName === 'string') &&
    !!browser &&
    typeof browser.name === 'string' &&
    (browser.version === undefined || typeof browser.version === 'string') &&
    Number.isInteger(outcome.attempt) &&
    (outcome.attempt as number) >= 1 &&
    typeof outcome.retried === 'boolean' &&
    isReporterStatus(outcome.status) &&
    Number.isInteger(outcome.durationMs) &&
    (outcome.durationMs as number) >= 0 &&
    (outcome.pendingReason === undefined ||
      typeof outcome.pendingReason === 'string') &&
    (errors === undefined ||
      (Array.isArray(errors) && errors.every(isReporterError)))
  )
}

const isReporterError = (value: unknown): boolean => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  const error = value as Record<string, unknown>
  return (
    typeof error.message === 'string' &&
    (error.stack === undefined || typeof error.stack === 'string')
  )
}

const isReporterStatus = (value: unknown): boolean => {
  return (
    value === 'passed' ||
    value === 'failed' ||
    value === 'skipped' ||
    value === 'pending' ||
    value === 'unknown'
  )
}

const sanitizeFileToken = (value: string): string => {
  const token = trimBoundaryUnderscores(value.replace(/[^a-z0-9._-]+/giu, '_'))
  // A name of dots alone is a path step, not a directory of its own.
  return token && !/^\.+$/u.test(token) ? token : 'unknown'
}

const trimBoundaryUnderscores = (value: string): string => {
  const segments = value.split('_')
  return segments
    .slice(segments.findIndex(Boolean), segments.findLastIndex(Boolean) + 1)
    .join('_')
}
