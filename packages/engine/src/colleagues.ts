import {
  asApp,
  sql,
  withTenant,
  type ColleagueQuestion,
  type Database,
  type Kysely,
  type Tx,
} from '@aiw/db';
import type { Logger } from '@aiw/logger';

/**
 * Asking a colleague. When an AI employee can't answer something and a colleague (a person or
 * another AI employee) is the one who would know, it asks them in a direct Google Chat, tells
 * the person waiting that it's checking, and passes the answer on when it comes. All automatic,
 * within fixed limits: no one approves a question.
 */

/** Questions an employee may have waiting for an answer at once. */
export const MAX_OPEN_QUESTIONS = 3;
/** Questions an employee may ask the same colleague in a day. */
export const MAX_PER_COLLEAGUE_PER_DAY = 5;
/** After this long without an answer, the person waiting is told and the question closes. */
export const ANSWER_WAIT_MINUTES = 4 * 60;
/** Halfway through the wait, the colleague is reminded once in the same chat. */
export const REMIND_AFTER_MINUTES = ANSWER_WAIT_MINUTES / 2;
/** How many colleagues the reply model is offered, at most. */
const MAX_OFFERED = 40;

const CHAT_SEND_SCOPE = 'https://www.googleapis.com/auth/chat.messages.create';

export interface Colleague {
  id: string;
  name: string;
  title: string | null;
  ai: boolean;
  /** Their Google account: where the direct chat goes. */
  email: string;
  /** Repositories they write code in (AI employees). */
  repos: string[];
}

/** "Vinay (Backend engineer, AI employee)": how a colleague is listed to the reply model. */
export const colleagueLabel = (c: Colleague) =>
  `${c.name} (${[c.title, c.ai ? 'AI employee' : null].filter(Boolean).join(', ') || 'colleague'})` +
  (c.repos.length > 0 ? `: works on ${c.repos.join(', ')}` : '');

/**
 * Who the employee may ask now, and why no one when it can't: it needs its Google account
 * with Chat, is under its limits, and is not itself answering a colleague's question (no
 * chains of questions). Never itself or the person it is replying to.
 */
export async function askableColleagues(
  trx: Tx,
  input: {
    employeeId: string;
    /** The person whose message it is answering. */
    senderMemberId: string | null;
    /** Where that message was: a question asked of it there can't be passed on. */
    spaceName: string | null;
  },
): Promise<{ colleagues: Colleague[]; why: string | null }> {
  const chat = await trx
    .selectFrom('workforce.external_identities')
    .select(['id', 'email_address'])
    .where('member_id', '=', input.employeeId)
    .where('provider', '=', 'google_workspace')
    .where('connection_status', '=', 'connected')
    .where(sql<boolean>`${CHAT_SEND_SCOPE} = any(granted_scopes)`)
    .executeTakeFirst();
  if (!chat) return { colleagues: [], why: 'no Google account with Chat' };
  const domain = (chat.email_address ?? '').split('@')[1]?.toLowerCase() ?? '';
  if (!domain) return { colleagues: [], why: 'no Google account with Chat' };

  if (input.senderMemberId && input.spaceName) {
    const askedOfMe = await askedOf(trx, {
      askerId: input.senderMemberId,
      colleagueId: input.employeeId,
      spaceName: input.spaceName,
    });
    if (askedOfMe) return { colleagues: [], why: 'answering a colleague’s question' };
  }

  const open = await trx
    .selectFrom('conversations.colleague_questions')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('employee_id', '=', input.employeeId)
    .where('status', '=', 'open')
    .executeTakeFirstOrThrow();
  if (Number(open.n) >= MAX_OPEN_QUESTIONS) {
    return { colleagues: [], why: `${MAX_OPEN_QUESTIONS} questions already waiting` };
  }

  // Colleagues asked too often today are left out.
  const busy = await trx
    .selectFrom('conversations.colleague_questions')
    .select('colleague_id')
    .where('employee_id', '=', input.employeeId)
    .where('created_at', '>', new Date(Date.now() - 86_400_000))
    .groupBy('colleague_id')
    .having((eb) => eb.fn.countAll(), '>=', MAX_PER_COLLEAGUE_PER_DAY)
    .execute();
  const skip = new Set([
    input.employeeId,
    ...(input.senderMemberId ? [input.senderMemberId] : []),
    ...busy.map((b) => b.colleague_id),
  ]);

  // People by their own email; AI employees by their linked Google account.
  const rows = await trx
    .selectFrom('workforce.members as m')
    .leftJoin('workforce.external_identities as i', (j) =>
      j
        .onRef('i.member_id', '=', 'm.id')
        .on('i.provider', '=', 'google_workspace')
        .on('i.connection_status', '=', 'connected'),
    )
    .select(['m.id', 'm.display_name', 'm.title', 'm.type', 'm.email', 'i.email_address'])
    .where('m.status', 'not in', ['deactivated', 'suspended', 'terminated', 'draft'])
    .orderBy('m.type')
    .orderBy('m.display_name')
    .limit(MAX_OFFERED + skip.size)
    .execute();
  const colleagues = rows
    .filter((r) => !skip.has(r.id))
    .map((r) => ({
      id: r.id,
      name: r.display_name,
      title: r.title,
      ai: r.type === 'ai',
      email: (r.type === 'ai' ? r.email_address : r.email) ?? '',
      repos: [] as string[],
    }))
    // Only colleagues in its own Google Workspace: Chat can't reach others.
    .filter((c) => c.email.toLowerCase().endsWith(`@${domain}`))
    .slice(0, MAX_OFFERED);
  // What each works on, so the one who owns a repository is the one asked about it.
  if (colleagues.length > 0) {
    const repos = await trx
      .selectFrom('workforce.employee_repos')
      .select(['member_id', 'repo'])
      .where(
        'member_id',
        'in',
        colleagues.map((c) => c.id),
      )
      .orderBy('repo')
      .execute();
    for (const c of colleagues)
      c.repos = repos.filter((r) => r.member_id === c.id).map((r) => r.repo);
  }
  return { colleagues, why: colleagues.length === 0 ? 'no colleague to ask' : null };
}

/** An open question the asker put to the colleague in that chat (it is being answered there). */
export async function askedOf(
  trx: Tx,
  input: { askerId: string; colleagueId: string; spaceName: string },
): Promise<ColleagueQuestion | null> {
  return (
    (await trx
      .selectFrom('conversations.colleague_questions')
      .selectAll()
      .where('employee_id', '=', input.askerId)
      .where('colleague_id', '=', input.colleagueId)
      .where('space_name', '=', input.spaceName)
      .where('status', '=', 'open')
      .orderBy('created_at', 'desc')
      .executeTakeFirst()) ?? null
  );
}

/** Record a question with the 'ask' message that carries it. */
export async function recordQuestion(
  trx: Tx,
  input: {
    orgId: string;
    employeeId: string;
    colleagueId: string;
    messageId: string;
    outboundId: string;
    question: string;
  },
): Promise<ColleagueQuestion> {
  return trx
    .insertInto('conversations.colleague_questions')
    .values({
      org_id: input.orgId,
      employee_id: input.employeeId,
      colleague_id: input.colleagueId,
      message_id: input.messageId,
      outbound_id: input.outboundId,
      question: input.question.slice(0, 2000),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

/** Close a question: answered (with the answer), expired or failed (with why). */
export async function closeQuestion(
  trx: Tx,
  id: string,
  outcome:
    | { status: 'answered'; answerMessageId: string; answer: string }
    | { status: 'expired' }
    | { status: 'failed'; error: string },
): Promise<void> {
  await trx
    .updateTable('conversations.colleague_questions')
    .set({
      status: outcome.status,
      ...(outcome.status === 'answered'
        ? { answer_message_id: outcome.answerMessageId, answer: outcome.answer.slice(0, 8000) }
        : {}),
      ...(outcome.status === 'failed' ? { error: outcome.error.slice(0, 500) } : {}),
      updated_at: new Date(),
    })
    .where('id', '=', id)
    .where('status', '=', 'open')
    .execute();
}

/** Questions unanswered for longer than the wait, in every organization. */
export async function overdueQuestions(
  db: Kysely<Database>,
  minutes = ANSWER_WAIT_MINUTES,
  max = 50,
): Promise<{ org_id: string; question_id: string }[]> {
  return asApp(db, async (trx) => {
    const r = await sql<{ org_id: string; question_id: string }>`
      select org_id, question_id from app.overdue_colleague_questions(${minutes}, ${max})
    `.execute(trx);
    return r.rows;
  });
}

/** Questions asked longer ago than `minutes`, not answered or reminded yet, in every organization. */
export async function questionsToRemind(
  db: Kysely<Database>,
  minutes = REMIND_AFTER_MINUTES,
  max = 50,
): Promise<{ org_id: string; question_id: string }[]> {
  return asApp(db, async (trx) => {
    const r = await sql<{ org_id: string; question_id: string }>`
      select org_id, question_id from app.colleague_questions_to_remind(${minutes}, ${max})
    `.execute(trx);
    return r.rows;
  });
}

/**
 * Queue one reminder to the colleague, in the direct chat the question went to. Returns the
 * reminder message to send; null when the question was answered, closed or already reminded.
 */
export async function queueReminder(
  deps: { db: Kysely<Database>; logger: Logger },
  orgId: string,
  questionId: string,
): Promise<{ reminderId: string } | null> {
  return withTenant(deps.db, orgId, async (trx) => {
    // Claim it first: one reminder per question, even when two sweeps overlap.
    const claimed = await trx
      .updateTable('conversations.colleague_questions')
      .set({ reminded_at: new Date(), updated_at: new Date() })
      .where('id', '=', questionId)
      .where('status', '=', 'open')
      .where('reminded_at', 'is', null)
      .returning('id')
      .executeTakeFirst();
    if (!claimed) return null;
    const q = await trx
      .selectFrom('conversations.colleague_questions as q')
      .innerJoin('workforce.members as c', 'c.id', 'q.colleague_id')
      .innerJoin('conversations.inbound_messages as m', 'm.id', 'q.message_id')
      .select(['q.id', 'q.employee_id', 'q.message_id', 'q.question', 'c.display_name', 'm.source'])
      .where('q.id', '=', questionId)
      .executeTakeFirstOrThrow();
    const first = q.display_name.split(/\s+/)[0] ?? q.display_name;
    const question = q.question.length > 300 ? `${q.question.slice(0, 297)}...` : q.question;
    const reminder = await trx
      .insertInto('conversations.outbound_messages')
      .values({
        org_id: orgId,
        employee_id: q.employee_id,
        in_reply_to: q.message_id,
        kind: 'ask',
        body: `Hi ${first}, following up on my question from earlier: "${question}" Someone is waiting on the answer, so even a short reply helps.`,
        status: q.source === 'simulated' ? 'draft' : 'queued',
        answered: 'no',
        sources: '[]',
        model: null,
        latency_ms: null,
        input_tokens: null,
        output_tokens: null,
        error_code: null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx
      .updateTable('conversations.colleague_questions')
      .set({ reminder_outbound_id: reminder.id })
      .where('id', '=', q.id)
      .execute();
    deps.logger.info(
      { question_id: q.id, colleague: q.display_name },
      'no answer from the colleague yet: reminding them',
    );
    return { reminderId: reminder.id };
  });
}

/**
 * Tell the person waiting that a colleague hasn't answered (or couldn't be reached), as a later
 * message in their conversation, and close the question. Returns the update to send, if any.
 */
export async function giveUpOnQuestion(
  deps: { db: Kysely<Database>; logger: Logger },
  orgId: string,
  questionId: string,
  outcome: { status: 'expired' } | { status: 'failed'; error: string },
): Promise<{ updateId: string; messageId: string } | null> {
  return withTenant(deps.db, orgId, async (trx) => {
    const q = await trx
      .selectFrom('conversations.colleague_questions as q')
      .innerJoin('workforce.members as c', 'c.id', 'q.colleague_id')
      .innerJoin('conversations.inbound_messages as m', 'm.id', 'q.message_id')
      .select(['q.id', 'q.status', 'q.employee_id', 'q.message_id', 'c.display_name', 'm.source'])
      .where('q.id', '=', questionId)
      .executeTakeFirst();
    if (!q || q.status !== 'open') return null;
    await closeQuestion(trx, q.id, outcome);
    const first = q.display_name.split(/\s+/)[0] ?? q.display_name;
    const body =
      outcome.status === 'expired'
        ? `${first} hasn't got back to me yet, so I still don't have an answer for you. It might be quicker to ask ${first} directly.`
        : `I couldn't reach ${first} just now, so I don't have an answer for you yet. It might be quicker to ask ${first} directly.`;
    const update = await trx
      .insertInto('conversations.outbound_messages')
      .values({
        org_id: orgId,
        employee_id: q.employee_id,
        in_reply_to: q.message_id,
        kind: 'update',
        body,
        status: q.source === 'simulated' ? 'draft' : 'queued',
        answered: 'no',
        sources: '[]',
        model: null,
        latency_ms: null,
        input_tokens: null,
        output_tokens: null,
        error_code: null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    deps.logger.info(
      { question_id: q.id, status: outcome.status, colleague: q.display_name },
      outcome.status === 'expired'
        ? 'no answer from the colleague in time: told the person waiting'
        : 'could not ask the colleague: told the person waiting',
    );
    return { updateId: update.id, messageId: q.message_id };
  });
}

/** Where a question goes: the colleague's Google account, and the chat once it is known. */
export async function questionTarget(
  trx: Tx,
  outboundId: string,
): Promise<{
  questionId: string;
  email: string | null;
  name: string;
  spaceName: string | null;
  /** The message is the reminder, not the question itself. */
  reminder: boolean;
} | null> {
  const q = await trx
    .selectFrom('conversations.colleague_questions as q')
    .innerJoin('workforce.members as c', 'c.id', 'q.colleague_id')
    .leftJoin('workforce.external_identities as i', (j) =>
      j
        .onRef('i.member_id', '=', 'c.id')
        .on('i.provider', '=', 'google_workspace')
        .on('i.connection_status', '=', 'connected'),
    )
    .select([
      'q.id',
      'q.space_name',
      'q.outbound_id',
      'c.display_name',
      'c.type',
      'c.email',
      'i.email_address',
    ])
    .where((eb) =>
      eb.or([eb('q.outbound_id', '=', outboundId), eb('q.reminder_outbound_id', '=', outboundId)]),
    )
    .executeTakeFirst();
  if (!q) return null;
  return {
    questionId: q.id,
    email: (q.type === 'ai' ? q.email_address : q.email) ?? null,
    name: q.display_name,
    spaceName: q.space_name,
    reminder: q.outbound_id !== outboundId,
  };
}

/** The question went out: remember the chat it is in, where the answer will come. */
export async function questionSent(trx: Tx, outboundId: string, chatMessage: string) {
  const space = chatMessage.split('/messages/')[0] ?? null;
  await trx
    .updateTable('conversations.colleague_questions')
    .set({ space_name: space, asked_at: new Date(), updated_at: new Date() })
    .where('outbound_id', '=', outboundId)
    .where('asked_at', 'is', null)
    .execute();
}
