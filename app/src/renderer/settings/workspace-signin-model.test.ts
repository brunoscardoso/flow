/**
 * The Sign in dialog's order and the sync line that offers it — pure, as the
 * mockup drew them (Workspace sign-in, 2026-12-02).
 */
import type { WorkspaceSyncStatus } from '../../shared/workspaces-contract'
import { syncLine } from './workspace-settings-model'
import { SIGN_IN_GET_AZURE_CLI, signInDialogView } from './workspace-signin-model'

const NOW = Date.parse('2026-12-03T12:00:00.000Z')
const status = (partial: Partial<WorkspaceSyncStatus>): WorkspaceSyncStatus => ({ state: 'idle', lastSyncedAt: null, detail: null, asks: [], reviews: [], ...partial })

describe('the sync line', () => {
  it('a missing sign-in is amber and offers Sign in…; a refusal stays red and offers none', () => {
    const signedOut = syncLine(status({ state: 'no-access', cause: 'not-signed-in', detail: "Flow isn't signed in to Azure DevOps on this computer." }), NOW)
    expect(signedOut).toMatchObject({ tone: 'warning', signIn: true, canSyncNow: true, text: "Flow isn't signed in to Azure DevOps on this computer." })
    const refused = syncLine(status({ state: 'no-access', cause: 'access', detail: 'no' }), NOW)
    expect(refused.tone).toBe('error')
    expect(refused.signIn).toBeUndefined()
  })
})

describe('the Sign in dialog', () => {
  it('puts the browser first when the Azure CLI is here — nothing to paste', () => {
    const view = signInDialogView({ host: 'azure', browser: 'available' }, 'Northwind')
    expect(view.title).toBe('Sign in to Azure DevOps')
    expect(view.body).toBe("Flow needs to sign in to sync Northwind's shared repository from this computer.")
    expect(view.choices.map((choice) => [choice.kind, choice.primary, choice.unavailable])).toEqual([
      ['browser', true, false],
      ['token', false, false],
    ])
  })

  it('without the Azure CLI, the token leads and the browser stays visible with its reason and where to get it', () => {
    const view = signInDialogView({ host: 'azure', browser: 'tool-missing' }, 'Northwind')
    expect(view.choices.map((choice) => [choice.kind, choice.primary, choice.unavailable])).toEqual([
      ['token', true, false],
      ['browser', false, true],
    ])
    expect(view.choices[1].linkText).toBe(SIGN_IN_GET_AZURE_CLI)
    expect(view.choices[1].linkUrl).toMatch(/^https:\/\//)
  })

  it('GitHub and other hosts get the token only, named for their host', () => {
    const github = signInDialogView({ host: 'github', browser: 'not-offered' }, 'Northwind')
    expect(github.title).toBe('Sign in to GitHub')
    expect(github.choices.map((choice) => choice.kind)).toEqual(['token'])
    expect(github.choices[0].description).toContain('github.com')
    const other = signInDialogView({ host: null, browser: 'not-offered' }, 'Northwind')
    expect(other.title).toBe('Sign in to the shared repository')
    expect(other.choices[0].linkText).toBeNull()
  })
})
