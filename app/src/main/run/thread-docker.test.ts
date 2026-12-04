// A conversation's Docker group — pure helpers, and the port with Docker faked
// as an argv-keyed table that THROWS on anything absent (allowed-pattern #24):
// a test asserts the questions the code asked Docker, not just its answers.

import type { ResolvedRunStep } from '../../shared/run-setup'
import { describeCompose } from './compose-describe'
import { LABEL_PROJECT, LABEL_THREAD, projectDataSlug, threadComposeOverride } from './compose-thread'
import type { DockerRunner, DockerRunResult } from './docker-runner'
import { GUARD_REFUSAL } from './migration-guard'
import { imageKeyOf } from './image-cache'
import { containersAllOf } from './compose-thread-store'
import {
  commandLine,
  composeCreateArgs,
  composeProjectName,
  composeStopArgs,
  createThreadDocker,
  DATA_RUNNING_CHECKS,
  DOCKER_SENTENCE,
  createThreadDockerSource,
  createFailureDetail,
  buildFailedSentence,
  composeBaseArgs,
  composeLogsArgs,
  dependentsIn,
  buildableIn,
  containerReady,
  startsBeforeBuilds,
  needsFailedSentence,
  commandCore,
  coverLocalSteps,
  dependencyOrder,
  HEALTH_FORMAT,
  outOfMemorySentence,
  troubleOf,
  type ServiceHealthChange,
  dockerStepsFor,
  foldHandMadeSteps,
  serviceCommandsFrom,
  serviceRunningItself,
  handMadeComposeServices,
  parseEnvFile,
  portClashSentence,
  publishedPortClash,
  shellQuote,
  type ComposeTarget,
  type DockerGroupPlan,
  PORT_RELEASE_WAIT_MS,
} from './thread-docker'

const THREAD = '3f2a9c1e-77b0-4d2e-9a10-5b6c7d8e9f00'
const LIVE = 'aaaaaaaa-1111-2222-3333-444444444444'
const ROOT = '/repos/shop'
const CHECKOUT = '/repos/.shop-threads/blue'

const WITH_APP = [
  'services:',
  '  web:',
  '    build: .',
  '    volumes:',
  '      - .:/app',
  '    ports:',
  '      - "3000:3000"',
  '  db:',
  '    image: postgres:16',
  '    volumes:',
  '      - pgdata:/var/lib/postgresql/data',
  '    ports:',
  '      - 5432:5432',
  'volumes:',
  '  pgdata:',
].join('\n')

/** No service mounts the code: no app service, so a migration runs locally or not at all. */
const NO_APP = [
  'services:',
  '  db:',
  '    image: postgres:16',
  '    volumes:',
  '      - pgdata:/var/lib/postgresql/data',
  '    ports:',
  '      - 5432:5432',
  'volumes:',
  '  pgdata:',
].join('\n')

function target(overridePath = `/data/compose-overrides/shop/${THREAD.slice(0, 8)}.yml`): ComposeTarget {
  return { projectName: 'shop', checkout: CHECKOUT, composeFile: `${CHECKOUT}/compose.yaml`, projectOverride: null, overridePath, profiles: [] }
}

function groupPlan(text: string, options: { root?: string; name?: string; threadId?: string; checkout?: string } = {}): DockerGroupPlan {
  const threadId = options.threadId ?? THREAD
  const checkout = options.checkout ?? CHECKOUT
  const plan = threadComposeOverride({ project: describeCompose(text), projectSlug: 'shop', threadId, checkout })
  return {
    group: {
      projectRoot: options.root ?? ROOT,
      projectName: options.name ?? 'shop',
      threadId,
      checkout,
      services: [...plan.readableServices],
      dataServices: [...plan.dataServices],
      volumes: plan.volumes.map((v) => v.name),
      unreadable: [],
      codeChoices: [],
      folded: [],
      notes: [],
    },
    plan,
    target: { ...target(), checkout, composeFile: `${checkout}/compose.yaml`, overridePath: `/data/o/${threadId}.yml` },
  }
}

// ─── the fake Docker ────────────────────────────────────────────────────────

type Answer = Partial<DockerRunResult>

function fakeDocker(table: Record<string, Answer>): { runner: DockerRunner; calls: string[][] } {
  const calls: string[][] = []
  return {
    calls,
    runner: {
      run: async (args) => {
        calls.push(args)
        const key = args.join(' ')
        const answer = table[key]
        if (answer === undefined) throw new Error(`unexpected docker call: ${key}`)
        return { ok: true, code: 0, stdout: '', stderr: '', timedOut: false, ...answer }
      },
    },
  }
}

const AVAILABLE: Record<string, Answer> = {
  'version --format {{.Server.Version}}': { stdout: '27.0.1\n' },
  'compose version --short': { stdout: '2.29.0\n' },
}

const liveKey = (slug: string): string => `ps --filter label=${LABEL_PROJECT}=${slug} --format {{.Label "${LABEL_THREAD}"}}`
const volumesKey = (slug: string, threadId: string): string =>
  `volume ls --filter label=${LABEL_PROJECT}=${slug} --filter label=${LABEL_THREAD}=${threadId} --format {{.Name}}\t{{.Label "dev.planflow.volume"}}\t{{.Label "${LABEL_THREAD}"}}`

/** Whose containers are in a project, running or not — one label per line. */
const ownersKey = (slug: string): string => `ps --all --filter label=${LABEL_PROJECT}=${slug} --format {{.Label "${LABEL_THREAD}"}}`

const containersKey = (slug: string, threadId: string): string =>
  `ps --all --filter label=${LABEL_PROJECT}=${slug} --filter label=${LABEL_THREAD}=${threadId} --format {{.ID}}\t{{.Label "com.docker.compose.service"}}\t{{.State}}`
const configKey = (threadId = THREAD): string =>
  `compose -p shop -f ${CHECKOUT}/compose.yaml -f /data/o/${threadId}.yml --project-directory ${CHECKOUT} config --format json`

/** This thread's own containers run db and web: the data step may go on. */
const OURS: Record<string, Answer> = {
  [liveKey('shop')]: { stdout: `${THREAD}\n${THREAD}\n` },
  [containersKey('shop', THREAD)]: { stdout: 'c1\tdb\trunning\nc2\tweb\trunning\n' },
}

/** Only reads were asked of Docker: no exec, run, up or stop. */
const onlyReads = (calls: string[][]): boolean =>
  calls.every((call) => call[0] === 'ps' || (call[0] === 'compose' && call.at(-3) === 'config'))

function port(table: Record<string, Answer>, extra: Partial<Parameters<typeof createThreadDocker>[0]> = {}) {
  const docker = fakeDocker(table)
  const written: string[] = []
  const thread = createThreadDocker({
    runner: docker.runner,
    overrides: {
      write: async (plan) => {
        written.push(plan.threadId)
        return `/data/o/${plan.threadId}.yml`
      },
    },
    fs: { readFile: async () => null, exists: async () => false },
    detectDataCommands: async () => ({ migrations: [], seeds: [] }),
    resolveThread: async () => null,
    processEnv: {},
    opener: async () => '',
    slugOf: () => 'shop',
    wait: async () => undefined,
    ...extra,
  })
  return { ...docker, thread, written }
}

// ─── pure helpers ───────────────────────────────────────────────────────────

describe('shell words', () => {
  it('quotes only what has to be, and survives a quote inside', () => {
    expect(shellQuote('/repos/shop/compose.yaml')).toBe('/repos/shop/compose.yaml')
    expect(shellQuote('/Users/me/My Projects/shop')).toBe(`'/Users/me/My Projects/shop'`)
    expect(shellQuote(`it's`)).toBe(`'it'\\''s'`)
    expect(shellQuote('')).toBe(`''`)
    expect(commandLine(['docker', 'compose', '-f', '/a b/c.yml'])).toBe(`docker compose -f '/a b/c.yml'`)
  })
})

describe('the Compose project name', () => {
  it("is the file's own name when written, else the folder made the way Compose makes it", () => {
    expect(composeProjectName('/repos/My.Shop', 'services: {}')).toBe('myshop')
    expect(composeProjectName('/repos/shop', 'name: storefront\nservices: {}')).toBe('storefront')
    expect(composeProjectName('/repos/shop', 'name: ${NAME}\nservices: {}')).toBe('shop')
  })
})

describe('the project slug', () => {
  it('is one function: readable, and different for two folders of the same name', () => {
    const a = projectDataSlug('/Users/me/work/api')
    const b = projectDataSlug('/Users/me/oss/api')
    expect(a).toMatch(/^api-[0-9a-f]{6}$/)
    expect(a).not.toBe(b)
    expect(projectDataSlug('/Users/me/work/api')).toBe(a)
  })
})

describe('the argv', () => {
  it('runs from the checkout with the thread override and renews anonymous volumes on create', () => {
    expect(composeCreateArgs(target('/o/t.yml'), ['web', 'db'])).toEqual([
      'compose', '-p', 'shop', '-f', `${CHECKOUT}/compose.yaml`, '-f', '/o/t.yml', '--project-directory', CHECKOUT,
      'up', '--no-start', '--renew-anon-volumes', 'web', 'db',
    ])
  })

  it("passes the project's own override explicitly", () => {
    const args = composeStopArgs({ ...target('/o/t.yml'), projectOverride: `${CHECKOUT}/compose.override.yaml` })
    expect(args.slice(0, 9)).toEqual(['compose', '-p', 'shop', '-f', `${CHECKOUT}/compose.yaml`, '-f', `${CHECKOUT}/compose.override.yaml`, '-f', '/o/t.yml'])
  })
})

describe('hand-made compose steps', () => {
  it('reads a plain `up` and the services it names', () => {
    expect(handMadeComposeServices('docker compose up db')).toEqual(['db'])
    expect(handMadeComposeServices('docker compose up -d db redis')).toEqual(['db', 'redis'])
    expect(handMadeComposeServices('docker-compose up --build db')).toEqual(['db'])
    expect(handMadeComposeServices('docker compose up')).toEqual([])
  })

  it('leaves anything else alone', () => {
    expect(handMadeComposeServices('docker compose -f other.yml up db')).toBeNull()
    expect(handMadeComposeServices('docker compose up --profile x db')).toBeNull()
    expect(handMadeComposeServices('npm run dev')).toBeNull()
    expect(handMadeComposeServices('docker compose run db')).toBeNull()
  })

  const step = (key: string, command: string, projectRoot = ROOT): ResolvedRunStep => ({
    key, projectRoot, projectName: 'shop', cwd: projectRoot, id: key, name: key, command, start: 'now',
    readyTimeoutMs: 60_000, from: { command: 'shared', ready: 'shared' },
  })

  it('folds a step that starts only group services, in the same project, and keeps the rest', () => {
    const groups = [{ projectRoot: ROOT, services: ['web', 'db'], unreadable: [] }]
    const { kept, folded } = foldHandMadeSteps(
      [
        step('db', 'docker compose up -d db'),
        step('all', 'docker compose up'),
        step('other', 'docker compose up db', '/repos/other'),
        step('mail', 'docker compose up mailhog'),
        step('dev', 'npm run dev'),
      ],
      groups,
    )
    expect(kept.map((s) => s.key)).toEqual(['other', 'mail', 'dev'])
    expect(folded.get(ROOT)).toEqual(['db', 'all'])
  })

  it('keeps a bare `up` when the group cannot run every service', () => {
    const { kept } = foldHandMadeSteps([step('all', 'docker compose up')], [
      { projectRoot: ROOT, services: ['db'], unreadable: [{ service: 'tools', reason: 'x' }] },
    ])
    expect(kept.map((s) => s.key)).toEqual(['all'])
  })
})

describe('the port clash between projects', () => {
  const ports = (published: number, hostIp: string | null = null) => [{ service: 's', published, target: published, hostIp, protocol: 'tcp' }]

  it('names both projects and the port', () => {
    const clash = publishedPortClash([
      { projectName: 'shop', publishedPorts: ports(5432) },
      { projectName: 'billing', publishedPorts: ports(5432, '127.0.0.1') },
    ])
    expect(clash).toEqual({ port: 5432, first: 'shop', second: 'billing' })
    expect(portClashSentence('shop', 'billing', 5432)).toContain('shop and billing both use port 5432')
  })

  it('is no clash on different ports or different single addresses', () => {
    expect(publishedPortClash([{ projectName: 'a', publishedPorts: ports(5432) }, { projectName: 'b', publishedPorts: ports(5433) }])).toBeNull()
    expect(
      publishedPortClash([{ projectName: 'a', publishedPorts: ports(80, '127.0.0.1') }, { projectName: 'b', publishedPorts: ports(80, '127.0.0.2') }]),
    ).toBeNull()
  })
})

describe('env files', () => {
  it('reads KEY=VALUE, export, quotes and comments', () => {
    expect(
      parseEnvFile(['# comment', 'export DATABASE_URL="postgres://u:p@localhost:5432/app"', "REDIS_URL='redis://x:6379'", 'PGPORT=5433 # local', 'not a line', ''].join('\n')),
    ).toEqual({ DATABASE_URL: 'postgres://u:p@localhost:5432/app', REDIS_URL: 'redis://x:6379', PGPORT: '5433' })
  })
})

describe('the group steps', () => {
  it('one per service, attached, waiting for its published port', () => {
    const steps = dockerStepsFor(groupPlan(WITH_APP))
    expect(steps.map((s) => [s.key, s.ready, s.docker])).toEqual([
      [`${ROOT}::docker:web`, { kind: 'port', port: 3000 }, { projectRoot: ROOT, service: 'web' }],
      [`${ROOT}::docker:db`, { kind: 'port', port: 5432 }, { projectRoot: ROOT, service: 'db' }],
    ])
    expect(steps[1]!.command).toContain('up --no-recreate db')
    expect(steps[1]!.cwd).toBe(CHECKOUT)
    // No service depends on another, so every tab starts at once, as before.
    expect(steps.map((s) => s.start)).toEqual(['now', 'now'])
  })

  it('starts a dependency before its dependents, one after another, so two tabs never start one container', () => {
    // User report 2026-12-03: the core tab's `up` started postgres while the
    // postgres tab did too — "ports are not available … address already in use".
    const text = [
      'services:',
      '  web:',
      '    image: node:20',
      '    depends_on:',
      '      core:',
      '        condition: service_healthy',
      '      db:',
      '        condition: service_healthy',
      '  core:',
      '    image: example/core',
      '    depends_on: [db]',
      '  db:',
      '    image: postgres:16',
      '    ports:',
      '      - "5433:5432"',
    ].join('\n')
    const steps = dockerStepsFor(groupPlan(text))
    expect(steps.map((s) => [s.name, s.start])).toEqual([
      ['db', 'now'],
      ['core', 'after-previous'],
      ['web', 'after-previous'],
    ])
    expect(steps[0]!.ready).toEqual({ kind: 'port', port: 5433 })
  })
})

describe('dependency order', () => {
  it('keeps the file order where nothing constrains it, ignores services not started, and survives a cycle', () => {
    expect(dependencyOrder(['a', 'b', 'c'], {})).toEqual(['a', 'b', 'c'])
    expect(dependencyOrder(['a', 'b', 'c'], { a: ['c'], b: ['outside'] })).toEqual(['b', 'c', 'a'])
    expect(dependencyOrder(['a', 'b', 'c'], { a: ['b'], b: ['a'] })).toEqual(['c', 'a', 'b'])
    expect(dependencyOrder(['a'], { a: ['a'] })).toEqual(['a'])
  })
})

// ─── the source ─────────────────────────────────────────────────────────────

describe('the source the store asks', () => {
  const fs = (files: Record<string, string>) => ({
    readFile: async (path: string) => files[path] ?? null,
    exists: async (path: string) => path in files,
  })

  it('reads the Compose file from the thread checkout — no setting, no question first', async () => {
    const source = createThreadDockerSource({
      fs: fs({ [`${CHECKOUT}/compose.yaml`]: WITH_APP }),
      overrides: { pathFor: (slug, id) => `/data/o/${slug}/${id}.yml` },
      slugOf: () => 'shop',
    })
    const entry = await source.groupFor({ root: ROOT, name: 'shop', cwd: CHECKOUT }, THREAD)
    expect(entry?.group.services).toEqual(['web', 'db'])
    expect(entry?.target).toEqual({
      projectName: 'shop',
      checkout: CHECKOUT,
      composeFile: `${CHECKOUT}/compose.yaml`,
      devSetup: null,
      projectOverride: null,
      overridePath: `/data/o/shop/${THREAD}.yml`,
      profiles: [],
    })
  })

  // A backend file that runs its own services, a web app mounted from a
  // folder named after the app, and a lab whose code folder is missing.
  const EVERYTHING = [
    'services:',
    '  db:',
    '    image: postgres:16',
    '    volumes:',
    '      - pgdata:/var/lib/postgresql/data',
    '  core:',
    '    build: .',
    '    profiles: [backend, full]',
    '    ports:',
    '      - "8000:8000"',
    '  web:',
    '    image: node:22',
    '    profiles: [frontend, full]',
    '    volumes:',
    '      - ./modules/storefront:/app',
    '    ports:',
    '      - "3000:3000"',
    '  lab:',
    '    build: .',
    '    profiles: [lab, full]',
    '    volumes:',
    '      - ./modules/lab/src:/app/src',
    'volumes:',
    '  pgdata:',
  ].join('\n')
  const STOREFRONT = { root: '/repos/storefront', name: 'storefront', cwd: '/repos/.storefront-threads/blue' }

  const everything = (choice: 'use' | 'skip' | null, entries: Record<string, string[]> = {}) => {
    const asked: string[][] = []
    const source = createThreadDockerSource({
      fs: fs({ [`${CHECKOUT}/compose.yaml`]: EVERYTHING, [`${CHECKOUT}/modules/lab/src`]: '', [`${CHECKOUT}/modules/storefront`]: '' }),
      entries: async (path) => entries[path] ?? null,
      choices: {
        read: async (threadId, projectRoot, sourceRoot) => {
          asked.push([threadId, projectRoot, sourceRoot])
          return choice
        },
      },
      overrides: { pathFor: (slug, id) => `/data/o/${slug}/${id}.yml` },
      slugOf: () => 'shop',
    })
    return { source, asked }
  }

  it('starts the services behind a profile, and names their profiles on every call', async () => {
    const { source } = everything('use', { [`${CHECKOUT}/modules/lab/src`]: ['main.py'] })
    const entry = await source.groupFor({ root: ROOT, name: 'shop', cwd: CHECKOUT }, THREAD, [STOREFRONT])
    expect(entry?.group.services).toEqual(['db', 'core', 'web', 'lab'])
    expect(entry?.target.profiles).toEqual(['backend', 'full', 'frontend', 'lab'])
    expect(composeCreateArgs(entry!.target, entry!.group.services).join(' ')).toContain(
      '--profile backend --profile full --profile frontend --profile lab up --no-start',
    )
  })

  it('skips a service whose code folder is empty in this checkout, and says why', async () => {
    // Positive control: with something in the folder, the lab starts (test above).
    const { source } = everything('use', { [`${CHECKOUT}/modules/lab/src`]: [] })
    const entry = await source.groupFor({ root: ROOT, name: 'shop', cwd: CHECKOUT }, THREAD, [STOREFRONT])
    expect(entry?.group.services).toEqual(['db', 'core', 'web'])
    expect(entry?.group.unreadable).toEqual([{ service: 'lab', reason: DOCKER_SENTENCE.codeMissing, kind: 'no-code' }])
    expect(entry?.target.profiles).not.toContain('lab')
  })

  it("runs this conversation's copy of another project once a person said so", async () => {
    const { source, asked } = everything('use', { [`${CHECKOUT}/modules/lab/src`]: ['main.py'] })
    const entry = await source.groupFor({ root: ROOT, name: 'shop', cwd: CHECKOUT }, THREAD, [STOREFRONT])
    expect(asked).toEqual([[THREAD, ROOT, STOREFRONT.root]])
    expect(entry?.group.codeChoices).toEqual([{ service: 'web', sourceRoot: STOREFRONT.root, sourceName: 'storefront', choice: 'use' }])
    expect(entry?.plan.override.services['web']?.volumes).toEqual([{ type: 'bind', source: STOREFRONT.cwd, target: '/app' }])
  })

  it('does not start that service until someone answers, or when they chose to run the project on this computer', async () => {
    const open = await everything(null).source.groupFor({ root: ROOT, name: 'shop', cwd: CHECKOUT }, THREAD, [STOREFRONT])
    expect(open?.group.services).not.toContain('web')
    expect(open?.group.unreadable).toContainEqual({ service: 'web', reason: DOCKER_SENTENCE.awaitingChoice, kind: 'awaiting' })
    expect(open?.group.codeChoices[0]?.choice).toBeNull()
    const local = await everything('skip').source.groupFor({ root: ROOT, name: 'shop', cwd: CHECKOUT }, THREAD, [STOREFRONT])
    expect(local?.group.services).not.toContain('web')
    expect(local?.group.unreadable.find((entry) => entry.service === 'web')).toMatchObject({ kind: 'local' })
    expect(local?.plan.override.services['web']?.volumes).toBeUndefined()
  })

  it('a project not in the conversation stands for nothing: its folder is code like any other', async () => {
    const { source, asked } = everything('use', { [`${CHECKOUT}/modules/storefront`]: ['package.json'], [`${CHECKOUT}/modules/lab/src`]: ['main.py'] })
    const entry = await source.groupFor({ root: ROOT, name: 'shop', cwd: CHECKOUT }, THREAD)
    expect(asked).toEqual([])
    expect(entry?.group.codeChoices).toEqual([])
    expect(entry?.group.services).toContain('web')
  })

  it('is nothing without a Compose file in the checkout', async () => {
    const none = createThreadDockerSource({ fs: fs({ [`${ROOT}/compose.yaml`]: WITH_APP }), overrides: { pathFor: () => '/o' } })
    expect(await none.groupFor({ root: ROOT, name: 'shop', cwd: CHECKOUT }, THREAD)).toBeNull()
  })
})

// ─── which local steps Docker covers ───────────────────────────────────────

describe('coverLocalSteps — Docker wins', () => {
  const local = (name: string, port?: number): ResolvedRunStep => ({
    key: `${ROOT}::${name}`,
    projectRoot: ROOT,
    projectName: 'shop',
    cwd: CHECKOUT,
    id: name,
    name,
    command: `run ${name}`,
    start: 'now',
    readyTimeoutMs: 1000,
    from: { command: 'shared', ready: 'shared' },
    ...(port !== undefined ? { ready: { kind: 'port' as const, port } } : {}),
  })

  it('covers a step whose port a started service publishes, or that has a service name', () => {
    const plans = [groupPlan(WITH_APP)]
    const [byPort, byName, neither] = coverLocalSteps([local('app-dev', 3000), local('db'), local('docs', 4000)], plans)
    expect(byPort?.coveredBy).toEqual({ projectRoot: ROOT, service: 'web', port: 3000 })
    expect(byName?.coveredBy).toEqual({ projectRoot: ROOT, service: 'db', port: null })
    expect(neither?.coveredBy).toBeUndefined()
  })

  it('leaves the group\'s own steps alone, and covers nothing without a group', () => {
    const plans = [groupPlan(WITH_APP)]
    const [docker] = dockerStepsFor(plans[0]!)
    expect(coverLocalSteps([docker!], plans)[0]).toBe(docker)
    expect(coverLocalSteps([local('app-dev', 3000)], [])[0]?.coveredBy).toBeUndefined()
  })
})

describe('a service that runs a data command itself', () => {
  it('reads each command without its launcher', () => {
    expect(commandCore('uv run alembic upgrade head')).toBe('alembic upgrade head')
    expect(commandCore('python -m alembic upgrade head')).toBe('alembic upgrade head')
    expect(commandCore('npx prisma migrate deploy')).toBe('prisma migrate deploy')
  })

  it('names the started service whose own command already runs it, and only a started one', () => {
    const commands = serviceCommandsFrom(
      JSON.stringify({ services: { core: { command: ['sh', '-c', 'python -m alembic upgrade head && python -m app'] }, db: {} } }),
    )!
    expect(serviceRunningItself('uv run alembic upgrade head', commands, ['db', 'core'])).toBe('core')
    expect(serviceRunningItself('uv run alembic upgrade head', commands, ['db'])).toBeNull()
    expect(serviceRunningItself('make seed', commands, ['db', 'core'])).toBeNull()
    // One word proves nothing.
    expect(serviceRunningItself('alembic', commands, ['core'])).toBeNull()
  })
})

// ─── the port: the switch ───────────────────────────────────────────────────

describe('stopThread — only ever this conversation', () => {
  it('the live conversation is stopped through Compose; one that is not live is stopped by its label alone', async () => {
    const mine = groupPlan(WITH_APP)
    const stopKey = composeStopArgs(mine.target).join(' ')
    const byLabel = `ps -q --filter label=${LABEL_THREAD}=${THREAD}`
    // Control: this conversation is the live one, so the Compose stop is its own.
    const live = port({ [liveKey('shop')]: { stdout: `${THREAD}\n` }, [stopKey]: {}, [byLabel]: { stdout: '' } }, { resolveThread: async () => [mine] })
    expect(await live.thread.stopThread(THREAD)).toBe(true)
    expect(live.calls.map((c) => c.join(' '))).toContain(stopKey)
    // Another conversation is live: a Compose stop would stop IT (they share the
    // project name), so only this conversation's labelled containers are stopped.
    const other = port(
      { [liveKey('shop')]: { stdout: `${LIVE}\n` }, [byLabel]: { stdout: 'c9\n' }, 'stop c9': {} },
      { resolveThread: async () => [mine] },
    )
    expect(await other.thread.stopThread(THREAD)).toBe(true)
    const asked = other.calls.map((c) => c.join(' '))
    expect(asked).toContain('stop c9')
    expect(asked).not.toContain(stopKey)
  })
})


describe('prepare — a restart of the same conversation', () => {
  it("leaves this conversation's own containers as they are: no renewed volumes, so nothing running is recreated", async () => {
    const mine = groupPlan(WITH_APP)
    const createKey = composeCreateArgs(mine.target, ['web', 'db'], { renew: false }).join(' ')
    const h = port({
      ...AVAILABLE,
      [liveKey('shop')]: { stdout: `${THREAD}\n${THREAD}\n` },
      [ownersKey('shop')]: { stdout: `${THREAD}\n${THREAD}\n` },
      [volumesKey('shop', THREAD)]: { stdout: '' },
      [createKey]: {},
      [containersKey('shop', THREAD)]: { stdout: 'c1\tweb\trunning\nc2\tdb\trunning\n' },
    })
    const result = await h.thread.prepare({ threadId: THREAD, groups: [mine], beforeStop: () => undefined })
    expect(result.ok).toBe(true)
    // Positive first: the create ran …
    expect(h.calls.map((c) => c.join(' '))).toContain(createKey)
    // … and asked Compose to keep what the running containers hold.
    expect(h.calls.find((c) => c.includes('up'))).not.toContain('--renew-anon-volumes')
  })

  it('renews when another conversation, a run outside any conversation, or nothing at all left the containers here', async () => {
    for (const owners of [`${THREAD}\n${LIVE}\n`, `${THREAD}\n\n`, '']) {
      const mine = groupPlan(WITH_APP)
      const createKey = composeCreateArgs(mine.target, ['web', 'db']).join(' ')
      const h = port({
        ...AVAILABLE,
        [liveKey('shop')]: { stdout: '' },
        [ownersKey('shop')]: { stdout: owners },
        [volumesKey('shop', THREAD)]: { stdout: '' },
        [createKey]: {},
      })
      expect((await h.thread.prepare({ threadId: THREAD, groups: [mine], beforeStop: () => undefined })).ok).toBe(true)
      expect(h.calls.find((c) => c.includes('up'))).toContain('--renew-anon-volumes')
    }
  })

  it('renews on a rebuild even when the containers are all its own', async () => {
    const mine = groupPlan(WITH_APP)
    const createKey = composeCreateArgs(mine.target, ['web', 'db']).join(' ')
    const h = port({
      ...AVAILABLE,
      [liveKey('shop')]: { stdout: `${THREAD}\n` },
      [ownersKey('shop')]: { stdout: `${THREAD}\n` },
      [volumesKey('shop', THREAD)]: { stdout: '' },
      [createKey]: {},
    })
    expect((await h.thread.prepare({ threadId: THREAD, groups: [mine], beforeStop: () => undefined, rebuild: true })).ok).toBe(true)
    expect(h.calls.find((c) => c.includes('up'))).toContain('--renew-anon-volumes')
  })

  it("waits for the ports of services that are not running yet — a replaced container may still hold them — and not for running ones", async () => {
    const mine = groupPlan(WITH_APP)
    const createKey = composeCreateArgs(mine.target, ['web', 'db']).join(' ')
    const waited: number[] = []
    const h = port(
      {
        ...AVAILABLE,
        [liveKey('shop')]: { stdout: '' },
        [ownersKey('shop')]: { stdout: `${LIVE}\n` },
        [volumesKey('shop', THREAD)]: { stdout: '' },
        [createKey]: {},
        // db kept running; web was just recreated and has not started.
        [containersKey('shop', THREAD)]: { stdout: 'c1\tweb\tcreated\nc2\tdb\trunning\n' },
      },
      {
        waitPortFree: async (portNumber, timeoutMs) => {
          waited.push(portNumber)
          expect(timeoutMs).toBe(PORT_RELEASE_WAIT_MS)
          return true
        },
      },
    )
    expect((await h.thread.prepare({ threadId: THREAD, groups: [mine], beforeStop: () => undefined })).ok).toBe(true)
    expect(waited).toEqual([3000])
  })
})

describe('containersAllOf', () => {
  const ask = async (stdout: string, ok = true): Promise<boolean> => {
    const runner: DockerRunner = { run: async () => ({ ok, code: ok ? 0 : 1, stdout, stderr: '', timedOut: false }) }
    return containersAllOf(runner, 'shop', THREAD)
  }
  it('is true only when there are containers and every one is this conversation\'s', async () => {
    expect(await ask(`${THREAD}\n${THREAD}\n`)).toBe(true)
    expect(await ask(`${THREAD}\n${LIVE}\n`)).toBe(false)
    expect(await ask(`${THREAD}\n\n`)).toBe(false)
    expect(await ask('\n')).toBe(false)
    expect(await ask('')).toBe(false)
    expect(await ask(`${THREAD}\n`, false)).toBe(false)
  })
})

describe('prepare — the switch', () => {
  it('stops the live conversation first, then creates this one with renewed anonymous volumes', async () => {
    const mine = groupPlan(WITH_APP)
    const theirs = groupPlan(WITH_APP, { threadId: LIVE, checkout: '/repos/.shop-threads/red' })
    const stopKey = composeStopArgs(theirs.target).join(' ')
    const createKey = composeCreateArgs(mine.target, ['web', 'db']).join(' ')
    const stoppedFirst: string[] = []
    const h = port(
      {
        ...AVAILABLE,
        [liveKey('shop')]: { stdout: `${LIVE}\n${LIVE}\n` },
        [stopKey]: {},
        [`ps -q --filter label=${LABEL_THREAD}=${LIVE}`]: { stdout: '' },
        [volumesKey('shop', THREAD)]: { stdout: '' },
        [createKey]: {},
      },
      { resolveThread: async (id) => (id === LIVE ? [theirs] : null) },
    )
    const result = await h.thread.prepare({ threadId: THREAD, groups: [mine], beforeStop: (id) => stoppedFirst.push(id) })
    expect(result).toEqual({ ok: true, projects: new Map([[ROOT, { ok: true, newVolumes: true }]]) })
    expect(stoppedFirst).toEqual([LIVE])
    const order = h.calls.map((c) => c.join(' '))
    expect(order.indexOf(stopKey)).toBeGreaterThan(-1)
    expect(order.indexOf(stopKey)).toBeLessThan(order.indexOf(createKey))
    expect(h.calls.find((c) => c.includes('up'))).toContain('--renew-anon-volumes')
    expect(h.written).toEqual([THREAD])
  })

  it("every Compose call names the project's own Compose name and the checkout it is about: the live one's to stop, this one's to create", async () => {
    const mine = groupPlan(WITH_APP)
    const theirs = groupPlan(WITH_APP, { threadId: LIVE, checkout: '/repos/.shop-threads/red' })
    const stopKey = composeStopArgs(theirs.target).join(' ')
    const labelKey = `ps -q --filter label=${LABEL_THREAD}=${LIVE}`
    const createKey = composeCreateArgs(mine.target, ['web', 'db']).join(' ')
    const h = port(
      {
        ...AVAILABLE,
        [liveKey('shop')]: { stdout: `${LIVE}\n` },
        [stopKey]: {},
        [labelKey]: { stdout: 'c9\n' },
        'stop c9': {},
        [volumesKey('shop', THREAD)]: { stdout: '' },
        [createKey]: {},
      },
      { resolveThread: async (id) => (id === LIVE ? [theirs] : null) },
    )
    const result = await h.thread.prepare({ threadId: THREAD, groups: [mine], beforeStop: () => undefined })
    expect(result.ok).toBe(true)
    const order = h.calls.map((c) => c.join(' '))
    // Stopped with its own files, then whatever still carries its label, then this thread created.
    expect(order.indexOf(stopKey)).toBeLessThan(order.indexOf(labelKey))
    expect(order.indexOf(labelKey)).toBeLessThan(order.indexOf('stop c9'))
    expect(order.indexOf('stop c9')).toBeLessThan(order.indexOf(createKey))
    const all = h.calls.filter((c) => c[0] === 'compose' && c[1] !== 'version')
    // Reading this thread's configuration is about this thread's checkout too.
    const reads = all.filter((c) => c.includes('config'))
    expect(reads).toHaveLength(1)
    expect(reads[0]![reads[0]!.indexOf('--project-directory') + 1]).toBe(CHECKOUT)
    const compose = all.filter((c) => !c.includes('config'))
    expect(compose).toHaveLength(2)
    for (const call of compose) {
      expect(call.slice(1, 3)).toEqual(['-p', 'shop'])
      expect(call).toContain('--project-directory')
    }
    const dirOf = (call: string[]): string => call[call.indexOf('--project-directory') + 1]!
    expect(dirOf(compose[0]!)).toBe('/repos/.shop-threads/red')
    expect(compose[0]!.slice(-1)).toEqual(['stop'])
    expect(dirOf(compose[1]!)).toBe(CHECKOUT)
    expect(compose[1]!).toEqual(expect.arrayContaining(['up', '--no-start', '--renew-anon-volumes', 'web', 'db']))
  })

  it('the live conversation will not stop: this one is neither written nor created', async () => {
    const mine = groupPlan(WITH_APP)
    const theirs = groupPlan(WITH_APP, { threadId: LIVE, checkout: '/repos/.shop-threads/red' })
    const stopKey = composeStopArgs(theirs.target).join(' ')
    const h = port(
      {
        ...AVAILABLE,
        [liveKey('shop')]: { stdout: `${LIVE}\n` },
        [stopKey]: { ok: false, code: 1 },
        [`ps -q --filter label=${LABEL_THREAD}=${LIVE}`]: { ok: false, code: 1 },
      },
      { resolveThread: async (id) => (id === LIVE ? [theirs] : null) },
    )
    const result = await h.thread.prepare({ threadId: THREAD, groups: [mine], beforeStop: () => undefined })
    // Positive first: the stop WAS attempted …
    expect(h.calls.map((c) => c.join(' '))).toContain(stopKey)
    expect(result).toEqual({ ok: true, projects: new Map([[ROOT, { ok: false, detail: expect.any(String) }]]) })
    // … and nothing of this thread was written or created.
    expect(h.written).toEqual([])
    expect(h.calls.some((c) => c.includes('up'))).toBe(false)
  })

  it('a volume list Docker cannot answer is never read as new volumes — so no seed runs', async () => {
    const mine = groupPlan(WITH_APP)
    const createKey = composeCreateArgs(mine.target, ['web', 'db']).join(' ')
    for (const volumes of [{ [volumesKey('shop', THREAD)]: { ok: false, code: 1 } }, {}]) {
      // `{}` leaves the list out of the table, so the fake throws on it.
      const h = port({ ...AVAILABLE, [liveKey('shop')]: { stdout: '' }, ...volumes, [createKey]: {} })
      const result = await h.thread.prepare({ threadId: THREAD, groups: [mine], beforeStop: () => undefined })
      // Positive first: the list was asked, and the create still ran.
      expect(h.calls.some((c) => c[0] === 'volume' && c[1] === 'ls')).toBe(true)
      expect(h.calls.map((c) => c.join(' '))).toContain(createKey)
      expect(result).toEqual({ ok: true, projects: new Map([[ROOT, { ok: true, newVolumes: false }]]) })
    }
    const seeds = port({}, { detectDataCommands: async () => ({ migrations: [], seeds: [{ command: 'make seed', source: 'Makefile' }] }) })
    expect((await seeds.thread.dataCommands(mine, true)).items.map((item) => item.kind)).toEqual(['seed'])
    expect((await seeds.thread.dataCommands(mine, false)).items).toEqual([])
  })

  it('an image that does not build is left out with what needs it, and the rest are created', async () => {
    const mine = groupPlan(WITH_APP)
    const both = composeCreateArgs(mine.target, ['web', 'db']).join(' ')
    const dbOnly = composeCreateArgs(mine.target, ['db']).join(' ')
    const configKey = [...composeBaseArgs(mine.target), 'config', '--format', 'json'].join(' ')
    const buildFailure = { ok: false, code: 1, stderr: '#9 1.2 error: Failed to fetch (401 Unauthorized)\ntarget web: failed to solve: exit code 2' }
    const h = port({
      ...AVAILABLE,
      [liveKey('shop')]: { stdout: '' },
      [volumesKey('shop', THREAD)]: { stdout: '' },
      [both]: buildFailure,
      [configKey]: { stdout: JSON.stringify({ services: { web: { depends_on: { db: {} } }, db: {} } }) },
      [dbOnly]: {},
    })
    const result = await h.thread.prepare({ threadId: THREAD, groups: [mine], beforeStop: () => undefined })
    // Positive first: the first create was tried with both, then with db alone.
    const order = h.calls.map((c) => c.join(' '))
    expect(order.indexOf(both)).toBeLessThan(order.indexOf(dbOnly))
    expect(result.ok).toBe(true)
    const outcome = result.ok ? result.projects.get(ROOT) : undefined
    expect(outcome).toEqual({ ok: true, newVolumes: true, leftOut: { web: expect.any(String) } })
    const sentence = outcome?.ok === true ? outcome.leftOut?.['web'] ?? '' : ''
    expect(sentence.startsWith(buildFailedSentence('web', 'others-start'))).toBe(true)
    expect(sentence).toContain(DOCKER_SENTENCE.buildLogin)
  })

  it('leaves out every service that needs the image, and fails the project when nothing is left', async () => {
    const mine = groupPlan(WITH_APP)
    const both = composeCreateArgs(mine.target, ['web', 'db']).join(' ')
    const configKey = [...composeBaseArgs(mine.target), 'config', '--format', 'json'].join(' ')
    const h = port({
      ...AVAILABLE,
      [liveKey('shop')]: { stdout: '' },
      [volumesKey('shop', THREAD)]: { stdout: '' },
      [both]: { ok: false, code: 1, stderr: 'target web: failed to solve: exit code 2' },
      [configKey]: { stdout: JSON.stringify({ services: { web: {}, db: { depends_on: ['web'] } } }) },
    })
    const result = await h.thread.prepare({ threadId: THREAD, groups: [mine], beforeStop: () => undefined })
    expect(h.calls.map((c) => c.join(' '))).toContain(configKey)
    const outcome = result.ok ? result.projects.get(ROOT) : undefined
    expect(outcome?.ok).toBe(false)
    expect(outcome?.ok === false ? outcome.detail : '').toContain(buildFailedSentence('web'))
  })

  it('stops trying when the same image fails again', async () => {
    const mine = groupPlan(WITH_APP)
    const both = composeCreateArgs(mine.target, ['web', 'db']).join(' ')
    const dbOnly = composeCreateArgs(mine.target, ['db']).join(' ')
    const configKey = [...composeBaseArgs(mine.target), 'config', '--format', 'json'].join(' ')
    const failure = { ok: false, code: 1, stderr: 'target web: failed to solve: exit code 2' }
    const h = port({
      ...AVAILABLE,
      [liveKey('shop')]: { stdout: '' },
      [volumesKey('shop', THREAD)]: { stdout: '' },
      [both]: failure,
      [configKey]: { ok: false, code: 1 },
      [dbOnly]: failure,
    })
    const result = await h.thread.prepare({ threadId: THREAD, groups: [mine], beforeStop: () => undefined })
    expect(h.calls.filter((c) => c.join(' ') === dbOnly)).toHaveLength(1)
    expect(result.ok ? result.projects.get(ROOT)?.ok : null).toBe(false)
  })

  it('builds every image on its own first, says which is building, and leaves out each one that failed with what needs it', async () => {
    const mine = groupPlan(WITH_APP)
    const base = composeBaseArgs(mine.target)
    const configKey = [...base, 'config', '--format', 'json'].join(' ')
    const buildWeb = [...base, 'build', 'web'].join(' ')
    const buildApi = [...base, 'build', 'api'].join(' ')
    const dbOnly = composeCreateArgs(mine.target, ['db']).join(' ')
    const h = port({
      ...AVAILABLE,
      [liveKey('shop')]: { stdout: '' },
      [volumesKey('shop', THREAD)]: { stdout: '' },
      // web needs api; both build; db is pulled.
      [configKey]: { stdout: JSON.stringify({ services: { web: { build: { context: '.' }, depends_on: ['api'] }, api: { build: { context: 'api' } }, db: { image: 'postgres' } } }) },
      [buildWeb]: {},
      [buildApi]: { ok: false, code: 1, stderr: '#3 0.4 error: Failed to fetch (401 Unauthorized)' },
      [dbOnly]: {},
    })
    const progress: string[] = []
    const result = await h.thread.prepare({
      threadId: THREAD,
      groups: [mine],
      beforeStop: () => undefined,
      onBuild: (_root, service, building) => progress.push(`${service}:${building ? 'on' : 'off'}`),
    })
    // Positive first: both images were built, each on its own, before the create.
    const order = h.calls.map((c) => c.join(' '))
    expect(order).toEqual(expect.arrayContaining([buildWeb, buildApi]))
    expect(order.indexOf(buildApi)).toBeLessThan(order.indexOf(dbOnly))
    expect(progress.sort()).toEqual(['api:off', 'api:on', 'web:off', 'web:on'])
    // api failed; web needs it, so it is left out too; db is created alone.
    const outcome = result.ok ? result.projects.get(ROOT) : undefined
    expect(outcome).toEqual({ ok: true, newVolumes: true, leftOut: { api: expect.any(String), web: needsFailedSentence('api') } })
    const apiSentence = outcome?.ok === true ? outcome.leftOut?.['api'] ?? '' : ''
    expect(apiSentence.startsWith(buildFailedSentence('api', 'others-start'))).toBe(true)
    expect(apiSentence).toContain(DOCKER_SENTENCE.buildLogin)
  })

  it('reads the images Compose builds for the services, through what they need', () => {
    const config = JSON.stringify({ services: { web: { build: '.', depends_on: { api: {} } }, api: { build: { context: 'api' } }, db: { image: 'pg' }, lab: { build: '.' } } })
    expect(buildableIn(config, ['web', 'db'])?.sort()).toEqual(['api', 'web'])
    expect(buildableIn(config, ['db'])).toEqual([])
    expect(buildableIn('nope', ['web'])).toBeNull()
  })

  it('reads who needs a service through any chain, from the configuration Docker prints', () => {
    const config = JSON.stringify({ services: { a: {}, b: { depends_on: ['a'] }, c: { depends_on: { b: { condition: 'service_started' } } }, d: {} } })
    expect(dependentsIn(config, 'a').sort()).toEqual(['b', 'c'])
    expect(dependentsIn(config, 'd')).toEqual([])
    expect(dependentsIn('not json', 'a')).toEqual([])
  })

  it('knows the volumes were already there, so seeds will not run again', async () => {
    const mine = groupPlan(WITH_APP)
    const h = port({
      ...AVAILABLE,
      [liveKey('shop')]: { stdout: `${THREAD}\n` },
      [volumesKey('shop', THREAD)]: { stdout: `${mine.plan.volumes[0]!.name}\tpgdata\t${THREAD}\n` },
      [composeCreateArgs(mine.target, ['web', 'db']).join(' ')]: {},
    })
    const result = await h.thread.prepare({ threadId: THREAD, groups: [mine], beforeStop: () => undefined })
    expect(result).toEqual({ ok: true, projects: new Map([[ROOT, { ok: true, newVolumes: false }]]) })
    // Its own data is live: nothing was stopped.
    expect(h.calls.some((c) => c.includes('stop'))).toBe(false)
  })

  it('Docker not running: a sentence and the open-Docker offer, and nothing else asked', async () => {
    const h = port({ 'version --format {{.Server.Version}}': { ok: false, code: 1 } })
    const result = await h.thread.prepare({ threadId: THREAD, groups: [groupPlan(WITH_APP)], beforeStop: () => undefined })
    expect(result).toMatchObject({ ok: false, kind: 'docker-unavailable', offerOpenDocker: true })
    expect(h.calls).toEqual([['version', '--format', '{{.Server.Version}}']])
    expect(h.written).toEqual([])
  })

  it('two projects on one port: refused before Docker is asked anything', async () => {
    const h = port({})
    const result = await h.thread.prepare({
      threadId: THREAD,
      groups: [groupPlan(WITH_APP), groupPlan(NO_APP, { root: '/repos/billing', name: 'billing' })],
      beforeStop: () => undefined,
    })
    expect(result).toEqual({ ok: false, kind: 'port-clash', detail: portClashSentence('shop', 'billing', 5432), offerOpenDocker: false })
    expect(h.calls).toEqual([])
  })

  it('a create Docker refuses is that project failing, with what Docker said', async () => {
    const mine = groupPlan(WITH_APP)
    const h = port({
      ...AVAILABLE,
      [liveKey('shop')]: { stdout: '' },
      [volumesKey('shop', THREAD)]: { stdout: '' },
      [composeCreateArgs(mine.target, ['web', 'db']).join(' ')]: { ok: false, code: 1, stderr: 'pull access denied' },
    })
    const result = await h.thread.prepare({ threadId: THREAD, groups: [mine], beforeStop: () => undefined })
    expect(result.ok).toBe(true)
    const outcome = result.ok ? result.projects.get(ROOT) : undefined
    expect(outcome).toMatchObject({ ok: false })
    expect(outcome !== undefined && !outcome.ok ? outcome.detail : '').toContain('pull access denied')
  })
})

// ─── the port: migrations and seeds through the guard ───────────────────────

describe('dataCommands — through the guard', () => {
  const detected = { migrations: [{ command: 'alembic upgrade head', source: 'Alembic' }], seeds: [{ command: 'make seed', source: 'Makefile' }] }

  it('inside the app service: an exec in the thread run; seeds only on new volumes', async () => {
    const config = { stdout: JSON.stringify({ services: { web: { environment: { DATABASE_URL: 'postgres://u:p@db:5432/app' } }, db: {} } }) }
    const h = port({ ...OURS, [configKey()]: config }, { detectDataCommands: async () => detected })
    const fresh = await h.thread.dataCommands(groupPlan(WITH_APP), true)
    expect(fresh.items.map((item) => item.kind)).toEqual(['migration', 'seed'])
    const first = fresh.items[0]!
    expect('run' in first && first.run.command).toContain('exec -T web sh -lc')
    expect('run' in first && first.run.command).toContain(`'alembic upgrade head'`)
    const again = await h.thread.dataCommands(groupPlan(WITH_APP), false)
    expect(again.items.map((item) => item.kind)).toEqual(['migration'])
    // Deciding runs nothing: Docker was only asked whose containers run and what the services' settings are.
    expect(h.calls.length).toBeGreaterThan(0)
    expect(onlyReads(h.calls)).toBe(true)
  })

  it("doesn't run a migration a started service already runs each time it starts", async () => {
    const runsItself = { stdout: JSON.stringify({ services: { web: { command: 'sh -c "alembic upgrade head && serve"' }, db: {} } }) }
    // Positive control: without that command, the migration is offered.
    const plain = port({ ...OURS, [configKey()]: { stdout: JSON.stringify({ services: { web: {}, db: {} } }) } }, { detectDataCommands: async () => detected })
    expect((await plain.thread.dataCommands(groupPlan(WITH_APP), false)).items.map((item) => item.kind)).toEqual(['migration'])
    const h = port({ ...OURS, [configKey()]: runsItself }, { detectDataCommands: async () => detected })
    expect(await h.thread.dataCommands(groupPlan(WITH_APP), false)).toEqual({ items: [], notice: null })
    expect(onlyReads(h.calls)).toBe(true)
  })

  it('inside the app service: refused when its own settings point at another server', async () => {
    const config = { stdout: JSON.stringify({ services: { web: { environment: ['DATABASE_URL=postgres://u:p@db.prod.example:5432/app'] }, db: {} } }) }
    const h = port({ ...OURS, [configKey()]: config }, { detectDataCommands: async () => detected })
    const result = await h.thread.dataCommands(groupPlan(WITH_APP), false)
    expect(result.items).toEqual([{ kind: 'migration', name: 'Update database', refused: GUARD_REFUSAL.foreign }])
  })

  it("refused when this thread's containers are not the ones running — a port that answers proves nothing", async () => {
    const local = { readFile: async (path: string) => (path === `${CHECKOUT}/.env` ? 'DATABASE_URL=postgres://u:p@localhost:5432/app\n' : null), exists: async () => false }
    // Positive control: with this thread's containers running, the same setup runs locally.
    const ours = port(OURS, { detectDataCommands: async () => detected, fs: local })
    expect((await ours.thread.dataCommands(groupPlan(NO_APP), false)).items[0]).toMatchObject({ run: { command: 'alembic upgrade head' } })
    // Another thread's containers run: refused at once.
    const theirs = port({ [liveKey('shop')]: { stdout: `${LIVE}\n` } }, { detectDataCommands: async () => detected, fs: local })
    expect((await theirs.thread.dataCommands(groupPlan(NO_APP), false)).items).toEqual([
      { kind: 'migration', name: 'Update database', refused: DOCKER_SENTENCE.notOurs },
    ])
    // Nothing of ours ever runs (something else holds the port): refused after the checks.
    let waits = 0
    const none = port(
      { [liveKey('shop')]: { stdout: '' }, [containersKey('shop', THREAD)]: { stdout: 'c1\tdb\texited\n' } },
      { detectDataCommands: async () => detected, fs: local, wait: async () => void (waits += 1) },
    )
    expect((await none.thread.dataCommands(groupPlan(NO_APP), false)).items).toEqual([
      { kind: 'migration', name: 'Update database', refused: DOCKER_SENTENCE.notOurs },
    ])
    expect(waits).toBe(DATA_RUNNING_CHECKS - 1)
  })

  it("refused when the database is not this thread's: the reason, and no command at all", async () => {
    const h = port(
      OURS,
      {
        detectDataCommands: async () => detected,
        fs: { readFile: async (path) => (path === `${CHECKOUT}/.env` ? 'DATABASE_URL=postgres://u:p@db.prod.example:5432/app\n' : null), exists: async () => false },
      },
    )
    const result = await h.thread.dataCommands(groupPlan(NO_APP), true)
    expect(result.items).toEqual([
      { kind: 'migration', name: 'Update database', refused: GUARD_REFUSAL.foreign },
      { kind: 'seed', name: 'Fill new database', refused: GUARD_REFUSAL.foreign },
    ])
    expect(result.items.some((item) => 'run' in item)).toBe(false)
  })

  it('an inherited variable counts too: a local file pointing home does not hide it', async () => {
    const h = port(
      OURS,
      {
        detectDataCommands: async () => detected,
        fs: { readFile: async (path) => (path === `${CHECKOUT}/.env` ? 'DATABASE_URL=postgres://u:p@localhost:5432/app\n' : null), exists: async () => false },
        processEnv: { DATABASE_URL: 'postgres://u:p@db.prod.example:5432/app' },
      },
    )
    const result = await h.thread.dataCommands(groupPlan(NO_APP), false)
    expect(result.items).toEqual([{ kind: 'migration', name: 'Update database', refused: GUARD_REFUSAL.foreign }])
  })

  it("locally, only on this thread's published port", async () => {
    const h = port(
      OURS,
      {
        detectDataCommands: async () => detected,
        fs: { readFile: async (path) => (path === `${CHECKOUT}/.env.local` ? 'DATABASE_URL=postgres://u:p@localhost:5432/app\n' : null), exists: async () => false },
      },
    )
    const result = await h.thread.dataCommands(groupPlan(NO_APP), false)
    expect(result.items).toEqual([{ kind: 'migration', name: 'Update database', run: { command: 'alembic upgrade head', cwd: CHECKOUT } }])
  })

  it('a database on a local socket, or found by a name lookup, is refused — and nothing is built for it', async () => {
    for (const env of ['PGHOST=/var/run/postgresql\n', 'MONGODB_URI=mongodb+srv://u:p@cluster0.example.net/app\n', 'DATABASE_URL=postgres://u@${DB_HOST}:5432/app\n']) {
      const h = port(
        OURS,
        {
          detectDataCommands: async () => detected,
          fs: { readFile: async (path) => (path === `${CHECKOUT}/.env` ? env : null), exists: async () => false },
        },
      )
      const result = await h.thread.dataCommands(groupPlan(NO_APP), true)
      expect(result.items).toEqual([
        { kind: 'migration', name: 'Update database', refused: GUARD_REFUSAL.unreadable },
        { kind: 'seed', name: 'Fill new database', refused: GUARD_REFUSAL.unreadable },
      ])
      expect(onlyReads(h.calls)).toBe(true)
    }
  })

  it('no migration found: nothing runs, and it says so', async () => {
    const h = port({})
    const result = await h.thread.dataCommands(groupPlan(WITH_APP), true)
    expect(result.items).toEqual([])
    expect(result.notice).not.toBeNull()
  })
})

describe('createFailureDetail', () => {
  // BuildKit's plain output when a dependency install is refused a login: the
  // tail is the Dockerfile excerpt, the cause is a few steps above it.
  const BUILD_OUTPUT = [
    '#12 [worker 5/9] RUN uv sync --frozen --no-dev',
    '#12 1.204 error: Failed to fetch: https://packages.example.test/simple/httpx/',
    '#12 1.204   Caused by: HTTP status client error (401 Unauthorized) for url',
    '#12 ERROR: process "/bin/sh -c uv sync --frozen --no-dev" did not complete successfully: exit code 2',
    '------',
    '  45 |     RUN --mount=type=cache,target=/root/.cache/uv \\',
    '  46 | >>>   uv sync --frozen --no-dev',
    '  47 |',
    '--------------------',
    'target worker: failed to solve: process "/bin/sh -c uv sync --frozen --no-dev" did not complete successfully: exit code 2',
  ].join('\n')

  it('names the image that did not build and keeps its error lines, not the Dockerfile excerpt', () => {
    const detail = createFailureDetail(BUILD_OUTPUT)
    expect(detail.startsWith("The worker image didn't build, so this conversation's services didn't start.")).toBe(true)
    expect(detail).toContain(DOCKER_SENTENCE.buildLogin)
    expect(detail).toContain('error: Failed to fetch: https://packages.example.test/simple/httpx/')
    expect(detail).toContain('Caused by: HTTP status client error (401 Unauthorized) for url')
    expect(detail).not.toContain('46 | >>>')
    expect(detail).not.toContain('#12 1.204')
  })

  it('says nothing about a login when the build failed for another reason', () => {
    const detail = createFailureDetail('#4 0.5 error: no such file: requirements.txt\ntarget api: failed to solve: exit code 1')
    expect(detail.startsWith("The api image didn't build")).toBe(true)
    expect(detail).not.toContain(DOCKER_SENTENCE.buildLogin)
    expect(detail).toContain('error: no such file: requirements.txt')
  })

  it('keeps the general sentence and the last lines when nothing was built', () => {
    expect(createFailureDetail('Error: pull access denied for shop-api')).toBe(
      `${DOCKER_SENTENCE.createFailed} Docker said:\nError: pull access denied for shop-api`,
    )
  })
})

describe('a build login nobody gave', () => {
  it('fills an empty login pair from netrc for the build and create only, and hides it in what is shown', async () => {
    const mine = groupPlan(WITH_APP)
    const base = composeBaseArgs(mine.target)
    const configKey = [...base, 'config', '--format', 'json'].join(' ')
    const buildApi = [...base, 'build', 'api'].join(' ')
    const buildWeb = [...base, 'build', 'web'].join(' ')
    const dbOnly = composeCreateArgs(mine.target, ['db']).join(' ')
    const login = { PKG_USERNAME: '', PKG_PASSWORD: '' }
    const table: Record<string, Answer> = {
      ...AVAILABLE,
      [liveKey('shop')]: { stdout: '' },
      [volumesKey('shop', THREAD)]: { stdout: '' },
      [configKey]: {
        stdout: JSON.stringify({
          services: {
            web: { build: { context: '/repos/shop' }, depends_on: ['api'] },
            api: { build: { context: '/repos/shop', dockerfile: 'Dockerfile.api', args: login } },
            db: { image: 'postgres' },
          },
        }),
      },
      [buildWeb]: {},
      [buildApi]: { ok: false, code: 1, stderr: 'error: 401 for dev@example.test using tok-123456' },
      [dbOnly]: {},
    }
    const envs = new Map<string, Record<string, string> | undefined>()
    const runner: DockerRunner = {
      run: async (args, opts) => {
        const key = args.join(' ')
        envs.set(key, opts?.env)
        const answer = table[key]
        if (answer === undefined) throw new Error(`unexpected docker call: ${key}`)
        return { ok: true, code: 0, stdout: '', stderr: '', timedOut: false, ...answer }
      },
    }
    const files: Record<string, string> = { '/repos/shop/Dockerfile.api': 'FROM packages.example.test/python:3.12' }
    const h = port(table, {
      runner,
      fs: { readFile: async (path) => files[path] ?? null, exists: async () => false },
      netrc: async () => 'machine packages.example.test login dev@example.test password tok-123456',
    })
    const result = await h.thread.prepare({ threadId: THREAD, groups: [mine], beforeStop: () => undefined })
    const filled = { PKG_USERNAME: 'dev@example.test', PKG_PASSWORD: 'tok-123456' }
    expect(envs.get(buildApi)).toEqual(filled)
    expect(envs.get(dbOnly)).toEqual(filled)
    // The read of the configuration got nothing extra.
    expect(envs.get(configKey)).toBeUndefined()
    const shown = result.ok && result.projects.get(ROOT)?.ok === true ? JSON.stringify(result.projects.get(ROOT)) : ''
    expect(shown).toContain('401')
    expect(shown).not.toContain('tok-123456')
    expect(shown).not.toContain('dev@example.test')
  })

  it('without a netrc reader, nothing is added to any call', async () => {
    const mine = groupPlan(WITH_APP)
    const base = composeBaseArgs(mine.target)
    const configKey = [...base, 'config', '--format', 'json'].join(' ')
    const buildApi = [...base, 'build', 'api'].join(' ')
    const create = composeCreateArgs(mine.target, ['web', 'db']).join(' ')
    const table: Record<string, Answer> = {
      ...AVAILABLE,
      [liveKey('shop')]: { stdout: '' },
      [volumesKey('shop', THREAD)]: { stdout: '' },
      [configKey]: { stdout: JSON.stringify({ services: { web: { image: 'w', depends_on: ['api'] }, api: { build: { context: '/repos/shop', args: { PKG_USERNAME: '', PKG_PASSWORD: '' } } }, db: { image: 'postgres' } } }) },
      [buildApi]: {},
      [create]: {},
    }
    const seen: (Record<string, string> | undefined)[] = []
    const runner: DockerRunner = {
      run: async (args, opts) => {
        seen.push(opts?.env)
        const answer = table[args.join(' ')]
        if (answer === undefined) throw new Error(`unexpected docker call: ${args.join(' ')}`)
        return { ok: true, code: 0, stdout: '', stderr: '', timedOut: false, ...answer }
      },
    }
    const h = port(table, { runner, fs: { readFile: async () => 'FROM packages.example.test/x', exists: async () => false } })
    const result = await h.thread.prepare({ threadId: THREAD, groups: [mine], beforeStop: () => undefined })
    expect(result.ok).toBe(true)
    expect(seen.length).toBeGreaterThan(3)
    expect(seen.every((env) => env === undefined)).toBe(true)
  })
})

describe('services that need no build start while the images build', () => {
  it('reads which services need no image built here, through every chain', () => {
    const config = JSON.stringify({
      services: { db: { image: 'pg' }, cache: { image: 'redis', depends_on: ['db'] }, api: { build: '.', depends_on: ['db'] }, web: { image: 'node', depends_on: { api: {} } } },
    })
    expect(startsBeforeBuilds(config, ['db', 'cache', 'api', 'web'])).toEqual(['db', 'cache'])
    expect(startsBeforeBuilds('nope', ['db'])).toEqual([])
  })

  it('creates them while a build still runs, says so, and creates the rest without touching them', async () => {
    const mine = groupPlan(WITH_APP)
    const base = composeBaseArgs(mine.target)
    const configKey = [...base, 'config', '--format', 'json'].join(' ')
    const buildApi = [...base, 'build', 'api'].join(' ')
    const buildWeb = [...base, 'build', 'web'].join(' ')
    const early = composeCreateArgs(mine.target, ['db']).join(' ')
    const rest = composeCreateArgs(mine.target, ['web'], { noDeps: true }).join(' ')
    const table: Record<string, Answer> = {
      ...AVAILABLE,
      [liveKey('shop')]: { stdout: '' },
      [ownersKey('shop')]: { stdout: '' },
      [volumesKey('shop', THREAD)]: { stdout: '' },
      [configKey]: { stdout: JSON.stringify({ services: { web: { build: { context: '.' }, depends_on: ['api'] }, api: { build: { context: 'api' } }, db: { image: 'postgres' } } }) },
      [buildWeb]: {},
      [early]: {},
      [rest]: {},
    }
    let finishApi: () => void = () => undefined
    const order: string[] = []
    const runner: DockerRunner = {
      run: async (args, opts) => {
        const key = args.join(' ')
        order.push(key)
        if (key === buildApi) {
          opts?.onOutput?.('#4 [api 2/6] RUN uv sync\n')
          await new Promise<void>((resolve) => {
            finishApi = resolve
          })
          order.push('api built')
          return { ok: true, code: 0, stdout: '', stderr: '', timedOut: false }
        }
        const answer = table[key]
        if (answer === undefined) throw new Error(`unexpected docker call: ${key}`)
        return { ok: true, code: 0, stdout: '', stderr: '', timedOut: false, ...answer }
      },
    }
    const h = port(table, { runner })
    const events: string[] = []
    const pending = h.thread.prepare({
      threadId: THREAD,
      groups: [mine],
      beforeStop: () => undefined,
      onEarlyStart: (_root, services) => events.push(`early:${services.join(',')}`),
      onBuildProgress: (_root, service, p) => events.push(`${service}:${p.step}/${p.total}`),
    })
    // Bounded microtask wait: each awaited step before the early create adds a few ticks.
    for (let i = 0; i < 200 && !events.some((e) => e.startsWith('early')); i++) await Promise.resolve()
    // Positive first: api is still building …
    expect(order).toContain(buildApi)
    expect(order).not.toContain('api built')
    // … and db was already created and reported.
    expect(order).toContain(early)
    expect(events).toEqual(expect.arrayContaining(['early:db', 'api:2/6']))
    finishApi()
    const result = await pending
    expect(result).toEqual({ ok: true, projects: new Map([[ROOT, { ok: true, newVolumes: true }]]) })
    // The rest is created after the build, without db and without walking into it.
    expect(order.indexOf(rest)).toBeGreaterThan(order.indexOf('api built'))
    expect(order.filter((key) => key === early)).toHaveLength(1)
  })
})

describe('a service is ready when its container says so', () => {
  it('reads running and healthy from what Docker prints', () => {
    expect(containerReady('running', 'Up 3 minutes (healthy)')).toBe(true)
    expect(containerReady('running', 'Up 3 minutes')).toBe(true)
    expect(containerReady('running', 'Up 8 minutes (health: starting)')).toBe(false)
    expect(containerReady('running', 'Up 9 minutes (unhealthy)')).toBe(false)
    expect(containerReady('created', 'Created')).toBe(false)
    expect(containerReady('exited', 'Exited (1) 2 seconds ago')).toBe(false)
  })

  it('asks until the container is healthy, and stops asking when cancelled', async () => {
    const mine = groupPlan(WITH_APP)
    const key = `ps --all --filter label=${LABEL_PROJECT}=shop --filter label=${LABEL_THREAD}=${THREAD} --filter label=com.docker.compose.service=web --format {{.State}}\t{{.Status}}`
    const answers = ['running\tUp 1 second (health: starting)\n', 'running\tUp 3 seconds (health: starting)\n', 'running\tUp 5 seconds (healthy)\n']
    let asked = 0
    const runner: DockerRunner = {
      run: async (args) => {
        if (args.join(' ') !== key) throw new Error(`unexpected docker call: ${args.join(' ')}`)
        const stdout = answers[Math.min(asked, answers.length - 1)]
        asked += 1
        return { ok: true, code: 0, stdout, stderr: '', timedOut: false }
      },
    }
    const h = port({}, { runner })
    expect(await h.thread.waitReady(mine, 'web').result).toBe('ready')
    expect(asked).toBe(3)

    asked = 0
    const waits: Array<() => void> = []
    const slow = port({}, { runner, wait: () => new Promise<void>((resolve) => waits.push(resolve)) })
    const wait = slow.thread.waitReady(mine, 'web')
    for (let i = 0; i < 10 && waits.length === 0; i++) await Promise.resolve()
    wait.cancel()
    waits.splice(0).forEach((resolve) => resolve())
    expect(await wait.result).toBe('cancelled')
    expect(asked).toBe(1)
  })
})

describe('watching a conversation\'s containers once they are ready', () => {
  it('reads out of memory and a failing health check from a running container only', () => {
    expect(troubleOf('running', 'true', 'unhealthy')).toBe('out-of-memory')
    expect(troubleOf('running', 'false', 'unhealthy')).toBe('unhealthy')
    expect(troubleOf('running', 'false', 'healthy')).toBeNull()
    expect(troubleOf('running', 'false', '')).toBeNull()
    expect(troubleOf('exited', 'true', '')).toBeNull()
  })

  it('names how much memory Docker has, when Docker says', () => {
    expect(outOfMemorySentence(8_321_232_896)).toBe(
      "It ran out of memory, and part of it was stopped. Docker has 7.75 GB for all of its containers. Give Docker more memory in Docker Desktop's settings, then start this service again.",
    )
    expect(outOfMemorySentence(16 * 1024 ** 3)).toContain('Docker has 16 GB')
    expect(outOfMemorySentence(null)).not.toContain('Docker has')
  })

  it('asks twice per look for the whole project, reports only what changed, and stops when told', async () => {
    // User report 2026-12-03: next dev was stopped for memory while the
    // container kept running, so the tab still read as ready.
    const mine = groupPlan(WITH_APP)
    const ps = `ps -q --filter label=${LABEL_PROJECT}=shop --filter label=${LABEL_THREAD}=${THREAD}`
    const inspect = `inspect --format ${HEALTH_FORMAT} c1 c2`
    const looks = [
      'web\trunning\tfalse\thealthy\ndb\trunning\tfalse\t\n',
      'web\trunning\ttrue\tunhealthy\ndb\trunning\tfalse\t\n',
      'web\trunning\ttrue\tunhealthy\ndb\trunning\tfalse\tunhealthy\n',
      'web\trunning\tfalse\thealthy\ndb\trunning\tfalse\thealthy\n',
    ]
    let look = 0
    const calls: string[] = []
    const runner: DockerRunner = {
      run: async (args) => {
        const key = args.join(' ')
        calls.push(key)
        if (key === ps) return { ok: true, code: 0, stdout: 'c1\nc2\n', stderr: '', timedOut: false }
        if (key === inspect) return { ok: true, code: 0, stdout: looks[look++] ?? looks.at(-1)!, stderr: '', timedOut: false }
        if (key === 'info --format {{.MemTotal}}') return { ok: true, code: 0, stdout: '8321232896\n', stderr: '', timedOut: false }
        if (key === composeLogsArgs(mine.target, 'db').join(' ')) return { ok: true, code: 0, stdout: 'db: slow\n', stderr: '', timedOut: false }
        throw new Error(`unexpected docker call: ${key}`)
      },
    }
    const waits: Array<() => void> = []
    const h = port({}, { runner, healthWait: () => new Promise<void>((resolve) => waits.push(resolve)) })
    const reports: ServiceHealthChange[][] = []
    let active = true
    const watch = h.thread.watchHealth!(mine, (changes) => reports.push(changes), () => active)
    const step = async (): Promise<void> => {
      for (let i = 0; i < 50 && waits.length === 0; i++) await Promise.resolve()
      waits.splice(0).forEach((resolve) => resolve())
      for (let i = 0; i < 50; i++) await Promise.resolve()
    }

    await step() // all well: nothing to say
    expect(reports).toEqual([])
    await step()
    expect(reports).toEqual([[{ service: 'web', trouble: 'out-of-memory', detail: outOfMemorySentence(8_321_232_896) }]])
    await step()
    expect(reports[1]).toEqual([
      { service: 'db', trouble: 'unhealthy', detail: `${DOCKER_SENTENCE.unhealthy}\ndb: slow` },
    ])
    await step()
    expect(reports[2]).toEqual([
      { service: 'web', trouble: null, detail: null },
      { service: 'db', trouble: null, detail: null },
    ])
    expect(calls.filter((call) => call === 'info --format {{.MemTotal}}')).toHaveLength(1)

    // Ready again: the next look reports a trouble that never cleared.
    looks.push('web\trunning\ttrue\t\n')
    await step()
    expect(reports[3]).toEqual([{ service: 'web', trouble: 'out-of-memory', detail: outOfMemorySentence(8_321_232_896) }])
    watch.recheck()
    await step()
    expect(reports[4]).toEqual([{ service: 'web', trouble: 'out-of-memory', detail: outOfMemorySentence(8_321_232_896) }])

    const before = calls.length
    expect(before).toBeGreaterThan(0)
    active = false
    await step()
    expect(calls.length).toBe(before)
    watch.cancel()
  })
})

describe('an image already built for this code is reused, not built again', () => {
  it('points the shared name at the kept image, builds only what has none, and keeps the new one under its key', async () => {
    const mine = groupPlan(WITH_APP)
    const base = composeBaseArgs(mine.target)
    const config = JSON.stringify({
      services: {
        web: { build: { context: CHECKOUT, dockerfile: 'Dockerfile' }, depends_on: ['api'] },
        api: { build: { context: `${CHECKOUT}/api`, dockerfile: 'Dockerfile' } },
        db: { image: 'postgres' },
      },
    })
    const git: DockerRunner = {
      run: async (args, opts) => {
        const where = opts?.cwd ?? ''
        if (args[0] === 'rev-parse') return { ok: true, code: 0, stdout: where.endsWith('/api') ? 'a1a1a1a1\n' : 'b2b2b2b2\n', stderr: '', timedOut: false }
        if (args[0] === 'status') return { ok: true, code: 0, stdout: '', stderr: '', timedOut: false }
        throw new Error(`unexpected git call: ${args.join(' ')}`)
      },
    }
    const reads = { git, readFile: async (path: string) => (path.endsWith('Dockerfile') ? 'FROM node\n' : null) }
    const webRef = `flow-shop-web:${await imageKeyOf(config, 'web', reads)}`
    const apiRef = `flow-shop-api:${await imageKeyOf(config, 'api', reads)}`
    const projectName = mine.target.projectName
    const table: Record<string, Answer> = {
      ...AVAILABLE,
      [liveKey('shop')]: { stdout: '' },
      [volumesKey('shop', THREAD)]: { stdout: '' },
      [[...base, 'config', '--format', 'json'].join(' ')]: { stdout: config },
      [`image inspect --format {{.Id}} ${webRef}`]: { stdout: 'sha256:web\n' },
      [`image inspect --format {{.Id}} ${apiRef}`]: { ok: false, code: 1, stderr: 'No such image' },
      [`tag ${webRef} ${projectName}-web`]: {},
      [[...base, 'build', 'api'].join(' ')]: {},
      [`tag ${projectName}-api ${apiRef}`]: {},
      [`image ls flow-shop-api --format {{.Tag}}\t{{.CreatedAt}}`]: { stdout: '' },
      [composeCreateArgs(mine.target, ['db']).join(' ')]: {},
      [composeCreateArgs(mine.target, ['web'], { noDeps: true }).join(' ')]: {},
    }
    const h = port(table, {
      git,
      fs: { readFile: async (path: string) => (path.endsWith('Dockerfile') ? 'FROM node\n' : null), exists: async () => false },
    })
    const result = await h.thread.prepare({ threadId: THREAD, groups: [mine], beforeStop: () => undefined })
    expect(result).toEqual({ ok: true, projects: new Map([[ROOT, { ok: true, newVolumes: true }]]) })
    const said = h.calls.map((call) => call.join(' '))
    // Positive first: the service with no kept image was built and kept …
    expect(said).toContain([...base, 'build', 'api'].join(' '))
    expect(said.indexOf(`tag ${projectName}-api ${apiRef}`)).toBeGreaterThan(said.indexOf([...base, 'build', 'api'].join(' ')))
    // … and the one with a kept image was pointed at it and never built.
    expect(said).toContain(`tag ${webRef} ${projectName}-web`)
    expect(said).not.toContain([...base, 'build', 'web'].join(' '))
  })

  it('builds as before when the code cannot be read exactly', async () => {
    const mine = groupPlan(WITH_APP)
    const base = composeBaseArgs(mine.target)
    const config = JSON.stringify({ services: { web: { build: { context: CHECKOUT } } } })
    const git: DockerRunner = { run: async () => ({ ok: false, code: 128, stdout: '', stderr: 'not a git repository', timedOut: false }) }
    const table: Record<string, Answer> = {
      ...AVAILABLE,
      [liveKey('shop')]: { stdout: '' },
      [volumesKey('shop', THREAD)]: { stdout: '' },
      [[...base, 'config', '--format', 'json'].join(' ')]: { stdout: config },
      [[...base, 'build', 'web'].join(' ')]: {},
      [composeCreateArgs(mine.target, ['web', 'db']).join(' ')]: {},
    }
    const h = port(table, { git, fs: { readFile: async () => 'FROM node\n', exists: async () => false } })
    const result = await h.thread.prepare({ threadId: THREAD, groups: [mine], beforeStop: () => undefined })
    expect(result.ok).toBe(true)
    const said = h.calls.map((call) => call.join(' '))
    expect(said).toContain([...base, 'build', 'web'].join(' '))
    expect(said.some((call) => call.startsWith('tag ') || call.startsWith('image inspect'))).toBe(false)
  })
})

describe('Rebuild builds every image again', () => {
  it('reuses no kept image, pulls a fresh base, and keeps the new image under its key', async () => {
    const mine = groupPlan(WITH_APP)
    const base = composeBaseArgs(mine.target)
    const config = JSON.stringify({ services: { web: { build: { context: CHECKOUT, dockerfile: 'Dockerfile' } }, db: { image: 'postgres' } } })
    const git: DockerRunner = {
      run: async (args) => {
        if (args[0] === 'rev-parse') return { ok: true, code: 0, stdout: 'b2b2b2b2\n', stderr: '', timedOut: false }
        if (args[0] === 'status') return { ok: true, code: 0, stdout: '', stderr: '', timedOut: false }
        throw new Error(`unexpected git call: ${args.join(' ')}`)
      },
    }
    const readFile = async (path: string): Promise<string | null> => (path.endsWith('Dockerfile') ? 'FROM node\n' : null)
    const webRef = `flow-shop-web:${await imageKeyOf(config, 'web', { git, readFile })}`
    const projectName = mine.target.projectName
    const table: Record<string, Answer> = {
      ...AVAILABLE,
      [liveKey('shop')]: { stdout: '' },
      [volumesKey('shop', THREAD)]: { stdout: '' },
      [[...base, 'config', '--format', 'json'].join(' ')]: { stdout: config },
      [`image inspect --format {{.Id}} ${webRef}`]: { stdout: 'sha256:web\n' },
      [[...base, 'build', '--pull', 'web'].join(' ')]: {},
      [`tag ${projectName}-web ${webRef}`]: {},
      [`image ls flow-shop-web --format {{.Tag}}\t{{.CreatedAt}}`]: { stdout: '' },
      [composeCreateArgs(mine.target, ['db']).join(' ')]: {},
      [composeCreateArgs(mine.target, ['web'], { noDeps: true }).join(' ')]: {},
    }
    const h = port(table, { git, fs: { readFile, exists: async () => false } })
    const result = await h.thread.prepare({ threadId: THREAD, groups: [mine], beforeStop: () => undefined, rebuild: true })
    expect(result.ok).toBe(true)
    const said = h.calls.map((call) => call.join(' '))
    expect(said).toContain([...base, 'build', '--pull', 'web'].join(' '))
    expect(said).toContain(`tag ${projectName}-web ${webRef}`)
    expect(said).not.toContain(`tag ${webRef} ${projectName}-web`)
  })
})
