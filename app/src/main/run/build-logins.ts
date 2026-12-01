/**
 * LOGINS AN IMAGE BUILD NEEDS AND NOBODY GAVE IT — filled from the person's
 * own `~/.netrc`, for that build only.
 *
 * A Compose file often passes a package-server login to a build as a pair of
 * build args (`FOO_USERNAME` / `FOO_PASSWORD`) read from `.env`. Projects
 * whose setup writes the login to `~/.netrc` instead (uv, pip and curl read
 * it) leave `.env` without them, and the build fails with a 401.
 *
 * When such a pair resolves EMPTY, and exactly one `~/.netrc` host is named in
 * the service's Dockerfile, the pair is filled from that host's entry. The
 * values travel only in the environment of the `compose build` / `create`
 * call: never written to a file, never logged, and removed from any output
 * Flow shows (`withoutSecrets`). A value the project already gives wins.
 *
 * Pure apart from the reads it is handed.
 */
import { promises } from 'node:fs'
import { isAbsolute, resolve } from 'path'

export interface NetrcEntry {
  host: string
  login: string
  password: string
}

/** The `machine` entries of a netrc file. `default` and `macdef` are ignored. */
export function parseNetrc(text: string): NetrcEntry[] {
  const tokens = text
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n')
    .split(/\s+/)
    .filter((token) => token !== '')
  const out: NetrcEntry[] = []
  let current: Partial<NetrcEntry> | null = null
  const flush = (): void => {
    if (current?.host !== undefined && current.login !== undefined && current.password !== undefined) {
      out.push({ host: current.host, login: current.login, password: current.password })
    }
  }
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    const next = tokens[i + 1]
    if (token === 'machine' || token === 'default') {
      flush()
      current = token === 'machine' && next !== undefined ? { host: next.toLowerCase() } : null
      if (token === 'machine') i++
    } else if (token === 'macdef') {
      flush()
      current = null
    } else if (current !== null && next !== undefined && (token === 'login' || token === 'password')) {
      current[token] = next
      i++
    }
  }
  flush()
  return out
}

/** A username/password build-arg pair that resolved empty. */
export interface MissingLogin {
  userArg: string
  passwordArg: string
}

const USER_SUFFIXES = ['_USERNAME', '_USER', '_LOGIN']
const PASSWORD_SUFFIXES = ['_PASSWORD', '_TOKEN', '_PASS']

interface BuildConfig {
  context?: unknown
  dockerfile?: unknown
  args?: unknown
}

function buildOf(configJson: string, service: string): BuildConfig | null {
  try {
    const parsed = JSON.parse(configJson) as { services?: Record<string, { build?: unknown } | null> }
    const build = parsed.services?.[service]?.build
    return typeof build === 'object' && build !== null ? (build as BuildConfig) : null
  } catch {
    return null
  }
}

/** The login pairs a service's build asks for and nobody filled, from `compose config --format json`. */
export function missingLogins(configJson: string, service: string): MissingLogin[] {
  const args = buildOf(configJson, service)?.args
  if (typeof args !== 'object' || args === null) return []
  const table = args as Record<string, unknown>
  const empty = (key: string): boolean => key in table && (table[key] === '' || table[key] === null)
  const out: MissingLogin[] = []
  for (const key of Object.keys(table)) {
    const suffix = USER_SUFFIXES.find((s) => key.endsWith(s))
    if (suffix === undefined) continue
    const prefix = key.slice(0, -suffix.length)
    const partner = PASSWORD_SUFFIXES.map((s) => `${prefix}${s}`).find((name) => name in table)
    if (partner === undefined || !empty(key) || !empty(partner)) continue
    out.push({ userArg: key, passwordArg: partner })
  }
  return out
}

/** The Dockerfile a service builds from, as an absolute path; null when the config does not say. */
export function dockerfileOf(configJson: string, service: string): string | null {
  const build = buildOf(configJson, service)
  if (build === null || typeof build.context !== 'string' || !isAbsolute(build.context)) return null
  const file = typeof build.dockerfile === 'string' && build.dockerfile !== '' ? build.dockerfile : 'Dockerfile'
  return resolve(build.context, file)
}

/** The one netrc entry whose host the Dockerfile names; null when none or several do. */
export function entryNamedIn(entries: readonly NetrcEntry[], dockerfileText: string): NetrcEntry | null {
  const text = dockerfileText.toLowerCase()
  const named = entries.filter((entry) => text.includes(entry.host))
  const hosts = new Set(named.map((entry) => entry.host))
  return hosts.size === 1 ? named[0] : null
}

export interface BuildLoginReads {
  /** `~/.netrc`, or null when there is none. */
  netrc: () => Promise<string | null>
  readFile: (path: string) => Promise<string | null>
}

/**
 * The environment a service's build needs so its empty login pairs resolve,
 * or an empty object when there is nothing to fill or nothing safe to fill it from.
 */
export async function buildLoginEnv(configJson: string, service: string, reads: BuildLoginReads): Promise<Record<string, string>> {
  const missing = missingLogins(configJson, service)
  if (missing.length === 0) return {}
  const dockerfile = dockerfileOf(configJson, service)
  if (dockerfile === null) return {}
  let netrcText: string | null
  let dockerfileText: string | null
  try {
    ;[netrcText, dockerfileText] = await Promise.all([reads.netrc(), reads.readFile(dockerfile)])
  } catch {
    return {}
  }
  if (netrcText === null || dockerfileText === null) return {}
  const entry = entryNamedIn(parseNetrc(netrcText), dockerfileText)
  if (entry === null) return {}
  const env: Record<string, string> = {}
  for (const pair of missing) {
    env[pair.userArg] = entry.login
    env[pair.passwordArg] = entry.password
  }
  return env
}

/** Output with every filled value replaced, so a login never reaches the screen. */
export function withoutSecrets(text: string, env: Record<string, string>): string {
  let out = text
  for (const value of Object.values(env)) {
    if (value.length >= 4) out = out.split(value).join('••••')
  }
  return out
}

/** Reads a netrc file; null when it is missing or unreadable. Never throws. */
export async function readNetrcFile(path: string): Promise<string | null> {
  try {
    return await promises.readFile(path, 'utf8')
  } catch {
    return null
  }
}
