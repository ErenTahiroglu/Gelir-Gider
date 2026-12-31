import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useRef, useState } from "react";
import {
	type AlertSettingsView,
	type AlertWindows,
	fetchAlertSettings,
	saveAlertSettings,
} from "../../api/alert-settings-api";

const WINDOWS: Array<[keyof AlertWindows, string, number]> = [
	["statementDueDays", "Ekstre son ödeme uyarısı (gün önce)", 30],
	["incomeEndingDays", "Biten gelir uyarısı (gün önce)", 365],
	["deficitDays", "Nakit açığı için bakılan süre (gün)", 90],
	["supportRiskDays", "Aile desteği sınırı için bakılan süre (gün)", 31],
];

const QUERY_KEY = ["notifications", "alert-settings"];

function SettingsForm({ saved }: { saved: AlertSettingsView }) {
	const client = useQueryClient();
	const seed = () => ({
		revisionNo: saved.revisionNo,
		days: {
			statementDueDays: saved.statementDueDays,
			incomeEndingDays: saved.incomeEndingDays,
			deficitDays: saved.deficitDays,
			supportRiskDays: saved.supportRiskDays,
		} as AlertWindows,
		marked: saved.liquidAccountIds,
	});
	const [form, setForm] = useState(seed);
	// A newer revision replaces what is typed: nothing older may be sent with
	// its number. The result messages stay.
	if (form.revisionNo !== saved.revisionNo) setForm(seed());
	const { days, marked } = form;
	const edit = (next: Partial<typeof form>) => {
		save.reset();
		setForm({ ...form, ...next });
	};
	const setDays = (next: AlertWindows) => edit({ days: next });
	const setMarked = (next: string[]) => edit({ marked: next });
	// One key for one set of values, so a retry cannot write twice.
	const attempt = useRef({ body: "", key: "" });
	const save = useMutation({
		mutationFn: async () => {
			const body = {
				...days,
				liquidAccountIds: marked,
				expectedRevisionNo: saved.revisionNo,
			};
			const text = JSON.stringify(body);
			if (attempt.current.body !== text) {
				attempt.current = { body: text, key: crypto.randomUUID() };
			}
			await saveAlertSettings(body, attempt.current.key);
		},
		// A refused save may mean a newer revision: read it for the next try.
		onError: () => client.invalidateQueries({ queryKey: QUERY_KEY }),
		onSuccess: () => {
			client.invalidateQueries({ queryKey: QUERY_KEY });
			client.invalidateQueries({ queryKey: ["dashboard", "cash-flow"] });
		},
	});

	const submit = (event: FormEvent) => {
		event.preventDefault();
		save.mutate();
	};

	return (
		<form onSubmit={submit}>
			{WINDOWS.map(([name, label, max]) => (
				<label key={name} className="form-label">
					{label}
					<input
						type="number"
						className="form-input"
						min={1}
						max={max}
						required
						disabled={save.isPending}
						value={days[name]}
						onChange={(e) =>
							setDays({ ...days, [name]: Number(e.target.value) })
						}
					/>
				</label>
			))}
			<fieldset disabled={save.isPending}>
				<legend>Kullanılabilir para sayılan hesaplar</legend>
				<p>
					Midas her zaman sayılır. Yalnız kendi paran olan ve harcayabileceğin
					hesapları işaretle.
				</p>
				{saved.accounts.length === 0 && <p>Başka hesap yok.</p>}
				{saved.accounts.map((account) => (
					<label key={account.id} className="form-label">
						<input
							type="checkbox"
							checked={marked.includes(account.id)}
							onChange={(e) =>
								setMarked(
									e.target.checked
										? [...marked, account.id]
										: marked.filter((id) => id !== account.id),
								)
							}
						/>{" "}
						{account.name}
					</label>
				))}
			</fieldset>
			<button type="submit" className="btn" disabled={save.isPending}>
				Kaydet
			</button>
			{save.isError && (
				<p role="alert">Kaydedilemedi. Güncel değerlere bakıp yeniden dene.</p>
			)}
			{save.isSuccess && <p>Kaydedildi.</p>}
		</form>
	);
}

export function AlertSettings() {
	const settings = useQuery({
		queryKey: QUERY_KEY,
		queryFn: fetchAlertSettings,
	});
	return (
		<section className="card" aria-label="Uyarı ayarları">
			<h3>Uyarı ayarları</h3>
			{settings.isError && <p role="alert">Ayarlar okunamadı.</p>}
			{settings.isPending && <p>Okunuyor…</p>}
			{settings.data && <SettingsForm saved={settings.data} />}
		</section>
	);
}
