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
import { spendingCategories } from "./spending-categories";

/**
 * Consumption the family paid directly (DEC-7, A-7). Append-only; deliberately
 * outside the ledger: no account, liability or cash of the owner moves.
 * Triggers in migration 0081 forbid UPDATE/DELETE and guard the chain.
 */
export const familyFundedConsumptionRevisions = pgTable(
	"family_funded_consumption_revisions",
	{
		id: uuid("id").defaultRandom().primaryKey().notNull(),
		consumptionId: uuid("consumption_id").notNull(),
		userId: uuid("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "restrict" }),
		revisionNo: integer("revision_no").notNull(),
		operation: varchar("operation", { length: 10 }).notNull(),
		purchaseDate: date("purchase_date").notNull(),
		amount: numeric("amount", { precision: 18, scale: 2 }).notNull(),
		currency: varchar("currency", { length: 3 }).notNull().default("TRY"),
		spendingCategoryId: uuid("spending_category_id")
			.notNull()
			.references(() => spendingCategories.id, { onDelete: "restrict" }),
		budgetCategory: varchar("budget_category", { length: 30 }).notNull(),
		description: varchar("description", { length: 500 }),
		beneficiary: varchar("beneficiary", { length: 10 }).notNull(),
		fundingSource: varchar("funding_source", { length: 20 })
			.notNull()
			.default("FAMILY_DIRECT"),
		instrumentLabel: varchar("instrument_label", { length: 100 }),
		idempotencyKey: varchar("idempotency_key", { length: 128 }).notNull(),
		revisionFingerprint: varchar("revision_fingerprint", {
			length: 64,
		}).notNull(),
		createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		uniqueIndex("family_consumption_chain_idx").on(
			table.consumptionId,
			table.revisionNo,
		),
		uniqueIndex("family_consumption_idempotency_idx").on(
			table.userId,
			table.idempotencyKey,
		),
		index("family_consumption_user_date_idx").on(
			table.userId,
			table.purchaseDate,
		),
		check("family_consumption_amount_check", sql`${table.amount} > 0`),
		check("family_consumption_currency_check", sql`${table.currency} = 'TRY'`),
		check(
			"family_consumption_operation_check",
			sql`${table.operation} IN ('CREATE', 'UPDATE', 'VOID')`,
		),
		check(
			"family_consumption_budget_category_check",
			sql`${table.budgetCategory} IN ('MANDATORY_EXPENSE', 'DISCRETIONARY_SPEND')`,
		),
		check(
			"family_consumption_beneficiary_check",
			sql`${table.beneficiary} IN ('SELF', 'OTHER')`,
		),
		check(
			"family_consumption_funding_check",
			sql`${table.fundingSource} = 'FAMILY_DIRECT'`,
		),
	],
);
