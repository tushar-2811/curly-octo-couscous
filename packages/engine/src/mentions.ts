import type { ReplyMention, Tx } from '@aiw/db';

/**
 * @mentions in replies, for every channel. The model writes "@Full Name" for people it was
 * told it may mention; the stored reply keeps that readable form with each person's
 * handles (their account per service). At delivery each channel turns "@Full Name" into
 * its own mention: <users/123> in Google Chat, an account mention in a ticket comment,
 * <@U123> in Slack. Channels without mentions (email) get plain names.
 */

export interface Mentionable {
  name: string;
  email: string | null;
  memberId: string | null;
  /** The person's account per service: { google_chat: "users/123", jira: "5b10…" }. */
  handles: Record<string, string>;
}

const MAX_PEOPLE = 12;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Handles of a stored mention, including older replies saved before handles. */
export function handlesOf(m: ReplyMention): Record<string, string> {
  return {
    ...(m.chat_user ? { google_chat: m.chat_user } : {}),
    ...(m.jira_account ? { jira: m.jira_account } : {}),
    ...(m.handles ?? {}),
  };
}

/** Remember a person's account on a service, learnt from a message they sent. */
export async function rememberAccount(
  trx: Tx,
  input: {
    orgId: string;
    provider: string;
    handle: string;
    email: string | null;
    name: string | null;
  },
): Promise<void> {
  const email = input.email?.toLowerCase() ?? null;
  const name = input.name?.slice(0, 200) ?? null;
  await trx
    .insertInto('conversations.people_accounts')
    .values({
      org_id: input.orgId,
      provider: input.provider,
      handle: input.handle,
      email,
      display_name: name,
      updated_at: new Date(),
    })
    .onConflict((oc) =>
      oc
        .columns(['org_id', 'provider', 'handle'])
        .doUpdateSet({ email, display_name: name, updated_at: new Date() }),
    )
    .execute();
}

/**
 * People a reply may @mention: the sender, organization members the answer is about (from
 * the org chart, or named on a ticket), and people known only on the source (a ticket's
 * reporter). Never the employee itself. Each comes with the handles we know for them.
 */
export async function mentionablePeople(
  trx: Tx,
  input: {
    employeeId: string;
    sender: {
      memberId: string | null;
      name: string | null;
      email: string | null;
      /** Their account on the source (provider → id), e.g. a ticket commenter's account. */
      handles?: Record<string, string>;
    };
    memberIds: string[];
    names: string[];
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
    const same = people.find(
      (x) => (p.email && x.email === p.email) || x.name.toLowerCase() === p.name.toLowerCase(),
    );
    if (same) {
      same.handles = { ...p.handles, ...same.handles };
      same.email ??= p.email;
      return;
    }
    if (people.length < MAX_PEOPLE) people.push({ ...p, handles: { ...p.handles } });
  };
  // The sender first: replies in a shared conversation start by mentioning them.
  const senderMember = members.find((m) => m.id === input.sender.memberId);
  const senderName = senderMember?.display_name ?? input.sender.name;
  const senderEmail = senderMember?.email ?? input.sender.email;
  const senderHandles = input.sender.handles ?? {};
  if (senderName && (senderEmail || Object.keys(senderHandles).length > 0)) {
    add({
      name: senderName,
      email: senderEmail?.toLowerCase() ?? null,
      memberId: input.sender.memberId,
      handles: senderHandles,
    });
  }
  for (const m of members) {
    add({
      name: m.display_name,
      email: m.email?.toLowerCase() ?? null,
      memberId: m.id,
      handles: {},
    });
  }
  for (const p of input.extra ?? []) add(p);

  const emails = people.map((p) => p.email).filter((e): e is string => Boolean(e));
  if (emails.length > 0) {
    const known = await trx
      .selectFrom('conversations.people_accounts')
      .select(['email', 'provider', 'handle'])
      .where('email', 'in', emails)
      .orderBy('updated_at')
      .execute();
    for (const k of known) {
      const p = people.find((x) => x.email === k.email);
      if (p) p.handles = { [k.provider]: k.handle, ...p.handles };
    }
  }
  return people;
}

/**
 * Put the mentions in a drafted reply. "@First" becomes "@Full Name" when the first name is
 * unique; in a shared conversation the reply starts by mentioning the sender; where the
 * channel has no mentions the @ is dropped. Returns the body and the people it mentions.
 */
export function applyMentions(
  text: string,
  people: Mentionable[],
  options: {
    /** The channel can @mention people. */
    mentions: boolean;
    /** A shared conversation (a space, a ticket), where the reply starts with the sender. */
    inSpace: boolean;
    senderEmail: string | null;
    /** Who the sender is when there is no email (an account on the source). */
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
  if (!options.mentions) {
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
    .map((p) => ({ name: p.name, email: p.email, handles: p.handles }));
  return { body, mentions };
}

/**
 * Replace each "@Full Name" with a channel's own mention syntax. `render` gets the person
 * and their handles and returns the mention text, or null to leave the name as written.
 */
export function renderMentions(
  body: string,
  mentions: ReplyMention[],
  render: (m: ReplyMention, handles: Record<string, string>) => string | null,
): string {
  let text = body;
  for (const m of [...mentions].sort((a, b) => b.name.length - a.name.length)) {
    const out = render(m, handlesOf(m));
    if (out) text = text.replace(new RegExp(`@${escape(m.name)}\\b`, 'gi'), out);
  }
  return text;
}
