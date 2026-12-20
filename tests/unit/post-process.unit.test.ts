import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ResolvedTranscodeOptions } from '../../src/service/constants.js'
import {
  buildConcatMergeArgs,
  buildH264TranscodeArgs,
  buildMediaValidationArgs,
  createDeferredMergeTask,
  createDeferredTranscodeTask,
  mergeSegmentPathsToOutput,
  resolveTimestampPassthroughArgs,
} from '../../src/service/post-process.js'

describe('post-process helpers', () => {
  const tempDirs: string[] = []
  const transcodeOptions: ResolvedTranscodeOptions = {
    deleteOriginal: true,
    ffmpegArgs: ['-preset', 'slow'],
  }

  afterEach(async () => {
    await Promise.all(
      tempDirs.map((tempDir) =>
        fs.rm(tempDir, { recursive: true, force: true }).catch(() => {
          /* best-effort cleanup */
        }),
      ),
    )
    tempDirs.length = 0
  })

  it('creates deferred transcode tasks with optional ffmpeg args', () => {
    expect(
      createDeferredTranscodeTask(
        'segment_part1.webm',
        'segment_part1.mp4',
        transcodeOptions,
      ),
    ).toEqual({
      kind: 'transcode',
      inputPath: 'segment_part1.webm',
      outputPath: 'segment_part1.mp4',
      deleteOriginal: true,
      ffmpegArgs: ['-preset', 'slow'],
    })
  })

  it('creates deferred merge tasks that transcode merged webm output to mp4', () => {
    const task = createDeferredMergeTask({
      deleteSegments: true,
      getMergedOutputPath: (format) => `merged.${format}`,
      mergedFormat: 'webm',
      outputFormat: 'mp4',
      segmentPaths: ['part1.webm', 'part2.webm'],
      shouldTranscodeMergedOutput: true,
      transcodeOptions,
    })

    expect(task).toEqual({
      kind: 'merge',
      segmentPaths: ['part1.webm', 'part2.webm'],
      mergedPath: 'merged.webm',
      deleteSegments: true,
      transcodeToMp4: {
        outputPath: 'merged.mp4',
        deleteOriginal: true,
        ffmpegArgs: ['-preset', 'slow'],
      },
    })
  })

  it('creates deferred merge tasks without transcode when merge output is final', () => {
    const task = createDeferredMergeTask({
      deleteSegments: false,
      getMergedOutputPath: (format) => `merged.${format}`,
      mergedFormat: 'mp4',
      outputFormat: 'mp4',
      segmentPaths: ['part1.mp4'],
      shouldTranscodeMergedOutput: false,
      transcodeOptions: {
        deleteOriginal: false,
      },
    })

    expect(task).toEqual({
      kind: 'merge',
      segmentPaths: ['part1.mp4'],
      mergedPath: 'merged.mp4',
      deleteSegments: false,
    })
  })

  it.each([
    ['4.4.2-0ubuntu0.22.04.1', ['-vsync', 'passthrough']],
    ['5.0.1', ['-vsync', 'passthrough']],
    ['5.1', ['-fps_mode', 'passthrough']],
    ['6.1.1-essentials_build-www.gyan.dev', ['-fps_mode', 'passthrough']],
    ['7.0.2-static', ['-fps_mode', 'passthrough']],
    ['n9.0.2-3-ga5923073bf-20260924', ['-fps_mode', 'passthrough']],
    // Development builds report a revision, not a release.
    ['N-112345-gabcdef0123', ['-fps_mode', 'passthrough']],
    [undefined, ['-fps_mode', 'passthrough']],
  ])(
    'keeps frame timestamps with the spelling FFmpeg %s accepts',
    (version, args) => {
      // FFmpeg 5.1 added -fps_mode and 9.0 removed -vsync.
      expect(resolveTimestampPassthroughArgs(version)).toEqual(args)
    },
  )

  it('builds H.264 transcode args with custom ffmpeg args before the output path', () => {
    expect(
      buildH264TranscodeArgs('input.webm', 'output.mp4', ['-preset', 'slow']),
    ).toEqual([
      '-n',
      '-i',
      path.resolve('input.webm'),
      '-an',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-vf',
      'pad=ceil(iw/2)*2:ceil(ih/2)*2',
      '-fps_mode',
      'passthrough',
      '-bf',
      '0',
      '-preset',
      'veryfast',
      '-crf',
      '23',
      // Configured arguments come last, so FFmpeg resolves this to `slow`.
      '-preset',
      'slow',
      path.resolve('output.mp4'),
    ])
  })

  it('applies a fast preset and CRF when nothing is configured', () => {
    // Otherwise libx264 falls back to `preset medium` at `crf 23`: the most
    // expensive single step in the pipeline, for quality a test recording
    // does not need. Only the `ci` profile used to avoid it.
    expect(
      buildH264TranscodeArgs('input.webm', 'output.mp4', undefined),
    ).toEqual([
      '-n',
      '-i',
      path.resolve('input.webm'),
      '-an',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-vf',
      'pad=ceil(iw/2)*2:ceil(ih/2)*2',
      '-fps_mode',
      'passthrough',
      '-bf',
      '0',
      '-preset',
      'veryfast',
      '-crf',
      '23',
      path.resolve('output.mp4'),
    ])
  })

  it('builds concat merge args with the concat list ahead of the output path', () => {
    expect(
      buildConcatMergeArgs('merge_concat.txt', 'merged_output.webm'),
    ).toEqual([
      '-v',
      'error',
      '-xerror',
      '-n',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      path.resolve('merge_concat.txt'),
      '-c',
      'copy',
      path.resolve('merged_output.webm'),
    ])
  })

  it.each(['-f', 'ci:1'])(
    'passes FFmpeg absolute file paths under %s',
    (directory) => {
      // A relative name starting with `-` reads as an option, one with a colon
      // as a protocol.
      const file = (name: string): string => `${directory}/${name}`
      const absolute = (name: string): string => path.resolve(file(name))

      const transcode = buildH264TranscodeArgs(
        file('input.webm'),
        file('output.mp4'),
        undefined,
      )
      expect(transcode.at(2)).toBe(absolute('input.webm'))
      expect(transcode.at(-1)).toBe(absolute('output.mp4'))
      const merge = buildConcatMergeArgs(file('list.txt'), file('merged.webm'))
      expect(merge.at(9)).toBe(absolute('list.txt'))
      expect(merge.at(-1)).toBe(absolute('merged.webm'))
      expect(buildMediaValidationArgs(file('candidate.mp4')).at(4)).toBe(
        absolute('candidate.mp4'),
      )
    },
  )

  it('builds a full video decode validation command', () => {
    expect(buildMediaValidationArgs('candidate.mp4')).toEqual([
      '-v',
      'error',
      '-xerror',
      '-i',
      path.resolve('candidate.mp4'),
      '-map',
      '0:v:0',
      '-f',
      'null',
      '-',
    ])
  })

  it('copies a single segment when deleteSegments is disabled', async () => {
    const tempDir = await createTempDir(tempDirs)
    const segmentPath = path.join(tempDir, 'part1.webm')
    const mergedPath = path.join(tempDir, 'merged.webm')

    await fs.writeFile(segmentPath, 'segment-data', 'utf8')

    await expect(
      mergeSegmentPathsToOutput({
        deleteSegments: false,
        ffmpegOperation: 'segment merge',
        mergedPath,
        outputDir: tempDir,
        runFfmpeg: async () => true,
        segmentPaths: [segmentPath],
        warn: vi.fn(),
        writeFailureContext: 'segment merge',
      }),
    ).resolves.toBe(mergedPath)

    await expect(fs.readFile(mergedPath, 'utf8')).resolves.toBe('segment-data')
    await expect(fs.readFile(segmentPath, 'utf8')).resolves.toBe('segment-data')
  })

  it('moves a single segment when deleteSegments is enabled', async () => {
    const tempDir = await createTempDir(tempDirs)
    const segmentPath = path.join(tempDir, 'part1.webm')
    const mergedPath = path.join(tempDir, 'merged.webm')

    await fs.writeFile(segmentPath, 'segment-data', 'utf8')

    await expect(
      mergeSegmentPathsToOutput({
        deleteSegments: true,
        ffmpegOperation: 'segment merge',
        mergedPath,
        outputDir: tempDir,
        runFfmpeg: async () => true,
        segmentPaths: [segmentPath],
        warn: vi.fn(),
        writeFailureContext: 'segment merge',
      }),
    ).resolves.toBe(mergedPath)

    await expect(fs.readFile(mergedPath, 'utf8')).resolves.toBe('segment-data')
    await expect(fs.stat(segmentPath)).rejects.toThrow()
  })

  it('merges multiple segments via ffmpeg and cleans up concat input files', async () => {
    const tempDir = await createTempDir(tempDirs)
    const mergedPath = path.join(tempDir, 'merged.webm')
    const segmentPaths = [
      path.join(tempDir, 'part1.webm'),
      path.join(tempDir, 'part2.webm'),
    ]
    const writtenConcatLists: string[] = []
    await Promise.all(
      segmentPaths.map((segmentPath, index) =>
        fs.writeFile(segmentPath, `segment-${index + 1}`, 'utf8'),
      ),
    )

    const runFfmpeg = vi.fn(
      async (
        args: string[],
        operation: string,
        options?: { errorOnly?: boolean },
      ) => {
        if (operation === 'segment merge validation') {
          expect(options).toEqual({ errorOnly: true })
          return true
        }
        expect(operation).toBe('segment merge')
        expect(options).toEqual({ errorOnly: true })

        const concatListPath = args[9]
        expect(concatListPath).toBeDefined()
        if (!concatListPath) {
          return false
        }

        writtenConcatLists.push(concatListPath)
        await expect(fs.readFile(concatListPath, 'utf8')).resolves.toContain(
          "file '",
        )
        const temporaryPath = args.at(-1)
        expect(temporaryPath).toBeDefined()
        if (!temporaryPath) {
          return false
        }
        await fs.writeFile(temporaryPath, 'merged-data', 'utf8')

        expect(args).toEqual(
          buildConcatMergeArgs(concatListPath, temporaryPath),
        )
        return true
      },
    )

    await expect(
      mergeSegmentPathsToOutput({
        deleteSegments: true,
        ffmpegOperation: 'segment merge',
        mergedPath,
        outputDir: tempDir,
        runFfmpeg,
        segmentPaths,
        warn: vi.fn(),
        writeFailureContext: 'segment merge',
      }),
    ).resolves.toBe(mergedPath)

    expect(runFfmpeg).toHaveBeenCalledTimes(2)
    await expect(fs.readFile(mergedPath, 'utf8')).resolves.toBe('merged-data')
    await Promise.all(
      segmentPaths.map((segmentPath) =>
        expect(fs.stat(segmentPath)).rejects.toThrow(),
      ),
    )
    await Promise.all(
      writtenConcatLists.map((concatListPath) =>
        expect(fs.stat(concatListPath)).rejects.toThrow(),
      ),
    )
  })

  it('removes partial merged output after ffmpeg failure', async () => {
    const tempDir = await createTempDir(tempDirs)
    const mergedPath = path.join(tempDir, 'merged.webm')
    const segmentPaths = [
      path.join(tempDir, 'part1.webm'),
      path.join(tempDir, 'part2.webm'),
    ]
    await Promise.all(
      segmentPaths.map((segmentPath) =>
        fs.writeFile(segmentPath, 'segment-data', 'utf8'),
      ),
    )

    const merged = await mergeSegmentPathsToOutput({
      deleteSegments: true,
      ffmpegOperation: 'segment merge',
      mergedPath,
      outputDir: tempDir,
      runFfmpeg: async (args) => {
        const temporaryPath = args.at(-1)
        if (temporaryPath) {
          await fs.writeFile(temporaryPath, 'partial', 'utf8')
        }
        return false
      },
      segmentPaths,
      warn: vi.fn(),
      writeFailureContext: 'segment merge',
    })

    expect(merged).toBeUndefined()
    await expect(fs.stat(mergedPath)).rejects.toThrow()
    await Promise.all(
      segmentPaths.map((segmentPath) =>
        expect(fs.readFile(segmentPath, 'utf8')).resolves.toBe('segment-data'),
      ),
    )
    await expect(fs.readdir(tempDir)).resolves.not.toContainEqual(
      expect.stringContaining('_concat_'),
    )
  })

  it('uses unique concat input paths for concurrent merge attempts', async () => {
    const tempDir = await createTempDir(tempDirs)
    const mergedPath = path.join(tempDir, 'merged.webm')
    const segmentPaths = [
      path.join(tempDir, 'part1.webm'),
      path.join(tempDir, 'part2.webm'),
    ]
    const concatListPaths = new Set<string>()
    await Promise.all(
      segmentPaths.map((segmentPath, index) =>
        fs.writeFile(segmentPath, `segment-${index + 1}`, 'utf8'),
      ),
    )

    const runFfmpeg = vi.fn(async (args: string[]) => {
      const concatListPath = args[args.indexOf('-i') + 1]
      expect(concatListPath).toBeDefined()
      if (concatListPath) {
        concatListPaths.add(concatListPath)
      }
      return false
    })

    await Promise.all([
      mergeSegmentPathsToOutput({
        deleteSegments: false,
        ffmpegOperation: 'segment merge',
        mergedPath,
        outputDir: tempDir,
        runFfmpeg,
        segmentPaths,
        warn: vi.fn(),
        writeFailureContext: 'segment merge',
      }),
      mergeSegmentPathsToOutput({
        deleteSegments: false,
        ffmpegOperation: 'segment merge',
        mergedPath,
        outputDir: tempDir,
        runFfmpeg,
        segmentPaths,
        warn: vi.fn(),
        writeFailureContext: 'segment merge',
      }),
    ])

    expect(runFfmpeg).toHaveBeenCalledTimes(2)
    expect(concatListPaths.size).toBe(2)
  })

  it('warns and returns false when it cannot write the concat input list', async () => {
    const tempDir = await createTempDir(tempDirs)
    const outputDirPath = path.join(tempDir, 'blocked-output-dir')
    const warn = vi.fn()

    await fs.writeFile(outputDirPath, 'not-a-directory', 'utf8')

    await expect(
      mergeSegmentPathsToOutput({
        deleteSegments: false,
        ffmpegOperation: 'segment merge',
        mergedPath: path.join(tempDir, 'merged.webm'),
        outputDir: outputDirPath,
        runFfmpeg: vi.fn(async () => true),
        segmentPaths: [
          path.join(tempDir, 'part1.webm'),
          path.join(tempDir, 'part2.webm'),
        ],
        warn,
        writeFailureContext: 'deferred merge',
      }),
    ).resolves.toBeUndefined()

    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toContain(
      'Failed to write deferred merge input list',
    )
  })
})

const createTempDir = async (tempDirs: string[]): Promise<string> => {
  const tempDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'wdio-video-post-process-unit-'),
  )
  tempDirs.push(tempDir)
  return tempDir
}
