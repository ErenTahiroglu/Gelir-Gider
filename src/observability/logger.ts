export const OPERATIONAL_EVENT_CODES = [
	"HTTP_REQUEST_COMPLETED",
	"HTTP_REQUEST_FAILED",
	"SCHEDULED_NOTIFICATION_COMPLETED",
	"SCHEDULED_NOTIFICATION_FAILED",
	"BACKUP_STARTED",
	"BACKUP_COMPLETED",
	"BACKUP_IN_PROGRESS",
	"BACKUP_FAILED",
	"BACKUP_RETENTION_FAILED",
	"READINESS_FAILED",
	"BUDGET_CHECKPOINT_PROCESSOR_COMPLETED",
	"BUDGET_CHECKPOINT_PROCESSOR_FAILED",
	"MONTH_REPORT_PROCESSOR_COMPLETED",
	"MONTH_REPORT_PROCESSOR_FAILED",
] as const;

export type OperationalEventCode = (typeof OPERATIONAL_EVENT_CODES)[number];

export type OperationalEventLevel = "info" | "warn" | "error";

/**
 * A NARROW, closed shape for everything this system is ever allowed to log.
 * The real safety mechanism here is the TypeScript type itself: every
 * in-repo call site is statically restricted to exactly these fields, so a
 * raw exception object, a request body, a query string, cookies, or an
 * Authorization header can never be passed in without an explicit `as any`
 * bypass. `counts` is deliberately restricted to a flat `Record<string,
 * number>` of small named counters -- never arbitrary nested data.
 */
export interface OperationalEvent {
	timestamp?: string;
	level: OperationalEventLevel;
	eventCode: OperationalEventCode;
	component: string;
	requestId?: string | null;
	durationMs?: number | null;
	counts?: Record<string, number> | null;
	statusCode?: string | number | null;
	safeCode?: string | null;
	/** Constructor-style error name only (never the message). */
	errorName?: string | null;
}

const ALLOWED_KEYS = new Set<string>([
	"timestamp",
	"level",
	"eventCode",
	"component",
	"requestId",
	"durationMs",
	"counts",
	"statusCode",
	"safeCode",
	"errorName",
]);

const SAFE_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
// SQLSTATE (5 chars), Node codes (ECONNRESET) and domain codes are upper case.
const SAFE_CODE = /^[A-Z0-9_]{2,40}$/;

/**
 * Reduces an unknown thrown value to the only two facts that are safe to log:
 * the error class name and a code-shaped identifier (PostgreSQL SQLSTATE or a
 * domain error code). The message, stack, `cause`, SQL text, bound parameters,
 * `detail` and connection details are never read, because driver and ORM
 * errors embed them (for example "Failed query: ... params: ...").
 * A value that does not look like a name or code is dropped, not truncated.
 */
export function describeErrorForLog(err: unknown): {
	errorName: string;
	safeCode: string | null;
} {
	if (!(err instanceof Error)) {
		return { errorName: "NonError", safeCode: null };
	}
	try {
		const errorName = SAFE_NAME.test(err.name) ? err.name : "UnknownError";
		const raw = (err as { code?: unknown }).code;
		const cause = (err as { cause?: unknown }).cause;
		const causeCode =
			cause && typeof cause === "object"
				? (cause as { code?: unknown }).code
				: undefined;
		const pick = [raw, causeCode].find(
			(v): v is string => typeof v === "string" && SAFE_CODE.test(v),
		);
		return { errorName, safeCode: pick ?? null };
	} catch {
		// A throwing getter must never break error handling.
		return { errorName: "UnknownError", safeCode: null };
	}
}

/**
 * Logs one structured operational event as a single JSON line. `console.log`
 * for `info`/`warn`, `console.error` for `error`.
 *
 * On extra-key leakage: we deliberately do NOT throw or silently strip
 * unexpected keys at runtime. The narrow `OperationalEvent` type already
 * makes it a compile-time error for any in-repo caller to pass anything
 * beyond this shape; the only way an extra key reaches here is a deliberate
 * `as any`/`as unknown` bypass, which is a code-review problem, not
 * something a logging call should paper over by throwing (a logger that can
 * crash request handling is worse than a logger that occasionally logs one
 * unexpected debug field). Instead we defensively drop unknown keys before
 * serializing, so even a bypassed call can never leak an arbitrary object
 * (e.g. a raw Error, a request body) verbatim into the log stream.
 */
export function logOperationalEvent(event: OperationalEvent): void {
	const sanitized: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(
		event as unknown as Record<string, unknown>,
	)) {
		if (ALLOWED_KEYS.has(key)) {
			sanitized[key] = value;
		}
	}
	if (typeof sanitized.timestamp !== "string") {
		sanitized.timestamp = new Date().toISOString();
	}

	const line = JSON.stringify(sanitized);
	if (event.level === "error") {
		console.error(line);
	} else {
		console.log(line);
	}
}
