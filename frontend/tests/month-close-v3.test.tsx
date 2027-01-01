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
import * as api from "../src/api/month-close-v3-api";
import { MonthCloseV3Card } from "../src/components/month-close/MonthCloseV3Card";

vi.mock("../src/api/month-close-v3-api");

const figures = {
	unusedBudget: {
		state: "QUALIFIED",
		value: "250.00",
		reasons: ["RECORDS_MAY_BE_INCOMPLETE"],
		parts: { ceiling: "1500.00", own: "1000.00", family: "250.00" },
	},
	independentBalance: {
		state: "QUALIFIED",
		value: "-750.00",
		reasons: ["NOT_COUNTED_CONSUMPTION_EXISTS"],
		parts: { income: "500.00", own: "1000.00", family: "250.00" },
	},
	cashFlowBalance: {
		state: "EXACT",
		value: "3400.00",
		reasons: [],
		parts: {
			in: "3800.00",
			out: "400.00",
			familyIn: "300.00",
			familyOut: "0.00",
		},
	},
	allocableSurplus: {
		state: "UNAVAILABLE",
		value: null,
		reasons: ["NO_RELIABLE_INCOME_DATE"],
		parts: null,
		measuredOn: "2026-06-04",
		nextIncomeOn: null,
		independentPart: null,
		projections: [],
	},
};
const view = {
	month: "2026-05",
	closable: true,
	revisionNo: 0,
	live: figures,
	versions: [],
	changedSinceClose: null,
};
const version = (revisionNo: number, over = {}) => ({
	revisionNo,
	closedAt: "2026-06-04T09:00:00.000Z",
	recordsConfirmed: true,
	familyRecordsConfirmed: false,
	damaged: false,
	figures,
	...over,
});

function open(over: Record<string, unknown> = {}) {
	vi.mocked(api.fetchMonthClose).mockResolvedValue({
		...view,
		...over,
	} as never);
	vi.mocked(api.fetchMonthCloses).mockResolvedValue({ closes: [] });
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<MonthCloseV3Card />
		</QueryClientProvider>,
	);
}
const figure = (name: string) => screen.findByRole("group", { name });

describe("V3 month close card", () => {
	beforeEach(() => {
		vi.resetAllMocks();
	});

	it("shows four separate figures with their state in words", async () => {
		open();
		const unused = await figure("Kullanılmayan bütçe");
		expect(unused).toHaveTextContent("250,00");
		expect(unused).toHaveTextContent("Kayıtlara göre");
		expect(await figure("Bağımsız denge")).toHaveTextContent("-₺750,00");
		expect(await figure("Bağımsız denge")).toHaveTextContent("puanla ödenen");
		expect(await figure("Gerçek nakit akışı")).toHaveTextContent(
			"Senin onayına dayanarak kesin",
		);
		expect(await figure("Gerçek nakit akışı")).toHaveTextContent(
			"Aileye ait giriş ₺300,00",
		);
		const surplus = await figure("Ayrılabilir para");
		expect(surplus).toHaveTextContent("Hesaplanamıyor");
		expect(surplus).toHaveTextContent("tarihi belli bir gelir");
		expect(surplus).not.toHaveTextContent("₺0,00");
	});

	it("closes with only the statements the owner ticked", async () => {
		open();
		fireEvent.click(
			await screen.findByRole("checkbox", {
				name: "Bu aya ait kendi kayıtlarımın tamamını girdim.",
			}),
		);
		fireEvent.click(screen.getByRole("button", { name: "Ayı kapat" }));
		await waitFor(() =>
			expect(vi.mocked(api.closeMonthV3).mock.calls[0]?.[0]).toEqual({
				month: "2026-05",
				expectedRevisionNo: 0,
				recordsConfirmed: true,
				familyRecordsConfirmed: false,
			}),
		);
	});

	it("keeps an unknown write: the month cannot change before it is settled", async () => {
		vi.mocked(api.closeMonthV3).mockRejectedValue(new TypeError("offline"));
		open();
		fireEvent.click(await screen.findByRole("button", { name: "Ayı kapat" }));
		await screen.findByText(/Sonuç alınamadı/);
		expect(screen.getByLabelText("Kapanacak ay")).toBeDisabled();
	});

	it("takes the ticks away when the figures on screen were old", async () => {
		vi.mocked(api.closeMonthV3).mockRejectedValue(
			new ApiError({
				status: 409,
				code: "MONTH_CLOSE_V3_REVISION_CONFLICT",
				message: "x",
			}),
		);
		open();
		fireEvent.click(await screen.findByRole("checkbox", { name: /kendi/ }));
		fireEvent.click(screen.getByRole("button", { name: "Ayı kapat" }));
		await waitFor(() =>
			expect(screen.getByRole("checkbox", { name: /kendi/ })).not.toBeChecked(),
		);
	});

	it("keeps earlier closes and says that the records changed", async () => {
		open({
			revisionNo: 2,
			versions: [version(2), version(1)],
			changedSinceClose: true,
		});
		expect(await screen.findByRole("status")).toHaveTextContent(
			"Kapanıştan sonra kayıtlar değişti",
		);
		expect(screen.getByRole("button", { name: "Yeniden kapat" })).toBeEnabled();
		expect(screen.getByText(/Kapanış 2/)).toBeInTheDocument();
		expect(screen.getByText(/Kapanış 1/)).toBeInTheDocument();
	});

	it("does not blame the records when the rule of a figure changed", async () => {
		open({
			revisionNo: 1,
			versions: [
				{
					...version(1),
					figures: { ...version(1).figures, model: "month-close-0" },
				},
			],
			changedSinceClose: true,
		});
		expect(await screen.findByRole("status")).toHaveTextContent(
			"Kapanıştan sonra hesaplama kuralı değişti",
		);
	});

	it("does not offer to close a month that has not ended", async () => {
		open({ month: "2026-06", closable: false });
		await figure("Bağımsız denge");
		expect(screen.queryByRole("button", { name: "Ayı kapat" })).toBeNull();
		expect(screen.getByText(/ay bitince/i)).toBeInTheDocument();
	});

	it("shows no figure of a damaged close", async () => {
		open({
			revisionNo: 1,
			versions: [version(1, { damaged: true, figures: null })],
		});
		const old = (await screen.findByText(/Kapanış 1/)).closest(
			"details",
		) as HTMLElement;
		expect(within(old).getByRole("alert", { hidden: true })).toHaveTextContent(
			"bozulmuş",
		);
	});
});
