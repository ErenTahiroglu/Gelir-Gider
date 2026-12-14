/** The owner-entered ceilings of a month (`/budget-v3/plans`). */
import { apiGet, apiPost } from "./client";

export interface MonthPlanView {
	month: string;
	editable: boolean;
	revisionNo: number;
	plan: {
		id: string;
		mandatoryCeiling: string;
		discretionaryCeiling: string;
	} | null;
}

export interface MonthPlanTarget {
	month: string;
	expectedRevisionNo: number;
}

export interface MonthPlanInput extends MonthPlanTarget {
	mandatoryCeiling: string;
	discretionaryCeiling: string;
}

export const fetchMonthPlan = (month?: string) =>
	apiGet<MonthPlanView>(
		month ? `/budget-v3/plans?month=${month}` : "/budget-v3/plans",
	);

export const saveMonthPlan = (
	body: MonthPlanInput,
	idempotencyKey: string,
): Promise<void> =>
	apiPost<void>("/budget-v3/plans", body, {
		headers: { "Idempotency-Key": idempotencyKey },
	});

export const removeMonthPlan = (
	body: MonthPlanTarget,
	idempotencyKey: string,
): Promise<void> =>
	apiPost<void>("/budget-v3/plans/void", body, {
		headers: { "Idempotency-Key": idempotencyKey },
	});
