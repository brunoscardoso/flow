/**
 * THE RUN MENU — "Run ▾" at the right of the terminal header (it was the
 * Launchpad, and the header's + sat beside it; user decision 2026-11-24 folded
 * the + in and dropped the name). It is always there, because it is the
 * header's only way to open a terminal.
 *
 * The menu, top to bottom: New terminal (one row per project, at most three,
 * then "More projects", which swaps the menu for every project with a filter
 * box; with one project just "New terminal"), "Split beside <project>", then
 * for a thread whose project has a Compose file the Docker section (Start
 * Docker, or Switch to this thread when another thread's data runs; once its
 * services go, their rows and tools) with the steps on this computer under it,
 * the conversation's one-time actions grouped by project (each runs once, in
 * its own tab — after an ask when it asks first), Run all, Reload all, Stop
 * all and "Edit run steps". Before any step exists, "Set up run steps" stands
 * where the one-time actions go and opens the setup page with one empty step.
 *
 * The scope is the conversation on screen (the terminal panel's owner scope):
 * its project and its thread. Main owns every Run (allowed-pattern #14) — this
 * sends intents and draws what main reports.
 *
 * Cost (allowed-pattern #17, forbidden-pattern #14): `run:updated` fires on
 * transitions only, and an update for another scope is dropped at once. An
 * update for this scope is folded in without any IPC; the setup is re-read
 * (one `run:get`) only when the panel is on screen — an off-screen panel marks
 * itself stale and re-reads on the way back in. Whose Docker data runs
 * instead of this thread's is asked once each time the menu opens (one
 * `run:dockerElsewhere`), never on an update.
 */
import { guideInfoButton } from '../guides/guide-info'
import type { FlowApi } from '../../shared/ipc-contract'
import { createScriptView } from './script-editor'
import {
  runScopeKey,
  type RunDockerElsewhere,
  type RunGroupState,
  type RunScope,
  type RunStepKind,
  type RunSuggestion,
  type RunView,
} from '../../shared/run-setup'
import { markModalOverlay } from '../modal-overlay'
import { ensureAccentProperty } from '../project-accent'
import { baseName } from '../project-label'
import {
  askAgentPrompt,
  launchpadMenu,
  pickRunMenuTab,
  runMenuTabs,
  stepRunMenuTab,
  RUN_MENU_TAB_STRINGS,
  type RunMenuTab,
  type RunMenuTabId,
  moveMenuFocus,
  onceAsk,
  codeAskCopy,
  pendingCodeChoices,
  type PendingCodeChoice,
  pendingTabAction,
  pillFace,
  DOCKER_STRINGS,
  RUN_STRINGS,
  type DockerMenuGroup,
  type DockerNoticeFace,
  type LaunchpadMenu,
  type LaunchpadMenuEntry,
  type RunDotTone,
  type RunMenuStepRow,
} from './run-group-model'
import { scriptProposals } from './script-proposals'
import {
  filterRunMenuProjects,
  RUN_MENU_TERMINAL_STRINGS,
  type RunMenuProject,
  type RunMenuSplit,
  type RunMenuTerminals,
} from './run-menu-terminals'
import { RunSetupPanel } from './run-setup-panel'
import { ComposePanel } from './compose-panel'

export interface RunGroupDeps {
  api: FlowApi
  /** The terminal area the setup panel docks in (positioned). */
  dock: HTMLElement
  /** True while the terminal panel is on screen. */
  isOnScreen(): boolean
  /** The group's state moved — the tab strip re-renders. */
  onChange(): void
  /** Show a terminal's tab (now, or as soon as it arrives). */
  focusTerminal(terminalId: string): void
  /** The menu's New terminal section, as the terminal panel sees it now. */
  terminals(): RunMenuTerminals
  /** Open a terminal: in this project, or (null) wherever a new one goes — asking when it must. */
  openTerminal(rootPath: string | null): void
  /** Split the focused terminal, in its own project. */
  splitTerminal(): void
  /** Put the terminal panel and the Run tab on screen — now, or as soon as the tab exists. */
  revealRun(): void
}

/** The keys that open a new terminal straight away, shown beside the section's heading. */
const NEW_TERMINAL_SHORTCUT = '⌘⇧`'

/** The colour token for each dot tone — Flow's existing status colours. */
export const RUN_TONE_COLOR: Record<RunDotTone, string> = {
  ok: 'var(--fl-color-success)',
  busy: 'var(--fl-color-warning)',
  bad: 'var(--fl-color-error)',
  off: 'var(--fl-color-text-secondary)',
}

function icon(name: string, size: string): HTMLElement {
  const glyph = document.createElement('fl-icon')
  glyph.setAttribute('name', name)
  glyph.setAttribute('size', size)
  return glyph
}

export class RunGroupView {
  /** Goes before the tab strip in the terminal header. */
  readonly element: HTMLElement
  readonly #deps: RunGroupDeps
  #scope: RunScope | null = null
  #view: RunView | null = null
  #stale = true
  #seq = 0
  #inflight = false
  #suggestions: RunSuggestion[] | null = null
  readonly #panel: RunSetupPanel
  /** The open Launchpad menu, and how to close it. */
  #menu: { element: HTMLElement; close: () => void } | null = null
  /** The open ask before a one-time action runs. */
  #ask: { close: () => void } | null = null
  /** The Manage containers panel (the thread's Docker data). */
  readonly #compose: ComposePanel
  /**
   * Whose Docker data runs instead of this thread's, as main last answered —
   * asked when the menu opens (allowed-pattern #17), cleared with the scope.
   */
  #dockerElsewhere: RunDockerElsewhere | null = null
  /** The Run menu's tab used last: the menu opens on it again. */
  #menuTab: RunMenuTabId | null = null

  constructor(deps: RunGroupDeps) {
    injectRunStyles()
    this.#deps = deps
    this.element = document.createElement('div')
    this.element.className = 'fl-run-group'
    this.#panel = new RunSetupPanel({
      host: deps.dock,
      save: (change) => {
        const run = deps.api.run
        if (run === undefined || this.#scope === null) {
          return Promise.resolve({ ok: false as const, reason: RUN_STRINGS.failedToAct })
        }
        return run.save({ scope: this.#scope, change })
      },
      state: () => this.#view?.state ?? null,
      startRun: () => this.#act((run, scope) => run.start({ scope })),
      askAgent: () => this.#askAgent(),
      agentThread: () => this.#scope?.threadId ?? null,
      onSaved: (view) => this.#setView(view),
      onClosed: () => this.#renderPill(),
    })
    this.#compose = new ComposePanel({
      api: deps.api,
      host: deps.dock,
      isOnScreen: () => deps.isOnScreen(),
      onClosed: () => this.#renderPill(),
    })
    deps.api.run?.onUpdated((state) => this.#onUpdated(state))
    // The agent's script for a one-time action: shown now when the page is open
    // for that conversation, else kept for the next time it opens.
    deps.api.run?.onScriptProposal?.((proposal) => {
      if (!this.#panel.receiveProposal(proposal)) scriptProposals.keep(proposal)
    })
    // Drawn at once: it is how a terminal opens, before any run steps are read.
    this.#renderPill()
  }

  /** The group's state, for the tab strip; null when there is no Run here. */
  get state(): RunGroupState | null {
    return this.#view?.state ?? null
  }

  /** The conversation on screen changed (or there is none). */
  setScope(scope: RunScope | null): void {
    const same =
      scope !== null && this.#scope !== null && scope.rootPath === this.#scope.rootPath && scope.threadId === this.#scope.threadId
    if (same || (scope === null && this.#scope === null)) return
    this.#scope = scope === null ? null : { rootPath: scope.rootPath, threadId: scope.threadId }
    this.#view = null
    this.#suggestions = null
    this.#stale = true
    this.#inflight = false
    this.#seq += 1
    this.#closeMenu()
    this.#ask?.close()
    if (this.#panel.isOpen) this.#panel.close()
    this.#compose.close()
    this.#dockerElsewhere = null
    this.#renderPill()
    this.#deps.onChange()
    this.#refresh()
  }

  /** The panel came on screen: pay any read owed while it was hidden. */
  shown(): void {
    if (this.#stale) this.#refresh()
    if (this.#compose.isOpen) this.#compose.shown()
  }

  /** A step tab with no terminal was clicked. */
  activatePending(stepKey: string): void {
    const state = this.state
    const step = state?.steps.find((candidate) => candidate.key === stepKey)
    if (state === null || step === undefined) return
    const action = pendingTabAction(step, state)
    if (action === 'start-run') this.#act((run, scope) => run.start({ scope }))
    else if (action === 'reload-step') this.#act((run, scope) => run.reload({ scope, stepKey }))
  }

  /** Reload one step (its tab's Reload). A blocked step starts anyway. */
  reloadStep(stepKey: string): void {
    this.#act((run, scope) => run.reload({ scope, stepKey }))
  }

  /** Start one step that is not running: the whole Run when nothing has run yet, else only it. */
  startStep(stepKey: string): void {
    this.activatePending(stepKey)
  }

  /** Stop one step; the others keep running. */
  stopStep(stepKey: string): void {
    this.#act((run, scope) => run.stop({ scope, stepKey }))
  }

  /** Restart every step, in order — the Launchpad menu's Reload all. */
  reloadAll(): void {
    this.#act((run, scope) => run.reload({ scope }))
  }

  /**
   * Restart, or start when they are stopped, what the output's filter shows:
   * every step, only the commands, or only the Docker services.
   */
  reloadShown(filter: RunStepKind | 'both'): void {
    if (filter === 'commands') this.#act((run, scope) => run.reload({ scope, kind: 'commands' }))
    else this.#withCodeChoices(() => this.#act((run, scope) => run.reload(filter === 'both' ? { scope } : { scope, kind: 'docker' })))
  }

  /** End what the output's filter shows; the rest keeps running. */
  stopShown(filter: RunStepKind | 'both'): void {
    this.#act((run, scope) => run.stop(filter === 'both' ? { scope } : { scope, kind: filter }))
  }

  /** End every step — the Launchpad menu's Stop all. */
  stopAll(): void {
    this.#act((run, scope) => run.stop({ scope }))
  }

  /** The name of the project a step runs in, as the setup names it. */
  projectNameOf(projectRoot: string): string {
    const resolution = this.#view?.resolution
    const named = resolution?.steps.find((step) => step.projectRoot === projectRoot)?.projectName
    if (named !== undefined && named.length > 0) return named
    const place = resolution?.places.find((candidate) => candidate.root === projectRoot)
    if (place !== undefined && place.name.length > 0) return place.name
    return baseName(projectRoot) || projectRoot
  }

  // ─── reading ───────────────────────────────────────────────────────────────

  #matches(scopeKey: string): boolean {
    if (this.#scope === null) return false
    return (
      scopeKey === this.#view?.state.scopeKey ||
      scopeKey === this.#view?.resolution.scopeKey ||
      scopeKey === runScopeKey(this.#scope)
    )
  }

  #refresh(): void {
    const run = this.#deps.api.run
    const scope = this.#scope
    if (run === undefined || scope === null) return
    if (!this.#deps.isOnScreen()) {
      this.#stale = true
      return
    }
    const seq = ++this.#seq
    this.#stale = false
    this.#inflight = true
    run
      .get({ scope })
      .then((view) => {
        if (seq === this.#seq) this.#setView(view)
      })
      .catch((error: unknown) => {
        if (seq !== this.#seq) return
        console.warn('flow: could not read the Launchpad', error)
        this.#stale = true
      })
      .finally(() => {
        if (seq === this.#seq) this.#inflight = false
      })
  }

  #setView(view: RunView): void {
    this.#view = view
    this.#renderPill()
    this.#deps.onChange()
    if (this.#panel.isOpen) this.#panel.setView(view)
  }

  #onUpdated(state: RunGroupState): void {
    if (!this.#matches(state.scopeKey)) return // another scope — nothing here draws it
    const view = this.#view
    if (view === null) {
      if (!this.#inflight) this.#refresh()
      return
    }
    this.#view = { ...view, state }
    this.#renderPill()
    this.#deps.onChange()
    this.#panel.stateChanged()
    // A step main knows and this setup does not: the setup changed elsewhere.
    const known = new Set(view.resolution.steps.map((step) => step.key))
    if (!this.#inflight && state.steps.some((step) => !known.has(step.key))) this.#refresh()
  }

  // ─── acting ────────────────────────────────────────────────────────────────

  #act(
    intent: (run: NonNullable<FlowApi['run']>, scope: RunScope) => Promise<RunGroupState>,
    options: { failure?: string; then?: (state: RunGroupState) => void } = {},
  ): void {
    const run = this.#deps.api.run
    const scope = this.#scope
    if (run === undefined || scope === null) return
    intent(run, scope)
      .then((state) => {
        this.#onUpdated(state)
        options.then?.(state)
      })
      .catch((error: unknown) => {
        console.warn('flow: a Launchpad request failed', error)
        document.dispatchEvent(
          new CustomEvent('flow:notify', {
            detail: {
              kind: 'state-change',
              rootId: scope.rootPath,
              title: RUN_STRINGS.launchpad,
              body: options.failure ?? RUN_STRINGS.failedToAct,
              timestamp: new Date().toISOString(),
              level: 'error',
            },
          }),
        )
      })
  }

  // ─── the thread's own data ─────────────────────────────────────────────────

  /**
   * Ask main whose Docker data runs instead of this thread's — once per menu
   * opening, only for a thread whose Run has a Docker group. `then` runs when
   * the answer changed what the section shows.
   */
  #askDockerElsewhere(then: () => void): void {
    const run = this.#deps.api.run
    const scope = this.#scope
    if (run?.dockerElsewhere === undefined || scope === null || scope.threadId === null) return
    if ((this.#view?.resolution.docker ?? []).length === 0) return
    const seq = this.#seq
    run
      .dockerElsewhere({ scope })
      .then((answer) => {
        if (seq !== this.#seq) return
        const before = this.#dockerElsewhere
        this.#dockerElsewhere = answer
        if (before?.threadId !== answer?.threadId || before?.title !== answer?.title) then()
      })
      .catch(() => undefined)
  }

  /** Start Docker / Switch to this thread: the thread's Docker services alone, through the switch. */
  /** Rebuild: stop the services, build every image again with a fresh base image, start them. */
  #rebuildDocker(): void {
    this.#compose.close()
    this.#withCodeChoices(() => {
      this.#deps.revealRun()
      this.#act((run, scope) => run.startDocker({ scope, rebuild: true }))
    })
  }

  #startDocker(): void {
    this.#compose.close()
    // The person sees the services start: the panel and the Run tab come on screen.
    this.#withCodeChoices(() => {
      this.#deps.revealRun()
      this.#act((run, scope) => run.startDocker({ scope }))
    })
  }

  /**
   * Before everything starts in Docker: a service that runs another project
   * of this thread asks, once, whether it runs this thread's copy. Each
   * answer is kept by main; `then` runs once every question is answered.
   * Closing the question starts nothing.
   */
  #withCodeChoices(then: () => void): void {
    const pending = pendingCodeChoices(this.#view)
    const run = this.#deps.api.run
    const scope = this.#scope
    if (pending.length === 0 || run?.dockerCodeChoice === undefined || scope === null) {
      then()
      return
    }
    const ask = (index: number): void => {
      const current = pending[index]
      if (current === undefined) {
        then()
        return
      }
      this.#askCode(current, (choice) => {
        run
          .dockerCodeChoice({ scope, projectRoot: current.projectRoot, sourceRoot: current.sourceRoot, choice })
          .then((answer) => {
            if (!answer.ok) {
              this.#notifyError(answer.detail ?? RUN_STRINGS.failedToAct)
              return
            }
            ask(index + 1)
          })
          .catch(() => this.#notifyError(RUN_STRINGS.failedToAct))
      })
    }
    ask(0)
  }

  #notifyError(body: string): void {
    const scope = this.#scope
    if (scope === null) return
    document.dispatchEvent(
      new CustomEvent('flow:notify', {
        detail: { kind: 'state-change', rootId: scope.rootPath, title: DOCKER_STRINGS.heading, body, timestamp: new Date().toISOString(), level: 'error' },
      }),
    )
  }

  /** The one-time question, in the Run's own ask box. `answer` runs only on a press of either button. */
  #askCode(pending: PendingCodeChoice, answer: (choice: 'use' | 'skip') => void): void {
    const copy = codeAskCopy(pending)
    const overlay = document.createElement('div')
    overlay.className = 'fl-run-ask-overlay'
    const box = document.createElement('div')
    box.className = 'fl-run-ask'
    box.setAttribute('role', 'alertdialog')
    box.setAttribute('aria-modal', 'true')
    const title = document.createElement('div')
    title.className = 'fl-run-ask-title'
    title.id = `fl-run-ask-title-${Date.now()}`
    title.textContent = copy.title
    box.setAttribute('aria-labelledby', title.id)
    const body = document.createElement('p')
    body.className = 'fl-run-ask-where'
    body.textContent = copy.body
    const actions = document.createElement('div')
    actions.className = 'fl-run-ask-actions'
    const finish = (choice: 'use' | 'skip' | null): void => {
      document.removeEventListener('keydown', onKey, true)
      overlay.remove()
      if (choice !== null) answer(choice)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Tab') {
        // Keep the keyboard inside the question: two buttons, round and round.
        event.preventDefault()
        ;(document.activeElement === use ? skip : use).focus()
        return
      }
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      finish(null)
    }
    const skip = document.createElement('button')
    skip.type = 'button'
    skip.className = 'fl-run-btn'
    skip.textContent = copy.skip
    skip.addEventListener('click', () => finish('skip'))
    const use = document.createElement('button')
    use.type = 'button'
    use.className = 'fl-run-btn primary'
    use.textContent = copy.use
    use.addEventListener('click', () => finish('use'))
    actions.append(skip, use)
    box.append(title, body, actions)
    overlay.appendChild(box)
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) finish(null)
    })
    document.addEventListener('keydown', onKey, true)
    document.body.appendChild(overlay)
    use.focus()
  }

  /** Open the Manage containers panel for the thread on screen. */
  #openCompose(options: { reset?: boolean } = {}): void {
    const threadId = this.#scope?.threadId ?? null
    if (threadId === null) return
    this.#panel.tuck()
    this.#compose.open(threadId, options)
  }

  #openDocker(): void {
    const run = this.#deps.api.run
    const scope = this.#scope
    if (run === undefined || scope === null) return
    run
      .openDocker()
      .then((answer) => {
        if (answer.ok) return
        document.dispatchEvent(
          new CustomEvent('flow:notify', {
            detail: {
              kind: 'state-change',
              rootId: scope.rootPath,
              title: DOCKER_STRINGS.heading,
              body: answer.detail,
              timestamp: new Date().toISOString(),
              level: 'error',
            },
          }),
        )
      })
      .catch(() => undefined)
  }

  /** Reload or stop every Docker service of this Run, one step at a time. */
  #eachDockerStep(intent: 'reload' | 'stop'): void {
    const keys = (this.#view?.state.steps ?? []).filter((step) => step.docker !== undefined).map((step) => step.key)
    for (const stepKey of keys) {
      if (intent === 'reload') this.#act((run, scope) => run.reload({ scope, stepKey }))
      else this.#act((run, scope) => run.stop({ scope, stepKey }))
    }
  }

  /** A tick in the Run menu: keep it, then read the Run again so the menu and Run all agree. */
  async #pickStep(stepKey: string, on: boolean): Promise<void> {
    const run = this.#deps.api.run
    const scope = this.#scope
    if (run?.pickStep === undefined || scope === null) return
    try {
      const answer = await run.pickStep({ scope, stepKey, on })
      if (!answer.ok) this.#notifyError(answer.detail ?? RUN_STRINGS.failedToAct)
      const view = await run.get({ scope })
      if (this.#scope === scope) this.#setView(view)
    } catch {
      this.#notifyError(RUN_STRINGS.failedToAct)
    }
  }

  /** A step row of the menu was pressed: show its tab, or start it. */
  #pressStepRow(row: RunMenuStepRow): void {
    this.#compose.close()
    if (row.terminalId !== null) this.#deps.focusTerminal(row.terminalId)
    else this.activatePending(row.key)
  }

  // ─── one-time actions ──────────────────────────────────────────────────────

  /** A one-time action was pressed: ask first when it asks first, then run it. */
  #pressOnce(stepKey: string): void {
    const view = this.#view
    const step = view?.resolution.once?.find((candidate) => candidate.key === stepKey)
    if (view === null || step === undefined || step.unavailable !== undefined) return
    const live = view.state.once?.find((entry) => entry.key === stepKey)
    // Already running: show it; never a second copy (main refuses one too).
    if (live !== undefined && live.status === 'running' && live.terminalId !== null) {
      this.#deps.focusTerminal(live.terminalId)
      return
    }
    if (step.confirm === true) this.#openAsk(step)
    else this.#runOnce(stepKey)
  }

  #runOnce(stepKey: string): void {
    this.#act((run, scope) => run.once({ scope, stepKey }), {
      failure: RUN_STRINGS.failedToRunOnce,
      then: (state) => {
        const terminalId = state.once?.find((entry) => entry.key === stepKey)?.terminalId ?? null
        if (terminalId !== null) {
          this.#panel.tuck()
          this.#deps.focusTerminal(terminalId)
        }
      },
    })
  }

  /** The ask before a one-time action that asks first: Cancel, or Run (focused). */
  #openAsk(step: NonNullable<RunView['resolution']['once']>[number]): void {
    this.#ask?.close()
    const copy = onceAsk(step)
    const overlay = document.createElement('div')
    overlay.className = 'fl-run-ask-overlay'
    // A modal: the terminal must not take the keyboard while the ask is open (#683, #1430).
    markModalOverlay(overlay)
    const box = document.createElement('div')
    box.className = 'fl-run-ask'
    box.setAttribute('role', 'alertdialog')
    box.setAttribute('aria-modal', 'true')
    const title = document.createElement('div')
    title.className = 'fl-run-ask-title'
    title.id = `fl-run-ask-title-${Date.now()}`
    title.textContent = copy.title
    box.setAttribute('aria-labelledby', title.id)
    const where = document.createElement('p')
    where.className = 'fl-run-ask-where'
    where.textContent = copy.where
    // A script is shown whole, as the editor shows it (line numbers, colour),
    // in a block that scrolls past a few lines.
    let command: HTMLElement
    if (copy.script) {
      command = createScriptView(copy.command, copy.title)
      command.classList.add('fl-run-ask-command', 'script')
    } else {
      command = document.createElement('pre')
      command.className = 'fl-run-ask-command'
      command.textContent = copy.command
    }
    const actions = document.createElement('div')
    actions.className = 'fl-run-ask-actions'
    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.className = 'fl-run-btn'
    cancel.textContent = RUN_STRINGS.confirmCancel
    const go = document.createElement('button')
    go.type = 'button'
    go.className = 'fl-run-btn primary'
    go.textContent = copy.run
    actions.append(cancel, go)
    box.append(title, where, command, actions)
    overlay.appendChild(box)
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const close = (): void => {
      overlay.remove()
      document.removeEventListener('keydown', onKey, true)
      if (this.#ask?.close === close) this.#ask = null
      previous?.focus?.()
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        close()
      } else if (event.key === 'Tab') {
        // Keep the keyboard inside the ask: two buttons, round and round.
        event.preventDefault()
        ;(document.activeElement === go ? cancel : go).focus()
      }
    }
    cancel.addEventListener('click', close)
    go.addEventListener('click', () => {
      close()
      this.#runOnce(step.key)
    })
    overlay.addEventListener('mousedown', (event) => {
      if (event.target === overlay) close()
    })
    document.addEventListener('keydown', onKey, true)
    document.body.appendChild(overlay)
    this.#ask = { close }
    go.focus()
  }

  // ─── the menu ──────────────────────────────────────────────────────────────

  #closeMenu(): void {
    this.#menu?.close()
  }

  #toggleMenu(anchor: HTMLElement): void {
    if (this.#menu !== null) {
      this.#closeMenu()
      return
    }
    const element = document.createElement('div')
    element.className = 'fl-run-menu'
    element.setAttribute('role', 'menu')
    element.setAttribute('aria-label', RUN_STRINGS.launchpad)
    // The focusable rows of whichever face is drawn — rebuilt with it.
    let buttons: HTMLElement[] = []
    let focus = -1
    let filter: HTMLInputElement | null = null

    const row = (kind: string, className: string, onPick: (() => void) | null, disabled = false): HTMLButtonElement => {
      const node = document.createElement('button')
      node.type = 'button'
      node.className = className
      node.setAttribute('role', 'menuitem')
      node.tabIndex = -1
      // What the row does, for anything that has to find it (the feature guide).
      node.dataset['menuEntry'] = kind
      if (disabled || onPick === null) {
        // aria-disabled, not disabled: a disabled button shows no tooltip, and
        // the reason is the point of keeping the row.
        node.setAttribute('aria-disabled', 'true')
        node.classList.add('disabled')
      } else {
        node.addEventListener('click', (event) => {
          event.stopPropagation()
          onPick()
        })
        buttons.push(node)
      }
      return node
    }
    const heading = (text: string, extra?: HTMLElement): HTMLElement => {
      const head = document.createElement('div')
      head.className = 'fl-run-menu-head'
      head.append(document.createTextNode(text))
      if (extra !== undefined) head.append(extra)
      return head
    }
    const projectRow = (project: RunMenuProject, conversationRoot: string | null): HTMLButtonElement => {
      const node = row('terminal', 'fl-run-menu-item small project', () => {
        close()
        this.#deps.openTerminal(project.rootPath)
      })
      node.title = project.rootPath
      const dot = document.createElement('span')
      dot.className = 'fl-run-menu-dot'
      dot.style.background = ensureAccentProperty(project.rootPath)
      const name = document.createElement('span')
      name.className = 'fl-run-menu-grow'
      name.textContent = project.name
      node.append(dot, name)
      if (project.rootPath === conversationRoot) {
        const note = document.createElement('span')
        note.className = 'fl-run-menu-note'
        note.textContent = RUN_MENU_TERMINAL_STRINGS.thisConversation
        node.append(note)
      }
      return node
    }
    const splitRowNode = (split: RunMenuSplit): HTMLButtonElement => {
      const node = row(
        'split-terminal',
        'fl-run-menu-item small',
        () => {
          close()
          this.#deps.splitTerminal()
        },
        split.disabledReason !== null,
      )
      if (split.disabledReason !== null) node.title = split.disabledReason
      node.append(icon('split-horizontal', '12'), document.createTextNode(split.label))
      return node
    }

    // Where the drawing helpers put rows: the menu itself, or the open tab's body.
    let target: HTMLElement = element
    // The tabs drawn now, and the open one — read by the keyboard handler.
    let tabs: RunMenuTab[] = []
    let activeTab: RunMenuTabId = 'terminal'
    let tabButtons: HTMLButtonElement[] = []

    // THE MENU, ONE TAB AT A TIME: a tab bar (when there is more than one
    // tab), the open tab's rows, and a footer every tab shares — Run all and
    // the whole-Run actions. It used to be every section at once, and grew
    // past short windows.
    const drawMain = (): void => {
      element.textContent = ''
      buttons = []
      filter = null
      target = element
      const hasRun = this.#deps.api.run !== undefined && this.#view !== null
      const face = hasRun ? pillFace(this.#view) : null
      const menu = hasRun && face !== null && face.mode !== 'set-up' ? launchpadMenu(this.#view, this.#dockerElsewhere) : null
      tabs = runMenuTabs(menu)
      activeTab = pickRunMenuTab(tabs, this.#menuTab)
      element.classList.toggle('tabbed', tabs.length > 1)
      tabButtons = []
      if (tabs.length > 1) {
        const bar = document.createElement('div')
        bar.className = 'fl-run-menu-tabs'
        bar.setAttribute('role', 'tablist')
        bar.setAttribute('aria-label', RUN_MENU_TAB_STRINGS.tabs)
        for (const tab of tabs) {
          const press = document.createElement('button')
          press.type = 'button'
          press.className = 'fl-run-menu-tab'
          press.setAttribute('role', 'tab')
          press.dataset['menuTab'] = tab.id
          press.title = tab.title
          press.tabIndex = -1
          const on = tab.id === activeTab
          press.classList.toggle('on', on)
          press.setAttribute('aria-selected', on ? 'true' : 'false')
          if (tab.dot !== null) {
            const dot = document.createElement('span')
            dot.className = 'fl-run-menu-tab-dot'
            dot.style.background = RUN_TONE_COLOR[tab.dot]
            press.appendChild(dot)
          }
          press.append(document.createTextNode(tab.label))
          if (tab.count !== null) {
            const count = document.createElement('span')
            count.className = 'fl-run-menu-tab-count'
            count.textContent = String(tab.count)
            press.appendChild(count)
          }
          press.addEventListener('click', (event) => {
            event.stopPropagation()
            openTab(tab.id)
            tabButtons.find((node) => node.dataset['menuTab'] === tab.id)?.focus()
          })
          tabButtons.push(press)
          bar.appendChild(press)
        }
        element.appendChild(bar)
      }
      const body = document.createElement('div')
      body.className = 'fl-run-menu-body'
      body.setAttribute('role', tabs.length > 1 ? 'tabpanel' : 'group')
      element.appendChild(body)
      target = body
      if (activeTab === 'terminal') drawTerminals()
      else if (menu !== null && activeTab === 'commands') drawCommands(menu)
      else if (menu !== null && activeTab === 'docker' && menu.docker !== null) drawDocker(menu.docker)
      target = element
      if (hasRun && face !== null) drawFooter(menu)
    }

    const openTab = (id: RunMenuTabId): void => {
      this.#menuTab = id
      drawMain()
    }

    const drawTerminals = (): void => {
      const terminals = this.#deps.terminals()
      const shortcut = document.createElement('span')
      shortcut.className = 'fl-run-menu-shortcut'
      shortcut.textContent = NEW_TERMINAL_SHORTCUT
      target.appendChild(heading(RUN_MENU_TERMINAL_STRINGS.heading, shortcut))
      if (terminals.mode === 'single') {
        const add = row('new-terminal', 'fl-run-menu-item small', () => {
          close()
          this.#deps.openTerminal(null)
        })
        add.append(icon('plus', '12'), document.createTextNode(RUN_MENU_TERMINAL_STRINGS.newTerminal))
        target.appendChild(add)
      } else {
        for (const project of terminals.shown) target.appendChild(projectRow(project, terminals.conversationRoot))
        if (terminals.more > 0) {
          const more = row('more-projects', 'fl-run-menu-item small more', () => drawAll(''))
          more.setAttribute('aria-haspopup', 'menu')
          const label = document.createElement('span')
          label.className = 'fl-run-menu-grow'
          label.textContent = RUN_MENU_TERMINAL_STRINGS.more
          const count = document.createElement('span')
          count.className = 'fl-run-menu-note'
          count.textContent = `${terminals.more} more`
          more.append(label, count, icon('chevron-right', '10'))
          target.appendChild(more)
        }
      }
      if (terminals.split !== null) target.appendChild(splitRowNode(terminals.split))
    }

    const divider = (): HTMLElement => {
      const node = document.createElement('div')
      node.className = 'fl-run-menu-divider'
      return node
    }

    const actOn = (entry: LaunchpadMenuEntry) => (): void => {
      close()
      if (entry.kind === 'once') this.#pressOnce(entry.key)
      else if (entry.kind === 'run-all') this.#withCodeChoices(() => this.#act((api, scope) => api.start({ scope })))
      else if (entry.kind === 'reload-all') this.#act((api, scope) => api.reload({ scope }))
      else if (entry.kind === 'stop-all') this.#act((api, scope) => api.stop({ scope }))
      else this.#openSetup({ addOnce: entry.kind === 'add' })
    }

    // A heading with its short hint on the right ("Run all starts these").
    const hinted = (text: string, hint: string): HTMLElement => {
      const note = document.createElement('span')
      note.className = 'fl-run-menu-head-hint'
      note.textContent = hint
      return heading(text, note)
    }

    // COMMANDS: what keeps running (Run all starts these), then what runs once.
    const drawCommands = (menu: LaunchpadMenu): void => {
      if (menu.local.length > 0) {
        target.appendChild(hinted(RUN_MENU_TAB_STRINGS.keepRunning, RUN_MENU_TAB_STRINGS.keepRunningHint))
        for (const local of menu.local) target.appendChild(stepRowNode(local))
      }
      const once = hinted(RUN_MENU_TAB_STRINGS.runOnce, RUN_MENU_TAB_STRINGS.runOnceHint)
      if (menu.local.length > 0) once.classList.add('spaced')
      target.appendChild(once)
      drawOnce(menu)
    }

    const drawOnce = (menu: LaunchpadMenu): void => {
      if (menu.empty) {
        const none = document.createElement('div')
        none.className = 'fl-run-menu-empty'
        none.textContent = RUN_STRINGS.noOnce
        target.appendChild(none)
        const add = row('add', 'fl-run-menu-item small', actOn({ kind: 'add' }))
        add.append(icon('plus', '12'), document.createTextNode(RUN_STRINGS.addOnce))
        target.appendChild(add)
      }
      for (const group of menu.groups) {
        const label = document.createElement('div')
        label.className = 'fl-run-menu-group'
        label.textContent = group.projectName
        target.appendChild(label)
        for (const item of group.items) {
          const node = row('once', 'fl-run-menu-item once', actOn({ kind: 'once', key: item.key }), item.disabled)
          node.title = item.title
          node.classList.toggle('running', item.running)
          const lead = icon(item.running ? 'spinner' : 'play', '12')
          if (item.running) lead.setAttribute('spin', '')
          const text = document.createElement('span')
          text.className = 'fl-run-menu-text'
          const nameLine = document.createElement('span')
          nameLine.className = 'fl-run-menu-name'
          nameLine.textContent = item.name
          if (item.asksFirst) {
            const tag = document.createElement('span')
            tag.className = 'fl-run-menu-tag'
            tag.textContent = RUN_STRINGS.asksFirst
            nameLine.appendChild(tag)
          }
          // The small text under its name: "command", or "script · 12 lines".
          const command = document.createElement('span')
          command.className = 'fl-run-menu-detail'
          command.textContent = item.detail
          text.append(nameLine, command)
          node.append(lead, text)
          target.appendChild(node)
        }
      }
    }

    // THE FOOTER every tab shares: Run all, then small buttons for Reload
    // all, Stop all, editing the setup and the guide. Before the Run is set
    // up, the one row that sets it up.
    const drawFooter = (menu: LaunchpadMenu | null): void => {
      element.appendChild(divider())
      if (menu === null) {
        const setUp = row('set-up', 'fl-run-menu-item small', () => {
          close()
          this.#toggleSetup()
        })
        setUp.title = RUN_STRINGS.setUpTitle
        setUp.append(icon('settings', '12'), document.createTextNode(RUN_STRINGS.setUp))
        element.appendChild(setUp)
        return
      }
      const foot = document.createElement('div')
      foot.className = 'fl-run-menu-foot'
      if (menu.runAll.shown) {
        const runAll = row('run-all', 'fl-run-menu-item small fl-run-menu-foot-main', actOn({ kind: 'run-all' }), menu.runAll.disabled)
        runAll.title = menu.runAll.title
        const label = document.createElement('span')
        label.className = 'fl-run-menu-grow'
        label.textContent = RUN_MENU_TAB_STRINGS.runAll
        runAll.appendChild(label)
        if (menu.runAll.summary !== '') {
          const note = document.createElement('span')
          note.className = 'fl-run-menu-note'
          note.textContent = menu.runAll.summary
          runAll.appendChild(note)
        }
        foot.appendChild(runAll)
      } else {
        const space = document.createElement('span')
        space.className = 'fl-run-menu-grow'
        foot.appendChild(space)
      }
      const small = (kind: string, name: string, title: string, onPick: () => void): HTMLButtonElement => {
        const press = row(kind, 'fl-run-icon-btn', onPick)
        press.title = title
        press.setAttribute('aria-label', title)
        press.append(icon(name, '12'))
        return press
      }
      if (menu.reloadAll) foot.appendChild(small('reload-all', 'refresh', RUN_STRINGS.reloadAllTitle, actOn({ kind: 'reload-all' })))
      if (menu.stopAll) foot.appendChild(small('stop-all', 'square', RUN_STRINGS.stopAllTitle, actOn({ kind: 'stop-all' })))
      foot.appendChild(small('edit', 'settings', RUN_STRINGS.editLaunchpad, actOn({ kind: 'edit' })))
      foot.appendChild(guideInfoButton('launchpad-menu', 'the Run menu'))
      element.appendChild(foot)
    }

    // ONE STEP AS A ROW: name, its port or status, then its dot. Pressing it shows
    // its tab (or starts it when it has none).
    const stepRowNode = (step: RunMenuStepRow): HTMLElement => {
      const node = stepButtonNode(step)
      if (step.pick === undefined) return node
      // The tick beside the row: whether Run all starts this step. A real
      // checkbox, outside the row's button, so each is its own control.
      const line = document.createElement('div')
      line.className = 'fl-run-menu-pickrow'
      const box = document.createElement('input')
      box.type = 'checkbox'
      box.className = 'fl-run-menu-pick'
      box.checked = step.pick.on
      box.disabled = step.pick.disabled
      box.title = step.pick.title
      box.setAttribute('aria-label', `${step.name}: ${step.pick.title}`)
      box.addEventListener('click', (event) => event.stopPropagation())
      box.addEventListener('change', () => {
        box.disabled = true
        void this.#pickStep(step.key, box.checked).then(() => {
          if (this.#menu?.element !== element || filter !== null) return
          const at = focus
          drawMain()
          if (at >= 0 && buttons.length > 0) focusAt(Math.min(at, buttons.length - 1))
        })
      })
      line.append(box, node)
      return line
    }
    const stepButtonNode = (step: RunMenuStepRow): HTMLButtonElement => {
      // A dimmed row does not run here: its job runs in Docker, or the
      // service does not start. Its hover says why; pressing it does nothing.
      const node = row('step', step.dim === true ? 'fl-run-menu-item small step dim' : 'fl-run-menu-item small step', step.dim === true ? null : () => {
        close()
        this.#pressStepRow(step)
      })
      node.title = step.title
      const dot = document.createElement('span')
      dot.className = step.tone === 'off' ? 'fl-run-menu-dot off' : 'fl-run-menu-dot'
      if (step.tone !== 'off') dot.style.background = RUN_TONE_COLOR[step.tone]
      const name = document.createElement('span')
      name.className = 'fl-run-menu-grow'
      name.textContent = step.name
      const note = document.createElement('span')
      note.className = 'fl-run-menu-note'
      note.textContent = step.note
      node.append(name, note, dot)
      return node
    }

    const noticeNode = (notice: DockerNoticeFace): HTMLElement => {
      const box = document.createElement('div')
      box.className = `fl-run-notice ${notice.tone}`
      box.setAttribute('role', notice.tone === 'error' ? 'alert' : 'status')
      const lead = icon(notice.tone === 'error' ? 'error' : 'warning', '12')
      lead.classList.add('fl-run-notice-icon')
      const words = document.createElement('div')
      words.className = 'fl-run-notice-words'
      if (notice.title !== null) {
        const title = document.createElement('div')
        title.className = 'fl-run-notice-title'
        title.textContent = notice.title
        words.appendChild(title)
      }
      const sentence = document.createElement('div')
      sentence.textContent = notice.sentence
      words.appendChild(sentence)
      if (notice.lines !== null) {
        const lines = document.createElement('pre')
        lines.className = 'fl-run-notice-lines'
        lines.textContent = notice.lines
        words.appendChild(lines)
      }
      if (notice.action !== null) {
        const press = document.createElement('button')
        press.type = 'button'
        press.className = 'fl-run-btn small'
        press.tabIndex = -1
        press.textContent =
          notice.action === 'open-docker' ? DOCKER_STRINGS.openDocker : notice.action === 'show-output' ? DOCKER_STRINGS.showOutput : DOCKER_STRINGS.resetData
        press.addEventListener('click', (event) => {
          event.stopPropagation()
          close()
          if (notice.action === 'open-docker') this.#openDocker()
          else if (notice.action === 'show-output') {
            if (notice.outputTerminalId !== undefined) this.#deps.focusTerminal(notice.outputTerminalId)
          } else this.#openCompose({ reset: true })
        })
        buttons.push(press)
        words.appendChild(press)
      }
      box.append(lead, words)
      return box
    }

    // THE DOCKER SECTION. Before this thread's services go: the heading with
    // the services' names, one line, and the one button (Start Docker, or
    // Switch to this thread). Once they go: header (pill, Reload all, Stop
    // all), the services, the data steps that ran. Notices in every face.
    const drawDocker = (group: DockerMenuGroup): void => {
      const head = document.createElement('div')
      head.className = 'fl-run-menu-head fl-run-docker-head'
      const label = document.createElement('span')
      label.className = 'fl-run-docker-label'
      label.append(document.createTextNode(DOCKER_STRINGS.heading))
      if (group.primary !== null) {
        const names = document.createElement('span')
        names.className = 'fl-run-docker-names'
        names.textContent = group.serviceNames
        names.title = group.serviceNames
        head.append(label, names)
        target.appendChild(head)
        if (group.sentence !== null) {
          const line = document.createElement('p')
          line.className = 'fl-run-docker-sentence'
          line.textContent = group.sentence
          target.appendChild(line)
        }
        for (const service of group.services) target.appendChild(stepRowNode(service))
        for (const service of group.skipped) target.appendChild(stepRowNode(service))
        const primary = group.primary
        const start = row('start-docker', 'fl-run-menu-item small fl-run-docker-primary', () => {
          close()
          this.#startDocker()
        })
        start.title = primary.title
        start.append(icon(primary.icon, '12'), document.createTextNode(primary.label))
        target.appendChild(start)
        for (const notice of group.notices) target.appendChild(noticeNode(notice))
        manageRow(group)
        return
      }
      if (group.liveHere) {
        const pill = document.createElement('span')
        pill.className = 'fl-run-docker-pill'
        pill.title = DOCKER_STRINGS.liveHereTitle
        pill.textContent = DOCKER_STRINGS.liveHere
        label.appendChild(pill)
      }
      const tools = document.createElement('span')
      tools.className = 'fl-run-docker-tools'
      const tool = (name: string, title: string, enabled: boolean, run: () => void): HTMLButtonElement => {
        const press = document.createElement('button')
        press.type = 'button'
        press.className = 'fl-run-icon-btn'
        press.title = title
        press.setAttribute('aria-label', title)
        press.tabIndex = -1
        press.disabled = !enabled
        press.append(icon(name, '12'))
        if (enabled) {
          press.addEventListener('click', (event) => {
            event.stopPropagation()
            close()
            run()
          })
          buttons.push(press)
        }
        return press
      }
      tools.append(
        tool('refresh', DOCKER_STRINGS.reloadAllTitle, group.canReload, () => this.#eachDockerStep('reload')),
        tool('layers', DOCKER_STRINGS.rebuildTitle, true, () => this.#rebuildDocker()),
        tool('square', DOCKER_STRINGS.stopAllTitle, group.canStop, () => this.#eachDockerStep('stop')),
      )
      head.append(label, tools)
      target.appendChild(head)
      for (const service of group.services) target.appendChild(stepRowNode(service))
      for (const service of group.skipped) target.appendChild(stepRowNode(service))
      for (const data of group.data) {
        const node = row('docker-data', 'fl-run-menu-item small step data', data.terminalId === null ? null : () => {
          close()
          if (data.terminalId !== null) this.#deps.focusTerminal(data.terminalId)
        })
        const dot = document.createElement('span')
        dot.className = 'fl-run-menu-dot'
        dot.style.background = RUN_TONE_COLOR[data.tone]
        const name = document.createElement('span')
        name.className = 'fl-run-menu-grow'
        name.textContent = data.name
        const note = document.createElement('span')
        note.className = 'fl-run-menu-note'
        note.textContent = data.note
        node.append(name, note, dot)
        target.appendChild(node)
      }
      for (const notice of group.notices) target.appendChild(noticeNode(notice))
      manageRow(group)
    }

    const manageRow = (group: DockerMenuGroup): void => {
      if (!group.manage) return
      const manage = row('manage-containers', 'fl-run-menu-item small', () => {
        close()
        this.#openCompose()
      })
      manage.title = DOCKER_STRINGS.manageTitle
      manage.append(icon('layers', '12'), document.createTextNode(DOCKER_STRINGS.manage))
      target.appendChild(divider())
      target.appendChild(manage)
    }

    // "More projects": the menu swaps to every project, with a filter box that
    // already has the keyboard. The three from the short list stay on top.
    const drawAll = (query: string): void => {
      const terminals = this.#deps.terminals()
      if (terminals.mode !== 'projects') {
        drawMain()
        return
      }
      element.textContent = ''
      buttons = []
      const head = document.createElement('div')
      head.className = 'fl-run-menu-head fl-run-menu-back-head'
      const back = document.createElement('button')
      back.type = 'button'
      back.className = 'fl-run-menu-back'
      back.title = RUN_MENU_TERMINAL_STRINGS.back
      back.setAttribute('aria-label', RUN_MENU_TERMINAL_STRINGS.back)
      back.append(icon('chevron-left', '12'))
      back.addEventListener('click', (event) => {
        event.stopPropagation()
        drawMain()
        focusAt(0)
      })
      head.append(back, document.createTextNode(RUN_MENU_TERMINAL_STRINGS.allHeading))
      element.appendChild(head)
      const input = document.createElement('input')
      input.type = 'text'
      input.className = 'fl-run-menu-filter'
      input.placeholder = RUN_MENU_TERMINAL_STRINGS.filter
      input.setAttribute('aria-label', RUN_MENU_TERMINAL_STRINGS.filter)
      input.value = query
      element.appendChild(input)
      filter = input
      const list = document.createElement('div')
      list.className = 'fl-run-menu-list'
      element.appendChild(list)
      const fill = (): void => {
        list.textContent = ''
        buttons = []
        const found = filterRunMenuProjects(terminals.all, input.value)
        let ruled = false
        for (const project of found) {
          // A rule between the short list and the rest, when both are there.
          if (!ruled && !terminals.shown.includes(project) && list.childElementCount > 0) {
            list.appendChild(divider())
            ruled = true
          }
          list.appendChild(projectRow(project, terminals.conversationRoot))
        }
        if (found.length === 0) {
          const none = document.createElement('div')
          none.className = 'fl-run-menu-empty'
          none.textContent = RUN_MENU_TERMINAL_STRINGS.noMatch
          list.appendChild(none)
        }
        focus = -1
      }
      input.addEventListener('input', fill)
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          event.stopPropagation()
          buttons[0]?.click()
        }
      })
      fill()
      input.focus()
    }

    const focusAt = (index: number): void => {
      focus = index
      buttons[index]?.focus()
    }
    // The pill re-draws on every state change, so the live button is looked up, not kept.
    const liveAnchor = (): HTMLElement | null => this.element.querySelector<HTMLElement>('.fl-run-pill-run')
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        // From the full list, Escape goes back to the menu; from the menu, it closes.
        if (filter !== null) {
          drawMain()
          focusAt(0)
          return
        }
        close()
        liveAnchor()?.focus()
        return
      }
      if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && filter === null && tabs.length > 1) {
        event.preventDefault()
        openTab(stepRunMenuTab(tabs, activeTab, event.key))
        tabButtons.find((node) => node.dataset['menuTab'] === activeTab)?.focus()
        return
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
        // Home/End belong to the filter box while it has the keyboard.
        if (document.activeElement === filter && (event.key === 'Home' || event.key === 'End')) return
        event.preventDefault()
        const at = buttons.indexOf(document.activeElement as HTMLElement)
        if (filter !== null && event.key === 'ArrowUp' && at === 0) {
          filter.focus()
          focus = -1
          return
        }
        focusAt(moveMenuFocus(at >= 0 ? at : focus, buttons.length, event.key))
        return
      }
      if (event.key === 'Enter' || event.key === ' ') {
        if (document.activeElement === filter) return
        const at = buttons.indexOf(document.activeElement as HTMLElement)
        if (at >= 0) {
          event.preventDefault()
          buttons[at]!.click()
        }
      } else if (event.key === 'Tab') {
        close()
      }
    }
    const onOutside = (event: MouseEvent): void => {
      const target = event.target as Node | null
      // A press on the pill's own button toggles the menu itself (its click handler).
      if (target !== null && (element.contains(target) || (liveAnchor()?.contains(target) ?? false))) return
      close()
    }
    const close = (): void => {
      element.remove()
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('mousedown', onOutside, true)
      liveAnchor()?.setAttribute('aria-expanded', 'false')
      if (this.#menu?.element === element) this.#menu = null
      liveAnchor()?.closest('.fl-run-pill')?.classList.toggle('open', this.#panel.isOpen)
    }

    drawMain()
    // Fixed under the pill (above it when there is no room below), so a short
    // terminal panel never clips it. The pill sits at the header's right end,
    // so the menu's right edge lines up with the pill's.
    const anchorBox = anchor.getBoundingClientRect()
    document.body.appendChild(element)
    const width = element.getBoundingClientRect().width
    element.style.left = `${Math.max(4, Math.min(anchorBox.right - width, window.innerWidth - width - 4))}px`
    // The menu is never taller than the room it opens into: below the pill,
    // or above it when there is more room there. What does not fit scrolls
    // inside the menu instead of running off the window.
    const roomBelow = Math.max(0, window.innerHeight - anchorBox.bottom - 12)
    const roomAbove = Math.max(0, anchorBox.top - 12)
    const natural = element.getBoundingClientRect().height
    const above = natural > roomBelow && roomAbove > roomBelow
    const room = above ? roomAbove : roomBelow
    element.style.maxHeight = `${room}px`
    // Above: held by its bottom edge, so a redraw (the Docker answer arriving)
    // grows it upward and never over the pill.
    if (above) element.style.bottom = `${window.innerHeight - anchorBox.top + 4}px`
    else element.style.top = `${anchorBox.bottom + 4}px`
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('mousedown', onOutside, true)
    anchor.setAttribute('aria-expanded', 'true')
    this.#menu = { element, close }
    anchor.closest('.fl-run-pill')?.classList.add('open')
    // The first row (a new terminal) takes the keyboard.
    if (buttons.length > 0) focusAt(0)
    // Whose Docker data runs instead of this thread's: asked now, and the
    // menu's main face is drawn again when the answer changes it.
    this.#askDockerElsewhere(() => {
      if (this.#menu?.element !== element || filter !== null) return
      const at = focus
      drawMain()
      if (at >= 0 && buttons.length > 0) focusAt(Math.min(at, buttons.length - 1))
    })
  }

  async #loadSuggestions(): Promise<RunSuggestion[]> {
    if (this.#suggestions !== null) return this.#suggestions
    const run = this.#deps.api.run
    const scope = this.#scope
    if (run === undefined || scope === null) return []
    try {
      this.#suggestions = await run.suggest({ scope })
    } catch (error) {
      console.warn('flow: could not read the Launchpad suggestions', error)
      this.#suggestions = []
    }
    return this.#suggestions
  }

  /** A terminal tab was chosen: tuck the setup away, keeping its unsaved edits. */
  tuckSetup(): void {
    this.#panel.tuck()
    // The Manage containers panel is a look, not a draft: a chosen tab closes it.
    this.#compose.close()
  }

  #toggleSetup(): void {
    if (this.#panel.isOpen) {
      this.#panel.close()
      return
    }
    this.#openSetup()
  }

  /**
   * Open the setup page (or bring back a tucked one with its unsaved edits).
   * `addOnce`: with a new one-time action to fill in.
   */
  #openSetup(options: { addOnce?: boolean } = {}): void {
    if (this.#panel.isOpen || this.#panel.isTucked) {
      if (this.#panel.isTucked) this.#panel.untuck()
      if (options.addOnce === true) this.#panel.addOnceAction()
      this.#renderPill()
      return
    }
    const view = this.#view
    if (view === null) return
    this.#panel.open(view, { suggestions: this.#suggestions ?? [] })
    if (options.addOnce === true) this.#panel.addOnceAction()
    this.#renderPill()
    void this.#loadSuggestions().then((found) => {
      if (this.#panel.isOpen && this.#view === view) this.#panel.setSuggestions(found)
    })
  }

  /**
   * "Ask the agent to set it up": a message in this conversation, sent through
   * the composer like the chat cards' buttons, which the person can read and
   * interrupt. Null without a conversation — the button says why.
   */
  #askAgent(): (() => void) | null {
    const scope = this.#scope
    const view = this.#view
    if (scope === null || scope.threadId === null || view === null) return null
    const threadId = scope.threadId
    return () => {
      const scopeName = view.resolution.project.name || baseName(scope.rootPath)
      const names = view.resolution.places.map((place) => place.name)
      const found = this.#suggestions ?? []
      this.#panel.close()
      document.dispatchEvent(
        new CustomEvent('flow:send-prompt', { detail: { threadId, text: askAgentPrompt(scopeName, found, names) } }),
      )
    }
  }

  // ─── drawing ───────────────────────────────────────────────────────────────

  #renderPill(): void {
    const root = this.element
    // ALWAYS SHOWN (user decision 2026-11-24): the pill is the terminal header's
    // only way to open a terminal, so it stands even before a project has run
    // steps, or before they are read. What is missing shows up inside the menu.
    root.textContent = ''
    root.hidden = false
    root.classList.remove('set-up')

    const pill = document.createElement('div')
    pill.className = 'fl-run-pill'
    pill.setAttribute('role', 'group')
    pill.setAttribute('aria-label', RUN_STRINGS.launchpad)
    // Accent only while its menu or its setup is open (user decision 2026-11-15).
    pill.classList.toggle('open', this.#menu !== null || this.#panel.isOpen)
    // "Run ▾": new terminals, the one-time actions, Run all and Edit.
    const open = document.createElement('button')
    open.type = 'button'
    open.className = 'fl-run-pill-run'
    open.title = RUN_STRINGS.launchpadTitle
    open.setAttribute('aria-haspopup', 'menu')
    open.setAttribute('aria-expanded', String(this.#menu !== null))
    open.append(document.createTextNode(RUN_STRINGS.launchpad), icon('chevron-down', '10'))
    open.classList.toggle('active', this.#panel.isOpen)
    open.addEventListener('click', (event) => {
      event.stopPropagation()
      this.#toggleMenu(open)
    })
    open.addEventListener('keydown', (event) => {
      if ((event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') && this.#menu === null) {
        event.preventDefault()
        this.#toggleMenu(open)
      }
    })
    pill.appendChild(open)
    // Reload all and Stop all live in the menu (user decision 2026-11-15): the
    // pill is only its name and its chevron.
    root.append(pill)
  }
}


// ─── styles (Flow tokens only) ───────────────────────────────────────────────

let runStylesInjected = false

function injectRunStyles(): void {
  if (runStylesInjected) return
  runStylesInjected = true
  const style = document.createElement('style')
  style.textContent = `
    .fl-run-group { display: inline-flex; align-items: center; flex: none; gap: var(--fl-space-xs); padding-right: var(--fl-space-xs); }
    .fl-run-group[hidden] { display: none; }
    .fl-run-pill {
      display: inline-flex; align-items: center; gap: var(--fl-space-xs);
      height: 26px; padding: 0 8px;
      border: var(--fl-border-width) solid transparent;
      border-radius: var(--fl-radius-row);
      background: transparent;
      font-family: var(--fl-font-ui); font-size: 12px;
      white-space: nowrap;
    }
    /* Borderless like the header's other buttons (mockup option A, 2026-11-17). */
    .fl-run-pill:hover { background: var(--fl-color-surface-raised); }
    .fl-run-pill.open { border-color: var(--fl-color-accent); background: var(--fl-color-accent-muted); }
    .fl-run-pill-label, .fl-run-pill-run { font-weight: var(--fl-text-ui-weight-medium); color: var(--fl-color-text); }
    .fl-run-pill-run {
      display: inline-flex; align-items: center; gap: var(--fl-space-xs);
      border: none; background: transparent; padding: 0; cursor: pointer;
      font: inherit; font-weight: var(--fl-text-ui-weight-medium);
    }
    .fl-run-pill-run:hover, .fl-run-pill-run.active { color: var(--fl-color-accent); }
    .fl-run-pill-run:focus-visible { outline: 2px solid var(--fl-color-focus-ring); outline-offset: 2px; border-radius: var(--fl-radius-sm); }

    .fl-run-menu {
      position: fixed; z-index: 900; min-width: 280px; max-width: min(420px, calc(100vw - 8px));
      max-height: calc(100vh - 16px); overflow-y: auto; box-sizing: border-box;
      padding: var(--fl-space-xs); display: flex; flex-direction: column; gap: 1px;
      background: var(--fl-color-surface-raised); color: var(--fl-color-text);
      border: var(--fl-border-width) solid var(--fl-color-border); border-radius: var(--fl-radius-md);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
      font-family: var(--fl-font-ui); font-size: var(--fl-text-ui-size);
    }
    /* The menu scrolls as one; its sections keep their height instead of being squeezed. */
    .fl-run-menu > * { flex-shrink: 0; }
    .fl-run-menu-tabs {
      display: flex; gap: 2px; padding: 2px; margin: 2px 2px 6px;
      background: var(--fl-color-bg); border-radius: var(--fl-radius-md);
    }
    .fl-run-menu-tab {
      flex: 1 1 0; min-width: 0; display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      padding: 5px 6px; border: none; border-radius: var(--fl-radius-sm); background: transparent; cursor: pointer;
      font: inherit; font-size: var(--fl-text-caption-size); color: var(--fl-color-text-secondary); white-space: nowrap;
    }
    .fl-run-menu-tab:hover { color: var(--fl-color-text); }
    .fl-run-menu-tab.on { background: var(--fl-color-surface-selected); color: var(--fl-color-text); }
    .fl-run-menu-tab:focus-visible { outline: 2px solid var(--fl-color-focus-ring); outline-offset: -2px; }
    .fl-run-menu-tab-dot { width: 6px; height: 6px; border-radius: 50%; flex: none; }
    .fl-run-menu-tab-count {
      font-size: 10px; line-height: 14px; padding: 0 5px; border-radius: 999px;
      background: var(--fl-color-border); color: var(--fl-color-text-secondary);
    }
    /* One tab's rows. It keeps a steady height, so switching tabs does not make the menu jump. */
    .fl-run-menu-body { display: flex; flex-direction: column; gap: 1px; }
    .fl-run-menu-head-hint { text-transform: none; letter-spacing: 0; font-weight: 400; }
    .fl-run-menu-head.spaced { margin-top: var(--fl-space-xs); }
    .fl-run-menu.tabbed { min-width: 340px; }
    /* Not started: a hollow ring, like the mockup — a filled grey dot read as "something". */
    .fl-run-menu-dot.off { background: transparent; border: 1.5px solid var(--fl-color-text-secondary); box-sizing: border-box; }
    .fl-run-menu-foot { display: flex; align-items: center; gap: 2px; }
    .fl-run-menu-foot-main { flex: 1; min-width: 0; }
    .fl-run-menu-head {
      display: flex; align-items: center; justify-content: space-between;
      padding: var(--fl-space-xs) var(--fl-space-sm); color: var(--fl-color-text-secondary);
      font-size: var(--fl-text-caption-size); font-weight: var(--fl-text-ui-weight-medium);
      text-transform: uppercase; letter-spacing: 0.06em;
    }
    .fl-run-menu-group { padding: var(--fl-space-xs) var(--fl-space-sm) 0; color: var(--fl-color-text-secondary); font-size: var(--fl-text-caption-size); }
    .fl-run-menu-empty { padding: 0 var(--fl-space-sm) var(--fl-space-xs); color: var(--fl-color-text-secondary); font-size: var(--fl-text-caption-size); }
    .fl-run-menu-item {
      display: flex; align-items: center; gap: var(--fl-space-sm); width: 100%; min-height: 44px; box-sizing: border-box;
      padding: var(--fl-space-xs) var(--fl-space-sm); border: none; border-radius: var(--fl-radius-sm);
      background: transparent; color: var(--fl-color-text); text-align: left; cursor: pointer;
      font: inherit;
    }
    .fl-run-menu-item.small { min-height: 32px; }
    .fl-run-menu-item:hover:not(.disabled), .fl-run-menu-item:focus-visible { background: var(--fl-color-accent-muted); outline: none; }
    .fl-run-menu-item.disabled { opacity: 0.5; cursor: default; }
    .fl-run-menu-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }
    .fl-run-menu-pickrow { display: flex; align-items: center; min-width: 0; }
    .fl-run-menu-pickrow > .fl-run-menu-item { flex: 1; min-width: 0; padding-left: 4px; }
    .fl-run-menu-pick { flex: none; width: 13px; height: 13px; margin: 0 0 0 10px; accent-color: var(--fl-color-accent); cursor: pointer; }
    .fl-run-menu-pick:disabled { cursor: default; opacity: 0.6; }
    .fl-run-menu-grow { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .fl-run-menu-note { flex: none; color: var(--fl-color-text-secondary); font-size: var(--fl-text-caption-size); }
    .fl-run-menu-item.more { color: var(--fl-color-accent); }
    .fl-run-menu-item.more > fl-icon { color: var(--fl-color-text-secondary); }
    .fl-run-menu-shortcut { color: var(--fl-color-text-secondary); font-weight: normal; letter-spacing: 0; text-transform: none; }
    .fl-run-menu-back-head { justify-content: flex-start; gap: var(--fl-space-xs); }
    .fl-run-menu-back {
      display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; padding: 0;
      border: none; border-radius: var(--fl-radius-sm); background: transparent; color: var(--fl-color-text-secondary); cursor: pointer;
    }
    .fl-run-menu-back:hover, .fl-run-menu-back:focus-visible { background: var(--fl-color-accent-muted); color: var(--fl-color-text); outline: none; }
    .fl-run-menu-filter {
      margin: 0 var(--fl-space-xs) var(--fl-space-xs); padding: 5px var(--fl-space-sm); box-sizing: border-box;
      border: var(--fl-border-width) solid var(--fl-color-border); border-radius: var(--fl-radius-sm);
      background: var(--fl-color-bg); color: var(--fl-color-text); font: inherit;
    }
    .fl-run-menu-filter:focus { outline: none; border-color: var(--fl-color-accent); }
    /* Ten rows, then it scrolls. */
    .fl-run-menu-list { display: flex; flex-direction: column; gap: 1px; max-height: 330px; overflow-y: auto; }
    .fl-run-menu-item.once > fl-icon { color: var(--fl-color-accent); }
    .fl-run-menu-item.running > fl-icon { color: var(--fl-color-warning); }
    .fl-run-menu-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
    .fl-run-menu-name { display: inline-flex; align-items: center; gap: var(--fl-space-sm); font-weight: var(--fl-text-ui-weight-medium); }
    .fl-run-menu-detail { color: var(--fl-color-text-secondary); font-size: var(--fl-text-caption-size); }
    .fl-run-menu-command { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--fl-color-text-secondary); font-family: var(--fl-font-mono); font-size: var(--fl-text-mono-size); }
    .fl-run-menu-tag {
      padding: 0 var(--fl-space-xs); border-radius: var(--fl-radius-pill);
      border: var(--fl-border-width) solid var(--fl-color-warning); color: var(--fl-color-warning);
      font-size: var(--fl-text-caption-size); font-weight: normal; line-height: 1.4;
    }
    .fl-run-menu-divider { height: var(--fl-border-width); background: var(--fl-color-separator); margin: var(--fl-space-xs) 0; }
    .fl-run-menu-item.step { min-height: 28px; }
    .fl-run-menu-item.step.disabled { opacity: 1; }
    .fl-run-docker-head { gap: var(--fl-space-sm); }
    .fl-run-docker-label { display: inline-flex; align-items: center; gap: var(--fl-space-sm); }
    .fl-run-docker-pill {
      padding: 0 6px; border-radius: var(--fl-radius-pill); line-height: 1.6;
      background: color-mix(in srgb, var(--fl-color-success) 16%, transparent); color: var(--fl-color-success);
      font-weight: normal; letter-spacing: 0; text-transform: none;
    }
    .fl-run-docker-tools { display: inline-flex; align-items: center; gap: 2px; }
    .fl-run-docker-names {
      min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      color: var(--fl-color-text-secondary); font-weight: normal; letter-spacing: 0; text-transform: none;
    }
    .fl-run-docker-sentence {
      margin: 0; padding: 0 var(--fl-space-sm) var(--fl-space-xs);
      color: var(--fl-color-text-secondary); font-size: var(--fl-text-caption-size); line-height: 1.45;
    }
    .fl-run-menu-item.fl-run-docker-primary {
      width: auto; margin: 0 var(--fl-space-xs) var(--fl-space-xs); padding: 0 var(--fl-space-md);
      background: var(--fl-color-accent); color: var(--fl-color-on-accent, #fff);
      font-weight: var(--fl-text-ui-weight-medium);
    }
    .fl-run-menu-item.fl-run-docker-primary:hover, .fl-run-menu-item.fl-run-docker-primary:focus-visible {
      background: color-mix(in srgb, var(--fl-color-accent) 85%, var(--fl-color-text));
      outline: 2px solid var(--fl-color-focus-ring); outline-offset: 1px;
    }
    .fl-run-docker-tools .fl-run-icon-btn:focus-visible { outline: 2px solid var(--fl-color-focus-ring); outline-offset: 1px; }
    .fl-run-notice {
      display: flex; align-items: flex-start; gap: var(--fl-space-sm); margin: 2px var(--fl-space-xs);
      padding: var(--fl-space-sm); border-radius: var(--fl-radius-sm);
      border: var(--fl-border-width) solid var(--fl-color-border); background: var(--fl-color-bg);
      font-size: var(--fl-text-caption-size); line-height: 1.45; color: var(--fl-color-text);
    }
    .fl-run-notice.warning { border-color: color-mix(in srgb, var(--fl-color-warning) 45%, transparent); background: color-mix(in srgb, var(--fl-color-warning) 8%, var(--fl-color-bg)); }
    .fl-run-notice.error { border-color: color-mix(in srgb, var(--fl-color-error) 45%, transparent); background: color-mix(in srgb, var(--fl-color-error) 8%, var(--fl-color-bg)); }
    .fl-run-notice.warning .fl-run-notice-icon { color: var(--fl-color-warning); }
    .fl-run-notice.error .fl-run-notice-icon { color: var(--fl-color-error); }
    .fl-run-notice-icon { flex: none; margin-top: 2px; }
    .fl-run-notice-words { display: flex; flex-direction: column; align-items: flex-start; gap: var(--fl-space-xs); min-width: 0; }
    .fl-run-notice-title { font-weight: var(--fl-text-ui-weight-medium); }
    .fl-run-notice-lines {
      margin: 0; max-width: 100%; max-height: 120px; overflow: auto; box-sizing: border-box;
      padding: var(--fl-space-xs) var(--fl-space-sm); border-radius: var(--fl-radius-sm);
      background: var(--fl-color-surface); border: var(--fl-border-width) solid var(--fl-color-border);
      font-family: var(--fl-font-mono); font-size: var(--fl-text-mono-size); white-space: pre-wrap; word-break: break-word;
    }
    .fl-run-notice .fl-run-btn:focus-visible { outline: 2px solid var(--fl-color-focus-ring); outline-offset: 2px; }

    .fl-run-menu-item.dim { color: var(--fl-color-text-secondary); cursor: default; }
    .fl-run-menu-item.dim .fl-run-menu-note { color: var(--fl-color-text-tertiary, var(--fl-color-text-secondary)); }
    .fl-run-ask-overlay {
      position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center;
      background: rgba(0, 0, 0, 0.35);
    }
    .fl-run-ask {
      width: min(460px, calc(100vw - 32px)); box-sizing: border-box; padding: var(--fl-space-lg);
      display: flex; flex-direction: column; gap: var(--fl-space-sm);
      background: var(--fl-color-surface-raised); color: var(--fl-color-text);
      border: var(--fl-border-width) solid var(--fl-color-border); border-radius: var(--fl-radius-md);
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35); font-family: var(--fl-font-ui); font-size: var(--fl-text-ui-size);
    }
    .fl-run-ask-title { font-weight: var(--fl-text-ui-weight-medium); }
    .fl-run-ask-where { margin: 0; color: var(--fl-color-text-secondary); font-size: var(--fl-text-caption-size); }
    .fl-run-ask-command {
      margin: 0; padding: var(--fl-space-sm); border-radius: var(--fl-radius-sm); white-space: pre-wrap; word-break: break-all;
      background: var(--fl-color-bg); border: var(--fl-border-width) solid var(--fl-color-border);
      font-family: var(--fl-font-mono); font-size: var(--fl-text-mono-size);
    }
    .fl-run-ask:has(.fl-run-ask-command.script) { width: min(620px, calc(100vw - 32px)); }
    .fl-run-ask-command.script {
      max-height: 180px; overflow: auto; white-space: pre; word-break: normal; line-height: 1.55;
      background: var(--fl-color-surface);
    }
    .fl-run-ask-command.script.fl-run-script-view { display: flex; padding: 0; line-height: 20px; }
    .fl-run-script-view-gutter {
      position: sticky; left: 0; flex: none; padding: var(--fl-space-sm) 10px var(--fl-space-sm) var(--fl-space-sm);
      min-width: 36px; text-align: right; white-space: pre; user-select: none;
      color: var(--fl-color-text-secondary); background: var(--fl-color-surface);
      font-family: var(--fl-font-mono); font-size: var(--fl-text-mono-size); line-height: 20px;
    }
    .fl-run-script-view-code {
      flex: 1 0 auto; margin: 0; padding: var(--fl-space-sm) var(--fl-space-sm) var(--fl-space-sm) 4px; white-space: pre;
      font-family: var(--fl-font-mono); font-size: var(--fl-text-mono-size); line-height: 20px; color: var(--fl-color-text);
    }
    .fl-run-ask-command.script:focus-visible { outline: 2px solid var(--fl-color-focus-ring); outline-offset: 1px; }
    .fl-run-ask-actions { display: flex; justify-content: flex-end; gap: var(--fl-space-sm); margin-top: var(--fl-space-xs); }
    .fl-run-ask .fl-run-btn:focus-visible { outline: 2px solid var(--fl-color-focus-ring); outline-offset: 2px; }

    .fl-run-section { display: flex; flex-direction: column; gap: var(--fl-space-xs); }
    .fl-run-section + .fl-run-section { margin-top: var(--fl-space-md); }
    .fl-run-section-head { display: flex; flex-direction: column; gap: 2px; }
    .fl-run-section-name { font-weight: var(--fl-text-ui-weight-medium); }
    .fl-run-check { display: inline-flex; align-items: center; gap: var(--fl-space-xs); cursor: pointer; }
    .fl-run-check input { margin: 0; accent-color: var(--fl-color-accent); }
    .fl-run-pill-summary { color: var(--fl-color-text-secondary); }
    .fl-run-pill-btn, .fl-run-icon-btn {
      display: inline-flex; align-items: center; justify-content: center;
      width: 20px; height: 18px; padding: 0; border: none;
      border-radius: var(--fl-radius-sm); background: transparent;
      color: var(--fl-color-text-secondary); cursor: pointer;
    }
    .fl-run-pill-btn:hover, .fl-run-icon-btn:hover { background: var(--fl-color-surface-raised); color: var(--fl-color-text); }
    .fl-run-icon-btn:disabled { opacity: 0.35; cursor: default; background: transparent; }
    .fl-run-pill-setup {
      height: 18px; padding: 0 var(--fl-space-sm); border: none;
      border-radius: var(--fl-radius-sm); background: transparent;
      color: var(--fl-color-text-secondary);
      font-family: var(--fl-font-ui); font-size: var(--fl-text-caption-size); cursor: pointer;
    }
    .fl-run-pill-setup:hover { color: var(--fl-color-text); background: var(--fl-color-surface-raised); }
    .fl-run-pill-setup.active { background: var(--fl-color-accent); color: var(--fl-color-on-accent); }

    .fl-run-setup {
      position: absolute; inset: 0; z-index: 5;
      width: 100%; box-sizing: border-box; container-type: inline-size;
      display: block; padding: 0 var(--fl-space-lg); overflow-y: auto;
      background: var(--fl-color-bg);
      font-family: var(--fl-font-ui); font-size: var(--fl-text-ui-size); color: var(--fl-color-text);
    }
    .fl-run-page {
      max-width: 960px; margin: 0 auto; min-height: 100%; box-sizing: border-box;
      display: flex; flex-direction: column; gap: var(--fl-space-md); padding-top: var(--fl-space-lg);
    }
    .fl-run-setup-head { display: flex; align-items: flex-start; gap: var(--fl-space-sm); }
    .fl-run-practice {
      display: flex; align-items: center; flex-wrap: wrap; gap: var(--fl-space-sm);
      padding: var(--fl-space-sm) var(--fl-space-md); border-radius: var(--fl-radius-md);
      border: var(--fl-border-width) dashed var(--fl-color-border); background: var(--fl-color-accent-soft);
    }
    .fl-run-practice-text { flex: 1; min-width: 220px; font-size: var(--fl-text-caption-size); color: var(--fl-color-text-secondary); }
    .fl-run-setup-titles { display: flex; flex-direction: column; gap: 2px; }
    .fl-run-setup-title { font-weight: var(--fl-text-ui-weight-medium); font-size: var(--fl-text-ui-size); }
    .fl-run-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--fl-space-lg); align-items: start; }
    .fl-run-main, .fl-run-aside { display: flex; flex-direction: column; gap: var(--fl-space-sm); min-width: 0; }

    .fl-run-grow { flex: 1 1 auto; }
    .fl-run-muted { color: var(--fl-color-text-secondary); font-size: var(--fl-text-caption-size); margin: 0; }
    .fl-run-note { margin: 0; color: var(--fl-color-text-secondary); font-size: var(--fl-text-caption-size); line-height: 1.5; }
    .fl-run-label { color: var(--fl-color-text-secondary); font-size: var(--fl-text-caption-size); white-space: nowrap; }
    .fl-run-segment { display: inline-flex; flex: none; border: var(--fl-border-width) solid var(--fl-color-border); border-radius: var(--fl-radius-sm); overflow: hidden; }
    .fl-run-segment-btn {
      flex: none; height: 22px; padding: 0 var(--fl-space-sm); border: none; background: transparent;
      color: var(--fl-color-text-secondary); font-family: var(--fl-font-ui);
      font-size: var(--fl-text-caption-size); cursor: pointer; white-space: nowrap;
    }
    .fl-run-segment-btn + .fl-run-segment-btn { border-left: var(--fl-border-width) solid var(--fl-color-border); }
    .fl-run-segment-btn.active { background: var(--fl-color-accent-muted); color: var(--fl-color-text); }
    .fl-run-segment-btn:disabled { opacity: 0.45; cursor: default; }
    .fl-run-steps { display: flex; flex-direction: column; gap: var(--fl-space-xs); }
    .fl-run-card {
      display: flex; align-items: stretch; gap: var(--fl-space-sm);
      padding: var(--fl-space-sm);
      background: var(--fl-color-surface);
      border: var(--fl-border-width) solid var(--fl-color-border);
      border-radius: var(--fl-radius-md);
    }
    .fl-run-card:focus-within { border-color: var(--fl-color-accent); }
    .fl-run-card.dragging { opacity: 0.5; }
    .fl-run-card.skipped .fl-run-card-body { opacity: 0.55; }
    .fl-run-card-move { flex: none; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px; }
    .fl-run-card-body { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: var(--fl-space-xs); }
    .fl-run-card-line { display: flex; align-items: center; gap: var(--fl-space-sm); min-width: 0; }
    .fl-run-card-line.small { flex-wrap: wrap; row-gap: var(--fl-space-xs); column-gap: var(--fl-space-md); }
    .fl-run-card-tools { flex: none; display: flex; align-items: center; gap: var(--fl-space-xs); align-self: flex-start; }
    .fl-run-toggle {
      flex: none; width: 30px; height: 16px; border-radius: 8px; position: relative; padding: 0; cursor: pointer;
      border: var(--fl-border-width) solid var(--fl-color-border); background: var(--fl-color-surface-raised);
      transition: background var(--fl-transition-fast), border-color var(--fl-transition-fast);
    }
    .fl-run-toggle-knob {
      position: absolute; top: 1px; left: 1px; width: 12px; height: 12px; border-radius: 50%;
      background: var(--fl-color-text-secondary); transition: transform var(--fl-transition-fast), background var(--fl-transition-fast);
    }
    .fl-run-toggle.on { background: var(--fl-color-accent); border-color: var(--fl-color-accent); }
    .fl-run-toggle.on .fl-run-toggle-knob { transform: translateX(14px); background: #fff; }
    .fl-run-toggle:hover { border-color: var(--fl-color-focus-ring); }
    .fl-run-inline { display: inline-flex; align-items: center; gap: var(--fl-space-xs); min-width: 0; }
    .fl-run-name { flex: 0 0 160px; width: 160px; font-weight: var(--fl-text-ui-weight-medium); }
    .fl-run-command { flex: 1 1 auto; width: 100%; }
    .fl-run-port { width: 72px; }
    .fl-run-skipped { color: var(--fl-color-text-secondary); font-size: var(--fl-text-caption-size); font-style: italic; }
    .fl-run-handle {
      flex: none; width: 8px; height: 14px; cursor: grab;
      background-image: radial-gradient(circle, var(--fl-color-text-secondary) 1px, transparent 1.2px);
      background-size: 4px 4px; opacity: 0.6;
    }
    .fl-run-handle.inert { cursor: default; opacity: 0.25; }
    .fl-run-input {
      height: 26px; box-sizing: border-box; padding: 0 var(--fl-space-sm); min-width: 0;
      background: var(--fl-color-bg); color: var(--fl-color-text);
      border: var(--fl-border-width) solid var(--fl-color-border); border-radius: var(--fl-radius-sm);
      font-family: var(--fl-font-ui); font-size: var(--fl-text-ui-size);
    }
    .fl-run-input.small { height: 22px; font-size: var(--fl-text-caption-size); padding: 0 var(--fl-space-xs); width: auto; max-width: 180px; }
    .fl-run-input.mono { font-family: var(--fl-font-mono); font-size: var(--fl-text-mono-size); }
    .fl-run-input:focus { outline: none; border-color: var(--fl-color-focus-ring); }
    .fl-run-input:disabled { opacity: 0.6; }
    .fl-run-chip {
      height: 24px; padding: 0 var(--fl-space-sm);
      border: var(--fl-border-width) solid var(--fl-color-border); border-radius: var(--fl-radius-pill);
      background: var(--fl-color-surface-raised); color: var(--fl-color-text);
      font-family: var(--fl-font-ui); font-size: var(--fl-text-caption-size); cursor: pointer;
    }
    .fl-run-chip.dashed { background: transparent; border-style: dashed; }
    .fl-run-chip:hover { border-color: var(--fl-color-accent); }
    .fl-run-add { align-self: flex-start; }
    .fl-run-suggested { display: flex; flex-direction: column; gap: var(--fl-space-xs); }
    .fl-run-suggested:empty { display: none; }
    .fl-run-section-title { color: var(--fl-color-text-secondary); font-size: var(--fl-text-caption-size); font-weight: var(--fl-text-ui-weight-medium); margin-top: var(--fl-space-xs); }
    .fl-run-suggest-list { display: flex; flex-direction: column; gap: 2px; }
    .fl-run-suggest-list.scroll { max-height: 280px; overflow-y: auto; }
    .fl-run-group-title { color: var(--fl-color-text-secondary); font-size: var(--fl-text-caption-size); font-weight: var(--fl-text-ui-weight-medium); padding: var(--fl-space-xs) 0 0; }
    .fl-run-suggest-row {
      display: flex; align-items: center; gap: var(--fl-space-sm);
      padding: var(--fl-space-xs) var(--fl-space-sm); border-radius: var(--fl-radius-sm);
      background: var(--fl-color-surface);
    }
    .fl-run-suggest-text { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
    .fl-run-suggest-command { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--fl-font-mono); font-size: var(--fl-text-mono-size); }
    .fl-run-added { white-space: nowrap; }
    .fl-run-link {
      align-self: flex-start; padding: 0; border: none; background: transparent;
      color: var(--fl-color-accent); font-family: var(--fl-font-ui); font-size: var(--fl-text-caption-size); cursor: pointer;
    }
    .fl-run-link:hover { text-decoration: underline; }
    .fl-run-link:disabled { color: var(--fl-color-text-secondary); cursor: default; text-decoration: none; }
    .fl-run-setup-foot { display: flex; flex-direction: column; gap: var(--fl-space-xs); }
    .fl-run-foot-text { display: flex; flex-direction: column; gap: 2px; color: var(--fl-color-text-secondary); font-size: var(--fl-text-caption-size); line-height: 1.45; }
    .fl-run-foot-actions { display: flex; align-items: center; flex-wrap: wrap; gap: var(--fl-space-sm); }
    .fl-run-saves-for { display: inline-flex; align-items: center; gap: var(--fl-space-xs); }
    .fl-run-error { color: var(--fl-color-error); }
    .fl-run-btn {
      flex: none; height: 28px; padding: 0 var(--fl-space-md);
      border: var(--fl-border-width) solid var(--fl-color-border); border-radius: var(--fl-radius-sm);
      background: transparent; color: var(--fl-color-text);
      font-family: var(--fl-font-ui); font-size: var(--fl-text-ui-size); cursor: pointer;
    }
    .fl-run-btn.small { height: 22px; padding: 0 var(--fl-space-sm); font-size: var(--fl-text-caption-size); }
    .fl-run-btn:hover { background: var(--fl-color-surface-raised); }
    .fl-run-btn.primary { background: var(--fl-color-accent); border-color: var(--fl-color-accent); color: var(--fl-color-on-accent); font-weight: var(--fl-text-ui-weight-medium); }
    .fl-run-btn:disabled { opacity: 0.45; cursor: default; }
    .fl-run-setup[hidden] { display: none; }
    .fl-run-step-hints { display: flex; flex-direction: column; gap: 1px; margin-left: 168px; }
    .fl-run-step-hints[hidden] { display: none; }
    .fl-run-hint {
      display: flex; align-items: baseline; gap: var(--fl-space-sm); min-width: 0; text-align: left;
      padding: 3px var(--fl-space-sm); border: none; border-radius: var(--fl-radius-sm);
      background: transparent; color: var(--fl-color-text); cursor: pointer; font-family: var(--fl-font-ui);
    }
    .fl-run-hint:hover, .fl-run-hint:focus-visible { background: var(--fl-color-surface-raised); outline: none; }
    .fl-run-hint-command { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--fl-font-mono); font-size: var(--fl-text-mono-size); }
    .fl-run-hint-source { flex: none; white-space: nowrap; }
    .fl-run-script { display: flex; flex-direction: column; gap: var(--fl-space-xs); min-width: 0; }
    .fl-run-editor {
      display: grid; grid-template-columns: auto minmax(0, 1fr); min-width: 0; overflow: hidden;
      background: var(--fl-color-bg); border: var(--fl-border-width) solid var(--fl-color-border); border-radius: var(--fl-radius-sm);
    }
    .fl-run-editor:focus-within { border-color: var(--fl-color-focus-ring); }
    .fl-run-editor-gutter {
      box-sizing: border-box; overflow: hidden; padding: 8px 8px 8px 12px; text-align: right; white-space: pre; user-select: none;
      border-right: var(--fl-border-width) solid var(--fl-color-border);
      color: var(--fl-color-text-secondary); opacity: 0.7;
      font: var(--fl-text-mono-size)/20px var(--fl-font-mono);
    }
    .fl-run-editor-code { position: relative; min-width: 0; }
    .fl-run-editor-colour, .fl-run-editor-input {
      box-sizing: border-box; margin: 0; padding: 8px 12px; white-space: pre; tab-size: 2;
      font: var(--fl-text-mono-size)/20px var(--fl-font-mono); letter-spacing: normal;
    }
    .fl-run-editor-colour { position: absolute; inset: 0; overflow: hidden; pointer-events: none; color: var(--fl-color-text); }
    .fl-run-editor-input {
      position: absolute; inset: 0; width: 100%; height: 100%; resize: none; overflow: auto;
      border: 0; outline: none; background: transparent; color: transparent; caret-color: var(--fl-color-text);
    }
    .fl-run-editor-input::selection { background: var(--fl-color-accent-muted); color: transparent; }
    .fl-run-sh-comment { color: var(--fl-color-text-secondary); font-style: italic; }
    .fl-run-sh-string { color: var(--fl-color-warning); }
    .fl-run-sh-keyword { color: var(--fl-color-accent); }
    .fl-run-sh-program { color: var(--fl-color-success); }
    .fl-run-sh-variable { color: var(--fl-color-accent); font-style: italic; }
    .fl-run-script-hint {
      display: flex; flex-wrap: wrap; justify-content: space-between; gap: var(--fl-space-sm);
      color: var(--fl-color-text-secondary); font-size: var(--fl-text-caption-size);
    }
    .fl-run-script-lines { white-space: nowrap; }
    .fl-run-editor-marks { position: absolute; left: 0; right: 0; top: 0; height: 0; pointer-events: none; }
    .fl-run-editor-mark {
      position: absolute; left: 0; right: 0; height: 20px;
      background: color-mix(in srgb, var(--fl-color-success) 16%, transparent);
      box-shadow: inset 3px 0 var(--fl-color-success);
    }
    .fl-run-editor.read-only .fl-run-editor-code, .fl-run-editor.read-only .fl-run-editor-gutter { opacity: 0.55; }
    .fl-run-command[readonly] { opacity: 0.55; }
    .fl-run-script-tail { display: inline-flex; align-items: center; gap: var(--fl-space-sm); margin-left: auto; }
    .fl-run-agent-btn {
      display: inline-flex; align-items: center; gap: 5px; height: 22px; padding: 0 var(--fl-space-sm);
      border: var(--fl-border-width) solid var(--fl-color-border); border-radius: var(--fl-radius-sm);
      background: var(--fl-color-surface); color: var(--fl-color-accent); cursor: pointer;
      font-family: var(--fl-font-ui); font-size: var(--fl-text-caption-size); white-space: nowrap;
    }
    .fl-run-agent-btn:hover { background: var(--fl-color-surface-raised); }
    .fl-run-agent-btn:disabled { color: var(--fl-color-text-secondary); opacity: 0.6; cursor: default; background: transparent; }
    .fl-run-card-line .fl-run-agent-btn { margin-left: auto; }
    .fl-run-agent-note {
      display: flex; flex-wrap: wrap; align-items: center; gap: var(--fl-space-sm);
      padding: 4px var(--fl-space-sm); border-radius: var(--fl-radius-sm);
      background: var(--fl-color-accent-muted); color: var(--fl-color-text); font-size: var(--fl-text-caption-size);
    }
    .fl-run-agent-note.written { background: color-mix(in srgb, var(--fl-color-success) 14%, transparent); }
    .fl-run-agent-dot {
      width: 7px; height: 7px; border-radius: 50%; background: var(--fl-color-accent); flex: none;
      animation: fl-run-agent-pulse 1.2s ease-in-out infinite;
    }
    @keyframes fl-run-agent-pulse { 50% { opacity: 0.3; } }
    @container (max-width: 520px) {
      .fl-run-step-hints { margin-left: 0; }
      .fl-run-card-line:not(.small) { flex-wrap: wrap; }
      .fl-run-name { flex: 1 1 100%; width: auto; }
    }
  `
  document.head.appendChild(style)
}
