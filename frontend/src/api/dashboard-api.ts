/**
 * Dashboard API Client Functions & Runtime Contract Guards
 *
 * Calls authoritative same-origin endpoints using apiGet.
 */

import { apiGet } from "./client";
import type {
	CreditCardStatementsListResponse,
	CreditCardsListResponse,
	QuickEntryTemplatesResponse,
	SpendingSummaryResponse,
} from "./dashboard-types";

export async function fetchSpendingSummary(
	periodMonth: string,
): Promise<SpendingSummaryResponse> {
	return apiGet<SpendingSummaryResponse>(
		`/spending/summary?periodMonth=${encodeURIComponent(periodMonth)}`,
	);
}

export async function fetchActiveCreditCards(
	limit = 100,
): Promise<CreditCardsListResponse> {
	return apiGet<CreditCardsListResponse>(
		`/credit-cards?status=ACTIVE&limit=${limit}`,
	);
}

export async function fetchOpenCreditCardStatements(
	cardId: string,
	limit = 100,
): Promise<CreditCardStatementsListResponse> {
	return apiGet<CreditCardStatementsListResponse>(
		`/credit-cards/${encodeURIComponent(cardId)}/statements?status=OPEN&limit=${limit}`,
	);
}

import * as quickEntryApi from "./quick-entry-api";

export async function fetchQuickEntryTemplates(): Promise<QuickEntryTemplatesResponse> {
	return quickEntryApi.fetchQuickEntryTemplates();
}
