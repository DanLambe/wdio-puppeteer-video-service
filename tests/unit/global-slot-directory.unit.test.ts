import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  arePlainDirectories,
  cleanupGlobalSlotRunDirectory,
  isDirectChildDirectory,
  resolveConfiguredDirectory,
  resolveGlobalSlotRunDirectories,
  resolveRunDirectories,
} from '../../src/service/global-slot-directory.js'

describe('global slot run directories', () => {
  it.each(['root', 'run', 'intermediate'] as const)(
    'refuses a junction at the %s level without touching the target',
    async (location) => {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'slot-link-'))
      try {
        const outside = path.join(directory, 'outside')
        const lockDir = path.join(directory, 'locks')
        const linked =
          location === 'root' ? lockDir : path.join(lockDir, 'finished')
        const target =
          location === 'root' ? path.join(outside, 'finished') : outside
        await fs.mkdir(path.join(target, 'post-process'), { recursive: true })
        if (location !== 'root') {
          await fs.mkdir(lockDir)
        }
        await fs.symlink(
          outside,
          linked,
          process.platform === 'win32' ? 'junction' : 'dir',
        )
        const check =
          location === 'intermediate'
            ? arePlainDirectories(
                [lockDir, path.join(linked, 'post-process')],
                (directory) => directory,
              )
            : cleanupGlobalSlotRunDirectory({ lockDir, runId: 'finished' })
        await expect(check).rejects.toThrow('not a plain directory')
        expect(await fs.readdir(target)).toEqual(['post-process'])
        expect((await fs.lstat(linked)).isSymbolicLink()).toBe(true)
      } finally {
        await fs.rm(directory, { force: true, recursive: true })
      }
    },
  )

  it('refuses a custom lock root under a junction inside the output directory', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'slot-output-'))
    try {
      const outputDir = path.join(directory, 'output')
      const outside = path.join(directory, 'outside')
      const parent = path.join(outputDir, 'linked')
      const lockDir = path.join(parent, 'slots')
      const run = path.join(outside, 'slots', 'finished')
      await fs.mkdir(outputDir)
      await fs.mkdir(run, { recursive: true })
      await fs.symlink(
        outside,
        parent,
        process.platform === 'win32' ? 'junction' : 'dir',
      )
      const alias = path.join(directory, 'alias')
      await fs.symlink(outputDir, alias, 'junction')
      await expect(
        cleanupGlobalSlotRunDirectory({
          outputDir,
          lockDir,
          runId: 'finished',
        }),
      ).rejects.toThrow('not a plain directory')
      for (const root of [await fs.realpath(outputDir), alias]) {
        const pool = path.join(root, 'linked', 'slots')
        const directories = await resolveRunDirectories(alias, pool)
        await expect(
          cleanupGlobalSlotRunDirectory({ ...directories, runId: 'finished' }),
        ).rejects.toThrow('not a plain directory')
      }
      expect(await fs.readdir(run)).toEqual([])
    } finally {
      await fs.rm(directory, { force: true, recursive: true })
    }
  })

  it('distinguishes a missing directory from a broken root or ancestor link', async () => {
    await using temp = await fs.mkdtempDisposable(
      path.join(os.tmpdir(), 'slot-dangling-'),
    )
    const target = path.join(temp.path, 'target')
    const alias = path.join(temp.path, 'alias')
    await fs.mkdir(target)
    await fs.symlink(target, alias, 'junction')
    const physical = await fs.realpath(target)
    await expect(
      resolveConfiguredDirectory(path.join(alias, 'new', 'nested')),
    ).resolves.toBe(path.join(physical, 'new', 'nested'))
    await fs.rmdir(target)
    for (const directory of [alias, path.join(alias, 'new')]) {
      await expect(resolveConfiguredDirectory(directory)).rejects.toThrow(
        'link target',
      )
    }
    expect((await fs.lstat(alias)).isSymbolicLink()).toBe(true)
    expect(await fs.readdir(temp.path)).toEqual(['alias'])
  })

  it('rejects an escaped descendant before checking for missing directories', async () => {
    await expect(
      arePlainDirectories(['missing', '../outside'], () => 'Refused'),
    ).rejects.toThrow('outside')
  })

  it('resolves independent pools beneath the same run for default and explicit roots', () => {
    expect(resolveGlobalSlotRunDirectories({ runId: 'run-1' }).root).toBe(
      path.join('videos', '.wdio-video-global-slots'),
    )
    const directories = resolveGlobalSlotRunDirectories({
      lockDir: 'shared',
      runId: 'run-1',
    })
    expect(directories.recording).toBe(path.join('shared', 'run-1'))
    expect(directories.postProcess).toBe(
      path.join('shared', 'run-1', 'post-process'),
    )
  })

  it.each([
    '',
    '.',
    '..',
    '../sibling',
    'a/b',
    'a\\b',
    'C:\\root',
    'run.',
    'run ',
  ])(
    'rejects unsafe run ID %j before resolving or deleting paths',
    async (runId) => {
      expect(() => resolveGlobalSlotRunDirectories({ runId })).toThrow('unsafe')
      await expect(cleanupGlobalSlotRunDirectory({ runId })).rejects.toThrow(
        'unsafe',
      )
    },
  )

  it('removes only the completed run and preserves its root and sibling runs', async () => {
    const lockDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'slot-directories-'),
    )
    try {
      const finished = resolveGlobalSlotRunDirectories({
        lockDir,
        runId: 'finished',
      })
      const sibling = resolveGlobalSlotRunDirectories({
        lockDir,
        runId: 'active',
      })
      await fs.mkdir(finished.postProcess, { recursive: true })
      await fs.mkdir(sibling.recording)
      await fs.writeFile(
        path.join(finished.postProcess, 'slot-1.lock'),
        'abandoned',
      )
      await fs.writeFile(
        path.join(sibling.recording, 'slot-1.lock'),
        'preserved',
      )
      await cleanupGlobalSlotRunDirectory({ lockDir, runId: 'finished' })
      await cleanupGlobalSlotRunDirectory({ lockDir, runId: 'finished' })
      expect(await fs.readdir(lockDir)).toEqual(['active'])
      expect(
        await fs.readFile(path.join(sibling.recording, 'slot-1.lock'), 'utf8'),
      ).toBe('preserved')
    } finally {
      await fs.rm(lockDir, { force: true, recursive: true })
    }
  })
})

describe('direct child directories', () => {
  const root = path.join(os.tmpdir(), 'slot-root')

  it('accepts a direct child, however the paths are spelled', () => {
    expect(isDirectChildDirectory(root, path.join(root, 'run-1'))).toBe(true)
    expect(isDirectChildDirectory(root, path.join(root, '.', 'run-1'))).toBe(
      true,
    )
  })

  it.each([
    ['the root itself', root],
    ['a sibling of the root', path.join(root, '..', 'sibling')],
    ['a parent of the root', path.dirname(root)],
    ['a grandchild', path.join(root, 'run-1', 'nested')],
    ['a path that climbs out', path.join(root, 'run-1', '..', '..', 'x')],
  ])('refuses %s', (_name, directory) => {
    expect(isDirectChildDirectory(root, directory)).toBe(false)
  })
})
