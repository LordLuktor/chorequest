import type { Knex } from 'knex';

export async function up(knex: Knex): Promise<void> {
  // Phones the server can wake for a location check (Firebase device tokens)
  await knex.schema.createTable('device_push_tokens', (t) => {
    t.increments('id').primary();
    t.integer('member_id').notNullable().references('id').inTable('household_members').onDelete('CASCADE');
    t.uuid('household_id').notNullable().references('id').inTable('households').onDelete('CASCADE');
    t.string('token', 512).notNullable().unique();
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(['household_id', 'member_id'], 'idx_device_push_tokens_member');
  });

  // Breadcrumbs; rows older than 30 days are deleted by the scheduler
  await knex.schema.createTable('location_history', (t) => {
    t.bigIncrements('id').primary();
    t.integer('member_id').notNullable().references('id').inTable('household_members').onDelete('CASCADE');
    t.uuid('household_id').notNullable().references('id').inTable('households').onDelete('CASCADE');
    t.double('latitude').notNullable();
    t.double('longitude').notNullable();
    t.float('accuracy').nullable();
    t.timestamp('recorded_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(['household_id', 'member_id', 'recorded_at'], 'idx_location_history_member_time');
    t.index(['recorded_at'], 'idx_location_history_time');
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('location_history');
  await knex.schema.dropTableIfExists('device_push_tokens');
}
