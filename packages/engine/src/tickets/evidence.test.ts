import { Writable } from 'node:stream';
import { createLogger } from '@aiw/logger';
import { describe, expect, it } from 'vitest';
import { ticketEvidence, searchKeywords } from './evidence';
import { adfToText, richTextToAdf } from './jira';
import { ticketText, TicketError, type Ticket, type TicketReader } from './types';

const silent = createLogger({
  service: 'test',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

const issue = (key: string, over: Partial<Ticket> = {}): Ticket => ({
  key,
  url: `https://example.atlassian.net/browse/${key}`,
  type: 'Task',
  summary: `Summary of ${key}`,
  status: 'In Review',
  statusCategory: 'In Progress',
  assignee: { id: 'acc-mia', name: 'Mia' },
  reporter: { id: 'acc-raj', name: 'Raj' },
  commenters: [],
  priority: 'Medium',
  created: '2026-11-01T10:00:00.000+0000',
  updated: '2026-11-25T10:00:00.000+0000',
  due: null,
  labels: [],
  parent: null,
  sprint: 'PF Sprint 9',
  description: 'Do the thing',
  comments: [{ author: 'Raj', created: '2026-11-24T09:00:00.000+0000', text: 'Looks good' }],
  ...over,
});

class FakeJira implements TicketReader {
  readonly provider = 'jira';
  readonly name = 'Jira';
  readonly site = 'example.atlassian.net';
  issues = new Map<string, Ticket>([
    ['PF-1', issue('PF-1')],
    ['PF-2', issue('PF-2')],
  ]);
  fail = false;
  searched: string[] = [];
  allows(key: string) {
    return key.startsWith('PF-');
  }
  keysIn(text: string) {
    return [...new Set(text.toUpperCase().match(/\b[A-Z][A-Z0-9_]{0,19}-\d{1,9}\b/g) ?? [])];
  }
  async getTicket(key: string) {
    if (this.fail) throw new TicketError('unavailable', 'down');
    return this.issues.get(key) ?? null;
  }
  async search(words: string) {
    this.searched.push(words);
    return [issue('PF-9')];
  }
}

describe('Atlassian document format', () => {
  it('becomes readable text', () => {
    const doc = {
      type: 'doc',
      content: [
        { type: 'heading', content: [{ type: 'text', text: 'Scope' }] },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Ask ' },
            { type: 'mention', attrs: { text: '@Mia' } },
            { type: 'hardBreak' },
            { type: 'inlineCard', attrs: { url: 'https://x.test/a' } },
          ],
        },
        {
          type: 'bulletList',
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }],
            },
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'two' }] }],
            },
          ],
        },
      ],
    };
    expect(adfToText(doc)).toBe('Scope\nAsk @Mia\nhttps://x.test/a\n- one\n- two\n');
    expect(adfToText(null)).toBe('');
    // Linked words keep their address (a design linked as "Design").
    expect(
      adfToText({
        type: 'paragraph',
        content: [
          {
            type: 'text',
            text: 'Design',
            marks: [{ type: 'link', attrs: { href: 'https://www.figma.com/design/ABC/App' } }],
          },
          { type: 'text', text: ' and ' },
          { type: 'embedCard', attrs: { url: 'https://www.figma.com/file/XYZ/Old' } },
        ],
      }),
    ).toBe(
      'Design (https://www.figma.com/design/ABC/App) and https://www.figma.com/file/XYZ/Old\n',
    );
  });

  it('summarizes a ticket with status, owner and recent comments', () => {
    const text = ticketText(issue('PF-1'));
    expect(text).toContain('PF-1 (Task): Summary of PF-1');
    expect(text).toContain('Status: In Review (In Progress)');
    expect(text).toContain('Assignee: Mia');
    expect(text).toContain('Sprint: PF Sprint 9');
    expect(text).toContain('Comment by Raj on 2026-11-24: Looks good');
  });
});

describe('search keywords', () => {
  it('drops filler and question words', () => {
    expect(searchKeywords('Is there a ticket for the payments API timeout bug?')).toEqual([
      'payments',
      'api',
      'timeout',
      'bug',
    ]);
    expect(searchKeywords('Nova, any update?', ['Nova'])).toEqual([]);
  });
});

describe('comments as Atlassian documents', () => {
  it('renders mentions, line breaks and an italic footer', () => {
    expect(
      richTextToAdf({
        paragraphs: [
          [{ mention: { id: 'acc-mia', name: 'Mia' } }, { text: ' done' }, { lineBreak: true }],
        ],
        footer: 'Nova (AI employee)',
      }),
    ).toEqual({
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'mention', attrs: { id: 'acc-mia', text: '@Mia' } },
            { type: 'text', text: ' done' },
            { type: 'hardBreak' },
          ],
        },
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'Nova (AI employee)', marks: [{ type: 'em' }] }],
        },
      ],
    });
  });
});

describe('finding tickets for a reply', () => {
  const run = (
    jira: TicketReader | null,
    over: Partial<Parameters<typeof ticketEvidence>[1]> = {},
  ) =>
    ticketEvidence(jira, {
      needed: true,
      keys: [],
      text: '',
      summary: null,
      logger: silent,
      ...over,
    });

  it('reads keys found in the text or by the classifier', async () => {
    const out = await run(new FakeJira(), { text: 'what about pf-1?', keys: ['PF-2'] });
    expect(out.items.map((i) => i.id)).toEqual(['PF-1', 'PF-2']);
    expect(out.items[0]).toMatchObject({
      source: 'ticket',
      system: 'Jira',
      url: expect.stringContaining('/browse/PF-1'),
    });
    expect(out.notes).toEqual([]);
  });

  it('takes the ticket from earlier in the conversation when the message names none', async () => {
    const jira = new FakeJira();
    const out = await run(jira, {
      text: 'tell me what needs to be done in this ticket',
      context: ['PF-2 is Open and assigned to Mia.', 'who is working on PF-1?'],
    });
    expect(out.items.map((i) => i.id)).toEqual(['PF-2']);
    expect(out.notes[0]).toMatch(/PF-2 was mentioned just before/);
    expect(jira.searched).toEqual([]);
    // A key in the message itself wins.
    const named = await run(jira, { text: 'and PF-1?', context: ['PF-2'] });
    expect(named.items.map((i) => i.id)).toEqual(['PF-1']);
  });

  it('says when a ticket is missing or in a project it may not read', async () => {
    const out = await run(new FakeJira(), { text: 'PF-404 and SEC-1' });
    expect(out.items).toEqual([]);
    expect(out.notes.join(' ')).toMatch(/SEC-1 is in a Jira project you are not allowed to read/);
    expect(out.notes.join(' ')).toMatch(/PF-404 was not found/);
  });

  it('searches when Jira is needed but no key was given, and only then', async () => {
    const jira = new FakeJira();
    const out = await run(jira, {
      text: "Nova, what's the status of the webview ticket generation form?",
      summary: 'Asks about the webview form',
      ignore: ['Nova'],
    });
    expect(jira.searched).toEqual(['webview generation form']);
    expect(out.items.map((i) => i.id)).toEqual(['PF-9']);
    expect(out.notes[0]).toMatch(/text search/);
    const none = await run(jira, { needed: false, text: 'hello' });
    expect(none.items).toEqual([]);
    expect(jira.searched).toHaveLength(1);
  });

  it('turns a Jira failure into a note, and reports when Jira is off', async () => {
    const jira = new FakeJira();
    jira.fail = true;
    const out = await run(jira, { text: 'PF-1?' });
    expect(out).toMatchObject({ items: [], available: true });
    expect(out.notes[0]).toMatch(/could not be reached/);
    expect(await run(null, { text: 'PF-1?' })).toEqual({
      items: [],
      notes: [],
      available: false,
      tickets: [],
      searched: false,
    });
  });
});
