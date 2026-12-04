/**
 * SIGNING A WORKSPACE'S GIT IN — a pasted token, or the browser through `az`.
 *
 * Every command is faked as a table keyed by command + argv that THROWS on
 * anything absent (allowed-pattern #24): each test asserts the exact questions
 * asked, and nothing here reaches real git, az or the keychain.
 */

import type { WorkspaceSyncStatus } from '../../shared/workspaces-contract'
import {
  WORKSPACE_SIGNIN_SENTENCES as S,
  cleanToken,
  createWorkspaceSignIn,
  credentialInput,
  signInTargetOf,
  type SignInRun,
  type SignInRunner,
} from './workspace-signin'

const AZURE = 'https://dev.azure.com/example-org/Example/_git/team-knowledge'
const TOKEN = 'abcdefghijklmnopqrstuvwxyz0123456789'
const LS_REMOTE = `git ls-remote --heads -- ${AZURE}`
const APPROVE = 'git credential approve'
const AZ_VERSION = 'az version --output none'
const AZ_LOGIN = 'az login --allow-no-subscriptions --only-show-errors --output none'

const SYNCED: WorkspaceSyncStatus = { state: 'synced', lastSyncedAt: '2026-12-03T12:00:00.000Z', detail: null, asks: [], reviews: [] }
const STILL_SIGNED_OUT: WorkspaceSyncStatus = { state: 'no-access', cause: 'not-signed-in', lastSyncedAt: null, detail: 'x', asks: [], reviews: [] }

const OK: SignInRun = { ok: true, stdout: '', stderr: '' }
const NO_USERNAME: SignInRun = { ok: false, stdout: '', stderr: "fatal: could not read Username for 'https://dev.azure.com': terminal prompts disabled" }

interface Call {
  line: string
  env?: Record<string, string>
  input?: string
}

function harness(answers: Record<string, SignInRun[]>, options: { remote?: string | null; status?: WorkspaceSyncStatus } = {}) {
  const calls: Call[] = []
  const synced: string[] = []
  const queues = new Map(Object.entries(answers).map(([key, runs]) => [key, [...runs]]))
  const run: SignInRunner = async (command, args, opts) => {
    const line = [command, ...args].join(' ')
    calls.push({ line, ...(opts.env === undefined ? {} : { env: opts.env }), ...(opts.input === undefined ? {} : { input: opts.input }) })
    const queue = queues.get(line)
    const next = queue?.shift()
    if (next === undefined) throw new Error(`unexpected command: ${line}`)
    return next
  }
  const signIn = createWorkspaceSignIn({
    workspaces: async () => [{ slug: 'acme', remote: options.remote === undefined ? AZURE : options.remote }],
    run,
    sync: {
      syncNow: async (slug) => {
        synced.push(slug)
        return options.status ?? SYNCED
      },
    },
  })
  return { signIn, calls, synced }
}

describe('reading a remote address', () => {
  it('knows the host, the store key and the user name git looks the password up under', () => {
    expect(signInTargetOf(AZURE)).toEqual({ url: AZURE, host: 'azure', credentialHost: 'dev.azure.com', username: 'flow', origin: 'https://dev.azure.com/' })
    expect(signInTargetOf('https://example-org@dev.azure.com/example-org/P/_git/r')).toMatchObject({ username: 'example-org', credentialHost: 'dev.azure.com' })
    expect(signInTargetOf('https://github.com/example/k.git')).toMatchObject({ host: 'github', username: 'x-access-token' })
    expect(signInTargetOf('https://git.example.com:8443/team/k.git')).toMatchObject({ host: null, credentialHost: 'git.example.com:8443' })
    expect(signInTargetOf('git@github.com:example/k.git')).toBe('ssh')
    expect(signInTargetOf('ssh://git@example.com/k.git')).toBe('ssh')
    expect(signInTargetOf('http://example.com/k.git')).toBeNull()
  })

  it('cleans a pasted token and refuses what cannot be one', () => {
    expect(cleanToken(`  ${TOKEN}\n`)).toBe(TOKEN)
    expect(cleanToken('')).toBeNull()
    expect(cleanToken('short')).toBeNull()
  })
})

describe('signing in with a token', () => {
  it('tests the token alone, keeps it in git\'s own store, checks it the way sync runs, then syncs', async () => {
    const h = harness({ [LS_REMOTE]: [OK, OK], [APPROVE]: [OK] })
    const answer = await h.signIn.withToken('acme', ` ${TOKEN}\n`)
    expect(answer).toEqual({ ok: true, status: SYNCED })
    expect(h.calls.map((call) => call.line)).toEqual([LS_REMOTE, APPROVE, LS_REMOTE])
    // 1. No saved password can answer for the token, and nothing prompts.
    const basic = Buffer.from(`flow:${TOKEN}`).toString('base64')
    expect(h.calls[0].env).toEqual({
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'credential.helper',
      GIT_CONFIG_VALUE_0: '',
      GIT_CONFIG_KEY_1: 'http.https://dev.azure.com/.extraHeader',
      GIT_CONFIG_VALUE_1: `Authorization: Basic ${basic}`,
    })
    // 2. The token reaches the store on stdin, never on a command line.
    expect(h.calls[1].input).toBe(`protocol=https\nhost=dev.azure.com\nusername=flow\npassword=${TOKEN}\n\n`)
    expect(h.calls.some((call) => call.line.includes(TOKEN))).toBe(false)
    // 3. The check uses the store only.
    expect(h.calls[2].env).toEqual({ GIT_TERMINAL_PROMPT: '0' })
    expect(h.synced).toEqual(['acme'])
  })

  it('saves nothing when the repository refuses the token', async () => {
    const h = harness({ [LS_REMOTE]: [{ ok: false, stdout: '', stderr: 'fatal: Authentication failed for repository' }] })
    expect(await h.signIn.withToken('acme', TOKEN)).toEqual({ ok: false, detail: S.tokenRejected('azure') })
    expect(h.calls.map((call) => call.line)).toEqual([LS_REMOTE])
    expect(h.synced).toEqual([])
  })

  it('saves nothing when the repository could not be reached to check it', async () => {
    const h = harness({ [LS_REMOTE]: [{ ok: false, stdout: '', stderr: 'fatal: unable to access: Could not resolve host: dev.azure.com' }] })
    expect(await h.signIn.withToken('acme', TOKEN)).toEqual({ ok: false, detail: S.unreachable })
    expect(h.calls.map((call) => call.line)).toEqual([LS_REMOTE])
  })

  it('says so when git has nowhere to keep a token that works', async () => {
    const h = harness({ [LS_REMOTE]: [OK, NO_USERNAME], [APPROVE]: [OK] })
    expect(await h.signIn.withToken('acme', TOKEN)).toEqual({ ok: false, detail: S.notStored })
    expect(h.synced).toEqual([])
  })

  it('keeps the token under the user name written in the address', () => {
    const target = signInTargetOf('https://example-org@dev.azure.com/example-org/P/_git/r')
    if (target === null || target === 'ssh') throw new Error('expected a target')
    expect(credentialInput(target, TOKEN)).toBe(`protocol=https\nhost=dev.azure.com\nusername=example-org\npassword=${TOKEN}\n\n`)
  })

  it('asks nothing for a Workspace with no shared repository, one reached by SSH, or an empty token', async () => {
    expect(await harness({}, { remote: null }).signIn.withToken('acme', TOKEN)).toEqual({ ok: false, detail: S.noRemote })
    expect(await harness({}, { remote: 'git@github.com:example/k.git' }).signIn.withToken('acme', TOKEN)).toEqual({ ok: false, detail: S.sshRemote })
    expect(await harness({}).signIn.withToken('acme', '   ')).toEqual({ ok: false, detail: S.emptyToken })
    expect(await harness({}).signIn.withToken('elsewhere', TOKEN)).toEqual({ ok: false, detail: S.unknownWorkspace })
  })
})

describe('signing in with the browser', () => {
  it('offers the browser only for Azure DevOps, and says when the Azure CLI is missing', async () => {
    expect(await harness({ [AZ_VERSION]: [OK] }).signIn.options('acme')).toEqual({ host: 'azure', browser: 'available' })
    expect(await harness({ [AZ_VERSION]: [{ ok: false, stdout: '', stderr: '', missing: true }] }).signIn.options('acme')).toEqual({
      host: 'azure',
      browser: 'tool-missing',
    })
    expect(await harness({}, { remote: 'https://github.com/example/k.git' }).signIn.options('acme')).toEqual({ host: 'github', browser: 'not-offered' })
  })

  it('runs az login, then syncs — the CLI asks az for a token from then on', async () => {
    const h = harness({ [AZ_LOGIN]: [OK] })
    expect(await h.signIn.withBrowser('acme')).toEqual({ ok: true, status: SYNCED })
    expect(h.calls.map((call) => call.line)).toEqual([AZ_LOGIN])
    expect(h.synced).toEqual(['acme'])
  })

  it('says so when the account is signed in but Azure DevOps still refuses it', async () => {
    const h = harness({ [AZ_LOGIN]: [OK] }, { status: STILL_SIGNED_OUT })
    expect(await h.signIn.withBrowser('acme')).toEqual({ ok: false, detail: S.browserNotAccepted })
  })

  it('reports a cancel, a timeout and a failure each in its own words, and syncs none of them', async () => {
    const cancelled = harness({ [AZ_LOGIN]: [{ ok: false, stdout: '', stderr: '', cancelled: true }] })
    expect(await cancelled.signIn.withBrowser('acme')).toEqual({ ok: false, detail: S.cancelled, cancelled: true })
    const timedOut = harness({ [AZ_LOGIN]: [{ ok: false, stdout: '', stderr: '', timedOut: true }] })
    expect(await timedOut.signIn.withBrowser('acme')).toEqual({ ok: false, detail: S.browserTimedOut })
    const failed = harness({ [AZ_LOGIN]: [{ ok: false, stdout: '', stderr: 'ERROR: something' }] })
    expect(await failed.signIn.withBrowser('acme')).toEqual({ ok: false, detail: S.browserFailed })
    expect([...cancelled.synced, ...timedOut.synced, ...failed.synced]).toEqual([])
  })

  it('never runs az for a host that is not Azure DevOps', async () => {
    const h = harness({}, { remote: 'https://github.com/example/k.git' })
    expect(await h.signIn.withBrowser('acme')).toEqual({ ok: false, detail: S.browserNotOffered })
    expect(h.calls).toEqual([])
  })
})
