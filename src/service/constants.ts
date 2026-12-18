import type { CaptureEncoding, LogLevel, OutputFormat } from '../types.js'

export interface ResolvedTranscodeOptions {
  readonly deleteOriginal: boolean
  readonly ffmpegArgs?: readonly string[]
}

export type { OutputFormat }

export interface ActiveSegment {
  recordingPath: string
  outputPath: string
  outputFormat: OutputFormat
  recordingFormat: OutputFormat
  transcode: boolean
  transcodeOptions: ResolvedTranscodeOptions
}

export interface DeferredTranscodeTask {
  kind: 'transcode'
  inputPath: string
  outputPath: string
  deleteOriginal: boolean
  ffmpegArgs?: string[]
  manifestEntryId?: string
}

export interface DeferredMergeTask {
  kind: 'merge'
  segmentPaths: string[]
  mergedPath: string
  deleteSegments: boolean
  transcodeToMp4?: {
    outputPath: string
    deleteOriginal: boolean
    ffmpegArgs?: string[]
  }
  manifestEntryId?: string
}

export type DeferredPostProcessTask = DeferredTranscodeTask | DeferredMergeTask

export interface MergeExecutionOptions {
  segmentPaths: string[]
  mergedPath: string
  deleteSegments: boolean
  writeFailureContext: string
  ffmpegOperation: string
  onPublished?: (outputPath: string) => void
}

export interface ResolvedRetryContext {
  explicitFrameworkRetry: number | undefined
  specFileRetryAttempt: number
  inferredEntityRetry: number | undefined
  effectiveRetryCount: number
}

export const SEGMENT_EXTENSION_TO_FORMAT: Record<string, OutputFormat> = {
  '.mp4': 'mp4',
  '.webm': 'webm',
}

export const WINDOW_SEGMENT_COMMANDS: Set<string> = new Set<string>([
  'switchWindow',
  'switchToWindow',
  'newWindow',
  'closeWindow',
])

export const ACTIVE_PAGE_TIMEOUT_MS = 2_000
export const ACTIVE_PAGE_POLL_MS = 50
export const SEGMENT_SWITCH_DELAY_MS = 50
export const RECORDER_STOP_TIMEOUT_MS = 5_000
// A file FFmpeg has just closed can stay locked on Windows for a moment, as
// when a scanner opens it. Deleting a discarded recording retries this often.
export const RECORDING_UNLINK_ATTEMPTS = 10
export const RECORDING_UNLINK_RETRY_MS = 50
export const FFMPEG_CHECK_TIMEOUT_MS = 5_000
export const FFMPEG_TERMINATION_GRACE_MS = 1_000
export const FFMPEG_TERMINATION_HELPER_TIMEOUT_MS = 500
export const WINDOWS_DEFAULT_MAX_FILENAME_LENGTH = 180
export const DEFAULT_MAX_FILENAME_LENGTH = 255
export const WINDOWS_MAX_PATH_LENGTH = 259
const MAX_PART_SUFFIX = '_part9999'
const UUID_EXAMPLE = '00000000-0000-0000-0000-000000000000'
export const SEGMENT_SUFFIX_MAX_LENGTH: number = `${MAX_PART_SUFFIX}.webm`
  .length
export const MIN_SLUG_LENGTH = 16
export const MIN_FILENAME_LENGTH: number =
  MIN_SLUG_LENGTH + SEGMENT_SUFFIX_MAX_LENGTH
// One path component: 255 bytes on ext4, APFS and overlayfs, 255 UTF-16 units
// on NTFS. Slugs are ASCII, so a name's length is its size in either.
export const FILE_NAME_COMPONENT_MAX_LENGTH = 255
// The longest name the service derives from a segment's slug is the atomic
// temporary of a collision-renamed part (`_run1000` is the last collision
// candidate), with the widest process ID a platform hands out:
// `.<slug>_run1000_part9999.wdio-<pid>-<uuid>.webm`. Reservations, frames
// files, spools and merge lists are shorter.
export const DERIVED_NAME_SUFFIX_MAX_LENGTH: number =
  `._run1000${MAX_PART_SUFFIX}.wdio-4294967295-${UUID_EXAMPLE}.webm`.length
export const MP4_DIRECT_PROBE_TIMEOUT_MS = 5_000
export const GLOBAL_RECORDING_SLOT_POLL_MS = 100
export const GLOBAL_RECORDING_SLOT_TIMEOUT_MS = 120_000
export const DEFAULT_RECORDING_START_TIMEOUT_MS = 2_500
export const DEFAULT_PUPPETEER_CONNECTION_TIMEOUT_MS = 10_000
// The one place `capture.encoding` defaults.
export const DEFAULT_CAPTURE_ENCODING: CaptureEncoding = 'live'
export const GLOBAL_RECORDING_SLOT_INVALID_STALE_MS = 5_000
export const GLOBAL_RECORDING_SLOT_DIR_NAME = '.wdio-video-global-slots'
// Under `outputDir`, one subdirectory per WDIO run holds deferred segments'
// frames until each is encoded or discarded.
export const SPOOL_DIR_NAME = '.wdio-video-spool'
// Relative to outputDir, including the run directory and per-segment UUID.
export const SPOOL_PATH_OVERHEAD: number =
  `${SPOOL_DIR_NAME}/${UUID_EXAMPLE}/${MAX_PART_SUFFIX}.${UUID_EXAMPLE}.mkv`
    .length
export const DEFAULT_OUTPUT_DIR = 'videos'
export const SERVICE_LOG_PREFIX = '[WdioPuppeteerVideoService]'

// The fast preset now applies to every profile. The `ci` profile additionally
// trades quality for smaller artifacts at CRF 28, and pins threads because
// several workers may transcode at once and libx264's default would let each
// one claim every core. These are appended after the defaults, so they win.
export const CI_TRANSCODE_FFMPEG_ARGS = ['-crf', '28', '-threads', '1'] as const

export const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  silent: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
  trace: 5,
}

export const LOG_METHOD_MAP: Record<string, (...args: unknown[]) => void> = {
  error: console.error,
  warn: console.warn,
  info: console.info,
}
