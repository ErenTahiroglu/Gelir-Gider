/**
 * Dashboard Read Model Types & DTOs
 *
 * Adheres strictly to backend contracts in:
 *   src/http/budget-v2-routes.ts
 *   src/http/spending-category-routes.ts
 *   src/http/credit-card-routes.ts
 *   src/http/quick-entry-template-routes.ts
 */

// --- Spending Summary ---

export interface SpendingCategorySummaryItem {
	categoryId: string;
	categoryName: string;
	amount: string;
	transactionCount: number;
}

export interface SpendingSummaryResponse {
	periodMonth: string;
	totalPersonalSpending: string;
	categories: SpendingCategorySummaryItem[];
	unclassifiedAmount: string;
}

// --- Credit Cards ---

export interface CreditCardItem {
	cardId: string;
	userId: string;
	code: string;
	status: "ACTIVE" | "ARCHIVED";
	revisionNo: number;
	displayName: string;
	issuer: string;
	statementDay: number;
	dueDay: number;
	creditLimit: string | null;
	lastFour: string | null;
	note: string | null;
	createdAt: string;
	liabilityAccountId?: string;
	liveLiabilityBalance: string;
}

export interface CreditCardsListResponse {
	cards: CreditCardItem[];
	limit: number;
	hasMore: boolean;
	nextCursor: string | null;
}

// --- Credit Card Statements ---

export interface CreditCardStatementItem {
	statementId: string;
	cardId: string;
	userId: string;
	cycleYear: number;
	cycleMonth: number;
	status: "OPEN" | "PAID" | "VOID";
	revisionNo: number;
	statementAmount: string;
	statementDate: string;
	dueDate: string;
	note: string | null;
}

export interface CreditCardStatementsListResponse {
	statements: CreditCardStatementItem[];
	limit: number;
	hasMore: boolean;
	nextCursor: string | null;
}

// --- Quick Entry Templates ---
export type {
	QuickEntryTemplateItem,
	QuickEntryTemplatesResponse,
} from "./quick-entry-types";
