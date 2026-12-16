/**
 * The fixed messages of engineering work (docs/voice.md): ticket comments, chat updates and
 * pull request replies about a piece of work. Written once in the house voice, not by the
 * model, so they read the same every time. Each has the same shape: what happened, what
 * changed, checks, what's next. The seed (the ticket key or session id) picks the phrasing.
 */
import { listOf, pick } from './house';

/** The checks line: the ones that passed, or a nudge to look closely when there are none. */
export function checksLine(passed: string[]): string {
  return passed.length > 0
    ? `Checks passed (${listOf(passed)}).`
    : "This repository has no checks set up, so it's worth a careful look.";
}

interface Ready {
  key: string;
  url: string;
  /** What the coding agent says it changed (already cleaned). */
  summary: string;
  /** Names of the checks that passed. */
  checks: string[];
  /** The status the ticket was moved to, if it was. */
  moved: string | null;
  seed: string;
  /** An earlier pull request for the ticket this one follows up. */
  followUp?: { number: string; state: 'merged' | 'closed' } | null;
}

/** "This follows up #70, which was merged." */
const followUpLine = (f: Ready['followUp']) =>
  f
    ? f.state === 'merged'
      ? `This follows up #${f.number}, which was merged.`
      : `This replaces #${f.number}, which was closed without merging.`
    : '';

/** On the ticket: the pull request is open. */
export function prReadyComment(
  r: Ready & {
    /** The dev evidence posted on the ticket, if any. */
    evidence: 'screenshots' | 'report' | null;
  },
): string {
  const head = pick(r.seed, [
    `Pull request's up for review: ${r.url}`,
    `I've opened a pull request for this: ${r.url}`,
    `This is ready for review: ${r.url}`,
  ]);
  const tail = [
    followUpLine(r.followUp),
    checksLine(r.checks),
    r.moved ? `I've moved the ticket to ${r.moved}.` : '',
    r.evidence === 'screenshots'
      ? 'Screenshots are in the dev evidence comment.'
      : r.evidence === 'report'
        ? 'The tests and API changes are in the dev evidence comment.'
        : '',
  ]
    .filter(Boolean)
    .join(' ');
  return [head, r.summary ? `What I changed:\n${r.summary}` : '', tail]
    .filter(Boolean)
    .join('\n\n');
}

/** In the conversation that asked: the pull request is open. Kept short for chat. */
export function prReadyUpdate(r: Ready): string {
  const head = pick(r.seed, [
    `${r.key} is ready for review: ${r.url}`,
    `Done with ${r.key}. The pull request is up: ${r.url}`,
    `${r.key} is done and waiting for review: ${r.url}`,
  ]);
  const summary = r.summary.split('\n').slice(0, 6).join('\n');
  const tail = [
    followUpLine(r.followUp),
    checksLine(r.checks),
    r.moved ? `The ticket's in ${r.moved} now.` : '',
  ]
    .filter(Boolean)
    .join(' ');
  return [head, summary ? `What I changed:\n${summary}` : '', tail].filter(Boolean).join('\n\n');
}

/** On the pull request, after working on its review comments. */
export function revisionReply(r: {
  /** The pushed commit; null when no comment needed a code change. */
  commit: string | null;
  summary: string;
  checks: string[];
  seed: string;
  /** Asked for in a conversation by this person, not in review comments. */
  askedBy?: string;
}): string {
  if (!r.commit) {
    return [
      pick(r.seed, [
        'None of these needed a code change, so here are my answers:',
        'No code changes needed for these. My answers:',
      ]),
      r.summary,
    ].join('\n\n');
  }
  const sha = r.commit.slice(0, 7);
  if (r.askedBy) {
    return [
      `${r.askedBy} asked me for more changes, so I pushed ${sha}:`,
      r.summary,
      checksLine(r.checks),
    ]
      .filter(Boolean)
      .join('\n\n');
  }
  return [
    pick(r.seed, [
      `Thanks for the review. I pushed ${sha} with the changes:`,
      `Updated in ${sha}:`,
      `I pushed ${sha} to address the comments:`,
    ]),
    r.summary,
    checksLine(r.checks),
  ]
    .filter(Boolean)
    .join('\n\n');
}

export type Where = 'ticket' | 'chat' | 'pull_request';

/** It needs one answer before it can go on. */
export function needsInput(r: { where: Where; key: string; question: string }): string {
  switch (r.where) {
    case 'pull_request':
      return `Quick question before I make these changes:\n\n${r.question}\n\nReply here and I'll pick it straight back up.`;
    case 'ticket':
      return `I've started on ${r.key}, but I need one thing before I can finish:\n\n${r.question}\n\nReply here (or wherever you asked me) and I'll carry on.`;
    case 'chat':
      return `I've started on ${r.key}, but I need one thing first: ${r.question}\nReply here and I'll carry on.`;
  }
}

/** It stopped without a pull request (or without pushing to one). */
export function couldNotFinish(r: {
  where: Where;
  key: string;
  /** Why, as a clause: "it was taking too long". */
  why: string;
  /** What it tried, from the coding agent. */
  tried?: string;
}): string {
  const tried = r.tried ? `\n\nHere's what I tried:\n${r.tried}` : '';
  switch (r.where) {
    case 'pull_request':
      return `I couldn't make these changes: ${r.why}.${tried}`;
    case 'ticket':
      return `I couldn't finish ${r.key}: ${r.why}.${tried}`;
    case 'chat':
      return `I couldn't finish ${r.key}: ${r.why}. I've left the details on the ticket.`;
  }
}

/** In the conversation that asked for more changes: its pull request is updated. */
export function revisionUpdate(r: {
  key: string;
  url: string;
  commit: string | null;
  summary: string;
  checks: string[];
  seed: string;
}): string {
  const summary = r.summary.split('\n').slice(0, 6).join('\n');
  if (!r.commit) {
    return [`No code change was needed for that on ${r.key}: ${r.url}`, summary]
      .filter(Boolean)
      .join('\n\n');
  }
  return [
    pick(r.seed, [
      `I've updated the pull request for ${r.key}: ${r.url}`,
      `Done. The ${r.key} pull request has the changes now: ${r.url}`,
    ]),
    summary ? `What I changed:\n${summary}` : '',
    checksLine(r.checks),
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** In the conversation that asked for more changes: they couldn't be made. */
export function revisionFailedUpdate(r: { key: string; url: string; why: string }): string {
  return `I couldn't make those changes to the ${r.key} pull request: ${r.why}. The details are on the pull request: ${r.url}`;
}

/** On the pull request: it was merged or closed while the review changes were being made. */
export function revisionDropped(state: 'merged' | 'closed'): string {
  return `This pull request was ${state} while I was working on the review comments, so I didn't push anything. If you still want those changes, ask me on a new ticket or pull request.`;
}

/** Why the work stopped, from an error code, as a clause for couldNotFinish. */
export function workFailure(code: string): string {
  switch (code) {
    case 'timeout':
      return 'it was taking too long, so I stopped';
    case 'unavailable':
      return 'the machine I run code on (Docker on the worker) stopped running';
    case 'clone_failed':
      return "I couldn't clone the repository";
    default:
      return 'something went wrong on my side while I was working on it';
  }
}

/** The pull request description's last line. */
export function prFooter(r: { employee: string; requester: string; rounds: number }): string {
  return `_Opened by ${r.employee} (AI employee) for ${r.requester}, in ${r.rounds} round${r.rounds === 1 ? '' : 's'} of changes. I never merge my own work, so it's yours to review and merge._`;
}

/** What a QA run tested and found, for its messages. */
export interface QaOutcome {
  key: string;
  /** What was tested: "pull request #12 (https://…)" or "the main branch". */
  tested: string;
  passed: number;
  failed: number;
  flaky: number;
  /** The bugs found, as titles. */
  bugs: string[];
  /** The QA report with the details was posted on the ticket. */
  reported: boolean;
  /** The Drive folder with the full report, screenshots and tests, when kept. */
  evidenceUrl?: string | null;
  seed: string;
}

const testsWord = (n: number) => `${n} test${n === 1 ? '' : 's'}`;

/** The result in one line: "All 8 tests passed." / "2 of 9 tests failed." */
export function qaResultLine(r: Pick<QaOutcome, 'passed' | 'failed' | 'flaky'>): string {
  const total = r.passed + r.failed + r.flaky;
  const flaky =
    r.flaky > 0
      ? ` ${r.flaky === 1 ? 'One' : r.flaky} only passed on a retry, so ${r.flaky === 1 ? "it's" : "they're"} worth a look.`
      : '';
  if (r.failed === 0) return `All ${testsWord(total)} passed.${flaky}`;
  return `${r.failed} of ${testsWord(total)} failed.${flaky}`;
}

/** On the ticket, with the people on it mentioned: the QA run is done. */
export function qaResultComment(r: QaOutcome): string {
  const head =
    r.failed === 0
      ? pick(r.seed, [
          `I tested ${r.tested} end to end and it works as the ticket asks.`,
          `QA's done on ${r.tested}: it does what the ticket asks.`,
        ])
      : pick(r.seed, [
          `I tested ${r.tested} end to end and found ${r.bugs.length === 1 ? 'a problem' : 'some problems'}.`,
          `QA on ${r.tested} found ${r.bugs.length === 1 ? 'a problem' : 'problems'} to fix.`,
        ]);
  const bugs = r.bugs.length > 0 ? `What's wrong:\n${r.bugs.map((b) => `- ${b}`).join('\n')}` : '';
  const tail = r.reported
    ? 'The steps, what I expected, what happened and screenshots are in the QA report comment.'
    : '';
  return [head, qaResultLine(r), bugs, tail].filter(Boolean).join('\n\n');
}

/** In the conversation that asked: the QA run is done. Kept short for chat. */
export function qaResultUpdate(r: QaOutcome): string {
  const head =
    r.failed === 0
      ? `${r.key} passed QA: ${qaResultLine(r)}`
      : `${r.key} didn't pass QA: ${qaResultLine(r)}`;
  const bugs = r.bugs
    .slice(0, 5)
    .map((b) => `- ${b}`)
    .join('\n');
  return [
    head,
    bugs,
    r.reported ? 'The full report is on the ticket.' : '',
    r.evidenceUrl ? `Screenshots, results and the tests: ${r.evidenceUrl}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** It could not test (the app didn't start, its tests didn't load…). */
export function qaBlocked(r: {
  where: 'ticket' | 'chat';
  key: string;
  tested: string;
  why: string;
}): string {
  return r.where === 'ticket'
    ? `I couldn't test ${r.tested}: ${r.why}. This isn't a problem with the change itself, so nothing goes back to the developer. Once that's sorted, ask me again and I'll test it.`
    : `I couldn't test ${r.key}: ${r.why}. I've left the details on the ticket.`;
}

/** After a failed QA run: who it went back to, and what happens next. Appended to the result. */
export function qaSendBackLine(r: {
  developer: string | null;
  /** The developer is an AI employee: it fixes the problems itself, then QA retests. */
  ai: boolean;
  /** The ticket was assigned to the developer. */
  assigned: boolean;
  round: number;
  max: number;
}): string {
  if (!r.developer) {
    return "I couldn't tell who is working on it, so I've left the ticket where it is. Once the problems are fixed, ask me to test it again.";
  }
  const back = r.assigned
    ? `${r.developer}, I've assigned it back to you.`
    : `${r.developer}, it's back with you.`;
  return r.ai
    ? `${back} Fix these on the same pull request and I'll test it again as soon as you push (QA round ${r.round} of ${r.max}).`
    : `${back} When it's fixed, ask me to test it again (QA round ${r.round} of ${r.max}).`;
}

/** QA failed too many times: it stops sending the ticket back and asks for a decision. */
export function qaEscalateLine(r: { rounds: number }): string {
  return `QA has failed ${r.rounds} times on this ticket, so I've stopped sending it back. The problems above are still there: it needs someone to decide what happens next (more time, a smaller scope, or a different approach).`;
}

/** In the conversation that asked: where a failed ticket went. */
export function qaSentBackUpdate(r: {
  developer: string | null;
  ai: boolean;
  escalated: boolean;
}): string {
  if (r.escalated)
    return 'This was the last QA round I run on it, so I asked the product manager to decide what happens next.';
  if (!r.developer) return '';
  return r.ai
    ? `I've sent it back to ${r.developer}, who is fixing it now; I'll test it again when the fix is pushed.`
    : `I've sent it back to ${r.developer} to fix.`;
}
