/**
 * Critical alerts (S12): statement due, income ending, projected shortage.
 * One place says when a condition holds, so creating an alert and checking it
 * again before the push cannot disagree.
 */
import { sql } from "drizzle-orm";
import { confirmedIncomeEnds, projectShortWindow } from "../cash-flow/service";
import {
	previousMonth,
	supportMonth,
	supportOutlook,
} from "../cash-flow/support-ceiling";
import type { DatabaseTransaction } from "../db/client";
import { incomeSources, midasAccounts, notificationEvents } from "../db/schema";
import type { NotificationType } from "../db/schema/notifications";
import { istanbulLocalHourToUtcInstant } from "./calendar";
import { alertSettingsOf } from "./settings";

const ALERT_HOUR = 10;
/**
 * How long a delivered shortage stays silent while it holds without a break.
 * Not the look-ahead window: a longer window must not mean fewer alerts.
 */
const DEFICIT_QUIET_DAYS = 14;
const SUPPORT_RISK_QUIET_DAYS = 30;

export function addDays(day: string, count: number): string {
	return new Date(Date.parse(`${day}T00:00:00Z`) + count * 86_400_000)
		.toISOString()
		.slice(0, 10);
}

/**
 * Creates today's event of an alert, unless it is already known: created
 * today, pushed successfully, or nobody to push to. A push that failed is
 * therefore raised again on a later day while the condition holds. An event
 * from before the condition last stopped holding does not count.
 */
export async function raiseAlertInTransaction(
	tx: DatabaseTransaction,
	alert: {
		userId: string;
		type: NotificationType;
		subjectId: string;
		/** Identifies the condition; the day is added to make the key. */
		base: string;
		localDate: string;
		/** Events this many days old no longer count. */
		quietDays?: number;
		payload: object;
	},
): Promise<number> {
	const key = `${alert.base}:${alert.localDate}`;
	const since = alert.quietDays
		? sql`AND e.scheduled_local_date > ${addDays(alert.localDate, -alert.quietDays)}`
		: sql``;
	const known = await tx.execute(sql`
		SELECT 1 AS known FROM notification_events e
		WHERE e.user_id = ${alert.userId}
		  AND starts_with(e.dedupe_key, ${`${alert.base}:`})
		  ${since}
		  -- A reset is written on a day without an event, so this day's counts.
		  AND e.scheduled_local_date >= coalesce((
				SELECT max(reset_on) FROM notification_condition_resets
				WHERE user_id = ${alert.userId} AND base = ${alert.base}
			), '-infinity'::date)
		  AND (
			e.dedupe_key = ${key}
			OR EXISTS (
				SELECT 1 FROM notification_deliveries d
				JOIN notification_delivery_attempts a ON a.delivery_id = d.id
				WHERE d.notification_event_id = e.id
				  -- An unknown outcome may have reached the phone: not sent twice.
				  AND (a.status = 'SUCCESS' OR a.error_code = 'DISPATCH_OUTCOME_UNKNOWN')
			)
			OR NOT EXISTS (
				SELECT 1 FROM (
					SELECT DISTINCT ON (subscription_id) status
					FROM push_subscription_revisions
					WHERE user_id = ${alert.userId}
					ORDER BY subscription_id, revision_no DESC
				) latest WHERE latest.status = 'ACTIVE'
			)
		  )
		LIMIT 1`);
	const rows = (known as unknown as { rows?: unknown[] }).rows ?? known;
	if ((rows as unknown[]).length > 0) return 0;

	const created = await tx
		.insert(notificationEvents)
		.values({
			userId: alert.userId,
			notificationType: alert.type,
			subjectId: alert.subjectId,
			dedupeKey: key,
			scheduledLocalDate: alert.localDate,
			scheduledFor: istanbulLocalHourToUtcInstant(alert.localDate, ALERT_HOUR),
			payload: alert.payload,
		})
		.onConflictDoNothing()
		.returning({ id: notificationEvents.id });
	return created.length;
}

/**
 * Records that a condition with an earlier alert does not hold. Not on the day
 * of the alert: a change undone within a day is the same condition.
 */
async function noteConditionCleared(
	tx: DatabaseTransaction,
	userId: string,
	base: string,
	localDate: string,
): Promise<void> {
	await tx.execute(sql`
		INSERT INTO notification_condition_resets (user_id, base, reset_on)
		SELECT ${userId}::uuid, ${base}::varchar, ${localDate}::date
		WHERE EXISTS (
			SELECT 1 FROM notification_events e
			WHERE e.user_id = ${userId}
			  AND starts_with(e.dedupe_key, ${`${base}:`})
			  AND e.scheduled_local_date >= coalesce((
					SELECT max(reset_on) FROM notification_condition_resets
					WHERE user_id = ${userId} AND base = ${base}
				), '-infinity'::date)
		)
		AND NOT EXISTS (
			SELECT 1 FROM notification_events e
			WHERE e.user_id = ${userId}
			  AND starts_with(e.dedupe_key, ${`${base}:`})
			  AND e.scheduled_local_date >= ${localDate}::date
		)
		ON CONFLICT DO NOTHING`);
}

/** Confirmed ends inside the window. A forecast end never alerts. */
export async function endingIncomes(
	tx: DatabaseTransaction,
	userId: string,
	today: string,
) {
	const { incomeEndingDays } = await alertSettingsOf(tx, userId);
	const last = addDays(today, incomeEndingDays);
	return (await confirmedIncomeEnds(tx, userId)).filter(
		(end) => end.date >= today && end.date <= last,
	);
}

export async function hasProjectedShortage(
	tx: DatabaseTransaction,
	userId: string,
	today: string,
): Promise<boolean> {
	const { deficitDays } = await alertSettingsOf(tx, userId);
	const short = await projectShortWindow(tx, userId, today, deficitDays);
	return short !== null && short.minimum < 0n;
}

/** A text that says nothing about the owner's money on a lock screen. */
const DISCREET = {
	title: "Gelir-Gider uyarısı",
	body: "Uygulamada bakman gereken bir uyarı var.",
};

export function buildIncomeEndingPayload(endDate: string) {
	return {
		...DISCREET,
		data: { type: "INCOME_ENDING", endDate, deepLink: "/" },
	};
}

export function buildProjectedDeficitPayload() {
	return {
		...DISCREET,
		data: { type: "PROJECTED_DEFICIT", deepLink: "/" },
	};
}

export async function materializeIncomeEndingEventsInTransaction(
	tx: DatabaseTransaction,
	localDate: string,
): Promise<{ eventsCreated: number }> {
	const users = await tx
		.selectDistinct({ userId: incomeSources.userId })
		.from(incomeSources);
	let eventsCreated = 0;
	for (const { userId } of users) {
		for (const end of await endingIncomes(tx, userId, localDate)) {
			eventsCreated += await raiseAlertInTransaction(tx, {
				userId,
				type: "INCOME_ENDING",
				subjectId: end.sourceId,
				base: `INCOME_END:${end.sourceId}:${end.date}`,
				localDate,
				payload: buildIncomeEndingPayload(end.date),
			});
		}
	}
	return { eventsCreated };
}

export async function materializeProjectedDeficitEventsInTransaction(
	tx: DatabaseTransaction,
	localDate: string,
): Promise<{ eventsCreated: number }> {
	const users = await tx
		.selectDistinct({ userId: midasAccounts.userId })
		.from(midasAccounts);
	let eventsCreated = 0;
	for (const { userId } of users) {
		if (!(await hasProjectedShortage(tx, userId, localDate))) {
			await noteConditionCleared(tx, userId, "DEFICIT", localDate);
			continue;
		}
		eventsCreated += await raiseAlertInTransaction(tx, {
			userId,
			type: "PROJECTED_DEFICIT",
			subjectId: userId,
			base: "DEFICIT",
			localDate,
			quietDays: DEFICIT_QUIET_DAYS,
			payload: buildProjectedDeficitPayload(),
		});
	}
	return { eventsCreated };
}

const LEVELS = ["REACHED", "EXCEEDED"] as const;

export function buildSupportUsedPayload(month: string, level: string) {
	return {
		...DISCREET,
		data: { type: "SUPPORT_CEILING_USED", month, level, deepLink: "/" },
	};
}

export function buildSupportRiskPayload(month: string) {
	return {
		...DISCREET,
		data: { type: "SUPPORT_CEILING_RISK", month, deepLink: "/" },
	};
}

/**
 * A month's ceiling reached, and then exceeded: each said once. The month that
 * just ended is still looked at on the first days, for late records.
 */
export async function materializeSupportUsedEventsInTransaction(
	tx: DatabaseTransaction,
	localDate: string,
): Promise<{ eventsCreated: number }> {
	const users = await tx
		.selectDistinct({ userId: incomeSources.userId })
		.from(incomeSources);
	const current = localDate.slice(0, 7);
	const months =
		Number(localDate.slice(8)) <= 3
			? [previousMonth(current), current]
			: [current];
	let eventsCreated = 0;
	for (const { userId } of users) {
		for (const month of months) {
			const { state, ceilingInForce } = await supportMonth(
				tx,
				userId,
				month,
				localDate,
			);
			for (const level of LEVELS) {
				const base = `SUPPORT_USED:${month}:${level}`;
				if (ceilingInForce && state === level) {
					eventsCreated += await raiseAlertInTransaction(tx, {
						userId,
						type: "SUPPORT_CEILING_USED",
						subjectId: userId,
						base,
						localDate,
						payload: buildSupportUsedPayload(month, level),
					});
				} else if (
					!ceilingInForce ||
					!(level === "REACHED" && state === "EXCEEDED")
				) {
					await noteConditionCleared(tx, userId, base, localDate);
				}
			}
		}
	}
	return { eventsCreated };
}

export async function materializeSupportRiskEventsInTransaction(
	tx: DatabaseTransaction,
	localDate: string,
): Promise<{ eventsCreated: number }> {
	const users = await tx
		.selectDistinct({ userId: midasAccounts.userId })
		.from(midasAccounts);
	let eventsCreated = 0;
	for (const { userId } of users) {
		// One condition, whichever month: a month leaving the window is not
		// a new risk. The payload names the first exceeding month.
		const { months } = await supportOutlook(tx, userId, localDate);
		const first = months.find((m) => m.state === "EXCEEDS");
		if (!first) {
			await noteConditionCleared(tx, userId, "SUPPORT_RISK", localDate);
			continue;
		}
		eventsCreated += await raiseAlertInTransaction(tx, {
			userId,
			type: "SUPPORT_CEILING_RISK",
			subjectId: userId,
			base: "SUPPORT_RISK",
			localDate,
			quietDays: SUPPORT_RISK_QUIET_DAYS,
			payload: buildSupportRiskPayload(first.month),
		});
	}
	return { eventsCreated };
}
