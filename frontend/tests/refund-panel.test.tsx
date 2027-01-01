import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/api/errors";
import * as expensesApi from "../src/api/manual-expenses-api";
import * as api from "../src/api/refund-api";
import { RefundPanel } from "../src/components/refunds/RefundPanel";
import { getIstanbulCalendarDate } from "../src/lib/istanbul-date";

vi.mock("../src/api/refund-api");
vi.mock("../src/api/manual-expenses-api");

const today = getIstanbulCalendarDate().dateString;
const empty: api.PurchaseRefunds = {
	gross: "300.00",
	refunded: "0.00",
	net: "300.00",
	userShare: "300.00",
	netUserShare: "300.00",
	purchasedOn: "2026-06-05",
	people: [],
	refunds: [],
};
const shared: api.PurchaseRefunds = {
	...empty,
	userShare: "100.00",
	netUserShare: "100.00",
	people: [
		{ personId: "ada", share: "100.00", left: "100.00" },
		{ personId: "bora", share: "100.00", left: "100.00" },
	],
};
const one: api.PurchaseRefunds = {
	...shared,
	refunded: "60.00",
	net: "240.00",
	netUserShare: "80.00",
	refunds: [
		{
			id: "r-1",
			revisionNo: 1,
			occurredOn: "2026-07-10",
			amount: "60.00",
			userShare: "20.00",
			accountId: null,
			people: [
				{ personId: "ada", amount: "20.00", owed: "0.00" },
				{ personId: "bora", amount: "20.00", owed: "20.00" },
			],
		},
	],
};

function open(
	data: api.PurchaseRefunds = empty,
	purchaseKind: "CARD" | "MANUAL" = "CARD",
) {
	vi.mocked(api.fetchRefunds).mockResolvedValue(data);
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<RefundPanel
				purchaseKind={purchaseKind}
				purchaseId="p-1"
				names={{ ada: "Ada", bora: "Bora" }}
			/>
		</QueryClientProvider>,
	);
	return screen.findByRole("heading", { name: "İadeler" });
}
const choose = (label: string, value: string) =>
	fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = (name: string) =>
	fireEvent.click(screen.getByRole("button", { name }));
const sent = () => vi.mocked(api.recordRefund).mock.calls;

describe("refund panel", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		vi.mocked(expensesApi.fetchAllLedgerAccounts).mockResolvedValue([
			{
				accountId: "bank",
				name: "Banka",
				accountType: "ASSET",
				code: "USR_BANK",
				normalBalance: "DEBIT",
				currency: "TRY",
				archived: false,
			},
		] as never);
		vi.mocked(api.recordRefund).mockResolvedValue({} as never);
		vi.mocked(api.voidRefund).mockResolvedValue({} as never);
	});

	it("sends a part of a card purchase back to the card", async () => {
		await open();
		expect(
			screen.getByText(/geldiği ayın harcamasını azaltır/),
		).toBeInTheDocument();
		choose("İade tutarı (TL)", "1.00,50");
		press("İadeyi kaydet");
		expect(await screen.findByRole("alert")).toBeInTheDocument();
		expect(sent()).toHaveLength(0);
		choose("İade tutarı (TL)", "100,50");
		press("İadeyi kaydet");
		await waitFor(() =>
			expect(sent()[0]?.[0]).toEqual({
				purchaseKind: "CARD",
				purchaseId: "p-1",
				amount: "100.50",
				occurredOn: today,
			}),
		);
	});

	it("names the account when the money came into one", async () => {
		await open();
		choose("İade nereye geldi?", "ACCOUNT");
		choose("İade tutarı (TL)", "10");
		press("İadeyi kaydet");
		expect(await screen.findByText("Hesap seçin.")).toBeInTheDocument();
		await screen.findByRole("option", { name: "Banka" });
		choose("Hangi hesaba", "bank");
		press("İadeyi kaydet");
		await waitFor(() => expect(sent()[0]?.[0].accountId).toBe("bank"));
	});

	it("asks a cash expense for the account, without the card", async () => {
		await open(empty, "MANUAL");
		expect(screen.queryByLabelText("İade nereye geldi?")).toBeNull();
		expect(screen.getByLabelText("Hangi hesaba")).toBeInTheDocument();
	});

	it("sends the parts of a shared purchase only when they were written", async () => {
		await open(shared);
		expect(screen.getByText(/herkesin payı aynı oranda/i)).toBeInTheDocument();
		choose("İade tutarı (TL)", "90");
		fireEvent.click(screen.getByLabelText("Payları kendim yazacağım"));
		choose("Ada payı (TL)", "90");
		press("İadeyi kaydet");
		await waitFor(() =>
			expect(sent()[0]?.[0]).toMatchObject({
				amount: "90.00",
				shares: [{ personId: "ada", amount: "90.00" }],
			}),
		);
	});

	it("shows cost, refund and net cost, and undoes after a question", async () => {
		await open(one);
		const totals = screen.getByTestId("refund-totals");
		for (const text of ["₺300,00", "₺60,00", "₺240,00", "₺80,00"]) {
			expect(within(totals).getByText(text)).toBeInTheDocument();
		}
		expect(screen.getByText(/Bora ₺20,00.*borçlusun/)).toBeInTheDocument();
		press("Geri al: 10.07.2026 tarihli ₺60,00 iade");
		expect(api.voidRefund).not.toHaveBeenCalled();
		press("Evet, iadeyi geri al");
		await waitFor(() =>
			expect(vi.mocked(api.voidRefund).mock.calls[0]?.slice(0, 2)).toEqual([
				"r-1",
				1,
			]),
		);
	});

	it("says what a person paid only in part, and names the way back", async () => {
		await open({
			...one,
			refunds: one.refunds.map((r) => ({
				...r,
				people: [{ personId: "bora", amount: "20.00", owed: "5.00" }],
			})),
		});
		expect(
			screen.getByText(
				/Bora ₺20,00; ₺5,00 kısmını ödemişti, ona borçlusun; kalanı sana olan borcundan düşüldü/,
			),
		).toBeInTheDocument();
		press("Geri al: 10.07.2026 tarihli ₺60,00 iade");
		press("Vazgeç");
		expect(screen.queryByText("Evet, iadeyi geri al")).toBeNull();
	});

	it("has no form when everything came back", async () => {
		await open({ ...one, refunded: "300.00", net: "0.00" });
		expect(screen.queryByLabelText("İade tutarı (TL)")).toBeNull();
	});

	it("repeats a lost request with the same key", async () => {
		vi.mocked(api.recordRefund).mockRejectedValueOnce(
			new ApiError({ status: 0, code: "NETWORK_ERROR", message: "x" } as never),
		);
		await open();
		choose("İade tutarı (TL)", "10");
		press("İadeyi kaydet");
		fireEvent.click(await screen.findByRole("button", { name: "Tekrar dene" }));
		await waitFor(() => expect(sent()).toHaveLength(2));
		expect(sent()[1]).toEqual(sent()[0]);
	});
});
