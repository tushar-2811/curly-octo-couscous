import type { ReplyMention } from '@aiw/db';
import { describe, expect, it } from 'vitest';
import { applyMentions, handlesOf, renderMentions, type Mentionable } from './mentions';

const people: Mentionable[] = [
  {
    name: 'Mia Wong',
    email: 'mia@co.test',
    handles: { google_chat: 'users/111', jira: 'acc-mia' },
    memberId: 'm1',
  },
  { name: 'Chirag Dubey', email: 'chirag@co.test', handles: {}, memberId: 'm2' },
  { name: 'Raj Kumar', email: null, handles: {}, memberId: 'm3' },
];

describe('mentions', () => {
  it('starts a reply in a shared conversation by mentioning the sender, and finds full names', () => {
    const r = applyMentions('PF-1 is with @Chirag, he is on it.', people, {
      mentions: true,
      inSpace: true,
      senderEmail: 'mia@co.test',
    });
    expect(r.body).toBe('@Mia Wong PF-1 is with @Chirag Dubey, he is on it.');
    expect(r.mentions.map((m) => m.name)).toEqual(['Mia Wong', 'Chirag Dubey']);
    expect(r.mentions[0]!.handles).toEqual({ google_chat: 'users/111', jira: 'acc-mia' });
  });

  it('does not add the sender in a direct message, and keeps an existing full mention', () => {
    const r = applyMentions('Ask @Chirag Dubey about it.', people, {
      mentions: true,
      inSpace: false,
      senderEmail: 'mia@co.test',
    });
    expect(r.body).toBe('Ask @Chirag Dubey about it.');
    expect(r.mentions).toEqual([{ name: 'Chirag Dubey', email: 'chirag@co.test', handles: {} }]);
  });

  it('writes plain names where the channel has no mentions (email)', () => {
    const r = applyMentions('Hi Mia,\nAsk @Chirag Dubey.', people, {
      mentions: false,
      inSpace: false,
      senderEmail: 'mia@co.test',
    });
    expect(r).toEqual({ body: 'Hi Mia,\nAsk Chirag Dubey.', mentions: [] });
  });

  it('lets each channel render mentions its own way', () => {
    const mentions: ReplyMention[] = [
      { name: 'Mia Wong', email: 'mia@co.test', handles: { google_chat: 'users/111' } },
      { name: 'Chirag Dubey', email: 'chirag@co.test', handles: {} },
      { name: 'Raj Kumar', email: null, handles: {} },
    ];
    // Google Chat: by Chat id, else by email, else the name stays as written.
    expect(
      renderMentions('@Mia Wong see @Chirag Dubey and @Raj Kumar', mentions, (m, h) =>
        h.google_chat ? `<${h.google_chat}>` : m.email ? `<users/${m.email}>` : null,
      ),
    ).toBe('<users/111> see <users/chirag@co.test> and @Raj Kumar');
    // A Slack-like channel, with its own syntax.
    expect(
      renderMentions('@Mia Wong hi', [{ ...mentions[0]!, handles: { slack: 'U1' } }], (_m, h) =>
        h.slack ? `<@${h.slack}>` : null,
      ),
    ).toBe('<@U1> hi');
  });

  it('reads handles from replies saved before handles existed', () => {
    expect(
      handlesOf({ name: 'Mia', email: null, chat_user: 'users/1', jira_account: 'acc-1' }),
    ).toEqual({ google_chat: 'users/1', jira: 'acc-1' });
  });
});
