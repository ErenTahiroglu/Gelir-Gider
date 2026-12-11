/**
 * G1-E Defect B: successful writes must look successful.
 * The mocked responses below use the REAL backend shapes (card: flat lifecycle
 * result; entitlement/receipt: wrapped {entitlement}/{receipt}). The previous
 * tests mocked the frontend-typed shape, so they passed over the bug.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import type React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as cardsApi from "../src/api/credit-cards-api";
import { ApiError, isNetworkUncertainError } from "../src/api/errors";
import * as incomeApi from "../src/api/income-api";
import * as manualExpensesApi from "../src/api/manual-expenses-api";
import { CardForm } from "../src/components/cards/CardForm";
import { EntitlementForm } from "../src/components/income/EntitlementForm";
import { IncomeReceiptForm } from "../src/components/income/IncomeReceiptForm";
import { SAVED_BUT_SCREEN_FAILED_MESSAGE } from "../src/lib/post-write";

vi.mock("../src/api/credit-cards-api");
vi.mock("../src/api/income-api");
vi.mock("../src/api/manual-expenses-api");

const mockNavigate = vi.fn();
vi.mock("@tanstack/react-router", () => ({
	Link: ({
		children,
		to,
		...props
	}: React.AnchorHTMLAttributes<HTMLAnchorElement> & { to?: string }) => (
		<a href={to} {...props}>
			{children}
		</a>
	),
	useNavigate: () => mockNavigate,
	useParams: () => ({}),
	useSearch: () => ({}),
}));

function wrap(ui: React.ReactElement) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
	);
}

const source = {
	sourceId: "src-1",
	code: "MAAS",
	name: "Maaş",
	nature: "REGULAR",
	referenceMethod: "FIXED_MONTHLY",
	expectedMonthlyAmount: "30000.00",
	seasonalMonthsPerYear: null,
	rollingMedianMonths: null,
	incomeAccountId: "acc-inc",
	archivedAt: null,
} as never;
const asset = {
	id: "acc-1",
	accountId: "acc-1",
	code: "USR_KASA",
	name: "Kasa",
	accountType: "ASSET",
	normalBalance: "DEBIT",
	currency: "TRY",
	balance: "0.00",
	archived: false,
	createdAt: "2026-12-11T00:00:00.000Z",
	updatedAt: "2026-12-11T00:00:00.000Z",
} as never;

const cardOk = (replay = false) => ({
	cardId: "card-new",
	revisionId: "rev-1",
	revisionNo: 1,
	operation: "CREATE",
	status: "ACTIVE",
	idempotentReplay: replay,
	snapshot: {},
});

function fillCard() {
	fireEvent.change(screen.getByLabelText(/Kart Kodu/i), {
		target: { value: "BONUS" },
	});
	fireEvent.change(screen.getByLabelText(/Kart Adı/i), {
		target: { value: "Garanti Bonus" },
	});
	fireEvent.change(screen.getByLabelText(/Banka \/ Kuruluş/i), {
		target: { value: "Garanti" },
	});
	fireEvent.change(screen.getByLabelText(/Kredi Limiti/i), {
		target: { value: "50000.00" },
	});
	fireEvent.change(screen.getByLabelText(/Hesap Kesim Günü/i), {
		target: { value: "15" },
	});
	fireEvent.change(screen.getByLabelText(/Son Ödeme Günü/i), {
		target: { value: "25" },
	});
}

describe("G1-E Defect B: credit card create", () => {
	beforeEach(() => vi.clearAllMocks());
	afterEach(() => cleanup());

	it("success: passes the new card id to onSuccess (flat backend shape)", async () => {
		vi.mocked(cardsApi.createCreditCard).mockResolvedValue(cardOk() as never);
		const onSuccess = vi.fn();
		wrap(<CardForm mode="create" onSuccess={onSuccess} />);
		fillCard();
		fireEvent.click(screen.getByRole("button", { name: /Kartı Oluştur/i }));
		await waitFor(() =>
			expect(onSuccess).toHaveBeenCalledWith(
				expect.objectContaining({ cardId: "card-new" }),
			),
		);
		expect(screen.queryByTestId("card-form-error")).toBeNull();
	});

	it("rejected write: shows the error and does not call onSuccess", async () => {
		vi.mocked(cardsApi.createCreditCard).mockRejectedValue(
			new ApiError({
				status: 409,
				code: "CREDIT_CARD_CODE_CONFLICT",
				message: "kod kullanımda",
			}),
		);
		const onSuccess = vi.fn();
		wrap(<CardForm mode="create" onSuccess={onSuccess} />);
		fillCard();
		fireEvent.click(screen.getByRole("button", { name: /Kartı Oluştur/i }));
		await waitFor(() =>
			expect(screen.getByTestId("card-form-error")).toBeDefined(),
		);
		expect(onSuccess).not.toHaveBeenCalled();
		expect(screen.getByTestId("card-form-error").textContent).not.toBe(
			SAVED_BUT_SCREEN_FAILED_MESSAGE,
		);
	});

	it("saved on the server but the screen step fails: says it was saved, not a raw error", async () => {
		vi.mocked(cardsApi.createCreditCard).mockResolvedValue(cardOk() as never);
		const onSuccess = vi.fn(() => {
			throw new TypeError("navigation blew up");
		});
		wrap(<CardForm mode="create" onSuccess={onSuccess} />);
		fillCard();
		fireEvent.click(screen.getByRole("button", { name: /Kartı Oluştur/i }));
		await waitFor(() =>
			expect(screen.getByTestId("card-form-error").textContent).toBe(
				SAVED_BUT_SCREEN_FAILED_MESSAGE,
			),
		);
		expect(screen.getByTestId("card-form-error").textContent).not.toMatch(
			/Cannot read|undefined/i,
		);
	});

	it("a response without a card id is reported as saved-but-screen-failed", async () => {
		vi.mocked(cardsApi.createCreditCard).mockResolvedValue({
			card: { cardId: "x" },
		} as never); // the OLD wrong shape
		const onSuccess = vi.fn();
		wrap(<CardForm mode="create" onSuccess={onSuccess} />);
		fillCard();
		fireEvent.click(screen.getByRole("button", { name: /Kartı Oluştur/i }));
		await waitFor(() =>
			expect(screen.getByTestId("card-form-error").textContent).toBe(
				SAVED_BUT_SCREEN_FAILED_MESSAGE,
			),
		);
		expect(onSuccess).not.toHaveBeenCalled();
	});

	it("idempotent replay is treated as success and a retry reuses the same key", async () => {
		vi.mocked(cardsApi.createCreditCard)
			.mockRejectedValueOnce(new TypeError("Failed to fetch"))
			.mockResolvedValueOnce(cardOk(true) as never);
		const onSuccess = vi.fn();
		wrap(<CardForm mode="create" onSuccess={onSuccess} />);
		fillCard();
		const btn = screen.getByRole("button", { name: /Kartı Oluştur/i });
		fireEvent.click(btn);
		await waitFor(() =>
			expect(cardsApi.createCreditCard).toHaveBeenCalledTimes(1),
		);
		await waitFor(() =>
			expect(screen.getByTestId("card-form-error")).toBeDefined(),
		);
		fireEvent.click(screen.getByRole("button", { name: /Kartı Oluştur/i }));
		await waitFor(() => expect(onSuccess).toHaveBeenCalled());
		const calls = vi.mocked(cardsApi.createCreditCard).mock.calls;
		expect(calls[1]?.[1]).toBe(calls[0]?.[1]); // same idempotency key
	});

	it("an accidental double click sends one request", async () => {
		let release!: (v: unknown) => void;
		vi.mocked(cardsApi.createCreditCard).mockReturnValue(
			new Promise((r) => {
				release = r;
			}) as never,
		);
		wrap(<CardForm mode="create" onSuccess={vi.fn()} />);
		fillCard();
		const btn = screen.getByRole("button", { name: /Kartı Oluştur/i });
		fireEvent.click(btn);
		fireEvent.click(btn);
		release(cardOk());
		await waitFor(() =>
			expect(cardsApi.createCreditCard).toHaveBeenCalledTimes(1),
		);
	});
});

describe("G1-E Defect B: expected income (entitlement) create", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(incomeApi.fetchAllActiveIncomeSources).mockResolvedValue([
			source,
		]);
	});
	afterEach(() => cleanup());

	async function fill() {
		await waitFor(() =>
			expect(screen.getByLabelText(/Düzenli Gelir Kaynağı/i)).toBeDefined(),
		);
		fireEvent.change(screen.getByLabelText(/Düzenli Gelir Kaynağı/i), {
			target: { value: "src-1" },
		});
		fireEvent.change(screen.getByLabelText(/Dönem Ayı/i), {
			target: { value: "2026-12" },
		});
		fireEvent.change(screen.getByLabelText(/Beklenen Tutar/i), {
			target: { value: "30000" },
		});
	}

	it("success: navigates to the created entitlement id (wrapped backend shape), never to 'undefined'", async () => {
		vi.mocked(incomeApi.createIncomeEntitlement).mockResolvedValue({
			entitlement: { entitlementId: "ent-9" },
			idempotentReplay: false,
		} as never);
		wrap(<EntitlementForm />);
		await fill();
		fireEvent.click(screen.getByTestId("btn-submit-entitlement"));
		await waitFor(() =>
			expect(mockNavigate).toHaveBeenCalledWith({
				to: "/income/entitlements/$entitlementId",
				params: { entitlementId: "ent-9" },
			}),
		);
	});

	it("rejected write: shows the server message, no navigation", async () => {
		vi.mocked(incomeApi.createIncomeEntitlement).mockRejectedValue(
			new ApiError({
				status: 409,
				code: "INCOME_INVALID_INPUT",
				message: "geçersiz",
			}),
		);
		wrap(<EntitlementForm />);
		await fill();
		fireEvent.click(screen.getByTestId("btn-submit-entitlement"));
		await waitFor(() => expect(screen.getByRole("alert")).toBeDefined());
		expect(mockNavigate).not.toHaveBeenCalled();
	});

	it("saved but response lacks the id: says saved, does not navigate to undefined", async () => {
		vi.mocked(incomeApi.createIncomeEntitlement).mockResolvedValue({
			entitlementId: "ent-old-shape",
		} as never);
		wrap(<EntitlementForm />);
		await fill();
		fireEvent.click(screen.getByTestId("btn-submit-entitlement"));
		await waitFor(() =>
			expect(screen.getByRole("alert").textContent).toBe(
				SAVED_BUT_SCREEN_FAILED_MESSAGE,
			),
		);
		expect(mockNavigate).not.toHaveBeenCalled();
	});

	it("retry after an uncertain outcome reuses the key; double click sends once", async () => {
		vi.mocked(incomeApi.createIncomeEntitlement)
			.mockRejectedValueOnce(new TypeError("Failed to fetch"))
			.mockResolvedValueOnce({
				entitlement: { entitlementId: "ent-9" },
				idempotentReplay: true,
			} as never);
		wrap(<EntitlementForm />);
		await fill();
		const btn = screen.getByTestId("btn-submit-entitlement");
		fireEvent.click(btn);
		fireEvent.click(btn);
		await waitFor(() =>
			expect(
				screen.getByRole("button", { name: /Aynı Bilgilerle Tekrar Dene/i }),
			).toBeDefined(),
		);
		expect(incomeApi.createIncomeEntitlement).toHaveBeenCalledTimes(1);
		fireEvent.click(
			screen.getByRole("button", { name: /Aynı Bilgilerle Tekrar Dene/i }),
		);
		await waitFor(() => expect(mockNavigate).toHaveBeenCalled());
		const calls = vi.mocked(incomeApi.createIncomeEntitlement).mock.calls;
		expect(calls[1]?.[1]).toBe(calls[0]?.[1]);
	});
});

describe("G1-E Defect B: form locks once the outcome is saved or unknown", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(incomeApi.fetchAllActiveIncomeSources).mockResolvedValue([
			source,
		]);
		vi.mocked(manualExpensesApi.fetchAllLedgerAccounts).mockResolvedValue([
			asset,
		]);
	});
	afterEach(() => cleanup());

	async function fillEntitlement() {
		await waitFor(() =>
			expect(screen.getByLabelText(/Düzenli Gelir Kaynağı/i)).toBeDefined(),
		);
		fireEvent.change(screen.getByLabelText(/Düzenli Gelir Kaynağı/i), {
			target: { value: "src-1" },
		});
		fireEvent.change(screen.getByLabelText(/Dönem Ayı/i), {
			target: { value: "2026-12" },
		});
		fireEvent.change(screen.getByLabelText(/Beklenen Tutar/i), {
			target: { value: "30000" },
		});
	}

	async function fillReceipt() {
		await waitFor(() =>
			expect(
				[
					...(screen.getByLabelText(/Yatan Hesap/i) as HTMLSelectElement)
						.options,
				].length,
			).toBeGreaterThan(1),
		);
		fireEvent.change(screen.getByLabelText(/Gelir Kaynağı/i), {
			target: { value: "src-1" },
		});
		fireEvent.change(screen.getByLabelText(/Tahsil Edilen Tutar/i), {
			target: { value: "30000" },
		});
		fireEvent.change(screen.getByLabelText(/Yatan Hesap/i), {
			target: { value: "acc-1" },
		});
	}

	it("entitlement: after 'saved, screen failed' the inputs and submit are locked; no second write", async () => {
		vi.mocked(incomeApi.createIncomeEntitlement).mockResolvedValue({
			entitlementId: "old-shape",
		} as never);
		wrap(<EntitlementForm />);
		await fillEntitlement();
		fireEvent.click(screen.getByTestId("btn-submit-entitlement"));
		await waitFor(() =>
			expect(screen.getByRole("alert").textContent).toBe(
				SAVED_BUT_SCREEN_FAILED_MESSAGE,
			),
		);
		expect(screen.getByLabelText(/Beklenen Tutar/i).matches(":disabled")).toBe(
			true,
		);
		expect(
			(screen.getByTestId("btn-submit-entitlement") as HTMLButtonElement)
				.disabled,
		).toBe(true);
		fireEvent.click(screen.getByTestId("btn-submit-entitlement"));
		expect(incomeApi.createIncomeEntitlement).toHaveBeenCalledTimes(1);
	});

	it("receipt: after 'saved, screen failed' the inputs and submit are locked; no second write", async () => {
		vi.mocked(incomeApi.createIncomeReceipt).mockResolvedValue({
			receipt: {},
		} as never);
		wrap(<IncomeReceiptForm />);
		await fillReceipt();
		fireEvent.click(screen.getByTestId("btn-submit-receipt"));
		await waitFor(() =>
			expect(screen.getByRole("alert").textContent).toBe(
				SAVED_BUT_SCREEN_FAILED_MESSAGE,
			),
		);
		expect(
			screen.getByLabelText(/Tahsil Edilen Tutar/i).matches(":disabled"),
		).toBe(true);
		expect(
			(screen.getByTestId("btn-submit-receipt") as HTMLButtonElement).disabled,
		).toBe(true);
		fireEvent.click(screen.getByTestId("btn-submit-receipt"));
		expect(incomeApi.createIncomeReceipt).toHaveBeenCalledTimes(1);
	});

	it("entitlement: after an uncertain outcome the fields are locked, so an edit cannot become a second record; retry replays the same key and payload", async () => {
		vi.mocked(incomeApi.createIncomeEntitlement)
			.mockRejectedValueOnce(new TypeError("Failed to fetch"))
			.mockResolvedValueOnce({
				entitlement: { entitlementId: "ent-9" },
				idempotentReplay: true,
			} as never);
		wrap(<EntitlementForm />);
		await fillEntitlement();
		fireEvent.click(screen.getByTestId("btn-submit-entitlement"));
		await waitFor(() =>
			expect(
				screen.getByRole("button", { name: /Aynı Bilgilerle Tekrar Dene/i }),
			).toBeDefined(),
		);
		expect(screen.getByLabelText(/Beklenen Tutar/i).matches(":disabled")).toBe(
			true,
		);
		expect(
			(screen.getByTestId("btn-submit-entitlement") as HTMLButtonElement)
				.disabled,
		).toBe(true);
		fireEvent.click(
			screen.getByRole("button", { name: /Aynı Bilgilerle Tekrar Dene/i }),
		);
		await waitFor(() => expect(mockNavigate).toHaveBeenCalled());
		const calls = vi.mocked(incomeApi.createIncomeEntitlement).mock.calls;
		expect(calls).toHaveLength(2);
		expect(calls[1]?.[1]).toBe(calls[0]?.[1]);
		expect(calls[1]?.[0]).toEqual(calls[0]?.[0]);
	});

	it("receipt: a replay that fails with a non-definite status (409 in-flight) keeps the form locked and the retry available", async () => {
		vi.mocked(incomeApi.createIncomeReceipt)
			.mockRejectedValueOnce(new TypeError("Failed to fetch"))
			.mockRejectedValueOnce(
				new ApiError({
					status: 409,
					code: "INCOME_IDEMPOTENCY_CONFLICT",
					message: "in flight",
				}),
			);
		wrap(<IncomeReceiptForm />);
		await fillReceipt();
		fireEvent.click(screen.getByTestId("btn-submit-receipt"));
		const retry = () =>
			screen.getByRole("button", { name: /Aynı Bilgilerle Tekrar Dene/i });
		await waitFor(() => expect(retry()).toBeDefined());
		fireEvent.click(retry());
		await waitFor(() =>
			expect(incomeApi.createIncomeReceipt).toHaveBeenCalledTimes(2),
		);
		await waitFor(() => expect(retry()).toBeDefined());
		expect(
			screen.getByLabelText(/Tahsil Edilen Tutar/i).matches(":disabled"),
		).toBe(true);
		expect(
			(screen.getByTestId("btn-submit-receipt") as HTMLButtonElement).disabled,
		).toBe(true);
	});

	it("a 2xx response whose body cannot be parsed is an UNKNOWN outcome (locked, replay offered), not a plain rejection", async () => {
		vi.mocked(incomeApi.createIncomeReceipt).mockRejectedValue(
			new ApiError({
				status: 200,
				code: "UNPARSEABLE_RESPONSE",
				message: "Response could not be parsed as JSON",
			}),
		);
		wrap(<IncomeReceiptForm />);
		await fillReceipt();
		fireEvent.click(screen.getByTestId("btn-submit-receipt"));
		await waitFor(() =>
			expect(
				screen.getByRole("button", { name: /Aynı Bilgilerle Tekrar Dene/i }),
			).toBeDefined(),
		);
		expect(
			screen.getByLabelText(/Tahsil Edilen Tutar/i).matches(":disabled"),
		).toBe(true);
		expect(
			isNetworkUncertainError(
				new ApiError({ status: 400, code: "X", message: "x" }),
			),
		).toBe(false);
	});

	it("receipt: after an uncertain outcome the fields are locked; a definite server rejection of the retry unlocks the form", async () => {
		vi.mocked(incomeApi.createIncomeReceipt)
			.mockRejectedValueOnce(new TypeError("Failed to fetch"))
			.mockRejectedValueOnce(
				new ApiError({
					status: 400,
					code: "INCOME_INVALID_INPUT",
					message: "invalid",
				}),
			);
		wrap(<IncomeReceiptForm />);
		await fillReceipt();
		fireEvent.click(screen.getByTestId("btn-submit-receipt"));
		await waitFor(() =>
			expect(
				screen.getByRole("button", { name: /Aynı Bilgilerle Tekrar Dene/i }),
			).toBeDefined(),
		);
		expect(
			screen.getByLabelText(/Tahsil Edilen Tutar/i).matches(":disabled"),
		).toBe(true);
		fireEvent.click(
			screen.getByRole("button", { name: /Aynı Bilgilerle Tekrar Dene/i }),
		);
		await waitFor(() =>
			expect(
				screen.getByLabelText(/Tahsil Edilen Tutar/i).matches(":disabled"),
			).toBe(false),
		);
		expect(incomeApi.createIncomeReceipt).toHaveBeenCalledTimes(2);
	});
});

describe("G1-E Defect B: income receipt create", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(incomeApi.fetchAllActiveIncomeSources).mockResolvedValue([
			source,
		]);
		vi.mocked(manualExpensesApi.fetchAllLedgerAccounts).mockResolvedValue([
			asset,
		]);
	});
	afterEach(() => cleanup());

	async function fill() {
		await waitFor(() =>
			expect(screen.getByLabelText(/Yatan Hesap/i)).toBeDefined(),
		);
		await waitFor(() =>
			expect(
				[
					...(screen.getByLabelText(/Yatan Hesap/i) as HTMLSelectElement)
						.options,
				].length,
			).toBeGreaterThan(1),
		);
		fireEvent.change(screen.getByLabelText(/Gelir Kaynağı/i), {
			target: { value: "src-1" },
		});
		fireEvent.change(screen.getByLabelText(/Tahsil Edilen Tutar/i), {
			target: { value: "30000" },
		});
		fireEvent.change(screen.getByLabelText(/Yatan Hesap/i), {
			target: { value: "acc-1" },
		});
	}

	it("success: navigates to the created receipt id (wrapped backend shape)", async () => {
		vi.mocked(incomeApi.createIncomeReceipt).mockResolvedValue({
			receipt: { incomeReceiptId: "rec-7" },
			idempotentReplay: false,
		} as never);
		wrap(<IncomeReceiptForm />);
		await fill();
		fireEvent.click(screen.getByTestId("btn-submit-receipt"));
		await waitFor(() =>
			expect(mockNavigate).toHaveBeenCalledWith({
				to: "/income/receipts/$incomeReceiptId",
				params: { incomeReceiptId: "rec-7" },
			}),
		);
	});

	it("rejected write: error shown, no navigation", async () => {
		vi.mocked(incomeApi.createIncomeReceipt).mockRejectedValue(
			new ApiError({
				status: 400,
				code: "INCOME_INVALID_INPUT",
				message: "geçersiz",
			}),
		);
		wrap(<IncomeReceiptForm />);
		await fill();
		fireEvent.click(screen.getByTestId("btn-submit-receipt"));
		await waitFor(() => expect(screen.getByRole("alert")).toBeDefined());
		expect(mockNavigate).not.toHaveBeenCalled();
	});

	it("saved but navigation fails: says saved instead of a generic error", async () => {
		vi.mocked(incomeApi.createIncomeReceipt).mockResolvedValue({
			receipt: { incomeReceiptId: "rec-7" },
		} as never);
		mockNavigate.mockRejectedValueOnce(new Error("router down"));
		wrap(<IncomeReceiptForm />);
		await fill();
		fireEvent.click(screen.getByTestId("btn-submit-receipt"));
		await waitFor(() =>
			expect(screen.getByRole("alert").textContent).toBe(
				SAVED_BUT_SCREEN_FAILED_MESSAGE,
			),
		);
	});

	it("double click sends exactly one request", async () => {
		let release!: (v: unknown) => void;
		vi.mocked(incomeApi.createIncomeReceipt).mockReturnValue(
			new Promise((r) => {
				release = r;
			}) as never,
		);
		wrap(<IncomeReceiptForm />);
		await fill();
		const btn = screen.getByTestId("btn-submit-receipt");
		fireEvent.click(btn);
		fireEvent.click(btn);
		release({ receipt: { incomeReceiptId: "rec-7" } });
		await waitFor(() =>
			expect(incomeApi.createIncomeReceipt).toHaveBeenCalledTimes(1),
		);
	});
});

describe("G1-E Defect B: card update", () => {
	beforeEach(() => vi.clearAllMocks());
	afterEach(() => cleanup());
	const existing = {
		cardId: "card-1",
		code: "BONUS",
		status: "ACTIVE",
		revisionNo: 1,
		displayName: "Garanti Bonus",
		issuer: "Garanti",
		statementDay: 15,
		dueDay: 25,
		creditLimit: "50000.00",
		lastFour: "1234",
		note: null,
		createdAt: "2026-03-29T10:00:00Z",
	} as never;
	const flat = {
		cardId: "card-1",
		revisionId: "rev-2",
		revisionNo: 2,
		operation: "UPDATE",
		status: "ACTIVE",
		idempotentReplay: false,
		snapshot: {},
	};

	async function edit() {
		fireEvent.change(screen.getByLabelText(/Kart Adı/i), {
			target: { value: "Garanti Bonus Platinum" },
		});
		fireEvent.click(
			screen.getByRole("button", { name: /Değişiklikleri Kaydet/i }),
		);
	}

	it("success: passes the flat result to onSuccess", async () => {
		vi.mocked(cardsApi.updateCreditCard).mockResolvedValue(flat as never);
		const onSuccess = vi.fn();
		wrap(<CardForm mode="edit" card={existing} onSuccess={onSuccess} />);
		await edit();
		await waitFor(() =>
			expect(onSuccess).toHaveBeenCalledWith(
				expect.objectContaining({ cardId: "card-1" }),
			),
		);
	});

	it("saved on the server but the screen step throws: says saved, not a raw error", async () => {
		vi.mocked(cardsApi.updateCreditCard).mockResolvedValue(flat as never);
		const onSuccess = vi.fn(() => {
			throw new Error("router exploded");
		});
		wrap(<CardForm mode="edit" card={existing} onSuccess={onSuccess} />);
		await edit();
		await waitFor(() =>
			expect(screen.getByRole("alert").textContent).toBe(
				SAVED_BUT_SCREEN_FAILED_MESSAGE,
			),
		);
	});

	it("rejected update shows the mapped error and never claims it was saved", async () => {
		vi.mocked(cardsApi.updateCreditCard).mockRejectedValue(
			new ApiError({
				status: 409,
				code: "CREDIT_CARD_REVISION_CONFLICT",
				message: "conflict",
			}),
		);
		const onSuccess = vi.fn();
		wrap(<CardForm mode="edit" card={existing} onSuccess={onSuccess} />);
		await edit();
		await waitFor(() => expect(screen.getByRole("alert")).toBeDefined());
		expect(screen.getByRole("alert").textContent).not.toBe(
			SAVED_BUT_SCREEN_FAILED_MESSAGE,
		);
		expect(onSuccess).not.toHaveBeenCalled();
	});
});
