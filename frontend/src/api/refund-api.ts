/** Refunds of card purchases and cash expenses (`/refunds`). */
import { apiGet, apiPost } from "./client";

export interface RefundFields {
	purchaseKind: "CARD" | "MANUAL";
	purchaseId: string;
	amount: string;
	/** Left out: the money went back to the card. */
	accountId?: string;
	occurredOn: string;
	/** Left out: everyone gets the same part back. */
	shares?: { personId: string; amount: string }[];
}

export interface PurchaseRefunds {
	gross: string;
	refunded: string;
	net: string;
	userShare: string;
	netUserShare: string;
	purchasedOn: string;
	people: { personId: string; share: string; left: string }[];
	refunds: {
		id: string;
		revisionNo: number;
		occurredOn: string;
		amount: string;
		userShare: string;
		accountId: string | null;
		/** `owed`: the person had paid already, so the owner owes it now. */
		people: { personId: string; amount: string; owed: string }[];
	}[];
}

export const fetchRefunds = (
	purchaseKind: RefundFields["purchaseKind"],
	purchaseId: string,
) =>
	apiGet<PurchaseRefunds>(
		`/refunds?purchaseKind=${purchaseKind}&purchaseId=${encodeURIComponent(purchaseId)}`,
	);

export const recordRefund = (fields: RefundFields, idempotencyKey: string) =>
	apiPost("/refunds", fields, {
		headers: { "Idempotency-Key": idempotencyKey },
	});

export const voidRefund = (
	id: string,
	expectedRevisionNo: number,
	idempotencyKey: string,
) =>
	apiPost(
		`/refunds/${encodeURIComponent(id)}/void`,
		{ expectedRevisionNo },
		{ headers: { "Idempotency-Key": idempotencyKey } },
	);
