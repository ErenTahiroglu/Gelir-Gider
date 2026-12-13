/** Past account movements kept for analysis only (`/history`). */
import { apiGet, apiPost } from "./client";

export type HistoryDirection = "OUTFLOW" | "INFLOW" | "TRANSFER";

export interface HistoryAccount {
	accountId: string;
	name: string;
	cutoverDate: string | null;
	cutoverRevisionNo: number;
	suggestedCutoverDate: string;
}

export interface HistoryRowInput {
	date: string;
	direction: HistoryDirection;
	amount: string;
	description: string;
}

export interface HistoryBatchInput {
	accountId: string;
	coverageStart: string;
	coverageEnd: string;
	parserType: "PASTED_LINES";
	parserVersion: "1";
	currency: "TRY";
	rows: HistoryRowInput[];
	replacesBatchIds?: string[];
}

export interface HistoryBatch {
	batchId: string;
	accountId: string;
	fileName: string | null;
	coverageStart: string;
	coverageEnd: string;
	rowCount: number;
	withdrawn: boolean;
}

export interface HistoryRow extends HistoryRowInput {
	rowId: string;
	revisionNo: number;
	category: string | null;
	excluded: boolean;
	counted: boolean;
}

export interface HistoryMonth {
	accountId: string;
	accountName: string;
	month: string;
	coverage: "COVERED" | "PARTIAL" | "UNKNOWN" | "LEDGER";
	outflow: string | null;
	inflow: string | null;
	transfer: string | null;
}

const enc = encodeURIComponent;
const keyed = (idempotencyKey: string) => ({
	headers: { "Idempotency-Key": idempotencyKey },
});

export const fetchHistoryAccounts = () =>
	apiGet<{ accounts: HistoryAccount[] }>("/history/accounts");
export const fetchHistoryBatches = () =>
	apiGet<{ batches: HistoryBatch[] }>("/history/batches");
export const fetchHistoryRows = (batchId: string) =>
	apiGet<{ rows: HistoryRow[] }>(`/history/batches/${enc(batchId)}/rows`);
export const fetchHistorySummary = (from: string, to: string) =>
	apiGet<{ months: HistoryMonth[] }>(
		`/history/summary?from=${enc(from)}&to=${enc(to)}`,
	);

export const setHistoryCutover = (
	accountId: string,
	body: { cutoverDate: string; expectedRevisionNo: number },
	idempotencyKey: string,
) =>
	apiPost(
		`/history/accounts/${enc(accountId)}/cutover`,
		body,
		keyed(idempotencyKey),
	);

export const addHistoryBatch = (body: HistoryBatchInput) =>
	apiPost("/history/batches", body);

export const withdrawHistoryBatch = (batchId: string) =>
	apiPost(`/history/batches/${enc(batchId)}/withdraw`, {});

export const reviseHistoryRow = (
	rowId: string,
	body: HistoryRowInput & {
		category: string | null;
		excluded: boolean;
		expectedRevisionNo: number;
	},
	idempotencyKey: string,
) => apiPost(`/history/rows/${enc(rowId)}`, body, keyed(idempotencyKey));
