import { randomBytes } from 'node:crypto';
import type { Logger } from '@aiw/logger';
import { errorForStatus, GoogleApiError } from './errors';
import type { GoogleTokenBroker } from './token-broker';

/** Lets the app create files in the employee's Drive and see only those. */
export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
/** The folder in the employee's Drive that holds every piece of evidence. */
export const EVIDENCE_ROOT = 'Ontenure evidence';

const DRIVE = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const FOLDER = 'application/vnd.google-apps.folder';

type Auth = { orgId: string; employeeId: string };

export interface EvidenceFile {
  name: string;
  mimeType: string;
  data: Buffer;
}

export interface SavedEvidence {
  folderId: string;
  /** The run's folder, to link on the ticket. */
  folderUrl: string;
  /** False when the Workspace doesn't allow sharing inside the company: only the employee sees it. */
  shared: boolean;
  files: number;
}

export type EvidenceResult = SavedEvidence | { skipped: 'drive_not_allowed' | 'no_files' };

/**
 * Where an AI employee keeps the evidence of its work (screenshots, reports, test files): its
 * own Google Drive, one folder per run under "Ontenure evidence/<ticket>/". Tests pass a fake.
 */
export interface EvidenceDrive {
  save(
    auth: Auth,
    input: { ticket: string; run: string; files: EvidenceFile[] },
  ): Promise<EvidenceResult>;
}

/** A name for a Drive search: quotes and backslashes escaped. */
const quoted = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/**
 * Google Drive as the employee (drive.file: only files this app made). Folders are found
 * again by name under their parent, so a ticket keeps one folder however many runs it has.
 * The run's folder is shared with the employee's company domain, readers only, not listed in
 * search; if the Workspace forbids that, the files stay private to the employee.
 */
export class GoogleDrive implements EvidenceDrive {
  constructor(
    private readonly broker: GoogleTokenBroker,
    private readonly logger: Logger,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async save(
    auth: Auth,
    input: { ticket: string; run: string; files: EvidenceFile[] },
  ): Promise<EvidenceResult> {
    if (input.files.length === 0) return { skipped: 'no_files' };
    let token = await this.broker.get(auth.orgId, auth.employeeId);
    if (!token.scopes.includes(DRIVE_FILE_SCOPE)) {
      // A token cached from before the account was reconnected with Drive: get a fresh one.
      this.broker.invalidate(auth.employeeId);
      token = await this.broker.get(auth.orgId, auth.employeeId);
      if (!token.scopes.includes(DRIVE_FILE_SCOPE)) return { skipped: 'drive_not_allowed' };
    }
    const started = performance.now();
    const root = await this.folder(auth, EVIDENCE_ROOT, 'root');
    const ticket = await this.folder(auth, input.ticket, root);
    const run = await this.request<{ id: string; webViewLink?: string }>(
      auth,
      'POST',
      `${DRIVE}/files?fields=id,webViewLink`,
      { json: { name: input.run, mimeType: FOLDER, parents: [ticket] } },
    );
    for (const file of input.files) {
      await this.upload(auth, run.id, file);
    }
    const domain = token.email.split('@')[1] ?? '';
    let shared = false;
    if (domain) {
      try {
        await this.request(
          auth,
          'POST',
          `${DRIVE}/files/${run.id}/permissions?sendNotificationEmail=false`,
          {
            json: { type: 'domain', role: 'reader', domain, allowFileDiscovery: false },
          },
        );
        shared = true;
      } catch (err) {
        // The Workspace admin can forbid sharing; the evidence is still kept.
        if (
          !(err instanceof GoogleApiError) ||
          (err.code !== 'forbidden' && err.code !== 'bad_request')
        ) {
          throw err;
        }
        this.logger.warn(
          { employee_id: auth.employeeId, code: err.code, err: err.message },
          'drive evidence folder could not be shared inside the company',
        );
      }
    }
    const folderUrl = run.webViewLink ?? `https://drive.google.com/drive/folders/${run.id}`;
    this.logger.info(
      {
        employee_id: auth.employeeId,
        ticket: input.ticket,
        files: input.files.length,
        bytes: input.files.reduce((n, f) => n + f.data.length, 0),
        shared,
        ms: Math.round(performance.now() - started),
      },
      'evidence saved to drive',
    );
    return { folderId: run.id, folderUrl, shared, files: input.files.length };
  }

  /** The folder with this name under the parent, created when missing. */
  private async folder(auth: Auth, name: string, parent: string): Promise<string> {
    const q = `name = ${quoted(name)} and ${quoted(parent)} in parents and mimeType = '${FOLDER}' and trashed = false`;
    const found = await this.request<{ files?: { id: string }[] }>(
      auth,
      'GET',
      `${DRIVE}/files?${new URLSearchParams({ q, fields: 'files(id)', pageSize: '1', spaces: 'drive' })}`,
    );
    const id = found.files?.[0]?.id;
    if (id) return id;
    const made = await this.request<{ id: string }>(auth, 'POST', `${DRIVE}/files?fields=id`, {
      json: { name, mimeType: FOLDER, parents: [parent] },
    });
    return made.id;
  }

  private async upload(auth: Auth, parent: string, file: EvidenceFile): Promise<void> {
    const boundary = `aiw-${randomBytes(12).toString('hex')}`;
    const meta = JSON.stringify({ name: file.name, parents: [parent] });
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
          `--${boundary}\r\nContent-Type: ${file.mimeType}\r\n\r\n`,
      ),
      file.data,
      Buffer.from(`\r\n--${boundary}--`),
    ]);
    await this.request(
      auth,
      'POST',
      `${UPLOAD}?uploadType=multipart&fields=id`,
      {
        raw: body,
        type: `multipart/related; boundary=${boundary}`,
      },
      60_000,
    );
  }

  private async request<T>(
    auth: Auth,
    method: 'GET' | 'POST',
    url: string,
    body?: { json: unknown } | { raw: Buffer; type: string },
    timeoutMs = 15_000,
  ): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const { token } = await this.broker.get(auth.orgId, auth.employeeId);
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json',
            ...(body ? { 'content-type': 'json' in body ? 'application/json' : body.type } : {}),
          },
          ...(body
            ? { body: 'json' in body ? JSON.stringify(body.json) : new Uint8Array(body.raw) }
            : {}),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        const timeout =
          err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
        throw new GoogleApiError(
          timeout ? 'timeout' : 'unavailable',
          `drive: ${timeout ? 'timed out' : 'unreachable'}`,
        );
      }
      if (res.status === 401 && attempt === 0) {
        this.broker.invalidate(auth.employeeId);
        continue;
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        let detail = text.slice(0, 300);
        try {
          const j = JSON.parse(text) as { error?: { message?: string; status?: string } };
          if (j.error?.message) detail = `${j.error.status ?? res.status} ${j.error.message}`;
        } catch {
          // Not JSON: keep the text.
        }
        throw errorForStatus(res.status, detail, 'drive');
      }
      return (res.status === 204 ? {} : await res.json()) as T;
    }
    throw new GoogleApiError('reauth_required', 'drive: token rejected twice');
  }
}
