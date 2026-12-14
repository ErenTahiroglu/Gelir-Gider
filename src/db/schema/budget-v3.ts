import { sql } from "drizzle-orm";
import {
	check,
	date,
	integer,
	numeric,
	pgTable,
	timestamp,
	uniqueIndex,
	uuid,
	varchar,
} from "drizzle-orm/pg-core";
import { users } from "./auth";

/**
 * The owner-entered V3 month plan (D-6): two spending ceilings, not money.
 * Append-only; the triggers of migration 0089 guard the chain of each month,
 * refuse a past month and set the time of every revision.
 */
export const budgetV3PlanRevisions = pgTable(
	"budget_v3_plan_revisions",
	{
		id: uuid("id").defaultRandom().primaryKey().notNull(),
		userId: uuid("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "restrict" }),
		periodMonth: date("period_month").notNull(),
		revisionNo: integer("revision_no").notNull(),
		operation: varchar("operation", { length: 10 }).notNull(),
		policyVersion: varchar("policy_version", { length: 64 })
			.notNull()
			.default("PERSONAL_BUDGET_V3"),
		currency: varchar("currency", { length: 3 }).notNull().default("TRY"),
		mandatoryCeiling: numeric("mandatory_ceiling", {
			precision: 18,
			scale: 2,
		}).notNull(),
		discretionaryCeiling: numeric("discretionary_ceiling", {
			precision: 18,
			scale: 2,
		}).notNull(),
		idempotencyKey: varchar("idempotency_key", { length: 128 }).notNull(),
		revisionFingerprint: varchar("revision_fingerprint", {
			length: 64,
		}).notNull(),
		createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		uniqueIndex("budget_v3_plan_chain_idx").on(
			table.userId,
			table.periodMonth,
			table.revisionNo,
		),
		uniqueIndex("budget_v3_plan_idempotency_idx").on(
			table.userId,
			table.idempotencyKey,
		),
		check(
			"budget_v3_plan_month_check",
			sql`EXTRACT(DAY FROM ${table.periodMonth}) = 1`,
		),
		check(
			"budget_v3_plan_operation_check",
			sql`${table.operation} IN ('CREATE', 'UPDATE', 'VOID')`,
		),
		check(
			"budget_v3_plan_policy_check",
			sql`${table.policyVersion} = 'PERSONAL_BUDGET_V3'`,
		),
		check("budget_v3_plan_currency_check", sql`${table.currency} = 'TRY'`),
		check(
			"budget_v3_plan_ceiling_check",
			sql`${table.mandatoryCeiling} >= 0 AND ${table.discretionaryCeiling} >= 0`,
		),
	],
);
