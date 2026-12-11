/**
 * UI-5: the dashboard card list went empty after Quick Entry.
 * Root cause: two consumers stored DIFFERENT shapes under the SAME query key
 * ["active-credit-cards"]: the dashboard stores {cards, hasMore}, Quick Entry
 * (and others) store a bare array. The last fetch won, and the dashboard then
 * read `array.cards` (undefined) and showed "no active card".
 * These tests use the REAL components on ONE shared QueryClient.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as dashboardApi from "../src/api/dashboard-api";
import * as manualExpensesApi from "../src/api/manual-expenses-api";
import * as quickEntryApi from "../src/api/quick-entry-api";
import { CreditCardSummary } from "../src/components/dashboard/CreditCardSummary";
import { CreditCardQuickPurchaseForm } from "../src/components/quick-entry/CreditCardQuickPurchaseForm";

const card = {
	cardId: "card-xyz",
	userId: "usr-1",
	code: "CARD01",
	status: "ACTIVE" as const,
	revisionNo: 1,
	displayName: "Bonus Platinum",
	issuer: "Garanti",
	statementDay: 15,
	dueDay: 25,
	creditLimit: "50000.00",
	lastFour: "1234",
	note: null,
	createdAt: "2026-01-01T00:00:00Z",
	liveLiabilityBalance: "1200.00",
};

describe("UI-5 dashboard card list vs Quick Entry share one query client", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
		vi.spyOn(dashboardApi, "fetchActiveCreditCards").mockResolvedValue({
			cards: [card],
			hasMore: false,
			nextCursor: null,
			limit: 100,
		} as never);
		vi.spyOn(quickEntryApi, "fetchAllActiveCreditCards").mockResolvedValue([
			card,
		]);
		vi.spyOn(manualExpensesApi, "fetchSpendingCategories").mockResolvedValue({
			categories: [],
		} as never);
	});
	afterEach(() => cleanup());

	it("the dashboard still lists the card after the Quick Entry form has loaded the same cards", async () => {
		const qc = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		render(
			<QueryClientProvider client={qc}>
				<CreditCardSummary isUnlocked />
			</QueryClientProvider>,
		);
		await waitFor(() =>
			expect(screen.getByTestId("credit-card-summary")).toBeDefined(),
		);

		// Quick Entry opens on the same client (FAB sheet) and loads its card list.
		render(
			<QueryClientProvider client={qc}>
				<CreditCardQuickPurchaseForm onSuccess={() => {}} onCancel={() => {}} />
			</QueryClientProvider>,
		);
		// A successful save invalidates the shared key. The observer that mounted
		// last (Quick Entry) decides which fetcher runs and what shape is stored.
		await qc.invalidateQueries({ queryKey: ["active-credit-cards"] });
		await waitFor(() => {
			const total =
				vi.mocked(quickEntryApi.fetchAllActiveCreditCards).mock.calls.length +
				vi.mocked(dashboardApi.fetchActiveCreditCards).mock.calls.length;
			expect(total).toBeGreaterThanOrEqual(2);
		});
		await new Promise((r) => setTimeout(r, 50));
		expect(screen.queryByTestId("card-summary-empty")).toBeNull();
		expect(screen.getByTestId("credit-card-summary")).toBeDefined();
	});
});
