import { beforeEach, describe, expect, it, vi } from "vitest";
import * as service from "../src/cash-flow/service";
import * as dbClientModule from "../src/db/client";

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

describe("cash flow HTTP", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
		// biome-ignore lint/suspicious/noExplicitAny: test db stub
		vi.spyOn(dbClientModule, "createDatabase").mockReturnValue({} as any);
	});

	it("requires a session", async () => {
		const read = vi.spyOn(service, "getCashFlow");
		expect((await app.request("/cash-flow", {}, env)).status).toBe(401);
		expect(read).not.toHaveBeenCalled();
	});

	it("reads for the signed-in user, with the month when one is given", async () => {
		const read = vi
			.spyOn(service, "getCashFlow")
			.mockResolvedValue({ horizons: [] } as never);
		expect((await get("/cash-flow")).status).toBe(200);
		expect(read).toHaveBeenLastCalledWith({}, USER, { month: undefined });
		await get("/cash-flow?month=2026-11");
		expect(read).toHaveBeenLastCalledWith({}, USER, { month: "2026-11" });
	});

	it("answers 400 for a bad month and hides other failures", async () => {
		const read = vi
			.spyOn(service, "getCashFlow")
			.mockRejectedValueOnce(
				new service.CashFlowError("CASH_FLOW_INVALID_INPUT"),
			)
			.mockRejectedValueOnce(new Error("secret detail"));
		const bad = await get("/cash-flow?month=x");
		expect(bad.status).toBe(400);
		expect(await bad.json()).toMatchObject({
			error: { code: "CASH_FLOW_INVALID_INPUT" },
		});
		const broken = await get("/cash-flow");
		expect(broken.status).toBe(500);
		expect(await broken.text()).not.toContain("secret");
		expect(read).toHaveBeenCalledTimes(2);
	});
});
