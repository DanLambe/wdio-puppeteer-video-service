import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripVTControlCharacters } from 'node:util'
import WDIOReporter, {
  type HookStats,
  type RunnerStats,
  type SuiteStats,
  type Test,
  type TestStats,
} from '@wdio/reporter'
import {
  normalizeReportFileName,
  writeReporterFragment,
} from './reporter/fragments.js'
import {
  REPORTER_FRAGMENT_SCHEMA_VERSION,
  type ReporterBrowserIdentity,
  type ReporterErrorDetails,
  type ReporterFragmentV1,
  type ReporterTestOutcome,
  type ReporterTestStatus,
  type WdioPuppeteerVideoReporterOptions,
} from './reporter/types.js'
import { DEFAULT_OUTPUT_DIR } from './service/constants.js'
import {
  normalizeManifestPath,
  readManifestRunContext,
  readManifestWorkerContext,
} from './service/manifest-runtime.js'
import {
  describeUnsupportedWorker,
  MULTIREMOTE_UNSUPPORTED_REASON,
  readCapabilities,
} from './service/protocol.js'
import { trackManifestEntry } from './service/spec-association.js'

// WDIO 10.1 keeps these fields on the event. 10.2 also exposes them on stats.
type ReporterTestStats = TestStats & Pick<Test, 'file' | 'parentUid'>

interface PendingReporterFragment {
  schemaVersion: typeof REPORTER_FRAGMENT_SCHEMA_VERSION
  runId: string
  cid: string
  specs: string[]
  browser: ReporterBrowserIdentity
  reportFileName: string
  startedAt: string
  outcomes: ReporterTestOutcome[]
  hookFailures?: string[]
  notRecordedReason?: string
}

const stderrWriteStream = {
  write(content: unknown): boolean {
    process.stderr.write(String(content))
    return true
  },
}

/**
 * Dependency-free static HTML reporter companion for the video service.
 * Test event handlers only update in-memory state; the final fragment flush is
 * the sole asynchronous reporter operation guarded by `isSynchronised`.
 */
export class WdioPuppeteerVideoReporter extends WDIOReporter {
  private readonly _reportFileName: string
  private _fragment: PendingReporterFragment | undefined
  private _outputDir: string
  private _runnerRetry = 0
  private _manifestEntry: ReturnType<typeof trackManifestEntry> | undefined
  private readonly _capturedOutcomes = new Set<string>()
  private _flushComplete = true

  constructor(options: WdioPuppeteerVideoReporterOptions = {}) {
    const { outputDir: rawDir, ...reporterOptions } = options
    const outputDir = typeof rawDir === 'string' ? rawDir.trim() : undefined
    if (rawDir !== undefined && !outputDir) {
      throw new TypeError(
        '[WdioPuppeteerVideoReporter] outputDir must be a non-empty string.',
      )
    }
    super({
      ...reporterOptions,
      ...(outputDir ? { outputDir } : {}),
      stdout: true,
      writeStream: options.writeStream ?? stderrWriteStream,
    })
    this._reportFileName = normalizeReportFileName(options.reportFileName)
    this._outputDir = path.resolve(outputDir ?? DEFAULT_OUTPUT_DIR)
  }

  override get isSynchronised(): boolean {
    return this._flushComplete
  }

  override onRunnerStart(runnerStats: RunnerStats): void {
    const context = readManifestRunContext(runnerStats.config)
    const workerContext = readManifestWorkerContext(
      runnerStats.config,
      runnerStats.cid,
    )
    this._outputDir = context?.outputDir ?? this._outputDir
    this._runnerRetry = workerContext?.specFileRetryAttempt ?? 0
    this._manifestEntry?.dispose()
    this._manifestEntry = context
      ? trackManifestEntry(context.runId, runnerStats.cid)
      : undefined
    this._capturedOutcomes.clear()
    // The service skips these workers before they start, as `shouldRun` does.
    const notRecordedReason = runnerStats.isMultiRemote
      ? MULTIREMOTE_UNSUPPORTED_REASON
      : describeUnsupportedWorker(runnerStats.capabilities)
    this._fragment = {
      schemaVersion: REPORTER_FRAGMENT_SCHEMA_VERSION,
      runId: context?.runId ?? `unassociated-${randomUUID()}`,
      cid: runnerStats.cid,
      specs: runnerStats.specs.map(normalizeReporterSpec),
      browser: resolveBrowserIdentity(runnerStats.capabilities),
      reportFileName: this._reportFileName,
      startedAt: runnerStats.start.toISOString(),
      outcomes: [],
      ...(notRecordedReason ? { notRecordedReason } : {}),
    }
  }

  override onTestRetry(testStats: TestStats): void {
    this._captureOutcome(testStats, true)
  }

  override onTestPass(testStats: TestStats): void {
    this._captureOutcome(testStats, false)
  }

  override onTestFail(testStats: TestStats): void {
    this._captureOutcome(testStats, false)
  }

  override onTestSkip(testStats: TestStats): void {
    this._captureOutcome(testStats, false)
  }

  override onTestPending(testStats: TestStats): void {
    this._captureOutcome(testStats, false)
  }

  override onTestEnd(testStats: TestStats | undefined): void {
    if (testStats) {
      this._captureOutcome(testStats, false)
    }
  }

  override onHookEnd(hook: HookStats): void {
    const fragment = this._fragment
    if (
      !fragment ||
      hook.state !== 'failed' ||
      ('retried' in hook && hook.retried) ||
      ('failedTestUid' in hook && hook.failedTestUid)
    ) {
      return
    }
    // WDIO 10.1 supplies Mocha's title without a structured hook kind.
    const kind = 'hookKind' in hook ? hook.hookKind : undefined
    const teardown = kind
      ? kind === 'afterEach' || kind === 'afterAll'
      : /^"?after(?: each| all|Each|All)?(?:[" ]|$)/u.test(hook.title)
    if (!teardown) {
      return
    }
    const details = collectErrors(hook)
      .map(({ message }) => message)
      .join('\n')
    const label = [hook.parent, hook.title, details].filter(Boolean).join(' — ')
    fragment.hookFailures ??= []
    fragment.hookFailures.push(stripVTControlCharacters(label))
  }

  override onSuiteEnd(suite: SuiteStats): void {
    this._finishScenario(suite)
  }

  override onSuiteRetry(suite: SuiteStats): void {
    this._finishScenario(suite)
  }

  private _finishScenario(suite: SuiteStats): void {
    if (suite.type === 'scenario') {
      this._manifestEntry?.finishEntity()
    }
  }

  override onRunnerEnd(_runnerStats: RunnerStats): void {
    const fragment = this._fragment
    if (!fragment) {
      return
    }
    this._fragment = undefined
    const rootKind = this._manifestEntry ? 'plain' : 'configured-output'
    this._manifestEntry?.dispose()
    this._manifestEntry = undefined
    const completedFragment: ReporterFragmentV1 = {
      ...fragment,
      completedAt: new Date().toISOString(),
    }
    this._flushComplete = false
    void writeReporterFragment(this._outputDir, completedFragment, rootKind)
      .catch((error) => {
        this.write(
          `[WdioPuppeteerVideoReporter] Failed to flush reporter fragment: ${describeError(error)}\n`,
        )
      })
      .finally(() => {
        this._flushComplete = true
      })
  }

  private _captureOutcome(testStats: TestStats, retryEvent: boolean): void {
    const fragment = this._fragment
    if (!fragment) {
      return
    }
    const scenarioSuite = this._resolveScenarioSuite(testStats)
    // Cucumber records a scenario retry on the enclosing suite rather than on
    // the step stats, so both sources must be considered. Mirror the service's
    // `Math.max` precedence so manifest and reporter attempts stay joinable.
    const frameworkRetry = Math.max(
      normalizeRetryCount(testStats.retries),
      normalizeRetryCount(scenarioSuite?.retries),
    )
    const attempt = Math.max(this._runnerRetry, frameworkRetry) + 1
    const status = normalizeTestStatus(testStats.state)
    // A framework retry in a retried worker can have the same effective
    // attempt and status as its previous execution.
    const deduplicationKey = `${testStats.uid}\0${frameworkRetry.toString()}\0${status}`
    if (this._capturedOutcomes.has(deduplicationKey)) {
      return
    }
    this._capturedOutcomes.add(deduplicationKey)
    const errors = collectErrors(testStats)
    const fullName = testStats.fullTitle?.trim()
    const parent = testStats.parent?.trim()
    const containerName = scenarioSuite?.title.trim()
    const testName = testStats.title?.trim() || fullName || 'unknown test'
    const manifestEntryId = this._manifestEntry?.current
    fragment.outcomes.push({
      uid: testStats.uid,
      ...(manifestEntryId !== undefined ? { manifestEntryId } : {}),
      runId: fragment.runId,
      cid: fragment.cid,
      spec: this._resolveSpec(testStats, scenarioSuite, fragment.specs),
      browser: fragment.browser,
      test: {
        name: testName,
        ...(fullName ? { fullName } : {}),
        ...(parent ? { parent } : {}),
        ...(containerName ? { containerName } : {}),
      },
      attempt,
      ...(containerName && frameworkRetry > 0
        ? { scenarioRetry: frameworkRetry }
        : {}),
      retried: retryEvent || attempt > 1,
      status,
      durationMs: Math.max(0, Math.floor(testStats.duration)),
      ...(testStats.pendingReason
        ? { pendingReason: testStats.pendingReason }
        : {}),
      ...(errors.length > 0 ? { errors } : {}),
    })
    // All the steps of a Cucumber scenario share its recording, including
    // any remaining steps after a reload.
    if (!scenarioSuite) {
      this._manifestEntry?.finishEntity()
    }
  }

  private _resolveSpec(
    test: ReporterTestStats,
    scenario: SuiteStats | undefined,
    specs: readonly string[],
  ): string {
    // Grouped runners can leave currentSpec on the first file. WDIO 10.1
    // supplies the file on the suite, while 10.2 also carries it on the test.
    if (specs.length > 1) {
      const file =
        test.file || scenario?.file || this.currentSuites.at(-1)?.file
      if (file) {
        return normalizeReporterSpec(file)
      }
    }
    return normalizeReporterSpec(this.currentSpec ?? specs[0] ?? 'unknown-spec')
  }

  private _resolveScenarioSuite(
    test: ReporterTestStats,
  ): SuiteStats | undefined {
    if (test.parentUid !== undefined) {
      const parent = test.parentUid && this.suites[test.parentUid]
      return parent && parent.type === 'scenario' ? parent : undefined
    }
    // WDIO 10.1 stores the step on its suite but drops parentUid from the
    // stats. Concurrent scenarios need not finish in stack order.
    const scenarios = this.currentSuites.filter(
      (suite) => suite.type === 'scenario',
    )
    return scenarios.length === 1
      ? scenarios[0]
      : scenarios.find((suite) => suite.tests.includes(test))
  }
}

const normalizeRetryCount = (value: number | undefined): number => {
  return Number.isInteger(value) && (value ?? 0) > 0 ? (value as number) : 0
}

const normalizeReporterSpec = (value: string): string => {
  const filePath = value.startsWith('file:') ? fileURLToPath(value) : value
  return normalizeManifestPath(filePath, process.cwd())
}

const normalizeTestStatus = (value: string): ReporterTestStatus => {
  if (
    value === 'passed' ||
    value === 'failed' ||
    value === 'skipped' ||
    value === 'pending'
  ) {
    return value
  }
  return 'unknown'
}

const collectErrors = (
  testStats: TestStats | HookStats,
): ReporterErrorDetails[] => {
  const errors = testStats.errors ?? (testStats.error ? [testStats.error] : [])
  return errors.map((error) => ({
    message: stripVTControlCharacters(error.message || String(error)),
    ...(error.stack ? { stack: stripVTControlCharacters(error.stack) } : {}),
  }))
}

const resolveBrowserIdentity = (
  capabilities: WebdriverIO.Capabilities,
): ReporterBrowserIdentity => {
  const record = readCapabilities(capabilities)
  const name = readNonEmptyString(record.browserName) ?? 'unknown'
  const version =
    readNonEmptyString(record.browserVersion) ??
    readNonEmptyString(record.version)
  return {
    name,
    ...(version ? { version } : {}),
  }
}

const readNonEmptyString = (value: unknown): string | undefined => {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

const describeError = (error: unknown): string => {
  return error instanceof Error ? error.message : String(error)
}

export type { WdioPuppeteerVideoReporterOptions } from './reporter/types.js'
export default WdioPuppeteerVideoReporter
