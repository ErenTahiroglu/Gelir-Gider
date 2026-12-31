import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/api/errors";
import * as f7Api from "../src/api/f7-api";
import * as incomeApi from "../src/api/income-api";
import * as expensesApi from "../src/api/manual-expenses-api";
import { MidasSetupCard } from "../src/components/midas/MidasSetupCard";

vi.mock("../src/api/f7-api");
vi.mock("../src/api/income-api");
vi.mock("../src/api/manual-expenses-api");

const NAME = "Vakıf Bank Şube Hesabı";
const account = {
	accountId: "a1",
	code: "USR_X",
	name: NAME,
	accountType: "ASSET",
	normalBalance: "DEBIT",
	currency: "TRY",
	balance: "0.00",
	archived: false,
};
const create = () => vi.mocked(incomeApi.createProductLedgerAccount);
const submit = () =>
	fireEvent.click(screen.getByTestId("btn-create-account-submit"));
const nameField = () => screen.getByLabelText("Hesap Adı") as HTMLInputElement;

async function openAndType(name: string) {
	fireEvent.click(await screen.findByTestId("midas-create-account-btn"));
	fireEvent.change(nameField(), { target: { value: name } });
}

beforeEach(() => {
	vi.mocked(expensesApi.fetchAllLedgerAccounts)
		.mockResolvedValueOnce([])
		// biome-ignore lint/suspicious/noExplicitAny: partial DTO
		.mockResolvedValue([account] as any);
	// biome-ignore lint/suspicious/noExplicitAny: partial DTO
	create().mockResolvedValue(account as any);
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<MidasSetupCard />
		</QueryClientProvider>,
	);
});
afterEach(() => {
	cleanup();
	vi.resetAllMocks();
});

describe("Midas setup: create the asset account in place", () => {
	it("creates it from a name alone, preselects it and links nothing", async () => {
		await openAndType(NAME);
		expect(screen.queryByLabelText("Hesap Kodu (Takma Ad)")).toBeNull();
		submit();
		await waitFor(() =>
			expect(
				(screen.getByTestId("midas-ledger-account-select") as HTMLSelectElement)
					.value,
			).toBe("a1"),
		);
		const [body] = create().mock.calls[0] ?? [];
		expect(body).toMatchObject({ name: NAME, accountType: "ASSET" });
		expect(body?.code).toMatch(/^ASSET_VAKIF_BANK_SUBE_HESABI_[0-9A-F]{8}$/);
		expect(f7Api.setupMidasAccount).not.toHaveBeenCalled();
	});

	it("keeps the code within 60 characters", async () => {
		await openAndType("İ".repeat(100));
		submit();
		await waitFor(() => expect(create()).toHaveBeenCalled());
		expect(create().mock.calls[0]?.[0].code).toMatch(/^[A-Z0-9_]{1,60}$/);
	});

	it("retries an unknown outcome with the same code and a locked name", async () => {
		create().mockRejectedValueOnce(
			new ApiError({ status: 502, code: "INTERNAL_ERROR", message: "x" }),
		);
		await openAndType(NAME);
		submit();
		await screen.findByTestId("provision-uncertain");
		// The account may exist: the list behind the modal must be read again.
		expect(expensesApi.fetchAllLedgerAccounts).toHaveBeenCalledTimes(2);
		expect(nameField().disabled).toBe(true);
		submit();
		await waitFor(() => expect(create()).toHaveBeenCalledTimes(2));
		expect(create().mock.calls[1]).toEqual(create().mock.calls[0]);
	});
});
