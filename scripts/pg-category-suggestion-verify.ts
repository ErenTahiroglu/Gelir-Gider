/**
 * The category the owner used last for the same shop. It is only a suggestion:
 * nothing is written. Real services, on PGlite or with --real on PostgreSQL.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-category-suggestion-verify.ts [--real]
 */
import { recordCreditCardPurchase } from "../src/credit-cards/purchases.ts";
import { createCreditCard } from "../src/credit-cards/service.ts";
import { createProductLedgerAccount } from "../src/ledger/product-accounts.ts";
import {
	createManualExpense,
	updateManualExpense,
	voidManualExpense,
} from "../src/manual-expenses/service.ts";
import {
	suggestCategory,
	upsertAssignment,
} from "../src/spending-categories/assignments.ts";
import {
	archiveSpendingCategory,
	createSpendingCategory,
} from "../src/spending-categories/service.ts";
import { eq, finish, openVerifyDatabase, USER } from "./helpers/verify-db.ts";

const { db, close } = await openVerifyDatabase("category_suggestion");
const key = () => crypto.randomUUID();
const category = async (name: string) =>
	(
		await createSpendingCategory(db, USER, {
			name,
			defaultBudgetCategory: "MANDATORY_EXPENSE",
		} as never)
	).id;
const market = await category("Market A");
const coffee = await category("Kahve A");
const cash = (
	await createProductLedgerAccount({
		db,
		userId: USER,
		code: "CASH",
		name: "Nakit",
		accountType: "ASSET",
	})
).account.id;
const occurredAt = new Date(Date.now() - 86_400_000);
const spend = (merchant: string, spendingCategoryId?: string) =>
	createManualExpense(db, USER, {
		amount: "10.00",
		sourceAssetAccountId: cash,
		budgetCategory: "MANDATORY_EXPENSE",
		spendingCategoryId,
		merchant,
		occurredAt,
		idempotencyKey: key(),
	});

eq(await suggestCategory(db, USER, "Migros"), null, "an unknown shop has none");
await spend("Migros");
eq(await suggestCategory(db, USER, "Migros"), null, "no category, no guess");
await spend("Migros", market);
eq(await suggestCategory(db, USER, "Migros"), market, "the same shop has one");
eq(
	await suggestCategory(db, USER, "  MİGROS "),
	market,
	"spaces and Turkish capitals do not matter",
);
eq(
	await suggestCategory(db, USER, "Migros Jet"),
	null,
	"a similar name is another shop",
);
eq(
	await suggestCategory(db, USER, "Migro_"),
	null,
	"the text is no search pattern",
);

const card = await createCreditCard({
	db,
	userId: USER,
	code: "CARD",
	displayName: "Kart",
	issuer: "Banka",
	statementDay: 25,
	dueDay: 5,
	creditLimit: "1000.00",
	occurredAt,
	idempotencyKey: key(),
} as never);
const purchase = await recordCreditCardPurchase({
	db,
	userId: USER,
	cardId: card.cardId,
	amount: "20.00",
	purchaseCategory: "DISCRETIONARY_SPEND" as never,
	merchant: "migros",
	occurredAt,
	idempotencyKey: key(),
});
await upsertAssignment(db, USER, {
	subjectType: "CREDIT_CARD_PURCHASE",
	subjectId: purchase.eventId,
	categoryId: coffee,
});
eq(
	await suggestCategory(db, USER, "Migros"),
	coffee,
	"card and cash count together; the last choice wins",
);
const wrong = await spend("Yanlış", market);
await updateManualExpense(db, USER, wrong.transactionId, {
	expectedRevisionNo: 1,
	amount: "10.00",
	sourceAssetAccountId: cash,
	budgetCategory: "MANDATORY_EXPENSE",
	spendingCategoryId: market,
	merchant: "Doğru",
	occurredAt,
	idempotencyKey: key(),
} as never);
eq(
	[
		await suggestCategory(db, USER, "Yanlış"),
		await suggestCategory(db, USER, "Doğru"),
	],
	[null, market],
	"a corrected shop name counts as corrected",
);
const gone = await spend("İptal", market);
await voidManualExpense(db, USER, gone.transactionId, {
	expectedRevisionNo: 1,
	idempotencyKey: key(),
} as never);
eq(await suggestCategory(db, USER, "İptal"), null, "a cancelled record is silent");
await archiveSpendingCategory(db, USER, coffee);
eq(
	await suggestCategory(db, USER, "Migros"),
	market,
	"an archived category is not suggested",
);
eq(
	await suggestCategory(db, crypto.randomUUID(), "Migros"),
	null,
	"another user sees nothing",
);

await finish(close);
