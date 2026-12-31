import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

process.env.FAKE_STARTS = join(mkdtempSync(join(tmpdir(), 'elfwhere-dsh-')), 'starts')

const messages = []
let created = null
const ctx = {
  effect(fn) { const disposer = fn(); return () => disposer?.() },
  on(name, cb) { if (name === 'agent/created') created = cb },
}

apply(ctx, { account: 'test', sessionId: 'a1', cli: './test/fake-elfwhere', restartDelayMs: 400 })

// Deliver the agent slightly late: it listens from then on.
setTimeout(() => {
  created({ agent: { id: 'a1', followup: (m) => messages.push(m) } })
}, 150)

await new Promise((r) => setTimeout(r, 2200))

const texts = messages.map((m) => m.content[0].text)
const starts = readFileSync(process.env.FAKE_STARTS, 'utf8').trim().split('\n').length
const checks = [
  ['three unique messages delivered', texts.length === 3],
  ['no duplicate event ids', new Set(texts).size === texts.length],
  ['first text present', texts.some((t) => t.includes('first'))],
  ['as the CLI wrote it', texts[1] === '<elfwhere-message room="test"><text>second</text></elfwhere-message>'],
  ['the reaction comes with the next message', texts[2]?.startsWith('<elfwhere-reaction/>\n\n<elfwhere-message')],
  ['second text present', texts.some((t) => t.includes('second'))],
  ['how to reply, once', texts[0]?.startsWith('HOW TO REPLY\n\n') && !texts.slice(1).some((t) => t.includes('HOW TO REPLY'))],
  ['listener restarted', starts >= 2],
]
let failed = 0
for (const [name, ok] of checks) { if (!ok) { failed += 1; console.error('FAIL', name) } }
console.log(failed === 0 ? 'OK all checks' : `FAILED ${failed}`)
process.exit(failed === 0 ? 0 : 1)
