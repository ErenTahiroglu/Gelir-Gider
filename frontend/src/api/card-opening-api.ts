import { apiGet, apiPost } from "./client";

/** What the card already owed when the owner started to record it. */
export interface CardOpening {
	eventId: string;
	revisionNo: number;
	status: "POSTED" | "VOID";
	amount: string;
	occurredAt: string;
}
interface CardOpeningFields {
	amount: string;
	occurredAt: string;
}

const path = (cardId: string, eventId?: string) =>
	`/credit-cards/${encodeURIComponent(cardId)}/opening-balance${eventId ? `/${encodeURIComponent(eventId)}` : ""}`;
const key = (value: string) => ({ headers: { "Idempotency-Key": value } });

export const fetchCardOpening = (cardId: string) =>
	apiGet<{ openingBalance: CardOpening | null }>(path(cardId));

export const recordCardOpening = (
	cardId: string,
	body: CardOpeningFields,
	idempotencyKey: string,
) => apiPost<unknown>(path(cardId), body, key(idempotencyKey));

export const correctCardOpening = (
	cardId: string,
	eventId: string,
	body: CardOpeningFields & { expectedRevisionNo: number },
	idempotencyKey: string,
) => apiPost<unknown>(path(cardId, eventId), body, key(idempotencyKey));

/** `occurredAt` is part of the request, so a retry has to send the same one. */
export const voidCardOpening = (
	cardId: string,
	eventId: string,
	body: { expectedRevisionNo: number; occurredAt: string },
	idempotencyKey: string,
) =>
	apiPost<unknown>(`${path(cardId, eventId)}/void`, body, key(idempotencyKey));
