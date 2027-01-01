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
import { ApiError } from "../src/api/errors";
import * as peopleApi from "../src/api/people-api";
import * as api from "../src/api/reconciliation-api";
import {
	ReconciliationBadge,
	ReconciliationPanel,
} from "../src/components/cards/statements/ReconciliationPanel";

vi.mock("../src/api/reconciliation-api");
vi.mock("../src/api/people-api");

function show(node: ReactNode) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

const view = (
	over: Partial<api.ReconciliationView> = {},
): api.ReconciliationView => ({
	statementId: "s1",
	status: "NONE",
	revisionNo: null,
	staleReason: null,
	components: [],
	personalAmount: "0.00",
	externalAmountsByPerson: {},
	...over,
});

const PLAIN: api.DraftPurchase = {
	eventId: "plain",
	purchaseDate: "2026-09-02",
	amount: "1000.00",
	merchant: "Plain Shop",
	remainingAmount: "1000.00",
	split: null,
	usedInStatements: [],
};
const SHARED: api.DraftPurchase = {
	eventId: "shared",
	purchaseDate: "2026-09-03",
	amount: "300.00",
	merchant: "Shared Shop",
	remainingAmount: "300.00",
	split: {
		splitRevisionId: "rev-9",
		userShareAmount: "200.00",
		userRemainingAmount: "200.00",
		participants: [
			{
				personId: "p1",
				displayName: "Test Person",
				shareAmount: "100.00",
				remainingAmount: "100.00",
			},
		],
	},
	usedInStatements: [],
};
const draft = (
	over: Partial<api.ReconciliationDraft> = {},
): api.ReconciliationDraft => ({
	statementRevisionId: "stmt-rev-1",
	statementAmount: "1325.00",
	purchases: [PLAIN, SHARED],
	nextCursor: null,
	...over,
});

const panel = () => show(<ReconciliationPanel cardId="c1" statementId="s1" />);
const type = (label: RegExp | string, value: string) =>
	fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = (name: RegExp | string) =>
	fireEvent.click(screen.getByRole("button", { name }));
const pick = (merchant: string) =>
	fireEvent.click(screen.getByRole("checkbox", { name: new RegExp(merchant) }));
const saveButton = () =>
	screen.getByTestId("reconciliation-save") as HTMLButtonElement;
const saves = () => vi.mocked(api.saveReconciliation).mock.calls;
const remaining = () => screen.getByTestId("reconciliation-remaining");

beforeEach(() => {
	vi.mocked(api.fetchReconciliation).mockResolvedValue(view());
	vi.mocked(api.fetchReconciliationDraft).mockResolvedValue(draft());
	vi.mocked(api.saveReconciliation).mockResolvedValue(undefined);
	vi.mocked(peopleApi.fetchAllActivePeople).mockResolvedValue([]);
});
afterEach(() => {
	cleanup();
	vi.resetAllMocks();
});

describe("ReconciliationPanel", () => {
	it("starts with no component and no filled amount", async () => {
		panel();
		await screen.findByText(/henüz mutabık değil/i);
		await screen.findByRole("checkbox", { name: /Plain Shop/ });
		expect(document.querySelectorAll('input[type="text"]')).toHaveLength(0);
		pick("Plain Shop");
		expect(
			(screen.getByLabelText(/Plain Shop.*kendi payım/i) as HTMLInputElement)
				.value,
		).toBe("");
		expect(saveButton().disabled).toBe(true);
		expect(remaining().textContent).toContain("1.325,00");
	});

	it("saves only what the user entered, to the exact kuruş", async () => {
		panel();
		await screen.findByRole("checkbox", { name: /Plain Shop/ });
		pick("Plain Shop");
		type(/Plain Shop.*kendi payım/i, "1.000,00");
		pick("Shared Shop");
		type(/Shared Shop.*kendi payım/i, "200");
		type(/Shared Shop.*Test Person/i, "100");
		click(/ücret veya düzeltme ekle/i);
		type(/düzeltme 1 tutarı/i, "24,99");
		expect(remaining().textContent).toContain("0,01");
		expect(saveButton().disabled).toBe(true);
		type(/düzeltme 1 tutarı/i, "25,00");
		type(/düzeltme 1 türü/i, "FEE");
		expect(saveButton().disabled).toBe(false);
		click(/mutabakatı kaydet/i);

		await waitFor(() => expect(saves()).toHaveLength(1));
		expect(saves()[0]?.slice(0, 3)).toEqual([
			"c1",
			"s1",
			{
				statementRevisionId: "stmt-rev-1",
				components: [
					{
						componentType: "PURCHASE",
						amount: "1000.00",
						ownership: "PERSONAL",
						purchaseEventId: "plain",
					},
					{
						componentType: "PURCHASE",
						amount: "200.00",
						ownership: "PERSONAL",
						purchaseEventId: "shared",
						purchaseSplitRevisionId: "rev-9",
					},
					{
						componentType: "PURCHASE",
						amount: "100.00",
						ownership: "EXTERNAL_PERSON",
						personId: "p1",
						purchaseEventId: "shared",
						purchaseSplitRevisionId: "rev-9",
					},
					{
						componentType: "ADJUSTMENT",
						amount: "25.00",
						ownership: "PERSONAL",
						adjustmentKind: "FEE",
					},
				],
			},
		]);
	});

	it("requires a kind for an adjustment and rejects a malformed amount", async () => {
		vi.mocked(api.fetchReconciliationDraft).mockResolvedValue(
			draft({ purchases: [], statementAmount: "10.00" }),
		);
		panel();
		await screen.findByText(/seçilebilecek harcama yok/i);
		click(/ücret veya düzeltme ekle/i);
		type(/düzeltme 1 tutarı/i, "10");
		expect(saveButton().disabled).toBe(true);
		type(/düzeltme 1 türü/i, "OTHER");
		expect(saveButton().disabled).toBe(false);
		type(/düzeltme 1 tutarı/i, "10,005");
		expect(saveButton().disabled).toBe(true);
		expect(screen.getByRole("alert").textContent).toMatch(/tutar/i);
	});

	it("counts a refund line down", async () => {
		vi.mocked(api.fetchReconciliationDraft).mockResolvedValue(
			draft({ purchases: [PLAIN], statementAmount: "940.00" }),
		);
		panel();
		await screen.findByRole("checkbox", { name: /Plain Shop/ });
		pick("Plain Shop");
		type(/Plain Shop.*kendi payım/i, "1.000,00");
		click(/ücret veya düzeltme ekle/i);
		type(/düzeltme 1 türü/i, "REFUND");
		type(/düzeltme 1 tutarı/i, "60");
		expect(saveButton().disabled).toBe(false);
		click(/mutabakatı kaydet/i);
		await waitFor(() => expect(saves()).toHaveLength(1));
		expect(saves()[0]?.[2].components[1]).toMatchObject({
			amount: "60.00",
			adjustmentKind: "REFUND",
		});
	});

	it("warns when a purchase is already used by another statement", async () => {
		vi.mocked(api.fetchReconciliationDraft).mockResolvedValue(
			draft({ purchases: [{ ...PLAIN, usedInStatements: ["2026-08"] }] }),
		);
		panel();
		await screen.findByText(/2026-08 ekstresinde de kullanılmış/);
	});

	it("resends the same request with the same key after a lost response", async () => {
		vi.mocked(api.fetchReconciliationDraft).mockResolvedValue(
			draft({ purchases: [PLAIN], statementAmount: "1000.00" }),
		);
		vi.mocked(api.saveReconciliation).mockRejectedValueOnce(
			new ApiError({ status: 0, code: "NETWORK_ERROR", message: "x" }),
		);
		panel();
		await screen.findByRole("checkbox", { name: /Plain Shop/ });
		pick("Plain Shop");
		click(/tamamını yaz/i);
		click(/mutabakatı kaydet/i);
		await screen.findByTestId("reconciliation-retry");
		expect(saveButton().disabled).toBe(true);
		click(/yeniden dene/i);
		await waitFor(() => expect(saves()).toHaveLength(2));
		expect(saves()[1]).toEqual(saves()[0]);
	});

	it("re-reads and explains in Turkish after a conflict", async () => {
		vi.mocked(api.fetchReconciliationDraft).mockResolvedValue(
			draft({ purchases: [PLAIN], statementAmount: "1000.00" }),
		);
		vi.mocked(api.saveReconciliation).mockRejectedValueOnce(
			new ApiError({
				status: 409,
				code: "CREDIT_CARD_STATEMENT_RECONCILIATION_CONFLICT",
				message: "internal english detail",
			}),
		);
		panel();
		await screen.findByRole("checkbox", { name: /Plain Shop/ });
		pick("Plain Shop");
		click(/tamamını yaz/i);
		click(/mutabakatı kaydet/i);
		await screen.findByTestId("reconciliation-error");
		expect(
			screen.getByTestId("reconciliation-error").textContent,
		).not.toContain("internal english");
		await waitFor(() =>
			expect(vi.mocked(api.fetchReconciliationDraft).mock.calls.length).toBe(2),
		);
	});

	it("redoes a stale record against its revision, hiding internal reasons", async () => {
		vi.mocked(api.fetchReconciliation).mockResolvedValue(
			view({
				status: "STALE",
				revisionNo: 3,
				staleReason: "purchase event 1234 is now VOID",
			}),
		);
		vi.mocked(api.fetchReconciliationDraft).mockResolvedValue(
			draft({ purchases: [PLAIN], statementAmount: "1000.00" }),
		);
		panel();
		await screen.findByText(/güncel değil/i);
		expect(document.body.textContent).not.toContain("1234");
		await screen.findByRole("checkbox", { name: /Plain Shop/ });
		pick("Plain Shop");
		click(/tamamını yaz/i);
		click(/mutabakatı kaydet/i);
		await waitFor(() => expect(saves()).toHaveLength(1));
		expect(saves()[0]?.[2].expectedRevisionNo).toBe(3);
	});

	it("shows the stored result and opens the form only on request", async () => {
		vi.mocked(api.fetchReconciliation).mockResolvedValue(
			view({
				status: "RECONCILED",
				revisionNo: 1,
				personalAmount: "1225.00",
				externalAmountsByPerson: { p1: "100.00" },
			}),
		);
		panel();
		const summary = await screen.findByTestId("reconciliation-summary");
		expect(summary.textContent).toContain("1.225,00");
		expect(summary.textContent).toContain("100,00");
		expect(screen.queryByTestId("reconciliation-save")).toBeNull();
		click(/yeniden düzenle/i);
		await screen.findByTestId("reconciliation-save");
	});

	it("treats a voided record as final", async () => {
		vi.mocked(api.fetchReconciliation).mockResolvedValue(
			view({ status: "VOIDED", revisionNo: 2 }),
		);
		panel();
		await screen.findByText(/yeniden yapılamaz/i);
		expect(screen.queryByTestId("reconciliation-save")).toBeNull();
		expect(api.fetchReconciliationDraft).not.toHaveBeenCalled();
	});

	it("offers a retry when the status cannot be read", async () => {
		vi.mocked(api.fetchReconciliation).mockRejectedValue(
			new ApiError({ status: 500, code: "INTERNAL_ERROR", message: "x" }),
		);
		panel();
		await screen.findByTestId("reconciliation-load-error");
		expect(screen.queryByTestId("reconciliation-save")).toBeNull();
	});
});

const ONE = () => draft({ purchases: [PLAIN], statementAmount: "1000.00" });
const enterAll = async () => {
	await screen.findByRole("checkbox", { name: /Plain Shop/ });
	pick("Plain Shop");
	click(/tamamını yaz/i);
};
const conflict = () =>
	new ApiError({
		status: 409,
		code: "CREDIT_CARD_STATEMENT_RECONCILIATION_CONFLICT",
		message: "x",
	});
const reconciled = (revisionNo: number) =>
	view({ status: "RECONCILED", revisionNo, personalAmount: "1000.00" });

describe("ReconciliationPanel concurrent changes", () => {
	beforeEach(() => {
		vi.mocked(api.fetchReconciliationDraft).mockResolvedValue(ONE());
	});

	it("never rebases an edit onto a newer record without an explicit choice", async () => {
		vi.mocked(api.fetchReconciliation).mockResolvedValue(reconciled(1));
		vi.mocked(api.saveReconciliation).mockRejectedValueOnce(conflict());
		panel();
		await screen.findByTestId("reconciliation-summary");
		click(/yeniden düzenle/i);
		await enterAll();
		vi.mocked(api.fetchReconciliation).mockResolvedValue(reconciled(2));
		click(/mutabakatı kaydet/i);
		await screen.findByTestId("reconciliation-changed");
		expect(saveButton().disabled).toBe(true);
		click(/mutabakatı kaydet/i);
		expect(saves()).toHaveLength(1);
		click(/yeni kaydın üzerine yaz/i);
		click(/mutabakatı kaydet/i);
		await waitFor(() => expect(saves()).toHaveLength(2));
		expect(saves()[1]?.[2].expectedRevisionNo).toBe(2);
	});

	it("keeps the entered lines when another session reconciles first", async () => {
		vi.mocked(api.saveReconciliation).mockRejectedValueOnce(conflict());
		panel();
		await enterAll();
		vi.mocked(api.fetchReconciliation).mockResolvedValue(reconciled(1));
		click(/mutabakatı kaydet/i);
		await screen.findByTestId("reconciliation-changed");
		expect(screen.getByTestId("reconciliation-error")).toBeTruthy();
		expect(
			(screen.getByLabelText(/Plain Shop.*kendi payım/i) as HTMLInputElement)
				.value,
		).toBe("1000,00");
	});

	it("keeps the form and the pending request when a status re-read fails", async () => {
		vi.mocked(api.saveReconciliation).mockRejectedValueOnce(
			new ApiError({ status: 500, code: "INTERNAL_ERROR", message: "x" }),
		);
		panel();
		await enterAll();
		click(/mutabakatı kaydet/i);
		await screen.findByTestId("reconciliation-retry");
		vi.mocked(api.fetchReconciliation).mockRejectedValue(
			new ApiError({ status: 0, code: "NETWORK_ERROR", message: "x" }),
		);
		click(/vazgeç/i);
		await screen.findByTestId("reconciliation-stale-read");
		expect(screen.getByLabelText(/Plain Shop.*kendi payım/i)).toBeTruthy();
	});

	it("blocks saving until a changed purchase list is acknowledged", async () => {
		vi.mocked(api.fetchReconciliationDraft).mockResolvedValue(
			draft({ statementAmount: "1000.00" }),
		);
		vi.mocked(api.saveReconciliation).mockRejectedValueOnce(conflict());
		panel();
		await enterAll();
		pick("Shared Shop");
		type(/Shared Shop.*kendi payım/i, "200");
		type(/Plain Shop.*kendi payım/i, "800");
		vi.mocked(api.fetchReconciliationDraft).mockResolvedValue(
			draft({ statementAmount: "1000.00", purchases: [PLAIN] }),
		);
		click(/mutabakatı kaydet/i);
		await screen.findByTestId("reconciliation-drift");
		type(/Plain Shop.*kendi payım/i, "1000");
		expect(saveButton().disabled).toBe(true);
		click(/listeyi onayla/i);
		expect(saveButton().disabled).toBe(false);
	});

	it("closes the form and confirms after a successful save", async () => {
		panel();
		await enterAll();
		vi.mocked(api.fetchReconciliation).mockResolvedValue(reconciled(1));
		click(/mutabakatı kaydet/i);
		await screen.findByTestId("reconciliation-saved");
		await waitFor(() =>
			expect(screen.queryByTestId("reconciliation-save")).toBeNull(),
		);
		click(/yeniden düzenle/i);
		expect(screen.queryByTestId("reconciliation-saved")).toBeNull();
	});

	it("treats a changed purchase amount as a changed list", async () => {
		vi.mocked(api.saveReconciliation).mockRejectedValueOnce(conflict());
		panel();
		await enterAll();
		vi.mocked(api.fetchReconciliationDraft).mockResolvedValue(
			draft({
				statementAmount: "1000.00",
				purchases: [{ ...PLAIN, amount: "900.00" }],
			}),
		);
		click(/mutabakatı kaydet/i);
		await screen.findByTestId("reconciliation-drift");
		expect(saveButton().disabled).toBe(true);
	});

	it("describes a failed read as a read, without server English", async () => {
		vi.mocked(api.fetchReconciliation).mockRejectedValue(
			new ApiError({ status: 0, code: "NETWORK_ERROR", message: "x" }),
		);
		panel();
		const error = await screen.findByTestId("reconciliation-load-error");
		expect(error.textContent).toMatch(/okunamadı/);
		expect(error.textContent).not.toMatch(/İşlemin tamamlanıp/);
	});

	it("never shows server English for an unmapped card code", async () => {
		vi.mocked(api.saveReconciliation).mockRejectedValueOnce(
			new ApiError({
				status: 409,
				code: "CREDIT_CARD_INVALID_STATE",
				message: "Internal state detail",
			}),
		);
		panel();
		await enterAll();
		click(/mutabakatı kaydet/i);
		const error = await screen.findByTestId("reconciliation-error");
		expect(error.textContent).not.toContain("Internal state detail");
	});

	it("loads older purchases and keeps what was already entered", async () => {
		const OLD = { ...PLAIN, eventId: "old", merchant: "Old Shop" };
		vi.mocked(api.fetchReconciliationDraft).mockImplementation(
			async (_c, _s, after) =>
				after === "page-2"
					? draft({ statementAmount: "1500.00", purchases: [OLD] })
					: draft({ statementAmount: "1500.00", nextCursor: "page-2" }),
		);
		panel();
		await screen.findByRole("checkbox", { name: /Plain Shop/ });
		expect(screen.queryByRole("checkbox", { name: /Old Shop/ })).toBeNull();
		pick("Plain Shop");
		type(/Plain Shop.*kendi payım/i, "500");
		click(/daha eski harcamaları göster/i);
		await screen.findByRole("checkbox", { name: /Old Shop/ });
		pick("Old Shop");
		type(/Old Shop.*kendi payım/i, "1.000,00");
		expect(
			screen.queryByRole("button", { name: /daha eski harcamaları/i }),
		).toBeNull();
		click(/mutabakatı kaydet/i);
		await waitFor(() => expect(saves()).toHaveLength(1));
		expect(
			saves()[0]?.[2].components.map((c) => [c.purchaseEventId, c.amount]),
		).toEqual([
			["plain", "500.00"],
			["old", "1000.00"],
		]);
	});

	it("reloads the page that holds a selection pushed down by newer purchases", async () => {
		const OLD = { ...PLAIN, eventId: "old", merchant: "Old Shop" };
		let newer = false;
		vi.mocked(api.fetchReconciliationDraft).mockImplementation(
			async (_c, _s, after) => {
				if (after) return draft({ purchases: [OLD] });
				return draft({ nextCursor: "page-2", purchases: newer ? [] : [OLD] });
			},
		);
		vi.mocked(api.saveReconciliation).mockRejectedValueOnce(conflict());
		panel();
		await screen.findByRole("checkbox", { name: /Old Shop/ });
		pick("Old Shop");
		type(/Old Shop.*kendi payım/i, "1.000,00");
		click(/ücret veya düzeltme ekle/i);
		type(/düzeltme 1 tutarı/i, "325,00");
		type(/düzeltme 1 türü/i, "FEE");
		newer = true;
		click(/mutabakatı kaydet/i);
		await waitFor(() =>
			expect(
				vi.mocked(api.fetchReconciliationDraft).mock.calls.at(-1)?.[2],
			).toBe("page-2"),
		);
		await screen.findByRole("checkbox", { name: /Old Shop/ });
		expect(screen.queryByTestId("reconciliation-drift")).toBeNull();
		expect(saveButton().disabled).toBe(false);
	});

	it("keeps entered lines and offers a retry when older purchases fail to load", async () => {
		const OLD = { ...PLAIN, eventId: "old", merchant: "Old Shop" };
		let fail = true;
		vi.mocked(api.fetchReconciliationDraft).mockImplementation(
			async (_c, _s, after) => {
				if (!after) return draft({ nextCursor: "page-2" });
				if (fail)
					throw new ApiError({
						status: 0,
						code: "NETWORK_ERROR",
						message: "x",
					});
				return draft({ purchases: [OLD] });
			},
		);
		panel();
		await screen.findByRole("checkbox", { name: /Plain Shop/ });
		pick("Plain Shop");
		type(/Plain Shop.*kendi payım/i, "500");
		click(/daha eski harcamaları göster/i);
		await screen.findByRole("button", { name: /yeniden dene/i });
		expect(
			(screen.getByLabelText(/Plain Shop.*kendi payım/i) as HTMLInputElement)
				.value,
		).toBe("500");
		fail = false;
		click(/yeniden dene/i);
		await screen.findByRole("checkbox", { name: /Old Shop/ });
	});

	it("fills only what other statements have left free", async () => {
		vi.mocked(api.fetchReconciliationDraft).mockResolvedValue(
			draft({
				purchases: [
					{
						...PLAIN,
						remainingAmount: "400.00",
						usedInStatements: ["2026-08"],
					},
					{
						...SHARED,
						split: {
							...(SHARED.split as NonNullable<api.DraftPurchase["split"]>),
							userRemainingAmount: "150.00",
							participants: [
								{
									personId: "p1",
									displayName: "Test Person",
									shareAmount: "100.00",
									remainingAmount: "0.00",
								},
							],
						},
					},
				],
			}),
		);
		panel();
		await screen.findByRole("checkbox", { name: /Plain Shop/ });
		pick("Plain Shop");
		pick("Shared Shop");
		const [plain, mine, theirs] = screen.getAllByRole("button", {
			name: /tamamını yaz/i,
		}) as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement];
		fireEvent.click(plain);
		fireEvent.click(mine);
		const value = (label: RegExp) =>
			(screen.getByLabelText(label) as HTMLInputElement).value;
		expect(value(/Plain Shop.*kendi payım/i)).toBe("400,00");
		expect(value(/Shared Shop.*kendi payım/i)).toBe("150,00");
		expect(theirs.disabled).toBe(true);
		expect(screen.getByText(/2026-08 ekstresinde/).textContent).toMatch(
			/Kalan: .*400,00/,
		);
	});

	it("names the statement that already holds the purchase after a refusal", async () => {
		vi.mocked(api.fetchReconciliationDraft).mockResolvedValue(
			draft({
				statementAmount: "1000.00",
				purchases: [{ ...PLAIN, usedInStatements: ["2026-08"] }],
			}),
		);
		vi.mocked(api.saveReconciliation).mockRejectedValueOnce(
			new ApiError({
				status: 409,
				code: "CREDIT_CARD_STATEMENT_RECONCILIATION_OVERALLOCATED",
				message: "Statement lines exceed the purchase amount",
			}),
		);
		panel();
		await enterAll();
		click(/mutabakatı kaydet/i);
		const error = await screen.findByTestId("reconciliation-error");
		expect(error.textContent).toMatch(/Plain Shop \(2026-09-02\): 2026-08/);
	});

	it("says why a fill button is off and what a partial share has left", async () => {
		vi.mocked(api.fetchReconciliationDraft).mockResolvedValue(
			draft({
				purchases: [
					{
						...SHARED,
						usedInStatements: ["2026-08"],
						split: {
							...(SHARED.split as NonNullable<api.DraftPurchase["split"]>),
							userRemainingAmount: "150.00",
							participants: [
								{
									personId: "p1",
									displayName: "Test Person",
									shareAmount: "100.00",
									remainingAmount: "0.00",
								},
							],
						},
					},
				],
			}),
		);
		panel();
		await screen.findByRole("checkbox", { name: /Shared Shop/ });
		pick("Shared Shop");
		const [mine, theirs] = screen.getAllByRole("button", {
			name: /tamamını yaz/i,
		}) as [HTMLButtonElement, HTMLButtonElement];
		expect(theirs.disabled).toBe(true);
		expect(theirs).toHaveAccessibleDescription(
			"Bu pay için kalan tutar yok; başka ekstrelerde kullanılmış.",
		);
		expect(mine).toHaveAccessibleDescription(/Bu pay için kalan: .*150,00/);
	});

	const SHORT: api.DraftPurchase = {
		...SHARED,
		remainingAmount: "250.00",
		usedInStatements: ["2026-08"],
	};
	const value = (label: RegExp) =>
		(screen.getByLabelText(label) as HTMLInputElement).value;
	const openShort = async (purchase: api.DraftPurchase) => {
		vi.mocked(api.fetchReconciliationDraft).mockResolvedValue(
			draft({ purchases: [purchase] }),
		);
		panel();
		await screen.findByRole("checkbox", { name: /Shared Shop/ });
		pick("Shared Shop");
		return screen.getAllByRole("button", { name: /tamamını yaz/i }) as [
			HTMLButtonElement,
			HTMLButtonElement,
		];
	};

	it("fills a second owner only with what the first one left of the purchase", async () => {
		const [mine, theirs] = await openShort(SHORT);
		fireEvent.click(mine);
		fireEvent.click(theirs);
		expect(value(/kendi payım/i)).toBe("200,00");
		expect(value(/Test Person/i)).toBe("50,00");
		// filling a line again does not count its own amount against it
		fireEvent.click(theirs);
		expect(value(/Test Person/i)).toBe("50,00");
	});

	it("gives the purchase remainder to whichever line is filled first", async () => {
		const [mine, theirs] = await openShort(SHORT);
		fireEvent.click(theirs);
		fireEvent.click(mine);
		expect(value(/Test Person/i)).toBe("100,00");
		expect(value(/kendi payım/i)).toBe("150,00");
	});

	it("says so when the purchase remainder limits a line", async () => {
		const [mine, theirs] = await openShort(SHORT);
		fireEvent.click(mine);
		expect(theirs).toHaveAccessibleDescription(
			/Bu harcamada kalan tutar: .*50,00/,
		);
	});

	it("never writes a negative amount when another line is too large", async () => {
		const [, theirs] = await openShort(SHORT);
		type(/kendi payım/i, "400,00");
		expect(theirs.disabled).toBe(true);
		fireEvent.click(theirs);
		expect(value(/Test Person/i)).toBe("");
		// an unreadable amount counts as nothing for the fill
		type(/kendi payım/i, "abc");
		fireEvent.click(theirs);
		expect(value(/Test Person/i)).toBe("100,00");
	});

	it("turns a fill button off when the other lines hold the whole remainder", async () => {
		const [, theirs] = await openShort({ ...SHORT, remainingAmount: "200.00" });
		type(/kendi payım/i, "200,00");
		expect(theirs.disabled).toBe(true);
		expect(theirs).toHaveAccessibleDescription(
			"Bu harcamanın kalan tutarı diğer satırlara yazılmış.",
		);
		type(/kendi payım/i, "120,00");
		fireEvent.click(theirs);
		expect(value(/Test Person/i)).toBe("80,00");
	});

	it("names a statement that took the purchase after the list was loaded", async () => {
		const stale = draft({ statementAmount: "1000.00", purchases: [PLAIN] });
		vi.mocked(api.fetchReconciliationDraft)
			.mockResolvedValueOnce(stale)
			.mockResolvedValue(
				draft({
					statementAmount: "1000.00",
					purchases: [
						{
							...PLAIN,
							remainingAmount: "0.00",
							usedInStatements: ["2026-08"],
						},
					],
				}),
			);
		vi.mocked(api.saveReconciliation).mockRejectedValueOnce(
			new ApiError({
				status: 409,
				code: "CREDIT_CARD_STATEMENT_RECONCILIATION_OVERALLOCATED",
				message: "Statement lines exceed the purchase amount",
			}),
		);
		panel();
		await screen.findByRole("checkbox", { name: /Plain Shop/ });
		pick("Plain Shop");
		type(/Plain Shop.*kendi payım/i, "1.000,00");
		click(/mutabakatı kaydet/i);
		expect(
			(await screen.findByTestId("reconciliation-error")).textContent,
		).toMatch(/Plain Shop \(2026-09-02\): 2026-08/);
	});

	it("explains an over-allocation in Turkish", async () => {
		vi.mocked(api.saveReconciliation).mockRejectedValueOnce(
			new ApiError({
				status: 409,
				code: "CREDIT_CARD_STATEMENT_RECONCILIATION_OVERALLOCATED",
				message: "Statement lines exceed the purchase amount",
			}),
		);
		panel();
		await enterAll();
		click(/mutabakatı kaydet/i);
		const error = await screen.findByTestId("reconciliation-error");
		expect(error.textContent).toMatch(/harcama tutarını aşıyor/);
	});

	it("shows Turkish text for an internal server error", async () => {
		vi.mocked(api.saveReconciliation).mockRejectedValueOnce(
			new ApiError({
				status: 400,
				code: "SOME_UNKNOWN_CODE",
				message: "Internal server error",
			}),
		);
		panel();
		await enterAll();
		click(/mutabakatı kaydet/i);
		const error = await screen.findByTestId("reconciliation-error");
		expect(error.textContent).not.toContain("Internal server error");
	});
});

describe("ReconciliationBadge", () => {
	it("names the status of one statement", async () => {
		vi.mocked(api.fetchReconciliation).mockResolvedValue(
			view({ status: "RECONCILED", revisionNo: 1 }),
		);
		show(<ReconciliationBadge cardId="c1" statementId="s1" />);
		await screen.findByText("Mutabık");
	});
});
