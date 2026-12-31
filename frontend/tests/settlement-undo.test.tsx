import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/api/errors";
import * as peopleApi from "../src/api/people-api";
import { SettlementUndo } from "../src/components/people/settlements/SettlementUndo";

vi.mock("../src/api/people-api");

const settlement = {
	settlementId: "s-1",
	obligationId: "o-1",
	personId: "p-1",
	revisionNo: 1,
	status: "ACTIVE",
	cashAmount: "100.00",
} as never;
const refresh = vi.fn();
const show = () => {
	const client = new QueryClient();
	client.invalidateQueries = refresh;
	render(
		<QueryClientProvider client={client}>
			<SettlementUndo settlement={settlement} />
		</QueryClientProvider>,
	);
	fireEvent.click(screen.getByRole("button", { name: /100,00.*geri al/i }));
};
const confirm = () =>
	fireEvent.click(screen.getByRole("button", { name: "Ödemeyi geri al" }));

describe("undoing one repayment", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		refresh.mockResolvedValue(undefined);
	});

	it("says what it does not undo", () => {
		show();
		expect(screen.getByText(/yalnız bu borç/)).toHaveTextContent(
			/Hedefe.*yerinde kalır/,
		);
	});

	it("asks for a reason first", async () => {
		show();
		confirm();
		expect(await screen.findByRole("alert")).toHaveTextContent(/neden/i);
		expect(peopleApi.voidPersonSettlement).not.toHaveBeenCalled();
	});

	it("sends the revision on screen and reads every figure again", async () => {
		vi.mocked(peopleApi.voidPersonSettlement).mockResolvedValue({} as never);
		show();
		fireEvent.change(screen.getByLabelText(/Neden/), {
			target: { value: " yanlış kişi " },
		});
		confirm();
		await waitFor(() => expect(refresh).toHaveBeenCalled());
		expect(peopleApi.voidPersonSettlement).toHaveBeenCalledWith(
			"p-1",
			"o-1",
			"s-1",
			{ expectedRevisionNo: 1, reason: "yanlış kişi" },
			expect.any(String),
		);
	});

	it("repeats the same request when the result is not known", async () => {
		vi.mocked(peopleApi.voidPersonSettlement)
			.mockRejectedValueOnce(
				new ApiError({ status: 0, code: "NETWORK_ERROR", message: "" }),
			)
			.mockResolvedValue({} as never);
		show();
		fireEvent.change(screen.getByLabelText(/Neden/), {
			target: { value: "yanlış" },
		});
		confirm();
		fireEvent.click(await screen.findByRole("button", { name: "Tekrar dene" }));
		await waitFor(() => expect(refresh).toHaveBeenCalled());
		const { calls } = vi.mocked(peopleApi.voidPersonSettlement).mock;
		expect(calls[1]).toEqual(calls[0]);
	});
});
