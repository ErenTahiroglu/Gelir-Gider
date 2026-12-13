import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import {
	createBasicLivingTarget,
	updateBasicLivingTarget,
} from "../src/budget/basic-living-config-v2.ts";
import { classifyGoalPurpose } from "../src/budget/goal-purpose-v2.ts";
import { createLedgerAccount } from "../src/ledger/accounts.ts";
import { createProductLedgerAccount } from "../src/ledger/product-accounts.ts";
import {
	createMidasAccount,
	ensureCoreEmergencyFundBucket,
	ensureMidasSingletonBucketInTransaction,
} from "../src/midas/service.ts";
import {
	createShortTermGoal,
	updateShortTermGoal,
} from "../src/short-term-goals/service.ts";
import { setServerClockForTest } from "../src/credit-cards/clock.ts";

// The synthetic history below ends here; card writes may not be later.
setServerClockForTest(() => new Date("2027-03-15T09:00:00Z"));

/**
 * S1a owner setup writes raced on two real PostgreSQL connections. PGlite has
 * one connection and cannot show these races.
 *
 * NON-PRODUCTION. It drops the single-owner constraints and inserts test users,
 * so it refuses any database that is not on the local host.
 */
const url =
	process.env.DATABASE_URL ||
	"postgresql://test:test@127.0.0.1:5432/gelirgider_test";
const migDir = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"migrations",
);
const ROUNDS = 25;

if (!["127.0.0.1", "localhost"].includes(new URL(url).hostname)) {
	console.error("Refusing to run: DATABASE_URL must point to localhost.");
	process.exit(1);
}

const admin = new pg.Client({
	connectionString: url,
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

const migrated = await admin.query(
	"select to_regclass('public.users') is not null as ok",
);
if (!migrated.rows[0].ok) {
	const journal = JSON.parse(
		readFileSync(path.join(migDir, "meta/_journal.json"), "utf8"),
	) as { entries: { tag: string }[] };
	for (const entry of journal.entries) {
		const raw = readFileSync(path.join(migDir, `${entry.tag}.sql`), "utf8");
		for (const chunk of raw.split(/-->\s*statement-breakpoint/)) {
			if (chunk.trim()) await admin.query(chunk.trim());
		}
	}
}
await admin.query(
	"ALTER TABLE users DROP CONSTRAINT IF EXISTS users_singleton_key_check",
);
await admin.query(
	"ALTER TABLE users DROP CONSTRAINT IF EXISTS users_singleton_key_unique",
);

const pools = [0, 1].map(() => new pg.Pool({ connectionString: url }));
// biome-ignore lint/suspicious/noExplicitAny: cross-driver drizzle client
const [first, second] = pools.map((p) => drizzle(p) as any);
const code = (reason: unknown) => {
	const e = reason as { code?: string; cause?: { code?: string } };
	return e.code ?? e.cause?.code ?? "unknown";
};
/**
 * Holds writes on `table` (reads stay open) until both competitors are queued
 * behind the lock, then releases them together.
 */
async function race<T>(
	table:
		| "ledger_accounts"
		| "midas_accounts"
		| "midas_buckets"
		| "short_term_goals"
		| "budget_v2_basic_living_config_revisions",
	start: () => Promise<T>[],
): Promise<PromiseSettledResult<T>[]> {
	await admin.query("BEGIN");
	await admin.query(`LOCK TABLE ${table} IN EXCLUSIVE MODE`);
	const settled = Promise.allSettled(start());
	for (let tries = 0; ; tries++) {
		const waiting = await admin.query(
			"select count(*)::int as n from pg_locks where not granted and database = (select oid from pg_database where datname = current_database())",
		);
		if (waiting.rows[0].n >= 2) break;
		if (tries > 500) throw new Error(`competitors never queued on ${table}`);
		await new Promise((done) => setTimeout(done, 5));
	}
	await admin.query("COMMIT");
	return settled;
}

// Row-lock race with a fixed queue order: each competitor is started only after
// the one before it is waiting, so each side gets the goal row first by choice.
async function goalRowRace<T>(
	goalId: string,
	tasks: (() => Promise<T>)[],
): Promise<PromiseSettledResult<T>[]> {
	await admin.query("BEGIN");
	await admin.query(
		"SELECT id FROM short_term_goals WHERE id = $1 FOR UPDATE",
		[goalId],
	);
	const started: Promise<PromiseSettledResult<T>>[] = [];
	for (const task of tasks) {
		started.push(
			task().then(
				(value) => ({ status: "fulfilled" as const, value }),
				(reason) => ({ status: "rejected" as const, reason }),
			),
		);
		for (let tries = 0; ; tries++) {
			const waiting = await admin.query(
				"select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
			);
			if (waiting.rows[0].n >= started.length) break;
			if (tries > 500) throw new Error("competitor never queued on goal row");
			await new Promise((done) => setTimeout(done, 5));
		}
	}
	await admin.query("COMMIT");
	return Promise.all(started);
}

const bucketOutcomes = new Set<string>();
// The in-place asset-account creation on the Midas card, submitted twice.
const provisionOutcomes = new Set<string>();
// Classifying a goal as date-bound against removing its target date: exactly
// one of the two may commit, whichever takes the goal row lock first.
const dateRuleOutcomes = new Set<string>();
const linkOutcomes = new Set<string>();
// The other two callers of the shared singleton helper: the Midas setup route
// (PENDING_LONG_TERM) and Month Close (MEDIUM_TERM_RESERVE).
const helperOutcomes = new Set<string>();
const targetOutcomes = new Set<string>();

for (let i = 0; i < ROUNDS; i++) {
	const userId = crypto.randomUUID();
	await admin.query(
		"insert into users (id, display_name, currency, timezone, auth_initialized_at) values ($1,'U','TRY','Europe/Istanbul',now())",
		[userId],
	);
	const ledger = await createLedgerAccount({
		db: first,
		userId,
		code: "MIDAS_CASH",
		name: "Midas",
		accountType: "ASSET",
	});
	const provisioned = await race("ledger_accounts", () =>
		[first, second].map((db) =>
			createProductLedgerAccount({
				db,
				userId,
				code: "VAKIF_1A2B3C4D",
				name: "Vakıf",
				accountType: "ASSET",
			}),
		),
	);
	const made = provisioned.flatMap((r) =>
		r.status === "fulfilled" ? [r.value] : [],
	);
	provisionOutcomes.add(
		made.length === 2 &&
			made[0]?.account.id === made[1]?.account.id &&
			made.filter((m) => m.idempotentReplay).length === 1
			? "one-account"
			: provisioned
					.map((r) => (r.status === "fulfilled" ? "ok" : code(r.reason)))
					.join("+"),
	);

	// A double submit of the link request.
	const links = await race("midas_accounts", () =>
		[first, second].map((db) =>
			createMidasAccount({ db, userId, ledgerAccountId: ledger.id }),
		),
	);
	const linked = links.flatMap((r) =>
		r.status === "fulfilled" ? [r.value] : [],
	);
	linkOutcomes.add(
		linked.length === 2 && linked[0]?.id === linked[1]?.id
			? "one-account"
			: links
					.map((r) => (r.status === "fulfilled" ? "ok" : code(r.reason)))
					.join("+"),
	);
	const account = linked[0];
	if (!account) throw new Error("no Midas account");

	for (let n = 0; n < 4; n++) {
		const goal = await createShortTermGoal({
			db: first,
			userId,
			midasAccountId: account.id,
			name: `Goal ${n}`,
			fundingTarget: "100.00",
			targetDate: "2030-01-01",
			occurredAt: new Date("2027-03-01T09:00:00Z"),
			idempotencyKey: `goal-${n}`,
		});
		const tasks = [
				() =>
					classifyGoalPurpose({
						db: first,
						userId,
						goalId: goal.goalId,
						purpose: "DATE_BOUND_NECESSARY_PURCHASE",
						requireTargetDateForDateBound: true,
						idempotencyKey: `purpose-${n}`,
					}),
				() =>
					updateShortTermGoal({
						db: second,
						userId,
						goalId: goal.goalId,
						expectedRevisionNo: 1,
						targetDate: null,
						occurredAt: new Date("2027-03-02T09:00:00Z"),
						idempotencyKey: `undate-${n}`,
					}),
			];
		// Alternate which side queues first.
		const results = await goalRowRace<unknown>(
			goal.goalId,
			n % 2 ? tasks.reverse() : tasks,
		);
		const failed = results.flatMap((r) =>
			r.status === "rejected" ? [code(r.reason)] : [],
		);
		dateRuleOutcomes.add(
			failed.length === 1 && failed[0]?.endsWith("TARGET_DATE_REQUIRED")
				? failed[0]
				: `${2 - failed.length}-committed:${failed.join("+")}`,
		);
	}

	for (const [bucketType, name] of [
		["PENDING_LONG_TERM", "Pending Long-Term Investment"],
		["MEDIUM_TERM_RESERVE", "Medium Term Reserve"],
	] as const) {
		const results = await race("midas_buckets", () =>
			[first, second].map((db) =>
				// biome-ignore lint/suspicious/noExplicitAny: driver transaction
				db.transaction((tx: any) =>
					ensureMidasSingletonBucketInTransaction({
						tx,
						userId,
						midasAccountId: account.id,
						bucketType,
						code: bucketType,
						name,
					}),
				),
			),
		);
		const rows = results.flatMap((r) =>
			r.status === "fulfilled" ? [r.value as { id: string }] : [],
		);
		helperOutcomes.add(
			rows.length === 2 && rows[0]?.id === rows[1]?.id
				? "one-bucket"
				: results
						.map((r) => (r.status === "fulfilled" ? "ok" : code(r.reason)))
						.sort()
						.join("+"),
		);
	}

	const buckets = await race("midas_buckets", () =>
		[first, second].map((db) =>
			ensureCoreEmergencyFundBucket({
				db,
				userId,
				midasAccountId: account.id,
			}),
		),
	);
	const ids = new Set(
		buckets.map((r) =>
			r.status === "fulfilled" ? r.value.id : code(r.reason),
		),
	);
	bucketOutcomes.add(
		buckets.every((r) => r.status === "fulfilled") && ids.size === 1
			? "one-bucket"
			: [...ids].join("+"),
	);

	const targets = await race("budget_v2_basic_living_config_revisions", () =>
		[first, second].map((db, n) =>
			createBasicLivingTarget({
				db,
				userId,
				effectivePeriodMonth: "2027-03",
				monthlyTargetAmount: "1.00",
				currency: "TRY",
				sourceKind: "USER_APPROVED",
				idempotencyKey: `k${n}`,
			}),
		),
	);
	targetOutcomes.add(
		targets
			.map((r) => (r.status === "fulfilled" ? "ok" : code(r.reason)))
			.sort()
			.join("+"),
	);

	// Two tabs updating the same revision at once.
	const updates = await race("budget_v2_basic_living_config_revisions", () =>
		[first, second].map((db, n) =>
			updateBasicLivingTarget({
				db,
				userId,
				effectivePeriodMonth: "2027-03",
				monthlyTargetAmount: "2.00",
				currency: "TRY",
				sourceKind: "USER_APPROVED",
				expectedRevisionNo: 1,
				idempotencyKey: `u${n}`,
			}),
		),
	);
	targetOutcomes.add(
		updates
			.map((r) => (r.status === "fulfilled" ? "ok" : code(r.reason)))
			.sort()
			.join("+"),
	);
}

// A bucket of ANOTHER type already holds the code: a domain error, not a raw
// unique violation and not a silent success.
const clashUser = crypto.randomUUID();
await admin.query(
	"insert into users (id, display_name, currency, timezone, auth_initialized_at) values ($1,'U','TRY','Europe/Istanbul',now())",
	[clashUser],
);
const clashLedger = await createLedgerAccount({
	db: first,
	userId: clashUser,
	code: "MIDAS_CASH",
	name: "Midas",
	accountType: "ASSET",
});
const clashAccount = await createMidasAccount({
	db: first,
	userId: clashUser,
	ledgerAccountId: clashLedger.id,
});
await admin.query(
	"insert into midas_buckets (user_id, midas_account_id, code, name, bucket_type) values ($1,$2,'INCOME_BUFFER','x','SHORT_TERM_GOAL')",
	[clashUser, clashAccount.id],
);
const clash = await first
	// biome-ignore lint/suspicious/noExplicitAny: driver transaction
	.transaction((tx: any) =>
		ensureMidasSingletonBucketInTransaction({
			tx,
			userId: clashUser,
			midasAccountId: clashAccount.id,
			bucketType: "INCOME_BUFFER",
			code: "INCOME_BUFFER",
			name: "Income Buffer",
		}),
	)
	.then(
		() => "ok",
		(err: unknown) => code(err),
	);

await Promise.all(pools.map((p) => p.end()));
await admin.end();

// The loser is either seen by the domain (revision conflict) or hits a unique
// index (23505), on which the route retries once. Never two winners.
const targetsOk = [...targetOutcomes].every(
	(o) => o === "23505+ok" || o === "BUDGET_REVISION_CONFLICT+ok",
);
const bucketsOk = [...bucketOutcomes].join() === "one-bucket";
console.log(
	`${bucketsOk ? "PASS" : "FAIL"}: concurrent emergency bucket -> ${[...bucketOutcomes].join(", ")}`,
);
const provisionOk = [...provisionOutcomes].join() === "one-account";
console.log(
	`${provisionOk ? "PASS" : "FAIL"}: concurrent asset account -> ${[...provisionOutcomes].join(", ")}`,
);
// Each guard must have been the rejecting one at least once, and nothing else.
const dateRuleOk =
	[...dateRuleOutcomes].sort().join() ===
	"BUDGET_GOAL_TARGET_DATE_REQUIRED,SHORT_TERM_GOAL_TARGET_DATE_REQUIRED";
console.log(
	`${dateRuleOk ? "PASS" : "FAIL"}: concurrent date-bound vs date removal -> ${[...dateRuleOutcomes].join(", ")}`,
);
const linkOk = [...linkOutcomes].join() === "one-account";
const helperOk = [...helperOutcomes].join() === "one-bucket";
const clashOk = clash === "MIDAS_INVALID_STATE";
console.log(
	`${linkOk ? "PASS" : "FAIL"}: concurrent Midas link -> ${[...linkOutcomes].join(", ")}`,
);
console.log(
	`${helperOk ? "PASS" : "FAIL"}: concurrent singleton helper -> ${[...helperOutcomes].join(", ")}`,
);
console.log(`${clashOk ? "PASS" : "FAIL"}: code held by another type -> ${clash}`);
console.log(
	`${targetsOk ? "PASS" : "FAIL"}: concurrent target writes -> ${[...targetOutcomes].join(", ")}`,
);
process.exit(
	bucketsOk && targetsOk && linkOk && helperOk && clashOk && provisionOk && dateRuleOk
		? 0
		: 1,
);
