/**
 * Recommendations (S11): the evidence of today goes through fixed rules, and
 * the owner answers. Nothing is stored until the owner answers; then the
 * evidence of that moment is sealed with the answer.
 */
import { and, desc, eq, sql } from "drizzle-orm";
import { analyseBehavior, circumstancesReader } from "../behavior/analysis";
import { canonicalJsonStringify } from "../budget/checkpoint-canonical-v2";
import {
	addDays,
	openEntitlementsOf,
	projectShortWindow,
} from "../cash-flow/service";
import { supportMonth, supportOutlook } from "../cash-flow/support-ceiling";
import { surplusNow } from "../cash-flow/surplus";
import { getServerNow } from "../credit-cards/clock";
import type { Database, DatabaseTransaction } from "../db/client";
import {
	budgetV3RecommendationAnswers as answers,
	budgetV3PlanRevisions as plans,
} from "../db/schema/budget-v3";
import { incomeSources } from "../db/schema/income";
import { inSnapshot } from "../db/snapshot";
import { withConfirmedIncomeEnds } from "../financial-context/income-end";
import { dueFacts, reservesUntil } from "../financial-context/service";
import { computeSha256Hex } from "../imports/fingerprint";
import { getIstanbulCalendarDate } from "../income/calendar";
import { lostRace } from "../month-close-v3/service";
import {
	cents,
	endOf,
	lastDayOfMonth,
	money,
	nextDay,
	startOf,
} from "../month-report/figures";
import { endingIncomes } from "../notifications/alerts";
import { consumptionBetween } from "../spending/consumption";
import {
	candidates,
	DECISIONS,
	type Evidence,
	isHidden,
	type Recommendation,
} from "./candidates";
import { monthsUntil, unexplained } from "./evidence";
import { proposePlan, regularEndedBetween } from "./proposal";

export type RecommendationErrorCode =
	| "RECOMMENDATION_INVALID_INPUT"
	| "RECOMMENDATION_CHANGED"
	| "RECOMMENDATION_REVISION_CONFLICT"
	| "RECOMMENDATION_IDEMPOTENCY_CONFLICT";

export class RecommendationError extends Error {
	constructor(
		readonly code: RecommendationErrorCode,
		readonly status: 400 | 409,
	) {
		super(code);
		this.name = "RecommendationError";
	}
}
const invalid = () =>
	new RecommendationError("RECOMMENDATION_INVALID_INPUT", 400);
const conflict = (code: RecommendationErrorCode) =>
	new RecommendationError(code, 409);

/** From this day on, a month without a plan is the next one. */
const PLAN_AHEAD_FROM_DAY = 20;

/** The latest plan of each month from a month on; a removed plan is null. */
async function plansOf(tx: DatabaseTransaction, userId: string) {
	const found = new Map<
		string,
		{
			revisionNo: number;
			plan: null | Record<"mandatory" | "discretionary", string>;
		}
	>();
	for (const row of await tx
		.select()
		.from(plans)
		.where(eq(plans.userId, userId))
		.orderBy(desc(plans.periodMonth), desc(plans.revisionNo))) {
		const month = row.periodMonth.slice(0, 7);
		if (found.has(month)) continue;
		found.set(month, {
			revisionNo: row.revisionNo,
			plan:
				row.operation === "VOID"
					? null
					: {
							mandatory: row.mandatoryCeiling,
							discretionary: row.discretionaryCeiling,
						},
		});
	}
	return found;
}

async function shortageIn(
	tx: DatabaseTransaction,
	userId: string,
	today: string,
	days: number,
) {
	const window = await projectShortWindow(tx, userId, today, days);
	return window && window.minimum < 0n
		? {
				on: window.shortfallOn,
				minimum: money(window.minimum),
				reasons: window.reasons,
			}
		: null;
}

/** Everything the rules may look at, on one day. */
async function gather(tx: DatabaseTransaction, userId: string, now: Date) {
	const today = getIstanbulCalendarDate(now);
	const month = today.slice(0, 7);
	const nextMonth = nextDay(lastDayOfMonth(`${month}-01`)).slice(0, 7);
	const behavior = await analyseBehavior(tx, userId, now);
	const last = behavior.months.at(-1);
	const circumstances = await circumstancesReader(tx, userId);
	const allPlans = await plansOf(tx, userId);
	const plan = allPlans.get(month)?.plan ?? null;

	const lines = await consumptionBetween(
		tx,
		userId,
		startOf(`${month}-01`),
		endOf(today),
	);
	const spent = (category: string) =>
		money(
			lines
				.filter((l) => l.category === category)
				.reduce((total, l) => total + l.cents, 0n),
		);

	const sources = await withConfirmedIncomeEnds(
		tx,
		userId,
		await tx
			.select()
			.from(incomeSources)
			.where(eq(incomeSources.userId, userId)),
	);
	const regularOn = (day: string) =>
		sources.some(
			(s) =>
				s.nature === "REGULAR" &&
				!s.archivedAt &&
				s.activeFrom <= day &&
				(s.activeUntil === null || s.activeUntil >= day),
		);

	const measured = await surplusNow(tx, userId, today);
	const missing = new Set(
		measured.state === "UNAVAILABLE" ? measured.reasons : [],
	);
	// No income is not a gap in the records.
	if (!regularOn(today)) missing.delete("NO_RELIABLE_INCOME_DATE");
	if (measured.reasons.includes("UNMARKED_ACCOUNTS_HAVE_MONEY")) {
		missing.add("UNMARKED_ACCOUNTS_HAVE_MONEY");
	}
	// A plan that the owner removed is a decision, not a gap.
	const removed = allPlans.has(month) && !plan;
	if (!plan && !removed) missing.add("NO_PLAN");
	if (!last?.closed) missing.add("MONTH_NOT_CLOSED");
	if (
		last?.changed ||
		behavior.months.some((m) => m.state === "CHANGED_SINCE_CLOSE")
	) {
		missing.add("CLOSE_AGAIN");
	}
	if (lines.some((l) => l.category === "UNCLASSIFIED") || last?.unclassified) {
		missing.add("UNCLASSIFIED_SPENDING");
	}
	if ((await dueFacts(tx, userId, today)).length > 0) {
		missing.add("PLANNED_CHANGE_IS_DUE");
	}

	// Every month of the window needs a dated income, or the shortage says only
	// that the income was not written down yet.
	const incomeMonths = new Set(
		(await openEntitlementsOf(tx, userId)).map((e) =>
			e.expectedReceiptOn?.slice(0, 7),
		),
	);
	const later = await shortageIn(tx, userId, today, 90);
	const windowMonths = monthsUntil(today, addDays(today, 90));

	const support = await supportMonth(tx, userId, month, today);
	const outlook = await supportOutlook(tx, userId, today);
	const risk = outlook.months.find((m) => m.state === "EXCEEDS");

	const ends = await endingIncomes(tx, userId, today);
	const names = new Map(sources.map((s) => [s.id, s.name]));
	const incomeEnds = [];
	for (const end of ends) {
		incomeEnds.push({
			id: end.sourceId,
			name: names.get(end.sourceId) ?? "",
			on: end.date,
			// In force on the first day without the income.
			reserve: (await reservesUntil(tx, userId, today, nextDay(end.date))).some(
				(r) => r.untilDate === null || r.untilDate > end.date,
			),
		});
	}

	const lastPlan = last ? allPlans.get(last.month)?.plan : null;
	const lastDay = last && lastDayOfMonth(`${last.month}-01`);
	const target =
		!plan && !removed
			? month
			: Number(today.slice(8)) >= PLAN_AHEAD_FROM_DAY &&
					!allPlans.get(nextMonth)?.plan
				? nextMonth
				: null;
	const latest = [...allPlans].find(
		([name, row]) => row.plan && target !== null && name < target,
	);
	const evidence: Evidence = {
		month,
		context: await computeSha256Hex(circumstances(today)),
		missing: [...missing],
		shortage: await shortageIn(tx, userId, today, 30),
		later: later && {
			...later,
			incomeKnown: windowMonths.every((name) => incomeMonths.has(name)),
		},
		support:
			support.ceiling !== null &&
			support.ceilingInForce &&
			(support.state === "REACHED" || support.state === "EXCEEDED")
				? {
						month,
						used: money(support.used),
						ceiling: money(support.ceiling),
					}
				: null,
		supportRisk:
			risk && risk.remaining !== null
				? {
						month: risk.month,
						need: money(risk.need),
						remaining: money(risk.remaining),
					}
				: null,
		incomeEnds,
		surplus:
			measured.parts && measured.value !== null
				? {
						state: measured.state,
						value: measured.value,
						balance: measured.parts.balance,
						emergency: measured.parts.emergency,
						reasons: measured.reasons,
					}
				: null,
		plan: plan && {
			mandatory: {
				ceiling: plan.mandatory,
				spent: spent("MANDATORY_EXPENSE"),
			},
			discretionary: {
				ceiling: plan.discretionary,
				spent: spent("DISCRETIONARY_SPEND"),
			},
		},
		lastClose:
			last?.balance && !last.changed && last.supportUsed !== null && lastDay
				? {
						month: last.month,
						balance: last.balance,
						supportUsed: last.supportUsed,
						discretionaryAbove: lastPlan
							? money(
									max0(
										cents(last.discretionary) - cents(lastPlan.discretionary),
									),
								)
							: null,
						ownIncomeActive:
							regularOn(lastDay) &&
							!regularEndedBetween(sources, `${last.month}-01`, lastDay),
						exact: last.state === "COMPARABLE",
					}
				: null,
		rises: risesOf(behavior),
		recurring: behavior.recurring
			.filter((payment) => payment.rose)
			.map(({ label, amount, before }) => ({
				label,
				month: behavior.target,
				amount,
				before,
			})),
		proposal:
			target === null
				? null
				: proposePlan({
						month: target,
						expectedRevisionNo: allPlans.get(target)?.revisionNo ?? 0,
						removed: allPlans.get(target)?.plan === null,
						incomeEnded: regularEndedBetween(
							sources,
							`${behavior.months.find((m) => m.state === "COMPARABLE")?.month ?? target}-01`,
							// An income that stops later this month is still there.
							target === month ? today : lastDayOfMonth(`${target}-01`),
						),
						latest: latest?.[1].plan
							? {
									month: latest[0],
									mandatoryCeiling: latest[1].plan.mandatory,
									discretionaryCeiling: latest[1].plan.discretionary,
								}
							: null,
						// A plan for other circumstances than those months is a guess.
						months:
							circumstances(today) ===
							circumstances(lastDayOfMonth(`${behavior.target}-01`))
								? behavior.months.flatMap((m) =>
										m.state === "COMPARABLE" &&
										!m.unclassified &&
										m.income !== null
											? [
													{
														mandatory: m.mandatory,
														discretionary: m.discretionary,
														income: m.income,
													},
												]
											: [],
									)
								: [],
					}),
	};
	return { evidence, behavior };
}

const max0 = (value: bigint) => (value > 0n ? value : 0n);

const risesOf = (behavior: Awaited<ReturnType<typeof analyseBehavior>>) =>
	unexplained(
		behavior.subjects.flatMap(({ subject, name, value, comparison }) =>
			comparison?.state === "ROSE"
				? [
						{
							subject,
							name: name ?? "",
							month: behavior.target,
							value,
							usual: comparison.median,
							highest: comparison.highest,
							difference: comparison.difference,
							cause: comparison.cause,
							months: comparison.months,
						},
					]
				: [],
		),
	);

type AnswerRow = typeof answers.$inferSelect;
const chainKey = (item: { kind: string; subject: string; context: string }) =>
	JSON.stringify([item.kind, item.subject, item.context]);

async function latestAnswers(tx: DatabaseTransaction, userId: string) {
	const found = new Map<string, AnswerRow>();
	for (const row of await tx
		.select()
		.from(answers)
		.where(eq(answers.userId, userId))
		.orderBy(desc(answers.revisionNo))) {
		const id = chainKey({
			kind: row.kind,
			subject: row.subjectKey,
			context: row.contextSignature,
		});
		if (!found.has(id)) found.set(id, row);
	}
	return found;
}

export async function listRecommendations(db: Database, userId: string) {
	// One snapshot, so the items cannot contradict each other.
	return inSnapshot(db, async (tx) => {
		const now = getServerNow();
		const { evidence, behavior } = await gather(tx, userId, now);
		const answered = await latestAnswers(tx, userId);
		return {
			items: candidates(evidence).map((item) => {
				const row = answered.get(chainKey(item));
				const hides = (answer: AnswerRow) =>
					isHidden(
						item,
						{
							decision: answer.decision,
							period: answer.period,
							impact:
								(answer.recommendationJson as { impact?: string | null })
									.impact ?? null,
							answeredAt: answer.createdAt,
						},
						now,
					);
				// Fewer gaps than were answered are no new question, unless the
				// owner has said something about them since.
				const gaps = item.subject.split(",");
				const hidden =
					(row !== undefined && hides(row)) ||
					(item.kind === "DATA_MISSING" &&
						[...answered.values()].some((answer) => {
							const seen = answer.subjectKey.split(",");
							return (
								answer.kind === item.kind &&
								answer.contextSignature === item.context &&
								gaps.every((gap) => seen.includes(gap)) &&
								(!row || answer.createdAt > row.createdAt) &&
								hides(answer)
							);
						}));
				return {
					...item,
					revisionNo: row?.revisionNo ?? 0,
					answer: row
						? {
								decision: row.decision,
								answeredAt: row.createdAt.toISOString(),
							}
						: null,
					hidden,
				};
			}),
			behavior,
		};
	});
}

export async function answerRecommendation(
	db: Database,
	userId: string,
	input: {
		kind: unknown;
		subject: unknown;
		period: unknown;
		model: unknown;
		decision: unknown;
		expectedRevisionNo: unknown;
		idempotencyKey: string;
	},
) {
	const { kind, subject, period, model, decision, expectedRevisionNo } = input;
	if (
		[kind, subject, period, model].some(
			(value) => typeof value !== "string" || value.length > 500,
		) ||
		!(DECISIONS as readonly unknown[]).includes(decision) ||
		typeof expectedRevisionNo !== "number" ||
		!Number.isInteger(expectedRevisionNo) ||
		expectedRevisionNo < 0 ||
		!input.idempotencyKey.trim() ||
		input.idempotencyKey.length > 128
	) {
		throw invalid();
	}
	const requestFingerprint = await computeSha256Hex(
		JSON.stringify([
			kind,
			subject,
			period,
			model,
			decision,
			expectedRevisionNo,
		]),
	);
	const attempt = () =>
		db.transaction(
			async (tx) => {
				await tx.execute(
					sql`select pg_advisory_xact_lock(hashtextextended(${`recommendation-answers:${userId}`}, 0))`,
				);
				const [replay] = await tx
					.select()
					.from(answers)
					.where(
						and(
							eq(answers.userId, userId),
							eq(answers.idempotencyKey, input.idempotencyKey),
						),
					);
				if (replay) {
					if (replay.requestFingerprint !== requestFingerprint) {
						throw conflict("RECOMMENDATION_IDEMPOTENCY_CONFLICT");
					}
					return { revisionNo: replay.revisionNo, idempotentReplay: true };
				}
				// Amounts move each day; the owner answers the question, not the cent.
				const { evidence } = await gather(tx, userId, getServerNow());
				const item: Recommendation | undefined = candidates(evidence).find(
					(i) =>
						i.kind === kind &&
						i.subject === subject &&
						i.period === period &&
						i.model === model,
				);
				if (!item) throw conflict("RECOMMENDATION_CHANGED");
				const last = (await latestAnswers(tx, userId)).get(chainKey(item));
				if ((last?.revisionNo ?? 0) !== expectedRevisionNo) {
					throw conflict("RECOMMENDATION_REVISION_CONFLICT");
				}
				await tx.insert(answers).values({
					userId,
					kind: item.kind,
					subjectKey: item.subject,
					contextSignature: item.context,
					period: item.period,
					revisionNo: expectedRevisionNo + 1,
					decision: decision as string,
					recommendationJson: item,
					recommendationFingerprint: await computeSha256Hex(
						canonicalJsonStringify(item),
					),
					modelVersion: item.model,
					idempotencyKey: input.idempotencyKey,
					requestFingerprint,
				});
				return { revisionNo: expectedRevisionNo + 1, idempotentReplay: false };
				// One snapshot, so the sealed evidence is of one moment.
			},
			{ isolationLevel: "repeatable read" },
		);
	try {
		return await attempt();
	} catch (error) {
		// It waited for another answer, which its snapshot does not have.
		if (!lostRace(error)) throw error;
		return attempt();
	}
}
