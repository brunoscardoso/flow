/**
 * A PROJECT'S DOCKER DEV SETUP — the changes Flow layers on the project's
 * Compose file in every conversation, so a service runs the conversation's own
 * code and reloads it instead of baking it into an image.
 *
 * A project's Compose file is usually written for production: code copied into
 * the image, a full build before serving. The dev setup is a Compose file of
 * CHANGES only (a mount of the code, a reload command), kept on this computer
 * in Flow's data folder — never in the project — and shared by every
 * conversation of the project:
 *
 *   <data>/<project slug>/dev.yml                 what the person saved
 *   <data>/<project slug>/<thread>.dev.yml        that file for one conversation
 *
 * `${FLOW_CHECKOUT}` in the saved file stands for the conversation's copy of
 * the project; each conversation's file has it written out, so its paths do
 * not depend on how a Compose release resolves relative paths in a file that
 * is not the first one (v5 uses the project folder; older releases used the
 * file's own folder, which is Flow's).
 *
 * WHAT IT MAY NOT DO: declare named volumes. A volume Flow did not see in the
 * project's file is not given a per-conversation name, so every conversation
 * would share its data. A dev setup that declares one is refused by the check
 * and not used at run time.
 *
 * One folder passed in REQUIRED, so a test can only write into its own temp
 * folder. Reads never throw.
 */
import { promises as nodeFs } from 'node:fs'
import { join } from 'path'

import { sanitizeProjectSlug, threadIdPrefix } from './compose-thread'
import type { DockerRunner } from './docker-runner'

export const DEV_SETUP_FILE = 'dev.yml'
/** What a dev setup writes for the conversation's copy of the project. */
export const CHECKOUT_TOKEN = '${FLOW_CHECKOUT}'
/** The largest dev setup Flow keeps. */
export const DEV_SETUP_MAX_BYTES = 64 * 1024

export const DEV_SETUP_SENTENCE = {
  sharedVolume:
    'It declares a volume of its own. Every conversation would share that data, so Flow does not use it. Use a volume the project already has, or an unnamed one.',
  tooLarge: 'It is too long to be a dev setup.',
  empty: "Empty. Flow runs the project's Compose file as it is.",
  relativeFolder:
    "A folder in it does not start with this conversation's folder, so it would point into Flow's own files. Put the conversation's folder in front of it.",
  unchanged: 'It changes nothing in the Compose file.',
} as const

/** Why a dev setup cannot be used as written, from its text alone; null when nothing is wrong. */
export function devSetupProblem(text: string): string | null {
  if (Buffer.byteLength(text, 'utf8') > DEV_SETUP_MAX_BYTES) return DEV_SETUP_SENTENCE.tooLarge
  // A top-level `volumes:` key declares named volumes.
  if (/^volumes[ \t]*:/m.test(text)) return DEV_SETUP_SENTENCE.sharedVolume
  return null
}

/** The dev setup for one copy of the project. */
export function withCheckout(text: string, checkout: string): string {
  return text.split(CHECKOUT_TOKEN).join(checkout)
}

export interface DevSetupFs {
  readFile(path: string, encoding: 'utf8'): Promise<string>
  writeFile(path: string, data: string, options: { mode: number }): Promise<void>
  mkdir(path: string, options: { recursive: true; mode: number }): Promise<unknown>
  rm(path: string, options: { force: true }): Promise<void>
}

export interface DevSetups {
  /** The saved dev setup of a project; null when there is none. Never throws. */
  read(projectSlug: string): Promise<string | null>
  /** Save it; empty text removes it. Throws when it cannot be written. */
  write(projectSlug: string, text: string): Promise<void>
  /**
   * The dev setup file for one conversation, written when it changed; null
   * when the project has none, or it cannot be used, or it cannot be written.
   * Never throws.
   */
  threadCopy(projectSlug: string, threadId: string, checkout: string): Promise<string | null>
  /** A scratch copy for checking unsaved text; answers its path. Throws when it cannot be written. */
  scratchCopy(projectSlug: string, text: string, checkout: string): Promise<string>
}

export function createDevSetups(options: { dir: string; fs?: DevSetupFs }): DevSetups {
  const fs: DevSetupFs = options.fs ?? (nodeFs as unknown as DevSetupFs)
  const folderFor = (slug: string): string => join(options.dir, sanitizeProjectSlug(slug))
  const readText = async (path: string): Promise<string | null> => {
    try {
      return await fs.readFile(path, 'utf8')
    } catch {
      return null
    }
  }
  const writeIfChanged = async (folder: string, path: string, text: string): Promise<void> => {
    if ((await readText(path)) === text) return
    await fs.mkdir(folder, { recursive: true, mode: 0o700 })
    await fs.writeFile(path, text, { mode: 0o600 })
  }
  const read = async (slug: string): Promise<string | null> => {
    const text = await readText(join(folderFor(slug), DEV_SETUP_FILE))
    return text === null || text.trim() === '' ? null : text
  }
  return {
    read,
    write: async (slug, text) => {
      const path = join(folderFor(slug), DEV_SETUP_FILE)
      if (text.trim() === '') {
        await fs.rm(path, { force: true })
        return
      }
      const normalized = text.endsWith('\n') ? text : `${text}\n`
      await writeIfChanged(folderFor(slug), path, normalized)
    },
    threadCopy: async (slug, threadId, checkout) => {
      try {
        const saved = await read(slug)
        if (saved === null || devSetupProblem(saved) !== null) return null
        const path = join(folderFor(slug), `${threadIdPrefix(threadId)}.dev.yml`)
        await writeIfChanged(folderFor(slug), path, withCheckout(saved, checkout))
        return path
      } catch {
        return null
      }
    },
    scratchCopy: async (slug, text, checkout) => {
      const path = join(folderFor(slug), 'check.dev.yml')
      await writeIfChanged(folderFor(slug), path, withCheckout(text, checkout))
      return path
    },
  }
}

// ─── the check ───────────────────────────────────────────────────────────────

export interface DevSetupCheck {
  ok: boolean
  /** One plain sentence: what is wrong, or what the setup changes. */
  sentence: string
  /** Services the setup changes. */
  changed: string[]
  /** Services that run this conversation's code through the setup. */
  mounted: string[]
}

interface ConfigBind {
  type?: unknown
  source?: unknown
}

function servicesOf(json: string): Record<string, { volumes?: ConfigBind[] } & Record<string, unknown>> | null {
  try {
    const parsed = JSON.parse(json) as { services?: unknown }
    return typeof parsed.services === 'object' && parsed.services !== null
      ? (parsed.services as Record<string, { volumes?: ConfigBind[] } & Record<string, unknown>>)
      : null
  } catch {
    return null
  }
}

function bindSources(service: { volumes?: ConfigBind[] } | undefined): string[] {
  return (service?.volumes ?? [])
    .filter((mount) => mount.type === 'bind' && typeof mount.source === 'string')
    .map((mount) => mount.source as string)
}

/** Compose's own words, without the scratch file's place (forbidden-pattern #12). */
function composeWords(output: string, scratch: string): string {
  const lines = output
    .split('\n')
    .map((line) => line.split(scratch).join('the dev setup').trim())
    .filter((line) => line !== '')
  return lines.slice(0, 3).join(' ') || "Docker couldn't read it."
}

export interface DevSetupCheckInput {
  text: string
  /** The project's own Compose arguments, without the dev setup: `compose -p … -f … --project-directory <root>`. */
  baseArgs: string[]
  projectRoot: string
  /** Where Flow keeps its files: a mount from there was written without the conversation's folder. */
  dataDir: string
  scratch: (text: string) => Promise<string>
  runner: DockerRunner
}

/**
 * Asks Docker to read the project's Compose file with and without the dev
 * setup, and says what the setup changes — or, in Docker's words, why it
 * cannot be read.
 */
export async function checkDevSetup(input: DevSetupCheckInput): Promise<DevSetupCheck> {
  const refuse = (sentence: string): DevSetupCheck => ({ ok: false, sentence, changed: [], mounted: [] })
  if (input.text.trim() === '') return { ok: true, sentence: DEV_SETUP_SENTENCE.empty, changed: [], mounted: [] }
  const problem = devSetupProblem(input.text)
  if (problem !== null) return refuse(problem)
  let scratch: string
  try {
    scratch = await input.scratch(input.text)
  } catch {
    return refuse("Flow couldn't write a copy to check.")
  }
  const read = async (extra: string[]): Promise<{ json: string } | { error: string }> => {
    try {
      const result = await input.runner.run([...input.baseArgs, ...extra, 'config', '--format', 'json'], { cwd: input.projectRoot, timeoutMs: 30_000 })
      return result.ok ? { json: result.stdout } : { error: composeWords(`${result.stderr}\n${result.stdout}`, scratch) }
    } catch {
      return { error: "Docker didn't answer." }
    }
  }
  const [before, after] = await Promise.all([read([]), read(['-f', scratch])])
  if ('error' in after) return refuse(after.error)
  if ('error' in before) return refuse(before.error)
  const was = servicesOf(before.json)
  const now = servicesOf(after.json)
  if (was === null || now === null) return refuse("Docker's answer couldn't be read.")
  const changed: string[] = []
  const mounted: string[] = []
  for (const [name, service] of Object.entries(now)) {
    if (JSON.stringify(service) !== JSON.stringify(was[name])) changed.push(name)
    const sources = bindSources(service)
    const old = new Set(bindSources(was[name]))
    const added = sources.filter((source) => !old.has(source))
    if (added.some((source) => source === input.dataDir || source.startsWith(`${input.dataDir}/`))) {
      return refuse(DEV_SETUP_SENTENCE.relativeFolder)
    }
    if (added.some((source) => source === input.projectRoot || source.startsWith(`${input.projectRoot}/`))) mounted.push(name)
  }
  if (changed.length === 0) return { ok: true, sentence: DEV_SETUP_SENTENCE.unchanged, changed, mounted }
  const list = (names: string[]): string => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`)
  const sentence =
    mounted.length > 0
      ? `It changes ${list(changed)}. ${list(mounted)} ${mounted.length === 1 ? 'runs' : 'run'} this conversation's code.`
      : `It changes ${list(changed)}.`
  return { ok: true, sentence, changed, mounted }
}
