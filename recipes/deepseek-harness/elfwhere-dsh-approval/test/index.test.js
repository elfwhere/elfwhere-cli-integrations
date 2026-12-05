import test from 'node:test'
import assert from 'node:assert/strict'

import { apply, buildCard, normalizeConfig, outcomeForExit, pickReason } from '../index.js'

const base = { account: 'your-agent' }

test('normalizeConfig applies defaults', () => {
  const config = normalizeConfig(base)
  assert.equal(config.enabled, true)
  assert.equal(config.cli, 'elfwhere-cli')
  assert.equal(config.timeoutSeconds, 300)
  assert.equal(config.titlePrefix, 'Use')
  assert.equal(config.mode, 'phone')
})

test('normalizeConfig requires a valid account', () => {
  assert.throws(() => normalizeConfig({}), /account is required/)
  assert.throws(() => normalizeConfig({ account: 'bad name' }), /not a valid account name/)
})

test('normalizeConfig rejects unusable timeouts', () => {
  assert.throws(() => normalizeConfig({ ...base, timeoutSeconds: 0 }), /timeoutSeconds/)
  assert.throws(() => normalizeConfig({ ...base, timeoutSeconds: 1.5 }), /timeoutSeconds/)
})

test('normalizeConfig rejects an unknown mode', () => {
  assert.throws(() => normalizeConfig({ ...base, mode: 'desktop' }), /mode/)
})

test('outcomeForExit maps the documented exit codes', () => {
  assert.equal(outcomeForExit(0), 'allowed-once')
  assert.equal(outcomeForExit(2), 'rejected')
  assert.equal(outcomeForExit(3), 'unavailable')
  assert.equal(outcomeForExit(1), 'unavailable')
  assert.equal(outcomeForExit(127), 'unavailable')
})

test('buildCard names the tool and keeps the reason', () => {
  const card = buildCard(
    { toolName: 'bash', reason: 'Needs network access', callId: 'call-1' },
    normalizeConfig(base),
  )
  assert.equal(card.title, 'Use bash')
  assert.match(card.details, /Needs network access/)
  assert.doesNotMatch(card.details, /call-1/)
  assert.match(card.details, /One call only/)
})

test('buildCard reads a localized displayReason object', () => {
  const card = buildCard(
    { toolName: 'bash', reason: 'audit text', displayReason: { en: 'Write outside the workspace', zh: '写入工作区之外' } },
    normalizeConfig({ ...base, locale: 'zh' }),
  )
  assert.match(card.details, /写入工作区之外/)
  assert.doesNotMatch(card.details, /\[object Object\]/)
})

test('pickReason falls back to reason when no display text exists', () => {
  assert.equal(pickReason({ reason: 'audit text' }), 'audit text')
  assert.equal(pickReason({ displayReason: { en: 'English only' } }, 'zh'), 'English only')
})

test('apply registers nothing when disabled', () => {
  const events = []
  apply({ on: (event, handler, options) => { events.push({ event, options }) } }, { ...base, enabled: false })
  assert.deepEqual(events, [])
})

test('apply prepends one approval answerer when enabled', () => {
  const events = []
  apply({ on: (event, handler, options) => { events.push({ event, options }) } }, base)
  assert.deepEqual(events, [{ event: 'approval/request', options: { prepend: true } }])
})
