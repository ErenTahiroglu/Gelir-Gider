import { describe, expect, it } from "vitest";
import { compareMonth } from "../src/behavior/compare";
import {
	candidates,
	type Evidence,
	isHidden,
} from "../src/recommendations/candidates";
import { monthsUntil, unexplained } from "../src/recommendations/evidence";
import {
	proposePlan,
	regularEndedBetween,
} from "../src/recommendations/proposal";

const surplus = (over: object = {}) => ({
	state: "QUALIFIED",
	value: "0.00",
	reasons: ["FORECAST"],
	balance: "0.00",
	emergency: "100.00",
	...over,
});
const base: Evidence = {
	month: "2028-03",
	context: "ctx",
	missing: [],
	shortage: null,
	later: null,
	support: null,
	supportRisk: null,
	incomeEnds: [],
	surplus: null,
	plan: null,
	lastClose: null,
	rises: [],
	recurring: [],
	proposal: null,
};
const kinds = (evidence: Partial<Evidence>) =>
	candidates({ ...base, ...evidence }).map((item) => item.kind);
const only = (kind: string, evidence: Partial<Evidence>) =>
	candidates({ ...base, ...evidence }).find((item) => item.kind === kind);

const closed = (over: Partial<NonNullable<Evidence["lastClose"]>> = {}) => ({
	month: "2028-02",
	balance: "-4000.00",
	supportUsed: "3000.00",
	discretionaryAbove: "1000.00",
	ownIncomeActive: true,
	exact: true,
	...over,
});

describe("recommendation candidates", () => {
	it("says nothing without evidence", () => {
		expect(candidates(base)).toEqual([]);
	});

	it("puts danger before everything else and gives each item its parts", () => {
		const items = candidates({
			...base,
			missing: ["NO_PLAN"],
			shortage: { on: "2028-03-20", minimum: "-250.00", reasons: ["X"] },
			incomeEnds: [
				{ id: "s1", name: "Burs", on: "2028-04-01", reserve: false },
			],
		});
		expect(items.map((i) => [i.kind, i.safety])).toEqual([
			["SHORTAGE_PROJECTED", true],
			["INCOME_ENDING", true],
			["DATA_MISSING", false],
		]);
		expect(items[0]).toEqual({
			kind: "SHORTAGE_PROJECTED",
			subject: "ALL",
			period: "2028-03",
			priority: 95,
			safety: true,
			action: "REVIEW_CASH_FLOW",
			certainty: "FORECAST",
			impact: "250.00",
			evidence: { on: "2028-03-20", minimum: "-250.00", days: 30 },
			reasons: ["X"],
			context: "ctx",
			model: "recommendations-1",
		});
	});

	it("a later shortage shows only when the income of the window is known", () => {
		const later = { on: "2028-05-20", minimum: "-900.00", reasons: [] };
		expect(kinds({ later: { ...later, incomeKnown: false } })).toEqual([]);
		expect(kinds({ later: { ...later, incomeKnown: true } })).toEqual([
			"SHORTAGE_LATER",
		]);
	});

	it("support is avoidable only up to what was used, short and above the limit", () => {
		expect(only("SUPPORT_AVOIDABLE", { lastClose: closed() })).toMatchObject({
			impact: "1000.00",
			certainty: "RECORDS_CONFIRMED",
		});
		// No support was used: the owner paid from savings.
		expect(kinds({ lastClose: closed({ supportUsed: "0.00" }) })).toEqual([]);
		// The income ended: not a matter of spending.
		expect(kinds({ lastClose: closed({ ownIncomeActive: false }) })).toEqual(
			[],
		);
		// Without a limit nobody said what is too much.
		expect(
			only("SUPPORT_AVOIDABLE", {
				lastClose: closed({ discretionaryAbove: null }),
			}),
		).toMatchObject({ impact: null });
		// Everything stayed inside the limit.
		expect(
			kinds({ lastClose: closed({ discretionaryAbove: "0.00" }) }),
		).toEqual([]);
	});

	it("a surplus is offered only when nothing speaks against it", () => {
		const free = surplus({ value: "9000.00", balance: "9000.00" });
		expect(only("SURPLUS_AVAILABLE", { surplus: free })).toMatchObject({
			impact: "9000.00",
			certainty: "FORECAST",
			reasons: ["FORECAST", "PROVENANCE_UNKNOWN"],
		});
		expect(
			only("SURPLUS_AVAILABLE", {
				surplus: { ...free, emergency: "0.00" },
			})?.reasons,
		).toContain("EMERGENCY_FUND_EMPTY");
		for (const against of [
			{ shortage: { on: "2028-03-20", minimum: "-1.00", reasons: [] } },
			{ lastClose: closed() },
			{
				later: {
					on: "2028-05-20",
					minimum: "-1.00",
					reasons: [],
					incomeKnown: true,
				},
			},
		]) {
			expect(kinds({ surplus: free, ...against })).not.toContain(
				"SURPLUS_AVAILABLE",
			);
		}
	});

	it("claims above the money are a review, not a danger", () => {
		expect(
			only("CLAIMS_EXCEED_MONEY", {
				surplus: surplus({ balance: "-12000.00" }),
			}),
		).toMatchObject({ safety: false, impact: "12000.00" });
	});

	it("names each limit that was passed, and never a higher one", () => {
		const items = candidates({
			...base,
			plan: {
				mandatory: { ceiling: "1000.00", spent: "1000.00" },
				discretionary: { ceiling: "500.00", spent: "620.00" },
			},
		});
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			kind: "BUDGET_EXCEEDED",
			subject: "DISCRETIONARY_SPEND",
			impact: "120.00",
			action: "REVIEW_SPENDING",
		});
	});

	it("shows at most three rises, the largest first", () => {
		const rise = (subject: string, difference: string) => ({
			subject,
			name: subject,
			month: "2028-02",
			value: "0.00",
			usual: "0.00",
			highest: "0.00",
			difference,
			cause: "HIGHER_AMOUNTS" as const,
			months: 4,
		});
		expect(
			candidates({
				...base,
				rises: [
					rise("a", "10.00"),
					rise("b", "400.00"),
					rise("c", "30.00"),
					rise("d", "200.00"),
				],
			}).map((i) => i.subject),
		).toEqual(["b", "d", "c"]);
	});
});

describe("plan proposal", () => {
	const month = (mandatory: string, discretionary: string, income: string) => ({
		mandatory,
		discretionary,
		income,
	});
	const input = {
		month: "2028-03",
		expectedRevisionNo: 0,
		removed: false,
		incomeEnded: false,
		latest: null,
		months: [] as ReturnType<typeof month>[],
	};

	it("a first plan does not make family support a part of the target", () => {
		const steady = month("15000.00", "11000.00", "20000.00");
		const first = proposePlan({ ...input, months: [steady, steady, steady] });
		// 20000 - 15000 = 5000 is less than any month: no number to press.
		expect(first).toMatchObject({
			options: [],
			reasons: ["OWN_INCOME_DOES_NOT_COVER"],
			gap: "6000.00",
			usual: {
				mandatory: { median: "15000.00" },
				discretionary: { median: "11000.00" },
			},
		});
	});

	it("a first plan uses the middle month when own income covers it", () => {
		expect(
			proposePlan({
				...input,
				months: [
					month("1000.00", "300.00", "2000.00"),
					month("1200.00", "500.00", "2000.00"),
					month("1100.00", "400.00", "2000.00"),
				],
			}),
		).toMatchObject({
			options: [
				{
					id: "FIRST",
					mandatoryCeiling: "1100.00",
					discretionaryCeiling: "400.00",
				},
			],
			reasons: [],
		});
	});

	it("never offers a limit below zero when refunds exceed the spending", () => {
		const back = month("1000.00", "-50.00", "2000.00");
		const limits = { mandatoryCeiling: "1000.00" };
		expect(
			proposePlan({ ...input, months: [back, back, back] })?.options,
		).toEqual([{ id: "FIRST", ...limits, discretionaryCeiling: "0.00" }]);
		expect(
			proposePlan({
				...input,
				months: [back, back, back],
				latest: { month: "2028-02", ...limits, discretionaryCeiling: "300.00" },
			})?.options[1],
		).toEqual({ id: "LOWER", ...limits, discretionaryCeiling: "0.00" });
	});

	it("makes no first plan from an income that has ended since", () => {
		const good = month("1000.00", "300.00", "2000.00");
		const short = month("15000.00", "11000.00", "20000.00");
		for (const m of [good, short]) {
			expect(
				proposePlan({ ...input, months: [m, m, m], incomeEnded: true }),
			).toMatchObject({
				options: [],
				gap: null,
				reasons: ["OWN_INCOME_ENDED"],
			});
		}
	});

	it("knows when a regular income stopped", () => {
		const income = (activeUntil: string | null, archivedOn: string | null) => ({
			nature: "REGULAR",
			activeUntil,
			archivedAt: archivedOn ? new Date(`${archivedOn}T09:00:00Z`) : null,
		});
		const ended = (...source: Parameters<typeof income>) =>
			regularEndedBetween([income(...source)], "2028-01-01", "2028-03-31");
		expect(ended(null, null)).toBe(false);
		expect(ended("2028-02-29", null)).toBe(true);
		// Archived before its planned end.
		expect(ended("2028-12-31", "2028-02-10")).toBe(true);
		// Nothing comes from an income after the owner archived it.
		expect(ended(null, "2028-03-31")).toBe(true);
		// It is still there for the whole month of the plan.
		expect(ended("2028-03-31", null)).toBe(false);
		expect(ended("2027-12-31", "2028-02-10")).toBe(false);
	});

	it("says that mandatory costs are above the limit only for most months", () => {
		const months = ["900.00", "950.00", "1100.00", "1200.00"].map((m) =>
			month(m, "300.00", "5000.00"),
		);
		const limit = {
			month: "2028-02",
			mandatoryCeiling: "1000.00",
			discretionaryCeiling: "300.00",
		};
		expect(proposePlan({ ...input, latest: limit, months })?.reasons).toEqual(
			[],
		);
	});

	const latest = {
		month: "2028-02",
		mandatoryCeiling: "1000.00",
		discretionaryCeiling: "500.00",
	};

	it("keeps the last plan and offers a lower one, never a higher one", () => {
		const thrifty = month("1300.00", "300.00", "5000.00");
		expect(
			proposePlan({ ...input, latest, months: [thrifty, thrifty, thrifty] }),
		).toMatchObject({
			options: [
				{
					id: "SAME",
					mandatoryCeiling: "1000.00",
					discretionaryCeiling: "500.00",
				},
				{
					id: "LOWER",
					mandatoryCeiling: "1000.00",
					discretionaryCeiling: "300.00",
				},
			],
			reasons: ["MANDATORY_USUALLY_ABOVE_LIMIT"],
		});
	});

	it("without enough months it can only repeat the last plan", () => {
		expect(proposePlan({ ...input, latest })).toMatchObject({
			options: [{ id: "SAME" }],
			usual: null,
		});
		expect(proposePlan(input)).toBeNull();
	});

	it("does not bring back a plan that the owner removed", () => {
		expect(proposePlan({ ...input, latest, removed: true })).toBeNull();
	});
});

describe("what an answer hides", () => {
	const item = candidates({
		...base,
		plan: {
			mandatory: { ceiling: "0.00", spent: "0.00" },
			discretionary: { ceiling: "500.00", spent: "600.00" },
		},
	})[0] as ReturnType<typeof candidates>[number];
	const now = new Date("2028-03-20T00:00:00Z");
	const answer = (decision: string, over: object = {}) => ({
		decision,
		period: "2028-03",
		impact: "100.00",
		answeredAt: new Date("2028-03-10T00:00:00Z"),
		...over,
	});

	it("hides for the period, for two weeks or for ninety days", () => {
		expect(isHidden(item, undefined, now)).toBe(false);
		expect(isHidden(item, answer("WILL_DO"), now)).toBe(true);
		expect(isHidden(item, answer("WILL_DO", { period: "2028-02" }), now)).toBe(
			false,
		);
		expect(isHidden(item, answer("LATER"), now)).toBe(true);
		const old = { answeredAt: new Date("2028-03-01T00:00:00Z") };
		expect(isHidden(item, answer("LATER", old), now)).toBe(false);
		expect(isHidden(item, answer("NOT_FOR_ME", old), now)).toBe(true);
		expect(isHidden(item, answer("SHOW_AGAIN"), now)).toBe(false);
	});

	it("comes back when it became clearly larger", () => {
		expect(isHidden(item, answer("WILL_DO", { impact: "80.01" }), now)).toBe(
			true,
		);
		expect(isHidden(item, answer("WILL_DO", { impact: "80.00" }), now)).toBe(
			false,
		);
	});

	it("never hides a danger", () => {
		expect(isHidden({ ...item, safety: true }, answer("NOT_FOR_ME"), now)).toBe(
			false,
		);
	});
});

describe("evidence", () => {
	it("names every later month of a window, also a short one", () => {
		expect(monthsUntil("2026-12-31", "2027-03-31")).toEqual([
			"2027-01",
			"2027-02",
			"2027-03",
		]);
		expect(monthsUntil("2028-03-02", "2028-05-31")).toEqual([
			"2028-04",
			"2028-05",
		]);
	});

	it("a small category does not hide a much larger rise", () => {
		const rise = (subject: string, name: string, difference: string) => ({
			subject,
			name,
			difference,
		});
		const total = rise("TOTAL", "", "10000.00");
		const budget = rise("DISCRETIONARY_SPEND", "", "9000.00");
		const small = rise("c1", "Kafe", "300.00");
		const large = rise("c2", "Kira", "5000.00");
		const of = (...list: object[]) =>
			unexplained(list as (typeof total)[]).map((r) => r.subject);
		expect(of(total, budget, small)).toEqual(["DISCRETIONARY_SPEND", "c1"]);
		expect(of(total, budget, small, large)).toEqual(["c1", "c2"]);
		expect(of(total, small)).toEqual(["TOTAL", "c1"]);
		expect(of(total)).toEqual(["TOTAL"]);
	});
});

it("the change rule knows an earlier high month", () => {
	const of = (tl: number) => ({ cents: BigInt(tl) * 100n, count: 1 });
	expect(
		compareMonth(of(1200), [of(1000), of(1020), of(1040), of(2500)]).state,
	).toBe("USUAL");
});
