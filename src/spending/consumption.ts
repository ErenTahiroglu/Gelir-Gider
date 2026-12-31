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
import { creditCardPurchaseSplits } from "../db/schema/credit-card-splits";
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
import { currentRevisions, recordedBefore } from "../lib/current-revisions";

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
	/** Only what was recorded before this instant; all records without it. */
	knownUntil?: Date,
): Promise<ConsumptionLine[]> {
	const within = (at: Date) => at >= from && at < to;
	const lines: ConsumptionLine[] = [];
	const current = <
		R extends { revisionNo: number; operation: string; createdAt: Date },
	>(
		rows: R[],
		chain: (row: R) => string,
	) => currentRevisions(recordedBefore(rows, knownUntil), chain);
	const split = new Set(
		(
			await tx
				.select({ eventId: creditCardPurchaseSplits.purchaseEventId })
				.from(creditCardPurchaseSplits)
				.innerJoin(
					creditCardLiabilityEvents,
					eq(
						creditCardLiabilityEvents.id,
						creditCardPurchaseSplits.purchaseEventId,
					),
				)
				.where(eq(creditCardLiabilityEvents.userId, userId))
		).map((row) => row.eventId),
	);

	const purchases = current(
		await tx
			.select({
				id: creditCardLiabilityEventRevisions.eventId,
				revisionId: creditCardLiabilityEventRevisions.id,
				revisionNo: creditCardLiabilityEventRevisions.revisionNo,
				operation: creditCardLiabilityEventRevisions.operation,
				amount: creditCardLiabilityEventRevisions.amount,
				budgetCategory: creditCardLiabilityEventRevisions.budgetCategory,
				occurredAt: creditCardLiabilityEventRevisions.occurredAt,
				createdAt: creditCardLiabilityEventRevisions.createdAt,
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
		const share = split.has(p.id)
			? await resolveAuthoritativePurchaseSplitAsOf({
					db: tx,
					userId,
					purchaseEventId: p.id,
					asOf: knownUntil ?? getServerNow(),
					expectedPurchaseCents: gross,
					knownUntil,
				})
			: ({ kind: "NO_SPLIT" } as const);
		lines.push({
			source: "CARD",
			category: p.budgetCategory ?? "UNCLASSIFIED",
			cents: share.kind === "ACTIVE" ? share.userShareCents : gross,
			inputIds:
				share.kind === "ACTIVE"
					? [p.revisionId, share.splitRevisionId]
					: [p.revisionId],
			splitUnresolved: share.kind === "UNRESOLVED",
		});
	}

	const manual = current(
		await tx
			.select({
				id: transactionRevisions.transactionId,
				revisionId: transactionRevisions.id,
				revisionNo: transactionRevisions.revisionNo,
				operation: transactionRevisions.operation,
				payload: transactionRevisions.payload,
				occurredAt: transactionRevisions.occurredAt,
				createdAt: transactionRevisions.createdAt,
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

	const debts = current(
		await tx
			.select({
				id: personObligationRevisions.obligationId,
				revisionId: personObligationRevisions.id,
				revisionNo: personObligationRevisions.revisionNo,
				operation: personObligationRevisions.operation,
				amount: personObligationRevisions.principalAmount,
				budgetCategory: personObligationRevisions.budgetCategory,
				occurredAt: personObligationRevisions.occurredAt,
				createdAt: personObligationRevisions.createdAt,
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
	const family = current(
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
