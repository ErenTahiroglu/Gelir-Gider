import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as plan from "../src/api/month-plan-api";
import * as api from "../src/api/recommendation-api";
import { SuggestionsPage } from "../src/components/suggestions/SuggestionsPage";

vi.mock("../src/api/recommendation-api");
vi.mock("../src/api/month-plan-api");
vi.mock("@tanstack/react-router", () => ({
	Link: ({ to, children }: { to: string; children: ReactNode }) => (
		<a href={to}>{children}</a>
	),
}));

const item = (kind: string, over: object = {}) => ({
	kind,
	subject: "ALL",
	period: "2026-05",
	priority: 50,
	safety: false,
	action: "REVIEW_SPENDING",
	certainty: "RECORDS",
	impact: null,
	evidence: {},
	reasons: [],
	context: "c",
	model: "recommendations-1",
	revisionNo: 0,
	answer: null,
	hidden: false,
	...over,
});
const behavior = {
	model: "behavior-1",
	target: "2026-04",
	comparable: 2,
	needed: 4,
	months: [
		{
			month: "2026-03",
			state: "NOT_CONFIRMED",
			total: "900.00",
			income: null,
			supportUsed: null,
		},
		{
			month: "2026-04",
			state: "COMPARABLE",
			total: "1200.00",
			income: "2000.00",
			supportUsed: "0.00",
		},
	],
	subjects: [
		{
			subject: "TOTAL",
			name: null,
			value: "1200.00",
			count: 9,
			comparison: { state: "NOT_ENOUGH_MONTHS", months: 1 },
		},
	],
	often: [{ label: "Kahveci", count: 8, total: "400.00" }],
	recurring: [{ label: "Müzik", amount: "90.00", before: "60.00", rose: true }],
	reasons: ["INFLATION_NOT_ADJUSTED", "REFUNDS_NOT_RECORDED"],
};
const show = (items: object[], over: object = {}) => {
	vi.mocked(api.fetchRecommendations).mockResolvedValue({
		items,
		behavior: { ...behavior, ...over },
	} as never);
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<SuggestionsPage />
		</QueryClientProvider>,
	);
};

describe("suggestions page", () => {
	beforeEach(() => vi.resetAllMocks());

	it("says what a suggestion says, why, and where to look", async () => {
		show([
			item("SPENDING_ROSE", {
				subject: "c1",
				impact: "330.00",
				certainty: "RECORDS_CONFIRMED",
				evidence: {
					name: "Kafe",
					value: "490.00",
					usual: "160.00",
					highest: "180.00",
					months: 3,
					cause: "MORE_PURCHASES",
				},
				reasons: ["REFUNDS_NOT_RECORDED"],
			}),
		]);
		const card = await screen.findByRole("article", { name: /Kafe/ });
		expect(card).toHaveTextContent(/490,00/);
		expect(card).toHaveTextContent(/160,00/);
		expect(card).toHaveTextContent(/daha sık/);
		expect(card).toHaveTextContent(/İadeler kayıtlarda yok/);
		expect(within(card).getByRole("link")).toHaveAttribute(
			"href",
			"/transactions",
		);
	});

	it("sends an answer with what was seen", async () => {
		show([
			item("BUDGET_EXCEEDED", {
				subject: "DISCRETIONARY_SPEND",
				impact: "40.00",
				evidence: { ceiling: "160.00", spent: "200.00" },
				revisionNo: 2,
			}),
		]);
		fireEvent.click(
			await screen.findByRole("button", { name: /^Sonra hatırlat/ }),
		);
		expect(api.answerRecommendation).toHaveBeenCalledWith(
			{
				kind: "BUDGET_EXCEEDED",
				subject: "DISCRETIONARY_SPEND",
				period: "2026-05",
				model: "recommendations-1",
				decision: "LATER",
				expectedRevisionNo: 2,
			},
			expect.any(String),
		);
		expect(await screen.findByText("Kaydedildi.")).toBeInTheDocument();
	});

	it("has words for every reason of a projection", async () => {
		show([
			item("SHORTAGE_PROJECTED", {
				safety: true,
				evidence: { on: null, minimum: "-1.00", days: 30 },
				reasons: [
					"CARD_DEBT_DATE_ESTIMATED",
					"INSTALLMENTS_MISSING",
					"OPENING_BALANCE_WITHOUT_ROWS",
					"ROWS_EXCEED_CARD_DEBT",
					"ACCOUNTS_AS_RECORDED",
				],
			}),
		]);
		expect(await screen.findByRole("article")).not.toHaveTextContent(
			/[A-Z]+_[A-Z]+/,
		);
	});

	it("says why a month is not compared, not only that it is not", async () => {
		const subject = behavior.subjects[0];
		show([], {
			comparable: 4,
			months: [{ ...behavior.months[0], month: "2026-04" }],
			subjects: [
				{ ...subject, comparison: null },
				{
					...subject,
					subject: "MANDATORY_EXPENSE",
					comparison: { state: "UNCLASSIFIED" },
				},
			],
		});
		const card = await screen.findByRole("region", {
			name: "Harcama davranışım",
		});
		expect(card).not.toHaveTextContent(/yeterli ay yok/);
		expect(card).toHaveTextContent(/Bu ay: kayıtların tamlığı onaylanmadı/);
		expect(card).toHaveTextContent(/Kategorisi olmayan harcama var/);
	});

	it("a danger cannot be put aside", async () => {
		show([
			item("SHORTAGE_PROJECTED", {
				safety: true,
				impact: "250.00",
				evidence: { on: "2026-05-20", minimum: "-250.00", days: 30 },
			}),
		]);
		const card = await screen.findByRole("article");
		expect(card).toHaveTextContent(/20\.05\.2026/);
		expect(within(card).queryByRole("button")).toBeNull();
	});

	it("keeps what was put aside, and brings it back", async () => {
		show([
			item("SURPLUS_AVAILABLE", {
				impact: "900.00",
				evidence: { value: "900.00" },
				hidden: true,
				revisionNo: 1,
				answer: { decision: "NOT_FOR_ME", answeredAt: "2026-05-02T09:00:00Z" },
			}),
		]);
		expect(
			await screen.findByText("Şu anda gösterilecek bir öneri yok."),
		).toBeInTheDocument();
		fireEvent.click(screen.getByText("Kenara koyduklarım (1)"));
		fireEvent.click(screen.getByRole("button", { name: /^Yeniden göster/ }));
		expect(api.answerRecommendation).toHaveBeenCalledWith(
			expect.objectContaining({ decision: "SHOW_AGAIN" }),
			expect.any(String),
		);
	});

	it("writes the plan the owner chose, and only then", async () => {
		show([
			item("BUDGET_PROPOSAL", {
				period: "2026-06",
				evidence: {
					month: "2026-06",
					expectedRevisionNo: 0,
					latestMonth: "2026-05",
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
					usual: null,
					gap: null,
					reasons: [],
				},
			}),
		]);
		const lower = await screen.findByRole("button", {
			name: /Planı yaz.*300,00/,
		});
		expect(plan.saveMonthPlan).not.toHaveBeenCalled();
		fireEvent.click(lower);
		expect(plan.saveMonthPlan).toHaveBeenCalledWith(
			{
				month: "2026-06",
				expectedRevisionNo: 0,
				mandatoryCeiling: "1000.00",
				discretionaryCeiling: "300.00",
			},
			expect.any(String),
		);
	});

	it("names every gap in the data with its screen", async () => {
		show([
			item("DATA_MISSING", {
				subject: "CLOSE_AGAIN,NO_PLAN",
				evidence: { missing: ["CLOSE_AGAIN", "NO_PLAN"] },
			}),
		]);
		const card = await screen.findByRole("article");
		expect(
			within(card)
				.getAllByRole("link")
				.map((link) => link.getAttribute("href")),
		).toEqual(["/month-close", "/month-close"]);
	});

	it("with few months it shows progress and no judgement", async () => {
		show([]);
		const card = await screen.findByRole("region", {
			name: "Harcama davranışım",
		});
		expect(card).toHaveTextContent(/4 aydan 2/);
		expect(card).toHaveTextContent(/1\.200,00/);
		expect(card).toHaveTextContent(/Kahveci: 8 kez/);
		expect(card).toHaveTextContent(/Müzik/);
		expect(card).not.toHaveTextContent(/yükseldi|arttı/);
		expect(card).toHaveTextContent(/03\.2026.*onaylanmadı/);
	});

	it("says when the page could not be read", async () => {
		vi.mocked(api.fetchRecommendations).mockRejectedValue(new Error("x"));
		render(
			<QueryClientProvider
				client={
					new QueryClient({ defaultOptions: { queries: { retry: false } } })
				}
			>
				<SuggestionsPage />
			</QueryClientProvider>,
		);
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Öneriler okunamadı.",
		);
	});
});
