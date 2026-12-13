/** Alert windows and available-money accounts (`/notifications/alert-settings`). */
import { apiGet, apiPost } from "./client";

export interface AlertWindows {
	statementDueDays: number;
	incomeEndingDays: number;
	deficitDays: number;
	supportRiskDays: number;
}

export interface AlertSettingsInput extends AlertWindows {
	liquidAccountIds: string[];
	expectedRevisionNo: number;
}

export interface AlertSettingsView extends AlertWindows {
	revisionNo: number;
	liquidAccountIds: string[];
	accounts: Array<{ id: string; name: string }>;
}

export const fetchAlertSettings = () =>
	apiGet<AlertSettingsView>("/notifications/alert-settings");

export const saveAlertSettings = (
	body: AlertSettingsInput,
	idempotencyKey: string,
): Promise<void> =>
	apiPost<void>("/notifications/alert-settings", body, {
		headers: { "Idempotency-Key": idempotencyKey },
	});
