import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../src/api/month-report-api";
import { MonthReportsCard } from "../src/components/month-close/MonthReportsCard";
import { ReportCardsCard } from "../src/components/month-close/ReportCardsCard";

vi.mock("../src/api/month-report-api");

const open = (node: React.ReactNode) =>
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			{node}
		</QueryClientProvider>,
	);

const card = { id: "c1", name: "Kart A", enabled: false, revisionNo: 0 };

const report: api.MonthReport = {
	kind: "PAYMENT",
	reportDay: "2090-06-15",
	window: { from: "2090-06-01", through: "2090-06-15" },
	sincePrevious: {
		from: "2090-06-01",
		through: "2090-06-15",
		own: "150.00",
		family: "0.00",
	},
	plan: null,
	categories: [
		{
			category: "MANDATORY_EXPENSE",
			own: "280.00",
			family: "70.00",
			total: "350.00",
			ceiling: "1000.00",
			remaining: "650.00",
		},
		{
			category: "DISCRETIONARY_SPEND",
			own: "150.00",
			family: "0.00",
			total: "150.00",
			ceiling: null,
			remaining: null,
		},
	],
	independentIncome: "5000.00",
	familySupport: { used: "170.00", ceiling: null },
	cardDebt: { total: "400.00", through: "2090-06-15" },
	payments: [{ creditCardId: "c1", paidAt: "2090-06-15T09:00:00.000Z" }],
	reasons: ["RECORDS_MAY_BE_INCOMPLETE", "NO_PLAN", "SOMETHING_NEW"],
};

const row = {
	id: "r1",
	kind: "PAYMENT" as const,
	reportDay: "2090-06-15",
	revisionNo: 1,
	createdAt: "2090-06-16T01:00:00.000Z",
	knownUntil: "2090-06-15T21:00:00.000Z",
	supersedeReason: null,
	damaged: false,
	report,
	earlier: [],
};

describe("report cards", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		vi.mocked(api.fetchReportCards).mockResolvedValue({ cards: [card] });
	});

	it("marks a card against the revision it read", async () => {
		vi.mocked(api.saveReportCard).mockResolvedValue(undefined);
		open(<ReportCardsCard />);
		fireEvent.click(await screen.findByRole("checkbox", { name: "Kart A" }));
		await waitFor(() => expect(api.saveReportCard).toHaveBeenCalled());
		expect(vi.mocked(api.saveReportCard).mock.calls[0]?.[0]).toEqual({
			creditCardId: "c1",
			enabled: true,
			expectedRevisionNo: 0,
		});
	});

	it("keeps the key when the same mark is tried again and says it failed", async () => {
		vi.mocked(api.saveReportCard).mockRejectedValue(new Error("x"));
		open(<ReportCardsCard />);
		const box = await screen.findByRole("checkbox", { name: "Kart A" });
		fireEvent.click(box);
		expect(await screen.findByRole("alert")).toHaveTextContent("Kaydedilemedi");
		await waitFor(() => expect(box).toBeEnabled());
		fireEvent.click(box);
		await waitFor(() => expect(api.saveReportCard).toHaveBeenCalledTimes(2));
		const keys = vi.mocked(api.saveReportCard).mock.calls.map((c) => c[1]);
		expect(keys[0]).toBe(keys[1]);
	});

	it("says when there is no card", async () => {
		vi.mocked(api.fetchReportCards).mockResolvedValue({ cards: [] });
		open(<ReportCardsCard />);
		expect(await screen.findByText(/Aktif kart yok/)).toBeInTheDocument();
	});
});

describe("period reports", () => {
	beforeEach(() => vi.resetAllMocks());

	const list = (value: api.MonthReportList) =>
		vi.mocked(api.fetchMonthReports).mockResolvedValue(value);

	it("shows own, family and ceiling figures and why to be careful", async () => {
		list({ reports: [row], failures: [] });
		open(<MonthReportsCard />);
		expect(
			await screen.findByText("Ödeme raporu: 15.06.2090"),
		).toBeInTheDocument();
		const mandatory = screen.getByRole("row", { name: /Zorunlu/ });
		for (const figure of ["280,00", "70,00", "350,00", "1.000,00", "650,00"]) {
			expect(mandatory).toHaveTextContent(figure);
		}
		// A missing ceiling is a dash, never zero.
		expect(screen.getByRole("row", { name: /İsteğe bağlı/ })).toHaveTextContent(
			"—",
		);
		expect(screen.getByText(/5\.000,00/)).toBeInTheDocument();
		expect(screen.getByText(/400,00/)).toHaveTextContent("15.06.2090 sonunda");
		expect(screen.getByText(/kadar girilen kayıtlar/)).toHaveTextContent(
			"16.06.2090 00:00",
		);
		expect(screen.getByText(/ay planı yoktu/)).toBeInTheDocument();
		expect(screen.getByText("SOMETHING_NEW")).toBeInTheDocument();
	});

	it("shows a new version, why it came and the one it replaced", async () => {
		const { earlier: _, ...first } = row;
		list({
			reports: [
				{
					...row,
					id: "r2",
					revisionNo: 2,
					knownUntil: "2090-06-19T21:00:00.000Z",
					supersedeReason: "RECORDS_CHANGED",
					report: {
						...report,
						independentIncome: "5007.00",
						reasons: ["PAYMENT_REOPENED_LATER", "FAMILY_RECORDS_NOT_CONFIRMED"],
					},
					earlier: [first],
				},
			],
			failures: [],
		});
		open(<MonthReportsCard />);
		expect(await screen.findByText(/5\.007,00/)).toBeInTheDocument();
		expect(screen.getByText(/yeni sürüm/)).toBeInTheDocument();
		expect(screen.getByText(/sonradan geri alındı/)).toBeInTheDocument();
		expect(screen.getByText(/tam olduğu doğrulanmadı/)).toBeInTheDocument();
		const old = screen.getByText("Önceki sürüm 1").closest("details");
		expect(old).toHaveTextContent("5.000,00");
		expect(old).not.toHaveAttribute("open");
	});

	it("does not show the figures of a damaged report", async () => {
		list({
			reports: [{ ...row, damaged: true, report: null }],
			failures: [],
		});
		open(<MonthReportsCard />);
		expect(await screen.findByText(/bozulmuş/)).toBeInTheDocument();
		expect(screen.queryByRole("table")).not.toBeInTheDocument();
	});

	it("says which report could not be built", async () => {
		list({
			reports: [],
			failures: [
				{
					kind: "MONTH_END",
					reportDay: "2090-05-01",
					reasonCode: "REPORT_BUILD_FAILED",
				},
			],
		});
		open(<MonthReportsCard />);
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Ay sonu raporu: 05.2090",
		);
		expect(screen.queryByText(/Henüz rapor yok/)).not.toBeInTheDocument();
	});

	it("says when there is no report yet", async () => {
		list({ reports: [], failures: [] });
		open(<MonthReportsCard />);
		expect(await screen.findByText(/Henüz rapor yok/)).toBeInTheDocument();
	});
});
