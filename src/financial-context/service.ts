import { and, asc, eq, sql } from "drizzle-orm";
import type {
	Database,
	DatabaseOrTransaction,
	DatabaseTransaction,
} from "../db/client";
import { financialContextRevisions as revisions } from "../db/schema/financial-context";
import {
	incomeReceiptRevisions,
	incomeReceipts,
	incomeSources,
} from "../db/schema/income";
import {
	incomeEntitlementRevisions,
	incomeEntitlements,
} from "../db/schema/income-entitlements";
import { midasBuckets } from "../db/schema/midas";
import { getIstanbulCalendarDate } from "../income/calendar";
import { parsePositiveMoneyString } from "../ledger/money";
import { recordedBefore } from "../lib/current-revisions";
import { applies, type ContextRow, currentFacts } from "./income-end";

export type FinancialContextErrorCode =
	| "CONTEXT_INVALID_INPUT"
	| "CONTEXT_NOT_FOUND"
	| "CONTEXT_ALREADY_EXISTS"
	| "CONTEXT_ALREADY_VOID"
	| "CONTEXT_REVISION_CONFLICT"
	| "CONTEXT_IDEMPOTENCY_CONFLICT"
	| "CONTEXT_CONFLICTS_WITH_INCOME";

export class FinancialContextError extends Error {
	constructor(
		readonly code: FinancialContextErrorCode,
		readonly status: 400 | 404 | 409,
	) {
		super(code);
		this.name = "FinancialContextError";
	}
}

const invalid = () => new FinancialContextError("CONTEXT_INVALID_INPUT", 400);
const conflict = (code: FinancialContextErrorCode) =>
	new FinancialContextError(code, 409);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const CONTEXT_DIMENSIONS = [
	"INCOME_END",
	"SUPPORT_CEILING",
	"TRANSITION",
	"EDUCATION",
	"EMPLOYMENT",
	"HOUSING",
	"LOCATION",
	"CURRENCY",
	"RESERVE",
] as const;
/** These say enough without a note. */
const SELF_EXPLAINING = new Set(["INCOME_END", "SUPPORT_CEILING", "CURRENCY"]);
/**
 * Without its last day an ended fact would also vanish from the past. A new
 * ceiling fact may say that there is none from its day on.
 */
const NEEDS_LAST_DAY = new Set([
	"EDUCATION",
	"EMPLOYMENT",
	"HOUSING",
	"LOCATION",
	"CURRENCY",
	"RESERVE",
]);
const STATES = ["PLANNED", "ACTIVE", "ENDED", "UNCERTAIN"] as const;
const CERTAINTIES = ["CONFIRMED", "FORECAST"] as const;

export interface ContextFactFields {
	dimension: unknown;
	incomeSourceId?: unknown;
	state: unknown;
	certainty: unknown;
	effectiveDate: unknown;
	untilDate?: unknown;
	amount?: unknown;
	/** RESERVE: the earmarked money that already holds it. */
	midasBucketId?: unknown;
	/** CURRENCY: ISO 4217. */
	currencyCode?: unknown;
	note?: unknown;
	idempotencyKey: string;
}

const toFact = (row: ContextRow) => ({
	contextId: row.contextId,
	revisionNo: row.revisionNo,
	operation: row.operation,
	dimension: row.dimension,
	incomeSourceId: row.incomeSourceId,
	state: row.state,
	certainty: row.certainty,
	effectiveDate: row.effectiveDate,
	untilDate: row.untilDate,
	amount: row.amount,
	midasBucketId: row.midasBucketId,
	currencyCode: row.currencyCode,
	note: row.note,
});

const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T => {
	if (!allowed.includes(value as T)) throw invalid();
	return value as T;
};

function calendarDate(value: unknown): string {
	if (
		typeof value !== "string" ||
		!/^\d{4}-\d{2}-\d{2}$/.test(value) ||
		// Rejects dates the calendar does not have, such as 30 February.
		new Date(`${value}T00:00:00Z`).toJSON()?.slice(0, 10) !== value
	) {
		throw invalid();
	}
	return value;
}

const missing = (value: unknown) =>
	value === undefined || value === null || value === "";

function normalize(input: ContextFactFields) {
	const dimension = oneOf(input.dimension, CONTEXT_DIMENSIONS);
	const effectiveDate = calendarDate(input.effectiveDate);
	const untilDate = missing(input.untilDate)
		? null
		: calendarDate(input.untilDate);
	if (untilDate && (dimension === "INCOME_END" || untilDate < effectiveDate)) {
		throw invalid();
	}
	let incomeSourceId: string | null = null;
	if (dimension === "INCOME_END") {
		if (
			typeof input.incomeSourceId !== "string" ||
			!UUID.test(input.incomeSourceId)
		) {
			throw invalid();
		}
		incomeSourceId = input.incomeSourceId.toLowerCase();
	} else if (!missing(input.incomeSourceId)) {
		throw invalid();
	}
	let amount: string | null = null;
	if (dimension === "SUPPORT_CEILING" || dimension === "RESERVE") {
		try {
			amount = parsePositiveMoneyString(input.amount).normalized;
		} catch {
			throw invalid();
		}
	} else if (!missing(input.amount)) {
		throw invalid();
	}
	let currencyCode: string | null = null;
	if (dimension === "CURRENCY") {
		if (
			typeof input.currencyCode !== "string" ||
			!/^[A-Za-z]{3}$/.test(input.currencyCode)
		) {
			throw invalid();
		}
		currencyCode = input.currencyCode.toUpperCase();
	} else if (!missing(input.currencyCode)) {
		throw invalid();
	}
	let midasBucketId: string | null = null;
	if (!missing(input.midasBucketId)) {
		if (
			dimension !== "RESERVE" ||
			typeof input.midasBucketId !== "string" ||
			!UUID.test(input.midasBucketId)
		) {
			throw invalid();
		}
		midasBucketId = input.midasBucketId.toLowerCase();
	}
	if (
		!missing(input.note) &&
		(typeof input.note !== "string" || input.note.trim().length > 500)
	) {
		throw invalid();
	}
	const state = oneOf(input.state, STATES);
	// Without its last day, an ended fact would look as if it never held.
	if (state === "ENDED" && !untilDate && NEEDS_LAST_DAY.has(dimension)) {
		throw invalid();
	}
	const note = (input.note as string | undefined)?.trim() || null;
	if (!note && !SELF_EXPLAINING.has(dimension)) throw invalid();
	return {
		dimension,
		incomeSourceId,
		state,
		certainty: oneOf(input.certainty, CERTAINTIES),
		effectiveDate,
		untilDate,
		amount,
		// Left out when empty, so the fingerprint of older requests is the same.
		...(currencyCode && { currencyCode }),
		...(midasBucketId && { midasBucketId }),
		note,
	};
}

async function hash(value: unknown): Promise<string> {
	const bytes = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(JSON.stringify(value)),
	);
	return Array.from(new Uint8Array(bytes), (b) =>
		b.toString(16).padStart(2, "0"),
	).join("");
}

/** One writer per user, so replay and revision checks cannot race. */
function locked<T>(
	db: Database,
	userId: string,
	work: (tx: DatabaseTransaction) => Promise<T>,
): Promise<T> {
	return db.transaction(async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${`financial-context:${userId}`}, 0))`,
		);
		return work(tx);
	});
}

async function replayOf(
	tx: DatabaseTransaction,
	userId: string,
	idempotencyKey: string,
	fingerprint: string,
) {
	const [row] = await tx
		.select()
		.from(revisions)
		.where(
			and(
				eq(revisions.userId, userId),
				eq(revisions.idempotencyKey, idempotencyKey),
			),
		);
	if (!row) return null;
	if (row.revisionFingerprint !== fingerprint) {
		throw conflict("CONTEXT_IDEMPOTENCY_CONFLICT");
	}
	return { ...toFact(row), idempotentReplay: true };
}

/**
 * The income must stay inside the window that results from this write: no money
 * received and no income expected after the end. The source row stays locked,
 * so a receipt cannot slip in between the check and the write.
 */
async function assertIncomeEnd(
	tx: DatabaseTransaction,
	next: ContextRow,
	requested: string | null,
	confirmedEnd: string | null,
) {
	const { userId } = next;
	const incomeSourceId = next.incomeSourceId as string;
	const [source] = await tx
		.select()
		.from(incomeSources)
		.where(
			and(
				eq(incomeSources.id, incomeSourceId),
				eq(incomeSources.userId, userId),
			),
		)
		.for("update");
	if (!source) throw new FinancialContextError("CONTEXT_NOT_FOUND", 404);
	// A forecast may not come before the start either.
	if (requested && requested < source.activeFrom) throw invalid();
	const end = confirmedEnd ?? source.activeUntil;
	if (!end) return;

	const receipts = await tx
		.select({ revision: incomeReceiptRevisions })
		.from(incomeReceiptRevisions)
		.innerJoin(
			incomeReceipts,
			eq(incomeReceipts.id, incomeReceiptRevisions.incomeReceiptId),
		)
		.where(eq(incomeReceipts.sourceId, incomeSourceId))
		.orderBy(asc(incomeReceiptRevisions.revisionNo));
	const entitlements = await tx
		.select({
			periodMonth: incomeEntitlements.periodMonth,
			revision: incomeEntitlementRevisions,
		})
		.from(incomeEntitlementRevisions)
		.innerJoin(
			incomeEntitlements,
			eq(incomeEntitlements.id, incomeEntitlementRevisions.entitlementId),
		)
		.where(eq(incomeEntitlements.sourceId, incomeSourceId))
		.orderBy(asc(incomeEntitlementRevisions.revisionNo));

	const lastReceipts = new Map(
		receipts.map((r) => [r.revision.incomeReceiptId, r.revision]),
	);
	const lastEntitlements = new Map(
		entitlements.map((e) => [e.revision.entitlementId, e]),
	);
	if (
		[...lastReceipts.values()].some(
			(r) =>
				r.operation !== "VOID" && getIstanbulCalendarDate(r.occurredAt) > end,
		) ||
		[...lastEntitlements.values()].some(
			(e) => e.revision.operation !== "VOID" && e.periodMonth > end,
		)
	) {
		throw conflict("CONTEXT_CONFLICTS_WITH_INCOME");
	}
}

/**
 * The confirmed end that applies once `next` is written. An income has one
 * confirmed end and one forecast, so the date that applies is never a choice
 * between two, and a forecast does not displace it.
 */
async function confirmedEndAfter(tx: DatabaseTransaction, next: ContextRow) {
	const rows = await tx
		.select()
		.from(revisions)
		.where(
			and(
				eq(revisions.userId, next.userId),
				eq(revisions.incomeSourceId, next.incomeSourceId as string),
			),
		);
	const others = currentFacts(rows).filter(
		(row) => row.contextId !== next.contextId,
	);
	const withdrawn = next.operation === "VOID";
	if (!withdrawn && others.some((row) => row.certainty === next.certainty)) {
		throw conflict("CONTEXT_ALREADY_EXISTS");
	}
	const facts = withdrawn ? others : [...others, next];
	return facts.find(applies)?.effectiveDate ?? null;
}

async function write(
	tx: DatabaseTransaction,
	values: typeof revisions.$inferInsert,
) {
	if (values.incomeSourceId) {
		const next = { ...values, createdAt: new Date() } as ContextRow;
		const requested = next.operation === "VOID" ? null : next.effectiveDate;
		await assertIncomeEnd(
			tx,
			next,
			requested,
			await confirmedEndAfter(tx, next),
		);
	}
	if (values.midasBucketId && values.operation !== "VOID") {
		const [bucket] = await tx
			.select({ type: midasBuckets.bucketType })
			.from(midasBuckets)
			.where(
				and(
					eq(midasBuckets.id, values.midasBucketId),
					eq(midasBuckets.userId, values.userId),
				),
			);
		// Money that waits for a card is not a reserve for something else.
		if (!bucket || bucket.type === "CREDIT_CARD_RESERVE") throw invalid();
	}
	const [row] = await tx.insert(revisions).values(values).returning();
	if (!row) throw new Error("financial context insert returned no row");
	return { ...toFact(row), idempotentReplay: false };
}

function assertKey(key: string) {
	if (!key.trim() || key.length > 128) throw invalid();
}

export async function createContextFact(
	db: Database,
	userId: string,
	input: ContextFactFields,
) {
	assertKey(input.idempotencyKey);
	const fields = normalize(input);
	const revisionFingerprint = await hash(["CREATE", fields]);
	return locked(db, userId, async (tx) => {
		const replay = await replayOf(
			tx,
			userId,
			input.idempotencyKey,
			revisionFingerprint,
		);
		if (replay) return replay;
		return write(tx, {
			...fields,
			contextId: crypto.randomUUID(),
			userId,
			revisionNo: 1,
			operation: "CREATE",
			idempotencyKey: input.idempotencyKey,
			revisionFingerprint,
		});
	});
}

/** The current revision, when it may still change. */
async function current(
	tx: DatabaseTransaction,
	userId: string,
	contextId: string,
	expectedRevisionNo: number,
): Promise<ContextRow> {
	const rows = await tx
		.select()
		.from(revisions)
		.where(
			and(eq(revisions.userId, userId), eq(revisions.contextId, contextId)),
		)
		.orderBy(asc(revisions.revisionNo));
	const row = rows.at(-1);
	if (!row) throw new FinancialContextError("CONTEXT_NOT_FOUND", 404);
	if (row.operation === "VOID") throw conflict("CONTEXT_ALREADY_VOID");
	if (row.revisionNo !== expectedRevisionNo) {
		throw conflict("CONTEXT_REVISION_CONFLICT");
	}
	return row;
}

function assertTarget(contextId: string, expectedRevisionNo: number) {
	if (!UUID.test(contextId) || !Number.isInteger(expectedRevisionNo)) {
		throw invalid();
	}
}

export async function updateContextFact(
	db: Database,
	userId: string,
	contextId: string,
	input: ContextFactFields & { expectedRevisionNo: number },
) {
	assertKey(input.idempotencyKey);
	assertTarget(contextId, input.expectedRevisionNo);
	const fields = normalize(input);
	const revisionFingerprint = await hash([
		"UPDATE",
		contextId,
		input.expectedRevisionNo,
		fields,
	]);
	return locked(db, userId, async (tx) => {
		const replay = await replayOf(
			tx,
			userId,
			input.idempotencyKey,
			revisionFingerprint,
		);
		if (replay) return replay;
		const row = await current(tx, userId, contextId, input.expectedRevisionNo);
		// A correction stays the same fact about the same income.
		if (
			row.dimension !== fields.dimension ||
			row.incomeSourceId !== fields.incomeSourceId
		) {
			throw invalid();
		}
		if (
			fields.dimension === "SUPPORT_CEILING" &&
			fields.state === "ENDED" &&
			// One that only says "no ceiling from this day" stays so.
			(row.state !== "ENDED" || row.untilDate !== null) &&
			!fields.untilDate
		) {
			throw invalid();
		}
		return write(tx, {
			...fields,
			// The stored id, not the caller's spelling of it.
			contextId: row.contextId,
			userId,
			revisionNo: row.revisionNo + 1,
			operation: "UPDATE",
			idempotencyKey: input.idempotencyKey,
			revisionFingerprint,
		});
	});
}

export async function voidContextFact(
	db: Database,
	userId: string,
	contextId: string,
	input: { expectedRevisionNo: number; idempotencyKey: string },
) {
	assertKey(input.idempotencyKey);
	assertTarget(contextId, input.expectedRevisionNo);
	const revisionFingerprint = await hash([
		"VOID",
		contextId,
		input.expectedRevisionNo,
	]);
	return locked(db, userId, async (tx) => {
		const replay = await replayOf(
			tx,
			userId,
			input.idempotencyKey,
			revisionFingerprint,
		);
		if (replay) return replay;
		const row = await current(tx, userId, contextId, input.expectedRevisionNo);
		const { id: _id, createdAt: _createdAt, ...copied } = row;
		return write(tx, {
			...copied,
			revisionNo: row.revisionNo + 1,
			operation: "VOID",
			idempotencyKey: input.idempotencyKey,
			revisionFingerprint,
		});
	});
}

async function factsOf(
	db: DatabaseOrTransaction,
	userId: string,
	knownUntil?: Date,
) {
	const rows = await db
		.select()
		.from(revisions)
		.where(eq(revisions.userId, userId))
		.orderBy(asc(revisions.revisionNo));
	const written = new Map<string, number>();
	for (const row of rows) {
		if (!written.has(row.contextId)) {
			written.set(row.contextId, row.createdAt.getTime());
		}
	}
	// Of one day the newest fact comes first; a correction makes none newer.
	const age = (row: ContextRow) => written.get(row.contextId) ?? 0;
	return currentFacts(recordedBefore(rows, knownUntil)).sort(
		(a, b) => b.effectiveDate.localeCompare(a.effectiveDate) || age(b) - age(a),
	);
}

export async function listContextFacts(db: Database, userId: string) {
	return { facts: (await factsOf(db, userId)).map(toFact) };
}

const holds = (row: ContextRow, day: string) =>
	row.effectiveDate <= day && (row.untilDate === null || row.untilDate >= day);

const nextDay = (day: string) =>
	new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000)
		.toISOString()
		.slice(0, 10);

/**
 * Confirmed facts that held on some day of a window, without the income ends
 * and the support ceiling, which have readers of their own. A planned fact does
 * not come true by itself, and an ended one held until its last day. Daily life
 * has one currency at a time: a later one replaces the earlier one on its days.
 */
export async function contextReader(
	db: DatabaseOrTransaction,
	userId: string,
	knownUntil?: Date,
) {
	const facts = (await factsOf(db, userId, knownUntil)).filter(
		(row) =>
			row.dimension !== "INCOME_END" &&
			row.dimension !== "SUPPORT_CEILING" &&
			applies(row) &&
			(row.state === "ACTIVE" ||
				(row.state === "ENDED" && row.untilDate !== null)),
	);
	const currencies = facts.filter((row) => row.dimension === "CURRENCY");
	const replaced = (row: ContextRow, from: string, to: string) => {
		// Newest first, so the ones before it in the list can replace it.
		const newer = currencies.slice(0, Math.max(currencies.indexOf(row), 0));
		const last = row.untilDate && row.untilDate < to ? row.untilDate : to;
		let day = row.effectiveDate > from ? row.effectiveDate : from;
		while (day <= last) {
			const other = newer.find((fact) => holds(fact, day));
			if (!other) return false;
			if (other.untilDate === null) return true;
			day = nextDay(other.untilDate);
		}
		return true;
	};
	return (from: string, to = from) =>
		facts.filter(
			(row) =>
				row.effectiveDate <= to &&
				(row.untilDate === null || row.untilDate >= from) &&
				!replaced(row, from, to),
		);
}

export const contextBetween = async (
	db: DatabaseOrTransaction,
	userId: string,
	from: string,
	to: string,
	knownUntil?: Date,
) => (await contextReader(db, userId, knownUntil))(from, to);

export const contextInForce = (
	db: DatabaseOrTransaction,
	userId: string,
	day: string,
	knownUntil?: Date,
) => contextBetween(db, userId, day, day, knownUntil);

/** Planned facts whose day has come: only the owner knows if they came true. */
export async function dueFacts(
	db: DatabaseOrTransaction,
	userId: string,
	today: string,
) {
	return (await factsOf(db, userId)).filter(
		(row) =>
			row.state === "PLANNED" &&
			row.effectiveDate <= today &&
			row.dimension !== "INCOME_END" &&
			row.dimension !== "SUPPORT_CEILING" &&
			row.dimension !== "RESERVE",
	);
}

/**
 * Confirmed reserves that hold today or start by the last day, also the
 * planned ones: that money is spoken for before the next income comes.
 */
export async function reservesUntil(
	db: DatabaseOrTransaction,
	userId: string,
	today: string,
	lastDay: string,
) {
	return (await factsOf(db, userId)).flatMap((row) =>
		row.dimension === "RESERVE" &&
		row.amount !== null &&
		applies(row) &&
		row.state !== "ENDED" &&
		row.effectiveDate <= lastDay &&
		(row.untilDate === null || row.untilDate >= today)
			? [
					{
						id: row.id,
						amount: row.amount,
						midasBucketId: row.midasBucketId,
						untilDate: row.untilDate,
					},
				]
			: [],
	);
}

/** The confirmed family support ceiling on a day; null when none is stated. */
export async function supportCeilingAsOf(
	db: Database,
	userId: string,
	day: string,
	knownUntil?: Date,
): Promise<string | null> {
	return (
		(await supportCeilingFactAsOf(db, userId, day, knownUntil))?.amount ?? null
	);
}

const ceilingOn = (facts: ContextRow[], day: string) => {
	const fact = facts.find(
		(row) =>
			row.dimension === "SUPPORT_CEILING" && applies(row) && holds(row, day),
	);
	// A new fact that says "ended" states that there is no ceiling; one that got
	// its last day later held until then.
	return fact && (fact.state !== "ENDED" || fact.untilDate !== null)
		? fact
		: undefined;
};

/** The ceiling in force on a day, with the revision a report can point to. */
export async function supportCeilingFactAsOf(
	db: Database,
	userId: string,
	day: string,
	knownUntil?: Date,
) {
	const fact = ceilingOn(await factsOf(db, userId, knownUntil), day);
	return fact?.amount ? { id: fact.id, amount: fact.amount } : null;
}

/**
 * The ceiling of a window: the one of its last day, or else the last one that
 * held on some day of it. `changed` when not every day had the same ceiling.
 */
export async function supportCeilingBetween(
	db: Database,
	userId: string,
	from: string,
	to: string,
	knownUntil?: Date,
) {
	const facts = await factsOf(db, userId, knownUntil);
	const days = new Set([from, to]);
	for (const row of facts) {
		if (row.dimension !== "SUPPORT_CEILING") continue;
		if (row.effectiveDate > from && row.effectiveDate <= to) {
			days.add(row.effectiveDate);
		}
		if (row.untilDate && row.untilDate >= from && row.untilDate < to) {
			days.add(nextDay(row.untilDate));
		}
	}
	const held = [...days].sort().map((day) => ceilingOn(facts, day));
	const fact = held.filter((row) => row !== undefined).at(-1);
	return {
		fact: fact?.amount ? { id: fact.id, amount: fact.amount } : null,
		/** It still holds on the last day. */
		inForce: held.at(-1) !== undefined,
		changed: new Set(held.map((row) => row?.amount)).size > 1,
	};
}
