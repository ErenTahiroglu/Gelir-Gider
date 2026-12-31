/**
 * Past account movements for analysis only: nothing here creates a record, a
 * balance or a debt. A month without a list is unknown, never zero.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import "../../api/domain-errors";
import {
	addHistoryBatch,
	fetchHistoryAccounts,
	fetchHistoryBatches,
	fetchHistoryRows,
	fetchHistorySummary,
	type HistoryRow,
	type HistoryRowInput,
	reviseHistoryRow,
	setHistoryCutover,
	withdrawHistoryBatch,
} from "../../api/history-api";
import { parseHistoryLines } from "../../lib/history-lines";
import { getIstanbulCalendarDate } from "../../lib/istanbul-date";
import { formatMoneyToTry } from "../../lib/money";
import { useExclusiveWrite } from "../../lib/use-exclusive-write";
import { WriteStatus } from "../common/WriteStatus";

const COVERAGE = {
	COVERED: "Tam",
	PARTIAL: "Kısmi (en az bu kadar)",
	UNKNOWN: "Bilinmiyor",
	LEDGER: "Uygulama kayıtlarından",
} as const;
const DIRECTION = {
	OUTFLOW: "Çıkan",
	INFLOW: "Gelen",
	TRANSFER: "Transfer",
} as const;

const money = (value: string | null) =>
	value === null ? "—" : formatMoneyToTry(value);

/** The last twelve months, up to the current one. */
function summaryRange(today: string) {
	const [y, m] = today.split("-").map(Number) as [number, number];
	const from = new Date(Date.UTC(y, m - 12, 1)).toISOString().slice(0, 7);
	return [from, today.slice(0, 7)] as const;
}

export function HistoryPanel({
	initialText = "",
}: {
	/** Lines read from a document; the owner still previews them. */
	initialText?: string;
}) {
	const queryClient = useQueryClient();
	const [from, to] = summaryRange(getIstanbulCalendarDate().dateString);
	const accounts = useQuery({
		queryKey: ["history", "accounts"],
		queryFn: fetchHistoryAccounts,
	});
	const batches = useQuery({
		queryKey: ["history", "batches"],
		queryFn: fetchHistoryBatches,
	});
	const summary = useQuery({
		queryKey: ["history", "summary", from, to],
		queryFn: () => fetchHistorySummary(from, to),
	});

	const [accountId, setAccountId] = useState("");
	const [cutover, setCutover] = useState("");
	const [text, setText] = useState(initialText);
	const [rows, setRows] = useState<HistoryRowInput[] | null>(null);
	const [period, setPeriod] = useState({ start: "", end: "" });
	// The lists the owner saw when they ticked the box.
	const [confirmed, setConfirmed] = useState<string[]>([]);
	const [open, setOpen] = useState<string | null>(null);
	const [withdrawing, setWithdrawing] = useState<string | null>(null);

	const reset = () => {
		setRows(null);
		setWithdrawing(null);
	};
	const write = useExclusiveWrite({
		refresh: () => queryClient.invalidateQueries({ queryKey: ["history"] }),
		reread: () => batches.refetch(),
		reset,
	});
	const { locked, run, setError } = write;

	const account = accounts.data?.accounts.find(
		(a) => a.accountId === accountId,
	);
	const names = new Map(
		accounts.data?.accounts.map((a) => [a.accountId, a.name]),
	);
	const first = rows?.map((r) => r.date).sort()[0] ?? "";
	const last =
		rows
			?.map((r) => r.date)
			.sort()
			.at(-1) ?? "";

	// The newest list owns the days it covers, so an older one loses them.
	const hidden = (batches.data?.batches ?? []).filter(
		(b) =>
			!b.withdrawn &&
			b.accountId === accountId &&
			b.coverageStart <= period.end &&
			period.start <= b.coverageEnd,
	);

	const replaces = hidden.every((b) => confirmed.includes(b.batchId));

	function preview(event: React.FormEvent) {
		event.preventDefault();
		setRows(null);
		const read = parseHistoryLines(text);
		if ("error" in read) {
			setError(read.error);
			return;
		}
		setError(null);
		const days = read.rows.map((r) => r.date).sort();
		setRows(read.rows);
		setConfirmed([]);
		setPeriod({ start: days[0] ?? "", end: days.at(-1) ?? "" });
	}

	function approve() {
		if (!rows) return;
		const body = {
			accountId,
			coverageStart: period.start,
			coverageEnd: period.end,
			parserType: "PASTED_LINES" as const,
			parserVersion: "1" as const,
			currency: "TRY" as const,
			rows,
			...(hidden.length > 0 && {
				replacesBatchIds: hidden.map((b) => b.batchId),
			}),
		};
		void run({
			send: () => addHistoryBatch(body),
			done: () => {
				setText("");
				reset();
			},
		});
	}

	function saveCutover(event: React.FormEvent) {
		event.preventDefault();
		if (!account) return;
		const body = {
			cutoverDate:
				cutover || account.cutoverDate || account.suggestedCutoverDate,
			expectedRevisionNo: account.cutoverRevisionNo,
		};
		const key = crypto.randomUUID();
		void run({
			send: () => setHistoryCutover(accountId, body, key),
			done: () => setCutover(""),
		});
	}

	const toggle = (row: HistoryRow, change: Partial<HistoryRow>) => {
		const next = { ...row, ...change };
		const body = {
			date: next.date,
			direction: next.direction,
			amount: next.amount,
			description: next.description,
			category: next.category,
			excluded: next.excluded,
			expectedRevisionNo: row.revisionNo,
		};
		const key = crypto.randomUUID();
		void run({
			send: () => reviseHistoryRow(row.rowId, body, key),
			done: () => {},
		});
	};

	return (
		<section className="card" data-testid="history-panel">
			<h2>Geçmiş hareketler (yalnız analiz)</h2>
			<p>
				Buraya girilen satırlar kayıt, bakiye veya borç oluşturmaz. Yalnız
				geçmiş harcamayı anlamak için kullanılır.
			</p>
			<WriteStatus write={write} />

			<label>
				Hesap
				<select
					value={accountId}
					disabled={locked}
					onChange={(e) => {
						setAccountId(e.target.value);
						setCutover("");
						setRows(null);
					}}
				>
					<option value="">Seçin</option>
					{accounts.data?.accounts.map((a) => (
						<option key={a.accountId} value={a.accountId}>
							{a.name}
						</option>
					))}
				</select>
			</label>

			{account && (
				<form onSubmit={saveCutover}>
					<label>
						Kesme tarihi
						<input
							type="date"
							disabled={locked}
							value={
								cutover || account.cutoverDate || account.suggestedCutoverDate
							}
							onChange={(e) => setCutover(e.target.value)}
						/>
					</label>
					<p>
						Bu günden itibaren uygulamadaki kayıtlar geçerlidir; bu günden önce
						yalnız yapıştırdığınız satırlar sayılır.
					</p>
					<button type="submit" className="btn btn-secondary" disabled={locked}>
						Kesme tarihini kaydet
					</button>
				</form>
			)}

			{account?.cutoverDate && (
				<form onSubmit={preview}>
					<label>
						Hareketler
						<textarea
							rows={8}
							value={text}
							disabled={locked}
							placeholder="05.01.2026;-125,50;Market"
							onChange={(e) => {
								setText(e.target.value);
								setRows(null);
							}}
						/>
					</label>
					<p>
						Her satır: tarih;tutar;açıklama. Çıkan para eksi işaretiyle yazılır.
					</p>
					<button type="submit" className="btn btn-secondary" disabled={locked}>
						Önizle
					</button>
				</form>
			)}

			{rows && (
				<div>
					<p>{rows.length} satır</p>
					<ul>
						{rows.map((row, index) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: equal lines are distinct rows
							<li key={index}>
								{row.date} · {DIRECTION[row.direction]} ·{" "}
								{formatMoneyToTry(row.amount)} · {row.description}{" "}
								<label>
									<input
										type="checkbox"
										aria-label={`Transfer: ${row.description}`}
										checked={row.direction === "TRANSFER"}
										disabled={locked}
										onChange={(e) => {
											const original = parseHistoryLines(text);
											if ("error" in original) return;
											const direction = e.target.checked
												? "TRANSFER"
												: (original.rows[index]?.direction ?? "OUTFLOW");
											setRows(
												rows.map((r, i) =>
													i === index ? { ...r, direction } : r,
												),
											);
										}}
									/>
									Transfer
								</label>
							</li>
						))}
					</ul>
					<p>
						Kendi hesaplarınız arasındaki aktarmaları ve kart ekstresi ödemesini
						“Transfer” olarak işaretleyin; yoksa iki kez sayılır.
					</p>
					<label>
						Dönem başı
						<input
							type="date"
							value={period.start}
							disabled={locked}
							onChange={(e) => {
								setPeriod({ ...period, start: e.target.value });
								setConfirmed([]);
							}}
						/>
					</label>
					<label>
						Dönem sonu
						<input
							type="date"
							value={period.end}
							disabled={locked}
							onChange={(e) => {
								setPeriod({ ...period, end: e.target.value });
								setConfirmed([]);
							}}
						/>
					</label>
					{(period.start < first || period.end > last) && (
						<p>
							Dönem satırlardan geniş: aradaki günlerde hareket olmadığını
							bildirmiş olursunuz.
						</p>
					)}
					{hidden.length > 0 && (
						<div role="note">
							<p>
								Bu liste, dönemindeki günlerde aşağıdaki listelerin yerini alır.
								O günlerde yalnız bu satırlar sayılır. Eksik satır eklemek için
								o günlerin bütün satırlarını yapıştırın. Eski listedeki düzeltme
								ve çıkarmalar taşınmaz.
							</p>
							<ul>
								{hidden.map((b) => (
									<li key={b.batchId}>
										{b.coverageStart} – {b.coverageEnd} · {b.rowCount} satır
									</li>
								))}
							</ul>
							<label>
								<input
									type="checkbox"
									checked={replaces}
									disabled={locked}
									onChange={(e) =>
										setConfirmed(
											e.target.checked ? hidden.map((b) => b.batchId) : [],
										)
									}
								/>
								Bu günlerde eski satırlar sayılmasın
							</label>
						</div>
					)}
					<button
						type="button"
						className="btn btn-primary"
						disabled={locked || !replaces}
						onClick={approve}
					>
						Onayla ve kaydet
					</button>
				</div>
			)}

			<h3>Listeler</h3>
			{batches.isError && <p role="alert">Listeler okunamadı.</p>}
			{batches.data?.batches.length === 0 && <p>Henüz liste yok.</p>}
			<ul>
				{batches.data?.batches.map((batch) => (
					<li key={batch.batchId}>
						{names.get(batch.accountId)} · {batch.coverageStart} –{" "}
						{batch.coverageEnd} · {batch.rowCount} satır
						{batch.withdrawn && " · geri çekildi"}{" "}
						<button
							type="button"
							className="btn btn-secondary"
							onClick={() =>
								setOpen(open === batch.batchId ? null : batch.batchId)
							}
						>
							Satırlar
						</button>{" "}
						{!batch.withdrawn &&
							(withdrawing === batch.batchId ? (
								<button
									type="button"
									className="btn btn-primary"
									disabled={locked}
									onClick={() =>
										void run({
											send: () => withdrawHistoryBatch(batch.batchId),
											done: () => setWithdrawing(null),
										})
									}
								>
									Evet, geri çek
								</button>
							) : (
								<button
									type="button"
									className="btn btn-secondary"
									disabled={locked}
									onClick={() => setWithdrawing(batch.batchId)}
								>
									Geri çek
								</button>
							))}
						{open === batch.batchId && (
							<BatchRows
								batchId={batch.batchId}
								locked={locked || batch.withdrawn}
								toggle={toggle}
							/>
						)}
					</li>
				))}
			</ul>

			<h3>Aylık özet</h3>
			{summary.isError && <p role="alert">Özet okunamadı.</p>}
			<table>
				<thead>
					<tr>
						<th>Ay</th>
						<th>Hesap</th>
						<th>Kapsam</th>
						<th>Çıkan</th>
						<th>Gelen</th>
						<th>Transfer</th>
					</tr>
				</thead>
				<tbody>
					{summary.data?.months.map((m) => (
						<tr key={`${m.accountId}-${m.month}`}>
							<td>{m.month}</td>
							<td>{m.accountName}</td>
							<td>{COVERAGE[m.coverage]}</td>
							<td>{money(m.outflow)}</td>
							<td>{money(m.inflow)}</td>
							<td>{money(m.transfer)}</td>
						</tr>
					))}
				</tbody>
			</table>
		</section>
	);
}

function BatchRows({
	batchId,
	locked,
	toggle,
}: {
	batchId: string;
	locked: boolean;
	toggle: (row: HistoryRow, change: Partial<HistoryRow>) => void;
}) {
	const rows = useQuery({
		queryKey: ["history", "rows", batchId],
		queryFn: () => fetchHistoryRows(batchId),
	});
	if (rows.isError) return <p role="alert">Satırlar okunamadı.</p>;
	return (
		<ul>
			{rows.data?.rows.map((row) => (
				<li key={row.rowId}>
					{row.date} · {DIRECTION[row.direction]} ·{" "}
					{formatMoneyToTry(row.amount)} · {row.description}
					{!row.counted && " · sayılmıyor"}{" "}
					<button
						type="button"
						className="btn btn-secondary"
						disabled={locked}
						aria-label={`${row.excluded ? "Say" : "Sayma"}: ${row.description}`}
						onClick={() => toggle(row, { excluded: !row.excluded })}
					>
						{row.excluded ? "Say" : "Sayma"}
					</button>
				</li>
			))}
		</ul>
	);
}
