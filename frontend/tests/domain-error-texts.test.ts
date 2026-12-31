import { beforeAll, describe, expect, it } from "vitest";
import { CREDIT_CARD_ERROR_CODES } from "../../src/credit-cards/errors";
import { ApiError, ensureDomainErrorsLoaded } from "../src/api/errors";

const textOf = (code: string) =>
	new ApiError({ status: 409, code, message: `RAW ${code}` }).userMessage;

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

	it("knows the codes the server really sends", () => {
		expect(CREDIT_CARD_ERROR_CODES).toContain("CREDIT_CARD_BEFORE_OPENING");
	});
});
