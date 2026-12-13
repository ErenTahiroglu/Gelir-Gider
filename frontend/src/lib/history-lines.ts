/**
 * Reads pasted statement lines: `date;amount;description`, one movement on a
 * line. A negative amount is money out. No bank layout is assumed.
 */
import type { HistoryRowInput } from "../api/history-api";
import { normalizeTurkishMoneyInput } from "./money";

// "1.234,56", "1234,56" or "1234.56": nothing that can be read two ways.
export const AMOUNT =
	/^(\d{1,3}(\.\d{3})*(,\d{1,2})?|\d+(,\d{1,2})?|\d+\.\d{1,2})$/;

export function isoDate(text: string): string | null {
	const local = /^(\d{1,2})[./](\d{1,2})[./](\d{4})$/.exec(text);
	const iso = local
		? `${local[3]}-${local[2]?.padStart(2, "0")}-${local[1]?.padStart(2, "0")}`
		: text;
	if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
	const at = new Date(`${iso}T00:00:00Z`);
	return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(iso)
		? iso
		: null;
}

/** Either every line is read or none: a missing row would look like no spending. */
export function parseHistoryLines(
	text: string,
): { rows: HistoryRowInput[] } | { error: string } {
	const rows: HistoryRowInput[] = [];
	const lines = text.split(/\r?\n/);
	for (const [index, line] of lines.entries()) {
		if (!line.trim()) continue;
		const [date = "", amount = "", ...rest] = line.split(";");
		const day = isoDate(date.trim());
		const signed = amount.trim();
		const out = signed.startsWith("-");
		const digits = signed.replace(/^[+-]/, "").trim();
		const money = normalizeTurkishMoneyInput(digits);
		if (
			!day ||
			!AMOUNT.test(digits) ||
			!money.canonical ||
			Number(money.canonical) === 0
		) {
			return {
				error: `${index + 1}. satır okunamadı. Biçim: tarih;tutar;açıklama`,
			};
		}
		rows.push({
			date: day,
			direction: out ? "OUTFLOW" : "INFLOW",
			amount: money.canonical,
			description: rest.join(";").trim().slice(0, 200),
		});
	}
	return rows.length > 0 ? { rows } : { error: "En az bir satır girin." };
}
