/** Recommendations and the behavior analysis (`/recommendations`). */
import { apiGet, apiPost } from "./client";

export interface PlanProposal {
	month: string;
	expectedRevisionNo: number;
	latestMonth: string | null;
	options: Array<{
		id: "FIRST" | "SAME" | "LOWER";
		mandatoryCeiling: string;
		discretionaryCeiling: string;
	}>;
	usual: Record<
		"mandatory" | "discretionary" | "income",
		{ median: string; lowest: string; highest: string }
	> | null;
	gap: string | null;
	reasons: string[];
}

/** What the server measured, by kind. */
type Kinds = {
	SHORTAGE_PROJECTED: { on: string | null; minimum: string; days: number };
	SHORTAGE_LATER: { on: string | null; minimum: string; days: number };
	SUPPORT_CEILING: {
		month: string;
		used?: string;
		ceiling?: string;
		need?: string;
		remaining?: string;
	};
	INCOME_ENDING: { name: string; on: string; reserve: boolean };
	DATA_MISSING: { missing: string[] };
	CLAIMS_EXCEED_MONEY: { balance: string };
	BUDGET_EXCEEDED: { ceiling: string; spent: string };
	SUPPORT_AVOIDABLE: {
		balance: string;
		supportUsed: string;
		discretionaryAbove: string | null;
	};
	SPENDING_ROSE: {
		name: string;
		value: string;
		usual: string;
		highest: string;
		months: number;
		/** Null when neither is most of the rise. */
		cause: "MORE_PURCHASES" | "HIGHER_AMOUNTS" | null;
	};
	RECURRING_ROSE: { label: string; amount: string; before: string };
	BUDGET_PROPOSAL: PlanProposal;
	SURPLUS_AVAILABLE: { value: string };
};

interface Common {
	subject: string;
	period: string;
	safety: boolean;
	certainty: "RECORDS_CONFIRMED" | "RECORDS" | "FORECAST";
	impact: string | null;
	reasons: string[];
	model: string;
	revisionNo: number;
	answer: { decision: Decision; answeredAt: string } | null;
	hidden: boolean;
}
export type Recommendation = {
	[K in keyof Kinds]: Common & { kind: K; evidence: Kinds[K] };
}[keyof Kinds];

export type Decision = "WILL_DO" | "LATER" | "NOT_FOR_ME" | "SHOW_AGAIN";

export interface Behavior {
	target: string;
	comparable: number;
	needed: number;
	months: Array<{
		month: string;
		state:
			| "COMPARABLE"
			| "NOT_CONFIRMED"
			| "CHANGED_SINCE_CLOSE"
			| "HAS_OPEN_QUESTIONS"
			| "MIXED_CONTEXT"
			| "DIFFERENT_CONTEXT";
		total: string;
		income: string | null;
		supportUsed: string | null;
	}>;
	subjects: Array<{
		subject: string;
		name: string | null;
		value: string;
		count: number;
		comparison:
			| { state: "NOT_ENOUGH_MONTHS"; months: number }
			/** Spending without a category may belong here. */
			| { state: "UNCLASSIFIED" }
			| {
					state: "ROSE" | "FELL" | "USUAL";
					months: number;
					median: string;
					lowest: string;
					highest: string;
			  }
			| null;
	}>;
	often: Array<{ label: string; count: number; total: string }>;
	recurring: Array<{
		label: string;
		amount: string;
		before: string;
		rose: boolean;
	}>;
	reasons: string[];
}

export const fetchRecommendations = () =>
	apiGet<{ items: Recommendation[]; behavior: Behavior }>("/recommendations");

export const answerRecommendation = (
	body: Pick<Recommendation, "kind" | "subject" | "period" | "model"> & {
		decision: Decision;
		expectedRevisionNo: number;
	},
	idempotencyKey: string,
): Promise<void> =>
	apiPost<void>("/recommendations/answers", body, {
		headers: { "Idempotency-Key": idempotencyKey },
	});
