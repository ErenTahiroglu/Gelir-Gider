import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import {
	createBasicLivingTarget,
	updateBasicLivingTarget,
} from "../src/budget/basic-living-config-v2.ts";
import { createLedgerAccount } from "../src/ledger/accounts.ts";
import {
	createMidasAccount,
	ensureCoreEmergencyFundBucket,
} from "../src/midas/service.ts";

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
	table: "midas_buckets" | "budget_v2_basic_living_config_revisions",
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

const bucketOutcomes = new Set<string>();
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
	const account = await createMidasAccount({
		db: first,
		userId,
		ledgerAccountId: ledger.id,
	});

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
console.log(
	`${targetsOk ? "PASS" : "FAIL"}: concurrent target writes -> ${[...targetOutcomes].join(", ")}`,
);
process.exit(bucketsOk && targetsOk ? 0 : 1);
