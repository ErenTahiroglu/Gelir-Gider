import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as contextApi from "../src/api/context-api";
import { ApiError } from "../src/api/errors";
import * as incomeApi from "../src/api/income-api";
import { ContextPanel } from "../src/components/income/ContextPanel";

vi.mock("../src/api/context-api");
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
});
