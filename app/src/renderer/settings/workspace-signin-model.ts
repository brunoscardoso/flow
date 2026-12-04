/**
 * The Sign in dialog's words and order (Workspace sign-in mockup, 2026-12-02).
 *
 * Pure: the dialog in `workspace-dialogs-view.ts` draws exactly this. No
 * commands, paths or setting names (forbidden-pattern #12).
 */
import type { WorkspaceSignInHost, WorkspaceSignInOptions } from '../../shared/workspaces-contract'

export const SIGN_IN_LABEL = 'Sign in…'
export const SIGN_IN_OPEN_BROWSER = 'Open browser'
export const SIGN_IN_SAVE = 'Save and sync'
export const SIGN_IN_SAVING = 'Checking the token…'
export const SIGN_IN_TOKEN_LABEL = 'Token'
export const SIGN_IN_OR = 'or'
export const SIGN_IN_WAITING = "Finish signing in in your browser. This window updates when you're done."
export const SIGN_IN_HOW_TO_TOKEN = 'How to create a token'
export const SIGN_IN_GET_AZURE_CLI = 'Get the Azure CLI'
export const SIGN_IN_GET_AZURE_CLI_URL = 'https://learn.microsoft.com/cli/azure/install-azure-cli-macos'

const TOKEN_HELP_URL: Record<WorkspaceSignInHost | 'other', string> = {
  azure: 'https://learn.microsoft.com/azure/devops/organizations/accounts/use-personal-access-tokens-to-authenticate',
  github: 'https://docs.github.com/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens',
  other: '',
}

function hostName(host: WorkspaceSignInHost | null): string | null {
  return host === 'azure' ? 'Azure DevOps' : host === 'github' ? 'GitHub' : null
}

export interface SignInChoiceView {
  kind: 'browser' | 'token'
  title: string
  description: string
  /** browser only: it can't be used here, and why (shown with `linkText`). */
  unavailable: boolean
  linkText: string | null
  linkUrl: string | null
  /** The choice's button is the dialog's main action. */
  primary: boolean
}

export interface SignInDialogView {
  title: string
  body: string
  /** In the order drawn, an "or" between them. */
  choices: SignInChoiceView[]
}

export function signInDialogView(options: WorkspaceSignInOptions, workspaceName: string): SignInDialogView {
  const named = hostName(options.host)
  const keychainFor = options.host === 'azure' ? 'dev.azure.com' : options.host === 'github' ? 'github.com' : null
  const token: SignInChoiceView = {
    kind: 'token',
    title: 'Use a personal access token',
    description:
      options.host === 'azure'
        ? `Create one in Azure DevOps with Code read and write access. Flow keeps it in your macOS keychain for ${keychainFor}.`
        : options.host === 'github'
          ? `Create one on GitHub that can read and write the repository. Flow keeps it in your macOS keychain for ${keychainFor}.`
          : 'Create one where the repository is hosted, with read and write access. Flow keeps it in your macOS keychain.',
    unavailable: false,
    linkText: options.host === null ? null : SIGN_IN_HOW_TO_TOKEN,
    linkUrl: options.host === null ? null : TOKEN_HELP_URL[options.host],
    primary: options.browser !== 'available',
  }
  const browser: SignInChoiceView = {
    kind: 'browser',
    title: 'Sign in with your browser',
    description:
      options.browser === 'available'
        ? 'Uses your work account through the Azure CLI. Flow uses it again each time it syncs.'
        : "Needs the Azure CLI, which isn't on this computer. Install it, then come back here.",
    unavailable: options.browser !== 'available',
    linkText: options.browser === 'available' ? null : SIGN_IN_GET_AZURE_CLI,
    linkUrl: options.browser === 'available' ? null : SIGN_IN_GET_AZURE_CLI_URL,
    primary: options.browser === 'available',
  }
  const choices =
    options.browser === 'available' ? [browser, token] : options.browser === 'tool-missing' ? [token, browser] : [token]
  return {
    title: named === null ? 'Sign in to the shared repository' : `Sign in to ${named}`,
    body: `Flow needs to sign in to sync ${workspaceName}'s shared repository from this computer.`,
    choices,
  }
}
