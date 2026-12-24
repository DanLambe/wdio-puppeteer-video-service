# WDIO Puppeteer Video Service

[![npm version](https://img.shields.io/npm/v/wdio-puppeteer-video-service)](https://www.npmjs.com/package/wdio-puppeteer-video-service)
[![npm downloads](https://img.shields.io/npm/dm/wdio-puppeteer-video-service)](https://www.npmjs.com/package/wdio-puppeteer-video-service)
[![License](https://img.shields.io/npm/l/wdio-puppeteer-video-service)](./LICENSE)
[![Sonar Quality Gate](https://sonarcloud.io/api/project_badges/measure?project=DanLambe_wdio-puppeteer-video-service&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=DanLambe_wdio-puppeteer-video-service)

A WebdriverIO 10 service that records Chromium sessions through Puppeteer and CDP.

> **2.0, for WebdriverIO 10, is not stable yet**
> It is released as `2.0.0-rc.N` candidates under npm's `next` tag and
> evaluated before `2.0.0` becomes `latest`. Until then, `latest` stays on 1.x,
> for WebdriverIO 9. See [Installation](#installation) for how to install a 2.0
> candidate. Upgrading from 1.x? See
> [Migrating from 1.x to 2.0](./MIGRATION.md#migrating-from-1x-to-20).

Features:

- Records per test/scenario or per spec.
- Follows the tab a WebDriver BiDi test drives, with optional segmented output and FFmpeg merging.
- Supports retry-only capture and independent artifact retention rules.
- Provides cross-worker recording limits and crash-tolerant lifecycle cleanup.
- Uses local, deterministic Mocha, Jasmine, and Cucumber fixtures in CI.
- Produces a crash-tolerant Manifest v1 and an offline static HTML report.
- Optionally attaches retained recordings to the active Allure test.

## Architecture

```mermaid
flowchart LR
  launcher["WDIO launcher process"] --> context["Versioned run and retry context"]
  context --> workers["WDIO worker services"]
  workers --> coordinator["Recording entity coordinator"]
  coordinator --> capture["Puppeteer screencast controller"]
  capture --> media["FFmpeg media pipeline"]
  workers --> journals["Crash-tolerant worker journals"]
  media --> journals
  journals --> manifest["Manifest v1 aggregation"]
  manifest --> report["Offline static HTML report"]
```

The launcher owns cross-worker initialization and final aggregation. Each
worker normalizes WDIO hooks into recording entities, owns one capture session,
and publishes media through bounded process and global leases. WDIO may control
Chrome through BiDi while Puppeteer attaches through CDP for screencasting.

## Installation

Install the service with a supported Puppeteer Core release:

This guide documents 2.0. Until `2.0.0` is stable, install a 2.0 release
candidate with an explicit range:

```bash
npm install --save-dev wdio-puppeteer-video-service@^2.0.0-rc.0 puppeteer-core@^25.0.2
```

The range matches 2.x only, so if no 2.0 candidate is on npm yet, npm stops with
`ETARGET` instead of installing 1.x. Don't install `@next` for this: until the
first 2.0 candidate is published, `next` still points to the last 1.0
candidate. An unqualified install resolves to `latest`, which is 1.x and
supports WebdriverIO 9 only ([WebdriverIO 9](./SUPPORT.md#webdriverio-9)).

The project must use WebdriverIO 10, with every WebdriverIO package on the same
major version, for example:

```bash
npm install --save-dev webdriverio@10 @wdio/cli@10 @wdio/local-runner@10 @wdio/mocha-framework@10
```

Install `@wdio/allure-reporter` separately when using the optional Allure
integration:

```bash
npm install --save-dev @wdio/allure-reporter@10
```

Upgrading from 1.x? For stricter option checks and how recording follows
the tab a WebDriver BiDi test drives, see
[Migrating from 1.x to 2.0](./MIGRATION.md#migrating-from-1x-to-20). From 0.8,
see [Migrating from 0.8 to 1.0](#migrating-from-08-to-10) first.

## Configuration

Add the service to `wdio.conf.ts`:

```typescript
export const config = {
  services: [
    [
      'puppeteer-video',
      {
        outputDir: 'videos',
        recording: {
          scope: 'test',
          retain: 'failures',
        },
        capture: {
          fps: 24,
        },
        logLevel: 'warn',
      },
    ],
  ],
}
```

Every option is optional; this example only shows the shape and a few common
choices. [Option Reference](#option-reference) documents all of them with their
defaults. Add options such as `capture.crop`, `recording.filters`,
`processing.ffmpeg.path`, and `integrations.allure` deliberately rather than by
copying a full list, because each one changes what is recorded or what has to be
installed.

Register the service by package name so WDIO can load both its named launcher
export and its default worker export in the correct processes. Direct imported
class registration is rejected before browser startup because it cannot load
the launcher. Configuration is validated during plugin initialization. Unknown
keys, invalid values, and removed 0.8 aliases throw a path-specific `TypeError`.

### Running on GitHub Actions

The `ci` profile suits a standard hosted runner (see
[Parallel Performance Tuning](#parallel-performance-tuning)), and the reporter
adds a report you can open from the downloaded artifact:

```typescript
import WdioPuppeteerVideoReporter from 'wdio-puppeteer-video-service/reporter'

const outputDir = 'videos'

export const config: WebdriverIO.Config = {
  services: [
    [
      'puppeteer-video',
      {
        outputDir,
        profile: process.env.CI ? 'ci' : 'default',
        // For a suite that mostly passes, see "Choosing the capture encoding":
        // capture: { encoding: 'auto' },
      },
    ],
  ],
  reporters: ['spec', [WdioPuppeteerVideoReporter, { outputDir }]],
}
```

FFmpeg must be available to the job ([Prerequisites](#prerequisites)), for
example from the runner's package manager. Upload `outputDir` in a step of its
own with a status condition, so a failing test step does not skip it:

```yaml
- name: Install FFmpeg
  run: sudo apt-get update && sudo apt-get install --yes ffmpeg
- name: Run tests
  run: npx wdio run wdio.conf.ts
- name: Upload videos
  if: ${{ !cancelled() }}
  uses: actions/upload-artifact@v4
  with:
    name: test-videos
    path: videos/
    if-no-files-found: ignore
    retention-days: 7
```

The directory holds the kept videos, `manifest.json` and `video-report.html`,
which links the videos by relative path, so the downloaded artifact opens
offline. The service removes its own working files when the run ends.

### Failing CI When a Recording Is Missing

WDIO's exit code covers the tests, not the recordings. WebdriverIO logs an error
thrown by a service hook and carries on, so `failurePolicy: 'error'` puts the
error in the log after cleanup but does not make a passing run exit non-zero. To
fail the job, check `manifest.json` after the run. Save this as
`verify-recordings.mjs` in the project that has the service installed:

```js
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { validateVideoManifest } from 'wdio-puppeteer-video-service/manifest'

const [outputDir = 'videos', minimumEntries = '1'] = process.argv.slice(2)
// Tests your configuration leaves out: `filters` and `attempts: 'retries'`.
const intendedSkips = new Set(['filtered', 'not-a-retry-attempt'])
const problems = []

const findFileProblem = (file, size) => {
  try {
    const stats = statSync(path.join(outputDir, file), { throwIfNoEntry: false })
    if (!stats?.isFile() || stats.size === 0) {
      return `${file} is missing, empty or not a file`
    }
    if (stats.size !== size) {
      return `${file} has ${stats.size} bytes, but the manifest lists ${size}`
    }
  } catch (error) {
    return `${file} cannot be checked: ${error.message}`
  }
}

const checkEntry = ({ attempt, capture, processing, spec, test }) => {
  const report = (problem) => {
    problems.push(`${test?.name ?? spec} (attempt ${attempt}): ${problem}`)
  }
  const { decision, final, reason = 'no reason', segments } = capture
  if (decision === 'failed') {
    report(`capture failed: ${reason}`)
  }
  if (decision === 'skipped' && !intendedSkips.has(reason)) {
    report(`not recorded: ${reason}`)
  }
  // Separate from the capture: a failed merge or transcode keeps the original,
  // so its capture is still 'recorded'. 'pending' work never finished.
  if (['failed', 'pending'].includes(processing.outcome)) {
    report(`processing ${processing.outcome}: ${processing.reason ?? 'no reason'}`)
  }
  // A video in one piece is listed both as a segment and as the final file.
  const files = new Map(
    [...segments, ...(final ? [final] : [])].map((file) => [file.path, file.size]),
  )
  if (decision === 'recorded' && files.size === 0) {
    report('no video is listed')
  }
  for (const [file, size] of files) {
    const problem = findFileProblem(file, size)
    if (problem) {
      report(problem)
    }
  }
}

const minimum = Number(minimumEntries)
if (!Number.isSafeInteger(minimum) || minimum < 1) {
  problems.push(
    `usage: node verify-recordings.mjs [outputDir] [minimumEntries], where minimumEntries is a whole number from 1, not "${minimumEntries}"`,
  )
}

let manifest
try {
  manifest = JSON.parse(readFileSync(path.join(outputDir, 'manifest.json'), 'utf8'))
  problems.push(...validateVideoManifest(manifest).errors)
} catch (error) {
  problems.push(`manifest.json cannot be read: ${error.message}`)
}
if (problems.length === 0) {
  if (manifest.runs.length !== 1) {
    problems.push(`expected one run, found ${manifest.runs.length}`)
  }
  const entries = manifest.runs.flatMap((run) => run.entries)
  if (entries.length < minimum) {
    problems.push(`expected ${minimum} entries, found ${entries.length}`)
  }
  if (manifest.runs.some((run) => run.diagnostics?.length > 0)) {
    problems.push('some manifest entries were lost')
  }
  entries.forEach(checkEntry)
}
for (const problem of problems) {
  console.error(problem)
}
process.exitCode = problems.length > 0 ? 1 : 0
```

Run it in its own step, so a failing test step still fails the job and the
recordings are checked either way:

```yaml
- name: Run tests
  id: tests
  run: npx wdio run wdio.conf.ts
- name: Check recordings
  if: ${{ !cancelled() && steps.tests.outcome != 'skipped' }}
  run: node verify-recordings.mjs videos 12
```

In a single shell step, keep the tests' own exit code:

```bash
tests=0; npx wdio run wdio.conf.ts || tests=$?
recordings=0; node verify-recordings.mjs videos 12 || recordings=$?
exit $(( tests != 0 ? tests : recordings ))
```

- **Use a new `outputDir` for each run**, or delete it first. The manifest keeps
  earlier runs, and an old one would otherwise stand in for a run that recorded
  nothing. To share a directory, select your run by its `id` instead of
  requiring exactly one.
- **The second argument is the fewest entries you expect**, 1 if you leave it
  out. An empty or invalid value fails the check. There is one entry per test
  attempt, or per recording with `scope: 'spec'`. Workers that never start
  the service, such as those on non-Chromium browsers, write none, so only this
  number shows that they are missing.
- **Discarded recordings and the two listed skips pass.** Any other skip, such
  as a browser without a CDP endpoint, is a problem.
- **Files are compared by size, not decoded.** That finds a missing or
  shortened video, not one with damaged contents.
- **It does not see reporter or Allure errors.** A failed HTML report or
  attachment is only logged. Check that `video-report.html` exists if you
  depend on it.

## Prerequisites

- Node.js 26.12.1 or newer, or Node.js 24.22.1 through 24.x. CI targets the latest 26.x and checks compatibility on the latest 24.x.
- WebdriverIO `>=10.1.0 <11` using `runner: 'local'`. For WebdriverIO 9, use
  1.x ([details](./SUPPORT.md#webdriverio-9)).
- Puppeteer Core `>=25.0.2 <26`
- A Chromium-based browser session (Chrome or Edge)
- FFmpeg supplied by the environment

The worker and reporter recognize Chromium settings in flat capabilities and
W3C `alwaysMatch`. Put the browser name or vendor options there if you use
`firstMatch`. The service cannot predict which alternative the driver will
select. It checks the negotiated browser again at startup and after a reload.

FFmpeg is resolved in this order:

1. `processing.ffmpeg.path`
2. `FFMPEG_PATH`
3. `ffmpeg` on `PATH`
4. `ffmpeg-static` when installed by the consuming project, including under
   pnpm or Yarn Plug'n'Play, which resolve it from the working directory's
   project

FFmpeg 4.4 (Ubuntu 22.04's package) and later are supported; release
validation covers 4.4, the `ffmpeg-static` build and Ubuntu 26.04's package. Recordings are
VP9 in 4:2:0 color (`yuv420p`), the profile browsers, Safari and hardware
decoders all play.

This package does not install FFmpeg automatically for end users. For repository
development, use the latest Node.js 26.x or 24.x and run `corepack npm` to
select the npm version in `package.json`. Node.js 26 no longer bundles Corepack.
If needed, install it with `npm install --global corepack@0.37.0`.

## Option Reference

Top-level options:

- `outputDir` (default `'videos'`) sets the artifact directory. The service
  and reporter trim surrounding whitespace. The service checks each directory
  name against a limit of 255 UTF-16 code units on Windows or 255 UTF-8 bytes
  on other platforms. An existing `outputDir` or external `concurrency.lockDir`
  can be a symlink or Windows junction. The launcher resolves the target at
  startup and shares it with workers. Use plain directories beneath it,
  including for custom lock paths inside `outputDir`.
- `profile` (`'default' | 'parallel' | 'ci'`, default `'default'`): grouped preset. Explicit values always win.
- `logLevel` (`'trace' | 'debug' | 'info' | 'warn' | 'error' | 'silent'`): inherits WDIO when omitted, with a `'warn'` fallback.
- `failurePolicy` (`'warn' | 'error'`, default `'warn'`): recording, post-processing, manifest, report, and integration failures warn or throw only after applicable cleanup finishes and recoverable source media is preserved. WebdriverIO logs an error thrown by a service hook without changing its exit code, so `'error'` alone does not fail a passing run; see [Failing CI When a Recording Is Missing](#failing-ci-when-a-recording-is-missing).

`recording`:

- `scope` (`'test' | 'spec'`, default `'test'`).
- `attempts` (`'all' | 'retries'`, default `'all'`). WDIO `specFileRetries` worker retries count as retry attempts.
- `retain` (`'failures' | 'retries' | 'all'`, default `'failures'`).
- `windowChanges` (`'segment' | 'ignore'`, default `'segment'`; `'ignore'` on the `ci` profile). `'segment'` starts a new segment whenever recording moves to another tab ([Tab Following](#tab-following)). `'ignore'` keeps recording the tab the test started on, in one file; while another tab is in front, Chrome does not repaint it, so the video holds its last frame.
- `filters.includeSpecs`, `filters.excludeSpecs`, `filters.includeTags`, and `filters.excludeTags`: case-insensitive patterns supporting `*` wildcards.

`capture`:

- `viewport` (default `'current'`): preserves the browser's current viewport. An explicit `{ width, height }` temporarily sizes the page while the recorder establishes its canvas, then the original viewport mode is restored immediately after the screencast starts, and a bounded paint (up to 500 ms) confirms the restored surface before the test continues, with or without frame priming. The canvas remains pinned to that start-time size, so later larger frames are cropped or padded against it; this option does not hold the test page at the configured size for the full recording.
- `fps` (default `30`; `24` for the `parallel` and `ci` profiles): the frame-rate grid captured frames are placed on, so recordings play back in real time (before `speed`) whether the page repaints faster or slower than `fps`. A page that has not changed is held as one frame rather than encoded again at every grid position, so the video's frame rate varies up to `fps` and a mostly static test costs the encoder little.
- `quality` (default `30`): Puppeteer/FFmpeg constant-rate factor from `0` (best quality) through `63` (smallest output).
- `maxWidth` and `maxHeight` (no default; `maxWidth: 1280` on the `ci` profile unless either bound is set or `crop` is used): cap the dimensions Chrome is asked to produce for each screencast frame. Chrome scales the frame to fit, preserving aspect ratio, before it leaves the browser, so a smaller frame is encoded, transferred, and decoded. This bounds the frame, not the page: layout and paint are unchanged and the viewport is not resized. A frame already inside the bound is untouched. Both must be even integers of at least 2. Encoding a real captured page at 720p rather than 1080p measured about 2.2 times the throughput with output about 47% smaller, under a two-CPU quota with four concurrent encoders; that is an encoder-only figure using a repeated still frame, not a whole-suite measurement. **Cannot be combined with `crop`** (see below).
- `scale` (default `1`) and `speed` (default `1`): positive finite multipliers applied by the recorder's FFmpeg filters. `scale` resizes precisely after capture using a Lanczos filter, so prefer `maxWidth`/`maxHeight` when the goal is cost rather than an exact size.
- `crop`: optional `{ x, y, width, height }` rectangle. The rectangle must fit inside the viewport active when capture starts or the recording is rejected. Cropping happens before scaling, so an `800x400` crop at `scale: 0.5` produces approximately `400x200` media; final pixel rounding is controlled by FFmpeg. A crop cannot be combined with `maxWidth` or `maxHeight`: Chrome applies a bound against the viewport of each frame, so a crop rectangle fixed when capture starts would select the wrong region as soon as the viewport changes — including the restore that `capture.viewport` performs. The combination is rejected before capture starts, and the `ci` profile's default bound is not applied to a cropped recording. Use `scale` to resize a cropped recording.
- `framePriming` (default `true`; `false` on the `ci` profile): primes early screencast frames with a viewport warmup: a bounded paint request (up to 500 ms) at a temporary size, then the original viewport is restored and a second bounded paint (up to 500 ms) confirms the restored surface. A low-quality, in-memory viewport snapshot requests each paint; it is discarded, not saved or used to encode the video. If the screencast has still delivered only its first frame, as can happen right after a tab switch, further warmups start for up to 1.5 seconds; if paint requests never complete, priming can take about 3.4 seconds in all. An in-flight viewport operation and restoration are awaited before returning. Priming remains best-effort if the page navigates or closes.
- `encoding` (`'live' | 'auto' | 'deferred'`, default `'live'`): when a recording is encoded. `'live'` runs an encoder for the whole test, as before. `'deferred'` writes the screencast's frames to a file on disk while the test runs, with no FFmpeg process; when the test ends, a discarded recording's frames are deleted without encoding, and a kept recording's are encoded then, before any transcode or merge. `'auto'` encodes live a recording that is kept whatever the test's outcome (`retain: 'all'`, or a retry under `retain: 'retries'`) and defers the rest. See [Deferred Encoding](#deferred-encoding).
- `connectionTimeoutMs` (default `10000`): bounds the WDIO `getPuppeteer()` CDP connection. Before the first test, the service connects when a Chromium worker session starts and finds its page, then allows up to 20 seconds for a disposable paint request to confirm that the browser is ready to render. This separate render budget does not include connection or page lookup. Warm-up is best-effort, runs even with `framePriming: false`, and also runs for workers whose tests are filtered out or record only retries. Paint requests use a dedicated CDP session that is detached on completion or timeout, without taking Puppeteer's shared screenshot lock. A connection that fails at warm-up is retried, and reported, at the first recording.

`processing`:

- `format` (`'webm' | 'mp4'`, default `'webm'`).
- `mp4Mode` (`'auto' | 'direct' | 'transcode'`, default `'auto'`). For WebM,
  leave this at `'auto'` and keep `transcode.enabled` off. For MP4, `'auto'`
  probes for direct support unless `transcode.enabled: true` forces a transcode.
  `'transcode'` always transcodes. `'direct'` rejects `transcode.enabled: true`.
- `timing` (`'after-test' | 'after-worker'`, default `'after-test'`; `'after-worker'` on the `ci` profile). The Allure integration requires `'after-test'`, so `profile: 'ci'` plus `integrations.allure` is rejected at startup unless `timing` is set back.
- `ffmpeg.path` and `ffmpeg.timeoutMs` (default `0`, which disables the processing timeout). Retained-video metadata inspection is always bounded to 5 seconds, or this timeout when it is shorter and positive.
- `transcode.enabled` (default `false`), `deleteOriginal` (default `true`), and optional `ffmpegArgs`. Transcoding defaults to `-preset veryfast -crf 23` in every profile. The `ci` profile adds `-crf 28` for smaller artifacts and `-threads 1` so concurrent transcodes do not each claim every core. `ffmpegArgs` is appended last, so anything set there wins.
- `merge.enabled` (default `false`) and `deleteSegments` (default `true`). With `deleteSegments: false`, the original segment files stay on disk beside the merged file. The manifest and HTML report list them too when processing runs `'after-test'`. With `'after-worker'`, they list only the merged file; the originals are still on disk.

`concurrency`:

- `maxRecordingsPerProcess` (default `0`, unlimited).
- `maxRecordingsGlobal` (default `0`, disabled).
- `startMode` (`'blocking' | 'fast-fail'`, default `'blocking'`; `'fast-fail'` on the `ci` profile).
- `startTimeoutMs` (default `2500`) and optional `lockDir`.
- `maxPostProcessesPerProcess` (default `1`): positive integer limiting
  concurrent post-processing operations in each worker. With
  `processing.timing: 'after-worker'`, it is also the deferred job worker
  count.
- `maxPostProcessesGlobal` (default `0`, disabled; the `ci` profile defaults to `1`).
- `postProcessStartMode` (`'blocking' | 'fast-fail'`, default `'blocking'`).
- `postProcessStartTimeoutMs` (default `2500`).

Recording and post-processing use separate in-process and cross-worker slot
pools. Each FFmpeg operation acquires its own post-processing lease, including
operations started concurrently by the deferred queue. A merge followed by a
transcode remains one ordered job chain. Global limits apply to local workers
within **one WDIO invocation**, not to independent invocations or machines.
`lockDir` is a shared base directory (default: `<outputDir>/.wdio-video-global-slots`);
each launcher creates a unique run subdirectory containing separate recording
and post-processing pools. This remains true if manifest initialization fails
under the warning policy. The launcher removes only its run directory after
workers finish. An abandoned directory cannot consume capacity in a later run.

Lease metadata is immutable after acquisition. A lease owned by a live PID is
never reclaimed solely because it is old; dead owners are reclaimed immediately,
and malformed lock files only after an invalid-file grace period. Capture paths are exclusively
reserved, while merge and transcode outputs are decoded from unique temporary
files and published only after validation through an atomic hard-link operation
that never replaces an existing artifact. The output filesystem must support
hard links. A failed, timed-out, or unsupported publication keeps its source
recordings and removes unpublished partial output. Artifact naming tries at most
1,000 candidates before reporting exhaustion; a transient refusal while reserving
one is waited out briefly on that same path instead of consuming candidates,
because a descriptor shortage is not a name collision, and a reservation that
never clears reports the underlying filesystem error. Storage failures are not
classified as busy capacity. A faulty slot does not cancel the wait for other healthy-but-busy
slots. Transient slot faults (`EBUSY`, `EAGAIN`, `EMFILE`, `ENFILE`, and Windows
`EPERM`) are retried within the existing acquisition deadline; if every slot has
a non-retryable error, acquisition fails immediately. Errors remaining at the
deadline are reported with their causes; pure contention remains a capacity
timeout. Directory-creation failures fail immediately with the path and cause.

`artifacts.naming`:

- `style` (`'test' | 'test-full' | 'session' | 'session-full'`, default `'test'`).
- `maxLength` limits the ordinary segment filename, including its part number
  and extension. The minimum is `30` and the default is `180` on Windows and
  `255` elsewhere. The service caps the shared part of the name at 179
  characters so collision suffixes and temporary files fit in 255 characters.
  On Windows it may shorten names further to keep full paths within 259
  characters, including nested spool paths for deferred and automatic encoding.
  If even compact names exceed this target, use a shorter `outputDir` on
  systems without long path support.
- `overflow` (`'truncate' | 'session'`, default `'truncate'`). When the sanitized
  title would exceed the available space, `'truncate'` shortens it and
  `'session'` drops the title in favor of the session token and test hash.

`integrations.allure`:

- Presence enables lazy loading of the optional `@wdio/allure-reporter` peer.
- `attach` (`'failures' | 'retained'`, default `'failures'`) attaches failed-test media only or every retained recording.
- `maxBytes` optionally skips an individual attachment exceeding the configured byte size. There is no default cap, so every eligible recording is attached. Each attachment is read into memory whole, because the Allure reporter accepts attachment content as a buffer rather than a stream, so on CI set `maxBytes` to a size the runner can hold, as in the example below. An oversize attachment is skipped with a warning; its recording is still retained on disk and still listed in the manifest and the static report.
- Requires `recording.scope: 'test'` and `processing.timing: 'after-test'`. Spec-scoped and after-worker configurations are rejected before browser startup because the final media would not be available while the correct Allure test is active.
- Attachment errors warn by default. `failurePolicy: 'error'` raises them only after recording cleanup finishes.
- Attachments use `video/webm` or `video/mp4` according to the retained file. The normal Allure reporter must also be present in WDIO's `reporters` list.

```typescript
services: [
  [
    'puppeteer-video',
    {
      outputDir: 'videos',
      // Skip attachments over 25 MB.
      integrations: { allure: { attach: 'failures', maxBytes: 25_000_000 } },
    },
  ],
],
reporters: [
  'spec',
  ['allure', { outputDir: 'allure-results' }],
]
```

Unknown integrations are rejected instead of being silently ignored.

### Recording and Retention Rules

- The defaults record every test/scenario and retain failures only.
- `attempts: 'retries'` skips first-attempt capture.
- `retain: 'retries'` keeps retry-attempt artifacts, including a retry that passes.
- `retain: 'all'` keeps every captured artifact.
- A window change closes the current segment and holds it until the test or
  spec recording ends. Discarded recordings skip optional transcodes and
  merges. For retained recordings, `processing.timing` determines whether
  those operations run at finalization or at worker shutdown.
- Retry context is passed from the launcher to each worker through WDIO's
  configuration boundary; no retry-state files are written to the artifact
  directory.
- `scope: 'spec'` groups consecutive eligible tests or scenarios into one
  recording. A filtered entity or a first attempt under `attempts: 'retries'`
  ends the current recording before that entity runs. It gets a separate
  skipped capture in the manifest. The next eligible entity starts a new
  recording. Retention uses the results and retries in each recording.
- Cucumber filters use the scenario's pickle tags (including inherited tags)
  and feature URI. Filters control when the service records at framework hook
  boundaries. They cannot redact content left on screen when recording resumes.
- With `capture.encoding: 'deferred'`, or `'auto'` for a recording that may be
  discarded, a discarded recording's frames are deleted unencoded, and a kept
  one is encoded when its test ends. `'auto'` decides when the recording
  starts: `retain: 'all'` is live, `retain: 'failures'` is deferred, and
  `retain: 'retries'` is live on a retry and deferred on a first attempt.
- A recording stopped before its test's result is known, because the worker
  ends or the session reloads mid-test, is kept, and a deferred one is encoded
  then. Its manifest entry lists that media at once, and a result that arrives
  later, after a reload, is added to the same entry. With `scope: 'spec'`, a
  reload ends the spec's recording this way too; the spec's later tests start
  a new recording, kept or discarded by their own results. Retries are still
  counted across a reload.

## Deferred Encoding

`capture.encoding: 'deferred'` (or `'auto'`) trades the encoder that runs for
the whole test for disk space and for work when a kept recording ends. While
the test runs, the recorder writes the stream it would give FFmpeg to
`<outputDir>/.wdio-video-spool/<runId>/<test>_part<N>.<id>.mkv`. Nothing else
changes during the test: tab moves still start a new part, and part numbers,
names, tabs and manifest entries are the same as a live recording's.

**A kept deferred recording is encoded when its test ends.** Its frames are
encoded with the arguments a live encoder would have used, in part order,
before any transcode or merge, and each spool is deleted once its file is
checked. `processing.timing: 'after-worker'` does not move this encode: it
still runs when the test ends, and only the transcode and merge wait for the
worker to finish. Discarding a recording that stayed spooled skips encoding.
A large spool or low disk space can start a live encoder sooner, before
retention is known (see below).

Each encode takes a post-processing slot (`concurrency.maxPostProcessesPerProcess`
and `maxPostProcessesGlobal`), so several workers failing at once encode no
more at a time than those limits allow. The recording's slot is released
before a processing slot is requested, so a limit of one cannot deadlock.

**The deferred-encode budget.** All of a recording's spool encodes share one
budget: twice the time the recording captured, at least 30 seconds and at most
5 minutes. It covers waiting for slots, the encodes and any retry, and nothing
after them; transcodes and merges follow under their usual rules and
`processing.ffmpeg.timeoutMs`. Within it, one wait for a slot lasts at most 30
seconds (or `concurrency.postProcessStartTimeoutMs` with
`postProcessStartMode: 'fast-fail'`, when shorter), and one encode at most
`processing.ffmpeg.timeoutMs` when that is set. The budget is not a bound on
the whole end-of-test hook. The encode runs in the test's completion hook (`afterTest` in
Mocha and Jasmine, `afterScenario` in Cucumber), so where a framework or wrapper bounds that hook with a
timeout shorter than the budget, the hook can time out while the encode still
finishes, or keeps its frames as below; the test's own result is unaffected.
Allow that hook at least the budget if it must wait for long recordings.

**When a recording cannot be encoded** (no slot in time, FFmpeg fails to start
or exits with an error, a timeout, an output error, the budget running out, or
shutdown), an encode that produced nothing is retried once unless it was a
timeout or a cancellation. If it still fails, its frames are kept as
`<outputDir>/<test>_part<N>.frames.mkv` (with `_run<N>` added rather than
replacing an existing file), any output FFmpeg did write is kept as unclean
media, and one warning names the file and the command that converts it:

```bash
ffmpeg -i "videos/<test>_part1.frames.mkv" -pix_fmt yuv420p "videos/<test>_part1.converted.webm"
```

The recording is then reported as incomplete (`capture-incomplete`), as other
capture failures are; with `failurePolicy: 'error'` that is raised after
cleanup, and the test's own failure is still what the framework reports. A
frames file is not a video: it is not listed as a manifest segment, attached to
Allure, or shown in the HTML report. A reset or teardown that finds frames not
yet encoded keeps them the same way, with a warning, and never encodes them
later. A capture that was already incomplete but encoded without error keeps
that video as unclean media and no frames file, because the video holds every
frame the spool had. After a run in which every kept recording was encoded, no
spool file or spool directory remains. A worker that crashes or is killed
mid-recording leaves its frames in the run's spool directory; the launcher
recovers them as `.frames.mkv` files at the end of the run, with one warning
naming them, and a recovered recording stops at its last held image. It
deletes only a spool it can show holds no image, and leaves files a worker did
not name, and a spool directory that is a link or junction, untouched.

**Disk use.** A spool holds every frame the recording captured, including the
periodic hold blocks that keep the newest image on disk, so it grows with the
recording's length and how much the page changes. The limits below are fixed
and are not options.

- **A recording that grows past 256 MiB continues as live encoding.** The
  limit counts every spool of the recording still on disk, so many tab moves
  that each stay small reach it together. The segment being recorded starts an
  encoder, replays what it has spooled into it while new frames keep going to
  the spool, and switches to the encoder once it has caught up; the spool is
  then deleted. The video is the one a live recording of the same frames would
  have produced. The recording's later segments start live. The encoder
  runs under the recording slot the capture already holds; promotion takes no
  slot of its own. If the test ends while the
  replay is still catching up, the promotion is cancelled and the segment stays
  a spool, encoded at the end of the test like any other. If the encoder cannot
  start, or exits during the replay, one warning is logged and the segment
  keeps spooling; it is not promoted again.
- **A recording never spools more than 1 GiB.** At that size capture stops,
  with the video up to that point, and the recording is reported as incomplete
  (see [Troubleshooting](TROUBLESHOOTING.md)). In the worst case a worker holds
  one recording's limit, so the most a run can have spooled at once is that
  limit multiplied by the number of workers (`maxInstances`) recording
  deferred at the same time.
- **Low free disk space is watched, not reserved.** The free space of the
  spool's volume is read when a segment starts and after each further 16 MiB
  it spools. Below 2 GiB the segment continues as live encoding and the
  recording's later segments start live; below 512 MiB a segment that is still
  spooling stops capture and the recording is reported as incomplete. The
  512 MiB floor does not apply while a segment is replaying its spool into a live
  encoder: until the replay catches up, the spool can keep growing on the low
  disk, up to the 1 GiB limit. A reading that fails is ignored. This is a sample, not a reservation: workers can each
  spend the same free space, and a segment that continues as live encoding
  still writes its video to the same disk. An output that cannot be written
  (`ENOSPC`) is reported as incomplete too.

**Cost and when to use it.** Spooling removes the encoder from the test and
puts the encode work in the completion hook of each kept test. Discarding a
recording that stayed spooled skips encoding. At finalization the service
encodes each kept spooled segment (a multi-tab test can have several), and large
spools or low disk space may start a live encoder sooner, before retention is
known. That is a good trade when most recordings are discarded and a poor one
when most are kept.
`'auto'` with `recording.retain: 'failures'` is the combination to try; the
measured numbers and the cases to avoid are in
[Choosing the capture encoding](#choosing-the-capture-encoding). `'deferred'`
also spools recordings that `'auto'` would encode live, which is rarely worth
its cost.

## Tab Following

In a WebDriver BiDi session, WebdriverIO 10's default, recording follows the tab
the test drives:

- A command on a held browsing context, from `browser.url()`,
  `browser.newWindow()` or `browser.browsingContexts()`, moves recording to
  that tab.
- `browser.switchToWindow(handle)` moves recording to that window.
- `browser.refresh()` follows WebdriverIO's current window. A held
  `tab.refresh()` follows that tab, even when a different window is current.
  Closing a held tab leaves the other tabs available for subsequent commands.
- Element-free Classic commands, such as `browser.keys()`, act on WebdriverIO's
  current window, and recording follows them there.
- A frame is recorded as part of its tab.
- When the recorded tab closes, recording continues on WebdriverIO's current
  window.
- A script moves recording only to a tab the test holds, has switched to or is
  on, not to one it has only listed with `browser.getWindowHandles()`, where
  WebdriverIO runs its own setup script.

```typescript
const page = await browser.url('/checkout')
const help = await browser.newWindow('/help', { type: 'tab' })
await help.$('#search').setValue('refunds') // recording moves to the help tab
await page.$('#pay').click() // and back to the checkout tab
```

Recording moves before the command reaches the browser, so the command's own
effect is filmed. Each move ends one segment and starts another, and the command
waits while that happens. With the default WebM output at 1920 × 1080, a click
that moves recording to another tab took this much longer than unrecorded:
- on a 2-CPU Linux container with 2 workers: about 0.8 s, 1.0 s at the 95th
  percentile;
- with 4 workers sharing those 2 CPUs: about 2.1 s, and 3.5 s;
- on a desktop Chrome or Edge: about 0.3 s.

Ending a segment first waits up to 125 ms for a frame Chrome is still
capturing, so a change the test made just before the move, or just before the
test ends, is the segment's last frame. The wait ends after two frames, or
100 ms after a frame with no other behind it; on a page that has not changed,
each move and each kept stop takes the whole 125 ms. A recording that retention has already decided to discard does not
wait.

A command that stays on its tab adds a few milliseconds. Tests that alternate
between tabs run slower while recorded. A move does not process the segment it
ends: a kept recording's segments are transcoded and merged when the test ends
(or when the worker ends, with `processing.timing: 'after-worker'`), and a
recording that retention discards is not processed at all.

Those times are for a browser that answers promptly. The service puts its own
limits on finding the new tab's page (2 s, and 2 s more if it falls back to
marking the tab) and on stopping the previous segment's recorder (5 s). The
WebdriverIO commands it sends to work out which tab a command drives, such as
reading the current window or the frame tree, wait as long as WebdriverIO
allows any command: `bidiResponseTimeout` (180 s by default) for BiDi commands,
and `connectionRetryTimeout` (120 s by default, retried `connectionRetryCount`
times) for Classic ones.

The recorded tab is brought to the front, because Chrome does not
paint tabs in the background; a page that checks its visibility or focus sees
that change.

Only tabs the test has been handed move recording. Contexts that WebdriverIO or
another service sets up on their own, such as a script injected into a new
frame, do not. The tab each segment filmed, and why, is in the manifest
([Manifest v1](#manifest-v1)) and on each video in the HTML report.

Recording cannot tell who sent a command:

- With commands on different tabs at the same time, such as
  `Promise.all([a.$('#x').click(), b.$('#y').click()])`, recording follows the
  most recent one, so the other tab's action may not be filmed.
- A command that another service, or a promise the test did not await, sends
  to a tab the test holds moves recording there, even while the test works in
  a different tab.

Sessions that set `'wdio:enforceWebDriverClassic': true` follow
`switchWindow`, `switchToWindow`, `newWindow` and `closeWindow`, as 1.x did.

## Migrating from 0.8 to 1.0

The 1.0 API is clean-breaking. Deprecated aliases are not accepted, including
from JavaScript configuration files. Use this complete mapping:

| 0.8 option | 1.0 option | Notes |
| --- | --- | --- |
| `outputDir` | `outputDir` | Unchanged. |
| `saveAllVideos` | `recording.retain` | `true` becomes `'all'`; `false` becomes `'failures'`. |
| `videoWidth` | `capture.viewport.width` | Set `capture.viewport` to an explicit `{ width, height }` object. |
| `videoHeight` | `capture.viewport.height` | Set `capture.viewport` to an explicit `{ width, height }` object. |
| `fps` | `capture.fps` | |
| `recordOnRetries` | `recording.attempts` and `recording.retain` | For equivalent retry-only behavior, set both to `'retries'`. |
| `specLevelRecording` | `recording.scope` | `true` becomes `'spec'`; `false` becomes `'test'`. |
| `skipViewPortKickoff` | `capture.framePriming` | Values are inverted. |
| `segmentOnWindowSwitch` | `recording.windowChanges` | `true` becomes `'segment'`; `false` becomes `'ignore'`. |
| `maxConcurrentRecordings` | `concurrency.maxRecordingsPerProcess` | |
| `maxGlobalRecordings` | `concurrency.maxRecordingsGlobal` | |
| `recordingStartMode` | `concurrency.startMode` | `'fastFail'` becomes `'fast-fail'`. |
| `recordingStartTimeoutMs` | `concurrency.startTimeoutMs` | |
| `globalRecordingLockDir` | `concurrency.lockDir` | |
| `postProcessMode` | `processing.timing` | `'immediate'` becomes `'after-test'`; `'deferred'` becomes `'after-worker'`. |
| `includeSpecPatterns` | `recording.filters.includeSpecs` | |
| `excludeSpecPatterns` | `recording.filters.excludeSpecs` | |
| `includeTagPatterns` | `recording.filters.includeTags` | |
| `excludeTagPatterns` | `recording.filters.excludeTags` | |
| `performanceProfile` | `profile` | Values are unchanged. |
| `logLevel` | `logLevel` | Unchanged. |
| `maxFileNameLength` | `artifacts.naming.maxLength` | |
| `fileNameOverflowStrategy` | `artifacts.naming.overflow` | |
| `fileNameStyle` | `artifacts.naming.style` | `'testFull'`/`'sessionFull'` become `'test-full'`/`'session-full'`. |
| `ffmpegPath` | `processing.ffmpeg.path` | |
| `ffmpegTimeoutMs` | `processing.ffmpeg.timeoutMs` | |
| `outputFormat` | `processing.format` | |
| `mp4Mode` | `processing.mp4Mode` | |
| `transcode` | `processing.transcode` | Nested fields are unchanged. |
| `mergeSegments` | `processing.merge` | Nested fields are unchanged. |

Before:

```typescript
{
  saveAllVideos: false,
  recordOnRetries: true,
  videoWidth: 1280,
  outputFormat: 'mp4',
  transcode: { enabled: true },
}
```

After:

```typescript
{
  recording: {
    attempts: 'retries',
    retain: 'retries',
  },
  capture: { viewport: { width: 1280, height: 720 } },
  processing: {
    format: 'mp4',
    transcode: { enabled: true },
  },
}
```

## Output and Filename Safety

Videos are written beneath `outputDir`. Test-oriented naming uses
`test_title_<session>_<hash>_partN.<webm|mp4>`. Session-only styles append
`_runN` when needed to prevent overwrites. Successful merging removes the
`_partN` suffix; failed merges preserve their source segments. FFmpeg writes
each recording file itself, so a WebM recording carries its duration and a seek
index: players and the HTML report show its length and seek anywhere in it.

The service applies the configured basename limit and a Windows path-aware
budget. Keep `outputDir` reasonably short on Windows.

## Manifest v1

Each launcher creates a privacy-scoped run ID. Workers append crash-tolerant
JSONL journals and `onComplete` atomically aggregates them into
`outputDir/manifest.json`. The manifest includes every observed capture
decision, retry and result, normalized spec and media paths, hashed session
identity, browser/protocol details, timings, dimensions, tool versions, and
post-processing outcomes. Concurrent launchers contribute separate run records
without mixing worker journals. Existing valid run records are retained whenever
the manifest is aggregated; the service does not prune old runs, so archive or
remove `manifest.json` when a long-lived `outputDir` should start a new history.

The manifest stores the configured `processing.timing` even for skipped
captures and recordings that need no processing. An operation describes work
actually queued or performed. A successful merge followed by an MP4 transcode
reports `merge`. If the transcode fails, it reports `transcode`. A pending
outcome indicates deferred work still outstanding.

Check both `capture.decision` and `processing.outcome`. If a merge or
transcode fails but the complete recording survives, the capture stays
`recorded` and processing is `failed`. An incomplete recording or a missing,
empty or unreadable required part leaves the capture `failed`, even when
some segments survive. Both processing timings use these rules.

Invalid journal updates to tool versions produce diagnostics. An invalid run
(such as a negative exit code) prevents publication and leaves the previous
manifest and worker journals in place. A journal cleanup warning after
publication means the new manifest is already available.

Each segment records which browser tab or window it filmed as an optional
`tab`: an `ordinal` that numbers the recording's tabs from 1 in the order it
first used them, a `reason` the segment started there, and a `contextHash`.
Ordinals are local to one recording; they do not identify a tab across tests.
The hash is salted with the run ID, like `sessionHash`, so raw browser
identifiers are never stored. A `reason` is one of:

- `start`: the recording's first tab.
- `command`: a test command targeted that tab.
- `switch-to-window`: a `switchToWindow` command selected it. WebdriverIO issues
  this command itself when it recovers from a closed window, so it is not
  always the test's own switch.
- `tab-closed`: the recorded tab closed.
- `close-failed`: the browser refused to close the recorded tab, so recording
  continues on it in a new segment.
- `switch-failed`: the browser rejected a `switchToWindow` to a window that had
  closed, so recording returns to WebdriverIO's current window in a new
  segment.

A validator only accepts the reasons it knows, so a manifest that uses a reason
added in a later release fails validation with an older release.

A merged file carries `tabs`, the tabs of its parts in recording order. So does
a `final` file. The tab sequence is recorded whether the merge removes the
segments or keeps them beside the merged file.

An incomplete capture (for example, an encoder error, an encoder that exits
before the recording stops even with exit code 0, an overloaded encoder, or a
stop timeout) is recorded in the manifest as `failed` with reason
`capture-incomplete`, even if it produced a nonempty file or retention
discarded its media. Retained partial media is still listed, and
attached to Allure when configured, for diagnosis, but it is not merged or
otherwise processed; unretained media is discarded normally. The recording's
complete segments are still transcoded, when the test ends or, with
`processing.timing: 'after-worker'`, when the worker ends, but they are not
merged. The default
`failurePolicy: 'warn'` logs one warning when the segment stops and does not
fail the test. With `'error'`, the failure is raised after manifest
finalization and recording cleanup.

In both Classic and WebDriver BiDi sessions, a tab the test drives but whose
recording cannot start is a gap in the recording, reported the same way.
In BiDi, a tab gets at most two
consecutive attempts to start recording. Switching to another tab and back does
not reset that count; a recording that starts does, as does the next test. While the
test drives a tab that cannot be recorded, no other tab is filmed in its place.
Segments recorded before and after the gap are kept, and a later successful
segment does not clear the failure. A `switchToWindow` the browser rejects is
not a gap, because the test never left its window.
In a Classic session, `switchWindow` with a URL, title or window name visits
each tab until one matches. A tab it passes through counts as driven, so a
failed start there is a gap even if the matching tab records normally. Pass a
window handle to switch directly.

WebdriverIO's `parallelMode` (`mochaOpts` or `cucumberOpts`, with
`'wdio:experimentalBiDiCommands': true`) runs a spec file's tests at the same
time in one browser session. Recording follows one tab per worker, so the
service does not record such a worker: it logs one warning, and the manifest
lists each test as `skipped` with the reason. Because the tests overlap, these
entries do not record each test's result. Turn `parallelMode` off for runs you
want recorded.

Optional artifact `width` and `height` describe the encoded retained file, not
an estimate of the page's CSS viewport. A lightweight FFmpeg inspection reads
each finalized artifact without decoding the full video; this accounts for
device pixel ratio, crop/scale rounding, H264 padding, custom filters, and
segments with different sizes. Inspections use the existing post-processing
capacity limits. Discarded videos and pending deferred inputs are not inspected;
deferred outputs are measured after processing. If inspection is unavailable,
the service logs a warning and omits these optional fields while preserving
the video, including with `failurePolicy: 'error'`.

An optional metadata-probe failure does not mark FFmpeg unavailable for later
recordings, transcodes, or merges. If the FFmpeg runtime is already unavailable,
metadata is skipped with a warning once per session. Probes still honor the
shared post-processing limits: their 5-second execution cap starts after slot
acquisition, not before it. Blocking global acquisition can wait up to 120
seconds; `postProcessStartTimeoutMs` applies in fast-fail mode. Under capacity
pressure, optional dimensions may be absent without making retained media
invalid. These limits also apply under the CI profile.

The dependency-free types and validator are available from the manifest export:

```typescript
import {
  MANIFEST_SCHEMA_VERSION,
  isVideoManifest,
  validateVideoManifest,
  type VideoManifestV1,
} from 'wdio-puppeteer-video-service/manifest'
```

Manifest v1 validators intentionally accept unknown fields: additive optional
fields are minor-compatible. Removing a field, changing required semantics, or
changing an existing enum meaning requires a package major release.
Timestamp fields accept ISO 8601 UTC (`Z`) or numeric-offset values, with or
without fractional seconds.

## Static HTML Reporter

The optional reporter writes one fragment per WDIO worker. After Manifest v1 is
aggregated, the service joins outcomes to captures by run, worker, normalized
spec/test identity, and attempt, then creates `outputDir/video-report.html` and
removes the run's fragments (`outputDir/.wdio-video-report/<run>`). If the
launcher cannot read a fragment or write the report, the fragments stay for
diagnosis. With spec scope, tests in grouped files share the worker's
recording. After a session reload, the test that triggered it keeps the
earlier recording. Tests skipped before recording resumes have no video.
Cucumber steps share their scenario's video.
Full test identities are matched first across the whole run, so a short title
never takes a capture that another outcome identifies exactly. A short-title
fallback then requires one side to lack a fuller identity and exactly one
unclaimed capture to match. Cucumber scenarios are recorded under their
scenario name, so `scenarioLevelReporter` outcomes join through this fallback;
ambiguous outcomes receive a diagnostic instead of a potentially incorrect
video.
Skipped tests and tests without retained video remain visible. Tests of a
worker the service does not record, such as Firefox in a mixed-browser suite,
are listed with `capture: skipped` and the reason, without a diagnostic. The report has
status, spec, browser, and retry filters, a search box over test names, specs,
browsers and error messages, a count and total size of its videos, a link to
`manifest.json`, inline playback, diagnostics, and error details. In a report
with more than 20 video players, each loads only when played. The summary
counts shared files once. When a recording used more than one segment, each video is
labelled with its tab, such as "Tab 2 · test command". A merged video lists its
tab sequence, such as "Tabs 1 → 2 → 1".

Failed Mocha `afterEach` and `after` hooks appear in the report diagnostics.
They leave individual test results and video associations intact. Error
details and search text omit terminal colors.

Each outcome uses its worker's recording ID. A skipped test whose recording
hook never ran has no video, even when another test has the same title.
Older fragments without a binding can still match by title. Ambiguous
matches appear in diagnostics. Media links must resolve inside `outputDir`.

```typescript
import WdioPuppeteerVideoReporter from 'wdio-puppeteer-video-service/reporter'

const outputDir = 'videos'

export const config: WebdriverIO.Config = {
  services: [['puppeteer-video', { outputDir }]],
  reporters: [
    'spec',
    [WdioPuppeteerVideoReporter, { outputDir }],
  ],
}
```

Install `@wdio/reporter` alongside the reporter subpath. It is an optional peer,
so importing the base service does not load reporter code. `reportFileName` may
customize the HTML basename. Directory segments are rejected.

The generated report copies no media and uses encoded relative links to the
existing artifacts. It includes all CSS and JavaScript locally, escapes
test-controlled content, and applies a restrictive Content Security Policy, so
it can be archived or opened offline without a CDN. The policy allows the
report's own style and script blocks by SHA-256 hash: the digests are computed
from the exact emitted text, so an edited or tampered block no longer matches
and the browser refuses to run it. The policy is delivered in a `<meta>`
element, which cannot carry `frame-ancestors`; when hosting reports over HTTP,
restrict embedding with a response header instead. Report timestamps come from
the completed run or worker fragments, and unchanged inputs produce
byte-identical HTML for reproducible artifacts.

## FFmpeg Error Handling

Each Chromium worker session looks for FFmpeg once, before its first test and
alongside the browser warm-up. If FFmpeg is missing or not executable, the
service warns once and disables recording for that worker. Failed or timed-out
merge/transcode operations retain source media and remove partial output. If
the capture encoder cannot open or write its recording file, its exit code and
FFmpeg's own message are reported as the reason the recording is incomplete.

Direct MP4 compatibility is probed once per worker in `mp4Mode: 'auto'`. An
incompatible build falls back to WebM capture plus H.264 transcode.

## Parallel Performance Tuning

- Use `recording.attempts: 'retries'` and `recording.retain: 'retries'` to reduce capture work.
- Use `recording.scope: 'spec'` to share a recording across consecutive eligible tests. Exclusions and session reloads split it.
- Set `capture.framePriming: false` or `recording.windowChanges: 'ignore'` to reduce capture churn when those tradeoffs are acceptable.
- Limit recorders with `concurrency.maxRecordingsPerProcess` and `maxRecordingsGlobal`.
- Use `concurrency.startMode: 'fast-fail'` to bound contention waits.
- Use `processing.timing: 'after-worker'` to move FFmpeg work out of test hooks. It does not move a deferred recording's encode, which runs when the test ends.
- With `recording.retain: 'failures'` and a suite that mostly passes, try `capture.encoding: 'auto'`. Discarding a recording that stayed spooled skips encoding, and at finalization the service encodes each kept spooled segment in the test's completion hook. Large spools or low disk space may start a live encoder sooner. It needs disk space for spools. See [Choosing the capture encoding](#choosing-the-capture-encoding) for measured numbers and when to keep the default, `'live'`.
- Bound frame size with `capture.maxWidth` when the viewport is larger than the video needs to be. Encoding cost scales with pixels, so this is usually the largest single lever on a constrained runner.
- The `parallel` profile defaults to 24 fps. The `ci` profile additionally bounds capture width at 1280 (except for cropped recordings), transcodes at CRF 28, disables frame priming and window segmentation, defers processing, fast-fails recording starts, limits global post-processing to one operation, and pins service logging to `warn` unless explicit. Merging remains disabled by default in every profile and can be enabled explicitly.

### Choosing the capture encoding

The default is `capture.encoding: 'live'`: an FFmpeg process encodes each
recording while its test runs. In a separate, earlier study (WebdriverIO 10
RC.0 attribution measurements, 2 runs per cell), Chrome's screencast took about
58% of the CPU recording added and FFmpeg about 32%, so removing the encoder from
tests that are discarded saves part of the cost, not all of it.

These are measurements, not guarantees. They come from one host (Docker on
Windows, 2 CPUs, 7 GiB), one image (Chrome 154, FFmpeg 7.0.2), WebDriver BiDi
and medians of 3 runs per cell. Each cell is the difference from `'live'` with
the same workload and the same `recording.retain` setting. Negative is better.
The table is `'auto'` versus `'live'`.

| Workload | Workers | Suite time | CPU | Peak memory |
| --- | --- | --- | --- | --- |
| All tests pass | 2 | -1.4 s | -12.8 s (-15%) | -28% |
| All tests pass | 4 | -2.1 s | -12.9 s | -29% |
| Half of the tests fail | 2 | +3.9 s | -5.6 s | -11% |
| Half of the tests fail | 4 | +1.1 s | -1.9 s | -7% |
| `retain: 'all'` | 2 | -0.4 s | +3.3 s | -4% |
| `retain: 'retries'`, with retries | 2 | 0.0 s | +0.7 s | +4% |

Every kept recording decoded in every mode.

- **Use `'auto'` when the suite mostly passes and `retain` is `'failures'`.**
  On an all-passing suite it used about 15% less CPU and 28% less peak memory
  and was no slower.
- **A kept recording costs time.** Its encode runs in the test's completion
  hook (`afterTest` in Mocha, `afterScenario` in Cucumber). In the Mocha
  measurement the `afterTest` hook took about 1 to 1.6 s per kept test, against
  about 0.3 s. That wait delays the next test, which is the +3.9 s in the
  half-fail row at 2 workers. At 4 workers other workers overlap the wait, so the
  same suite lost +1.1 s. Separately, a test with many tab parts encodes each
  kept part, and its hook took longer: 6 s at 4 workers in a pilot run. Spools
  also need disk space; see [Deferred Encoding](#deferred-encoding).
- **Keep `'live'` when many recordings are kept**, when most tests fail, or
  when the suite runs few workers and fails often, because the hook wait is on
  the critical path there. With `retain: 'all'`, `'auto'` behaves like `'live'`
  and gains nothing. Under `retain: 'retries'` a retry is encoded live too.
- **`'deferred'` rarely fits.** It spools even for `retain: 'all'` and for
  retries, and that was slower in the measurement: +7.1 s with `retain: 'all'`
  and +3.3 s with retries, against `'live'`. It also used more CPU in those two
  cases (+6.4 s and +5.2 s).
- **Kept recordings queue for post-processing.** Several failures at once wait
  for a slot (`concurrency.maxPostProcessesPerProcess` and
  `maxPostProcessesGlobal`). In a burst of failures across 4 workers with one
  global slot, the wait reached 2.3 s.

Other levers measured on a mostly static 1920x1080 page, 8 specs of 2 tests
each, all passing and discarded, 2 runs per cell, from the same earlier RC.0
study as the attribution above: `profile: 'ci'` added +5.5 s
and 38.0 CPU-s with 2 workers, against +7.8 s and 56.6 CPU-s for the default
options. These deltas are versus recording off. At 4 workers it added +6.6 s and 33.4 CPU-s, against +9.6 s and 48.3
CPU-s. Differences under about 1.5 s or 4 CPU-s between cells are within noise.
These figures come from the earlier study, not from the encoding table above.
Starting a recording took about 245 ms at 2 workers and 440 to 680 ms at 4,
nearly all of it frame priming; stopping took about 20 ms when discarded and
215 to 255 ms when kept. Each stop or tab move that keeps media can also wait
up to 125 ms for the last painted frame to arrive.

### Measuring

`npm run bench:encoder` measures encoder throughput on its own, with no browser
or WDIO involved, and reports frames per second against a capture rate. A
`realtime` figure below `1.0x` means the encoder cannot keep up with capture on
that host, so every stop inherits a backlog. Pass `--frame` to use a real
captured PNG, and `--size`, `--fps`, and `--encoders` to match the workload:

```bash
npm run bench:encoder -- --size=1920x1080 --frames=100 --fps=24
```

`npm run bench:report` measures report matching and sorting on 1,000, 5,000,
and 10,000 entries, checking associations and deterministic output. It emits
JSON timings and host metadata. An optional module path selects another
checkout's `src/reporter/report-model.ts` for comparison. This benchmark
excludes browser, encoding, media I/O, and HTML rendering costs.

`npm run bench:pipeline` compares the complete browser/WDIO pipeline against a
baseline commit and recording disabled in one pinned Docker image. It runs five
paired comparisons per CPU/worker and retention combination, verifies decoded
media, and finishes with a five-minute memory soak. See the
[benchmark instructions](scripts/bench/pipeline/README.md) for image setup,
metrics, investigation thresholds, and the separate performance workflow.

To compare encodings on your own suite, run it with `capture.encoding` set to
`'live'` and to `'auto'` and compare suite time, CPU and peak memory. The
result depends on how many recordings are kept, and no failure rate is a
reliable cutoff, so measure your own suite.

Recordings are not throttled by default: `concurrency.maxRecordingsPerProcess`
and `maxRecordingsGlobal` are both unlimited, so WDIO `maxInstances: 4` means
four browsers and four encoders competing for the same cores. Set one of them
when workers outnumber the cores available.

## WDIO Protocol Compatibility

Once the encoder spawns, recorder-owned CDP attachment and screencast start
share a 10-second internal deadline. Startup failures terminate the owned
encoder tree and detach any session that arrives late. The first-frame wait,
cold-browser render warm-up, and recorder shutdown keep separate budgets.
Viewport changes and restoration are awaited so a timed-out start cannot
leave a pending resize behind the following test.

Each distinct frame is handed to the encoder once, and writes wait whenever the
encoder's input is full. Frames waiting for the encoder are bounded per
recording (64 MiB of image data or 1,024 frames). If an overloaded host lets
the encoder fall that far behind, capture stops early: the frames already
accepted are still encoded, and the recording is reported as incomplete
(Manifest reason `capture-incomplete`, no merge or transcode, `failurePolicy`
applied after cleanup) rather than letting worker memory grow without bound.
Debug logging reports each recording's queue high-water mark.

WebdriverIO 10 uses WebDriver BiDi for supported browsers by default. This
service classifies a successful recording session as `bidi+cdp` or
`classic+cdp` from WebdriverIO's `browser.isBidi`: WDIO may issue automation
commands through BiDi, while the service still attaches to Chrome or Edge
through Puppeteer's CDP connection to record the screencast.

Set `'wdio:enforceWebDriverClassic': true` in the browser capability when a
classic-only validation run is required. Both modes use the same CDP capture
path; they differ in how recording follows tabs ([Tab Following](#tab-following)).
WDIO does not start the service for non-Chromium browsers or multiremote
sessions: the service's static `shouldRun` declines them, with one warning, and
those workers write no manifest entries. A session is `unsupported` when no usable CDP endpoint is available.
Diagnostics distinguish multiremote, WDIO browser/component runner, remote
debugging pipes, remote/cloud endpoints without `se:cdp`, non-Chromium
browsers, connection timeout, and generic missing-CDP cases.

## Limitations

- WebdriverIO 10 only; use 1.x for WebdriverIO 9 ([details](./SUPPORT.md#webdriverio-9)).
- WebdriverIO's `parallelMode` is not recorded.
- Commands on different tabs at the same time, or sent to a tab in the background, are not all filmed ([Tab Following](#tab-following)).
- Chromium only; capture requires CDP even when WDIO controls the session through BiDi.
- Audio, Firefox, Safari, Appium/mobile, component runner, multiremote, and cloud sessions without CDP are not supported.
- Chrome sessions started with `--remote-debugging-pipe` are not supported by WDIO `getPuppeteer()`; expose a debugger address instead.
- Window changes are segmented by default.
- VP9-in-MP4 output without transcoding has limited player compatibility.
- Host CPU, RAM, and I/O still determine stability under heavy parallel load.

## Verification

The repository uses an ephemeral two-origin fixture server; E2E runs never
depend on a public website. Fixtures cover static and animated pages, same- and
cross-origin frames, dialogs, viewport changes, tabs, and target closure.

- `npm run test:e2e:both`: multipart and merged Mocha runs in WebDriver BiDi, including tab following with decoded per-segment colors. `test:e2e:classic` runs the window-switching suite under classic WebDriver, `test:e2e:merge-kept` merges while keeping the segments, and `test:e2e:edge` runs the BiDi suite on Edge. `test:e2e:experimental` runs it with `'wdio:experimentalBiDiCommands': true`, without two tests that WebdriverIO itself fails there. Set `WDIO_FORCE_TARGET_MISS=1` to make every page lookup by target ID fail, so each tab is found by its marker.
- `npm run test:e2e:parallel`: `parallelMode` (`contexts` and `userContexts`) in Mocha and Cucumber is reported as skipped, not recorded.
- `npm run test:e2e:faults`: an injected capture-start failure on a driven tab leaves the recording `failed` with `capture-incomplete`.
- `npm run test:e2e:frameworks`: Jasmine and Cucumber runs.
- `npm run test:e2e:capture`: Chrome BiDi/classic, exact crop/scale dimensions, speed duration, viewport restoration, static-page priming, Edge smoke, bounded capture width, decoded-pixel crop region, and retained-file metadata checks.
- `npm run test:e2e:capture:metadata`: high-DPI, odd-size fractional scaling, H264 padding, and custom-filter dimensions compared with Manifest v1.
- `npm run test:e2e:advanced`: retry policies, spec scope, window changes, naming, deferred merge, filters, retention, global concurrency, and FFmpeg failure preservation. Set `WDIO_CAPTURE_ENCODING` to `auto` or `deferred` to run a mode with that encoding, and `WDIO_SPOOL_PROMOTE_BYTES` to a small number of bytes to continue its spools as live encoding.
- Advanced retry mode also opens the generated report through `file://` with network access disabled and verifies filtering, CSP, and actual video playback.
- `npm run test:consumer`: builds declarations and compiles an ESM package consumer.
- `npm run test:consumer:e2e`: installs a tarball into a fresh consumer with normal peer resolution, then verifies package-name WDIO registration, decoded media, Manifest v1, the HTML report, and Allure attachments. Under BiDi it also follows a held tab and checks which tab each segment shows. Use `-- --peers minimum --protocol bidi` (or `latest` / `classic`) to select the compatibility leg, and `--priming off` to record without frame priming, as the `ci` profile does. The existing peer-free import check remains separate.
- `npm run test:coverage`: runs the deterministic unit/integration suite with
  96% statements and lines, 95% functions, and a 93% branch gate.
- `npm run package:check`: validates the compiled tarball with publint, Are the Types Wrong, and a peer-free ESM consumer install.
- `npm run test:integration:spool-recovery` verifies that orphaned recordings can be recovered with FFmpeg.
- `npm run release:check` runs lint, type checks, coverage, recorder, spool recovery, report and pipeline integration tests, package checks and CycloneDX SBOM validation.

Every generated artifact is decoded with FFmpeg and checked for container,
codec, dimensions, duration, frame count, and corruption. CI fails when FFmpeg
is unavailable. A local browser-only run may explicitly opt out with
`WDIO_ALLOW_MISSING_FFMPEG=1`.

## Release and support documentation

- [1.x to 2.0 and 0.8 to 1.0 migration](./MIGRATION.md)
- [Support policy](./SUPPORT.md)
- [Troubleshooting](./TROUBLESHOOTING.md)
- [Maintainer release procedure](https://github.com/DanLambe/wdio-puppeteer-video-service/blob/master/RELEASING.md)
- [Changelog](./CHANGELOG.md)
