/**
 * What the readers of a period load, and how each of them takes a refund.
 * Every check here was seen to fail when its rule is taken out of the code.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-period-readers-verify.ts
 */
import { analyseBehavior } from "../src/behavior/analysis.ts";
import { createBasicLivingTarget } from "../src/budget/basic-living-config-v2.ts";
import { resolveBudgetV2LiveSnapshot } from "../src/budget/live-resolver-v2.ts";
import { setServerClockForTest } from "../src/credit-cards/clock.ts";
import {
	payCreditCardStatement,
} from "../src/credit-cards/payments.ts";
import {
	recordCreditCardOpeningBalance,
	recordCreditCardPurchase,
	updateCreditCardOpeningBalance,
	updateCreditCardPurchase,
} from "../src/credit-cards/purchases.ts";
import {
	archiveCreditCard,
	createCreditCard,
	createCreditCardStatement,
} from "../src/credit-cards/service.ts";
import { createCreditCardPurchaseSplit } from "../src/credit-cards/splits.ts";
import {
	saveInstallmentSchedule,
	upcomingInstallments,
} from "../src/installments/service.ts";
import { createProductLedgerAccount } from "../src/ledger/product-accounts.ts";
import {
	createManualExpense,
	updateManualExpense,
} from "../src/manual-expenses/service.ts";
import {
	createMidasAccount,
	ensureCoreEmergencyFundBucket,
} from "../src/midas/service.ts";
import { recordOwnMoney } from "../src/own-money/service.ts";
import { listPersonObligations } from "../src/people/obligations.ts";
import { createPerson } from "../src/people/people.ts";
import { recordPersonReceivableSettlement } from "../src/people/settlements.ts";
import { recordRefund } from "../src/refunds/service.ts";
import { consumptionBetween } from "../src/spending/consumption.ts";
import { getSpendingSummary } from "../src/spending-categories/analytics.ts";
import { upsertAssignment } from "../src/spending-categories/assignments.ts";
import { createSpendingCategory } from "../src/spending-categories/service.ts";
import {
	codeOf,
	eq,
	finish,
	openVerifyDatabase,
	USER,
} from "./helpers/verify-db.ts";

const { db, close } = await openVerifyDatabase("readers");
const TODAY = "2027-06-15";
setServerClockForTest(() => new Date(`${TODAY}T09:00:00Z`));
const at = (day: string) => new Date(`${day}T09:00:00Z`);
const key = () => crypto.randomUUID();
const base = () => ({ db, userId: USER, idempotencyKey: key() });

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
await recordOwnMoney(db, USER, {
	kind: "OPENING",
	accountId: cash,
	occurredOn: "2026-10-01",
	amount: "9000.00",
	idempotencyKey: key(),
});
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
			statementDay: 10,
			dueDay: 20,
			creditLimit: "50000.00",
			occurredAt: at("2026-10-01"),
		})
	).cardId;
const buy = async (
	cardId: string,
	amount: string,
	day: string,
	more: Record<string, unknown> = {},
) =>
	(
		await recordCreditCardPurchase({
			...base(),
			cardId,
			amount,
			purchaseCategory: "DISCRETIONARY_SPEND",
			occurredAt: at(day),
			...more,
		} as never)
	).eventId;
const refund = (
	purchaseId: string,
	amount: string,
	occurredOn: string,
	more: Record<string, unknown> = {},
) =>
	recordRefund(db, USER, {
		purchaseKind: "CARD",
		purchaseId,
		amount,
		occurredOn,
		idempotencyKey: key(),
		...more,
	} as never);
const pay = (statementId: string, day: string) =>
	payCreditCardStatement({
		...base(),
		statementId,
		expectedRevisionNo: 1,
		paymentMethod: "OUTSIDE_MIDAS",
		outsidePaymentAssetAccountId: cash,
		occurredAt: at(day),
	});
const bill = async (
	cardId: string,
	statementAmount: string,
	cycleMonth: string,
) =>
	(
		await createCreditCardStatement({
			...base(),
			midasAccountId: midas.id,
			cardId,
			cycleMonth,
			statementAmount,
			reservePlacement: "OUTSIDE_MIDAS",
			occurredAt: at(`${cycleMonth}-10`),
		})
	).statementId;

console.log("\n== WHICH CARD PURCHASES THE FORECAST LOADS ==");
const plans = await card("PLANS");
const upcoming = () =>
	db.transaction((tx) =>
		upcomingInstallments(tx, USER, TODAY, new Map([[plans, 1_000_000n]])),
	);
const withRows = (purchaseEventId: string, amounts: string[], revision = 0) =>
	saveInstallmentSchedule(db, USER, {
		purchaseEventId,
		rows: amounts.map((amount, i) => ({ dueDate: `2027-0${7 + i}-20`, amount })),
		expectedRevisionNo: revision,
		idempotencyKey: key(),
	});
const all = "2028-12-31";
await buy(plans, "70.00", "2027-04-01");
eq(
	(await upcoming())
		.newerThan(plans, { close: "2027-03-10", due: "2027-03-20" })
		.toString(),
	"7000",
	"a purchase of 75 days ago is still looked at",
);
const old = await buy(plans, "90.00", "2026-11-05");
await withRows(old, ["40.00", "50.00"]);
eq(
	(await upcoming())(all).cents.toString(),
	"9000",
	"saved rows count, whatever the age of their purchase",
);
const plan = await buy(plans, "300.00", "2027-05-05", { installmentCount: 2 });
await withRows(plan, ["150.00", "150.00"]);
await refund(plan, "100.00", "2027-06-01");
await withRows(plan, ["100.00", "100.00"], 1);
const afterRefund = (await upcoming())(all);
eq(
	[afterRefund.cents.toString(), [...afterRefund.reasons]],
	["29000", []],
	"rows that were corrected after a refund fit the purchase",
);
await buy(plans, "1200.00", "2026-11-05", { installmentCount: 12 });
eq(
	[...(await upcoming())(all).reasons],
	["INSTALLMENTS_MISSING"],
	"an old purchase in 12 parts without rows is a known gap",
);

console.log("\n== WHAT BELONGS TO A MONTH ==");
const linesOf = (month: string, next: string, knownUntil?: Date) =>
	db.transaction((tx) =>
		consumptionBetween(
			tx,
			USER,
			new Date(`${month}-01T00:00:00+03:00`),
			new Date(`${next}-01T00:00:00+03:00`),
			knownUntil,
		),
	);
const taxi = {
	amount: "35.00",
	sourceAssetAccountId: cash,
	budgetCategory: "MANDATORY_EXPENSE",
};
const moved = (
	(await createManualExpense(db, USER, {
		...taxi,
		occurredAt: at("2027-03-10"),
		idempotencyKey: key(),
	} as never)) as { transactionId: string }
).transactionId;
await updateManualExpense(db, USER, moved, {
	...taxi,
	expectedRevisionNo: 1,
	occurredAt: at("2027-04-10"),
	idempotencyKey: key(),
} as never);
const has = async (month: string, next: string) =>
	(await linesOf(month, next)).filter((l) => l.subjectId === moved).length;
eq(
	[await has("2027-03", "2027-04"), await has("2027-04", "2027-05")],
	[0, 1],
	"a cash expense whose day was corrected is in its new month only",
);

const shop = await card("SHOP");
const lamp = await buy(shop, "80.00", "2027-05-02");
const pen = await buy(shop, "20.00", "2027-05-03");
const home = await createSpendingCategory(db, USER, {
	name: "Lamba ve kalem",
	defaultBudgetCategory: "DISCRETIONARY_SPEND",
});
for (const subjectId of [lamp, pen]) {
	await upsertAssignment(db, USER, {
		subjectType: "CREDIT_CARD_PURCHASE",
		subjectId,
		categoryId: home.id,
	});
}
await new Promise((done) => setTimeout(done, 20));
const beforeRefund = new Date();
await new Promise((done) => setTimeout(done, 20));
await refund(lamp, "30.00", "2027-05-20");
const refundsIn = async (knownUntil?: Date) =>
	(await linesOf("2027-05", "2027-06", knownUntil)).filter(
		(l) => l.source === "REFUND",
	).length;
eq(
	[await refundsIn(beforeRefund), await refundsIn()],
	[0, 1],
	"a report of an earlier moment does not know a later refund",
);
eq(
	(await getSpendingSummary(db, USER, "2027-05")).categories.map((c) => [
		c.categoryId,
		c.amount,
		c.transactionCount,
	]),
	[[home.id, "70.00", 2]],
	"a refund lowers the category of its purchase",
);
const behavior = await db.transaction((tx) =>
	analyseBehavior(tx, USER, at(TODAY)),
);
eq(
	behavior.subjects
		.filter((s) => s.subject === home.id)
		.map((s) => [s.value, s.count]),
	[["70.00", 2]],
	"and is not one more purchase",
);

console.log("\n== WHAT A CARD ALLOWS ==");
const early = await card("EARLY");
const coat = await buy(early, "300.00", "2027-05-02");
await refund(coat, "60.00", "2027-05-05");
eq(
	await codeOf(async () =>
		pay(await bill(early, "300.00", "2027-05"), "2027-05-20"),
	),
	"CREDIT_CARD_LIABILITY_SHORTFALL",
	"a refund from before the statement does not explain a missing debt",
);
const credit = await card("CREDIT");
const opening = await recordCreditCardOpeningBalance({
	...base(),
	cardId: credit,
	amount: "100.00",
	occurredAt: at("2027-04-01"),
});
const book = await buy(credit, "50.00", "2027-04-05");
await pay(await bill(credit, "150.00", "2027-04"), "2027-04-20");
await refund(book, "50.00", "2027-05-05");
const snack = await buy(credit, "10.00", "2027-05-06");
const state = (amount: string, expectedRevisionNo: number) =>
	codeOf(() =>
		updateCreditCardOpeningBalance({
			...base(),
			eventId: opening.eventId,
			expectedRevisionNo,
			amount,
			occurredAt: at("2027-04-01"),
		}),
	);
eq(
	[
		await codeOf(() =>
			updateCreditCardPurchase({
				...base(),
				eventId: snack,
				expectedRevisionNo: 1,
				amount: "8.00",
				purchaseCategory: "DISCRETIONARY_SPEND",
				occurredAt: at("2027-05-06"),
			}),
		),
		await state("92.00", 1),
		await state("91.99", 2),
	],
	["OK", "OK", "CREDIT_CARD_LIABILITY_SHORTFALL"],
	"a card in credit can be corrected, down to what was refunded to it",
);
const closed = await card("CLOSED");
const hat = await buy(closed, "40.00", "2027-04-05");
await pay(await bill(closed, "40.00", "2027-04"), "2027-04-20");
await archiveCreditCard({
	...base(),
	cardId: closed,
	expectedRevisionNo: 1,
	occurredAt: at("2027-05-01"),
});
eq(
	[
		await codeOf(() => refund(hat, "5.00", "2027-05-05")),
		await codeOf(() => refund(hat, "5.00", "2027-05-05", { accountId: cash })),
	],
	["REFUND_ACCOUNT_INVALID", "OK"],
	"a refund goes to an account when its card is archived",
);

console.log("\n== THE OLDER BUDGET ==");
await ensureCoreEmergencyFundBucket({
	db,
	userId: USER,
	midasAccountId: midas.id,
});
await createBasicLivingTarget({
	...base(),
	effectivePeriodMonth: "2026-11-01",
	monthlyTargetAmount: "10.00",
	currency: "TRY",
	sourceKind: "USER_APPROVED",
	occurredAt: at("2026-11-01"),
});
const livingCosts = async (month: string) =>
	(
		await resolveBudgetV2LiveSnapshot({
			db,
			userId: USER,
			periodMonth: `${month}-01`,
			asOf: at(`${month}-28`),
		})
	).inputs.basicLivingFunding;
const needed = { purchaseCategory: "MANDATORY_EXPENSE" };
const food = await card("FOOD");
await refund(await buy(food, "500.00", "2026-11-05", needed), "60.00", "2026-12-05");
eq(
	await livingCosts("2026-12"),
	"10.00",
	"a month with refunds only costs the target, and can be read",
);
const friend = (
	await createPerson({
		...base(),
		displayName: "Ada",
		relationship: "FRIEND",
		occurredAt: at("2026-11-01"),
	} as never)
).person.personId;
const dinner = await buy(food, "100.00", "2026-11-06", needed);
await createCreditCardPurchaseSplit({
	...base(),
	purchaseEventId: dinner,
	method: "EQUAL",
	participants: [{ personId: friend }],
	occurredAt: at("2026-11-06"),
});
await recordPersonReceivableSettlement({
	...base(),
	obligationId: (
		await listPersonObligations({ db, userId: USER, personId: friend } as never)
	)[0]?.obligationId as string,
	cashAmount: "50.00",
	destinationAssetAccountId: cash,
	occurredAt: at("2026-11-07"),
});
await buy(food, "200.00", "2027-01-05", needed);
await refund(dinner, "40.00", "2027-01-06");
eq(
	await livingCosts("2027-01"),
	"180.00",
	"what the owner owes a person out of a refund is not a living cost",
);

await finish(close);
