/**
 * Verified installment rows (S6) on a disposable in-memory PGlite: entry,
 * correction, state against the purchase and what falls due. No money effect.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-installments-verify.ts
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { getCashFlow } from "../src/cash-flow/service.ts";
import { setServerClockForTest } from "../src/credit-cards/clock.ts";
import {
	recordCreditCardPurchase,
	updateCreditCardPurchase,
	voidCreditCardPurchase,
} from "../src/credit-cards/purchases.ts";
import {
	createCreditCard,
	createCreditCardStatement,
} from "../src/credit-cards/service.ts";
import { setDatabaseFactoryOverrideForTest } from "../src/db/client.ts";
import {
	getInstallmentSchedule,
	saveInstallmentSchedule,
} from "../src/installments/service.ts";
import { createLedgerAccount } from "../src/ledger/accounts.ts";
import { createMidasAccount } from "../src/midas/service.ts";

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
	} catch (err) {
		return (err as { code?: string }).code ?? String(err);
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
// biome-ignore lint/suspicious/noExplicitAny: cross-driver drizzle client
const db = drizzle(pg as any) as any;
setDatabaseFactoryOverrideForTest(() => db);
setServerClockForTest(() => new Date("2027-06-15T09:00:00Z"));

const USER = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
// The database holds one user; OTHER is a caller that owns nothing.
await pg.query(
	"insert into users (id, display_name, currency, timezone, auth_initialized_at) values ($1,'U','TRY','Europe/Istanbul',now())",
	[USER],
);
const at = (day: string) => new Date(`${day}T09:00:00Z`);
let k = 0;
const key = () => `in-${++k}`;

const bank = await createLedgerAccount({
	db,
	userId: USER,
	code: "BANK",
	name: "BANK",
	accountType: "ASSET",
});
const midas = await createMidasAccount({
	db,
	userId: USER,
	ledgerAccountId: bank.id,
});
const card = await createCreditCard({
	db,
	userId: USER,
	code: "CARD",
	displayName: "Card",
	issuer: "Bank",
	statementDay: 10,
	dueDay: 20,
	creditLimit: "50000.00",
	occurredAt: at("2027-01-01"),
	idempotencyKey: key(),
});
const buy = (amount: string, installmentCount: number | null) =>
	recordCreditCardPurchase({
		db,
		userId: USER,
		cardId: card.cardId,
		amount,
		installmentCount,
		purchaseCategory: "DISCRETIONARY_SPEND",
		occurredAt: at("2027-05-05"),
		idempotencyKey: key(),
	});
const phone = await buy("300.00", 3);
const rows = [
	{ dueDate: "2027-06-20", amount: "100.00" },
	{ dueDate: "2027-07-20", amount: "100.00" },
	{ dueDate: "2027-09-20", amount: "100.00" },
];
const save = (
	list: unknown[],
	expectedRevisionNo: number,
	idempotencyKey = key(),
	eventId = phone.eventId,
	userId = USER,
) =>
	saveInstallmentSchedule(db, userId, {
		purchaseEventId: eventId,
		rows: list,
		expectedRevisionNo,
		idempotencyKey,
	});
const read = async () =>
	(await getInstallmentSchedule(db, USER, phone.eventId)).state;
const due = async () =>
	(await getCashFlow(db, USER, {})).horizons.map(
		(h) => h.installmentsDue.value,
	);

console.log("-- unknown is not zero");
eq(await read(), "NONE", "no rows yet");
eq(
	(await getCashFlow(db, USER, {})).horizons[0]?.installmentsDue,
	{ state: "QUALIFIED", value: "0.00", reasons: ["INSTALLMENTS_MISSING"] },
	"an installment purchase without rows is named",
);

console.log("-- entry");
const counts = async () =>
	(
		await pg.query<{ n: number }>(
			"select (select count(*) from journal_lines) + (select count(*) from midas_allocation_transfers) as n",
		)
	).rows[0]?.n;
const before = await counts();
for (const [name, list] of [
	["more than the purchase", [{ dueDate: "2027-06-20", amount: "300.01" }]],
	["two rows on one day", [rows[0], rows[0]]],
	["a date before the purchase", [{ dueDate: "2027-05-04", amount: "1.00" }]],
	["a zero amount", [{ dueDate: "2027-06-20", amount: "0.00" }]],
	["an impossible date", [{ dueDate: "2027-02-31", amount: "1.00" }]],
] as const) {
	eq(await codeOf(() => save([...list], 0)), "INSTALLMENT_INVALID_INPUT", name);
}
eq(
	await codeOf(() => save(rows, 0, key(), phone.eventId, OTHER)),
	"INSTALLMENT_NOT_FOUND",
	"rows are per user",
);
eq((await save(rows.slice(0, 2), 0)).revisionNo, 1, "a partial list is kept");
eq(await read(), "PARTIAL", "and called partial");
const second = key();
await save(rows, 1, second);
eq(await read(), "COMPLETE", "a correction completes it");
eq(
	(await save(rows, 1, second)).idempotentReplay,
	true,
	"the same request again is a replay",
);
eq(
	await codeOf(() => save(rows.slice(0, 1), 1, second)),
	"INSTALLMENT_IDEMPOTENCY_CONFLICT",
	"one key, one request",
);
eq(
	await codeOf(() => save(rows, 1)),
	"INSTALLMENT_REVISION_CONFLICT",
	"a stale screen is refused",
);
eq(await counts(), before, "no money moves");

console.log("-- what falls due");
eq(await due(), ["100.00", "200.00", "300.00"], "by horizon");
eq(
	(await getCashFlow(db, USER, {})).horizons[0]?.installmentsDue.state,
	"EXACT",
	"all rows known",
);
await createCreditCardStatement({
	db,
	userId: USER,
	midasAccountId: midas.id,
	cardId: card.cardId,
	cycleMonth: "2027-06",
	statementAmount: "100.00",
	reservePlacement: "OUTSIDE_MIDAS",
	occurredAt: at("2027-06-11"),
	idempotencyKey: key(),
});
eq(await due(), ["0.00", "100.00", "200.00"], "a billed row is not listed again");
setServerClockForTest(() => new Date("2027-08-01T09:00:00Z"));
eq(await due(), ["0.00", "100.00", "100.00"], "a past row is not overdue");
setServerClockForTest(() => new Date("2027-06-15T09:00:00Z"));

console.log("-- the purchase changes");
const edit = (amount: string, expectedRevisionNo: number, note: string) =>
	updateCreditCardPurchase({
		db,
		userId: USER,
		eventId: phone.eventId,
		expectedRevisionNo,
		amount,
		installmentCount: 3,
		purchaseCategory: "DISCRETIONARY_SPEND",
		description: note,
		occurredAt: at("2027-05-05"),
		idempotencyKey: key(),
	});
await edit("300.00", 1, "new text");
eq(await read(), "COMPLETE", "a new description keeps the rows");
await edit("310.00", 2, "new price");
eq(await read(), "STALE", "another amount does not");
eq(await due(), ["0.00", "0.00", "0.00"], "stale rows are not used");
await save(rows, 2);
eq(await read(), "PARTIAL", "saving again checks the new amount");
await voidCreditCardPurchase({
	db,
	userId: USER,
	eventId: phone.eventId,
	expectedRevisionNo: 3,
	occurredAt: at("2027-06-12"),
	idempotencyKey: key(),
});
eq(await read(), "STALE", "a cancelled purchase");
eq(
	await codeOf(() => save(rows, 3)),
	"INSTALLMENT_PURCHASE_VOID",
	"takes no new rows",
);

const tv = await buy("200.00", 2);
await save(
	[{ dueDate: "2027-07-20", amount: "200.00" }],
	0,
	key(),
	tv.eventId,
);
eq((await save([], 1, key(), tv.eventId)).revisionNo, 2, "rows can be removed");
eq(
	(await getInstallmentSchedule(db, USER, tv.eventId)).state,
	"NONE",
	"an empty list is no schedule",
);

console.log("-- what the implementation review found");
// The June statement is due on 20.06; a row a few days off is the same bill.
const shoes = await buy("90.00", null);
await save(
	[
		{ dueDate: "2027-06-22", amount: "30.00" },
		{ dueDate: "2027-06-29", amount: "30.00" },
	],
	0,
	key(),
	shoes.eventId,
);
const first = async () =>
	(await getCashFlow(db, USER, {})).horizons[0]?.installmentsDue;
eq(
	await first(),
	{ state: "QUALIFIED", value: "30.00", reasons: ["INSTALLMENTS_MISSING"] },
	"billed within a week; partial rows are named without a count",
);
// Rows are a part of the card debt: they cannot be more than what is left.
const spare = await createCreditCard({
	db,
	userId: USER,
	code: "SPARE",
	displayName: "Spare",
	issuer: "Bank",
	statementDay: 10,
	dueDay: 20,
	creditLimit: "50000.00",
	occurredAt: at("2027-01-01"),
	idempotencyKey: key(),
});
const sofa = await recordCreditCardPurchase({
	db,
	userId: USER,
	cardId: spare.cardId,
	amount: "400.00",
	installmentCount: 2,
	purchaseCategory: "DISCRETIONARY_SPEND",
	occurredAt: at("2027-05-05"),
	idempotencyKey: key(),
});
await save(
	[
		{ dueDate: "2027-07-01", amount: "200.00" },
		{ dueDate: "2027-07-08", amount: "200.00" },
	],
	0,
	key(),
	sofa.eventId,
);
eq((await first())?.value, "430.00", "rows of two cards add up");
await createCreditCardStatement({
	db,
	userId: USER,
	midasAccountId: midas.id,
	cardId: spare.cardId,
	cycleMonth: "2027-05",
	statementAmount: "350.00",
	reservePlacement: "OUTSIDE_MIDAS",
	occurredAt: at("2027-05-11"),
	idempotencyKey: key(),
});
const capped = await first();
eq(
	[capped?.value, capped?.reasons.includes("ROWS_EXCEED_CARD_DEBT")],
	["80.00", true],
	"only the debt that is not on a statement can still fall due",
);
eq(
	(await getInstallmentSchedule(db, USER, phone.eventId)).purchaseVoid,
	true,
	"a cancelled purchase says so",
);

console.log("-- immutability");
for (const statement of [
	"update credit_card_installment_revisions set rows = '[]'",
	"delete from credit_card_installment_revisions",
]) {
	let message = "OK";
	try {
		await pg.query(statement);
	} catch (err) {
		message = String(err);
	}
	eq(message.includes("append-only"), true, statement.split(" ")[0] as string);
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
