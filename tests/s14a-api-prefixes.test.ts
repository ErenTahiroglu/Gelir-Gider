import { describe, expect, it } from "vitest";
import { API_PREFIXES } from "../src/http/api-prefixes";
import { app } from "../src/index";

describe("S14a API route inventory", () => {
	it("lists exactly the first path segments the Worker mounts", () => {
		const mounted = new Set(
			app.routes
				.map((route) => `/${route.path.split("/")[1]}`)
				.filter((prefix) => prefix !== "/*"),
		);
		expect([...mounted].sort()).toEqual([...API_PREFIXES].sort());
	});
});
