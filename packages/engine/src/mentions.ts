import type { ReplyMention, Tx } from '@aiw/db';

/**
 * @mentions in replies. The model writes "@Full Name" for people it was told it may mention;
 * the stored reply keeps that readable form, and Chat delivery turns each into a real
 * mention (<users/123>, or <users/email> when the Chat id is not known yet). Email has no
 * mentions, so names are written plainly there.
 */

export interface Mentionable {
  name: string;
  email: string | null;
  chat_user: string | null;
  memberId: string | null;
  /** Jira account id, for mentions in Jira comments. */
  jira_account?: string | null;
}

const MAX_PEOPLE = 12;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Remember a person's Chat user id, learnt from a message they sent. */
export async function rememberChatUser(
  trx: Tx,
  input: { orgId: string; email: string; chatUser: string; name: string | null },
): Promise<void> {
  await trx
    .insertInto('conversations.chat_people')
    .values({
      org_id: input.orgId,
      email: input.email.toLowerCase(),
      chat_user: input.chatUser,
      display_name: input.name?.slice(0, 200) ?? null,
    })
    .onConflict((oc) =>
      oc.columns(['org_id', 'email']).doUpdateSet({
        chat_user: input.chatUser,
        display_name: input.name?.slice(0, 200) ?? null,
        updated_at: new Date(),
      }),
    )
    .execute();
}

/**
 * People a reply may @mention: the sender, and organization members the answer is about
 * (from the org chart, or named on a Jira ticket). Never the employee itself.
 */
export async function mentionablePeople(
  trx: Tx,
  input: {
    employeeId: string;
    sender: {
      memberId: string | null;
      name: string | null;
      email: string | null;
      /** Their account on the source (Jira), so they can be mentioned without an email. */
      externalId?: string | null;
    };
    memberIds: string[];
    names: string[];
    /** People known only on the source, e.g. a ticket's reporter in Jira. */
    extra?: Mentionable[];
  },
): Promise<Mentionable[]> {
  const names = [...new Set(input.names.map((n) => n.trim().toLowerCase()).filter(Boolean))];
  const ids = [...new Set([...input.memberIds, input.sender.memberId].filter(Boolean))] as string[];
  const members =
    ids.length + names.length === 0
      ? []
      : await trx
          .selectFrom('workforce.members')
          .select(['id', 'display_name', 'email'])
          .where('id', '<>', input.employeeId)
          .where('status', 'not in', ['terminated', 'removed'])
          .where((eb) => {
            const ors = [];
            if (ids.length > 0) ors.push(eb('id', 'in', ids));
            for (const n of names) ors.push(eb(eb.fn('lower', ['display_name']), '=', n));
            return eb.or(ors);
          })
          .execute();
  const people: Mentionable[] = [];
  const add = (p: Mentionable) => {
    const key = (p.email ?? p.name).toLowerCase();
    if (people.some((x) => (x.email ?? x.name).toLowerCase() === key)) return;
    if (people.length < MAX_PEOPLE) people.push(p);
  };
  // The sender first: replies in a space start by mentioning them.
  const senderMember = members.find((m) => m.id === input.sender.memberId);
  const senderName = senderMember?.display_name ?? input.sender.name;
  const senderEmail = senderMember?.email ?? input.sender.email;
  if (senderName && (senderEmail || input.sender.externalId)) {
    add({
      name: senderName,
      email: senderEmail?.toLowerCase() ?? null,
      chat_user: null,
      memberId: input.sender.memberId,
      jira_account: input.sender.externalId ?? null,
    });
  }
  for (const m of members) {
    add({
      name: m.display_name,
      email: m.email?.toLowerCase() ?? null,
      chat_user: null,
      memberId: m.id,
    });
  }
  for (const p of input.extra ?? []) {
    const same = people.find((x) => x.name.toLowerCase() === p.name.toLowerCase());
    if (same) same.jira_account ??= p.jira_account ?? null;
    else add(p);
  }
  const emails = people.map((p) => p.email).filter((e): e is string => Boolean(e));
  if (emails.length > 0) {
    const known = await trx
      .selectFrom('conversations.chat_people')
      .select(['email', 'chat_user'])
      .where('email', 'in', emails)
      .execute();
    for (const p of people) p.chat_user = known.find((k) => k.email === p.email)?.chat_user ?? null;
  }
  return people;
}

/**
 * Put the mentions in a drafted reply. "@First" becomes "@Full Name" when the first name is
 * unique; in a shared Chat space the reply always starts by mentioning the sender; in email
 * the @ is dropped. Returns the body and the people it mentions.
 */
export function applyMentions(
  text: string,
  people: Mentionable[],
  options: {
    channel: 'chat' | 'email' | 'jira';
    inSpace: boolean;
    senderEmail: string | null;
    /** Who the sender is when there is no email (a Jira account). */
    senderName?: string | null;
  },
): { body: string; mentions: ReplyMention[] } {
  let body = text;
  const firsts = new Map<string, number>();
  for (const p of people) {
    const f = p.name.split(/\s+/)[0]!.toLowerCase();
    firsts.set(f, (firsts.get(f) ?? 0) + 1);
  }
  for (const p of [...people].sort((a, b) => b.name.length - a.name.length)) {
    const first = p.name.split(/\s+/)[0]!;
    if (first !== p.name && firsts.get(first.toLowerCase()) === 1) {
      // "@Chirag" (not already "@Chirag Dubey") → "@Chirag Dubey".
      body = body.replace(
        new RegExp(
          `@${escape(first)}(?!\\s+${escape(p.name.slice(first.length).trim())})\\b`,
          'gi',
        ),
        `@${p.name}`,
      );
    }
  }
  if (options.channel === 'email') {
    for (const p of people) body = body.replace(new RegExp(`@${escape(p.name)}\\b`, 'gi'), p.name);
    return { body, mentions: [] };
  }
  const sender =
    people.find((p) => p.email && p.email === options.senderEmail) ??
    (options.senderName ? people.find((p) => p.name === options.senderName) : undefined);
  if (options.inSpace && sender && !new RegExp(`@${escape(sender.name)}\\b`, 'i').test(body)) {
    body = `@${sender.name} ${body}`;
  }
  const mentions = people
    .filter((p) => new RegExp(`@${escape(p.name)}\\b`, 'i').test(body))
    .map((p) => ({
      name: p.name,
      email: p.email,
      chat_user: p.chat_user,
      ...(p.jira_account ? { jira_account: p.jira_account } : {}),
    }));
  return { body, mentions };
}

/** The Chat text for a reply: each "@Full Name" becomes a real mention. */
export function chatMentionText(body: string, mentions: ReplyMention[]): string {
  let text = body;
  for (const m of [...mentions].sort((a, b) => b.name.length - a.name.length)) {
    const user = m.chat_user ?? (m.email ? `users/${m.email}` : null);
    if (!user) continue;
    text = text.replace(new RegExp(`@${escape(m.name)}\\b`, 'gi'), `<${user}>`);
  }
  return text;
}
