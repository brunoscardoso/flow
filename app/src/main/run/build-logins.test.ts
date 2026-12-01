import { buildLoginEnv, dockerfileOf, entryNamedIn, missingLogins, parseNetrc, readNetrcFile, withoutSecrets } from './build-logins'

const NETRC = [
  '# personal logins',
  'machine packages.example.test login dev@example.test password tok-123456',
  'machine other.example.test',
  '  login someone',
  '  password other-secret',
  'default login anon password anon-pass',
].join('\n')

const config = (args: Record<string, string | null>, build: Record<string, unknown> = { context: '/repos/shop', dockerfile: 'Dockerfile.api' }) =>
  JSON.stringify({ services: { api: { build: { ...build, args } }, db: { image: 'postgres' } } })

const EMPTY_PAIR = { PKG_READ_ONLY_USERNAME: '', PKG_READ_ONLY_PASSWORD: '' }

describe('build logins from netrc', () => {
  it('reads machine entries on one line or several, and ignores default', () => {
    expect(parseNetrc(NETRC)).toEqual([
      { host: 'packages.example.test', login: 'dev@example.test', password: 'tok-123456' },
      { host: 'other.example.test', login: 'someone', password: 'other-secret' },
    ])
    expect(parseNetrc('')).toEqual([])
    expect(parseNetrc('machine half.example.test login only')).toEqual([])
  })

  it('finds a username/password build-arg pair only when both resolved empty', () => {
    expect(missingLogins(config(EMPTY_PAIR), 'api')).toEqual([{ userArg: 'PKG_READ_ONLY_USERNAME', passwordArg: 'PKG_READ_ONLY_PASSWORD' }])
    expect(missingLogins(config({ REG_USER: '', REG_TOKEN: '' }), 'api')).toEqual([{ userArg: 'REG_USER', passwordArg: 'REG_TOKEN' }])
    // The project already gives one: nothing is filled.
    expect(missingLogins(config({ PKG_READ_ONLY_USERNAME: 'set', PKG_READ_ONLY_PASSWORD: '' }), 'api')).toEqual([])
    // No partner, no pair.
    expect(missingLogins(config({ PKG_USERNAME: '' }), 'api')).toEqual([])
    expect(missingLogins(config(EMPTY_PAIR), 'db')).toEqual([])
    expect(missingLogins('not json', 'api')).toEqual([])
  })

  it('takes the Dockerfile from the build context, Dockerfile by default', () => {
    expect(dockerfileOf(config(EMPTY_PAIR), 'api')).toBe('/repos/shop/Dockerfile.api')
    expect(dockerfileOf(config(EMPTY_PAIR, { context: '/repos/shop' }), 'api')).toBe('/repos/shop/Dockerfile')
    expect(dockerfileOf(config(EMPTY_PAIR, { context: 'relative' }), 'api')).toBeNull()
  })

  it('uses a netrc entry only when the Dockerfile names exactly one of its hosts', () => {
    const entries = parseNetrc(NETRC)
    expect(entryNamedIn(entries, 'FROM packages.example.test/python:3.12')?.login).toBe('dev@example.test')
    expect(entryNamedIn(entries, 'FROM python:3.12')).toBeNull()
    expect(entryNamedIn(entries, 'FROM packages.example.test/a\nRUN curl other.example.test')).toBeNull()
  })

  it('fills the pair from the named host, and nothing when anything is missing', async () => {
    const files: Record<string, string> = { '/repos/shop/Dockerfile.api': 'FROM packages.example.test/python:3.12' }
    const reads = { netrc: async () => NETRC, readFile: async (path: string) => files[path] ?? null }
    expect(await buildLoginEnv(config(EMPTY_PAIR), 'api', reads)).toEqual({
      PKG_READ_ONLY_USERNAME: 'dev@example.test',
      PKG_READ_ONLY_PASSWORD: 'tok-123456',
    })
    expect(await buildLoginEnv(config(EMPTY_PAIR), 'api', { ...reads, netrc: async () => null })).toEqual({})
    expect(await buildLoginEnv(config(EMPTY_PAIR), 'api', { ...reads, readFile: async () => null })).toEqual({})
    expect(await buildLoginEnv(config(EMPTY_PAIR), 'api', { ...reads, netrc: async () => { throw new Error('no') } })).toEqual({})
    // Nothing asked: neither file is read.
    const netrc = jest.fn(async () => NETRC)
    expect(await buildLoginEnv(config({ PKG_READ_ONLY_USERNAME: 'set', PKG_READ_ONLY_PASSWORD: 'set' }), 'api', { ...reads, netrc })).toEqual({})
    expect(netrc).not.toHaveBeenCalled()
  })

  it('removes every filled value from output', () => {
    const env = { A_USERNAME: 'dev@example.test', A_PASSWORD: 'tok-123456' }
    expect(withoutSecrets('auth dev@example.test:tok-123456 failed', env)).toBe('auth ••••:•••• failed')
    expect(withoutSecrets('nothing here', env)).toBe('nothing here')
  })

  it('a missing netrc reads as none', async () => {
    expect(await readNetrcFile('/definitely/not/here/.netrc')).toBeNull()
  })
})
