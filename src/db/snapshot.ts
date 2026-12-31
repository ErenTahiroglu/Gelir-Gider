import type { Database, DatabaseTransaction } from "./client";

interface Client {
	query(...args: unknown[]): Promise<unknown>;
}

/** Not a plain read, or a read that has another answer each time. */
const NEVER_THE_SAME =
	/clock_timestamp|statement_timestamp|random|nextval|pg_/i;

/**
 * Reads from one snapshot, in which an equal question has an equal answer, so
 * it is sent only once. The parts of a figure load the same facts on their own;
 * without this, one screen needed over a hundred round trips.
 */
export function inSnapshot<T>(
	db: Database,
	read: (tx: DatabaseTransaction) => Promise<T>,
): Promise<T> {
	return db.transaction(
		async (tx) => {
			// All drivers in use (Neon, node-postgres, PGlite) send with `query`.
			// Rows are still mapped to new objects for each caller.
			const { session } = tx as unknown as { session: { client: Client } };
			const { client } = session;
			const known = new Map<string, Promise<unknown>>();
			session.client = {
				query(...args) {
					const [query] = args;
					const text =
						typeof query === "string"
							? query
							: (query as { text: string }).text;
					if (!/^\s*select\b/i.test(text)) {
						known.clear();
						return client.query(...args);
					}
					if (NEVER_THE_SAME.test(text)) return client.query(...args);
					const { rowMode } = (args[2] ?? query) as { rowMode?: string };
					const params = args[1] ?? (query as { values?: unknown }).values;
					const key = JSON.stringify([text, rowMode, params], (_, value) =>
						typeof value === "bigint" ? `${value}n` : value,
					);
					let answer = known.get(key);
					if (!answer) {
						answer = client.query(...args);
						known.set(key, answer);
						answer.catch(() => known.delete(key));
					}
					return answer;
				},
			};
			try {
				return await read(tx);
			} finally {
				session.client = client;
			}
		},
		{ isolationLevel: "repeatable read" },
	);
}
