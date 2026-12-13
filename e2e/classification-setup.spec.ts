import { expect, type Page, test } from "@playwright/test";
import { authenticateOrUnlock } from "./helpers/auth";
import { attachVirtualAuthenticator } from "./helpers/virtual-webauthn";

// A full page load locks the app; unlock with the same virtual passkey.
async function load(page: Page, path?: string) {
	if (path) await page.goto(path);
	else await page.reload();
	await page.getByTestId("unlock-passkey-button").click();
}

test.describe("Owner classification setup (S1b)", () => {
	test("fresh user sets a goal purpose and a support role without seeded data", async ({
		page,
	}) => {
		const serverErrors: string[] = [];
		page.on("response", (res) => {
			if (res.status() >= 500) serverErrors.push(`${res.status()} ${res.url()}`);
		});
		page.on("pageerror", (err) => serverErrors.push(err.message));
		await attachVirtualAuthenticator(page);
		await authenticateOrUnlock(page);

		// --- asset account created inside the Midas card, then linked explicitly
		await load(page, "/midas");
		await page.getByTestId("midas-create-account-btn").click();
		await expect(page.locator("#provision-code")).toHaveCount(0);
		await page.locator("#provision-name").fill("Vakıf Şube Hesabı");
		await page.getByTestId("btn-create-account-submit").click();
		await expect(page.locator("#provision-name")).toHaveCount(0);
		const linked = page.getByTestId("midas-ledger-account-select");
		await expect(linked.locator("option:checked")).toContainText(
			"Vakıf Şube Hesabı",
		);
		await page.getByTestId("midas-setup-submit-btn").click();
		await expect(page.getByTestId("midas-setup-card")).toBeHidden();

		// --- goal purpose
		await load(page, "/goals/new");
		await page.getByTestId("goal-name-input").fill("Kamera");
		await page.locator("#goal-funding-target-input").fill("500,00");
		await page.getByTestId("goal-submit-btn").click();
		await expect(page.getByTestId("goal-detail-page")).toBeVisible();
		const choice = page.getByTestId("classification-select");
		const save = page.getByTestId("classification-save");
		await expect(choice).toHaveValue("");
		await expect(
			choice.locator('option[value="DATE_BOUND_NECESSARY_PURCHASE"]'),
		).toBeDisabled();
		await choice.selectOption("PLANNED_DISCRETIONARY");
		await save.click();
		await expect(save).toBeDisabled();
		await load(page);
		await expect(choice).toHaveValue("PLANNED_DISCRETIONARY");

		// --- support source, receipt and role
		await load(page, "/income/sources/new");
		await page.locator("#source-code").fill("AILE");
		await page.locator("#source-name").fill("Aile Desteği");
		await page.locator("#source-nature").selectOption("SUPPORT");
		await page.getByRole("button", { name: /Hesab[ıi]? Oluştur/ }).click();
		await page.locator("#provision-code").fill("DESTEK_GELIRI");
		await page.locator("#provision-name").fill("Destek Geliri");
		await page.getByTestId("btn-create-account-submit").click();
		await expect(page.locator("#provision-code")).toHaveCount(0);
		const incomeAccount = page.locator("#source-ledger-account");
		if ((await incomeAccount.inputValue()) === "") {
			await incomeAccount.selectOption({ index: 1 });
		}
		await page.getByTestId("btn-submit-source").click();
		await expect(page.getByTestId("income-page")).toBeVisible();

		await load(page, "/income/receipts/new");
		await page.locator("#receipt-source").selectOption({ index: 1 });
		await page.locator("#receipt-amount").fill("100,00");
		await page.locator("#receipt-destination-account").selectOption({
			index: 1,
		});
		await page.getByTestId("btn-submit-receipt").click();
		await expect(page.getByTestId("receipt-detail-page")).toBeVisible();
		await expect(choice).toHaveValue("");
		await choice.selectOption("DEFICIT_FAMILY_SUPPORT");
		await save.click();
		await expect(save).toBeDisabled();
		await load(page);
		await expect(choice).toHaveValue("DEFICIT_FAMILY_SUPPORT");

		expect(
			await page.evaluate(
				() =>
					document.documentElement.scrollWidth <=
					document.documentElement.clientWidth,
			),
		).toBe(true);
		await page.screenshot({
			path: test.info().outputPath("support-role.png"),
			fullPage: true,
		});
		expect(serverErrors).toEqual([]);
	});
});
