/**
 * Reads the movement table of a bank document from positioned text. No bank is
 * assumed: the columns come from their Turkish titles. Either every movement
 * is read or none, because a missing row would look like no spending. What is
 * not clear is refused or asked, not guessed.
 */
import { AMOUNT, isoDate } from "./history-lines";

export interface TextItem {
	x: number;
	width: number;
	text: string;
}
/** One printed line, left to right; an empty line is the end of a page. */
export type TextLine = TextItem[];

export type Mark = "NONE" | "PLUS" | "MINUS" | "DEBIT" | "CREDIT";

export interface StatementRow {
	date: string;
	description: string;
	/** Signed as printed; money out is negative with debit/credit columns. */
	amount: string;
	/** How the document says which way the money went. */
	mark: Mark;
}

export type StatementError =
	| "NO_TABLE"
	| "NO_ROWS"
	| "LINE_UNREADABLE"
	| "OTHER_TABLE"
	| "UNKNOWN_COLUMN"
	| "OTHER_CURRENCY"
	| "BALANCE_MISMATCH";

export type StatementResult =
	/**
	 * `skipped` are lines of the table, and lines with money, that are not
	 * movements; `quiet` the pages (from 1) without one. Both are to be shown.
	 */
	| { rows: StatementRow[]; skipped: string[]; quiet: number[] }
	/** `line` counts from 1; null when the whole document is meant. */
	| { error: StatementError; line: number | null };

type Role =
	| "date"
	| "text"
	| "amount"
	| "debit"
	| "credit"
	| "balance"
	| "installment";
interface Column extends TextItem {
	/** "harmless": its values may be left out; null: a title nobody knows. */
	role: Role | "harmless" | null;
}

// Patterns are for folded text: small letters, and "i" for "ı" and "I", as some
// documents print capitals without the Turkish dot.
const TITLES: [Role, RegExp][] = [
	["date", /^(işlem )?tarihi?$/],
	["text", /^((işlem )?açiklama(si)?|işlem yeri|işyeri|işlem detayi)$/],
	["amount", /^(işlem )?tutari?$/],
	["debit", /^(borç|çikan|çekilen)( tutari?)?$/],
	["credit", /^(alacak|giren|yatan)( tutari?)?$/],
	["balance", /^(kalan )?bakiye$/],
	["installment", /^taksit( no| sayisi| bilgisi)?$/],
];
const MONEY_TITLE = /tutar|borç|alacak|bakiye|puan/;
/** Titles whose values do not change what a movement means. */
const HARMLESS =
	/^(valör( tarihi)?|(işlem )?saati?|(fiş|dekont|referans|ref\.?|sira|provizyon|kart)( no| numarasi)?|işlem (no|numarasi)|no|şube|kanal|kategori|sektör|şehir|etiket|(kazanilan )?(\S*(bonus|puan|mil)|\S+para))$/;
/** Lines without a day that are not movements. */
const NOT_A_ROW =
	/^(genel |ara |sayfa )?toplam|^devreden|^devir( |$)|^önceki (dönem|ay|bakiye)|^(açiliş|kapaniş|dönem sonu) bakiye/;
const PAGE_NUMBER = /^sayfa( no)? ?:? ?\d+( ?\/ ?\d+)?$/;
/** A part of a purchase is never the heading of a table. */
const PART_NUMBER =
	/(?<![\d/]|\d ?- ?)\d{1,2} ?\/ ?\d{1,2}(?![\d/]| ?- ?\d)|\d.*taksit(?!li)|taksit(?!li).*\d/;
const CONTINUED = /^\(?devam(i|idir| ediyor| sayfasi)?\)?[.…]*$/;
/** The same with a day: only when nothing else is said. */
const CARRIED_OVER =
	/^(devreden|devir|önceki (dönem|ay))( bor(ç|cu?))?( bakiye(si)?)?$|^(önceki|açiliş|kapaniş|dönem sonu) bakiye(si)?$|^(genel |ara |sayfa )?toplam( bor[çc]| tutar)?$/;
const LOOKS_LIKE_MONEY = /\d[.,]\d{2}(?!\d)/;
/** Also a day in a form that is not read. */
const LOOKS_LIKE_DAY =
	/^\d{1,2}([./-]\d{1,2}[./-]\d{2,4}| ?(oca|şub|mar|nis|may|haz|tem|ağu|eyl|eki|kas|ara)[a-zçğıöşü]*\.?( \d{2,4})?( |$))/;

const clean = (text: string) => text.replace(/\s+/g, " ").trim();
const fold = (text: string) =>
	clean(text).toLocaleLowerCase("tr").replaceAll("ı", "i");

/** Pieces that touch are one cell. */
export function cellsOf(line: TextLine): TextItem[] {
	const cells: TextItem[] = [];
	for (const item of [...line].sort((a, b) => a.x - b.x)) {
		if (!item.text.trim()) continue;
		const last = cells.at(-1);
		const gap = last ? item.x - (last.x + last.width) : 0;
		if (last && gap <= item.width / item.text.length) {
			last.text += (gap > 0.5 ? " " : "") + item.text;
			last.width = item.x + item.width - last.x;
		} else cells.push({ ...item });
	}
	return cells;
}

/** Null: not a line of titles. "other": titles of a table that is not known. */
function titlesOf(cells: TextItem[]): Column[] | "other" | null {
	const columns = cells.map((cell): Column => {
		const title = fold(cell.text.replace(/\((tl|try|₺)\)/i, ""));
		const role = TITLES.find(([, pattern]) => pattern.test(title))?.[0];
		return {
			...cell,
			role: role ?? (HARMLESS.test(title) ? "harmless" : null),
		};
	});
	const count = (role: Role) => columns.filter((c) => c.role === role).length;
	if (
		count("date") === 1 &&
		count("text") === 1 &&
		count("balance") <= 1 &&
		(count("amount") === 1
			? count("debit") + count("credit") === 0
			: count("amount") === 0 && count("debit") === 1 && count("credit") === 1)
	) {
		return columns;
	}
	const title = cells.map((cell) => fold(cell.text)).join(" ");
	return count("date") > 0 &&
		cells.length > 1 &&
		!/\d/.test(title) &&
		(MONEY_TITLE.test(title) || count("text") > 0)
		? "other"
		: null;
}

/** The column whose left edge, middle or right edge the cell stands on. */
function columnOf(cell: TextItem, columns: Column[]): Column | undefined {
	const distance = (column: Column) => {
		const left = cell.x - column.x;
		const right = left + cell.width - column.width;
		return Math.min(
			Math.abs(left),
			Math.abs(right),
			Math.abs((left + right) / 2),
		);
	};
	return [...columns].sort((a, b) => distance(a) - distance(b))[0];
}
const below = (cell: TextItem, column: Column) =>
	cell.x < column.x + column.width && column.x < cell.x + cell.width;

/** Whole cents, "currency" for foreign money, null when it cannot be read. */
function moneyOf(
	text: string,
): { cents: number; mark: "NONE" | "PLUS" | "MINUS" } | "currency" | null {
	const bare = clean(text).replace(/^₺\s?|\s?(tl|try|₺)$/i, "");
	if (/[a-z$€£]/i.test(bare)) return "currency";
	// A space inside the digits means two numbers, not a larger one.
	const [, before, digits = "", after] =
		/^([+-]?)\s?([\d.,]+)\s?([+-]?)$/.exec(bare) ?? [];
	// "1234.56" and "1.234" are not how a Turkish document prints an amount.
	if (!AMOUNT.test(digits) || !/,\d{2}$/.test(digits)) return null;
	if (before && after) return null;
	const cents = Number(digits.replace(/\D/g, ""));
	const sign = before || after;
	if (!Number.isSafeInteger(cents)) return null;
	return sign === "-"
		? { cents: 0 - cents, mark: "MINUS" }
		: { cents, mark: sign ? "PLUS" : "NONE" };
}

const printed = (cents: number) =>
	`${cents < 0 ? "-" : ""}${Math.floor(Math.abs(cents) / 100)}.${String(
		Math.abs(cents) % 100,
	).padStart(2, "0")}`;

export function readStatementTable(
	lines: TextLine[],
	/** Off only for a fixture, whose invented balances do not add up. */
	{ checkBalance = true } = {},
): StatementResult {
	let columns: Column[] | null = null;
	const rows: {
		date: string;
		description: string;
		cents: number;
		mark: Mark;
		balance: number | null;
		line: number;
	}[] = [];
	const skipped: string[] = [];
	const quiet: number[] = [];
	let debitMinus: boolean | null = null;
	let page = 1;
	let rowsBefore = 0;
	let open: { row: (typeof rows)[number]; x: number } | null = null;
	/** Above the titles of a page stand its header and its letterhead. */
	let inTable = false;
	/** A text between the titles of a page and its first movement. */
	let loneText = 0;
	const headings = new Map<string, number>();
	/** Above a later page; of interest only when the page has no titles. */
	let letterhead: string[] = [];
	let joined = false;

	for (const [index, raw] of lines.entries()) {
		const line = index + 1;
		const cells = cellsOf(raw);
		const [first] = cells;
		if (!first) {
			if (rows.length === rowsBefore) quiet.push(page);
			page++;
			rowsBefore = rows.length;
			open = null;
			inTable = false;
			letterhead = [];
			continue;
		}
		const whole = cells.map((cell) => clean(cell.text)).join(" ");
		const titles = titlesOf(cells);
		if (titles === "other") return { error: "OTHER_TABLE", line };
		if (titles) {
			columns = titles;
			open = null;
			inTable = true;
			loneText = 0;
			letterhead = [];
			continue;
		}
		if (!columns) {
			// A movement above the first titles belongs to a table without them.
			// It can have a number before its day.
			const day = /^\d{1,4}$/.test(clean(first.text)) ? cells[1] : first;
			if (LOOKS_LIKE_MONEY.test(whole)) {
				if (LOOKS_LIKE_DAY.test(fold(day?.text ?? ""))) {
					return { error: "OTHER_TABLE", line };
				}
				skipped.push(whole);
			}
			continue;
		}
		const at: Partial<Record<Role, string>> = {};
		let textX = 0;
		let loose = false;
		let unknown = false;
		for (const cell of cells) {
			const column = columnOf(cell, columns);
			const role = column?.role;
			if (role === null) unknown = true;
			if (!column || !role || role === "harmless") continue;
			if (role === "text" && at.text === undefined) textX = cell.x;
			if (
				role !== "date" &&
				role !== "text" &&
				role !== "installment" &&
				!below(cell, column)
			) {
				loose = true;
			}
			at[role] = at[role] ? `${at[role]} ${cell.text}` : cell.text;
		}
		const money = [at.amount, at.debit, at.credit].filter(
			(text) => text !== undefined,
		);
		const date = isoDate(clean(at.date ?? ""));
		if (!date) {
			if (PAGE_NUMBER.test(fold(whole))) {
				open = null;
				continue;
			}
			if (
				NOT_A_ROW.test(fold(first.text)) ||
				NOT_A_ROW.test(fold(at.text ?? ""))
			) {
				skipped.push(whole);
				open = null;
				continue;
			}
			// A day that does not exist, or money that belongs to no day.
			if (
				/^\d{1,2}[./]\d{1,2}[./]\d{2,4}/.test(clean(at.date ?? "")) ||
				(LOOKS_LIKE_DAY.test(fold(first.text)) &&
					money.some((text) => /\d/.test(text))) ||
				money.some((text) => LOOKS_LIKE_MONEY.test(text)) ||
				(inTable && LOOKS_LIKE_MONEY.test(at.text ?? ""))
			) {
				return { error: "LINE_UNREADABLE", line };
			}
			if (
				open &&
				at.text !== undefined &&
				Object.keys(at).length === 1 &&
				Math.abs(textX - open.x) < 3
			) {
				open.row.description += ` ${clean(at.text)}`;
				joined = true;
			} else {
				open = null;
				const text = at.text !== undefined && Object.keys(at).length === 1;
				if (inTable && text && rows.length === rowsBefore) {
					const said = fold(whole);
					if (PART_NUMBER.test(said)) loneText ||= line;
					// On the first page it is a heading, or the start of a movement.
					else if (rows.length === 0) headings.set(said, line);
					else if (!headings.has(said) && !CONTINUED.test(said))
						loneText ||= line;
				}
				if (inTable || text || LOOKS_LIKE_MONEY.test(whole)) {
					skipped.push(whole);
				} else letterhead.push(whole);
			}
			continue;
		}
		inTable = true;
		skipped.push(...letterhead);
		letterhead = [];
		if (CARRIED_OVER.test(fold(at.text ?? "").replace(/ ?:$/, ""))) {
			skipped.push(whole);
			open = null;
			continue;
		}
		// Its description stands around the day, so each line can be of another row.
		if (loneText) return { error: "LINE_UNREADABLE", line: loneText };
		if (at.text === undefined) return { error: "LINE_UNREADABLE", line };
		// It can say which way the money went, or that it is a part.
		if (unknown) return { error: "UNKNOWN_COLUMN", line };
		const value = moneyOf(money[0] ?? "");
		if (value === "currency") return { error: "OTHER_CURRENCY", line };
		if (
			loose ||
			money.length !== 1 ||
			!value?.cents ||
			// Less than nothing received: which way did it go?
			(at.credit !== undefined && value.mark === "MINUS")
		) {
			return { error: "LINE_UNREADABLE", line };
		}
		let balance: number | null = null;
		if (columns.some((c) => c.role === "balance")) {
			const read = moneyOf(at.balance ?? "");
			if (read === null || read === "currency") {
				return { error: "LINE_UNREADABLE", line };
			}
			balance = read.cents;
		}
		const out = at.debit !== undefined;
		// A minus on some debits only is money that came back.
		const minus = value.mark === "MINUS";
		if (out && debitMinus !== null && debitMinus !== minus) {
			return { error: "LINE_UNREADABLE", line };
		}
		if (out) debitMinus = minus;
		const part = clean(at.installment ?? "");
		// Only a number of parts says with a bare 1 that there are none.
		const single =
			/^0*1 ?\/ ?0*1$/.test(part) ||
			(/^0*1$/.test(part) &&
				columns.some(
					(c) => c.role === "installment" && /sayisi/.test(fold(c.text)),
				));
		const row = {
			date,
			description: clean(
				`${at.text ?? ""}${/[1-9]/.test(part) && !single ? ` taksit ${part}` : ""}`,
			),
			cents: out ? -Math.abs(value.cents) : value.cents,
			mark: out ? "DEBIT" : at.credit !== undefined ? "CREDIT" : value.mark,
			balance,
			line,
		} satisfies (typeof rows)[number];
		rows.push(row);
		open = { row, x: textX };
	}

	if (!columns) return { error: "NO_TABLE", line: null };
	if (rows.length === 0) return { error: "NO_ROWS", line: null };
	// Movements of more than one line: the heading can be a part of the first.
	const [heading] = headings.values();
	if (heading && joined) return { error: "LINE_UNREADABLE", line: heading };
	const broken = (oldestFirst: boolean) =>
		rows.find((row, i) => {
			const before = rows[i - 1];
			if (!before || row.balance === null || before.balance === null) {
				return false;
			}
			return oldestFirst
				? before.balance + row.cents !== row.balance
				: row.balance + before.cents !== before.balance;
		});
	const gap = checkBalance ? broken(true) : undefined;
	if (gap && broken(false))
		return { error: "BALANCE_MISMATCH", line: gap.line };
	return {
		rows: rows.map(({ date, description, cents, mark }) => ({
			date,
			description,
			amount: printed(cents),
			mark,
		})),
		skipped,
		quiet,
	};
}

/** For the owner to compare with the totals on the document. */
export const totalOf = (rows: StatementRow[]) =>
	printed(
		rows.reduce(
			(total, row) => total + Number(row.amount.replace(/\D/g, "")),
			0,
		),
	);

/**
 * How the purchases of a card statement are marked; null when the document
 * does not say it. A plus can mean a payment in one bank and a purchase in
 * another.
 */
export function purchaseMark(rows: StatementRow[]): Mark | null {
	const marks = new Set(rows.map((row) => row.mark));
	if (marks.has("DEBIT")) return "DEBIT";
	return marks.has("NONE") && !marks.has("PLUS") ? "NONE" : null;
}

/** Without a printed direction every movement would count as money in. */
export const hasDirection = (rows: StatementRow[]) => {
	const marks = new Set(rows.map((row) => row.mark));
	return (
		marks.has("DEBIT") ||
		marks.has("CREDIT") ||
		(marks.has("MINUS") && !(marks.has("NONE") && marks.has("PLUS")))
	);
};

/** The text of the history preview, where money out is negative. */
export const toHistoryLines = (rows: StatementRow[]) =>
	rows
		.map((row) => {
			const day = row.date.split("-").reverse().join(".");
			return `${day};${row.amount.replace(".", ",")};${clean(row.description)}`;
		})
		.join("\n");

/** "3/6" or "taksit": a part of a purchase that was made before. */
const INSTALLMENT = /(^|\D)\d{1,2}\s?\/\s?\d{1,2}(?!\d)|taksit/;

/**
 * The purchases of a card statement for the CSV import, where they are
 * reviewed. Other rows and installments stay out and are shown.
 */
export function toCardCsv(
	rows: StatementRow[],
	cardId: string,
	mark: Mark,
	/** The same for each row; the owner can change one in the review. */
	spendingClass: string,
) {
	const marked = rows.filter((row) => row.mark === mark);
	const isPart = (row: StatementRow) => INSTALLMENT.test(fold(row.description));
	const purchases = marked.filter((row) => !isPart(row));
	// The import refuses a longer name.
	const quoted = (text: string) =>
		`"${clean(text).slice(0, 200).replaceAll('"', '""')}"`;
	const csv = [
		"recordType,cardId,purchaseCategory,date,amount,merchant",
		...purchases.map((row) =>
			[
				"CREDIT_CARD_PURCHASE",
				cardId,
				spendingClass,
				row.date,
				row.amount.replace("-", ""),
				quoted(row.description),
			].join(","),
		),
		"",
	].join("\n");
	return {
		csv,
		purchases: purchases.length,
		left: rows.length - marked.length,
		installments: marked.filter(isPart).map((row) => row.description),
	};
}
