/**
 * Verified installment rows of a card purchase (S6). Append-only: each save is
 * a new revision with the whole list. No money record refers to these rows.
 */
import { sql } from "drizzle-orm";
import {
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
import {
	creditCardLiabilityEventRevisions,
	creditCardLiabilityEvents,
} from "./credit-card-ledger";

export const creditCardInstallmentRevisions = pgTable(
	"credit_card_installment_revisions",
	{
		id: uuid("id").defaultRandom().primaryKey().notNull(),
		userId: uuid("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "restrict" }),
		purchaseEventId: uuid("purchase_event_id")
			.notNull()
			.references(() => creditCardLiabilityEvents.id, { onDelete: "restrict" }),
		revisionNo: integer("revision_no").notNull(),
		// The purchase revision the rows were checked against.
		purchaseRevisionId: uuid("purchase_revision_id")
			.notNull()
			.references(() => creditCardLiabilityEventRevisions.id, {
				onDelete: "restrict",
			}),
		purchaseAmount: numeric("purchase_amount", {
			precision: 18,
			scale: 2,
		}).notNull(),
		purchaseDate: date("purchase_date").notNull(),
		rows: jsonb("rows")
			.$type<Array<{ dueDate: string; amount: string }>>()
			.notNull(),
		idempotencyKey: varchar("idempotency_key", { length: 128 }).notNull(),
		createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		uniqueIndex("cc_installment_chain_idx").on(
			table.purchaseEventId,
			table.revisionNo,
		),
		uniqueIndex("cc_installment_idempotency_idx").on(
			table.userId,
			table.idempotencyKey,
		),
		check("cc_installment_rev_check", sql`${table.revisionNo} >= 1`),
		check(
			"cc_installment_rows_check",
			sql`jsonb_typeof(${table.rows}) = 'array'`,
		),
	],
);
