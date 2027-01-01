/**
 * Refunds of purchases: the money and the debt move on the day of the refund,
 * the personal spending of that month goes down, and the purchase and every
 * sealed report stay as they were.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-refunds-verify.ts [--real]
 */
import { resolveBudgetV2LiveSnapshot } from "../src/budget/live-resolver-v2.ts";
import { createBasicLivingTarget } from "../src/budget/basic-living-config-v2.ts";
import { processPendingBudgetV2CheckpointRequests } from "../src/budget/checkpoint-processor-v2.ts";
import { createCheckpointTriggerCard } from "../src/budget/checkpoint-trigger-card-v2.ts";
import { getCashFlow } from "../src/cash-flow/service.ts";
import { formatIstanbulPurchaseDate } from "../src/credit-cards/calendar.ts";
import {
	reconcileCreditCardStatement,
	payCreditCardStatement,
} from "../src/credit-cards/payments.ts";
import {
	recordCreditCardPurchase,
	updateCreditCardPurchase,
	voidCreditCardPurchase,
} from "../src/credit-cards/purchases.ts";
import {
	createCreditCard,
	createCreditCardStatement,
	getCreditCard,
} from "../src/credit-cards/service.ts";
import {
	getStatementReconciliation,
	getStatementReconciliationDraft,
	reconcileStatement,
} from "../src/credit-cards/statement-reconciliation.ts";
import {
	createCreditCardPurchaseSplit,
	voidCreditCardPurchaseSplit,
} from "../src/credit-cards/splits.ts";
import {
	getInstallmentSchedule,
	saveInstallmentSchedule,
} from "../src/installments/service.ts";
import { getLedgerAccountBalance } from "../src/ledger/balances.ts";
import { analyzeDuplicatesAgainstDb } from "../src/imports/dedup.ts";
import {
	archiveMoneyAccount,
	createProductLedgerAccount,
} from "../src/ledger/product-accounts.ts";
import {
	createManualExpense,
	updateManualExpense,
	voidManualExpense,
} from "../src/manual-expenses/service.ts";
import {
	createMidasAccount,
	ensureCoreEmergencyFundBucket,
} from "../src/midas/service.ts";
import { closeMonth, getMonthClose } from "../src/month-close-v3/service.ts";
import { recordOwnMoney } from "../src/own-money/service.ts";
import {
	listPersonObligations,
	voidPersonObligation,
} from "../src/people/obligations.ts";
import { createPerson } from "../src/people/people.ts";
import { settlePersonReceivables } from "../src/people/person-settlement-orchestrator.ts";
import {
	listPersonSettlements,
	recordPersonPayableSettlement,
	recordPersonReceivableSettlement,
	voidPersonSettlement,
} from "../src/people/settlements.ts";
import { calculatePersonalSpendInTransaction } from "../src/spending/personal-spend-calculator.ts";
import { consumptionBetween } from "../src/spending/consumption.ts";
import {
	getPurchaseRefunds,
	recordRefund,
	voidRefund,
} from "../src/refunds/service.ts";
import { getSpendingSummary } from "../src/spending-categories/analytics.ts";
import {
	codeOf,
	eq,
	finish,
	openVerifyDatabase,
	REAL,
	USER,
} from "./helpers/verify-db.ts";

const { pg, db, close } = await openVerifyDatabase("refunds");
const key = () => crypto.randomUUID();
const base = () => ({ db, userId: USER, idempotencyKey: key() });
const today = formatIstanbulPurchaseDate(new Date());
const previous = (month: string) =>
	new Date(Date.parse(`${month}-01T00:00:00Z`) - 1).toISOString().slice(0, 7);
/** The purchase is in the first month, the refund in the one after it. */
const refundMonth = previous(today.slice(0, 7));
const month = previous(refundMonth);
const dayOf = (m: string, day: number) => `${m}-${String(day).padStart(2, "0")}`;
const at = (day: number, m = month) =>
	new Date(`${dayOf(m, day)}T12:00:00+03:00`);

const account = async (code: string) =>
	(
		await createProductLedgerAccount({
			db,
			userId: USER,
			code,
			name: code,
			accountType: "ASSET",
		})
	).account.id;
const bank = await account("BANK");
const cash = await account("CASH");
for (const accountId of [bank, cash]) {
	await recordOwnMoney(db, USER, {
		kind: "OPENING",
		accountId,
		occurredOn: dayOf(month, 1),
		amount: "5000.00",
		idempotencyKey: key(),
	});
}
const midas = await createMidasAccount({
	db,
	userId: USER,
	ledgerAccountId: bank,
});
const card = async (code: string) =>
	(
		await createCreditCard({
			...base(),
			code,
			displayName: code,
			issuer: "Bank",
			statementDay: 1,
			dueDay: 15,
			creditLimit: "50000.00",
			occurredAt: at(1),
		})
	).cardId;
const buy = async (
	cardId: string,
	amount = "300.00",
	more: Record<string, unknown> = {},
) =>
	(
		await recordCreditCardPurchase({
			...base(),
			cardId,
			amount,
			purchaseCategory: "DISCRETIONARY_SPEND",
			merchant: "Shop",
			occurredAt: at(5),
			...more,
		} as never)
	).eventId;
const spend = async (amount: string) =>
	(
		(await createManualExpense(db, USER, {
			amount,
			sourceAssetAccountId: cash,
			budgetCategory: "MANDATORY_EXPENSE",
			occurredAt: at(5),
			idempotencyKey: key(),
		})) as { transactionId: string }
	).transactionId;
const person = async (displayName: string) =>
	(
		await createPerson({
			...base(),
			displayName,
			relationship: "FRIEND",
			occurredAt: at(1),
		} as never)
	).person.personId;

const refund = (
	purchaseId: string,
	amount: string,
	more: Record<string, unknown> = {},
) =>
	recordRefund(db, USER, {
		purchaseKind: "CARD",
		purchaseId,
		amount,
		occurredOn: dayOf(refundMonth, 10),
		idempotencyKey: key(),
		...more,
	} as never);
const undo = (id: string, idempotencyKey = key()) =>
	voidRefund(db, USER, id, { expectedRevisionNo: 1, idempotencyKey });
const debtOf = async (cardId: string) =>
	(await getCreditCard({ db, userId: USER, cardId } as never))?.liveLiabilityBalance;
const moneyIn = async (accountId: string) =>
	(await getLedgerAccountBalance({ db, userId: USER, accountId })).balance;
const nextMonthStart = (m: string) =>
	new Date(Date.parse(`${m}-28T12:00:00+03:00`) + 5 * 86_400_000)
		.toISOString()
		.slice(0, 7);
const linesOf = (m: string) =>
	db.transaction((tx) =>
		consumptionBetween(
			tx,
			USER,
			new Date(`${m}-01T00:00:00+03:00`),
			new Date(`${nextMonthStart(m)}-01T00:00:00+03:00`),
		),
	);
const own = async (m: string) =>
	(await linesOf(m)).reduce((total, l) => total + l.cents, 0n).toString();
const integrity = async () =>
	(
		await pg.query<{ n: string }>(
			"select count(*)::text as n from (select journal_entry_id from journal_lines group by 1 having sum(debit) <> sum(credit)) x",
		)
	).rows[0]?.n;

console.log("\n== A CARD REFUND IN PARTS, IN A LATER MONTH ==");
const openCard = await card("OPEN");
const openPurchase = await buy(openCard);
const cashBefore = [await moneyIn(bank), await moneyIn(cash)];
const first = await refund(openPurchase, "100.00");
eq(await debtOf(openCard), "200.00", "the debt of the card goes down");
eq(
	[await moneyIn(bank), await moneyIn(cash)],
	cashBefore,
	"no account gets money from a card refund",
);
eq(
	[await own(month), await own(refundMonth)],
	["30000", "-10000"],
	"the purchase month keeps its spending; the refund month gets less",
);
const line = (await linesOf(refundMonth))[0];
eq(
	[line?.source, line?.category, line?.subjectId],
	["REFUND", "DISCRETIONARY_SPEND", openPurchase],
	"the refund has the category of its purchase and points to it",
);
eq(
	await codeOf(() => refund(openPurchase, "200.01")),
	"REFUND_TOO_MUCH",
	"more than what is left of the purchase is refused",
);
await refund(openPurchase, "200.00");
const seen = await getPurchaseRefunds(db, USER, "CARD", openPurchase);
eq(
	[seen.gross, seen.refunded, seen.net, seen.refunds.length],
	["300.00", "300.00", "0.00", 2],
	"gross, refunded and net cost of the purchase",
);
eq(
	await codeOf(() => refund(openPurchase, "0.01")),
	"REFUND_TOO_MUCH",
	"nothing is left to refund",
);

console.log("\n== WHAT IS NOT A REFUND ==");
for (const [amount, name] of [
	["0.00", "zero"],
	["-5.00", "a negative amount"],
	["1.234", "a part of a kuruş"],
] as const) {
	eq(
		await codeOf(() => refund(openPurchase, amount)),
		"REFUND_INVALID_INPUT",
		`${name} is refused`,
	);
}
const second = await buy(openCard, "50.00");
eq(
	await codeOf(() => refund(second, "5.00", { occurredOn: dayOf(month, 4) })),
	"REFUND_BEFORE_PURCHASE",
	"a refund is not older than its purchase",
);
eq(
	await codeOf(() => refund(second, "5.00", { occurredOn: "2999-01-01" })),
	"REFUND_INVALID_INPUT",
	"a refund is not in the future",
);
eq(
	await codeOf(() => refund(key(), "5.00")),
	"REFUND_PURCHASE_NOT_FOUND",
	"an unknown purchase has no refund",
);
eq(
	await codeOf(() =>
		recordRefund(db, key(), {
			purchaseKind: "CARD",
			purchaseId: second,
			amount: "5.00",
			occurredOn: dayOf(refundMonth, 10),
			idempotencyKey: key(),
		}),
	),
	"REFUND_PURCHASE_NOT_FOUND",
	"the purchase of another user is not found",
);

console.log("\n== THE SAME REQUEST TWICE ==");
const same = key();
const once = await refund(second, "20.00", { idempotencyKey: same });
const twice = await refund(second, "20.00", { idempotencyKey: same });
eq(
	[twice.id === once.id, twice.idempotentReplay, await debtOf(openCard)],
	[true, true, "30.00"],
	"one record, one effect",
);
eq(
	await codeOf(() => refund(second, "21.00", { idempotencyKey: same })),
	"REFUND_IDEMPOTENCY_CONFLICT",
	"the same key with other data is refused",
);

console.log("\n== A REFUNDED PURCHASE DOES NOT CHANGE ==");
const cancel = (eventId: string) =>
	voidCreditCardPurchase({
		...base(),
		eventId,
		expectedRevisionNo: 1,
		occurredAt: new Date(),
	});
eq(
	await codeOf(() => cancel(second)),
	"PURCHASE_HAS_REFUND",
	"a refunded purchase cannot be cancelled",
);
const undoKey = key();
await undo(once.id, undoKey);
eq(
	[(await undo(once.id, undoKey)).idempotentReplay, await debtOf(openCard)],
	[true, "50.00"],
	"the undo of the refund gives the debt back, once",
);
eq(
	await codeOf(() => undo(once.id)),
	"REFUND_ALREADY_VOID",
	"an undone refund cannot be undone again",
);
await cancel(second);
eq(await debtOf(openCard), "0.00", "without a refund the purchase can go");
eq(
	await codeOf(() => refund(second, "5.00")),
	"REFUND_PURCHASE_NOT_FOUND",
	"a cancelled purchase has no refund",
);

console.log("\n== THE BUDGET ALERT ==");
// Before the first statement: the alert refuses one that is not checked.
await ensureCoreEmergencyFundBucket({
	db,
	userId: USER,
	midasAccountId: midas.id,
});
await createBasicLivingTarget({
	...base(),
	effectivePeriodMonth: `${month}-01`,
	monthlyTargetAmount: "10.00",
	currency: "TRY",
	sourceKind: "USER_APPROVED",
	occurredAt: at(1),
});
const livingCosts = async (m: string) =>
	(
		await resolveBudgetV2LiveSnapshot({
			db,
			userId: USER,
			periodMonth: `${m}-01`,
			asOf: new Date(at(28, m)),
		})
	).inputs.basicLivingFunding;
const [livingThen, livingNow] = [
	await livingCosts(month),
	await livingCosts(refundMonth),
];
const food = { purchaseCategory: "MANDATORY_EXPENSE" };
const foodCard = await card("FOOD");
const needed = await buy(foodCard, "500.00", food);
await buy(foodCard, "100.00", { ...food, occurredAt: at(6, refundMonth) });
await refund(needed, "60.00");
eq(
	[livingThen, livingNow, await livingCosts(month), await livingCosts(refundMonth)],
	["10.00", "10.00", "500.00", "40.00"],
	"the basic living costs of the alert go down in the month of the refund",
);

// A refund line can be larger than the other lines of the same owner.
const payer = await account("PAYER");
await recordOwnMoney(db, USER, {
	kind: "OPENING",
	accountId: payer,
	occurredOn: dayOf(month, 1),
	amount: "5000.00",
	idempotencyKey: key(),
});
const inputsNow = async () =>
	(
		await resolveBudgetV2LiveSnapshot({
			db,
			userId: USER,
			periodMonth: `${refundMonth}-01`,
			asOf: at(28, refundMonth),
		})
	).inputs;
// The job needs payments at different moments.
let payDay = 14;
const withRefundLine = async (
	name: string,
	owner: "PERSONAL" | "EXTERNAL_PERSON",
	refundLine = "60.00",
	billed = "40.00",
	more = {},
) => {
	const cardId = await card(name);
	const personId = await person(name);
	const statement = (cycleMonth: string, statementAmount: string, day: Date) =>
		createCreditCardStatement({
			...base(),
			midasAccountId: midas.id,
			cardId,
			cycleMonth,
			statementAmount,
			reservePlacement: "OUTSIDE_MIDAS",
			occurredAt: day,
		});
	const pay = (statementId: string, day: Date) =>
		payCreditCardStatement({
			...base(),
			statementId,
			expectedRevisionNo: 1,
			paymentMethod: "OUTSIDE_MIDAS",
			outsidePaymentAssetAccountId: payer,
			occurredAt: day,
		});
	const first = await buy(cardId, "300.00");
	await pay((await statement(month, "300.00", at(6))).statementId, at(7));
	await refund(first, "60.00");
	await createCheckpointTriggerCard({
		...base(),
		creditCardId: cardId,
		status: "ENABLED",
		sourceKind: "USER_APPROVED",
		occurredAt: at(1),
	} as never);
	const occurredAt = at(5, refundMonth);
	const second = await buy(cardId, "100.00", { occurredAt, ...more });
	await createCreditCardPurchaseSplit({
		...base(),
		purchaseEventId: second,
		method: "EQUAL",
		participants: [{ personId }],
		occurredAt,
	});
	const split = (
		await pg.query<{ id: string }>(
			"select id from credit_card_purchase_split_revisions order by created_at desc limit 1",
		)
	).rows[0]?.id;
	const half = {
		componentType: "PURCHASE",
		amount: "50.00",
		purchaseEventId: second,
		purchaseSplitRevisionId: split,
	};
	const next = await statement(refundMonth, billed, at(12, refundMonth));
	await reconcileStatement({
		...base(),
		statementId: next.statementId,
		statementRevisionId: next.revisionId,
		components: [
			{ ...half, ownership: "PERSONAL" },
			{ ...half, ownership: "EXTERNAL_PERSON", personId },
			{
				componentType: "ADJUSTMENT",
				amount: refundLine,
				ownership: owner,
				...(owner === "PERSONAL" ? {} : { personId }),
				adjustmentKind: "REFUND",
			},
		],
		occurredAt: at(13, refundMonth),
	} as never);
	const live = await codeOf(inputsNow);
	await pay(next.statementId, at(payDay++, refundMonth));
	return live;
};
eq(
	[
		await withRefundLine("NEG_OWN", "PERSONAL"),
		await withRefundLine("NEG_ADA", "EXTERNAL_PERSON"),
	],
	["OK", "OK"],
	"a share below zero does not stop the older budget",
);
const pending = await processPendingBudgetV2CheckpointRequests({
	db,
	now: new Date(),
} as never);
eq(
	[pending.failedReport, pending.persisted],
	[0, 2],
	"nor the job that writes its reports",
);
const sumOf = async () => {
	const inputs = await inputsNow().catch(() => null);
	return (
		Number(inputs?.currentObligations) + Number(inputs?.basicLivingFunding)
	);
};
const sumBefore = await sumOf();
await withRefundLine("OVERLAP", "PERSONAL", "30.00", "70.00", food);
eq(
	(await sumOf()) - sumBefore,
	50,
	"a cost of living on a statement with a refund line counts one time",
);
const partCard = await card("PART");
const sumThen = await sumOf();
const meal = await buy(partCard, "100.00", {
	...food,
	occurredAt: at(5, refundMonth),
});
await refund(meal, "30.00");
const mealBill = await createCreditCardStatement({
	...base(),
	midasAccountId: midas.id,
	cardId: partCard,
	cycleMonth: refundMonth,
	statementAmount: "100.00",
	reservePlacement: "OUTSIDE_MIDAS",
	occurredAt: at(9, refundMonth),
});
await reconcileStatement({
	...base(),
	statementId: mealBill.statementId,
	statementRevisionId: mealBill.revisionId,
	components: [
		{
			componentType: "PURCHASE",
			amount: "100.00",
			ownership: "PERSONAL",
			purchaseEventId: meal,
		},
	],
	occurredAt: at(9, refundMonth),
} as never);
eq(
	(await sumOf()) - sumThen,
	100,
	"the refunded part of a billed living cost is not subtracted again",
);

console.log("\n== A REFUND AFTER THE CARD IS PAID ==");
const paidCard = await card("PAID");
const paid = await buy(paidCard);
const { statementId } = await createCreditCardStatement({
	...base(),
	midasAccountId: midas.id,
	cardId: paidCard,
	cycleMonth: month,
	statementAmount: "300.00",
	reservePlacement: "OUTSIDE_MIDAS",
	occurredAt: at(6),
});
await payCreditCardStatement({
	...base(),
	statementId,
	expectedRevisionNo: 1,
	paymentMethod: "OUTSIDE_MIDAS",
	outsidePaymentAssetAccountId: cash,
	occurredAt: at(7),
});
const late = await refund(paid, "300.00");
eq(await debtOf(paidCard), "-300.00", "the bank owes the card: shown as such");
eq(
	(await getCashFlow(db, USER, {} as never)) !== null,
	true,
	"the dashboard reads a card in credit",
);
const next = await buy(paidCard, "120.00", { occurredAt: at(12, refundMonth) });
eq(await debtOf(paidCard), "-180.00", "a new purchase uses the credit");
const mistyped = await buy(paidCard, "50.00", {
	occurredAt: at(12, refundMonth),
});
eq(
	[await codeOf(() => cancel(mistyped)), await debtOf(paidCard)],
	["OK", "-180.00"],
	"a purchase typed by mistake on a card in credit can be cancelled",
);
eq(
	await codeOf(() =>
		updateCreditCardPurchase({
			...base(),
			eventId: next,
			expectedRevisionNo: 1,
			amount: "120.00",
			purchaseCategory: "MANDATORY_EXPENSE",
			merchant: "Shop",
			occurredAt: at(12, refundMonth),
		} as never),
	),
	"OK",
	"its other fields can still be corrected",
);
await refund(next, "120.00", { occurredOn: dayOf(refundMonth, 13) });
eq(await debtOf(paidCard), "-300.00", "the credit is there again");
await undo(late.id);
eq(await debtOf(paidCard), "0.00", "the undo takes the credit back");
eq(
	await codeOf(() => cancel(paid)),
	"CREDIT_CARD_LIABILITY_SHORTFALL",
	"a paid purchase still cannot be erased by a cancel",
);

const netCard = await card("NET");
const netPurchase = await buy(netCard, "300.00");
const netStatement = await createCreditCardStatement({
	...base(),
	midasAccountId: midas.id,
	cardId: netCard,
	cycleMonth: refundMonth,
	statementAmount: "240.00",
	reservePlacement: "OUTSIDE_MIDAS",
	occurredAt: at(12, refundMonth),
});
await refund(netPurchase, "60.00");
const draft = await getStatementReconciliationDraft({
	db,
	userId: USER,
	cardId: netCard,
	statementId: netStatement.statementId,
});
eq(
	draft.purchases.map((p) => [p.amount, p.remainingAmount]),
	[["300.00", "240.00"]],
	"the statement check offers what the bank still bills",
);

const lateCard = await card("LATE");
const billed = await buy(lateCard, "300.00");
const lateStatement = await createCreditCardStatement({
	...base(),
	midasAccountId: midas.id,
	cardId: lateCard,
	cycleMonth: refundMonth,
	statementAmount: "300.00",
	reservePlacement: "OUTSIDE_MIDAS",
	occurredAt: at(6, refundMonth),
});
await refund(billed, "60.00");
const readiness = await reconcileCreditCardStatement({
	db,
	userId: USER,
	statementId: lateStatement.statementId,
});
eq(
	[readiness.liabilityCoverage, readiness.liabilityAfterPayment],
	["READY", "-60.00"],
	"a refund after the statement does not close its payment",
);
eq(
	await codeOf(() =>
		payCreditCardStatement({
			...base(),
			statementId: lateStatement.statementId,
			expectedRevisionNo: 1,
			paymentMethod: "OUTSIDE_MIDAS",
			outsidePaymentAssetAccountId: cash,
			occurredAt: at(14, refundMonth),
		}),
	),
	"OK",
	"a statement from before the refund is paid in full",
);
eq(await debtOf(lateCard), "-60.00", "then the bank owes the refund");

// The next statement has the refund as a line of its own.
const newer = await buy(lateCard, "100.00", { occurredAt: at(20, refundMonth) });
const nextStatement = await createCreditCardStatement({
	...base(),
	midasAccountId: midas.id,
	cardId: lateCard,
	cycleMonth: today.slice(0, 7),
	statementAmount: "40.00",
	reservePlacement: "OUTSIDE_MIDAS",
	occurredAt: new Date(),
});
const check = (refundLine: string) =>
	reconcileStatement({
		...base(),
		statementId: nextStatement.statementId,
		statementRevisionId: nextStatement.revisionId,
		components: [
			{
				componentType: "PURCHASE",
				amount: "100.00",
				ownership: "PERSONAL",
				purchaseEventId: newer,
			},
			{
				componentType: "ADJUSTMENT",
				amount: refundLine,
				ownership: "PERSONAL",
				adjustmentKind: "REFUND",
			},
		],
	});
eq(
	[await codeOf(() => check("50.00")), await codeOf(() => check("60.00"))],
	["CREDIT_CARD_STATEMENT_RECONCILIATION_NOT_BALANCED", "OK"],
	"a refund line lowers the sum of the statement",
);
const checked = await getStatementReconciliation({
	db,
	userId: USER,
	statementId: nextStatement.statementId,
});
eq(
	[checked.status, checked.personalCents.toString()],
	["RECONCILED", "4000"],
	"and the checked statement keeps it",
);

// An old refund says nothing about a statement that came after it.
const gapCard = await card("GAP");
const exceedsNow = async () =>
	JSON.stringify(await getCashFlow(db, USER, {} as never)).includes(
		"STATEMENT_EXCEEDS_RECORDED_DEBT",
	);
await buy(gapCard, "200.00");
const beforeGap = await exceedsNow();
await refund(
	await buy(gapCard, "200.00"),
	"200.00",
);
await createCreditCardStatement({
	...base(),
	midasAccountId: midas.id,
	cardId: gapCard,
	cycleMonth: today.slice(0, 7),
	statementAmount: "300.00",
	reservePlacement: "OUTSIDE_MIDAS",
	occurredAt: new Date(),
});
eq(
	[beforeGap, await exceedsNow()],
	[false, true],
	"a statement above the debt is a gap, whatever was refunded before it",
);

console.log("\n== MONEY BACK INTO AN ACCOUNT ==");
const toCash = await refund(paid, "40.00", { accountId: cash });
eq(
	[await debtOf(paidCard), await moneyIn(cash)],
	["0.00", "4440.00"],
	"a card purchase refunded in cash leaves the card alone",
);
await undo(toCash.id);
const incomeRow = (amount: string) => ({
	rowOrdinal: 0,
	recordType: "INCOME_RECEIPT",
	rawRowHash: "a".repeat(64),
	semanticFingerprint: "b".repeat(64),
	externalTransactionIdHash: null,
	initialStatus: "READY",
	payload: {
		recordType: "INCOME_RECEIPT",
		incomeSourceId: key(),
		destinationAccountId: cash,
		amount,
	},
	occurredAt: at(10, refundMonth),
});
const looked = async (amount: string) =>
	(
		await db.transaction((tx) =>
			analyzeDuplicatesAgainstDb(tx, USER, "GENERIC", [
				incomeRow(amount) as never,
			]),
		)
	).rowsWithStatus[0]?.candidates.map((c) => c.candidateType);
const known = await refund(paid, "41.00", { accountId: cash });
eq(
	[await looked("41.00"), await looked("42.00")],
	[["PURCHASE_REFUND"], []],
	"the bank row of a refund asks before it becomes income",
);
await undo(known.id);
eq(await looked("41.00"), [], "an undone refund does not ask");
const shortLived = await account("CLOSED");
const intoClosed = await refund(paid, "5.00", { accountId: shortLived });
await recordOwnMoney(db, USER, {
	kind: "TRANSFER",
	accountId: shortLived,
	toAccountId: cash,
	occurredOn: dayOf(refundMonth, 11),
	amount: "5.00",
	idempotencyKey: key(),
});
await archiveMoneyAccount({ db, userId: USER, accountId: shortLived });
eq(
	await codeOf(() => undo(intoClosed.id)),
	"REFUND_ACCOUNT_INVALID",
	"a refund into an archived account is not undone",
);
const groceries = await spend("80.00");
const manual = await refund(groceries, "30.00", {
	purchaseKind: "MANUAL",
	accountId: bank,
});
eq(
	[await moneyIn(bank), await moneyIn(cash)],
	["5030.00", "4325.00"],
	"a cash purchase can be refunded into another account",
);
eq(
	await codeOf(() => refund(groceries, "5.00", { purchaseKind: "MANUAL" })),
	"REFUND_INVALID_INPUT",
	"a cash purchase needs the account that got the money",
);
eq(
	await codeOf(() =>
		voidManualExpense(db, USER, groceries, {
			expectedRevisionNo: 1,
			idempotencyKey: key(),
		}),
	),
	"PURCHASE_HAS_REFUND",
	"a refunded cash purchase cannot be cancelled",
);
eq(
	await codeOf(() =>
		updateManualExpense(db, USER, groceries, {
			expectedRevisionNo: 1,
			amount: "10.00",
			idempotencyKey: key(),
		} as never),
	),
	"PURCHASE_HAS_REFUND",
	"nor made smaller",
);
eq(
	await codeOf(() => refund(paid, "1.00", { accountId: key() })),
	"REFUND_ACCOUNT_INVALID",
	"an unknown account is refused",
);

console.log("\n== A SHARED PURCHASE ==");
const ada = await person("Ada");
const bora = await person("Bora");
const sharedCard = await card("SHARED");
const shared = await buy(sharedCard, "100.00");
const { split } = await createCreditCardPurchaseSplit({
	...base(),
	purchaseEventId: shared,
	method: "EQUAL",
	participants: [{ personId: ada }, { personId: bora }],
	occurredAt: at(5),
});
const openOf = async (personId: string) =>
	(await listPersonObligations({ db, userId: USER, personId } as never))
		.map((o) => [o.direction, o.remainingAmount, o.status])
		.sort();
const receivable = async (personId: string) =>
	(
		(await listPersonObligations({ db, userId: USER, personId } as never)).find(
			(o) => o.direction === "RECEIVABLE",
		) as { obligationId: string }
	).obligationId;
// Bora has paid; Ada still owes.
await recordPersonReceivableSettlement({
	...base(),
	obligationId: await receivable(bora),
	cashAmount: "33.33",
	destinationAssetAccountId: cash,
	occurredAt: at(8),
});
const before = await own(refundMonth);
const sharedRefund = await refund(shared, "60.00");
const parts = (await getPurchaseRefunds(db, USER, "CARD", shared)).refunds[0];
eq(
	[
		parts?.userShare,
		parts?.people.map((p) => p.amount).sort(),
		await debtOf(sharedCard),
	],
	["20.00", ["20.00", "20.00"], "40.00"],
	"everyone gets the same part of the refund, to the kuruş",
);
eq(
	[await openOf(ada), await openOf(bora)],
	[
		[["RECEIVABLE", "13.33", "OPEN"]],
		[
			["PAYABLE", "20.00", "OPEN"],
			["RECEIVABLE", "0.00", "SETTLED"],
		],
	],
	"Ada owes less; Bora has already paid, so the owner owes Bora",
);
eq(
	(BigInt(await own(refundMonth)) - BigInt(before)).toString(),
	"-2000",
	"only the share of the owner lowers the spending",
);
eq(
	(await linesOf(refundMonth)).filter((l) => l.source === "DEBT").length,
	0,
	"what the owner now owes is not spending",
);
eq(
	await codeOf(() =>
		voidCreditCardPurchaseSplit({
			...base(),
			splitId: split.splitId,
			expectedRevisionNo: 1,
		} as never),
	),
	"PURCHASE_HAS_REFUND",
	"the split of a refunded purchase does not change",
);
eq(
	await codeOf(async () =>
		voidPersonSettlement({
			...base(),
			settlementId: (
				await listPersonSettlements({
					db,
					userId: USER,
					obligationId: await receivable(ada),
				})
			)[0]?.settlementId as string,
			expectedRevisionNo: 1,
			reason: "x",
		}),
	),
	"PURCHASE_HAS_REFUND",
	"a part of a refund is undone only with the refund",
);
const owedBora = (
	await listPersonObligations({ db, userId: USER, personId: bora } as never)
).find((o) => o.direction === "PAYABLE") as { obligationId: string };
eq(
	await codeOf(() =>
		voidPersonObligation({
			...base(),
			obligationId: owedBora.obligationId,
			expectedRevisionNo: 1,
		}),
	),
	"PURCHASE_HAS_REFUND",
	"nor the debt to Bora",
);
eq(
	await codeOf(() =>
		refund(shared, "30.00", {
			shares: [{ personId: ada, amount: "13.34" }],
		}),
	),
	"REFUND_TOO_MUCH",
	"nobody gets back more than the own part",
);
const adaOnly = await refund(shared, "10.00", {
	shares: [{ personId: ada, amount: "10.00" }],
});
eq(
	[
		(await openOf(ada)).map((o) => o[1]),
		(await getPurchaseRefunds(db, USER, "CARD", shared)).netUserShare,
	],
	[["3.33"], "13.34"],
	"a refund can be for one person only",
);
const repaid = await recordPersonPayableSettlement({
	...base(),
	obligationId: owedBora.obligationId,
	amount: "20.00",
	sourceAssetAccountId: cash,
	occurredAt: at(20, refundMonth),
});
eq(
	await codeOf(() => undo(sharedRefund.id)),
	"REFUND_SHARE_ALREADY_PAID",
	"when Bora has the money, the refund cannot be undone",
);
await voidPersonSettlement({
	...base(),
	settlementId: repaid.settlement.settlementId,
	expectedRevisionNo: 1,
	reason: "x",
});
await undo(adaOnly.id);
await undo(sharedRefund.id);
eq(
	[
		(await openOf(ada)).map((o) => o[1]),
		(await openOf(bora)).filter((o) => o[2] === "OPEN").length,
		await debtOf(sharedCard),
		await own(refundMonth),
	],
	[["33.33"], 0, "100.00", before],
	"the undo brings everything back",
);
await refund(shared, "0.01");
await refund(shared, "99.99");
eq(
	[
		(await openOf(ada)).map((o) => o[1]),
		(await getPurchaseRefunds(db, USER, "CARD", shared)).netUserShare,
		await debtOf(sharedCard),
	],
	[["0.00"], "0.00", "0.00"],
	"parts of any size add up to the whole purchase",
);

const cem = await person("Cem");
const half = await buy(sharedCard, "100.00");
await createCreditCardPurchaseSplit({
	...base(),
	purchaseEventId: half,
	method: "EQUAL",
	participants: [{ personId: cem }],
	occurredAt: at(5),
});
await recordPersonReceivableSettlement({
	...base(),
	obligationId: await receivable(cem),
	cashAmount: "30.00",
	destinationAssetAccountId: cash,
	occurredAt: at(8),
});
const halfRefund = await refund(half, "100.00");
eq(
	await openOf(cem),
	[
		["PAYABLE", "30.00", "OPEN"],
		["RECEIVABLE", "0.00", "SETTLED"],
	],
	"a part that was paid becomes a debt, the rest is not owed any more",
);
eq(
	[await codeOf(() => undo(halfRefund.id)), await openOf(cem)],
	[
		"OK",
		[
			["PAYABLE", "0.00", "VOID"],
			["RECEIVABLE", "20.00", "OPEN"],
		],
	],
	"and the undo takes both back",
);

console.log("\n== INSTALMENTS ==");
const planCard = await card("PLAN");
const plan = await buy(planCard, "600.00", { installmentCount: 3 });
const rows = (amounts: string[]) =>
	amounts.map((amount, i) => ({
		dueDate: dayOf(i ? today.slice(0, 7) : refundMonth, 15 + i),
		amount,
	}));
const schedule = (amounts: string[], expectedRevisionNo: number) =>
	saveInstallmentSchedule(db, USER, {
		purchaseEventId: plan,
		rows: rows(amounts),
		expectedRevisionNo,
		idempotencyKey: key(),
	});
await schedule(["200.00", "200.00", "200.00"], 0);
await refund(plan, "150.00");
const stale = await getInstallmentSchedule(db, USER, plan);
eq(
	[stale.state, stale.purchaseAmount],
	["STALE", "450.00"],
	"the old rows do not match any more; the net cost is the new total",
);
eq(
	await codeOf(() => schedule(["200.00", "200.00", "200.00"], 1)),
	"INSTALLMENT_INVALID_INPUT",
	"rows above the net cost are refused",
);
await schedule(["150.00", "150.00", "150.00"], 1);
eq(
	(await getInstallmentSchedule(db, USER, plan)).state,
	"COMPLETE",
	"the new rows of the bank complete the plan",
);

console.log("\n== THE OTHER READERS OF SPENDING ==");
const spent = (await own(refundMonth)) as string;
const older = (from: string, to: string) =>
	db.transaction((tx) =>
		calculatePersonalSpendInTransaction({
			db: tx,
			userId: USER,
			start: new Date(`${from}T00:00:00+03:00`),
			end: new Date(`${to}T00:00:00+03:00`),
		}),
	);
eq(
	(
		await older(dayOf(refundMonth, 1), dayOf(today.slice(0, 7), 1))
	).totalPersonalSpendCents.toString(),
	spent,
	"the alert counts the same",
);
eq(
	(await older(dayOf(refundMonth, 10), dayOf(refundMonth, 11))).hasSpending,
	false,
	"a day with only a refund is a day without spending",
);
eq(
	(await getSpendingSummary(db, USER, refundMonth)).totalPersonalSpending,
	`-${(-Number(spent) / 100).toFixed(2)}`,
	"the category summary counts the same",
);

console.log("\n== A SEALED MONTH STAYS ==");
const closeOf = (m: string, expectedRevisionNo = 0) =>
	closeMonth(db, USER, {
		month: m,
		expectedRevisionNo,
		recordsConfirmed: true,
		familyRecordsConfirmed: true,
		idempotencyKey: key(),
	});
await closeOf(month);
await closeOf(refundMonth);
const sealed = await pg.query<{ f: string }>(
	"select string_agg(close_fingerprint || close_json::text, '|' order by period_month) as f from budget_v3_month_closes",
);
await undo(first.id);
eq(
	Boolean((await getMonthClose(db, USER, month)).changedSinceClose),
	false,
	"the month of the purchase does not change",
);
eq(
	Boolean((await getMonthClose(db, USER, refundMonth)).changedSinceClose),
	true,
	"the month of the refund says that it changed since the close",
);
eq(
	(
		await pg.query<{ f: string }>(
			"select string_agg(close_fingerprint || close_json::text, '|' order by period_month) as f from budget_v3_month_closes",
		)
	).rows,
	sealed.rows,
	"no sealed close was written again",
);

console.log("\n== THE DATABASE KEEPS THE RULE ==");
const source = (
	await pg.query<{ id: string; payload: Record<string, unknown> }>(
		"select r.id, r.payload from transaction_revisions r join canonical_transactions t on t.id = r.transaction_id where t.kind = 'PURCHASE_REFUND' and r.operation = 'CREATE' and r.payload->>'purchaseId' = $1",
		[plan],
	)
).rows[0];
const direct = async (payload: Record<string, unknown>, day = 10) => {
	try {
		const direct = `direct-${key()}`;
		const { rows: made } = await pg.query<{ id: string }>(
			"insert into canonical_transactions (user_id, kind, creation_idempotency_key, creation_fingerprint) values ($1, 'PURCHASE_REFUND', $2, repeat('b', 64)) returning id",
			[USER, direct],
		);
		await pg.query(
			"insert into transaction_revisions (user_id, transaction_id, revision_no, operation, occurred_at, payload, idempotency_key, revision_fingerprint) values ($1, $2, 1, 'CREATE', $3, $4, $5, repeat('b', 64))",
			[USER, made[0]?.id, at(day, refundMonth), payload, direct],
		);
		return "OK";
	} catch (err) {
		return (err as Error).message.slice(0, 15);
	}
};
eq(
	await direct({
		...source?.payload,
		amount: "450.01",
		userShare: "450.01",
	}),
	"REFUND_TOO_MUCH",
	"a direct write above the purchase is refused",
);
for (const [fields, words] of [
	[{ amount: "1.005", userShare: "1.005" }, "A refund has an"],
	[{ amount: "1.00", userShare: "1.00", people: "x" }, "A refund has an"],
	[{ amount: "1.00", userShare: "5000.00" }, "The parts of a "],
	[{ amount: "1.00", userShare: "1.00", purchaseId: key() }, "The two names o"],
	[{ amount: "1.00", userShare: 1 }, "The parts of a "],
	[{ amount: "1.00", userShare: "1.000" }, "The parts of a "],
	[
		{
			amount: "1.00",
			userShare: "-5.00",
			people: [{ personId: key(), amount: "6.00" }],
		},
		"The parts of a ",
	],
	[
		{
			amount: "1.00",
			userShare: "0.00",
			people: [{ personId: key(), amount: 1 }],
		},
		"The parts of a ",
	],
	[
		{
			amount: "1.00",
			userShare: "0.00",
			people: [{ personId: key(), amount: "1.000" }],
		},
		"The parts of a ",
	],
	[
		{
			amount: "1.00",
			userShare: "61.00",
			people: [{ personId: key(), amount: "-60.00" }],
		},
		"The parts of a ",
	],
	[
		{ amount: "1.00", userShare: "1.00", people: [{ personId: key() }] },
		"The parts of a ",
	],
] as const) {
	eq(
		await direct({ ...source?.payload, ...fields }),
		words,
		`the database refuses ${JSON.stringify(fields).slice(0, 40)}`,
	);
}

if (REAL) {
	console.log("\n== TWO REFUNDS AT THE SAME MOMENT ==");
	const raced = await buy(openCard, "100.00");
	const results = await Promise.all(
		[1, 2, 3, 4].map(() => codeOf(() => refund(raced, "60.00"))),
	);
	eq(
		results.sort(),
		["OK", "REFUND_TOO_MUCH", "REFUND_TOO_MUCH", "REFUND_TOO_MUCH"],
		"only one of them fits",
	);
	const other = await buy(openCard, "100.00");
	const [a, b] = await Promise.all([
		codeOf(() => refund(other, "60.00")),
		codeOf(() => cancel(other)),
	]);
	eq(
		[a, b].filter((code) => code === "OK").length,
		1,
		"a refund and a cancel cannot both win",
	);
	const friends = [await person("Race A"), await person("Race B")];
	const repay = (personId: string) =>
		codeOf(() =>
			settlePersonReceivables({
				...base(),
				personId,
				cashAmount: "10.00",
				destinationAssetAccountId: cash,
				isCash: true,
				occurredAt: at(12, refundMonth),
			}),
		);
	const together: string[] = [];
	for (let round = 0; round < 8; round++) {
		const dinner = await buy(openCard, "300.00");
		await createCreditCardPurchaseSplit({
			...base(),
			purchaseEventId: dinner,
			method: "EQUAL",
			participants: friends.map((personId) => ({ personId })),
			occurredAt: at(5),
		});
		let id = "";
		together.push(
			...(await Promise.all([
				codeOf(async () => {
					id = (await refund(dinner, "60.00", { accountId: cash })).id;
				}),
				...friends.toReversed().map(repay),
			])),
		);
		if (!id) id = (await refund(dinner, "60.00", { accountId: cash })).id;
		together.push(
			...(await Promise.all([
				codeOf(() => undo(id)),
				...friends.toReversed().map(repay),
			])),
		);
	}
	eq(
		[...new Set(together)],
		["OK"],
		"refunds, undos and repayments of two people do not block each other",
	);
}
const mover = await buy(await card("MOVED"), "70.00");
await updateCreditCardPurchase({
	...base(),
	eventId: mover,
	expectedRevisionNo: 1,
	amount: "70.00",
	purchaseCategory: "DISCRETIONARY_SPEND",
	occurredAt: at(5, refundMonth),
} as never);
eq(
	await Promise.all(
		[month, refundMonth].map(
			async (m) =>
				(await linesOf(m)).filter((l) => l.subjectId === mover).length,
		),
	),
	[0, 1],
	"a purchase whose day was corrected is in its new month only",
);
await refund(
	await buy(sharedCard, "900.00", { purchaseCategory: "MANDATORY_EXPENSE" }),
	"900.00",
);
const lowMonth = (
	(await getCashFlow(db, USER, { month: refundMonth } as never)) as unknown as {
		window: Record<string, { value: unknown; state: string }>;
	}
).window;
eq(
	[
		String(lowMonth.necessaryOutflow?.value).startsWith("-"),
		lowMonth.coverageBp?.state,
		lowMonth.deficit?.value,
	],
	[true, "NOT_APPLICABLE", "0.00"],
	"a month with more refunds than spending can be read",
);
eq(await integrity(), "0", "every entry of the ledger balances");

await finish(close);
