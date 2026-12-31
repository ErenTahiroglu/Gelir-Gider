/**
 * What is worth the owner's attention, from evidence that is already there. A
 * closed list of kinds with fixed priorities and no language model: the texts
 * are templates in the frontend. An item suggests a look at something; none
 * moves money or changes a plan. Overspending never asks for a higher limit.
 */
import {
	formatSignedCentsToMoney as money,
	parseSignedAggregateMoneyString,
} from "../ledger/money";
import type { Proposal } from "./proposal";

const cents = (value: string) => parseSignedAggregateMoneyString(value).cents;

export const RECOMMENDATION_MODEL = "recommendations-1";

/** Order on the page. Danger comes first, and no answer hides it. */
const KINDS = {
	SHORTAGE_PROJECTED: {
		priority: 95,
		safety: true,
		action: "REVIEW_CASH_FLOW",
	},
	SUPPORT_CEILING: { priority: 90, safety: true, action: "REVIEW_SUPPORT" },
	INCOME_ENDING: { priority: 85, safety: true, action: "PREPARE_FOR_CHANGE" },
	DATA_MISSING: { priority: 80, safety: false, action: "COMPLETE_DATA" },
	CLAIMS_EXCEED_MONEY: {
		priority: 75,
		safety: false,
		action: "REVIEW_OBLIGATIONS",
	},
	BUDGET_EXCEEDED: { priority: 70, safety: false, action: "REVIEW_SPENDING" },
	SHORTAGE_LATER: { priority: 65, safety: false, action: "REVIEW_CASH_FLOW" },
	SUPPORT_AVOIDABLE: { priority: 60, safety: false, action: "REVIEW_SPENDING" },
	SPENDING_ROSE: { priority: 40, safety: false, action: "REVIEW_SPENDING" },
	RECURRING_ROSE: { priority: 35, safety: false, action: "REVIEW_PAYMENT" },
	BUDGET_PROPOSAL: { priority: 30, safety: false, action: "REVIEW_PLAN" },
	SURPLUS_AVAILABLE: { priority: 20, safety: false, action: "REVIEW_GOALS" },
} as const;
export type RecommendationKind = keyof typeof KINDS;

const MAX_RISES = 3;
const DAY_MS = 86_400_000;

interface Shortage {
	on: string | null;
	minimum: string;
	reasons: string[];
}

export interface Evidence {
	/** The month of today. */
	month: string;
	/** Signature of the circumstances in force; an answer belongs to it. */
	context: string;
	missing: string[];
	/** The next 30 days fall below zero. */
	shortage: Shortage | null;
	/** The next 90 days do. */
	later: (Shortage & { incomeKnown: boolean }) | null;
	/** This month's ceiling is reached. */
	support: { month: string; used: string; ceiling: string } | null;
	supportRisk: { month: string; need: string; remaining: string } | null;
	incomeEnds: Array<{ id: string; name: string; on: string; reserve: boolean }>;
	surplus: {
		state: string;
		value: string;
		balance: string;
		emergency: string;
		reasons: string[];
	} | null;
	plan: Record<
		"mandatory" | "discretionary",
		{ ceiling: string; spent: string }
	> | null;
	lastClose: {
		month: string;
		balance: string;
		supportUsed: string;
		/** Null without a plan. */
		discretionaryAbove: string | null;
		/** An own regular income was there to the end of the month. */
		ownIncomeActive: boolean;
		exact: boolean;
	} | null;
	rises: Array<{
		subject: string;
		name: string;
		month: string;
		value: string;
		usual: string;
		highest: string;
		difference: string;
		/** Null when neither is most of the rise. */
		cause: "MORE_PURCHASES" | "HIGHER_AMOUNTS" | null;
		months: number;
	}>;
	recurring: Array<{
		label: string;
		month: string;
		amount: string;
		before: string;
	}>;
	proposal: Proposal | null;
}

export interface Recommendation {
	kind: RecommendationKind;
	subject: string;
	period: string;
	priority: number;
	safety: boolean;
	action: string;
	certainty: "RECORDS_CONFIRMED" | "RECORDS" | "FORECAST";
	/** An amount the evidence supports, or null. */
	impact: string | null;
	evidence: object;
	reasons: string[];
	context: string;
	model: string;
}

const least = (...values: bigint[]) => values.reduce((a, b) => (a < b ? a : b));

export function candidates(e: Evidence): Recommendation[] {
	const items: Recommendation[] = [];
	const add = (
		kind: RecommendationKind,
		item: Pick<Recommendation, "certainty" | "impact" | "evidence"> &
			Partial<Pick<Recommendation, "subject" | "period" | "reasons">>,
	) =>
		items.push({
			kind,
			subject: "ALL",
			period: e.month,
			...KINDS[kind],
			reasons: [],
			...item,
			context: e.context,
			model: RECOMMENDATION_MODEL,
		});
	const shortage = (
		kind: "SHORTAGE_PROJECTED" | "SHORTAGE_LATER",
		{ on, minimum, reasons }: Shortage,
		days: number,
	) =>
		add(kind, {
			certainty: "FORECAST",
			impact: money(-cents(minimum)),
			evidence: { on, minimum, days },
			reasons,
		});

	if (e.shortage) shortage("SHORTAGE_PROJECTED", e.shortage, 30);
	if (e.support) {
		add("SUPPORT_CEILING", {
			subject: "USED",
			period: e.support.month,
			certainty: "RECORDS",
			impact: money(cents(e.support.used) - cents(e.support.ceiling)),
			evidence: e.support,
		});
	}
	if (e.supportRisk) {
		add("SUPPORT_CEILING", {
			subject: "RISK",
			period: e.supportRisk.month,
			certainty: "FORECAST",
			impact: money(cents(e.supportRisk.need) - cents(e.supportRisk.remaining)),
			evidence: e.supportRisk,
		});
	}
	for (const end of e.incomeEnds) {
		add("INCOME_ENDING", {
			subject: end.id,
			period: end.on.slice(0, 7),
			certainty: "RECORDS",
			impact: null,
			evidence: { name: end.name, on: end.on, reserve: end.reserve },
		});
	}
	if (e.missing.length > 0) {
		// Another gap is another item, so an answer covers only what it saw.
		const missing = [...e.missing].sort();
		add("DATA_MISSING", {
			subject: missing.join(","),
			certainty: "RECORDS",
			impact: null,
			evidence: { missing },
		});
	}
	if (e.surplus && cents(e.surplus.balance) < 0n) {
		add("CLAIMS_EXCEED_MONEY", {
			certainty: "FORECAST",
			impact: money(-cents(e.surplus.balance)),
			evidence: { balance: e.surplus.balance },
			reasons: e.surplus.reasons,
		});
	}
	for (const [part, subject] of [
		["mandatory", "MANDATORY_EXPENSE"],
		["discretionary", "DISCRETIONARY_SPEND"],
	] as const) {
		const limit = e.plan?.[part];
		if (!limit || cents(limit.spent) <= cents(limit.ceiling)) continue;
		add("BUDGET_EXCEEDED", {
			subject,
			certainty: "RECORDS",
			impact: money(cents(limit.spent) - cents(limit.ceiling)),
			evidence: limit,
		});
	}
	if (e.later?.incomeKnown && !e.shortage) {
		shortage("SHORTAGE_LATER", e.later, 90);
	}
	const last = e.lastClose;
	if (
		last?.ownIncomeActive &&
		cents(last.balance) < 0n &&
		cents(last.supportUsed) > 0n &&
		(last.discretionaryAbove === null || cents(last.discretionaryAbove) > 0n)
	) {
		add("SUPPORT_AVOIDABLE", {
			period: last.month,
			certainty: last.exact ? "RECORDS_CONFIRMED" : "RECORDS",
			impact:
				last.discretionaryAbove === null
					? null
					: money(
							least(
								-cents(last.balance),
								cents(last.supportUsed),
								cents(last.discretionaryAbove),
							),
						),
			evidence: {
				balance: last.balance,
				supportUsed: last.supportUsed,
				discretionaryAbove: last.discretionaryAbove,
			},
		});
	}
	for (const { subject, month, ...rise } of [...e.rises]
		.sort((a, b) => (cents(a.difference) < cents(b.difference) ? 1 : -1))
		.slice(0, MAX_RISES)) {
		add("SPENDING_ROSE", {
			subject,
			period: month,
			certainty: "RECORDS_CONFIRMED",
			impact: rise.difference,
			evidence: rise,
			reasons: ["INFLATION_NOT_ADJUSTED", "REFUNDS_NOT_RECORDED"],
		});
	}
	for (const payment of e.recurring) {
		add("RECURRING_ROSE", {
			subject: payment.label.toLocaleLowerCase("tr-TR"),
			period: payment.month,
			certainty: "RECORDS",
			impact: money(cents(payment.amount) - cents(payment.before)),
			evidence: payment,
		});
	}
	if (e.proposal) {
		add("BUDGET_PROPOSAL", {
			period: e.proposal.month,
			certainty: e.proposal.usual ? "RECORDS_CONFIRMED" : "RECORDS",
			impact: null,
			evidence: e.proposal,
			reasons: e.proposal.reasons,
		});
	}
	const against = items.some(
		(item) =>
			item.safety ||
			item.kind === "CLAIMS_EXCEED_MONEY" ||
			item.kind === "SHORTAGE_LATER" ||
			item.kind === "SUPPORT_AVOIDABLE",
	);
	if (e.surplus && cents(e.surplus.value) > 0n && !against) {
		add("SURPLUS_AVAILABLE", {
			certainty: "FORECAST",
			impact: e.surplus.value,
			evidence: { value: e.surplus.value },
			reasons: [
				...e.surplus.reasons,
				"PROVENANCE_UNKNOWN",
				...(cents(e.surplus.emergency) === 0n ? ["EMERGENCY_FUND_EMPTY"] : []),
			],
		});
	}
	return items.sort((a, b) => b.priority - a.priority);
}

export const DECISIONS = [
	"WILL_DO",
	"LATER",
	"NOT_FOR_ME",
	"SHOW_AGAIN",
] as const;

/** Days an answer hides an item; WILL_DO hides it for its period. */
const HIDES = { LATER: 14, NOT_FOR_ME: 90 } as const;

/** An answer changes what is shown, never what is calculated. */
export function isHidden(
	item: Recommendation,
	answer:
		| {
				decision: string;
				period: string;
				impact: string | null;
				answeredAt: Date;
		  }
		| undefined,
	now: Date,
): boolean {
	if (item.safety || !answer) return false;
	// Clearly larger than what was answered: a fourth more.
	if (
		item.impact !== null &&
		answer.impact !== null &&
		cents(item.impact) * 4n >= cents(answer.impact) * 5n
	) {
		return false;
	}
	if (answer.decision === "WILL_DO") return item.period === answer.period;
	const days = HIDES[answer.decision as keyof typeof HIDES] ?? 0;
	return now.getTime() - answer.answeredAt.getTime() < days * DAY_MS;
}
