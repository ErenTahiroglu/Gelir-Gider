/**
 * The daily check of the V3 period reports: a new version only for a change
 * that a reader can see, with its true reason, and a failure that is visible.
 * Real services, on PGlite or with --real on PostgreSQL.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-month-report-check-verify.ts [--real]
 */
import { createHash } from "node:crypto";
import { canonicalJsonStringify } from "../src/budget/checkpoint-canonical-v2.ts";
import { formatIstanbulPurchaseDate } from "../src/credit-cards/calendar.ts";
import { setServerClockForTest } from "../src/credit-cards/clock.ts";
import { recordFamilyMoney } from "../src/family-consumption/family-money.ts";
import { createFamilyConsumption } from "../src/family-consumption/service.ts";
import { createContextFact } from "../src/financial-context/service.ts";
import { createProductLedgerAccount } from "../src/ledger/product-accounts.ts";
import { saveMonthPlan } from "../src/month-plan/service.ts";
import {
	listMonthReports,
	processMonthReports,
} from "../src/month-report/service.ts";
import { eq, finish, openVerifyDatabase, USER } from "./helpers/verify-db.ts";

const { pg, db, close } = await openVerifyDatabase("report_check");
const started = new Date();
let now = started;
setServerClockForTest(() => now);
const key = () => crypto.randomUUID();
const today = formatIstanbulPurchaseDate(started);
const month = today.slice(0, 7);
const [year, monthNo] = month.split("-").map(Number) as [number, number];
/** Istanbul time in the month after the reported one. */
const next = (day: number, hour = 12, minute = 0) =>
	new Date(Date.UTC(year, monthNo, day, hour - 3, minute));
const run = async (at: Date) => {
	now = at;
	const { built, superseded, failed } = await processMonthReports({ db });
	now = started;
	return [built, superseded, failed];
};
/** The write gets the recording time of a later moment. */
const recordedAt = async (at: Date, table: string, work: () => Promise<unknown>) => {
	const before = new Date();
	now = at;
	await work();
	now = started;
	await pg.exec(`alter table ${table} disable trigger user`);
	await pg.query(`update ${table} set created_at = $1 where created_at >= $2`, [
		at.toISOString(),
		before.toISOString(),
	]);
	await pg.exec(`alter table ${table} enable trigger user`);
};
// biome-ignore lint/suspicious/noExplicitAny: sealed JSON
type Row = { revision_no: number; supersede_reason: string | null; report_json: any };
const stored = async () =>
	(
		await pg.query<Row>(
			"select revision_no, supersede_reason, report_json from budget_v3_reports order by revision_no",
		)
	).rows;

const category = (
	await pg.query<{ id: string }>(
		"insert into spending_categories (user_id, name, default_budget_category) values ($1,'Market','ASK') returning id",
		[USER],
	)
).rows[0]?.id as string;
const bank = (
	await createProductLedgerAccount({
		db,
		userId: USER,
		code: "BANK",
		name: "Bank",
		accountType: "ASSET",
	})
).account.id;
await saveMonthPlan(db, USER, {
	month,
	mandatoryCeiling: "1000.00",
	discretionaryCeiling: "500.00",
	expectedRevisionNo: 0,
	idempotencyKey: key(),
});
const family = (beneficiary: string, purchaseDate: string, amount: string) =>
	createFamilyConsumption(db, USER, {
		purchaseDate,
		amount,
		spendingCategoryId: category,
		budgetCategory: "MANDATORY_EXPENSE",
		beneficiary,
		idempotencyKey: key(),
	} as never);

console.log("-- purchases for other people");
const other = await family("OTHER", today, "300.00");
await recordFamilyMoney(db, USER, {
	kind: "REPAYMENT",
	consumptionId: other.consumptionId,
	route: "VIA_OWNER",
	occurredOn: today,
	amount: "120.00",
	assetAccountId: bank,
	idempotencyKey: key(),
});

eq(
	await run(next(4, 0, 0)),
	[0, 0, 0],
	"the month end waits until writes of the third day are settled",
);
eq(await run(next(4, 1, 0)), [1, 0, 0], "and comes an hour later");
const first = (await stored())[0]?.report_json;
eq(
	[first?.familyForOthers?.paid, first?.familyForOthers?.held],
	["300.00", "120.00"],
	"the report says what the family paid for others and what is held",
);
eq(
	[first?.categories[0].total, first?.familySupport.used, first?.independentIncome],
	["0.00", "0.00", "0.00"],
	"but it is not consumption, support or income",
);
eq(
	first?.familyCoverage,
	{ state: "NONE" },
	"and does not count as a record of the owner's own purchases",
);

console.log("-- the first family record is of a later month");
await recordedAt(next(5), "family_funded_consumption_revisions", () =>
	family("SELF", formatIstanbulPurchaseDate(next(5)), "10.00"),
);
eq(await run(next(7)), [0, 0, 0], "nothing in the report changes: no version");

console.log("-- a report of an older form");
await pg.exec("alter table budget_v3_reports disable trigger user");
const storeAs = (report: unknown) =>
	pg.query(
		"update budget_v3_reports set report_json = $1, report_fingerprint = $2",
		[
			JSON.stringify(report),
			createHash("sha256").update(canonicalJsonStringify(report)).digest("hex"),
		],
	);
await storeAs({
	...first,
	model: "period-report-2",
	familyCoverage: { ...first.familyCoverage, firstRecordedDay: null },
});
eq(await run(next(8, 9)), [0, 0, 0], "is kept when a reader sees the same");
const { familyCoverage: _, ...firstForm } = first;
await storeAs({ ...firstForm, model: "period-report-1" });
await pg.exec("delete from budget_v3_report_checks where check_day > '2000-01-01'".replace("delete", "alter table budget_v3_report_checks disable trigger user; delete"));
await pg.exec("alter table budget_v3_reports enable trigger user");
eq(await run(next(8)), [0, 1, 0], "gets a new version when it says less");
eq(
	(await stored()).map((r) => r.supersede_reason),
	[null, "REPORT_FORMAT_CHANGED"],
	"that does not say that records changed",
);

console.log("-- life in another currency");
await recordedAt(next(8, 18), "financial_context_revisions", () =>
	createContextFact(db, USER, {
		dimension: "CURRENCY",
		currencyCode: "EUR",
		state: "ACTIVE",
		certainty: "CONFIRMED",
		effectiveDate: today,
		idempotencyKey: key(),
	}),
);
eq(await run(next(9)), [0, 1, 0], "a late record of it gives a new version");
eq(
	(await stored()).at(-1)?.report_json.reasons.includes(
		"CONTEXT_CURRENCY_NOT_TRY",
	),
	true,
	"which says that the figures are in lira only",
);

console.log("-- a check that fails");
const name = "family_funded_consumption_revisions";
await pg.exec(`alter table ${name} rename to hidden_for_test`);
const failures = async () => (await listMonthReports(db, USER)).failures;
eq(await run(next(10)), [0, 0, 1], "is counted");
eq(
	(await failures()).map((f) => [f.kind, f.reportDay, f.hasReport]),
	[["MONTH_END", `${month}-01`, true]],
	"and shown: the report on screen can be old",
);
const attempts = async () =>
	(
		await pg.query<{ n: number }>(
			"select count(*)::int as n from budget_v3_report_attempts",
		)
	).rows[0]?.n;
for (let hour = 13; hour < 22; hour++) await run(next(10, hour));
eq(await attempts(), 5, "after five tries it waits for the next day");
await pg.exec(`alter table hidden_for_test rename to ${name}`);
eq(await run(next(11)), [0, 0, 0], "a good check a day later");
eq(await failures(), [], "takes the warning away");

console.log("-- a report that leaves the checked weeks while it fails");
await pg.exec(`alter table ${name} rename to hidden_for_test`);
eq(await run(next(64)), [0, 0, 1], "fails on one of its last days");
eq(await run(next(68)), [0, 0, 1], "is still tried after them");
eq((await failures()).length, 1, "so the warning stays true");
await pg.exec(`alter table hidden_for_test rename to ${name}`);
await run(next(69));
eq(await failures(), [], "until one check is good");

await finish(close);
