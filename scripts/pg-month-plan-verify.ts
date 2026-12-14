/**
 * The owner-entered V3 month plan (D-6): two ceilings per month, append-only,
 * never for a past month. Real services and database guards, on PGlite or with
 * --real on a local PostgreSQL. The dates are far ahead, because the database
 * guard compares with its own clock.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-month-plan-verify.ts [--real]
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzleNode } from "drizzle-orm/node-postgres";
import { drizzle as drizzleLite } from "drizzle-orm/pglite";
import pgDriver from "pg";
import { setServerClockForTest } from "../src/credit-cards/clock.ts";
import {
	getMonthPlan,
	monthPlanAsOf,
	saveMonthPlan,
	voidMonthPlan,
} from "../src/month-plan/service.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migDir = path.join(root, "migrations");

let now = new Date("2090-06-10T09:00:00Z");
let pass = 0;
let fail = 0;
const eq = (a: unknown, b: unknown, name: string) => {
	const ok = JSON.stringify(a) === JSON.stringify(b);
	if (ok) pass++;
	else fail++;
	console.log(
		`  ${ok ? "✓" : "✗"} ${name}${ok ? "" : ` got ${JSON.stringify(a)}`}`,
	);
};
const codeOf = async (work: () => Promise<unknown>) => {
	try {
		await work();
		return "OK";
	} catch (err) {
		return (err as { code?: string }).code ?? "ERROR";
	}
};
const rejected = async (work: () => Promise<unknown>) => {
	try {
		await work();
		return false;
	} catch {
		return true;
	}
};

const journal = JSON.parse(
	readFileSync(path.join(migDir, "meta/_journal.json"), "utf8"),
) as { entries: { tag: string }[] };
const REAL = process.argv.includes("--real");

/** One connection for raw SQL and the database the services use. */
async function open() {
	if (!REAL) {
		const lite = new PGlite();
		return {
			raw: {
				query: <T>(sql: string, params?: unknown[]) =>
					lite.query<T>(sql, params),
				exec: (sql: string) => lite.exec(sql),
			},
			// biome-ignore lint/suspicious/noExplicitAny: cross-driver drizzle client
			db: drizzleLite(lite as any) as any,
			close: () => lite.close(),
		};
	}
	const url = new URL(
		process.env.DATABASE_URL ||
			"postgresql://test:test@127.0.0.1:5432/gelirgider_test",
	);
	if (!["127.0.0.1", "localhost"].includes(url.hostname)) {
		console.error("Refusing to run: DATABASE_URL must point to localhost.");
		process.exit(1);
	}
	const admin = new pgDriver.Client({
		connectionString: url.href,
		connectionTimeoutMillis: 2000,
	});
	try {
		await admin.connect();
	} catch {
		if (process.env.CI) {
			console.error("Fatal: PostgreSQL service is not reachable in CI");
			process.exit(1);
		}
		console.log("[INFO] Real PostgreSQL not reachable. Skipping locally.");
		process.exit(0);
	}
	const name = `month_plan_verify_${process.pid}`;
	await admin.query(`drop database if exists ${name}`);
	await admin.query(`create database ${name}`);
	await admin.end();
	url.pathname = `/${name}`;
	const client = new pgDriver.Client({ connectionString: url.href });
	await client.connect();
	const pool = new pgDriver.Pool({ connectionString: url.href });
	return {
		raw: {
			query: <T>(sql: string, params?: unknown[]) =>
				client.query(sql, params) as unknown as Promise<{ rows: T[] }>,
			exec: (sql: string) => client.query(sql),
		},
		// biome-ignore lint/suspicious/noExplicitAny: cross-driver drizzle client
		db: drizzleNode(pool) as any,
		close: async () => {
			await pool.end();
			await client.end();
		},
	};
}
const { raw: pg, db, close } = await open();
await pg.query("SET timezone='UTC'");
for (const entry of journal.entries) {
	const sqlText = readFileSync(path.join(migDir, `${entry.tag}.sql`), "utf8");
	for (const chunk of sqlText.split(/-->\s*statement-breakpoint/)) {
		if (chunk.trim()) await pg.exec(chunk.trim());
	}
}
setServerClockForTest(() => now);

const USER = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
await pg.query(
	"insert into users (id, display_name, currency, timezone, auth_initialized_at) values ($1,'U','TRY','Europe/Istanbul',now())",
	[USER],
);
const key = () => crypto.randomUUID();
const save = (
	month: string,
	mandatoryCeiling: string,
	discretionaryCeiling: string,
	expectedRevisionNo: number,
	idempotencyKey = key(),
) =>
	saveMonthPlan(db, USER, {
		month,
		mandatoryCeiling,
		discretionaryCeiling,
		expectedRevisionNo,
		idempotencyKey,
	});
const remove = (
	month: string,
	expectedRevisionNo: number,
	idempotencyKey = key(),
) =>
	voidMonthPlan(db, USER, { month, expectedRevisionNo, idempotencyKey });
type View = Awaited<ReturnType<typeof getMonthPlan>>;
const brief = (view: View) => [
	view.month,
	view.editable,
	view.revisionNo,
	view.plan
		? [view.plan.mandatoryCeiling, view.plan.discretionaryCeiling]
		: null,
];
const rowCount = async () =>
	(
		await pg.query<{ n: number }>(
			"select count(*)::int as n from budget_v3_plan_revisions",
		)
	).rows[0]?.n;
/** The database clock, between two writes. */
const dbNow = async () => {
	await new Promise((resolve) => setTimeout(resolve, 15));
	const { rows } = await pg.query<{ at: string | Date }>(
		"select clock_timestamp() as at",
	);
	await new Promise((resolve) => setTimeout(resolve, 15));
	return new Date(rows[0]?.at as string);
};

console.log("-- an empty month");
eq(
	brief(await getMonthPlan(db, USER, "2090-06")),
	["2090-06", true, 0, null],
	"nothing is invented for a month without a plan",
);
now = new Date("2090-06-30T22:00:00Z");
eq(
	(await getMonthPlan(db, USER)).month,
	"2090-07",
	"the default month is the Istanbul month",
);
now = new Date("2090-06-10T09:00:00Z");

console.log("-- create, replay, change, remove");
const beforeAny = await dbNow();
const firstKey = key();
const created = await save("2090-06", "1000", "250.5", 0, firstKey);
eq(
	[brief(created), created.idempotentReplay],
	[["2090-06", true, 1, ["1000.00", "250.50"]], false],
	"the first plan is revision 1",
);
const afterFirst = await dbNow();
const again = await save("2090-06", "1000", "250.5", 0, firstKey);
eq(
	[brief(again), again.idempotentReplay, await rowCount()],
	[["2090-06", true, 1, ["1000.00", "250.50"]], true, 1],
	"the same request writes once",
);
eq(
	await codeOf(() => save("2090-06", "999", "250.5", 0, firstKey)),
	"MONTH_PLAN_IDEMPOTENCY_CONFLICT",
	"a key cannot carry other numbers",
);
eq(
	await codeOf(() => save("2090-06", "900", "200", 0)),
	"MONTH_PLAN_REVISION_CONFLICT",
	"a stale form cannot overwrite",
);
eq(
	brief(await save("2090-06", "1200", "0", 1)),
	["2090-06", true, 2, ["1200.00", "0.00"]],
	"a change adds a revision",
);
const afterSecond = await dbNow();
eq(
	brief(await remove("2090-06", 2)),
	["2090-06", true, 3, null],
	"removing keeps the revision number",
);
const afterVoid = await dbNow();
eq(
	(
		await pg.query<{ m: string }>(
			"select mandatory_ceiling::text as m from budget_v3_plan_revisions where revision_no = 3",
		)
	).rows[0]?.m,
	"1200.00",
	"the removal records what it removed",
);
eq(
	await codeOf(() => remove("2090-06", 3)),
	"MONTH_PLAN_NOT_FOUND",
	"there is nothing left to remove",
);
eq(
	await codeOf(() => save("2090-06", "1", "1", 0)),
	"MONTH_PLAN_REVISION_CONFLICT",
	"a form older than the removal cannot bring a plan back",
);
eq(
	brief(await save("2090-06", "800", "100", 3)),
	["2090-06", true, 4, ["800.00", "100.00"]],
	"a new plan continues the chain",
);

console.log("-- the plan as of a time");
const asOf = async (instant: Date) => {
	const plan = await db.transaction((tx: never) =>
		monthPlanAsOf(tx, USER, "2090-06", instant),
	);
	return plan ? [plan.revisionNo, plan.mandatoryCeiling] : null;
};
eq(
	[
		await asOf(beforeAny),
		await asOf(afterFirst),
		await asOf(afterSecond),
		await asOf(afterVoid),
		await asOf(new Date("2100-01-01T00:00:00Z")),
	],
	[null, [1, "1000.00"], [2, "1200.00"], null, [4, "800.00"]],
	"each time sees the revision in force then",
);

console.log("-- which months may change");
eq(
	await codeOf(() => save("2090-05", "1", "1", 0)),
	"MONTH_PLAN_MONTH_NOT_EDITABLE",
	"not a past month",
);
eq(
	await codeOf(() => save("2091-07", "1", "1", 0)),
	"MONTH_PLAN_MONTH_NOT_EDITABLE",
	"not more than 12 months ahead",
);
eq(
	await codeOf(() => save("2091-06", "1", "1", 0)),
	"OK",
	"the 12th month ahead is allowed",
);
now = new Date("2090-07-01T09:00:00Z");
eq(
	brief(await getMonthPlan(db, USER, "2090-06")),
	["2090-06", false, 4, ["800.00", "100.00"]],
	"a past plan stays readable",
);
eq(
	await codeOf(() => remove("2090-06", 4)),
	"MONTH_PLAN_MONTH_NOT_EDITABLE",
	"and cannot be removed",
);
eq(
	(await save("2090-06", "1000", "250.5", 0, firstKey)).idempotentReplay,
	true,
	"a late retry of a stored request still answers",
);

console.log("-- input");
for (const [month, mandatory, discretionary, name] of [
	["2090-13", "1", "1", "no 13th month"],
	["2090-7", "1", "1", "the month has two digits"],
	["2090-07", "-1", "1", "no negative ceiling"],
	["2090-07", "1", "abc", "a ceiling is money"],
] as const) {
	eq(
		await codeOf(() => save(month, mandatory, discretionary, 0)),
		"MONTH_PLAN_INVALID_INPUT",
		name,
	);
}

console.log("-- two writers at once");
const results = await Promise.allSettled([
	save("2090-08", "10", "10", 0),
	save("2090-08", "20", "20", 0),
]);
eq(
	results.map((r) => r.status).sort(),
	["fulfilled", "rejected"],
	"one wins and one is told to reload",
);

console.log("-- the database refuses what the service refuses");
const insert = (
	month: string,
	revisionNo: number,
	operation: string,
	createdAt = "now()",
) =>
	pg.query(
		`insert into budget_v3_plan_revisions (user_id, period_month, revision_no, operation, mandatory_ceiling, discretionary_ceiling, idempotency_key, revision_fingerprint, created_at) values ($1,$2,$3,$4,1,1,$5,$6,${createdAt})`,
		[USER, month, revisionNo, operation, key(), "0".repeat(64)],
	);
eq(
	[
		await rejected(() =>
			pg.query("update budget_v3_plan_revisions set mandatory_ceiling = 1"),
		),
		await rejected(() => pg.query("delete from budget_v3_plan_revisions")),
	],
	[true, true],
	"history cannot be edited",
);
eq(
	[
		await rejected(() => insert("2090-09-01", 2, "CREATE")),
		await rejected(() => insert("2090-09-01", 1, "UPDATE")),
		await rejected(() => insert("2090-08-01", 2, "CREATE")),
		await rejected(() => insert("2090-06-01", 6, "UPDATE")),
	],
	[true, true, true, true],
	"the chain has no gap, no false start and no second live plan",
);
eq(
	[
		await rejected(() => insert("2020-01-01", 1, "CREATE")),
		await rejected(() => insert("2090-09-02", 1, "CREATE")),
	],
	[true, true],
	"no past month, and only the first day names a month",
);
await insert("2090-09-01", 1, "CREATE", "'2000-01-01'");
eq(
	(
		await pg.query<{ ok: boolean }>(
			"select created_at > now() - interval '1 hour' as ok from budget_v3_plan_revisions where period_month = '2090-09-01'",
		)
	).rows[0]?.ok,
	true,
	"the time of a revision cannot be chosen",
);

console.log(`\n${pass} passed, ${fail} failed`);
await close();
process.exit(fail ? 1 : 0);
