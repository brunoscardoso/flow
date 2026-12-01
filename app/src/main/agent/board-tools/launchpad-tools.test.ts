// launchpad_set_script — the pure handler against a fake delivery (no renderer).

import { LAUNCHPAD_SCRIPT_MAX_BYTES, launchpadToolHandlers, type LaunchpadToolDeps } from './flow-tools'

function fakes(threadId: string | null = 't1') {
  const delivered: Array<{ threadId: string; action: string; script: string }> = []
  const deps: LaunchpadToolDeps = { threadId, deliver: (proposal) => delivered.push(proposal) }
  return { deps, delivered }
}

const textOf = (r: { content: Array<{ text: string }> }): string => r.content[0]?.text ?? ''

describe('launchpad_set_script', () => {
  it('delivers the script for its own conversation and answers in one sentence', async () => {
    const { deps, delivered } = fakes('t1')
    const res = await launchpadToolHandlers(deps).setScript({ action: ' reset-database ', script: 'set -e\nmake reset\n' })
    expect(res.isError).toBeUndefined()
    expect(delivered).toEqual([{ threadId: 't1', action: 'reset-database', script: 'set -e\nmake reset\n' }])
    expect(textOf(res)).toBe('The script is in the Launchpad editor for reset-database. The person reviews and saves it.')
  })

  it('refuses an empty action name and delivers nothing', async () => {
    const { deps, delivered } = fakes()
    const res = await launchpadToolHandlers(deps).setScript({ action: '  ', script: 'echo hi' })
    expect(res.isError).toBe(true)
    expect(delivered).toEqual([])
  })

  it('refuses an empty script and delivers nothing', async () => {
    const { deps, delivered } = fakes()
    const res = await launchpadToolHandlers(deps).setScript({ action: 'seed', script: ' \n ' })
    expect(res.isError).toBe(true)
    expect(textOf(res)).toContain('empty')
    expect(delivered).toEqual([])
  })

  it('refuses a script over the size cap and delivers nothing', async () => {
    const { deps, delivered } = fakes()
    const res = await launchpadToolHandlers(deps).setScript({ action: 'seed', script: 'x'.repeat(LAUNCHPAD_SCRIPT_MAX_BYTES + 1) })
    expect(res.isError).toBe(true)
    expect(textOf(res)).toContain('too long')
    expect(delivered).toEqual([])
  })

  it('accepts a script exactly at the cap', async () => {
    const { deps, delivered } = fakes()
    await launchpadToolHandlers(deps).setScript({ action: 'seed', script: 'x'.repeat(LAUNCHPAD_SCRIPT_MAX_BYTES) })
    expect(delivered).toHaveLength(1)
  })

  it('answers with a sentence and delivers nothing when the conversation is unknown', async () => {
    const { deps, delivered } = fakes(null)
    const res = await launchpadToolHandlers(deps).setScript({ action: 'seed', script: 'echo hi' })
    expect(res.isError).toBe(true)
    expect(textOf(res)).toContain('no conversation')
    expect(delivered).toEqual([])
  })

  it('turns a failing delivery into a sentence, never a throw', async () => {
    const deps: LaunchpadToolDeps = {
      threadId: 't1',
      deliver: () => {
        throw new Error('window gone')
      },
    }
    const res = await launchpadToolHandlers(deps).setScript({ action: 'seed', script: 'echo hi' })
    expect(res.isError).toBe(true)
    expect(textOf(res)).toContain('window gone')
  })
})

describe('docker_dev_setup_draft', () => {
  function devFakes(threadId: string | null = 't1', wired = true) {
    const delivered: Array<{ threadId: string; project: string; text: string }> = []
    const deps: LaunchpadToolDeps = {
      threadId,
      deliver: () => undefined,
      ...(wired ? { deliverDevSetup: (proposal: { threadId: string; project: string; text: string }) => delivered.push(proposal) } : {}),
    }
    return { deps, delivered }
  }

  it('delivers the draft for its own conversation and says the person saves it', async () => {
    const { deps, delivered } = devFakes()
    const res = await launchpadToolHandlers(deps).setDevSetup({ project: ' shop ', setup: 'services:\n  web:\n    command: npm run dev\n' })
    expect(res.isError).toBeUndefined()
    expect(delivered).toEqual([{ threadId: 't1', project: 'shop', text: 'services:\n  web:\n    command: npm run dev\n' }])
    expect(textOf(res)).toContain('The person checks and saves it.')
  })

  it('refuses a volume of its own, an empty draft, and a session with no conversation — delivering nothing', async () => {
    const { deps, delivered } = devFakes()
    expect((await launchpadToolHandlers(deps).setDevSetup({ project: 'shop', setup: 'services: {}\nvolumes:\n  x: {}\n' })).isError).toBe(true)
    expect((await launchpadToolHandlers(deps).setDevSetup({ project: 'shop', setup: '  ' })).isError).toBe(true)
    expect((await launchpadToolHandlers(deps).setDevSetup({ project: '', setup: 'services: {}' })).isError).toBe(true)
    const orphan = devFakes(null)
    expect((await launchpadToolHandlers(orphan.deps).setDevSetup({ project: 'shop', setup: 'services: {}' })).isError).toBe(true)
    const unwired = devFakes('t1', false)
    expect((await launchpadToolHandlers(unwired.deps).setDevSetup({ project: 'shop', setup: 'services: {}' })).isError).toBe(true)
    expect([...delivered, ...orphan.delivered]).toEqual([])
  })
})
