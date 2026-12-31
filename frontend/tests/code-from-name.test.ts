import { describe, expect, it } from "vitest";
import { codeFromName } from "../src/lib/code-from-name";

describe("the technical code of a name", () => {
	it("is the same for the same name and has only safe characters", () => {
		const code = codeFromName("Garanti BBVA Çiğdem'in ışığı", 32);
		expect(code).toMatch(/^[A-Z][A-Z0-9_]{1,31}$/);
		expect(code).toMatch(/^GARANTI_BBVA_CIGDEM/);
		expect(codeFromName("Garanti BBVA Çiğdem'in ışığı", 32)).toBe(code);
	});

	it("differs for names that look alike, and starts with a letter", () => {
		expect(codeFromName("Şube", 64)).not.toBe(codeFromName("Sube", 64));
		for (const name of ["2026 Bursu", "💳", "—"]) {
			expect(codeFromName(name, 64)).toMatch(/^[A-Z][A-Z0-9_]*$/);
		}
	});
});
