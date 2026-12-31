/** Family money on record (DEC-3P): what was repaid and what the owner holds. */
import { desc, eq } from "drizzle-orm";
import type { DatabaseOrTransaction } from "../db/client";
import { familyMoneyRevisions as revisions } from "../db/schema/family-consumption";
import { parsePositiveMoneyString } from "../ledger/money";
import { currentRevisions, recordedBefore } from "../lib/current-revisions";

export type FamilyMoneyRow = typeof revisions.$inferSelect;

const cents = (row: FamilyMoneyRow) =>
	parsePositiveMoneyString(row.amount).cents;
const sum = (rows: FamilyMoneyRow[]) =>
	rows.reduce((total, row) => total + cents(row), 0n);

export const toFamilyMoney = (row: FamilyMoneyRow) => ({
	entryId: row.entryId,
	revisionNo: row.revisionNo,
	kind: row.kind,
	consumptionId: row.consumptionId,
	route: row.route,
	occurredOn: row.occurredOn,
	amount: row.amount,
	assetAccountId: row.assetAccountId,
	note: row.note,
});

/** Entries that were not withdrawn, newest first. */
export async function familyMoneyOf(
	db: DatabaseOrTransaction,
	userId: string,
	knownUntil?: Date,
) {
	const rows = await db
		.select()
		.from(revisions)
		.where(eq(revisions.userId, userId))
		.orderBy(desc(revisions.occurredOn), desc(revisions.createdAt));
	return currentRevisions(
		recordedBefore(rows, knownUntil),
		(row) => row.entryId,
	);
}

/** What other people paid back for one purchase, by any route. */
export const repaidOf = (rows: FamilyMoneyRow[], consumptionId: string) =>
	sum(rows.filter((row) => row.consumptionId === consumptionId));

const onOwnerAccount = (row: FamilyMoneyRow) => row.assetAccountId !== null;
const signed = (row: FamilyMoneyRow) =>
	row.kind === "HANDOVER" ? -cents(row) : cents(row);

/** Received by the owner and not yet passed on. */
export const heldOf = (rows: FamilyMoneyRow[]) =>
	rows.filter(onOwnerAccount).reduce((total, row) => total + signed(row), 0n);

/**
 * The part of the held money that the counted accounts must cover. An account
 * that is not counted covers what it received, as long as the money is still
 * there; all the rest comes from the counted ones.
 */
export async function heldInCounted(
	rows: FamilyMoneyRow[],
	counted: ReadonlySet<string>,
	balanceOf: (accountId: string) => Promise<bigint>,
) {
	let held = heldOf(rows);
	const elsewhere = new Map<string, bigint>();
	for (const row of rows) {
		const id = row.assetAccountId;
		if (id && !counted.has(id)) {
			elsewhere.set(id, (elsewhere.get(id) ?? 0n) + signed(row));
		}
	}
	for (const [id, received] of elsewhere) {
		const balance = await balanceOf(id);
		const there = balance < received ? balance : received;
		if (there > 0n) held -= there;
	}
	return held > 0n ? held : 0n;
}
