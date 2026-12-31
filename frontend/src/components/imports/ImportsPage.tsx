import { lazy, Suspense, useState } from "react";
import "../../api/domain-errors";
import { BankDocumentForm } from "./BankDocumentForm";
import { CsvImportForm } from "./CsvImportForm";
import { ImportBatchList } from "./ImportBatchList";

const HistoryPanel = lazy(() =>
	import("./HistoryPanel").then((m) => ({ default: m.HistoryPanel })),
);

export function ImportsPage() {
	const [history, setHistory] = useState(false);
	// Movements read from a document, for the history form.
	const [lines, setLines] = useState("");
	return (
		<div className="page-container imports-page" data-testid="imports-page">
			<header className="page-header">
				<h1 className="page-title">Ekstre İçe Aktar</h1>
				<p className="page-subtitle">
					CSV veya PDF ekstrelerinizi yükleyin, mükerrer kayıtları inceleyin ve
					hareketleri sisteme aktarın.
				</p>
			</header>

			<div className="segmented-tabs-wrapper">
				<div
					className="segmented-tabs"
					role="tablist"
					aria-label="İçe Aktarma Sekmeleri"
				>
					<button
						type="button"
						role="tab"
						aria-selected={!history}
						className={`segmented-tab ${history ? "" : "active"}`}
						onClick={() => setHistory(false)}
					>
						Ekstre aktarımı
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={history}
						className={`segmented-tab ${history ? "active" : ""}`}
						onClick={() => {
							setLines("");
							setHistory(true);
						}}
						data-testid="tab-history"
					>
						Geçmiş (analiz)
					</button>
				</div>
			</div>

			{history ? (
				<Suspense fallback={<p>Yükleniyor…</p>}>
					<HistoryPanel initialText={lines} />
				</Suspense>
			) : (
				<div className="imports-layout">
					<section className="imports-form-section">
						<CsvImportForm />
						<BankDocumentForm
							onHistory={(read) => {
								setLines(read);
								setHistory(true);
							}}
						/>
					</section>

					<section className="imports-list-section">
						<ImportBatchList />
					</section>
				</div>
			)}
		</div>
	);
}
