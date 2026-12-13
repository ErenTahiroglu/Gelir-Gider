import { describe, expect, it } from "vitest";
import { parseHistoryLines } from "../src/lib/history-lines";

const amountOf = (text: string) => {
	const read = parseHistoryLines(`05.01.2026;${text};x`);
	return "rows" in read ? read.rows[0]?.amount : "refused";
};

describe("history line amounts", () => {
	it.each([
		["-1.234,5", "1234.50"],
		["-12.34", "12.34"],
		["-1234.5", "1234.50"],
		["-1234,56", "1234.56"],
		["-1.234.567,89", "1234567.89"],
	])("reads %s as %s", (text, amount) => {
		expect(amountOf(text)).toBe(amount);
	});

	it.each([
		// One dot before three digits could be either: the line is refused.
		"-1.234",
		"12.345",
		"-1.234.56",
		"-1,234.56",
		"-1,234",
		"-12,345.6",
		"-1234.567",
		"-1 234",
		"- -5",
		"-0,00",
		"abc",
	])("refuses %s", (text) => {
		expect(amountOf(text)).toBe("refused");
	});
});
