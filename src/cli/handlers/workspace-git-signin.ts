/**
 * Workspace git's second chance at signing in.
 *
 * Workspace sync runs plain git with terminal prompts off, so an https remote
 * works only when a credential helper already holds a password for its host.
 * Many people never stored one: they reach Azure DevOps through their IDE, SSH
 * or `az`, and GitHub through `gh`. Their sync failed with
 * "could not read Username … terminal prompts disabled", which Flow reported
 * as missing access although they had it (user report 2026-12-02).
 *
 * When a network call fails because git had nobody to ask, this module asks
 * the host's own command-line tool for a short-lived token and runs the call
 * once more with it, as an `http.<origin>.extraHeader` scoped to that host.
 * The token travels in the child's environment (`GIT_CONFIG_*`), never on the
 * command line, and is never logged. The person's own credentials always go
 * first; a remote that REFUSED (403) is not retried, because a token cannot
 * turn a refusal into access.
 */

import { execFileSync } from 'node:child_process';
import { QUIET_CHILD_STDIO } from '../utils/child-stdio.js';

/** Git had no credential to send, or the stored one was not accepted. A 403 is a refusal and is not here. */
const NOT_SIGNED_IN = /could not read (?:username|password)|terminal prompts disabled|authentication failed|returned error: 401/i;

/** Azure DevOps' resource id for Microsoft Entra tokens (fixed for every tenant). */
export const AZURE_DEVOPS_RESOURCE = '499b84ac-1321-427f-aa17-267ca6975798';

/** How long a host tool may take to hand out a token. */
const TOKEN_TIMEOUT_MS = 20_000;
/** How long a token is reused inside one process. Azure tokens live about an hour. */
const TOKEN_REUSE_MS = 5 * 60_000;

export type SignInHost = 'azure' | 'github';

/** Runs a host tool and returns its stdout; throws when it fails. */
export type ToolRunner = (command: string, args: string[]) => string;

export function isNotSignedIn(detail: string): boolean {
  return NOT_SIGNED_IN.test(detail);
}

/** The host a remote URL lives on, when it is one whose tool can sign git in. */
export function signInHostOf(url: string): { kind: SignInHost; origin: string } | null {
  const match = /^https:\/\/(?:[^/@\s]+@)?([^/:\s]+)(?::\d+)?\//i.exec(url);
  if (match === null) return null;
  const host = match[1].toLowerCase();
  const origin = `https://${host}/`;
  if (host === 'dev.azure.com' || host.endsWith('.visualstudio.com')) return { kind: 'azure', origin };
  if (host === 'github.com') return { kind: 'github', origin };
  return null;
}

/** The Authorization header value for a token, in the form each host accepts for git. */
export function authorizationFor(kind: SignInHost, token: string): string {
  if (kind === 'azure') return `Authorization: Bearer ${token}`;
  return `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
}

/** Ask the host's tool for a token; null when the tool is missing, signed out, or says nothing usable. */
export function tokenFrom(kind: SignInHost, run: ToolRunner): string | null {
  try {
    const out =
      kind === 'azure'
        ? run('az', ['account', 'get-access-token', '--resource', AZURE_DEVOPS_RESOURCE, '--query', 'accessToken', '--output', 'tsv'])
        : run('gh', ['auth', 'token', '--hostname', 'github.com']);
    const token = out.trim();
    return /^[A-Za-z0-9._~+/=-]{20,}$/.test(token) ? token : null;
  } catch {
    return null;
  }
}

/** Environment entries adding one config value to a git child, after any the base already carries. */
export function extraHeaderEnv(base: NodeJS.ProcessEnv, origin: string, header: string): NodeJS.ProcessEnv {
  const count = Number.parseInt(base.GIT_CONFIG_COUNT ?? '0', 10);
  const index = Number.isInteger(count) && count > 0 ? count : 0;
  return {
    GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${index}`]: `http.${origin}.extraHeader`,
    [`GIT_CONFIG_VALUE_${index}`]: header,
  };
}

/** The remote URL a git call talks to: a URL among its arguments, else a named remote of the repository it runs in. */
export function remoteUrlOf(args: string[], remoteUrl: (name: string) => string | null): string | null {
  const direct = args.find((arg) => /^https:\/\//i.test(arg));
  if (direct !== undefined) return direct;
  for (const arg of args) {
    if (arg.startsWith('-') || !/^[A-Za-z0-9._-]+$/.test(arg)) continue;
    const url = remoteUrl(arg);
    if (url !== null) return url;
  }
  return null;
}

const defaultToolRunner: ToolRunner = (command, args) =>
  execFileSync(command, args, { encoding: 'utf-8', timeout: TOKEN_TIMEOUT_MS, stdio: [...QUIET_CHILD_STDIO] });

export interface SignInFallback {
  /** Extra environment for one more attempt, or null when there is nothing better to try. */
  retryEnv(detail: string, url: string | null, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv | null;
}

/**
 * A test or a hidden end-to-end run never reaches the person's real `az` or
 * `gh`: their sign-in is real and their tokens are real. Only an injected
 * runner works there.
 */
function realToolsAllowed(env: NodeJS.ProcessEnv): boolean {
  return env.JEST_WORKER_ID === undefined && env.FLOW_E2E !== '1';
}

export function makeSignInFallback(deps: { run?: ToolRunner; now?: () => number; env?: NodeJS.ProcessEnv } = {}): SignInFallback {
  const run = deps.run ?? defaultToolRunner;
  const usable = deps.run !== undefined || realToolsAllowed(deps.env ?? process.env);
  const now = deps.now ?? Date.now;
  const reused = new Map<SignInHost, { token: string; at: number }>();
  return {
    retryEnv(detail, url, base) {
      if (!usable || !isNotSignedIn(detail) || url === null) return null;
      const host = signInHostOf(url);
      if (host === null) return null;
      const kept = reused.get(host.kind);
      let token = kept !== undefined && now() - kept.at < TOKEN_REUSE_MS ? kept.token : null;
      if (token === null) {
        token = tokenFrom(host.kind, run);
        if (token === null) return null;
        reused.set(host.kind, { token, at: now() });
      }
      return extraHeaderEnv(base, host.origin, authorizationFor(host.kind, token));
    },
  };
}
