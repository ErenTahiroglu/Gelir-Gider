/** The V3 month close (`/budget-v3/month-close`, `/budget-v3/month-closes`). */
import { apiGet, apiPost } from "./client";

export interface CloseFigure<P = unknown> {
	state: "EXACT" | "QUALIFIED" | "UNAVAILABLE" | "NOT_APPLICABLE";
	value: string | null;
	reasons: string[];
	parts: P | null;
}

export interface MonthCloseFigures {
	/** The rules that the figures were made with. */
	model: string;
	unusedBudget: CloseFigure<{ ceiling: string; own: string; family: string }>;
	independentBalance: CloseFigure<{
		income: string;
		own: string;
		family: string;
	}>;
	cashFlowBalance: CloseFigure<{
		in: string;
		out: string;
		familyIn: string;
		familyOut: string;
	}>;
	/** Measured on a day, not a figure of the month. */
	allocableSurplus: CloseFigure<{
		liquidity: string;
		emergency: string;
		otherEarmarks: string;
		cardDebt: string;
		payables: string;
		livingCosts: string;
		reserves: string;
		familyMoneyHeld: string;
		balance: string;
	}> & {
		measuredOn: string;
		nextIncomeOn: string | null;
		projections: { days: number; minimum: string }[];
	};
}

export interface MonthCloseView {
	month: string;
	/** The month has ended. */
	closable: boolean;
	revisionNo: number;
	live: MonthCloseFigures;
	/** Newest first. */
	versions: {
		revisionNo: number;
		closedAt: string;
		damaged: boolean;
		/** Null when the close is damaged. */
		figures: MonthCloseFigures | null;
	}[];
	changedSinceClose: boolean | null;
}

export interface MonthCloseInput {
	month: string;
	expectedRevisionNo: number;
	recordsConfirmed: boolean;
	familyRecordsConfirmed: boolean;
}

export const fetchMonthClose = (month?: string) =>
	apiGet<MonthCloseView>(
		`/budget-v3/month-close${month ? `?month=${encodeURIComponent(month)}` : ""}`,
	);

export const fetchMonthCloses = () =>
	apiGet<{
		closes: { month: string; revisionNo: number; closedAt: string }[];
	}>("/budget-v3/month-closes");

export const closeMonthV3 = (body: MonthCloseInput, idempotencyKey: string) =>
	apiPost("/budget-v3/month-closes", body, {
		headers: { "Idempotency-Key": idempotencyKey },
	});
