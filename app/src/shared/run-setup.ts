/**
 * A PROJECT'S RUN SETUP — the steps that start it, the layers a person can
 * tweak them in, and the one merge of those layers. DOM-free and Node-free:
 * main and the renderer both import it.
 *
 * Every sentence in `problems` is shown to a person, so each is plain words
 * and names no path, command line or setting (forbidden-pattern #12).
 */

export type RunReady = { kind: 'port'; port: number } | { kind: 'line'; text: string }

export interface RunStep {
  id: string
  name: string
  command: string
  start: 'now' | 'after-previous'
  ready?: RunReady
  readyTimeoutMs?: number
  /** Turned off: kept in the setup for later, never started by Run. */
  disabled?: boolean
  /**
   * The NAME of the project this step runs in — the name the app shows, which
   * is the same on every computer (a folder path is not). Absent: the setup's
   * own project.
   */
  runsIn?: string
  /**
   * What the entry is. Absent (or 'service'): a step that keeps running and
   * starts with Run. 'once': a one-time action — never started by Run, run
   * only when a person presses it from the Launchpad menu. Absent on every
   * entry stored before one-time actions existed, so old data reads unchanged.
   */
  kind?: 'service' | 'once'
  /** One-time actions only: show the command and ask before running it. */
  confirm?: boolean
  /**
   * What `command` holds. Absent (or 'command'): one command line, as before.
   * 'script': a whole script — several lines, run as ONE file (never line by
   * line), its first line naming the program when it starts with `#!`. One-time
   * actions only. Older builds ignore the field and pass the text to the shell.
   */
  body?: RunBody
}

/** What a step's text is: one command line, or a whole script. */
export type RunBody = 'command' | 'script'

/** True for a one-time action — never started by Run. */
export function isOnceStep(step: Pick<RunStep, 'kind'>): boolean {
  return step.kind === 'once'
}

export interface RunSetup {
  version: 1
  steps: RunStep[]
}

/** One person's (or one conversation's) change to a shared step. `ready: null` removes the check. */
export interface RunTweak {
  command?: string
  /** What the tweak's `command` is; absent reads as a command line. Only read alongside `command`. */
  body?: RunBody
  skip?: boolean
  ready?: RunReady | null
}

export type RunLayer = 'shared' | 'personal' | 'conversation'

export interface RunScope {
  rootPath: string
  threadId: string | null
}

export function runScopeKey(scope: RunScope): string {
  return `${scope.rootPath}::${scope.threadId ?? ''}`
}

export interface ResolvedRunStep {
  /** `${projectRoot}::${id}` */
  key: string
  projectRoot: string
  projectName: string
  cwd: string
  id: string
  name: string
  command: string
  start: 'now' | 'after-previous'
  ready?: RunReady
  readyTimeoutMs: number
  from: { command: RunLayer; ready: RunLayer }
  /**
   * Set when the step cannot start where it runs — its project is not on this
   * computer. A plain sentence; the supervisor reports the step blocked with
   * it, and nothing (not even a forced Reload) starts it.
   */
  unavailable?: string
  /** Set on a one-time action (resolved into `RunResolution.once`, never into `steps`). */
  kind?: 'once'
  /** One-time actions only: ask before running. */
  confirm?: boolean
  /** Set (one-time actions only) when `command` is a whole script, run as one file. */
  body?: 'script'
  /**
   * Set on a step of a conversation's DOCKER GROUP: one Compose service of one
   * project, run with the conversation's own data and checkout. Never stored —
   * the store adds these on every resolve while the project has a Compose file —
   * so a Save never writes one into a setup.
   */
  docker?: RunDockerStepRef
  /**
   * Set on a step that runs on this computer when a service of the
   * conversation's Docker group does the same job — it publishes the step's
   * port, or has the step's name. Docker wins: while that service is going,
   * the step does not start. Never stored; added on every resolve.
   */
  coveredBy?: RunDockerCover
}

/** The Docker service that does a local step's job, and the port they share (null when they share a name). */
export interface RunDockerCover extends RunDockerStepRef {
  port: number | null
}

/** Which Compose service of which project a Docker-group step runs. */
export interface RunDockerStepRef {
  projectRoot: string
  service: string
}

/**
 * One project's Docker group in a conversation's Run: the Compose services
 * Flow runs with the conversation's own data. Plain words only in `unreadable`
 * and `notes` — they are shown as they are (forbidden-pattern #12).
 */
export interface RunDockerGroup {
  projectRoot: string
  projectName: string
  threadId: string
  /** Where the services run from: the conversation's checkout of the project. */
  checkout: string
  /** The services that are steps of the group, in the Compose file's order. */
  services: string[]
  /** The services among them that keep data in the conversation's own volumes. */
  dataServices: string[]
  /** The conversation's Docker volumes for this project. */
  volumes: string[]
  /**
   * Services of the file that do not start, each with why: Flow couldn't read
   * its settings (`unreadable`), its code folder is missing from this
   * checkout (`no-code`), the question about which copy of another project
   * it runs is open (`awaiting`), or a person chose to run that project on
   * this computer (`local`).
   */
  unreadable: Array<{ service: string; reason: string; kind?: RunDockerSkipKind }>
  /** Services a person unticked in the Run menu: Run all and Start Docker leave them out. Absent when none. */
  leftOut?: string[]
  /**
   * Services that run another project of this conversation (the file binds
   * that project's folder): whether they run the conversation's own copy of
   * it. `choice` null means nobody has answered yet; the service does not
   * start until someone does.
   */
  codeChoices: RunDockerCodeChoice[]
  /** Keys of hand-made steps the group replaced (they started one of the same services). */
  folded: string[]
  /** Sentences about what is shared whatever Flow does (a host folder, an outside volume). */
  notes: string[]
}

export type RunDockerSkipKind = 'unreadable' | 'no-code' | 'awaiting' | 'local'

/** One service that runs another project's code, and the answer about which copy. */
export interface RunDockerCodeChoice {
  service: string
  /** The project whose code it runs — another project of this conversation. */
  sourceRoot: string
  sourceName: string
  choice: 'use' | 'skip' | null
}

/** Something the Run's Docker group has to tell the person. */
export interface RunDockerNotice {
  /** The project it is about; null for the whole group. */
  projectRoot: string | null
  kind:
    | 'docker-unavailable'
    | 'port-clash'
    | 'switch-failed'
    | 'migration-refused'
    | 'migration-failed'
    | 'no-data-commands'
    | 'services-not-ready'
  detail: string
}

export type RunStepStatus =
  | 'idle'
  | 'waiting'
  | 'starting'
  | 'running'
  | 'ready'
  | 'exited'
  | 'stopped'
  | 'blocked'
  | 'timed-out'

export interface RunStepState {
  key: string
  name: string
  projectRoot: string
  status: RunStepStatus
  terminalId: string | null
  exitCode: number | null
  /** Plain-words reason, e.g. what the step is waiting for. */
  detail: string | null
  /** True when the project the step runs in is not on this computer — it cannot start at all. */
  notHere?: boolean
  /** Set on a Docker-group step: the service it runs. */
  docker?: RunDockerStepRef
  /**
   * Set on a step that runs on this computer while the Docker service that
   * does its job is going: a sentence saying so. The step does not start
   * until that service stops.
   */
  inDocker?: string
  /**
   * A Docker-group service that stopped right after a switch: `detail` holds
   * its last lines, and resetting the conversation's data is the way out
   * (an old volume a new image cannot read).
   */
  offerReset?: boolean
  /** A Docker-group service whose image is being built before the conversation's services start. */
  building?: boolean
  /**
   * A Docker-group service that was ready and then went wrong while still
   * running: it ran out of memory, or its health check fails. `detail` says
   * what happened and what to do.
   */
  trouble?: RunServiceTrouble
}

export type RunServiceTrouble = 'out-of-memory' | 'unhealthy'

/** Where a one-time action's run is: going, finished (any exit code), or its process was ended. */
export type RunOnceStatus = 'running' | 'exited' | 'stopped'

/** One run of a one-time action — it has a tab while this exists. */
export interface RunOnceState {
  key: string
  name: string
  projectRoot: string
  projectName: string
  status: RunOnceStatus
  terminalId: string | null
  exitCode: number | null
  /** How long it ran, once it ended; null while it runs. */
  durationMs: number | null
}

export interface RunGroupState {
  scopeKey: string
  /** A RUNNING step is going. One-time actions never make a group active. */
  active: boolean
  steps: RunStepState[]
  /** One-time actions that have a tab. Absent when there are none. */
  once?: RunOnceState[]
  /** What the Docker group has to say (Docker not running, a refused migration…). Absent when nothing. */
  dockerNotices?: RunDockerNotice[]
  /** Docker is not running: offering to open it is the way on. */
  offerOpenDocker?: boolean
}

export const DEFAULT_READY_TIMEOUT_MS = 60_000
export const MIN_READY_TIMEOUT_MS = 5_000
export const MAX_READY_TIMEOUT_MS = 10 * 60_000

export function clampReadyTimeout(ms: number | undefined): number {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return DEFAULT_READY_TIMEOUT_MS
  return Math.min(MAX_READY_TIMEOUT_MS, Math.max(MIN_READY_TIMEOUT_MS, Math.round(ms)))
}

export function emptyRunSetup(): RunSetup {
  return { version: 1, steps: [] }
}

// ─── scripts ─────────────────────────────────────────────────────────────────

/**
 * A script as it is kept: its inner lines and their indentation exactly as
 * written, with only the blank lines before the first line and the blank
 * space after the last one taken off. Windows line endings read as plain ones.
 */
export function normalizeScript(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .trimEnd()
}

/** How many lines a script has (an empty one has none). */
export function scriptLineCount(text: string): number {
  const script = normalizeScript(text)
  return script === '' ? 0 : script.split('\n').length
}

/** True when the text spans more than one line once blank edges are gone — a script, not a command. */
export function isMultiline(text: string): boolean {
  return normalizeScript(text).includes('\n')
}

/** True when a script names its own program on its first line. */
export function scriptHasShebang(script: string): boolean {
  return normalizeScript(script).startsWith('#!')
}

// ─── ids ─────────────────────────────────────────────────────────────────────

function slug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function uniqueId(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base
  let n = 2
  while (taken.has(`${base}-${n}`)) n += 1
  return `${base}-${n}`
}

export function newStepId(name: string, existingIds: Iterable<string>): string {
  return uniqueId(slug(name) || 'step', new Set(existingIds))
}

// ─── parse / serialize ───────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseReady(raw: unknown): { ready?: RunReady; problem?: string } {
  if (raw === undefined || raw === null) return {}
  if (!isRecord(raw)) return { problem: 'a ready check that could not be read' }
  if (raw.kind === 'port') {
    const port = raw.port
    if (typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535) {
      return { ready: { kind: 'port', port } }
    }
    return { problem: 'a ready check with a port that is not a valid number' }
  }
  if (raw.kind === 'line') {
    if (typeof raw.text === 'string' && raw.text.trim() !== '') {
      return { ready: { kind: 'line', text: raw.text } }
    }
    return { problem: 'a ready check with no text to wait for' }
  }
  return { problem: 'a ready check of an unknown kind' }
}

/** A project name far longer than any real one. */
const MAX_PROJECT_NAME = 256

/**
 * One stored step, or the sentence why it was left out. `keepId` keeps the id
 * as written (a Save's combined ids carry the project they are stored with);
 * otherwise it is made a slug, unique among `taken`.
 */
function parseStepEntry(
  entry: unknown,
  position: number,
  taken: Set<string>,
  problems: string[],
  keepId: boolean,
): RunStep | null {
  if (!isRecord(entry)) {
    problems.push(`Step ${position} could not be read and was left out.`)
    return null
  }
  const name = typeof entry.name === 'string' ? entry.name.trim() : ''
  if (name === '') {
    problems.push(`Step ${position} has no name and was left out.`)
    return null
  }
  let kind: 'service' | 'once' = 'service'
  if (entry.kind === 'once') kind = 'once'
  else if (entry.kind !== undefined && entry.kind !== null && entry.kind !== 'service') {
    // A kind this build does not know: running it as a step could start
    // something that was never meant to start with Run.
    problems.push(`The step "${name}" is of a kind this version of Flow can't run, so it was left out.`)
    return null
  }
  // A script keeps its lines and indentation; a command line is trimmed. A
  // running step never holds a script: it keeps its text and runs it as one
  // command, as a build that knows nothing of scripts would (and says so).
  // Any other value is read as a command, also as an older build would.
  const wantsScript = entry.body === 'script'
  const script = wantsScript && kind === 'once'
  const rawCommand = typeof entry.command === 'string' ? entry.command : ''
  const command = script ? normalizeScript(rawCommand) : rawCommand.trim()
  if (command === '') {
    problems.push(`The step "${name}" has nothing to run and was left out.`)
    return null
  }
  if (wantsScript && !script) {
    problems.push(`The step "${name}" holds a script, but only one-time actions run scripts, so it runs as one command.`)
  }
  // A one-time action never waits to be ready: its check (if any) is ignored.
  const parsedReady: { ready?: RunReady; problem?: string } = kind === 'once' ? {} : parseReady(entry.ready)
  if (parsedReady.problem !== undefined) {
    problems.push(`The step "${name}" has ${parsedReady.problem}, so it was left out.`)
    return null
  }
  let id: string
  if (keepId && typeof entry.id === 'string' && entry.id.trim() !== '' && entry.id.length <= MAX_STEP_REF && !taken.has(entry.id)) {
    id = entry.id
  } else {
    const wanted = typeof entry.id === 'string' && slug(entry.id) !== '' ? slug(entry.id) : slug(name) || 'step'
    id = uniqueId(wanted, taken)
  }
  taken.add(id)
  const step: RunStep = {
    id,
    name,
    command,
    start: kind === 'service' && entry.start === 'after-previous' ? 'after-previous' : 'now',
  }
  if (kind === 'once') {
    step.kind = 'once'
    if (entry.confirm === true) step.confirm = true
    if (script) step.body = 'script'
  }
  if (parsedReady.ready !== undefined) step.ready = parsedReady.ready
  if (entry.disabled === true) step.disabled = true
  if (entry.runsIn !== undefined && entry.runsIn !== null) {
    if (typeof entry.runsIn === 'string' && entry.runsIn.trim() !== '' && entry.runsIn.length <= MAX_PROJECT_NAME) {
      step.runsIn = entry.runsIn.trim()
    } else {
      problems.push(`The step "${name}" names a project it runs in that could not be read, so it runs in this project.`)
    }
  }
  if (kind === 'service' && typeof entry.readyTimeoutMs === 'number' && Number.isFinite(entry.readyTimeoutMs)) {
    step.readyTimeoutMs = clampReadyTimeout(entry.readyTimeoutMs)
  }
  return step
}

/** A combined step id far longer than any real one (a folder path plus a step id). */
const MAX_STEP_REF = 4096

export function parseRunSetup(text: string): { setup: RunSetup; problems: string[] } {
  const problems: string[] = []
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { setup: emptyRunSetup(), problems: ['The Launchpad could not be read, so it was treated as empty.'] }
  }
  if (!isRecord(raw) || !Array.isArray(raw.steps)) {
    return { setup: emptyRunSetup(), problems: ['The Launchpad has no list of steps, so it was treated as empty.'] }
  }
  const steps: RunStep[] = []
  const taken = new Set<string>()
  raw.steps.forEach((entry, index) => {
    const step = parseStepEntry(entry, index + 1, taken, problems, false)
    if (step !== null) steps.push(step)
  })
  return { setup: { version: 1, steps }, problems }
}

/**
 * A Save's combined step list, read defensively: every step re-checked like a
 * stored one, but its id kept as sent (it names where the step is stored).
 * Anything unreadable is left out; this never throws.
 */
export function parseRunSaveSteps(raw: unknown): RunStep[] {
  if (!Array.isArray(raw)) return []
  const steps: RunStep[] = []
  const taken = new Set<string>()
  raw.forEach((entry, index) => {
    const step = parseStepEntry(entry, index + 1, taken, [], true)
    if (step !== null) steps.push(step)
  })
  return steps
}

// ─── combined ids and the one order ──────────────────────────────────────────

/**
 * A step's reference across projects: the project it is stored with and its
 * id there. It is the step's id in a combined list, its key in a Run and its
 * entry in the one order kept on this computer.
 */
export function runStepRef(root: string, id: string): string {
  return `${root}::${id}`
}

/** The project and id a reference names, or null when it is not one. Ids never hold `::`. */
export function parseRunStepRef(ref: string): { root: string; id: string } | null {
  const at = ref.lastIndexOf('::')
  if (at <= 0 || at + 2 >= ref.length) return null
  return { root: ref.slice(0, at), id: ref.slice(at + 2) }
}

/**
 * The one order after a Save from one conversation: the references that
 * conversation could see are taken out, and its list goes back in, in its
 * order, where the first of them was (else at the end). Every other reference
 * keeps its place.
 */
export function mergeRunOrder(order: readonly string[], visible: ReadonlySet<string>, saved: readonly string[]): string[] {
  const savedSet = new Set(saved)
  let insertAt = -1
  const kept: string[] = []
  for (const ref of order) {
    if (visible.has(ref) || savedSet.has(ref)) {
      if (insertAt < 0) insertAt = kept.length
      continue
    }
    kept.push(ref)
  }
  if (insertAt < 0) insertAt = kept.length
  return [...kept.slice(0, insertAt), ...saved, ...kept.slice(insertAt)]
}

export function serializeRunSetup(setup: RunSetup): string {
  const steps = setup.steps.map((step) => {
    const out: Record<string, unknown> = {
      id: step.id,
      name: step.name,
      command: step.command,
      start: step.start,
    }
    if (step.kind === 'once') {
      out.kind = 'once'
      if (step.confirm === true) out.confirm = true
      if (step.body === 'script') out.body = 'script'
    }
    if (step.ready !== undefined && step.kind !== 'once') {
      out.ready = step.ready.kind === 'port' ? { kind: 'port', port: step.ready.port } : { kind: 'line', text: step.ready.text }
    }
    if (step.readyTimeoutMs !== undefined && step.kind !== 'once') out.readyTimeoutMs = step.readyTimeoutMs
    if (step.runsIn !== undefined && step.runsIn.trim() !== '') out.runsIn = step.runsIn.trim()
    if (step.disabled === true) out.disabled = true
    return out
  })
  return `${JSON.stringify({ version: 1, steps }, null, 2)}\n`
}

// ─── resolve ─────────────────────────────────────────────────────────────────

/**
 * A project a step can run in: one of the scope's projects — the
 * conversation's own, in its checkout when it has one. `root` is null for a
 * project that is named but not here (older data). `workspace` is no longer
 * produced: a step for a project outside the conversation never runs there.
 */
export interface RunPlace {
  name: string
  root: string | null
  /** Where its steps run: the conversation's checkout, else the project folder. Null with `root`. */
  cwd: string | null
  from: 'scope' | 'workspace'
}

/** The setup's own project with every layer read, and where its steps may run. */
export interface RunProjectInput {
  root: string
  name: string
  cwd: string
  setup: RunSetup | null
  personal: Record<string, RunTweak>
  conversation: Record<string, RunTweak>
}

/** The sentence a step gets when the project it runs in is not on this computer. */
export function notHereSentence(projectName: string): string {
  return `${projectName} is not on this computer, so this step can't start.`
}

function sameName(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase()
}

/** Where a step runs: the setup's own project, a place by name, or a sentence why it can't. */
export function placeOfStep(
  step: Pick<RunStep, 'runsIn'>,
  project: Pick<RunProjectInput, 'root' | 'name' | 'cwd'>,
  places: readonly RunPlace[],
): { root: string; name: string; cwd: string; unavailable?: string } {
  const wanted = step.runsIn
  if (wanted === undefined || wanted.trim() === '' || sameName(wanted, project.name)) {
    return { root: project.root, name: project.name, cwd: project.cwd }
  }
  const place = places.find((candidate) => candidate.root !== null && sameName(candidate.name, wanted))
  if (place !== undefined && place.root !== null) {
    return { root: place.root, name: place.name, cwd: place.cwd ?? place.root }
  }
  return { root: project.root, name: wanted, cwd: project.cwd, unavailable: notHereSentence(wanted) }
}

/**
 * Every entry of the setup that is turned on, with the layers merged and the
 * project it runs in resolved, in the setup's ONE order — running steps and
 * one-time actions alike. A step's key stays the setup's own project and the
 * step id, whichever project it runs in — tweaks follow it.
 */
function resolveEnabled(
  project: RunProjectInput,
  places: readonly RunPlace[],
  options: { keyOf?: (step: RunStep) => string },
): ResolvedRunStep[] {
  const resolved: ResolvedRunStep[] = []
  for (const step of project.setup?.steps ?? []) {
    const personal = project.personal[step.id]
    const conversation = project.conversation[step.id]
    // The nearest layer that SAYS something wins; a conversation's `skip: false` undoes a personal skip.
    const skip = conversation?.skip ?? personal?.skip ?? step.disabled ?? false
    if (skip) continue

    // The text and what it is travel together: the layer whose text wins says
    // whether it is a script (a tweak that says nothing holds a command line).
    let command = step.command
    let body: RunBody = step.body === 'script' ? 'script' : 'command'
    let commandFrom: RunLayer = 'shared'
    if (personal?.command !== undefined) {
      command = personal.command
      body = personal.body === 'script' ? 'script' : 'command'
      commandFrom = 'personal'
    }
    if (conversation?.command !== undefined) {
      command = conversation.command
      body = conversation.body === 'script' ? 'script' : 'command'
      commandFrom = 'conversation'
    }

    const once = isOnceStep(step)
    let ready: RunReady | undefined = once ? undefined : step.ready
    let readyFrom: RunLayer = 'shared'
    if (!once && personal?.ready !== undefined) {
      ready = personal.ready ?? undefined
      readyFrom = 'personal'
    }
    if (!once && conversation?.ready !== undefined) {
      ready = conversation.ready ?? undefined
      readyFrom = 'conversation'
    }

    const place = placeOfStep(step, project, places)
    const out: ResolvedRunStep = {
      key: options.keyOf?.(step) ?? `${project.root}::${step.id}`,
      projectRoot: place.root,
      projectName: place.name,
      cwd: place.cwd,
      id: step.id,
      name: step.name,
      command,
      start: once ? 'now' : step.start,
      readyTimeoutMs: clampReadyTimeout(step.readyTimeoutMs),
      from: { command: commandFrom, ready: readyFrom },
    }
    if (ready !== undefined) out.ready = ready
    if (place.unavailable !== undefined) out.unavailable = place.unavailable
    if (once) {
      out.kind = 'once'
      if (step.confirm === true) out.confirm = true
      // Only a one-time action runs a script; a running step's text is one command.
      if (body === 'script') out.body = 'script'
    }
    resolved.push(out)
  }
  return resolved
}

/**
 * The Run's steps: the setup's running steps, in its ONE order. One-time
 * actions are NEVER among them — Run, Reload all, the pending tabs and the
 * pill's counts all read this list (see `resolveOnceSteps`).
 */
export function resolveRunSteps(
  project: RunProjectInput,
  places: readonly RunPlace[] = [],
  options: { keyOf?: (step: RunStep) => string } = {},
): ResolvedRunStep[] {
  return resolveEnabled(project, places, options).filter((step) => step.kind !== 'once')
}

/** The setup's one-time actions that are turned on, in its order — what the Launchpad menu offers. */
export function resolveOnceSteps(
  project: RunProjectInput,
  places: readonly RunPlace[] = [],
  options: { keyOf?: (step: RunStep) => string } = {},
): ResolvedRunStep[] {
  return resolveEnabled(project, places, options).filter((step) => step.kind === 'once')
}

/**
 * Whether a one-time action should ask before running when it is first set
 * up: true for commands that change a database or its data — migrations,
 * schema pushes, seeds — or delete things: a volume, a table, a folder. A
 * script is read whole, every line. A person can always change it.
 */
export function confirmByDefault(command: string): boolean {
  const text = command.toLowerCase().replace(/\s+/g, ' ').trim()
  if (text === '') return false
  const patterns: RegExp[] = [
    /\balembic (upgrade|downgrade|stamp)\b/,
    /\bprisma (migrate|db (push|seed|execute))\b/,
    /\bdrizzle-kit (push|migrate|drop)\b/,
    /\bmanage\.py (migrate|flush|loaddata|sqlflush)\b/,
    /\bknex (migrate|seed)/,
    /\btypeorm\b.*\b(migration|schema:(sync|drop))/,
    /\bsequelize(-cli)? db:/,
    /\b(rails|rake|bin\/rails) db:/,
    /\b(db|database)[:_-]?(migrate|seed|reset|push|drop)\b/,
    /\b(migrate|migration|migrations)\b/,
    /\bseed(s|er|ing)?\b/,
    /\b(dbmate|goose|flyway|atlas) (up|down|migrate|apply|reset)\b/,
    /\bsupabase db (push|reset)\b/,
    // Deleting: containers with their volumes, tables, whole folders.
    /\bdown\b(?: -\S+)* (?:-v|--volumes)\b/,
    /\bdrop (table|database|schema)\b/,
    /\btruncate( table)?\b/,
    /\brm -(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r)\b/,
    /\bmigrate[-:_ ]reset\b/,
  ]
  return patterns.some((pattern) => pattern.test(text))
}

// ─── tweaks ──────────────────────────────────────────────────────────────────

/** A layer's tweaks to one project's steps, keyed by step id. */
export type RunTweaks = Record<string, RunTweak>

/** A conversation's tweaks: it can span projects, so they are keyed by project root first. */
export type RunTweaksByProject = Record<string, RunTweaks>

/**
 * Read stored tweaks defensively — they come from a database row or a settings
 * value an older or newer build may have written. Anything malformed is
 * dropped field by field; this never throws.
 */
export function parseRunTweaks(raw: unknown): RunTweaks {
  const out: RunTweaks = {}
  if (!isRecord(raw)) return out
  for (const [stepId, value] of Object.entries(raw)) {
    if (!isRecord(value) || stepId === '') continue
    const tweak: RunTweak = {}
    if (typeof value.command === 'string' && value.command.trim() !== '') {
      if (value.body === 'script') {
        tweak.command = normalizeScript(value.command)
        tweak.body = 'script'
      } else {
        tweak.command = value.command.trim()
      }
    }
    if (typeof value.skip === 'boolean') tweak.skip = value.skip
    if (value.ready === null) tweak.ready = null
    else if (value.ready !== undefined) {
      const parsed = parseReady(value.ready)
      if (parsed.ready !== undefined) tweak.ready = parsed.ready
    }
    if (Object.keys(tweak).length > 0) out[stepId] = tweak
  }
  return out
}

export function parseRunTweaksByProject(raw: unknown): RunTweaksByProject {
  const out: RunTweaksByProject = {}
  if (!isRecord(raw)) return out
  for (const [root, value] of Object.entries(raw)) {
    const tweaks = parseRunTweaks(value)
    if (root !== '' && Object.keys(tweaks).length > 0) out[root] = tweaks
  }
  return out
}

// ─── suggestions and the scope's resolution ─────────────────────────────────

/**
 * A command offered by the setup panel's "Suggested" list: one a project
 * declares in its files, or one the person (or the agent) has been running.
 */
export interface RunSuggestion {
  projectRoot: string
  projectName: string
  name: string
  command: string
  /**
   * Where it came from, as plain words: "package.json", "Procfile", "README",
   * "you ran it 6 times", "the agent started it"…
   */
  source: string
  /** 'usage' ranks above 'file'. Absent reads as 'file'. */
  kind?: 'usage' | 'file'
  /** Usage only: the higher, the sooner it is offered (count × recency). */
  score?: number
  /** What it suits: absent for a running step, 'once' for a one-time action. */
  use?: 'once'
}

/** One project of a scope with every layer read, as `resolve` answers it. */
export interface RunProjectLayers extends RunProjectInput {
  /** False when the project has no shared setup yet. */
  hasSharedSetup: boolean
  /** Plain sentences about steps of the shared setup that could not be read. */
  problems: string[]
}

export interface RunResolution {
  scope: RunScope
  scopeKey: string
  /**
   * The scope's main project, whose `setup` is the COMBINED list: every step
   * of every project of the scope, in the one order kept on this computer.
   * Each step's id is its reference (`runStepRef`) and its `runsIn` names the
   * project it runs in.
   */
  project: RunProjectLayers
  /**
   * Every project a step may run in, for the panel's "Runs in" choice: the
   * scope's projects only, the main project first.
   */
  places: RunPlace[]
  /** The Run's running steps — never a one-time action. */
  steps: ResolvedRunStep[]
  /** The one-time actions that are turned on, for the Launchpad menu. Absent from older builds. */
  once?: ResolvedRunStep[]
  /**
   * The conversation's Docker groups, one per project with a readable Compose
   * file. Their services are at the START of `steps` (data before the apps
   * that use it). Absent outside a conversation and for a project without one.
   */
  docker?: RunDockerGroup[]
  /** Commands a person unticked in the Run menu: Run all leaves them out. Absent when none. */
  leftOut?: ResolvedRunStep[]
}

// ─── the conversation's own data (the Docker group) ─────────────────────────

/**
 * Another conversation whose Docker data is running in a project of this
 * conversation — what the Run menu's Docker section says before a switch.
 * Read only when the menu opens (never on a broadcast). `title` is null when
 * this computer has no record of that conversation.
 */
export interface RunDockerElsewhere {
  threadId: string
  title: string | null
}

/** One service of a conversation's Docker data, as the Manage containers panel shows it. */
export interface RunThreadDataService {
  projectName: string
  service: string
  /** Docker's own word (running, exited, created…); null when it has no container yet. */
  state: string | null
}

/** One volume of a conversation's Docker data. */
export interface RunThreadDataVolume {
  projectName: string
  /** The project's own volume it stands in for, as the Compose file names it. */
  volume: string
  /** The service that keeps its data there, when one does. */
  service: string | null
  sizeBytes: number | null
}

/** What the Manage containers panel shows for one conversation. Plain words only in the sentences. */
export interface RunThreadData {
  threadId: string
  /** This conversation's data is the one running now (in any of its projects). */
  live: boolean
  services: RunThreadDataService[]
  volumes: RunThreadDataVolume[]
  /** Null when Docker did not say the size of at least one volume. */
  totalBytes: number | null
  /** Folders shared with the project and every conversation: their last name only. */
  sharedFolders: string[]
  /** Services that don't start in Docker for this conversation, each with why. */
  unreadable: Array<{ service: string; reason: string }>
  /** Set when Docker could not be asked: a plain sentence. */
  problem: string | null
}

/** What a panel action did: done, or a plain sentence why not. */
export interface RunThreadDataAnswer {
  ok: boolean
  detail?: string
}

/** One deleted conversation's Docker data that Flow kept, in one project. */
export interface RunKeptDataItem {
  /** The deleted conversation's id. Never shown. */
  threadId: string
  /** The project the data belongs to. Never shown. */
  projectRoot: string
  projectName: string
  /** The conversation's title when Flow still has it; null otherwise. */
  title: string | null
  volumes: Array<{ volume: string; sizeBytes: number | null }>
  /** Null when Docker did not say the size of at least one volume. */
  totalBytes: number | null
}

/** What the Storage page lists under "Data kept from deleted threads". */
export interface RunKeptData {
  dockerAvailable: boolean
  items: RunKeptDataItem[]
}

/** Opening Docker: did it open, and if not, a sentence for the person. */
export interface RunOpenDockerAnswer {
  ok: boolean
  detail: string
}

/**
 * What a Save writes: the scope's whole combined list, in order. A step's id
 * is its reference (`runStepRef`) when it is already stored, else a new id;
 * its `runsIn` names the project it runs in (absent: the main project). Main
 * splits it back into each project's own steps and the one order.
 */
export interface RunSaveChange {
  layer: 'shared'
  steps: RunStep[]
}

/** A scope that has a Run going — the sidebar's running mark. */
export interface RunScopeSummary {
  scopeKey: string
  rootPath: string
  threadId: string | null
  /** Steps whose process is going (or waiting to start). */
  running: number
}

/** Everything the Run group and its panel draw for one scope. */
export interface RunView {
  resolution: RunResolution
  state: RunGroupState
}

/** A Save's answer: the new view, or a plain sentence saying why nothing was saved. */
export type RunSaveAnswer = { ok: true; view: RunView } | { ok: false; reason: string }

/**
 * A script the agent wrote for one one-time action, delivered to the Launchpad
 * editor of ONE conversation. Never saved or run on its own: the person reviews
 * it in the editor and saves it.
 */
/** A project's Docker dev setup, as the settings page edits it (dev-setup.ts). */
export interface RunDevSetup {
  /** False when the project has no Compose file: there is nothing to set up. */
  available: boolean
  /** The saved text; empty when there is none. */
  text: string
}

/** What a check of a dev setup found, in plain words. */
export interface RunDevSetupCheck {
  ok: boolean
  sentence: string
  changed: string[]
  mounted: string[]
}

/** A dev setup the agent drafted, delivered to the settings page; nothing is saved. */
export interface RunDevSetupProposal {
  threadId: string
  /** The project's name as the agent gave it. */
  project: string
  text: string
}

export interface RunScriptProposal {
  threadId: string
  /** The one-time action's name, as the agent named it. */
  action: string
  script: string
}

/** The key of the step that runs one service of a project's Docker group — main and the Run menu share it. */
export function dockerStepKey(projectRoot: string, service: string): string {
  return `${projectRoot}::docker:${service}`
}

/** A step runs a command on this computer, or a Docker service — what the output's filter narrows to. */
export type RunStepKind = 'commands' | 'docker'
