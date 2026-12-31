/**
 * Purchases the family paid directly (DEC-7). The owner's own ones count as
 * consumption and as family support; no money of the owner moves. A purchase
 * for another person is neither, and its repayment belongs to the family.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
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
import { useExclusiveWrite } from "../../lib/use-exclusive-write";
import { WriteStatus } from "../common/WriteStatus";
import {
	FamilyMoneyEntries,
	type MoneyTarget,
	RepaymentForm,
} from "./FamilyMoney";

const today = () => getIstanbulCalendarDate().dateString;
const emptyForm = () => ({
	purchaseDate: today(),
	amount: "",
	spendingCategoryId: "",
	budgetCategory: "",
	beneficiary: "SELF" as FamilySpendingFields["beneficiary"],
	beneficiaryName: "",
	description: "",
	instrumentLabel: "",
});
/** Exact cents of a server amount. */
const cents = (amount: string) => Math.round(Number(amount) * 100);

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
	const [target, setTarget] = useState<MoneyTarget | null>(null);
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
		setCancelling(null);
		setTarget(null);
	};

	const write = useExclusiveWrite({
		refresh: () =>
			queryClient.invalidateQueries({
				predicate: (query) =>
					/family-spending|dashboard|midas|ledger|transactions/.test(
						String(query.queryKey[0]),
					),
			}),
		reread: () => list.refetch(),
		reset,
	});
	const { locked, run, setError } = write;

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
			beneficiary: form.beneficiary,
			...(form.beneficiary === "OTHER" &&
				form.beneficiaryName.trim() && {
					beneficiaryName: form.beneficiaryName.trim(),
				}),
			...(form.description.trim() && {
				description: form.description.trim(),
			}),
			...(form.instrumentLabel.trim() && {
				instrumentLabel: form.instrumentLabel.trim(),
			}),
		};
		const key = crypto.randomUUID();
		const edited = editing;
		void run({
			send: () =>
				edited
					? updateFamilySpending(
							edited.consumptionId,
							{ ...fields, expectedRevisionNo: edited.revisionNo },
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
			beneficiary: record.beneficiary,
			beneficiaryName: record.beneficiaryName ?? "",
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
				Ailenizin doğrudan ödediği harcamaları buraya yazın. Sizin için
				yapılanlar kendi tüketiminiz ve aile desteği sayılır; hesabınızdan para
				çıkmaz, kart borcu oluşmaz. Ailenizin bankaya yaptığı ödemeyi ayrıca
				girmeyin.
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
						<label className="form-label" htmlFor="family-beneficiary">
							Kimin için
						</label>
						<select
							id="family-beneficiary"
							className="form-input"
							value={form.beneficiary}
							onChange={(e) => set("beneficiary")(e.target.value)}
						>
							<option value="SELF">Benim için</option>
							<option value="OTHER">Başka biri için</option>
						</select>
					</div>
					{form.beneficiary === "OTHER" && (
						<div className="form-group">
							<label className="form-label" htmlFor="family-person">
								Kişi (isteğe bağlı)
							</label>
							<input
								id="family-person"
								className="form-input"
								maxLength={100}
								aria-describedby="family-person-note"
								value={form.beneficiaryName}
								onChange={(e) => set("beneficiaryName")(e.target.value)}
							/>
							<p id="family-person-note">
								Tüketiminize ve aile desteğine sayılmaz. O kişinin geri ödediği
								para ailenindir; geliriniz veya serbest paranız olmaz.
							</p>
						</div>
					)}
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

			<WriteStatus write={write} />

			<h2>Kayıtlar</h2>
			{list.isError && (
				<div className="error-alert" role="alert">
					Kayıtlar yüklenemedi.
				</div>
			)}
			{list.data && (
				<p>
					{list.data.coverageStartDate
						? `${list.data.coverageStartDate} tarihinden önceki harcamalar bilinmiyor. Sonrasında da yalnız girdiğiniz harcamalar görünür.`
						: list.data.records.length > 0
							? "Sizin için kayıtlı harcama yok. Geçmiş bilinmiyor; sıfır sayılmaz."
							: "Henüz kayıt yok. Geçmiş bilinmiyor; sıfır sayılmaz."}
				</p>
			)}
			<ul>
				{list.data?.records.map((record) => {
					const label = `${record.purchaseDate} ${nameOf(record.spendingCategoryId)}`;
					const other = record.beneficiary === "OTHER";
					const open = (cents(record.amount) - cents(record.repaid)) / 100;
					return (
						<li key={record.consumptionId}>
							<span>
								{label}: {formatMoneyToTry(record.amount)}
								{record.description ? ` (${record.description})` : ""}
								{other &&
									` · ${record.beneficiaryName ?? "Başka biri"} için; geri ödenen ${formatMoneyToTry(record.repaid)}, kalan ${formatMoneyToTry(open.toFixed(2))}`}
							</span>{" "}
							{other && open > 0 && (
								<button
									type="button"
									className="btn btn-sm btn-secondary"
									aria-label={`Geri ödeme ekle: ${label}`}
									disabled={locked}
									onClick={() =>
										setTarget({
											consumptionId: record.consumptionId,
											label,
											amount: open.toFixed(2),
										})
									}
								>
									Geri ödeme ekle
								</button>
							)}{" "}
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

			{target && (
				<RepaymentForm
					key={target.consumptionId}
					target={target}
					write={write}
					done={() => setTarget(null)}
				/>
			)}
			{list.data && list.data.familyMoney.length > 0 && (
				<FamilyMoneyEntries
					entries={list.data.familyMoney}
					held={list.data.heldForFamily}
					write={write}
				/>
			)}
		</div>
	);
}
