/**
 * Owner setup of the two monthly-planning prerequisites: the basic-living
 * target and the emergency-fund bucket. Imported only by the lazy Midas chunk.
 */
import { apiGet, apiPost } from "./client";

export interface BasicLivingResponse {
	basicLiving: {
		revisionNo: number;
		monthlyTargetAmount: string;
		currency: string;
		effectivePeriodMonth: string;
	} | null;
}

export interface SaveBasicLivingBody {
	monthlyTargetAmount: string;
	expectedRevisionNo: number | null;
}

export function fetchBasicLiving(): Promise<BasicLivingResponse> {
	return apiGet<BasicLivingResponse>("/budget-v2/basic-living");
}

export function saveBasicLiving(
	body: SaveBasicLivingBody,
	idempotencyKey: string,
): Promise<BasicLivingResponse> {
	return apiPost<BasicLivingResponse>("/budget-v2/basic-living", body, {
		headers: { "Idempotency-Key": idempotencyKey },
	});
}

export function createEmergencyFundBucket(
	midasAccountId: string,
): Promise<{ bucket: { bucketId: string; bucketType: string } }> {
	return apiPost("/midas/buckets/emergency-fund", { midasAccountId });
}
