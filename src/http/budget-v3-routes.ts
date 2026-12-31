import type { Context } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type AppEnv, getDatabaseUrl } from "../config/env";
import { createDatabase } from "../db/client";
import {
	closeMonth,
	getMonthClose,
	listMonthCloses,
	MonthCloseV3Error,
} from "../month-close-v3/service";
import {
	getMonthPlan,
	MonthPlanError,
	saveMonthPlan,
	voidMonthPlan,
} from "../month-plan/service";
import {
	getReportCards,
	listMonthReports,
	ReportCardError,
	setReportCard,
} from "../month-report/service";
import {
	type AuthVariables,
	requireAuthenticatedSession,
} from "./auth-middleware";
import { errorEnvelope, sameOriginMutationGuard } from "./transport";

type Env = { Bindings: AppEnv; Variables: AuthVariables };

export const budgetV3Router = new Hono<Env>();

const INVALID = "MONTH_PLAN_INVALID_INPUT";

const fail = (c: Context<Env>, code: string, status: number) =>
	c.json(errorEnvelope(code), status as 400);

const mapError = (c: Context<Env>, err: unknown) =>
	err instanceof MonthPlanError ||
	err instanceof ReportCardError ||
	err instanceof MonthCloseV3Error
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

budgetV3Router.use("*", sameOriginMutationGuard());
budgetV3Router.use("*", requireAuthenticatedSession);
budgetV3Router.post(
	"*",
	bodyLimit({
		maxSize: 16 * 1024,
		onError: (c) => fail(c, INVALID, 400),
	}),
);

budgetV3Router.get("/plans", async (c) => {
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		return c.json(
			await getMonthPlan(db, c.get("auth").userId, c.req.query("month")),
			200,
		);
	} catch (err) {
		return mapError(c, err);
	}
});

budgetV3Router.post("/plans", async (c) => {
	const input = await readWrite(c, [
		"month",
		"mandatoryCeiling",
		"discretionaryCeiling",
		"expectedRevisionNo",
	]);
	if (!input) return fail(c, INVALID, 400);
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		// The service validates every field value.
		const result = await saveMonthPlan(
			db,
			c.get("auth").userId,
			input as never,
		);
		return c.json(result, result.idempotentReplay ? 200 : 201);
	} catch (err) {
		return mapError(c, err);
	}
});

budgetV3Router.post("/plans/void", async (c) => {
	const input = await readWrite(c, ["month", "expectedRevisionNo"]);
	if (!input) return fail(c, INVALID, 400);
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		return c.json(
			await voidMonthPlan(db, c.get("auth").userId, input as never),
			200,
		);
	} catch (err) {
		return mapError(c, err);
	}
});

budgetV3Router.get("/report-cards", async (c) => {
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		return c.json(await getReportCards(db, c.get("auth").userId), 200);
	} catch (err) {
		return mapError(c, err);
	}
});

budgetV3Router.post("/report-cards", async (c) => {
	const input = await readWrite(c, [
		"creditCardId",
		"enabled",
		"expectedRevisionNo",
	]);
	if (!input) return fail(c, INVALID, 400);
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		const result = await setReportCard(
			db,
			c.get("auth").userId,
			input as never,
		);
		return c.json(result, result.idempotentReplay ? 200 : 201);
	} catch (err) {
		return mapError(c, err);
	}
});

budgetV3Router.get("/reports", async (c) => {
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		return c.json(await listMonthReports(db, c.get("auth").userId), 200);
	} catch (err) {
		return mapError(c, err);
	}
});

budgetV3Router.get("/month-closes", async (c) => {
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		return c.json(await listMonthCloses(db, c.get("auth").userId), 200);
	} catch (err) {
		return mapError(c, err);
	}
});

budgetV3Router.get("/month-close", async (c) => {
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		return c.json(
			await getMonthClose(db, c.get("auth").userId, c.req.query("month")),
			200,
		);
	} catch (err) {
		return mapError(c, err);
	}
});

budgetV3Router.post("/month-closes", async (c) => {
	const input = await readWrite(c, [
		"month",
		"expectedRevisionNo",
		"recordsConfirmed",
		"familyRecordsConfirmed",
	]);
	if (!input) return fail(c, "MONTH_CLOSE_V3_INVALID_INPUT", 400);
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		const result = await closeMonth(db, c.get("auth").userId, input as never);
		return c.json(result, result.idempotentReplay ? 200 : 201);
	} catch (err) {
		return mapError(c, err);
	}
});
