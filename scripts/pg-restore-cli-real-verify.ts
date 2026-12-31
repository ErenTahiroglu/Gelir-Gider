/**
 * The restore tool itself, on real PostgreSQL, run as a role that owns the
 * tables and is not a superuser: encrypted backup, restore, refusals, rollback
 * and the state of the guards afterwards. Synthetic records only.
 *
 * NON-PRODUCTION. Never reads Neon / private creds.
 * Run:  node --import tsx scripts/pg-restore-cli-real-verify.ts
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import pgDriver from "pg";
import type { BackupBucket } from "../src/backups/bucket.ts";
import { exportDatabaseSnapshot } from "../src/backups/export.ts";
import { computeTableContentHash } from "../src/backups/manifest.ts";
import { runDatabaseBackup } from "../src/backups/service.ts";
import type { Database } from "../src/db/client.ts";
import {
	RESTORE_USER,
	seedCorrectedRecords,
} from "./helpers/restore-records.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migDir = path.join(root, "migrations");
const journal = JSON.parse(
	readFileSync(path.join(migDir, "meta/_journal.json"), "utf8"),
) as { entries: { tag: string }[] };

let pass = 0;
let fail = 0;
const eq = (a: unknown, b: unknown, name: string) => {
	const ok = JSON.stringify(a) === JSON.stringify(b);
	if (ok) pass++;
	else fail++;
	console.log(
		`  ${ok ? "✓" : "✗"} ${name}${ok ? "" : ` got ${JSON.stringify(a)?.slice(0, 300)}`}`,
	);
};

const adminUrl = new URL(
	process.env.DATABASE_URL ||
		"postgresql://test:test@127.0.0.1:5432/gelirgider_test",
);
if (!["127.0.0.1", "localhost"].includes(adminUrl.hostname)) {
	console.error("Refusing to run: DATABASE_URL must point to localhost.");
	process.exit(1);
}
const admin = new pgDriver.Client({
	connectionString: adminUrl.href,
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

const id = process.pid;
const OWNER = `restore_owner_${id}`;
const WRITER = `restore_writer_${id}`;
const password = crypto.randomUUID();
const databases: string[] = [];
for (const role of [OWNER, WRITER]) {
	await admin.query(
		`create role ${role} login nosuperuser nocreatedb nocreaterole password '${password}'`,
	);
}

type Rows = { rows: Record<string, unknown>[] };
/** A database that belongs to the owner role, at head schema. */
async function makeDatabase(label: string) {
	const name = `restore_${label}_${id}`;
	await admin.query(`create database ${name} owner ${OWNER}`);
	databases.push(name);
	const urlFor = (role: string) => {
		const url = new URL(adminUrl.href);
		url.username = role;
		url.password = password;
		url.pathname = `/${name}`;
		return url.href;
	};
	const pool = new pgDriver.Pool({ connectionString: urlFor(OWNER), max: 4 });
	// The database is dropped below, also after a failed check.
	pool.on("error", () => undefined);
	for (const entry of journal.entries) {
		const raw = readFileSync(path.join(migDir, `${entry.tag}.sql`), "utf8");
		for (const chunk of raw.split(/-->\s*statement-breakpoint/)) {
			if (chunk.trim()) await pool.query(chunk.trim());
		}
	}
	return {
		urlFor,
		pool,
		query: (text: string, params?: unknown[]) =>
			pool.query(text, params) as unknown as Promise<Rows>,
		db: drizzle(pool) as unknown as Database,
	};
}
type Target = Awaited<ReturnType<typeof makeDatabase>>;

/** Content hash of every backed-up table. */
const contents = async ({ db }: Target, without: string[] = []) => {
	const { tables } = await db.transaction((tx) => exportDatabaseSnapshot(tx));
	const out: Record<string, string> = {};
	for (const t of tables) {
		if (without.includes(t.tableName)) continue;
		out[t.tableName] = (
			await computeTableContentHash(t.rows as Record<string, unknown>[])
		).hash;
	}
	return out;
};
/** Every trigger of the application and whether it fires. */
const triggers = async (target: Target) =>
	(
		await target.query(
			"select c.relname || '.' || t.tgname || '=' || t.tgenabled::text as t from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace where not t.tgisinternal and n.nspname = 'public' order by 1",
		)
	).rows.map((r) => r.t as string);
const rowCount = async (target: Target) =>
	Number(
		(
			await target.query(
				"select (select count(*) from users) + (select count(*) from journal_entries) + (select count(*) from family_funded_consumption_revisions) as n",
			)
		).rows[0]?.n,
	);
const refusal = async (target: Target, text: string) => {
	try {
		await target.query(text);
		return "accepted";
	} catch (err) {
		return /immutable|append-only|forbidden|not allowed|cannot/i.test(
			(err as Error).message,
		)
			? "refused by a guard"
			: (err as Error).message;
	}
};

const dir = mkdtempSync(path.join(tmpdir(), "restore-verify-"));
const key = crypto.getRandomValues(new Uint8Array(32));
const keyText = Buffer.from(key).toString("base64url");
const cli = (file: string, url: string, args: string[] = [], useKey = keyText) => {
	const run = spawnSync(
		process.execPath,
		[
			"--import",
			"tsx",
			"--import",
			path.join(root, "scripts/helpers/node-postgres-driver.ts"),
			path.join(root, "scripts/restore-backup.ts"),
			"--file",
			file,
			...args,
		],
		{
			cwd: root,
			encoding: "utf8",
			env: {
				PATH: process.env.PATH,
				BACKUP_ENCRYPTION_KEY: useKey,
				DATABASE_URL: url,
			},
		},
	);
	return { code: run.status, text: `${run.stdout}${run.stderr}` };
};
const CONFIRM = ["--confirm-empty-target"];

try {
	console.log("-- a backup of corrected records and many rows");
	const source = await makeDatabase("source");
	const { category } = await seedCorrectedRecords(
		source.db,
		// biome-ignore lint/suspicious/noExplicitAny: row type is the caller's
		(text, params) => source.query(text, params) as any,
	);
	const MANY = 6000;
	await source.query(
		`insert into family_funded_consumption_revisions
		 (consumption_id, user_id, revision_no, operation, purchase_date, amount, spending_category_id, budget_category, beneficiary, idempotency_key, revision_fingerprint)
		 select gen_random_uuid(), $1, 1, 'CREATE', date '2026-01-01' + (i % 150), 1 + i % 900, $2, 'MANDATORY_EXPENSE', 'SELF', 'many-' || i, repeat('0', 64)
		 from generate_series(1, ${MANY}) i`,
		[RESTORE_USER, category],
	);
	type Stored = { body: Uint8Array; metadata?: Record<string, string> | undefined };
	const stored = new Map<string, Stored>();
	const object = (name: string) => {
		const found = stored.get(name);
		if (!found) return null;
		const { body, metadata } = found;
		return {
			key: name,
			size: body.byteLength,
			uploaded: new Date(),
			customMetadata: metadata,
			arrayBuffer: async () => body.slice().buffer as ArrayBuffer,
		};
	};
	const bucket: BackupBucket = {
		put: async (name, body, options) =>
			void stored.set(name, { body, metadata: options?.customMetadata }),
		get: async (name) => object(name),
		head: async (name) => object(name),
		delete: async (name) => void stored.delete(name),
		list: async () => ({ objects: [], truncated: false }),
	};
	const backup = await runDatabaseBackup({
		db: source.db,
		bucket,
		encryptionKey: key,
		keyId: "v1",
		scheduledAt: new Date(),
	});
	eq(
		[backup.status, backup.safeErrorCode],
		["COMPLETED", null],
		"the encrypted backup is written",
	);
	const sealed = stored.get(backup.objectKey ?? "")?.body as Uint8Array;
	const file = path.join(dir, "backup.ggbak");
	writeFileSync(file, sealed);
	eq(
		[/MANDATORY_EXPENSE|Market/.test(Buffer.from(sealed).toString("utf8"))],
		[false],
		"and shows nothing of the records",
	);

	const target = await makeDatabase("target");
	const guardsBefore = await triggers(target);
	const targetUrl = target.urlFor(OWNER);

	console.log("-- refusals that write nothing");
	eq(cli(file, targetUrl).code, 1, "without the confirmation flag");
	eq(
		cli(file, targetUrl, CONFIRM, Buffer.alloc(32, 7).toString("base64url"))
			.code,
		1,
		"with another key",
	);
	eq(
		cli(file, targetUrl, [...CONFIRM, "--expect-key-id", "v2"]).code,
		1,
		"with another key id",
	);
	const envelope = JSON.parse(Buffer.from(sealed).toString("utf8"));
	const changed = path.join(dir, "changed.ggbak");
	writeFileSync(
		changed,
		JSON.stringify({ ...envelope, backupId: "19990101" }),
	);
	eq(cli(changed, targetUrl, CONFIRM).code, 1, "with a changed header");
	eq(await rowCount(target), 0, "the target is still empty");

	console.log("-- a role that does not own the tables");
	await target.query(
		`grant select, insert, update, delete, truncate on all tables in schema public to ${WRITER}`,
	);
	const notOwner = cli(file, target.urlFor(WRITER), CONFIRM);
	eq(
		[notOwner.code, /42501/.test(notOwner.text)],
		[1, true],
		"stops with a privilege error",
	);
	eq(await rowCount(target), 0, "and writes nothing");
	eq(await triggers(target), guardsBefore, "the guards are as before");

	console.log("-- a failure in the middle");
	await target.query(
		"alter table family_funded_consumption_revisions add constraint only_small check (amount < 500)",
	);
	const broken = cli(file, targetUrl, CONFIRM);
	eq(
		[broken.code, /23514/.test(broken.text)],
		[1, true],
		"a refused row stops the restore",
	);
	eq(
		[await rowCount(target), await triggers(target)],
		[0, guardsBefore],
		"nothing stays and the guards fire",
	);
	await target.query(
		"alter table family_funded_consumption_revisions drop constraint only_small",
	);
	// The target rounds amounts, so only the comparison after writing sees it.
	await target.query(
		"alter table credit_card_revisions alter column credit_limit type numeric(18, 0)",
	);
	const rounded = cli(file, targetUrl, CONFIRM);
	eq(rounded.code, 1, "restored data that differs from the backup is refused");
	eq(
		[await rowCount(target), await triggers(target)],
		[0, guardsBefore],
		"nothing stays and the guards fire",
	);
	await target.query(
		"alter table credit_card_revisions alter column credit_limit type numeric(18, 2)",
	);

	console.log("-- a guard that is already off");
	await target.query(
		"alter table family_funded_consumption_revisions disable trigger user",
	);
	const off = await triggers(target);
	const disabled = cli(file, targetUrl, CONFIRM);
	eq(
		[disabled.code, await rowCount(target)],
		[1, 0],
		"the target is refused as it is not a clean migrated database",
	);
	eq(await triggers(target), off, "and is left as it was");
	await target.query(
		"alter table family_funded_consumption_revisions enable trigger user",
	);

	console.log("-- the restore");
	const done = cli(file, targetUrl, CONFIRM);
	eq(
		[done.code, /Restore complete/.test(done.text)],
		[0, true],
		"a non-superuser owner can restore",
	);
	if (done.code !== 0) console.log(done.text);
	// The backup run itself ends after its snapshot was taken.
	const own = ["backup_run_attempts"];
	eq(
		await contents(target, own),
		await contents(source, own),
		"every table is identical",
	);
	eq(await triggers(target), guardsBefore, "every guard fires again");
	for (const [name, text] of [
		["family record", "update family_funded_consumption_revisions set amount = 1"],
		["journal line", "update journal_lines set debit = 1"],
		["posted entry", "delete from journal_entries"],
		["revision", "update transaction_revisions set revision_no = 9"],
		["context fact", "delete from financial_context_revisions"],
	] as const) {
		eq(await refusal(target, text), "refused by a guard", `${name} is kept`);
	}
	eq(
		(
			await target.query(
				`select
				 (select count(*)::int from (select journal_entry_id from journal_lines group by 1 having sum(debit) <> sum(credit)) x) as unbalanced,
				 (select count(*)::int from transaction_revisions r where r.revision_no > 1 and not exists (select 1 from transaction_revisions p where p.transaction_id = r.transaction_id and p.revision_no = r.revision_no - 1)) as gaps,
				 (select count(*)::int from pg_constraint where not convalidated) as unchecked,
				 (select count(*)::int from journal_entries where status <> 'POSTED') as open_entries`,
			)
		).rows,
		[{ unbalanced: 0, gaps: 0, unchecked: 0, open_entries: 0 }],
		"entries balance, chains have no gap, constraints are valid",
	);
	const balances =
		"select a.code, coalesce(sum(l.debit) - sum(l.credit), 0)::text as net from ledger_accounts a left join journal_lines l on l.account_id = a.id group by 1 order by 1";
	eq(
		(await target.query(balances)).rows,
		(await source.query(balances)).rows,
		"every account has its balance",
	);
	eq(
		[
			cli(file, targetUrl, CONFIRM).code,
			await contents(target, own),
		],
		[1, await contents(source, own)],
		"a second restore is refused and changes nothing",
	);
	// The restored database takes new records.
	await target.query(
		`insert into family_funded_consumption_revisions
		 (consumption_id, user_id, revision_no, operation, purchase_date, amount, spending_category_id, budget_category, beneficiary, idempotency_key, revision_fingerprint)
		 values (gen_random_uuid(), $1, 1, 'CREATE', '2026-06-01', 1, $2, 'MANDATORY_EXPENSE', 'SELF', 'after', repeat('0', 64))`,
		[RESTORE_USER, category],
	);

	await source.pool.end();
	await target.pool.end();
} finally {
	rmSync(dir, { recursive: true, force: true });
	for (const name of databases) {
		await admin.query(`drop database if exists ${name} with (force)`);
	}
	for (const role of [OWNER, WRITER]) await admin.query(`drop role ${role}`);
	await admin.end();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
