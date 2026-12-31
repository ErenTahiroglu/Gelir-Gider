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
import { recordCreditCardPurchase } from "../src/credit-cards/purchases.ts";
import { createCreditCard } from "../src/credit-cards/service.ts";
import { parseGenericCsvV1 } from "../src/imports/generic-csv.ts";
import {
	applyImportRow,
	resolveImportRow,
	stageImportBatch,
} from "../src/imports/service.ts";
import {
	codeOf,
	eq,
	finish,
	openVerifyDatabase,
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
const stage = (card: string) => {
	const read = readStatementTable(lines);
	if ("error" in read) throw new Error(read.error);
	const { csv } = toCardCsv(
		read.rows,
		card,
		purchaseMark(read.rows) ?? "MINUS",
	);
	return stageImportBatch(db, {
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
};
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

await finish(close);
