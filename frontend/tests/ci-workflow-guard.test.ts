// @vitest-environment node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { inspectWorkflow, REQUIRED_JOBS } from "./helpers/ci-workflow";

/**
 * Source check of the CI workflow. It is not evidence of how GitHub behaves;
 * only a real run shows that.
 */

const ROOT = path.resolve(__dirname, "../..");
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");
const workflow = read(".github/workflows/backend-ci.yml");
const packageJson = read("package.json");
const verifyScripts = fs
	.readdirSync(path.join(ROOT, "scripts"))
	.filter((file) => file.endsWith("-verify.ts"));

// biome-ignore lint/suspicious/noExplicitAny: free-form workflow document
type Doc = any;
const violations = (change: (doc: Doc) => void, pkg = packageJson) => {
	const doc = parse(workflow);
	change(doc);
	const text = stringify(doc, { lineWidth: 0 });
	return inspectWorkflow(text, pkg, verifyScripts).join("\n");
};
const stepWith = (doc: Doc, job: string, text: string) =>
	doc.jobs[job].steps.find((s: Doc) => String(s.run ?? "").includes(text));

describe("CI workflow drift guard", () => {
	it("finds nothing wrong with the committed workflow", () => {
		expect(verifyScripts.length).toBeGreaterThan(5);
		expect(inspectWorkflow(workflow, packageJson, verifyScripts)).toEqual([]);
	});

	it.each<[string, (doc: Doc) => void, RegExp]>([
		[
			"a new job that the gate does not need",
			(d) => {
				d.jobs.extra = { "runs-on": "ubuntu-24.04", steps: [] };
			},
			/unexpected job "extra"/,
		],
		[
			"a required job that is gone",
			(d) => {
				delete d.jobs.pglite;
			},
			/required job "pglite" is missing/,
		],
		[
			"a job dropped from needs",
			(d) => {
				d.jobs.gate.needs = d.jobs.gate.needs.filter(
					(n: string) => n !== "audit",
				);
			},
			/gate does not need exactly/,
		],
		[
			"a gate that can be skipped",
			(d) => {
				delete d.jobs.gate.if;
			},
			/gate must run with always\(\)/,
		],
		[
			"a required job made conditional",
			(d) => {
				d.jobs.e2e.if = "github.ref == 'refs/heads/main'";
			},
			/required job "e2e" is conditional/,
		],
		[
			"an ignored failure",
			(d) => {
				stepWith(d, "audit", "npm audit")["continue-on-error"] = true;
			},
			/continue-on-error/,
		],
		[
			"a swallowed exit code",
			(d) => {
				stepWith(d, "pglite", "test:pg").run = "npm run test:pg || true";
			},
			/pglite does not run "npm run test:pg"/,
		],
		[
			"a disabled step",
			(d) => {
				stepWith(d, "backend", "npm run check").if = "false";
			},
			/backend does not run "npm run check"/,
		],
		[
			"UI tests before the build",
			(d) => {
				const steps = d.jobs.frontend.steps;
				const build = steps.indexOf(stepWith(d, "frontend", "npm run build"));
				const [moved] = steps.splice(build, 1);
				steps.push(moved);
			},
			/build must come before "npm run test:ui"/,
		],
		[
			"a lost production audit",
			(d) => {
				d.jobs.audit.steps = d.jobs.audit.steps.filter(
					(s: Doc) => !String(s.run ?? "").includes("--omit=dev"),
				);
			},
			/audit does not run "npm audit --omit=dev/,
		],
		[
			"a deployment step",
			(d) => {
				d.jobs.worker.steps.push({ run: "npx wrangler deploy" });
			},
			/deploys or migrates/,
		],
		[
			"a gate step that can be skipped",
			(d) => {
				d.jobs.gate.steps[0].if = "false";
			},
			/gate script must run unconditionally/,
		],
		[
			"a gate condition with an extra clause",
			(d) => {
				d.jobs.gate.if = "always() && github.event_name == 'push'";
			},
			/gate must run with always\(\)/,
		],
		[
			"a gate fed with something else than the job results",
			(d) => {
				d.jobs.gate.steps[0].env.NEEDS = "{}";
			},
			/gate must read the needs context/,
		],
		[
			"a lost pull-request trigger",
			(d) => {
				delete d.on.pull_request;
			},
			/triggers changed/,
		],
		[
			"a path filter on pushes",
			(d) => {
				d.on.push.paths = ["src/**"];
			},
			/triggers changed/,
		],
		[
			"a deployment action",
			(d) => {
				d.jobs.worker.steps.push({ uses: "cloudflare/wrangler-action@v3" });
			},
			/deploys or migrates/,
		],
	])("reports %s", (_name, change, expected) => {
		expect(violations(change)).toMatch(expected);
	});

	it.each<[string, string, (command: string) => string, RegExp]>([
		["a removed check:ui", "check:ui", () => "", /check:ui lists nothing/],
		[
			"tests dropped from check",
			"check",
			(c) => c.replace(" && npm test", ""),
			/check no longer runs "npm test"/,
		],
		[
			"a verify script dropped from test:pg",
			"test:pg",
			(c) => c.split(" && ").slice(1).join(" && "),
			/pg-runtime-verify\.ts runs in neither/,
		],
	])("reports %s", (_name, script, change, expected) => {
		const pkg = JSON.parse(packageJson);
		pkg.scripts[script] = change(pkg.scripts[script]);
		expect(violations(() => {}, JSON.stringify(pkg))).toMatch(expected);
	});

	it("reports a check:ui command that CI does not run", () => {
		const pkg = JSON.parse(packageJson);
		pkg.scripts["check:ui"] += " && npm run check:new-thing";
		expect(violations(() => {}, JSON.stringify(pkg))).toMatch(
			/CI does not run "npm run check:new-thing"/,
		);
	});

	describe("gate script, run as written with sample job results", () => {
		const script = parse(workflow).jobs.gate.steps[0].run as string;
		const results = () =>
			Object.fromEntries(
				REQUIRED_JOBS.map((job) => [job, { result: "success" }]),
			) as Record<string, { result: string }>;
		const status = (needs: unknown) =>
			spawnSync("bash", ["-e", "-c", script], {
				env: { PATH: process.env.PATH ?? "", NEEDS: JSON.stringify(needs) },
			}).status;

		it("passes only when every required job succeeded", () => {
			expect(status(results())).toBe(0);
			for (const result of ["failure", "cancelled", "skipped"]) {
				expect(status({ ...results(), e2e: { result } })).not.toBe(0);
			}
			const { audit: _gone, ...missing } = results();
			expect(status(missing)).not.toBe(0);
			expect(status({ ...results(), extra: { result: "success" } })).not.toBe(
				0,
			);
		});
	});
});
