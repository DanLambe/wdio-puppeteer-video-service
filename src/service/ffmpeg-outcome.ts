import { StringDecoder } from 'node:string_decoder'
import { Utf8TailBuffer } from './utf8-tail-buffer.js'

export const FFMPEG_CLOSE_TIMEOUT_MS = 500

// A stopped job can still own its inputs and outputs until the child actually closes.
export class FfmpegCloseUnconfirmedError extends Error {
  constructor(
    operation: string,
    options?: ErrorOptions & { message?: string },
  ) {
    super(
      options?.message ??
        `FFmpeg ${operation} did not confirm close after forced termination. Files may still be in use.`,
      options,
    )
    this.name = 'FfmpegCloseUnconfirmedError'
  }
}

export function isFfmpegCloseUnconfirmed(error: unknown): boolean {
  return error instanceof FfmpegCloseUnconfirmedError
}

// The dynamic loader shares FFmpeg's stderr. Only ignore complete, recognized
// lines. A truncated diagnostic must never conceal an earlier decode error.
const preloadWarning =
  /^ERROR: ld\.so: object '[^'\r\n]+' from (?:LD_PRELOAD|--preload|\/etc\/ld\.so\.preload) cannot be preloaded \([^\r\n]+\): ignored\.\r?\n$/u
const versionWarning =
  /^[^:\r\n]+: [^:\r\n]+: no version information available \(required by [^\r\n]+\)\r?\n$/u
const MAX_LOADER_LINE = 4096

/** Only for service-controlled -loglevel error jobs. */
export class FfmpegDiagnostics {
  private readonly decoder = new StringDecoder('utf8')
  private readonly tail: Utf8TailBuffer
  private pending = ''
  private overflow = false
  private error = false
  private ignored = 0

  private readonly limit: number

  constructor(limit: number) {
    this.limit = limit
    this.tail = new Utf8TailBuffer(limit)
  }

  get ignoredLoaderWarnings(): number {
    return this.ignored
  }

  get hasError(): boolean {
    return this.error || /\S/u.test(this.pending)
  }

  append(chunk: Buffer): void {
    const text = this.decoder.write(chunk)
    let start = 0
    while (start < text.length) {
      const newline = text.indexOf('\n', start)
      const end = newline < 0 ? text.length : newline + 1
      const part = text.slice(start, end)
      if (
        this.overflow ||
        this.pending.length + part.length > MAX_LOADER_LINE
      ) {
        this.retain(this.pending + part)
        this.pending = ''
        this.overflow = newline < 0
      } else {
        this.pending += part
        if (newline >= 0) {
          if (
            preloadWarning.test(this.pending) ||
            versionWarning.test(this.pending)
          ) {
            this.ignored += 1
          } else {
            this.retain(this.pending)
          }
          this.pending = ''
        }
      }
      start = end
    }
  }

  peek(): string {
    return (this.tail.peek() + this.pending).slice(-this.limit)
  }

  finish(): string {
    this.retain(this.pending + this.decoder.end())
    this.pending = ''
    return this.tail.finish()
  }

  private retain(text: string): void {
    this.error ||= /\S/u.test(text)
    this.tail.appendText(text)
  }
}
