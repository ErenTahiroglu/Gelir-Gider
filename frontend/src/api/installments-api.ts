/** Verified installment rows of one card purchase (`/installments`). */
import { apiGet, apiPost } from "./client";

export interface InstallmentRow {
	dueDate: string;
	amount: string;
}

export interface InstallmentSchedule {
	revisionNo: number;
	rows: InstallmentRow[];
	state: "NONE" | "PARTIAL" | "COMPLETE" | "STALE";
	purchaseAmount: string;
	purchaseVoid: boolean;
}

const path = (purchaseId: string) =>
	`/installments/${encodeURIComponent(purchaseId)}`;

export const fetchInstallments = (purchaseId: string) =>
	apiGet<InstallmentSchedule>(path(purchaseId));

export const saveInstallments = (
	purchaseId: string,
	body: { rows: InstallmentRow[]; expectedRevisionNo: number },
	idempotencyKey: string,
) =>
	apiPost(path(purchaseId), body, {
		headers: { "Idempotency-Key": idempotencyKey },
	});
