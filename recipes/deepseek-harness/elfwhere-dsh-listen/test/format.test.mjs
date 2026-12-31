// The CLI writes the messages from 1.40.0 on: an older one isn't listened to
import assert from 'node:assert/strict'
import { writesMessages } from '../index.js'

for (const ok of ['elfwhere-cli 1.40.0', 'elfwhere-cli-dev 1.40.2 (build 130dd4db)', '1.100.0', '2.0.0'])
  assert.equal(writesMessages(ok), true, ok)
for (const old of ['elfwhere-cli 1.39.0 (build 140dd4db)', '1.4.0', '0.41.0', 'command not found', ''])
  assert.equal(writesMessages(old), false, old)
console.log('OK all checks')
