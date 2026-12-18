import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Frameworks } from '@wdio/types'
import { afterEach, describe, expect, it } from 'vitest'
import {
  getCollisionPath,
  publishAtomicArtifact,
  reserveArtifactPath,
} from '../../src/service/artifact-integrity.js'
import { SpoolSink } from '../../src/service/frame-sink.js'
import { moveSpoolToFramesFile } from '../../src/service/frames-file.js'
import {
  computeMaxSlugLength,
  getEffectiveMaxFilenameLength,
} from '../../src/service/normalization.js'
import { resolveServiceConfiguration } from '../../src/service/options.js'
import { getSegmentPath } from '../../src/service/paths.js'
import { formatSpoolFileName } from '../../src/service/spool-name.js'
import {
  buildTestSlugFromMetadata,
  collectSlugMetadata,
} from '../../src/video-name-utils.js'
import { createVideoTitleMatcher } from '../utils/video-artifact-assertions.js'

// Every file the service derives from a segment's name must fit one path
// component: 255 bytes on ext4, APFS and overlayfs, 255 UTF-16 units on NTFS.
// Slugs are ASCII, so their length is their size in either.
const COMPONENT_MAX = 255

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  )
})

const UUID = '11111111-2222-4333-8444-555555555555'
// The longest process ID any supported platform hands out.
const WIDEST_PID = '4294967295'

/** Every name derived from one segment, at its widest. */
const derivedNames = (slug: string) => {
  const segment = path.basename(getSegmentPath('videos', slug, 9999, 'webm'))
  const collision = path.basename(getCollisionPath(segment, 1000))
  const collisionName = path.parse(collision).name
  return {
    segment,
    collision,
    reservation: `${collision}.wdio-reserve`,
    frames: `${collisionName}.frames.mkv`,
    spool: formatSpoolFileName({ part: 9999, slug, uuid: UUID }) ?? '',
    temporary: `.${collisionName}.wdio-${WIDEST_PID}-${UUID}.webm`,
    mergedTemporary: `.${slug}_run1000.wdio-${WIDEST_PID}-${UUID}.webm`,
    concatList: `${slug}_run1000_concat_${UUID}.txt`,
  }
}

const longTitle =
  'checkout scenario outline with a very long descriptive name '.repeat(6)

const slugFor = (maxSlugLength: number, retry?: number): string =>
  buildTestSlugFromMetadata(
    collectSlugMetadata(
      {
        title: longTitle,
        parent: 'suite',
        file: 'tests/long.spec.ts',
        ...(retry === undefined ? {} : { _currentRetry: retry }),
      } as Frameworks.Test,
      undefined,
      'test',
    ),
    {
      maxSlugLength,
      fileNameStyle: 'test',
      fileNameOverflowStrategy: 'truncate',
      sessionIdToken: 'sess_12345678',
      sessionIdFullToken: 'sess_12345678',
    },
  )

describe('file name budget', () => {
  it.each([
    { platform: 'linux', maxLength: undefined },
    { platform: 'darwin', maxLength: undefined },
    { platform: 'win32', maxLength: undefined },
    { platform: 'linux', maxLength: 255 },
    { platform: 'linux', maxLength: 400 },
    { platform: 'linux', maxLength: 180 },
    { platform: 'darwin', maxLength: 80 },
    { platform: 'win32', maxLength: 255 },
    { platform: 'linux', maxLength: 40 },
  ] as const)(
    'fits every derived name in one component on $platform with maxLength $maxLength',
    ({ platform, maxLength }) => {
      const options = {
        outputDir: 'videos',
        ...(maxLength === undefined ? {} : { maxFileNameLength: maxLength }),
      }
      const maxSlug = computeMaxSlugLength(options, platform)
      const names = derivedNames('a'.repeat(maxSlug))

      expect(names.segment.length).toBeLessThanOrEqual(
        getEffectiveMaxFilenameLength(options, platform),
      )
      for (const [kind, name] of Object.entries(names)) {
        expect(
          Buffer.byteLength(name, 'utf8'),
          `${kind} ${name.length.toString()}`,
        ).toBeLessThanOrEqual(COMPONENT_MAX)
      }
    },
  )

  it('keeps the Windows default slug length', () => {
    // On Windows the whole path also counts, so a short absolute output
    // directory isolates the default from where the tests run.
    const outputDir = path.join(path.parse(process.cwd()).root, 'v')
    expect(computeMaxSlugLength({ outputDir }, 'win32')).toBe(166)
  })

  it.each(['live', 'deferred', 'auto'] as const)(
    'allows room for complete Windows paths with %s encoding',
    (encoding) => {
      const outputDir = path.win32.join('C:/', 'x'.repeat(90))
      const { maxSlugLength } = resolveServiceConfiguration(
        { outputDir, capture: { encoding } },
        'win32',
      )
      const { spool, ...published } = derivedNames('a'.repeat(maxSlugLength))
      const paths = Object.values(published).map((name) =>
        path.win32.join(outputDir, name),
      )
      if (encoding !== 'live') {
        paths.push(path.win32.join(outputDir, '.wdio-video-spool', UUID, spool))
      }
      expect(Math.max(...paths.map((file) => file.length))).toBe(259)
    },
  )

  it('keeps compact names when the Windows path target is exhausted', () => {
    for (const length of [110, 125, 127, 140]) {
      const outputDir = path.win32.join(
        'C:/',
        'x'.repeat(length),
        'y'.repeat(length),
      )
      expect(computeMaxSlugLength({ outputDir }, 'win32')).toBe(16)
    }
  })

  it('rejects an impossible segment limit and honors the smallest usable one', () => {
    const configure = (maxLength: number) =>
      resolveServiceConfiguration({ artifacts: { naming: { maxLength } } })
    expect(() => configure(29)).toThrow(/artifacts.naming.maxLength.*30/u)
    expect(() => configure(50.9)).toThrow(
      /artifacts.naming.maxLength.*integer/u,
    )
    expect(() => configure(Infinity)).toThrow(
      /artifacts.naming.maxLength.*integer/u,
    )
    expect(configure(30).maxSlugLength).toBe(16)
  })

  it('checks the exact remaining title in browser assertions, including retries', () => {
    const matches = createVideoTitleMatcher('Pay now with card', 32)
    const suffix = '_abcdef12_b2969d1f_retry3_run2_part1.mp4'
    expect(matches(`pay_now${suffix}`)).toBe(true)
    expect(matches(`pay_no${suffix}`)).toBe(false)
    expect(matches(`pay_now_w${suffix}`)).toBe(false)
    expect(matches(`pay_old${suffix}`)).toBe(false)
    expect(matches('pay_now_abcdef12_b2969d1f_part1.mp4')).toBe(false)
  })

  it.each([16, 21, 22, 23, 32])(
    'matches the service slug at a budget of %i',
    (maxSlugLength) => {
      const title = 'spec level recording spec'
      const slug = buildTestSlugFromMetadata(
        {
          retryToken: '',
          fileToken: 'checkout',
          testNameToken: title,
          hashInput: 'h2',
        },
        {
          maxSlugLength,
          fileNameStyle: 'test',
          fileNameOverflowStrategy: 'truncate',
          sessionIdToken: 'abcdef123456',
          sessionIdFullToken: 'abcdef123456',
        },
      )
      expect(
        createVideoTitleMatcher(title, maxSlugLength)(`${slug}_part1.webm`),
      ).toBe(true)
      expect(
        createVideoTitleMatcher(title, maxSlugLength, true)(`${slug}_run2.mp4`),
      ).toBe(true)
    },
  )

  it('requires the title when it fits and rejects malformed or oversized overflow names', () => {
    const title = 'Pay now'
    const compact = 'abcdef123456_f998fe06_part1.webm'
    expect(createVideoTitleMatcher(title, 23)(compact)).toBe(false)
    expect(createVideoTitleMatcher(title, 16)(compact)).toBe(false)
    const matches = createVideoTitleMatcher(title, 22)
    expect(matches('abcdef_f998fe06_part1.webm')).toBe(false)
    expect(matches('abcdef123456_xxxxxxxx_part1.webm')).toBe(false)
    expect(matches('abcdef123456_f998fe06.webm')).toBe(false)
    expect(matches('a_abcdef123456_f998fe06_part1.webm')).toBe(false)
  })

  it('opens every derived file of a long retried test title', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'name-budget-'))
    tempDirs.push(dir)
    const { maxSlugLength } = resolveServiceConfiguration(
      { outputDir: dir, capture: { encoding: 'auto' } },
      'linux',
    )
    const slug = slugFor(maxSlugLength, 1)
    const plannedPath = getSegmentPath(dir, slug, 1, 'webm')

    const spoolName = formatSpoolFileName({ part: 1, slug, uuid: UUID })
    expect(spoolName).toBeDefined()
    const sink = new SpoolSink({
      path: path.join(dir, spoolName ?? ''),
      settings: {
        canvas: { width: 16, height: 16 },
        format: 'webm',
        quality: 80,
        scale: 1,
      },
    })
    const opened = await Promise.race([
      sink.ready.then(() => 'ready'),
      sink.failed.then((error) => error.message),
    ])
    expect(opened).toBe('ready')
    await sink.abort()

    const spoolPath = path.join(dir, `${slug}_part1.${UUID}.mkv`)
    await fs.writeFile(spoolPath, 'frames')
    const moved = await moveSpoolToFramesFile({
      linkFile: fs.link,
      plannedPath,
      removeSpool: async (file) => {
        await fs.rm(file)
        return true
      },
      spoolPath,
    })
    expect(moved).toMatchObject({ spoolRemoved: true })

    const reserved = await reserveArtifactPath(plannedPath)
    expect(reserved).toBe(plannedPath)
    const temporaryNames: string[] = []
    const published = await publishAtomicArtifact({
      desiredPath: plannedPath,
      produce: async (temporaryPath) => {
        temporaryNames.push(path.basename(temporaryPath))
        await fs.writeFile(temporaryPath, 'video')
        return true
      },
      validate: async () => true,
      warn: () => undefined,
    })
    expect(published).toBe(getCollisionPath(plannedPath, 2))
    expect(temporaryNames).toHaveLength(1)
  })
})
