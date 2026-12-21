import type { DecisionAction } from '@aiw/db';
import type { Classification, Need } from './classification';
import { copiedOnly, directlyAddressed, type AddressingFacts } from './facts';

export interface Decision {
  action: DecisionAction;
  /** Plain sentences, shown in the inbox and logs. The first one is the main reason. */
  reasons: string[];
  /** Sources to read before answering. */
  needs: Need[];
  /** Post a short "Looking into it…" first, because the answer needs slow lookups. */
  ackFirst: boolean;
  /** A request to change tickets: plan and make the changes, then reply. */
  actOnTickets?: boolean;
  /**
   * Work asked for without a ticket: the employee works only from a ticket (its branch is
   * named after it), so the reply asks for one and the request waits for it.
   */
  askForTicket?: boolean;
}

export interface DecisionPolicy {
  /** Below this the classification is treated as a guess. */
  confidenceFloor: number;
}

export const DEFAULT_POLICY: DecisionPolicy = { confidenceFloor: 0.6 };

const decision = (action: DecisionAction, reason: string, needs: Need[] = []): Decision => ({
  action,
  reasons: [reason],
  needs,
  ackFirst: false,
});

/**
 * What the employee does with a message (Phase 2 plan, step 4). Plain rules over the facts
 * and the classification, so every outcome can be explained and tested. `classification` is
 * null when the classifier failed or is switched off.
 */
export function decide(
  facts: AddressingFacts,
  c: Classification | null,
  policy: DecisionPolicy = DEFAULT_POLICY,
): Decision {
  if (facts.from_self) return decision('ignore', "It is the employee's own message");

  const direct = directlyAddressed(facts);
  if (!facts.sender_is_member && !facts.sender_in_domain) {
    return direct
      ? decision('decline', 'The sender is outside the organization')
      : decision('ignore', 'From outside the organization and not addressed to the employee');
  }

  if (copiedOnly(facts)) {
    return decision('remember', 'Only copied (Cc) and not named: kept for memory, no reply');
  }

  // Never hand a message to a person: when it can't tell what is wanted, it asks.
  if (!c) {
    return direct || facts.name_in_text
      ? decision('reply', 'Could not tell what is wanted; asking the sender to clarify')
      : decision('remember', 'The message could not be classified; kept for memory only');
  }

  const guess = c.confidence < policy.confidenceFloor;
  if (!direct) {
    if (c.addressed_to_me === 'not_addressed') {
      return decision('remember', 'Not meant for the employee; kept for memory');
    }
    if (guess || !c.should_respond) {
      return decision('remember', 'Not clearly meant for the employee; kept for memory');
    }
  }

  if (guess || c.intent === 'unclear') {
    return decision('reply', 'Unclear what is wanted; asking the sender to clarify');
  }

  switch (c.intent) {
    case 'social':
      return c.should_respond
        ? decision('reply', 'A short social reply')
        : decision('remember', 'Small talk; no reply needed');
    case 'fyi':
      return decision('remember', 'Information only; kept in memory');
    case 'feedback':
      return decision('reply', 'Feedback on earlier work; acknowledging it', ['memory']);
    case 'work_request':
      // Ticket work it can do itself now: comment, move, take the ticket.
      if (c.references.ticket_keys.length > 0 || c.needs.includes('tickets')) {
        return {
          action: 'reply',
          reasons: ['A request about a ticket: making the change and confirming it'],
          needs: [...new Set<Need>(['tickets', ...c.needs])],
          ackFirst: true,
          actOnTickets: true,
        };
      }
      return {
        ...decision(
          'reply',
          'A work request without a ticket: asking for the ticket to work from',
          c.needs,
        ),
        askForTicket: true,
      };
    case 'question':
    case 'status_check': {
      const needs: Need[] = c.needs.length > 0 ? c.needs : ['memory'];
      const reasons = [
        c.intent === 'question' ? 'A question to answer' : 'A status check to answer',
      ];
      if (needs.includes('code')) reasons.push('Needs the code: asking its coding agent');
      return {
        action: 'reply',
        reasons,
        needs,
        ackFirst: needs.includes('tickets') || needs.includes('code'),
      };
    }
  }
}
