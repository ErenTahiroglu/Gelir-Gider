/**
 * Cash flow and obligations (S5) on a disposable in-memory PGlite: what can be
 * spent now, the forecast, and the figures of one month. Read only.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-cash-flow-verify.ts
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { createBasicLivingTarget } from "../src/budget/basic-living-config-v2.ts";
import { classifySupportReceipt } from "../src/budget/support-classification-v2.ts";
import { getCashFlow } from "../src/cash-flow/service.ts";
import { setServerClockForTest } from "../src/credit-cards/clock.ts";
import { recordCreditCardPurchase } from "../src/credit-cards/purchases.ts";
import {
	createCreditCardPurchaseSplit,
	voidCreditCardPurchaseSplit,
} from "../src/credit-cards/splits.ts";
import {
	createCreditCard,
	createCreditCardStatement,
} from "../src/credit-cards/service.ts";
import { setDatabaseFactoryOverrideForTest } from "../src/db/client.ts";
import { createFamilyConsumption } from "../src/family-consumption/service.ts";
import { createContextFact } from "../src/financial-context/service.ts";
import { createIncomeEntitlement } from "../src/income/entitlements.ts";
import { createIncomeReceipt } from "../src/income/receipts.ts";
import { createIncomeSource } from "../src/income/sources.ts";
import { createLedgerAccount } from "../src/ledger/accounts.ts";
import { createManualExpense } from "../src/manual-expenses/service.ts";
import {
	createMidasAccount,
	createMidasAllocationTransfer,
	createMidasBucket,
} from "../src/midas/service.ts";
import { recordPersonPayableExpense } from "../src/people/obligations.ts";
import { createPerson } from "../src/people/people.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migDir = path.join(root, "migrations");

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
const clock = (iso: string) => setServerClockForTest(() => new Date(iso));
clock("2027-06-15T09:00:00Z");

const USER = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
await pg.query(
	"insert into users (id, display_name, currency, timezone, auth_initialized_at) values ($1,'U','TRY','Europe/Istanbul',now())",
	[USER],
);
const at = (day: string) => new Date(`${day}T09:00:00Z`);

eq(
	(await getCashFlow(db, USER, {})).horizons[0]?.spendable.state,
	"UNAVAILABLE",
	"no liquidity account, no spendable figure",
);

const account = (code: string, accountType: "INCOME" | "ASSET") =>
	createLedgerAccount({ db, userId: USER, code, name: code, accountType });
const incomeAccount = await account("INC", "INCOME");
const bank = await account("BANK", "ASSET");
const midas = await createMidasAccount({
	db,
	userId: USER,
	ledgerAccountId: bank.id,
});

const source = (code: string, nature: "REGULAR" | "SUPPORT") =>
	createIncomeSource({
		db,
		userId: USER,
		code,
		name: code,
		nature,
		referenceMethod: nature === "SUPPORT" ? "EXCLUDED" : "FIXED_MONTHLY",
		expectedMonthlyAmount: "1000.00",
		incomeLedgerAccountId: incomeAccount.id,
		activeFrom: "2027-01-01",
	});
const salary = await source("SALARY", "REGULAR");
const tutor = await source("TUTOR", "REGULAR");
const family = await source("FAMILY", "SUPPORT");

let k = 0;
const key = () => `cf-${++k}`;
const receive = async (sourceId: string, day: string, amount: string) =>
	(
		await createIncomeReceipt({
			db,
			userId: USER,
			sourceId,
			idempotencyKey: key(),
			receivedAt: at(day),
			amount,
			destinationAccountId: bank.id,
			provenance: { type: "VERIFY", ref: key() },
		})
	).incomeReceipt.incomeReceiptId;
await receive(salary.id, "2027-05-10", "1000.00");
await receive(salary.id, "2027-06-10", "1000.00");
const gift = await receive(family.id, "2027-05-12", "500.00");
const secondGift = await receive(family.id, "2027-05-20", "200.00");
await classifySupportReceipt({
	db,
	userId: USER,
	incomeReceiptId: gift,
	supportRole: "PLANNED_FAMILY_GIFT",
	idempotencyKey: key(),
});

const bucketOf = async (
	code: string,
	bucketType:
		| "CORE_EMERGENCY_FUND"
		| "INCOME_BUFFER"
		| "CREDIT_CARD_RESERVE",
	amount: string,
) => {
	const created = await createMidasBucket({
		db,
		userId: USER,
		midasAccountId: midas.id,
		code,
		name: code,
		bucketType,
	});
	await createMidasAllocationTransfer({
		db,
		userId: USER,
		midasAccountId: midas.id,
		idempotencyKey: key(),
		toBucketId: created.id,
		amount,
		occurredAt: at("2027-05-01"),
	});
};
await bucketOf("EMERGENCY", "CORE_EMERGENCY_FUND", "300.00");
await bucketOf("BUFFER", "INCOME_BUFFER", "100.00");

const spending = (
	await pg.query<{ id: string }>(
		"insert into spending_categories (user_id, name, default_budget_category) values ($1,'Market','ASK') returning id",
		[USER],
	)
).rows[0]?.id as string;

const card = await createCreditCard({
	db,
	userId: USER,
	code: "CARD",
	displayName: "Card",
	issuer: "Bank",
	statementDay: 25,
	dueDay: 5,
	creditLimit: "50000.00",
	occurredAt: at("2027-01-01"),
	idempotencyKey: key(),
});
const buy = (day: string, amount: string, purchaseCategory: string) =>
	recordCreditCardPurchase({
		db,
		userId: USER,
		cardId: card.cardId,
		amount,
		purchaseCategory: purchaseCategory as never,
		occurredAt: at(day),
		idempotencyKey: key(),
	});
await buy("2027-05-05", "400.00", "MANDATORY_EXPENSE");
await buy("2027-05-06", "50.00", "DISCRETIONARY_SPEND");
await createCreditCardStatement({
	db,
	userId: USER,
	midasAccountId: midas.id,
	cardId: card.cardId,
	cycleMonth: "2027-05",
	statementAmount: "450.00",
	reservePlacement: "MIDAS_FUND",
	occurredAt: at("2027-05-26"),
	idempotencyKey: key(),
});
// Not on a statement yet.
await buy("2027-06-08", "120.00", "DISCRETIONARY_SPEND");

await createManualExpense(db, USER, {
	amount: "30.00",
	sourceAssetAccountId: bank.id,
	budgetCategory: "MANDATORY_EXPENSE",
	spendingCategoryId: spending,
	occurredAt: at("2027-05-08"),
	idempotencyKey: key(),
});
await createFamilyConsumption(db, USER, {
	purchaseDate: "2027-05-09",
	amount: "70.00",
	spendingCategoryId: spending,
	budgetCategory: "MANDATORY_EXPENSE",
	beneficiary: "SELF",
	idempotencyKey: key(),
});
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
const owe = (amount: string, dueDate: string) =>
	recordPersonPayableExpense({
		db,
		userId: USER,
		personId: friend.personId,
		amount,
		budgetCategory: "MANDATORY_EXPENSE",
		occurredAt: at("2027-05-15"),
		dueDate,
		idempotencyKey: key(),
	});
await owe("80.00", "2027-07-01");
await owe("60.00", "2027-10-01");

await createBasicLivingTarget({
	db,
	userId: USER,
	effectivePeriodMonth: "2027-06-01",
	monthlyTargetAmount: "200.00",
	currency: "TRY",
	sourceKind: "USER_APPROVED",
	idempotencyKey: key(),
});
await createIncomeEntitlement({
	db,
	userId: USER,
	sourceId: salary.id,
	idempotencyKey: key(),
	periodMonth: "2027-07-01",
	occurredAt: at("2027-06-12"),
	amount: "1000.00",
	expectedReceiptOn: "2027-07-10",
	provenance: { type: "VERIFY", ref: key() },
});
await createContextFact(db, USER, {
	dimension: "INCOME_END",
	incomeSourceId: salary.id,
	state: "PLANNED",
	certainty: "CONFIRMED",
	effectiveDate: "2027-08-31",
	idempotencyKey: key(),
});
await createContextFact(db, USER, {
	dimension: "INCOME_END",
	incomeSourceId: tutor.id,
	state: "PLANNED",
	certainty: "FORECAST",
	effectiveDate: "2027-07-01",
	idempotencyKey: key(),
});

const counts = async () =>
	(
		await pg.query<{ n: number }>(
			"select (select count(*) from journal_lines) + (select count(*) from midas_allocation_transfers) + (select count(*) from canonical_transactions) as n",
		)
	).rows[0]?.n;
const before = await counts();
const flow = await getCashFlow(db, USER, {});
eq(await counts(), before, "reading writes nothing");

const [h30, h90, h180] = flow.horizons;
console.log("-- spendable now");
eq(
	h30?.parts,
	{
		liquidity: "2670.00",
		emergency: "300.00",
		otherEarmarks: "100.00",
		familyMoneyHeld: "0.00",
		statements: "450.00",
		unbilledCardDebt: "120.00",
		payables: "80.00",
	},
	"each claim once; the reserved statement is not subtracted twice",
);
eq(
	[h30?.spendable.value, h90?.spendable.value, h180?.spendable.value],
	["1620.00", "1620.00", "1560.00"],
	"a later debt counts in the horizon that holds it",
);
eq(h30?.spendable.state, "QUALIFIED", "never exact");
eq(
	h30?.spendable.reasons.includes("OPENING_NOT_STATED"),
	true,
	"an account without an opening balance is said, because the sum may miss it",
);

console.log("-- forecast");
eq(
	[h30?.forecastInflow.value, h30?.forecastOutflow.value],
	["1000.00", "200.00"],
	"expected income and living cost in 30 days",
);
eq(h180?.forecastOutflow.value, "1200.00", "six months of living cost");

console.log("-- income that ends");
eq(
	[
		h30?.incomeEnding.confirmedShareBp,
		h90?.incomeEnding.confirmedShareBp,
		h30?.incomeEnding.forecastShareBp,
	],
	[0, 5000, 5000],
	"confirmed and forecast ends are apart",
);

console.log("-- the month");
const w = flow.window;
eq(w.month, "2027-05", "the last complete month");
eq(
	[w.necessaryOutflow.value, w.independentIncome.value],
	["640.00", "1000.00"],
	"mandatory consumption; family money is not independent income",
);
eq(
	[w.coverageBp.value, w.deficit.value, w.coverageBp.state],
	[15625, "0.00", "QUALIFIED"],
	"coverage and deficit",
);
eq(
	[w.familySupport.value, w.familySupport.reasons],
	["500.00", ["RECORDS_MAY_BE_INCOMPLETE", "SUPPORT_ROLE_MISSING"]],
	"support without a role is named, not added",
);

const april = await getCashFlow(db, USER, { month: "2027-04" });
eq(
	[april.window.coverageBp.state, april.window.coverageBp.value],
	["NOT_APPLICABLE", null],
	"no necessary outflow, no ratio",
);

console.log("-- overdue stays, a paid month is not the future");
clock("2027-12-15T09:00:00Z");
eq(
	(await getCashFlow(db, USER, {})).horizons[0]?.parts?.payables,
	"140.00",
	"overdue debts stay",
);

console.log("-- what the design review found");
// A reserve for a statement that is due after the horizon stays claimed.
clock("2027-04-27T09:00:00Z");
eq(
	(await getCashFlow(db, USER, {})).horizons[0]?.parts?.statements,
	"450.00",
	"a later statement keeps its reserve",
);
clock("2027-06-15T09:00:00Z");

await bucketOf("OLDCARD", "CREDIT_CARD_RESERVE", "40.00");
await recordPersonPayableExpense({
	db,
	userId: USER,
	personId: friend.personId,
	amount: "25.00",
	budgetCategory: "DISCRETIONARY_SPEND",
	occurredAt: at("2027-06-01"),
	idempotencyKey: key(),
});
await createIncomeSource({
	db,
	userId: USER,
	code: "SEASON",
	name: "SEASON",
	nature: "REGULAR",
	referenceMethod: "SEASONAL_ANNUALIZED",
	expectedMonthlyAmount: "1200.00",
	seasonalMonthsPerYear: 6,
	incomeLedgerAccountId: incomeAccount.id,
	activeFrom: "2027-01-01",
});
const second = (await getCashFlow(db, USER, {})).horizons;
eq(second[0]?.parts?.statements, "490.00", "a reserve without a statement");
eq(
	[
		second[0]?.parts?.payables,
		second[0]?.spendable.reasons.includes("DEBT_WITHOUT_DUE_DATE"),
	],
	["105.00", true],
	"a debt without a date counts in full",
);
eq(
	second[1]?.incomeEnding.confirmedShareBp,
	3846,
	"a seasonal income counts by its monthly average",
);

await classifySupportReceipt({
	db,
	userId: USER,
	incomeReceiptId: secondGift,
	supportRole: "DEFICIT_FAMILY_SUPPORT",
	idempotencyKey: key(),
});
const may = (await getCashFlow(db, USER, {})).window.familySupport;
eq(
	[may.value, may.state],
	["700.00", "QUALIFIED"],
	"all roles given, the month is still not exact",
);

console.log("-- shared purchases");
const shared = async () => {
	const purchase = await buy("2027-06-02", "100.00", "MANDATORY_EXPENSE");
	const split = await createCreditCardPurchaseSplit({
		db,
		userId: USER,
		purchaseEventId: purchase.eventId,
		method: "EQUAL",
		participants: [{ personId: friend.personId }],
		idempotencyKey: key(),
		occurredAt: at("2027-06-03"),
	});
	return split.split;
};
await shared();
const june = async () =>
	(await getCashFlow(db, USER, { month: "2027-06" })).window.necessaryOutflow;
eq((await june()).value, "50.00", "only the own share");
const voided = await shared();
await voidCreditCardPurchaseSplit({
	db,
	userId: USER,
	splitId: voided.splitId,
	expectedRevisionNo: 1,
	idempotencyKey: key(),
	occurredAt: at("2027-06-04"),
});
eq((await june()).value, "150.00", "a cancelled split gives the full amount");
const broken = await shared();
// A split without its seal; no service can produce this.
await pg.query("set session_replication_role = replica");
await pg.query(
	"delete from credit_card_purchase_split_revision_seals where split_revision_id in (select id from credit_card_purchase_split_revisions where split_id = $1)",
	[broken.splitId],
);
await pg.query("set session_replication_role = origin");
await buy("2027-06-05", "10.00", "UNCLASSIFIED");
const unresolved = await june();
eq(
	[unresolved.value, unresolved.reasons],
	[
		"250.00",
		[
			"RECORDS_MAY_BE_INCOMPLETE",
			"SPLIT_UNRESOLVED",
			"UNCLASSIFIED_SPENDING",
		],
	],
	"an unreadable split counts in full and is named",
);

console.log("-- what the implementation review found");
const horizon30 = async () => (await getCashFlow(db, USER, {})).horizons[0];
// A confirmed fact replaces the end date of the source, also a later one.
const extended = await createIncomeSource({
	db,
	userId: USER,
	code: "EXTENDED",
	name: "EXTENDED",
	nature: "REGULAR",
	referenceMethod: "FIXED_MONTHLY",
	expectedMonthlyAmount: "100.00",
	incomeLedgerAccountId: incomeAccount.id,
	activeFrom: "2027-01-01",
	activeUntil: "2027-06-30",
});
await createContextFact(db, USER, {
	dimension: "INCOME_END",
	incomeSourceId: extended.id,
	state: "PLANNED",
	certainty: "CONFIRMED",
	effectiveDate: "2028-06-30",
	idempotencyKey: key(),
});
eq(
	(await horizon30())?.incomeEnding.sources.map((s) => s.name),
	["TUTOR"],
	"an extended income does not end",
);

// A statement that is due after the horizon is still card debt.
const other = await createCreditCard({
	db,
	userId: USER,
	code: "OTHER",
	displayName: "Other",
	issuer: "Bank",
	statementDay: 10,
	dueDay: 5,
	creditLimit: "50000.00",
	occurredAt: at("2027-01-01"),
	idempotencyKey: key(),
});
await recordCreditCardPurchase({
	db,
	userId: USER,
	cardId: other.cardId,
	amount: "60.00",
	purchaseCategory: "DISCRETIONARY_SPEND",
	occurredAt: at("2027-06-09"),
	idempotencyKey: key(),
});
await createCreditCardStatement({
	db,
	userId: USER,
	midasAccountId: midas.id,
	cardId: other.cardId,
	cycleMonth: "2027-06",
	statementAmount: "60.00",
	reservePlacement: "OUTSIDE_MIDAS",
	occurredAt: at("2027-06-11"),
	idempotencyKey: key(),
});
clock("2027-05-01T09:00:00Z");
eq(
	(await horizon30())?.parts?.statements,
	"550.00",
	"billing debt for a later date does not free cash",
);
clock("2027-06-15T09:00:00Z");

await owe("5000.00", "2027-06-20");
eq(
	(await horizon30())?.spendable.value?.startsWith("-"),
	true,
	"a shortfall is a negative figure",
);
await recordPersonPayableExpense({
	db,
	userId: USER,
	personId: friend.personId,
	amount: "1.00",
	budgetCategory: "UNCLASSIFIED",
	occurredAt: at("2027-05-16"),
	idempotencyKey: key(),
});
eq(
	(await getCashFlow(db, USER, {})).window.necessaryOutflow.reasons.includes(
		"UNCLASSIFIED_SPENDING",
	),
	true,
	"an unclassified debt is named",
);

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
