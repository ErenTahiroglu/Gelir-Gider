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

/** Small letters, and "i" for "ı": some documents print TARIH. */
const fold = (text: string) =>
	text.replace(/\s+/g, " ").trim().toLocaleLowerCase("tr").replaceAll("ı", "i");

/**
 * Titles that banks print. They stay only on a line that the reader takes for
 * titles: in another line a word such as "Kart" says something about the owner.
 */
const KEPT = new Set(
	fold(
		`tarih tarihi işlem işlemin işyeri yeri detayı açıklama açıklaması tutar tutarı
	borç alacak çıkan giren çekilen yatan bakiye bakiyesi kalan toplam ara genel
	sayfa devreden önceki dönem açılış kapanış sonu sonraki hesap özeti ekstre
	ekstresi ekstreniz kredi kartı kart no numarası ödeme asgari limit limiti
	kullanılabilir taksit taksitli sayısı bilgisi faiz ücret komisyon bsmv kkdf
	vergi para birimi puan bonus mil kazanılan kullanılan valör dekont fiş referans
	sıra provizyon saat saati şube kanal kategori sektör şehir etiket tipi türü`,
	).split(" "),
);
/** A total or a balance that is carried over; what follows it is hidden. */
const TOTAL =
	/^((genel |ara |sayfa )?toplam(i|lari)?|(devreden|önceki (dönem|ay))( bor(ç|cu))?( bakiye(si)?)?|(önceki|açiliş|kapaniş|dönem sonu) bakiye(si)?):?(?= |$)/;
const HIDDEN = "XXXX";
const AMOUNT =
	/^(₺?[+-]?)(\d{1,3}(?:([.,])\d{3})+|\d+)([.,])(\d{2})([+-]?)(tl|try|₺)?$/i;
const DAY = /^\d{1,2}([./-])\d{1,2}\1(\d{4}|\d{2})$/;
const STEP = 5;
/** Of every amount; not more than the shortest one has. */
const AMOUNT_WIDTH = 3 * STEP;

/** A sign, a bullet or a currency. */
const CURRENCY = /^(tl|try|usd|eur|[₺$€£+\-*/:.,;|])$/i;
const known = (word: string) => {
	const bare = word.replace(/[():]/g, "");
	return KEPT.has(fold(bare)) || CURRENCY.test(bare);
};
const wordsOf = (text: string) => text.split(/\s+/).filter(Boolean);
/** The reader takes it for the titles of a table, known or not. */
function isTitles(line: TextLine) {
	const read = readStatementTable([line]);
	return (
		"error" in read &&
		(read.error === "NO_ROWS" ||
			(read.error === "OTHER_TABLE" &&
				!line.some((cell) => /\d/.test(cell.text))))
	);
}
/** Whether a word, by its place in the cell, may stay as printed. */
const keeper = (titles: boolean, cell: string) => {
	const total = wordsOf(TOTAL.exec(fold(cell))?.[0] ?? "").length;
	return (word: string, index: number) =>
		index < total || (titles && known(word));
};

export interface Fixture {
	format: "statement-fixture-1";
	/** What the reader said about the original, without its content. */
	original: { rows: number } | { error: string; line: number | null };
	lines: TextLine[];
}

const snap = (at: number) => Math.round(at / STEP) * STEP;
const isAmount = ({ text }: TextLine[number]) => {
	const words = wordsOf(text);
	return (
		words.some((word) => AMOUNT.test(word)) &&
		words.every((word) => AMOUNT.test(word) || CURRENCY.test(word))
	);
};

export function toFixture(document: TextLine[]): Fixture {
	const rows = document.map(cellsOf);
	// A column of amounts stands on one edge; the other edge gives the size.
	const amounts = rows.flat().filter(isAmount);
	const titled = rows.filter(isTitles).flat();
	const onLeft = (cell: TextLine[number]) => {
		const right = cell.x + cell.width;
		const more =
			amounts.filter((a) => snap(a.x) === snap(cell.x)).length -
			amounts.filter((a) => snap(a.x + a.width) === snap(right)).length;
		// One amount alone: the edge of the title that it stands on.
		return more === 0
			? Math.min(...titled.map((t) => Math.abs(t.x - cell.x))) <
					Math.min(...titled.map((t) => Math.abs(t.x + t.width - right)))
			: more > 0;
	};
	let day = 0;
	const hide = (word: string) => {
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
	const startOf = (cell: TextLine[number]) =>
		isAmount(cell) && !onLeft(cell)
			? snap(cell.x + cell.width) - AMOUNT_WIDTH
			: snap(cell.x);
	const replace = (line: TextLine, titles: boolean) =>
		line.map((cell, i) => {
			const keeps = keeper(titles, cell.text);
			const text = wordsOf(cell.text)
				.map((word, i) => (keeps(word, i) ? word : hide(word)))
				.join(" ")
				// How many words a name or an address has is not needed.
				.replace(/XXXX( XXXX)+/g, HIDDEN);
			const x = startOf(cell);
			if (isAmount(cell)) return { x, width: AMOUNT_WIDTH, text };
			// With an amount in it, the width of the original says how large it is.
			const next = line[i + 1];
			const width = wordsOf(cell.text).some((word) => AMOUNT.test(word))
				? Math.min(
						text.length * STEP,
						next ? Math.max(startOf(next) - 2 * STEP - x, STEP) : Infinity,
					)
				: Math.max(snap(cell.x + cell.width) - x, STEP);
			// Letters of a usual width, or the cell would touch the next one.
			const filled = text === HIDDEN ? "X".repeat(width / STEP + 3) : text;
			return { x, width, text: filled };
		});
	const read = readStatementTable(document);
	return {
		format: "statement-fixture-1",
		original:
			"rows" in read
				? { rows: read.rows.length }
				: { error: read.error, line: read.line },
		// Of whole cells: a name in two pieces must not pass as a known word.
		lines: rows.map((line) => {
			const titles = isTitles(line) ? replace(line, true) : null;
			// Without its hidden words it must still be a line of titles.
			return titles && isTitles(titles) ? titles : replace(line, false);
		}),
	};
}

/** Every word that is not a replacement or a title; must be empty. */
export const checkFixture = (fixture: Fixture): string[] => [
	...new Set(
		fixture.lines.flatMap((line) => {
			const titles = isTitles(line);
			return line.flatMap((cell) => {
				const keeps = keeper(titles, cell.text);
				return wordsOf(cell.text).filter(
					(word, i) =>
						!keeps(word, i) &&
						!/^X{4,}$/.test(word) &&
						!/^₺?[+-]?(1[.,]234|123)[.,]45[+-]?(tl|try|₺)?$/i.test(word) &&
						!/^\d{2}[./-]01[./-](20)?90$/.test(word) &&
						!CURRENCY.test(word),
				);
			});
		}),
	),
];

/** Whether the fixture gives as many movements as the original did. */
export function readsBack({ original, lines }: Fixture): boolean {
	const read = readStatementTable(lines, { checkBalance: false });
	return "rows" in original
		? "rows" in read && read.rows.length === original.rows
		: original.error === "BALANCE_MISMATCH"
			? "rows" in read
			: "error" in read && read.error === original.error;
}
