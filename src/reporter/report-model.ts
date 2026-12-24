import fs from 'node:fs/promises'
import path from 'node:path'
import type {
  ManifestEntryV1,
  ManifestFinalArtifact,
  ManifestMediaArtifact,
  ManifestRunV1,
  ManifestSegmentArtifact,
  ManifestTab,
} from '../manifest.js'
import {
  arePlainDirectories,
  resolveConfiguredDirectory,
} from '../service/global-slot-directory.js'
import { type ManifestMatch, ManifestMatcher } from './manifest-matcher.js'
import type {
  ReporterDiagnostic,
  ReporterErrorDetails,
  ReporterFragmentV1,
  ReporterTestOutcome,
  ReporterTestStatus,
} from './types.js'

export interface ReportMedia {
  readonly path: string
  readonly href: string
  readonly mimeType: string
  readonly size: number
  readonly width?: number
  readonly height?: number
  /** The tabs this video recorded, when the recording used more than one. */
  readonly tabs?: readonly ReportTab[]
  available: boolean
}

export interface ReportTab {
  readonly ordinal: number
  readonly reason: string
}

export interface ReportItem {
  readonly id: string
  readonly status: ReporterTestStatus
  readonly spec: string
  readonly browser: string
  readonly testName: string
  readonly fullName?: string
  readonly containerName?: string
  readonly attempt: number
  readonly retried: boolean
  readonly durationMs: number
  readonly captureDecision?: string
  readonly captureReason?: string
  readonly processingOutcome?: string
  readonly pendingReason?: string
  readonly errors?: ReporterErrorDetails[]
  readonly media: ReportMedia[]
}

export interface ReportModel {
  readonly runId: string
  readonly generatedAt: string
  readonly items: ReportItem[]
  readonly diagnostics: ReporterDiagnostic[]
  /** The manifest beside the report, linked from it. */
  readonly manifestFileName?: string
}

export const createReportModel = async (options: {
  readonly outputDir: string
  readonly runId: string
  readonly fragments: ReporterFragmentV1[]
  readonly run: ManifestRunV1 | undefined
  readonly initialDiagnostics: ReporterDiagnostic[]
}): Promise<ReportModel> => {
  const diagnostics = [...options.initialDiagnostics]
  diagnostics.push(
    ...(options.run?.diagnostics ?? []).map<ReporterDiagnostic>(
      (diagnostic) => ({
        code: 'manifest-diagnostic',
        message: `${diagnostic.code} in ${diagnostic.journal} at line ${diagnostic.line.toString()}`,
      }),
    ),
  )
  const entries = options.run?.entries ?? []
  const matcher = new ManifestMatcher(entries, options.fragments)
  // A spec retry reuses its cid. A nested framework retry may also reuse an
  // attempt number, so consume duplicate captures in worker execution order,
  // independent of fragment filenames (which contain process IDs).
  const outcomes = options.fragments
    .toSorted(
      (left, right) =>
        left.startedAt.localeCompare(right.startedAt) ||
        left.cid.localeCompare(right.cid) ||
        left.completedAt.localeCompare(right.completedAt),
    )
    .flatMap((fragment) => fragment.outcomes)
  // A worker the service never records has no manifest entries by design.
  const notRecorded = new Map<ReporterTestOutcome, string>()
  for (const fragment of options.fragments) {
    for (const message of fragment.hookFailures ?? []) {
      diagnostics.push({
        code: 'failed-hook',
        message: `${fragment.cid} — ${message}`,
      })
    }
    // A setup failure can prevent the service hook from running. Keep
    // diagnostics for a supported worker missing all expected bindings.
    const observed = fragment.outcomes.some(
      (outcome) => !!outcome.manifestEntryId,
    )
    for (const outcome of fragment.outcomes) {
      if (fragment.notRecordedReason !== undefined) {
        notRecorded.set(outcome, fragment.notRecordedReason)
      } else if (
        outcome.manifestEntryId === null &&
        (observed ||
          outcome.status === 'skipped' ||
          outcome.status === 'pending')
      ) {
        notRecorded.set(outcome, 'No recording hook ran for this outcome')
      } else if (outcome.specEntryId === null) {
        notRecorded.set(
          outcome,
          'No spec recording was active for this outcome',
        )
      }
    }
  }
  const items = matcher.matchAll(outcomes).map(({ outcome, match }) =>
    createOutcomeReportItem({
      diagnostics,
      hasManifest: options.run !== undefined,
      match,
      notRecordedReason: notRecorded.get(outcome),
      outcome,
    }),
  )
  const unmatchedEntries = entries.filter(
    (entry) => !matcher.matchedEntries.has(entry.id),
  )
  diagnostics.push(...unmatchedEntries.map(createUnmatchedEntryDiagnostic))
  items.push(...unmatchedEntries.map(createManifestOnlyReportItem))
  await checkMediaAvailability(options.outputDir, items, diagnostics)
  items.sort(compareReportItems)
  diagnostics.sort(compareDiagnostics)
  return {
    runId: options.runId,
    generatedAt: resolveGeneratedAt(options.run, options.fragments),
    items: uniqueItemIds(items),
    diagnostics,
  }
}

// Runner retries can mask the framework retry number in an effective
// attempt. Preserve existing anchors where possible, even with repeated IDs.
const uniqueItemIds = (items: ReportItem[]): ReportItem[] => {
  const reserved = new Set(items.map((item) => item.id))
  const counts = new Map<string, number>()
  return items.map((item) => {
    let count = counts.get(item.id) ?? 0
    if (!count) {
      counts.set(item.id, 1)
      return item
    }
    let id: string
    do {
      count++
      id = `${item.id}-${count.toString()}`
    } while (reserved.has(id))
    counts.set(item.id, count)
    reserved.add(id)
    return { ...item, id }
  })
}

const createOutcomeReportItem = (options: {
  readonly diagnostics: ReporterDiagnostic[]
  readonly hasManifest: boolean
  readonly match: ManifestMatch
  readonly notRecordedReason: string | undefined
  readonly outcome: ReporterTestOutcome
}): ReportItem => {
  const entry =
    options.match.kind === 'matched' ? options.match.entry : undefined
  if (!entry && options.notRecordedReason !== undefined) {
    return {
      ...createReportItem(options.outcome, undefined),
      captureDecision: 'skipped',
      captureReason: options.notRecordedReason,
    }
  }
  if (!entry && options.hasManifest) {
    const ambiguous = options.match.kind === 'ambiguous'
    options.diagnostics.push({
      code: ambiguous ? 'ambiguous-test-outcome' : 'unmatched-test-outcome',
      message: `${ambiguous ? 'Multiple manifest captures could match' : 'No manifest capture matched'} ${options.outcome.cid} / ${options.outcome.test.fullName ?? options.outcome.test.name} / attempt ${options.outcome.attempt.toString()}`,
    })
  }
  return createReportItem(options.outcome, entry)
}

const createUnmatchedEntryDiagnostic = (
  entry: ManifestEntryV1,
): ReporterDiagnostic => ({
  code: 'unmatched-manifest-entry',
  message: `Manifest capture ${entry.id} has no reporter outcome`,
})

const createReportItem = (
  outcome: ReporterTestOutcome,
  entry: ManifestEntryV1 | undefined,
): ReportItem => ({
  id: `${outcome.cid}-${outcome.uid}-${outcome.attempt.toString()}`,
  status: outcome.status,
  spec: outcome.spec,
  browser: formatBrowser(entry, outcome),
  testName: outcome.test.name,
  ...(outcome.test.fullName ? { fullName: outcome.test.fullName } : {}),
  ...(outcome.test.containerName
    ? { containerName: outcome.test.containerName }
    : {}),
  attempt: outcome.attempt,
  retried: outcome.retried,
  durationMs: outcome.durationMs,
  ...(entry ? { captureDecision: entry.capture.decision } : {}),
  ...(entry?.capture.reason ? { captureReason: entry.capture.reason } : {}),
  ...(entry ? { processingOutcome: entry.processing.outcome } : {}),
  ...(outcome.pendingReason ? { pendingReason: outcome.pendingReason } : {}),
  ...(outcome.errors ? { errors: outcome.errors } : {}),
  media: entry ? createReportMedia(entry) : [],
})

const createManifestOnlyReportItem = (entry: ManifestEntryV1): ReportItem => ({
  id: `manifest-${entry.id}`,
  status: entry.result,
  spec: entry.spec,
  browser: formatManifestBrowser(entry),
  testName: entry.test?.name ?? 'Unassociated capture',
  ...(entry.test?.fullName ? { fullName: entry.test.fullName } : {}),
  attempt: entry.attempt,
  retried: entry.attempt > 1,
  durationMs: entry.timings.durationMs,
  captureDecision: entry.capture.decision,
  ...(entry.capture.reason ? { captureReason: entry.capture.reason } : {}),
  processingOutcome: entry.processing.outcome,
  media: createReportMedia(entry),
})

const createReportMedia = (entry: ManifestEntryV1): ReportMedia[] => {
  const { final, segments } = entry.capture
  const media = final ? [final] : segments
  const partTabs = segments.filter((segment) => segment.tab).length
  // A recording that stayed in one segment needs no tab labels.
  const labelled =
    partTabs > 1 || media.some((artifact) => readMediaTabs(artifact).length > 1)
  return media.map((artifact) => {
    const tabs = readMediaTabs(artifact)
    return createMedia(artifact, labelled && tabs.length > 0 ? tabs : undefined)
  })
}

/** A part file's tab, or the tabs a merged or final file holds. */
const readMediaTabs = (
  artifact: ManifestSegmentArtifact | ManifestFinalArtifact,
): readonly ManifestTab[] => {
  if (artifact.tabs) {
    return artifact.tabs
  }
  return 'tab' in artifact && artifact.tab ? [artifact.tab] : []
}

const createMedia = (
  artifact: ManifestMediaArtifact,
  tabs: readonly ManifestTab[] | undefined,
): ReportMedia => ({
  path: artifact.path,
  href: createRelativeMediaHref(artifact.path),
  mimeType: artifact.mimeType,
  size: artifact.size,
  ...(artifact.width ? { width: artifact.width } : {}),
  ...(artifact.height ? { height: artifact.height } : {}),
  ...(tabs
    ? {
        tabs: tabs.map(({ ordinal, reason }) => ({ ordinal, reason })),
      }
    : {}),
  available: true,
})

const checkMediaAvailability = async (
  outputDir: string,
  items: ReportItem[],
  diagnostics: ReporterDiagnostic[],
): Promise<void> => {
  const byPath = new Map<string, ReportMedia[]>()
  for (const item of items) {
    for (const media of item.media) {
      const references = byPath.get(media.path)
      if (references) {
        references.push(media)
      } else {
        byPath.set(media.path, [media])
      }
    }
  }
  const root = byPath.size
    ? await resolveConfiguredDirectory(outputDir).catch(() => undefined)
    : undefined
  const pending = byPath.entries()
  await Promise.all(
    Array.from({ length: Math.min(8, byPath.size) }, async () => {
      for (const [relativePath, references] of pending) {
        const available = !!root && (await isLocalMedia(root, relativePath))
        for (const media of references) {
          media.available = available
        }
        if (!available) {
          diagnostics.push(createMissingMediaDiagnostic(relativePath))
        }
      }
    }),
  )
}

// Historical manifests remain readable. Only link to normalized relative
// media whose target (including directory symlinks) stays under outputDir.
const isLocalMedia = async (root: string, file: string): Promise<boolean> => {
  if (
    file.includes('\\') ||
    /^[a-z]:/iu.test(file) ||
    file.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    return false
  }
  try {
    const candidate = path.resolve(root, file)
    const target = await fs
      .realpath(candidate)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') {
          throw error
        }
        return undefined
      })
    if (target === undefined) {
      // Without canonical paths, require ordinary directories all the way
      // down from the root and a regular file at the leaf.
      const present = await arePlainDirectories(
        [root, path.dirname(candidate)],
        (unsafe) => `Refusing to link report media in ${unsafe}`,
      )
      return present && (await fs.lstat(candidate)).isFile()
    }
    const relative = path.relative(root, target)
    if (
      !relative ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      return false
    }
    return (await fs.stat(target)).isFile()
  } catch {
    return false
  }
}

const createMissingMediaDiagnostic = (path: string): ReporterDiagnostic => ({
  code: 'missing-media-artifact',
  message: `Media artifact is missing: ${path}`,
})

const compareReportItems = (left: ReportItem, right: ReportItem): number => {
  return (
    left.spec.localeCompare(right.spec) ||
    left.testName.localeCompare(right.testName) ||
    left.attempt - right.attempt ||
    left.browser.localeCompare(right.browser)
  )
}

const compareDiagnostics = (
  left: ReporterDiagnostic,
  right: ReporterDiagnostic,
): number => {
  return (
    left.code.localeCompare(right.code) ||
    left.message.localeCompare(right.message)
  )
}

const formatBrowser = (
  entry: ManifestEntryV1 | undefined,
  outcome: ReporterTestOutcome,
): string => {
  return entry ? formatManifestBrowser(entry) : outcomeBrowserFallback(outcome)
}

const formatManifestBrowser = (entry: ManifestEntryV1): string => {
  return entry.browser.version
    ? `${entry.browser.name} ${entry.browser.version}`
    : entry.browser.name
}

const outcomeBrowserFallback = (outcome: ReporterTestOutcome): string => {
  return outcome.browser.version
    ? `${outcome.browser.name} ${outcome.browser.version}`
    : outcome.browser.name
}

const createRelativeMediaHref = (relativePath: string): string => {
  return `./${relativePath.split('/').map(encodeURIComponent).join('/')}`
}

const resolveGeneratedAt = (
  run: ManifestRunV1 | undefined,
  fragments: ReporterFragmentV1[],
): string => {
  if (run) {
    return run.completedAt
  }
  return (
    fragments
      .map((fragment) => fragment.completedAt)
      .toSorted((left, right) => left.localeCompare(right))
      .at(-1) ?? new Date(0).toISOString()
  )
}
