import type { Context } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type AppEnv, getDatabaseUrl } from "../config/env";
import { createDatabase, type Database } from "../db/client";
import {
	addHistoryBatch,
	HistoryError,
	historySummary,
	listHistoryAccounts,
	listHistoryBatches,
	listHistoryRows,
	reviseHistoryRow,
	setHistoryCutover,
	withdrawHistoryBatch,
} from "../history/service";
import {
	type AuthVariables,
	requireAuthenticatedSession,
} from "./auth-middleware";
import { errorEnvelope, sameOriginMutationGuard } from "./transport";

type Env = { Bindings: AppEnv; Variables: AuthVariables };

export const historyRouter = new Hono<Env>();

const INVALID = "HISTORY_INVALID_INPUT";

const fail = (c: Context<Env>, code: string, status: number) =>
	c.json(errorEnvelope(code), status as 400);

/** A body with only the allowed properties. */
async function readBody(c: Context<Env>, allowed: string[]) {
	const body: unknown = await c.req.json().catch(() => null);
	if (
		typeof body !== "object" ||
		body === null ||
		Array.isArray(body) ||
		Object.keys(body).some((key) => !allowed.includes(key))
	) {
		return null;
	}
	return body as Record<string, unknown>;
}

/** The body plus the idempotency key; null if one of them is not there. */
async function readKeyed(c: Context<Env>, allowed: string[]) {
	const idempotencyKey = c.req.header("Idempotency-Key")?.trim();
	const body = await readBody(c, allowed);
	return idempotencyKey && body ? { ...body, idempotencyKey } : null;
}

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
		return err instanceof HistoryError
			? fail(c, err.code, err.status)
			: fail(c, "INTERNAL_ERROR", 500);
	}
}

historyRouter.use("*", sameOriginMutationGuard());
historyRouter.use("*", requireAuthenticatedSession);
historyRouter.post(
	"*",
	bodyLimit({
		// A full list of 2000 rows.
		maxSize: 1024 * 1024,
		onError: (c) => fail(c, INVALID, 400),
	}),
);

historyRouter.get("/accounts", (c) =>
	run(c, async (db, userId) => ({
		accounts: await listHistoryAccounts(db, userId),
	})),
);

historyRouter.post("/accounts/:id/cutover", async (c) => {
	const input = await readKeyed(c, ["cutoverDate", "expectedRevisionNo"]);
	if (!input) return fail(c, INVALID, 400);
	return run(c, (db, userId) =>
		setHistoryCutover(db, userId, {
			...input,
			accountId: c.req.param("id"),
		} as never),
	);
});

historyRouter.get("/batches", (c) =>
	run(c, async (db, userId) => ({
		batches: await listHistoryBatches(db, userId),
	})),
);

// The list itself is the identity, so no idempotency key is needed.
historyRouter.post("/batches", async (c) => {
	const input = await readBody(c, [
		"accountId",
		"coverageStart",
		"coverageEnd",
		"parserType",
		"parserVersion",
		"currency",
		"fileName",
		"rows",
		"replacesBatchIds",
	]);
	if (!input) return fail(c, INVALID, 400);
	return run(
		c,
		(db, userId) => addHistoryBatch(db, userId, input as never),
		(result) => (result.idempotentReplay ? 200 : 201),
	);
});

historyRouter.get("/batches/:id/rows", (c) =>
	run(c, async (db, userId) => ({
		rows: await listHistoryRows(db, userId, c.req.param("id")),
	})),
);

historyRouter.post("/batches/:id/withdraw", async (c) => {
	const input = await readBody(c, ["replacedByBatchId"]);
	if (!input) return fail(c, INVALID, 400);
	return run(c, (db, userId) =>
		withdrawHistoryBatch(db, userId, c.req.param("id"), input),
	);
});

historyRouter.post("/rows/:id", async (c) => {
	const input = await readKeyed(c, [
		"date",
		"direction",
		"amount",
		"description",
		"category",
		"excluded",
		"expectedRevisionNo",
	]);
	if (!input) return fail(c, INVALID, 400);
	return run(c, (db, userId) =>
		reviseHistoryRow(db, userId, c.req.param("id"), input),
	);
});

historyRouter.get("/summary", (c) =>
	run(c, async (db, userId) => ({
		months: await historySummary(db, userId, {
			from: c.req.query("from"),
			to: c.req.query("to"),
		}),
	})),
);
