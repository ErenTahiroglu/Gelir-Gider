import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../src/api/cash-flow-api";
import { CashFlowCard } from "../src/components/dashboard/CashFlowCard";

vi.mock("../src/api/cash-flow-api");

const known = (value: unknown, ...reasons: string[]) => ({
	state: reasons.length ? "QUALIFIED" : "EXACT",
	value,
	reasons,
});
const none = (state: string, ...reasons: string[]) => ({
	state,
	value: null,
	reasons,
});

const horizon = (days: number) => ({
	days,
	spendable: known("-1620.00", "ONLY_MIDAS_COUNTED"),
	forecastInflow: known("1000.00", "FORECAST"),
	forecastOutflow: none("UNAVAILABLE", "NO_LIVING_TARGET"),
	installmentsDue: known("75.00", "INSTALLMENTS_MISSING"),
	incomeEnding: {
		state: "EXACT",
		confirmedShareBp: 5000,
		forecastShareBp: 0,
		sources: [{ name: "Burs", confirmedEnd: "2027-08-31", forecastEnd: null }],
		reasons: [],
	},
});

const flow = {
	today: "2027-06-15",
	incomeEndsSoon: {
		days: 30,
		items: [{ name: "Ek destek", date: "2027-07-01" }],
	},
	support: {
		months: [
			{
				month: "2027-06",
				used: "1001.00",
				ceiling: "1000.00",
				state: "EXCEEDED",
				reasons: ["SUPPORT_ROLE_MISSING"],
			},
		],
		forward: {
			days: 7,
			state: "EXCEEDS",
			months: [
				{
					month: "2027-06",
					need: "300.00",
					remaining: "0.00",
					state: "EXCEEDS",
				},
				{
					month: "2027-07",
					need: "500.00",
					remaining: null,
					state: "NOT_APPLICABLE",
				},
			],
			reasons: [],
		},
	},
	shortWindow: {
		days: 14,
		shortfallOn: "2027-06-18",
		minimum: "-500.00",
		end: "2500.00",
		minimumWithoutExpected: "-500.00",
		reasons: ["UNMARKED_ACCOUNTS_HAVE_MONEY"],
	},
	horizons: [horizon(30), horizon(90), horizon(180)],
	window: {
		month: "2027-05",
		necessaryOutflow: known("640.00", "RECORDS_MAY_BE_INCOMPLETE"),
		independentIncome: known("1000.00", "RECORDS_MAY_BE_INCOMPLETE"),
		coverageBp: none("NOT_APPLICABLE"),
		deficit: known("0.00", "RECORDS_MAY_BE_INCOMPLETE"),
		familySupport: known("500.00", "SUPPORT_ROLE_MISSING"),
	},
};

function open() {
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<CashFlowCard />
		</QueryClientProvider>,
	);
}

vi.mock("@tanstack/react-router", () => ({
	Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
		<a href={to}>{children}</a>
	),
}));

describe("cash flow card", () => {
	beforeEach(() => {
		vi.resetAllMocks();
	});

	it("reads only when it is opened", () => {
		open();
		expect(api.fetchCashFlow).not.toHaveBeenCalled();
	});

	it("shows approximate, missing and forecast figures as what they are", async () => {
		vi.mocked(api.fetchCashFlow).mockResolvedValue(flow as never);
		open();
		fireEvent.click(screen.getByRole("button", { name: /Nakit akışı/ }));
		const row = await screen.findByRole("row", { name: /30 gün/ });
		expect(row).toHaveTextContent("-₺1.620,00");
		expect(row).toHaveTextContent("yaklaşık");
		expect(row).toHaveTextContent("₺1.000,00");
		expect(row).toHaveTextContent("₺75,00");
		expect(within(row).getByText("veri yok")).toBeInTheDocument();
		expect(screen.getByText(/Yalnız Midas hesabı sayılır/)).toBeInTheDocument();
		expect(
			screen.getByText(/Temel yaşam hedefi girilmemiş/),
		).toBeInTheDocument();
		expect(
			screen.getByRole("link", { name: "Aylık temel yaşam giderini gir" }),
		).toHaveAttribute("href", "/midas");
		expect(screen.getByText(/Burs: 31\.08\.2027/)).toBeInTheDocument();
		expect(screen.getByText(/uygulanamaz/)).toBeInTheDocument();
		expect(screen.getAllByText(/kesin %50,/)).toHaveLength(3);
	});

	it("shows the day money runs out, even when the window ends above zero", async () => {
		vi.mocked(api.fetchCashFlow).mockResolvedValue(flow as never);
		open();
		fireEvent.click(screen.getByRole("button", { name: /Nakit akışı/ }));
		const short = await screen.findByRole("region", {
			name: /Önümüzdeki 14 gün/,
		});
		expect(short).toHaveTextContent("18.06.2027");
		expect(short).toHaveTextContent("-₺500,00");
		expect(short).toHaveTextContent("₺2.500,00");
		const ends = screen.getByRole("region", {
			name: "30 gün içinde sona eren gelirler",
		});
		expect(ends).toHaveTextContent("Ek destek: 01.07.2027");
		expect(short).toHaveTextContent("işaretlenmemiş");
	});

	it("shows the support ceiling: what was used and what the coming days need", async () => {
		vi.mocked(api.fetchCashFlow).mockResolvedValue(flow as never);
		open();
		fireEvent.click(screen.getByRole("button", { name: /Nakit akışı/ }));
		const block = await screen.findByRole("region", {
			name: "Aile desteği sınırı",
		});
		expect(block).toHaveTextContent("06.2027: ₺1.001,00 / ₺1.000,00 — aşıldı");
		expect(block).toHaveTextContent(
			"gereken ₺300,00, kalan ₺0,00 — sınır aşılır",
		);
		expect(block).toHaveTextContent(
			"07.2027: gereken ₺500,00 — sınır girilmemiş",
		);
		expect(block).toHaveTextContent("Türü seçilmemiş aile desteği var");
	});

	it("says when the figures cannot be read", async () => {
		vi.mocked(api.fetchCashFlow).mockRejectedValue(new Error("x"));
		open();
		fireEvent.click(screen.getByRole("button", { name: /Nakit akışı/ }));
		expect(await screen.findByRole("alert")).toHaveTextContent("okunamadı");
	});
});
