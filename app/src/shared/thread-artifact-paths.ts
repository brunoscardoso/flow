/**
 * WHICH FLOW DOCUMENT A PATH IS — the one classifier for the thread-artifacts
 * drawer. DOM-free and node-free: main's artifact observer (which marks a
 * document for the thread that wrote it) and main's thread read (which
 * back-fills older threads from their tool calls) both ask this module, so the
 * two can never disagree on what counts as a review or a note
 * (allowed-pattern #14).
 *
 * Input is a ROOT-RELATIVE posix path (`flow/plans/plan_x_v1.md`). The answer
 * carries the path the drawer lists: the file itself, except for a UI draft,
 * whose row is the canvas FOLDER (`flow/drafts/<canvas>`) — one canvas is many
 * files, and the person opens the canvas, not its `layout.json`.
 */
import type { ThreadArtifactKind } from './ipc-contract'
import { WALKTHROUGH_PAGE_SUFFIX } from './walkthrough-page'
import { DRAFTS_DIR } from './ui-drafts'

/** A classified flow document: its kind and the path its drawer row lists. */
export interface ThreadArtifactPath {
  kind: ThreadArtifactKind
  path: string
}

/**
 * `flow/<dir>/<file>.md` → kind, for the folders whose documents are one
 * markdown file each. Order is stable for tests. The brain note folders are
 * named in full (`brain/features`) because the rest of `flow/brain/` is
 * generated or untrusted (`index.md`, `.raw/`, `.structure/`, `.derived/`) and
 * is never a document anybody wrote.
 */
export const THREAD_ARTIFACT_MARKDOWN_DIRS: ReadonlyArray<{ dir: string; kind: ThreadArtifactKind }> = [
  { dir: 'flow/discovery', kind: 'discovery' },
  { dir: 'flow/plans', kind: 'plan' },
  { dir: 'flow/brainstorms', kind: 'brainstorm' },
  { dir: 'flow/reviewed-code', kind: 'code-review' },
  { dir: 'flow/reviewed-pr', kind: 'pr-review' },
  { dir: 'flow/contracts', kind: 'contract' },
  { dir: 'flow/brain/features', kind: 'note' },
  { dir: 'flow/brain/errors', kind: 'note' },
  { dir: 'flow/brain/decisions', kind: 'note' },
]

/** Resources are kept artifacts of any type (a spec, a diagram), not only markdown. */
export const THREAD_ARTIFACT_RESOURCES_DIR = 'flow/resources'

function posix(path: string): string {
  return path.split('\\').join('/').replace(/^\.\//, '')
}

/**
 * Classify a root-relative path, or null when it is not a thread document
 * (a dotfile, a generated file, anything outside the folders above, or a
 * nested file where only direct children count).
 */
export function classifyThreadArtifactPath(relPath: string): ThreadArtifactPath | null {
  const path = posix(relPath)
  const slash = path.lastIndexOf('/')
  if (slash === -1) return null
  const dir = path.slice(0, slash)
  const name = path.slice(slash + 1)
  if (name === '' || name.startsWith('.')) return null

  // A UI draft: any file under flow/drafts/<canvas>/ lists as its canvas.
  const draftsPrefix = `${DRAFTS_DIR}/`
  if (path.startsWith(draftsPrefix)) {
    const canvas = path.slice(draftsPrefix.length).split('/')[0]
    if (canvas === '' || canvas.startsWith('.') || canvas === name) return null
    return { kind: 'ui-draft', path: `${DRAFTS_DIR}/${canvas}` }
  }

  if (dir === 'flow/discovery' && name.endsWith(WALKTHROUGH_PAGE_SUFFIX) && name.length > WALKTHROUGH_PAGE_SUFFIX.length) {
    return { kind: 'artifact-page', path }
  }

  if (dir === THREAD_ARTIFACT_RESOURCES_DIR) return { kind: 'resource', path }

  if (!name.toLowerCase().endsWith('.md')) return null
  const entry = THREAD_ARTIFACT_MARKDOWN_DIRS.find((candidate) => candidate.dir === dir)
  return entry === undefined ? null : { kind: entry.kind, path }
}
