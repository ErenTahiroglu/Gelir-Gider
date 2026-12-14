/**
 * What was consumed between two instants, from the records (D-7R): card
 * purchases (the user's share of the current split, by purchase date), manual
 * expenses, expense debts to people and purchases the family paid for the user.
 * One function for the dashboard and the period report, so they cannot differ.
 */
import { and, eq } from "drizzle-orm";
import { getServerNow } from "../credit-cards/clock";
import { resolveAuthoritativePurchaseSplitAsOf } from "../credit-cards/purchase-split-read";
import type { DatabaseTransaction } from "../db/client";
import {
	creditCardLiabilityEventRevisions,
	creditCardLiabilityEvents,
} from "../db/schema/credit-card-ledger";
import { familyFundedConsumptionRevisions } from "../db/schema/family-consumption";
import {
	personObligationRevisions,
	personObligations,
} from "../db/schema/people";
import {
	canonicalTransactions,
	transactionRevisions,
} from "../db/schema/transactions";
import { getIstanbulCalendarDate } from "../income/calendar";
import { parseAggregateMoneyString } from "../ledger/money";
import { currentRevisions } from "../lib/current-revisions";

export interface ConsumptionLine {
	source: "CARD" | "MANUAL" | "DEBT" | "FAMILY";
	category: string;
	cents: bigint;
	/** Revision ids of the records this amount comes from. */
	inputIds: string[];
	/** The split could not be read: the gross amount is counted. */
	splitUnresolved: boolean;
}

const cents = (value: string | undefined) =>
	parseAggregateMoneyString(value ?? "0.00").cents;

export async function consumptionBetween(
	tx: DatabaseTransaction,
	userId: string,
	from: Date,
	to: Date,
): Promise<ConsumptionLine[]> {
	const within = (at: Date) => at >= from && at < to;
	const lines: ConsumptionLine[] = [];

	const purchases = currentRevisions(
		await tx
			.select({
				id: creditCardLiabilityEventRevisions.eventId,
				revisionId: creditCardLiabilityEventRevisions.id,
				revisionNo: creditCardLiabilityEventRevisions.revisionNo,
				operation: creditCardLiabilityEventRevisions.operation,
				amount: creditCardLiabilityEventRevisions.amount,
				budgetCategory: creditCardLiabilityEventRevisions.budgetCategory,
				occurredAt: creditCardLiabilityEventRevisions.occurredAt,
			})
			.from(creditCardLiabilityEventRevisions)
			.innerJoin(
				creditCardLiabilityEvents,
				eq(
					creditCardLiabilityEvents.id,
					creditCardLiabilityEventRevisions.eventId,
				),
			)
			.where(
				and(
					eq(creditCardLiabilityEvents.userId, userId),
					eq(creditCardLiabilityEvents.eventType, "PURCHASE"),
				),
			),
		(row) => row.id,
	).filter((p) => within(p.occurredAt));
	for (const p of purchases) {
		const gross = cents(p.amount);
		const split = await resolveAuthoritativePurchaseSplitAsOf({
			db: tx,
			userId,
			purchaseEventId: p.id,
			asOf: getServerNow(),
			expectedPurchaseCents: gross,
		});
		lines.push({
			source: "CARD",
			category: p.budgetCategory ?? "UNCLASSIFIED",
			cents: split.kind === "ACTIVE" ? split.userShareCents : gross,
			inputIds:
				split.kind === "ACTIVE"
					? [p.revisionId, split.splitRevisionId]
					: [p.revisionId],
			splitUnresolved: split.kind === "UNRESOLVED",
		});
	}

	const manual = currentRevisions(
		await tx
			.select({
				id: transactionRevisions.transactionId,
				revisionId: transactionRevisions.id,
				revisionNo: transactionRevisions.revisionNo,
				operation: transactionRevisions.operation,
				payload: transactionRevisions.payload,
				occurredAt: transactionRevisions.occurredAt,
			})
			.from(transactionRevisions)
			.innerJoin(
				canonicalTransactions,
				eq(canonicalTransactions.id, transactionRevisions.transactionId),
			)
			.where(
				and(
					eq(canonicalTransactions.userId, userId),
					eq(canonicalTransactions.kind, "MANUAL_EXPENSE"),
				),
			),
		(row) => row.id,
	).filter((m) => within(m.occurredAt));
	for (const m of manual) {
		const payload = m.payload as { amount?: string; budgetCategory?: string };
		lines.push({
			source: "MANUAL",
			category: payload.budgetCategory ?? "UNCLASSIFIED",
			cents: cents(payload.amount),
			inputIds: [m.revisionId],
			splitUnresolved: false,
		});
	}

	const debts = currentRevisions(
		await tx
			.select({
				id: personObligationRevisions.obligationId,
				revisionId: personObligationRevisions.id,
				revisionNo: personObligationRevisions.revisionNo,
				operation: personObligationRevisions.operation,
				amount: personObligationRevisions.principalAmount,
				budgetCategory: personObligationRevisions.budgetCategory,
				occurredAt: personObligationRevisions.occurredAt,
			})
			.from(personObligationRevisions)
			.innerJoin(
				personObligations,
				eq(personObligations.id, personObligationRevisions.obligationId),
			)
			.where(
				and(
					eq(personObligations.userId, userId),
					eq(personObligations.direction, "PAYABLE"),
				),
			),
		(row) => row.id,
	).filter((d) => within(d.occurredAt));
	for (const d of debts) {
		// A debt without a category is money borrowed, not something consumed.
		if (!d.budgetCategory) continue;
		lines.push({
			source: "DEBT",
			category: d.budgetCategory,
			cents: cents(d.amount),
			inputIds: [d.revisionId],
			splitUnresolved: false,
		});
	}

	// A family purchase has a day, not an instant.
	const firstDay = getIstanbulCalendarDate(from);
	const lastDay = getIstanbulCalendarDate(new Date(to.getTime() - 1));
	const family = currentRevisions(
		await tx
			.select()
			.from(familyFundedConsumptionRevisions)
			.where(eq(familyFundedConsumptionRevisions.userId, userId)),
		(row) => row.consumptionId,
	).filter(
		(f) =>
			f.beneficiary === "SELF" &&
			f.purchaseDate >= firstDay &&
			f.purchaseDate <= lastDay,
	);
	for (const f of family) {
		lines.push({
			source: "FAMILY",
			category: f.budgetCategory,
			cents: cents(f.amount),
			inputIds: [f.id],
			splitUnresolved: false,
		});
	}
	return lines;
}
