import { describe, expect, it } from 'vitest';
import { applyMentions, chatMentionText, type Mentionable } from './mentions';

const people: Mentionable[] = [
  { name: 'Mia Wong', email: 'mia@co.test', chat_user: 'users/111', memberId: 'm1' },
  { name: 'Chirag Dubey', email: 'chirag@co.test', chat_user: null, memberId: 'm2' },
  { name: 'Raj Kumar', email: null, chat_user: null, memberId: 'm3' },
];

describe('mentions', () => {
  it('starts a reply in a shared space by mentioning the sender, and finds full names', () => {
    const r = applyMentions('PF-1 is with @Chirag, he is on it.', people, {
      channel: 'chat',
      inSpace: true,
      senderEmail: 'mia@co.test',
    });
    expect(r.body).toBe('@Mia Wong PF-1 is with @Chirag Dubey, he is on it.');
    expect(r.mentions.map((m) => m.name)).toEqual(['Mia Wong', 'Chirag Dubey']);
  });

  it('does not add the sender in a direct message, and keeps an existing full mention', () => {
    const r = applyMentions('Ask @Chirag Dubey about it.', people, {
      channel: 'chat',
      inSpace: false,
      senderEmail: 'mia@co.test',
    });
    expect(r.body).toBe('Ask @Chirag Dubey about it.');
    expect(r.mentions).toEqual([
      { name: 'Chirag Dubey', email: 'chirag@co.test', chat_user: null },
    ]);
  });

  it('writes plain names in email', () => {
    const r = applyMentions('Hi Mia,\nAsk @Chirag Dubey.', people, {
      channel: 'email',
      inSpace: false,
      senderEmail: 'mia@co.test',
    });
    expect(r).toEqual({ body: 'Hi Mia,\nAsk Chirag Dubey.', mentions: [] });
  });

  it('turns names into Chat mentions by id, else by email, else leaves the text', () => {
    expect(
      chatMentionText('@Mia Wong see @Chirag Dubey and @Raj Kumar', [
        { name: 'Mia Wong', email: 'mia@co.test', chat_user: 'users/111' },
        { name: 'Chirag Dubey', email: 'chirag@co.test', chat_user: null },
        { name: 'Raj Kumar', email: null, chat_user: null },
      ]),
    ).toBe('<users/111> see <users/chirag@co.test> and @Raj Kumar');
  });
});
