import { spawnSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { stripVTControlCharacters } from 'node:util'

export interface AuditSignatureCommandResult {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
  readonly error?: Error
}

export interface VerifyNpmSignaturesOptions {
  readonly retryDelaysMs?: readonly number[]
  readonly runCommand?: () => AuditSignatureCommandResult
  readonly sleep?: (ms: number) => Promise<void>
  readonly writeStdout?: (chunk: string) => void
  readonly writeStderr?: (chunk: string) => void
}

export interface VerifyNpmSignaturesResult {
  readonly exitCode: number
  readonly attempts: number
  readonly stdout: string
  readonly stderr: string
}

export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000]

const SIGNATURE_FAILURE_PATTERN =
  /\b(?:EINVALID_SIGNATURE|EINTEGRITY|EINTEGRITYSIGNATURE|EATTESTATIONVERIFY)\b|(?:missing|invalid) registry signature|invalid attestation/iu

const TRANSIENT_NPM_ERROR_CODE_PATTERN =
  /^npm (?:error|ERR!) code (?:FETCH_ERROR|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ESOCKETTIMEDOUT|EAI_AGAIN|ENOTFOUND|ERR_SOCKET_TIMEOUT|E429|E500|E502|E503|E504)\b/imu

const TRANSIENT_REGISTRY_BODY_PATTERN =
  /invalid json response body at https?:\/\/registry\.npmjs\.org\//iu

/**
 * Identifies transient npm registry/network failures during `npm audit signatures`.
 * Real signature or attestation mismatches always return false so they fail immediately.
 */
export const isTransientAuditSignatureError = (
  result: AuditSignatureCommandResult,
): boolean => {
  if (result.error || result.status === 0 || result.status === null) {
    return false
  }
  const combinedOutput = stripVTControlCharacters(
    `${result.stdout}\n${result.stderr}`,
  )
  if (SIGNATURE_FAILURE_PATTERN.test(combinedOutput)) {
    return false
  }
  return (
    TRANSIENT_NPM_ERROR_CODE_PATTERN.test(combinedOutput) ||
    TRANSIENT_REGISTRY_BODY_PATTERN.test(combinedOutput)
  )
}

// Run the npm that launched this script rather than resolving one from PATH.
const runNpmAuditSignatures = (): AuditSignatureCommandResult => {
  const npmCli = process.env.npm_execpath
  if (!npmCli) {
    throw new Error(
      'Run this check through npm: corepack npm run audit:signatures',
    )
  }
  const result = spawnSync(process.execPath, [npmCli, 'audit', 'signatures'], {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    ...(result.error ? { error: result.error } : {}),
  }
}

export const verifyNpmSignatures = async (
  options: VerifyNpmSignaturesOptions = {},
): Promise<VerifyNpmSignaturesResult> => {
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS
  const maxAttempts = retryDelaysMs.length + 1
  const runCommand = options.runCommand ?? runNpmAuditSignatures
  const sleep =
    options.sleep ??
    (async (ms: number): Promise<void> => {
      await delay(ms)
    })
  const writeStdout =
    options.writeStdout ??
    ((chunk: string): void => {
      process.stdout.write(chunk)
    })
  const writeStderr =
    options.writeStderr ??
    ((chunk: string): void => {
      process.stderr.write(chunk)
    })

  const emitOutput = (result: AuditSignatureCommandResult): void => {
    if (result.stdout.length > 0) {
      writeStdout(result.stdout)
    }
    if (result.stderr.length > 0) {
      writeStderr(result.stderr)
    }
  }

  const runAttempt = async (
    attemptIndex: number,
  ): Promise<VerifyNpmSignaturesResult> => {
    const attemptNumber = attemptIndex + 1
    const result = runCommand()
    if (result.error) {
      throw result.error
    }
    if (result.status === 0) {
      emitOutput(result)
      return {
        exitCode: 0,
        attempts: attemptNumber,
        stdout: result.stdout,
        stderr: result.stderr,
      }
    }

    const delayMs = retryDelaysMs[attemptIndex]
    if (delayMs !== undefined && isTransientAuditSignatureError(result)) {
      const detail = result.stderr.trim()
      const suffix = detail.length > 0 ? `\n${detail}` : ''
      writeStderr(
        `Transient npm registry error during "npm audit signatures" (attempt ${attemptNumber.toString()}/${maxAttempts.toString()}); retrying in ${delayMs.toString()}ms...${suffix}\n`,
      )
      await sleep(delayMs)
      return runAttempt(attemptIndex + 1)
    }

    emitOutput(result)
    return {
      exitCode: result.status ?? 1,
      attempts: attemptNumber,
      stdout: result.stdout,
      stderr: result.stderr,
    }
  }

  return runAttempt(0)
}

const isExecutedDirectly = (() => {
  const argvPath = process.argv[1]
  return argvPath ? import.meta.url === pathToFileURL(argvPath).href : false
})()

if (isExecutedDirectly) {
  const outcome = await verifyNpmSignatures()
  process.exitCode = outcome.exitCode
}
