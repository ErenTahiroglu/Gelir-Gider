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
import { incomeSources } from "./income";
import { midasBuckets } from "./midas";

/**
 * Dated facts about the owner's situation (S3). Each fact is its own
 * append-only chain; no fact moves money. Triggers in migration 0083 forbid
 * UPDATE/DELETE and guard the chain.
 */
export const financialContextRevisions = pgTable(
	"financial_context_revisions",
	{
		id: uuid("id").defaultRandom().primaryKey().notNull(),
		contextId: uuid("context_id").notNull(),
		userId: uuid("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "restrict" }),
		revisionNo: integer("revision_no").notNull(),
		operation: varchar("operation", { length: 10 }).notNull(),
		dimension: varchar("dimension", { length: 20 }).notNull(),
		incomeSourceId: uuid("income_source_id").references(
			() => incomeSources.id,
			{ onDelete: "restrict" },
		),
		state: varchar("state", { length: 10 }).notNull(),
		certainty: varchar("certainty", { length: 10 }).notNull(),
		// The day the fact begins; for INCOME_END the last day of the income.
		effectiveDate: date("effective_date").notNull(),
		untilDate: date("until_date"),
		amount: numeric("amount", { precision: 18, scale: 2 }),
		// RESERVE only: the earmarked money that already holds it.
		midasBucketId: uuid("midas_bucket_id").references(() => midasBuckets.id, {
			onDelete: "restrict",
		}),
		// CURRENCY only: ISO 4217. The books stay in lira.
		currencyCode: varchar("currency_code", { length: 3 }),
		note: varchar("note", { length: 500 }),
		idempotencyKey: varchar("idempotency_key", { length: 128 }).notNull(),
		revisionFingerprint: varchar("revision_fingerprint", {
			length: 64,
		}).notNull(),
		createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		uniqueIndex("financial_context_chain_idx").on(
			table.contextId,
			table.revisionNo,
		),
		uniqueIndex("financial_context_idempotency_idx").on(
			table.userId,
			table.idempotencyKey,
		),
		index("financial_context_user_dimension_idx").on(
			table.userId,
			table.dimension,
		),
		check(
			"financial_context_operation_check",
			sql`${table.operation} IN ('CREATE', 'UPDATE', 'VOID')`,
		),
		check(
			"financial_context_dimension_check",
			sql`${table.dimension} IN ('INCOME_END', 'SUPPORT_CEILING', 'TRANSITION', 'EDUCATION', 'EMPLOYMENT', 'HOUSING', 'LOCATION', 'CURRENCY', 'RESERVE')`,
		),
		check(
			"financial_context_state_check",
			sql`${table.state} IN ('PLANNED', 'ACTIVE', 'ENDED', 'UNCERTAIN')`,
		),
		check(
			"financial_context_certainty_check",
			sql`${table.certainty} IN ('CONFIRMED', 'FORECAST')`,
		),
		check(
			"financial_context_source_check",
			sql`(${table.dimension} = 'INCOME_END') = (${table.incomeSourceId} IS NOT NULL)`,
		),
		check(
			"financial_context_amount_check",
			sql`(${table.dimension} IN ('SUPPORT_CEILING', 'RESERVE')) = (${table.amount} IS NOT NULL) AND (${table.amount} IS NULL OR ${table.amount} > 0)`,
		),
		check(
			"financial_context_currency_check",
			sql`(${table.dimension} = 'CURRENCY') = (${table.currencyCode} IS NOT NULL) AND (${table.currencyCode} IS NULL OR ${table.currencyCode} ~ '^[A-Z]{3}$')`,
		),
		check(
			"financial_context_bucket_check",
			sql`${table.midasBucketId} IS NULL OR ${table.dimension} = 'RESERVE'`,
		),
		check(
			"financial_context_range_check",
			sql`${table.untilDate} IS NULL OR (${table.dimension} <> 'INCOME_END' AND ${table.untilDate} >= ${table.effectiveDate})`,
		),
		check(
			"financial_context_note_check",
			sql`${table.dimension} IN ('INCOME_END', 'SUPPORT_CEILING', 'CURRENCY') OR ${table.note} IS NOT NULL`,
		),
	],
);
