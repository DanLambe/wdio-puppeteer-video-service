import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import semver from 'semver'
import { describe, expect, it, vi } from 'vitest'
import {
  assertWdioCompatibility,
  checkInstalledWdio,
  latestEligibleWdio,
  readWdioReleases,
} from '../../scripts/check-latest-wdio.js'

const metadata = JSON.parse(readFileSync('package.json', 'utf8')) as {
  engines: { node: string }
  devEngines: { runtime: { version: string } }
  devDependencies: Record<string, string>
}

describe('Node and WebdriverIO compatibility', () => {
  it('matches both Node minimums and excludes unsupported release lines', () => {
    const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
    expect(metadata.engines.node).toBe(lock.packages[''].engines.node)
    for (const range of [
      metadata.engines.node,
      metadata.devEngines.runtime.version,
    ]) {
      for (const version of ['24.22.1', '24.24.0', '26.12.1', '26.14.0']) {
        expect(semver.satisfies(version, range), version).toBe(true)
      }
      for (const version of ['22.23.4', '24.22.0', '25.9.0', '26.12.0']) {
        expect(semver.satisfies(version, range), version).toBe(false)
      }
    }
    expect(
      semver.subset(
        metadata.engines.node,
        lock.packages['node_modules/webdriverio'].engines.node,
      ),
    ).toBe(true)
  })

  it('selects the highest stable 10.x eligible at the cutoff, irrespective of Node', () => {
    const time = {
      '10.10.0': '2026-11-02T12:00:00Z',
      '10.11.0': '2026-11-02T12:00:01Z',
      '10.9.0': '2026-11-01T00:00:00Z',
      '10.12.0-rc.1': '2026-11-01T00:00:00Z',
      '11.0.0': '2026-11-01T00:00:00Z',
    }
    const releases = { time, versions: Object.keys(time) }
    const now = Date.parse('2026-11-04T12:00:00Z')
    expect(latestEligibleWdio(releases, 2, now)).toBe('10.10.0')
    expect(latestEligibleWdio(releases, 0, now)).toBe('10.11.0')
    expect(() => latestEligibleWdio(releases, 4, now)).toThrow('No stable')
    expect(() => latestEligibleWdio(releases, Number.NaN)).toThrow(
      'min-release-age',
    )
  })

  it('rejects a silent downgrade or a new Node requirement even within WDIO 10', () => {
    const wdio = {
      version: '10.2.0',
      engines: { node: '>=22.23.4 <23 || ^24.22.1 || >=26.12.1' },
    }
    const range = metadata.engines.node
    expect(() => assertWdioCompatibility(wdio, '10.2.0', range)).not.toThrow()
    expect(() => assertWdioCompatibility(wdio, '10.3.0', range)).toThrow(
      'got 10.2.0',
    )
    expect(() => assertWdioCompatibility(wdio, '10.2.0', '>=24')).toThrow(
      'engines.node',
    )
  })

  it.each([undefined, '', 'broken', 24])(
    'explains an absent or malformed Node engine %s',
    (node) => {
      const wdio = {
        version: '10.2.0',
        ...(node === undefined ? {} : { engines: { node } }),
      }
      expect(() =>
        assertWdioCompatibility(wdio, '10.2.0', metadata.engines.node),
      ).toThrow(
        'webdriverio@10.2.0 has a missing or invalid engines.node range',
      )
    },
  )

  it('retries transient registry errors within a single bounded budget', async () => {
    const data = { time: { '10.2.0': '2026-11-06' }, versions: ['10.2.0'] }
    const view = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error(), { stderr: 'npm error code E503' }),
      )
      .mockRejectedValueOnce(Object.assign(new Error(), { killed: true }))
      .mockResolvedValue(JSON.stringify([data]))
    const sleep = vi.fn().mockResolvedValue(undefined)
    await expect(readWdioReleases(view, sleep)).resolves.toEqual(data)
    expect(sleep.mock.calls).toEqual([[2000], [5000]])
    expect(view).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['ECONNRESET', 3],
    ['ERESPONSETIMEOUT', 3],
    ['FETCH_ERROR', 3],
    ['E429', 3],
    ['E401', 1],
    ['E404', 1],
    ['EINTEGRITY', 1],
  ] as const)(
    'stops after the expected number of requests for %s',
    async (code, attempts) => {
      const error = Object.assign(new Error(code), {
        stderr: `npm error code ${code}`,
      })
      const view = vi.fn().mockRejectedValue(error)
      await expect(readWdioReleases(view, async () => {})).rejects.toBe(error)
      expect(view).toHaveBeenCalledTimes(attempts)
    },
  )

  it('reads the consumer config from outside the repo and never retries a version mismatch', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'wdio-consumer-check-'))
    const consumer = path.join(root, 'consumer')
    const cli = path.join(root, 'fake-npm.mjs')
    const script = pathToFileURL(
      path.resolve('scripts/check-latest-wdio.ts'),
    ).href
    try {
      const driver = path.join(consumer, 'node_modules', 'webdriverio')
      await mkdir(driver, { recursive: true })
      await writeFile(path.join(consumer, 'package.json'), '{}')
      await writeFile(path.join(consumer, 'age'), '2')
      await writeFile(
        path.join(driver, 'package.json'),
        JSON.stringify({ version: '10.1.0', engines: metadata.engines }),
      )
      await writeFile(
        cli,
        `
        import { appendFileSync, readFileSync } from 'node:fs'
        if (process.argv[2] === 'config') {
          console.log(readFileSync('age', 'utf8'))
        } else {
          appendFileSync('views', 'v')
          console.log(JSON.stringify({ versions: ['10.2.0'], time: { '10.2.0': '2020-01-01' } }))
        }
      `,
      )
      const result = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { checkLatestWdio } from ${JSON.stringify(script)}; await checkLatestWdio('consumer')`,
        ],
        {
          cwd: root,
          env: { npm_execpath: cli },
          encoding: 'utf8',
          timeout: 4000,
          windowsHide: true,
        },
      )
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('Expected webdriverio@10.2.0, got 10.1.0')
      expect(readFileSync(path.join(consumer, 'views'), 'utf8')).toBe('v')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each(['dependencies', 'devDependencies'])(
    'rejects mixed versions in the installed %s even when webdriverio is current',
    async (field) => {
      const root = await mkdtemp(path.join(tmpdir(), 'wdio-version-check-'))
      const install = async (name: string, version: string) => {
        const dir = path.join(root, 'node_modules', name)
        await mkdir(dir, { recursive: true })
        await writeFile(
          path.join(dir, 'package.json'),
          JSON.stringify({ version, engines: metadata.engines }),
        )
      }
      try {
        await writeFile(
          path.join(root, 'package.json'),
          JSON.stringify({
            [field]: {
              webdriverio: '10',
              '@wdio/allure-reporter': '10',
              'puppeteer-core': '25',
            },
          }),
        )
        await install('webdriverio', '10.2.0')
        await install('@wdio/allure-reporter', '10.1.0')
        expect(() => checkInstalledWdio(root, '10.2.0')).toThrow(
          'Expected @wdio/allure-reporter@10.2.0, got 10.1.0',
        )
        await install('@wdio/allure-reporter', '10.2.0')
        expect(() => checkInstalledWdio(root, '10.2.0')).not.toThrow()
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it('isolates the public Corepack install from publishing and keeps the Windows command shim', () => {
    const action = readFileSync('.github/actions/setup-node/action.yml', 'utf8')
    const install =
      action
        .split('- name: Install Corepack')[1]
        ?.split('- name: Show Toolchain')[0] ?? ''
    expect(install).toContain("NODE_AUTH_TOKEN: ''")
    expect(install).toMatch(
      /NPM_CONFIG_USERCONFIG: \$\{\{ runner.temp \}\}\/tools\/empty\.npmrc/u,
    )
    expect(install).toMatch(
      /: > tools\/empty\.npmrc\s+npm install --prefix tools --ignore-scripts/u,
    )
    const remove = install.indexOf('rm -f tools/node_modules/.bin/corepack.ps1')
    expect(remove).toBeGreaterThan(
      install.indexOf('npm install --prefix tools'),
    )
    expect(remove).toBeLessThan(install.indexOf('$GITHUB_PATH'))
  })

  it('keeps the full Node 26 matrix and checks latest peers on Node 24', () => {
    const action = readFileSync('.github/actions/setup-node/action.yml', 'utf8')
    const validation = readFileSync(
      '.github/workflows/release-validation.yaml',
      'utf8',
    )
    expect(action).toContain("default: '26.x'")
    expect(action).toContain('check-latest: true')
    expect(action).toContain('--ignore-scripts')
    expect(action).toContain('corepack npm --version')
    expect(
      validation.match(/node-version: \$\{\{ matrix.node \}\}/gu),
    ).toHaveLength(2)
    for (const os of ['ubuntu-latest', 'windows-latest']) {
      expect(validation).toContain(
        `node: '24.x', os: ${os}, dependencies: latest`,
      )
      expect(validation).toContain(`node: '24.x', os: ${os}, peers: latest`)
    }
    const [minimum, latest] =
      validation.split('\njobs:')[0]?.split('LATEST_SUPPORTED_PEERS: >-') ?? []
    expect(
      validation.match(/\$\{\{ env.LATEST_SUPPORTED_PEERS \}\}/gu),
    ).toHaveLength(4)
    expect(latest?.split(/\s+/u)).toEqual(
      expect.arrayContaining(['puppeteer-core@25', 'expect-webdriverio@8']),
    )
    for (const name of Object.keys(metadata.devDependencies).filter(
      (name) => name.startsWith('@wdio/') || name === 'webdriverio',
    )) {
      expect(minimum?.split(/\s+/u)).toContain(`${name}@10.1.0`)
      expect(latest?.split(/\s+/u)).toContain(`${name}@10`)
    }
  })
})
