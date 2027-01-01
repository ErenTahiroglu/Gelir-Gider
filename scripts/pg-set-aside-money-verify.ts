/**
 * Money that is set aside in the Midas account cannot leave it: every write
 * that would take it is refused with a stable code, not an unknown outcome.
 * Also: a repayment is not older than its debt,
 * and a purchase keeps its goal when the goal has ended. Real services, on
 * PGlite or with --real on PostgreSQL.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-set-aside-money-verify.ts [--real]
 */
import { setServerClockForTest } from "../src/credit-cards/clock.ts";
import {
	recordCreditCardPurchase,
	updateCreditCardPurchase,
	updateCreditCardPurchaseWithSplit,
} from "../src/credit-cards/purchases.ts";
import { createCreditCard } from "../src/credit-cards/service.ts";
import { createCreditCardPurchaseSplit } from "../src/credit-cards/splits.ts";
import {
	createIncomeReceipt,
	reviseIncomeReceipt,
	voidIncomeReceipt,
} from "../src/income/receipts.ts";
import { createIncomeSource } from "../src/income/sources.ts";
import { createProductLedgerAccount } from "../src/ledger/product-accounts.ts";
import { createManualExpense } from "../src/manual-expenses/service.ts";
import {
	createMidasAccount,
	createMidasAllocationTransfer,
	createMidasBucket,
} from "../src/midas/service.ts";
import {
	recordPersonPayableExpense,
	recordPersonReceivable,
	updatePersonReceivable,
	voidPersonObligation,
} from "../src/people/obligations.ts";
import { createPerson } from "../src/people/people.ts";
import { settlePersonReceivables } from "../src/people/person-settlement-orchestrator.ts";
import {
	recordPersonPayableSettlement,
	recordPersonReceivableSettlement,
	voidPersonSettlement,
} from "../src/people/settlements.ts";
import {
	cancelShortTermGoal,
	createShortTermGoal,
} from "../src/short-term-goals/service.ts";
import {
	codeOf,
	eq,
	finish,
	openVerifyDatabase,
	USER,
} from "./helpers/verify-db.ts";

const { db, close } = await openVerifyDatabase("set_aside_money");
setServerClockForTest(() => new Date("2027-06-15T12:00:00+03:00"));
const day = (d: number) =>
	new Date(`2027-06-${String(d).padStart(2, "0")}T12:00:00+03:00`);
const key = () => crypto.randomUUID();
const base = () => ({ db, userId: USER, idempotencyKey: key() });
const provenance = () => ({ type: "VERIFY", ref: key() });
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
const cash = await account("CASH", "ASSET");
const income = await account("INC", "INCOME");
const midas = await createMidasAccount({
	db,
	userId: USER,
	ledgerAccountId: bank,
});
const source = await createIncomeSource({
	db,
	userId: USER,
	code: "WORK",
	name: "Work",
	nature: "REGULAR",
	referenceMethod: "FIXED_MONTHLY",
	expectedMonthlyAmount: "1000.00",
	incomeLedgerAccountId: income,
	activeFrom: "2027-01-01",
});
const receive = (amount: string, destinationAccountId: string) =>
	createIncomeReceipt({
		...base(),
		sourceId: source.id,
		receivedAt: day(2),
		amount,
		destinationAccountId,
		provenance: provenance(),
	});
await receive("5000.00", cash);
const { incomeReceipt } = await receive("100.00", bank);

const {
	person: { personId },
} = await createPerson({
	...base(),
	displayName: "Person",
	relationship: "OTHER",
	occurredAt: day(1),
});
const lend = async (amount: string, on: number) =>
	(
		await recordPersonReceivable({
			...base(),
			personId,
			amount,
			fundingAssetAccountId: cash,
			occurredAt: day(on),
		})
	).obligation;
const loan = await lend("200.00", 3);
const repay = (obligationId: string, amount: string, on: number) =>
	recordPersonReceivableSettlement({
		...base(),
		obligationId,
		cashAmount: amount,
		destinationAssetAccountId: bank,
		occurredAt: day(on),
	});
const { settlement } = await repay(loan.obligationId, "200.00", 4);
const debt = await recordPersonPayableExpense({
	...base(),
	personId,
	amount: "40.00",
	budgetCategory: "MANDATORY_EXPENSE",
	occurredAt: day(3),
});

// All 300.00 in the account are set aside.
const pool = await createMidasBucket({
	db,
	userId: USER,
	midasAccountId: midas.id,
	code: "TRIP",
	name: "Trip",
	bucketType: "SHORT_TERM_GOAL",
} as never);
const move = (from: string | null, to: string | null, amount: string) =>
	createMidasAllocationTransfer({
		...base(),
		midasAccountId: midas.id,
		fromBucketId: from,
		toBucketId: to,
		amount,
		occurredAt: day(5),
	});
await move(null, pool.id, "300.00");

const undo = () =>
	voidPersonSettlement({
		...base(),
		settlementId: settlement.settlementId,
		expectedRevisionNo: 1,
		reason: "Entered twice",
	});
const refused: [string, () => Promise<unknown>][] = [
	["the undo of a repayment", undo],
	[
		"the repayment of an own debt",
		() =>
			recordPersonPayableSettlement({
				...base(),
				obligationId: debt.obligation.obligationId,
				amount: "40.00",
				sourceAssetAccountId: bank,
				occurredAt: day(6),
			}),
	],
	[
		"a new loan",
		() =>
			recordPersonReceivable({
				...base(),
				personId,
				amount: "10.00",
				fundingAssetAccountId: bank,
				occurredAt: day(6),
			}),
	],
	[
		"an expense",
		() =>
			createManualExpense(db, USER, {
				amount: "5.00",
				budgetCategory: "MANDATORY_EXPENSE",
				sourceAssetAccountId: bank,
				occurredAt: day(6),
				idempotencyKey: key(),
			} as never),
	],
	[
		"the undo of income",
		() =>
			voidIncomeReceipt({
				...base(),
				incomeReceiptId: incomeReceipt.incomeReceiptId,
				expectedRevisionNo: 1,
				reasonCode: "USER_VOID",
				provenance: provenance(),
			}),
	],
	[
		"a smaller income",
		() =>
			reviseIncomeReceipt({
				...base(),
				incomeReceiptId: incomeReceipt.incomeReceiptId,
				expectedRevisionNo: 1,
				receivedAt: day(2),
				amount: "10.00",
				destinationAccountId: bank,
				reasonCode: "USER_CORRECTION",
				provenance: provenance(),
			}),
	],
];
for (const [what, work] of refused) {
	eq(await codeOf(work), "MONEY_SET_ASIDE", `${what} cannot take money set aside`);
}
await move(pool.id, null, "300.00");
eq(await codeOf(undo), "OK", "the repayment is undone when the money is free");

// Dates of a repayment.
eq(
	await codeOf(() => repay(loan.obligationId, "10.00", 2)),
	"PEOPLE_SETTLEMENT_BEFORE_DEBT",
	"a repayment is not older than its debt",
);
eq(
	await codeOf(() => repay(loan.obligationId, "10.00", 3)),
	"OK",
	"a repayment on the day of the debt",
);
eq(
	await codeOf(() =>
		updatePersonReceivable({
			...base(),
			obligationId: loan.obligationId,
			expectedRevisionNo: 1,
			amount: "200.00",
			fundingAssetAccountId: cash,
			occurredAt: day(9),
		}),
	),
	"PEOPLE_SETTLEMENT_BEFORE_DEBT",
	"a debt does not move behind its repayment",
);

// A payment for all debts of a person takes only the debts of its day.
const newer = (
	await recordPersonReceivable({
		...base(),
		personId,
		amount: "50.00",
		fundingAssetAccountId: cash,
		dueDate: "2027-06-20",
		occurredAt: day(10),
	})
).obligation;
const settleAll = (amount: string, on: number) =>
	settlePersonReceivables({
		...base(),
		personId,
		cashAmount: amount,
		destinationAssetAccountId: cash,
		isCash: true,
		occurredAt: day(on),
	});
const paid = await settleAll("195.00", 5).catch((err) => err);
eq(
	[paid.code, paid.receivableApplied, paid.excess, paid.remainingReceivable],
	[undefined, "190.00", "5.00", "50.00"],
	"a payment is not stopped by a newer debt, and does not pay it",
);
eq(
	await codeOf(() => settleAll("10.00", 5)),
	"PEOPLE_SETTLEMENT_BEFORE_DEBT",
	"when only a newer debt is open the day is refused",
);
eq(
	await codeOf(() =>
		voidPersonObligation({
			...base(),
			obligationId: newer.obligationId,
			expectedRevisionNo: 1,
			reason: "Test",
		} as never),
	),
	"OK",
	"the newer debt has no payment",
);

const card = await createCreditCard({
	...base(),
	code: "CARD",
	displayName: "Card",
	issuer: "Bank",
	statementDay: 12,
	dueDay: 22,
	creditLimit: "10000.00",
	occurredAt: day(1),
} as never);
const goal = await createShortTermGoal({
	...base(),
	midasAccountId: midas.id,
	name: "Chair",
	fundingTarget: "90.00",
	occurredAt: day(1),
});
const buy = (shortTermGoalId: string | null) =>
	recordCreditCardPurchase({
		...base(),
		cardId: card.cardId,
		amount: "90.00",
		purchaseCategory: shortTermGoalId
			? "SHORT_TERM_PURCHASE"
			: "MANDATORY_EXPENSE",
		shortTermGoalId,
		occurredAt: day(7),
	});
const planned = await buy(goal.goalId);
// A planned purchase after its goal has ended.
await cancelShortTermGoal({
	...base(),
	goalId: goal.goalId,
	expectedRevisionNo: goal.revisionNo,
	occurredAt: day(13),
} as never);
const correct = (goalId: string, revision: number, merchant: string) =>
	updateCreditCardPurchase({
		...base(),
		eventId: planned.eventId,
		expectedRevisionNo: revision,
		amount: "90.00",
		purchaseCategory: "SHORT_TERM_PURCHASE",
		shortTermGoalId: goalId,
		merchant,
		occurredAt: day(7),
	});
eq(
	await codeOf(() => correct(goal.goalId, 1, "Shop")),
	"OK",
	"the purchase keeps a goal that has ended",
);
eq(
	await codeOf(() => buy(goal.goalId)),
	"CREDIT_CARD_INVALID_INPUT",
	"a new purchase cannot take it",
);

const shared = await recordCreditCardPurchase({
	...base(),
	cardId: card.cardId,
	amount: "60.00",
	purchaseCategory: "MANDATORY_EXPENSE",
	occurredAt: day(5),
});
const { split } = await createCreditCardPurchaseSplit({
	...base(),
	purchaseEventId: shared.eventId,
	method: "MANUAL",
	participants: [{ personId, shareAmount: "20.00" }],
	occurredAt: day(5),
});
await repay(split.participants[0]?.personObligationId as string, "20.00", 6);
eq(
	await codeOf(() =>
		updateCreditCardPurchase({
			...base(),
			eventId: shared.eventId,
			expectedRevisionNo: 1,
			amount: "60.00",
			purchaseCategory: "MANDATORY_EXPENSE",
			occurredAt: day(7),
		}),
	),
	"CREDIT_CARD_SPLIT_CONFLICT",
	"a shared purchase does not move without its share",
);
const moveShared = (on: number) =>
	updateCreditCardPurchaseWithSplit({
		db,
		userId: USER,
		purchaseEventId: shared.eventId,
		purchaseExpectedRevisionNo: 1,
		splitExpectedRevisionNo: 1,
		amount: "60.00",
		purchaseCategory: "MANDATORY_EXPENSE",
		occurredAt: day(on),
		purchaseIdempotencyKey: key(),
		splitMethod: "MANUAL",
		participants: [{ personId, shareAmount: "20.00" }],
		splitIdempotencyKey: key(),
	});
eq(
	[await codeOf(() => moveShared(7)), await codeOf(() => moveShared(4))],
	["CREDIT_CARD_SPLIT_CONFLICT", "OK"],
	"a shared purchase does not move behind the repayment of its share",
);

setServerClockForTest(null);
await finish(close);
