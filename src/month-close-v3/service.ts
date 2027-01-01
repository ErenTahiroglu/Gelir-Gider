/**
 * The V3 Month Close (S10): the owner closes a month that ended, and four
 * figures are sealed. They answer different questions and are never added:
 * what was left of the plan, whether own income carried the month, what really
 * moved, and what could be set aside today. The close moves no money and writes
 * no plan; what to do with a surplus is another decision. The V1 close and its
 * tables are neither read nor written.
 */
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { canonicalJsonStringify } from "../budget/checkpoint-canonical-v2";
import { surplusNow } from "../cash-flow/surplus";
import type { Database, DatabaseTransaction } from "../db/client";
import { budgetV3MonthCloses as closes } from "../db/schema/budget-v3";
import {
	creditCardStatementReconciliationComponents as components,
	creditCardStatementReconciliationRevisions as reconciliations,
} from "../db/schema/credit-card-statement-reconciliation";
import { creditCardStatementRevisions } from "../db/schema/credit-cards";
import { rewardEventRevisions, rewardEvents } from "../db/schema/rewards";
import { inSnapshot } from "../db/snapshot";
import { computeSha256Hex } from "../imports/fingerprint";
import { getIstanbulCalendarDate } from "../income/calendar";
import { currentRevisions, recordedBefore } from "../lib/current-revisions";
import {
	cents,
	endOf,
	figures,
	lastDayOfMonth,
	money,
	startOf,
} from "../month-report/figures";
import { cashBalance } from "./cash-balance";

export type MonthCloseV3ErrorCode =
	| "MONTH_CLOSE_V3_INVALID_INPUT"
	| "MONTH_CLOSE_V3_NOT_ENDED"
	| "MONTH_CLOSE_V3_REVISION_CONFLICT"
	| "MONTH_CLOSE_V3_IDEMPOTENCY_CONFLICT";

export class MonthCloseV3Error extends Error {
	constructor(
		readonly code: MonthCloseV3ErrorCode,
		readonly status: 400 | 409,
	) {
		super(code);
		this.name = "MonthCloseV3Error";
	}
}

const invalid = () =>
	new MonthCloseV3Error("MONTH_CLOSE_V3_INVALID_INPUT", 400);
const conflict = (code: MonthCloseV3ErrorCode) =>
	new MonthCloseV3Error(code, 409);

/** Changes when the same records would give another close. */
const MODEL = "month-close-2";

interface Confirmed {
	recordsConfirmed: boolean;
	familyRecordsConfirmed: boolean;
}

function parseMonth(month: unknown): string {
	if (
		typeof month !== "string" ||
		!/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month)
	) {
		throw invalid();
	}
	return month;
}

/**
 * The time of the database, because the records get theirs from it. Rounded up
 * to the millisecond of a JS date, so a record just written is in.
 */
async function databaseNow(tx: DatabaseTransaction): Promise<Date> {
	const { rows } = (await tx.execute(
		sql`select ceil(extract(epoch from clock_timestamp()) * 1000)::text as ms`,
	)) as unknown as { rows: Array<{ ms: string }> };
	return new Date(Number(rows[0]?.ms));
}

/**
 * Whether the month has consumption the amounts do not hold: a purchase paid
 * with reward points, or fees and interest found when a statement was checked.
 */
async function hasUncountedConsumption(
	tx: DatabaseTransaction,
	userId: string,
	firstDay: string,
	knownUntil: Date,
) {
	const lastDay = lastDayOfMonth(firstDay);
	const from = startOf(firstDay);
	const until = endOf(lastDay);
	const bought = currentRevisions(
		recordedBefore(
			await tx
				.select({
					eventId: rewardEventRevisions.rewardEventId,
					revisionNo: rewardEventRevisions.revisionNo,
					operation: rewardEventRevisions.operation,
					occurredAt: rewardEventRevisions.occurredAt,
					createdAt: rewardEventRevisions.createdAt,
				})
				.from(rewardEventRevisions)
				.innerJoin(
					rewardEvents,
					eq(rewardEvents.id, rewardEventRevisions.rewardEventId),
				)
				.where(
					and(
						eq(rewardEvents.userId, userId),
						eq(rewardEvents.eventType, "REDEEM_PURCHASE"),
					),
				),
			knownUntil,
		),
		(row) => row.eventId,
	);
	if (bought.some((b) => b.occurredAt >= from && b.occurredAt < until)) {
		return true;
	}
	const checked = currentRevisions(
		recordedBefore(
			await tx
				.select({
					id: reconciliations.id,
					chainId: reconciliations.reconciliationId,
					revisionNo: reconciliations.revisionNo,
					operation: reconciliations.operation,
					createdAt: reconciliations.createdAt,
					statementDate: creditCardStatementRevisions.statementDate,
				})
				.from(reconciliations)
				.innerJoin(
					creditCardStatementRevisions,
					eq(
						creditCardStatementRevisions.id,
						reconciliations.statementRevisionId,
					),
				)
				.where(eq(reconciliations.userId, userId)),
			knownUntil,
		),
		(row) => row.chainId,
	).filter((r) => r.statementDate >= firstDay && r.statementDate <= lastDay);
	if (checked.length === 0) return false;
	const [cost] = await tx
		.select({ id: components.id })
		.from(components)
		.where(
			and(
				inArray(
					components.reconciliationRevisionId,
					checked.map((r) => r.id),
				),
				eq(components.componentType, "ADJUSTMENT"),
				eq(components.ownership, "PERSONAL"),
				// A carried balance was consumed in its own month.
				inArray(components.adjustmentKind, [
					"FEE",
					"INTEREST",
					"FX_ADJUSTMENT",
					"OTHER",
				]),
			),
		)
		.limit(1);
	return cost !== undefined;
}

const figure = <P>(value: bigint, parts: P, reasons: string[]) => {
	const list = [...new Set(reasons)].sort();
	return {
		state: list.length ? ("QUALIFIED" as const) : ("EXACT" as const),
		value: money(value),
		reasons: list,
		parts,
	};
};
const none = (state: "UNAVAILABLE" | "NOT_APPLICABLE", reasons: string[]) => ({
	state,
	value: null,
	reasons,
	parts: null,
});

/** The four figures from what was recorded before the cutoff. */
export async function composeMonthClose(
	tx: DatabaseTransaction,
	userId: string,
	month: string,
	confirmed: Confirmed,
	knownUntil: Date,
) {
	const firstDay = `${month}-01`;
	const lastDay = lastDayOfMonth(firstDay);
	const { lines, causes, body, inputs } = await figures(
		tx,
		userId,
		lastDay,
		knownUntil,
	);
	const records = confirmed.recordsConfirmed
		? []
		: ["RECORDS_MAY_BE_INCOMPLETE"];
	// An exact figure rests on the owner's word: records never prove themselves.
	const consumption = [
		...records,
		...causes.lines,
		...causes.currency,
		...(confirmed.familyRecordsConfirmed ? [] : causes.family),
		...((await hasUncountedConsumption(tx, userId, firstDay, knownUntil))
			? ["NOT_COUNTED_CONSUMPTION_EXISTS"]
			: []),
	];

	const spent = (inPlan: boolean) => {
		const of = (family: boolean) =>
			lines
				.filter(
					(l) =>
						(l.source === "FAMILY") === family &&
						(!inPlan ||
							l.category === "MANDATORY_EXPENSE" ||
							l.category === "DISCRETIONARY_SPEND"),
				)
				.reduce((total, l) => total + l.cents, 0n);
		return { own: of(false), family: of(true) };
	};
	const planned = spent(true);
	const all = spent(false);
	const ceiling = body.plan
		? cents(body.plan.mandatoryCeiling) + cents(body.plan.discretionaryCeiling)
		: null;
	const income = BigInt(body.independentIncome.replace(".", ""));
	const cash = await cashBalance(
		tx,
		userId,
		startOf(firstDay),
		endOf(lastDay),
		knownUntil,
	);
	return {
		model: MODEL,
		month,
		knownUntil: knownUntil.toISOString(),
		confirmed: {
			recordsConfirmed: confirmed.recordsConfirmed,
			familyRecordsConfirmed: confirmed.familyRecordsConfirmed,
		},
		unusedBudget:
			ceiling === null
				? none("NOT_APPLICABLE", causes.plan)
				: figure(
						ceiling - planned.own - planned.family,
						{
							ceiling: money(ceiling),
							own: money(planned.own),
							family: money(planned.family),
						},
						[...consumption, ...causes.plan],
					),
		categories: body.categories,
		familySupport: body.familySupport,
		independentBalance: figure(
			income - all.own - all.family,
			{
				income: money(income),
				own: money(all.own),
				family: money(all.family),
			},
			consumption,
		),
		cashFlowBalance: !cash
			? none("UNAVAILABLE", ["NO_MONEY_ACCOUNT"])
			: cash.recordsStart === "AFTER"
				? none("UNAVAILABLE", ["MONEY_RECORDS_START_LATER"])
				: figure(
						cash.in - cash.out,
						{
							in: money(cash.in),
							out: money(cash.out),
							familyIn: money(cash.familyIn),
							familyOut: money(cash.familyOut),
						},
						[
							...records,
							...causes.currency,
							...(cash.recordsStart === "WITHIN"
								? ["MONEY_RECORDS_START_LATER"]
								: []),
						],
					),
		// Of today, not of the month, and not to be built again later.
		allocableSurplus: await surplusNow(
			tx,
			userId,
			getIstanbulCalendarDate(knownUntil),
		),
		inputs: {
			...inputs,
			records: lines.flatMap((l) => l.inputIds).sort(),
		},
	};
}

type Close = Awaited<ReturnType<typeof composeMonthClose>>;
type Row = typeof closes.$inferSelect;

/** What a later record can change; the surplus is a measurement of its day. */
const comparable = (close: Close) =>
	canonicalJsonStringify({
		unusedBudget: close.unusedBudget,
		independentBalance: close.independentBalance,
		cashFlowBalance: close.cashFlowBalance,
		categories: close.categories,
		familySupport: close.familySupport,
	});

const versionOf = async (row: Row) => {
	const { inputs: _, ...shown } = row.closeJson as Close;
	const damaged =
		(await computeSha256Hex(canonicalJsonStringify(row.closeJson))) !==
		row.closeFingerprint;
	return {
		revisionNo: row.revisionNo,
		closedAt: row.createdAt.toISOString(),
		recordsConfirmed: row.recordsConfirmed,
		familyRecordsConfirmed: row.familyRecordsConfirmed,
		damaged,
		figures: damaged ? null : shown,
	};
};

const chainOf = (tx: DatabaseTransaction, userId: string, month: string) =>
	tx
		.select()
		.from(closes)
		.where(
			and(eq(closes.userId, userId), eq(closes.periodMonth, `${month}-01`)),
		)
		.orderBy(desc(closes.revisionNo));

/** What the owner confirmed did not have the records or rules that came later. */
export function withChanges(live: Close, sealed: Close): Close {
	const reason =
		live.model === sealed.model
			? "RECORDS_CHANGED_SINCE_CLOSE"
			: "RULE_CHANGED_SINCE_CLOSE";
	const mark = <F extends { state: string; reasons: string[] }>(
		now: F,
		then: unknown,
	): F =>
		now.state === "EXACT" &&
		canonicalJsonStringify(now) !== canonicalJsonStringify(then)
			? { ...now, state: "QUALIFIED", reasons: [reason] }
			: now;
	return {
		...live,
		unusedBudget: mark(live.unusedBudget, sealed.unusedBudget),
		independentBalance: mark(
			live.independentBalance,
			sealed.independentBalance,
		),
		cashFlowBalance: mark(live.cashFlowBalance, sealed.cashFlowBalance),
	};
}

/** The figures now, the sealed closes, and whether the records moved on. */
export async function getMonthClose(
	db: Database,
	userId: string,
	month: unknown,
) {
	const asked = month === undefined ? undefined : parseMonth(month);
	// One snapshot, so the parts of a figure agree with each other.
	return inSnapshot(db, async (tx) => {
		const now = await databaseNow(tx);
		const thisMonth = getIstanbulCalendarDate(now).slice(0, 7);
		const chosen =
			asked ??
			getIstanbulCalendarDate(
				new Date(startOf(`${thisMonth}-01`).getTime() - 1),
			).slice(0, 7);
		if (chosen > thisMonth) throw invalid();
		const rows = await chainOf(tx, userId, chosen);
		const [latest] = rows;
		const live = await composeMonthClose(
			tx,
			userId,
			chosen,
			latest ?? { recordsConfirmed: false, familyRecordsConfirmed: false },
			now,
		);
		const versions = [];
		for (const row of rows) versions.push(await versionOf(row));
		const sealed =
			latest && !versions[0]?.damaged ? (latest.closeJson as Close) : null;
		const { inputs: _, ...shown } = sealed ? withChanges(live, sealed) : live;
		return {
			month: chosen,
			closable: chosen < thisMonth,
			revisionNo: latest?.revisionNo ?? 0,
			live: shown,
			versions,
			changedSinceClose: sealed && comparable(live) !== comparable(sealed),
		};
	});
}

export async function listMonthCloses(db: Database, userId: string) {
	const latest = new Map<string, { revisionNo: number; closedAt: string }>();
	for (const row of await db
		.select({
			month: closes.periodMonth,
			revisionNo: closes.revisionNo,
			createdAt: closes.createdAt,
		})
		.from(closes)
		.where(eq(closes.userId, userId))
		.orderBy(asc(closes.periodMonth), asc(closes.revisionNo))) {
		latest.set(row.month.slice(0, 7), {
			revisionNo: row.revisionNo,
			closedAt: row.createdAt.toISOString(),
		});
	}
	return {
		closes: [...latest].map(([month, row]) => ({ month, ...row })).reverse(),
	};
}

/** Another transaction won; a new snapshot can answer. */
export function lostRace(error: unknown): boolean {
	const { code, cause } = error as { code?: unknown; cause?: unknown };
	return (
		code === "23505" || code === "40001" || (cause ? lostRace(cause) : false)
	);
}

export async function closeMonth(
	db: Database,
	userId: string,
	input: {
		month: unknown;
		expectedRevisionNo: unknown;
		recordsConfirmed: unknown;
		familyRecordsConfirmed: unknown;
		idempotencyKey: string;
	},
) {
	const month = parseMonth(input.month);
	const { expectedRevisionNo, recordsConfirmed, familyRecordsConfirmed } =
		input;
	if (
		typeof expectedRevisionNo !== "number" ||
		!Number.isInteger(expectedRevisionNo) ||
		expectedRevisionNo < 0 ||
		typeof recordsConfirmed !== "boolean" ||
		typeof familyRecordsConfirmed !== "boolean" ||
		!input.idempotencyKey.trim() ||
		input.idempotencyKey.length > 128
	) {
		throw invalid();
	}
	const requestFingerprint = await computeSha256Hex(
		JSON.stringify([
			month,
			expectedRevisionNo,
			recordsConfirmed,
			familyRecordsConfirmed,
		]),
	);
	const write = async (tx: DatabaseTransaction) => {
		// The key of the chain trigger, so two closes cannot both be the next.
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${`month-close-v3:${userId}`}, 0))`,
		);
		const [replay] = await tx
			.select()
			.from(closes)
			.where(
				and(
					eq(closes.userId, userId),
					eq(closes.idempotencyKey, input.idempotencyKey),
				),
			);
		if (replay) {
			if (replay.requestFingerprint !== requestFingerprint) {
				throw conflict("MONTH_CLOSE_V3_IDEMPOTENCY_CONFLICT");
			}
			return { month, revisionNo: replay.revisionNo, idempotentReplay: true };
		}
		const knownUntil = await databaseNow(tx);
		if (month >= getIstanbulCalendarDate(knownUntil).slice(0, 7)) {
			throw conflict("MONTH_CLOSE_V3_NOT_ENDED");
		}
		const [latest] = await chainOf(tx, userId, month);
		if ((latest?.revisionNo ?? 0) !== expectedRevisionNo) {
			throw conflict("MONTH_CLOSE_V3_REVISION_CONFLICT");
		}
		const closeJson = await composeMonthClose(
			tx,
			userId,
			month,
			{ recordsConfirmed, familyRecordsConfirmed },
			knownUntil,
		);
		await tx.insert(closes).values({
			userId,
			periodMonth: `${month}-01`,
			revisionNo: expectedRevisionNo + 1,
			knownUntil,
			recordsConfirmed,
			familyRecordsConfirmed,
			closeJson,
			closeFingerprint: await computeSha256Hex(
				canonicalJsonStringify(closeJson),
			),
			idempotencyKey: input.idempotencyKey,
			requestFingerprint,
		});
		return {
			month,
			revisionNo: expectedRevisionNo + 1,
			idempotentReplay: false,
		};
	};
	// One snapshot, so a purchase cannot be in one figure and not in another.
	const attempt = () =>
		db.transaction(write, { isolationLevel: "repeatable read" });
	try {
		return await attempt();
	} catch (error) {
		// It waited for another close, which its snapshot does not have. The
		// next try sees it, and answers with a replay or a conflict.
		if (!lostRace(error)) throw error;
		return attempt();
	}
}
