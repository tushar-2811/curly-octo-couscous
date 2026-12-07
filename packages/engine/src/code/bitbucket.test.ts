import { describe, expect, it } from 'vitest';
import { BitbucketClient } from './bitbucket';
import { CodeHostError } from './types';

/** A fake Bitbucket Cloud API: the account, one workspace, its repositories. */
function fakeBitbucket(email: string, token: string) {
  const calls: string[] = [];
  const expected = `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push(url);
    if (new Headers(init?.headers).get('authorization') !== expected) {
      return json(401, { error: { message: 'Unauthorized' } });
    }
    const path = url.replace('https://api.bitbucket.org/2.0', '');
    if (path === '/user') return json(200, { account_id: 'acc-1', display_name: 'Nova Bot' });
    if (path.startsWith('/repositories/acme?')) return json(200, { values: [] });
    if (path === '/repositories/acme/web' || path === '/repositories/acme/docs') {
      return json(200, { full_name: path.slice(14) });
    }
    if (path.startsWith('/user/permissions/repositories')) {
      const q = decodeURIComponent(path.split('q=')[1] ?? '');
      return json(200, {
        values: [{ permission: q.includes('acme/web') ? 'write' : 'read' }],
      });
    }
    return json(404, { type: 'error' });
  };
  return { calls, fetchImpl };
}

describe('Bitbucket client', () => {
  it('signs in with the Atlassian email and API token, and reads repository access', async () => {
    const bb = fakeBitbucket('nova@co.test', 'ATATT-token');
    const client = new BitbucketClient('nova@co.test', 'ATATT-token', { fetch: bb.fetchImpl });
    expect(await client.me()).toEqual({ id: 'acc-1', name: 'Nova Bot', email: null });
    expect(await client.ownerExists('acme')).toBe(true);
    expect(await client.ownerExists('nobody')).toBe(false);
    expect(await client.repoAccess('acme', ['web', 'docs', 'secret', '../x'])).toEqual([
      { repo: 'web', read: true, write: true },
      { repo: 'docs', read: true, write: false },
      { repo: 'secret', read: false, write: false },
      { repo: '../x', read: false, write: false },
    ]);
    expect(bb.calls.some((c) => c.includes('..'))).toBe(false);
  });

  it('tries the token alone when Bitbucket refuses the email and token', async () => {
    const seen: string[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      seen.push(auth.split(' ')[0]!);
      return auth === 'Bearer ATATT-token'
        ? new Response(JSON.stringify({ account_id: 'acc-2', display_name: 'Nova' }), {
            status: 200,
          })
        : new Response('{}', { status: 401 });
    };
    const client = new BitbucketClient('wrong@co.test', 'ATATT-token', { fetch: fetchImpl });
    expect(await client.me()).toMatchObject({ id: 'acc-2' });
    expect(seen).toEqual(['Basic', 'Bearer']);
  });

  it('turns a refused token into an auth error', async () => {
    const bb = fakeBitbucket('nova@co.test', 'ATATT-token');
    const client = new BitbucketClient('nova@co.test', 'wrong', { fetch: bb.fetchImpl });
    const err = await client.me().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CodeHostError);
    expect(err).toMatchObject({ code: 'auth' });
  });

  it('finds an open pull request from a branch, and opens one', async () => {
    const sent: { method: string; url: string; body: unknown }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      sent.push({
        method: init?.method ?? 'GET',
        url,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      if (url.includes('/pullrequests?q=')) return new Response(JSON.stringify({ values: [] }));
      return new Response(
        JSON.stringify({
          id: 7,
          links: { html: { href: 'https://bitbucket.org/acme/web/pull-requests/7' } },
        }),
        { status: 201 },
      );
    };
    const client = new BitbucketClient('nova@co.test', 'ATATT-token', { fetch: fetchImpl });
    expect(await client.findPullRequest('acme', 'web', 'feature/PF-1-nova')).toBeNull();
    expect(decodeURIComponent(sent[0]!.url)).toContain(
      'source.branch.name="feature/PF-1-nova" AND state="OPEN"',
    );
    const pr = await client.openPullRequest('acme', 'web', {
      title: 'PF-1: Snapshot widget',
      description: 'What changed',
      source: 'feature/PF-1-nova',
      destination: 'stage',
    });
    expect(pr).toEqual({ id: '7', url: 'https://bitbucket.org/acme/web/pull-requests/7' });
    expect(sent[1]).toMatchObject({
      method: 'POST',
      url: 'https://api.bitbucket.org/2.0/repositories/acme/web/pullrequests',
      body: {
        title: 'PF-1: Snapshot widget',
        source: { branch: { name: 'feature/PF-1-nova' } },
        destination: { branch: { name: 'stage' } },
        close_source_branch: true,
      },
    });
  });
});
