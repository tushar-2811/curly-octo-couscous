import type { ChannelProfile } from './types';

/**
 * The channel registry: every channel the engine knows, by message source. The core asks
 * `channelFor(message.source)` instead of checking for a particular product. A new channel
 * (Slack, Teams, …) registers its profile here, next to its intake and sender.
 */

const channels = new Map<string, ChannelProfile>();

export function registerChannel(profile: ChannelProfile): void {
  channels.set(profile.source, profile);
}

/** The channel for a message source. Unknown sources are treated as plain chat. */
export function channelFor(source: string): ChannelProfile {
  return (
    channels.get(source) ?? {
      ...GOOGLE_CHAT,
      source,
      name: source,
    }
  );
}

export function knownChannels(): ChannelProfile[] {
  return [...channels.values()];
}

/**
 * How an employee's linked account (an external identity) appears in messages, per identity
 * provider: a Google Workspace account is "users/<id>" in Google Chat mentions. Used to
 * recognize the employee being @mentioned on any channel.
 */
const identityHandles = new Map<string, (providerUserId: string) => string[]>();

export function registerIdentityHandles(
  provider: string,
  handles: (providerUserId: string) => string[],
): void {
  identityHandles.set(provider, handles);
}

export function handlesForIdentity(provider: string, providerUserId: string): string[] {
  return identityHandles.get(provider)?.(providerUserId) ?? [];
}

const CHAT_STYLE =
  'A chat message, the way you\'d type it to a teammate: one to four short sentences. No headings, no "Hi <name>," opener and no sign-off. A short list only when there are several items.';

export const GOOGLE_CHAT: ChannelProfile = {
  source: 'google_chat',
  name: 'Google Chat',
  style: CHAT_STYLE,
  ackBeforeSlowWork: true,
  signature: false,
  addressing: 'mentions',
  mentions: true,
  sendersAreColleagues: false,
};

export const GMAIL: ChannelProfile = {
  source: 'gmail',
  name: 'email',
  style:
    'A short plain-text email, like one colleague writing to another. Start with "Hi <first name>," on its own line, then two to six sentences (a short list is fine for several items). No subject line and no sign-off: the signature is added for you.',
  // One complete reply; a separate "looking into it" email would be noise.
  ackBeforeSlowWork: false,
  signature: true,
  addressing: 'recipients',
  mentions: false,
  sendersAreColleagues: false,
};

/** Typed test messages in the dashboard: treated like Chat, never sent. */
export const SIMULATED: ChannelProfile = {
  ...GOOGLE_CHAT,
  source: 'simulated',
  name: 'Google Chat',
  test: true,
};

/** Comments on a ticket tracker's tickets (Jira, Linear, …). */
export function ticketComments(tracker: { provider: string; name: string }): ChannelProfile {
  return {
    source: tracker.provider,
    name: `${tracker.name} comment`,
    style:
      'A ticket comment: short and to the point, one to five sentences (a short list is fine), plain text, still in your own friendly voice. No greeting and no sign-off: your name is added. Stick to the ticket the comment is on.',
    ackBeforeSlowWork: false,
    signature: false,
    addressing: 'mentions',
    mentions: true,
    // The tracker belongs to the organization: its people are colleagues.
    sendersAreColleagues: true,
    ticketOf: (m) => m.reply_thread,
  };
}

registerIdentityHandles('google_workspace', (id) => [`users/${id}`]);
registerChannel(GOOGLE_CHAT);
registerChannel(GMAIL);
registerChannel(SIMULATED);
registerChannel(ticketComments({ provider: 'jira', name: 'Jira' }));
