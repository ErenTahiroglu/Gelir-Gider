import { beforeEach, describe, expect, it, vi } from "vitest";
import * as dbClientModule from "../src/db/client";
import * as money from "../src/family-consumption/family-money";
import * as service from "../src/family-consumption/service";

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
	purchaseDate: "2026-06-15",
	amount: "10.00",
	spendingCategoryId: ID,
	budgetCategory: "MANDATORY_EXPENSE",
	beneficiary: "SELF",
};

describe("family consumption HTTP", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
		// biome-ignore lint/suspicious/noExplicitAny: test db stub
		vi.spyOn(dbClientModule, "createDatabase").mockReturnValue({} as any);
	});

	it("requires a session", async () => {
		const res = await app.request("/family-consumption", {}, env);
		expect(res.status).toBe(401);
	});

	it("refuses a cross-origin write", async () => {
		const create = vi.spyOn(service, "createFamilyConsumption");
		const res = await post("/family-consumption", fields, {
			Origin: "https://evil.example",
		});
		expect(res.status).toBe(403);
		expect(create).not.toHaveBeenCalled();
	});

	it("creates with the idempotency key; a replay answers 200", async () => {
		const create = vi
			.spyOn(service, "createFamilyConsumption")
			.mockResolvedValueOnce({ idempotentReplay: false } as never)
			.mockResolvedValueOnce({ idempotentReplay: true } as never);
		expect((await post("/family-consumption", fields)).status).toBe(201);
		expect((await post("/family-consumption", fields)).status).toBe(200);
		expect(create).toHaveBeenCalledWith(expect.anything(), USER, {
			...fields,
			idempotencyKey: "k-1",
		});
	});

	it("refuses a write without an idempotency key or with an unknown field", async () => {
		const create = vi.spyOn(service, "createFamilyConsumption");
		for (const res of [
			await post("/family-consumption", fields, { "Idempotency-Key": "" }),
			await post("/family-consumption", { ...fields, userId: ID }),
		]) {
			expect(res.status).toBe(400);
		}
		expect(create).not.toHaveBeenCalled();
	});

	it("updates and voids one record", async () => {
		const update = vi
			.spyOn(service, "updateFamilyConsumption")
			.mockResolvedValue({} as never);
		const voided = vi
			.spyOn(service, "voidFamilyConsumption")
			.mockResolvedValue({} as never);
		await post(`/family-consumption/${ID}`, {
			...fields,
			expectedRevisionNo: 1,
		});
		await post(`/family-consumption/${ID}/void`, { expectedRevisionNo: 2 });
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

	it("answers a domain error with its code, status and a public message", async () => {
		vi.spyOn(service, "createFamilyConsumption").mockRejectedValue(
			new service.FamilyConsumptionError("FAMILY_CONSUMPTION_FUTURE_DATE", 400),
		);
		const res = await post("/family-consumption", fields);
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({
			error: {
				code: "FAMILY_CONSUMPTION_FUTURE_DATE",
				message: "The purchase date is in the future",
			},
		});
	});

	it("records and withdraws family money, not a purchase with that id", async () => {
		const update = vi.spyOn(service, "updateFamilyConsumption");
		const record = vi
			.spyOn(money, "recordFamilyMoney")
			.mockResolvedValue({ idempotentReplay: false } as never);
		const withdraw = vi
			.spyOn(money, "voidFamilyMoney")
			.mockResolvedValue({} as never);
		const body = {
			kind: "REPAYMENT",
			consumptionId: ID,
			route: "DIRECT_TO_FAMILY",
			occurredOn: "2026-06-15",
			amount: "10.00",
		};
		expect((await post("/family-consumption/money", body)).status).toBe(201);
		expect(record).toHaveBeenCalledWith(expect.anything(), USER, {
			...body,
			idempotencyKey: "k-1",
		});
		expect(
			(await post("/family-consumption/money", { ...body, userId: ID })).status,
		).toBe(400);
		await post(`/family-consumption/money/${ID}/void`, {
			expectedRevisionNo: 1,
		});
		expect(withdraw).toHaveBeenCalledWith(expect.anything(), USER, ID, {
			expectedRevisionNo: 1,
			idempotencyKey: "k-1",
		});
		expect(update).not.toHaveBeenCalled();
		record.mockRejectedValue(
			new service.FamilyConsumptionError("FAMILY_MONEY_NOT_HELD", 409),
		);
		const refused = await post("/family-consumption/money", body);
		expect(refused.status).toBe(409);
		expect(await refused.json()).toEqual({
			error: {
				code: "FAMILY_MONEY_NOT_HELD",
				message: "More than the family money that is held",
			},
		});
	});

	it("lists with the coverage start", async () => {
		const list = {
			records: [],
			coverageStartDate: null,
			familyMoney: [],
			heldForFamily: "0.00",
		};
		vi.spyOn(service, "listFamilyConsumption").mockResolvedValue(list);
		const res = await app.request(
			"/family-consumption",
			{ headers: { Cookie: "__Host-gg_session=t" } },
			env,
		);
		expect(await res.json()).toEqual(list);
	});
});
