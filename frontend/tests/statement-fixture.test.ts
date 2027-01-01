// @vitest-environment node
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	checkFixture,
	readsBack,
	toFixture,
} from "../../scripts/helpers/statement-fixture";
import { readStatementTable, type TextLine } from "../src/lib/statement-table";

const line = (...cells: [number, string][]): TextLine =>
	cells.map(([x, text]) => ({ x, width: text.length * 5.123, text }));
const document = [
	line([10, "GİZLİ BANKA A.Ş. Sayın Ayşe Yılmaz"]),
	line([10, "IBAN TR12 0006 4000 0011 2345 6789 01"]),
	line([10, "ayse@example.com 0532 123 45 67"]),
	line([10, "İşlem Tarihi"], [100, "Açıklama"], [400, "Tutar (TL)"]),
	line([10, "05.01.2026"], [100, "MARKET KADIKÖY 4417"], [410, "1.234,56"]),
	line([10, "06.01.2026"], [100, "İADE"], [410, "-50,00 TL"]),
	line([10, "07.01.2026"], [100, "Son Ödeme bonus"], [410, "5,00TL"]),
	line([100, "Toplam GIDA"], [410, "1.184,56"]),
	line([10, "Ayşe Ay"]),
	[
		{ x: 10, width: 10, text: "Ay" },
		{ x: 20, width: 10, text: "şe" },
	],
];

describe("a fixture that can be shown to somebody", () => {
	const fixture = toFixture(document);
	const text = JSON.stringify(fixture);

	it("keeps nothing of names, places, numbers, days or amounts", () => {
		for (const secret of [
			"GİZLİ",
			"Ayşe",
			"Yılmaz",
			"TR12",
			"0006",
			"6789",
			"ayse",
			"example",
			"0532",
			"KADIKÖY",
			"4417",
			"2026",
			"234,56",
			"184,56",
			"50,00",
			"GIDA",
			// Bank words can be names, and tell what a movement was.
			"Ay",
			"Ödeme",
			"bonus",
		]) {
			expect(text).not.toContain(secret);
		}
	});

	it("does not keep the exact width of hidden text", () => {
		// The width of a word in a known font can give the word away.
		const widths = fixture.lines.flat().map((cell) => cell.width);
		expect(widths.every((w) => Number.isInteger(w) && w % 5 === 0)).toBe(true);
	});

	it("keeps the layout: the same table is read from it", () => {
		const before = readStatementTable(document);
		const after = readStatementTable(fixture.lines);
		if ("error" in before || "error" in after) throw new Error("unread");
		expect(after.rows.length).toBe(before.rows.length);
		expect(after.rows.map((r) => r.amount.startsWith("-"))).toEqual([
			false,
			true,
			false,
		]);
		expect(text).toContain("İşlem Tarihi");
		expect(text).toContain("Toplam");
		// What the reader said about the original document, without its content.
		expect(fixture.original).toEqual({ rows: 3 });
	});

	it("does not join a long hidden text with the amount beside it", () => {
		const close = [
			document[3] as TextLine,
			line(
				[10, "05.01.2026"],
				[100, "UZUN BİR İŞYERİ ADI VE ŞUBESİ VE ADRESİ VE KODU 12345"],
				[390, "1.234,56"],
			),
		];
		expect(readStatementTable(close)).toHaveProperty("rows");
		expect(readStatementTable(toFixture(close).lines)).toHaveProperty("rows");
	});

	it("writes a table with balances, which do not add up any more", () => {
		const withBalance = [
			line([10, "Tarih"], [100, "Açıklama"], [300, "Tutar"], [400, "Bakiye"]),
			line([10, "05.01.2026"], [100, "A"], [295, "-10,00"], [400, "90,00"]),
			line([10, "06.01.2026"], [100, "B"], [295, "-20,00"], [400, "70,00"]),
		];
		const { original, lines } = toFixture(withBalance);
		expect(original).toEqual({ rows: 2 });
		expect(readStatementTable(lines)).toHaveProperty("error");
		expect(readStatementTable(lines, { checkBalance: false })).toHaveProperty(
			"rows",
		);
	});

	it("refuses a bank word in a line about something else", () => {
		const leaked = structuredClone(fixture);
		leaked.lines[0] = [{ x: 1, width: 5, text: "Kart XXXX" }];
		expect(checkFixture(leaked)).toEqual(["Kart"]);
	});

	it("refuses a file in which anything else remained", () => {
		expect(checkFixture(fixture)).toEqual([]);
		const leaked = structuredClone(fixture);
		leaked.lines[0] = [{ x: 1, width: 5, text: "Ayşe XXXX" }];
		expect(checkFixture(leaked)).toEqual(["Ayşe"]);
	});

	const textOf = (lines: TextLine[]) =>
		toFixture(lines).lines.map((l) => l.map((c) => c.text.replace(/X+/, "X")));

	it("hides a name that is made of listed words", () => {
		expect(
			textOf([
				line([40, "Kalan"], [140, "Ara"]),
				line([40, "Toplam Ara Kalan Para"]),
				line([40, "Kredi Kartı Ödeme Faiz"], [300, "-"]),
				line([40, "Tarih"], [140, "Kalan Ara"]),
			]),
		).toEqual([["X", "X"], ["Toplam X"], ["X", "-"], ["X", "X"]]);
	});

	it("does not show the size of a single amount or of a total in one cell", () => {
		const head = line([10, "Tarih"], [100, "Açıklama"], [300, "Tutar"]);
		const placed = (amounts: string[], at: (text: string) => TextLine) =>
			new Set(
				amounts.map((text) =>
					JSON.stringify(
						toFixture([head, at(text)]).lines[1]?.map(({ x, width }) => [
							x,
							width,
						]),
					),
				),
			).size;
		const small = ["5,00", "345,67"];
		const large = ["1.345,67", "345.678,90"];
		expect(
			placed([...small, ...large], (text) =>
				line([10, "05.01.2026"], [100, "A"], [300, text]),
			),
		).toBe(1);
		// That an amount is 1,000 or more stays visible in its form.
		for (const amounts of [small, large]) {
			expect(placed(amounts, (text) => line([100, `Toplam ${text} TL`]))).toBe(
				1,
			);
		}
	});

	it.each(["left", "right"])(
		"does not show how large an amount is when amounts stand on their %s edge",
		(edge) => {
			const column = [
				"5,00",
				"50,00",
				"500,00",
				"1.500,00",
				"15.000,00 TL",
			].map((text) => {
				const width = text.length * 5;
				return [{ x: edge === "left" ? 400 : 460 - width, width, text }];
			});
			const places = toFixture(column).lines.map(([c]) => [c?.x, c?.width]);
			expect(new Set(places.map(String)).size).toBe(1);
		},
	);

	it("writes a table that is read back in the forms that are supported", () => {
		const day = "05.01.2026";
		const table = (titles: string[], ...rows: string[][]) =>
			[titles, ...rows].map((cells) =>
				line(...cells.map((t, i): [number, string] => [10 + i * 110, t])),
			);
		for (const lines of [
			table(["TARIH", "AÇIKLAMA", "TUTAR"], [day, "A", "10,00"]),
			table(["Tarih", "Açıklama", "Tutar"], [day, "A", "₺10,00"]),
			table(
				["Tarih", "Açıklama", "Taksit Sayısı", "Şube", "Tutar"],
				[day, "A", "1", "B", "10,00"],
			),
			table(
				["Tarih", "Açıklama", "Tutar"],
				["Devreden Bakiye", "", "90,00"],
				[day, "Önceki Dönem Borcu", "90,00"],
				[day, "A", "10,00"],
				["Sayfa Toplamı", "", "10,00"],
			),
		]) {
			const fixture = toFixture(lines);
			expect(fixture.original).toEqual({ rows: 1 });
			expect(checkFixture(fixture)).toEqual([]);
			expect(readsBack(fixture)).toBe(true);
		}
	});

	it("does not let a replaced text touch the next column", () => {
		const small = (...cells: [number, string][]): TextLine =>
			cells.map(([x, text]) => ({ x, width: text.length * 3.5, text }));
		const fixture = toFixture([
			small([10, "Tarih"], [60, "Açıklama"], [160, "Tutar"]),
			small(
				[10, "05.01.2026"],
				[60, "MIGROS 12,50 EUR X 41,2000"],
				[160, "515,00"],
			),
			small([10, "06.01.2026"], [60, "KAFE"], [160, "85,00"]),
		]);
		expect(readsBack(fixture)).toBe(true);
	});

	it("hides only the title nobody knows, and says that it is not read back", () => {
		const lines = [
			line(
				[10, "Tarih"],
				[100, "Açıklama"],
				[250, "GizliKart"],
				[400, "Tutar"],
			),
			line([10, "05.01.2026"], [100, "A"], [400, "10,00"]),
			line([10, "TOPLAMA MERKEZİ KART"]),
		];
		const fixture = toFixture(lines);
		expect(textOf(lines)[0]).toEqual(["Tarih", "Açıklama", "X", "Tutar"]);
		expect(checkFixture(fixture)).toEqual([]);
		expect(readsBack(fixture)).toBe(true);
		expect(readsBack({ ...fixture, original: { rows: 2 } })).toBe(false);
	});
});

describe("the command", () => {
	const run = (...args: string[]) =>
		spawnSync(
			process.execPath,
			["--import", "tsx", "scripts/statement-fixture.ts", ...args],
			{ encoding: "utf8" },
		);
	it("tells only the kind of a file error, not the path", () => {
		const folder = mkdtempSync(join(tmpdir(), "fixture-"));
		try {
			const sample = join(folder, "Secret-Name.pdf");
			expect(run("--sample", sample).status).toBe(0);
			for (const args of [
				[folder, join(folder, "a.json")],
				[sample, join(folder, "missing", "Secret-Name.json")],
			]) {
				const { status, stderr } = run(...args);
				expect(status).toBe(1);
				expect(stderr).toMatch(/E(ISDIR|NOENT)/);
				expect(stderr).not.toMatch(/Secret-Name| at /);
			}
			const made = run(sample, join(folder, "a.json"));
			expect(made.stdout).toContain("3 movements were read from the original");
			expect(made.stdout).not.toContain("WARNING");
		} finally {
			rmSync(folder, { recursive: true });
		}
	}, 30_000);
});
