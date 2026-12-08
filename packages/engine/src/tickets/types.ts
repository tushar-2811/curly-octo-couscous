/**
 * Ticket trackers (Jira, Linear, GitHub Issues, …) behind one interface. The engine reads
 * tickets to answer questions, changes them when asked, and reads their comments as
 * messages; only an adapter (e.g. tickets/jira.ts) knows a product's API and formats.
 */

export interface TicketPerson {
  /** The person's id on the tracker (a Jira account id, a Linear user id). */
  id: string;
  name: string;
}

export interface TicketUser extends TicketPerson {
  email: string | null;
}

export interface TicketComment {
  author: string;
  created: string;
  text: string;
}

export interface Ticket {
  key: string;
  url: string;
  type: string | null;
  summary: string;
  status: string | null;
  statusCategory: string | null;
  assignee: TicketPerson | null;
  reporter: TicketPerson | null;
  /** People who commented recently. */
  commenters: TicketPerson[];
  priority: string | null;
  created: string | null;
  updated: string | null;
  due: string | null;
  labels: string[];
  parent: string | null;
  sprint: string | null;
  description: string;
  /** Newest first. */
  comments: TicketComment[];
}

export interface TicketTransition {
  id: string;
  /** The transition's name, e.g. "Start progress". */
  name: string;
  /** The status it leads to, e.g. "In Progress". */
  to: string;
}

/** Comment text with mentions, built by the engine; each adapter renders it. */
export type Inline = { text: string } | { mention: TicketPerson } | { lineBreak: true };

export interface RichText {
  paragraphs: Inline[][];
  /** A last line in italics: who wrote it and for whom. */
  footer?: string;
}

/** A comment read as a possible message. */
export interface FeedComment {
  id: string;
  created: string;
  author: TicketUser | null;
  text: string;
  /** The hidden tag on comments an employee wrote (see `comment`), else null. */
  tag: Record<string, unknown> | null;
}

/** Reading tickets: enough to answer questions about them. */
export interface TicketReader {
  /** Connector id, also the message source for its comments: "jira". */
  readonly provider: string;
  /** For people and prompts: "Jira". */
  readonly name: string;
  readonly site: string;
  /** Whether this ticket may be used at all (allowed projects). */
  allows(key: string): boolean;
  /** Ticket keys written in a text, e.g. "PF-12". */
  keysIn(text: string): string[];
  /** Null when the ticket does not exist or cannot be seen. */
  getTicket(key: string): Promise<Ticket | null>;
  /** Tickets matching words, newest change first. */
  search(words: string, limit: number): Promise<Ticket[]>;
}

/** Changing tickets and reading their activity: actions, comment replies, intake. */
export interface TicketWriter extends TicketReader {
  /** The tracker account the credentials belong to. */
  me(): Promise<TicketUser>;
  /** The account for an email address, when the tracker lets us see it. */
  findUser(email: string): Promise<TicketUser | null>;
  transitions(key: string): Promise<TicketTransition[]>;
  transition(key: string, transitionId: string): Promise<void>;
  assign(key: string, personId: string): Promise<void>;
  /** Add a comment. `tag` is stored hidden on it, and read back on FeedComment.tag. */
  comment(key: string, body: RichText, tag?: Record<string, unknown>): Promise<{ id: string }>;
  /** Tickets updated in the last `minutes`, in allowed projects, newest first. */
  recentlyUpdated(minutes: number, limit: number): Promise<{ key: string; summary: string }[]>;
  /** A ticket's newest comments. */
  listComments(key: string, max: number): Promise<FeedComment[]>;
  /**
   * Attach pictures to a ticket and comment with them shown inline (`wiki`: the tracker's
   * wiki markup, naming each picture by file name). Trackers without it skip dev evidence.
   */
  commentWithPictures?(
    key: string,
    wiki: string,
    pictures: { name: string; data: Buffer }[],
    tag?: Record<string, unknown>,
  ): Promise<{ id: string }>;
}

export type TicketErrorCode =
  'not_found' | 'auth' | 'forbidden' | 'rate_limited' | 'timeout' | 'unavailable' | 'bad_request';

/** A failed tracker call. `retryable` errors are worth trying again later. */
export class TicketError extends Error {
  readonly retryable: boolean;
  constructor(
    public readonly code: TicketErrorCode,
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'TicketError';
    this.retryable = code === 'rate_limited' || code === 'timeout' || code === 'unavailable';
  }
}

/** A ticket as text for the models: the facts first, then recent comments. */
export function ticketText(t: Ticket): string {
  const clip = (s: string, max: number) => {
    const x = s.replace(/\n{3,}/g, '\n\n').trim();
    return x.length > max ? `${x.slice(0, max - 1)}…` : x;
  };
  const lines = [
    `${t.key} (${t.type ?? 'ticket'}): ${t.summary}`,
    `Status: ${t.status ?? 'unknown'}${t.statusCategory ? ` (${t.statusCategory})` : ''}`,
    `Assignee: ${t.assignee?.name ?? 'unassigned'} · Reporter: ${t.reporter?.name ?? 'unknown'} · Priority: ${t.priority ?? 'none'}`,
    `Updated: ${t.updated?.slice(0, 10) ?? 'unknown'}${t.due ? ` · Due: ${t.due}` : ''}${t.sprint ? ` · Sprint: ${t.sprint}` : ''}`,
    t.parent ? `Parent: ${t.parent}` : '',
    t.labels.length > 0 ? `Labels: ${t.labels.join(', ')}` : '',
    t.description ? `Description: ${clip(t.description, 1200)}` : 'Description: none',
    ...t.comments
      .slice(0, 3)
      .map((c) => `Comment by ${c.author} on ${c.created.slice(0, 10)}: ${clip(c.text, 400)}`),
  ];
  return lines.filter(Boolean).join('\n');
}
