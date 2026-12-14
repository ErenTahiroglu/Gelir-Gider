import { beforeEach, describe, expect, it, vi } from "vitest";
import * as dbClientModule from "../src/db/client";
import * as service from "../src/month-report/service";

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
		"/budget-v3/report-cards",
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
	creditCardId: "22222222-2222-4222-8222-222222222222",
	enabled: true,
	expectedRevisionNo: 0,
};

describe("period report HTTP", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
		// biome-ignore lint/suspicious/noExplicitAny: test db stub
		vi.spyOn(dbClientModule, "createDatabase").mockReturnValue({} as any);
	});

	it("requires a session", async () => {
		const read = vi.spyOn(service, "listMonthReports");
		expect((await app.request("/budget-v3/reports", {}, env)).status).toBe(401);
		expect(read).not.toHaveBeenCalled();
	});

	it("reads the reports and the cards of the signed-in user", async () => {
		const list = vi
			.spyOn(service, "listMonthReports")
			.mockResolvedValue({ reports: [], failures: [] });
		const marked = vi
			.spyOn(service, "getReportCards")
			.mockResolvedValue({ cards: [] });
		expect((await get("/budget-v3/reports")).status).toBe(200);
		expect(list).toHaveBeenCalledWith({}, USER);
		expect((await get("/budget-v3/report-cards")).status).toBe(200);
		expect(marked).toHaveBeenCalledWith({}, USER);
	});

	it("marks a card with the idempotency key and nothing else", async () => {
		const save = vi
			.spyOn(service, "setReportCard")
			.mockResolvedValue({ revisionNo: 1, idempotentReplay: false });
		expect((await post(BODY)).status).toBe(201);
		expect(save).toHaveBeenCalledWith({}, USER, {
			...BODY,
			idempotencyKey: "k1",
		});
		// The caller cannot choose when the mark starts.
		expect((await post({ ...BODY, occurredAt: "2020-01-01" })).status).toBe(
			400,
		);
		expect((await post(BODY, { "Idempotency-Key": "" })).status).toBe(400);
		expect((await post(BODY, { Origin: "https://evil.example" })).status).toBe(
			403,
		);
		expect(save).toHaveBeenCalledTimes(1);
	});

	it("passes the domain refusal and hides other failures", async () => {
		vi.spyOn(service, "setReportCard")
			.mockRejectedValueOnce(
				new service.ReportCardError("REPORT_CARD_REVISION_CONFLICT", 409),
			)
			.mockRejectedValueOnce(new Error("secret detail"));
		const stale = await post(BODY);
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({
			error: { code: "REPORT_CARD_REVISION_CONFLICT" },
		});
		const broken = await post(BODY);
		expect(broken.status).toBe(500);
		expect(await broken.text()).not.toContain("secret");
	});
});
