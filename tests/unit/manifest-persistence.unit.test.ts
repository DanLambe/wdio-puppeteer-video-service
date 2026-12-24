import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { aggregateManifestRun } from '../../src/service/manifest-aggregation.js'
import {
  createManifestRunContext,
  type ManifestRunContext,
} from '../../src/service/manifest-context.js'
import { getManifestRunDirectory } from '../../src/service/manifest-journal.js'
import { persistManifestRun } from '../../src/service/manifest-persistence.js'

const save = (context: ManifestRunContext) =>
  persistManifestRun(
    context,
    {
      id: context.runId,
      startedAt: context.startedAt,
      completedAt: context.startedAt,
      tools: context.tools,
      entries: [],
      exitCode: 0,
    },
    context.startedAt,
  )

describe('manifest publication', () => {
  let root: string
  let outputDir: string
  let manifest: string
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'wdio-persist-'))
    outputDir = path.join(root, 'out')
    manifest = path.join(outputDir, 'manifest.json')
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await fs.rm(root, { recursive: true, force: true })
  })

  it('preserves the prior manifest, journals and successor on lock loss before rename', async () => {
    await save(await createManifestRunContext(outputDir))
    const previous = await fs.readFile(manifest, 'utf8')
    const context = await createManifestRunContext(outputDir)
    const journal = path.join(getManifestRunDirectory(context), 'journal')
    await fs.writeFile(journal, 'pending')
    const lock = path.join(outputDir, '.wdio-video-manifest.lock')
    const write = fs.writeFile.bind(fs)
    vi.spyOn(fs, 'writeFile').mockImplementationOnce(async (...args) => {
      await write(...args)
      await write(lock, '{"pid":12345}')
    })
    await expect(save(context)).rejects.toThrow(/ownership/i)
    expect(await fs.readFile(manifest, 'utf8')).toBe(previous)
    expect(await fs.readFile(lock, 'utf8')).toBe('{"pid":12345}')
    expect(await fs.readFile(journal, 'utf8')).toBe('pending')
    expect(
      (await fs.readdir(outputDir)).filter((file) => file.endsWith('.tmp')),
    ).toEqual([])
  })

  it.each(['run', 'work', 'output'])(
    'refuses a junction at the %s directory',
    async (level) => {
      const context = await createManifestRunContext(outputDir)
      const run = getManifestRunDirectory(context)
      const target =
        level === 'run' ? run : level === 'work' ? path.dirname(run) : outputDir
      const peer = path.join(root, 'peer')
      await fs.rename(target, peer)
      await fs.symlink(
        peer,
        target,
        process.platform === 'win32' ? 'junction' : 'dir',
      )
      const sentinel = path.join(peer, path.relative(target, run), 'sentinel')
      await fs.writeFile(sentinel, 'keep')
      await expect(save(context)).rejects.toThrow(/plain directory/)
      expect(await fs.readFile(sentinel, 'utf8')).toBe('keep')
      await expect(fs.stat(manifest)).rejects.toMatchObject({ code: 'ENOENT' })
    },
  )

  it('publishes past a previous launcher that used this PID', async () => {
    const context = await createManifestRunContext(outputDir)
    const createdAt = Date.now() - 86_400_000
    await fs.writeFile(
      path.join(outputDir, '.wdio-video-manifest.lock'),
      JSON.stringify({
        schemaVersion: 1,
        ownerToken: 'prior-launcher',
        pid: process.pid,
        createdAt,
        updatedAt: createdAt,
        payload: { resource: 'manifest-aggregation' },
      }),
    )
    await save(context)
    expect(await fs.readdir(outputDir)).toEqual(['manifest.json'])
  })

  it('serializes simultaneous writers without losing a completed run', async () => {
    const contexts = await Promise.all(
      ['a', 'b', 'c', 'd'].map((id) => createManifestRunContext(outputDir, id)),
    )
    await Promise.all(contexts.map(save))
    const saved = JSON.parse(await fs.readFile(manifest, 'utf8')) as {
      runs: { id: string }[]
    }
    expect(saved.runs.map((run) => run.id).sort()).toEqual(['a', 'b', 'c', 'd'])
    expect(await fs.readdir(outputDir)).toEqual(['manifest.json'])
  })

  it.each(['manifest', 'journal', 'journals'])(
    'checks the %s path before reading through a link',
    async (location) => {
      const context = await createManifestRunContext(outputDir)
      const journals = path.join(getManifestRunDirectory(context), 'journals')
      const target = path.join(root, 'peer')
      await fs.mkdir(target)
      const link =
        location === 'manifest'
          ? manifest
          : location === 'journal'
            ? path.join(journals, 'linked.jsonl')
            : journals
      if (location === 'journals') {
        await fs.rmdir(journals)
      }
      await fs.symlink(
        target,
        link,
        process.platform === 'win32' ? 'junction' : 'dir',
      )
      await expect(aggregateManifestRun(context, 0)).rejects.toThrow(
        /plain (directory|file)/,
      )
      expect((await fs.lstat(link)).isSymbolicLink()).toBe(true)
      expect(await fs.readdir(target)).toEqual([])
    },
  )
  it('rejects traversal even when persistence is invoked directly', async () => {
    const context = await createManifestRunContext(outputDir)
    await expect(save({ ...context, runId: '..' })).rejects.toThrow(
      /Unsafe manifest run ID/,
    )
  })
})
