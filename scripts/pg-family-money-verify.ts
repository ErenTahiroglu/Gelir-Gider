/**
 * A family-funded purchase for another person (DEC-3P): the repayment belongs
 * to the family. It is never income, never free money of the owner and never
 * consumption. Real services, on PGlite or with --real on PostgreSQL.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-family-money-verify.ts [--real]
 */
import { getCashFlow } from "../src/cash-flow/service.ts";
import { setServerClockForTest } from "../src/credit-cards/clock.ts";
import {
	recordFamilyMoney,
	voidFamilyMoney,
} from "../src/family-consumption/family-money.ts";
import {
	createFamilyConsumption,
	listFamilyConsumption,
	updateFamilyConsumption,
	voidFamilyConsumption,
} from "../src/family-consumption/service.ts";
import { createIncomeReceipt } from "../src/income/receipts.ts";
import { createIncomeSource } from "../src/income/sources.ts";
import { createProductLedgerAccount } from "../src/ledger/product-accounts.ts";
import { createManualExpense } from "../src/manual-expenses/service.ts";
import { createMidasAccount } from "../src/midas/service.ts";
import { saveAlertSettings } from "../src/notifications/settings.ts";
import {
	codeOf,
	eq,
	finish,
	openVerifyDatabase,
	USER,
} from "./helpers/verify-db.ts";

const { pg, db, close } = await openVerifyDatabase("family_money");
const today = "2027-06-15";
const now = new Date(`${today}T12:00:00+03:00`);
setServerClockForTest(() => now);
const key = () => crypto.randomUUID();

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
const incomeAccount = await account("INC", "INCOME");
await createMidasAccount({ db, userId: USER, ledgerAccountId: bank });
const salary = await createIncomeSource({
	db,
	userId: USER,
	code: "SALARY",
	name: "Salary",
	nature: "REGULAR",
	referenceMethod: "FIXED_MONTHLY",
	expectedMonthlyAmount: "5000.00",
	incomeLedgerAccountId: incomeAccount,
	activeFrom: "2027-01-01",
	occurredAt: now,
	idempotencyKey: key(),
});
await createIncomeReceipt({
	db,
	userId: USER,
	sourceId: salary.id,
	amount: "5000.00",
	destinationAccountId: bank,
	receivedAt: now,
	provenance: { type: "VERIFY", ref: key() },
	idempotencyKey: key(),
});
const category = (
	await pg.query<{ id: string }>(
		"insert into spending_categories (user_id, name, default_budget_category) values ($1,'Market','ASK') returning id",
		[USER],
	)
).rows[0]?.id as string;

const purchase = {
	purchaseDate: "2027-06-10",
	amount: "1000.00",
	spendingCategoryId: category,
	budgetCategory: "DISCRETIONARY_SPEND",
	beneficiary: "OTHER",
	beneficiaryName: "Friend",
};
const buy = (over: Record<string, unknown> = {}) =>
	createFamilyConsumption(db, USER, {
		...purchase,
		...over,
		idempotencyKey: key(),
	} as never);
const net = async (accountId: string) =>
	(
		await pg.query<{ n: string }>(
			"select coalesce(sum(l.debit - l.credit), 0)::numeric(18,2)::text as n from journal_lines l join journal_entries e on e.id = l.journal_entry_id where l.account_id = $1 and e.status = 'POSTED'",
			[accountId],
		)
	).rows[0]?.n;
/** Family money on all liability accounts, as a positive amount. */
const owed = async () =>
	(
		await pg.query<{ n: string }>(
			"select coalesce(sum(l.credit - l.debit), 0)::numeric(18,2)::text as n from journal_lines l join ledger_accounts a on a.id = l.account_id where a.code = 'FAMILY_MONEY_HELD'",
		)
	).rows[0]?.n;
const entries = async () =>
	(
		await pg.query<{ n: number }>(
			"select count(*)::int as n from journal_entries",
		)
	).rows[0]?.n;
const flow = async () => {
	const { horizons, window, shortWindow } = await getCashFlow(db, USER, {
		month: "2027-06",
	});
	return {
		spendable: horizons[0]?.spendable.value,
		held: horizons[0]?.parts?.familyMoneyHeld,
		income: window.independentIncome.value,
		spent: window.necessaryOutflow.value,
		support: window.familySupport.value,
		lowest: shortWindow?.minimum,
	};
};
const base = await flow();

console.log("-- the purchase");
const first = await buy();
eq(
	[first.beneficiary, first.beneficiaryName],
	["OTHER", "Friend"],
	"a purchase for another person keeps the name",
);
eq(
	await codeOf(() => buy({ beneficiary: "SELF" })),
	"FAMILY_CONSUMPTION_INVALID_INPUT",
	"a name belongs only to another person",
);
eq(
	await flow(),
	base,
	"it is not consumption, support, income or a debt of the owner",
);
const listed = await listFamilyConsumption(db, USER);
eq(
	[listed.coverageStartDate, listed.records.length, listed.heldForFamily],
	[null, 1, "0.00"],
	"and says nothing about the owner's own family-paid purchases",
);

console.log("-- the friend pays the family directly");
const money = (over: Record<string, unknown>, idempotencyKey = key()) =>
	recordFamilyMoney(db, USER, {
		kind: "REPAYMENT",
		consumptionId: first.consumptionId,
		route: "DIRECT_TO_FAMILY",
		occurredOn: "2027-06-12",
		amount: "100.00",
		idempotencyKey,
		...over,
	});
const journalBefore = await entries();
const direct = await money({});
eq(
	[await entries(), await flow()],
	[journalBefore, base],
	"a record only: no money of the owner moves",
);

console.log("-- the friend pays through the owner");
const sameKey = key();
const viaOwner = { route: "VIA_OWNER", amount: "300.00", assetAccountId: bank };
const received = await money(viaOwner, sameKey);
eq(
	[(await money(viaOwner, sameKey)).idempotentReplay, await owed()],
	[true, "300.00"],
	"sent twice, written once",
);
eq(
	await codeOf(() => money({ ...viaOwner, amount: "301.00" }, sameKey)),
	"FAMILY_MONEY_IDEMPOTENCY_CONFLICT",
	"a changed request with the same key is refused",
);
eq(
	[await net(bank), await flow()],
	["5300.00", { ...base, held: "300.00" }],
	"the account grows, free money and income do not",
);
const repaid = await listFamilyConsumption(db, USER);
eq(
	[
		repaid.records[0]?.repaid,
		repaid.heldForFamily,
		repaid.familyMoney.map((m) => [m.kind, m.route, m.amount]),
	],
	[
		"400.00",
		"300.00",
		[
			["REPAYMENT", "VIA_OWNER", "300.00"],
			["REPAYMENT", "DIRECT_TO_FAMILY", "100.00"],
		],
	],
	"the list shows what was repaid and what is held",
);

console.log("-- refusals");
for (const [name, over, code] of [
	[
		"more than the purchase",
		{ amount: "600.01" },
		"FAMILY_MONEY_EXCEEDS_PURCHASE",
	],
	["a future day", { occurredOn: "2027-06-16" }, "FAMILY_MONEY_INVALID_INPUT"],
	["no account", { route: "VIA_OWNER" }, "FAMILY_MONEY_INVALID_INPUT"],
	[
		"an account on a direct payment",
		{ assetAccountId: bank },
		"FAMILY_MONEY_INVALID_INPUT",
	],
	[
		"an account that holds no money",
		{ ...viaOwner, amount: "1.00", assetAccountId: incomeAccount },
		"FAMILY_MONEY_INVALID_INPUT",
	],
	["an unknown purchase", { consumptionId: key() }, "FAMILY_MONEY_NOT_FOUND"],
	["zero", { amount: "0.00" }, "FAMILY_MONEY_INVALID_INPUT"],
] as const) {
	eq(await codeOf(() => money(over)), code, `refused: ${name}`);
}
const own = await buy({
	beneficiary: "SELF",
	beneficiaryName: undefined,
	amount: "50.00",
});
eq(
	await codeOf(() => money({ consumptionId: own.consumptionId, amount: "1.00" })),
	"FAMILY_MONEY_NOT_FOUND",
	"refused: a repayment of the owner's own purchase",
);
await voidFamilyConsumption(db, USER, own.consumptionId, {
	expectedRevisionNo: 1,
	idempotencyKey: key(),
});
const change = (over: Record<string, unknown>) =>
	codeOf(() =>
		updateFamilyConsumption(db, USER, first.consumptionId, {
			...purchase,
			...over,
			expectedRevisionNo: 1,
			idempotencyKey: key(),
		} as never),
	);
eq(
	[
		await change({ beneficiary: "SELF", beneficiaryName: undefined }),
		await change({ amount: "399.99" }),
		await codeOf(() =>
			voidFamilyConsumption(db, USER, first.consumptionId, {
				expectedRevisionNo: 1,
				idempotencyKey: key(),
			}),
		),
	],
	Array(3).fill("FAMILY_CONSUMPTION_HAS_REPAYMENTS"),
	"a repaid purchase cannot become the owner's, shrink below it or go away",
);

console.log("-- the owner gives the money to the family");
const handOver = (amount: string, assetAccountId = bank) =>
	recordFamilyMoney(db, USER, {
		kind: "HANDOVER",
		occurredOn: today,
		amount,
		assetAccountId,
		idempotencyKey: key(),
	});
eq(
	await codeOf(() => handOver("300.01")),
	"FAMILY_MONEY_NOT_HELD",
	"not more than is held",
);
const given = await handOver("300.00");
eq(
	[await net(bank), await owed(), await flow()],
	["5000.00", "0.00", base],
	"the account and the debt go down together; it is no expense",
);
const undo = (entryId: string) =>
	voidFamilyMoney(db, USER, entryId, {
		expectedRevisionNo: 1,
		idempotencyKey: key(),
	});
eq(
	await codeOf(() => undo(received.entryId)),
	"FAMILY_MONEY_NOT_HELD",
	"a receipt that was handed over cannot be withdrawn first",
);
await undo(given.entryId);
await undo(received.entryId);
await undo(direct.entryId);
eq(
	await codeOf(() => undo(direct.entryId)),
	"FAMILY_MONEY_ALREADY_VOID",
	"nor twice",
);
eq(
	[await net(bank), await owed(), await flow()],
	["5000.00", "0.00", base],
	"in the right order everything goes back",
);
eq(
	(await listFamilyConsumption(db, USER)).familyMoney,
	[],
	"and the withdrawn entries are gone from the list",
);

console.log("-- family money on an account that is not counted");
await money({ ...viaOwner, amount: "200.00", assetAccountId: cash });
eq(await flow(), base, "it is on the other account: nothing to subtract");
await createManualExpense(db, USER, {
	amount: "150.00",
	sourceAssetAccountId: cash,
	budgetCategory: "MANDATORY_EXPENSE",
	spendingCategoryId: category,
	occurredAt: now,
	idempotencyKey: key(),
});
const afterSpending = await flow();
eq(
	[afterSpending.spendable, afterSpending.held],
	["4850.00", "150.00"],
	"what was spent of it must come from the counted money",
);
await saveAlertSettings(db, USER, {
	statementDueDays: 3,
	incomeEndingDays: 30,
	deficitDays: 7,
	supportRiskDays: 7,
	liquidAccountIds: [cash],
	expectedRevisionNo: 0,
	idempotencyKey: key(),
});
eq(
	(await flow()).lowest,
	"4850.00",
	"with that account counted, all of it is subtracted once",
);

console.log("-- the database");
const raw = (sql: string, params: unknown[] = []) =>
	codeOf(() => pg.query(sql, params));
const insert = (over: Record<string, unknown>) => {
	const row: Record<string, unknown> = {
		entry_id: key(),
		user_id: USER,
		revision_no: 1,
		operation: "CREATE",
		kind: "REPAYMENT",
		consumption_id: first.consumptionId,
		route: "DIRECT_TO_FAMILY",
		occurred_on: today,
		amount: "1.00",
		idempotency_key: key(),
		revision_fingerprint: "0".repeat(64),
		...over,
	};
	const names = Object.keys(row);
	return raw(
		`insert into family_money_revisions (${names.join()}) values (${names.map((_, i) => `$${i + 1}`).join()})`,
		Object.values(row),
	);
};
eq(await insert({}), "OK", "accepts a correct record");
eq(
	[
		(await insert({ amount: "800.00" })) === "OK",
		(await insert({ route: "VIA_OWNER" })) === "OK",
		(await insert({ revision_no: 2 })) === "OK",
		(await insert({ kind: "HANDOVER", consumption_id: null, route: null })) ===
			"OK",
		(await raw("update family_money_revisions set amount = 1")) === "OK",
		(await raw("delete from family_money_revisions")) === "OK",
		(await raw(
			"insert into family_funded_consumption_revisions (consumption_id, user_id, revision_no, operation, purchase_date, amount, spending_category_id, budget_category, beneficiary, idempotency_key, revision_fingerprint) select consumption_id, user_id, 2, 'UPDATE', purchase_date, amount, spending_category_id, budget_category, 'SELF', gen_random_uuid()::text, revision_fingerprint from family_funded_consumption_revisions where consumption_id = $1",
			[first.consumptionId],
		)) === "OK",
	],
	Array(7).fill(false),
	"refuses too much, half a record, a broken chain, a change of history and a purchase that loses its repayment",
);
eq(
	(
		await pg.query(
			"select count(*)::int as n from (select journal_entry_id from journal_lines group by 1 having sum(debit) <> sum(credit)) x",
		)
	).rows,
	[{ n: 0 }],
	"every entry balances",
);

await finish(close);
