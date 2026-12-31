import type { Context } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type AppEnv, getDatabaseUrl } from "../config/env";
import { createDatabase } from "../db/client";
import {
	createContextFact,
	FinancialContextError,
	listContextFacts,
	updateContextFact,
	voidContextFact,
} from "../financial-context/service";
import {
	type AuthVariables,
	requireAuthenticatedSession,
} from "./auth-middleware";
import { errorEnvelope, sameOriginMutationGuard } from "./transport";

type Env = { Bindings: AppEnv; Variables: AuthVariables };

export const financialContextRouter = new Hono<Env>();

const INVALID = "CONTEXT_INVALID_INPUT";
const FIELDS = [
	"dimension",
	"incomeSourceId",
	"state",
	"certainty",
	"effectiveDate",
	"untilDate",
	"amount",
	"midasBucketId",
	"currencyCode",
	"note",
];

const fail = (c: Context<Env>, code: string, status: number) =>
	c.json(errorEnvelope(code), status as 400);

const mapError = (c: Context<Env>, err: unknown) =>
	err instanceof FinancialContextError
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

financialContextRouter.use("*", sameOriginMutationGuard());
financialContextRouter.use("*", requireAuthenticatedSession);
financialContextRouter.post(
	"*",
	bodyLimit({
		maxSize: 16 * 1024,
		onError: (c) => fail(c, INVALID, 400),
	}),
);

financialContextRouter.get("/", async (c) => {
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		return c.json(await listContextFacts(db, c.get("auth").userId), 200);
	} catch (err) {
		return mapError(c, err);
	}
});

financialContextRouter.post("/", async (c) => {
	const input = await readWrite(c, FIELDS);
	if (!input) return fail(c, INVALID, 400);
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		// The service validates every field value.
		const result = await createContextFact(
			db,
			c.get("auth").userId,
			input as never,
		);
		return c.json(result, result.idempotentReplay ? 200 : 201);
	} catch (err) {
		return mapError(c, err);
	}
});

financialContextRouter.post("/:id", async (c) => {
	const input = await readWrite(c, [...FIELDS, "expectedRevisionNo"]);
	if (!input) return fail(c, INVALID, 400);
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		return c.json(
			await updateContextFact(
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

financialContextRouter.post("/:id/void", async (c) => {
	const input = await readWrite(c, ["expectedRevisionNo"]);
	if (!input) return fail(c, INVALID, 400);
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		return c.json(
			await voidContextFact(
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
