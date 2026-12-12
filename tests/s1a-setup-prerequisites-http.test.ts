import { beforeEach, describe, expect, it, vi } from "vitest";
import * as basicLiving from "../src/budget/basic-living-config-v2";
import { BudgetError } from "../src/budget/errors";
import * as dbClientModule from "../src/db/client";
import { MidasError } from "../src/midas/errors";
import * as midasService from "../src/midas/service";

const U1 = "11111111-1111-4111-8111-111111111111";
const ACCOUNT = "33333333-3333-4333-8333-333333333333";

vi.mock("../src/http/auth-middleware", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../src/http/auth-middleware")>();
	return {
		...actual,
		// biome-ignore lint/suspicious/noExplicitAny: test middleware shim
		requireAuthenticatedSession: async (c: any, next: any) => {
			if (!(c.req.header("Cookie") ?? "").includes("__Host-gg_session=")) {
				return c.json(
					{ error: { code: "UNAUTHENTICATED", message: "x" } },
					401,
				);
			}
			c.set("auth", { userId: U1, displayName: "U1", sessionId: "s" });
			return next();
		},
	};
});

const { app } = await import("../src/index");

const ORIGIN = "http://localhost:8787";
const env = {
	DATABASE_URL: "postgresql://user:password@example.invalid/db",
	WEBAUTHN_RP_ID: "localhost",
	WEBAUTHN_RP_NAME: "Gelir Gider",
	WEBAUTHN_ORIGIN: ORIGIN,
	BOOTSTRAP_TOKEN_HASH: "0".repeat(64),
	AUTH_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
};

const ITEM = {
	revisionId: "r1",
	revisionNo: 1,
	operation: "CREATE" as const,
	effectivePeriodMonth: "2027-03-01",
	monthlyTargetAmount: "1234.00",
	currency: "TRY",
	sourceKind: "USER_APPROVED" as const,
	previousRevisionId: null,
	occurredAt: "2027-02-28T22:30:00.000Z",
};

function post(
	path: string,
	body: unknown,
	headers: Record<string, string> = {},
) {
	return app.request(
		path,
		{
			method: "POST",
			headers: {
				Cookie: "__Host-gg_session=t",
				Origin: ORIGIN,
				"Content-Type": "application/json",
				...headers,
			},
			body: JSON.stringify(body),
		},
		env,
	);
}
const get = (path: string, cookie = true) =>
	app.request(
		path,
		cookie ? { headers: { Cookie: "__Host-gg_session=t" } } : {},
		env,
	);
const KEY = { "Idempotency-Key": "k-1" };
const code = async (res: Response) =>
	((await res.json()) as { error: { code: string } }).error.code;

beforeEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
	// biome-ignore lint/suspicious/noExplicitAny: mock DB
	vi.spyOn(dbClientModule, "createDatabase").mockReturnValue({} as any);
	vi.spyOn(basicLiving, "getBasicLivingConfigRevisionByKey").mockResolvedValue(
		null,
	);
});

describe("GET /budget-v2/basic-living", () => {
	it("requires a session", async () => {
		expect((await get("/budget-v2/basic-living", false)).status).toBe(401);
	});

	it("returns the latest revision for the session user only", async () => {
		const spy = vi
			.spyOn(basicLiving, "getLatestBasicLivingConfigRevision")
			.mockResolvedValue(ITEM);
		const res = await get("/budget-v2/basic-living");
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			basicLiving: {
				revisionNo: 1,
				monthlyTargetAmount: "1234.00",
				currency: "TRY",
				effectivePeriodMonth: "2027-03-01",
			},
		});
		expect(spy.mock.calls[0]?.[0].userId).toBe(U1);
	});

	it("returns null when nothing is configured", async () => {
		vi.spyOn(
			basicLiving,
			"getLatestBasicLivingConfigRevision",
		).mockResolvedValue(null);
		const res = await get("/budget-v2/basic-living");
		expect(await res.json()).toEqual({ basicLiving: null });
	});

	it("rejects unknown query parameters", async () => {
		const res = await get("/budget-v2/basic-living?userId=x");
		expect(res.status).toBe(400);
	});
});

describe("POST /budget-v2/basic-living", () => {
	const create = () =>
		vi
			.spyOn(basicLiving, "createBasicLivingTarget")
			.mockResolvedValue({ config: ITEM, idempotentReplay: false });

	it("creates with server-set currency, source and Istanbul month", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		// 22:30 UTC on 28 February is already 1 March in Istanbul.
		vi.setSystemTime(new Date("2027-02-28T22:30:00Z"));
		const spy = create();
		const res = await post(
			"/budget-v2/basic-living",
			{ monthlyTargetAmount: "1234.00", expectedRevisionNo: null },
			KEY,
		);
		expect(res.status).toBe(200);
		expect(spy.mock.calls[0]?.[0]).toMatchObject({
			userId: U1,
			effectivePeriodMonth: "2027-03",
			monthlyTargetAmount: "1234.00",
			currency: "TRY",
			sourceKind: "USER_APPROVED",
			idempotencyKey: "k-1",
		});
	});

	it("keeps the stored month when a retry arrives in a later month", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2027-04-02T09:00:00Z"));
		const lookup = vi
			.spyOn(basicLiving, "getBasicLivingConfigRevisionByKey")
			.mockResolvedValue(ITEM);
		const spy = create();
		await post(
			"/budget-v2/basic-living",
			{ monthlyTargetAmount: "1234.00", expectedRevisionNo: null },
			KEY,
		);
		expect(lookup.mock.calls[0]?.[0]).toMatchObject({
			userId: U1,
			idempotencyKey: "k-1",
		});
		expect(spy.mock.calls[0]?.[0].effectivePeriodMonth).toBe("2027-03");
	});

	it("updates when expectedRevisionNo is a number", async () => {
		const spy = vi
			.spyOn(basicLiving, "updateBasicLivingTarget")
			.mockResolvedValue({
				config: { ...ITEM, revisionNo: 2 },
				idempotentReplay: false,
			});
		const res = await post(
			"/budget-v2/basic-living",
			{ monthlyTargetAmount: "1300.00", expectedRevisionNo: 1 },
			KEY,
		);
		expect(res.status).toBe(200);
		expect(spy.mock.calls[0]?.[0].expectedRevisionNo).toBe(1);
	});

	it.each([
		["client currency", { currency: "USD" }],
		["client month", { effectivePeriodMonth: "2030-01" }],
		["non-string amount", { monthlyTargetAmount: 1234 }],
		["zero revision", { expectedRevisionNo: 0 }],
	])("rejects %s with 400 and writes nothing", async (_name, extra) => {
		const spy = create();
		const update = vi.spyOn(basicLiving, "updateBasicLivingTarget");
		const res = await post(
			"/budget-v2/basic-living",
			{ monthlyTargetAmount: "1.00", expectedRevisionNo: null, ...extra },
			KEY,
		);
		expect(res.status).toBe(400);
		expect(spy).not.toHaveBeenCalled();
		expect(update).not.toHaveBeenCalled();
	});

	it("requires an Idempotency-Key", async () => {
		const spy = create();
		const res = await post("/budget-v2/basic-living", {
			monthlyTargetAmount: "1.00",
			expectedRevisionNo: null,
		});
		expect(res.status).toBe(400);
		expect(spy).not.toHaveBeenCalled();
	});

	it("rejects a foreign origin", async () => {
		const res = await post(
			"/budget-v2/basic-living",
			{ monthlyTargetAmount: "1.00", expectedRevisionNo: null },
			{ ...KEY, Origin: "https://evil.example" },
		);
		expect(res.status).toBe(403);
	});

	it("maps an update without a config to 409, not 500", async () => {
		vi.spyOn(basicLiving, "updateBasicLivingTarget").mockRejectedValue(
			new BudgetError("BUDGET_BASIC_LIVING_CONFIG_NOT_FOUND", "x"),
		);
		const res = await post(
			"/budget-v2/basic-living",
			{ monthlyTargetAmount: "1.00", expectedRevisionNo: 3 },
			KEY,
		);
		expect(res.status).toBe(409);
		expect(await code(res)).toBe("BUDGET_REVISION_CONFLICT");
	});

	const uniqueViolation = () =>
		Object.assign(new Error("duplicate key"), { cause: { code: "23505" } });
	const submit = (expectedRevisionNo: number | null) =>
		post(
			"/budget-v2/basic-living",
			{ monthlyTargetAmount: "1.00", expectedRevisionNo },
			KEY,
		);

	it.each([
		["create", null, "createBasicLivingTarget" as const],
		["update", 1, "updateBasicLivingTarget" as const],
	])("lets the domain answer a lost concurrent %s", async (_n, rev, fn) => {
		const spy = vi
			.spyOn(basicLiving, fn)
			.mockRejectedValueOnce(uniqueViolation())
			.mockRejectedValueOnce(new BudgetError("BUDGET_REVISION_CONFLICT", "x"));
		const res = await submit(rev);
		expect(res.status).toBe(409);
		expect(await code(res)).toBe("BUDGET_REVISION_CONFLICT");
		expect(spy).toHaveBeenCalledTimes(2);
	});

	it("returns the replay when the same key raced itself", async () => {
		vi.spyOn(basicLiving, "createBasicLivingTarget")
			.mockRejectedValueOnce(uniqueViolation())
			.mockResolvedValueOnce({ config: ITEM, idempotentReplay: true });
		expect((await submit(null)).status).toBe(200);
	});

	it("keeps an unexplained failure as a sanitized 500 without retry", async () => {
		const spy = vi
			.spyOn(basicLiving, "createBasicLivingTarget")
			.mockRejectedValue(new Error("boom"));
		const res = await submit(null);
		expect(res.status).toBe(500);
		expect(await code(res)).toBe("INTERNAL_ERROR");
		expect(spy).toHaveBeenCalledTimes(1);
	});
});

describe("POST /midas/buckets/emergency-fund", () => {
	const ensure = () =>
		vi.spyOn(midasService, "ensureCoreEmergencyFundBucket").mockResolvedValue({
			id: "b1",
			userId: U1,
			midasAccountId: ACCOUNT,
			code: "CORE_EMERGENCY_FUND",
			name: "Acil Durum Fonu",
			bucketType: "CORE_EMERGENCY_FUND",
			// biome-ignore lint/suspicious/noExplicitAny: record shape
		} as any);

	it("ensures the bucket for the session user and exposes no balance", async () => {
		const spy = ensure();
		const res = await post("/midas/buckets/emergency-fund", {
			midasAccountId: ACCOUNT,
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			bucket: { bucketId: "b1", bucketType: "CORE_EMERGENCY_FUND" },
		});
		expect(spy.mock.calls[0]?.[0]).toMatchObject({
			userId: U1,
			midasAccountId: ACCOUNT,
		});
	});

	it.each([
		["a bad id", { midasAccountId: "nope" }],
		["an extra key", { midasAccountId: ACCOUNT, bucketType: "INCOME_BUFFER" }],
		["no body field", {}],
	])("rejects %s", async (_n, body) => {
		const spy = ensure();
		expect((await post("/midas/buckets/emergency-fund", body)).status).toBe(
			400,
		);
		expect(spy).not.toHaveBeenCalled();
	});

	it("maps a foreign or missing account to 404", async () => {
		vi.spyOn(midasService, "ensureCoreEmergencyFundBucket").mockRejectedValue(
			new MidasError("MIDAS_ACCOUNT_NOT_FOUND", "x"),
		);
		const res = await post("/midas/buckets/emergency-fund", {
			midasAccountId: ACCOUNT,
		});
		expect(res.status).toBe(404);
	});
});
