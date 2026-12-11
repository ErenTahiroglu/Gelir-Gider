/**
 * G1-E Defect A: creating a cash/bank (ASSET) account from the income receipt
 * form. Regression tests for the nested <form> bug: the provisioning dialog was
 * rendered INSIDE the receipt <form>, so its submit also reached the outer form
 * (and, in a real browser, caused a native navigation instead of an API call).
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import type React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/api/errors";
import * as incomeApi from "../src/api/income-api";
import * as manualExpensesApi from "../src/api/manual-expenses-api";
import { IncomeReceiptForm } from "../src/components/income/IncomeReceiptForm";

vi.mock("../src/api/income-api");
vi.mock("../src/api/manual-expenses-api");

const mockNavigate = vi.fn();
vi.mock("@tanstack/react-router", () => ({
	Link: ({
		children,
		to,
		...props
	}: React.AnchorHTMLAttributes<HTMLAnchorElement> & { to?: string }) => (
		<a href={to} {...props}>
			{children}
		</a>
	),
	useNavigate: () => mockNavigate,
	useParams: () => ({}),
	useSearch: () => ({}),
}));

const newAsset = {
	id: "acc-asset-new",
	accountId: "acc-asset-new",
	code: "USR_KASA_TEST",
	name: "Kasa Test",
	accountType: "ASSET" as const,
	normalBalance: "DEBIT" as const,
	currency: "TRY",
	balance: "0.00",
	archived: false,
	createdAt: "2026-12-11T00:00:00.000Z",
	updatedAt: "2026-12-11T00:00:00.000Z",
};

function wrap(ui: React.ReactElement) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
	);
}

function openModalAndFill(code: string, name: string) {
	fireEvent.click(screen.getByRole("button", { name: /Hesap Oluştur/i }));
	fireEvent.change(screen.getByLabelText(/Hesap Kodu/i), {
		target: { value: code },
	});
	fireEvent.change(screen.getByLabelText(/Hesap Adı/i), {
		target: { value: name },
	});
}

describe("G1-E Defect A: asset account provisioning from the receipt form", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(incomeApi.fetchAllActiveIncomeSources).mockResolvedValue([]);
		// clean initial state: no accounts yet
		vi.mocked(manualExpensesApi.fetchAllLedgerAccounts).mockResolvedValue([]);
	});
	afterEach(() => cleanup());

	it("never renders a <form> inside another <form> while the dialog is open", async () => {
		const { container } = wrap(<IncomeReceiptForm />);
		await waitFor(() =>
			expect(
				screen.getByRole("button", { name: /Hesap Oluştur/i }),
			).toBeDefined(),
		);
		fireEvent.click(screen.getByRole("button", { name: /Hesap Oluştur/i }));
		expect(screen.getByTestId("btn-create-account-submit")).toBeDefined();
		expect(container.querySelector("form form")).toBeNull();
		expect(
			screen
				.getByTestId("btn-create-account-submit")
				.closest("form")
				?.parentElement?.closest("form") ?? null,
		).toBeNull();
	});

	it("creates the account with one correct API request, does not submit the receipt form, and makes the account selectable", async () => {
		vi.mocked(incomeApi.createProductLedgerAccount).mockResolvedValue(newAsset);
		wrap(<IncomeReceiptForm />);
		await waitFor(() =>
			expect(
				screen.getByRole("button", { name: /Hesap Oluştur/i }),
			).toBeDefined(),
		);
		// after creation the account list is refetched and contains the new account
		vi.mocked(manualExpensesApi.fetchAllLedgerAccounts).mockResolvedValue([
			newAsset,
		]);

		openModalAndFill("KASA_TEST", "Kasa Test");
		fireEvent.click(screen.getByTestId("btn-create-account-submit"));

		await waitFor(() =>
			expect(incomeApi.createProductLedgerAccount).toHaveBeenCalledTimes(1),
		);
		expect(incomeApi.createProductLedgerAccount).toHaveBeenCalledWith({
			code: "KASA_TEST",
			name: "Kasa Test",
			accountType: "ASSET",
		});
		// the outer receipt form must NOT have been submitted or validated
		expect(incomeApi.createIncomeReceipt).not.toHaveBeenCalled();
		expect(screen.queryByText(/Lütfen bir gelir kaynağı seçin/i)).toBeNull();
		// dialog closes; account is now available and selected in the dependent field
		await waitFor(() =>
			expect(screen.queryByTestId("btn-create-account-submit")).toBeNull(),
		);
		await waitFor(() => {
			const select = screen.getByLabelText(/Yatan Hesap/i) as HTMLSelectElement;
			expect(select.value).toBe("acc-asset-new");
			expect([...select.options].some((o) => o.value === "acc-asset-new")).toBe(
				true,
			);
		});
	});

	it("shows a clear error for invalid input and sends no request", async () => {
		wrap(<IncomeReceiptForm />);
		await waitFor(() =>
			expect(
				screen.getByRole("button", { name: /Hesap Oluştur/i }),
			).toBeDefined(),
		);
		openModalAndFill("KASA_TEST", "x".repeat(101));
		fireEvent.click(screen.getByTestId("btn-create-account-submit"));
		await waitFor(() =>
			expect(screen.getByText(/Hesap adı 1-100 karakter/i)).toBeDefined(),
		);
		expect(incomeApi.createProductLedgerAccount).not.toHaveBeenCalled();
		expect(screen.queryByText(/Lütfen bir gelir kaynağı seçin/i)).toBeNull();
	});

	it("shows the server's rejection and keeps the dialog open", async () => {
		vi.mocked(incomeApi.createProductLedgerAccount).mockRejectedValue(
			new ApiError({
				status: 409,
				code: "LEDGER_ACCOUNT_CODE_CONFLICT",
				message: "kod kullanımda",
			}),
		);
		wrap(<IncomeReceiptForm />);
		await waitFor(() =>
			expect(
				screen.getByRole("button", { name: /Hesap Oluştur/i }),
			).toBeDefined(),
		);
		openModalAndFill("KASA_TEST", "Kasa Test");
		fireEvent.click(screen.getByTestId("btn-create-account-submit"));
		await waitFor(() => expect(screen.getByRole("alert")).toBeDefined());
		expect(screen.getByRole("alert").textContent).not.toMatch(/beklenmeyen/i);
		expect(screen.getByTestId("btn-create-account-submit")).toBeDefined();
	});

	it("a double click creates only one account request", async () => {
		let resolve!: (v: typeof newAsset) => void;
		vi.mocked(incomeApi.createProductLedgerAccount).mockReturnValue(
			new Promise((r) => {
				resolve = r;
			}),
		);
		wrap(<IncomeReceiptForm />);
		await waitFor(() =>
			expect(
				screen.getByRole("button", { name: /Hesap Oluştur/i }),
			).toBeDefined(),
		);
		openModalAndFill("KASA_TEST", "Kasa Test");
		const btn = screen.getByTestId("btn-create-account-submit");
		fireEvent.click(btn);
		fireEvent.click(btn);
		fireEvent.click(btn);
		resolve(newAsset);
		await waitFor(() =>
			expect(incomeApi.createProductLedgerAccount).toHaveBeenCalledTimes(1),
		);
	});
});
