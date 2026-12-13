import { Hono } from "hono";
import { CashFlowError, getCashFlow } from "../cash-flow/service";
import { type AppEnv, getDatabaseUrl } from "../config/env";
import { createDatabase } from "../db/client";
import {
	type AuthVariables,
	requireAuthenticatedSession,
} from "./auth-middleware";
import { errorEnvelope } from "./transport";

type Env = { Bindings: AppEnv; Variables: AuthVariables };

export const cashFlowRouter = new Hono<Env>();

cashFlowRouter.use("*", requireAuthenticatedSession);

cashFlowRouter.get("/", async (c) => {
	try {
		const db = createDatabase(getDatabaseUrl(c.env));
		return c.json(
			await getCashFlow(db, c.get("auth").userId, {
				month: c.req.query("month"),
			}),
		);
	} catch (err) {
		return err instanceof CashFlowError
			? c.json(errorEnvelope(err.code), 400)
			: c.json(errorEnvelope("INTERNAL_ERROR"), 500);
	}
});
