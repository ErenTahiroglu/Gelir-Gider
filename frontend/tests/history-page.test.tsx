import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/api/errors";
import * as api from "../src/api/history-api";
import { HistoryPanel } from "../src/components/imports/HistoryPanel";

vi.mock("../src/api/history-api");

const account = {
	accountId: "a-1",
	name: "Vadesiz",
	cutoverDate: "2026-04-01",
	cutoverRevisionNo: 1,
	suggestedCutoverDate: "2026-04-01",
};

function open({
	accounts = [account] as unknown[],
	batches = [] as unknown[],
	months = [] as unknown[],
} = {}) {
	vi.mocked(api.fetchHistoryAccounts).mockResolvedValue({ accounts } as never);
	vi.mocked(api.fetchHistoryBatches).mockResolvedValue({ batches } as never);
	vi.mocked(api.fetchHistorySummary).mockResolvedValue({ months } as never);
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<HistoryPanel />
		</QueryClientProvider>,
	);
}

const set = (label: string, value: string) =>
	fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = (name: string) =>
	fireEvent.click(screen.getByRole("button", { name }));
const sent = () => vi.mocked(api.addHistoryBatch).mock.calls;

async function paste(lines: string) {
	await screen.findByRole("option", { name: "Vadesiz" });
	set("Hesap", "a-1");
	set("Hareketler", lines);
	press("Önizle");
}

describe("history panel", () => {
	beforeEach(() => {
		vi.resetAllMocks();
	});

	it("previews pasted lines and sends them only after approval", async () => {
		vi.mocked(api.addHistoryBatch).mockResolvedValue({} as never);
		open();
		await paste("05.01.2026;-1.234,50;Market\n2026-01-09;400,00;Burs");
		expect(screen.getByText("2 satır")).toBeInTheDocument();
		expect(sent()).toHaveLength(0);
		fireEvent.click(screen.getByLabelText("Transfer: Burs"));
		press("Onayla ve kaydet");
		await waitFor(() => expect(sent()).toHaveLength(1));
		expect(sent()[0]?.[0]).toEqual({
			accountId: "a-1",
			coverageStart: "2026-01-05",
			coverageEnd: "2026-01-09",
			parserType: "PASTED_LINES",
			parserVersion: "1",
			currency: "TRY",
			rows: [
				{
					date: "2026-01-05",
					direction: "OUTFLOW",
					amount: "1234.50",
					description: "Market",
				},
				{
					date: "2026-01-09",
					direction: "TRANSFER",
					amount: "400.00",
					description: "Burs",
				},
			],
		});
	});

	it("sends nothing while one line cannot be read", async () => {
		open();
		await paste("05.01.2026;-10,00;Market\nbozuk satır");
		expect(screen.getByRole("alert")).toHaveTextContent("2. satır");
		expect(
			screen.queryByRole("button", { name: "Onayla ve kaydet" }),
		).toBeNull();
	});

	it("asks again when another list takes the same days", async () => {
		const list = (batchId: string) => ({
			batchId,
			accountId: "a-1",
			fileName: null,
			coverageStart: "2026-01-01",
			coverageEnd: "2026-01-05",
			rowCount: 9,
			withdrawn: false,
		});
		vi.mocked(api.addHistoryBatch).mockRejectedValue(
			new ApiError({
				status: 409,
				code: "HISTORY_OVERLAP_NOT_CONFIRMED",
				message: "Confirm the lists that lose days",
			}),
		);
		open({ batches: [list("b-1")] });
		await screen.findByRole("button", { name: "Satırlar" });
		// Another tab saved a list in the meantime; the next read shows it.
		vi.mocked(api.fetchHistoryBatches).mockResolvedValue({
			batches: [list("b-1"), list("b-2")],
		} as never);
		await paste("05.01.2026;-10,00;Unutulan");
		const box = screen.getByLabelText("Bu günlerde eski satırlar sayılmasın");
		fireEvent.click(box);
		press("Onayla ve kaydet");
		await waitFor(() => expect(box).not.toBeChecked());
		expect(
			screen.getByRole("button", { name: "Onayla ve kaydet" }),
		).toBeDisabled();
	});

	it("does not replace older days without a confirmation", async () => {
		vi.mocked(api.addHistoryBatch).mockResolvedValue({} as never);
		open({
			batches: [
				{
					batchId: "b-1",
					accountId: "a-1",
					fileName: null,
					coverageStart: "2026-01-01",
					coverageEnd: "2026-01-05",
					rowCount: 9,
					withdrawn: false,
				},
			],
		});
		await screen.findByRole("button", { name: "Satırlar" });
		await paste("05.01.2026;-10,00;Unutulan");
		expect(screen.getByRole("note")).toHaveTextContent(
			"2026-01-01 – 2026-01-05",
		);
		const approve = screen.getByRole("button", { name: "Onayla ve kaydet" });
		expect(approve).toBeDisabled();
		fireEvent.click(
			screen.getByLabelText("Bu günlerde eski satırlar sayılmasın"),
		);
		fireEvent.click(approve);
		await waitFor(() => expect(sent()).toHaveLength(1));
		expect(sent()[0]?.[0]).toMatchObject({ replacesBatchIds: ["b-1"] });
	});

	it("refuses an amount whose separators are not clear", async () => {
		open();
		await paste("05.01.2026;-1.234.56;Market");
		expect(screen.getByRole("alert")).toHaveTextContent("1. satır");
	});

	it("warns when the stated period is wider than the lines", async () => {
		open();
		await paste("05.01.2026;-10,00;Market");
		set("Dönem sonu", "2026-01-31");
		expect(screen.getByText(/satırlardan geniş/)).toBeInTheDocument();
	});

	it("asks for the cut-over date of an account before a list", async () => {
		vi.mocked(api.setHistoryCutover).mockResolvedValue({} as never);
		open({
			accounts: [{ ...account, cutoverDate: null, cutoverRevisionNo: 0 }],
		});
		await screen.findByRole("option", { name: "Vadesiz" });
		set("Hesap", "a-1");
		expect(screen.getByLabelText("Kesme tarihi")).toHaveValue("2026-04-01");
		expect(screen.queryByLabelText("Hareketler")).toBeNull();
		press("Kesme tarihini kaydet");
		await waitFor(() =>
			expect(vi.mocked(api.setHistoryCutover).mock.calls[0]).toEqual([
				"a-1",
				{ cutoverDate: "2026-04-01", expectedRevisionNo: 0 },
				expect.any(String),
			]),
		);
	});

	it("never shows an unknown month as zero", async () => {
		open({
			months: [
				{
					accountId: "a-1",
					accountName: "Vadesiz",
					month: "2026-02",
					coverage: "UNKNOWN",
					outflow: null,
					inflow: null,
					transfer: null,
					categories: [],
				},
			],
		});
		const cell = await screen.findByRole("row", { name: /2026-02/ });
		expect(cell).toHaveTextContent("Bilinmiyor");
		expect(cell).not.toHaveTextContent("0,00");
	});

	it("withdraws a list after a confirmation", async () => {
		vi.mocked(api.withdrawHistoryBatch).mockResolvedValue({} as never);
		open({
			batches: [
				{
					batchId: "b-1",
					accountId: "a-1",
					fileName: "ocak.csv",
					coverageStart: "2026-01-01",
					coverageEnd: "2026-01-31",
					rowCount: 3,
					withdrawn: false,
				},
			],
		});
		fireEvent.click(await screen.findByRole("button", { name: "Geri çek" }));
		expect(api.withdrawHistoryBatch).not.toHaveBeenCalled();
		press("Evet, geri çek");
		await waitFor(() =>
			expect(vi.mocked(api.withdrawHistoryBatch).mock.calls[0]?.[0]).toBe(
				"b-1",
			),
		);
	});

	it("leaves out a row from the totals", async () => {
		vi.mocked(api.reviseHistoryRow).mockResolvedValue({} as never);
		vi.mocked(api.fetchHistoryRows).mockResolvedValue({
			rows: [
				{
					rowId: "r-1",
					revisionNo: 1,
					date: "2026-01-05",
					direction: "OUTFLOW",
					amount: "10.00",
					description: "Market",
					category: null,
					excluded: false,
					counted: true,
				},
			],
		} as never);
		open({
			batches: [
				{
					batchId: "b-1",
					accountId: "a-1",
					fileName: null,
					coverageStart: "2026-01-01",
					coverageEnd: "2026-01-31",
					rowCount: 1,
					withdrawn: false,
				},
			],
		});
		fireEvent.click(await screen.findByRole("button", { name: "Satırlar" }));
		fireEvent.click(
			await screen.findByRole("button", { name: "Sayma: Market" }),
		);
		await waitFor(() =>
			expect(
				vi.mocked(api.reviseHistoryRow).mock.calls[0]?.slice(0, 2),
			).toEqual([
				"r-1",
				{
					date: "2026-01-05",
					direction: "OUTFLOW",
					amount: "10.00",
					description: "Market",
					category: null,
					excluded: true,
					expectedRevisionNo: 1,
				},
			]),
		);
	});
});
