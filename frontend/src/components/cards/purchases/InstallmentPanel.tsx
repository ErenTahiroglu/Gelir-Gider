import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import "../../../api/domain-errors";
import {
	fetchInstallments,
	type InstallmentRow,
	saveInstallments,
} from "../../../api/installments-api";
import { parseInstallmentLines } from "../../../lib/installment-lines";
import { formatCentsToTry, formatMoneyToTry } from "../../../lib/money";
import { useExclusiveWrite } from "../../../lib/use-exclusive-write";

const STATES = {
	NONE: "Satır girilmemiş. Ne zaman ne kadar ödeneceği bilinmiyor.",
	PARTIAL: "Satırlar harcama tutarından az; eksik taksit var.",
	COMPLETE: "Satırlar harcama tutarını karşılıyor.",
	STALE: "Harcama değişmiş: satırlar kullanılmıyor. Yeniden kontrol edin.",
};

const day = (iso: string) => iso.split("-").reverse().join(".");
const cents = (value: string) => BigInt(value.replace(".", ""));

function RowList({ rows }: { rows: InstallmentRow[] }) {
	return (
		<ul>
			{rows.map((row) => (
				<li key={row.dueDate}>
					{day(row.dueDate)} · {formatMoneyToTry(row.amount)}
				</li>
			))}
		</ul>
	);
}

export function InstallmentPanel({
	purchaseId,
	installmentCount,
}: {
	purchaseId: string;
	installmentCount: number | null;
}) {
	const queryClient = useQueryClient();
	const schedule = useQuery({
		queryKey: ["installments", purchaseId],
		queryFn: () => fetchInstallments(purchaseId),
	});
	const [text, setText] = useState("");
	const [preview, setPreview] = useState<InstallmentRow[] | null>(null);
	const write = useExclusiveWrite({
		refresh: () =>
			queryClient.invalidateQueries({ queryKey: ["installments"] }),
		reread: () => schedule.refetch(),
		reset: () => setPreview(null),
	});
	const { locked, run, setError } = write;

	const data = schedule.data;
	if (schedule.isError) {
		return <p role="alert">Taksit satırları okunamadı.</p>;
	}
	if (!data) return <p>Taksit satırları okunuyor…</p>;
	// Without installments there is nothing to ask for.
	if ((installmentCount ?? 1) < 2 && data.state === "NONE") return null;

	function read() {
		setPreview(null);
		const result = parseInstallmentLines(text);
		if ("error" in result) {
			setError(result.error);
			return;
		}
		setError(null);
		setPreview(result.rows);
	}

	function send(rows: InstallmentRow[]) {
		const body = { rows, expectedRevisionNo: data?.revisionNo ?? 0 };
		const key = crypto.randomUUID();
		void run({
			send: () => saveInstallments(purchaseId, body, key),
			done: () => {
				setText("");
				setPreview(null);
			},
		});
	}

	return (
		<section className="card">
			<h3>Taksit satırları</h3>
			<p>{STATES[data.state]}</p>
			<RowList rows={data.rows} />
			{data.rows.length > 0 && (
				<>
					<button
						type="button"
						className="btn"
						disabled={locked}
						onClick={() =>
							setText(
								data.rows
									.map((r) => `${day(r.dueDate)} ${r.amount.replace(".", ",")}`)
									.join("\n"),
							)
						}
					>
						Satırları düzelt
					</button>
					<button
						type="button"
						className="btn"
						disabled={locked}
						onClick={() => send([])}
					>
						Satırları sil
					</button>
				</>
			)}
			<label>
				Taksit satırları
				<textarea
					rows={5}
					value={text}
					disabled={locked}
					placeholder="Son ödeme tarihi ve tutar, her satıra bir taksit"
					onChange={(e) => {
						setText(e.target.value);
						setPreview(null);
					}}
				/>
			</label>
			<button type="button" className="btn" disabled={locked} onClick={read}>
				Önizle
			</button>
			{write.error && <p role="alert">{write.error}</p>}
			{write.pending && (
				<>
					<button
						type="button"
						className="btn"
						disabled={write.busy}
						onClick={() => write.pending && void run(write.pending)}
					>
						Tekrar dene
					</button>
					<button
						type="button"
						className="btn"
						disabled={write.busy}
						onClick={() => void write.checkList()}
					>
						Satırları kontrol et
					</button>
				</>
			)}
			{preview && (
				<div>
					<RowList rows={preview} />
					<p>
						Toplam{" "}
						{formatCentsToTry(
							preview.reduce((sum, r) => sum + cents(r.amount), 0n),
						)}{" "}
						· Harcama {formatMoneyToTry(data.purchaseAmount)}
					</p>
					<button
						type="button"
						className="btn btn-primary"
						disabled={locked}
						onClick={() => send(preview)}
					>
						Satırları kaydet
					</button>
				</div>
			)}
		</section>
	);
}
