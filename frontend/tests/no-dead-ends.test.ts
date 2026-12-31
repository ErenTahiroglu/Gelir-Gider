import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MISSING } from "../src/components/suggestions/suggestion-text";

const root = join(process.cwd(), "frontend/src");
const sources = readdirSync(root, { recursive: true, encoding: "utf8" })
	.filter((file) => /\.tsx?$/.test(file))
	.map((file) => ({
		file,
		text: readFileSync(join(root, file), "utf8").replace(/\s+/g, " "),
	}));

describe("the owner is never told to wait for a screen that exists", () => {
	it("no text promises a later stage", () => {
		const promise =
			/(sonraki|daha sonraki) \S* ?aşama|aşamasında yönetilecek|ekranında yönetilecek|yakında gelecek|henüz hazır değil/i;
		expect(
			sources.filter((s) => promise.test(s.text)).map((s) => s.file),
		).toEqual([]);
	});

	it("the accounts to mark are marked on the notifications screen", () => {
		expect(MISSING.UNMARKED_ACCOUNTS_HAVE_MONEY?.to).toBe("/notifications");
	});
});
