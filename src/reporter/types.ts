import type { Reporters } from '@wdio/types'

export const REPORTER_FRAGMENT_SCHEMA_VERSION = 1 as const
export const DEFAULT_REPORT_FILE_NAME = 'video-report.html'

export type ReporterTestStatus =
  | 'passed'
  | 'failed'
  | 'skipped'
  | 'pending'
  | 'unknown'

// Keep WDIO's declared options without its catch-all for third-party reporters.
export type WdioPuppeteerVideoReporterOptions = {
  [K in keyof Reporters.Options as string extends K
    ? never
    : K]?: Reporters.Options[K]
} & {
  /** Name of the generated static report beneath the service output directory. */
  reportFileName?: string
}

export interface ReporterBrowserIdentity {
  name: string
  version?: string
}

export interface ReporterErrorDetails {
  message: string
  stack?: string
}

export interface ReporterTestOutcome {
  uid: string
  /** null means no active recording. An absent ID permits legacy matching. */
  manifestEntryId?: string | null
  /** Legacy spec-only worker association. */
  specEntryId?: string | null
  scenarioRetry?: number
  runId: string
  cid: string
  spec: string
  browser: ReporterBrowserIdentity
  test: {
    name: string
    fullName?: string
    parent?: string
    containerName?: string
  }
  attempt: number
  retried: boolean
  status: ReporterTestStatus
  durationMs: number
  pendingReason?: string
  errors?: ReporterErrorDetails[]
}

export interface ReporterFragmentV1 {
  schemaVersion: typeof REPORTER_FRAGMENT_SCHEMA_VERSION
  runId: string
  cid: string
  specs: string[]
  browser: ReporterBrowserIdentity
  reportFileName: string
  startedAt: string
  completedAt: string
  outcomes: ReporterTestOutcome[]
  /** Failed teardown hooks are diagnostics, separate from test outcomes. */
  hookFailures?: string[]
  /**
   * Why the service never records this worker's browser, such as Firefox or
   * a multiremote session. Its outcomes have no manifest entries by design.
   */
  notRecordedReason?: string
}

export interface ReporterDiagnostic {
  code:
    | 'failed-hook'
    | 'invalid-reporter-fragment'
    | 'missing-manifest'
    | 'invalid-manifest'
    | 'manifest-diagnostic'
    | 'missing-manifest-run'
    | 'unmatched-test-outcome'
    | 'ambiguous-test-outcome'
    | 'unmatched-manifest-entry'
    | 'missing-media-artifact'
  message: string
}
