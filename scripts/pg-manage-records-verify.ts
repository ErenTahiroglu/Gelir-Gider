/**
 * The owner renames and archives a money account, corrects an income source,
 * and manages spending categories. No money disappears and nothing that was
 * true earlier is lost.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-manage-records-verify.ts [--real]
 */
import {
	createIncomeSource,
	archiveIncomeSource,
	correctIncomeSource,
} from "../src/income/sources.ts";
import { getMonthlyReferenceIncome } from "../src/income/reference.ts";
import { listLedgerAccountBalances } from "../src/ledger/balances.ts";
import {
	archiveMoneyAccount,
	createProductLedgerAccount,
	renameMoneyAccount,
} from "../src/ledger/product-accounts.ts";
import { ensurePeopleOverpaymentIncomeSourceInTransaction } from "../src/people/ledger-provisioning.ts";
import { createManualExpense } from "../src/manual-expenses/service.ts";
import { recordOwnMoney } from "../src/own-money/service.ts";
import {
	archiveSpendingCategory,
	createSpendingCategory,
	listSpendingCategories,
	updateSpendingCategory,
} from "../src/spending-categories/service.ts";
import {
	codeOf,
	eq,
	finish,
	openVerifyDatabase,
	REAL,
	USER,
} from "./helpers/verify-db.ts";

const userId = USER;
const OTHER = "22222222-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const { db, pg, close } = await openVerifyDatabase("manage_records");

const account = async (code: string, accountType: "ASSET" | "INCOME") =>
	(
		await createProductLedgerAccount({
			db,
			userId,
			code,
			name: code,
			accountType,
		})
	).account.id;
const opening = (accountId: string, amount: string, key: string) =>
	recordOwnMoney(db, userId, {
		kind: "OPENING",
		accountId,
		occurredOn: "2026-06-01",
		amount,
		idempotencyKey: key,
	});
const spend = (accountId: string, key: string, amount: string) =>
	createManualExpense(db, userId, {
		amount,
		sourceAssetAccountId: accountId,
		budgetCategory: "MANDATORY_EXPENSE",
		occurredAt: new Date("2026-06-02T09:00:00Z"),
		idempotencyKey: key,
	});

console.log("Money accounts");
const bank = await account("BANK", "ASSET");
const salaryAccount = await account("SALARY", "INCOME");
await opening(bank, "100.00", "open-bank");
const renamed = await renameMoneyAccount({
	db,
	userId,
	accountId: bank,
	name: "  Maaş hesabı ",
});
eq(renamed.name, "Maaş hesabı", "a money account gets a new name");
eq(renamed.code, "USR_BANK", "and keeps its code");
eq(
	await codeOf(() =>
		renameMoneyAccount({ db, userId, accountId: bank, name: " " }),
	),
	"LEDGER_INVALID_ENTRY",
	"an empty name is refused",
);
eq(
	await codeOf(() =>
		renameMoneyAccount({ db, userId: OTHER, accountId: bank, name: "x" }),
	),
	"LEDGER_ACCOUNT_NOT_FOUND",
	"another owner's account is not found",
);
eq(
	await codeOf(() =>
		renameMoneyAccount({ db, userId, accountId: salaryAccount, name: "x" }),
	),
	"LEDGER_ACCOUNT_NOT_FOUND",
	"an account that holds no money is not managed here",
);
eq(
	await codeOf(() => archiveMoneyAccount({ db, userId, accountId: bank })),
	"LEDGER_ACCOUNT_HAS_BALANCE",
	"an account with money cannot be archived",
);
eq(
	await codeOf(() =>
		archiveMoneyAccount({ db, userId: OTHER, accountId: bank }),
	),
	"LEDGER_ACCOUNT_NOT_FOUND",
	"nor by another owner",
);
await spend(bank, "spend-all", "100.00");
const archived = await archiveMoneyAccount({ db, userId, accountId: bank });
eq(archived.archivedAt !== null, true, "an empty account is archived");
eq(
	(await archiveMoneyAccount({ db, userId, accountId: bank })).archivedAt,
	archived.archivedAt,
	"the same request again changes nothing",
);
eq(
	await codeOf(() =>
		renameMoneyAccount({ db, userId, accountId: bank, name: "x" }),
	),
	"LEDGER_ACCOUNT_ARCHIVED",
	"an archived account keeps its name",
);
eq(
	(
		await listLedgerAccountBalances({ db, userId, includeArchived: false })
	).accounts.some((a) => a.accountId === bank),
	false,
	"and leaves the lists",
);

const wallet = await account("WALLET", "ASSET");
await account("SECOND", "ASSET");
eq(
	await codeOf(() =>
		renameMoneyAccount({ db, userId, accountId: wallet, name: "second" }),
	),
	"LEDGER_ACCOUNT_CODE_CONFLICT",
	"an account does not take the name of another open account",
);
await renameMoneyAccount({ db, userId, accountId: wallet, name: "Purse" });
const open = (code: string, name: string) =>
	codeOf(() =>
		createProductLedgerAccount({ db, userId, code, name, accountType: "ASSET" }),
	);
eq(
	[await open("PURSE", "Purse"), await open("WALLET", "WALLET")],
	["LEDGER_ACCOUNT_CODE_CONFLICT", "LEDGER_ACCOUNT_CODE_CONFLICT"],
	"nor does a new account, and a first name stays taken",
);

if (REAL) {
	// Money that arrives while the account is archived: never both.
	for (let i = 0; i < 5; i++) {
		const racing = await account(`RACE_${i}`, "ASSET");
		const [a, b] = await Promise.all([
			codeOf(() => archiveMoneyAccount({ db, userId, accountId: racing })),
			codeOf(() => opening(racing, "5.00", `race-${i}`)),
		]);
		eq([a, b].filter((r) => r === "OK").length, 1, `race ${i}: ${a} / ${b}`);
	}
}

console.log("Income sources");
const source = await createIncomeSource({
	db,
	userId,
	code: "SALARY",
	name: "Maas",
	nature: "REGULAR",
	referenceMethod: "FIXED_MONTHLY",
	expectedMonthlyAmount: "1000.00",
	incomeLedgerAccountId: salaryAccount,
	activeFrom: "2026-01-01",
});
const correct = (fields: {
	name: string;
	expectedMonthlyAmount: string | null;
}) => correctIncomeSource({ db, userId, sourceId: source.id, ...fields });
const corrected = await correct({
	name: " Maaş ",
	expectedMonthlyAmount: "1250.5",
});
eq(
	[corrected.name, corrected.expectedMonthlyAmount],
	["Maaş", "1250.50"],
	"the name and the expected amount are corrected",
);
eq(
	(await getMonthlyReferenceIncome({ db, userId, asOf: new Date() })).total,
	"1250.50",
	"the reference income uses the new amount",
);
await correct({ name: "Maaş", expectedMonthlyAmount: "1250.50" });
const history = async () =>
	(
		await pg.query<{ corrections: unknown[] }>(
			"select corrections from income_sources where id = $1",
			[source.id],
		)
	).rows[0]?.corrections.map((c) => {
		const { name, expectedMonthlyAmount } = c as Record<string, unknown>;
		return [name, expectedMonthlyAmount];
	});
eq(
	await history(),
	[["Maas", "1000.00"]],
	"the earlier values stay, once per real change",
);
for (const [amount, name] of [
	[null, "no amount"],
	["0.00", "zero"],
	["-5.00", "a negative amount"],
	["abc", "no number"],
] as const) {
	eq(
		await codeOf(() => correct({ name: "Maaş", expectedMonthlyAmount: amount })),
		"INCOME_INVALID_INPUT",
		`${name} is refused for a fixed income`,
	);
}
eq(
	await codeOf(() =>
		correct({ name: " ", expectedMonthlyAmount: "1250.50" }),
	),
	"INCOME_INVALID_INPUT",
	"an empty name is refused",
);
eq(
	await codeOf(() =>
		correctIncomeSource({
			db,
			userId: OTHER,
			sourceId: source.id,
			name: "x",
			expectedMonthlyAmount: "1.00",
		}),
	),
	"INCOME_SOURCE_NOT_FOUND",
	"another owner's source is not found",
);
const median = await createIncomeSource({
	db,
	userId,
	code: "MEDIAN",
	name: "Ders",
	nature: "REGULAR",
	referenceMethod: "ROLLING_MEDIAN",
	rollingMedianMonths: 3,
	incomeLedgerAccountId: salaryAccount,
	activeFrom: "2026-01-01",
});
eq(
	await codeOf(() =>
		correctIncomeSource({
			db,
			userId,
			sourceId: median.id,
			name: "Ders",
			expectedMonthlyAmount: "5.00",
		}),
	),
	"INCOME_INVALID_INPUT",
	"a source that is calculated from receipts takes no amount",
);
const refusedByDatabase = (set: string) =>
	codeOf(() =>
		pg.query(`update income_sources set ${set} where id = $1`, [source.id]),
	);
for (const set of [
	"nature = 'SUPPORT', reference_method = 'EXCLUDED'",
	"active_from = '2026-02-01'",
	"corrections = '[]'::jsonb",
	"name = 'y', corrections = '[]'::jsonb",
]) {
	eq(await refusedByDatabase(set), "P0001", `the database refuses: ${set}`);
}
await archiveIncomeSource({ db, userId, sourceId: source.id });
eq(
	await codeOf(() => correct({ name: "x", expectedMonthlyAmount: "1.00" })),
	"INCOME_SOURCE_ARCHIVED",
	"an archived source is not corrected",
);
eq((await history())?.length, 1, "archiving is not a correction");

const { incomeSourceId: internal } = await db.transaction((tx) =>
	ensurePeopleOverpaymentIncomeSourceInTransaction(tx, userId),
);
eq(
	[
		await codeOf(() => archiveIncomeSource({ db, userId, sourceId: internal })),
		await codeOf(() =>
			correctIncomeSource({
				db,
				userId,
				sourceId: internal,
				name: "x",
				expectedMonthlyAmount: null,
			}),
		),
		await codeOf(() =>
			pg.query("update income_sources set archived_at = now() where id = $1", [
				internal,
			]),
		),
	],
	["INCOME_SOURCE_IN_USE", "INCOME_SOURCE_IN_USE", "P0001"],
	"the source that the app uses for overpayments stays as it is",
);

console.log("Spending categories");
const before = (await listSpendingCategories(db, userId)).length;
const pets = await createSpendingCategory(db, userId, {
	name: "Evcil hayvan",
	defaultBudgetCategory: "ASK",
});
eq(
	(await listSpendingCategories(db, userId)).length,
	before + 1,
	"a category is added",
);
eq(
	await codeOf(() =>
		createSpendingCategory(db, userId, {
			name: " EVCİL HAYVAN",
			defaultBudgetCategory: "ASK",
		}),
	),
	"SPENDING_CATEGORY_CONFLICT",
	"the same name again is refused, so a repeated request adds nothing",
);
eq(
	await codeOf(() =>
		updateSpendingCategory(db, userId, pets.id, { name: "market" }),
	),
	"SPENDING_CATEGORY_CONFLICT",
	"a category does not take the name of another",
);
eq(
	(
		await updateSpendingCategory(db, userId, pets.id, {
			name: "Evcil Hayvan",
			defaultBudgetCategory: "MANDATORY_EXPENSE",
		})
	).name,
	"Evcil Hayvan",
	"a category is corrected, also when only the letter size changes",
);
await archiveSpendingCategory(db, userId, pets.id);
eq(
	await codeOf(() =>
		updateSpendingCategory(db, userId, pets.id, { name: "y" }),
	),
	"SPENDING_CATEGORY_CONFLICT",
	"an archived category is not changed",
);
eq(
	await codeOf(() =>
		createSpendingCategory(db, userId, {
			name: "Evcil Hayvan",
			defaultBudgetCategory: "ASK",
		}),
	),
	"OK",
	"the name of an archived category can be used again",
);

await finish(close);
