import fs from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { CREDIT_CARD_ERROR_CODES } from "../../src/credit-cards/errors";
import { mapCreditCardError } from "../src/api/credit-card-errors";
import { ApiError, ensureDomainErrorsLoaded } from "../src/api/errors";

const refused = (code: string) =>
	new ApiError({ status: 409, code, message: `RAW ${code}` });
const textOf = (code: string) => refused(code).userMessage;

describe("the owner reads why a record was refused", () => {
	beforeAll(() => ensureDomainErrorsLoaded());

	it.each([
		"CREDIT_CARD_RECORDS_BEFORE_OPENING",
		"CREDIT_CARD_BEFORE_OPENING",
		"CREDIT_CARD_CONFLICT",
		"CREDIT_CARD_INVALID_STATE",
		"CREDIT_CARD_LEDGER_ACCOUNT_INVALID",
		"LEDGER_ACCOUNT_ARCHIVED",
	])("%s has a text", (code) => {
		expect(textOf(code)).not.toContain("RAW");
		expect(textOf(code)).not.toBe(textOf("NO_SUCH_CODE_AT_ALL"));
	});

	// Rewards and campaigns have no screen; their texts are not shipped.
	it("has a Turkish text for every code that a screen can get", () => {
		const none = textOf("NO_SUCH_CODE_AT_ALL");
		const list = fs
			.readFileSync("src/http/transport.ts", "utf8")
			.split("PUBLIC_ERROR_MESSAGES: Record<string, string> = {")[1]
			?.split("\n};")[0];
		const codes = [...(list ?? "").matchAll(/^\t([A-Z_0-9]+):/gm)].map(
			(m) => m[1] as string,
		);
		expect(codes.length).toBeGreaterThan(150);
		const missing = codes.filter(
			(code) =>
				!/^(REWARD|CAMPAIGN)_/.test(code) &&
				(textOf(code).includes("RAW") || textOf(code) === none),
		);
		expect(missing).toEqual([]);
	});

	it("does not show the wording of the server for a new code", () => {
		expect(mapCreditCardError(refused("NEW_CODE"))).not.toContain("RAW");
		expect(mapCreditCardError(refused("INSTALLMENT_INVALID_INPUT"))).toBe(
			textOf("INSTALLMENT_INVALID_INPUT"),
		);
	});

	it("knows the codes the server really sends", () => {
		expect(CREDIT_CARD_ERROR_CODES).toContain("CREDIT_CARD_BEFORE_OPENING");
	});
});
