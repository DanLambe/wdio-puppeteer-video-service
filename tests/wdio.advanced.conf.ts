import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { emptyDir } from 'fs-extra'
import WdioPuppeteerVideoReporter from '../src/reporter.js'
import { computeMaxSlugLength } from '../src/service/normalization.js'
import type { WdioPuppeteerVideoServiceOptions } from '../src/types.js'
import {
  assertNoSpoolsLeft,
  captureEncodingSuffix,
  readCaptureEncoding,
} from './utils/capture-encoding.js'
import { requireFixtureBaseUrl } from './utils/fixture-environment.js'
import { videoServiceModulePath } from './utils/service-module.js'
import {
  assertVideoArtifacts,
  createVideoTitleMatcher,
  listVideoArtifacts,
} from './utils/video-artifact-assertions.js'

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
  | 'retention'
  | 'global-concurrency'
  | 'ffmpeg-failure'
  | 'failure-burst'
  | 'tail-frame'
  | 'session-reload'
  | 'session-reload-spec'

const toMode = (value: string | undefined): AdvancedMode => {
  const normalized = (value ?? '').trim().toLowerCase()
  if (normalized === 'spec-level') {
    return 'spec-level'
  }
  if (normalized === 'spec-file-retry') {
    return 'spec-file-retry'
  }
  if (normalized === 'no-segment') {
    return 'no-segment'
  }
  if (normalized === 'test-full-style') {
    return 'test-full-style'
  }
  if (normalized === 'session-style') {
    return 'session-style'
  }
  if (normalized === 'session-full-style') {
    return 'session-full-style'
  }
  if (normalized === 'deferred-merge') {
    return 'deferred-merge'
  }
  if (normalized === 'include-spec') {
    return 'include-spec'
  }
  if (normalized === 'exclude-spec') {
    return 'exclude-spec'
  }
  if (normalized === 'retention') {
    return 'retention'
  }
  if (normalized === 'global-concurrency') {
    return 'global-concurrency'
  }
  if (normalized === 'ffmpeg-failure') {
    return 'ffmpeg-failure'
  }
  if (normalized === 'failure-burst') {
    return 'failure-burst'
  }
  if (normalized === 'tail-frame') {
    return 'tail-frame'
  }
  if (normalized === 'session-reload') {
    return 'session-reload'
  }
  if (normalized === 'session-reload-spec') {
    return 'session-reload-spec'
  }
  return 'retry'
}

const mode = toMode(process.env.WDIO_ADVANCED_MODE)
const expectVideos = !['0', 'false', 'no'].includes(
  (process.env.WDIO_EXPECT_VIDEOS ?? '1').toLowerCase(),
)
const resolvePositiveInteger = (
  name: string,
  value: string | undefined,
  fallback: number,
): number => {
  if (value === undefined) {
    return fallback
  }

  const resolved = Number(value)
  if (!Number.isInteger(resolved) || resolved < 1) {
    throw new TypeError(`${name} must be a positive integer`)
  }
  return resolved
}
const deferredPostProcessWorkers = resolvePositiveInteger(
  'WDIO_POST_PROCESS_WORKERS',
  process.env.WDIO_POST_PROCESS_WORKERS,
  2,
)
const resultsDir = path.resolve(
  process.env.WDIO_RESULTS_DIR ||
    path.join('tests/results', `advanced-${mode}${captureEncodingSuffix()}`),
)
// Unset, the service's default; set by the runner to cover each capture mode.
const captureEncoding = readCaptureEncoding()
const maxSlugLength = computeMaxSlugLength({
  outputDir: resultsDir,
  captureEncoding,
})
const globalRecordingLockDir = path.join(resultsDir, '.global-recording-locks')

const modeSpecs: Record<AdvancedMode, string[]> = {
  retry: [path.resolve('tests/advanced/specs/retry-recording.spec.ts')],
  'spec-file-retry': [
    path.resolve('tests/advanced/specs/spec-file-retry-recording.spec.ts'),
  ],
  'spec-level': [
    path.resolve('tests/advanced/specs/spec-level-recording.spec.ts'),
    path.resolve('tests/advanced/specs/spec-level-grouped.spec.ts'),
  ],
  'no-segment': [
    path.resolve('tests/advanced/specs/no-window-segment.spec.ts'),
  ],
  'test-full-style': [path.resolve('tests/advanced/specs/file-style.spec.ts')],
  'session-style': [path.resolve('tests/advanced/specs/file-style.spec.ts')],
  'session-full-style': [
    path.resolve('tests/advanced/specs/file-style.spec.ts'),
  ],
  'deferred-merge': [
    path.resolve('tests/advanced/specs/deferred-merge.spec.ts'),
  ],
  'include-spec': [
    path.resolve('tests/advanced/specs/filter-spec-recording.spec.ts'),
  ],
  'exclude-spec': [
    path.resolve('tests/advanced/specs/filter-spec-recording.spec.ts'),
  ],
  retention: [path.resolve('tests/advanced/specs/retention.spec.ts')],
  'global-concurrency': [
    path.resolve('tests/advanced/specs/global-concurrency-a.spec.ts'),
    path.resolve('tests/advanced/specs/global-concurrency-b.spec.ts'),
  ],
  'ffmpeg-failure': [
    path.resolve('tests/advanced/specs/ffmpeg-failure.spec.ts'),
  ],
  'failure-burst': [
    path.resolve('tests/advanced/specs/failure-burst-a.spec.ts'),
    path.resolve('tests/advanced/specs/failure-burst-b.spec.ts'),
    path.resolve('tests/advanced/specs/failure-burst-c.spec.ts'),
  ],
  'tail-frame': [path.resolve('tests/advanced/specs/tail-frame.spec.ts')],
  'session-reload': [
    path.resolve('tests/advanced/specs/session-reload.spec.ts'),
  ],
  'session-reload-spec': [
    path.resolve('tests/advanced/specs/session-reload.spec.ts'),
  ],
}

const fullTitle =
  'Advanced E2E - Filename Style unique title token should not appear for session style modes'
const retainedTitle = 'should retain an intentionally failed recording'
const specTitle = 'spec level recording spec'
const modeExpectedTitles: Record<AdvancedMode, string[]> = {
  retry: ['should record only when retry attempt executes'],
  'spec-file-retry': [
    'should record only when spec file retry worker executes',
  ],
  'spec-level': [specTitle],
  'no-segment': [
    'should keep one segment when window switching segmentation is disabled',
  ],
  'test-full-style': [fullTitle],
  'session-style': ['session style placeholder'],
  'session-full-style': ['session full style placeholder'],
  'deferred-merge': [
    'should produce a deferred merged artifact for a multi-window flow',
    'should process an independent deferred merge within the worker limit',
  ],
  'include-spec': ['should execute when spec filter mode is configured'],
  'exclude-spec': [],
  retention: [retainedTitle],
  'global-concurrency': [
    'should record global concurrency worker A',
    'should record global concurrency worker B',
  ],
  'ffmpeg-failure': [
    'should preserve original media when FFmpeg transcoding fails',
  ],
  'failure-burst': ['A', 'B', 'C'].map(
    (worker) =>
      `should keep every part when worker ${worker} fails with the others`,
  ),
  'tail-frame': [
    'should film the last paint before a kept test ends',
    'should film the last paint before recording moves to another tab',
  ],
  'session-reload': [
    'should keep the video recorded before a mid-test session reload',
    'should record the next test on the reloaded session',
  ],
  // Spec-scoped videos are named after the spec, not a test.
  'session-reload-spec': [],
}

const fileStyleTitleToken =
  'unique_title_token_should_not_appear_for_session_style_modes'

type ServiceOptions = WdioPuppeteerVideoServiceOptions

const defaultServiceOptions: ServiceOptions = {
  outputDir: resultsDir,
  recording: {
    retain: 'all',
  },
  concurrency: {
    maxRecordingsPerProcess: 1,
  },
  processing: {
    format: 'mp4',
    timing: 'after-test',
    transcode: {
      enabled: true,
    },
    merge: {
      enabled: false,
    },
  },
}

const createServiceOptions = (overrides: ServiceOptions): ServiceOptions => {
  return {
    ...defaultServiceOptions,
    ...overrides,
    recording: {
      ...defaultServiceOptions.recording,
      ...overrides.recording,
      filters: {
        ...defaultServiceOptions.recording?.filters,
        ...overrides.recording?.filters,
      },
    },
    concurrency: {
      ...defaultServiceOptions.concurrency,
      ...overrides.concurrency,
    },
    processing: {
      ...defaultServiceOptions.processing,
      ...overrides.processing,
      transcode: {
        ...defaultServiceOptions.processing?.transcode,
        ...overrides.processing?.transcode,
      },
      merge: {
        ...defaultServiceOptions.processing?.merge,
        ...overrides.processing?.merge,
      },
    },
    artifacts: {
      ...defaultServiceOptions.artifacts,
      ...overrides.artifacts,
      naming: {
        ...defaultServiceOptions.artifacts?.naming,
        ...overrides.artifacts?.naming,
      },
    },
  }
}

// Modes whose retained videos are the encoder's own WebM, not an H.264 MP4.
const VP9_MODES: ReadonlySet<AdvancedMode> = new Set<AdvancedMode>([
  'failure-burst',
  'ffmpeg-failure',
  'retry',
  'session-reload',
  'session-reload-spec',
  'tail-frame',
])

const serviceOptionsByMode: Record<AdvancedMode, ServiceOptions> = {
  retry: createServiceOptions({
    recording: { attempts: 'retries', retain: 'retries' },
    integrations: { allure: { attach: 'retained' } },
    // The offline report check plays this run's video in a browser: keep the
    // WebM the encoder wrote, the default output, rather than a transcode.
    processing: { format: 'webm', transcode: { enabled: false } },
  }),
  'spec-file-retry': createServiceOptions({
    recording: { attempts: 'retries', retain: 'retries' },
    integrations: { allure: { attach: 'retained' } },
  }),
  'spec-level': createServiceOptions({
    recording: { scope: 'spec' },
    capture: { framePriming: false },
  }),
  'no-segment': createServiceOptions({
    recording: { windowChanges: 'ignore' },
  }),
  'test-full-style': createServiceOptions({
    artifacts: { naming: { style: 'test-full' } },
  }),
  'session-style': createServiceOptions({
    artifacts: { naming: { style: 'session' } },
  }),
  'session-full-style': createServiceOptions({
    artifacts: { naming: { style: 'session-full' } },
  }),
  'deferred-merge': createServiceOptions({
    concurrency: {
      maxPostProcessesPerProcess: deferredPostProcessWorkers,
    },
    processing: {
      timing: 'after-worker',
      merge: { enabled: true, deleteSegments: true },
    },
  }),
  'include-spec': createServiceOptions({
    recording: {
      filters: { includeSpecs: ['*filter-spec-recording*'] },
    },
  }),
  'exclude-spec': createServiceOptions({
    recording: {
      filters: { excludeSpecs: ['*filter-spec-recording*'] },
    },
  }),
  retention: createServiceOptions({
    recording: { retain: 'failures' },
    integrations: { allure: {} },
  }),
  'global-concurrency': createServiceOptions({
    concurrency: {
      maxRecordingsGlobal: 1,
      maxPostProcessesPerProcess: 1,
      maxPostProcessesGlobal: 1,
      lockDir: globalRecordingLockDir,
    },
  }),
  'ffmpeg-failure': createServiceOptions({
    processing: {
      transcode: {
        enabled: true,
        ffmpegArgs: ['-this-option-does-not-exist'],
      },
    },
  }),
  // Three workers fail at once and keep their recordings, which wait for one
  // post-processing slot: each kept WebM is the encoder's file, not a transcode.
  'failure-burst': createServiceOptions({
    recording: { retain: 'failures' },
    concurrency: {
      maxPostProcessesPerProcess: 1,
      maxPostProcessesGlobal: 1,
      lockDir: globalRecordingLockDir,
    },
    processing: { format: 'webm', transcode: { enabled: false } },
  }),
  // The runner decodes each part's last frames; the encoder's WebM will do.
  'tail-frame': createServiceOptions({
    processing: { format: 'webm', transcode: { enabled: false } },
  }),
  'session-reload': createServiceOptions({
    recording: { retain: 'failures' },
    processing: { format: 'webm', transcode: { enabled: false } },
  }),
  'session-reload-spec': createServiceOptions({
    recording: { scope: 'spec', retain: 'failures' },
    processing: { format: 'webm', transcode: { enabled: false } },
  }),
}

const assertRetryMode = (artifactNames: string[]): void => {
  const [artifactName] = artifactNames
  if (artifactNames.length !== 1 || artifactName === undefined) {
    throw new Error(
      `[wdio:e2e:advanced] retry mode expected exactly 1 artifact but found ${artifactNames.length}: ${artifactNames.join(', ')}`,
    )
  }
  if (!artifactName.includes('_retry1')) {
    throw new Error(
      `[wdio:e2e:advanced] retry mode expected retry token in artifact name, got ${artifactName}`,
    )
  }
}

const assertSpecFileRetryMode = (artifactNames: string[]): void => {
  const [artifactName] = artifactNames
  if (artifactNames.length !== 1 || artifactName === undefined) {
    throw new Error(
      `[wdio:e2e:advanced] spec-file-retry mode expected exactly 1 artifact but found ${artifactNames.length}: ${artifactNames.join(', ')}`,
    )
  }
  if (!artifactName.includes('_retry1')) {
    throw new Error(
      `[wdio:e2e:advanced] spec-file-retry mode expected retry token in artifact name, got ${artifactName}`,
    )
  }
}

const assertSpecLevelMode = (artifactNames: string[]): void => {
  const [artifactName] = artifactNames
  if (artifactNames.length !== 1 || artifactName === undefined) {
    throw new Error(
      `[wdio:e2e:advanced] spec-level mode expected exactly 1 artifact but found ${artifactNames.length}: ${artifactNames.join(', ')}`,
    )
  }
  if (!createVideoTitleMatcher(specTitle, maxSlugLength)(artifactName)) {
    throw new Error(
      `[wdio:e2e:advanced] spec-level artifact does not match the spec's filename budget, got ${artifactName}`,
    )
  }
}

const assertNoSegmentMode = (artifactNames: string[]): void => {
  const hasAdditionalSegments = artifactNames.some((fileName) =>
    /_part[2-9]\d*\./.test(fileName),
  )
  if (hasAdditionalSegments) {
    throw new Error(
      `[wdio:e2e:advanced] no-segment mode expected only first segment artifacts, got ${artifactNames.join(', ')}`,
    )
  }
}

const assertNoLeakedTitleToken = (
  label: string,
  artifactNames: string[],
): void => {
  const leakedTitleToken = artifactNames.some((fileName) =>
    fileName.includes(fileStyleTitleToken),
  )
  if (leakedTitleToken) {
    throw new Error(
      `[wdio:e2e:advanced] ${label} artifact leaked title token: ${artifactNames.join(', ')}`,
    )
  }
}

const assertSessionStyleMode = (artifactNames: string[]): void => {
  const hasInvalidName = artifactNames.some(
    (fileName) =>
      !/^[a-z0-9]{1,12}(?:_run\d+)?_part\d+\.(mp4|webm)$/.test(fileName),
  )
  if (hasInvalidName) {
    throw new Error(
      `[wdio:e2e:advanced] session-style mode found artifact that does not match session naming: ${artifactNames.join(', ')}`,
    )
  }
  assertNoLeakedTitleToken('session-style', artifactNames)
}

const assertTestFullStyleMode = (artifactNames: string[]): void => {
  if (!artifactNames.every(createVideoTitleMatcher(fullTitle, maxSlugLength))) {
    throw new Error(
      `[wdio:e2e:advanced] test-full-style mode found artifact without the expected suite-aware name: ${artifactNames.join(', ')}`,
    )
  }
}

const assertSessionFullStyleMode = (artifactNames: string[]): void => {
  const hasInvalidFullSessionName = artifactNames.some(
    (fileName) =>
      !/^[a-z0-9_]{8,64}(?:_run\d+)?_part\d+\.(mp4|webm)$/.test(fileName),
  )
  if (hasInvalidFullSessionName) {
    throw new Error(
      `[wdio:e2e:advanced] session-full-style mode found artifact that does not match full-session naming: ${artifactNames.join(', ')}`,
    )
  }
  assertNoLeakedTitleToken('session-full-style', artifactNames)
}

const assertDeferredMergeMode = (artifactNames: string[]): void => {
  if (artifactNames.length !== 2) {
    throw new Error(
      `[wdio:e2e:advanced] deferred-merge mode expected exactly 2 merged artifacts but found ${artifactNames.length}: ${artifactNames.join(', ')}`,
    )
  }
  const hasPartSegment = artifactNames.some((fileName) =>
    /_part\d+\./.test(fileName),
  )
  if (hasPartSegment) {
    throw new Error(
      `[wdio:e2e:advanced] deferred-merge mode expected merged artifact without part suffixes, got ${artifactNames.join(', ')}`,
    )
  }
}

const assertIncludeSpecMode = (artifactNames: string[]): void => {
  if (artifactNames.length !== 1) {
    throw new Error(
      `[wdio:e2e:advanced] include-spec mode expected exactly 1 artifact but found ${artifactNames.length}: ${artifactNames.join(', ')}`,
    )
  }
}

const assertExcludeSpecMode = (artifactNames: string[]): void => {
  if (artifactNames.length !== 0) {
    throw new Error(
      `[wdio:e2e:advanced] exclude-spec mode expected 0 artifacts but found ${artifactNames.length}: ${artifactNames.join(', ')}`,
    )
  }
}

// Only the failed test's three tab segments remain, each transcoded.
const assertRetentionMode = (artifactNames: string[]): void => {
  const matches = createVideoTitleMatcher(retainedTitle, maxSlugLength)
  const parts = artifactNames
    .map((fileName) =>
      matches(fileName) ? (/_part(\d)\.mp4$/u.exec(fileName)?.[1] ?? '?') : '?',
    )
    .sort((left, right) => left.localeCompare(right))
  if (parts.join() !== '1,2,3') {
    throw new Error(
      `[wdio:e2e:advanced] retention mode expected only the failed test's three MP4 parts but found ${artifactNames.length}: ${artifactNames.join(', ')}`,
    )
  }
}

const assertGlobalConcurrencyMode = async (
  artifactNames: string[],
): Promise<void> => {
  if (artifactNames.length !== 2) {
    throw new Error(
      `[wdio:e2e:advanced] global-concurrency mode expected 2 artifacts but found ${artifactNames.length}: ${artifactNames.join(', ')}`,
    )
  }

  const lockEntries = await readdir(globalRecordingLockDir, { recursive: true })
  const leakedLocks = lockEntries.filter((entry) => entry.endsWith('.lock'))
  if (leakedLocks.length > 0) {
    throw new Error(
      `[wdio:e2e:advanced] global-concurrency mode leaked worker locks: ${leakedLocks.join(', ')}`,
    )
  }
}

const assertFfmpegFailureMode = (artifactNames: string[]): void => {
  if (
    artifactNames.length !== 1 ||
    !artifactNames[0]?.endsWith('.webm') ||
    artifactNames.some((fileName) => fileName.endsWith('.mp4'))
  ) {
    throw new Error(
      `[wdio:e2e:advanced] ffmpeg-failure mode expected one preserved WebM and no MP4, got ${artifactNames.join(', ')}`,
    )
  }
}

// A long Windows output path can truncate the title before the worker letter.
// Group by the full slug here. The runner verifies worker names in the manifest.
const assertFailureBurstMode = (artifactNames: string[]): void => {
  const slugs = new Set(
    artifactNames.map((name) => name.replace(/_part[1-3]\.webm$/u, '')),
  )
  const complete = [...slugs].every((slug) =>
    [1, 2, 3].every((part) =>
      artifactNames.includes(`${slug}_part${part}.webm`),
    ),
  )
  if (artifactNames.length !== 9 || slugs.size !== 3 || !complete) {
    throw new Error(
      `[wdio:e2e:advanced] failure-burst mode expected three WebM parts per worker but found ${artifactNames.length}: ${artifactNames.join(', ')}`,
    )
  }
}

const modeAssertions: Record<
  AdvancedMode,
  (names: string[]) => void | Promise<void>
> = {
  retry: assertRetryMode,
  'spec-file-retry': assertSpecFileRetryMode,
  'spec-level': assertSpecLevelMode,
  'no-segment': assertNoSegmentMode,
  'test-full-style': assertTestFullStyleMode,
  'session-style': assertSessionStyleMode,
  'session-full-style': assertSessionFullStyleMode,
  'deferred-merge': assertDeferredMergeMode,
  'include-spec': assertIncludeSpecMode,
  'exclude-spec': assertExcludeSpecMode,
  retention: assertRetentionMode,
  'global-concurrency': assertGlobalConcurrencyMode,
  'ffmpeg-failure': assertFfmpegFailureMode,
  'failure-burst': assertFailureBurstMode,
  // The runner checks the parts' colors from the manifest.
  'tail-frame': () => {},
  // The runner checks the entries against the files.
  'session-reload': () => {},
  'session-reload-spec': () => {},
}

const assertAdvancedModeExpectations = async (
  activeMode: AdvancedMode,
  artifactNames: string[],
): Promise<void> => {
  await modeAssertions[activeMode](artifactNames)
}

// Modes whose workers run at once; every other mode runs one.
const modeInstances: Partial<Record<AdvancedMode, number>> = {
  'failure-burst': 3,
  'global-concurrency': 2,
}

export const config: WebdriverIO.Config = {
  runner: 'local',
  baseUrl: requireFixtureBaseUrl(),
  tsConfigPath: './tsconfig.spec.json',
  specs: mode === 'spec-level' ? [modeSpecs[mode]] : modeSpecs[mode],
  maxInstances: modeInstances[mode] ?? 1,
  capabilities: [
    {
      browserName: 'chrome',
      'goog:chromeOptions': {
        args: [
          '--headless=new',
          '--disable-gpu',
          '--disable-dev-shm-usage',
          '--window-size=1280,720',
        ],
      },
    },
  ],
  logLevel: 'error',
  bail: 0,
  waitforTimeout: 10000,
  connectionRetryTimeout: 120000,
  connectionRetryCount: 3,
  specFileRetries: mode === 'spec-file-retry' ? 1 : 0,
  specFileRetriesDelay: 0,
  specFileRetriesDeferred: false,
  services: [
    [
      videoServiceModulePath,
      {
        ...serviceOptionsByMode[mode],
        ...(captureEncoding
          ? {
              capture: {
                ...serviceOptionsByMode[mode].capture,
                encoding: captureEncoding,
              },
            }
          : {}),
      },
    ],
  ],
  framework: 'mocha',
  reporters: [
    'spec',
    [WdioPuppeteerVideoReporter, { outputDir: resultsDir }],
    [
      'allure',
      {
        outputDir: path.join(resultsDir, 'allure-results'),
        disableWebdriverStepsReporting: true,
        disableWebdriverScreenshotsReporting: true,
      },
    ],
  ],
  mochaOpts: {
    ui: 'bdd',
    timeout: 60000,
    retries: mode === 'retry' ? 1 : 0,
  },
  onPrepare: async () => {
    await emptyDir(resultsDir)
  },
  onComplete: async () => {
    let fileNameStyle: 'test' | 'testFull' | 'session' | 'sessionFull' = 'test'
    if (mode === 'test-full-style') {
      fileNameStyle = 'testFull'
    } else if (mode === 'session-full-style') {
      fileNameStyle = 'sessionFull'
    } else if (mode === 'session-style') {
      fileNameStyle = 'session'
    }

    const modeExpectsNoVideos = mode === 'exclude-spec'
    const mergedArtifactsExpected = mode === 'deferred-merge'
    const expectModeVideos = expectVideos && !modeExpectsNoVideos

    await assertVideoArtifacts({
      resultsDir,
      expectedTitles: modeExpectedTitles[mode],
      maxSlugLength,
      expectVideos: expectModeVideos,
      expectZeroVideos: modeExpectsNoVideos,
      mergeSegmentsEnabled: mergedArtifactsExpected,
      fileNameStyle,
      // These modes keep the encoder's WebM (no transcode); `retry` does so
      // for the offline report's playback check.
      expectedCodec: VP9_MODES.has(mode) ? 'vp9' : 'h264',
      runLabel: `advanced-${mode}`,
    })
    await assertNoSpoolsLeft(resultsDir)

    if (!expectVideos && !modeExpectsNoVideos) {
      return
    }

    const mediaFiles = await listVideoArtifacts(resultsDir)
    await assertAdvancedModeExpectations(mode, mediaFiles)
  },
}
