import { useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import type { ProductIncomeSourceItem } from "../../api/income-types";
import { correctIncomeSource } from "../../api/records-api";
import { focusOnOpen } from "../../lib/focus";
import { normalizeTurkishMoneyInput } from "../../lib/money";
import { useExclusiveWrite } from "../../lib/use-exclusive-write";
import { WriteStatus } from "../common/WriteStatus";

/** The name and the expected amount; another kind of income is a new source. */
export function IncomeSourceCorrection({
	source,
	onClose,
}: {
	source: ProductIncomeSourceItem;
	onClose: (saved?: boolean) => void;
}) {
	const client = useQueryClient();
	const [name, setName] = useState(source.name);
	const [amount, setAmount] = useState(source.expectedMonthlyAmount ?? "");
	const hasAmount = source.referenceMethod !== "ROLLING_MEDIAN";
	const refresh = () => client.invalidateQueries();
	const write = useExclusiveWrite({
		refresh,
		// The list shows what was stored, so the form closes and is opened again.
		reread: async () => {
			await refresh();
			return { isError: false };
		},
		reset: onClose,
	});

	function submit(event: FormEvent) {
		event.preventDefault();
		if (!name.trim()) {
			write.setError("Ad yazın.");
			return;
		}
		let expectedMonthlyAmount: string | null = null;
		const optional = source.referenceMethod === "EXCLUDED";
		if (hasAmount && !(optional && !amount.trim())) {
			const money = normalizeTurkishMoneyInput(amount);
			if (!money.valid || !money.canonical) {
				write.setError(money.error ?? "Geçersiz tutar");
				return;
			}
			expectedMonthlyAmount = money.canonical;
		}
		const fields = { name: name.trim(), expectedMonthlyAmount };
		void write.run({
			send: () => correctIncomeSource(source.sourceId, fields),
			done: () => onClose(true),
		});
	}

	return (
		<section className="card p-4 mb-4" aria-labelledby="correct-source">
			<h3 id="correct-source">Gelir kaynağını düzelt</h3>
			<p>
				Yeni tutar bundan sonraki hesaplarda kullanılır. Kapatılan ayların
				raporu ve alınan gelirler değişmez. Tür, yöntem veya hesap değiştiyse bu
				kaynağı arşivleyin ve yeni bir kaynak ekleyin.
			</p>
			<form onSubmit={submit} noValidate>
				<fieldset disabled={write.locked} style={{ border: 0, padding: 0 }}>
					<div className="form-group">
						<label className="form-label" htmlFor="correct-name">
							Kaynak adı
						</label>
						<input
							id="correct-name"
							ref={focusOnOpen}
							className="form-input"
							maxLength={120}
							value={name}
							onChange={(e) => setName(e.target.value)}
						/>
					</div>
					{hasAmount && (
						<div className="form-group">
							<label className="form-label" htmlFor="correct-amount">
								Beklenen aylık tutar (TL)
							</label>
							<input
								id="correct-amount"
								inputMode="decimal"
								className="form-input"
								value={amount}
								onChange={(e) => setAmount(e.target.value)}
							/>
						</div>
					)}
					<button type="submit" className="btn btn-primary">
						Kaydet
					</button>{" "}
					<button
						type="button"
						className="btn btn-secondary"
						onClick={() => onClose()}
					>
						Vazgeç
					</button>
				</fieldset>
			</form>
			<WriteStatus write={write} />
		</section>
	);
}
