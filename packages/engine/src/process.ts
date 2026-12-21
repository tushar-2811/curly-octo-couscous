import { aiAllowance } from './allowance';
import {
  withTenant,
  type ColleagueQuestion,
  type Database,
  type InboundMessage,
  type Kysely,
  type MemoryItem,
  type MessageDecision,
  type OutboundMessage,
} from '@aiw/db';
import type { Logger } from '@aiw/logger';
import { recordChange } from '@aiw/platform';
import { PROMPT_VERSION, type Classification } from './classification';
import {
  ackText,
  ANSWER_PROMPT_VERSION,
  draftReply,
  fallbackReply,
  replyTask,
  type Evidence,
} from './answer';
import { fillerIn } from './voice/house';
import { personaBlock } from './voice/persona';
import { classifyMessage } from './classifier';
import type { Embedder } from './embeddings';
import { loadConversation, toPromptLines } from './context';
import { alreadyDoneFor, burstOf, readTogether, repeatOf } from './bursts';
import { currentWork } from './code/current';
import { channelFor, handlesForIdentity } from './channels/registry';
import { orgChartEvidence } from './org-chart';
import { roleKit } from './code/kits';
import { runTicketActions, type WorkQueue } from './tickets/actions';
import { ticketEvidence } from './tickets/evidence';
import type { TicketDirectory } from './tickets/directory';
import { answerCodeQuestion, type CodeDeps } from './code/questions';
import type { TicketReader, TicketWriter } from './tickets/types';
import { applyMentions, mentionablePeople } from './mentions';
import { embedQuery, readersFor, rememberMessage, searchMemory } from './memory';
import { decide, DEFAULT_POLICY, type Decision, type DecisionPolicy } from './decide';
import {
  askableColleagues,
  askedOf,
  closeQuestion,
  colleagueLabel,
  recordQuestion,
  type Colleague,
} from './colleagues';
import { computeFacts, copiedOnly, type AddressingFacts } from './facts';
import { LlmError, type LlmErrorCode, type StructuredLlm, type StructuredResult } from './llm';

export interface EngineDeps {
  db: Kysely<Database>;
  /** Null when no model is configured: messages are stored and decided without one. */
  llm: StructuredLlm | null;
  /** Null when no embedding key is set: memory is searched by words only. */
  embedder?: Embedder | null;
  /** The ticket tracker, read-only. Null when none is connected: questions that need it say so. */
  tickets?: TicketReader | null;
  /** Changing tickets. Null unless enabled: requests are answered without changes. */
  ticketWriter?: TicketWriter | null;
  /** Most ticket changes one employee may make in an hour (default 20). */
  ticketActionsPerHour?: number;
  /**
   * Each employee's own ticket tracker account, from its tool connections. When set, it is
   * used instead of `tickets` and `ticketWriter`.
   */
  ticketDirectory?: TicketDirectory | null;
  /** Code questions: the employee's coding agent in a sandboxed checkout. Null when off. */
  code?: CodeDeps | null;
  /** Ticket work (writing the code for a ticket): queues it. Null when off. */
  work?: WorkQueue | null;
  /** Ticket work waiting for an answer: this message may be it (code/work.ts). */
  resumeWork?:
    | ((input: {
        orgId: string;
        employeeId: string;
        message: InboundMessage;
        ticketKey: string | null;
      }) => Promise<{ sessionId: string; issueKey: string; question: string } | null>)
    | null;
  /** Send a queued reply right away (Chat). Used for "Looking into it…" before slow work. */
  deliverNow?: (reply: OutboundMessage) => Promise<OutboundMessage>;
  logger: Logger;
  policy?: DecisionPolicy;
}

export interface ProcessResult {
  message: InboundMessage;
  decision: MessageDecision;
  facts: AddressingFacts;
  classification: Classification | null;
  corrections: string[];
  /** The memory item saved for this message, when it was worth keeping. */
  memory: MemoryItem | null;
  /** The "looking into it" note and the reply, oldest first. */
  replies: OutboundMessage[];
  /** True when the message had already been decided and nothing ran again. */
  alreadyDecided: boolean;
  /** Ticket work this message queued, still waiting to run. */
  workIds: string[];
}

export class EngineError extends Error {
  constructor(
    public readonly code: 'not_found' | 'not_ai_employee',
    message: string,
  ) {
    super(message);
    this.name = 'EngineError';
  }
}

/**
 * Decide what an AI employee does with one received message: work out the addressing
 * facts, classify, apply the rules and save the decision. Safe to call again: a decided
 * message returns its decision; a failed one is tried again.
 */
export async function processMessage(
  deps: EngineDeps,
  orgId: string,
  messageId: string,
): Promise<ProcessResult> {
  const log = deps.logger.child({ message_id: messageId, org_id: orgId });
  const started = performance.now();

  const loaded = await withTenant(deps.db, orgId, async (trx) => {
    const message = await trx
      .selectFrom('conversations.inbound_messages')
      .selectAll()
      .where('id', '=', messageId)
      // Locked while it is loaded, so a message being merged into it waits (bursts.ts).
      .forUpdate()
      .executeTakeFirst();
    if (!message) throw new EngineError('not_found', 'Message not found');
    if (message.status === 'decided') {
      const decision = await trx
        .selectFrom('conversations.message_decisions')
        .selectAll()
        .where('message_id', '=', messageId)
        .orderBy('id', 'desc')
        .executeTakeFirstOrThrow();
      const replies = await trx
        .selectFrom('conversations.outbound_messages')
        .selectAll()
        .where('in_reply_to', '=', messageId)
        .orderBy('id')
        .execute();
      // Work it queued that never started (the last attempt stopped early): start it now.
      const queued = await trx
        .selectFrom('conversations.code_sessions')
        .select('id')
        .where('message_id', '=', messageId)
        .where('kind', '=', 'change')
        .where('status', '=', 'queued')
        .execute();
      return { done: true as const, message, decision, replies, workIds: queued.map((q) => q.id) };
    }
    const employee = await trx
      .selectFrom('workforce.members as m')
      .innerJoin('workforce.ai_profiles as p', 'p.member_id', 'm.id')
      .select(['m.id', 'm.display_name', 'm.email', 'm.title', 'p.role_key', 'p.instructions'])
      .where('m.id', '=', message.employee_id)
      .where('m.type', '=', 'ai')
      .executeTakeFirst();
    if (!employee) throw new EngineError('not_ai_employee', 'The recipient is not an AI employee');
    // Messages the same person sent just before this one: read with it, as one.
    const burst = await burstOf(trx, message.id);
    const burstIds = burst.map((b) => b.id);
    const [org, identities, thread, repeat, alreadyDone] = await Promise.all([
      trx
        .selectFrom('workforce.organizations')
        .select('domain')
        .where('id', '=', orgId)
        .executeTakeFirstOrThrow(),
      trx
        .selectFrom('workforce.external_identities')
        .select(['email_address', 'provider', 'provider_user_id'])
        .where('member_id', '=', employee.id)
        .where('connection_status', 'in', ['connected', 'reauth_required'])
        .execute(),
      loadConversation(trx, message, { id: employee.id, name: employee.display_name }, burstIds),
      burst.length === 0 ? repeatOf(trx, message, employee.display_name) : Promise.resolve(null),
      alreadyDoneFor(trx, burstIds),
    ]);
    await trx
      .updateTable('conversations.inbound_messages')
      .set({ status: 'processing' })
      .where('id', '=', messageId)
      .execute();
    return {
      done: false as const,
      message: readTogether(message, burst),
      burst,
      employee,
      org,
      identities,
      thread,
      repeat,
      alreadyDone,
    };
  });

  if (loaded.done) {
    log.info({ action: loaded.decision.action }, 'message already decided');
    return {
      message: loaded.message,
      decision: loaded.decision,
      facts: loaded.decision.facts as unknown as AddressingFacts,
      classification: loaded.decision.classification as Classification | null,
      corrections: [],
      memory: null,
      replies: loaded.replies,
      alreadyDecided: true,
      workIds: loaded.workIds,
    };
  }

  const { message, burst, employee, org, identities, thread, repeat, alreadyDone } = loaded;
  if (burst.length > 0) {
    log.info(
      { merged: burst.map((b) => b.id), messages: burst.length + 1 },
      'reading their messages together, as one',
    );
  }
  if (repeat) log.info({ repeat_of: repeat.id }, 'the same message again: answered already');
  // Guardrail: the organization's AI work is paused, or this month's token limit is used.
  const allowance = await withTenant(deps.db, orgId, (trx) => aiAllowance(trx, orgId));
  const blocked = allowance.allowed ? null : allowance;
  if (blocked) {
    log.warn(
      { code: `ai_${blocked.reason}`, used: blocked.used, limit: blocked.limit },
      'ai work not allowed; deciding without the model',
    );
  }
  const emails = [employee.email, ...identities.map((i) => i.email_address)].filter(
    (e): e is string => Boolean(e),
  );
  // How this channel works (addressing, mentions, style…): the core never names a product.
  const channel = channelFor(message.source);
  const facts = computeFacts(
    {
      addressing: channel.addressing,
      sendersAreColleagues: channel.sendersAreColleagues,
      spaceType: message.space_type,
      senderEmail: message.sender_email,
      body: message.body,
      subject: message.subject,
      mentions: message.mentions,
      to: message.to_addresses,
      cc: message.cc_addresses,
    },
    {
      memberId: employee.id,
      displayName: employee.display_name,
      emails,
      // How its linked accounts appear in mentions (each connector registers its form).
      handles: identities.flatMap((i) => handlesForIdentity(i.provider, i.provider_user_id)),
    },
    {
      orgDomain: org.domain,
      senderIsMember: message.sender_member_id !== null,
      inMyThread: thread.some((t) => t.fromEmployee),
    },
  );

  // Questions between colleagues in this chat: one it asked the sender (this may be the
  // answer), or one the sender asked it (answering that is never capped).
  const [myQuestion, theirQuestion] =
    !facts.from_self && message.sender_member_id && message.space_name
      ? await withTenant(deps.db, orgId, (trx) =>
          Promise.all([
            askedOf(trx, {
              askerId: employee.id,
              colleagueId: message.sender_member_id!,
              spaceName: message.space_name!,
            }),
            askedOf(trx, {
              askerId: message.sender_member_id!,
              colleagueId: employee.id,
              spaceName: message.space_name!,
            }),
          ]),
        ).catch((err: unknown) => {
          log.error({ err }, 'could not look for questions between colleagues');
          return [null, null] as const;
        })
      : ([null, null] as const);
  // The answer to its question: passed on to the person who was waiting, no reply here.
  const relay =
    myQuestion && deps.llm && !blocked
      ? await draftRelay(deps.llm, deps.db, orgId, {
          employee,
          question: myQuestion,
          answer: message,
        }).catch((err: unknown) => {
          log.error({ err, question_id: myQuestion.id }, 'could not pass the answer on');
          return null;
        })
      : null;
  if (myQuestion && relay && relay.answered === 'no') {
    log.info({ question_id: myQuestion.id }, 'the colleague wrote, but not an answer yet');
  }
  const relaying = relay !== null && relay.answered !== 'no';

  // Another AI employee it already answered lately: no reply, so two of them can't keep
  // replying to each other. A fixed rule, never left to the model.
  const aiLoop =
    !facts.from_self && message.sender_member_id
      ? await recentAiReplies(deps.db, orgId, employee.id, message.sender_member_id).catch(
          (err: unknown) => {
            log.error({ err }, 'could not check replies to another AI employee');
            return null;
          },
        )
      : null;
  const aiCapped =
    !relaying && !theirQuestion && aiLoop !== null && aiLoop.replies >= AI_REPLY_LIMIT;
  if (aiCapped) {
    log.warn(
      { sender_member_id: message.sender_member_id, replies: aiLoop.replies },
      'from another AI employee it already answered lately: no reply',
    );
  }

  // Skip the model when the rules already decide without it.
  const ccOnly = copiedOnly(facts);
  const skipModel =
    repeat !== null ||
    ccOnly ||
    facts.from_self ||
    (!facts.sender_is_member && !facts.sender_in_domain) ||
    aiCapped ||
    relaying ||
    blocked !== null;
  let classification: Classification | null = null;
  let corrections: string[] = [];
  let call: StructuredResult | null = null;
  let errorCode: LlmErrorCode | null = null;
  let retryable = false;
  if (!skipModel && !deps.llm) {
    errorCode = 'not_configured';
    log.warn('no language model configured; deciding without a classification');
  } else if (!skipModel && deps.llm) {
    try {
      const result = await classifyMessage(deps.llm, {
        employee: { name: employee.display_name, role: employee.title ?? employee.role_key },
        message: {
          source: message.source,
          spaceType: message.space_type,
          senderName: message.sender_name ?? message.sender_email,
          subject: message.subject,
          body: message.body,
        },
        facts,
        thread: toPromptLines(thread),
      });
      ({ classification, corrections, call } = result);
      if (corrections.length > 0) log.info({ corrections }, 'classification corrected by facts');
    } catch (err) {
      if (!(err instanceof LlmError)) {
        await markFailed(deps, orgId, messageId, err);
        throw err;
      }
      errorCode = err.code;
      retryable = err.retryable;
      log.error({ err, code: err.code, retryable: err.retryable }, 'classification failed');
    }
  }

  let decision: Decision = relaying
    ? {
        action: 'remember',
        reasons: [
          `${relay!.colleague} answered the question it asked them: passed on to ${relay!.waiting}`,
        ],
        needs: [],
        ackFirst: false,
      }
    : aiCapped
      ? {
          action: 'remember',
          reasons: [
            `From another AI employee (${aiLoop!.name}) it already answered in the last hour: kept for memory, no reply, so the two can't keep replying to each other`,
          ],
          needs: [],
          ackFirst: false,
        }
      : repeat && !facts.from_self
        ? {
            action: 'remember',
            reasons: [
              `The same as their message at ${repeat.at.toISOString().slice(11, 16)} UTC, answered already: no second reply`,
            ],
            needs: [],
            ackFirst: false,
          }
        : decide(facts, classification, deps.policy ?? DEFAULT_POLICY);
  // The ticket for work asked for earlier in this conversation (it asked for one): start it.
  const namedKeys = ticketKeysIn([message.subject, message.body].filter(Boolean).join('\n'));
  const ticketFor =
    namedKeys.length > 0 &&
    !facts.from_self &&
    message.sender_member_id &&
    decision.action !== 'ignore' &&
    decision.action !== 'decline'
      ? await waitingTicketRequest(deps.db, orgId, employee.id, message).catch((err: unknown) => {
          log.error({ err }, 'could not look for work waiting for a ticket');
          return null;
        })
      : null;
  if (ticketFor) {
    log.info(
      { request_id: ticketFor.id, keys: namedKeys },
      'a ticket for work asked for earlier; starting it',
    );
    decision = {
      action: 'reply',
      reasons: [
        `Names the ticket (${namedKeys.join(', ')}) for work ${ticketFor.requester} asked for earlier: starting it`,
      ],
      needs: [...new Set<Decision['needs'][number]>(['tickets', ...decision.needs])],
      ackFirst: true,
      actOnTickets: true,
    };
  }
  if (blocked && decision.action !== 'ignore') {
    // No model calls and no coding: keep it, and say why in the inbox.
    decision = {
      ...decision,
      action: 'remember',
      reasons: [`${blocked.explanation}; kept for memory`, ...decision.reasons],
      ackFirst: false,
      actOnTickets: false,
    };
  } else if (!deps.llm && (decision.action === 'reply' || decision.action === 'acknowledge')) {
    // Without a model nothing can be written; keep it rather than claim a reply.
    decision = {
      ...decision,
      action: 'remember',
      reasons: ['No model is configured, so it cannot reply; kept for memory', ...decision.reasons],
      ackFirst: false,
    };
  }

  const saved = await withTenant(deps.db, orgId, async (trx) => {
    const row = await trx
      .insertInto('conversations.message_decisions')
      .values({
        org_id: orgId,
        message_id: messageId,
        facts: JSON.stringify(facts),
        classification: classification ? JSON.stringify(classification) : null,
        action: decision.action,
        reasons: [...decision.reasons, ...corrections.map((c) => `Corrected: ${c}`)],
        needs: decision.needs,
        model: call?.model ?? (skipModel ? null : (deps.llm?.model ?? null)),
        prompt_version: skipModel ? null : PROMPT_VERSION,
        latency_ms: call?.latencyMs ?? null,
        input_tokens: call?.inputTokens ?? null,
        output_tokens: call?.outputTokens ?? null,
        error_code: errorCode,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const updated = await trx
      .updateTable('conversations.inbound_messages')
      .set({
        // A temporary model failure leaves the message to be tried again.
        status: retryable ? 'failed' : 'decided',
        last_error: errorCode ? `Classification failed: ${errorCode}` : null,
      })
      .where('id', '=', messageId)
      .returningAll()
      .executeTakeFirstOrThrow()
      // What the rest of the work reads: this message with the ones read together with it.
      .then((row) => readTogether(row, burst));
    if (decision.action === 'decline') {
      await recordChange(
        trx,
        { orgId, actorMemberId: null, requestId: null },
        {
          action: 'message.declined',
          resourceType: 'member',
          resourceId: employee.id,
          details: { message_id: messageId, source: message.source, reason: decision.reasons[0] },
        },
      );
    }
    return { row, updated };
  });

  // The answer goes to the conversation that was waiting for it, as a later message there.
  if (relaying && myQuestion && relay) {
    try {
      const update = await withTenant(deps.db, orgId, async (trx) => {
        await closeQuestion(trx, myQuestion.id, {
          status: 'answered',
          answerMessageId: messageId,
          answer: message.body,
        });
        return trx
          .insertInto('conversations.outbound_messages')
          .values({
            org_id: orgId,
            employee_id: employee.id,
            in_reply_to: myQuestion.message_id,
            kind: 'update',
            body: relay.body,
            status: relay.test ? 'draft' : 'queued',
            answered: relay.answered,
            sources: '[]',
            model: relay.call.model,
            latency_ms: relay.call.latencyMs,
            input_tokens: relay.call.inputTokens,
            output_tokens: relay.call.outputTokens,
            error_code: null,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
      });
      log.info(
        { question_id: myQuestion.id, update_id: update.id, waiting: relay.waiting },
        'answer from a colleague passed on',
      );
      if (deps.deliverNow && update.status === 'queued') {
        await deps
          .deliverNow(update)
          .catch((err: unknown) =>
            log.error({ err, update_id: update.id }, 'could not send the answer on yet'),
          );
      }
    } catch (err) {
      log.error({ err, question_id: myQuestion.id }, 'could not record the answer');
    }
  }

  // Memory and the reply. A message left to retry gets them on the next attempt.
  const memoryDeps = { db: deps.db, embedder: deps.embedder ?? null, logger: log };
  const keep = !retryable && decision.action !== 'ignore' && decision.action !== 'decline';
  const wantsReply =
    !retryable &&
    deps.llm !== null &&
    (decision.action === 'reply' || decision.action === 'acknowledge');
  const queryText = [message.subject, message.body].filter(Boolean).join('\n');
  const [memory, vector] = await Promise.all([
    keep
      ? rememberMessage(memoryDeps, orgId, saved.updated).catch((err: unknown) => {
          log.error({ err }, 'could not save the message to memory');
          return null;
        })
      : Promise.resolve(null),
    wantsReply ? embedQuery(memoryDeps, queryText) : Promise.resolve(null),
  ]);

  let replies: OutboundMessage[] = [];
  const workIds: string[] = [];
  if (wantsReply && deps.llm) {
    const outStatus: 'draft' | 'queued' = channel.test ? 'draft' : 'queued';
    const base = { org_id: orgId, employee_id: employee.id, in_reply_to: messageId };
    // Slow lookups ahead: save and send "Looking into it…" before doing them.
    // Only where the channel suits it (not email or ticket comments: one complete reply).
    const ackRows =
      decision.ackFirst && channel.ackBeforeSlowWork
        ? await insertReplies(deps, orgId, [
            {
              ...base,
              kind: 'ack',
              body: ackText(messageId),
              status: outStatus,
              answered: null,
              sources: '[]',
              model: null,
              latency_ms: null,
              input_tokens: null,
              output_tokens: null,
              error_code: null,
            },
          ])
        : [];
    if (deps.deliverNow && ackRows[0]?.status === 'queued') {
      try {
        ackRows[0] = await deps.deliverNow(ackRows[0]);
      } catch (err) {
        log.warn({ err }, 'could not send the "looking into it" note; carrying on with the reply');
      }
    }
    const readers = readersFor(saved.updated);
    const wantsOrgChart = decision.needs.includes('people_directory');
    // The employee's own tracker account (its tool connection), else the configured one.
    const own = deps.ticketDirectory
      ? await deps.ticketDirectory.forEmployee(orgId, employee.id).catch((err: unknown) => {
          log.error({ err }, 'could not load the employee ticket tracker');
          return null;
        })
      : undefined;
    const reader: TicketReader | null =
      own !== undefined ? (own?.tracker ?? null) : (deps.tickets ?? null);
    const actor: TicketWriter | null =
      own !== undefined ? (own?.canAct ? own.tracker : null) : (deps.ticketWriter ?? null);
    // A comment on a ticket is about that ticket, even when it does not name it.
    const ticketOfMessage = channel.ticketOf?.(message) ?? null;
    const [memoryHits, tickets, orgChart, working] = await Promise.all([
      withTenant(deps.db, orgId, (trx) =>
        searchMemory(trx, {
          employeeId: employee.id,
          readers,
          text: queryText,
          vector,
          excludeSourceIds: [messageId],
        }),
      ),
      ticketEvidence(reader, {
        needed: decision.needs.includes('tickets') || ticketOfMessage !== null,
        keys: [
          ...(ticketOfMessage ? [ticketOfMessage] : []),
          ...(classification?.references.ticket_keys ?? []),
          ...(ticketFor ? namedKeys : []),
        ],
        text: queryText,
        summary: classification?.summary ?? null,
        ignore: employee.display_name.split(/\s+/),
        context: [...thread].reverse().map((t) => t.text),
        logger: log,
      }),
      wantsOrgChart
        ? withTenant(deps.db, orgId, (trx) =>
            orgChartEvidence(trx, {
              employeeId: employee.id,
              senderMemberId: message.sender_member_id,
              people: classification?.references.people ?? [],
              text: queryText,
            }),
          ).catch((err: unknown) => {
            log.error({ err }, 'org chart lookup failed; answering without it');
            return { items: [], notes: ['The org chart could not be read just now.'] };
          })
        : Promise.resolve({ items: [], notes: [] }),
      withTenant(deps.db, orgId, (trx) => currentWork(trx, employee.id)).catch((err: unknown) => {
        log.error({ err }, 'could not list the current work; replying without it');
        return [] as string[];
      }),
    ]);
    if (wantsOrgChart) {
      log.info(
        {
          people: orgChart.items.filter((i) => i.kind === 'person').length,
          teams: orgChart.items.filter((i) => i.kind === 'team').length,
        },
        'org chart looked up',
      );
    }
    // A question about the code: ask the employee's coding agent, with what is known so far.
    const codeNotes: string[] = [];
    let codeEvidence: Evidence | null = null;
    if (decision.needs.includes('code') && deps.code) {
      const code = await answerCodeQuestion(deps.code, {
        orgId,
        employee: { id: employee.id, name: employee.display_name },
        message: saved.updated,
        question: queryText,
        repoHints: classification?.references.repos ?? [],
        ticketKeys: tickets.tickets.map((t) => t.key),
        context: [
          ...thread.map((t) => `${t.sender}: ${t.text}`),
          ...tickets.items.map((i) => i.content),
        ].join('\n'),
      });
      codeEvidence = code.evidence;
      codeNotes.push(...code.notes);
    }
    // A request to change tickets: do it now, within the guardrails, then confirm in the reply.
    const ticketNotes: string[] = [];
    // An answer to a question its ticket work asked (here or on the ticket): carry on with it.
    const resumed =
      deps.resumeWork &&
      message.sender_member_id &&
      !facts.from_self &&
      classification?.intent !== 'social'
        ? await deps
            .resumeWork({
              orgId,
              employeeId: employee.id,
              message: saved.updated,
              ticketKey: ticketOfMessage,
            })
            .catch((err: unknown) => {
              log.error({ err }, 'could not check for ticket work waiting for an answer');
              return null;
            })
        : null;
    if (resumed) {
      workIds.push(resumed.sessionId);
      ticketNotes.push(
        `This message answers the question you asked while working on ${resumed.issueKey} ("${resumed.question.slice(0, 300)}"). You are carrying on with the work now, with their answer, and will post the pull request here when it is ready. Thank them and say exactly that, in one or two sentences.`,
      );
    } else if (decision.actOnTickets) {
      if (!actor) {
        ticketNotes.push(
          'You cannot change tickets yet (it is not switched on). Say what you would do instead.',
        );
      } else if (ticketFor && (tickets.searched || tickets.tickets.length === 0)) {
        ticketNotes.push(
          `They named ${namedKeys.join(', ')} for the work ${ticketFor.requester} asked for, but you could not find that ticket or cannot see it. Say so and ask them to check the key. Do not start the work yet.`,
        );
      } else if (tickets.searched || tickets.tickets.length === 0) {
        ticketNotes.push('No ticket was changed: none was named, so ask which ticket they mean.');
      } else {
        const actions = await runTicketActions(
          {
            db: deps.db,
            llm: deps.llm,
            writer: actor,
            logger: log,
            perHour: deps.ticketActionsPerHour ?? 20,
            work: deps.work ?? null,
          },
          {
            orgId,
            employee: { id: employee.id, name: employee.display_name },
            work: roleKit(employee.role_key).work,
            message: saved.updated,
            thread: toPromptLines(thread),
            memory: memoryHits.slice(0, MEMORY_FOR_PLAN).map((h) => h.content),
            currentWork: working,
            alreadyDone,
            tickets: tickets.tickets,
            via: channel.name,
            repoHints: classification?.references.repos ?? [],
            ...(ticketFor
              ? { earlierRequest: { sender: ticketFor.requester, text: ticketFor.request } }
              : {}),
          },
        );
        ticketNotes.push(...actions.notes);
        workIds.push(...actions.workIds);
        if (ticketFor && actions.workIds.length > 0) {
          await withTenant(deps.db, orgId, (trx) =>
            trx
              .updateTable('conversations.ticket_requests')
              .set({
                status: 'started',
                issue_key: tickets.tickets[0]?.key ?? namedKeys[0] ?? null,
                started_by: messageId,
                updated_at: new Date(),
              })
              .where('id', '=', ticketFor.id)
              .execute(),
          ).catch((err: unknown) => log.error({ err }, 'could not mark the request as started'));
        }
      }
    } else if (decision.askForTicket) {
      // It works only from a ticket: ask for one, and remember the request until it comes.
      await withTenant(deps.db, orgId, (trx) =>
        trx
          .insertInto('conversations.ticket_requests')
          .values({
            org_id: orgId,
            employee_id: employee.id,
            message_id: messageId,
            conversation_key: message.conversation_key,
            requester: (message.sender_name ?? message.sender_email ?? 'Someone').slice(0, 300),
            request: [message.subject, message.body].filter(Boolean).join('\n').slice(0, 8000),
          })
          .onConflict((oc) => oc.column('message_id').doNothing())
          .execute(),
      ).catch((err: unknown) => log.error({ err }, 'could not remember the work request'));
      ticketNotes.push(
        'They asked you to do work but named no ticket. You work only from a Jira ticket: your branch is named after it (for example feature/PF-9870-yourname) and the work is tracked there. Ask them for the ticket key (for example PF-9870) and say you will start as soon as they share it here. Do not start or promise the work, do not say you noted it, and do not offer to create the ticket yourself.',
      );
    }
    // Who the reply may @mention: the sender and the people the answer is about.
    const provider = reader?.provider ?? null;
    const mentionable = channel.mentions
      ? await withTenant(deps.db, orgId, (trx) =>
          mentionablePeople(trx, {
            employeeId: employee.id,
            sender: {
              memberId: message.sender_member_id,
              name: message.sender_name,
              email: message.sender_email,
              // Their account on this channel (e.g. a ticket commenter's account).
              handles: message.sender_external_id
                ? { [message.source]: message.sender_external_id }
                : {},
            },
            memberIds: orgChart.items.filter((i) => i.kind === 'person').map((i) => i.id),
            names: tickets.tickets.flatMap((t) =>
              [t.assignee?.name, t.reporter?.name].filter((n): n is string => Boolean(n)),
            ),
            // On a ticket's own comments, people on it can be mentioned even if not in the app.
            extra:
              ticketOfMessage && provider
                ? tickets.tickets.flatMap((t) =>
                    [t.assignee, t.reporter, ...t.commenters]
                      .filter((p): p is NonNullable<typeof p> => Boolean(p))
                      .map((p) => ({
                        name: p.name,
                        email: null,
                        memberId: null,
                        handles: { [provider]: p.id },
                      })),
                  )
                : [],
          }),
        ).catch((err: unknown) => {
          log.warn({ err }, 'could not list people to mention');
          return [];
        })
      : [];
    // The org chart and tickets first: they are the current state; memory is what people said.
    const evidence: Evidence[] = [
      ...(codeEvidence ? [codeEvidence] : []),
      ...orgChart.items,
      ...tickets.items,
      ...memoryHits.map((h) => ({
        id: h.id,
        source: 'memory' as const,
        kind: h.kind,
        content: h.content,
        occurred_at: h.occurred_at,
      })),
    ];
    const task = replyTask(decision, classification);
    // A question it may not be able to answer: colleagues it could ask, within its limits.
    const askable =
      task === 'answer' && message.sender_member_id
        ? await withTenant(deps.db, orgId, (trx) =>
            askableColleagues(trx, {
              employeeId: employee.id,
              senderMemberId: message.sender_member_id,
              spaceName: message.space_name,
            }),
          ).catch((err: unknown) => {
            log.error({ err }, 'could not list colleagues to ask');
            return { colleagues: [] as Colleague[], why: 'lookup failed' };
          })
        : { colleagues: [] as Colleague[], why: null };
    let ask: { colleague: Colleague; question: string } | null = null;
    let row: Parameters<typeof insertReplies>[2][number];
    try {
      const draft = await draftReply(deps.llm, {
        employee: {
          name: employee.display_name,
          role: employee.title ?? employee.role_key,
          persona: personaBlock({
            roleKey: employee.role_key,
            instructions: employee.instructions,
          }),
        },
        channel: { name: channel.name, style: channel.style },
        mentionable: mentionable.map((p) => p.name),
        senderName: message.sender_name ?? message.sender_email ?? 'Someone',
        where:
          message.space_type === 'email'
            ? `an email${message.subject ? ` with the subject "${message.subject}"` : ''}`
            : message.space_type === 'direct'
              ? 'direct message to you'
              : (message.space_name ?? 'a shared space'),
        body: queryText,
        thread: toPromptLines(thread),
        currentWork: working,
        alreadyDone,
        task,
        evidence,
        unavailable: decision.needs.filter(
          (n) =>
            n !== 'memory' &&
            n !== 'people_directory' &&
            !(n === 'tickets' && tickets.available) &&
            !(n === 'code' && deps.code),
        ),
        notes: [...tickets.notes, ...orgChart.notes, ...ticketNotes, ...codeNotes],
        ...(askable.colleagues.length > 0
          ? { colleagues: askable.colleagues.map(colleagueLabel) }
          : {}),
      });
      if (draft.ask) {
        const named = draft.ask.colleague.toLowerCase();
        const colleague = askable.colleagues.find(
          (c) => c.name.toLowerCase() === named || colleagueLabel(c).toLowerCase() === named,
        );
        if (colleague) ask = { colleague, question: draft.ask.question };
        else log.warn({ named: draft.ask.colleague }, 'asked someone not on the list: not sent');
      }
      const mentioned = applyMentions(draft.reply, mentionable, {
        mentions: channel.mentions,
        inSpace: message.space_type === 'space' || message.space_type === 'group',
        senderEmail: message.sender_email,
        senderName: message.sender_name,
      });
      row = {
        ...base,
        kind: 'reply',
        // Some channels sign replies (email); others show who sent them.
        body: channel.signature ? `${mentioned.body}\n\n${employee.display_name}` : mentioned.body,
        mentions: JSON.stringify(mentioned.mentions),
        status: outStatus,
        answered: draft.answered,
        sources: JSON.stringify(
          draft.used.map((u) => ({
            source: u.source,
            ...(u.system ? { system: u.system } : {}),
            id: u.id,
            ...(u.label ? { label: u.label } : {}),
            ...(u.url ? { url: u.url } : {}),
            snippet: u.content.slice(0, 300),
          })),
        ),
        model: draft.call.model,
        latency_ms: draft.call.latencyMs,
        input_tokens: draft.call.inputTokens,
        output_tokens: draft.call.outputTokens,
        error_code: null,
      };
      // Sounding like a bot is logged, not blocked: the reply still goes out.
      const filler = fillerIn(draft.reply);
      if (filler.length > 0)
        log.warn({ filler, task }, 'the reply has phrases outside the house voice');
      log.info(
        {
          task,
          answered: draft.answered,
          evidence: evidence.length,
          tickets: tickets.items.length,
          used: draft.used.length,
          model_ms: draft.call.latencyMs,
          input_tokens: draft.call.inputTokens,
          output_tokens: draft.call.outputTokens,
          prompt_version: ANSWER_PROMPT_VERSION,
        },
        'reply drafted',
      );
    } catch (err) {
      if (!(err instanceof LlmError)) throw err;
      // Say so rather than stay silent; the error code stays on the reply for the logs.
      log.error({ err, code: err.code }, 'could not draft a reply; sending a short fallback');
      const fallback = fallbackReply(err.code);
      row = {
        ...base,
        kind: 'reply',
        body: channel.signature ? `${fallback}\n\n${employee.display_name}` : fallback,
        status: outStatus,
        answered: 'no',
        sources: '[]',
        model: deps.llm.model,
        latency_ms: null,
        input_tokens: null,
        output_tokens: null,
        error_code: err.code,
      };
    }
    replies = [...ackRows, ...(await insertReplies(deps, orgId, [row]))];
    // The question goes after the reply that says it is checking: sent in the same order.
    if (ask) {
      const q = ask;
      try {
        const askRow = await withTenant(deps.db, orgId, async (trx) => {
          const out = await trx
            .insertInto('conversations.outbound_messages')
            .values({
              ...base,
              kind: 'ask',
              body: q.question.slice(0, 2000),
              status: outStatus,
              answered: null,
              sources: '[]',
              model: null,
              latency_ms: null,
              input_tokens: null,
              output_tokens: null,
              error_code: null,
            })
            .returningAll()
            .executeTakeFirstOrThrow();
          await recordQuestion(trx, {
            orgId,
            employeeId: employee.id,
            colleagueId: q.colleague.id,
            messageId,
            outboundId: out.id,
            question: q.question,
          });
          return out;
        });
        replies.push(askRow);
        log.info(
          { colleague_id: q.colleague.id, colleague: q.colleague.name, ai: q.colleague.ai },
          'asking a colleague',
        );
      } catch (err) {
        log.error({ err, colleague_id: q.colleague.id }, 'could not ask the colleague');
      }
    } else if (askable.why && task === 'answer') {
      log.debug({ why: askable.why }, 'no colleague offered to ask');
    }
  }

  log.info(
    {
      employee_id: employee.id,
      source: message.source,
      action: decision.action,
      intent: classification?.intent ?? null,
      addressed: classification?.addressed_to_me ?? null,
      confidence: classification?.confidence ?? null,
      needs: decision.needs,
      model: call?.model ?? null,
      model_ms: call?.latencyMs ?? null,
      input_tokens: call?.inputTokens ?? null,
      output_tokens: call?.outputTokens ?? null,
      error_code: errorCode,
      duration_ms: Math.round(performance.now() - started),
    },
    'message decided',
  );

  return {
    message: saved.updated,
    decision: saved.row,
    facts,
    classification,
    corrections,
    memory,
    replies,
    alreadyDecided: false,
    workIds,
  };
}

async function markFailed(deps: EngineDeps, orgId: string, messageId: string, err: unknown) {
  try {
    await withTenant(deps.db, orgId, (trx) =>
      trx
        .updateTable('conversations.inbound_messages')
        .set({
          status: 'failed',
          last_error: (err instanceof Error ? err.message : String(err)).slice(0, 2000),
        })
        .where('id', '=', messageId)
        .execute(),
    );
  } catch (markErr) {
    deps.logger.error({ err: markErr, message_id: messageId }, 'could not mark message failed');
  }
}

async function insertReplies(
  deps: EngineDeps,
  orgId: string,
  rows: {
    org_id: string;
    employee_id: string;
    in_reply_to: string;
    kind: 'reply' | 'ack';
    body: string;
    status: 'draft' | 'queued' | 'failed';
    answered: 'yes' | 'partly' | 'no' | null;
    sources: string;
    model: string | null;
    latency_ms: number | null;
    input_tokens: number | null;
    output_tokens: number | null;
    error_code: string | null;
    /** JSON list of who the reply @mentions. */
    mentions?: string;
  }[],
): Promise<OutboundMessage[]> {
  return withTenant(deps.db, orgId, (trx) =>
    trx.insertInto('conversations.outbound_messages').values(rows).returningAll().execute(),
  );
}

/**
 * The message passing a colleague's answer on to the person who was waiting, in their
 * conversation and its style. answered "no": what the colleague wrote doesn't answer it yet.
 */
async function draftRelay(
  llm: StructuredLlm,
  db: Kysely<Database>,
  orgId: string,
  input: {
    employee: {
      display_name: string;
      title: string | null;
      role_key: string;
      instructions: string | null;
    };
    question: ColleagueQuestion;
    answer: InboundMessage;
  },
): Promise<{
  body: string;
  answered: 'yes' | 'partly' | 'no';
  /** Who was waiting, for the logs and the decision. */
  waiting: string;
  /** Who answered, by their name here. */
  colleague: string;
  test: boolean;
  call: StructuredResult;
}> {
  const [origin, member] = await withTenant(db, orgId, (trx) =>
    Promise.all([
      trx
        .selectFrom('conversations.inbound_messages')
        .selectAll()
        .where('id', '=', input.question.message_id)
        .executeTakeFirstOrThrow(),
      trx
        .selectFrom('workforce.members')
        .select('display_name')
        .where('id', '=', input.question.colleague_id)
        .executeTakeFirst(),
    ]),
  );
  const channel = channelFor(origin.source);
  // Their name here, not their Google account's (which can differ).
  const colleague =
    member?.display_name ??
    input.answer.sender_name ??
    input.answer.sender_email ??
    'Your colleague';
  const waiting = origin.sender_name ?? origin.sender_email ?? 'Someone';
  const draft = await draftReply(llm, {
    employee: {
      name: input.employee.display_name,
      role: input.employee.title ?? input.employee.role_key,
      persona: personaBlock({
        roleKey: input.employee.role_key,
        instructions: input.employee.instructions,
      }),
    },
    channel: { name: channel.name, style: channel.style },
    senderName: waiting,
    where:
      origin.space_type === 'email'
        ? `an email${origin.subject ? ` with the subject "${origin.subject}"` : ''}`
        : origin.space_type === 'direct'
          ? 'direct message to you'
          : (origin.space_name ?? 'a shared space'),
    body: [origin.subject, origin.body].filter(Boolean).join('\n'),
    thread: [],
    task: 'answer',
    evidence: [
      {
        id: input.answer.id,
        source: 'memory',
        kind: 'message',
        content: `${colleague} answered in a direct chat: ${input.answer.body}`,
        occurred_at: input.answer.received_at,
      },
    ],
    unavailable: [],
    notes: [
      `You told ${waiting} you'd check with ${colleague}, and asked them: "${input.question.question.slice(0, 500)}". Their answer is source 1. Write the follow-up to ${waiting}: give the answer and say it came from ${colleague}. If what ${colleague} wrote does not answer it, set answered to "no".`,
    ],
  });
  return {
    body: channel.signature ? `${draft.reply}\n\n${input.employee.display_name}` : draft.reply,
    answered: draft.answered,
    waiting,
    colleague,
    test: Boolean(channel.test),
    call: draft.call,
  };
}

/** Ticket keys written in a message (PF-9870, also inside a ticket link). */
export function ticketKeysIn(text: string): string[] {
  return [...new Set(text.toUpperCase().match(/\b[A-Z][A-Z0-9_]{1,9}-\d{1,7}\b/g) ?? [])].slice(
    0,
    5,
  );
}

/** How long a work request waits for its ticket. */
const TICKET_WAIT_DAYS = 3;

/** Replies to the same other AI employee per window; after that it only remembers. */
export const AI_REPLY_LIMIT = 1;

/** Memory items the ticket action plan reads with the conversation. */
const MEMORY_FOR_PLAN = 5;
const AI_REPLY_WINDOW_MS = 60 * 60_000;

/**
 * When the sender is another AI employee: its name and how many replies this employee sent
 * (or queued) to its messages in the last hour. Null when the sender is a person.
 */
async function recentAiReplies(
  db: Kysely<Database>,
  orgId: string,
  employeeId: string,
  senderId: string,
): Promise<{ name: string; replies: number } | null> {
  return withTenant(db, orgId, async (trx) => {
    const sender = await trx
      .selectFrom('workforce.members')
      .select(['type', 'display_name'])
      .where('id', '=', senderId)
      .executeTakeFirst();
    if (sender?.type !== 'ai') return null;
    const row = await trx
      .selectFrom('conversations.outbound_messages as o')
      .innerJoin('conversations.inbound_messages as i', 'i.id', 'o.in_reply_to')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('o.employee_id', '=', employeeId)
      .where('o.kind', '=', 'reply')
      // Drafted counts too: a reply it means to send.
      .where('o.status', 'in', ['draft', 'queued', 'sent'])
      .where('i.sender_member_id', '=', senderId)
      .where('o.created_at', '>', new Date(Date.now() - AI_REPLY_WINDOW_MS))
      .executeTakeFirstOrThrow();
    return { name: sender.display_name, replies: Number(row.n) };
  });
}

/** The newest work request in this conversation still waiting for a ticket, if any. */
async function waitingTicketRequest(
  db: Kysely<Database>,
  orgId: string,
  employeeId: string,
  message: { id: string; conversation_key: string },
) {
  return withTenant(db, orgId, (trx) =>
    trx
      .selectFrom('conversations.ticket_requests')
      .select(['id', 'requester', 'request'])
      .where('employee_id', '=', employeeId)
      .where('conversation_key', '=', message.conversation_key)
      .where('status', '=', 'waiting')
      .where('message_id', '<>', message.id)
      .where('created_at', '>', new Date(Date.now() - TICKET_WAIT_DAYS * 86_400_000))
      .orderBy('created_at', 'desc')
      .executeTakeFirst(),
  ).then((r) => r ?? null);
}
