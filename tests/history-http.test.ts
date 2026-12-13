import { beforeEach, describe, expect, it, vi } from "vitest";
import * as dbClientModule from "../src/db/client";
import * as service from "../src/history/service";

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

const batch = {
	accountId: ID,
	coverageStart: "2026-01-01",
	coverageEnd: "2026-01-31",
	parserType: "GENERIC_CSV",
	parserVersion: "1",
	currency: "TRY",
	rows: [],
};

describe("history HTTP", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
		// biome-ignore lint/suspicious/noExplicitAny: test db stub
		vi.spyOn(dbClientModule, "createDatabase").mockReturnValue({} as any);
	});

	it("requires a session and a same-origin write", async () => {
		const add = vi.spyOn(service, "addHistoryBatch");
		expect((await app.request("/history/batches", {}, env)).status).toBe(401);
		const res = await post("/history/batches", batch, {
			Origin: "https://evil.example",
		});
		expect(res.status).toBe(403);
		expect(add).not.toHaveBeenCalled();
	});

	it("adds a list; the same list again answers 200", async () => {
		const add = vi
			.spyOn(service, "addHistoryBatch")
			.mockResolvedValueOnce({ idempotentReplay: false } as never)
			.mockResolvedValueOnce({ idempotentReplay: true } as never);
		expect((await post("/history/batches", batch)).status).toBe(201);
		expect((await post("/history/batches", batch)).status).toBe(200);
		expect(add).toHaveBeenCalledWith({}, USER, batch);
	});

	it("refuses unknown properties and a correction without a key", async () => {
		const add = vi.spyOn(service, "addHistoryBatch");
		const revise = vi.spyOn(service, "reviseHistoryRow");
		for (const res of [
			await post("/history/batches", { ...batch, userId: ID }),
			await post(`/history/rows/${ID}`, {}, { "Idempotency-Key": "" }),
		]) {
			expect(res.status).toBe(400);
		}
		expect(add).not.toHaveBeenCalled();
		expect(revise).not.toHaveBeenCalled();
	});

	it("takes the account, list and row from the path", async () => {
		const cut = vi
			.spyOn(service, "setHistoryCutover")
			.mockResolvedValue({ revisionNo: 1, idempotentReplay: false });
		const withdraw = vi
			.spyOn(service, "withdrawHistoryBatch")
			.mockResolvedValue({ idempotentReplay: false });
		const revise = vi
			.spyOn(service, "reviseHistoryRow")
			.mockResolvedValue({ revisionNo: 2, idempotentReplay: false });
		await post(`/history/accounts/${ID}/cutover`, {
			cutoverDate: "2026-02-01",
			expectedRevisionNo: 0,
		});
		await post(`/history/batches/${ID}/withdraw`, {});
		await post(`/history/rows/${ID}`, { expectedRevisionNo: 1 });
		expect(cut).toHaveBeenCalledWith({}, USER, {
			accountId: ID,
			cutoverDate: "2026-02-01",
			expectedRevisionNo: 0,
			idempotencyKey: "k-1",
		});
		expect(withdraw).toHaveBeenCalledWith({}, USER, ID, {});
		expect(revise).toHaveBeenCalledWith({}, USER, ID, {
			expectedRevisionNo: 1,
			idempotencyKey: "k-1",
		});
	});

	it("reads accounts, lists, rows and the summary", async () => {
		vi.spyOn(service, "listHistoryAccounts").mockResolvedValue([]);
		vi.spyOn(service, "listHistoryBatches").mockResolvedValue([]);
		vi.spyOn(service, "listHistoryRows").mockResolvedValue([]);
		const summary = vi.spyOn(service, "historySummary").mockResolvedValue([]);
		const get = (path: string) =>
			app.request(path, { headers: { Cookie: "__Host-gg_session=t" } }, env);
		for (const [path, key] of [
			["/history/accounts", "accounts"],
			["/history/batches", "batches"],
			[`/history/batches/${ID}/rows`, "rows"],
			["/history/summary?from=2026-01&to=2026-02", "months"],
		] as const) {
			const res = await get(path);
			expect(await res.json()).toEqual({ [key]: [] });
		}
		expect(summary).toHaveBeenCalledWith({}, USER, {
			from: "2026-01",
			to: "2026-02",
		});
	});

	it("maps a domain error to its status and code", async () => {
		vi.spyOn(service, "addHistoryBatch").mockRejectedValue(
			new service.HistoryError("HISTORY_CUTOVER_REQUIRED", 409),
		);
		const res = await post("/history/batches", batch);
		expect(res.status).toBe(409);
		const out = (await res.json()) as { error: { code: string } };
		expect(out.error.code).toBe("HISTORY_CUTOVER_REQUIRED");
	});
});
