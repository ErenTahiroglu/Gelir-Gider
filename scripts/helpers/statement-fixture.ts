/**
 * Makes a fixture from a bank document: where text stands is kept, what it
 * says is not. A word stays only if it is on the list below; every other word,
 * number, day and amount is replaced, so nothing depends on finding secrets.
 */
import {
	readStatementTable,
	type TextLine,
} from "../../frontend/src/lib/statement-table";

/** Titles and labels that banks print; none of them is about a person. */
const KEPT = new Set(
	`tarih tarihi işlem işlemin işyeri yeri detayı açıklama açıklaması tutar tutarı
	borç alacak çıkan giren çekilen yatan bakiye bakiyesi kalan toplam ara genel
	sayfa devreden önceki dönem ay açılış kapanış sonu sonraki hesap özeti ekstre
	ekstresi ekstreniz kredi kartı kart no numarası son ödeme asgari limit limiti
	kullanılabilir taksit taksitli faiz ücret komisyon bsmv kkdf vergi para birimi
	puan bonus kazanılan kullanılan tl try usd eur valör dekont fiş referans tipi
	türü kanal ve ile için`
		.split(/\s+/)
		.filter(Boolean),
);
const HIDDEN = "XXXX";
const AMOUNT = /^([+-]?)(\d{1,3}(?:([.,])\d{3})+|\d+)([.,])(\d{2})([+-]?)$/;
const DAY = /^\d{1,2}([./-])\d{1,2}\1(\d{4}|\d{2})$/;
const STEP = 5;

const lower = (text: string) => text.toLocaleLowerCase("tr");
const known = (word: string) => KEPT.has(lower(word.replace(/[():]/g, "")));

export interface Fixture {
	format: "statement-fixture-1";
	/** What the reader said about the original, without its content. */
	original: { rows: number } | { error: string; line: number | null };
	lines: TextLine[];
}

export function toFixture(document: TextLine[]): Fixture {
	let day = 0;
	const hide = (word: string) => {
		if (known(word)) return word;
		const amount = AMOUNT.exec(word);
		if (amount) {
			// Only the form and the sign: the size of an amount says something too.
			const [, before, , group, decimal, , after] = amount;
			return `${before}${group ? `1${group}234` : "123"}${decimal}45${after}`;
		}
		const date = DAY.exec(word);
		if (date) {
			day = (day % 28) + 1;
			const [, separator, year] = date;
			return `${String(day).padStart(2, "0")}${separator}01${separator}${year?.length === 2 ? "90" : "2090"}`;
		}
		// A sign, a bullet or a currency symbol.
		return /^[₺$€£+\-*/:.,;|]$/.test(word) ? word : HIDDEN;
	};
	const read = readStatementTable(document);
	return {
		format: "statement-fixture-1",
		original:
			"rows" in read
				? { rows: read.rows.length }
				: { error: read.error, line: read.line },
		lines: document.map((line) =>
			line.map((cell) => {
				const text = cell.text
					.split(/(\s+)/)
					.map((part) => (part.trim() ? hide(part) : part ? " " : ""))
					.join("")
					// How many words a name or an address has is not needed.
					.replace(/XXXX( XXXX)+/g, HIDDEN);
				const right = Math.round((cell.x + cell.width) / STEP) * STEP;
				const x = Math.round(cell.x / STEP) * STEP;
				const width = Math.max(right - x, STEP);
				// Letters of a usual width, or the cell would touch the next one.
				const filled = text === HIDDEN ? "X".repeat(width / STEP + 3) : text;
				return { x, width, text: filled };
			}),
		),
	};
}

/** Every word that is not on the list and not a replacement; must be empty. */
export const checkFixture = (fixture: Fixture): string[] => [
	...new Set(
		fixture.lines
			.flat()
			.flatMap((cell) => cell.text.split(/\s+/))
			.filter(
				(word) =>
					word !== "" &&
					!/^X{4,}$/.test(word) &&
					!known(word) &&
					!/^[+-]?(1[.,]234|123)[.,]45[+-]?$/.test(word) &&
					!/^\d{2}[./-]01[./-](20)?90$/.test(word) &&
					!/^[₺$€£+\-*/:.,;|]$/.test(word),
			),
	),
];
