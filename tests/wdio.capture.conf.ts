import path from 'node:path'
import { emptyDir } from 'fs-extra'
import type { CaptureOptions } from '../src/index.js'
import { requireFixtureBaseUrl } from './utils/fixture-environment.js'
import {
  countFrameColors,
  probeFrameTimestamps,
  probeMediaFile,
} from './utils/media-probe.js'
import { videoServiceModulePath } from './utils/service-module.js'
import { listVideoArtifacts } from './utils/video-artifact-assertions.js'

const mode = process.env.WDIO_CAPTURE_MODE ?? 'bidi'
const resultsDir = path.resolve(
  process.env.WDIO_RESULTS_DIR ?? path.join('tests/results/capture', mode),
)

const chromeArgs = [
  '--headless=new',
  '--disable-gpu',
  '--disable-dev-shm-usage',
  mode === 'sustained' || mode === 'quiet'
    ? '--window-size=1920,1080'
    : '--window-size=1280,720',
  `--force-device-scale-factor=${mode === 'hidpi' ? '2' : '1'}`,
]

const createCapabilities = (): WebdriverIO.Capabilities => {
  if (mode === 'edge') {
    return {
      browserName: 'MicrosoftEdge',
      'ms:edgeOptions': { args: chromeArgs },
      'wdio:enforceWebDriverClassic': true,
    }
  }
  if (mode === 'classic') {
    return {
      browserName: 'chrome',
      'goog:chromeOptions': { args: chromeArgs },
      'wdio:enforceWebDriverClassic': true,
    }
  }
  return {
    browserName: 'chrome',
    'goog:chromeOptions': { args: chromeArgs },
    webSocketUrl: true,
  }
}

const capture: CaptureOptions =
  mode === 'controls'
    ? {
        viewport: { width: 960, height: 600 },
        crop: { x: 80, y: 60, width: 800, height: 400 },
        fps: 24,
        quality: 24,
        scale: 0.5,
        speed: 2,
        framePriming: true,
        connectionTimeoutMs: 10_000,
      }
    : {
        viewport: 'current',
        framePriming: true,
        connectionTimeoutMs: 10_000,
      }

const expectedDimensions: Record<string, { width: number; height: number }> = {
  controls: { width: 400, height: 200 },
  'odd-scale': { width: 400, height: 200 },
  'padded-mp4': { width: 802, height: 402 },
  'filtered-mp4': { width: 320, height: 240 },
}
if (mode === 'low-fps') {
  capture.fps = 1
}
// Continuous animation below 30 FPS: Puppeteer 24's recorder froze it on one
// frame and always encoded at 25 fps.
if (mode === 'animation') {
  capture.fps = 10
}
// Fifteen seconds of busy full-HD capture. An encoder slower than the capture
// rate falls further behind for the whole test and cannot finish within the
// recorder's stop deadline, which cuts the end off the video.
if (mode === 'sustained') {
  capture.fps = 10
}
// Chrome scales the frame to fit this bound before it leaves the browser, so
// the encoded video must come out exactly this wide however large the window is.
const BOUNDED_CAPTURE_MAX_WIDTH = 480
if (mode === 'cropped-region') {
  capture.viewport = { width: 960, height: 600 }
  capture.crop = { x: 80, y: 60, width: 800, height: 400 }
  capture.scale = 1
  capture.fps = 10
}
if (mode === 'bounded') {
  capture.maxWidth = BOUNDED_CAPTURE_MAX_WIDTH
  capture.fps = 10
}
if (mode === 'unprimed') {
  capture.framePriming = false
  capture.fps = 10
}
if (mode !== 'controls' && expectedDimensions[mode]) {
  capture.viewport = { width: 960, height: 600 }
  capture.crop = { x: 10, y: 20, width: 801, height: 401 }
  capture.scale = mode === 'odd-scale' ? 0.5 : 1
}
const format = mode.endsWith('-mp4') ? 'mp4' : 'webm'

export const config: WebdriverIO.Config = {
  runner: 'local',
  baseUrl: requireFixtureBaseUrl(),
  tsConfigPath: './tsconfig.spec.json',
  specs: ['./capture/specs/**/*.spec.ts'],
  maxInstances: 1,
  capabilities: [createCapabilities()],
  logLevel: 'error',
  bail: 0,
  waitforTimeout: 10_000,
  connectionRetryTimeout: 120_000,
  connectionRetryCount: 1,
  services: [
    [
      videoServiceModulePath,
      {
        outputDir: resultsDir,
        recording: { retain: 'all' },
        capture,
        processing: {
          format,
          mp4Mode: format === 'mp4' ? 'transcode' : 'auto',
          ...(mode === 'filtered-mp4'
            ? { transcode: { ffmpegArgs: ['-vf', 'scale=320:240'] } }
            : {}),
        },
        logLevel: 'info',
        failurePolicy: 'error',
      },
    ],
  ],
  framework: 'mocha',
  reporters: ['spec'],
  mochaOpts: {
    ui: 'bdd',
    timeout: mode === 'quiet' ? 90_000 : 30_000,
  },
  onPrepare: async () => {
    await emptyDir(resultsDir)
  },
  onComplete: async () => {
    const ffmpegPath = process.env.FFMPEG_PATH?.trim()
    if (!ffmpegPath) {
      throw new Error('FFMPEG_PATH is required for capture media assertions')
    }
    const artifacts = await listVideoArtifacts(resultsDir)
    if (artifacts.length !== 1) {
      throw new Error(
        `Expected one ${mode} capture artifact, found ${artifacts.length.toString()}: ${artifacts.join(', ')}`,
      )
    }
    const artifact = artifacts[0]
    if (!artifact) {
      throw new Error(`The ${mode} capture artifact was not found`)
    }
    const media = await probeMediaFile(
      ffmpegPath,
      path.join(resultsDir, artifact),
    )
    if (media.container !== format || media.frameCount < 2) {
      throw new Error(
        `Expected a decodable, primed ${format} for ${mode}; container=${media.container}, frames=${media.frameCount.toString()}`,
      )
    }
    assertGridPlayback(
      media,
      await probeFrameTimestamps(ffmpegPath, path.join(resultsDir, artifact)),
    )
    // Planar RGB (VP9 profile 1) is larger and unplayable on Safari and
    // hardware decoders; every container should carry 4:2:0.
    if (media.pixelFormat !== 'yuv420p') {
      throw new Error(
        `Expected ${mode} media in yuv420p, received ${String(media.pixelFormat)}`,
      )
    }
    if (mode === 'animation') {
      const distinct = await probeMediaFile(
        ffmpegPath,
        path.join(resultsDir, artifact),
        { distinctFrames: true },
      )
      if (distinct.frameCount < media.frameCount * 0.5) {
        throw new Error(
          `Expected continuous animation to keep distinct frames; ${distinct.frameCount.toString()} of ${media.frameCount.toString()} frames differ`,
        )
      }
    }
    const expected = expectedDimensions[mode]
    if (
      expected &&
      (media.width !== expected.width || media.height !== expected.height)
    ) {
      throw new Error(
        `Expected ${mode} dimensions ${expected.width}x${expected.height}, received ${media.width}x${media.height}`,
      )
    }
    // A full-HD page left static for 45 s at the default 30 FPS. Chrome sends no
    // frames while nothing changes, so the recorder must feed the held frame to the
    // encoder during the test; writing the whole tail at stop cannot be encoded
    // within the stop deadline and cuts the video short.
    if (mode === 'quiet' && media.durationSeconds < 42) {
      throw new Error(
        `Expected the quiet capture to keep its 45 s static tail; media plays ${media.durationSeconds.toFixed(2)}s`,
      )
    }
    if (mode === 'sustained' && media.durationSeconds < 13) {
      throw new Error(
        `Expected the sustained capture to keep its 15 s of page activity; media plays ${media.durationSeconds.toFixed(2)}s`,
      )
    }
    if (mode === 'cropped-region') {
      const colors = await countFrameColors(
        ffmpegPath,
        path.join(resultsDir, artifact),
        // Sample the settled tail, not browser startup/navigation/priming.
        Math.max(0, media.durationSeconds - 0.5),
      )
      const greenPercent = (100 * colors.green) / colors.total
      // Dimension assertions cannot distinguish the requested region from a
      // same-sized rectangle elsewhere on the page.
      if (greenPercent < 99) {
        throw new Error(
          `Expected the crop to keep its requested region; ${greenPercent.toFixed(2)}% of ${colors.total.toString()} pixels are green and ${colors.red.toString()} are red`,
        )
      }
      if (media.width !== 800 || media.height !== 400) {
        throw new Error(
          `Expected the cropped region at native scale; received ${media.width.toString()}x${media.height.toString()}`,
        )
      }
    }
    if (mode === 'bounded') {
      // Exactly the bound: the recorder's crop/pad filter pins the canvas to
      // the size it computed for Chrome, so a mismatch means the two disagree.
      if (media.width !== BOUNDED_CAPTURE_MAX_WIDTH) {
        throw new Error(
          `Expected the capture bound to produce a ${BOUNDED_CAPTURE_MAX_WIDTH.toString()}px wide video; received ${media.width.toString()}x${media.height.toString()}`,
        )
      }
      // Odd dimensions would make the encoder pad every frame.
      if (media.width % 2 !== 0 || media.height % 2 !== 0) {
        throw new Error(
          `Expected even bounded dimensions; received ${media.width.toString()}x${media.height.toString()}`,
        )
      }
      // Shrinking to fit preserves aspect ratio, so a landscape viewport must
      // not come back square or taller than it is wide.
      if (media.height >= media.width) {
        throw new Error(
          `Expected the bounded capture to keep its aspect ratio; received ${media.width.toString()}x${media.height.toString()}`,
        )
      }
    }
    if (mode === 'controls') {
      if (media.durationSeconds < 0.4 || media.durationSeconds > 1.3) {
        throw new Error(
          `Expected speed=2 capture duration near half of wall time; received ${media.durationSeconds.toFixed(2)}s`,
        )
      }
    }
    console.log(
      `[wdio:e2e:capture] Verified ${mode}: ${media.width.toString()}x${media.height.toString()}, ${media.durationSeconds.toFixed(2)}s, ${media.frameCount.toString()} frames.`,
    )
  },
}

// Frames sit on the configured playback grid and never closer than one step:
// an unchanged page is held as one frame instead of repeated. Puppeteer 24's
// recorder encoded every video at 25 fps regardless of `capture.fps`,
// stretching or compressing it.
const assertGridPlayback = (
  media: { durationSeconds: number },
  timestamps: readonly number[],
): void => {
  const speed = capture.speed ?? 1
  const step = 1 / ((capture.fps ?? 30) * speed)
  const offGrid = timestamps.filter((time) => {
    const steps = time / step
    // WebM stores milliseconds, so allow rounding within a step.
    return Math.abs(steps - Math.round(steps)) > 0.05
  })
  if (offGrid.length > 0) {
    throw new Error(
      `Expected ${mode} frames on the ${step.toFixed(4)}s grid; off-grid at ${offGrid.slice(0, 5).join(', ')}`,
    )
  }
  const crowded = timestamps.findIndex(
    (time, index) =>
      index > 0 && time - (timestamps[index - 1] ?? 0) < step * 0.95,
  )
  if (crowded > 0) {
    throw new Error(
      `Expected ${mode} frames at least ${step.toFixed(4)}s apart; frame ${crowded.toString()} follows its predecessor by less`,
    )
  }
  // Players size their timeline from the container. A transcode that sized
  // the MP4 track from reordered decode times claimed 0.67 s for a 1.6 s
  // recording whose frames all decoded.
  const lastFrame = timestamps.at(-1) ?? 0
  if (media.durationSeconds + step / 2 < lastFrame) {
    throw new Error(
      `Expected ${mode} media duration to cover its last frame at ${lastFrame.toFixed(3)}s; container reports ${media.durationSeconds.toFixed(3)}s`,
    )
  }
  // The spec dwells at least 1.5 seconds.
  if (media.durationSeconds * speed < 0.5) {
    throw new Error(
      `Expected ${mode} playback to cover its 1.5 second capture; media plays ${media.durationSeconds.toFixed(2)}s`,
    )
  }
}
