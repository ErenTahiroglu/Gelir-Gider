/**
 * What the app can and cannot do today when a purchase is refunded. The period
 * of a refund is an open owner decision, so nothing here adds a refund: these
 * checks fix the present limits, and prove that a refund cannot quietly erase
 * a purchase that was paid.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-refund-capabilities-verify.ts [--real]
 */
import { formatIstanbulPurchaseDate } from "../src/credit-cards/calendar.ts";
import { payCreditCardStatement } from "../src/credit-cards/payments.ts";
import {
	recordCreditCardPurchase,
	voidCreditCardPurchase,
} from "../src/credit-cards/purchases.ts";
import {
	createCreditCard,
	createCreditCardStatement,
} from "../src/credit-cards/service.ts";
import { createIncomeReceipt } from "../src/income/receipts.ts";
import { createIncomeSource } from "../src/income/sources.ts";
import { createProductLedgerAccount } from "../src/ledger/product-accounts.ts";
import { createMidasAccount } from "../src/midas/service.ts";
import { closeMonth, getMonthClose } from "../src/month-close-v3/service.ts";
import { recordOwnMoney } from "../src/own-money/service.ts";
import {
	codeOf,
	eq,
	finish,
	openVerifyDatabase,
	USER,
} from "./helpers/verify-db.ts";

const { pg, db, close } = await openVerifyDatabase("refund_capabilities");
const key = () => crypto.randomUUID();
const today = formatIstanbulPurchaseDate(new Date());
const month = new Date(Date.parse(`${today.slice(0, 7)}-01T00:00:00Z`) - 1)
	.toISOString()
	.slice(0, 7);
const at = (day: number) =>
	new Date(`${month}-${String(day).padStart(2, "0")}T12:00:00+03:00`);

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
for (const accountId of [bank, cash]) {
	await recordOwnMoney(db, USER, {
		kind: "OPENING",
		accountId,
		occurredOn: `${month}-01`,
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
			db,
			userId: USER,
			code,
			displayName: code,
			issuer: "Bank",
			statementDay: 1,
			dueDay: 15,
			creditLimit: "50000.00",
			occurredAt: at(1),
			idempotencyKey: key(),
		})
	).cardId;
const buy = async (cardId: string) =>
	(
		await recordCreditCardPurchase({
			db,
			userId: USER,
			cardId,
			amount: "300.00",
			purchaseCategory: "DISCRETIONARY_SPEND",
			occurredAt: at(5),
			idempotencyKey: key(),
		})
	).eventId;
const cancel = (eventId: string) =>
	voidCreditCardPurchase({
		db,
		userId: USER,
		eventId,
		expectedRevisionNo: 1,
		occurredAt: new Date(),
		idempotencyKey: key(),
	});

console.log("\n== THERE IS NO REFUND RECORD ==");
const paidCard = await card("PAID");
const paid = await buy(paidCard);
const openPurchase = await buy(await card("OPEN"));
eq(
	(
		await pg.query<{ def: string }>(
			"select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = 'credit_card_liability_events'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%PURCHASE%'",
		)
	).rows.map((r) => r.def.match(/'[A-Z_]+'/g)),
	[["'PURCHASE'", "'OPENING_BALANCE'"]],
	"the card knows purchases and an opening debt, and no refund",
);
eq(
	await codeOf(() =>
		recordCreditCardPurchase({
			db,
			userId: USER,
			cardId: paidCard,
			amount: "-50.00",
			purchaseCategory: "DISCRETIONARY_SPEND",
			occurredAt: at(6),
			idempotencyKey: key(),
		}),
	),
	"CREDIT_CARD_INVALID_INPUT",
	"a negative purchase is refused",
);

console.log("\n== A PAID PURCHASE CANNOT BE ERASED ==");
const { statementId } = await createCreditCardStatement({
	db,
	userId: USER,
	midasAccountId: midas.id,
	cardId: paidCard,
	cycleMonth: month,
	statementAmount: "300.00",
	reservePlacement: "OUTSIDE_MIDAS",
	occurredAt: at(6),
	idempotencyKey: key(),
});
await payCreditCardStatement({
	db,
	userId: USER,
	statementId,
	expectedRevisionNo: 1,
	paymentMethod: "OUTSIDE_MIDAS",
	outsidePaymentAssetAccountId: cash,
	occurredAt: at(7),
	idempotencyKey: key(),
});
eq(
	await codeOf(() => cancel(paid)),
	"CREDIT_CARD_LIABILITY_SHORTFALL",
	"after the payment, a cancel would make the card owe money: refused",
);

console.log("\n== A CANCEL REWRITES THE MONTH OF THE PURCHASE ==");
await closeMonth(db, USER, {
	month,
	expectedRevisionNo: 0,
	recordsConfirmed: true,
	familyRecordsConfirmed: true,
	idempotencyKey: key(),
});
const before = await getMonthClose(db, USER, month);
eq(
	before.live.independentBalance.value,
	"-600.00",
	"both purchases are consumption of the month",
);
await cancel(openPurchase);
const after = await getMonthClose(db, USER, month);
eq(
	[
		after.live.independentBalance.value,
		after.versions[0]?.figures?.independentBalance.value,
		Boolean(after.changedSinceClose),
	],
	["-300.00", "-600.00", true],
	"a cancel says the purchase never was; the sealed close stays as it was",
);

console.log("\n== AN INCOME IS NOT A REFUND ==");
const extra = await createIncomeSource({
	db,
	userId: USER,
	code: "EXTRA",
	name: "EXTRA",
	nature: "EXTRA",
	referenceMethod: "EXCLUDED",
	incomeLedgerAccountId: income,
	activeFrom: `${month}-01`,
} as never);
await createIncomeReceipt({
	db,
	userId: USER,
	sourceId: extra.id,
	idempotencyKey: key(),
	receivedAt: at(9),
	amount: "120.00",
	destinationAccountId: bank,
	provenance: { type: "VERIFY", ref: key() },
});
eq(
	(await getMonthClose(db, USER, month)).live.independentBalance.parts?.income,
	"120.00",
	"a refund written as income would count as earned: not a way to record it",
);

await finish(close);
