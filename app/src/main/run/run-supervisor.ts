/**
 * THE RUN SUPERVISOR — the one owner of every Run (allowed-pattern #14). The
 * renderer and the agent send intents (start, reload, stop, apply); this
 * decides and reports each step's state.
 *
 *   - Steps start in order, each in its own terminal. A step that starts
 *     `after-previous` waits for the step above to be READY (its ready check
 *     passed) — or merely started, when that step has no check.
 *   - A step whose port is already answering before it starts is BLOCKED with
 *     a reason; Reload on it starts it anyway.
 *   - A step whose project is not on this computer is BLOCKED too, and no
 *     Reload — forced or not — starts it: there is nowhere to run it.
 *   - Reload all / Reload one / Stop all / apply a saved setup (start new,
 *     restart changed, stop removed, keep the rest).
 *   - One-time actions (`runOnce`) are never started by Run, Reload all or a
 *     saved setup: only a person pressing one. Each runs once in its own tab,
 *     which stays after it ends so its output can be read; pressing it again
 *     while it runs starts nothing (the caller shows its tab), and after it
 *     ended starts it again in a fresh tab. Stop all leaves it alone — ending
 *     a migration halfway is worse than letting it finish; closing its tab
 *     ends it (the terminal kills its process group).
 *   - A one-time action that holds a SCRIPT runs it as one file (see
 *     `run-script-files.ts`): the file is written just before its tab opens
 *     and removed when the run ends — it exits, is stopped, or its tab goes.
 *   - State is broadcast only when it CHANGED (allowed-pattern #17): changes
 *     inside one tick are coalesced, and a report identical to the last one
 *     is never sent.
 *
 * Nothing here runs a command until a person asks (NFR-5): a setup is only
 * read on `start`, `reload` and `apply`.
 *
 * A CONVERSATION'S DOCKER GROUP (`thread-docker.ts`). When a resolution
 * carries one, Run, Reload all and Start Docker (`startDocker`, the Run
 * menu's Docker section) are the SWITCH. Start Docker runs ONLY the group's
 * steps and leaves the steps on this computer as they are; Run and Reload all
 * start everything. Before the group's steps start, the Docker port refuses a port clash between projects, checks Docker
 * answers, stops whichever conversation's services are live and (re)creates
 * this one's containers. A refusal blocks only the group's steps, with its
 * sentence; local steps run as always. Once the group's services are ready,
 * its migrations (every Run) and seeds (new volumes only) run one after the
 * other in one-time tabs — each already decided by the guard; a refused one is
 * reported on the Run and never stops a service. A group service that stops
 * within twenty seconds of starting shows its last lines and offers a reset.
 *
 * Every dependency — the terminals, the setup store, the ready checks — is
 * injected; the tests drive fakes only and never spawn or signal a process
 * (forbidden-pattern #15).
 */
import type { TerminalInfo } from '../../shared/ipc-contract'
import {
  runScopeKey,
  type ResolvedRunStep,
  type RunDockerNotice,
  type RunGroupState,
  type RunOnceState,
  type RunReady,
  type RunResolution,
  type RunScope,
  type RunScopeSummary,
  type RunServiceTrouble,
  type RunStepKind,
  type RunStepState,
  type RunStepStatus,
} from '../../shared/run-setup'
import type { ReadyWait } from './ready-check'
import type { RunScriptFiles } from './run-script-files'
import { buildFailedSentence, buildProgressSentence, DOCKER_SENTENCE, EARLY_EXIT_MS, dockerKeyOf, dockerPlansOf, inDockerSentence, type DockerGroupPlan, type HealthWatch, type RunDockerPort, type ServiceHealthChange } from './thread-docker'

export interface RunTerminalPort {
  createUserTerminal(request: {
    rootId?: string
    cols: number
    rows: number
    owner?: { rootPath: string; threadId: string | null }
    command?: string
    cwd?: string
    title?: string
    run?: TerminalInfo['run']
  }): TerminalInfo
  /** Remove the tab; a run terminal's process group is hard-killed after a grace. */
  dispose(terminalId: string): void
  /** End the process but keep the tab (it shows the step's last output). */
  stopProcess(terminalId: string): boolean
  onExit(listener: (event: { terminalId: string; exitCode: number }) => void): () => void
  onRemoved(listener: (event: { terminalId: string }) => void): () => void
}

export interface RunReadyChecks {
  portInUse(port: number): Promise<boolean>
  waitForPort(port: number, timeoutMs: number): ReadyWait
  waitForLine(terminalId: string, text: string, timeoutMs: number): ReadyWait
  /** Resolves true once nothing answers on the port any more (or false at the limit). */
  waitPortFree(port: number, timeoutMs: number): Promise<boolean>
}

export interface RunSupervisorDeps {
  terminals: RunTerminalPort
  setups: { resolve(scope: RunScope): Promise<RunResolution> }
  ready: RunReadyChecks
  /**
   * Where a one-time action's script is written to run as one file. Required:
   * a supervisor built without it would have to run a script some other way.
   */
  scripts: Pick<RunScriptFiles, 'prepare' | 'remove'>
  /**
   * The Docker side of a conversation's own data. REQUIRED (allowed-pattern
   * #26): a supervisor without it would start a Docker group without first
   * stopping the live conversation or guarding its migrations.
   */
  docker: RunDockerPort
  /** Defer the coalesced report — `queueMicrotask` by default. */
  defer?: (fn: () => void) => void
  /** The clock, for how long a one-time action ran — `Date.now` by default. */
  now?: () => number
}

/** A one-time action asked for that this scope does not have (or cannot run here). */
export class RunOnceError extends Error {}

/** How long a reload waits for the old process to let go of its port. */
export const PORT_RELEASE_LIMIT_MS = 4_000
const TERMINAL_COLS = 120
const TERMINAL_ROWS = 32

interface Gate {
  promise: Promise<boolean>
  settled: boolean
  resolve(ok: boolean): void
}

function newGate(): Gate {
  let resolver: (ok: boolean) => void = () => undefined
  const gate: Gate = {
    promise: new Promise<boolean>((resolve) => {
      resolver = resolve
    }),
    settled: false,
    resolve: (ok) => {
      if (gate.settled) return
      gate.settled = true
      resolver(ok)
    },
  }
  return gate
}

interface StepRun {
  step: ResolvedRunStep
  status: RunStepStatus
  terminalId: string | null
  /** The process in `terminalId` has not exited. */
  alive: boolean
  exitCode: number | null
  detail: string | null
  /** Stop was asked for: the exit that follows reads as stopped, not as a failure. */
  stopping: boolean
  wait: ReadyWait | null
  /** Settles true when later steps may start, false when they may not. */
  gate: Gate
  /** Bumped by every launch and retirement, so a stale sequence never double-starts a step. */
  epoch: number
  /** Set when the Docker group was refused for this Run: the step stays blocked with this sentence. */
  refused: string | null
  /** When its process last started (for a Docker step's early exit). */
  launchedAt: number | null
  /** A Docker step that stopped right after a switch: a reset is the way out. */
  offerReset: boolean
  /** A Docker step whose image is being built by the switch. */
  building: boolean
  /** A ready Docker step that went wrong while running; cleared by any status change. */
  trouble: RunServiceTrouble | null
}

/** One run of a one-time action; it exists while its tab does. */
interface OnceRun {
  step: ResolvedRunStep
  terminalId: string
  alive: boolean
  status: RunOnceState['status']
  exitCode: number | null
  startedAt: number
  durationMs: number | null
  /** The script file this run executes, until it is removed (null: none, or removed already). */
  scriptFile: string | null
}

interface ScopeRun {
  scope: RunScope
  key: string
  steps: StepRun[]
  /** One-time actions with a tab, in the order they were first pressed. */
  once: OnceRun[]
  /** Bumped by Stop and Reload all: every sequence started before it stops at its next await. */
  generation: number
  /** The Docker plans of the resolution this Run started from, by project root. */
  dockerPlans: ReadonlyMap<string, DockerGroupPlan>
  /**
   * Bumped by every Start Docker: a switch started before it stops at its next
   * await. Separate from `generation`, so a Start Docker never cancels the
   * local steps' sequence.
   */
  dockerEpoch: number
  dockerNotices: RunDockerNotice[]
  offerOpenDocker: boolean
  lastReported: string | null
  reportQueued: boolean
  /** One container watch per project root, once a Docker step of it is ready. */
  healthWatches: Map<string, HealthWatch>
}

function newStepRun(step: ResolvedRunStep): StepRun {
  return {
    step,
    status: 'idle',
    terminalId: null,
    alive: false,
    exitCode: null,
    detail: null,
    stopping: false,
    wait: null,
    gate: newGate(),
    epoch: 0,
    refused: null,
    launchedAt: null,
    offerReset: false,
    building: false,
    trouble: null,
  }
}

function sameDefinition(a: ResolvedRunStep, b: ResolvedRunStep): boolean {
  return (
    a.command === b.command &&
    a.cwd === b.cwd &&
    a.start === b.start &&
    a.unavailable === b.unavailable &&
    a.readyTimeoutMs === b.readyTimeoutMs &&
    JSON.stringify(a.ready ?? null) === JSON.stringify(b.ready ?? null)
  )
}

function seconds(ms: number): number {
  return Math.round(ms / 1000)
}

function waitingSentence(ready: RunReady): string {
  return ready.kind === 'port' ? `Waiting for port ${ready.port} to answer.` : `Waiting for “${ready.text}” to appear.`
}

function timedOutSentence(ready: RunReady, timeoutMs: number): string {
  return ready.kind === 'port'
    ? `Port ${ready.port} did not answer within ${seconds(timeoutMs)} seconds.`
    : `“${ready.text}” did not appear within ${seconds(timeoutMs)} seconds.`
}

function portOf(step: ResolvedRunStep): number | null {
  return step.ready?.kind === 'port' ? step.ready.port : null
}

/** A group's state with every step idle — what a scope looks like before its first Run. */
export function idleGroupState(scopeKey: string, steps: ResolvedRunStep[]): RunGroupState {
  return {
    scopeKey,
    active: false,
    steps: steps.map((step) => ({
      key: step.key,
      name: step.name,
      projectRoot: step.projectRoot,
      status: 'idle',
      terminalId: null,
      exitCode: null,
      detail: step.unavailable ?? null,
      ...(step.unavailable !== undefined ? { notHere: true } : {}),
      ...(step.docker !== undefined ? { docker: { ...step.docker } } : {}),
    })),
  }
}

export class RunSupervisor {
  readonly #deps: RunSupervisorDeps
  readonly #defer: (fn: () => void) => void
  readonly #runs = new Map<string, ScopeRun>()
  readonly #owned = new Map<string, { run: ScopeRun; step: StepRun }>()
  readonly #ownedOnce = new Map<string, { run: ScopeRun; once: OnceRun }>()
  /** One-time actions whose script is being written (`scopeKey::stepKey`): a second press waits for nothing. */
  readonly #preparingOnce = new Set<string>()
  /** Scopes whose Start Docker is between its press and its switch. */
  readonly #startingDocker = new Set<string>()
  /** Data commands of a Docker group waiting for their tab's process to end. */
  readonly #onceWaiters = new Map<string, (exitCode: number | null) => void>()
  readonly #now: () => number
  readonly #listeners = new Set<(state: RunGroupState) => void>()
  readonly #unsubscribe: Array<() => void>
  #disposed = false

  constructor(deps: RunSupervisorDeps) {
    this.#deps = deps
    this.#defer = deps.defer ?? queueMicrotask
    this.#now = deps.now ?? Date.now
    this.#unsubscribe = [
      deps.terminals.onExit((event) => this.#onExit(event.terminalId, event.exitCode)),
      deps.terminals.onRemoved((event) => this.#onRemoved(event.terminalId)),
    ]
  }

  /** Listen for state changes (transitions only). Returns its own removal. */
  onUpdated(listener: (state: RunGroupState) => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  // ─── reading ───────────────────────────────────────────────────────────────

  state(scope: RunScope): RunGroupState {
    const run = this.#runs.get(runScopeKey(scope))
    return run === undefined ? { scopeKey: runScopeKey(scope), active: false, steps: [] } : this.#snapshot(run)
  }

  /** Which scopes have a Run going — the sidebar's running mark. */
  states(): RunScopeSummary[] {
    const out: RunScopeSummary[] = []
    for (const run of this.#runs.values()) {
      const running = run.steps.filter((step) => this.#isGoing(step)).length
      if (running > 0) out.push({ scopeKey: run.key, rootPath: run.scope.rootPath, threadId: run.scope.threadId, running })
    }
    return out
  }

  /** The terminal a step of a scope is shown in, or null. */
  terminalOf(scope: RunScope, stepKey: string): string | null {
    return this.#runs.get(runScopeKey(scope))?.steps.find((step) => step.step.key === stepKey)?.terminalId ?? null
  }

  // ─── intents ───────────────────────────────────────────────────────────────

  /** Run: start every step in order. A Run already going is left alone. */
  async start(scope: RunScope): Promise<RunGroupState> {
    const existing = this.#runs.get(runScopeKey(scope))
    if (existing !== undefined && this.#isActive(existing)) {
      // After Start Docker only the Docker group is going. Run all then starts
      // the local steps that are not, and leaves the containers alone — the
      // Run menu promises that Run all starts "the rest".
      const going = existing.steps.filter((step) => this.#isGoing(step))
      const idleLocal = existing.steps.filter((step) => step.step.docker === undefined && !this.#isGoing(step))
      if (idleLocal.length > 0 && going.every((step) => step.step.docker !== undefined)) {
        // A command unticked in the Run menu since this Run began is left out.
        const unticked = new Set(((await this.#deps.setups.resolve(scope)).leftOut ?? []).map((step) => step.key))
        if (this.#disposed || this.#runs.get(existing.key) !== existing) return this.state(scope)
        const rest = idleLocal.filter((step) => !unticked.has(step.step.key))
        if (rest.length > 0) {
          await Promise.all(rest.map((step) => this.#retire(existing, step)))
          if (this.#disposed || this.#runs.get(existing.key) !== existing) return this.state(scope)
          this.#launch(existing, rest, { force: false, waitSettledOnly: false })
        }
      }
      return this.#snapshot(existing)
    }
    const resolution = await this.#deps.setups.resolve(scope)
    return this.#begin(scope, resolution)
  }

  /** A fresh Run from a resolution: the switch first when it has a Docker group, then every step in order. */
  #begin(scope: RunScope, resolution: RunResolution): RunGroupState {
    const run = this.#replaceRun(scope, resolution)
    const plans = dockerPlansOf(resolution)
    if (plans.size === 0 || scope.threadId === null) {
      this.#launch(run, run.steps, { force: false, waitSettledOnly: false })
      return this.#snapshot(run)
    }
    run.dockerPlans = plans
    for (const step of run.steps) {
      if (step.step.docker !== undefined) this.#set(run, step, { status: 'starting', detail: DOCKER_SENTENCE.preparing })
    }
    void this.#switchThenLaunch(run, scope.threadId, run.steps).catch((error: unknown) => {
      console.warn('[Run] a Docker switch failed', error)
    })
    return this.#snapshot(run)
  }

  /**
   * Start Docker (the Run menu's Docker section; "Switch to this thread" is
   * the same press): the switch for the conversation's Docker group ONLY —
   * stop whichever conversation's services are live, (re)create this one's
   * containers, start its services, then its guarded data steps. The steps
   * that run on this computer are left exactly as they are. Nothing happens
   * for a scope without a conversation or without a Docker group, or while
   * this conversation's Docker services are already going.
   */
  /** `rebuild`: stop what runs, then build every image again with a fresh base image. */
  async startDocker(scope: RunScope, options: { rebuild?: boolean } = {}): Promise<RunGroupState> {
    const threadId = scope.threadId
    if (threadId === null) return this.state(scope)
    // A second press while the first is still resolving starts nothing.
    const key = runScopeKey(scope)
    if (this.#startingDocker.has(key)) return this.state(scope)
    this.#startingDocker.add(key)
    try {
      return await this.#startDockerNow(scope, threadId, options.rebuild === true)
    } finally {
      this.#startingDocker.delete(key)
    }
  }

  async #startDockerNow(scope: RunScope, threadId: string, rebuild = false): Promise<RunGroupState> {
    // Re-resolved, so the Compose file is read as it is now (FR-4).
    const resolution = await this.#deps.setups.resolve(scope)
    if (this.#disposed) return this.state(scope)
    const plans = dockerPlansOf(resolution)
    if (plans.size === 0) return this.state(scope)
    const run = this.#ensureRun(scope, resolution)
    const previous = run.steps.filter((step) => step.step.docker !== undefined)
    // A press while the services run starts nothing — except Rebuild, which
    // stops them on the way (#retire below).
    if (!rebuild && previous.some((step) => this.#isGoing(step))) return this.#snapshot(run)
    await Promise.all(previous.map((step) => this.#retire(run, step, { removeTab: true })))
    if (this.#disposed || this.#runs.get(run.key) !== run) return this.state(scope)
    const fresh = resolution.steps.filter((step) => step.docker !== undefined).map(newStepRun)
    // The group's services come first, as in a resolution; local steps keep
    // their state — and take the resolution's word on which Docker service
    // does their job.
    const covers = new Map(resolution.steps.map((step) => [step.key, step.coveredBy]))
    const local = run.steps.filter((step) => step.step.docker === undefined)
    for (const step of local) {
      const cover = covers.get(step.step.key)
      const { coveredBy: _old, ...rest } = step.step
      step.step = cover === undefined ? rest : { ...rest, coveredBy: cover }
    }
    // Start Docker means everything in Docker: a step on this computer that
    // does a started service's job stops first, so the two never fight over
    // a port or a queue.
    const started = new Set(fresh.map((step) => step.step.key))
    const replaced = local.filter((step) => step.step.coveredBy !== undefined && started.has(dockerKeyOf(step.step.coveredBy)) && this.#isGoing(step))
    await Promise.all(replaced.map((step) => this.#retire(run, step)))
    if (this.#disposed || this.#runs.get(run.key) !== run) return this.state(scope)
    run.steps = [...fresh, ...local]
    run.dockerPlans = plans
    run.dockerEpoch += 1
    run.dockerNotices = []
    run.offerOpenDocker = false
    for (const step of fresh) this.#set(run, step, { status: 'starting', detail: DOCKER_SENTENCE.preparing })
    void this.#switchThenLaunch(run, threadId, fresh, rebuild).catch((error: unknown) => {
      console.warn('[Run] a Docker switch failed', error)
    })
    return this.#snapshot(run)
  }

  /**
   * Reload all (no `stepKey`): stop every step, re-read the setup, start in
   * order again. Reload one: restart only that step; a blocked step (or
   * `force`) starts even though its port is in use.
   */
  async reload(scope: RunScope, stepKey?: string, force?: boolean): Promise<RunGroupState> {
    const run = this.#runs.get(runScopeKey(scope))
    if (stepKey === undefined) {
      if (run === undefined) return this.start(scope)
      run.generation += 1
      await Promise.all(run.steps.map((step) => this.#retire(run, step)))
      // Re-resolved, so the Compose file is read again (FR-4).
      const resolution = await this.#deps.setups.resolve(scope)
      return this.#begin(scope, resolution)
    }
    if (run === undefined) return this.state(scope)
    const step = run.steps.find((candidate) => candidate.step.key === stepKey)
    if (step === undefined) return this.#snapshot(run)
    // A Docker step whose group is not going may no longer own its
    // containers (another thread switched, or its data was emptied): it
    // starts again only through the switch, never attached to what exists.
    if (step.step.docker !== undefined && scope.threadId !== null && !run.steps.some((other) => other.step.docker !== undefined && this.#isGoing(other))) {
      return this.startDocker(scope)
    }
    const forced = force === true || step.status === 'blocked'
    await this.#retire(run, step)
    this.#launch(run, [step], { force: forced, waitSettledOnly: true })
    return this.#snapshot(run)
  }

  /**
   * Restart (or start, when they are stopped) only the commands, or only the
   * Docker services — what the output's filter shows. Docker goes through the
   * switch, as Start Docker does; the commands are read again, so a command
   * unticked in the Run menu stays out.
   */
  async reloadKind(scope: RunScope, kind: RunStepKind): Promise<RunGroupState> {
    if (kind === 'docker') {
      const run = this.#runs.get(runScopeKey(scope))
      if (run !== undefined) await Promise.all(run.steps.filter((step) => step.step.docker !== undefined).map((step) => this.#retire(run, step)))
      if (this.#disposed) return this.state(scope)
      return this.startDocker(scope)
    }
    const resolution = await this.#deps.setups.resolve(scope)
    if (this.#disposed) return this.state(scope)
    const run = this.#ensureRun(scope, resolution)
    const wanted = new Set(resolution.steps.filter((step) => step.docker === undefined).map((step) => step.key))
    const local = run.steps.filter((step) => step.step.docker === undefined && wanted.has(step.step.key))
    await Promise.all(local.map((step) => this.#retire(run, step)))
    if (this.#disposed || this.#runs.get(run.key) !== run) return this.state(scope)
    this.#launch(run, local, { force: false, waitSettledOnly: false })
    return this.#snapshot(run)
  }

  /** Stop only the commands, or only the Docker services; the others keep running. */
  stopKind(scope: RunScope, kind: RunStepKind): RunGroupState {
    const run = this.#runs.get(runScopeKey(scope))
    if (run === undefined) return this.state(scope)
    for (const step of run.steps) {
      if ((step.step.docker !== undefined) === (kind === 'docker')) this.#stopStep(run, step)
    }
    return this.#snapshot(run)
  }

  /**
   * Stop all (no `stepKey`): end every step's process (the tabs stay, showing
   * stopped). Stop one: end only that step's process — the rest keep running,
   * and a sequence still going is not cancelled (a step that waits on this one
   * is told it will not become ready, exactly as when it exits).
   */
  async stop(scope: RunScope, stepKey?: string): Promise<RunGroupState> {
    const run = this.#runs.get(runScopeKey(scope))
    if (run === undefined) return this.state(scope)
    if (stepKey !== undefined) {
      const step = run.steps.find((candidate) => candidate.step.key === stepKey)
      if (step !== undefined) this.#stopStep(run, step)
      return this.#snapshot(run)
    }
    run.generation += 1
    for (const step of run.steps) this.#stopStep(run, step)
    this.#clearDockerNotices(run)
    return this.#snapshot(run)
  }

  #stopStep(run: ScopeRun, step: StepRun): void {
    step.epoch += 1
    this.#cancelWait(step)
    if (step.alive && step.terminalId !== null) {
      step.stopping = true
      this.#deps.terminals.stopProcess(step.terminalId)
      this.#set(run, step, { status: 'stopped', detail: null })
    } else if (step.status === 'waiting' || step.status === 'starting') {
      this.#set(run, step, { status: 'idle', detail: null })
    }
    step.gate.resolve(false)
  }

  /**
   * A setup was saved: start new steps, restart changed ones, stop removed
   * ones, keep the rest running. A scope with no Run going only takes the new
   * step list — nothing starts.
   */
  async apply(scope: RunScope): Promise<RunGroupState> {
    const resolution = await this.#deps.setups.resolve(scope)
    const run = this.#runs.get(resolution.scopeKey)
    if (run === undefined) return idleGroupState(resolution.scopeKey, resolution.steps)
    const active = this.#isActive(run)
    const byKey = new Map(run.steps.map((step) => [step.step.key, step]))
    const toLaunch: StepRun[] = []
    const toRestart: StepRun[] = []
    const next = resolution.steps.map((definition) => {
      const old = byKey.get(definition.key)
      if (old === undefined) {
        const fresh = newStepRun(definition)
        toLaunch.push(fresh)
        return fresh
      }
      byKey.delete(definition.key)
      const changed = !sameDefinition(old.step, definition)
      old.step = definition
      if (changed) toRestart.push(old)
      return old
    })
    const removed = [...byKey.values()]
    run.steps = next
    await Promise.all(removed.map((step) => this.#retire(run, step, { removeTab: true })))
    if (active) {
      await Promise.all(toRestart.map((step) => this.#retire(run, step)))
      const launch = next.filter((step) => toLaunch.includes(step) || toRestart.includes(step))
      this.#launch(run, launch, { force: false, waitSettledOnly: false })
    }
    this.#report(run)
    return this.#snapshot(run)
  }

  /**
   * Run a one-time action once, in its own tab. Never started by anything
   * else. While a run of it is going nothing new starts (the caller shows its
   * tab); after it ended, it starts again in a fresh tab that replaces the old
   * one. Refused (RunOnceError) for an action this scope does not have, or
   * whose project is not on this computer.
   */
  async runOnce(scope: RunScope, stepKey: string): Promise<RunGroupState> {
    const resolution = await this.#deps.setups.resolve(scope)
    if (this.#disposed) return this.state(scope)
    const step = (resolution.once ?? []).find((candidate) => candidate.key === stepKey)
    if (step === undefined) throw new RunOnceError('That action is not part of this Launchpad any more.')
    if (step.unavailable !== undefined) throw new RunOnceError(step.unavailable)
    const run = this.#ensureRun(scope, resolution)
    // Checked after the await: two quick presses never start two copies.
    if (run.once.find((entry) => entry.step.key === stepKey)?.alive === true) return this.#snapshot(run)
    const preparing = `${run.key}::${stepKey}`
    if (this.#preparingOnce.has(preparing)) return this.#snapshot(run)

    // A script runs as one file: write it first, then hand the shell the file.
    let command = step.command
    let scriptFile: string | null = null
    if (step.body === 'script') {
      this.#preparingOnce.add(preparing)
      try {
        const prepared = await this.#deps.scripts.prepare(step.command)
        command = prepared.command
        scriptFile = prepared.file
      } catch {
        throw new RunOnceError('Flow could not get this script ready to run. Nothing was started.')
      } finally {
        this.#preparingOnce.delete(preparing)
      }
      if (this.#disposed) {
        if (scriptFile !== null) void this.#deps.scripts.remove(scriptFile)
        return this.state(scope)
      }
    }
    const existing = run.once.find((entry) => entry.step.key === stepKey)
    let info: TerminalInfo
    try {
      info = this.#deps.terminals.createUserTerminal({
        rootId: step.projectRoot,
        cols: TERMINAL_COLS,
        rows: TERMINAL_ROWS,
        owner: { rootPath: run.scope.rootPath, threadId: run.scope.threadId },
        command,
        cwd: step.cwd,
        title: step.name,
        run: { scopeKey: run.key, stepId: step.id, projectRoot: step.projectRoot },
      })
    } catch {
      if (scriptFile !== null) void this.#deps.scripts.remove(scriptFile)
      throw new RunOnceError('This action could not be started.')
    }
    const fresh: OnceRun = {
      step,
      terminalId: info.terminalId,
      alive: true,
      status: 'running',
      exitCode: null,
      startedAt: this.#now(),
      durationMs: null,
      scriptFile,
    }
    if (existing !== undefined) {
      // The old run's tab gives way to the new one, in the same place.
      this.#ownedOnce.delete(existing.terminalId)
      this.#releaseScript(existing)
      run.once[run.once.indexOf(existing)] = fresh
      this.#deps.terminals.dispose(existing.terminalId)
    } else {
      run.once.push(fresh)
    }
    this.#ownedOnce.set(info.terminalId, { run, once: fresh })
    this.#report(run)
    return this.#snapshot(run)
  }

  /**
   * Stop a conversation's Docker group everywhere: its group steps read
   * stopped, and every one of its services is stopped in Docker. Its volumes
   * stay. For archive (and any other caller that ends a conversation's run).
   */
  async stopThreadDocker(threadId: string): Promise<boolean> {
    this.#stopDockerStepsOf(threadId, null)
    return this.#deps.docker.stopThread(threadId)
  }

  /** Mark another conversation's Docker steps stopped (its services are about to be). */
  #stopDockerStepsOf(threadId: string, except: ScopeRun | null): void {
    for (const run of this.#runs.values()) {
      if (run === except || run.scope.threadId !== threadId) continue
      // Its switch, if one is still going, has lost the containers: its data
      // commands must not run.
      run.dockerEpoch += 1
      for (const step of run.steps) {
        if (step.step.docker !== undefined) this.#stopStep(run, step)
      }
      this.#clearDockerNotices(run)
    }
  }

  /**
   * The Docker notices describe the last start of this conversation's
   * containers. Once those containers stop, a notice about them is no longer
   * true, so the Docker tab shows only what is true now.
   */
  #clearDockerNotices(run: ScopeRun): void {
    if (run.dockerNotices.length === 0 && !run.offerOpenDocker) return
    run.dockerNotices = []
    run.offerOpenDocker = false
    this.#report(run)
  }

  /**
   * The switch: let the Docker port prepare this conversation's group, block
   * the group's steps with its sentence when it refused, start `launch` in
   * order (every step for Run, the group's alone for Start Docker), then run
   * the group's data commands once its services are ready.
   */
  async #switchThenLaunch(run: ScopeRun, threadId: string, launch: StepRun[], rebuild = false): Promise<void> {
    const generation = run.generation
    const epoch = run.dockerEpoch
    const stale = (): boolean =>
      this.#disposed || run.generation !== generation || run.dockerEpoch !== epoch || this.#runs.get(run.key) !== run
    const groups = [...run.dockerPlans.values()]
    const startedEarly = new Set<StepRun>()
    const prepared = await this.#deps.docker.prepare({
      threadId,
      groups,
      ...(rebuild ? { rebuild: true } : {}),
      beforeStop: (other) => this.#stopDockerStepsOf(other, run),
      onBuild: (projectRoot, service, building) => {
        if (stale()) return
        const step = run.steps.find((candidate) => candidate.step.docker?.projectRoot === projectRoot && candidate.step.docker.service === service)
        if (step === undefined || step.status !== 'starting') return
        step.building = building
        this.#set(run, step, { detail: building ? DOCKER_SENTENCE.building : DOCKER_SENTENCE.preparing })
      },
      onBuildProgress: (projectRoot, service, progress) => {
        if (stale()) return
        const step = run.steps.find((candidate) => candidate.step.docker?.projectRoot === projectRoot && candidate.step.docker.service === service)
        if (step === undefined || step.status !== 'starting' || !step.building) return
        this.#set(run, step, { detail: buildProgressSentence(progress) })
      },
      // What needs no image built starts now; the rest says what it waits for.
      onEarlyStart: (projectRoot, services) => {
        if (stale()) return
        const early: StepRun[] = []
        for (const step of launch) {
          const ref = step.step.docker
          if (ref?.projectRoot !== projectRoot || step.status !== 'starting') continue
          if (services.includes(ref.service)) {
            early.push(step)
            startedEarly.add(step)
            this.#set(run, step, { status: 'idle', detail: null })
          } else if (!step.building) {
            this.#set(run, step, { detail: DOCKER_SENTENCE.waitsForImages })
          }
        }
        if (early.length > 0) this.#launch(run, early, { force: false, waitSettledOnly: false })
      },
    })
    for (const step of run.steps) step.building = false
    if (stale()) return
    const ready = new Map<string, boolean>()
    if (!prepared.ok) {
      run.dockerNotices.push({ projectRoot: null, kind: prepared.kind, detail: prepared.detail })
      run.offerOpenDocker = prepared.offerOpenDocker
      for (const step of run.steps) if (step.step.docker !== undefined) step.refused = prepared.detail
    } else {
      for (const [projectRoot, outcome] of prepared.projects) {
        if (outcome.ok) {
          ready.set(projectRoot, outcome.newVolumes)
          // An image that didn't build: it and what needs it stay blocked, the rest start.
          const leftOut = outcome.leftOut ?? {}
          for (const step of run.steps) {
            const ref = step.step.docker
            if (ref?.projectRoot !== projectRoot) continue
            const sentence = leftOut[ref.service]
            if (sentence !== undefined) step.refused = sentence
          }
          for (const [service, sentence] of Object.entries(leftOut)) {
            if (sentence.startsWith(buildFailedSentence(service, 'others-start'))) {
              run.dockerNotices.push({ projectRoot, kind: 'switch-failed', detail: sentence })
            }
          }
          continue
        }
        run.dockerNotices.push({ projectRoot, kind: 'switch-failed', detail: outcome.detail })
        for (const step of run.steps) if (step.step.docker?.projectRoot === projectRoot) step.refused = outcome.detail
      }
    }
    for (const step of run.steps) {
      if (step.step.docker !== undefined && step.status === 'starting') this.#set(run, step, { status: 'idle', detail: null })
    }
    this.#report(run)
    this.#launch(run, launch.filter((step) => !startedEarly.has(step)), { force: false, waitSettledOnly: false })

    for (const [projectRoot, newVolumes] of ready) {
      const groupPlan = run.dockerPlans.get(projectRoot)
      if (groupPlan === undefined) continue
      // The data commands wait for what they run against — the data services
      // and the app — not for a slow front end that needs neither.
      const needed = new Set([...groupPlan.plan.dataServices, ...(groupPlan.plan.appService !== null ? [groupPlan.plan.appService] : [])])
      const steps = run.steps.filter(
        (step) =>
          step.step.docker?.projectRoot === projectRoot &&
          step.refused === null &&
          (needed.size === 0 || needed.has(step.step.docker.service)),
      )
      const oks = await Promise.all(steps.map((step) => step.gate.promise))
      if (stale()) return
      if (oks.some((ok) => !ok)) {
        this.#notice(run, { projectRoot, kind: 'services-not-ready', detail: DOCKER_SENTENCE.notReady })
        continue
      }
      const { items, notice } = await this.#deps.docker.dataCommands(groupPlan, newVolumes)
      if (stale()) return
      if (notice !== null) this.#notice(run, { projectRoot, kind: 'no-data-commands', detail: notice })
      for (const [index, item] of items.entries()) {
        if ('refused' in item) {
          // Reported, never run — and the services keep running.
          this.#notice(run, { projectRoot, kind: 'migration-refused', detail: item.refused })
          continue
        }
        const exitCode = await this.#runDataCommand(run, groupPlan, `${item.kind}-${index + 1}`, item.name, item.run)
        if (stale()) return
        if (exitCode !== 0) {
          this.#notice(run, { projectRoot, kind: 'migration-failed', detail: DOCKER_SENTENCE.migrationFailed })
          break
        }
      }
    }
  }

  #notice(run: ScopeRun, notice: RunDockerNotice): void {
    run.dockerNotices.push(notice)
    this.#report(run)
  }

  /** One data command in its own one-time tab; resolves with its exit code (null: its tab went first). */
  #runDataCommand(
    run: ScopeRun,
    groupPlan: DockerGroupPlan,
    id: string,
    name: string,
    command: { command: string; cwd: string },
  ): Promise<number | null> {
    const { group } = groupPlan
    const step: ResolvedRunStep = {
      key: `${group.projectRoot}::docker-data:${id}`,
      projectRoot: group.projectRoot,
      projectName: group.projectName,
      cwd: command.cwd,
      id: `docker-data:${id}`,
      name,
      command: command.command,
      start: 'now',
      readyTimeoutMs: 0,
      from: { command: 'shared', ready: 'shared' },
      kind: 'once',
    }
    let info: TerminalInfo
    try {
      info = this.#deps.terminals.createUserTerminal({
        rootId: step.projectRoot,
        cols: TERMINAL_COLS,
        rows: TERMINAL_ROWS,
        owner: { rootPath: run.scope.rootPath, threadId: run.scope.threadId },
        command: step.command,
        cwd: step.cwd,
        title: step.name,
        run: { scopeKey: run.key, stepId: step.id, projectRoot: step.projectRoot },
      })
    } catch {
      return Promise.resolve(null)
    }
    const fresh: OnceRun = {
      step,
      terminalId: info.terminalId,
      alive: true,
      status: 'running',
      exitCode: null,
      startedAt: this.#now(),
      durationMs: null,
      scriptFile: null,
    }
    const existing = run.once.find((entry) => entry.step.key === step.key)
    if (existing !== undefined && !existing.alive) {
      this.#ownedOnce.delete(existing.terminalId)
      run.once[run.once.indexOf(existing)] = fresh
      this.#deps.terminals.dispose(existing.terminalId)
    } else {
      run.once.push(fresh)
    }
    this.#ownedOnce.set(info.terminalId, { run, once: fresh })
    this.#report(run)
    return new Promise((resolve) => {
      this.#onceWaiters.set(info.terminalId, resolve)
    })
  }

  /** Settle a data command's waiter, once. */
  #settleWaiter(terminalId: string, exitCode: number | null): void {
    const waiter = this.#onceWaiters.get(terminalId)
    if (waiter === undefined) return
    this.#onceWaiters.delete(terminalId)
    waiter(exitCode)
  }

  /** Quit: end every Run's processes and tabs, and stop listening. */
  disposeAll(): void {
    if (this.#disposed) return
    this.#disposed = true
    for (const unsubscribe of this.#unsubscribe) unsubscribe()
    for (const run of this.#runs.values()) {
      run.generation += 1
      for (const step of run.steps) {
        this.#cancelWait(step)
        step.gate.resolve(false)
        if (step.terminalId !== null) this.#deps.terminals.dispose(step.terminalId)
        step.terminalId = null
      }
      for (const once of run.once) {
        this.#deps.terminals.dispose(once.terminalId)
        this.#releaseScript(once)
      }
      run.once = []
    }
    this.#runs.clear()
    this.#owned.clear()
    this.#ownedOnce.clear()
    for (const terminalId of [...this.#onceWaiters.keys()]) this.#settleWaiter(terminalId, null)
    this.#listeners.clear()
  }

  // ─── the machinery ─────────────────────────────────────────────────────────

  /** A new ScopeRun for a resolution, removing the tabs a finished Run left behind. */
  #replaceRun(scope: RunScope, resolution: RunResolution): ScopeRun {
    const previous = this.#runs.get(resolution.scopeKey)
    if (previous !== undefined) {
      previous.generation += 1
      for (const step of previous.steps) {
        this.#cancelWait(step)
        step.gate.resolve(false)
        if (step.terminalId !== null) {
          this.#owned.delete(step.terminalId)
          this.#deps.terminals.dispose(step.terminalId)
        }
      }
    }
    const run: ScopeRun = {
      scope,
      key: resolution.scopeKey,
      steps: resolution.steps.map(newStepRun),
      // One-time actions are not part of the Run: their tabs stay as they are.
      once: previous?.once ?? [],
      generation: (previous?.generation ?? 0) + 1,
      dockerPlans: new Map(),
      dockerEpoch: 0,
      dockerNotices: [],
      healthWatches: new Map(),
      offerOpenDocker: false,
      lastReported: previous?.lastReported ?? null,
      reportQueued: false,
    }
    this.#runs.set(run.key, run)
    for (const once of run.once) this.#ownedOnce.set(once.terminalId, { run, once })
    this.#report(run)
    return run
  }

  /** The scope's ScopeRun, made (every step idle, nothing started) when it has none yet. */
  #ensureRun(scope: RunScope, resolution: RunResolution): ScopeRun {
    const existing = this.#runs.get(resolution.scopeKey)
    if (existing !== undefined) return existing
    const run: ScopeRun = {
      scope,
      key: resolution.scopeKey,
      steps: resolution.steps.map(newStepRun),
      once: [],
      generation: 1,
      dockerPlans: new Map(),
      dockerEpoch: 0,
      dockerNotices: [],
      healthWatches: new Map(),
      offerOpenDocker: false,
      lastReported: null,
      reportQueued: false,
    }
    this.#runs.set(run.key, run)
    return run
  }

  /**
   * Start `steps` in their order within the Run. `waitSettledOnly`: a Reload
   * of one step waits for the step above only while it is still getting
   * ready — a person who asks for one step gets it.
   */
  #launch(run: ScopeRun, steps: StepRun[], options: { force: boolean; waitSettledOnly: boolean }): void {
    const generation = run.generation
    const epochs = new Map<StepRun, number>()
    for (const step of steps) {
      step.epoch += 1
      // A step already waiting on the old gate hears this start's outcome.
      const old = step.gate
      step.gate = newGate()
      if (!old.settled) void step.gate.promise.then(old.resolve)
      step.stopping = false
      epochs.set(step, step.epoch)
    }
    const current = (step: StepRun): boolean =>
      !this.#disposed && run.generation === generation && step.epoch === epochs.get(step) && this.#runs.get(run.key) === run

    void (async () => {
      for (const step of steps) {
        if (!current(step)) continue
        const index = run.steps.indexOf(step)
        const previous = index > 0 ? run.steps[index - 1] : undefined
        if (step.step.start === 'after-previous' && previous !== undefined) {
          const mustWait = !options.waitSettledOnly || !previous.gate.settled
          if (mustWait) {
            if (!previous.gate.settled) {
              this.#set(run, step, { status: 'waiting', detail: `Waiting for “${previous.step.name}” to be ready.` })
            }
            const ok = await previous.gate.promise
            if (!current(step)) continue
            if (!ok && !options.waitSettledOnly) {
              this.#set(run, step, {
                status: 'idle',
                detail: `Not started, because “${previous.step.name}” is not ready.`,
              })
              step.gate.resolve(false)
              continue
            }
          }
        }
        await this.#startStep(run, step, options.force, current)
      }
    })().catch((error: unknown) => {
      console.warn('[Run] a launch sequence failed', error)
    })
  }

  async #startStep(run: ScopeRun, step: StepRun, force: boolean, current: (step: StepRun) => boolean): Promise<void> {
    if (step.step.unavailable !== undefined) {
      // Nowhere to run it: not even a forced Reload starts it.
      this.#set(run, step, { status: 'blocked', exitCode: null, detail: step.step.unavailable })
      step.gate.resolve(false)
      return
    }
    if (step.refused !== null) {
      // The Docker group was refused for this Run (Docker not running, a port
      // clash, a failed switch): nothing starts it until the next Run.
      this.#set(run, step, { status: 'blocked', exitCode: null, detail: step.refused })
      step.gate.resolve(false)
      return
    }
    const cover = this.#coveringStep(run, step)
    if (cover !== null) {
      // Docker wins: the service that does this step's job is going, so the
      // step stays put. It does its job, so a step waiting on it goes on.
      this.#set(run, step, { status: 'idle', exitCode: null, detail: null })
      step.gate.resolve(true)
      return
    }
    const port = portOf(step.step)
    // A Docker step's port is held by this project's own containers (another
    // conversation's, or a run outside any): the switch recreates them, so a
    // busy port is not a reason to hold it back.
    if (port !== null && !force && step.step.docker === undefined) {
      let busy = false
      try {
        busy = await this.#deps.ready.portInUse(port)
      } catch {
        busy = false
      }
      if (!current(step)) return
      if (busy) {
        const holder = this.#flowRunHolding(port, run)
        this.#set(run, step, {
          status: 'blocked',
          exitCode: null,
          detail:
            holder === null
              ? `Port ${port} is already in use, so this step was not started. Reload starts it anyway.`
              : `Port ${port} is already in use by ${holder}, so this step was not started. Reload starts it anyway.`,
        })
        step.gate.resolve(false)
        return
      }
    }

    step.offerReset = false
    this.#set(run, step, { status: 'starting', exitCode: null, detail: null })
    let info: TerminalInfo
    try {
      info = this.#deps.terminals.createUserTerminal({
        rootId: step.step.projectRoot,
        cols: TERMINAL_COLS,
        rows: TERMINAL_ROWS,
        owner: { rootPath: run.scope.rootPath, threadId: run.scope.threadId },
        command: step.step.command,
        cwd: step.step.cwd,
        title: step.step.name,
        run: { scopeKey: run.key, stepId: step.step.id, projectRoot: step.step.projectRoot },
      })
    } catch {
      this.#set(run, step, { status: 'exited', detail: 'This step could not be started.' })
      step.gate.resolve(false)
      return
    }
    step.terminalId = info.terminalId
    step.alive = true
    step.launchedAt = this.#now()
    this.#owned.set(info.terminalId, { run, step })

    // A Docker service is ready when its container says so, never by its port.
    const dockerRef = step.step.docker
    const dockerPlan = dockerRef === undefined ? undefined : run.dockerPlans.get(dockerRef.projectRoot)
    if (dockerRef !== undefined && dockerPlan !== undefined) {
      const wait = this.#deps.docker.waitReady(dockerPlan, dockerRef.service)
      step.wait = wait
      this.#set(run, step, { status: 'waiting', detail: DOCKER_SENTENCE.waitingReady })
      void wait.result.then((outcome) => {
        if (step.wait !== wait) return
        step.wait = null
        if (outcome === 'ready') {
          this.#set(run, step, { status: 'ready', detail: null })
          step.gate.resolve(true)
          this.#watchHealth(run, dockerRef.projectRoot, dockerPlan)
        } else if (outcome === 'timed-out') {
          this.#set(run, step, { status: 'timed-out', detail: DOCKER_SENTENCE.notReadyInTime })
          step.gate.resolve(false)
        }
      })
      return
    }
    const ready = step.step.ready
    if (ready === undefined) {
      this.#set(run, step, { status: 'running' })
      step.gate.resolve(true)
      return
    }
    const wait =
      ready.kind === 'port'
        ? this.#deps.ready.waitForPort(ready.port, step.step.readyTimeoutMs)
        : this.#deps.ready.waitForLine(info.terminalId, ready.text, step.step.readyTimeoutMs)
    step.wait = wait
    this.#set(run, step, { status: 'waiting', detail: waitingSentence(ready) })
    void wait.result.then((outcome) => {
      if (step.wait !== wait) return
      step.wait = null
      if (outcome === 'ready') {
        this.#set(run, step, { status: 'ready', detail: null })
        step.gate.resolve(true)
      } else if (outcome === 'timed-out') {
        this.#set(run, step, { status: 'timed-out', detail: timedOutSentence(ready, step.step.readyTimeoutMs) })
        step.gate.resolve(false)
      }
    })
  }

  /**
   * Take a step out of service before it starts again (or goes away): stop
   * its wait, remove its tab — the terminal hard-kills the process group
   * after a grace — and, if it held a port, give the port a moment to free.
   */
  async #retire(run: ScopeRun, step: StepRun, options: { removeTab?: boolean } = {}): Promise<void> {
    step.epoch += 1
    this.#cancelWait(step)
    step.gate.resolve(false)
    const wasAlive = step.alive
    if (step.terminalId !== null) {
      const terminalId = step.terminalId
      this.#owned.delete(terminalId)
      step.terminalId = null
      step.alive = false
      this.#deps.terminals.dispose(terminalId)
    }
    if (options.removeTab === true) return
    this.#set(run, step, { status: 'idle', exitCode: null, detail: null })
    const port = portOf(step.step)
    if (wasAlive && port !== null) {
      try {
        await this.#deps.ready.waitPortFree(port, PORT_RELEASE_LIMIT_MS)
      } catch {
        // The start that follows checks the port itself and says so.
      }
    }
  }

  #cancelWait(step: StepRun): void {
    const wait = step.wait
    step.wait = null
    wait?.cancel()
  }

  #onExit(terminalId: string, exitCode: number): void {
    const once = this.#ownedOnce.get(terminalId)
    if (once !== undefined) {
      if (!once.once.alive) return
      once.once.alive = false
      once.once.status = 'exited'
      once.once.exitCode = exitCode
      once.once.durationMs = Math.max(0, this.#now() - once.once.startedAt)
      // The script has run (or was stopped): its file goes.
      this.#releaseScript(once.once)
      this.#report(once.run)
      this.#settleWaiter(terminalId, exitCode)
      return
    }
    const owned = this.#owned.get(terminalId)
    if (owned === undefined) return
    const { run, step } = owned
    if (step.terminalId !== terminalId || !step.alive) return
    step.alive = false
    this.#cancelWait(step)
    step.gate.resolve(false)
    if (step.stopping) {
      this.#set(run, step, { status: 'stopped', exitCode, detail: null })
    } else if (step.step.docker !== undefined && step.launchedAt !== null && this.#now() - step.launchedAt <= EARLY_EXIT_MS) {
      this.#earlyDockerExit(run, step, exitCode)
    } else {
      this.#set(run, step, {
        status: 'exited',
        exitCode,
        detail: exitCode === 0 ? 'Finished.' : `Ended with code ${exitCode}.`,
      })
    }
  }

  /** A Docker service that stopped right after a switch: its last lines, and Reset offered (FR-14). */
  #earlyDockerExit(run: ScopeRun, step: StepRun, exitCode: number): void {
    step.offerReset = true
    this.#set(run, step, { status: 'exited', exitCode, detail: DOCKER_SENTENCE.earlyExitNoLines })
    const ref = step.step.docker
    const groupPlan = ref === undefined ? undefined : run.dockerPlans.get(ref.projectRoot)
    if (ref === undefined || groupPlan === undefined) return
    const epoch = step.epoch
    void this.#deps.docker
      .lastLines(groupPlan, ref.service)
      .then((lines) => {
        if (lines === null || step.epoch !== epoch || this.#runs.get(run.key) !== run || step.status !== 'exited') return
        this.#set(run, step, { detail: `${DOCKER_SENTENCE.earlyExit}\n${lines}` })
      })
      .catch(() => undefined)
  }

  /** A person closed a step's tab: the step is stopped and has no tab. */
  #onRemoved(terminalId: string): void {
    const once = this.#ownedOnce.get(terminalId)
    if (once !== undefined) {
      // A person closed its tab: the action's run is gone (the terminal ended its process group).
      this.#ownedOnce.delete(terminalId)
      this.#releaseScript(once.once)
      once.run.once = once.run.once.filter((entry) => entry !== once.once)
      this.#report(once.run)
      this.#settleWaiter(terminalId, null)
      return
    }
    const owned = this.#owned.get(terminalId)
    if (owned === undefined) return
    this.#owned.delete(terminalId)
    const { run, step } = owned
    if (step.terminalId !== terminalId) return
    step.epoch += 1
    step.terminalId = null
    this.#cancelWait(step)
    step.gate.resolve(false)
    if (step.alive) {
      step.alive = false
      this.#set(run, step, { status: 'stopped', detail: null })
    } else {
      this.#report(run)
    }
  }

  /** Remove a one-time run's script file, once. */
  #releaseScript(once: OnceRun): void {
    const file = once.scriptFile
    if (file === null) return
    once.scriptFile = null
    void this.#deps.scripts.remove(file)
  }

  /** The other Flow Run whose step holds this port, in plain words — or null. */
  #flowRunHolding(port: number, self: ScopeRun): string | null {
    for (const run of this.#runs.values()) {
      for (const step of run.steps) {
        if (step.alive && portOf(step.step) === port) {
          if (run === self) return `“${step.step.name}” in this Launchpad`
          return run.scope.threadId === null ? "the project's own Launchpad" : 'a Launchpad in another conversation'
        }
      }
    }
    return null
  }

  /** The Docker step that does a local step's job while it is going, or null. */
  #coveringStep(run: ScopeRun, step: StepRun): StepRun | null {
    const cover = step.step.coveredBy
    if (cover === undefined || step.step.docker !== undefined) return null
    const key = dockerKeyOf(cover)
    const docker = run.steps.find((candidate) => candidate.step.key === key)
    return docker !== undefined && this.#isGoing(docker) ? docker : null
  }

  #isGoing(step: StepRun): boolean {
    // A step being stopped is not "going" even before its process has exited.
    return (step.alive && !step.stopping) || step.status === 'waiting' || step.status === 'starting'
  }

  #isActive(run: ScopeRun): boolean {
    return run.steps.some((step) => this.#isGoing(step))
  }

  /**
   * Keep an eye on a project's containers once one of its Docker steps is
   * ready: a service can run out of memory or stop answering long after it
   * started, while its container — and so its tab — keeps running. One watch
   * per project root; it ends by itself once none of its steps is running.
   */
  #watchHealth(run: ScopeRun, projectRoot: string, plan: DockerGroupPlan): void {
    const existing = run.healthWatches.get(projectRoot)
    if (existing !== undefined) {
      existing.recheck()
      return
    }
    const start = this.#deps.docker.watchHealth
    if (start === undefined) return
    const ours = (step: StepRun): boolean => step.step.docker?.projectRoot === projectRoot
    const active = (): boolean =>
      !this.#disposed && this.#runs.get(run.key) === run && run.steps.some((step) => ours(step) && step.alive)
    const watch = start.call(
      this.#deps.docker,
      plan,
      (changes: ServiceHealthChange[]) => {
        for (const change of changes) {
          const step = run.steps.find((entry) => ours(entry) && entry.step.docker?.service === change.service)
          if (step === undefined || !step.alive || (step.status !== 'ready' && step.status !== 'running')) continue
          step.trouble = change.trouble
          step.detail = change.detail
        }
        this.#report(run)
      },
      () => {
        const going = active()
        if (!going && run.healthWatches.get(projectRoot) === watch) run.healthWatches.delete(projectRoot)
        return going
      },
    )
    run.healthWatches.set(projectRoot, watch)
  }

  #set(run: ScopeRun, step: StepRun, patch: Partial<Pick<StepRun, 'status' | 'exitCode' | 'detail'>>): void {
    if (patch.status !== undefined && patch.status !== step.status) step.trouble = null
    if (patch.status !== undefined) step.status = patch.status
    if (patch.exitCode !== undefined) step.exitCode = patch.exitCode
    if (patch.detail !== undefined) step.detail = patch.detail
    this.#report(run)
  }

  /** Queue one report for this tick; it is sent only if it differs from the last one. */
  #report(run: ScopeRun): void {
    if (run.reportQueued || this.#disposed) return
    run.reportQueued = true
    this.#defer(() => {
      run.reportQueued = false
      if (this.#disposed || this.#runs.get(run.key) !== run) return
      const state = this.#snapshot(run)
      const text = JSON.stringify(state)
      if (text === run.lastReported) return
      run.lastReported = text
      for (const listener of this.#listeners) {
        try {
          listener(state)
        } catch (error) {
          console.warn('[Run] an update listener threw', error)
        }
      }
    })
  }

  /** `inDocker` for a local step held back by the Docker service that does its job. */
  #inDockerOf(run: ScopeRun, step: StepRun): { inDocker?: string } {
    const cover = step.step.coveredBy
    if (cover === undefined || this.#isGoing(step) || this.#coveringStep(run, step) === null) return {}
    return { inDocker: inDockerSentence(cover.service, step.step.name, cover.port) }
  }

  #snapshot(run: ScopeRun): RunGroupState {
    const steps: RunStepState[] = run.steps.map((step) => ({
      key: step.step.key,
      name: step.step.name,
      projectRoot: step.step.projectRoot,
      status: step.status,
      terminalId: step.terminalId,
      exitCode: step.exitCode,
      detail: step.detail,
      ...(step.step.unavailable !== undefined ? { notHere: true } : {}),
      ...(step.step.docker !== undefined ? { docker: { ...step.step.docker } } : {}),
      ...(step.offerReset ? { offerReset: true } : {}),
      ...(step.building ? { building: true } : {}),
      ...(step.trouble !== null ? { trouble: step.trouble } : {}),
      ...this.#inDockerOf(run, step),
    }))
    const state: RunGroupState = { scopeKey: run.key, active: this.#isActive(run), steps }
    if (run.dockerNotices.length > 0) state.dockerNotices = run.dockerNotices.map((notice) => ({ ...notice }))
    if (run.offerOpenDocker) state.offerOpenDocker = true
    if (run.once.length > 0) {
      state.once = run.once.map((once) => ({
        key: once.step.key,
        name: once.step.name,
        projectRoot: once.step.projectRoot,
        projectName: once.step.projectName,
        status: once.status,
        terminalId: once.terminalId,
        exitCode: once.exitCode,
        durationMs: once.durationMs,
      }))
    }
    return state
  }
}
