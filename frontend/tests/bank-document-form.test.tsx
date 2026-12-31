import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as importsApi from "../src/api/imports-api";
import { BankDocumentForm } from "../src/components/imports/BankDocumentForm";
import * as pdf from "../src/lib/pdf-text";
import type { TextLine } from "../src/lib/statement-table";

vi.mock("../src/api/imports-api");
vi.mock("../src/lib/pdf-text");
vi.mock("../src/api/credit-cards-api", () => ({
	fetchAllActiveCreditCards: vi
		.fn()
		.mockResolvedValue([
			{ cardId: "card-1", displayName: "Deneme Kart", lastFour: "0000" },
		]),
}));
const navigate = vi.fn();
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));

const line = (...cells: [number, string][]): TextLine =>
	cells.map(([x, text]) => ({ x, width: text.length * 5, text }));
const statement = [
	line([10, "Tarih"], [100, "Açıklama"], [400, "Tutar"]),
	line([10, "05.01.2026"], [100, "MARKET"], [400, "100,00"]),
	line([10, "06.01.2026"], [100, "KAFE"], [400, "50,00"]),
	line([10, "07.01.2026"], [100, "ÖDEME"], [400, "-30,00"]),
];
const onHistory = vi.fn();
const choose = async (
	lines: TextLine[] | { error: pdf.PdfError },
	unread: number[] = [],
) => {
	vi.mocked(pdf.readPdfFile).mockResolvedValue(
		"error" in lines ? lines : { lines, pages: 1, unread },
	);
	render(
		<QueryClientProvider client={new QueryClient()}>
			<BankDocumentForm onHistory={onHistory} />
		</QueryClientProvider>,
	);
	fireEvent.change(screen.getByLabelText("Banka belgesi (PDF)"), {
		target: { files: [new File(["x"], "gizli-ad.pdf")] },
	});
};

describe("bank document", () => {
	beforeEach(() => vi.clearAllMocks());

	it("shows what was read before anything is sent", async () => {
		await choose(statement);
		const preview = await screen.findByRole("region", { name: "Okunanlar" });
		expect(preview).toHaveTextContent("3 satır");
		expect(preview).toHaveTextContent(/05\.01\.2026.*07\.01\.2026/);
		expect(preview).toHaveTextContent(/İşaretsiz: 2 satır, toplam.*150,00/);
		expect(preview).toHaveTextContent(/Eksi işaretli: 1 satır, toplam.*30,00/);
		expect(preview).toHaveTextContent(/hiçbir bankanın biçimi doğrulanmadı/i);
		expect(importsApi.stageImportBatch).not.toHaveBeenCalled();
	});

	it("sends only the purchases of a card, after the owner compared them", async () => {
		vi.mocked(importsApi.stageImportBatch).mockResolvedValue({
			batch: { id: "b1" },
		} as never);
		await choose(statement);
		const send = await screen.findByRole("button", {
			name: "2 harcamayı incelemeye al",
		});
		await screen.findByRole("option", { name: /Deneme Kart/ });
		fireEvent.change(screen.getByLabelText("Kart"), {
			target: { value: "card-1" },
		});
		expect(send).toBeDisabled();
		fireEvent.click(screen.getByRole("checkbox", { name: /karşılaştırdım/ }));
		fireEvent.change(screen.getByLabelText("Harcama sınıfı"), {
			target: { value: "MANDATORY_EXPENSE" },
		});
		fireEvent.click(send);
		await waitFor(() =>
			expect(navigate).toHaveBeenCalledWith({
				to: "/imports/$batchId",
				params: { batchId: "b1" },
			}),
		);
		const body = vi.mocked(importsApi.stageImportBatch).mock.calls[0]?.[0];
		expect(body).toMatchObject({
			sourceKind: "GENERIC_CSV_V1",
			sourceFileName: "statement-table-2.csv",
		});
		// The name of the file and the document itself stay on the device.
		expect(JSON.stringify(body)).not.toContain("gizli-ad");
		expect((body as { sourceContent: string }).sourceContent).toBe(
			'recordType,cardId,purchaseCategory,date,amount,merchant\nCREDIT_CARD_PURCHASE,card-1,MANDATORY_EXPENSE,2026-01-05,100.00,"MARKET"\nCREDIT_CARD_PURCHASE,card-1,MANDATORY_EXPENSE,2026-01-06,50.00,"KAFE"\n',
		);
	});

	it("an unknown answer is sent again with the same body", async () => {
		vi.mocked(importsApi.stageImportBatch)
			.mockRejectedValueOnce(new TypeError("offline"))
			.mockResolvedValue({ batch: { id: "b1" } } as never);
		await choose(statement);
		await screen.findByRole("option", { name: /Deneme Kart/ });
		fireEvent.change(screen.getByLabelText("Kart"), {
			target: { value: "card-1" },
		});
		fireEvent.click(screen.getByRole("checkbox", { name: /karşılaştırdım/ }));
		fireEvent.click(screen.getByRole("button", { name: /incelemeye al/ }));
		fireEvent.click(await screen.findByRole("button", { name: "Tekrar dene" }));
		await waitFor(() => expect(navigate).toHaveBeenCalled());
		const calls = vi.mocked(importsApi.stageImportBatch).mock.calls;
		expect(calls[1]?.[0]).toEqual(calls[0]?.[0]);
	});

	it("gives the movements of an account to the history list", async () => {
		await choose(statement);
		fireEvent.click(await screen.findByLabelText("Hesap hareketleri"));
		fireEvent.click(screen.getByRole("checkbox", { name: /karşılaştırdım/ }));
		fireEvent.click(
			screen.getByRole("button", { name: "Geçmiş listesine geçir" }),
		);
		expect(onHistory).toHaveBeenCalledWith(
			"05.01.2026;100,00;MARKET\n06.01.2026;50,00;KAFE\n07.01.2026;-30,00;ÖDEME",
		);
		expect(importsApi.stageImportBatch).not.toHaveBeenCalled();
	});

	it("asks which rows are purchases when the document does not say it", async () => {
		await choose([
			statement[0] as TextLine,
			line([10, "05.01.2026"], [100, "MARKET"], [400, "100,00"]),
			line([10, "07.01.2026"], [100, "ÖDEME"], [400, "30,00+"]),
		]);
		await screen.findByRole("option", { name: /Deneme Kart/ });
		fireEvent.change(screen.getByLabelText("Kart"), {
			target: { value: "card-1" },
		});
		fireEvent.click(screen.getByRole("checkbox", { name: /karşılaştırdım/ }));
		expect(
			screen.getByRole("button", { name: /incelemeye al/ }),
		).toBeDisabled();
		fireEvent.change(screen.getByLabelText("Harcama satırları"), {
			target: { value: "NONE" },
		});
		expect(
			screen.getByRole("button", { name: "1 harcamayı incelemeye al" }),
		).toBeEnabled();
	});

	it("shows what stays out: installments, totals and pages without text", async () => {
		await choose(
			[
				...statement,
				line([10, "08.01.2026"], [100, "MAĞAZA 3/6 TAKSİT"], [400, "40,00"]),
				line([100, "Toplam"], [400, "190,00"]),
			],
			[2],
		);
		const preview = await screen.findByRole("region", { name: "Okunanlar" });
		expect(preview).toHaveTextContent(/2\. sayfada okunabilen metin yok/);
		expect(preview).toHaveTextContent(/Toplam 190,00/);
		expect(preview).toHaveTextContent(/MAĞAZA 3\/6 TAKSİT/);
		expect(
			screen.getByRole("button", { name: "2 harcamayı incelemeye al" }),
		).toBeInTheDocument();
	});

	it("does not take an account without a printed direction", async () => {
		await choose(statement.slice(0, 3));
		fireEvent.click(await screen.findByLabelText("Hesap hareketleri"));
		fireEvent.click(screen.getByRole("checkbox", { name: /karşılaştırdım/ }));
		expect(
			screen.getByRole("button", { name: "Geçmiş listesine geçir" }),
		).toBeDisabled();
		expect(screen.getByText(/para girişi mi çıkışı mı/)).toBeInTheDocument();
	});

	it("names what it could not read, and shows no part of it", async () => {
		await choose([
			...statement,
			line([10, "08.01.2026"], [100, "X"], [400, "12,3"]),
		]);
		expect(await screen.findByRole("alert")).toHaveTextContent(
			/5\. satır okunamadı/,
		);
		expect(screen.queryByRole("region", { name: "Okunanlar" })).toBeNull();
	});

	it.each([
		["PASSWORD", /parola/],
		["NO_TEXT", /taranmış/],
		["TOO_LARGE", /10 MB/],
	] as const)("says what is wrong with the file: %s", async (error, text) => {
		await choose({ error });
		expect(await screen.findByRole("alert")).toHaveTextContent(text);
	});
});
