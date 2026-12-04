/**
 * Signing a Workspace's git in, from the app (user report 2026-12-02).
 *
 * Workspace sync runs git with terminal prompts off. When git has no password
 * for the shared repository's host, and the host's own tool (`az`, `gh`) can't
 * sign it in either, the CLI reports `not-signed-in` and the settings offer
 * "Sign in…". This module is what that dialog drives:
 *
 *   · a TOKEN: tested on its own first (no saved passwords, no prompts), then
 *     handed to git's own credential store — the macOS keychain, the same place
 *     `git` puts a password typed in a terminal — then checked the way sync
 *     runs git, then one sync;
 *   · the BROWSER (Azure DevOps only): `az login`, after which the CLI's
 *     sign-in fallback gets a token from `az` on every sync.
 *
 * The token travels only in a child's environment (the test) and stdin (the
 * store). It is never on a command line, never logged, never kept by Flow.
 */

import { spawn as nodeSpawn } from 'node:child_process'
import type { WorkspaceSignInHost, WorkspaceSignInOptions, WorkspaceSignInResult, WorkspaceSyncStatus } from '../../shared/workspaces-contract'

/** Sentences this module adds (they reach the UI — no commands, paths or setting names). */
export const WORKSPACE_SIGNIN_SENTENCES = {
  unknownWorkspace: "That Workspace isn't on this computer.",
  noRemote: 'This Workspace has no shared repository to sign in to.',
  sshRemote: "This Workspace's shared repository is reached with an SSH key, so there is nothing for Flow to sign in to.",
  emptyToken: 'Paste a token first.',
  tokenRejected: (host: WorkspaceSignInHost | null): string =>
    host === 'github'
      ? "That token didn't work for this repository. Check that it can read and write the repository."
      : "That token didn't work for this repository. Check that it has Code read and write access and belongs to the right organization.",
  unreachable: "Flow couldn't reach the repository to check the token. Check your connection and try again.",
  notStored: "The token works, but this computer has no place set up to keep it for Git, so Flow can't use it to sync.",
  gitMissing: "This computer doesn't have Git, so Flow can't sign it in.",
  browserNotOffered: 'Signing in with the browser works only for Azure DevOps.',
  browserToolMissing: "Signing in with the browser needs the Azure CLI, which isn't on this computer.",
  browserFailed: "The browser sign-in didn't finish. Try again, or use a token.",
  browserTimedOut: "The browser sign-in took too long, so Flow stopped waiting. Try again, or use a token.",
  browserNotAccepted: "You're signed in to Azure, but Azure DevOps didn't accept that account for this repository. Try another account, or use a token.",
  cancelled: 'Sign-in cancelled.',
} as const

/** How long a token test, a store and a check may each take. */
export const SIGNIN_GIT_TIMEOUT_MS = 60_000
/** How long the browser sign-in may wait for the person. */
export const SIGNIN_BROWSER_TIMEOUT_MS = 10 * 60_000
/** How long finding the Azure CLI may take. */
export const SIGNIN_PROBE_TIMEOUT_MS = 20_000

const NOT_SIGNED_IN = /could not read (?:username|password)|terminal prompts disabled|authentication failed|returned error: 40[13]|\b40[13]\b/i

export interface SignInRun {
  ok: boolean
  stdout: string
  stderr: string
  /** The command isn't installed. */
  missing?: boolean
  timedOut?: boolean
  cancelled?: boolean
}

/** Runs one command. `input` is written to its stdin; `signal` stops it. */
export type SignInRunner = (
  command: 'git' | 'az',
  args: readonly string[],
  options: { env?: Record<string, string>; input?: string; timeoutMs: number; signal?: AbortSignal },
) => Promise<SignInRun>

export interface WorkspaceSignInDeps {
  /** REQUIRED: where each Workspace's shared repository is. */
  workspaces: () => Promise<ReadonlyArray<{ slug: string; remote: string | null }>>
  /** REQUIRED (pattern #15): the commands, injected — tests never reach real git, az or the keychain. */
  run: SignInRunner
  /** REQUIRED: the sync that follows a sign-in; its status is the answer. */
  sync: { syncNow(slug: string): Promise<WorkspaceSyncStatus> }
  log?: (message: string, detail?: Record<string, unknown>) => void
}

export interface WorkspaceSignIn {
  options(slug: string): Promise<WorkspaceSignInOptions>
  withToken(slug: string, token: string): Promise<WorkspaceSignInResult>
  withBrowser(slug: string): Promise<WorkspaceSignInResult>
  cancel(slug: string): void
}

/** What a remote address says about signing in to it. */
export interface SignInTarget {
  url: string
  host: WorkspaceSignInHost | null
  /** `host[:port]` as git's credential store keys it. */
  credentialHost: string
  /** The user name in the address (git looks the password up under it), else a stand-in. */
  username: string
  /** The origin `http.<origin>.extraHeader` is scoped to. */
  origin: string
}

export function signInTargetOf(remote: string): SignInTarget | 'ssh' | null {
  if (/^(?:ssh:\/\/|git@|[^/:@\s]+@[^/:\s]+:)/i.test(remote)) return 'ssh'
  let parsed: URL
  try {
    parsed = new URL(remote)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:') return null
  const hostname = parsed.hostname.toLowerCase()
  const host: WorkspaceSignInHost | null =
    hostname === 'dev.azure.com' || hostname.endsWith('.visualstudio.com') ? 'azure' : hostname === 'github.com' ? 'github' : null
  const named = decodeURIComponent(parsed.username)
  return {
    url: remote,
    host,
    credentialHost: parsed.host.toLowerCase(),
    username: named !== '' ? named : host === 'github' ? 'x-access-token' : 'flow',
    origin: `https://${parsed.host.toLowerCase()}/`,
  }
}

/** A token as pasted: surrounding space and line breaks removed; null when it can't be one. */
export function cleanToken(raw: string): string | null {
  const token = raw.replace(/\s+/g, '')
  return /^[\x21-\x7e]{8,}$/.test(token) ? token : null
}

/** git's credential protocol, one value per line; a value holding a line break is refused by the caller. */
export function credentialInput(target: SignInTarget, token: string): string {
  return `protocol=https\nhost=${target.credentialHost}\nusername=${target.username}\npassword=${token}\n\n`
}

export function createWorkspaceSignIn(deps: WorkspaceSignInDeps): WorkspaceSignIn {
  const log = deps.log ?? ((): void => undefined)
  const waiting = new Map<string, AbortController>()

  async function targetFor(slug: string): Promise<SignInTarget | { refused: string }> {
    const workspace = (await deps.workspaces()).find((candidate) => candidate.slug === slug)
    if (workspace === undefined) return { refused: WORKSPACE_SIGNIN_SENTENCES.unknownWorkspace }
    if (workspace.remote === null) return { refused: WORKSPACE_SIGNIN_SENTENCES.noRemote }
    const target = signInTargetOf(workspace.remote)
    if (target === 'ssh') return { refused: WORKSPACE_SIGNIN_SENTENCES.sshRemote }
    if (target === null) return { refused: WORKSPACE_SIGNIN_SENTENCES.noRemote }
    return target
  }

  async function azInstalled(): Promise<boolean> {
    const probe = await deps.run('az', ['version', '--output', 'none'], { timeoutMs: SIGNIN_PROBE_TIMEOUT_MS })
    return probe.missing !== true
  }

  return {
    async options(slug) {
      const target = await targetFor(slug)
      if ('refused' in target) return { host: null, browser: 'not-offered' }
      if (target.host !== 'azure') return { host: target.host, browser: 'not-offered' }
      return { host: 'azure', browser: (await azInstalled()) ? 'available' : 'tool-missing' }
    },

    async withToken(slug, raw) {
      const target = await targetFor(slug)
      if ('refused' in target) return { ok: false, detail: target.refused }
      const token = cleanToken(raw)
      if (token === null) return { ok: false, detail: WORKSPACE_SIGNIN_SENTENCES.emptyToken }

      // 1. The token on its own: no saved password can answer for it, nothing prompts.
      const basic = Buffer.from(`${target.username}:${token}`).toString('base64')
      const tested = await deps.run('git', ['ls-remote', '--heads', '--', target.url], {
        env: {
          GIT_TERMINAL_PROMPT: '0',
          GIT_CONFIG_COUNT: '2',
          GIT_CONFIG_KEY_0: 'credential.helper',
          GIT_CONFIG_VALUE_0: '',
          GIT_CONFIG_KEY_1: `http.${target.origin}.extraHeader`,
          GIT_CONFIG_VALUE_1: `Authorization: Basic ${basic}`,
        },
        timeoutMs: SIGNIN_GIT_TIMEOUT_MS,
      })
      if (!tested.ok) {
        if (tested.missing === true) return { ok: false, detail: WORKSPACE_SIGNIN_SENTENCES.gitMissing }
        if (NOT_SIGNED_IN.test(tested.stderr)) return { ok: false, detail: WORKSPACE_SIGNIN_SENTENCES.tokenRejected(target.host) }
        return { ok: false, detail: WORKSPACE_SIGNIN_SENTENCES.unreachable }
      }

      // 2. Kept where git keeps a typed password — the same store sync reads.
      const stored = await deps.run('git', ['credential', 'approve'], {
        input: credentialInput(target, token),
        timeoutMs: SIGNIN_GIT_TIMEOUT_MS,
      })
      if (!stored.ok) {
        log('storing a Workspace token failed', { slug })
        return { ok: false, detail: WORKSPACE_SIGNIN_SENTENCES.notStored }
      }

      // 3. Checked the way sync runs git: its own store, prompts off.
      const checked = await deps.run('git', ['ls-remote', '--heads', '--', target.url], {
        env: { GIT_TERMINAL_PROMPT: '0' },
        timeoutMs: SIGNIN_GIT_TIMEOUT_MS,
      })
      if (!checked.ok) {
        if (!NOT_SIGNED_IN.test(checked.stderr)) return { ok: false, detail: WORKSPACE_SIGNIN_SENTENCES.unreachable }
        return { ok: false, detail: WORKSPACE_SIGNIN_SENTENCES.notStored }
      }
      return { ok: true, status: await deps.sync.syncNow(slug) }
    },

    async withBrowser(slug) {
      const target = await targetFor(slug)
      if ('refused' in target) return { ok: false, detail: target.refused }
      if (target.host !== 'azure') return { ok: false, detail: WORKSPACE_SIGNIN_SENTENCES.browserNotOffered }
      waiting.get(slug)?.abort()
      const controller = new AbortController()
      waiting.set(slug, controller)
      try {
        const login = await deps.run('az', ['login', '--allow-no-subscriptions', '--only-show-errors', '--output', 'none'], {
          timeoutMs: SIGNIN_BROWSER_TIMEOUT_MS,
          signal: controller.signal,
        })
        if (login.cancelled === true || controller.signal.aborted) return { ok: false, detail: WORKSPACE_SIGNIN_SENTENCES.cancelled, cancelled: true }
        if (login.missing === true) return { ok: false, detail: WORKSPACE_SIGNIN_SENTENCES.browserToolMissing }
        if (login.timedOut === true) return { ok: false, detail: WORKSPACE_SIGNIN_SENTENCES.browserTimedOut }
        if (!login.ok) return { ok: false, detail: WORKSPACE_SIGNIN_SENTENCES.browserFailed }
      } finally {
        if (waiting.get(slug) === controller) waiting.delete(slug)
      }
      // The CLI's fallback asks az for a token on this sync and every later one.
      const status = await deps.sync.syncNow(slug)
      if (status.cause === 'not-signed-in') return { ok: false, detail: WORKSPACE_SIGNIN_SENTENCES.browserNotAccepted }
      return { ok: true, status }
    },

    cancel(slug) {
      waiting.get(slug)?.abort()
      waiting.delete(slug)
    },
  }
}

/** Stops the runner's children from asking anything on a terminal there isn't one for. */
const QUIET_ENV: Record<string, string> = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', AZURE_CORE_NO_COLOR: '1' }

/**
 * The real runner: the person's own PATH (Homebrew git, az), stdin for the
 * credential protocol, a hard timeout, and a stop on cancel. `env` resolves
 * the base environment once per call.
 */
export function createSignInRunner(env: () => Promise<NodeJS.ProcessEnv>): SignInRunner {
  return async (command, args, options) => {
    const childEnv = { ...(await env()), ...QUIET_ENV, ...(options.env ?? {}) }
    return new Promise<SignInRun>((resolve) => {
      let stdout = ''
      let stderr = ''
      let timedOut = false
      let cancelled = false
      let settled = false
      const child = nodeSpawn(command, [...args], { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] })
      const finish = (run: SignInRun): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        resolve(run)
      }
      const timer = setTimeout(() => {
        timedOut = true
        child.kill('SIGTERM')
      }, options.timeoutMs)
      const onAbort = (): void => {
        cancelled = true
        child.kill('SIGTERM')
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })
      child.stdout.on('data', (chunk: Buffer) => {
        if (stdout.length < 256 * 1024) stdout += chunk.toString('utf8')
      })
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < 256 * 1024) stderr += chunk.toString('utf8')
      })
      child.on('error', (error: NodeJS.ErrnoException) => {
        finish({ ok: false, stdout, stderr, ...(error.code === 'ENOENT' ? { missing: true } : {}) })
      })
      child.on('close', (code) => {
        finish({ ok: code === 0 && !timedOut && !cancelled, stdout, stderr, ...(timedOut ? { timedOut } : {}), ...(cancelled ? { cancelled } : {}) })
      })
      child.stdin.on('error', () => undefined)
      child.stdin.end(options.input ?? '')
    })
  }
}
