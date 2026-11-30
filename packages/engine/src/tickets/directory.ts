import { asApp, sql, withTenant, type Database, type Kysely } from '@aiw/db';
import type { Logger } from '@aiw/logger';
import { readSecret, type SecretBox } from '@aiw/platform';
import { JiraCloudClient } from './jira';
import type { TicketWriter } from './types';

/**
 * Each AI employee's ticket tracker, built from the database: the organization's tool
 * (where it is, allowed projects) and the employee's own account on it (credential
 * decrypted here, never stored in memory longer than the client). Clients are reused until
 * the connection changes. Replaces the deployment-wide JIRA_* settings.
 */

export interface EmployeeTickets {
  toolId: string;
  tracker: TicketWriter;
  /** May comment on, move and take tickets when asked. */
  canAct: boolean;
  /** Reads and answers comments that mention it. */
  answerComments: boolean;
}

/** Builds a tracker for a tool kind; tests pass fakes. */
export type TrackerFactory = (input: {
  kind: string;
  baseUrl: string;
  projects: string[];
  accountEmail: string;
  secret: string;
}) => TicketWriter | null;

export const defaultTrackers: TrackerFactory = (input) =>
  input.kind === 'jira'
    ? new JiraCloudClient({
        baseUrl: input.baseUrl,
        email: input.accountEmail,
        apiToken: input.secret,
        projects: input.projects,
      })
    : null;

/** The tool kinds the directory can build today. */
const KINDS = ['jira'];

export class TicketDirectory {
  private readonly cache = new Map<string, { version: string; tickets: EmployeeTickets }>();

  constructor(
    private readonly deps: {
      db: Kysely<Database>;
      secrets: SecretBox;
      logger: Logger;
      create?: TrackerFactory;
    },
  ) {}

  /** The employee's connected tracker, or null when it has none (or it stopped working). */
  async forEmployee(orgId: string, employeeId: string): Promise<EmployeeTickets | null> {
    const row = await withTenant(this.deps.db, orgId, (trx) =>
      trx
        .selectFrom('workforce.employee_tools as t')
        .innerJoin('workforce.integrations as i', 'i.id', 't.integration_id')
        .select([
          't.id',
          't.kind',
          't.account_email',
          't.credential_ref',
          't.can_act',
          't.answer_comments',
          't.updated_at',
          'i.base_url',
          'i.settings',
          'i.updated_at as integration_updated_at',
        ])
        .where('t.member_id', '=', employeeId)
        .where('t.status', '=', 'connected')
        .where('t.kind', 'in', KINDS)
        .orderBy('t.created_at', 'desc')
        .executeTakeFirst(),
    );
    if (!row || !row.credential_ref || !row.account_email) return null;
    const version = `${row.id}:${new Date(row.updated_at).getTime()}:${new Date(row.integration_updated_at).getTime()}`;
    const hit = this.cache.get(employeeId);
    if (hit?.version === version) return hit.tickets;

    const secret = await withTenant(this.deps.db, orgId, (trx) =>
      readSecret(trx, this.deps.secrets, row.credential_ref!),
    );
    if (!secret) {
      this.deps.logger.warn(
        { employee_id: employeeId, tool_id: row.id },
        'tool credential is missing',
      );
      return null;
    }
    const tracker = (this.deps.create ?? defaultTrackers)({
      kind: row.kind,
      baseUrl: row.base_url,
      projects: row.settings.projects ?? [],
      accountEmail: row.account_email,
      secret,
    });
    if (!tracker) return null;
    const tickets: EmployeeTickets = {
      toolId: row.id,
      tracker,
      canAct: row.can_act,
      answerComments: row.answer_comments,
    };
    this.cache.set(employeeId, { version, tickets });
    return tickets;
  }

  /**
   * Who reads ticket comments, grouped by organization and tool: each group is polled once,
   * with the first employee's account, for the employees in it.
   */
  async commentReaders(): Promise<
    { orgId: string; integrationId: string; employeeIds: string[]; tracker: TicketWriter }[]
  > {
    const rows = await asApp(this.deps.db, async (trx) => {
      const r = await sql<{ org_id: string; integration_id: string; member_id: string }>`
        select org_id, integration_id, member_id from app.ticket_comment_readers()
      `.execute(trx);
      return r.rows;
    });
    const groups = new Map<
      string,
      { orgId: string; integrationId: string; employeeIds: string[] }
    >();
    for (const r of rows) {
      const key = `${r.org_id}:${r.integration_id}`;
      const g = groups.get(key) ?? {
        orgId: r.org_id,
        integrationId: r.integration_id,
        employeeIds: [],
      };
      g.employeeIds.push(r.member_id);
      groups.set(key, g);
    }
    const out = [];
    for (const g of groups.values()) {
      for (const id of g.employeeIds) {
        const t = await this.forEmployee(g.orgId, id).catch(() => null);
        if (t) {
          out.push({ ...g, tracker: t.tracker });
          break;
        }
      }
    }
    return out;
  }
}
