import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JiraCloudClient } from '../tickets/jira';
import {
  evidenceComment,
  evidencePages,
  playwrightVersionOf,
  previewCommand,
  reportComment,
  scriptRunner,
  SHOOT_SCRIPT,
} from './evidence';

describe('dev evidence', () => {
  it('reports backend work: checks, tests, migrations and API changes, safely', () => {
    const wiki = reportComment({
      employee: 'Vinay',
      prUrl: 'https://github.com/o/api/pull/9',
      commit: 'abcdef1234',
      revision: false,
      passed: ['lint', 'test', 'migration guard'],
      services: ['Postgres 16'],
      files: [
        { path: 'src/orders.ts', added: 20, removed: 2 },
        { path: 'src/orders.test.ts', added: 40, removed: 0 },
        { path: 'test/e2e/orders.e2e.ts', added: 12, removed: 1 },
      ],
      migrations: ['migrations/0002_note.sql'],
      api: [
        {
          endpoint: 'POST /orders',
          change: 'accepts a [note|http://x]',
          example_request: '{code}{ "note": "hi" }',
          example_response: '',
        },
      ],
    });
    expect(wiki).toContain(
      "Here's what backs up this change ([pull request|https://github.com/o/api/pull/9], commit {{abcdef1}}).",
    );
    expect(wiki).toContain(
      '*Checks:* {{lint}}, {{test}}, {{migration guard}} passed, with a throwaway Postgres 16 for the tests.',
    );
    expect(wiki).toContain(
      '* {{src/orders.test.ts}} (+40 -0)\n* {{test/e2e/orders.e2e.ts}} (+12 -1)',
    );
    expect(wiki).not.toContain('{{src/orders.ts}}');
    expect(wiki).toContain('* {{migrations/0002_note.sql}}');
    // Text from the agent cannot break the markup or add links.
    expect(wiki).toContain('* {{POST /orders}}: accepts a notehttp://x');
    expect(wiki).toContain(
      '{code:title=Request (from the tests)}\n{ code}{ "note": "hi" }\n{code}',
    );
    expect(wiki).not.toContain('Response (from the tests)');
    expect(wiki).toMatch(/_Vinay \(AI employee\)_$/);
  });

  it('says so when a backend change has no tests or checks', () => {
    const wiki = reportComment({
      employee: 'Vinay',
      prUrl: 'https://github.com/o/api/pull/9',
      commit: null,
      revision: true,
      passed: [],
      services: [],
      files: [{ path: 'src/orders.ts', added: 1, removed: 1 }],
      migrations: [],
      api: [],
    });
    expect(wiki).toContain("Here's what backs up the review changes");
    expect(wiki).toContain('no checks set up');
    expect(wiki).toContain('_no test files changed in this pull request._');
    expect(wiki).not.toContain('Migrations');
    expect(wiki).not.toContain('API changes');
  });

  afterEach(() => vi.unstubAllGlobals());

  it('has a browser script that Node can run', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aiw-shoot-'));
    try {
      writeFileSync(join(dir, 'shoot.mjs'), SHOOT_SCRIPT);
      // Throws on a syntax error (it only runs inside the browser container otherwise).
      execFileSync(process.execPath, ['--check', join(dir, 'shoot.mjs')]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps only app paths, at most four', () => {
    expect(
      evidencePages([
        '/settings',
        'https://evil.test/',
        '//evil.test/x',
        'settings',
        '/a b',
        '/settings',
        '/orders?tab=open',
        '/x',
        '/y',
        '/z',
      ]),
    ).toEqual(['/settings', '/orders?tab=open', '/x', '/y']);
    expect(evidencePages(undefined)).toEqual([]);
  });

  it('serves the app with the setting, else the dev or start script', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aiw-ev-'));
    try {
      const pnpm = scriptRunner('corepack pnpm install --frozen-lockfile');
      expect(await previewCommand(dir, {}, pnpm)).toBeNull();
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { start: 'vite' } }));
      expect(await previewCommand(dir, {}, pnpm)).toBe('corepack pnpm run start');
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ scripts: { dev: 'next dev', start: 'next start' } }),
      );
      expect(await previewCommand(dir, {}, scriptRunner('npm ci'))).toBe('npm run dev');
      expect(await previewCommand(dir, { preview: ' npm run storybook ' }, pnpm)).toBe(
        'npm run storybook',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(playwrightVersionOf('mcr.microsoft.com/playwright:v1.49.1-noble')).toBe('1.49.1');
    expect(playwrightVersionOf('my/browser:latest')).toBeNull();
  });

  it('writes the comment so nothing from a page can break the markup', () => {
    const wiki = evidenceComment({
      employee: 'Nova',
      prUrl: 'https://github.com/o/r/pull/3',
      commit: 'abcdef1234',
      revision: true,
      result: {
        ok: false,
        why: 'the app did not start [x|http://evil] {code}!',
        command: 'npm run dev',
      },
    });
    expect(wiki).toContain('h3. dev evidence');
    expect(wiki).toContain(
      'after the review changes ([pull request|https://github.com/o/r/pull/3], commit {{abcdef1}})',
    );
    expect(wiki).toContain('the app did not start xhttp://evil code.');
  });

  it('says on the ticket when the test user could not sign in', () => {
    const wiki = evidenceComment({
      employee: 'Nova',
      prUrl: 'https://github.com/o/r/pull/4',
      commit: null,
      revision: false,
      result: {
        ok: true,
        command: 'npm run dev',
        skipped: [],
        signIn: { ok: false, why: 'the sign-in page still showed after signing in' },
        shots: [
          {
            page: '/orders',
            finalPath: '/login',
            status: 200,
            name: 'PF-2-1-orders.png',
            data: Buffer.from('x'),
          },
        ],
      },
    });
    expect(wiki).toContain(
      "_Signing in as the test user didn't work (the sign-in page still showed after signing in), so pages that need a signed-in user show the sign-in page._",
    );
    expect(wiki).toContain('opened {{/login}} instead: it may need a signed-in user');
    expect(wiki).not.toContain('Signed in as the test user first');
    // With the pictures in a shared Drive folder: named, not shown.
    const linked = evidenceComment({
      employee: 'Nova',
      prUrl: 'https://github.com/o/r/pull/4',
      commit: null,
      revision: false,
      inDrive: true,
      result: {
        ok: true,
        command: 'npm run dev',
        skipped: [],
        shots: [
          {
            page: '/orders',
            finalPath: '/orders',
            status: 200,
            name: 'PF-2-1-orders.png',
            data: Buffer.from('x'),
          },
        ],
      },
    });
    expect(linked).toContain('*{{/orders}}*: {{PF-2-1-orders.png}} in the Drive folder');
    expect(linked).not.toContain('|width=900!');
  });

  it('uploads the pictures to Jira, then comments with them inline', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return url.endsWith('/attachments')
        ? new Response(JSON.stringify([{ id: '1' }]), { status: 200 })
        : new Response(JSON.stringify({ id: 'c9' }), { status: 201 });
    });
    const jira = new JiraCloudClient({
      baseUrl: 'https://x.atlassian.net/',
      email: 'nova@co.test',
      apiToken: 't',
      projects: ['PF'],
    });
    const out = await jira.commentWithPictures(
      'PF-1',
      'h3. dev evidence\n\n!PF-1-1-home.png|width=900!',
      [{ name: 'PF-1-1-home.png', data: Buffer.from('png') }],
      { employee_id: 'e1', kind: 'evidence' },
    );
    expect(out).toEqual({ id: 'c9' });
    expect(calls[0]!.url).toBe('https://x.atlassian.net/rest/api/3/issue/PF-1/attachments');
    expect(new Headers(calls[0]!.init.headers).get('x-atlassian-token')).toBe('no-check');
    const file = (calls[0]!.init.body as FormData).get('file') as File;
    expect(file.name).toBe('PF-1-1-home.png');
    expect(calls[1]!.url).toBe('https://x.atlassian.net/rest/api/2/issue/PF-1/comment');
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({
      body: 'h3. dev evidence\n\n!PF-1-1-home.png|width=900!',
      properties: [{ key: 'aiw.outbound', value: { employee_id: 'e1', kind: 'evidence' } }],
    });
    // Another project's ticket: refused before anything is sent.
    await expect(jira.commentWithPictures('OPS-1', 'x', [])).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect(calls).toHaveLength(2);
  });
});
