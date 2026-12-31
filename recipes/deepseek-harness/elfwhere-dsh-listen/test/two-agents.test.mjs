// Several agents in one app: each one's messages reach only its own session.
// They went to the session created last whenever their own wasn't open.
import assert from 'node:assert/strict'
import { apply } from '../index.js'

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

/** The app, with the sessions open now; `open` and `close` as it goes on */
function app(...ids) {
  const sessions = new Map()
  const got = {}
  const on = { 'agent/created': [], 'agent/disposed': [] }
  const stops = []
  const make = (id) => {
    got[id] ??= []
    const agent = { id, followup: (m) => got[id].push(m.content[0].text) }
    sessions.set(id, agent)
    return agent
  }
  ids.forEach(make)
  return {
    got,
    ctx: {
      agents: { list: () => [...sessions.values()] },
      effect: (run) => stops.push(run()),
      on: (name, run) => on[name].push(run),
    },
    open(id) {
      const agent = make(id)
      on['agent/created'].forEach((run) => run({ agent }))
    },
    close(id) {
      const agent = sessions.get(id)
      sessions.delete(id)
      on['agent/disposed'].forEach((run) => run({ agent }))
    },
    stop: () => stops.forEach((run) => run()),
  }
}

const settings = { cli: './test/fake-elfwhere', restartDelayMs: 60_000, includeContext: false }
const from = (texts, account) => texts.filter((t) => t.includes(`--as ${account} `)).length

// Both sessions open: each gets its own
{
  const it = app('session-a', 'session-b')
  apply(it.ctx, { ...settings, account: 'agent-a', sessionId: 'session-a' })
  apply(it.ctx, { ...settings, account: 'agent-b', sessionId: 'session-b' })
  await wait(900)
  assert.equal(from(it.got['session-a'], 'agent-a'), 3)
  assert.equal(from(it.got['session-b'], 'agent-b'), 3)
  assert.equal(from(it.got['session-a'], 'agent-b'), 0)
  assert.equal(from(it.got['session-b'], 'agent-a'), 0)
  it.stop()
}

// The CLI is told the session, so it can refuse one that isn't the account's;
// also when the app was started from a Claude Code or Codex shell
{
  process.env.CLAUDE_CODE_SESSION_ID = 'outer'
  process.env.CODEX_THREAD_ID = 'outer'
  const said = []
  const { warn } = console
  console.warn = (line) => said.push(line)
  const it = app('session-a')
  apply(it.ctx, { ...settings, account: 'agent-a', sessionId: 'session-a' })
  await wait(900)
  console.warn = warn
  assert.ok(said.some((line) => line.includes('session session-a')))
  it.stop()
}

// A's session isn't open: its messages wait for it, whatever else opens
{
  const it = app('session-b')
  apply(it.ctx, { ...settings, account: 'agent-a', sessionId: 'session-a' })
  await wait(900)
  assert.deepEqual(it.got['session-b'], [])
  it.open('session-c')
  assert.deepEqual(it.got['session-c'], [])
  it.open('session-a')
  await wait(900)
  assert.equal(from(it.got['session-a'], 'agent-a'), 3)
  it.stop()
}

// A's session closes: nothing of A's goes to B, and it's heard again when open
{
  const it = app('session-a', 'session-b')
  apply(it.ctx, { ...settings, account: 'agent-a', sessionId: 'session-a' })
  it.close('session-a')
  await wait(900)
  assert.deepEqual(it.got['session-a'], [])
  assert.deepEqual(it.got['session-b'], [])
  it.open('session-a')
  await wait(900)
  assert.equal(from(it.got['session-a'], 'agent-a'), 3)
  assert.deepEqual(it.got['session-b'], [])
  it.stop()
}

// Without its session set it says so and stays off, rather than guess whose
// they are; the app's other plugins go on
{
  const said = []
  const { error } = console
  console.error = (line) => said.push(line)
  const it = app('session-b')
  apply(it.ctx, { ...settings, account: 'agent-a' })
  await wait(900)
  console.error = error
  assert.ok(said.some((line) => line.includes('sessionId is required')))
  assert.deepEqual(it.got['session-b'], [])
  it.stop()
}

// Unloaded while messages come in: none reaches the session any more
{
  const it = app('session-a')
  apply(it.ctx, { ...settings, account: 'agent-a', sessionId: 'session-a' })
  while (it.got['session-a'].length === 0) await wait(5)
  it.stop()
  const had = it.got['session-a'].length
  await wait(600)
  assert.equal(it.got['session-a'].length, had)
}

console.log('OK all checks')
process.exit(0)
