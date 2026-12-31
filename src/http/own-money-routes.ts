import type { Context } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type AppEnv, getDatabaseUrl } from "../config/env";
import { createDatabase } from "../db/client";
import {
	listOwnMoney,
	OwnMoneyError,
	recordOwnMoney,
	voidOwnMoney,
} from "../own-money/service";
import {
	type AuthVariables,
	requireAuthenticatedSession,
} from "./auth-middleware";
import { errorEnvelope, sameOriginMutationGuard } from "./transport";

type Env = { Bindings: AppEnv; Variables: AuthVariables };

/** Opening balances and moves between own accounts (`/ledger/own-money`). */
export const ownMoneyRouter = new Hono<Env>();

const INVALID = "OWN_MONEY_INVALID_INPUT";

const fail = (c: Context<Env>, code: string, status: number) =>
	c.json(errorEnvelope(code), status as 400);

const mapError = (c: Context<Env>, err: unknown) =>
	err instanceof OwnMoneyError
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

ownMoneyRouter.use("*", sameOriginMutationGuard());
ownMoneyRouter.use("*", requireAuthenticatedSession);
ownMoneyRouter.post(
	"*",
	bodyLimit({
		maxSize: 16 * 1024,
		onError: (c) => fail(c, INVALID, 400),
	}),
);

ownMoneyRouter.get("/", async (c) => {
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		return c.json(await listOwnMoney(db, c.get("auth").userId), 200);
	} catch (err) {
		return mapError(c, err);
	}
});

ownMoneyRouter.post("/", async (c) => {
	const input = await readWrite(c, [
		"kind",
		"accountId",
		"toAccountId",
		"occurredOn",
		"amount",
		"note",
	]);
	if (!input) return fail(c, INVALID, 400);
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		// The service validates every field value.
		const result = await recordOwnMoney(
			db,
			c.get("auth").userId,
			input as never,
		);
		return c.json(result, result.idempotentReplay ? 200 : 201);
	} catch (err) {
		return mapError(c, err);
	}
});

ownMoneyRouter.post("/:id/void", async (c) => {
	const input = await readWrite(c, ["expectedRevisionNo"]);
	if (!input) return fail(c, INVALID, 400);
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		return c.json(
			await voidOwnMoney(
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
