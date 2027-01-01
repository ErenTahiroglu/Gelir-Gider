/**
 * A plan the owner could write for a month. It is only data: the owner writes
 * a plan through the plan route. The last plan stays the default; the records
 * can offer less, never more, so overspending does not become the target.
 */
import { MIN_MONTHS, median } from "../behavior/compare";
import { getIstanbulCalendarDate } from "../income/calendar";
import { formatSignedCentsToMoney as money } from "../ledger/money";
import { cents } from "../month-report/figures";

interface Limits {
	mandatoryCeiling: string;
	discretionaryCeiling: string;
}

export interface ProposalInput {
	month: string;
	expectedRevisionNo: number;
	/** The owner took the plan of this month away. */
	removed: boolean;
	/** A regular income of the compared months is not there any more. */
	incomeEnded: boolean;
	latest: (Limits & { month: string }) | null;
	/** Comparable months of the same context. */
	months: Array<{ mandatory: string; discretionary: string; income: string }>;
}

const spread = (values: string[]) => {
	const list = values.map(cents).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	return {
		median: money(median(list)),
		lowest: money(list[0] ?? 0n),
		highest: money(list.at(-1) ?? 0n),
	};
};
const min = (a: bigint, b: bigint) => (a < b ? a : b);
/** A month can have more refunds than spending; a limit is never below zero. */
const limit = (value: bigint) => money(value > 0n ? value : 0n);

export function proposePlan(input: ProposalInput) {
	const { latest, months } = input;
	const enough = months.length >= MIN_MONTHS;
	if (input.removed || (!latest && !enough)) return null;
	const usual = enough
		? {
				months: months.length,
				mandatory: spread(months.map((m) => m.mandatory)),
				discretionary: spread(months.map((m) => m.discretionary)),
				income: spread(months.map((m) => m.income)),
			}
		: null;
	const options: Array<Limits & { id: "FIRST" | "SAME" | "LOWER" }> = [];
	const reasons: string[] = [];
	let gap: string | null = null;
	if (latest) {
		const { mandatoryCeiling, discretionaryCeiling } = latest;
		options.push({ id: "SAME", mandatoryCeiling, discretionaryCeiling });
		if (usual) {
			const lower = {
				mandatoryCeiling: limit(
					min(cents(usual.mandatory.median), cents(mandatoryCeiling)),
				),
				discretionaryCeiling: limit(
					min(cents(usual.discretionary.median), cents(discretionaryCeiling)),
				),
			};
			if (
				lower.mandatoryCeiling !== mandatoryCeiling ||
				lower.discretionaryCeiling !== discretionaryCeiling
			) {
				options.push({ id: "LOWER", ...lower });
			}
			const above = months.filter(
				(m) => cents(m.mandatory) > cents(mandatoryCeiling),
			);
			if (above.length * 2 > months.length) {
				reasons.push("MANDATORY_USUALLY_ABOVE_LIMIT");
			}
		}
	} else if (usual && input.incomeEnded) {
		reasons.push("OWN_INCOME_ENDED");
	} else if (usual) {
		const free = cents(usual.income.median) - cents(usual.mandatory.median);
		const discretionary = min(cents(usual.discretionary.median), free);
		if (discretionary < cents(usual.discretionary.lowest)) {
			// A number below every month is not a plan the owner can keep.
			reasons.push("OWN_INCOME_DOES_NOT_COVER");
			gap = money(cents(usual.discretionary.median) - free);
		} else {
			options.push({
				id: "FIRST",
				mandatoryCeiling: limit(cents(usual.mandatory.median)),
				discretionaryCeiling: limit(discretionary),
			});
		}
	}
	return {
		month: input.month,
		expectedRevisionNo: input.expectedRevisionNo,
		latestMonth: latest?.month ?? null,
		options,
		usual,
		gap,
		reasons,
	};
}
export type Proposal = NonNullable<ReturnType<typeof proposePlan>>;

/**
 * Whether a regular income stopped in this time. One with a planned last day at
 * the end of it has not; an archived one gives nothing more from that day.
 */
export const regularEndedBetween = (
	sources: Array<{
		nature: string;
		activeUntil: string | null;
		archivedAt: Date | null;
	}>,
	from: string,
	to: string,
) =>
	sources.some(({ nature, activeUntil, archivedAt }) => {
		if (nature !== "REGULAR") return false;
		const archivedOn = archivedAt && getIstanbulCalendarDate(archivedAt);
		if (activeUntil && (!archivedOn || activeUntil < archivedOn)) {
			return activeUntil >= from && activeUntil < to;
		}
		return archivedOn !== null && archivedOn >= from && archivedOn <= to;
	});
