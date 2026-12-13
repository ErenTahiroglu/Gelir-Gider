import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import {
	recordCreditCardPurchase,
	recordSharedCreditCardPurchase,
	updateCreditCardPurchase,
} from "../src/credit-cards/purchases.ts";
import {
	createCreditCard,
	createCreditCardStatement,
	voidCreditCardStatement,
} from "../src/credit-cards/service.ts";
import {
	createCreditCardPurchaseSplit,
	updateCreditCardPurchaseSplit,
} from "../src/credit-cards/splits.ts";
import {
	getStatementReconciliation,
	getStatementReconciliationAsOf,
	getStatementReconciliationDraft,
	type ReconciliationComponentInput,
	reconcileStatement,
	voidStatementReconciliation,
} from "../src/credit-cards/statement-reconciliation.ts";
import type { Database } from "../src/db/client.ts";
import { createLedgerAccount } from "../src/ledger/accounts.ts";
import {
	createMidasAccount,
} from "../src/midas/service.ts";
import { createPerson } from "../src/people/people.ts";
import { setServerClockForTest } from "../src/credit-cards/clock.ts";

// The synthetic history below ends here; card writes may not be later.
setServerClockForTest(() => new Date("2028-03-01T00:00:00Z"));

/**
 * One purchase must not be decomposed into statements for more than it cost,
 * on a disposable in-memory PGlite at head schema.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-statement-reconciliation-allocation-verify.ts
 *
 * The limit is the purchase's effective amount (accepted plan note F10), and for
 * a split purchase each owner's share. Partial lines in several statements stay
 * valid, so manually verified instalment rows are not refused.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migDir = path.join(root, "migrations");

let pass = 0;
let fail = 0;
const eq = (a: unknown, b: unknown, name: string) => {
	if (JSON.stringify(a) === JSON.stringify(b)) {
		pass++;
		console.log(`  ✓ ${name}`);
	} else {
		fail++;
		console.log(
			`  ✗ ${name} got ${JSON.stringify(a)} expected ${JSON.stringify(b)}`,
		);
	}
};
const rejects = async (run: () => Promise<unknown>) => {
	try {
		await run();
		return "OK";
	} catch (e) {
		return (e as { code?: string }).code ?? (e as Error).message;
	}
};

const USER = "11111111-aaaa-4aaa-8aaa-111111111111";
const at = (iso: string) => new Date(iso);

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
await pg.query(
	"ALTER TABLE users DROP CONSTRAINT IF EXISTS users_singleton_key_check",
);
await pg.query(
	"ALTER TABLE users DROP CONSTRAINT IF EXISTS users_singleton_key_unique",
);
for (const id of [USER]) {
	await pg.query(
		"insert into users (id, display_name, currency, timezone, auth_initialized_at) values ($1, 'U', 'TRY', 'Europe/Istanbul', now())",
		[id],
	);
}
const db = drizzle(pg) as unknown as Database;

const ledger = await createLedgerAccount({
	db,
	userId: USER,
	code: "MIDAS_CASH",
	name: "Midas",
	accountType: "ASSET",
});
const midas = await createMidasAccount({
	db,
	userId: USER,
	ledgerAccountId: ledger.id,
});
const { cardId } = await createCreditCard({
	db,
	userId: USER,
	code: "CARDA",
	displayName: "Test Card",
	issuer: "Test Bank",
	statementDay: 25,
	dueDay: 5,
	creditLimit: "50000.00",
	occurredAt: at("2026-08-01T09:00:00Z"),
	idempotencyKey: "card",
});
const { personId } = (
	await createPerson({
		db,
		userId: USER,
		displayName: "Test Person",
		relationship: "FRIEND",
		occurredAt: at("2026-08-01T09:00:00Z"),
		idempotencyKey: "person",
	})
).person;

const purchase = async (amount: string, key: string) =>
	(
		await recordCreditCardPurchase({
			db,
			userId: USER,
			cardId,
			amount,
			purchaseCategory: "DISCRETIONARY_SPEND",
			merchant: key,
			occurredAt: at("2026-09-02T09:00:00Z"),
			idempotencyKey: key,
		})
	).eventId;

let month = 0;
const statement = async (amount: string) => {
	month++;
	const cycleMonth = `${2027 + Math.floor((month - 1) / 12)}-${String(((month - 1) % 12) + 1).padStart(2, "0")}`;
	const { statementId, revisionId } = await createCreditCardStatement({
		db,
		userId: USER,
		midasAccountId: midas.id,
		cardId,
		cycleMonth,
		statementAmount: amount,
		reservePlacement: "OUTSIDE_MIDAS",
		// Fixed, so as-of reads in 2028 see every statement.
		occurredAt: at("2026-09-25T09:00:00Z"),
		idempotencyKey: `stmt-${month}`,
	});
	return { statementId, statementRevisionId: revisionId };
};
type Statement = Awaited<ReturnType<typeof statement>>;
let keys = 0;
const reconcile = (
	s: Statement,
	components: ReconciliationComponentInput[],
	expectedRevisionNo?: number,
) =>
	reconcileStatement({
		db,
		userId: USER,
		...s,
		components,
		expectedRevisionNo,
		idempotencyKey: `recon-${++keys}`,
		occurredAt: at("2028-01-01T09:00:00Z"),
	});
const own = (purchaseEventId: string, amount: string) =>
	({
		componentType: "PURCHASE",
		amount,
		ownership: "PERSONAL",
		purchaseEventId,
	}) as const;
const OVER = "CREDIT_CARD_STATEMENT_RECONCILIATION_OVERALLOCATED";

// A single-payment purchase claimed in full twice.
const single = await purchase("1000.00", "single");
const first = await statement("1000.00");
const second = await statement("1000.00");
await reconcile(first, [own(single, "1000.00")]);
eq(
	await rejects(() => reconcile(second, [own(single, "1000.00")])),
	OVER,
	"a purchase cannot be claimed in full by two statements",
);
eq(
	(
		await getStatementReconciliation({
			db,
			userId: USER,
			statementId: second.statementId,
		})
	).status,
	"NONE",
	"a refused reconciliation leaves nothing behind",
);

// Partial lines, as manually verified instalment rows would be.
const parts = await purchase("900.00", "parts");
const p1 = await statement("300.00");
const p2 = await statement("300.00");
const p3 = await statement("300.00");
const p4 = await statement("0.01");
await reconcile(p1, [own(parts, "300.00")]);
await reconcile(p2, [own(parts, "300.00")]);
await reconcile(p3, [own(parts, "300.00")]);
eq(
	await rejects(() => reconcile(p4, [own(parts, "0.01")])),
	OVER,
	"partial lines stop at the purchase amount, to the kurus",
);
eq(
	await rejects(() => reconcile(p1, [own(parts, "300.00")], 1)),
	"OK",
	"superseding a statement does not count its own earlier revision",
);

// Two rows of one statement.
const twice = await purchase("50.00", "twice");
const both = await statement("100.00");
eq(
	await rejects(() =>
		reconcile(both, [own(twice, "50.00"), own(twice, "50.00")]),
	),
	OVER,
	"two rows of one statement are added together",
);

// Release: a void reconciliation or a void statement frees the amount.
await voidStatementReconciliation({
	db,
	userId: USER,
	statementId: first.statementId,
	expectedRevisionNo: 1,
	idempotencyKey: "void-recon",
});
eq(
	await rejects(() => reconcile(second, [own(single, "1000.00")])),
	"OK",
	"a void reconciliation frees its amount",
);
await voidCreditCardStatement({
	db,
	userId: USER,
	statementId: second.statementId,
	expectedRevisionNo: 1,
	occurredAt: at("2028-01-02T09:00:00Z"),
	idempotencyKey: "void-stmt",
});
const third = await statement("1000.00");
eq(
	await rejects(() => reconcile(third, [own(single, "1000.00")])),
	"OK",
	"a void statement frees its amount",
);

// Split purchase: 300 total, 200 own, 100 for the person.
const shared = await recordSharedCreditCardPurchase({
	db,
	userId: USER,
	cardId,
	amount: "300.00",
	purchaseCategory: "DISCRETIONARY_SPEND",
	merchant: "Shared",
	occurredAt: at("2026-09-03T09:00:00Z"),
	purchaseIdempotencyKey: "shared",
	splitMethod: "MANUAL",
	participants: [{ personId, shareAmount: "100.00" }],
	splitIdempotencyKey: "split",
});
const sharedId = shared.purchase.eventId;
const evidence = await getStatementReconciliationDraft({
	db,
	userId: USER,
	cardId,
	statementId: third.statementId,
});
const split = {
	purchaseEventId: sharedId,
	purchaseSplitRevisionId: evidence.purchases.find((p) => p.eventId === sharedId)
		?.split?.splitRevisionId,
};
const mine = (amount: string) =>
	({ componentType: "PURCHASE", amount, ownership: "PERSONAL", ...split }) as const;
const theirs = (amount: string) =>
	({
		componentType: "PURCHASE",
		amount,
		ownership: "EXTERNAL_PERSON",
		personId,
		...split,
	}) as const;
const sh1 = await statement("200.00");
const sh2 = await statement("50.00");
await reconcile(sh1, [mine("150.00"), theirs("50.00")]);
eq(
	await rejects(() => reconcile(sh2, [mine("50.00")])),
	"OK",
	"own share may be completed by a later statement",
);
const sh3 = await statement("50.00");
eq(
	await rejects(() => reconcile(sh3, [mine("50.00")])),
	OVER,
	"own share cannot be exceeded while the person's share is still open",
);
eq(
	await rejects(() => reconcile(sh3, [theirs("50.00")])),
	"OK",
	"the person's share is still available",
);

// A purchase edited to less than a stored line: the line no longer holds.
const edited = await purchase("100.00", "edited");
const ed = await statement("100.00");
await reconcile(ed, [own(edited, "100.00")]);
await updateCreditCardPurchase({
	db,
	userId: USER,
	eventId: edited,
	expectedRevisionNo: 1,
	amount: "50.00",
	purchaseCategory: "DISCRETIONARY_SPEND",
	occurredAt: at("2028-02-01T09:00:00Z"),
	idempotencyKey: "edit-down",
});
const read = { db, userId: USER, statementId: ed.statementId };
eq(
	(await getStatementReconciliation(read)).status,
	"STALE",
	"a line larger than its edited purchase makes the record stale",
);
eq(
	[
		(
			await getStatementReconciliationAsOf({
				...read,
				asOf: at("2028-01-15T09:00:00Z"),
			})
		).status,
		(
			await getStatementReconciliationAsOf({
				...read,
				asOf: at("2028-02-02T09:00:00Z"),
			})
		).status,
	],
	["RECONCILED", "STALE"],
	"history before the edit is unchanged",
);

// The person's share is limited on its own.
const gift = await recordSharedCreditCardPurchase({
	db,
	userId: USER,
	cardId,
	amount: "100.00",
	purchaseCategory: "DISCRETIONARY_SPEND",
	merchant: "Gift",
	occurredAt: at("2026-09-03T09:00:00Z"),
	purchaseIdempotencyKey: "gift",
	splitMethod: "MANUAL",
	participants: [{ personId, shareAmount: "40.00" }],
	splitIdempotencyKey: "gift-split",
});
const g1 = await statement("40.00");
const giftSplit = (
	await getStatementReconciliationDraft({
		db,
		userId: USER,
		cardId,
		statementId: g1.statementId,
	})
).purchases.find((p) => p.eventId === gift.purchase.eventId)?.split;
const giftTheirs = (amount: string) =>
	({
		componentType: "PURCHASE",
		amount,
		ownership: "EXTERNAL_PERSON",
		personId,
		purchaseEventId: gift.purchase.eventId,
		purchaseSplitRevisionId: giftSplit?.splitRevisionId,
	}) as const;
await reconcile(g1, [giftTheirs("40.00")]);
const g2 = await statement("10.00");
eq(
	await rejects(() => reconcile(g2, [giftTheirs("10.00")])),
	OVER,
	"a person's share cannot be exceeded while the purchase still has room",
);

// A split attached after two statements hold the purchase can still be applied.
const late = await purchase("300.00", "late-split");
const l1 = await statement("150.00");
const l2 = await statement("150.00");
await reconcile(l1, [own(late, "150.00")]);
await reconcile(l2, [own(late, "150.00")]);
await createCreditCardPurchaseSplit({
	db,
	userId: USER,
	purchaseEventId: late,
	method: "MANUAL",
	participants: [{ personId, shareAmount: "100.00" }],
	occurredAt: at("2028-01-05T09:00:00Z"),
	idempotencyKey: "late",
});
const lateSplit = (
	await getStatementReconciliationDraft({
		db,
		userId: USER,
		cardId,
		statementId: l1.statementId,
	})
).purchases.find((p) => p.eventId === late)?.split?.splitRevisionId;
const halves: ReconciliationComponentInput[] = [
	{
		componentType: "PURCHASE",
		amount: "100.00",
		ownership: "PERSONAL",
		purchaseEventId: late,
		purchaseSplitRevisionId: lateSplit,
	},
	{
		componentType: "PURCHASE",
		amount: "50.00",
		ownership: "EXTERNAL_PERSON",
		personId,
		purchaseEventId: late,
		purchaseSplitRevisionId: lateSplit,
	},
];
eq(
	[
		await rejects(() => reconcile(l1, halves, 1)),
		await rejects(() => reconcile(l2, halves, 1)),
	],
	["OK", "OK"],
	"stale lines do not count against the new owners' shares",
);

// Two statements that only together exceed an edited purchase.
const sum = await purchase("100.00", "sum");
const s1 = await statement("60.00");
const s2 = await statement("40.00");
await reconcile(s1, [own(sum, "60.00")]);
await reconcile(s2, [own(sum, "40.00")]);
await updateCreditCardPurchase({
	db,
	userId: USER,
	eventId: sum,
	expectedRevisionNo: 1,
	amount: "70.00",
	purchaseCategory: "DISCRETIONARY_SPEND",
	occurredAt: at("2028-02-01T09:00:00Z"),
	idempotencyKey: "edit-sum",
});
const statusOf = async (s: Statement, asOf?: string) => {
	const read = { db, userId: USER, statementId: s.statementId };
	return (
		asOf
			? await getStatementReconciliationAsOf({ ...read, asOf: at(asOf) })
			: await getStatementReconciliation(read)
	).status;
};
eq(
	[await statusOf(s1), await statusOf(s2)],
	["STALE", "STALE"],
	"statements that together exceed the purchase are both stale",
);
eq(
	[
		await statusOf(s1, "2028-01-15T09:00:00Z"),
		await statusOf(s1, "2028-02-02T09:00:00Z"),
	],
	["RECONCILED", "STALE"],
	"and history before that edit is unchanged",
);
await reconcileStatement({
	db,
	userId: USER,
	...s1,
	components: [
		own(sum, "30.00"),
		{
			componentType: "ADJUSTMENT",
			amount: "30.00",
			ownership: "PERSONAL",
			adjustmentKind: "OTHER",
		},
	],
	expectedRevisionNo: 1,
	idempotencyKey: "repair",
	occurredAt: at("2028-02-03T09:00:00Z"),
});
eq(
	[await statusOf(s1), await statusOf(s2)],
	["RECONCILED", "RECONCILED"],
	"correcting one statement repairs both",
);
eq(
	await statusOf(s2, "2028-02-02T09:00:00Z"),
	"STALE",
	"as of a time before the correction, the other statement is still over-claimed",
);

// What the draft says is still free to allocate on a statement.
const free = async (s: Statement, eventId: string) => {
	const d = await getStatementReconciliationDraft({
		db,
		userId: USER,
		cardId,
		statementId: s.statementId,
	});
	const p = d.purchases.find((x) => x.eventId === eventId);
	return [
		p?.remainingAmount,
		p?.split?.userRemainingAmount ?? null,
		p?.split?.participants[0]?.remainingAmount ?? null,
	];
};

const rows = await purchase("900.00", "rows");
const r1 = await statement("300.00");
const r2 = await statement("600.00");
await reconcile(r1, [own(rows, "300.00")]);
eq(
	[await free(r2, rows), await free(r1, rows)],
	[
		["600.00", null, null],
		["900.00", null, null],
	],
	"the remainder leaves out other statements' rows, not this one's",
);
await reconcile(r1, [own(rows, "100.00"), {
	componentType: "ADJUSTMENT",
	amount: "200.00",
	ownership: "PERSONAL",
	adjustmentKind: "OTHER",
}], 1);
eq(
	await free(r2, rows),
	["800.00", null, null],
	"a superseded revision no longer counts",
);

const share = await recordSharedCreditCardPurchase({
	db,
	userId: USER,
	cardId,
	amount: "300.00",
	purchaseCategory: "DISCRETIONARY_SPEND",
	merchant: "Shared rest",
	occurredAt: at("2026-09-03T09:00:00Z"),
	purchaseIdempotencyKey: "share-rest",
	splitMethod: "MANUAL",
	participants: [{ personId, shareAmount: "100.00" }],
	splitIdempotencyKey: "share-rest-split",
});
const h1 = await statement("130.00");
const h2 = await statement("170.00");
const shareSplit = (
	await getStatementReconciliationDraft({
		db,
		userId: USER,
		cardId,
		statementId: h1.statementId,
	})
).purchases.find((p) => p.eventId === share.purchase.eventId)?.split
	?.splitRevisionId;
await reconcile(h1, [
	{
		componentType: "PURCHASE",
		amount: "50.00",
		ownership: "PERSONAL",
		purchaseEventId: share.purchase.eventId,
		purchaseSplitRevisionId: shareSplit,
	},
	{
		componentType: "PURCHASE",
		amount: "80.00",
		ownership: "EXTERNAL_PERSON",
		personId,
		purchaseEventId: share.purchase.eventId,
		purchaseSplitRevisionId: shareSplit,
	},
]);
eq(
	await free(h2, share.purchase.eventId),
	["170.00", "150.00", "20.00"],
	"each owner's remainder is that owner's share less what is used",
);

// A revised split: lines on the old revision use the purchase, not a new share.
await updateCreditCardPurchaseSplit({
	db,
	userId: USER,
	splitId: share.split.splitId,
	expectedRevisionNo: 1,
	method: "MANUAL",
	participants: [{ personId, shareAmount: "120.00" }],
	occurredAt: at("2028-01-02T09:00:00Z"),
	idempotencyKey: "share-rest-revise",
});
eq(
	await free(h2, share.purchase.eventId),
	["170.00", "170.00", "120.00"],
	"lines of an older split revision count against the purchase only",
);

const cut = await purchase("100.00", "cut");
const c1 = await statement("60.00");
const c2 = await statement("10.00");
await reconcile(c1, [own(cut, "60.00")]);
await updateCreditCardPurchase({
	db,
	userId: USER,
	eventId: cut,
	expectedRevisionNo: 1,
	amount: "50.00",
	purchaseCategory: "DISCRETIONARY_SPEND",
	occurredAt: at("2028-02-01T09:00:00Z"),
	idempotencyKey: "edit-cut",
});
eq(
	await free(c2, cut),
	["0.00", null, null],
	"an edited-down purchase has nothing free, never a negative amount",
);

const before = await purchase("300.00", "off-split");
const o1 = await statement("150.00");
const o2 = await statement("150.00");
await reconcile(o1, [own(before, "150.00")]);
await createCreditCardPurchaseSplit({
	db,
	userId: USER,
	purchaseEventId: before,
	method: "MANUAL",
	participants: [{ personId, shareAmount: "100.00" }],
	occurredAt: at("2028-01-05T09:00:00Z"),
	idempotencyKey: "off-split",
});
eq(
	await free(o2, before),
	["150.00", "150.00", "100.00"],
	"rows from before a split use the purchase but no owner's share",
);

await pg.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
