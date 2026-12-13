import { and, asc, desc, eq, sql } from "drizzle-orm";
import { formatIstanbulPurchaseDate } from "../credit-cards/calendar";
import { getServerNow } from "../credit-cards/clock";
import type { Database, DatabaseTransaction } from "../db/client";
import { familyFundedConsumptionRevisions as revisions } from "../db/schema/family-consumption";
import { spendingCategories } from "../db/schema/spending-categories";
import { parsePositiveMoneyString } from "../ledger/money";

export type FamilyConsumptionErrorCode =
	| "FAMILY_CONSUMPTION_INVALID_INPUT"
	| "FAMILY_CONSUMPTION_NOT_FOUND"
	| "FAMILY_CONSUMPTION_FUTURE_DATE"
	| "FAMILY_CONSUMPTION_BENEFICIARY_UNSUPPORTED"
	| "FAMILY_CONSUMPTION_ALREADY_VOID"
	| "FAMILY_CONSUMPTION_REVISION_CONFLICT"
	| "FAMILY_CONSUMPTION_IDEMPOTENCY_CONFLICT";

export class FamilyConsumptionError extends Error {
	constructor(
		readonly code: FamilyConsumptionErrorCode,
		readonly status: 400 | 404 | 409,
	) {
		super(code);
		this.name = "FamilyConsumptionError";
	}
}

const invalid = () =>
	new FamilyConsumptionError("FAMILY_CONSUMPTION_INVALID_INPUT", 400);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface FamilyConsumptionFields {
	purchaseDate: unknown;
	amount: unknown;
	spendingCategoryId: unknown;
	budgetCategory: unknown;
	description?: unknown;
	beneficiary: unknown;
	instrumentLabel?: unknown;
	idempotencyKey: string;
}

export interface FamilyConsumptionRecord {
	consumptionId: string;
	revisionNo: number;
	operation: string;
	purchaseDate: string;
	amount: string;
	currency: string;
	spendingCategoryId: string;
	budgetCategory: string;
	description: string | null;
	beneficiary: string;
	fundingSource: string;
	instrumentLabel: string | null;
}

type Row = typeof revisions.$inferSelect;

const toRecord = (row: Row): FamilyConsumptionRecord => ({
	consumptionId: row.consumptionId,
	revisionNo: row.revisionNo,
	operation: row.operation,
	purchaseDate: row.purchaseDate,
	amount: row.amount,
	currency: row.currency,
	spendingCategoryId: row.spendingCategoryId,
	budgetCategory: row.budgetCategory,
	description: row.description,
	beneficiary: row.beneficiary,
	fundingSource: row.fundingSource,
	instrumentLabel: row.instrumentLabel,
});

function optionalText(value: unknown, max: number): string | null {
	if (value === undefined || value === null) return null;
	if (typeof value !== "string" || value.trim().length > max) throw invalid();
	return value.trim() || null;
}

function normalize(input: FamilyConsumptionFields) {
	const { purchaseDate, amount, spendingCategoryId, budgetCategory } = input;
	if (
		typeof purchaseDate !== "string" ||
		!/^\d{4}-\d{2}-\d{2}$/.test(purchaseDate) ||
		// Rejects dates the calendar does not have, such as 30 February.
		new Date(`${purchaseDate}T00:00:00Z`).toJSON()?.slice(0, 10) !==
			purchaseDate
	) {
		throw invalid();
	}
	if (
		typeof spendingCategoryId !== "string" ||
		!UUID.test(spendingCategoryId)
	) {
		throw invalid();
	}
	if (
		budgetCategory !== "MANDATORY_EXPENSE" &&
		budgetCategory !== "DISCRETIONARY_SPEND"
	) {
		throw invalid();
	}
	if (input.beneficiary !== "SELF" && input.beneficiary !== "OTHER") {
		throw invalid();
	}
	// OPEN-3 is not decided: a purchase for another person cannot be recorded.
	if (input.beneficiary === "OTHER") {
		throw new FamilyConsumptionError(
			"FAMILY_CONSUMPTION_BENEFICIARY_UNSUPPORTED",
			400,
		);
	}
	let money: string;
	try {
		money = parsePositiveMoneyString(amount).normalized;
	} catch {
		throw invalid();
	}
	return {
		purchaseDate,
		amount: money,
		spendingCategoryId: spendingCategoryId.toLowerCase(),
		budgetCategory,
		description: optionalText(input.description, 500),
		beneficiary: input.beneficiary,
		instrumentLabel: optionalText(input.instrumentLabel, 100),
	};
}

type Fields = ReturnType<typeof normalize>;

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
			sql`select pg_advisory_xact_lock(hashtextextended(${`family-consumption:${userId}`}, 0))`,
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
		throw new FamilyConsumptionError(
			"FAMILY_CONSUMPTION_IDEMPOTENCY_CONFLICT",
			409,
		);
	}
	return { ...toRecord(row), idempotentReplay: true };
}

async function assertWritable(
	tx: DatabaseTransaction,
	userId: string,
	fields: Fields,
	keptCategoryId?: string,
) {
	if (fields.purchaseDate > formatIstanbulPurchaseDate(getServerNow())) {
		throw new FamilyConsumptionError("FAMILY_CONSUMPTION_FUTURE_DATE", 400);
	}
	const [category] = await tx
		.select({ status: spendingCategories.status })
		.from(spendingCategories)
		.where(
			and(
				eq(spendingCategories.id, fields.spendingCategoryId),
				eq(spendingCategories.userId, userId),
			),
		);
	// A correction may keep a category that was archived since.
	if (
		category?.status !== "ACTIVE" &&
		fields.spendingCategoryId !== keptCategoryId
	) {
		throw invalid();
	}
}

async function insert(
	tx: DatabaseTransaction,
	values: typeof revisions.$inferInsert,
) {
	const [row] = await tx.insert(revisions).values(values).returning();
	if (!row) throw new Error("family consumption insert returned no row");
	return { ...toRecord(row), idempotentReplay: false };
}

function assertKey(key: string) {
	if (!key.trim() || key.length > 128) throw invalid();
}

export async function createFamilyConsumption(
	db: Database,
	userId: string,
	input: FamilyConsumptionFields,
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
		await assertWritable(tx, userId, fields);
		return insert(tx, {
			...fields,
			consumptionId: crypto.randomUUID(),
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
	consumptionId: string,
	expectedRevisionNo: number,
): Promise<Row> {
	const [row] = await tx
		.select()
		.from(revisions)
		.where(
			and(
				eq(revisions.userId, userId),
				eq(revisions.consumptionId, consumptionId),
			),
		)
		.orderBy(desc(revisions.revisionNo))
		.limit(1);
	if (!row) {
		throw new FamilyConsumptionError("FAMILY_CONSUMPTION_NOT_FOUND", 404);
	}
	if (row.operation === "VOID") {
		throw new FamilyConsumptionError("FAMILY_CONSUMPTION_ALREADY_VOID", 409);
	}
	if (row.revisionNo !== expectedRevisionNo) {
		throw new FamilyConsumptionError(
			"FAMILY_CONSUMPTION_REVISION_CONFLICT",
			409,
		);
	}
	return row;
}

function assertTarget(consumptionId: string, expectedRevisionNo: number) {
	if (!UUID.test(consumptionId) || !Number.isInteger(expectedRevisionNo)) {
		throw invalid();
	}
}

export async function updateFamilyConsumption(
	db: Database,
	userId: string,
	consumptionId: string,
	input: FamilyConsumptionFields & { expectedRevisionNo: number },
) {
	assertKey(input.idempotencyKey);
	assertTarget(consumptionId, input.expectedRevisionNo);
	const fields = normalize(input);
	const revisionFingerprint = await hash([
		"UPDATE",
		consumptionId,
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
		const row = await current(
			tx,
			userId,
			consumptionId,
			input.expectedRevisionNo,
		);
		await assertWritable(tx, userId, fields, row.spendingCategoryId);
		return insert(tx, {
			...fields,
			consumptionId,
			userId,
			revisionNo: row.revisionNo + 1,
			operation: "UPDATE",
			idempotencyKey: input.idempotencyKey,
			revisionFingerprint,
		});
	});
}

export async function voidFamilyConsumption(
	db: Database,
	userId: string,
	consumptionId: string,
	input: { expectedRevisionNo: number; idempotencyKey: string },
) {
	assertKey(input.idempotencyKey);
	assertTarget(consumptionId, input.expectedRevisionNo);
	const revisionFingerprint = await hash([
		"VOID",
		consumptionId,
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
		const row = await current(
			tx,
			userId,
			consumptionId,
			input.expectedRevisionNo,
		);
		const { id: _id, createdAt: _createdAt, ...copied } = row;
		return insert(tx, {
			...copied,
			revisionNo: row.revisionNo + 1,
			operation: "VOID",
			idempotencyKey: input.idempotencyKey,
			revisionFingerprint,
		});
	});
}

/**
 * Current, not-void records. History before the first recorded date is unknown,
 * not empty, so the coverage start is stated (null: nothing is known).
 */
export async function listFamilyConsumption(db: Database, userId: string) {
	const rows = await db
		.select()
		.from(revisions)
		.where(eq(revisions.userId, userId))
		.orderBy(asc(revisions.consumptionId), asc(revisions.revisionNo));
	// The last revision of each record wins.
	const latest = new Map(rows.map((row) => [row.consumptionId, row]));
	const records = [...latest.values()]
		.filter((row) => row.operation !== "VOID")
		.sort(
			(a, b) =>
				b.purchaseDate.localeCompare(a.purchaseDate) ||
				b.createdAt.getTime() - a.createdAt.getTime(),
		)
		.map(toRecord);
	return {
		records,
		coverageStartDate: records.at(-1)?.purchaseDate ?? null,
	};
}
