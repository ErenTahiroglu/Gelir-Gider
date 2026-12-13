/** Purchases the family paid directly (`/family-consumption`). */
import { apiGet, apiPost } from "./client";

export interface FamilySpendingFields {
	purchaseDate: string;
	amount: string;
	spendingCategoryId: string;
	budgetCategory: "MANDATORY_EXPENSE" | "DISCRETIONARY_SPEND";
	beneficiary: "SELF";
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
	description: string | null;
	instrumentLabel: string | null;
}

export const fetchFamilySpending = () =>
	apiGet<{
		records: FamilySpendingRecord[];
		coverageStartDate: string | null;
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
