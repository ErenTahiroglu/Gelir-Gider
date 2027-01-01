/**
 * Reads the movement table of a bank PDF on this device. The document and its
 * name are not sent; the owner compares what was read and then gives it to the
 * same review as a CSV file, or to the history list. Nothing is recorded here.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { fetchAllActiveCreditCards } from "../../api/credit-cards-api";
import { stageImportBatch } from "../../api/imports-api";
import type { StageImportBatchResponse } from "../../api/imports-types";
import { formatMoneyToTry } from "../../lib/money";
import { type PdfError, readPdfFile } from "../../lib/pdf-text";
import { SPENDING_CLASS, type SpendingClass } from "../../lib/spending-class";
import {
	hasDirection,
	type Mark,
	purchaseMark,
	readStatementTable,
	type StatementError,
	type StatementRow,
	toCardCsv,
	toHistoryLines,
	totalOf,
} from "../../lib/statement-table";
import { useExclusiveWrite } from "../../lib/use-exclusive-write";
import { WriteStatus } from "../common/WriteStatus";

const FILE_ERROR: Record<PdfError, string> = {
	TOO_LARGE: "Dosya 10 MB sınırını aşıyor.",
	TOO_MANY_PAGES: "Belge 60 sayfadan uzun.",
	TOO_SLOW: "Belge 30 saniyede okunamadı.",
	PASSWORD: "Belge parola korumalı. Parolasız bir kopyasını seçin.",
	NOT_A_PDF: "Dosya bir PDF olarak okunamadı.",
	NO_TEXT: "Belgede metin yok; taranmış bir belge okunamaz.",
};
const TABLE_ERROR: Record<StatementError, string> = {
	NO_TABLE:
		"Tarih, açıklama ve tutar başlıkları olan bir hareket tablosu bulunamadı.",
	NO_ROWS: "Tabloda hareket bulunamadı.",
	LINE_UNREADABLE: "satır okunamadı; bu yüzden hiçbir satır alınmadı.",
	OTHER_TABLE:
		"satırda başlıkları tanınmayan bir tablo var; hiçbir satır alınmadı.",
	UNKNOWN_COLUMN:
		"satırda başlığı tanınmayan bir sütunda değer var; anlamı bilinmediği için hiçbir satır alınmadı.",
	OTHER_CURRENCY: "satırda TL dışında bir tutar var; hiçbir satır alınmadı.",
	BALANCE_MISMATCH:
		"satırda bakiye tutara uymuyor; hiçbir satır alınmadı. Bir hareket eksik okunmuş olabilir.",
};
const MARK: Record<Mark, string> = {
	NONE: "İşaretsiz",
	PLUS: "Artı işaretli",
	MINUS: "Eksi işaretli",
	DEBIT: "Borç / çıkan sütunu",
	CREDIT: "Alacak / giren sütunu",
};
/** A planned purchase needs its goal, so it is chosen for one row. */
const CLASSES = [
	"UNCLASSIFIED",
	"MANDATORY_EXPENSE",
	"DISCRETIONARY_SPEND",
] as const;
interface Found {
	rows: StatementRow[];
	skipped: string[];
	unread: number[];
	quiet: number[];
}
const date = (day: string) => day.split("-").reverse().join(".");

export function BankDocumentForm({
	onHistory,
}: {
	onHistory: (lines: string) => void;
}) {
	const navigate = useNavigate();
	const client = useQueryClient();
	const [reading, setReading] = useState(false);
	const [problem, setProblem] = useState<string | null>(null);
	const [found, setFound] = useState<Found | null>(null);
	const [mark, setMark] = useState<Mark | null>(null);
	const [kind, setKind] = useState<"CARD" | "ACCOUNT">("CARD");
	const [cardId, setCardId] = useState("");
	const [spendingClass, setSpendingClass] =
		useState<SpendingClass>("UNCLASSIFIED");
	const [compared, setCompared] = useState(false);
	// A slow file must not replace the one that was chosen after it.
	const latest = useRef(0);
	const cards = useQuery({
		queryKey: ["active-credit-cards"],
		queryFn: () => fetchAllActiveCreditCards(),
	});
	const write = useExclusiveWrite({
		refresh: () => client.invalidateQueries({ queryKey: ["import-batches"] }),
		reread: async () => ({ isError: false }),
		reset: () => {},
	});

	async function choose(file: File) {
		const turn = ++latest.current;
		setFound(null);
		setProblem(null);
		setCompared(false);
		setReading(true);
		let error: string | null = null;
		let next: Found | null = null;
		try {
			const pdf = await readPdfFile(file);
			if ("error" in pdf) error = FILE_ERROR[pdf.error];
			else {
				const table = readStatementTable(pdf.lines);
				if ("rows" in table) next = { ...table, unread: pdf.unread };
				else {
					error = `${table.line === null ? "" : `${table.line}. `}${TABLE_ERROR[table.error]}`;
				}
			}
		} catch {
			error = "PDF okuyucu yüklenemedi. Bağlantınızı kontrol edin.";
		}
		if (turn !== latest.current) return;
		setReading(false);
		setProblem(error);
		setFound(next);
		setMark(next && purchaseMark(next.rows));
	}

	const rows = found?.rows ?? [];
	const quiet = (found?.quiet ?? []).filter(
		(page) => !found?.unread.includes(page),
	);
	const days = rows.map((row) => row.date).sort();
	const marks = (Object.keys(MARK) as Mark[])
		.map((key) => ({ key, rows: rows.filter((row) => row.mark === key) }))
		.filter((group) => group.rows.length > 0);
	const card = mark && toCardCsv(rows, cardId, mark, spendingClass);

	function send() {
		if (!card || !cardId) return;
		const body = {
			sourceKind: "GENERIC_CSV_V1" as const,
			sourceContent: card.csv,
			// The reader and its version, not the name of the document.
			sourceFileName: "statement-table-2.csv",
			observedAt: new Date().toISOString(),
		};
		let staged: StageImportBatchResponse | undefined;
		void write.run({
			send: async () => {
				staged = await stageImportBatch(body);
			},
			done: () => {
				if (!staged) return;
				void navigate({
					to: "/imports/$batchId",
					params: { batchId: staged.batch.id },
				});
			},
		});
	}

	return (
		<section className="card mb-4" aria-label="Banka belgesinden oku">
			<h2 className="card-title">Banka belgesinden oku</h2>
			<p>
				Belge yalnız bu cihazda okunur; dosya ve adı hiçbir yere gönderilmez.
			</p>
			<label className="form-label">
				Banka belgesi (PDF)
				<input
					type="file"
					accept="application/pdf,.pdf"
					className="form-input"
					disabled={write.locked}
					onChange={(event) => {
						const file = event.target.files?.[0];
						if (file) void choose(file);
					}}
				/>
			</label>
			{reading && <p role="status">Okunuyor…</p>}
			{problem && (
				<div className="error-alert" role="alert">
					{problem}
				</div>
			)}
			<WriteStatus write={write} />
			{found && (
				<section aria-label="Okunanlar">
					<h3>Okunanlar</h3>
					<p>
						{rows.length} satır, {date(days[0] ?? "")} –{" "}
						{date(days.at(-1) ?? "")}.
					</p>
					<ul>
						{marks.map((group) => (
							<li key={group.key}>
								{MARK[group.key]}: {group.rows.length} satır, toplam{" "}
								{formatMoneyToTry(totalOf(group.rows))}
							</li>
						))}
					</ul>
					{found.unread.length > 0 && (
						<div className="error-alert" role="alert">
							{found.unread.join(", ")}. sayfada okunabilen metin yok (taranmış,
							yan basılmış veya boş). Orada hareket varsa bu belgeyi
							kullanmayın.
						</div>
					)}
					{quiet.length > 0 && (
						<p>
							{quiet.join(", ")}. sayfada hareket bulunmadı. Belgede orada
							hareket görüyorsanız bu belgeyi kullanmayın.
						</p>
					)}
					{found.skipped.length > 0 && (
						<>
							<p>Hareket sayılmayan satırlar:</p>
							<ul>
								{found.skipped.map((text, index) => (
									// biome-ignore lint/suspicious/noArrayIndexKey: equal lines are distinct rows
									<li key={index}>{text}</li>
								))}
							</ul>
						</>
					)}
					<p>
						Tablo, sütun başlıklarından okundu; henüz hiçbir bankanın biçimi
						doğrulanmadı. Satır sayısını ve toplamları belgeyle karşılaştırın.
					</p>
					<details>
						<summary>Satırları göster</summary>
						<ul>
							{rows.map((row, index) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: equal lines are distinct rows
								<li key={index}>
									{date(row.date)} · {formatMoneyToTry(row.amount)} ·{" "}
									{row.description}
								</li>
							))}
						</ul>
					</details>
					<fieldset disabled={write.locked}>
						<legend>Belgenin türü</legend>
						<label>
							<input
								type="radio"
								name="document-kind"
								checked={kind === "CARD"}
								onChange={() => setKind("CARD")}
							/>{" "}
							Kart ekstresi
						</label>{" "}
						<label>
							<input
								type="radio"
								name="document-kind"
								checked={kind === "ACCOUNT"}
								onChange={() => setKind("ACCOUNT")}
							/>{" "}
							Hesap hareketleri
						</label>
						<label className="form-label">
							<input
								type="checkbox"
								checked={compared}
								onChange={(e) => setCompared(e.target.checked)}
							/>{" "}
							Satır sayısını ve toplamları belgeyle karşılaştırdım.
						</label>
						{kind === "CARD" ? (
							<>
								<label className="form-label">
									Kart
									<select
										className="form-input"
										value={cardId}
										onChange={(e) => setCardId(e.target.value)}
									>
										<option value="">Seçin</option>
										{cards.data?.map((c) => (
											<option key={c.cardId} value={c.cardId}>
												{c.displayName}
											</option>
										))}
									</select>
								</label>
								<label className="form-label">
									Harcama satırları
									<select
										className="form-input"
										value={mark ?? ""}
										onChange={(e) => setMark((e.target.value as Mark) || null)}
									>
										<option value="">Belgeye bakıp seçin</option>
										{marks.map(({ key }) => (
											<option key={key} value={key}>
												{MARK[key]}
											</option>
										))}
									</select>
								</label>
								<label className="form-label">
									Harcama sınıfı
									<select
										className="form-input"
										value={spendingClass}
										onChange={(e) =>
											setSpendingClass(e.target.value as SpendingClass)
										}
									>
										{CLASSES.map((key) => (
											<option key={key} value={key}>
												{SPENDING_CLASS[key]}
											</option>
										))}
									</select>
								</label>
								<p className="form-hint">
									Bütün satırlar için geçerlidir; tek tek değiştirebilirsiniz.
								</p>
								{card && card.left > 0 && (
									<p>
										Diğer {card.left} satır (ödeme, iade) alınmaz. Ödemeyi kendi
										ekranından, iadeyi o harcamanın sayfasındaki “İadeler”
										bölümünden girin.
									</p>
								)}
								{card && card.installments.length > 0 && (
									<>
										<p>
											Taksit satırları alınmaz; taksitli alışverişi bir kez, tam
											tutarıyla girin:
										</p>
										<ul>
											{card.installments.map((text, index) => (
												// biome-ignore lint/suspicious/noArrayIndexKey: equal lines are distinct rows
												<li key={index}>{text}</li>
											))}
										</ul>
									</>
								)}
								<button
									type="button"
									className="btn btn-primary"
									disabled={!compared || !cardId || !card?.purchases}
									onClick={send}
								>
									{card?.purchases ?? 0} harcamayı incelemeye al
								</button>
							</>
						) : (
							<>
								{!hasDirection(rows) && (
									<p>
										Belge, satırların para girişi mi çıkışı mı olduğunu açıkça
										göstermiyor; bu liste geçirilemez.
									</p>
								)}
								<button
									type="button"
									className="btn btn-primary"
									disabled={!compared || !hasDirection(rows)}
									onClick={() => onHistory(toHistoryLines(rows))}
								>
									Geçmiş listesine geçir
								</button>
							</>
						)}
					</fieldset>
				</section>
			)}
		</section>
	);
}
