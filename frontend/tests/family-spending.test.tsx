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
	});

	it("asks for the budget type when the category does not fix it", async () => {
		open();
		await fill("10", "cat-gift");
		save();
		expect(await screen.findByRole("alert")).toHaveTextContent("bütçe türü");
		expect(calls()).toHaveLength(0);
	});

	// The shapes apiFetch produces when the server may have stored the write.
	it.each([
		["a lost connection", 0, "NETWORK_ERROR"],
		["an unreadable success", 201, "UNPARSEABLE_RESPONSE"],
		["a server failure", 500, "INTERNAL_ERROR"],
	])(
		"after %s only the identical write can be sent",
		async (_n, status, code) => {
			vi.mocked(familyApi.createFamilySpending)
				.mockRejectedValueOnce(new ApiError({ status, code, message: "x" }))
				.mockResolvedValueOnce({} as never);
			open([record]);
			await fill("10");
			save();
			const retry = await screen.findByRole("button", { name: "Tekrar dene" });
			expect(screen.getByLabelText("Tutar (TL)")).toBeDisabled();
			expect(screen.getByRole("button", { name: /Düzelt/ })).toBeDisabled();
			expect(screen.getByRole("button", { name: /İptal et/ })).toBeDisabled();
			fireEvent.click(retry);
			await waitFor(() => expect(calls()).toHaveLength(2));
			expect(calls()[1]).toEqual(calls()[0]);
			await waitFor(() =>
				expect(screen.getByLabelText("Tutar (TL)")).not.toBeDisabled(),
			);
		},
	);

	it("a rejection leaves the form open and the next write is new", async () => {
		vi.mocked(familyApi.createFamilySpending)
			.mockRejectedValueOnce(
				new ApiError({ status: 409, code: "X", message: "Reddedildi" }),
			)
			.mockResolvedValueOnce({} as never);
		open();
		await fill("10");
		save();
		await screen.findByRole("alert");
		expect(screen.queryByRole("button", { name: "Tekrar dene" })).toBeNull();
		// The list is read again, for a revision that changed elsewhere.
		await waitFor(() =>
			expect(familyApi.fetchFamilySpending).toHaveBeenCalledTimes(2),
		);
		save();
		await waitFor(() => expect(calls()).toHaveLength(2));
		expect(calls()[1]?.[1]).not.toBe(calls()[0]?.[1]);
	});

	it("an unknown outcome is left only after the list was read again", async () => {
		vi.mocked(familyApi.createFamilySpending).mockRejectedValueOnce(
			new ApiError({ status: 0, code: "NETWORK_ERROR", message: "x" }),
		);
		open();
		await fill("10");
		save();
		const check = await screen.findByRole("button", {
			name: "Listeyi kontrol et",
		});
		vi.mocked(familyApi.fetchFamilySpending).mockRejectedValueOnce(
			new Error("offline"),
		);
		fireEvent.click(check);
		await waitFor(() =>
			expect(familyApi.fetchFamilySpending).toHaveBeenCalledTimes(2),
		);
		expect(screen.getByLabelText("Tutar (TL)")).toBeDisabled();
		fireEvent.click(check);
		await waitFor(() =>
			expect(screen.getByLabelText("Tutar (TL)")).not.toBeDisabled(),
		);
		// Emptied, so that the same purchase is not saved again by habit.
		expect(screen.getByLabelText("Tutar (TL)")).toHaveValue("");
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
