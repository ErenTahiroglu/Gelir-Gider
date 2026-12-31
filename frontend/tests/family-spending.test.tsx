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
	beneficiaryName: null,
	fundingSource: "FAMILY_DIRECT",
	instrumentLabel: null,
	repaid: "0.00",
};
const forFriend = {
	...record,
	beneficiary: "OTHER",
	beneficiaryName: "Deniz",
	repaid: "30.00",
};
const received = {
	entryId: "m-1",
	revisionNo: 1,
	kind: "REPAYMENT",
	consumptionId: "c-1",
	route: "VIA_OWNER",
	occurredOn: "2026-06-02",
	amount: "30.00",
	assetAccountId: "acc-bank",
	note: null,
};

function open(records: unknown[] = [], familyMoney: unknown[] = []) {
	vi.mocked(familyApi.fetchFamilySpending).mockResolvedValue({
		records,
		coverageStartDate: records.length ? "2026-06-01" : null,
		familyMoney,
		heldForFamily: familyMoney.length ? "30.00" : "0.00",
	} as never);
	openPage();
}

function openPage() {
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
		vi.mocked(expensesApi.fetchAllLedgerAccounts).mockResolvedValue([
			{
				accountId: "acc-bank",
				code: "USR_BANK",
				name: "Banka",
				accountType: "ASSET",
				normalBalance: "DEBIT",
				currency: "TRY",
				archived: false,
			},
			{
				accountId: "acc-inc",
				code: "USR_INC",
				name: "Maaş",
				accountType: "INCOME",
				normalBalance: "DEBIT",
				currency: "TRY",
				archived: false,
			},
			{
				accountId: "acc-sys",
				code: "PRCV_1",
				name: "Alacak",
				accountType: "ASSET",
				normalBalance: "DEBIT",
				currency: "TRY",
				archived: false,
			},
		] as never);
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

	it("does not say that the days after the first record are complete", async () => {
		open([record]);
		expect(
			await screen.findByText(/yalnız girdiğiniz harcamalar/),
		).toBeInTheDocument();
	});

	it("records a purchase for another person, with a name", async () => {
		open();
		await fill("100");
		fireEvent.change(screen.getByLabelText("Kimin için"), {
			target: { value: "OTHER" },
		});
		fireEvent.change(screen.getByLabelText("Kişi (isteğe bağlı)"), {
			target: { value: " Deniz " },
		});
		save();
		await waitFor(() => expect(calls()).toHaveLength(1));
		expect(calls()[0]?.[0]).toMatchObject({
			beneficiary: "OTHER",
			beneficiaryName: "Deniz",
		});
	});

	it("records a repayment that came through the owner's account", async () => {
		open([forFriend], [received]);
		expect(await screen.findByText(/Deniz için/)).toHaveTextContent(
			"kalan ₺50,00",
		);
		fireEvent.click(screen.getByRole("button", { name: /Geri ödeme ekle/ }));
		// The whole open amount is offered.
		expect(screen.getByLabelText("Geri ödenen tutar (TL)")).toHaveValue(
			"50,00",
		);
		fireEvent.change(screen.getByLabelText("Nasıl ödendi"), {
			target: { value: "VIA_OWNER" },
		});
		const account = await screen.findByLabelText("Hangi hesaba geldi");
		await screen.findByRole("option", { name: "Banka" });
		// Only accounts that hold the owner's money.
		expect(account.querySelectorAll("option")).toHaveLength(2);
		fireEvent.click(
			screen.getByRole("button", { name: "Geri ödemeyi kaydet" }),
		);
		expect(await screen.findByRole("alert")).toHaveTextContent("Hesap seçin");
		fireEvent.change(account, { target: { value: "acc-bank" } });
		fireEvent.click(
			screen.getByRole("button", { name: "Geri ödemeyi kaydet" }),
		);
		await waitFor(() =>
			expect(familyApi.recordFamilyMoney).toHaveBeenCalledWith(
				{
					kind: "REPAYMENT",
					consumptionId: "c-1",
					route: "VIA_OWNER",
					occurredOn: getIstanbulCalendarDate().dateString,
					amount: "50.00",
					assetAccountId: "acc-bank",
				},
				expect.any(String),
			),
		);
	});

	it("does not say there is no record above a purchase for someone else", async () => {
		vi.mocked(familyApi.fetchFamilySpending).mockResolvedValue({
			records: [forFriend],
			coverageStartDate: null,
			familyMoney: [],
			heldForFamily: "0.00",
		} as never);
		openPage();
		expect(
			await screen.findByText(/Sizin için kayıtlı harcama yok/),
		).toBeInTheDocument();
		expect(screen.queryByText(/Henüz kayıt yok/)).toBeNull();
	});

	it("keeps a half-typed purchase when a repayment form is closed", async () => {
		open([forFriend]);
		await fill("10");
		fireEvent.click(screen.getByRole("button", { name: /Geri ödeme ekle/ }));
		fireEvent.click(screen.getByRole("button", { name: "Vazgeç" }));
		expect(screen.queryByLabelText("Geri ödenen tutar (TL)")).toBeNull();
		expect(screen.getByLabelText("Tutar (TL)")).toHaveValue("10");
	});

	it("shows money held for the family and hands it over", async () => {
		open([forFriend], [received]);
		expect(
			await screen.findByText(/Aileye ait, sizde duran para/),
		).toHaveTextContent("₺30,00");
		fireEvent.click(
			screen.getByRole("button", { name: "Aileye verdiğimi kaydet" }),
		);
		await screen.findByRole("option", { name: "Banka" });
		fireEvent.change(screen.getByLabelText("Hangi hesaptan verildi"), {
			target: { value: "acc-bank" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Kaydı tamamla" }));
		await waitFor(() =>
			expect(familyApi.recordFamilyMoney).toHaveBeenCalledWith(
				{
					kind: "HANDOVER",
					occurredOn: getIstanbulCalendarDate().dateString,
					amount: "30.00",
					assetAccountId: "acc-bank",
				},
				expect.any(String),
			),
		);
	});

	it("withdraws a money entry only after a second confirmation", async () => {
		open([forFriend], [received]);
		fireEvent.click(
			await screen.findByRole("button", { name: /Geri al: 2026-06-02/ }),
		);
		expect(familyApi.voidFamilyMoney).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Evet, geri al" }));
		await waitFor(() =>
			expect(familyApi.voidFamilyMoney).toHaveBeenCalledWith(
				"m-1",
				1,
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
