import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../src/api/month-close-api";
import { MonthClosePage } from "../src/components/month-close/MonthClosePage";

vi.mock("../src/api/month-close-api");
vi.mock("@tanstack/react-router", () => ({
	Link: ({ children, to }: { children: ReactNode; to: string }) => (
		<a href={to}>{children}</a>
	),
}));
vi.mock("../src/components/month-close/MonthPlanCard", () => ({
	MonthPlanCard: () => null,
}));
vi.mock("../src/components/month-close/MonthCloseV3Card", () => ({
	MonthCloseV3Card: () => <h2>Ayı kapat</h2>,
}));
vi.mock("../src/components/month-close/ReportCardsCard", () => ({
	ReportCardsCard: () => null,
}));
vi.mock("../src/components/month-close/MonthReportsCard", () => ({
	MonthReportsCard: () => null,
}));

const old = {
	monthCloseId: "mc-1",
	periodMonth: "2026-07",
	referenceIncome: "10000.00",
	closeSurplus: "1200.00",
	adjustedRoutableSurplus: "1200.00",
	route: "NONE",
	decision: null,
	appliedAmount: "0.00",
	unroutedAmount: "1200.00",
	occurredAt: "2026-08-01T12:00:00.000Z",
};
const open = async (monthCloses: unknown[]) => {
	vi.mocked(api.fetchMonthCloses).mockResolvedValue({
		monthCloses,
		hasMore: false,
		nextCursor: null,
	} as never);
	render(
		<QueryClientProvider client={new QueryClient()}>
			<MonthClosePage />
		</QueryClientProvider>,
	);
	await waitFor(() => expect(screen.queryByText(/yükleniyor/)).toBeNull());
};

describe("the month close page", () => {
	beforeEach(() => vi.resetAllMocks());

	it("does not send a new owner to the old wizard, whose plan no screen can make", async () => {
		await open([]);
		expect(
			screen.getByRole("heading", { name: "Ayı kapat" }),
		).toBeInTheDocument();
		expect(screen.queryByRole("link")).toBeNull();
		expect(screen.queryByText(/sihirbaz/i)).toBeNull();
	});

	it("keeps closes of the old method, and says what they are", async () => {
		await open([old]);
		expect(
			screen.getByRole("heading", { name: "Eski yöntemle kapanan aylar" }),
		).toBeInTheDocument();
		expect(screen.getAllByText("Temmuz 2026").length).toBeGreaterThan(0);
		expect(
			screen.getAllByRole("link").map((a) => a.getAttribute("href")),
		).toContain("/month-close/wizard");
	});
});
