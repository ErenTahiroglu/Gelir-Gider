import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mapMonthCloseDomainError } from "../src/http/month-close-routes";
import { app } from "../src/index";
import { MonthCloseError } from "../src/month-close/errors";
import { describeErrorForLog } from "../src/observability/logger";

vi.mock("../src/db/client", async (orig) => {
	const real = await orig<typeof import("../src/db/client")>();
	return {
		...real,
		createDatabase: (url: string) => {
			if (url.includes("SENTINEL-FORCE-FAIL")) {
				throw Object.assign(
					new Error(
						"Failed query: select * from sessions where token = $1\nparams: SENTINEL-AMOUNT-987654.32 at postgresql://svc_user:SENTINELPASSWORD-Zq81@db.sentinel.invalid/ledger",
					),
					{ code: "57P01" },
				);
			}
			return real.createDatabase(url);
		},
	};
});

// Fabricated sentinels. None of these is a real value.
const AMOUNT = "SENTINEL-AMOUNT-987654.32";
const PASSWORD = "SENTINELPASSWORD-Zq81";
const MERCHANT = "SENTINEL-MERCHANT-Acme-Secret";
const CONN = `postgresql://svc_user:${PASSWORD}@db.sentinel.invalid/ledger`;

/** Mimics a Drizzle/pg failure: SQL text, bound parameters, DSN and detail text. */
function sensitiveDbError(): Error {
	const cause = Object.assign(new Error(`connect failed for ${CONN}`), {
		code: "23505",
		detail: `Key (merchant)=(${MERCHANT}) already exists.`,
		constraint: "some_idx",
		parameters: [AMOUNT, MERCHANT],
	});
	const err = new Error(
		`Failed query: insert into t (amount, merchant) values ($1, $2)\nparams: ${AMOUNT},${MERCHANT}`,
		{ cause },
	);
	Object.assign(err, { query: "insert into t", params: [AMOUNT, MERCHANT] });
	return err;
}

function captured(spies: Array<ReturnType<typeof vi.spyOn>>): string {
	return spies
		.flatMap((s) => s.mock.calls)
		.map((args) =>
			args
				.map((a: unknown) => {
					if (typeof a === "string") return a;
					try {
						const seen = new WeakSet();
						return JSON.stringify(a, (_k, v) => {
							if (v && typeof v === "object") {
								if (seen.has(v)) return "[circular]";
								seen.add(v);
							}
							return v;
						}).concat(
							a instanceof Error
								? ` ${a.message} ${String((a as Error).cause)} ${a.stack}`
								: "",
						);
					} catch {
						return String(a);
					}
				})
				.join(" "),
		)
		.join("\n");
}

function expectNoSensitive(text: string) {
	for (const s of [
		AMOUNT,
		PASSWORD,
		MERCHANT,
		"db.sentinel.invalid",
		"insert into t",
		"params:",
	]) {
		expect(text).not.toContain(s);
	}
}

describe("SEC-01: raw database errors never reach application logs", () => {
	afterEach(() => vi.restoreAllMocks());

	it("app.onError logs a safe event (code kept) and no raw error", async () => {
		app.get("/__sec01-throws", () => {
			throw sensitiveDbError();
		});
		const spies = [
			vi.spyOn(console, "error").mockImplementation(() => {}),
			vi.spyOn(console, "warn").mockImplementation(() => {}),
			vi.spyOn(console, "log").mockImplementation(() => {}),
		];
		const res = await app.request("/__sec01-throws");
		expect(res.status).toBe(500);
		expect(await res.json()).toEqual({
			error: { code: "INTERNAL_ERROR", message: "Internal server error" },
		});
		const text = captured(spies);
		expectNoSensitive(text);
		const failed = (spies[0] as { mock: { calls: unknown[][] } }).mock.calls
			.map(([l]) => l)
			.filter(
				(l): l is string =>
					typeof l === "string" && l.includes('"HTTP_REQUEST_FAILED"'),
			);
		expect(failed).toHaveLength(1);
		const ev = JSON.parse(failed[0] as string);
		expect(ev.statusCode).toBe(500);
		expect(ev.errorName).toBe("Error");
		expect(ev.safeCode).toBe("23505");
	});

	it("session middleware database failure logs no DSN or driver message", async () => {
		const spies = [
			vi.spyOn(console, "error").mockImplementation(() => {}),
			vi.spyOn(console, "log").mockImplementation(() => {}),
		];
		const res = await app.request(
			"/ledger/accounts",
			{ headers: { Cookie: "__Host-gg_session=sentinel-token-value" } },
			{ DATABASE_URL: "postgresql://svc:SENTINEL-FORCE-FAIL@127.0.0.1:1/none" },
		);
		expect(res.status).toBe(500);
		expectNoSensitive(captured(spies));
		const ev = (spies[0] as { mock: { calls: unknown[][] } }).mock.calls
			.map(([l]) => l)
			.find((l) => typeof l === "string" && l.includes("HTTP_REQUEST_FAILED"));
		expect(JSON.parse(ev as string).safeCode).toBe("57P01");
	});

	it("month-close unhandled error mapping logs no raw error", async () => {
		const spies = [vi.spyOn(console, "error").mockImplementation(() => {})];
		const local = new Hono();
		local.get("/x", (c) =>
			mapMonthCloseDomainError(c as never, sensitiveDbError()),
		);
		local.get("/y", (c) =>
			mapMonthCloseDomainError(
				c as never,
				new MonthCloseError(
					"MONTH_CLOSE_SOMETHING_NEW" as never,
					`leak ${AMOUNT}`,
				),
			),
		);
		for (const p of ["/x", "/y"]) {
			const res = await local.request(p);
			expect(res.status).toBe(500);
			expect(await res.json()).toMatchObject({
				error: { code: "INTERNAL_ERROR" },
			});
		}
		expectNoSensitive(captured(spies));
		const lines = (spies[0] as { mock: { calls: unknown[][] } }).mock.calls
			.map(([l]) => l)
			.filter(
				(l): l is string =>
					typeof l === "string" && l.includes("HTTP_REQUEST_FAILED"),
			);
		expect(lines.length).toBeGreaterThanOrEqual(2);
		expect(JSON.parse(lines[0] as string)).toMatchObject({
			component: "month-close",
			errorName: "Error",
			safeCode: "23505",
		});
		expect(JSON.parse(lines[1] as string)).toMatchObject({
			component: "month-close",
			safeCode: "MONTH_CLOSE_SOMETHING_NEW",
		});
	});

	it("describeErrorForLog keeps only the error name and a code-shaped value", () => {
		expect(describeErrorForLog(sensitiveDbError())).toEqual({
			errorName: "Error",
			safeCode: "23505",
		});
		expect(describeErrorForLog("plain string " + AMOUNT)).toEqual({
			errorName: "NonError",
			safeCode: null,
		});
		const odd = Object.assign(new Error("x"), {
			name: `Bad ${AMOUNT}`,
			code: `has space ${MERCHANT}`,
		});
		expect(describeErrorForLog(odd)).toEqual({
			errorName: "UnknownError",
			safeCode: null,
		});
	});
});
