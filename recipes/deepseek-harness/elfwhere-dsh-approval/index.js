/**
 * Relay DeepSeek Harness approval requests to Elfwhere.
 *
 * The harness composes `approval/request` waterfall answerers (see
 * @deepseek-ai/dsh-user-approval). This plugin claims each request and asks
 * the owner's phone through `elfwhere-cli ask`, then maps the CLI exit code to
 * the closed ApprovalOutcome vocabulary.
 *
 * Fail-closed: anything unexpected becomes `unavailable`, except an aborted
 * request (the harness withdrew it), which becomes `cancelled`.
 */

import { spawn } from 'node:child_process'

export const name = 'elfwhere-approval'
export const inject = ['approval']

const DEFAULTS = Object.freeze({
  enabled: true,
  account: '',
  cli: 'elfwhere-cli',
  timeoutSeconds: 300,
  titlePrefix: 'Use',
  locale: '',
  mode: 'phone',
  sessionId: '',
})

const EXIT_ALLOWED = 0
const EXIT_DENIED = 2

/** Merge config with defaults and reject values that cannot work. */
export function normalizeConfig(raw) {
  const config = { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) }
  if (typeof config.account !== 'string' || config.account.trim() === '') {
    throw new Error('config.account is required (the Elfwhere account to ask as)')
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(config.account)) {
    throw new Error(`config.account "${config.account}" is not a valid account name`)
  }
  if (typeof config.cli !== 'string' || config.cli.trim() === '') {
    throw new Error('config.cli must name the elfwhere-cli binary')
  }
  if (!Number.isInteger(config.timeoutSeconds) || config.timeoutSeconds < 5 || config.timeoutSeconds > 86400) {
    throw new Error('config.timeoutSeconds must be an integer between 5 and 86400')
  }
  if (typeof config.titlePrefix !== 'string' || config.titlePrefix.trim() === '') {
    throw new Error('config.titlePrefix must be a non-empty string')
  }
  if (config.locale !== undefined && typeof config.locale !== 'string') {
    throw new Error('config.locale must be a string')
  }
  if (typeof config.enabled !== 'boolean') {
    throw new Error('config.enabled must be a boolean')
  }
  if (config.mode !== 'phone' && config.mode !== 'phone-first' && config.mode !== 'both') {
    throw new Error('config.mode must be "phone", "phone-first" or "both"')
  }
  // Required on purpose: without it the answerer claims every session's
  // approvals in the profile, so other chats' cards would be sent as this
  // agent. Fail at activation instead.
  if (typeof config.sessionId !== 'string' || config.sessionId.trim() === '') {
    throw new Error('config.sessionId is required (the DSH session id this chat runs in)')
  }
  return config
}

/** Pull readable text out of a localized displayReason (`{ en, zh, … }`). */
export function pickReason(request, locale = '') {
  const display = request && request.displayReason
  if (typeof display === 'string' && display.trim()) return display.trim()
  if (display && typeof display === 'object') {
    for (const key of [locale, 'en', 'zh']) {
      if (!key) continue
      const value = display[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
    for (const value of Object.values(display)) {
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
  }
  const reason = request && request.reason
  return typeof reason === 'string' ? reason.trim() : ''
}

/** The card title and details sent to the owner. */
export function buildCard(request, config) {
  const tool = String((request && request.toolName) || 'a tool')
  const reason = pickReason(request, config.locale)
  const lines = []
  if (reason) lines.push(reason)
  lines.push('One call only. Answer on your phone.')
  return {
    title: `${config.titlePrefix} ${tool}`,
    details: lines.join('\n'),
  }
}

/** Map `elfwhere-cli ask` exit codes to ApprovalOutcome. */
export function outcomeForExit(code) {
  if (code === EXIT_ALLOWED) return 'allowed-once'
  if (code === EXIT_DENIED) return 'rejected'
  return 'unavailable'
}

export function apply(ctx, rawConfig) {
  let config
  try {
    config = normalizeConfig(rawConfig)
  } catch (error) {
    console.error(`elfwhere-approval: ${error instanceof Error ? error.message : String(error)}`)
    return
  }
  if (!config.enabled) return

  // Prepend: the desktop approval UI is a normal listener and would otherwise
  // claim the request first, so the phone would never be asked.
  ctx.on('approval/request', async (request, next) => {
    const signal = request && request.signal
    if (signal && signal.aborted) return 'cancelled'
    // Only this session's approvals go to this agent; every other session in
    // the profile keeps its own (desktop) prompt.
    const agentId = request && request.agent && request.agent.id !== undefined ? String(request.agent.id) : ''
    if (agentId !== config.sessionId) return await next()
    const card = buildCard(request, config)
    if (config.mode === 'phone') return await askElfwhere(config, card, signal)
    if (config.mode === 'phone-first') {
      const outcome = await askElfwhere(config, card, signal)
      // Only after the phone has had its turn: the desktop prompt is the
      // fallback, so nothing is ever asked in two places at once.
      return outcome === 'unavailable' ? await next() : outcome
    }
    return await answerBoth(config, card, signal, next)
  }, { prepend: true })
}

/**
 * Show the card on both sides and take the first definitive answer. A
 * desktop `unavailable` means no client answered, so the phone keeps the
 * question; a phone timeout leaves a still-open desktop card in charge.
 */
async function answerBoth(config, card, signal, next) {
  const phoneAbort = new AbortController()
  const forwardAbort = () => phoneAbort.abort()
  if (signal) signal.addEventListener('abort', forwardAbort, { once: true })

  const phone = askElfwhere(config, card, phoneAbort.signal)
  let desktopSettled = false
  const desktop = Promise.resolve()
    .then(() => next())
    .catch(() => 'unavailable')
    .then((outcome) => {
      desktopSettled = true
      return outcome
    })

  try {
    const first = await Promise.race([
      phone.then((outcome) => ({ from: 'phone', outcome })),
      desktop.then((outcome) => ({ from: 'desktop', outcome })),
    ])
    if (first.from === 'desktop' && first.outcome === 'unavailable') {
      return await phone
    }
    if (first.from === 'phone' && first.outcome === 'unavailable') {
      return desktopSettled ? 'unavailable' : await desktop
    }
    if (first.from === 'desktop') phoneAbort.abort()
    return first.outcome
  } finally {
    if (signal) signal.removeEventListener('abort', forwardAbort)
  }
}

/** The CLI looks at an outer Claude Code or Codex chat's session first */
function cliEnv(sessionId) {
  const env = { ...process.env, DSH_SESSION_ID: sessionId }
  delete env.CLAUDE_CODE_SESSION_ID
  delete env.CODEX_THREAD_ID
  return env
}

function askElfwhere(config, card, signal) {
  return new Promise((resolve) => {
    let settled = false
    let hardTimeout
    let child

    const cleanup = () => {
      clearTimeout(hardTimeout)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    const finish = (outcome) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(outcome)
    }
    const onAbort = () => {
      if (child) child.kill('SIGTERM')
      finish('cancelled')
    }

    try {
      child = spawn(
        config.cli,
        [
          '--as', config.account,
          'ask',
          '--title', card.title,
          '--details', card.details,
          '--timeout', String(config.timeoutSeconds),
        ],
        { stdio: ['ignore', 'ignore', 'pipe'], env: cliEnv(config.sessionId) },
      )
    } catch (error) {
      console.error(`elfwhere-approval: cannot start ${config.cli}: ${error instanceof Error ? error.message : String(error)}`)
      finish('unavailable')
      return
    }

    let stderr = ''
    child.on('error', (error) => {
      console.error(`elfwhere-approval: ${config.cli} failed: ${error instanceof Error ? error.message : String(error)}`)
      finish('unavailable')
    })
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        stderr = (stderr + String(chunk)).slice(-4000)
      })
    }
    // The CLI enforces --timeout itself; this is the backstop if it wedges.
    hardTimeout = setTimeout(() => {
      if (child) child.kill('SIGKILL')
    }, (config.timeoutSeconds + 30) * 1000)
    if (signal) signal.addEventListener('abort', onAbort, { once: true })

    child.on('exit', (code, signalName) => {
      clearTimeout(hardTimeout)
      if (code === null) {
        console.error(`elfwhere-approval: ask ended by ${signalName}${stderr ? `: ${stderr.trim()}` : ''}`)
        finish('unavailable')
        return
      }
      const outcome = outcomeForExit(code)
      if (outcome === 'unavailable' && stderr.trim()) {
        console.error(`elfwhere-approval: ask exited ${code}: ${stderr.trim()}`)
      }
      finish(outcome)
    })
  })
}
