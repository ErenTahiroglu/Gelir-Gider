/** After a server error nobody knows if the record was stored. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiPost, onWrite } from "../src/api/client";
import { ApiError, isNetworkUncertainError } from "../src/api/errors";
import * as f7Api from "../src/api/f7-api";
import { ManualExpenseForm } from "../src/components/manual-expenses/ManualExpenseForm";
import { ReserveTransferModal } from "../src/components/midas/ReserveTransferModal";

const failure = (status: number) =>
	new ApiError({ status, code: "INTERNAL_ERROR", message: "x" });
const show = (page: React.ReactNode) =>
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			{page}
		</QueryClientProvider>,
	);

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("an answer that does not say if the record exists", () => {
	it.each([
		[500, true],
		[502, true],
		[503, true],
		[408, true],
		[400, false],
		[404, false],
		[409, false],
	])("status %i: %s", (status, unknown) => {
		expect(isNetworkUncertainError(failure(status))).toBe(unknown);
	});

	it("lets every screen read again", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(new Response("{}", { status: 500 })),
		);
		const read = vi.fn();
		const stop = onWrite(read);
		await expect(apiPost("/x", {})).rejects.toThrow();
		stop();
		expect(read).toHaveBeenCalledTimes(1);
	});

	it("a transfer is sent again with the same key and body", async () => {
		const send = vi
			.spyOn(f7Api, "createMidasTransfer")
			.mockRejectedValueOnce(failure(500))
			.mockResolvedValueOnce({} as never);
		show(
			<ReserveTransferModal
				isOpen
				mode="allocate"
				reserveBucket={
					{
						bucketId: "b",
						name: "Acil Durum",
						bucketType: "EMERGENCY_FUND",
						balance: "0.00",
					} as never
				}
				midasAccountId="m"
				unallocatedBalance="100.00"
				onClose={vi.fn()}
			/>,
		);
		fireEvent.change(screen.getByLabelText(/Eklenecek Tutar/), {
			target: { value: "10,00" },
		});
		fireEvent.submit(screen.getByTestId("reserve-transfer-form"));
		fireEvent.click(await screen.findByTestId("retry-uncertain-btn"));
		await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
		expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
	});

	it("an expense is sent again with the same key and body", async () => {
		const sent: [string | null, unknown][] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
				if (url.includes("/manual-expenses") && init?.method === "POST") {
					sent.push([
						new Headers(init.headers).get("Idempotency-Key"),
						init.body,
					]);
					return sent.length === 1
						? new Response("{}", { status: 500 })
						: Response.json({ transactionId: "t", revisionNo: 1 });
				}
				return Response.json(
					url.includes("/ledger/accounts")
						? {
								accounts: [
									{
										accountId: "acc-1",
										code: "USR_CASH",
										normalBalance: "DEBIT",
										balance: "0.00",
										name: "Cüzdan",
										accountType: "ASSET",
										currency: "TRY",
										archived: false,
									},
								],
								nextCursor: null,
							}
						: { categories: [], assignments: {}, templates: [] },
				);
			}),
		);
		show(<ManualExpenseForm mode="create" onSuccess={vi.fn()} />);
		await waitFor(() =>
			expect(screen.getByTestId("expense-account-select")).toHaveValue("acc-1"),
		);
		const amount = screen.getByTestId("money-input");
		fireEvent.change(amount, { target: { value: "300" } });
		fireEvent.blur(amount);
		fireEvent.click(screen.getByTestId("expense-submit-btn"));
		fireEvent.click(await screen.findByTestId("form-retry-btn"));
		await waitFor(() => expect(sent).toHaveLength(2));
		expect(sent[1]).toEqual(sent[0]);
	});
});
