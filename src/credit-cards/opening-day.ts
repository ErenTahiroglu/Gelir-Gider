import { and, eq } from "drizzle-orm";
import type { DatabaseTransaction } from "../db/client";
import {
	creditCardLiabilityEvents as events,
	creditCardLiabilityEventRevisions as revisions,
} from "../db/schema/credit-card-ledger";
import { currentRevisions } from "../lib/current-revisions";
import { formatIstanbulPurchaseDate } from "./calendar";
import { CreditCardError } from "./errors";

/**
 * The opening debt of a card is all it owed at the start of a day. A purchase
 * from before that day is in it already, and would be owed twice. The caller
 * holds the lock of the card.
 */
export async function assertOutsideOpeningDebt(
	tx: DatabaseTransaction,
	cardId: string,
	adding: { purchaseOn: string } | { openingOn: string },
) {
	const isPurchase = "purchaseOn" in adding;
	const active = currentRevisions(
		await tx
			.select({
				eventId: revisions.eventId,
				revisionNo: revisions.revisionNo,
				operation: revisions.operation,
				occurredAt: revisions.occurredAt,
				purchaseDate: revisions.purchaseDate,
			})
			.from(revisions)
			.innerJoin(events, eq(events.id, revisions.eventId))
			.where(
				and(
					eq(events.creditCardId, cardId),
					eq(events.eventType, isPurchase ? "OPENING_BALANCE" : "PURCHASE"),
				),
			),
		(row) => row.eventId,
	);
	if (isPurchase) {
		if (
			active.some(
				(row) => adding.purchaseOn < formatIstanbulPurchaseDate(row.occurredAt),
			)
		) {
			throw new CreditCardError(
				"CREDIT_CARD_BEFORE_OPENING",
				"The purchase is from before the opening day of the card",
			);
		}
	} else if (
		active.some((row) => (row.purchaseDate ?? "") < adding.openingOn)
	) {
		throw new CreditCardError(
			"CREDIT_CARD_RECORDS_BEFORE_OPENING",
			"The card has purchases from before this opening day",
		);
	}
}
