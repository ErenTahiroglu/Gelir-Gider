import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/api/errors";
import * as expensesApi from "../src/api/manual-expenses-api";
import "../src/api/domain-errors";
import * as api from "../src/api/own-money-api";
import { OwnMoneyCard } from "../src/components/midas/OwnMoneyCard";
import { getIstanbulCalendarDate } from "../src/lib/istanbul-date";

vi.mock("../src/api/own-money-api");
vi.mock("../src/api/manual-expenses-api");

const account = (accountId: string, name: string, accountType = "ASSET") => ({
	accountId,
	name,
	accountType,
	code: `USR_${accountId}`,
	normalBalance: "DEBIT",
	currency: "TRY",
	archived: false,
});
const opening = {
	id: "o-1",
	revisionNo: 1,
	kind: "OPENING",
	accountId: "bank",
	toAccountId: null,
	occurredOn: "2026-06-01",
	amount: "1000.00",
	note: null,
};
const today = getIstanbulCalendarDate().dateString;

function open(items: unknown[] = []) {
	vi.mocked(api.fetchOwnMoney).mockResolvedValue({ items } as never);
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<OwnMoneyCard />
		</QueryClientProvider>,
	);
}
const choose = (label: string, value: string) =>
	fireEvent.change(screen.getByLabelText(label), { target: { value } });
const save = () =>
	fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));

describe("own money card", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		vi.mocked(expensesApi.fetchAllLedgerAccounts).mockResolvedValue([
			account("bank", "Banka"),
			account("cash", "Nakit"),
			account("inc", "Maaş", "INCOME"),
		] as never);
	});

	it("records a move between two of the money accounts", async () => {
		open();
		await screen.findAllByRole("option", { name: "Banka" });
		expect(screen.queryByRole("option", { name: "Maaş" })).toBeNull();
		choose("Hangi hesaptan", "bank");
		choose("Hangi hesaba", "cash");
		choose("Tutar (TL)", "1.250,50");
		save();
		await waitFor(() =>
			expect(vi.mocked(api.recordOwnMoney).mock.calls[0]?.[0]).toEqual({
				kind: "TRANSFER",
				accountId: "bank",
				toAccountId: "cash",
				occurredOn: today,
				amount: "1250.50",
			}),
		);
	});

	it("records an account that started with nothing, but no move of nothing", async () => {
		open();
		await screen.findAllByRole("option", { name: "Banka" });
		choose("Hangi hesaptan", "bank");
		choose("Hangi hesaba", "cash");
		choose("Tutar (TL)", "0");
		save();
		expect(await screen.findByRole("alert")).toBeInTheDocument();
		expect(api.recordOwnMoney).not.toHaveBeenCalled();
		choose("Kayıt türü", "OPENING");
		choose("Gün başındaki bakiye (TL)", "0,00");
		save();
		await waitFor(() =>
			expect(vi.mocked(api.recordOwnMoney).mock.calls[0]?.[0]).toMatchObject({
				kind: "OPENING",
				amount: "0.00",
			}),
		);
	});

	it("records an opening balance, without a second account", async () => {
		open();
		await screen.findAllByRole("option", { name: "Banka" });
		choose("Kayıt türü", "OPENING");
		expect(screen.queryByLabelText("Hangi hesaba")).toBeNull();
		choose("Hangi hesap", "bank");
		choose("Gün başındaki bakiye (TL)", "1000");
		save();
		await waitFor(() =>
			expect(vi.mocked(api.recordOwnMoney).mock.calls[0]?.[0]).toEqual({
				kind: "OPENING",
				accountId: "bank",
				occurredOn: today,
				amount: "1000.00",
			}),
		);
	});

	it("does not send a move to the same account", async () => {
		open();
		await screen.findAllByRole("option", { name: "Banka" });
		choose("Hangi hesaptan", "bank");
		choose("Hangi hesaba", "bank");
		choose("Tutar (TL)", "10");
		save();
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"İki farklı hesap seçin.",
		);
		expect(api.recordOwnMoney).not.toHaveBeenCalled();
	});

	it("shows a refusal in words and withdraws after a second click", async () => {
		vi.mocked(api.voidOwnMoney).mockRejectedValueOnce(
			new ApiError({
				status: 409,
				code: "OWN_MONEY_ACCOUNT_SHORT",
				message: "x",
			}),
		);
		open([opening]);
		fireEvent.click(
			await screen.findByRole("button", {
				name: "Geri al: 2026-06-01 Açılış bakiyesi, Banka",
			}),
		);
		expect(api.voidOwnMoney).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Evet, geri al" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("ayrılmış");
		expect(vi.mocked(api.voidOwnMoney).mock.calls[0]?.slice(0, 2)).toEqual([
			"o-1",
			1,
		]);
	});
});
