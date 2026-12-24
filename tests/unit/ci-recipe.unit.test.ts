import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ManifestEntryV1, ManifestRunV1 } from '../../src/manifest.js'

// Runs the script the README tells CI users to copy, as they would run it.
let project = ''

beforeAll(async () => {
  project = await fs.mkdtemp(path.join(os.tmpdir(), 'ci-recipe-'))
  const readme = await fs.readFile('README.md', 'utf8')
  const recipe = /```js\n([\s\S]*?validateVideoManifest[\s\S]*?)```/u.exec(
    readme.replaceAll('\r\n', '\n'),
  )?.[1]
  if (!recipe) {
    throw new Error('README.md has no verify-recordings.mjs')
  }
  await fs.writeFile(path.join(project, 'verify-recordings.mjs'), recipe)
  // The package's manifest export, from source.
  const service = path.join(
    project,
    'node_modules',
    'wdio-puppeteer-video-service',
  )
  await fs.mkdir(service, { recursive: true })
  await fs.writeFile(
    path.join(service, 'package.json'),
    JSON.stringify({
      name: 'wdio-puppeteer-video-service',
      type: 'module',
      exports: { './manifest': './manifest.js' },
    }),
  )
  const source = pathToFileURL(path.resolve('src/manifest.ts')).href
  await fs.writeFile(
    path.join(service, 'manifest.js'),
    `export * from ${JSON.stringify(source)}\n`,
  )
})

afterAll(async () => {
  await fs.rm(project, { recursive: true, force: true })
})

const entry = (
  name: string,
  capture: Partial<ManifestEntryV1['capture']>,
  processing: Partial<ManifestEntryV1['processing']> = {},
): ManifestEntryV1 => ({
  id: name,
  runId: 'run',
  cid: '0-0',
  sessionHash: 'hash',
  browser: { name: 'chrome', protocol: 'bidi+cdp' },
  framework: 'mocha',
  spec: 'specs/a.test.ts',
  test: { name },
  scope: 'test',
  attempt: 1,
  result: 'passed',
  capture: { decision: 'recorded', segments: [], ...capture },
  processing: {
    timing: 'after-test',
    outcome: 'not-required',
    ...processing,
  },
  timings: {
    startedAt: '2026-12-01T00:00:00.000Z',
    completedAt: '2026-12-01T00:00:01.000Z',
    durationMs: 1_000,
  },
})

const video = (file: string) => ({
  path: file,
  mimeType: 'video/webm' as const,
  size: 5,
})

const run = (
  entries: ManifestEntryV1[],
  options: Partial<ManifestRunV1> = {},
): ManifestRunV1 => ({
  id: 'run',
  startedAt: '2026-12-01T00:00:00.000Z',
  completedAt: '2026-12-01T00:00:02.000Z',
  exitCode: 0,
  tools: { service: '2', node: '26', webdriverio: '10', puppeteer: '25' },
  entries,
  ...options,
})

const healthy = [
  entry('kept', { segments: [video('kept.webm')] }),
  entry(
    'passed',
    { decision: 'discarded', reason: 'retention-policy' },
    { outcome: 'skipped' },
  ),
  entry('filtered', { decision: 'skipped', reason: 'filtered' }),
  entry('first try', { decision: 'skipped', reason: 'not-a-retry-attempt' }),
]

/** Runs the recipe on a fresh output directory holding `kept.webm`. */
const verify = async (
  manifest: string | readonly ManifestRunV1[] | undefined,
  ...args: string[]
): Promise<{ readonly code: number; readonly problems: string }> => {
  const outputDir = await fs.mkdtemp(path.join(project, 'videos-'))
  await fs.writeFile(path.join(outputDir, 'kept.webm'), 'video')
  await fs.writeFile(path.join(outputDir, 'empty.webm'), '')
  if (manifest !== undefined) {
    await fs.writeFile(
      path.join(outputDir, 'manifest.json'),
      typeof manifest === 'string'
        ? manifest
        : JSON.stringify({
            schemaVersion: 1,
            generatedAt: '2026-12-01T00:00:03.000Z',
            runs: manifest,
          }),
    )
  }
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['verify-recordings.mjs', outputDir, ...args],
      { cwd: project, windowsHide: true },
      (error, _stdout, stderr) => {
        resolve({ code: error ? Number(error.code) : 0, problems: stderr })
      },
    )
  })
}

describe('README recipe for failing CI on missing recordings', () => {
  it('passes recordings, discards and configured skips', async () => {
    expect(await verify([run(healthy)], '4')).toEqual({ code: 0, problems: '' })
  })

  it.each<[string, ManifestEntryV1, string]>([
    [
      'a failed transcode whose original survives',
      entry(
        'kept original',
        { segments: [video('kept.webm')], reason: 'transcode exited with 1' },
        {
          outcome: 'failed',
          operation: 'transcode',
          reason: 'transcode exited with 1',
        },
      ),
      'kept original (attempt 1): processing failed: transcode exited with 1',
    ],
    [
      'deferred work that never finished',
      entry(
        'waiting',
        { segments: [video('kept.webm')] },
        { outcome: 'pending' },
      ),
      'waiting (attempt 1): processing pending',
    ],
    [
      'an incomplete capture',
      entry('partial', {
        decision: 'failed',
        reason: 'capture-incomplete',
        segments: [video('kept.webm')],
      }),
      'partial (attempt 1): capture failed: capture-incomplete',
    ],
    [
      'a skip nobody configured',
      entry('no cdp', { decision: 'skipped', reason: 'no CDP endpoint' }),
      'no cdp (attempt 1): not recorded: no CDP endpoint',
    ],
    [
      'a recording without a file',
      entry('nothing', {}),
      'nothing (attempt 1): no video is listed',
    ],
    [
      'a listed file that is gone',
      entry('gone', { segments: [video('gone.webm')] }),
      'gone (attempt 1): gone.webm is missing or empty',
    ],
    [
      'a final file that is empty',
      entry('empty', {
        segments: [video('kept.webm')],
        final: video('empty.webm'),
      }),
      'empty (attempt 1): empty.webm is missing or empty',
    ],
  ])('fails on %s', async (_label, problem, message) => {
    const result = await verify([run([...healthy, problem])])
    expect(result.code).toBe(1)
    expect(result.problems).toContain(message)
    expect(result.problems.trim().split('\n')).toHaveLength(1)
  })

  it.each<[string, string | readonly ManifestRunV1[] | undefined, string]>([
    ['no manifest', undefined, 'manifest.json cannot be read'],
    [
      'a truncated manifest',
      '{"schemaVersion"',
      'manifest.json cannot be read',
    ],
    ['an unknown schema', '{"schemaVersion":2}', 'schemaVersion'],
    ['no entries', [run([])], 'expected 1 entries, found 0'],
    [
      'an earlier run in the same directory',
      [run(healthy), run(healthy, { id: 'earlier' })],
      'expected one run, found 2',
    ],
    [
      'journal lines that were lost',
      [
        run(healthy, {
          diagnostics: [
            { code: 'invalid-journal-entry', journal: '0-0.jsonl', line: 2 },
          ],
        }),
      ],
      'some manifest entries were lost',
    ],
  ])('fails on %s', async (_label, manifest, message) => {
    const result = await verify(manifest)
    expect(result.code).toBe(1)
    expect(result.problems).toContain(message)
  })

  it('fails when fewer entries exist than expected', async () => {
    const result = await verify([run(healthy)], '5')
    expect(result.code).toBe(1)
    expect(result.problems).toContain('expected 5 entries, found 4')
  })
})
