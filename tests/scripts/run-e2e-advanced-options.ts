import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { isVideoManifest } from '../../src/manifest.js'
import { readFfmpegVersion } from '../../src/service/ffmpeg.js'
import { resolveTimestampPassthroughArgs } from '../../src/service/post-process.js'
import { assertAllureVideoAttachments } from '../utils/allure-assertions.js'
import {
  assertSpoolDirectoryRemoved,
  captureEncodingSuffix,
} from '../utils/capture-encoding.js'
import { assertManifestMediaDimensions } from '../utils/manifest-media-assertions.js'
import { decodeColorTimeline } from '../utils/media-timeline.js'
import { assertOfflineReportInBrowser } from '../utils/offline-report-browser.js'
import {
  dominantColor,
  segmentPartNumber,
  terminalColor,
} from '../utils/segment-colors.js'
import {
  findTabProvenanceProblems,
  readEntryTabs,
  type TabStep,
  toTabSteps,
} from '../utils/tab-provenance.js'
import { assertStaticVideoReport } from '../utils/video-artifact-assertions.js'
import { waitForChildProcess } from './child-process.js'
import { type E2eEnvironment, startE2eEnvironment } from './e2e-environment.js'

type AdvancedMode =
  | 'retry'
  | 'spec-file-retry'
  | 'spec-level'
  | 'no-segment'
  | 'test-full-style'
  | 'session-style'
  | 'session-full-style'
  | 'deferred-merge'
  | 'include-spec'
  | 'exclude-spec'
  | 'include-tag'
  | 'exclude-tag'
  | 'retention'
  | 'global-concurrency'
  | 'ffmpeg-failure'
  | 'failure-burst'
  | 'tail-frame'
  | 'session-reload'
  | 'session-reload-spec'

// Each test moves tab twice: part 1 on the first tab, part 2 on the second,
// part 3 back on the first once the test closes the second.
const RETAINED_TAB_STEPS = JSON.stringify([
  [1, 'start'],
  [2, 'switch-to-window'],
  [1, 'tab-closed'],
])

const assertRetentionEntries = async (resultsDir: string): Promise<void> => {
  const manifestValue: unknown = JSON.parse(
    await readFile(path.join(resultsDir, 'manifest.json'), 'utf8'),
  )
  if (!isVideoManifest(manifestValue)) {
    throw new TypeError(
      '[e2e:advanced] retention mode produced an invalid manifest',
    )
  }
  const entries = manifestValue.runs.flatMap((run) => run.entries)
  const discardedEntry = entries.find(
    (entry) => entry.test?.name === 'should discard a passing recording',
  )
  if (
    discardedEntry?.capture.decision !== 'discarded' ||
    discardedEntry.capture.segments.length !== 0 ||
    discardedEntry.capture.final !== undefined ||
    discardedEntry.processing.outcome !== 'skipped'
  ) {
    throw new Error(
      '[e2e:advanced] passing retention entry should be discarded without published media or post-processing',
    )
  }

  // A kept multi-tab recording lists each transcoded part with its tab, as
  // when every segment was transcoded at its tab move.
  const retainedEntry = entries.find(
    (entry) =>
      entry.test?.name === 'should retain an intentionally failed recording',
  )
  const segments = retainedEntry?.capture.segments ?? []
  const parts = segments.map((segment) =>
    /_part(\d+)\.mp4$/u.exec(segment.path),
  )
  if (
    retainedEntry?.capture.decision !== 'recorded' ||
    retainedEntry.processing.outcome !== 'completed' ||
    retainedEntry.processing.operation !== 'transcode' ||
    parts.map((part) => part?.[1]).join() !== '1,2,3' ||
    segments.some((segment) => segment.mimeType !== 'video/mp4') ||
    JSON.stringify(toTabSteps(readEntryTabs(retainedEntry))) !==
      RETAINED_TAB_STEPS ||
    findTabProvenanceProblems(retainedEntry).length > 0
  ) {
    throw new Error(
      `[e2e:advanced] failing retention entry should keep three transcoded parts with their tabs, got ${JSON.stringify(retainedEntry?.capture)}`,
    )
  }
}

// Every failing worker's recording is kept whole: three WebM parts with their
// tabs, recorded, and never left as frames.
const assertFailureBurstEntries = async (resultsDir: string): Promise<void> => {
  const manifestValue: unknown = JSON.parse(
    await readFile(path.join(resultsDir, 'manifest.json'), 'utf8'),
  )
  if (!isVideoManifest(manifestValue)) {
    throw new TypeError(
      '[e2e:advanced] failure-burst mode produced an invalid manifest',
    )
  }
  const entries = manifestValue.runs.flatMap((run) => run.entries)
  if (entries.length !== 3) {
    throw new Error(
      `[e2e:advanced] failure-burst mode expected three entries, got ${entries.length.toString()}`,
    )
  }
  assert.deepEqual(
    new Set(entries.map((entry) => entry.test?.name)),
    new Set(
      ['A', 'B', 'C'].map(
        (worker) =>
          `should keep every part when worker ${worker} fails with the others`,
      ),
    ),
    'Expected a retained recording for each failing worker',
  )
  for (const entry of entries) {
    const parts = entry.capture.segments.map(
      (segment) => /_part(\d+)\.webm$/u.exec(segment.path)?.[1],
    )
    if (
      entry.capture.decision !== 'recorded' ||
      entry.result !== 'failed' ||
      parts.join() !== '1,2,3' ||
      JSON.stringify(toTabSteps(readEntryTabs(entry))) !== RETAINED_TAB_STEPS ||
      findTabProvenanceProblems(entry).length > 0
    ) {
      throw new Error(
        `[e2e:advanced] failure-burst entry should keep three WebM parts with their tabs, got ${JSON.stringify(entry.capture)}`,
      )
    }
  }
  if (['auto', 'deferred'].includes(process.env.WDIO_CAPTURE_ENCODING ?? '')) {
    await assertEncodesOneAtATime(
      resultsDir,
      entries.flatMap((entry) =>
        entry.capture.segments.map(({ path }) => path),
      ),
    )
  }
}

/**
 * A spooled part's file is created when its encode reserves it and last
 * written when FFmpeg finishes, so with one post-processing slot no two of
 * those spans overlap, across workers. Skipped where the file system keeps no
 * creation time.
 */
const assertEncodesOneAtATime = async (
  resultsDir: string,
  paths: readonly string[],
): Promise<void> => {
  const spans = (
    await Promise.all(
      paths.map(async (segmentPath) => {
        const stats = await stat(path.join(resultsDir, segmentPath))
        return {
          end: stats.mtimeMs,
          path: segmentPath,
          start: stats.birthtimeMs,
        }
      }),
    )
  ).sort((left, right) => left.start - right.start)
  if (spans.some((span) => span.start <= 0)) {
    console.log(
      '[e2e:advanced] failure-burst: no file creation times; encode order not checked.',
    )
    return
  }
  for (const [index, span] of spans.entries()) {
    const previous = spans[index - 1]
    if (previous && span.start < previous.end) {
      throw new Error(
        `[e2e:advanced] failure-burst encodes overlapped: ${span.path} was reserved before ${previous.path} was written`,
      )
    }
  }
  console.log(
    `[e2e:advanced] failure-burst: ${spans.length.toString()} encodes ran one at a time.`,
  )
}

// The part of each tail-frame test that stops right after its red tab turns
// green, and the tab it records.
const TAIL_FRAME_PARTS: ReadonlyArray<
  readonly [title: string, part: number, tab: TabStep]
> = [
  ['should film the last paint before a kept test ends', 1, [1, 'start']],
  [
    'should film the last paint before recording moves to another tab',
    3,
    [1, 'command'],
  ],
]

// Chrome delivers the frame of a paint a little after the click that caused
// it returns: a part that stops straight away must still end on that paint.
const assertTailFrameEntries = async (
  resultsDir: string,
  ffmpegPath: string | undefined,
): Promise<void> => {
  if (!ffmpegPath) {
    throw new Error(
      '[e2e:advanced] tail-frame mode decodes its parts: no FFmpeg',
    )
  }
  const manifestValue: unknown = JSON.parse(
    await readFile(path.join(resultsDir, 'manifest.json'), 'utf8'),
  )
  if (!isVideoManifest(manifestValue)) {
    throw new TypeError(
      '[e2e:advanced] tail-frame mode produced an invalid manifest',
    )
  }
  const entries = manifestValue.runs.flatMap((run) => run.entries)
  const passthrough = resolveTimestampPassthroughArgs(
    await readFfmpegVersion(ffmpegPath),
  )
  const problems: string[] = []
  for (const [title, part, tab] of TAIL_FRAME_PARTS) {
    const segment = entries
      .find((entry) => entry.test?.name === title)
      ?.capture.segments.find(
        (candidate) => segmentPartNumber(candidate.path) === part,
      )
    if (!segment) {
      problems.push(`"${title}" has no part ${part.toString()}`)
      continue
    }
    const [step] = toTabSteps([segment.tab])
    const { spans } = decodeColorTimeline(
      ffmpegPath,
      path.join(resultsDir, segment.path),
      30,
      passthrough,
    )
    // Each page is a solid color, so only startup frames before its first
    // paint may be neutral: the final decoded span itself must be green.
    const last = terminalColor(spans)
    if (JSON.stringify(step) !== JSON.stringify(tab) || last !== 'green') {
      problems.push(
        `"${title}" part ${part.toString()} on tab ${JSON.stringify(step)} ends on ${last}: ${JSON.stringify(spans)}`,
      )
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `[e2e:advanced] tail-frame parts should end on the last paint: ${problems.join('; ')}`,
    )
  }
  console.log('[e2e:advanced] tail-frame: every part ends on its last paint.')
}

const readReportCards = async (resultsDir: string): Promise<string[]> => {
  const html = await readFile(
    path.join(resultsDir, 'video-report.html'),
    'utf8',
  )
  return html.match(/<article\b[\s\S]*?<\/article>/gu) ?? []
}

const assertGroupedSpecReport = async (resultsDir: string): Promise<void> => {
  const cards = await readReportCards(resultsDir)
  assert.equal(cards.length, 3)
  const videos = (await readdir(resultsDir)).filter((name) =>
    /\.(?:webm|mp4)$/u.test(name),
  )
  assert.equal(videos.length, 1)
  const groupedTitle =
    '<h2>shares the recording from the first file in its group</h2>'
  assert.equal(cards.filter((card) => card.includes(groupedTitle)).length, 1)
  for (const card of cards) {
    const file = card.includes(groupedTitle) ? 'grouped' : 'recording'
    assert.ok(
      card.includes(
        `data-spec="tests/advanced/specs/spec-level-${file}.spec.ts"`,
      ),
    )
    assert.ok(card.includes(`<source src="./${videos[0]}"`))
  }
}

// A reload splits the spec recording. Only the two tests that ran have media.
const assertSessionReloadSpecEntries = async (
  resultsDir: string,
  ffmpegPath: string | undefined,
): Promise<void> => {
  assert.ok(ffmpegPath, 'The session reload check requires FFmpeg')
  const manifestValue: unknown = JSON.parse(
    await readFile(path.join(resultsDir, 'manifest.json'), 'utf8'),
  )
  if (!isVideoManifest(manifestValue)) {
    throw new TypeError(
      '[e2e:advanced] session-reload-spec mode produced an invalid manifest',
    )
  }
  const entries = manifestValue.runs.flatMap((run) => run.entries)
  const listed = entries.flatMap((entry) =>
    entry.capture.segments.map((segment) => path.basename(segment.path)),
  )
  const videos = (await readdir(resultsDir)).filter((name) =>
    /\.(webm|mp4)$/u.test(name),
  )
  if (
    entries.length !== 2 ||
    entries.some(
      (entry) =>
        entry.scope !== 'spec' ||
        entry.result !== 'failed' ||
        entry.capture.decision !== 'recorded' ||
        entry.capture.segments.length !== 1,
    ) ||
    videos.length !== 2 ||
    videos.some((name) => !listed.includes(name))
  ) {
    throw new Error(
      `[e2e:advanced] session-reload-spec should keep two failed spec recordings with one video each, got ${JSON.stringify({ videos, entries: entries.map((entry) => ({ scope: entry.scope, result: entry.result, capture: entry.capture })) })}`,
    )
  }
  const cards = await readReportCards(resultsDir)
  assert.equal(cards.length, 3, 'Expected both failures and the pending test')
  const skipped = cards.find((card) =>
    card.includes('<h2>skips between session recordings</h2>'),
  )
  assert.ok(skipped)
  assert.match(skipped, /data-status="(?:skipped|pending)"/u)
  assert.match(skipped, /No recording hook ran for this outcome/u)
  assert.doesNotMatch(skipped, /<video|<source/u)
  assert.equal(new Set(listed).size, 2)
  const passthrough = resolveTimestampPassthroughArgs(
    await readFfmpegVersion(ffmpegPath),
  )
  for (const [index, title] of reloadTitles.entries()) {
    const card = cards.find((value) => value.includes(`<h2>${title}</h2>`))
    assert.ok(card, `Missing report card for ${title}`)
    const sources = [...card.matchAll(/<source src="\.\/([^"]+)"/gu)].map(
      (match) => match[1],
    )
    assert.deepEqual(sources, [listed[index]], title)
    const [source] = sources
    assert.ok(source)
    const { spans } = decodeColorTimeline(
      ffmpegPath,
      path.join(resultsDir, source),
      30,
      passthrough,
    )
    assert.equal(dominantColor(spans), index === 0 ? 'red' : 'green', title)
  }
  console.log(
    '[e2e:advanced] session-reload-spec: each test links its own recording.',
  )
}

const reloadTitles = [
  'should keep the video recorded before a mid-test session reload',
  'should record the next test on the reloaded session',
]

const assertSessionReloadEntries = async (
  resultsDir: string,
): Promise<void> => {
  const manifestValue: unknown = JSON.parse(
    await readFile(path.join(resultsDir, 'manifest.json'), 'utf8'),
  )
  if (!isVideoManifest(manifestValue)) {
    throw new TypeError(
      '[e2e:advanced] session-reload mode produced an invalid manifest',
    )
  }
  const entries = manifestValue.runs.flatMap((run) => run.entries)
  const listed = new Set<string>()
  // One segment each: the new session's own setup commands, sent before
  // onReload, never start a segment of the reloading test.
  for (const title of reloadTitles) {
    const entry = entries.find((candidate) => candidate.test?.name === title)
    const segments = entry?.capture.segments ?? []
    if (
      entry?.capture.decision !== 'recorded' ||
      entry.result !== 'failed' ||
      segments.length !== 1
    ) {
      throw new Error(
        `[e2e:advanced] session-reload entry "${title}" should be recorded and failed with its video, got ${JSON.stringify({ result: entry?.result, capture: entry?.capture })}`,
      )
    }
    for (const segment of segments) {
      listed.add(path.basename(segment.path))
    }
  }
  const videos = (await readdir(resultsDir)).filter((name) =>
    /\.(webm|mp4)$/u.test(name),
  )
  if (
    videos.length !== listed.size ||
    videos.some((name) => !listed.has(name))
  ) {
    throw new Error(
      `[e2e:advanced] session-reload videos on disk ${JSON.stringify(videos)} should be the ones the manifest lists ${JSON.stringify([...listed])}`,
    )
  }
  console.log('[e2e:advanced] session-reload: both entries list their videos.')
}

const requestedMode = process.argv[2] || 'all'

const resolveModeOrder = (mode: string): AdvancedMode[] => {
  if (mode === 'windows') {
    return [
      'deferred-merge',
      'global-concurrency',
      'ffmpeg-failure',
      'retention',
      'failure-burst',
    ]
  }
  if (mode === 'all') {
    return [
      'retry',
      'spec-file-retry',
      'spec-level',
      'no-segment',
      'test-full-style',
      'session-style',
      'session-full-style',
      'deferred-merge',
      'include-spec',
      'exclude-spec',
      'include-tag',
      'exclude-tag',
      'retention',
      'global-concurrency',
      'ffmpeg-failure',
      'failure-burst',
      'tail-frame',
      'session-reload',
      'session-reload-spec',
    ]
  }

  if (
    mode === 'retry' ||
    mode === 'spec-file-retry' ||
    mode === 'spec-level' ||
    mode === 'no-segment' ||
    mode === 'test-full-style' ||
    mode === 'session-style' ||
    mode === 'session-full-style' ||
    mode === 'deferred-merge' ||
    mode === 'include-spec' ||
    mode === 'exclude-spec' ||
    mode === 'include-tag' ||
    mode === 'exclude-tag' ||
    mode === 'retention' ||
    mode === 'global-concurrency' ||
    mode === 'ffmpeg-failure' ||
    mode === 'failure-burst' ||
    mode === 'tail-frame' ||
    mode === 'session-reload' ||
    mode === 'session-reload-spec'
  ) {
    return [mode]
  }

  return []
}

const modeOrder = resolveModeOrder(requestedMode)
if (modeOrder.length === 0) {
  console.error(
    `[e2e:advanced] Invalid mode "${requestedMode}". Use all, windows, retry, spec-file-retry, spec-level, no-segment, test-full-style, session-style, session-full-style, deferred-merge, include-spec, exclude-spec, include-tag, exclude-tag, retention, global-concurrency, ffmpeg-failure, failure-burst, tail-frame, session-reload, or session-reload-spec. Set WDIO_CAPTURE_ENCODING to live, auto or deferred to choose capture.encoding.`,
  )
  process.exit(1)
}

const runMode = async (
  mode: AdvancedMode,
  environment: E2eEnvironment,
): Promise<void> => {
  const nodeCommand = process.execPath
  const wdioCliPath = path.resolve('node_modules/@wdio/cli/bin/wdio.js')
  const resultsDir = path.resolve(
    'tests/results',
    `advanced-${mode}${captureEncodingSuffix()}`,
  )
  const isTagFilterMode = mode === 'include-tag' || mode === 'exclude-tag'
  const configPath = path.resolve(
    isTagFilterMode
      ? 'tests/wdio.cucumber.conf.ts'
      : 'tests/wdio.advanced.conf.ts',
  )

  console.log(`[e2e:advanced] Starting ${mode} run. Artifacts => ${resultsDir}`)

  const child = spawn(nodeCommand, [wdioCliPath, 'run', configPath], {
    stdio: 'inherit',
    windowsHide: true,
    env: environment.childEnvironment({
      WDIO_ADVANCED_MODE: mode,
      WDIO_RESULTS_DIR: resultsDir,
      ...(isTagFilterMode ? { WDIO_CUCUMBER_FILTER_MODE: mode } : {}),
    }),
  })

  await waitForChildProcess(
    child,
    (code) => `[e2e:advanced] ${mode} run failed with code ${code}`,
    5 * 60_000,
    mode === 'retention' ||
      mode === 'failure-burst' ||
      mode === 'session-reload' ||
      mode === 'session-reload-spec'
      ? [1]
      : [0],
  )
  await assertSpoolDirectoryRemoved(resultsDir)

  if (isTagFilterMode && environment.ffmpegDetection.available) {
    await assertAllureVideoAttachments({
      resultsDir,
      expectedTitles:
        mode === 'include-tag'
          ? ['cucumber style should keep scenario name in video filename']
          : [],
      runLabel: `advanced-${mode}-allure`,
    })
  }
  if (mode === 'retention') {
    await assertRetentionEntries(resultsDir)
  }
  if (mode === 'failure-burst') {
    await assertFailureBurstEntries(resultsDir)
  }
  if (mode === 'session-reload') {
    await assertSessionReloadEntries(resultsDir)
  }
  if (mode === 'spec-level' && environment.ffmpegDetection.available) {
    await assertGroupedSpecReport(resultsDir)
  }
  if (mode === 'session-reload-spec') {
    await assertSessionReloadSpecEntries(
      resultsDir,
      environment.ffmpegDetection.resolvedPath,
    )
  }
  if (mode === 'tail-frame') {
    await assertTailFrameEntries(
      resultsDir,
      environment.ffmpegDetection.resolvedPath,
    )
  }
  if (
    mode === 'retry' ||
    mode === 'deferred-merge' ||
    mode === 'retention' ||
    mode === 'failure-burst'
  ) {
    await assertManifestMediaDimensions(
      resultsDir,
      environment.ffmpegDetection.resolvedPath,
    )
  }

  if (mode === 'global-concurrency' || mode === 'failure-burst') {
    // Config onComplete runs before launcher services, so verify final cleanup here.
    const remainingRuns = await readdir(
      path.join(resultsDir, '.global-recording-locks'),
    )
    if (remainingRuns.length > 0) {
      throw new Error(
        `[e2e:advanced] launcher left global slot run directories: ${remainingRuns.join(', ')}`,
      )
    }
  }

  const retryTitle =
    mode === 'retry'
      ? 'should record only when retry attempt executes'
      : 'should record only when spec file retry worker executes'
  if (mode === 'retry' || mode === 'spec-file-retry') {
    await assertStaticVideoReport({
      resultsDir,
      expectedTitles: [retryTitle],
      expectRetryOutcomes: true,
      runLabel: `advanced-${mode}`,
    })
  }

  if (mode === 'deferred-merge') {
    await assertStaticVideoReport({
      resultsDir,
      expectedTitles: [
        'should produce a deferred merged artifact for a multi-window flow',
        'should process an independent deferred merge within the worker limit',
      ],
      expectRetryOutcomes: false,
      runLabel: 'advanced-deferred-merge',
    })
  }

  if (mode === 'retry') {
    await assertOfflineReportInBrowser(resultsDir)
  }

  if (mode === 'retry' || mode === 'spec-file-retry' || mode === 'retention') {
    await assertAllureVideoAttachments({
      resultsDir,
      expectedTitles: [
        mode === 'retention'
          ? 'should retain an intentionally failed recording'
          : retryTitle,
      ],
      runLabel: `advanced-${mode}-allure`,
    })
  }

  console.log(`[e2e:advanced] Completed ${mode} run.`)
}

const environment = await startE2eEnvironment()
try {
  for (const mode of modeOrder) {
    await runMode(mode, environment)
  }
} finally {
  await environment.close()
}

console.log('[e2e:advanced] All requested advanced runs completed.')
