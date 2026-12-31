import type { AppEnv } from "../../src/config/env";
import { app } from "../../src/index";

export const ORIGIN = "https://app.example";
const env = {
	WEBAUTHN_ORIGIN: ORIGIN,
	WEBAUTHN_RP_ID: "app.example",
	WEBAUTHN_RP_NAME: "x",
	AUTH_RATE_LIMITER: { limit: async () => ({ success: true }) },
} as unknown as AppEnv;
const ID = "11111111-1111-4111-8111-111111111111";
/** Sign-in itself, and checks that give no data. */
const OPEN = new Set([
	"GET /health",
	"GET /ready",
	"GET /auth/status",
	"GET /auth/session",
	"POST /auth/logout",
	"POST /auth/bootstrap/authorize",
	"POST /auth/recovery/authorize",
	"POST /auth/passkey/enrollment/options",
	"POST /auth/passkey/enrollment/verify",
	"POST /auth/passkey/authentication/options",
	"POST /auth/passkey/authentication/verify",
]);

/**
 * What the list below would miss. `POST /x/*` is the check of the body size
 * and of the origin, not a route.
 */
export const notAsked = [
	...new Set(
		app.routes
			.filter(({ method, path }) =>
				method === "ALL"
					? !path.endsWith("*")
					: method !== "POST" && path.endsWith("*"),
			)
			.map(({ method, path }) => `${method} ${path}`),
	),
];

/** Every route that is registered, so a new one cannot be forgotten. */
export const routes = [
	...new Set(
		app.routes
			.filter(({ method, path }) => method !== "ALL" && !path.endsWith("*"))
			.map(({ method, path }) => `${method} ${path}`),
	),
]
	.filter((route) => !OPEN.has(route))
	.map((route) => route.split(" ") as [string, string]);

/** The routes that do not give `status`, each with what it gave. */
export async function notAnswering(
	status: number,
	asked: [string, string][],
	origin: string,
) {
	const answers = await Promise.all(
		asked.map(async ([method, path]) => {
			const response = await app.request(
				`${ORIGIN}${path.replace(/:[A-Za-z]+(\{[^}]*\})?/g, ID)}`,
				{
					method,
					headers: { Origin: origin, "Content-Type": "application/json" },
					...(method === "GET" ? {} : { body: "{}" }),
				},
				env,
			);
			return `${response.status} ${method} ${path}`;
		}),
	);
	return answers.filter((answer) => !answer.startsWith(String(status)));
}
