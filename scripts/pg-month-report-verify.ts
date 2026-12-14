/**
 * The V3 period report (D-7R): sealed facts and qualified figures after card
 * payments and after a month ends. Real payment, split and record services,
 * on PGlite or with --real on a local PostgreSQL. Dates are relative to the
 * real clock, because the database sets the time of a request and of a plan.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-month-report-verify.ts [--real]
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzleNode } from "drizzle-orm/node-postgres";
import { drizzle as drizzleLite } from "drizzle-orm/pglite";
import pgDriver from "pg";
import { classifySupportReceipt } from "../src/budget/support-classification-v2.ts";
import { formatIstanbulPurchaseDate } from "../src/credit-cards/calendar.ts";
import { setServerClockForTest } from "../src/credit-cards/clock.ts";
import {
	payCreditCardStatement,
	reopenCreditCardStatementPayment,
} from "../src/credit-cards/payments.ts";
import { recordCreditCardPurchase } from "../src/credit-cards/purchases.ts";
import {
	createCreditCard,
	createCreditCardStatement,
} from "../src/credit-cards/service.ts";
import { createCreditCardPurchaseSplit } from "../src/credit-cards/splits.ts";
import { setDatabaseFactoryOverrideForTest } from "../src/db/client.ts";
import {
	createFamilyConsumption,
	voidFamilyConsumption,
} from "../src/family-consumption/service.ts";
import { createIncomeReceipt } from "../src/income/receipts.ts";
import { createIncomeSource } from "../src/income/sources.ts";
import { createLedgerAccount } from "../src/ledger/accounts.ts";
import { createManualExpense } from "../src/manual-expenses/service.ts";
import { createMidasAccount } from "../src/midas/service.ts";
import { saveMonthPlan } from "../src/month-plan/service.ts";
import {
	getReportCards,
	listMonthReports,
	processMonthReports,
	setReportCard,
} from "../src/month-report/service.ts";
import { recordPersonPayableExpense } from "../src/people/obligations.ts";
import { createPerson } from "../src/people/people.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migDir = path.join(root, "migrations");

const started = new Date();
let now = started;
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
	const name = `month_report_verify_${process.pid}`;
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
setDatabaseFactoryOverrideForTest(() => db);
setServerClockForTest(() => now);

const USER = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
await pg.query(
	"insert into users (id, display_name, currency, timezone, auth_initialized_at) values ($1,'U','TRY','Europe/Istanbul',now())",
	[USER],
);
const key = () => crypto.randomUUID();
const today = formatIstanbulPurchaseDate(started);
const month = today.slice(0, 7);
/** Noon in Istanbul, `days` after the day this test runs. */
const later = (days: number) =>
	new Date(new Date(`${today}T12:00:00+03:00`).getTime() + days * 86_400_000);
/** A day of the month after this one. */
const nextMonth = (day: number) => {
	const [y, m] = month.split("-").map(Number) as [number, number];
	return new Date(Date.UTC(y, m, day, 9));
};

const bank = await createLedgerAccount({
	db,
	userId: USER,
	code: "BANK",
	name: "Bank",
	accountType: "ASSET",
});
const cash = await createLedgerAccount({
	db,
	userId: USER,
	code: "CASH",
	name: "Cash",
	accountType: "ASSET",
});
const incomeAccount = await createLedgerAccount({
	db,
	userId: USER,
	code: "INC",
	name: "INC",
	accountType: "INCOME",
});
const midas = await createMidasAccount({
	db,
	userId: USER,
	ledgerAccountId: bank.id,
});
const salary = await createIncomeSource({
	db,
	userId: USER,
	code: "SALARY",
	name: "Salary",
	nature: "REGULAR",
	referenceMethod: "FIXED_MONTHLY",
	expectedMonthlyAmount: "1000.00",
	incomeLedgerAccountId: incomeAccount.id,
	activeFrom: "2020-01-01",
	occurredAt: started,
	idempotencyKey: key(),
});
const family = await createIncomeSource({
	db,
	userId: USER,
	code: "FAMILY",
	name: "Family",
	nature: "SUPPORT",
	referenceMethod: "EXCLUDED",
	incomeLedgerAccountId: incomeAccount.id,
	activeFrom: "2020-01-01",
	occurredAt: started,
	idempotencyKey: key(),
});
const receive = (sourceId: string, amount: string) =>
	createIncomeReceipt({
		db,
		userId: USER,
		sourceId,
		amount,
		destinationAccountId: cash.id,
		receivedAt: started,
		provenance: { type: "VERIFY", ref: key() },
		idempotencyKey: key(),
	});
await receive(salary.id, "5000.00");
const gift = await receive(family.id, "100.00");
await classifySupportReceipt({
	db,
	userId: USER,
	incomeReceiptId: gift.incomeReceipt.incomeReceiptId,
	supportRole: "PLANNED_FAMILY_GIFT",
	sourceKind: "USER_APPROVED",
	idempotencyKey: key(),
});
const category = (
	await pg.query<{ id: string }>(
		"insert into spending_categories (user_id, name, default_budget_category) values ($1,'Market','ASK') returning id",
		[USER],
	)
).rows[0]?.id as string;
const friend = (
	await createPerson({
		db,
		userId: USER,
		displayName: "Friend",
		relationship: "FRIEND",
		occurredAt: started,
		idempotencyKey: key(),
	})
).person;

const newCard = (code: string) =>
	createCreditCard({
		db,
		userId: USER,
		code: `CARD_${code}`,
		displayName: code,
		issuer: "Bank",
		statementDay: 1,
		dueDay: 15,
		creditLimit: "50000.00",
		occurredAt: started,
		idempotencyKey: key(),
	});
const cardA = await newCard("A");
const cardB = await newCard("B");
const unmarked = await newCard("C");
const buy = (cardId: string, amount: string, purchaseCategory: string) =>
	recordCreditCardPurchase({
		db,
		userId: USER,
		cardId,
		amount,
		purchaseCategory: purchaseCategory as never,
		occurredAt: started,
		idempotencyKey: key(),
	});
const shared = await buy(cardA.cardId, "400.00", "MANDATORY_EXPENSE");
await createCreditCardPurchaseSplit({
	db,
	userId: USER,
	purchaseEventId: shared.eventId,
	method: "EQUAL",
	participants: [{ personId: friend.personId }],
	occurredAt: started,
	idempotencyKey: key(),
});
await buy(cardA.cardId, "100.00", "DISCRETIONARY_SPEND");
await buy(cardB.cardId, "50.00", "DISCRETIONARY_SPEND");
await buy(unmarked.cardId, "10.00", "MANDATORY_EXPENSE");
await createManualExpense(db, USER, {
	amount: "30.00",
	sourceAssetAccountId: cash.id,
	budgetCategory: "MANDATORY_EXPENSE",
	spendingCategoryId: category,
	occurredAt: started,
	idempotencyKey: key(),
});
await recordPersonPayableExpense({
	db,
	userId: USER,
	personId: friend.personId,
	amount: "40.00",
	budgetCategory: "MANDATORY_EXPENSE",
	occurredAt: started,
	idempotencyKey: key(),
});
for (const [amount, beneficiary] of [
	["70.00", "SELF"],
	["999.00", "OTHER"],
] as const) {
	await codeOf(() =>
		createFamilyConsumption(db, USER, {
			purchaseDate: today,
			amount,
			spendingCategoryId: category,
			budgetCategory: "MANDATORY_EXPENSE",
			beneficiary,
			idempotencyKey: key(),
		}),
	);
}
const plan = (mandatory: string, expectedRevisionNo: number) =>
	saveMonthPlan(db, USER, {
		month,
		mandatoryCeiling: mandatory,
		discretionaryCeiling: "50.00",
		expectedRevisionNo,
		idempotencyKey: key(),
	});
await plan("900.00", 0);
await plan("1000.00", 1);

const statementOf = async (cardId: string, amount: string) =>
	await createCreditCardStatement({
		db,
		userId: USER,
		midasAccountId: midas.id,
		cardId,
		cycleMonth: month,
		statementAmount: amount,
		reservePlacement: "OUTSIDE_MIDAS",
		occurredAt: started,
		idempotencyKey: key(),
	});
const a = await statementOf(cardA.cardId, "100.00");
const b = await statementOf(cardB.cardId, "50.00");
const c = await statementOf(unmarked.cardId, "10.00");
const revisionNoOf = async (statementId: string) =>
	(
		await pg.query<{ n: number }>(
			"select max(revision_no)::int as n from credit_card_statement_revisions where statement_id = $1",
			[statementId],
		)
	).rows[0]?.n as number;
const pay = async (statementId: string) =>
	payCreditCardStatement({
		db,
		userId: USER,
		statementId,
		expectedRevisionNo: await revisionNoOf(statementId),
		paymentMethod: "OUTSIDE_MIDAS",
		outsidePaymentAssetAccountId: cash.id,
		occurredAt: started,
		idempotencyKey: key(),
	});
const reopen = async (statementId: string) =>
	reopenCreditCardStatementPayment({
		db,
		userId: USER,
		statementId,
		expectedRevisionNo: await revisionNoOf(statementId),
		reasonNote: "test",
		occurredAt: started,
		idempotencyKey: key(),
	});
const count = async (table: string) =>
	(await pg.query<{ n: number }>(`select count(*)::int as n from ${table}`))
		.rows[0]?.n;
const process_ = async (at: Date) => {
	now = at;
	const result = await processMonthReports({ db });
	now = started;
	return [result.built, result.failed];
};

console.log("-- marking cards");
const marks = async () =>
	(await getReportCards(db, USER)).cards.map((card) => [
		card.name,
		card.enabled,
		card.revisionNo,
	]);
eq(
	await marks(),
	[
		["A", false, 0],
		["B", false, 0],
		["C", false, 0],
	],
	"no card is marked at first",
);
const markKey = key();
const mark = (
	creditCardId: string,
	expectedRevisionNo: number,
	enabled = true,
	idempotencyKey = key(),
) =>
	setReportCard(db, USER, {
		creditCardId,
		enabled,
		expectedRevisionNo,
		idempotencyKey,
	});
await mark(cardA.cardId, 0, true, markKey);
eq(
	(await mark(cardA.cardId, 0, true, markKey)).idempotentReplay,
	true,
	"the same request writes once",
);
eq(
	await codeOf(() => mark(cardA.cardId, 0, false)),
	"REPORT_CARD_REVISION_CONFLICT",
	"a stale form cannot change a mark",
);
await mark(cardB.cardId, 0);

console.log("-- payments");
await pay(c.statementId);
eq(
	await count("budget_v3_report_requests"),
	0,
	"an unmarked card asks for nothing",
);
await pay(a.statementId);
eq(
	await count("budget_v3_report_requests"),
	1,
	"a marked card asks for a report",
);
eq(
	await count("budget_v2_checkpoint_requests"),
	0,
	"the version 2 reports stay off",
);
eq(await process_(later(0)), [0, 0], "not before the day has ended");
await reopen(a.statementId);
eq(await process_(later(2)), [0, 0], "a reopened payment gets no report");
await pay(a.statementId);
await pay(b.statementId);
await reopen(b.statementId);
await pay(b.statementId);

now = later(2);
await createFamilyConsumption(db, USER, {
	purchaseDate: formatIstanbulPurchaseDate(later(1)),
	amount: "500.00",
	spendingCategoryId: category,
	budgetCategory: "MANDATORY_EXPENSE",
	beneficiary: "SELF",
	idempotencyKey: key(),
});
// An early purchase that was then removed covers nothing.
now = started;
const early = await createFamilyConsumption(db, USER, {
	purchaseDate: "2020-01-01",
	amount: "1.00",
	spendingCategoryId: category,
	budgetCategory: "MANDATORY_EXPENSE",
	beneficiary: "SELF",
	idempotencyKey: key(),
});
await voidFamilyConsumption(db, USER, early.consumptionId, {
	expectedRevisionNo: 1,
	idempotencyKey: key(),
});
await pg.exec(
	"alter table family_funded_consumption_revisions rename to hidden_family",
);
eq(await process_(later(2)), [0, 1], "a failure is counted");
eq(
	await count("budget_v3_report_attempts"),
	1,
	"and recorded without a report",
);
eq(
	(await listMonthReports(db, USER)).failures.map((f) => [f.kind, f.reportDay]),
	[["PAYMENT", today]],
	"the list says which report is missing",
);
await pg.exec(
	"alter table hidden_family rename to family_funded_consumption_revisions",
);
eq(await process_(later(2)), [1, 0], "cards paid on one day give one report");
eq(await process_(later(2)), [0, 0], "and only once");

console.log("-- what the report holds");
const list = await listMonthReports(db, USER);
// biome-ignore lint/suspicious/noExplicitAny: the sealed JSON
const report = list.reports[0]?.report as any;
eq(
	[list.reports.length, report?.kind, report?.reportDay, report?.state],
	[1, "PAYMENT", today, "QUALIFIED"],
	"a qualified payment report of that day",
);
eq(
	report?.categories.map(
		(x: Record<string, unknown>) => [
			x.category,
			x.own,
			x.family,
			x.total,
			x.ceiling,
			x.remaining,
		],
	),
	[
		[
			"MANDATORY_EXPENSE",
			"280.00",
			"70.00",
			"350.00",
			"1000.00",
			"650.00",
		],
		["DISCRETIONARY_SPEND", "150.00", "0.00", "150.00", "50.00", "-100.00"],
	],
	"own share, family-paid and what is left of each ceiling",
);
eq(
	[report?.independentIncome, report?.familySupport.used, report?.cardDebt.total],
	["5000.00", "170.00", "400.00"],
	"income, support used and card debt",
);
eq(
	[
		report?.reasons.includes("RECORDS_MAY_BE_INCOMPLETE"),
		report?.reasons.includes("PLAN_RAISED_IN_MONTH"),
		report?.plan.firstMandatoryCeiling,
		report?.reasons.includes("FAMILY_RECORDS_START_LATER"),
	],
	[true, true, "900.00", !today.endsWith("-01")],
	"the reasons say what to trust less",
);
eq(
	[
		report?.payments.map((p: { followsReopen: boolean }) => p.followsReopen),
		report?.sincePrevious.from,
		report?.sincePrevious.through,
	],
	[[true, true], `${month}-01`, today],
	"the payments it covers",
);
eq(
	[
		report?.inputs.planRevisionId.length,
		report?.inputs.records.length > 4,
		report?.inputs.incomeReceiptIds.length,
		report?.inputs.requestIds.length,
	],
	[36, true, 2, 2],
	"and what it was built from",
);

console.log("-- the month end");
eq(await process_(nextMonth(3)), [0, 0], "not before the fourth day");
for (let i = 0; i < 5; i++) {
	await pg.query(
		"insert into budget_v3_report_attempts (user_id, kind, report_day, reason_code, created_at) values ($1, 'MONTH_END', $2, 'TEST', $3)",
		[USER, `${month}-01`, nextMonth(4).toISOString()],
	);
}
eq(
	await process_(nextMonth(4)),
	[0, 0],
	"after five failures, not again the same day",
);
now = nextMonth(5);
const two = await Promise.all([
	processMonthReports({ db }),
	processMonthReports({ db }),
]);
now = started;
eq(
	[two[0].built + two[1].built, two[0].failed + two[1].failed],
	[1, 0],
	"but again a day later; two runs at once write one and fail none",
);
eq(await process_(nextMonth(6)), [0, 0], "and only once");
const both = await listMonthReports(db, USER);
eq(
	both.reports.map((r) => [r.kind, r.reportDay, r.damaged]),
	[
		["PAYMENT", today, false],
		["MONTH_END", `${month}-01`, false],
	].sort((x, y) => (String(x[1]) < String(y[1]) ? 1 : -1)),
	"newest first",
);

console.log("-- warnings reach the totals since the previous report");
now = nextMonth(3);
await recordCreditCardPurchase({
	db,
	userId: USER,
	cardId: unmarked.cardId,
	amount: "5.00",
	purchaseCategory: "UNCLASSIFIED" as never,
	occurredAt: later(1),
	idempotencyKey: key(),
});
now = started;
// Family purchases are now recorded only from next month on, so the days
// before it that the "since previous" totals reach are unknown.
for (const row of (
	await pg.query<{ id: string }>(
		"select distinct consumption_id as id from family_funded_consumption_revisions where operation <> 'VOID' and consumption_id not in (select consumption_id from family_funded_consumption_revisions where operation = 'VOID')",
	)
).rows) {
	await voidFamilyConsumption(db, USER, row.id, {
		expectedRevisionNo: 1,
		idempotencyKey: key(),
	});
}
now = nextMonth(3);
await createFamilyConsumption(db, USER, {
	purchaseDate: formatIstanbulPurchaseDate(nextMonth(1)),
	amount: "2.00",
	spendingCategoryId: category,
	budgetCategory: "MANDATORY_EXPENSE",
	beneficiary: "SELF",
	idempotencyKey: key(),
});
now = started;
// A request of a later recording day, as if card C had been marked then.
await pg.exec("alter table budget_v3_report_requests disable trigger user");
await pg.query(
	`insert into budget_v3_report_requests (user_id, credit_card_id, statement_id, payment_event_id, pay_revision_id, paid_at, created_at)
	 select $1, $2, statement_id, payment_event_id, id, $3, $3 from credit_card_statement_revisions
	 where statement_id = $4 and status = 'PAID'`,
	[USER, unmarked.cardId, nextMonth(2).toISOString(), c.statementId],
);
await pg.exec("alter table budget_v3_report_requests enable trigger user");
// Both runs start while the lock is held, so both look before either writes.
const lockKey = `month-report:${USER}`;
if (REAL) {
	await pg.query("select pg_advisory_lock(hashtextextended($1, 0))", [lockKey]);
}
now = nextMonth(4);
const runs = [processMonthReports({ db }), processMonthReports({ db })];
if (REAL) {
	await new Promise((resolve) => setTimeout(resolve, 500));
	await pg.query("select pg_advisory_unlock(hashtextextended($1, 0))", [
		lockKey,
	]);
}
const overlap = await Promise.all(runs);
now = started;
eq(
	[
		(overlap[0]?.built ?? 0) + (overlap[1]?.built ?? 0),
		(overlap[0]?.failed ?? 0) + (overlap[1]?.failed ?? 0),
	],
	[1, 0],
	"a report of that later day, once, and no false failure",
);
// biome-ignore lint/suspicious/noExplicitAny: the sealed JSON
const second = (await listMonthReports(db, USER)).reports[0]?.report as any;
eq(
	[
		second?.sincePrevious.from <= formatIstanbulPurchaseDate(later(1)),
		second?.reasons.includes("UNCLASSIFIED_SPENDING"),
		second?.reasons.includes("FAMILY_RECORDS_START_LATER"),
	],
	[
		true,
		true,
		second?.sincePrevious.from < formatIstanbulPurchaseDate(nextMonth(1)),
	],
	"it says that spending since then is unclassified",
);
const all = await listMonthReports(db, USER);

console.log("-- the database keeps them");
eq(
	[
		await codeOf(() => pg.query("delete from budget_v3_reports")),
		await codeOf(() =>
			pg.query("update budget_v3_report_requests set paid_at = now()"),
		),
	].map((x) => x === "OK"),
	[false, false],
	"history cannot be edited",
);
await pg.exec("alter table budget_v3_reports disable trigger user");
await pg.query(
	"update budget_v3_reports set report_json = jsonb_set(report_json, '{independentIncome}', '\"1.00\"') where kind = 'PAYMENT'",
);
await pg.exec("alter table budget_v3_reports enable trigger user");
eq(
	(await listMonthReports(db, USER)).reports.map((r) => [
		r.kind,
		r.damaged,
		r.report === null,
	]),
	all.reports.map((r) => [
		r.kind,
		r.kind === "PAYMENT",
		r.kind === "PAYMENT",
	]),
	"a changed report is shown as damaged, the others still load",
);

console.log("-- old failures do not come back");
await pg.query(
	"insert into budget_v3_report_attempts (user_id, kind, report_day, reason_code) values ($1, 'PAYMENT', '2080-01-01', 'TEST')",
	[USER],
);
for (let i = 1; i <= 24; i++) {
	await pg.query(
		"insert into budget_v3_reports (user_id, kind, report_day, report_json, report_fingerprint) values ($1, 'MONTH_END', $2, '{}', $3)",
		[USER, `2081-${String(((i - 1) % 12) + 1).padStart(2, "0")}-${i > 12 ? "02" : "01"}`, "0".repeat(64)],
	);
}
eq(
	(await listMonthReports(db, USER)).failures,
	[],
	"a written report or a day with nothing to report is not a failure",
);

console.log(`\n${pass} passed, ${fail} failed`);
await close();
process.exit(fail ? 1 : 0);
