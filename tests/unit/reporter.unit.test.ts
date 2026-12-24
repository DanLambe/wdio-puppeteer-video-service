import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'
import type { RunnerStats, SuiteStats, Test, TestStats } from '@wdio/reporter'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WdioPuppeteerVideoLauncher from '../../src/launcher.js'
import type {
  ManifestEntryV1,
  ManifestRunV1,
  VideoManifestV1,
} from '../../src/manifest.js'
import {
  getReporterFragmentDirectory,
  normalizeReportFileName,
  readReporterFragments,
  removeReporterFragments,
  writeReporterFragment,
} from '../../src/reporter/fragments.js'
import { generateVideoReportForRun } from '../../src/reporter/report-generator.js'
import { createReportModel } from '../../src/reporter/report-model.js'
import type {
  ReporterBrowserIdentity,
  ReporterFragmentV1,
  ReporterTestOutcome,
  ReporterTestStatus,
} from '../../src/reporter/types.js'
import WdioPuppeteerVideoReporter from '../../src/reporter.js'
import {
  assignManifestRunContext,
  assignManifestWorkerContext,
  createManifestRunContext,
  ManifestWorkerRecorder,
  readManifestRunContext,
} from '../../src/service/manifest-runtime.js'

const tempDirs: string[] = []
const browserIdentity: ReporterBrowserIdentity = {
  name: 'chrome',
  version: '140.0.0',
}

const createTempDir = async (): Promise<string> => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'video-reporter-'))
  tempDirs.push(tempDir)
  return tempDir
}

const createOutcome = (options: {
  runId: string
  cid: string
  spec: string
  name: string
  fullName?: string
  containerName?: string
  attempt?: number
  status?: ReporterTestStatus
  retried?: boolean
  error?: string
}): ReporterTestOutcome => ({
  uid: `${options.cid}-${options.name}-${(options.attempt ?? 1).toString()}`,
  runId: options.runId,
  cid: options.cid,
  spec: options.spec,
  browser: browserIdentity,
  test: {
    name: options.name,
    ...(options.fullName ? { fullName: options.fullName } : {}),
    ...(options.containerName ? { containerName: options.containerName } : {}),
  },
  attempt: options.attempt ?? 1,
  retried: options.retried ?? false,
  status: options.status ?? 'passed',
  durationMs: 25,
  ...(options.error
    ? { errors: [{ message: options.error, stack: options.error }] }
    : {}),
})

const createFragment = (
  runId: string,
  cid: string,
  specs: string[],
  outcomes: ReporterTestOutcome[],
): ReporterFragmentV1 => ({
  schemaVersion: 1,
  runId,
  cid,
  specs,
  browser: browserIdentity,
  reportFileName: 'video-report.html',
  startedAt: '2026-07-18T00:00:00.000Z',
  completedAt: '2026-07-18T00:00:01.000Z',
  outcomes,
})

const createEntry = (options: {
  id: string
  runId: string
  cid: string
  spec: string
  name?: string
  fullName?: string
  attempt?: number
  result?: 'passed' | 'failed' | 'skipped' | 'unknown'
  scope?: 'test' | 'spec'
  artifactPath?: string
  captureDecision?: 'recorded' | 'discarded' | 'skipped' | 'failed'
}): ManifestEntryV1 => ({
  id: options.id,
  runId: options.runId,
  cid: options.cid,
  sessionHash: `hash-${options.cid}`,
  browser: { ...browserIdentity, protocol: 'bidi+cdp' },
  framework: 'mocha',
  spec: options.spec,
  ...(options.scope === 'spec'
    ? {}
    : {
        test: {
          name: options.name ?? 'unknown test',
          ...(options.fullName ? { fullName: options.fullName } : {}),
        },
      }),
  scope: options.scope ?? 'test',
  attempt: options.attempt ?? 1,
  result: options.result ?? 'passed',
  capture: {
    decision:
      options.captureDecision ??
      (options.artifactPath ? 'recorded' : 'skipped'),
    segments: options.artifactPath
      ? [
          {
            path: options.artifactPath,
            mimeType: 'video/webm',
            size: 5,
            width: 1280,
            height: 720,
          },
        ]
      : [],
    ...(options.artifactPath ? {} : { reason: 'not-retained' }),
  },
  processing: {
    timing: 'after-test',
    outcome: options.artifactPath ? 'not-required' : 'skipped',
  },
  timings: {
    startedAt: '2026-07-18T00:00:00.000Z',
    completedAt: '2026-07-18T00:00:01.000Z',
    durationMs: 1000,
  },
})

const createManifest = (
  runId: string,
  entries: ManifestEntryV1[],
): VideoManifestV1 => {
  const run: ManifestRunV1 = {
    id: runId,
    startedAt: '2026-07-18T00:00:00.000Z',
    completedAt: '2026-07-18T00:00:02.000Z',
    exitCode: 0,
    tools: {
      service: '0.8.1',
      node: 'v24.0.0',
      webdriverio: '9.29.1',
      puppeteer: '24.11.2',
    },
    entries,
  }
  return {
    schemaVersion: 1,
    generatedAt: '2026-07-18T00:00:03.000Z',
    runs: [run],
  }
}

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((tempDir) => fs.rm(tempDir, { recursive: true, force: true })),
  )
})

describe('WdioPuppeteerVideoReporter', () => {
  it.each(['', '  ', null, 42])('rejects invalid outputDir %j', (outputDir) => {
    expect(
      () => new WdioPuppeteerVideoReporter({ outputDir: outputDir as string }),
    ).toThrow(/outputDir.*non-empty string/u)
  })

  it('creates and writes fragments in the same trimmed directory as the service', async () => {
    const root = await createTempDir()
    const outputDir = path.join(root, 'custom videos')
    const reporter = new WdioPuppeteerVideoReporter({
      outputDir: `${outputDir}  `,
    })
    expect(await fs.readdir(root)).toEqual(['custom videos'])

    // Without launcher context the reporter must use its own normalized path.
    const runner = {
      cid: '0-0',
      config: {},
      specs: [],
      capabilities: { browserName: 'chrome' },
      start: new Date(),
    } as unknown as RunnerStats
    reporter.onRunnerStart(runner)
    reporter.onRunnerEnd(runner)
    await vi.waitFor(() => expect(reporter.isSynchronised).toBe(true))
    expect(await fs.readdir(outputDir)).toContain('.wdio-video-report')
    expect(await fs.readdir(root)).toEqual(['custom videos'])
  })

  it('uses stderr as the default diagnostic stream', async () => {
    const outputDir = await createTempDir()
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    try {
      const reporter = new WdioPuppeteerVideoReporter({ outputDir })
      reporter.write('reporter diagnostic')
      expect(stderr).toHaveBeenCalledWith('reporter diagnostic')
    } finally {
      stderr.mockRestore()
    }
  })

  it('keeps event hooks safe before runner initialization', () => {
    const reporter = new WdioPuppeteerVideoReporter({
      writeStream: { write: () => true },
    })
    const test = {
      uid: 'early-test',
      title: 'early test',
      state: 'passed',
      duration: 1,
    } as unknown as TestStats
    const runner = {} as RunnerStats

    expect(reporter.onTestPass(test)).toBeUndefined()
    expect(reporter.onTestFail(test)).toBeUndefined()
    expect(reporter.onTestSkip(test)).toBeUndefined()
    expect(reporter.onTestPending(test)).toBeUndefined()
    expect(reporter.onTestEnd(test)).toBeUndefined()
    expect(reporter.onRunnerEnd(runner)).toBeUndefined()
    expect(reporter.isSynchronised).toBe(true)
  })

  it('reports asynchronous fragment write failures without blocking WDIO', async () => {
    const tempDir = await createTempDir()
    const blockedOutput = path.join(tempDir, 'blocked')
    const write = vi.fn(() => true)
    const reporter = new WdioPuppeteerVideoReporter({
      outputDir: blockedOutput,
      writeStream: { write },
    })
    const runner = {
      cid: 'failed-flush',
      config: { specFileRetries: -1 },
      specs: [path.resolve('tests/specs/failed-flush.ts')],
      capabilities: { browserName: 'chrome', version: '139.0.0' },
      start: new Date('2026-07-18T00:00:00.000Z'),
    } as unknown as RunnerStats
    reporter.onRunnerStart(runner)
    await fs.rm(blockedOutput, { recursive: true, force: true })
    await fs.writeFile(blockedOutput, 'not-a-directory', 'utf8')
    reporter.onTestPass({
      uid: 'passed-test',
      title: 'passes',
      state: 'passed',
      duration: 1.9,
    } as unknown as TestStats)
    reporter.onRunnerEnd(runner)

    await vi.waitFor(() => expect(reporter.isSynchronised).toBe(true))
    expect(write).toHaveBeenCalledWith(
      expect.stringContaining('Failed to flush reporter fragment'),
    )
  })

  it('shows teardown failures once without changing tests and strips terminal formatting', async () => {
    const outputDir = await createTempDir()
    const context = await createManifestRunContext(outputDir)
    const config = {}
    assignManifestRunContext(config, context)
    const reporter = new WdioPuppeteerVideoReporter({ outputDir })
    const runner = {
      cid: '0-0',
      config,
      specs: ['spec.ts'],
      capabilities: { browserName: 'chrome' },
      start: new Date(),
    } as unknown as RunnerStats
    reporter.onRunnerStart(runner)
    reporter.onTestFail({
      uid: 'a',
      title: 'assertion',
      state: 'failed',
      duration: 1,
      error: new Error('Expected: \x1b[32m"nope"\x1b[39m'),
    } as TestStats)
    for (const title of ['after each', 'after all']) {
      const hook = {
        uid: title,
        title,
        parent: 'checkout',
        state: 'failed',
        error: new Error(`\x1b[31m${title} <failure>\x1b[0m`),
      } as Parameters<typeof reporter.onHookEnd>[0]
      reporter.onHookEnd(Object.assign({}, hook, { retried: true }))
      reporter.onHookEnd(hook)
    }
    reporter.onRunnerEnd(runner)
    await vi.waitFor(() => expect(reporter.isSynchronised).toBe(true))
    const { fragments } = await readReporterFragments(outputDir, context.runId)
    expect(fragments[0]?.outcomes).toHaveLength(1)
    expect(fragments[0]?.hookFailures).toHaveLength(2)
    expect(JSON.stringify(fragments)).not.toContain('\\u001b')
    await generateVideoReportForRun({ outputDir, runId: context.runId })
    const html = await fs.readFile(
      path.join(outputDir, 'video-report.html'),
      'utf8',
    )
    expect(html).toContain('expected: &quot;nope&quot;')
    expect(html).toContain('checkout')
    for (const title of ['after each', 'after all']) {
      expect(html.split(`${title} &lt;failure&gt;`)).toHaveLength(2)
    }
  })

  it('captures retries, final outcomes, and skipped tests before one final flush', async () => {
    const outputDir = await createTempDir()
    const context = await createManifestRunContext(outputDir)
    const config: Record<string, unknown> = { framework: 'mocha' }
    assignManifestRunContext(config, context)
    assignManifestWorkerContext(config, '0-0', { specFileRetryAttempt: 0 })
    const reporter = new WdioPuppeteerVideoReporter({ outputDir })
    const specPath = path.resolve('tests/specs/reporter.spec.ts')
    const runner = {
      cid: '0-0',
      config,
      specs: [pathToFileURL(specPath).href],
      capabilities: { browserName: 'chrome', browserVersion: '140.0.0' },
      start: new Date('2026-07-18T00:00:00.000Z'),
      retry: 0,
    } as unknown as RunnerStats
    reporter.onRunnerStart(runner)

    const firstAttempt = {
      uid: 'test-1',
      title: 'records a retry',
      fullTitle: 'reporter records a retry',
      retries: 0,
      state: 'failed',
      duration: 10,
      errors: [new Error('first attempt failed')],
    } as unknown as TestStats
    const finalAttempt = {
      ...firstAttempt,
      retries: 1,
      state: 'passed',
      duration: 12,
      errors: undefined,
    } as unknown as TestStats
    const skipped = {
      uid: 'test-2',
      title: 'is skipped',
      fullTitle: 'reporter is skipped',
      retries: 0,
      state: 'skipped',
      duration: 0,
      pendingReason: 'not supported here',
    } as unknown as TestStats

    expect(reporter.onTestRetry(firstAttempt)).toBeUndefined()
    expect(reporter.onTestEnd(finalAttempt)).toBeUndefined()
    reporter.onTestSkip(skipped)
    reporter.onTestEnd(skipped)
    expect(reporter.onRunnerEnd(runner)).toBeUndefined()
    expect(reporter.isSynchronised).toBe(false)
    await vi.waitFor(() => expect(reporter.isSynchronised).toBe(true))

    const { fragments, invalidFiles } = await readReporterFragments(
      outputDir,
      context.runId,
    )
    expect(invalidFiles).toEqual([])
    expect(fragments).toHaveLength(1)
    expect(fragments[0]?.specs).toEqual(['tests/specs/reporter.spec.ts'])
    expect(fragments[0]?.outcomes).toHaveLength(3)
    expect(
      fragments[0]?.outcomes.map((outcome) => ({
        status: outcome.status,
        attempt: outcome.attempt,
        retried: outcome.retried,
      })),
    ).toEqual([
      { status: 'failed', attempt: 1, retried: true },
      { status: 'passed', attempt: 2, retried: true },
      { status: 'skipped', attempt: 1, retried: false },
    ])
  })

  it('rejects report paths so fragments cannot write outside outputDir', () => {
    expect(normalizeReportFileName(undefined)).toBe('video-report.html')
    expect(normalizeReportFileName('custom.html')).toBe('custom.html')
    expect(() => normalizeReportFileName('../report.html')).toThrow(
      'without directory segments',
    )
    expect(() => normalizeReportFileName('report.json')).toThrow(
      'non-empty .html filename',
    )
    for (const invalidName of [
      '',
      ' report.html',
      'report?.html',
      'nested/report.html',
      'nested\\report.html',
      '..\\report.html',
      'bad\u0000.html',
    ]) {
      expect(() => normalizeReportFileName(invalidName)).toThrow(TypeError)
    }
  })

  it('uses worker retry context and remains idempotent with sparse runner metadata', async () => {
    const outputDir = await createTempDir()
    const context = await createManifestRunContext(outputDir)
    const config: Record<string, unknown> = { specFileRetries: 1 }
    assignManifestRunContext(config, context)
    assignManifestWorkerContext(config, '1-0', { specFileRetryAttempt: 1 })
    const reporter = new WdioPuppeteerVideoReporter({
      outputDir,
      writeStream: { write: () => true },
    })
    const runner = {
      cid: '1-0',
      config,
      specs: [],
      capabilities: {},
      start: new Date('2026-07-18T00:00:00.000Z'),
    } as unknown as RunnerStats
    reporter.onRunnerStart(runner)
    reporter.currentSuites.push({
      type: 'scenario',
      title: 'scenario from suite',
    } as never)
    const sparseTest = {
      uid: 'sparse-test',
      title: '',
      fullTitle: '',
      parent: '',
      state: 'unexpected',
      duration: -10,
      error: { message: '', toString: () => 'fallback error' },
    } as unknown as TestStats
    reporter.onTestFail(sparseTest)
    reporter.onTestPending(sparseTest)
    reporter.onRunnerEnd(runner)
    reporter.onRunnerEnd(runner)
    await vi.waitFor(() => expect(reporter.isSynchronised).toBe(true))

    const { fragments } = await readReporterFragments(outputDir, context.runId)
    expect(fragments[0]?.outcomes).toEqual([
      expect.objectContaining({
        attempt: 2,
        retried: true,
        status: 'unknown',
        spec: 'unknown-spec',
        browser: { name: 'unknown' },
        test: expect.objectContaining({
          name: 'unknown test',
          containerName: 'scenario from suite',
        }),
        durationMs: 0,
      }),
    ])
  })

  it.each(['parentUid', 'suite membership'])(
    'resolves overlapping Cucumber steps by %s',
    async (source) => {
      const outputDir = await createTempDir()
      const context = await createManifestRunContext(outputDir)
      const config = {}
      assignManifestRunContext(config, context)
      assignManifestWorkerContext(config, '0-0', { specFileRetryAttempt: 1 })
      const reporter = new WdioPuppeteerVideoReporter({ outputDir })
      const runner = {
        cid: '0-0',
        config,
        specs: ['parallel.feature'],
        capabilities: { browserName: 'chrome' },
        start: new Date(),
      } as unknown as RunnerStats
      reporter.onRunnerStart(runner)
      const step = {
        uid: 'red-step',
        title: 'open tab',
        state: 'failed',
        duration: 5,
        ...(source === 'parentUid' ? { parentUid: 'red' } : {}),
      } as TestStats
      const red = {
        uid: 'red',
        type: 'scenario',
        title: 'red scenario',
        retries: 0,
        tests: [step],
      }
      const blue = {
        uid: 'blue',
        type: 'scenario',
        title: 'blue scenario',
        retries: 2,
        tests: [],
      }
      for (const suite of [red, blue]) {
        reporter.suites[suite.uid] = suite as never
        reporter.currentSuites.push(suite as never)
      }
      reporter.onTestFail(step)
      reporter.onTestEnd(step)
      red.retries++
      reporter.onTestFail(step)
      reporter.onTestEnd(step)
      reporter.onRunnerEnd(runner)
      await vi.waitFor(() => expect(reporter.isSynchronised).toBe(true))
      const { fragments } = await readReporterFragments(
        outputDir,
        context.runId,
      )
      expect(fragments[0]?.outcomes).toMatchObject([
        { attempt: 2, test: { containerName: 'red scenario' } },
        {
          attempt: 2,
          scenarioRetry: 1,
          test: { containerName: 'red scenario' },
        },
      ])
    },
  )

  it.each(['test', 'spec'] as const)(
    'associates a %s execution once in either completion order',
    async (scope) => {
      const outputDir = await createTempDir()
      const context = await createManifestRunContext(outputDir)
      const config = {}
      assignManifestRunContext(config, context)
      const cid = '0-0'
      const specs = ['example.ts']
      const runner = {
        cid,
        config,
        specs,
        capabilities: { browserName: 'chrome' },
        start: new Date(),
      } as unknown as RunnerStats
      const reporter = new WdioPuppeteerVideoReporter({ outputDir })
      reporter.onRunnerStart(runner)
      const recorder = new ManifestWorkerRecorder({
        context,
        cid,
        framework: 'mocha',
      })
      const skip = (uid: string) =>
        reporter.onTestPending({
          uid,
          title: 'click',
          state: 'pending',
          duration: 0,
        } as TestStats)
      skip('before')
      const first = await recorder.beginEntity({ scope, specPaths: specs })
      const failure = {
        uid: 'real',
        title: 'click',
        state: 'failed',
        duration: 1,
      } as TestStats
      reporter.onTestRetry(failure)
      await recorder.completeCurrent({ decision: 'recorded', result: 'failed' })
      reporter.onTestEnd(failure)
      skip('between')
      const next = await recorder.beginEntity({
        scope,
        specPaths: specs,
        attempt: 2,
      })
      await recorder.completeCurrent({ decision: 'recorded', result: 'passed' })
      reporter.onTestEnd(undefined)
      reporter.onTestEnd({
        ...failure,
        state: 'passed',
        retries: 1,
      } as TestStats)
      skip('after')
      reporter.onRunnerEnd(runner)
      await vi.waitFor(() => expect(reporter.isSynchronised).toBe(true))
      const { fragments } = await readReporterFragments(
        outputDir,
        context.runId,
      )
      expect(
        fragments[0]?.outcomes.map((item) => item.manifestEntryId),
      ).toEqual([null, first, null, next, null])
    },
  )

  it.each(['onSuiteEnd', 'onSuiteRetry'] as const)(
    'keeps a closed recording through every step until %s',
    async (event) => {
      const outputDir = await createTempDir()
      const context = await createManifestRunContext(outputDir)
      const config = {}
      assignManifestRunContext(config, context)
      const cid = '0-0'
      const specs = ['reload.feature']
      const runner = {
        cid,
        config,
        specs,
        capabilities: { browserName: 'chrome' },
        start: new Date(),
      } as unknown as RunnerStats
      const reporter = new WdioPuppeteerVideoReporter({ outputDir })
      reporter.onRunnerStart(runner)
      const recorder = new ManifestWorkerRecorder({
        context,
        cid,
        framework: 'cucumber',
      })
      const id = await recorder.beginEntity({ scope: 'spec', specPaths: specs })
      const scenario = {
        type: 'scenario',
        uid: 'scenario',
        title: 'session reload',
      } as SuiteStats
      reporter.suites[scenario.uid] = scenario
      const step = (uid: string) =>
        ({
          uid,
          parentUid: scenario.uid,
          title: uid,
          state: 'passed',
          duration: 1,
        }) as TestStats & Pick<Test, 'parentUid'>
      reporter.onTestPass(step('before'))
      await recorder.completeCurrent({
        decision: 'recorded',
        result: 'unknown',
      })
      reporter.onTestPass(step('during'))
      reporter.onTestPass(step('after'))
      reporter[event](scenario)
      reporter.onTestSkip({
        uid: 'next',
        title: 'skipped',
        state: 'skipped',
        duration: 0,
      } as TestStats)
      reporter.onRunnerEnd(runner)
      await vi.waitFor(() => expect(reporter.isSynchronised).toBe(true))
      const { fragments } = await readReporterFragments(
        outputDir,
        context.runId,
      )
      expect(
        fragments[0]?.outcomes.map((outcome) => outcome.manifestEntryId),
      ).toEqual([id, id, id, null])
    },
  )

  it('counts a Cucumber scenario retry that only the enclosing suite reports', async () => {
    const outputDir = await createTempDir()
    const context = await createManifestRunContext(outputDir)
    const config: Record<string, unknown> = {}
    assignManifestRunContext(config, context)
    assignManifestWorkerContext(config, '0-0', { specFileRetryAttempt: 0 })
    const reporter = new WdioPuppeteerVideoReporter({
      outputDir,
      writeStream: { write: () => true },
    })
    const runner = {
      cid: '0-0',
      config,
      specs: ['tests/cucumber/features/scenario-retry.feature'],
      capabilities: { browserName: 'chrome' },
      start: new Date('2026-07-18T00:00:00.000Z'),
    } as unknown as RunnerStats
    const scenarioSuite = {
      type: 'scenario',
      title: 'retried scenario',
      retries: 0,
    }
    const step = {
      uid: 'step-1',
      title: 'Then I fail only the first scenario attempt',
      fullTitle: 'Then I fail only the first scenario attempt',
      state: 'failed',
      duration: 5,
      retries: 0,
    } as unknown as TestStats

    reporter.onRunnerStart(runner)
    reporter.currentSuites.push(scenarioSuite as never)
    reporter.onTestFail(step)
    // Cucumber reports the retry on the scenario suite, never on the step.
    scenarioSuite.retries = 1
    reporter.onTestPass({ ...step, state: 'passed' } as unknown as TestStats)
    reporter.onRunnerEnd(runner)
    await vi.waitFor(() => expect(reporter.isSynchronised).toBe(true))

    const { fragments } = await readReporterFragments(outputDir, context.runId)
    expect(
      fragments[0]?.outcomes.map((outcome) => ({
        attempt: outcome.attempt,
        retried: outcome.retried,
        status: outcome.status,
        containerName: outcome.test.containerName,
      })),
    ).toEqual([
      {
        attempt: 1,
        retried: false,
        status: 'failed',
        containerName: 'retried scenario',
      },
      {
        attempt: 2,
        retried: true,
        status: 'passed',
        containerName: 'retried scenario',
      },
    ])
  })

  it('does not classify a first-attempt pass as retried merely because retries are enabled', async () => {
    const outputDir = await createTempDir()
    const context = await createManifestRunContext(outputDir)
    const config: Record<string, unknown> = { specFileRetries: 1 }
    assignManifestRunContext(config, context)
    assignManifestWorkerContext(config, '0-0', { specFileRetryAttempt: 0 })
    const reporter = new WdioPuppeteerVideoReporter({ outputDir })
    const runner = {
      cid: '0-0',
      config,
      specs: [path.resolve('tests/specs/first-attempt.ts')],
      capabilities: { browserName: 'chrome' },
      start: new Date('2026-07-18T00:00:00.000Z'),
    } as unknown as RunnerStats
    reporter.onRunnerStart(runner)
    reporter.onTestPass({
      uid: 'first-attempt-pass',
      title: 'passes immediately',
      state: 'passed',
      duration: 1,
      retries: 0,
    } as unknown as TestStats)
    reporter.onRunnerEnd(runner)
    await vi.waitFor(() => expect(reporter.isSynchronised).toBe(true))

    const { fragments } = await readReporterFragments(outputDir, context.runId)
    expect(fragments[0]?.outcomes[0]).toMatchObject({
      attempt: 1,
      retried: false,
    })
  })
})

describe('static report generation', () => {
  it('does nothing when no reporter fragments exist', async () => {
    const outputDir = await createTempDir()
    await expect(
      generateVideoReportForRun({ outputDir, runId: 'missing-run' }),
    ).resolves.toBeUndefined()
    await expect(
      readReporterFragments(outputDir, 'missing-run'),
    ).resolves.toEqual({ fragments: [], invalidFiles: [] })
  })

  it('aggregates parallel fragments, joins retries, and emits secure relative media links', async () => {
    const outputDir = await createTempDir()
    const runId = 'parallel-run'
    const firstSpec = 'tests/specs/first.spec.ts'
    const secondSpec = 'tests/specs/second.spec.ts'
    const hostileName = '</script><img src=x onerror=alert(1)>'
    await fs.mkdir(path.join(outputDir, 'media'), { recursive: true })
    await fs.writeFile(
      path.join(outputDir, 'media', 'failure clip.webm'),
      'video',
    )
    await fs.writeFile(path.join(outputDir, 'media', 'retry.webm'), 'video')
    const firstOutcomes = [
      createOutcome({
        runId,
        cid: '0-0',
        spec: firstSpec,
        name: hostileName,
        fullName: `suite ${hostileName}`,
        status: 'failed',
        retried: true,
        error: '<script>steal()</script>',
      }),
      createOutcome({
        runId,
        cid: '0-0',
        spec: firstSpec,
        name: hostileName,
        fullName: `suite ${hostileName}`,
        status: 'passed',
        attempt: 2,
        retried: true,
      }),
    ]
    const secondOutcomes = [
      createOutcome({
        runId,
        cid: '0-1',
        spec: secondSpec,
        name: 'skipped without video',
        status: 'skipped',
      }),
    ]
    await Promise.all([
      writeReporterFragment(
        outputDir,
        createFragment(runId, '0-0', [firstSpec], firstOutcomes),
      ),
      writeReporterFragment(
        outputDir,
        createFragment(runId, '0-1', [secondSpec], secondOutcomes),
      ),
    ])
    const manifest = createManifest(runId, [
      createEntry({
        id: 'entry-1',
        runId,
        cid: '0-0',
        spec: firstSpec,
        name: hostileName,
        fullName: `suite ${hostileName}`,
        result: 'failed',
        artifactPath: 'media/failure clip.webm',
      }),
      createEntry({
        id: 'entry-2',
        runId,
        cid: '0-0',
        spec: firstSpec,
        name: hostileName,
        fullName: `suite ${hostileName}`,
        attempt: 2,
        artifactPath: 'media/retry.webm',
      }),
      createEntry({
        id: 'entry-3',
        runId,
        cid: '0-1',
        spec: secondSpec,
        name: 'skipped without video',
        result: 'skipped',
        captureDecision: 'skipped',
      }),
    ])

    const generated = await generateVideoReportForRun({
      outputDir,
      runId,
      manifest,
    })
    expect(generated).toMatchObject({ itemCount: 3, diagnosticCount: 0 })
    const html = await fs.readFile(
      path.join(outputDir, 'video-report.html'),
      'utf8',
    )
    expect(html).toContain('Content-Security-Policy')
    expect(html).toContain("default-src 'none'")
    expect(html).not.toContain("'unsafe-inline'")
    expect(html).toContain('./media/failure%20clip.webm')
    expect(html).toContain('video/webm')
    expect(html).toContain('status-filter')
    expect(html).toContain('spec-filter')
    expect(html).toContain('browser-filter')
    expect(html).toContain('retry-filter')
    expect(html).toContain('&lt;/script&gt;&lt;img')
    expect(html).not.toContain('<img src=x')
    expect(html).not.toMatch(/https?:\/\//u)
    expect(await fs.readdir(path.join(outputDir, 'media'))).toEqual([
      'failure clip.webm',
      'retry.webm',
    ])
    assertOfflineFilterScript(html)
  })

  it('renders byte-identical output for unchanged inputs and keeps corrupt media linkable', async () => {
    const outputDir = await createTempDir()
    const runId = 'deterministic-run'
    const spec = 'tests/specs/deterministic.ts'
    const mediaPath = 'corrupt-but-linkable.webm'
    await fs.writeFile(path.join(outputDir, mediaPath), 'not-valid-media')
    await writeReporterFragment(
      outputDir,
      createFragment(
        runId,
        '0-0',
        [spec],
        [createOutcome({ runId, cid: '0-0', spec, name: 'stable report' })],
      ),
    )
    const manifest = createManifest(runId, [
      createEntry({
        id: 'deterministic-entry',
        runId,
        cid: '0-0',
        spec,
        name: 'stable report',
        artifactPath: mediaPath,
      }),
    ])

    await generateVideoReportForRun({ outputDir, runId, manifest })
    const first = await fs.readFile(
      path.join(outputDir, 'video-report.html'),
      'utf8',
    )
    await generateVideoReportForRun({ outputDir, runId, manifest })
    const second = await fs.readFile(
      path.join(outputDir, 'video-report.html'),
      'utf8',
    )

    expect(second).toBe(first)
    expect(second).toContain('2026-07-18T00:00:02.000Z')
    expect(second).toContain('./corrupt-but-linkable.webm')
    expect(second).not.toContain('missing-media-artifact')
  })

  it('associates one spec-scoped capture with multiple test outcomes', async () => {
    const outputDir = await createTempDir()
    const runId = 'spec-run'
    const spec = 'tests/specs/spec-scope.ts'
    await fs.writeFile(path.join(outputDir, 'spec.webm'), 'video')
    const outcomes = ['first test', 'second test'].map((name) =>
      createOutcome({ runId, cid: '0-0', spec, name }),
    )
    await writeReporterFragment(
      outputDir,
      createFragment(runId, '0-0', [spec], outcomes),
    )
    const manifest = createManifest(runId, [
      createEntry({
        id: 'spec-entry',
        runId,
        cid: '0-0',
        spec,
        scope: 'spec',
        artifactPath: 'spec.webm',
      }),
    ])
    const run = manifest.runs[0]
    const entry = run?.entries[0]
    if (!run || !entry?.capture.segments[0]) {
      throw new TypeError('Expected spec report fixture')
    }
    run.diagnostics = [
      {
        code: 'malformed-final-journal-line',
        journal: 'journal.jsonl',
        line: 4,
      },
    ]
    entry.capture.final = {
      ...entry.capture.segments[0],
      size: 2048,
    }
    const generated = await generateVideoReportForRun({
      outputDir,
      runId,
      manifest,
    })
    expect(generated).toMatchObject({ itemCount: 2, diagnosticCount: 1 })
    const html = await fs.readFile(generated?.path ?? '', 'utf8')
    expect(html).toContain('manifest-diagnostic')
    expect(html).toContain('2.0 KiB')
  })

  it('associates duplicate test identities with distinct manifest entries', async () => {
    const outputDir = await createTempDir()
    const runId = 'duplicate-identity-run'
    const spec = 'tests/specs/duplicate-identity.ts'
    await Promise.all([
      fs.writeFile(path.join(outputDir, 'first.webm'), 'first'),
      fs.writeFile(path.join(outputDir, 'second.webm'), 'second'),
    ])
    const outcomes = ['first-outcome', 'second-outcome'].map((uid) => ({
      ...createOutcome({
        runId,
        cid: '0-0',
        spec,
        name: 'same title',
        fullName: 'suite same title',
      }),
      uid,
    }))
    const manifest = createManifest(runId, [
      createEntry({
        id: 'first-entry',
        runId,
        cid: '0-0',
        spec,
        name: 'same title',
        fullName: 'suite same title',
        artifactPath: 'first.webm',
      }),
      createEntry({
        id: 'second-entry',
        runId,
        cid: '0-0',
        spec,
        name: 'same title',
        fullName: 'suite same title',
        artifactPath: 'second.webm',
      }),
    ])
    const run = manifest.runs[0]
    if (!run) {
      throw new TypeError('Expected duplicate identity report fixture')
    }

    const model = await createReportModel({
      outputDir,
      runId,
      fragments: [createFragment(runId, '0-0', [spec], outcomes)],
      run,
      initialDiagnostics: [],
    })

    expect(
      model.items.map((item) => ({ id: item.id, path: item.media[0]?.path })),
    ).toEqual([
      { id: '0-0-first-outcome-1', path: 'first.webm' },
      { id: '0-0-second-outcome-1', path: 'second.webm' },
    ])
    expect(model.diagnostics).toEqual([])
  })

  it('associates Cucumber step outcomes through their scenario identity', async () => {
    const outputDir = await createTempDir()
    const runId = 'cucumber-run'
    const spec = 'tests/features/video.feature'
    const scenario = 'records a Cucumber scenario'
    await fs.writeFile(path.join(outputDir, 'scenario.webm'), 'video')
    const outcomes = ['Given a page', 'Then it is visible'].map((name) =>
      createOutcome({
        runId,
        cid: '0-0',
        spec,
        name,
        fullName: `0: ${name}`,
        containerName: scenario,
      }),
    )
    await writeReporterFragment(
      outputDir,
      createFragment(runId, '0-0', [spec], outcomes),
    )
    const generated = await generateVideoReportForRun({
      outputDir,
      runId,
      manifest: createManifest(runId, [
        createEntry({
          id: 'scenario-entry',
          runId,
          cid: '0-0',
          spec,
          name: scenario,
          fullName: scenario,
          artifactPath: 'scenario.webm',
        }),
      ]),
    })
    expect(generated).toMatchObject({ itemCount: 2, diagnosticCount: 0 })
    expect(await fs.readFile(generated?.path ?? '', 'utf8')).toContain(scenario)
  })

  it('assigns same-named Cucumber scenarios to distinct manifest entries', async () => {
    const outputDir = await createTempDir()
    const runId = 'cucumber-duplicate-scenario-run'
    const spec = 'tests/features/duplicate-scenario-names.feature'
    const scenario = 'records a same-named scenario'
    await Promise.all([
      fs.writeFile(path.join(outputDir, 'first.webm'), 'first'),
      fs.writeFile(path.join(outputDir, 'second.webm'), 'second'),
    ])
    // Cucumber emits one outcome per step and carries the scenario id in
    // `test.parent`, so both steps of a scenario must share its manifest entry.
    const outcomes = (
      [
        ['0', 'Given a page'],
        ['0', 'Then it is visible'],
        ['1', 'Given a page'],
        ['1', 'Then it is still visible'],
      ] as const
    ).map(([parent, name]) => ({
      ...createOutcome({
        runId,
        cid: '0-0',
        spec,
        name,
        fullName: `${parent}: ${name}`,
        containerName: scenario,
      }),
      uid: `${parent}-${name}`,
      test: {
        name,
        fullName: `${parent}: ${name}`,
        parent,
        containerName: scenario,
      },
    }))
    const manifest = createManifest(runId, [
      createEntry({
        id: 'first-entry',
        runId,
        cid: '0-0',
        spec,
        name: scenario,
        fullName: scenario,
        artifactPath: 'first.webm',
      }),
      createEntry({
        id: 'second-entry',
        runId,
        cid: '0-0',
        spec,
        name: scenario,
        fullName: scenario,
        artifactPath: 'second.webm',
      }),
    ])
    const run = manifest.runs[0]
    if (!run) {
      throw new TypeError('Expected duplicate scenario report fixture')
    }

    const model = await createReportModel({
      outputDir,
      runId,
      fragments: [createFragment(runId, '0-0', [spec], outcomes)],
      run,
      initialDiagnostics: [],
    })

    const associations = model.items
      .map((item) => [item.testName, item.media[0]?.path] as const)
      .sort(
        (left, right) =>
          left[0].localeCompare(right[0]) ||
          String(left[1]).localeCompare(String(right[1])),
      )
    // The shared step name resolves to a different scenario's media each time,
    // and every step of a scenario keeps that scenario's media.
    expect(associations).toEqual([
      ['Given a page', 'first.webm'],
      ['Given a page', 'second.webm'],
      ['Then it is still visible', 'second.webm'],
      ['Then it is visible', 'first.webm'],
    ])
    expect(model.diagnostics).toEqual([])
  })

  it('prefers a Cucumber step container over another matching scenario title', async () => {
    const outputDir = await createTempDir()
    const runId = 'cucumber-title-collision-run'
    const spec = 'tests/features/title-collision.feature'
    await Promise.all([
      fs.writeFile(path.join(outputDir, 'checkout.webm'), 'checkout'),
      fs.writeFile(path.join(outputDir, 'login.webm'), 'login'),
    ])
    const manifest = createManifest(runId, [
      createEntry({
        id: 'checkout-entry',
        runId,
        cid: '0-0',
        spec,
        name: 'Checkout flow',
        fullName: 'Checkout flow',
        artifactPath: 'checkout.webm',
      }),
      createEntry({
        id: 'login-entry',
        runId,
        cid: '0-0',
        spec,
        name: 'Log in',
        fullName: 'Log in',
        artifactPath: 'login.webm',
      }),
    ])
    const run = manifest.runs[0]
    if (!run) {
      throw new TypeError('Expected Cucumber collision report fixture')
    }

    const model = await createReportModel({
      outputDir,
      runId,
      fragments: [
        createFragment(
          runId,
          '0-0',
          [spec],
          [
            createOutcome({
              runId,
              cid: '0-0',
              spec,
              name: 'Log in',
              fullName: '0: Log in',
              containerName: 'Checkout flow',
            }),
          ],
        ),
      ],
      run,
      initialDiagnostics: [],
    })

    expect(model.items[0]?.media[0]?.path).toBe('checkout.webm')
    expect(model.diagnostics).toEqual([
      expect.objectContaining({
        code: 'unmatched-manifest-entry',
        message: expect.stringContaining('login-entry'),
      }),
    ])
  })

  it('reports missing, corrupt, and incomplete input without aborting report creation', async () => {
    const outputDir = await createTempDir()
    const runId = 'diagnostic-run'
    const spec = 'tests/specs/missing.ts'
    await writeReporterFragment(
      outputDir,
      createFragment(
        runId,
        '0-0',
        [spec],
        [createOutcome({ runId, cid: '0-0', spec, name: 'missing media' })],
      ),
    )
    const fragmentDir = getReporterFragmentDirectory(outputDir, runId)
    await fs.writeFile(path.join(fragmentDir, 'corrupt.json'), '{', 'utf8')
    await fs.writeFile(path.join(fragmentDir, 'ignored.txt'), 'ignored', 'utf8')
    await fs.writeFile(
      path.join(fragmentDir, 'unsafe.json'),
      JSON.stringify({
        ...createFragment(runId, '0-0', [spec], []),
        reportFileName: '../unsafe.html',
      }),
      'utf8',
    )

    const missingManifest = await generateVideoReportForRun({
      outputDir,
      runId,
    })
    expect(missingManifest?.diagnosticCount).toBe(3)
    expect(await fs.readFile(missingManifest?.path ?? '', 'utf8')).toContain(
      'missing-manifest',
    )

    await fs.writeFile(path.join(outputDir, 'manifest.json'), '{}', 'utf8')
    const invalidManifest = await generateVideoReportForRun({
      outputDir,
      runId,
    })
    const invalidHtml = await fs.readFile(invalidManifest?.path ?? '', 'utf8')
    expect(invalidHtml).toContain('invalid-manifest')
    // Only a manifest the report could read is linked.
    expect(invalidHtml).not.toContain('href="./manifest.json"')

    await fs.writeFile(path.join(outputDir, 'manifest.json'), '{', 'utf8')
    const corruptManifest = await generateVideoReportForRun({
      outputDir,
      runId,
    })
    expect(await fs.readFile(corruptManifest?.path ?? '', 'utf8')).toContain(
      'invalid-manifest',
    )

    const missingMedia = await generateVideoReportForRun({
      outputDir,
      runId,
      manifest: createManifest(runId, [
        createEntry({
          id: 'missing-entry',
          runId,
          cid: '0-0',
          spec,
          name: 'missing media',
          artifactPath: 'not-there.webm',
        }),
      ]),
    })
    expect(await fs.readFile(missingMedia?.path ?? '', 'utf8')).toContain(
      'missing-media-artifact',
    )

    const missingRun = await generateVideoReportForRun({
      outputDir,
      runId,
      manifest: createManifest('another-run', []),
    })
    expect(await fs.readFile(missingRun?.path ?? '', 'utf8')).toContain(
      'missing-manifest-run',
    )
  })

  it('lets the service launcher generate the report after manifest aggregation', async () => {
    const outputDir = await createTempDir()
    const launcher = new WdioPuppeteerVideoLauncher({ outputDir })
    const workerConfig: Record<string, unknown> = {}
    await launcher.onPrepare()
    await launcher.onWorkerStart(
      '0-0',
      { browserName: 'chrome' },
      [path.resolve('tests/specs/empty.ts')],
      workerConfig,
    )
    const context = readManifestRunContext(workerConfig)
    expect(context).toBeDefined()
    if (!context) {
      throw new TypeError('Expected launcher manifest context')
    }
    await writeReporterFragment(
      outputDir,
      createFragment(context.runId, '0-0', ['tests/specs/empty.ts'], []),
    )
    await launcher.onComplete(0)
    const html = await fs.readFile(
      path.join(outputDir, 'video-report.html'),
      'utf8',
    )
    expect(html).toContain(context.runId)
    expect(html).toContain('No test outcomes were captured')
  })
})

const assertOfflineFilterScript = (html: string): void => {
  const script = /<script>([\s\S]*?)<\/script>/u.exec(html)?.[1]
  expect(script).toBeDefined()
  const listeners = new Map<string, () => void>()
  const createFilter = (id: string) => ({
    value: 'all',
    addEventListener: (_event: string, listener: () => void) => {
      listeners.set(id, listener)
    },
  })
  const filters = new Map([
    ['#status-filter', createFilter('status')],
    ['#spec-filter', createFilter('spec')],
    ['#browser-filter', createFilter('browser')],
    ['#retry-filter', createFilter('retry')],
    ['#search-filter', { ...createFilter('search'), value: '' }],
  ])
  const cards = [
    {
      dataset: {
        status: 'passed',
        spec: 'one.ts',
        browser: 'chrome',
        retried: 'false',
        search: 'opens checkout one.ts chrome',
      },
      hidden: false,
    },
    {
      dataset: {
        status: 'failed',
        spec: 'two.ts',
        browser: 'edge',
        retried: 'true',
        search: 'pays by card two.ts edge expected total',
      },
      hidden: false,
    },
  ]
  const empty = { hidden: true }
  const document = {
    querySelector: (selector: string) =>
      selector === '#empty-filter' ? empty : filters.get(selector),
    querySelectorAll: () => cards,
  }
  vm.runInNewContext(script ?? '', { document })
  const statusFilter = filters.get('#status-filter')
  if (!statusFilter) {
    throw new TypeError('Expected status filter')
  }
  statusFilter.value = 'failed'
  listeners.get('status')?.()
  expect(cards.map((card) => card.hidden)).toEqual([true, false])
  expect(empty.hidden).toBe(true)

  const searchFilter = filters.get('#search-filter')
  if (!searchFilter) {
    throw new TypeError('Expected search filter')
  }
  statusFilter.value = 'all'
  searchFilter.value = '  Checkout '
  listeners.get('search')?.()
  expect(cards.map((card) => card.hidden)).toEqual([false, true])
  searchFilter.value = 'nothing matches'
  listeners.get('search')?.()
  expect(cards.map((card) => card.hidden)).toEqual([true, true])
  expect(empty.hidden).toBe(false)
}

// The service never runs for a browser it cannot record, so in a suite that
// also runs Firefox or Safari those workers have no manifest entries. Their
// outcomes are still reported, as not recorded, without a diagnostic.
describe('mixed-browser suites', () => {
  const runWorker = async (
    outputDir: string,
    cid: string,
    capabilities: Record<string, unknown>,
    isMultiRemote = false,
  ): Promise<void> => {
    const context = await createManifestRunContext(outputDir, 'mixed-run')
    const config: Record<string, unknown> = { framework: 'mocha' }
    assignManifestRunContext(config, context)
    assignManifestWorkerContext(config, cid, { specFileRetryAttempt: 0 })
    const reporter = new WdioPuppeteerVideoReporter({ outputDir })
    const runner = {
      cid,
      config,
      specs: [path.resolve('tests/specs/mixed.spec.ts')],
      capabilities,
      isMultiRemote,
      start: new Date('2026-11-20T00:00:00.000Z'),
    } as unknown as RunnerStats
    reporter.onRunnerStart(runner)
    reporter.onTestPass({
      uid: `${cid}-works`,
      title: 'works',
      fullTitle: 'suite works',
      state: 'passed',
      duration: 5,
    } as unknown as TestStats)
    reporter.onRunnerEnd(runner)
    await vi.waitFor(() => expect(reporter.isSynchronised).toBe(true))
  }

  it('keeps the browser identity and eligibility from W3C alwaysMatch', async () => {
    const outputDir = await createTempDir()
    await runWorker(outputDir, '0-1', {
      alwaysMatch: { browserName: 'chrome', browserVersion: '159' },
      firstMatch: [{}],
    })
    const { fragments } = await readReporterFragments(outputDir, 'mixed-run')
    expect(fragments[0]?.browser).toEqual({ name: 'chrome', version: '159' })
    expect(fragments[0]?.notRecordedReason).toBeUndefined()
  })

  it.each([
    {
      name: 'Firefox',
      capabilities: { browserName: 'firefox', browserVersion: '140.0' },
      multiRemote: false,
      reason: 'video recording is only supported on Chromium-based browsers',
    },
    {
      name: 'Safari',
      capabilities: { browserName: 'safari' },
      multiRemote: false,
      reason: 'video recording is only supported on Chromium-based browsers',
    },
    {
      name: 'multiremote',
      capabilities: {
        one: { browserName: 'chrome', sessionId: 'a' },
        two: { browserName: 'chrome', sessionId: 'b' },
      },
      multiRemote: true,
      reason:
        'multiremote sessions are not supported; configure recording for a single-browser WDIO worker',
    },
  ])(
    'reports a $name worker as not recorded',
    async ({ capabilities, multiRemote, reason }) => {
      const outputDir = await createTempDir()
      await runWorker(outputDir, '0-1', capabilities, multiRemote)

      const { fragments } = await readReporterFragments(outputDir, 'mixed-run')
      expect(fragments[0]?.notRecordedReason).toBe(reason)
      const model = await createReportModel({
        outputDir,
        runId: 'mixed-run',
        fragments,
        run: {
          id: 'mixed-run',
          startedAt: '2026-11-20T00:00:00.000Z',
          completedAt: '2026-11-20T00:00:02.000Z',
          exitCode: 0,
          tools: {
            service: '2.0.0',
            node: process.version,
            webdriverio: '10.1.0',
            puppeteer: '25.16.0',
          },
          entries: [],
          diagnostics: [],
        },
        initialDiagnostics: [],
      })

      expect(model.diagnostics).toEqual([])
      expect(model.items).toEqual([
        expect.objectContaining({
          captureDecision: 'skipped',
          captureReason: reason,
          media: [],
          testName: 'works',
        }),
      ])
    },
  )

  it('still reports a Chromium outcome that has no manifest capture', async () => {
    const outputDir = await createTempDir()
    await runWorker(outputDir, '0-0', {
      browserName: 'chrome',
      browserVersion: '140.0',
      'goog:chromeOptions': {},
    })

    const { fragments } = await readReporterFragments(outputDir, 'mixed-run')
    expect(fragments[0]?.notRecordedReason).toBeUndefined()
    const model = await createReportModel({
      outputDir,
      runId: 'mixed-run',
      fragments,
      run: {
        id: 'mixed-run',
        startedAt: '2026-11-20T00:00:00.000Z',
        completedAt: '2026-11-20T00:00:02.000Z',
        exitCode: 0,
        tools: {
          service: '2.0.0',
          node: process.version,
          webdriverio: '10.1.0',
          puppeteer: '25.16.0',
        },
        entries: [],
        diagnostics: [],
      },
      initialDiagnostics: [],
    })

    expect(model.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      'unmatched-test-outcome',
    ])
  })

  it('reads a fragment from before the field as recorded', async () => {
    const outputDir = await createTempDir()
    await writeReporterFragment(outputDir, {
      ...createFragment('mixed-run', '0-0', ['tests/specs/mixed.spec.ts'], []),
    })
    await fs.writeFile(
      path.join(
        outputDir,
        '.wdio-video-report',
        'mixed-run',
        'fragments',
        'bad.json',
      ),
      JSON.stringify({
        ...createFragment(
          'mixed-run',
          '0-1',
          ['tests/specs/mixed.spec.ts'],
          [],
        ),
        notRecordedReason: 7,
      }),
    )

    const { fragments, invalidFiles } = await readReporterFragments(
      outputDir,
      'mixed-run',
    )
    expect(fragments).toHaveLength(1)
    expect(fragments[0]?.notRecordedReason).toBeUndefined()
    expect(invalidFiles).toEqual(['bad.json'])
  })
})

// The cleanup deletes recursively, so it must stay inside the reporter's own
// work directory: never a parent of it, and never through a link or junction.
describe("removing a run's reporter fragments", () => {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  const exists = (filePath: string): Promise<boolean> =>
    fs.stat(filePath).then(
      () => true,
      () => false,
    )

  it.each(['..', '.', '../outside', 'run/nested', ''])(
    'refuses the unsafe run ID %j and touches nothing',
    async (runId) => {
      const outputDir = await createTempDir()
      await fs.writeFile(path.join(outputDir, 'keep-me.webm'), 'video')

      await expect(removeReporterFragments(outputDir, runId)).rejects.toThrow(
        TypeError,
      )
      expect(await exists(path.join(outputDir, 'keep-me.webm'))).toBe(true)
    },
  )

  it('never resolves a fragment directory outside the work directory', () => {
    const outputDir = path.resolve('videos')
    const workDirectory = path.join(outputDir, '.wdio-video-report')
    for (const runId of ['..', '.', '...']) {
      expect(
        path.dirname(
          path.dirname(getReporterFragmentDirectory(outputDir, runId)),
        ),
      ).toBe(workDirectory)
    }
  })

  it('reads, publishes and removes through a configured link but refuses a replaced pinned root', async () => {
    const target = await createTempDir()
    const outputDir = path.join(await createTempDir(), 'videos')
    await fs.symlink(target, outputDir, linkType)
    const runId = 'linked-run'
    const fragment = createFragment(runId, '0-0', [], [])
    await writeReporterFragment(outputDir, fragment)
    await expect(
      readReporterFragments(outputDir, runId),
    ).resolves.toMatchObject({ fragments: [fragment] })
    await expect(
      generateVideoReportForRun({ outputDir, runId, rootKind: 'plain' }),
    ).rejects.toThrow('not a plain directory')
    await expect(
      removeReporterFragments(outputDir, runId, 'plain'),
    ).rejects.toThrow('not a plain directory')
    expect(await fs.readdir(target)).toEqual(['.wdio-video-report'])
    await expect(
      generateVideoReportForRun({ outputDir, runId }),
    ).resolves.toBeDefined()
    await removeReporterFragments(outputDir, runId)
    expect(await fs.readdir(target)).toEqual(['video-report.html'])
  })

  it('refuses a linked work directory and leaves its target alone', async () => {
    const root = await createTempDir()
    const outputDir = path.join(root, 'videos')
    const victim = path.join(root, 'victim', 'run-123')
    await fs.mkdir(outputDir, { recursive: true })
    await fs.mkdir(victim, { recursive: true })
    await fs.writeFile(path.join(victim, 'important.txt'), 'keep')
    await fs.symlink(
      path.join(root, 'victim'),
      path.join(outputDir, '.wdio-video-report'),
      linkType,
    )

    await expect(removeReporterFragments(outputDir, 'run-123')).rejects.toThrow(
      'not a plain directory',
    )
    await expect(readReporterFragments(outputDir, 'run-123')).rejects.toThrow(
      'not a plain directory',
    )
    await expect(
      writeReporterFragment(
        outputDir,
        createFragment('run-123', '0-0', [], []),
      ),
    ).rejects.toThrow('not a plain directory')
    expect(await fs.readdir(victim)).toEqual(['important.txt'])
    expect(await exists(path.join(victim, 'important.txt'))).toBe(true)
  })

  it('rejects a fragment replaced between inspection and open', async () => {
    const outputDir = await createTempDir()
    const directory = getReporterFragmentDirectory(outputDir, 'run-123')
    await fs.mkdir(directory, { recursive: true })
    const file = path.join(directory, 'worker.json')
    await fs.writeFile(file, '{}')
    const open = fs.open.bind(fs)
    const swap = vi
      .spyOn(fs, 'open')
      .mockImplementationOnce(async (...args) => {
        await fs.rename(file, `${file}.old`)
        await fs.writeFile(file, '{}')
        return open(...args)
      })
    try {
      await expect(
        readReporterFragments(outputDir, 'run-123'),
      ).rejects.toMatchObject({ code: 'EAGAIN' })
    } finally {
      swap.mockRestore()
    }
  })

  it('does not read a fragment through a link', async () => {
    const outputDir = await createTempDir()
    const directory = getReporterFragmentDirectory(outputDir, 'run-123')
    const outside = path.join(outputDir, 'outside')
    await fs.mkdir(directory, { recursive: true })
    await fs.mkdir(outside)
    await fs.symlink(outside, path.join(directory, 'link.json'), linkType)
    const open = vi.spyOn(fs, 'open')
    try {
      await expect(readReporterFragments(outputDir, 'run-123')).rejects.toThrow(
        'plain file',
      )
      expect(open).not.toHaveBeenCalled()
    } finally {
      open.mockRestore()
    }
  })

  it('refuses a linked run directory and leaves its target alone', async () => {
    const root = await createTempDir()
    const outputDir = path.join(root, 'videos')
    const victim = path.join(root, 'victim')
    await fs.mkdir(path.join(outputDir, '.wdio-video-report'), {
      recursive: true,
    })
    await fs.mkdir(victim, { recursive: true })
    await fs.writeFile(path.join(victim, 'important.txt'), 'keep')
    await fs.symlink(
      victim,
      path.join(outputDir, '.wdio-video-report', 'run-123'),
      linkType,
    )

    await expect(removeReporterFragments(outputDir, 'run-123')).rejects.toThrow(
      'not a plain directory',
    )
    expect(await exists(path.join(victim, 'important.txt'))).toBe(true)
  })

  it('removes a run with fragments and an empty work directory', async () => {
    const outputDir = await createTempDir()
    await writeReporterFragment(outputDir, {
      ...createFragment('run-123', '0-0', ['tests/specs/a.ts'], []),
    })

    await removeReporterFragments(outputDir, 'run-123')

    expect(await exists(path.join(outputDir, '.wdio-video-report'))).toBe(false)
  })

  it('does nothing when the run left no fragments', async () => {
    const outputDir = await createTempDir()

    await expect(
      removeReporterFragments(outputDir, 'run-123'),
    ).resolves.toBeUndefined()
  })
})
