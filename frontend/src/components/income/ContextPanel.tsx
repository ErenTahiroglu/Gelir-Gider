/**
 * Dated facts about the owner's situation: when an income ends, the family
 * support ceiling and expected changes. Only a confirmed fact changes a
 * figure; none of them moves money.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
	type ContextDimension,
	type ContextFact,
	type ContextFactFields,
	createContextFact,
	fetchContextFacts,
	updateContextFact,
	voidContextFact,
} from "../../api/context-api";
import "../../api/domain-errors";
import { fetchIncomeSources } from "../../api/income-api";
import { formatMoneyToTry, normalizeTurkishMoneyInput } from "../../lib/money";
import { useExclusiveWrite } from "../../lib/use-exclusive-write";
import { WriteStatus } from "../common/WriteStatus";

const DIMENSIONS: Record<ContextDimension, string> = {
	INCOME_END: "Gelirin bitişi",
	SUPPORT_CEILING: "Aile destek tavanı",
	TRANSITION: "Beklenen geçiş",
	EDUCATION: "Eğitim durumu",
	EMPLOYMENT: "Çalışma durumu",
	HOUSING: "Konut durumu",
};
const STATES: Record<ContextFactFields["state"], string> = {
	PLANNED: "Planlanıyor",
	ACTIVE: "Geçerli",
	ENDED: "Bitti",
	UNCERTAIN: "Belirsiz",
};

const emptyForm = () => ({
	dimension: "INCOME_END" as ContextDimension,
	incomeSourceId: "",
	state: "PLANNED" as ContextFactFields["state"],
	confirmed: false,
	effectiveDate: "",
	untilDate: "",
	amount: "",
	note: "",
});

export function ContextPanel() {
	const queryClient = useQueryClient();
	const list = useQuery({
		queryKey: ["financial-context"],
		queryFn: fetchContextFacts,
	});
	const sources = useQuery({
		queryKey: ["income-sources", "context"],
		queryFn: () => fetchIncomeSources({ limit: 100, includeArchived: true }),
	});

	const [form, setForm] = useState(emptyForm);
	const [editing, setEditing] = useState<ContextFact | null>(null);
	const [cancelling, setCancelling] = useState<string | null>(null);

	const reset = () => {
		setForm(emptyForm());
		setEditing(null);
		setCancelling(null);
	};
	// An end date changes what the income screens show.
	const refresh = () =>
		queryClient.invalidateQueries({
			predicate: (query) =>
				/income|reference|budget|financial-context/.test(
					String(query.queryKey[0]),
				),
		});
	const write = useExclusiveWrite({
		refresh,
		reread: () => list.refetch(),
		reset,
	});
	const { locked, run, setError } = write;

	const set =
		<K extends keyof ReturnType<typeof emptyForm>>(name: K) =>
		(value: ReturnType<typeof emptyForm>[K]) =>
			setForm((current) => ({ ...current, [name]: value }));

	const isEnd = form.dimension === "INCOME_END";
	const isCeiling = form.dimension === "SUPPORT_CEILING";

	function submit(event: React.FormEvent) {
		event.preventDefault();
		if (isEnd && !form.incomeSourceId) {
			setError("Gelir kaynağını seçin.");
			return;
		}
		if (!form.effectiveDate) {
			setError("Tarih girin.");
			return;
		}
		const money = isCeiling ? normalizeTurkishMoneyInput(form.amount) : null;
		if (money && !money.canonical) {
			setError(money.error ?? "Geçersiz tutar");
			return;
		}
		if (!isEnd && !isCeiling && !form.note.trim()) {
			setError("Kısa bir not yazın.");
			return;
		}
		const fields: ContextFactFields = {
			dimension: form.dimension,
			...(isEnd && { incomeSourceId: form.incomeSourceId }),
			state: form.state,
			certainty: form.confirmed ? "CONFIRMED" : "FORECAST",
			effectiveDate: form.effectiveDate,
			...(!isEnd && form.untilDate && { untilDate: form.untilDate }),
			...(money?.canonical && { amount: money.canonical }),
			...(form.note.trim() && { note: form.note.trim() }),
		};
		const key = crypto.randomUUID();
		const target = editing;
		void run({
			send: () =>
				target
					? updateContextFact(
							target.contextId,
							{ ...fields, expectedRevisionNo: target.revisionNo },
							key,
						)
					: createContextFact(fields, key),
			done: reset,
		});
	}

	const edit = (fact: ContextFact) => {
		setEditing(fact);
		setForm({
			dimension: fact.dimension,
			incomeSourceId: fact.incomeSourceId ?? "",
			state: fact.state,
			confirmed: fact.certainty === "CONFIRMED",
			effectiveDate: fact.effectiveDate,
			untilDate: fact.untilDate ?? "",
			amount: fact.amount?.replace(".", ",") ?? "",
			note: fact.note ?? "",
		});
	};

	const sourceName = (id: string | null) =>
		sources.data?.sources.find((s) => s.sourceId === id)?.name ?? "Gelir";

	const field = (
		id: string,
		label: string,
		control: React.ReactElement,
	): React.ReactElement => (
		<div className="form-group">
			<label className="form-label" htmlFor={id}>
				{label}
			</label>
			{control}
		</div>
	);

	return (
		<section>
			<p>
				Bir gelirin ne zaman bittiğini, aile desteği tavanını ve beklediğiniz
				değişiklikleri buraya yazın. Yalnız onayladığınız kayıtlar hesapları
				değiştirir; tahminler kendiliğinden gerçeğe dönüşmez. Hiçbiri para
				hareketi oluşturmaz.
			</p>
			<form onSubmit={submit} noValidate>
				<fieldset disabled={locked} style={{ border: 0, padding: 0 }}>
					<h2>{editing ? "Kaydı düzelt" : "Yeni kayıt"}</h2>
					{field(
						"context-dimension",
						"Kayıt türü",
						<select
							id="context-dimension"
							className="form-input"
							disabled={editing !== null}
							value={form.dimension}
							onChange={(e) =>
								set("dimension")(e.target.value as ContextDimension)
							}
						>
							{Object.entries(DIMENSIONS).map(([value, label]) => (
								<option key={value} value={value}>
									{label}
								</option>
							))}
						</select>,
					)}
					{isEnd &&
						field(
							"context-source",
							"Gelir kaynağı",
							<select
								id="context-source"
								className="form-input"
								disabled={editing !== null}
								value={form.incomeSourceId}
								onChange={(e) => set("incomeSourceId")(e.target.value)}
							>
								<option value="">Seçin</option>
								{sources.data?.sources.map((s) => (
									<option key={s.sourceId} value={s.sourceId}>
										{s.name}
									</option>
								))}
							</select>,
						)}
					{field(
						"context-date",
						isEnd ? "Son gelir günü" : "Başlangıç günü",
						<input
							id="context-date"
							type="date"
							className="form-input"
							value={form.effectiveDate}
							onChange={(e) => set("effectiveDate")(e.target.value)}
						/>,
					)}
					{!isEnd &&
						field(
							"context-until",
							"Bitiş günü (isteğe bağlı)",
							<input
								id="context-until"
								type="date"
								className="form-input"
								value={form.untilDate}
								onChange={(e) => set("untilDate")(e.target.value)}
							/>,
						)}
					{isCeiling &&
						field(
							"context-amount",
							"Aylık tavan (TL)",
							<input
								id="context-amount"
								inputMode="decimal"
								className="form-input"
								value={form.amount}
								onChange={(e) => set("amount")(e.target.value)}
							/>,
						)}
					{field(
						"context-state",
						"Durum",
						<select
							id="context-state"
							className="form-input"
							value={form.state}
							onChange={(e) =>
								set("state")(e.target.value as ContextFactFields["state"])
							}
						>
							{Object.entries(STATES).map(([value, label]) => (
								<option key={value} value={value}>
									{label}
								</option>
							))}
						</select>,
					)}
					{field(
						"context-note",
						"Not",
						<input
							id="context-note"
							className="form-input"
							maxLength={500}
							value={form.note}
							onChange={(e) => set("note")(e.target.value)}
						/>,
					)}
					<label className="form-group">
						<input
							type="checkbox"
							checked={form.confirmed}
							onChange={(e) => set("confirmed")(e.target.checked)}
						/>{" "}
						Onaylıyorum: hesaplara uygulansın
					</label>
					<button type="submit" className="btn btn-primary">
						Kaydet
					</button>
					{editing && (
						<button type="button" className="btn btn-secondary" onClick={reset}>
							Vazgeç
						</button>
					)}
				</fieldset>
			</form>

			<WriteStatus write={write} />

			<h2>Kayıtlar</h2>
			{list.isError && (
				<div className="error-alert" role="alert">
					Kayıtlar yüklenemedi.
				</div>
			)}
			{list.data?.facts.length === 0 && (
				<p>Henüz kayıt yok. Destek tavanı belirtilmedi; sıfır sayılmaz.</p>
			)}
			<ul>
				{list.data?.facts.map((fact) => {
					const label = `${DIMENSIONS[fact.dimension]} ${fact.effectiveDate}`;
					return (
						<li key={fact.contextId}>
							<span>
								{label}
								{fact.dimension === "INCOME_END"
									? `: ${sourceName(fact.incomeSourceId)}`
									: ""}
								{fact.amount ? `: ${formatMoneyToTry(fact.amount)}` : ""}
								{fact.untilDate ? ` (${fact.untilDate} gününe kadar)` : ""}
								{fact.note ? ` — ${fact.note}` : ""} ·{" "}
								{fact.certainty === "CONFIRMED" ? "Onaylı" : "Tahmin"} ·{" "}
								{STATES[fact.state]}
							</span>{" "}
							<button
								type="button"
								className="btn btn-sm btn-secondary"
								aria-label={`Düzelt: ${label}`}
								disabled={locked}
								onClick={() => edit(fact)}
							>
								Düzelt
							</button>{" "}
							{cancelling === fact.contextId ? (
								<button
									type="button"
									className="btn btn-sm btn-danger"
									disabled={locked}
									onClick={() => {
										const key = crypto.randomUUID();
										void run({
											send: () =>
												voidContextFact(fact.contextId, fact.revisionNo, key),
											done: () => {
												// An unrelated draft stays.
												if (editing?.contextId === fact.contextId) reset();
												else setCancelling(null);
											},
										});
									}}
								>
									Evet, iptal et
								</button>
							) : (
								<button
									type="button"
									className="btn btn-sm btn-secondary"
									aria-label={`İptal et: ${label}`}
									disabled={locked}
									onClick={() => setCancelling(fact.contextId)}
								>
									İptal et
								</button>
							)}
						</li>
					);
				})}
			</ul>
		</section>
	);
}
