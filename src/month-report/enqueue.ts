import { and, desc, eq } from "drizzle-orm";
import type { DatabaseTransaction } from "../db/client";
import {
	budgetV3ReportCards as cards,
	budgetV3ReportRequests as requests,
} from "../db/schema/budget-v3";

/**
 * Called inside the statement payment transaction: a marked card leaves one
 * request for its payment event. The report itself is built later.
 */
export async function maybeEnqueueMonthReport(
	tx: DatabaseTransaction,
	payment: {
		userId: string;
		creditCardId: string;
		statementId: string;
		paymentEventId: string;
		payRevisionId: string;
		paidAt: Date;
	},
) {
	const [mark] = await tx
		.select({ enabled: cards.enabled })
		.from(cards)
		.where(
			and(
				eq(cards.userId, payment.userId),
				eq(cards.creditCardId, payment.creditCardId),
			),
		)
		.orderBy(desc(cards.revisionNo))
		.limit(1);
	if (!mark?.enabled) return;
	await tx.insert(requests).values(payment).onConflictDoNothing({
		target: requests.paymentEventId,
	});
}
