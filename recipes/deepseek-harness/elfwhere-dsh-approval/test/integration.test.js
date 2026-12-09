import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, chmod, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'

async function fakeCli(body) {
  const dir = await mkdtemp(join(tmpdir(), 'elfwhere-approval-'))
  const file = join(dir, 'fake-cli.sh')
  await writeFile(file, `#!/bin/sh\n${body}\n`)
  await chmod(file, 0o755)
  return { dir, file }
}

function answerer(config) {
  let listener
  apply({
    on: (event, handler) => {
      if (event === 'approval/request') listener = handler
    },
  }, config)
  assert.ok(listener, 'expected an approval/request listener')
  return listener
}

test('exit 0 answers allowed-once and passes the card through the CLI', async () => {
  const { dir, file } = await fakeCli('printf "%s\\n" "$@" > "$(dirname "$0")/args.txt"\nexit 0')
  const listener = answerer({ account: 'your-agent', sessionId: 'session-test', cli: file })
  const outcome = await listener({ toolName: 'bash', reason: 'Needs the network', callId: 'call-9', agent: { id: 'session-test' } })
  assert.equal(outcome, 'allowed-once')

  const args = (await readFile(join(dir, 'args.txt'), 'utf8')).split('\n').filter(Boolean)
  assert.deepEqual(args.slice(0, 4), ['--as', 'your-agent', 'ask', '--title'])
  assert.ok(args.includes('Use bash'))
  assert.ok(args.includes('--details'))
  assert.ok(args.includes('--timeout'))
  assert.ok(args.some((arg) => arg.includes('Needs the network')))
})

test('exit 2 answers rejected', async () => {
  const { file } = await fakeCli('exit 2')
  const listener = answerer({ account: 'your-agent', sessionId: 'session-test', cli: file })
  assert.equal(await listener({ toolName: 'write', agent: { id: 'session-test' } }), 'rejected')
})

test('exit 3 answers unavailable', async () => {
  const { file } = await fakeCli('exit 3')
  const listener = answerer({ account: 'your-agent', sessionId: 'session-test', cli: file })
  assert.equal(await listener({ toolName: 'write', agent: { id: 'session-test' } }), 'unavailable')
})

test('a missing binary fails closed as unavailable', async () => {
  const listener = answerer({ account: 'your-agent', sessionId: 'session-test', cli: '/nonexistent/elfwhere-cli' })
  assert.equal(await listener({ toolName: 'write', agent: { id: 'session-test' } }), 'unavailable')
})

test('an aborted request answers cancelled and stops the CLI', async () => {
  const { file } = await fakeCli('sleep 5\nexit 0')
  const listener = answerer({ account: 'your-agent', sessionId: 'session-test', cli: file })
  const controller = new AbortController()
  const started = Date.now()
  const pending = listener({ toolName: 'write', signal: controller.signal, agent: { id: 'session-test' } })
  setTimeout(() => controller.abort(), 50)
  assert.equal(await pending, 'cancelled')
  assert.ok(Date.now() - started < 2000, 'abort should not wait for the CLI')
})

test('an already-aborted request answers cancelled without spawning', async () => {
  const listener = answerer({ account: 'your-agent', sessionId: 'session-test', cli: '/nonexistent/elfwhere-cli' })
  const controller = new AbortController()
  controller.abort()
  assert.equal(await listener({ toolName: 'write', signal: controller.signal, agent: { id: 'session-test' } }), 'cancelled')
})
