import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'path'

import { CHECKOUT_TOKEN, DEV_SETUP_SENTENCE, checkDevSetup, createDevSetups, devSetupProblem, withCheckout } from './dev-setup'
import type { DockerRunner } from './docker-runner'
import { composeBaseArgs, type ComposeTarget } from './thread-docker'

const THREAD = '3f2a9c1e-77b0-4d2e-9a10-5b6c7d8e9f00'

describe('a dev setup, from its text', () => {
  it('refuses a volume of its own and says why; anything else is for Docker to judge', () => {
    expect(devSetupProblem('services:\n  web:\n    command: npm run dev\n')).toBeNull()
    expect(devSetupProblem('services:\n  web:\n    volumes:\n      - /app/node_modules\n')).toBeNull()
    expect(devSetupProblem('services: {}\nvolumes:\n  cache: {}\n')).toBe(DEV_SETUP_SENTENCE.sharedVolume)
    expect(devSetupProblem('x'.repeat(70 * 1024))).toBe(DEV_SETUP_SENTENCE.tooLarge)
  })

  it("writes each conversation's folder in for the token, everywhere it appears", () => {
    const text = `services:\n  web:\n    volumes:\n      - ${CHECKOUT_TOKEN}/src:/app/src\n      - ${CHECKOUT_TOKEN}/lib:/app/lib\n`
    expect(withCheckout(text, '/repos/.shop-threads/blue')).toBe(
      'services:\n  web:\n    volumes:\n      - /repos/.shop-threads/blue/src:/app/src\n      - /repos/.shop-threads/blue/lib:/app/lib\n',
    )
  })
})

describe('where dev setups are kept', () => {
  let dir = ''
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'flow-dev-setup-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('keeps one per project, gives each conversation its own copy, and removes it when emptied', async () => {
    const setups = createDevSetups({ dir })
    expect(await setups.read('shop-1a2b3c')).toBeNull()
    expect(await setups.threadCopy('shop-1a2b3c', THREAD, '/repos/blue')).toBeNull()
    await setups.write('shop-1a2b3c', `services:\n  web:\n    volumes:\n      - ${CHECKOUT_TOKEN}/src:/app/src`)
    expect(await setups.read('shop-1a2b3c')).toBe(`services:\n  web:\n    volumes:\n      - ${CHECKOUT_TOKEN}/src:/app/src\n`)
    const copy = await setups.threadCopy('shop-1a2b3c', THREAD, '/repos/blue')
    expect(copy).toBe(join(dir, 'shop-1a2b3c', '3f2a9c1e77b0.dev.yml'))
    expect(readFileSync(copy!, 'utf8')).toContain('- /repos/blue/src:/app/src')
    await setups.write('shop-1a2b3c', '  \n')
    expect(await setups.read('shop-1a2b3c')).toBeNull()
    expect(existsSync(join(dir, 'shop-1a2b3c', 'dev.yml'))).toBe(false)
  })

  it('gives a conversation no copy of a setup that would share data', async () => {
    const setups = createDevSetups({ dir })
    await setups.write('shop', 'services: {}\nvolumes:\n  cache: {}\n')
    expect(await setups.threadCopy('shop', THREAD, '/repos/blue')).toBeNull()
  })
})

describe('every Compose call of a conversation reads its dev setup', () => {
  it('between the project\'s own files and the conversation\'s override', () => {
    const target: ComposeTarget = {
      projectName: 'shop',
      checkout: '/repos/blue',
      composeFile: '/repos/blue/compose.yaml',
      projectOverride: '/repos/blue/compose.override.yaml',
      overridePath: '/data/o/shop/t.yml',
      devSetup: '/data/o/shop/t.dev.yml',
      profiles: [],
    }
    expect(composeBaseArgs(target)).toEqual([
      'compose', '-p', 'shop',
      '-f', '/repos/blue/compose.yaml',
      '-f', '/repos/blue/compose.override.yaml',
      '-f', '/data/o/shop/t.dev.yml',
      '-f', '/data/o/shop/t.yml',
      '--project-directory', '/repos/blue',
    ])
    expect(composeBaseArgs({ ...target, devSetup: null })).not.toContain('/data/o/shop/t.dev.yml')
  })
})

describe('checking a dev setup with Docker', () => {
  const BASE = ['compose', '-p', 'shop', '-f', '/repos/shop/compose.yaml', '--project-directory', '/repos/shop']
  const SCRATCH = '/data/o/shop/check.dev.yml'
  const before = JSON.stringify({
    services: { web: { image: 'node', command: ['npm', 'start'] }, db: { image: 'postgres' } },
  })
  function runner(after: { ok: boolean; stdout?: string; stderr?: string }): { runner: DockerRunner; calls: string[] } {
    const calls: string[] = []
    return {
      calls,
      runner: {
        run: async (args) => {
          calls.push(args.join(' '))
          const withSetup = args.includes(SCRATCH)
          if (!withSetup) return { ok: true, code: 0, stdout: before, stderr: '', timedOut: false }
          return { ok: after.ok, code: after.ok ? 0 : 1, stdout: after.stdout ?? '', stderr: after.stderr ?? '', timedOut: false }
        },
      },
    }
  }
  const input = (text: string, r: DockerRunner) => ({
    text,
    baseArgs: BASE,
    projectRoot: '/repos/shop',
    dataDir: '/data/o',
    scratch: async () => SCRATCH,
    runner: r,
  })

  it('says which services change and which run the conversation\'s code', async () => {
    const after = JSON.stringify({
      services: {
        web: { image: 'node', command: ['npm', 'run', 'dev'], volumes: [{ type: 'bind', source: '/repos/shop/src', target: '/app/src' }] },
        db: { image: 'postgres' },
      },
    })
    const fake = runner({ ok: true, stdout: after })
    const answer = await checkDevSetup(input('services:\n  web:\n    command: npm run dev\n', fake.runner))
    expect(answer).toEqual({ ok: true, sentence: "It changes web. web runs this conversation's code.", changed: ['web'], mounted: ['web'] })
    // Read twice: as the project wrote it, and with the setup on top.
    expect(fake.calls).toEqual([`${BASE.join(' ')} config --format json`, `${BASE.join(' ')} -f ${SCRATCH} config --format json`])
  })

  it("relays Docker's words without the copy's place, and refuses a folder that points into Flow's files", async () => {
    const broken = runner({ ok: false, stderr: `yaml: line 3: mapping values are not allowed in this context in ${SCRATCH}` })
    expect(await checkDevSetup(input('services:\n web: x: y\n', broken.runner))).toEqual({
      ok: false,
      sentence: 'yaml: line 3: mapping values are not allowed in this context in the dev setup',
      changed: [],
      mounted: [],
    })
    const relative = runner({
      ok: true,
      stdout: JSON.stringify({ services: { web: { image: 'node', volumes: [{ type: 'bind', source: '/data/o/shop/src', target: '/app/src' }] }, db: { image: 'postgres' } } }),
    })
    expect((await checkDevSetup(input('services:\n  web:\n    volumes: [./src:/app/src]\n', relative.runner))).sentence).toBe(DEV_SETUP_SENTENCE.relativeFolder)
  })

  it('answers an empty setup and a shared volume without asking Docker', async () => {
    const fake = runner({ ok: true, stdout: before })
    expect((await checkDevSetup(input('', fake.runner))).sentence).toBe(DEV_SETUP_SENTENCE.empty)
    expect((await checkDevSetup(input('volumes:\n  x: {}\n', fake.runner))).ok).toBe(false)
    expect(fake.calls).toEqual([])
  })
})
