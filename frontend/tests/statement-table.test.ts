import { describe, expect, it } from "vitest";
import {
	readStatementTable,
	type TextLine,
	toCardCsv,
	toHistoryLines,
} from "../src/lib/statement-table";

/** `[x, text]` cells; a character is 5 wide. */
const line = (...cells: [number, string][]): TextLine =>
	cells.map(([x, text]) => ({ x, width: text.length * 5, text }));
const HEAD = line([10, "İşlem Tarihi"], [100, "Açıklama"], [400, "Tutar (TL)"]);
/** Right edge of the amounts under the title at 400. */
const amount = (text: string): [number, string] => [
	450 - text.length * 5,
	text,
];
const rowsOf = (lines: TextLine[]) => {
	const read = readStatementTable(lines);
	if ("error" in read) throw new Error(read.error);
	return read.rows.map((r) => [r.date, r.description, r.amount]);
};
const errorOf = (lines: TextLine[]) => {
	const read = readStatementTable(lines);
	return "error" in read ? [read.error, read.line] : "read";
};

describe("a statement table of any bank", () => {
	it("reads rows below the titles and keeps the sign", () => {
		expect(
			rowsOf([
				line([10, "Örnek Banka Hesap Özeti"]),
				HEAD,
				line([10, "05.01.2090"], [100, "MARKET A"], amount("1.234,56")),
				line([10, "06/01/2090"], [100, "ÖDEME"], amount("-50,00")),
				line([10, "07.01.2090"], [100, "İADE"], amount("7,00-")),
			]),
		).toEqual([
			["2090-01-05", "MARKET A", "1234.56"],
			["2090-01-06", "ÖDEME", "-50.00"],
			["2090-01-07", "İADE", "-7.00"],
		]);
	});

	it("reads debit and credit columns as money out and in", () => {
		expect(
			rowsOf([
				line([10, "Tarih"], [100, "Açıklama"], [300, "Borç"], [400, "Alacak"]),
				line([10, "05.01.2090"], [100, "KİRA"], [290, "100,00"]),
				line([10, "06.01.2090"], [100, "MAAŞ"], [390, "900,00"]),
			]),
		).toEqual([
			["2090-01-05", "KİRA", "-100.00"],
			["2090-01-06", "MAAŞ", "900.00"],
		]);
	});

	it("joins a wrapped description and reads a repeated title on a new page", () => {
		expect(
			rowsOf([
				HEAD,
				line([10, "05.01.2090"], [100, "UZUN AD"], amount("10,00")),
				line([100, "DEVAMI"]),
				line([10, "Sayfa 1/2"]),
				HEAD,
				line([10, "06.01.2090"], [100, "B"], amount("20,00")),
				line([100, "Toplam"], amount("30,00")),
			]),
		).toEqual([
			["2090-01-05", "UZUN AD DEVAMI", "10.00"],
			["2090-01-06", "B", "20.00"],
		]);
	});

	it("reads nothing when one line cannot be read", () => {
		const good = line([10, "05.01.2090"], [100, "A"], amount("10,00"));
		// An amount without a day, a day without an amount, an impossible day.
		expect(errorOf([HEAD, good, line([100, "ÜCRET"], amount("5,00"))])).toEqual(
			["LINE_UNREADABLE", 3],
		);
		expect(errorOf([HEAD, good, line([10, "06.01.2090"], [100, "B"])])).toEqual(
			["LINE_UNREADABLE", 3],
		);
		expect(
			errorOf([HEAD, line([10, "31.02.2090"], [100, "B"], amount("5,00"))]),
		).toEqual(["LINE_UNREADABLE", 2]);
		// 1,234.56 is not the Turkish form and could be read two ways.
		expect(
			errorOf([HEAD, line([10, "06.01.2090"], [100, "B"], amount("1,234.56"))]),
		).toEqual(["LINE_UNREADABLE", 2]);
	});

	it("refuses a page without a known table", () => {
		expect(errorOf([line([10, "Merhaba"])])).toEqual(["NO_TABLE", null]);
		expect(errorOf([HEAD])).toEqual(["NO_ROWS", null]);
	});

	it("refuses rows in another currency", () => {
		expect(
			errorOf([
				HEAD,
				line([10, "06.01.2090"], [100, "SHOP"], amount("12,00 USD")),
			]),
		).toEqual(["OTHER_CURRENCY", 2]);
	});

	it("checks each row against the running balance when there is one", () => {
		const head = line(
			[10, "Tarih"],
			[100, "Açıklama"],
			[300, "Tutar"],
			[400, "Bakiye"],
		);
		const row = (day: string, value: string, balance: string) =>
			line(
				[10, `${day}.01.2090`],
				[100, "X"],
				[325 - value.length * 5, value],
				[430 - balance.length * 5, balance],
			);
		const down = [
			head,
			row("05", "-10,00", "90,00"),
			row("06", "-20,00", "70,00"),
		];
		expect(rowsOf(down)).toHaveLength(2);
		// Newest first.
		expect(rowsOf([head, down[2], down[1]] as TextLine[])).toHaveLength(2);
		// A row is missing between these two.
		expect(
			errorOf([
				head,
				row("05", "-10,00", "90,00"),
				row("07", "-5,00", "60,00"),
			]),
		).toEqual(["BALANCE_MISMATCH", 3]);
	});
});

describe("what the existing previews take", () => {
	const rows = [
		{ date: "2090-01-05", description: 'A; "B"\nC', amount: "1234.56" },
		{ date: "2090-01-06", description: "ÖDEME", amount: "-50.00" },
	];

	it("writes account rows as history lines", () => {
		expect(toHistoryLines(rows, "ACCOUNT")).toBe(
			'05.01.2090;1234,56;A; "B" C\n06.01.2090;-50,00;ÖDEME',
		);
	});

	it("turns the sign of a card statement, where a purchase is positive", () => {
		expect(toHistoryLines(rows, "CARD")).toBe(
			'05.01.2090;-1234,56;A; "B" C\n06.01.2090;50,00;ÖDEME',
		);
	});

	it("writes only the purchases of a card statement as generic CSV", () => {
		expect(toCardCsv(rows, "card-1")).toEqual({
			csv: 'recordType,cardId,date,amount,merchant\nCREDIT_CARD_PURCHASE,card-1,2090-01-05,1234.56,"A; ""B"" C"\n',
			purchases: 1,
			left: 1,
		});
	});

	it("cuts a description that the import would refuse", () => {
		const { csv } = toCardCsv(
			[{ date: "2090-01-05", description: "A".repeat(250), amount: "1.00" }],
			"c",
		);
		expect(csv).toContain(`"${"A".repeat(200)}"`);
		expect(csv).not.toContain("A".repeat(201));
	});
});
