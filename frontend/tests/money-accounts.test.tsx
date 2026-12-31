import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/api/errors";
import * as incomeApi from "../src/api/income-api";
import { NewMoneyAccount } from "../src/components/common/NewMoneyAccount";
import { isMoneyAccount } from "../src/lib/money-account";

vi.mock("../src/api/income-api");

const account = {
	accountId: "a",
	code: "USR_CASH",
	name: "Kasa",
	accountType: "ASSET" as const,
	normalBalance: "DEBIT" as const,
	currency: "TRY",
	archived: false,
	balance: "0.00",
};

describe("which accounts hold the owner's money", () => {
	it.each([
		["the owner's account", {}, true],
		["what a person owes", { code: "PRCV_AB12" }, false],
		["money in investments", { code: "SYS_LONG_TERM_EXTERNAL_COST" }, false],
		["an income account", { accountType: "INCOME" }, false],
		["an archived account", { archived: true }, false],
		["another currency", { currency: "USD" }, false],
	])("%s", (_, over, expected) => {
		expect(isMoneyAccount({ ...account, ...over } as never)).toBe(expected);
	});

	it("is decided in one place only", () => {
		const root = join(process.cwd(), "frontend/src/components");
		const own = readdirSync(root, { recursive: true, encoding: "utf8" })
			.filter((file) => file.endsWith(".tsx"))
			.filter((file) =>
				/accountType\s*[!=]==\s*"ASSET"/.test(
					readFileSync(join(root, file), "utf8"),
				),
			);
		expect(own).toEqual([]);
	});
});

describe("a new account where one is needed", () => {
	const created = vi.fn();
	const submitted = vi.fn((e: { preventDefault: () => void }) =>
		e.preventDefault(),
	);
	beforeEach(() => {
		vi.resetAllMocks();
		render(
			<QueryClientProvider client={new QueryClient()}>
				<form onSubmit={submitted}>
					<NewMoneyAccount onCreated={created} />
				</form>
			</QueryClientProvider>,
		);
		fireEvent.click(screen.getByRole("button", { name: "Yeni hesap ekle" }));
	});
	const name = () => screen.getByLabelText("Yeni hesabın adı");

	it("is created by its name and handed to the form around it", async () => {
		vi.mocked(incomeApi.createProductLedgerAccount).mockResolvedValue({
			accountId: "new",
		} as never);
		fireEvent.change(name(), { target: { value: " Cüzdan " } });
		fireEvent.keyDown(name(), { key: "Enter" });
		await waitFor(() => expect(created).toHaveBeenCalledWith("new"));
		expect(incomeApi.createProductLedgerAccount).toHaveBeenCalledWith({
			code: expect.stringMatching(/^ASSET_CUZDAN_[0-9A-F]{8}$/),
			name: "Cüzdan",
			accountType: "ASSET",
		});
		expect(submitted).not.toHaveBeenCalled();
		expect(screen.queryByLabelText("Yeni hesabın adı")).toBeNull();
	});

	it("can be sent again after a lost answer", async () => {
		vi.mocked(incomeApi.createProductLedgerAccount)
			.mockRejectedValueOnce(
				new ApiError({ status: 0, code: "NETWORK_ERROR", message: "" }),
			)
			.mockResolvedValue({ accountId: "new" } as never);
		fireEvent.change(name(), { target: { value: "Cüzdan" } });
		fireEvent.click(screen.getByRole("button", { name: "Ekle" }));
		expect(await screen.findByRole("alert")).toHaveTextContent(/tekrar/i);
		fireEvent.click(screen.getByRole("button", { name: "Ekle" }));
		await waitFor(() => expect(created).toHaveBeenCalledWith("new"));
		const { calls } = vi.mocked(incomeApi.createProductLedgerAccount).mock;
		expect(calls[1]).toEqual(calls[0]);
	});

	it("needs a name", () => {
		fireEvent.click(screen.getByRole("button", { name: "Ekle" }));
		expect(screen.getByRole("alert")).toBeInTheDocument();
		expect(incomeApi.createProductLedgerAccount).not.toHaveBeenCalled();
	});
});
