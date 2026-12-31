import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import {
	type CashFlow,
	type Figure,
	fetchCashFlow,
	type ShortWindow,
	type SupportCeiling,
} from "../../api/cash-flow-api";
import { formatMoneyToTry } from "../../lib/money";

const REASONS: Record<string, string> = {
	ONLY_MIDAS_COUNTED: "Yalnız Midas hesabı sayılır.",
	FAMILY_MONEY_HELD: "Aileye ait, sizde duran para düşüldü.",
	STATEMENTS_ENTERED_BY_HAND: "Ekstre tutarları elle girilmiştir.",
	STATEMENT_EXCEEDS_RECORDED_DEBT:
		"Bir ekstre, kayıtlı kart borcundan büyüktür.",
	DEBT_WITHOUT_DUE_DATE: "Vadesi olmayan borç tümüyle düşülür.",
	NO_LIQUIDITY_ACCOUNT: "Midas hesabı kurulmamış.",
	NO_LIVING_TARGET: "Temel yaşam hedefi girilmemiş.",
	FORECAST: "Gelecek rakamları tahmindir.",
	EXPECTED_INCOME_WITHOUT_DATE: "Tarihi olmayan beklenen gelir sayılmaz.",
	INCOME_OVERDUE: "Geciken beklenen gelir sayılmaz.",
	NO_RECURRING_INCOME_AMOUNT: "Düzenli gelir tutarı girilmemiş.",
	SOURCE_WITHOUT_AMOUNT: "Bir gelir kaynağının tutarı yok.",
	RECORDS_MAY_BE_INCOMPLETE: "Ay rakamları yalnız girilen kayıtlardandır.",
	UNCLASSIFIED_SPENDING: "Sınıflandırılmamış harcama var.",
	SPLIT_UNRESOLVED: "Bir ortak harcamanın payı okunamadı; tamamı sayıldı.",
	SUPPORT_ROLE_MISSING: "Türü seçilmemiş aile desteği var.",
	INSTALLMENTS_MISSING: "Taksit satırı eksik harcama var.",
	ROWS_EXCEED_CARD_DEBT:
		"Taksit satırları kartın ekstresiz borcundan büyük; borç kadarı sayıldı.",
	ACCOUNTS_AS_RECORDED: "Hesap bakiyeleri kayıtlara göredir.",
	CARD_DEBT_DATE_ESTIMATED:
		"Ekstresi girilmemiş kart borcu, kartın sonraki ödeme gününde sayıldı (tahmin).",
	UNMARKED_ACCOUNTS_HAVE_MONEY:
		"Parası olan ama işaretlenmemiş hesap var; sayılmadı.",
	OPENING_BALANCE_WITHOUT_ROWS:
		"Açılış borcundaki taksitler satır olarak bilinmiyor.",
};

const day = (iso: string) => iso.split("-").reverse().join(".");
const percent = (bp: number) =>
	`%${(bp / 100).toLocaleString("tr-TR", { maximumFractionDigits: 1 })}`;

function Value<T>({
	figure,
	format,
}: {
	figure: Figure<T>;
	format: (value: T) => string;
}) {
	if (figure.state === "NOT_APPLICABLE") return <span>uygulanamaz</span>;
	if (figure.value === null) return <span>veri yok</span>;
	return (
		<span>
			{format(figure.value)}
			{figure.state === "QUALIFIED" && <small> (yaklaşık)</small>}
		</span>
	);
}

function ShortFigures({ short }: { short: ShortWindow }) {
	const title = `Önümüzdeki ${short.days} gün`;
	return (
		<section aria-label={title}>
			<h4>{title}</h4>
			<p>
				{short.shortfallOn
					? `Kayıtlara göre paranın yetmediği ilk gün: ${day(short.shortfallOn)}.`
					: "Kayıtlara göre para her gün yetiyor."}
			</p>
			<dl>
				<dt>En düşük bakiye</dt>
				<dd>{formatMoneyToTry(short.minimum)}</dd>
				<dt>Süre sonunda</dt>
				<dd>{formatMoneyToTry(short.end)}</dd>
				<dt>Beklenen gelir gelmezse en düşük</dt>
				<dd>{formatMoneyToTry(short.minimumWithoutExpected)}</dd>
			</dl>
			<ul>
				{short.reasons.map((reason) => (
					<li key={reason}>
						<small>{REASONS[reason] ?? reason}</small>
					</li>
				))}
			</ul>
		</section>
	);
}

const USED = {
	NOT_APPLICABLE: "sınır girilmemiş",
	BELOW: "sınırın altında",
	REACHED: "sınıra ulaşıldı",
	EXCEEDED: "aşıldı",
};
const NEED = {
	NO_NEED: "destek gerekmiyor",
	WITHIN: "sınır yeter",
	EXCEEDS: "sınır aşılır",
	NOT_APPLICABLE: "sınır girilmemiş",
};
const monthName = (month: string) => month.split("-").reverse().join(".");

function SupportFigures({ support }: { support: SupportCeiling }) {
	const reasons = new Set([
		...support.months.flatMap((m) => m.reasons),
		...support.forward.reasons,
	]);
	return (
		<section aria-label="Aile desteği sınırı">
			<h4>Aile desteği sınırı</h4>
			<ul>
				{support.months.map((m) => (
					<li key={m.month}>
						{monthName(m.month)}: {formatMoneyToTry(m.used)}
						{m.ceiling !== null && ` / ${formatMoneyToTry(m.ceiling)}`} —{" "}
						{USED[m.state]}
					</li>
				))}
			</ul>
			<p>Önümüzdeki {support.forward.days} gün, destek beklenmeden:</p>
			<ul>
				{support.forward.months.map((m) => (
					<li key={m.month}>
						{monthName(m.month)}: gereken {formatMoneyToTry(m.need)}
						{m.remaining !== null && `, kalan ${formatMoneyToTry(m.remaining)}`}{" "}
						— {NEED[m.state]}
					</li>
				))}
				{support.forward.months.length === 0 && <li>veri yok</li>}
			</ul>
			<p>
				<small>Kullanılmayan sınır para değildir ve hesaba katılmaz.</small>
			</p>
			<ul>
				{[...reasons].map((reason) => (
					<li key={reason}>
						<small>{REASONS[reason] ?? reason}</small>
					</li>
				))}
			</ul>
		</section>
	);
}

function IncomeEnds({ ends }: { ends: CashFlow["incomeEndsSoon"] }) {
	if (ends.items.length === 0) return null;
	const title = `${ends.days} gün içinde sona eren gelirler`;
	return (
		<section aria-label={title}>
			<h4>{title}</h4>
			<ul>
				{ends.items.map((end) => (
					<li key={`${end.name}:${end.date}`}>
						{end.name}: {day(end.date)}
					</li>
				))}
			</ul>
		</section>
	);
}

function Figures({ flow }: { flow: CashFlow }) {
	const { window: month, horizons } = flow;
	const reasons = new Set(
		[
			...horizons.flatMap((h) => [
				h.spendable,
				h.forecastInflow,
				h.forecastOutflow,
				h.installmentsDue,
				h.incomeEnding,
			]),
			month.necessaryOutflow,
			month.coverageBp,
			month.familySupport,
		].flatMap((f) => f.reasons),
	);
	return (
		<>
			{flow.shortWindow && <ShortFigures short={flow.shortWindow} />}
			<SupportFigures support={flow.support} />
			<IncomeEnds ends={flow.incomeEndsSoon} />
			<table>
				<thead>
					<tr>
						<th scope="col">Süre</th>
						<th scope="col">Borçlar sonrası nakit</th>
						<th scope="col">Beklenen gelir (tahmin)</th>
						<th scope="col">Temel yaşam (tahmin)</th>
						<th scope="col">Ekstresiz taksit</th>
					</tr>
				</thead>
				<tbody>
					{horizons.map((h) => (
						<tr key={h.days}>
							<th scope="row">{h.days} gün</th>
							<td>
								<Value figure={h.spendable} format={formatMoneyToTry} />
							</td>
							<td>
								<Value figure={h.forecastInflow} format={formatMoneyToTry} />
							</td>
							<td>
								<Value figure={h.forecastOutflow} format={formatMoneyToTry} />
							</td>
							<td>
								<Value figure={h.installmentsDue} format={formatMoneyToTry} />
							</td>
						</tr>
					))}
				</tbody>
			</table>
			<h4>Biten gelirler</h4>
			<ul>
				{horizons.map((h) => (
					<li key={h.days}>
						{h.days} gün:{" "}
						{h.incomeEnding.confirmedShareBp === null
							? "veri yok"
							: `kesin ${percent(h.incomeEnding.confirmedShareBp)}, tahmini ${percent(h.incomeEnding.forecastShareBp ?? 0)}`}
						{h.incomeEnding.state === "QUALIFIED" && <small> (yaklaşık)</small>}
					</li>
				))}
				{horizons.at(-1)?.incomeEnding.sources.map((s) => (
					<li key={s.name}>
						{s.name}:{" "}
						{[
							s.confirmedEnd && `${day(s.confirmedEnd)} (kesin)`,
							s.forecastEnd && `${day(s.forecastEnd)} (tahmin)`,
						]
							.filter(Boolean)
							.join(", ")}
					</li>
				))}
			</ul>
			<h4>{day(month.month)} ayı</h4>
			<dl>
				<dt>Zorunlu gider</dt>
				<dd>
					<Value figure={month.necessaryOutflow} format={formatMoneyToTry} />
				</dd>
				<dt>Bağımsız gelir</dt>
				<dd>
					<Value figure={month.independentIncome} format={formatMoneyToTry} />
				</dd>
				<dt>Zorunlu gideri karşılama</dt>
				<dd>
					<Value figure={month.coverageBp} format={percent} />
				</dd>
				<dt>Açık</dt>
				<dd>
					<Value figure={month.deficit} format={formatMoneyToTry} />
				</dd>
				<dt>Aile desteği</dt>
				<dd>
					<Value figure={month.familySupport} format={formatMoneyToTry} />
				</dd>
			</dl>
			<ul>
				{[...reasons].map((reason) => (
					<li key={reason}>
						<small>{REASONS[reason] ?? reason}</small>
					</li>
				))}
			</ul>
		</>
	);
}

export function CashFlowCard() {
	const [open, setOpen] = useState(false);
	const flow = useQuery({
		queryKey: ["dashboard", "cash-flow"],
		queryFn: fetchCashFlow,
		enabled: open,
	});
	return (
		<section className="card">
			<button
				type="button"
				className="btn"
				aria-expanded={open}
				onClick={() => setOpen(!open)}
			>
				Nakit akışı ve yükümlülükler
			</button>
			{open && flow.isError && <p role="alert">Rakamlar okunamadı.</p>}
			{open && flow.isPending && <p>Okunuyor…</p>}
			{open && flow.data && <Figures flow={flow.data} />}
		</section>
	);
}
