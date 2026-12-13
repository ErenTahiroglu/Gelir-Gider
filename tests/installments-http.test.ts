import { beforeEach, describe, expect, it, vi } from "vitest";
import * as dbClientModule from "../src/db/client";
import * as service from "../src/installments/service";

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

const post = (body: unknown, headers: Record<string, string> = {}) =>
	app.request(
		`/installments/${ID}`,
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
const body = { rows: [], expectedRevisionNo: 0 };

describe("installment HTTP", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
		// biome-ignore lint/suspicious/noExplicitAny: test db stub
		vi.spyOn(dbClientModule, "createDatabase").mockReturnValue({} as any);
	});

	it("requires a session and a same-origin write", async () => {
		const save = vi.spyOn(service, "saveInstallmentSchedule");
		expect((await app.request(`/installments/${ID}`, {}, env)).status).toBe(
			401,
		);
		const res = await post(body, { Origin: "https://evil.example" });
		expect(res.status).toBe(403);
		expect(save).not.toHaveBeenCalled();
	});

	it("reads and saves the rows of one purchase", async () => {
		const read = vi
			.spyOn(service, "getInstallmentSchedule")
			.mockResolvedValue({ state: "NONE" } as never);
		const get = await app.request(
			`/installments/${ID}`,
			{ headers: { Cookie: "__Host-gg_session=t" } },
			env,
		);
		expect(get.status).toBe(200);
		expect(read).toHaveBeenCalledWith({}, USER, ID);
		const save = vi
			.spyOn(service, "saveInstallmentSchedule")
			.mockResolvedValueOnce({ idempotentReplay: false } as never)
			.mockResolvedValueOnce({ idempotentReplay: true } as never);
		expect((await post(body)).status).toBe(201);
		expect((await post(body)).status).toBe(200);
		expect(save).toHaveBeenCalledWith({}, USER, {
			...body,
			purchaseEventId: ID,
			idempotencyKey: "k-1",
		});
	});

	it("refuses unknown properties, a missing key and maps service errors", async () => {
		const save = vi
			.spyOn(service, "saveInstallmentSchedule")
			.mockRejectedValue(
				new service.InstallmentError("INSTALLMENT_REVISION_CONFLICT", 409),
			);
		expect((await post({ ...body, userId: USER })).status).toBe(400);
		expect((await post(body, { "Idempotency-Key": "" })).status).toBe(400);
		expect(save).not.toHaveBeenCalled();
		const res = await post(body);
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({
			error: { code: "INSTALLMENT_REVISION_CONFLICT" },
		});
	});
});
