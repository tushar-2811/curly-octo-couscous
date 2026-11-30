import type { InboundMessage, OutboundMessage } from '@aiw/db';

/**
 * Channels: where conversations happen (Google Chat, Gmail, ticket comments, Slack, …).
 * Each one is a connector with three parts, and the engine core only ever talks to them
 * through these interfaces:
 * - intake (connector-specific code) turns its events into the common inbound message,
 *   with the channel's id as the message source;
 * - a profile says how the engine should treat that channel: how replies read, whether
 *   people can be @mentioned, how messages are addressed (registry.ts);
 * - a sender delivers a reply, exactly once.
 */

export interface ChannelProfile {
  /** The id used as the message source: "google_chat". */
  source: string;
  /** For people and prompts: "Google Chat". */
  name: string;
  /** How a reply on this channel should read, for the reply model. */
  style: string;
  /** Post a short "Looking into it…" before slow lookups. */
  ackBeforeSlowWork: boolean;
  /** End replies with the employee's name. */
  signature: boolean;
  /**
   * How a message says who it is for: by @mentions and direct messages (chat), or by
   * recipients in To and Cc (email).
   */
  addressing: 'mentions' | 'recipients';
  /** People can be @mentioned in replies. */
  mentions: boolean;
  /**
   * Senders count as colleagues even without a company email (the channel is the
   * organization's own tool, such as its ticket tracker).
   */
  sendersAreColleagues: boolean;
  /** Test messages: replies are drafts and nothing is changed. */
  test?: boolean;
  /** For comments on a ticket: the ticket the message is about. */
  ticketOf?: (message: Pick<InboundMessage, 'reply_thread'>) => string | null;
}

/** What a sender needs to know about the message it answers. */
export interface ReplyTarget {
  orgId: string;
  employeeId: string;
  employeeName: string;
  source: string;
  space_name: string | null;
  space_type: InboundMessage['space_type'];
  reply_thread: string | null;
  sender_email: string | null;
  sender_name: string | null;
  subject: string | null;
  email_message_id: string | null;
  email_references: string | null;
}

export interface ChannelSender {
  /**
   * Deliver a reply. Safe to repeat: a reply already delivered is found, not sent again.
   * Throws errors with `retryable: true` for failures worth retrying later.
   */
  deliver(
    reply: OutboundMessage,
    target: ReplyTarget,
  ): Promise<{ externalId: string; alreadySent: boolean }>;
}
