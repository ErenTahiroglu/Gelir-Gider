/**
 * Critical alerts (S12) on a disposable in-memory PGlite, through the real
 * scheduler with a recording push transport.
 *
 * NON-PRODUCTION. Never reads Neon / private creds. Sends nothing.
 * Run:  node --import tsx scripts/pg-alerts-verify.ts
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { createBasicLivingTarget } from "../src/budget/basic-living-config-v2.ts";
import { setServerClockForTest } from "../src/credit-cards/clock.ts";
import { recordCreditCardPurchase } from "../src/credit-cards/purchases.ts";
import {
	createCreditCard,
	createCreditCardStatement,
	voidCreditCardStatement,
} from "../src/credit-cards/service.ts";
import { setDatabaseFactoryOverrideForTest } from "../src/db/client.ts";
import {
	createContextFact,
	voidContextFact,
} from "../src/financial-context/service.ts";
import { createIncomeReceipt } from "../src/income/receipts.ts";
import { createIncomeSource } from "../src/income/sources.ts";
import { createLedgerAccount } from "../src/ledger/accounts.ts";
import { createMidasAccount } from "../src/midas/service.ts";
import { runNotificationScheduler } from "../src/notifications/scheduler.ts";
import { registerPushSubscription } from "../src/notifications/subscriptions.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migDir = path.join(root, "migrations");

let now = new Date("2027-06-17T08:00:00Z");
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
await pg.query("SET timezone='UTC'");
for (const entry of journal.entries) {
	const raw = readFileSync(path.join(migDir, `${entry.tag}.sql`), "utf8");
	for (const chunk of raw.split(/-->\s*statement-breakpoint/)) {
		if (chunk.trim()) await pg.exec(chunk.trim());
	}
}
// biome-ignore lint/suspicious/noExplicitAny: cross-driver drizzle client
const db = drizzle(pg as any) as any;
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
	endpoint: "https://push.example.test/send/one",
	p256dh: base64url(await crypto.subtle.exportKey("raw", keys.publicKey)),
	auth: base64url(crypto.getRandomValues(new Uint8Array(16))),
	occurredAt: at("2027-06-01"),
	idempotencyKey: key(),
});

const sent: { title: string; body: string; data: { type: string } }[] = [];
/** One hourly run at an Istanbul wall-clock time; returns what was pushed. */
let failPush = false;
const run = async (local: string) => {
	now = new Date(`${local}:00+03:00`);
	sent.length = 0;
	try {
		await runNotificationScheduler({
			db,
			scheduledAt: now,
			transport: {
				send: async (_subscription, payload) => {
					if (failPush) {
						return { outcome: "RETRYABLE_FAILURE", httpStatus: 503 };
					}
					sent.push(payload as (typeof sent)[number]);
					return { outcome: "SUCCESS", httpStatus: 201 };
				},
			},
		});
	} catch (err) {
		return [`ERROR ${(err as Error).message}`];
	}
	return sent.map((s) => s.data.type).sort();
};

const bank = await createLedgerAccount({
	db,
	userId: USER,
	code: "BANK",
	name: "BANK",
	accountType: "ASSET",
});
const midas = await createMidasAccount({
	db,
	userId: USER,
	ledgerAccountId: bank.id,
});
const account = async (code: string, accountType: "INCOME" | "ASSET") =>
	createLedgerAccount({ db, userId: USER, code, name: code, accountType });
const incomeAccount = await account("INC", "INCOME");
const source = (code: string) =>
	createIncomeSource({
		db,
		userId: USER,
		code,
		name: code,
		nature: "REGULAR",
		referenceMethod: "FIXED_MONTHLY",
		expectedMonthlyAmount: "1000.00",
		incomeLedgerAccountId: incomeAccount.id,
		activeFrom: "2027-01-01",
	});
const salary = await source("SALARY");
const tutor = await source("TUTOR");
// Receipts come from a source whose end is never stated.
const bonus = await source("BONUS");
const receive = (day: string, amount: string) => {
	now = at(day);
	return createIncomeReceipt({
		db,
		userId: USER,
		sourceId: bonus.id,
		idempotencyKey: key(),
		receivedAt: at(day),
		amount,
		destinationAccountId: bank.id,
		provenance: { type: "VERIFY", ref: key() },
	});
};
await receive("2027-06-01", "5000.00");

/** A card with one purchase and its statement, due on the 20th. */
const statement = async (code: string, month: string) => {
	now = at(`${month}-12`);
	const card = await createCreditCard({
		db,
		userId: USER,
		code,
		displayName: code,
		issuer: "Bank",
		statementDay: 10,
		dueDay: 20,
		creditLimit: "50000.00",
		occurredAt: at("2027-01-01"),
		idempotencyKey: key(),
	});
	await recordCreditCardPurchase({
		db,
		userId: USER,
		cardId: card.cardId,
		amount: "700.00",
		purchaseCategory: "DISCRETIONARY_SPEND",
		occurredAt: at(`${month}-05`),
		idempotencyKey: key(),
	});
	return createCreditCardStatement({
		db,
		userId: USER,
		midasAccountId: midas.id,
		cardId: card.cardId,
		cycleMonth: month,
		statementAmount: "700.00",
		reservePlacement: "OUTSIDE_MIDAS",
		occurredAt: at(`${month}-11`),
		idempotencyKey: key(),
	});
};
/** Delivery results stored for one alert type, oldest first. */
const stored = async (type: string) =>
	(
		await pg.query<{ result: string }>(
			`select e.scheduled_local_date::text || ' ' || coalesce(a.status, 'NOT_SENT') as result
			 from notification_events e
			 left join notification_deliveries d on d.notification_event_id = e.id
			 left join notification_delivery_attempts a on a.delivery_id = d.id
			 where e.notification_type = $1 order by e.scheduled_local_date, a.attempt_no`,
			[type],
		)
	).rows.map((r) => r.result);

console.log("-- statement due (the due date is 2027-06-20)");
await statement("MAIN", "2027-06");
eq(await run("2027-06-16T11:00"), [], "four days before: nothing");
eq(await run("2027-06-17T09:00"), [], "before ten o'clock: nothing yet");
eq(
	await run("2027-06-17T11:00"),
	["CREDIT_CARD_DUE_SOON"],
	"three days before: one reminder",
);
eq(await run("2027-06-18T11:00"), [], "not repeated after a success");
eq(await run("2027-06-20T11:00"), ["CREDIT_CARD_DUE"], "and on the day");
eq(
	await stored("CREDIT_CARD_DUE_SOON"),
	["2027-06-17 SUCCESS"],
	"the reminder is stored with its result",
);
eq(await stored("CREDIT_CARD_DUE"), ["2027-06-20 SUCCESS"], "so is the day");

console.log("-- a push that failed is raised again on a later day");
await statement("SECOND", "2027-07");
failPush = true;
eq(await run("2027-07-17T11:00"), [], "the push service is down");
failPush = false;
eq(
	await run("2027-07-18T11:00"),
	["CREDIT_CARD_DUE_SOON"],
	"raised again the next day",
);

console.log("-- a cancelled statement is not sent");
const third = await statement("THIRD", "2027-08");
failPush = true;
eq(await run("2027-08-17T11:00"), [], "first try fails");
failPush = false;
now = at("2027-08-17");
await voidCreditCardStatement({
	db,
	userId: USER,
	statementId: third.statementId,
	expectedRevisionNo: 1,
	occurredAt: at("2027-08-17"),
	idempotencyKey: key(),
});
eq(await run("2027-08-17T12:00"), [], "suppressed");
eq(
	(await stored("CREDIT_CARD_DUE_SOON")).slice(-2),
	["2027-08-17 RETRYABLE_FAILURE", "2027-08-17 SUPPRESSED_OBSOLETE"],
	"the suppression is recorded",
);

console.log("-- income that is about to end");
const end = (sourceId: string, day: string, certainty: string) =>
	createContextFact(db, USER, {
		dimension: "INCOME_END",
		incomeSourceId: sourceId,
		state: "PLANNED",
		certainty,
		effectiveDate: day,
		idempotencyKey: key(),
	} as Parameters<typeof createContextFact>[2]);
await end(salary.id, "2027-09-30", "CONFIRMED");
await end(tutor.id, "2027-09-15", "FORECAST");
eq(await run("2027-08-30T11:00"), [], "31 days before: nothing");
eq(
	await run("2027-08-31T11:00"),
	["INCOME_ENDING"],
	"30 days before a confirmed end; a forecast end is silent",
);
eq(await run("2027-09-01T11:00"), [], "once");
const later = await end(tutor.id, "2027-09-25", "CONFIRMED");
failPush = true;
eq(await run("2027-09-02T11:00"), [], "the second source: push fails");
failPush = false;
await voidContextFact(db, USER, later.contextId, {
	expectedRevisionNo: 1,
	idempotencyKey: key(),
});
eq(await run("2027-09-02T12:00"), [], "the withdrawn end is suppressed");
eq(
	(await stored("INCOME_ENDING")).at(-1),
	"2027-09-02 SUPPRESSED_OBSOLETE",
	"and recorded",
);

console.log("-- projected shortage within 14 days");
await createBasicLivingTarget({
	db,
	userId: USER,
	effectivePeriodMonth: "2027-10-01",
	monthlyTargetAmount: "20000.00",
	currency: "TRY",
	sourceKind: "USER_APPROVED",
	idempotencyKey: key(),
});
eq(
	await run("2027-10-05T11:00"),
	["PROJECTED_DEFICIT"],
	"living costs exceed the cash that is left",
);
eq(await run("2027-10-10T11:00"), [], "quiet after a success");
eq(await run("2027-10-19T11:00"), ["PROJECTED_DEFICIT"], "after 14 days");
failPush = true;
eq(await run("2027-11-03T11:00"), [], "the push fails");
failPush = false;
await receive("2027-11-03", "50000.00");
eq(await run("2027-11-03T12:00"), [], "money arrived: not sent");
eq(
	(await stored("PROJECTED_DEFICIT")).at(-1),
	"2027-11-03 SUPPRESSED_OBSOLETE",
	"and recorded",
);

console.log("-- one delivery that fails does not stop the others");
await statement("FOURTH", "2027-12");
await end(tutor.id, "2028-01-10", "CONFIRMED");
await pg.exec(`
	create function zz_refuse() returns trigger language plpgsql as $$
	begin
		if (select notification_type from notification_events where id = new.notification_event_id) = 'INCOME_ENDING'
		then raise exception 'refused for the test'; end if;
		return new;
	end $$;
	create trigger zz_refuse before insert on notification_deliveries
	for each row execute function zz_refuse();
`);
const mixed = await run("2027-12-17T11:00");
eq(
	mixed.map((m) => m.slice(0, 5)),
	["ERROR"],
	"the run reports the failure",
);
eq(
	sent.map((m) => m.data.type),
	["CREDIT_CARD_DUE_SOON"],
	"and the card reminder still went out",
);

console.log("-- the types the database used to refuse");
await pg.exec("drop trigger zz_refuse on notification_deliveries");
eq(
	await run("2027-12-18T22:00"),
	["INCOME_ENDING", "NO_SPEND_CHECK"],
	"the evening question and the delayed alert are sent",
);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
