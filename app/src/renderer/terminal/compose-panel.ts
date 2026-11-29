/**
 * THE MANAGE CONTAINERS PANEL — over the terminal area, for the thread on
 * screen: its services and their state, its data with sizes, and Restart,
 * Reset data… and Delete data… (each removal after a confirm that lists what
 * goes and its size). Opened from the Run menu.
 *
 * Thin by design: every sentence comes from `compose-panel-model.ts` (pure,
 * tested), every action is one request main decides (allowed-pattern #14).
 *
 * Cost (allowed-pattern #17): it reads only while it is open AND on screen —
 * on open, after each action, and on a slow interval; never while hidden.
 */
import type { FlowApi } from '../../shared/ipc-contract'
import type { RunThreadData } from '../../shared/run-setup'
import { markModalOverlay } from '../modal-overlay'
import {
  composePanelFace,
  COMPOSE_PANEL_REFRESH_MS,
  COMPOSE_PANEL_STRINGS,
  dataRemoveConfirm,
  shouldRefreshPanel,
  type ComposePanelFace,
} from './compose-panel-model'
import type { RunDotTone } from './run-group-model'

export interface ComposePanelDeps {
  api: FlowApi
  /** The terminal area the panel docks in (positioned). */
  host: HTMLElement
  isOnScreen(): boolean
  /** The panel closed. */
  onClosed(): void
}

const TONE: Record<RunDotTone, string> = {
  ok: 'var(--fl-color-success)',
  busy: 'var(--fl-color-warning)',
  bad: 'var(--fl-color-error)',
  off: 'var(--fl-color-text-secondary)',
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function button(label: string, className: string, title?: string): HTMLButtonElement {
  const node = el('button', className, label)
  node.type = 'button'
  if (title !== undefined) node.title = title
  return node
}

function icon(name: string, size: string): HTMLElement {
  const glyph = document.createElement('fl-icon')
  glyph.setAttribute('name', name)
  glyph.setAttribute('size', size)
  return glyph
}

function dotFor(tone: RunDotTone): HTMLElement {
  const dot = el('span', tone === 'off' ? 'fl-compose-dot off' : 'fl-compose-dot')
  if (tone !== 'off') dot.style.background = TONE[tone]
  return dot
}

/** A small uppercase heading with a hint on the right ("own data", "1.3 GB in all"). */
function sectionHead(text: string, hint: string): HTMLElement {
  const row = el('div', 'fl-compose-heading-row')
  row.append(el('span', 'fl-compose-heading', text), el('span', 'fl-compose-hint', hint))
  return row
}

export class ComposePanel {
  readonly #deps: ComposePanelDeps
  #element: HTMLElement | null = null
  #threadId: string | null = null
  #title: string | null = null
  #data: RunThreadData | null = null
  #face: ComposePanelFace | null = null
  #state: 'loading' | 'ready' | 'none' | 'failed' = 'loading'
  #error: string | null = null
  #busy = false
  #inflight = false
  #lastReadAt: number | null = null
  #seq = 0
  #timer: ReturnType<typeof setInterval> | null = null
  #confirm: { close: () => void } | null = null
  /** The services Flow leaves alone are shown, not just counted. */
  #foldOpen = false
  /** Closes the More menu when it is open. */
  #more: (() => void) | null = null
  /** Open the reset confirm as soon as the first read lands. */
  #resetOnRead = false

  constructor(deps: ComposePanelDeps) {
    injectComposeStyles()
    this.#deps = deps
  }

  get isOpen(): boolean {
    return this.#element !== null
  }

  /** Open for a thread (or show it again); `reset` opens the Reset data confirm once the data is read. */
  open(threadId: string, options: { reset?: boolean } = {}): void {
    if (this.#threadId !== threadId) this.close()
    this.#threadId = threadId
    this.#resetOnRead = options.reset === true
    if (this.#element === null) {
      this.#element = el('div', 'fl-compose')
      this.#element.setAttribute('role', 'dialog')
      this.#element.setAttribute('aria-label', COMPOSE_PANEL_STRINGS.title)
      this.#element.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          this.close()
        }
      })
      this.#deps.host.appendChild(this.#element)
      this.#state = 'loading'
      this.#render()
      void this.#deps.api.threads
        .get({ threadId })
        .then((thread) => {
          if (this.#threadId !== threadId) return
          this.#title = thread?.title ?? null
          this.#render()
        })
        .catch(() => undefined)
      // A slow interval, and only while open and on screen.
      this.#timer = setInterval(() => this.#refresh(false), COMPOSE_PANEL_REFRESH_MS)
    }
    this.#refresh(true)
    this.#element.focus()
  }

  close(): void {
    this.#closeMore()
    this.#confirm?.close()
    if (this.#timer !== null) clearInterval(this.#timer)
    this.#timer = null
    this.#seq += 1
    const had = this.#element !== null
    this.#element?.remove()
    this.#element = null
    this.#threadId = null
    this.#title = null
    this.#data = null
    this.#face = null
    this.#error = null
    this.#lastReadAt = null
    this.#inflight = false
    if (had) this.#deps.onClosed()
  }

  /** The terminal area came back on screen: re-read when the last read is old. */
  shown(): void {
    this.#refresh(false)
  }

  #refresh(force: boolean): void {
    const threadId = this.#threadId
    const run = this.#deps.api.run
    if (threadId === null || run === undefined) return
    const go = shouldRefreshPanel({
      open: this.#element !== null,
      onScreen: this.#deps.isOnScreen() && document.visibilityState !== 'hidden',
      inflight: this.#inflight,
      lastReadAt: this.#lastReadAt,
      now: Date.now(),
      force,
    })
    if (!go) return
    const seq = ++this.#seq
    this.#inflight = true
    run
      .threadData({ threadId })
      .then((data) => {
        if (seq !== this.#seq) return
        this.#lastReadAt = Date.now()
        this.#data = data
        this.#state = data === null ? 'none' : 'ready'
        this.#render()
        if (this.#resetOnRead && this.#face !== null && this.#face.canRemove) {
          this.#resetOnRead = false
          this.#openConfirm('reset')
        }
      })
      .catch(() => {
        if (seq !== this.#seq) return
        this.#state = 'failed'
        this.#render()
      })
      .finally(() => {
        if (seq === this.#seq) this.#inflight = false
      })
  }

  #act(run: () => Promise<{ ok: boolean; detail?: string }>): void {
    if (this.#busy) return
    this.#busy = true
    this.#error = null
    this.#render()
    run()
      .then((answer) => {
        if (!answer.ok) this.#error = answer.detail ?? COMPOSE_PANEL_STRINGS.actionFailed
      })
      .catch(() => {
        this.#error = COMPOSE_PANEL_STRINGS.actionFailed
      })
      .finally(() => {
        this.#busy = false
        this.#render()
        this.#refresh(true)
      })
  }

  #render(): void {
    const root = this.#element
    if (root === null) return
    this.#closeMore()
    root.textContent = ''
    root.tabIndex = -1
    const card = el('section', 'fl-compose-card')
    root.appendChild(card)

    const head = el('div', 'fl-compose-head')
    const titles = el('div', 'fl-compose-titles')
    const data = this.#data
    this.#face = data === null ? null : composePanelFace(this.#title, data)
    const face = this.#face
    titles.appendChild(el('div', 'fl-compose-title', COMPOSE_PANEL_STRINGS.title))
    const subtitle = el('div', 'fl-compose-status')
    if (face !== null) subtitle.textContent = face.subtitle
    else
      subtitle.textContent =
        this.#state === 'loading' ? COMPOSE_PANEL_STRINGS.loading : this.#state === 'none' ? COMPOSE_PANEL_STRINGS.none : COMPOSE_PANEL_STRINGS.failed
    titles.appendChild(subtitle)
    head.appendChild(titles)
    if (face !== null) {
      const pill = el('span', `fl-compose-pill${face.pill.tone === 'ok' ? ' ok' : ''}`, face.pill.label)
      head.appendChild(pill)
    }
    const close = button('', 'fl-compose-close', COMPOSE_PANEL_STRINGS.close)
    close.setAttribute('aria-label', COMPOSE_PANEL_STRINGS.close)
    close.appendChild(icon('close', '12'))
    close.addEventListener('click', () => this.close())
    head.appendChild(close)
    card.appendChild(head)

    if (face === null) return

    // THIS THREAD'S SERVICES: one per line, with its state.
    if (face.services.length > 0) {
      card.appendChild(sectionHead(COMPOSE_PANEL_STRINGS.servicesHeading, COMPOSE_PANEL_STRINGS.servicesHint))
      const list = el('div', 'fl-compose-rows')
      for (const row of face.services) {
        const line = el('div', 'fl-compose-row')
        line.append(dotFor(row.tone), el('span', 'fl-compose-name', row.name), el('span', 'fl-compose-muted', row.state))
        list.appendChild(line)
      }
      card.appendChild(list)
    }

    // DATA: what this thread keeps, with sizes — or a line saying when it is made.
    card.appendChild(sectionHead(COMPOSE_PANEL_STRINGS.dataBoxHeading, face.total ?? (face.volumes.length === 0 ? COMPOSE_PANEL_STRINGS.dataNone : '')))
    const box = el('div', 'fl-compose-data')
    if (face.noData !== null) box.appendChild(el('p', 'fl-compose-note', face.noData))
    for (const row of face.volumes) {
      const line = el('div', 'fl-compose-volume')
      line.append(el('span', 'fl-compose-name', row.label), el('span', 'fl-compose-size', row.size))
      box.appendChild(line)
    }
    if (face.sharedNote !== null) box.appendChild(el('p', 'fl-compose-note', face.sharedNote))
    card.appendChild(box)

    // The services Flow leaves alone: one folded line, opened to their reasons.
    if (face.leftAlone !== null) {
      const fold = button('', 'fl-compose-fold')
      fold.setAttribute('aria-expanded', this.#foldOpen ? 'true' : 'false')
      fold.append(icon(this.#foldOpen ? 'chevron-down' : 'chevron-right', '10'), el('span', 'fl-compose-name', face.leftAlone.summary))
      fold.addEventListener('click', () => {
        this.#foldOpen = !this.#foldOpen
        this.#render()
        this.#element?.querySelector<HTMLElement>('.fl-compose-fold')?.focus()
      })
      card.appendChild(fold)
      if (this.#foldOpen) {
        for (const group of face.leftAlone.groups) {
          const reason = el('p', 'fl-compose-reason')
          reason.append(el('span', 'fl-compose-reason-names', group.services.join(', ')), document.createTextNode(group.reason))
          card.appendChild(reason)
        }
      }
    }

    if (face.problem !== null) card.appendChild(el('p', 'fl-compose-error', face.problem))
    if (this.#error !== null) card.appendChild(el('p', 'fl-compose-error', this.#error))

    // ONE MAIN BUTTON that follows the state, and More for the data.
    const foot = el('div', 'fl-compose-foot')
    const main = button(face.restart.label, 'fl-run-btn primary', face.restart.title)
    main.prepend(icon(face.live ? 'refresh' : 'play', '12'))
    main.disabled = this.#busy
    main.addEventListener('click', () => {
      const threadId = this.#threadId
      const run = this.#deps.api.run
      if (threadId === null || run === undefined) return
      this.#act(() => run.restartThreadDocker({ threadId }))
    })
    foot.append(main, el('span', 'fl-compose-grow'))
    if (face.canRemove) {
      const more = button(COMPOSE_PANEL_STRINGS.more, 'fl-run-btn', COMPOSE_PANEL_STRINGS.moreTitle)
      more.appendChild(icon('chevron-down', '10'))
      more.setAttribute('aria-haspopup', 'menu')
      more.disabled = this.#busy
      more.addEventListener('click', (event) => {
        event.stopPropagation()
        this.#openMore(more)
      })
      foot.appendChild(more)
    }
    card.appendChild(foot)
  }

  /** More: Reset data… and Delete data…, each with what it does. */
  #openMore(anchor: HTMLElement): void {
    this.#closeMore()
    const card = anchor.closest('.fl-compose-card')
    if (!(card instanceof HTMLElement)) return
    const menu = el('div', 'fl-compose-menu')
    menu.setAttribute('role', 'menu')
    const item = (label: string, detail: string, danger: boolean, onPick: () => void): HTMLButtonElement => {
      const node = button('', `fl-compose-menu-item${danger ? ' danger' : ''}`)
      node.setAttribute('role', 'menuitem')
      node.append(el('span', 'fl-compose-menu-label', label), el('span', 'fl-compose-menu-detail', detail))
      node.addEventListener('click', () => {
        this.#closeMore()
        onPick()
      })
      return node
    }
    const items = [
      item(COMPOSE_PANEL_STRINGS.reset, COMPOSE_PANEL_STRINGS.resetDetail, false, () => this.#openConfirm('reset')),
      item(COMPOSE_PANEL_STRINGS.delete, COMPOSE_PANEL_STRINGS.deleteDetail, true, () => this.#openConfirm('delete')),
    ]
    menu.append(...items)
    const cardBox = card.getBoundingClientRect()
    const anchorBox = anchor.getBoundingClientRect()
    menu.style.right = `${cardBox.right - anchorBox.right}px`
    menu.style.bottom = `${cardBox.bottom - anchorBox.top + 4}px`
    card.appendChild(menu)
    const onDown = (event: MouseEvent): void => {
      if (!(event.target instanceof Node) || !menu.contains(event.target)) this.#closeMore()
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        this.#closeMore()
        anchor.focus()
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const at = items.indexOf(document.activeElement as HTMLButtonElement)
        const next = event.key === 'ArrowDown' ? (at + 1) % items.length : (at - 1 + items.length) % items.length
        items[next]?.focus()
      }
    }
    document.addEventListener('mousedown', onDown, true)
    menu.addEventListener('keydown', onKey)
    this.#more = () => {
      document.removeEventListener('mousedown', onDown, true)
      menu.remove()
    }
    items[0]?.focus()
  }

  #closeMore(): void {
    this.#more?.()
    this.#more = null
  }

  /** The confirm before Reset data / Delete data: what goes and its size. Cancel has the keyboard. */
  #openConfirm(kind: 'reset' | 'delete'): void {
    const face = this.#face
    const threadId = this.#threadId
    const run = this.#deps.api.run
    if (face === null || threadId === null || run === undefined) return
    this.#confirm?.close()
    const copy = dataRemoveConfirm(kind, face)
    const overlay = el('div', 'fl-run-ask-overlay')
    markModalOverlay(overlay)
    const box = el('div', 'fl-run-ask fl-compose-confirm')
    box.setAttribute('role', 'alertdialog')
    box.setAttribute('aria-modal', 'true')
    const title = el('div', 'fl-run-ask-title', copy.title)
    title.id = `fl-compose-confirm-${Date.now()}`
    box.setAttribute('aria-labelledby', title.id)
    const body = el('p', 'fl-run-ask-where', copy.body)
    const list = el('div', 'fl-compose-volumes')
    for (const row of copy.volumes) {
      const line = el('div', 'fl-compose-volume')
      line.append(el('span', 'fl-compose-name', row.label), el('span', 'fl-compose-size', row.size))
      list.appendChild(line)
    }
    const note = el('p', 'fl-run-ask-where', copy.note)
    const actions = el('div', 'fl-run-ask-actions')
    const cancel = button(copy.cancel, 'fl-run-btn')
    const go = button(copy.confirm, 'fl-run-btn danger-fill')
    actions.append(cancel, go)
    box.append(title, body, list, note, actions)
    overlay.appendChild(box)
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const close = (): void => {
      overlay.remove()
      document.removeEventListener('keydown', onKey, true)
      if (this.#confirm?.close === close) this.#confirm = null
      previous?.focus?.()
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        close()
      } else if (event.key === 'Tab') {
        event.preventDefault()
        ;(document.activeElement === go ? cancel : go).focus()
      }
    }
    cancel.addEventListener('click', close)
    go.addEventListener('click', () => {
      close()
      // `confirmed: true` is said here, by the press, and nowhere else (forbidden-pattern #15).
      this.#act(() =>
        kind === 'reset'
          ? run.emptyThreadData({ threadId, confirmed: true })
          : this.#deps.api.threads.releaseDataVolumes({ threadId, confirmed: true }),
      )
    })
    overlay.addEventListener('mousedown', (event) => {
      if (event.target === overlay) close()
    })
    document.addEventListener('keydown', onKey, true)
    document.body.appendChild(overlay)
    this.#confirm = { close }
    // A destructive confirm focuses its SAFE answer (#1173).
    cancel.focus()
  }
}

// ─── styles (Flow tokens only) ───────────────────────────────────────────────

let composeStylesInjected = false

function injectComposeStyles(): void {
  if (composeStylesInjected) return
  composeStylesInjected = true
  const style = document.createElement('style')
  style.textContent = `
    .fl-compose {
      position: absolute; inset: 0; z-index: 6; overflow-y: auto; box-sizing: border-box;
      display: flex; justify-content: center; align-items: flex-start; padding: var(--fl-space-lg);
      background: var(--fl-color-bg); color: var(--fl-color-text);
      font-family: var(--fl-font-ui); font-size: var(--fl-text-ui-size);
    }
    .fl-compose:focus { outline: none; }
    .fl-compose-card {
      position: relative; width: min(480px, 100%); box-sizing: border-box; padding: var(--fl-space-md) 0 var(--fl-space-md);
      display: flex; flex-direction: column; gap: 2px;
      background: var(--fl-color-surface); border: var(--fl-border-width) solid var(--fl-color-border);
      border-radius: var(--fl-radius-md);
    }
    .fl-compose-head { display: flex; align-items: flex-start; gap: var(--fl-space-sm); padding: 0 var(--fl-space-md) var(--fl-space-sm); }
    .fl-compose-pill {
      flex: none; margin-top: 1px; padding: 2px 8px; border-radius: 999px; font-size: var(--fl-text-caption-size);
      background: var(--fl-color-surface-raised); color: var(--fl-color-text-secondary); white-space: nowrap;
    }
    .fl-compose-pill.ok { color: var(--fl-color-success); }
    .fl-compose-hint { color: var(--fl-color-text-secondary); font-size: var(--fl-text-caption-size); }
    .fl-compose-rows { display: flex; flex-direction: column; }
    .fl-compose-row { display: flex; align-items: center; gap: var(--fl-space-sm); min-height: 32px; padding: 0 var(--fl-space-md); }
    .fl-compose-dot.off { background: transparent; border: 1.5px solid var(--fl-color-text-secondary); box-sizing: border-box; }
    .fl-compose-data {
      display: flex; flex-direction: column; gap: 2px; margin: 4px var(--fl-space-md) 0; padding: var(--fl-space-sm) var(--fl-space-md);
      border: var(--fl-border-width) solid var(--fl-color-border); border-radius: var(--fl-radius-md);
    }
    .fl-compose-fold {
      display: flex; align-items: center; gap: var(--fl-space-sm); margin-top: var(--fl-space-md); padding: var(--fl-space-sm) var(--fl-space-md);
      border: none; border-top: var(--fl-border-width) solid var(--fl-color-border); background: transparent; cursor: pointer; text-align: left;
      font: inherit; font-size: var(--fl-text-caption-size); color: var(--fl-color-text-secondary);
    }
    .fl-compose-fold:hover, .fl-compose-fold:focus-visible { color: var(--fl-color-text); outline: none; }
    .fl-compose-reason { margin: 0; padding: 2px var(--fl-space-md) var(--fl-space-sm) 34px; font-size: var(--fl-text-caption-size); line-height: 1.55; color: var(--fl-color-text-secondary); }
    .fl-compose-reason-names { display: block; color: var(--fl-color-text); }
    .fl-compose-menu {
      position: absolute; z-index: 2; width: 220px; padding: 4px; display: flex; flex-direction: column; gap: 1px;
      background: var(--fl-color-surface-raised); border: var(--fl-border-width) solid var(--fl-color-border); border-radius: var(--fl-radius-md);
      box-shadow: var(--fl-shadow-md, 0 8px 24px rgba(0, 0, 0, 0.35));
    }
    .fl-compose-menu-item {
      display: flex; flex-direction: column; align-items: flex-start; gap: 1px; padding: 6px 10px; border: none; border-radius: var(--fl-radius-sm);
      background: transparent; color: var(--fl-color-text); font: inherit; text-align: left; cursor: pointer;
    }
    .fl-compose-menu-item:hover, .fl-compose-menu-item:focus-visible { background: var(--fl-color-surface-selected); outline: none; }
    .fl-compose-menu-item.danger .fl-compose-menu-label { color: var(--fl-color-error); }
    .fl-compose-menu-detail { font-size: var(--fl-text-caption-size); color: var(--fl-color-text-secondary); }
    .fl-compose-titles { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
    .fl-compose-title { font-weight: var(--fl-text-ui-weight-medium); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .fl-compose-status { display: inline-flex; align-items: center; gap: var(--fl-space-xs); color: var(--fl-color-text-secondary); font-size: var(--fl-text-caption-size); }
    .fl-compose-close {
      flex: none; display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; padding: 0;
      border: none; border-radius: var(--fl-radius-sm); background: transparent; color: var(--fl-color-text-secondary); cursor: pointer;
    }
    .fl-compose-close:hover, .fl-compose-close:focus-visible { background: var(--fl-color-surface-raised); color: var(--fl-color-text); outline: none; }
    .fl-compose-block {
      display: flex; flex-direction: column; gap: var(--fl-space-sm); padding: var(--fl-space-md);
      background: var(--fl-color-bg); border: var(--fl-border-width) solid var(--fl-color-border); border-radius: var(--fl-radius-md);
    }
    .fl-compose-heading {
      color: var(--fl-color-text-secondary); font-size: var(--fl-text-caption-size); font-weight: var(--fl-text-ui-weight-medium);
      text-transform: uppercase; letter-spacing: 0.04em;
    }
    .fl-compose-heading-row { display: flex; align-items: baseline; justify-content: space-between; gap: var(--fl-space-sm); padding: var(--fl-space-sm) var(--fl-space-md) 4px; }
    .fl-compose-services { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: var(--fl-space-xs) var(--fl-space-md); }
    .fl-compose-service { display: flex; align-items: center; gap: var(--fl-space-sm); min-width: 0; }
    .fl-compose-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }
    .fl-compose-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .fl-compose-muted { flex: none; color: var(--fl-color-text-secondary); font-size: var(--fl-text-caption-size); }
    .fl-compose-volumes { display: flex; flex-direction: column; gap: 2px; }
    .fl-compose-volume { display: flex; align-items: center; gap: var(--fl-space-sm); padding: 4px 0; }
    .fl-compose-size { flex: none; color: var(--fl-color-text-secondary); font-variant-numeric: tabular-nums; }
    .fl-compose-note { margin: 0; color: var(--fl-color-text-secondary); font-size: var(--fl-text-caption-size); line-height: 1.5; }
    .fl-compose-error { margin: 0; color: var(--fl-color-error); font-size: var(--fl-text-caption-size); line-height: 1.5; }
    .fl-compose-foot { display: flex; align-items: center; gap: var(--fl-space-sm); flex-wrap: wrap; padding: var(--fl-space-md) var(--fl-space-md) 0; }
    .fl-compose-card > .fl-compose-error { padding: 4px var(--fl-space-md) 0; }
    .fl-compose-grow { flex: 1; }
    .fl-run-btn.danger { color: var(--fl-color-error); }
    .fl-run-btn.danger-fill { background: var(--fl-color-error); border-color: var(--fl-color-error); color: var(--fl-color-on-accent); font-weight: var(--fl-text-ui-weight-medium); }
    .fl-compose-confirm .fl-compose-volumes {
      padding: var(--fl-space-xs) var(--fl-space-sm); border-radius: var(--fl-radius-sm);
      background: var(--fl-color-bg); border: var(--fl-border-width) solid var(--fl-color-border);
    }
  `
  document.head.appendChild(style)
}
