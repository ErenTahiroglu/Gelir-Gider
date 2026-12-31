/**
 * What the records say about a month up to a day: the plan, consumption by
 * category, own income, support and family coverage, each with the reasons
 * that qualify it. The period reports and the V3 Month Close both read it.
 */
import { and, asc, eq } from "drizzle-orm";
import { listSupportReceiptClassifications } from "../budget/support-classification-v2";
import { supportMonth } from "../cash-flow/support-ceiling";
import type { Database, DatabaseTransaction } from "../db/client";
import { budgetV3PlanRevisions as plans } from "../db/schema/budget-v3";
import { familyFundedConsumptionRevisions } from "../db/schema/family-consumption";
import { incomeSources } from "../db/schema/income";
import { familyMoneyOf, heldOf } from "../family-consumption/family-money-read";
import {
	contextBetween,
	supportCeilingFactAsOf,
} from "../financial-context/service";
import { getIstanbulCalendarDate } from "../income/calendar";
import { listIncomeReceipts } from "../income/receipts";
import {
	formatSignedCentsToMoney,
	parseAggregateMoneyString,
} from "../ledger/money";
import { currentRevisions, recordedBefore } from "../lib/current-revisions";
import {
	type ConsumptionLine,
	consumptionBetween,
} from "../spending/consumption";

const DAY_MS = 86_400_000;
/** Istanbul is UTC+3 all year. */
export const startOf = (day: string) => new Date(`${day}T00:00:00+03:00`);
export const endOf = (day: string) => new Date(startOf(day).getTime() + DAY_MS);
export const nextDay = (day: string) => getIstanbulCalendarDate(endOf(day));
export const lastDayOfMonth = (firstDay: string) => {
	const [year, month] = firstDay.split("-").map(Number) as [number, number];
	return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
};
export const cents = (value: string) => parseAggregateMoneyString(value).cents;
export const money = formatSignedCentsToMoney;

/** The two budget categories always show, others only when something is in. */
function categoriesOf(
	lines: ConsumptionLine[],
	ceilings: Record<string, string | undefined>,
) {
	const names = [
		"MANDATORY_EXPENSE",
		"DISCRETIONARY_SPEND",
		...new Set(lines.map((l) => l.category)),
	];
	return [...new Set(names)].map((category) => {
		const of = (family: boolean) =>
			lines
				.filter(
					(l) => l.category === category && (l.source === "FAMILY") === family,
				)
				.reduce((total, l) => total + l.cents, 0n);
		const own = of(false);
		const family = of(true);
		const ceiling = ceilings[category] ?? null;
		return {
			category,
			own: money(own),
			family: money(family),
			total: money(own + family),
			ceiling,
			remaining: ceiling === null ? null : money(cents(ceiling) - own - family),
		};
	});
}

export async function planOf(
	tx: DatabaseTransaction,
	userId: string,
	month: string,
	until: Date,
) {
	const history = (
		await tx
			.select()
			.from(plans)
			.where(
				and(eq(plans.userId, userId), eq(plans.periodMonth, `${month}-01`)),
			)
			.orderBy(asc(plans.revisionNo))
	).filter((row) => row.createdAt < until);
	const first = history[0];
	const last = history.at(-1);
	const reasons: string[] = [];
	if (!first || !last) return { plan: null, reasons: ["NO_PLAN"] };
	if (last.operation === "VOID") {
		return { plan: null, reasons: ["PLAN_REMOVED"] };
	}
	const raised =
		cents(last.mandatoryCeiling) > cents(first.mandatoryCeiling) ||
		cents(last.discretionaryCeiling) > cents(first.discretionaryCeiling);
	if (raised) reasons.push("PLAN_RAISED_IN_MONTH");
	return {
		plan: {
			revisionId: last.id,
			mandatoryCeiling: last.mandatoryCeiling,
			discretionaryCeiling: last.discretionaryCeiling,
			firstRevisionId: first.id,
			firstMandatoryCeiling: first.mandatoryCeiling,
			firstDiscretionaryCeiling: first.discretionaryCeiling,
		},
		reasons,
	};
}

export const lineReasons = (lines: ConsumptionLine[]) => [
	...(lines.some((l) => l.category === "UNCLASSIFIED")
		? ["UNCLASSIFIED_SPENDING"]
		: []),
	...(lines.some((l) => l.splitUnresolved) ? ["SPLIT_UNRESOLVED"] : []),
];

/**
 * What the family records can say about a window. Days before the first record
 * are unknown, not zero; after it, the records still do not prove that every
 * purchase is there. Purchases for other people stand apart (DEC-3P).
 */
async function familyRecords(
	tx: DatabaseTransaction,
	userId: string,
	from: string,
	through: string,
	knownUntil: Date,
) {
	const records = currentRevisions(
		recordedBefore(
			await tx
				.select()
				.from(familyFundedConsumptionRevisions)
				.where(eq(familyFundedConsumptionRevisions.userId, userId)),
			knownUntil,
		),
		(row) => row.consumptionId,
	);
	const first = records
		.filter((row) => row.beneficiary === "SELF")
		.map((row) => row.purchaseDate)
		.sort()[0];
	const state =
		!first || first > through
			? ("NONE" as const)
			: first > from
				? ("PARTIAL" as const)
				: ("UNCONFIRMED" as const);
	const paid = records
		.filter(
			(row) =>
				row.beneficiary === "OTHER" &&
				row.purchaseDate.startsWith(through.slice(0, 7)) &&
				row.purchaseDate <= through,
		)
		.reduce((total, row) => total + cents(row.amount), 0n);
	const held = heldOf(
		(await familyMoneyOf(tx, userId, knownUntil)).filter(
			(row) => row.occurredOn <= through,
		),
	);
	return {
		coverage: { state },
		firstRecordedDay: first ?? null,
		reasons: [
			...(state === "UNCONFIRMED" ? [] : ["FAMILY_RECORDS_START_LATER"]),
			...(state === "NONE" ? [] : ["FAMILY_RECORDS_NOT_CONFIRMED"]),
		],
		forOthers:
			paid || held ? { paid: money(paid), held: money(held) } : undefined,
	};
}

export async function figures(
	tx: DatabaseTransaction,
	userId: string,
	lastDay: string,
	knownUntil: Date,
	/** The first day any figure of the report counts. */
	since?: string,
) {
	const month = lastDay.slice(0, 7);
	const from = startOf(`${month}-01`);
	const until = endOf(lastDay);
	const reasons = new Set(["RECORDS_MAY_BE_INCOMPLETE"]);

	const lines = await consumptionBetween(tx, userId, from, until, knownUntil);
	for (const reason of lineReasons(lines)) reasons.add(reason);

	const { plan, reasons: planReasons } = await planOf(tx, userId, month, until);
	for (const reason of planReasons) reasons.add(reason);

	const firstDay = `${month}-01`;
	const start = since && since < firstDay ? since : firstDay;
	const family = await familyRecords(
		tx,
		userId,
		start,
		lastDay,
		knownUntil,
	);
	for (const reason of family.reasons) reasons.add(reason);

	const independent = new Set(
		(
			await tx
				.select({ id: incomeSources.id, nature: incomeSources.nature })
				.from(incomeSources)
				.where(eq(incomeSources.userId, userId))
		)
			.filter((s) => s.nature === "REGULAR" || s.nature === "EXTRA")
			.map((s) => s.id),
	);
	const inWindow = (
		await listIncomeReceipts({
			db: tx as unknown as Database,
			userId,
			knownUntil,
		})
	).filter(
		(r) =>
			r.status === "ACTIVE" && r.receivedAt >= from && r.receivedAt < until,
	);
	const income = inWindow
		.filter((r) => independent.has(r.sourceId))
		.reduce((total, r) => total + cents(r.amount), 0n);

	const support = await supportMonth(
		tx,
		userId,
		month,
		lastDay,
		lastDay,
		knownUntil,
	);
	const roles = (
		await listSupportReceiptClassifications({
			db: tx as unknown as Database,
			userId,
			knownUntil,
		})
	).filter((role) =>
		inWindow.some((r) => r.incomeReceiptId === role.incomeReceiptId),
	);
	for (const reason of support.reasons) reasons.add(reason);
	const ceilingFact = await supportCeilingFactAsOf(
		tx as unknown as Database,
		userId,
		lastDay,
		knownUntil,
	);

	// No figure is converted: other currencies are not in the books.
	const currencies = (
		await contextBetween(tx, userId, start, lastDay, knownUntil)
	).filter((fact) => fact.currencyCode && fact.currencyCode !== "TRY");
	const currency = currencies.length > 0 ? ["CONTEXT_CURRENCY_NOT_TRY"] : [];
	for (const reason of currency) reasons.add(reason);

	return {
		lines,
		reasons,
		/** The same reasons apart, for a figure that needs only some of them. */
		causes: {
			lines: lineReasons(lines),
			plan: planReasons,
			family: family.reasons,
			currency,
		},
		body: {
			knownUntil: knownUntil.toISOString(),
			familyCoverage: family.coverage,
			...(family.forOthers && { familyForOthers: family.forOthers }),
			window: { from: `${month}-01`, through: lastDay },
			plan,
			categories: categoriesOf(lines, {
				MANDATORY_EXPENSE: plan?.mandatoryCeiling,
				DISCRETIONARY_SPEND: plan?.discretionaryCeiling,
			}),
			independentIncome: money(income),
			// Already contains what the family paid: not to be added to it.
			familySupport: {
				used: money(support.used),
				ceiling: support.ceiling === null ? null : money(support.ceiling),
			},
		},
		inputs: {
			planRevisionId: plan?.revisionId ?? null,
			incomeRevisionIds: inWindow.map((r) => r.canonicalRevisionId).sort(),
			supportRoleRevisionIds: roles.map((r) => r.revisionId).sort(),
			supportCeilingFactId: ceilingFact?.id ?? null,
			firstFamilyDay: family.firstRecordedDay,
			contextRevisionIds: currencies.map((fact) => fact.id).sort(),
		},
	};
}
