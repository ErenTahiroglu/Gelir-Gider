import { and, asc, desc, eq, min, sql } from "drizzle-orm";
import { getServerNow } from "../credit-cards/clock";
import type { Database, DatabaseTransaction } from "../db/client";
import {
	historyBatches as batches,
	historyCutovers as cutovers,
	historyRowRevisions as revisions,
	historyBatchWithdrawals as withdrawals,
} from "../db/schema/history";
import {
	journalEntries,
	journalLines,
	ledgerAccounts,
} from "../db/schema/ledger";
import { FAMILY_MONEY_ACCOUNT } from "../family-consumption/family-money-read";
import {
	canonicalJsonStringify,
	computeSha256Hex,
} from "../imports/fingerprint";
import { getIstanbulCalendarDate } from "../income/calendar";
import {
	formatCentsToMoney,
	parseMoneyString,
	parsePositiveMoneyString,
} from "../ledger/money";

/**
 * History for analytics (S7): past account movements that are read and never
 * posted. A day of an account belongs to the newest active list whose coverage
 * holds it, so overlapping lists never count twice.
 */
export type HistoryErrorCode =
	| "HISTORY_INVALID_INPUT"
	| "HISTORY_NOT_FOUND"
	| "HISTORY_CUTOVER_REQUIRED"
	| "HISTORY_REVISION_CONFLICT"
	| "HISTORY_IDEMPOTENCY_CONFLICT"
	| "HISTORY_ALREADY_WITHDRAWN"
	| "HISTORY_OVERLAP_NOT_CONFIRMED";

export class HistoryError extends Error {
	constructor(
		readonly code: HistoryErrorCode,
		readonly status: 400 | 404 | 409,
	) {
		super(code);
		this.name = "HistoryError";
	}
}

const invalid = () => new HistoryError("HISTORY_INVALID_INPUT", 400);
const notFound = () => new HistoryError("HISTORY_NOT_FOUND", 404);
const conflict = (code: HistoryErrorCode) => new HistoryError(code, 409);

export const MAX_HISTORY_ROWS = 2000;
export const HISTORY_DIRECTIONS = ["OUTFLOW", "INFLOW", "TRANSFER"] as const;
type Direction = (typeof HISTORY_DIRECTIONS)[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (value: unknown) => {
	if (typeof value !== "string" || !UUID.test(value)) throw invalid();
	return value.toLowerCase();
};
const day = (value: unknown) => {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
		throw invalid();
	}
	const at = new Date(`${value}T00:00:00Z`);
	if (Number.isNaN(at.getTime()) || !at.toISOString().startsWith(value)) {
		throw invalid();
	}
	return value;
};
const text = (value: unknown, max: number) => {
	if (typeof value !== "string") throw invalid();
	const trimmed = value.trim();
	if (trimmed.length > max) throw invalid();
	return trimmed;
};
const requiredText = (value: unknown, max: number) => {
	const out = text(value, max);
	if (!out) throw invalid();
	return out;
};
const optionalText = (value: unknown, max: number) =>
	value === undefined || value === null ? null : text(value, max) || null;
const today = () => getIstanbulCalendarDate(getServerNow());

function rowFields(value: unknown) {
	const row = (value ?? {}) as Record<string, unknown>;
	const direction = row.direction as Direction;
	if (!HISTORY_DIRECTIONS.includes(direction)) throw invalid();
	let amount: string;
	try {
		amount = parsePositiveMoneyString(row.amount).normalized;
	} catch {
		throw invalid();
	}
	const occurredOn = day(row.date);
	if (occurredOn > today()) throw invalid();
	return {
		occurredOn,
		direction,
		amount,
		description: text(row.description ?? "", 200),
		category: optionalText(row.category, 64),
	};
}

/** One writer per user, so replay and revision checks cannot race. */
function write<T>(
	db: Database,
	userId: string,
	work: (tx: DatabaseTransaction) => Promise<T>,
): Promise<T> {
	return db.transaction(async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${`history:${userId}`}, 0))`,
		);
		return work(tx);
	});
}

async function ownAccount(
	tx: Database | DatabaseTransaction,
	userId: string,
	accountId: string,
) {
	const [account] = await tx
		.select()
		.from(ledgerAccounts)
		.where(
			and(eq(ledgerAccounts.id, accountId), eq(ledgerAccounts.userId, userId)),
		);
	if (!account) throw notFound();
	// Money moves through an asset or a card (liability) account.
	if (!["ASSET", "LIABILITY"].includes(account.accountType)) throw invalid();
	return account;
}

async function currentCutover(
	tx: Database | DatabaseTransaction,
	userId: string,
	accountId: string,
) {
	const [row] = await tx
		.select()
		.from(cutovers)
		.where(and(eq(cutovers.userId, userId), eq(cutovers.accountId, accountId)))
		.orderBy(desc(cutovers.revisionNo))
		.limit(1);
	return row ?? null;
}

export async function setHistoryCutover(
	db: Database,
	userId: string,
	input: {
		accountId: unknown;
		cutoverDate: unknown;
		expectedRevisionNo: unknown;
		idempotencyKey: unknown;
	},
) {
	const accountId = uuid(input.accountId);
	const cutoverDate = day(input.cutoverDate);
	const key = requiredText(input.idempotencyKey, 128);
	const expected = input.expectedRevisionNo;
	if (!Number.isInteger(expected) || (expected as number) < 0) throw invalid();
	return write(db, userId, async (tx) => {
		await ownAccount(tx, userId, accountId);
		const [replay] = await tx
			.select()
			.from(cutovers)
			.where(
				and(eq(cutovers.userId, userId), eq(cutovers.idempotencyKey, key)),
			);
		if (replay) {
			if (
				replay.accountId !== accountId ||
				replay.cutoverDate !== cutoverDate
			) {
				throw conflict("HISTORY_IDEMPOTENCY_CONFLICT");
			}
			return { revisionNo: replay.revisionNo, idempotentReplay: true };
		}
		const current = await currentCutover(tx, userId, accountId);
		if ((current?.revisionNo ?? 0) !== expected) {
			throw conflict("HISTORY_REVISION_CONFLICT");
		}
		const revisionNo = (expected as number) + 1;
		await tx.insert(cutovers).values({
			userId,
			accountId,
			revisionNo,
			cutoverDate,
			idempotencyKey: key,
		});
		return { revisionNo, idempotentReplay: false };
	});
}

/** Asset and card accounts with their cut-over, or the date to suggest. */
export async function listHistoryAccounts(db: Database, userId: string) {
	const accounts = await db
		.select()
		.from(ledgerAccounts)
		.where(eq(ledgerAccounts.userId, userId))
		.orderBy(asc(ledgerAccounts.name));
	const set = await db
		.select()
		.from(cutovers)
		.where(eq(cutovers.userId, userId))
		.orderBy(asc(cutovers.revisionNo));
	const firstEntries = await db
		.select({
			accountId: journalLines.accountId,
			first: min(journalEntries.occurredAt),
		})
		.from(journalLines)
		.innerJoin(
			journalEntries,
			eq(journalEntries.id, journalLines.journalEntryId),
		)
		.where(eq(journalEntries.userId, userId))
		.groupBy(journalLines.accountId);
	return (
		accounts
			// The debt to the family is no account of a bank.
			.filter(
				(a) =>
					["ASSET", "LIABILITY"].includes(a.accountType) &&
					a.code !== FAMILY_MONEY_ACCOUNT,
			)
			.map((account) => {
				const latest = set.filter((c) => c.accountId === account.id).at(-1);
				const first = firstEntries.find(
					(e) => e.accountId === account.id,
				)?.first;
				return {
					accountId: account.id,
					name: account.name,
					cutoverDate: latest?.cutoverDate ?? null,
					cutoverRevisionNo: latest?.revisionNo ?? 0,
					suggestedCutoverDate: first
						? getIstanbulCalendarDate(new Date(first))
						: today(),
				};
			})
	);
}

export async function addHistoryBatch(
	db: Database,
	userId: string,
	input: {
		accountId: unknown;
		coverageStart: unknown;
		coverageEnd: unknown;
		parserType: unknown;
		parserVersion: unknown;
		currency: unknown;
		fileName?: unknown;
		rows: unknown;
		/** The active lists whose days the owner agreed to replace. */
		replacesBatchIds?: unknown;
	},
) {
	const accountId = uuid(input.accountId);
	const coverageStart = day(input.coverageStart);
	const coverageEnd = day(input.coverageEnd);
	if (coverageEnd < coverageStart || coverageEnd > today()) throw invalid();
	if (input.currency !== "TRY") throw invalid();
	const parserType = requiredText(input.parserType, 64);
	const parserVersion = requiredText(input.parserVersion, 32);
	if (!Array.isArray(input.rows) || input.rows.length > MAX_HISTORY_ROWS) {
		throw invalid();
	}
	const rows = input.rows.map(rowFields);
	const confirmed = input.replacesBatchIds ?? [];
	if (!Array.isArray(confirmed)) throw invalid();
	const replaces = new Set(confirmed.map(uuid));
	if (
		rows.some((r) => r.occurredOn < coverageStart || r.occurredOn > coverageEnd)
	) {
		throw invalid();
	}
	const identityHash = await computeSha256Hex(
		canonicalJsonStringify({
			accountId,
			coverageStart,
			coverageEnd,
			parserType,
			parserVersion,
			rows,
		}),
	);
	return write(db, userId, async (tx) => {
		await ownAccount(tx, userId, accountId);
		if (!(await currentCutover(tx, userId, accountId))) {
			throw conflict("HISTORY_CUTOVER_REQUIRED");
		}
		// A retry replays. A list that a newer one has hidden is added again, so
		// that it owns its days once more.
		const active = await tx
			.select({ batch: batches })
			.from(batches)
			.leftJoin(withdrawals, eq(withdrawals.batchId, batches.id))
			.where(
				and(
					eq(batches.userId, userId),
					eq(batches.accountId, accountId),
					sql`${withdrawals.batchId} is null`,
				),
			)
			.orderBy(asc(batches.createdAt), asc(batches.id));
		const overlapping = active
			.map((r) => r.batch)
			.filter(
				(b) => b.coverageStart <= coverageEnd && coverageStart <= b.coverageEnd,
			);
		const newest = overlapping.at(-1);
		if (newest?.identityHash === identityHash) {
			return {
				batchId: newest.id,
				rowCount: rows.length,
				idempotentReplay: true,
			};
		}
		// The screen may be stale, so the server holds the confirmation.
		if (overlapping.some((b) => !replaces.has(b.id))) {
			throw conflict("HISTORY_OVERLAP_NOT_CONFIRMED");
		}
		const [batch] = await tx
			.insert(batches)
			.values({
				userId,
				accountId,
				identityHash,
				parserType,
				parserVersion,
				currency: "TRY",
				fileName: optionalText(input.fileName, 255),
				coverageStart,
				coverageEnd,
				rowCount: rows.length,
				// The order of the lists decides which one owns a day.
				createdAt: sql`clock_timestamp()`,
			})
			.returning({ id: batches.id });
		const batchId = (batch as { id: string }).id;
		for (let at = 0; at < rows.length; at += 500) {
			await tx.insert(revisions).values(
				rows.slice(at, at + 500).map((row, i) => ({
					...row,
					rowId: crypto.randomUUID(),
					userId,
					batchId,
					rowNo: at + i + 1,
					revisionNo: 1,
					operation: "STAGE",
				})),
			);
		}
		return { batchId, rowCount: rows.length, idempotentReplay: false };
	});
}

/** The lists, the withdrawn ones too, oldest first. */
export async function listHistoryBatches(db: Database, userId: string) {
	const rows = await db
		.select({ batch: batches, withdrawal: withdrawals })
		.from(batches)
		.leftJoin(withdrawals, eq(withdrawals.batchId, batches.id))
		.where(eq(batches.userId, userId))
		.orderBy(asc(batches.createdAt), asc(batches.id));
	return rows.map(({ batch, withdrawal }) => ({
		batchId: batch.id,
		accountId: batch.accountId,
		fileName: batch.fileName,
		parserType: batch.parserType,
		parserVersion: batch.parserVersion,
		coverageStart: batch.coverageStart,
		coverageEnd: batch.coverageEnd,
		rowCount: batch.rowCount,
		createdAt: batch.createdAt,
		withdrawn: withdrawal !== null,
		replacedByBatchId: withdrawal?.replacedByBatchId ?? null,
	}));
}

type Batch = Awaited<ReturnType<typeof listHistoryBatches>>[number];
type Revision = typeof revisions.$inferSelect;

/** The newest active list of the account that covers the day. */
const ownerOf = (all: Batch[], accountId: string, on: string) =>
	all
		.filter(
			(b) =>
				!b.withdrawn &&
				b.accountId === accountId &&
				b.coverageStart <= on &&
				on <= b.coverageEnd,
		)
		.at(-1)?.batchId ?? null;

/** The latest revision of every row, in list order. */
async function currentRows(
	db: Database,
	userId: string,
	batchId?: string,
): Promise<Revision[]> {
	const rows = await db
		.select()
		.from(revisions)
		.where(
			and(
				eq(revisions.userId, userId),
				batchId ? eq(revisions.batchId, batchId) : undefined,
			),
		)
		.orderBy(asc(revisions.rowNo), asc(revisions.revisionNo));
	return [...new Map(rows.map((r) => [r.rowId, r])).values()];
}

export async function listHistoryRows(
	db: Database,
	userId: string,
	batchId: string,
) {
	const id = uuid(batchId);
	const all = await listHistoryBatches(db, userId);
	const batch = all.find((b) => b.batchId === id);
	if (!batch) throw notFound();
	const accounts = await listHistoryAccounts(db, userId);
	const cutover = accounts.find(
		(a) => a.accountId === batch.accountId,
	)?.cutoverDate;
	return (await currentRows(db, userId, id)).map((r) => ({
		rowId: r.rowId,
		revisionNo: r.revisionNo,
		date: r.occurredOn,
		direction: r.direction as Direction,
		amount: r.amount,
		description: r.description,
		category: r.category,
		excluded: r.operation === "EXCLUDE",
		counted:
			r.operation !== "EXCLUDE" &&
			ownerOf(all, batch.accountId, r.occurredOn) === id &&
			(!cutover || r.occurredOn < cutover),
	}));
}

export async function reviseHistoryRow(
	db: Database,
	userId: string,
	rowId: string,
	input: Record<string, unknown>,
) {
	const id = uuid(rowId);
	const key = requiredText(input.idempotencyKey, 128);
	const expected = input.expectedRevisionNo;
	if (!Number.isInteger(expected)) throw invalid();
	const fields = rowFields(input);
	const operation = input.excluded === true ? "EXCLUDE" : "CORRECT";
	return write(db, userId, async (tx) => {
		const [replay] = await tx
			.select()
			.from(revisions)
			.where(
				and(eq(revisions.userId, userId), eq(revisions.idempotencyKey, key)),
			);
		if (replay) {
			const same =
				replay.rowId === id &&
				replay.operation === operation &&
				replay.occurredOn === fields.occurredOn &&
				replay.direction === fields.direction &&
				replay.amount === fields.amount &&
				replay.description === fields.description &&
				replay.category === fields.category;
			if (!same) throw conflict("HISTORY_IDEMPOTENCY_CONFLICT");
			return { revisionNo: replay.revisionNo, idempotentReplay: true };
		}
		const [current] = await tx
			.select()
			.from(revisions)
			.where(and(eq(revisions.userId, userId), eq(revisions.rowId, id)))
			.orderBy(desc(revisions.revisionNo))
			.limit(1);
		if (!current) throw notFound();
		const [batch] = await tx
			.select()
			.from(batches)
			.where(eq(batches.id, current.batchId));
		if (
			!batch ||
			fields.occurredOn < batch.coverageStart ||
			fields.occurredOn > batch.coverageEnd
		) {
			throw invalid();
		}
		if (current.revisionNo !== expected) {
			throw conflict("HISTORY_REVISION_CONFLICT");
		}
		const revisionNo = current.revisionNo + 1;
		await tx.insert(revisions).values({
			...fields,
			rowId: id,
			userId,
			batchId: current.batchId,
			rowNo: current.rowNo,
			revisionNo,
			operation,
			idempotencyKey: key,
		});
		return { revisionNo, idempotentReplay: false };
	});
}

export async function withdrawHistoryBatch(
	db: Database,
	userId: string,
	batchId: string,
	input: { replacedByBatchId?: unknown },
) {
	const id = uuid(batchId);
	const replacement =
		input.replacedByBatchId === undefined || input.replacedByBatchId === null
			? null
			: uuid(input.replacedByBatchId);
	if (replacement === id) throw invalid();
	return write(db, userId, async (tx) => {
		const own = await tx
			.select({ id: batches.id, withdrawal: withdrawals })
			.from(batches)
			.leftJoin(withdrawals, eq(withdrawals.batchId, batches.id))
			.where(eq(batches.userId, userId));
		const target = own.find((b) => b.id === id);
		if (!target) throw notFound();
		if (target.withdrawal) {
			if (target.withdrawal.replacedByBatchId !== replacement) {
				throw conflict("HISTORY_ALREADY_WITHDRAWN");
			}
			return { idempotentReplay: true };
		}
		if (replacement) {
			const other = own.find((b) => b.id === replacement);
			if (!other || other.withdrawal) throw invalid();
		}
		await tx
			.insert(withdrawals)
			.values({ batchId: id, userId, replacedByBatchId: replacement });
		return { idempotentReplay: false };
	});
}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
export const MAX_SUMMARY_MONTHS = 36;

const nextDay = (on: string) =>
	new Date(Date.parse(`${on}T00:00:00Z`) + 86_400_000)
		.toISOString()
		.slice(0, 10);
const monthEnd = (month: string) => {
	const [y, m] = month.split("-").map(Number) as [number, number];
	return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};

/**
 * Monthly history figures per account. UNKNOWN and LEDGER months have no
 * figure; a PARTIAL figure is a lower bound.
 */
export async function historySummary(
	db: Database,
	userId: string,
	range: { from: unknown; to: unknown },
) {
	const { from, to } = range;
	if (
		typeof from !== "string" ||
		typeof to !== "string" ||
		!MONTH.test(from) ||
		!MONTH.test(to) ||
		from > to
	) {
		throw invalid();
	}
	const months: string[] = [];
	for (let m = from; m <= to; m = nextDay(monthEnd(m)).slice(0, 7)) {
		months.push(m);
		if (months.length > MAX_SUMMARY_MONTHS) throw invalid();
	}
	const all = await listHistoryBatches(db, userId);
	const accounts = await listHistoryAccounts(db, userId);
	const rows = await currentRows(db, userId);
	const batchById = new Map(all.map((b) => [b.batchId, b]));
	const out = [];
	for (const account of accounts) {
		const cutover = account.cutoverDate;
		if (!cutover || !all.some((b) => b.accountId === account.accountId)) {
			continue;
		}
		const counted = rows.filter((r) => {
			const batch = batchById.get(r.batchId);
			return (
				batch?.accountId === account.accountId &&
				r.operation !== "EXCLUDE" &&
				r.occurredOn < cutover &&
				ownerOf(all, account.accountId, r.occurredOn) === r.batchId
			);
		});
		for (const month of months) {
			const start = `${month}-01`;
			const end = monthEnd(month);
			const base = {
				accountId: account.accountId,
				accountName: account.name,
				month,
			};
			const none = {
				outflow: null,
				inflow: null,
				transfer: null,
				categories: [],
			};
			if (start >= cutover) {
				out.push({ ...base, coverage: "LEDGER" as const, ...none });
				continue;
			}
			let days = 0;
			let covered = 0;
			for (let on = start; on <= end && on < cutover; on = nextDay(on)) {
				days++;
				if (ownerOf(all, account.accountId, on)) covered++;
			}
			if (covered === 0) {
				out.push({ ...base, coverage: "UNKNOWN" as const, ...none });
				continue;
			}
			const sums: Record<Direction, bigint> = {
				OUTFLOW: 0n,
				INFLOW: 0n,
				TRANSFER: 0n,
			};
			const categories = new Map<string | null, bigint>();
			for (const r of counted) {
				if (!r.occurredOn.startsWith(month)) continue;
				const { cents } = parseMoneyString(r.amount);
				sums[r.direction as Direction] += cents;
				if (r.direction === "OUTFLOW") {
					categories.set(
						r.category,
						(categories.get(r.category) ?? 0n) + cents,
					);
				}
			}
			out.push({
				...base,
				// The month of the cut-over has only its history side here.
				coverage:
					covered === days && end < cutover
						? ("COVERED" as const)
						: ("PARTIAL" as const),
				outflow: formatCentsToMoney(sums.OUTFLOW),
				inflow: formatCentsToMoney(sums.INFLOW),
				transfer: formatCentsToMoney(sums.TRANSFER),
				categories: [...categories].map(([category, cents]) => ({
					category,
					outflow: formatCentsToMoney(cents),
				})),
			});
		}
	}
	return out;
}
