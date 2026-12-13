import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { recordCreditCardPurchase } from "../src/credit-cards/purchases.ts";
import {
	createCreditCard,
	createCreditCardStatement,
} from "../src/credit-cards/service.ts";
import { reconcileStatement } from "../src/credit-cards/statement-reconciliation.ts";
import { createLedgerAccount } from "../src/ledger/accounts.ts";
import { createMidasAccount } from "../src/midas/service.ts";

/**
 * Two statements claim the same purchase on two real PostgreSQL connections.
 * PGlite has one connection and cannot show this race.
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

const pools = [0, 1].map(() => new pg.Pool({ connectionString: url }));
// biome-ignore lint/suspicious/noExplicitAny: cross-driver drizzle client
const [first, second] = pools.map((p) => drizzle(p) as any);
const at = (iso: string) => new Date(iso);

const outcomes = new Set<string>();
for (let round = 0; round < ROUNDS; round++) {
	const userId = randomUUID();
	await admin.query(
		"insert into users (id, display_name, currency, timezone, auth_initialized_at) values ($1, 'U', 'TRY', 'Europe/Istanbul', now())",
		[userId],
	);
	const ledger = await createLedgerAccount({
		db: first,
		userId,
		code: "MIDAS_CASH",
		name: "Midas",
		accountType: "ASSET",
	});
	const midas = await createMidasAccount({
		db: first,
		userId,
		ledgerAccountId: ledger.id,
	});
	const { cardId } = await createCreditCard({
		db: first,
		userId,
		code: "CARD",
		displayName: "Test Card",
		issuer: "Test Bank",
		statementDay: 25,
		dueDay: 5,
		creditLimit: "50000.00",
		occurredAt: at("2026-08-01T09:00:00Z"),
		idempotencyKey: "card",
	});
	const { eventId } = await recordCreditCardPurchase({
		db: first,
		userId,
		cardId,
		amount: "100.00",
		purchaseCategory: "DISCRETIONARY_SPEND",
		merchant: "Shop",
		occurredAt: at("2026-09-02T09:00:00Z"),
		idempotencyKey: "buy",
	});
	const statements = [];
	for (const cycleMonth of ["2026-09", "2026-10"]) {
		statements.push(
			await createCreditCardStatement({
				db: first,
				userId,
				midasAccountId: midas.id,
				cardId,
				cycleMonth,
				statementAmount: "100.00",
				reservePlacement: "OUTSIDE_MIDAS",
				occurredAt: at(`${cycleMonth}-25T09:00:00Z`),
				idempotencyKey: cycleMonth,
			}),
		);
	}
	const claim = (db: typeof first, i: number) =>
		reconcileStatement({
			db,
			userId,
			statementId: statements[i]?.statementId as string,
			statementRevisionId: statements[i]?.revisionId as string,
			idempotencyKey: `claim-${i}`,
			components: [
				{
					componentType: "PURCHASE",
					amount: "100.00",
					ownership: "PERSONAL",
					purchaseEventId: eventId,
				},
			],
		});

	// Hold component inserts until both claims are waiting, then release them.
	await admin.query("BEGIN");
	await admin.query(
		"LOCK TABLE credit_card_statement_reconciliation_components IN EXCLUSIVE MODE",
	);
	const settled = Promise.allSettled([claim(first, 0), claim(second, 1)]);
	for (let tries = 0; ; tries++) {
		const waiting = await admin.query(
			"select count(*)::int as n from pg_locks l join pg_stat_activity a on a.pid = l.pid where not l.granted and a.datname = current_database()",
		);
		if (waiting.rows[0].n >= 2) break;
		if (tries > 1000) throw new Error("competitors never queued");
		await new Promise((done) => setTimeout(done, 5));
	}
	await admin.query("COMMIT");
	outcomes.add(
		(await settled)
			.map((r) =>
				r.status === "fulfilled" ? "committed" : (r.reason as { code: string }).code,
			)
			.sort()
			.join("+"),
	);
}

await Promise.all(pools.map((p) => p.end()));
await admin.end();

const ok =
	[...outcomes].join() ===
	"CREDIT_CARD_STATEMENT_RECONCILIATION_OVERALLOCATED+committed";
console.log(
	`${ok ? "PASS" : "FAIL"}: concurrent claims on one purchase -> ${[...outcomes].join(", ")}`,
);
process.exit(ok ? 0 : 1);
