import type { OutboundMessage, ReplyMention } from '@aiw/db';
import type { Logger } from '@aiw/logger';
import { OWN_COMMENT_PROPERTY, type AdfNode, type JiraFeed, type JiraWriter } from './jira';

/** What posting a reply as a Jira comment needs: writing, and reading comments back. */
export type JiraChannel = JiraWriter & Pick<JiraFeed, 'listComments'>;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A reply as a Jira comment: each "@Name" with a Jira account becomes a real mention, blank
 * lines start a new paragraph, and it ends with who wrote it.
 */
export function replyAdf(
  body: string,
  people: { name: string; accountId: string }[],
  footer: string,
): AdfNode {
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
  const inline = (line: string): AdfNode[] => {
    if (!pattern) return line ? [{ type: 'text', text: line }] : [];
    const out: AdfNode[] = [];
    let last = 0;
    for (const m of line.matchAll(pattern)) {
      const person = people.find((p) => p.name.toLowerCase() === m[1]!.toLowerCase())!;
      if (m.index > last) out.push({ type: 'text', text: line.slice(last, m.index) });
      out.push({ type: 'mention', attrs: { id: person.accountId, text: `@${person.name}` } });
      last = m.index + m[0].length;
    }
    if (last < line.length) out.push({ type: 'text', text: line.slice(last) });
    return out;
  };
  const paragraphs = body
    .trim()
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const content: AdfNode[] = [];
      p.split('\n').forEach((line, i) => {
        if (i > 0) content.push({ type: 'hardBreak' });
        content.push(...inline(line));
      });
      return { type: 'paragraph', content };
    });
  paragraphs.push({
    type: 'paragraph',
    content: [{ type: 'text', text: footer, marks: [{ type: 'em' }] }],
  });
  return { type: 'doc', version: 1, content: paragraphs };
}

/**
 * Post a reply as a comment on the ticket. Jira has no request id, so each comment carries
 * the reply's id as a hidden property, and a retry first looks for it on the ticket.
 */
export async function sendJiraReply(
  deps: { jira: JiraChannel; logger: Logger },
  reply: OutboundMessage,
  target: { reply_thread: string | null; employeeName: string; employeeId: string },
): Promise<{ externalId: string; alreadySent: boolean }> {
  const key = target.reply_thread;
  if (!key) throw new Error('The Jira comment has no ticket to reply on');
  const existing = await deps.jira.listComments(key, 50);
  const earlier = existing.find(
    (c) =>
      (c.properties[OWN_COMMENT_PROPERTY] as { outbound_id?: string } | undefined)?.outbound_id ===
      reply.id,
  );
  if (earlier) return { externalId: `${key}/comment/${earlier.id}`, alreadySent: true };

  // Mentions: the Jira account we know, else found by email.
  const people: { name: string; accountId: string }[] = [];
  for (const m of reply.mentions as ReplyMention[]) {
    let accountId = m.jira_account ?? null;
    if (!accountId && m.email) {
      try {
        accountId = (await deps.jira.findUser(m.email))?.accountId ?? null;
      } catch (err) {
        deps.logger.warn({ err, reply_id: reply.id }, 'could not look up a Jira user to mention');
      }
    }
    if (accountId) people.push({ name: m.name, accountId });
  }
  const posted = await deps.jira.comment(
    key,
    replyAdf(reply.body, people, `${target.employeeName} (AI employee)`),
    {
      [OWN_COMMENT_PROPERTY]: {
        employee_id: target.employeeId,
        outbound_id: reply.id,
        kind: 'reply',
      },
    },
  );
  return { externalId: `${key}/comment/${posted.id}`, alreadySent: false };
}
