import type { InboundMessage, Tx } from '@aiw/db';

/** One earlier line of the conversation, oldest first. */
export interface ContextLine {
  sender: string;
  text: string;
  at: Date;
  /** Written by the employee (one of its replies). */
  fromEmployee: boolean;
}

/** Earlier messages the model reads with each new one, and how far back. */
export const MAX_MESSAGES = 40;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const SNIPPET = 1000;

const clip = (t: string) => (t.length > SNIPPET ? `${t.slice(0, SNIPPET)}…` : t);

/**
 * What came just before this message in the same conversation, so "this ticket" or "it"
 * can be understood: the same thread when there is one, otherwise the same space, or the
 * same direct conversation with this sender: the last 40 messages of the last day. Includes
 * the employee's own replies that went out. Only the conversation itself, so nothing
 * crosses spaces. `exclude`: messages read as part of this one (sent in a burst).
 */
export async function loadConversation(
  trx: Tx,
  message: InboundMessage,
  employee: { id: string; name: string },
  exclude: string[] = [],
): Promise<ContextLine[]> {
  const since = new Date(new Date(message.received_at).getTime() - WINDOW_MS);
  let query = trx
    .selectFrom('conversations.inbound_messages')
    .select(['id', 'sender_name', 'sender_email', 'sender_member_id', 'body', 'received_at'])
    .where('employee_id', '=', employee.id)
    .where('id', '<', message.id)
    .where('received_at', '>=', since);
  if (exclude.length > 0) query = query.where('id', 'not in', exclude);
  if (message.thread_key) {
    query = query.where('thread_key', '=', message.thread_key);
  } else if (message.space_type === 'direct') {
    query = query.where('space_type', '=', 'direct');
    query = message.sender_member_id
      ? query.where('sender_member_id', '=', message.sender_member_id)
      : query.where('sender_email', '=', message.sender_email ?? '');
  } else if (message.space_name) {
    query = query.where('space_name', '=', message.space_name);
  } else {
    return [];
  }
  const earlier = (await query.orderBy('id', 'desc').limit(MAX_MESSAGES).execute()).reverse();
  if (earlier.length === 0) return [];

  const replies = await trx
    .selectFrom('conversations.outbound_messages')
    .select(['in_reply_to', 'body', 'created_at'])
    .where(
      'in_reply_to',
      'in',
      earlier.map((m) => m.id),
    )
    .where('kind', '=', 'reply')
    // Only what was sent (or will be): not failed ones, nor ones held for a newer message.
    .where('status', 'in', ['draft', 'queued', 'sent'])
    .execute();

  const lines: ContextLine[] = [];
  for (const m of earlier) {
    lines.push({
      sender: m.sender_name ?? m.sender_email ?? 'Someone',
      text: clip(m.body),
      at: new Date(m.received_at),
      fromEmployee: m.sender_member_id === employee.id,
    });
    for (const r of replies.filter((x) => x.in_reply_to === m.id)) {
      lines.push({
        sender: employee.name,
        text: clip(r.body),
        at: new Date(r.created_at),
        fromEmployee: true,
      });
    }
  }
  return lines;
}

/** A line of the conversation as the prompts show it. */
export interface PromptLine {
  sender: string;
  text: string;
  at?: Date | null;
  /** Written by the employee itself. */
  you?: boolean;
}

export const toPromptLines = (lines: ContextLine[]): PromptLine[] =>
  lines.map((l) => ({ sender: l.sender, text: l.text, at: l.at, you: l.fromEmployee }));

const stamp = (d: Date) => d.toISOString().slice(0, 16).replace('T', ' ');

/**
 * The conversation so far, for a prompt: who the employee is, who the others are, and that
 * the new message continues it, so the model reads them together.
 */
export function conversationBlock(employeeName: string, lines: PromptLine[]): string {
  if (lines.length === 0) {
    return 'Conversation so far: no earlier messages here in the last day. The new message starts it.';
  }
  const body = lines
    .map(
      (l) =>
        `- ${l.at ? `[${stamp(l.at)} UTC] ` : ''}${l.sender}${l.you ? ' (you)' : ''}: ${l.text}`,
    )
    .join('\n');
  return [
    `Conversation so far (oldest first, the last ${lines.length} message${lines.length === 1 ? '' : 's'} here). You are ${employeeName}, an AI employee. Lines marked (you) are what you said; every other line is a real colleague, a person you work with. The new message below continues this conversation: read it together with everything before it, and plan from all of it, not from the new message alone. "It", "this" and "that ticket" point back to what was said here.`,
    `<conversation>\n${body}\n</conversation>`,
  ].join('\n');
}
