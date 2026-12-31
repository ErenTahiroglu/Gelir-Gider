/**
 * Compares a month with the earlier ones. The rule fits in one sentence: a
 * rise is higher than the highest earlier month, by more than a fifth of the
 * usual one. On synthetic series it raised fewer false alarms than a rule on
 * the median absolute deviation, which few months cannot support.
 */
export const BEHAVIOR_MODEL = "behavior-1";
/** Fewer earlier months than this say nothing; the test simulates it. */
export const MIN_MONTHS = 3;
export const MAX_MONTHS = 6;
/** A payment that repeats has one amount; it may rise, not jump around. */
const SAME_AMOUNT_PERCENT = 5n;

export interface MonthValue {
	cents: bigint;
	count: number;
}

const sorted = (values: bigint[]) =>
	[...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

export function median(values: bigint[]): bigint {
	const list = sorted(values);
	const middle = list.length >> 1;
	const upper = list[middle] ?? 0n;
	return list.length % 2 ? upper : ((list[middle - 1] ?? 0n) + upper) / 2n;
}

export function compareMonth(target: MonthValue, earlier: MonthValue[]) {
	if (earlier.length < MIN_MONTHS) {
		return { state: "NOT_ENOUGH_MONTHS" as const, months: earlier.length };
	}
	const list = sorted(earlier.map((m) => m.cents));
	const usual = median(list);
	const lowest = list[0] ?? 0n;
	const highest = list.at(-1) ?? 0n;
	const rose = (target.cents - highest) * 5n > usual;
	const fell = (lowest - target.cents) * 5n > usual;
	const count = Number(median(earlier.map((m) => BigInt(m.count))));
	return {
		state: rose
			? ("ROSE" as const)
			: fell
				? ("FELL" as const)
				: ("USUAL" as const),
		months: earlier.length,
		median: usual,
		lowest,
		highest,
		difference: target.cents - usual,
		cause: rose ? causeOf(target, usual, count) : null,
	};
}

/**
 * What more than half of a rise is: more purchases of the usual average, or
 * the rest, which is higher amounts. Null when neither is.
 */
function causeOf(target: MonthValue, usual: bigint, count: number) {
	if (count === 0) return null;
	const more = BigInt(target.count - count) * usual;
	const difference = (target.cents - usual) * BigInt(count);
	return more * 2n > difference
		? ("MORE_PURCHASES" as const)
		: more * 2n < difference
			? ("HIGHER_AMOUNTS" as const)
			: null;
}

/**
 * Payments with one record in each of the given months, oldest first, whose
 * amount was the same before the last one. It says that a payment repeats,
 * not what it is for or whether it is used.
 */
export function recurringPayments(
	months: Array<Array<{ label: string | null; cents: bigint }>>,
) {
	const byMonth = months.map((lines) => {
		const found = new Map<string, { label: string; amounts: bigint[] }>();
		for (const { label, cents } of lines) {
			const name = label?.trim();
			if (!name) continue;
			const key = name.toLocaleLowerCase("tr-TR");
			const entry = found.get(key) ?? { label: name, amounts: [] };
			entry.amounts.push(cents);
			found.set(key, entry);
		}
		return found;
	});
	const last = byMonth.at(-1);
	if (!last || months.length < 2) return [];
	return [...last].flatMap(([key, { label }]) => {
		const amounts = byMonth.map((month) => month.get(key)?.amounts ?? []);
		if (amounts.some((list) => list.length !== 1)) return [];
		const [cents, before, ...older] = amounts.flat().reverse() as [
			bigint,
			bigint,
			...bigint[],
		];
		const steady = older.every((amount) => {
			const gap = amount > before ? amount - before : before - amount;
			return gap * 100n <= before * SAME_AMOUNT_PERCENT;
		});
		return steady && cents * 2n > before && cents < before * 2n
			? [
					{
						label,
						cents,
						before,
						// Back to an earlier amount is not a rise.
						rose: [before, ...older].every((amount) => cents > amount),
					},
				]
			: [];
	});
}
