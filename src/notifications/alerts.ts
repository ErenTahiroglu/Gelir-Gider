/**
 * Critical alerts (S12): statement due, income ending, projected shortage.
 * One place says when a condition holds, so creating an alert and checking it
 * again before the push cannot disagree.
 */
import { sql } from "drizzle-orm";
import { confirmedIncomeEnds, projectedCash } from "../cash-flow/service";
import type { DatabaseTransaction } from "../db/client";
import { incomeSources, midasAccounts, notificationEvents } from "../db/schema";
import type { NotificationType } from "../db/schema/notifications";
import { istanbulLocalHourToUtcInstant } from "./calendar";

/** DEC-3 look-ahead windows, in days. Not yet configurable by the owner. */
export const ALERT_WINDOW_DAYS = {
	statementDue: 3,
	incomeEnding: 30,
	projectedDeficit: 14,
} as const;
const ALERT_HOUR = 10;

export function addDays(day: string, count: number): string {
	return new Date(Date.parse(`${day}T00:00:00Z`) + count * 86_400_000)
		.toISOString()
		.slice(0, 10);
}

/**
 * Creates today's event of an alert, unless it is already known: created
 * today, pushed successfully, or nobody to push to. A push that failed is
 * therefore raised again on a later day while the condition holds.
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
		/** Only events after this day count as known. */
		knownSince?: string;
		payload: object;
	},
): Promise<number> {
	const key = `${alert.base}:${alert.localDate}`;
	const since = alert.knownSince
		? sql`AND e.scheduled_local_date > ${alert.knownSince}`
		: sql``;
	const known = await tx.execute(sql`
		SELECT 1 AS known FROM notification_events e
		WHERE e.user_id = ${alert.userId}
		  AND starts_with(e.dedupe_key, ${`${alert.base}:`})
		  ${since}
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

/** Confirmed ends inside the window. A forecast end never alerts. */
export async function endingIncomes(
	tx: DatabaseTransaction,
	userId: string,
	today: string,
) {
	const last = addDays(today, ALERT_WINDOW_DAYS.incomeEnding);
	return (await confirmedIncomeEnds(tx, userId)).filter(
		(end) => end.date >= today && end.date <= last,
	);
}

export async function hasProjectedShortage(
	tx: DatabaseTransaction,
	userId: string,
	today: string,
): Promise<boolean> {
	const cash = await projectedCash(
		tx,
		userId,
		today,
		ALERT_WINDOW_DAYS.projectedDeficit,
	);
	return cash !== null && cash < 0n;
}

export function buildIncomeEndingPayload(endDate: string) {
	return {
		title: "Gelir sona eriyor",
		body: "Kayıtlı bir gelirin yakında sona eriyor. Uygulamada kontrol et.",
		data: { type: "INCOME_ENDING", endDate, deepLink: "/" },
	};
}

export function buildProjectedDeficitPayload() {
	return {
		title: "Nakit açığı riski",
		body: "Kayıtlara göre nakit, yaklaşan ödemeleri karşılamayabilir. Uygulamada kontrol et.",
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
		if (!(await hasProjectedShortage(tx, userId, localDate))) continue;
		eventsCreated += await raiseAlertInTransaction(tx, {
			userId,
			type: "PROJECTED_DEFICIT",
			subjectId: userId,
			base: "DEFICIT",
			localDate,
			knownSince: addDays(localDate, -ALERT_WINDOW_DAYS.projectedDeficit),
			payload: buildProjectedDeficitPayload(),
		});
	}
	return { eventsCreated };
}
