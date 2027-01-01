import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { authenticateOrUnlock } from "./helpers/auth";
import { attachVirtualAuthenticator } from "./helpers/virtual-webauthn";

// A full page load locks the app; unlock with the same virtual passkey.
async function load(page: Page, path: string) {
	await page.goto(path);
	await page.getByTestId("unlock-passkey-button").click();
}

/** The page is complete, has no accessibility violation and fits the screen. */
async function audit(page: Page, name: string) {
	await page.waitForLoadState("networkidle");
	await expect(page.getByText("Okunuyor…")).toHaveCount(0);
	for (const colorScheme of ["dark", "light"] as const) {
		await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
		// The colours are new only after the page has been painted again.
		await page.evaluate(
			() =>
				new Promise((done) =>
					requestAnimationFrame(() => setTimeout(done, 50)),
				),
		);
		const { violations } = await new AxeBuilder({ page })
			.withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
			.analyze();
		// Soft: one run lists every page that has a problem.
		expect.soft(
			violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join()}`),
			`${name}, ${colorScheme}`,
		).toEqual([]);
	}
	const { scrollWidth, clientWidth } = await page.evaluate(() => ({
		scrollWidth: document.documentElement.scrollWidth,
		clientWidth: document.documentElement.clientWidth,
	}));
	expect(scrollWidth, `${name} fits the screen`).toBeLessThanOrEqual(
		clientWidth,
	);
}

/** The month before this one in Istanbul, in which everything happens. */
const month = (() => {
	const now = new Date(Date.now() + 3 * 3_600_000);
	return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))
		.toISOString()
		.slice(0, 7);
})();

test.use({ actionTimeout: 10_000 });

test.describe("MVP screens from an empty account (scenarios A, C, D, M, N, Q)", () => {
	test("records a month on the screens and closes it with four figures", async ({
		page,
	}) => {
		test.setTimeout(120_000);
		const errors: string[] = [];
		page.on("pageerror", (err) => errors.push(err.message));
		page.on("response", (res) => {
			if (res.status() >= 500) errors.push(`${res.status()} ${res.url()}`);
		});
		await attachVirtualAuthenticator(page);
		await authenticateOrUnlock(page);
		await audit(page, "empty dashboard");

		// --- an account, and what it held at the start
		await load(page, "/income/receipts/new");
		await page.getByRole("button", { name: "Hesap Oluştur" }).click();
		await page.locator("#provision-name").fill("Ana Hesap");
		await page.getByTestId("btn-create-account-submit").click();
		await expect(page.locator("#provision-name")).toBeHidden();

		await load(page, "/midas");
		const own = page.getByRole("region", { name: "Hesaplarım arası kayıt" });
		await own.getByLabel("Kayıt türü").selectOption("OPENING");
		await own.getByLabel("Hangi hesap").selectOption({ label: "Ana Hesap" });
		await own.getByLabel("Tarih").fill(`${month}-01`);
		await own.getByLabel("Gün başındaki bakiye (TL)").fill("10.000,00");
		await own.getByRole("button", { name: "Kaydet" }).click();
		await expect(own.getByRole("listitem")).toContainText("10.000,00");
		await audit(page, "own money");

		// --- income of the owner
		await load(page, "/income/sources/new");
		await page.locator("#source-name").fill("Burs");
		await page.getByRole("button", { name: /Hesab[ıi]? Oluştur/ }).click();
		await page.locator("#provision-name").fill("Burs Geliri");
		await page.getByTestId("btn-create-account-submit").click();
		await expect(page.locator("#provision-name")).toHaveCount(0);
		const incomeAccount = page.locator("#source-ledger-account");
		if ((await incomeAccount.inputValue()) === "") {
			await incomeAccount.selectOption({ index: 1 });
		}
		await page.locator("#source-fixed-amount").fill("1.000,00");
		await page.locator("#source-active-from").fill(`${month}-01`);
		await page.getByTestId("btn-submit-source").click();
		await expect(page.getByTestId("income-page")).toBeVisible();
		await load(page, "/income/receipts/new");
		await page.locator("#receipt-source").selectOption({ index: 1 });
		await page.locator("#receipt-amount").fill("1.000,00");
		await page
			.locator("#receipt-destination-account")
			.selectOption({ index: 1 });
		await page.locator("#receipt-datetime").fill(`${month}-05T12:00`);
		await page.getByTestId("btn-submit-receipt").click();
		await expect(page.getByTestId("receipt-detail-page")).toBeVisible();

		// --- the owner's own purchase
		await load(page, "/manual-expenses/new");
		await page.locator("#expense-amount").fill("400,00");
		await page
			.getByTestId("expense-account-select")
			.selectOption(
				(await page
					.locator("#expense-account option", { hasText: "Ana Hesap" })
					.getAttribute("value")) ?? "",
			);
		await page
			.getByTestId("expense-category-select")
			.selectOption({ index: 1 });
		await page.getByTestId("class-mandatory").click();
		await page.getByTestId("expense-date-input").fill(`${month}-10T12:00`);
		await page.getByTestId("expense-submit-btn").click();
		await expect(page.getByTestId("expense-submit-btn")).toBeHidden();

		// --- the family pays: once for the owner, once for a friend
		await load(page, "/family-spending");
		const family = async (amount: string, forFriend: boolean) => {
			await page.locator("#family-date").fill(`${month}-12`);
			await page.locator("#family-amount").fill(amount);
			await page.locator("#family-category").selectOption({ index: 1 });
			await page.locator("#family-type").selectOption("MANDATORY_EXPENSE");
			await page
				.locator("#family-beneficiary")
				.selectOption(forFriend ? "OTHER" : "SELF");
			await page.getByRole("button", { name: "Kaydet", exact: true }).click();
			await expect(page.getByRole("listitem").filter({ hasText: amount })).toHaveCount(1);
		};
		await family("250,00", false);
		await family("300,00", true);
		await page.getByRole("button", { name: /^Geri ödeme ekle/ }).click();
		await page.getByLabel("Geri ödeme tarihi").fill(`${month}-15`);
		await page.getByLabel("Geri ödenen tutar (TL)").fill("120,00");
		await page.getByLabel("Nasıl ödendi").selectOption("VIA_OWNER");
		await page
			.getByLabel("Hangi hesaba geldi")
			.selectOption({ label: "Ana Hesap" });
		await page.getByRole("button", { name: "Geri ödemeyi kaydet" }).click();
		await expect(page.getByText(/sizde duran para: ₺120,00/)).toBeVisible();
		await audit(page, "family spending");

		// --- a dated fact that moves no money
		await load(page, "/income");
		await page.getByTestId("tab-context").click();
		await page.locator("#context-dimension").selectOption("LOCATION");
		await page.locator("#context-date").fill(`${month}-01`);
		await page.locator("#context-state").selectOption("ACTIVE");
		await page.locator("#context-note").fill("Örnek Şehir");
		await page.getByRole("button", { name: "Kaydet", exact: true }).click();
		await expect(page.getByRole("listitem").filter({ hasText: "Örnek Şehir" })).toBeVisible();
		await audit(page, "context");

		// --- the plan of this month, and the close of the last one
		await load(page, "/month-close");
		const plan = page.getByRole("region", { name: "Ay planı" });
		await plan.getByLabel("Zorunlu harcama sınırı (TL)").fill("5.000,00");
		await plan.getByLabel("İsteğe bağlı harcama sınırı (TL)").fill("1.000,00");
		await plan.getByRole("button", { name: "Kaydet" }).click();
		await expect(plan.getByText("Kaydedildi.")).toBeVisible();

		const close = page.getByRole("region", { name: "Ay kapanışı" });
		const live = (name: string) =>
			close.getByRole("group", { name }).first();
		await expect(close.getByLabel("Kapanacak ay")).toHaveValue(month);
		// 1,000 income - 400 own - 250 by the family. Not the friend's 300.
		await expect(live("Bağımsız denge")).toContainText("₺350,00");
		// 1,000 + 120 in, 400 out. The family's own payments are not here.
		await expect(live("Gerçek nakit akışı")).toContainText("₺720,00");
		// Nobody wrote a plan for that month: no figure, and not a zero.
		await expect(live("Kullanılmayan bütçe")).toContainText("Bu ay için geçerli değil");
		await expect(live("Ayrılabilir para")).toBeVisible();
		await audit(page, "month close");
		await close
			.getByLabel("Bu aya ait kendi kayıtlarımın tamamını girdim.")
			.check();
		await close
			.getByLabel("Ailemin benim için ödediği harcamaların tamamını girdim.")
			.check();
		await close.getByRole("button", { name: "Ayı kapat" }).click();
		await expect(close.getByText(/^Kapanış 1 \(/)).toBeVisible();

		// --- a late record changes today's figure, not the sealed one
		await load(page, "/family-spending");
		await family("50,00", false);
		await load(page, "/month-close");
		await expect(close.getByText(/Kapanıştan sonra kayıtlar değişti/)).toBeVisible();
		await expect(live("Bağımsız denge")).toContainText("₺300,00");
		await close.getByText(/^Kapanış 1 \(/).click();
		await expect(
			close.getByRole("group", { name: "Bağımsız denge" }).nth(1),
		).toContainText("₺350,00");
		await audit(page, "closed month");

		// --- suggestions are answered, and stay answered
		await load(page, "/suggestions");
		const today = page.getByRole("region", { name: "Bugünün önerileri" });
		await expect(today).toBeVisible();
		await audit(page, "suggestions");
		const answer = today.getByRole("button", { name: /^Bana uygun değil/ });
		const before = await answer.count();
		expect(before).toBeGreaterThan(0);
		await answer.first().click();
		await expect(answer).toHaveCount(before - 1);
		await load(page, "/suggestions");
		await expect(page.getByText(/^Kenara koyduklarım \(1\)/)).toBeVisible();

		await load(page, "/");
		await expect(page.getByTestId("dashboard-page")).toBeVisible();
		await audit(page, "dashboard with records");
		expect(errors).toEqual([]);
	});

	test("a card starts with the debt it already had, and no code is asked", async ({
		page,
	}) => {
		const errors: string[] = [];
		page.on("pageerror", (err) => errors.push(err.message));
		await attachVirtualAuthenticator(page);
		await authenticateOrUnlock(page);
		await load(page, "/cards/new");
		await expect(page.getByLabel(/Kodu/)).toHaveCount(0);
		await page.getByTestId("card-display-name-input").fill("Öğrenci Kartı 💳");
		await page.getByTestId("card-issuer-input").fill("Deneme Bankası");
		await page.getByTestId("card-statement-day-input").fill("25");
		await page.getByTestId("card-due-day-input").fill("5");
		await page.locator("#card-credit-limit").fill("10.000,00");
		await page.getByTestId("card-submit-button").click();
		await expect(page).toHaveURL(/\/cards\/[0-9a-f-]{36}$/);

		const opening = page.getByRole("region", { name: "Başlangıç borcu" });
		const debt = page.getByTestId("card-detail-live-liability");
		await opening.getByLabel("Başlangıç günü").fill(`${month}-01`);
		await opening.getByLabel("O gün başındaki borç (TL)").fill("1.250,00");
		await opening.getByRole("button", { name: "Kaydet" }).click();
		await expect(debt).toHaveText("₺1.250,00");
		await opening.getByRole("button", { name: "Düzelt" }).click();
		await opening.getByLabel("O gün başındaki borç (TL)").fill("900,00");
		await audit(page, "card with an opening debt");
		await opening.getByRole("button", { name: "Kaydet" }).click();
		await expect(debt).toHaveText("₺900,00");
		await opening.getByRole("button", { name: "İptal et" }).click();
		await opening.getByRole("button", { name: "Evet, iptal et" }).click();
		await expect(debt).toHaveText("₺0,00");
		await expect(opening).toContainText("yeniden yazılamaz");
		expect(errors).toEqual([]);
	});

	test("accounts and categories are added, corrected and archived", async ({
		page,
	}) => {
		const errors: string[] = [];
		page.on("pageerror", (err) => errors.push(err.message));
		await attachVirtualAuthenticator(page);
		await authenticateOrUnlock(page);
		await load(page, "/settings/records");

		const accounts = page.getByRole("region", {
			name: "Banka ve nakit hesapları",
		});
		await accounts.getByRole("button", { name: "Yeni hesap ekle" }).click();
		await accounts.getByLabel("Yeni hesabın adı").fill("Cüzdan E2E");
		await accounts.getByRole("button", { name: "Ekle", exact: true }).click();
		await accounts.getByRole("button", { name: "Düzenle: Cüzdan E2E" }).click();
		await accounts.getByLabel("Yeni ad").fill("Eski cüzdan");
		await audit(page, "accounts and categories");
		await accounts.getByRole("button", { name: "Kaydet" }).click();
		await accounts
			.getByRole("button", { name: "Arşivle: Eski cüzdan" })
			.click();
		await accounts.getByRole("button", { name: "Evet, arşivle" }).click();
		await expect(accounts.getByText("Kaydedildi.")).toBeVisible();
		await expect(accounts.getByText("Eski cüzdan")).toHaveCount(0);

		const categories = page.getByRole("region", {
			name: "Harcama kategorileri",
		});
		await categories.getByLabel("Yeni kategorinin adı").fill("Evcil hayvan");
		await categories.getByRole("button", { name: "Ekle", exact: true }).click();
		await categories
			.getByRole("button", { name: "Düzenle: Evcil hayvan" })
			.click();
		await categories.getByLabel("Yeni ad").fill("Market");
		await categories.getByRole("button", { name: "Kaydet" }).click();
		await expect(categories.getByRole("alert")).toContainText("zaten var");
		await categories.getByLabel("Yeni ad").fill("Hayvan bakımı");
		await categories.getByRole("button", { name: "Kaydet" }).click();
		await categories
			.getByRole("button", { name: "Arşivle: Hayvan bakımı" })
			.click();
		await categories.getByRole("button", { name: "Evet, arşivle" }).click();
		await expect(categories.getByText("Hayvan bakımı")).toHaveCount(0);
		expect(errors).toEqual([]);
	});

	test("a shared card purchase is repaid, undone and corrected", async ({
		page,
	}) => {
		test.setTimeout(150_000);
		const errors: string[] = [];
		page.on("pageerror", (err) => errors.push(err.message));
		page.on("response", (res) => {
			if (res.status() >= 500) errors.push(`${res.status()} ${res.url()}`);
		});
		await attachVirtualAuthenticator(page);
		await authenticateOrUnlock(page);

		await load(page, "/people/new");
		await page.getByTestId("person-name-input").fill("Deniz Örnek");
		await page.getByTestId("person-submit-btn").click();
		await expect(page.getByTestId("person-detail-page")).toBeVisible();
		const person = new URL(page.url()).pathname;

		await load(page, "/cards/new");
		await page.getByTestId("card-display-name-input").fill("Ortak Kart");
		await page.getByTestId("card-issuer-input").fill("Deneme Bankası");
		await page.getByTestId("card-statement-day-input").fill("25");
		await page.getByTestId("card-due-day-input").fill("5");
		await page.locator("#card-credit-limit").fill("10.000,00");
		await page.getByTestId("card-submit-button").click();
		await expect(page).toHaveURL(/\/cards\/[0-9a-f-]{36}$/);
		const card = new URL(page.url()).pathname;

		// --- half of 400 belongs to a friend
		await load(page, `${card}/purchases/new`);
		await page.getByRole("button", { name: "Ortak Harcama" }).click();
		await page.locator("#shared-amount").fill("400,00");
		await page.getByTestId("shared-merchant-input").fill("Örnek Lokanta");
		await page.getByLabel("Harcama sınıfı").selectOption("DISCRETIONARY_SPEND");
		await page.getByTestId("shared-occurred-at-input").fill(`${month}-10T12:00`);
		await page.getByTestId("candidate-person-select").selectOption({ index: 1 });
		await page.getByTestId("add-participant-btn").click();
		await expect(page.getByTestId("preview-external-share")).toContainText("200,00");
		await page.getByTestId("submit-shared-purchase-button").click();
		await expect(page).not.toHaveURL(/purchases\/new$/);

		// --- the friend pays into an account that is made on the way
		await load(page, `${person}/settle`);
		await page.locator("#settle-amount").fill("200,00");
		await page.getByTestId("method-cash-radio").check();
		await page.getByRole("button", { name: "Yeni hesap ekle" }).click();
		await page.getByLabel("Yeni hesabın adı").fill("Cüzdan");
		await page.getByLabel("Yeni hesabın adı").press("Enter");
		await expect(page.getByLabel("Yeni hesabın adı")).toBeHidden();
		await page.getByLabel("Tarih ve saat").fill(`${month}-15T12:00`);
		await audit(page, "repayment");
		await page.getByTestId("settle-submit-btn").click();
		await expect(page.getByTestId("result-receivable-applied")).toContainText("200,00");

		// --- the payment was a mistake: until it is undone, the purchase is held
		await load(page, card);
		await page.getByRole("link", { name: "Örnek Lokanta" }).click();
		const amount = page.getByLabel("Tutar (TL)");
		await page.getByRole("button", { name: "Düzelt" }).click();
		await amount.fill("300,00");
		await page.getByRole("button", { name: "Kaydet", exact: true }).click();
		await expect(page.getByRole("alert")).toBeVisible();
		await page.getByTestId("view-split-details-link").click();
		await page.getByRole("link", { name: "Deniz Örnek" }).click();
		await page.getByRole("button", { name: /200,00 ödemesini geri al/ }).click();
		await page.getByLabel("Neden").fill("Yanlış kişi");
		await audit(page, "undo a repayment");
		await page.getByRole("button", { name: "Ödemeyi geri al" }).click();
		await expect(page.getByTestId("settlements-history-table")).toContainText("İptal");

		await load(page, card);
		await page.getByRole("link", { name: "Örnek Lokanta" }).click();
		await page.getByRole("button", { name: "Düzelt" }).click();
		await amount.fill("300,00");
		await audit(page, "purchase correction");
		await page.getByRole("button", { name: "Kaydet", exact: true }).click();
		await expect(page.getByTestId("detail-external-receivable")).toContainText("150,00");
		await expect(page.getByTestId("detail-personal-share")).toContainText("150,00");

		// --- a part comes back to the card: the friend gets half of it
		const refunds = page.getByRole("region", { name: "İadeler" });
		await refunds.getByLabel("İade tutarı (TL)").fill("100,00");
		await refunds.getByLabel("İadenin geldiği gün").fill(`${month}-20`);
		await refunds.getByRole("button", { name: "İadeyi kaydet" }).click();
		await expect(refunds.getByTestId("refund-totals")).toContainText("200,00");
		await expect(refunds).toContainText("Deniz Örnek ₺50,00");
		await audit(page, "purchase with a refund");
		await page.getByTestId("void-purchase-btn").click();
		await page.getByTestId("confirm-void-purchase-btn").click();
		await expect(page.getByTestId("void-purchase-error")).toContainText("iade");
		await load(page, "/transactions");
		// A phone shows a list, a desktop a table; the other one is hidden.
		await expect(
			page
				.getByText("İade", { exact: true })
				.filter({ visible: true })
				.first(),
		).toBeVisible();

		// --- the other screens, with these records
		for (const path of [
			card,
			`${card}/purchases/new`,
			`${card}/statements/new`,
			person,
			`${person}/obligations/new`,
			"/cards",
			"/people",
			"/transactions",
			"/income",
			"/midas",
			"/goals",
			"/long-term",
			"/imports",
			"/notifications",
			"/settings/devices",
			"/manual-expenses/new",
		]) {
			await load(page, path);
			await audit(page, path.replace(/[0-9a-f-]{36}/, "…"));
		}
		expect(errors).toEqual([]);
	});

	test("a payment of a chosen card makes a report (F-01)", async ({ page }) => {
		test.setTimeout(120_000);
		const errors: string[] = [];
		page.on("pageerror", (err) => errors.push(err.message));
		page.on("response", (res) => {
			if (res.status() >= 500) errors.push(`${res.status()} ${res.url()}`);
		});
		await attachVirtualAuthenticator(page);
		await authenticateOrUnlock(page);

		// --- an account with money, a card, a purchase and its statement
		await load(page, "/midas");
		await page.getByTestId("midas-create-account-btn").click();
		await page.locator("#provision-name").fill("Yatırım Hesabı");
		await page.getByTestId("btn-create-account-submit").click();
		await expect(page.locator("#provision-name")).toHaveCount(0);
		await page.getByTestId("midas-setup-submit-btn").click();
		await expect(page.getByTestId("midas-setup-card")).toBeHidden();
		await load(page, "/income/receipts/new");
		await page.getByRole("button", { name: "Hesap Oluştur" }).click();
		await page.locator("#provision-name").fill("Banka");
		await page.getByTestId("btn-create-account-submit").click();
		await expect(page.locator("#provision-name")).toBeHidden();
		await load(page, "/midas");
		const own = page.getByRole("region", { name: "Hesaplarım arası kayıt" });
		await own.getByLabel("Kayıt türü").selectOption("OPENING");
		await own.getByLabel("Hangi hesap").selectOption({ label: "Banka" });
		await own.getByLabel("Tarih").fill(`${month}-01`);
		await own.getByLabel("Gün başındaki bakiye (TL)").fill("5.000,00");
		await own.getByRole("button", { name: "Kaydet" }).click();
		await expect(own.getByRole("listitem")).toContainText("5.000,00");

		await load(page, "/cards/new");
		await page.getByTestId("card-display-name-input").fill("Rapor Kartı");
		await page.getByTestId("card-issuer-input").fill("Deneme Bankası");
		await page.getByTestId("card-statement-day-input").fill("25");
		await page.getByTestId("card-due-day-input").fill("5");
		await page.locator("#card-credit-limit").fill("10.000,00");
		await page.getByTestId("card-submit-button").click();
		await expect(page).toHaveURL(/\/cards\/[0-9a-f-]{36}$/);
		const card = new URL(page.url()).pathname;
		await load(page, `${card}/purchases/new`);
		await page.locator("#unshared-amount").fill("120,50");
		await page.getByTestId("unshared-merchant-input").fill("Kırtasiye");
		await page.getByTestId("submit-unshared-purchase-button").click();
		await expect(page.getByTestId("unshared-purchase-form")).toHaveCount(0);
		await load(page, `${card}/statements/new`);
		await page.locator("#statement-amount").fill("120,50");
		await page.getByTestId("reserve-placement-outside").check();
		await page.getByTestId("statement-submit-button").click();
		await expect(page.getByTestId("statement-form")).toHaveCount(0);

		// --- only a card that the owner chooses starts a report
		await load(page, "/month-close");
		const choice = page
			.getByRole("region", { name: "Rapor kartları" })
			.getByRole("checkbox", { name: "Rapor Kartı" });
		await expect(choice).not.toBeChecked();
		await choice.click();
		await expect(choice).toBeChecked();

		await load(page, card);
		await page.getByRole("link", { name: /Dönemi$/ }).click();
		await page.getByTestId("detail-pay-btn").click();
		await page.getByTestId("pay-asset-select").selectOption({ label: "Banka" });
		await page.getByTestId("confirm-statement-pay-button").click();
		await expect(page.getByTestId("detail-reopen-btn")).toBeVisible();

		// --- the job of the next day writes it, one time
		const job = () =>
			page.request
				.post("/__test_run_month_reports__")
				.then((res) => res.json());
		expect(await job()).toEqual({ built: 1, superseded: 0, failed: 0 });
		expect(await job()).toEqual({ built: 0, superseded: 0, failed: 0 });
		await load(page, "/month-close");
		const reports = page.getByRole("region", { name: "Dönem raporları" });
		await expect(reports.getByText(/^Ödeme raporu:/)).toHaveCount(1);
		await expect(reports).toContainText("120,50");
		await audit(page, "payment report");
		expect(errors).toEqual([]);
	});
});
