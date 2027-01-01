/**
 * Verified installment rows of a card purchase (S6). The full purchase is
 * already card debt; the rows only say when the bank bills it. No money moves.
 */
import { and, desc, eq, gt, inArray, or, sql } from "drizzle-orm";
import { computeDueDate, computeStatementDate } from "../credit-cards/calendar";
import type { Database, DatabaseTransaction } from "../db/client";
import {
	creditCardRevisions,
	creditCardStatementRevisions,
	creditCardStatements,
	creditCardLiabilityEventRevisions as purchaseRevisions,
	creditCardLiabilityEvents as purchases,
	creditCardInstallmentRevisions as schedules,
} from "../db/schema";
import { formatCentsToMoney, parseMoneyString } from "../ledger/money";
import { currentRevisions } from "../lib/current-revisions";
import { refundedToCard, refundsOf } from "../refunds/read";

export const MAX_INSTALLMENT_ROWS = 60;

export class InstallmentError extends Error {
	constructor(
		readonly code:
			| "INSTALLMENT_INVALID_INPUT"
			| "INSTALLMENT_NOT_FOUND"
			| "INSTALLMENT_PURCHASE_VOID"
			| "INSTALLMENT_REVISION_CONFLICT"
			| "INSTALLMENT_IDEMPOTENCY_CONFLICT",
		readonly status: 400 | 404 | 409,
	) {
		super(code);
		this.name = "InstallmentError";
	}
}

export interface InstallmentRow {
	dueDate: string;
	amount: string;
}
export type InstallmentState = "NONE" | "PARTIAL" | "COMPLETE" | "STALE";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const invalid = () => new InstallmentError("INSTALLMENT_INVALID_INPUT", 400);
const uuid = (value: unknown) => {
	if (typeof value !== "string" || !UUID.test(value)) throw invalid();
	return value.toLowerCase();
};
const cents = (value: string) => parseMoneyString(value).cents;

/** Rows in date order, one per day, each with a real day and money above zero. */
function checkedRows(value: unknown): InstallmentRow[] {
	if (!Array.isArray(value) || value.length > MAX_INSTALLMENT_ROWS) {
		throw invalid();
	}
	const rows = value.map((row: unknown) => {
		const { dueDate, amount } = (row ?? {}) as Record<string, unknown>;
		if (
			typeof dueDate !== "string" ||
			!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) ||
			Number.isNaN(Date.parse(`${dueDate}T00:00:00Z`)) ||
			new Date(`${dueDate}T00:00:00Z`).toISOString().slice(0, 10) !== dueDate ||
			typeof amount !== "string"
		) {
			throw invalid();
		}
		let parsed: ReturnType<typeof parseMoneyString>;
		try {
			parsed = parseMoneyString(amount);
		} catch {
			throw invalid();
		}
		if (parsed.cents <= 0n) throw invalid();
		return { dueDate, amount: parsed.normalized };
	});
	if (new Set(rows.map((r) => r.dueDate)).size !== rows.length) throw invalid();
	return rows.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
}

interface Purchase {
	id: string;
	operation: string;
	/** What the bank still bills: without what was refunded to the card. */
	amount: string;
	purchaseDate: string;
}
type Schedule = typeof schedules.$inferSelect;

const stateOf = (
	schedule: Schedule | undefined,
	purchase: Purchase,
): InstallmentState => {
	const first = schedule?.rows[0];
	if (!schedule || !first) return "NONE";
	if (
		purchase.operation === "VOID" ||
		cents(purchase.amount) !== cents(schedule.purchaseAmount) ||
		purchase.purchaseDate > first.dueDate
	) {
		return "STALE";
	}
	const total = schedule.rows.reduce((sum, r) => sum + cents(r.amount), 0n);
	return total === cents(purchase.amount) ? "COMPLETE" : "PARTIAL";
};

async function ownedPurchase(
	tx: DatabaseTransaction,
	userId: string,
	eventId: string,
) {
	const [purchase] = await tx
		.select({
			id: purchaseRevisions.id,
			operation: purchaseRevisions.operation,
			amount: purchaseRevisions.amount,
			purchaseDate: purchaseRevisions.purchaseDate,
		})
		.from(purchaseRevisions)
		.innerJoin(purchases, eq(purchases.id, purchaseRevisions.eventId))
		.where(
			and(
				eq(purchases.id, eventId),
				eq(purchases.userId, userId),
				eq(purchases.eventType, "PURCHASE"),
			),
		)
		.orderBy(desc(purchaseRevisions.revisionNo))
		.limit(1);
	if (!purchase) throw new InstallmentError("INSTALLMENT_NOT_FOUND", 404);
	const refunded = refundedToCard(await refundsOf(tx, userId)).get(eventId);
	return {
		...purchase,
		amount: formatCentsToMoney(cents(purchase.amount) - (refunded ?? 0n)),
	} as Purchase;
}

const latestSchedule = async (tx: DatabaseTransaction, eventId: string) =>
	(
		await tx
			.select()
			.from(schedules)
			.where(eq(schedules.purchaseEventId, eventId))
			.orderBy(desc(schedules.revisionNo))
			.limit(1)
	)[0];

export async function getInstallmentSchedule(
	db: Database,
	userId: string,
	purchaseEventId: string,
) {
	const eventId = uuid(purchaseEventId);
	return db.transaction(async (tx) => {
		const purchase = await ownedPurchase(tx, userId, eventId);
		const schedule = await latestSchedule(tx, eventId);
		return {
			revisionNo: schedule?.revisionNo ?? 0,
			rows: schedule?.rows ?? [],
			state: stateOf(schedule, purchase),
			purchaseAmount: purchase.amount,
			purchaseVoid: purchase.operation === "VOID",
		};
	});
}

export async function saveInstallmentSchedule(
	db: Database,
	userId: string,
	input: {
		purchaseEventId: unknown;
		rows: unknown;
		expectedRevisionNo: unknown;
		idempotencyKey: string;
	},
) {
	const eventId = uuid(input.purchaseEventId);
	const rows = checkedRows(input.rows);
	const expected = input.expectedRevisionNo;
	if (!Number.isSafeInteger(expected)) throw invalid();
	const key = input.idempotencyKey?.trim();
	if (!key || key.length > 128) throw invalid();

	return db.transaction(async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${`installments:${userId}`}, 0))`,
		);
		const [replay] = await tx
			.select()
			.from(schedules)
			.where(
				and(eq(schedules.userId, userId), eq(schedules.idempotencyKey, key)),
			);
		if (replay) {
			if (
				replay.purchaseEventId !== eventId ||
				replay.revisionNo !== (expected as number) + 1 ||
				JSON.stringify(replay.rows.map((r) => [r.dueDate, r.amount])) !==
					JSON.stringify(rows.map((r) => [r.dueDate, r.amount]))
			) {
				throw new InstallmentError("INSTALLMENT_IDEMPOTENCY_CONFLICT", 409);
			}
			return { revisionNo: replay.revisionNo, idempotentReplay: true };
		}
		// The lock of a purchase edit or cancel, so neither slips in between.
		await tx
			.select({ id: purchases.id })
			.from(purchases)
			.where(and(eq(purchases.id, eventId), eq(purchases.userId, userId)))
			.for("update");
		const purchase = await ownedPurchase(tx, userId, eventId);
		if (purchase.operation === "VOID") {
			throw new InstallmentError("INSTALLMENT_PURCHASE_VOID", 409);
		}
		const revisionNo = (await latestSchedule(tx, eventId))?.revisionNo ?? 0;
		if (revisionNo !== expected) {
			throw new InstallmentError("INSTALLMENT_REVISION_CONFLICT", 409);
		}
		const total = rows.reduce((sum, r) => sum + cents(r.amount), 0n);
		if (
			total > cents(purchase.amount) ||
			rows.some((r) => r.dueDate < purchase.purchaseDate)
		) {
			throw invalid();
		}
		await tx.insert(schedules).values({
			userId,
			purchaseEventId: eventId,
			revisionNo: revisionNo + 1,
			purchaseRevisionId: purchase.id,
			purchaseAmount: purchase.amount,
			purchaseDate: purchase.purchaseDate,
			rows,
			idempotencyKey: key,
		});
		return { revisionNo: revisionNo + 1, idempotentReplay: false };
	});
}

/** A bank may move a due date over a weekend or a holiday. */
const SAME_BILL_DAYS = 7;
const daysApart = (a: string, b: string) =>
	Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;

const istanbulDay = (at: Date) =>
	new Date(at.getTime() + 3 * 3_600_000).toISOString().slice(0, 10);

/** A statement that is not void has billed what is due at about its date. */
async function billedCheck(tx: DatabaseTransaction, userId: string) {
	const statements = currentRevisions(
		await tx
			.select({
				id: creditCardStatementRevisions.statementId,
				cardId: creditCardStatements.creditCardId,
				revisionNo: creditCardStatementRevisions.revisionNo,
				operation: creditCardStatementRevisions.operation,
				status: creditCardStatementRevisions.status,
				dueDate: creditCardStatementRevisions.dueDate,
			})
			.from(creditCardStatementRevisions)
			.innerJoin(
				creditCardStatements,
				eq(creditCardStatements.id, creditCardStatementRevisions.statementId),
			)
			.where(eq(creditCardStatements.userId, userId)),
		(row) => row.id,
	).filter((s) => s.status !== "VOID");
	return (cardId: string, dueDate: string) =>
		statements.some(
			(s) =>
				s.cardId === cardId && daysApart(s.dueDate, dueDate) <= SAME_BILL_DAYS,
		);
}

type PassedCycle = { close: string; due: string };

/**
 * Estimates, from each card's statement and due days, when debt that is on no
 * statement falls due: the first due date from today on that no statement
 * covers, and the latest cycle whose due date already passed without one.
 */
export async function nextUnbilledDueDates(
	tx: DatabaseTransaction,
	userId: string,
	today: string,
): Promise<Map<string, { due: string; passed: PassedCycle | null }>> {
	const billed = await billedCheck(tx, userId);
	const days = new Map<string, { statementDay: number; dueDay: number }>();
	for (const row of await tx
		.select()
		.from(creditCardRevisions)
		.where(eq(creditCardRevisions.userId, userId))
		.orderBy(creditCardRevisions.revisionNo)) {
		days.set(row.creditCardId, row);
	}
	const [year, month] = today.split("-").map(Number) as [number, number];
	const next = new Map<string, { due: string; passed: PassedCycle | null }>();
	for (const [cardId, card] of days) {
		let passed: PassedCycle | null = null;
		// Earlier cycles first: one of them may have passed its due date.
		for (let step = -2; step < 12 && !next.has(cardId); step++) {
			const cycle = new Date(Date.UTC(year, month - 1 + step, 1));
			const close = computeStatementDate(
				cycle.getUTCFullYear(),
				cycle.getUTCMonth() + 1,
				card.statementDay,
			);
			const due = computeDueDate(close, card.dueDay);
			if (due < today) {
				passed = billed(cardId, due) ? null : { close, due };
			} else if (!billed(cardId, due)) {
				next.set(cardId, { due, passed });
			}
		}
	}
	return next;
}

/**
 * What the known rows say falls due, not yet on a statement. A breakdown of
 * card debt: it must never be added to or subtracted from that debt again, and
 * it is never more than the debt of the card that is not on a statement.
 */
export async function upcomingInstallments(
	tx: DatabaseTransaction,
	userId: string,
	today: string,
	unbilledByCard: Map<string, bigint>,
) {
	const history = await tx
		.select({
			eventId: purchases.id,
			cardId: purchases.creditCardId,
			type: purchases.eventType,
			revisionNo: purchaseRevisions.revisionNo,
			id: purchaseRevisions.id,
			operation: purchaseRevisions.operation,
			amount: purchaseRevisions.amount,
			purchaseDate: purchaseRevisions.purchaseDate,
			installmentCount: purchaseRevisions.installmentCount,
			occurredAt: purchaseRevisions.occurredAt,
		})
		.from(purchaseRevisions)
		.innerJoin(purchases, eq(purchases.id, purchaseRevisions.eventId))
		.where(
			and(
				eq(purchases.userId, userId),
				// Older purchases in one part, without saved rows, change nothing
				// here: the oldest cycle that is asked for closed 3 months ago.
				or(
					eq(purchases.eventType, "OPENING_BALANCE"),
					inArray(
						purchases.id,
						tx
							.select({ id: purchaseRevisions.eventId })
							.from(purchaseRevisions)
							.where(
								or(
									gt(purchaseRevisions.installmentCount, 1),
									gt(purchaseRevisions.purchaseDate, sql`${today}::date - 150`),
								),
							),
					),
					inArray(
						purchases.id,
						tx
							.select({ id: schedules.purchaseEventId })
							.from(schedules)
							.where(eq(schedules.userId, userId)),
					),
				),
			),
		);
	const refunded = refundedToCard(await refundsOf(tx, userId));
	const events = currentRevisions(history, (row) => row.eventId).map((e) => ({
		...e,
		amount: formatCentsToMoney(
			cents(e.amount) - (refunded.get(e.eventId) ?? 0n),
		),
	}));
	const latest = new Map<string, Schedule>();
	for (const row of await tx
		.select()
		.from(schedules)
		.where(eq(schedules.userId, userId))
		.orderBy(schedules.revisionNo)) {
		latest.set(row.purchaseEventId, row);
	}
	const billed = await billedCheck(tx, userId);

	const reasons = new Set<string>();
	const rows: Array<InstallmentRow & { cardId: string; eventId: string }> = [];
	for (const event of events) {
		if (event.type === "OPENING_BALANCE") {
			reasons.add("OPENING_BALANCE_WITHOUT_ROWS");
			continue;
		}
		// Nothing of it will be billed.
		if (cents(event.amount) === 0n) continue;
		const schedule = latest.get(event.eventId);
		const state = stateOf(schedule, event as Purchase);
		// Saved rows that do not cover the purchase are a known gap too.
		const expected = (event.installmentCount ?? 1) > 1 || state !== "NONE";
		if (expected && state !== "COMPLETE") {
			reasons.add("INSTALLMENTS_MISSING");
		}
		if (!schedule || state === "STALE") continue;
		rows.push(
			...schedule.rows
				.filter((r) => r.dueDate >= today && !billed(event.cardId, r.dueDate))
				.map((r) => ({
					...r,
					cardId: event.cardId,
					eventId: event.eventId,
				})),
		);
	}

	/** Debt of a card, in no future row, that a passed cycle cannot contain. */
	const newerThan = (cardId: string, passed: PassedCycle) =>
		events
			// A purchase after the closing day is billed next time. An opening
			// balance stated up to the due date includes the closed bill.
			.filter(
				(e) =>
					e.cardId === cardId &&
					(e.purchaseDate
						? e.purchaseDate > passed.close
						: istanbulDay(e.occurredAt) > passed.due),
			)
			.reduce(
				(total, e) =>
					total +
					cents(e.amount) -
					rows
						.filter((r) => r.eventId === e.eventId)
						.reduce((sum, r) => sum + cents(r.amount), 0n),
				0n,
			);

	const upTo = (end: string) => {
		const byCard = new Map<string, bigint>();
		for (const row of rows.filter((r) => r.dueDate <= end)) {
			byCard.set(
				row.cardId,
				(byCard.get(row.cardId) ?? 0n) + cents(row.amount),
			);
		}
		const why = new Set(reasons);
		const capped = new Map<string, bigint>();
		let total = 0n;
		for (const [cardId, sum] of byCard) {
			const debt = unbilledByCard.get(cardId) ?? 0n;
			// Paid early, for example: these rows will not be billed in full.
			if (sum > debt) why.add("ROWS_EXCEED_CARD_DEBT");
			capped.set(cardId, sum < debt ? sum : debt);
			total += sum < debt ? sum : debt;
		}
		return { cents: total, reasons: why, byCard: capped };
	};
	return Object.assign(upTo, { newerThan });
}
