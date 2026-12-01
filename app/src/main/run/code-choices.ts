/**
 * WHICH CODE A SERVICE RUNS — a person's answer, once per conversation, to
 * "this service runs another project's code: use this conversation's copy of
 * that project?".
 *
 * A Compose file can bind another project into a service (a web app mounted
 * into the backend's file). When that project is part of the conversation,
 * Flow offers to run the conversation's own copy of it there. The answer is
 * kept here, per conversation, per project, per stand-in project, so the
 * question is asked once.
 *
 * One small JSON file under a folder passed in REQUIRED, so a test can only
 * write into its own temp folder. Reads never throw: an unreadable file is no
 * answer, and the question is asked again.
 */
import { promises as nodeFs } from 'node:fs'
import { join } from 'path'

export type CodeChoice = 'use' | 'skip'

export const CODE_CHOICES_FILE = 'code-choices.json'

export interface CodeChoicesFs {
  readFile(path: string, encoding: 'utf8'): Promise<string>
  writeFile(path: string, data: string, options: { mode: number }): Promise<void>
  mkdir(path: string, options: { recursive: true; mode: number }): Promise<unknown>
}

export interface CodeChoices {
  /** The answer for this conversation, project and stand-in project, or null when nobody answered. Never throws. */
  read(threadId: string, projectRoot: string, sourceRoot: string): Promise<CodeChoice | null>
  /** Keep an answer. Throws when it cannot be written. */
  write(threadId: string, projectRoot: string, sourceRoot: string, choice: CodeChoice): Promise<void>
}

function keyOf(threadId: string, projectRoot: string, sourceRoot: string): string {
  return `${threadId}\u0000${projectRoot}\u0000${sourceRoot}`
}

export function createCodeChoices(options: { dir: string; fs?: CodeChoicesFs }): CodeChoices {
  const fs: CodeChoicesFs = options.fs ?? (nodeFs as unknown as CodeChoicesFs)
  const path = join(options.dir, CODE_CHOICES_FILE)

  async function load(): Promise<Record<string, CodeChoice>> {
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(path, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return {}
      const out: Record<string, CodeChoice> = {}
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (value === 'use' || value === 'skip') out[key] = value
      }
      return out
    } catch {
      return {}
    }
  }

  // One write at a time: two answers given quickly must both be kept.
  let writing: Promise<unknown> = Promise.resolve()

  return {
    async read(threadId, projectRoot, sourceRoot) {
      return (await load())[keyOf(threadId, projectRoot, sourceRoot)] ?? null
    },
    write(threadId, projectRoot, sourceRoot, choice) {
      const next = writing.then(async () => {
        const all = await load()
        all[keyOf(threadId, projectRoot, sourceRoot)] = choice
        await fs.mkdir(options.dir, { recursive: true, mode: 0o700 })
        await fs.writeFile(path, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 })
      })
      writing = next.catch(() => undefined)
      return next
    },
  }
}
