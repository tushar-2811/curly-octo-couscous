import type { Logger } from '@aiw/logger';
import type { Evidence } from '../answer';
import { ticketText, TicketError, type Ticket, type TicketReader } from './types';

const MAX_TICKETS = 4;

export interface TicketEvidence {
  items: Evidence[];
  /** Facts for the reply model, e.g. that a ticket was not found. */
  notes: string[];
  /** A tracker is configured and answered. */
  available: boolean;
  /** The tickets themselves (for @mentions and actions). */
  tickets: Ticket[];
  /** True when the tickets came from a text search rather than a key: never act on those. */
  searched: boolean;
}

/** Words that say nothing about which ticket is meant. */
const STOP = new Set(
  `a an and are as at be been but by can could did do does for from had has have how i if in
  into is it its just me my of on or our please should so tell than that the their them then
  there these this those to us was we were what when where whether which who whom whose why
  will with would you your yours any anyone some someone know let lets give get got tickets
  ticket jira issue issues status update updates progress latest current currently going happening
  remind check look see find there's what's who's it's is there are there one`.split(/\s+/),
);

/**
 * Keywords for a text search, most specific first. Trackers usually require every word to
 * match, so question words and filler are dropped and the list is kept short.
 */
export function searchKeywords(text: string, ignore: string[] = []): string[] {
  const skip = new Set([...STOP, ...ignore.map((w) => w.toLowerCase())]);
  const words = (text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter((w) => !skip.has(w));
  return [...new Set(words)].slice(0, 6);
}

function toEvidence(tracker: TicketReader, t: Ticket): Evidence {
  return {
    id: t.key,
    source: 'ticket',
    system: tracker.name,
    kind: t.key,
    content: ticketText(t),
    occurred_at: t.updated ? new Date(t.updated) : null,
    label: `${t.key}: ${t.summary}`,
    url: t.url,
  };
}

const none = (available: boolean, notes: string[] = []): TicketEvidence => ({
  items: [],
  notes,
  available,
  tickets: [],
  searched: false,
});

/**
 * Tickets a reply may need: the keys in the message (found by code and by the classifier),
 * the ticket a comment is on, or, when tickets are needed but none was named, a short text
 * search. Never throws: a tracker failure becomes a note so the reply can say so.
 */
export async function ticketEvidence(
  tracker: TicketReader | null,
  input: {
    needed: boolean;
    keys: string[];
    text: string;
    summary: string | null;
    /** Words to leave out of a search, such as the employee's name. */
    ignore?: string[];
    /** Earlier messages in the conversation, newest first: "this ticket" means one of these. */
    context?: string[];
    logger: Logger;
  },
): Promise<TicketEvidence> {
  if (!tracker) return none(false);
  const named = [...new Set([...tracker.keysIn(input.text), ...input.keys])];
  // No key in the message: the most recent ticket mentioned earlier in the conversation.
  let fromContext: string[] = [];
  if (named.length === 0) {
    for (const line of input.context ?? []) {
      const found = tracker.keysIn(line);
      if (found.length > 0) {
        fromContext = found.slice(0, 2);
        break;
      }
    }
  }
  const keys = named.length > 0 ? named : fromContext;
  if (keys.length === 0 && !input.needed) return none(true);
  if (fromContext.length > 0 && !input.needed) return none(true);

  const started = performance.now();
  const notes: string[] = [];
  if (fromContext.length > 0) {
    notes.push(
      `The message names no ticket; ${fromContext.join(' and ')} ${
        fromContext.length === 1 ? 'was' : 'were'
      } mentioned just before in the conversation, so it most likely means ${
        fromContext.length === 1 ? 'that one' : 'one of those'
      }.`,
    );
  }
  try {
    let tickets: Ticket[];
    if (keys.length > 0) {
      const readable = keys.filter((k) => tracker.allows(k)).slice(0, MAX_TICKETS);
      for (const k of keys.filter((k) => !tracker.allows(k))) {
        notes.push(`${k} is in a ${tracker.name} project you are not allowed to read.`);
      }
      const found = await Promise.all(readable.map((k) => tracker.getTicket(k)));
      tickets = found.filter((t): t is Ticket => t !== null);
      readable.forEach((k, i) => {
        if (!found[i]) notes.push(`${k} was not found in ${tracker.name}, or you cannot see it.`);
      });
    } else {
      // Every word must match, so try all keywords, then the three longest.
      const words = searchKeywords(input.text, input.ignore);
      const longest = [...words].sort((a, b) => b.length - a.length).slice(0, 3);
      tickets = words.length > 0 ? await tracker.search(words.join(' '), 3) : [];
      if (tickets.length === 0 && longest.length > 0 && longest.length < words.length) {
        tickets = await tracker.search(longest.join(' '), 3);
      }
      if (tickets.length === 0) notes.push(`A ${tracker.name} search found no matching tickets.`);
      else
        notes.push(
          `No ticket key was given; these tickets came from a ${tracker.name} text search and may not be the one meant.`,
        );
    }
    input.logger.info(
      {
        tracker: tracker.provider,
        keys,
        from_context: fromContext.length > 0,
        fetched: tickets.map((t) => t.key),
        searched: keys.length === 0 ? searchKeywords(input.text, input.ignore) : false,
        lookup_ms: Math.round(performance.now() - started),
      },
      'tickets looked up',
    );
    return {
      items: tickets.map((t) => toEvidence(tracker, t)),
      notes,
      available: true,
      tickets,
      searched: keys.length === 0,
    };
  } catch (err) {
    const code = err instanceof TicketError ? err.code : 'unknown';
    input.logger.error({ err, code, keys, tracker: tracker.provider }, 'ticket lookup failed');
    return none(true, [
      `${tracker.name} could not be reached just now (${code}), so ticket details are unknown.`,
    ]);
  }
}
