import { describe, expect, it } from "vitest";
import type { Database } from "../src/db/client";
import { inSnapshot } from "../src/db/snapshot";

/** The part of a drizzle session that is used, with a counter. */
function fakeDatabase() {
	const sent: string[] = [];
	const client = {
		query: async (config: { text: string }, params?: unknown[]) => {
			sent.push(config.text);
			if (config.text.includes("broken")) throw new Error("broken");
			return { rows: [[config.text, params]] };
		},
	};
	const session = { client };
	const options: unknown[] = [];
	const db = {
		transaction: async (
			run: (tx: unknown) => Promise<unknown>,
			config: unknown,
		) => {
			options.push(config);
			return run({ session });
		},
	};
	return { db: db as unknown as Database, sent, session, client, options };
}
const ask = (tx: unknown, text: string, params: unknown[] = [], rowMode = "") =>
	(tx as ReturnType<typeof fakeDatabase>).session.client.query(
		{ text, rowMode } as { text: string },
		params,
	);

describe("one snapshot", () => {
	it("asks the database a question only once", async () => {
		const { db, sent, options } = fakeDatabase();
		const answers = await inSnapshot(db, async (tx) => [
			await ask(tx, "select 1", ["a"]),
			await ask(tx, "select 1", ["a"]),
			await ask(tx, "select 1", ["b"]),
			await ask(tx, "select 1", ["a"], "array"),
		]);
		expect(sent).toHaveLength(3);
		expect(answers[1]).toEqual(answers[0]);
		expect(answers[2]).not.toEqual(answers[0]);
		expect(options).toEqual([{ isolationLevel: "repeatable read" }]);
	});

	it("does not remember the clock, a lock or an error, nor anything over a write", async () => {
		const { db, sent } = fakeDatabase();
		await inSnapshot(db, async (tx) => {
			for (const text of [
				"select clock_timestamp()",
				"select pg_advisory_xact_lock(1)",
			]) {
				await ask(tx, text);
				await ask(tx, text);
			}
			await ask(tx, "select 1");
			await ask(tx, "insert into a values (1)");
			await ask(tx, "select 1");
			await ask(tx, "select broken").catch(() => {});
			await ask(tx, "select broken").catch(() => {});
		});
		expect(sent).toHaveLength(9);
	});

	it("gives the connection back as it was, also after an error", async () => {
		const { db, session, client } = fakeDatabase();
		await expect(
			inSnapshot(db, async () => {
				throw new Error("x");
			}),
		).rejects.toThrow("x");
		expect(session.client).toBe(client);
	});
});
