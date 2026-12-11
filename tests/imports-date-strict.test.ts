import { describe, expect, it } from "vitest";
import { ImportError } from "../src/imports/errors";
import { parseGenericCsvV1 } from "../src/imports/generic-csv";
import { normalizeImportRow } from "../src/imports/normalize";

// PH-1: strict, environment-independent date parsing for import rows.
const userId = "00000000-0000-4000-a000-000000000001";
const cardId = "00000000-0000-4000-a000-000000000002";
const sourceId = "00000000-0000-4000-a000-000000000003";
const destId = "00000000-0000-4000-a000-000000000004";

async function cardRow(occurredAt: string) {
	return normalizeImportRow(userId, 0, {
		recordType: "CREDIT_CARD_PURCHASE",
		cardId,
		occurredAt,
		amount: "10.00",
		purchaseCategory: "MANDATORY",
	});
}

async function incomeRow(receivedAt: string) {
	return normalizeImportRow(userId, 0, {
		recordType: "INCOME_RECEIPT",
		incomeSourceId: sourceId,
		destinationAccountId: destId,
		receivedAt,
		amount: "10.00",
	});
}

function instantOf(row: Awaited<ReturnType<typeof cardRow>>): string {
	const p = row.payload;
	return p.recordType === "CREDIT_CARD_PURCHASE"
		? p.occurredAt
		: (p as { receivedAt: string }).receivedAt;
}

describe("PH-1 strict import dates", () => {
	describe("accepted forms keep their meaning", () => {
		it.each([
			["2026-03-05", "2026-03-05T00:00:00.000Z"],
			["2024-02-29", "2024-02-29T00:00:00.000Z"],
			["2026-03-05T10:00:00Z", "2026-03-05T10:00:00.000Z"],
			["2026-03-05T10:00:00.123Z", "2026-03-05T10:00:00.123Z"],
			["2026-03-05T13:00:00+03:00", "2026-03-05T10:00:00.000Z"],
			["2026-03-05T10:00Z", "2026-03-05T10:00:00.000Z"],
			["2026-03-05T00:30:00+03:00", "2026-03-04T21:30:00.000Z"],
		])("card occurredAt %s", async (input, expected) => {
			expect(instantOf(await cardRow(input))).toBe(expected);
		});

		it("income receivedAt accepts the same forms", async () => {
			expect(instantOf(await incomeRow("2026-03-05T13:00:00+03:00"))).toBe(
				"2026-03-05T10:00:00.000Z",
			);
		});

		it("a Date object still passes", async () => {
			const row = await normalizeImportRow(userId, 0, {
				recordType: "CREDIT_CARD_PURCHASE",
				cardId,
				occurredAt: new Date("2026-03-05T10:00:00Z"),
				amount: "10.00",
				purchaseCategory: "MANDATORY",
			});
			expect(instantOf(row)).toBe("2026-03-05T10:00:00.000Z");
		});
	});

	describe("ambiguous or non-ISO text is rejected, never guessed", () => {
		it.each([
			"05.03.2026",
			"25.03.2026",
			"05/03/2026",
			"03/05/2026",
			"25/03/2026",
			"05-03-2026",
			"5.3.2026",
			"05.03.26",
			"5 Mar 2026",
			"2026-3-5",
			"2026/03/05",
			"20260305",
			"",
			"  ",
		])("card rejects %j", async (input) => {
			await expect(cardRow(input)).rejects.toThrowError(ImportError);
		});

		it("income rejects dotted dates", async () => {
			await expect(incomeRow("05.03.2026")).rejects.toThrowError(ImportError);
		});
	});

	describe("invalid calendar values are rejected, never normalized", () => {
		it.each([
			"2026-02-30",
			"2026-02-29",
			"2025-02-29",
			"2026-13-01",
			"2026-00-10",
			"2026-04-31",
			"2026-03-00",
			"2026-03-05T24:00:00Z",
			"2026-03-05T25:00:00Z",
			"2026-03-05T10:60:00Z",
			"2026-03-05T10:00:60Z",
			"2026-03-05T10:00:00+24:00",
		])("card rejects %j", async (input) => {
			await expect(cardRow(input)).rejects.toThrowError(ImportError);
		});
	});

	describe("no floating time", () => {
		it.each([
			"2026-03-05T10:00:00",
			"2026-03-05T10:00",
			"2026-03-05 10:00:00Z",
			"2026-03-05 10:00:00",
		])("card rejects offset-less or space-separated %j", async (input) => {
			await expect(cardRow(input)).rejects.toThrowError(ImportError);
		});
	});

	describe("Istanbul date boundary is unchanged", () => {
		it("changes the semantic fingerprint exactly at Istanbul midnight", async () => {
			const before = await cardRow("2026-03-31T20:59:59.999Z");
			const after = await cardRow("2026-03-31T21:00:00.000Z");
			const sameDayEarly = await cardRow("2026-03-31T00:00:00.000Z");
			expect(before.semanticFingerprint).toBe(sameDayEarly.semanticFingerprint);
			expect(after.semanticFingerprint).not.toBe(before.semanticFingerprint);
		});

		it("a date-only value keeps its calendar day in Istanbul", async () => {
			const dateOnly = await cardRow("2026-03-31");
			const midday = await cardRow("2026-03-31T12:00:00Z");
			expect(dateOnly.semanticFingerprint).toBe(midday.semanticFingerprint);
		});
	});

	describe("GENERIC_CSV_V1 rows go through the same rule", () => {
		const header =
			"type,date,amount,card_id,category,income_source_id,destination_account_id";
		it("accepts an ISO date-only CSV row", async () => {
			const rows = parseGenericCsvV1(
				`${header}\nCREDIT_CARD_PURCHASE,2026-03-05,10.00,${cardId},MANDATORY,,`,
			);
			const r = rows[0];
			expect(r).toBeDefined();
			const n = await normalizeImportRow(userId, 0, r as never);
			expect(instantOf(n)).toBe("2026-03-05T00:00:00.000Z");
		});

		it("rejects a dotted CSV date row instead of swapping day and month", async () => {
			const rows = parseGenericCsvV1(
				`${header}\nCREDIT_CARD_PURCHASE,05.03.2026,10.00,${cardId},MANDATORY,,`,
			);
			await expect(
				normalizeImportRow(userId, 0, rows[0] as never),
			).rejects.toThrowError(ImportError);
		});

		it("rejects a slashed CSV income date row", async () => {
			const rows = parseGenericCsvV1(
				`${header}\nINCOME,05/03/2026,10.00,,,${sourceId},${destId}`,
			);
			await expect(
				normalizeImportRow(userId, 0, rows[0] as never),
			).rejects.toThrowError(ImportError);
		});
	});

	describe("review follow-up cases", () => {
		it.each([
			["2000-02-29", "2000-02-29T00:00:00.000Z"],
			["  2026-03-05  ", "2026-03-05T00:00:00.000Z"],
			["2026-03-05T10:00:00.123456Z", "2026-03-05T10:00:00.123Z"],
			["2026-03-05T10:00:00Z", "2026-03-05T10:00:00.000Z"],
		])("accepts %j", async (input, expected) => {
			expect(instantOf(await cardRow(input))).toBe(expected);
		});

		it.each([
			"1900-02-29",
			"2100-02-29",
			"0999-01-01",
			"0026-03-05",
			"2026-03-05T10:00:00+0300",
			"2026-03-05T10:00:00+03",
			"2026-03-05t10:00:00z",
			"9999-12-31T23:59:59-23:59",
		])("rejects %j", async (input) => {
			await expect(cardRow(input)).rejects.toThrowError(ImportError);
		});

		it("rejects an invalid Date object", async () => {
			await expect(
				normalizeImportRow(userId, 0, {
					recordType: "CREDIT_CARD_PURCHASE",
					cardId,
					occurredAt: new Date("not a date"),
					amount: "10.00",
					purchaseCategory: "MANDATORY",
				}),
			).rejects.toThrowError(/invalid occurredAt date/);
		});

		it("names the field and the allowed forms in the error", async () => {
			await expect(cardRow("05.03.2026")).rejects.toThrowError(
				/invalid occurredAt date: 05\.03\.2026\. Use YYYY-MM-DD/,
			);
			await expect(incomeRow("05.03.2026")).rejects.toThrowError(
				/invalid receivedAt date/,
			);
		});
	});
});
