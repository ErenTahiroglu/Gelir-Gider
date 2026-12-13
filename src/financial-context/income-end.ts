import { and, asc, eq } from "drizzle-orm";
import type { Database, DatabaseOrTransaction } from "../db/client";
import { financialContextRevisions as revisions } from "../db/schema/financial-context";
import { incomeSources } from "../db/schema/income";

export type ContextRow = typeof revisions.$inferSelect;

/** The last revision of each chain, without the withdrawn ones. */
export function currentFacts(rows: ContextRow[]): ContextRow[] {
	const latest = new Map(
		[...rows]
			.sort((a, b) => a.revisionNo - b.revisionNo)
			.map((row) => [row.contextId, row]),
	);
	return [...latest.values()].filter((row) => row.operation !== "VOID");
}

/** Only a confirmed fact changes a figure; a forecast never does by itself. */
export const applies = (row: ContextRow) =>
	row.certainty === "CONFIRMED" && row.state !== "UNCERTAIN";

/**
 * The single answer to "when does this income end?": a confirmed context fact,
 * otherwise the date the source was created with (which cannot be edited).
 */
export async function withConfirmedIncomeEnds<
	T extends { id: string; activeUntil: string | null },
>(
	db: Database | DatabaseOrTransaction,
	userId: string,
	sources: T[],
): Promise<T[]> {
	if (sources.length === 0) return sources;
	const rows = await db
		.select()
		.from(revisions)
		.where(
			and(eq(revisions.userId, userId), eq(revisions.dimension, "INCOME_END")),
		)
		.orderBy(asc(revisions.revisionNo));
	const ends = new Map(
		currentFacts(rows)
			.filter(applies)
			.map((row) => [row.incomeSourceId, row.effectiveDate]),
	);
	return sources.map((source) => {
		const end = ends.get(source.id);
		return end ? { ...source, activeUntil: end } : source;
	});
}

/**
 * The end date for a write that depends on it. The source row stays locked for
 * share, so a change of the end waits for this write.
 */
export async function lockedIncomeEnd(
	tx: DatabaseOrTransaction,
	userId: string,
	source: { id: string; activeUntil: string | null },
): Promise<string | null> {
	await tx
		.select({ id: incomeSources.id })
		.from(incomeSources)
		.where(eq(incomeSources.id, source.id))
		.for("share");
	const [effective] = await withConfirmedIncomeEnds(tx, userId, [source]);
	return effective?.activeUntil ?? null;
}
