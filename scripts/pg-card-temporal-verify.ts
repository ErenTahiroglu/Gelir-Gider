/**
 * No credit-card CREATE or UPDATE accepts an event time later than the trusted
 * server clock (DEC-10), on a disposable in-memory PGlite at head schema.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-card-temporal-verify.ts
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { setServerClockForTest } from "../src/credit-cards/clock.ts";
import {
	payCreditCardStatement,
	reopenCreditCardStatementPayment,
} from "../src/credit-cards/payments.ts";
import {
	recordCreditCardOpeningBalance,
	recordCreditCardPurchase,
	recordCreditCardPurchaseInTransaction,
	recordSharedCreditCardPurchase,
	updateCreditCardOpeningBalance,
	voidCreditCardOpeningBalance,
	updateCreditCardPurchase,
	updateCreditCardPurchaseWithSplit,
} from "../src/credit-cards/purchases.ts";
import {
	createCreditCard,
	createCreditCardStatement,
	updateCreditCard,
	updateCreditCardStatement,
} from "../src/credit-cards/service.ts";
import {
	createCreditCardPurchaseSplit,
	updateCreditCardPurchaseSplit,
} from "../src/credit-cards/splits.ts";
import { reconcileStatement } from "../src/credit-cards/statement-reconciliation.ts";
import { setDatabaseFactoryOverrideForTest } from "../src/db/client.ts";
import { createLedgerAccount } from "../src/ledger/accounts.ts";
import { createMidasAccount } from "../src/midas/service.ts";
import { createPerson } from "../src/people/people.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migDir = path.join(root, "migrations");

let pass = 0;
let fail = 0;
const check = (cond: boolean, name: string, extra = "") => {
	if (cond) pass++;
	else fail++;
	console.log(`  ${cond ? "✓" : "✗"} ${name}${extra ? ` ${extra}` : ""}`);
};

const pg = new PGlite();
await pg.query("SET timezone='UTC'");
const journal = JSON.parse(
	readFileSync(path.join(migDir, "meta/_journal.json"), "utf8"),
) as { entries: { tag: string }[] };
for (const entry of journal.entries) {
	const raw = readFileSync(path.join(migDir, `${entry.tag}.sql`), "utf8");
	for (const chunk of raw.split(/-->\s*statement-breakpoint/)) {
		if (chunk.trim()) await pg.exec(chunk.trim());
	}
}
const USER = "11111111-aaaa-4aaa-8aaa-222222222222";
await pg.query(
	"insert into users (id, display_name, currency, timezone, auth_initialized_at) values ($1,'U','TRY','Europe/Istanbul',now())",
	[USER],
);
// biome-ignore lint/suspicious/noExplicitAny: cross-driver drizzle client
const db = drizzle(pg as any) as any;
setDatabaseFactoryOverrideForTest(() => db);

const NOW = new Date("2026-06-15T09:00:00.000Z");
const PAST = new Date("2026-06-10T09:00:00.000Z");
const LATER = new Date(NOW.getTime() + 1);
const clock = (at: Date) => setServerClockForTest(() => at);

let seq = 0;
const key = () => `tmp-${++seq}`;

const ROWS = [
	"credit_card_revisions",
	"credit_card_statement_revisions",
	"credit_card_liability_event_revisions",
	"credit_card_purchase_split_revisions",
	"journal_entries",
];
const counts = async () => {
	const out: number[] = [];
	for (const table of ROWS) {
		const r = await pg.query<{ n: number }>(
			`select count(*)::int n from ${table}`,
		);
		out.push(r.rows[0]?.n ?? -1);
	}
	return out.join();
};

/**
 * The write must be refused one millisecond after "now" and leave nothing,
 * accepted at exactly "now", and still replay when the server clock is earlier
 * than the accepted time.
 */
async function rule<T extends { idempotentReplay: boolean }>(
	name: string,
	write: (occurredAt: Date, idempotencyKey: string) => Promise<T>,
): Promise<T> {
	clock(NOW);
	const before = await counts();
	let code = "accepted";
	try {
		await write(LATER, key());
	} catch (e) {
		code = (e as { code?: string }).code ?? (e as Error).message;
	}
	check(code === "CREDIT_CARD_FUTURE_DATE", `${name}: future refused`, code);
	check((await counts()) === before, `${name}: refusal writes nothing`);
	const accepted = key();
	const result = await write(NOW, accepted);
	check(!result.idempotentReplay, `${name}: "now" accepted`);
	clock(PAST);
	const replay = await write(NOW, accepted);
	check(replay.idempotentReplay, `${name}: replay works under an earlier clock`);
	clock(NOW);
	return result;
}

const asset = await createLedgerAccount({
	db,
	userId: USER,
	code: "BANK",
	name: "Bank",
	accountType: "ASSET",
});
const midas = await createMidasAccount({
	db,
	userId: USER,
	ledgerAccountId: asset.id,
});
const cash = await createLedgerAccount({
	db,
	userId: USER,
	code: "CASH",
	name: "Cash",
	accountType: "ASSET",
});
const person = await createPerson({
	db,
	userId: USER,
	displayName: "Friend",
	relationship: "FRIEND",
	occurredAt: PAST,
	idempotencyKey: key(),
});

const cardFields = {
	db,
	userId: USER,
	displayName: "Test Card",
	issuer: "Bank",
	statementDay: 25,
	dueDay: 5,
	creditLimit: "50000.00",
};
const card = await rule("card create", (occurredAt, idempotencyKey) =>
	createCreditCard({
		...cardFields,
		code: `C${idempotencyKey.replace("-", "_").toUpperCase()}`,
		occurredAt,
		idempotencyKey,
	}),
);
const cardId = card.cardId;
await rule("card update", (occurredAt, idempotencyKey) =>
	updateCreditCard({
		...cardFields,
		cardId,
		expectedRevisionNo: 1,
		creditLimit: "60000.00",
		occurredAt,
		idempotencyKey,
	}),
);

const purchaseFields = {
	db,
	userId: USER,
	cardId,
	purchaseCategory: "MANDATORY_EXPENSE",
	merchant: "Shop",
};
const bought = await rule("purchase create", (occurredAt, idempotencyKey) =>
	recordCreditCardPurchase({
		...purchaseFields,
		amount: "100.00",
		occurredAt,
		idempotencyKey,
	}),
);
await rule("purchase update", (occurredAt, idempotencyKey) =>
	updateCreditCardPurchase({
		db,
		userId: USER,
		eventId: bought.eventId,
		expectedRevisionNo: 1,
		amount: "120.00",
		purchaseCategory: "MANDATORY_EXPENSE",
		occurredAt,
		idempotencyKey,
	}),
);

const participants = [{ personId: person.person.personId, shareAmount: "40.00" }];
const split = await rule("split create", async (occurredAt, idempotencyKey) => {
	const res = await createCreditCardPurchaseSplit({
		db,
		userId: USER,
		purchaseEventId: bought.eventId,
		method: "MANUAL",
		participants,
		occurredAt,
		idempotencyKey,
	});
	return { ...res.split, idempotentReplay: res.idempotentReplay };
});
await rule("split update", async (occurredAt, idempotencyKey) => {
	const res = await updateCreditCardPurchaseSplit({
		db,
		userId: USER,
		splitId: split.splitId,
		expectedRevisionNo: 1,
		method: "MANUAL",
		participants: [{ personId: person.person.personId, shareAmount: "50.00" }],
		occurredAt,
		idempotencyKey,
	});
	return { ...res.split, idempotentReplay: res.idempotentReplay };
});

await rule("shared purchase", async (occurredAt, idempotencyKey) => {
	const res = await recordSharedCreditCardPurchase({
		...purchaseFields,
		amount: "80.00",
		occurredAt,
		purchaseIdempotencyKey: idempotencyKey,
		splitMethod: "MANUAL",
		participants,
		splitIdempotencyKey: `${idempotencyKey}-split`,
	});
	return { idempotentReplay: res.purchase.idempotentReplay };
});

const opening = await rule("opening create", (occurredAt, idempotencyKey) =>
	recordCreditCardOpeningBalance({
		db,
		userId: USER,
		cardId,
		amount: "10.00",
		occurredAt,
		idempotencyKey,
	}),
);
await rule("opening update", (occurredAt, idempotencyKey) =>
	updateCreditCardOpeningBalance({
		db,
		userId: USER,
		eventId: opening.eventId,
		expectedRevisionNo: 1,
		amount: "11.00",
		occurredAt,
		idempotencyKey,
	}),
);

const statement = await rule("statement create", (occurredAt, idempotencyKey) =>
	createCreditCardStatement({
		db,
		userId: USER,
		midasAccountId: midas.id,
		cardId,
		cycleMonth: "2026-05",
		statementAmount: "100.00",
		reservePlacement: "OUTSIDE_MIDAS",
		occurredAt,
		idempotencyKey,
	}),
);
await rule("statement update", (occurredAt, idempotencyKey) =>
	updateCreditCardStatement({
		db,
		userId: USER,
		statementId: statement.statementId,
		expectedRevisionNo: 1,
		statementAmount: "90.00",
		reservePlacement: "OUTSIDE_MIDAS",
		occurredAt,
		idempotencyKey,
	}),
);
await rule("statement payment", (occurredAt, idempotencyKey) =>
	payCreditCardStatement({
		db,
		userId: USER,
		statementId: statement.statementId,
		expectedRevisionNo: 2,
		paymentMethod: "OUTSIDE_MIDAS",
		paymentAssetAccountId: cash.id,
		occurredAt,
		idempotencyKey,
	}),
);
const reopened = await rule("payment reopen", (occurredAt, idempotencyKey) =>
	reopenCreditCardStatementPayment({
		db,
		userId: USER,
		statementId: statement.statementId,
		reasonNote: "wrong account",
		expectedRevisionNo: 3,
		occurredAt,
		idempotencyKey,
	}),
);

await rule("statement reconciliation", (occurredAt, idempotencyKey) =>
	reconcileStatement({
		db,
		userId: USER,
		statementId: statement.statementId,
		statementRevisionId: reopened.revisionId,
		components: [
			{
				componentType: "ADJUSTMENT",
				amount: "90.00",
				ownership: "PERSONAL",
				adjustmentKind: "OTHER",
			},
		],
		occurredAt,
		idempotencyKey,
	}),
);

await rule("purchase and split update", async (occurredAt, idempotencyKey) => {
	const res = await updateCreditCardPurchaseWithSplit({
		db,
		userId: USER,
		purchaseEventId: bought.eventId,
		purchaseExpectedRevisionNo: 2,
		splitExpectedRevisionNo: 2,
		amount: "130.00",
		purchaseCategory: "MANDATORY_EXPENSE",
		occurredAt,
		purchaseIdempotencyKey: idempotencyKey,
		splitMethod: "MANUAL",
		participants: [{ personId: person.person.personId, shareAmount: "50.00" }],
		splitIdempotencyKey: `${idempotencyKey}-split`,
	});
	return { idempotentReplay: res.idempotentReplay };
});

// A date-only import row is stored as 00:00 UTC (03:00 in Istanbul) and is
// judged by the Istanbul calendar day.
clock(new Date("2026-06-15T21:30:00Z")); // 16 June, 00:30 in Istanbul
const dated = async (day: string, occurredAtIsCalendarDate: boolean) => {
	try {
		await db.transaction((tx: never) =>
			recordCreditCardPurchaseInTransaction({
				...purchaseFields,
				tx,
				amount: "1.00",
				occurredAt: new Date(`${day}T00:00:00.000Z`),
				idempotencyKey: key(),
				occurredAtIsCalendarDate,
			}),
		);
		return "accepted";
	} catch (e) {
		return (e as { code?: string }).code ?? (e as Error).message;
	}
};
const today = await dated("2026-06-16", true);
check(today === "accepted", "date-only row dated today is accepted", today);
const tomorrow = await dated("2026-06-17", true);
check(
	tomorrow === "CREDIT_CARD_FUTURE_DATE",
	"date-only row dated tomorrow is refused",
	tomorrow,
);
const instant = await dated("2026-06-16", false);
check(
	instant === "CREDIT_CARD_FUTURE_DATE",
	"the same instant given as a time is refused",
	instant,
);

// A record accepted before this rule is not rewritten; a normal update with a
// valid time corrects it.
clock(new Date("2027-01-01T00:00:00Z"));
const newCard = async (code: string) =>
	(
		await createCreditCard({
			db,
			userId: USER,
			code,
			displayName: code,
			issuer: "Bank",
			statementDay: 1,
			dueDay: 10,
			creditLimit: "9999.00",
			occurredAt: new Date("2026-01-01T09:00:00Z"),
			idempotencyKey: key(),
		})
	).cardId;
const early = await recordCreditCardPurchase({
	...purchaseFields,
	cardId: await newCard("EARLY"),
	amount: "5.00",
	occurredAt: new Date("2026-12-01T09:00:00Z"),
	idempotencyKey: key(),
});
clock(NOW);
const corrected = await updateCreditCardPurchase({
	db,
	userId: USER,
	eventId: early.eventId,
	expectedRevisionNo: 1,
	amount: "5.00",
	purchaseCategory: "MANDATORY_EXPENSE",
	occurredAt: PAST,
	idempotencyKey: key(),
});
check(
	corrected.snapshot.purchaseDate === "2026-06-10",
	"an earlier future-dated record can be corrected",
);

// The opening debt contains every purchase from before its day.
const debtCard = await newCard("DEBT");
const day = (d: string, time = "12:00") => new Date(`${d}T${time}:00+03:00`);
const codeOf = async (work: Promise<unknown>) => {
	try {
		await work;
		return "accepted";
	} catch (e) {
		return (e as { code?: string }).code ?? (e as Error).message;
	}
};
const buy = (on: string) =>
	recordCreditCardPurchase({
		...purchaseFields,
		cardId: debtCard,
		amount: "5.00",
		occurredAt: day(on),
		idempotencyKey: key(),
	});
const open = (on: string) =>
	recordCreditCardOpeningBalance({
		db,
		userId: USER,
		cardId: debtCard,
		amount: "100.00",
		occurredAt: day(on, "00:00"),
		idempotencyKey: key(),
	});
const expect = async (name: string, work: Promise<unknown>, wanted: string) => {
	const code = await codeOf(work);
	check(code === wanted, name, code);
};
const kept = await buy("2026-06-08");
await expect(
	"an opening debt after a purchase would count it twice",
	open("2026-06-09"),
	"CREDIT_CARD_RECORDS_BEFORE_OPENING",
);
const debt = await open("2026-06-08");
check(debt.status === "POSTED", "a purchase of the opening day comes after it");
await expect(
	"a purchase from before the opening day is refused",
	buy("2026-06-07"),
	"CREDIT_CARD_BEFORE_OPENING",
);
const move = (on: string, amount = "5.00") =>
	updateCreditCardPurchase({
		db,
		userId: USER,
		eventId: kept.eventId,
		expectedRevisionNo: 1,
		amount,
		purchaseCategory: "MANDATORY_EXPENSE",
		occurredAt: day(on),
		idempotencyKey: key(),
	});
await expect(
	"a purchase cannot be moved before the opening day",
	move("2026-06-07"),
	"CREDIT_CARD_BEFORE_OPENING",
);
const reopen = (on: string, revisionNo: number) =>
	updateCreditCardOpeningBalance({
		db,
		userId: USER,
		eventId: debt.eventId,
		expectedRevisionNo: revisionNo,
		amount: "110.00",
		occurredAt: day(on, "00:00"),
		idempotencyKey: key(),
	});
await expect(
	"the opening day cannot be moved after a purchase",
	reopen("2026-06-09", 1),
	"CREDIT_CARD_RECORDS_BEFORE_OPENING",
);
await expect("it can be moved to an earlier day", reopen("2026-06-05", 1), "accepted");
await expect("then the earlier purchase is accepted", buy("2026-06-07"), "accepted");
await voidCreditCardOpeningBalance({
	db,
	userId: USER,
	eventId: debt.eventId,
	expectedRevisionNo: 2,
	occurredAt: NOW,
	idempotencyKey: key(),
});
await expect("a cancelled opening debt stops nothing", buy("2026-06-01"), "accepted");

setServerClockForTest(null);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
