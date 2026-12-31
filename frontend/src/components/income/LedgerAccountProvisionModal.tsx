import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ApiError, isNetworkUncertainError } from "../../api/errors";
import { createProductLedgerAccount } from "../../api/income-api";
import type { ProductLedgerAccountItem } from "../../api/income-types";
import { codeFromName } from "../../lib/code-from-name";
import { AccessibleModal } from "../common/AccessibleModal";

interface LedgerAccountProvisionModalProps {
	isOpen: boolean;
	accountType: "INCOME" | "ASSET";
	onClose: () => void;
	onAccountCreated: (account: ProductLedgerAccountItem) => void;
}

export function LedgerAccountProvisionModal({
	isOpen,
	accountType,
	onClose,
	onAccountCreated,
}: LedgerAccountProvisionModalProps) {
	const queryClient = useQueryClient();
	const [name, setName] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [uncertainWarning, setUncertainWarning] = useState<string | null>(null);

	const title =
		accountType === "INCOME"
			? "Yeni Gelir Hesabı Oluştur"
			: "Yeni Kasa / Banka Hesabı Oluştur";

	const handleSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		setError(null);
		setUncertainWarning(null);

		const trimmedName = name.trim();
		if (!trimmedName || trimmedName.length > 100) {
			setError("Hesap adı 1-100 karakter arasında olmalıdır.");
			return;
		}

		setSubmitting(true);
		try {
			const res = await createProductLedgerAccount({
				// An income account and a money account can share a name.
				code: `${accountType}_${codeFromName(trimmedName, 50)}`,
				name: trimmedName,
				accountType,
			});

			await queryClient.invalidateQueries({ queryKey: ["ledger-accounts"] });
			onAccountCreated(res);
			onClose();
		} catch (err) {
			// A 5xx can also follow a committed write.
			if (
				isNetworkUncertainError(err) ||
				(err instanceof ApiError && err.status >= 500)
			) {
				// The account may exist: read the list behind the modal again.
				void queryClient.invalidateQueries({ queryKey: ["ledger-accounts"] });
				setUncertainWarning(
					"Ağ bağlantısı belirsiz. Hesap oluşturulmuş olabilir. Lütfen 'Hesabı Oluştur' ile aynı bilgilerle yeniden gönderebilirsiniz.",
				);
			} else if (err instanceof ApiError) {
				setError(err.userMessage);
			} else {
				setError("Hesap oluşturulurken beklenmeyen bir hata oluştu.");
			}
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<AccessibleModal
			isOpen={isOpen}
			onClose={onClose}
			title={title}
			variant="center-dialog"
		>
			<form onSubmit={handleSubmit} className="account-provision-form">
				<p className="text-secondary text-sm mb-4">
					{accountType === "INCOME"
						? "Bu hesap, tanımlayacağınız gelir kaynağının muhasebe kaydı için kullanılacaktır."
						: "Bu hesap, tahsil edilen gelirlerin aktarılacağı kasa/banka varlık hesabıdır."}
				</p>

				{error && (
					<div className="alert alert-danger mb-4" role="alert">
						{error}
					</div>
				)}

				{uncertainWarning && (
					<div
						className="alert alert-warning mb-4"
						role="alert"
						data-testid="provision-uncertain"
					>
						{uncertainWarning}
					</div>
				)}

				<div className="form-group mb-4">
					<label htmlFor="provision-name" className="form-label">
						Hesap Adı
					</label>
					<input
						id="provision-name"
						type="text"
						className="form-control"
						value={name}
						onChange={(e) => setName(e.target.value)}
						placeholder={
							accountType === "INCOME" ? "Maaş Geliri" : "Ana Vadesiz Hesap"
						}
						maxLength={100}
						// Keep the retry identical to the request that may have landed.
						disabled={submitting || uncertainWarning !== null}
						required
					/>
				</div>

				<div className="modal-actions flex justify-end gap-2">
					<button
						type="button"
						className="btn btn-secondary"
						onClick={onClose}
						disabled={submitting}
					>
						İptal
					</button>
					<button
						type="submit"
						className="btn btn-primary"
						data-testid="btn-create-account-submit"
						disabled={submitting || !name.trim()}
					>
						{submitting ? "Oluşturuluyor..." : "Hesabı Oluştur"}
					</button>
				</div>
			</form>
		</AccessibleModal>
	);
}
