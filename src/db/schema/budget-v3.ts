import { sql } from "drizzle-orm";
import {
	boolean,
	check,
	date,
	integer,
	jsonb,
	numeric,
	pgTable,
	timestamp,
	uniqueIndex,
	uuid,
	varchar,
} from "drizzle-orm/pg-core";
import { users } from "./auth";
import { creditCardStatementPaymentEvents } from "./credit-card-ledger";
import {
	creditCardStatementRevisions,
	creditCardStatements,
	creditCards,
} from "./credit-cards";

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

const id = () => uuid("id").defaultRandom().primaryKey().notNull();
const userId = () =>
	uuid("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "restrict" });
const createdAt = () =>
	timestamp("created_at", { withTimezone: true, mode: "date" })
		.defaultNow()
		.notNull();

/** Which cards ask for a report when a statement is paid (D-7R). */
export const budgetV3ReportCards = pgTable(
	"budget_v3_report_cards",
	{
		id: id(),
		userId: userId(),
		creditCardId: uuid("credit_card_id")
			.notNull()
			.references(() => creditCards.id, { onDelete: "restrict" }),
		revisionNo: integer("revision_no").notNull(),
		enabled: boolean("enabled").notNull(),
		idempotencyKey: varchar("idempotency_key", { length: 128 }).notNull(),
		revisionFingerprint: varchar("revision_fingerprint", {
			length: 64,
		}).notNull(),
		createdAt: createdAt(),
	},
	(table) => [
		uniqueIndex("budget_v3_report_card_chain_idx").on(
			table.userId,
			table.creditCardId,
			table.revisionNo,
		),
		uniqueIndex("budget_v3_report_card_key_idx").on(
			table.userId,
			table.idempotencyKey,
		),
	],
);

/** Written inside the payment transaction; the database sets its time. */
export const budgetV3ReportRequests = pgTable(
	"budget_v3_report_requests",
	{
		id: id(),
		userId: userId(),
		creditCardId: uuid("credit_card_id")
			.notNull()
			.references(() => creditCards.id, { onDelete: "restrict" }),
		statementId: uuid("statement_id")
			.notNull()
			.references(() => creditCardStatements.id, { onDelete: "restrict" }),
		paymentEventId: uuid("payment_event_id")
			.notNull()
			.references(() => creditCardStatementPaymentEvents.id, {
				onDelete: "restrict",
			}),
		payRevisionId: uuid("pay_revision_id")
			.notNull()
			.references(() => creditCardStatementRevisions.id, {
				onDelete: "restrict",
			}),
		paidAt: timestamp("paid_at", {
			withTimezone: true,
			mode: "date",
		}).notNull(),
		createdAt: createdAt(),
	},
	(table) => [
		uniqueIndex("budget_v3_report_request_event_idx").on(table.paymentEventId),
	],
);

/** One sealed report of a payment day or of a month. */
export const budgetV3Reports = pgTable(
	"budget_v3_reports",
	{
		id: id(),
		userId: userId(),
		kind: varchar("kind", { length: 10 }).notNull(),
		reportDay: date("report_day").notNull(),
		policyVersion: varchar("policy_version", { length: 64 })
			.notNull()
			.default("PERSONAL_BUDGET_V3"),
		reportJson: jsonb("report_json").notNull(),
		reportFingerprint: varchar("report_fingerprint", { length: 64 }).notNull(),
		createdAt: createdAt(),
	},
	(table) => [
		uniqueIndex("budget_v3_report_day_idx").on(
			table.userId,
			table.kind,
			table.reportDay,
		),
		check(
			"budget_v3_report_kind_check",
			sql`${table.kind} IN ('PAYMENT', 'MONTH_END')`,
		),
	],
);

/** A report that could not be built. Kept, so the failure is visible. */
export const budgetV3ReportAttempts = pgTable(
	"budget_v3_report_attempts",
	{
		id: id(),
		userId: userId(),
		kind: varchar("kind", { length: 10 }).notNull(),
		reportDay: date("report_day").notNull(),
		reasonCode: varchar("reason_code", { length: 64 }).notNull(),
		createdAt: createdAt(),
	},
	(table) => [
		check(
			"budget_v3_report_attempt_kind_check",
			sql`${table.kind} IN ('PAYMENT', 'MONTH_END')`,
		),
	],
);
