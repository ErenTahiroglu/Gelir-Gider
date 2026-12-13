// The precache check must fail the build above 460,800 bytes (DEC-9).
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const script = resolve(__dirname, "../../scripts/report-precache-size.mjs");
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

/** A fake build whose one precached file does not compress. */
function check(bytes: number) {
	const dir = mkdtempSync(join(tmpdir(), "precache-"));
	dirs.push(dir);
	mkdirSync(join(dir, "dist"));
	writeFileSync(join(dir, "dist/a.js"), randomBytes(bytes));
	writeFileSync(join(dir, "dist/sw.js"), 'x([{url:"a.js",revision:null}])');
	return spawnSync(process.execPath, [script], {
		cwd: dir,
		encoding: "utf8",
	});
}

describe("precache budget", () => {
	it("passes a precache under the limit", () => {
		expect(check(450_000).status).toBe(0);
	});

	it("fails a precache over the limit and says by how much", () => {
		const run = check(461_000);
		expect(run.status).not.toBe(0);
		expect(run.stderr).toContain("460800");
	});
});
