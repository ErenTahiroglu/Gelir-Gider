import { describe, expect, it } from "vitest";
import {
	compareMonth,
	MIN_MONTHS,
	median,
	recurringPayments,
} from "../src/behavior/compare";

const of = (tl: number, count = 10) => ({
	cents: BigInt(Math.round(tl * 100)),
	count,
});

describe("comparison of a month with earlier months", () => {
	it("says nothing with too few months", () => {
		expect(compareMonth(of(900), [of(100), of(100)])).toEqual({
			state: "NOT_ENOUGH_MONTHS",
			months: 2,
		});
	});

	it("takes the middle month as the usual one", () => {
		expect(median([3n, 1n, 2n])).toBe(2n);
		expect(median([1n, 2n, 4n, 9n])).toBe(3n);
	});

	it("a rise is above the highest month by a clear part of the median", () => {
		const earlier = [of(1000), of(1200), of(1100)];
		// 1200 + 20 % of 1100 = 1420
		expect(compareMonth(of(1420), earlier).state).toBe("USUAL");
		expect(compareMonth(of(1420.01), earlier)).toMatchObject({
			state: "ROSE",
			median: 110000n,
			lowest: 100000n,
			highest: 120000n,
			difference: 32001n,
		});
	});

	it("a fall is below the lowest month by the same part", () => {
		const earlier = [of(1000), of(1200), of(1100)];
		expect(compareMonth(of(780), earlier).state).toBe("USUAL");
		expect(compareMonth(of(779.99), earlier).state).toBe("FELL");
	});

	it("one very high earlier month does not become the usual one", () => {
		const earlier = [of(100), of(5000), of(100), of(110)];
		expect(compareMonth(of(300), earlier)).toMatchObject({
			state: "USUAL",
			median: 10500n,
		});
	});

	it("tells more purchases from higher amounts", () => {
		const earlier = [of(1000, 10), of(1000, 10), of(1000, 10)];
		expect(compareMonth(of(2000, 20), earlier)).toMatchObject({
			cause: "MORE_PURCHASES",
		});
		expect(compareMonth(of(2000, 10), earlier)).toMatchObject({
			cause: "HIGHER_AMOUNTS",
		});
		expect(compareMonth(of(1000, 10), earlier)).toMatchObject({ cause: null });
	});

	it("names a cause only when it is most of the difference", () => {
		const usual = [of(200, 4), of(200, 4), of(200, 4)];
		// Each purchase is the same amount.
		expect(compareMonth(of(250, 5), usual)).toMatchObject({
			state: "ROSE",
			cause: "MORE_PURCHASES",
		});
		// Five small purchases and a large one.
		expect(compareMonth(of(1050, 6), usual)).toMatchObject({
			cause: "HIGHER_AMOUNTS",
		});
		// Half and half: one more purchase, and 50 more in the others.
		expect(compareMonth(of(300, 5), usual)).toMatchObject({
			state: "ROSE",
			cause: null,
		});
	});

	it("raises few false alarms on ordinary variation (simulation)", () => {
		// A fixed sequence, so the result is the same in each run.
		let seed = 42;
		const random = () => {
			seed = (seed + 0x6d2b79f5) | 0;
			let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
		const month = (scale: number) =>
			of(
				scale *
					Math.exp(
						0.15 *
							Math.sqrt(-2 * Math.log(1 - random())) *
							Math.cos(2 * Math.PI * random()),
					),
			);
		const rises = (scale: number) => {
			let found = 0;
			for (let i = 0; i < 4000; i++) {
				const earlier = Array.from({ length: MIN_MONTHS }, () => month(1000));
				if (compareMonth(month(scale), earlier).state === "ROSE") found++;
			}
			return found / 4000;
		};
		expect(rises(1000)).toBeLessThan(0.08);
		expect(rises(1500)).toBeGreaterThan(0.65);
	});
});

describe("recurring payments", () => {
	const line = (label: string | null, tl: number) => ({
		label,
		cents: BigInt(Math.round(tl * 100)),
	});

	it("needs the same label in every month with nearly the same amount", () => {
		expect(
			recurringPayments([
				[line("Müzik", 60), line("Market", 100)],
				[line("MÜZİK ", 60), line("Market", 900)],
				[line("müzik", 62), line("Market", 100), line(null, 60)],
			]),
		).toEqual([{ label: "müzik", cents: 6200n, before: 6000n, rose: true }]);
	});

	it("an amount that only came back is not a rise", () => {
		expect(
			recurringPayments([100, 100, 96, 100].map((tl) => [line("a", tl)])),
		).toEqual([{ label: "a", cents: 10000n, before: 9600n, rose: false }]);
	});

	it("a price that did not change is not a rise", () => {
		expect(
			recurringPayments([[line("a", 60)], [line("a", 60)], [line("a", 60)]]),
		).toEqual([{ label: "a", cents: 6000n, before: 6000n, rose: false }]);
	});

	it("a shop used many times in a month is not a recurring payment", () => {
		const often = [line("Kafe", 50), line("Kafe", 50), line("Kafe", 50)];
		expect(recurringPayments([often, often, often])).toEqual([]);
	});

	it("a clearly higher price is still the same payment", () => {
		expect(
			recurringPayments([
				[line("Hat", 100)],
				[line("Hat", 100)],
				[line("Hat", 140)],
			]),
		).toEqual([{ label: "Hat", cents: 14000n, before: 10000n, rose: true }]);
	});
});
