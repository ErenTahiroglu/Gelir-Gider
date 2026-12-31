/** Period reports and the cards that ask for one (`/budget-v3`). */
import { apiGet, apiPost } from "./client";

export interface ReportCardMark {
	id: string;
	name: string;
	enabled: boolean;
	revisionNo: number;
}

export interface ReportCardInput {
	creditCardId: string;
	enabled: boolean;
	expectedRevisionNo: number;
}

type Kind = "PAYMENT" | "MONTH_END";

export interface MonthReport {
	kind: Kind;
	reportDay: string;
	window: { from: string; through: string };
	sincePrevious?: {
		from: string;
		through: string;
		own: string;
		family: string;
	};
	plan: unknown;
	categories: {
		category: string;
		own: string;
		family: string;
		total: string;
		ceiling: string | null;
		remaining: string | null;
	}[];
	independentIncome: string;
	familySupport: { used: string; ceiling: string | null };
	/** At the end of the day. */
	cardDebt?: { total: string; through: string };
	payments?: { creditCardId: string; paidAt: string }[];
	reasons: string[];
}

export interface MonthReportVersion {
	id: string;
	revisionNo: number;
	createdAt: string;
	/** Records from this instant on are not in it. */
	knownUntil: string;
	supersedeReason: string | null;
	damaged: boolean;
	report: MonthReport | null;
}

export interface MonthReportList {
	reports: (MonthReportVersion & {
		kind: Kind;
		reportDay: string;
		/** The versions it replaced, newest first. */
		earlier: MonthReportVersion[];
	})[];
	failures: { kind: Kind; reportDay: string; reasonCode: string }[];
}

export const fetchReportCards = () =>
	apiGet<{ cards: ReportCardMark[] }>("/budget-v3/report-cards");

export const saveReportCard = (
	body: ReportCardInput,
	idempotencyKey: string,
): Promise<void> =>
	apiPost<void>("/budget-v3/report-cards", body, {
		headers: { "Idempotency-Key": idempotencyKey },
	});

export const fetchMonthReports = () =>
	apiGet<MonthReportList>("/budget-v3/reports");
