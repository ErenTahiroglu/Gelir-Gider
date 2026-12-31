import type { Context } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type AppEnv, getDatabaseUrl } from "../config/env";
import { createDatabase } from "../db/client";
import {
	answerRecommendation,
	listRecommendations,
	RecommendationError,
} from "../recommendations/service";
import {
	type AuthVariables,
	requireAuthenticatedSession,
} from "./auth-middleware";
import { errorEnvelope, readWrite, sameOriginMutationGuard } from "./transport";

type Env = { Bindings: AppEnv; Variables: AuthVariables };

/** Recommendations with the behavior analysis, and the owner's answers. */
export const recommendationRouter = new Hono<Env>();

const INVALID = "RECOMMENDATION_INVALID_INPUT";

const fail = (c: Context<Env>, code: string, status: number) =>
	c.json(errorEnvelope(code), status as 400);

const mapError = (c: Context<Env>, err: unknown) =>
	err instanceof RecommendationError
		? fail(c, err.code, err.status)
		: fail(c, "INTERNAL_ERROR", 500);

recommendationRouter.use("*", sameOriginMutationGuard());
recommendationRouter.use("*", requireAuthenticatedSession);
recommendationRouter.post(
	"*",
	bodyLimit({
		maxSize: 16 * 1024,
		onError: (c) => fail(c, INVALID, 400),
	}),
);

recommendationRouter.get("/", async (c) => {
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		return c.json(await listRecommendations(db, c.get("auth").userId), 200);
	} catch (err) {
		return mapError(c, err);
	}
});

recommendationRouter.post("/answers", async (c) => {
	const input = await readWrite(c, [
		"kind",
		"subject",
		"period",
		"model",
		"decision",
		"expectedRevisionNo",
	]);
	if (!input) return fail(c, INVALID, 400);
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		// The service validates every field value.
		const result = await answerRecommendation(
			db,
			c.get("auth").userId,
			input as never,
		);
		return c.json(result, result.idempotentReplay ? 200 : 201);
	} catch (err) {
		return mapError(c, err);
	}
});
