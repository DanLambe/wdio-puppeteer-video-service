import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  type AuditSignatureCommandResult,
  DEFAULT_RETRY_DELAYS_MS,
  isTransientAuditSignatureError,
  verifyNpmSignatures,
} from '../../scripts/verify-npm-signatures.js'

const scriptPath = path.resolve('scripts/verify-npm-signatures.ts')

const FETCH_ERROR_STDERR = [
  'npm error code FETCH_ERROR',
  'npm error errno FETCH_ERROR',
  'npm error invalid json response body at https://registry.npmjs.org/-/npm/v1/attestations/@cucumber%2fgherkin@42.0.1 reason: Unexpected token \'O\', "OK\\n" is not valid JSON',
].join('\n')

const SUCCESS_STDOUT = [
  'audited 845 packages in 2s',
  '',
  '845 packages have verified registry signatures',
  '287 packages have verified integrity and provenance',
].join('\n')

const splitJobs = (workflow: string): Map<string, string> => {
  const jobsSection = workflow.slice(workflow.indexOf('\njobs:\n'))
  const jobs = new Map<string, string>()
  const matches = [...jobsSection.matchAll(/^ {2}([\w-]+):$/gmu)]
  for (const [index, match] of matches.entries()) {
    const start = match.index ?? 0
    const end = matches[index + 1]?.index ?? jobsSection.length
    jobs.set(match[1] ?? '', jobsSection.slice(start, end))
  }
  return jobs
}

describe('verify-npm-signatures transient error classification', () => {
  it('classifies npm attestation FETCH_ERROR and non-JSON registry responses as transient', () => {
    expect(
      isTransientAuditSignatureError({
        status: 1,
        stdout: '',
        stderr: FETCH_ERROR_STDERR,
      }),
    ).toBe(true)
  })

  it.each([
    ['ECONNRESET', 'npm error code ECONNRESET'],
    ['ETIMEDOUT', 'npm error code ETIMEDOUT'],
    ['EAI_AGAIN', 'npm error code EAI_AGAIN'],
    ['E503', 'npm error code E503\nnpm error 503 Service Unavailable'],
    ['legacy npm ERR! E502', 'npm ERR! code E502'],
    [
      'non-JSON registry body without FETCH_ERROR code',
      'invalid json response body at https://registry.npmjs.org/-/npm/v1/attestations/foo@1.0.0',
    ],
  ])('classifies %s as transient', (_label, stderr) => {
    expect(
      isTransientAuditSignatureError({
        status: 1,
        stdout: '',
        stderr,
      }),
    ).toBe(true)
  })

  it.each([
    [
      'invalid registry signature',
      '1 package has an invalid registry signature:\nfoo@1.0.0',
    ],
    [
      'missing registry signature',
      '1 package has a missing registry signature:\nfoo@1.0.0',
    ],
    ['invalid attestation', '1 package has an invalid attestation:\nfoo@1.0.0'],
    ['EINVALID_SIGNATURE', 'npm error code EINVALID_SIGNATURE'],
    ['EINTEGRITY', 'npm error code EINTEGRITY'],
    [
      'real signature error even if FETCH_ERROR text appears alongside it',
      'npm error code FETCH_ERROR\n1 package has an invalid registry signature',
    ],
    ['unrelated generic failure', 'npm error something unexpected went wrong'],
  ])('does not classify %s as transient', (_label, stderr) => {
    expect(
      isTransientAuditSignatureError({
        status: 1,
        stdout: '',
        stderr,
      }),
    ).toBe(false)
  })

  it.each([
    'EINTEGRITYSIGNATURE',
    'EATTESTATIONVERIFY',
    '1 package has an \u001b[91minvalid\u001b[39m registry signature',
    '2 packages have \u001b[91mmissing\u001b[39m registry signatures',
    '1 package has an \u001b[91minvalid\u001b[39m attestation',
  ])(
    'gives verification failures on stdout priority over a fetch error: %s',
    (stdout) => {
      expect(
        isTransientAuditSignatureError({
          status: 1,
          stdout,
          stderr: FETCH_ERROR_STDERR,
        }),
      ).toBe(false)
    },
  )

  it('does not classify zero status, signal termination, or spawn error as transient', () => {
    expect(
      isTransientAuditSignatureError({
        status: 0,
        stdout: SUCCESS_STDOUT,
        stderr: '',
      }),
    ).toBe(false)
    expect(
      isTransientAuditSignatureError({
        status: null,
        stdout: '',
        stderr: FETCH_ERROR_STDERR,
      }),
    ).toBe(false)
    expect(
      isTransientAuditSignatureError({
        status: 1,
        stdout: '',
        stderr: FETCH_ERROR_STDERR,
        error: new Error('spawn ENOENT'),
      }),
    ).toBe(false)
  })
})

describe('verifyNpmSignatures retry behavior', () => {
  it('succeeds on the first attempt without sleeping', async () => {
    const stdout: string[] = []
    const stderr: string[] = []
    const sleeps: number[] = []

    const outcome = await verifyNpmSignatures({
      runCommand: () => ({
        status: 0,
        stdout: `${SUCCESS_STDOUT}\n`,
        stderr: '',
      }),
      sleep: async (ms) => {
        sleeps.push(ms)
      },
      writeStdout: (chunk) => {
        stdout.push(chunk)
      },
      writeStderr: (chunk) => {
        stderr.push(chunk)
      },
    })

    expect(outcome).toEqual({
      exitCode: 0,
      attempts: 1,
      stdout: `${SUCCESS_STDOUT}\n`,
      stderr: '',
    })
    expect(sleeps).toEqual([])
    expect(stdout.join('')).toContain('verified registry signatures')
    expect(stderr).toEqual([])
  })

  it('retries transient FETCH_ERROR failures with default backoff and succeeds once recovered', async () => {
    const responses: AuditSignatureCommandResult[] = [
      { status: 1, stdout: '', stderr: FETCH_ERROR_STDERR },
      { status: 1, stdout: '', stderr: FETCH_ERROR_STDERR },
      { status: 0, stdout: `${SUCCESS_STDOUT}\n`, stderr: '' },
    ]
    const sleeps: number[] = []
    const stdout: string[] = []
    const stderr: string[] = []
    let callIndex = 0

    const outcome = await verifyNpmSignatures({
      runCommand: () => {
        const next = responses[callIndex]
        callIndex += 1
        if (!next) {
          throw new Error('Unexpected extra attempt')
        }
        return next
      },
      sleep: async (ms) => {
        sleeps.push(ms)
      },
      writeStdout: (chunk) => {
        stdout.push(chunk)
      },
      writeStderr: (chunk) => {
        stderr.push(chunk)
      },
    })

    expect(outcome.exitCode).toBe(0)
    expect(outcome.attempts).toBe(3)
    expect(sleeps).toEqual([...DEFAULT_RETRY_DELAYS_MS])
    expect(stderr.join('')).toContain('attempt 1/3')
    expect(stderr.join('')).toContain('attempt 2/3')
    expect(stdout.join('')).toContain('verified registry signatures')
  })

  it('fails immediately on real signature mismatches with zero retries', async () => {
    const signatureError = '1 package has an invalid registry signature\n'
    const sleeps: number[] = []
    const stderr: string[] = []
    let calls = 0

    const outcome = await verifyNpmSignatures({
      runCommand: () => {
        calls += 1
        return { status: 1, stdout: '', stderr: signatureError }
      },
      sleep: async (ms) => {
        sleeps.push(ms)
      },
      writeStdout: vi.fn(),
      writeStderr: (chunk) => {
        stderr.push(chunk)
      },
    })

    expect(calls).toBe(1)
    expect(outcome.exitCode).toBe(1)
    expect(outcome.attempts).toBe(1)
    expect(sleeps).toEqual([])
    expect(stderr.join('')).toBe(signatureError)
  })

  it('returns the failure exit code after bounded retries are exhausted', async () => {
    const sleeps: number[] = []
    let calls = 0

    const outcome = await verifyNpmSignatures({
      retryDelaysMs: [100, 200],
      runCommand: () => {
        calls += 1
        return { status: 2, stdout: '', stderr: FETCH_ERROR_STDERR }
      },
      sleep: async (ms) => {
        sleeps.push(ms)
      },
      writeStdout: vi.fn(),
      writeStderr: vi.fn(),
    })

    expect(calls).toBe(3)
    expect(outcome.exitCode).toBe(2)
    expect(outcome.attempts).toBe(3)
    expect(sleeps).toEqual([100, 200])
  })

  it('rethrows spawn errors without retrying', async () => {
    const spawnFailure = new Error('spawn ENOENT')
    const sleeps: number[] = []

    await expect(
      verifyNpmSignatures({
        runCommand: () => ({
          status: null,
          stdout: '',
          stderr: '',
          error: spawnFailure,
        }),
        sleep: async (ms) => {
          sleeps.push(ms)
        },
        writeStdout: () => {},
        writeStderr: () => {},
      }),
    ).rejects.toThrow('spawn ENOENT')
    expect(sleeps).toEqual([])
  })
})

describe('verify-npm-signatures CLI execution and CI wiring', () => {
  it('runs directly under Node without tsx using npm_execpath', async () => {
    const tempDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'wdio-video-sig-audit-'),
    )
    try {
      const fakeNpmPath = path.join(tempDir, 'fake-npm.mjs')
      await fs.writeFile(
        fakeNpmPath,
        [
          "const args = process.argv.slice(2).join(' ')",
          "if (args !== 'audit signatures') {",
          "  process.stderr.write('unexpected args: ' + args + '\\n')",
          '  process.exit(2)',
          '}',
          "process.stdout.write('audited 10 packages in 1s\\n')",
        ].join('\n'),
      )

      const run = spawnSync(process.execPath, [scriptPath], {
        encoding: 'utf8',
        env: { ...process.env, npm_execpath: fakeNpmPath },
        windowsHide: true,
      })

      expect(run.error).toBeUndefined()
      expect(run.status).toBe(0)
      expect(run.stdout).toContain('audited 10 packages in 1s')

      await fs.writeFile(
        fakeNpmPath,
        "process.stdout.write('1 package has an invalid attestation\\n')\nprocess.exitCode = 1\n",
      )
      const failed = spawnSync(process.execPath, [scriptPath], {
        encoding: 'utf8',
        env: { ...process.env, npm_execpath: fakeNpmPath },
        windowsHide: true,
      })
      expect(failed.error).toBeUndefined()
      expect(failed.status).toBe(1)
      expect(failed.stdout).toContain('invalid attestation')
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true })
    }
  })

  it('wires package.json and CI signature verification steps to the retry helper', async () => {
    const [packageText, prChecks, publishWorkflow] = await Promise.all([
      fs.readFile('package.json', 'utf8'),
      fs.readFile('.github/workflows/pull-request-checks.yaml', 'utf8'),
      fs.readFile('.github/workflows/publish.yaml', 'utf8'),
    ])
    const packageJson = JSON.parse(packageText) as {
      scripts?: Record<string, string>
    }

    expect(packageJson.scripts?.['audit:signatures']).toBe(
      'node scripts/verify-npm-signatures.ts',
    )

    expect(prChecks).not.toContain('corepack npm audit signatures')
    expect(publishWorkflow).not.toContain('corepack npm audit signatures')

    const prJobs = splitJobs(prChecks)
    for (const jobName of ['verify', 'e2e', 'windows-advanced']) {
      const job = prJobs.get(jobName) ?? ''
      const installIndex = job.indexOf('corepack npm ci --ignore-scripts')
      const auditIndex = job.indexOf('corepack npm run audit:signatures')
      expect(installIndex, jobName).toBeGreaterThan(-1)
      expect(auditIndex, jobName).toBeGreaterThan(installIndex)
      const rebuildIndex = job.indexOf('corepack npm rebuild')
      if (rebuildIndex !== -1) {
        expect(auditIndex, jobName).toBeLessThan(rebuildIndex)
      }
    }

    const verifyAndPackJob =
      splitJobs(publishWorkflow).get('verify-and-pack') ?? ''
    expect(verifyAndPackJob).toContain('corepack npm run audit:signatures')
    expect(
      verifyAndPackJob.indexOf('corepack npm run audit:signatures'),
    ).toBeGreaterThan(
      verifyAndPackJob.indexOf('corepack npm ci --ignore-scripts'),
    )
  })
})
