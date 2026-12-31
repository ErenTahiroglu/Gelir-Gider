import { lazy, Suspense } from "react";
import { useAuth } from "../../auth/auth-context";
import { CreditCardSummary } from "./CreditCardSummary";
import { QuickTemplatesStrip } from "./QuickTemplatesStrip";
import { SummaryMetrics } from "./SummaryMetrics";

const HeroAvailableSpend = lazy(() =>
	import("./HeroAvailableSpend").then((m) => ({
		default: m.HeroAvailableSpend,
	})),
);
const CashFlowCard = lazy(() =>
	import("./CashFlowCard").then((m) => ({ default: m.CashFlowCard })),
);

export function DashboardPage() {
	const { state } = useAuth();
	const isUnlocked = state.status === "UNLOCKED";

	return (
		<div className="dashboard-page" data-testid="dashboard-page">
			{/* 1. Money after the claims of the next days */}
			{isUnlocked && (
				<Suspense
					fallback={<section className="dashboard-hero hero-card" aria-busy />}
				>
					<HeroAvailableSpend />
				</Suspense>
			)}

			{/* 2. Secondary Metrics (Bu Ay Harcanan, Kartlar, Yaklaşan Ödeme) */}
			<SummaryMetrics isUnlocked={isUnlocked} />

			{isUnlocked && (
				<Suspense fallback={null}>
					<CashFlowCard />
				</Suspense>
			)}

			{/* 3. Lower Grid: Credit Card Details & Quick Templates */}
			<div className="dashboard-lower-grid">
				<CreditCardSummary isUnlocked={isUnlocked} />
				<QuickTemplatesStrip isUnlocked={isUnlocked} />
			</div>
		</div>
	);
}
