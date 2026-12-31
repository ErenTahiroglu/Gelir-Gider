/** Dated facts about the owner's situation (`/financial-context`). */
import { apiGet, apiPost } from "./client";

export type ContextDimension =
	| "INCOME_END"
	| "SUPPORT_CEILING"
	| "TRANSITION"
	| "EDUCATION"
	| "EMPLOYMENT"
	| "HOUSING"
	| "LOCATION"
	| "CURRENCY"
	| "RESERVE";

export interface ContextFactFields {
	dimension: ContextDimension;
	incomeSourceId?: string;
	state: "PLANNED" | "ACTIVE" | "ENDED" | "UNCERTAIN";
	certainty: "CONFIRMED" | "FORECAST";
	effectiveDate: string;
	untilDate?: string;
	amount?: string;
	/** The earmarked money that already holds a reserve. */
	midasBucketId?: string;
	/** ISO 4217. */
	currencyCode?: string;
	note?: string;
}

export interface ContextFact {
	contextId: string;
	revisionNo: number;
	dimension: ContextDimension;
	incomeSourceId: string | null;
	state: ContextFactFields["state"];
	certainty: ContextFactFields["certainty"];
	effectiveDate: string;
	untilDate: string | null;
	amount: string | null;
	midasBucketId: string | null;
	currencyCode: string | null;
	note: string | null;
}

export const fetchContextFacts = () =>
	apiGet<{ facts: ContextFact[] }>("/financial-context");

const write = (path: string, body: unknown, idempotencyKey: string) =>
	apiPost(path, body, { headers: { "Idempotency-Key": idempotencyKey } });

const item = (id: string) => `/financial-context/${encodeURIComponent(id)}`;

export const createContextFact = (
	fields: ContextFactFields,
	idempotencyKey: string,
) => write("/financial-context", fields, idempotencyKey);

export const updateContextFact = (
	id: string,
	fields: ContextFactFields & { expectedRevisionNo: number },
	idempotencyKey: string,
) => write(item(id), fields, idempotencyKey);

export const voidContextFact = (
	id: string,
	expectedRevisionNo: number,
	idempotencyKey: string,
) => write(`${item(id)}/void`, { expectedRevisionNo }, idempotencyKey);
