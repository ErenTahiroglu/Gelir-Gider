import { and, desc, eq, lte, sql } from "drizzle-orm";
import { formatIstanbulPurchaseDate } from "../credit-cards/calendar";
import { getServerNow } from "../credit-cards/clock";
import type { Database, DatabaseTransaction } from "../db/client";
import { budgetV3PlanRevisions as revisions } from "../db/schema/budget-v3";
import { parseMoneyString } from "../ledger/money";

export type MonthPlanErrorCode =
	| "MONTH_PLAN_INVALID_INPUT"
	| "MONTH_PLAN_NOT_FOUND"
	| "MONTH_PLAN_MONTH_NOT_EDITABLE"
	| "MONTH_PLAN_REVISION_CONFLICT"
	| "MONTH_PLAN_IDEMPOTENCY_CONFLICT";

export class MonthPlanError extends Error {
	constructor(
		readonly code: MonthPlanErrorCode,
		readonly status: 400 | 404 | 409,
	) {
		super(code);
		this.name = "MonthPlanError";
	}
}

const invalid = () => new MonthPlanError("MONTH_PLAN_INVALID_INPUT", 400);

/** How far ahead a month can be planned. */
const MONTHS_AHEAD = 12;

type Row = typeof revisions.$inferSelect;

export interface MonthPlanView {
	month: string;
	/** A past month cannot change: a later plan could invent a surplus. */
	editable: boolean;
	/** Of the last revision, also when it removed the plan; 0 when none. */
	revisionNo: number;
	plan: {
		id: string;
		mandatoryCeiling: string;
		discretionaryCeiling: string;
	} | null;
}

const currentMonth = () =>
	formatIstanbulPurchaseDate(getServerNow()).slice(0, 7);

const monthNumber = (month: string) =>
	Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7));

const isEditable = (month: string) => {
	const ahead = monthNumber(month) - monthNumber(currentMonth());
	return ahead >= 0 && ahead <= MONTHS_AHEAD;
};

function parseMonth(month: unknown): string {
	if (
		typeof month !== "string" ||
		!/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month)
	) {
		throw invalid();
	}
	return month;
}

const viewOf = (month: string, row: Row | undefined): MonthPlanView => ({
	month,
	editable: isEditable(month),
	revisionNo: row?.revisionNo ?? 0,
	plan:
		row && row.operation !== "VOID"
			? {
					id: row.id,
					mandatoryCeiling: row.mandatoryCeiling,
					discretionaryCeiling: row.discretionaryCeiling,
				}
			: null,
});

const chainOf = (userId: string, month: string) =>
	and(eq(revisions.userId, userId), eq(revisions.periodMonth, `${month}-01`));

async function latest(
	tx: Database | DatabaseTransaction,
	userId: string,
	month: string,
): Promise<Row | undefined> {
	const [row] = await tx
		.select()
		.from(revisions)
		.where(chainOf(userId, month))
		.orderBy(desc(revisions.revisionNo))
		.limit(1);
	return row;
}

export async function getMonthPlan(
	db: Database,
	userId: string,
	month: unknown = currentMonth(),
): Promise<MonthPlanView> {
	const wanted = parseMonth(month);
	return viewOf(wanted, await latest(db, userId, wanted));
}

/** The plan in force at an instant, for reports that must not move later. */
export async function monthPlanAsOf(
	tx: DatabaseTransaction,
	userId: string,
	month: string,
	instant: Date,
) {
	const [row] = await tx
		.select()
		.from(revisions)
		.where(and(chainOf(userId, month), lte(revisions.createdAt, instant)))
		.orderBy(desc(revisions.revisionNo))
		.limit(1);
	if (!row || row.operation === "VOID") return null;
	return {
		revisionId: row.id,
		revisionNo: row.revisionNo,
		mandatoryCeiling: row.mandatoryCeiling,
		discretionaryCeiling: row.discretionaryCeiling,
	};
}

interface Target {
	month: unknown;
	expectedRevisionNo: unknown;
	idempotencyKey: string;
}

function parseTarget(input: Target) {
	const { expectedRevisionNo, idempotencyKey } = input;
	if (
		!idempotencyKey.trim() ||
		idempotencyKey.length > 128 ||
		typeof expectedRevisionNo !== "number" ||
		!Number.isInteger(expectedRevisionNo) ||
		expectedRevisionNo < 0
	) {
		throw invalid();
	}
	return { month: parseMonth(input.month), expectedRevisionNo, idempotencyKey };
}

function ceiling(value: unknown): string {
	try {
		return parseMoneyString(value).normalized;
	} catch {
		throw invalid();
	}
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

/**
 * One writer per user, replay first (a retry after the month ended must still
 * answer), then the rules of a new revision.
 */
async function write(
	db: Database,
	userId: string,
	target: ReturnType<typeof parseTarget>,
	fingerprint: string,
	next: (
		last: Row | undefined,
	) => Pick<Row, "operation" | "mandatoryCeiling" | "discretionaryCeiling">,
) {
	const { month, expectedRevisionNo, idempotencyKey } = target;
	return db.transaction(async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${`month-plan:${userId}`}, 0))`,
		);
		const [replay] = await tx
			.select()
			.from(revisions)
			.where(
				and(
					eq(revisions.userId, userId),
					eq(revisions.idempotencyKey, idempotencyKey),
				),
			);
		if (replay) {
			if (replay.revisionFingerprint !== fingerprint) {
				throw new MonthPlanError("MONTH_PLAN_IDEMPOTENCY_CONFLICT", 409);
			}
			return { ...viewOf(month, replay), idempotentReplay: true };
		}
		if (!isEditable(month)) {
			throw new MonthPlanError("MONTH_PLAN_MONTH_NOT_EDITABLE", 409);
		}
		const last = await latest(tx, userId, month);
		if ((last?.revisionNo ?? 0) !== expectedRevisionNo) {
			throw new MonthPlanError("MONTH_PLAN_REVISION_CONFLICT", 409);
		}
		const [row] = await tx
			.insert(revisions)
			.values({
				...next(last),
				userId,
				periodMonth: `${month}-01`,
				revisionNo: expectedRevisionNo + 1,
				idempotencyKey,
				revisionFingerprint: fingerprint,
			})
			.returning();
		if (!row) throw new Error("month plan insert returned no row");
		return { ...viewOf(month, row), idempotentReplay: false };
	});
}

export async function saveMonthPlan(
	db: Database,
	userId: string,
	input: Target & {
		mandatoryCeiling: unknown;
		discretionaryCeiling: unknown;
	},
) {
	const target = parseTarget(input);
	const mandatoryCeiling = ceiling(input.mandatoryCeiling);
	const discretionaryCeiling = ceiling(input.discretionaryCeiling);
	const fingerprint = await hash([
		"SAVE",
		target.month,
		target.expectedRevisionNo,
		mandatoryCeiling,
		discretionaryCeiling,
	]);
	return write(db, userId, target, fingerprint, (last) => ({
		operation: !last || last.operation === "VOID" ? "CREATE" : "UPDATE",
		mandatoryCeiling,
		discretionaryCeiling,
	}));
}

export async function voidMonthPlan(
	db: Database,
	userId: string,
	input: Target,
) {
	const target = parseTarget(input);
	const fingerprint = await hash([
		"VOID",
		target.month,
		target.expectedRevisionNo,
	]);
	return write(db, userId, target, fingerprint, (last) => {
		if (!last || last.operation === "VOID") {
			throw new MonthPlanError("MONTH_PLAN_NOT_FOUND", 404);
		}
		return {
			operation: "VOID",
			mandatoryCeiling: last.mandatoryCeiling,
			discretionaryCeiling: last.discretionaryCeiling,
		};
	});
}
