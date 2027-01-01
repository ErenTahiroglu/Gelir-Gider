/**
 * The family support ceiling (DEC-SC): what was used in a month, and whether
 * the coming days need more support than is left. Real scheduler, recording
 * push transport, on PGlite or with --real on a local PostgreSQL.
 *
 * NON-PRODUCTION. Never reads Neon / private creds. Sends nothing.
 * Run:  node --import tsx scripts/pg-support-ceiling-verify.ts [--real]
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzleNode } from "drizzle-orm/node-postgres";
import { drizzle as drizzleLite } from "drizzle-orm/pglite";
import pgDriver from "pg";
import { createBasicLivingTarget } from "../src/budget/basic-living-config-v2.ts";
import { classifySupportReceipt } from "../src/budget/support-classification-v2.ts";
import { getCashFlow } from "../src/cash-flow/service.ts";
import { setServerClockForTest } from "../src/credit-cards/clock.ts";
import { setDatabaseFactoryOverrideForTest } from "../src/db/client.ts";
import { createFamilyConsumption } from "../src/family-consumption/service.ts";
import {
	createContextFact,
	listContextFacts,
	supportCeilingAsOf,
	updateContextFact,
	voidContextFact,
} from "../src/financial-context/service.ts";
import { createIncomeReceipt } from "../src/income/receipts.ts";
import { createIncomeSource } from "../src/income/sources.ts";
import { createLedgerAccount } from "../src/ledger/accounts.ts";
import {
	createMidasAccount,
	createMidasAllocationTransfer,
	ensureCoreEmergencyFundBucket,
} from "../src/midas/service.ts";
import { materializeSupportUsedEventsInTransaction } from "../src/notifications/alerts.ts";
import { runNotificationScheduler } from "../src/notifications/scheduler.ts";
import { registerPushSubscription } from "../src/notifications/subscriptions.ts";
import type { PushTransport } from "../src/notifications/web-push.ts";
import {
	recordPersonPayableExpense,
	recordPersonReceivable,
} from "../src/people/obligations.ts";
import { listRecommendations } from "../src/recommendations/service.ts";
import { createPerson } from "../src/people/people.ts";
import { recordPersonReceivableSettlement } from "../src/people/settlements.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migDir = path.join(root, "migrations");

let now = new Date("2027-06-01T08:00:00Z");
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
		return (err as { code?: string }).code ?? String(err);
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
	const name = `support_verify_${process.pid}`;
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
	};
}
const { raw: pg, db } = await open();
await pg.query("SET timezone='UTC'");
for (const entry of journal.entries) {
	const sqlText = readFileSync(path.join(migDir, `${entry.tag}.sql`), "utf8");
	for (const chunk of sqlText.split(/-->\s*statement-breakpoint/)) {
		if (chunk.trim()) await pg.exec(chunk.trim());
	}
}
setDatabaseFactoryOverrideForTest(() => db);
setServerClockForTest(() => now);

const USER = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
await pg.query(
	"insert into users (id, display_name, currency, timezone, auth_initialized_at) values ($1,'U','TRY','Europe/Istanbul',now())",
	[USER],
);
const at = (day: string) => new Date(`${day}T09:00:00Z`);
const key = () => crypto.randomUUID();

const keys = await crypto.subtle.generateKey(
	{ name: "ECDH", namedCurve: "P-256" },
	true,
	["deriveBits"],
);
const base64url = (bytes: ArrayBuffer | Uint8Array) =>
	Buffer.from(bytes as Uint8Array).toString("base64url");
await registerPushSubscription({
	db,
	userId: USER,
	endpoint: "https://fcm.googleapis.com/send/one",
	p256dh: base64url(await crypto.subtle.exportKey("raw", keys.publicKey)),
	auth: base64url(crypto.getRandomValues(new Uint8Array(16))),
	occurredAt: at("2027-06-01"),
	idempotencyKey: key(),
});

const sent: { title: string; body: string; data: { type: string } }[] = [];
/** One hourly run at an Istanbul wall-clock time; returns what was pushed. */
let failPush = false;
const transport: PushTransport = {
	send: async (_subscription, payload) => {
		if (failPush) {
			return { outcome: "RETRYABLE_FAILURE", httpStatus: 503 };
		}
		sent.push(payload as (typeof sent)[number]);
		return { outcome: "SUCCESS", httpStatus: 201 };
	},
};
const run = async (local: string) => {
	now = new Date(`${local}:00+03:00`);
	sent.length = 0;
	try {
		await runNotificationScheduler({
			db,
			scheduledAt: now,
			transport,
		});
	} catch (err) {
		return [`ERROR ${(err as Error).message}`];
	}
	return sent.map((s) => s.data.type).sort();
};

const account = (code: string, accountType: "INCOME" | "ASSET") =>
	createLedgerAccount({ db, userId: USER, code, name: code, accountType });
const bank = await account("BANK", "ASSET");
const incomeAccount = await account("INC", "INCOME");
const midas = await createMidasAccount({
	db,
	userId: USER,
	ledgerAccountId: bank.id,
});
const family = await createIncomeSource({
	db,
	userId: USER,
	code: "FAMILY",
	name: "FAMILY",
	nature: "SUPPORT",
	referenceMethod: "EXCLUDED",
	expectedMonthlyAmount: "1000.00",
	incomeLedgerAccountId: incomeAccount.id,
	activeFrom: "2027-01-01",
});
const category = (
	await pg.query<{ id: string }>(
		"insert into spending_categories (user_id, name, default_budget_category, status) values ($1,'Market','ASK','ACTIVE') returning id",
		[USER],
	)
).rows[0]?.id as string;

const receive = async (day: string, amount: string, role?: string) => {
	const receipt = (
		await createIncomeReceipt({
			db,
			userId: USER,
			sourceId: family.id,
			idempotencyKey: key(),
			receivedAt: at(day),
			amount,
			destinationAccountId: bank.id,
			provenance: { type: "VERIFY", ref: key() },
		})
	).incomeReceipt.incomeReceiptId;
	if (role) {
		await classifySupportReceipt({
			db,
			userId: USER,
			incomeReceiptId: receipt,
			supportRole: role as "PLANNED_FAMILY_GIFT",
			idempotencyKey: key(),
		});
	}
};
const paidByFamily = (purchaseDate: string, amount: string) =>
	createFamilyConsumption(db, USER, {
		purchaseDate,
		amount,
		spendingCategoryId: category,
		budgetCategory: "MANDATORY_EXPENSE",
		beneficiary: "SELF",
		idempotencyKey: key(),
	});
const ceiling = (effectiveDate: string, amount: string, state = "ACTIVE") =>
	createContextFact(db, USER, {
		dimension: "SUPPORT_CEILING",
		state,
		certainty: "CONFIRMED",
		effectiveDate,
		amount,
		idempotencyKey: key(),
	});

const support = async () => (await getCashFlow(db, USER, {})).support;
const months = async () =>
	(await support()).months.map((m) => [m.month, m.used, m.ceiling, m.state]);
const forward = async () => {
	const f = (await support()).forward;
	return [
		f.state,
		f.months.map((m) => [m.month, m.need, m.remaining, m.state]),
	];
};
const supportAlerts = async (local: string) =>
	(await run(local)).filter((t) => t.startsWith("SUPPORT_") || t === "ERROR");

const friend = (
	await createPerson({
		db,
		userId: USER,
		displayName: "Friend",
		relationship: "FRIEND",
		occurredAt: at("2027-06-01"),
		idempotencyKey: key(),
	})
).person;
console.log("-- what was used in the month");
now = at("2027-06-10");
await receive("2027-06-05", "600.00", "PLANNED_FAMILY_GIFT");
await receive("2027-06-06", "500.00", "OTHER_GIFT");
await receive("2027-06-07", "100.00");
eq(
	await months(),
	[["2027-06", "600.00", null, "NOT_APPLICABLE"]],
	"without a ceiling nothing is judged",
);
eq(await supportAlerts("2027-06-10T11:00"), [], "and nothing is said");
await ceiling("2027-01-01", "1000.00");
eq(
	[await months(), (await support()).months[0]?.reasons],
	[
		[["2027-06", "600.00", "1000.00", "BELOW"]],
		["RECORDS_MAY_BE_INCOMPLETE", "SUPPORT_ROLE_MISSING"],
	],
	"an outside gift is not support; a gift without a kind is pointed out",
);
eq(await supportAlerts("2027-06-11T11:00"), [], "below says nothing");
const lent = await recordPersonReceivable({
	db,
	userId: USER,
	personId: friend.personId,
	amount: "50.00",
	fundingAssetAccountId: bank.id,
	occurredAt: at("2027-06-10"),
	idempotencyKey: key(),
});
await recordPersonReceivableSettlement({
	db,
	userId: USER,
	obligationId: lent.obligation.obligationId,
	cashAmount: "50.00",
	destinationAssetAccountId: bank.id,
	occurredAt: at("2027-06-11"),
	idempotencyKey: key(),
});
eq((await months())[0]?.[1], "600.00", "a repayment to me is not support");

console.log("-- reaching and exceeding are said once each");
now = at("2027-06-12");
await paidByFamily("2027-06-12", "400.00");
eq(
	await months(),
	[["2027-06", "1000.00", "1000.00", "REACHED"]],
	"what the family paid counts",
);
eq(
	await supportAlerts("2027-06-12T11:00"),
	["SUPPORT_CEILING_USED"],
	"reached is said",
);
const push = sent.find((m) => m.data.type === "SUPPORT_CEILING_USED");
eq(
	[push?.title, push?.body, Object.keys(push?.data ?? {}).sort()],
	[
		"Gelir-Gider uyarısı",
		"Uygulamada bakman gereken bir uyarı var.",
		["deepLink", "level", "month", "type"],
	],
	"the push has no figure and no circumstance",
);
eq(await supportAlerts("2027-06-13T11:00"), [], "once");
now = at("2027-06-14");
await paidByFamily("2027-06-14", "1.00");
eq(
	await supportAlerts("2027-06-14T11:00"),
	["SUPPORT_CEILING_USED"],
	"exceeded is said again",
);
eq(await supportAlerts("2027-06-15T11:00"), [], "once");

console.log("-- the coming days need more than is left");
now = at("2027-06-28");
const owe = (amount: string, dueDate: string) =>
	recordPersonPayableExpense({
		db,
		userId: USER,
		personId: friend.personId,
		amount,
		budgetCategory: "MANDATORY_EXPENSE",
		occurredAt: at("2027-06-20"),
		dueDate,
		idempotencyKey: key(),
	});
await owe("1500.00", "2027-06-29");
await owe("500.00", "2027-07-02");
const emergency = await ensureCoreEmergencyFundBucket({
	db,
	userId: USER,
	midasAccountId: midas.id,
});
await createMidasAllocationTransfer({
	db,
	userId: USER,
	midasAccountId: midas.id,
	toBucketId: emergency.id,
	amount: "200.00",
	occurredAt: at("2027-06-28"),
	idempotencyKey: key(),
});
eq(
	await forward(),
	[
		"EXCEEDS",
		[
			["2027-06", "500.00", "0.00", "EXCEEDS"],
			["2027-07", "500.00", "1000.00", "WITHIN"],
		],
	],
	"each month is judged with its own ceiling and use",
);
eq(
	await supportAlerts("2027-06-28T11:00"),
	["SUPPORT_CEILING_RISK"],
	"the risk is said",
);
eq(await supportAlerts("2027-06-28T12:00"), [], "once");
await ceiling("2027-06-28", "5000.00");
eq((await forward())[0], "WITHIN", "a higher ceiling covers it");
eq(await supportAlerts("2027-06-28T13:00"), [], "nothing to say");

console.log("-- a change undone the same day is no new risk");
await ceiling("2027-06-28", "1000.00");
eq(
	await supportAlerts("2027-06-28T14:00"),
	["SUPPORT_CEILING_USED"],
	"the used ceiling is exceeded again",
);
eq(await supportAlerts("2027-06-29T11:00"), [], "the risk is not pushed twice");

console.log("-- what stopped holding for a day is said again");
await ceiling("2027-06-29", "5000.00");
now = at("2027-06-29");
eq(await supportAlerts("2027-06-29T12:00"), [], "covered today");
await ceiling("2027-06-30", "1000.00");
now = at("2027-06-30");
eq(
	(await supportAlerts("2027-06-30T11:00")).sort(),
	["SUPPORT_CEILING_RISK", "SUPPORT_CEILING_USED"],
	"both return",
);

console.log("-- a month leaving the window is no new risk");
await ceiling("2027-07-01", "100.00");
now = at("2027-07-01");
eq(
	await supportAlerts("2027-07-01T11:00"),
	[],
	"July was part of the risk already said",
);
await ceiling("2027-07-02", "1000.00");

console.log("-- the month that just ended");
now = at("2027-08-02");
await paidByFamily("2027-07-31", "1000.00");
eq(
	(await months()).map((m) => m[0]),
	["2027-07", "2027-08"],
	"shown on the first days",
);
eq(
	await supportAlerts("2027-08-02T11:00"),
	["SUPPORT_CEILING_USED"],
	"a late record of last month is still said",
);

console.log("-- an ended arrangement is no ceiling");
await ceiling("2027-09-01", "1000.00", "ENDED");
eq(await supportCeilingAsOf(db, USER, "2027-09-15"), null, "no ceiling");

console.log("-- two schedulers at once");
await ceiling("2027-10-01", "1000.00");
now = at("2027-10-05");
await paidByFamily("2027-10-05", "1500.00");
const twice = async (local: string) => {
	now = new Date(`${local}:00+03:00`);
	sent.length = 0;
	const runs = await Promise.allSettled(
		[0, 1].map(() =>
			runNotificationScheduler({ db, scheduledAt: now, transport }),
		),
	);
	return [
		runs.map((r) => r.status),
		sent
			.map((m) => m.data.type)
			.filter((t) => t.startsWith("SUPPORT_"))
			.sort(),
	];
};
eq(
	await twice("2027-10-05T11:00"),
	[
		["fulfilled", "fulfilled"],
		["SUPPORT_CEILING_RISK", "SUPPORT_CEILING_USED"],
	],
	"each support alert is pushed once",
);
const high = await ceiling("2027-10-06", "100000.00");
eq(
	await twice("2027-10-06T11:00"),
	[["fulfilled", "fulfilled"], []],
	"neither run fails when the condition stops",
);
eq(
	(
		await pg.query<{ n: number }>(
			"select count(*)::int as n from notification_condition_resets where base = 'SUPPORT_RISK' and reset_on = '2027-10-06'",
		)
	).rows[0]?.n,
	1,
	"and it is recorded once",
);

console.log("-- a ceiling that held for a part of the month");
const inJanuary = async () => {
	const month = (await support()).months.find((m) => m.month === "2028-01");
	return [month?.used, month?.ceiling, month?.state, month?.reasons];
};
for (const { contextId, dimension } of (await listContextFacts(db, USER))
	.facts) {
	if (dimension === "SUPPORT_CEILING" && contextId !== high.contextId) {
		await voidContextFact(db, USER, contextId, {
			expectedRevisionNo: 1,
			idempotencyKey: key(),
		});
	}
}
const short = await createContextFact(db, USER, {
	dimension: "SUPPORT_CEILING",
	state: "ACTIVE",
	certainty: "CONFIRMED",
	effectiveDate: "2028-01-01",
	untilDate: "2028-01-20",
	amount: "1000.00",
	idempotencyKey: key(),
});
now = at("2028-02-02");
await paidByFamily("2028-01-10", "1500.00");
eq(
	await inJanuary(),
	[
		"1500.00",
		"100000.00",
		"BELOW",
		["RECORDS_MAY_BE_INCOMPLETE", "SUPPORT_CEILING_CHANGED_IN_MONTH"],
	],
	"two ceilings in one month are named",
);
await voidContextFact(db, USER, high.contextId, {
	expectedRevisionNo: 1,
	idempotencyKey: key(),
});
eq(
	await inJanuary(),
	[
		"1500.00",
		"1000.00",
		"EXCEEDED",
		["RECORDS_MAY_BE_INCOMPLETE", "SUPPORT_CEILING_CHANGED_IN_MONTH"],
	],
	"a ceiling that ended in the month still judges it",
);

const alertsOf = async (day: string) =>
	(await db.transaction((tx) => materializeSupportUsedEventsInTransaction(tx, day))).eventsCreated;
const advised = async (moment: string) => {
	now = at(moment);
	return (await listRecommendations(db, USER)).items.some(
		(i) => i.kind === "SUPPORT_CEILING" && i.subject === "USED",
	);
};
eq(
	[await advised("2028-01-20"), await advised("2028-01-25")],
	[true, false],
	"nor does a suggestion speak of a ceiling that has ended",
);
eq(await alertsOf("2028-01-25"), 0, "a ceiling that has ended warns nobody");
eq(await alertsOf("2028-01-20"), 1, "until its last day it does");
await updateContextFact(db, USER, short.contextId, {
	dimension: "SUPPORT_CEILING",
	state: "ENDED",
	certainty: "CONFIRMED",
	effectiveDate: "2028-01-01",
	untilDate: "2028-01-19",
	amount: "1000.00",
	expectedRevisionNo: 1,
	idempotencyKey: key(),
});
eq(
	(await run("2028-01-20T11:00")).filter((t) => t === "SUPPORT_CEILING_USED"),
	[],
	"a push that waited is not sent after the owner ended the ceiling",
);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
