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

// Only use this with service-controlled -loglevel error invocations.
export function hasFfmpegError(chunk: Buffer): boolean {
  return /\S/u.test(chunk.toString('utf8'))
}
