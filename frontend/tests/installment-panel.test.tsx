import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/api/errors";
import * as api from "../src/api/installments-api";
import { InstallmentPanel } from "../src/components/cards/purchases/InstallmentPanel";

vi.mock("../src/api/installments-api");

function open(
	schedule: Partial<api.InstallmentSchedule> = {},
	installmentCount: number | null = 3,
) {
	vi.mocked(api.fetchInstallments).mockResolvedValue({
		revisionNo: 0,
		rows: [],
		state: "NONE",
		purchaseAmount: "300.00",
		purchaseVoid: false,
		...schedule,
	});
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<InstallmentPanel purchaseId="p-1" installmentCount={installmentCount} />
		</QueryClientProvider>,
	);
}

const type = (text: string) =>
	fireEvent.change(screen.getByLabelText("Taksit satırları"), {
		target: { value: text },
	});
const press = (name: string) =>
	fireEvent.click(screen.getByRole("button", { name }));
const sent = () => vi.mocked(api.saveInstallments).mock.calls;

describe("installment panel", () => {
	beforeEach(() => {
		vi.resetAllMocks();
	});

	it("says that rows are missing and never divides the amount", async () => {
		open();
		expect(await screen.findByText(/Satır girilmemiş/)).toBeInTheDocument();
		expect(screen.queryByText("₺100,00")).toBeNull();
		expect(screen.getByLabelText("Taksit satırları")).toHaveValue("");
	});

	it("previews pasted rows and saves them only after approval", async () => {
		vi.mocked(api.saveInstallments).mockResolvedValue({} as never);
		open();
		await screen.findByText(/Satır girilmemiş/);
		type("20.07.2027 100,00\n2027-06-20;1.000,50");
		press("Önizle");
		expect(screen.getByText(/Toplam ₺1\.100,50/)).toBeInTheDocument();
		expect(sent()).toHaveLength(0);
		press("Satırları kaydet");
		await waitFor(() => expect(sent()).toHaveLength(1));
		expect(sent()[0]?.slice(0, 2)).toEqual([
			"p-1",
			{
				expectedRevisionNo: 0,
				rows: [
					{ dueDate: "2027-07-20", amount: "100.00" },
					{ dueDate: "2027-06-20", amount: "1000.50" },
				],
			},
		]);
	});

	it("names the line it cannot read and sends nothing", async () => {
		open();
		await screen.findByText(/Satır girilmemiş/);
		type("20.07.2027 100,00\n31.02.2027 5,00");
		press("Önizle");
		expect(screen.getByRole("alert")).toHaveTextContent("2. satır");
		expect(
			screen.queryByRole("button", { name: "Satırları kaydet" }),
		).toBeNull();
	});

	it("offers the stored rows for correction and shows a stale list", async () => {
		open({
			revisionNo: 2,
			state: "STALE",
			rows: [{ dueDate: "2027-06-20", amount: "300.00" }],
		});
		expect(await screen.findByText(/Harcama değişmiş/)).toBeInTheDocument();
		press("Satırları düzelt");
		expect(screen.getByLabelText("Taksit satırları")).toHaveValue(
			"20.06.2027 300,00",
		);
	});

	it("lets rows be entered when no installment count was recorded", async () => {
		open({}, null);
		expect(await screen.findByText("Taksit satırı ekle")).toBeInTheDocument();
		expect(screen.getByLabelText("Taksit satırları")).toBeInTheDocument();
	});

	it("offers no entry on a cancelled purchase", async () => {
		open({
			purchaseVoid: true,
			state: "STALE",
			revisionNo: 1,
			rows: [{ dueDate: "2027-06-20", amount: "300.00" }],
		});
		expect(await screen.findByText(/iptal edilmiş/)).toBeInTheDocument();
		expect(screen.queryByLabelText("Taksit satırları")).toBeNull();
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("keeps the reason when the purchase was cancelled elsewhere", async () => {
		vi.mocked(api.saveInstallments).mockRejectedValue(
			new ApiError({
				status: 409,
				code: "INSTALLMENT_PURCHASE_VOID",
				message: "The card purchase is cancelled",
			}),
		);
		open();
		await screen.findByText(/Satır girilmemiş/);
		vi.mocked(api.fetchInstallments).mockResolvedValue({
			revisionNo: 0,
			rows: [],
			state: "NONE",
			purchaseAmount: "300.00",
			purchaseVoid: true,
		});
		type("20.07.2027 100,00");
		press("Önizle");
		press("Satırları kaydet");
		await waitFor(() =>
			expect(screen.queryByLabelText("Taksit satırları")).toBeNull(),
		);
		expect(screen.getByRole("alert")).toHaveTextContent("iptal edilmiş");
	});
});
