import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import type { Frameworks } from '@wdio/types'
import { expect, it, vi } from 'vitest'
import {
  nodeFileSystem,
  nodeProcess,
  systemClock,
} from '../../src/service/boundaries.js'
import { CaptureSession } from '../../src/service/capture-session.js'
import { DeferredEncoder } from '../../src/service/deferred-encode.js'
import {
  FfmpegProcessRegistry,
  runFfmpeg,
  spawnFfmpegProcess,
} from '../../src/service/ffmpeg-runner.js'
import { FfmpegRuntime } from '../../src/service/ffmpeg-runtime.js'
import {
  aggregateManifestRun,
  createManifestRunContext,
  ManifestWorkerRecorder,
} from '../../src/service/manifest-runtime.js'
import {
  createMatroskaHeader,
  MatroskaBlockWriter,
} from '../../src/service/matroska-writer.js'
import { MediaPipeline } from '../../src/service/media-pipeline.js'
import { resolveServiceConfiguration } from '../../src/service/options.js'
import type { PuppeteerCaptureEngine } from '../../src/service/puppeteer-capture-engine.js'
import { RecordingController } from '../../src/service/recording-controller.js'
import { normalizeTestEntity } from '../../src/service/recording-entity.js'
import { RecordingMediaCoordinator } from '../../src/service/recording-media-coordinator.js'
import {
  PostProcessSlotScheduler,
  type RecordingSlotScheduler,
} from '../../src/service/recording-slots.js'
import { createWorkerRecordingCoordinator } from '../../src/service/worker-recording-coordinator.js'
import { parseMatroskaStream } from '../utils/matroska-blocks.js'
import { decodeColorTimeline, solidPng } from '../utils/media-timeline.js'

// FFmpeg 6.1.1 reports decode errors but exits zero for both fixtures, even
// with -xerror during validation. Other versions may instead exit nonzero.
it.each([false, true])(
  'keeps the original frames and segments on decode errors (loader warning %s)',
  checkDecodeErrors,
  30_000,
)

async function checkDecodeErrors(noisy: boolean): Promise<void> {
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
      runFfmpeg(input, {
        processRegistry,
        spawnProcess(command, args) {
          const child = spawnFfmpegProcess(command, args)
          // Exercise the real stderr classifier, including the spool encoder.
          if (noisy && child.stderr instanceof Readable) {
            child.stderr.unshift(
              Buffer.from(
                "ERROR: ld.so: object '/opt/agent.so' from LD_PRELOAD cannot be preloaded (cannot open shared object file): ignored.\n",
              ),
            )
          }
          return child
        },
      }),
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
}

it('distinguishes failed processing from lost merge inputs across timings and failure policies', async () => {
  const { options: baseOptions } = resolveServiceConfiguration({
    processing: { ffmpeg: { timeoutMs: 10_000 } },
  })
  const log = () => {}
  const runtime = new FfmpegRuntime({
    createPostProcessSlotScheduler: () => new PostProcessSlotScheduler({}, log),
    log,
    options: baseOptions,
    process: nodeProcess,
    processRegistry: new FfmpegProcessRegistry(),
    runFfmpeg: (input, processRegistry) =>
      runFfmpeg(input, { processRegistry }),
  })
  expect(await runtime.ensureReady()).toBe(true)
  const ffmpegPath = runtime.resolvePath()
  const encoder = new DeferredEncoder({
    clock: systemClock,
    concurrency: baseOptions.concurrency,
    ffmpeg: runtime,
    fileSystem: nodeFileSystem,
    log,
  })
  const canvas = { width: 16, height: 16 }
  const fixtureDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'wdio-ffmpeg-concat-fixtures-'),
  )
  const caseDirs: string[] = []
  try {
    const colors = ['red', 'blue', 'green'] as const
    const fixtureParts: string[] = []
    for (const [index, color] of colors.entries()) {
      const png = solidPng(ffmpegPath, color, canvas.width, canvas.height)
      const writer = new MatroskaBlockWriter()
      const frames = Buffer.concat([
        createMatroskaHeader({ ...canvas, codec: 'png', fps: 30 }),
        ...[0, 33, 67, 100].flatMap((ms) => writer.frame(png, ms)),
      ])
      const recordingPath = path.join(fixtureDir, `part${index + 1}.webm`)
      const spoolPath = path.join(fixtureDir, `part${index + 1}.mkv`)
      await fs.writeFile(spoolPath, frames)
      const [encoded] = await encoder.encodeAll(
        [
          {
            capturedSeconds: 1,
            clean: true,
            part: index + 1,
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
      expect(encoded?.outcome.kind).toBe('encoded')
      fixtureParts.push(recordingPath)
    }
    const [fixturePart1, fixturePart2, fixturePart3] = fixtureParts
    if (!fixturePart1 || !fixturePart2 || !fixturePart3) {
      throw new Error('Expected three encoded fixture parts')
    }
    const part1Bytes = await fs.readFile(fixturePart1)
    const part2Bytes = await fs.readFile(fixturePart2)
    const part3Bytes = await fs.readFile(fixturePart3)

    // Intact 3-part control through MediaPipeline + RecordingMediaCoordinator.
    const controlDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'wdio-ffmpeg-concat-control-'),
    )
    caseDirs.push(controlDir)
    const controlParts = [1, 2, 3].map((part) =>
      path.join(controlDir, `control_part${part.toString()}.webm`),
    )
    const [controlPart1, controlPart2, controlPart3] = controlParts
    if (!controlPart1 || !controlPart2 || !controlPart3) {
      throw new Error('Expected control segment paths')
    }
    await Promise.all([
      fs.writeFile(controlPart1, part1Bytes),
      fs.writeFile(controlPart2, part2Bytes),
      fs.writeFile(controlPart3, part3Bytes),
    ])
    const { options: controlOptions } = resolveServiceConfiguration({
      failurePolicy: 'error',
      outputDir: controlDir,
      processing: {
        ffmpeg: { timeoutMs: 10_000 },
        merge: { deleteSegments: false, enabled: true },
        timing: 'after-test',
      },
      recording: { retain: 'all' },
    })
    const controlSession = new CaptureSession()
    controlSession.beginRecording('control')
    controlSession.retainSegment({ part: 1 }, controlPart1)
    controlSession.retainSegment({ part: 2 }, controlPart2)
    controlSession.retainSegment({ part: 3 }, controlPart3)
    const controlPipeline = new MediaPipeline({
      failurePolicy: 'error',
      fileSystem: nodeFileSystem,
      log,
      outputDir: controlDir,
      process: nodeProcess,
      runtime,
    })
    const controlMedia = new RecordingMediaCoordinator({
      captureSession: controlSession,
      ffmpegRuntime: runtime,
      fileSystem: nodeFileSystem,
      getManifestRecorder: () => undefined,
      log,
      mediaPipeline: controlPipeline,
      options: controlOptions,
    })
    await expect(controlMedia.mergeCurrentSegments()).resolves.toEqual({
      kind: 'completed',
    })
    const controlMerged = path.join(controlDir, 'control.webm')
    expect(
      decodeColorTimeline(ffmpegPath, controlMerged, 30, [
        '-vsync',
        '0',
      ]).spans.map((span) => span.color),
    ).toEqual(['red', 'blue', 'green'])

    // Compare a processing-only failure to damage to the middle input.
    for (const timing of ['after-test', 'after-worker'] as const) {
      for (const failurePolicy of ['warn', 'error'] as const) {
        for (const mode of [
          'empty',
          'corrupt',
          'missing',
          'processing',
        ] as const) {
          const caseDir = await fs.mkdtemp(
            path.join(
              os.tmpdir(),
              `wdio-ffmpeg-concat-${timing}-${failurePolicy}-${mode}-`,
            ),
          )
          caseDirs.push(caseDir)
          const part1 = path.join(caseDir, 'case_part1.webm')
          const part2 = path.join(caseDir, 'case_part2.webm')
          const part3 = path.join(caseDir, 'case_part3.webm')
          await Promise.all([
            fs.writeFile(part1, part1Bytes),
            fs.writeFile(part2, part2Bytes),
            fs.writeFile(part3, part3Bytes),
          ])
          const damagePart2 = async (): Promise<void> => {
            if (mode === 'empty') {
              await fs.writeFile(part2, '')
            } else if (mode === 'corrupt') {
              await fs.writeFile(part2, 'broken header')
            } else if (mode === 'missing') {
              await fs.rm(part2, { force: true })
            }
          }
          const realStat = nodeFileSystem.stat.bind(nodeFileSystem)
          let part2Reads = 0
          const fileSystem = {
            ...nodeFileSystem,
            async stat(filePath: string) {
              if (timing === 'after-test' && filePath === part2) {
                part2Reads += 1
                if (part2Reads === 2) {
                  await damagePart2()
                }
              }
              return realStat(filePath)
            },
          }
          const { options } = resolveServiceConfiguration({
            failurePolicy,
            outputDir: caseDir,
            processing: {
              ffmpeg: { timeoutMs: 10_000 },
              merge: { deleteSegments: true, enabled: true },
              timing,
            },
            recording: { retain: 'all' },
          })
          const context = await createManifestRunContext(caseDir)
          const manifest = new ManifestWorkerRecorder({
            cid: '0-0',
            context,
            framework: 'mocha',
            processingTiming: timing,
          })
          const captureSession = new CaptureSession()
          const mediaPipeline = new MediaPipeline({
            failurePolicy,
            fileSystem,
            log,
            outputDir: caseDir,
            process: nodeProcess,
            runtime,
          })
          if (mode === 'processing') {
            vi.spyOn(mediaPipeline, 'merge').mockResolvedValue(undefined)
          }
          const media = new RecordingMediaCoordinator({
            captureSession,
            ffmpegRuntime: runtime,
            fileSystem,
            getManifestRecorder: () => manifest,
            log,
            mediaPipeline,
            options,
          })
          const controller = new RecordingController({
            captureEngine: {
              discardSpool: async () => {},
              resetRecording: async () => ({}),
              stopCapture: async () => ({
                capturedSeconds: 0,
                segment: undefined,
                streamOk: true,
              }),
            } as unknown as PuppeteerCaptureEngine,
            captureSession,
            ffmpegRuntime: runtime,
            getManifestRecorder: () => manifest,
            log,
            maxSlugLength: 100,
            media,
            options,
            recordingSlotScheduler: {
              acquire: async () => true,
              ownsGlobalRecordingSlot: false,
              ownsRecordingSlot: false,
              release: async () => {},
            } as unknown as RecordingSlotScheduler,
          })
          const worker = createWorkerRecordingCoordinator({
            actions: {
              finalizeMedia: (passed, keepArtifacts) =>
                controller.finalizeMedia(passed, keepArtifacts),
              finalizeMediaWithoutOutcome: () =>
                controller.finalizeWithoutOutcome(),
              getAvailability: () => ({ available: true }),
              getRecordedPaths: () => captureSession.recordedPaths,
              isRecordingActive: () => captureSession.isRecordingActive,
              resetRecording: () => controller.reset(),
              runSerialized: (task) => controller.runSerialized(task),
              startRecording: (metadata, retryCount) =>
                controller.startForMetadata(metadata, retryCount),
            },
            getLogLevel: () => 'silent',
            log,
            options,
          })
          worker.configureSession({
            framework: 'mocha',
            manifest,
            specFileRetryAttempt: 0,
          })
          worker.beginWorker(['tests/concat.spec.ts'])
          captureSession.beginRecording('case')
          await worker.beginEntity(
            normalizeTestEntity(
              {
                file: 'tests/concat.spec.ts',
                fullTitle: 'concat case',
                pending: false,
                title: 'concat case',
                type: 'test',
              } as Frameworks.Test,
              {},
              'mocha',
              'test',
            ),
          )
          for (const [index, segmentPath] of [part1, part2, part3].entries()) {
            if (index > 0) {
              captureSession.advanceSegment()
            }
            captureSession.holdSegment(
              {
                outputFormat: 'webm',
                outputPath: segmentPath,
                recordingFormat: 'webm',
                recordingPath: segmentPath,
                transcode: false,
                transcodeOptions: { deleteOriginal: true },
              },
              { capturedSeconds: 1, clean: true },
            )
          }

          if (timing === 'after-test') {
            const endPromise = worker.endEntity({
              manifestResult: 'passed',
              passed: true,
            })
            if (failurePolicy === 'error') {
              await expect(endPromise).rejects.toThrow()
            } else {
              await expect(endPromise).resolves.toBeUndefined()
            }
          } else {
            await worker.endEntity({ manifestResult: 'passed', passed: true })
            await damagePart2()
            const flushPromise = media.flush()
            if (failurePolicy === 'error') {
              await expect(flushPromise).rejects.toThrow()
            } else {
              await expect(flushPromise).resolves.toBeUndefined()
            }
          }

          await manifest.flush()
          const aggregated = await aggregateManifestRun(context, 0)
          const entry = aggregated.runs[0]?.entries.at(-1)
          expect(entry?.processing.outcome).toBe('failed')
          expect(entry?.processing.operation).toBe('merge')
          expect(entry?.processing.timing).toBe(timing)
          if (mode === 'processing') {
            expect(entry?.capture.decision).toBe('recorded')
            expect(entry?.capture.segments).toHaveLength(3)
            await expect(fs.readFile(part2)).resolves.toEqual(part2Bytes)
          }
          if (mode === 'empty' || mode === 'missing') {
            expect(entry?.capture.decision).toBe('failed')
            expect(
              entry?.capture.segments.map((segment) => segment.path),
            ).not.toContain('case_part2.webm')
          }

          const mergedPath = path.join(caseDir, 'case.webm')
          await expect(fs.stat(mergedPath)).rejects.toMatchObject({
            code: 'ENOENT',
          })
          await expect(fs.readFile(part1)).resolves.toEqual(part1Bytes)
          await expect(fs.readFile(part3)).resolves.toEqual(part3Bytes)
          expect(
            decodeColorTimeline(ffmpegPath, part1, 30, [
              '-vsync',
              '0',
            ]).spans.map((span) => span.color),
          ).toEqual(['red'])
          expect(
            decodeColorTimeline(ffmpegPath, part3, 30, [
              '-vsync',
              '0',
            ]).spans.map((span) => span.color),
          ).toEqual(['green'])
        }
      }
    }
  } finally {
    await Promise.all([
      fs.rm(fixtureDir, { recursive: true, force: true }),
      ...caseDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })),
    ])
  }
}, 60_000)
