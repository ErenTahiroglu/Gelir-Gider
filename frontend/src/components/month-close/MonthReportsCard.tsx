import { useQuery } from "@tanstack/react-query";
import {
	fetchMonthReports,
	type MonthReport,
	type MonthReportList,
	type MonthReportVersion,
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
		"Aile ödemesi kayıtları dönemin başını kapsamıyor; önceki günler bilinmiyor.",
	FAMILY_RECORDS_NOT_CONFIRMED:
		"Aile ödemesi kayıtlarının tam olduğu doğrulanmadı.",
	PAYMENT_REOPENED_LATER: "Bu gün yapılan bir ödeme sonradan geri alındı.",
	CONTEXT_CURRENCY_NOT_TRY:
		"Günlük hayatın başka bir para biriminde; rakamlar yalnız TL kayıtlardandır.",
	SUPPORT_ROLE_MISSING: "Bir aile desteğinin türü belirtilmemiş.",
};

const REPLACED: Record<string, string> = {
	RECORDS_CHANGED: "Kayıtlar sonradan değişti; bu yeni sürüm hazırlandı.",
	REPORT_FORMAT_CHANGED:
		"Rapor biçimi yenilendi; bu sürüm güncel kayıtlardan hazırlandı.",
	STORED_REPORT_DAMAGED:
		"Önceki sürüm bozulmuştu; bu yeni sürüm kayıtlardan hazırlandı.",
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
			{report.familyForOthers && (
				<p>
					Ailenin başkaları için ödediği: {money(report.familyForOthers.paid)}.
					Geri ödemelerden sizde duran: {money(report.familyForOthers.held)}.
					Bunlar tüketim, destek veya gelir sayılmaz.
				</p>
			)}
			{report.cardDebt && (
				<p>
					Kart borcu (
					{report.cardDebt.through
						? `${date(report.cardDebt.through)} sonunda`
						: moment(report.cardDebt.asOf ?? report.reportDay)}
					): {money(report.cardDebt.total)}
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

function Version({ version }: { version: MonthReportVersion }) {
	return (
		<>
			{version.supersedeReason && (
				<p>{REPLACED[version.supersedeReason] ?? version.supersedeReason}</p>
			)}
			{version.report ? (
				<>
					<p>
						{moment(version.knownUntil)} anına kadar girilen kayıtlar
						kullanıldı.
					</p>
					<Figures report={version.report} />
				</>
			) : (
				<p role="alert">Bu rapor bozulmuş; rakamları gösterilmiyor.</p>
			)}
		</>
	);
}

function Reports({ reports, failures }: MonthReportList) {
	return (
		<>
			{failures.map((f) => (
				<p role="alert" key={`${f.kind}-${f.reportDay}`}>
					{title(f.kind, f.reportDay)}{" "}
					{f.hasReport
						? "kayıtlarla karşılaştırılamadı. Gösterilen rakamlar eski olabilir."
						: "hazırlanamadı. Sistem yeniden deneyecek."}
				</p>
			))}
			{reports.length === 0 && failures.length === 0 && <p>Henüz rapor yok.</p>}
			{reports.map((row, index) => (
				<details key={row.id} open={index === 0}>
					<summary>{title(row.kind, row.reportDay)}</summary>
					<Version version={row} />
					{row.earlier.map((version) => (
						<details key={version.id}>
							<summary>Önceki sürüm {version.revisionNo}</summary>
							<Version version={version} />
						</details>
					))}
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
				Hazırlanan rapor değişmez. Kayıtlar sonradan değişirse yeni bir sürüm
				eklenir ve önceki sürüm saklanır.
			</p>
			{list.isError && <p role="alert">Raporlar okunamadı.</p>}
			{list.data && <Reports {...list.data} />}
		</section>
	);
}
