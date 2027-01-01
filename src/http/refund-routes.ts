import type { Context } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type AppEnv, getDatabaseUrl } from "../config/env";
import { createDatabase } from "../db/client";
import {
	getPurchaseRefunds,
	RefundError,
	recordRefund,
	voidRefund,
} from "../refunds/service";
import {
	type AuthVariables,
	requireAuthenticatedSession,
} from "./auth-middleware";
import { errorEnvelope, readWrite, sameOriginMutationGuard } from "./transport";

type Env = { Bindings: AppEnv; Variables: AuthVariables };

/** Refunds of card purchases and cash expenses (`/refunds`). */
export const refundRouter = new Hono<Env>();

const INVALID = "REFUND_INVALID_INPUT";

const fail = (c: Context<Env>, code: string, status: number) =>
	c.json(errorEnvelope(code), status as 400);

const mapError = (c: Context<Env>, err: unknown) =>
	err instanceof RefundError
		? fail(c, err.code, err.status)
		: fail(c, "INTERNAL_ERROR", 500);

refundRouter.use("*", sameOriginMutationGuard());
refundRouter.use("*", requireAuthenticatedSession);
refundRouter.post(
	"*",
	bodyLimit({
		maxSize: 16 * 1024,
		onError: (c) => fail(c, INVALID, 400),
	}),
);

refundRouter.get("/", async (c) => {
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		return c.json(
			await getPurchaseRefunds(
				db,
				c.get("auth").userId,
				c.req.query("purchaseKind"),
				c.req.query("purchaseId"),
			),
			200,
		);
	} catch (err) {
		return mapError(c, err);
	}
});

refundRouter.post("/", async (c) => {
	const input = await readWrite(c, [
		"purchaseKind",
		"purchaseId",
		"amount",
		"accountId",
		"occurredOn",
		"shares",
	]);
	if (!input) return fail(c, INVALID, 400);
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		// The service validates every field value.
		const result = await recordRefund(db, c.get("auth").userId, input as never);
		return c.json(result, result.idempotentReplay ? 200 : 201);
	} catch (err) {
		return mapError(c, err);
	}
});

refundRouter.post("/:id/void", async (c) => {
	const input = await readWrite(c, ["expectedRevisionNo"]);
	if (!input) return fail(c, INVALID, 400);
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		return c.json(
			await voidRefund(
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
