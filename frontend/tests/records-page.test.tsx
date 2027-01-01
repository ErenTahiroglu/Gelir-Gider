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
import "../src/api/domain-errors";
import type { ProductIncomeSourceItem } from "../src/api/income-types";
import * as expensesApi from "../src/api/manual-expenses-api";
import * as api from "../src/api/records-api";
import { IncomeSourceCorrection } from "../src/components/income/IncomeSourceCorrection";
import { RecordsPage } from "../src/components/records/RecordsPage";

vi.mock("../src/api/records-api");
vi.mock("../src/api/manual-expenses-api");

const account = (accountId: string, name: string, balance: string) => ({
	accountId,
	name,
	accountType: "ASSET",
	code: `USR_${accountId}`,
	normalBalance: "DEBIT",
	currency: "TRY",
	archived: false,
	balance,
});
const category = (id: string, name: string, status = "ACTIVE") => ({
	id,
	name,
	defaultBudgetCategory: "ASK",
	status,
	sortOrder: 0,
});
const show = (node: React.ReactNode) =>
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			{node}
		</QueryClientProvider>,
	);
const press = (
	name: string,
	within_ = screen as Pick<typeof screen, "getByRole">,
) => fireEvent.click(within_.getByRole("button", { name }));
const type = (label: string, value: string) =>
	fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeEach(() => {
	vi.resetAllMocks();
	vi.mocked(expensesApi.fetchAllLedgerAccounts).mockResolvedValue([
		account("bank", "Banka", "120.00"),
		account("old", "Eski hesap", "0.00"),
	] as never);
	vi.mocked(expensesApi.fetchSpendingCategories).mockResolvedValue({
		categories: [
			category("c-1", "Market"),
			category("c-2", "Kapalı", "ARCHIVED"),
		],
	} as never);
});

describe("accounts and categories page", () => {
	it("renames an account", async () => {
		show(<RecordsPage />);
		await screen.findByText("Banka");
		press("Düzenle: Banka");
		type("Yeni ad", " Maaş hesabı ");
		press("Kaydet");
		await waitFor(() =>
			expect(api.renameMoneyAccount).toHaveBeenCalledWith(
				"bank",
				"Maaş hesabı",
			),
		);
		expect(await screen.findByRole("status")).toHaveTextContent("Kaydedildi");
	});

	it("offers to archive only an account without money, and asks first", async () => {
		show(<RecordsPage />);
		await screen.findByText("Eski hesap");
		expect(screen.queryByRole("button", { name: "Arşivle: Banka" })).toBeNull();
		press("Arşivle: Eski hesap");
		expect(api.archiveMoneyAccount).not.toHaveBeenCalled();
		expect(screen.getByText(/geri açılmaz/)).toBeInTheDocument();
		press("Evet, arşivle");
		await waitFor(() =>
			expect(api.archiveMoneyAccount).toHaveBeenCalledWith("old"),
		);
	});

	it("shows the reason of a refused archive", async () => {
		vi.mocked(api.archiveMoneyAccount).mockRejectedValue(
			new ApiError({
				status: 409,
				code: "LEDGER_ACCOUNT_IN_USE",
				message: "x",
			} as never),
		);
		show(<RecordsPage />);
		await screen.findByText("Eski hesap");
		press("Arşivle: Eski hesap");
		press("Evet, arşivle");
		expect(await screen.findByRole("alert")).toBeInTheDocument();
	});

	it("keeps the buttons of an account that got money in the meantime", async () => {
		vi.mocked(api.archiveMoneyAccount).mockImplementation(async () => {
			vi.mocked(expensesApi.fetchAllLedgerAccounts).mockResolvedValue([
				account("old", "Eski hesap", "5.00"),
			] as never);
			throw new ApiError({
				status: 409,
				code: "LEDGER_ACCOUNT_HAS_BALANCE",
				message: "x",
			} as never);
		});
		show(<RecordsPage />);
		await screen.findByText("Eski hesap");
		press("Arşivle: Eski hesap");
		press("Evet, arşivle");
		expect(
			await screen.findByRole("button", { name: "Düzenle: Eski hesap" }),
		).toBeEnabled();
	});

	it("moves the focus into the form and back to its button", async () => {
		show(<RecordsPage />);
		await screen.findByText("Banka");
		press("Düzenle: Banka");
		expect(document.activeElement).toBe(screen.getByLabelText("Yeni ad"));
		press("Vazgeç");
		expect(document.activeElement).toBe(
			screen.getByRole("button", { name: "Düzenle: Banka" }),
		);
		press("Arşivle: Eski hesap");
		expect(document.activeElement).toBe(
			screen.getByRole("button", { name: "Evet, arşivle" }),
		);
	});

	it("adds, corrects and archives a category", async () => {
		show(<RecordsPage />);
		await screen.findByText("Market");
		expect(screen.queryByText("Kapalı")).toBeNull();
		const section = within(
			screen.getByRole("region", { name: "Harcama kategorileri" }),
		);
		type("Yeni kategorinin adı", "Evcil hayvan");
		press("Ekle", section);
		await waitFor(() =>
			expect(api.createCategory).toHaveBeenCalledWith({
				name: "Evcil hayvan",
				defaultBudgetCategory: "ASK",
			}),
		);
		await waitFor(() =>
			expect(screen.getByLabelText("Yeni kategorinin adı")).toHaveValue(""),
		);

		press("Düzenle: Market");
		type("Yeni ad", "Pazar");
		type("Türü", "MANDATORY_EXPENSE");
		press("Kaydet");
		await waitFor(() =>
			expect(api.updateCategory).toHaveBeenCalledWith("c-1", {
				name: "Pazar",
				defaultBudgetCategory: "MANDATORY_EXPENSE",
			}),
		);
		await waitFor(() => expect(screen.queryByLabelText("Yeni ad")).toBeNull());

		press("Arşivle: Market");
		press("Evet, arşivle");
		await waitFor(() =>
			expect(api.archiveCategory).toHaveBeenCalledWith("c-1"),
		);
	});

	it("offers a new category again when the open one is gone", async () => {
		vi.mocked(api.updateCategory).mockImplementation(async () => {
			vi.mocked(expensesApi.fetchSpendingCategories).mockResolvedValue({
				categories: [category("c-1", "Market", "ARCHIVED")],
			} as never);
			throw new ApiError({
				status: 409,
				code: "SPENDING_CATEGORY_ARCHIVED",
				message: "x",
			} as never);
		});
		show(<RecordsPage />);
		await screen.findByText("Market");
		press("Düzenle: Market");
		press("Kaydet");
		expect(
			await screen.findByLabelText("Yeni kategorinin adı"),
		).toBeInTheDocument();
	});

	it("does not send an empty name", async () => {
		show(<RecordsPage />);
		await screen.findByText("Banka");
		press("Düzenle: Banka");
		type("Yeni ad", "  ");
		press("Kaydet");
		expect(screen.getByRole("alert")).toHaveTextContent("Ad yazın.");
		expect(api.renameMoneyAccount).not.toHaveBeenCalled();
	});

	it("keeps the same request when the outcome is unknown", async () => {
		vi.mocked(api.renameMoneyAccount).mockRejectedValueOnce(
			new TypeError("network"),
		);
		show(<RecordsPage />);
		await screen.findByText("Banka");
		press("Düzenle: Banka");
		type("Yeni ad", "B");
		press("Kaydet");
		await screen.findByRole("button", { name: "Tekrar dene" });
		expect(screen.getByLabelText("Yeni ad")).toBeDisabled();
		press("Tekrar dene");
		await waitFor(() =>
			expect(vi.mocked(api.renameMoneyAccount).mock.calls).toEqual([
				["bank", "B"],
				["bank", "B"],
			]),
		);
	});
});

describe("income source correction", () => {
	const source = {
		sourceId: "s-1",
		name: "Maas",
		referenceMethod: "FIXED_MONTHLY",
		expectedMonthlyAmount: "1000.00",
	} as ProductIncomeSourceItem;

	it("corrects the name and the amount", async () => {
		const close = vi.fn();
		show(<IncomeSourceCorrection source={source} onClose={close} />);
		type("Kaynak adı", "Maaş");
		type("Beklenen aylık tutar (TL)", "1.250,50");
		press("Kaydet");
		await waitFor(() =>
			expect(api.correctIncomeSource).toHaveBeenCalledWith("s-1", {
				name: "Maaş",
				expectedMonthlyAmount: "1250.50",
			}),
		);
		await waitFor(() => expect(close).toHaveBeenCalled());
	});

	it("sends no amount for a source that is calculated from receipts", async () => {
		show(
			<IncomeSourceCorrection
				source={{
					...source,
					referenceMethod: "ROLLING_MEDIAN",
					expectedMonthlyAmount: null,
				}}
				onClose={vi.fn()}
			/>,
		);
		expect(screen.queryByLabelText("Beklenen aylık tutar (TL)")).toBeNull();
		press("Kaydet");
		await waitFor(() =>
			expect(api.correctIncomeSource).toHaveBeenCalledWith("s-1", {
				name: "Maas",
				expectedMonthlyAmount: null,
			}),
		);
	});

	it("may leave the amount empty only when the amount is not in the reference income", async () => {
		show(
			<IncomeSourceCorrection
				source={{ ...source, referenceMethod: "EXCLUDED" }}
				onClose={vi.fn()}
			/>,
		);
		type("Beklenen aylık tutar (TL)", "");
		press("Kaydet");
		await waitFor(() =>
			expect(api.correctIncomeSource).toHaveBeenCalledWith("s-1", {
				name: "Maas",
				expectedMonthlyAmount: null,
			}),
		);
	});
});
