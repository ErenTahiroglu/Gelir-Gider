import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TransactionDetailDrawer } from "../src/components/transactions/TransactionDetailDrawer";

function createTestQueryClient() {
	return new QueryClient({
		defaultOptions: {
			queries: { retry: false },
			mutations: { retry: false },
		},
	});
}

describe("Transaction Detail Drawer & Void Flow — F3", () => {
	let queryClient: QueryClient;

	beforeEach(() => {
		queryClient = createTestQueryClient();
		vi.restoreAllMocks();
	});

	afterEach(() => {
		queryClient.clear();
	});

	const mockTx = {
		transactionId: "tx-void-test-1",
		kind: "MANUAL_EXPENSE",
		status: "ACTIVE",
		revisionNo: 2,
		occurredAt: "2026-09-28T14:00:00Z",
		payload: {
			amount: "175.00",
			merchant: "Kitapçı",
			description: "Roman",
		},
		createdAt: "2026-09-28T14:00:00Z",
		latestRevisionCreatedAt: "2026-09-28T14:00:00Z",
	};

	const mockRevisions = [
		{
			revisionNo: 2,
			operation: "UPDATE",
			occurredAt: "2026-09-28T14:30:00Z",
			payload: { amount: "175.00" },
			reasonCode: "USER_EDIT",
			reasonNote: "Tutar güncellendi",
			createdAt: "2026-09-28T14:30:00Z",
		},
		{
			revisionNo: 1,
			operation: "CREATE",
			occurredAt: "2026-09-28T14:00:00Z",
			payload: { amount: "150.00" },
			reasonCode: null,
			reasonNote: null,
			createdAt: "2026-09-28T14:00:00Z",
		},
	];

	it("renders transaction detail, revision timeline and executes void with fresh expectedRevisionNo", async () => {
		const capturedVoid: {
			payload: Record<string, any> | null;
			headers: Headers | null;
		} = {
			payload: null,
			headers: null,
		};
		let reads = 0;
		const voids: (RequestInit | undefined)[] = [];

		global.fetch = vi
			.fn()
			.mockImplementation((url: string, init?: RequestInit) => {
				if (url.includes("/transactions/tx-void-test-1/revisions")) {
					return Promise.resolve({
						ok: true,
						status: 200,
						json: () =>
							Promise.resolve({
								transactionId: "tx-void-test-1",
								revisions: mockRevisions,
								nextCursor: null,
							}),
						headers: new Headers({ "content-type": "application/json" }),
					});
				}
				if (url.includes("/transactions/tx-void-test-1")) {
					reads++;
					return Promise.resolve({
						ok: true,
						status: 200,
						json: () => Promise.resolve(mockTx),
						headers: new Headers({ "content-type": "application/json" }),
					});
				}
				if (
					url.includes("/manual-expenses/tx-void-test-1/void") &&
					init?.method === "POST"
				) {
					voids.push(init);
					if (voids.length < 3) {
						return Promise.resolve(
							Response.json(
								{ error: { code: "MANUAL_EXPENSE_ALREADY_VOID" } },
								{ status: voids.length === 1 ? 500 : 409 },
							),
						);
					}
					capturedVoid.payload = JSON.parse(init.body as string);
					capturedVoid.headers = new Headers(init.headers);
					return Promise.resolve({
						ok: true,
						status: 200,
						json: () =>
							Promise.resolve({
								transactionId: "tx-void-test-1",
								revisionId: "rev-3",
								revisionNo: 3,
								operation: "VOID",
							}),
						headers: new Headers({ "content-type": "application/json" }),
					});
				}
				if (url.includes("/ledger/accounts")) {
					return Promise.resolve({
						ok: true,
						status: 200,
						json: () => Promise.resolve({ accounts: [], nextCursor: null }),
						headers: new Headers({ "content-type": "application/json" }),
					});
				}
				if (url.includes("/spending/categories")) {
					return Promise.resolve({
						ok: true,
						status: 200,
						json: () => Promise.resolve({ categories: [] }),
						headers: new Headers({ "content-type": "application/json" }),
					});
				}
				if (url.includes("/spending/category-assignments")) {
					return Promise.resolve({
						ok: true,
						status: 200,
						json: () => Promise.resolve({ assignments: {} }),
						headers: new Headers({ "content-type": "application/json" }),
					});
				}
				return Promise.reject(new Error(`Unhandled URL: ${url}`));
			});

		render(
			<QueryClientProvider client={queryClient}>
				<TransactionDetailDrawer
					transactionId="tx-void-test-1"
					isOpen={true}
					onClose={vi.fn()}
				/>
			</QueryClientProvider>,
		);

		await waitFor(() => {
			expect(screen.getByTestId("detail-content")).toBeInTheDocument();
		});

		expect(screen.getByText("Kitapçı")).toBeInTheDocument();
		expect(screen.getByText("-₺175,00")).toBeInTheDocument();

		// Action buttons visible for active MANUAL_EXPENSE
		const voidTriggerBtn = screen.getByTestId("detail-void-btn");
		expect(voidTriggerBtn).toBeInTheDocument();
		expect(screen.getByTestId("detail-edit-btn")).toBeInTheDocument();

		// Open void confirmation dialog
		fireEvent.click(voidTriggerBtn);

		await waitFor(() => {
			expect(screen.getByTestId("void-confirm-btn")).toBeInTheDocument();
		});
		expect(
			screen.getByText(/iade edildiyse harcamayı iptal etmeyin/),
		).toBeInTheDocument();

		// Enter optional reason
		const reasonInput = screen.getByTestId("void-reason-input");
		fireEvent.change(reasonInput, { target: { value: "İptal denemesi" } });

		// Confirm void
		const confirmBtn = screen.getByTestId("void-confirm-btn");
		fireEvent.click(confirmBtn);
		expect(
			await screen.findByText(/tamamlanıp tamamlanmadığı doğrulanamadı/),
		).toBeInTheDocument();
		// A refusal says why, and the record is read again.
		const readsBefore = reads;
		fireEvent.click(screen.getByTestId("void-retry-btn"));
		expect(
			await screen.findByText(/harcama zaten iptal edilmiş/i),
		).toBeInTheDocument();
		// It is not open any more: the form sends what it shows.
		expect(screen.queryByTestId("void-retry-btn")).toBeNull();
		await waitFor(() => expect(reads).toBeGreaterThan(readsBefore));
		fireEvent.change(screen.getByTestId("void-reason-input"), {
			target: { value: "Yeni neden" },
		});
		fireEvent.click(screen.getByTestId("void-confirm-btn"));

		await waitFor(() => {
			expect(capturedVoid.payload).not.toBeNull();
		});

		expect(capturedVoid.payload?.expectedRevisionNo).toBe(2);
		expect(JSON.parse(voids[1]?.body as string).reason).toBe("İptal denemesi");
		expect(capturedVoid.payload?.reason).toBe("Yeni neden");
		expect(capturedVoid.headers?.get("Idempotency-Key")).toBeTruthy();
	});

	it("does not offer edit or void buttons for VOIDED transactions", async () => {
		const voidedTx = {
			...mockTx,
			status: "VOIDED",
		};

		global.fetch = vi.fn().mockImplementation((url: string) => {
			if (url.includes("/transactions/tx-void-test-1/revisions")) {
				return Promise.resolve({
					ok: true,
					status: 200,
					json: () =>
						Promise.resolve({
							transactionId: "tx-void-test-1",
							revisions: mockRevisions,
							nextCursor: null,
						}),
					headers: new Headers({ "content-type": "application/json" }),
				});
			}
			if (url.includes("/transactions/tx-void-test-1")) {
				return Promise.resolve({
					ok: true,
					status: 200,
					json: () => Promise.resolve(voidedTx),
					headers: new Headers({ "content-type": "application/json" }),
				});
			}
			if (url.includes("/ledger/accounts")) {
				return Promise.resolve({
					ok: true,
					status: 200,
					json: () => Promise.resolve({ accounts: [], nextCursor: null }),
					headers: new Headers({ "content-type": "application/json" }),
				});
			}
			if (url.includes("/spending/categories")) {
				return Promise.resolve({
					ok: true,
					status: 200,
					json: () => Promise.resolve({ categories: [] }),
					headers: new Headers({ "content-type": "application/json" }),
				});
			}
			return Promise.reject(new Error(`Unhandled URL: ${url}`));
		});

		render(
			<QueryClientProvider client={queryClient}>
				<TransactionDetailDrawer
					transactionId="tx-void-test-1"
					isOpen={true}
					onClose={vi.fn()}
				/>
			</QueryClientProvider>,
		);

		await waitFor(() => {
			expect(screen.getByTestId("detail-content")).toBeInTheDocument();
		});

		expect(screen.queryByTestId("detail-void-btn")).not.toBeInTheDocument();
		expect(screen.queryByTestId("detail-edit-btn")).not.toBeInTheDocument();
		expect(screen.getByTestId("detail-voided-badge")).toBeInTheDocument();
	});

	it("leads from a card purchase to the page where it can be corrected", async () => {
		const tx = {
			...mockTx,
			kind: "CREDIT_CARD_PURCHASE",
			payload: {
				eventId: "p-1",
				cardId: "card-1",
				amount: "175.00",
				purchaseCategory: "UNCLASSIFIED",
			},
		};
		global.fetch = vi.fn().mockImplementation((url: string) =>
			Promise.resolve({
				ok: true,
				status: 200,
				json: () =>
					Promise.resolve(
						url.includes("/revisions")
							? { revisions: [], nextCursor: null }
							: url.includes("/transactions/")
								? tx
								: {
										accounts: [],
										nextCursor: null,
										categories: [],
										assignments: {},
									},
					),
				headers: new Headers({ "content-type": "application/json" }),
			}),
		);
		const rootRoute = createRootRoute({
			component: () => (
				<TransactionDetailDrawer
					transactionId="tx-void-test-1"
					isOpen={true}
					onClose={vi.fn()}
				/>
			),
		});
		const router = createRouter({
			routeTree: rootRoute,
			history: createMemoryHistory({ initialEntries: ["/"] }),
		});
		await router.load();
		render(
			<QueryClientProvider client={queryClient}>
				<RouterProvider router={router} />
			</QueryClientProvider>,
		);
		const link = await screen.findByRole("link", { name: "Harcamayı aç" });
		expect(link).toHaveAttribute("href", "/cards/card-1/purchases/p-1");
		expect(screen.getByText("Sınıflanmamış")).toBeInTheDocument();
	});

	const show = (transaction: Record<string, unknown>) => {
		const answer = (url: string) => {
			if (url.includes("/revisions"))
				return { revisions: [], nextCursor: null };
			if (url.includes("/refunds?")) {
				return {
					gross: "175.00",
					refunded: "0.00",
					net: "175.00",
					userShare: "175.00",
					netUserShare: "175.00",
					purchasedOn: "2026-05-10",
					people: [],
					refunds: [],
				};
			}
			if (url.includes("/ledger/accounts")) {
				return { accounts: [], nextCursor: null };
			}
			if (url.includes("/transactions/")) return transaction;
			return { categories: [], assignments: {} };
		};
		global.fetch = vi.fn().mockImplementation(async (url: string) => ({
			ok: true,
			status: 200,
			json: async () => answer(url),
			headers: new Headers({ "content-type": "application/json" }),
		}));
		const router = createRouter({
			routeTree: createRootRoute({
				component: () => (
					<TransactionDetailDrawer
						transactionId="tx-void-test-1"
						isOpen={true}
						onClose={vi.fn()}
					/>
				),
			}),
			history: createMemoryHistory({ initialEntries: ["/"] }),
		});
		render(
			<QueryClientProvider client={queryClient}>
				<RouterProvider router={router} />
			</QueryClientProvider>,
		);
	};

	it("records a refund of a cash expense from its own page", async () => {
		show(mockTx);
		expect(
			await screen.findByRole("region", { name: "İadeler" }),
		).toBeInTheDocument();
	});

	it("a refund leads to what was refunded, and is no expense", async () => {
		show({
			...mockTx,
			kind: "PURCHASE_REFUND",
			payload: { amount: "60.00", purchaseTransactionId: "tx-first" },
		});
		expect(
			await screen.findByRole("link", { name: "İade edilen harcamayı aç" }),
		).toBeInTheDocument();
		expect(screen.getByText("₺60,00")).toBeInTheDocument();
		expect(screen.queryByTestId("detail-void-btn")).toBeNull();
		expect(screen.queryByRole("region", { name: "İadeler" })).toBeNull();
	});
});
