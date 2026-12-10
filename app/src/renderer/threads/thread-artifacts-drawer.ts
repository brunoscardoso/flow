/**
 * The thread-artifacts drawer: one docked column on the right edge of the
 * editor side that lists every Flow document the ACTIVE conversation's agent
 * wrote — its discovery, artifact page, plan, UI drafts, reviews and notes —
 * so a person finds them without scrolling the chat.
 *
 * A THIN VIEW. Grouping, ordering, version folding and every label come from
 * `buildThreadArtifactsView` (thread-artifacts-model.ts); this file owns the
 * DOM, the read lifecycle and where a row opens. Which documents belong to a
 * thread is decided in main (the observer's marker rows, #1717) — the drawer
 * never guesses from the transcript.
 *
 * PAYS ONLY WHILE OPEN (allowed-pattern #17). A closed drawer holds no
 * subscription and makes no read; opening reads once for the active thread and
 * subscribes to `threads:artifactsChanged`, closing unsubscribes. A change for
 * another thread is ignored, and a slow read for a thread the person has
 * already left never paints over the one they are looking at.
 *
 * It does not own the toolbar button. It announces its visibility
 * (`THREAD_ARTIFACTS_VISIBILITY_EVENT`) and the button paints from that, the
 * same contract the Terminal toggle keeps with the shell (#1401) — and the
 * shell persists the same announcement with the layout.
 */
import type { ThreadArtifact, ThreadArtifactsChangedEvent, ThreadArtifactsResult, Unsubscribe } from '../../shared/ipc-contract'
import { THREAD_ARTIFACTS_SET_OPEN_EVENT, THREAD_ARTIFACTS_VISIBILITY_EVENT } from '../layout-state'
import {
  openTargetFor,
  type ThreadArtifactOpenTarget,
  buildThreadArtifactsView,
  type ThreadArtifactRow,
  type ThreadArtifactsView,
} from './thread-artifacts-model'

// Where a row opens is decided in the pure model; re-exported for callers of the view.
export { openTargetFor, type ThreadArtifactOpenTarget }

/** Pressed by the toolbar button: open the drawer if closed, else close it. */
export const THREAD_ARTIFACTS_TOGGLE_EVENT = 'flow:toggle-thread-artifacts'
// Announced on every open/close (`{ visible }`), and sent by the shell when a
// stored layout is applied (`{ open }`). Defined with the layout they persist.
export { THREAD_ARTIFACTS_SET_OPEN_EVENT, THREAD_ARTIFACTS_VISIBILITY_EVENT }

const READ_FAILED_TEXT = 'The documents could not be read.'
const LOADING_TEXT = 'Loading…'
const NO_THREAD_TEXT = 'Open a conversation to see the documents it created.'

/** The one sentence each non-list state shows. */
const STATE_TEXT: Record<'no-thread' | 'loading' | 'error', string> = {
  'no-thread': NO_THREAD_TEXT,
  loading: LOADING_TEXT,
  error: READ_FAILED_TEXT,
}

function dispatchOpen(target: ThreadArtifactOpenTarget): void {
  if (target.kind === 'file') {
    document.dispatchEvent(
      new CustomEvent('flow:open-file-path', {
        detail: { path: target.path, rootPath: target.rootPath, preview: target.preview },
      }),
    )
    return
  }
  if (target.kind === 'feature-view') {
    document.dispatchEvent(
      new CustomEvent('flow:open-feature-view', {
        detail: { rootPath: target.rootPath, path: target.path, slug: target.slug, title: target.title },
      }),
    )
    return
  }
  document.dispatchEvent(new CustomEvent('flow:open-browser', { detail: { url: target.url } }))
}

/** The two thread-artifact calls the drawer makes; injectable for tests. */
export interface ThreadArtifactsDrawerApi {
  artifacts(request: { threadId: string }): Promise<ThreadArtifactsResult>
  onArtifactsChanged(listener: (event: ThreadArtifactsChangedEvent) => void): Unsubscribe
}

export interface ThreadArtifactsDrawerOptions {
  /** Defaults to `window.flow.threads`. */
  api?: ThreadArtifactsDrawerApi
  /** Defaults to `Date.now`; the model is deterministic in it. */
  now?: () => number
}

export interface ThreadArtifactsDrawer {
  isOpen(): boolean
  setOpen(open: boolean): void
  toggle(): void
  dispose(): void
}

type BodyState =
  | { kind: 'no-thread' }
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'view'; view: ThreadArtifactsView }

let stylesInjected = false

function injectDrawerStyles(): void {
  if (stylesInjected) return
  stylesInjected = true
  const style = document.createElement('style')
  style.textContent = `
    .fl-tad {
      flex: none;
      width: 260px;
      min-width: 220px;
      display: flex;
      flex-direction: column;
      min-height: 0;
      border-left: var(--fl-border-width) solid var(--fl-color-border);
      background: var(--fl-color-surface);
      font-family: var(--fl-font-ui);
      font-size: var(--fl-text-ui-size);
      color: var(--fl-color-text);
    }
    .fl-tad[hidden] { display: none; }
    .fl-tad-header {
      display: flex;
      align-items: center;
      gap: var(--fl-space-xs);
      min-height: 32px;
      padding: 0 var(--fl-space-xs) 0 var(--fl-space-md);
      border-bottom: var(--fl-border-width) solid var(--fl-color-separator);
    }
    .fl-tad-title {
      flex: 1;
      min-width: 0;
      font-weight: var(--fl-text-ui-weight-medium);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .fl-tad-icon-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 24px;
      height: 24px;
      padding: 0;
      border: none;
      border-radius: var(--fl-radius-sm);
      background: transparent;
      color: var(--fl-color-text-secondary);
      cursor: pointer;
    }
    .fl-tad-icon-btn:hover { background: var(--fl-color-surface-raised); color: var(--fl-color-text); }
    .fl-tad-body {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      padding: var(--fl-space-xs) 0;
    }
    .fl-tad-message {
      padding: var(--fl-space-md);
      color: var(--fl-color-text-secondary);
      line-height: var(--fl-line-height);
    }
    .fl-tad-group-head {
      display: flex;
      align-items: center;
      gap: var(--fl-space-xs);
      width: 100%;
      padding: var(--fl-space-xs) var(--fl-space-sm);
      border: none;
      background: transparent;
      color: var(--fl-color-text-secondary);
      font: inherit;
      font-size: var(--fl-text-caption-size);
      text-align: left;
      cursor: pointer;
    }
    .fl-tad-group-head:hover { color: var(--fl-color-text); }
    .fl-tad-group-count { margin-left: auto; }
    .fl-tad-row { display: flex; flex-direction: column; }
    .fl-tad-row-line { display: flex; align-items: center; }
    .fl-tad-open {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 1px;
      min-height: var(--fl-list-row-height);
      justify-content: center;
      padding: 2px var(--fl-space-sm) 2px calc(var(--fl-space-sm) + 18px);
      border: none;
      border-radius: var(--fl-radius-row);
      background: transparent;
      color: var(--fl-color-text);
      font: inherit;
      text-align: left;
      cursor: pointer;
    }
    .fl-tad-open:hover { background: var(--fl-color-surface-raised); }
    .fl-tad-open:focus-visible,
    .fl-tad-icon-btn:focus-visible,
    .fl-tad-group-head:focus-visible,
    .fl-tad-older-toggle:focus-visible {
      outline: 2px solid var(--fl-color-focus-ring);
      outline-offset: -2px;
    }
    .fl-tad-open-main { display: flex; align-items: baseline; gap: var(--fl-space-sm); min-width: 0; }
    .fl-tad-name {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .fl-tad-time,
    .fl-tad-project {
      flex: none;
      color: var(--fl-color-text-secondary);
      font-size: var(--fl-text-caption-size);
    }
    .fl-tad-project { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .fl-tad-older-toggle {
      flex: none;
      display: inline-flex;
      align-items: center;
      gap: 2px;
      margin-right: var(--fl-space-xs);
      padding: 0 4px;
      height: 20px;
      border: none;
      border-radius: var(--fl-radius-sm);
      background: transparent;
      color: var(--fl-color-text-secondary);
      font: inherit;
      font-size: var(--fl-text-caption-size);
      cursor: pointer;
    }
    .fl-tad-older-toggle:hover { background: var(--fl-color-surface-raised); color: var(--fl-color-text); }
    .fl-tad-older .fl-tad-open { padding-left: calc(var(--fl-space-sm) + 30px); }
  `
  document.head.appendChild(style)
}

function iconButton(icon: string, label: string): HTMLButtonElement {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'fl-tad-icon-btn'
  button.title = label
  button.setAttribute('aria-label', label)
  const glyph = document.createElement('fl-icon')
  glyph.setAttribute('name', icon)
  glyph.setAttribute('size', '14')
  button.appendChild(glyph)
  return button
}

function chevron(expanded: boolean): HTMLElement {
  const glyph = document.createElement('fl-icon')
  glyph.setAttribute('name', expanded ? 'chevron-down' : 'chevron-right')
  glyph.setAttribute('size', '12')
  return glyph
}

/**
 * Mount the drawer into `host` (a column beside the editor body). It starts
 * closed; the shell opens it when the restored layout says it was open.
 */
export function mountThreadArtifactsDrawer(
  host: HTMLElement,
  options: ThreadArtifactsDrawerOptions = {},
): ThreadArtifactsDrawer {
  injectDrawerStyles()
  const api: ThreadArtifactsDrawerApi = options.api ?? window.flow.threads
  const now = options.now ?? Date.now

  let open = false
  let activeThreadId: string | null = null
  let unsubscribe: Unsubscribe | null = null
  // Every read takes a ticket; only the newest ticket may paint, so a slow
  // answer for a thread already left cannot overwrite the current one.
  let readTicket = 0
  let readScheduled = false
  let state: BodyState = { kind: 'no-thread' }
  let returnFocus: HTMLElement | null = null
  // View-only memory: which groups are folded and which rows show older
  // versions. Kept across re-reads so a refresh does not undo a click.
  const collapsedKinds = new Set<string>()
  const expandedRows = new Set<string>()

  host.classList.add('fl-tad')
  host.hidden = true
  host.setAttribute('role', 'complementary')
  host.setAttribute('aria-label', 'Documents this conversation created')

  const header = document.createElement('div')
  header.className = 'fl-tad-header'
  const title = document.createElement('div')
  title.className = 'fl-tad-title'
  title.textContent = 'Artifacts'
  const closeButton = iconButton('close', 'Close')
  closeButton.addEventListener('click', () => close(true))
  header.append(title, closeButton)
  const body = document.createElement('div')
  body.className = 'fl-tad-body'
  host.replaceChildren(header, body)

  function announce(): void {
    document.dispatchEvent(
      new CustomEvent(THREAD_ARTIFACTS_VISIBILITY_EVENT, { detail: { visible: open } }),
    )
  }

  /**
   * Coalesce reads into one per task: a thread switch and an open can arrive
   * in the same dispatch (the shell restores a layout while the thread signal
   * is still being delivered), and only the final thread is worth reading.
   */
  function scheduleRead(): void {
    if (readScheduled) return
    readScheduled = true
    queueMicrotask(() => {
      readScheduled = false
      void read()
    })
  }

  async function read(): Promise<void> {
    if (!open) return
    const threadId = activeThreadId
    const ticket = ++readTicket
    if (threadId === null) {
      state = { kind: 'no-thread' }
      render()
      return
    }
    // Keep what is on screen while re-reading the same thread; a different
    // thread's list must not stay up as if it were this one's.
    if (state.kind !== 'view') {
      state = { kind: 'loading' }
      render()
    }
    try {
      const result = await api.artifacts({ threadId })
      if (ticket !== readTicket || !open) return
      state = { kind: 'view', view: buildThreadArtifactsView(result.artifacts, now()) }
    } catch (error) {
      if (ticket !== readTicket || !open) return
      console.error('flow: failed to read the thread artifacts', { threadId, error })
      state = { kind: 'error' }
    }
    render()
  }

  function render(): void {
    const focusedKey = (document.activeElement as HTMLElement | null)?.dataset?.tadFocusKey ?? null
    body.replaceChildren()
    if (state.kind !== 'view') {
      title.textContent = 'Artifacts'
      const message = document.createElement('div')
      message.className = 'fl-tad-message'
      message.textContent = STATE_TEXT[state.kind]
      body.appendChild(message)
      return
    }
    const { view } = state
    title.textContent = view.headerLabel
    if (view.empty) {
      const message = document.createElement('div')
      message.className = 'fl-tad-message'
      message.textContent = view.emptyText
      body.appendChild(message)
      return
    }
    for (const group of view.groups) {
      const section = document.createElement('section')
      const collapsed = collapsedKinds.has(group.kind)
      const head = document.createElement('button')
      head.type = 'button'
      head.className = 'fl-tad-group-head'
      head.dataset.tadFocusKey = `group:${group.kind}`
      head.setAttribute('aria-expanded', String(!collapsed))
      const label = document.createElement('span')
      label.textContent = group.label
      const count = document.createElement('span')
      count.className = 'fl-tad-group-count'
      count.textContent = String(group.rows.length)
      head.append(chevron(!collapsed), label, count)
      head.addEventListener('click', () => {
        if (collapsedKinds.has(group.kind)) collapsedKinds.delete(group.kind)
        else collapsedKinds.add(group.kind)
        render()
      })
      section.appendChild(head)
      if (!collapsed) {
        for (const row of group.rows) section.appendChild(renderRow(row))
      }
      body.appendChild(section)
    }
    // A re-read rebuilds the list; the person's place in it must survive.
    if (focusedKey !== null) {
      const again = body.querySelector<HTMLElement>(`[data-tad-focus-key="${CSS.escape(focusedKey)}"]`)
      again?.focus()
    }
  }

  function openButton(
    focusKey: string,
    artifact: ThreadArtifact,
    name: string,
    time: string,
    project: string | null,
  ): HTMLButtonElement {
    // A <button>: focusable, and Enter/Space press it without extra wiring.
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'fl-tad-open'
    button.title = 'Open'
    button.dataset.tadFocusKey = focusKey
    const main = document.createElement('span')
    main.className = 'fl-tad-open-main'
    const nameEl = document.createElement('span')
    nameEl.className = 'fl-tad-name'
    nameEl.textContent = name
    const timeEl = document.createElement('span')
    timeEl.className = 'fl-tad-time'
    timeEl.textContent = time
    main.append(nameEl, timeEl)
    button.appendChild(main)
    if (project !== null) {
      const projectEl = document.createElement('span')
      projectEl.className = 'fl-tad-project'
      projectEl.textContent = project
      button.appendChild(projectEl)
    }
    button.addEventListener('click', () => dispatchOpen(openTargetFor(artifact)))
    return button
  }

  function renderRow(row: ThreadArtifactRow): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = 'fl-tad-row'
    const line = document.createElement('div')
    line.className = 'fl-tad-row-line'
    line.appendChild(openButton(`row:${row.key}`, row.artifact, row.title, row.timeLabel, row.projectLabel))
    wrap.appendChild(line)
    if (row.olderVersions.length === 0) return wrap

    const expanded = expandedRows.has(row.key)
    const toggle = document.createElement('button')
    toggle.type = 'button'
    toggle.className = 'fl-tad-older-toggle'
    toggle.dataset.tadFocusKey = `older:${row.key}`
    toggle.setAttribute('aria-expanded', String(expanded))
    toggle.title = expanded ? 'Hide older versions' : 'Show older versions'
    const text = document.createElement('span')
    text.textContent =
      row.olderVersions.length === 1 ? row.olderVersions[0].versionLabel : `${row.olderVersions.length} older`
    toggle.append(chevron(expanded), text)
    toggle.addEventListener('click', () => {
      if (expandedRows.has(row.key)) expandedRows.delete(row.key)
      else expandedRows.add(row.key)
      render()
    })
    line.appendChild(toggle)

    if (expanded) {
      const older = document.createElement('div')
      older.className = 'fl-tad-older'
      for (const version of row.olderVersions) {
        older.appendChild(
          openButton(`row:${version.key}`, version.artifact, version.versionLabel, version.timeLabel, null),
        )
      }
      wrap.appendChild(older)
    }
    return wrap
  }

  function show(): void {
    if (open) return
    open = true
    host.hidden = false
    const focused = document.activeElement
    returnFocus = focused instanceof HTMLElement && !host.contains(focused) ? focused : null
    // Subscribe only while open; a change for another thread draws nothing here.
    unsubscribe = api.onArtifactsChanged((event) => {
      if (event.threadId === activeThreadId) scheduleRead()
    })
    // The list on screen may belong to whatever thread was active when the
    // drawer last closed — start from a loading state, never a stale list.
    state = { kind: 'loading' }
    render()
    scheduleRead()
    announce()
  }

  function close(restoreFocus: boolean): void {
    if (!open) return
    open = false
    host.hidden = true
    unsubscribe?.()
    unsubscribe = null
    // Any read still in flight is now stale.
    readTicket += 1
    if (restoreFocus && returnFocus?.isConnected === true) returnFocus.focus()
    returnFocus = null
    announce()
  }

  const onActiveThread = (event: Event): void => {
    const detail = (event as CustomEvent<{ threadId?: string | null }>).detail
    const next = detail?.threadId ?? null
    if (next === activeThreadId) return
    activeThreadId = next
    if (!open) return
    state = { kind: 'loading' }
    render()
    scheduleRead()
  }
  const onToggle = (): void => {
    if (open) close(false)
    else show()
  }
  const onSetOpen = (event: Event): void => {
    const wanted = (event as CustomEvent<{ open?: boolean }>).detail?.open === true
    if (wanted) show()
    else close(false)
  }
  // Escape closes only from inside the drawer, and only when nothing nearer
  // (a focused control's own handling) has already claimed the key.
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || event.defaultPrevented) return
    event.preventDefault()
    event.stopPropagation()
    close(true)
  }

  document.addEventListener('flow:active-thread', onActiveThread)
  document.addEventListener(THREAD_ARTIFACTS_TOGGLE_EVENT, onToggle)
  document.addEventListener(THREAD_ARTIFACTS_SET_OPEN_EVENT, onSetOpen)
  host.addEventListener('keydown', onKeyDown)
  render()
  // The toolbar button paints from this; it must not have to guess the start.
  announce()

  return {
    isOpen: () => open,
    setOpen: (next) => (next ? show() : close(false)),
    toggle: onToggle,
    dispose: () => {
      close(false)
      document.removeEventListener('flow:active-thread', onActiveThread)
      document.removeEventListener(THREAD_ARTIFACTS_TOGGLE_EVENT, onToggle)
      document.removeEventListener(THREAD_ARTIFACTS_SET_OPEN_EVENT, onSetOpen)
      host.removeEventListener('keydown', onKeyDown)
    },
  }
}
