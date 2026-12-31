import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as cardsApi from "../src/api/credit-cards-api";
import { ReviseSplitModal } from "../src/components/cards/purchases/ReviseSplitModal";
import { SplitDetailPage } from "../src/components/cards/purchases/SplitDetailPage";

vi.mock("../src/api/credit-cards-api");
vi.mock("@tanstack/react-router", async (original) => ({
	...(await original<typeof import("@tanstack/react-router")>()),
	Link: ({ children }: { children: React.ReactNode }) => (
		<a href="/">{children}</a>
	),
}));

const share = (personId: string, settled: string, remaining: string) => ({
	personId,
	displayName: `Kişi ${personId}`,
	relationship: "FRIEND" as const,
	shareAmount: "100.00",
	settledAmount: settled,
	remainingAmount: remaining,
	weight: 1,
	dueDate: null,
	description: null,
	obligationId: `o-${personId}`,
});
// Exactly the fields of the server's answer.
const split = {
	splitId: "s-1",
	purchaseEventId: "p-1",
	status: "ACTIVE" as const,
	revisionNo: 2,
	method: "RATIO" as const,
	grossAmount: "400.00",
	userShareAmount: "100.00",
	externalShareAmount: "300.00",
	userWeight: 1,
	occurredAt: "2026-03-10T09:00:00.000Z",
	participants: [
		share("a", "0.00", "100.00"),
		share("b", "40.00", "60.00"),
		share("c", "100.00", "0.00"),
	],
};
const wrap = (ui: React.ReactElement) =>
	render(
		<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>,
	);

describe("a split, with the server's own answer", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		vi.mocked(cardsApi.fetchAllActivePeople).mockResolvedValue([]);
		vi.mocked(cardsApi.fetchPurchaseSplit).mockResolvedValue({ split });
	});

	it("is corrected with its own rule and keeps the day of the purchase", async () => {
		vi.mocked(cardsApi.revisePurchaseSplit).mockResolvedValue({ split });
		wrap(
			<ReviseSplitModal
				isOpen={true}
				onClose={vi.fn()}
				cardId="card-1"
				purchaseId="p-1"
				grossAmount="400.00"
				split={split}
			/>,
		);
		const chosen = screen
			.getAllByRole("radio")
			.filter((r) => (r as HTMLInputElement).checked);
		expect(chosen).toHaveLength(1);
		fireEvent.submit(document.querySelector("form") as HTMLFormElement);
		await waitFor(() =>
			expect(cardsApi.revisePurchaseSplit).toHaveBeenCalled(),
		);
		const body = vi.mocked(cardsApi.revisePurchaseSplit).mock.calls[0]?.[2];
		expect(body).toMatchObject({ splitMethod: "RATIO", userWeight: 1 });
		expect(body).not.toHaveProperty("occurredAt");
	});

	it("shows which shares were paid", async () => {
		wrap(<SplitDetailPage cardId="card-1" purchaseId="p-1" />);
		await screen.findByText("Kişi a");
		const row = (id: string) =>
			screen.getByTestId(`split-participant-row-${id}`);
		expect(row("a")).toHaveTextContent("Bekliyor");
		expect(row("b")).toHaveTextContent("Kısmi Tahsilat");
		expect(row("c")).toHaveTextContent("Tahsil Edildi");
	});
});
