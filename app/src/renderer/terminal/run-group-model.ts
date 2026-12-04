/**
 * THE LAUNCHPAD'S FACE — what the pill in the terminal tab bar says, what its
 * menu offers, what each step's (and each one-time action's) tab says, the
 * order the tabs stand in, and the ask before a one-time action runs. DOM-free so every sentence is testable (forbidden-pattern #12: no
 * command line, path or setting name in any of it — the commands a person
 * typed into a step are data, shown as data, never as advice).
 *
 * Main owns the Run (allowed-pattern #14); this only draws the state it reports.
 */
import {
  dockerStepKey,
  scriptLineCount,
  type ResolvedRunStep,
  type RunDockerElsewhere,
  type RunDockerSkipKind,
  type RunDockerNotice,
  type RunGroupState,
  type RunOnceState,
  type RunServiceTrouble,
  type RunStepState,
  type RunStepStatus,
  type RunSuggestion,
  type RunView,
} from '../../shared/run-setup'

// ─── strings ─────────────────────────────────────────────────────────────────

/** Every fixed sentence the Launchpad shows — scanned by the test for #12. */
export const RUN_STRINGS = {
  setUp: 'Set up run steps',
  setUpTitle: 'Choose the commands that start this project, and the ones you run now and then',
  launchpad: 'Run',
  launchpadTitle: 'Open a terminal, run a one-time action, or start every running step',
  run: 'Run',
  runTitle: 'Start every step, in order',
  runAll: 'Run all running steps',
  runAllGoing: 'Every running step has started',
  runAllNone: 'No running steps yet',
  menuOnce: 'Run once',
  noOnce: 'No one-time actions yet',
  addOnce: 'Add one',
  editLaunchpad: 'Edit run steps',
  asksFirst: 'asks first',
  onceRunningTitle: 'Running now. Press to show it.',
  onceRunTitle: 'Run this once, in its own tab',
  confirmCancel: 'Cancel',
  confirmRun: 'Run',
  confirmRunScript: 'Run script',
  bodyCommand: 'command',
  reloadAll: 'Reload all',
  reloadAllTitle: 'Restart every step, in order',
  stopAll: 'Stop all',
  stopAllTitle: 'End every step and free its ports',
  setup: 'Setup',
  setupTitle: 'Edit the run steps',
  reloadStep: 'Reload step',
  reloadStepTitle: 'Restart only this step',
  startStepTitle: 'Not started. Click to start this step.',
  startRunTitle: 'Not started. Click to start every running step.',
  stopped: 'Stopped',
  loading: 'Reading the run steps…',
  failedToRead: 'The run steps could not be read.',
  failedToAct: 'Flow could not reach the run steps. Nothing was changed.',
  failedToRunOnce: 'Flow could not run this action. Nothing was started.',
} as const

/** Every fixed sentence of the Run menu's Docker group — scanned by the test for #12. */
export const DOCKER_STRINGS = {
  heading: 'Docker',
  leftOut: 'Left out',
  pickOnTitle: 'Run all starts it. Untick to leave it out.',
  pickOffTitle: 'Run all leaves it out. Tick to put it back.',
  pickBusyTitle: 'Stop it first to leave it out.',
  localHeading: 'This computer',
  startSentence: "Starts every service of this thread's projects in Docker, with this thread's own data. Commands that do the same job don't start.",
  startDocker: 'Start Docker',
  startDockerTitle: "Start every Docker service of this thread. Commands that do the same job on this computer stop.",
  inDocker: 'Running in Docker',
  building: 'Building',
  skippedNoCode: 'Code not in this thread',
  skippedAwaiting: 'Waiting for your answer',
  skippedLocal: 'Runs on this computer',
  skippedUnreadable: 'Not started',
  codeAskUse: 'Use it and start',
  switchToThread: 'Switch to this thread',
  switchTitle: "Stop the other thread's Docker services and start this thread's own data",
  anotherThread: 'another thread',
  liveHere: "This thread's data",
  liveHereTitle: "The data running now is this thread's own.",
  reloadAllTitle: 'Restart every Docker service',
  stopAllTitle: 'Stop every Docker service',
  rebuildTitle: "Rebuild images and restart: builds every image again, even if its code hasn't changed",
  manage: 'Manage containers…',
  manageTitle: "See this thread's services and data, restart them, or reset the data",
  openDocker: 'Open Docker',
  resetData: 'Reset data…',
  showOutput: 'Show output',
  notRunningTitle: "Docker isn't running",
  notRunning: "The Docker services can't start until Docker is open. Press Start Docker again once it is.",
  portClash:
    'Two projects of this thread want the same port on this computer, so their Docker services were not started. Change the port in one of them, or remove one project from the thread.',
  stoppedRightAway:
    "This branch may use a different database version than the one this thread's data was made with. Its last lines:",
  stoppedRightAwayNoLines: "This branch may use a different database version than the one this thread's data was made with.",
  refusedTail: 'The services started anyway.',
} as const

const NUMBER_WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']

/** The line above "Switch to this thread": whose data runs now, by its title when this computer knows it. */
export function switchSentence(title: string | null): string {
  const who = title === null || title.trim() === '' ? DOCKER_STRINGS.anotherThread : `“${title.trim()}”`
  return `Running with the data of ${who}. Switching stops it and starts this thread's data.`
}

/** "four", "12" — small counts read as words in a sentence. */
export function countWord(n: number): string {
  return n >= 0 && n < NUMBER_WORDS.length ? NUMBER_WORDS[n] : String(n)
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many
}

/** "12 lines", "1 line". */
export function linesLabel(count: number): string {
  return `${count} ${plural(count, 'line', 'lines')}`
}

/** What a one-time action holds, as the Launchpad menu says it: "command", or "script · 12 lines". */
export function onceBodyLabel(step: Pick<ResolvedRunStep, 'body' | 'command'>): string {
  return step.body === 'script' ? `script · ${linesLabel(scriptLineCount(step.command))}` : RUN_STRINGS.bodyCommand
}

// ─── the pill ────────────────────────────────────────────────────────────────

export type RunPillMode = 'hidden' | 'set-up' | 'ready' | 'going' | 'stopped'

export interface RunPillFace {
  mode: RunPillMode
  /** The pill's short count — "4 running", "3 steps", "Stopped" — or null. */
  summary: string | null
  /** Hover sentence for the summary (what is waiting or failed). */
  summaryTitle: string
  /** The Run button is offered (nothing is going). */
  canRun: boolean
  /** Reload all / Stop all are offered (something has started). */
  canReload: boolean
  canStop: boolean
}

const GOING: ReadonlySet<RunStepStatus> = new Set(['starting', 'running', 'ready'])
const FAILED: ReadonlySet<RunStepStatus> = new Set(['blocked', 'timed-out'])

function isFailed(step: RunStepState): boolean {
  return FAILED.has(step.status) || (step.status === 'exited' && step.exitCode !== 0)
}

/** A running Docker service that went wrong after it was ready. */
function troubled(step: RunStepState): boolean {
  return step.trouble !== undefined && (step.status === 'ready' || step.status === 'running')
}

/** The tab's word for each trouble. */
export const TROUBLE_LABEL: Record<RunServiceTrouble, string> = {
  'out-of-memory': 'out of memory',
  unhealthy: 'not responding',
}

/** True once any step of the group has been started (or tried to). */
export function groupHasRun(state: RunGroupState | null): boolean {
  return state !== null && state.steps.some((step) => step.status !== 'idle' || step.terminalId !== null)
}

/**
 * The pill: `null` view (no Run for this panel — no project, older preload,
 * not read yet) hides it; a scope with no steps offers "Set up Launchpad".
 */
export function pillFace(view: RunView | null): RunPillFace {
  const hidden: RunPillFace = {
    mode: 'hidden',
    summary: null,
    summaryTitle: '',
    canRun: false,
    canReload: false,
    canStop: false,
  }
  if (view === null) return hidden
  const steps = view.state.steps.length > 0 ? view.state.steps : null
  const setupCount = view.resolution.steps.length
  // Every step turned off is still a setup — the pill offers Setup, not "Set up Run".
  const hasShared = (view.resolution.project.setup?.steps.length ?? 0) > 0
  if (steps === null && setupCount === 0 && !hasShared) {
    return { ...hidden, mode: 'set-up' }
  }
  const all = steps ?? []
  const going = all.filter((step) => GOING.has(step.status)).length
  const waiting = all.filter((step) => step.status === 'waiting').length
  const failed = all.filter(isFailed).length
  const troubledCount = all.filter(troubled).length
  const details: string[] = []
  if (waiting > 0) details.push(`${countWord(waiting)} ${plural(waiting, 'step is', 'steps are')} waiting`)
  if (failed > 0) details.push(`${countWord(failed)} ${plural(failed, 'step has', 'steps have')} stopped with a problem`)
  if (troubledCount > 0) details.push(`${countWord(troubledCount)} ${plural(troubledCount, 'step is', 'steps are')} running with a problem`)
  const summaryTitle = details.length === 0 ? '' : `${capitalize(details.join(', '))}.`

  if (view.state.active) {
    const parts = [`${going} running`]
    if (waiting > 0) parts.push(`${waiting} waiting`)
    if (failed > 0) parts.push(`${failed} failed`)
    if (troubledCount > 0) parts.push(`${troubledCount} with a problem`)
    return { mode: 'going', summary: parts.join(' · '), summaryTitle, canRun: false, canReload: true, canStop: true }
  }
  if (groupHasRun(view.state)) {
    const summary = failed > 0 ? `${RUN_STRINGS.stopped} · ${failed} failed` : RUN_STRINGS.stopped
    return { mode: 'stopped', summary, summaryTitle, canRun: true, canReload: true, canStop: false }
  }
  const count = Math.max(setupCount, all.length)
  return {
    mode: 'ready',
    summary: `${count} ${plural(count, 'step', 'steps')}`,
    summaryTitle: '',
    canRun: count > 0,
    canReload: false,
    canStop: false,
  }
}

function capitalize(text: string): string {
  return text.length === 0 ? text : text[0].toUpperCase() + text.slice(1)
}

// ─── a step's tab ────────────────────────────────────────────────────────────

/** The dot's meaning; the view maps each to a colour token. */
export type RunDotTone = 'ok' | 'busy' | 'bad' | 'off'

export interface RunStepTabFace {
  label: string
  tone: RunDotTone
  /** Set up but not started: dashed and italic. */
  pending: boolean
  tooltip: string
}

/** What one step's tab says. `name` is the step's own name (data). */
export function stepTabFace(step: RunStepState): RunStepTabFace {
  const name = step.name
  const face = (suffix: string | null, tone: RunDotTone, fallback: string, pending = false): RunStepTabFace => ({
    label: suffix === null ? name : `${name} · ${suffix}`,
    tone,
    pending,
    tooltip: step.detail ?? fallback,
  })
  if (troubled(step) && step.trouble !== undefined) {
    return face(TROUBLE_LABEL[step.trouble], 'bad', `“${name}” is running but has a problem.`)
  }
  switch (step.status) {
    case 'running':
      return face(null, 'ok', `“${name}” is running.`)
    case 'ready':
      return face(null, 'ok', `“${name}” is running and ready.`)
    case 'starting':
      return face('starting', 'busy', `“${name}” is starting.`)
    case 'waiting':
      return face('waiting', 'busy', `“${name}” is waiting.`)
    case 'blocked':
      if (step.notHere === true) return face("can't start", 'bad', `“${name}” can't start on this computer.`)
      return face('port busy', 'bad', `“${name}” was not started because its port is in use.`)
    case 'timed-out':
      return face('not ready', 'bad', `“${name}” did not become ready in time.`)
    case 'exited':
      return step.exitCode === 0
        ? face('finished', 'off', `“${name}” finished.`)
        : face(step.exitCode === null ? 'ended' : `ended (${step.exitCode})`, 'bad', `“${name}” ended.`)
    case 'stopped':
      return face('stopped', 'off', `“${name}” was stopped.`)
    case 'idle':
    default:
      return face('not started', 'off', `“${name}” has not started.`, true)
  }
}

// ─── a one-time action's tab ─────────────────────────────────────────────────

/** "2.4 s", "12 s", "3 min 5 s" — how long a one-time action ran. */
export function durationLabel(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0
  if (safe < 10_000) return `${(Math.round(safe / 100) / 10).toFixed(1)} s`
  const total = Math.round(safe / 1000)
  if (total < 60) return `${total} s`
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return seconds === 0 ? `${minutes} min` : `${minutes} min ${seconds} s`
}

export interface RunOnceTabFace {
  label: string
  tone: RunDotTone
  /** Finished cleanly: the tab shows a check. */
  finished: boolean
  tooltip: string
}

/** What a one-time action's tab says: running, finished (with how long), or ended with its code. */
export function onceTabFace(once: RunOnceState): RunOnceTabFace {
  const name = once.name
  const took = once.durationMs === null ? '' : ` in ${durationLabel(once.durationMs)}`
  if (once.status === 'running') {
    return { label: `${name} · running`, tone: 'busy', finished: false, tooltip: `“${name}” is running in ${once.projectName}.` }
  }
  if (once.status === 'stopped') {
    return { label: `${name} · stopped`, tone: 'off', finished: false, tooltip: `“${name}” was stopped.` }
  }
  if (once.exitCode === 0) {
    return { label: `${name} · finished`, tone: 'ok', finished: true, tooltip: `Finished${took}.` }
  }
  const code = once.exitCode === null ? '' : ` (${once.exitCode})`
  const after = once.durationMs === null ? '' : ` after ${durationLabel(once.durationMs)}`
  return {
    label: `${name} · ended${code}`,
    tone: 'bad',
    finished: false,
    tooltip: once.exitCode === null ? `Ended${after}.` : `Ended with code ${once.exitCode}${after}.`,
  }
}

/** The one-time action a terminal runs in this group, or null. */
export function onceOfTerminal(state: RunGroupState | null, terminalId: string | null): RunOnceState | null {
  if (state === null || terminalId === null) return null
  return (state.once ?? []).find((once) => once.terminalId === terminalId) ?? null
}

/** What clicking a step's tab that has no terminal does. */
export type PendingTabAction = 'start-run' | 'reload-step' | 'none'

export function pendingTabAction(step: RunStepState, state: RunGroupState): PendingTabAction {
  if (step.status === 'waiting' || step.status === 'starting') return 'none'
  // Its project is not on this computer: clicking can start nothing.
  if (step.notHere === true && groupHasRun(state)) return 'none'
  if (!groupHasRun(state)) return 'start-run'
  return 'reload-step'
}

export function pendingTabTooltip(step: RunStepState, state: RunGroupState): string {
  const action = pendingTabAction(step, state)
  if (step.notHere === true && step.detail !== null) return step.detail
  if (step.status === 'idle') {
    if (action === 'start-run') return RUN_STRINGS.startRunTitle
    if (action === 'reload-step') return RUN_STRINGS.startStepTitle
  }
  return stepTabFace(step).tooltip
}

// ─── tab order (note 9) ──────────────────────────────────────────────────────

/** Tab ids for a step that has no terminal yet. */
export const PENDING_TAB_PREFIX = 'run-step:'

export function pendingTabId(stepKey: string): string {
  return `${PENDING_TAB_PREFIX}${stepKey}`
}

export function stepKeyOfPendingTab(id: string): string | null {
  return id.startsWith(PENDING_TAB_PREFIX) ? id.slice(PENDING_TAB_PREFIX.length) : null
}

export type OrderedRunTab<T> =
  | { kind: 'step'; item: T; step: RunStepState }
  | { kind: 'pending'; step: RunStepState }
  | { kind: 'once'; item: T; once: RunOnceState }
  | { kind: 'plain'; item: T }

/**
 * Order the visible tabs: this scope's Run steps first, in step order (a step
 * with no terminal stands in as a pending tab), then its one-time actions'
 * tabs in the order they were first pressed (never pending: an action has a
 * tab only once it ran), then every other tab exactly as it was. A step whose
 * terminal exists but is not visible is left out.
 */
export function orderRunTabs<T>(
  visible: readonly T[],
  idOf: (item: T) => string,
  state: RunGroupState | null,
): Array<OrderedRunTab<T>> {
  if (state === null || (state.steps.length === 0 && (state.once ?? []).length === 0)) {
    return visible.map((item) => ({ kind: 'plain', item }))
  }
  const byId = new Map(visible.map((item) => [idOf(item), item]))
  const used = new Set<string>()
  const out: Array<OrderedRunTab<T>> = []
  for (const step of state.steps) {
    if (step.terminalId === null) {
      // A tab the person closed is gone, not a placeholder reading "stopped".
      if (step.status === 'stopped') continue
      out.push({ kind: 'pending', step })
      continue
    }
    const item = byId.get(step.terminalId)
    if (item === undefined) continue
    used.add(step.terminalId)
    out.push({ kind: 'step', item, step })
  }
  for (const once of state.once ?? []) {
    if (once.terminalId === null) continue
    const item = byId.get(once.terminalId)
    if (item === undefined || used.has(once.terminalId)) continue
    used.add(once.terminalId)
    out.push({ kind: 'once', item, once })
  }
  for (const item of visible) {
    if (!used.has(idOf(item))) out.push({ kind: 'plain', item })
  }
  return out
}

/** The step a terminal runs in this group, or null. */
export function stepOfTerminal(state: RunGroupState | null, terminalId: string | null): RunStepState | null {
  if (state === null || terminalId === null) return null
  return state.steps.find((step) => step.terminalId === terminalId) ?? null
}

// ─── the Launchpad menu ──────────────────────────────────────────────────────

export interface LaunchpadMenuItem {
  key: string
  name: string
  /** The person's own command or script — data. */
  command: string
  /** The small text under its name: "command", or "script · 12 lines". */
  detail: string
  /** It holds a script (run as one file). */
  script: boolean
  /** "asks first" is shown beside it. */
  asksFirst: boolean
  /** A run of it is going: pressing it shows its tab. */
  running: boolean
  /** Its project is not on this computer: it can't run. */
  disabled: boolean
  title: string
}

export interface LaunchpadMenuGroup {
  projectName: string
  items: LaunchpadMenuItem[]
}

export interface LaunchpadMenu {
  groups: LaunchpadMenuGroup[]
  /** No one-time action is turned on: the menu says so and offers to add one. */
  empty: boolean
  /** "Run all running steps": shown when there are running steps; disabled while they run. */
  runAll: { shown: boolean; disabled: boolean; title: string; summary: string }
  /** "Reload all": shown once the running steps have been started (moved here from the pill). */
  reloadAll: boolean
  /** "Stop all": shown while the running steps run (moved here from the pill). */
  stopAll: boolean
  /** The thread's Docker group, when its projects use their own data; null otherwise. */
  docker: DockerMenuGroup | null
  /** The steps that run on this computer — the Steps tab. */
  local: RunMenuStepRow[]
}

/** One running step as a row of the Run menu: dot, name, and its port or status. */
export interface RunMenuStepRow {
  key: string
  name: string
  tone: RunDotTone
  /** "port 5432", "Starting", "Stopped"… */
  note: string
  title: string
  /** Shown dimmed: it does not run here (its job runs in Docker, or the service does not start). */
  dim?: boolean
  /** Its tab, when it has one: pressing the row shows it. */
  terminalId: string | null
  /** The tick that says whether Run all starts it — kept on this computer for its project. */
  pick?: RunMenuPick
}

export interface RunMenuPick {
  on: boolean
  /** A step that is going cannot be left out until it stops. */
  disabled: boolean
  title: string
}

/** The tick of a step Run all starts. */
function pickOf(step: Pick<RunStepState, 'status'>): RunMenuPick {
  const busy = LIVE_STATUSES.has(step.status)
  return { on: true, disabled: busy, title: busy ? DOCKER_STRINGS.pickBusyTitle : DOCKER_STRINGS.pickOnTitle }
}

const LIVE_STATUSES: ReadonlySet<string> = new Set(['waiting', 'starting', 'running', 'ready'])

/** A step a person unticked: dimmed, with its tick off. */
function leftOutRow(key: string, name: string): RunMenuStepRow {
  return {
    key,
    name,
    tone: 'off',
    note: DOCKER_STRINGS.leftOut,
    title: DOCKER_STRINGS.pickOffTitle,
    terminalId: null,
    dim: true,
    pick: { on: false, disabled: false, title: DOCKER_STRINGS.pickOffTitle },
  }
}

/** A data step of the Docker group ("Update database"): its run and how it went. */
export interface DockerDataRow {
  key: string
  name: string
  tone: RunDotTone
  note: string
  terminalId: string | null
}

/** Something the Docker group says, in the reader's words. */
export interface DockerNoticeFace {
  key: string
  tone: 'warning' | 'error'
  /** A short bold line above the sentence, when there is one. */
  title: string | null
  sentence: string
  /** What Docker or the service printed — shown in a mono block, never as the sentence. */
  lines: string | null
  /** The button the notice offers. */
  action: 'open-docker' | 'reset' | 'show-output' | null
  /** The tab Show output opens: the failed command's own. */
  outputTerminalId?: string
}

export interface DockerMenuGroup {
  /**
   * Which face the section shows: `start` (nothing of this thread's runs),
   * `switch` (another thread's data runs in this project) or `running` (this
   * thread's services are going — the face with its services and tools).
   */
  mode: 'start' | 'switch' | 'running'
  /** The services by name ("db, redis, api"), beside the heading before they run. */
  serviceNames: string
  /** The line under the heading before the services run; null while they run. */
  sentence: string | null
  /** Start Docker / Switch to this thread — null while the services run. */
  primary: { label: string; title: string; icon: 'play' | 'sync' } | null
  /** The data running now is this thread's: the header's pill. */
  liveHere: boolean
  /** Reload all / Stop all of the Docker services. */
  canReload: boolean
  canStop: boolean
  services: RunMenuStepRow[]
  /** Services of the file that do not start, dimmed, each with a short why and the full sentence on hover. */
  skipped: RunMenuStepRow[]
  data: DockerDataRow[]
  notices: DockerNoticeFace[]
  /** "Manage containers…" is offered (the scope is a thread). */
  manage: boolean
}

/**
 * What the Launchpad menu offers: the conversation's one-time actions that
 * are turned on, grouped by the project they run in (first-seen order), then
 * "Run all running steps" and "Edit Launchpad". `dockerElsewhere` is whose
 * Docker data runs instead of this thread's, as main answered when the menu
 * opened (null: none, or not known yet).
 */
export function launchpadMenu(view: RunView | null, dockerElsewhere: RunDockerElsewhere | null = null): LaunchpadMenu {
  const once: readonly ResolvedRunStep[] = view?.resolution.once ?? []
  const states = new Map((view?.state.once ?? []).map((entry) => [entry.key, entry]))
  const groups: LaunchpadMenuGroup[] = []
  for (const step of once) {
    const running = states.get(step.key)?.status === 'running'
    const disabled = step.unavailable !== undefined
    const item: LaunchpadMenuItem = {
      key: step.key,
      name: step.name,
      command: step.command,
      detail: onceBodyLabel(step),
      script: step.body === 'script',
      asksFirst: step.confirm === true,
      running,
      disabled,
      title: disabled ? (step.unavailable ?? '') : running ? RUN_STRINGS.onceRunningTitle : RUN_STRINGS.onceRunTitle,
    }
    const group = groups.find((candidate) => candidate.projectName.toLowerCase() === step.projectName.toLowerCase())
    if (group !== undefined) group.items.push(item)
    else groups.push({ projectName: step.projectName, items: [item] })
  }
  const services = view?.resolution.steps.length ?? 0
  // Active only because Start Docker ran: Run all still starts the local steps.
  const stepStates = view?.state.steps ?? []
  const isGoing = (status: string): boolean => status === 'waiting' || status === 'starting' || status === 'running' || status === 'ready'
  const covered = new Set((view?.resolution.steps ?? []).filter((step) => step.coveredBy !== undefined).map((step) => step.key))
  const onlyDockerGoing =
    stepStates.some((step) => step.docker === undefined && !covered.has(step.key) && !isGoing(step.status)) &&
    stepStates.every((step) => !isGoing(step.status) || step.docker !== undefined)
  const active = (view?.state.active ?? false) && !onlyDockerGoing
  const face = pillFace(view)
  const docker = dockerMenuGroup(view, dockerElsewhere)
  return {
    groups,
    empty: groups.length === 0,
    runAll: {
      shown: services > 0,
      disabled: services === 0 || active,
      title: services === 0 ? RUN_STRINGS.runAllNone : active ? RUN_STRINGS.runAllGoing : RUN_STRINGS.runTitle,
      // Commands a Docker service does the job of run in Docker, not here.
      summary: runAllSummary(
        docker === null ? false : dockerCount(view),
        (view?.resolution.steps ?? []).filter((step) => step.docker === undefined && (docker === null || step.coveredBy === undefined)).length,
      ),
    },
    reloadAll: face.canReload,
    stopAll: face.canStop,
    docker,
    local: localStepRows(view),
  }
}

// ─── the Run menu's tabs ─────────────────────────────────────────────────────
//
// The menu grew to every section at once and ran off short windows. It is now
// one tab at a time — Commands, Docker, Terminal — with Run all and the other
// whole-Run actions in a footer every tab shares. Commands holds both kinds of
// command Flow runs for you, under two plain headings: the ones that keep
// running (Run all starts them) and the ones that run once and stop.

export type RunMenuTabId = 'commands' | 'docker' | 'terminal'

export const RUN_MENU_TAB_STRINGS = {
  commands: 'Commands',
  docker: 'Docker',
  terminal: 'Terminal',
  commandsTitle: 'The commands Flow runs for you',
  dockerTitle: "This thread's containers and their data",
  terminalTitle: 'Open a new terminal',
  keepRunning: 'Keep running',
  keepRunningHint: 'Run all starts these',
  runOnce: 'Run once',
  runOnceHint: 'Each runs, then stops',
  runAll: 'Run all',
  tabs: 'Run sections',
} as const

/** What Run all starts, beside it in the footer: "Docker and 4 commands", "1 command", "Docker". */
/** How many Docker services Run all starts, of how many the thread has (left-out ones counted). */
function dockerCount(view: RunView | null): { on: number; total: number } {
  const groups = view?.resolution.docker ?? []
  const on = groups.reduce((sum, group) => sum + group.services.length, 0)
  return { on, total: on + groups.reduce((sum, group) => sum + (group.leftOut?.length ?? 0), 0) }
}

/**
 * What Run all starts, beside it: "Docker and 3 commands", or "Docker 4 of 6
 * and 3 commands" when services were unticked. `docker` false: no Docker group.
 */
export function runAllSummary(docker: boolean | { on: number; total: number }, steps: number): string {
  const counted = steps === 0 ? '' : `${steps} ${steps === 1 ? 'command' : 'commands'}`
  const partial = typeof docker === 'object' && docker.on < docker.total
  const shown = typeof docker === 'object' ? docker.on > 0 : docker
  const name = partial && typeof docker === 'object' ? `Docker ${docker.on} of ${docker.total}` : 'Docker'
  if (shown && counted !== '') return `${name} and ${counted}`
  if (shown) return name
  return counted
}

export interface RunMenuTab {
  id: RunMenuTabId
  label: string
  title: string
  /** How many rows it holds, beside its name; null shows none. */
  count: number | null
  /** A state dot beside its name (Docker only); null shows none. */
  dot: RunDotTone | null
}

/** Docker's dot: its data running here, getting ready, or in trouble. */
function dockerTabDot(group: DockerMenuGroup): RunDotTone | null {
  if (group.notices.some((notice) => notice.tone === 'error')) return 'bad'
  if (group.services.some((service) => service.tone === 'busy')) return 'busy'
  if (group.liveHere) return 'ok'
  return null
}

/**
 * The tabs of the Run menu, in order. `menu` is null when the panel has no
 * Run (no project, not read yet, or not set up): only Terminal then — and a
 * single tab draws no tab bar.
 */
export function runMenuTabs(menu: LaunchpadMenu | null): RunMenuTab[] {
  const tabs: RunMenuTab[] = []
  if (menu !== null) {
    const commands = menu.local.length + menu.groups.reduce((sum, group) => sum + group.items.length, 0)
    tabs.push({ id: 'commands', label: RUN_MENU_TAB_STRINGS.commands, title: RUN_MENU_TAB_STRINGS.commandsTitle, count: commands > 0 ? commands : null, dot: null })
  }
  if (menu?.docker != null) {
    tabs.push({ id: 'docker', label: RUN_MENU_TAB_STRINGS.docker, title: RUN_MENU_TAB_STRINGS.dockerTitle, count: null, dot: dockerTabDot(menu.docker) })
  }
  tabs.push({ id: 'terminal', label: RUN_MENU_TAB_STRINGS.terminal, title: RUN_MENU_TAB_STRINGS.terminalTitle, count: null, dot: null })
  return tabs
}

/** The tab the menu opens on: the one used last when it is still there, else the first. */
export function pickRunMenuTab(tabs: readonly RunMenuTab[], last: RunMenuTabId | null): RunMenuTabId {
  if (last !== null && tabs.some((tab) => tab.id === last)) return last
  return tabs[0]?.id ?? 'terminal'
}

/** ArrowLeft / ArrowRight across the tabs, wrapping; the current tab when there is one tab. */
export function stepRunMenuTab(tabs: readonly RunMenuTab[], current: RunMenuTabId, key: 'ArrowLeft' | 'ArrowRight'): RunMenuTabId {
  const at = tabs.findIndex((tab) => tab.id === current)
  if (tabs.length === 0) return current
  if (at < 0) return tabs[0]!.id
  const next = key === 'ArrowRight' ? (at + 1) % tabs.length : (at - 1 + tabs.length) % tabs.length
  return tabs[next]!.id
}

// ─── the Run menu's Docker group ─────────────────────────────────────────────

/** The marker in a data step's key (main names them `<root>::docker-data:<id>`). */
export const DOCKER_DATA_KEY = '::docker-data:'

/** The port a step waits on, from its resolved step. */
function portOf(view: RunView, key: string): number | null {
  const ready = view.resolution.steps.find((candidate) => candidate.key === key)?.ready
  return ready?.kind === 'port' ? ready.port : null
}

/** A running step as a menu row: going with a port reads "port 5432", else its status. */
export function stepRow(step: RunStepState, port: number | null): RunMenuStepRow {
  const tab = stepTabFace(step)
  let note: string
  switch (step.status) {
    case 'running':
    case 'ready':
      note = port === null ? 'Running' : `port ${port}`
      break
    case 'starting':
      note = step.building === true ? DOCKER_STRINGS.building : 'Starting'
      break
    case 'waiting':
      note = 'Waiting'
      break
    case 'blocked':
      note = step.notHere === true ? "Can't start here" : "Didn't start"
      break
    case 'timed-out':
      note = 'Not ready'
      break
    case 'exited':
      note = step.offerReset === true ? 'Stopped right away' : step.exitCode === 0 ? 'Finished' : 'Stopped'
      break
    case 'stopped':
      note = 'Stopped'
      break
    case 'idle':
    default:
      note = 'Not started'
  }
  if (troubled(step) && step.trouble !== undefined) note = TROUBLE_NOTE[step.trouble]
  if (step.inDocker !== undefined && step.status === 'idle') {
    return { key: step.key, name: step.name, tone: 'off', note: DOCKER_STRINGS.inDocker, title: step.inDocker, terminalId: step.terminalId, dim: true }
  }
  // A Docker service not started yet shows the port it will answer on.
  if (step.docker !== undefined && step.status === 'idle' && step.terminalId === null && port !== null) note = `port ${port}`
  // A Docker step's detail can hold a service's last lines: the hover keeps
  // only the sentence before them.
  const title = splitDetail(tab.tooltip).sentence
  return { key: step.key, name: step.name, tone: tab.tone, note, title, terminalId: step.terminalId }
}

/**
 * A detail as a sentence and the lines that came with it. Main appends what
 * Docker printed after "Docker said:", and a service's last lines after the
 * first line break; neither is ever the sentence.
 */
export function splitDetail(detail: string): { sentence: string; lines: string | null } {
  const said = detail.indexOf('Docker said:')
  if (said >= 0) {
    const lines = detail.slice(said + 'Docker said:'.length).trim()
    return { sentence: detail.slice(0, said).trim(), lines: lines === '' ? null : lines }
  }
  const newline = detail.indexOf('\n')
  if (newline >= 0) {
    const lines = detail.slice(newline + 1).trim()
    return { sentence: detail.slice(0, newline).trim(), lines: lines === '' ? null : lines }
  }
  return { sentence: detail.trim(), lines: null }
}

const PORT_CLASH = /^(.+?) and (.+?) both use port (\d+)/

/** One notice of the Docker group in the reader's words. */
export function dockerNoticeFace(
  notice: RunDockerNotice,
  offerOpenDocker: boolean,
  index: number,
  outputTerminalId: string | null = null,
): DockerNoticeFace {
  const key = `${notice.kind}:${notice.projectRoot ?? ''}:${index}`
  const { sentence, lines } = splitDetail(notice.detail)
  switch (notice.kind) {
    case 'docker-unavailable':
      return offerOpenDocker
        ? { key, tone: 'warning', title: DOCKER_STRINGS.notRunningTitle, sentence: DOCKER_STRINGS.notRunning, lines: null, action: 'open-docker' }
        : { key, tone: 'warning', title: null, sentence, lines, action: null }
    case 'port-clash': {
      const match = PORT_CLASH.exec(notice.detail)
      if (match === null) return { key, tone: 'error', title: null, sentence, lines, action: null }
      return {
        key,
        tone: 'error',
        title: `${match[1]} and ${match[2]} both use port ${match[3]}`,
        sentence: DOCKER_STRINGS.portClash,
        lines: null,
        action: null,
      }
    }
    case 'migration-refused':
      return { key, tone: 'warning', title: null, sentence: `${sentence} ${DOCKER_STRINGS.refusedTail}`, lines, action: null }
    case 'switch-failed':
      return { key, tone: 'error', title: null, sentence, lines, action: null }
    case 'migration-failed':
      return outputTerminalId === null
        ? { key, tone: 'error', title: null, sentence, lines, action: null }
        : { key, tone: 'error', title: null, sentence, lines, action: 'show-output', outputTerminalId }
    case 'no-data-commands':
    case 'services-not-ready':
    default:
      return { key, tone: 'warning', title: null, sentence, lines, action: null }
  }
}

const TROUBLE_NOTE: Record<RunServiceTrouble, string> = {
  'out-of-memory': 'Out of memory',
  unhealthy: 'Not responding',
}

/** A running Docker service that went wrong after it was ready: what happened, in the Docker section. */
export function troubleFace(step: RunStepState): DockerNoticeFace | null {
  if (!troubled(step) || step.trouble === undefined) return null
  const split = step.detail === null ? null : splitDetail(step.detail)
  const outOfMemory = step.trouble === 'out-of-memory'
  return {
    key: `trouble:${step.key}`,
    tone: outOfMemory ? 'error' : 'warning',
    title: outOfMemory ? `${step.name} ran out of memory` : `${step.name} isn't responding`,
    sentence: split?.sentence ?? DOCKER_TROUBLE_FALLBACK[step.trouble],
    lines: split?.lines ?? null,
    action: null,
  }
}

const DOCKER_TROUBLE_FALLBACK: Record<RunServiceTrouble, string> = {
  'out-of-memory': "It ran out of memory, and part of it was stopped. Give Docker more memory in Docker Desktop's settings, then start this service again.",
  unhealthy: "It's running, but its health check keeps failing, so it may not answer.",
}

/** A Docker service that stopped right after starting: its last lines and Reset data. */
export function stoppedRightAwayFace(step: RunStepState): DockerNoticeFace {
  const lines = step.detail === null ? null : splitDetail(step.detail).lines
  return {
    key: `reset:${step.key}`,
    tone: 'error',
    title: `${step.name} stopped after it started`,
    sentence: lines === null ? DOCKER_STRINGS.stoppedRightAwayNoLines : DOCKER_STRINGS.stoppedRightAway,
    lines,
    action: 'reset',
  }
}

/**
 * The tab of the data command that failed in a project — the newest one that
 * exited with an error and whose tab is still open — or null.
 */
export function failedDataTab(once: readonly RunOnceState[], projectRoot: string | null): string | null {
  const failed = once.filter(
    (entry) =>
      entry.key.includes(DOCKER_DATA_KEY) &&
      (projectRoot === null || entry.projectRoot === projectRoot) &&
      entry.status === 'exited' &&
      entry.exitCode !== 0 &&
      entry.terminalId !== null,
  )
  return failed.at(-1)?.terminalId ?? null
}

function dataRow(once: RunOnceState): DockerDataRow {
  let note: string
  let tone: RunDotTone
  if (once.status === 'running') {
    note = 'Running'
    tone = 'busy'
  } else if (once.status === 'stopped') {
    note = 'Stopped'
    tone = 'off'
  } else if (once.exitCode === 0) {
    note = 'Done'
    tone = 'ok'
  } else {
    note = 'Failed'
    tone = 'bad'
  }
  return { key: once.key, name: once.name, tone, note, terminalId: once.terminalId }
}

const LIVE: ReadonlySet<RunStepStatus> = new Set(['starting', 'running', 'ready'])
/** A Docker service on its way up or up: the section shows its running face. */
const DOCKER_GOING: ReadonlySet<RunStepStatus> = new Set(['starting', 'waiting', 'running', 'ready'])

/**
 * The Docker section of the Run menu: present for a thread whose project has a
 * Compose file (never for the project itself — its Compose file runs as
 * written). Before this thread's services go, it says what Start Docker does,
 * or whose data a switch would stop, and offers the one button. Once they go:
 * its services (from the state, else the setup), the data steps that ran, and
 * whether this thread's data is the one running — a Docker service of this
 * scope going means it is, since starting is the switch. Notices show in
 * every face.
 */
export function dockerMenuGroup(view: RunView | null, elsewhere: RunDockerElsewhere | null = null): DockerMenuGroup | null {
  if (view === null || view.resolution.scope.threadId === null) return null
  const groups = view.resolution.docker ?? []
  if (groups.length === 0) return null
  const stateSteps = view.state.steps.filter((step) => step.docker !== undefined)
  const known = new Set(stateSteps.map((step) => step.key))
  const fromSetup: RunStepState[] = view.resolution.steps
    .filter((step) => step.docker !== undefined && !known.has(step.key))
    .map((step) => ({
      key: step.key,
      name: step.name,
      projectRoot: step.projectRoot,
      status: 'idle' as const,
      terminalId: null,
      exitCode: null,
      detail: null,
      docker: step.docker,
    }))
  const unticked = new Set(
    groups.flatMap((group) => (group.leftOut ?? []).map((service) => dockerStepKey(group.projectRoot, service))),
  )
  const steps = [...stateSteps, ...fromSetup].filter((step) => !unticked.has(step.key))
  const services = [
    ...steps.map((step) => ({ ...stepRow(step, portOf(view, step.key)), pick: pickOf(step) })),
    ...groups.flatMap((group) =>
      (group.leftOut ?? []).map((service) => leftOutRow(dockerStepKey(group.projectRoot, service), service)),
    ),
  ]
  const data = (view.state.once ?? []).filter((once) => once.key.includes(DOCKER_DATA_KEY)).map(dataRow)
  const notices: DockerNoticeFace[] = []
  const seen = new Set<string>()
  for (const [index, notice] of (view.state.dockerNotices ?? []).entries()) {
    const fingerprint = `${notice.kind}\u0000${notice.detail}`
    if (seen.has(fingerprint)) continue
    seen.add(fingerprint)
    notices.push(dockerNoticeFace(notice, view.state.offerOpenDocker === true, index, notice.kind === 'migration-failed' ? failedDataTab(view.state.once ?? [], notice.projectRoot) : null))
  }
  for (const step of stateSteps) if (step.offerReset === true && step.status === 'exited') notices.push(stoppedRightAwayFace(step))
  for (const step of stateSteps) {
    const face = troubleFace(step)
    if (face !== null) notices.push(face)
  }
  const started = stateSteps.some((step) => step.status !== 'idle' || step.terminalId !== null)
  const going = stateSteps.some((step) => LIVE.has(step.status))
  const running = stateSteps.some((step) => DOCKER_GOING.has(step.status))
  const skipped: RunMenuStepRow[] = groups.flatMap((group) =>
    group.unreadable.map((entry) => ({
      key: `${group.projectRoot}::skipped:${entry.service}`,
      name: entry.service,
      tone: 'off' as const,
      note: skippedNote(entry.kind),
      title: entry.reason,
      terminalId: null,
      dim: true,
    })),
  )
  const total = groups.reduce((sum, group) => sum + group.services.length + (group.leftOut?.length ?? 0) + group.unreadable.length, 0)
  const serviceNames = `${total} ${total === 1 ? 'service' : 'services'}`
  const mode: DockerMenuGroup['mode'] = running ? 'running' : elsewhere !== null && elsewhere.threadId !== view.resolution.scope.threadId ? 'switch' : 'start'
  return {
    mode,
    serviceNames,
    sentence: mode === 'running' ? null : mode === 'switch' ? switchSentence(elsewhere?.title ?? null) : DOCKER_STRINGS.startSentence,
    primary:
      mode === 'running'
        ? null
        : mode === 'switch'
          ? { label: DOCKER_STRINGS.switchToThread, title: DOCKER_STRINGS.switchTitle, icon: 'sync' }
          : { label: DOCKER_STRINGS.startDocker, title: DOCKER_STRINGS.startDockerTitle, icon: 'play' },
    liveHere: going,
    canReload: started,
    canStop: going,
    services,
    skipped,
    data,
    notices,
    manage: view.resolution.scope.threadId !== null,
  }
}

/** The short why beside a service that does not start. */
function skippedNote(kind: RunDockerSkipKind | undefined): string {
  switch (kind) {
    case 'no-code':
      return DOCKER_STRINGS.skippedNoCode
    case 'awaiting':
      return DOCKER_STRINGS.skippedAwaiting
    case 'local':
      return DOCKER_STRINGS.skippedLocal
    default:
      return DOCKER_STRINGS.skippedUnreadable
  }
}

/** A Docker service that runs another project of this thread, still waiting for the answer about which copy. */
export interface PendingCodeChoice {
  projectRoot: string
  service: string
  sourceRoot: string
  sourceName: string
}

/** The open questions before Start Docker (or Run all) can start everything. */
export function pendingCodeChoices(view: RunView | null): PendingCodeChoice[] {
  if (view === null || view.resolution.scope.threadId === null) return []
  return (view.resolution.docker ?? []).flatMap((group) =>
    group.codeChoices
      .filter((entry) => entry.choice === null)
      .map((entry) => ({ projectRoot: group.projectRoot, service: entry.service, sourceRoot: entry.sourceRoot, sourceName: entry.sourceName })),
  )
}

/** The words of the one-time question: which copy of another project a service runs. */
export function codeAskCopy(pending: PendingCodeChoice): { title: string; body: string; use: string; skip: string } {
  return {
    title: `${pending.service} runs ${pending.sourceName}'s code`,
    body: `This thread has its own ${pending.sourceName}. ${pending.service} will run that copy, so what you change in this thread is what it serves. Skip it and ${pending.sourceName} runs on this computer instead.`,
    use: DOCKER_STRINGS.codeAskUse,
    skip: `Skip ${pending.service}`,
  }
}

/** The steps that run on this computer (not in Docker), as menu rows. */
export function localStepRows(view: RunView | null): RunMenuStepRow[] {
  if (view === null) return []
  const byKey = new Map(view.state.steps.map((step) => [step.key, step]))
  return view.resolution.steps
    .filter((step) => step.docker === undefined)
    .map((step): RunMenuStepRow => {
      const state: RunStepState = byKey.get(step.key) ?? {
        key: step.key,
        name: step.name,
        projectRoot: step.projectRoot,
        status: 'idle',
        terminalId: null,
        exitCode: null,
        detail: null,
      }
      return { ...stepRow(state, step.ready?.kind === 'port' ? step.ready.port : null), pick: pickOf(state) }
    })
    .concat((view.resolution.leftOut ?? []).map((step) => leftOutRow(step.key, step.name)))
}

/** The menu's items in keyboard order (arrow keys move through them). */
export type LaunchpadMenuEntry =
  | { kind: 'once'; key: string }
  | { kind: 'add' }
  | { kind: 'run-all' }
  | { kind: 'reload-all' }
  | { kind: 'stop-all' }
  | { kind: 'edit' }

export function launchpadMenuEntries(menu: LaunchpadMenu): LaunchpadMenuEntry[] {
  const out: LaunchpadMenuEntry[] = []
  for (const group of menu.groups) for (const item of group.items) if (!item.disabled) out.push({ kind: 'once', key: item.key })
  if (menu.empty) out.push({ kind: 'add' })
  if (menu.runAll.shown && !menu.runAll.disabled) out.push({ kind: 'run-all' })
  if (menu.reloadAll) out.push({ kind: 'reload-all' })
  if (menu.stopAll) out.push({ kind: 'stop-all' })
  out.push({ kind: 'edit' })
  return out
}

/** The next focus index for an arrow key, wrapping. */
export function moveMenuFocus(current: number, count: number, key: 'ArrowDown' | 'ArrowUp' | 'Home' | 'End'): number {
  if (count <= 0) return -1
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  if (current < 0) return key === 'ArrowDown' ? 0 : count - 1
  return key === 'ArrowDown' ? (current + 1) % count : (current - 1 + count) % count
}

export interface RunOnceAsk {
  title: string
  where: string
  /** The command, or the WHOLE script — shown in full before anything runs. */
  command: string
  /** It is a script: shown in a scrolling block, and the button says "Run script". */
  script: boolean
  /** The button that runs it. */
  run: string
}

/**
 * The ask before a one-time action runs: its name, where it runs — the
 * conversation's checkout of its project, or the project's folder when it has
 * none — and the command itself, or the whole script.
 */
export function onceAsk(
  step: Pick<ResolvedRunStep, 'name' | 'projectName' | 'projectRoot' | 'cwd' | 'command' | 'body'>,
): RunOnceAsk {
  const checkout = step.cwd !== step.projectRoot
  const script = step.body === 'script'
  const what = script ? 'This script runs' : 'This runs'
  return {
    title: `Run “${step.name}”?`,
    where: checkout
      ? `${what} in ${step.projectName}, in this conversation's checkout:`
      : `${what} in ${step.projectName}, in its folder:`,
    command: step.command,
    script,
    run: script ? RUN_STRINGS.confirmRunScript : RUN_STRINGS.confirmRun,
  }
}

// ─── asking the agent ────────────────────────────────────────────────────────

/**
 * The message "Ask the agent to set it up" sends — a message in the person's
 * own conversation (not UI copy). The agent proposes; the person saves.
 */
export function askAgentPrompt(
  scopeName: string,
  found: readonly RunSuggestion[],
  projectNames: readonly string[] = [],
): string {
  const others = projectNames.filter((name) => name !== scopeName)
  const lines = [
    `Help me set up the Launchpad for ${scopeName}: the processes I start every working session, each in its own terminal, in one order.`,
    'Look at how this project is started locally and propose the steps. For each step give a name, the command, the project it runs in, and when it starts: right away, or after the step above — and whether that step counts as ready when a port answers or when a line appears in its output.',
    'Do not start anything; I will add the steps in the Launchpad myself.',
  ]
  if (others.length > 0) lines.splice(2, 0, `A step can also run in ${others.join(', ')}.`)
  if (found.length > 0) {
    lines.push('', 'Flow already found these commands:')
    for (const suggestion of found) lines.push(`- ${suggestion.command} (${suggestion.projectName}, ${suggestion.source})`)
  }
  return lines.join('\n')
}

// ─── the sidebar's running mark ──────────────────────────────────────────────

