/**
 * "Docker for development" — a project's Docker dev setup on its settings
 * page: the changes Flow layers on the project's Compose file in every
 * conversation. Edited here, drafted by the agent on a press, checked by
 * Docker, saved by the person. Decisions live in dev-setup-model.ts.
 *
 * The section keeps its own element and state, so the settings page can redraw
 * its fields without losing what is being typed here.
 */
import type { RunDevSetupProposal } from '../../shared/run-setup'
import { CHECKOUT_TOKEN, DEV_SETUP_STRINGS as S, devSetupPrompt, insertAt, waitingFor, type WaitingDraft } from './dev-setup-model'

// ─── drafts, kept while the settings page is closed ─────────────────────────

class DevSetupDrafts {
  #started = false
  #activeThread: string | null = null
  #waiting: WaitingDraft[] = []
  readonly #drafts = new Map<string, string>()
  readonly #listeners = new Set<(rootPath: string) => void>()

  start(): void {
    if (this.#started) return
    this.#started = true
    document.addEventListener('flow:active-thread', (event) => {
      const detail = (event as CustomEvent<{ threadId?: string | null } | null>).detail
      if (detail !== null && detail !== undefined) this.#activeThread = detail.threadId ?? null
    })
    window.flow.run?.onDevSetupProposal?.((proposal: RunDevSetupProposal) => this.#receive(proposal))
  }

  get activeThread(): string | null {
    return this.#activeThread
  }

  wait(entry: WaitingDraft): void {
    this.#waiting = [...this.#waiting.filter((other) => other.rootPath !== entry.rootPath), entry]
  }

  isWaiting(rootPath: string): boolean {
    return this.#waiting.some((entry) => entry.rootPath === rootPath)
  }

  /** The draft delivered for a project, taken once. */
  take(rootPath: string): string | null {
    const text = this.#drafts.get(rootPath) ?? null
    this.#drafts.delete(rootPath)
    return text
  }

  onDraft(listener: (rootPath: string) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #receive(proposal: RunDevSetupProposal): void {
    const entry = waitingFor(this.#waiting, proposal)
    if (entry === null) return
    this.#waiting = this.#waiting.filter((other) => other !== entry)
    this.#drafts.set(entry.rootPath, proposal.text)
    for (const listener of this.#listeners) listener(entry.rootPath)
  }
}

export const devSetupDrafts = new DevSetupDrafts()

// ─── the section ─────────────────────────────────────────────────────────────

type Tone = 'plain' | 'good' | 'bad'

export class DevSetupSection {
  readonly element: HTMLElement
  readonly #rootPath: string
  readonly #name: string
  #saved = ''
  #area: HTMLTextAreaElement | null = null
  #note: HTMLElement | null = null
  #draftButton: HTMLButtonElement | null = null
  #saveButton: HTMLButtonElement | null = null
  #checkButton: HTMLButtonElement | null = null
  #off: (() => void) | null = null

  constructor(rootPath: string, name: string) {
    injectStyles()
    devSetupDrafts.start()
    this.#rootPath = rootPath
    this.#name = name
    this.element = document.createElement('div')
    this.element.className = 'fl-settings-section fl-dev-setup'
    this.element.dataset['flowSettings'] = 'docker-dev-setup'
    this.element.hidden = true
    void this.#load()
  }

  dispose(): void {
    this.#off?.()
    this.#off = null
  }

  async #load(): Promise<void> {
    const answer = await window.flow.run?.devSetup({ rootPath: this.#rootPath }).catch(() => null)
    if (answer === null || answer === undefined || !answer.available) return
    this.#saved = answer.text
    this.#draw(answer.text)
    this.element.hidden = false
    const delivered = devSetupDrafts.take(this.#rootPath)
    if (delivered !== null) this.#useDraft(delivered)
    this.#off = devSetupDrafts.onDraft((rootPath) => {
      if (rootPath !== this.#rootPath) return
      const text = devSetupDrafts.take(rootPath)
      if (text !== null) this.#useDraft(text)
    })
  }

  #draw(text: string): void {
    this.element.textContent = ''
    const heading = document.createElement('div')
    heading.className = 'fl-settings-heading'
    heading.textContent = S.heading
    const hint = document.createElement('div')
    hint.className = 'fl-fs-help'
    hint.textContent = S.hint
    const area = document.createElement('textarea')
    area.className = 'fl-settings-input fl-dev-setup-text'
    area.spellcheck = false
    area.rows = 12
    area.value = text
    area.setAttribute('aria-label', S.heading)
    area.addEventListener('input', () => this.#refresh())
    const note = document.createElement('div')
    note.className = 'fl-dev-setup-note'
    note.setAttribute('role', 'status')
    const row = document.createElement('div')
    row.className = 'fl-dev-setup-row'
    const draft = this.#button(S.draft, S.draftTitle, () => this.#askDraft())
    const insert = this.#button(S.insertFolder, S.insertFolderTitle, () => this.#insertFolder())
    const check = this.#button(S.check, S.checkTitle, () => void this.#check())
    const spacer = document.createElement('span')
    spacer.className = 'fl-dev-setup-spacer'
    const save = this.#button(S.save, S.save, () => void this.#save())
    save.classList.add('fl-dev-setup-save')
    row.append(draft, insert, check, spacer, save)
    this.element.append(heading, hint, area, note, row)
    this.#area = area
    this.#note = note
    this.#draftButton = draft
    this.#checkButton = check
    this.#saveButton = save
    this.#refresh()
  }

  #button(label: string, title: string, onClick: () => void): HTMLButtonElement {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'fl-settings-btn'
    button.textContent = label
    button.title = title
    button.addEventListener('click', onClick)
    return button
  }

  #refresh(): void {
    const text = this.#area?.value ?? ''
    if (this.#saveButton !== null) this.#saveButton.disabled = text === this.#saved
    if (this.#draftButton !== null) {
      const waiting = devSetupDrafts.isWaiting(this.#rootPath)
      const thread = devSetupDrafts.activeThread
      this.#draftButton.disabled = waiting || thread === null
      this.#draftButton.textContent = waiting ? S.drafting : S.draft
      this.#draftButton.title = thread === null ? S.draftNoThread : S.draftTitle
    }
  }

  #say(text: string, tone: Tone = 'plain'): void {
    if (this.#note === null) return
    this.#note.textContent = text
    this.#note.dataset['tone'] = tone
  }

  #useDraft(text: string): void {
    if (this.#area === null) return
    this.#area.value = text
    this.#say(S.draftArrived)
    this.#refresh()
  }

  #askDraft(): void {
    const threadId = devSetupDrafts.activeThread
    if (threadId === null) return
    devSetupDrafts.wait({ rootPath: this.#rootPath, name: this.#name, threadId })
    const text = devSetupPrompt(this.#name, this.#area?.value ?? '')
    document.dispatchEvent(new CustomEvent('flow:send-prompt', { detail: { threadId, text } }))
    this.#refresh()
  }

  #insertFolder(): void {
    const area = this.#area
    if (area === null) return
    const next = insertAt(area.value, area.selectionStart, area.selectionEnd, CHECKOUT_TOKEN)
    area.value = next.text
    area.focus()
    area.setSelectionRange(next.cursor, next.cursor)
    this.#refresh()
  }

  async #check(): Promise<void> {
    const button = this.#checkButton
    if (button === null || this.#area === null) return
    button.disabled = true
    button.textContent = S.checking
    const answer = await window.flow.run?.checkDevSetup({ rootPath: this.#rootPath, text: this.#area.value }).catch(() => null)
    button.disabled = false
    button.textContent = S.check
    if (answer === null || answer === undefined) this.#say("Docker didn't answer.", 'bad')
    else this.#say(answer.sentence, answer.ok ? 'good' : 'bad')
  }

  async #save(): Promise<void> {
    if (this.#area === null) return
    const text = this.#area.value
    const answer = await window.flow.run?.saveDevSetup({ rootPath: this.#rootPath, text }).catch(() => null)
    if (answer === null || answer === undefined || !answer.ok) {
      this.#say(answer?.detail ?? "Flow couldn't save it.", 'bad')
      return
    }
    this.#saved = text
    this.#say(text.trim() === '' ? S.removed : S.saved, 'good')
    this.#refresh()
  }
}

let styled = false
function injectStyles(): void {
  if (styled) return
  styled = true
  const style = document.createElement('style')
  style.textContent = `
    .fl-dev-setup .fl-fs-help { margin-bottom: 8px; }
    .fl-dev-setup-text { width: 100%; box-sizing: border-box; min-height: 180px; resize: vertical;
      font-family: var(--fl-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 12px; line-height: 1.5; tab-size: 2; }
    .fl-dev-setup-note { min-height: 18px; margin: 6px 0; font-size: var(--fl-text-caption-size); color: var(--fl-color-text-secondary); }
    .fl-dev-setup-note[data-tone='good'] { color: var(--fl-color-success, var(--fl-color-text-secondary)); }
    .fl-dev-setup-note[data-tone='bad'] { color: var(--fl-color-error); }
    .fl-dev-setup-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
    .fl-dev-setup-spacer { flex: 1; }
  `
  document.head.appendChild(style)
}
