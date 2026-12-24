---
'wdio-puppeteer-video-service': patch
---

Document how to fail a CI job when a recording is missing or incomplete. WebdriverIO logs errors from service hooks without changing its exit code, so `failurePolicy: 'error'` alone does not fail a passing run; the README now has a script that checks `manifest.json`.
