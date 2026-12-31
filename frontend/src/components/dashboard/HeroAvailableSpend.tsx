/** The first figure: money that is left after the claims of the next days. */
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { fetchCashFlow } from "../../api/cash-flow-api";
import { formatMoneyToTry } from "../../lib/money";

import { MISSING, REASONS } from "../suggestions/suggestion-text";

export function HeroAvailableSpend() {
	const flow = useQuery({
		queryKey: ["dashboard", "cash-flow"],
		queryFn: fetchCashFlow,
	});
	const nearest = flow.data?.horizons[0];
	const figure = nearest?.spendable;
	return (
		<section
			className="dashboard-hero hero-card"
			data-testid="hero-available-spend"
			aria-label="Borçlar sonrası nakit"
			aria-busy={flow.isPending}
		>
			<div className="hero-header">
				<span className="hero-eyebrow">BORÇLAR SONRASI NAKİT</span>
				{figure?.state === "QUALIFIED" && <span>Yaklaşık</span>}
			</div>
			<div className="hero-body">
				{flow.isPending && <span className="hero-amount">—</span>}
				{flow.isError && <p role="alert">Rakamlar okunamadı.</p>}
				{figure &&
					(figure.value === null ? (
						<p>Bu tutar için kayıtlar eksik.</p>
					) : (
						<span className="hero-amount tabular-nums">
							{formatMoneyToTry(figure.value)}
						</span>
					))}
			</div>
			{nearest && (
				<div className="hero-footer">
					<span className="hero-note">
						Midas hesabındaki paradan bütün açık ekstreler ve kart borcu,
						ayrılmış paralar ve kişilere {nearest.days} gün içinde ödenecek
						borçlar çıkarıldı. Beklenen gelir ve günlük yaşam gideri dahil
						değildir.
					</span>
					<ul>
						{figure?.reasons.map((reason) => (
							<li key={reason}>
								{REASONS[reason] ?? reason}{" "}
								{MISSING[reason] && (
									<Link to={MISSING[reason].to}>{MISSING[reason].text}</Link>
								)}
							</li>
						))}
					</ul>
				</div>
			)}
		</section>
	);
}
