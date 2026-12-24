import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { RunnerStats, SuiteStats, TestStats } from '@wdio/reporter'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ManifestEntryV1, VideoManifestV1 } from '../../src/manifest.js'
import {
  getReporterFragmentDirectory,
  writeReporterFragment,
} from '../../src/reporter/fragments.js'
import { generateVideoReportForRun } from '../../src/reporter/report-generator.js'
import type { ReporterFragmentV1 } from '../../src/reporter/types.js'
import WdioPuppeteerVideoReporter from '../../src/reporter.js'
import {
  aggregateManifestRun,
  assignManifestRunContext,
  assignManifestWorkerContext,
  createManifestRunContext,
  ManifestWorkerRecorder,
} from '../../src/service/manifest-runtime.js'

const runId = 'report-integration'
const timestamp = '2026-09-22T00:00:00.000Z'
let outputDir: string

const entry = (suite: string): ManifestEntryV1 => ({
  id: suite,
  runId,
  cid: '0-0',
  sessionHash: 'session',
  browser: { name: 'chrome', protocol: 'bidi+cdp' },
  framework: 'mocha',
  spec: 'report.ts',
  scope: 'test',
  attempt: 1,
  result: 'passed',
  test: { name: 'same title', fullName: `${suite} same title` },
  capture: {
    decision: 'recorded',
    segments: [{ path: `${suite}.webm`, mimeType: 'video/webm', size: 1 }],
  },
  processing: { timing: 'after-test', outcome: 'not-required' },
  timings: { startedAt: timestamp, completedAt: timestamp, durationMs: 0 },
})

const fragment = (): ReporterFragmentV1 => ({
  schemaVersion: 1,
  runId,
  cid: '0-0',
  specs: ['report.ts'],
  browser: { name: 'chrome' },
  reportFileName: 'video-report.html',
  startedAt: timestamp,
  completedAt: timestamp,
  outcomes: ['B', 'A'].map((suite) => ({
    uid: suite,
    runId,
    cid: '0-0',
    spec: 'report.ts',
    browser: { name: 'chrome' },
    test: { name: 'same title', fullName: `${suite} same title` },
    attempt: 1,
    retried: false,
    status: 'passed',
    durationMs: 0,
  })),
})

beforeEach(async () => {
  outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'report-integration-'))
  const manifest: VideoManifestV1 = {
    schemaVersion: 1,
    generatedAt: timestamp,
    runs: [
      {
        id: runId,
        startedAt: timestamp,
        completedAt: timestamp,
        exitCode: 0,
        tools: {
          service: '1.0.0-rc.5',
          node: 'v24.0.0',
          webdriverio: '9.29.1',
          puppeteer: '24.11.2',
        },
        entries: [entry('A'), entry('B')],
      },
    ],
  }
  await fs.writeFile(
    path.join(outputDir, 'manifest.json'),
    JSON.stringify(manifest),
  )
  // Media decoding is covered by the browser suite; this boundary checks
  // persisted identities, filesystem availability and generated HTML links.
  await fs.writeFile(path.join(outputDir, 'A.webm'), 'A')
  await fs.writeFile(path.join(outputDir, 'B.webm'), 'B')
})

afterEach(async () => {
  vi.restoreAllMocks()
  await fs.rm(outputDir, { recursive: true, force: true })
})

describe('report generation from persisted artifacts', () => {
  const startWorker = async (
    specFileRetryAttempt: number,
    specs = ['report.ts'],
  ) => {
    const context = await createManifestRunContext(outputDir)
    const config = {}
    const cid = '0-0'
    assignManifestRunContext(config, context)
    assignManifestWorkerContext(config, cid, { specFileRetryAttempt })
    const reporter = new WdioPuppeteerVideoReporter({ outputDir })
    const runner = {
      cid,
      config,
      specs,
      capabilities: { browserName: 'chrome' },
      start: new Date(),
    } as unknown as RunnerStats
    reporter.onRunnerStart(runner)
    const recorder = new ManifestWorkerRecorder({
      context,
      cid,
      framework: 'mocha',
    })
    const finish = async (itemCount = 2) => {
      reporter.onRunnerEnd(runner)
      await vi.waitFor(() => expect(reporter.isSynchronised).toBe(true))
      await recorder.flush()
      await aggregateManifestRun(context, 1)
      const result = await generateVideoReportForRun({
        outputDir,
        runId: context.runId,
      })
      expect(result).toMatchObject({ itemCount, diagnosticCount: 0 })
      return readCards()
    }
    return { runner, recorder, reporter, finish }
  }

  it('keeps a result arriving after session teardown on the recording that just ended', async () => {
    const { runner, recorder, reporter, finish } = await startWorker(0)
    for (const title of ['A', 'B']) {
      recorder.configureSession({ sessionId: title, protocol: 'bidi+cdp' })
      const entryId = await recorder.beginEntity({
        scope: 'spec',
        specPaths: runner.specs,
      })
      await recorder.completeCurrent({
        decision: 'recorded',
        result: 'unknown',
        paths: [path.join(outputDir, `${title}.webm`)],
      })
      await recorder.recordResult('failed', entryId)
      reporter.onTestFail({
        title,
        uid: title,
        state: 'failed',
        duration: 20,
      } as TestStats)
    }
    const cards = await finish()
    for (const title of ['A', 'B']) {
      expect(
        cards.find((card) => card.includes(`<h2>${title}</h2>`)),
      ).toContain(`src="./${title}.webm"`)
    }
  })

  it('keeps a shared recording when the reported path differs only in case', async () => {
    const { reporter, recorder, runner, finish } = await startWorker(0, [
      'Tests/Report.ts',
    ])
    await recorder.beginEntity({ scope: 'spec', specPaths: runner.specs })
    reporter.currentSpec = 'tests/report.ts'
    reporter.onTestPass({
      title: 'checkout',
      uid: 'checkout',
      state: 'passed',
      duration: 10,
    } as TestStats)
    await recorder.completeCurrent({
      decision: 'recorded',
      result: 'passed',
      paths: [path.join(outputDir, 'A.webm')],
    })
    const [card] = await finish(1)
    expect(card).toContain('data-spec="tests/report.ts"')
    expect(card).toContain('src="./A.webm"')
  })

  it.each(['test', 'suite'])(
    'shares a grouped recording with the file label from each %s',
    async (source) => {
      const specs = ['one.ts', 'two.ts']
      const { reporter, recorder, finish } = await startWorker(0, specs)
      reporter.currentSpec = 'one.ts'
      for (const file of specs) {
        reporter.currentSuites.push({
          file: source === 'suite' ? file : 'one.ts',
          type: 'suite',
        } as SuiteStats)
        await recorder.beginEntity({
          scope: 'spec',
          specPaths: specs,
          test: { file },
        })
        reporter.onTestPass({
          title: file,
          uid: file,
          ...(source === 'test' ? { file } : {}),
          state: 'passed',
          duration: 10,
        } as TestStats)
        await recorder.recordResult('passed')
        reporter.currentSuites.pop()
      }
      await recorder.completeCurrent({
        decision: 'recorded',
        result: 'passed',
        paths: [path.join(outputDir, 'A.webm')],
      })
      const cards = await finish()
      for (const file of specs) {
        expect(
          cards.find((card) => card.includes(`data-spec="${file}"`)),
        ).toContain('src="./A.webm"')
      }
    },
  )

  it.each([true, false])(
    'excludes hook-only outcomes after reload even with no later recording (report first: %s)',
    async (reportFirst) => {
      const { reporter, recorder, runner, finish } = await startWorker(0)
      const entryId = await recorder.beginEntity({
        scope: 'spec',
        specPaths: runner.specs,
      })
      await recorder.completeCurrent({
        decision: 'recorded',
        result: 'unknown',
        paths: [path.join(outputDir, 'A.webm')],
      })
      const failure = {
        title: 'reload',
        uid: 'reload',
        state: 'failed',
        duration: 10,
      } as TestStats
      if (!reportFirst) {
        await recorder.recordResult('failed', entryId)
      }
      reporter.onTestFail(failure)
      reporter.onTestEnd(failure)
      if (reportFirst) {
        await recorder.recordResult('failed', entryId)
      }
      reporter.onTestSkip({
        title: 'skip',
        uid: 'skip',
        state: 'skipped',
        duration: 0,
      } as TestStats)
      reporter.onTestFail({
        title: 'setup',
        uid: 'setup',
        state: 'failed',
        duration: 1,
      } as TestStats)
      const cards = await finish(3)
      expect(cards.filter((card) => card.includes('<source'))).toHaveLength(1)
      expect(cards.find((card) => card.includes('<h2>reload</h2>'))).toContain(
        'src="./A.webm"',
      )
    },
  )

  it('matches both failed executions when Mocha retries inside a retried spec worker', async () => {
    const { runner, recorder, reporter, finish } = await startWorker(1)
    const test = { title: 'checkout', fullTitle: 'suite checkout' }
    for (const [retries, label] of ['A', 'B'].entries()) {
      await recorder.beginEntity({
        scope: 'test',
        specPaths: runner.specs,
        test,
        attempt: 2,
      })
      await recorder.completeCurrent({
        decision: 'recorded',
        result: 'failed',
        paths: [path.join(outputDir, `${label}.webm`)],
      })
      const stats = {
        ...test,
        uid: 'checkout',
        retries,
        state: 'failed',
        duration: 20,
        errors: [new Error(`failure ${label}`)],
      } as unknown as TestStats
      if (retries === 0) {
        reporter.onTestRetry(stats)
      } else {
        reporter.onTestFail(stats)
      }
      reporter.onTestEnd(stats)
    }
    const cards = await finish()
    for (const label of ['A', 'B']) {
      expect(cards.find((card) => card.includes(`failure ${label}`))).toContain(
        `src="./${label}.webm"`,
      )
    }
  })

  it('shows ambiguous outcomes without video and keeps unassociated recordings visible', async () => {
    const value = fragment()
    value.outcomes = value.outcomes.slice(0, 1).map((outcome) => ({
      ...outcome,
      test: { name: 'same title' },
    }))
    await writeReporterFragment(outputDir, value)
    const result = await generateVideoReportForRun({ outputDir, runId })
    expect(result).toMatchObject({ itemCount: 3, diagnosticCount: 3 })
    const html = await fs.readFile(
      path.join(outputDir, 'video-report.html'),
      'utf8',
    )
    expect(html).toContain('ambiguous-test-outcome')
    const cards = [...html.matchAll(/<article\b[\s\S]*?<\/article>/gu)].map(
      (match) => match[0],
    )
    const unmatched = cards.filter((card) => card.includes('no manifest match'))
    expect(unmatched).toHaveLength(1)
    expect(unmatched[0]).not.toContain('<source')
    expect(html).toContain('src="./A.webm"')
    expect(html).toContain('src="./B.webm"')
  })

  it('joins reversed duplicate titles correctly and produces identical HTML on replay', async () => {
    const source = await writeReporterFragment(outputDir, fragment())
    const result = await generateVideoReportForRun({ outputDir, runId })
    expect(result).toMatchObject({ itemCount: 2, diagnosticCount: 0 })
    const reportPath = path.join(outputDir, 'video-report.html')
    const html = await fs.readFile(reportPath, 'utf8')
    const cards = [...html.matchAll(/<article\b[\s\S]*?<\/article>/gu)].map(
      (match) => match[0],
    )
    expect(cards).toHaveLength(2)
    for (const suite of ['A', 'B']) {
      const card = cards.find((value) => value.includes(`${suite} same title`))
      expect(card).toContain(`src="./${suite}.webm"`)
      expect(card).not.toContain(`src="./${suite === 'A' ? 'B' : 'A'}.webm"`)
    }
    await generateVideoReportForRun({ outputDir, runId })
    expect(await fs.readFile(reportPath, 'utf8')).toBe(html)
    expect(JSON.parse(await fs.readFile(source, 'utf8'))).toEqual(fragment())
  })

  // Replaces the seeded captures with "ADMIN" and "Admin", whose titles differ
  // only in case, recorded to media named "upper" and "title".
  const seedCaseDistinctCaptures = async (
    test: (title: string) => NonNullable<ManifestEntryV1['test']>,
  ): Promise<void> => {
    const manifestPath = path.join(outputDir, 'manifest.json')
    const manifest = JSON.parse(
      await fs.readFile(manifestPath, 'utf8'),
    ) as VideoManifestV1
    const run = manifest.runs[0]
    if (!run) {
      throw new Error('Expected the seeded run')
    }
    // Media names that differ by more than case, for case-insensitive disks.
    const media = { ADMIN: 'upper', Admin: 'title' } as const
    run.entries = (['ADMIN', 'Admin'] as const).map((title) => ({
      ...entry(title),
      test: test(title),
      capture: {
        decision: 'recorded',
        segments: [
          { path: `${media[title]}.webm`, mimeType: 'video/webm', size: 1 },
        ],
      },
    }))
    await fs.writeFile(manifestPath, JSON.stringify(manifest))
    await fs.writeFile(path.join(outputDir, 'upper.webm'), 'upper')
    await fs.writeFile(path.join(outputDir, 'title.webm'), 'title')
  }

  const readCards = async (): Promise<string[]> => {
    const html = await fs.readFile(
      path.join(outputDir, 'video-report.html'),
      'utf8',
    )
    return [...html.matchAll(/<article\b[\s\S]*?<\/article>/gu)].map(
      (match) => match[0],
    )
  }

  it('links each case-distinct full title to its own video', async () => {
    // Suites "ADMIN" and "Admin" differ only in case; the reporter lists them
    // in the opposite order to their captures.
    await seedCaseDistinctCaptures((suite) => ({
      name: 'same title',
      fullName: `${suite} same title`,
    }))
    const value = fragment()
    value.outcomes = ['Admin', 'ADMIN'].map((suite, index) => ({
      ...(value.outcomes[index] as ReporterFragmentV1['outcomes'][number]),
      uid: suite,
      test: { name: 'same title', fullName: `${suite} same title` },
    }))
    await writeReporterFragment(outputDir, value)

    const result = await generateVideoReportForRun({ outputDir, runId })

    expect(result).toMatchObject({ itemCount: 2, diagnosticCount: 0 })
    const cards = await readCards()
    for (const [suite, own, other] of [
      ['ADMIN', 'upper', 'title'],
      ['Admin', 'title', 'upper'],
    ] as const) {
      const card = cards.find((value) => value.includes(`${suite} same title`))
      expect(card).toContain(`src="./${own}.webm"`)
      expect(card).not.toContain(`src="./${other}.webm"`)
    }
  })

  it('diagnoses an extra top-level outcome instead of giving it the other spelling video', async () => {
    // Top-level tests are recorded with the title as both names. Two "ADMIN"
    // outcomes meet one "ADMIN" and one "Admin" capture.
    await seedCaseDistinctCaptures((title) => ({
      name: title,
      fullName: title,
    }))
    const value = fragment()
    value.outcomes = ['first', 'second'].map((uid, index) => ({
      ...(value.outcomes[index] as ReporterFragmentV1['outcomes'][number]),
      uid,
      test: { name: 'ADMIN', fullName: 'ADMIN' },
    }))
    await writeReporterFragment(outputDir, value)

    const result = await generateVideoReportForRun({ outputDir, runId })

    // Both outcomes, plus the "Admin" capture on a card of its own; the extra
    // outcome and the unclaimed capture are each diagnosed.
    expect(result).toMatchObject({ itemCount: 3, diagnosticCount: 2 })
    const cards = await readCards()
    const outcomeCards = cards.filter((card) => card.includes('<h2>ADMIN</h2>'))
    expect(outcomeCards).toHaveLength(2)
    expect(
      outcomeCards.filter((card) => card.includes('src="./upper.webm"')),
    ).toHaveLength(1)
    const unmatched = outcomeCards.filter((card) =>
      card.includes('no manifest match'),
    )
    expect(unmatched).toHaveLength(1)
    expect(unmatched[0]).not.toContain('<source')
    // The "Admin" video stays visible, only on its own unassociated card.
    const titleCards = cards.filter((card) =>
      card.includes('src="./title.webm"'),
    )
    expect(titleCards).toHaveLength(1)
    expect(titleCards[0]).toContain('<h2>Admin</h2>')
  })

  it('links same-titled tests in case-distinct spec files to their own videos', async () => {
    // Different files on a case-sensitive filesystem, run by one worker; the
    // reporter lists them in the opposite order to their captures.
    const specs = { upper: 'tests/ADMIN.ts', lower: 'tests/admin.ts' } as const
    const manifestPath = path.join(outputDir, 'manifest.json')
    const manifest = JSON.parse(
      await fs.readFile(manifestPath, 'utf8'),
    ) as VideoManifestV1
    const run = manifest.runs[0]
    if (!run) {
      throw new Error('Expected the seeded run')
    }
    run.entries = (['upper', 'lower'] as const).map((name) => ({
      ...entry('suite'),
      id: name,
      spec: specs[name],
      capture: {
        decision: 'recorded',
        segments: [{ path: `${name}.webm`, mimeType: 'video/webm', size: 1 }],
      },
    }))
    await fs.writeFile(manifestPath, JSON.stringify(manifest))
    await fs.writeFile(path.join(outputDir, 'upper.webm'), 'upper')
    await fs.writeFile(path.join(outputDir, 'lower.webm'), 'lower')
    const value = fragment()
    value.specs = [specs.upper, specs.lower]
    value.outcomes = (['lower', 'upper'] as const).map((name, index) => ({
      ...(value.outcomes[index] as ReporterFragmentV1['outcomes'][number]),
      uid: name,
      spec: specs[name],
      test: { name: 'same title', fullName: 'suite same title' },
    }))
    await writeReporterFragment(outputDir, value)

    const result = await generateVideoReportForRun({ outputDir, runId })

    expect(result).toMatchObject({ itemCount: 2, diagnosticCount: 0 })
    const cards = await readCards()
    for (const [own, other] of [
      ['upper', 'lower'],
      ['lower', 'upper'],
    ] as const) {
      const card = cards.find((value) =>
        value.includes(`data-spec="${specs[own]}"`),
      )
      expect(card).toContain(`src="./${own}.webm"`)
      expect(card).not.toContain(`src="./${other}.webm"`)
    }
  })

  it('retries a temporary read error without losing outcomes or eagerly loading shared media', async () => {
    const value = fragment()
    const outcome = value.outcomes[0]
    if (!outcome) {
      throw new Error('Expected the seeded outcome')
    }
    value.outcomes = Array.from({ length: 21 }, (_, index) => ({
      ...outcome,
      uid: String(index),
      specEntryId: 'A',
    }))
    const source = await writeReporterFragment(outputDir, value)
    const manifest = JSON.parse(
      await fs.readFile(path.join(outputDir, 'manifest.json'), 'utf8'),
    ) as VideoManifestV1
    const { test: _test, ...capture } = entry('A')
    const run = manifest.runs[0]
    if (!run) {
      throw new Error('Expected the seeded run')
    }
    run.entries = [{ ...capture, scope: 'spec' }]
    const reportPath = path.join(outputDir, 'video-report.html')
    await fs.writeFile(reportPath, 'previous report')
    const denied = Object.assign(new Error('locked'), { code: 'EACCES' })
    const open = vi.spyOn(fs, 'open').mockRejectedValueOnce(denied)
    await expect(
      generateVideoReportForRun({ outputDir, runId, manifest }),
    ).rejects.toBe(denied)
    // The reader resolves the output root, including Windows short temp paths.
    expect(open.mock.calls[0]?.[0]).toBe(await fs.realpath(source))
    expect(await fs.readFile(reportPath, 'utf8')).toBe('previous report')
    expect(JSON.parse(await fs.readFile(source, 'utf8'))).toEqual(value)
    const result = await generateVideoReportForRun({
      outputDir,
      runId,
      manifest,
    })
    expect(result).toMatchObject({ itemCount: 21, diagnosticCount: 0 })
    const html = await fs.readFile(reportPath, 'utf8')
    expect(html.match(/preload="none"/gu)).toHaveLength(21)
    expect(html).toContain('videos: 1 (1 B)')
  })

  it('removes temporary report files after a real rename failure and preserves source fragments', async () => {
    const source = await writeReporterFragment(outputDir, fragment())
    const reportPath = path.join(outputDir, 'video-report.html')
    await fs.mkdir(reportPath)
    await fs.writeFile(path.join(reportPath, 'existing'), 'keep')
    await expect(
      generateVideoReportForRun({ outputDir, runId }),
    ).rejects.toThrow()
    expect(
      (await fs.readdir(outputDir)).filter((name) => name.endsWith('.tmp')),
    ).toEqual([])
    expect(await fs.readFile(path.join(reportPath, 'existing'), 'utf8')).toBe(
      'keep',
    )
    expect(JSON.parse(await fs.readFile(source, 'utf8'))).toEqual(fragment())
  })

  it('removes failed fragment publications without damaging recoverable fragments', async () => {
    const source = await writeReporterFragment(outputDir, fragment())
    vi.spyOn(fs, 'rename').mockRejectedValue(new Error('publication denied'))
    await expect(writeReporterFragment(outputDir, fragment())).rejects.toThrow(
      'publication denied',
    )
    expect(
      await fs.readdir(getReporterFragmentDirectory(outputDir, runId)),
    ).toEqual([path.basename(source)])
    expect(JSON.parse(await fs.readFile(source, 'utf8'))).toEqual(fragment())
  })
})
