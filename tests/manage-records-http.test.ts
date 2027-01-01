import { beforeEach, describe, expect, it, vi } from "vitest";
import * as dbClientModule from "../src/db/client";
import * as income from "../src/income/sources";
import { LedgerError } from "../src/ledger/errors";
import * as accounts from "../src/ledger/product-accounts";

const USER = "11111111-1111-4111-8111-111111111111";
const ID = "44444444-4444-4444-8444-444444444444";

vi.mock("../src/http/auth-middleware", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/http/auth-middleware")>()),
	// biome-ignore lint/suspicious/noExplicitAny: test middleware shim
	requireAuthenticatedSession: async (c: any, next: any) => {
		if (!c.req.header("Cookie")) {
			return c.json({ error: { code: "UNAUTHENTICATED" } }, 401);
		}
		c.set("auth", { userId: USER, displayName: "U", sessionId: "s" });
		return next();
	},
}));

const { app } = await import("../src/index");

const env = {
	DATABASE_URL: "postgresql://user:password@example.invalid/db",
	WEBAUTHN_RP_ID: "localhost",
	WEBAUTHN_RP_NAME: "Gelir Gider",
	WEBAUTHN_ORIGIN: "http://localhost:8787",
	BOOTSTRAP_TOKEN_HASH: "0".repeat(64),
	AUTH_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
};

const post = (
	path: string,
	body: unknown,
	headers: Record<string, string> = {},
) =>
	app.request(
		path,
		{
			method: "POST",
			headers: {
				Cookie: "__Host-gg_session=t",
				Origin: env.WEBAUTHN_ORIGIN,
				"Content-Type": "application/json",
				"Idempotency-Key": "k-1",
				...headers,
			},
			body: JSON.stringify(body),
		},
		env,
	);

const ACCOUNT = `/ledger/accounts/${ID}`;
const SOURCE = `/income/sources/${ID}/correct`;
const errorOf = async (res: Response) => [
	res.status,
	((await res.json()) as { error: { code: string } }).error.code,
];

beforeEach(() => {
	vi.restoreAllMocks();
	// biome-ignore lint/suspicious/noExplicitAny: no database in this test
	vi.spyOn(dbClientModule, "createDatabase").mockReturnValue({} as any);
});

describe("renaming and archiving a money account", () => {
	const record = {
		id: ID,
		userId: USER,
		code: "USR_BANK",
		name: "Banka",
		accountType: "ASSET" as const,
		normalBalance: "DEBIT" as const,
		currency: "TRY",
		createdAt: new Date(),
		archivedAt: null,
	};

	it("gives the owner's account the new name", async () => {
		const rename = vi
			.spyOn(accounts, "renameMoneyAccount")
			.mockResolvedValue(record);
		const res = await post(`${ACCOUNT}/rename`, { name: "Banka" });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			accountId: ID,
			name: "Banka",
			archived: false,
		});
		expect(rename).toHaveBeenCalledWith(
			expect.objectContaining({ userId: USER, accountId: ID, name: "Banka" }),
		);
	});

	it("tells that an account with money stays", async () => {
		vi.spyOn(accounts, "archiveMoneyAccount").mockRejectedValue(
			new LedgerError("LEDGER_ACCOUNT_HAS_BALANCE", "x"),
		);
		expect(await errorOf(await post(`${ACCOUNT}/archive`, {}))).toEqual([
			409,
			"LEDGER_ACCOUNT_HAS_BALANCE",
		]);
	});

	it("tells that a linked account stays", async () => {
		vi.spyOn(accounts, "archiveMoneyAccount").mockRejectedValue(
			new LedgerError("LEDGER_ACCOUNT_IN_USE", "x"),
		);
		expect(await errorOf(await post(`${ACCOUNT}/archive`, {}))).toEqual([
			409,
			"LEDGER_ACCOUNT_IN_USE",
		]);
	});

	it.each([
		[`${ACCOUNT}/rename`, {}],
		[`${ACCOUNT}/rename`, { name: 5 }],
		[`${ACCOUNT}/rename`, { name: "a", code: "B" }],
		[`${ACCOUNT}/archive`, { force: true }],
		["/ledger/accounts/x/rename", { name: "a" }],
		["/ledger/accounts/x/archive", {}],
	])("refuses %s %j", async (path, body) => {
		expect(await errorOf(await post(path, body))).toEqual([
			400,
			"LEDGER_INVALID_INPUT",
		]);
	});

	it("needs a session and the own origin", async () => {
		for (const headers of [{ Cookie: "" }, { Origin: "https://evil.example" }])
			expect(
				(await post(`${ACCOUNT}/archive`, {}, headers)).status,
			).toBeGreaterThan(400);
	});
});

describe("correcting an income source", () => {
	it("sends the name and the amount to the service", async () => {
		const correct = vi
			.spyOn(income, "correctIncomeSource")
			// biome-ignore lint/suspicious/noExplicitAny: only the sent fields matter
			.mockResolvedValue({} as any);
		const res = await post(SOURCE, {
			name: "Maaş",
			expectedMonthlyAmount: "10.00",
		});
		expect(res.status).toBe(200);
		expect(correct).toHaveBeenCalledWith(
			expect.objectContaining({
				userId: USER,
				sourceId: ID,
				name: "Maaş",
				expectedMonthlyAmount: "10.00",
			}),
		);
	});

	it.each([
		[SOURCE, { name: "a" }],
		[SOURCE, { name: "a", expectedMonthlyAmount: 10 }],
		[SOURCE, { expectedMonthlyAmount: "10.00" }],
		[SOURCE, { name: "a", expectedMonthlyAmount: null, nature: "SUPPORT" }],
		["/income/sources/x/correct", { name: "a", expectedMonthlyAmount: null }],
	])("refuses %s %j", async (path, body) => {
		expect(await errorOf(await post(path, body))).toEqual([
			400,
			"INCOME_INVALID_INPUT",
		]);
	});
});
