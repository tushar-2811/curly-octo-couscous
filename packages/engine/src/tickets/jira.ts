import {
  TicketError,
  type FeedComment,
  type RichText,
  type Ticket,
  type TicketPerson,
  type TicketTransition,
  type TicketUser,
  type TicketWriter,
} from './types';

/**
 * The Jira Cloud connector: Jira's REST API v3 with an Atlassian API token (Basic auth),
 * behind the generic ticket tracker interface. Everything Jira-specific stays here: the
 * Atlassian Document Format, account ids, JQL, transitions and comment properties.
 */

export const JIRA_KEY = /^[A-Z][A-Z0-9_]{0,19}-\d{1,9}$/;
const KEY_IN_TEXT = /\b[A-Z][A-Z0-9_]{0,19}-\d{1,9}\b/g;

/** Hidden comment property holding the tag an employee puts on its own comments. */
export const OWN_COMMENT_PROPERTY = 'aiw.outbound';

/** Atlassian Document Format, as much as comments need. */
export interface AdfNode {
  type: string;
  version?: number;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  content?: AdfNode[];
}

type Adf = {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  content?: Adf[];
};

/** Atlassian Document Format to plain text: paragraphs, lists, mentions, links, code. */
export function adfToText(node: unknown): string {
  if (typeof node === 'string') return node;
  if (!node || typeof node !== 'object') return '';
  const n = node as Adf;
  const inner = (sep = '') => (n.content ?? []).map((c) => adfToText(c)).join(sep);
  switch (n.type) {
    case 'text': {
      // Linked words keep their address ("Design" linking to Figma).
      const href = (n.marks ?? []).find((m) => m.type === 'link')?.attrs?.href;
      const text = n.text ?? '';
      return typeof href === 'string' && href && href !== text ? `${text} (${href})` : text;
    }
    case 'hardBreak':
      return '\n';
    case 'mention':
      return String(n.attrs?.text ?? '@someone');
    case 'emoji':
      return String(n.attrs?.text ?? n.attrs?.shortName ?? '');
    case 'inlineCard':
    case 'blockCard':
    case 'embedCard':
      return String(n.attrs?.url ?? '');
    case 'date':
      return n.attrs?.timestamp
        ? new Date(Number(n.attrs.timestamp)).toISOString().slice(0, 10)
        : '';
    case 'paragraph':
    case 'heading':
      return `${inner()}\n`;
    case 'codeBlock':
      return `\`\`\`\n${inner()}\n\`\`\`\n`;
    case 'listItem':
      return `- ${inner().trim()}\n`;
    case 'bulletList':
    case 'orderedList':
      return `${inner()}`;
    case 'tableRow':
      return `${(n.content ?? []).map((c) => adfToText(c).trim()).join(' | ')}\n`;
    case 'mediaSingle':
    case 'media':
    case 'mediaGroup':
      return '[attachment]\n';
    default:
      return inner();
  }
}

/** The engine's comment text as an Atlassian document: real mentions, an italic footer. */
export function richTextToAdf(body: RichText): AdfNode {
  const content: AdfNode[] = body.paragraphs.map((p) => ({
    type: 'paragraph',
    content: p.map((i): AdfNode =>
      'mention' in i
        ? { type: 'mention', attrs: { id: i.mention.id, text: `@${i.mention.name}` } }
        : 'lineBreak' in i
          ? { type: 'hardBreak' }
          : { type: 'text', text: i.text },
    ),
  }));
  if (body.footer) {
    content.push({
      type: 'paragraph',
      content: [{ type: 'text', text: body.footer, marks: [{ type: 'em' }] }],
    });
  }
  return { type: 'doc', version: 1, content };
}

function clip(text: string, max: number): string {
  const t = text.replace(/\n{3,}/g, '\n\n').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

const ISSUE_FIELDS = [
  'summary',
  'status',
  'issuetype',
  'assignee',
  'reporter',
  'priority',
  'created',
  'updated',
  'duedate',
  'labels',
  'parent',
  'description',
];

type RawAuthor = { displayName?: string; accountId?: string; emailAddress?: string };
type RawComment = {
  id?: string;
  author?: RawAuthor;
  created?: string;
  body?: unknown;
  properties?: { key: string; value: unknown }[];
};

export interface JiraCloudOptions {
  baseUrl: string;
  email: string;
  apiToken: string;
  /** Project keys that may be used, e.g. ["PF"]. Empty: any project the account can see. */
  projects?: string[];
  timeoutMs?: number;
  maxRetries?: number;
}

export class JiraCloudClient implements TicketWriter {
  readonly provider = 'jira';
  readonly name = 'Jira';
  readonly site: string;
  private readonly auth: string;
  private readonly projects: Set<string>;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private self: TicketUser | null = null;

  constructor(private readonly options: JiraCloudOptions) {
    this.site = new URL(options.baseUrl).host;
    this.auth = `Basic ${Buffer.from(`${options.email}:${options.apiToken}`).toString('base64')}`;
    this.projects = new Set(
      (options.projects ?? []).map((p) => p.trim().toUpperCase()).filter(Boolean),
    );
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxRetries = options.maxRetries ?? 2;
  }

  allows(key: string): boolean {
    if (!JIRA_KEY.test(key)) return false;
    return this.projects.size === 0 || this.projects.has(key.split('-')[0]!);
  }

  keysIn(text: string): string[] {
    return [...new Set(text.toUpperCase().match(KEY_IN_TEXT) ?? [])].filter((k) =>
      JIRA_KEY.test(k),
    );
  }

  // ── Reading ─────────────────────────────────────────────────────────────────────────

  async getTicket(key: string): Promise<Ticket | null> {
    if (!this.allows(key)) return null;
    const issue = await this.request<{ key: string; fields: Record<string, unknown> }>(
      'GET',
      `/rest/api/3/issue/${encodeURIComponent(key)}?fields=${ISSUE_FIELDS.join(',')},customfield_10020`,
    );
    if (!issue) return null;
    const comments = await this.request<{ comments?: RawComment[] }>(
      'GET',
      `/rest/api/3/issue/${encodeURIComponent(key)}/comment?orderBy=-created&maxResults=5`,
    );
    return this.toTicket(issue.key, issue.fields, comments?.comments ?? []);
  }

  async search(words: string, limit: number): Promise<Ticket[]> {
    const text = words.replace(/["\\]/g, ' ').trim().slice(0, 200);
    if (!text) return [];
    const out = await this.request<{ issues?: { key: string; fields: Record<string, unknown> }[] }>(
      'POST',
      '/rest/api/3/search/jql',
      {
        jql: `${this.scope()}text ~ "${text}" ORDER BY updated DESC`,
        maxResults: Math.min(Math.max(limit, 1), 10),
        fields: [...ISSUE_FIELDS, 'customfield_10020'],
      },
    );
    return (out?.issues ?? []).map((i) => this.toTicket(i.key, i.fields, []));
  }

  async recentlyUpdated(
    minutes: number,
    limit: number,
  ): Promise<{ key: string; summary: string }[]> {
    const m = Math.max(1, Math.min(Math.ceil(minutes), 7 * 24 * 60));
    const out = await this.request<{ issues?: { key: string; fields: { summary?: string } }[] }>(
      'POST',
      '/rest/api/3/search/jql',
      {
        jql: `${this.scope()}updated >= -${m}m ORDER BY updated DESC`,
        maxResults: Math.min(Math.max(limit, 1), 100),
        fields: ['summary'],
      },
    );
    return (out?.issues ?? [])
      .filter((i) => this.allows(i.key))
      .map((i) => ({ key: i.key, summary: String(i.fields.summary ?? '') }));
  }

  async listComments(key: string, max: number): Promise<FeedComment[]> {
    if (!this.allows(key)) return [];
    const out = await this.request<{ comments?: RawComment[] }>(
      'GET',
      `/rest/api/3/issue/${encodeURIComponent(key)}/comment?orderBy=-created&maxResults=${Math.min(Math.max(max, 1), 50)}&expand=properties`,
    );
    return (out?.comments ?? []).map((c) => {
      const tag = (c.properties ?? []).find((p) => p.key === OWN_COMMENT_PROPERTY)?.value;
      return {
        id: String(c.id ?? ''),
        created: c.created ?? '',
        author: c.author?.accountId
          ? {
              id: c.author.accountId,
              name: c.author.displayName ?? 'Someone',
              email: c.author.emailAddress?.toLowerCase() ?? null,
            }
          : null,
        text: adfToText(c.body).trim(),
        tag: tag && typeof tag === 'object' ? (tag as Record<string, unknown>) : null,
      };
    });
  }

  /** Allowed project keys this account cannot see (checked when connecting). */
  async missingProjects(): Promise<string[]> {
    const missing: string[] = [];
    for (const key of this.projects) {
      const p = await this.request('GET', `/rest/api/3/project/${encodeURIComponent(key)}`);
      if (!p) missing.push(key);
    }
    return missing;
  }

  // ── Writing ─────────────────────────────────────────────────────────────────────────

  async me(): Promise<TicketUser> {
    if (this.self) return this.self;
    const u = await this.request<{ accountId: string; displayName: string; emailAddress?: string }>(
      'GET',
      '/rest/api/3/myself',
    );
    if (!u) throw new TicketError('auth', 'Jira did not return the account for this token');
    this.self = { id: u.accountId, name: u.displayName, email: u.emailAddress ?? null };
    return this.self;
  }

  async findUser(email: string): Promise<TicketUser | null> {
    const users = await this.request<
      {
        accountId: string;
        displayName: string;
        emailAddress?: string;
        accountType?: string;
        active?: boolean;
      }[]
    >('GET', `/rest/api/3/user/search?query=${encodeURIComponent(email)}&maxResults=5`);
    const people = (users ?? []).filter((u) => u.active !== false && u.accountType !== 'app');
    const exact = people.find((u) => u.emailAddress?.toLowerCase() === email.toLowerCase());
    // Jira often hides emails; a single match for the address is still that person.
    const u = exact ?? (people.length === 1 ? people[0] : undefined);
    return u ? { id: u.accountId, name: u.displayName, email: u.emailAddress ?? null } : null;
  }

  async transitions(key: string): Promise<TicketTransition[]> {
    if (!this.allows(key)) return [];
    const out = await this.request<{
      transitions?: { id: string; name: string; to?: { name?: string } }[];
    }>('GET', `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`);
    return (out?.transitions ?? []).map((t) => ({
      id: t.id,
      name: t.name,
      to: t.to?.name ?? t.name,
    }));
  }

  async transition(key: string, transitionId: string): Promise<void> {
    this.mustAllow(key);
    await this.write('POST', `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, {
      transition: { id: transitionId },
    });
  }

  async assign(key: string, personId: string): Promise<void> {
    this.mustAllow(key);
    await this.write('PUT', `/rest/api/3/issue/${encodeURIComponent(key)}/assignee`, {
      accountId: personId,
    });
  }

  async comment(
    key: string,
    body: RichText,
    tag?: Record<string, unknown>,
  ): Promise<{ id: string }> {
    this.mustAllow(key);
    const out = await this.write<{ id: string }>(
      'POST',
      `/rest/api/3/issue/${encodeURIComponent(key)}/comment`,
      {
        body: richTextToAdf(body),
        ...(tag ? { properties: [{ key: OWN_COMMENT_PROPERTY, value: tag }] } : {}),
      },
    );
    return { id: out.id };
  }

  /**
   * Upload the pictures as attachments, then a comment in wiki markup (API v2), where
   * !name.png! shows an attachment inline: Atlassian documents (v3) cannot point at one.
   */
  async commentWithPictures(
    key: string,
    wiki: string,
    pictures: { name: string; data: Buffer }[],
    tag?: Record<string, unknown>,
  ): Promise<{ id: string }> {
    this.mustAllow(key);
    if (pictures.length > 0) {
      const form = new FormData();
      for (const p of pictures) {
        form.append('file', new Blob([new Uint8Array(p.data)], { type: 'image/png' }), p.name);
      }
      let response: Response;
      try {
        response = await fetch(
          `${this.options.baseUrl.replace(/\/$/, '')}/rest/api/3/issue/${encodeURIComponent(key)}/attachments`,
          {
            method: 'POST',
            // Jira refuses uploads without this header (its guard against cross-site forms).
            headers: {
              authorization: this.auth,
              accept: 'application/json',
              'x-atlassian-token': 'no-check',
            },
            body: form,
            signal: AbortSignal.timeout(Math.max(this.timeoutMs, 60_000)),
          },
        );
      } catch (err) {
        if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
          throw new TicketError('timeout', 'Jira did not take the attachments in time');
        }
        throw new TicketError('unavailable', 'Could not reach Jira');
      }
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 300);
        const s = response.status;
        if (s === 401) throw new TicketError('auth', 'Jira rejected the API token or email', s);
        if (s === 403) {
          throw new TicketError('forbidden', `Jira refused the attachments: ${detail}`, s);
        }
        if (s === 404) throw new TicketError('not_found', 'The ticket was not found', s);
        if (s === 413) {
          throw new TicketError('bad_request', 'The pictures are larger than Jira allows', s);
        }
        throw new TicketError(
          s >= 500 ? 'unavailable' : 'bad_request',
          `Jira rejected the attachments: ${detail}`,
          s,
        );
      }
    }
    const out = await this.write<{ id: string }>(
      'POST',
      `/rest/api/2/issue/${encodeURIComponent(key)}/comment`,
      {
        body: wiki,
        ...(tag ? { properties: [{ key: OWN_COMMENT_PROPERTY, value: tag }] } : {}),
      },
    );
    return { id: out.id };
  }

  // ── HTTP ────────────────────────────────────────────────────────────────────────────

  private scope(): string {
    return this.projects.size > 0 ? `project in (${[...this.projects].join(', ')}) AND ` : '';
  }

  private mustAllow(key: string): void {
    if (!this.allows(key))
      throw new TicketError('forbidden', `${key} is not in an allowed project`);
  }

  private toTicket(key: string, f: Record<string, unknown>, comments: RawComment[]): Ticket {
    const name = (v: unknown) =>
      v && typeof v === 'object' && 'name' in v ? String((v as { name: unknown }).name) : null;
    const person = (v: unknown): TicketPerson | null =>
      v && typeof v === 'object' && 'accountId' in v
        ? {
            id: String((v as { accountId: unknown }).accountId),
            name: String((v as { displayName?: unknown }).displayName ?? 'Someone'),
          }
        : null;
    const commenters: TicketPerson[] = [];
    for (const c of comments) {
      const a = person(c.author);
      if (a && !commenters.some((x) => x.id === a.id)) commenters.push(a);
    }
    const status = f.status as { name?: string; statusCategory?: { name?: string } } | undefined;
    const sprints = Array.isArray(f.customfield_10020)
      ? (f.customfield_10020 as { name?: string; state?: string }[])
      : [];
    const sprint = sprints.find((s) => s.state === 'active') ?? sprints.at(-1);
    return {
      key,
      url: `${this.options.baseUrl.replace(/\/$/, '')}/browse/${key}`,
      type: name(f.issuetype),
      summary: String(f.summary ?? ''),
      status: status?.name ?? null,
      statusCategory: status?.statusCategory?.name ?? null,
      assignee: person(f.assignee),
      reporter: person(f.reporter),
      commenters,
      priority: name(f.priority),
      created: typeof f.created === 'string' ? f.created : null,
      updated: typeof f.updated === 'string' ? f.updated : null,
      due: typeof f.duedate === 'string' ? f.duedate : null,
      labels: Array.isArray(f.labels) ? (f.labels as string[]) : [],
      parent:
        f.parent && typeof f.parent === 'object' && 'key' in f.parent
          ? String((f.parent as { key: unknown }).key)
          : null,
      sprint: sprint?.name ?? null,
      description: clip(adfToText(f.description), 3000),
      comments: comments.map((c) => ({
        author: c.author?.displayName ?? 'Someone',
        created: c.created ?? '',
        text: clip(adfToText(c.body), 800),
      })),
    };
  }

  /** A change: never retried (it may have happened), and a 404 is an error. */
  private async write<T = unknown>(
    method: 'POST' | 'PUT',
    path: string,
    body: unknown,
  ): Promise<T> {
    const out = await this.once<T>(method, path, body);
    if (out === null) {
      throw new TicketError('not_found', 'The ticket was not found, or you cannot see it', 404);
    }
    return out;
  }

  /** Null on 404 (missing or not visible to this account). */
  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<T | null> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.once<T>(method, path, body);
      } catch (err) {
        if (!(err instanceof TicketError) || !err.retryable || attempt >= this.maxRetries)
          throw err;
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt + Math.random() * 250));
      }
    }
  }

  private async once<T>(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: unknown,
  ): Promise<T | null> {
    let response: Response;
    try {
      response = await fetch(`${this.options.baseUrl.replace(/\/$/, '')}${path}`, {
        method,
        headers: {
          authorization: this.auth,
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new TicketError('timeout', 'Jira did not answer in time');
      }
      throw new TicketError('unavailable', 'Could not reach Jira');
    }
    if (response.status === 404) return null;
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300);
      const s = response.status;
      if (s === 401) throw new TicketError('auth', 'Jira rejected the API token or email', s);
      if (s === 403) throw new TicketError('forbidden', `Jira refused access: ${detail}`, s);
      if (s === 429) throw new TicketError('rate_limited', 'Jira rate limit reached', s);
      if (s >= 500) throw new TicketError('unavailable', `Jira error ${s}`, s);
      throw new TicketError('bad_request', `Jira rejected the request: ${detail}`, s);
    }
    if (response.status === 204) return {} as T;
    return (await response.json()) as T;
  }
}
