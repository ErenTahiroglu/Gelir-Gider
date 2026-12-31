import { expect, test } from "@playwright/test";
import { SAMPLE, syntheticPdf } from "../scripts/helpers/synthetic-pdf";
import { authenticateOrUnlock } from "./helpers/auth";
import { attachVirtualAuthenticator } from "./helpers/virtual-webauthn";

test.describe("Bank document (S8)", () => {
	test("reads a PDF in the browser and sends only the purchases", async ({
		page,
	}) => {
		const errors: string[] = [];
		const sent: string[] = [];
		page.on("pageerror", (err) => errors.push(err.message));
		page.on("request", (req) => {
			if (req.method() === "POST") sent.push(req.postData() ?? "");
		});
		await attachVirtualAuthenticator(page);
		await authenticateOrUnlock(page);
		const load = async (path: string) => {
			await page.goto(path);
			await page.getByTestId("unlock-passkey-button").click();
		};

		await load("/cards/new");
		await page.getByTestId("card-code-input").fill("BELGE");
		await page.getByTestId("card-display-name-input").fill("Belge Kartı");
		await page.getByTestId("card-issuer-input").fill("Deneme Bankası");
		await page.getByTestId("card-statement-day-input").fill("25");
		await page.getByTestId("card-due-day-input").fill("5");
		await page.locator("#card-credit-limit").fill("10.000,00");
		await page.getByTestId("card-submit-button").click();
		await expect(page).toHaveURL(/\/cards\/[0-9a-f-]{36}$/);

		await load("/imports");
		// The purchases have to be in the past to be recorded.
		const pages = SAMPLE.map((lines) =>
			lines.map((line) =>
				line.map(([x, text]): [number, string] => [
					x,
					text.replace("2090", "2026"),
				]),
			),
		);
		const file = page.getByLabel("Banka belgesi (PDF)");
		await expect(file).toBeVisible();
		sent.length = 0;
		await file.setInputFiles({
			name: "ornek.pdf",
			mimeType: "application/pdf",
			buffer: Buffer.from(syntheticPdf(pages)),
		});
		const read = page.getByRole("region", { name: "Okunanlar" });
		await expect(read).toContainText("3 satır");
		await expect(read).toContainText("₺1.319,56");
		await expect(read).toContainText("Toplam 319,56");
		expect(sent).toEqual([]);

		await read.getByRole("combobox").first().selectOption({
			label: "Belge Kartı",
		});
		await read.getByRole("checkbox").check();
		await read
			.getByRole("button", { name: "2 harcamayı incelemeye al" })
			.click();
		await expect(page).toHaveURL(/\/imports\/[0-9a-f-]{36}$/);
		await expect(page.getByText("DENEME MARKET İSTANBUL")).toBeVisible();
		// Neither the payment nor the name of the document leaves the device.
		expect(sent.join()).toContain("ÖRNEK KAFE");
		expect(sent.join()).not.toMatch(/TEŞEKKÜRLER|ornek\.pdf|%PDF/);
		expect(errors).toEqual([]);
	});
});
