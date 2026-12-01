/**
 * WHICH STEPS RUN ALL LEAVES OUT — a person's ticks in the Run menu, kept on
 * this computer across restarts.
 *
 * A step is kept by its key (`${projectRoot}::${id}`, or a Docker service's
 * key), so the choice belongs to the project: every conversation of that
 * project leaves the same steps out. Only the steps left out are stored —
 * a step nobody unticked runs, including one added later.
 *
 * One small JSON file under a folder passed in REQUIRED, so a test can only
 * write into its own temp folder. Reads never throw: an unreadable file leaves
 * nothing out.
 */
import { promises as nodeFs } from 'node:fs'
import { join } from 'path'

export const RUN_PICKS_FILE = 'run-picks.json'

export interface RunPicksFs {
  readFile(path: string, encoding: 'utf8'): Promise<string>
  writeFile(path: string, data: string, options: { mode: number }): Promise<void>
  mkdir(path: string, options: { recursive: true; mode: number }): Promise<unknown>
}

export interface RunPicks {
  /** The keys of the steps left out. Never throws. */
  read(): Promise<ReadonlySet<string>>
  /** Tick (`on`) or untick a step. Throws when it cannot be written. */
  write(stepKey: string, on: boolean): Promise<void>
}

export function createRunPicks(options: { dir: string; fs?: RunPicksFs }): RunPicks {
  const fs: RunPicksFs = options.fs ?? (nodeFs as unknown as RunPicksFs)
  const path = join(options.dir, RUN_PICKS_FILE)

  async function load(): Promise<Set<string>> {
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(path, 'utf8'))
      const list = typeof parsed === 'object' && parsed !== null ? (parsed as { leftOut?: unknown }).leftOut : undefined
      if (!Array.isArray(list)) return new Set()
      return new Set(list.filter((key): key is string => typeof key === 'string' && key.length > 0))
    } catch {
      return new Set()
    }
  }

  // One write at a time: two ticks given quickly must both be kept.
  let writing: Promise<unknown> = Promise.resolve()

  return {
    read: load,
    write(stepKey, on) {
      const next = writing.then(async () => {
        const leftOut = await load()
        if (on) leftOut.delete(stepKey)
        else leftOut.add(stepKey)
        await fs.mkdir(options.dir, { recursive: true, mode: 0o700 })
        await fs.writeFile(path, `${JSON.stringify({ leftOut: [...leftOut].sort() }, null, 2)}\n`, { mode: 0o600 })
      })
      writing = next.catch(() => undefined)
      return next
    },
  }
}
