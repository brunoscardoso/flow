/**
 * `/chrome` — Claude in Chrome, per conversation.
 *
 * In Claude Code, `/chrome` connects a session to the person's Chrome through
 * the Claude extension. Flow runs Claude through the Agent SDK, where that
 * command does not exist ("/chrome isn't available in this environment"), so
 * the composer answers it here: it sets the thread's `chrome` flag, and main
 * starts the next Claude session with the browser connection on.
 *
 * CLAUDE ONLY. Copilot and Codex have no such connection, so the command is
 * offered only in a Claude chat, and typed anywhere else it says why it did
 * nothing.
 *
 * DOM-free so it unit-tests under node. No command, file path or config key
 * appears in the sentences a person reads (forbidden-pattern #12).
 */
import type { SlashCommand } from '../../shared/ipc-contract'
import type { SwitchFace } from './conversation-switches-model'

/** The entry the / menu shows in a Claude chat. */
export const CHROME_COMMAND: SlashCommand = {
  name: 'chrome',
  description: 'Let this chat use your Chrome browser (Claude in Chrome)',
}

export type ChromeRequest = 'toggle' | 'on' | 'off' | 'status'

const CHROME_RE = /^\/chrome(?:\s+(on|off|status))?\s*$/i

/** What a typed message asks of Claude in Chrome, or null when it is not `/chrome`. */
export function parseChromeCommand(text: string): ChromeRequest | null {
  const match = CHROME_RE.exec(text.trim())
  if (match === null) return null
  const word = match[1]?.toLowerCase()
  return word === 'on' || word === 'off' || word === 'status' ? word : 'toggle'
}

/** The / menu's commands, with `/chrome` added in a Claude chat (once). */
export function withChromeCommand(
  commands: readonly SlashCommand[],
  provider: string | null,
): SlashCommand[] {
  if (provider !== 'claude' || commands.some((command) => command.name === CHROME_COMMAND.name)) {
    return [...commands]
  }
  return [...commands, CHROME_COMMAND]
}

export interface ChromeAnswer {
  /** The value to store, or null when nothing changes. */
  next: boolean | null
  title: string
  body: string
}

const TITLE = 'Claude in Chrome'
const NEEDS_EXTENSION = 'Chrome needs the Claude extension, signed in to the same Claude account.'

/** The runtime's name as a person reads it. */
function runtimeName(provider: string): string {
  if (provider === 'copilot') return 'GitHub Copilot'
  if (provider === 'codex') return 'Codex'
  return provider
}

/**
 * What `/chrome` does in this chat and what to tell the person.
 *
 * `provider` is the chat's runtime, or null while the composer is still
 * reading it — refused rather than guessed, because a flag stored for a
 * runtime that ignores it reads as a promise the chat cannot keep.
 */
export function chromeCommandAnswer(input: {
  provider: string | null
  current: boolean
  request: ChromeRequest
}): ChromeAnswer {
  const { provider, current, request } = input
  if (provider === null) {
    return { next: null, title: TITLE, body: 'Flow is still reading which runtime runs this chat. Try again in a moment.' }
  }
  if (provider !== 'claude') {
    return {
      next: null,
      title: TITLE,
      body: `Claude in Chrome works in Claude chats only. This chat runs on ${runtimeName(provider)}.`,
    }
  }
  if (request === 'status') {
    return {
      next: null,
      title: TITLE,
      body: current ? 'Claude in Chrome is on in this chat.' : 'Claude in Chrome is off in this chat.',
    }
  }
  const want = request === 'toggle' ? !current : request === 'on'
  if (want === current) {
    return {
      next: null,
      title: TITLE,
      body: current ? 'Claude in Chrome is already on in this chat.' : 'Claude in Chrome is already off in this chat.',
    }
  }
  return want
    ? {
        next: true,
        title: TITLE,
        body: `Claude in Chrome is on. The browser tools load with your next message. ${NEEDS_EXTENSION}`,
      }
    : { next: false, title: TITLE, body: 'Claude in Chrome is off. The browser tools leave with your next message.' }
}

/** The composer switch: label = the state, title = what pressing does. */
export function chromeFace(on: boolean): SwitchFace {
  return on
    ? {
        label: 'Chrome on',
        title: 'This chat can use your Chrome browser. Press to turn it off from the next message.',
        on: true,
      }
    : {
        label: 'Chrome off',
        title: `Press to let this chat use your Chrome browser from the next message. ${NEEDS_EXTENSION}`,
        on: false,
      }
}

export const CHROME_SWITCH_FAILED = "Claude in Chrome couldn't be changed. Nothing changed in this chat."
