/**
 * elfwhere-dsh-listen
 *
 * Host plugin: runs `elfwhere-cli --as <account> listen --json`, and for every
 * message event delivers a user message through `agent.followup(...)`, which
 * queues a next turn and wakes the agent. Card answers (`kind: "answer"`) are
 * skipped: `elfwhere-cli ask` handles those.
 *
 * A plugin sees every session in the app, so the messages go only to the one
 * named in `sessionId`, and are heard only while it's open.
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

/** Its own file, or `files` when several were sent at once, each with its ID */
function formatFiles(account, event) {
  const own = event.file ? [event.file] : []
  const files = Array.isArray(event.files) ? [...own, ...event.files] : own
  return files.map((file) => {
    const name = typeof file === 'object' ? (file.name || 'file') : String(file)
    const eventId = file.event_id || event.event_id || event.id || ''
    const roomId = event.room_id || ''
    return `发来文件 ${name}，用 elfwhere-cli --as ${account} download --room ${roomId} --event ${eventId} --out <path> 下载。`
  })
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
  const body = [text, ...formatFiles(account, event)].filter(Boolean).join('\n')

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

  // Required on purpose: the app runs every agent's session side by side, and
  // without it one agent's private messages went to another's session.
  const sessionId = String(settings.sessionId || '').trim()
  if (!sessionId) {
    log('error', `not listening as ${account}: config.sessionId is required (the DSH session it runs in: echo $DSH_SESSION_ID in its shell)`)
    return
  }

  /** The session these messages are for, while it's open */
  let agent = null
  /** @type {string[]} Read just as the session closed; it gets them next time */
  const pending = []
  /** Delivered event ids; a restarted listen can replay unread messages. */
  const seen = new Set()
  let child = null
  let disposed = false
  let restartTimer = null

  function deliver(text) {
    if (!agent) {
      pending.push(text)
      if (pending.length > 100) pending.shift()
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
    if (disposed) return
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
    const hasFile = Boolean(event.file) || (Array.isArray(event.files) && event.files.length > 0)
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
    if (disposed || !agent || child) return
    const args = ['--as', account, 'listen', '--json', ...(settings.extraArgs || [])]
    const command = settings.cli || DEFAULTS.cli
    // As in that session's own shell: the CLI refuses an account that belongs
    // to another session, so a wrong ID here delivers nothing. It looks at the
    // other two first, which an app started from such a shell passes on.
    const env = { ...process.env, DSH_SESSION_ID: sessionId }
    delete env.CLAUDE_CODE_SESSION_ID
    delete env.CODEX_THREAD_ID
    let own
    try {
      own = child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env })
    } catch (error) {
      log('error', `spawn ${command} failed: ${error && error.message ? error.message : error}`)
      scheduleRestart()
      return
    }

    const reader = createInterface({ input: own.stdout })
    reader.on('line', handleLine)
    own.stderr.on('data', (chunk) => {
      const text = String(chunk).trim()
      if (text) log('warn', oneLine(text, 300))
    })
    own.on('error', (error) => {
      // A spawn failure (missing or non-executable CLI) emits 'error' without 'exit'.
      log('error', `listen error: ${error && error.message ? error.message : error}`)
      reader.close()
      if (child !== own) return
      child = null
      scheduleRestart()
    })
    own.on('exit', (code, signal) => {
      // Stopped by us, or another one runs by now
      if (child !== own) return
      child = null
      if (disposed) return
      log('warn', `listen exited (${signal || code}); restarting in ${settings.restartDelayMs}ms`)
      scheduleRestart()
    })
  }

  function scheduleRestart() {
    if (disposed || !agent || restartTimer) return
    restartTimer = setTimeout(() => {
      restartTimer = null
      start()
    }, Math.max(500, Number(settings.restartDelayMs) || DEFAULTS.restartDelayMs))
  }

  function stopListening() {
    if (restartTimer) {
      clearTimeout(restartTimer)
      restartTimer = null
    }
    const own = child
    child = null
    try { own?.kill('SIGTERM') } catch { /* already gone */ }
  }

  function stop() {
    disposed = true
    agent = null
    stopListening()
  }

  ctx.effect(() => () => stop(), 'elfwhere-listen.child')

  // While the session is closed nothing listens, so its messages stay unread
  // in Elfwhere and come when it opens again.
  function opened(created) {
    if (created?.id !== sessionId || typeof created.followup !== 'function') return
    agent = created
    flushPending()
    start()
    log('warn', `listening as ${account} via ${settings.cli || DEFAULTS.cli}`)
  }

  // 'agent/created' fires once per agent, so a plugin installed into a running
  // session must pick up the agents that are already there.
  try {
    for (const existing of ctx.agents?.list?.() ?? []) opened(existing)
  } catch (error) {
    log('warn', `could not list existing agents: ${error && error.message ? error.message : error}`)
  }

  ctx.on('agent/created', ({ agent: created }) => opened(created))

  ctx.on('agent/disposed', ({ agent: closed }) => {
    if (!closed || closed !== agent) return
    agent = null
    stopListening()
  })

  if (!agent) log('warn', `${account} listens once its session ${sessionId} opens`)
}
