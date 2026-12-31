import { apply } from '../index.js'

const messages = []
let created = null
const ctx = {
  effect(fn) { const disposer = fn(); return () => disposer?.() },
  on(name, cb) { if (name === 'agent/created') created = cb },
}

apply(ctx, { account: 'test', sessionId: 'a1', cli: './test/fake-elfwhere', restartDelayMs: 400, includeContext: false })

// Deliver the agent slightly late: it listens from then on.
setTimeout(() => {
  created({ agent: { id: 'a1', followup: (m) => messages.push(m) } })
}, 150)

await new Promise((r) => setTimeout(r, 2200))

const texts = messages.map((m) => m.content[0].text)
const starts = (await import('node:fs')).readFileSync('/tmp/elfwhere-fake-starts', 'utf8').trim().split('\n').length
const checks = [
  ['three unique messages delivered', texts.length === 3],
  ['no duplicate event ids', new Set(texts).size === texts.length],
  ['first text present', texts.some((t) => t.includes('first'))],
  ['thread where formatted', texts.some((t) => t.includes('在话题里') && t.includes('$t1'))],
  ['no [object Object]', !texts.some((t) => t.includes('[object Object]'))],
  ['file-only notice', texts.some((t) => t.includes('发来文件 spec.pdf'))],
  ['second text present', texts.some((t) => t.includes('second'))],
  ['answer skipped', !texts.some((t) => t.includes('card answer'))],
  ['reply hint present', texts.some((t) => t.includes('--reply-to $e1'))],
  ['listener restarted', starts >= 2],
]
let failed = 0
for (const [name, ok] of checks) { if (!ok) { failed += 1; console.error('FAIL', name) } }
console.log(failed === 0 ? 'OK all checks' : `FAILED ${failed}`)
process.exit(failed === 0 ? 0 : 1)
