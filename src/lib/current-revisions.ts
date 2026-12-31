/** What was recorded before an instant; everything without one. */
export const recordedBefore = <R extends { createdAt: Date }>(
	rows: R[],
	knownUntil: Date | undefined,
): R[] =>
	knownUntil ? rows.filter((row) => row.createdAt < knownUntil) : rows;

/** The current revision of each chain; a voided chain has none. */
export const currentRevisions = <
	R extends { revisionNo: number; operation: string },
>(
	rows: R[],
	chain: (row: R) => string,
): R[] => {
	const latest = new Map<string, R>();
	for (const row of rows) {
		const seen = latest.get(chain(row));
		if (!seen || row.revisionNo > seen.revisionNo) latest.set(chain(row), row);
	}
	return [...latest.values()].filter((row) => row.operation !== "VOID");
};
