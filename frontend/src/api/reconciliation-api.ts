/**
 * Credit-card statement reconciliation.
 * Imported only by the lazy card chunk.
 */
import { apiGet, apiPost } from "./client";

export type ReconciliationStatus =
	| "NONE"
	| "UNSEALED"
	| "VOIDED"
	| "STATEMENT_VOID"
	| "STALE"
	| "RECONCILED";

export type AdjustmentKind =
	| "FEE"
	| "INTEREST"
	| "CARRY_OVER"
	| "FX_ADJUSTMENT"
	| "REFUND"
	| "OTHER";

export interface ReconciliationComponent {
	componentType: "PURCHASE" | "ADJUSTMENT";
	amount: string;
	ownership: "PERSONAL" | "EXTERNAL_PERSON";
	personId?: string;
	purchaseEventId?: string;
	purchaseSplitRevisionId?: string;
	adjustmentKind?: AdjustmentKind;
}

export interface ReconciliationView {
	statementId: string;
	status: ReconciliationStatus;
	revisionNo: number | null;
	/** Internal English text. Never shown to the user. */
	staleReason: string | null;
	components: ReconciliationComponent[];
	personalAmount: string;
	externalAmountsByPerson: Record<string, string>;
}

export interface DraftPurchase {
	eventId: string;
	purchaseDate: string;
	amount: string;
	merchant: string | null;
	/** What other statements have left free. The server checks again on save. */
	remainingAmount: string;
	split: {
		splitRevisionId: string;
		userShareAmount: string;
		userRemainingAmount: string;
		participants: {
			personId: string;
			displayName: string;
			shareAmount: string;
			remainingAmount: string;
		}[];
	} | null;
	usedInStatements: string[];
}

export interface ReconciliationDraft {
	statementRevisionId: string;
	statementAmount: string;
	purchases: DraftPurchase[];
	/** Pass back to read older purchases; null when there are none. */
	nextCursor: string | null;
}

export interface SaveReconciliationBody {
	statementRevisionId: string;
	components: ReconciliationComponent[];
	/** Present only when replacing an existing record. */
	expectedRevisionNo?: number;
}

const base = (cardId: string, statementId: string) =>
	`/credit-cards/${encodeURIComponent(cardId)}/statements/${encodeURIComponent(statementId)}`;

export async function fetchReconciliation(
	cardId: string,
	statementId: string,
): Promise<ReconciliationView> {
	const res = await apiGet<{ reconciliation: ReconciliationView }>(
		`${base(cardId, statementId)}/reconciliation`,
	);
	return res.reconciliation;
}

export async function fetchReconciliationDraft(
	cardId: string,
	statementId: string,
	after: string | null,
): Promise<ReconciliationDraft> {
	const query = after ? `?after=${encodeURIComponent(after)}` : "";
	const res = await apiGet<{ draft: ReconciliationDraft }>(
		`${base(cardId, statementId)}/reconciliation/draft${query}`,
	);
	return res.draft;
}

export async function saveReconciliation(
	cardId: string,
	statementId: string,
	body: SaveReconciliationBody,
	idempotencyKey: string,
): Promise<void> {
	await apiPost(`${base(cardId, statementId)}/reconcile`, body, {
		headers: { "Idempotency-Key": idempotencyKey },
	});
}
