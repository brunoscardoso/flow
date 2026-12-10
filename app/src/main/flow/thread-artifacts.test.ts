import { listThreadArtifacts, type ThreadArtifactsDeps } from './thread-artifacts'

const ROOT = '/proj/main'
const OTHER = '/proj/sibling'

interface FakeFile {
  mtimeMs?: number
  isDirectory?: boolean
  text?: string
}

function makeDeps(files: Record<string, FakeFile>, overrides: Partial<ThreadArtifactsDeps> = {}): ThreadArtifactsDeps {
  return {
    listMarkerContents: () => [],
    listFileWritePaths: () => [],
    listRoots: () => [{ rootPath: ROOT, worktreePath: null }],
    stat: async (path) => {
      const file = files[path]
      return file === undefined ? null : { mtimeMs: file.mtimeMs ?? 1000, isDirectory: file.isDirectory === true }
    },
    readHead: async (path) => files[path]?.text ?? null,
    listDirMtimes: async () => null,
    realpath: async () => null,
    ...overrides,
  }
}

const find = (result: Awaited<ReturnType<typeof listThreadArtifacts>>, path: string) =>
  result.artifacts.filter((row) => row.path === path)

describe('listThreadArtifacts', () => {
  it('no roots -> empty', async () => {
    expect(await listThreadArtifacts('t', makeDeps({}, { listRoots: () => [] }))).toEqual({ artifacts: [] })
  })

  it('merges markers and the back-fill without duplicates', async () => {
    const deps = makeDeps(
      { [`${ROOT}/flow/plans/plan_a_v1.md`]: { text: '# Plan A\n' }, [`${ROOT}/flow/reviewed-code/r.md`]: { text: '# Review R' } },
      {
        listMarkerContents: () => ['[artifact] plan flow/plans/plan_a_v1.md', 'not a marker'],
        listFileWritePaths: () => [
          { toolName: 'Write', paths: [`${ROOT}/flow/plans/plan_a_v1.md`, `${ROOT}/flow/reviewed-code/r.md`], patchInput: null },
          { toolName: 'Edit', paths: [`${ROOT}/flow/plans/plan_a_v1.md`], patchInput: null },
        ],
      },
    )
    const result = await listThreadArtifacts('t', deps)
    expect(result.artifacts.map((r) => r.path).sort()).toEqual(['flow/plans/plan_a_v1.md', 'flow/reviewed-code/r.md'])
    expect(find(result, 'flow/plans/plan_a_v1.md')[0]).toMatchObject({ kind: 'plan', rootId: ROOT, title: 'Plan A', mtime: 1000 })
    expect(find(result, 'flow/plans/plan_a_v1.md')[0].project).toBeUndefined()
  })

  it('drops a deleted file (stat null)', async () => {
    const deps = makeDeps({}, { listMarkerContents: () => ['[artifact] plan flow/plans/gone_v1.md'] })
    expect((await listThreadArtifacts('t', deps)).artifacts).toEqual([])
  })

  it('finds a Codex changes[].path path as listFileWritePaths returns it', async () => {
    const deps = makeDeps(
      { [`${ROOT}/flow/contracts/svc_contract.md`]: { text: '# Svc contract' } },
      { listFileWritePaths: () => [{ toolName: 'Write', paths: [`${ROOT}/flow/contracts/svc_contract.md`], patchInput: null }] },
    )
    expect((await listThreadArtifacts('t', deps)).artifacts).toMatchObject([{ kind: 'contract', title: 'Svc contract' }])
  })

  it('finds paths inside an apply_patch input', async () => {
    const patch = `*** Begin Patch\n*** Add File: ${ROOT}/flow/reviewed-pr/pr_9.md\n+# PR 9\n*** End Patch`
    const deps = makeDeps(
      { [`${ROOT}/flow/reviewed-pr/pr_9.md`]: { text: '# PR 9' } },
      { listFileWritePaths: () => [{ toolName: 'apply_patch', paths: [], patchInput: JSON.stringify({ input: patch }) }] },
    )
    expect((await listThreadArtifacts('t', deps)).artifacts).toMatchObject([{ kind: 'pr-review', path: 'flow/reviewed-pr/pr_9.md' }])
  })

  it('maps a write through the vault realpath of <root>/flow to flow/...', async () => {
    const vault = '/vault/projects/main/flow'
    const deps = makeDeps(
      { [`${ROOT}/flow/plans/plan_v_v1.md`]: { text: '# Via vault' } },
      {
        realpath: async (path) => (path === `${ROOT}/flow` ? vault : null),
        listFileWritePaths: () => [{ toolName: 'Write', paths: [`${vault}/plans/plan_v_v1.md`], patchInput: null }],
      },
    )
    expect((await listThreadArtifacts('t', deps)).artifacts).toMatchObject([
      { kind: 'plan', rootId: ROOT, path: 'flow/plans/plan_v_v1.md', title: 'Via vault' },
    ])
  })

  it('a worktree path maps to the project root and is read from the checkout', async () => {
    const wt = '/wt/feat'
    const deps = makeDeps(
      { [`${wt}/flow/plans/plan_w_v1.md`]: { text: '# In worktree', mtimeMs: 5 } },
      {
        listRoots: () => [{ rootPath: ROOT, worktreePath: wt }],
        listFileWritePaths: () => [{ toolName: 'Write', paths: [`${wt}/flow/plans/plan_w_v1.md`], patchInput: null }],
      },
    )
    expect((await listThreadArtifacts('t', deps)).artifacts).toMatchObject([
      { rootId: ROOT, path: 'flow/plans/plan_w_v1.md', title: 'In worktree', mtime: 5 },
    ])
  })

  it('a discovery with its page beside it also yields an artifact-page row', async () => {
    const deps = makeDeps(
      {
        [`${ROOT}/flow/discovery/discovery_pay_v1.md`]: { text: '# Pay' },
        [`${ROOT}/flow/discovery/discovery_pay_v1.walkthrough.html`]: { text: '<html><head><title> Pay page </title></head></html>' },
      },
      { listMarkerContents: () => ['[artifact] discovery flow/discovery/discovery_pay_v1.md'] },
    )
    const result = await listThreadArtifacts('t', deps)
    expect(result.artifacts.map((r) => r.kind).sort()).toEqual(['artifact-page', 'discovery'])
    expect(result.artifacts.find((r) => r.kind === 'artifact-page')).toMatchObject({
      path: 'flow/discovery/discovery_pay_v1.walkthrough.html',
      title: 'Pay page',
    })
  })

  it('a discovery without a page yields no artifact-page row', async () => {
    const deps = makeDeps(
      { [`${ROOT}/flow/discovery/discovery_pay_v1.md`]: { text: '# Pay' } },
      { listMarkerContents: () => ['[artifact] discovery flow/discovery/discovery_pay_v1.md'] },
    )
    expect((await listThreadArtifacts('t', deps)).artifacts.map((r) => r.kind)).toEqual(['discovery'])
  })

  it('attached-root rows carry project', async () => {
    const deps = makeDeps(
      { [`${OTHER}/flow/plans/plan_o_v1.md`]: { text: '# Other' } },
      {
        listRoots: () => [
          { rootPath: ROOT, worktreePath: null },
          { rootPath: OTHER, worktreePath: null },
        ],
        listMarkerContents: () => [`[artifact] plan flow/plans/plan_o_v1.md @${OTHER}`],
      },
    )
    expect((await listThreadArtifacts('t', deps)).artifacts).toMatchObject([{ rootId: OTHER, project: 'sibling' }])
  })

  it('titles: first heading, html <title>, file name fallback; ui-draft from layout name, resource by name', async () => {
    const deps = makeDeps(
      {
        [`${ROOT}/flow/plans/a.md`]: { text: 'intro\n## not h1\n# Real heading #\n' },
        [`${ROOT}/flow/plans/b.md`]: { text: 'no heading here' },
        [`${ROOT}/flow/plans/c.md`]: {},
        [`${ROOT}/flow/drafts/checkout`]: { isDirectory: true, mtimeMs: 10 },
        [`${ROOT}/flow/drafts/checkout/layout.json`]: { text: JSON.stringify({ name: 'Checkout flow' }) },
        [`${ROOT}/flow/resources/spec.pdf`]: { text: '%PDF' },
      },
      {
        listDirMtimes: async () => [50, 20],
        listMarkerContents: () => [
          '[artifact] plan flow/plans/a.md',
          '[artifact] plan flow/plans/b.md',
          '[artifact] plan flow/plans/c.md',
          '[artifact] ui-draft flow/drafts/checkout',
          '[artifact] resource flow/resources/spec.pdf',
        ],
      },
    )
    const byPath = Object.fromEntries((await listThreadArtifacts('t', deps)).artifacts.map((r) => [r.path, r]))
    expect(byPath['flow/plans/a.md'].title).toBe('Real heading')
    expect(byPath['flow/plans/b.md'].title).toBe('b.md')
    expect(byPath['flow/plans/c.md'].title).toBe('c.md')
    expect(byPath['flow/drafts/checkout']).toMatchObject({ kind: 'ui-draft', title: 'Checkout flow', mtime: 50 })
    expect(byPath['flow/resources/spec.pdf'].title).toBe('spec.pdf')
  })

  it('ignores paths that escape the root or belong to no root', async () => {
    const deps = makeDeps(
      {},
      {
        listFileWritePaths: () => [
          { toolName: 'Write', paths: ['/elsewhere/flow/plans/x.md', '../flow/plans/x.md'], patchInput: null },
        ],
      },
    )
    expect((await listThreadArtifacts('t', deps)).artifacts).toEqual([])
  })
})
