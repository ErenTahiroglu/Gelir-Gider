import { beforeEach, describe, expect, it, vi } from "vitest";
import * as dbClientModule from "../src/db/client";
import * as service from "../src/refunds/service";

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

const refund = {
	purchaseKind: "CARD",
	purchaseId: ID,
	amount: "10.00",
	occurredOn: "2026-06-15",
};
const PATH = "/refunds";
const get = (query: string) =>
	app.request(
		`${PATH}${query}`,
		{ headers: { Cookie: "__Host-gg_session=t" } },
		env,
	);

describe("refunds HTTP", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
		// biome-ignore lint/suspicious/noExplicitAny: test db stub
		vi.spyOn(dbClientModule, "createDatabase").mockReturnValue({} as any);
	});

	it("requires a session and the own origin", async () => {
		const record = vi.spyOn(service, "recordRefund");
		expect((await app.request(PATH, {}, env)).status).toBe(401);
		const res = await post(PATH, refund, { Origin: "https://evil.example" });
		expect(res.status).toBe(403);
		expect(record).not.toHaveBeenCalled();
	});

	it("reads, records and undoes; a replay answers 200", async () => {
		const read = vi
			.spyOn(service, "getPurchaseRefunds")
			.mockResolvedValue({ refunds: [] } as never);
		const record = vi
			.spyOn(service, "recordRefund")
			.mockResolvedValueOnce({ idempotentReplay: false } as never)
			.mockResolvedValueOnce({ idempotentReplay: true } as never);
		const undo = vi.spyOn(service, "voidRefund").mockResolvedValue({} as never);
		const res = await get(`?purchaseKind=CARD&purchaseId=${ID}`);
		expect(await res.json()).toEqual({ refunds: [] });
		expect(read).toHaveBeenCalledWith(expect.anything(), USER, "CARD", ID);
		expect((await post(PATH, refund)).status).toBe(201);
		expect((await post(PATH, refund)).status).toBe(200);
		expect(record).toHaveBeenCalledWith(expect.anything(), USER, {
			...refund,
			idempotencyKey: "k-1",
		});
		await post(`${PATH}/${ID}/void`, { expectedRevisionNo: 1 });
		expect(undo).toHaveBeenCalledWith(expect.anything(), USER, ID, {
			expectedRevisionNo: 1,
			idempotencyKey: "k-1",
		});
	});

	it("refuses a write without a key or with an unknown field", async () => {
		const record = vi.spyOn(service, "recordRefund");
		for (const res of [
			await post(PATH, refund, { "Idempotency-Key": "" }),
			await post(PATH, { ...refund, userId: ID }),
		]) {
			expect(res.status).toBe(400);
		}
		expect(record).not.toHaveBeenCalled();
	});

	it("answers a domain error with its code, and hides any other", async () => {
		vi.spyOn(service, "recordRefund")
			.mockRejectedValueOnce(new service.RefundError("REFUND_TOO_MUCH"))
			.mockRejectedValueOnce(new Error("secret detail"));
		const res = await post(PATH, refund);
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({
			error: {
				code: "REFUND_TOO_MUCH",
				message: "The refund is more than what is left of the purchase",
			},
		});
		const hidden = await post(PATH, refund);
		expect(hidden.status).toBe(500);
		expect(await hidden.text()).not.toContain("secret");
	});
});
