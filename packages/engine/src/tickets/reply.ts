import type { OutboundMessage } from '@aiw/db';
import type { ChannelSender, ReplyTarget } from '../channels/types';
import type { Logger } from '@aiw/logger';
import { handlesOf } from '../mentions';
import type { Inline, RichText, TicketPerson, TicketWriter } from './types';

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A reply as comment text: each "@Name" of someone with a tracker account becomes a real
 * mention, blank lines start a new paragraph, and it ends with who wrote it.
 */
export function replyBody(body: string, people: TicketPerson[], footer: string): RichText {
  const pattern =
    people.length > 0
      ? new RegExp(
          `@(${[...people]
            .sort((a, b) => b.name.length - a.name.length)
            .map((p) => escape(p.name))
            .join('|')})\\b`,
          'gi',
        )
      : null;
  const inline = (line: string): Inline[] => {
    if (!pattern) return line ? [{ text: line }] : [];
    const out: Inline[] = [];
    let last = 0;
    for (const m of line.matchAll(pattern)) {
      const person = people.find((p) => p.name.toLowerCase() === m[1]!.toLowerCase())!;
      if (m.index > last) out.push({ text: line.slice(last, m.index) });
      out.push({ mention: person });
      last = m.index + m[0].length;
    }
    if (last < line.length) out.push({ text: line.slice(last) });
    return out;
  };
  const paragraphs = body
    .trim()
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const content: Inline[] = [];
      p.split('\n').forEach((line, i) => {
        if (i > 0) content.push({ lineBreak: true });
        content.push(...inline(line));
      });
      return content;
    });
  return { paragraphs, footer };
}

/**
 * Post a reply as a comment on the ticket. Trackers have no request id, so each comment is
 * tagged with the reply's id, and a retry first looks for it on the ticket.
 */
export async function sendTicketReply(
  deps: { tracker: TicketWriter; logger: Logger },
  reply: OutboundMessage,
  target: { reply_thread: string | null; employeeName: string; employeeId: string },
): Promise<{ externalId: string; alreadySent: boolean }> {
  const key = target.reply_thread;
  if (!key) throw new Error('The comment has no ticket to reply on');
  const { tracker } = deps;
  const existing = await tracker.listComments(key, 50);
  const earlier = existing.find((c) => c.tag?.outbound_id === reply.id);
  if (earlier) return { externalId: `${key}/comment/${earlier.id}`, alreadySent: true };

  // Mentions: the account we know on this tracker, else found by email.
  const people: TicketPerson[] = [];
  for (const m of reply.mentions) {
    let id = handlesOf(m)[tracker.provider] ?? null;
    if (!id && m.email) {
      try {
        id = (await tracker.findUser(m.email))?.id ?? null;
      } catch (err) {
        deps.logger.warn(
          { err, reply_id: reply.id },
          'could not look up a tracker user to mention',
        );
      }
    }
    if (id) people.push({ id, name: m.name });
  }
  const posted = await tracker.comment(
    key,
    replyBody(reply.body, people, `${target.employeeName} (AI employee)`),
    { employee_id: target.employeeId, outbound_id: reply.id, kind: 'reply' },
  );
  return { externalId: `${key}/comment/${posted.id}`, alreadySent: false };
}

/**
 * A ticket tracker's comment channel sender: replies posted as comments on the ticket,
 * with the replying employee's own account (`tracker` may look it up per reply).
 */
export function ticketCommentSender(
  tracker: TicketWriter | ((target: ReplyTarget) => Promise<TicketWriter | null>),
  logger: Logger,
): ChannelSender {
  return {
    deliver: async (reply, target) => {
      const t = typeof tracker === 'function' ? await tracker(target) : tracker;
      if (!t) {
        throw Object.assign(new Error('This employee has no connected ticket tracker'), {
          code: 'not_connected',
        });
      }
      return sendTicketReply({ tracker: t, logger }, reply, {
        reply_thread: target.reply_thread,
        employeeName: target.employeeName,
        employeeId: target.employeeId,
      });
    },
  };
}
