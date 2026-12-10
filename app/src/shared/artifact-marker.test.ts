// Artifact-marker classifier tests (#1056) — writer (main) and reader
// (renderer) share this one module, so the round-trip is the contract.

import {
  ARTIFACT_MARKER_PREFIX,
  formatArtifactMarker,
  isThreadArtifactMarker,
  parseArtifactMarker,
  parseThreadArtifactMarker,
} from './artifact-marker'

describe('formatArtifactMarker', () => {
  it('serializes to the machine-parseable prefix + kind + path', () => {
    expect(formatArtifactMarker('plan', 'flow/plans/plan_foo_v1.md')).toBe(
      '[artifact] plan flow/plans/plan_foo_v1.md',
    )
  })
})

describe('artifact markers for a doc in an attached project (2026-10-09)', () => {
  it('appends the root only when one is given — a primary-project doc keeps its exact old content', () => {
    expect(formatArtifactMarker('discovery', 'flow/discovery/discovery_x_v1.md')).toBe(
      '[artifact] discovery flow/discovery/discovery_x_v1.md',
    )
    expect(formatArtifactMarker('discovery', 'flow/discovery/discovery_x_v1.md', '/Users/me/Projects/sibling')).toBe(
      '[artifact] discovery flow/discovery/discovery_x_v1.md @/Users/me/Projects/sibling',
    )
  })

  it('round-trips a root, including one with spaces and a Windows drive', () => {
    for (const root of ['/Users/me/Projects/sibling', '/Users/me/Library/Application Support/x', 'C:\\work\\repo']) {
      const content = formatArtifactMarker('plan', 'flow/plans/plan_x_v1.md', root)
      expect(parseArtifactMarker(content)).toEqual({ kind: 'plan', path: 'flow/plans/plan_x_v1.md', root })
    }
  })

  it('an old marker (no root) parses exactly as before, and a path holding " @" is not split', () => {
    expect(parseArtifactMarker('[artifact] plan flow/plans/plan_x_v1.md')).toEqual({ kind: 'plan', path: 'flow/plans/plan_x_v1.md' })
    expect(parseArtifactMarker('[artifact] brainstorm flow/brainstorms/my @idea.md')).toEqual({
      kind: 'brainstorm',
      path: 'flow/brainstorms/my @idea.md',
    })
  })
})

describe('parseArtifactMarker', () => {
  it('round-trips every kind through format → parse', () => {
    for (const kind of ['discovery', 'plan', 'brainstorm'] as const) {
      const path = `flow/x/${kind}_thing_v2.md`
      expect(parseArtifactMarker(formatArtifactMarker(kind, path))).toEqual({ kind, path })
    }
  })

  it('parses a path containing spaces (everything after the kind)', () => {
    expect(parseArtifactMarker('[artifact] brainstorm flow/brainstorms/my idea.md')).toEqual({
      kind: 'brainstorm',
      path: 'flow/brainstorms/my idea.md',
    })
  })

  it('returns null for ordinary system notes', () => {
    expect(parseArtifactMarker('Interrupted by you')).toBeNull()
    expect(parseArtifactMarker('Agent turn failed: boom')).toBeNull()
  })

  it('returns null for the bare prefix and prefix-without-space forms', () => {
    expect(parseArtifactMarker(ARTIFACT_MARKER_PREFIX)).toBeNull()
    expect(parseArtifactMarker('[artifact]plan flow/plans/p.md')).toBeNull()
  })

  it('returns null for an unknown kind or a missing path', () => {
    expect(parseArtifactMarker('[artifact] contract flow/contracts/x.md')).toBeNull()
    expect(parseArtifactMarker('[artifact] plan')).toBeNull()
    expect(parseArtifactMarker('[artifact] plan   ')).toBeNull()
  })
})

describe('thread-artifact markers (drawer kinds)', () => {
  it('old card rows parse and format byte-for-byte as before', () => {
    for (const [kind, path] of [
      ['discovery', 'flow/discovery/discovery_x_v1.md'],
      ['plan', 'flow/plans/plan_x_v1.md'],
      ['brainstorm', 'flow/brainstorms/brainstorm_x_v1.md'],
    ] as const) {
      const plain = `[artifact] ${kind} ${path}`
      expect(formatArtifactMarker(kind, path)).toBe(plain)
      expect(parseArtifactMarker(plain)).toEqual({ kind, path })
      expect(formatArtifactMarker(kind, path, '/Users/me/other')).toBe(`${plain} @/Users/me/other`)
      expect(parseArtifactMarker(`${plain} @/Users/me/other`)).toEqual({ kind, path, root: '/Users/me/other' })
    }
  })

  it('every new kind is never a card, always a thread-artifact marker', () => {
    for (const kind of ['artifact-page', 'ui-draft', 'code-review', 'pr-review', 'contract', 'note', 'resource'] as const) {
      const content = formatArtifactMarker(kind, 'flow/x/y.md')
      expect(parseArtifactMarker(content)).toBeNull()
      expect(parseThreadArtifactMarker(content)).toEqual({ kind, path: 'flow/x/y.md' })
      expect(isThreadArtifactMarker(content)).toBe(true)
    }
    expect(parseThreadArtifactMarker('[artifact] ui-draft flow/drafts/c @/Users/me/other')).toEqual({
      kind: 'ui-draft',
      path: 'flow/drafts/c',
      root: '/Users/me/other',
    })
  })

  it('card kinds are also thread-artifact markers', () => {
    expect(isThreadArtifactMarker('[artifact] plan flow/plans/plan_x_v1.md')).toBe(true)
  })

  it('a non-marker, malformed or unknown-kind row is neither', () => {
    for (const content of ['Session started', '[artifact]', '[artifact] plan', '[artifact] bogus flow/x.md']) {
      expect(parseThreadArtifactMarker(content)).toBeNull()
      expect(isThreadArtifactMarker(content)).toBe(false)
      expect(parseArtifactMarker(content)).toBeNull()
    }
  })
})
