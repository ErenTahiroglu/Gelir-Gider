import type { Behavior } from "../../api/recommendation-api";
import { CATEGORY, money } from "../month-close/report-text";
import { monthName, REASONS } from "./suggestion-text";

const STATE: Record<Behavior["months"][number]["state"], string> = {
	COMPARABLE: "karşılaştırılabilir",
	NOT_CONFIRMED: "kayıtların tamlığı onaylanmadı",
	CHANGED_SINCE_CLOSE: "kapanıştan sonra değişti",
	HAS_OPEN_QUESTIONS: "çözülmemiş kayıt var",
	MIXED_CONTEXT: "yaşam koşulların bu ay içinde değişti",
	DIFFERENT_CONTEXT: "başka yaşam koşulları",
};

function change(
	{ comparison }: Behavior["subjects"][number],
	last: Behavior["months"][number] | undefined,
) {
	if (!comparison) {
		return last ? `Bu ay: ${STATE[last.state]}.` : "";
	}
	if (comparison.state === "UNCLASSIFIED") {
		return "Kategorisi olmayan harcama var; karşılaştırılamaz.";
	}
	if (comparison.state === "NOT_ENOUGH_MONTHS") {
		return "Karşılaştırmak için yeterli ay yok.";
	}
	const range = `Karşılaştırılabilen önceki ${comparison.months} ay: ${money(comparison.lowest)} – ${money(comparison.highest)}, ortancası ${money(comparison.median)}.`;
	return {
		ROSE: `Alıştığından yüksek. ${range}`,
		FELL: `Alıştığından düşük. ${range}`,
		USUAL: `Alıştığın aralıkta. ${range}`,
	}[comparison.state];
}

/** What the records say about spending; facts, not advice. */
export function BehaviorCard({ behavior }: { behavior: Behavior }) {
	return (
		<section className="card mb-4" aria-label="Harcama davranışım">
			<h2>Harcama davranışım</h2>
			<p>
				Yalnız kapattığın ve kayıtlarının tam olduğunu onayladığın aylar
				karşılaştırılır. Gereken {behavior.needed} aydan {behavior.comparable}{" "}
				tanesi hazır.
			</p>
			<h3>{monthName(behavior.target)} ayı</h3>
			<ul>
				{behavior.subjects.map((subject) => (
					<li key={subject.subject}>
						<strong>
							{subject.name ?? CATEGORY[subject.subject] ?? "Toplam"}
						</strong>
						: {money(subject.value)}, {subject.count} kayıt.{" "}
						{change(subject, behavior.months.at(-1))}
					</li>
				))}
			</ul>
			{behavior.often.length > 0 && (
				<>
					<h3>Sık alışveriş yaptığın yerler</h3>
					<ul>
						{behavior.often.map(({ label, count, total }) => (
							<li key={label}>
								{label}: {count} kez, toplam {money(total)}
							</li>
						))}
					</ul>
				</>
			)}
			{behavior.recurring.length > 0 && (
				<>
					<h3>Her ay tekrarlayan ödemeler</h3>
					<ul>
						{behavior.recurring.map(({ label, amount, before }) => (
							<li key={label}>
								{label}: {money(amount)} (önceki ay {money(before)})
							</li>
						))}
					</ul>
				</>
			)}
			<details>
				<summary>Bakılan aylar</summary>
				<ul>
					{behavior.months.map((month) => (
						<li key={month.month}>
							{monthName(month.month)}: harcama {money(month.total)}
							{month.income !== null &&
								`, kendi gelirim ${money(month.income)}`}
							{month.supportUsed !== null &&
								`, kullanılan destek ${money(month.supportUsed)}`}
							; {STATE[month.state]}
						</li>
					))}
				</ul>
			</details>
			<ul>
				{behavior.reasons.map((reason) => (
					<li key={reason}>{REASONS[reason] ?? reason}</li>
				))}
			</ul>
		</section>
	);
}
