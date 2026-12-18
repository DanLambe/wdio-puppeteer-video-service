import path from 'node:path'
import type {
  CaptureEncoding,
  ProcessingMergeOptions,
  ProcessingTranscodeOptions,
} from '../types.js'
import {
  DEFAULT_CAPTURE_ENCODING,
  DEFAULT_MAX_FILENAME_LENGTH,
  DEFAULT_OUTPUT_DIR,
  DERIVED_NAME_SUFFIX_MAX_LENGTH,
  FILE_NAME_COMPONENT_MAX_LENGTH,
  MIN_FILENAME_LENGTH,
  MIN_SLUG_LENGTH,
  SEGMENT_SUFFIX_MAX_LENGTH,
  SERVICE_LOG_PREFIX,
  SPOOL_PATH_OVERHEAD,
  WINDOWS_DEFAULT_MAX_FILENAME_LENGTH,
  WINDOWS_MAX_PATH_LENGTH,
} from './constants.js'

/**
 * Centralized option/input normalization to keep constructor logic predictable.
 */

export const normalizeOutputDir = (outputDir: string | undefined): string => {
  const trimmed = outputDir?.trim()
  if (!trimmed) {
    return DEFAULT_OUTPUT_DIR
  }
  return trimmed
}

export const normalizeOptionalDir = (
  dirPath: string | undefined,
): string | undefined => {
  const trimmed = dirPath?.trim()
  if (!trimmed) {
    return undefined
  }
  return trimmed
}

export const normalizeBoolean = (
  value: boolean | undefined,
  fallback = false,
): boolean => {
  if (typeof value !== 'boolean') {
    return fallback
  }

  return value
}

export const normalizeTranscodeOptions = (
  options: ProcessingTranscodeOptions | undefined,
): ProcessingTranscodeOptions => {
  const optionRecord = toRecord(options)
  const normalizedOptions: ProcessingTranscodeOptions = {
    deleteOriginal: normalizeBoolean(
      optionRecord?.deleteOriginal as boolean | undefined,
      true,
    ),
  }

  const enabled = optionRecord?.enabled
  if (typeof enabled === 'boolean') {
    normalizedOptions.enabled = enabled
  }

  const ffmpegArgs = normalizeStringList(optionRecord?.ffmpegArgs)
  if (ffmpegArgs !== undefined) {
    normalizedOptions.ffmpegArgs = ffmpegArgs
  }

  return normalizedOptions
}

export const normalizeMergeOptions = (
  options: ProcessingMergeOptions | undefined,
): ProcessingMergeOptions => {
  const optionRecord = toRecord(options)
  const normalizedOptions: ProcessingMergeOptions = {
    deleteSegments: normalizeBoolean(
      optionRecord?.deleteSegments as boolean | undefined,
      true,
    ),
  }

  const enabled = optionRecord?.enabled
  if (typeof enabled === 'boolean') {
    normalizedOptions.enabled = enabled
  }

  return normalizedOptions
}

export const normalizePatternList = (
  patterns: readonly string[] | undefined,
): string[] => {
  if (!Array.isArray(patterns) || patterns.length === 0) {
    return []
  }

  const normalizedPatterns: string[] = []
  const seen = new Set<string>()
  for (const pattern of patterns) {
    if (typeof pattern !== 'string') {
      continue
    }
    const trimmedPattern = pattern.trim().toLowerCase()
    if (!trimmedPattern || seen.has(trimmedPattern)) {
      continue
    }
    seen.add(trimmedPattern)
    normalizedPatterns.push(trimmedPattern)
  }

  return normalizedPatterns
}

export const normalizeCandidateValue = (value: string | undefined): string => {
  return (value ?? '').trim().toLowerCase()
}

export const toNonEmptyString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') {
    return undefined
  }

  const trimmed = value.trim()
  if (!trimmed) {
    return undefined
  }

  return trimmed
}

export const describeError = (error: unknown): string => {
  if (error instanceof Error) {
    return error.message
  }
  if (typeof error === 'string') {
    return error
  }
  return String(error)
}

interface FilenamePathOptions {
  maxFileNameLength?: number
  outputDir?: string
  captureEncoding?: CaptureEncoding | undefined
}

export const getEffectiveMaxFilenameLength = (
  options: FilenamePathOptions,
  platform: NodeJS.Platform = process.platform,
): number => {
  const platformDefault =
    platform === 'win32'
      ? WINDOWS_DEFAULT_MAX_FILENAME_LENGTH
      : DEFAULT_MAX_FILENAME_LENGTH
  const requested = options.maxFileNameLength ?? platformDefault
  const configuredMax = Number.isFinite(requested)
    ? Math.max(MIN_FILENAME_LENGTH, Math.floor(requested))
    : platformDefault

  const windows = platform === 'win32'
  const paths = windows ? path.win32 : path.posix
  const directory = paths.resolve(normalizeOutputDir(options.outputDir))
  const tooLong = directory
    .split(paths.sep)
    .some(
      (part) =>
        (windows ? part.length : Buffer.byteLength(part, 'utf8')) >
        FILE_NAME_COMPONENT_MAX_LENGTH,
    )
  if (tooLong) {
    const unit = windows ? 'UTF-16 code units' : 'bytes in UTF-8'
    throw new TypeError(
      `${SERVICE_LOG_PREFIX} An outputDir component exceeds ${FILE_NAME_COMPONENT_MAX_LENGTH} ${unit}. Choose a shorter directory name.`,
    )
  }
  if (!windows) {
    return configuredMax
  }

  // The widest collision temporary also covers the reservation and frames file.
  // A deferred spool lives two directories deeper. Keep compact names when
  // only a long-path-aware Windows installation can accommodate the result.
  const encoding = options.captureEncoding ?? DEFAULT_CAPTURE_ENCODING
  const overhead =
    encoding === 'live'
      ? DERIVED_NAME_SUFFIX_MAX_LENGTH
      : Math.max(DERIVED_NAME_SUFFIX_MAX_LENGTH, SPOOL_PATH_OVERHEAD)
  const prefix = path.win32.join(directory, path.win32.sep)
  const remaining = WINDOWS_MAX_PATH_LENGTH - prefix.length - overhead
  return Math.min(
    configuredMax,
    Math.max(MIN_SLUG_LENGTH, remaining) + SEGMENT_SUFFIX_MAX_LENGTH,
  )
}

export const computeMaxSlugLength = (
  options: FilenamePathOptions,
  platform: NodeJS.Platform = process.platform,
): number => {
  const effectiveMaxFilenameLength = getEffectiveMaxFilenameLength(
    options,
    platform,
  )
  // The segment fits the configured length, and every name derived from it,
  // such as an atomic temporary, still fits one path component.
  return Math.min(
    effectiveMaxFilenameLength - SEGMENT_SUFFIX_MAX_LENGTH,
    FILE_NAME_COMPONENT_MAX_LENGTH - DERIVED_NAME_SUFFIX_MAX_LENGTH,
  )
}

const normalizeStringList = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) {
    return undefined
  }

  return value.filter(
    (entry): entry is string =>
      typeof entry === 'string' && entry.trim().length > 0,
  )
}

const toRecord = (value: unknown): Record<string, unknown> | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }

  return value as Record<string, unknown>
}
