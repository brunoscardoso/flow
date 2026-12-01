import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRunPicks, RUN_PICKS_FILE } from './run-picks'

describe('run picks — the steps Run all leaves out', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'flow-run-picks-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('leaves nothing out before anyone unticks a step', async () => {
    expect([...(await createRunPicks({ dir }).read())]).toEqual([])
  })

  it('keeps an untick, across a new store, and a tick puts the step back', async () => {
    await createRunPicks({ dir }).write('/work/a::docker:web', false)
    await createRunPicks({ dir }).write('/work/a::dev', false)
    expect([...(await createRunPicks({ dir }).read())].sort()).toEqual(['/work/a::dev', '/work/a::docker:web'])
    await createRunPicks({ dir }).write('/work/a::dev', true)
    expect([...(await createRunPicks({ dir }).read())]).toEqual(['/work/a::docker:web'])
    expect(statSync(join(dir, RUN_PICKS_FILE)).mode & 0o777).toBe(0o600)
  })

  it('keeps both of two quick unticks', async () => {
    const picks = createRunPicks({ dir })
    await Promise.all([picks.write('/work/a::one', false), picks.write('/work/a::two', false)])
    expect(JSON.parse(readFileSync(join(dir, RUN_PICKS_FILE), 'utf8'))).toEqual({ leftOut: ['/work/a::one', '/work/a::two'] })
  })

  it('reads an unreadable file as nothing left out, never a throw', async () => {
    writeFileSync(join(dir, RUN_PICKS_FILE), '{ not json')
    expect([...(await createRunPicks({ dir }).read())]).toEqual([])
    writeFileSync(join(dir, RUN_PICKS_FILE), JSON.stringify({ leftOut: ['/work/a::ok', 3, ''] }))
    expect([...(await createRunPicks({ dir }).read())]).toEqual(['/work/a::ok'])
  })
})
