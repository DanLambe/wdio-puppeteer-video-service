---
'wdio-puppeteer-video-service': patch
---

Reject contradictory WebM and MP4 settings, crops outside an explicit viewport, blank reporter output directories and segment filename limits below 30. See the migration guide for compatible options.

The reporter and service now trim the same surrounding whitespace from `outputDir`. The service checks directory names against platform length limits before recording. Windows filenames leave room for temporary files and nested spools. Long titles correctly fall back to session names when configured.

TypeScript accepts readonly filter and FFmpeg argument lists, catches misspelled reporter options and exposes only the three WebdriverIO constructor arguments on the worker and launcher.
