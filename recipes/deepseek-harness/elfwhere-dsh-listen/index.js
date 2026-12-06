/**
 * elfwhere-dsh-listen
 *
 * Host plugin: runs `elfwhere-cli --as <account> listen --json`, and for every
 * message event delivers a user message through `agent.followup(...)`, which
 * queues a next turn and wakes the agent. Card answers (`kind: "answer"`) are
 * skipped: `elfwhere-cli ask` handles those.
 */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'

/**
 * Prefer the shipped factory; fall back to the same frozen shape when the
 * package is not resolvable from the plugin location (profile installs).
 */
let createUserMessage
try {
  ;({ createUserMessage } = await import('@deepseek-ai/dsh-llm'))
} catch {
  createUserMessage = (input) => Object.freeze({
    ...input,
    id: randomUUID(),
    role: 'user',
  })
}

const DEFAULTS = {
  cli: 'elfwhere-cli',
  extraArgs: ['--mentions'],
  restartDelayMs: 3000,
  includeContext: true,
}

function log(level, message) {
  // Host plugins have no guaranteed logger; keep output terse and greppable.
  const line = `[elfwhere-listen] ${message}`
  if (level === 'error') console.error(line)
  else console.warn(line)
}

function oneLine(value, max = 160) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function formatWhere(where) {
  if (!where) return ''
  if (typeof where === 'string') {
    return where === 'timeline' ? '' : `｜位置：${oneLine(where, 80)}`
  }
  if (typeof where === 'object') {
    if (where.in === 'thread') {
      const thread = where.thread_id ? `（thread_id ${where.thread_id}）` : ''
      return `｜在话题里${thread}`
    }
    if (where.in === 'timeline') return ''
    return `｜位置：${oneLine(JSON.stringify(where), 100)}`
  }
  return ''
}

function formatFile(account, event) {
  const file = event.file
  if (!file) return ''
  const name = typeof file === 'object' ? (file.name || 'file') : String(file)
  const eventId = event.event_id || event.id || ''
  const roomId = event.room_id || ''
  return `发来文件 ${name}，用 elfwhere-cli --as ${account} download --room ${roomId} --event ${eventId} --out <path> 下载。`
}

export function formatMessage(account, event, includeContext) {
  const sender = event.sender_name || event.sender || 'unknown'
  const senderId = event.sender && event.sender_name ? ` <${event.sender}>` : ''
  const room = event.room_name || event.room || event.room_id || 'unknown room'
  const roomId = event.room_id || ''
  const eventId = event.event_id || event.id || ''
  const reason = event.delivery_reason ? `（${event.delivery_reason}）` : ''
  const where = formatWhere(event.where)
  const text = String(event.text ?? '').trim()
  const body = text || formatFile(account, event)

  const lines = [
    `[Elfwhere] ${sender}${senderId} 在「${room}」发来消息${reason}${where}`,
    `event_id: ${eventId}`,
    '',
    body,
    '',
    `回复：elfwhere-cli --as ${account} send --room ${roomId} --reply-to ${eventId} --text "…"`,
  ]

  if (includeContext && Array.isArray(event.context) && event.context.length > 0) {
    lines.push('', '上下文（最近两条）：')
    for (const item of event.context.slice(-2)) {
      const who = item.sender_name || item.sender || 'unknown'
      lines.push(`- ${who}: ${oneLine(item.text, 220)}`)
    }
  }
  return lines.join('\n')
}

/** Needed to reach agents that already exist when the plugin loads. */
export const inject = ['agents']

export function apply(ctx, config = {}) {
  const settings = { ...DEFAULTS, ...config }
  const account = String(settings.account || '').trim()
  if (!account) {
    log('warn', 'no account configured; set config.account to an elfwhere account name')
    return
  }

  /** @type {Map<string, any>} */
  const agents = new Map()
  /** @type {string[]} */
  const pending = []
  /** Delivered event ids; a restarted listen can replay unread messages. */
  const seen = new Set()
  let child = null
  let disposed = false
  let restartTimer = null

  function targetAgent() {
    if (settings.sessionId && agents.has(settings.sessionId)) return agents.get(settings.sessionId)
    let latest = null
    for (const agent of agents.values()) latest = agent
    return latest
  }

  function deliver(text) {
    const agent = targetAgent()
    if (!agent) {
      pending.push(text)
      if (pending.length > 100) pending.shift()
      log('warn', 'no agent yet; buffered one message until agent/created')
      return
    }
    try {
      agent.followup(createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      }))
    } catch (error) {
      log('error', `followup failed: ${error && error.message ? error.message : error}`)
    }
  }

  function flushPending() {
    if (pending.length === 0) return
    const texts = pending.splice(0, pending.length)
    for (const text of texts) deliver(text)
  }

  function handleLine(line) {
    const trimmed = line.trim()
    if (!trimmed) return
    let event
    try {
      event = JSON.parse(trimmed)
    } catch {
      return
    }
    if (!event || typeof event !== 'object') return
    // Card answers belong to `elfwhere-cli ask`; do not wake the agent for them.
    if (event.kind === 'answer') return
    if (event.event && event.event !== 'message') return
    const hasText = typeof event.text === 'string' && event.text.trim() !== ''
    const hasFile = event.file !== undefined && event.file !== null
    if (!hasText && !hasFile) return
    const eventId = event.event_id || event.id
    if (eventId) {
      if (seen.has(eventId)) return
      seen.add(eventId)
      if (seen.size > 500) seen.delete(seen.values().next().value)
    }
    deliver(formatMessage(account, event, settings.includeContext))
  }

  function start() {
    if (disposed) return
    const args = ['--as', account, 'listen', '--json', ...(settings.extraArgs || [])]
    const command = settings.cli || DEFAULTS.cli
    try {
      child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      log('error', `spawn ${command} failed: ${error && error.message ? error.message : error}`)
      scheduleRestart()
      return
    }

    const reader = createInterface({ input: child.stdout })
    reader.on('line', handleLine)
    child.stderr.on('data', (chunk) => {
      const text = String(chunk).trim()
      if (text) log('warn', oneLine(text, 300))
    })
    child.on('error', (error) => {
      // A spawn failure (missing or non-executable CLI) emits 'error' without 'exit'.
      log('error', `listen error: ${error && error.message ? error.message : error}`)
      reader.close()
      child = null
      scheduleRestart()
    })
    child.on('exit', (code, signal) => {
      reader.close()
      child = null
      if (disposed) return
      log('warn', `listen exited (${signal || code}); restarting in ${settings.restartDelayMs}ms`)
      scheduleRestart()
    })
  }

  function scheduleRestart() {
    if (disposed) return
    if (restartTimer) return
    restartTimer = setTimeout(() => {
      restartTimer = null
      start()
    }, Math.max(500, Number(settings.restartDelayMs) || DEFAULTS.restartDelayMs))
  }

  function stop() {
    disposed = true
    if (restartTimer) {
      clearTimeout(restartTimer)
      restartTimer = null
    }
    if (child) {
      try { child.kill('SIGTERM') } catch { /* already gone */ }
      child = null
    }
  }

  ctx.effect(() => () => stop(), 'elfwhere-listen.child')

  function track(agent) {
    if (!agent || typeof agent.followup !== 'function') return
    agents.set(agent.id, agent)
  }

  // 'agent/created' fires once per agent, so a plugin installed into a running
  // session must pick up the agents that are already there.
  try {
    for (const agent of ctx.agents?.list?.() ?? []) track(agent)
  } catch (error) {
    log('warn', `could not list existing agents: ${error && error.message ? error.message : error}`)
  }

  ctx.on('agent/created', ({ agent }) => {
    track(agent)
    flushPending()
  })

  ctx.on('agent/disposed', ({ agent }) => {
    if (agent && agents.get(agent.id) === agent) agents.delete(agent.id)
  })

  start()
  log('warn', `listening as ${account} via ${settings.cli || DEFAULTS.cli}`)
}
