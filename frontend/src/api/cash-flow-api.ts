/** Cash flow and obligations (`/cash-flow`). Read only. */
import { apiGet } from "./client";

export type CashFlowState =
	| "EXACT"
	| "QUALIFIED"
	| "UNAVAILABLE"
	| "NOT_APPLICABLE";

export interface Figure<T = string> {
	state: CashFlowState;
	value: T | null;
	reasons: string[];
}

export interface CashFlowHorizon {
	days: number;
	spendable: Figure;
	forecastInflow: Figure;
	forecastOutflow: Figure;
	installmentsDue: Figure;
	incomeEnding: {
		state: CashFlowState;
		confirmedShareBp: number | null;
		forecastShareBp: number | null;
		sources: Array<{
			name: string;
			confirmedEnd: string | null;
			forecastEnd: string | null;
		}>;
		reasons: string[];
	};
}

export interface ShortWindow {
	days: number;
	shortfallOn: string | null;
	minimum: string;
	end: string;
	minimumWithoutExpected: string;
	incomeEndsSoon: Array<{ name: string; date: string }>;
	reasons: string[];
}

export interface CashFlow {
	today: string;
	shortWindow: ShortWindow | null;
	horizons: CashFlowHorizon[];
	window: {
		month: string;
		necessaryOutflow: Figure;
		independentIncome: Figure;
		coverageBp: Figure<number>;
		deficit: Figure;
		familySupport: Figure;
	};
}

export const fetchCashFlow = () => apiGet<CashFlow>("/cash-flow");
