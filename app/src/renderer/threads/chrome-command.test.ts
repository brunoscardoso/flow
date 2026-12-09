import {
  CHROME_COMMAND,
  chromeCommandAnswer,
  chromeFace,
  CHROME_SWITCH_FAILED,
  parseChromeCommand,
  withChromeCommand,
} from './chrome-command'

describe('parseChromeCommand', () => {
  it('reads /chrome and its three words', () => {
    expect(parseChromeCommand('/chrome')).toBe('toggle')
    expect(parseChromeCommand('  /chrome  ')).toBe('toggle')
    expect(parseChromeCommand('/chrome on')).toBe('on')
    expect(parseChromeCommand('/chrome OFF')).toBe('off')
    expect(parseChromeCommand('/chrome status')).toBe('status')
  })

  it('leaves every other message to the agent', () => {
    expect(parseChromeCommand('/chrome please open the PE')).toBeNull()
    expect(parseChromeCommand('/chromebook')).toBeNull()
    expect(parseChromeCommand('use /chrome')).toBeNull()
    expect(parseChromeCommand('/discovery-plan')).toBeNull()
  })
})

describe('withChromeCommand', () => {
  const plan = { name: 'create-plan', description: 'Plan' }

  it('adds /chrome to a Claude chat\'s list', () => {
    expect(withChromeCommand([plan], 'claude')).toEqual([plan, CHROME_COMMAND])
  })

  it('offers nothing new to Copilot, Codex, or a runtime not known yet', () => {
    expect(withChromeCommand([plan], 'copilot')).toEqual([plan])
    expect(withChromeCommand([plan], 'codex')).toEqual([plan])
    expect(withChromeCommand([plan], null)).toEqual([plan])
  })

  it('never lists it twice', () => {
    expect(withChromeCommand([plan, CHROME_COMMAND], 'claude')).toEqual([plan, CHROME_COMMAND])
  })
})

describe('chromeCommandAnswer', () => {
  it('turns it on, then off, in a Claude chat', () => {
    const on = chromeCommandAnswer({ provider: 'claude', current: false, request: 'toggle' })
    expect(on.next).toBe(true)
    expect(on.body).toContain('next message')
    const off = chromeCommandAnswer({ provider: 'claude', current: true, request: 'toggle' })
    expect(off.next).toBe(false)
  })

  it('changes nothing when asked for the state it already has, or for the status', () => {
    expect(chromeCommandAnswer({ provider: 'claude', current: true, request: 'on' }).next).toBeNull()
    expect(chromeCommandAnswer({ provider: 'claude', current: false, request: 'off' }).next).toBeNull()
    const status = chromeCommandAnswer({ provider: 'claude', current: true, request: 'status' })
    expect(status).toMatchObject({ next: null, body: 'Claude in Chrome is on in this chat.' })
  })

  it('refuses in a Copilot or Codex chat, naming the runtime', () => {
    // The positive first (#28): the same request in a Claude chat does change it.
    expect(chromeCommandAnswer({ provider: 'claude', current: false, request: 'on' }).next).toBe(true)
    const copilot = chromeCommandAnswer({ provider: 'copilot', current: false, request: 'on' })
    expect(copilot.next).toBeNull()
    expect(copilot.body).toContain('GitHub Copilot')
    expect(chromeCommandAnswer({ provider: 'codex', current: false, request: 'on' }).body).toContain('Codex')
  })

  it('refuses while the runtime is still unknown rather than guessing', () => {
    expect(chromeCommandAnswer({ provider: null, current: false, request: 'on' }).next).toBeNull()
  })
})

describe('the words a person reads', () => {
  it('name no command, path or config key (forbidden-pattern #12)', () => {
    const sentences = [
      CHROME_SWITCH_FAILED,
      chromeFace(true).title,
      chromeFace(false).title,
      chromeFace(true).label,
      chromeFace(false).label,
      ...(['toggle', 'on', 'off', 'status'] as const).flatMap((request) =>
        [true, false].flatMap((current) =>
          ['claude', 'copilot', null].map(
            (provider) => chromeCommandAnswer({ provider, current, request }).body,
          ),
        ),
      ),
    ]
    for (const sentence of sentences) {
      expect(sentence).not.toMatch(/`|--|\/chrome|\.json|claude-in-chrome/)
    }
  })
})
