/**
 * The day-by-day cash projection, the accounts marked as available money, the
 * configurable alert windows and repeats after recovery (S12c), on a
 * disposable in-memory PGlite with a recording push transport.
 *
 * NON-PRODUCTION. Never reads Neon / private creds. Sends nothing.
 * Run:  node --import tsx scripts/pg-projection-verify.ts
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { getCashFlow } from "../src/cash-flow/service.ts";
import { setServerClockForTest } from "../src/credit-cards/clock.ts";
import {
	recordCreditCardOpeningBalance,
	recordCreditCardPurchase,
	updateCreditCardOpeningBalance,
} from "../src/credit-cards/purchases.ts";
import {
	createCreditCard,
	createCreditCardStatement,
} from "../src/credit-cards/service.ts";
import { setDatabaseFactoryOverrideForTest } from "../src/db/client.ts";
import { createIncomeEntitlement } from "../src/income/entitlements.ts";
import { createIncomeReceipt } from "../src/income/receipts.ts";
import { createIncomeSource } from "../src/income/sources.ts";
import { createLedgerAccount } from "../src/ledger/accounts.ts";
import { createMidasAccount } from "../src/midas/service.ts";
import { runNotificationScheduler } from "../src/notifications/scheduler.ts";
import {
	getAlertSettings,
	saveAlertSettings,
} from "../src/notifications/settings.ts";
import { registerPushSubscription } from "../src/notifications/subscriptions.ts";
import type { PushTransport } from "../src/notifications/web-push.ts";
import { recordPersonPayableExpense } from "../src/people/obligations.ts";
import { createPerson } from "../src/people/people.ts";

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
const pg = new PGlite();
// biome-ignore lint/suspicious/noExplicitAny: cross-driver drizzle client
const db = drizzle(pg as any) as any;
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
const savings = await account("USR_SAVINGS", "ASSET");
const incomeAccount = await account("INC", "INCOME");
const midas = await createMidasAccount({
	db,
	userId: USER,
	ledgerAccountId: bank.id,
});
const salary = await createIncomeSource({
	db,
	userId: USER,
	code: "SALARY",
	name: "SALARY",
	nature: "REGULAR",
	referenceMethod: "FIXED_MONTHLY",
	expectedMonthlyAmount: "3000.00",
	incomeLedgerAccountId: incomeAccount.id,
	activeFrom: "2027-01-01",
});
const receive = (accountId: string, amount: string) =>
	createIncomeReceipt({
		db,
		userId: USER,
		sourceId: salary.id,
		idempotencyKey: key(),
		receivedAt: at("2027-05-30"),
		amount,
		destinationAccountId: accountId,
		provenance: { type: "VERIFY", ref: key() },
	});
await receive(bank.id, "1000.00");
const friend = (
	await createPerson({
		db,
		userId: USER,
		displayName: "Friend",
		relationship: "FRIEND",
		occurredAt: at("2027-05-01"),
		idempotencyKey: key(),
	})
).person;
await recordPersonPayableExpense({
	db,
	userId: USER,
	personId: friend.personId,
	amount: "1500.00",
	budgetCategory: "MANDATORY_EXPENSE",
	occurredAt: at("2027-05-15"),
	dueDate: "2027-06-08",
	idempotencyKey: key(),
});
await createIncomeEntitlement({
	db,
	userId: USER,
	sourceId: salary.id,
	idempotencyKey: key(),
	periodMonth: "2027-06-01",
	occurredAt: at("2027-05-30"),
	amount: "3000.00",
	expectedReceiptOn: "2027-06-12",
	provenance: { type: "VERIFY", ref: key() },
});

const short = async () => (await getCashFlow(db, USER, {})).shortWindow;
const only = (types: string[], type: string) => types.filter((t) => t === type);

console.log("-- the salary arrives after the debt is due");
const first = await short();
eq(
	[first?.shortfallOn, first?.minimum, first?.end],
	["2027-06-08", "-500.00", "2500.00"],
	"the shortage before the salary is found",
);
eq(await run("2027-06-01T11:00"), ["PROJECTED_DEFICIT"], "and alerted");
eq(sent[0]?.title, "Gelir-Gider uyarısı", "with a text that says nothing");

console.log("-- money on another account counts only when marked");
await receive(savings.id, "900.00");
eq(
	[
		(await short())?.minimum,
		(await short())?.reasons.includes("UNMARKED_ACCOUNTS_HAVE_MONEY"),
	],
	["-500.00", true],
	"unmarked money does not cover the debt",
);
const settings = await getAlertSettings(db, USER);
eq(
	[
		settings.revisionNo,
		settings.statementDueDays,
		settings.incomeEndingDays,
		settings.deficitDays,
		settings.supportRiskDays,
		settings.liquidAccountIds,
	],
	[0, 3, 30, 14, 7, []],
	"the approved initial values",
);
const save = (
	changes: Record<string, unknown>,
	expectedRevisionNo: number,
	idempotencyKey = key(),
) =>
	saveAlertSettings(db, USER, {
		statementDueDays: 3,
		incomeEndingDays: 30,
		deficitDays: 14,
		supportRiskDays: 7,
		liquidAccountIds: [],
		...changes,
		expectedRevisionNo,
		idempotencyKey,
	});
eq(
	[
		await codeOf(() => save({ statementDueDays: 0 }, 0)),
		await codeOf(() => save({ statementDueDays: 31 }, 0)),
		await codeOf(() => save({ deficitDays: 1.5 }, 0)),
		await codeOf(() => save({ liquidAccountIds: [incomeAccount.id] }, 0)),
	],
	Array(4).fill("ALERT_SETTINGS_INVALID_INPUT"),
	"wrong windows and accounts are refused",
);
const once = key();
await save({ liquidAccountIds: [savings.id] }, 0, once);
eq(
	(await save({ liquidAccountIds: [savings.id] }, 0, once)).revisionNo,
	1,
	"a repeated request writes once",
);
eq(
	await codeOf(() => save({}, 0)),
	"ALERT_SETTINGS_REVISION_CONFLICT",
	"a stale change is refused",
);
eq(
	[(await short())?.shortfallOn, (await short())?.minimum],
	[null, "400.00"],
	"the marked account covers the debt",
);
eq(await run("2027-06-02T11:00"), [], "nothing to say");

console.log("-- a shortage that returns is said again");
await save({}, 1);
eq(
	await run("2027-06-03T11:00"),
	["PROJECTED_DEFICIT"],
	"two days later, not after the quiet period",
);

console.log("-- a long statement window keeps the near reminder");
await save({ statementDueDays: 10 }, 2);
const card = await createCreditCard({
	db,
	userId: USER,
	code: "MAIN",
	displayName: "Main",
	issuer: "Bank",
	statementDay: 1,
	dueDay: 20,
	creditLimit: "50000.00",
	occurredAt: at("2027-01-01"),
	idempotencyKey: key(),
});
await recordCreditCardPurchase({
	db,
	userId: USER,
	cardId: card.cardId,
	amount: "100.00",
	purchaseCategory: "DISCRETIONARY_SPEND",
	occurredAt: at("2027-05-20"),
	idempotencyKey: key(),
});
now = at("2027-06-04");
await createCreditCardStatement({
	db,
	userId: USER,
	midasAccountId: midas.id,
	cardId: card.cardId,
	cycleMonth: "2027-06",
	statementAmount: "100.00",
	reservePlacement: "OUTSIDE_MIDAS",
	occurredAt: at("2027-06-03"),
	idempotencyKey: key(),
});
const due = async (local: string) =>
	only(await run(local), "CREDIT_CARD_DUE_SOON");
eq(await due("2027-06-09T11:00"), [], "eleven days before: nothing");
eq(await due("2027-06-10T11:00"), ["CREDIT_CARD_DUE_SOON"], "ten days before");
eq(await due("2027-06-11T11:00"), [], "once");
eq(await due("2027-06-17T11:00"), ["CREDIT_CARD_DUE_SOON"], "and three before");

console.log("-- card debt that is on no statement still falls due");
now = at("2027-06-28");
const before = (await short())?.end;
const second = await createCreditCard({
	db,
	userId: USER,
	code: "SECOND",
	displayName: "Second",
	issuer: "Bank",
	statementDay: 1,
	dueDay: 10,
	creditLimit: "50000.00",
	occurredAt: at("2027-01-01"),
	idempotencyKey: key(),
});
await recordCreditCardPurchase({
	db,
	userId: USER,
	cardId: second.cardId,
	amount: "5000.00",
	purchaseCategory: "DISCRETIONARY_SPEND",
	occurredAt: at("2027-06-25"),
	idempotencyKey: key(),
});
const after = await short();
eq(
	[
		Number(before) - Number(after?.end),
		after?.reasons.includes("CARD_DEBT_DATE_ESTIMATED"),
	],
	[5000, true],
	"on the estimated due date, and said to be an estimate",
);

console.log("-- a due date that passed without a statement is due now");
now = at("2027-07-12");
const third = await createCreditCard({
	db,
	userId: USER,
	code: "THIRD",
	displayName: "Third",
	issuer: "Bank",
	statementDay: 1,
	dueDay: 10,
	creditLimit: "50000.00",
	occurredAt: at("2027-01-01"),
	idempotencyKey: key(),
});
const spend = (amount: string, day: string) =>
	recordCreditCardPurchase({
		db,
		userId: USER,
		cardId: third.cardId,
		amount,
		purchaseCategory: "DISCRETIONARY_SPEND",
		occurredAt: at(day),
		idempotencyKey: key(),
	});
const end = async () => Number((await short())?.end);
const unspent = await end();
await spend("700.00", "2027-05-20");
eq(unspent - (await end()), 700, "closed and past due: still counted");
const overdue = await end();
await spend("300.00", "2027-07-05");
eq(
	overdue - (await end()),
	0,
	"bought after the closing day: due next month, not today",
);

const fourth = await createCreditCard({
	db,
	userId: USER,
	code: "FOURTH",
	displayName: "Fourth",
	issuer: "Bank",
	statementDay: 1,
	dueDay: 10,
	creditLimit: "50000.00",
	occurredAt: at("2027-01-01"),
	idempotencyKey: key(),
});
const beforeOpening = await end();
await recordCreditCardOpeningBalance({
	db,
	userId: USER,
	cardId: fourth.cardId,
	amount: "900.00",
	occurredAt: at("2027-07-12"),
	idempotencyKey: key(),
});
eq(
	beforeOpening - (await end()),
	0,
	"a balance entered after the closing day is not overdue",
);

const fifth = await createCreditCard({
	db,
	userId: USER,
	code: "FIFTH",
	displayName: "Fifth",
	issuer: "Bank",
	statementDay: 1,
	dueDay: 10,
	creditLimit: "50000.00",
	occurredAt: at("2027-01-01"),
	idempotencyKey: key(),
});
const beforeEdit = await end();
const stated = await recordCreditCardOpeningBalance({
	db,
	userId: USER,
	cardId: fifth.cardId,
	amount: "400.00",
	occurredAt: at("2027-06-20"),
	idempotencyKey: key(),
});
await updateCreditCardOpeningBalance({
	db,
	userId: USER,
	eventId: stated.eventId,
	expectedRevisionNo: 1,
	amount: "450.00",
	occurredAt: at("2027-06-20"),
	idempotencyKey: key(),
});
eq(
	beforeEdit - (await end()),
	450,
	"correcting the amount of an old balance does not move it out of today",
);
await updateCreditCardOpeningBalance({
	db,
	userId: USER,
	eventId: stated.eventId,
	expectedRevisionNo: 2,
	amount: "450.00",
	occurredAt: at("2027-07-12"),
	idempotencyKey: key(),
});
eq(beforeEdit - (await end()), 0, "the corrected day counts, not the first one");

const sixth = await createCreditCard({
	db,
	userId: USER,
	code: "SIXTH",
	displayName: "Sixth",
	issuer: "Bank",
	statementDay: 1,
	dueDay: 10,
	creditLimit: "50000.00",
	occurredAt: at("2027-01-01"),
	idempotencyKey: key(),
});
const beforeBetween = await end();
await recordCreditCardOpeningBalance({
	db,
	userId: USER,
	cardId: sixth.cardId,
	amount: "200.00",
	occurredAt: at("2027-07-05"),
	idempotencyKey: key(),
});
eq(
	beforeBetween - (await end()),
	200,
	"a balance stated before the due date that passed stays overdue",
);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
