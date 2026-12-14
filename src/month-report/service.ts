/**
 * The V3 period report (D-7R): a sealed record of facts and qualified figures,
 * one per day on which marked cards were paid and one per planned month that
 * ended. It moves no money, writes no plan and computes no surplus. Version 2
 * tables are neither read nor written here.
 */
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { canonicalJsonStringify } from "../budget/checkpoint-canonical-v2";
import { cardDebtTotal } from "../cash-flow/service";
import { supportMonth } from "../cash-flow/support-ceiling";
import { getServerNow } from "../credit-cards/clock";
import type { Database, DatabaseTransaction } from "../db/client";
import {
	budgetV3ReportAttempts as attempts,
	budgetV3ReportCards as cards,
	budgetV3PlanRevisions as plans,
	budgetV3Reports as reports,
	budgetV3ReportRequests as requests,
} from "../db/schema/budget-v3";
import {
	creditCardRevisions,
	creditCardStatementRevisions,
	creditCards,
} from "../db/schema/credit-cards";
import { familyFundedConsumptionRevisions } from "../db/schema/family-consumption";
import { incomeSources } from "../db/schema/income";
import { supportCeilingFactAsOf } from "../financial-context/service";
import { getIstanbulCalendarDate } from "../income/calendar";
import { listIncomeReceipts } from "../income/receipts";
import {
	formatSignedCentsToMoney,
	parseAggregateMoneyString,
} from "../ledger/money";
import { currentRevisions } from "../lib/current-revisions";
import {
	type ConsumptionLine,
	consumptionBetween,
} from "../spending/consumption";

export type ReportCardErrorCode =
	| "REPORT_CARD_INVALID_INPUT"
	| "REPORT_CARD_NOT_FOUND"
	| "REPORT_CARD_REVISION_CONFLICT"
	| "REPORT_CARD_IDEMPOTENCY_CONFLICT";

export class ReportCardError extends Error {
	constructor(
		readonly code: ReportCardErrorCode,
		readonly status: 400 | 404 | 409,
	) {
		super(code);
		this.name = "ReportCardError";
	}
}

/** A month is reported from this day of the month after it. */
const MONTH_END_DAY = 4;
/** A day is reported this long after it ended, so a late commit is in. */
const SETTLE_MS = 60 * 60 * 1000;
/** After this many failures a report is tried once a day, never dropped. */
const QUICK_ATTEMPTS = 5;
const DAY_MS = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Istanbul is UTC+3 all year. */
const startOf = (day: string) => new Date(`${day}T00:00:00+03:00`);
const endOf = (day: string) => new Date(startOf(day).getTime() + DAY_MS);
const nextDay = (day: string) => getIstanbulCalendarDate(endOf(day));
const lastDayOfMonth = (firstDay: string) => {
	const [year, month] = firstDay.split("-").map(Number) as [number, number];
	return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
};
const cents = (value: string) => parseAggregateMoneyString(value).cents;
const money = formatSignedCentsToMoney;

async function hash(text: string): Promise<string> {
	const bytes = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(text),
	);
	return Array.from(new Uint8Array(bytes), (b) =>
		b.toString(16).padStart(2, "0"),
	).join("");
}

const lock = (tx: DatabaseTransaction, userId: string) =>
	tx.execute(
		sql`select pg_advisory_xact_lock(hashtextextended(${`month-report:${userId}`}, 0))`,
	);

// --- which cards ask for a report ------------------------------------------

async function cardsOf(tx: Database | DatabaseTransaction, userId: string) {
	const latest = new Map<string, { name: string; status: string }>();
	for (const row of await tx
		.select({
			cardId: creditCardRevisions.creditCardId,
			name: creditCardRevisions.displayName,
			status: creditCardRevisions.status,
		})
		.from(creditCardRevisions)
		.innerJoin(
			creditCards,
			eq(creditCards.id, creditCardRevisions.creditCardId),
		)
		.where(eq(creditCards.userId, userId))
		.orderBy(asc(creditCardRevisions.revisionNo))) {
		latest.set(row.cardId, row);
	}
	const marks = new Map<string, { enabled: boolean; revisionNo: number }>();
	for (const row of await tx
		.select()
		.from(cards)
		.where(eq(cards.userId, userId))
		.orderBy(asc(cards.revisionNo))) {
		marks.set(row.creditCardId, row);
	}
	return [...latest]
		.filter(([, card]) => card.status === "ACTIVE")
		.map(([id, card]) => ({
			id,
			name: card.name,
			enabled: marks.get(id)?.enabled ?? false,
			revisionNo: marks.get(id)?.revisionNo ?? 0,
		}))
		.sort((a, b) => a.name.localeCompare(b.name, "tr"));
}

export async function getReportCards(db: Database, userId: string) {
	return { cards: await cardsOf(db, userId) };
}

export async function setReportCard(
	db: Database,
	userId: string,
	input: {
		creditCardId: unknown;
		enabled: unknown;
		expectedRevisionNo: unknown;
		idempotencyKey: string;
	},
) {
	const { creditCardId, enabled, expectedRevisionNo, idempotencyKey } = input;
	if (
		typeof creditCardId !== "string" ||
		!UUID.test(creditCardId) ||
		typeof enabled !== "boolean" ||
		typeof expectedRevisionNo !== "number" ||
		!Number.isInteger(expectedRevisionNo) ||
		expectedRevisionNo < 0 ||
		!idempotencyKey.trim() ||
		idempotencyKey.length > 128
	) {
		throw new ReportCardError("REPORT_CARD_INVALID_INPUT", 400);
	}
	const cardId = creditCardId.toLowerCase();
	const fingerprint = await hash(
		JSON.stringify([cardId, enabled, expectedRevisionNo]),
	);
	return db.transaction(async (tx) => {
		await lock(tx, userId);
		const [replay] = await tx
			.select()
			.from(cards)
			.where(
				and(eq(cards.userId, userId), eq(cards.idempotencyKey, idempotencyKey)),
			);
		if (replay) {
			if (replay.revisionFingerprint !== fingerprint) {
				throw new ReportCardError("REPORT_CARD_IDEMPOTENCY_CONFLICT", 409);
			}
			return { revisionNo: replay.revisionNo, idempotentReplay: true };
		}
		const card = (await cardsOf(tx, userId)).find((c) => c.id === cardId);
		if (!card) throw new ReportCardError("REPORT_CARD_NOT_FOUND", 404);
		if (card.revisionNo !== expectedRevisionNo) {
			throw new ReportCardError("REPORT_CARD_REVISION_CONFLICT", 409);
		}
		await tx.insert(cards).values({
			userId,
			creditCardId: cardId,
			revisionNo: expectedRevisionNo + 1,
			enabled,
			idempotencyKey,
			revisionFingerprint: fingerprint,
		});
		return { revisionNo: expectedRevisionNo + 1, idempotentReplay: false };
	});
}

// --- what a report says ------------------------------------------------------

/** The two budget categories always show, others only when something is in. */
function categoriesOf(
	lines: ConsumptionLine[],
	ceilings: Record<string, string | undefined>,
) {
	const names = [
		"MANDATORY_EXPENSE",
		"DISCRETIONARY_SPEND",
		...new Set(lines.map((l) => l.category)),
	];
	return [...new Set(names)].map((category) => {
		const of = (family: boolean) =>
			lines
				.filter(
					(l) => l.category === category && (l.source === "FAMILY") === family,
				)
				.reduce((total, l) => total + l.cents, 0n);
		const own = of(false);
		const family = of(true);
		const ceiling = ceilings[category] ?? null;
		return {
			category,
			own: money(own),
			family: money(family),
			total: money(own + family),
			ceiling,
			remaining: ceiling === null ? null : money(cents(ceiling) - own - family),
		};
	});
}

async function planOf(
	tx: DatabaseTransaction,
	userId: string,
	month: string,
	until: Date,
) {
	const history = (
		await tx
			.select()
			.from(plans)
			.where(
				and(eq(plans.userId, userId), eq(plans.periodMonth, `${month}-01`)),
			)
			.orderBy(asc(plans.revisionNo))
	).filter((row) => row.createdAt < until);
	const first = history[0];
	const last = history.at(-1);
	const reasons: string[] = [];
	if (!first || !last) return { plan: null, reasons: ["NO_PLAN"] };
	if (last.operation === "VOID") {
		return { plan: null, reasons: ["PLAN_REMOVED"] };
	}
	const raised =
		cents(last.mandatoryCeiling) > cents(first.mandatoryCeiling) ||
		cents(last.discretionaryCeiling) > cents(first.discretionaryCeiling);
	if (raised) reasons.push("PLAN_RAISED_IN_MONTH");
	return {
		plan: {
			revisionId: last.id,
			mandatoryCeiling: last.mandatoryCeiling,
			discretionaryCeiling: last.discretionaryCeiling,
			firstRevisionId: first.id,
			firstMandatoryCeiling: first.mandatoryCeiling,
			firstDiscretionaryCeiling: first.discretionaryCeiling,
		},
		reasons,
	};
}

const lineReasons = (lines: ConsumptionLine[]) => [
	...(lines.some((l) => l.category === "UNCLASSIFIED")
		? ["UNCLASSIFIED_SPENDING"]
		: []),
	...(lines.some((l) => l.splitUnresolved) ? ["SPLIT_UNRESOLVED"] : []),
];

/** Family purchases before the first recorded one are unknown, not zero. */
async function familyRecordedFrom(
	tx: DatabaseTransaction,
	userId: string,
	day: string,
) {
	return currentRevisions(
		await tx
			.select()
			.from(familyFundedConsumptionRevisions)
			.where(eq(familyFundedConsumptionRevisions.userId, userId)),
		(row) => row.consumptionId,
	).some((row) => row.purchaseDate <= day);
}

async function figures(
	tx: DatabaseTransaction,
	userId: string,
	lastDay: string,
) {
	const month = lastDay.slice(0, 7);
	const from = startOf(`${month}-01`);
	const until = endOf(lastDay);
	const reasons = new Set(["RECORDS_MAY_BE_INCOMPLETE"]);

	const lines = await consumptionBetween(tx, userId, from, until);
	for (const reason of lineReasons(lines)) reasons.add(reason);

	const { plan, reasons: planReasons } = await planOf(tx, userId, month, until);
	for (const reason of planReasons) reasons.add(reason);

	// Family purchases before the first recorded one are unknown, not zero.
	if (!(await familyRecordedFrom(tx, userId, `${month}-01`))) {
		reasons.add("FAMILY_RECORDS_START_LATER");
	}

	const independent = new Set(
		(
			await tx
				.select({ id: incomeSources.id, nature: incomeSources.nature })
				.from(incomeSources)
				.where(eq(incomeSources.userId, userId))
		)
			.filter((s) => s.nature === "REGULAR" || s.nature === "EXTRA")
			.map((s) => s.id),
	);
	const inWindow = (
		await listIncomeReceipts({ db: tx as unknown as Database, userId })
	).filter(
		(r) =>
			r.status === "ACTIVE" && r.receivedAt >= from && r.receivedAt < until,
	);
	const income = inWindow
		.filter((r) => independent.has(r.sourceId))
		.reduce((total, r) => total + cents(r.amount), 0n);

	const support = await supportMonth(tx, userId, month, lastDay, lastDay);
	for (const reason of support.reasons) reasons.add(reason);
	const ceilingFact = await supportCeilingFactAsOf(
		tx as unknown as Database,
		userId,
		lastDay,
	);

	return {
		lines,
		reasons,
		body: {
			window: { from: `${month}-01`, through: lastDay },
			plan,
			categories: categoriesOf(lines, {
				MANDATORY_EXPENSE: plan?.mandatoryCeiling,
				DISCRETIONARY_SPEND: plan?.discretionaryCeiling,
			}),
			independentIncome: money(income),
			// Already contains what the family paid: not to be added to it.
			familySupport: {
				used: money(support.used),
				ceiling: support.ceiling === null ? null : money(support.ceiling),
			},
		},
		inputs: {
			planRevisionId: plan?.revisionId ?? null,
			incomeReceiptIds: inWindow.map((r) => r.incomeReceiptId),
			supportCeilingFactId: ceilingFact?.id ?? null,
		},
	};
}

type Request = typeof requests.$inferSelect;

/** The request still describes the statement: not reopened since. */
async function stillPaid(tx: DatabaseTransaction, request: Request) {
	const [latest] = await tx
		.select({
			status: creditCardStatementRevisions.status,
			paymentEventId: creditCardStatementRevisions.paymentEventId,
		})
		.from(creditCardStatementRevisions)
		.where(eq(creditCardStatementRevisions.statementId, request.statementId))
		.orderBy(desc(creditCardStatementRevisions.revisionNo))
		.limit(1);
	return (
		latest?.status === "PAID" &&
		latest.paymentEventId === request.paymentEventId
	);
}

const recordedOn = (request: Request) =>
	getIstanbulCalendarDate(request.createdAt);

/** Null when every payment of the day was reopened. */
async function paymentReport(
	tx: DatabaseTransaction,
	userId: string,
	day: string,
) {
	const all = await tx
		.select()
		.from(requests)
		.where(eq(requests.userId, userId))
		.orderBy(asc(requests.createdAt));
	const paid: Request[] = [];
	for (const request of all) {
		if (recordedOn(request) <= day && (await stillPaid(tx, request))) {
			paid.push(request);
		}
	}
	const today = paid.filter((r) => recordedOn(r) === day);
	if (!today.length) return null;

	const { lines, reasons, body, inputs } = await figures(tx, userId, day);
	// From dates, not from which reports exist: the build order cannot matter.
	const previous = paid
		.map(recordedOn)
		.filter((d) => d < day)
		.sort()
		.at(-1);
	const since = previous ? nextDay(previous) : `${day.slice(0, 7)}-01`;
	const sinceLines = await consumptionBetween(
		tx,
		userId,
		startOf(since),
		endOf(day),
	);
	// These totals can reach into an earlier month than the window.
	for (const reason of lineReasons(sinceLines)) reasons.add(reason);
	if (!(await familyRecordedFrom(tx, userId, since))) {
		reasons.add("FAMILY_RECORDS_START_LATER");
	}
	const sum = (family: boolean) =>
		money(
			sinceLines
				.filter((l) => (l.source === "FAMILY") === family)
				.reduce((total, l) => total + l.cents, 0n),
		);
	return {
		...body,
		kind: "PAYMENT",
		reportDay: day,
		sincePrevious: {
			from: since,
			through: day,
			own: sum(false),
			family: sum(true),
		},
		payments: today.map((r) => ({
			creditCardId: r.creditCardId,
			statementId: r.statementId,
			paidAt: r.paidAt.toISOString(),
			followsReopen: all.some(
				(other) =>
					other.statementId === r.statementId && other.createdAt < r.createdAt,
			),
		})),
		cardDebt: {
			total: money(await cardDebtTotal(tx, userId)),
			asOf: getServerNow().toISOString(),
		},
		state: "QUALIFIED",
		reasons: [...reasons].sort(),
		inputs: {
			...inputs,
			records: [...lines, ...sinceLines]
				.flatMap((l) => l.inputIds)
				.filter((id, i, ids) => ids.indexOf(id) === i),
			requestIds: today.map((r) => r.id),
			statementRevisionIds: today.map((r) => r.payRevisionId),
		},
	};
}

async function monthEndReport(
	tx: DatabaseTransaction,
	userId: string,
	firstDay: string,
) {
	const lastDay = lastDayOfMonth(firstDay);
	const { lines, reasons, body, inputs } = await figures(tx, userId, lastDay);
	return {
		...body,
		kind: "MONTH_END",
		reportDay: firstDay,
		state: "QUALIFIED",
		reasons: [...reasons].sort(),
		inputs: { ...inputs, records: lines.flatMap((l) => l.inputIds) },
	};
}

// --- building ---------------------------------------------------------------

type Kind = "PAYMENT" | "MONTH_END";
interface Subject {
	userId: string;
	kind: Kind;
	day: string;
}
const keyOf = (s: { userId: string; kind: string; day: string }) =>
	`${s.userId}|${s.kind}|${s.day}`;

/** Every report that is due and not yet written. */
async function dueSubjects(db: Database, now: Date): Promise<Subject[]> {
	const done = new Set(
		(
			await db
				.select({
					userId: reports.userId,
					kind: reports.kind,
					day: reports.reportDay,
				})
				.from(reports)
		).map(keyOf),
	);
	const due = new Map<string, Subject>();
	const add = (subject: Subject) => {
		if (!done.has(keyOf(subject))) due.set(keyOf(subject), subject);
	};
	for (const request of await db.select().from(requests)) {
		const day = recordedOn(request);
		if (now.getTime() >= endOf(day).getTime() + SETTLE_MS) {
			add({ userId: request.userId, kind: "PAYMENT", day });
		}
	}
	const today = getIstanbulCalendarDate(now);
	// Before the fourth day, the month before is still open for late records.
	const open = getIstanbulCalendarDate(
		new Date(now.getTime() - (MONTH_END_DAY - 1) * DAY_MS),
	).slice(0, 7);
	for (const plan of await db
		.select({ userId: plans.userId, day: plans.periodMonth })
		.from(plans)) {
		const month = plan.day.slice(0, 7);
		if (month < open && month < today.slice(0, 7)) {
			add({ userId: plan.userId, kind: "MONTH_END", day: plan.day });
		}
	}
	return [...due.values()].sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
}

async function mayTry(db: Database, subject: Subject, now: Date) {
	const failed = await db
		.select({ at: attempts.createdAt })
		.from(attempts)
		.where(
			and(
				eq(attempts.userId, subject.userId),
				eq(attempts.kind, subject.kind),
				eq(attempts.reportDay, subject.day),
			),
		)
		.orderBy(desc(attempts.createdAt));
	const last = failed[0];
	return (
		failed.length < QUICK_ATTEMPTS ||
		!last ||
		now.getTime() - last.at.getTime() >= DAY_MS
	);
}

function build(db: Database, subject: Subject): Promise<boolean> {
	const { userId, kind, day } = subject;
	return db.transaction(
		async (tx) => {
			await lock(tx, userId);
			if (await isWritten(tx, subject)) return false;
			const report =
				kind === "PAYMENT"
					? await paymentReport(tx, userId, day)
					: await monthEndReport(tx, userId, day);
			if (!report) return false;
			const text = canonicalJsonStringify(report);
			await tx.insert(reports).values({
				userId,
				kind,
				reportDay: day,
				reportJson: JSON.parse(text),
				reportFingerprint: await hash(text),
			});
			return true;
		},
		// One view of the records for all figures of one report.
		{ isolationLevel: "repeatable read" },
	);
}

async function isWritten(
	db: Database | DatabaseTransaction,
	{ userId, kind, day }: Subject,
) {
	const [row] = await db
		.select({ id: reports.id })
		.from(reports)
		.where(
			and(
				eq(reports.userId, userId),
				eq(reports.kind, kind),
				eq(reports.reportDay, day),
			),
		);
	return row !== undefined;
}

async function recordFailure(db: Database, subject: Subject, err: unknown) {
	const code = (err as { code?: unknown }).code;
	await db.insert(attempts).values({
		userId: subject.userId,
		kind: subject.kind,
		reportDay: subject.day,
		// A code only: an error message can carry amounts or names.
		reasonCode:
			typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code)
				? code
				: "REPORT_BUILD_FAILED",
	});
}

/** Builds what is due. A failure is recorded and does not stop the others. */
export async function processMonthReports({ db }: { db: Database }) {
	const now = getServerNow();
	const result = { built: 0, failed: 0 };
	for (const subject of await dueSubjects(db, now)) {
		// Nothing about one subject may stop the others.
		try {
			if (!(await mayTry(db, subject, now))) continue;
			if (await build(db, subject)) result.built += 1;
		} catch (err) {
			try {
				// Another run wrote it while this one waited: not a failure.
				if (await isWritten(db, subject)) continue;
				result.failed += 1;
				await recordFailure(db, subject, err);
			} catch {
				result.failed += 1;
			}
		}
	}
	return result;
}

export async function listMonthReports(db: Database, userId: string) {
	const rows = await db
		.select()
		.from(reports)
		.where(eq(reports.userId, userId))
		.orderBy(desc(reports.reportDay), desc(reports.createdAt))
		.limit(24);
	const list = await Promise.all(
		rows.map(async (row) => {
			const damaged =
				(await hash(canonicalJsonStringify(row.reportJson))) !==
				row.reportFingerprint;
			return {
				id: row.id,
				kind: row.kind as Kind,
				reportDay: row.reportDay,
				createdAt: row.createdAt.toISOString(),
				damaged,
				report: damaged ? null : row.reportJson,
			};
		}),
	);
	// Every written report counts, not only the ones listed.
	const done = new Set(
		(
			await db
				.select({ kind: reports.kind, day: reports.reportDay })
				.from(reports)
				.where(eq(reports.userId, userId))
		).map((r) => `${r.kind}|${r.day}`),
	);
	// A payment day with nothing still paid has nothing to report.
	const paidDays = await db.transaction(async (tx) => {
		const days = new Set<string>();
		for (const request of await tx
			.select()
			.from(requests)
			.where(eq(requests.userId, userId))) {
			if (await stillPaid(tx, request)) days.add(recordedOn(request));
		}
		return days;
	});
	const failures = new Map<
		string,
		{ kind: Kind; reportDay: string; reasonCode: string }
	>();
	for (const row of await db
		.select()
		.from(attempts)
		.where(eq(attempts.userId, userId))
		.orderBy(asc(attempts.createdAt))) {
		const key = `${row.kind}|${row.reportDay}`;
		if (done.has(key)) continue;
		if (row.kind === "PAYMENT" && !paidDays.has(row.reportDay)) continue;
		failures.set(key, {
			kind: row.kind as Kind,
			reportDay: row.reportDay,
			reasonCode: row.reasonCode,
		});
	}
	return { reports: list, failures: [...failures.values()] };
}
