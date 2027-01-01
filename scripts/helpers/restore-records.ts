/**
 * Synthetic records for the restore checks: corrected, cancelled and replaced
 * ones, because their order of writing is what a restore gets wrong.
 */
import {
	recordCreditCardPurchase,
	updateCreditCardPurchase,
	voidCreditCardPurchase,
} from "../../src/credit-cards/purchases.ts";
import { createCreditCard } from "../../src/credit-cards/service.ts";
import { createCreditCardPurchaseSplit } from "../../src/credit-cards/splits.ts";
import type { Database } from "../../src/db/client.ts";
import { recordFamilyMoney } from "../../src/family-consumption/family-money.ts";
import {
	createFamilyConsumption,
	updateFamilyConsumption,
} from "../../src/family-consumption/service.ts";
import {
	createContextFact,
	updateContextFact,
} from "../../src/financial-context/service.ts";
import {
	addHistoryBatch,
	listHistoryRows,
	reviseHistoryRow,
	setHistoryCutover,
	withdrawHistoryBatch,
} from "../../src/history/service.ts";
import {
	correctIncomeSource,
	createIncomeSource,
} from "../../src/income/sources.ts";
import { saveInstallmentSchedule } from "../../src/installments/service.ts";
import { createLedgerAccount } from "../../src/ledger/accounts.ts";
import { createProductLedgerAccount } from "../../src/ledger/product-accounts.ts";
import { closeMonth } from "../../src/month-close-v3/service.ts";
import { createPerson } from "../../src/people/people.ts";
import {
	answerRecommendation,
	listRecommendations,
} from "../../src/recommendations/service.ts";
import { recordRefund, voidRefund } from "../../src/refunds/service.ts";

export const RESTORE_USER = "11111111-aaaa-4aaa-8aaa-555555555555";

export async function seedCorrectedRecords(
	db: Database,
	query: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>,
) {
	const USER = RESTORE_USER;
	await query(
		"insert into users (id, display_name, currency, timezone, auth_initialized_at) values ($1,'U','TRY','Europe/Istanbul',now())",
		[USER],
	);
	const category = (
		await query<{ id: string }>(
			"insert into spending_categories (user_id, name, default_budget_category) values ($1,'Market','ASK') returning id",
			[USER],
		)
	).rows[0]?.id as string;

	// The corrected amount sorts before the original one as text.
	const fields = {
		purchaseDate: "2026-06-01",
		spendingCategoryId: category,
		budgetCategory: "MANDATORY_EXPENSE",
		beneficiary: "SELF",
	};
	const family = await createFamilyConsumption(db, USER, {
		...fields,
		amount: "80.00",
		idempotencyKey: "r-1",
	});
	await updateFamilyConsumption(db, USER, family.consumptionId, {
		...fields,
		amount: "260.00",
		expectedRevisionNo: 1,
		idempotencyKey: "r-2",
	});

	// Family money: its rows need the purchase and each other in order.
	const wallet = await createProductLedgerAccount({
		db,
		userId: USER,
		code: "WALLET_R",
		name: "Wallet",
		accountType: "ASSET",
	});
	const friends = await createFamilyConsumption(db, USER, {
		...fields,
		beneficiary: "OTHER",
		beneficiaryName: "Friend",
		amount: "50.00",
		idempotencyKey: "r-3",
	});
	const passed = { occurredOn: "2026-06-02", amount: "50.00" };
	await recordFamilyMoney(db, USER, {
		...passed,
		kind: "REPAYMENT",
		consumptionId: friends.consumptionId,
		route: "VIA_OWNER",
		assetAccountId: wallet.account.id,
		idempotencyKey: "r-m1",
	});
	await recordFamilyMoney(db, USER, {
		...passed,
		kind: "HANDOVER",
		assetAccountId: wallet.account.id,
		idempotencyKey: "r-m2",
	});

	const fact = {
		dimension: "TRANSITION",
		state: "PLANNED",
		certainty: "FORECAST",
		effectiveDate: "2026-09-01",
		note: "B",
	};
	const context = await createContextFact(db, USER, {
		...fact,
		idempotencyKey: "r-c1",
	});
	await updateContextFact(db, USER, context.contextId, {
		...fact,
		note: "A",
		expectedRevisionNo: 1,
		idempotencyKey: "r-c2",
	});

	// Two lists, a corrected row and a withdrawal that names its replacement.
	const bank = await createLedgerAccount({
		db: db,
		userId: USER,
		code: "BANK_R",
		name: "Bank",
		accountType: "ASSET",
	});
	await setHistoryCutover(db, USER, {
		accountId: bank.id,
		cutoverDate: "2026-07-01",
		expectedRevisionNo: 0,
		idempotencyKey: "r-cut",
	});
	const list = (fileName: string, amount: string, replacesBatchIds: string[]) =>
		addHistoryBatch(db, USER, {
			replacesBatchIds,
			accountId: bank.id,
			coverageStart: "2026-05-01",
			coverageEnd: "2026-05-31",
			parserType: "GENERIC_CSV",
			parserVersion: "1",
			currency: "TRY",
			fileName,
			rows: [
				{ date: "2026-05-02", direction: "OUTFLOW", amount, description: "x" },
			],
		});
	const older = await list("old.csv", "10.00", []);
	const newer = await list("new.csv", "11.00", [older.batchId]);
	const [listRow] = await listHistoryRows(db, USER, older.batchId);
	await reviseHistoryRow(db, USER, listRow?.rowId as string, {
		date: "2026-05-02",
		direction: "OUTFLOW",
		amount: "12.00",
		description: "x",
		excluded: false,
		expectedRevisionNo: 1,
		idempotencyKey: "r-h1",
	});
	await withdrawHistoryBatch(db, USER, older.batchId, {
		replacedByBatchId: newer.batchId,
	});

	const card = await createCreditCard({
		db: db,
		userId: USER,
		code: "CARD_R",
		displayName: "Test Card",
		issuer: "Bank",
		statementDay: 25,
		dueDay: 5,
		creditLimit: "50000.00",
		occurredAt: new Date("2026-01-01T09:00:00Z"),
		idempotencyKey: "r-card",
	});
	const bought = await recordCreditCardPurchase({
		db: db,
		userId: USER,
		cardId: card.cardId,
		amount: "80.00",
		purchaseCategory: "MANDATORY_EXPENSE",
		occurredAt: new Date("2026-06-01T09:00:00Z"),
		idempotencyKey: "r-p1",
	});
	await updateCreditCardPurchase({
		db: db,
		userId: USER,
		eventId: bought.eventId,
		expectedRevisionNo: 1,
		amount: "260.00",
		purchaseCategory: "MANDATORY_EXPENSE",
		occurredAt: new Date("2026-06-02T09:00:00Z"),
		idempotencyKey: "r-p2",
	});
	await saveInstallmentSchedule(db, USER, {
		purchaseEventId: bought.eventId,
		rows: [{ dueDate: "2026-07-20", amount: "260.00" }],
		expectedRevisionNo: 0,
		idempotencyKey: "r-inst",
	});
	await voidCreditCardPurchase({
		db: db,
		userId: USER,
		eventId: bought.eventId,
		expectedRevisionNo: 2,
		idempotencyKey: "r-p3",
	});

	// Refunds of a shared purchase: one stands, one was undone.
	const friend = await createPerson({
		db,
		userId: USER,
		displayName: "Friend",
		relationship: "FRIEND",
		occurredAt: new Date("2026-06-01T09:00:00Z"),
		idempotencyKey: "r-friend",
	} as never);
	const shared = await recordCreditCardPurchase({
		db,
		userId: USER,
		cardId: card.cardId,
		amount: "90.00",
		purchaseCategory: "MANDATORY_EXPENSE",
		occurredAt: new Date("2026-06-03T09:00:00Z"),
		idempotencyKey: "r-shared",
	});
	await createCreditCardPurchaseSplit({
		db,
		userId: USER,
		purchaseEventId: shared.eventId,
		method: "EQUAL",
		participants: [{ personId: friend.person.personId }],
		occurredAt: new Date("2026-06-03T09:00:00Z"),
		idempotencyKey: "r-split",
	});
	for (const undone of [true, false]) {
		const refund = await recordRefund(db, USER, {
			purchaseKind: "CARD",
			purchaseId: shared.eventId,
			amount: undone ? "20.00" : "30.00",
			occurredOn: "2026-06-10",
			idempotencyKey: `r-refund-${undone}`,
		} as never);
		if (undone) {
			await voidRefund(db, USER, refund.id, {
				expectedRevisionNo: 1,
				idempotencyKey: "r-refund-void",
			} as never);
		}
	}

	const salary = await createProductLedgerAccount({
		db,
		userId: USER,
		code: "SALARY_R",
		name: "Salary",
		accountType: "INCOME",
	});
	const source = await createIncomeSource({
		db,
		userId: USER,
		code: "JOB_R",
		name: "Jbo",
		nature: "REGULAR",
		referenceMethod: "FIXED_MONTHLY",
		expectedMonthlyAmount: "100.00",
		incomeLedgerAccountId: salary.account.id,
		activeFrom: "2026-01-01",
	});
	await correctIncomeSource({
		db,
		userId: USER,
		sourceId: source.id,
		name: "Job",
		expectedMonthlyAmount: "110.00",
	});

	// Two closes of one month: the second one needs the first.
	for (const no of [0, 1]) {
		await closeMonth(db, USER, {
			month: "2026-06",
			expectedRevisionNo: no,
			recordsConfirmed: no === 1,
			familyRecordsConfirmed: false,
			idempotencyKey: `r-close-${no}`,
		});
	}
	// An answer and its change, with the sealed evidence.
	const item = (await listRecommendations(db, USER)).items.find(
		(i) => !i.safety,
	);
	if (!item) throw new Error("no recommendation to answer");
	for (const [no, decision] of ["LATER", "SHOW_AGAIN"].entries()) {
		await answerRecommendation(db, USER, {
			kind: item.kind,
			subject: item.subject,
			period: item.period,
			model: item.model,
			decision,
			expectedRevisionNo: no,
			idempotencyKey: `r-answer-${no}`,
		});
	}
	return { category, cardId: card.cardId };
}
