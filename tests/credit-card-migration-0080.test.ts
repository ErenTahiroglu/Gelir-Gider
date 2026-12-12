import { describe, expect, it } from "vitest";
import migration0058Sql from "../migrations/0058_fix_credit_card_canonical_payload_null_key_bypass.sql?raw";
import migration0080Sql from "../migrations/0080_allow_cross_day_purchase_void_revision.sql?raw";

/**
 * Static shape checks for migration 0080 (G1E-C). Behaviour is verified against
 * a real PostgreSQL engine in scripts/pg-purchase-void-verify.ts (PGlite, incl.
 * the 0079 -> 0080 upgrade path) and scripts/pg-real-concurrency-verify.ts.
 */
describe("Migration 0080: cross-day purchase VOID revision", () => {
	const sql = migration0080Sql;
	const fnBody = (src: string) => {
		const start = src.indexOf(
			"CREATE OR REPLACE FUNCTION trg_fn_guard_cc_liability_event_revision_insert()",
		);
		const end = src.indexOf("$$ LANGUAGE plpgsql;", start);
		return src.slice(start, end);
	};

	it("replaces only the liability event revision guard function", () => {
		expect(sql.match(/CREATE OR REPLACE FUNCTION [a-z_]+\(\)/g)).toEqual([
			"CREATE OR REPLACE FUNCTION trg_fn_guard_cc_liability_event_revision_insert()",
		]);
	});

	it("does not disable, drop or alter any trigger, constraint or table", () => {
		expect(sql).not.toMatch(/DISABLE\s+TRIGGER/i);
		expect(sql).not.toMatch(/DROP\s+(TRIGGER|CONSTRAINT|TABLE|FUNCTION)/i);
		expect(sql).not.toMatch(/ALTER\s+TABLE/i);
		expect(sql).not.toMatch(/session_replication_role/i);
	});

	it("keeps the Istanbul purchase_date rule for CREATE and UPDATE", () => {
		expect(sql).toContain(
			"v_expected_purchase_date := (NEW.occurred_at AT TIME ZONE 'Europe/Istanbul')::date;",
		);
		expect(sql).toMatch(
			/ELSE\s+-- CREATE and UPDATE: unchanged rule from migration 0058\./,
		);
	});

	it("makes VOID copy the previous revision forward instead of using the Istanbul rule", () => {
		expect(sql).toContain("IF NEW.operation = 'VOID' THEN");
		for (const col of [
			"purchase_date",
			"amount",
			"budget_category",
			"merchant",
			"description",
			"installment_count",
		]) {
			expect(sql).toContain(`NEW.${col} IS DISTINCT FROM v_latest.${col}`);
		}
	});

	it("carries over every other guard from 0058 unchanged", () => {
		const old = fnBody(migration0058Sql);
		const neu = fnBody(sql);
		// Everything outside the purchase_date block must be byte-identical.
		const strip = (s: string) =>
			s.replace(
				/(\t\tIF NEW\.operation = 'VOID' THEN[\s\S]*?\t\tEND IF;\n)(?=\n\t\t-- Exact canonical payload binding)/,
				"",
			);
		const oldRule =
			"\t\tv_expected_purchase_date := (NEW.occurred_at AT TIME ZONE 'Europe/Istanbul')::date;\n\t\tIF NEW.purchase_date != v_expected_purchase_date THEN\n\t\t\tRAISE EXCEPTION 'purchase_date % must match Istanbul date % from occurred_at %',\n\t\t\t\tNEW.purchase_date, v_expected_purchase_date, NEW.occurred_at;\n\t\tEND IF;\n";
		expect(old).toContain(oldRule);
		expect(strip(neu)).not.toContain("DISTINCT FROM v_latest.purchase_date");
		expect(
			neu.replace(
				/\t\tIF NEW\.operation = 'VOID' THEN[\s\S]*?\t\tEND IF;\n(?=\n\t\t-- Exact canonical payload binding)/,
				oldRule,
			),
		).toBe(old);
	});

	it("preserves the 0058 missing-JSON-key guards and the FOR UPDATE anchor lock", () => {
		const re =
			/COALESCE\(jsonb_typeof\(v_can_rev\.payload->'[a-zA-Z]+'\), ''\) != '(string|number)'/g;
		const before = fnBody(migration0058Sql).match(re)?.length ?? 0;
		const after = sql.match(re)?.length ?? 0;
		expect(before).toBeGreaterThan(0);
		expect(after).toBe(before);
		expect(sql).toContain(
			"SELECT * INTO v_event FROM credit_card_liability_events WHERE id = NEW.event_id FOR UPDATE;",
		);
	});

	it("is registered last in the migration journal", async () => {
		const journal = (await import("../migrations/meta/_journal.json"))
			.default as {
			entries: { idx: number; tag: string }[];
		};
		const last = journal.entries[journal.entries.length - 1];
		expect(last?.tag).toBe("0080_allow_cross_day_purchase_void_revision");
		expect(last?.idx).toBe(80);
	});
});
