import { expect, type Page, test } from "@playwright/test";
import { authenticateOrUnlock } from "./helpers/auth";
import { attachVirtualAuthenticator } from "./helpers/virtual-webauthn";

// page.route cannot see requests that a service worker sends.
test.use({ serviceWorkers: "block" });

const noHorizontalOverflow = (page: Page) =>
	page.evaluate(
		() =>
			document.documentElement.scrollWidth <=
			document.documentElement.clientWidth,
	);

// A full page load locks the app; unlock with the same virtual passkey.
async function load(page: Page, path?: string) {
	if (path) await page.goto(path);
	else await page.reload();
	await page.getByTestId("unlock-passkey-button").click();
}

test.describe("Owner setup prerequisites (S1a)", () => {
	test("fresh user completes both prerequisites without seeded data", async ({
		page,
	}) => {
		const serverErrors: string[] = [];
		page.on("response", (res) => {
			if (res.status() >= 500) serverErrors.push(`${res.status()} ${res.url()}`);
		});
		page.on("pageerror", (err) => serverErrors.push(err.message));
		await attachVirtualAuthenticator(page);
		await authenticateOrUnlock(page);

		// --- basic-living target, reachable before any Midas account exists
		await load(page, "/midas");
		await expect(page.getByTestId("basic-living-missing")).toBeVisible();
		await expect(page.getByTestId("emergency-bucket-needs-midas")).toBeVisible();
		const amount = page.getByLabel("Aylık temel yaşam gideri (TRY)");
		const save = page.getByTestId("basic-living-save");
		await expect(save).toBeDisabled();
		await amount.fill("-5");
		await expect(save).toBeDisabled();

		// The server commits, but the response never arrives.
		let dropped = false;
		const sent: { key: string | undefined; body: string | null }[] = [];
		await page.route("**/budget-v2/basic-living", async (route) => {
			const request = route.request();
			if (request.method() !== "POST") return route.continue();
			sent.push({
				key: request.headers()["idempotency-key"],
				body: request.postData(),
			});
			if (dropped) return route.continue();
			dropped = true;
			expect((await route.fetch()).status()).toBe(200);
			return route.abort("failed");
		});
		await amount.fill("1.234,00");
		await save.click();
		const retried = page.waitForResponse(
			(res) =>
				res.url().endsWith("/budget-v2/basic-living") &&
				res.request().method() === "POST",
		);
		await page.getByTestId("basic-living-retry").click();
		expect((await retried).status()).toBe(200);
		await expect(page.getByTestId("basic-living-current")).toContainText(
			"1.234,00",
		);
		expect(sent).toHaveLength(2);
		expect(sent[1]).toEqual(sent[0]);
		await page.unroute("**/budget-v2/basic-living");

		// Persisted, and exactly one revision exists: the next update is accepted.
		await load(page);
		await expect(page.getByTestId("basic-living-current")).toContainText(
			"1.234,00",
		);
		await amount.fill("1.300,00");
		const updated = page.waitForResponse(
			(res) =>
				res.url().endsWith("/budget-v2/basic-living") &&
				res.request().method() === "POST",
		);
		await save.click();
		expect((await (await updated).json()).basicLiving.revisionNo).toBe(2);
		await expect(page.getByTestId("basic-living-current")).toContainText(
			"1.300,00",
		);

		// --- Midas account through the existing UI, then the empty emergency bucket
		await load(page, "/income/receipts/new");
		await page.getByRole("button", { name: "Hesap Oluştur" }).click();
		await page.locator("#provision-code").fill("KASA_NAKIT");
		await page.locator("#provision-name").fill("Ana Hesap");
		await page.getByTestId("btn-create-account-submit").click();
		await expect(page.locator("#provision-code")).toBeHidden();

		await load(page, "/midas");
		const select = page.getByTestId("midas-ledger-account-select");
		const option = select.locator("option", { hasText: "Ana Hesap" });
		await expect(option).toBeAttached();
		await select.selectOption((await option.getAttribute("value")) ?? "");
		await page.getByTestId("midas-setup-submit-btn").click();

		await page.getByTestId("emergency-bucket-create").click();
		await expect(page.getByTestId("emergency-bucket-ready")).toBeVisible();
		await load(page);
		await expect(page.getByTestId("emergency-bucket-ready")).toBeVisible();
		await expect(page.getByTestId("basic-living-current")).toContainText(
			"1.300,00",
		);

		expect(await noHorizontalOverflow(page)).toBe(true);
		await page.screenshot({
			path: test.info().outputPath("setup-done.png"),
			fullPage: true,
		});
		expect(serverErrors).toEqual([]);
	});
});
