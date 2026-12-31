import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

const SRC = path.resolve(__dirname, "../src");
const files = (fs.readdirSync(SRC, { recursive: true }) as string[]).map((f) =>
	path.join(SRC, f),
);
const read = (end: string) =>
	files.filter((f) => f.endsWith(end)).map((f) => fs.readFileSync(f, "utf8"));

/**
 * Names that promise a look of their own: layout helpers, and boxes, texts and
 * fields that more than one screen shares. A name that only marks a place in
 * one screen may be without a style.
 */
const SHARED =
	/^((sm|md|hover):)?(flex|grid|block|inline-(flex|block)|items-|justify-|gap-|space-|[mp][trblxy]?-|(min|max)-w-|w-|text-|font-|rounded|border|bg-|truncate|uppercase|opacity-|shrink-|alert|badge|btn|form-|error-(alert|card)|warning-alert|loading-state|spin$|skeleton|data-table|import-(?!(batch|review)-page|resolver-modal)|status-metric|meta-|details-(row|term|def)|required-star|back-link|page-(actions|header))/;

it("gives a style to every shared class name that a screen uses", () => {
	const styled = new Set(
		read(".css")
			.join("\n")
			.match(/\.(?:[A-Za-z_]|\\.)(?:[\w-]|\\.)*/g)
			?.map((name) => name.slice(1).replaceAll("\\", "")),
	);
	const missing = new Set<string>();
	for (const source of read(".tsx")) {
		for (const [, plain, code] of source.matchAll(
			/className=(?:"([^"]+)"|\{((?:[^{}]|\{[^{}]*\})*)\})/g,
		)) {
			const text =
				plain ??
				[...(code ?? "").matchAll(/["`]([^"`]*)["`]/g)]
					.map((m) => m[1])
					.join(" ")
					.replace(/\$\{[^}]*\}?/g, " ");
			for (const name of text.split(/\s+/)) {
				if (
					/^[a-z][\w:/.\-[\]]*[\w\]]$/.test(name) &&
					SHARED.test(name) &&
					!styled.has(name)
				) {
					missing.add(name);
				}
			}
		}
	}
	expect([...missing].sort()).toEqual([]);
});

it("keeps the text on warning buttons and danger labels readable", () => {
	const css = read(".css").join("\n");
	const rule = (name: string) =>
		css.match(new RegExp(`\\n${name.replace(".", "\\.")} \\{([^}]*)\\}`))?.[1];
	const light = (hex: string) => {
		const [r = 0, g = 0, b = 0] = [1, 3, 5]
			.map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255)
			.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
		return 0.2126 * r + 0.7152 * g + 0.0722 * b;
	};
	for (const name of [".btn-warning", ".btn-warning:hover:not(:disabled)"]) {
		const token = rule(name.replace(/[()]/g, "\\$&"))?.match(
			/background-color: var\((--[\w-]+)\)/,
		)?.[1];
		const color =
			css.match(new RegExp(`${token}: (#\\w{6})`))?.[1] ?? "#ffffff";
		// White text on it
		expect(1.05 / (light(color) + 0.05), name).toBeGreaterThanOrEqual(4.5);
	}
	expect(rule(".badge-danger")).toContain("color: var(--text-danger)");
});
