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
import {
	classifyGoalPurpose,
	getGoalPurpose,
	reclassifyGoalPurpose,
} from "../src/budget/goal-purpose-v2.ts";
import { resolveBudgetV2LiveSnapshot } from "../src/budget/live-resolver-v2.ts";
import {
	classifySupportReceipt,
	getSupportReceiptClassification,
	reclassifySupportReceipt,
} from "../src/budget/support-classification-v2.ts";
import { setDatabaseFactoryOverrideForTest } from "../src/db/client.ts";
import { createIncomeReceipt } from "../src/income/receipts.ts";
import { createIncomeSource } from "../src/income/sources.ts";
import { createLedgerAccount } from "../src/ledger/accounts.ts";
import {
	createMidasAccount,
	ensureCoreEmergencyFundBucket,
} from "../src/midas/service.ts";
import { materializeAllActiveBudgetThresholdEventsInTransaction } from "../src/notifications/events.ts";
import {
	createShortTermGoal,
	updateShortTermGoal,
} from "../src/short-term-goals/service.ts";
import { setServerClockForTest } from "../src/credit-cards/clock.ts";

// The synthetic history below ends here; card writes may not be later.
setServerClockForTest(() => new Date("2027-03-15T09:00:00Z"));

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

console.log("-- S1b: goal purpose and support role");
const incomeAccount = await createLedgerAccount({
	db,
	userId: A,
	code: "SUPPORT_INCOME",
	name: "Support",
	accountType: "INCOME",
});
const cash = await createLedgerAccount({
	db,
	userId: A,
	code: "CASH",
	name: "Cash",
	accountType: "ASSET",
});
const receiptOf = async (nature: "SUPPORT" | "REGULAR", n: number) => {
	const source = await createIncomeSource({
		db,
		userId: A,
		code: `SRC_${n}`,
		name: "Source",
		nature,
		...(nature === "SUPPORT"
			? { referenceMethod: "EXCLUDED" as const }
			: {
					referenceMethod: "FIXED_MONTHLY" as const,
					expectedMonthlyAmount: "100.00",
				}),
		incomeLedgerAccountId: incomeAccount.id,
		activeFrom: "2027-01-01",
	});
	const created = await createIncomeReceipt({
		db,
		userId: A,
		sourceId: source.id,
		idempotencyKey: `rcpt-${n}`,
		receivedAt: new Date("2027-03-02T09:00:00Z"),
		amount: "100.00",
		destinationAccountId: cash.id,
		provenance: { type: "VERIFY", ref: `rcpt-${n}` },
	});
	return created.incomeReceipt.incomeReceiptId;
};
const supportReceipt = await receiptOf("SUPPORT", 1);
const regularReceipt = await receiptOf("REGULAR", 2);
const goal = await createShortTermGoal({
	db,
	userId: A,
	midasAccountId: accountA.id,
	name: "Trip",
	fundingTarget: "500.00",
	occurredAt: new Date("2027-03-01T09:00:00Z"),
	idempotencyKey: "goal-1",
});

eq(
	(await resolverError(A)).includes("no active Budget V2 semantic role"),
	true,
	"baseline: resolver fails on the unclassified SUPPORT receipt",
);
const counts = async () =>
	Promise.all(
		[
			...SIDE_EFFECT_TABLES,
			"journal_lines",
			"income_receipt_revisions",
			"short_term_goal_revisions",
		].map(count),
	);
const before = await counts();

const role = {
	db,
	userId: A,
	incomeReceiptId: supportReceipt,
	supportRole: "DEFICIT_FAMILY_SUPPORT" as const,
	idempotencyKey: "role-1",
};
await classifySupportReceipt(role);
eq(
	(await classifySupportReceipt(role)).idempotentReplay,
	true,
	"support role retry replays",
);
eq(
	await rejects(() =>
		classifySupportReceipt({ ...role, idempotencyKey: "role-other-tab" }),
	),
	"BUDGET_REVISION_CONFLICT",
	"second first-classification is a conflict",
);
eq(
	await rejects(() =>
		classifySupportReceipt({ ...role, userId: B, idempotencyKey: "role-b" }),
	),
	"BUDGET_CLASSIFICATION_TARGET_NOT_FOUND",
	"user B cannot classify user A's receipt",
);
eq(
	await rejects(() =>
		classifySupportReceipt({
			...role,
			incomeReceiptId: regularReceipt,
			idempotencyKey: "role-regular",
		}),
	),
	"BUDGET_CLASSIFICATION_INVALID_TARGET",
	"a REGULAR receipt cannot take a support role",
);
await reclassifySupportReceipt({
	...role,
	supportRole: "PLANNED_FAMILY_GIFT",
	expectedRevisionNo: 1,
	idempotencyKey: "role-2",
});
eq(
	(
		await getSupportReceiptClassification({
			db,
			userId: A,
			incomeReceiptId: supportReceipt,
		})
	)?.supportRole,
	"PLANNED_FAMILY_GIFT",
	"role change appends and reads back",
);

const purpose = {
	db,
	userId: A,
	goalId: goal.goalId,
	purpose: "OTHER" as const,
	idempotencyKey: "gp-1",
};
await classifyGoalPurpose(purpose);
eq(
	(await classifyGoalPurpose(purpose)).idempotentReplay,
	true,
	"goal purpose retry replays",
);
eq(
	await rejects(() =>
		classifyGoalPurpose({
			...purpose,
			purpose: "SAVINGS" as never,
			idempotencyKey: "gp-bad",
		}),
	),
	"BUDGET_INVALID_INPUT",
	"an unsupported purpose is rejected",
);
eq(
	await rejects(() =>
		classifyGoalPurpose({ ...purpose, userId: B, idempotencyKey: "gp-b" }),
	),
	"BUDGET_CLASSIFICATION_TARGET_NOT_FOUND",
	"user B cannot classify user A's goal",
);
await reclassifyGoalPurpose({
	...purpose,
	purpose: "PLANNED_DISCRETIONARY",
	expectedRevisionNo: 1,
	idempotencyKey: "gp-2",
});
eq(
	await rejects(() =>
		reclassifyGoalPurpose({
			...purpose,
			expectedRevisionNo: 1,
			idempotencyKey: "gp-3",
		}),
	),
	"BUDGET_REVISION_CONFLICT",
	"a stale purpose revision is rejected",
);
eq(
	(await getGoalPurpose({ db, userId: A, goalId: goal.goalId }))?.purpose,
	"PLANNED_DISCRETIONARY",
	"purpose change appends and reads back",
);
eq(await counts(), before, "classification moves and creates no money data");
eq(
	await resolverError(A),
	"RESOLVED",
	"with the role set, the resolver resolves",
);

// A gift from outside the family: stored, but V2 has no meaning for it.
const giftReceipt = await receiptOf("SUPPORT", 3);
const gift = {
	db,
	userId: A,
	incomeReceiptId: giftReceipt,
	supportRole: "OTHER_GIFT" as const,
	idempotencyKey: "role-gift",
};
eq(await rejects(() => classifySupportReceipt(gift)), "OK", "a gift role is stored");
eq(
	(
		await getSupportReceiptClassification({
			db,
			userId: A,
			incomeReceiptId: giftReceipt,
		})
	)?.semantics,
	null,
	"a gift has no V2 budget meaning",
);
eq(
	(await resolverError(A)).includes("has no Budget V2 meaning"),
	true,
	"V2 refuses to resolve a gift instead of counting it as deficit support",
);
await reclassifySupportReceipt({
	...gift,
	supportRole: "DEFICIT_FAMILY_SUPPORT",
	expectedRevisionNo: 1,
	idempotencyKey: "role-gift-2",
});

// A date-bound purpose and a missing target date must never coexist: the
// resolver would fail for the whole account.
const dated = await createShortTermGoal({
	db,
	userId: A,
	midasAccountId: accountA.id,
	name: "Exam fee",
	fundingTarget: "300.00",
	targetDate: "2027-09-01",
	occurredAt: new Date("2027-03-01T09:00:00Z"),
	idempotencyKey: "goal-dated",
});
const dateBound = {
	db,
	userId: A,
	purpose: "DATE_BOUND_NECESSARY_PURCHASE" as const,
	requireTargetDateForDateBound: true,
};
eq(
	await rejects(() =>
		classifyGoalPurpose({
			...dateBound,
			userId: B,
			goalId: dated.goalId,
			idempotencyKey: "gp-date-b",
		}),
	),
	"BUDGET_CLASSIFICATION_TARGET_NOT_FOUND",
	"the date check does not come before ownership",
);
const undated = await createShortTermGoal({
	db,
	userId: A,
	midasAccountId: accountA.id,
	name: "No date",
	fundingTarget: "300.00",
	occurredAt: new Date("2027-03-01T09:00:00Z"),
	idempotencyKey: "goal-undated",
});
eq(
	await rejects(() =>
		classifyGoalPurpose({
			...dateBound,
			goalId: undated.goalId,
			idempotencyKey: "gp-undated",
		}),
	),
	"BUDGET_GOAL_TARGET_DATE_REQUIRED",
	"date-bound purpose needs a target date, checked under the goal lock",
);
await classifyGoalPurpose({
	...dateBound,
	goalId: dated.goalId,
	idempotencyKey: "gp-dated",
});
const removeDate = (goalId: string, key: string) =>
	updateShortTermGoal({
		db,
		userId: A,
		goalId,
		expectedRevisionNo: 1,
		targetDate: null,
		occurredAt: new Date("2027-03-03T09:00:00Z"),
		idempotencyKey: key,
	});
eq(
	await rejects(() => removeDate(dated.goalId, "rm-1")),
	"SHORT_TERM_GOAL_TARGET_DATE_REQUIRED",
	"the date of a date-bound goal cannot be removed",
);
await reclassifyGoalPurpose({
	db,
	userId: A,
	goalId: dated.goalId,
	purpose: "OTHER",
	expectedRevisionNo: 1,
	idempotencyKey: "gp-dated-2",
});
eq(
	await rejects(() => removeDate(dated.goalId, "rm-2")),
	"OK",
	"after another purpose the date can be removed",
);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
