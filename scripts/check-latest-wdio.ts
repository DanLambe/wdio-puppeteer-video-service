import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify, stripVTControlCharacters } from 'node:util'
import semver from 'semver'

const execute = promisify(execFile)
const repository = path.resolve(import.meta.dirname, '..')
const retryDelays = [2_000, 5_000]
const transientCodes = new Set([
  'FETCH_ERROR',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ERR_SOCKET_TIMEOUT',
  'ECONNECTIONTIMEOUT',
  'EIDLETIMEOUT',
  'ERESPONSETIMEOUT',
  'ETRANSFERTIMEOUT',
  'E408',
  'E429',
])

interface Releases {
  versions: string[]
  time: Record<string, string>
}

// npm prefers engine-compatible versions when resolving a range. Compare
// against publication dates independently so an older Node cannot hide drift.
export function latestEligibleWdio(
  releases: Releases,
  ageDays: number,
  now = Date.now(),
): string {
  if (!Number.isFinite(ageDays) || ageDays < 0) {
    throw new Error('Expected a non-negative npm min-release-age')
  }
  const cutoff = now - ageDays * 86_400_000
  const eligible = releases.versions.filter(
    (version) => Date.parse(releases.time[version] ?? '') <= cutoff,
  )
  const latest = semver.maxSatisfying(eligible, '10')
  if (!latest) {
    throw new Error('No stable WebdriverIO 10 release meets min-release-age')
  }
  return latest
}

export function assertWdioCompatibility(
  wdio: { version: string; engines?: { node?: unknown } },
  expected: string,
  supported: string,
  name = 'webdriverio',
): void {
  if (wdio.version !== expected) {
    throw new Error(
      `Expected ${name}@${expected}, got ${wdio.version}. Check the Node version and dependency resolution.`,
    )
  }
  const range = wdio.engines?.node
  if (typeof range !== 'string' || !range.trim() || !semver.validRange(range)) {
    throw new Error(
      `${name}@${expected} has a missing or invalid engines.node range`,
    )
  }
  if (!semver.subset(supported, range)) {
    throw new Error(
      `Review engines.node (${supported}) against ${name}@${expected} (${range})`,
    )
  }
}

// Check the packages explicitly requested by this project. The installed
// consumer uses a smaller set than the repository's full framework matrix.
export function checkInstalledWdio(directory: string, expected: string): void {
  const manifest = JSON.parse(
    readFileSync(path.join(directory, 'package.json'), 'utf8'),
  ) as {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }
  const supported = JSON.parse(
    readFileSync(path.join(repository, 'package.json'), 'utf8'),
  ).engines.node
  const names = Object.keys({
    ...manifest.dependencies,
    ...manifest.devDependencies,
  }).filter((name) => name.startsWith('@wdio/'))
  for (const name of ['webdriverio', ...names]) {
    const installed = JSON.parse(
      readFileSync(
        path.join(directory, 'node_modules', name, 'package.json'),
        'utf8',
      ),
    )
    assertWdioCompatibility(installed, expected, supported, name)
  }
}

function transientRegistryFailure(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false
  }
  const { killed, stderr } = error as { killed?: boolean; stderr?: string }
  if (killed) {
    return true
  }
  const code = /^npm (?:error|ERR!) code (\w+)/mu.exec(
    stripVTControlCharacters(stderr ?? ''),
  )?.[1]
  return (
    code !== undefined && (transientCodes.has(code) || /^E5\d\d$/u.test(code))
  )
}

export async function readWdioReleases(
  view: () => Promise<string>,
  sleep: (ms: number) => Promise<void> = delay,
): Promise<Releases> {
  for (let attempt = 0; ; attempt++) {
    try {
      const data = JSON.parse(await view()) as Releases | [Releases]
      return Array.isArray(data) ? data[0] : data
    } catch (error) {
      const wait = retryDelays[attempt]
      if (wait === undefined || !transientRegistryFailure(error)) {
        throw error
      }
      console.warn(
        `Transient npm view failure for webdriverio. Retrying in ${wait} ms.`,
      )
      await sleep(wait)
    }
  }
}

export async function checkLatestWdio(directory: string): Promise<void> {
  const cli = process.env.npm_execpath
  if (!cli) {
    throw new Error('Run the WebdriverIO check through npm')
  }
  const npm = async (...args: string[]) => {
    const result = await execute(process.execPath, [cli, ...args], {
      cwd: directory,
      encoding: 'utf8',
      timeout: 20_000,
      killSignal: 'SIGKILL',
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    })
    return result.stdout
  }
  const ageDays = Number(await npm('config', 'get', 'min-release-age'))
  // Keep one retry budget across npm transport failures and CLI timeouts.
  const releases = await readWdioReleases(() =>
    npm(
      'view',
      'webdriverio',
      'time',
      'versions',
      '--json',
      '--fetch-retries=0',
      '--fetch-timeout=15000',
    ),
  )
  const expected = latestEligibleWdio(releases, ageDays)
  checkInstalledWdio(directory, expected)
  console.log(
    `Node ${process.version}, WebdriverIO packages match latest eligible 10.x: ${expected}`,
  )
}

if (import.meta.main) {
  await checkLatestWdio(process.cwd())
}
