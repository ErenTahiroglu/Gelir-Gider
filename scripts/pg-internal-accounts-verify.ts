/**
 * The ledger holds internal ASSET accounts: what a person owes, and money sent
 * to investments. They are not money accounts; no payment may use one. Real
 * services, on PGlite or with --real on PostgreSQL.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-internal-accounts-verify.ts [--real]
 */
import { and, eq as is, like } from "drizzle-orm";
import { setServerClockForTest } from "../src/credit-cards/clock.ts";
import { ledgerAccounts } from "../src/db/schema/ledger.ts";
import {
	createIncomeReceipt,
	reviseIncomeReceipt,
} from "../src/income/receipts.ts";
import { createIncomeSource } from "../src/income/sources.ts";
import { createProductLedgerAccount } from "../src/ledger/product-accounts.ts";
import { ensureLongTermExternalCostAccountInTransaction } from "../src/long-term/ledger-provisioning.ts";
import { createManualExpense } from "../src/manual-expenses/service.ts";
import { createMidasAccount } from "../src/midas/service.ts";
import {
	recordPersonPayableExpense,
	recordPersonReceivable,
} from "../src/people/obligations.ts";
import { createPerson } from "../src/people/people.ts";
import { recordPersonPayableSettlement } from "../src/people/settlements.ts";
import {
	codeOf,
	eq,
	finish,
	openVerifyDatabase,
	USER,
} from "./helpers/verify-db.ts";

const { db, close } = await openVerifyDatabase("internal_accounts");
setServerClockForTest(() => new Date("2027-06-15T12:00:00+03:00"));
const at = new Date("2027-06-10T12:00:00+03:00");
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
const cash = await account("CASH", "ASSET");
const income = await account("INC", "INCOME");
const {
	person: { personId },
} = await createPerson({
	db,
	userId: USER,
	displayName: "Person",
	relationship: "OTHER",
	occurredAt: at,
	idempotencyKey: key(),
});
const lend = (fundingAssetAccountId: string) =>
	recordPersonReceivable({
		db,
		userId: USER,
		personId,
		amount: "100.00",
		fundingAssetAccountId,
		occurredAt: at,
		idempotencyKey: key(),
	});
await lend(cash);
const debt = await recordPersonPayableExpense({
	db,
	userId: USER,
	personId,
	amount: "40.00",
	budgetCategory: "MANDATORY_EXPENSE",
	occurredAt: at,
	idempotencyKey: key(),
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
const receive = (destinationAccountId: string) =>
	createIncomeReceipt({
		db,
		userId: USER,
		sourceId: source.id,
		idempotencyKey: key(),
		receivedAt: at,
		amount: "10.00",
		destinationAccountId,
		provenance: { type: "VERIFY", ref: key() },
	});
const { incomeReceipt } = await receive(cash);

const [person] = await db
	.select({ id: ledgerAccounts.id })
	.from(ledgerAccounts)
	.where(and(is(ledgerAccounts.userId, USER), like(ledgerAccounts.code, "PRCV%")));
const invested = await db.transaction((tx) =>
	ensureLongTermExternalCostAccountInTransaction(tx, USER),
);

for (const [name, internal] of [
	["what a person owes", person?.id as string],
	["money sent to investments", invested],
] as const) {
	const refused = async (work: () => Promise<unknown>, code: string, what: string) =>
		eq(await codeOf(work), code, `${name} cannot be ${what}`);
	await refused(
		() =>
			createManualExpense(db, USER, {
				amount: "5.00",
				budgetCategory: "MANDATORY_EXPENSE",
				sourceAssetAccountId: internal,
				occurredAt: at,
				idempotencyKey: key(),
			} as never),
		"MANUAL_EXPENSE_INVALID_INPUT",
		"the source of an expense",
	);
	await refused(
		() => receive(internal),
		"INCOME_DESTINATION_ACCOUNT_INVALID",
		"where income arrives",
	);
	await refused(
		() =>
			reviseIncomeReceipt({
				db,
				userId: USER,
				incomeReceiptId: incomeReceipt.incomeReceiptId,
				expectedRevisionNo: 1,
				idempotencyKey: key(),
				receivedAt: at,
				amount: "10.00",
				destinationAccountId: internal,
				reasonCode: "USER_CORRECTION",
				provenance: { type: "VERIFY", ref: key() },
			}),
		"INCOME_DESTINATION_ACCOUNT_INVALID",
		"where corrected income arrives",
	);
	await refused(
		() => lend(internal),
		"PEOPLE_LEDGER_ACCOUNT_INVALID",
		"the source of a loan",
	);
	await refused(
		() =>
			recordPersonPayableSettlement({
				db,
				userId: USER,
				obligationId: debt.obligation.obligationId,
				amount: "5.00",
				sourceAssetAccountId: internal,
				occurredAt: at,
				idempotencyKey: key(),
			}),
		"PEOPLE_LEDGER_ACCOUNT_INVALID",
		"what a debt is paid from",
	);
	await refused(
		() => createMidasAccount({ db, userId: USER, ledgerAccountId: internal }),
		"MIDAS_LEDGER_ACCOUNT_INVALID",
		"the Midas account",
	);
}

setServerClockForTest(null);
await finish(close);
