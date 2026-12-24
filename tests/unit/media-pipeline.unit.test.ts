import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type FileSystemBoundary,
  nodeFileSystem,
  nodeProcess,
} from '../../src/service/boundaries.js'
import type { MergeExecutionOptions } from '../../src/service/constants.js'
import { FfmpegCloseUnconfirmedError } from '../../src/service/ffmpeg-outcome.js'
import {
  type RunFfmpegOptions,
  runFfmpeg,
} from '../../src/service/ffmpeg-runner.js'
import {
  MediaPipeline,
  type MediaPipelineRuntime,
} from '../../src/service/media-pipeline.js'
import type { FailurePolicy, LogLevel } from '../../src/types.js'

type RunHandler = (
  args: string[],
  operation: string,
  options?: Pick<RunFfmpegOptions, 'errorOnly'>,
) => Promise<boolean>

class FakeMediaRuntime implements MediaPipelineRuntime {
  // Deliberately not the default spelling, to show the runtime's choice is used.
  readonly timestampPassthroughArgs: readonly string[] = [
    '-vsync',
    'passthrough',
  ]
  readonly operations: Array<Readonly<{ args: string[]; operation: string }>> =
    []
  readonly slotOperations: string[] = []
  runHandler: RunHandler = async () => true
  slotAvailable = true

  async run(
    args: string[],
    operation: string,
    options?: Pick<RunFfmpegOptions, 'errorOnly'>,
  ): Promise<boolean> {
    this.operations.push({ args: [...args], operation })
    return this.runHandler(args, operation, options)
  }

  async withPostProcessSlot<T>(
    operation: string,
    task: () => Promise<T>,
  ): Promise<T | undefined> {
    this.slotOperations.push(operation)
    if (!this.slotAvailable) {
      return undefined
    }
    return task()
  }
}

interface PipelineHarness {
  readonly logEntries: Array<
    Readonly<{ details?: unknown; level: LogLevel; message: string }>
  >
  readonly pipeline: MediaPipeline
  readonly runtime: FakeMediaRuntime
}

describe('MediaPipeline', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    vi.restoreAllMocks()
    await Promise.all(
      tempDirs.map((tempDir) =>
        fs.rm(tempDir, { recursive: true, force: true }).catch(() => {
          /* best-effort test cleanup */
        }),
      ),
    )
    tempDirs.length = 0
  })

  it('transcodes, validates, atomically publishes, and only then deletes the source', async () => {
    const tempDir = await createTempDir(tempDirs)
    const inputPath = path.join(tempDir, 'recording.webm')
    const outputPath = path.join(tempDir, 'recording.mp4')
    await fs.writeFile(inputPath, 'source-media', 'utf8')
    const harness = createHarness(tempDir)
    let temporaryPath: string | undefined

    harness.runtime.runHandler = async (args, operation) => {
      if (operation === 'transcode') {
        temporaryPath = args.at(-1)
        expect(temporaryPath).toBeDefined()
        expect(args).toEqual([
          '-n',
          '-i',
          inputPath,
          '-an',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-vf',
          'pad=ceil(iw/2)*2:ceil(ih/2)*2',
          '-vsync',
          'passthrough',
          '-bf',
          '0',
          '-preset',
          'veryfast',
          '-crf',
          '23',
          // Configured arguments come last and win.
          '-preset',
          'slow',
          temporaryPath,
        ])
        await fs.writeFile(temporaryPath ?? '', 'verified-media', 'utf8')
        return true
      }

      expect(operation).toBe('transcode validation')
      expect(args).toEqual([
        '-v',
        'error',
        '-xerror',
        '-i',
        temporaryPath,
        '-map',
        '0:v:0',
        '-f',
        'null',
        '-',
      ])
      await expect(fs.readFile(inputPath, 'utf8')).resolves.toBe('source-media')
      await expect(fs.stat(outputPath)).rejects.toThrow()
      return true
    }

    await expect(
      harness.pipeline.transcode({
        deleteOriginal: true,
        ffmpegArgs: ['-preset', 'slow'],
        inputPath,
        outputPath,
      }),
    ).resolves.toBe(outputPath)

    expect(harness.runtime.slotOperations).toEqual(['transcode'])
    expect(
      harness.runtime.operations.map(({ operation }) => operation),
    ).toEqual(['transcode', 'transcode validation'])
    await expect(fs.readFile(outputPath, 'utf8')).resolves.toBe(
      'verified-media',
    )
    await expect(fs.stat(inputPath)).rejects.toThrow()
    if (temporaryPath) {
      await expect(fs.stat(temporaryPath)).rejects.toThrow()
    }
  })

  it('keeps a verified publication when best-effort source deletion fails', async () => {
    const tempDir = await createTempDir(tempDirs)
    const inputPath = path.join(tempDir, 'recording.webm')
    const outputPath = path.join(tempDir, 'recording.mp4')
    await fs.writeFile(inputPath, 'source-media', 'utf8')
    const unlinkAttempts: string[] = []
    const fileSystem: FileSystemBoundary = {
      ...nodeFileSystem,
      async unlink(filePath): Promise<void> {
        unlinkAttempts.push(filePath)
        throw new Error('injected source cleanup failure')
      },
    }
    const harness = createHarness(tempDir, 'warn', fileSystem)

    harness.runtime.runHandler = async (args, operation) => {
      if (operation === 'transcode') {
        const temporaryPath = args.at(-1)
        expect(temporaryPath).toBeDefined()
        await fs.writeFile(temporaryPath ?? '', 'verified-media', 'utf8')
      }
      return true
    }

    await expect(
      harness.pipeline.transcode({
        deleteOriginal: true,
        inputPath,
        outputPath,
      }),
    ).resolves.toBe(outputPath)

    expect(unlinkAttempts).toEqual([inputPath])
    expect(
      harness.logEntries.some(({ message }) =>
        message.includes('injected source cleanup failure'),
      ),
    ).toBe(true)
    await expect(fs.readFile(outputPath, 'utf8')).resolves.toBe(
      'verified-media',
    )
    await expect(fs.readFile(inputPath, 'utf8')).resolves.toBe('source-media')
  })

  it.each(['transcode', 'merge'])(
    'preserves %s sources after a zero-exit validation with earlier errors',
    async (kind) => {
      const tempDir = await createTempDir(tempDirs)
      const inputPath = path.join(tempDir, 'source.webm')
      const outputPath = path.join(tempDir, 'recording.mp4')
      await fs.writeFile(inputPath, 'source')
      const harness = createHarness(tempDir)
      const runs: boolean[] = []
      harness.runtime.runHandler = async (args, operation, options) => {
        const child = Object.assign(new EventEmitter(), {
          kill: () => true,
          stderr: new PassThrough(),
        })
        const result = runFfmpeg(
          {
            args,
            available: true,
            ffmpegPath: 'ffmpeg',
            log: () => {},
            markUnavailable: () => {},
            operation,
            timeoutMs: 0,
            warnMissing: () => {},
            ...options,
          },
          { spawnProcess: () => child },
        )
        if (operation === 'transcode') {
          await fs.writeFile(args.at(-1) ?? '', 'candidate')
          child.stderr.write('custom informational output')
        } else {
          child.stderr.write('VP9 decoder error')
          child.stderr.write(' '.repeat(40_000))
        }
        child.emit('close', 0)
        runs.push(await result)
        return result
      }
      const published =
        kind === 'merge'
          ? await harness.pipeline.merge(
              createMergeRequest([inputPath], outputPath, true),
            )
          : await harness.pipeline.transcode({
              deleteOriginal: true,
              ffmpegArgs: ['-v', 'info'],
              inputPath,
              outputPath,
            })
      expect(runs).toEqual(kind === 'merge' ? [false] : [true, false])
      expect(published).toBeUndefined()
      await expect(fs.readdir(tempDir)).resolves.toEqual(['source.webm'])
    },
  )

  it('keeps the concat list, sources and candidate while a merge may still be running', async () => {
    const tempDir = await createTempDir(tempDirs)
    const segmentPaths = ['first.webm', 'second.webm'].map((name) =>
      path.join(tempDir, name),
    )
    const mergedPath = path.join(tempDir, 'merged.webm')
    await Promise.all(segmentPaths.map((file) => fs.writeFile(file, 'segment')))
    const harness = createHarness(tempDir)
    let concat = ''
    let candidate = ''
    harness.runtime.runHandler = async (args, operation) => {
      concat = args[args.indexOf('-i') + 1] ?? ''
      candidate = args.at(-1) ?? ''
      await fs.writeFile(candidate, 'in flight')
      throw new FfmpegCloseUnconfirmedError(operation)
    }
    await expect(
      harness.pipeline.merge(
        createMergeRequest(segmentPaths, mergedPath, true),
      ),
    ).resolves.toBeUndefined()
    await expect(fs.stat(mergedPath)).rejects.toMatchObject({ code: 'ENOENT' })
    for (const file of [...segmentPaths, candidate, concat]) {
      await expect(fs.stat(file)).resolves.toBeDefined()
    }
    expect(
      harness.logEntries.some(({ message }) => message.includes(concat)),
    ).toBe(true)
  })

  it('retries sharing violations on the concat list and verified merge sources', async () => {
    const tempDir = await createTempDir(tempDirs)
    const segmentPaths = ['first.webm', 'second.webm'].map((name) =>
      path.join(tempDir, name),
    )
    const mergedPath = path.join(tempDir, 'merged.webm')
    await Promise.all(segmentPaths.map((file) => fs.writeFile(file, 'segment')))
    const failedOnce = new Set<string>()
    const harness = createHarness(tempDir, 'warn', {
      ...nodeFileSystem,
      unlink: async (file) => {
        if (!failedOnce.has(file)) {
          failedOnce.add(file)
          throw Object.assign(new Error('locked'), { code: 'EPERM' })
        }
        await fs.unlink(file)
      },
    })
    harness.runtime.runHandler = async (args, operation) => {
      if (operation === 'segment merge') {
        await fs.writeFile(args.at(-1) ?? '', 'merged')
      }
      return true
    }
    await expect(
      harness.pipeline.merge(
        createMergeRequest(segmentPaths, mergedPath, true),
      ),
    ).resolves.toBe(mergedPath)
    expect(failedOnce.size).toBe(3)
    await expect(fs.readdir(tempDir)).resolves.toEqual(['merged.webm'])
  })

  it('preserves the source and removes partial output when transcode production fails', async () => {
    const tempDir = await createTempDir(tempDirs)
    const inputPath = path.join(tempDir, 'recording.webm')
    const outputPath = path.join(tempDir, 'recording.mp4')
    await fs.writeFile(inputPath, 'source-media', 'utf8')
    const harness = createHarness(tempDir)
    let temporaryPath: string | undefined

    harness.runtime.runHandler = async (args, operation) => {
      expect(operation).toBe('transcode')
      temporaryPath = args.at(-1)
      expect(temporaryPath).toBeDefined()
      await fs.writeFile(temporaryPath ?? '', 'partial-media', 'utf8')
      return false
    }

    await expect(
      harness.pipeline.transcode({
        deleteOriginal: true,
        inputPath,
        outputPath,
      }),
    ).resolves.toBeUndefined()

    expect(harness.runtime.operations).toHaveLength(1)
    await expect(fs.readFile(inputPath, 'utf8')).resolves.toBe('source-media')
    await expect(fs.stat(outputPath)).rejects.toThrow()
    if (temporaryPath) {
      await expect(fs.stat(temporaryPath)).rejects.toThrow()
    }
  })

  it('preserves the source and removes the candidate when validation fails', async () => {
    const tempDir = await createTempDir(tempDirs)
    const inputPath = path.join(tempDir, 'recording.webm')
    const outputPath = path.join(tempDir, 'recording.mp4')
    await fs.writeFile(inputPath, 'source-media', 'utf8')
    const harness = createHarness(tempDir)
    let temporaryPath: string | undefined

    harness.runtime.runHandler = async (args, operation) => {
      if (operation === 'transcode') {
        temporaryPath = args.at(-1)
        expect(temporaryPath).toBeDefined()
        await fs.writeFile(temporaryPath ?? '', 'corrupt-media', 'utf8')
        return true
      }
      expect(operation).toBe('transcode validation')
      return false
    }

    await expect(
      harness.pipeline.transcode({
        deleteOriginal: true,
        inputPath,
        outputPath,
      }),
    ).resolves.toBeUndefined()

    await expect(fs.readFile(inputPath, 'utf8')).resolves.toBe('source-media')
    await expect(fs.stat(outputPath)).rejects.toThrow()
    if (temporaryPath) {
      await expect(fs.stat(temporaryPath)).rejects.toThrow()
    }
    expect(
      harness.logEntries.some(({ message }) => message.includes('corrupt')),
    ).toBe(true)
  })

  it('publishes to a collision-safe path without overwriting an existing artifact', async () => {
    const tempDir = await createTempDir(tempDirs)
    const inputPath = path.join(tempDir, 'recording.webm')
    const outputPath = path.join(tempDir, 'recording.mp4')
    const collisionPath = path.join(tempDir, 'recording_run2.mp4')
    await Promise.all([
      fs.writeFile(inputPath, 'source-media', 'utf8'),
      fs.writeFile(outputPath, 'existing-media', 'utf8'),
    ])
    const harness = createHarness(tempDir)

    harness.runtime.runHandler = async (args, operation) => {
      if (operation === 'transcode') {
        const temporaryPath = args.at(-1)
        expect(temporaryPath).toBeDefined()
        await fs.writeFile(temporaryPath ?? '', 'new-media', 'utf8')
      }
      return true
    }

    await expect(
      harness.pipeline.transcode({
        deleteOriginal: false,
        inputPath,
        outputPath,
      }),
    ).resolves.toBe(collisionPath)

    await expect(fs.readFile(outputPath, 'utf8')).resolves.toBe(
      'existing-media',
    )
    await expect(fs.readFile(collisionPath, 'utf8')).resolves.toBe('new-media')
    await expect(fs.readFile(inputPath, 'utf8')).resolves.toBe('source-media')
  })

  it('merges and validates segments before deleting their sources', async () => {
    const tempDir = await createTempDir(tempDirs)
    const segmentPaths = [
      path.join(tempDir, 'recording_part1.webm'),
      path.join(tempDir, 'recording_part2.webm'),
    ]
    const mergedPath = path.join(tempDir, 'recording.webm')
    await Promise.all(
      segmentPaths.map((segmentPath, index) =>
        fs.writeFile(segmentPath, `segment-${(index + 1).toString()}`, 'utf8'),
      ),
    )
    const harness = createHarness(tempDir)

    harness.runtime.runHandler = async (args, operation) => {
      if (operation === 'segment merge') {
        const concatListPath = args[args.indexOf('-i') + 1]
        const temporaryPath = args.at(-1)
        expect(concatListPath).toBeDefined()
        expect(temporaryPath).toBeDefined()
        const concatList = await fs.readFile(concatListPath ?? '', 'utf8')
        expect(concatList).toContain(segmentPaths[0]?.replaceAll('\\', '/'))
        expect(concatList).toContain(segmentPaths[1]?.replaceAll('\\', '/'))
        await fs.writeFile(temporaryPath ?? '', 'merged-media', 'utf8')
        return true
      }

      expect(operation).toBe('segment merge validation')
      await Promise.all(
        segmentPaths.map((segmentPath) =>
          expect(fs.stat(segmentPath)).resolves.toBeDefined(),
        ),
      )
      return true
    }

    await expect(
      harness.pipeline.merge(
        createMergeRequest(segmentPaths, mergedPath, true),
      ),
    ).resolves.toBe(mergedPath)

    await expect(fs.readFile(mergedPath, 'utf8')).resolves.toBe('merged-media')
    await Promise.all(
      segmentPaths.map((segmentPath) =>
        expect(fs.stat(segmentPath)).rejects.toThrow(),
      ),
    )
    await expect(fs.readdir(tempDir)).resolves.not.toContainEqual(
      expect.stringContaining('_concat_'),
    )
  })

  it('preserves merge sources and removes partial output when ffmpeg fails', async () => {
    const tempDir = await createTempDir(tempDirs)
    const segmentPaths = [
      path.join(tempDir, 'recording_part1.webm'),
      path.join(tempDir, 'recording_part2.webm'),
    ]
    const mergedPath = path.join(tempDir, 'recording.webm')
    await Promise.all(
      segmentPaths.map((segmentPath) =>
        fs.writeFile(segmentPath, 'segment-media', 'utf8'),
      ),
    )
    const harness = createHarness(tempDir)
    let temporaryPath: string | undefined

    harness.runtime.runHandler = async (args, operation) => {
      expect(operation).toBe('segment merge')
      temporaryPath = args.at(-1)
      expect(temporaryPath).toBeDefined()
      await fs.writeFile(temporaryPath ?? '', 'partial-media', 'utf8')
      return false
    }

    await expect(
      harness.pipeline.merge(
        createMergeRequest(segmentPaths, mergedPath, true),
      ),
    ).resolves.toBeUndefined()

    await Promise.all(
      segmentPaths.map((segmentPath) =>
        expect(fs.readFile(segmentPath, 'utf8')).resolves.toBe('segment-media'),
      ),
    )
    await expect(fs.stat(mergedPath)).rejects.toThrow()
    if (temporaryPath) {
      await expect(fs.stat(temporaryPath)).rejects.toThrow()
    }
    await expect(fs.readdir(tempDir)).resolves.not.toContainEqual(
      expect.stringContaining('_concat_'),
    )
  })

  it('rejects an invalid merged artifact while preserving every source segment', async () => {
    const tempDir = await createTempDir(tempDirs)
    const segmentPaths = [
      path.join(tempDir, 'recording_part1.webm'),
      path.join(tempDir, 'recording_part2.webm'),
    ]
    const mergedPath = path.join(tempDir, 'recording.webm')
    await Promise.all(
      segmentPaths.map((segmentPath) =>
        fs.writeFile(segmentPath, 'segment-media', 'utf8'),
      ),
    )
    const harness = createHarness(tempDir)
    let temporaryPath: string | undefined

    harness.runtime.runHandler = async (args, operation) => {
      if (operation === 'segment merge') {
        temporaryPath = args.at(-1)
        expect(temporaryPath).toBeDefined()
        await fs.writeFile(temporaryPath ?? '', 'invalid-merged-media', 'utf8')
        return true
      }
      expect(operation).toBe('segment merge validation')
      return false
    }

    await expect(
      harness.pipeline.merge(
        createMergeRequest(segmentPaths, mergedPath, true),
      ),
    ).resolves.toBeUndefined()

    expect(
      harness.runtime.operations.map(({ operation }) => operation),
    ).toEqual(['segment merge', 'segment merge validation'])
    expect(
      harness.logEntries.some(({ message }) => message.includes('corrupt')),
    ).toBe(true)
    await Promise.all(
      segmentPaths.map((segmentPath) =>
        expect(fs.readFile(segmentPath, 'utf8')).resolves.toBe('segment-media'),
      ),
    )
    await expect(fs.stat(mergedPath)).rejects.toThrow()
    if (temporaryPath) {
      await expect(fs.stat(temporaryPath)).rejects.toThrow()
    }
    await expect(fs.readdir(tempDir)).resolves.not.toContainEqual(
      expect.stringContaining('_concat_'),
    )
  })

  it('does not start ffmpeg or modify sources when a post-process slot is unavailable', async () => {
    const tempDir = await createTempDir(tempDirs)
    const inputPath = path.join(tempDir, 'recording.webm')
    const outputPath = path.join(tempDir, 'recording.mp4')
    const segmentPath = path.join(tempDir, 'recording_part1.webm')
    const mergedPath = path.join(tempDir, 'merged.webm')
    await Promise.all([
      fs.writeFile(inputPath, 'transcode-source', 'utf8'),
      fs.writeFile(segmentPath, 'merge-source', 'utf8'),
    ])
    const harness = createHarness(tempDir)
    harness.runtime.slotAvailable = false

    await expect(
      harness.pipeline.transcode({
        deleteOriginal: true,
        inputPath,
        outputPath,
      }),
    ).resolves.toBeUndefined()
    await expect(
      harness.pipeline.merge(
        createMergeRequest([segmentPath], mergedPath, true),
      ),
    ).resolves.toBeUndefined()

    expect(harness.runtime.slotOperations).toEqual([
      'transcode',
      'segment merge',
    ])
    expect(harness.runtime.operations).toHaveLength(0)
    await expect(fs.readFile(inputPath, 'utf8')).resolves.toBe(
      'transcode-source',
    )
    await expect(fs.readFile(segmentPath, 'utf8')).resolves.toBe('merge-source')
    await expect(fs.stat(outputPath)).rejects.toThrow()
    await expect(fs.stat(mergedPath)).rejects.toThrow()
  })

  it.each(['EPERM', 'EACCES', 'EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'])(
    'preserves transcode and merge inputs with actionable diagnostics when hard links fail: %s',
    async (code) => {
      const tempDir = await createTempDir(tempDirs)
      const sources = [
        path.join(tempDir, 'recording ü 1.webm'),
        path.join(tempDir, 'recording ü 2.webm'),
      ]
      await Promise.all(
        sources.map((source) => fs.writeFile(source, 'source-media')),
      )
      const harness = createHarness(tempDir)
      const link = vi
        .spyOn(fs, 'link')
        .mockRejectedValue(Object.assign(new Error('link denied'), { code }))
      const rename = vi.spyOn(fs, 'rename')
      harness.runtime.runHandler = async (args, operation) => {
        if (!operation.endsWith('validation')) {
          await fs.writeFile(args.at(-1) ?? '', 'processed-media')
        }
        return true
      }

      await expect(
        harness.pipeline.transcode({
          inputPath: sources[0] ?? '',
          outputPath: path.join(tempDir, 'final.mp4'),
          deleteOriginal: true,
        }),
      ).resolves.toBeUndefined()
      await expect(
        harness.pipeline.merge(
          createMergeRequest(sources, path.join(tempDir, 'merged.webm'), true),
        ),
      ).resolves.toBeUndefined()

      const retries = nodeProcess.platform === 'win32' && code === 'EPERM'
      expect(link).toHaveBeenCalledTimes(retries ? 8 : 2)
      expect(rename).not.toHaveBeenCalled()
      expect(
        harness.runtime.operations.map(({ operation }) => operation),
      ).toEqual([
        'transcode',
        'transcode validation',
        'segment merge',
        'segment merge validation',
      ])
      for (const source of sources) {
        await expect(fs.readFile(source, 'utf8')).resolves.toBe('source-media')
      }
      expect((await fs.readdir(tempDir)).sort()).toEqual(
        sources.map((source) => path.basename(source)).sort(),
      )
      const warnings = harness.logEntries.filter(({ message }) =>
        message.includes('Failed to publish artifact'),
      )
      expect(warnings).toHaveLength(2)
      for (const { message } of warnings) {
        expect(message).toContain(code)
        expect(message).toContain('hard links')
        expect(message).toContain('outputDir')
      }
    },
  )

  it('warns for warn policy and throws for error policy without duplicate logging', async () => {
    const tempDir = await createTempDir(tempDirs)
    const warningHarness = createHarness(tempDir, 'warn')

    expect(() =>
      warningHarness.pipeline.reportFailure('merge failed'),
    ).not.toThrow()
    expect(warningHarness.logEntries).toEqual([
      {
        level: 'warn',
        message: '[WdioPuppeteerVideoService] merge failed',
      },
    ])
    warningHarness.pipeline.reportFailure('already logged', true)
    expect(warningHarness.logEntries).toHaveLength(1)

    const errorHarness = createHarness(tempDir, 'error')
    expect(() =>
      errorHarness.pipeline.reportFailure('transcode failed'),
    ).toThrow('[WdioPuppeteerVideoService] transcode failed')
    expect(errorHarness.logEntries).toEqual([
      {
        level: 'warn',
        message: '[WdioPuppeteerVideoService] transcode failed',
      },
    ])
    expect(() =>
      errorHarness.pipeline.reportFailure('already logged', true),
    ).toThrow('[WdioPuppeteerVideoService] already logged')
    expect(errorHarness.logEntries).toHaveLength(1)
  })
})

const createHarness = (
  outputDir: string,
  failurePolicy: FailurePolicy = 'warn',
  fileSystem: FileSystemBoundary = nodeFileSystem,
): PipelineHarness => {
  const runtime = new FakeMediaRuntime()
  const logEntries: PipelineHarness['logEntries'] = []
  const pipeline = new MediaPipeline({
    failurePolicy,
    fileSystem,
    log: (level, message, details) => {
      logEntries.push({
        level,
        message,
        ...(details === undefined ? {} : { details }),
      })
    },
    outputDir,
    process: nodeProcess,
    runtime,
  })
  return { logEntries, pipeline, runtime }
}

const createMergeRequest = (
  segmentPaths: string[],
  mergedPath: string,
  deleteSegments: boolean,
): MergeExecutionOptions => {
  return {
    deleteSegments,
    ffmpegOperation: 'segment merge',
    mergedPath,
    segmentPaths,
    writeFailureContext: 'segment merge',
  }
}

const createTempDir = async (tempDirs: string[]): Promise<string> => {
  const tempDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'wdio-video-media-pipeline-unit-'),
  )
  tempDirs.push(tempDir)
  return tempDir
}
