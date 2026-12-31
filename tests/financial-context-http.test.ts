import { beforeEach, describe, expect, it, vi } from "vitest";
import * as dbClientModule from "../src/db/client";
import * as service from "../src/financial-context/service";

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

const fields = {
	dimension: "SUPPORT_CEILING",
	state: "ACTIVE",
	certainty: "CONFIRMED",
	effectiveDate: "2026-06-15",
	amount: "10.00",
};

describe("financial context HTTP", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
		// biome-ignore lint/suspicious/noExplicitAny: test db stub
		vi.spyOn(dbClientModule, "createDatabase").mockReturnValue({} as any);
	});

	it("requires a session and a same-origin write", async () => {
		const create = vi.spyOn(service, "createContextFact");
		expect((await app.request("/financial-context", {}, env)).status).toBe(401);
		const res = await post("/financial-context", fields, {
			Origin: "https://evil.example",
		});
		expect(res.status).toBe(403);
		expect(create).not.toHaveBeenCalled();
	});

	it("creates with the idempotency key; a replay answers 200", async () => {
		const create = vi
			.spyOn(service, "createContextFact")
			.mockResolvedValueOnce({ idempotentReplay: false } as never)
			.mockResolvedValueOnce({ idempotentReplay: true } as never);
		expect((await post("/financial-context", fields)).status).toBe(201);
		expect((await post("/financial-context", fields)).status).toBe(200);
		expect(create).toHaveBeenCalledWith(expect.anything(), USER, {
			...fields,
			idempotencyKey: "k-1",
		});
	});

	it("refuses a write without a key or with an unknown field", async () => {
		const create = vi.spyOn(service, "createContextFact");
		for (const res of [
			await post("/financial-context", fields, { "Idempotency-Key": "" }),
			await post("/financial-context", { ...fields, userId: ID }),
		]) {
			expect(res.status).toBe(400);
		}
		expect(create).not.toHaveBeenCalled();
	});

	it("updates and voids one fact", async () => {
		const update = vi
			.spyOn(service, "updateContextFact")
			.mockResolvedValue({} as never);
		const voided = vi
			.spyOn(service, "voidContextFact")
			.mockResolvedValue({} as never);
		await post(`/financial-context/${ID}`, {
			...fields,
			expectedRevisionNo: 1,
		});
		await post(`/financial-context/${ID}/void`, { expectedRevisionNo: 2 });
		expect(update).toHaveBeenCalledWith(expect.anything(), USER, ID, {
			...fields,
			expectedRevisionNo: 1,
			idempotencyKey: "k-1",
		});
		expect(voided).toHaveBeenCalledWith(expect.anything(), USER, ID, {
			expectedRevisionNo: 2,
			idempotencyKey: "k-1",
		});
	});

	it("answers a domain error with its code and a public message", async () => {
		vi.spyOn(service, "createContextFact").mockRejectedValue(
			new service.FinancialContextError("CONTEXT_CONFLICTS_WITH_INCOME", 409),
		);
		const res = await post("/financial-context", fields);
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({
			error: {
				code: "CONTEXT_CONFLICTS_WITH_INCOME",
				message: "Income is recorded after this end date",
			},
		});
	});

	it("lists the facts", async () => {
		vi.spyOn(service, "listContextFacts").mockResolvedValue({ facts: [] });
		const res = await app.request(
			"/financial-context",
			{ headers: { Cookie: "__Host-gg_session=t" } },
			env,
		);
		expect(await res.json()).toEqual({ facts: [] });
	});

	it("passes the currency code and the bucket of a reserve on", async () => {
		const create = vi
			.spyOn(service, "createContextFact")
			.mockResolvedValue({ idempotentReplay: false } as never);
		for (const extra of [{ currencyCode: "EUR" }, { midasBucketId: ID }]) {
			const res = await post("/financial-context", { ...fields, ...extra });
			expect(res.status).toBe(201);
			expect(create).toHaveBeenLastCalledWith(
				expect.anything(),
				USER,
				expect.objectContaining(extra),
			);
		}
	});
});
