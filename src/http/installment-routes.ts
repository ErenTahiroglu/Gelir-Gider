import type { Context } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type AppEnv, getDatabaseUrl } from "../config/env";
import { createDatabase, type Database } from "../db/client";
import {
	getInstallmentSchedule,
	InstallmentError,
	saveInstallmentSchedule,
} from "../installments/service";
import {
	type AuthVariables,
	requireAuthenticatedSession,
} from "./auth-middleware";
import { errorEnvelope, sameOriginMutationGuard } from "./transport";

type Env = { Bindings: AppEnv; Variables: AuthVariables };

export const installmentRouter = new Hono<Env>();

const INVALID = "INSTALLMENT_INVALID_INPUT";

const fail = (c: Context<Env>, code: string, status: number) =>
	c.json(errorEnvelope(code), status as 400);

async function run<T>(
	c: Context<Env>,
	work: (db: Database, userId: string) => Promise<T>,
	status: (result: T) => 200 | 201 = () => 200,
) {
	try {
		const db = createDatabase(getDatabaseUrl(c.env));
		const result = await work(db, c.get("auth").userId);
		return c.json(result as object, status(result));
	} catch (err) {
		return err instanceof InstallmentError
			? fail(c, err.code, err.status)
			: fail(c, "INTERNAL_ERROR", 500);
	}
}

installmentRouter.use("*", sameOriginMutationGuard());
installmentRouter.use("*", requireAuthenticatedSession);

installmentRouter.get("/:purchaseEventId", (c) =>
	run(c, (db, userId) =>
		getInstallmentSchedule(db, userId, c.req.param("purchaseEventId")),
	),
);

installmentRouter.post(
	"/:purchaseEventId",
	bodyLimit({
		maxSize: 16 * 1024,
		onError: (c) => fail(c, INVALID, 400),
	}),
	async (c) => {
		const idempotencyKey = c.req.header("Idempotency-Key")?.trim();
		const body: unknown = await c.req.json().catch(() => null);
		if (
			!idempotencyKey ||
			typeof body !== "object" ||
			body === null ||
			Array.isArray(body) ||
			Object.keys(body).some(
				(key) => key !== "rows" && key !== "expectedRevisionNo",
			)
		) {
			return fail(c, INVALID, 400);
		}
		const { rows, expectedRevisionNo } = body as Record<string, unknown>;
		return run(
			c,
			(db, userId) =>
				saveInstallmentSchedule(db, userId, {
					rows,
					expectedRevisionNo,
					purchaseEventId: c.req.param("purchaseEventId"),
					idempotencyKey,
				}),
			(result) => (result.idempotentReplay ? 200 : 201),
		);
	},
);
