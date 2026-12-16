import { Writable } from 'node:stream';
import { createLogger } from '@aiw/logger';
import { describe, expect, it } from 'vitest';
import { beforeSignature, evidenceLinkLine, runFolderName } from '../code/notify';
import { DRIVE_FILE_SCOPE, EVIDENCE_ROOT, GoogleDrive } from './drive';
import type { GoogleTokenBroker } from './token-broker';

const silent = createLogger({
  service: 'test',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});
const auth = { orgId: 'o', employeeId: 'e' };

interface Call {
  method: string;
  url: string;
  type: string | null;
  body: string;
}

/** Google Drive, as far as the evidence needs it. */
function fakeDrive(
  opts: {
    folders?: Record<string, string>;
    shareStatus?: number;
    first401?: boolean;
  } = {},
) {
  const calls: Call[] = [];
  const folders = { ...opts.folders };
  let ids = 0;
  let rejected = !opts.first401;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body =
      init?.body instanceof Uint8Array
        ? Buffer.from(init.body).toString()
        : String(init?.body ?? '');
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ method: init?.method ?? 'GET', url, type: headers['content-type'] ?? null, body });
    const json = (status: number, data: unknown) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    if (!rejected) {
      rejected = true;
      return json(401, { error: { status: 'UNAUTHENTICATED', message: 'expired' } });
    }
    if (url.includes('/permissions')) {
      return opts.shareStatus && opts.shareStatus !== 200
        ? json(opts.shareStatus, {
            error: { status: 'PERMISSION_DENIED', message: 'sharing is off' },
          })
        : json(200, { id: 'perm' });
    }
    if (init?.method === 'GET' || !init?.method) {
      const q = new URL(url).searchParams.get('q') ?? '';
      const name = /name = '((?:[^'\\]|\\.)*)'/.exec(q)?.[1]?.replace(/\\(.)/g, '$1') ?? '';
      const parent = /and '([^']*)' in parents/.exec(q)?.[1] ?? '';
      const id = folders[`${parent}/${name}`];
      return json(200, { files: id ? [{ id }] : [] });
    }
    if (url.includes('/upload/')) return json(200, { id: `file-${++ids}` });
    const meta = JSON.parse(body) as { name: string; parents: string[] };
    const id = `folder-${++ids}`;
    folders[`${meta.parents[0]}/${meta.name}`] = id;
    return json(200, { id, webViewLink: `https://drive.google.com/drive/folders/${id}` });
  }) as typeof fetch;
  return { calls, folders, fetchImpl };
}

const broker = (scopes: string[] = [DRIVE_FILE_SCOPE], afterRefresh: string[] = scopes) => {
  const b = {
    invalidated: 0,
    get: async () => ({
      token: 'tok',
      expiresAt: Date.now() + 3_600_000,
      scopes: b.invalidated > 0 ? afterRefresh : scopes,
      identityId: 'i',
      email: 'nova@acme.test',
      googleUserId: 'g',
    }),
    invalidate: () => void b.invalidated++,
  };
  return b;
};

const files = [
  { name: 'PF-1-home.png', mimeType: 'image/png', data: Buffer.from('png bytes') },
  { name: 'PF-1-report.txt', mimeType: 'text/plain', data: Buffer.from('h3. Dev evidence') },
];

describe('evidence in Google Drive', () => {
  it('makes Ontenure evidence/<ticket>/<run>, uploads every file and shares it in the company', async () => {
    const g = fakeDrive();
    const drive = new GoogleDrive(broker() as unknown as GoogleTokenBroker, silent, g.fetchImpl);
    const out = await drive.save(auth, { ticket: 'PF-1', run: '2026-12-17 10:00 UTC QA', files });
    expect(out).toEqual({
      folderId: 'folder-3',
      folderUrl: 'https://drive.google.com/drive/folders/folder-3',
      shared: true,
      files: 2,
    });
    expect(g.folders).toEqual({
      [`root/${EVIDENCE_ROOT}`]: 'folder-1',
      'folder-1/PF-1': 'folder-2',
      'folder-2/2026-12-17 10:00 UTC QA': 'folder-3',
    });
    const uploads = g.calls.filter((c) => c.url.includes('/upload/'));
    expect(uploads).toHaveLength(2);
    expect(uploads[0]!.type).toMatch(/^multipart\/related; boundary=aiw-/);
    expect(uploads[0]!.body).toContain('{"name":"PF-1-home.png","parents":["folder-3"]}');
    expect(uploads[0]!.body).toContain('Content-Type: image/png\r\n\r\npng bytes\r\n');
    const share = g.calls.find((c) => c.url.includes('/permissions'))!;
    expect(share.url).toContain('/files/folder-3/permissions?sendNotificationEmail=false');
    expect(JSON.parse(share.body)).toEqual({
      type: 'domain',
      role: 'reader',
      domain: 'acme.test',
      allowFileDiscovery: false,
    });
  });

  it("reuses the ticket's folder, and quotes names safely", async () => {
    const g = fakeDrive({ folders: { [`root/${EVIDENCE_ROOT}`]: 'r', "r/PF-1 it's": 't' } });
    const drive = new GoogleDrive(broker() as unknown as GoogleTokenBroker, silent, g.fetchImpl);
    await drive.save(auth, { ticket: "PF-1 it's", run: 'run 2', files });
    const made = g.calls.filter(
      (c) => c.method === 'POST' && c.url.endsWith('fields=id,webViewLink'),
    );
    expect(made).toHaveLength(1);
    expect(JSON.parse(made[0]!.body)).toMatchObject({ name: 'run 2', parents: ['t'] });
    expect(new URL(g.calls[1]!.url).searchParams.get('q')).toContain("name = 'PF-1 it\\'s'");
  });

  it('keeps the files private when the Workspace forbids sharing', async () => {
    const g = fakeDrive({ shareStatus: 403 });
    const drive = new GoogleDrive(broker() as unknown as GoogleTokenBroker, silent, g.fetchImpl);
    const out = await drive.save(auth, { ticket: 'PF-1', run: 'r', files });
    expect(out).toMatchObject({ shared: false, files: 2 });
  });

  it('skips without Drive access or files, and tries a rejected token once more', async () => {
    const g = fakeDrive({ first401: true });
    const without = new GoogleDrive(
      broker(['openid']) as unknown as GoogleTokenBroker,
      silent,
      g.fetchImpl,
    );
    expect(await without.save(auth, { ticket: 'PF-1', run: 'r', files })).toEqual({
      skipped: 'drive_not_allowed',
    });
    expect(g.calls).toHaveLength(0);
    const b = broker();
    const drive = new GoogleDrive(b as unknown as GoogleTokenBroker, silent, g.fetchImpl);
    expect(await drive.save(auth, { ticket: 'PF-1', run: 'r', files: [] })).toEqual({
      skipped: 'no_files',
    });
    expect(await drive.save(auth, { ticket: 'PF-1', run: 'r', files })).toMatchObject({
      shared: true,
    });
    expect(b.invalidated).toBe(1);
  });

  it('refreshes a token cached from before Drive was allowed', async () => {
    const g = fakeDrive();
    const b = broker(['openid'], ['openid', DRIVE_FILE_SCOPE]);
    const drive = new GoogleDrive(b as unknown as GoogleTokenBroker, silent, g.fetchImpl);
    expect(await drive.save(auth, { ticket: 'PF-1', run: 'r', files })).toMatchObject({
      shared: true,
    });
    expect(b.invalidated).toBe(1);
  });

  it('links the folder just above the signature', () => {
    const saved = { folderId: 'f', folderUrl: 'https://drive/f', shared: true, files: 3 };
    expect(
      beforeSignature(
        'h3. QA report\n\nAll good.\n\n_Quinn (AI employee)_',
        evidenceLinkLine(saved, 'Quinn'),
      ),
    ).toBe(
      'h3. QA report\n\nAll good.\n\n*All evidence:* [Google Drive folder|https://drive/f]\n\n_Quinn (AI employee)_',
    );
    expect(beforeSignature('no signature', 'line')).toBe('no signature\n\nline');
    expect(evidenceLinkLine({ ...saved, shared: false }, 'Quinn')).toContain(
      'only Quinn can open it',
    );
    expect(runFolderName('QA', new Date('2026-12-17T10:05:09Z'))).toBe('2026-12-17 10:05 UTC QA');
  });
});
