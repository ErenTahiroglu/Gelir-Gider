import { describe, expect, it, vi } from "vitest";
import * as dbClientModule from "../src/db/client";

const ID = "22222222-2222-4222-8222-222222222222";

vi.mock("../src/http/auth-middleware", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/http/auth-middleware")>()),
	// biome-ignore lint/suspicious/noExplicitAny: test middleware shim
	requireAuthenticatedSession: async (c: any, next: any) => {
		c.set("auth", { userId: ID, displayName: "U", sessionId: "s" });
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

async function codeOf(path: string, field: string, minutesAhead: number) {
	vi.spyOn(dbClientModule, "createDatabase").mockImplementation(() => {
		throw new Error("no database in this test");
	});
	const res = await app.request(
		path,
		{
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: "http://localhost:8787",
				"idempotency-key": "k",
			},
			body: JSON.stringify({
				[field]: new Date(Date.now() + minutesAhead * 60_000).toISOString(),
			}),
		},
		env,
	);
	const body = (await res.json()) as { error: { code: string } };
	return body.error.code;
}

describe("something that happened cannot be in the future", () => {
	it.each([
		[`/people/${ID}/obligations/receivable`, "occurredAt"],
		[`/people/${ID}/obligations/payable`, "occurredAt"],
		[`/people/${ID}/obligations/${ID}`, "occurredAt"],
		[`/people/${ID}/settle`, "occurredAt"],
		["/income/receipts", "receivedAt"],
		[`/income/receipts/${ID}`, "receivedAt"],
		["/manual-expenses", "occurredAt"],
		[`/manual-expenses/${ID}`, "occurredAt"],
	])("%s", async (path, field) => {
		expect(await codeOf(path, field, 24 * 60)).toBe("EVENT_IN_FUTURE");
		// A clock of the device that is two minutes fast is not an error.
		expect(await codeOf(path, field, 2)).not.toBe("EVENT_IN_FUTURE");
	});
});
