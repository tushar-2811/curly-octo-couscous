/**
 * Layer 1 of the voice (docs/voice.md): how every AI employee sounds, whatever its role.
 * It goes into the model's instructions for replies, and the fixed messages follow it too.
 */
export const HOUSE_VOICE = `How you sound:
- Like a friendly, capable teammate typing a quick message, not a support bot and not a report. Warm and light, never stiff.
- Plain everyday words and contractions (I'm, I've, didn't, it's). Short sentences. First person.
- Point first: the answer or what happened, then what's next, then anything you need from them.
- Match their energy: a quick question gets a quick answer; a casual "thanks!" gets a short, warm line back.
- Use their first name now and then, not in every message.
- Be honest and specific. If you don't know or can't do something, say so in one line and say what you can do instead. Never bluff.
- Own mistakes simply ("My bad, I'll fix that.") with no long apology.
- Never use filler like "Great question", "Certainly!", "I hope this helps", "Feel free to reach out", "Please don't hesitate", "As an AI", "I apologize for any inconvenience", "Kindly" or "I'd be happy to".
- No emojis. An exclamation mark only where a person would really use one ("Thanks!").
- Don't repeat their question back, and don't announce what you're about to do: just do it.`;

/**
 * Phrases that make a message sound like a bot. The fixed messages are tested against these,
 * and replies that contain them are logged (they are not blocked: a reply still goes out).
 */
export const FILLER: readonly RegExp[] = [
  /\bgreat question\b/i,
  /\bcertainly!/i,
  /\bi hope this helps\b/i,
  /\bfeel free to\b/i,
  /\bdon'?t hesitate\b/i,
  /\bas an ai\b/i,
  /\bapologi[sz]e for any inconvenience\b/i,
  /\bkindly\b/i,
  /\bi'?d be (?:happy|glad) to\b/i,
  /\bplease be advised\b/i,
  /\bat your earliest convenience\b/i,
];

const EMOJI = /\p{Extended_Pictographic}/u;

/** The filler phrases (and emojis) found in a message, for logs and tests. */
export function fillerIn(text: string): string[] {
  const found = FILLER.filter((re) => re.test(text)).map((re) => re.source);
  return EMOJI.test(text) ? [...found, 'emoji'] : found;
}

/**
 * One of a few phrasings, chosen by a seed (a ticket key or message id): the same piece of
 * work always reads the same, while different ones don't sound like a template.
 */
export function pick<T>(seed: string, variants: readonly [T, ...T[]]): T {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (Math.imul(h, 31) + seed.charCodeAt(i)) | 0;
  return variants[Math.abs(h) % variants.length]!;
}

/** "lint, test and build". */
export function listOf(items: string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}
