/**
 * The V3 period report (D-7R, D-8): a sealed record of facts and qualified
 * figures, one per day on which marked cards were paid and one per planned
 * month that ended. A report reads only what was recorded before its cutoff,
 * so it can be built again from the records. Records that come later give a
 * new version; the old one stays. It moves no money, writes no plan and
 * computes no surplus. Version 2 tables are neither read nor written here.
 */
import {
	and,
	asc,
	desc,
	eq,
	exists,
	gte,
	inArray,
	not,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { canonicalJsonStringify } from "../budget/checkpoint-canonical-v2";
import { cardDebtTotal } from "../cash-flow/service";
import { getServerNow } from "../credit-cards/clock";
import type { Database, DatabaseTransaction } from "../db/client";
import {
	budgetV3ReportAttempts as attempts,
	budgetV3ReportCards as cards,
	budgetV3ReportChecks as checks,
	budgetV3PlanRevisions as plans,
	budgetV3Reports as reports,
	budgetV3ReportRequests as requests,
} from "../db/schema/budget-v3";
import {
	creditCardRevisions,
	creditCardStatementRevisions,
	creditCards,
} from "../db/schema/credit-cards";
import { getIstanbulCalendarDate } from "../income/calendar";
import { consumptionBetween } from "../spending/consumption";
import {
	endOf,
	figures,
	lastDayOfMonth,
	lineReasons,
	money,
	nextDay,
	startOf,
} from "./figures";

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
/** How long after its first cutoff a report is compared with the records. */
const CHECK_DAYS = 62;
/** And how long after a failure it is tried in any case. */
const RETRY_DAYS = 7;
/** Changes when the same records would give another report. */
const MODEL = "period-report-3";
const DAY_MS = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

type Request = typeof requests.$inferSelect;

const recordedOn = (request: Request) =>
	getIstanbulCalendarDate(request.createdAt);

/** The payments that stood at the end of the day they were recorded on. */
async function standingPayments(tx: DatabaseTransaction, userId: string) {
	const all = await tx
		.select()
		.from(requests)
		.where(eq(requests.userId, userId))
		.orderBy(asc(requests.createdAt), asc(requests.id));
	const revisions = all.length
		? await tx
				.select({
					statementId: creditCardStatementRevisions.statementId,
					status: creditCardStatementRevisions.status,
					paymentEventId: creditCardStatementRevisions.paymentEventId,
					createdAt: creditCardStatementRevisions.createdAt,
				})
				.from(creditCardStatementRevisions)
				.where(
					inArray(creditCardStatementRevisions.statementId, [
						...new Set(all.map((r) => r.statementId)),
					]),
				)
				.orderBy(asc(creditCardStatementRevisions.revisionNo))
		: [];
	const byStatement = new Map<string, typeof revisions>();
	for (const revision of revisions) {
		const chain = byStatement.get(revision.statementId);
		if (chain) chain.push(revision);
		else byStatement.set(revision.statementId, [revision]);
	}
	/** Whether this payment still stood, as recorded before `at`. */
	const paidAt = (request: Request, at: Date) => {
		const latest = byStatement
			.get(request.statementId)
			?.filter((revision) => revision.createdAt < at)
			.at(-1);
		return (
			latest?.status === "PAID" &&
			latest.paymentEventId === request.paymentEventId
		);
	};
	return {
		all,
		standing: all.filter((r) => paidAt(r, endOf(recordedOn(r)))),
		paidAt,
	};
}

/** Null when every payment of the day was reopened on that day. */
async function paymentReport(
	tx: DatabaseTransaction,
	userId: string,
	day: string,
	knownUntil: Date,
) {
	const { all, standing, paidAt } = await standingPayments(tx, userId);
	const today = standing.filter((r) => recordedOn(r) === day);
	if (!today.length) return null;

	// From the days, not from which reports exist or what was reopened later:
	// the windows of two reports never overlap, in any version.
	const previous = standing
		.map(recordedOn)
		.filter((d) => d < day)
		.sort()
		.at(-1);
	const since = previous ? nextDay(previous) : `${day.slice(0, 7)}-01`;
	const { lines, reasons, body, inputs } = await figures(
		tx,
		userId,
		day,
		knownUntil,
		since,
	);
	const sinceLines = await consumptionBetween(
		tx,
		userId,
		startOf(since),
		endOf(day),
		knownUntil,
	);
	// These totals can reach into an earlier month than the window.
	for (const reason of lineReasons(sinceLines)) reasons.add(reason);
	const payments = [];
	for (const r of today) {
		const stillPaid = paidAt(r, knownUntil);
		if (!stillPaid) reasons.add("PAYMENT_REOPENED_LATER");
		payments.push({
			creditCardId: r.creditCardId,
			statementId: r.statementId,
			paidAt: r.paidAt.toISOString(),
			stillPaid,
			followsReopen: all.some(
				(other) =>
					other.statementId === r.statementId && other.createdAt < r.createdAt,
			),
		});
	}
	const sum = (family: boolean) =>
		money(
			sinceLines
				.filter((l) => (l.source === "FAMILY") === family)
				.reduce((total, l) => total + l.cents, 0n),
		);
	return {
		model: MODEL,
		...body,
		kind: "PAYMENT",
		reportDay: day,
		sincePrevious: {
			from: since,
			through: day,
			own: sum(false),
			family: sum(true),
		},
		payments,
		// At the end of the day, not when the report was built.
		cardDebt: {
			total: money(
				await cardDebtTotal(tx, userId, { until: endOf(day), knownUntil }),
			),
			through: day,
		},
		state: "QUALIFIED",
		reasons: [...reasons].sort(),
		inputs: {
			...inputs,
			records: [...lines, ...sinceLines]
				.flatMap((l) => l.inputIds)
				.filter((id, i, ids) => ids.indexOf(id) === i)
				.sort(),
			requestIds: today.map((r) => r.id),
			statementRevisionIds: today.map((r) => r.payRevisionId),
		},
	};
}

async function monthEndReport(
	tx: DatabaseTransaction,
	userId: string,
	firstDay: string,
	knownUntil: Date,
) {
	const { lines, reasons, body, inputs } = await figures(
		tx,
		userId,
		lastDayOfMonth(firstDay),
		knownUntil,
	);
	return {
		model: MODEL,
		...body,
		kind: "MONTH_END",
		reportDay: firstDay,
		state: "QUALIFIED",
		reasons: [...reasons].sort(),
		inputs: { ...inputs, records: lines.flatMap((l) => l.inputIds).sort() },
	};
}

// --- building ---------------------------------------------------------------

type Kind = "PAYMENT" | "MONTH_END";
interface Subject {
	userId: string;
	kind: Kind;
	day: string;
}

/**
 * The report of one subject from what was recorded before the cutoff. The same
 * cutoff gives the same report at any later time.
 */
export const composeReport = (
	tx: DatabaseTransaction,
	{ userId, kind, day }: Subject,
	knownUntil: Date,
) =>
	kind === "PAYMENT"
		? paymentReport(tx, userId, day, knownUntil)
		: monthEndReport(tx, userId, day, knownUntil);

/** Fixed by the day, so a late run gives the same first report. */
const firstCutoff = ({ kind, day }: Subject) =>
	kind === "PAYMENT"
		? endOf(day)
		: new Date(
				endOf(lastDayOfMonth(day)).getTime() + (MONTH_END_DAY - 1) * DAY_MS,
			);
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
	// Until the fourth day has settled, the month before is open for late records.
	const open = getIstanbulCalendarDate(
		new Date(now.getTime() - (MONTH_END_DAY - 1) * DAY_MS - SETTLE_MS),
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

type Stored = typeof reports.$inferSelect;

const isDamaged = async (row: Stored) =>
	(await hash(canonicalJsonStringify(row.reportJson))) !==
	row.reportFingerprint;

/** What a reader sees: another record behind an equal figure is no change. */
const seen = (report: unknown) => {
	const {
		inputs: _,
		knownUntil: __,
		model: ___,
		familyCoverage,
		...rest
	} = report as Record<string, unknown>;
	const coverage = familyCoverage as { state?: unknown } | undefined;
	return canonicalJsonStringify({ ...rest, coverage: coverage?.state ?? null });
};

async function latestReport(
	db: Database | DatabaseTransaction,
	{ userId, kind, day }: Subject,
) {
	const [row] = await db
		.select()
		.from(reports)
		.where(
			and(
				eq(reports.userId, userId),
				eq(reports.kind, kind),
				eq(reports.reportDay, day),
			),
		)
		.orderBy(desc(reports.revisionNo))
		.limit(1);
	return row;
}

/** Writes the first report, or a new version when the records say otherwise. */
function build(db: Database, subject: Subject, knownUntil: Date) {
	const { userId, kind, day } = subject;
	return db.transaction(
		async (tx) => {
			await lock(tx, userId);
			const latest = await latestReport(tx, subject);
			if (latest && latest.knownUntil >= knownUntil) return false;
			const report = await composeReport(tx, subject, knownUntil);
			if (!report) return false;
			const damaged = latest !== undefined && (await isDamaged(latest));
			if (latest && !damaged && seen(latest.reportJson) === seen(report)) {
				return false;
			}
			const text = canonicalJsonStringify(report);
			await tx.insert(reports).values({
				userId,
				kind,
				reportDay: day,
				knownUntil,
				reportJson: JSON.parse(text),
				reportFingerprint: await hash(text),
				...(latest && {
					revisionNo: latest.revisionNo + 1,
					supersedesReportId: latest.id,
					supersedeReason: damaged
						? "STORED_REPORT_DAMAGED"
						: (latest.reportJson as { model?: unknown }).model !== report.model
							? "REPORT_FORMAT_CHANGED"
							: "RECORDS_CHANGED",
				}),
			});
			return true;
		},
		// One view of the records for all figures of one report.
		{ isolationLevel: "repeatable read" },
	);
}

async function recordFailure(db: Database, subject: Subject, err: unknown) {
	const { code, cause } = err as { code?: unknown; cause?: { code?: unknown } };
	const reason = code ?? cause?.code;
	await db.insert(attempts).values({
		userId: subject.userId,
		kind: subject.kind,
		reportDay: subject.day,
		// A code only: an error message can carry amounts or names.
		reasonCode:
			typeof reason === "string" && /^[A-Z0-9_]{1,64}$/.test(reason)
				? reason
				: "REPORT_BUILD_FAILED",
		createdAt: getServerNow(),
	});
}

/**
 * Compares the reports of the last weeks with the records once a day. The
 * cutoff is the start of the day, after a while for commits that were open.
 */
async function checkReports(db: Database, now: Date) {
	const result = { superseded: 0, failed: 0 };
	const today = getIstanbulCalendarDate(now);
	const knownUntil = startOf(today);
	if (now.getTime() < knownUntil.getTime() + SETTLE_MS) return result;
	const checked = new Set(
		(
			await db
				.select({ userId: checks.userId })
				.from(checks)
				.where(gte(checks.checkDay, today))
		).map((row) => row.userId),
	);
	// A report that failed lately is still tried after its last day.
	const failedLately = await db
		.select()
		.from(attempts)
		.where(
			gte(
				attempts.createdAt,
				new Date(knownUntil.getTime() - RETRY_DAYS * DAY_MS),
			),
		);
	const retried = new Set(
		failedLately.map((r) => keyOf({ ...r, day: r.reportDay })),
	);
	const oldest = new Date(knownUntil.getTime() - CHECK_DAYS * DAY_MS);
	const byUser = new Map<string, Subject[]>();
	for (const row of await db
		.select({
			userId: reports.userId,
			kind: reports.kind,
			day: reports.reportDay,
			knownUntil: reports.knownUntil,
		})
		.from(reports)
		.where(eq(reports.revisionNo, 1))
		.orderBy(asc(reports.reportDay))) {
		if (checked.has(row.userId)) continue;
		if (row.knownUntil <= oldest && !retried.has(keyOf(row))) continue;
		const subject = {
			userId: row.userId,
			kind: row.kind as Kind,
			day: row.day,
		};
		byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), subject]);
	}
	// A report that keeps failing does not make every run read all of them.
	const failing = new Map<string, Subject>();
	for (const row of failedLately) {
		if (row.createdAt < knownUntil) continue;
		const subject = {
			userId: row.userId,
			kind: row.kind as Kind,
			day: row.reportDay,
		};
		if (byUser.get(row.userId)?.some((s) => keyOf(s) === keyOf(subject))) {
			failing.set(keyOf(subject), subject);
		}
	}
	for (const subject of failing.values()) {
		if (!(await mayTry(db, subject, now))) byUser.delete(subject.userId);
	}
	for (const [userId, subjects] of byUser) {
		let failed = 0;
		for (const subject of subjects) {
			try {
				if (await build(db, subject, knownUntil)) result.superseded += 1;
			} catch (err) {
				// Another run wrote it while this one waited: not a failure.
				const latest = await latestReport(db, subject).catch(() => undefined);
				if (latest && latest.knownUntil >= knownUntil) continue;
				failed += 1;
				await recordFailure(db, subject, err).catch(() => undefined);
			}
		}
		result.failed += failed;
		// A day with a failure stays open for the next run.
		if (!failed) {
			await db
				.insert(checks)
				.values({ userId, checkDay: today })
				.onConflictDoNothing();
		}
	}
	return result;
}

/** Builds what is due. A failure is recorded and does not stop the others. */
export async function processMonthReports({ db }: { db: Database }) {
	const now = getServerNow();
	const result = { built: 0, superseded: 0, failed: 0 };
	for (const subject of await dueSubjects(db, now)) {
		// Nothing about one subject may stop the others.
		try {
			if (!(await mayTry(db, subject, now))) continue;
			if (await build(db, subject, firstCutoff(subject))) result.built += 1;
		} catch (err) {
			try {
				// Another run wrote it while this one waited: not a failure.
				if (await latestReport(db, subject)) continue;
				result.failed += 1;
				await recordFailure(db, subject, err);
			} catch {
				result.failed += 1;
			}
		}
	}
	const { superseded, failed } = await checkReports(db, now);
	result.superseded = superseded;
	result.failed += failed;
	return result;
}

/** A stored report for a reader. The ids it was built from stay here. */
async function shown(row: Stored) {
	const damaged = await isDamaged(row);
	const { inputs: _, ...report } = row.reportJson as Record<string, unknown>;
	return {
		id: row.id,
		revisionNo: row.revisionNo,
		createdAt: row.createdAt.toISOString(),
		knownUntil: row.knownUntil.toISOString(),
		supersedeReason: row.supersedeReason,
		damaged,
		report: damaged ? null : report,
	};
}

export async function listMonthReports(db: Database, userId: string) {
	const newer = alias(reports, "newer");
	const latest = await db
		.select()
		.from(reports)
		.where(
			and(
				eq(reports.userId, userId),
				not(
					exists(
						db
							.select({ id: newer.id })
							.from(newer)
							.where(eq(newer.supersedesReportId, reports.id)),
					),
				),
			),
		)
		.orderBy(desc(reports.reportDay), desc(reports.createdAt))
		.limit(24);
	const oldest = latest.at(-1)?.reportDay;
	const versions = oldest
		? await db
				.select()
				.from(reports)
				.where(and(eq(reports.userId, userId), gte(reports.reportDay, oldest)))
				.orderBy(desc(reports.revisionNo))
		: [];
	const list = await Promise.all(
		latest.map(async (row) => ({
			...(await shown(row)),
			kind: row.kind as Kind,
			reportDay: row.reportDay,
			earlier: await Promise.all(
				versions
					.filter(
						(v) =>
							v.kind === row.kind &&
							v.reportDay === row.reportDay &&
							v.revisionNo < row.revisionNo,
					)
					.map(shown),
			),
		})),
	);
	// Every written report counts, not only the ones listed.
	const done = new Map(
		(
			await db
				.select({
					kind: reports.kind,
					day: reports.reportDay,
					at: reports.createdAt,
				})
				.from(reports)
				.where(eq(reports.userId, userId))
				.orderBy(asc(reports.revisionNo))
		).map((r) => [`${r.kind}|${r.day}`, r.at]),
	);
	const [lastCheck] = await db
		.select({ day: checks.checkDay })
		.from(checks)
		.where(eq(checks.userId, userId))
		.orderBy(desc(checks.checkDay))
		.limit(1);
	// A day on which every payment was reopened has nothing to report.
	const paidDays = new Set(
		(await db.transaction((tx) => standingPayments(tx, userId))).standing.map(
			recordedOn,
		),
	);
	const failures = new Map<
		string,
		{ kind: Kind; reportDay: string; reasonCode: string; hasReport: boolean }
	>();
	for (const row of await db
		.select()
		.from(attempts)
		.where(eq(attempts.userId, userId))
		.orderBy(asc(attempts.createdAt))) {
		const key = `${row.kind}|${row.reportDay}`;
		const written = done.get(key);
		// A later version or a good check of all reports made up for it.
		if (
			written &&
			(row.createdAt <= written ||
				getIstanbulCalendarDate(row.createdAt) <= (lastCheck?.day ?? ""))
		) {
			continue;
		}
		if (row.kind === "PAYMENT" && !paidDays.has(row.reportDay)) continue;
		failures.set(key, {
			kind: row.kind as Kind,
			reportDay: row.reportDay,
			reasonCode: row.reasonCode,
			hasReport: written !== undefined,
		});
	}
	return { reports: list, failures: [...failures.values()] };
}
