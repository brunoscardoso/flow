import { classifyThreadArtifactPath } from './thread-artifact-paths'

describe('classifyThreadArtifactPath', () => {
  it.each([
    ['flow/discovery/discovery_x_v1.md', 'discovery'],
    ['flow/plans/plan_x_v1.md', 'plan'],
    ['flow/brainstorms/brainstorm_x_v1.md', 'brainstorm'],
    ['flow/reviewed-code/review_x.md', 'code-review'],
    ['flow/reviewed-pr/pr_12.md', 'pr-review'],
    ['flow/contracts/svc_contract.md', 'contract'],
    ['flow/brain/features/a.md', 'note'],
    ['flow/brain/errors/a.md', 'note'],
    ['flow/brain/decisions/a.md', 'note'],
  ])('%s -> %s (the file itself)', (path, kind) => {
    expect(classifyThreadArtifactPath(path)).toEqual({ kind, path })
  })

  it('a walkthrough page is an artifact page', () => {
    const path = 'flow/discovery/discovery_x_v1.walkthrough.html'
    expect(classifyThreadArtifactPath(path)).toEqual({ kind: 'artifact-page', path })
  })

  it('any file under a canvas lists as the canvas folder', () => {
    expect(classifyThreadArtifactPath('flow/drafts/checkout/layout.json')).toEqual({
      kind: 'ui-draft',
      path: 'flow/drafts/checkout',
    })
    expect(classifyThreadArtifactPath('flow/drafts/checkout/cart.html')).toEqual({
      kind: 'ui-draft',
      path: 'flow/drafts/checkout',
    })
  })

  it('resources take any non-dot file', () => {
    expect(classifyThreadArtifactPath('flow/resources/spec.pdf')).toEqual({ kind: 'resource', path: 'flow/resources/spec.pdf' })
    expect(classifyThreadArtifactPath('flow/resources/.DS_Store')).toBeNull()
  })

  it.each([
    'flow/brain/index.md',
    'flow/brain/.raw/x.json',
    'flow/brain/.structure/graph.json',
    'flow/archive/x.md',
    'flow/plans/.plan_swap.md',
    'flow/plans/sub/x.md',
    'flow/plans/notes.txt',
    'flow/plans/x.run.json',
    'flow/ledger.md',
    'README.md',
    'src/flow/plans/x.md',
    '',
  ])('%p is not a thread document', (path) => {
    expect(classifyThreadArtifactPath(path)).toBeNull()
  })

  it('accepts backslash and ./ spellings', () => {
    expect(classifyThreadArtifactPath('.\\flow\\plans\\plan_x_v1.md'.replace('.\\', ''))?.kind).toBe('plan')
    expect(classifyThreadArtifactPath('./flow/plans/plan_x_v1.md')?.kind).toBe('plan')
  })
})
