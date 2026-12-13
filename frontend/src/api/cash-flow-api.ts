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
	reasons: string[];
}

export interface SupportCeiling {
	months: Array<{
		month: string;
		used: string;
		ceiling: string | null;
		state: "NOT_APPLICABLE" | "BELOW" | "REACHED" | "EXCEEDED";
		reasons: string[];
	}>;
	forward: {
		days: number;
		state: string;
		months: Array<{
			month: string;
			need: string;
			remaining: string | null;
			state: "NO_NEED" | "WITHIN" | "EXCEEDS" | "NOT_APPLICABLE";
		}>;
		reasons: string[];
	};
}

export interface CashFlow {
	today: string;
	support: SupportCeiling;
	incomeEndsSoon: {
		days: number;
		items: Array<{ name: string; date: string }>;
	};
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
