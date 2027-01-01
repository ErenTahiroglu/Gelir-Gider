import { describe, expect, it } from "vitest";
import {
	hasDirection,
	purchaseMark,
	readStatementTable,
	type StatementRow,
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

	it("refuses a second table that it does not know", () => {
		const good = line([10, "05.01.2090"], [100, "A"], amount("10,00"));
		const usd = line(
			[10, "İşlem Tarihi"],
			[100, "Açıklama"],
			[400, "Tutar (USD)"],
		);
		const shop = line([10, "12.01.2090"], [100, "SHOP"], amount("25,00"));
		expect(errorOf([HEAD, good, usd, shop])).toEqual(["OTHER_TABLE", 3]);
		// Movements above the first known titles are movements too.
		expect(errorOf([shop, HEAD, good])).toEqual(["OTHER_TABLE", 1]);
	});

	it("takes an amount only from below its own title", () => {
		const debitCredit = line(
			[10, "Tarih"],
			[100, "Açıklama"],
			[300, "Borç"],
			[400, "Alacak"],
		);
		// Nearer to one title than to the other, but below neither.
		expect(
			errorOf([
				debitCredit,
				line([10, "05.01.2090"], [100, "KİRA"], [360, "50,00"]),
			]),
		).toEqual(["LINE_UNREADABLE", 2]);
		// A loose "12" must not become a part of 12.100,00.
		expect(
			errorOf([
				HEAD,
				line([10, "05.01.2090"], [100, "A"], [402, "12"], amount("100,00")),
			]),
		).toEqual(["LINE_UNREADABLE", 2]);
		expect(
			errorOf([
				HEAD,
				line([10, "05.01.2090"], [100, "A"], amount("12 100,00")),
			]),
		).toEqual(["LINE_UNREADABLE", 2]);
		expect(
			rowsOf([
				HEAD,
				line([10, "05.01.2090"], [100, "A"], amount("- 100,00 TL")),
			]),
		).toEqual([["2090-01-05", "A", "-100.00"]]);
	});

	it("does not hide money in a description", () => {
		expect(
			errorOf([
				HEAD,
				line([10, "05.01.2090"], [100, "FAİZ"], amount("10,00")),
				line([100, "BSMV 12,50"]),
			]),
		).toEqual(["LINE_UNREADABLE", 3]);
	});

	it("does not add a line of the next page or of another place", () => {
		const good = line([10, "05.01.2090"], [100, "A"], amount("10,00"));
		expect(rowsOf([HEAD, good, [], line([100, "Sayın DENEME"])])).toEqual([
			["2090-01-05", "A", "10.00"],
		]);
		expect(rowsOf([HEAD, good, line([140, "ALT NOT"])])).toEqual([
			["2090-01-05", "A", "10.00"],
		]);
	});

	it("refuses a description that stands above or around its day", () => {
		const middle = (day: string, value: string) =>
			line([10, `${day}.01.2090`], amount(value));
		const text = (value: string) => line([100, value]);
		expect(
			errorOf([
				HEAD,
				text("TEKNO MAĞAZA"),
				middle("05", "500,00"),
				text("TAKSİT 3/6"),
			]),
		).toEqual(["LINE_UNREADABLE", 3]);
		// Three lines: the first one would go to the movement before.
		expect(
			errorOf([
				HEAD,
				text("TAKSİT 3/6"),
				line([10, "05.01.2090"], [100, "TEKNO MAĞAZA"], amount("500,00")),
				text("İSTANBUL"),
			]),
		).toEqual(["LINE_UNREADABLE", 2]);
		expect(
			errorOf([
				HEAD,
				line([10, "05.01.2090"], [100, "A"], amount("10,00")),
				middle("06", "500,00"),
			]),
		).toEqual(["LINE_UNREADABLE", 3]);
		// The page ended inside the description.
		const first = line([10, "05.01.2090"], [100, "TEKNO"], amount("500,00"));
		const last = line([10, "06.01.2090"], [100, "KAFE"], amount("40,00"));
		expect(errorOf([HEAD, first, [], HEAD, text("TAKSİT 3/6"), last])).toEqual([
			"LINE_UNREADABLE",
			5,
		]);
	});

	it("reads a table that has a heading below its titles", () => {
		const good = (day: string) =>
			line([10, `${day}.01.2090`], [100, "A"], amount("10,00"));
		for (const heading of [
			"DÖNEM İÇİ İŞLEMLER",
			"5400 **** **** 1234 AYŞE YILMAZ",
			"(İşyeri / Şehir)",
		]) {
			const top = [HEAD, line([100, heading])];
			const read = readStatementTable([
				...top,
				good("05"),
				[],
				...top,
				good("06"),
				[],
				HEAD,
				line([100, "(devamı)"]),
				good("07"),
				[],
				HEAD,
				line([100, "DEVAM SAYFASI"]),
				good("08"),
			]);
			expect(read).toMatchObject({
				rows: [{}, {}, {}, {}],
				skipped: [heading, heading, "(devamı)", "DEVAM SAYFASI"],
			});
		}
		// It can also be the first line of a movement when such lines exist.
		expect(
			errorOf([HEAD, line([100, "TAKSİT 3/6"]), good("05"), line([100, "B"])]),
		).toEqual(["LINE_UNREADABLE", 2]);
		expect(errorOf([HEAD, line([100, "Sayfa : 1 / 3"]), good("05")])).toBe(
			"read",
		);
	});

	it("does not take a part number above a movement for a heading", () => {
		const good = line([10, "05.01.2090"], [100, "TEKNO"], amount("500,00"));
		for (const part of [
			"TAKSİT 3/6",
			"TEKSTİL 03 / 06",
			"3. TAKSİT",
			"TAKSIT NO 3",
			"3'ÜNCÜ TAKSİT",
			"6 AY TAKSİT",
			"Peşin fiyatına 3 taksit",
		]) {
			for (const x of [100, 104]) {
				expect(errorOf([HEAD, line([x, part]), good])).toEqual([
					"LINE_UNREADABLE",
					2,
				]);
			}
		}
		expect(
			errorOf([
				HEAD,
				good,
				[],
				HEAD,
				line([100, "DEVAM TEKSTİL TAKSİT 3/6"]),
				good,
			]),
		).toEqual(["LINE_UNREADABLE", 5]);
		expect(
			errorOf([HEAD, good, [], HEAD, line([100, "DEVAM TEKSTİL"]), good]),
		).toEqual(["LINE_UNREADABLE", 5]);
		for (const heading of [
			"Dönem 05/01/2090 - 04/02/2090",
			"05/01 - 04/02 dönemi",
			"01/2090",
			"1. Taksitli İşlemler",
		]) {
			expect(errorOf([HEAD, line([100, heading]), good])).toBe("read");
		}
	});

	it("does not list the letterhead above the titles of a later page", () => {
		const good = line([10, "05.01.2090"], [100, "TEKNO"], amount("500,00"));
		expect(
			readStatementTable([
				HEAD,
				good,
				[],
				line([10, "Sayın AYŞE YILMAZ"], [250, "Müşteri No 123"]),
				HEAD,
				good,
			]),
		).toMatchObject({ rows: [{}, {}], skipped: [] });
	});

	it("shows a line above the movements of a page without titles", () => {
		const good = line([10, "05.01.2090"], [100, "TEKNO"], amount("500,00"));
		expect(
			readStatementTable([HEAD, good, [], line([10, "TAKSİT 3/6"]), good]),
		).toMatchObject({ skipped: ["TAKSİT 3/6"] });
	});

	it("shows a text line that it did not join to a movement", () => {
		const good = line([10, "05.01.2090"], [100, "TEKNO"], amount("500,00"));
		for (const lines of [
			[HEAD, good, line([104, "TAKSİT 3/6"])],
			[HEAD, good, line([10, "TAKSİT 3/6"])],
			[HEAD, good, [], line([100, "TAKSİT 3/6"])],
		]) {
			expect(readStatementTable(lines)).toMatchObject({
				rows: [{ description: "TEKNO" }],
				skipped: ["TAKSİT 3/6"],
			});
		}
		expect(
			readStatementTable([HEAD, good, line([100, "Sayfa 1/2"])]),
		).toMatchObject({ rows: [{ description: "TEKNO" }] });
	});

	it("shows what it did not count as a movement", () => {
		const read = readStatementTable([
			HEAD,
			line([10, "01.01.2090"], [100, "ÖNCEKİ DÖNEM BORCU"], amount("3.000,00")),
			line([10, "05.01.2090"], [100, "TOPLAM GIDA"], amount("250,00")),
			line([100, "Toplam"], amount("3.250,00")),
		]);
		expect(read).toMatchObject({
			rows: [{ description: "TOPLAM GIDA", amount: "250.00" }],
			skipped: ["01.01.2090 ÖNCEKİ DÖNEM BORCU 3.000,00", "Toplam 3.250,00"],
		});
	});

	it("knows carried-over and total lines that have a day", () => {
		const read = readStatementTable([
			HEAD,
			line([10, "01.01.2090"], [100, "ÖNCEKİ BAKİYE"], amount("5.000,00")),
			line([10, "02.01.2090"], [100, "DEVREDEN BAKIYE"], amount("5.000,00")),
			line([10, "02.01.2090"], [100, "DEVREDEN BORÇ"], amount("5.000,00")),
			line([10, "02.01.2090"], [100, "DEVREDEN BORC"], amount("5.000,00")),
			line([10, "02.01.2090"], [100, "DEVİR BAKİYESİ"], amount("5.000,00")),
			line([10, "02.01.2090"], [100, "ÖNCEKİ DÖNEM BORÇ"], amount("1,00")),
			line([10, "05.01.2090"], [100, "A"], amount("250,00")),
			line([10, "31.01.2090"], [100, "TOPLAM BORC"], amount("250,00")),
			line([10, "31.01.2090"], [100, "GENEL TOPLAM"], amount("5.250,00")),
			line([10, "31.01.2090"], [100, "GENEL TOPLAM BORÇ:"], amount("1,00")),
		]);
		expect(read).toMatchObject({
			rows: [{ description: "A" }],
			skipped: [{}, {}, {}, {}, {}, {}, {}, {}, {}],
		});
	});

	it("keeps an installment that has a column of its own", () => {
		const head = line(
			[10, "Tarih"],
			[100, "Açıklama"],
			[300, "Taksit"],
			[400, "Tutar"],
		);
		const read = readStatementTable([
			head,
			line([10, "05.01.2090"], [100, "MAĞAZA"], [300, "3/6"], [395, "40,00"]),
			line([10, "06.01.2090"], [100, "KAFE"], [300, "-"], [395, "10,00"]),
		]);
		if ("error" in read) throw new Error(read.error);
		expect(toCardCsv(read.rows, "c", "NONE", "UNCLASSIFIED")).toMatchObject({
			purchases: 1,
			installments: ["MAĞAZA taksit 3/6"],
		});
	});

	it("takes a first part for a part, and one payment for a whole", () => {
		const held = (title: string, value: string) => {
			const read = readStatementTable([
				line([10, "Tarih"], [100, "Açıklama"], [300, title], [400, "Tutar"]),
				line([10, "05.01.2090"], [100, "MAĞAZA"], [300, value], [395, "40,00"]),
			]);
			if ("error" in read) throw new Error(read.error);
			return toCardCsv(read.rows, "c", "NONE", "UNCLASSIFIED").installments
				.length;
		};
		expect(held("Taksit No", "1")).toBe(1);
		expect(held("Taksit Sayısı", "1")).toBe(0);
		expect(held("Taksit", "01/01")).toBe(0);
		expect(held("Taksit", "1/6")).toBe(1);
	});

	it("refuses a value under a title that it does not know", () => {
		const head = line(
			[10, "Tarih"],
			[100, "Açıklama"],
			[300, "Tutar"],
			[400, "B/A"],
		);
		const paid = (mark: string) =>
			line([10, "05.01.2090"], [100, "ÖDEME"], [295, "40,00"], [400, mark]);
		expect(errorOf([head, paid("A")])).toEqual(["UNKNOWN_COLUMN", 2]);
		expect(errorOf([head, paid(" ")])).toBe("read");
		const other = (title: string) =>
			line([10, "Tarih"], [100, "Açıklama"], [300, "Tutar"], [400, title]);
		for (const title of ["Fiş No", "Worldpuan", "Chip-Para", "Etiket"]) {
			expect(errorOf([other(title), paid("81723")])).toBe("read");
		}
		// It can say "refund"; money of another kind can be a price.
		for (const title of ["İşlem", "Para", "Kullanılan Puan"]) {
			expect(errorOf([other(title), paid("81723")])).toEqual([
				"UNKNOWN_COLUMN",
				2,
			]);
		}
	});

	it("refuses a minus that only some debits have", () => {
		const head = line(
			[10, "Tarih"],
			[100, "Açıklama"],
			[300, "Borç"],
			[400, "Alacak"],
		);
		const debit = (day: string, value: string) =>
			line([10, `${day}.01.2090`], [100, "A"], [325 - value.length * 5, value]);
		expect(
			errorOf([head, debit("05", "100,00"), debit("06", "-50,00")]),
		).toEqual(["LINE_UNREADABLE", 3]);
		expect(errorOf([head, debit("05", "-100,00"), debit("06", "-50,00")])).toBe(
			"read",
		);
	});

	it("does not lose rows above the first known titles", () => {
		const good = [HEAD, line([10, "06.01.2090"], [100, "B"], amount("2,00"))];
		for (const day of ["05.01.90", "05 Oca 2090", "5/1/2090"]) {
			expect(
				errorOf([line([10, day], [100, "A"], amount("25,00")), ...good]),
			).toEqual(["OTHER_TABLE", 1]);
		}
		expect(
			errorOf([
				line([10, "1"], [40, "05.01.2090"], [100, "A"], amount("25,00")),
				...good,
			]),
		).toEqual(["OTHER_TABLE", 1]);
		// The summary above the table is shown, so the owner can judge it.
		expect(
			readStatementTable([line([10, "Dönem borcu 5.000,00"]), ...good]),
		).toMatchObject({ skipped: ["Dönem borcu 5.000,00"] });
	});

	it("refuses a line whose day it cannot read, also without cents", () => {
		const good = line([10, "05.01.2090"], [100, "A"], amount("10,00"));
		expect(
			errorOf([
				HEAD,
				good,
				line([10, "05 Oca 2090"], [100, "B"], amount("1.000")),
			]),
		).toEqual(["LINE_UNREADABLE", 3]);
	});

	it("names the pages on which it found no movement", () => {
		const good = line([10, "05.01.2090"], [100, "A"], amount("10,00"));
		expect(
			readStatementTable([
				HEAD,
				good,
				[],
				line([10, "Sayfa 2/3"]),
				[],
				HEAD,
				good,
				[],
			]),
		).toMatchObject({ quiet: [2] });
	});

	it("reads a movement that starts with its description", () => {
		expect(
			rowsOf([
				line([10, "Açıklama"], [200, "Tarih"], [400, "Tutar"]),
				line([10, "TOPLAM GIDA"], [200, "05.01.2090"], [395, "250,00"]),
			]),
		).toEqual([["2090-01-05", "TOPLAM GIDA", "250.00"]]);
	});

	it("reads an account that was emptied", () => {
		const lines = [
			line([10, "Tarih"], [100, "Açıklama"], [300, "Tutar"], [400, "Bakiye"]),
			line([10, "05.01.2090"], [100, "A"], [295, "-10,00"], [405, "0,00"]),
		];
		expect(rowsOf(lines)).toHaveLength(1);
		expect(
			errorOf([HEAD, line([10, "05.01.2090"], [100, "A"], amount("0,00"))]),
		).toEqual(["LINE_UNREADABLE", 2]);
	});
});

const row = (
	mark: StatementRow["mark"],
	amount: string,
	description = "A",
) => ({
	date: "2090-01-05",
	description,
	amount,
	mark,
});

describe("which rows of a card statement are purchases", () => {
	it("is known from the titles or from a lone minus", () => {
		expect(purchaseMark([row("DEBIT", "-10.00"), row("CREDIT", "5.00")])).toBe(
			"DEBIT",
		);
		expect(purchaseMark([row("NONE", "10.00"), row("MINUS", "-5.00")])).toBe(
			"NONE",
		);
	});

	it("is a question when a plus is printed or there is only a minus", () => {
		expect(
			purchaseMark([row("NONE", "10.00"), row("PLUS", "5.00")]),
		).toBeNull();
		expect(
			purchaseMark([row("MINUS", "-10.00"), row("PLUS", "5.00")]),
		).toBeNull();
		expect(purchaseMark([row("MINUS", "-10.00")])).toBeNull();
	});

	it("writes only those rows as generic CSV, without a sign", () => {
		const rows = [
			row("DEBIT", "-1234.56", 'A; "B"\nC'),
			row("CREDIT", "50.00", "ÖDEME"),
		];
		expect(toCardCsv(rows, "card-1", "DEBIT", "UNCLASSIFIED")).toEqual({
			csv: 'recordType,cardId,purchaseCategory,date,amount,merchant\nCREDIT_CARD_PURCHASE,card-1,UNCLASSIFIED,2090-01-05,1234.56,"A; ""B"" C"\n',
			purchases: 1,
			left: 1,
			installments: [],
		});
	});

	it("holds out an installment, which is a part of an older purchase", () => {
		const rows = [
			row("NONE", "100.00", "MARKET 3/6 TAKSİT"),
			row("NONE", "20.00", "MAĞAZA 02/09"),
			row("NONE", "20.00", "DUKKAN 3. TAKSIT"),
			row("NONE", "5.00", "KAFE"),
		];
		expect(toCardCsv(rows, "c", "NONE", "UNCLASSIFIED")).toMatchObject({
			purchases: 1,
			left: 0,
			installments: ["MARKET 3/6 TAKSİT", "MAĞAZA 02/09", "DUKKAN 3. TAKSIT"],
		});
	});

	it("cuts a description that the import would refuse", () => {
		const { csv } = toCardCsv(
			[row("NONE", "1.00", "A".repeat(250))],
			"c",
			"NONE",
			"UNCLASSIFIED",
		);
		expect(csv).toContain(`"${"A".repeat(200)}"`);
		expect(csv).not.toContain("A".repeat(201));
	});
});

describe("the movements of an account", () => {
	it("become history lines", () => {
		expect(
			toHistoryLines([
				row("NONE", "1234.56", 'A; "B"\nC'),
				row("MINUS", "-50.00", "ÖDEME"),
			]),
		).toBe('05.01.2090;1234,56;A; "B" C\n05.01.2090;-50,00;ÖDEME');
	});

	it("need a printed direction", () => {
		expect(hasDirection([row("NONE", "1.00"), row("MINUS", "-1.00")])).toBe(
			true,
		);
		expect(hasDirection([row("PLUS", "1.00"), row("MINUS", "-1.00")])).toBe(
			true,
		);
		expect(hasDirection([row("DEBIT", "-1.00")])).toBe(true);
		// Everything would count as money in.
		expect(hasDirection([row("NONE", "1.00")])).toBe(false);
		expect(hasDirection([row("NONE", "1.00"), row("PLUS", "1.00")])).toBe(
			false,
		);
	});
});
