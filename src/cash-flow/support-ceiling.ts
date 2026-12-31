/**
 * The family support ceiling (DEC-SC). Two separate questions: how much of a
 * month's ceiling was used, and whether the coming days need more than is left.
 * An unused ceiling is never counted as money.
 */

import { eq } from "drizzle-orm";
import { listSupportReceiptClassifications } from "../budget/support-classification-v2";
import { formatIstanbulPurchaseDate } from "../credit-cards/calendar";
import type { Database, DatabaseTransaction } from "../db/client";
import { familyFundedConsumptionRevisions, incomeSources } from "../db/schema";
import { supportCeilingAsOf } from "../financial-context/service";
import { listIncomeReceipts } from "../income/receipts";
import { parseSignedAggregateMoneyString } from "../ledger/money";
import { currentRevisions, recordedBefore } from "../lib/current-revisions";
import { alertSettingsOf } from "../notifications/settings";
import { projectShortWindow } from "./service";

const cents = (amount: string) => parseSignedAggregateMoneyString(amount).cents;

export type UsedState = "NOT_APPLICABLE" | "BELOW" | "REACHED" | "EXCEEDED";
export type NeedState = "NO_NEED" | "WITHIN" | "EXCEEDS" | "NOT_APPLICABLE";

/** The month before a YYYY-MM month. */
export function previousMonth(month: string): string {
	return new Date(Date.parse(`${month}-01T00:00:00Z`) - 86_400_000)
		.toISOString()
		.slice(0, 7);
}

const lastDayOf = (month: string) => {
	const [year, number] = month.split("-").map(Number) as [number, number];
	return new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10);
};

const istanbulMonth = (at: Date) =>
	new Date(at.getTime() + 3 * 3_600_000).toISOString().slice(0, 7);

/**
 * Support that was really given in a month: family money received as planned or
 * shortfall support, and what the family paid for the owner. Other gifts,
 * repayments and expected support are not support used.
 */
export async function supportMonth(
	tx: DatabaseTransaction,
	userId: string,
	month: string,
	today: string,
	/** Count only what is dated up to this day; the whole month without it. */
	through?: string,
	/** Count only what was recorded before this instant. */
	knownUntil?: Date,
) {
	const counted = (day: string) => !through || day <= through;
	const db = tx as unknown as Database;
	const reasons = new Set(["RECORDS_MAY_BE_INCOMPLETE"]);
	const supportSources = new Set(
		(
			await tx
				.select({ id: incomeSources.id, nature: incomeSources.nature })
				.from(incomeSources)
				.where(eq(incomeSources.userId, userId))
		)
			.filter((s) => s.nature === "SUPPORT")
			.map((s) => s.id),
	);
	const roles = new Map(
		(await listSupportReceiptClassifications({ db, userId, knownUntil })).map(
			(c) => [c.incomeReceiptId, c.supportRole],
		),
	);
	let used = 0n;
	for (const receipt of await listIncomeReceipts({
		db,
		userId,
		knownUntil,
	})) {
		if (
			receipt.status !== "ACTIVE" ||
			!supportSources.has(receipt.sourceId) ||
			istanbulMonth(receipt.receivedAt) !== month ||
			!counted(formatIstanbulPurchaseDate(receipt.receivedAt))
		) {
			continue;
		}
		const role = roles.get(receipt.incomeReceiptId);
		if (!role) reasons.add("SUPPORT_ROLE_MISSING");
		else if (role !== "OTHER_GIFT") used += cents(receipt.amount);
	}
	const paid = currentRevisions(
		recordedBefore(
			await tx
				.select()
				.from(familyFundedConsumptionRevisions)
				.where(eq(familyFundedConsumptionRevisions.userId, userId)),
			knownUntil,
		),
		(row) => row.consumptionId,
	);
	for (const f of paid) {
		if (
			f.beneficiary === "SELF" &&
			f.purchaseDate.slice(0, 7) === month &&
			counted(f.purchaseDate)
		) {
			used += cents(f.amount);
		}
	}

	// The fact in force today, at the end of a past month, or at the start of
	// a later one.
	const current = today.slice(0, 7);
	const day =
		month === current
			? today
			: month < current
				? lastDayOf(month)
				: `${month}-01`;
	const amount = await supportCeilingAsOf(db, userId, day, knownUntil);
	const ceiling = amount === null ? null : cents(amount);
	const state: UsedState =
		ceiling === null
			? "NOT_APPLICABLE"
			: used > ceiling
				? "EXCEEDED"
				: used === ceiling
					? "REACHED"
					: "BELOW";
	return { month, used, ceiling, state, reasons: [...reasons].sort() };
}

/**
 * Whether the coming days need more support than each month has left. The need
 * is the lowest point of the day-by-day projection, which expects no support.
 */
export async function supportOutlook(
	tx: DatabaseTransaction,
	userId: string,
	today: string,
) {
	const { supportRiskDays: days } = await alertSettingsOf(tx, userId);
	const short = await projectShortWindow(tx, userId, today, days);
	if (!short) {
		return {
			days,
			state: "UNAVAILABLE" as const,
			months: [],
			reasons: ["NO_LIQUIDITY_ACCOUNT"],
		};
	}

	const needed = new Map<string, bigint>();
	let covered = 0n;
	for (const { date, minimum } of short.series) {
		const month = date.slice(0, 7);
		const need = minimum < 0n ? -minimum : 0n;
		needed.set(month, (needed.get(month) ?? 0n) + need - covered);
		covered = need;
	}
	const reasons = new Set(short.reasons);
	const months: Array<{
		month: string;
		need: bigint;
		remaining: bigint | null;
		state: NeedState;
	}> = [];
	for (const [month, need] of needed) {
		const used = await supportMonth(tx, userId, month, today);
		for (const reason of used.reasons) reasons.add(reason);
		const remaining =
			used.ceiling === null
				? null
				: used.ceiling > used.used
					? used.ceiling - used.used
					: 0n;
		const state: NeedState =
			need === 0n
				? "NO_NEED"
				: remaining === null
					? "NOT_APPLICABLE"
					: need > remaining
						? "EXCEEDS"
						: "WITHIN";
		months.push({ month, need, remaining, state });
	}
	const state: NeedState =
		(["EXCEEDS", "NOT_APPLICABLE", "WITHIN"] as const).find((s) =>
			months.some((m) => m.state === s),
		) ?? "NO_NEED";
	return { days, state, months, reasons: [...reasons].sort() };
}
