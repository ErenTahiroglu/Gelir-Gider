import { beforeEach, describe, expect, it, vi } from "vitest";
import * as dbClientModule from "../src/db/client";
import * as service from "../src/notifications/settings";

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

const URL_PATH = "/notifications/alert-settings";
const BODY = {
	statementDueDays: 3,
	incomeEndingDays: 30,
	deficitDays: 14,
	supportRiskDays: 7,
	liquidAccountIds: [],
	expectedRevisionNo: 0,
};
const post = (body: unknown, headers: Record<string, string> = {}) =>
	app.request(
		URL_PATH,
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

describe("alert settings HTTP", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
		// biome-ignore lint/suspicious/noExplicitAny: test db stub
		vi.spyOn(dbClientModule, "createDatabase").mockReturnValue({} as any);
	});

	it("requires a session", async () => {
		const read = vi.spyOn(service, "getAlertSettingsView");
		expect((await app.request(URL_PATH, {}, env)).status).toBe(401);
		expect(read).not.toHaveBeenCalled();
	});

	it("reads and saves for the signed-in user", async () => {
		const read = vi
			.spyOn(service, "getAlertSettingsView")
			.mockResolvedValue({ revisionNo: 0 } as never);
		const save = vi
			.spyOn(service, "saveAlertSettings")
			.mockResolvedValue({ revisionNo: 1, idempotentReplay: false } as never);
		expect((await get(URL_PATH)).status).toBe(200);
		expect(read).toHaveBeenCalledWith({}, USER);
		expect((await post(BODY)).status).toBe(201);
		expect(save).toHaveBeenCalledWith({}, USER, {
			...BODY,
			idempotencyKey: "k1",
		});
	});

	it("refuses unknown fields, a missing key and another origin", async () => {
		const save = vi.spyOn(service, "saveAlertSettings");
		expect((await post({ ...BODY, userId: USER })).status).toBe(400);
		expect((await post(BODY, { "Idempotency-Key": "" })).status).toBe(400);
		expect((await post(BODY, { Origin: "https://evil.example" })).status).toBe(
			403,
		);
		expect(save).not.toHaveBeenCalled();
	});

	it("passes the domain refusal and hides other failures", async () => {
		vi.spyOn(service, "saveAlertSettings")
			.mockRejectedValueOnce(
				new service.AlertSettingsError("ALERT_SETTINGS_REVISION_CONFLICT", 409),
			)
			.mockRejectedValueOnce(new Error("secret detail"));
		const stale = await post(BODY);
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({
			error: { code: "ALERT_SETTINGS_REVISION_CONFLICT" },
		});
		const broken = await post(BODY);
		expect(broken.status).toBe(500);
		expect(await broken.text()).not.toContain("secret");
	});
});
