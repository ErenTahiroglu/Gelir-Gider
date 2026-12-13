import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../src/api/classification-api";
import { ApiError } from "../src/api/errors";
import * as incomeApi from "../src/api/income-api";
import {
	GoalPurposeCard,
	SupportRoleCard,
} from "../src/components/common/ClassificationCard";

vi.mock("../src/api/classification-api");
vi.mock("../src/api/income-api");

function show(node: ReactNode) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}
const select = () =>
	screen.findByTestId("classification-select") as Promise<HTMLSelectElement>;
const choose = (value: string) =>
	fireEvent.change(screen.getByTestId("classification-select"), {
		target: { value },
	});
const save = () => fireEvent.click(screen.getByTestId("classification-save"));
const saveButton = () =>
	screen.getByTestId("classification-save") as HTMLButtonElement;
const saves = () => vi.mocked(api.saveClassification).mock.calls;
const option = (value: string) =>
	document.querySelector<HTMLOptionElement>(`option[value="${value}"]`);
const source = (nature: string) =>
	vi.mocked(incomeApi.fetchIncomeSource).mockResolvedValue({
		nature,
		// biome-ignore lint/suspicious/noExplicitAny: partial DTO
	} as any);

beforeEach(() => {
	vi.mocked(api.fetchClassification).mockResolvedValue(null);
	vi.mocked(api.saveClassification).mockResolvedValue(undefined);
});
afterEach(() => {
	cleanup();
	vi.resetAllMocks();
});

describe("GoalPurposeCard", () => {
	it("saves a first purpose with a null revision", async () => {
		show(<GoalPurposeCard goalId="g1" hasTargetDate />);
		await select();
		expect(saveButton().disabled).toBe(true);
		choose("PLANNED_DISCRETIONARY");
		save();
		await waitFor(() => expect(saves()).toHaveLength(1));
		expect(saves()[0]?.slice(0, 2)).toEqual([
			{ kind: "goal", id: "g1" },
			{ value: "PLANNED_DISCRETIONARY", expectedRevisionNo: null },
		]);
	});

	it("shows the stored purpose and updates against its revision", async () => {
		vi.mocked(api.fetchClassification).mockResolvedValue({
			value: "OTHER",
			revisionNo: 2,
		});
		show(<GoalPurposeCard goalId="g1" hasTargetDate />);
		await waitFor(async () => expect((await select()).value).toBe("OTHER"));
		expect(saveButton().disabled).toBe(true);
		choose("PLANNED_DISCRETIONARY");
		save();
		await waitFor(() => expect(saves()).toHaveLength(1));
		expect(saves()[0]?.[1].expectedRevisionNo).toBe(2);
	});

	it("disables the date-bound purpose without a target date", async () => {
		show(<GoalPurposeCard goalId="g1" hasTargetDate={false} />);
		await select();
		expect(option("DATE_BOUND_NECESSARY_PURCHASE")?.disabled).toBe(true);
		expect(option("OTHER")?.disabled).toBe(false);
	});

	it("retries an unknown outcome with the same key and body", async () => {
		vi.mocked(api.saveClassification)
			.mockRejectedValueOnce(
				new ApiError({ status: 502, code: "INTERNAL_ERROR", message: "x" }),
			)
			.mockResolvedValue(undefined);
		show(<GoalPurposeCard goalId="g1" hasTargetDate />);
		await select();
		choose("OTHER");
		save();
		fireEvent.click(await screen.findByTestId("classification-retry"));
		await waitFor(() => expect(saves()).toHaveLength(2));
		expect(saves()[1]).toEqual(saves()[0]);
		await waitFor(() =>
			expect(screen.queryByTestId("classification-retry")).toBeNull(),
		);
	});

	it("lets the owner leave a retry that keeps failing", async () => {
		vi.mocked(api.saveClassification).mockRejectedValue(
			new ApiError({ status: 500, code: "INTERNAL_ERROR", message: "x" }),
		);
		show(<GoalPurposeCard goalId="g1" hasTargetDate />);
		await select();
		choose("OTHER");
		save();
		fireEvent.click(await screen.findByTestId("classification-dismiss"));
		await waitFor(async () => expect((await select()).disabled).toBe(false));
		expect(screen.queryByTestId("classification-retry")).toBeNull();
	});

	it("shows a rejection without offering a blind retry", async () => {
		vi.mocked(api.saveClassification).mockRejectedValue(
			new ApiError({
				status: 409,
				code: "BUDGET_REVISION_CONFLICT",
				message: "x",
			}),
		);
		show(<GoalPurposeCard goalId="g1" hasTargetDate />);
		await select();
		choose("OTHER");
		save();
		await screen.findByTestId("classification-error");
		expect(screen.queryByTestId("classification-retry")).toBeNull();
		// The server value is read again after a failure.
		await waitFor(() =>
			expect(api.fetchClassification).toHaveBeenCalledTimes(2),
		);
	});

	it("offers no save while the current value is unknown", async () => {
		vi.mocked(api.fetchClassification).mockRejectedValue(
			new ApiError({ status: 500, code: "INTERNAL_ERROR", message: "x" }),
		);
		show(<GoalPurposeCard goalId="g1" hasTargetDate />);
		await screen.findByTestId("classification-load-error");
		expect(screen.queryByTestId("classification-save")).toBeNull();
	});
});

describe("SupportRoleCard", () => {
	it("offers both family-support roles for a SUPPORT receipt", async () => {
		source("SUPPORT");
		show(<SupportRoleCard incomeReceiptId="r1" sourceId="s1" />);
		await select();
		choose("DEFICIT_FAMILY_SUPPORT");
		save();
		await waitFor(() => expect(saves()).toHaveLength(1));
		expect(saves()[0]?.slice(0, 2)).toEqual([
			{ kind: "support", id: "r1" },
			{ value: "DEFICIT_FAMILY_SUPPORT", expectedRevisionNo: null },
		]);
		expect(option("PLANNED_FAMILY_GIFT")).not.toBeNull();
	});

	it("shows a failed source load instead of silently hiding", async () => {
		vi.mocked(incomeApi.fetchIncomeSource).mockRejectedValue(
			new ApiError({ status: 500, code: "INTERNAL_ERROR", message: "x" }),
		);
		show(<SupportRoleCard incomeReceiptId="r1" sourceId="s1" />);
		await screen.findByTestId("classification-source-error");
	});

	it("renders nothing for a receipt that is not support", async () => {
		source("REGULAR");
		show(<SupportRoleCard incomeReceiptId="r1" sourceId="s1" />);
		await waitFor(() => expect(incomeApi.fetchIncomeSource).toHaveBeenCalled());
		// Let the query deliver the source before asserting on the absence.
		await vi.mocked(incomeApi.fetchIncomeSource).mock.results[0]?.value;
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(screen.queryByTestId("classification-card")).toBeNull();
		expect(api.fetchClassification).not.toHaveBeenCalled();
	});
});
