/**
 * History for analytics (S7) on a disposable in-memory PGlite: lists of past
 * account movements that are read for analysis and never move money.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-history-verify.ts
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { setServerClockForTest } from "../src/credit-cards/clock.ts";
import { setDatabaseFactoryOverrideForTest } from "../src/db/client.ts";
import {
	addHistoryBatch,
	historySummary,
	listHistoryAccounts,
	listHistoryBatches,
	listHistoryRows,
	reviseHistoryRow,
	setHistoryCutover,
	withdrawHistoryBatch,
} from "../src/history/service.ts";
import { applyImportRow } from "../src/imports/service.ts";
import { createLedgerAccount } from "../src/ledger/accounts.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migDir = path.join(root, "migrations");

let pass = 0;
let fail = 0;
const eq = (a: unknown, b: unknown, name: string) => {
	const ok = JSON.stringify(a) === JSON.stringify(b);
	if (ok) pass++;
	else fail++;
	console.log(
		`  ${ok ? "✓" : "✗"} ${name}${ok ? "" : ` got ${JSON.stringify(a)}`}`,
	);
};
const codeOf = async (work: () => Promise<unknown>) => {
	try {
		await work();
		return "OK";
	} catch (e) {
		return (e as { code?: string }).code ?? (e as Error).message;
	}
};

const journal = JSON.parse(
	readFileSync(path.join(migDir, "meta/_journal.json"), "utf8"),
) as { entries: { tag: string }[] };
const pg = new PGlite();
await pg.query("SET timezone='UTC'");
for (const entry of journal.entries) {
	const raw = readFileSync(path.join(migDir, `${entry.tag}.sql`), "utf8");
	for (const chunk of raw.split(/-->\s*statement-breakpoint/)) {
		if (chunk.trim()) await pg.exec(chunk.trim());
	}
}
await pg.query(
	"ALTER TABLE users DROP CONSTRAINT IF EXISTS users_singleton_key_check",
);
await pg.query(
	"ALTER TABLE users DROP CONSTRAINT IF EXISTS users_singleton_key_unique",
);
// biome-ignore lint/suspicious/noExplicitAny: cross-driver drizzle client
const db = drizzle(pg as any) as any;
setDatabaseFactoryOverrideForTest(() => db);
setServerClockForTest(() => new Date("2027-06-15T09:00:00Z"));

const USER = "11111111-aaaa-4aaa-8aaa-888888888888";
const OTHER_USER = "11111111-aaaa-4aaa-8aaa-999999999999";
for (const id of [USER, OTHER_USER]) {
	await pg.query(
		"insert into users (id, display_name, currency, timezone, auth_initialized_at) values ($1,'U','TRY','Europe/Istanbul',now())",
		[id],
	);
}
const bank = await createLedgerAccount({
	db,
	userId: USER,
	code: "BANK",
	name: "Bank",
	accountType: "ASSET",
});
const foreign = await createLedgerAccount({
	db,
	userId: OTHER_USER,
	code: "BANK",
	name: "Bank",
	accountType: "ASSET",
});

const UNTOUCHED = [
	"canonical_transactions",
	"journal_entries",
	"journal_lines",
	"income_receipts",
	"credit_card_liability_events",
	"import_rows",
	"import_row_results",
	"import_external_identity_claims",
];
const fingerprint = async () => {
	const out: number[] = [];
	for (const table of UNTOUCHED) {
		const res = await pg.query<{ n: number }>(
			`select count(*)::int n from ${table}`,
		);
		out.push(res.rows[0]?.n ?? -1);
	}
	return out;
};
const before = await fingerprint();

const row = (
	date: string,
	amount: string,
	description: string,
	direction = "OUTFLOW",
) => ({ date, direction, amount, description, category: null });
const batch = {
	accountId: bank.id,
	coverageStart: "2027-01-01",
	coverageEnd: "2027-02-28",
	parserType: "GENERIC_CSV",
	parserVersion: "1",
	currency: "TRY",
	fileName: "january.csv",
	rows: [
		row("2027-01-05", "10.00", "Coffee"),
		row("2027-01-05", "10.00", "Coffee"),
		row("2027-02-10", "25.50", "Books"),
		row("2027-02-12", "100.00", "Stipend", "INFLOW"),
	],
};

/** Adds a list and confirms every list that it may hide. */
const addOver = async (input: typeof batch) =>
	addHistoryBatch(db, USER, {
		...input,
		replacesBatchIds: (await listHistoryBatches(db, USER))
			.filter((b) => !b.withdrawn)
			.map((b) => b.batchId),
	});

console.log("-- cut-over");
eq(
	await codeOf(() => addHistoryBatch(db, USER, batch)),
	"HISTORY_CUTOVER_REQUIRED",
	"a list needs the cut-over date of its account",
);
eq(
	await codeOf(() =>
		setHistoryCutover(db, USER, {
			accountId: foreign.id,
			cutoverDate: "2027-05-01",
			expectedRevisionNo: 0,
			idempotencyKey: "cut-foreign",
		}),
	),
	"HISTORY_NOT_FOUND",
	"another user's account is not found",
);
const cut = {
	accountId: bank.id,
	cutoverDate: "2027-04-01",
	expectedRevisionNo: 0,
	idempotencyKey: "cut-1",
};
await setHistoryCutover(db, USER, cut);
eq(
	(await setHistoryCutover(db, USER, cut)).idempotentReplay,
	true,
	"a retry replays",
);
eq(
	await codeOf(() =>
		setHistoryCutover(db, USER, { ...cut, idempotencyKey: "cut-2" }),
	),
	"HISTORY_REVISION_CONFLICT",
	"a stale cut-over change is refused",
);

console.log("-- a list");
const first = await addHistoryBatch(db, USER, batch);
eq([first.rowCount, first.idempotentReplay], [4, false], "rows are stored");
const again = await addHistoryBatch(db, USER, batch);
eq(
	[again.batchId === first.batchId, again.idempotentReplay],
	[true, true],
	"the same list again adds nothing",
);
const bad = (change: Record<string, unknown>) =>
	codeOf(() => addHistoryBatch(db, USER, { ...batch, ...change }));
eq(
	await bad({ rows: [row("2027-03-01", "1.00", "x")] }),
	"HISTORY_INVALID_INPUT",
	"a row outside the coverage is refused",
);
eq(
	await bad({ coverageEnd: "2027-07-01" }),
	"HISTORY_INVALID_INPUT",
	"coverage cannot reach the future",
);
eq(
	await bad({ currency: "USD" }),
	"HISTORY_INVALID_INPUT",
	"only Turkish lira",
);
eq(
	await bad({ rows: [row("2027-01-05", "0.00", "x")] }),
	"HISTORY_INVALID_INPUT",
	"an amount is positive",
);

console.log("-- coverage is stated, unknown is not zero");
const month = async (m: string) => {
	const all = await historySummary(db, USER, { from: m, to: m });
	const found = all.find((x) => x.accountId === bank.id);
	return found
		? [found.coverage, found.outflow, found.inflow]
		: ["ABSENT", null, null];
};
eq(await month("2027-01"), ["COVERED", "20.00", "0.00"], "two equal rows");
eq(await month("2027-02"), ["COVERED", "25.50", "100.00"], "both directions");
eq(await month("2027-03"), ["UNKNOWN", null, null], "no list, no figure");
eq(await month("2027-04"), ["LEDGER", null, null], "ledger from the cut-over");

console.log("-- a day belongs to the newest list that covers it");
const february = {
	...batch,
	coverageStart: "2027-02-01",
	coverageEnd: "2027-03-15",
	fileName: "february.csv",
	rows: [
		row("2027-02-10", "25.50", "BOOK STORE 0042"),
		row("2027-02-12", "100.00", "Stipend", "INFLOW"),
		row("2027-02-20", "500.00", "Card payment", "TRANSFER"),
		row("2027-03-02", "7.00", "Bus"),
	],
};
eq(
	await codeOf(() => addHistoryBatch(db, USER, february)),
	"HISTORY_OVERLAP_NOT_CONFIRMED",
	"older days are not hidden without a confirmation",
);
const active = (await listHistoryBatches(db, USER))
	.filter((b) => !b.withdrawn)
	.map((b) => b.batchId);
eq(
	await codeOf(() =>
		addHistoryBatch(db, USER, {
			...february,
			replacesBatchIds: active.slice(0, -1),
		}),
	),
	"HISTORY_OVERLAP_NOT_CONFIRMED",
	"naming only some of the lists is not enough",
);
const overlap = await addOver(february);
eq(await month("2027-02"), ["COVERED", "25.50", "100.00"], "same event once");
eq(
	(await historySummary(db, USER, { from: "2027-02", to: "2027-02" }))[0]
		?.transfer,
	"500.00",
	"a transfer is neither spending nor income",
);
eq(await month("2027-01"), ["COVERED", "20.00", "0.00"], "older days stay");
eq(await month("2027-03"), ["PARTIAL", "7.00", "0.00"], "half a month");

console.log("-- correction");
const bookRow = async (batchId: string, text: string) => {
	const found = (await listHistoryRows(db, USER, batchId)).find(
		(r) => r.description === text,
	);
	if (!found) throw new Error("no row");
	return found;
};
const change = {
	date: "2027-02-10",
	direction: "OUTFLOW",
	amount: "30.00",
	description: "Books",
	category: null,
	excluded: false,
	expectedRevisionNo: 1,
	idempotencyKey: "fix-hidden",
};
const hidden = await bookRow(first.batchId, "Books");
eq(hidden.counted, false, "the older copy is shown as not counted");
await reviseHistoryRow(db, USER, hidden.rowId, change);
eq(
	await month("2027-02"),
	["COVERED", "25.50", "100.00"],
	"a correction in a list that does not own the day has no effect",
);
const books = await bookRow(overlap.batchId, "BOOK STORE 0042");
const fix = { ...change, idempotencyKey: "fix-1" };
await reviseHistoryRow(db, USER, books.rowId, fix);
eq(await month("2027-02"), ["COVERED", "30.00", "100.00"], "corrected");
eq(
	(await reviseHistoryRow(db, USER, books.rowId, fix)).idempotentReplay,
	true,
	"a correction retry replays",
);
await reviseHistoryRow(db, USER, books.rowId, {
	...fix,
	excluded: true,
	expectedRevisionNo: 2,
	idempotencyKey: "fix-2",
});
eq(await month("2027-02"), ["COVERED", "0.00", "100.00"], "excluded");

console.log("-- the cut-over moves");
await setHistoryCutover(db, USER, {
	...cut,
	cutoverDate: "2027-02-11",
	expectedRevisionNo: 1,
	idempotencyKey: "cut-3",
});
eq(
	await month("2027-02"),
	["PARTIAL", "0.00", "0.00"],
	"the month of the cut-over is never complete",
);
eq((await month("2027-03"))[0], "LEDGER", "March is ledger territory");
eq(
	(await listHistoryAccounts(db, USER)).find((a) => a.accountId === bank.id)
		?.cutoverDate,
	"2027-02-11",
	"the account shows its cut-over",
);
await setHistoryCutover(db, USER, {
	...cut,
	expectedRevisionNo: 2,
	idempotencyKey: "cut-4",
});

console.log("-- withdrawal");
eq(
	await codeOf(() =>
		withdrawHistoryBatch(db, USER, first.batchId, {
			replacedByBatchId: first.batchId,
		}),
	),
	"HISTORY_INVALID_INPUT",
	"a list cannot replace itself",
);
await withdrawHistoryBatch(db, USER, first.batchId, {
	replacedByBatchId: overlap.batchId,
});
eq(await month("2027-01"), ["UNKNOWN", null, null], "its coverage goes too");
eq(
	await codeOf(() =>
		withdrawHistoryBatch(db, USER, overlap.batchId, {
			replacedByBatchId: first.batchId,
		}),
	),
	"HISTORY_INVALID_INPUT",
	"a withdrawn list cannot replace one",
);
eq(
	(await listHistoryBatches(db, USER))
		.map((b) => b.withdrawn)
		.filter(Boolean).length,
	1,
	"the withdrawn list stays visible",
);
eq(
	(await addOver(batch)).idempotentReplay,
	false,
	"a withdrawn list can be added again",
);

eq(
	await bad({ rows: [row("2027-13-01", "1.00", "x")] }),
	"HISTORY_INVALID_INPUT",
	"an impossible month is refused, not a fault",
);

console.log("-- pasting an older list again brings it back");
const one = { ...batch, rows: [row("2027-01-05", "1.00", "one")] };
const other = { ...batch, rows: [row("2027-01-05", "2.00", "two")] };
await addOver(one);
await addOver(other);
eq(await month("2027-01"), ["COVERED", "2.00", "0.00"], "the newer one");
eq(
	(await addOver(one)).idempotentReplay,
	false,
	"a hidden list is added again",
);
eq(await month("2027-01"), ["COVERED", "1.00", "0.00"], "and owns the days");
eq(
	(await addHistoryBatch(db, USER, one)).idempotentReplay,
	true,
	"the retry of the newest list adds nothing",
);

console.log("-- it never posts");
eq(
	await codeOf(() =>
		applyImportRow(db, {
			userId: USER,
			importRowId: books.rowId,
			expectedRevisionNo: 1,
			idempotencyKey: "apply-history",
		}),
	),
	"IMPORT_ROW_NOT_FOUND",
	"a history row is not an import row",
);
eq(await fingerprint(), before, "no money table changed");

console.log("-- isolation and immutability");
eq(await listHistoryBatches(db, OTHER_USER), [], "lists are per user");
eq(
	await codeOf(() => listHistoryRows(db, OTHER_USER, overlap.batchId)),
	"HISTORY_NOT_FOUND",
	"rows are per user",
);
for (const table of [
	"history_batches",
	"history_row_revisions",
	"history_batch_withdrawals",
	"history_cutovers",
]) {
	const message = await pg.query(`delete from ${table}`).then(
		() => "",
		(e: Error) => e.message,
	);
	eq(message.includes("immutable"), true, `${table} is append-only`);
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
