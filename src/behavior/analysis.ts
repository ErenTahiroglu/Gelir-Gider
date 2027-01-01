/**
 * What changed in the owner's spending. The last month that ended is compared
 * with the months before it, and only with months that the owner confirmed in
 * the V3 close, that did not change since, and that belong to the same
 * circumstances. A month that is not known is shown as such, never as zero.
 */
import { and, desc, eq, gte } from "drizzle-orm";
import { canonicalJsonStringify } from "../budget/checkpoint-canonical-v2";
import { receiptsReader } from "../cash-flow/support-ceiling";
import type { DatabaseTransaction } from "../db/client";
import { budgetV3MonthCloses as closes } from "../db/schema/budget-v3";
import {
	spendingCategories,
	spendingCategoryAssignments,
} from "../db/schema/spending-categories";
import { contextReader } from "../financial-context/service";
import { computeSha256Hex } from "../imports/fingerprint";
import { getIstanbulCalendarDate } from "../income/calendar";
import type { composeMonthClose } from "../month-close-v3/service";
import {
	cents,
	endOf,
	lastDayOfMonth,
	money,
	startOf,
} from "../month-report/figures";
import {
	type ConsumptionLine,
	consumptionBetween,
} from "../spending/consumption";
import {
	BEHAVIOR_MODEL,
	compareMonth,
	MAX_MONTHS,
	MIN_MONTHS,
	median,
	recurringPayments,
} from "./compare";

type Close = Awaited<ReturnType<typeof composeMonthClose>>;

export type MonthState =
	| "COMPARABLE"
	| "NOT_CONFIRMED"
	| "CHANGED_SINCE_CLOSE"
	| "HAS_OPEN_QUESTIONS"
	| "MIXED_CONTEXT"
	| "DIFFERENT_CONTEXT";

/** Circumstances that make a month another life. */
const CIRCUMSTANCES = new Set([
	"EDUCATION",
	"EMPLOYMENT",
	"HOUSING",
	"LOCATION",
	"CURRENCY",
]);
/** The same shop this many times in a month is worth a line. */
const OFTEN = 4;
const MAX_OFTEN = 5;
/** A smaller part of a usual month is not worth the owner's attention. */
const MIN_PART_PERCENT = 2n;
const RECURRING_MONTHS = 4;

export const previousMonth = (month: string) =>
	getIstanbulCalendarDate(new Date(startOf(`${month}-01`).getTime() - 1)).slice(
		0,
		7,
	);

/** The circumstances of a day or of a window as one text; a corrected note is not a change. */
export async function circumstancesReader(
	tx: DatabaseTransaction,
	userId: string,
) {
	const held = await contextReader(tx, userId);
	return (from: string, to = from) =>
		held(from, to)
			.filter((fact) => CIRCUMSTANCES.has(fact.dimension))
			.map((fact) => `${fact.contextId}${fact.currencyCode ?? ""}`)
			.sort()
			.join("|");
}

const sumOf = (lines: ConsumptionLine[]) =>
	lines.reduce((total, line) => total + line.cents, 0n);

/** The amounts of a month by budget category, as the close stores them. */
const totals = (lines: ConsumptionLine[]) => {
	const byCategory: Record<string, bigint> = {};
	for (const line of lines) {
		byCategory[line.category] = (byCategory[line.category] ?? 0n) + line.cents;
	}
	return canonicalJsonStringify(
		Object.fromEntries(
			Object.entries(byCategory)
				.filter(([, value]) => value !== 0n)
				.map(([category, value]) => [category, money(value)]),
		),
	);
};
const sealedTotals = (close: Close) =>
	canonicalJsonStringify(
		Object.fromEntries(
			close.categories
				.filter((c) => cents(c.total) !== 0n)
				.map((c) => [c.category, c.total]),
		),
	);

const same = (sealed: string, live: bigint) => cents(sealed) === live;

async function latestCloses(
	tx: DatabaseTransaction,
	userId: string,
	from: string,
) {
	const found = new Map<string, typeof closes.$inferSelect>();
	for (const row of await tx
		.select()
		.from(closes)
		.where(and(eq(closes.userId, userId), gte(closes.periodMonth, from)))
		.orderBy(desc(closes.revisionNo))) {
		const month = row.periodMonth.slice(0, 7);
		if (!found.has(month)) found.set(month, row);
	}
	return found;
}

export async function analyseBehavior(
	tx: DatabaseTransaction,
	userId: string,
	now: Date,
) {
	const target = previousMonth(getIstanbulCalendarDate(now).slice(0, 7));
	const names = [target];
	while (names.length <= MAX_MONTHS) {
		names.unshift(previousMonth(names[0] as string));
	}
	const first = `${names[0]}-01`;
	const lines = await consumptionBetween(
		tx,
		userId,
		startOf(first),
		endOf(lastDayOfMonth(`${target}-01`)),
	);
	const sealed = await latestCloses(tx, userId, first);
	const circumstances = await circumstancesReader(tx, userId);
	const here = circumstances(lastDayOfMonth(`${target}-01`));

	const months: Array<{
		month: string;
		state: MonthState;
		lines: ConsumptionLine[];
		close: Close | undefined;
		unclassified: boolean;
		changed: boolean;
	}> = [];
	const received = await receiptsReader(tx, userId);
	for (const month of names) {
		const own = lines.filter((l) => l.occurredOn.startsWith(month));
		const row = sealed.get(month);
		const close = row?.closeJson as Close | undefined;
		const first = `${month}-01`;
		const last = lastDayOfMonth(first);
		const end = circumstances(last);
		const mixed =
			circumstances(first) !== end || circumstances(first, last) !== end;
		const intact =
			row !== undefined &&
			(await computeSha256Hex(canonicalJsonStringify(row.closeJson))) ===
				row.closeFingerprint;
		const receipts = received(month);
		const family = sumOf(own.filter((l) => l.source === "FAMILY"));
		// Income and support change the balance of a month as spending does.
		const changed =
			close !== undefined &&
			intact &&
			(totals(own) !== sealedTotals(close) ||
				!same(close.independentBalance.parts.income, receipts.independent) ||
				!same(close.familySupport.used, receipts.support + family));
		const state = mixed
			? ("MIXED_CONTEXT" as const)
			: end !== here
				? ("DIFFERENT_CONTEXT" as const)
				: !row ||
						!close ||
						!intact ||
						!row.recordsConfirmed ||
						!row.familyRecordsConfirmed
					? ("NOT_CONFIRMED" as const)
					: changed
						? ("CHANGED_SINCE_CLOSE" as const)
						: close.independentBalance.reasons.some(
									(reason) => reason !== "UNCLASSIFIED_SPENDING",
								)
							? ("HAS_OPEN_QUESTIONS" as const)
							: ("COMPARABLE" as const);
		months.push({
			month,
			state,
			lines: own,
			close: intact ? close : undefined,
			unclassified: own.some((l) => l.category === "UNCLASSIFIED"),
			changed,
		});
	}

	const last = months.at(-1) as (typeof months)[number];
	const known = months.filter((m) => m.state === "COMPARABLE");
	const earlier =
		last.state === "COMPARABLE" ? known.filter((m) => m !== last) : [];
	const usualTotal = median(earlier.map((m) => sumOf(m.lines)));

	const assigned = new Map(
		(
			await tx
				.select({
					subjectId: spendingCategoryAssignments.subjectId,
					categoryId: spendingCategoryAssignments.categoryId,
				})
				.from(spendingCategoryAssignments)
				.where(eq(spendingCategoryAssignments.userId, userId))
		).map((row) => [row.subjectId, row.categoryId]),
	);
	const categoryOf = (line: ConsumptionLine) =>
		line.spendingCategoryId ?? assigned.get(line.subjectId) ?? null;
	/** Too much without a category to say what one category was. */
	const unlabelled = (month: (typeof months)[number]) =>
		sumOf(
			month.lines.filter(
				// A debt has no field for it.
				(l) => l.source !== "DEBT" && categoryOf(l) === null,
			),
		) *
			100n >
		sumOf(month.lines) * MIN_PART_PERCENT;
	const categoryNames = new Map(
		(
			await tx
				.select({ id: spendingCategories.id, name: spendingCategories.name })
				.from(spendingCategories)
				.where(eq(spendingCategories.userId, userId))
		).map((row) => [row.id, row.name]),
	);

	const subjectOf = (
		subject: string,
		name: string | null,
		belongs: (line: ConsumptionLine) => boolean,
		/** Months in which some spending may belong here without saying so. */
		unknown: (month: (typeof months)[number]) => boolean,
	) => {
		const of = (month: (typeof months)[number]) => {
			const own = month.lines.filter(belongs);
			return {
				cents: sumOf(own),
				// A refund is not one more purchase.
				count: own.filter((l) => l.source !== "REFUND").length,
			};
		};
		const value = of(last);
		const usable = earlier.filter((m) => !unknown(m));
		const values = usable.map(of);
		const found = compareMonth(value, values);
		const comparison = unknown(last)
			? { state: "UNCLASSIFIED" as const }
			: found.state === "NOT_ENOUGH_MONTHS"
				? found
				: {
						...found,
						// Seen in few months, or a small part of the month: no change.
						state:
							found.median > 0n &&
							values.filter((v) => v.count > 0).length >= MIN_MONTHS &&
							(found.difference < 0n ? -found.difference : found.difference) *
								100n >=
								usualTotal * MIN_PART_PERCENT
								? found.state
								: ("USUAL" as const),
						median: money(found.median),
						lowest: money(found.lowest),
						highest: money(found.highest),
						difference: money(found.difference),
					};
		return {
			subject,
			name,
			value: money(value.cents),
			count: value.count,
			comparison: last.state === "COMPARABLE" ? comparison : null,
		};
	};
	const seen = new Set(
		lines
			.filter((l) => l.occurredOn.startsWith(target))
			.map(categoryOf)
			.filter((id) => id !== null),
	);
	const subjects = [
		subjectOf(
			"TOTAL",
			null,
			() => true,
			() => false,
		),
		...["MANDATORY_EXPENSE", "DISCRETIONARY_SPEND"].map((category) =>
			subjectOf(
				category,
				null,
				(l) => l.category === category,
				(m) => m.unclassified,
			),
		),
		...[...seen]
			.map((id) =>
				subjectOf(
					id,
					categoryNames.get(id) ?? "",
					(l) => categoryOf(l) === id,
					unlabelled,
				),
			)
			.sort((a, b) => (cents(a.value) < cents(b.value) ? 1 : -1)),
	];

	const labels = new Map<
		string,
		{ label: string; count: number; total: bigint }
	>();
	for (const line of last.lines) {
		const label = line.label?.trim();
		if (!label) continue;
		const id = label.toLocaleLowerCase("tr-TR");
		const entry = labels.get(id) ?? { label, count: 0, total: 0n };
		entry.count++;
		entry.total += line.cents;
		labels.set(id, entry);
	}
	return {
		model: BEHAVIOR_MODEL,
		target,
		/** Confirmed months that can be compared, of the number that is needed. */
		comparable: known.length,
		needed: MIN_MONTHS + 1,
		months: months.map(({ month, state, lines: own, close, changed }) => ({
			month,
			state,
			/** Different from its close now; its sealed figures are old. */
			changed,
			total: money(sumOf(own)),
			mandatory: money(
				sumOf(own.filter((l) => l.category === "MANDATORY_EXPENSE")),
			),
			discretionary: money(
				sumOf(own.filter((l) => l.category === "DISCRETIONARY_SPEND")),
			),
			unclassified: own.some((l) => l.category === "UNCLASSIFIED"),
			// Only a close says these for a whole month.
			income: close?.independentBalance.parts.income ?? null,
			supportUsed: close?.familySupport?.used ?? null,
			balance: close?.independentBalance.value ?? null,
			closed: close !== undefined,
		})),
		subjects,
		often: [...labels.values()]
			.filter((entry) => entry.count >= OFTEN)
			.sort((a, b) => b.count - a.count)
			.slice(0, MAX_OFTEN)
			.map(({ label, count, total }) => ({
				label,
				count,
				total: money(total),
			})),
		recurring: recurringPayments(
			months.slice(-RECURRING_MONTHS).map((m) =>
				m.lines
					// What the family paid is not a payment of the owner.
					.filter((l) => l.source !== "FAMILY")
					.map((l) => ({ label: l.label, cents: l.grossCents })),
			),
		).map(({ label, cents: amount, before, rose }) => ({
			label,
			amount: money(amount),
			before: money(before),
			rose,
		})),
		reasons: ["INFLATION_NOT_ADJUSTED"],
	};
}
export type BehaviorAnalysis = Awaited<ReturnType<typeof analyseBehavior>>;
