// @vitest-environment node
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { describe, expect, it } from "vitest";
import { SAMPLE, syntheticPdf } from "../../scripts/helpers/synthetic-pdf";
import { linesOf, readPdf } from "../src/lib/pdf-text";
import { readStatementTable } from "../src/lib/statement-table";

const read = (data: Uint8Array) => readPdf(pdfjs, data);
const item = (str: string, x: number, y: number, over: object = {}) => ({
	str,
	width: str.length * 5,
	transform: [9, 0, 0, 9, x, y],
	...over,
});

describe("text of a PDF", () => {
	it("reads a document into lines, and the lines into movements", async () => {
		const result = await read(syntheticPdf(SAMPLE));
		if ("error" in result) throw new Error(result.error);
		expect(result.pages).toBe(2);
		expect(readStatementTable(result.lines)).toEqual({
			rows: [
				{
					date: "2090-01-03",
					description: "DENEME MARKET İSTANBUL",
					amount: "1234.56",
					mark: "NONE",
				},
				{
					date: "2090-01-05",
					description: "ÖRNEK KAFE",
					amount: "85.00",
					mark: "NONE",
				},
				{
					date: "2090-01-09",
					description: "ÖDEMENİZ İÇİN TEŞEKKÜRLER",
					amount: "-1000.00",
					mark: "MINUS",
				},
			],
			skipped: ["Toplam 319,56"],
			quiet: [],
		});
	});

	it("names the pages on which it can read nothing", async () => {
		const [first = []] = SAMPLE;
		const result = await read(syntheticPdf([first, [], first]));
		expect(result).toMatchObject({ pages: 3, unread: [2] });
		// The end of a page is an empty line.
		expect(
			"lines" in result && result.lines.filter((line) => line.length === 0),
		).toHaveLength(3);
	});

	it("does not take a page that is printed sideways as read", async () => {
		const turned = (str: string) =>
			item(str, 5, 5, { transform: [0, 9, -9, 0, 5, 5] });
		const pages = [
			[item("Başlık", 1, 1)],
			[turned("05.01.2090 MARKET 100,00"), item("1", 1, 1)],
		];
		const library = {
			getDocument: () => ({
				promise: Promise.resolve({
					numPages: 2,
					getPage: async (n: number) => ({
						getTextContent: async () => ({ items: pages[n - 1] ?? [] }),
					}),
				}),
				destroy: async () => {},
			}),
		};
		expect(await readPdf(library, new Uint8Array(1))).toMatchObject({
			unread: [2],
		});
	});

	it("puts text of one height on one line, top to bottom", () => {
		expect(
			linesOf([
				item("B", 100, 700.4),
				item("C", 10, 680),
				item("A", 10, 700),
				item(" ", 60, 700),
				// Printed up the side of the page: not a part of a line.
				item("KENAR", 5, 700, { transform: [0, 9, -9, 0, 5, 700] }),
			]).map((line) => line.map((i) => i.text)),
		).toEqual([["A", " ", "B"], ["C"]]);
	});

	it("names what it cannot read", async () => {
		expect(await read(new TextEncoder().encode("no pdf"))).toEqual({
			error: "NOT_A_PDF",
		});
		expect(await read(syntheticPdf([[]]))).toEqual({ error: "NO_TEXT" });
		expect(await read(new Uint8Array(10 * 1024 * 1024 + 1))).toEqual({
			error: "TOO_LARGE",
		});
		expect(
			await read(syntheticPdf(Array.from({ length: 61 }, () => [[[1, "a"]]]))),
		).toEqual({ error: "TOO_MANY_PAGES" });
	});

	it("names a document with a password", async () => {
		const locked = {
			getDocument: () => ({
				promise: Promise.reject(
					Object.assign(new Error("x"), { name: "PasswordException" }),
				),
				destroy: async () => {},
			}),
		};
		expect(await readPdf(locked as never, new Uint8Array(1))).toEqual({
			error: "PASSWORD",
		});
	});

	it("gives up on a document that takes too long", async () => {
		let destroyed = false;
		const slow = {
			getDocument: () => ({
				promise: new Promise(() => {}),
				destroy: async () => {
					destroyed = true;
				},
			}),
		};
		expect(await readPdf(slow as never, new Uint8Array(1), 5)).toEqual({
			error: "TOO_SLOW",
		});
		expect(destroyed).toBe(true);
	});
});
