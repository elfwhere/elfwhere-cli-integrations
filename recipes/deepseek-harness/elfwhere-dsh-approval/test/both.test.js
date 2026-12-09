import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'

async function fakeCli(body) {
  const dir = await mkdtemp(join(tmpdir(), 'elfwhere-both-'))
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
  }, { account: 'your-agent', sessionId: 'session-test', mode: 'both', ...config })
  assert.ok(listener, 'expected an approval/request listener')
  return listener
}

test('both: the desktop answer wins and the phone card is dropped', async () => {
  const file = await fakeCli('sleep 5')
  const listener = answerer({ cli: file })
  const started = Date.now()
  const outcome = await listener({ toolName: 'bash', agent: { id: 'session-test' } }, async () => 'allowed-once')
  assert.equal(outcome, 'allowed-once')
  assert.ok(Date.now() - started < 2000, 'should not wait for the phone')
})

test('both: a desktop unavailable leaves the phone in charge', async () => {
  const file = await fakeCli('exit 2')
  const listener = answerer({ cli: file })
  assert.equal(await listener({ toolName: 'bash', agent: { id: 'session-test' } }, async () => 'unavailable'), 'rejected')
})

test('both: a phone allow wins while the desktop card is still open', async () => {
  const file = await fakeCli('exit 0')
  const listener = answerer({ cli: file })
  const never = () => new Promise(() => {})
  assert.equal(await listener({ toolName: 'bash', agent: { id: 'session-test' } }, never), 'allowed-once')
})

test('both: a phone timeout leaves the open desktop card to decide', async () => {
  const file = await fakeCli('exit 3')
  const listener = answerer({ cli: file })
  const later = () => new Promise((resolve) => setTimeout(() => resolve('rejected'), 100))
  assert.equal(await listener({ toolName: 'bash', agent: { id: 'session-test' } }, later), 'rejected')
})

test('both: an aborted request settles cancelled', async () => {
  const file = await fakeCli('sleep 5')
  const listener = answerer({ cli: file })
  const controller = new AbortController()
  const pending = listener({ toolName: 'bash', signal: controller.signal, agent: { id: 'session-test' } }, () => new Promise(() => {}))
  setTimeout(() => controller.abort(), 30)
  assert.equal(await pending, 'cancelled')
})
