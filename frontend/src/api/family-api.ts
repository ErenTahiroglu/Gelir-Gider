/** Purchases the family paid directly (`/family-consumption`). */
import { apiGet, apiPost } from "./client";

export interface FamilySpendingFields {
	purchaseDate: string;
	amount: string;
	spendingCategoryId: string;
	budgetCategory: "MANDATORY_EXPENSE" | "DISCRETIONARY_SPEND";
	beneficiary: "SELF" | "OTHER";
	/** Who it was for; only with OTHER. */
	beneficiaryName?: string;
	description?: string;
	instrumentLabel?: string;
}

export interface FamilySpendingRecord {
	consumptionId: string;
	revisionNo: number;
	purchaseDate: string;
	amount: string;
	spendingCategoryId: string;
	budgetCategory: FamilySpendingFields["budgetCategory"];
	beneficiary: FamilySpendingFields["beneficiary"];
	beneficiaryName: string | null;
	description: string | null;
	instrumentLabel: string | null;
	/** What the other person paid back so far. */
	repaid: string;
}

/** Money that belongs to the family: a repayment, or its handover. */
export type FamilyMoneyFields = {
	occurredOn: string;
	amount: string;
} & (
	| {
			kind: "REPAYMENT";
			consumptionId: string;
			route: "DIRECT_TO_FAMILY" | "VIA_OWNER";
			assetAccountId?: string;
	  }
	| { kind: "HANDOVER"; assetAccountId: string }
);

export interface FamilyMoneyEntry {
	entryId: string;
	revisionNo: number;
	kind: "REPAYMENT" | "HANDOVER";
	consumptionId: string | null;
	route: "DIRECT_TO_FAMILY" | "VIA_OWNER" | null;
	occurredOn: string;
	amount: string;
}

export const fetchFamilySpending = () =>
	apiGet<{
		records: FamilySpendingRecord[];
		coverageStartDate: string | null;
		familyMoney: FamilyMoneyEntry[];
		/** Received by the owner and not yet handed over. */
		heldForFamily: string;
	}>("/family-consumption");

const write = (path: string, body: unknown, idempotencyKey: string) =>
	apiPost(path, body, { headers: { "Idempotency-Key": idempotencyKey } });

const item = (id: string) => `/family-consumption/${encodeURIComponent(id)}`;

export const createFamilySpending = (
	fields: FamilySpendingFields,
	idempotencyKey: string,
) => write("/family-consumption", fields, idempotencyKey);

export const updateFamilySpending = (
	id: string,
	fields: FamilySpendingFields & { expectedRevisionNo: number },
	idempotencyKey: string,
) => write(item(id), fields, idempotencyKey);

export const voidFamilySpending = (
	id: string,
	expectedRevisionNo: number,
	idempotencyKey: string,
) => write(`${item(id)}/void`, { expectedRevisionNo }, idempotencyKey);

export const recordFamilyMoney = (
	fields: FamilyMoneyFields,
	idempotencyKey: string,
) => write("/family-consumption/money", fields, idempotencyKey);

export const voidFamilyMoney = (
	id: string,
	expectedRevisionNo: number,
	idempotencyKey: string,
) =>
	write(
		`/family-consumption/money/${encodeURIComponent(id)}/void`,
		{ expectedRevisionNo },
		idempotencyKey,
	);
