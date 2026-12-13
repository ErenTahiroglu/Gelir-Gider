import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/api/errors";
import * as familyApi from "../src/api/family-api";
import * as expensesApi from "../src/api/manual-expenses-api";
import { FamilySpendingPage } from "../src/components/family/FamilySpendingPage";
import { getIstanbulCalendarDate } from "../src/lib/istanbul-date";

vi.mock("../src/api/family-api");
vi.mock("../src/api/manual-expenses-api");

const category = (id: string, name: string, budget: string) => ({
	id,
	name,
	defaultBudgetCategory: budget,
	status: "ACTIVE",
});
const record = {
	consumptionId: "c-1",
	revisionNo: 2,
	operation: "UPDATE",
	purchaseDate: "2026-06-01",
	amount: "80.00",
	currency: "TRY",
	spendingCategoryId: "cat-market",
	budgetCategory: "MANDATORY_EXPENSE",
	description: "Haftalık alışveriş",
	beneficiary: "SELF",
	fundingSource: "FAMILY_DIRECT",
	instrumentLabel: null,
};

function open(records: unknown[] = []) {
	vi.mocked(familyApi.fetchFamilySpending).mockResolvedValue({
		records,
		coverageStartDate: records.length ? "2026-06-01" : null,
	} as never);
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<FamilySpendingPage />
		</QueryClientProvider>,
	);
}

async function fill(amount: string, categoryId = "cat-market") {
	await screen.findByRole("option", { name: "Market" });
	fireEvent.change(screen.getByLabelText("Tutar (TL)"), {
		target: { value: amount },
	});
	fireEvent.change(screen.getByLabelText("Kategori"), {
		target: { value: categoryId },
	});
}
const save = () =>
	fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
const calls = () => vi.mocked(familyApi.createFamilySpending).mock.calls;

describe("family-paid spending page", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		vi.mocked(expensesApi.fetchSpendingCategories).mockResolvedValue({
			categories: [
				category("cat-market", "Market", "MANDATORY_EXPENSE"),
				category("cat-gift", "Hediye", "ASK"),
			],
		} as never);
	});

	it("says that history is unknown before anything is recorded", async () => {
		open();
		expect(await screen.findByText(/Geçmiş bilinmiyor/)).toBeInTheDocument();
	});

	it("records today's purchase as the owner's own, in exact money", async () => {
		open();
		await fill("1.250,50");
		save();
		await waitFor(() => expect(calls()).toHaveLength(1));
		expect(calls()[0]?.[0]).toEqual({
			purchaseDate: getIstanbulCalendarDate().dateString,
			amount: "1250.50",
			spendingCategoryId: "cat-market",
			budgetCategory: "MANDATORY_EXPENSE",
			beneficiary: "SELF",
		});
		// OPEN-3: no purchase for another person can be entered.
		expect(screen.queryByText(/başkası için/i)).toBeNull();
	});

	it("asks for the budget type when the category does not fix it", async () => {
		open();
		await fill("10", "cat-gift");
		save();
		expect(await screen.findByRole("alert")).toHaveTextContent("bütçe türü");
		expect(calls()).toHaveLength(0);
	});

	it("reuses the key after an unknown outcome, not after a rejection", async () => {
		vi.mocked(familyApi.createFamilySpending)
			.mockRejectedValueOnce(new TypeError("network"))
			.mockRejectedValueOnce(
				new ApiError({ status: 400, code: "X", message: "Reddedildi" }),
			)
			.mockResolvedValueOnce({} as never);
		open();
		await fill("10");
		for (let attempt = 1; attempt <= 3; attempt++) {
			save();
			await waitFor(() => expect(calls()).toHaveLength(attempt));
			await waitFor(() =>
				expect(
					screen.getByRole("button", { name: "Kaydet" }),
				).not.toBeDisabled(),
			);
		}
		const [first, second, third] = calls().map((call) => call[1]);
		expect(second).toBe(first);
		expect(third).not.toBe(first);
	});

	it("corrects a record with its revision number", async () => {
		open([record]);
		fireEvent.click(await screen.findByRole("button", { name: /Düzelt/ }));
		await screen.findByRole("option", { name: "Market" });
		expect(screen.getByLabelText("Tutar (TL)")).toHaveValue("80,00");
		fireEvent.change(screen.getByLabelText("Tutar (TL)"), {
			target: { value: "90" },
		});
		save();
		await waitFor(() =>
			expect(familyApi.updateFamilySpending).toHaveBeenCalledWith(
				"c-1",
				expect.objectContaining({ amount: "90.00", expectedRevisionNo: 2 }),
				expect.any(String),
			),
		);
	});

	it("cancels a record only after a second confirmation", async () => {
		open([record]);
		fireEvent.click(await screen.findByRole("button", { name: /İptal et/ }));
		expect(familyApi.voidFamilySpending).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: /Evet, iptal et/ }));
		await waitFor(() =>
			expect(familyApi.voidFamilySpending).toHaveBeenCalledWith(
				"c-1",
				2,
				expect.any(String),
			),
		);
	});
});
