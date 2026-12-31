import type { BudgetCategorySelection } from "../api/quick-entry-types";

export type SpendingClass = BudgetCategorySelection | "UNCLASSIFIED";

export const SPENDING_CLASS: Record<SpendingClass, string> = {
	MANDATORY_EXPENSE: "Zorunlu Temel İhtiyaç",
	DISCRETIONARY_SPEND: "Keyfi / Esnek Harcama",
	SHORT_TERM_PURCHASE: "Planlı Kısa Vadeli Alım",
	UNCLASSIFIED: "Sınıflanmamış",
};
