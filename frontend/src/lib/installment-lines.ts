/**
 * Reads pasted installment rows: `date amount`, one on a line, as the bank
 * shows them. Nothing is computed: a row that is not written is not made.
 */
import type { InstallmentRow } from "../api/installments-api";
import { AMOUNT, isoDate } from "./history-lines";
import { normalizeTurkishMoneyInput } from "./money";

export function parseInstallmentLines(
	text: string,
): { rows: InstallmentRow[] } | { error: string } {
	const rows: InstallmentRow[] = [];
	for (const [index, line] of text.split(/\r?\n/).entries()) {
		if (!line.trim()) continue;
		const [date = "", amount = "", ...rest] = line.trim().split(/[\s;]+/);
		const day = isoDate(date);
		const money = normalizeTurkishMoneyInput(amount);
		if (
			!day ||
			rest.length > 0 ||
			!AMOUNT.test(amount) ||
			!money.canonical ||
			Number(money.canonical) === 0
		) {
			return { error: `${index + 1}. satır okunamadı. Biçim: tarih tutar` };
		}
		rows.push({ dueDate: day, amount: money.canonical });
	}
	return rows.length > 0 ? { rows } : { error: "En az bir satır girin." };
}
