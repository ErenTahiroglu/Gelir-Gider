import type { Context } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
	createBasicLivingTarget,
	getBasicLivingConfigRevisionByKey,
	getLatestBasicLivingConfigRevision,
	updateBasicLivingTarget,
} from "../budget/basic-living-config-v2";
import {
	BUDGET_V2_PRODUCT_API_VERSION,
	BudgetV2DecisionCenterError,
	buildBudgetV2CheckpointTimeline,
	buildBudgetV2DecisionCenterView,
} from "../budget/decision-center-v2";
import { BudgetError } from "../budget/errors";
import {
	classifyGoalPurpose,
	getGoalPurpose,
	reclassifyGoalPurpose,
} from "../budget/goal-purpose-v2";
import type {
	BudgetV2RecommendationDecision,
	BudgetV2RecommendationModification,
} from "../budget/recommendation-feedback-service-v2";
import {
	createBudgetV2RecommendationFeedback,
	updateBudgetV2RecommendationFeedback,
} from "../budget/recommendation-feedback-service-v2";
import {
	classifySupportReceipt,
	getSupportReceiptClassification,
	reclassifySupportReceipt,
} from "../budget/support-classification-v2";
import { type AppEnv, getDatabaseUrl } from "../config/env";
import { createDatabase } from "../db/client";
import type {
	StgBudgetV2Purpose,
	SupportReceiptRole,
} from "../db/schema/budget-v2-semantics";
import { IncomeError } from "../income/errors";
import { getIncomeReceipt } from "../income/receipts";
import { dateToIstanbulPeriodMonth } from "../month-close/calendar";
import { ShortTermGoalError } from "../short-term-goals/errors";
import { getShortTermGoal } from "../short-term-goals/service";
import type { AuthVariables } from "./auth-middleware";
import { requireAuthenticatedSession } from "./auth-middleware";
import type { RequestIdVariables } from "./security-middleware";
import {
	errorEnvelope,
	HEX64_RE,
	hasOnlyKeys,
	isUuid,
	parseBoundedLimit,
	parseCanonicalInstant,
	readIdempotencyKey,
	readJsonObject,
	sameOriginMutationGuard,
	UUID_RE,
	validateStrictQueryParams,
} from "./transport";

/**
 * PERSONAL_BUDGET_V2 -- PRODUCT INTEGRATION BOUNDARY (Checkpoint 7A; shared
 * transport helpers + same-origin guard adopted in 7B.0).
 *
 * A thin authenticated HTTP adapter over the existing verified Budget V2
 * domain. Every route here:
 *
 *   - runs behind `sameOriginMutationGuard()` + `requireAuthenticatedSession`
 *   - derives the user ONLY from `c.get("auth").userId` -- never from the
 *     body, query string, path, or a header
 *   - validates the CLOSED transport schema, then delegates to an existing
 *     domain/service function
 *   - maps domain results/errors to a bounded, sanitized HTTP response
 *
 * It re-implements no financial logic (waterfall, trueSurplus,
 * availableToAllocateNow, behavior statistics, recommendation
 * eligibility/priority, feedback adaptation, modification validation,
 * idempotency, OCC, fingerprinting) and performs no financial execution.
 */

type BudgetV2Env = {
	Bindings: AppEnv;
	Variables: AuthVariables & RequestIdVariables;
};

export const budgetV2Router = new Hono<BudgetV2Env>();

const BODY_LIMIT_BYTES = 64 * 1024; // 64 KiB -- feedback bodies are tiny

const TIMELINE_DEFAULT_LIMIT = 50;
const TIMELINE_MAX_LIMIT = 100;

const DECISIONS: ReadonlySet<string> = new Set(["ACCEPT", "MODIFY", "IGNORE"]);

function fail(c: Context<BudgetV2Env>, code: string, status: number) {
	return c.json(errorEnvelope(code), status as 400);
}

/**
 * The single centralized domain-error -> HTTP mapper for this router. Only a
 * closed allowlist of client-correctable codes is surfaced; integrity /
 * corruption / fail-closed / unexpected errors collapse to a sanitized 500 and
 * NEVER carry a raw `BudgetError` message or a PostgreSQL code.
 */
function mapDomainError(c: Context<BudgetV2Env>, err: unknown) {
	if (err instanceof BudgetV2DecisionCenterError) {
		if (err.code === "BUDGET_V2_PRODUCT_INVALID_INPUT") {
			return fail(c, "BUDGET_INVALID_INPUT", 400);
		}
		return fail(c, "BUDGET_CHECKPOINT_NOT_FOUND", 404);
	}
	if (err instanceof BudgetError) {
		switch (err.code) {
			case "BUDGET_INVALID_INPUT":
				return fail(c, "BUDGET_INVALID_INPUT", 400);
			case "BUDGET_RECOMMENDATION_NOT_FOUND":
				return fail(c, "BUDGET_RECOMMENDATION_NOT_FOUND", 404);
			case "BUDGET_RECOMMENDATION_NOT_ACTIVE":
				return fail(c, "BUDGET_RECOMMENDATION_NOT_ACTIVE", 409);
			case "BUDGET_RECOMMENDATION_STALE":
				return fail(c, "BUDGET_RECOMMENDATION_STALE", 409);
			case "BUDGET_IDEMPOTENCY_CONFLICT":
				return fail(c, "BUDGET_IDEMPOTENCY_CONFLICT", 409);
			case "BUDGET_REVISION_CONFLICT":
				return fail(c, "BUDGET_REVISION_CONFLICT", 409);
			default:
				return fail(c, "INTERNAL_ERROR", 500);
		}
	}
	return fail(c, "INTERNAL_ERROR", 500);
}

function parseModification(
	value: unknown,
):
	| { ok: true; modification: BudgetV2RecommendationModification | null }
	| { ok: false } {
	if (value === undefined || value === null) {
		return { ok: true, modification: null };
	}
	if (typeof value !== "object" || Array.isArray(value)) {
		return { ok: false };
	}
	// Shape is validated by the existing domain modification validator; the
	// route only guarantees it is a plain object.
	return {
		ok: true,
		modification: value as BudgetV2RecommendationModification,
	};
}

function feedbackResponseBody(
	recommendationId: string,
	revision: { decision: string; revisionNo: number; occurredAt: Date },
) {
	return {
		apiVersion: BUDGET_V2_PRODUCT_API_VERSION,
		recommendationId,
		decision: revision.decision,
		revisionNo: revision.revisionNo,
		occurredAt: revision.occurredAt.toISOString(),
		status: revision.decision,
	};
}

// --- middleware --------------------------------------------------------

budgetV2Router.use("*", sameOriginMutationGuard());
budgetV2Router.use("*", requireAuthenticatedSession);
budgetV2Router.post(
	"*",
	bodyLimit({
		maxSize: BODY_LIMIT_BYTES,
		onError: (c) => c.json(errorEnvelope("BUDGET_INVALID_INPUT"), 400),
	}),
);

// --- GET /budget-v2/checkpoints --------------------------------------

budgetV2Router.get("/checkpoints", async (c) => {
	if (!validateStrictQueryParams(c, ["limit"])) {
		return fail(c, "BUDGET_INVALID_INPUT", 400);
	}

	const rawLimit = c.req.query("limit");
	const limit = parseBoundedLimit(rawLimit, {
		defaultLimit: TIMELINE_DEFAULT_LIMIT,
		maxLimit: TIMELINE_MAX_LIMIT,
	});
	if (!limit.ok) return fail(c, "BUDGET_INVALID_INPUT", 400);

	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		const timeline = await buildBudgetV2CheckpointTimeline({
			db,
			userId: c.get("auth").userId,
			// Only pass `limit` when the client explicitly provided a value --
			// omitting it lets the domain use its own internal default, and
			// keeps the call-site faithful to the test contract.
			...(rawLimit !== undefined ? { limit: limit.limit } : {}),
		});
		return c.json(timeline, 200);
	} catch (err) {
		return mapDomainError(c, err);
	}
});

// --- GET /budget-v2/checkpoints/:paymentEventId/decision-center -------

budgetV2Router.get(
	"/checkpoints/:paymentEventId/decision-center",
	async (c) => {
		if (!validateStrictQueryParams(c, [])) {
			return fail(c, "BUDGET_INVALID_INPUT", 400);
		}

		const paymentEventId = c.req.param("paymentEventId");
		if (!UUID_RE.test(paymentEventId)) {
			return fail(c, "BUDGET_INVALID_INPUT", 400);
		}

		const db = createDatabase(getDatabaseUrl(c.env));
		try {
			const view = await buildBudgetV2DecisionCenterView({
				db,
				userId: c.get("auth").userId,
				throughPaymentEventId: paymentEventId,
			});
			return c.json(view, 200);
		} catch (err) {
			return mapDomainError(c, err);
		}
	},
);

// --- POST .../:paymentEventId/recommendations/:recommendationId/feedback ---

budgetV2Router.post(
	"/checkpoints/:paymentEventId/recommendations/:recommendationId/feedback",
	async (c) => {
		const paymentEventId = c.req.param("paymentEventId");
		const recommendationId = c.req.param("recommendationId");
		if (!UUID_RE.test(paymentEventId)) {
			return fail(c, "BUDGET_INVALID_INPUT", 400);
		}
		if (typeof recommendationId !== "string" || recommendationId.length === 0) {
			return fail(c, "BUDGET_INVALID_INPUT", 400);
		}

		const idem = readIdempotencyKey(c);
		if (!idem.ok) return fail(c, "BUDGET_INVALID_INPUT", 400);

		const parsed = await readJsonObject(c);
		if (!parsed.ok) return fail(c, "BUDGET_INVALID_INPUT", 400);
		const body = parsed.value;
		if (
			!hasOnlyKeys(body, [
				"expectedRecommendationFingerprint",
				"decision",
				"modification",
				"occurredAt",
			])
		) {
			return fail(c, "BUDGET_INVALID_INPUT", 400);
		}

		const fingerprint = body.expectedRecommendationFingerprint;
		if (typeof fingerprint !== "string" || !HEX64_RE.test(fingerprint)) {
			return fail(c, "BUDGET_INVALID_INPUT", 400);
		}
		if (typeof body.decision !== "string" || !DECISIONS.has(body.decision)) {
			return fail(c, "BUDGET_INVALID_INPUT", 400);
		}
		const occurredAt = parseCanonicalInstant(body.occurredAt);
		if (!occurredAt) return fail(c, "BUDGET_INVALID_INPUT", 400);
		const mod = parseModification(body.modification);
		if (!mod.ok) return fail(c, "BUDGET_INVALID_INPUT", 400);

		const db = createDatabase(getDatabaseUrl(c.env));
		try {
			const result = await createBudgetV2RecommendationFeedback(db, {
				userId: c.get("auth").userId,
				throughPaymentEventId: paymentEventId,
				recommendationId,
				expectedRecommendationFingerprint: fingerprint,
				decision: body.decision as BudgetV2RecommendationDecision,
				modification: mod.modification,
				idempotencyKey: idem.key,
				occurredAt,
			});
			return c.json(
				feedbackResponseBody(recommendationId, result.revision),
				200,
			);
		} catch (err) {
			return mapDomainError(c, err);
		}
	},
);

// --- POST /budget-v2/recommendations/:recommendationId/feedback/revisions ---

budgetV2Router.post(
	"/recommendations/:recommendationId/feedback/revisions",
	async (c) => {
		const recommendationId = c.req.param("recommendationId");
		if (typeof recommendationId !== "string" || recommendationId.length === 0) {
			return fail(c, "BUDGET_INVALID_INPUT", 400);
		}

		const idem = readIdempotencyKey(c);
		if (!idem.ok) return fail(c, "BUDGET_INVALID_INPUT", 400);

		const parsed = await readJsonObject(c);
		if (!parsed.ok) return fail(c, "BUDGET_INVALID_INPUT", 400);
		const body = parsed.value;
		if (
			!hasOnlyKeys(body, [
				"expectedRevisionNo",
				"decision",
				"modification",
				"occurredAt",
			])
		) {
			return fail(c, "BUDGET_INVALID_INPUT", 400);
		}

		const expectedRevisionNo = body.expectedRevisionNo;
		if (
			typeof expectedRevisionNo !== "number" ||
			!Number.isInteger(expectedRevisionNo) ||
			expectedRevisionNo < 1
		) {
			return fail(c, "BUDGET_INVALID_INPUT", 400);
		}
		if (typeof body.decision !== "string" || !DECISIONS.has(body.decision)) {
			return fail(c, "BUDGET_INVALID_INPUT", 400);
		}
		const occurredAt = parseCanonicalInstant(body.occurredAt);
		if (!occurredAt) return fail(c, "BUDGET_INVALID_INPUT", 400);
		const mod = parseModification(body.modification);
		if (!mod.ok) return fail(c, "BUDGET_INVALID_INPUT", 400);

		const db = createDatabase(getDatabaseUrl(c.env));
		try {
			const result = await updateBudgetV2RecommendationFeedback(db, {
				userId: c.get("auth").userId,
				recommendationId,
				expectedRevisionNo,
				decision: body.decision as BudgetV2RecommendationDecision,
				modification: mod.modification,
				idempotencyKey: idem.key,
				occurredAt,
			});
			return c.json(
				feedbackResponseBody(recommendationId, result.revision),
				200,
			);
		} catch (err) {
			return mapDomainError(c, err);
		}
	},
);

// --- /budget-v2/basic-living ------------------------------------------
//
// Owner setup of the monthly basic-living target. A policy-config log only:
// no ledger posting, no plan, no checkpoint request. Currency, source and
// effective month are decided HERE -- a client-supplied future month could
// never be moved back (revisions are append-only and month-monotonic).

function basicLivingBody(
	item: Awaited<ReturnType<typeof getLatestBasicLivingConfigRevision>>,
) {
	return {
		basicLiving: item && {
			revisionNo: item.revisionNo,
			monthlyTargetAmount: item.monthlyTargetAmount,
			currency: item.currency,
			effectivePeriodMonth: item.effectivePeriodMonth,
		},
	};
}

budgetV2Router.get("/basic-living", async (c) => {
	if (!validateStrictQueryParams(c, [])) {
		return fail(c, "BUDGET_INVALID_INPUT", 400);
	}
	const db = createDatabase(getDatabaseUrl(c.env));
	try {
		const item = await getLatestBasicLivingConfigRevision({
			db,
			userId: c.get("auth").userId,
		});
		return c.json(basicLivingBody(item), 200);
	} catch (err) {
		return mapDomainError(c, err);
	}
});

budgetV2Router.post("/basic-living", async (c) => {
	const idem = readIdempotencyKey(c);
	if (!idem.ok) return fail(c, "BUDGET_INVALID_INPUT", 400);

	const parsed = await readJsonObject(c);
	if (!parsed.ok) return fail(c, "BUDGET_INVALID_INPUT", 400);
	const body = parsed.value;
	if (!hasOnlyKeys(body, ["monthlyTargetAmount", "expectedRevisionNo"])) {
		return fail(c, "BUDGET_INVALID_INPUT", 400);
	}
	const { monthlyTargetAmount, expectedRevisionNo } = body;
	if (typeof monthlyTargetAmount !== "string") {
		return fail(c, "BUDGET_INVALID_INPUT", 400);
	}
	if (
		expectedRevisionNo !== null &&
		!(Number.isInteger(expectedRevisionNo) && Number(expectedRevisionNo) >= 1)
	) {
		return fail(c, "BUDGET_INVALID_INPUT", 400);
	}

	const db = createDatabase(getDatabaseUrl(c.env));
	const userId = c.get("auth").userId;
	// A retry keeps the month of the original command: the month is part of the
	// replay check, and the retry may arrive after the month has changed.
	let effectivePeriodMonth: string;
	try {
		const stored = await getBasicLivingConfigRevisionByKey({
			db,
			userId,
			idempotencyKey: idem.key,
		});
		effectivePeriodMonth =
			stored?.effectivePeriodMonth.slice(0, 7) ??
			dateToIstanbulPeriodMonth(new Date());
	} catch (err) {
		return mapDomainError(c, err);
	}
	const target = {
		db,
		userId,
		effectivePeriodMonth,
		monthlyTargetAmount,
		currency: "TRY",
		sourceKind: "USER_APPROVED" as const,
		idempotencyKey: idem.key,
	};
	const write = () =>
		expectedRevisionNo === null
			? createBasicLivingTarget(target)
			: updateBasicLivingTarget({
					...target,
					expectedRevisionNo: Number(expectedRevisionNo),
				});
	try {
		// A concurrent writer can win a unique index between the domain's check
		// and its insert. It has committed by then, so one retry lets the domain
		// answer with a replay (same key) or a revision conflict.
		const result = await write().catch((err) => {
			const e = err as { code?: string; cause?: { code?: string } };
			if ((e.code ?? e.cause?.code) !== "23505") throw err;
			return write();
		});
		return c.json(basicLivingBody(result.config), 200);
	} catch (err) {
		if (
			err instanceof BudgetError &&
			err.code === "BUDGET_BASIC_LIVING_CONFIG_NOT_FOUND"
		) {
			return fail(c, "BUDGET_REVISION_CONFLICT", 409);
		}
		return mapDomainError(c, err);
	}
});

// --- goal purpose and support role -------------------------------------
//
// Owner classification of one goal or one SUPPORT receipt. Append-only
// metadata: no ledger posting, no funding, no allocation. The server clock
// dates each revision, so a classification never rewrites an earlier view.

type Db = ReturnType<typeof createDatabase>;

interface StoredClassification {
	value: string;
	revisionNo: number;
}

interface ClassificationRoute {
	path: string;
	field: "purpose" | "supportRole";
	wrapper: "goalPurpose" | "supportRole";
	/** Throws for another user's target, or a value the target cannot take. */
	assertTarget: (
		db: Db,
		userId: string,
		targetId: string,
		value: string | null,
	) => Promise<void>;
	read: (
		db: Db,
		userId: string,
		targetId: string,
	) => Promise<StoredClassification | null>;
	write: (command: {
		db: Db;
		userId: string;
		targetId: string;
		value: string;
		expectedRevisionNo: number | null;
		idempotencyKey: string;
	}) => Promise<StoredClassification>;
}

const goalPurposeRoute: ClassificationRoute = {
	path: "/goal-purposes/:targetId",
	field: "purpose",
	wrapper: "goalPurpose",
	assertTarget: async (db, userId, goalId) => {
		await getShortTermGoal({ db, userId, goalId });
	},
	read: async (db, userId, goalId) => {
		const item = await getGoalPurpose({ db, userId, goalId });
		return item && { value: item.purpose, revisionNo: item.revisionNo };
	},
	write: async ({ targetId, value, expectedRevisionNo, ...rest }) => {
		const command = {
			...rest,
			goalId: targetId,
			purpose: value as StgBudgetV2Purpose,
			requireTargetDateForDateBound: true,
		};
		const { purpose } =
			expectedRevisionNo === null
				? await classifyGoalPurpose(command)
				: await reclassifyGoalPurpose({ ...command, expectedRevisionNo });
		return { value: purpose.purpose, revisionNo: purpose.revisionNo };
	},
};

const supportRoleRoute: ClassificationRoute = {
	path: "/support-roles/:targetId",
	field: "supportRole",
	wrapper: "supportRole",
	assertTarget: async (db, userId, incomeReceiptId, value) => {
		const receipt = await getIncomeReceipt({ db, userId, incomeReceiptId });
		if (value === null || receipt.status !== "VOIDED") return;
		// A voided receipt takes no new role. The stored one may still replay.
		const current = await getSupportReceiptClassification({
			db,
			userId,
			incomeReceiptId,
		});
		if (current?.supportRole !== value) {
			throw new BudgetError(
				"BUDGET_CLASSIFICATION_INVALID_TARGET",
				"Income receipt is voided",
			);
		}
	},
	read: async (db, userId, incomeReceiptId) => {
		const item = await getSupportReceiptClassification({
			db,
			userId,
			incomeReceiptId,
		});
		return item && { value: item.supportRole, revisionNo: item.revisionNo };
	},
	write: async ({ targetId, value, expectedRevisionNo, ...rest }) => {
		const command = {
			...rest,
			incomeReceiptId: targetId,
			supportRole: value as SupportReceiptRole,
		};
		const { classification } =
			expectedRevisionNo === null
				? await classifySupportReceipt(command)
				: await reclassifySupportReceipt({ ...command, expectedRevisionNo });
		return {
			value: classification.supportRole,
			revisionNo: classification.revisionNo,
		};
	},
};

function mapClassificationError(c: Context<BudgetV2Env>, err: unknown) {
	if (
		(err instanceof ShortTermGoalError &&
			err.code === "SHORT_TERM_GOAL_NOT_FOUND") ||
		(err instanceof IncomeError && err.code === "INCOME_RECEIPT_NOT_FOUND")
	) {
		return fail(c, "BUDGET_CLASSIFICATION_TARGET_NOT_FOUND", 404);
	}
	if (err instanceof BudgetError) {
		// Ownership was checked first, so this means "not yet classified":
		// the caller's view is stale.
		if (err.code === "BUDGET_CLASSIFICATION_TARGET_NOT_FOUND") {
			return fail(c, "BUDGET_REVISION_CONFLICT", 409);
		}
		if (
			err.code === "BUDGET_CLASSIFICATION_INVALID_TARGET" ||
			err.code === "BUDGET_GOAL_TARGET_DATE_REQUIRED"
		) {
			return fail(c, err.code, 400);
		}
	}
	return mapDomainError(c, err);
}

function classificationBody(
	route: ClassificationRoute,
	item: StoredClassification | null,
) {
	return {
		[route.wrapper]: item && {
			[route.field]: item.value,
			revisionNo: item.revisionNo,
		},
	};
}

for (const route of [goalPurposeRoute, supportRoleRoute]) {
	budgetV2Router.get(route.path, async (c) => {
		const targetId = c.req.param("targetId") ?? "";
		if (!isUuid(targetId) || !validateStrictQueryParams(c, [])) {
			return fail(c, "BUDGET_INVALID_INPUT", 400);
		}
		const db = createDatabase(getDatabaseUrl(c.env));
		const userId = c.get("auth").userId;
		try {
			await route.assertTarget(db, userId, targetId, null);
			const item = await route.read(db, userId, targetId);
			return c.json(classificationBody(route, item), 200);
		} catch (err) {
			return mapClassificationError(c, err);
		}
	});

	budgetV2Router.post(route.path, async (c) => {
		const targetId = c.req.param("targetId") ?? "";
		const idem = readIdempotencyKey(c);
		const parsed = await readJsonObject(c);
		if (!isUuid(targetId) || !idem.ok || !parsed.ok) {
			return fail(c, "BUDGET_INVALID_INPUT", 400);
		}
		const value = parsed.value[route.field];
		const { expectedRevisionNo } = parsed.value;
		if (
			!hasOnlyKeys(parsed.value, [route.field, "expectedRevisionNo"]) ||
			typeof value !== "string" ||
			(expectedRevisionNo !== null &&
				!(
					Number.isInteger(expectedRevisionNo) &&
					Number(expectedRevisionNo) >= 1
				))
		) {
			return fail(c, "BUDGET_INVALID_INPUT", 400);
		}
		const db = createDatabase(getDatabaseUrl(c.env));
		const userId = c.get("auth").userId;
		try {
			await route.assertTarget(db, userId, targetId, value);
			const item = await route.write({
				db,
				userId,
				targetId,
				value,
				expectedRevisionNo:
					expectedRevisionNo === null ? null : Number(expectedRevisionNo),
				idempotencyKey: idem.key,
			});
			return c.json(classificationBody(route, item), 200);
		} catch (err) {
			return mapClassificationError(c, err);
		}
	});
}
