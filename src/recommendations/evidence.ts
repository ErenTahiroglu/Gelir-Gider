/** Small rules that turn records into evidence. */
import { parseSignedAggregateMoneyString } from "../ledger/money";

/** The months after the month of `from`, up to the month of `to`. */
export function monthsUntil(from: string, to: string): string[] {
	const [year = 0, month = 0] = from.split("-").map(Number);
	const found: string[] = [];
	for (let i = 0; ; i++) {
		const name = new Date(Date.UTC(year, month + i, 1))
			.toISOString()
			.slice(0, 7);
		if (name > to.slice(0, 7)) return found;
		found.push(name);
	}
}

/**
 * The rises worth showing: a budget category, or the total, only when what is
 * inside it does not explain at least half of its rise.
 */
export function unexplained<
	T extends { subject: string; name: string; difference: string },
>(rises: T[]): T[] {
	const sum = (of: T[]) =>
		of.reduce(
			(total, rise) =>
				total + parseSignedAggregateMoneyString(rise.difference).cents,
			0n,
		);
	const inside = (narrow: T[]) => (wide: T) => sum(narrow) * 2n < sum([wide]);
	const named = rises.filter((rise) => rise.name !== "");
	const budgets = rises.filter(
		(rise) => rise.name === "" && rise.subject !== "TOTAL",
	);
	const total = rises.filter((rise) => rise.subject === "TOTAL");
	const larger = sum(budgets) > sum(named) ? budgets : named;
	return [
		...total.filter(inside(larger)),
		...budgets.filter(inside(named)),
		...named,
	];
}
