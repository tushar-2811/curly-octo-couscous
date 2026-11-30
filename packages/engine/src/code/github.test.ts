import { describe, expect, it } from 'vitest';
import { GitHubClient } from './github';
import { CodeHostError } from './types';

/** A fake GitHub API: the token's user, one organization, its repositories. */
function fakeGitHub(token: string) {
  const calls: { url: string; auth: string | null }[] = [];
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get('authorization');
    calls.push({ url, auth });
    if (auth !== `Bearer ${token}`) return json(401, { message: 'Bad credentials' });
    if (url.endsWith('/user')) return json(200, { id: 42, login: 'nova-ai', email: null });
    if (url.endsWith('/users/acme')) return json(200, { login: 'acme' });
    if (url.endsWith('/repos/acme/web'))
      return json(200, { permissions: { pull: true, push: true } });
    if (url.endsWith('/repos/acme/docs'))
      return json(200, { permissions: { pull: true, push: false } });
    return json(404, { message: 'Not Found' });
  };
  return { calls, fetchImpl };
}

describe('GitHub client', () => {
  it('says who the token belongs to, and what it may do in each repository', async () => {
    const gh = fakeGitHub('ghp_ok');
    const client = new GitHubClient('ghp_ok', { fetch: gh.fetchImpl });
    expect(await client.me()).toEqual({ id: '42', name: 'nova-ai', email: null });
    expect(await client.ownerExists('acme')).toBe(true);
    expect(await client.ownerExists('nobody')).toBe(false);
    expect(await client.repoAccess('acme', ['web', 'docs', 'secret', '../etc'])).toEqual([
      { repo: 'web', read: true, write: true },
      { repo: 'docs', read: true, write: false },
      { repo: 'secret', read: false, write: false },
      { repo: '../etc', read: false, write: false },
    ]);
    // Names that are not GitHub names are never sent.
    expect(gh.calls.some((c) => c.url.includes('..'))).toBe(false);
    expect(gh.calls[0]!.url).toBe('https://api.github.com/user');
  });

  it('turns a refused token into an auth error', async () => {
    const gh = fakeGitHub('ghp_ok');
    const client = new GitHubClient('ghp_wrong', { fetch: gh.fetchImpl });
    await expect(client.me()).rejects.toMatchObject({ code: 'auth', retryable: false });
    await expect(client.me()).rejects.toBeInstanceOf(CodeHostError);
  });
});
