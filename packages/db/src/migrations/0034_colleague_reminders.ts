import { sql, type Kysely } from 'kysely';

/**
 * A reminder before a colleague question closes. Halfway through the wait, the employee
 * nudges the colleague once in the same direct chat; at the end of the wait the person
 * waiting is told, as before.
 * - colleague_questions.reminder_outbound_id: the 'ask' message that carries the reminder.
 * - colleague_questions.reminded_at: when it was queued (at most one per question).
 * - app.colleague_questions_to_remind: open questions asked longer ago than p_minutes and
 *   not reminded yet, in every organization, whose employee is still working.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table conversations.colleague_questions
      add column reminder_outbound_id uuid unique references conversations.outbound_messages (id),
      add column reminded_at timestamptz
  `.execute(db);
  await sql`
    create function app.colleague_questions_to_remind(p_minutes integer, p_max integer)
    returns table (org_id uuid, question_id uuid)
    language sql stable security definer set search_path = pg_catalog, conversations, workforce
    as $$
      select q.org_id, q.id
      from conversations.colleague_questions q
      join workforce.members m on m.id = q.employee_id
      where q.status = 'open'
        and q.reminded_at is null
        and q.asked_at is not null
        and q.space_name is not null
        and q.asked_at < now() - make_interval(mins => greatest(p_minutes, 1))
        and m.status not in ('suspended', 'terminated')
      order by q.asked_at
      limit least(greatest(p_max, 1), 200)
    $$
  `.execute(db);
  await sql`revoke all on function app.colleague_questions_to_remind(integer, integer) from public`.execute(
    db,
  );
  await sql`grant execute on function app.colleague_questions_to_remind(integer, integer) to aiw_app`.execute(
    db,
  );
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop function if exists app.colleague_questions_to_remind(integer, integer)`.execute(
    db,
  );
  await sql`
    update conversations.colleague_questions set reminder_outbound_id = null
    where reminder_outbound_id is not null
  `.execute(db);
  await sql`
    alter table conversations.colleague_questions
      drop column if exists reminder_outbound_id,
      drop column if exists reminded_at
  `.execute(db);
}
