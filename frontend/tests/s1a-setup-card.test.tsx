import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/api/errors";
import * as setupApi from "../src/api/setup-api";
import { BudgetSetupCard } from "../src/components/midas/BudgetSetupCard";

vi.mock("../src/api/setup-api");

const TARGET = {
	revisionNo: 1,
	monthlyTargetAmount: "1234.00",
	currency: "TRY",
	effectivePeriodMonth: "2027-03-01",
};
const uncertain = () =>
	new ApiError({ status: 0, code: "NETWORK_ERROR", message: "x" });

function renderCard(props: {
	midasAccountId: string | null;
	hasEmergencyBucket: boolean;
}) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const invalidate = vi.spyOn(client, "invalidateQueries");
	render(
		<QueryClientProvider client={client}>
			<BudgetSetupCard {...props} />
		</QueryClientProvider>,
	);
	return { invalidate };
}

const serverError = () =>
	new ApiError({ status: 502, code: "INTERNAL_ERROR", message: "x" });
const conflict = () =>
	new ApiError({
		status: 409,
		code: "BUDGET_REVISION_CONFLICT",
		message: "x",
	});
const fetches = () => vi.mocked(setupApi.fetchBasicLiving).mock.calls.length;

const typeAmount = (value: string) =>
	fireEvent.change(screen.getByLabelText("Aylık temel yaşam gideri (TRY)"), {
		target: { value },
	});
const save = () => fireEvent.click(screen.getByTestId("basic-living-save"));

beforeEach(() => {
	vi.mocked(setupApi.fetchBasicLiving).mockResolvedValue({ basicLiving: null });
	vi.mocked(setupApi.saveBasicLiving).mockResolvedValue({
		basicLiving: TARGET,
	});
	vi.mocked(setupApi.createEmergencyFundBucket).mockResolvedValue({
		bucket: { bucketId: "b1", bucketType: "CORE_EMERGENCY_FUND" },
	});
});
afterEach(() => {
	cleanup();
	vi.resetAllMocks();
});

describe("BudgetSetupCard", () => {
	it("creates the first target with a null expected revision", async () => {
		vi.mocked(setupApi.fetchBasicLiving)
			.mockResolvedValueOnce({ basicLiving: null })
			.mockResolvedValue({ basicLiving: TARGET });
		renderCard({ midasAccountId: "m1", hasEmergencyBucket: false });
		await screen.findByTestId("basic-living-missing");
		typeAmount("1.234,00");
		save();
		await waitFor(() => expect(setupApi.saveBasicLiving).toHaveBeenCalled());
		const [body, key] = vi.mocked(setupApi.saveBasicLiving).mock.calls[0] ?? [];
		expect(body).toEqual({
			monthlyTargetAmount: "1234.00",
			expectedRevisionNo: null,
		});
		expect(key).toBeTruthy();
		await screen.findByTestId("basic-living-current");
	});

	it("updates an existing target against its revision", async () => {
		vi.mocked(setupApi.fetchBasicLiving).mockResolvedValue({
			basicLiving: TARGET,
		});
		renderCard({ midasAccountId: "m1", hasEmergencyBucket: true });
		await screen.findByTestId("basic-living-current");
		typeAmount("1500");
		save();
		await waitFor(() => expect(setupApi.saveBasicLiving).toHaveBeenCalled());
		expect(vi.mocked(setupApi.saveBasicLiving).mock.calls[0]?.[0]).toEqual({
			monthlyTargetAmount: "1500.00",
			expectedRevisionNo: 1,
		});
	});

	it("retries a lost response with the same key and body", async () => {
		vi.mocked(setupApi.saveBasicLiving)
			.mockRejectedValueOnce(uncertain())
			.mockResolvedValue({ basicLiving: TARGET });
		renderCard({ midasAccountId: "m1", hasEmergencyBucket: true });
		await screen.findByTestId("basic-living-missing");
		typeAmount("1234");
		save();
		fireEvent.click(await screen.findByTestId("basic-living-retry"));
		await waitFor(() =>
			expect(setupApi.saveBasicLiving).toHaveBeenCalledTimes(2),
		);
		const [first, second] = vi.mocked(setupApi.saveBasicLiving).mock.calls;
		expect(second).toEqual(first);
	});

	it("keeps the attempt after a server error, whose outcome is unknown", async () => {
		vi.mocked(setupApi.saveBasicLiving).mockRejectedValueOnce(serverError());
		renderCard({ midasAccountId: "m1", hasEmergencyBucket: true });
		await screen.findByTestId("basic-living-missing");
		typeAmount("1234");
		save();
		expect(await screen.findByTestId("basic-living-retry")).toBeVisible();
	});

	it.each([
		["an uncertain failure", uncertain],
		["a revision conflict", conflict],
	])("reads the stored target again after %s", async (_n, failure) => {
		vi.mocked(setupApi.saveBasicLiving).mockRejectedValueOnce(failure());
		renderCard({ midasAccountId: "m1", hasEmergencyBucket: true });
		await screen.findByTestId("basic-living-missing");
		typeAmount("1234");
		save();
		await waitFor(() => expect(fetches()).toBe(2));
	});

	it("does not present a replayed revision as the latest one", async () => {
		vi.mocked(setupApi.fetchBasicLiving)
			.mockResolvedValueOnce({ basicLiving: null })
			.mockResolvedValue({
				basicLiving: {
					...TARGET,
					revisionNo: 2,
					monthlyTargetAmount: "2000.00",
				},
			});
		renderCard({ midasAccountId: "m1", hasEmergencyBucket: true });
		await screen.findByTestId("basic-living-missing");
		typeAmount("1234");
		save();
		await waitFor(() =>
			expect(screen.getByTestId("basic-living-current")).toHaveTextContent(
				"2.000,00",
			),
		);
	});

	it("shows the saved target when the follow-up read fails", async () => {
		vi.mocked(setupApi.fetchBasicLiving)
			.mockResolvedValueOnce({ basicLiving: null })
			.mockRejectedValue(uncertain());
		renderCard({ midasAccountId: "m1", hasEmergencyBucket: true });
		await screen.findByTestId("basic-living-missing");
		typeAmount("1234");
		save();
		expect(await screen.findByTestId("basic-living-current")).toHaveTextContent(
			"1.234,00",
		);
	});

	it("does not submit an empty or invalid amount", async () => {
		renderCard({ midasAccountId: "m1", hasEmergencyBucket: true });
		await screen.findByTestId("basic-living-missing");
		expect(screen.getByTestId("basic-living-save")).toBeDisabled();
		typeAmount("-5");
		expect(screen.getByTestId("basic-living-save")).toBeDisabled();
	});

	it("shows a failed load as an error, never as 'not configured'", async () => {
		vi.mocked(setupApi.fetchBasicLiving).mockRejectedValue(uncertain());
		renderCard({ midasAccountId: "m1", hasEmergencyBucket: true });
		await screen.findByTestId("basic-living-load-error");
		expect(screen.queryByTestId("basic-living-missing")).toBeNull();
		expect(screen.queryByTestId("basic-living-save")).toBeNull();
	});

	it("creates the emergency bucket once and reports it", async () => {
		const { invalidate } = renderCard({
			midasAccountId: "m1",
			hasEmergencyBucket: false,
		});
		fireEvent.click(await screen.findByTestId("emergency-bucket-create"));
		await waitFor(() =>
			expect(invalidate).toHaveBeenCalledWith({
				queryKey: ["midas-liquidity"],
			}),
		);
		expect(setupApi.createEmergencyFundBucket).toHaveBeenCalledWith("m1");
	});

	it("reloads liquidity when the bucket response is lost", async () => {
		vi.mocked(setupApi.createEmergencyFundBucket).mockRejectedValue(
			uncertain(),
		);
		const { invalidate } = renderCard({
			midasAccountId: "m1",
			hasEmergencyBucket: false,
		});
		fireEvent.click(await screen.findByTestId("emergency-bucket-create"));
		await screen.findByRole("alert");
		expect(invalidate).toHaveBeenCalledWith({
			queryKey: ["midas-liquidity"],
		});
	});

	it("shows an existing bucket and offers no create button", async () => {
		renderCard({ midasAccountId: "m1", hasEmergencyBucket: true });
		expect(screen.getByTestId("emergency-bucket-ready")).toBeInTheDocument();
		expect(screen.queryByTestId("emergency-bucket-create")).toBeNull();
	});

	it("asks for a Midas account first when there is none", async () => {
		renderCard({ midasAccountId: null, hasEmergencyBucket: false });
		expect(screen.getByTestId("emergency-bucket-needs-midas")).toBeVisible();
		expect(screen.queryByTestId("emergency-bucket-create")).toBeNull();
	});
});
