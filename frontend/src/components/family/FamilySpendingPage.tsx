/**
 * Purchases the family paid directly (DEC-7). They count as the owner's
 * consumption and as family support; no money of the owner moves.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ApiError, isNetworkUncertainError } from "../../api/errors";
import {
	createFamilySpending,
	type FamilySpendingFields,
	type FamilySpendingRecord,
	fetchFamilySpending,
	updateFamilySpending,
	voidFamilySpending,
} from "../../api/family-api";
import { fetchSpendingCategories } from "../../api/manual-expenses-api";
import { getIstanbulCalendarDate } from "../../lib/istanbul-date";
import { formatMoneyToTry, normalizeTurkishMoneyInput } from "../../lib/money";

const today = () => getIstanbulCalendarDate().dateString;
const emptyForm = () => ({
	purchaseDate: today(),
	amount: "",
	spendingCategoryId: "",
	budgetCategory: "",
	description: "",
	instrumentLabel: "",
});

/** The server may or may not have stored the write. */
const outcomeUnknown = (error: unknown) =>
	!(error instanceof ApiError) ||
	isNetworkUncertainError(error) ||
	error.status >= 500 ||
	error.status === 408 ||
	error.status === 429;

/** One write with its body and idempotency key fixed, so a retry is identical. */
interface Write {
	send: () => Promise<unknown>;
	done: () => void;
}

const messageOf = (error: unknown) =>
	error instanceof ApiError && !outcomeUnknown(error)
		? error.userMessage
		: "Sonuç alınamadı. Aynı bilgilerle tekrar deneyin; kayıt iki kez oluşmaz.";

export function FamilySpendingPage() {
	const queryClient = useQueryClient();
	const list = useQuery({
		queryKey: ["family-spending"],
		queryFn: fetchFamilySpending,
	});
	const categories = useQuery({
		queryKey: ["spending-categories"],
		queryFn: fetchSpendingCategories,
	});
	const active = (categories.data?.categories ?? []).filter(
		(c) => c.status === "ACTIVE",
	);

	const [form, setForm] = useState(emptyForm);
	const [editing, setEditing] = useState<FamilySpendingRecord | null>(null);
	const [cancelling, setCancelling] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [saved, setSaved] = useState(false);
	const [pending, setPending] = useState<Write | null>(null);
	// Nothing else can be written while one outcome is open.
	const locked = busy || pending !== null;

	const chosen = active.find((c) => c.id === form.spendingCategoryId);
	const fixedType =
		chosen?.defaultBudgetCategory === "MANDATORY_EXPENSE" ||
		chosen?.defaultBudgetCategory === "DISCRETIONARY_SPEND"
			? chosen.defaultBudgetCategory
			: null;

	const set = (name: keyof typeof form) => (value: string) =>
		setForm((current) => ({ ...current, [name]: value }));

	const reset = () => {
		setForm(emptyForm());
		setEditing(null);
	};

	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: ["family-spending"] });

	async function run(write: Write) {
		setBusy(true);
		setError(null);
		setSaved(false);
		try {
			await write.send();
			setPending(null);
			write.done();
			setSaved(true);
		} catch (e) {
			setError(messageOf(e));
			setPending(outcomeUnknown(e) ? write : null);
			if (outcomeUnknown(e)) return;
			// The record on screen is stale: it has to be opened again.
			if ((e as ApiError).code.endsWith("REVISION_CONFLICT")) reset();
		} finally {
			setBusy(false);
		}
		await refresh();
	}

	/** Gives up the unknown write, but only once the list can be seen. */
	async function checkList() {
		setBusy(true);
		const read = await list.refetch();
		setBusy(false);
		if (read.isError) return;
		setPending(null);
		setError(null);
		setCancelling(null);
		reset();
	}

	function submit(event: React.FormEvent) {
		event.preventDefault();
		const money = normalizeTurkishMoneyInput(form.amount);
		const budgetCategory = form.budgetCategory || fixedType;
		if (!money.valid || !money.canonical) {
			setError(money.error ?? "Geçersiz tutar");
			return;
		}
		if (!form.spendingCategoryId) {
			setError("Kategori seçin.");
			return;
		}
		if (!budgetCategory) {
			setError("Bu kategori için bütçe türü seçin.");
			return;
		}
		const fields: FamilySpendingFields = {
			purchaseDate: form.purchaseDate,
			amount: money.canonical,
			spendingCategoryId: form.spendingCategoryId,
			budgetCategory: budgetCategory as FamilySpendingFields["budgetCategory"],
			beneficiary: "SELF",
			...(form.description.trim() && {
				description: form.description.trim(),
			}),
			...(form.instrumentLabel.trim() && {
				instrumentLabel: form.instrumentLabel.trim(),
			}),
		};
		const key = crypto.randomUUID();
		const target = editing;
		void run({
			send: () =>
				target
					? updateFamilySpending(
							target.consumptionId,
							{ ...fields, expectedRevisionNo: target.revisionNo },
							key,
						)
					: createFamilySpending(fields, key),
			done: reset,
		});
	}

	const edit = (record: FamilySpendingRecord) => {
		setEditing(record);
		setForm({
			purchaseDate: record.purchaseDate,
			amount: record.amount.replace(".", ","),
			spendingCategoryId: record.spendingCategoryId,
			budgetCategory: record.budgetCategory,
			description: record.description ?? "",
			instrumentLabel: record.instrumentLabel ?? "",
		});
	};

	const nameOf = (id: string) =>
		categories.data?.categories.find((c) => c.id === id)?.name ?? "Kategori";

	return (
		<div className="page-container">
			<h1>Ailenin Ödediği Harcamalar</h1>
			<p>
				Ailenizin doğrudan ödediği harcamaları buraya yazın. Kendi tüketiminiz
				ve aile desteği olarak sayılır; hesabınızdan para çıkmaz, kart borcu
				oluşmaz. Ailenizin bankaya yaptığı ödemeyi ayrıca girmeyin.
			</p>

			<form onSubmit={submit} noValidate>
				<fieldset disabled={locked} style={{ border: 0, padding: 0 }}>
					<h2>{editing ? "Kaydı düzelt" : "Yeni harcama"}</h2>
					<div className="form-group">
						<label className="form-label" htmlFor="family-date">
							Tarih
						</label>
						<input
							id="family-date"
							type="date"
							className="form-input"
							max={today()}
							value={form.purchaseDate}
							onChange={(e) => set("purchaseDate")(e.target.value)}
						/>
					</div>
					<div className="form-group">
						<label className="form-label" htmlFor="family-amount">
							Tutar (TL)
						</label>
						<input
							id="family-amount"
							inputMode="decimal"
							className="form-input"
							value={form.amount}
							onChange={(e) => set("amount")(e.target.value)}
						/>
					</div>
					<div className="form-group">
						<label className="form-label" htmlFor="family-category">
							Kategori
						</label>
						<select
							id="family-category"
							className="form-input"
							value={form.spendingCategoryId}
							onChange={(e) =>
								setForm((current) => ({
									...current,
									spendingCategoryId: e.target.value,
									budgetCategory: "",
								}))
							}
						>
							<option value="">Seçin</option>
							{active.map((c) => (
								<option key={c.id} value={c.id}>
									{c.name}
								</option>
							))}
						</select>
					</div>
					<div className="form-group">
						<label className="form-label" htmlFor="family-type">
							Bütçe türü
						</label>
						<select
							id="family-type"
							className="form-input"
							value={form.budgetCategory || fixedType || ""}
							onChange={(e) => set("budgetCategory")(e.target.value)}
						>
							<option value="">Seçin</option>
							<option value="MANDATORY_EXPENSE">Zorunlu gider</option>
							<option value="DISCRETIONARY_SPEND">İsteğe bağlı harcama</option>
						</select>
					</div>
					<div className="form-group">
						<label className="form-label" htmlFor="family-note">
							Açıklama (isteğe bağlı)
						</label>
						<input
							id="family-note"
							className="form-input"
							maxLength={500}
							value={form.description}
							onChange={(e) => set("description")(e.target.value)}
						/>
					</div>
					<div className="form-group">
						<label className="form-label" htmlFor="family-instrument">
							Ödeme aracı (isteğe bağlı, örn. ek kart)
						</label>
						<input
							id="family-instrument"
							className="form-input"
							maxLength={100}
							value={form.instrumentLabel}
							onChange={(e) => set("instrumentLabel")(e.target.value)}
						/>
					</div>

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

			{error && (
				<div className="error-alert" role="alert">
					{error}
				</div>
			)}
			{saved && <p role="status">Kaydedildi.</p>}
			{pending && (
				<p>
					<button
						type="button"
						className="btn btn-primary"
						disabled={busy}
						onClick={() => void run(pending)}
					>
						Tekrar dene
					</button>{" "}
					<button
						type="button"
						className="btn btn-secondary"
						disabled={busy}
						onClick={() => void checkList()}
					>
						Listeyi kontrol et
					</button>
				</p>
			)}

			<h2>Kayıtlar</h2>
			{list.isError && (
				<div className="error-alert" role="alert">
					Kayıtlar yüklenemedi.
				</div>
			)}
			{list.data && (
				<p>
					{list.data.coverageStartDate
						? `${list.data.coverageStartDate} tarihinden önceki harcamalar bilinmiyor.`
						: "Henüz kayıt yok. Geçmiş bilinmiyor; sıfır sayılmaz."}
				</p>
			)}
			<ul>
				{list.data?.records.map((record) => {
					const label = `${record.purchaseDate} ${nameOf(record.spendingCategoryId)}`;
					return (
						<li key={record.consumptionId}>
							<span>
								{label}: {formatMoneyToTry(record.amount)}
								{record.description ? ` (${record.description})` : ""}
							</span>{" "}
							<button
								type="button"
								className="btn btn-sm btn-secondary"
								aria-label={`Düzelt: ${label}`}
								disabled={locked}
								onClick={() => edit(record)}
							>
								Düzelt
							</button>{" "}
							{cancelling === record.consumptionId ? (
								<button
									type="button"
									className="btn btn-sm btn-danger"
									disabled={locked}
									onClick={() => {
										const key = crypto.randomUUID();
										void run({
											send: () =>
												voidFamilySpending(
													record.consumptionId,
													record.revisionNo,
													key,
												),
											done: () => {
												setCancelling(null);
												if (editing?.consumptionId === record.consumptionId) {
													reset();
												}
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
									onClick={() => setCancelling(record.consumptionId)}
								>
									İptal et
								</button>
							)}
						</li>
					);
				})}
			</ul>
		</div>
	);
}
