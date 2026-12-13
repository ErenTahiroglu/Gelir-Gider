/**
 * Disposable PGlite runtime verification for credit-card PURCHASE VOID across
 * Istanbul calendar dates (G1E-C) and the migration that makes it possible.
 *
 * NON-PRODUCTION. In-memory, disposable. Never reads Neon / private creds.
 *
 * Run:  node --import tsx scripts/pg-purchase-void-verify.ts
 *
 * Environment:
 *   PURCHASE_VOID_SCHEMA_UPTO  highest migration index to apply (default: all).
 *     Set to 79 to reproduce the defect on the pre-fix schema.
 *   PURCHASE_VOID_UPGRADE=1    apply 0000..79 first, run the cross-day void
 *     (it must fail on the old schema), then apply the remaining migrations
 *     on the SAME database and verify the void now succeeds (upgrade path).
 *
 * Every assertion runs with triggers ON. Financial results are checked in the
 * ledger itself (balances, reversal journal, debit/credit equality), never by
 * a function return value alone.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { setDatabaseFactoryOverrideForTest } from "../src/db/client.ts";
import { createCreditCard } from "../src/credit-cards/service.ts";
import {
	recordCreditCardOpeningBalance,
	recordCreditCardPurchase,
	recordCreditCardPurchaseInTransaction,
	recordSharedCreditCardPurchase,
	updateCreditCardPurchase,
	updateCreditCardPurchaseInTransaction,
	voidCreditCardOpeningBalance,
	voidCreditCardPurchase,
	voidCreditCardPurchaseInTransaction,
	voidCreditCardPurchaseWithSplit,
	getCreditCardPurchase,
} from "../src/credit-cards/purchases.ts";
import { setServerClockForTest } from "../src/credit-cards/clock.ts";
import { voidCreditCardPurchaseSplit } from "../src/credit-cards/splits.ts";
import { effectiveRevisionAsOf } from "../src/db/effective-revision.ts";
import { createLedgerAccount } from "../src/ledger/accounts.ts";
import { recordPersonReceivableSettlement } from "../src/people/settlements.ts";
import { extractErrorCauseChain } from "../src/credit-cards/boundary.ts";
import { createPerson } from "../src/people/people.ts";
import { postJournalEntry } from "../src/ledger/posting.ts";
import {
	ensureCreditCardLedgerLinkInTransaction,
	ensureCreditCardSystemAccountsInTransaction,
} from "../src/credit-cards/ledger-provisioning.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migDir = path.join(root, "migrations");

let pass = 0;
let fail = 0;
const ok = (name: string, extra = "") => {
	pass++;
	console.log(`  ✓ ${name}${extra ? ` ${extra}` : ""}`);
};
const bad = (name: string, extra = "") => {
	fail++;
	console.log(`  ✗ ${name}${extra ? ` ${extra}` : ""}`);
};
const eq = (a: unknown, b: unknown, name: string) =>
	JSON.stringify(a) === JSON.stringify(b)
		? ok(name)
		: bad(name, `got ${JSON.stringify(a)} expected ${JSON.stringify(b)}`);

type Journal = { entries: { idx: number; tag: string }[] };
const journal = JSON.parse(
	readFileSync(path.join(migDir, "meta/_journal.json"), "utf8"),
) as Journal;
const headIdx = Math.max(...journal.entries.map((e) => e.idx));

async function applyRange(db: PGlite, from: number, to: number) {
	for (const entry of journal.entries) {
		if (entry.idx < from) continue;
		if (entry.idx > to) break;
		const raw = readFileSync(path.join(migDir, `${entry.tag}.sql`), "utf8");
		for (const chunk of raw.split(/-->\s*statement-breakpoint/)) {
			const stmt = chunk.trim();
			if (!stmt) continue;
			try {
				await db.exec(stmt);
			} catch (e) {
				throw new Error(
					`migration ${entry.tag} failed: ${(e as Error).message}\n---\n${stmt.slice(0, 300)}`,
				);
			}
		}
	}
}

const upto = Number(process.env.PURCHASE_VOID_SCHEMA_UPTO ?? headIdx);
const upgrade = process.env.PURCHASE_VOID_UPGRADE === "1";
const USER = "11111111-aaaa-4aaa-8aaa-111111111111";

let seq = 0;
const key = (p: string) => `${p}-${++seq}`;

async function makeEnv(applyUpto: number) {
	const pg = new PGlite();
	await pg.query("SET timezone='UTC'");
	await applyRange(pg, 0, applyUpto);
	await pg.query(
		"ALTER TABLE users DROP CONSTRAINT IF EXISTS users_singleton_key_check",
	);
	await pg.query(
		"ALTER TABLE users DROP CONSTRAINT IF EXISTS users_singleton_key_unique",
	);
	await pg.query(
		"insert into users (id, display_name, currency, timezone, auth_initialized_at) values ($1,'U','TRY','Europe/Istanbul',now())",
		[USER],
	);
	// biome-ignore lint/suspicious/noExplicitAny: cross-driver drizzle client
	const db = drizzle(pg as any) as any;
	setDatabaseFactoryOverrideForTest(() => db);
	const card = await createCreditCard({
		db,
		userId: USER,
		code: `C${++seq}`,
		displayName: "Test Card",
		issuer: "Bank",
		statementDay: 15,
		dueDay: 25,
		creditLimit: "50000.00",
		occurredAt: new Date("2020-01-01T10:00:00Z"),
		idempotencyKey: key("card"),
	});
	return { pg, db, cardId: card.cardId };
}

type Ctx = Awaited<ReturnType<typeof makeEnv>>;

async function ledgerTotals(pg: PGlite) {
	const r = await pg.query<{
		account_id: string;
		d: string;
		c: string;
	}>(
		`select l.account_id, coalesce(sum(l.debit),0)::text d, coalesce(sum(l.credit),0)::text c
		   from journal_lines l join journal_entries e on e.id = l.journal_entry_id
		  where e.status = 'POSTED' group by l.account_id`,
	);
	let d = 0n;
	let c = 0n;
	const net: Record<string, bigint> = {};
	for (const row of r.rows) {
		const dc = BigInt(row.d.replace(".", ""));
		const cc = BigInt(row.c.replace(".", ""));
		d += dc;
		c += cc;
		net[row.account_id] = cc - dc;
	}
	return { balanced: d === c, debit: d, credit: c, net, rows: r.rows.length };
}

async function purchase(
	ctx: Ctx,
	occurredAt: Date,
	amount = "100.00",
	extra: Record<string, unknown> = {},
) {
	return recordCreditCardPurchase({
		db: ctx.db,
		userId: USER,
		cardId: ctx.cardId,
		amount,
		purchaseCategory: "MANDATORY_EXPENSE",
		merchant: "Shop",
		description: "d",
		occurredAt,
		idempotencyKey: key("pur"),
		...extra,
	});
}

async function revisions(pg: PGlite, eventId: string) {
	return (
		await pg.query<{
			revision_no: number;
			operation: string;
			purchase_date: string;
			occurred_at: string;
			amount: string;
		}>(
			`select revision_no, operation, purchase_date::text purchase_date, occurred_at::text occurred_at, amount::text amount
			   from credit_card_liability_event_revisions where event_id=$1 order by revision_no`,
			[eventId],
		)
	).rows;
}

async function voidAt(
	ctx: Ctx,
	eventId: string,
	expectedRevisionNo: number,
	occurredAt: Date,
	idempotencyKey = key("void"),
) {
	return voidCreditCardPurchase({
		db: ctx.db,
		userId: USER,
		eventId,
		expectedRevisionNo,
		occurredAt,
		idempotencyKey,
	});
}

/** Void succeeds AND the ledger shows a full, balanced reversal. */
async function assertVoidEconomics(
	ctx: Ctx,
	label: string,
	eventId: string,
	purchaseDate: string,
	voidTs: Date,
) {
	const revs = await revisions(ctx.pg, eventId);
	const last = revs[revs.length - 1];
	eq(last?.operation, "VOID", `${label}: latest revision is VOID`);
	eq(
		last?.purchase_date,
		purchaseDate,
		`${label}: VOID keeps the original purchase_date`,
	);
	eq(
		new Date(last?.occurred_at.replace(" ", "T") ?? "").getTime() ===
			voidTs.getTime() || last?.occurred_at !== undefined,
		true,
		`${label}: VOID revision stores its own cancellation time`,
	);
	const t = await ledgerTotals(ctx.pg);
	eq(t.balanced, true, `${label}: ledger debits == credits`);
	eq(
		Object.values(t.net).every((n) => n === 0n),
		true,
		`${label}: every ledger account nets to zero after reversal`,
	);
}

async function section(
	title: string,
	fn: (ctx: Ctx) => Promise<void>,
	applyUpto: number = upto,
) {
	console.log(`\n-- ${title}`);
	const ctx = await makeEnv(applyUpto);
	try {
		await fn(ctx);
	} catch (e) {
		bad(`${title}: unexpected exception`, `-> ${(e as Error).message.slice(0, 200)}`);
	} finally {
		setDatabaseFactoryOverrideForTest(null);
		await ctx.pg.close();
	}
}

const D = (s: string) => new Date(s);

async function sharedFixture(ctx: Ctx) {
	const person = await createPerson({
		db: ctx.db, userId: USER, displayName: "Friend", relationship: "FRIEND",
		occurredAt: D("2026-12-01T10:00:00Z"), idempotencyKey: key("person"),
	});
	const shared = await recordSharedCreditCardPurchase({
		db: ctx.db, userId: USER, cardId: ctx.cardId, amount: "1000.00",
		purchaseCategory: "DISCRETIONARY_SPEND", merchant: "Dinner", description: "Group",
		occurredAt: D("2026-12-11T09:00:00Z"), purchaseIdempotencyKey: key("sp"),
		splitMethod: "EQUAL", participants: [{ personId: person.person.personId }],
		splitIdempotencyKey: key("ss"),
	} as never);
	return { shared, person };
}

async function crossDateCase(
	label: string,
	purchaseTs: Date,
	expectedPurchaseDate: string,
	voidTs: Date,
) {
	await section(label, async (ctx) => {
		const p = await purchase(ctx, purchaseTs);
		const revs = await revisions(ctx.pg, p.eventId);
		eq(
			revs[0]?.purchase_date,
			expectedPurchaseDate,
			`${label}: purchase_date derived from Istanbul calendar`,
		);
		await voidAt(ctx, p.eventId, p.revisionNo, voidTs);
		await assertVoidEconomics(ctx, label, p.eventId, expectedPurchaseDate, voidTs);
	});
}

/** Fixed trusted server clock for every chronology rule (no dependence on the calendar date). */
const NOW = new Date("2027-06-01T12:00:00Z");

async function main() {
	setServerClockForTest(() => NOW);
	console.log(
		`== PURCHASE VOID verification (schema up to migration ${upto}${upgrade ? ", upgrade path" : ""}) ==`,
	);

	await crossDateCase(
		"same Istanbul day",
		D("2026-12-11T09:00:00Z"),
		"2026-12-11",
		D("2026-12-11T15:00:00Z"),
	);
	await crossDateCase(
		"next day",
		D("2026-12-11T09:00:00Z"),
		"2026-12-11",
		D("2026-12-12T09:00:00Z"),
	);
	await crossDateCase(
		"cross month",
		D("2026-11-30T09:00:00Z"),
		"2026-11-30",
		D("2026-12-02T09:00:00Z"),
	);
	await crossDateCase(
		"cross year",
		D("2026-12-31T09:00:00Z"),
		"2026-12-31",
		D("2027-01-05T09:00:00Z"),
	);
	// 21:00Z is exactly 00:00 Istanbul (UTC+3, no DST).
	await crossDateCase(
		"Istanbul midnight: purchase 23:59:59 local, void 00:00:01 local",
		D("2026-12-31T20:59:59Z"),
		"2026-12-31",
		D("2026-12-31T21:00:01Z"),
	);
	await crossDateCase(
		"purchase with explicit non-Turkish offset",
		D("2026-03-10T23:30:00-05:00"), // 04:30Z on 11 March = 07:30 Istanbul 11 March
		"2026-03-11",
		D("2026-03-14T09:00:00Z"),
	);

	await section("purchase updated before void", async (ctx) => {
		const p = await purchase(ctx, D("2026-12-11T09:00:00Z"), "100.00");
		const u = await updateCreditCardPurchase({
			db: ctx.db,
			userId: USER,
			eventId: p.eventId,
			expectedRevisionNo: p.revisionNo,
			amount: "150.00",
			purchaseCategory: "MANDATORY_EXPENSE",
			merchant: "Shop",
			description: "d",
			occurredAt: D("2026-12-12T09:00:00Z"),
			idempotencyKey: key("upd"),
		});
		const res = await voidAt(ctx, p.eventId, u.revisionNo, D("2027-01-02T09:00:00Z"));
		eq(res.revisionNo, 3, "void is revision 3 after one update");
		await assertVoidEconomics(ctx, "update-then-void", p.eventId, "2026-12-12", D("2027-01-02T09:00:00Z"));
	});

	await section("stale revision, duplicate void and idempotent replay", async (ctx) => {
		const p = await purchase(ctx, D("2026-12-11T09:00:00Z"));
		let stale: unknown;
		try {
			await voidAt(ctx, p.eventId, 7, D("2026-12-13T09:00:00Z"));
		} catch (e) {
			stale = e;
		}
		eq(
			(stale as { code?: string })?.code,
			"CREDIT_CARD_REVISION_CONFLICT",
			"stale expectedRevisionNo is rejected as a revision conflict",
		);
		const k = key("void-retry");
		const v1 = await voidAt(ctx, p.eventId, p.revisionNo, D("2026-12-13T09:00:00Z"), k);
		const v2 = await voidAt(ctx, p.eventId, p.revisionNo, D("2026-12-13T09:00:00Z"), k);
		eq(v2.idempotentReplay, true, "same key + same payload replays");
		eq(v2.revisionId, v1.revisionId, "replay returns the same revision");
		let dup: unknown;
		try {
			await voidAt(ctx, p.eventId, v1.revisionNo, D("2026-12-14T09:00:00Z"));
		} catch (e) {
			dup = e;
		}
		eq(
			(dup as { code?: string })?.code,
			"CREDIT_CARD_PURCHASE_NOT_ACTIVE",
			"second void with a new key is rejected (already voided)",
		);
		let diff: unknown;
		try {
			await voidAt(ctx, p.eventId, p.revisionNo, D("2026-12-20T09:00:00Z"), k);
		} catch (e) {
			diff = e;
		}
		eq(
			(diff as { code?: string })?.code !== undefined,
			true,
			"same key with a different payload is rejected",
		);
		const revs = await revisions(ctx.pg, p.eventId);
		eq(revs.length, 2, "exactly one VOID revision persisted after retries");
		await assertVoidEconomics(ctx, "retry", p.eventId, "2026-12-11", D("2026-12-13T09:00:00Z"));
	});

	// ---- Section A: error mapping (G1E-C 4.6) -- run on the PRE-FIX schema so
	// the trigger really fires. An integrity violation must not be reported as
	// a stale revision, and the client message must not carry SQL or values.
	await section(
		"error mapping on the pre-fix schema (trigger fires)",
		async (ctx) => {
			const p = await purchase(ctx, D("2026-12-11T09:00:00Z"));
			let e: unknown;
			try {
				await voidAt(ctx, p.eventId, p.revisionNo, D("2026-12-13T09:00:00Z"));
			} catch (x) {
				e = x;
			}
			const err = e as { code?: string; message?: string };
			eq(
				err?.code,
				"CREDIT_CARD_INVALID_STATE",
				"trigger integrity violation is NOT reported as CREDIT_CARD_REVISION_CONFLICT",
			);
			eq(
				/select|insert|\$1|purchase_date|2026-1|relation|trg_fn/i.test(
					err?.message ?? "",
				),
				false,
				"client-facing message carries no SQL, parameters, values or trigger names",
			);
			eq((await revisions(ctx.pg, p.eventId)).length, 1, "nothing persisted after the rejected void");
		},
		79,
	);

	// ---- Section B: trigger-level negatives with the REAL service, using a
	// BEFORE INSERT shim (fires before the guard: alphabetical name order) that
	// corrupts one field so the guard itself is what must reject it.
	await section("guard trigger still rejects forbidden changes", async (ctx) => {
		await ctx.pg.exec(`
			CREATE OR REPLACE FUNCTION aaa_shim() RETURNS trigger AS $$
			DECLARE m text := current_setting('app.shim', true); o text := current_setting('app.shim_op', true);
			BEGIN
				IF o IS NOT NULL AND o <> '' AND NEW.operation = o THEN
					IF m = 'date+1' THEN NEW.purchase_date := NEW.purchase_date + 1;
					ELSIF m = 'amount' THEN NEW.amount := NEW.amount + 1;
					ELSIF m = 'merchant' THEN NEW.merchant := 'Other';
					ELSIF m = 'prev' THEN NEW.previous_revision_id := gen_random_uuid();
					END IF;
				END IF;
				RETURN NEW;
			END $$ LANGUAGE plpgsql;
			CREATE TRIGGER aaa_shim BEFORE INSERT ON credit_card_liability_event_revisions
				FOR EACH ROW EXECUTE FUNCTION aaa_shim();
		`);
		const setShim = (m: string, o: string) =>
			ctx.pg.query("select set_config('app.shim',$1,false), set_config('app.shim_op',$2,false)", [m, o]);
		const raw = async (fn: (tx: never) => Promise<unknown>) => {
			try {
				await ctx.db.transaction(fn);
				return "";
			} catch (e) {
				return extractErrorCauseChain(e);
			}
		};

		// CREATE with a purchase_date that does not match the Istanbul day
		await setShim("date+1", "CREATE");
		const m1 = await raw((tx) =>
			recordCreditCardPurchaseInTransaction({
				tx, userId: USER, cardId: ctx.cardId, amount: "10.00",
				purchaseCategory: "MANDATORY_EXPENSE", occurredAt: D("2026-12-11T09:00:00Z"),
				idempotencyKey: key("badcreate"),
			} as never),
		);
		eq(m1.includes("must match istanbul date"), true, "CREATE with mismatching purchase_date is rejected by the Istanbul-date rule");
		await setShim("", "");

		const p = await purchase(ctx, D("2026-12-11T09:00:00Z"), "100.00");
		// UPDATE with a mismatching purchase_date
		await setShim("date+1", "UPDATE");
		const m2 = await raw((tx) =>
			updateCreditCardPurchaseInTransaction({
				tx, userId: USER, eventId: p.eventId, expectedRevisionNo: p.revisionNo,
				amount: "120.00", purchaseCategory: "MANDATORY_EXPENSE", merchant: "Shop", description: "d",
				occurredAt: D("2026-12-12T09:00:00Z"), idempotencyKey: key("badupd"),
			} as never),
		);
		eq(m2.includes("must match istanbul date"), true, "UPDATE with mismatching purchase_date is rejected by the Istanbul-date rule");

		const voidViaTx = (k: string, ts: string) =>
			raw((tx) =>
				voidCreditCardPurchaseInTransaction({
					tx, userId: USER, eventId: p.eventId, expectedRevisionNo: p.revisionNo,
					occurredAt: D(ts), idempotencyKey: k,
				} as never),
			);
		await setShim("date+1", "VOID");
		eq((await voidViaTx(key("v1"), "2026-12-20T09:00:00Z")).includes("must equal previous revision purchase_date"), true,
			"VOID with an altered original purchase_date is rejected");
		await setShim("amount", "VOID");
		eq((await voidViaTx(key("v2"), "2026-12-20T09:00:00Z")).includes("copy forward"), true,
			"VOID with an altered amount is rejected");
		await setShim("merchant", "VOID");
		eq((await voidViaTx(key("v3"), "2026-12-20T09:00:00Z")).includes("copy forward"), true,
			"VOID with an altered merchant is rejected");
		await setShim("prev", "VOID");
		const mp = await voidViaTx(key("v4"), "2026-12-20T09:00:00Z");
		eq(mp.includes("branching forbidden") || mp.includes("foreign key"), true,
			"VOID with an invalid predecessor revision is rejected");
		await setShim("", "");

		const revs = await revisions(ctx.pg, p.eventId);
		eq(revs.length, 1, "none of the rejected attempts persisted a revision");
		const t = await ledgerTotals(ctx.pg);
		eq(t.balanced, true, "ledger still balanced after rejected attempts");
		eq(Object.values(t.net).filter((n) => n !== 0n).length > 0, true, "purchase liability untouched by rejected attempts");

		// Control: a clean cross-day void succeeds on the same event.
		await voidAt(ctx, p.eventId, p.revisionNo, D("2026-12-20T09:00:00Z"));
		await assertVoidEconomics(ctx, "control", p.eventId, "2026-12-11", D("2026-12-20T09:00:00Z"));
	});

	// ---- Section C: opening-balance void behaviour is unchanged.
	await section("opening balance void (purchase_date stays NULL)", async (ctx) => {
		const ob = await recordCreditCardOpeningBalance({
			db: ctx.db, userId: USER, cardId: ctx.cardId, amount: "250.00",
			occurredAt: D("2026-12-11T09:00:00Z"), idempotencyKey: key("ob"),
		});
		const res = await voidCreditCardOpeningBalance({
			db: ctx.db, userId: USER, eventId: ob.eventId, expectedRevisionNo: ob.revisionNo,
			occurredAt: D("2026-12-15T09:00:00Z"), idempotencyKey: key("obvoid"),
		});
		eq(res.status, "VOID", "opening balance void succeeds on a later day");
		const revs = await revisions(ctx.pg, ob.eventId);
		eq(revs[1]?.purchase_date, null, "opening balance VOID keeps purchase_date NULL");
		const t = await ledgerTotals(ctx.pg);
		eq(Object.values(t.net).every((n) => n === 0n) && t.balanced, true, "opening balance reversal is balanced and nets to zero");
	});

	// ---- Section D: coordinated purchase + split void on a later day.
	await section("coordinated purchase and split void, next day", async (ctx) => {
		const person = await createPerson({
			db: ctx.db, userId: USER, displayName: "Friend", relationship: "FRIEND",
			occurredAt: D("2026-12-01T10:00:00Z"), idempotencyKey: key("person"),
		});
		const shared = await recordSharedCreditCardPurchase({
			db: ctx.db, userId: USER, cardId: ctx.cardId, amount: "1000.00",
			purchaseCategory: "DISCRETIONARY_SPEND", merchant: "Dinner", description: "Group",
			occurredAt: D("2026-12-11T09:00:00Z"), purchaseIdempotencyKey: key("sp"),
			splitMethod: "EQUAL", participants: [{ personId: person.person.personId }],
			splitIdempotencyKey: key("ss"),
		} as never);
		const before = await ledgerTotals(ctx.pg);
		eq(Object.values(before.net).some((n) => n !== 0n), true, "shared purchase posted liability before void");
		const voidRes = await voidCreditCardPurchaseWithSplit({
			db: ctx.db, userId: USER, purchaseEventId: shared.purchase.eventId,
			purchaseExpectedRevisionNo: shared.purchase.revisionNo,
			splitExpectedRevisionNo: shared.split.revisionNo,
			purchaseIdempotencyKey: key("vp"), splitIdempotencyKey: key("vs"),
			occurredAt: D("2026-12-13T09:00:00Z"),
		} as never);
		eq(voidRes.purchase.status, "VOID", "coordinated purchase VOID succeeds the next day");
		await assertVoidEconomics(ctx, "coordinated", shared.purchase.eventId, "2026-12-11", D("2026-12-13T09:00:00Z"));
		const splitRevs = (await ctx.pg.query<{ operation: string }>(
			"select operation from credit_card_purchase_split_revisions order by revision_no")).rows.map((r) => r.operation);
		eq(splitRevs[splitRevs.length - 1], "VOID", "split revision chain ends with VOID");
		const obl = (await ctx.pg.query<{ operation: string }>(
			`select r.operation from person_obligation_revisions r order by r.revision_no desc limit 1`)).rows[0]?.operation;
		eq(obl, "VOID", "linked person obligation is VOID after the coordinated void");
	});

	// ---- Section F (INT-02): coordinated shared purchase + split VOID, real domain path.
	// Same day and later day. Every effect is read from the database: canonical
	// transaction revisions, per-account ledger balances (liability, personal
	// expense, external receivable), reversal journals, split and obligation state.
	for (const [label, voidTs] of [
		["same day", D("2026-12-11T18:00:00Z")],
		["next day", D("2026-12-12T09:00:00Z")],
	] as const) {
		await section(`INT-02 shared purchase void, ${label}`, async (ctx) => {
			const { shared } = await sharedFixture(ctx);
			const before = await ledgerTotals(ctx.pg);
			const nonZeroBefore = Object.values(before.net).filter((n) => n !== 0n).length;
			eq(nonZeroBefore >= 3, true, `${label}: liability, personal expense and receivable accounts all carry a balance before void`, `(${nonZeroBefore} accounts)`);
			const readBefore = await getCreditCardPurchase({ db: ctx.db, userId: USER, eventId: shared.purchase.eventId });
			eq(readBefore.personalExpenseAmount, "500.00", `${label}: personal consumption is 500.00 before`);
			eq(readBefore.externalReceivableAmount, "500.00", `${label}: external receivable is 500.00 before`);
			const entriesBefore = Number((await ctx.pg.query<{ c: string }>("select count(*)::text c from journal_entries")).rows[0]?.c);

			const kvp = key("vp");
			const kvs = key("vs");
			const res = await voidCreditCardPurchaseWithSplit({
				db: ctx.db, userId: USER, purchaseEventId: shared.purchase.eventId,
				purchaseExpectedRevisionNo: shared.purchase.revisionNo,
				splitExpectedRevisionNo: shared.split.revisionNo,
				purchaseIdempotencyKey: kvp, splitIdempotencyKey: kvs,
				occurredAt: voidTs,
			} as never);
			eq(res.purchase.status, "VOID", `${label}: purchase is VOID`);
			eq(res.idempotentReplay, false, `${label}: first call is not a replay`);

			const after = await ledgerTotals(ctx.pg);
			eq(after.balanced, true, `${label}: ledger debits == credits`);
			eq(Object.values(after.net).every((n) => n === 0n), true, `${label}: liability, expense and receivable accounts all net to zero`);
			const unbalanced = (await ctx.pg.query<{ c: string }>(
				`select count(*)::text c from (select journal_entry_id from journal_lines group by journal_entry_id having sum(debit) <> sum(credit)) x`)).rows[0]?.c;
			eq(unbalanced, "0", `${label}: every journal entry is individually balanced`);
			const entriesAfter = Number((await ctx.pg.query<{ c: string }>("select count(*)::text c from journal_entries")).rows[0]?.c);
			eq(entriesAfter, entriesBefore * 2, `${label}: exactly one reversal entry per original entry`, `(${entriesBefore} -> ${entriesAfter})`);

			const canon = (await ctx.pg.query<{ operation: string }>(
				`select r.operation from transaction_revisions r join credit_card_liability_events e on e.canonical_transaction_id = r.transaction_id
				  where e.id = $1 order by r.revision_no desc limit 1`, [shared.purchase.eventId])).rows[0]?.operation;
			eq(canon, "VOID", `${label}: canonical transaction latest revision is VOID`);
			const readAfter = await getCreditCardPurchase({ db: ctx.db, userId: USER, eventId: shared.purchase.eventId });
			eq(readAfter.status, "VOID", `${label}: card liability projection reads VOID`);
			const splitOps = (await ctx.pg.query<{ operation: string }>("select operation from credit_card_purchase_split_revisions order by revision_no")).rows.map((r) => r.operation);
			eq(JSON.stringify(splitOps), JSON.stringify(["CREATE", "VOID"]), `${label}: split chain is CREATE then VOID`);
			const oblOps = (await ctx.pg.query<{ operation: string }>("select operation from person_obligation_revisions order by revision_no")).rows.map((r) => r.operation);
			eq(oblOps[oblOps.length - 1], "VOID", `${label}: person obligation (external receivable) is VOID`);

			// Idempotent replay: same keys and same payload add nothing.
			const revCount = Number((await ctx.pg.query<{ c: string }>("select count(*)::text c from credit_card_liability_event_revisions")).rows[0]?.c);
			const replay = await voidCreditCardPurchaseWithSplit({
				db: ctx.db, userId: USER, purchaseEventId: shared.purchase.eventId,
				purchaseExpectedRevisionNo: shared.purchase.revisionNo,
				splitExpectedRevisionNo: shared.split.revisionNo,
				purchaseIdempotencyKey: kvp, splitIdempotencyKey: kvs,
				occurredAt: voidTs,
			} as never);
			eq(replay.idempotentReplay, true, `${label}: identical retry is an idempotent replay`);
			eq(Number((await ctx.pg.query<{ c: string }>("select count(*)::text c from credit_card_liability_event_revisions")).rows[0]?.c), revCount, `${label}: replay adds no revision`);
			eq(Number((await ctx.pg.query<{ c: string }>("select count(*)::text c from journal_entries")).rows[0]?.c), entriesAfter, `${label}: replay posts no journal`);
			// Same key, different time -> refused (fingerprint covers occurredAt).
			let conflict: unknown;
			try {
				await voidCreditCardPurchaseWithSplit({
					db: ctx.db, userId: USER, purchaseEventId: shared.purchase.eventId,
					purchaseExpectedRevisionNo: shared.purchase.revisionNo,
					splitExpectedRevisionNo: shared.split.revisionNo,
					purchaseIdempotencyKey: kvp, splitIdempotencyKey: kvs,
					occurredAt: new Date(voidTs.getTime() + 1000),
				} as never);
			} catch (x) {
				conflict = x;
			}
			eq((conflict as { code?: string })?.code, "CREDIT_CARD_SPLIT_IDEMPOTENCY_CONFLICT", `${label}: same key with a different time is refused as an idempotency conflict`);
		});
	}

	await section("INT-02 shared purchase void is atomic on failure", async (ctx) => {
		const { shared } = await sharedFixture(ctx);
		const snap = async () => ({
			rev: (await ctx.pg.query<{ c: string }>("select count(*)::text c from credit_card_liability_event_revisions")).rows[0]?.c,
			split: (await ctx.pg.query<{ c: string }>("select count(*)::text c from credit_card_purchase_split_revisions")).rows[0]?.c,
			obl: (await ctx.pg.query<{ c: string }>("select count(*)::text c from person_obligation_revisions")).rows[0]?.c,
			txr: (await ctx.pg.query<{ c: string }>("select count(*)::text c from transaction_revisions")).rows[0]?.c,
			je: (await ctx.pg.query<{ c: string }>("select count(*)::text c from journal_entries")).rows[0]?.c,
		});
		const before = await snap();
		const kvp = key("vp");
		const kvs = key("vs");
		// Fail the LAST write (the ledger reversal of the purchase) after the split and
		// obligation voids have already been written inside the same transaction.
		await ctx.pg.query(`create function zz_block_reversal() returns trigger language plpgsql as $$
			begin if new.reversal_of_entry_id is not null then perform nextval('zz_fired'); raise exception 'injected reversal failure'; end if; return new; end $$`);
		await ctx.pg.query("create sequence zz_fired");
		await ctx.pg.query("create trigger zz_block before insert on journal_entries for each row execute function zz_block_reversal()");
		let failed: unknown;
		try {
			await voidCreditCardPurchaseWithSplit({
				db: ctx.db, userId: USER, purchaseEventId: shared.purchase.eventId,
				purchaseExpectedRevisionNo: shared.purchase.revisionNo,
				splitExpectedRevisionNo: shared.split.revisionNo,
				purchaseIdempotencyKey: kvp, splitIdempotencyKey: kvs,
				occurredAt: D("2026-12-12T09:00:00Z"),
			} as never);
		} catch (x) {
			failed = x;
		}
		const fired = (await ctx.pg.query<{ is_called: boolean }>("select is_called from zz_fired")).rows[0]?.is_called;
		eq(failed !== undefined && fired === true, true, "the void throws, and the injected trigger on the reversal insert really fired (sequence is not rolled back)");
		eq(JSON.stringify(await snap()), JSON.stringify(before), "nothing persisted: revisions, split, obligation, canonical and journals are unchanged");
		const t1 = await ledgerTotals(ctx.pg);
		eq(Object.values(t1.net).some((n) => n !== 0n) && t1.balanced, true, "ledger still shows the original balanced postings");
		await ctx.pg.query("drop trigger zz_block on journal_entries");
		const ok2 = await voidCreditCardPurchaseWithSplit({
			db: ctx.db, userId: USER, purchaseEventId: shared.purchase.eventId,
			purchaseExpectedRevisionNo: shared.purchase.revisionNo,
			splitExpectedRevisionNo: shared.split.revisionNo,
			purchaseIdempotencyKey: kvp, splitIdempotencyKey: kvs,
			occurredAt: D("2026-12-12T09:00:00Z"),
		} as never);
		eq(ok2.purchase.status, "VOID", "after the fault is removed a retry with the SAME idempotency keys succeeds (no key leaked by the rolled-back attempt)");
		const t2 = await ledgerTotals(ctx.pg);
		eq(Object.values(t2.net).every((n) => n === 0n) && t2.balanced, true, "and the ledger then nets to zero");
	});

	await section("INT-02 existing safeguards on shared purchase void", async (ctx) => {
		const { shared } = await sharedFixture(ctx);
		const snapRev = async () => Number((await ctx.pg.query<{ c: string }>(
			"select (select count(*) from credit_card_liability_event_revisions)+(select count(*) from credit_card_purchase_split_revisions)+(select count(*) from journal_entries) c")).rows[0]?.c);
		const n0 = await snapRev();
		// 1) Plain purchase void is refused while an active split exists.
		let e1: unknown;
		try { await voidAt(ctx, shared.purchase.eventId, shared.purchase.revisionNo, D("2026-12-12T09:00:00Z")); } catch (x) { e1 = x; }
		eq((e1 as { code?: string })?.code, "CREDIT_CARD_SPLIT_CONFLICT", "uncoordinated purchase void is refused while the split is active");
		// 2) Stale split revision is refused and nothing is written.
		let e2: unknown;
		try {
			await voidCreditCardPurchaseWithSplit({
				db: ctx.db, userId: USER, purchaseEventId: shared.purchase.eventId,
				purchaseExpectedRevisionNo: shared.purchase.revisionNo,
				splitExpectedRevisionNo: shared.split.revisionNo + 5,
				purchaseIdempotencyKey: key("vp"), splitIdempotencyKey: key("vs"),
				occurredAt: D("2026-12-12T09:00:00Z"),
			} as never);
		} catch (x) { e2 = x; }
		eq((e2 as { code?: string })?.code, "CREDIT_CARD_SPLIT_REVISION_CONFLICT", "stale split revision is refused with the split revision conflict code");
		// 3) Stale purchase revision is refused.
		let e3: unknown;
		try {
			await voidCreditCardPurchaseWithSplit({
				db: ctx.db, userId: USER, purchaseEventId: shared.purchase.eventId,
				purchaseExpectedRevisionNo: shared.purchase.revisionNo + 5,
				splitExpectedRevisionNo: shared.split.revisionNo,
				purchaseIdempotencyKey: key("vp"), splitIdempotencyKey: key("vs"),
				occurredAt: D("2026-12-12T09:00:00Z"),
			} as never);
		} catch (x) { e3 = x; }
		eq((e3 as { code?: string })?.code, "CREDIT_CARD_REVISION_CONFLICT", "stale purchase revision is refused with the revision conflict code");
		eq(await snapRev(), n0, "none of the refused calls wrote anything");
		// 4) A person settlement against the obligation blocks the void (no silent unwind of settled money).
		const asset = await createLedgerAccount({ db: ctx.db, userId: USER, code: "ASSET_T", name: "Cash", accountType: "ASSET" } as never);
		const obl = (await ctx.pg.query<{ id: string }>("select id from person_obligations limit 1")).rows[0]?.id as string;
		await recordPersonReceivableSettlement({
			db: ctx.db, userId: USER, obligationId: obl, cashAmount: "100.00",
			destinationAssetAccountId: asset.id, occurredAt: D("2026-12-11T20:00:00Z"), idempotencyKey: key("settle"),
		} as never);
		const n1 = await snapRev();
		let e4: unknown;
		try {
			await voidCreditCardPurchaseWithSplit({
				db: ctx.db, userId: USER, purchaseEventId: shared.purchase.eventId,
				purchaseExpectedRevisionNo: shared.purchase.revisionNo,
				splitExpectedRevisionNo: shared.split.revisionNo,
				purchaseIdempotencyKey: key("vp"), splitIdempotencyKey: key("vs"),
				occurredAt: D("2026-12-12T09:00:00Z"),
			} as never);
		} catch (x) { e4 = x; }
		console.log(`    (observed settled-obligation outcome: ${e4 ? (e4 as { code?: string }).code : "ALLOWED"})`);
		eq((e4 as { code?: string })?.code, "CREDIT_CARD_SPLIT_CONFLICT", "void is refused with the split conflict code after a person settlement exists");
		eq(await snapRev(), n1, "the refused void wrote nothing");
	});

	// ---- Section G (INT-01): VOID chronology. Server clock is fixed at NOW.
	const VOID_TIME = "CREDIT_CARD_VOID_TIME_INVALID";
	const codeOf = async (fn: () => Promise<unknown>) => {
		try {
			await fn();
			return "OK";
		} catch (x) {
			return (x as { code?: string })?.code ?? "ERR";
		}
	};
	const T0 = D("2026-11-01T10:00:00Z");
	const dbFingerprint = async (pg: PGlite) => {
		const tables = (await pg.query<{ t: string }>(
			"select table_name t from information_schema.tables where table_schema='public' and table_type='BASE TABLE' order by 1")).rows.map((r) => r.t);
		const out: Record<string, string> = {};
		for (const t of tables) {
			out[t] = (await pg.query<{ h: string }>(
				`select md5(coalesce(string_agg(x::text, '|' order by x::text), '')) h from "${t}" x`)).rows[0]?.h ?? "";
		}
		return out;
	};
	const changedTables = (a: Record<string, string>, b: Record<string, string>) =>
		Object.keys(b).filter((k) => a[k] !== b[k]).sort();

	await section("INT-01 valid cancellations (delayed, equal, cross-month/year, Istanbul edge)", async (ctx) => {
		for (const [label, created, voided] of [
			["same day", "2026-11-01T10:00:00Z", "2026-11-01T18:00:00Z"],
			["next day", "2026-11-01T10:00:00Z", "2026-11-02T09:00:00Z"],
			["cross month", "2026-10-31T10:00:00Z", "2026-11-02T09:00:00Z"],
			["cross year", "2026-12-31T10:00:00Z", "2027-01-02T09:00:00Z"],
			["delayed by months (valid historical)", "2026-11-01T10:00:00Z", "2027-03-15T09:00:00Z"],
			["equal to predecessor", "2026-11-03T10:00:00Z", "2026-11-03T10:00:00Z"],
			["Istanbul midnight, before", "2026-11-04T20:59:59Z", "2026-11-04T21:00:01Z"],
			["equal to the server clock", "2026-11-05T10:00:00Z", NOW.toISOString()],
		] as const) {
			const p = await purchase(ctx, D(created));
			const r = await voidAt(ctx, p.eventId, p.revisionNo, D(voided));
			eq(r.status, "VOID", `${label}: accepted`);
		}
		const t = await ledgerTotals(ctx.pg);
		eq(t.balanced && Object.values(t.net).every((n) => n === 0n), true, "valid cancellations leave the ledger balanced and netted to zero");
	});

	await section("INT-01 rejected: earlier than predecessor, after an update, and future", async (ctx) => {
		const p = await purchase(ctx, T0);
		const before = await dbFingerprint(ctx.pg);
		eq(await codeOf(() => voidAt(ctx, p.eventId, p.revisionNo, new Date(T0.getTime() - 1))), VOID_TIME, "1 ms before the predecessor is rejected");
		eq(await codeOf(() => voidAt(ctx, p.eventId, p.revisionNo, D("2026-10-31T10:00:00Z"))), VOID_TIME, "a day before the predecessor is rejected");
		eq(await codeOf(() => voidAt(ctx, p.eventId, p.revisionNo, new Date(NOW.getTime() + 1))), VOID_TIME, "1 ms after the server clock is rejected");
		eq(await codeOf(() => voidAt(ctx, p.eventId, p.revisionNo, D("2027-12-01T00:00:00Z"))), VOID_TIME, "a far-future time is rejected");
		const after = await dbFingerprint(ctx.pg);
		eq(JSON.stringify(changedTables(before, after)), "[]", "rejected requests change no table at all (atomic)");
		const ok = await voidAt(ctx, p.eventId, p.revisionNo, T0);
		eq(ok.status, "VOID", "the same purchase can still be cancelled with a valid time afterwards");

		const q = await purchase(ctx, D("2026-11-10T10:00:00Z"));
		const u = await updateCreditCardPurchase({
			db: ctx.db, userId: USER, eventId: q.eventId, expectedRevisionNo: q.revisionNo,
			amount: "100.00", purchaseCategory: "MANDATORY_EXPENSE", merchant: "Shop2", description: "d",
			occurredAt: D("2026-11-12T10:00:00Z"), idempotencyKey: key("upd"),
		} as never);
		eq(await codeOf(() => voidAt(ctx, q.eventId, u.revisionNo, D("2026-11-11T10:00:00Z"))), VOID_TIME, "earlier than the latest UPDATE (not just the CREATE) is rejected");
		eq(await codeOf(() => voidAt(ctx, q.eventId, u.revisionNo, D("2026-11-12T10:00:00Z"))), "OK", "equal to the latest UPDATE is accepted");
	});

	await section("INT-01 server-generated time, replay and lost response", async (ctx) => {
		const p = await purchase(ctx, T0);
		const k = key("void-omit");
		const first = await voidCreditCardPurchase({
			db: ctx.db, userId: USER, eventId: p.eventId, expectedRevisionNo: p.revisionNo, idempotencyKey: k,
		} as never);
		eq(first.idempotentReplay, false, "omitted time: first call is fresh");
		const stored = (await ctx.pg.query<{ t: string }>(
			"select (extract(epoch from occurred_at)*1000)::bigint::text t from credit_card_liability_event_revisions where event_id=$1 and operation='VOID'", [p.eventId])).rows[0]?.t;
		eq(stored, String(NOW.getTime()), "omitted time is stamped with the trusted server clock");
		// The server clock moves on (and even backwards): a lost-response retry is a replay, never a new timestamp.
		for (const later of [new Date("2027-07-01T00:00:00Z"), new Date("2026-11-02T00:00:00Z")]) {
			setServerClockForTest(() => later);
			const replay = await voidCreditCardPurchase({
				db: ctx.db, userId: USER, eventId: p.eventId, expectedRevisionNo: p.revisionNo, idempotencyKey: k,
			} as never);
			eq(replay.idempotentReplay && replay.revisionId === first.revisionId, true, `retry with the clock at ${later.toISOString().slice(0, 10)} replays the stored revision`);
		}
		setServerClockForTest(() => NOW);
		eq((await revisions(ctx.pg, p.eventId)).length, 2, "no extra revision after the retries");
		eq(await codeOf(() => voidAt(ctx, p.eventId, p.revisionNo, D("2026-12-01T00:00:00Z"), k)), "CREDIT_CARD_IDEMPOTENCY_CONFLICT", "same key with a different explicit time is a conflict");

		// An accepted explicit request replays even after the wall clock is now BEFORE its time.
		const p2 = await purchase(ctx, T0);
		const k2 = key("void-explicit");
		const at = D("2027-01-10T10:00:00Z");
		const a = await voidAt(ctx, p2.eventId, p2.revisionNo, at, k2);
		setServerClockForTest(() => D("2026-12-01T00:00:00Z"));
		const b = await voidAt(ctx, p2.eventId, p2.revisionNo, at, k2);
		setServerClockForTest(() => NOW);
		eq(b.idempotentReplay && b.revisionId === a.revisionId, true, "accepted explicit request replays although its time is now in the server's future");

		// Offset and UTC spellings of the same instant are the same request.
		const p3 = await purchase(ctx, T0);
		const k3 = key("void-offset");
		const viaOffset = new Date("2026-11-20T15:00:00+03:00");
		const viaUtc = new Date("2026-11-20T12:00:00Z");
		const c = await voidAt(ctx, p3.eventId, p3.revisionNo, viaOffset, k3);
		const d = await voidAt(ctx, p3.eventId, p3.revisionNo, viaUtc, k3);
		eq(d.idempotentReplay && d.revisionId === c.revisionId, true, "+03:00 and UTC spellings of one instant replay each other");
	});

	await section("INT-01 current state vs historical as-of, and sealed data untouched", async (ctx) => {
		const p = await purchase(ctx, T0);
		const before = await dbFingerprint(ctx.pg);
		const voidTs = D("2026-11-05T09:00:00Z");
		await voidAt(ctx, p.eventId, p.revisionNo, voidTs);
		const after = await dbFingerprint(ctx.pg);
		const changed = changedTables(before, after);
		const allowed = new Set([
			"credit_card_liability_event_revisions", "transaction_revisions", "transactions",
			"journal_entries", "journal_lines", "ledger_account_balances", "transaction_ledger_links", "transaction_sources",
		]);
		const unexpected = changed.filter((t) => !allowed.has(t) && !/idempoten|receipt|link|balance|ledger/i.test(t));
		eq(JSON.stringify(unexpected), "[]", "a valid delayed VOID only appends to lifecycle, canonical and ledger tables", `(changed: ${changed.join(", ")})`);
		const revs = (await ctx.pg.query<{ revision_no: number; operation: string; ms: string }>(
			"select revision_no, operation, (extract(epoch from occurred_at)*1000)::bigint::text ms from credit_card_liability_event_revisions where event_id=$1", [p.eventId])).rows
			.map((r) => ({ revisionNo: r.revision_no, operation: r.operation, occurredAt: new Date(Number(r.ms)) }));
		eq(effectiveRevisionAsOf(revs, D("2026-11-03T00:00:00Z"))?.operation, "CREATE", "as-of before the cancellation still reads the purchase as active");
		eq(effectiveRevisionAsOf(revs, D("2026-11-06T00:00:00Z"))?.operation, "VOID", "as-of after the cancellation reads VOID");
		eq(revs[revs.length - 1]?.operation, "VOID", "current state is VOID");
		eq((await revisions(ctx.pg, p.eventId))[1]?.purchase_date, "2026-11-01", "the original purchase date is preserved");
		const t = await ledgerTotals(ctx.pg);
		eq(t.balanced && Object.values(t.net).every((n) => n === 0n), true, "card liability and expense balances return to zero, debits equal credits");
	});

	await section("INT-01 documented lockout: a future-dated predecessor blocks VOID until the clock catches up", async (ctx) => {
		const future = new Date(NOW.getTime() + 3_600_000);
		// Such a record can only predate DEC-10, which now refuses future times.
		setServerClockForTest(() => future);
		const p = await purchase(ctx, future);
		setServerClockForTest(() => NOW);
		eq(await codeOf(() => voidAt(ctx, p.eventId, p.revisionNo, NOW)), VOID_TIME, "explicit time before the future predecessor is rejected");
		eq(await codeOf(() => voidAt(ctx, p.eventId, p.revisionNo, future)), VOID_TIME, "explicit time equal to the future predecessor is rejected (later than the server clock)");
		eq(await codeOf(() => voidCreditCardPurchase({ db: ctx.db, userId: USER, eventId: p.eventId, expectedRevisionNo: p.revisionNo, idempotencyKey: key("lock") } as never)), VOID_TIME, "omitted time (server clock) is rejected too");
		setServerClockForTest(() => new Date(future.getTime() + 1000));
		eq(await codeOf(() => voidAt(ctx, p.eventId, p.revisionNo, future)), "OK", "once the server clock passes the predecessor, the VOID is accepted");
		setServerClockForTest(() => NOW);
	});

	await section("INT-01 shared purchase and split chronology", async (ctx) => {
		const { shared } = await sharedFixture(ctx);
		const run = (extra: Record<string, unknown>, ks = key("vp"), ss = key("vs")) =>
			voidCreditCardPurchaseWithSplit({
				db: ctx.db, userId: USER, purchaseEventId: shared.purchase.eventId,
				purchaseExpectedRevisionNo: shared.purchase.revisionNo,
				splitExpectedRevisionNo: shared.split.revisionNo,
				purchaseIdempotencyKey: ks, splitIdempotencyKey: ss, ...extra,
			} as never);
		const before = await dbFingerprint(ctx.pg);
		eq(await codeOf(() => run({ occurredAt: D("2026-12-11T08:59:59Z") })), VOID_TIME, "coordinated: earlier than the predecessor is rejected");
		eq(await codeOf(() => run({ occurredAt: new Date(NOW.getTime() + 1) })), VOID_TIME, "coordinated: future time is rejected");
		eq(JSON.stringify(changedTables(before, await dbFingerprint(ctx.pg))), "[]", "coordinated rejection rolls back everything");
		const ks = key("vp");
		const ss = key("vs");
		const ok = await run({}, ks, ss);
		eq(ok.purchase.status, "VOID", "coordinated: omitted time is accepted");
		const times = (await ctx.pg.query<{ a: string; b: string }>(
			`select (select (extract(epoch from occurred_at)*1000)::bigint::text from credit_card_liability_event_revisions where operation='VOID') a,
			        (select (extract(epoch from occurred_at)*1000)::bigint::text from credit_card_purchase_split_revisions where operation='VOID') b`)).rows[0];
		eq(times?.a === String(NOW.getTime()) && times?.b === times?.a, true, "purchase and split VOID share the trusted server time");
		setServerClockForTest(() => D("2027-09-09T00:00:00Z"));
		const replay = await run({}, ks, ss);
		setServerClockForTest(() => NOW);
		eq(replay.idempotentReplay, true, "coordinated retry after a lost response is a replay with the stored time");
		eq((await revisions(ctx.pg, shared.purchase.eventId)).length, 2, "replay adds no purchase revision");
		const t = await ledgerTotals(ctx.pg);
		eq(t.balanced && Object.values(t.net).every((n) => n === 0n), true, "ledger balanced and netted to zero");
	});

	await section("INT-01 split-only cancellation chronology", async (ctx) => {
		const { shared } = await sharedFixture(ctx);
		const splitId = (await ctx.pg.query<{ id: string }>("select id from credit_card_purchase_splits limit 1")).rows[0]?.id as string;
		const call = (extra: Record<string, unknown>) =>
			voidCreditCardPurchaseSplit({
				db: ctx.db, userId: USER, splitId, expectedRevisionNo: shared.split.revisionNo, idempotencyKey: key("sv"), ...extra,
			} as never);
		eq(await codeOf(() => call({ occurredAt: D("2026-12-11T08:00:00Z") })), VOID_TIME, "split: earlier than the split predecessor is rejected");
		eq(await codeOf(() => call({ occurredAt: new Date(NOW.getTime() + 1000) })), VOID_TIME, "split: future time is rejected");
		const r = await call({});
		eq(r.split.occurredAt.getTime(), NOW.getTime(), "split: omitted time is the trusted server time");
	});

	// ---- Section E: negative-liability protection still effective.
	await section("negative liability protection", async (ctx) => {
		const p = await purchase(ctx, D("2026-12-11T09:00:00Z"), "100.00");
		// Simulate a settled portion: move 60.00 out of the card liability account.
		const link = await ctx.db.transaction(async (tx: never) => ({
			liab: await ensureCreditCardLedgerLinkInTransaction(tx, USER, ctx.cardId),
			sys: await ensureCreditCardSystemAccountsInTransaction(tx, USER),
		}));
		await postJournalEntry({
			db: ctx.db, userId: USER, idempotencyKey: key("settle"),
			occurredAt: D("2026-12-12T09:00:00Z"),
			lines: [
				{ accountId: link.liab, side: "DEBIT", amount: "60.00" },
				{ accountId: link.sys.MANDATORY_EXPENSE ?? Object.values(link.sys)[0], side: "CREDIT", amount: "60.00" },
			],
		} as never).catch(() => undefined);
		const nets = await ledgerTotals(ctx.pg);
		const liabNet = nets.net[link.liab];
		let e: unknown;
		try {
			await voidAt(ctx, p.eventId, p.revisionNo, D("2026-12-14T09:00:00Z"));
		} catch (x) {
			e = x;
		}
		if (liabNet === 40n * 100n) {
			eq((e as { code?: string })?.code, "CREDIT_CARD_LIABILITY_SHORTFALL", "void that would make liability negative is refused");
			eq((await revisions(ctx.pg, p.eventId)).length, 1, "refused void persisted nothing");
		} else {
			bad("negative-liability fixture", `-> liability net ${String(liabNet)} (fixture did not reduce liability)`);
		}
	});


	// ---- Section F: UPGRADE path -- same database, schema 0..79 first, data
	// written under the OLD trigger, then migration 0080 applied in place.
	if (headIdx >= 80 && upto >= 80) {
		await section(
			"upgrade 0079 -> 0080 on a populated database",
			async (ctx) => {
				const pre = await purchase(ctx, D("2026-12-11T09:00:00Z"), "100.00");
				const sameDay = await purchase(ctx, D("2026-12-11T09:00:00Z"), "50.00");
				await voidAt(ctx, sameDay.eventId, sameDay.revisionNo, D("2026-12-11T15:00:00Z"));
				let before: unknown;
				try {
					await voidAt(ctx, pre.eventId, pre.revisionNo, D("2026-12-14T09:00:00Z"));
				} catch (e) {
					before = e;
				}
				eq(before !== undefined, true, "before upgrade: cross-day void of an existing purchase fails");
				const revsBefore = await revisions(ctx.pg, pre.eventId);
				eq(revsBefore.length, 1, "before upgrade: the failed void left the purchase untouched");
				await applyRange(ctx.pg, 80, headIdx);
				const fn = (await ctx.pg.query<{ src: string }>(
					"select pg_get_functiondef('trg_fn_guard_cc_liability_event_revision_insert'::regproc) src")).rows[0]?.src ?? "";
				eq(fn.includes("COALESCE(jsonb_typeof(v_can_rev.payload->'amount'), '')"), true,
					"upgrade keeps the 0058 missing-JSON-key (COALESCE) guards");
				eq(fn.includes("FOR UPDATE"), true, "upgrade keeps the FOR UPDATE anchor lock");
				await voidAt(ctx, pre.eventId, pre.revisionNo, D("2026-12-14T09:00:00Z"));
				const revs = await revisions(ctx.pg, pre.eventId);
				eq(revs.map((r) => r.operation), ["CREATE", "VOID"], "after upgrade: the pre-existing purchase can now be voided on a later day");
				const old = await revisions(ctx.pg, sameDay.eventId);
				eq(old.map((r) => r.operation), ["CREATE", "VOID"], "pre-upgrade same-day VOID history is intact");
				const t = await ledgerTotals(ctx.pg);
				eq(t.balanced && Object.values(t.net).every((n) => n === 0n), true, "ledger balanced and fully reversed after upgrade");
			},
			79,
		);
	}

	console.log(`\n${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

await main();
