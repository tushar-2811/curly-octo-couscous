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

  it('lists the owner’s repositories the token can open, across pages, newest first', async () => {
    const seen: string[] = [];
    const page = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        name: `repo-${seen.length}-${i}`,
        owner: { login: i % 2 === 0 ? 'Acme' : 'someone-else' },
        default_branch: 'main',
        pushed_at: '2026-12-01T00:00:00Z',
        description: null,
        archived: i === 2,
      }));
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      seen.push(url);
      if (url.includes('/user/repos') && url.endsWith('page=1'))
        return new Response(JSON.stringify(page(100)));
      if (url.includes('/user/repos') && url.endsWith('page=2'))
        return new Response(JSON.stringify(page(3)));
      return new Response('[]');
    };
    const client = new GitHubClient('ghp_ok', { fetch: fetchImpl });
    const repos = await client.listRepos('acme', 500);
    // Only Acme's (owner names match whatever their case), archived ones left out, both pages read.
    expect(repos).toHaveLength(50 - 1 + 1);
    expect(repos[0]).toEqual({
      name: expect.stringMatching(/^repo-\d+-0$/),
      mainBranch: 'main',
      updatedAt: '2026-12-01T00:00:00Z',
      description: null,
    });
    expect(seen.filter((u) => u.includes('/user/repos'))).toHaveLength(2);
    expect(seen[0]).toContain('affiliation=owner,collaborator,organization_member');
    expect(await client.listRepos('acme', 5)).toHaveLength(5);
  });

  it('reads the top-level files and package.json, branches, and opens pull requests', async () => {
    const posted: unknown[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === 'POST') {
        posted.push(JSON.parse(String(init.body)));
        return new Response(
          JSON.stringify({ number: 9, html_url: 'https://github.com/acme/web/pull/9' }),
          {
            status: 201,
          },
        );
      }
      if (url.endsWith('/contents?ref=stage')) {
        return new Response(JSON.stringify([{ name: 'package.json' }, { name: 'src' }]));
      }
      if (url.endsWith('/contents/package.json?ref=stage')) {
        return new Response(
          JSON.stringify({
            encoding: 'base64',
            content: Buffer.from('{"dependencies":{"next":"15"}}').toString('base64'),
          }),
        );
      }
      if (url.includes('/branches'))
        return new Response(JSON.stringify([{ name: 'main' }, { name: 'stage' }]));
      if (url.includes('/pulls?head=')) return new Response('[]');
      return new Response('{}', { status: 404 });
    };
    const client = new GitHubClient('ghp_ok', { fetch: fetchImpl });
    expect(await client.rootFiles('acme', 'web', 'stage')).toEqual({
      files: ['package.json', 'src'],
      packageJson: '{"dependencies":{"next":"15"}}',
    });
    expect(await client.listBranches('acme', 'web', 10)).toEqual(['main', 'stage']);
    expect(await client.findPullRequest('acme', 'web', 'feature/PF-1-nova')).toBeNull();
    expect(
      await client.openPullRequest('acme', 'web', {
        title: 'PF-1: Widget',
        description: 'What changed',
        source: 'feature/PF-1-nova',
        destination: 'stage',
      }),
    ).toEqual({ id: '9', url: 'https://github.com/acme/web/pull/9' });
    expect(posted[0]).toEqual({
      title: 'PF-1: Widget',
      body: 'What changed',
      head: 'feature/PF-1-nova',
      base: 'stage',
    });
  });

  it('explains single sign-on and missing permissions', async () => {
    const sso: typeof fetch = async () =>
      new Response('{"message":"Resource protected by organization SAML enforcement."}', {
        status: 403,
        headers: {
          'x-github-sso':
            'required; url=https://github.com/orgs/acme/sso?authorization_request=abc',
        },
      });
    await expect(
      new GitHubClient('ghp_ok', { fetch: sso }).listRepos('acme', 10),
    ).rejects.toMatchObject({
      code: 'forbidden',
      message: expect.stringContaining(
        'https://github.com/orgs/acme/sso?authorization_request=abc',
      ),
    });
    const scopes: typeof fetch = async () =>
      new Response('{"message":"Resource not accessible by personal access token"}', {
        status: 403,
      });
    await expect(new GitHubClient('ghp_ok', { fetch: scopes }).me()).rejects.toMatchObject({
      code: 'forbidden',
      message: expect.stringContaining('Contents and Pull requests'),
    });
  });
});
