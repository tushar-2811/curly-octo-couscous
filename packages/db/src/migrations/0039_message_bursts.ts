import { sql, type Kysely } from 'kysely';

/**
 * Several messages in a row are read together, and answered once.
 * - inbound_messages.merged_into: the later message from the same person in the same
 *   conversation that this one is read with (it came before they stopped typing, or while
 *   the reply to it was being written). The later message answers for both.
 * - outbound_messages status 'held': a reply that was not sent because a newer message
 *   from the same person came while it was written; the newer message's reply covers both.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table conversations.inbound_messages
      add column merged_into uuid references conversations.inbound_messages (id)
  `.execute(db);
  await sql`
    create index inbound_messages_merged_into_idx on conversations.inbound_messages (merged_into)
      where merged_into is not null
  `.execute(db);
  await sql`
    alter table conversations.outbound_messages
      drop constraint outbound_messages_status_check,
      add constraint outbound_messages_status_check
        check (status in ('draft', 'queued', 'sent', 'failed', 'held'))
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`update conversations.outbound_messages set status = 'failed' where status = 'held'`.execute(
    db,
  );
  await sql`
    alter table conversations.outbound_messages
      drop constraint outbound_messages_status_check,
      add constraint outbound_messages_status_check
        check (status in ('draft', 'queued', 'sent', 'failed'))
  `.execute(db);
  await sql`drop index if exists conversations.inbound_messages_merged_into_idx`.execute(db);
  await sql`alter table conversations.inbound_messages drop column merged_into`.execute(db);
}
