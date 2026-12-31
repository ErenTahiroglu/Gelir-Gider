import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../src/api/card-opening-api";
import { ApiError } from "../src/api/errors";
import { CardOpeningDebt } from "../src/components/cards/CardOpeningDebt";

vi.mock("../src/api/card-opening-api");
const opening = {
	eventId: "event-1",
	revisionNo: 3,
	status: "POSTED",
	amount: "1250.00",
	occurredAt: "2026-05-31T21:00:00.000Z",
};
let client: QueryClient;
const open = async (openingBalance: unknown) => {
	client = new QueryClient();
	vi.mocked(api.fetchCardOpening).mockResolvedValue({
		openingBalance,
	} as never);
	render(
		<QueryClientProvider client={client}>
			<CardOpeningDebt cardId="card-1" />
		</QueryClientProvider>,
	);
	await waitFor(() => expect(screen.queryByText("Okunuyor…")).toBeNull());
};
const type = (label: RegExp, value: string) =>
	fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = (name: string | RegExp) =>
	fireEvent.click(screen.getByRole("button", { name }));

describe("what a card owed at the start", () => {
	beforeEach(() => vi.resetAllMocks());

	it("is recorded from the start of the chosen day", async () => {
		await open(null);
		vi.mocked(api.recordCardOpening).mockResolvedValue({} as never);
		type(/Başlangıç günü/, "2026-06-01");
		type(/O gün başındaki borç/, "1.250,00");
		press("Kaydet");
		await screen.findByText("Kaydedildi.");
		expect(api.recordCardOpening).toHaveBeenCalledWith(
			"card-1",
			{ amount: "1250.00", occurredAt: "2026-05-31T21:00:00.000Z" },
			expect.any(String),
		);
	});

	it("refuses a wrong amount without asking the server", async () => {
		await open(null);
		type(/O gün başındaki borç/, "abc");
		press("Kaydet");
		expect(screen.getByRole("alert")).toBeInTheDocument();
		expect(api.recordCardOpening).not.toHaveBeenCalled();
	});

	it("is corrected with the revision that was on the screen", async () => {
		await open(opening);
		expect(screen.getByText(/01\.06\.2026/)).toHaveTextContent("₺1.250,00");
		expect(screen.queryByLabelText(/O gün başındaki borç/)).toBeNull();
		vi.mocked(api.correctCardOpening).mockResolvedValue({} as never);
		press("Düzelt");
		type(/O gün başındaki borç/, "900,00");
		press("Kaydet");
		await screen.findByText("Kaydedildi.");
		expect(api.correctCardOpening).toHaveBeenCalledWith(
			"card-1",
			"event-1",
			{
				expectedRevisionNo: 3,
				amount: "900.00",
				occurredAt: "2026-05-31T21:00:00.000Z",
			},
			expect.any(String),
		);
	});

	it("is cancelled only after the owner read that it is final", async () => {
		await open(opening);
		vi.mocked(api.voidCardOpening).mockResolvedValue({} as never);
		press("İptal et");
		expect(screen.getByText(/yeniden yazılamaz/)).toBeInTheDocument();
		expect(api.voidCardOpening).not.toHaveBeenCalled();
		press("Evet, iptal et");
		await screen.findByText("Kaydedildi.");
		expect(api.voidCardOpening).toHaveBeenCalledWith(
			"card-1",
			"event-1",
			{ expectedRevisionNo: 3, occurredAt: expect.any(String) },
			expect.any(String),
		);
	});

	it("makes every screen read again", async () => {
		await open(null);
		vi.mocked(api.recordCardOpening).mockResolvedValue({} as never);
		client.setQueryData(["any-other-screen"], 1);
		type(/O gün başındaki borç/, "10,00");
		press("Kaydet");
		await screen.findByText("Kaydedildi.");
		expect(client.getQueryState(["any-other-screen"])?.isInvalidated).toBe(
			true,
		);
	});

	it("shows no form for a cancelled one", async () => {
		await open({ ...opening, status: "VOID" });
		expect(screen.getByText(/iptal edildi/)).toBeInTheDocument();
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("repeats the same request after a lost answer", async () => {
		await open(null);
		vi.mocked(api.recordCardOpening)
			.mockRejectedValueOnce(
				new ApiError({ status: 0, code: "NETWORK_ERROR", message: "" }),
			)
			.mockResolvedValue({} as never);
		type(/O gün başındaki borç/, "10,00");
		press("Kaydet");
		fireEvent.click(await screen.findByRole("button", { name: "Tekrar dene" }));
		await screen.findByText("Kaydedildi.");
		const { calls } = vi.mocked(api.recordCardOpening).mock;
		expect(calls[1]).toEqual(calls[0]);
	});
});
