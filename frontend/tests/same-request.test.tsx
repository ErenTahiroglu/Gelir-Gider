/** While nobody knows if a write was stored, a form can only send it again. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, isNetworkUncertainError } from "../src/api/errors";
import { CardArchiveModal } from "../src/components/cards/CardArchiveModal";
import { CardForm } from "../src/components/cards/CardForm";
import { AttachSplitModal } from "../src/components/cards/purchases/AttachSplitModal";
import { PurchaseDetailPage } from "../src/components/cards/purchases/PurchaseDetailPage";
import { PurchaseForm } from "../src/components/cards/purchases/PurchaseForm";
import { ReviseSplitModal } from "../src/components/cards/purchases/ReviseSplitModal";
import { StatementForm } from "../src/components/cards/statements/StatementForm";
import { StatementReopenModal } from "../src/components/cards/statements/StatementReopenModal";
import { StatementVoidModal } from "../src/components/cards/statements/StatementVoidModal";
import { isDefiniteRejection } from "../src/lib/post-write";

vi.mock("@tanstack/react-router", async (original) => ({
	...(await original<object>()),
	Link: ({ children }: { children: React.ReactNode }) => (
		<a href="/">{children}</a>
	),
}));

let answers: number[];
let sent: { url: string; key: string | null; body: unknown }[];
beforeEach(() => {
	sent = [];
	vi.stubGlobal(
		"fetch",
		vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
			if (init?.method !== "POST") {
				return Response.json({
					categories: [
						{
							id: "market",
							name: "Market",
							status: "ACTIVE",
							defaultBudgetCategory: "ASK",
						},
					],
					assignments: {},
					rows: [],
					people: [{ personId: "ali", displayName: "Ali", status: "ACTIVE" }],
					nextCursor: null,
				});
			}
			sent.push({
				url,
				key: new Headers(init.headers).get("Idempotency-Key"),
				body: JSON.parse(String(init.body)),
			});
			const status = answers.shift() ?? 200;
			return status === 200
				? Response.json({ eventId: "e", statementId: "s", cardId: "c" })
				: new Response(JSON.stringify({ error: { code: "X" } }), { status });
		}),
	);
});
afterEach(() => vi.unstubAllGlobals());

const statement = (revisionNo: number) =>
	({
		statementId: "s",
		revisionNo,
		cycleYear: 2026,
		cycleMonth: 5,
		statementAmount: "100.00",
		reservePlacement: "OUTSIDE_MIDAS",
		status: "OPEN",
	}) as never;
const split = (revisionNo: number) =>
	({
		splitId: "sp",
		revisionNo,
		method: "RATIO",
		userWeight: 1,
		participants: [{ personId: "ali", shareAmount: "50.00", weight: 1 }],
	}) as never;
const card = (revisionNo: number) =>
	({
		cardId: "c",
		revisionNo,
		displayName: "Kart",
		issuer: "Banka",
		statementDay: 1,
		dueDay: 10,
		creditLimit: "100.00",
	}) as never;
const none = () => {};

/** Each form with a newer revision of its record behind it. */
const forms: [
	string,
	(revisionNo: number) => React.ReactElement,
	string,
	() => HTMLElement,
	(() => Promise<void>)?,
][] = [
	[
		"a new purchase",
		() => <PurchaseForm cardId="c" />,
		"submit-unshared-purchase-button",
		() => screen.getByTestId("unshared-merchant-input"),
		async () => {
			const amount = screen.getByTestId("money-input");
			fireEvent.change(amount, { target: { value: "300" } });
			fireEvent.blur(amount);
		},
	],
	[
		"a new shared purchase",
		() => <PurchaseForm cardId="c" />,
		"submit-shared-purchase-button",
		() => screen.getByTestId("mode-unshared-btn"),
		async () => {
			fireEvent.click(screen.getByTestId("mode-shared-btn"));
			const amount = screen.getByTestId("money-input");
			fireEvent.change(amount, { target: { value: "300" } });
			fireEvent.blur(amount);
			await screen.findByRole("option", { name: /Ali/ });
			fireEvent.change(screen.getByTestId("candidate-person-select"), {
				target: { value: "ali" },
			});
			fireEvent.click(screen.getByTestId("add-participant-btn"));
		},
	],
	[
		"a card",
		(no) => <CardForm mode="edit" card={card(no)} />,
		"card-submit-button",
		() => screen.getByTestId("card-issuer-input"),
	],
	[
		"an archived card",
		(no) => <CardArchiveModal isOpen card={card(no)} onClose={none} />,
		"confirm-archive-card-button",
		() => screen.getByTestId("archive-reason-input"),
	],
	[
		"a statement",
		(no) => <StatementForm mode="edit" cardId="c" statement={statement(no)} />,
		"statement-submit-button",
		() => screen.getByTestId("statement-note-input"),
	],
	[
		"a reopened statement",
		(no) => (
			<StatementReopenModal
				isOpen
				cardId="c"
				statement={statement(no)}
				onClose={none}
			/>
		),
		"confirm-reopen-button",
		() => screen.getByTestId("reopen-reason-input"),
	],
	[
		"a cancelled statement",
		(no) => (
			<StatementVoidModal
				isOpen
				cardId="c"
				statement={statement(no)}
				onClose={none}
			/>
		),
		"confirm-statement-void-button",
		() => screen.getByTestId("void-reason-input"),
	],
	[
		"a split of a purchase",
		() => (
			<AttachSplitModal
				isOpen
				cardId="c"
				purchase={{ eventId: "e", amount: "100.00" } as never}
				onClose={none}
			/>
		),
		"confirm-attach-split-btn",
		() => screen.getByLabelText("Oranla"),
		async () => {
			await screen.findByRole("option", { name: "Ali" });
			fireEvent.change(screen.getByTestId("attach-candidate-select"), {
				target: { value: "ali" },
			});
			fireEvent.click(screen.getByTestId("attach-add-person-btn"));
		},
	],
	[
		"a changed split",
		(no) => (
			<ReviseSplitModal
				isOpen
				cardId="c"
				purchaseId="e"
				grossAmount="100.00"
				split={split(no)}
				onClose={none}
			/>
		),
		"confirm-revise-split-btn",
		() => screen.getByLabelText("Oranla"),
	],
];

describe("a form whose write has no known outcome", () => {
	it.each(forms)("%s", async (_name, form, button, field, fill) => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const page = (no: number) => (
			<QueryClientProvider client={client}>{form(no)}</QueryClientProvider>
		);
		const { rerender } = render(page(1));
		await fill?.();
		const press = async (count: number) => {
			await waitFor(() => expect(screen.getByTestId(button)).toBeEnabled());
			fireEvent.click(screen.getByTestId(button));
			await waitFor(() => expect(sent).toHaveLength(count));
			await waitFor(() => expect(screen.getByTestId(button)).toBeEnabled());
		};

		// Refused: nothing was stored, so the form can be corrected.
		answers = [400, 500, 401, 500];
		await press(1);
		await waitFor(() => expect(field()).toBeEnabled());

		await press(2);
		expect(field()).toBeDisabled();
		expect(screen.getByRole("alert")).toHaveTextContent(
			"Aynı bilgilerle tekrar gönderin",
		);
		// The screen has read again; the record may be the result of this write.
		rerender(page(2));
		// An ended session says nothing about the first attempt.
		await press(3);
		expect(field()).toBeDisabled();
		await press(4);
		expect(sent[2]).toEqual(sent[1]);
		expect(sent[3]).toEqual(sent[1]);
	});

	it.each([
		["unshared", "submit-unshared-purchase-button"],
		["shared", "submit-shared-purchase-button"],
	])(
		"keeps only the category open when a %s purchase is stored",
		async (mode, submit) => {
			render(
				<QueryClientProvider client={new QueryClient()}>
					<PurchaseForm cardId="c" />
				</QueryClientProvider>,
			);
			await forms[mode === "shared" ? 1 : 0]?.[4]?.();
			await screen.findByRole("option", { name: "Market" });
			const category = screen.getByTestId(`${mode}-category-select`);
			fireEvent.change(category, { target: { value: "market" } });
			answers = [200, 404];
			fireEvent.click(screen.getByTestId(submit));
			await screen.findByText(/kategorisi kaydedilemedi/);
			expect(category).toBeEnabled();
			expect(screen.getByTestId(`${mode}-merchant-input`)).toBeDisabled();
			expect(screen.getByTestId(`${mode}-occurred-at-input`)).toBeDisabled();
		},
	);

	it("starts a cancel again without the message of the last one", async () => {
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
		});
		client.setQueryData(["card-purchase", "c", "p1"], {
			purchase: {
				eventId: "p1",
				revisionNo: 1,
				status: "POSTED",
				amount: "10.00",
				purchaseCategory: "UNCLASSIFIED",
				occurredAt: "2026-05-10T09:30:00.000Z",
			},
		});
		client.setQueryData(["refunds", "p1"], { net: "0.00", refunds: [] });
		render(
			<QueryClientProvider client={client}>
				<PurchaseDetailPage cardId="c" purchaseId="p1" />
			</QueryClientProvider>,
		);
		answers = [500];
		fireEvent.click(await screen.findByTestId("void-purchase-btn"));
		fireEvent.click(screen.getByTestId("confirm-void-purchase-btn"));
		await screen.findByText(/doğrulanamadı/);
		fireEvent.click(screen.getByRole("button", { name: "Vazgeç" }));
		fireEvent.click(screen.getByTestId("void-purchase-btn"));
		expect(screen.queryByText(/doğrulanamadı/)).toBeNull();
	});

	it("an answer that did not reach the write leaves it open", () => {
		const failure = (status: number) =>
			new ApiError({ status, code: "X", message: "x" });
		for (const status of [401, 403, 429]) {
			expect(isNetworkUncertainError(failure(status))).toBe(false);
			expect(isNetworkUncertainError(failure(status), true)).toBe(true);
			expect(isDefiniteRejection(status)).toBe(false);
		}
		expect(isNetworkUncertainError(failure(400), true)).toBe(false);
		expect(isNetworkUncertainError(failure(409), true)).toBe(false);
	});
});
