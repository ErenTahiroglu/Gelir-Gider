/**
 * The V3 Month Close (S10): four separate figures of a month that ended,
 * sealed by the owner. It moves no money. Real services, on PGlite or with
 * --real on PostgreSQL. Dates are relative to the real clock, because the
 * database refuses to close a month that has not ended.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-month-close-v3-verify.ts [--real]
 */
import { createBasicLivingTarget } from "../src/budget/basic-living-config-v2.ts";
import { classifySupportReceipt } from "../src/budget/support-classification-v2.ts";
import { getCashFlow } from "../src/cash-flow/service.ts";
import { formatIstanbulPurchaseDate } from "../src/credit-cards/calendar.ts";
import { recordCreditCardPurchase } from "../src/credit-cards/purchases.ts";
import { createCreditCard } from "../src/credit-cards/service.ts";
import { recordFamilyMoney } from "../src/family-consumption/family-money.ts";
import { createFamilyConsumption } from "../src/family-consumption/service.ts";
import {
	createContextFact,
	voidContextFact,
} from "../src/financial-context/service.ts";
import { createIncomeEntitlement } from "../src/income/entitlements.ts";
import { createIncomeReceipt } from "../src/income/receipts.ts";
import { archiveIncomeSource, createIncomeSource } from "../src/income/sources.ts";
import { createProductLedgerAccount } from "../src/ledger/product-accounts.ts";
import {
	createManualExpense,
	voidManualExpense,
} from "../src/manual-expenses/service.ts";
import {
	createMidasAccount,
	createMidasAllocationTransfer,
	createMidasBucket,
} from "../src/midas/service.ts";
import {
	closeMonth,
	getMonthClose,
	listMonthCloses,
} from "../src/month-close-v3/service.ts";
import { recordOwnMoney } from "../src/own-money/service.ts";
import { recordPersonPayableExpense } from "../src/people/obligations.ts";
import { createPerson } from "../src/people/people.ts";
import { createRewardAccount } from "../src/rewards/accounts.ts";
import {
	recordRewardOpeningBalance,
	recordRewardPurchase,
} from "../src/rewards/events.ts";
import {
	codeOf,
	eq,
	finish,
	openVerifyDatabase,
	USER,
} from "./helpers/verify-db.ts";

const { pg, db, close } = await openVerifyDatabase("month_close_v3");
const key = () => crypto.randomUUID();
const now = new Date();
const today = formatIstanbulPurchaseDate(now);
const addDays = (day: string, days: number) =>
	new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000)
		.toISOString()
		.slice(0, 10);
/** The last month that ended. */
const month = addDays(`${today.slice(0, 7)}-01`, -1).slice(0, 7);
const on = (day: number) => `${month}-${String(day).padStart(2, "0")}`;
const at = (day: number) => new Date(`${on(day)}T12:00:00+03:00`);
const rejected = (work: () => Promise<unknown>) =>
	work().then(
		() => false,
		() => true,
	);

const account = async (code: string, accountType: "ASSET" | "INCOME") =>
	(
		await createProductLedgerAccount({
			db,
			userId: USER,
			code,
			name: code,
			accountType,
		})
	).account.id;

console.log("\n== AN EMPTY MONTH IS NOT A MONTH OF ZEROS ==");
const empty = await getMonthClose(db, USER, month);
eq(
	[
		empty.live.unusedBudget.state,
		empty.live.unusedBudget.reasons,
		empty.live.cashFlowBalance.state,
		empty.live.cashFlowBalance.reasons,
		empty.live.allocableSurplus.state,
		empty.live.allocableSurplus.reasons,
	],
	[
		"NOT_APPLICABLE",
		["NO_PLAN"],
		"UNAVAILABLE",
		["NO_MONEY_ACCOUNT"],
		"UNAVAILABLE",
		["NO_LIQUIDITY_ACCOUNT"],
	],
	"no plan, no account: the figures say so",
);
eq(
	[empty.live.independentBalance.value, empty.live.independentBalance.state],
	["0.00", "QUALIFIED"],
	"and a balance of nothing is qualified",
);

const bank = await account("BANK", "ASSET");
const cash = await account("CASH", "ASSET");
const incomeAccount = await account("INC", "INCOME");
const midas = await createMidasAccount({
	db,
	userId: USER,
	ledgerAccountId: bank,
});
const own = (fields: Record<string, unknown>) =>
	recordOwnMoney(db, USER, { ...fields, idempotencyKey: key() } as never);
await own({
	kind: "OPENING",
	accountId: bank,
	occurredOn: on(1),
	amount: "10000.00",
});
await own({
	kind: "TRANSFER",
	accountId: bank,
	toAccountId: cash,
	occurredOn: on(3),
	amount: "2000.00",
});
const earlier = (
	await getMonthClose(db, USER, addDays(on(1), -1).slice(0, 7))
).live.cashFlowBalance;
eq(
	[earlier.state, earlier.value, earlier.reasons],
	["UNAVAILABLE", null, ["MONEY_RECORDS_START_LATER"]],
	"a month before the first record of any account is not a month of zero",
);
const source = (code: string, nature: "REGULAR" | "SUPPORT") =>
	createIncomeSource({
		db,
		userId: USER,
		code,
		name: code,
		nature,
		referenceMethod: nature === "SUPPORT" ? "EXCLUDED" : "FIXED_MONTHLY",
		...(nature === "REGULAR" && { expectedMonthlyAmount: "3000.00" }),
		incomeLedgerAccountId: incomeAccount,
		activeFrom: "2020-01-01",
	} as never);
const salary = await source("SALARY", "REGULAR");
const support = await source("FAMILY", "SUPPORT");
const receive = async (sourceId: string, day: number, amount: string) =>
	(
		await createIncomeReceipt({
			db,
			userId: USER,
			sourceId,
			idempotencyKey: key(),
			receivedAt: at(day),
			amount,
			destinationAccountId: bank,
			provenance: { type: "VERIFY", ref: key() },
		})
	).incomeReceipt.incomeReceiptId;
await receive(salary.id, 10, "3000.00");
await classifySupportReceipt({
	db,
	userId: USER,
	incomeReceiptId: await receive(support.id, 11, "500.00"),
	supportRole: "PLANNED_FAMILY_GIFT",
	idempotencyKey: key(),
});
const market = (
	await pg.query<{ id: string }>(
		"insert into spending_categories (user_id, name, default_budget_category) values ($1,'Market','ASK') returning id",
		[USER],
	)
).rows[0]?.id as string;
const spend = (day: number, amount: string) =>
	createManualExpense(db, USER, {
		amount,
		sourceAssetAccountId: cash,
		budgetCategory: "MANDATORY_EXPENSE",
		spendingCategoryId: market,
		occurredAt: at(day),
		idempotencyKey: key(),
	});
const food = await spend(5, "400.00");
const card = await createCreditCard({
	db,
	userId: USER,
	code: "CARD",
	displayName: "Card",
	issuer: "Bank",
	statementDay: 1,
	dueDay: 15,
	creditLimit: "50000.00",
	occurredAt: at(1),
	idempotencyKey: key(),
});
await recordCreditCardPurchase({
	db,
	userId: USER,
	cardId: card.cardId,
	amount: "600.00",
	purchaseCategory: "DISCRETIONARY_SPEND" as never,
	occurredAt: at(6),
	idempotencyKey: key(),
});
const family = (beneficiary: string, day: number, amount: string) =>
	createFamilyConsumption(db, USER, {
		purchaseDate: on(day),
		amount,
		spendingCategoryId: market,
		budgetCategory: "MANDATORY_EXPENSE",
		beneficiary,
		idempotencyKey: key(),
	} as never);
await family("SELF", 7, "250.00");
const forFriend = await family("OTHER", 8, "1000.00");
await recordFamilyMoney(db, USER, {
	kind: "REPAYMENT",
	consumptionId: forFriend.consumptionId,
	route: "VIA_OWNER",
	occurredOn: on(9),
	amount: "300.00",
	assetAccountId: cash,
	idempotencyKey: key(),
});
// A plan can only be saved in its month: this one was.
await pg.exec("alter table budget_v3_plan_revisions disable trigger user");
await pg.query(
	"insert into budget_v3_plan_revisions (user_id, period_month, revision_no, operation, mandatory_ceiling, discretionary_ceiling, idempotency_key, revision_fingerprint, created_at) values ($1,$2,1,'CREATE',1000,500,$3,$4,$5)",
	[USER, `${month}-01`, key(), "0".repeat(64), at(2)],
);
await pg.exec("alter table budget_v3_plan_revisions enable trigger user");

console.log("\n== THREE FIGURES OF THE MONTH ==");
const live = (await getMonthClose(db, USER, month)).live;
eq(
	[
		live.unusedBudget.value,
		live.unusedBudget.parts,
		live.unusedBudget.reasons,
	],
	[
		"250.00",
		{ ceiling: "1500.00", own: "1000.00", family: "250.00" },
		["FAMILY_RECORDS_NOT_CONFIRMED", "FAMILY_RECORDS_START_LATER", "RECORDS_MAY_BE_INCOMPLETE"],
	],
	"unused budget: the ceilings less own and family-paid consumption",
);
eq(
	[live.independentBalance.value, live.independentBalance.parts],
	["1750.00", { income: "3000.00", own: "1000.00", family: "250.00" }],
	"independent balance: own income less all consumption, support is not in it",
);
eq(
	[
		live.cashFlowBalance.value,
		live.cashFlowBalance.parts,
		live.cashFlowBalance.reasons,
	],
	[
		"3400.00",
		{ in: "3800.00", out: "400.00", familyIn: "300.00", familyOut: "0.00" },
		["RECORDS_MAY_BE_INCOMPLETE"],
	],
	"cash flow: real money only; no opening balance, own move or unpaid card",
);

console.log("\n== WHAT CAN REALLY BE SET ASIDE ==");
eq(
	[live.allocableSurplus.state, live.allocableSurplus.reasons],
	["UNAVAILABLE", ["NO_LIVING_TARGET", "NO_RELIABLE_INCOME_DATE"]],
	"without living costs and a dated income there is no figure",
);
await createBasicLivingTarget({
	db,
	userId: USER,
	effectivePeriodMonth: `${month}-01`,
	monthlyTargetAmount: "3000.00",
	currency: "TRY",
	sourceKind: "USER_APPROVED",
	idempotencyKey: key(),
});
const due = addDays(today, 10);
const expect = (sourceId: string, day: string | null, period = day ?? today) =>
	createIncomeEntitlement({
		db,
		userId: USER,
		sourceId,
		idempotencyKey: key(),
		periodMonth: `${period.slice(0, 7)}-01`,
		occurredAt: now,
		amount: "3000.00",
		expectedReceiptOn: day,
		provenance: { type: "VERIFY", ref: key() },
	});
await expect(salary.id, null, addDays(today, -40));
const surplus = async () =>
	(await getMonthClose(db, USER, month)).live.allocableSurplus;
eq(
	(await surplus()).reasons,
	["NO_RELIABLE_INCOME_DATE"],
	"an expected income without a date is not a reliable one",
);
await expect(salary.id, due);
const oldJob = await source("OLDJOB", "REGULAR");
await expect(oldJob.id, addDays(today, 1));
await archiveIncomeSource({ db, userId: USER, sourceId: oldJob.id });
eq(
	(await getCashFlow(db, USER, {})).horizons[0]?.forecastInflow.value,
	"3000.00",
	"a forecast does not count the income of an archived source",
);
const bucket = async (code: string, bucketType: string, amount: string) => {
	const { id } = await createMidasBucket({
		db,
		userId: USER,
		midasAccountId: midas.id,
		code,
		name: code,
		bucketType,
	} as never);
	await createMidasAllocationTransfer({
		db,
		userId: USER,
		midasAccountId: midas.id,
		idempotencyKey: key(),
		toBucketId: id,
		amount,
		occurredAt: now,
	});
	return id;
};
await bucket("EMERGENCY", "CORE_EMERGENCY_FUND", "1000.00");
const friend = (
	await createPerson({
		db,
		userId: USER,
		displayName: "Friend",
		relationship: "FRIEND",
		occurredAt: at(1),
		idempotencyKey: key(),
	})
).person;
// Due after the income: it is still a claim on the money of today.
await recordPersonPayableExpense({
	db,
	userId: USER,
	personId: friend.personId,
	amount: "200.00",
	budgetCategory: "MANDATORY_EXPENSE",
	occurredAt: now,
	dueDate: addDays(today, 60),
	idempotencyKey: key(),
});
const first = await surplus();
eq(
	[first.value, first.parts],
	[
		"8700.00",
		{
			liquidity: "11500.00",
			emergency: "1000.00",
			otherEarmarks: "0.00",
			cardDebt: "600.00",
			payables: "200.00",
			livingCosts: "1000.00",
			reserves: "0.00",
			familyMoneyHeld: "0.00",
			balance: "8700.00",
		},
	],
	"money less every claim, and living costs up to the next income",
);
eq(
	[first.state, first.measuredOn, first.nextIncomeOn, first.independentPart],
	[
		"QUALIFIED",
		today,
		due,
		{ state: "UNAVAILABLE", value: null, reasons: ["PROVENANCE_UNKNOWN"] },
	],
	"a measurement of today; which part the owner earned is not known",
);
eq(
	[
		first.reasons.includes("UNMARKED_ACCOUNTS_HAVE_MONEY"),
		first.projections.map((p) => p.days),
	],
	[true, [30, 90]],
	"money on unmarked accounts is named, projections stand beside it",
);
const reserve = (fields: Record<string, unknown>) =>
	createContextFact(db, USER, {
		dimension: "RESERVE",
		state: "ACTIVE",
		certainty: "CONFIRMED",
		effectiveDate: today,
		amount: "500.00",
		note: "Taşınma",
		idempotencyKey: key(),
		...fields,
	} as never);
const plain = await reserve({});
await reserve({ certainty: "FORECAST", note: "Belki" });
await reserve({
	state: "PLANNED",
	effectiveDate: addDays(today, 5),
	amount: "100.00",
	note: "Yakında",
});
await reserve({
	state: "PLANNED",
	effectiveDate: addDays(due, 1),
	note: "Gelirden sonra",
});
eq(
	[(await surplus()).value, (await surplus()).parts?.reserves],
	["8100.00", "600.00"],
	"approved reserves count, also one that starts before the next income",
);
const pool = await bucket("MEDIUM", "MEDIUM_TERM_RESERVE", "800.00");
const twice = await surplus();
eq(
	[twice.value, twice.reasons.includes("RESERVE_MAY_BE_COUNTED_TWICE")],
	["7300.00", true],
	"a pool with money and a reserve without a pool may be the same money",
);
await voidContextFact(db, USER, plain.contextId, {
	expectedRevisionNo: 1,
	idempotencyKey: key(),
});
await reserve({ midasBucketId: pool });
eq(
	[(await surplus()).value, (await surplus()).parts?.reserves],
	["7800.00", "100.00"],
	"a reserve that names its pool counts once",
);
await reserve({ midasBucketId: pool, amount: "700.00", note: "Kira" });
eq(
	(await surplus()).value,
	"7400.00",
	"what the pool does not cover still counts",
);

console.log("\n== CLOSING ==");
const seal = (over: Record<string, unknown> = {}) => ({
	month,
	expectedRevisionNo: 0,
	recordsConfirmed: false,
	familyRecordsConfirmed: false,
	idempotencyKey: key(),
	...over,
});
const shut = (input: object) => closeMonth(db, USER, input as never);
const journals = async () =>
	(
		await pg.query<{ n: string }>(
			"select (select count(*) from journal_entries) || '/' || (select count(*) from midas_allocation_transfers) || '/' || (select count(*) from month_closes) || '/' || (select count(*) from budget_v3_plan_revisions) as n",
		)
	).rows[0]?.n;
const before = await journals();
for (const [name, over, code] of [
	["this month", { month: today.slice(0, 7) }, "MONTH_CLOSE_V3_NOT_ENDED"],
	["no month", { month: "2027-13" }, "MONTH_CLOSE_V3_INVALID_INPUT"],
	["no answer", { recordsConfirmed: "yes" }, "MONTH_CLOSE_V3_INVALID_INPUT"],
	["stale number", { expectedRevisionNo: 1 }, "MONTH_CLOSE_V3_REVISION_CONFLICT"],
] as const) {
	eq(await codeOf(() => shut(seal(over))), code, `refused: ${name}`);
}
const request = seal();
const sealed = await shut(request);
eq(
	[sealed.revisionNo, sealed.idempotentReplay],
	[1, false],
	"the owner closes the month",
);
eq(
	[(await shut(request)).idempotentReplay, (await listMonthCloses(db, USER)).closes.length],
	[true, 1],
	"a repeated request writes nothing",
);
eq(
	await codeOf(() => shut({ ...request, recordsConfirmed: true })),
	"MONTH_CLOSE_V3_IDEMPOTENCY_CONFLICT",
	"the same key with another answer is refused",
);
const view = await getMonthClose(db, USER, month);
eq(
	[
		view.versions.length,
		view.versions[0]?.figures?.independentBalance.value,
		view.versions[0]?.figures?.allocableSurplus.value,
		view.versions[0]?.damaged,
		view.changedSinceClose,
	],
	[1, "1750.00", "7400.00", false, false],
	"the sealed figures are there, and nothing changed",
);
const full = await shut(
	seal({
		expectedRevisionNo: 1,
		recordsConfirmed: true,
		familyRecordsConfirmed: true,
	}),
);
const confirmed = (await getMonthClose(db, USER, month)).versions[0];
eq(
	[
		full.revisionNo,
		confirmed?.figures?.unusedBudget.state,
		confirmed?.figures?.independentBalance.state,
		confirmed?.figures?.cashFlowBalance.state,
		confirmed?.figures?.allocableSurplus.state,
	],
	[2, "EXACT", "EXACT", "EXACT", "QUALIFIED"],
	"with both statements of the owner three figures are exact, never the surplus",
);
eq(await journals(), before, "no money moved, no plan and no V1 close written");

const settled = await Promise.allSettled(
	[1, 2, 3].map(() => shut(seal({ month: addDays(on(1), -1).slice(0, 7) }))),
);
eq(
	settled
		.map((r) =>
			r.status === "fulfilled"
				? "OK"
				: (r.reason as { code?: string }).code ?? "RAW",
		)
		.sort(),
	["MONTH_CLOSE_V3_REVISION_CONFLICT", "MONTH_CLOSE_V3_REVISION_CONFLICT", "OK"],
	"of three closes at one time one is written, the others learn why not",
);

console.log("\n== LATER RECORDS ==");
await expect(salary.id, addDays(today, 40));
eq(
	(await getMonthClose(db, USER, month)).changedSinceClose,
	false,
	"a new forecast changes only the measurement of today",
);
const late = await spend(20, "50.00");
const changed = await getMonthClose(db, USER, month);
eq(
	[
		changed.changedSinceClose,
		changed.live.independentBalance.value,
		changed.versions[0]?.figures?.independentBalance.value,
	],
	[true, "1700.00", "1750.00"],
	"a late record shows as a change; the sealed figure stays",
);
eq(
	[changed.live.independentBalance.state, changed.live.independentBalance.reasons],
	["QUALIFIED", ["RECORDS_CHANGED_SINCE_CLOSE"]],
	"what the owner confirmed did not have the late record",
);
eq(
	(await surplus()).reasons.includes("OPENING_NOT_STATED"),
	false,
	"the opening balances are stated",
);
const early = await createManualExpense(db, USER, {
	amount: "10.00",
	sourceAssetAccountId: bank,
	budgetCategory: "MANDATORY_EXPENSE",
	spendingCategoryId: market,
	occurredAt: new Date(at(1).getTime() - 3 * 86_400_000),
	idempotencyKey: key(),
});
eq(
	(await surplus()).reasons.includes("RECORDS_BEFORE_OPENING"),
	true,
	"a record before the opening balance may be in that balance already",
);
eq(
	(await getCashFlow(db, USER, {})).shortWindow?.reasons.includes(
		"RECORDS_BEFORE_OPENING",
	),
	true,
	"the coming days say so too",
);
await voidManualExpense(db, USER, early.transactionId, {
	expectedRevisionNo: 1,
	idempotencyKey: key(),
} as never);
eq(
	(await surplus()).reasons.includes("RECORDS_BEFORE_OPENING"),
	false,
	"and not when it is withdrawn",
);
await voidManualExpense(db, USER, late.transactionId, {
	expectedRevisionNo: 1,
	idempotencyKey: key(),
} as never);
const undone = await getMonthClose(db, USER, month);
eq(
	[undone.changedSinceClose, undone.live.cashFlowBalance.parts],
	[
		false,
		{ in: "3800.00", out: "400.00", familyIn: "300.00", familyOut: "0.00" },
	],
	"a cancelled record is no cash flow in either direction",
);
await createManualExpense(db, USER, {
	amount: "400.00",
	sourceAssetAccountId: cash,
	budgetCategory: "DISCRETIONARY_SPEND",
	spendingCategoryId: market,
	occurredAt: at(5),
	idempotencyKey: key(),
});
await voidManualExpense(db, USER, food.transactionId, {
	expectedRevisionNo: 1,
	idempotencyKey: key(),
} as never);
const moved = await getMonthClose(db, USER, month);
eq(
	[
		moved.changedSinceClose,
		moved.live.unusedBudget.value,
		moved.live.unusedBudget.state,
	],
	[true, "250.00", "EXACT"],
	"money that changed its class is a change, also when each sum is equal",
);
const points = (
	await createRewardAccount({
		db,
		userId: USER,
		code: "POINTS",
		displayName: "Points",
		provider: "Shop",
		unitName: "Puan",
		defaultConversionRate: "1.000000",
		occurredAt: at(1),
		idempotencyKey: key(),
	} as never)
).account as unknown as { rewardAccountId: string };
await recordRewardOpeningBalance({
	db,
	userId: USER,
	rewardAccountId: points.rewardAccountId,
	pointAmount: "100",
	occurredAt: at(1),
	idempotencyKey: key(),
} as never);
await recordRewardPurchase({
	db,
	userId: USER,
	rewardAccountId: points.rewardAccountId,
	pointAmount: "40",
	purchaseCategory: "MANDATORY_EXPENSE",
	occurredAt: at(12),
	idempotencyKey: key(),
} as never);
const withPoints = (await getMonthClose(db, USER, month)).live;
eq(
	[
		withPoints.unusedBudget.reasons,
		withPoints.independentBalance.reasons,
		withPoints.cashFlowBalance.state,
	],
	[
		["NOT_COUNTED_CONSUMPTION_EXISTS"],
		["NOT_COUNTED_CONSUMPTION_EXISTS"],
		"EXACT",
	],
	"a purchase paid with points is not in the amounts, and the figures say so",
);
await createContextFact(db, USER, {
	dimension: "CURRENCY",
	state: "ACTIVE",
	certainty: "CONFIRMED",
	effectiveDate: on(1),
	currencyCode: "EUR",
	idempotencyKey: key(),
} as never);
eq(
	(await getMonthClose(db, USER, month)).live.cashFlowBalance.reasons,
	["CONTEXT_CURRENCY_NOT_TRY"],
	"life in another currency qualifies every figure",
);

await own({
	kind: "OPENING",
	accountId: await account("LATER", "ASSET"),
	occurredOn: on(5),
	amount: "50.00",
});
const old = addDays(on(1), -400);
eq(
	(await getMonthClose(db, USER, old.slice(0, 7))).live.cashFlowBalance.value,
	null,
	"before every record there is no figure",
);
const wrong = await createManualExpense(db, USER, {
	amount: "5.00",
	sourceAssetAccountId: cash,
	budgetCategory: "MANDATORY_EXPENSE",
	occurredAt: new Date(`${old}T12:00:00+03:00`),
	idempotencyKey: key(),
} as never);
await voidManualExpense(db, USER, wrong.transactionId, {
	expectedRevisionNo: 1,
	idempotencyKey: key(),
} as never);
eq(
	(await getMonthClose(db, USER, old.slice(0, 7))).live.cashFlowBalance.value,
	null,
	"nor after a record that was withdrawn",
);
await own({
	kind: "OPENING",
	accountId: await account("NEW", "ASSET"),
	occurredOn: old,
	amount: "0.00",
});
eq(
	(await getMonthClose(db, USER, old.slice(0, 7))).live.cashFlowBalance.value,
	"0.00",
	"an account that started with nothing is a start",
);
eq(
	(await getMonthClose(db, USER, month)).live.cashFlowBalance.reasons,
	["CONTEXT_CURRENCY_NOT_TRY", "MONEY_RECORDS_START_LATER"],
	"money of an account is not known before its opening balance",
);

console.log("\n== THE DATABASE GUARDS THE CHAIN ==");
const raw = (over: Record<string, unknown> = {}) => {
	const row = {
		period_month: `${month}-01`,
		revision_no: 3,
		known_until: "now()",
		...over,
	};
	return pg.query(
		`insert into budget_v3_month_closes (user_id, period_month, revision_no, known_until, records_confirmed, family_records_confirmed, close_json, close_fingerprint, idempotency_key, request_fingerprint) values ($1,$2,$3,${row.known_until},true,true,'{}',$4,$5,$4)`,
		[USER, row.period_month, row.revision_no, "0".repeat(64), key()],
	);
};
eq(
	[
		await rejected(() =>
			pg.query("update budget_v3_month_closes set records_confirmed = false"),
		),
		await rejected(() => pg.query("delete from budget_v3_month_closes")),
		await rejected(() => raw({ revision_no: 5 })),
		await rejected(() => raw({ period_month: `${today.slice(0, 7)}-01` })),
		await rejected(() => raw({ known_until: "now() - interval '1 day'" })),
		await rejected(() => raw({ known_until: "now() + interval '1 day'" })),
		await rejected(() => raw()),
	],
	[true, true, true, true, true, true, false],
	"no edit, no gap, no open month, no invented cutoff; a true version is taken",
);
const [spoiled] = (await getMonthClose(db, USER, month)).versions;
eq(
	[spoiled?.damaged, spoiled?.figures],
	[true, null],
	"a close whose content does not match its seal is damaged and shows none",
);

await finish(close);
