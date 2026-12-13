import assert from 'node:assert/strict'

assert.deepEqual(process.argv.slice(2), ['audit', 'signatures'])
if (process.env.AUDIT_FIXTURE_EXIT === '1') {
  process.stdout.write('1 package has an invalid attestation\n')
  process.exitCode = 1
} else {
  process.stdout.write('audited 10 packages in 1s\n')
}
