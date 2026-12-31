/**
 * Reads the movement table of a bank document from positioned text. No bank is
 * assumed: the columns come from their Turkish titles. Either every movement
 * is read or none, because a missing row would look like no spending.
 */
import { AMOUNT, isoDate } from "./history-lines";
import { normalizeTurkishMoneyInput } from "./money";

export interface TextItem {
	x: number;
	width: number;
	text: string;
}
/** One printed line, left to right. */
export type TextLine = TextItem[];

export interface StatementRow {
	date: string;
	description: string;
	/** Signed as printed; money out is negative with debit/credit columns. */
	amount: string;
}

export type StatementError =
	| "NO_TABLE"
	| "NO_ROWS"
	| "LINE_UNREADABLE"
	| "OTHER_CURRENCY"
	| "BALANCE_MISMATCH";

export type StatementResult =
	| { rows: StatementRow[] }
	/** `line` counts from 1; null when the whole document is meant. */
	| { error: StatementError; line: number | null };

type Role = "date" | "text" | "amount" | "debit" | "credit" | "balance";
interface Column extends TextItem {
	role: Role | null;
}

const TITLES: [Role, RegExp][] = [
	["date", /^(işlem )?tarihi?$/],
	["text", /^((işlem )?açıklama(sı)?|işlem yeri|işyeri|işlem detayı)$/],
	["amount", /^(işlem )?tutarı?$/],
	["debit", /^(borç|çıkan|çekilen)( tutarı?)?$/],
	["credit", /^(alacak|giren|yatan)( tutarı?)?$/],
	["balance", /^(kalan )?bakiye$/],
];
/** Printed inside a table, but not movements. */
const NOT_A_ROW =
	/^(genel |ara |sayfa )?toplam|^devreden|^önceki (dönem|ay|bakiye)|^(açılış|kapanış|dönem sonu) bakiye/;
const LOOKS_LIKE_MONEY = /\d[.,]\d{2}(?!\d)/;

const clean = (text: string) => text.replace(/\s+/g, " ").trim();
const lower = (text: string) => clean(text).toLocaleLowerCase("tr");

/** Pieces that touch are one cell. */
function cellsOf(line: TextLine): TextItem[] {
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

function titlesOf(cells: TextItem[]): Column[] | null {
	const columns = cells.map((cell): Column => {
		const title = lower(cell.text.replace(/\((tl|try|₺)\)/i, ""));
		const role = TITLES.find(([, pattern]) => pattern.test(title))?.[0];
		return { ...cell, role: role ?? null };
	});
	const has = (role: Role) =>
		columns.filter((c) => c.role === role).length === 1;
	return has("date") &&
		has("text") &&
		(has("amount") || (has("debit") && has("credit")))
		? columns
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

/** Whole cents, "currency" for foreign money, null when it cannot be read. */
function centsOf(text: string): number | "currency" | null {
	const bare = clean(text).replace(/\s?(tl|try|₺)$/i, "");
	if (/[a-z$€£]/i.test(bare)) return "currency";
	const compact = bare.replace(/\s/g, "");
	const signs = compact.match(/[+-]/g)?.length ?? 0;
	const digits = compact.replace(/^[+-]|[+-]$/, "");
	// "1234.56" and "1.234" are not how a Turkish document prints an amount.
	if (signs > 1 || !AMOUNT.test(digits) || !/,\d{2}$/.test(digits)) return null;
	const { canonical } = normalizeTurkishMoneyInput(digits);
	if (!canonical) return null;
	const value = Math.round(Number(canonical) * 100);
	return compact.includes("-") ? -value : value;
}

const printed = (cents: number) =>
	`${cents < 0 ? "-" : ""}${Math.floor(Math.abs(cents) / 100)}.${String(
		Math.abs(cents) % 100,
	).padStart(2, "0")}`;

export function readStatementTable(lines: TextLine[]): StatementResult {
	let columns: Column[] | null = null;
	const rows: {
		date: string;
		description: string;
		cents: number;
		balance: number | null;
		line: number;
	}[] = [];
	let open: (typeof rows)[number] | null = null;

	for (const [index, raw] of lines.entries()) {
		const line = index + 1;
		const cells = cellsOf(raw);
		const titles = titlesOf(cells);
		if (titles) {
			columns = titles;
			open = null;
			continue;
		}
		if (!columns || !cells[0]) continue;
		if (NOT_A_ROW.test(lower(cells[0].text))) {
			open = null;
			continue;
		}
		const at: Partial<Record<Role, string>> = {};
		for (const cell of cells) {
			const role = columnOf(cell, columns)?.role;
			if (role) at[role] = at[role] ? `${at[role]} ${cell.text}` : cell.text;
		}
		const money = [at.amount, at.debit, at.credit].filter(
			(text) => text !== undefined,
		);
		const date = isoDate(clean(at.date ?? ""));
		if (!date) {
			// A day that does not exist, or money that belongs to no day.
			if (
				/^\d{1,2}[./]\d{1,2}[./]\d{2,4}/.test(clean(at.date ?? "")) ||
				money.some((text) => LOOKS_LIKE_MONEY.test(text))
			) {
				return { error: "LINE_UNREADABLE", line };
			}
			const onlyText = at.text !== undefined && Object.keys(at).length === 1;
			if (onlyText && open) open.description += ` ${clean(at.text ?? "")}`;
			else open = null;
			continue;
		}
		const value = centsOf(money[0] ?? "");
		if (value === "currency") return { error: "OTHER_CURRENCY", line };
		if (money.length !== 1 || !value) {
			return { error: "LINE_UNREADABLE", line };
		}
		let balance: number | null = null;
		if (columns.some((c) => c.role === "balance")) {
			const read = centsOf(at.balance ?? "");
			if (typeof read !== "number") return { error: "LINE_UNREADABLE", line };
			balance = read;
		}
		open = {
			date,
			description: clean(at.text ?? ""),
			cents: at.debit === undefined ? value : -Math.abs(value),
			balance,
			line,
		};
		rows.push(open);
	}

	if (!columns) return { error: "NO_TABLE", line: null };
	if (rows.length === 0) return { error: "NO_ROWS", line: null };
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
	const gap = broken(true);
	if (gap && broken(false))
		return { error: "BALANCE_MISMATCH", line: gap.line };
	return {
		rows: rows.map((row) => ({
			date: row.date,
			description: row.description,
			amount: printed(row.cents),
		})),
	};
}

const centsOfRow = (row: StatementRow) => Math.round(Number(row.amount) * 100);

/** For the owner to compare with the totals on the document. */
export const signedTotals = (rows: StatementRow[]) => {
	const sum = (sign: 1 | -1) =>
		printed(
			rows
				.map((row) => sign * centsOfRow(row))
				.filter((cents) => cents > 0)
				.reduce((total, cents) => total + cents, 0),
		);
	return { plus: sum(1), minus: sum(-1) };
};

const turned = (amount: string) =>
	amount.startsWith("-") ? amount.slice(1) : `-${amount}`;

/** The text of the history preview, where money out is negative. */
export const toHistoryLines = (
	rows: StatementRow[],
	kind: "CARD" | "ACCOUNT",
) =>
	rows
		.map((row) => {
			const amount = kind === "CARD" ? turned(row.amount) : row.amount;
			const day = row.date.split("-").reverse().join(".");
			return `${day};${amount.replace(".", ",")};${clean(row.description)}`;
		})
		.join("\n");

/**
 * The purchases of a card statement for the CSV import, which finds duplicates
 * and asks before it writes. Payments and refunds stay out and are counted.
 */
export function toCardCsv(rows: StatementRow[], cardId: string) {
	const purchases = rows.filter((row) => !row.amount.startsWith("-"));
	// The import refuses a longer name.
	const quoted = (text: string) =>
		`"${clean(text).slice(0, 200).replaceAll('"', '""')}"`;
	const csv = [
		"recordType,cardId,date,amount,merchant",
		...purchases.map((row) =>
			[
				"CREDIT_CARD_PURCHASE",
				cardId,
				row.date,
				row.amount,
				quoted(row.description),
			].join(","),
		),
		"",
	].join("\n");
	return {
		csv,
		purchases: purchases.length,
		left: rows.length - purchases.length,
	};
}
