import fs from 'node:fs/promises'
import path from 'node:path'
import {
  MANIFEST_SCHEMA_VERSION,
  type ManifestDiagnostic,
  type ManifestEntryV1,
  type ManifestToolVersions,
  validateVideoManifest,
} from '../manifest.js'
import { readPlainFileSnapshot } from './boundaries.js'
import {
  arePlainDirectories,
  isSafeGlobalSlotRunId,
} from './global-slot-directory.js'
import type { ManifestRunContext } from './manifest-context.js'
import { normalizeManifestPath } from './manifest-paths.js'

export const MANIFEST_WORK_DIRECTORY = '.wdio-video-manifest'

export interface ManifestJournalEntryEvent {
  readonly type: 'entry'
  readonly entry: ManifestEntryV1
}

export interface ManifestJournalToolsEvent {
  readonly type: 'tools'
  readonly tools: Partial<ManifestToolVersions>
}

export type ManifestJournalEvent =
  | ManifestJournalEntryEvent
  | ManifestJournalToolsEvent

export interface ParsedManifestJournals {
  readonly diagnostics: ManifestDiagnostic[]
  readonly entries: ManifestEntryV1[]
  readonly tools: Partial<ManifestToolVersions>
}

export class ManifestJournalWriter {
  private readonly failurePolicy: 'error' | 'warn'
  private readonly journalPath: string
  private readonly onError: (operation: string, error: unknown) => void
  private writeTask: Promise<void> = Promise.resolve()

  constructor(options: {
    readonly failurePolicy: 'error' | 'warn'
    readonly journalPath: string
    readonly onError: (operation: string, error: unknown) => void
  }) {
    this.failurePolicy = options.failurePolicy
    this.journalPath = options.journalPath
    this.onError = options.onError
  }

  private directoryReady: Promise<unknown> | undefined

  async append(event: ManifestJournalEvent): Promise<void> {
    const write = async (): Promise<void> => {
      const line = `${JSON.stringify(event)}\n`
      await this.ensureDirectory()
      try {
        await fs.appendFile(this.journalPath, line, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error
        }
        // Creating the directory on every append was self-healing when
        // something removed it mid-run. Keep that: forget the memo, remake it.
        this.directoryReady = undefined
        await this.ensureDirectory()
        await fs.appendFile(this.journalPath, line, 'utf8')
      }
    }
    // A concurrent flush must observe the same policy as the append.
    const writeTask = this.writeTask.then(write, write).catch((error) => {
      this.onError('write the worker manifest journal', error)
      if (this.failurePolicy === 'error') {
        throw error
      }
    })
    this.writeTask = writeTask
    try {
      await writeTask
    } finally {
      if (this.writeTask === writeTask) {
        this.writeTask = Promise.resolve()
      }
    }
  }

  async flush(): Promise<void> {
    await this.writeTask
  }

  // Two or three events are appended per test and the directory does not come
  // and go between them, so create it once rather than on every append.
  private async ensureDirectory(): Promise<void> {
    this.directoryReady ??= fs.mkdir(path.dirname(this.journalPath), {
      recursive: true,
    })
    try {
      await this.directoryReady
    } catch (error) {
      // A failed creation must not be cached as success for later appends.
      this.directoryReady = undefined
      throw error
    }
  }
}

export const getManifestRunDirectory = (
  context: ManifestRunContext,
): string => {
  return path.join(context.outputDir, MANIFEST_WORK_DIRECTORY, context.runId)
}

export const getManifestJournalDirectory = (
  context: ManifestRunContext,
): string => {
  return path.join(getManifestRunDirectory(context), 'journals')
}

export const checkManifestDirectories = (
  context: ManifestRunContext,
): Promise<boolean> => {
  if (!isSafeGlobalSlotRunId(context.runId)) {
    throw new TypeError('Unsafe manifest run ID.')
  }
  return arePlainDirectories(
    [context.outputDir, getManifestJournalDirectory(context)],
    (directory) => `Refusing to access manifest directory ${directory}`,
  )
}

export const createManifestJournalPath = (
  context: ManifestRunContext,
  cid: string,
): string => {
  return path.join(
    getManifestJournalDirectory(context),
    `${sanitizeJournalToken(cid)}-${process.pid.toString()}.jsonl`,
  )
}

export const parseManifestJournals = async (
  context: ManifestRunContext,
): Promise<ParsedManifestJournals> => {
  await checkManifestDirectories(context)
  const journalDirectory = getManifestJournalDirectory(context)
  const journalNames = await fs
    .readdir(journalDirectory)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return [] as string[]
      }
      throw error
    })
  const entries = new Map<string, ManifestEntryV1>()
  const diagnostics: ManifestDiagnostic[] = []
  const tools: Partial<ManifestToolVersions> = {}

  for (const journalName of journalNames.toSorted((left, right) =>
    left.localeCompare(right),
  )) {
    if (!journalName.endsWith('.jsonl')) {
      continue
    }
    await collectJournalFile(
      path.join(journalDirectory, journalName),
      context,
      entries,
      diagnostics,
      tools,
    )
  }

  return {
    diagnostics,
    entries: [...entries.values()].sort((left, right) =>
      left.timings.startedAt.localeCompare(right.timings.startedAt),
    ),
    tools,
  }
}

const collectJournalFile = async (
  journalPath: string,
  context: ManifestRunContext,
  entries: Map<string, ManifestEntryV1>,
  diagnostics: ManifestDiagnostic[],
  tools: Partial<ManifestToolVersions>,
): Promise<void> => {
  const { contents: content } = await readPlainFileSnapshot(journalPath)
  const lines = content.split('\n')
  const lastNonEmptyIndex = lines.findLastIndex(
    (line) => line.trim().length > 0,
  )
  for (const [index, line] of lines.entries()) {
    collectJournalLine({
      context,
      diagnostics,
      entries,
      index,
      journalPath,
      lastNonEmptyIndex,
      line,
      tools,
    })
  }
}

const collectJournalLine = (options: {
  readonly context: ManifestRunContext
  readonly diagnostics: ManifestDiagnostic[]
  readonly entries: Map<string, ManifestEntryV1>
  readonly index: number
  readonly journalPath: string
  readonly lastNonEmptyIndex: number
  readonly line: string
  readonly tools: Partial<ManifestToolVersions>
}): void => {
  if (!options.line.trim()) {
    return
  }
  const event = parseJournalEvent(options.line)
  if (!event) {
    options.diagnostics.push({
      code:
        options.index === options.lastNonEmptyIndex
          ? 'malformed-final-journal-line'
          : 'invalid-journal-entry',
      journal: normalizeManifestPath(
        options.journalPath,
        options.context.outputDir,
      ),
      line: options.index + 1,
    })
    return
  }
  if (event.type === 'tools') {
    if (isValidToolUpdate(event.tools)) {
      Object.assign(options.tools, event.tools)
      return
    }
  } else if (isValidManifestEntry(event.entry, options.context)) {
    options.entries.set(event.entry.id, event.entry)
    return
  }
  options.diagnostics.push({
    code: 'invalid-journal-entry',
    journal: normalizeManifestPath(
      options.journalPath,
      options.context.outputDir,
    ),
    line: options.index + 1,
  })
}

const toolKeys = new Set([
  'service',
  'node',
  'webdriverio',
  'puppeteer',
  'ffmpeg',
])

const isValidToolUpdate = (
  value: unknown,
): value is Partial<ManifestToolVersions> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  const fields = Object.entries(value)
  return (
    fields.length > 0 &&
    fields.every(
      ([key, version]) =>
        toolKeys.has(key) &&
        typeof version === 'string' &&
        version.trim().length > 0,
    )
  )
}

const parseJournalEvent = (line: string): ManifestJournalEvent | undefined => {
  try {
    const value = JSON.parse(line) as unknown
    if (!value || typeof value !== 'object') {
      return undefined
    }
    const event = value as Partial<ManifestJournalEvent>
    if (event.type === 'entry' && event.entry) {
      return event as ManifestJournalEntryEvent
    }
    if (event.type === 'tools' && event.tools) {
      return event as ManifestJournalToolsEvent
    }
  } catch {
    return undefined
  }
  return undefined
}

const isValidManifestEntry = (
  entry: ManifestEntryV1,
  context: ManifestRunContext,
): boolean => {
  const now = new Date().toISOString()
  return (
    entry.runId === context.runId &&
    validateVideoManifest({
      schemaVersion: MANIFEST_SCHEMA_VERSION,
      generatedAt: now,
      runs: [
        {
          id: context.runId,
          startedAt: context.startedAt,
          completedAt: now,
          exitCode: 0,
          tools: context.tools,
          entries: [entry],
        },
      ],
    }).valid
  )
}

const sanitizeJournalToken = (value: string): string => {
  const sanitized = value.replace(/[^a-z0-9_-]+/giu, '_')
  return sanitized || 'worker'
}
