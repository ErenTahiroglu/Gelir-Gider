import { describe, expect, it } from "vitest";
import { withChanges } from "../src/month-close-v3/service";

const close = (model: string, value: string) => {
	const figure = { state: "EXACT", value, reasons: [] };
	return {
		model,
		unusedBudget: figure,
		independentBalance: figure,
		cashFlowBalance: figure,
	} as never;
};
const reasons = (now: never, then: never) =>
	withChanges(now, then).cashFlowBalance.reasons;

describe("a figure that differs from its close", () => {
	it("blames the records only when the rules are the same", () => {
		expect(reasons(close("2", "1.00"), close("2", "1.00"))).toEqual([]);
		expect(reasons(close("2", "1.00"), close("2", "0.00"))).toEqual([
			"RECORDS_CHANGED_SINCE_CLOSE",
		]);
		expect(reasons(close("2", "1.00"), close("1", "0.00"))).toEqual([
			"RULE_CHANGED_SINCE_CLOSE",
		]);
	});
});
