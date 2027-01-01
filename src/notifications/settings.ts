/**
 * The owner's alert windows and the accounts that count as available money
 * (S12c). Append-only revisions; no revision means the approved initial values.
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Database, DatabaseTransaction } from "../db/client";
import {
	ledgerAccounts,
	midasAccounts,
	alertSettingRevisions as settings,
} from "../db/schema";
import { PRODUCT_LEDGER_ACCOUNT_PREFIX } from "../ledger/product-accounts";

/** DEC-3 initial values and the range each may take, in days. */
export const ALERT_WINDOWS = {
	statementDueDays: { initial: 3, max: 30 },
	incomeEndingDays: { initial: 30, max: 365 },
	deficitDays: { initial: 14, max: 90 },
	supportRiskDays: { initial: 7, max: 31 },
} as const;
type Window = keyof typeof ALERT_WINDOWS;
const WINDOWS = Object.keys(ALERT_WINDOWS) as Window[];

export type AlertSettings = Record<Window, number> & {
	revisionNo: number;
	liquidAccountIds: string[];
};

export class AlertSettingsError extends Error {
	constructor(
		readonly code: string,
		readonly status: number,
	) {
		super(code);
		this.name = "AlertSettingsError";
	}
}
const invalid = () =>
	new AlertSettingsError("ALERT_SETTINGS_INVALID_INPUT", 400);

const toSettings = (
	row: typeof settings.$inferSelect | undefined,
): AlertSettings => ({
	revisionNo: row?.revisionNo ?? 0,
	statementDueDays:
		row?.statementDueDays ?? ALERT_WINDOWS.statementDueDays.initial,
	incomeEndingDays:
		row?.incomeEndingDays ?? ALERT_WINDOWS.incomeEndingDays.initial,
	deficitDays: row?.deficitDays ?? ALERT_WINDOWS.deficitDays.initial,
	supportRiskDays:
		row?.supportRiskDays ?? ALERT_WINDOWS.supportRiskDays.initial,
	liquidAccountIds: row?.liquidAccountIds ?? [],
});

export async function alertSettingsOf(
	tx: DatabaseTransaction,
	userId: string,
): Promise<AlertSettings> {
	const [row] = await tx
		.select()
		.from(settings)
		.where(eq(settings.userId, userId))
		.orderBy(desc(settings.revisionNo))
		.limit(1);
	return toSettings(row);
}

export async function getAlertSettings(db: Database, userId: string) {
	return db.transaction((tx) => alertSettingsOf(tx, userId));
}

/** The settings with the owner's accounts that can be marked as money. */
export async function getAlertSettingsView(db: Database, userId: string) {
	const settings = await getAlertSettings(db, userId);
	const own = await db
		.select({
			id: ledgerAccounts.id,
			code: ledgerAccounts.code,
			name: ledgerAccounts.name,
			archivedAt: ledgerAccounts.archivedAt,
		})
		.from(ledgerAccounts)
		.where(
			and(
				eq(ledgerAccounts.userId, userId),
				eq(ledgerAccounts.accountType, "ASSET"),
			),
		)
		.orderBy(ledgerAccounts.name);
	// The Midas account always counts, so it is not offered.
	const midas = new Set(
		(
			await db
				.select({ id: midasAccounts.ledgerAccountId })
				.from(midasAccounts)
				.where(eq(midasAccounts.userId, userId))
		).map((row) => row.id),
	);
	return {
		...settings,
		accounts: own
			.filter(
				(a) =>
					a.code.startsWith(PRODUCT_LEDGER_ACCOUNT_PREFIX) &&
					!midas.has(a.id) &&
					// A marked one stays in the list, so the mark can be taken away.
					(!a.archivedAt || settings.liquidAccountIds.includes(a.id)),
			)
			.map(({ id, name }) => ({ id, name })),
	};
}

const ACCOUNT_ID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export async function saveAlertSettings(
	db: Database,
	userId: string,
	input: Record<string, unknown>,
) {
	const windows = Object.fromEntries(
		WINDOWS.map((name) => {
			const days = input[name];
			if (
				!Number.isInteger(days) ||
				(days as number) < 1 ||
				(days as number) > ALERT_WINDOWS[name].max
			) {
				throw invalid();
			}
			return [name, days as number];
		}),
	) as Record<Window, number>;
	const ids = input.liquidAccountIds;
	if (
		!Array.isArray(ids) ||
		ids.length > 50 ||
		ids.some((id) => typeof id !== "string" || !ACCOUNT_ID.test(id))
	) {
		throw invalid();
	}
	const liquidAccountIds = [...new Set(ids as string[])].sort();
	const expected = input.expectedRevisionNo;
	if (!Number.isSafeInteger(expected)) throw invalid();
	const key = String(input.idempotencyKey ?? "").trim();
	if (!key || key.length > 128) throw invalid();
	const fields = { ...windows, liquidAccountIds };

	return db.transaction(async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${`alert-settings:${userId}`}, 0))`,
		);
		const [replay] = await tx
			.select()
			.from(settings)
			.where(
				and(eq(settings.userId, userId), eq(settings.idempotencyKey, key)),
			);
		if (replay) {
			if (
				replay.revisionNo !== (expected as number) + 1 ||
				WINDOWS.some((name) => replay[name] !== fields[name]) ||
				replay.liquidAccountIds.join() !== liquidAccountIds.join()
			) {
				throw new AlertSettingsError(
					"ALERT_SETTINGS_IDEMPOTENCY_CONFLICT",
					409,
				);
			}
			return { ...toSettings(replay), idempotentReplay: true };
		}
		const current = await alertSettingsOf(tx, userId);
		if (current.revisionNo !== expected) {
			throw new AlertSettingsError("ALERT_SETTINGS_REVISION_CONFLICT", 409);
		}
		if (liquidAccountIds.length > 0) {
			const own = await tx
				.select({ code: ledgerAccounts.code })
				.from(ledgerAccounts)
				.where(
					and(
						eq(ledgerAccounts.userId, userId),
						eq(ledgerAccounts.accountType, "ASSET"),
						inArray(ledgerAccounts.id, liquidAccountIds),
					),
				);
			// Only accounts the owner made; system accounts are never money.
			if (
				own.length !== liquidAccountIds.length ||
				own.some((a) => !a.code.startsWith(PRODUCT_LEDGER_ACCOUNT_PREFIX))
			) {
				throw invalid();
			}
		}
		const [row] = await tx
			.insert(settings)
			.values({
				userId,
				revisionNo: current.revisionNo + 1,
				...fields,
				idempotencyKey: key,
			})
			.returning();
		return { ...toSettings(row), idempotentReplay: false };
	});
}
