// @vitest-environment node
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
	API_MOUNT_PREFIXES,
	API_PREFIXES,
	EXACT_API_PATHS,
	isApiPathname,
} from "../../src/http/api-prefixes";
import {
	DYNAMIC_SPA_ROUTE_PATTERNS,
	isSpaRoutePath,
	STATIC_SPA_ROUTES,
} from "../../src/http/spa-router";

/**
 * Evidence from the GENERATED service worker: `dist/sw.js` is run with a stub
 * loader, and its registrations are matched by the real workbox-routing classes.
 */

const ROOT = path.resolve(__dirname, "../..");
const ORIGIN = "https://app.example";

interface Registered {
	kind: "shell" | "network-only" | "other";
	capture: unknown;
	method: string;
	// biome-ignore lint/suspicious/noExplicitAny: workbox match options
	match: (options: any) => unknown;
}

const routes: Registered[] = [];
const precache: string[] = [];

beforeAll(async () => {
	if (!fs.existsSync(path.join(ROOT, "dist", "sw.js"))) {
		execSync("npm run build", { cwd: ROOT, stdio: "ignore" });
	}
	vi.stubGlobal("self", globalThis);
	vi.stubGlobal("location", new URL(`${ORIGIN}/sw.js`));
	const { Route } = await import("workbox-routing/Route.js");
	const { RegExpRoute } = await import("workbox-routing/RegExpRoute.js");
	const { NavigationRoute } = await import(
		"workbox-routing/NavigationRoute.js"
	);

	class NetworkOnly {
		async handle() {
			return new Response();
		}
	}
	const workbox = {
		NetworkOnly,
		NavigationRoute,
		clientsClaim() {},
		cleanupOutdatedCaches() {},
		createHandlerBoundToURL: () => async () => new Response(),
		precacheAndRoute(entries: { url: string }[]) {
			precache.push(...entries.map((entry) => entry.url));
		},
		// The dispatch workbox-routing's registerRoute performs.
		// biome-ignore lint/suspicious/noExplicitAny: capture and handler kinds
		registerRoute(capture: any, handler: any, method: "GET" = "GET") {
			const route =
				Object.prototype.toString.call(capture) === "[object RegExp]"
					? new RegExpRoute(capture, handler, method)
					: typeof capture === "function"
						? new Route(capture, handler, method)
						: capture;
			routes.push({
				kind:
					capture instanceof NavigationRoute
						? "shell"
						: handler instanceof NetworkOnly
							? "network-only"
							: "other",
				capture,
				method,
				match: (options) => route.match(options),
			});
		},
	};
	// Same realm, so workbox's `instanceof RegExp` checks see real RegExps.
	new Function(
		"self",
		"define",
		fs.readFileSync(path.join(ROOT, "dist", "sw.js"), "utf8"),
	)(
		{ define: () => {}, addEventListener() {}, skipWaiting() {} },
		(_deps: string[], factory: (w: unknown) => void) => factory(workbox),
	);
});

/** Which registration takes a request; "network" means the browser default. */
function handledBy(target: string, mode: "cors" | "navigate") {
	const url = new URL(target, ORIGIN);
	const options = {
		url,
		request: { mode, method: "GET", url: url.href },
		sameOrigin: url.origin === ORIGIN,
		event: {},
	};
	return routes.find((route) => route.match(options))?.kind ?? "network";
}

describe("generated service worker: API requests", () => {
	it("sends every listed API fetch through NetworkOnly", () => {
		for (const prefix of API_PREFIXES) {
			const below = API_MOUNT_PREFIXES.includes(prefix)
				? [`${prefix}/x/y`]
				: [];
			for (const target of [prefix, ...below, `${prefix}?cursor=1`]) {
				expect([target, handledBy(target, "cors")]).toEqual([
					target,
					"network-only",
				]);
			}
		}
	});

	it("leaves look-alike paths, assets and other origins alone", () => {
		for (const target of [
			"/peoplex",
			"/healthcheck",
			// single endpoints: the Worker does not run first below them
			"/health/x",
			"/ready/x",
			"/cards",
			"/assets/index.js",
			"/x/ledger",
			"https://other.example/ledger",
		]) {
			expect([target, handledBy(target, "cors")]).toEqual([target, "network"]);
		}
	});

	it("has no API path in the precache list", () => {
		expect(precache.length).toBeGreaterThan(0);
		expect(precache.filter((url) => isApiPathname(`/${url}`))).toEqual([]);
	});
});

describe("generated service worker: navigations", () => {
	it("never answers an API-only navigation with the cached shell", () => {
		for (const target of [
			"/health",
			"/health?probe=1",
			"/ready?probe=1",
			"/ledger",
			"/ledger?from=1",
			"/credit-cards/x",
			"/auth/status",
			"/people/p1/obligations",
			"/push-sw.js",
			"/push-sw.js?v=2",
			"/push/x",
		]) {
			expect([target, handledBy(target, "navigate")]).not.toEqual([
				target,
				"shell",
			]);
		}
	});

	it("answers page navigations with the shell, also under an API prefix", () => {
		for (const target of [
			"/",
			"/cards",
			"/people",
			"/people/",
			"/people/p1",
			"/transactions?month=2026-12",
			"/income/entitlements/new",
			"/month-close/2026-01",
			"/imports/b1/review",
			"/notifications",
		]) {
			expect([target, handledBy(target, "navigate")]).toEqual([
				target,
				"shell",
			]);
		}
	});
});

describe("other route lists", () => {
	it("wrangler.jsonc runs the Worker first for exactly the API paths", () => {
		const text = fs.readFileSync(path.join(ROOT, "wrangler.jsonc"), "utf8");
		const config = JSON.parse(
			text.replace(/\/\*[\s\S]*?\*\/|([^:]|^)\/\/.*$/gm, ""),
		);
		expect([...config.assets.run_worker_first].sort()).toEqual(
			[
				...EXACT_API_PATHS,
				...API_MOUNT_PREFIXES.flatMap((p) => [p, `${p}/*`]),
			].sort(),
		);
	});

	it("the dev proxy covers API paths and no look-alike", async () => {
		const config = (await import("../../vite.config")).default;
		const keys = Object.keys(
			(config as { server: { proxy: Record<string, unknown> } }).server.proxy,
		);
		const proxied = (target: string) =>
			keys.some((key) => new RegExp(key).test(target));
		for (const prefix of API_PREFIXES) {
			expect(proxied(`${prefix}?x=1`)).toBe(true);
		}
		expect(proxied("/peoplex")).toBe(false);
		expect(proxied("/healthcheck")).toBe(false);
	});

	it("keeps page patterns in the form the service worker can reuse", () => {
		// whole path, literal segments or one `[^/]+` parameter each
		for (const pattern of DYNAMIC_SPA_ROUTE_PATTERNS) {
			expect(pattern.source).toMatch(/^\^(\\\/([a-z-]+|\[\^\\?\/\]\+))+\$$/);
		}
	});

	it("the Worker's page list matches the routes App.tsx declares", () => {
		const app = fs.readFileSync(
			path.join(ROOT, "frontend/src/App.tsx"),
			"utf8",
		);
		const declared = [...app.matchAll(/\bpath: "([^"]+)"/g)].map(
			(match) => match[1] as string,
		);
		const fixed = declared.filter((p) => !p.includes("$"));
		const dynamic = declared.filter((p) => p.includes("$"));
		expect([...STATIC_SPA_ROUTES].sort()).toEqual(fixed.sort());
		expect(dynamic.length).toBe(DYNAMIC_SPA_ROUTE_PATTERNS.length);
		for (const route of dynamic) {
			expect(isSpaRoutePath(route.replace(/\$\w+/g, "x"))).toBe(true);
		}
	});
});
