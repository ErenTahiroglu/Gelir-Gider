import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import type { ComponentType, ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { apiGet } from "../src/api/client";
import { fetchAllActiveIncomeSources } from "../src/api/income-api";
import { IncomeEntitlementsPanel } from "../src/components/income/IncomeEntitlementsPanel";
import { IncomeReceiptsPanel } from "../src/components/income/IncomeReceiptsPanel";
import { IncomeSourcesPanel } from "../src/components/income/IncomeSourcesPanel";

vi.mock("../src/api/client", async (original) => ({
	...(await original<typeof import("../src/api/client")>()),
	apiGet: vi.fn(),
}));
vi.mock("@tanstack/react-router", () => ({
	Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
	useNavigate: () => vi.fn(),
}));

const source = (n: number) => ({
	sourceId: `s-${n}`,
	code: `USR_S${n}`,
	name: `Kaynak ${n}`,
	nature: "REGULAR",
	referenceMethod: "FIXED_MONTHLY",
	expectedMonthlyAmount: "100.00",
	seasonalMonthsPerYear: null,
	rollingMedianMonths: null,
	incomeLedgerAccountId: "a-1",
	activeFrom: "2026-01-01",
	activeUntil: null,
	createdAt: "2026-01-01T00:00:00.000Z",
	archivedAt: null,
});
const entitlement = (n: number) => ({
	entitlementId: `e-${n}`,
	sourceId: "s-1",
	sourceCode: "USR_S1",
	sourceName: `Hak ${n}`,
	periodMonth: "2026-01-01",
	status: "ACTIVE",
	revisionNo: 1,
	amount: "100.00",
	allocatedAmount: "0.00",
	outstandingAmount: "100.00",
	settlementStatus: "OPEN",
	expectedReceiptOn: null,
	overdue: false,
	note: null,
});
const receipt = (n: number) => ({
	incomeReceiptId: `r-${n}`,
	transactionId: `t-${n}`,
	sourceId: "s-1",
	sourceCode: "USR_S1",
	sourceName: `Tahsilat ${n}`,
	status: "ACTIVE",
	revisionNo: 1,
	amount: "100.00",
	receivedAt: "2026-01-05T09:00:00.000Z",
	destinationLedgerAccountId: "a-1",
	destinationAccountId: "a-1",
	incomeLedgerAccountId: "a-2",
	allocatedAmount: "0.00",
	unallocatedAmount: "100.00",
	note: null,
});

/** The server sends the rows and a cursor. It sends no `hasMore`. */
const answers = {
	"/income/sources": (n: number, next: boolean) => ({
		sources: [source(n)],
		nextCursor: next
			? { beforeCreatedAt: "2026-01-01T00:00:00.000Z", beforeSourceId: "s-1" }
			: null,
	}),
	"/income/entitlements": (n: number, next: boolean) => ({
		entitlements: [entitlement(n)],
		nextCursor: next
			? { beforePeriodMonth: "2026-01-01", beforeEntitlementId: "e-1" }
			: null,
	}),
	"/income/receipts": (n: number, next: boolean) => ({
		receipts: [receipt(n)],
		nextCursor: next
			? {
					beforeReceivedAt: "2026-01-05T09:00:00.000Z",
					beforeIncomeReceiptId: "r-1",
				}
			: null,
	}),
};

beforeEach(() => {
	vi.mocked(apiGet).mockImplementation(async (path: string) => {
		const [name, query] = path.split("?");
		const answer = answers[name as keyof typeof answers];
		const second = query?.includes("before");
		return answer(second ? 2 : 1, !second) as never;
	});
});
afterEach(cleanup);

const cases: [string, ComponentType, string][] = [
	["sources", IncomeSourcesPanel, "Kaynak"],
	["entitlements", IncomeEntitlementsPanel, "Hak"],
	["receipts", IncomeReceiptsPanel, "Tahsilat"],
];

it.each(cases)("shows the older %s on request", async (_name, Panel, text) => {
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<Panel />
		</QueryClientProvider>,
	);
	await screen.findAllByText(new RegExp(`${text} 1`));
	fireEvent.click(await screen.findByText("Daha Fazla Göster"));
	await screen.findAllByText(new RegExp(`${text} 2`));
	await waitFor(() =>
		expect(screen.queryByText("Daha Fazla Göster")).toBeNull(),
	);
});

it("offers every active source in a form, not only the first page", async () => {
	expect((await fetchAllActiveIncomeSources()).map((s) => s.name)).toEqual([
		"Kaynak 1",
		"Kaynak 2",
	]);
});
