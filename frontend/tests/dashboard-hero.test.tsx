import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as cashFlowApi from "../src/api/cash-flow-api";
import { HeroAvailableSpend } from "../src/components/dashboard/HeroAvailableSpend";

vi.mock("../src/api/cash-flow-api");
vi.mock("@tanstack/react-router", async (original) => ({
	...(await original<typeof import("@tanstack/react-router")>()),
	Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
		<a href={to}>{children}</a>
	),
}));

const spendable = (figure: cashFlowApi.Figure) =>
	vi.mocked(cashFlowApi.fetchCashFlow).mockResolvedValue({
		horizons: [{ days: 30, spendable: figure }],
	} as never);
const show = () =>
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<HeroAvailableSpend />
		</QueryClientProvider>,
	);

describe("the first figure of the dashboard", () => {
	beforeEach(() => vi.resetAllMocks());

	it("is the money left after the claims of the next 30 days", async () => {
		spendable({ state: "EXACT", value: "14250.00", reasons: [] });
		show();
		expect(await screen.findByText("₺14.250,00")).toBeInTheDocument();
		expect(screen.getByText(/30 gün/)).toBeInTheDocument();
		expect(screen.queryByText(/yaklaşık/i)).toBeNull();
		// Only what is owed to people depends on the days.
		const note = screen.getByText(/30 gün/);
		expect(note).toHaveTextContent(/bütün açık ekstreler/);
		expect(note).toHaveTextContent(/ayrılmış para/);
		expect(note).toHaveTextContent(/kişilere/);
	});

	it("shows a negative figure as it is", async () => {
		spendable({ state: "EXACT", value: "-250.00", reasons: [] });
		show();
		expect(await screen.findByText(/-.*250,00/)).toBeInTheDocument();
	});

	it("marks a limited figure and says why, with the place to complete it", async () => {
		spendable({
			state: "QUALIFIED",
			value: "900.00",
			reasons: ["UNMARKED_ACCOUNTS_HAVE_MONEY"],
		});
		show();
		expect(await screen.findByText("₺900,00")).toBeInTheDocument();
		expect(screen.getByText(/yaklaşık/i)).toBeInTheDocument();
		expect(screen.getByRole("link")).toHaveAttribute("href", "/notifications");
	});

	it("shows no amount without the records it needs", async () => {
		spendable({
			state: "UNAVAILABLE",
			value: null,
			reasons: ["NO_LIQUIDITY_ACCOUNT"],
		});
		show();
		expect(await screen.findByRole("link")).toHaveAttribute("href", "/midas");
		expect(screen.queryByText(/₺/)).toBeNull();
	});

	it("shows no amount when the figures cannot be read", async () => {
		vi.mocked(cashFlowApi.fetchCashFlow).mockRejectedValue(new Error("x"));
		show();
		expect(await screen.findByRole("alert")).toBeInTheDocument();
		expect(screen.queryByText(/₺/)).toBeNull();
	});
});
