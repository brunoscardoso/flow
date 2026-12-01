import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, promises } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'path'

import type { DockerRunner } from './docker-runner'
import { composeImageName, contextContentKey, imageKeyOf, keyedImageRepository, tagsToDrop } from './image-cache'

// Real git, in temp repositories only — never Docker.
const gitRunner: DockerRunner = {
  run: (args, opts) =>
    new Promise((done) => {
      execFile('git', args, { cwd: opts?.cwd, env: { ...process.env, ...opts?.env }, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
        done({ ok: error === null, code: error === null ? 0 : 1, stdout: String(stdout), stderr: String(stderr), timedOut: false })
      })
    }),
}

const reads = {
  git: gitRunner,
  readFile: (path: string) => promises.readFile(path, 'utf8').catch(() => null),
}

function sh(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: cwd } })
}

describe('the key of an image a service would build', () => {
  let repo = ''
  const config = (extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ services: { api: { build: { context: repo, dockerfile: 'Dockerfile', ...extra } } } })

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'flow-image-key-'))
    sh(repo, 'init', '-q')
    sh(repo, 'config', 'user.email', 'test@example.test')
    sh(repo, 'config', 'user.name', 'Test')
    writeFileSync(join(repo, 'Dockerfile'), 'FROM node\nCOPY . .\n')
    writeFileSync(join(repo, 'app.js'), 'one\n')
    writeFileSync(join(repo, '.gitignore'), 'node_modules\n')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-qm', 'start')
  })
  afterEach(() => rmSync(repo, { recursive: true, force: true }))

  it('stays the same while the code does, and changes with every kind of change to it', async () => {
    const first = await imageKeyOf(config(), 'api', reads)
    expect(first).toMatch(/^[0-9a-f]{16}$/)
    expect(await imageKeyOf(config(), 'api', reads)).toBe(first)

    writeFileSync(join(repo, 'app.js'), 'two\n')
    const editedOnce = await imageKeyOf(config(), 'api', reads)
    expect(editedOnce).not.toBe(first)
    writeFileSync(join(repo, 'app.js'), 'three\n')
    const edited = await imageKeyOf(config(), 'api', reads)
    expect(edited).not.toBe(editedOnce)

    writeFileSync(join(repo, 'new.js'), 'a\n')
    const added = await imageKeyOf(config(), 'api', reads)
    expect(added).not.toBe(edited)
    writeFileSync(join(repo, 'new.js'), 'b\n')
    expect(await imageKeyOf(config(), 'api', reads)).not.toBe(added)

    // Ignored files are not part of the code.
    const before = await imageKeyOf(config(), 'api', reads)
    mkdirSync(join(repo, 'node_modules'))
    writeFileSync(join(repo, 'node_modules', 'x.js'), 'x\n')
    expect(await imageKeyOf(config(), 'api', reads)).toBe(before)

    // Committing the same content gives the same code a clean key; the settings count too.
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-qm', 'more')
    const clean = await imageKeyOf(config(), 'api', reads)
    expect(clean).not.toBe(before)
    expect(await imageKeyOf(config({ target: 'dev' }), 'api', reads)).not.toBe(clean)
    expect(await imageKeyOf(config({ args: { MODE: 'dev' } }), 'api', reads)).not.toBe(clean)
    writeFileSync(join(repo, 'Dockerfile'), 'FROM node:22\nCOPY . .\n')
    expect(await imageKeyOf(config(), 'api', reads)).not.toBe(clean)
  })

  it('does not depend on where the copy of the project is', async () => {
    const here = await imageKeyOf(config(), 'api', reads)
    const other = mkdtempSync(join(tmpdir(), 'flow-image-key-copy-'))
    try {
      execFileSync('git', ['clone', '-q', repo, other], { stdio: 'ignore' })
      const there = JSON.stringify({ services: { api: { build: { context: other, dockerfile: 'Dockerfile' } } } })
      expect(await imageKeyOf(there, 'api', reads)).toBe(here)
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  })

  it('has no key when the code cannot be read exactly', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'flow-image-key-plain-'))
    try {
      writeFileSync(join(plain, 'Dockerfile'), 'FROM node\n')
      expect(await contextContentKey(plain, reads)).toBeNull()
      const noGit = JSON.stringify({ services: { api: { build: { context: plain } } } })
      expect(await imageKeyOf(noGit, 'api', reads)).toBeNull()
    } finally {
      rmSync(plain, { recursive: true, force: true })
    }
    expect(await imageKeyOf(config({ additional_contexts: { extra: '../x' } }), 'api', reads)).toBeNull()
    expect(await imageKeyOf(config({ dockerfile: 'Missing.Dockerfile' }), 'api', reads)).toBeNull()
    expect(await imageKeyOf(JSON.stringify({ services: { api: { image: 'x' } } }), 'api', reads)).toBeNull()
  })
})

describe('image names', () => {
  it('names the kept images per project and service, and the shared name the way Compose does', () => {
    expect(keyedImageRepository('shop-1a2b3c', 'Web_App')).toBe('flow-shop-1a2b3c-web_app')
    expect(composeImageName(JSON.stringify({ services: { web: { build: '.' } } }), 'shop', 'web')).toBe('shop-web')
    expect(composeImageName(JSON.stringify({ services: { web: { build: '.', image: 'shop/web:dev' } } }), 'shop', 'web')).toBe('shop/web:dev')
  })

  it('keeps the newest few and the one just used', () => {
    const lines = ['k5\t2026-12-05', 'k4\t2026-12-04', 'k3\t2026-12-03', 'k2\t2026-12-02', 'k1\t2026-12-01', '<none>\t2026-11-01'].join('\n')
    expect(tagsToDrop(lines, 'k5')).toEqual(['k1'])
    expect(tagsToDrop(lines, 'k1')).toEqual(['k2'])
    expect(tagsToDrop('k1\t2026-12-01', 'k1')).toEqual([])
  })
})
