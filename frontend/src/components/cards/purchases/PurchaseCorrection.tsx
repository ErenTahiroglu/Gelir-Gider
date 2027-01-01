/**
 * Corrects one card purchase: every value it was saved with, its class and its
 * category. A shared purchase keeps its split rule; the server works out the
 * new shares.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import {
	reviseSharedCreditCardPurchase,
	updateCreditCardPurchase,
} from "../../../api/credit-cards-api";
import type {
	CreditCardPurchaseItem,
	CreditCardPurchaseSplitProductDto,
} from "../../../api/credit-cards-types";
import {
	fetchCategoryAssignment,
	fetchSpendingCategories,
} from "../../../api/manual-expenses-api";
import { assignSpendingCategory } from "../../../api/quick-entry-api";
import {
	formatIstanbulDateTimeLocal,
	parseIstanbulDateTimeLocalToIso,
} from "../../../lib/istanbul-date";
import { normalizeTurkishMoneyInput } from "../../../lib/money";
import {
	SPENDING_CLASS,
	type SpendingClass,
} from "../../../lib/spending-class";
import { useExclusiveWrite } from "../../../lib/use-exclusive-write";
import { SpendingClassField } from "../../common/SpendingClassField";
import { WriteStatus } from "../../common/WriteStatus";

const participantsOf = (split: CreditCardPurchaseSplitProductDto) =>
	split.participants.map((p) => ({
		personId: p.personId,
		...(split.method === "MANUAL" && { shareAmount: p.shareAmount }),
		...(split.method === "RATIO" && { weight: p.weight ?? 1 }),
		...(p.dueDate && { dueDate: p.dueDate }),
		...(p.description && { description: p.description }),
	}));

export function PurchaseCorrection({
	cardId,
	purchase,
	split,
}: {
	cardId: string;
	purchase: CreditCardPurchaseItem;
	split?: CreditCardPurchaseSplitProductDto | undefined;
}) {
	const client = useQueryClient();
	const id = purchase.eventId ?? purchase.purchaseId ?? "";
	const categories = useQuery({
		queryKey: ["spending-categories"],
		queryFn: fetchSpendingCategories,
	});
	const assigned = useQuery({
		queryKey: ["spending-category-assignment", id],
		queryFn: () => fetchCategoryAssignment(id, "CREDIT_CARD_PURCHASE"),
	});
	const categoryId = assigned.data?.assignments[id] ?? "";
	const before = {
		amount: purchase.amount.replace(".", ","),
		purchaseCategory: purchase.purchaseCategory as SpendingClass,
		merchant: purchase.merchant ?? "",
		description: purchase.description ?? "",
		installmentCount: String(purchase.installmentCount ?? 1),
		day: purchase.occurredAt
			? formatIstanbulDateTimeLocal(new Date(purchase.occurredAt))
			: "",
		categoryId,
	};
	const [form, setForm] = useState<typeof before | null>(null);
	/** What the form was filled from; a newer revision must not be lost. */
	const [base, setBase] = useState({ purchase, split, before });
	const edit = (next: Partial<typeof before>) =>
		setForm(form && { ...form, ...next });
	const write = useExclusiveWrite({
		refresh: () => client.invalidateQueries(),
		reread: async () => {
			await client.invalidateQueries();
			return assigned.refetch();
		},
		reset: () => setForm(null),
	});

	function submit(event: FormEvent) {
		event.preventDefault();
		if (!form) return;
		const { purchase, split, before } = base;
		const money = normalizeTurkishMoneyInput(form.amount);
		const installments = Number(form.installmentCount);
		if (!money.valid || !money.canonical) {
			write.setError(money.error ?? "Geçersiz tutar");
			return;
		}
		if (
			!Number.isInteger(installments) ||
			installments < 1 ||
			installments > 60
		) {
			write.setError("Taksit sayısı 1 ile 60 arasında olmalıdır.");
			return;
		}
		let occurredAt = purchase.occurredAt ?? "";
		try {
			if (form.day !== before.day) {
				occurredAt = parseIstanbulDateTimeLocalToIso(form.day);
			}
		} catch {
			write.setError("Tarih ve saat biçimi geçersiz.");
			return;
		}
		const { categoryId: newCategory, ...values } = form;
		const { categoryId: oldCategory, ...oldValues } = before;
		const valuesChanged = JSON.stringify(values) !== JSON.stringify(oldValues);
		const categoryChanged = newCategory !== oldCategory && newCategory !== "";
		if (!valuesChanged && !categoryChanged) {
			write.setError("Kaydedilecek değişiklik yok.");
			return;
		}
		const body = {
			amount: money.canonical,
			purchaseCategory: form.purchaseCategory,
			...(form.purchaseCategory === "SHORT_TERM_PURCHASE" &&
				purchase.shortTermGoalId && {
					shortTermGoalId: purchase.shortTermGoalId,
				}),
			...(form.merchant.trim() && { merchant: form.merchant.trim() }),
			...(form.description.trim() && { description: form.description.trim() }),
			...(installments > 1 && { installmentCount: installments }),
			occurredAt,
		};
		const key = crypto.randomUUID();
		void write.run({
			send: async () => {
				let revised: Partial<typeof base> | null = null;
				if (valuesChanged && split) {
					const result = await reviseSharedCreditCardPurchase(
						cardId,
						id,
						{
							...body,
							expectedPurchaseRevisionNo: purchase.revisionNo,
							expectedSplitRevisionNo: split.revisionNo,
							splitMethod: split.method,
							...(split.method === "RATIO" && {
								userWeight: split.userWeight ?? 1,
							}),
							participants: participantsOf(split),
						},
						key,
					);
					revised = {
						purchase: {
							...purchase,
							occurredAt,
							revisionNo: result.purchase?.revisionNo,
						},
						split: result.split,
					};
				} else if (valuesChanged) {
					const result = await updateCreditCardPurchase(
						cardId,
						id,
						{ ...body, expectedRevisionNo: purchase.revisionNo },
						key,
					);
					revised = {
						purchase: {
							...purchase,
							occurredAt,
							revisionNo: result.revisionNo,
						},
					};
				}
				// If only the category is refused, only the category is sent again.
				if (revised) {
					setBase({
						...base,
						...revised,
						before: { ...values, categoryId: oldCategory },
					});
				}
				if (categoryChanged) {
					await assignSpendingCategory({
						subjectType: "CREDIT_CARD_PURCHASE",
						subjectId: id,
						categoryId: newCategory,
					});
				}
			},
			done: () => setForm(null),
		});
	}

	const classes = (Object.keys(SPENDING_CLASS) as SpendingClass[]).filter(
		// A planned purchase belongs to a goal, which is chosen when it is made.
		(c) => c !== "SHORT_TERM_PURCHASE" || base.purchase.purchaseCategory === c,
	);
	const categoryName = categories.data?.categories.find(
		(c) => c.id === categoryId,
	)?.name;

	return (
		<section
			className="card"
			aria-labelledby="purchase-correction"
			style={{ padding: "1.25rem", marginTop: "1.5rem" }}
		>
			<h2 id="purchase-correction">Sınıf ve kategori</h2>
			<dl>
				<dt>Harcama sınıfı</dt>
				<dd>
					{SPENDING_CLASS[purchase.purchaseCategory as SpendingClass] ?? "—"}
				</dd>
				<dt>Kategori</dt>
				<dd>
					{assigned.isError ? "okunamadı" : (categoryName ?? "Seçilmemiş")}
				</dd>
			</dl>
			{form ? (
				<form onSubmit={submit} noValidate>
					<fieldset disabled={write.locked} style={{ border: 0, padding: 0 }}>
						<label className="form-label">
							Tutar (TL)
							<input
								inputMode="decimal"
								className="form-input"
								value={form.amount}
								onChange={(e) => edit({ amount: e.target.value })}
							/>
						</label>
						<label className="form-label">
							Tarih ve saat
							<input
								type="datetime-local"
								className="form-input"
								value={form.day}
								onChange={(e) => edit({ day: e.target.value })}
							/>
						</label>
						<label className="form-label">
							İşyeri
							<input
								className="form-input"
								maxLength={200}
								value={form.merchant}
								onChange={(e) => edit({ merchant: e.target.value })}
							/>
						</label>
						<label className="form-label">
							Açıklama
							<input
								className="form-input"
								maxLength={500}
								value={form.description}
								onChange={(e) => edit({ description: e.target.value })}
							/>
						</label>
						<label className="form-label">
							Taksit sayısı
							<input
								type="number"
								min={1}
								max={60}
								className="form-input"
								value={form.installmentCount}
								onChange={(e) => edit({ installmentCount: e.target.value })}
							/>
						</label>
						<SpendingClassField
							value={form.purchaseCategory}
							options={classes}
							onChange={(purchaseCategory) => edit({ purchaseCategory })}
						/>
						<label className="form-label">
							Kategori
							<select
								className="form-input"
								value={form.categoryId}
								onChange={(e) => edit({ categoryId: e.target.value })}
							>
								{!base.before.categoryId && (
									<option value="">Seçilmemiş</option>
								)}
								{(categories.data?.categories ?? [])
									.filter(
										(c) =>
											c.status === "ACTIVE" || c.id === base.before.categoryId,
									)
									.map((c) => (
										<option key={c.id} value={c.id}>
											{c.name}
										</option>
									))}
							</select>
						</label>
						{Number(base.before.installmentCount) > 1 &&
							(form.amount !== base.before.amount ||
								form.day !== base.before.day ||
								form.installmentCount !== base.before.installmentCount) && (
								<p>
									Kaydettikten sonra aşağıdaki taksit planını kontrol edin:
									girilmiş bir plan kendiliğinden değişmez.
								</p>
							)}
						{base.split && (
							<p>
								Bu ortak bir harcama: paylar aynı kurala göre yeniden
								hesaplanır.
							</p>
						)}
						<button type="submit" className="btn btn-primary">
							Kaydet
						</button>{" "}
						<button
							type="button"
							className="btn btn-secondary"
							onClick={() => setForm(null)}
						>
							Vazgeç
						</button>
					</fieldset>
				</form>
			) : (
				<button
					type="button"
					className="btn btn-secondary"
					disabled={!assigned.data && !assigned.isError}
					onClick={() => {
						write.setError(null);
						setBase({ purchase, split, before });
						setForm(before);
					}}
				>
					Düzelt
				</button>
			)}
			<WriteStatus write={write} />
		</section>
	);
}
