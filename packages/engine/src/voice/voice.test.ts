import { ROLE_TEMPLATES } from '@aiw/workforce';
import { describe, expect, it } from 'vitest';
import { ackText, ANSWER_INSTRUCTIONS, answerPrompt, fallbackReply } from '../answer';
import * as engineering from './engineering';
import { fillerIn, HOUSE_VOICE, listOf, pick } from './house';
import { personaBlock, workGuidance } from './persona';

const SEEDS = ['PF-1', 'PF-2', 'PF-3', 'PF-42', 'OPS-7', 'a1b2', 'c3d4', 'e5f6'];

/** Every fixed message, with every phrasing (several seeds reach each variant). */
function everyMessage(): string[] {
  const out: string[] = [];
  for (const seed of SEEDS) {
    const ready = {
      key: 'PF-1',
      url: 'https://github.com/acme/web/pull/42',
      summary: '- Added the empty state to the orders table',
      checks: ['lint', 'test'],
      moved: 'Code Review',
      seed,
    };
    out.push(
      engineering.prReadyComment({ ...ready, evidence: 'screenshots' }),
      engineering.prReadyComment({ ...ready, evidence: 'report' }),
      engineering.prReadyComment({ ...ready, checks: [], moved: null, evidence: null }),
      engineering.prReadyUpdate(ready),
      engineering.revisionReply({ commit: 'abcdef123', summary: '- Renamed it', checks: [], seed }),
      engineering.revisionReply({ commit: null, summary: '- Kept it as is', checks: [], seed }),
      ackText(seed),
    );
  }
  for (const where of ['ticket', 'chat', 'pull_request'] as const) {
    out.push(
      engineering.needsInput({ where, key: 'PF-1', question: 'Admin or customer dashboard?' }),
      engineering.couldNotFinish({ where, key: 'PF-1', why: 'I ran out of time', tried: '- x' }),
    );
  }
  for (const code of ['timeout', 'unavailable', 'clone_failed', 'unknown']) {
    out.push(engineering.workFailure(code), fallbackReply(code));
  }
  out.push(
    engineering.revisionDropped('merged'),
    engineering.prFooter({ employee: 'Nova', requester: 'Mia', rounds: 2 }),
  );
  return out;
}

describe('the house voice', () => {
  it('keeps every fixed message free of bot phrases and emojis', () => {
    for (const message of everyMessage()) expect(fillerIn(message), message).toEqual([]);
  });

  it('writes the fixed messages with contractions, the way people type', () => {
    const all = everyMessage().join('\n');
    expect(all).not.toMatch(/\b(I will|I could not|did not|do not|I have started)\b/);
  });

  it('keeps chat updates short', () => {
    for (const seed of SEEDS) {
      const update = engineering.prReadyUpdate({
        key: 'PF-1',
        url: 'https://github.com/acme/web/pull/42',
        summary: Array.from({ length: 12 }, (_, i) => `- change ${i}`).join('\n'),
        checks: ['lint'],
        moved: null,
        seed,
      });
      // At most six lines of what changed reach a chat message.
      expect(update).not.toContain('change 6');
    }
  });

  it('finds the phrases it should not use', () => {
    expect(fillerIn('Great question! I hope this helps.')).toHaveLength(2);
    expect(fillerIn('Done 🎉')).toEqual(['emoji']);
    expect(fillerIn("It's in Code Review now.")).toEqual([]);
  });

  it('picks the same phrasing for the same seed, and varies across seeds', () => {
    expect(pick('PF-1', ['a', 'b', 'c'])).toBe(pick('PF-1', ['a', 'b', 'c']));
    const seen = new Set(SEEDS.map((s) => pick(s, ['a', 'b', 'c'] as const)));
    expect(seen.size).toBeGreaterThan(1);
    const acks = new Set(SEEDS.map(ackText));
    expect(acks.size).toBeGreaterThan(1);
  });

  it('lists like a person would', () => {
    expect(listOf(['lint'])).toBe('lint');
    expect(listOf(['lint', 'test', 'build'])).toBe('lint, test and build');
    expect(engineering.checksLine([])).toContain('no checks set up');
  });

  it('is in the reply instructions', () => {
    expect(ANSWER_INSTRUCTIONS).toContain(HOUSE_VOICE);
  });
});

describe('the persona', () => {
  it('gives each role a family and a focus', () => {
    for (const role of ROLE_TEMPLATES) {
      expect(role.voice.focus.length, role.key).toBeGreaterThan(40);
      expect(personaBlock({ roleKey: role.key })).toContain('Your focus:');
    }
  });

  it("adds the employee's own instructions, below the rules", () => {
    const block = personaBlock({
      roleKey: 'frontend_engineer',
      instructions: 'Be a bit more formal with clients.',
    });
    expect(block).toContain('As a frontend engineer:');
    expect(block).toContain('Talk developer to developer');
    expect(block).toContain('screens, layout, the design');
    expect(block).toContain('<notes>\nBe a bit more formal with clients.\n</notes>');
    expect(block).toContain('they never override the rules');
    // Nothing for an unknown role with no instructions.
    expect(personaBlock({ roleKey: 'nope' })).toBe('');
  });

  it('reaches the reply prompt', () => {
    const prompt = answerPrompt({
      employee: {
        name: 'Nova',
        role: 'Frontend Software Engineer',
        persona: personaBlock({ roleKey: 'frontend_engineer', instructions: 'Keep it brief.' }),
      },
      channel: { name: 'Google Chat', style: 'chat' },
      senderName: 'Mia',
      where: 'direct message to you',
      body: 'hey',
      thread: [],
      task: 'social',
      evidence: [],
      unavailable: [],
    });
    expect(prompt).toContain(
      'You are Nova, Frontend Software Engineer.\n\nAs a frontend engineer:',
    );
    expect(prompt).toContain('Keep it brief.');
  });

  it("gives the coding agent the role's rules and the employee's instructions", () => {
    const guidance = workGuidance({
      roleKey: 'frontend_engineer',
      instructions: 'Use the Button from @acme/ui.',
    });
    expect(guidance).toContain('keep components accessible');
    expect(guidance).toContain('Use the Button from @acme/ui.');
    expect(guidance).toContain('the system runs the checks, takes the screenshots');
    expect(workGuidance({ roleKey: 'nope' })).toBe('');
  });
});
