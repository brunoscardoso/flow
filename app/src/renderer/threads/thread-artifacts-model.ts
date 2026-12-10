/**
 * Pure, DOM-free model for the thread artifacts drawer: the one list of every
 * Flow document a conversation's agent wrote. It groups by kind in a fixed
 * order, folds each document's older versions under its newest one, orders
 * rows newest first and prints the labels. The drawer view owns all DOM.
 *
 * Deterministic: `now` is passed in, nothing reads the clock, and the input is
 * never mutated.
 */
import type { ThreadArtifact, ThreadArtifactKind } from '../../shared/ipc-contract'
import { draftPageUrl } from '../../shared/ui-drafts'
import { docPathForWalkthrough } from '../../shared/walkthrough-page'
import { deriveFeatureName, formatMtimeLabel } from './artifact-card-model'

/** The order the drawer lists groups in; empty groups are left out. */
export const THREAD_ARTIFACT_GROUP_ORDER: readonly ThreadArtifactKind[] = [
  'discovery',
  'artifact-page',
  'plan',
  'ui-draft',
  'brainstorm',
  'code-review',
  'pr-review',
  'contract',
  'note',
  'resource',
]

/** Group headings, in the words a person uses. */
export const THREAD_ARTIFACT_GROUP_LABELS: Record<ThreadArtifactKind, string> = {
  discovery: 'Discovery',
  'artifact-page': 'Artifact page',
  plan: 'Plan',
  'ui-draft': 'UI drafts',
  brainstorm: 'Brainstorm',
  'code-review': 'Code review',
  'pr-review': 'PR review',
  contract: 'Contract',
  note: 'Notes',
  resource: 'Resources',
}

export interface ThreadArtifactVersion {
  key: string
  artifact: ThreadArtifact
  versionLabel: string
  timeLabel: string
}

export interface ThreadArtifactRow {
  key: string
  artifact: ThreadArtifact
  title: string
  timeLabel: string
  projectLabel: string | null
  olderVersions: ThreadArtifactVersion[]
}

export interface ThreadArtifactGroup {
  kind: ThreadArtifactKind
  label: string
  rows: ThreadArtifactRow[]
}

export interface ThreadArtifactsView {
  /** Documents shown as rows; older versions are not counted. */
  count: number
  headerLabel: string
  groups: ThreadArtifactGroup[]
  empty: boolean
  emptyText: string
}

export const THREAD_ARTIFACTS_EMPTY_TEXT = 'This chat has not created any documents yet.'

// A `_v<N>` right before the extension(s). `.walkthrough.html` is a double
// extension, so it is matched first; otherwise the suffix would look like it
// sits before `.html` only and `_v2.walkthrough` would not strip.
const VERSION_SUFFIX = /_v(\d+)(\.walkthrough\.html|\.[A-Za-z0-9]+)?$/

/** Split a path into the name shared by every version and its version number. */
export function versionKeyOf(path: string): { base: string; version: number | null } {
  const match = VERSION_SUFFIX.exec(path)
  if (match === null) return { base: path, version: null }
  const ext = match[2] ?? ''
  return { base: path.slice(0, match.index) + ext, version: Number.parseInt(match[1], 10) }
}

function keyOf(artifact: ThreadArtifact): string {
  return `${artifact.rootId}\n${artifact.path}`
}

function basename(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  return trimmed.slice(trimmed.lastIndexOf('/') + 1)
}

/** Highest version first; documents without one, then newest mtime. */
function newerFirst(a: { version: number | null; artifact: ThreadArtifact }, b: typeof a): number {
  if (a.version !== null && b.version !== null && a.version !== b.version) return b.version - a.version
  return b.artifact.mtime - a.artifact.mtime
}

export function buildThreadArtifactsView(artifacts: ThreadArtifact[], now: number): ThreadArtifactsView {
  // One bucket per document identity: same root, kind and un-versioned name.
  const buckets = new Map<string, { version: number | null; artifact: ThreadArtifact }[]>()
  for (const artifact of artifacts) {
    const { base, version } = versionKeyOf(artifact.path)
    const id = `${artifact.rootId}\n${artifact.kind}\n${base}`
    const bucket = buckets.get(id)
    const entry = { version, artifact }
    if (bucket === undefined) buckets.set(id, [entry])
    else bucket.push(entry)
  }

  const rowsByKind = new Map<ThreadArtifactKind, ThreadArtifactRow[]>()
  for (const bucket of buckets.values()) {
    const sorted = [...bucket].sort(newerFirst)
    const [shown, ...older] = sorted
    const title = shown.artifact.title.trim() === '' ? basename(shown.artifact.path) : shown.artifact.title
    const row: ThreadArtifactRow = {
      key: keyOf(shown.artifact),
      artifact: shown.artifact,
      title,
      timeLabel: formatMtimeLabel(shown.artifact.mtime, now),
      projectLabel: shown.artifact.project ?? null,
      olderVersions: older.map((entry) => ({
        key: keyOf(entry.artifact),
        artifact: entry.artifact,
        versionLabel: entry.version === null ? 'Earlier' : `v${entry.version}`,
        timeLabel: formatMtimeLabel(entry.artifact.mtime, now),
      })),
    }
    const rows = rowsByKind.get(shown.artifact.kind)
    if (rows === undefined) rowsByKind.set(shown.artifact.kind, [row])
    else rows.push(row)
  }

  const groups: ThreadArtifactGroup[] = []
  let count = 0
  for (const kind of THREAD_ARTIFACT_GROUP_ORDER) {
    const rows = rowsByKind.get(kind)
    if (rows === undefined || rows.length === 0) continue
    rows.sort((a, b) => b.artifact.mtime - a.artifact.mtime)
    count += rows.length
    groups.push({ kind, label: THREAD_ARTIFACT_GROUP_LABELS[kind], rows })
  }

  return {
    count,
    headerLabel: count === 0 ? 'Artifacts' : `Artifacts · ${count}`,
    groups,
    empty: count === 0,
    emptyText: THREAD_ARTIFACTS_EMPTY_TEXT,
  }
}

/** Where pressing a row goes — decided here once, so the view only dispatches. */
export type ThreadArtifactOpenTarget =
  | { kind: 'file'; path: string; rootPath: string; preview: boolean }
  | { kind: 'feature-view'; path: string; rootPath: string; slug: string; title: string }
  | { kind: 'browser'; url: string }

/**
 * Where a document opens: the same place its chat card would open it.
 * Markdown documents open in the editor's preview (the card's "Open"), an
 * artifact page opens as the feature view (the card's "Open artifact"), and a
 * UI-drafts canvas opens in the browser tab (the card's UI-drafts action).
 * Pure and DOM-free, so it lives in the model and is tested there; the
 * drawer only dispatches the answer.
 */
export function openTargetFor(artifact: ThreadArtifact): ThreadArtifactOpenTarget {
  if (artifact.kind === 'artifact-page') {
    const docPath = docPathForWalkthrough(artifact.path)
    const slug = docPath === null ? null : deriveFeatureName(docPath)
    if (slug !== null) {
      return { kind: 'feature-view', path: artifact.path, rootPath: artifact.rootId, slug, title: artifact.title }
    }
    // A page whose name carries no feature cannot be keyed as a feature view;
    // the editor still opens the file rather than the press doing nothing.
  }
  if (artifact.kind === 'ui-draft') {
    const canvas = artifact.path.replace(/\/+$/, '').split('/').pop() ?? ''
    if (canvas.length > 0) {
      return { kind: 'browser', url: draftPageUrl({ kind: 'canvas', root: artifact.rootId, canvas }) }
    }
  }
  return { kind: 'file', path: artifact.path, rootPath: artifact.rootId, preview: /\.md$/i.test(artifact.path) }
}
