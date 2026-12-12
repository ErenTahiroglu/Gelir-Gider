import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import {
	createBasicLivingTarget,
	getBasicLivingConfigRevisionByKey,
	getLatestBasicLivingConfigRevision,
	updateBasicLivingTarget,
} from "../src/budget/basic-living-config-v2.ts";
import { resolveBudgetV2LiveSnapshot } from "../src/budget/live-resolver-v2.ts";
import { setDatabaseFactoryOverrideForTest } from "../src/db/client.ts";
import { createLedgerAccount } from "../src/ledger/accounts.ts";
import {
	createMidasAccount,
	ensureCoreEmergencyFundBucket,
} from "../src/midas/service.ts";
import { materializeAllActiveBudgetThresholdEventsInTransaction } from "../src/notifications/events.ts";

/**
 * S1a setup prerequisites on a disposable in-memory PGlite at head schema.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-setup-prerequisites-verify.ts
 *
 * Proves: the two owner setup writes persist, are idempotent and user-scoped,
 * remove exactly the two resolver prerequisites, and create no journal,
 * transfer, V2 plan, trigger, checkpoint request or notification row.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migDir = path.join(root, "migrations");

let pass = 0;
let fail = 0;
const eq = (a: unknown, b: unknown, name: string) => {
	if (JSON.stringify(a) === JSON.stringify(b)) {
		pass++;
		console.log(`  ✓ ${name}`);
	} else {
		fail++;
		console.log(
			`  ✗ ${name} got ${JSON.stringify(a)} expected ${JSON.stringify(b)}`,
		);
	}
};
const rejects = async (run: () => Promise<unknown>) => {
	try {
		await run();
		return "OK";
	} catch (e) {
		return (e as { code?: string }).code ?? (e as Error).message;
	}
};

const A = "11111111-aaaa-4aaa-8aaa-111111111111";
const B = "22222222-bbbb-4bbb-8bbb-222222222222";
const NOW = new Date("2027-03-15T09:00:00Z");

const pg = new PGlite();
await pg.query("SET timezone='UTC'");
const journal = JSON.parse(
	readFileSync(path.join(migDir, "meta/_journal.json"), "utf8"),
) as { entries: { tag: string }[] };
for (const entry of journal.entries) {
	const raw = readFileSync(path.join(migDir, `${entry.tag}.sql`), "utf8");
	for (const chunk of raw.split(/-->\s*statement-breakpoint/)) {
		if (chunk.trim()) await pg.exec(chunk.trim());
	}
}
await pg.query(
	"ALTER TABLE users DROP CONSTRAINT IF EXISTS users_singleton_key_check",
);
await pg.query(
	"ALTER TABLE users DROP CONSTRAINT IF EXISTS users_singleton_key_unique",
);
for (const id of [A, B]) {
	await pg.query(
		"insert into users (id, display_name, currency, timezone, auth_initialized_at) values ($1,'U','TRY','Europe/Istanbul',now())",
		[id],
	);
}
// biome-ignore lint/suspicious/noExplicitAny: cross-driver drizzle client
const db = drizzle(pg as any) as any;
setDatabaseFactoryOverrideForTest(() => db);

const count = async (table: string) =>
	Number(
		(await pg.query<{ n: string }>(`select count(*)::text n from ${table}`))
			.rows[0]?.n,
	);
const SIDE_EFFECT_TABLES = [
	"journal_entries",
	"midas_allocation_transfers",
	"monthly_budget_v2_plans",
	"budget_v2_checkpoint_trigger_card_revisions",
	"budget_v2_checkpoint_requests",
	"budget_v2_checkpoint_snapshots",
	"notification_events",
];
const resolverError = async (userId: string) => {
	try {
		await resolveBudgetV2LiveSnapshot({
			db,
			userId,
			periodMonth: "2027-03-01",
			asOf: NOW,
		});
		return "RESOLVED";
	} catch (e) {
		return (e as Error).message;
	}
};
const midas = async (userId: string) => {
	const ledger = await createLedgerAccount({
		db,
		userId,
		code: "MIDAS_CASH",
		name: "Midas",
		accountType: "ASSET",
	});
	return createMidasAccount({ db, userId, ledgerAccountId: ledger.id });
};

const accountA = await midas(A);
const accountB = await midas(B);

console.log("-- emergency bucket");
eq(
	(await resolverError(A)).includes("no CORE_EMERGENCY_FUND"),
	true,
	"baseline: resolver fails on the missing emergency bucket",
);
const first = await ensureCoreEmergencyFundBucket({
	db,
	userId: A,
	midasAccountId: accountA.id,
});
const second = await ensureCoreEmergencyFundBucket({
	db,
	userId: A,
	midasAccountId: accountA.id,
});
eq(first.id, second.id, "repeat call returns the same bucket");
const parallel = await Promise.all(
	[1, 2].map(() =>
		ensureCoreEmergencyFundBucket({
			db,
			userId: B,
			midasAccountId: accountB.id,
		}),
	),
);
eq(parallel[0]?.id, parallel[1]?.id, "overlapping calls converge on one bucket");
eq(await count("midas_buckets"), 2, "exactly one bucket per user");
eq(
	await rejects(() =>
		ensureCoreEmergencyFundBucket({
			db,
			userId: A,
			midasAccountId: accountB.id,
		}),
	),
	"MIDAS_ACCOUNT_NOT_FOUND",
	"user A cannot use user B's Midas account",
);
eq(
	(await resolverError(A)).includes("basic-living"),
	true,
	"next resolver failure is the basic-living prerequisite",
);

console.log("-- basic-living target");
const base = {
	db,
	userId: A,
	effectivePeriodMonth: "2027-03",
	currency: "TRY",
	sourceKind: "USER_APPROVED" as const,
};
const created = await createBasicLivingTarget({
	...base,
	monthlyTargetAmount: "1234.00",
	idempotencyKey: "bl-1",
});
const replay = await createBasicLivingTarget({
	...base,
	monthlyTargetAmount: "1234.00",
	idempotencyKey: "bl-1",
});
eq(
	[replay.idempotentReplay, replay.config.revisionId],
	[true, created.config.revisionId],
	"lost-response retry replays",
);
eq(
	await rejects(() =>
		createBasicLivingTarget({
			...base,
			monthlyTargetAmount: "9999.00",
			idempotencyKey: "bl-1",
		}),
	),
	"BUDGET_IDEMPOTENCY_CONFLICT",
	"same key with another amount conflicts",
);
eq(
	await rejects(() =>
		createBasicLivingTarget({
			...base,
			monthlyTargetAmount: "1234.00",
			idempotencyKey: "bl-stale-tab",
		}),
	),
	"BUDGET_REVISION_CONFLICT",
	"a second create from a stale tab is a revision conflict",
);
for (const bad of ["-1.00", "1.234", "abc", "", "0.00"]) {
	eq(
		await rejects(() =>
			createBasicLivingTarget({
				...base,
				userId: B,
				monthlyTargetAmount: bad,
				idempotencyKey: `bad-${bad}`,
			}),
		),
		"BUDGET_INVALID_INPUT",
		`amount ${JSON.stringify(bad)} is rejected`,
	);
}
eq(created.config.effectivePeriodMonth, "2027-03-01", "month is a date string");
eq(
	[
		(
			await getBasicLivingConfigRevisionByKey({
				db,
				userId: A,
				idempotencyKey: "bl-1",
			})
		)?.revisionId,
		await getBasicLivingConfigRevisionByKey({
			db,
			userId: B,
			idempotencyKey: "bl-1",
		}),
	],
	[created.config.revisionId, null],
	"lookup by key is scoped to the user",
);
await updateBasicLivingTarget({
	...base,
	monthlyTargetAmount: "1300.00",
	expectedRevisionNo: 1,
	idempotencyKey: "bl-2",
});
const updateReplay = await updateBasicLivingTarget({
	...base,
	monthlyTargetAmount: "1300.00",
	expectedRevisionNo: 1,
	idempotencyKey: "bl-2",
});
eq(
	[updateReplay.idempotentReplay, updateReplay.config.revisionNo],
	[true, 2],
	"lost-response retry of an update replays",
);
eq(
	await rejects(() =>
		updateBasicLivingTarget({
			...base,
			monthlyTargetAmount: "1400.00",
			expectedRevisionNo: 1,
			idempotencyKey: "bl-3",
		}),
	),
	"BUDGET_REVISION_CONFLICT",
	"stale revision is rejected",
);
const latest = await getLatestBasicLivingConfigRevision({ db, userId: A });
eq(
	[latest?.revisionNo, latest?.monthlyTargetAmount],
	[2, "1300.00"],
	"update persisted",
);
eq(
	await getLatestBasicLivingConfigRevision({ db, userId: B }),
	null,
	"user B sees no target of user A",
);
eq(
	await resolverError(A),
	"RESOLVED",
	"with both items (and no cards or goals) the resolver resolves",
);

console.log("-- no side effects");
await db.transaction(async (tx: never) =>
	materializeAllActiveBudgetThresholdEventsInTransaction(tx, "2027-03-15", NOW),
);
for (const table of SIDE_EFFECT_TABLES) {
	eq(await count(table), 0, `${table} stays empty`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
