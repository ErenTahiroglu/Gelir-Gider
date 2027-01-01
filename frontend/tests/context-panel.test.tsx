import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as contextApi from "../src/api/context-api";
import { ApiError } from "../src/api/errors";
import * as f7Api from "../src/api/f7-api";
import * as incomeApi from "../src/api/income-api";
import { ContextPanel } from "../src/components/income/ContextPanel";

vi.mock("../src/api/context-api");
vi.mock("../src/api/f7-api");
vi.mock("../src/api/income-api");

const ceiling = {
	contextId: "f-1",
	revisionNo: 3,
	dimension: "SUPPORT_CEILING",
	incomeSourceId: null,
	state: "ACTIVE",
	certainty: "CONFIRMED",
	effectiveDate: "2026-01-01",
	untilDate: null,
	amount: "111.00",
	note: null,
};

function open(facts: unknown[] = []) {
	vi.mocked(contextApi.fetchContextFacts).mockResolvedValue({
		facts,
	} as never);
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<ContextPanel />
		</QueryClientProvider>,
	);
}

const set = (label: string, value: string) =>
	fireEvent.change(screen.getByLabelText(label), { target: { value } });
const save = () =>
	fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
const calls = () => vi.mocked(contextApi.createContextFact).mock.calls;

describe("context panel", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		vi.mocked(incomeApi.fetchIncomeSources).mockResolvedValue({
			sources: [{ sourceId: "s-1", name: "Burs", archivedAt: null }],
		} as never);
	});

	it("records an income end as a forecast until the owner confirms it", async () => {
		vi.mocked(contextApi.createContextFact).mockResolvedValue({} as never);
		open();
		await screen.findByRole("option", { name: "Burs" });
		set("Gelir kaynağı", "s-1");
		set("Son gelir günü", "2026-06-30");
		save();
		await waitFor(() => expect(calls()).toHaveLength(1));
		expect(calls()[0]?.[0]).toEqual({
			dimension: "INCOME_END",
			incomeSourceId: "s-1",
			state: "PLANNED",
			certainty: "FORECAST",
			effectiveDate: "2026-06-30",
		});
		expect(calls()[0]?.[1]).toBeTruthy();
	});

	it("records a confirmed ceiling in exact money", async () => {
		vi.mocked(contextApi.createContextFact).mockResolvedValue({} as never);
		open();
		set("Kayıt türü", "SUPPORT_CEILING");
		set("Başlangıç günü", "2026-09-01");
		set("Aylık tavan (TL)", "1.234,5");
		set("Durum", "ACTIVE");
		fireEvent.click(screen.getByLabelText(/Onaylıyorum/));
		save();
		await waitFor(() => expect(calls()).toHaveLength(1));
		expect(calls()[0]?.[0]).toEqual({
			dimension: "SUPPORT_CEILING",
			state: "ACTIVE",
			certainty: "CONFIRMED",
			effectiveDate: "2026-09-01",
			amount: "1234.50",
		});
	});

	it("corrects a fact with its revision number", async () => {
		vi.mocked(contextApi.updateContextFact).mockResolvedValue({} as never);
		open([ceiling]);
		fireEvent.click(await screen.findByRole("button", { name: /Düzelt/ }));
		set("Aylık tavan (TL)", "222");
		save();
		await waitFor(() =>
			expect(contextApi.updateContextFact).toHaveBeenCalledTimes(1),
		);
		const [id, body] =
			vi.mocked(contextApi.updateContextFact).mock.calls[0] ?? [];
		expect(id).toBe("f-1");
		expect(body).toMatchObject({ amount: "222.00", expectedRevisionNo: 3 });
	});

	it("after a lost connection only the identical write can be sent", async () => {
		vi.mocked(contextApi.createContextFact)
			.mockRejectedValueOnce(
				new ApiError({ status: 0, code: "NETWORK_ERROR", message: "x" }),
			)
			.mockResolvedValueOnce({} as never);
		open();
		set("Kayıt türü", "TRANSITION");
		set("Başlangıç günü", "2026-09-01");
		set("Not", "Taşınma");
		save();
		const retry = await screen.findByRole("button", { name: "Tekrar dene" });
		expect(screen.getByLabelText("Not")).toBeDisabled();
		fireEvent.click(retry);
		await waitFor(() => expect(calls()).toHaveLength(2));
		expect(calls()[1]).toEqual(calls()[0]);
	});

	it("names the income of an end after the income was archived", async () => {
		vi.mocked(incomeApi.fetchIncomeSources).mockImplementation(
			async (params) =>
				({
					sources: params?.includeArchived
						? [{ sourceId: "s-9", name: "Eski burs", archivedAt: "x" }]
						: [],
				}) as never,
		);
		open([
			{
				...ceiling,
				dimension: "INCOME_END",
				incomeSourceId: "s-9",
				amount: null,
			},
		]);
		expect(await screen.findByText(/: Eski burs/)).toBeInTheDocument();
	});

	it("cancelling one record keeps an unsaved draft", async () => {
		vi.mocked(contextApi.voidContextFact).mockResolvedValue({} as never);
		open([ceiling]);
		set("Not", "taslak");
		fireEvent.click(await screen.findByRole("button", { name: /İptal et/ }));
		fireEvent.click(screen.getByRole("button", { name: "Evet, iptal et" }));
		await screen.findByRole("status");
		expect(screen.getByLabelText("Not")).toHaveValue("taslak");
	});

	it("records a place and the currency of daily life", async () => {
		vi.mocked(contextApi.createContextFact).mockResolvedValue({} as never);
		open();
		set("Kayıt türü", "LOCATION");
		set("Başlangıç günü", "2026-09-01");
		set("Yer", "İzmir");
		save();
		await waitFor(() => expect(calls()).toHaveLength(1));
		expect(calls()[0]?.[0]).toMatchObject({
			dimension: "LOCATION",
			note: "İzmir",
		});
		await screen.findByRole("status");
		set("Kayıt türü", "CURRENCY");
		set("Başlangıç günü", "2026-09-01");
		save();
		expect(await screen.findByRole("alert")).toHaveTextContent("Üç harfli");
		set("Günlük hayatın para birimi", "eur");
		save();
		await waitFor(() => expect(calls()).toHaveLength(2));
		expect(calls()[1]?.[0]).toMatchObject({
			dimension: "CURRENCY",
			currencyCode: "EUR",
		});
	});

	it("records an approved reserve and the bucket that holds it", async () => {
		vi.mocked(contextApi.createContextFact).mockResolvedValue({} as never);
		vi.mocked(f7Api.fetchMidasLiquidity).mockResolvedValue({
			liquidity: {
				buckets: [
					{ bucketId: "b-1", name: "Tampon", bucketType: "INCOME_BUFFER" },
					{ bucketId: "b-2", name: "Kart", bucketType: "CREDIT_CARD_RESERVE" },
				],
			},
		} as never);
		open();
		set("Kayıt türü", "RESERVE");
		set("Başlangıç günü", "2026-09-01");
		set("Ayrılan tutar (TL)", "300");
		await screen.findByRole("option", { name: "Tampon" });
		// Money for a card is not a reserve for something else.
		expect(screen.queryByRole("option", { name: "Kart" })).toBeNull();
		set("Bu para nerede duruyor", "b-1");
		set("Not", "Taşınma");
		save();
		await waitFor(() => expect(calls()).toHaveLength(1));
		expect(calls()[0]?.[0]).toMatchObject({
			dimension: "RESERVE",
			amount: "300.00",
			midasBucketId: "b-1",
			note: "Taşınma",
		});
	});

	it("starts a place as in force and asks for the last day of an ended one", async () => {
		vi.mocked(contextApi.createContextFact).mockResolvedValue({} as never);
		open();
		set("Kayıt türü", "LOCATION");
		expect(screen.getByLabelText("Durum")).toHaveValue("ACTIVE");
		set("Başlangıç günü", "2026-09-01");
		save();
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Yaşadığınız yeri yazın.",
		);
		set("Yer", "Izmir");
		set("Durum", "ENDED");
		save();
		await waitFor(() =>
			expect(screen.getByRole("alert")).toHaveTextContent("son gününü"),
		);
		expect(calls()).toHaveLength(0);
	});

	it("says that a plan does not come true by itself", () => {
		open();
		expect(screen.queryByText(/kendiliğinden geçerli olmaz/)).toBeNull();
		set("Kayıt türü", "HOUSING");
		set("Durum", "PLANNED");
		expect(screen.getByText(/kendiliğinden geçerli olmaz/)).toBeInTheDocument();
	});

	it("asks for the last day when a ceiling that was in force ends", async () => {
		vi.mocked(contextApi.updateContextFact).mockResolvedValue({} as never);
		open([ceiling]);
		fireEvent.click(await screen.findByRole("button", { name: /Düzelt/ }));
		set("Durum", "ENDED");
		save();
		expect(await screen.findByRole("alert")).toHaveTextContent("son gününü");
		expect(contextApi.updateContextFact).not.toHaveBeenCalled();
	});

	it("does not ask it of a record that only says there is no ceiling", async () => {
		vi.mocked(contextApi.updateContextFact).mockResolvedValue({} as never);
		open([{ ...ceiling, state: "ENDED" }]);
		fireEvent.click(await screen.findByRole("button", { name: /Düzelt/ }));
		set("Not", "Yeni not");
		save();
		await waitFor(() =>
			expect(contextApi.updateContextFact).toHaveBeenCalledTimes(1),
		);
	});
});
