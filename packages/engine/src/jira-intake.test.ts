import { Writable } from 'node:stream';
import { createDb, createMigrator, withTenant, type Member, type OutboundMessage } from '@aiw/db';
import { createLogger } from '@aiw/logger';
import type { ActorContext } from '@aiw/platform';
import { addPerson, hireEmployee, registerOrganization } from '@aiw/workforce';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sendQueuedReplies } from './google/delivery';
import {
  OWN_COMMENT_PROPERTY,
  type AdfNode,
  type JiraFeed,
  type JiraRawComment,
  type JiraWriter,
} from './jira';
import { addressedEmployees, isOwnComment, pollJiraComments } from './jira-intake';
import { replyAdf } from './jira-reply';

const url = process.env.TEST_DATABASE_URL;
const silent = createLogger({
  service: 'test',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});
const adf = (text: string) => ({
  type: 'doc',
  version: 1,
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});

/** A fake Jira site: tickets with comments; posting a comment adds it. */
class FakeJira implements JiraFeed, JiraWriter {
  readonly site = 'example.atlassian.net';
  comments = new Map<string, JiraRawComment[]>();
  posted: { key: string; body: AdfNode; properties: Record<string, unknown> }[] = [];
  allows = (key: string) => key.startsWith('PF-');
  async recentlyUpdated() {
    return [...this.comments.keys()].map((key) => ({ key, summary: `Summary of ${key}` }));
  }
  async listComments(key: string) {
    return [...(this.comments.get(key) ?? [])].reverse();
  }
  async comment(key: string, body: AdfNode, properties: Record<string, unknown> = {}) {
    const id = `c${this.posted.length + 100}`;
    this.posted.push({ key, body, properties });
    this.add(key, { id, created: new Date().toISOString(), author: null, body, properties });
    return { id };
  }
  add(key: string, c: JiraRawComment) {
    this.comments.set(key, [...(this.comments.get(key) ?? []), c]);
  }
  async myself() {
    return { accountId: 'acc-token', displayName: 'Token', email: null };
  }
  async findUser() {
    return null;
  }
  async transitions() {
    return [];
  }
  async transition() {}
  async assign() {}
}

describe('jira intake rules', () => {
  const employees = [{ id: 'e1', display_name: 'Nova', email: 'nova@co.test' }];
  it('finds who a comment addresses, by name or @mention', () => {
    expect(addressedEmployees('@Nova can you check this?', employees)).toHaveLength(1);
    expect(addressedEmployees('Nova, thoughts?', employees)).toHaveLength(1);
    expect(addressedEmployees('Novak said hi', employees)).toEqual([]);
  });

  it('never reads its own comments: tagged, or signed by an AI employee', () => {
    const base = { id: '1', created: '', author: null, body: null };
    expect(isOwnComment({ ...base, properties: { [OWN_COMMENT_PROPERTY]: {} } }, 'x')).toBe(true);
    expect(isOwnComment({ ...base, properties: {} }, 'Done.\nNova (AI employee)')).toBe(true);
    expect(
      isOwnComment(
        { ...base, properties: {} },
        'Moved.\nNova (AI employee), asked by Mia in Google Chat',
      ),
    ).toBe(true);
    expect(isOwnComment({ ...base, properties: {} }, 'Nova please look')).toBe(false);
  });

  it('turns @names into real Jira mentions and signs the comment', () => {
    const doc = replyAdf(
      '@Mia Wong it is in review.\nSee @Raj.\n\nThanks',
      [
        { name: 'Mia Wong', accountId: 'acc-mia' },
        { name: 'Raj', accountId: 'acc-raj' },
      ],
      'Nova (AI employee)',
    );
    expect(doc.content![0]!.content).toEqual([
      { type: 'mention', attrs: { id: 'acc-mia', text: '@Mia Wong' } },
      { type: 'text', text: ' it is in review.' },
      { type: 'hardBreak' },
      { type: 'text', text: 'See ' },
      { type: 'mention', attrs: { id: 'acc-raj', text: '@Raj' } },
      { type: 'text', text: '.' },
    ]);
    expect(doc.content![1]!.content).toEqual([{ type: 'text', text: 'Thanks' }]);
    expect(doc.content![2]!.content![0]).toMatchObject({
      text: 'Nova (AI employee)',
      marks: [{ type: 'em' }],
    });
  });
});

describe.skipIf(!url)('jira intake', () => {
  const db = createDb({ connectionString: url ?? 'postgres://unused', logger: silent });
  const run = Date.now().toString(36);
  const domain = `jintake-${run}.test`;
  const jira = new FakeJira();
  let admin: Member;
  let nova: Member;
  let mia: Member;
  let ctx: ActorContext;
  const now = new Date();
  const ago = (min: number) => new Date(now.getTime() - min * 60_000).toISOString();
  const author = (name: string, accountId: string) => ({
    accountId,
    displayName: name,
    email: null,
  });

  beforeAll(async () => {
    const up = await createMigrator(db as never).migrateToLatest();
    if (up.error) throw up.error;
    const reg = await registerOrganization(db, {
      subject: `test:jintake-${run}`,
      email: `owner@${domain}`,
      displayName: 'Owner',
      orgName: 'Jira Intake Co',
      domain,
      requestId: 'req-setup',
    });
    admin = reg.member;
    ctx = { orgId: reg.organization.id, actorMemberId: admin.id, requestId: 'req-test' };
    mia = await withTenant(db, ctx.orgId, (trx) =>
      addPerson(trx, ctx, admin, {
        displayName: 'Mia Wong',
        email: `mia@${domain}`,
        title: null,
        role: 'member',
        orgUnitId: null,
        managerId: null,
      }),
    );
    nova = await withTenant(db, ctx.orgId, (trx) =>
      hireEmployee(trx, ctx, admin, {
        displayName: 'Nova',
        roleKey: 'frontend_engineer',
        title: null,
        orgUnitId: null,
        managerId: null,
        instructions: '',
        email: `nova@${domain}`,
      }),
    );
  });
  afterAll(() => db.destroy());

  it('stores new comments that address the employee, once, and skips the rest', async () => {
    jira.add('PF-1', {
      id: '1',
      created: ago(30),
      author: author('Mia Wong', 'acc-mia'),
      body: adf('@Nova old question'),
      properties: {},
    });
    jira.add('PF-1', {
      id: '2',
      created: ago(3),
      author: author('Mia Wong(Product-Delhi)', 'acc-mia'),
      body: adf('@Nova what is left on this ticket?'),
      properties: {},
    });
    jira.add('PF-1', {
      id: '3',
      created: ago(2),
      author: author('Raj', 'acc-raj'),
      body: adf('Deployed to staging'),
      properties: {},
    });
    jira.add('PF-1', {
      id: '4',
      created: ago(1),
      author: author('Tushar', 'acc-token'),
      body: adf('Nova will look'),
      properties: { [OWN_COMMENT_PROPERTY]: { kind: 'reply' } },
    });
    jira.add('QA-9', {
      id: '5',
      created: ago(1),
      author: author('Raj', 'acc-raj'),
      body: adf('Nova?'),
      properties: {},
    });

    const first = await pollJiraComments({ db, feed: jira, logger: silent }, ctx.orgId, now);
    expect(first.messageIds).toHaveLength(1);
    const stored = await withTenant(db, ctx.orgId, (trx) =>
      trx
        .selectFrom('conversations.inbound_messages')
        .selectAll()
        .where('id', '=', first.messageIds[0]!)
        .executeTakeFirstOrThrow(),
    );
    expect(stored).toMatchObject({
      source: 'jira',
      external_id: 'PF-1/comment/2',
      thread_key: 'jira:PF-1',
      reply_thread: 'PF-1',
      space_type: 'space',
      space_display_name: 'PF-1: Summary of PF-1',
      sender_member_id: mia.id,
      sender_name: 'Mia Wong',
      sender_external_id: 'acc-mia',
      body: '@Nova what is left on this ticket?',
      mentions: [`nova@${domain}`],
      conversation_key: 'thread:jira:PF-1',
    });

    // Read again: nothing new.
    const again = await pollJiraComments(
      { db, feed: jira, logger: silent },
      ctx.orgId,
      new Date(now.getTime() + 60_000),
    );
    expect(again.messageIds).toEqual([]);
  });

  it('answers with a tagged Jira comment that @mentions the sender, exactly once', async () => {
    const inbound = await withTenant(db, ctx.orgId, (trx) =>
      trx
        .selectFrom('conversations.inbound_messages')
        .select('id')
        .where('employee_id', '=', nova.id)
        .where('external_id', '=', 'PF-1/comment/2')
        .executeTakeFirstOrThrow(),
    );
    const reply: OutboundMessage = await withTenant(db, ctx.orgId, (trx) =>
      trx
        .insertInto('conversations.outbound_messages')
        .values({
          org_id: ctx.orgId,
          employee_id: nova.id,
          in_reply_to: inbound.id,
          kind: 'reply',
          body: '@Mia Wong only the QA sign-off is left.',
          status: 'queued',
          answered: 'yes',
          sources: '[]',
          model: null,
          latency_ms: null,
          input_tokens: null,
          output_tokens: null,
          error_code: null,
          mentions: JSON.stringify([
            { name: 'Mia Wong', email: `mia@${domain}`, chat_user: null, jira_account: 'acc-mia' },
          ]),
        })
        .returningAll()
        .executeTakeFirstOrThrow(),
    );
    const deps = { db, google: null, jira, logger: silent };
    expect(await sendQueuedReplies(deps, ctx.orgId, inbound.id)).toEqual({ sent: 1, failed: 0 });
    const posted = jira.posted.at(-1)!;
    expect(posted.key).toBe('PF-1');
    expect(posted.properties[OWN_COMMENT_PROPERTY]).toEqual({
      employee_id: nova.id,
      outbound_id: reply.id,
      kind: 'reply',
    });
    expect(posted.body.content![0]!.content![0]).toEqual({
      type: 'mention',
      attrs: { id: 'acc-mia', text: '@Mia Wong' },
    });
    expect(JSON.stringify(posted.body)).toContain('Nova (AI employee)');

    // A retry after the post: it finds its own comment instead of posting again.
    await withTenant(db, ctx.orgId, (trx) =>
      trx
        .updateTable('conversations.outbound_messages')
        .set({ status: 'queued' })
        .where('id', '=', reply.id)
        .execute(),
    );
    const count = jira.posted.length;
    expect(await sendQueuedReplies(deps, ctx.orgId, inbound.id)).toEqual({ sent: 1, failed: 0 });
    expect(jira.posted).toHaveLength(count);

    // Its own reply is never read back as a message.
    const after = await pollJiraComments(
      { db, feed: jira, logger: silent },
      ctx.orgId,
      new Date(Date.now() + 120_000),
    );
    expect(after.messageIds).toEqual([]);
  });
});
