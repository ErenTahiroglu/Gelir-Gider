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
	contextBetween,
	contextInForce,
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
import { createMidasAccount, createMidasBucket } from "../src/midas/service.ts";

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

const raised = await createContextFact(db, USER, {
	...ceiling,
	effectiveDate: "2040-01-01",
	amount: "333.00",
	idempotencyKey: key(),
});
const endCeiling = (untilDate?: string) =>
	updateContextFact(db, USER, raised.contextId, {
		...ceiling,
		state: "ENDED",
		effectiveDate: "2040-01-01",
		untilDate,
		amount: "333.00",
		expectedRevisionNo: 1,
		idempotencyKey: key(),
	});
eq(
	await codeOf(() => endCeiling()),
	"CONTEXT_INVALID_INPUT",
	"a ceiling that ends needs its last day",
);
await endCeiling("2040-06-30");
eq(
	await codeOf(() =>
		updateContextFact(db, USER, raised.contextId, {
			...ceiling,
			state: "ENDED",
			effectiveDate: "2040-01-01",
			amount: "333.00",
			expectedRevisionNo: 2,
			idempotencyKey: key(),
		}),
	),
	"CONTEXT_INVALID_INPUT",
	"and keeps it",
);
eq(
	[
		await supportCeilingAsOf(db, USER, "2040-03-31"),
		await supportCeilingAsOf(db, USER, "2040-07-01"),
	],
	["333.00", "111.00"],
	"an ended ceiling held until its last day; then the one before it",
);
await voidContextFact(db, USER, raised.contextId, {
	expectedRevisionNo: 2,
	idempotencyKey: key(),
});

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

console.log("-- place, currency and reserve");
const midas = await createMidasAccount({
	db,
	userId: USER,
	ledgerAccountId: cash.id,
});
const bucket = (code: string, bucketType: string) =>
	createMidasBucket({
		db,
		userId: USER,
		midasAccountId: midas.id,
		code,
		name: code,
		bucketType: bucketType as never,
	});
const buffer = await bucket("BUFFER", "INCOME_BUFFER");
const cardReserve = await bucket("CARD", "CREDIT_CARD_RESERVE");
const since = {
	state: "ACTIVE",
	certainty: "CONFIRMED",
	effectiveDate: "2028-01-10",
};
const add = (over: Record<string, unknown>, idempotencyKey = key()) =>
	createContextFact(db, USER, { ...since, ...over, idempotencyKey } as never);
const place = await add({ dimension: "LOCATION", note: "Izmir" });
const abroad = await add({ dimension: "CURRENCY", currencyCode: "eur" });
eq(
	[place.note, abroad.currencyCode, abroad.amount],
	["Izmir", "EUR", null],
	"a place, and the currency of daily life",
);
const reserve = await add({
	dimension: "RESERVE",
	amount: "300",
	note: "Moving costs",
	midasBucketId: buffer.id,
});
eq(
	[reserve.amount, reserve.midasBucketId],
	["300.00", buffer.id],
	"an approved reserve can name the money that holds it",
);
for (const [name, input] of [
	["a place without a name", { dimension: "LOCATION" }],
	["a currency without a code", { dimension: "CURRENCY" }],
	["a code of two letters", { dimension: "CURRENCY", currencyCode: "TL" }],
	["a code on another record", { dimension: "LOCATION", note: "x", currencyCode: "EUR" }],
	["a reserve without an amount", { dimension: "RESERVE", note: "x" }],
	["a reserve without a purpose", { dimension: "RESERVE", amount: "1" }],
	["a bucket on another record", { dimension: "LOCATION", note: "x", midasBucketId: buffer.id }],
	["a bucket that waits for a card", { dimension: "RESERVE", note: "x", amount: "1", midasBucketId: cardReserve.id }],
	["a bucket that does not exist", { dimension: "RESERVE", note: "x", amount: "1", midasBucketId: USER }],
] as const) {
	eq(await codeOf(() => add(input)), "CONTEXT_INVALID_INPUT", `${name} is refused`);
}
eq(
	await codeOf(() =>
		createContextFact(db, OTHER_USER, {
			...since,
			dimension: "RESERVE",
			amount: "1",
			note: "x",
			midasBucketId: buffer.id,
			idempotencyKey: key(),
		} as never),
	),
	"CONTEXT_INVALID_INPUT",
	"another user's bucket is refused",
);
const inForce = async (day: string) =>
	(await contextInForce(db, USER, day)).map((f) => f.dimension).sort();
eq(await inForce("2028-01-09"), [], "nothing before the start");
eq(
	await inForce("2028-01-10"),
	["CURRENCY", "LOCATION", "RESERVE"],
	"facts hold side by side from their own day",
);
await updateContextFact(db, USER, abroad.contextId, {
	...since,
	dimension: "CURRENCY",
	currencyCode: "EUR",
	untilDate: "2028-06-30",
	expectedRevisionNo: 1,
	idempotencyKey: key(),
} as never);
await updateContextFact(db, USER, place.contextId, {
	...since,
	dimension: "LOCATION",
	note: "Izmir",
	certainty: "FORECAST",
	expectedRevisionNo: 1,
	idempotencyKey: key(),
} as never);
eq(
	[await inForce("2028-06-30"), await inForce("2028-07-01")],
	[
		["CURRENCY", "RESERVE"],
		["RESERVE"],
	],
	"until their own last day; a forecast is not in force",
);
eq(
	await Promise.all(
		[
			"'CURRENCY', null, null, null",
			"'CURRENCY', null, 'eur', null",
			"'RESERVE', null, null, 'x'",
			"'LOCATION', null, 'EUR', 'x'",
		].map((values) =>
			codeOf(() =>
				pg.query(
					`insert into financial_context_revisions (context_id, user_id, revision_no, operation, state, certainty, effective_date, idempotency_key, revision_fingerprint, dimension, amount, currency_code, note)
					 values (gen_random_uuid(), $1, 1, 'CREATE', 'ACTIVE', 'CONFIRMED', '2028-01-01', gen_random_uuid()::text, 'x', ${values})`,
					[USER],
				),
			),
		),
	).then((codes) => codes.includes("OK")),
	false,
	"the database refuses the same",
);

console.log("\n== A PLAN IS NOT A FACT, AN END IS NOT A DELETION ==");
const fact = async (fields: Record<string, unknown>) =>
	createContextFact(db, USER, {
		certainty: "CONFIRMED",
		state: "ACTIVE",
		idempotencyKey: key(),
		...fields,
	} as never);
const currencies = async (from: string, to = from) =>
	(await contextBetween(db, USER, from, to)).flatMap((f) =>
		f.currencyCode ? [f.currencyCode] : [],
	);
const planned = await fact({
	dimension: "HOUSING",
	state: "PLANNED",
	effectiveDate: "2029-01-01",
	note: "move",
});
eq(
	(await inForce("2029-02-01")).includes("HOUSING"),
	false,
	"a planned fact does not come true on its day by itself",
);
await updateContextFact(db, USER, planned.contextId, {
	dimension: "HOUSING",
	state: "ENDED",
	certainty: "CONFIRMED",
	effectiveDate: "2029-01-01",
	untilDate: "2029-03-31",
	note: "move",
	expectedRevisionNo: 1,
	idempotencyKey: key(),
});
eq(
	await Promise.all(
		["2029-03-31", "2029-04-01"].map(async (day) =>
			(await inForce(day)).includes("HOUSING"),
		),
	),
	[true, false],
	"an ended fact still held until its last day",
);
eq(
	await codeOf(() =>
		fact({
			dimension: "LOCATION",
			state: "ENDED",
			effectiveDate: "2029-01-01",
			note: "Izmir",
		}),
	),
	"CONTEXT_INVALID_INPUT",
	"an ended place needs its last day",
);
await fact({
	dimension: "CURRENCY",
	currencyCode: "USD",
	effectiveDate: "2030-01-10",
});
await fact({
	dimension: "CURRENCY",
	currencyCode: "TRY",
	effectiveDate: "2030-03-10",
});
eq(
	[
		await currencies("2030-03-09"),
		await currencies("2030-03-10"),
		await currencies("2030-03-01", "2030-03-31"),
		await currencies("2030-04-01", "2030-04-30"),
	],
	[["USD"], ["TRY"], ["TRY", "USD"], ["TRY"]],
	"a later currency replaces the earlier one; a month shows both",
);

await fact({
	dimension: "CURRENCY",
	currencyCode: "EUR",
	effectiveDate: "2031-01-01",
});
await fact({
	dimension: "CURRENCY",
	currencyCode: "USD",
	state: "ENDED",
	effectiveDate: "2031-03-01",
	untilDate: "2031-03-31",
});
eq(
	[
		await currencies("2031-03-15"),
		await currencies("2031-04-01"),
		await currencies("2031-03-01", "2031-03-31"),
		await currencies("2031-03-15", "2031-04-15"),
	],
	[["USD"], ["EUR"], ["USD"], ["USD", "EUR"]],
	"a short stay replaces the currency only on its days",
);
const wrong = await fact({
	dimension: "CURRENCY",
	currencyCode: "USD",
	effectiveDate: "2032-01-10",
});
await fact({
	dimension: "CURRENCY",
	currencyCode: "TRY",
	effectiveDate: "2032-01-10",
});
await updateContextFact(db, USER, wrong.contextId, {
	dimension: "CURRENCY",
	currencyCode: "USD",
	state: "ACTIVE",
	certainty: "CONFIRMED",
	effectiveDate: "2032-01-10",
	note: "A better note",
	expectedRevisionNo: 1,
	idempotencyKey: key(),
});
eq(
	await currencies("2032-02-01"),
	["TRY"],
	"a corrected note does not make an older fact the newest",
);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
