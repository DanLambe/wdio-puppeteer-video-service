---
'wdio-puppeteer-video-service': patch
---

Protect concurrent workers from stale lock recovery races. The launcher rechecks ownership before publishing a manifest and keeps the previous manifest and pending journals if it loses the lock. Service-owned directories and files now reject unsafe links during recovery. Windows publication retries brief sharing violations without overwriting existing files.

Detect FFmpeg decoding errors even when the encoder or validator exits successfully. Deferred encoding can retry a temporary spawn failure without disabling later recordings. Cancellation releases drain listeners and preserves files that FFmpeg may still have open. See the troubleshooting guide for manual recovery.

Direct MP4 recording now writes one-second fragments so completed fragments remain playable if the encoder is killed during capture.
