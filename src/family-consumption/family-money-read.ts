/** Family money on record (DEC-3P): what was repaid and what the owner holds. */
import { and, desc, eq, sql } from "drizzle-orm";
import type { DatabaseOrTransaction } from "../db/client";
import { familyMoneyRevisions as revisions } from "../db/schema/family-consumption";
import { journalEntries, journalLines } from "../db/schema/ledger";
import {
	parsePositiveMoneyString,
	parseSignedAggregateMoneyString,
} from "../ledger/money";
import { currentRevisions, recordedBefore } from "../lib/current-revisions";

/** The liability account of the money that the owner holds. */
export const FAMILY_MONEY_ACCOUNT = "FAMILY_MONEY_HELD";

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

/** By day; on one day money comes before it goes. */
const byDay = (a: FamilyMoneyRow, b: FamilyMoneyRow) =>
	a.occurredOn.localeCompare(b.occurredOn) ||
	Number(a.kind === "HANDOVER") - Number(b.kind === "HANDOVER") ||
	a.createdAt.getTime() - b.createdAt.getTime();

/** On no day more was passed on than had been received by then. */
export function neverShort(rows: FamilyMoneyRow[]) {
	let held = 0n;
	return rows
		.filter(onOwnerAccount)
		.sort(byDay)
		.every((row) => {
			held += signed(row);
			return held >= 0n;
		});
}

/**
 * The part of the held money that the counted accounts must cover. Money that
 * is passed on is taken from its own account first, then from the others that
 * are not counted. What is left on such an account covers itself as long as
 * the balance is there; all the rest comes from the counted accounts.
 */
export async function familyMoneyIn(
	db: DatabaseOrTransaction,
	userId: string,
	counted: ReadonlySet<string>,
) {
	const rows = (await familyMoneyOf(db, userId))
		.filter(onOwnerAccount)
		.sort(
			(a, b) =>
				a.occurredOn.localeCompare(b.occurredOn) ||
				a.createdAt.getTime() - b.createdAt.getTime(),
		);
	// Passed on before the receipt of the same day was recorded.
	let ahead = 0n;
	const left = new Map<string, bigint>();
	const take = (id: string, most: bigint) => {
		const part = left.get(id) ?? 0n;
		const taken = part < most ? part : most;
		left.set(id, part - taken);
		return most - taken;
	};
	for (const row of rows) {
		const own = row.assetAccountId as string;
		if (row.kind !== "HANDOVER") {
			left.set(own, (left.get(own) ?? 0n) + cents(row));
			ahead = take(own, ahead);
			continue;
		}
		let rest = take(own, cents(row));
		const others = [...left.keys()].sort(
			(a, b) => Number(counted.has(a)) - Number(counted.has(b)),
		);
		for (const id of others) rest = take(id, rest);
		ahead += rest;
	}
	let held = 0n;
	for (const [id, part] of left) {
		if (part === 0n) continue;
		held += part;
		if (counted.has(id)) continue;
		const [row] = await db
			.select({
				balance: sql<string>`COALESCE(SUM(${journalLines.debit}) - SUM(${journalLines.credit}), 0)::text`,
			})
			.from(journalLines)
			.innerJoin(
				journalEntries,
				eq(journalEntries.id, journalLines.journalEntryId),
			)
			.where(
				and(
					eq(journalLines.accountId, id),
					eq(journalEntries.status, "POSTED"),
				),
			);
		const balance = parseSignedAggregateMoneyString(row?.balance ?? "0").cents;
		const there = balance < part ? balance : part;
		if (there > 0n) held -= there;
	}
	return held;
}
