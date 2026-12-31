/**
 * The V3 month close: four figures side by side. They answer different
 * questions, so the card never adds them, and closing moves no money.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useId, useState } from "react";
import {
	type CloseFigure,
	closeMonthV3,
	fetchMonthClose,
	fetchMonthCloses,
	type MonthCloseFigures,
	type MonthCloseView,
} from "../../api/month-close-v3-api";
import { useExclusiveWrite } from "../../lib/use-exclusive-write";
import { WriteStatus } from "../common/WriteStatus";
import { date, moment, money, REASON } from "./report-text";

const WHY: Record<string, string> = {
	...REASON,
	FORECAST: "Gelir tarihi ve yaşam gideri tahmindir.",
	NO_MONEY_ACCOUNT: "Kayıtlı bir para hesabı yok.",
	NO_LIQUIDITY_ACCOUNT: "Midas hesabı bağlı değil.",
	NO_LIVING_TARGET: "Aylık temel yaşam gideri girilmemiş.",
	NO_RELIABLE_INCOME_DATE:
		"Önümüzde tarihi belli bir gelir yok; paranın ne kadar süre yeteceği bilinmiyor.",
	UNMARKED_ACCOUNTS_HAVE_MONEY:
		"Kullanılabilir para olarak işaretlenmemiş hesaplarda para var; sayılmadı.",
	STATEMENTS_ENTERED_BY_HAND: "Ekstre tutarları elle girildi.",
	STATEMENT_EXCEEDS_RECORDED_DEBT: "Bir ekstre, kayıtlı kart borcundan yüksek.",
	RESERVE_MAY_BE_COUNTED_TWICE:
		"Onaylı bir rezerv hangi havuzda durduğunu söylemiyor; aynı para iki kez düşülmüş olabilir.",
	TRANSITION_WITHOUT_RESERVE:
		"Bir geçiş dönemindesin ama onaylı rezerv yazılmamış.",
	RECORDS_CHANGED_SINCE_CLOSE:
		"Kapanıştan sonra kayıt eklendi veya değişti; onayın bu kaydı kapsamıyor.",
	RECORDS_BEFORE_OPENING:
		"Sayılan bir hesapta açılış bakiyesinden önceye ait kayıt var; bakiye bu kaydı zaten içeriyor olabilir.",
	INCOME_ENDS_SOON: "Bir gelir kaynağın yakında bitiyor.",
};

const STATE = {
	EXACT: "Senin onayına dayanarak kesin",
	QUALIFIED: "Kayıtlara göre",
	UNAVAILABLE: "Hesaplanamıyor",
	NOT_APPLICABLE: "Bu ay için geçerli değil",
} as const;

function Figure({
	name,
	question,
	figure,
	children,
}: {
	name: string;
	question: string;
	figure: CloseFigure;
	children?: ReactNode;
}) {
	const id = useId();
	return (
		// biome-ignore lint/a11y/useSemanticElements: a figure, not a form group
		<div role="group" aria-labelledby={id} className="mb-4">
			<h3 id={id}>{name}</h3>
			<p>{question}</p>
			<p>
				{figure.value !== null && <strong>{money(figure.value)}</strong>}{" "}
				{STATE[figure.state]}
			</p>
			{children}
			{figure.reasons.length > 0 && (
				<ul>
					{figure.reasons.map((reason) => (
						<li key={reason}>{WHY[reason] ?? reason}</li>
					))}
				</ul>
			)}
		</div>
	);
}

function Figures({ figures }: { figures: MonthCloseFigures }) {
	const { unusedBudget, independentBalance, cashFlowBalance } = figures;
	const surplus = figures.allocableSurplus;
	return (
		<>
			<Figure
				name="Kullanılmayan bütçe"
				question="Plandaki sınırlardan ne kaldı? Bu bir para değildir."
				figure={unusedBudget}
			>
				{unusedBudget.parts && (
					<p>
						Sınır {money(unusedBudget.parts.ceiling)}, benim harcamam{" "}
						{money(unusedBudget.parts.own)}, ailenin benim için ödediği{" "}
						{money(unusedBudget.parts.family)}
					</p>
				)}
			</Figure>
			<Figure
				name="Bağımsız denge"
				question="Kendi gelirim, aile desteği olmadan bu ayın tüketimini karşıladı mı?"
				figure={independentBalance}
			>
				{independentBalance.parts && (
					<p>
						Kendi gelirim {money(independentBalance.parts.income)}, benim
						harcamam {money(independentBalance.parts.own)}, ailenin benim için
						ödediği {money(independentBalance.parts.family)}
					</p>
				)}
			</Figure>
			<Figure
				name="Gerçek nakit akışı"
				question="Hesaplarıma gerçekten giren ve çıkan para ne kadar?"
				figure={cashFlowBalance}
			>
				{cashFlowBalance.parts && (
					<p>
						Giren {money(cashFlowBalance.parts.in)}, çıkan{" "}
						{money(cashFlowBalance.parts.out)}. Aileye ait giriş{" "}
						{money(cashFlowBalance.parts.familyIn)}, aileye ait çıkış{" "}
						{money(cashFlowBalance.parts.familyOut)}.
					</p>
				)}
			</Figure>
			<Figure
				name="Ayrılabilir para"
				question={`${date(surplus.measuredOn)} günü ne kadarı kenara ayrılabilirdi? Bu ayın bir rakamı değildir.`}
				figure={surplus}
			>
				{surplus.parts && (
					<>
						<p>
							Sayılan para {money(surplus.parts.liquidity)}. Düşülenler: acil
							fon {money(surplus.parts.emergency)}, diğer ayrılanlar{" "}
							{money(surplus.parts.otherEarmarks)}, kart borcu{" "}
							{money(surplus.parts.cardDebt)}, kişilere borç{" "}
							{money(surplus.parts.payables)},{" "}
							{surplus.nextIncomeOn && date(surplus.nextIncomeOn)} tarihindeki
							gelire kadar yaşam gideri {money(surplus.parts.livingCosts)},
							onaylı rezerv {money(surplus.parts.reserves)}, aileye ait para{" "}
							{money(surplus.parts.familyMoneyHeld)}.
						</p>
						{surplus.parts.balance.startsWith("-") && (
							<p>Eksik: {money(surplus.parts.balance.slice(1))}</p>
						)}
						<p>
							Bu paranın ne kadarını senin kazandığın, ne kadarının destek
							olduğu kayıtlardan bilinemez.
						</p>
						{surplus.projections.map((p) => (
							<p key={p.days}>
								{p.days} günlük tahminde en düşük bakiye: {money(p.minimum)}
							</p>
						))}
					</>
				)}
			</Figure>
		</>
	);
}

function CloseForm({
	view,
	fresh,
	write,
	done,
}: {
	view: MonthCloseView;
	/** The figures on screen are the ones that will be sealed. */
	fresh: boolean;
	write: ReturnType<typeof useExclusiveWrite>;
	done: () => void;
}) {
	const [records, setRecords] = useState(false);
	const [family, setFamily] = useState(false);
	const box = (
		label: string,
		checked: boolean,
		onChange: (checked: boolean) => void,
	) => (
		<label className="form-label">
			<input
				type="checkbox"
				checked={checked}
				onChange={(e) => onChange(e.target.checked)}
			/>{" "}
			{label}
		</label>
	);
	return (
		<>
			{view.closable ? (
				<form
					onSubmit={(event) => {
						event.preventDefault();
						const body = {
							month: view.month,
							expectedRevisionNo: view.revisionNo,
							recordsConfirmed: records,
							familyRecordsConfirmed: family,
						};
						const key = crypto.randomUUID();
						void write.run({
							send: () => closeMonthV3(body, key),
							done,
						});
					}}
				>
					<fieldset
						disabled={write.locked || !fresh}
						style={{ border: 0, padding: 0 }}
					>
						{box(
							"Bu aya ait kendi kayıtlarımın tamamını girdim.",
							records,
							setRecords,
						)}
						{box(
							"Ailemin benim için ödediği harcamaların tamamını girdim.",
							family,
							setFamily,
						)}
						<p>
							İşaretlemeden de kapatabilirsin; rakamlar o zaman "kayıtlara göre"
							kalır. Kapanış hiçbir parayı taşımaz.
						</p>
						<button type="submit" className="btn btn-primary">
							{view.revisionNo ? "Yeniden kapat" : "Ayı kapat"}
						</button>
					</fieldset>
				</form>
			) : (
				<p>Bu ay bitince kapatılabilir.</p>
			)}
			<WriteStatus write={write} />
		</>
	);
}

export function MonthCloseV3Card() {
	const client = useQueryClient();
	const [chosen, setChosen] = useState<string>();
	// A new form has no ticks: they were for the figures that were on screen.
	const [form, setForm] = useState(0);
	const newForm = () => setForm((n) => n + 1);
	const queryKey = ["month-close-v3"];
	// Here, not in the form: an unknown write must outlive it.
	const write = useExclusiveWrite({
		refresh: () => client.invalidateQueries({ queryKey }),
		reread: () => query.refetch(),
		reset: newForm,
	});
	const query = useQuery({
		queryKey: ["month-close-v3", chosen ?? "last"],
		queryFn: () => fetchMonthClose(chosen),
		// Closing seals what the server has now, so the preview must be fresh.
		staleTime: 0,
	});
	const closed = useQuery({
		queryKey: ["month-close-v3", "list"],
		queryFn: fetchMonthCloses,
	});
	const view = query.data;
	return (
		<section className="card mb-4" aria-label="Ay kapanışı">
			<h2>Ay kapanışı</h2>
			<p>
				Dört ayrı soru, dört ayrı rakam. Birbirine eklenmezler ve kapanış hiçbir
				parayı taşımaz.
			</p>
			<label className="form-label">
				Kapanacak ay
				<input
					type="month"
					className="form-input"
					disabled={write.locked}
					value={chosen ?? view?.month ?? ""}
					onChange={(e) => setChosen(e.target.value || undefined)}
				/>
			</label>
			{query.isPending && <p>Okunuyor…</p>}
			{query.isError && <p role="alert">Kapanış okunamadı.</p>}
			{view && (
				<>
					{view.changedSinceClose && (
						<p role="status">
							Kapanıştan sonra kayıtlar değişti. Aşağıdaki güncel rakamlar
							kapanıştakinden farklı; istersen yeniden kapat.
						</p>
					)}
					<Figures figures={view.live} />
					<CloseForm
						key={`${view.month}-${form}`}
						view={view}
						fresh={!query.isFetching}
						write={write}
						done={newForm}
					/>
					{view.versions.map((version) => (
						<details key={version.revisionNo}>
							<summary>
								Kapanış {version.revisionNo} ({moment(version.closedAt)})
							</summary>
							{version.figures ? (
								<Figures figures={version.figures} />
							) : (
								<p role="alert">
									Bu kapanış bozulmuş; rakamları gösterilmiyor.
								</p>
							)}
						</details>
					))}
				</>
			)}
			{closed.data && closed.data.closes.length > 0 && (
				<p>
					Kapatılan aylar:{" "}
					{closed.data.closes
						.map((row) => row.month.split("-").reverse().join("."))
						.join(", ")}
				</p>
			)}
		</section>
	);
}
