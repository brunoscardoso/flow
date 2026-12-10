/**
 * The thread-artifacts read: every Flow document one conversation's agent
 * wrote, as the drawer lists them.
 *
 * SOURCES, in order of authority
 *   1. The thread's `[artifact] <kind> <path>` marker rows — written by the
 *      artifact observer's marker persister under the writer rule
 *      (`latestWriterThreadFor`, #1717). That is the one attribution rule;
 *      nothing here re-derives it (allowed-pattern #14).
 *   2. A BACK-FILL for threads that predate the new marker kinds: the paths of
 *      the thread's own successful file-changing tool calls, classified by the
 *      shared `classifyThreadArtifactPath` (never a second classifier). It is
 *      read-only — it never writes markers — so the drawer and the markers
 *      cannot drift into two histories.
 *
 * Everything is bounded and async: the store hands back one-line marker
 * strings and path strings (never a Write's content), files are stat'ed in
 * parallel, and titles come from the first few KB. No sync fs (#19).
 */
import { basename, posix } from 'node:path'
import type { ThreadArtifact, ThreadArtifactKind, ThreadArtifactsResult } from '../../shared/ipc-contract'
import { parseThreadArtifactMarker } from '../../shared/artifact-marker'
import { classifyThreadArtifactPath } from '../../shared/thread-artifact-paths'
import { patchChanges } from '../../shared/tool-file-changes'
import { walkthroughPathFor } from '../../shared/walkthrough-page'
import { DRAFT_LAYOUT_FILE } from '../../shared/ui-drafts'

/** A project root and the checkout the thread works in for it, if it has one. */
export interface ThreadArtifactRoot {
  /** Absolute project root — the `rootId` every row carries. */
  rootPath: string
  worktreePath: string | null
}

export interface ThreadArtifactsDeps {
  /** Content of the thread's top-level `[artifact] …` system rows. */
  listMarkerContents: (threadId: string) => string[]
  /** Paths of the thread's successful file-changing tool calls (path strings
   *  only; `patchInput` only for apply_patch). */
  listFileWritePaths: (
    threadId: string,
  ) => Array<{ toolName: string; paths: string[]; patchInput: string | null }>
  /** The thread's projects: primary first, then attached. */
  listRoots: (threadId: string) => ThreadArtifactRoot[]
  /** null when the path does not exist or cannot be read. */
  stat: (path: string) => Promise<{ mtimeMs: number; isDirectory: boolean } | null>
  /** The first `bytes` of a file as text; null when unreadable. */
  readHead: (path: string, bytes: number) => Promise<string | null>
  /** Direct entries of a directory with their mtimes; null when unreadable. */
  listDirMtimes: (path: string) => Promise<number[] | null>
  /** Physical path behind a link (flow/ is usually a link into a vault); null if absent. */
  realpath: (path: string) => Promise<string | null>
}

/** A title is read from the head of a file — never the whole document. */
const TITLE_HEAD_BYTES = 4096
const STAT_CONCURRENCY = 16

interface Row {
  kind: ThreadArtifactKind
  rootPath: string
  path: string
}

interface PathPrefix {
  /** Absolute directory a tool-call path may start with. */
  prefix: string
  rootPath: string
  /** Root-relative directory the prefix stands for ('' for the root itself,
   *  'flow' for the physical folder behind the flow link). */
  relBase: string
}

const keyOf = (rootPath: string, path: string): string => `${rootPath}\u0000${path}`

/** Map an absolute tool-call path to (root, root-relative posix path). Longest
 *  prefix wins so a nested checkout is not swallowed by its parent. */
function resolveToRoot(absPath: string, prefixes: readonly PathPrefix[]): { rootPath: string; relPath: string } | null {
  for (const entry of prefixes) {
    if (absPath === entry.prefix || !absPath.startsWith(`${entry.prefix}/`)) continue
    const rest = absPath.slice(entry.prefix.length + 1)
    return { rootPath: entry.rootPath, relPath: entry.relBase === '' ? rest : `${entry.relBase}/${rest}` }
  }
  return null
}

async function mapBounded<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length)
  let next = 0
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const index = next
      next += 1
      out[index] = await work(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
  return out
}

function firstHeading(markdown: string): string | null {
  const match = /^#[ \t]+(.+?)[ \t]*#*[ \t]*$/m.exec(markdown)
  return match === null ? null : match[1].trim() || null
}

function htmlTitle(html: string): string | null {
  const match = /<title[^>]*>([^<]*)<\/title>/i.exec(html)
  const title = match === null ? '' : match[1].trim()
  return title === '' ? null : title
}

export async function listThreadArtifacts(threadId: string, deps: ThreadArtifactsDeps): Promise<ThreadArtifactsResult> {
  // A store failure propagates: an IPC error the caller can show beats an
  // empty drawer that claims the conversation wrote nothing.
  const roots = deps.listRoots(threadId)
  if (roots.length === 0) return { artifacts: [] }
  const primary = roots[0].rootPath

  // ── Roots → prefixes ─────────────────────────────────────────────────
  const prefixes: PathPrefix[] = []
  for (const root of roots) {
    const bases = [root.rootPath, ...(root.worktreePath !== null && root.worktreePath !== '' ? [root.worktreePath] : [])]
    for (const base of bases) {
      prefixes.push({ prefix: base, rootPath: root.rootPath, relBase: '' })
      // flow/ is usually a link into a vault: a write through the PHYSICAL
      // path must still read as `flow/...` of this root.
      const physical = await deps.realpath(`${base}/flow`)
      if (physical !== null && physical !== `${base}/flow`) {
        prefixes.push({ prefix: physical, rootPath: root.rootPath, relBase: 'flow' })
      }
    }
  }
  prefixes.sort((a, b) => b.prefix.length - a.prefix.length)

  // ── Rows: markers first, then the back-fill ──────────────────────────
  const rows = new Map<string, Row>()
  const add = (row: Row): void => {
    const key = keyOf(row.rootPath, row.path)
    if (!rows.has(key)) rows.set(key, row)
  }
  for (const content of deps.listMarkerContents(threadId)) {
    const marker = parseThreadArtifactMarker(content)
    if (marker === null) continue
    add({ kind: marker.kind, rootPath: marker.root ?? primary, path: marker.path })
  }
  for (const call of deps.listFileWritePaths(threadId)) {
    const absolute = [...call.paths]
    if (call.patchInput !== null) {
      // apply_patch keeps its paths inside the patch text; the shared parser
      // is the one reader of that format.
      let patch: string = call.patchInput
      try {
        const parsed = JSON.parse(patch) as unknown
        if (parsed !== null && typeof parsed === 'object') {
          const o = parsed as Record<string, unknown>
          const text = [o['input'], o['patch'], o['diff'], o['content']].find((v) => typeof v === 'string')
          patch = typeof text === 'string' ? text : ''
        }
      } catch {
        // raw patch text — parse as is
      }
      for (const change of patchChanges(patch)) absolute.push(change.path)
    }
    for (const path of absolute) {
      const target = path.startsWith('/') ? resolveToRoot(path, prefixes) : { rootPath: primary, relPath: posix.normalize(path) }
      if (target === null || target.relPath.startsWith('..')) continue
      const classified = classifyThreadArtifactPath(target.relPath)
      if (classified !== null) add({ kind: classified.kind, rootPath: target.rootPath, path: classified.path })
    }
  }

  // An artifact page is listed when its page exists beside a discovery the
  // thread owns (the thread wrote the page itself arrives via the paths above).
  for (const row of [...rows.values()]) {
    if (row.kind !== 'discovery') continue
    const page = walkthroughPathFor(row.path)
    if (page !== null) add({ kind: 'artifact-page', rootPath: row.rootPath, path: page })
  }

  // ── Existence, mtime, title ──────────────────────────────────────────
  // A document lives in the thread's checkout when it has one, else the
  // project root; rootId stays the project root either way. Try the checkout
  // first, then the root: the first place the file exists is where it is read.
  const checkoutOf = new Map(roots.map((r) => [r.rootPath, r.worktreePath] as const))
  const resolved = await mapBounded([...rows.values()], STAT_CONCURRENCY, async (row): Promise<ThreadArtifact | null> => {
    const worktree = checkoutOf.get(row.rootPath) ?? null
    const places = [...(worktree !== null && worktree !== '' ? [worktree] : []), row.rootPath]
    for (const base of places) {
      const absolute = `${base}/${row.path}`
      // A missing file is expected (a deleted or never-synced document): the
      // row is dropped, not reported.
      const info = await deps.stat(absolute)
      if (info === null) continue
      const mtime = row.kind === 'ui-draft' ? await canvasMtime(deps, absolute, info.mtimeMs) : info.mtimeMs
      const title = await titleOf(deps, row, absolute)
      const own = row.rootPath === primary
      return {
        kind: row.kind,
        rootId: row.rootPath,
        path: row.path,
        title,
        mtime,
        ...(own ? {} : { project: basename(row.rootPath) }),
      }
    }
    return null
  })
  return { artifacts: resolved.filter((row): row is ThreadArtifact => row !== null) }
}

async function canvasMtime(deps: ThreadArtifactsDeps, folder: string, folderMtime: number): Promise<number> {
  const mtimes = await deps.listDirMtimes(folder)
  return mtimes === null || mtimes.length === 0 ? folderMtime : Math.max(folderMtime, ...mtimes)
}

async function titleOf(deps: ThreadArtifactsDeps, row: Row, absolute: string): Promise<string> {
  const fileName = basename(row.path)
  if (row.kind === 'ui-draft') {
    const head = await deps.readHead(`${absolute}/${DRAFT_LAYOUT_FILE}`, TITLE_HEAD_BYTES)
    if (head !== null) {
      try {
        const name = (JSON.parse(head) as { name?: unknown }).name
        if (typeof name === 'string' && name.trim() !== '') return name.trim()
      } catch {
        // a layout longer than the head is not valid JSON here — use the slug
      }
    }
    return fileName
  }
  if (row.kind === 'resource') return fileName
  const head = await deps.readHead(absolute, TITLE_HEAD_BYTES)
  if (head === null) return fileName
  const title = row.kind === 'artifact-page' ? htmlTitle(head) : firstHeading(head)
  return title ?? fileName
}
