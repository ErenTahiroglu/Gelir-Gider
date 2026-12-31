/** Opening balances and moves between own accounts (`/ledger/own-money`). */
import { apiGet, apiPost } from "./client";

export interface OwnMoneyFields {
	kind: "OPENING" | "TRANSFER";
	accountId: string;
	/** Only with TRANSFER. */
	toAccountId?: string;
	occurredOn: string;
	amount: string;
}

export interface OwnMoneyEntry {
	id: string;
	revisionNo: number;
	kind: OwnMoneyFields["kind"];
	accountId: string;
	toAccountId: string | null;
	occurredOn: string;
	amount: string;
	note: string | null;
}

const PATH = "/ledger/own-money";

export const fetchOwnMoney = () => apiGet<{ items: OwnMoneyEntry[] }>(PATH);

export const recordOwnMoney = (
	fields: OwnMoneyFields,
	idempotencyKey: string,
) => apiPost(PATH, fields, { headers: { "Idempotency-Key": idempotencyKey } });

export const voidOwnMoney = (
	id: string,
	expectedRevisionNo: number,
	idempotencyKey: string,
) =>
	apiPost(
		`${PATH}/${encodeURIComponent(id)}/void`,
		{ expectedRevisionNo },
		{ headers: { "Idempotency-Key": idempotencyKey } },
	);
