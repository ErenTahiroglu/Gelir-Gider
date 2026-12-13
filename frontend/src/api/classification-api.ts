/**
 * Owner classification of one goal (purpose) or one SUPPORT receipt (role).
 * Imported only by the lazy goal and receipt chunks.
 */
import { apiGet, apiPost } from "./client";

export interface ClassificationTarget {
	kind: "goal" | "support";
	id: string;
}

export interface ClassificationValue {
	value: string;
	revisionNo: number;
}

export interface SaveClassificationBody {
	value: string;
	expectedRevisionNo: number | null;
}

const ROUTES = {
	goal: { path: "goal-purposes", wrapper: "goalPurpose", field: "purpose" },
	support: {
		path: "support-roles",
		wrapper: "supportRole",
		field: "supportRole",
	},
} as const;

const url = ({ kind, id }: ClassificationTarget) =>
	`/budget-v2/${ROUTES[kind].path}/${encodeURIComponent(id)}`;

export async function fetchClassification(
	target: ClassificationTarget,
): Promise<ClassificationValue | null> {
	const { wrapper, field } = ROUTES[target.kind];
	const res = await apiGet<
		Record<string, Record<string, string | number> | null>
	>(url(target));
	const item = res[wrapper];
	return item
		? { value: String(item[field]), revisionNo: Number(item.revisionNo) }
		: null;
}

export async function saveClassification(
	target: ClassificationTarget,
	body: SaveClassificationBody,
	idempotencyKey: string,
): Promise<void> {
	await apiPost(
		url(target),
		{
			[ROUTES[target.kind].field]: body.value,
			expectedRevisionNo: body.expectedRevisionNo,
		},
		{ headers: { "Idempotency-Key": idempotencyKey } },
	);
}
