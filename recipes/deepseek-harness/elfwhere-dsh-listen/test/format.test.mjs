import { formatMessage } from '../index.js'

const sample = {
  event: 'message',
  event_id: '$abc123',
  room_id: '!room1',
  room_name: '项目群',
  sender: '@someone:elfwhere.com',
  sender_name: 'Someone',
  delivery_reason: 'you were mentioned',
  where: 'timeline',
  text: '帮我看下这个方案',
  context: [{ sender_name: 'Owner', text: '上一条' }],
}

const text = formatMessage('my-agent', sample, true)
const checks = [
  ['sender', text.includes('Someone')],
  ['room', text.includes('项目群')],
  ['event id', text.includes('$abc123')],
  ['reply hint', text.includes('send --room !room1 --reply-to $abc123')],
  ['context', text.includes('上一条')],
]
let failed = 0
for (const [name, ok] of checks) {
  if (!ok) { failed += 1; console.error('FAIL', name) }
}
console.log(text)
console.log(failed === 0 ? 'OK all checks' : `FAILED ${failed}`)
process.exit(failed === 0 ? 0 : 1)
