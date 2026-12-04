/**
 * A CONVERSATION'S DOCKER GROUP — what the Run setup store and the run
 * supervisor need to give a conversation its own Compose data, kept out of
 * both so their changes stay thin.
 *
 *   - PURE HELPERS (argv builders, folding a hand-made `docker compose up`,
 *     the port clash between projects, `.env` parsing, the group's steps).
 *   - THE SOURCE the store asks, per project of a conversation: with a
 *     Compose file in the conversation's checkout, the group (services,
 *     volumes, override) — read on EVERY resolve, so Run, Start Docker and
 *     Reload all always see the file as it is now. There is no switch to turn
 *     on: a project with a Compose file has a Docker group in every
 *     conversation, and nothing runs until a person presses Start Docker (or
 *     Run all).
 *   - THE PORT the supervisor drives on Start Docker and Run all: refuse a
 *     port clash, check Docker answers, stop whichever conversation's services
 *     are live, write the override, (re)create this conversation's
 *     containers, and — once they are
 *     ready — turn the detected migrations and seeds into commands through THE
 *     guard (`migration-guard.ts`), the only path one takes. The commands come
 *     from detection alone; nothing a person typed is stored or run here.
 *
 * HOW A GROUP RUNS (the override's header in `compose-thread.ts` says why):
 *
 *   docker compose -p <project's own Compose name> -f <checkout>/<file>
 *                  [-f <checkout>/<project override>] -f <thread override>
 *                  --project-directory <checkout> …
 *
 *   1. `up --no-start --renew-anon-volumes <services>` once, through the
 *      runner: every container is (re)created with the thread's volumes, and
 *      the anonymous volumes an image declares are NOT carried over from the
 *      previous thread's containers. Without the flag a database image's own
 *      VOLUME would leak one thread's data into the next.
 *   2. Each service then runs in its own terminal tab, attached:
 *      `up --no-recreate <service>` — the containers step 1 made, started.
 *
 * `-p` IS EXPLICIT. Compose names a project after its project directory, and
 * with `--project-directory <checkout>` that would be the checkout's folder —
 * a different project (other container names) per thread. The project's own
 * name keeps the same containers and ports as a run outside any thread, so a
 * switch is a recreate, as the override was designed for.
 *
 * Every Docker call goes through the injected `DockerRunner`; every sentence
 * here is shown to a person and names no command, path or setting
 * (forbidden-pattern #12). The commands built for terminals are commands, not
 * sentences — they are what the tab runs.
 */
import { basename, isAbsolute, join, normalize } from 'path'

import type { ResolvedRunStep, RunDockerCodeChoice, RunDockerCover, RunDockerGroup, RunDockerSkipKind, RunReady, RunServiceTrouble } from '../../shared/run-setup'
import { DEFAULT_READY_TIMEOUT_MS, dockerStepKey } from '../../shared/run-setup'
import { buildLoginEnv, withoutSecrets } from './build-logins'
import { buildProgressReader, type BuildProgress } from './build-progress'
import type { DevSetups } from './dev-setup'
import { composeImageName, imageExists, imageKeyOf, keyedImageRepository, pruneKeyedImages, tagImage } from './image-cache'
import type { ReadyOutcome, ReadyWait } from './ready-check'
import type { CodeChoice, CodeChoices } from './code-choices'
import { readComposeDescription, type ComposeDescription, type ComposeFs } from './compose-describe'
import {
  LABEL_PROJECT,
  LABEL_THREAD,
  projectDataSlug,
  sanitizeProjectSlug,
  threadComposeOverride,
  type ThreadComposePlan,
  type ThreadPublishedPort,
} from './compose-thread'
import { containersAllOf, listThreadContainers, listThreadVolumes, liveThread, type OverrideFiles } from './compose-thread-store'
import { StepTimer } from '../ipc/step-timer'
import { dockerAvailability, openDockerDesktop, type DockerRunner, type OpenDockerResult } from './docker-runner'
import { databaseAddressesFrom, guardMigration } from './migration-guard'
import type { DataCommands, DetectedCommand } from './run-suggest'

// ─── timeouts ────────────────────────────────────────────────────────────────

/** Creating a thread's containers can pull and build images the first time: give it room. */
export const DOCKER_CREATE_TIMEOUT_MS = 30 * 60_000
/** Stopping a live thread's services. */
export const DOCKER_STOP_TIMEOUT_MS = 2 * 60_000
/** Reading a service's last lines. */
export const DOCKER_LOGS_TIMEOUT_MS = 15_000
/** A Docker-group service that stops within this long after a switch is reported with its last lines. */
export const EARLY_EXIT_MS = 20_000
/** How many of its last lines. */
export const EARLY_EXIT_LINES = 20

// ─── sentences ───────────────────────────────────────────────────────────────

export const DOCKER_SENTENCE = {
  preparing: "Getting this conversation's services ready.",
  building: 'Building its image. The first build can take several minutes.',
  waitsForImages: 'Starts once the images it needs are built.',
  waitingReady: 'Started. Waiting for it to report that it is ready.',
  notReadyInTime: "It didn't report that it is ready within 20 minutes. Its log may say why.",
  codeMissing: "Its code isn't in this conversation's copy of the project, so it doesn't start.",
  awaitingChoice: 'Flow is waiting for you to choose which copy of its code it runs.',
  stopFailed: "Docker couldn't stop the services of the conversation that was running, so this conversation's services didn't start.",
  overrideFailed: "Flow couldn't save this conversation's service settings, so its services didn't start.",
  createFailed: "Docker couldn't create this conversation's services, so they didn't start.",
  buildLogin: "The build couldn't log in to download what it needs.",
  earlyExit: 'This service stopped right after starting. Resetting the conversation\'s data often fixes it when its data was made by an older version. Its last lines:',
  earlyExitNoLines: "This service stopped right after starting. Resetting the conversation's data often fixes it when its data was made by an older version.",
  notReady: "Some of this conversation's services aren't ready, so its database wasn't updated.",
  notOurs:
    "This conversation's services weren't the ones running, so Flow didn't update the database. Press Start Docker to try again.",
  noMigrations: "Flow didn't find a command that updates this project's database, so none ran.",
  migrationFailed: "Updating this conversation's database didn't finish, so the rest of its data steps didn't run.",
  unhealthy: "It's running, but its health check keeps failing, so it may not answer. Its last lines:",
  unhealthyNoLines: "It's running, but its health check keeps failing, so it may not answer. Its log may say why.",
} as const

/**
 * A service that ran out of memory. Docker Desktop gives all containers one
 * share of the computer's memory; a container's own limit above that share
 * never stops it first (user report 2026-12-03: next dev stopped while
 * compiling a page, with 7.75 GB for every container and a 12 GB limit).
 */
export function outOfMemorySentence(dockerMemoryBytes: number | null): string {
  const head = 'It ran out of memory, and part of it was stopped.'
  const share =
    dockerMemoryBytes !== null && dockerMemoryBytes > 0 ? ` Docker has ${gigabytes(dockerMemoryBytes)} for all of its containers.` : ''
  return `${head}${share} Give Docker more memory in Docker Desktop's settings, then start this service again.`
}

function gigabytes(bytes: number): string {
  const value = bytes / 1024 ** 3
  return `${value >= 10 ? Math.round(value) : Math.round(value * 100) / 100} GB`
}

/** A pause that never keeps the app (or a test run) alive by itself. */
function unrefWait(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/** How often Flow looks at a conversation's containers once they are ready. */
export const DOCKER_HEALTH_INTERVAL_MS = 15_000

/** One `docker inspect` line per container: its service, state, out-of-memory flag and health. */
export const HEALTH_FORMAT =
  '{{index .Config.Labels "com.docker.compose.service"}}\t{{.State.Status}}\t{{.State.OOMKilled}}\t{{if .State.Health}}{{.State.Health.Status}}{{end}}'

/**
 * What is wrong with a running container, from `docker inspect`. A container
 * that is not running is left alone: its tab's process ends and says so.
 */
export function troubleOf(state: string, oomKilled: string, health: string): RunServiceTrouble | null {
  if (state.trim().toLowerCase() !== 'running') return null
  if (oomKilled.trim().toLowerCase() === 'true') return 'out-of-memory'
  if (health.trim().toLowerCase() === 'unhealthy') return 'unhealthy'
  return null
}

export interface ServiceHealthChange {
  service: string
  trouble: RunServiceTrouble | null
  /** The sentence for the tab; null when the trouble cleared. */
  detail: string | null
}

export interface HealthWatch {
  /** Forget what was reported, so the next look reports every service again (a service became ready again). */
  recheck(): void
  cancel(): void
}

/** A service a person chose not to run in Docker: its project runs on this computer instead. */
export function skippedForLocalSentence(sourceName: string): string {
  return `You chose to run ${sourceName} on this computer, so this service doesn't start.`
}

/** A step on this computer whose job a Docker service of the conversation does. */
export function inDockerSentence(service: string, step: string, port: number | null): string {
  const what = port === null ? `${service} runs in Docker` : `${service} serves port ${port} in Docker`
  return `${what}. Stop it in the Docker tab to run ${step} on this computer.`
}

export function portClashSentence(first: string, second: string, port: number): string {
  return `${first} and ${second} both use port ${port} on this computer, so this conversation's services can't start together. Change the port in one of them and press Start Docker again.`
}

// ─── argv ────────────────────────────────────────────────────────────────────

/** Where a thread's Compose run reads its files and runs from. Every path absolute. */
export interface ComposeTarget {
  /** The project's own Compose project name (container names and network). */
  projectName: string
  checkout: string
  composeFile: string
  projectOverride: string | null
  overridePath: string
  /**
   * The project's dev setup for this conversation (dev-setup.ts), between the
   * project's own files and the conversation's override; null when it has none.
   */
  devSetup?: string | null
  /** The profiles the started services need, each passed to every call. */
  profiles: string[]
}

/** One shell word: plain when it is safe as written, else single-quoted. */
export function shellQuote(word: string): string {
  if (word !== '' && /^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word
  return `'${word.replace(/'/g, `'\\''`)}'`
}

/** A terminal command line from an argv — every word quoted where it has to be. */
export function commandLine(argv: readonly string[]): string {
  return argv.map(shellQuote).join(' ')
}

export function composeBaseArgs(target: ComposeTarget): string[] {
  return [
    'compose',
    '-p',
    target.projectName,
    '-f',
    target.composeFile,
    ...(target.projectOverride !== null ? ['-f', target.projectOverride] : []),
    ...(target.devSetup !== undefined && target.devSetup !== null ? ['-f', target.devSetup] : []),
    '-f',
    target.overridePath,
    '--project-directory',
    target.checkout,
    ...target.profiles.flatMap((profile) => ['--profile', profile]),
  ]
}

/**
 * (Re)create the thread's containers without starting them. `renew` renews
 * their anonymous volumes, which makes Compose recreate EVERY listed container
 * — running ones included. So it is asked for only when what those volumes
 * hold may be wrong: another conversation's containers were here, a run
 * outside any conversation was, an image was built, or a person asked for a
 * rebuild. A plain restart leaves this conversation's containers as they are
 * (user report 2026-12-03: every restart recreated every container, and the
 * new ones failed to bind the ports the old ones were still letting go of).
 */
export function composeCreateArgs(
  target: ComposeTarget,
  services: readonly string[],
  options: { noDeps?: boolean; renew?: boolean } = {},
): string[] {
  // `--no-deps` once the services they need already run: a create that also
  // walked into them would recreate them under the person's feet.
  return [
    ...composeBaseArgs(target),
    'up',
    '--no-start',
    ...(options.renew === false ? [] : ['--renew-anon-volumes']),
    ...(options.noDeps === true ? ['--no-deps'] : []),
    ...services,
  ]
}

/** One service, attached — what its terminal tab runs. */
export function composeServiceUpArgs(target: ComposeTarget, service: string): string[] {
  return [...composeBaseArgs(target), 'up', '--no-recreate', service]
}

export function composeStopArgs(target: ComposeTarget): string[] {
  return [...composeBaseArgs(target), 'stop']
}

export function composeExecArgs(target: ComposeTarget, service: string, command: string): string[] {
  return [...composeBaseArgs(target), 'exec', '-T', service, 'sh', '-lc', command]
}

export function composeRunArgs(target: ComposeTarget, service: string): string[] {
  return [...composeBaseArgs(target), 'run', '--rm', service]
}

export function composeLogsArgs(target: ComposeTarget, service: string, tail = EARLY_EXIT_LINES): string[] {
  return [...composeBaseArgs(target), 'logs', '--no-color', '--tail', String(tail), service]
}

/**
 * The name Compose gives a project run from its own folder: a top-level
 * `name:` when the file writes one plainly, else the folder's name made the
 * way Compose makes it (lowercase; letters, digits, `-` and `_`).
 */
export function composeProjectName(projectRoot: string, composeText: string): string {
  const declared = /^name:[ \t]*["']?([A-Za-z0-9][A-Za-z0-9_-]*)["']?[ \t]*(?:#.*)?$/m.exec(composeText)?.[1]
  if (declared !== undefined) return declared.toLowerCase()
  const clean = basename(projectRoot)
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .replace(/^[^a-z0-9]+/, '')
  return clean === '' ? 'project' : clean
}

// ─── hand-made steps ─────────────────────────────────────────────────────────

/** Flags of `up` that change nothing about WHICH services start. */
const HARMLESS_UP_FLAGS = new Set(['-d', '--detach', '--build', '--remove-orphans', '--force-recreate', '--no-deps', '--wait', '--no-recreate', '--renew-anon-volumes', '-V'])

/**
 * The services a hand-made step starts when it is plainly `docker compose up
 * [flags] [services]` (or `docker-compose up …`) — `[]` for "every service",
 * null when it is anything else (another file, another project, other flags).
 */
export function handMadeComposeServices(command: string): string[] | null {
  const words = command.trim().split(/\s+/)
  let at = 0
  if (words[at] === 'docker' && words[at + 1] === 'compose') at += 2
  else if (words[at] === 'docker-compose') at += 1
  else return null
  if (words[at] !== 'up') return null
  const services: string[] = []
  for (const word of words.slice(at + 1)) {
    if (word.startsWith('-')) {
      if (!HARMLESS_UP_FLAGS.has(word)) return null
      continue
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(word)) return null
    services.push(word)
  }
  return services
}

/**
 * Take out the hand-made steps a project's Docker group replaces: a step in
 * that project whose command starts only services the group runs (or every
 * service, when the group runs every one). Anything else stays a local step.
 */
export function foldHandMadeSteps(
  steps: readonly ResolvedRunStep[],
  groups: ReadonlyArray<Pick<RunDockerGroup, 'projectRoot' | 'services' | 'unreadable'>>,
): { kept: ResolvedRunStep[]; folded: Map<string, string[]> } {
  const folded = new Map<string, string[]>()
  const kept: ResolvedRunStep[] = []
  for (const step of steps) {
    const group = step.docker === undefined ? groups.find((candidate) => candidate.projectRoot === step.projectRoot) : undefined
    const named = group === undefined ? null : handMadeComposeServices(step.command)
    const covered =
      group !== undefined &&
      named !== null &&
      (named.length === 0 ? group.unreadable.length === 0 && group.services.length > 0 : named.every((service) => group.services.includes(service)))
    if (covered && group !== undefined) {
      folded.set(group.projectRoot, [...(folded.get(group.projectRoot) ?? []), step.key])
      continue
    }
    kept.push(step)
  }
  return { kept, folded }
}

// ─── which local steps Docker covers ─────────────────────────────────────────

/**
 * The local steps a service of the Docker group does the job of — Docker
 * wins. A step is covered when a started service publishes the port it waits
 * on, or has its name. Start Docker means everything in Docker: a covered step
 * does not start while that service is going. Steps already in the group, and
 * steps nothing covers, come back as they were.
 */
export function coverLocalSteps(
  steps: readonly ResolvedRunStep[],
  plans: Iterable<Pick<DockerGroupPlan, 'group' | 'plan'>>,
): ResolvedRunStep[] {
  const all = [...plans]
  return steps.map((step) => {
    if (step.docker !== undefined) return step
    const port = step.ready?.kind === 'port' ? step.ready.port : null
    let cover: RunDockerCover | null = null
    if (port !== null) {
      for (const { group, plan } of all) {
        const hit = plan.publishedPorts.find(
          (entry) => entry.published === port && entry.protocol.toLowerCase() === 'tcp' && group.services.includes(entry.service),
        )
        if (hit !== undefined) {
          cover = { projectRoot: group.projectRoot, service: hit.service, port }
          break
        }
      }
    }
    if (cover === null) {
      const name = step.name.trim().toLowerCase()
      for (const { group } of all) {
        const service = group.services.find((candidate) => candidate.toLowerCase() === name)
        if (service !== undefined) {
          cover = { projectRoot: group.projectRoot, service, port: null }
          break
        }
      }
    }
    return cover === null ? step : { ...step, coveredBy: cover }
  })
}

// ─── ports ───────────────────────────────────────────────────────────────────

const ALL_ADDRESSES = new Set(['', '0.0.0.0', '::'])

function sameBind(a: ThreadPublishedPort, b: ThreadPublishedPort): boolean {
  const ia = (a.hostIp ?? '').toLowerCase()
  const ib = (b.hostIp ?? '').toLowerCase()
  return ALL_ADDRESSES.has(ia) || ALL_ADDRESSES.has(ib) || ia === ib
}

/** Two projects of one conversation publishing the same port on this computer — the first such pair, or null. */
export function publishedPortClash(
  groups: ReadonlyArray<{ projectName: string; publishedPorts: readonly ThreadPublishedPort[] }>,
): { port: number; first: string; second: string } | null {
  for (let i = 0; i < groups.length; i += 1) {
    for (let j = i + 1; j < groups.length; j += 1) {
      const a = groups[i]!
      const b = groups[j]!
      for (const pa of a.publishedPorts) {
        const hit = b.publishedPorts.find(
          (pb) => pb.published === pa.published && pb.protocol.toLowerCase() === pa.protocol.toLowerCase() && sameBind(pa, pb),
        )
        if (hit !== undefined) return { port: pa.published, first: a.projectName, second: b.projectName }
      }
    }
  }
  return null
}

// ─── .env ────────────────────────────────────────────────────────────────────

/** `KEY=VALUE` lines of an env file: comments, `export`, quotes. Anything else is skipped. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const match = /^(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*(.*)$/.exec(line)
    if (match === null) continue
    let value = match[2]!
    const quote = value[0]
    if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) {
      value = value.slice(1, -1)
      if (quote === '"') value = value.replace(/\\n/g, '\n').replace(/\\"/g, '"')
    } else {
      value = value.replace(/[ \t]+#.*$/, '').trim()
    }
    out[match[1]!] = value
  }
  return out
}

// ─── a group and its steps ───────────────────────────────────────────────────

/** Everything about one project's Docker group that stays in main. */
export interface DockerGroupPlan {
  group: RunDockerGroup
  plan: ThreadComposePlan
  target: ComposeTarget
}

/** The port a service's step waits for: its first port published on this computer. */
function readyPortOf(plan: ThreadComposePlan, service: string): RunReady | undefined {
  const port = plan.publishedPorts.find((candidate) => candidate.service === service && candidate.protocol.toLowerCase() === 'tcp')
  return port === undefined ? undefined : { kind: 'port', port: port.published }
}

/** The key of the step that runs one service of a project's Docker group. */
export function dockerKeyOf(ref: { projectRoot: string; service: string }): string {
  return dockerStepKey(ref.projectRoot, ref.service)
}

/** The group's steps: one per service, each running it attached in its own tab. */
/**
 * The services in the order their tabs start: each after the services it
 * depends on (among those that start), otherwise as the file lists them. A
 * dependency cycle keeps the file's order for what is left.
 */
export function dependencyOrder(services: readonly string[], dependsOn: Readonly<Record<string, readonly string[]>>): string[] {
  const wanted = new Set(services)
  const placed = new Set<string>()
  const order: string[] = []
  let progress = true
  while (order.length < services.length && progress) {
    progress = false
    for (const service of services) {
      if (placed.has(service)) continue
      const needs = (dependsOn[service] ?? []).filter((name) => wanted.has(name) && name !== service)
      if (needs.every((name) => placed.has(name))) {
        placed.add(service)
        order.push(service)
        progress = true
      }
    }
  }
  for (const service of services) if (!placed.has(service)) order.push(service)
  return order
}

/**
 * One terminal tab per service. Each tab's `up` also starts the services it
 * depends on, so when tabs start together, two `up`s start the same container
 * at once and the second fails with "ports are not available … address
 * already in use" (user report 2026-12-03, on a clean start). Once any service
 * depends on another, the tabs start one after another in dependency order,
 * each waiting for the one above to be ready, so a dependency is already
 * running when its dependents' `up` gets to it.
 */
export function dockerStepsFor(groupPlan: DockerGroupPlan): ResolvedRunStep[] {
  const { group, plan, target } = groupPlan
  const dependsOn = plan.dependsOn ?? {}
  const chained = group.services.some((service) => (dependsOn[service] ?? []).some((name) => name !== service && group.services.includes(name)))
  const services = chained ? dependencyOrder(group.services, dependsOn) : group.services
  return services.map((service, index) => {
    const step: ResolvedRunStep = {
      key: dockerKeyOf({ projectRoot: group.projectRoot, service }),
      projectRoot: group.projectRoot,
      projectName: group.projectName,
      cwd: group.checkout,
      id: `docker:${service}`,
      name: service,
      command: commandLine(['docker', ...composeServiceUpArgs(target, service)]),
      start: chained && index > 0 ? 'after-previous' : 'now',
      readyTimeoutMs: DEFAULT_READY_TIMEOUT_MS,
      from: { command: 'shared', ready: 'shared' },
      docker: { projectRoot: group.projectRoot, service },
    }
    const ready = readyPortOf(plan, service)
    if (ready !== undefined) step.ready = ready
    return step
  })
}

/**
 * The Docker plans behind a resolution, kept beside it rather than in it: a
 * resolution crosses to the renderer, the plans (override, guard inputs) never
 * need to. Keyed by the resolution object, so a plan can never be read against
 * a resolution it was not made for.
 */
const plansByResolution = new WeakMap<object, ReadonlyMap<string, DockerGroupPlan>>()

export function attachDockerPlans(resolution: object, plans: ReadonlyMap<string, DockerGroupPlan>): void {
  if (plans.size > 0) plansByResolution.set(resolution, plans)
}

/** The Docker plans of a resolution, by project root — empty when it has none. */
export function dockerPlansOf(resolution: object): ReadonlyMap<string, DockerGroupPlan> {
  return plansByResolution.get(resolution) ?? new Map()
}

// ─── the source the store asks ───────────────────────────────────────────────

export interface ThreadDockerSourceDeps {
  fs: ComposeFs
  /** A folder's entries, or null when it is not a folder or cannot be read — tells an empty code folder from a real one. */
  entries?: (path: string) => Promise<string[] | null>
  /** The answers about which copy of another project a service runs. Without it nobody has answered. */
  choices?: Pick<CodeChoices, 'read'>
  overrides: Pick<OverrideFiles, 'pathFor'>
  /** The slug — `projectDataSlug` in the app; injectable only for tests. */
  slugOf?: (projectRoot: string) => string
  /** The projects' dev setups (dev-setup.ts). Absent: Compose files run as they are. */
  devSetups?: Pick<DevSetups, 'threadCopy'>
}

/** A project of the conversation: its folder, its name, and the conversation's checkout of it. */
export interface DockerScopeProject {
  root: string
  name: string
  cwd: string
}

export interface RunDockerSource {
  /**
   * The project's Docker group for a conversation, or null (no readable
   * Compose file). `others` are the conversation's other projects: a service
   * that binds one of them can run the conversation's own copy. Never throws.
   */
  groupFor(project: DockerScopeProject, threadId: string, others?: readonly DockerScopeProject[]): Promise<DockerGroupPlan | null>
}

/**
 * The project of the conversation a bind's source stands for: the last part
 * of the folder names it (its folder's name, or its name). A bind of the
 * project's own folder never stands for another project.
 */
export function sourceProjectOf(source: string, others: readonly DockerScopeProject[]): DockerScopeProject | undefined {
  const part = basename(source.replace(/[\\/]+$/, ''))
  if (part === '' || part === '.' || part === '..') return undefined
  const wanted = part.toLowerCase()
  return others.find((other) => basename(other.root).toLowerCase() === wanted || other.name.toLowerCase() === wanted)
}

export function createThreadDockerSource(deps: ThreadDockerSourceDeps): RunDockerSource {
  const slugOf = deps.slugOf ?? projectDataSlug

  /** True when a code folder is there and holds something: Docker makes an empty one in place of a missing one. */
  async function present(path: string): Promise<boolean> {
    try {
      if (!(await deps.fs.exists(path))) return false
      if (deps.entries === undefined) return true
      const entries = await deps.entries(path)
      return entries === null || entries.length > 0
    } catch {
      return true
    }
  }

  /**
   * What each service runs: another project of the conversation where the
   * file binds one (the conversation's copy, once a person said so), and
   * which services do not start — their code folder is missing, or the
   * question is still open, or a person chose to run that project here.
   */
  async function codeOf(
    project: DockerScopeProject,
    threadId: string,
    description: ComposeDescription,
    others: readonly DockerScopeProject[],
  ): Promise<{ skip: Record<string, string>; skipKinds: Record<string, RunDockerSkipKind>; codeSources: Record<string, string>; codeChoices: RunDockerCodeChoice[] }> {
    const skip: Record<string, string> = {}
    const skipKinds: Record<string, RunDockerSkipKind> = {}
    const skipAs = (service: string, kind: RunDockerSkipKind, reason: string): void => {
      if (skip[service] !== undefined) return
      skip[service] = reason
      skipKinds[service] = kind
    }
    const codeSources: Record<string, string> = {}
    const codeChoices: RunDockerCodeChoice[] = []
    for (const service of description.services) {
      if (!service.readable) continue
      for (const bind of service.binds) {
        if (!bind.relative || bind.outside) continue
        const source = sourceProjectOf(bind.source, others)
        if (source !== undefined) {
          let choice: CodeChoice | null = null
          try {
            choice = deps.choices === undefined ? null : await deps.choices.read(threadId, project.root, source.root)
          } catch {
            choice = null
          }
          if (!codeChoices.some((entry) => entry.service === service.name && entry.sourceRoot === source.root)) {
            codeChoices.push({ service: service.name, sourceRoot: source.root, sourceName: source.name, choice })
          }
          if (choice === 'use') codeSources[bind.source] = source.cwd
          else if (choice === 'skip') skipAs(service.name, 'local', skippedForLocalSentence(source.name))
          else skipAs(service.name, 'awaiting', DOCKER_SENTENCE.awaitingChoice)
          continue
        }
        // The project's own folder is there: the Compose file was read from it.
        const own = normalize(bind.source) === '.'
        if (bind.code && !own && !(await present(join(project.cwd, bind.source)))) skipAs(service.name, 'no-code', DOCKER_SENTENCE.codeMissing)
      }
    }
    return { skip, skipKinds, codeSources, codeChoices }
  }

  return {
    groupFor: async (project, threadId, others = []) => {
      try {
        if (!isAbsolute(project.cwd)) return null
        // Read from the conversation's checkout on every resolve (FR-4).
        const compose = await readComposeDescription(project.cwd, deps.fs)
        if (compose === null) return null
        const projectSlug = slugOf(project.root)
        const { skip, skipKinds, codeSources, codeChoices } = await codeOf(project, threadId, compose.description, others.filter((other) => other.root !== project.root && isAbsolute(other.cwd)))
        const plan = threadComposeOverride({ project: compose.description, projectSlug, threadId, checkout: project.cwd, skip, codeSources })
        if (plan.readableServices.length === 0) return null
        const target: ComposeTarget = {
          projectName: composeProjectName(project.root, compose.text),
          checkout: plan.checkout,
          composeFile: join(plan.checkout, compose.file),
          projectOverride: compose.projectOverride === null ? null : join(plan.checkout, compose.projectOverride),
          overridePath: deps.overrides.pathFor(projectSlug, threadId),
          devSetup: (await deps.devSetups?.threadCopy(projectSlug, threadId, plan.checkout)) ?? null,
          profiles: [...plan.profiles],
        }
        const group: RunDockerGroup = {
          projectRoot: project.root,
          projectName: project.name,
          threadId,
          checkout: plan.checkout,
          services: [...plan.readableServices],
          dataServices: [...plan.dataServices],
          volumes: plan.volumes.map((volume) => volume.name),
          unreadable: plan.unreadable.map((entry) => ({ ...entry, kind: skipKinds[entry.service] ?? 'unreadable' })),
          codeChoices,
          folded: [],
          notes: [
            ...plan.sharedVolumes.map((entry) => entry.reason),
            ...plan.sharedBinds.map((entry) => entry.reason),
            ...plan.problems,
          ].filter((note, index, all) => all.indexOf(note) === index),
        }
        return { group, plan, target }
      } catch {
        return null
      }
    },
  }
}

// ─── the port the supervisor drives ──────────────────────────────────────────

export type DockerPrepareResult =
  | { ok: false; kind: 'port-clash' | 'docker-unavailable'; detail: string; offerOpenDocker: boolean }
  | {
      ok: true
      /** Per project: ready to start (and whether its volumes were just made), or why not. */
      projects: Map<string, DockerProjectOutcome>
    }

/**
 * One project after the switch: ready (and whether its volumes were just
 * made), or why not. A ready project may still have services left out, each
 * with its sentence: an image that didn't build, and the services that need it.
 */
export type DockerProjectOutcome =
  | { ok: true; newVolumes: boolean; leftOut?: Record<string, string> }
  | { ok: false; detail: string }

/** One migration or seed of a group, through the guard. */
export type DockerDataItem =
  | { kind: 'migration' | 'seed'; name: string; run: { command: string; cwd: string } }
  | { kind: 'migration' | 'seed'; name: string; refused: string }

export interface RunDockerPort {
  /**
   * Before a conversation's group starts: refuse a port clash, check Docker
   * answers, stop whichever conversation's services are live (`beforeStop`
   * first, so the supervisor can mark their tabs stopped), write each
   * override and (re)create the containers. Never throws.
   */
  prepare(input: {
    threadId: string
    groups: DockerGroupPlan[]
    beforeStop: (threadId: string) => void
    /** Each image as it starts and stops building. Optional: a caller that shows no progress passes none. */
    onBuild?: (projectRoot: string, service: string, building: boolean) => void
    /** Each new step of an image's build, as it begins. */
    onBuildProgress?: (projectRoot: string, service: string, progress: BuildProgress) => void
    /**
     * Services created while the images still build — they need no image built
     * here, nor anything that does — so they can start now. The outcome still
     * lists the whole group.
     */
    onEarlyStart?: (projectRoot: string, services: string[]) => void
    /** Build every image again, with a fresh base image, even when one was built for this code. */
    rebuild?: boolean
  }): Promise<DockerPrepareResult>
  /** The group's migrations (every Run) and seeds (new volumes only), each through the guard. Never throws. */
  dataCommands(groupPlan: DockerGroupPlan, newVolumes: boolean): Promise<{ items: DockerDataItem[]; notice: string | null }>
  /** A service's last lines, or null when Docker did not say. */
  lastLines(groupPlan: DockerGroupPlan, service: string): Promise<string | null>
  /**
   * Wait until this conversation's container for the service is ready: healthy
   * when it has a health check, running when it has none. A published port is
   * no proof — Docker's own forwarder answers it before the app listens.
   */
  waitReady(groupPlan: DockerGroupPlan, service: string): ReadyWait
  /**
   * Keep looking at a conversation's running containers, every
   * DOCKER_HEALTH_INTERVAL_MS while `active()` holds, and report each
   * service whose trouble changed. Two Docker calls per look, for the whole
   * project, never one per service.
   */
  watchHealth?(groupPlan: DockerGroupPlan, report: (changes: ServiceHealthChange[]) => void, active: () => boolean): HealthWatch
  /** Stop every service of a conversation, in every project. Never throws; false when Docker did not manage it. */
  stopThread(threadId: string): Promise<boolean>
  openDocker(): Promise<OpenDockerResult>
}

export interface ThreadDockerDeps {
  runner: DockerRunner
  overrides: Pick<OverrideFiles, 'write'>
  /** Files of a checkout (`.env`, `.env.local`) — read-only. */
  fs: ComposeFs
  detectDataCommands: (root: string) => Promise<DataCommands>
  /**
   * A conversation's Docker groups (every project), or null when the
   * conversation is unknown — used to stop the live one with its own files.
   */
  resolveThread: (threadId: string) => Promise<DockerGroupPlan[] | null>
  /** The environment a local command inherits; its database variables count too. */
  processEnv: Record<string, string | undefined>
  /** electron's `shell.openPath`. */
  opener: (path: string) => Promise<string>
  slugOf?: (projectRoot: string) => string
  /** Waits between checks that the thread's containers run — a timer by default. */
  wait?: (ms: number) => Promise<void>
  /**
   * Waits between looks at running containers — an unref'd timer by default.
   * Separate from `wait`: an instant `wait` must never make the watch spin.
   */
  healthWait?: (ms: number) => Promise<void>
  /**
   * The person's `~/.netrc`, or null when there is none. Absent: a build's
   * empty login pair stays empty (tests never read the real file).
   */
  netrc?: () => Promise<string | null>
  /**
   * `git`, for reading what a build context holds, so an image already built
   * for the same code is reused (image-cache.ts). Absent: every start builds.
   */
  git?: DockerRunner
  /**
   * Waits, at most `timeoutMs`, until nothing answers on a port of this
   * computer; true when it is free. Absent: no wait (tests that do not ask).
   */
  waitPortFree?: (port: number, timeoutMs: number) => Promise<boolean>
}

/**
 * How long a start waits for a port a recreated container let go of. Docker
 * Desktop frees a removed container's port a moment after the container is
 * gone; starting the new one sooner fails with "address already in use".
 */
export const PORT_RELEASE_WAIT_MS = 15_000

/** How long the data step waits for this thread's containers to run, and how often it looks. */
export const DATA_RUNNING_CHECKS = 15
export const DATA_RUNNING_INTERVAL_MS = 2_000

/** Every service's resolved environment, from `compose config`; null when it cannot be read. */
export function serviceEnvironmentsFrom(configJson: string): Record<string, Record<string, string>> | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(configJson)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const services = (parsed as { services?: unknown }).services
  if (typeof services !== 'object' || services === null) return null
  const out: Record<string, Record<string, string>> = {}
  for (const [name, service] of Object.entries(services as Record<string, unknown>)) {
    const env: Record<string, string> = {}
    const raw = typeof service === 'object' && service !== null ? (service as { environment?: unknown }).environment : undefined
    if (Array.isArray(raw)) {
      for (const entry of raw) {
        if (typeof entry !== 'string') continue
        const at = entry.indexOf('=')
        if (at > 0) env[entry.slice(0, at)] = entry.slice(at + 1)
      }
    } else if (typeof raw === 'object' && raw !== null) {
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof value === 'string') env[key] = value
        else if (typeof value === 'number' || typeof value === 'boolean') env[key] = String(value)
      }
    }
    out[name] = env
  }
  return out
}

/** Every service's command from `compose config`, as one line each; null when it cannot be read. */
export function serviceCommandsFrom(configJson: string): Record<string, string> | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(configJson)
  } catch {
    return null
  }
  const services = typeof parsed === 'object' && parsed !== null ? (parsed as { services?: unknown }).services : undefined
  if (typeof services !== 'object' || services === null) return null
  const out: Record<string, string> = {}
  for (const [name, service] of Object.entries(services as Record<string, unknown>)) {
    const raw = typeof service === 'object' && service !== null ? (service as { command?: unknown }).command : undefined
    const text = Array.isArray(raw) ? raw.filter((part) => typeof part === 'string').join(' ') : typeof raw === 'string' ? raw : ''
    out[name] = text.replace(/\s+/g, ' ').trim()
  }
  return out
}

/** Words that only say how a tool is launched, never what it does. */
const LAUNCHERS = [/^uv run /, /^poetry run /, /^pipenv run /, /^pdm run /, /^npx /, /^pnpm (exec |dlx )?/, /^yarn (run )?/, /^bunx /, /^bun (run )?/, /^python3? -m /]

/** A command without its launcher: `uv run alembic upgrade head` → `alembic upgrade head`. */
export function commandCore(command: string): string {
  let core = command.replace(/\s+/g, ' ').trim()
  for (let changed = true; changed; ) {
    changed = false
    for (const launcher of LAUNCHERS) {
      const next = core.replace(launcher, '')
      if (next !== core) {
        core = next
        changed = true
      }
    }
  }
  return core
}

/**
 * The started service that already runs a data command each time it starts —
 * its own command holds the same tool and arguments — or null. Flow then does
 * not run the command a second time.
 */
export function serviceRunningItself(command: string, commands: Readonly<Record<string, string>>, services: readonly string[]): string | null {
  const core = commandCore(command)
  if (core.split(' ').length < 2) return null
  return services.find((service) => (commands[service] ?? '').includes(core)) ?? null
}

function lastLinesOf(text: string, count: number): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== '')
    .slice(-count)
    .join('\n')
}

function withLines(sentence: string, output: string): string {
  const lines = lastLinesOf(output, 5)
  return lines === '' ? sentence : `${sentence} Docker said:\n${lines}`
}

/** How long a service may take to report ready, and how often Flow asks. */
export const DOCKER_READY_TIMEOUT_MS = 20 * 60_000
export const DOCKER_READY_INTERVAL_MS = 2_000

/**
 * Whether a container is ready, from `docker ps` State and Status: running and,
 * when it has a health check, healthy. Docker writes the health in the Status
 * (`Up 3 minutes (healthy)`, `(health: starting)`, `(unhealthy)`).
 */
export function containerReady(state: string, status: string): boolean {
  if (state.trim().toLowerCase() !== 'running') return false
  const health = /\((healthy|unhealthy|health: [a-z]+)\)/i.exec(status)?.[1]?.toLowerCase()
  return health === undefined || health === 'healthy'
}

/** Where an image's build is: its step, then the instruction it runs. */
export function buildProgressSentence(progress: BuildProgress): string {
  return `Building its image · step ${progress.step} of ${progress.total}\n> ${progress.line}`
}

/** The sentence when one service's image didn't build. */
export function buildFailedSentence(service: string, others: 'none-start' | 'others-start' = 'none-start'): string {
  return others === 'none-start'
    ? `The ${service} image didn't build, so this conversation's services didn't start.`
    : `The ${service} image didn't build, so it doesn't start. The other services start.`
}

const BUILD_TARGET = /target ([\w.-]+): failed to solve/
const BUILD_STEP_PREFIX = /^#\d+\s+\d+(?:\.\d+)?\s+/
const DOCKERFILE_EXCERPT = /^\s*\d+\s*\|/
const BUILD_ERROR = /\b(error|caused by|failed to fetch|unauthori[sz]ed|forbidden|denied|401|403|404)\b/i
const BUILD_LOGIN = /\b(401|403|unauthori[sz]ed|forbidden|authentication|credentials)\b/i
const BUILD_ERROR_LINES = 6

/**
 * Why `compose create` failed, in words. A build failure names the image and
 * keeps the build's own error lines; the last lines of BuildKit's output are
 * mostly the Dockerfile excerpt around the step, which says where and not why.
 */
export function createFailureDetail(output: string, others: 'none-start' | 'others-start' = 'none-start'): string {
  const target = BUILD_TARGET.exec(output)
  if (target === null) return withLines(DOCKER_SENTENCE.createFailed, output)
  const errors = output
    .split(/\r?\n/)
    .map((line) => line.replace(BUILD_STEP_PREFIX, '').trimEnd())
    .filter((line) => line.trim() !== '' && !DOCKERFILE_EXCERPT.test(line) && !/^-+$/.test(line.trim()))
    .filter((line) => BUILD_ERROR.test(line))
  const kept = [...new Set(errors)].slice(-BUILD_ERROR_LINES)
  const sentence = buildFailedSentence(target[1] ?? '', others)
  const login = kept.some((line) => BUILD_LOGIN.test(line)) ? ` ${DOCKER_SENTENCE.buildLogin}` : ''
  const lines = kept.length > 0 ? kept.join('\n') : lastLinesOf(output, 5)
  return lines === '' ? `${sentence}${login}` : `${sentence}${login} Docker said:\n${lines}`
}

/** The image a BuildKit failure names, or null when the failure wasn't a build. */
export function failedBuildTarget(output: string): string | null {
  return BUILD_TARGET.exec(output)?.[1] ?? null
}

/**
 * The services Compose builds to create `services`: those with a build, among
 * them and everything they need. Unreadable output → null (build as one).
 */
/**
 * The services that need no image built here, nor anything that does, through
 * every chain of what they need — they can be created while the images build.
 * Empty when the configuration cannot be read.
 */
export function startsBeforeBuilds(configJson: string, services: readonly string[], building?: ReadonlySet<string>): string[] {
  let table: Record<string, { build?: unknown; depends_on?: unknown } | null>
  try {
    const all = (JSON.parse(configJson) as { services?: unknown } | null)?.services
    if (typeof all !== 'object' || all === null) return []
    table = all as typeof table
  } catch {
    return []
  }
  const needsOf = (name: string): string[] => {
    const raw = table[name]?.depends_on
    if (Array.isArray(raw)) return raw.filter((entry): entry is string => typeof entry === 'string')
    return typeof raw === 'object' && raw !== null ? Object.keys(raw) : []
  }
  // `building`: the services whose image is built on this start — the rest already have theirs.
  const builds = (name: string): boolean =>
    building !== undefined ? building.has(name) : table[name]?.build !== undefined && table[name]?.build !== null
  return services.filter((service) => {
    if (!(service in table)) return false
    const seen = new Set<string>()
    const queue = [service]
    while (queue.length > 0) {
      const name = queue.shift()!
      if (seen.has(name)) continue
      seen.add(name)
      if (builds(name)) return false
      queue.push(...needsOf(name))
    }
    return true
  })
}

export function buildableIn(configJson: string, services: readonly string[]): string[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(configJson)
  } catch {
    return null
  }
  const all = (parsed as { services?: unknown } | null)?.services
  if (typeof all !== 'object' || all === null) return null
  const table = all as Record<string, { build?: unknown; depends_on?: unknown } | null>
  const needsOf = (name: string): string[] => {
    const raw = table[name]?.depends_on
    if (Array.isArray(raw)) return raw.filter((entry): entry is string => typeof entry === 'string')
    return typeof raw === 'object' && raw !== null ? Object.keys(raw) : []
  }
  const seen = new Set<string>()
  const queue = [...services]
  while (queue.length > 0) {
    const name = queue.shift()!
    if (seen.has(name) || !(name in table)) continue
    seen.add(name)
    queue.push(...needsOf(name))
  }
  return [...seen].filter((name) => table[name]?.build !== undefined && table[name]?.build !== null)
}

/** The sentence for a service left out because a service it needs didn't build. */
export function needsFailedSentence(service: string): string {
  return `It needs ${service}, whose image didn't build, so it doesn't start.`
}

/**
 * Every service that needs `failed`, directly or through another, from the
 * resolved Compose configuration Docker prints. Unreadable output → none.
 */
export function dependentsIn(configJson: string, failed: string): string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(configJson)
  } catch {
    return []
  }
  const services = (parsed as { services?: unknown } | null)?.services
  if (typeof services !== 'object' || services === null) return []
  const needs = new Map<string, string[]>()
  for (const [name, service] of Object.entries(services as Record<string, unknown>)) {
    const raw = (service as { depends_on?: unknown } | null)?.depends_on
    const list = Array.isArray(raw)
      ? raw.filter((entry): entry is string => typeof entry === 'string')
      : typeof raw === 'object' && raw !== null
        ? Object.keys(raw)
        : []
    needs.set(name, list)
  }
  const out = new Set<string>()
  let grew = true
  while (grew) {
    grew = false
    for (const [name, list] of needs) {
      if (out.has(name) || name === failed) continue
      if (list.some((need) => need === failed || out.has(need))) {
        out.add(name)
        grew = true
      }
    }
  }
  return [...out]
}

function definedEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) if (typeof value === 'string') out[key] = value
  return out
}

export function createThreadDocker(deps: ThreadDockerDeps): RunDockerPort {
  const { runner } = deps
  const slugOf = deps.slugOf ?? projectDataSlug

  /** Stop a thread's running containers by label alone — when its own files cannot be found. */
  async function stopByLabel(threadId: string): Promise<boolean> {
    const listed = await runner.run(['ps', '-q', '--filter', `label=${LABEL_THREAD}=${threadId}`], { timeoutMs: DOCKER_STOP_TIMEOUT_MS })
    if (!listed.ok) return false
    const ids = listed.stdout.split(/\s+/).filter((id) => id !== '')
    if (ids.length === 0) return true
    const stopped = await runner.run(['stop', ...ids], { timeoutMs: DOCKER_STOP_TIMEOUT_MS })
    return stopped.ok
  }

  /**
   * Before the services start: a published port whose service is not running
   * yet may still be held by the container a create just replaced (or one the
   * other conversation's stop just ended). Wait, briefly, for it to be let go.
   * A port still taken afterwards is left to Compose, whose start says so.
   */
  async function waitForReleasedPorts(projectRoot: string, plan: DockerGroupPlan['plan']): Promise<void> {
    const waitPortFree = deps.waitPortFree
    if (waitPortFree === undefined) return
    const ports = plan.publishedPorts.filter((port) => port.protocol.toLowerCase() === 'tcp')
    if (ports.length === 0) return
    let running = new Set<string>()
    try {
      const containers = await listThreadContainers(runner, slugOf(projectRoot), plan.threadId)
      if (containers.ok) running = new Set(containers.items.filter((item) => item.state === 'running' && item.service !== null).map((item) => item.service as string))
    } catch {
      // unknown: wait for every port, which costs nothing when they are free
    }
    const waiting = [...new Set(ports.filter((port) => !running.has(port.service)).map((port) => port.published))]
    await Promise.all(waiting.map((port) => waitPortFree(port, PORT_RELEASE_WAIT_MS).catch(() => false)))
  }

  async function stopThread(threadId: string): Promise<boolean> {
    try {
      const groups = await deps.resolveThread(threadId)
      let ok = true
      for (const groupPlan of groups ?? []) {
        // Every thread of a project shares one Compose project name, so a
        // compose stop stops whichever thread is live. Only the live thread
        // takes the polite path; any other is stopped by its label below.
        const live = await liveThread(runner, slugOf(groupPlan.group.projectRoot))
        if (!live.ok) {
          ok = false
          continue
        }
        if (live.threadId !== threadId) continue
        const result = await runner.run(composeStopArgs(groupPlan.target), { timeoutMs: DOCKER_STOP_TIMEOUT_MS })
        if (!result.ok) ok = false
      }
      // Anything still carrying its label (a project whose file moved, an
      // unknown conversation) is stopped by label — compose stop is the
      // polite path, the label is the guarantee.
      const leftovers = await stopByLabel(threadId)
      const polite = groups !== null && groups.length > 0 && ok
      return polite || leftovers
    } catch {
      return false
    }
  }

  /**
   * One line in the slow log per start, naming how long each step took, so a
   * slow start can be read instead of guessed (the timer writes nothing for a
   * fast one, and nothing at all where no log is set up, as in tests).
   */
  async function prepareNow(input: Parameters<RunDockerPort['prepare']>[0]): Promise<DockerPrepareResult> {
    const timer = new StepTimer('docker start')
    try {
      return await prepareSteps(input, timer)
    } finally {
      timer.recordIfSlow()
    }
  }

  async function prepareSteps(
    { threadId, groups, beforeStop, onBuild, onBuildProgress, onEarlyStart, rebuild }: Parameters<RunDockerPort['prepare']>[0],
    timer: StepTimer,
  ): Promise<DockerPrepareResult> {
      const clash = publishedPortClash(groups.map((entry) => ({ projectName: entry.group.projectName, publishedPorts: entry.plan.publishedPorts })))
      if (clash !== null) {
        return { ok: false, kind: 'port-clash', detail: portClashSentence(clash.first, clash.second, clash.port), offerOpenDocker: false }
      }
      const available = await timer.step('docker answers', () => dockerAvailability(runner))
      if (!available.available) {
        return { ok: false, kind: 'docker-unavailable', detail: available.detail, offerOpenDocker: available.reason === 'not-running' }
      }

      // Whose data is live, in any project of this conversation.
      const live = new Set<string>()
      for (const entry of groups) {
        try {
          const answer = await timer.step('whose services run', () => liveThread(runner, slugOf(entry.group.projectRoot)))
          if (answer.ok && answer.threadId !== null && answer.threadId !== threadId) live.add(answer.threadId)
        } catch {
          // unreadable: the create below recreates the containers anyway
        }
      }
      const projects = new Map<string, DockerProjectOutcome>()
      for (const other of live) {
        beforeStop(other)
        if (!(await timer.step('stop the other conversation', () => stopThread(other)))) {
          for (const entry of groups) projects.set(entry.group.projectRoot, { ok: false, detail: DOCKER_SENTENCE.stopFailed })
          return { ok: true, projects }
        }
      }

      for (const entry of groups) {
        const { group, plan, target } = entry
        // Renew anonymous volumes (and so recreate) only when this
        // conversation's own containers are not all that is here.
        let ownContainers = false
        try {
          ownContainers = await timer.step('whose containers are here', () => containersAllOf(runner, slugOf(group.projectRoot), threadId))
        } catch {
          ownContainers = false
        }
        const renewAlways = rebuild === true || !ownContainers
        let newVolumes = false
        try {
          const existing = await timer.step('list volumes', () => listThreadVolumes(runner, slugOf(group.projectRoot), threadId, { sizes: false }))
          if (existing.ok) {
            const names = new Set(existing.items.map((item) => item.name))
            newVolumes = plan.volumes.some((volume) => !names.has(volume.name))
          }
        } catch {
          newVolumes = false
        }
        try {
          await deps.overrides.write(plan)
        } catch {
          projects.set(group.projectRoot, { ok: false, detail: DOCKER_SENTENCE.overrideFailed })
          continue
        }
        // Each image builds on its own, all at once, so every one that fails
        // is known in one pass and each service can say it is building. An
        // image that doesn't build leaves out itself and what needs it; the
        // rest still start.
        const leftOut: Record<string, string> = {}
        let config: string | null = null
        try {
          const read = await timer.step('read the Compose file', () =>
            runner.run([...composeBaseArgs(target), 'config', '--format', 'json'], {
              cwd: target.checkout,
              timeoutMs: DOCKER_STOP_TIMEOUT_MS,
            }),
          )
          if (read.ok) config = read.stdout
        } catch {
          config = null
        }
        const buildable = config === null ? null : buildableIn(config, group.services)
        // Logins a build asks for and nobody gave it, from the person's own
        // netrc — passed to these calls only, and removed from what is shown.
        const loginEnv: Record<string, string> = {}
        if (config !== null && buildable !== null && deps.netrc !== undefined) {
          const reads = { netrc: deps.netrc, readFile: (path: string) => deps.fs.readFile(path) }
          for (const service of buildable) Object.assign(loginEnv, await buildLoginEnv(config, service, reads))
        }
        const callEnv = Object.keys(loginEnv).length === 0 ? {} : { env: loginEnv }
        // An image already built for exactly this code is reused: the shared
        // name is pointed at it and nothing builds (image-cache.ts).
        const keyed = new Map<string, string>()
        const reused = new Set<string>()
        if (config !== null && buildable !== null && buildable.length > 0 && deps.git !== undefined) {
          // A rebuild looks the keys up (to keep the new images under them) but reuses nothing.
          const reads = { git: deps.git, readFile: (path: string) => deps.fs.readFile(path) }
          const slug = slugOf(group.projectRoot)
          await timer.step('find built images', () => Promise.all(
            buildable.map(async (service) => {
              const key = await imageKeyOf(config!, service, reads)
              if (key === null) return
              const ref = `${keyedImageRepository(slug, service)}:${key}`
              keyed.set(service, ref)
              if (rebuild === true || !(await imageExists(runner, ref))) return
              if (await tagImage(runner, ref, composeImageName(config!, target.projectName, service))) reused.add(service)
            }),
          ))
        }
        const toBuild = buildable === null ? null : buildable.filter((service) => !reused.has(service))
        let firstBuildFailure: string | null = null
        // What needs no image built here starts while the images build.
        const early =
          config !== null && toBuild !== null && toBuild.length > 0 ? startsBeforeBuilds(config, group.services, new Set(toBuild)) : []
        let earlyCreated: string[] = []
        const earlyTask = async (): Promise<void> => {
          if (early.length === 0) return
          try {
            const created = await timer.step('create what needs no build', () =>
              runner.run(composeCreateArgs(target, early, { renew: renewAlways }), { cwd: target.checkout, timeoutMs: DOCKER_CREATE_TIMEOUT_MS, ...callEnv }),
            )
            if (!created.ok) return
            earlyCreated = early
            onEarlyStart?.(group.projectRoot, early)
          } catch {
            // not created early: the create below makes them with the rest
          }
        }
        if (toBuild !== null && toBuild.length > 0) {
          const builds = toBuild.map(async (service) => {
              onBuild?.(group.projectRoot, service, true)
              try {
                const built = await timer.step(`build ${service}`, () => runner.run([...composeBaseArgs(target), 'build', ...(rebuild === true ? ['--pull'] : []), service], {
                  cwd: target.checkout,
                  timeoutMs: DOCKER_CREATE_TIMEOUT_MS,
                  ...callEnv,
                  ...(onBuildProgress === undefined
                    ? {}
                    : { onOutput: buildProgressReader((progress) => onBuildProgress(group.projectRoot, service, progress)) }),
                }))
                const ref = keyed.get(service)
                if (built.ok && ref !== undefined && config !== null) {
                  // Kept under its key, so the next start with this code reuses it.
                  if (await tagImage(runner, composeImageName(config, target.projectName, service), ref)) {
                    await pruneKeyedImages(runner, ref.slice(0, ref.lastIndexOf(':')), ref.slice(ref.lastIndexOf(':') + 1))
                  }
                }
                if (!built.ok) {
                  const output = withoutSecrets(`${built.stdout}\n${built.stderr}`, loginEnv)
                  const named = failedBuildTarget(output) === null ? `target ${service}: failed to solve\n${output}` : output
                  leftOut[service] = createFailureDetail(named, 'others-start')
                  firstBuildFailure ??= createFailureDetail(named)
                }
              } catch {
                leftOut[service] = buildFailedSentence(service, 'others-start')
                firstBuildFailure ??= buildFailedSentence(service)
              } finally {
                onBuild?.(group.projectRoot, service, false)
              }
            })
          await Promise.all([...builds, earlyTask()])
          for (const image of Object.keys(leftOut)) {
            for (const dependent of dependentsIn(config ?? '', image)) {
              if (!(dependent in leftOut)) leftOut[dependent] = needsFailedSentence(image)
            }
          }
        }
        let remaining = group.services.filter((service) => !(service in leftOut) && !earlyCreated.includes(service))
        const startedSome = earlyCreated.length > 0
        let failure: string | null = remaining.length === 0 && !startedSome ? firstBuildFailure ?? DOCKER_SENTENCE.createFailed : null
        // The create is the safety net: what it still fails to build is left
        // out the same way. One more try per image left out, never more.
        while (failure === null && remaining.length > 0) {
          const created = await timer.step('create the services', () =>
            runner.run(composeCreateArgs(target, remaining, { noDeps: startedSome, renew: renewAlways || (toBuild !== null && toBuild.length > 0) }), {
              cwd: target.checkout,
              timeoutMs: DOCKER_CREATE_TIMEOUT_MS,
              ...callEnv,
            }),
          )
          if (created.ok) break
          const output = withoutSecrets(`${created.stdout}\n${created.stderr}`, loginEnv)
          const detail = createFailureDetail(output)
          const image = failedBuildTarget(output)
          if (image === null || image in leftOut) {
            failure = detail
            break
          }
          leftOut[image] = createFailureDetail(output, 'others-start')
          const dependents = config === null ? [] : dependentsIn(config, image)
          for (const dependent of dependents) if (!(dependent in leftOut)) leftOut[dependent] = needsFailedSentence(image)
          remaining = remaining.filter((service) => !(service in leftOut))
          if (remaining.length === 0) {
            if (!startedSome) failure = detail
            break
          }
        }
        if (failure !== null) {
          projects.set(group.projectRoot, { ok: false, detail: failure })
          continue
        }
        await timer.step('wait for ports to be let go', () => waitForReleasedPorts(group.projectRoot, plan))
        projects.set(
          group.projectRoot,
          Object.keys(leftOut).length > 0 ? { ok: true, newVolumes, leftOut } : { ok: true, newVolumes },
        )
      }
      return { ok: true, projects }
  }

  /**
   * True once this thread's own containers run every service a data command
   * needs, and no other thread's do. A port that answers proves nothing: a
   * server already on this computer can hold it while Compose fails to bind.
   */
  async function ourServicesRun(groupPlan: DockerGroupPlan): Promise<boolean> {
    const { group, plan } = groupPlan
    const slug = slugOf(group.projectRoot)
    const needed = [...new Set([...plan.dataServices, ...(plan.appService !== null ? [plan.appService] : [])])]
    const wait = deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    for (let check = 0; check < DATA_RUNNING_CHECKS; check += 1) {
      if (check > 0) await wait(DATA_RUNNING_INTERVAL_MS)
      try {
        const live = await liveThread(runner, slug)
        if (!live.ok) continue
        if (live.threadId !== null && live.threadId !== plan.threadId) return false
        const containers = await listThreadContainers(runner, slug, plan.threadId)
        if (!containers.ok) continue
        const running = new Set(containers.items.filter((item) => item.state === 'running').map((item) => item.service))
        if (needed.every((service) => running.has(service))) return true
      } catch {
        // unanswered: look again
      }
    }
    return false
  }

  /** The resolved Compose file as JSON, or null when Docker did not say. */
  async function resolvedConfig(target: ComposeTarget): Promise<string | null> {
    try {
      const result = await runner.run([...composeBaseArgs(target), 'config', '--format', 'json'], {
        cwd: target.checkout,
        timeoutMs: DOCKER_LOGS_TIMEOUT_MS,
      })
      return result.ok ? result.stdout : null
    } catch {
      return null
    }
  }

  async function dataCommandsNow(groupPlan: DockerGroupPlan, newVolumes: boolean): Promise<{ items: DockerDataItem[]; notice: string | null }> {
      const { group, plan, target } = groupPlan
      // Detection is the only source; every command it finds goes through
      // the guard below (never around it).
      let found: DataCommands
      try {
        found = await deps.detectDataCommands(group.checkout)
      } catch {
        found = { migrations: [], seeds: [] }
      }
      // Every address the command could use: the checkout's env files AND
      // the environment it inherits. Each source is read on its own, so a
      // variable one source sets never hides the other's.
      const fileEnv: Record<string, string> = {}
      for (const file of ['.env', '.env.local']) {
        try {
          const text = await deps.fs.readFile(join(group.checkout, file))
          if (text !== null) Object.assign(fileEnv, parseEnvFile(text))
        } catch {
          // unreadable: contributes nothing
        }
      }
      const addresses = [...new Set([...databaseAddressesFrom(fileEnv), ...databaseAddressesFrom(definedEnv(deps.processEnv))])]

      const asked: Array<{ kind: 'migration' | 'seed'; found: DetectedCommand }> = [
        ...found.migrations.map((entry) => ({ kind: 'migration' as const, found: entry })),
        ...(newVolumes ? found.seeds.map((entry) => ({ kind: 'seed' as const, found: entry })) : []),
      ]
      const notice = found.migrations.length === 0 ? DOCKER_SENTENCE.noMigrations : null
      if (asked.length === 0) return { items: [], notice }
      // A service that updates (or fills) the database itself each time it
      // starts already did this one: Flow does not run it a second time.
      const config = await resolvedConfig(target)
      const commands = config === null ? null : serviceCommandsFrom(config)
      const wanted = commands === null ? asked : asked.filter(({ found: entry }) => serviceRunningItself(entry.command, commands, group.services) === null)
      if (wanted.length === 0) return { items: [], notice: null }
      if (!(await ourServicesRun(groupPlan))) {
        return {
          items: wanted.map(({ kind }) => ({ kind, name: kind === 'migration' ? 'Update database' : 'Fill new database', refused: DOCKER_SENTENCE.notOurs })),
          notice,
        }
      }
      const needsEnvironment = plan.appService !== null || wanted.some(({ found: entry }) => entry.service !== undefined)
      const environments = needsEnvironment && config !== null ? serviceEnvironmentsFrom(config) : null
      const items: DockerDataItem[] = wanted.map(({ kind, found: entry }) => {
        const name = kind === 'migration' ? 'Update database' : 'Fill new database'
        const guarded = guardMigration({
          command: entry.command,
          plan,
          databaseAddresses: addresses,
          serviceEnvironments: environments,
          ...(entry.service !== undefined ? { composeService: entry.service } : {}),
        })
        switch (guarded.kind) {
          case 'inside':
            return { kind, name, run: { command: commandLine(['docker', ...composeExecArgs(target, guarded.service, guarded.command)]), cwd: group.checkout } }
          case 'service':
            return { kind, name, run: { command: commandLine(['docker', ...composeRunArgs(target, guarded.service)]), cwd: group.checkout } }
          case 'local':
            return { kind, name, run: { command: guarded.command, cwd: group.checkout } }
          case 'refused':
            return { kind, name, refused: guarded.reason }
        }
      })
      return { items, notice }
  }

  async function lastLinesNow(groupPlan: DockerGroupPlan, service: string): Promise<string | null> {
    try {
      const result = await runner.run(composeLogsArgs(groupPlan.target, service), {
        cwd: groupPlan.target.checkout,
        timeoutMs: DOCKER_LOGS_TIMEOUT_MS,
      })
      if (!result.ok) return null
      const lines = lastLinesOf(`${result.stdout}\n${result.stderr}`, EARLY_EXIT_LINES)
      return lines === '' ? null : lines
    } catch {
      return null
    }
  }

  /** How much memory Docker has for all containers, in bytes; null when it did not say. */
  async function dockerMemory(): Promise<number | null> {
    try {
      const result = await runner.run(['info', '--format', '{{.MemTotal}}'], { timeoutMs: DOCKER_STOP_TIMEOUT_MS })
      const bytes = Number.parseInt(result.stdout.trim(), 10)
      return result.ok && Number.isFinite(bytes) && bytes > 0 ? bytes : null
    } catch {
      return null
    }
  }

  // One switch at a time: two threads preparing at once would recreate the
  // same shared container names in turn, and the first would then start the
  // second one's containers.
  let switching: Promise<unknown> = Promise.resolve()

  return {
    prepare(args) {
      const next = switching.then(() => prepareNow(args))
      switching = next.catch(() => undefined)
      return next
    },

    async dataCommands(groupPlan, newVolumes) {
      return dataCommandsNow(groupPlan, newVolumes)
    },

    waitReady(groupPlan, service) {
      const wait = deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
      let cancelled = false
      const slug = sanitizeProjectSlug(slugOf(groupPlan.group.projectRoot))
      const checks = Math.ceil(DOCKER_READY_TIMEOUT_MS / DOCKER_READY_INTERVAL_MS)
      const result = (async (): Promise<ReadyOutcome> => {
        for (let check = 0; check < checks; check += 1) {
          if (cancelled) return 'cancelled'
          if (check > 0) await wait(DOCKER_READY_INTERVAL_MS)
          if (cancelled) return 'cancelled'
          try {
            const answer = await runner.run(
              [
                'ps',
                '--all',
                '--filter',
                `label=${LABEL_PROJECT}=${slug}`,
                '--filter',
                `label=${LABEL_THREAD}=${groupPlan.plan.threadId}`,
                '--filter',
                `label=com.docker.compose.service=${service}`,
                '--format',
                '{{.State}}\t{{.Status}}',
              ],
              { timeoutMs: DOCKER_STOP_TIMEOUT_MS },
            )
            if (!answer.ok) continue
            const line = answer.stdout.split(/\r?\n/).find((entry) => entry.trim() !== '')
            if (line === undefined) continue
            const [state = '', status = ''] = line.split('\t')
            if (containerReady(state, status)) return 'ready'
          } catch {
            // unanswered: ask again
          }
        }
        return cancelled ? 'cancelled' : 'timed-out'
      })()
      return {
        result,
        cancel: () => {
          cancelled = true
        },
      }
    },

    lastLines: lastLinesNow,

    watchHealth(groupPlan, report, active) {
      const wait = deps.healthWait ?? unrefWait
      const slug = sanitizeProjectSlug(slugOf(groupPlan.group.projectRoot))
      const reported = new Map<string, RunServiceTrouble | null>()
      let memory: number | null | undefined
      let cancelled = false
      const going = (): boolean => !cancelled && active()
      void (async () => {
        while (going()) {
          await wait(DOCKER_HEALTH_INTERVAL_MS)
          if (!going()) return
          try {
            const ids = await runner.run(
              ['ps', '-q', '--filter', `label=${LABEL_PROJECT}=${slug}`, '--filter', `label=${LABEL_THREAD}=${groupPlan.plan.threadId}`],
              { timeoutMs: DOCKER_STOP_TIMEOUT_MS },
            )
            if (!ids.ok) continue
            const running = ids.stdout.split(/\s+/).filter((id) => id !== '')
            if (running.length === 0) continue
            const facts = await runner.run(['inspect', '--format', HEALTH_FORMAT, ...running], { timeoutMs: DOCKER_STOP_TIMEOUT_MS })
            if (!facts.ok) continue
            const changes: ServiceHealthChange[] = []
            for (const line of facts.stdout.split(/\r?\n/)) {
              const [service = '', state = '', oom = '', health = ''] = line.split('\t')
              if (service.trim() === '') continue
              const trouble = troubleOf(state, oom, health)
              if (reported.has(service) && reported.get(service) === trouble) continue
              const first = !reported.has(service)
              reported.set(service, trouble)
              if (first && trouble === null) continue
              let detail: string | null = null
              if (trouble === 'out-of-memory') {
                if (memory === undefined) memory = await dockerMemory()
                detail = outOfMemorySentence(memory)
              } else if (trouble === 'unhealthy') {
                const lines = await lastLinesNow(groupPlan, service)
                detail = lines === null ? DOCKER_SENTENCE.unhealthyNoLines : `${DOCKER_SENTENCE.unhealthy}\n${lines}`
              }
              changes.push({ service, trouble, detail })
            }
            if (changes.length > 0 && going()) report(changes)
          } catch {
            // unanswered: look again next time
          }
        }
      })()
      return {
        recheck: () => reported.clear(),
        cancel: () => {
          cancelled = true
        },
      }
    },

    stopThread,

    openDocker: () => openDockerDesktop(deps.opener),
  }
}
