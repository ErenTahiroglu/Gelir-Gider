import { beforeEach, describe, expect, it, vi } from "vitest";
import { BudgetError } from "../src/budget/errors";
import * as goalPurpose from "../src/budget/goal-purpose-v2";
import * as support from "../src/budget/support-classification-v2";
import * as dbClientModule from "../src/db/client";
import { IncomeError } from "../src/income/errors";
import * as receipts from "../src/income/receipts";
import { ShortTermGoalError } from "../src/short-term-goals/errors";
import * as goals from "../src/short-term-goals/service";

const U1 = "11111111-1111-4111-8111-111111111111";
const TARGET = "33333333-3333-4333-8333-333333333333";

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
const KEY = { "Idempotency-Key": "k-1" };
const post = (
	path: string,
	body: unknown,
	headers: Record<string, string> = KEY,
) =>
	app.request(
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
const get = (path: string, cookie = true) =>
	app.request(
		path,
		cookie ? { headers: { Cookie: "__Host-gg_session=t" } } : {},
		env,
	);
const code = async (res: Response) =>
	((await res.json()) as { error: { code: string } }).error.code;

// One table drives the identical contract of the two classification routes.
const ROUTES = [
	{
		name: "goal purpose",
		path: `/budget-v2/goal-purposes/${TARGET}`,
		field: "purpose",
		value: "OTHER",
		wrapper: "goalPurpose",
		targetParam: "goalId",
		own: () =>
			vi
				.spyOn(goals, "getShortTermGoal")
				// biome-ignore lint/suspicious/noExplicitAny: record shape
				.mockResolvedValue({ targetDate: null } as any),
		notOwned: () =>
			vi
				.spyOn(goals, "getShortTermGoal")
				.mockRejectedValue(
					new ShortTermGoalError("SHORT_TERM_GOAL_NOT_FOUND", "x"),
				),
		read: () => vi.spyOn(goalPurpose, "getGoalPurpose"),
		create: () => vi.spyOn(goalPurpose, "classifyGoalPurpose"),
		update: () => vi.spyOn(goalPurpose, "reclassifyGoalPurpose"),
		result: (item: object) => ({ purpose: item, idempotentReplay: false }),
	},
	{
		name: "support role",
		path: `/budget-v2/support-roles/${TARGET}`,
		field: "supportRole",
		value: "DEFICIT_FAMILY_SUPPORT",
		wrapper: "supportRole",
		targetParam: "incomeReceiptId",
		own: () =>
			vi
				.spyOn(receipts, "getIncomeReceipt")
				// biome-ignore lint/suspicious/noExplicitAny: record shape
				.mockResolvedValue({} as any),
		notOwned: () =>
			vi
				.spyOn(receipts, "getIncomeReceipt")
				.mockRejectedValue(new IncomeError("INCOME_RECEIPT_NOT_FOUND", "x")),
		read: () => vi.spyOn(support, "getSupportReceiptClassification"),
		create: () => vi.spyOn(support, "classifySupportReceipt"),
		update: () => vi.spyOn(support, "reclassifySupportReceipt"),
		result: (item: object) => ({
			classification: item,
			idempotentReplay: false,
		}),
	},
] as const;

beforeEach(() => {
	vi.restoreAllMocks();
	// biome-ignore lint/suspicious/noExplicitAny: mock DB
	vi.spyOn(dbClientModule, "createDatabase").mockReturnValue({} as any);
});

describe.each(ROUTES)("$name route", (r) => {
	const item = { [r.field]: r.value, revisionNo: 1, userId: U1 };
	const body = (extra: object = {}) => ({
		[r.field]: r.value,
		expectedRevisionNo: null,
		...extra,
	});
	// biome-ignore lint/suspicious/noExplicitAny: heterogeneous spies
	const stub = (spy: any) => spy.mockResolvedValue(r.result(item));

	it("requires a session", async () => {
		expect((await get(r.path, false)).status).toBe(401);
	});

	it("reads the current value for the session user", async () => {
		r.own();
		// biome-ignore lint/suspicious/noExplicitAny: record shape
		const read = r.read().mockResolvedValue(item as any);
		const res = await get(r.path);
		expect(await res.json()).toEqual({
			[r.wrapper]: { [r.field]: r.value, revisionNo: 1 },
		});
		expect(read.mock.calls[0]?.[0]).toMatchObject({
			userId: U1,
			[r.targetParam]: TARGET,
		});
	});

	it("reports an unclassified target as null", async () => {
		r.own();
		r.read().mockResolvedValue(null);
		expect(await (await get(r.path)).json()).toEqual({ [r.wrapper]: null });
	});

	it("returns 404 for a target of another user, and writes nothing", async () => {
		r.notOwned();
		const create = r.create();
		expect((await get(r.path)).status).toBe(404);
		r.read().mockResolvedValue(null);
		expect((await post(r.path, body())).status).toBe(404);
		expect(create).not.toHaveBeenCalled();
	});

	it("classifies, without a client clock", async () => {
		r.own();
		r.read().mockResolvedValue(null);
		const create = stub(r.create());
		expect((await post(r.path, body())).status).toBe(200);
		const sent = create.mock.calls[0]?.[0];
		expect(sent).toMatchObject({
			userId: U1,
			[r.targetParam]: TARGET,
			[r.field]: r.value,
			idempotencyKey: "k-1",
		});
		expect(sent).not.toHaveProperty("occurredAt");
	});

	it("reclassifies against the expected revision", async () => {
		r.own();
		r.read().mockResolvedValue(null);
		const create = r.create();
		const update = stub(r.update());
		await post(r.path, body({ expectedRevisionNo: 2 }));
		expect(update.mock.calls[0]?.[0]).toMatchObject({ expectedRevisionNo: 2 });
		expect(create).not.toHaveBeenCalled();
	});

	it.each([
		["a client occurredAt", { occurredAt: "2020-01-01T00:00:00Z" }],
		["a zero revision", { expectedRevisionNo: 0 }],
		["a non-string value", { [r.field]: 5 }],
	])("rejects %s and writes nothing", async (_n, extra) => {
		r.own();
		const create = r.create();
		const update = r.update();
		expect((await post(r.path, body(extra))).status).toBe(400);
		expect(create).not.toHaveBeenCalled();
		expect(update).not.toHaveBeenCalled();
	});

	it("requires an Idempotency-Key and the same origin", async () => {
		r.own();
		const create = r.create();
		expect((await post(r.path, body(), {})).status).toBe(400);
		const foreign = await post(r.path, body(), {
			...KEY,
			Origin: "https://evil.example",
		});
		expect(foreign.status).toBe(403);
		expect(create).not.toHaveBeenCalled();
	});

	it("rejects a malformed target id", async () => {
		const path = r.path.replace(TARGET, "nope");
		expect((await get(path)).status).toBe(400);
		expect((await post(path, body())).status).toBe(400);
	});

	it.each([
		// The owned target has no classification yet: the view is stale.
		["BUDGET_CLASSIFICATION_TARGET_NOT_FOUND", 409, "BUDGET_REVISION_CONFLICT"],
		["BUDGET_REVISION_CONFLICT", 409, "BUDGET_REVISION_CONFLICT"],
		["BUDGET_IDEMPOTENCY_CONFLICT", 409, "BUDGET_IDEMPOTENCY_CONFLICT"],
		["BUDGET_INVALID_INPUT", 400, "BUDGET_INVALID_INPUT"],
		[
			"BUDGET_CLASSIFICATION_INVALID_TARGET",
			400,
			"BUDGET_CLASSIFICATION_INVALID_TARGET",
		],
	] as const)("maps %s to %i", async (thrown, status, expected) => {
		r.own();
		r.read().mockResolvedValue(null);
		r.update().mockRejectedValue(new BudgetError(thrown, "x"));
		const res = await post(r.path, body({ expectedRevisionNo: 1 }));
		expect(res.status).toBe(status);
		expect(await code(res)).toBe(expected);
	});
});

describe("date-bound purpose needs a target date", () => {
	const path = `/budget-v2/goal-purposes/${TARGET}`;

	it("asks the domain to enforce it and names the rejection", async () => {
		vi.spyOn(goals, "getShortTermGoal")
			// biome-ignore lint/suspicious/noExplicitAny: record shape
			.mockResolvedValue({} as any);
		const create = vi
			.spyOn(goalPurpose, "classifyGoalPurpose")
			.mockRejectedValue(
				new BudgetError("BUDGET_GOAL_TARGET_DATE_REQUIRED", "x"),
			);
		const res = await post(path, {
			purpose: "DATE_BOUND_NECESSARY_PURCHASE",
			expectedRevisionNo: null,
		});
		expect(res.status).toBe(400);
		expect(await code(res)).toBe("BUDGET_GOAL_TARGET_DATE_REQUIRED");
		expect(create.mock.calls[0]?.[0]).toMatchObject({
			requireTargetDateForDateBound: true,
		});
	});
});

describe("a voided support receipt", () => {
	const path = `/budget-v2/support-roles/${TARGET}`;
	const voided = (storedRole: string | null) => {
		vi.spyOn(receipts, "getIncomeReceipt")
			// biome-ignore lint/suspicious/noExplicitAny: record shape
			.mockResolvedValue({ status: "VOIDED" } as any);
		vi.spyOn(support, "getSupportReceiptClassification").mockResolvedValue(
			// biome-ignore lint/suspicious/noExplicitAny: record shape
			(storedRole ? { supportRole: storedRole, revisionNo: 1 } : null) as any,
		);
		return vi.spyOn(support, "classifySupportReceipt").mockResolvedValue({
			// biome-ignore lint/suspicious/noExplicitAny: record shape
			classification: { supportRole: storedRole, revisionNo: 1 } as any,
			idempotentReplay: true,
		});
	};
	const body = {
		supportRole: "PLANNED_FAMILY_GIFT",
		expectedRevisionNo: null,
	};

	it("takes no new role", async () => {
		const create = voided(null);
		const res = await post(path, body);
		expect(res.status).toBe(400);
		expect(await code(res)).toBe("BUDGET_CLASSIFICATION_INVALID_TARGET");
		expect(create).not.toHaveBeenCalled();
	});

	it("still replays a role that was already stored", async () => {
		voided("PLANNED_FAMILY_GIFT");
		expect((await post(path, body)).status).toBe(200);
	});
});

describe("goal update that would strand a date-bound purpose", () => {
	it("is a named 409, not a server error", async () => {
		vi.spyOn(goals, "updateShortTermGoal").mockRejectedValue(
			new ShortTermGoalError("SHORT_TERM_GOAL_TARGET_DATE_REQUIRED", "x"),
		);
		const res = await post(`/short-term-goals/${TARGET}`, {
			expectedRevisionNo: 1,
			targetDate: null,
			occurredAt: "2027-03-01T09:00:00.000Z",
		});
		expect(res.status).toBe(409);
		expect(await code(res)).toBe("SHORT_TERM_GOAL_TARGET_DATE_REQUIRED");
	});
});
