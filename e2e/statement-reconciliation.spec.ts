import { expect, type Page, test } from "@playwright/test";
import { authenticateOrUnlock } from "./helpers/auth";
import { attachVirtualAuthenticator } from "./helpers/virtual-webauthn";

// A full page load locks the app; unlock with the same virtual passkey.
async function load(page: Page, path?: string) {
	if (path) await page.goto(path);
	else await page.reload();
	await page.getByTestId("unlock-passkey-button").click();
}

test.describe("Statement reconciliation (S1c)", () => {
	test("fresh user reconciles a statement without seeded data", async ({
		page,
	}) => {
		const serverErrors: string[] = [];
		const paymentCalls: string[] = [];
		page.on("response", (res) => {
			if (res.status() >= 500) serverErrors.push(`${res.status()} ${res.url()}`);
		});
		page.on("request", (req) => {
			if (req.url().endsWith("/pay")) paymentCalls.push(req.url());
		});
		page.on("pageerror", (err) => serverErrors.push(err.message));
		await attachVirtualAuthenticator(page);
		await authenticateOrUnlock(page);

		// --- Midas account, which a statement needs
		await load(page, "/midas");
		await page.getByTestId("midas-create-account-btn").click();
		await page.locator("#provision-name").fill("Deneme Hesabı");
		await page.getByTestId("btn-create-account-submit").click();
		await expect(page.locator("#provision-name")).toHaveCount(0);
		await page.getByTestId("midas-setup-submit-btn").click();
		await expect(page.getByTestId("midas-setup-card")).toBeHidden();

		// --- card, purchase, statement through the normal screens
		await load(page, "/cards/new");
		await page.getByTestId("card-code-input").fill("DENEME");
		await page.getByTestId("card-display-name-input").fill("Deneme Kartı");
		await page.getByTestId("card-issuer-input").fill("Deneme Bankası");
		await page.getByTestId("card-statement-day-input").fill("25");
		await page.getByTestId("card-due-day-input").fill("5");
		await page.locator("#card-credit-limit").fill("10.000,00");
		await page.getByTestId("card-submit-button").click();
		await expect(page).toHaveURL(/\/cards\/[0-9a-f-]{36}$/);
		const cardPath = new URL(page.url()).pathname;

		await load(page, `${cardPath}/purchases/new`);
		await page.locator("#unshared-amount").fill("120,50");
		await page.getByTestId("unshared-merchant-input").fill("Kırtasiye");
		await page.getByTestId("unshared-category-select").selectOption({
			index: 1,
		});
		await page.getByTestId("submit-unshared-purchase-button").click();
		await expect(page.getByTestId("unshared-purchase-form")).toHaveCount(0);

		await load(page, `${cardPath}/statements/new`);
		await page.locator("#statement-amount").fill("125,50");
		await page.getByTestId("reserve-placement-outside").check();
		await page.getByTestId("statement-submit-button").click();
		await expect(page.getByTestId("statement-form")).toHaveCount(0);

		// --- the card screen lists what still needs reconciliation
		await load(page, cardPath);
		const badge = page.getByTestId(/^reconciliation-badge-/);
		await expect(badge).toHaveText("Henüz mutabık değil");
		await page.getByRole("link", { name: /Dönemi$/ }).click();

		const status = page.getByTestId("reconciliation-status");
		const save = page.getByTestId("reconciliation-save");
		await expect(status).toHaveText("Henüz mutabık değil");
		await expect(save).toBeDisabled();

		// keyboard only: select the purchase and take its full amount
		const checkbox = page.getByRole("checkbox", { name: /Kırtasiye/ });
		await checkbox.focus();
		await page.keyboard.press("Space");
		await page.getByRole("button", { name: "Tamamını yaz" }).focus();
		await page.keyboard.press("Enter");
		await expect(page.getByTestId("reconciliation-remaining")).toContainText(
			"5,00",
		);
		await expect(save).toBeDisabled();

		await page.getByRole("button", { name: "Ücret veya düzeltme ekle" }).click();
		await page.getByLabel("Düzeltme 1 türü").selectOption("FEE");
		await page.getByLabel("Düzeltme 1 tutarı").fill("5,00");
		await expect(save).toBeEnabled();
		await page.getByTestId("reconciliation-panel").screenshot({
			path: test.info().outputPath("form.png"),
		});

		expect(
			await page.evaluate(
				() =>
					document.documentElement.scrollWidth <=
					document.documentElement.clientWidth,
			),
		).toBe(true);
		await save.click();
		await expect(status).toHaveText("Mutabık");

		// --- persisted result, after a full reload
		await load(page);
		await expect(status).toHaveText("Mutabık");
		await expect(page.getByTestId("reconciliation-summary")).toContainText(
			"125,50",
		);
		await page.getByTestId("reconciliation-panel").screenshot({
			path: test.info().outputPath("reconciled.png"),
		});
		// --- a second statement cannot claim the same purchase again
		await load(page, `${cardPath}/statements/new`);
		await page.locator("#statement-amount").fill("120,50");
		await page.getByTestId("reserve-placement-outside").check();
		// last month, so it differs from the first statement's default period
		const earlier = new Date();
		earlier.setUTCMonth(earlier.getUTCMonth() - 1, 15);
		await page
			.getByTestId("statement-cycle-month-input")
			.fill(earlier.toISOString().slice(0, 7));
		await page.getByTestId("statement-submit-button").click();
		await expect(page.getByTestId("statement-form")).toHaveCount(0);
		await load(page, cardPath);
		await page
			.getByTestId(/^reconciliation-badge-/)
			.filter({ hasText: "Henüz mutabık değil" })
			.waitFor();
		await page
			.getByRole("link", { name: `${earlier.toISOString().slice(0, 7)} Dönemi` })
			.click();
		await page.getByRole("checkbox", { name: /Kırtasiye/ }).check();
		await expect(page.getByText(/ekstresinde de kullanılmış/)).toBeVisible();
		// nothing is left to take, and the server still refuses a typed amount
		await expect(page.getByText(/ekstresinde de kullanılmış/)).toContainText(
			/Kalan: .*0,00/,
		);
		await expect(
			page.getByRole("button", { name: "Tamamını yaz" }),
		).toBeDisabled();
		await expect(
			page.getByRole("button", { name: "Tamamını yaz" }),
		).toHaveAccessibleDescription(/kalan tutar yok; başka ekstrelerde/);
		await page.getByLabel(/Kırtasiye.*kendi payım/).fill("120,50");
		await save.click();
		const refusal = page.getByTestId("reconciliation-error");
		await expect(refusal).toContainText("harcama tutarını aşıyor");
		await expect(refusal).toContainText(/Kırtasiye \(.*\): \d{4}-\d{2} ekstresinde/);
		await load(page);
		await expect(status).toHaveText("Henüz mutabık değil");

		expect(paymentCalls).toEqual([]);
		expect(serverErrors).toEqual([]);
	});
});
