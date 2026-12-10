/**
 * Artifact-marker rows — the durable trace of WHERE in a conversation a flow/
 * doc (discovery / plan / brainstorm) was first observed (#1056).
 *
 * Artifact cards used to be session-only: the pane tracked the latest doc per
 * kind in memory and re-appended its card at the FEED END on every history
 * rebuild, so reopening a thread piled every doc preview at the bottom of the
 * transcript regardless of where the doc was actually created. Main now
 * persists a compact `system` marker row at observation time — the artifact
 * watcher's event, recorded once per (thread, docPath) into the thread that
 * was active — and the renderer's history builder recognizes those rows,
 * rendering the SAME ArtifactCard inline at that transcript position.
 *
 * Writer (main, artifact-observer.ts) and reader (renderer,
 * conversation-pane.ts) share this ONE classification so the two can never
 * drift — the same shared-classifier shape as turn-failure.ts (#1048).
 */
import type { FlowArtifactKind, ThreadArtifactKind } from './ipc-contract'

/** Machine-parseable prefix of a persisted artifact-marker system row. */
export const ARTIFACT_MARKER_PREFIX = '[artifact]'

/** A parsed marker: which doc appeared at this transcript position. */
export interface ArtifactMarker {
  kind: FlowArtifactKind
  /** Root-relative posix doc path, e.g. "flow/plans/plan_foo_v1.md". */
  path: string
  /**
   * The project root the doc lives in, when it is NOT the thread's own project
   * — a doc the agent wrote into a project attached to the thread. Absent
   * means the thread's primary project, which is every marker written before
   * attached roots were attributed (2026-10-09), so old rows parse unchanged.
   */
  root?: string
}

/** Separates a marker's path from its optional root: `<path> @<root>`. */
const ROOT_SEPARATOR = ' @'

/** The separator as the parser finds it: followed by an ABSOLUTE root (posix
 *  or a Windows drive), so a doc named `my @idea.md` stays one path. */
const ROOT_SEPARATOR_PATTERN = / @(?=\/|[A-Za-z]:[\\/])/

/**
 * The card kinds: the only kinds that render as an inline ArtifactCard. A
 * marker of any other kind is a thread document for the drawer, never a card
 * in the chat — so `parseArtifactMarker` answers these kinds alone.
 */
const CARD_MARKER_KINDS: ReadonlySet<string> = new Set<FlowArtifactKind>([
  'discovery',
  'plan',
  'brainstorm',
])

/**
 * Every kind a thread can list in its artifacts drawer (a superset of the card
 * kinds). Exported so the drawer's reader and the marker writer name the same
 * set; the chat's card renderer never reads it.
 */
export const THREAD_ARTIFACT_KINDS: ReadonlySet<string> = new Set<ThreadArtifactKind>([
  'discovery',
  'plan',
  'brainstorm',
  'artifact-page',
  'ui-draft',
  'code-review',
  'pr-review',
  'contract',
  'note',
  'resource',
])

/** A marker row's fields before its kind is checked against a set of kinds. */
interface RawArtifactMarker {
  kind: string
  path: string
  root?: string
}

/** A marker for the thread-artifacts drawer: any thread-document kind. */
export interface ThreadArtifactMarker {
  kind: ThreadArtifactKind
  /** Root-relative posix path, as in `ArtifactMarker`. */
  path: string
  /** The project root when it is not the thread's own, as in `ArtifactMarker`. */
  root?: string
}

/**
 * Serialize a marker row's content: `[artifact] <kind> <path>`, plus
 * ` @<root>` for a doc in a project other than the thread's own. The root is
 * appended ONLY then, so a doc in the thread's own project keeps the exact
 * content it always had — the once-per-(thread, docPath) dedupe compares
 * content, and a new spelling would re-mark every doc an old row already holds.
 * The kind is spelled the same for every kind, so the wider kind union adds no
 * new spelling: an old card kind writes exactly the bytes it always wrote.
 */
export function formatArtifactMarker(kind: ThreadArtifactKind, path: string, root?: string): string {
  const base = `${ARTIFACT_MARKER_PREFIX} ${kind} ${path}`
  return root === undefined || root === '' ? base : `${base}${ROOT_SEPARATOR}${root}`
}

/**
 * The ONE grammar reader for a marker row: prefix, kind token, path, optional
 * root. It accepts any kind token and leaves the kind check to its callers, so
 * the card reader and the drawer reader cannot disagree on the syntax. Null
 * when the row is not a marker (any other system note) or is malformed (no
 * kind, no path — such rows fall back to rendering as plain system lines,
 * never crash).
 */
function readArtifactMarker(content: string): RawArtifactMarker | null {
  if (!content.startsWith(`${ARTIFACT_MARKER_PREFIX} `)) return null
  const rest = content.slice(ARTIFACT_MARKER_PREFIX.length + 1).trim()
  const separator = rest.indexOf(' ')
  if (separator <= 0) return null
  const kind = rest.slice(0, separator)
  const tail = rest.slice(separator + 1).trim()
  // A doc path is root-relative; a root is absolute and may hold spaces
  // ("Application Support"), so the split is the first " @" before an
  // absolute path.
  const at = tail.search(ROOT_SEPARATOR_PATTERN)
  const path = (at === -1 ? tail : tail.slice(0, at)).trim()
  const root = at === -1 ? '' : tail.slice(at + ROOT_SEPARATOR.length).trim()
  if (path.length === 0) return null
  return root.length > 0 ? { kind, path, root } : { kind, path }
}

/**
 * Parse a persisted system row back into a CARD marker, or null when the row is
 * not a marker, is malformed, or names a kind that is not a card kind. Only
 * discovery, plan and brainstorm ever become inline cards; a review or a note
 * row answers null here, so it can never render as a card.
 */
export function parseArtifactMarker(content: string): ArtifactMarker | null {
  const marker = readArtifactMarker(content)
  if (marker === null || !CARD_MARKER_KINDS.has(marker.kind)) return null
  return marker.root === undefined
    ? { kind: marker.kind as FlowArtifactKind, path: marker.path }
    : { kind: marker.kind as FlowArtifactKind, path: marker.path, root: marker.root }
}

/**
 * Parse a persisted system row back into a THREAD-DOCUMENT marker, for the
 * artifacts drawer. Accepts every thread-artifact kind, the card kinds included.
 * Null for the same reasons as `parseArtifactMarker`, and for an unknown kind.
 */
export function parseThreadArtifactMarker(content: string): ThreadArtifactMarker | null {
  const marker = readArtifactMarker(content)
  if (marker === null || !THREAD_ARTIFACT_KINDS.has(marker.kind)) return null
  return marker.root === undefined
    ? { kind: marker.kind as ThreadArtifactKind, path: marker.path }
    : { kind: marker.kind as ThreadArtifactKind, path: marker.path, root: marker.root }
}

/** True when a persisted system row is a thread-document marker of any kind. */
export function isThreadArtifactMarker(content: string): boolean {
  return parseThreadArtifactMarker(content) !== null
}
