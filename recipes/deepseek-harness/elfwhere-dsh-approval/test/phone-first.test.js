import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'

async function fakeCli(body) {
  const dir = await mkdtemp(join(tmpdir(), 'elfwhere-first-'))
  const file = join(dir, 'fake-cli.sh')
  await writeFile(file, `#!/bin/sh\n${body}\n`)
  await chmod(file, 0o755)
  return file
}

function answerer(config) {
  let listener
  apply({
    on: (event, handler) => {
      if (event === 'approval/request') listener = handler
    },
  }, { account: 'your-agent', sessionId: 'session-test', mode: 'phone-first', ...config })
  assert.ok(listener, 'expected an approval/request listener')
  return listener
}

test('phone-first: a phone allow answers without showing the desktop prompt', async () => {
  const file = await fakeCli('exit 0')
  const listener = answerer({ cli: file })
  let desktop = 0
  const outcome = await listener({ toolName: 'bash', agent: { id: 'session-test' } }, async () => {
    desktop += 1
    return 'rejected'
  })
  assert.equal(outcome, 'allowed-once')
  assert.equal(desktop, 0)
})

test('phone-first: a phone deny answers without showing the desktop prompt', async () => {
  const file = await fakeCli('exit 2')
  const listener = answerer({ cli: file })
  let desktop = 0
  assert.equal(await listener({ toolName: 'bash', agent: { id: 'session-test' } }, async () => { desktop += 1; return 'allowed-once' }), 'rejected')
  assert.equal(desktop, 0)
})

test('phone-first: no phone answer falls back to the desktop prompt', async () => {
  const file = await fakeCli('exit 3')
  const listener = answerer({ cli: file })
  let desktop = 0
  const outcome = await listener({ toolName: 'bash', agent: { id: 'session-test' } }, async () => {
    desktop += 1
    return 'allowed-once'
  })
  assert.equal(outcome, 'allowed-once')
  assert.equal(desktop, 1)
})

test('phone-first: an aborted request does not show the desktop prompt', async () => {
  const file = await fakeCli('sleep 5')
  const listener = answerer({ cli: file })
  const controller = new AbortController()
  let desktop = 0
  const pending = listener({ toolName: 'bash', signal: controller.signal, agent: { id: 'session-test' } }, async () => { desktop += 1; return 'allowed-once' })
  setTimeout(() => controller.abort(), 30)
  assert.equal(await pending, 'cancelled')
  assert.equal(desktop, 0)
})
