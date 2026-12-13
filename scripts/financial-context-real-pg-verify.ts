import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { setServerClockForTest } from "../src/credit-cards/clock.ts";
import { createContextFact } from "../src/financial-context/service.ts";
import { createIncomeEntitlement } from "../src/income/entitlements.ts";
import { createIncomeReceipt } from "../src/income/receipts.ts";
import { createIncomeSource } from "../src/income/sources.ts";
import { createLedgerAccount } from "../src/ledger/accounts.ts";

/**
 * S3: a confirmed income end raced against money recorded after that end, on two
 * real PostgreSQL connections. PGlite has one connection and cannot show this.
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
const ROUNDS = 10;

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

setServerClockForTest(() => new Date("2027-03-15T09:00:00Z"));
const pools = [0, 1].map(() => new pg.Pool({ connectionString: url }));
// biome-ignore lint/suspicious/noExplicitAny: cross-driver drizzle client
const [first, second] = pools.map((p) => drizzle(p) as any);

const USER = crypto.randomUUID();
await admin.query(
	"insert into users (id, display_name, currency, timezone, auth_initialized_at) values ($1,'U','TRY','Europe/Istanbul',now())",
	[USER],
);
const account = (code: string, accountType: "INCOME" | "ASSET") =>
	createLedgerAccount({
		db: first,
		userId: USER,
		code,
		name: code,
		accountType,
	});
const incomeAccount = await account("INC", "INCOME");
const cash = await account("CASH", "ASSET");

async function waiters(count: number) {
	for (let tries = 0; ; tries++) {
		const waiting = await admin.query(
			// pg_locks is live; pg_stat_activity is frozen inside a transaction.
			"select count(distinct pid)::int as n from pg_locks where not granted",
		);
		if (waiting.rows[0].n >= count) return;
		if (tries > 500) throw new Error("competitors never queued");
		await new Promise((done) => setTimeout(done, 10));
	}
}

/**
 * Holds the income source row, starts the two writes one after the other so that
 * the queue order is the one asked for, then releases them.
 */
async function race(
	sourceId: string,
	tasks: (() => Promise<unknown>)[],
): Promise<string[]> {
	await admin.query("BEGIN");
	await admin.query("SELECT id FROM income_sources WHERE id = $1 FOR UPDATE", [
		sourceId,
	]);
	const running: Promise<unknown>[] = [];
	for (const task of tasks) {
		const started = task();
		started.catch(() => {});
		running.push(started);
		await waiters(running.length);
	}
	await admin.query("COMMIT");
	const settled = await Promise.allSettled(running);
	return settled.map((s) =>
		s.status === "fulfilled"
			? "OK"
			: ((s.reason as { code?: string }).code ?? String(s.reason)),
	);
}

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

const MONEY = [
	{
		name: "receipt",
		write: (sourceId: string, key: string) =>
			createIncomeReceipt({
				db: first,
				userId: USER,
				sourceId,
				idempotencyKey: key,
				receivedAt: new Date("2027-03-12T09:00:00Z"),
				amount: "100.00",
				destinationAccountId: cash.id,
				provenance: { type: "VERIFY", ref: key },
			}),
	},
	{
		name: "expected income",
		write: (sourceId: string, key: string) =>
			createIncomeEntitlement({
				db: first,
				userId: USER,
				sourceId,
				idempotencyKey: key,
				periodMonth: "2027-04-01",
				occurredAt: new Date("2027-03-10T09:00:00Z"),
				amount: "100.00",
				provenance: { type: "VERIFY", ref: key },
			}),
	},
];

let n = 0;
for (const money of MONEY) {
	const outcomes: Record<"money" | "end", Set<string>> = {
		money: new Set(),
		end: new Set(),
	};
	for (let round = 0; round < ROUNDS; round++) {
		n++;
		const source = await createIncomeSource({
			db: first,
			userId: USER,
			code: `RACE${n}`,
			name: `Race ${n}`,
			nature: "REGULAR",
			referenceMethod: "FIXED_MONTHLY",
			expectedMonthlyAmount: "100.00",
			incomeLedgerAccountId: incomeAccount.id,
			activeFrom: "2027-01-01",
		});
		const writeMoney = () => money.write(source.id, `money-${source.id}`);
		const writeEnd = () =>
			createContextFact(second, USER, {
				dimension: "INCOME_END",
				incomeSourceId: source.id,
				state: "PLANNED",
				certainty: "CONFIRMED",
				effectiveDate: "2027-02-28",
				idempotencyKey: `end-${source.id}`,
			});
		const moneyFirst = round % 2 === 0;
		const got = await race(
			source.id,
			moneyFirst ? [writeMoney, writeEnd] : [writeEnd, writeMoney],
		);
		outcomes[moneyFirst ? "money" : "end"].add(got.join("+"));
	}
	eq(
		[...outcomes.money],
		["OK+CONTEXT_CONFLICTS_WITH_INCOME"],
		`${money.name} first: the end after it is refused`,
	);
	eq(
		[...outcomes.end],
		["OK+INCOME_INVALID_INPUT"],
		`end first: the ${money.name} after it is refused`,
	);
}

await Promise.all(pools.map((p) => p.end()));
await admin.end();
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
