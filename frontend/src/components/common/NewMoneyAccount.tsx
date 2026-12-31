import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { ApiError } from "../../api/errors";
import { createProductLedgerAccount } from "../../api/income-api";
import { codeFromName } from "../../lib/code-from-name";

/**
 * Adds a bank or cash account beside the field that needs one. It stands inside
 * other forms and dialogs, so it is neither. The same name replays, so a
 * request without an answer is simply sent again.
 */
export function NewMoneyAccount({
	onCreated,
}: {
	onCreated: (accountId: string) => void;
}) {
	const client = useQueryClient();
	const id = useId();
	const [open, setOpen] = useState(false);
	const [name, setName] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");

	async function create() {
		const text = name.trim();
		if (!text) {
			setError("Hesabın adını yazın.");
			return;
		}
		setBusy(true);
		setError("");
		try {
			const { accountId } = await createProductLedgerAccount({
				code: `ASSET_${codeFromName(text, 50)}`,
				name: text,
				accountType: "ASSET",
			});
			await client.invalidateQueries({ queryKey: ["ledger-accounts"] });
			onCreated(accountId);
			setOpen(false);
			setName("");
		} catch (e) {
			setError(
				e instanceof ApiError && e.status >= 400 && e.status < 500
					? e.userMessage
					: "Sonuç alınamadı. Aynı adla tekrar deneyin; hesap iki kez oluşmaz.",
			);
		} finally {
			setBusy(false);
		}
	}

	if (!open) {
		return (
			<button
				type="button"
				className="btn btn-sm btn-secondary"
				style={{ marginTop: "var(--space-2)" }}
				onClick={() => setOpen(true)}
			>
				Yeni hesap ekle
			</button>
		);
	}
	return (
		<div style={{ marginTop: "var(--space-2)" }}>
			<label className="form-label" htmlFor={id}>
				Yeni hesabın adı
			</label>
			<input
				id={id}
				className="form-input"
				maxLength={100}
				value={name}
				disabled={busy}
				onChange={(e) => setName(e.target.value)}
				onKeyDown={(e) => {
					if (e.key !== "Enter") return;
					e.preventDefault();
					void create();
				}}
			/>
			{error && (
				<div className="error-alert" role="alert">
					{error}
				</div>
			)}
			<button
				type="button"
				className="btn btn-sm btn-primary"
				disabled={busy}
				onClick={() => void create()}
			>
				Ekle
			</button>{" "}
			<button
				type="button"
				className="btn btn-sm btn-secondary"
				disabled={busy}
				onClick={() => setOpen(false)}
			>
				Vazgeç
			</button>
		</div>
	);
}
