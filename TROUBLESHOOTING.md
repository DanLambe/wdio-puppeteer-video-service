# Troubleshooting

## npm cannot install the service beside WebdriverIO 9

```text
npm error ERESOLVE unable to resolve dependency tree
npm error Found: webdriverio@9.31.1
npm error Could not resolve dependency:
npm error peer webdriverio@">=10.1.0 <11" from wdio-puppeteer-video-service
```

2.x supports WebdriverIO 10 only. A project that stays on WebdriverIO 9 uses
1.x:

```bash
npm install --save-dev wdio-puppeteer-video-service@^1 puppeteer-core@^24.11.2
```

To move to 2.x instead, upgrade every WebdriverIO package to 10 together; see
[Migrating from 1.x to 2.0](./MIGRATION.md#migrating-from-1x-to-20).

## npm cannot install 1.x beside WebdriverIO 10

```text
npm error peer webdriverio@">=9.29.1 <10" from wdio-puppeteer-video-service@1.0.0
```

1.x supports WebdriverIO 9 only. Install 2.x, which supports WebdriverIO 10:

```bash
npm install --save-dev wdio-puppeteer-video-service@2 puppeteer-core@^25.0.2
```

Do not bypass either conflict with `--force`, `--legacy-peer-deps`, or an
override. 1.x does not follow the tabs a WebdriverIO 10 test drives, so it could
record a tab the test has left while reporting success.

## npm reports a Puppeteer peer-dependency conflict

Install a Puppeteer Core version supported by both this service and
WebdriverIO 10:

```bash
npm install --save-dev puppeteer-core@^25.0.2
```

2.x needs Puppeteer Core `>=25.0.2 <26`; 1.x needs `>=24.11.2 <25`. Do not
bypass the conflict with `--force`, `--legacy-peer-deps`, or an override.

The lower bound is the oldest Puppeteer Core release the service is validated
with: release validation installs `25.0.2` and records through it.

## WDIO launcher context is missing or malformed

Register the service by package name:

```typescript
services: [['puppeteer-video', options]]
```

Do not import the worker class into `services`. WDIO only discovers the
package's named launcher export when resolving a string or module path, and the
service rejects class-based registration before browser startup.

## No recording is created

- Confirm Chrome or Edge exposes CDP and the session is classified as
  `bidi+cdp` or `classic+cdp`.
- Cloud/grid sessions need a usable `se:cdp` endpoint. Multiremote, component
  runner, Firefox, Safari, mobile, and remote-debugging pipes are unsupported.
- Check recording filters and retry-only settings before increasing timeouts.

## Capture crop does not fit the viewport

`capture.crop` is checked against the viewport at screencast startup. Its
right and bottom edges must fit within that viewport, not just its width and
height in isolation. Reduce the crop or adjust `capture.viewport`. An explicit
capture viewport is temporary and is restored after initialization, including
when Puppeteer rejects the crop. The diagnostic retains Puppeteer's original
error as its cause; unrelated browser or FFmpeg failures are not labeled crop
errors.

## Manifest video dimensions are missing or differ from the viewport

In `1.0.0-rc.2` and earlier, a relative `outputDir` can produce incorrect manifest
paths and `size: 0` even when the retained video has bytes on disk. It can also
omit dimensions and break static-report links. As a workaround for those
versions, use an absolute directory, for example `path.resolve('videos')`, and
generate a new run. The corrected implementation accepts either absolute or
working-directory-relative output paths; existing manifests are not rewritten.
Check the actual file and try decoding it before treating a zero metadata size
or an editor preview error as proof of an empty or corrupt recording.

Dimensions come from the retained encoded file. Browser device pixel ratio,
Puppeteer scaling, H264 padding, and custom processing filters can make them
different from CSS viewport dimensions. Deferred inputs have no dimensions
until processing completes. Missing, empty, or uninspectable files omit these
optional fields rather than guessing; the video itself is preserved.

Look for metadata-probe or post-processing-capacity warnings and verify FFmpeg
can read the retained file. A metadata probe uses a post-processing slot and
has a 5-second execution limit (or a shorter positive
`processing.ffmpeg.timeoutMs`). Setting that option to `0` does not disable the
metadata limit. Optional metadata failures warn even under the error policy.

A probe's spawn or inspection failure does not disable subsequent recording or
essential FFmpeg processing and does not imply that FFmpeg needs reinstalling.
If the runtime is already unavailable, the metadata-specific omission warning
is emitted once per session. The existing essential-processing failure policy
is unchanged.

The execution limit excludes slot acquisition. Probes honor both per-process
and configured global post-processing limits for the current invocation. The
default blocking global wait can last up to 120 seconds;
`concurrency.postProcessStartTimeoutMs` controls fast-fail acquisition. Busy
capacity can therefore delay metadata or leave dimensions absent. Do not
interpret optional missing dimensions alone as a corrupt video.

## A retained recording is extremely short

A recording that starts moments before its target window closes can end with a
single frame and a reported duration of zero. The service keeps it: the file is
not empty, its dimensions probe normally, and it appears in the manifest and the
static report. A clip like this may not play normally in a browser, which
expects a positive duration, and this repository's own media assertions require
a positive duration and at least two frames. That is a test contract rather than
proof that the file is corrupt — the recording really is that short. Keep the
window under test open longer if a clip of usable length is expected.

## A video ends just before the test's last change

Chrome captures a frame a little after the page paints it. When a recording or
a segment ends, the service waits up to 125 ms for a frame that is still on its
way, which covered the slowest case measured: about 100 ms on a two-CPU
container whose CPUs were saturated. On a host busier than that, the last change
before a tab move or the end of a test can still miss its segment; after a tab
move it shows once recording returns to that tab. Reduce the load per CPU, for
example with fewer workers, if that last frame matters.

## The first recording on a fresh runner is late or empty

A browser's first launch on a fresh machine can take seconds to draw anything:
on hosted Windows runners the first frame took up to about 12 seconds. Nothing
can be recorded before then. Before the first test in a worker, the service
connects and locates its page, then allows up to 20 seconds for a paint request
to confirm render readiness. This render budget is separate from connection
and page lookup, and applies even with `capture.framePriming: false`. If the
service warns `Timed out waiting 20s for browser render readiness`, readiness
could not be confirmed; the first recordings may be empty. Check runner load
and that the browser runs headless or its window is visible. Timed-out paint
requests are detached from their dedicated CDP session; they do not keep
Puppeteer's screenshot lock held and block later page or screenshot operations.

## A pending test appears as failed, or recording stops after closing a tab

`1.0.0-rc.2` does not recognize Jasmine's runtime `pending()` hook result as
skipped, which can affect manifest outcomes and failure-only retention. The
corrected implementation treats runtime skips as non-failures for retention and
default Allure attachments, while preserving the skipped manifest result.
`retain: 'all'` still keeps a skipped test's recording when capture has started.

After a tab closes, WDIO may switch to a surviving tab while the test's next
command is already on its way. In WebDriver BiDi sessions the service follows
that switch, and the new segment's `tab.reason` is `switch-to-window` or
`tab-closed`. Keep awaiting window and navigation commands in tests, and
inspect service warnings if expected segments are missing.

## A recording shows the wrong tab, or a tab is missing

In WebDriver BiDi sessions the service records the tab each command drives.
Each segment's `tab` in the manifest says which tab it filmed and why
([Manifest v1](./README.md#manifest-v1)); the HTML report labels each video
the same way, such as "Tab 2 · test command" or "Tabs 1 → 2 → 1" for a merge.

- **Commands on two tabs at once.** With
  `Promise.all([a.$('#x').click(), b.$('#y').click()])`, recording follows the
  most recent command, so one tab's action may not be filmed. Await commands
  on different tabs one after another.
- **A command reaches a tab in the background.** Recording cannot tell who sent
  a command. One that another service, or a promise the test did not await,
  sends to a tab the test holds moves recording there, even while the test
  works in a different tab. The segment's reason is `command`.
- **A script on another tab does not move recording.** A
  `browser.scriptCallFunction()` or `browser.scriptEvaluate()` follows only a
  context the test holds (from `url()`, `newWindow()`, `frame()` or
  `browsingContexts()`), a window it has switched to, WebdriverIO's current
  window, or the recorded tab. A handle known only from
  `browser.getWindowHandles()` is not enough, because WebdriverIO runs its own
  setup script in every window a page opens. Call
  `browser.switchToWindow(handle)` first, or run the script through a held
  context. Navigation, element commands and input on a listed tab still move
  recording, and make that tab's later scripts count. With the
  service's `logLevel: 'trace'` it logs each of these decisions as
  "Tab decision #n".
- **The entry is `failed` with `capture-incomplete`.** The test drove a tab
  whose recording could not start. Classic and BiDi sessions both report
  these gaps. BiDi allows two consecutive start attempts per tab. The service
  warns with the tab's id and retains segments according to the retention policy.
  In a Classic session the tab may be one that `switchWindow` only passed
  through while matching a URL, title or window name. Pass a window handle to
  `switchWindow` or `switchToWindow` to go directly to the tab you want.
- **A segment starts on the wrong tab just after `switchToWindow`.** A switch
  the browser rejects returns recording to WebdriverIO's current window, with
  reason `switch-failed` if the service had already moved away. When Puppeteer
  confirms the requested tab has closed, the current segment continues.
- **Root `browser.execute()` reports a missing context after a rejected switch.**
  We reproduced [WebdriverIO #16385](https://github.com/webdriverio/webdriverio/pull/16385)
  on BiDi with 10.1.0 and 10.2.0, including with recording disabled. The stale
  context can persist into the next test. Switch explicitly to a known open
  handle before running another root script, or use a held tab's `execute`.
  For BiDi page matching the service marks the resolved context directly if
  CDP target IDs differ. If it cannot verify that page, it skips the capture.
- **Classic sessions** (`'wdio:enforceWebDriverClassic': true`) follow window
  commands only, as 1.x did. Commands on a held browsing context do not move
  recording there.

## Edge says its WebDriver supports an older Edge version

```text
session not created: This version of Microsoft Edge WebDriver only supports Microsoft Edge version 152
```

This is a WebdriverIO driver-setup problem, not a recording one. After Edge
updates itself, WebdriverIO's `edgedriver` package keeps using the
`msedgedriver` it downloaded earlier: it reuses a driver found in its cache
directory without checking the driver's version. The cache directory is
`wdio:edgedriverOptions.cacheDir`, WDIO's `cacheDir`, or
`EDGEDRIVER_CACHE_DIR`, and otherwise the system temporary directory.

Delete or rename the cached `msedgedriver` (`msedgedriver.exe` on Windows);
the next run downloads the matching driver. Alternatively, point
`wdio:edgedriverOptions.binary` at a driver that matches the installed Edge.
Fresh CI runners are not affected.

## FFmpeg is unavailable

Set `processing.ffmpeg.path` or `FFMPEG_PATH`, or put `ffmpeg` on `PATH`.
Development may install `ffmpeg-static`; it is deliberately not a production
dependency. CI should not opt out of FFmpeg media assertions.

## Recorder stop times out on a CI runner

`Recorder stop timed out after 5000ms` means capture started, but the browser's
stop command or the encoder's final flush did not finish within the shutdown
deadline. It is not an npm installation error.

In `1.0.0-rc.3` and earlier, one reproduced cause is an encoder slower than the
capture. Puppeteer 24 chooses the VP9 encoding speed from the host's CPU count,
so on a 4-CPU runner it encoded a full-HD test page at roughly 6-7 frames per
second on one core. Below the capture rate, the encoder falls further behind
for the whole test, and stop cannot drain that backlog in five seconds. Every
test then waits about 35 more seconds, logs `Timed out waiting for recording
stream to finish` and `Recording stream did not finish cleanly`, and keeps only
the beginning of its video. Lowering `capture.fps` alone may not help. Until an RC with the
replacement recorder is installed, reduce the encoded size with
`capture.scale: 0.5` or a smaller browser window; in a 4-CPU reproduction of a
four-worker, 1920x1080 suite, `scale: 0.5` removed every timeout.

In `1.0.0-rc.3` and earlier, the timeout also destroys Puppeteer's recorder
stream without terminating its private encoder process. A remaining process can
keep the worker alive, and the destination file can incur another stream
timeout. The replacement recorder always encodes at VP9's fastest realtime speed
(the speed Puppeteer already used on hosts with 16 or more CPUs), which kept up
with full-HD capture on 4-CPU runners in validation. It also encodes a static
page's held frame while the test runs: Chrome sends no frames while nothing
changes, and Puppeteer's recorder left that whole quiet period to be encoded
at stop. From `1.0.0-rc.6`, an unchanged page is not re-encoded at all: each
distinct frame reaches the encoder once and the video holds it, which removed
stop timeouts from a two-CPU, four-worker reproduction that still hit them in
`1.0.0-rc.5`. If a stop still times out, the recorder terminates its owned encoder
tree and preserves the bytes it had written as an unclean segment. From
`2.0.0-rc.1` FFmpeg writes the recording file itself, so the service no longer
waits for a separate file stream after a stop, and the `Timed out waiting for
recording stream to finish` warning is gone. An
encoder that exits before the recording stops, whether with an error, a signal
or exit code 0, is reported with its exit code or signal, and its file is
likewise kept as an unclean segment rather than processed as a complete
recording. Either way the manifest entry is `failed`
with reason `capture-incomplete`, and `failurePolicy: 'error'` raises it.
Partial files are not guaranteed to decode. The normal five-second
graceful-stop deadline is unchanged.

`processing.ffmpeg.timeoutMs` applies to post-processing, not this capture-stop
deadline. `failurePolicy: 'warn'` cannot make an abandoned operating-system
process disappear in older versions. If video is blocking an essential pipeline
and the workaround above is not enough, temporarily remove the service from that
job until a corrected RC is installed; do not hide the test step's failure with
`continue-on-error`.

For diagnosis, save the final step error/exit code, service warnings, sanitized
configuration, runner CPU/RAM, and Node, Chrome, Puppeteer and FFmpeg versions.
Compare one worker with the configured concurrency before attributing the stall
to Linux itself. Keep artifact upload separate from the test command and give
it an explicit status condition, such as `if: ${{ !cancelled() }}`, so a failed
test does not skip the upload. Upload only intended logs/media, not the entire
workspace or credential files. GitHub documents these
[status-check conditions](https://docs.github.com/en/actions/reference/workflows-and-actions/expressions#status-check-functions).

## The encoder fell behind, or FFmpeg exited before the recording was stopped

Each of these warnings marks the recording as incomplete. The manifest entry is
`failed` with reason `capture-incomplete`, the file is kept as an unclean
segment without merging or transcoding, and `failurePolicy: 'error'` raises the
failure after cleanup. The recording's other segments are still transcoded at
either `processing.timing`, and none of them is merged.

- `The encoder fell behind the screencast (… frames waiting for the encoder
  reached the limit of 1024)` or `(… MiB of frames waiting for the encoder
  exceeds 64.0 MiB); capture stopped after …s to bound memory.` The page changed
  faster than FFmpeg could encode it for long enough to fill the recording's
  bounded queue. The video covers the time up to that point. To reduce the
  encoding load, run fewer workers or set `concurrency.maxRecordingsPerProcess`
  or `maxRecordingsGlobal`. You can also bound the frame size with
  `capture.maxWidth` (the `ci` profile uses 1280), or lower `capture.scale` or
  `capture.fps`. With `logLevel: 'debug'`, each recording logs its `Encoder queue
  high-water` mark, which shows how close it came.
- `FFmpeg exited with code … before the recording was stopped` or `FFmpeg was
  terminated by … before the recording was stopped`, followed by the end of
  FFmpeg's error output. The encoder stopped before the service ended its input,
  so the video ends early even when the exit code is 0. Check a custom
  `processing.ffmpeg.path`, `FFMPEG_PATH` or wrapper script for options that
  stop FFmpeg early. `SIGKILL` usually means the operating system reclaimed
  memory.
- `The recording's frame spools reached the disk limit of 1.0 GiB; capture
  stopped after …s to bound disk use.` A deferred recording spooled the most it
  may (`capture.encoding: 'deferred'`, [Deferred Encoding](README.md#deferred-encoding))
  and could not continue as live encoding, usually because FFmpeg could not
  start or kept exiting (a warning before this one says why). The video covers
  the time up to that point.
- `Free disk space for the frame spool fell to … MiB, below the floor of 512.0
  MiB; capture stopped after …s to bound disk use.` The volume holding
  `<outputDir>/.wdio-video-spool` ran low while a segment was still spooling.
  Free space on that volume or point `outputDir` at a larger one. Below 2 GiB a
  segment normally continues as live encoding first, so this means that could
  not happen. A video is still written up to that point.
- `The frame spool could not be written: ENOSPC …`: the disk filled before
  either limit above was reached, for example because other workers share it.
  The same fixes apply.
- `Could not continue the recording of … as live encoding: …`: a spool that
  grew large could not start an encoder, or the encoder exited while the spool
  was replayed into it. The recording keeps spooling and is encoded when its
  test ends; this is a warning, not a failure, unless the disk limits above
  follow.
- `Recording was incomplete (…)` means the capture failed and the affected
  segment cannot be processed. Retention may already have discarded it, or
  FFmpeg may still have the file open. Check the reason in the warning.

## FFmpeg reported errors or did not confirm close

Live encoding, deferred encoding and output validation run with FFmpeg's
error-only logging. A decoder can drop frames and exit with code zero.
The service treats nonblank error output anywhere in one of those jobs as
a failure, even if the message has scrolled out of the diagnostic tail.
Metadata probes and custom transcode arguments can produce ordinary
diagnostics, so this check applies to the separate validation pass.

After forced termination the service waits up to 500 ms for the child to
close. If close is unconfirmed, it leaves potentially open files in place
and withholds the result from publication. Check the warning for the affected
paths. A deferred spool with a sibling `.hold-<uuid>` marker is excluded
from automatic launcher recovery. Confirm that FFmpeg has stopped before
converting the spool manually or removing the marker and leftover files.

## A deferred recording left a `.frames.mkv` file

With `capture.encoding: 'deferred'` or `'auto'`, a kept recording's frames are
encoded when its test ends. When that fails, its frames are kept as
`<outputDir>/<test>_part<N>.frames.mkv` and one warning says why, for example:

- `no post-processing capacity was available in time`: other workers held every
  post-processing slot (`concurrency.maxPostProcessesPerProcess`,
  `maxPostProcessesGlobal`) for longer than the wait allowed. Raise the limits,
  run fewer workers, or use `postProcessStartMode: 'blocking'`.
- `the deferred-encode budget of …s ran out`: the recording's encodes took
  longer than twice its length (at least 30 seconds, at most 5 minutes),
  slot waits included. The host is overloaded; run fewer workers or bound the
  frame size with `capture.maxWidth`.
- `the encode reached processing.ffmpeg.timeoutMs`: raise that timeout, or set
  it to `0` to remove it.
- `FFmpeg exited with code … while encoding the frame spool: …` or `FFmpeg
  failed to start: …`: the end of FFmpeg's own message follows. Check free disk
  space, `processing.ffmpeg.path` and `FFMPEG_PATH`.
- `the encode was cancelled at shutdown`: the worker ended while encoding.

The warning ends with a command that converts the file, which you can run as is:

```bash
ffmpeg -i "videos/<test>_part1.frames.mkv" -pix_fmt yuv420p "videos/<test>_part1.converted.webm"
```

The manifest entry is `failed` with reason `capture-incomplete`; any other
parts of the recording are still listed and attached. If the warning says the
frames `could not be moved … and stay at` a path under `.wdio-video-spool`,
convert that file instead; it is not deleted for you.

A `.frames.mkv` file with no test warning of this kind means a worker crashed or
was killed while it recorded. At the end of the run the launcher recovers the
frames it left in `.wdio-video-spool` as `.frames.mkv` files and logs one
warning naming them; the recovered recording stops at its last held image, and
the same command converts it. A spool the launcher could not move is named in a
separate warning and stays where it is, with its directory. Files in the spool
directory that a worker did not name are never moved or deleted, and a spool
directory that is a link or junction is not recovered at all: the launcher
warns that it is not a plain directory.

## The static report shows ambiguous-test-outcome or unmatched-test-outcome

The report joins reporter outcomes to manifest captures from the same spec file,
worker and attempt. Spec paths that differ only in case can be different files,
so a path in another case joins only when it is the one spelling recorded.
Within a spec file, outcomes join by full test title first. A title that differs
only in case, spacing or Unicode form joins only when no other capture's title
normalizes the same way. A short title is used last, and only when one side
lacks a fuller title.

- `ambiguous-test-outcome`: more than one capture could belong to the outcome,
  for example two tests with the same short title and no distinguishing suite
  titles, or titles such as `ADMIN works` and `Admin works` reported with a
  third spelling. The same applies to spec paths such as `tests/ADMIN.ts` and
  `tests/admin.ts` reported as `tests/Admin.ts`. The outcome is shown without
  video rather than with a guess.
- `unmatched-test-outcome`: no capture matches, for example a test that was not
  recorded, was filtered out, or reported more often than it was recorded.
- `unmatched-manifest-entry`: a capture no outcome claimed. It stays visible on
  its own card with its media.

Give tests distinct full titles, and do not rely on case alone to tell them apart.

## Merge or transcode fails

The service preserves source recordings and removes unpublished temporary
output once FFmpeg has closed. Enable debug logging, inspect the FFmpeg command/error, and verify free
disk space and codec support. Increase `processing.ffmpeg.timeoutMs` only when
the operation is demonstrably healthy but slow.

Final output publication uses a hard link so a concurrent worker can never
overwrite an existing artifact. Windows sharing errors (`EBUSY` and `EPERM`)
get up to three retries at 50 ms intervals. FAT/exFAT, some network shares, container bind
mounts, or restricted filesystems may reject hard links. Move `outputDir` to a
local hard-link-capable filesystem when diagnostics report an unsupported link
operation. The service preserves the source recording in this case.
The publication warning includes the filesystem error code (for example `EPERM`,
`EXDEV`, or `ENOTSUP`) and `outputDir` guidance. Permission errors can also mean
the directory is not writable or security software is blocking the operation;
they do not by themselves prove the filesystem lacks hard-link support. No
rename fallback is attempted, because it could overwrite another worker's file.

## Recording capacity is exhausted

Inspect `concurrency` recording and post-processing limits independently.
`maxPostProcessesPerProcess` must be a positive integer and defaults to `1`;
increase it only when the worker has enough CPU, memory, and I/O capacity for
concurrent FFmpeg work. `maxPostProcessesGlobal: 0` disables only the
cross-worker limit. Each operation still acquires its own per-process slot.
Global limits cover workers within one WDIO invocation on the same host/PID
namespace. Keep `concurrency.lockDir` on local storage shared by those workers.
The launcher creates a unique run subdirectory, with recording slots at
`<lockDir>/<runId>/slot-N.lock` and processing slots beneath `post-process/`.
Separate invocations do not share capacity; use CI job limits for a host-wide
budget. The run identity is available even if manifest setup fails.

Lease metadata is written once. A lease with a live owner PID is kept regardless
of age; dead owners are reclaimed immediately, while malformed locks must exceed
the invalid-file grace period. Never delete a live run's locks to clear capacity:
that can allow two workers to use the same slot. PID reuse within a very long
invocation can still strand a slot conservatively; stop that invocation before
removing its directory. A later invocation uses fresh capacity. Normal launcher
completion removes only its own run directory, including after manifest/report
errors. If the launcher crashes, its old directory may remain but cannot block
a new run. Remove abandoned directories only after confirming their runs ended.

During recovery, `.wl-<hash>` is a guard directory containing one owner's
randomly named marker. A private `.ws-<token>` directory can remain after a
crash before publication. It does not block the next attempt. Leave both
directories alone during a run. Use plain directories for service-owned
paths. The launcher resolves an existing linked `outputDir` or external
`concurrency.lockDir` at startup. Links and Windows junctions below those
roots are refused during cleanup.

Permission, read/write, and directory failures are operational errors, not busy
slots. A faulty candidate does not abandon the wait for other healthy-but-busy
slots. Transient slot errors (`EBUSY`, `EAGAIN`, `EMFILE`, `ENFILE`, and Windows
`EPERM`) are retried with the normal polling interval until the existing deadline.
This does not guarantee they will recover. If every candidate has a non-retryable
error (for example `EACCES` or `ENOSPC`), acquisition fails immediately. Directory
creation failures also fail immediately. At the deadline, unresolved errors are
reported with their original causes; recovered errors do not turn a later pure
capacity timeout into a storage failure. Check the reported path and permissions
instead of raising the wait timeout for persistent failures.

If global limits report a missing launcher context, register the service through
`services: [['puppeteer-video', options]]`; a worker constructed without launcher
configuration cannot safely share global slots. Unsafe run identifiers are
rejected before slot or manifest directory creation.

If artifact naming exhausts 1,000 candidates, choose
a fresh output directory or a more distinctive naming style; existing artifacts
are not overwritten. Persistent artifact reservations and manifest aggregation
locks still conservatively respect live PIDs, independently of slot run isolation.
They also share the transient-error classification above: a momentary refusal
while opening a lock file is treated as contention rather than a fault. Manifest
aggregation polls within its existing deadline, and an artifact reservation waits
briefly on the same candidate path instead of renaming the artifact, because a
descriptor shortage is not a name collision and another name would meet the same
refusal. An already-occupied path still advances to the next candidate name, a
genuine fault such as `EACCES` or `ENOSPC` still fails immediately, and a wait
that ends without the refusal clearing reports the underlying filesystem error as
its cause.

To remove abandoned slot directories by hand, first confirm that no WDIO
invocation is using that lock base. Check every invocation configured against
it, not just one output directory: a custom `concurrency.lockDir` is used
exactly as configured and can be shared by several invocations.

Delete a whole base only when it is the default
`<outputDir>/.wdio-video-global-slots` directory, which this service creates and
owns entirely, and only after verifying that the path you are about to remove is
that directory. A configured `concurrency.lockDir` may point anywhere, including
a directory that also holds videos, manifests, reports, or unrelated files, so
never delete a custom base itself. Under a custom base, remove only the run
subdirectories the service created there: each is named for a run identifier and
contains `slot-N.lock` files, a `post-process/` directory, or both.

Do not delete individual run subdirectories while any invocation using that base
is active. An idle launcher between specs legitimately holds no slot files, so
an empty-looking directory is not evidence that its run has ended.

## Allure has no video

- Install and configure `@wdio/allure-reporter` in WDIO's reporter list.
- Use `recording.scope: 'test'` and `processing.timing: 'after-test'`.
- Ensure retention kept the video and `integrations.allure.maxBytes` did not
  exclude it.
- Use `attach: 'retained'` to attach passing retained recordings.

## The static report has a missing video

The report uses relative links and does not copy media. Preserve its directory
relationship to `manifest.json` and the recordings. Regenerate the report if
artifacts were moved or removed. Report generation checks that a media file
exists but does not decode or repair it; a file that exists but will not play
must be diagnosed from the preserved source media and FFmpeg logs.

## Manifest or report generation is disabled

The launcher preserves existing valid run records in `manifest.json`. A
truncated, malformed, or unsupported future-schema manifest is not overwritten;
manifest aggregation and report generation stop with a warning under
`failurePolicy: 'warn'`, or with an error under `'error'`. WebdriverIO logs that
error and keeps the tests' exit code, so check the manifest to fail a CI job
([recipe](README.md#failing-ci-when-a-recording-is-missing)). Move the invalid
file aside, inspect or recover it, and rerun to create a new manifest. Long-lived
output directories accumulate run records until the manifest is archived or
removed explicitly.

If the launcher loses ownership of the manifest lock before publication, it
keeps the last published manifest and the pending journals. Inspect the lock
owner and check for other processes replacing files under `outputDir`.
Keep the service's work directories and files beneath `outputDir` free of
links. If a previous launcher died while holding the manifest lock, a new
launcher with the same PID can reclaim an older lock and recovery guard
when their timestamps clearly predate this process. Use local storage within
one host and PID namespace for concurrent runs.
The reporter's file name must be a single component without `/`
or `\`.

## Windows path or filename errors

Use a short `outputDir` and the default truncation strategy. Session naming is
the fallback when a test-oriented name cannot fit the configured path budget.
