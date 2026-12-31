import { describe, expect, it } from "vitest";
import staticHeaders from "../frontend/public/_headers?raw";
import type { AppEnv } from "../src/config/env";
import { PAGE_HEADERS } from "../src/http/page-headers";
import worker from "../src/index";

// The app page comes from two places: the Worker (paths shared with the API)
// and the static files. Both need the same protection.
describe("security headers of the app page", () => {
	it("are on a page that the Worker hands over", async () => {
		const env = {
			ASSETS: {
				fetch: async () =>
					new Response("<html></html>", {
						headers: { "Content-Type": "text/html", ETag: '"a"' },
					}),
			},
		} as unknown as AppEnv;
		const response = await worker.fetch(
			new Request("https://app.example/income", {
				headers: { "Sec-Fetch-Mode": "navigate" },
			}),
			env,
			{} as ExecutionContext,
		);
		expect(await response.text()).toBe("<html></html>");
		expect(response.headers.get("ETag")).toBe('"a"');
		for (const [name, value] of Object.entries(PAGE_HEADERS))
			expect(response.headers.get(name)).toBe(value);
	});

	it("are the same on the static files", () => {
		const lines = staticHeaders
			.split("\n")
			.filter((line) => line.trim() && !line.startsWith("#"));
		expect(lines[0]).toBe("/*");
		expect(
			Object.fromEntries(
				lines.slice(1).map((line) => {
					const at = line.indexOf(":");
					return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
				}),
			),
		).toEqual(PAGE_HEADERS);
	});

	it("allow no other origin and no script in the page", () => {
		const policy = PAGE_HEADERS["Content-Security-Policy"];
		expect(policy).toContain("default-src 'self'");
		expect(policy).toContain("frame-ancestors 'none'");
		expect(policy).not.toMatch(/https?:|\*|unsafe-eval/);
		expect(policy).not.toMatch(/script-src[^;]*unsafe-inline/);
	});
});
