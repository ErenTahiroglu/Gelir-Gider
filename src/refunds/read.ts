/** The refunds that stand, for every reader of spending. */
import { and, eq } from "drizzle-orm";
import type { DatabaseOrTransaction } from "../db/client";
import {
	canonicalTransactions,
	transactionRevisions,
} from "../db/schema/transactions";
import { parseMoneyString } from "../ledger/money";
import { causedBy } from "../lib/caused-by";
import { currentRevisions, recordedBefore } from "../lib/current-revisions";

export const REFUND_KIND = "PURCHASE_REFUND";

export interface RefundShare {
	personId: string;
	amount: string;
}

/** What the owner said; a replay must say the same. */
export interface RefundFields {
	purchaseKind: "CARD" | "MANUAL";
	/** The card purchase event, or the transaction of the cash expense. */
	purchaseId: string;
	amount: string;
	/** The account that got the money; null when it went to the card. */
	accountId: string | null;
	occurredOn: string;
	/** Null: everyone gets the same part back. */
	shares: RefundShare[] | null;
}

/**
 * The part of one person: it pays off what the person still owes, and what the
 * person had already paid becomes a debt of the owner.
 */
export interface RefundPerson extends RefundShare {
	settlementId: string | null;
	settlementTransactionId: string | null;
	owed: string;
	owedObligationId: string | null;
	owedTransactionId: string | null;
}

export interface RefundPayload extends RefundFields {
	purchaseTransactionId: string;
	/** The ledger account of the card or of the money. */
	destinationAccountId: string;
	budgetCategory: string;
	userShare: string;
	people: RefundPerson[];
}

export const refundRevisions = (db: DatabaseOrTransaction, userId: string) =>
	db
		.select({
			id: canonicalTransactions.id,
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
				eq(canonicalTransactions.kind, REFUND_KIND),
			),
		);

export async function refundsOf(
	db: DatabaseOrTransaction,
	userId: string,
	/** Only what was recorded before this instant; all records without it. */
	knownUntil?: Date,
) {
	return currentRevisions(
		recordedBefore(await refundRevisions(db, userId), knownUntil),
		(row) => row.id,
	).map(({ payload, ...row }) => {
		const refund = payload as unknown as RefundPayload;
		return {
			...row,
			...refund,
			cents: parseMoneyString(refund.amount).cents,
			userCents: parseMoneyString(refund.userShare).cents,
		};
	});
}
export type Refund = Awaited<ReturnType<typeof refundsOf>>[number];

/** What came back to the card itself, by card purchase. */
export function refundedToCard(refunds: Refund[]) {
	const byPurchase = new Map<string, bigint>();
	for (const r of refunds) {
		if (r.purchaseKind !== "CARD" || r.accountId !== null) continue;
		byPurchase.set(
			r.purchaseId,
			(byPurchase.get(r.purchaseId) ?? 0n) + r.cents,
		);
	}
	return byPurchase;
}

/** What came back to one card or account, from a day on. */
export const refundedInto = (
	refunds: Refund[],
	ledgerAccountId: string,
	fromDay = "",
) =>
	refunds
		.filter(
			(r) =>
				r.destinationAccountId === ledgerAccountId && r.occurredOn >= fromDay,
		)
		.reduce((total, r) => total + r.cents, 0n);

/** The database keeps what a refund was made from as it is (0098). */
export const isHeldByRefund = (err: unknown) =>
	causedBy(err, "PURCHASE_HAS_REFUND");
