import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { computeMaxSlugLength } from '../../src/service/normalization.js'
import { probeMediaFile } from './media-probe.js'

type VideoFileNameStyle = 'test' | 'testFull' | 'session' | 'sessionFull'

interface VideoArtifactAssertionOptions {
  resultsDir: string
  expectedTitles: string[]
  expectVideos: boolean
  expectZeroVideos?: boolean
  mergeSegmentsEnabled?: boolean
  /** Merging keeps the original segments beside the merged file. */
  segmentPartsKept?: boolean
  fileNameStyle?: VideoFileNameStyle
  maxSlugLength?: number
  expectedCodec?: string
  expectedWidth?: number
  expectedHeight?: number
  runLabel: string
}

const toFileToken = (value: string): string => {
  const input = value.toLowerCase()
  if (!input) {
    return ''
  }

  let normalized = ''
  let pendingUnderscore = false

  for (const char of input) {
    if (isLowerAlphaNumericChar(char)) {
      if (pendingUnderscore && normalized.length > 0) {
        normalized += '_'
      }
      normalized += char
      pendingUnderscore = false
      continue
    }

    pendingUnderscore = true
  }

  return normalized
}

const isLowerAlphaNumericChar = (char: string): boolean => {
  const code = char.codePointAt(0)
  if (code === undefined) {
    return false
  }

  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57)
}

export const createVideoTitleMatcher = (
  title: string,
  maxSlugLength: number,
  mergeSegmentsEnabled = false,
  fileNameStyle: VideoFileNameStyle = 'test',
): ((name: string) => boolean) => {
  const suffix = mergeSegmentsEnabled
    ? String.raw`\.(mp4|webm)$`
    : String.raw`_part\d+\.(mp4|webm)$`
  const runToken = String.raw`(?:_run\d+)?`
  const retryToken = String.raw`(?:_retry\d+)?`

  if (fileNameStyle === 'session') {
    const pattern = new RegExp(
      `^[a-z0-9]{1,12}${retryToken}${runToken}${suffix}`,
    )
    return (name) => pattern.test(name)
  }

  if (fileNameStyle === 'sessionFull') {
    const pattern = new RegExp(
      `^[a-z0-9_]{8,64}${retryToken}${runToken}${suffix}`,
    )
    return (name) => pattern.test(name)
  }

  const token = toFileToken(title)
  const pattern = new RegExp(
    `^(?:([a-z0-9_]+)_)?([a-z0-9]{1,12}_[a-f0-9]{8}${retryToken})${runToken}${suffix}`,
  )
  return (name) => {
    const match = pattern.exec(name)
    if (!match?.[2]) {
      return false
    }
    // A title needs at least one character plus its separating underscore.
    const remaining = maxSlugLength - match[2].length
    if (!match[1]) {
      return remaining === 0 || remaining === 1
    }
    const available = remaining - 1
    return (
      available > 0 && match[1] === token.slice(0, available).replace(/_$/u, '')
    )
  }
}

const warnSmallFiles = async (
  mediaFiles: string[],
  resultsDir: string,
  runLabel: string,
): Promise<void> => {
  for (const file of mediaFiles) {
    const filePath = path.join(resultsDir, file)
    const fileSize = await stat(filePath)
      .then((stats) => stats.size)
      .catch(() => 0)
    if (fileSize < 1_024) {
      console.warn(
        `[wdio:e2e:${runLabel}] Video file ${file} is very small (${fileSize} bytes)`,
      )
    }
  }
}

const assertMediaIntegrity = async (
  mediaFiles: string[],
  resultsDir: string,
  expectedCodec: string | undefined,
  expectedWidth: number | undefined,
  expectedHeight: number | undefined,
): Promise<void> => {
  const ffmpegPath = process.env.FFMPEG_PATH?.trim()
  if (!ffmpegPath) {
    throw new Error(
      'FFMPEG_PATH is required when video artifact assertions are enabled',
    )
  }

  for (const file of mediaFiles) {
    const filePath = path.join(resultsDir, file)
    const probe = await probeMediaFile(ffmpegPath, filePath)
    assertProbeMatches(file, probe, {
      expectedCodec,
      expectedHeight,
      expectedWidth,
    })
  }
}

const assertProbeMatches = (
  file: string,
  probe: Awaited<ReturnType<typeof probeMediaFile>>,
  expected: {
    expectedCodec: string | undefined
    expectedHeight: number | undefined
    expectedWidth: number | undefined
  },
): void => {
  const expectedContainer = file.endsWith('.mp4') ? 'mp4' : 'webm'
  if (probe.container !== expectedContainer) {
    throw new Error(
      `Expected ${file} to contain ${expectedContainer} media, but FFmpeg detected ${probe.container}`,
    )
  }
  if (expected.expectedCodec && probe.codec !== expected.expectedCodec) {
    throw new Error(
      `Expected ${file} to use ${expected.expectedCodec}, but FFmpeg detected ${probe.codec}`,
    )
  }
  if (
    expected.expectedWidth !== undefined &&
    probe.width !== expected.expectedWidth
  ) {
    throw new Error(
      `Expected ${file} width ${expected.expectedWidth.toString()}, but FFmpeg detected ${probe.width.toString()}`,
    )
  }
  if (
    expected.expectedHeight !== undefined &&
    probe.height !== expected.expectedHeight
  ) {
    throw new Error(
      `Expected ${file} height ${expected.expectedHeight.toString()}, but FFmpeg detected ${probe.height.toString()}`,
    )
  }
  if (
    probe.width <= 0 ||
    probe.height <= 0 ||
    probe.durationSeconds <= 0 ||
    probe.frameCount <= 0
  ) {
    throw new Error(
      `Expected ${file} to contain decodable video, but dimensions=${probe.width.toString()}x${probe.height.toString()}, duration=${probe.durationSeconds.toString()}s, and frames=${probe.frameCount.toString()}`,
    )
  }
}

export const assertVideoArtifacts = async ({
  resultsDir,
  expectedTitles,
  expectVideos,
  expectZeroVideos = false,
  mergeSegmentsEnabled = false,
  segmentPartsKept = false,
  fileNameStyle = 'test',
  maxSlugLength = computeMaxSlugLength({ outputDir: resultsDir }),
  expectedCodec,
  expectedWidth,
  expectedHeight,
  runLabel,
}: VideoArtifactAssertionOptions): Promise<void> => {
  const files = await readdir(resultsDir).catch(() => [])
  const mediaFiles = files.filter(
    (file) => file.endsWith('.mp4') || file.endsWith('.webm'),
  )

  if (expectZeroVideos) {
    if (mediaFiles.length > 0) {
      throw new Error(
        `Expected no video files in ${resultsDir}, but found: ${mediaFiles.join(', ')}`,
      )
    }

    console.log(
      `[wdio:e2e:${runLabel}] Verified no video artifacts were generated (expectZeroVideos=true, dir=${resultsDir}).`,
    )
    return
  }

  if (mediaFiles.length === 0) {
    if (!expectVideos) {
      console.warn(
        `[wdio:e2e:${runLabel}] No video files were generated in ${resultsDir}. Skipping artifact assertions because WDIO_EXPECT_VIDEOS=${process.env.WDIO_EXPECT_VIDEOS ?? '0'}.`,
      )
      return
    }
    throw new Error(`No video files were generated in ${resultsDir}`)
  }

  await warnSmallFiles(mediaFiles, resultsDir, runLabel)
  await assertMediaIntegrity(
    mediaFiles,
    resultsDir,
    expectedCodec,
    expectedWidth,
    expectedHeight,
  )

  // Different tests can share a truncated prefix or lose the title entirely.
  // Never count two parts of one recording toward two expected tests.
  const matchedSlugs = new Set<string>()
  const missingTitles: string[] = []
  for (const title of expectedTitles) {
    const matches = createVideoTitleMatcher(
      title,
      maxSlugLength,
      mergeSegmentsEnabled,
      fileNameStyle,
    )
    const hasArtifact = mediaFiles.some((file) => {
      if (!matches(file)) {
        return false
      }
      const slug = file.replace(/(?:_part\d+)?\.(?:mp4|webm)$/u, '')
      if (matchedSlugs.has(slug)) {
        return false
      }
      matchedSlugs.add(slug)
      return true
    })
    if (!hasArtifact) {
      missingTitles.push(title)
    }
  }

  if (missingTitles.length > 0) {
    throw new Error(
      `Missing video artifacts for tests: ${missingTitles.join(', ')}`,
    )
  }

  if (mergeSegmentsEnabled && !segmentPartsKept) {
    const partArtifacts = mediaFiles.filter((file) => /_part\d+\./.test(file))
    if (partArtifacts.length > 0) {
      throw new Error(
        `Expected merged artifacts only, but found segment parts: ${partArtifacts.join(', ')}`,
      )
    }
  }

  console.log(
    `[wdio:e2e:${runLabel}] Verified ${mediaFiles.length} artifacts (style=${fileNameStyle}, merge=${mergeSegmentsEnabled}, expectVideos=${expectVideos}, dir=${resultsDir}).`,
  )
}

export const listVideoArtifacts = async (
  resultsDir: string,
): Promise<string[]> => {
  const files = await readdir(resultsDir).catch(() => [])
  return files
    .filter((file) => file.endsWith('.mp4') || file.endsWith('.webm'))
    .sort((a, b) => a.localeCompare(b))
}

export const assertStaticVideoReport = async (options: {
  resultsDir: string
  expectedTitles: string[]
  expectRetryOutcomes?: boolean
  runLabel: string
}): Promise<void> => {
  const reportPath = path.join(options.resultsDir, 'video-report.html')
  const report = await readFile(reportPath, 'utf8')
  const requiredMarkup = [
    'Content-Security-Policy',
    "default-src 'none'",
    'status-filter',
    'spec-filter',
    'browser-filter',
    'retry-filter',
    'search-filter',
    // `none` once a report holds more than 20 videos.
    '<video controls preload="',
  ]
  for (const markup of requiredMarkup) {
    if (!report.includes(markup)) {
      throw new Error(`Static report is missing required markup: ${markup}`)
    }
  }
  for (const title of options.expectedTitles) {
    if (!report.includes(title)) {
      throw new Error(`Static report is missing test outcome: ${title}`)
    }
  }
  if (/https?:\/\//u.test(report) || report.includes("'unsafe-inline'")) {
    throw new Error(
      'Static report must not depend on external or unsafe assets',
    )
  }
  if (!report.includes('src="./')) {
    throw new Error('Static report does not contain relative media links')
  }
  if (report.includes('aria-label="Report diagnostics"')) {
    throw new Error('Static report contains unexpected join diagnostics')
  }
  if (
    options.expectRetryOutcomes &&
    (!report.includes('data-retried="true"') ||
      !report.includes('data-status="failed"') ||
      !report.includes('data-status="passed"'))
  ) {
    throw new Error(
      'Static report does not contain the expected failed and passed retry outcomes',
    )
  }
  console.log(
    `[wdio:e2e:${options.runLabel}] Verified offline static report at ${reportPath}.`,
  )
}

export { toFileToken }
