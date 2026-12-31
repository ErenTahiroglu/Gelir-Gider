/**
 * Makes a fixture from a bank document: where text stands is kept, what it
 * says is not. A word stays only if it is on the list below; every other word,
 * number, day and amount is replaced, so nothing depends on finding secrets.
 */
import {
	cellsOf,
	readStatementTable,
	type TextLine,
} from "../../frontend/src/lib/statement-table";

/**
 * Titles that banks print. They stay only on a line of titles or a total: in
 * another line a word such as "Kart" says something about the owner.
 */
const KEPT = new Set(
	`tarih tarihi işlem işlemin işyeri yeri detayı açıklama açıklaması tutar tutarı
	borç alacak çıkan giren çekilen yatan bakiye bakiyesi kalan toplam ara genel
	sayfa devreden önceki dönem açılış kapanış sonu sonraki hesap özeti ekstre
	ekstresi ekstreniz kredi kartı kart no numarası ödeme asgari limit limiti
	kullanılabilir taksit taksitli faiz ücret komisyon bsmv kkdf vergi para birimi
	puan kazanılan kullanılan valör dekont fiş referans tipi
	türü`
		.split(/\s+/)
		.filter(Boolean),
);
const HIDDEN = "XXXX";
const AMOUNT =
	/^([+-]?)(\d{1,3}(?:([.,])\d{3})+|\d+)([.,])(\d{2})([+-]?)(tl|try|₺)?$/i;
const DAY = /^\d{1,2}([./-])\d{1,2}\1(\d{4}|\d{2})$/;
const STEP = 5;

const lower = (text: string) => text.toLocaleLowerCase("tr");
/** A sign, a bullet or a currency. */
const CURRENCY = /^(tl|try|usd|eur|[₺$€£+\-*/:.,;|])$/i;
const known = (word: string) => {
	const bare = word.replace(/[():]/g, "");
	return KEPT.has(lower(bare)) || CURRENCY.test(bare);
};
const wordsOf = (line: TextLine) =>
	line.flatMap((cell) => cell.text.split(/\s+/)).filter(Boolean);
/** Only titles, in two cells or more; or a total. */
const isLabelLine = (line: TextLine) =>
	(line.length > 1 && wordsOf(line).every(known)) ||
	/^((genel|ara|sayfa) )?toplam/.test(lower(wordsOf(line).join(" ")));

export interface Fixture {
	format: "statement-fixture-1";
	/** What the reader said about the original, without its content. */
	original: { rows: number } | { error: string; line: number | null };
	lines: TextLine[];
}

export function toFixture(document: TextLine[]): Fixture {
	let day = 0;
	const hide = (word: string, label: boolean) => {
		if (label && known(word)) return word;
		const amount = AMOUNT.exec(word);
		if (amount) {
			// Only the form and the sign: the size of an amount says something too.
			const [, before, , group, decimal, , after, currency = ""] = amount;
			return `${before}${group ? `1${group}234` : "123"}${decimal}45${after}${currency}`;
		}
		const date = DAY.exec(word);
		if (date) {
			day = (day % 28) + 1;
			const [, separator, year] = date;
			return `${String(day).padStart(2, "0")}${separator}01${separator}${year?.length === 2 ? "90" : "2090"}`;
		}
		return CURRENCY.test(word) ? word : HIDDEN;
	};
	const read = readStatementTable(document);
	return {
		format: "statement-fixture-1",
		original:
			"rows" in read
				? { rows: read.rows.length }
				: { error: read.error, line: read.line },
		lines: document.map((raw) => {
			// A name in two pieces must not pass as a known word.
			const line = cellsOf(raw);
			const label = isLabelLine(line);
			return line.map((cell) => {
				const text = cell.text
					.split(/(\s+)/)
					.map((part) => (part.trim() ? hide(part, label) : part ? " " : ""))
					.join("")
					// How many words a name or an address has is not needed.
					.replace(/XXXX( XXXX)+/g, HIDDEN);
				const right = Math.round((cell.x + cell.width) / STEP) * STEP;
				const x = Math.round(cell.x / STEP) * STEP;
				const width = Math.max(right - x, STEP);
				// Letters of a usual width, or the cell would touch the next one.
				const filled = text === HIDDEN ? "X".repeat(width / STEP + 3) : text;
				return { x, width, text: filled };
			});
		}),
	};
}

/** Every word that is not a replacement or a title; must be empty. */
export const checkFixture = (fixture: Fixture): string[] => [
	...new Set(
		fixture.lines.flatMap((line) =>
			wordsOf(line).filter(
				(word) =>
					!/^X{4,}$/.test(word) &&
					!(isLabelLine(line) && known(word)) &&
					!/^[+-]?(1[.,]234|123)[.,]45[+-]?(tl|try|₺)?$/i.test(word) &&
					!/^\d{2}[./-]01[./-](20)?90$/.test(word) &&
					!CURRENCY.test(word),
			),
		),
	),
];
