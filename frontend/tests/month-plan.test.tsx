import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../src/api/month-plan-api";
import { MonthPlanCard } from "../src/components/month-close/MonthPlanCard";

vi.mock("../src/api/month-plan-api");

const empty = {
	month: "2090-06",
	editable: true,
	revisionNo: 0,
	plan: null,
};
const planned = {
	...empty,
	revisionNo: 2,
	plan: {
		id: "r2",
		mandatoryCeiling: "1000.00",
		discretionaryCeiling: "250.00",
	},
};

function open() {
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<MonthPlanCard />
		</QueryClientProvider>,
	);
}

const mandatory = () => screen.findByLabelText("Zorunlu harcama sınırı (TL)");
const discretionary = () =>
	screen.getByLabelText("İsteğe bağlı harcama sınırı (TL)");

describe("month plan card", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		vi.mocked(api.fetchMonthPlan).mockResolvedValue(empty);
	});

	it("proposes no number and says a ceiling is not money", async () => {
		open();
		expect(await mandatory()).toHaveValue("");
		expect(discretionary()).toHaveValue("");
		expect(screen.getByText(/Sınır para değildir/)).toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: "Planı kaldır" }),
		).not.toBeInTheDocument();
	});

	it("saves what the owner typed, with a decimal comma", async () => {
		vi.mocked(api.saveMonthPlan).mockResolvedValue(undefined);
		open();
		fireEvent.change(await mandatory(), { target: { value: "1000,50" } });
		fireEvent.change(discretionary(), { target: { value: "0" } });
		fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
		await waitFor(() => expect(api.saveMonthPlan).toHaveBeenCalled());
		expect(vi.mocked(api.saveMonthPlan).mock.calls[0]?.[0]).toEqual({
			month: "2090-06",
			mandatoryCeiling: "1000.50",
			discretionaryCeiling: "0",
			expectedRevisionNo: 0,
		});
		expect(await screen.findByText("Kaydedildi.")).toBeInTheDocument();
	});

	it("keeps the key when the same save is tried again", async () => {
		vi.mocked(api.fetchMonthPlan).mockResolvedValue(planned);
		vi.mocked(api.saveMonthPlan).mockRejectedValue(new Error("x"));
		open();
		const save = await screen.findByRole("button", { name: "Kaydet" });
		fireEvent.click(save);
		expect(await screen.findByRole("alert")).toHaveTextContent("Kaydedilemedi");
		fireEvent.click(save);
		await waitFor(() => expect(api.saveMonthPlan).toHaveBeenCalledTimes(2));
		const keys = vi.mocked(api.saveMonthPlan).mock.calls.map((c) => c[1]);
		expect(keys[0]).toBe(keys[1]);
	});

	it("removes the plan against the revision it read", async () => {
		vi.mocked(api.fetchMonthPlan).mockResolvedValue(planned);
		vi.mocked(api.removeMonthPlan).mockResolvedValue(undefined);
		open();
		fireEvent.click(
			await screen.findByRole("button", { name: "Planı kaldır" }),
		);
		await waitFor(() => expect(api.removeMonthPlan).toHaveBeenCalled());
		expect(vi.mocked(api.removeMonthPlan).mock.calls[0]?.[0]).toEqual({
			month: "2090-06",
			expectedRevisionNo: 2,
		});
	});

	it("reads another month and does not let a past one change", async () => {
		vi.mocked(api.fetchMonthPlan).mockImplementation(async (month) =>
			month === "2090-05"
				? { ...planned, month, editable: false }
				: { ...empty },
		);
		open();
		fireEvent.change(await screen.findByLabelText("Ay"), {
			target: { value: "2090-05" },
		});
		await waitFor(async () => expect(await mandatory()).toHaveValue("1000,00"));
		expect(await mandatory()).toBeDisabled();
		expect(
			screen.queryByRole("button", { name: "Kaydet" }),
		).not.toBeInTheDocument();
		expect(screen.getByText(/değiştirilemez/)).toBeInTheDocument();
	});

	it("shows the newer plan after a refused save and sends nothing old", async () => {
		vi.mocked(api.fetchMonthPlan)
			.mockResolvedValueOnce(planned)
			.mockResolvedValue({ ...empty, revisionNo: 3 });
		vi.mocked(api.saveMonthPlan).mockRejectedValue(new Error("conflict"));
		open();
		fireEvent.click(await screen.findByRole("button", { name: "Kaydet" }));
		await screen.findByRole("alert");
		await waitFor(async () => expect(await mandatory()).toHaveValue(""));
		expect(discretionary()).toHaveValue("");
		expect(screen.getByRole("alert")).toHaveTextContent("Kaydedilemedi");
	});

	it("reads thousands written with dots", async () => {
		vi.mocked(api.saveMonthPlan).mockResolvedValue(undefined);
		open();
		fireEvent.change(await mandatory(), { target: { value: "10.000" } });
		fireEvent.change(discretionary(), { target: { value: "1.250.000,5" } });
		fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
		await waitFor(() => expect(api.saveMonthPlan).toHaveBeenCalled());
		expect(vi.mocked(api.saveMonthPlan).mock.calls[0]?.[0]).toMatchObject({
			mandatoryCeiling: "10000",
			discretionaryCeiling: "1250000.5",
		});
	});

	it("stops saying saved once a number is edited", async () => {
		vi.mocked(api.saveMonthPlan).mockResolvedValue(undefined);
		vi.mocked(api.fetchMonthPlan).mockResolvedValue(planned);
		open();
		fireEvent.click(await screen.findByRole("button", { name: "Kaydet" }));
		await screen.findByText("Kaydedildi.");
		fireEvent.change(await mandatory(), { target: { value: "5" } });
		await waitFor(() =>
			expect(screen.queryByText("Kaydedildi.")).not.toBeInTheDocument(),
		);
	});

	it("cannot be edited while a save runs", async () => {
		vi.mocked(api.saveMonthPlan).mockReturnValue(new Promise(() => {}));
		vi.mocked(api.fetchMonthPlan).mockResolvedValue(planned);
		open();
		fireEvent.click(await screen.findByRole("button", { name: "Kaydet" }));
		await waitFor(async () => expect(await mandatory()).toBeDisabled());
	});
});
