/**
 * A bank document from its lines to recorded purchases: reader, CSV, the real
 * import review and the ledger. Synthetic data only.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-bank-document-verify.ts [--real]
 */
import {
	purchaseMark,
	readStatementTable,
	type TextLine,
	toCardCsv,
} from "../frontend/src/lib/statement-table.ts";
import {
	recordCreditCardOpeningBalance,
	recordCreditCardPurchase,
	recordCreditCardPurchaseInTransaction,
} from "../src/credit-cards/purchases.ts";
import { createCreditCard } from "../src/credit-cards/service.ts";
import { parseGenericCsvV1 } from "../src/imports/generic-csv.ts";
import {
	applyImportRow,
	applyReadyImportRows,
	resolveImportRow,
	stageImportBatch,
} from "../src/imports/service.ts";
import {
	createIncomeReceipt,
	createIncomeReceiptInTransaction,
	reviseIncomeReceipt,
} from "../src/income/receipts.ts";
import { createIncomeSource } from "../src/income/sources.ts";
import { createProductLedgerAccount } from "../src/ledger/product-accounts.ts";
import { recordPersonReceivable } from "../src/people/obligations.ts";
import { createPerson } from "../src/people/people.ts";
import { settlePersonReceivables } from "../src/people/person-settlement-orchestrator.ts";
import {
	codeOf,
	eq,
	finish,
	openVerifyDatabase,
	REAL,
	USER,
} from "./helpers/verify-db.ts";

const { pg, db, close } = await openVerifyDatabase("bank_document");
const key = () => crypto.randomUUID();
const at = (day: string) => new Date(`${day}T12:00:00+03:00`);

const newCard = async (code: string) =>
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
			occurredAt: at("2026-01-01"),
			idempotencyKey: key(),
		})
	).cardId;
const cardId = await newCard("CARD_A");
const otherCard = await newCard("CARD_B");
const buy = (card: string, amount: string, day: string) =>
	recordCreditCardPurchase({
		db,
		userId: USER,
		cardId: card,
		amount,
		purchaseCategory: "DISCRETIONARY_SPEND",
		occurredAt: at(day),
		idempotencyKey: key(),
	});
const purchases = async () =>
	(
		await pg.query<{ n: string }>(
			"select count(*)::text as n from credit_card_liability_events",
		)
	).rows[0]?.n;

const line = (...cells: [number, string][]): TextLine =>
	cells.map(([x, text]) => ({ x, width: text.length * 5, text }));
const lines = [
	line([10, "Tarih"], [100, "Açıklama"], [300, "Borç"], [400, "Alacak"]),
	line([10, "05.01.2026"], [100, 'MARKET "A", ŞUBE'], [290, "1.100,50"]),
	line([10, "06.01.2026"], [100, "KAFE"], [295, "85,00"]),
	line([10, "07.01.2026"], [100, "ÖDEME"], [400, "900,00"]),
	line([10, "08.01.2026"], [100, "MAĞAZA 3/6"], [295, "40,00"]),
];
const stage = (card: string, spendingClass = "", source = lines) => {
	const read = readStatementTable(source);
	if ("error" in read) throw new Error(read.error);
	const { csv } = toCardCsv(
		read.rows,
		card,
		purchaseMark(read.rows) ?? "MINUS",
		spendingClass,
	);
	return stageCsv(csv);
};
const stageCsv = (csv: string) =>
	stageImportBatch(db, {
		userId: USER,
		provider: "GENERIC",
		sourceKind: "GENERIC_CSV_V1",
		sourceContent: csv,
		sourceFileName: "statement-table-2.csv",
		parserType: "GENERIC_CSV",
		parserVersion: "1",
		observedAt: at("2026-01-10"),
		rows: parseGenericCsvV1(csv),
	});
const resolve = (
	row: { id: string; latestRevisionNo: number },
	mappings: object,
) =>
	resolveImportRow(db, {
		userId: USER,
		importRowId: row.id,
		expectedRevisionNo: row.latestRevisionNo,
		action: "RESOLVE_MAPPINGS",
		resolvedMappings: mappings,
		idempotencyKey: key(),
	});
const apply = (row: { id: string; latestRevisionNo: number }) =>
	applyImportRow(db, {
		userId: USER,
		importRowId: row.id,
		expectedRevisionNo: row.latestRevisionNo,
		idempotencyKey: key(),
	});

console.log("\n== FROM THE DOCUMENT TO THE REVIEW ==");
await buy(cardId, "85.00", "2026-01-06");
const staged = await stage(cardId);
eq(
	staged.rows.map((r) => [
		r.status,
		"amount" in r.payload && r.payload.amount,
		"merchant" in r.payload && r.payload.merchant,
	]),
	[
		["NEEDS_REVIEW", "1100.50", 'MARKET "A", ŞUBE'],
		["NEEDS_REVIEW", "85.00", "KAFE"],
	],
	"the debits are purchases; the payment and the installment stay out",
);
eq(await purchases(), "1", "nothing is recorded by reading");
eq(
	[(await stage(cardId)).batch.id === staged.batch.id, await purchases()],
	[true, "1"],
	"the same document again is the same batch",
);

console.log("\n== A PURCHASE THAT EXISTS IS ASKED ABOUT ==");
const [market, cafe] = staged.rows;
if (!market || !cafe) throw new Error("rows");
const category = { purchaseCategory: "DISCRETIONARY" };
const newRow = (await resolve(market, category)).row;
eq(newRow.status, "READY", "a new purchase is ready after its category");
const again = (await resolve(cafe, category)).row;
eq(
	again.status,
	"POSSIBLE_DUPLICATE",
	"a category does not hide that the purchase exists",
);
eq(
	await codeOf(() => apply(again)),
	"IMPORT_INVALID_STATE",
	"it cannot be recorded before the owner says so",
);
await apply(newRow);
eq(await purchases(), "2", "the new purchase is recorded once");
const confirmed = await resolveImportRow(db, {
	userId: USER,
	importRowId: again.id,
	expectedRevisionNo: again.latestRevisionNo,
	action: "CONFIRM_IMPORT",
	idempotencyKey: key(),
});
await apply(confirmed.row);
eq(await purchases(), "3", "two equal purchases on one day can both be real");

console.log("\n== THE CARD OR THE PURCHASE CAME LATER ==");
const [, late] = (await stage(otherCard)).rows;
if (!late) throw new Error("row");
await buy(otherCard, "85.00", "2026-01-06");
const lateRow = (await resolve(late, category)).row;
eq(
	[lateRow.status, lateRow.duplicateCandidates.length],
	["POSSIBLE_DUPLICATE", 1],
	"a purchase recorded after the document was read is found too",
);

console.log("\n== ONE CLASS FOR ALL ROWS ==");
const third = await newCard("CARD_C");
await buy(third, "85.00", "2026-01-06");
const classed = await stage(third, "MANDATORY_EXPENSE");
eq(
	classed.rows.map((r) => r.status),
	["READY", "POSSIBLE_DUPLICATE"],
	"a new row is ready at once; a purchase that exists is still asked about",
);
eq(
	(await stage(await newCard("CARD_D"), "UNCLASSIFIED")).rows.map(
		(r) => r.status,
	),
	["READY", "READY"],
	"the class can stay open",
);

console.log("\n== A ROW THAT WAITED IS CHECKED AGAIN ==");
const applyAll = async (batchId: string) => {
	const done = await applyReadyImportRows(db, { userId: USER, batchId });
	return [done.appliedCount, done.results.map((r) => r.errorCode ?? r.status)];
};
const twiceCard = await newCard("CARD_F");
const one = await stage(twiceCard, "UNCLASSIFIED");
const two = await stage(twiceCard, "MANDATORY_EXPENSE");
eq(
	[await applyAll(one.batch.id), await applyAll(two.batch.id)],
	[
		[2, ["APPLIED", "APPLIED"]],
		[0, ["IMPORT_POSSIBLE_DUPLICATE", "IMPORT_POSSIBLE_DUPLICATE"]],
	],
	"the same document with another class does not record twice",
);
const [waited] = two.rows;
if (!waited) throw new Error("row");
const asked = (await resolve(waited, { purchaseCategory: "MANDATORY" })).row;
eq(
	[asked.status, asked.duplicateCandidates.length],
	["POSSIBLE_DUPLICATE", 1],
	"saving the row again asks about it",
);
const said = await resolveImportRow(db, {
	userId: USER,
	importRowId: asked.id,
	expectedRevisionNo: asked.latestRevisionNo,
	action: "CONFIRM_IMPORT",
	idempotencyKey: key(),
});
const reclassed = (
	await resolve(said.row, { purchaseCategory: "DISCRETIONARY" })
).row;
eq(reclassed.status, "READY", "another class does not ask the same again");
eq(
	(await apply(reclassed)).row.status,
	"APPLIED",
	"what the owner confirmed is recorded",
);
const sameDay = await stage(await newCard("CARD_H"), "UNCLASSIFIED", [
	lines[0] as TextLine,
	line([10, "09.01.2026"], [100, "MARKET"], [290, "100,00"]),
	line([10, "09.01.2026"], [100, "ECZANE"], [290, "100,00"]),
]);
eq(
	await applyAll(sameDay.batch.id),
	[2, ["APPLIED", "APPLIED"]],
	"two purchases of one amount and day in one document are both recorded",
);
for (const [code, shop] of [
	["CARD_I", "MARKET"],
	["CARD_J", ""],
]) {
	const moved = await newCard(code as string);
	const unplaced = await stageCsv(
		[
			"recordType,cardId,purchaseCategory,date,amount,merchant",
			`CREDIT_CARD_PURCHASE,,MANDATORY_EXPENSE,2026-01-09,100.00,${shop}`,
			`CREDIT_CARD_PURCHASE,${moved},MANDATORY_EXPENSE,2026-01-09,100.00,${shop}`,
			"",
		].join("\n"),
	);
	const [open] = unplaced.rows;
	if (!open) throw new Error("row");
	await resolve(open, { cardId: moved });
	eq(
		await applyAll(unplaced.batch.id),
		[1, ["APPLIED", "IMPORT_POSSIBLE_DUPLICATE"]],
		`a row that got its card later is still compared with its own file (shop: ${shop || "none"})`,
	);
}
for (const [code, shops] of [
	["CARD_M", ["MIGROS", ""]],
	["CARD_N", ["", "MIGROS"]],
] as const) {
	const card = await newCard(code);
	const half = await stageCsv(
		[
			"recordType,cardId,purchaseCategory,date,amount,merchant",
			...shops.map(
				(shop) =>
					`CREDIT_CARD_PURCHASE,${card},MANDATORY_EXPENSE,2026-01-09,100.00,${shop}`,
			),
			"",
		].join("\n"),
	);
	eq(
		await applyAll(half.batch.id),
		[1, ["APPLIED", "IMPORT_POSSIBLE_DUPLICATE"]],
		`a missing shop is a question in each order (${shops.map((s) => s || "none").join(", ")})`,
	);
}
const pair = [1, 2].map(() =>
	line([10, "09.01.2026"], [100, "BILET"], [295, "15,00"]),
);
const twins = await stage(twiceCard, "UNCLASSIFIED", [
	lines[0] as TextLine,
	...pair,
]);
for (const twin of twins.rows) {
	await resolveImportRow(db, {
		userId: USER,
		importRowId: twin.id,
		expectedRevisionNo: twin.latestRevisionNo,
		action: "CONFIRM_IMPORT",
		idempotencyKey: key(),
	});
}
eq(
	await applyAll(twins.batch.id),
	[2, ["APPLIED", "APPLIED"]],
	"two equal rows of one document that were confirmed are both recorded",
);
console.log("\n== REFUSED ROWS DO NOT STAND IN THE WAY ==");
const fourth = await newCard("CARD_E");
await recordCreditCardOpeningBalance({
	db,
	userId: USER,
	cardId: fourth,
	amount: "300.00",
	occurredAt: at("2026-01-06"),
	idempotencyKey: key(),
} as never);
const mixed = await stage(fourth, "UNCLASSIFIED", [
	lines[0] as TextLine,
	line([10, "03.01.2026"], [100, "ESKI A"], [295, "10,00"]),
	line([10, "04.01.2026"], [100, "ESKI B"], [295, "20,00"]),
	line([10, "08.01.2026"], [100, "YENI"], [295, "30,00"]),
]);
const go = (afterOrdinal?: number) =>
	applyReadyImportRows(db, {
		userId: USER,
		batchId: mixed.batch.id,
		limit: 2,
		...(afterOrdinal !== undefined && { afterOrdinal }),
	});
const first = await go();
eq(
	first.results.map((r) => [r.rowOrdinal, r.errorCode]),
	[
		[0, "CREDIT_CARD_BEFORE_OPENING"],
		[1, "CREDIT_CARD_BEFORE_OPENING"],
	],
	"each refused row has its reason",
);
eq(first.nextOrdinal, 1, "a later row is ready");
const second = await go(1);
eq(
	[second.appliedCount, second.remainingReadyCount, second.nextOrdinal],
	[1, 2, null],
	"the later row is recorded; the refused rows stay",
);

console.log("\n== INCOME ROWS ==");
const ledgerAccount = async (code: string, accountType: "ASSET" | "INCOME") =>
	(
		await createProductLedgerAccount({
			db,
			userId: USER,
			code,
			name: code,
			accountType,
		})
	).account.id;
const bank = await ledgerAccount("BANK", "ASSET");
const sourceId = (
	await createIncomeSource({
		db,
		userId: USER,
		code: "JOB",
		name: "Job",
		nature: "EXTRA",
		referenceMethod: "EXCLUDED",
		incomeLedgerAccountId: await ledgerAccount("JOB", "INCOME"),
		activeFrom: "2026-01-01",
	})
).id;
const [later] = (
	await stageCsv(
		`recordType,incomeSourceId,destinationAccountId,date,amount\nINCOME_RECEIPT,${sourceId},${bank},${new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10)},60.00\n`,
	)
).rows;
if (!later) throw new Error("row");
eq(
	await codeOf(() => apply(later)),
	"IMPORT_INVALID_INPUT",
	"an income with a day that has not come is refused",
);
const [numbered] = (
	await stageCsv(
		`recordType,external_id,incomeSourceId,destinationAccountId,date,amount\nINCOME_RECEIPT,bank-no-1,${sourceId},${bank},${new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10)},61.00\n`,
	)
).rows;
if (!numbered) throw new Error("row");
eq(
	await codeOf(() => apply(numbered)),
	"IMPORT_INVALID_INPUT",
	"also when the bank gave the row a number",
);

if (REAL) {
	console.log("\n== THE SAME RECORD BY HAND AT THE SAME MOMENT ==");
	type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
	/** The import starts while the record by hand is not stored yet. */
	const together = async (
		row: { id: string; latestRevisionNo: number } | undefined,
		byHand: (tx: Tx) => Promise<unknown>,
	) => {
		if (!row) throw new Error("row");
		let imported: Promise<string> = Promise.resolve("");
		await db.transaction(async (tx) => {
			await byHand(tx);
			imported = codeOf(() => apply(row));
			await new Promise((done) => setTimeout(done, 500));
		});
		return imported;
	};
	const moment = await newCard("CARD_K");
	const purchase = (amount: string) => (tx: Tx) =>
		recordCreditCardPurchaseInTransaction({
			tx,
			userId: USER,
			cardId: moment,
			amount,
			purchaseCategory: "DISCRETIONARY_SPEND",
			occurredAt: at("2026-01-06"),
			idempotencyKey: key(),
		});
	const [market, cafe] = (await stage(moment, "UNCLASSIFIED")).rows;
	eq(
		await together(cafe, purchase("85.00")),
		"IMPORT_POSSIBLE_DUPLICATE",
		"an equal purchase by hand stops the row, and the owner is asked",
	);
	eq(
		await together(market, purchase("12.00")),
		"OK",
		"another purchase does not stop it",
	);

	// Two files with one equal row, applied at the same moment.
	const twice = await newCard("CARD_L");
	const files = [
		(await stage(twice, "DISCRETIONARY_SPEND")).rows[1],
		(
			await stageCsv(
				`recordType,cardId,date,merchant,amount,purchaseCategory\nCREDIT_CARD_PURCHASE,${twice},2026-01-06,KAFE,85.00,DISCRETIONARY_SPEND\n`,
			)
		).rows[0],
	];
	eq(
		(
			await Promise.all(
				files.map((row) => codeOf(() => apply(row as NonNullable<typeof row>))),
			)
		).sort(),
		["IMPORT_POSSIBLE_DUPLICATE", "OK"],
		"of two files applied at one moment, one asks the owner",
	);

	const [income] = (
		await stageCsv(
			`recordType,incomeSourceId,destinationAccountId,date,amount\nINCOME_RECEIPT,${sourceId},${bank},2026-01-09,70.00\n`,
		)
	).rows;
	eq(
		await together(income, (tx) =>
			createIncomeReceiptInTransaction({
				tx,
				userId: USER,
				sourceId,
				destinationAccountId: bank,
				amount: "70.00",
				receivedAt: at("2026-01-09"),
				idempotencyKey: key(),
				provenance: { type: "MANUAL", ref: "x" } as never,
			}),
		),
		"IMPORT_POSSIBLE_DUPLICATE",
		"so does an equal income by hand",
	);

	// Each posting needs two accounts; no order of arrival may block both.
	const second = await ledgerAccount("SECOND_BANK", "ASSET");
	const byHand = (amount: string, destinationAccountId: string) =>
		createIncomeReceipt({
			db,
			userId: USER,
			sourceId,
			destinationAccountId,
			amount,
			receivedAt: at("2026-01-08"),
			idempotencyKey: key(),
			provenance: { type: "MANUAL", ref: key() },
		});
	const said = new Set<string>();
	for (let i = 0; i < 25; i++) {
		const { incomeReceipt } = await byHand(`3${i}.00`, second);
		const [row] = (
			await stageCsv(
				`recordType,incomeSourceId,destinationAccountId,date,amount\nINCOME_RECEIPT,${sourceId},${bank},2026-01-07,${500 + i}.00\n`,
			)
		).rows;
		if (!row) throw new Error("row");
		for (const answer of await Promise.all([
			codeOf(() => byHand(`1${i}.00`, bank)),
			codeOf(() => byHand(`2${i}.00`, bank)),
			codeOf(() => apply(row)),
			codeOf(() =>
				reviseIncomeReceipt({
					db,
					userId: USER,
					incomeReceiptId: incomeReceipt.incomeReceiptId,
					expectedRevisionNo: 1,
					receivedAt: at("2026-01-08"),
					amount: `3${i}.00`,
					destinationAccountId: bank,
					idempotencyKey: key(),
					reasonCode: "USER_CORRECTION",
					provenance: { type: "MANUAL", ref: key() },
				}),
			),
		])) {
			said.add(answer);
		}
	}
	eq([...said], ["OK"], "incomes at one moment do not block each other");

	// A repayment holds the owner first and the account after it.
	const { person: friend } = await createPerson({
		db,
		userId: USER,
		displayName: "Friend",
		relationship: "FRIEND",
		occurredAt: at("2026-01-01"),
		idempotencyKey: key(),
	});
	const heard = new Set<string>();
	for (let i = 0; i < 12; i++) {
		await recordPersonReceivable({
			db,
			userId: USER,
			personId: friend.personId,
			amount: "20.00",
			fundingAssetAccountId: second,
			occurredAt: at("2026-01-02"),
			idempotencyKey: key(),
		});
		const [row] = (
			await stageCsv(
				`recordType,incomeSourceId,destinationAccountId,date,amount\nINCOME_RECEIPT,${sourceId},${second},2026-01-07,${700 + i}.00\n`,
			)
		).rows;
		if (!row) throw new Error("row");
		for (const answer of await Promise.all([
			codeOf(() => apply(row)),
			codeOf(() =>
				settlePersonReceivables({
					db,
					userId: USER,
					personId: friend.personId,
					cashAmount: "20.00",
					destinationAssetAccountId: second,
					isCash: true,
					occurredAt: at("2026-01-08"),
					idempotencyKey: key(),
				}),
			),
		])) {
			heard.add(answer);
		}
	}
	eq([...heard], ["OK"], "nor do an income row and a repayment");
}

await finish(close);
