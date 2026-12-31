import { describe, expect, it } from "vitest";
import { notAnswering, ORIGIN, routes } from "./helpers/every-route";

describe("every route outside sign-in", () => {
	it("gives nothing without a session", async () => {
		expect(routes.length).toBeGreaterThan(150);
		expect(await notAnswering(401, routes, ORIGIN)).toEqual([]);
	});
});
