/**
 * Runs on the owner's computer, in a normal terminal. Reads a bank PDF and
 * writes a fixture without names, numbers, days or amounts. No network.
 *
 *   node --import tsx scripts/statement-fixture.ts --sample sample.pdf
 *   node --import tsx scripts/statement-fixture.ts sample.pdf fixture.json
 *
 * How to check the result: docs/BANK_DOCUMENT_FIXTURES.md
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { readPdf } from "../frontend/src/lib/pdf-text";
import { checkFixture, readsBack, toFixture } from "./helpers/statement-fixture";
import { SAMPLE, syntheticPdf } from "./helpers/synthetic-pdf";

const stop = (message: string): never => {
	console.error(message);
	process.exit(1);
};
/** A file error names the path, and a path can hold a name. */
const file = <T>(work: () => T): T => {
	try {
		return work();
	} catch (error) {
		return stop(
			`The file was not read or written: ${(error as { code?: string }).code ?? "ERROR"}`,
		);
	}
};
const write = (path: string, data: string | Uint8Array) => {
	if (existsSync(path)) stop("The result already exists; nothing was written.");
	file(() => writeFileSync(path, data, { mode: 0o600, flag: "wx" }));
};

const [from, to] = process.argv.slice(2);
if (!from || !to || process.argv.length !== 4) {
	stop("Use: statement-fixture.ts <document.pdf> <fixture.json>");
} else if (from === "--sample") {
	write(to, syntheticPdf(SAMPLE));
	console.log(`${basename(to)}: an invented statement, to try this command with.`);
} else {
	if (!existsSync(from)) stop("The PDF was not found.");
	const read = await readPdf(pdfjs, new Uint8Array(file(() => readFileSync(from))));
	if ("error" in read) stop(`The PDF was not read: ${read.error}`);
	else {
		const fixture = toFixture(read.lines);
		const left = checkFixture(fixture);
		// Only the number: the terminal may be shared or recorded.
		if (left.length > 0) {
			stop(`${left.length} words were not replaced; nothing was written.`);
		}
		write(
			to,
			`{"format":${JSON.stringify(fixture.format)},"original":${JSON.stringify(fixture.original)},"lines":[\n${fixture.lines
				.map((line) => JSON.stringify(line))
				.join(",\n")}\n]}\n`,
		);
		console.log(
			`${basename(to)}: ${read.pages} pages, ${fixture.lines.length} lines, ${
				"rows" in fixture.original
					? `${fixture.original.rows} movements were read from the original`
					: `the table was not read (${fixture.original.error})`
			}.`,
		);
		if (!readsBack(fixture)) {
			console.log(
				"WARNING: this fixture is safe, but the reader does not read it as it read the original. Say this when you share it.",
			);
		}
		if (read.unread.length > 0) {
			console.log(`Pages without text that can be read: ${read.unread.join(", ")}`);
		}
		console.log("Words that stayed as printed:");
		console.log(
			[
				...new Set(
					fixture.lines
						.flat()
						.flatMap((cell) => cell.text.split(" "))
						.filter((word) => /\p{L}/u.test(word) && !/^X+$/.test(word)),
				),
			]
				.sort((a, b) => a.localeCompare(b, "tr"))
				.join(", "),
		);
	}
}
