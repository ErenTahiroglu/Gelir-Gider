/**
 * API ROUTE INVENTORY (S14a)
 *
 * The one list of first path segments the Worker answers as an API. Consumers:
 * the service worker and the dev proxy (vite.config.ts), the E2E test server and
 * the cache-privacy test. wrangler.jsonc cannot import, so a test compares it,
 * and another test compares this list with what `src/index.ts` mounts.
 *
 * Several names are also frontend page routes (`/people`, `/income`, …). For
 * those the request kind decides: see `spa-router.ts`.
 */

import { DYNAMIC_SPA_ROUTE_PATTERNS, STATIC_SPA_ROUTES } from "./spa-router";

/** Single endpoints: the Worker answers the exact path only. */
export const EXACT_API_PATHS = ["/health", "/ready"] as const;

/** Router mounts: the path itself and everything below it. */
export const AUTH_API_PREFIXES = ["/auth"] as const;

export const FINANCIAL_API_PREFIXES = [
	"/budget-v2",
	"/budget-v3",
	"/recommendations",
	"/refunds",
	"/credit-cards",
	"/transactions",
	"/manual-expenses",
	"/family-consumption",
	"/financial-context",
	"/history",
	"/cash-flow",
	"/installments",
	"/quick-entry",
	"/spending",
	"/people",
	"/short-term-goals",
	"/midas",
	"/long-term",
	"/income",
	"/month-close",
	"/imports",
	"/notifications",
	"/rewards",
	"/campaigns",
	"/ledger",
] as const;

export const API_MOUNT_PREFIXES: readonly string[] = [
	...AUTH_API_PREFIXES,
	...FINANCIAL_API_PREFIXES,
];

export const API_PREFIXES: readonly string[] = [
	...EXACT_API_PATHS,
	...API_MOUNT_PREFIXES,
];

/**
 * A single endpoint itself, or a mount and anything below it. `?` ends the
 * path because the navigation list and the dev proxy see the query string.
 */
const API_ALTERNATIVES = `(?:(?:${EXACT_API_PATHS.join("|")})(?:$|\\?)|(?:${API_MOUNT_PREFIXES.join("|")})(?:$|[/?]))`;

export const API_PATH_PATTERN = new RegExp(`^${API_ALTERNATIVES}`);

export const isApiPathname = (pathname: string): boolean =>
	API_PATH_PATTERN.test(pathname);

/** The page routes of `spa-router.ts` as regular-expression alternatives. */
const PAGE_SOURCES = [
	...[...STATIC_SPA_ROUTES].map((route) => route.replace(/\//g, "\\/")),
	...DYNAMIC_SPA_ROUTE_PATTERNS.map((pattern) =>
		// Drop ^ and $; a segment must not swallow the query string.
		pattern.source.slice(1, -1).replace(/\[\^\\?\/\]/g, "[^/?]"),
	),
];

/**
 * Navigations the service worker must not answer with the cached shell: API
 * paths that are not also a page. It mirrors the Worker, which serves the
 * shell for a page navigation under a shared name such as `/people`.
 */
export const API_NAVIGATION_DENYLIST = new RegExp(
	`^(?!(?:${PAGE_SOURCES.join("|")})\\/?(?:\\?|$))${API_ALTERNATIVES}`,
);
