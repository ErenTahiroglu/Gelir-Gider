import { beforeEach, describe, expect, it, vi } from "vitest";
import * as dbClientModule from "../src/db/client";
import * as service from "../src/recommendations/service";

const USER = "11111111-1111-4111-8111-111111111111";

vi.mock("../src/http/auth-middleware", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/http/auth-middleware")>()),
	// biome-ignore lint/suspicious/noExplicitAny: test middleware shim
	requireAuthenticatedSession: async (c: any, next: any) => {
		if (!c.req.header("Cookie")) {
			return c.json({ error: { code: "UNAUTHENTICATED" } }, 401);
		}
		c.set("auth", { userId: USER, displayName: "U", sessionId: "s" });
		return next();
	},
}));

const { app } = await import("../src/index");

const env = {
	DATABASE_URL: "postgresql://user:password@example.invalid/db",
	WEBAUTHN_RP_ID: "localhost",
	WEBAUTHN_RP_NAME: "Gelir Gider",
	WEBAUTHN_ORIGIN: "http://localhost:8787",
	BOOTSTRAP_TOKEN_HASH: "0".repeat(64),
	AUTH_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
};

const get = (path: string) =>
	app.request(path, { headers: { Cookie: "__Host-gg_session=t" } }, env);
const post = (body: unknown, headers: Record<string, string> = {}) =>
	app.request(
		"/recommendations/answers",
		{
			method: "POST",
			headers: {
				Cookie: "__Host-gg_session=t",
				Origin: env.WEBAUTHN_ORIGIN,
				"Content-Type": "application/json",
				"Idempotency-Key": "k1",
				...headers,
			},
			body: JSON.stringify(body),
		},
		env,
	);
const BODY = {
	kind: "SPENDING_ROSE",
	subject: "TOTAL",
	period: "2026-05",
	model: "recommendations-1",
	decision: "LATER",
	expectedRevisionNo: 0,
};

describe("recommendations HTTP", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
		// biome-ignore lint/suspicious/noExplicitAny: test db stub
		vi.spyOn(dbClientModule, "createDatabase").mockReturnValue({} as any);
	});

	it("needs a session, and a request from this site", async () => {
		expect((await app.request("/recommendations", {}, env)).status).toBe(401);
		expect((await post(BODY, { Origin: "https://other.example" })).status).toBe(
			403,
		);
	});

	it("reads the list of the owner of the session", async () => {
		const list = vi
			.spyOn(service, "listRecommendations")
			.mockResolvedValue({ items: [] } as never);
		const response = await get("/recommendations?userId=other");
		expect(response.status).toBe(200);
		expect(list).toHaveBeenCalledWith(expect.anything(), USER);
	});

	it("passes only the known fields and the key on", async () => {
		const answer = vi
			.spyOn(service, "answerRecommendation")
			.mockResolvedValue({ revisionNo: 1, idempotentReplay: false });
		expect((await post(BODY)).status).toBe(201);
		expect(answer).toHaveBeenCalledWith(expect.anything(), USER, {
			...BODY,
			idempotencyKey: "k1",
		});
		answer.mockResolvedValue({ revisionNo: 1, idempotentReplay: true });
		expect((await post(BODY)).status).toBe(200);
	});

	it("refuses a field it does not know, such as the evidence", async () => {
		const answer = vi.spyOn(service, "answerRecommendation");
		const response = await post({ ...BODY, evidence: {} });
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: { code: "RECOMMENDATION_INVALID_INPUT" },
		});
		expect(answer).not.toHaveBeenCalled();
	});

	it("names a refusal and hides an unknown failure", async () => {
		const answer = vi
			.spyOn(service, "answerRecommendation")
			.mockRejectedValue(
				new service.RecommendationError("RECOMMENDATION_CHANGED", 409),
			);
		const refused = await post(BODY);
		expect(refused.status).toBe(409);
		expect(await refused.json()).toMatchObject({
			error: { code: "RECOMMENDATION_CHANGED" },
		});
		answer.mockRejectedValue(new Error("select secret"));
		const failed = await post(BODY);
		expect(failed.status).toBe(500);
		expect(await failed.text()).not.toContain("secret");
	});
});
