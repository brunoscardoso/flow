/**
 * Workspace git's sign-in fallback — pure, with fake host tools. Nothing here
 * runs `az`, `gh` or git.
 */
import { describe, expect, it } from '@jest/globals';
import {
  AZURE_DEVOPS_RESOURCE,
  authorizationFor,
  extraHeaderEnv,
  isNotSignedIn,
  makeSignInFallback,
  remoteUrlOf,
  signInHostOf,
  type ToolRunner,
} from './workspace-git-signin.js';

const NO_USERNAME = "fatal: could not read Username for 'https://dev.azure.com': terminal prompts disabled";
const AZURE_URL = 'https://dev.azure.com/example-org/Example/_git/team-knowledge';
const TOKEN = 'eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.payload.signature';

function fakeTools(answers: Record<string, string | Error>): { run: ToolRunner; calls: string[][] } {
  const calls: string[][] = [];
  const run: ToolRunner = (command, args) => {
    calls.push([command, ...args]);
    const answer = answers[command];
    if (answer === undefined) throw new Error(`unexpected tool ${command}`);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { run, calls };
}

describe('when git had nobody to ask', () => {
  it('reads "terminal prompts disabled" and a rejected stored password as not signed in, and a 403 as a refusal', () => {
    expect(isNotSignedIn(NO_USERNAME)).toBe(true);
    expect(isNotSignedIn("fatal: Authentication failed for 'https://dev.azure.com/x/_git/y/'")).toBe(true);
    expect(isNotSignedIn('fatal: unable to access: The requested URL returned error: 401')).toBe(true);
    expect(isNotSignedIn('fatal: unable to access: The requested URL returned error: 403')).toBe(false);
    expect(isNotSignedIn('fatal: unable to access: Could not resolve host: dev.azure.com')).toBe(false);
  });

  it('knows which tool can sign in each host, and no other host', () => {
    expect(signInHostOf(AZURE_URL)).toEqual({ kind: 'azure', origin: 'https://dev.azure.com/' });
    expect(signInHostOf('https://example-org@dev.azure.com/example-org/P/_git/r')).toEqual({ kind: 'azure', origin: 'https://dev.azure.com/' });
    expect(signInHostOf('https://example-org.visualstudio.com/P/_git/r')).toEqual({ kind: 'azure', origin: 'https://example-org.visualstudio.com/' });
    expect(signInHostOf('https://github.com/example/knowledge.git')).toEqual({ kind: 'github', origin: 'https://github.com/' });
    expect(signInHostOf('https://gitlab.com/example/knowledge.git')).toBeNull();
    expect(signInHostOf('git@github.com:example/knowledge.git')).toBeNull();
  });

  it('finds the remote a call talks to: a URL argument first, else a named remote', () => {
    expect(remoteUrlOf(['clone', '-q', '--', AZURE_URL, '/tmp/x'], () => null)).toBe(AZURE_URL);
    const named = (name: string): string | null => (name === 'origin' ? AZURE_URL : null);
    expect(remoteUrlOf(['fetch', '-q', '--no-tags', '--', 'origin', '+refs/heads/main:refs/remotes/origin/main'], named)).toBe(AZURE_URL);
    expect(remoteUrlOf(['push', '-q'], () => null)).toBeNull();
  });
});

describe('signing git in with the host tool', () => {
  it('asks az for an Azure DevOps token and hands git a bearer header scoped to the host', () => {
    const tools = fakeTools({ az: `${TOKEN}\n` });
    const fallback = makeSignInFallback({ run: tools.run });
    const env = fallback.retryEnv(NO_USERNAME, AZURE_URL, {});
    expect(tools.calls).toEqual([['az', 'account', 'get-access-token', '--resource', AZURE_DEVOPS_RESOURCE, '--query', 'accessToken', '--output', 'tsv']]);
    expect(env).toEqual({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.https://dev.azure.com/.extraHeader',
      GIT_CONFIG_VALUE_0: `Authorization: Bearer ${TOKEN}`,
    });
  });

  it('asks gh for a GitHub token and sends it the way GitHub accepts it for git', () => {
    const ghToken = 'gho_abcdefghijklmnopqrstuvwxyz0123456789';
    const tools = fakeTools({ gh: ghToken });
    const env = makeSignInFallback({ run: tools.run }).retryEnv(NO_USERNAME, 'https://github.com/example/knowledge.git', {});
    expect(tools.calls[0]).toEqual(['gh', 'auth', 'token', '--hostname', 'github.com']);
    expect(env?.GIT_CONFIG_VALUE_0).toBe(authorizationFor('github', ghToken));
    expect(Buffer.from(String(env?.GIT_CONFIG_VALUE_0).replace('Authorization: Basic ', ''), 'base64').toString()).toBe(`x-access-token:${ghToken}`);
  });

  it('adds its value after the config values the environment already carries', () => {
    expect(extraHeaderEnv({ GIT_CONFIG_COUNT: '2' }, 'https://dev.azure.com/', 'Authorization: Bearer t')).toEqual({
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_2: 'http.https://dev.azure.com/.extraHeader',
      GIT_CONFIG_VALUE_2: 'Authorization: Bearer t',
    });
  });

  it('reuses one token for a few minutes instead of asking az on every call', () => {
    let clock = 0;
    const tools = fakeTools({ az: TOKEN });
    const fallback = makeSignInFallback({ run: tools.run, now: () => clock });
    fallback.retryEnv(NO_USERNAME, AZURE_URL, {});
    clock = 60_000;
    fallback.retryEnv(NO_USERNAME, AZURE_URL, {});
    expect(tools.calls).toHaveLength(1);
    clock = 6 * 60_000;
    fallback.retryEnv(NO_USERNAME, AZURE_URL, {});
    expect(tools.calls).toHaveLength(2);
  });
});

describe('when there is nothing better to try', () => {
  it('does not retry a refusal, an unreachable host, or a host no tool signs in', () => {
    const tools = fakeTools({ az: TOKEN });
    const fallback = makeSignInFallback({ run: tools.run });
    expect(fallback.retryEnv('The requested URL returned error: 403', AZURE_URL, {})).toBeNull();
    expect(fallback.retryEnv(NO_USERNAME, 'https://gitlab.com/example/k.git', {})).toBeNull();
    expect(fallback.retryEnv(NO_USERNAME, null, {})).toBeNull();
    expect(tools.calls).toEqual([]);
  });

  it('gives up quietly when az is missing, signed out, or prints something that is not a token', () => {
    expect(makeSignInFallback({ run: fakeTools({ az: new Error('spawn az ENOENT') }).run }).retryEnv(NO_USERNAME, AZURE_URL, {})).toBeNull();
    expect(makeSignInFallback({ run: fakeTools({ az: new Error("Please run 'az login'") }).run }).retryEnv(NO_USERNAME, AZURE_URL, {})).toBeNull();
    expect(makeSignInFallback({ run: fakeTools({ az: '' }).run }).retryEnv(NO_USERNAME, AZURE_URL, {})).toBeNull();
    expect(makeSignInFallback({ run: fakeTools({ az: 'ERROR: no subscription found' }).run }).retryEnv(NO_USERNAME, AZURE_URL, {})).toBeNull();
  });

  it('never reaches the real tools from a test or a hidden end-to-end run', () => {
    // No runner injected: the real one would be used — and is refused here.
    expect(makeSignInFallback({ env: { JEST_WORKER_ID: '1' } }).retryEnv(NO_USERNAME, AZURE_URL, {})).toBeNull();
    expect(makeSignInFallback({ env: { FLOW_E2E: '1' } }).retryEnv(NO_USERNAME, AZURE_URL, {})).toBeNull();
  });
});
