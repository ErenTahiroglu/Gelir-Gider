/**
 * What was consumed between two instants, from the records (D-7R): card
 * purchases (the user's share of the current split, by purchase date), manual
 * expenses, expense debts to people and purchases the family paid for the user.
 * A refund lowers the month in which it came, not the month of its purchase.
 * One function for the dashboard and the period report, so they cannot differ.
 */
import { and, eq, gte, inArray, lt } from "drizzle-orm";
import { getServerNow } from "../credit-cards/clock";
import {
	loadPurchaseSplitRows,
	purchasesWithin,
	resolveAuthoritativePurchaseSplitAsOf,
} from "../credit-cards/purchase-split-read";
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
import { currentRevisions, recordedBefore } from "../lib/current-revisions";
import { refundsOf } from "../refunds/read";

export interface ConsumptionLine {
	source: "CARD" | "MANUAL" | "DEBT" | "FAMILY" | "REFUND";
	category: string;
	/** The user's share; below zero for a refund. */
	cents: bigint;
	/** The whole amount of the purchase, also when it was shared. */
	grossCents: bigint;
	/** Istanbul day. */
	occurredOn: string;
	/** The shop, or what was written; null when nothing was. */
	label: string | null;
	/** The purchase or expense that a spending category is assigned to. */
	subjectId: string;
	/** Only a family purchase stores it itself; null is "not here", not "none". */
	spendingCategoryId: string | null;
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
	const splits = await loadPurchaseSplitRows(tx, userId, from, to);

	const purchases = current(
		await tx
			.select({
				id: creditCardLiabilityEventRevisions.eventId,
				revisionId: creditCardLiabilityEventRevisions.id,
				revisionNo: creditCardLiabilityEventRevisions.revisionNo,
				operation: creditCardLiabilityEventRevisions.operation,
				amount: creditCardLiabilityEventRevisions.amount,
				budgetCategory: creditCardLiabilityEventRevisions.budgetCategory,
				merchant: creditCardLiabilityEventRevisions.merchant,
				description: creditCardLiabilityEventRevisions.description,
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
					inArray(creditCardLiabilityEvents.id, purchasesWithin(tx, from, to)),
				),
			),
		(row) => row.id,
	).filter((p) => within(p.occurredAt));
	for (const p of purchases) {
		const gross = cents(p.amount);
		const share = splits.purchaseIds.has(p.id)
			? await resolveAuthoritativePurchaseSplitAsOf({
					db: tx,
					userId,
					purchaseEventId: p.id,
					asOf: knownUntil ?? getServerNow(),
					expectedPurchaseCents: gross,
					knownUntil,
					rows: splits,
				})
			: ({ kind: "NO_SPLIT" } as const);
		lines.push({
			source: "CARD",
			category: p.budgetCategory ?? "UNCLASSIFIED",
			cents: share.kind === "ACTIVE" ? share.userShareCents : gross,
			grossCents: gross,
			occurredOn: getIstanbulCalendarDate(p.occurredAt),
			label: p.merchant ?? p.description,
			subjectId: p.id,
			spendingCategoryId: null,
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
					// As for the purchases: every chain that could be in the period.
					inArray(
						canonicalTransactions.id,
						tx
							.select({ id: transactionRevisions.transactionId })
							.from(transactionRevisions)
							.where(
								and(
									gte(transactionRevisions.occurredAt, from),
									lt(transactionRevisions.occurredAt, to),
								),
							),
					),
				),
			),
		(row) => row.id,
	).filter((m) => within(m.occurredAt));
	for (const m of manual) {
		const payload = m.payload as {
			amount?: string;
			budgetCategory?: string;
			merchant?: string;
			description?: string;
		};
		lines.push({
			source: "MANUAL",
			category: payload.budgetCategory ?? "UNCLASSIFIED",
			cents: cents(payload.amount),
			grossCents: cents(payload.amount),
			occurredOn: getIstanbulCalendarDate(m.occurredAt),
			label: payload.merchant ?? payload.description ?? null,
			subjectId: m.id,
			spendingCategoryId: null,
			inputIds: [m.revisionId],
			splitUnresolved: false,
		});
	}

	const refunds = await refundsOf(tx, userId, knownUntil);
	for (const r of refunds.filter((r) => within(r.occurredAt))) {
		lines.push({
			source: "REFUND",
			category: r.budgetCategory,
			cents: -r.userCents,
			grossCents: -r.cents,
			occurredOn: r.occurredOn,
			label: null,
			subjectId: r.purchaseId,
			spendingCategoryId: null,
			inputIds: [r.revisionId],
			splitUnresolved: false,
		});
	}
	const owedFromRefunds = new Set(
		refunds.flatMap((r) => r.people.map((p) => p.owedObligationId)),
	);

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
		// Nor is what the owner owes a person out of a refund.
		if (owedFromRefunds.has(d.id)) continue;
		lines.push({
			source: "DEBT",
			category: d.budgetCategory,
			cents: cents(d.amount),
			grossCents: cents(d.amount),
			occurredOn: getIstanbulCalendarDate(d.occurredAt),
			label: null,
			subjectId: d.id,
			spendingCategoryId: null,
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
			grossCents: cents(f.amount),
			occurredOn: f.purchaseDate,
			label: f.description,
			subjectId: f.consumptionId,
			spendingCategoryId: f.spendingCategoryId,
			inputIds: [f.id],
			splitUnresolved: false,
		});
	}
	return lines;
}
