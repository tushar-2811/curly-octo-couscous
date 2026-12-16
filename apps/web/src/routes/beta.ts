import type { Database, Kysely } from '@aiw/db';
import { pseudonym, trackEvent } from '@aiw/platform';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AuthDeps } from '../auth';
import { AppError } from '../errors';

const waitlistBody = z.object({
  email: z.email('Enter a valid work email').max(254, 'Use at most 254 characters'),
  name: z.string().trim().min(1, 'Enter your name').max(120, 'Use at most 120 characters'),
  company: z.string().trim().min(1, 'Enter your company').max(160, 'Use at most 160 characters'),
  role: z.string().trim().max(120, 'Use at most 120 characters').optional(),
  team_size: z
    .enum(['1-10', '11-50', '51-200', '201-1000', '1000+'], 'Choose a team size')
    .optional(),
  use_case: z.string().trim().max(1000, 'Use at most 1,000 characters').optional(),
  source: z.string().trim().max(100).optional(),
  /** Left empty by people; filled by bots. */
  website: z.string().max(200).optional(),
});

/** May this email register a new organization? Approved by email or by its domain. */
export async function hasBetaAccess(db: Kysely<Database>, email: string): Promise<boolean> {
  const lower = email.toLowerCase();
  const domain = lower.split('@')[1] ?? '';
  const row = await db
    .selectFrom('platform.beta_access')
    .select('id')
    .where((eb) =>
      eb.or([
        eb.and([eb('kind', '=', 'email'), eb('value', '=', lower)]),
        eb.and([eb('kind', '=', 'domain'), eb('value', '=', domain)]),
      ]),
    )
    .executeTakeFirst();
  return Boolean(row);
}

/** Refuses a new organization while sign-up is invite-only and this email isn't invited. */
export async function requireBetaAccess(deps: AuthDeps, email: string): Promise<void> {
  if (!deps.beta?.inviteOnly) return;
  if (await hasBetaAccess(deps.db, email)) return;
  throw new AppError(
    403,
    'beta_invite_required',
    'Ontenure is in private beta',
    `${email} isn't invited yet. Request access on the Ontenure website and we'll email you when your company is in.`,
  );
}

/** The private beta waitlist: a public form on the website. */
export function registerBetaRoutes(app: FastifyInstance, deps: AuthDeps): void {
  app.post(
    '/v1/beta/waitlist',
    { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const body = waitlistBody.parse(request.body);
      if (body.website) {
        // A bot filled the hidden field: answer as usual, store nothing.
        request.log.warn({ code: 'waitlist_honeypot' }, 'waitlist request ignored (bot)');
        return reply.status(202).send({ status: 'requested' });
      }
      const email = body.email.toLowerCase();
      const values = {
        name: body.name,
        company: body.company,
        role: body.role || null,
        team_size: body.team_size ?? null,
        use_case: body.use_case || null,
        source: body.source || null,
      };
      const row = await deps.db
        .insertInto('platform.beta_waitlist')
        .values({ email, ...values })
        .onConflict((oc) => oc.column('email').doUpdateSet({ ...values, updated_at: new Date() }))
        .returning(['id', 'status'])
        .executeTakeFirstOrThrow();
      request.log.info(
        {
          waitlist_id: row.id,
          domain: email.split('@')[1],
          team_size: values.team_size,
          status: row.status,
        },
        'beta access requested',
      );
      try {
        await trackEvent(deps.db, {
          name: 'waitlist_joined',
          source: 'web',
          // Once per person, however often they send the form.
          dedupeKey: `waitlist_joined:${pseudonym(email)}`,
          properties: {
            team_size: values.team_size,
            source: values.source ?? 'direct',
            has_use_case: Boolean(values.use_case),
          },
        });
      } catch (err) {
        // Analytics never costs someone their place on the list.
        request.log.warn({ err, waitlist_id: row.id }, 'could not record the waitlist event');
      }
      return reply.status(202).send({ status: row.status });
    },
  );
}
