import fs from 'node:fs/promises'
import path from 'node:path'
import { isVideoManifest, type VideoManifestV1 } from '../manifest.js'
import {
  type OutputRootKind,
  resolveConfiguredDirectory,
} from '../service/global-slot-directory.js'
import { writeFileAtomically } from './atomic-write.js'
import { readReporterFragments } from './fragments.js'
import { renderStaticVideoReport } from './html-renderer.js'
import { createReportModel } from './report-model.js'
import type { ReporterDiagnostic } from './types.js'

const MANIFEST_FILE_NAME = 'manifest.json'

export interface GenerateVideoReportOptions {
  readonly outputDir: string
  readonly rootKind?: OutputRootKind
  readonly runId: string
  readonly manifest?: unknown
}

export interface GeneratedVideoReport {
  readonly path: string
  readonly itemCount: number
  readonly diagnosticCount: number
}

interface ResolvedManifest {
  readonly manifest?: VideoManifestV1
  readonly diagnostics: ReporterDiagnostic[]
}

export const generateVideoReportForRun = async (
  options: GenerateVideoReportOptions,
): Promise<GeneratedVideoReport | undefined> => {
  const outputDir =
    options.rootKind === 'plain'
      ? path.resolve(options.outputDir)
      : await resolveConfiguredDirectory(options.outputDir)
  const { fragments, invalidFiles } = await readReporterFragments(
    outputDir,
    options.runId,
    'plain',
  )
  if (fragments.length === 0 && invalidFiles.length === 0) {
    return undefined
  }

  const diagnostics = invalidFiles.map<ReporterDiagnostic>((fileName) => ({
    code: 'invalid-reporter-fragment',
    message: `Ignored invalid reporter fragment: ${fileName}`,
  }))
  const resolvedManifest = await resolveManifest(outputDir, options.manifest)
  diagnostics.push(...resolvedManifest.diagnostics)
  const run = resolvedManifest.manifest?.runs.find(
    (candidate) => candidate.id === options.runId,
  )
  if (resolvedManifest.manifest && !run) {
    diagnostics.push({
      code: 'missing-manifest-run',
      message: `Manifest v1 does not contain run ${options.runId}`,
    })
  }

  const model = await createReportModel({
    outputDir,
    runId: options.runId,
    fragments,
    run,
    initialDiagnostics: diagnostics,
  })
  const reportFileName = fragments[0]?.reportFileName ?? 'video-report.html'
  const reportPath = path.join(outputDir, reportFileName)
  // Only a manifest the report could read, and that is on disk beside it.
  const linksManifest =
    resolvedManifest.manifest !== undefined &&
    (await isFile(path.join(outputDir, MANIFEST_FILE_NAME)))
  await writeReportAtomically(
    reportPath,
    renderStaticVideoReport(
      linksManifest
        ? { ...model, manifestFileName: MANIFEST_FILE_NAME }
        : model,
    ),
  )
  return {
    path: reportPath,
    itemCount: model.items.length,
    diagnosticCount: model.diagnostics.length,
  }
}

const isFile = async (filePath: string): Promise<boolean> =>
  fs
    .stat(filePath)
    .then((stats) => stats.isFile())
    .catch(() => false)

const resolveManifest = async (
  outputDir: string,
  suppliedManifest: unknown,
): Promise<ResolvedManifest> => {
  if (suppliedManifest !== undefined) {
    return validateManifestValue(suppliedManifest)
  }
  try {
    const manifestValue = JSON.parse(
      await fs.readFile(path.join(outputDir, MANIFEST_FILE_NAME), 'utf8'),
    ) as unknown
    return validateManifestValue(manifestValue)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        diagnostics: [
          {
            code: 'missing-manifest',
            message:
              'manifest.json was not found; test outcomes have no video associations',
          },
        ],
      }
    }
    return {
      diagnostics: [
        {
          code: 'invalid-manifest',
          message:
            'manifest.json could not be parsed; test outcomes have no video associations',
        },
      ],
    }
  }
}

const validateManifestValue = (value: unknown): ResolvedManifest => {
  if (isVideoManifest(value)) {
    return { manifest: value, diagnostics: [] }
  }
  return {
    diagnostics: [
      {
        code: 'invalid-manifest',
        message: 'manifest.json is not a valid Manifest v1 document',
      },
    ],
  }
}

const writeReportAtomically = async (
  reportPath: string,
  content: string,
): Promise<void> => {
  await fs.mkdir(path.dirname(reportPath), { recursive: true })
  await writeFileAtomically(reportPath, content)
}

export { renderStaticVideoReport } from './html-renderer.js'
