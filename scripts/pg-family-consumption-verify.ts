/**
 * Direct family-funded consumption (DEC-7, A-7) on a disposable in-memory
 * PGlite: an append-only record that states consumption and in-kind family
 * support and has no cash, liability or ledger effect.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-family-consumption-verify.ts
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { setServerClockForTest } from "../src/credit-cards/clock.ts";
import {
	createFamilyConsumption,
	listFamilyConsumption,
	updateFamilyConsumption,
	voidFamilyConsumption,
} from "../src/family-consumption/service.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migDir = path.join(root, "migrations");

let pass = 0;
let fail = 0;
const check = (cond: boolean, name: string, extra = "") => {
	if (cond) pass++;
	else fail++;
	console.log(`  ${cond ? "✓" : "✗"} ${name}${extra ? ` ${extra}` : ""}`);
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
) as { entries: { idx: number; tag: string }[] };

const pg = new PGlite();
await pg.query("SET timezone='UTC'");
async function applyRange(from: number, to: number) {
	for (const entry of journal.entries) {
		if (entry.idx < from || entry.idx > to) continue;
		const raw = readFileSync(path.join(migDir, `${entry.tag}.sql`), "utf8");
		for (const chunk of raw.split(/-->\s*statement-breakpoint/)) {
			if (chunk.trim()) await pg.exec(chunk.trim());
		}
	}
}

// Upgrade path: data exists at 0080, then the new migration is applied.
await applyRange(0, 80);
await pg.query(
	"ALTER TABLE users DROP CONSTRAINT IF EXISTS users_singleton_key_check",
);
await pg.query(
	"ALTER TABLE users DROP CONSTRAINT IF EXISTS users_singleton_key_unique",
);
const USER = "11111111-aaaa-4aaa-8aaa-333333333333";
const OTHER_USER = "11111111-aaaa-4aaa-8aaa-444444444444";
for (const id of [USER, OTHER_USER]) {
	await pg.query(
		"insert into users (id, display_name, currency, timezone, auth_initialized_at) values ($1,'U','TRY','Europe/Istanbul',now())",
		[id],
	);
}
const category = async (userId: string, name: string, status = "ACTIVE") =>
	(
		await pg.query<{ id: string }>(
			"insert into spending_categories (user_id, name, default_budget_category, status) values ($1,$2,'ASK',$3) returning id",
			[userId, name, status],
		)
	).rows[0]?.id as string;
const MARKET = await category(USER, "Market");
const ARCHIVED = await category(USER, "Old", "ARCHIVED");
const FOREIGN = await category(OTHER_USER, "Market");
await applyRange(81, 9999);

// biome-ignore lint/suspicious/noExplicitAny: cross-driver drizzle client
const db = drizzle(pg as any) as any;

// 15 June, 00:30 in Istanbul; still 14 June in UTC.
setServerClockForTest(() => new Date("2026-06-14T21:30:00Z"));

/** Every table that must not move when a record is written. */
const UNTOUCHED = [
	"journal_entries",
	"journal_lines",
	"canonical_transactions",
	"transaction_revisions",
	"ledger_accounts",
	"credit_card_liability_events",
	"spending_category_assignments",
	"monthly_budget_plans",
	"monthly_budget_plan_revisions",
	"budget_v2_checkpoint_requests",
	"budget_v2_checkpoint_snapshots",
	"month_closes",
];
const fingerprint = async () => {
	const out: string[] = [];
	for (const table of UNTOUCHED) {
		const r = await pg.query<{ f: string }>(
			`select coalesce(md5(string_agg(t::text, ',' order by t::text)),'') f from ${table} t`,
		);
		out.push(r.rows[0]?.f ?? "?");
	}
	return out.join();
};
const rows = async () =>
	(
		await pg.query<{ n: number }>(
			"select count(*)::int n from family_funded_consumption_revisions",
		)
	).rows[0]?.n ?? -1;

const before = await fingerprint();
const fields = {
	purchaseDate: "2026-06-15",
	amount: "250.50",
	spendingCategoryId: MARKET,
	budgetCategory: "MANDATORY_EXPENSE",
	description: "Weekly shop",
	beneficiary: "SELF",
	instrumentLabel: "Family card",
};
let seq = 0;
const key = () => `fam-${++seq}`;
const create = (over: Record<string, unknown> = {}, idempotencyKey = key()) =>
	createFamilyConsumption(db, USER, { ...fields, ...over, idempotencyKey });

const empty = await listFamilyConsumption(db, USER);
check(
	empty.records.length === 0 && empty.coverageStartDate === null,
	"no records: coverage is unknown",
);

const firstKey = key();
const first = await create({}, firstKey);
check(
	first.revisionNo === 1 && !first.idempotentReplay,
	"today in Istanbul is accepted",
);
check(
	first.amount === "250.50" && first.currency === "TRY",
	"amount and currency",
);
check(first.fundingSource === "FAMILY_DIRECT", "funding source is fixed");

const replay = await create({}, firstKey);
check(
	replay.idempotentReplay && replay.consumptionId === first.consumptionId,
	"same key and fields replay",
);
check((await rows()) === 1, "a replay writes nothing");
check(
	(await codeOf(() => create({ amount: "9.00" }, firstKey))) ===
		"FAMILY_CONSUMPTION_IDEMPOTENCY_CONFLICT",
	"same key with other fields is refused",
);

const refused: Array<[string, Record<string, unknown>, string]> = [
	[
		"tomorrow",
		{ purchaseDate: "2026-06-16" },
		"FAMILY_CONSUMPTION_FUTURE_DATE",
	],
	[
		"not a calendar date",
		{ purchaseDate: "2026-02-30" },
		"FAMILY_CONSUMPTION_INVALID_INPUT",
	],
	["zero", { amount: "0.00" }, "FAMILY_CONSUMPTION_INVALID_INPUT"],
	[
		"purchase for another person (OPEN-3)",
		{ beneficiary: "OTHER" },
		"FAMILY_CONSUMPTION_BENEFICIARY_UNSUPPORTED",
	],
	[
		"unclassified budget category",
		{ budgetCategory: "ASK" },
		"FAMILY_CONSUMPTION_INVALID_INPUT",
	],
	[
		"archived category",
		{ spendingCategoryId: ARCHIVED },
		"FAMILY_CONSUMPTION_INVALID_INPUT",
	],
	[
		"another user's category",
		{ spendingCategoryId: FOREIGN },
		"FAMILY_CONSUMPTION_INVALID_INPUT",
	],
];
for (const [name, over, code] of refused) {
	const got = await codeOf(() => create(over));
	check(got === code, `refused: ${name}`, got);
}
check((await rows()) === 1, "refusals write nothing");

const update = (expectedRevisionNo: number, over = {}, idempotencyKey = key()) =>
	updateFamilyConsumption(db, USER, first.consumptionId, {
		...fields,
		...over,
		expectedRevisionNo,
		idempotencyKey,
	});
const updated = await update(1, { amount: "260.00" });
check(updated.revisionNo === 2 && updated.amount === "260.00", "update");
check(
	(await codeOf(() => update(1, { amount: "1.00" }))) ===
		"FAMILY_CONSUMPTION_REVISION_CONFLICT",
	"a stale revision is refused",
);
check(
	(await codeOf(() =>
		updateFamilyConsumption(db, OTHER_USER, first.consumptionId, {
			...fields,
			spendingCategoryId: FOREIGN,
			expectedRevisionNo: 2,
			idempotencyKey: key(),
		}),
	)) === "FAMILY_CONSUMPTION_NOT_FOUND",
	"another user cannot reach the record",
);

await create({ purchaseDate: "2026-05-02", amount: "10.00" });
const listed = await listFamilyConsumption(db, USER);
check(
	listed.records.length === 2 &&
		listed.records[0]?.amount === "260.00" &&
		listed.coverageStartDate === "2026-05-02",
	"list: latest revision, newest date first, coverage from the first record",
);

const voidKey = key();
const voided = await voidFamilyConsumption(db, USER, first.consumptionId, {
	expectedRevisionNo: 2,
	idempotencyKey: voidKey,
});
check(voided.operation === "VOID" && voided.revisionNo === 3, "void");
check(
	(
		await voidFamilyConsumption(db, USER, first.consumptionId, {
			expectedRevisionNo: 2,
			idempotencyKey: voidKey,
		})
	).idempotentReplay,
	"void replays",
);
check(
	(await codeOf(() => update(3))) === "FAMILY_CONSUMPTION_ALREADY_VOID",
	"a void record cannot change",
);
check(
	(await listFamilyConsumption(db, USER)).records.length === 1,
	"a void record leaves the list",
);

// A record keeps its category after the category is archived.
const open = (await listFamilyConsumption(db, USER)).records[0];
const openId = open?.consumptionId as string;
await pg.query(
	"update spending_categories set status='ARCHIVED' where id=$1",
	[MARKET],
);
const corrected = await codeOf(() =>
	updateFamilyConsumption(db, USER, openId, {
		...fields,
		purchaseDate: "2026-05-02",
		amount: "11.00",
		expectedRevisionNo: 1,
		idempotencyKey: key(),
	}),
);
check(corrected === "OK", "correct a record under its archived category", corrected);
check(
	(await codeOf(() => create())) === "FAMILY_CONSUMPTION_INVALID_INPUT",
	"an archived category takes no new record",
);

check((await fingerprint()) === before, "no ledger, liability or V2 effect");

const copy = (revisionNo: number, key: string, where: string) =>
	`insert into family_funded_consumption_revisions (consumption_id,user_id,revision_no,operation,purchase_date,amount,spending_category_id,budget_category,beneficiary,idempotency_key,revision_fingerprint)
	 select consumption_id,user_id,${revisionNo},'UPDATE',purchase_date,amount,spending_category_id,budget_category,beneficiary,'${key}',revision_fingerprint
	 from family_funded_consumption_revisions where ${where}`;
for (const [name, sql, reason] of [
	["update", "update family_funded_consumption_revisions set amount = 1", "immutable"],
	["delete", "delete from family_funded_consumption_revisions", "immutable"],
	["a revision after VOID", copy(4, "raw-1", "operation='VOID'"), "invalid family consumption revision 4"],
	[
		"a skipped revision number",
		copy(9, "raw-2", `consumption_id='${openId}' and revision_no=2`),
		"invalid family consumption revision 9 after 2",
	],
] as const) {
	// The message, so that a refusal for another reason does not count.
	const got = await pg.query(sql).then(
		() => "OK",
		(e: Error) => e.message,
	);
	check(got.includes(reason), `the database refuses ${name}`, got);
}

setServerClockForTest(null);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
