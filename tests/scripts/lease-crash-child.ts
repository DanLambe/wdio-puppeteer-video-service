import path from 'node:path'
import { nodeFileSystem, nodeProcess } from '../../src/service/boundaries.js'
import { cleanupStaleOwnedFileLease } from '../../src/service/owned-file-lease.js'

// Terminate without running finally blocks at the exact filesystem boundary.
const [filePath, stage] = process.argv.slice(2)
if (!filePath) {
  throw new Error('Expected lease path')
}
await cleanupStaleOwnedFileLease(
  { filePath, invalidStaleMs: 5000 },
  {
    process: { ...nodeProcess, isAlive: () => false },
    fileSystem: {
      ...nodeFileSystem,
      async rename(from, to) {
        if (stage === 'before-publish') {
          process.exit(86)
        }
        await nodeFileSystem.rename(from, to)
      },
      async unlink(file) {
        await nodeFileSystem.unlink(file)
        if (
          (stage === 'after-primary' && file === filePath) ||
          (stage === 'after-marker' &&
            path.basename(path.dirname(file)).startsWith('.wl-'))
        ) {
          process.exit(86)
        }
      },
    },
  },
)
