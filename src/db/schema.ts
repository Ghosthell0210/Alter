import { relations, sql } from 'drizzle-orm';
import { index, integer, jsonb, pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';
import type { BotSettings, CredentialsState, StyleProfile } from '../../server/types.ts';

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  createdAt: timestamp('created_at').defaultNow(),
});

export const echomeState = pgTable('echome_state', {
  id: serial('id').primaryKey(),
  ownerKey: text('owner_key').notNull().unique(),
  userId: integer('user_id').references(() => users.id),
  credentialsJson: jsonb('credentials_json').$type<CredentialsState>().notNull(),
  settingsJson: jsonb('settings_json').$type<BotSettings>().notNull(),
  styleProfileJson: jsonb('style_profile_json').$type<StyleProfile>().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const contactMemories = pgTable('contact_memories', {
  chatId: text('chat_id').primaryKey(),
  contactName: text('contact_name').notNull(),
  chatType: text('chat_type').notNull(),
  relationshipHint: text('relationship_hint').notNull().default(''),
  toneOverride: text('tone_override').notNull().default(''),
  factsJson: jsonb('facts_json').$type<string[]>().notNull(),
  interactionCount: integer('interaction_count').notNull().default(0),
  lastInteractionAt: text('last_interaction_at').notNull(),
});

export const replyLogs = pgTable('reply_logs', {
  id: text('id').primaryKey(),
  timestamp: text('timestamp').notNull(),
  chatType: text('chat_type').notNull(),
  chatId: text('chat_id').notNull(),
  chatTitle: text('chat_title').notNull(),
  senderName: text('sender_name').notNull(),
  incomingText: text('incoming_text').notNull(),
  generatedReply: text('generated_reply').notNull(),
  latencyMs: integer('latency_ms').notNull().default(0),
  status: text('status').notNull(),
  errorMessage: text('error_message'),
  mediaKind: text('media_kind'),
  bubblesCount: integer('bubbles_count'),
});

export const trainingHistory = pgTable('training_history', {
  id: text('id').primaryKey(),
  startedAt: text('started_at').notNull(),
  finishedAt: text('finished_at'),
  source: text('source').notNull(),
  status: text('status').notNull(),
  stageLabel: text('stage_label').notNull(),
  progressPct: integer('progress_pct').notNull().default(0),
  fileName: text('file_name'),
  fileSizeBytes: integer('file_size_bytes'),
  detectedOwner: text('detected_owner'),
  groupsScanned: integer('groups_scanned'),
  totalGroups: integer('total_groups'),
  currentGroupTitle: text('current_group_title'),
  messagesAnalyzed: integer('messages_analyzed').notNull().default(0),
  pairsExtracted: integer('pairs_extracted').notNull().default(0),
  piiRedactedCount: integer('pii_redacted_count').notNull().default(0),
  durationMs: integer('duration_ms').notNull().default(0),
  errorMessage: text('error_message'),
});

export const corpusPairs = pgTable(
  'corpus_pairs',
  {
    id: text('id').primaryKey(),
    ownerKey: text('owner_key').notNull().default('primary'),
    chatId: text('chat_id').notNull(),
    chatTitle: text('chat_title').notNull(),
    chatType: text('chat_type').notNull(),
    incomingText: text('incoming_text').notNull(),
    yourReply: text('your_reply').notNull(),
    source: text('source').notNull(),
    messageTimestamp: integer('message_timestamp').notNull().default(0),
    keywordsText: text('keywords_text').notNull().default(''),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('corpus_pairs_owner_chat_idx').on(table.ownerKey, table.chatType),
    index('corpus_pairs_fts_idx').using(
      'gin',
      sql`to_tsvector('spanish', coalesce(${table.incomingText}, '') || ' ' || coalesce(${table.keywordsText}, ''))`
    ),
  ]
);

export const usersRelations = relations(users, ({ many }) => ({
  states: many(echomeState),
}));

export const echomeStateRelations = relations(echomeState, ({ one }) => ({
  owner: one(users, {
    fields: [echomeState.userId],
    references: [users.id],
  }),
}));
