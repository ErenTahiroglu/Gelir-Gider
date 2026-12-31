import { expect, it, vi } from "vitest";
import { notAnswering, ORIGIN, routes } from "./helpers/every-route";

vi.mock("../src/http/auth-middleware", () => ({
	requireAuthenticatedSession: async (
		c: { set: (key: string, value: unknown) => void },
		next: () => Promise<void>,
	) => {
		c.set("auth", { userId: "u", displayName: "U", sessionId: "s" });
		await next();
	},
}));

it("a write from another site is refused although the owner is signed in", async () => {
	const writes = routes.filter(([method]) => method !== "GET");
	expect(writes.length).toBeGreaterThan(60);
	expect(await notAnswering(403, writes, "https://other.example")).toEqual([]);
	// From the app itself each of them gets further than both guards.
	const own = await notAnswering(403, writes, ORIGIN);
	expect(own.length).toBe(writes.length);
	expect(own.filter((answer) => answer.startsWith("401"))).toEqual([]);
});
