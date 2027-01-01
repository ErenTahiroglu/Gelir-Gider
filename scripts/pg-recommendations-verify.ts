/**
 * Behavior analysis and recommendations (S11) from real records of several
 * months, and the owner's answers. Real services, on PGlite or with --real on
 * PostgreSQL. Dates are relative to the real clock, because a month closes
 * only after it ended. All amounts are invented.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-recommendations-verify.ts [--real]
 */
import { sql } from "drizzle-orm";
import { analyseBehavior } from "../src/behavior/analysis.ts";
import { createBasicLivingTarget } from "../src/budget/basic-living-config-v2.ts";
import { formatIstanbulPurchaseDate } from "../src/credit-cards/calendar.ts";
import { createFamilyConsumption } from "../src/family-consumption/service.ts";
import { createContextFact } from "../src/financial-context/service.ts";
import { createIncomeEntitlement } from "../src/income/entitlements.ts";
import { createIncomeReceipt, voidIncomeReceipt } from "../src/income/receipts.ts";
import { createIncomeSource } from "../src/income/sources.ts";
import { createProductLedgerAccount } from "../src/ledger/product-accounts.ts";
import {
	createManualExpense,
	voidManualExpense,
} from "../src/manual-expenses/service.ts";
import { createMidasAccount } from "../src/midas/service.ts";
import { closeMonth, getMonthClose } from "../src/month-close-v3/service.ts";
import {
	getMonthPlan,
	saveMonthPlan,
	voidMonthPlan,
} from "../src/month-plan/service.ts";
import { recordOwnMoney } from "../src/own-money/service.ts";
import {
	answerRecommendation,
	listRecommendations,
} from "../src/recommendations/service.ts";
import {
	codeOf,
	eq,
	finish,
	openVerifyDatabase,
	USER,
} from "./helpers/verify-db.ts";

const { pg, db, close } = await openVerifyDatabase("recommendations");
const key = () => crypto.randomUUID();
const now = new Date();
const today = formatIstanbulPurchaseDate(now);
const thisMonth = today.slice(0, 7);
const addDays = (day: string, days: number) =>
	new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000)
		.toISOString()
		.slice(0, 10);
/** 1 is the last month that ended. */
const back = (count: number) => {
	let month = thisMonth;
	for (let i = 0; i < count; i++) month = addDays(`${month}-01`, -1).slice(0, 7);
	return month;
};
const at = (month: string, day: number) =>
	new Date(`${month}-${String(day).padStart(2, "0")}T12:00:00+03:00`);

const list = async () => await listRecommendations(db, USER);
const kinds = async () => (await list()).items.map((i) => i.kind);
const analyse = () => db.transaction((tx) => analyseBehavior(tx, USER, now));

console.log("\n== A NEW OWNER ==");
const blank = await list();
eq(
	blank.items.map((i) => [i.kind, i.evidence]),
	[
		[
			"DATA_MISSING",
			{ missing: ["MONTH_NOT_CLOSED", "NO_LIQUIDITY_ACCOUNT", "NO_PLAN"] },
		],
	],
	"only what is missing, and no advice from nothing",
);
eq(
	[(await analyse()).comparable, (await analyse()).needed],
	[0, 4],
	"the analysis says how many months it needs",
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
const bank = await account("BANK", "ASSET");
const incomeAccount = await account("INC", "INCOME");
await recordOwnMoney(db, USER, {
	kind: "OPENING",
	accountId: bank,
	occurredOn: `${back(6)}-01`,
	amount: "20000.00",
	idempotencyKey: key(),
});
await createMidasAccount({ db, userId: USER, ledgerAccountId: bank });
const gapsNow = async () => {
	const item = (await list()).items.find((i) => i.kind === "DATA_MISSING");
	if (!item) throw new Error("no gaps");
	return item;
};
const gapAnswer = (
	item: Awaited<ReturnType<typeof gapsNow>>,
	decision: string,
) =>
	answerRecommendation(db, USER, {
		kind: item.kind,
		subject: item.subject,
		period: item.period,
		model: item.model,
		decision,
		expectedRevisionNo: item.revisionNo,
		idempotencyKey: key(),
	} as never);
const category = async (name: string, budget: string) =>
	(
		await pg.query<{ id: string }>(
			"insert into spending_categories (user_id, name, default_budget_category) values ($1,$2,$3) returning id",
			[USER, name, budget],
		)
	).rows[0]?.id as string;
const market = await category("Market", "MANDATORY_EXPENSE");
const cafe = await category("Kafe", "DISCRETIONARY_SPEND");
const source = (code: string, nature: "REGULAR" | "SUPPORT") =>
	createIncomeSource({
		db,
		userId: USER,
		code,
		name: code,
		nature,
		referenceMethod: nature === "REGULAR" ? "FIXED_MONTHLY" : "EXCLUDED",
		expectedMonthlyAmount: nature === "REGULAR" ? "2000.00" : undefined,
		incomeLedgerAccountId: incomeAccount,
		activeFrom: `${back(8)}-01`,
	} as never);
const salary = await source("SALARY", "REGULAR");
const spend = (
	month: string,
	day: number,
	amount: string,
	over: Record<string, unknown> = {},
) =>
	createManualExpense(db, USER, {
		amount,
		sourceAssetAccountId: bank,
		budgetCategory: "MANDATORY_EXPENSE",
		spendingCategoryId: market,
		occurredAt: at(month, day),
		idempotencyKey: key(),
		...over,
	} as never);
const fun = { budgetCategory: "DISCRETIONARY_SPEND", spendingCategoryId: cafe };
const receive = async (month: string, day: number, amount: string) =>
	(
		await createIncomeReceipt({
			db,
			userId: USER,
			sourceId: salary.id,
			idempotencyKey: key(),
			receivedAt: at(month, day),
			amount,
			destinationAccountId: bank,
			provenance: { type: "VERIFY", ref: key() },
		})
	).incomeReceipt.incomeReceiptId;
const labelled: string[] = [];
const fillMonth = async (month: string, coffees: number, music: string) => {
	await receive(month, 1, "2000.00");
	await spend(month, 3, "1000.00");
	for (let i = 0; i < coffees; i++) {
		await spend(month, 5 + i, "50.00", { ...fun, merchant: "Kahveci" });
	}
	const { transactionId } = await spend(month, 4, music, {
		...fun,
		merchant: "Müzik",
	});
	labelled.push(transactionId);
};
for (const count of [5, 4, 3, 2]) await fillMonth(back(count), 2, "60.00");
await fillMonth(back(1), 8, "90.00");
await createFamilyConsumption(db, USER, {
	purchaseDate: `${back(1)}-09`,
	amount: "200.00",
	spendingCategoryId: market,
	budgetCategory: "MANDATORY_EXPENSE",
	beneficiary: "SELF",
	idempotencyKey: key(),
});
const shut = async (month: string, confirmed = true) => {
	const { revisionNo } = await getMonthClose(db, USER, month);
	await closeMonth(db, USER, {
		month,
		expectedRevisionNo: revisionNo,
		recordsConfirmed: confirmed,
		familyRecordsConfirmed: confirmed,
		idempotencyKey: key(),
	});
};

console.log("\n== ONLY CONFIRMED MONTHS ARE COMPARED ==");
for (const count of [5, 4, 3]) await shut(back(count));
await shut(back(2), false);
await shut(back(1));
let view = await analyse();
eq(
	view.months.slice(-6).map((m) => m.state),
	[
		"NOT_CONFIRMED",
		"COMPARABLE",
		"COMPARABLE",
		"COMPARABLE",
		"NOT_CONFIRMED",
		"COMPARABLE",
	],
	"a month without the owner's word is shown and not compared",
);
const subject = (id: string) => view.subjects.find((s) => s.subject === id);
eq(
	[subject(cafe)?.value, subject(cafe)?.count, subject(cafe)?.comparison],
	[
		"490.00",
		9,
		{
			state: "ROSE",
			months: 3,
			median: "160.00",
			lowest: "160.00",
			highest: "160.00",
			difference: "330.00",
			cause: "MORE_PURCHASES",
		},
	],
	"the rise of a category, with the usual month and the cause",
);
eq(
	subject(market)?.comparison?.state,
	"USUAL",
	"a purchase that the family paid counts, and is a small change here",
);
eq(
	[view.often, view.recurring],
	[
		[{ label: "Kahveci", count: 8, total: "400.00" }],
		[{ label: "Müzik", amount: "90.00", before: "60.00", rose: true }],
	],
	"what is bought often, and what repeats",
);
eq(
	(await list()).items
		.filter((i) => i.kind === "SPENDING_ROSE" || i.kind === "RECURRING_ROSE")
		.map((i) => [i.kind, i.subject, i.impact, i.certainty]),
	[
		["SPENDING_ROSE", cafe, "330.00", "RECORDS_CONFIRMED"],
		["RECURRING_ROSE", "müzik", "30.00", "RECORDS"],
	],
	"the category explains the rise, so its budget does not show too",
);

console.log("\n== A LABEL IS NOT A CHANGE ==");
const UNDO = new Error("undo");
let unlabelled: string | undefined;
await db
	.transaction(async (tx) => {
		await tx.execute(
			sql`alter table spending_category_assignments disable trigger user`,
		);
		await tx.execute(
			sql`delete from spending_category_assignments where subject_id = any(${sql.param(labelled.slice(0, 3))}::uuid[])`,
		);
		unlabelled = (await analyseBehavior(tx, USER, now)).subjects.find(
			(s) => s.subject === cafe,
		)?.comparison?.state;
		throw UNDO;
	})
	.catch((error) => {
		if (error !== UNDO) throw error;
	});
eq(
	unlabelled,
	"NOT_ENOUGH_MONTHS",
	"months with purchases without a category cannot say that a category rose",
);

console.log("\n== LATE RECORDS, NEW CIRCUMSTANCES ==");
const late = await spend(back(3), 20, "700.00");
view = await analyse();
eq(
	[view.months.at(-3)?.state, subject(cafe)?.comparison?.state],
	["CHANGED_SINCE_CLOSE", "NOT_ENOUGH_MONTHS"],
	"a month that changed after its close is not compared until it is closed again",
);
await voidManualExpense(db, USER, late.transactionId, {
	expectedRevisionNo: 1,
	idempotencyKey: key(),
});
const lateIncome = await receive(back(3), 21, "50.00");
eq(
	(await analyse()).months.at(-3)?.state,
	"CHANGED_SINCE_CLOSE",
	"income that came later changes the month too, though no spending did",
);
await voidIncomeReceipt({
	db,
	userId: USER,
	incomeReceiptId: lateIncome,
	expectedRevisionNo: 1,
	idempotencyKey: key(),
	reasonCode: "WRONG_ENTRY",
	provenance: { type: "VERIFY", ref: key() },
} as never);
eq(
	(await analyse()).months.at(-3)?.state,
	"COMPARABLE",
	"after both are withdrawn the month is as it was closed",
);
eq(
	await codeOf(() =>
		createContextFact(db, USER, {
			dimension: "HOUSING",
			state: "ENDED",
			certainty: "CONFIRMED",
			effectiveDate: `${back(3)}-10`,
			note: "Yurt",
			idempotencyKey: key(),
		}),
	),
	"CONTEXT_INVALID_INPUT",
	"an ended circumstance needs its last day, or the past would lose it",
);
const forget = async (contextId: string) => {
	await pg.exec("alter table financial_context_revisions disable trigger user");
	await pg.query(
		"delete from financial_context_revisions where context_id = $1",
		[contextId],
	);
	await pg.exec("alter table financial_context_revisions enable trigger user");
};
const stay = await createContextFact(db, USER, {
	dimension: "HOUSING",
	state: "ENDED",
	certainty: "CONFIRMED",
	effectiveDate: `${back(3)}-10`,
	untilDate: `${back(3)}-20`,
	note: "Misafir",
	idempotencyKey: key(),
});
eq(
	(await analyse()).months.at(-3)?.state,
	"MIXED_CONTEXT",
	"a stay of some days in the middle of a month is not its normal life",
);
await forget(stay.contextId);
const move = await createContextFact(db, USER, {
	dimension: "HOUSING",
	state: "ACTIVE",
	certainty: "CONFIRMED",
	effectiveDate: `${back(3)}-10`,
	note: "Yurt",
	idempotencyKey: key(),
});
view = await analyse();
eq(
	view.months.slice(-5).map((m) => m.state),
	[
		"DIFFERENT_CONTEXT",
		"DIFFERENT_CONTEXT",
		"MIXED_CONTEXT",
		"NOT_CONFIRMED",
		"COMPARABLE",
	],
	"months from before a move are another life; the month of the move is both",
);
await forget(move.contextId);

console.log("\n== A PLAN THE OWNER CAN WRITE ==");
await shut(back(2));
const proposalOf = async () =>
	(await list()).items.find((i) => i.kind === "BUDGET_PROPOSAL");
const first = await proposalOf();
eq(
	[first?.period, (first?.evidence as { options: unknown }).options],
	[
		thisMonth,
		[
			{
				id: "FIRST",
				mandatoryCeiling: "1000.00",
				discretionaryCeiling: "160.00",
			},
		],
	],
	"the first plan is the middle month, which own income covers",
);
eq(
	(await getMonthPlan(db, USER)).plan,
	null,
	"nothing is written without the owner",
);
await saveMonthPlan(db, USER, {
	month: thisMonth,
	mandatoryCeiling: "1000.00",
	discretionaryCeiling: "160.00",
	expectedRevisionNo: 0,
	idempotencyKey: key(),
});
eq(
	(await proposalOf())?.period ?? "none",
	Number(today.slice(8)) >= 20 ? addDays(`${thisMonth}-28`, 5).slice(0, 7) : "none",
	"with a plan, the next month waits for the last days",
);
await spend(thisMonth, 1, "200.00", {
	...fun,
	occurredAt: new Date(now.getTime() - 1000),
});
const exceeded = (await list()).items.find((i) => i.kind === "BUDGET_EXCEEDED");
eq(
	[exceeded?.subject, exceeded?.impact, exceeded?.action],
	["DISCRETIONARY_SPEND", "40.00", "REVIEW_SPENDING"],
	"a passed limit asks for a look at spending, not for a higher limit",
);

const { revisionNo: planNo } = await getMonthPlan(db, USER);
await voidMonthPlan(db, USER, {
	month: thisMonth,
	expectedRevisionNo: planNo,
	idempotencyKey: key(),
});
const without = (await list()).items;
eq(
	[
		without.some(
			(i) => i.kind === "BUDGET_PROPOSAL" && i.period === thisMonth,
		),
		without
			.filter((i) => i.kind === "DATA_MISSING")
			.some((i) => i.subject.includes("NO_PLAN")),
	],
	[false, false],
	"a plan that the owner removed is not asked for again",
);
await saveMonthPlan(db, USER, {
	month: thisMonth,
	mandatoryCeiling: "1000.00",
	discretionaryCeiling: "160.00",
	expectedRevisionNo: planNo + 1,
	idempotencyKey: key(),
});


console.log("\n== ANSWERS ==");
const answer = (
	item: { kind: string; subject: string; period: string; model: string },
	decision: string,
	over: Record<string, unknown> = {},
) => ({
	kind: item.kind,
	subject: item.subject,
	period: item.period,
	model: item.model,
	decision,
	expectedRevisionNo: 0,
	idempotencyKey: key(),
	...over,
});
const say = (input: object) => answerRecommendation(db, USER, input as never);
if (!exceeded) throw new Error("no item to answer");
const yes = answer(exceeded, "WILL_DO");
eq((await say(yes)).revisionNo, 1, "the owner answers");
eq((await say(yes)).idempotentReplay, true, "a repeated answer writes nothing");
eq(
	await codeOf(() => say({ ...yes, decision: "LATER" })),
	"RECOMMENDATION_IDEMPOTENCY_CONFLICT",
	"the same key with another answer is refused",
);
eq(
	await codeOf(() => say(answer(exceeded, "LATER"))),
	"RECOMMENDATION_REVISION_CONFLICT",
	"a stale answer is refused",
);
eq(
	await codeOf(() => say(answer({ ...exceeded, period: "2020-01" }, "LATER"))),
	"RECOMMENDATION_CHANGED",
	"an item that is not there cannot be answered",
);
eq(
	await codeOf(() => say(answer(exceeded, "DELETE"))),
	"RECOMMENDATION_INVALID_INPUT",
	"only the listed answers",
);
const after = (await list()).items.find((i) => i.kind === "BUDGET_EXCEEDED");
eq(
	[after?.hidden, after?.answer?.decision, after?.revisionNo],
	[true, "WILL_DO", 1],
	"an answered item is put aside, with its answer",
);
await spend(thisMonth, 1, "10.00", {
	...fun,
	occurredAt: new Date(now.getTime() - 1000),
});
eq(
	(await list()).items.find((i) => i.kind === "BUDGET_EXCEEDED")?.hidden,
	false,
	"and comes back when it is a fourth larger",
);
eq(
	await Promise.all(
		[
			"update budget_v3_recommendation_answers set decision = 'LATER'",
			"delete from budget_v3_recommendation_answers",
			"insert into budget_v3_recommendation_answers (user_id, kind, subject_key, context_signature, period, revision_no, decision, recommendation_json, recommendation_fingerprint, model_version, idempotency_key, request_fingerprint) select user_id, kind, subject_key, context_signature, period, 5, decision, recommendation_json, recommendation_fingerprint, model_version, 'x', request_fingerprint from budget_v3_recommendation_answers",
		].map((text) => codeOf(() => pg.query(text))),
	).then((codes) => codes.includes("OK")),
	false,
	"answers are append-only and have no gaps",
);

console.log("\n== DANGER ==");
const gaps = await gapsNow();
await gapAnswer(gaps, "NOT_FOR_ME");
await createIncomeEntitlement({
	db,
	userId: USER,
	sourceId: salary.id,
	idempotencyKey: key(),
	periodMonth: `${addDays(today, 10).slice(0, 7)}-01`,
	occurredAt: now,
	amount: "2000.00",
	expectedReceiptOn: addDays(today, 10),
	provenance: { type: "VERIFY", ref: key() },
});
const fewer = await gapsNow();
eq(
	[fewer.subject === gaps.subject, fewer.hidden],
	[false, true],
	"fewer gaps than were answered are no new question",
);
await gapAnswer(fewer, "SHOW_AGAIN");
eq((await gapsNow()).hidden, false, "the owner can bring it back");
await createBasicLivingTarget({
	db,
	userId: USER,
	effectivePeriodMonth: `${thisMonth}-01`,
	monthlyTargetAmount: "1000.00",
	currency: "TRY",
	sourceKind: "USER_APPROVED",
	idempotencyKey: key(),
});
const calm = await kinds();
eq(
	[calm.includes("SURPLUS_AVAILABLE"), calm.includes("SHORTAGE_PROJECTED")],
	[true, false],
	"with enough money the surplus shows",
);
const support = await source("FAMILY", "SUPPORT");
await createContextFact(db, USER, {
	dimension: "INCOME_END",
	incomeSourceId: salary.id,
	state: "PLANNED",
	certainty: "CONFIRMED",
	effectiveDate: addDays(today, 20),
	idempotencyKey: key(),
});
const danger = (await list()).items;
eq(
	danger.filter((i) => i.safety).map((i) => [i.kind, i.subject, i.evidence]),
	[
		[
			"INCOME_ENDING",
			salary.id,
			{ name: "SALARY", on: addDays(today, 20), reserve: false },
		],
	],
	"a confirmed end asks for preparation",
);
eq(
	danger.some((i) => i.kind === "SURPLUS_AVAILABLE"),
	false,
	"and no surplus is offered beside a danger",
);
const reserve = (from: number, until: number) =>
	createContextFact(db, USER, {
		dimension: "RESERVE",
		state: "ACTIVE",
		certainty: "CONFIRMED",
		amount: "100.00",
		effectiveDate: addDays(today, from),
		untilDate: addDays(today, until),
		note: "Geçiş",
		idempotencyKey: key(),
	});
const reserved = async () =>
	(
		(await list()).items.find((i) => i.kind === "INCOME_ENDING")?.evidence as {
			reserve: boolean;
		}
	).reserve;
await reserve(0, 10);
eq(await reserved(), false, "a reserve that ends before the income is not one");
await reserve(21, 60);
eq(await reserved(), true, "a reserve from the first day without income is");
const ending = danger.find((i) => i.kind === "INCOME_ENDING");
if (!ending) throw new Error("no ending");
await say(answer(ending, "NOT_FOR_ME"));
eq(
	(await list()).items.find((i) => i.kind === "INCOME_ENDING")?.hidden,
	false,
	"an answer cannot hide a danger",
);
void support;

await finish(close);
