import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as cardsApi from "../src/api/credit-cards-api";
import { ApiError } from "../src/api/errors";
import * as expensesApi from "../src/api/manual-expenses-api";
import * as quickApi from "../src/api/quick-entry-api";
import { PurchaseCorrection } from "../src/components/cards/purchases/PurchaseCorrection";

vi.mock("../src/api/credit-cards-api");
vi.mock("../src/api/manual-expenses-api");
vi.mock("../src/api/quick-entry-api");

const purchase = {
	eventId: "p-1",
	cardId: "card-1",
	revisionNo: 2,
	status: "POSTED",
	amount: "300.00",
	purchaseCategory: "UNCLASSIFIED",
	shortTermGoalId: null,
	merchant: "Migros",
	description: "Hafta",
	installmentCount: 3,
	occurredAt: "2026-05-10T09:30:00.000Z",
};
const split = {
	splitId: "s-1",
	revisionNo: 4,
	status: "ACTIVE",
	method: "RATIO",
	userWeight: 2,
	participants: [
		{
			personId: "ali",
			shareAmount: "100.00",
			weight: 1,
			dueDate: "2026-06-01",
			description: null,
		},
	],
};

const open = async (over: object = {}, withSplit?: unknown) => {
	render(
		<QueryClientProvider client={new QueryClient()}>
			<PurchaseCorrection
				cardId="card-1"
				purchase={{ ...purchase, ...over } as never}
				split={withSplit as never}
			/>
		</QueryClientProvider>,
	);
	await screen.findByText("Market");
	fireEvent.click(screen.getByRole("button", { name: "Düzelt" }));
};
const type = (label: RegExp, value: string) =>
	fireEvent.change(screen.getByLabelText(label), { target: { value } });
const save = () =>
	fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
const kept = {
	amount: "300.00",
	purchaseCategory: "UNCLASSIFIED",
	merchant: "Migros",
	description: "Hafta",
	installmentCount: 3,
	occurredAt: "2026-05-10T09:30:00.000Z",
};

describe("correcting a card purchase", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		vi.mocked(expensesApi.fetchSpendingCategories).mockResolvedValue({
			categories: [
				{ id: "market", name: "Market", status: "ACTIVE" },
				{ id: "gift", name: "Hediye", status: "ACTIVE" },
			],
		} as never);
		vi.mocked(expensesApi.fetchCategoryAssignment).mockResolvedValue({
			assignments: { "p-1": "market" },
		});
		vi.mocked(cardsApi.updateCreditCardPurchase).mockResolvedValue({} as never);
		vi.mocked(cardsApi.reviseSharedCreditCardPurchase).mockResolvedValue(
			{} as never,
		);
		vi.mocked(quickApi.assignSpendingCategory).mockResolvedValue({} as never);
	});

	it("shows the class and the category it has", async () => {
		await open();
		expect(expensesApi.fetchCategoryAssignment).toHaveBeenCalledWith(
			"p-1",
			"CREDIT_CARD_PURCHASE",
		);
		expect(screen.getAllByText("Sınıflanmamış").length).toBeGreaterThan(0);
	});

	it("sends the changed class and keeps everything else", async () => {
		await open();
		type(/Harcama sınıfı/, "DISCRETIONARY_SPEND");
		save();
		await screen.findByText("Kaydedildi.");
		expect(cardsApi.updateCreditCardPurchase).toHaveBeenCalledWith(
			"card-1",
			"p-1",
			{
				...kept,
				expectedRevisionNo: 2,
				purchaseCategory: "DISCRETIONARY_SPEND",
			},
			expect.any(String),
		);
		expect(quickApi.assignSpendingCategory).not.toHaveBeenCalled();
	});

	it("does not write over a revision that came while the form was open", async () => {
		const client = new QueryClient();
		const page = (over: object) => (
			<QueryClientProvider client={client}>
				<PurchaseCorrection
					cardId="card-1"
					purchase={{ ...purchase, ...over } as never}
					split={undefined}
				/>
			</QueryClientProvider>
		);
		const { rerender } = render(page({}));
		await screen.findByText("Market");
		fireEvent.click(screen.getByRole("button", { name: "Düzelt" }));
		rerender(page({ revisionNo: 3, amount: "310.00" }));
		type(/Harcama sınıfı/, "DISCRETIONARY_SPEND");
		save();
		await screen.findByText("Kaydedildi.");
		expect(cardsApi.updateCreditCardPurchase).toHaveBeenCalledWith(
			"card-1",
			"p-1",
			expect.objectContaining({ expectedRevisionNo: 2, amount: "300.00" }),
			expect.any(String),
		);
	});

	it("says that the installment plan has to be checked", async () => {
		await open();
		expect(screen.queryByText(/taksit planı/i)).toBeNull();
		type(/Tutar/, "450,00");
		expect(screen.getByText(/taksit planı/i)).toBeInTheDocument();
	});

	it("writes no new revision when only the category changes", async () => {
		await open();
		type(/Kategori/, "gift");
		save();
		await screen.findByText("Kaydedildi.");
		expect(cardsApi.updateCreditCardPurchase).not.toHaveBeenCalled();
		expect(quickApi.assignSpendingCategory).toHaveBeenCalledWith({
			subjectType: "CREDIT_CARD_PURCHASE",
			subjectId: "p-1",
			categoryId: "gift",
		});
	});

	it("keeps the rule of a shared purchase for the new amount", async () => {
		await open({}, split);
		type(/Tutar/, "450,00");
		save();
		await screen.findByText("Kaydedildi.");
		expect(cardsApi.reviseSharedCreditCardPurchase).toHaveBeenCalledWith(
			"card-1",
			"p-1",
			{
				...kept,
				amount: "450.00",
				expectedPurchaseRevisionNo: 2,
				expectedSplitRevisionNo: 4,
				splitMethod: "RATIO",
				userWeight: 2,
				participants: [{ personId: "ali", weight: 1, dueDate: "2026-06-01" }],
			},
			expect.any(String),
		);
	});

	it("keeps the goal of a planned purchase", async () => {
		await open({
			purchaseCategory: "SHORT_TERM_PURCHASE",
			shortTermGoalId: "goal-1",
		});
		type(/İşyeri/, "Migros Jet");
		save();
		await screen.findByText("Kaydedildi.");
		expect(
			vi.mocked(cardsApi.updateCreditCardPurchase).mock.calls[0]?.[2],
		).toMatchObject({
			purchaseCategory: "SHORT_TERM_PURCHASE",
			shortTermGoalId: "goal-1",
			merchant: "Migros Jet",
		});
	});

	it("says why it was refused, and repeats an unanswered request as it was", async () => {
		await open();
		vi.mocked(cardsApi.updateCreditCardPurchase)
			.mockRejectedValueOnce(
				new ApiError({ status: 0, code: "NETWORK_ERROR", message: "" }),
			)
			.mockResolvedValue({} as never);
		type(/Tutar/, "10,00");
		save();
		fireEvent.click(await screen.findByRole("button", { name: "Tekrar dene" }));
		await screen.findByText("Kaydedildi.");
		const { calls } = vi.mocked(cardsApi.updateCreditCardPurchase).mock;
		expect(calls[1]).toEqual(calls[0]);
	});

	it("sends nothing when nothing changed or the amount is wrong", async () => {
		await open();
		save();
		expect(screen.getByRole("alert")).toHaveTextContent(/değişiklik yok/);
		type(/Tutar/, "abc");
		save();
		await waitFor(() =>
			expect(screen.getByRole("alert")).not.toHaveTextContent(/değişiklik yok/),
		);
		expect(cardsApi.updateCreditCardPurchase).not.toHaveBeenCalled();
	});

	it("shows in the open form what the form was filled from", async () => {
		const client = new QueryClient();
		const page = (withSplit?: unknown) => (
			<QueryClientProvider client={client}>
				<PurchaseCorrection
					cardId="card-1"
					purchase={purchase as never}
					split={withSplit as never}
				/>
			</QueryClientProvider>
		);
		const { rerender } = render(page(split));
		await screen.findByText("Market");
		fireEvent.click(screen.getByRole("button", { name: "Düzelt" }));
		rerender(page());
		// It will still be sent as the shared purchase it was.
		expect(screen.getByText(/Bu ortak bir harcama/)).toBeInTheDocument();
	});

	it("sends only the category again after the values were stored", async () => {
		await open();
		vi.mocked(cardsApi.updateCreditCardPurchase).mockResolvedValue({
			revisionNo: 3,
		} as never);
		vi.mocked(quickApi.assignSpendingCategory).mockRejectedValueOnce(
			new ApiError({ status: 404, code: "CATEGORY_NOT_FOUND", message: "" }),
		);
		type(/Tutar/, "10,00");
		type(/Kategori/, "gift");
		save();
		await screen.findByRole("alert");
		save();
		await screen.findByText("Kaydedildi.");
		expect(cardsApi.updateCreditCardPurchase).toHaveBeenCalledTimes(1);
		expect(quickApi.assignSpendingCategory).toHaveBeenCalledTimes(2);
	});

	it("does not write the old day back after the new one was stored", async () => {
		await open();
		vi.mocked(cardsApi.updateCreditCardPurchase).mockResolvedValue({
			revisionNo: 3,
		} as never);
		vi.mocked(quickApi.assignSpendingCategory).mockRejectedValueOnce(
			new ApiError({ status: 404, code: "CATEGORY_NOT_FOUND", message: "" }),
		);
		type(/Tarih ve saat/, "2026-05-12T10:00");
		type(/Kategori/, "gift");
		save();
		await screen.findByRole("alert");
		type(/Tutar/, "10,00");
		save();
		await screen.findByText("Kaydedildi.");
		expect(
			vi.mocked(cardsApi.updateCreditCardPurchase).mock.calls[1]?.[2],
		).toMatchObject({
			expectedRevisionNo: 3,
			amount: "10.00",
			occurredAt: "2026-05-12T07:00:00.000Z",
		});
	});
});
