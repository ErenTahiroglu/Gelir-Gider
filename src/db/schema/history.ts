import { sql } from "drizzle-orm";
import {
	check,
	date,
	index,
	integer,
	numeric,
	pgTable,
	timestamp,
	uniqueIndex,
	uuid,
	varchar,
} from "drizzle-orm/pg-core";
import { users } from "./auth";
import { ledgerAccounts } from "./ledger";

/**
 * Past account movements that are read for analysis only (S7). Nothing here
 * posts: no table refers to a transaction, a journal or a liability. All four
 * tables are append-only (triggers in migration 0084).
 */
const userId = () =>
	uuid("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "restrict" });
const accountId = () =>
	uuid("account_id")
		.notNull()
		.references(() => ledgerAccounts.id, { onDelete: "restrict" });
const createdAt = () =>
	timestamp("created_at", { withTimezone: true, mode: "date" })
		.defaultNow()
		.notNull();

export const historyBatches = pgTable(
	"history_batches",
	{
		id: uuid("id").defaultRandom().primaryKey().notNull(),
		userId: userId(),
		accountId: accountId(),
		identityHash: varchar("identity_hash", { length: 64 }).notNull(),
		parserType: varchar("parser_type", { length: 64 }).notNull(),
		parserVersion: varchar("parser_version", { length: 32 }).notNull(),
		currency: varchar("currency", { length: 3 }).notNull(),
		fileName: varchar("file_name", { length: 255 }),
		coverageStart: date("coverage_start").notNull(),
		coverageEnd: date("coverage_end").notNull(),
		rowCount: integer("row_count").notNull(),
		createdAt: createdAt(),
	},
	(table) => [
		index("history_batches_user_identity_idx").on(
			table.userId,
			table.identityHash,
		),
		check(
			"history_batches_coverage_check",
			sql`${table.coverageEnd} >= ${table.coverageStart}`,
		),
		check("history_batches_currency_check", sql`${table.currency} = 'TRY'`),
		check(
			"history_batches_identity_check",
			sql`${table.identityHash} ~ '^[0-9a-f]{64}$'`,
		),
	],
);

export const historyRowRevisions = pgTable(
	"history_row_revisions",
	{
		id: uuid("id").defaultRandom().primaryKey().notNull(),
		rowId: uuid("row_id").notNull(),
		userId: userId(),
		batchId: uuid("batch_id")
			.notNull()
			.references(() => historyBatches.id, { onDelete: "restrict" }),
		rowNo: integer("row_no").notNull(),
		revisionNo: integer("revision_no").notNull(),
		operation: varchar("operation", { length: 10 }).notNull(),
		occurredOn: date("occurred_on").notNull(),
		direction: varchar("direction", { length: 8 }).notNull(),
		amount: numeric("amount", { precision: 18, scale: 2 }).notNull(),
		description: varchar("description", { length: 200 }).notNull(),
		category: varchar("category", { length: 64 }),
		idempotencyKey: varchar("idempotency_key", { length: 128 }),
		createdAt: createdAt(),
	},
	(table) => [
		uniqueIndex("history_row_chain_idx").on(table.rowId, table.revisionNo),
		uniqueIndex("history_row_idempotency_idx")
			.on(table.userId, table.idempotencyKey)
			.where(sql`${table.idempotencyKey} IS NOT NULL`),
		index("history_row_batch_idx").on(table.batchId, table.rowNo),
		check(
			"history_row_operation_check",
			sql`${table.operation} IN ('STAGE', 'CORRECT', 'EXCLUDE')`,
		),
		check(
			"history_row_direction_check",
			sql`${table.direction} IN ('OUTFLOW', 'INFLOW', 'TRANSFER')`,
		),
		check("history_row_amount_check", sql`${table.amount} > 0`),
	],
);

export const historyBatchWithdrawals = pgTable(
	"history_batch_withdrawals",
	{
		batchId: uuid("batch_id")
			.primaryKey()
			.notNull()
			.references(() => historyBatches.id, { onDelete: "restrict" }),
		userId: userId(),
		replacedByBatchId: uuid("replaced_by_batch_id").references(
			() => historyBatches.id,
			{ onDelete: "restrict" },
		),
		createdAt: createdAt(),
	},
	(table) => [
		check(
			"history_withdrawal_self_check",
			sql`${table.replacedByBatchId} IS DISTINCT FROM ${table.batchId}`,
		),
	],
);

export const historyCutovers = pgTable(
	"history_cutovers",
	{
		id: uuid("id").defaultRandom().primaryKey().notNull(),
		userId: userId(),
		accountId: accountId(),
		revisionNo: integer("revision_no").notNull(),
		cutoverDate: date("cutover_date").notNull(),
		idempotencyKey: varchar("idempotency_key", { length: 128 }).notNull(),
		createdAt: createdAt(),
	},
	(table) => [
		uniqueIndex("history_cutover_chain_idx").on(
			table.accountId,
			table.revisionNo,
		),
		uniqueIndex("history_cutover_idempotency_idx").on(
			table.userId,
			table.idempotencyKey,
		),
		check("history_cutover_rev_check", sql`${table.revisionNo} >= 1`),
	],
);
