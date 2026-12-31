import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as cardsApi from "../src/api/credit-cards-api";
import { ApiError } from "../src/api/errors";
import * as expensesApi from "../src/api/manual-expenses-api";
import * as quickApi from "../src/api/quick-entry-api";
import { PurchaseForm } from "../src/components/cards/purchases/PurchaseForm";

vi.mock("../src/api/credit-cards-api");
vi.mock("../src/api/manual-expenses-api");
vi.mock("../src/api/quick-entry-api");

const done = vi.fn();
const open = async () => {
	render(
		<QueryClientProvider client={new QueryClient()}>
			<PurchaseForm cardId="card-1" onSuccess={done} />
		</QueryClientProvider>,
	);
	await screen.findByRole("option", { name: "Market" });
	fireEvent.change(screen.getByTestId("money-input"), {
		target: { value: "300.00" },
	});
};
const save = () =>
	fireEvent.click(screen.getByTestId("submit-unshared-purchase-button"));

describe("the class of a new card purchase", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		vi.mocked(expensesApi.fetchSpendingCategories).mockResolvedValue({
			categories: [
				{
					id: "market",
					name: "Market",
					status: "ACTIVE",
					defaultBudgetCategory: "ASK",
				},
			],
		} as never);
		vi.mocked(cardsApi.createCreditCardPurchase).mockResolvedValue({
			eventId: "p-1",
		});
	});

	it("is on the screen and can be changed", async () => {
		await open();
		const field = screen.getByLabelText("Harcama sınıfı");
		expect(field).toHaveValue("MANDATORY_EXPENSE");
		fireEvent.change(field, { target: { value: "DISCRETIONARY_SPEND" } });
		save();
		await waitFor(() => expect(done).toHaveBeenCalled());
		expect(
			vi.mocked(cardsApi.createCreditCardPurchase).mock.calls[0]?.[1],
		).toMatchObject({ purchaseCategory: "DISCRETIONARY_SPEND" });
	});

	it("says when the category was not saved, and repeats safely", async () => {
		await open();
		fireEvent.change(screen.getByTestId("unshared-category-select"), {
			target: { value: "market" },
		});
		vi.mocked(quickApi.assignSpendingCategory)
			.mockRejectedValueOnce(
				new ApiError({ status: 0, code: "NETWORK_ERROR", message: "" }),
			)
			.mockResolvedValue({} as never);
		save();
		expect(
			await screen.findByText(/kategorisi kaydedilemedi/),
		).toBeInTheDocument();
		expect(done).not.toHaveBeenCalled();
		save();
		await waitFor(() => expect(done).toHaveBeenCalled());
		const { calls } = vi.mocked(cardsApi.createCreditCardPurchase).mock;
		expect(calls[1]).toEqual(calls[0]);
	});
});
