import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../src/api/alert-settings-api";
import { AlertSettings } from "../src/components/notifications/AlertSettings";

vi.mock("../src/api/alert-settings-api");

const settings = {
	revisionNo: 2,
	statementDueDays: 3,
	incomeEndingDays: 30,
	deficitDays: 14,
	supportRiskDays: 7,
	liquidAccountIds: [],
	accounts: [{ id: "a1", name: "Birikim" }],
};

function open() {
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<AlertSettings />
		</QueryClientProvider>,
	);
}

describe("alert settings", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		vi.mocked(api.fetchAlertSettings).mockResolvedValue(settings);
	});

	it("saves a window and a marked account against the revision it read", async () => {
		vi.mocked(api.saveAlertSettings).mockResolvedValue(undefined);
		open();
		fireEvent.change(await screen.findByLabelText(/Ekstre son ödeme/), {
			target: { value: "5" },
		});
		fireEvent.click(screen.getByLabelText("Birikim"));
		fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
		await waitFor(() => expect(api.saveAlertSettings).toHaveBeenCalled());
		expect(vi.mocked(api.saveAlertSettings).mock.calls[0]?.[0]).toEqual({
			statementDueDays: 5,
			incomeEndingDays: 30,
			deficitDays: 14,
			supportRiskDays: 7,
			liquidAccountIds: ["a1"],
			expectedRevisionNo: 2,
		});
		expect(await screen.findByText("Kaydedildi.")).toBeInTheDocument();
	});

	it("keeps the key when the same save is tried again", async () => {
		vi.mocked(api.saveAlertSettings).mockRejectedValue(new Error("x"));
		open();
		const save = await screen.findByRole("button", { name: "Kaydet" });
		fireEvent.click(save);
		expect(await screen.findByRole("alert")).toHaveTextContent("Kaydedilemedi");
		fireEvent.click(save);
		await waitFor(() => expect(api.saveAlertSettings).toHaveBeenCalledTimes(2));
		const keys = vi.mocked(api.saveAlertSettings).mock.calls.map((c) => c[1]);
		expect(keys[0]).toBe(keys[1]);
	});

	it("reads again after a refused save, so the next try uses the new revision", async () => {
		vi.mocked(api.saveAlertSettings)
			.mockRejectedValueOnce(new Error("conflict"))
			.mockResolvedValue(undefined);
		vi.mocked(api.fetchAlertSettings)
			.mockResolvedValueOnce(settings)
			.mockResolvedValue({ ...settings, revisionNo: 3 });
		open();
		const save = await screen.findByRole("button", { name: "Kaydet" });
		fireEvent.click(save);
		await screen.findByRole("alert");
		await waitFor(() =>
			expect(api.fetchAlertSettings).toHaveBeenCalledTimes(2),
		);
		fireEvent.click(save);
		await waitFor(() => expect(api.saveAlertSettings).toHaveBeenCalledTimes(2));
		expect(
			vi.mocked(api.saveAlertSettings).mock.calls[1]?.[0].expectedRevisionNo,
		).toBe(3);
		expect(await screen.findByText("Kaydedildi.")).toBeInTheDocument();
	});

	it("shows the newer values after a refused save", async () => {
		vi.mocked(api.saveAlertSettings).mockRejectedValue(new Error("conflict"));
		vi.mocked(api.fetchAlertSettings)
			.mockResolvedValueOnce(settings)
			.mockResolvedValue({ ...settings, revisionNo: 3, deficitDays: 60 });
		open();
		fireEvent.click(await screen.findByRole("button", { name: "Kaydet" }));
		await screen.findByRole("alert");
		await waitFor(() =>
			expect(screen.getByLabelText(/Nakit açığı/)).toHaveValue(60),
		);
	});

	it("says that newer values are on screen, and stops saying saved on an edit", async () => {
		vi.mocked(api.saveAlertSettings)
			.mockRejectedValueOnce(new Error("conflict"))
			.mockResolvedValue(undefined);
		open();
		const save = await screen.findByRole("button", { name: "Kaydet" });
		fireEvent.click(save);
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Güncel değerlere bakıp yeniden dene",
		);
		fireEvent.click(save);
		await screen.findByText("Kaydedildi.");
		fireEvent.change(screen.getByLabelText(/Nakit açığı/), {
			target: { value: "20" },
		});
		await waitFor(() =>
			expect(screen.queryByText("Kaydedildi.")).not.toBeInTheDocument(),
		);
	});

	it("cannot be edited while a save runs", async () => {
		vi.mocked(api.saveAlertSettings).mockReturnValue(new Promise(() => {}));
		open();
		fireEvent.click(await screen.findByRole("button", { name: "Kaydet" }));
		await waitFor(() =>
			expect(screen.getByLabelText(/Nakit açığı/)).toBeDisabled(),
		);
		expect(screen.getByLabelText("Birikim")).toBeDisabled();
	});
});
