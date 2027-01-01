/**
 * A backup of corrected records must restore into an empty database, on two
 * disposable in-memory PGlite databases at head schema.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-restore-roundtrip-verify.ts
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { BACKUP_CHUNK_SIZE, exportDatabaseSnapshot } from "../src/backups/export.ts";
import { computeTableContentHash } from "../src/backups/manifest.ts";
import { getBackupTableDescriptors } from "../src/backups/registry.ts";
import { setDatabaseFactoryOverrideForTest } from "../src/db/client.ts";
import { seedCorrectedRecords } from "./helpers/restore-records.ts";
import {
	computeRestoreOrderFromSchema,
	insertSnapshotRows,
} from "./restore-backup.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migDir = path.join(root, "migrations");
const journal = JSON.parse(
	readFileSync(path.join(migDir, "meta/_journal.json"), "utf8"),
) as { entries: { tag: string }[] };

let pass = 0;
let fail = 0;
const check = (cond: boolean, name: string, extra = "") => {
	if (cond) pass++;
	else fail++;
	console.log(`  ${cond ? "✓" : "✗"} ${name}${extra ? ` ${extra}` : ""}`);
};

async function makeDb() {
	const pg = new PGlite();
	await pg.query("SET timezone='UTC'");
	for (const entry of journal.entries) {
		const raw = readFileSync(path.join(migDir, `${entry.tag}.sql`), "utf8");
		for (const chunk of raw.split(/-->\s*statement-breakpoint/)) {
			if (chunk.trim()) await pg.exec(chunk.trim());
		}
	}
	// biome-ignore lint/suspicious/noExplicitAny: cross-driver drizzle client
	return { pg, db: drizzle(pg as any) as any };
}
const descriptors = getBackupTableDescriptors();
/** Table name to content hash, for every backed-up table. */
const hashes = async (tables: { tableName: string; rows: object[] }[]) => {
	const out: Record<string, string> = {};
	for (const t of tables) {
		out[t.tableName] = (
			await computeTableContentHash(t.rows as Record<string, unknown>[])
		).hash;
	}
	return out;
};

const source = await makeDb();
setDatabaseFactoryOverrideForTest(() => source.db);
await seedCorrectedRecords(source.db, (text, params) =>
	source.pg.query(text, params),
);

const exported = await source.db.transaction(
	// biome-ignore lint/suspicious/noExplicitAny: drizzle tx
	(tx: any) => exportDatabaseSnapshot(tx),
);
const expected = await hashes(exported.tables);

const target = await makeDb();
const restore = () =>
	// biome-ignore lint/suspicious/noExplicitAny: drizzle tx
	target.db.transaction(async (tx: any) => {
		await insertSnapshotRows(
			tx,
			exported.tables,
			descriptors,
			computeRestoreOrderFromSchema(),
			1,
		);
	});
let restored = false;
try {
	await restore();
	restored = true;
	check(true, "corrected and cancelled records restore");
} catch (e) {
	const err = e as Error & { cause?: Error };
	check(
		false,
		"corrected and cancelled records restore",
		(err.cause?.message ?? err.message).slice(0, 200),
	);
}

if (restored) {
	const again = await target.db.transaction(
		// biome-ignore lint/suspicious/noExplicitAny: drizzle tx
		(tx: any) => exportDatabaseSnapshot(tx),
	);
	check(
		JSON.stringify(await hashes(again.tables)) === JSON.stringify(expected),
		"the restored data is identical",
	);
	// The guards are active again afterwards.
	let refused = false;
	try {
		await target.pg.query(
			"update family_funded_consumption_revisions set amount = 1",
		);
	} catch (e) {
		refused = (e as Error).message.includes("immutable");
	}
	check(refused, "append-only guards are active after the restore");
}

// More rows than one read, in a table whose key is not called "id".
const many = "credit_card_purchase_split_revision_seals";
await target.pg.exec("set session_replication_role = replica");
await target.pg.exec(`delete from ${many}`);
await target.pg.exec(
	`insert into ${many} (split_revision_id) select gen_random_uuid() from generate_series(1, ${BACKUP_CHUNK_SIZE + 1})`,
);
const large = await target.db
	// biome-ignore lint/suspicious/noExplicitAny: drizzle tx
	.transaction((tx: any) => exportDatabaseSnapshot(tx))
	.catch((e: Error) => e);
const count = large.tables?.find(
	(t: { tableName: string }) => t.tableName === many,
)?.rowCount;
check(
	count === BACKUP_CHUNK_SIZE + 1,
	"a table with more rows than one read is exported one time",
	count === undefined ? String(large) : "",
);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
