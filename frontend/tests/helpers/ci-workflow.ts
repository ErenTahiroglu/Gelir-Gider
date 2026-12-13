import { parse } from "yaml";

/**
 * What the CI workflow must keep. A job added to the workflow has to be listed
 * here: as required (the gate needs it) or as optional.
 */
export const REQUIRED_JOBS = [
	"backend",
	"frontend",
	"bundle",
	"e2e",
	"pglite",
	"postgres",
	"audit",
	"worker",
];
export const OPTIONAL_JOBS: string[] = [];
const GATE = "gate";

/** Commands each job must run, as whole lines of a step. */
const COMMANDS: Record<string, string[]> = {
	backend: ["npm run check"],
	e2e: ["npm run test:e2e"],
	pglite: ["npm run test:pg"],
	postgres: ["npm run test:pg:real"],
	audit: [
		"npm audit --audit-level=high",
		"npm audit --omit=dev --audit-level=high",
	],
	worker: ["npx wrangler deploy --dry-run", "npx drizzle-kit generate"],
};
/** A step may carry only these conditions and still count. */
const HARMLESS_IF = new Set([undefined, "success() || failure()"]);
const DEPLOYS =
	/wrangler\s+(deploy(?!\s+--dry-run)|versions\s+(upload|deploy)|pages\s+deploy|d1\s+migrations\s+apply|rollback)|wrangler-action|npm run deploy|db:migrate|drizzle-kit\s+(migrate|push)/;
/** Parts of `npm run check` that must stay. */
const CHECK_PARTS = [
	"npm run cf-typegen",
	"npm run typecheck",
	"npm run lint",
	"npm run format:check",
	"npm test",
];
// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub expression
const ALWAYS = new Set(["always()", "${{ always() }}"]);

interface Step {
	run?: string;
	uses?: string;
	env?: Record<string, string>;
	if?: string;
	"continue-on-error"?: unknown;
}
interface Job {
	if?: string;
	needs?: string[];
	steps: Step[];
	"continue-on-error"?: unknown;
}

const lines = (step: Step) =>
	String(step.run ?? "")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);

export function inspectWorkflow(
	workflow: string,
	packageJson: string,
	verifyScripts: readonly string[] = [],
): string[] {
	const doc = parse(workflow) as {
		on: unknown;
		jobs: Record<string, Job>;
	};
	const jobs = doc.jobs;
	const found: string[] = [];
	const known = new Set([...REQUIRED_JOBS, ...OPTIONAL_JOBS, GATE]);

	for (const [name, job] of Object.entries(jobs)) {
		if (!known.has(name)) {
			found.push(`unexpected job "${name}": list it as required or optional`);
		}
		if (
			"continue-on-error" in job ||
			job.steps.some((step) => "continue-on-error" in step)
		) {
			found.push(`job "${name}" uses continue-on-error`);
		}
		if (
			job.steps.some((step) =>
				DEPLOYS.test(`${step.run ?? ""} ${step.uses ?? ""}`),
			)
		) {
			found.push(`job "${name}" deploys or migrates`);
		}
	}
	for (const name of REQUIRED_JOBS) {
		if (!jobs[name]) found.push(`required job "${name}" is missing`);
		else if (jobs[name].if !== undefined) {
			found.push(`required job "${name}" is conditional`);
		}
	}

	const gate = jobs[GATE];
	const needs = gate?.needs ?? [];
	if ([...needs].sort().join() !== [...REQUIRED_JOBS].sort().join()) {
		found.push("gate does not need exactly the required jobs");
	}
	if (!ALWAYS.has(String(gate?.if))) {
		found.push("gate must run with always()");
	}
	const count = `length == ${REQUIRED_JOBS.length} `;
	const check = gate?.steps.find((step) => step.run?.includes(count));
	if (!check) {
		found.push(`gate script does not check ${REQUIRED_JOBS.length} results`);
	} else {
		if (check.if !== undefined) {
			found.push("gate script must run unconditionally");
		}
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub expression
		if (check.env?.NEEDS !== "${{ toJSON(needs) }}") {
			found.push("gate must read the needs context");
		}
	}
	const triggers = JSON.stringify(doc.on);
	if (
		triggers !==
		JSON.stringify({
			push: { branches: ["main", "development"] },
			pull_request: { branches: ["main"] },
		})
	) {
		found.push("triggers changed: push main+development, pull_request main");
	}

	/** Position of the step that runs the command unconditionally. */
	const at = (name: string, command: string) =>
		jobs[name]?.steps.findIndex(
			(step) => HARMLESS_IF.has(step.if) && lines(step).includes(command),
		) ?? -1;
	const demand = (name: string, command: string) => {
		if (at(name, command) < 0) found.push(`${name} does not run "${command}"`);
	};
	for (const [name, commands] of Object.entries(COMMANDS)) {
		for (const command of commands) demand(name, command);
	}

	const scripts = (
		JSON.parse(packageJson) as { scripts: Record<string, string> }
	).scripts;
	const parts = (name: string) =>
		(scripts[name] ?? "")
			.split("&&")
			.map((part) => part.trim())
			.filter(Boolean);
	for (const part of CHECK_PARTS) {
		if (!parts("check").includes(part)) {
			found.push(`check no longer runs "${part}"`);
		}
	}
	const pg = `${scripts["test:pg"]} ${scripts["test:pg:real"]}`;
	for (const file of verifyScripts) {
		if (!pg.includes(`scripts/${file}`)) {
			found.push(`${file} runs in neither test:pg nor test:pg:real`);
		}
	}
	// CI lists the parts of check:ui separately; none may be lost.
	if (parts("check:ui").length === 0) found.push("check:ui lists nothing");
	for (const wanted of parts("check:ui")) {
		if (at("frontend", wanted) < 0 && at("bundle", wanted) < 0) {
			found.push(`CI does not run "${wanted}" from check:ui`);
		}
	}
	for (const [name, user] of [
		["frontend", "npm run test:ui"],
		["bundle", "npm run check:bundle"],
		["e2e", "npm run test:e2e"],
		["worker", "npx wrangler deploy --dry-run"],
	] as const) {
		const build = at(name, "npm run build");
		if (build < 0 || build > at(name, user)) {
			found.push(`${name}: the build must come before "${user}"`);
		}
	}
	return found;
}
