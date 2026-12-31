import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useRef, useState } from "react";
import {
	fetchMonthPlan,
	type MonthPlanView,
	removeMonthPlan,
	saveMonthPlan,
} from "../../api/month-plan-api";

const QUERY_KEY = ["month-plan"];

const shown = (amount: string) => amount.replace(".", ",");

/**
 * "1.000,50", "1000,50" and "1000.50" mean the same, and "10.000" is ten
 * thousand (money has at most two decimals). The server checks the rest.
 */
const sent = (text: string) => {
	const value = text.trim();
	if (value.includes(",")) {
		return value.replaceAll(".", "").replace(",", ".");
	}
	return /^\d{1,3}(\.\d{3})+$/.test(value) ? value.replaceAll(".", "") : value;
};

function PlanForm({ view }: { view: MonthPlanView }) {
	const client = useQueryClient();
	const seed = () => ({
		revisionNo: view.revisionNo,
		mandatory: view.plan ? shown(view.plan.mandatoryCeiling) : "",
		discretionary: view.plan ? shown(view.plan.discretionaryCeiling) : "",
	});
	const [form, setForm] = useState(seed);
	// A newer revision replaces what is typed: nothing older may be sent with
	// its number. The result messages stay.
	if (form.revisionNo !== view.revisionNo) setForm(seed());
	const { mandatory, discretionary } = form;
	// One key for one request, so a retry cannot write twice.
	const attempt = useRef({ body: "", key: "" });
	const keyFor = (body: unknown) => {
		const text = JSON.stringify(body);
		if (attempt.current.body !== text) {
			attempt.current = { body: text, key: crypto.randomUUID() };
		}
		return attempt.current.key;
	};
	// A refused write may mean a newer revision: read it for the next try.
	const refresh = () => client.invalidateQueries({ queryKey: QUERY_KEY });
	const target = { month: view.month, expectedRevisionNo: view.revisionNo };
	const save = useMutation({
		mutationFn: async () => {
			const body = {
				...target,
				mandatoryCeiling: sent(mandatory),
				discretionaryCeiling: sent(discretionary),
			};
			await saveMonthPlan(body, keyFor(body));
		},
		onSettled: refresh,
	});
	const remove = useMutation({
		mutationFn: async () => {
			await removeMonthPlan(target, keyFor(target));
		},
		onSettled: refresh,
	});
	const busy = save.isPending || remove.isPending;

	const submit = (event: FormEvent) => {
		event.preventDefault();
		remove.reset();
		save.mutate();
	};

	const field = (label: string, name: "mandatory" | "discretionary") => (
		<label className="form-label">
			{label}
			<input
				type="text"
				inputMode="decimal"
				className="form-input"
				required
				disabled={!view.editable || busy}
				value={form[name]}
				onChange={(e) => {
					save.reset();
					remove.reset();
					setForm({ ...form, [name]: e.target.value });
				}}
			/>
		</label>
	);

	return (
		<form onSubmit={submit}>
			{field("Zorunlu harcama sınırı (TL)", "mandatory")}
			{field("İsteğe bağlı harcama sınırı (TL)", "discretionary")}
			{!view.editable && <p>Bu ayın planı değiştirilemez.</p>}
			{view.editable && (
				<button type="submit" className="btn btn-secondary" disabled={busy}>
					Kaydet
				</button>
			)}
			{view.editable && view.plan && (
				<button
					type="button"
					className="btn"
					disabled={busy}
					onClick={() => {
						save.reset();
						remove.mutate();
					}}
				>
					Planı kaldır
				</button>
			)}
			{save.isError && (
				<p role="alert">Kaydedilemedi. Güncel değerlere bakıp yeniden dene.</p>
			)}
			{remove.isError && <p role="alert">Kaldırılamadı. Yeniden dene.</p>}
			{save.isSuccess && <p>Kaydedildi.</p>}
			{remove.isSuccess && <p>Plan kaldırıldı.</p>}
		</form>
	);
}

export function MonthPlanCard() {
	const [chosen, setChosen] = useState<string>();
	const plan = useQuery({
		queryKey: [...QUERY_KEY, chosen ?? "current"],
		queryFn: () => fetchMonthPlan(chosen),
	});
	return (
		<section className="card mb-4" aria-label="Ay planı">
			<h2>Ay planı</h2>
			<p>
				Bir ay için harcama sınırlarını sen yazarsın. Sınır para değildir ve
				hiçbir parayı taşımaz.
			</p>
			<label className="form-label">
				Ay
				<input
					type="month"
					className="form-input"
					value={chosen ?? plan.data?.month ?? ""}
					onChange={(e) => setChosen(e.target.value || undefined)}
				/>
			</label>
			{plan.isError && <p role="alert">Plan okunamadı.</p>}
			{plan.isPending && <p>Okunuyor…</p>}
			{plan.data && <PlanForm key={plan.data.month} view={plan.data} />}
		</section>
	);
}
