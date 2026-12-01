// The per-conversation answer about which copy of another project a Docker
// service runs — written only into the test's own temp folder.

import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CODE_CHOICES_FILE, createCodeChoices } from './code-choices'

describe('code choices', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'flow-code-choices-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('nobody answered: null, and nothing written by reading', async () => {
    const choices = createCodeChoices({ dir: join(dir, 'o') })
    await expect(choices.read('t1', '/p/core', '/p/app')).resolves.toBeNull()
    expect(() => statSync(join(dir, 'o'))).toThrow()
  })

  it('keeps each answer per conversation, project and stand-in project, private to this user', async () => {
    const sub = join(dir, 'o')
    const choices = createCodeChoices({ dir: sub })
    // Two answers given at once are both kept.
    await Promise.all([choices.write('t1', '/p/core', '/p/app', 'use'), choices.write('t2', '/p/core', '/p/app', 'skip')])
    await expect(choices.read('t1', '/p/core', '/p/app')).resolves.toBe('use')
    await expect(choices.read('t2', '/p/core', '/p/app')).resolves.toBe('skip')
    await expect(choices.read('t1', '/p/core', '/p/other')).resolves.toBeNull()
    await choices.write('t1', '/p/core', '/p/app', 'skip')
    await expect(choices.read('t1', '/p/core', '/p/app')).resolves.toBe('skip')
    expect(statSync(join(sub, CODE_CHOICES_FILE)).mode & 0o777).toBe(0o600)
  })

  it('an unreadable file is no answer — the question is asked again, never guessed', async () => {
    writeFileSync(join(dir, CODE_CHOICES_FILE), '{ not json')
    const choices = createCodeChoices({ dir })
    await expect(choices.read('t1', '/p/core', '/p/app')).resolves.toBeNull()
    writeFileSync(join(dir, CODE_CHOICES_FILE), JSON.stringify({ ['t1\u0000/p/core\u0000/p/app']: 'maybe' }))
    await expect(choices.read('t1', '/p/core', '/p/app')).resolves.toBeNull()
  })

  it('a write that fails says so, and the next write still goes through', async () => {
    let fail = true
    const choices = createCodeChoices({
      dir,
      fs: {
        readFile: async () => '{}',
        mkdir: async () => undefined,
        writeFile: async () => {
          if (fail) throw new Error('disk full')
        },
      },
    })
    await expect(choices.write('t1', '/p/core', '/p/app', 'use')).rejects.toThrow('disk full')
    fail = false
    await expect(choices.write('t1', '/p/core', '/p/app', 'use')).resolves.toBeUndefined()
  })
})
