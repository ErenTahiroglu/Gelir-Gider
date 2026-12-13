// @vitest-environment node
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

/** Which modules the first screen needs, read from the build manifest. */

const ROOT = path.resolve(__dirname, "../..");

interface Chunk {
	file: string;
	imports?: string[];
	dynamicImports?: string[];
}
let manifest: Record<string, Chunk>;

beforeAll(() => {
	const file = path.join(ROOT, "dist", ".vite", "manifest.json");
	if (!fs.existsSync(file)) {
		execSync("npm run build", { cwd: ROOT, stdio: "ignore" });
	}
	manifest = JSON.parse(fs.readFileSync(file, "utf8"));
});

function staticGraph(key: string, seen = new Set<string>()): Set<string> {
	if (!seen.has(key)) {
		seen.add(key);
		for (const next of manifest[key]?.imports ?? []) staticGraph(next, seen);
	}
	return seen;
}

/** Vite names the chunk after the module; its manifest key depends on sharing. */
const shellKey = () =>
	Object.keys(manifest).find((key) =>
		/(^|\/)AppShell-[^/]+\.js$/.test(manifest[key]?.file ?? ""),
	) ?? "";

describe("startup graph", () => {
	it("loads the signed-in shell on demand, not with the unlock screen", () => {
		expect(manifest["index.html"]?.dynamicImports).toContain(shellKey());
		expect([...staticGraph("index.html")]).not.toContain(shellKey());
	});

	it("keeps that shell in the precache for offline use", () => {
		const sw = fs.readFileSync(path.join(ROOT, "dist", "sw.js"), "utf8");
		const file = manifest[shellKey()]?.file;
		expect(file).toBeDefined();
		expect(sw).toContain(`"${file}"`);
	});
});
