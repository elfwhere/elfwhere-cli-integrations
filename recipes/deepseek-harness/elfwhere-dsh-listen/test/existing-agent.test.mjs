// A plugin installed into a running session: the agent exists before apply()
// and 'agent/created' never fires. Messages must still reach it.
import { apply } from '../index.js'

const messages = []
const agent = { id: 'running', followup: (m) => messages.push(m) }
const ctx = {
  agents: { list: () => [agent] },
  effect() {},
  on() {},
}

apply(ctx, { account: 'test', sessionId: 'running', cli: './test/fake-elfwhere', restartDelayMs: 400, includeContext: false })
await new Promise((r) => setTimeout(r, 900))

const texts = messages.map((m) => m.content[0].text)
const checks = [
  ['delivered without agent/created', texts.some((t) => t.includes('first'))],
  ['card answer skipped', !texts.some((t) => t.includes('card answer'))],
]
const failed = checks.filter(([, ok]) => !ok)
if (failed.length) {
  console.error('FAIL', failed.map(([n]) => n).join(', '))
  process.exit(1)
}
console.log('OK all checks')
process.exit(0)
