import { describe, expect, it } from "vitest";
import { inProportion } from "../src/refunds/service";

describe("the parts of a refund", () => {
	it("gives the kuruş that remain to the largest fractions, the owner first", () => {
		// A third of 100.00 each: the owner bore 33.34.
		expect(inProportion(5000n, [3334n, 3333n, 3333n])).toEqual([
			1667n,
			1667n,
			1666n,
		]);
		expect(inProportion(1n, [5000n, 5000n])).toEqual([1n, 0n]);
	});

	it("never gives more than what is left, and always gives all of it", () => {
		for (const left of [
			[1n, 1n, 1n],
			[0n, 7n, 3n],
			[333n, 1n, 99_999_999_999n],
		]) {
			const total = left.reduce((a, b) => a + b, 0n);
			for (const amount of [1n, 2n, total / 2n, total - 1n, total]) {
				const parts = inProportion(amount, left);
				expect(parts.reduce((a, b) => a + b, 0n)).toBe(amount);
				expect(parts.every((p, i) => p >= 0n && p <= left[i]!)).toBe(true);
			}
		}
	});
});
