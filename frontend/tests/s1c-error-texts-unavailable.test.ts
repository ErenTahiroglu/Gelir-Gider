import { afterEach, describe, expect, it, vi } from "vitest";
import { loadRoute } from "../src/App";
import { apiFetch } from "../src/api/client";
import { type ApiError, ensureDomainErrorsLoaded } from "../src/api/errors";

const chunk = vi.hoisted(() => ({ down: true }));
vi.mock("../src/api/domain-errors", async (importOriginal) => {
	if (chunk.down) throw new Error("chunk could not load");
	return await importOriginal();
});

const refuse = (code: string, status: number) =>
	vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
		new Response(
			JSON.stringify({
				error: { code, message: 'relation "people" row 42 failed' },
			}),
			{ status },
		),
	);
const failure = () =>
	apiFetch("/people/p1").then(
		() => expect.unreachable("should fail"),
		(err: ApiError) => err,
	);

afterEach(() => vi.restoreAllMocks());

describe("Turkish texts when the message chunk cannot load", () => {
	it("never shows the server's text", async () => {
		refuse("PEOPLE_NOT_FOUND", 404);
		const err = await failure();
		expect(err.code).toBe("PEOPLE_NOT_FOUND");
		expect(err.message).toBe("Bir hata oluştu. Lütfen tekrar deneyin.");
	});

	it("keeps the sign-in and recovery texts of the startup table", async () => {
		refuse("RECOVERY_CODE_INVALID", 400);
		expect((await failure()).message).toBe(
			"Girilen kurtarma kodu geçersiz veya daha önce kullanılmış.",
		);
	});

	it("opens a screen although its messages failed", async () => {
		const page = { default: () => null };
		await expect(loadRoute(async () => page)).resolves.toBe(page);
	});

	it("asks for the chunk again after a failure", async () => {
		const first = ensureDomainErrorsLoaded();
		await expect(first).rejects.toThrow();
		const second = ensureDomainErrorsLoaded();
		expect(second).not.toBe(first);
		await second.catch(() => {});
	});

	// last: once loaded, the texts stay registered
	it("shows the Turkish domain text once the chunk loads again", async () => {
		chunk.down = false;
		await ensureDomainErrorsLoaded();
		refuse("PEOPLE_NOT_FOUND", 404);
		expect((await failure()).message).toBe("Kişi kaydı bulunamadı.");
	});
});
