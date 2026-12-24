import type { Knex } from 'knex';

// A child asking to see someone's location. One row per pair, reused for each new request.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('location_shares', (t) => {
    t.increments('id').primary();
    t.uuid('household_id').notNullable().references('id').inTable('households').onDelete('CASCADE');
    t.integer('viewer_id').notNullable().references('id').inTable('household_members').onDelete('CASCADE');
    t.integer('owner_id').notNullable().references('id').inTable('household_members').onDelete('CASCADE');
    t.string('status', 10).notNullable().defaultTo('pending').checkIn(['pending', 'approved', 'denied']);
    t.timestamp('requested_at', { useTz: true }).notNullable();
    t.timestamp('responded_at', { useTz: true });
    t.timestamp('expires_at', { useTz: true }).notNullable(); // of the pending request, or of the approval
    t.unique(['viewer_id', 'owner_id']);
    t.index(['owner_id']);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('location_shares');
}
