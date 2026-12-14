import { beforeEach, describe, expect, it, vi } from "vitest";
import * as dbClientModule from "../src/db/client";
import * as service from "../src/month-plan/service";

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

const PATH = "/budget-v3/plans";
const get = (path: string) =>
	app.request(path, { headers: { Cookie: "__Host-gg_session=t" } }, env);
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
				"Idempotency-Key": "k1",
				...headers,
			},
			body: JSON.stringify(body),
		},
		env,
	);
const BODY = {
	month: "2090-06",
	mandatoryCeiling: "10",
	discretionaryCeiling: "5",
	expectedRevisionNo: 0,
};

describe("month plan HTTP", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
		// biome-ignore lint/suspicious/noExplicitAny: test db stub
		vi.spyOn(dbClientModule, "createDatabase").mockReturnValue({} as any);
	});

	it("requires a session", async () => {
		const read = vi.spyOn(service, "getMonthPlan");
		expect((await app.request(PATH, {}, env)).status).toBe(401);
		expect(read).not.toHaveBeenCalled();
	});

	it("reads the asked month, or the current one, for the signed-in user", async () => {
		const read = vi
			.spyOn(service, "getMonthPlan")
			.mockResolvedValue({ plan: null } as never);
		expect((await get(`${PATH}?month=2090-06`)).status).toBe(200);
		expect(read).toHaveBeenLastCalledWith({}, USER, "2090-06");
		expect((await get(PATH)).status).toBe(200);
		expect(read).toHaveBeenLastCalledWith({}, USER, undefined);
	});

	it("saves and removes with the idempotency key", async () => {
		const save = vi
			.spyOn(service, "saveMonthPlan")
			.mockResolvedValue({ idempotentReplay: false } as never);
		const remove = vi
			.spyOn(service, "voidMonthPlan")
			.mockResolvedValue({ idempotentReplay: true } as never);
		expect((await post(PATH, BODY)).status).toBe(201);
		expect(save).toHaveBeenCalledWith({}, USER, {
			...BODY,
			idempotencyKey: "k1",
		});
		const target = { month: "2090-06", expectedRevisionNo: 1 };
		expect((await post(`${PATH}/void`, target)).status).toBe(200);
		expect(remove).toHaveBeenCalledWith({}, USER, {
			...target,
			idempotencyKey: "k1",
		});
	});

	it("refuses unknown fields, a missing key and another origin", async () => {
		const save = vi.spyOn(service, "saveMonthPlan");
		const remove = vi.spyOn(service, "voidMonthPlan");
		expect((await post(PATH, { ...BODY, userId: USER })).status).toBe(400);
		expect((await post(`${PATH}/void`, BODY)).status).toBe(400);
		expect((await post(PATH, BODY, { "Idempotency-Key": "" })).status).toBe(
			400,
		);
		expect(
			(await post(PATH, BODY, { Origin: "https://evil.example" })).status,
		).toBe(403);
		expect(save).not.toHaveBeenCalled();
		expect(remove).not.toHaveBeenCalled();
	});

	it("passes the domain refusal and hides other failures", async () => {
		vi.spyOn(service, "saveMonthPlan")
			.mockRejectedValueOnce(
				new service.MonthPlanError("MONTH_PLAN_REVISION_CONFLICT", 409),
			)
			.mockRejectedValueOnce(new Error("secret detail"));
		const stale = await post(PATH, BODY);
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({
			error: { code: "MONTH_PLAN_REVISION_CONFLICT" },
		});
		const broken = await post(PATH, BODY);
		expect(broken.status).toBe(500);
		expect(await broken.text()).not.toContain("secret");
	});
});
