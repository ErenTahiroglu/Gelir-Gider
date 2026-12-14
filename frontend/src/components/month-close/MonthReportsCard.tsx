import { useQuery } from "@tanstack/react-query";
import {
	fetchMonthReports,
	type MonthReport,
	type MonthReportList,
} from "../../api/month-report-api";
import { formatMoneyToTry } from "../../lib/money";

const CATEGORY: Record<string, string> = {
	MANDATORY_EXPENSE: "Zorunlu",
	DISCRETIONARY_SPEND: "İsteğe bağlı",
	UNCLASSIFIED: "Sınıflanmamış",
	SHORT_TERM_PURCHASE: "Kısa vadeli hedef",
};

const REASON: Record<string, string> = {
	RECORDS_MAY_BE_INCOMPLETE: "Rakamlar yalnız girilen kayıtlardandır.",
	NO_PLAN: "Bu ay için ay planı yoktu.",
	PLAN_REMOVED: "Ay planı kaldırılmıştı.",
	PLAN_RAISED_IN_MONTH: "Sınır ay içinde yükseltildi.",
	UNCLASSIFIED_SPENDING: "Sınıflanmamış harcama var.",
	SPLIT_UNRESOLVED: "Bir paylaşım okunamadı; tutarın tamamı sana yazıldı.",
	FAMILY_RECORDS_START_LATER:
		"Aile ödemesi kayıtları bu ayın başını kapsamıyor.",
	SUPPORT_ROLE_MISSING: "Bir aile desteğinin türü belirtilmemiş.",
};

const money = (value: string | null) =>
	value === null ? "—" : formatMoneyToTry(value);
const date = (day: string) => day.split("-").reverse().join(".");
const moment = (instant: string) =>
	new Date(instant).toLocaleString("tr-TR", {
		timeZone: "Europe/Istanbul",
		dateStyle: "short",
		timeStyle: "short",
	});
const title = (kind: string, day: string) =>
	kind === "MONTH_END"
		? `Ay sonu raporu: ${date(day).slice(3)}`
		: `Ödeme raporu: ${date(day)}`;

function Figures({ report }: { report: MonthReport }) {
	const support = report.familySupport;
	return (
		<>
			<p>
				Kapsam: {date(report.window.from)} – {date(report.window.through)}
			</p>
			<table className="table">
				<thead>
					<tr>
						<th scope="col">Bütçe</th>
						<th scope="col">Benim</th>
						<th scope="col">Aile ödedi</th>
						<th scope="col">Toplam</th>
						<th scope="col">Sınır</th>
						<th scope="col">Sınıra kalan</th>
					</tr>
				</thead>
				<tbody>
					{report.categories.map((c) => (
						<tr key={c.category}>
							<th scope="row">{CATEGORY[c.category] ?? c.category}</th>
							<td>{money(c.own)}</td>
							<td>{money(c.family)}</td>
							<td>{money(c.total)}</td>
							<td>{money(c.ceiling)}</td>
							<td>{money(c.remaining)}</td>
						</tr>
					))}
				</tbody>
			</table>
			<p>Bağımsız gelir: {money(report.independentIncome)}</p>
			<p>
				Kullanılan aile desteği: {money(support.used)}
				{support.ceiling !== null && ` (üst sınır ${money(support.ceiling)})`}.
				Ailenin ödedikleri bu tutarın içindedir.
			</p>
			{report.cardDebt && (
				<p>
					Kart borcu ({moment(report.cardDebt.asOf)} itibarıyla):{" "}
					{money(report.cardDebt.total)}
				</p>
			)}
			{report.sincePrevious && (
				<p>
					Önceki rapordan beri ({date(report.sincePrevious.from)} –{" "}
					{date(report.sincePrevious.through)}): benim{" "}
					{money(report.sincePrevious.own)}, aile ödedi{" "}
					{money(report.sincePrevious.family)}
				</p>
			)}
			<ul>
				{report.reasons.map((reason) => (
					<li key={reason}>{REASON[reason] ?? reason}</li>
				))}
			</ul>
		</>
	);
}

function Reports({ reports, failures }: MonthReportList) {
	return (
		<>
			{failures.map((f) => (
				<p role="alert" key={`${f.kind}-${f.reportDay}`}>
					{title(f.kind, f.reportDay)} hazırlanamadı. Sistem yeniden deneyecek.
				</p>
			))}
			{reports.length === 0 && failures.length === 0 && <p>Henüz rapor yok.</p>}
			{reports.map((row, index) => (
				<details key={row.id} open={index === 0}>
					<summary>{title(row.kind, row.reportDay)}</summary>
					{row.report ? (
						<Figures report={row.report} />
					) : (
						<p role="alert">Bu rapor bozulmuş; rakamları gösterilmiyor.</p>
					)}
				</details>
			))}
		</>
	);
}

export function MonthReportsCard() {
	const list = useQuery({
		queryKey: ["month-reports"],
		queryFn: fetchMonthReports,
	});
	return (
		<section className="card mb-4" aria-label="Dönem raporları">
			<h2>Dönem raporları</h2>
			<p>
				Rapor, hazırlandığı andaki kayıtları gösterir. Sonradan girilen kayıt
				onu değiştirmez.
			</p>
			{list.isError && <p role="alert">Raporlar okunamadı.</p>}
			{list.data && <Reports {...list.data} />}
		</section>
	);
}
