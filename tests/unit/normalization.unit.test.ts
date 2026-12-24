import { describe, expect, it } from 'vitest'
import {
  computeMaxSlugLength,
  describeError,
  getEffectiveMaxFilenameLength,
  normalizeMergeOptions,
  normalizePatternList,
  normalizeTranscodeOptions,
} from '../../src/service/normalization.js'
import { resolveServiceConfiguration } from '../../src/service/options.js'

describe('normalization helpers', () => {
  it('normalizeTranscodeOptions applies defaults and keeps only valid option shapes', () => {
    expect(normalizeTranscodeOptions(undefined)).toEqual({
      deleteOriginal: true,
    })
    expect(normalizeTranscodeOptions('invalid' as never)).toEqual({
      deleteOriginal: true,
    })
    expect(
      normalizeTranscodeOptions({
        enabled: true,
        deleteOriginal: false,
        ffmpegArgs: ['-crf', '28'],
      }),
    ).toEqual({
      enabled: true,
      deleteOriginal: false,
      ffmpegArgs: ['-crf', '28'],
    })
  })

  it('normalizeTranscodeOptions ignores invalid booleans and empty ffmpeg args', () => {
    expect(
      normalizeTranscodeOptions({
        enabled: 'true',
        deleteOriginal: 'false',
        ffmpegArgs: ['', '  ', '-vf', ' scale=1280:720 ', 28],
      } as never),
    ).toEqual({
      deleteOriginal: true,
      ffmpegArgs: ['-vf', ' scale=1280:720 '],
    })
  })

  it('normalizeMergeOptions applies defaults and keeps strict booleans only', () => {
    expect(normalizeMergeOptions(undefined)).toEqual({
      deleteSegments: true,
    })
    expect(normalizeMergeOptions(['invalid'] as never)).toEqual({
      deleteSegments: true,
    })
    expect(
      normalizeMergeOptions({
        enabled: true,
        deleteSegments: false,
      }),
    ).toEqual({
      enabled: true,
      deleteSegments: false,
    })
    expect(
      normalizeMergeOptions({
        enabled: 'true',
        deleteSegments: 'false',
      } as never),
    ).toEqual({
      deleteSegments: true,
    })
  })

  it('normalizes pattern lists and removes invalid or duplicate values', () => {
    expect(
      normalizePatternList([' @Smoke ', '', '  ', '@smoke', 42 as never]),
    ).toEqual(['@smoke'])
    expect(normalizePatternList(undefined)).toEqual([])
  })

  it('applies platform defaults and diagnoses impossible Windows components', () => {
    expect(getEffectiveMaxFilenameLength({ outputDir: '' }, 'linux')).toBe(255)
    expect(() =>
      getEffectiveMaxFilenameLength(
        {
          maxFileNameLength: 100,
          outputDir: 'x'.repeat(300),
        },
        'win32',
      ),
    ).toThrow(/outputDir.*255.*shorter/u)
  })

  it.each(['linux', 'darwin'] as const)(
    'counts UTF-8 bytes per outputDir component on %s',
    (platform) => {
      const resolve = (part: string) =>
        resolveServiceConfiguration(
          { outputDir: `/video/${part}/artifacts` },
          platform,
        )
      expect(() => resolve('a'.repeat(256))).toThrow(
        /outputDir.*255 bytes.*shorter/u,
      )
      expect(() => resolve('é'.repeat(128))).toThrow(
        /outputDir.*255 bytes.*shorter/u,
      )
      expect(() => resolve(`${'é'.repeat(127)}a`)).not.toThrow()
    },
  )

  it('counts Windows components in UTF-16 units', () => {
    const resolve = (part: string) =>
      resolveServiceConfiguration(
        { outputDir: `C:/video/${part}/artifacts` },
        'win32',
      )
    expect(() => resolve('é'.repeat(255))).not.toThrow()
    expect(() => resolve('🎥'.repeat(128))).toThrow(/outputDir.*255.*shorter/u)
  })

  it.each(['linux', 'win32'] as const)(
    'keeps direct filename and slug budgets usable on %s',
    (platform) => {
      const outputDir = 'C:/v'
      for (const maxFileNameLength of [-1, 0, 10, 29.9]) {
        const options = { outputDir, maxFileNameLength }
        expect(getEffectiveMaxFilenameLength(options, platform)).toBe(30)
        expect(computeMaxSlugLength(options, platform)).toBe(16)
      }
      const fractional = { outputDir, maxFileNameLength: 50.9 }
      expect(getEffectiveMaxFilenameLength(fractional, platform)).toBe(50)
      expect(computeMaxSlugLength(fractional, platform)).toBe(36)
      for (const maxFileNameLength of [Number.NaN, Infinity, -Infinity]) {
        expect(
          getEffectiveMaxFilenameLength(
            { outputDir, maxFileNameLength },
            platform,
          ),
        ).toBe(platform === 'win32' ? 180 : 255)
      }
    },
  )

  it('normalizes outputDir before calculating the Windows path budget', () => {
    const outputDir = `C:/${'x'.repeat(90)}`
    expect(
      computeMaxSlugLength({ outputDir: ` ${outputDir}  ` }, 'win32'),
    ).toBe(computeMaxSlugLength({ outputDir }, 'win32'))
  })

  it('describes string and primitive errors without losing their value', () => {
    expect(describeError('target closed')).toBe('target closed')
    expect(describeError(404)).toBe('404')
  })
})
