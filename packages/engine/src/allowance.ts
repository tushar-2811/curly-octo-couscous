import { sql, type Tx } from '@aiw/db';

export type Allowance =
  | { allowed: true; used: number; limit: number | null }
  | {
      allowed: false;
      reason: 'paused' | 'limit_reached' | 'employee_suspended';
      used: number;
      limit: number | null;
      /** One plain sentence for logs, the inbox and the person who asked. */
      explanation: string;
    };

/** Model tokens the organization's AI employees used this calendar month (UTC). */
export async function tokensUsedThisMonth(trx: Tx, orgId: string): Promise<number> {
  const row = await sql<{ used: string | null }>`
    select (
      coalesce((select sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0))
        from conversations.message_decisions
        where org_id = ${orgId} and created_at >= date_trunc('month', now())), 0)
      + coalesce((select sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0))
        from conversations.outbound_messages
        where org_id = ${orgId} and created_at >= date_trunc('month', now())), 0)
      + coalesce((select sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0))
        from conversations.code_sessions
        where org_id = ${orgId} and created_at >= date_trunc('month', now())), 0)
    )::text as used
  `.execute(trx);
  return Number(row.rows[0]?.used ?? 0);
}

/**
 * May the organization's AI employees start new work (a model call, a coding run)? No when
 * its AI work is paused, or this month's token limit is used up; and, given an employee, when
 * that employee is suspended or terminated. Checked before work starts, so a run already
 * going finishes; the limit can be passed by at most that run.
 */
export async function aiAllowance(trx: Tx, orgId: string, employeeId?: string): Promise<Allowance> {
  const org = await trx
    .selectFrom('workforce.organizations')
    .select(['ai_paused_at', 'ai_paused_reason', 'monthly_token_limit'])
    .where('id', '=', orgId)
    .executeTakeFirstOrThrow();
  const limit = org.monthly_token_limit === null ? null : Number(org.monthly_token_limit);
  const used = await tokensUsedThisMonth(trx, orgId);
  if (org.ai_paused_at) {
    return {
      allowed: false,
      reason: 'paused',
      used,
      limit,
      explanation: `AI work is paused for this organization${org.ai_paused_reason ? ` (${org.ai_paused_reason})` : ''}`,
    };
  }
  if (limit !== null && used >= limit) {
    return {
      allowed: false,
      reason: 'limit_reached',
      used,
      limit,
      explanation: `This month's AI usage limit is reached (${used.toLocaleString('en-US')} of ${limit.toLocaleString('en-US')} tokens)`,
    };
  }
  if (employeeId) {
    const employee = await trx
      .selectFrom('workforce.members')
      .select(['display_name', 'status', 'suspension_reason'])
      .where('id', '=', employeeId)
      .executeTakeFirst();
    if (employee && (employee.status === 'suspended' || employee.status === 'terminated')) {
      const why =
        employee.status === 'terminated'
          ? 'was terminated'
          : employee.suspension_reason === 'manual'
            ? 'is suspended by an admin'
            : employee.suspension_reason === 'token_invalid' ||
                employee.suspension_reason === 'identity_revoked'
              ? 'is suspended until its Google account is linked again'
              : `is suspended (${(employee.suspension_reason ?? 'unknown').replaceAll('_', ' ')})`;
      return {
        allowed: false,
        reason: 'employee_suspended',
        used,
        limit,
        explanation: `${employee.display_name} ${why}`,
      };
    }
  }
  return { allowed: true, used, limit };
}
