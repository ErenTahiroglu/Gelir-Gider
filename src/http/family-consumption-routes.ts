import type { Context } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type AppEnv, getDatabaseUrl } from "../config/env";
import { createDatabase } from "../db/client";
import {
	recordFamilyMoney,
	voidFamilyMoney,
} from "../family-consumption/family-money";
import {
	createFamilyConsumption,
	FamilyConsumptionError,
	listFamilyConsumption,
	updateFamilyConsumption,
	voidFamilyConsumption,
} from "../family-consumption/service";
import {
	type AuthVariables,
	requireAuthenticatedSession,
} from "./auth-middleware";
import { errorEnvelope, sameOriginMutationGuard } from "./transport";

type Env = { Bindings: AppEnv; Variables: AuthVariables };

export const familyConsumptionRouter = new Hono<Env>();

const INVALID = "FAMILY_CONSUMPTION_INVALID_INPUT";
const FIELDS = [
	"purchaseDate",
	"amount",
	"spendingCategoryId",
	"budgetCategory",
	"description",
	"beneficiary",
	"beneficiaryName",
	"instrumentLabel",
];

const MONEY_FIELDS = [
	"kind",
	"consumptionId",
	"route",
	"occurredOn",
	"amount",
	"assetAccountId",
	"note",
];

const fail = (c: Context<Env>, code: string, status: number) =>
	c.json(errorEnvelope(code), status as 400);

const mapError = (c: Context<Env>, err: unknown) =>
	err instanceof FamilyConsumptionError
		? fail(c, err.code, err.status)
		: fail(c, "INTERNAL_ERROR", 500);

/** The idempotency key and a body with only the allowed properties. */
async function readWrite(c: Context<Env>, allowed: string[]) {
	const idempotencyKey = c.req.header("Idempotency-Key")?.trim();
	const body: unknown = await c.req.json().catch(() => null);
	if (
		!idempotencyKey ||
		typeof body !== "object" ||
		body === null ||
		Array.isArray(body) ||
		Object.keys(body).some((key) => !allowed.includes(key))
	) {
		return null;
	}
	return { ...(body as Record<string, unknown>), idempotencyKey };
}

familyConsumptionRouter.use("*", sameOriginMutationGuard());
familyConsumptionRouter.use("*", requireAuthenticatedSession);
familyConsumptionRouter.post(
	"*",
	bodyLimit({
		maxSize: 16 * 1024,
		onError: (c) => fail(c, INVALID, 400),
	}),
);

familyConsumptionRouter.get("/", async (c) => {
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		return c.json(await listFamilyConsumption(db, c.get("auth").userId), 200);
	} catch (err) {
		return mapError(c, err);
	}
});

familyConsumptionRouter.post("/", async (c) => {
	const input = await readWrite(c, FIELDS);
	if (!input) return fail(c, INVALID, 400);
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		// The service validates every field value.
		const result = await createFamilyConsumption(
			db,
			c.get("auth").userId,
			input as never,
		);
		return c.json(result, result.idempotentReplay ? 200 : 201);
	} catch (err) {
		return mapError(c, err);
	}
});

// Before "/:id", which would read "money" as a purchase.
familyConsumptionRouter.post("/money", async (c) => {
	const input = await readWrite(c, MONEY_FIELDS);
	if (!input) return fail(c, INVALID, 400);
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		const result = await recordFamilyMoney(
			db,
			c.get("auth").userId,
			input as never,
		);
		return c.json(result, result.idempotentReplay ? 200 : 201);
	} catch (err) {
		return mapError(c, err);
	}
});

familyConsumptionRouter.post("/money/:id/void", async (c) => {
	const input = await readWrite(c, ["expectedRevisionNo"]);
	if (!input) return fail(c, INVALID, 400);
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		return c.json(
			await voidFamilyMoney(
				db,
				c.get("auth").userId,
				c.req.param("id"),
				input as never,
			),
			200,
		);
	} catch (err) {
		return mapError(c, err);
	}
});

familyConsumptionRouter.post("/:id", async (c) => {
	const input = await readWrite(c, [...FIELDS, "expectedRevisionNo"]);
	if (!input) return fail(c, INVALID, 400);
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		return c.json(
			await updateFamilyConsumption(
				db,
				c.get("auth").userId,
				c.req.param("id"),
				input as never,
			),
			200,
		);
	} catch (err) {
		return mapError(c, err);
	}
});

familyConsumptionRouter.post("/:id/void", async (c) => {
	const input = await readWrite(c, ["expectedRevisionNo"]);
	if (!input) return fail(c, INVALID, 400);
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		return c.json(
			await voidFamilyConsumption(
				db,
				c.get("auth").userId,
				c.req.param("id"),
				input as never,
			),
			200,
		);
	} catch (err) {
		return mapError(c, err);
	}
});
