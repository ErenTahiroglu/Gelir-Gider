/**
 * G1E-D: cancellation and archive dialogs must send the CURRENT ABSOLUTE
 * INSTANT, not a UTC wall-clock string re-read as Istanbul local time (which
 * stamped the operation 3 hours in the past, and on the previous Istanbul day
 * for the first three hours after Istanbul midnight).
 *
 * Run under several process time zones (TZ=UTC, Europe/Istanbul,
 * America/Los_Angeles, Pacific/Kiritimati): the serialized instant must not
 * depend on the browser time zone.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as client from "../src/api/client";
import * as creditCardsApi from "../src/api/credit-cards-api";
import { ApiError } from "../src/api/errors";
import { CardArchiveModal } from "../src/components/cards/CardArchiveModal";
import { PurchaseDetailPage } from "../src/components/cards/purchases/PurchaseDetailPage";
import { SplitDetailPage } from "../src/components/cards/purchases/SplitDetailPage";
import { StatementForm } from "../src/components/cards/statements/StatementForm";
import { formatIstanbulDateTimeLocal } from "../src/lib/istanbul-date";

vi.mock("../src/api/credit-cards-api");
vi.mock("../src/api/client", async (orig) => {
	const actual = await orig<typeof import("../src/api/client")>();
	return { ...actual, apiPost: vi.fn() };
});

const FIXED_INSTANTS = [
	// 00:30 Istanbul on 12 Dec, but still 11 Dec in UTC (the defect window).
	["Istanbul just after midnight", "2026-12-11T21:30:00.000Z", "2026-12-12"],
	// 23:59:59 Istanbul on 31 Dec == 20:59:59Z.
	["Istanbul 23:59:59 on year end", "2026-12-31T20:59:59.000Z", "2026-12-31"],
	// First Istanbul second of the new year, still 31 Dec in UTC.
	["Istanbul first second of a year", "2026-12-31T21:00:01.000Z", "2027-01-01"],
	// Month boundary.
	["Istanbul first hours of a month", "2026-02-28T22:15:00.000Z", "2026-03-01"],
] as const;

function wrapper() {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return ({ children }: { children: React.ReactNode }) => (
		<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
	);
}

async function renderWithRouter(ui: React.ReactElement) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const rootRoute = createRootRoute();
	const indexRoute = createRoute({
		getParentRoute: () => rootRoute,
		path: "/",
		component: () => ui,
	});
	const router = createRouter({
		routeTree: rootRoute.addChildren([indexRoute]),
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	await router.load();
	return render(
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
}

const card = {
	cardId: "card-1",
	code: "BONUS",
	status: "ACTIVE",
	revisionNo: 4,
	displayName: "Garanti Bonus",
	issuer: "Garanti",
	statementDay: 15,
	dueDay: 25,
	creditLimit: "50000.00",
	lastFour: "1234",
	note: null,
	createdAt: "2026-03-29T10:00:00Z",
	liveLiabilityBalance: "0.00",
} as const;

const purchase = {
	purchaseId: "pur-1",
	cardId: "card-1",
	status: "POSTED",
	revisionNo: 1,
	amount: "500.00",
	personalExpenseAmount: "500.00",
	externalReceivableAmount: "0.00",
	purchaseCategory: "FOOD_GROCERY",
	merchant: "Metro Market",
	description: null,
	installmentCount: 1,
	split: null,
	purchaseDate: "2026-03-29",
	occurredAt: "2026-03-29T10:00:00Z",
} as const;

describe.each(FIXED_INSTANTS)(
	"G1E-D cancellation timestamp: %s",
	(_label, instant, istanbulDate) => {
		beforeEach(() => {
			vi.clearAllMocks();
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(new Date(instant));
		});
		afterEach(() => {
			vi.useRealTimers();
		});

		it("card archive sends the exact current instant", async () => {
			const archive = vi
				.spyOn(creditCardsApi, "archiveCreditCard")
				.mockResolvedValue({} as never);
			render(
				<CardArchiveModal
					card={card as never}
					isOpen={true}
					onClose={vi.fn()}
					onSuccess={vi.fn()}
				/>,
				{ wrapper: wrapper() },
			);
			fireEvent.click(screen.getByRole("button", { name: /Kartı Arşivle/i }));
			await waitFor(() => expect(archive).toHaveBeenCalledTimes(1));
			const body = archive.mock.calls[0]?.[1] as { occurredAt: string };
			expect(body.occurredAt).toBe(instant);
			expect(formatIstanbulDateTimeLocal(new Date(body.occurredAt))).toMatch(
				new RegExp(`^${istanbulDate}T`),
			);
		});

		it("unshared purchase void sends NO client time (INT-01: server stamps it)", async () => {
			vi.spyOn(creditCardsApi, "fetchCreditCard").mockResolvedValue({
				card,
			} as never);
			vi.spyOn(creditCardsApi, "fetchCreditCardPurchase").mockResolvedValue({
				purchase,
			} as never);
			const voidFn = vi
				.spyOn(creditCardsApi, "voidCreditCardPurchase")
				.mockResolvedValue({} as never);
			await renderWithRouter(
				<PurchaseDetailPage cardId="card-1" purchaseId="pur-1" />,
			);
			await waitFor(() =>
				expect(screen.getByTestId("void-purchase-btn")).toBeInTheDocument(),
			);
			fireEvent.click(screen.getByTestId("void-purchase-btn"));
			await waitFor(() =>
				expect(
					screen.getByTestId("confirm-void-purchase-btn"),
				).toBeInTheDocument(),
			);
			fireEvent.click(screen.getByTestId("confirm-void-purchase-btn"));
			await waitFor(() => expect(voidFn).toHaveBeenCalledTimes(1));
			const body = voidFn.mock.calls[0]?.[2] as object;
			expect("occurredAt" in body).toBe(false);
		});

		it("split void sends NO client time (INT-01: server stamps it)", async () => {
			vi.spyOn(creditCardsApi, "fetchCreditCard").mockResolvedValue({
				card,
			} as never);
			vi.spyOn(creditCardsApi, "fetchCreditCardPurchase").mockResolvedValue({
				purchase,
			} as never);
			vi.spyOn(creditCardsApi, "fetchPurchaseSplit").mockResolvedValue({
				split: {
					splitId: "split-1",
					purchaseId: "pur-1",
					cardId: "card-1",
					status: "ACTIVE",
					revisionNo: 3,
					splitMethod: "EQUAL",
					grossAmount: "500.00",
					userShareAmount: "250.00",
					externalShareAmount: "250.00",
					userWeight: null,
					participants: [],
				},
			} as never);
			const post = vi.mocked(client.apiPost).mockResolvedValue({} as never);
			await renderWithRouter(
				<SplitDetailPage cardId="card-1" purchaseId="pur-1" />,
			);
			await waitFor(() =>
				expect(screen.getByTestId("void-split-btn")).toBeInTheDocument(),
			);
			fireEvent.click(screen.getByTestId("void-split-btn"));
			const confirm = await screen.findByTestId("confirm-void-split-btn");
			// DEC-I1: a split-only cancel stores no reason, so none is asked for.
			expect(screen.queryByRole("textbox")).toBeNull();
			const form = confirm.closest("form");
			if (!form) throw new Error("void split form not found");
			fireEvent.submit(form);
			await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
			const body = post.mock.calls[0]?.[1] as Record<string, unknown>;
			expect("occurredAt" in body).toBe(false);
			expect("reasonNote" in body).toBe(false);
		});
	},
);

describe("G1E-D statement default period uses the Istanbul calendar, not the device", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("defaults the statement month to the Istanbul month near a month boundary", async () => {
		// 28 Feb 22:15Z is already 1 March in Istanbul (UTC+3); a device in the
		// Americas still reads 28 Feb.
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-02-28T22:15:00.000Z"));
		vi.spyOn(creditCardsApi, "fetchCreditCard").mockResolvedValue({
			card,
		} as never);
		render(<StatementForm mode="create" cardId="card-1" />, {
			wrapper: wrapper(),
		});
		const input = (await screen.findByLabelText(
			/Dönem \(Yıl-Ay\)/i,
		)) as HTMLInputElement;
		expect(input.value).toBe("2026-03");
	});
});

describe("G1E-D retry keeps the SAME occurredAt and key until a definite rejection", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-12-11T21:30:00.000Z"));
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	const archiveButton = () =>
		screen.getByRole("button", { name: /Kartı Arşivle/i });

	it("replays the identical instant and key after a lost response", async () => {
		const archive = vi
			.spyOn(creditCardsApi, "archiveCreditCard")
			.mockRejectedValueOnce(
				new ApiError({ status: 0, code: "NETWORK_ERROR", message: "lost" }),
			)
			.mockResolvedValue({} as never);
		render(
			<CardArchiveModal
				card={card as never}
				isOpen={true}
				onClose={vi.fn()}
				onSuccess={vi.fn()}
			/>,
			{ wrapper: wrapper() },
		);
		fireEvent.click(archiveButton());
		await waitFor(() => expect(archive).toHaveBeenCalledTimes(1));
		vi.setSystemTime(new Date("2026-12-11T21:30:07.123Z"));
		await waitFor(() => expect(archiveButton()).not.toBeDisabled());
		fireEvent.click(archiveButton());
		await waitFor(() => expect(archive).toHaveBeenCalledTimes(2));
		const [, b1, k1] = archive.mock.calls[0] as [
			string,
			{ occurredAt: string },
			string,
		];
		const [, b2, k2] = archive.mock.calls[1] as [
			string,
			{ occurredAt: string },
			string,
		];
		expect(b2.occurredAt).toBe(b1.occurredAt);
		expect(k2).toBe(k1);
	});

	it("takes a fresh instant after the server definitely rejected the first attempt", async () => {
		const archive = vi
			.spyOn(creditCardsApi, "archiveCreditCard")
			.mockRejectedValueOnce(
				new ApiError({ status: 422, code: "VALIDATION_ERROR", message: "no" }),
			)
			.mockResolvedValue({} as never);
		render(
			<CardArchiveModal
				card={card as never}
				isOpen={true}
				onClose={vi.fn()}
				onSuccess={vi.fn()}
			/>,
			{ wrapper: wrapper() },
		);
		fireEvent.click(archiveButton());
		await waitFor(() => expect(archive).toHaveBeenCalledTimes(1));
		vi.setSystemTime(new Date("2026-12-11T21:35:00.000Z"));
		await waitFor(() => expect(archiveButton()).not.toBeDisabled());
		fireEvent.click(archiveButton());
		await waitFor(() => expect(archive).toHaveBeenCalledTimes(2));
		const b2 = archive.mock.calls[1]?.[1] as { occurredAt: string };
		expect(b2.occurredAt).toBe("2026-12-11T21:35:00.000Z");
	});
});
