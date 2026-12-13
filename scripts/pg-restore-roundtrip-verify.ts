/**
 * A backup of corrected records must restore into an empty database, on two
 * disposable in-memory PGlite databases at head schema.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-restore-roundtrip-verify.ts
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { exportDatabaseSnapshot } from "../src/backups/export.ts";
import { computeTableContentHash } from "../src/backups/manifest.ts";
import { getBackupTableDescriptors } from "../src/backups/registry.ts";
import {
	recordCreditCardPurchase,
	updateCreditCardPurchase,
	voidCreditCardPurchase,
} from "../src/credit-cards/purchases.ts";
import { createCreditCard } from "../src/credit-cards/service.ts";
import { setDatabaseFactoryOverrideForTest } from "../src/db/client.ts";
import {
	createFamilyConsumption,
	updateFamilyConsumption,
} from "../src/family-consumption/service.ts";
import {
	createContextFact,
	updateContextFact,
} from "../src/financial-context/service.ts";
import {
	addHistoryBatch,
	reviseHistoryRow,
	listHistoryRows,
	setHistoryCutover,
	withdrawHistoryBatch,
} from "../src/history/service.ts";
import { saveInstallmentSchedule } from "../src/installments/service.ts";
import { createLedgerAccount } from "../src/ledger/accounts.ts";
import {
	computeRestoreOrderFromSchema,
	insertSnapshotRows,
} from "./restore-backup.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migDir = path.join(root, "migrations");
const journal = JSON.parse(
	readFileSync(path.join(migDir, "meta/_journal.json"), "utf8"),
) as { entries: { tag: string }[] };

let pass = 0;
let fail = 0;
const check = (cond: boolean, name: string, extra = "") => {
	if (cond) pass++;
	else fail++;
	console.log(`  ${cond ? "✓" : "✗"} ${name}${extra ? ` ${extra}` : ""}`);
};

async function makeDb() {
	const pg = new PGlite();
	await pg.query("SET timezone='UTC'");
	for (const entry of journal.entries) {
		const raw = readFileSync(path.join(migDir, `${entry.tag}.sql`), "utf8");
		for (const chunk of raw.split(/-->\s*statement-breakpoint/)) {
			if (chunk.trim()) await pg.exec(chunk.trim());
		}
	}
	// biome-ignore lint/suspicious/noExplicitAny: cross-driver drizzle client
	return { pg, db: drizzle(pg as any) as any };
}
const descriptors = getBackupTableDescriptors();
/** Table name to content hash, for every backed-up table. */
const hashes = async (tables: { tableName: string; rows: object[] }[]) => {
	const out: Record<string, string> = {};
	for (const t of tables) {
		out[t.tableName] = (
			await computeTableContentHash(t.rows as Record<string, unknown>[])
		).hash;
	}
	return out;
};

const source = await makeDb();
setDatabaseFactoryOverrideForTest(() => source.db);
const USER = "11111111-aaaa-4aaa-8aaa-555555555555";
await source.pg.query(
	"insert into users (id, display_name, currency, timezone, auth_initialized_at) values ($1,'U','TRY','Europe/Istanbul',now())",
	[USER],
);
const category = (
	await source.pg.query<{ id: string }>(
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
const family = await createFamilyConsumption(source.db, USER, {
	...fields,
	amount: "80.00",
	idempotencyKey: "r-1",
});
await updateFamilyConsumption(source.db, USER, family.consumptionId, {
	...fields,
	amount: "260.00",
	expectedRevisionNo: 1,
	idempotencyKey: "r-2",
});

const fact = {
	dimension: "TRANSITION",
	state: "PLANNED",
	certainty: "FORECAST",
	effectiveDate: "2026-09-01",
	note: "B",
};
const context = await createContextFact(source.db, USER, {
	...fact,
	idempotencyKey: "r-c1",
});
await updateContextFact(source.db, USER, context.contextId, {
	...fact,
	note: "A",
	expectedRevisionNo: 1,
	idempotencyKey: "r-c2",
});

// Two lists, a corrected row and a withdrawal that names its replacement.
const bank = await createLedgerAccount({
	db: source.db,
	userId: USER,
	code: "BANK_R",
	name: "Bank",
	accountType: "ASSET",
});
await setHistoryCutover(source.db, USER, {
	accountId: bank.id,
	cutoverDate: "2026-07-01",
	expectedRevisionNo: 0,
	idempotencyKey: "r-cut",
});
const list = (fileName: string, amount: string, replacesBatchIds: string[]) =>
	addHistoryBatch(source.db, USER, {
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
const [listRow] = await listHistoryRows(source.db, USER, older.batchId);
await reviseHistoryRow(source.db, USER, listRow?.rowId as string, {
	date: "2026-05-02",
	direction: "OUTFLOW",
	amount: "12.00",
	description: "x",
	excluded: false,
	expectedRevisionNo: 1,
	idempotencyKey: "r-h1",
});
await withdrawHistoryBatch(source.db, USER, older.batchId, {
	replacedByBatchId: newer.batchId,
});

const card = await createCreditCard({
	db: source.db,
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
	db: source.db,
	userId: USER,
	cardId: card.cardId,
	amount: "80.00",
	purchaseCategory: "MANDATORY_EXPENSE",
	occurredAt: new Date("2026-06-01T09:00:00Z"),
	idempotencyKey: "r-p1",
});
await updateCreditCardPurchase({
	db: source.db,
	userId: USER,
	eventId: bought.eventId,
	expectedRevisionNo: 1,
	amount: "260.00",
	purchaseCategory: "MANDATORY_EXPENSE",
	occurredAt: new Date("2026-06-02T09:00:00Z"),
	idempotencyKey: "r-p2",
});
await saveInstallmentSchedule(source.db, USER, {
	purchaseEventId: bought.eventId,
	rows: [{ dueDate: "2026-07-20", amount: "260.00" }],
	expectedRevisionNo: 0,
	idempotencyKey: "r-inst",
});
await voidCreditCardPurchase({
	db: source.db,
	userId: USER,
	eventId: bought.eventId,
	expectedRevisionNo: 2,
	idempotencyKey: "r-p3",
});

const exported = await source.db.transaction(
	// biome-ignore lint/suspicious/noExplicitAny: drizzle tx
	(tx: any) => exportDatabaseSnapshot(tx),
);
const expected = await hashes(exported.tables);

const target = await makeDb();
const restore = () =>
	// biome-ignore lint/suspicious/noExplicitAny: drizzle tx
	target.db.transaction(async (tx: any) => {
		await insertSnapshotRows(
			tx,
			exported.tables,
			descriptors,
			computeRestoreOrderFromSchema(),
			1,
		);
	});
let restored = false;
try {
	await restore();
	restored = true;
	check(true, "corrected and cancelled records restore");
} catch (e) {
	const err = e as Error & { cause?: Error };
	check(
		false,
		"corrected and cancelled records restore",
		(err.cause?.message ?? err.message).slice(0, 200),
	);
}

if (restored) {
	const again = await target.db.transaction(
		// biome-ignore lint/suspicious/noExplicitAny: drizzle tx
		(tx: any) => exportDatabaseSnapshot(tx),
	);
	check(
		JSON.stringify(await hashes(again.tables)) === JSON.stringify(expected),
		"the restored data is identical",
	);
	// The guards are active again afterwards.
	let refused = false;
	try {
		await target.pg.query(
			"update family_funded_consumption_revisions set amount = 1",
		);
	} catch (e) {
		refused = (e as Error).message.includes("immutable");
	}
	check(refused, "append-only guards are active after the restore");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
