import type { ThreadArtifact } from '../../shared/ipc-contract'
import { draftPageUrl } from '../../shared/ui-drafts'
import {
  buildThreadArtifactsView,
  openTargetFor,
  THREAD_ARTIFACTS_EMPTY_TEXT,
  THREAD_ARTIFACT_GROUP_ORDER,
  versionKeyOf,
} from './thread-artifacts-model'

const NOW = 1_700_000_000_000
const ROOT = '/proj'

const doc = (kind: ThreadArtifact['kind'], path: string, mtime: number, extra: Partial<ThreadArtifact> = {}): ThreadArtifact => ({
  kind,
  rootId: ROOT,
  path,
  title: path.split('/').pop() ?? path,
  mtime,
  ...extra,
})

describe('versionKeyOf', () => {
  it('splits _v<N> before .md and before .walkthrough.html', () => {
    expect(versionKeyOf('flow/plans/plan_x_v2.md')).toEqual({ base: 'flow/plans/plan_x.md', version: 2 })
    expect(versionKeyOf('flow/discovery/discovery_x_v12.walkthrough.html')).toEqual({
      base: 'flow/discovery/discovery_x.walkthrough.html',
      version: 12,
    })
  })

  it('leaves an unversioned path whole', () => {
    expect(versionKeyOf('flow/reviewed-code/review_x.md')).toEqual({ base: 'flow/reviewed-code/review_x.md', version: null })
  })
})

describe('buildThreadArtifactsView', () => {
  it('lists groups in the fixed order and hides empty ones', () => {
    const view = buildThreadArtifactsView(
      [
        doc('resource', 'flow/resources/a.pdf', 1),
        doc('plan', 'flow/plans/plan_a_v1.md', 2),
        doc('discovery', 'flow/discovery/discovery_a_v1.md', 3),
        doc('code-review', 'flow/reviewed-code/r.md', 4),
        doc('artifact-page', 'flow/discovery/discovery_a_v1.walkthrough.html', 5),
        doc('ui-draft', 'flow/drafts/c', 6),
      ],
      NOW,
    )
    expect(view.groups.map((g) => g.kind)).toEqual(['discovery', 'artifact-page', 'plan', 'ui-draft', 'code-review', 'resource'])
    expect(THREAD_ARTIFACT_GROUP_ORDER.slice(0, 3)).toEqual(['discovery', 'artifact-page', 'plan'])
    expect(view.groups.every((g) => g.rows.length > 0 && g.label.length > 0)).toBe(true)
    expect(view.count).toBe(6)
    expect(view.headerLabel).toBe('Artifacts · 6')
    expect(view.empty).toBe(false)
  })

  it('rows are newest first within a group', () => {
    const view = buildThreadArtifactsView(
      [doc('code-review', 'flow/reviewed-code/old.md', 1), doc('code-review', 'flow/reviewed-code/new.md', 9), doc('code-review', 'flow/reviewed-code/mid.md', 5)],
      NOW,
    )
    expect(view.groups[0].rows.map((r) => r.title)).toEqual(['new.md', 'mid.md', 'old.md'])
  })

  it('folds versions: highest shown, older highest-first, count excludes them', () => {
    const view = buildThreadArtifactsView(
      [
        doc('plan', 'flow/plans/plan_a_v1.md', 30),
        doc('plan', 'flow/plans/plan_a_v3.md', 10),
        doc('plan', 'flow/plans/plan_a_v2.md', 20),
        doc('plan', 'flow/plans/plan_b_v1.md', 5),
      ],
      NOW,
    )
    expect(view.count).toBe(2)
    const rows = view.groups[0].rows
    const a = rows.find((r) => r.artifact.path === 'flow/plans/plan_a_v3.md')!
    expect(a.olderVersions.map((v) => [v.artifact.path, v.versionLabel])).toEqual([
      ['flow/plans/plan_a_v2.md', 'v2'],
      ['flow/plans/plan_a_v1.md', 'v1'],
    ])
    expect(rows.find((r) => r.artifact.path === 'flow/plans/plan_b_v1.md')!.olderVersions).toEqual([])
  })

  it('folds artifact-page versions, but never across roots or kinds', () => {
    const view = buildThreadArtifactsView(
      [
        doc('artifact-page', 'flow/discovery/discovery_a_v1.walkthrough.html', 1),
        doc('artifact-page', 'flow/discovery/discovery_a_v2.walkthrough.html', 2),
        doc('plan', 'flow/plans/plan_a_v1.md', 3),
        doc('plan', 'flow/plans/plan_a_v1.md', 3, { rootId: '/other', project: 'other' }),
      ],
      NOW,
    )
    expect(view.count).toBe(3)
    const page = view.groups.find((g) => g.kind === 'artifact-page')!.rows[0]
    expect(page.artifact.path).toContain('_v2')
    expect(page.olderVersions).toHaveLength(1)
    expect(view.groups.find((g) => g.kind === 'plan')!.rows.map((r) => r.projectLabel).sort()).toEqual([null, 'other'])
  })

  it('does not mutate its input', () => {
    const input = [doc('plan', 'flow/plans/plan_a_v2.md', 2), doc('plan', 'flow/plans/plan_a_v1.md', 1)]
    const snapshot = JSON.parse(JSON.stringify(input))
    buildThreadArtifactsView(input, NOW)
    expect(input).toEqual(snapshot)
  })

  it('a blank title falls back to the file name', () => {
    const view = buildThreadArtifactsView([doc('code-review', 'flow/reviewed-code/review_x.md', 1, { title: '   ' })], NOW)
    expect(view.groups[0].rows[0].title).toBe('review_x.md')
    const canvas = buildThreadArtifactsView([doc('ui-draft', 'flow/drafts/checkout/', 1, { title: '' })], NOW)
    expect(canvas.groups[0].rows[0].title).toBe('checkout')
  })

  it('empty input gives the empty view', () => {
    expect(buildThreadArtifactsView([], NOW)).toEqual({
      count: 0,
      headerLabel: 'Artifacts',
      groups: [],
      empty: true,
      emptyText: THREAD_ARTIFACTS_EMPTY_TEXT,
    })
    expect(THREAD_ARTIFACTS_EMPTY_TEXT).toBe('This chat has not created any documents yet.')
  })
})

describe('openTargetFor', () => {
  it('opens a markdown document in the editor preview, at its root', () => {
    expect(openTargetFor(doc('code-review', 'flow/reviewed-code/review_x.md', NOW))).toEqual({
      kind: 'file',
      path: 'flow/reviewed-code/review_x.md',
      rootPath: ROOT,
      preview: true,
    })
  })

  it('opens a non-markdown resource as a plain file, not a preview', () => {
    expect(openTargetFor(doc('resource', 'flow/resources/spec.pdf', NOW))).toEqual({
      kind: 'file',
      path: 'flow/resources/spec.pdf',
      rootPath: ROOT,
      preview: false,
    })
  })

  it("opens an artifact page as its discovery's feature view", () => {
    const page = doc('artifact-page', 'flow/discovery/discovery_thread_artifacts_v1.walkthrough.html', NOW, {
      title: 'Walkthrough',
    })
    expect(openTargetFor(page)).toEqual({
      kind: 'feature-view',
      path: page.path,
      rootPath: ROOT,
      slug: 'thread_artifacts',
      title: 'Walkthrough',
    })
  })

  it('opens a page whose name carries no feature as a file rather than doing nothing', () => {
    expect(openTargetFor(doc('artifact-page', 'flow/discovery/notes.walkthrough.html', NOW)).kind).toBe('file')
  })

  it('opens a UI-drafts canvas in the browser at its canvas page', () => {
    expect(openTargetFor(doc('ui-draft', 'flow/drafts/thread-artifacts', NOW))).toEqual({
      kind: 'browser',
      url: draftPageUrl({ kind: 'canvas', root: ROOT, canvas: 'thread-artifacts' }),
    })
  })
})
