import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import {
  nodeFileSystem,
  nodeProcess,
  systemClock,
} from '../../src/service/boundaries.js'
import { DeferredEncoder } from '../../src/service/deferred-encode.js'
import {
  FfmpegProcessRegistry,
  runFfmpeg,
} from '../../src/service/ffmpeg-runner.js'
import { FfmpegRuntime } from '../../src/service/ffmpeg-runtime.js'
import {
  createMatroskaHeader,
  MatroskaBlockWriter,
} from '../../src/service/matroska-writer.js'
import { MediaPipeline } from '../../src/service/media-pipeline.js'
import { resolveServiceConfiguration } from '../../src/service/options.js'
import { PostProcessSlotScheduler } from '../../src/service/recording-slots.js'
import { parseMatroskaStream } from '../utils/matroska-blocks.js'
import { solidPng } from '../utils/media-timeline.js'

// FFmpeg 6.1.1 reports decode errors but exits zero for both fixtures, even
// with -xerror during validation. Other versions may instead exit nonzero.
it('keeps the original frames and segments when FFmpeg reports decode errors', async () => {
  const { options } = resolveServiceConfiguration({
    processing: { ffmpeg: { timeoutMs: 10_000 } },
  })
  const log = () => {}
  const runtime = new FfmpegRuntime({
    createPostProcessSlotScheduler: () => new PostProcessSlotScheduler({}, log),
    log,
    options,
    process: nodeProcess,
    processRegistry: new FfmpegProcessRegistry(),
    runFfmpeg: (input, processRegistry) =>
      runFfmpeg(input, { processRegistry }),
  })
  expect(await runtime.ensureReady()).toBe(true)
  const encoder = new DeferredEncoder({
    clock: systemClock,
    concurrency: options.concurrency,
    ffmpeg: runtime,
    fileSystem: nodeFileSystem,
    log,
  })
  const canvas = { width: 16, height: 16 }
  const png = solidPng(
    runtime.resolvePath(),
    'red',
    canvas.width,
    canvas.height,
  )
  const outputDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'wdio-ffmpeg-outcome-'),
  )
  try {
    for (const damaged of [false, true]) {
      const writer = new MatroskaBlockWriter()
      const frames = Buffer.concat([
        createMatroskaHeader({ ...canvas, codec: 'png', fps: 30 }),
        ...[0, 33, 67, 100, 133, 167].flatMap((ms, index) =>
          writer.frame(damaged && index === 3 ? Buffer.alloc(100) : png, ms),
        ),
      ])
      const name = damaged ? 'damaged' : 'clean'
      const recordingPath = path.join(outputDir, `${name}.webm`)
      const spoolPath = path.join(outputDir, `${name}.mkv`)
      await fs.writeFile(spoolPath, frames)
      const [encoded] = await encoder.encodeAll(
        [
          {
            capturedSeconds: 1,
            clean: true,
            part: 1,
            segment: {
              recordingPath,
              outputPath: recordingPath,
              outputFormat: 'webm',
              recordingFormat: 'webm',
              transcode: false,
              transcodeOptions: { deleteOriginal: true },
            },
            spool: {
              path: spoolPath,
              settings: { canvas, format: 'webm', quality: 30, scale: 1 },
            },
          },
        ],
        1,
      )
      expect(encoded?.outcome.kind).toBe(damaged ? 'kept' : 'encoded')
      if (damaged) {
        await expect(
          fs.readFile(path.join(outputDir, 'damaged.frames.mkv')),
        ).resolves.toEqual(frames)
      }
    }

    const pipeline = new MediaPipeline({
      failurePolicy: 'warn',
      fileSystem: nodeFileSystem,
      log,
      outputDir,
      process: nodeProcess,
      runtime,
    })
    const source = path.join(outputDir, 'clean.webm')
    const mergedPath = path.join(outputDir, 'merged.webm')
    const request = {
      segmentPaths: [source],
      mergedPath,
      ffmpegOperation: 'segment merge',
      writeFailureContext: 'segment merge',
    }
    await expect(
      pipeline.merge({ ...request, deleteSegments: false }),
    ).resolves.toBe(mergedPath)
    const webm = await fs.readFile(source)
    const { frames } = parseMatroskaStream(webm)
    expect(frames).toHaveLength(6)
    // Identical frames can repeat. Walk the packets in order to damage only
    // the fourth frame marker, leaving the stream and its headers readable.
    let offset = 0
    for (const frame of frames.slice(0, 4)) {
      const marker = webm.indexOf(frame.data, offset)
      expect(marker).toBeGreaterThanOrEqual(offset)
      if (frame === frames[3]) {
        webm[marker] = 0
      }
      offset = marker + frame.data.length
    }
    await fs.writeFile(source, webm)
    await expect(
      pipeline.merge({ ...request, deleteSegments: true }),
    ).resolves.toBeUndefined()
    await expect(fs.readFile(source)).resolves.toEqual(webm)
  } finally {
    await fs.rm(outputDir, { recursive: true, force: true })
  }
}, 30_000)
