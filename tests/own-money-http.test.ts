import { beforeEach, describe, expect, it, vi } from "vitest";
import * as dbClientModule from "../src/db/client";
import * as service from "../src/own-money/service";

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

const move = {
	kind: "TRANSFER",
	accountId: ID,
	toAccountId: USER,
	occurredOn: "2026-06-15",
	amount: "10.00",
};
const PATH = "/ledger/own-money";

describe("own money HTTP", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
		// biome-ignore lint/suspicious/noExplicitAny: test db stub
		vi.spyOn(dbClientModule, "createDatabase").mockReturnValue({} as any);
	});

	it("requires a session and the own origin", async () => {
		const record = vi.spyOn(service, "recordOwnMoney");
		expect((await app.request(PATH, {}, env)).status).toBe(401);
		const res = await post(PATH, move, { Origin: "https://evil.example" });
		expect(res.status).toBe(403);
		expect(record).not.toHaveBeenCalled();
	});

	it("lists, records and withdraws; a replay answers 200", async () => {
		vi.spyOn(service, "listOwnMoney").mockResolvedValue({ items: [] });
		const record = vi
			.spyOn(service, "recordOwnMoney")
			.mockResolvedValueOnce({ idempotentReplay: false } as never)
			.mockResolvedValueOnce({ idempotentReplay: true } as never);
		const withdraw = vi
			.spyOn(service, "voidOwnMoney")
			.mockResolvedValue({} as never);
		const list = await app.request(
			PATH,
			{ headers: { Cookie: "__Host-gg_session=t" } },
			env,
		);
		expect(await list.json()).toEqual({ items: [] });
		expect((await post(PATH, move)).status).toBe(201);
		expect((await post(PATH, move)).status).toBe(200);
		expect(record).toHaveBeenCalledWith(expect.anything(), USER, {
			...move,
			idempotencyKey: "k-1",
		});
		await post(`${PATH}/${ID}/void`, { expectedRevisionNo: 1 });
		expect(withdraw).toHaveBeenCalledWith(expect.anything(), USER, ID, {
			expectedRevisionNo: 1,
			idempotencyKey: "k-1",
		});
	});

	it("refuses a write without a key or with an unknown field", async () => {
		const record = vi.spyOn(service, "recordOwnMoney");
		for (const res of [
			await post(PATH, move, { "Idempotency-Key": "" }),
			await post(PATH, { ...move, userId: ID }),
		]) {
			expect(res.status).toBe(400);
		}
		expect(record).not.toHaveBeenCalled();
	});

	it("answers a domain error with its code and a public message", async () => {
		vi.spyOn(service, "recordOwnMoney").mockRejectedValue(
			new service.OwnMoneyError("OWN_MONEY_ALREADY_OPENED", 409),
		);
		const res = await post(PATH, move);
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({
			error: {
				code: "OWN_MONEY_ALREADY_OPENED",
				message: "The account already has an opening balance",
			},
		});
	});
});
