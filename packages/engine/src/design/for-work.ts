import { withTenant, type Database, type Kysely } from '@aiw/db';
import { readSecret, type SecretBox } from '@aiw/platform';

/** The employee's own Figma account (its connected tool), or null. */
export async function figmaAccountFor(
  deps: { db: Kysely<Database>; secrets: SecretBox },
  orgId: string,
  employeeId: string,
): Promise<{ token: string; name: string } | null> {
  return withTenant(deps.db, orgId, async (trx) => {
    const row = await trx
      .selectFrom('workforce.employee_tools')
      .select(['credential_ref', 'account_name'])
      .where('member_id', '=', employeeId)
      .where('kind', '=', 'figma')
      .where('status', '=', 'connected')
      .orderBy('created_at', 'desc')
      .executeTakeFirst();
    if (!row?.credential_ref) return null;
    const token = await readSecret(trx, deps.secrets, row.credential_ref);
    return token ? { token, name: row.account_name ?? 'its Figma account' } : null;
  });
}
