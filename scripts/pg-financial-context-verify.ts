/**
 * Dated financial context (S3) on a disposable in-memory PGlite: the end of an
 * income, the family support ceiling and transition notes, as append-only
 * chains that move no money.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-financial-context-verify.ts
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { setServerClockForTest } from "../src/credit-cards/clock.ts";
import { setDatabaseFactoryOverrideForTest } from "../src/db/client.ts";
import {
	createContextFact,
	listContextFacts,
	supportCeilingAsOf,
	updateContextFact,
	voidContextFact,
} from "../src/financial-context/service.ts";
import { createIncomeEntitlement } from "../src/income/entitlements.ts";
import {
	createIncomeReceipt,
	voidIncomeReceipt,
} from "../src/income/receipts.ts";
import { getMonthlyReferenceIncome } from "../src/income/reference.ts";
import { createIncomeSource } from "../src/income/sources.ts";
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
setServerClockForTest(() => new Date("2027-03-15T09:00:00Z"));

const USER = "11111111-aaaa-4aaa-8aaa-666666666666";
const OTHER_USER = "11111111-aaaa-4aaa-8aaa-777777777777";
for (const id of [USER, OTHER_USER]) {
	await pg.query(
		"insert into users (id, display_name, currency, timezone, auth_initialized_at) values ($1,'U','TRY','Europe/Istanbul',now())",
		[id],
	);
}
const account = (code: string, accountType: "INCOME" | "ASSET") =>
	createLedgerAccount({ db, userId: USER, code, name: code, accountType });
const incomeAccount = await account("INC", "INCOME");
const cash = await account("CASH", "ASSET");
const source = await createIncomeSource({
	db,
	userId: USER,
	code: "STIPEND",
	name: "Stipend",
	nature: "REGULAR",
	referenceMethod: "FIXED_MONTHLY",
	expectedMonthlyAmount: "100.00",
	incomeLedgerAccountId: incomeAccount.id,
	activeFrom: "2027-01-01",
	activeUntil: "2027-06-30",
});

const referenceAt = async (asOf: string) =>
	(await getMonthlyReferenceIncome({ db, userId: USER, asOf })).total;
let k = 0;
const key = () => `ctx-${++k}`;
const receiptOn = (day: string) =>
	codeOf(() =>
		createIncomeReceipt({
			db,
			userId: USER,
			sourceId: source.id,
			idempotencyKey: key(),
			receivedAt: new Date(`${day}T09:00:00Z`),
			amount: "100.00",
			destinationAccountId: cash.id,
			provenance: { type: "VERIFY", ref: key() },
		}),
	);
const journalCount = async () =>
	(await pg.query<{ n: number }>("select count(*)::int n from journal_entries"))
		.rows[0]?.n;

console.log("-- income end");
const end = {
	dimension: "INCOME_END",
	incomeSourceId: source.id,
	state: "PLANNED",
	certainty: "FORECAST",
	effectiveDate: "2027-04-30",
};
const forecast = await createContextFact(db, USER, {
	...end,
	idempotencyKey: "end-1",
});
eq(await referenceAt("2027-05-10"), "100.00", "a forecast changes no figure");
eq(
	(await createContextFact(db, USER, { ...end, idempotencyKey: "end-1" }))
		.idempotentReplay,
	true,
	"a retry replays",
);
eq(
	await codeOf(() =>
		createContextFact(db, USER, {
			...end,
			effectiveDate: "2027-05-31",
			idempotencyKey: "end-1",
		}),
	),
	"CONTEXT_IDEMPOTENCY_CONFLICT",
	"a changed retry is a conflict",
);
eq(
	await codeOf(() =>
		createContextFact(db, USER, { ...end, idempotencyKey: "end-again" }),
	),
	"CONTEXT_ALREADY_EXISTS",
	"one end per income source",
);
eq(
	await codeOf(() =>
		createContextFact(db, OTHER_USER, { ...end, idempotencyKey: "end-b" }),
	),
	"CONTEXT_NOT_FOUND",
	"another user cannot end this income",
);
const confirmed = {
	...end,
	certainty: "CONFIRMED",
	expectedRevisionNo: 1,
	idempotencyKey: "end-2",
};
await updateContextFact(db, USER, forecast.contextId, confirmed);
eq(await referenceAt("2027-04-30"), "100.00", "the last day still counts");
eq(await referenceAt("2027-05-10"), "0.00", "a confirmed end stops the income");
eq(
	await codeOf(() =>
		updateContextFact(db, USER, forecast.contextId, {
			...confirmed,
			idempotencyKey: "end-stale",
		}),
	),
	"CONTEXT_REVISION_CONFLICT",
	"a stale revision is refused",
);
eq(await receiptOn("2027-05-02"), "INCOME_INVALID_INPUT", "no receipt after the end");
eq(
	await codeOf(() =>
		createIncomeEntitlement({
			db,
			userId: USER,
			sourceId: source.id,
			periodMonth: "2027-05-01",
			amount: "100.00",
			idempotencyKey: "ent-may",
			provenance: { type: "VERIFY", ref: "ent-may" },
		}),
	),
	"INCOME_INVALID_INPUT",
	"no expected income for a month after the end",
);
eq(await receiptOn("2027-03-10"), "OK", "a receipt before the end");
eq(
	await codeOf(() =>
		updateContextFact(db, USER, forecast.contextId, {
			...confirmed,
			effectiveDate: "2027-03-01",
			expectedRevisionNo: 2,
			idempotencyKey: "end-early",
		}),
	),
	"CONTEXT_CONFLICTS_WITH_INCOME",
	"the end cannot come before money that was received",
);
eq(
	await codeOf(() =>
		updateContextFact(db, USER, forecast.contextId, {
			...confirmed,
			effectiveDate: "2026-12-31",
			expectedRevisionNo: 2,
			idempotencyKey: "end-before-start",
		}),
	),
	"CONTEXT_INVALID_INPUT",
	"the end cannot come before the start",
);
await createIncomeEntitlement({
	db,
	userId: USER,
	sourceId: source.id,
	periodMonth: "2027-04-01",
	amount: "100.00",
	idempotencyKey: "ent-april",
	provenance: { type: "VERIFY", ref: "ent-april" },
});
eq(
	await codeOf(() =>
		updateContextFact(db, USER, forecast.contextId, {
			...confirmed,
			effectiveDate: "2027-03-31",
			expectedRevisionNo: 2,
			idempotencyKey: "end-before-expected",
		}),
	),
	"CONTEXT_CONFLICTS_WITH_INCOME",
	"the end cannot come before a month with expected income",
);
// Renewed: later than the date the source was created with.
await updateContextFact(db, USER, forecast.contextId, {
	...confirmed,
	effectiveDate: "2027-09-30",
	expectedRevisionNo: 2,
	idempotencyKey: "end-3",
});
eq(await referenceAt("2027-08-10"), "100.00", "a renewal extends the income");
eq(await receiptOn("2027-07-05"), "OK", "a receipt in the renewed period");
eq(
	await codeOf(() =>
		voidContextFact(db, USER, forecast.contextId, {
			expectedRevisionNo: 3,
			idempotencyKey: "end-void",
		}),
	),
	"CONTEXT_CONFLICTS_WITH_INCOME",
	"a renewal with money in it cannot be withdrawn",
);

console.log("-- a forecast beside the confirmed end");
const maybe = await createContextFact(db, USER, {
	...end,
	effectiveDate: "2027-12-31",
	idempotencyKey: "end-maybe",
});
eq(
	await referenceAt("2027-10-10"),
	"0.00",
	"a forecast leaves the confirmed end in force",
);
eq(
	await codeOf(() =>
		updateContextFact(db, USER, maybe.contextId, {
			...confirmed,
			expectedRevisionNo: 1,
			idempotencyKey: "end-two-confirmed",
		}),
	),
	"CONTEXT_ALREADY_EXISTS",
	"an income has one confirmed end",
);
await voidContextFact(db, USER, maybe.contextId, {
	expectedRevisionNo: 1,
	idempotencyKey: "end-maybe-void",
});

console.log("-- an old request after the end moved");
const other = await createIncomeSource({
	db,
	userId: USER,
	code: "TUTOR",
	name: "Tutoring",
	nature: "REGULAR",
	referenceMethod: "FIXED_MONTHLY",
	expectedMonthlyAmount: "10.00",
	incomeLedgerAccountId: incomeAccount.id,
	activeFrom: "2027-01-01",
});
const july = {
	db,
	userId: USER,
	sourceId: other.id,
	idempotencyKey: "rcpt-july",
	receivedAt: new Date("2027-03-12T09:00:00Z"),
	amount: "10.00",
	destinationAccountId: cash.id,
	provenance: { type: "VERIFY" as const, ref: "rcpt-july" },
};
const sent = await createIncomeReceipt(july);
await voidIncomeReceipt({
	db,
	userId: USER,
	incomeReceiptId: sent.incomeReceipt.incomeReceiptId,
	expectedRevisionNo: 1,
	idempotencyKey: "rcpt-july-void",
	reasonCode: "VERIFY",
	provenance: { type: "VERIFY", ref: "rcpt-july-void" },
});
await createContextFact(db, USER, {
	...end,
	incomeSourceId: other.id,
	certainty: "CONFIRMED",
	effectiveDate: "2027-02-28",
	idempotencyKey: "end-tutor",
});
eq(
	await codeOf(() => createIncomeReceipt(july)),
	"OK",
	"the retry of an earlier receipt still replays",
);
eq(
	await codeOf(() =>
		createIncomeReceipt({
			...july,
			idempotencyKey: "rcpt-new",
			provenance: { type: "VERIFY", ref: "rcpt-new" },
		}),
	),
	"INCOME_INVALID_INPUT",
	"a new receipt after the end is still refused",
);

// An id in upper case is the same fact.
eq(
	await codeOf(() =>
		updateContextFact(db, USER, forecast.contextId.toUpperCase(), {
			...confirmed,
			effectiveDate: "2027-09-30",
			expectedRevisionNo: 3,
			idempotencyKey: "end-upper",
		}),
	),
	"OK",
	"an upper case id corrects the same fact",
);

console.log("-- support ceiling");
const money = await journalCount();
const ceiling = {
	dimension: "SUPPORT_CEILING",
	state: "ACTIVE",
	certainty: "CONFIRMED",
};
eq(await supportCeilingAsOf(db, USER, "2027-03-15"), null, "no default ceiling");
await createContextFact(db, USER, {
	...ceiling,
	effectiveDate: "2027-01-01",
	amount: "111.00",
	idempotencyKey: "c-1",
});
const later = await createContextFact(db, USER, {
	...ceiling,
	effectiveDate: "2027-09-01",
	amount: "222",
	idempotencyKey: "c-2",
});
eq(await supportCeilingAsOf(db, USER, "2027-03-15"), "111.00", "the first ceiling");
eq(await supportCeilingAsOf(db, USER, "2027-10-01"), "222.00", "the later ceiling");
await voidContextFact(db, USER, later.contextId, {
	expectedRevisionNo: 1,
	idempotencyKey: "c-void",
});
eq(
	await supportCeilingAsOf(db, USER, "2027-10-01"),
	"111.00",
	"a withdrawn ceiling leaves the earlier one",
);
for (const [name, input] of [
	["a ceiling without an amount", { effectiveDate: "2027-01-01" }],
	["a date that does not exist", { effectiveDate: "2027-02-30", amount: "1" }],
	[
		"a range that ends before it starts",
		{ effectiveDate: "2027-05-01", untilDate: "2027-04-01", amount: "1" },
	],
] as const) {
	eq(
		await codeOf(() =>
			createContextFact(db, USER, {
				...ceiling,
				...input,
				idempotencyKey: key(),
			}),
		),
		"CONTEXT_INVALID_INPUT",
		`${name} is refused`,
	);
}

console.log("-- transition note");
const note = {
	dimension: "TRANSITION",
	state: "PLANNED",
	certainty: "FORECAST",
	effectiveDate: "2027-09-01",
};
eq(
	await codeOf(() =>
		createContextFact(db, USER, { ...note, idempotencyKey: key() }),
	),
	"CONTEXT_INVALID_INPUT",
	"a transition needs a note",
);
await createContextFact(db, USER, {
	...note,
	note: "Moves to another city",
	idempotencyKey: key(),
});
const facts = (await listContextFacts(db, USER)).facts;
eq(
	facts.map((f) => f.dimension).sort(),
	["INCOME_END", "INCOME_END", "SUPPORT_CEILING", "TRANSITION"],
	"the list holds the current facts only",
);
eq((await listContextFacts(db, OTHER_USER)).facts, [], "facts are per user");
eq(await journalCount(), money, "context moves no money");

for (const [name, sql] of [
	["update", "update financial_context_revisions set note = 'x'"],
	["delete", "delete from financial_context_revisions"],
] as const) {
	const got = await pg.query(sql).then(
		() => "OK",
		(e: Error) => e.message,
	);
	eq(got.includes("immutable"), true, `the database refuses ${name}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
