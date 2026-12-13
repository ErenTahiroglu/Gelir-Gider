import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { createBasicLivingTarget } from "../src/budget/basic-living-config-v2.ts";
import { resolveBudgetV2LiveSnapshot } from "../src/budget/live-resolver-v2.ts";
import { payCreditCardStatement } from "../src/credit-cards/payments.ts";
import {
	recordCreditCardPurchase,
	recordSharedCreditCardPurchase,
	voidCreditCardPurchase,
} from "../src/credit-cards/purchases.ts";
import {
	createCreditCard,
	createCreditCardStatement,
	voidCreditCardStatement,
} from "../src/credit-cards/service.ts";
import {
	getCreditCardPurchaseSplit,
	updateCreditCardPurchaseSplit,
} from "../src/credit-cards/splits.ts";
import {
	getStatementReconciliation,
	getStatementReconciliationDraft,
	reconcileStatement,
} from "../src/credit-cards/statement-reconciliation.ts";
import type { Database } from "../src/db/client.ts";
import { createLedgerAccount } from "../src/ledger/accounts.ts";
import {
	createMidasAccount,
	ensureCoreEmergencyFundBucket,
} from "../src/midas/service.ts";
import { createPerson } from "../src/people/people.ts";

/**
 * S1c: the read that the reconciliation screen needs, on a disposable in-memory
 * PGlite at head schema.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-statement-reconciliation-draft-verify.ts
 *
 * Proves: the ids it returns are the ids `reconcileStatement` accepts, it is
 * user- and card-scoped, it omits voided purchases, and reconciling writes no
 * journal, liability event or checkpoint request row.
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
const OTHER = "22222222-bbbb-4bbb-8bbb-222222222222";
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
for (const id of [USER, OTHER]) {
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
const card = async (code: string) =>
	(
		await createCreditCard({
			db,
			userId: USER,
			code,
			displayName: "Test Card",
			issuer: "Test Bank",
			statementDay: 25,
			dueDay: 5,
			creditLimit: "50000.00",
			occurredAt: at("2026-08-01T09:00:00Z"),
			idempotencyKey: `card-${code}`,
		})
	).cardId;
const cardId = await card("CARDA");
const otherCardId = await card("CARDB");
const personId = (
	await createPerson({
		db,
		userId: USER,
		displayName: "Test Person",
		relationship: "FRIEND",
		occurredAt: at("2026-08-01T09:00:00Z"),
		idempotencyKey: "person",
	})
).person.personId;
const buy = async (amount: string, merchant: string, day: string) =>
	(
		await recordCreditCardPurchase({
			db,
			userId: USER,
			cardId,
			amount,
			purchaseCategory: "DISCRETIONARY_SPEND",
			merchant,
			occurredAt: at(`2026-09-${day}T09:00:00Z`),
			idempotencyKey: merchant,
		})
	).eventId;
const plainId = await buy("1000.00", "Plain Shop", "02");
await recordCreditCardPurchase({
	db,
	userId: USER,
	cardId: otherCardId,
	amount: "77.00",
	purchaseCategory: "DISCRETIONARY_SPEND",
	merchant: "Other Card Shop",
	occurredAt: at("2026-09-02T09:00:00Z"),
	idempotencyKey: "other-card-buy",
});
const voidedId = await buy("50.00", "Voided Shop", "04");
await voidCreditCardPurchase({
	db,
	userId: USER,
	eventId: voidedId,
	expectedRevisionNo: 1,
	occurredAt: at("2026-09-05T09:00:00Z"),
	idempotencyKey: "void",
});
const feeId = await buy("25.00", "Card Fee", "01");
const sharedId = (
	await recordSharedCreditCardPurchase({
		db,
		userId: USER,
		cardId,
		amount: "300.00",
		purchaseCategory: "DISCRETIONARY_SPEND",
		merchant: "Shared Shop",
		occurredAt: at("2026-09-03T09:00:00Z"),
		purchaseIdempotencyKey: "shared",
		splitMethod: "MANUAL",
		participants: [{ personId, shareAmount: "100.00" }],
		splitIdempotencyKey: "split",
	})
).purchase.eventId;
const { statementId } = await createCreditCardStatement({
	db,
	userId: USER,
	midasAccountId: midas.id,
	cardId,
	cycleMonth: "2026-09",
	statementAmount: "1325.00",
	reservePlacement: "OUTSIDE_MIDAS",
	occurredAt: at("2026-09-25T09:00:00Z"),
	idempotencyKey: "stmt",
});

await createBasicLivingTarget({
	db,
	userId: USER,
	effectivePeriodMonth: "2026-10-01",
	monthlyTargetAmount: "1000.00",
	currency: "TRY",
	sourceKind: "USER_APPROVED",
	idempotencyKey: "basic-living",
	occurredAt: at("2026-09-01T09:00:00Z"),
});
await ensureCoreEmergencyFundBucket({
	db,
	userId: USER,
	midasAccountId: midas.id,
});
const resolverError = async () => {
	try {
		await resolveBudgetV2LiveSnapshot({
			db,
			userId: USER,
			periodMonth: "2026-10-01",
			asOf: at("2026-10-02T09:00:00Z"),
		});
		return "resolved";
	} catch (e) {
		return (e as Error).message;
	}
};
eq(
	(await resolverError()).includes("is not reconciled (status=NONE)"),
	true,
	"resolver: the unreconciled statement is the failure before reconciling",
);

const rowCounts = async () =>
	(
		await pg.query(`select
			(select count(*) from canonical_transactions)::int as journal,
			(select count(*) from credit_card_liability_events)::int as liability,
			(select count(*) from credit_card_statement_revisions)::int as statements,
			(select count(*) from budget_v2_checkpoint_requests)::int as requests`)
	).rows[0];
const before = await rowCounts();

const draft = await getStatementReconciliationDraft({
	db,
	userId: USER,
	cardId,
	statementId,
});
eq(draft.statementAmount, "1325.00", "draft: statement amount");
eq(
	draft.purchases.map((p) => p.eventId),
	[sharedId, plainId, feeId],
	"draft: posted purchases of this card, newest first, voided one omitted",
);
const shared = draft.purchases.find((p) => p.eventId === sharedId);
eq(
	draft.purchases.find((p) => p.eventId === plainId)?.split,
	null,
	"draft: an unsplit purchase has no split evidence",
);
eq(shared?.split?.userShareAmount, "200.00", "draft: user share");
eq(
	shared?.split?.participants,
	[
		{
			personId,
			displayName: "Test Person",
			shareAmount: "100.00",
			// nothing is used on another statement yet
			remainingAmount: "100.00",
		},
	],
	"draft: participants",
);
eq(draft.nextCursor, null, "draft: one page holds the whole list");
eq(
	await rejects(() =>
		getStatementReconciliationDraft({
			db,
			userId: OTHER,
			cardId,
			statementId,
		}),
	),
	"CREDIT_CARD_STATEMENT_NOT_FOUND",
	"draft: another user sees nothing",
);
eq(
	await rejects(() =>
		getStatementReconciliationDraft({
			db,
			userId: USER,
			cardId: otherCardId,
			statementId,
		}),
	),
	"CREDIT_CARD_STATEMENT_NOT_FOUND",
	"draft: a statement is not readable under another card",
);

const split = shared?.split;
await reconcileStatement({
	db,
	userId: USER,
	statementId,
	statementRevisionId: draft.statementRevisionId,
	idempotencyKey: "recon",
	occurredAt: at("2026-09-26T09:00:00Z"),
	components: [
		{
			componentType: "PURCHASE",
			amount: "1000.00",
			ownership: "PERSONAL",
			purchaseEventId: plainId,
		},
		{
			componentType: "PURCHASE",
			amount: "200.00",
			ownership: "PERSONAL",
			purchaseEventId: sharedId,
			purchaseSplitRevisionId: split?.splitRevisionId,
		},
		{
			componentType: "PURCHASE",
			amount: "100.00",
			ownership: "EXTERNAL_PERSON",
			personId,
			purchaseEventId: sharedId,
			purchaseSplitRevisionId: split?.splitRevisionId,
		},
		{
			componentType: "ADJUSTMENT",
			amount: "25.00",
			ownership: "PERSONAL",
			adjustmentKind: "FEE",
		},
	],
});
const view = await getStatementReconciliation({
	db,
	userId: USER,
	statementId,
});
eq(view.status, "RECONCILED", "reconcile: draft ids are accepted");
eq(String(view.personalCents), "122500", "reconcile: personal share");
eq(
	await rowCounts(),
	before,
	"reconcile: no journal, liability, statement revision or checkpoint request",
);

eq(await resolverError(), "resolved", "resolver: reconciling clears the error");

// The same purchase may legitimately appear again (instalments), so the draft
// reports earlier use instead of refusing it.
const usedIn = (d: typeof draft, id: string) =>
	d.purchases.find((p) => p.eventId === id)?.usedInStatements;
eq(
	usedIn(
		await getStatementReconciliationDraft({
			db,
			userId: USER,
			cardId,
			statementId,
		}),
		plainId,
	),
	[],
	"draft: a statement's own reconciliation is not 'another statement'",
);
const next = await createCreditCardStatement({
	db,
	userId: USER,
	midasAccountId: midas.id,
	cardId,
	cycleMonth: "2026-10",
	statementAmount: "10.00",
	reservePlacement: "OUTSIDE_MIDAS",
	occurredAt: at("2026-10-25T09:00:00Z"),
	idempotencyKey: "stmt-next",
});
const nextDraft = await getStatementReconciliationDraft({
	db,
	userId: USER,
	cardId,
	statementId: next.statementId,
});
eq(
	[usedIn(nextDraft, plainId), usedIn(nextDraft, feeId)],
	[["2026-09"], []],
	"draft: reports the other statement that already uses a purchase",
);

// Latest split revision and latest reconciliation revision win.
await updateCreditCardPurchaseSplit({
	db,
	userId: USER,
	splitId: (
		await getCreditCardPurchaseSplit({
			db,
			userId: USER,
			purchaseEventId: sharedId,
		})
	)?.splitId as string,
	expectedRevisionNo: 1,
	method: "MANUAL",
	participants: [{ personId, shareAmount: "120.00" }],
	occurredAt: at("2026-10-26T09:00:00Z"),
	idempotencyKey: "split-2",
});
const afterRevise = await getStatementReconciliationDraft({
	db,
	userId: USER,
	cardId,
	statementId: next.statementId,
});
const revisedSplit = afterRevise.purchases.find(
	(p) => p.eventId === sharedId,
)?.split;
eq(
	[
		revisedSplit?.splitRevisionId !== split?.splitRevisionId,
		revisedSplit?.userShareAmount,
		revisedSplit?.participants.map((p) => p.shareAmount),
	],
	[true, "180.00", ["120.00"]],
	"draft: returns the latest split revision",
);
await reconcileStatement({
	db,
	userId: USER,
	statementId,
	statementRevisionId: draft.statementRevisionId,
	expectedRevisionNo: 1,
	idempotencyKey: "recon-supersede",
	occurredAt: at("2026-10-27T09:00:00Z"),
	components: [
		{
			componentType: "ADJUSTMENT",
			amount: "1325.00",
			ownership: "PERSONAL",
			adjustmentKind: "OTHER",
		},
	],
});
const usedByNext = async () =>
	usedIn(
		await getStatementReconciliationDraft({
			db,
			userId: USER,
			cardId,
			statementId: next.statementId,
		}),
		plainId,
	);
eq(
	await usedByNext(),
	[],
	"draft: a superseded reconciliation no longer counts as use",
);
await reconcileStatement({
	db,
	userId: USER,
	statementId,
	statementRevisionId: draft.statementRevisionId,
	expectedRevisionNo: 2,
	idempotencyKey: "recon-restore",
	occurredAt: at("2026-10-28T09:00:00Z"),
	components: [
		{
			componentType: "PURCHASE",
			amount: "1000.00",
			ownership: "PERSONAL",
			purchaseEventId: plainId,
		},
		{
			componentType: "ADJUSTMENT",
			amount: "325.00",
			ownership: "PERSONAL",
			adjustmentKind: "OTHER",
		},
	],
});
eq(await usedByNext(), ["2026-09"], "draft: the latest reconciliation counts");
await voidCreditCardStatement({
	db,
	userId: USER,
	statementId,
	expectedRevisionNo: 1,
	occurredAt: at("2026-10-29T09:00:00Z"),
	idempotencyKey: "void-stmt",
});
eq(await usedByNext(), [], "draft: a void statement does not count as use");

const reopenedForPay = await createCreditCardStatement({
	db,
	userId: USER,
	midasAccountId: midas.id,
	cardId,
	cycleMonth: "2026-11",
	statementAmount: "5.00",
	reservePlacement: "OUTSIDE_MIDAS",
	occurredAt: at("2026-11-25T09:00:00Z"),
	idempotencyKey: "stmt-pay",
});

const bank = await createLedgerAccount({
	db,
	userId: USER,
	code: "BANK",
	name: "Bank",
	accountType: "ASSET",
});
const requests = async () => (await rowCounts()) as { requests: number };
const requestsBefore = (await requests()).requests;
const paid = await payCreditCardStatement({
	db,
	userId: USER,
	statementId: reopenedForPay.statementId,
	expectedRevisionNo: 1,
	paymentMethod: "OUTSIDE_MIDAS",
	paymentAssetAccountId: bank.id,
	occurredAt: at("2026-11-26T09:00:00Z"),
	idempotencyKey: "pay",
});
eq(paid.status, "PAID", "pay: the reconciled statement is paid");
eq(
	(await requests()).requests,
	requestsBefore,
	"pay: no trigger card, so no checkpoint request row",
);

// More purchases than one page: every one is reachable exactly once.
const manyCard = await card("CARDC");
for (let i = 0; i < 203; i++) {
	await recordCreditCardPurchase({
		db,
		userId: USER,
		cardId: manyCard,
		amount: "1.00",
		purchaseCategory: "DISCRETIONARY_SPEND",
		merchant: `bulk-${i}`,
		// Several share a date and a time, so the cursor must break ties.
		occurredAt: at(`2026-09-0${1 + (i % 3)}T09:00:00Z`),
		idempotencyKey: `bulk-${i}`,
	});
}
const many = await createCreditCardStatement({
	db,
	userId: USER,
	midasAccountId: midas.id,
	cardId: manyCard,
	cycleMonth: "2026-09",
	statementAmount: "1.00",
	reservePlacement: "OUTSIDE_MIDAS",
	occurredAt: at("2026-09-25T09:00:00Z"),
	idempotencyKey: "stmt-many",
});
const sizes: number[] = [];
const seen = new Set<string>();
let after: Parameters<typeof getStatementReconciliationDraft>[0]["after"];
do {
	const page = await getStatementReconciliationDraft({
		db,
		userId: USER,
		cardId: manyCard,
		statementId: many.statementId,
		after,
	});
	sizes.push(page.purchases.length);
	for (const p of page.purchases) seen.add(p.eventId);
	after = page.nextCursor ?? undefined;
} while (after && sizes.length < 10);
eq(sizes, [100, 100, 3], "draft: pages are bounded");
eq(seen.size, 203, "draft: no purchase is skipped or repeated across pages");

await pg.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
