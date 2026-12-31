/**
 * The owner's own money (S10): what an account held at the start, and moves
 * between own accounts. Neither is income, consumption or cash flow. Real
 * services, on PGlite or with --real on PostgreSQL.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-own-money-verify.ts [--real]
 */
import { getCashFlow } from "../src/cash-flow/service.ts";
import { setServerClockForTest } from "../src/credit-cards/clock.ts";
import { listIncomeReceipts } from "../src/income/receipts.ts";
import { listLedgerAccountBalances } from "../src/ledger/balances.ts";
import { createProductLedgerAccount } from "../src/ledger/product-accounts.ts";
import { createManualExpense } from "../src/manual-expenses/service.ts";
import {
	createMidasAccount,
	createMidasAllocationTransfer,
	createMidasBucket,
} from "../src/midas/service.ts";
import {
	listOwnMoney,
	recordOwnMoney,
	voidOwnMoney,
} from "../src/own-money/service.ts";
import { consumptionBetween } from "../src/spending/consumption.ts";
import {
	codeOf,
	eq,
	finish,
	openVerifyDatabase,
	USER,
} from "./helpers/verify-db.ts";

const { db, close } = await openVerifyDatabase("own_money");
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
const income = await account("INC", "INCOME");
const midas = await createMidasAccount({
	db,
	userId: USER,
	ledgerAccountId: bank,
});
const balances = async () => {
	const { accounts } = await listLedgerAccountBalances({
		db,
		userId: USER,
		limit: 100,
	} as never);
	const of = (id: string) =>
		(accounts as Array<{ id: string; accountId?: string; balance: string }>).find(
			(a) => (a.accountId ?? a.id) === id,
		)?.balance;
	return [of(bank), of(cash)];
};
const opening = (over: Record<string, unknown> = {}) => ({
	kind: "OPENING",
	accountId: bank,
	occurredOn: "2027-06-01",
	amount: "1000.00",
	idempotencyKey: key(),
	...over,
});
const move = (over: Record<string, unknown> = {}) => ({
	kind: "TRANSFER",
	accountId: bank,
	toAccountId: cash,
	occurredOn: today,
	amount: "300.00",
	idempotencyKey: key(),
	...over,
});
const record = (input: object) => recordOwnMoney(db, USER, input as never);

console.log("\n== OPENING BALANCE ==");
const first = opening({ note: " Hesap özeti " });
const opened = await record(first);
eq(await balances(), ["1000.00", "0.00"], "the account holds the opening balance");
eq(
	[(await record(first)).idempotentReplay, (await balances())[0]],
	[true, "1000.00"],
	"a repeated request writes nothing",
);
eq(
	await codeOf(() => record({ ...first, amount: "1.00" })),
	"OWN_MONEY_IDEMPOTENCY_CONFLICT",
	"the same key with other data is refused",
);
eq(
	await codeOf(() => record(opening())),
	"OWN_MONEY_ALREADY_OPENED",
	"an account has one opening balance",
);
await createManualExpense(db, USER, {
	amount: "50.00",
	budgetCategory: "MANDATORY_EXPENSE",
	sourceAssetAccountId: cash,
	occurredAt: new Date("2027-06-05T12:00:00+03:00"),
	idempotencyKey: key(),
} as never);
eq(
	await codeOf(() => record(opening({ accountId: cash, occurredOn: "2027-06-06" }))),
	"OWN_MONEY_RECORDS_BEFORE_OPENING",
	"an opening balance cannot stand after a record of the account",
);
const cashOpening = await record(
	opening({ accountId: cash, occurredOn: "2027-06-05", amount: "200.00" }),
);
eq((await balances())[1], "150.00", "on the day itself it comes first");

console.log("\n== MOVE BETWEEN OWN ACCOUNTS ==");
const moved = await record(move());
eq(await balances(), ["700.00", "450.00"], "money moves, the sum stays");
for (const [name, over] of [
	["to the same account", { toAccountId: bank }],
	["without a target", { toAccountId: undefined }],
	["to an income account", { toAccountId: income }],
	["to an unknown account", { toAccountId: key() }],
	["zero", { amount: "0.00" }],
	["in the future", { occurredOn: "2027-06-16" }],
	["on no calendar day", { occurredOn: "2027-02-30" }],
	["of an unknown kind", { kind: "GIFT" }],
] as const) {
	eq(
		await codeOf(() => record(move(over))),
		"OWN_MONEY_INVALID_INPUT",
		`refused: ${name}`,
	);
}
eq(
	await codeOf(() => record(opening({ accountId: income }))),
	"OWN_MONEY_INVALID_INPUT",
	"an income account has no opening balance here",
);
const goal = await createMidasBucket({
	db,
	userId: USER,
	midasAccountId: midas.id,
	code: "EMERGENCY",
	name: "Emergency",
	bucketType: "CORE_EMERGENCY_FUND",
	idempotencyKey: key(),
} as never);
await createMidasAllocationTransfer({
	db,
	userId: USER,
	midasAccountId: midas.id,
	fromBucketId: null,
	toBucketId: goal.id,
	amount: "600.00",
	occurredAt: now,
	idempotencyKey: key(),
} as never);
eq(
	await codeOf(() => record(move({ amount: "200.00" }))),
	"OWN_MONEY_ACCOUNT_SHORT",
	"set-aside money cannot leave the Midas account",
);
eq(await balances(), ["700.00", "450.00"], "a refused move writes nothing");

console.log("\n== NO FIGURE COUNTS THEM ==");
const window = (await getCashFlow(db, USER, { month: "2027-06" })).window;
eq(
	[window.independentIncome.value, window.familySupport.value],
	["0.00", "0.00"],
	"no income and no support",
);
eq((await listIncomeReceipts({ db, userId: USER })).length, 0, "no receipt");
eq(
	(
		await db.transaction((tx) =>
			consumptionBetween(
				tx,
				USER,
				new Date("2027-06-01T00:00:00+03:00"),
				new Date("2027-07-01T00:00:00+03:00"),
			),
		)
	).map((l) => l.cents.toString()),
	["5000"],
	"only the expense is consumption",
);

console.log("\n== LIST AND WITHDRAW ==");
eq(
	(await listOwnMoney(db, USER)).items.map((i) => [
		i.kind,
		i.accountId === bank ? "bank" : "cash",
		i.toAccountId === cash ? "cash" : null,
		i.occurredOn,
		i.amount,
		i.note,
		i.revisionNo,
	]),
	[
		["TRANSFER", "bank", "cash", today, "300.00", null, 1],
		["OPENING", "cash", null, "2027-06-05", "200.00", null, 1],
		["OPENING", "bank", null, "2027-06-01", "1000.00", "Hesap özeti", 1],
	],
	"the newest day comes first",
);
const drop = (id: string, idempotencyKey = key(), expectedRevisionNo = 1) =>
	voidOwnMoney(db, USER, id, { expectedRevisionNo, idempotencyKey });
eq(
	await codeOf(() => drop(opened.id)),
	"OWN_MONEY_ACCOUNT_SHORT",
	"an opening balance that covers set-aside money stays",
);
eq(
	await codeOf(() =>
		record({
			kind: "TRANSFER",
			accountId: bank,
			toAccountId: cash,
			occurredOn: "2027-06-04",
			amount: "10.00",
			idempotencyKey: key(),
		}),
	),
	"OWN_MONEY_BEFORE_OPENING",
	"a move before the opening balance of an account is refused",
);
const dropKey = key();
await drop(moved.id, dropKey);
eq(await balances(), ["1000.00", "150.00"], "a withdrawn move is undone");
eq(
	(await drop(moved.id, dropKey)).idempotentReplay,
	true,
	"a repeated withdrawal writes nothing",
);
eq(
	await codeOf(() => drop(moved.id, dropKey, 9)),
	"OWN_MONEY_IDEMPOTENCY_CONFLICT",
	"the same key with another number is refused",
);
eq(
	await codeOf(() => drop(moved.id)),
	"OWN_MONEY_ALREADY_VOID",
	"withdrawn is withdrawn",
);
eq(
	await codeOf(() => drop(cashOpening.id, key(), 2)),
	"OWN_MONEY_REVISION_CONFLICT",
	"a stale number is refused",
);
eq(await codeOf(() => drop(key())), "OWN_MONEY_NOT_FOUND", "unknown entry");
await drop(cashOpening.id);
await record(
	opening({ accountId: cash, occurredOn: "2027-06-05", amount: "250.00" }),
);
eq((await balances())[1], "200.00", "a withdrawn opening can be written again");
eq((await listOwnMoney(db, USER)).items.length, 2, "withdrawn entries are gone");

const purse = await account("PURSE", "ASSET");
const zero = opening({ accountId: purse, amount: "0.00" });
const empty = await record(zero);
eq(
	[(await record(zero)).idempotentReplay, (await listOwnMoney(db, USER)).items.length],
	[true, 3],
	"an account can start with nothing",
);
eq(
	await codeOf(() => record(opening({ accountId: purse }))),
	"OWN_MONEY_ALREADY_OPENED",
	"nothing is an opening balance too",
);
eq(
	await codeOf(() => record(move({ amount: "0.00" }))),
	"OWN_MONEY_INVALID_INPUT",
	"a move of nothing is refused",
);
await voidOwnMoney(db, USER, empty.id, {
	expectedRevisionNo: 1,
	idempotencyKey: key(),
});
await record(opening({ accountId: purse, amount: "5.00" }));
eq(
	(await listOwnMoney(db, USER)).items.filter((i) => i.accountId === purse).map((i) => i.amount),
	["5.00"],
	"and it can be withdrawn and written again",
);

await finish(close);
