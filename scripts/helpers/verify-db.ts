/**
 * A disposable database at head schema for a verify script: PGlite in memory,
 * or with --real a new database on a local PostgreSQL. Never a remote one.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzleNode } from "drizzle-orm/node-postgres";
import { drizzle as drizzleLite } from "drizzle-orm/pglite";
import pgDriver from "pg";
import {
	type Database,
	setDatabaseFactoryOverrideForTest,
} from "../../src/db/client.ts";

const migDir = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../migrations",
);

interface Raw {
	query: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>;
	exec: (sql: string) => Promise<unknown>;
}

export const REAL = process.argv.includes("--real");
export const USER = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

async function connect(label: string) {
	if (!REAL) {
		const lite = new PGlite();
		return {
			pg: {
				query: (sql: string, params?: unknown[]) => lite.query(sql, params),
				exec: (sql: string) => lite.exec(sql),
			} as Raw,
			// biome-ignore lint/suspicious/noExplicitAny: cross-driver drizzle client
			db: drizzleLite(lite as any) as unknown as Database,
			close: () => lite.close(),
		};
	}
	const url = new URL(
		process.env.DATABASE_URL ||
			"postgresql://test:test@127.0.0.1:5432/gelirgider_test",
	);
	if (!["127.0.0.1", "localhost"].includes(url.hostname)) {
		console.error("Refusing to run: DATABASE_URL must point to localhost.");
		process.exit(1);
	}
	const admin = new pgDriver.Client({
		connectionString: url.href,
		connectionTimeoutMillis: 2000,
	});
	try {
		await admin.connect();
	} catch {
		if (process.env.CI) {
			console.error("Fatal: PostgreSQL service is not reachable in CI");
			process.exit(1);
		}
		console.log("[INFO] Real PostgreSQL not reachable. Skipping locally.");
		process.exit(0);
	}
	const name = `${label}_verify_${process.pid}`;
	await admin.query(`create database ${name}`);
	url.pathname = `/${name}`;
	const client = new pgDriver.Client({ connectionString: url.href });
	await client.connect();
	const pool = new pgDriver.Pool({ connectionString: url.href });
	return {
		pg: {
			query: (sql: string, params?: unknown[]) => client.query(sql, params),
			exec: (sql: string) => client.query(sql),
		} as unknown as Raw,
		db: drizzleNode(pool) as unknown as Database,
		close: async () => {
			await pool.end();
			await client.end();
			await admin.query(`drop database ${name}`);
			await admin.end();
		},
	};
}

/** All migrations applied and one user. The services use this database. */
export async function openVerifyDatabase(label: string) {
	const opened = await connect(label);
	const { pg, db } = opened;
	await pg.query("SET timezone='UTC'");
	const journal = JSON.parse(
		readFileSync(path.join(migDir, "meta/_journal.json"), "utf8"),
	) as { entries: { tag: string }[] };
	for (const entry of journal.entries) {
		const text = readFileSync(path.join(migDir, `${entry.tag}.sql`), "utf8");
		for (const chunk of text.split(/-->\s*statement-breakpoint/)) {
			if (chunk.trim()) await pg.exec(chunk.trim());
		}
	}
	await pg.query(
		"insert into users (id, display_name, currency, timezone, auth_initialized_at) values ($1,'U','TRY','Europe/Istanbul',now())",
		[USER],
	);
	setDatabaseFactoryOverrideForTest(() => db);
	return opened;
}

let pass = 0;
let fail = 0;

export function eq(a: unknown, b: unknown, name: string) {
	const ok = JSON.stringify(a) === JSON.stringify(b);
	if (ok) pass++;
	else fail++;
	console.log(
		`  ${ok ? "✓" : "✗"} ${name}${ok ? "" : ` got ${JSON.stringify(a)}`}`,
	);
}

/** The stable error code of a refused call, or OK. */
export async function codeOf(work: () => Promise<unknown>) {
	try {
		await work();
		return "OK";
	} catch (err) {
		return (err as { code?: string }).code ?? "ERROR";
	}
}

export async function finish(close: () => Promise<unknown>) {
	console.log(`\n${pass} passed, ${fail} failed`);
	await close();
	process.exit(fail ? 1 : 0);
}
