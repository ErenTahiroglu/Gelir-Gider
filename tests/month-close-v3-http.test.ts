import { beforeEach, describe, expect, it, vi } from "vitest";
import * as dbClientModule from "../src/db/client";
import * as service from "../src/month-close-v3/service";

const USER = "11111111-1111-4111-8111-111111111111";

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

const get = (path: string) =>
	app.request(path, { headers: { Cookie: "__Host-gg_session=t" } }, env);
const post = (body: unknown, headers: Record<string, string> = {}) =>
	app.request(
		"/budget-v3/month-closes",
		{
			method: "POST",
			headers: {
				Cookie: "__Host-gg_session=t",
				Origin: env.WEBAUTHN_ORIGIN,
				"Content-Type": "application/json",
				"Idempotency-Key": "k1",
				...headers,
			},
			body: JSON.stringify(body),
		},
		env,
	);
const BODY = {
	month: "2026-05",
	expectedRevisionNo: 0,
	recordsConfirmed: true,
	familyRecordsConfirmed: false,
};

describe("V3 month close HTTP", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
		// biome-ignore lint/suspicious/noExplicitAny: test db stub
		vi.spyOn(dbClientModule, "createDatabase").mockReturnValue({} as any);
	});

	it("requires a session", async () => {
		const read = vi.spyOn(service, "getMonthClose");
		const res = await app.request("/budget-v3/month-closes", {}, env);
		expect(res.status).toBe(401);
		expect(read).not.toHaveBeenCalled();
	});

	it("lists the closed months and reads one month", async () => {
		vi.spyOn(service, "listMonthCloses").mockResolvedValue({ closes: [] });
		const read = vi
			.spyOn(service, "getMonthClose")
			.mockResolvedValue({ month: "2026-05" } as never);
		expect(await (await get("/budget-v3/month-closes")).json()).toEqual({
			closes: [],
		});
		await get("/budget-v3/month-close?month=2026-05");
		await get("/budget-v3/month-close");
		expect(read.mock.calls.map((call) => call[2])).toEqual([
			"2026-05",
			undefined,
		]);
		expect(read.mock.calls[0]?.[1]).toBe(USER);
	});

	it("closes with the idempotency key and nothing else; a replay is 200", async () => {
		const save = vi
			.spyOn(service, "closeMonth")
			.mockResolvedValueOnce({ idempotentReplay: false } as never)
			.mockResolvedValueOnce({ idempotentReplay: true } as never);
		expect((await post(BODY)).status).toBe(201);
		expect((await post(BODY)).status).toBe(200);
		expect(save).toHaveBeenCalledWith({}, USER, {
			...BODY,
			idempotencyKey: "k1",
		});
		// The caller cannot choose the cutoff or a figure.
		for (const res of [
			await post({ ...BODY, knownUntil: "2020-01-01" }),
			await post(BODY, { "Idempotency-Key": "" }),
		]) {
			expect(res.status).toBe(400);
		}
		expect((await post(BODY, { Origin: "https://evil.example" })).status).toBe(
			403,
		);
		expect(save).toHaveBeenCalledTimes(2);
	});

	it("passes the domain refusal with a public message", async () => {
		vi.spyOn(service, "closeMonth").mockRejectedValue(
			new service.MonthCloseV3Error("MONTH_CLOSE_V3_NOT_ENDED", 409),
		);
		const res = await post(BODY);
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({
			error: {
				code: "MONTH_CLOSE_V3_NOT_ENDED",
				message: "The month has not ended",
			},
		});
	});
});
