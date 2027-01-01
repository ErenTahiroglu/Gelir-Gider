import { and, eq, lt, lte, or, sql } from "drizzle-orm";
import { resolveAuthoritativePurchaseSplitAsOf } from "../credit-cards/purchase-split-read";
import { getStatementReconciliationAsOf } from "../credit-cards/statement-reconciliation";
import type { Database, DatabaseOrTransaction } from "../db/client";
import { effectiveRevisionAsOf } from "../db/effective-revision";
import { budgetV2BasicLivingConfigRevisions } from "../db/schema/budget-basic-living";
import {
	monthlyBudgetV2PlanRevisions,
	monthlyBudgetV2Plans,
} from "../db/schema/budget-v2";
import {
	incomeReceiptBudgetV2SemanticRevisions,
	shortTermGoalBudgetV2PurposeRevisions,
} from "../db/schema/budget-v2-semantics";
import {
	creditCardLiabilityEventRevisions,
	creditCardLiabilityEvents,
	creditCardStatementPaymentEvents,
} from "../db/schema/credit-card-ledger";
import {
	creditCardStatementRevisions,
	creditCardStatements,
	creditCards,
} from "../db/schema/credit-cards";
import {
	incomeReceiptRevisions,
	incomeReceipts,
	incomeSources,
} from "../db/schema/income";
import { midasAllocationTransfers, midasBuckets } from "../db/schema/midas";
import {
	personObligationRevisions,
	personObligations,
	personSettlementRevisions,
	personSettlements,
} from "../db/schema/people";
import {
	shortTermGoalRevisions,
	shortTermGoals,
} from "../db/schema/short-term-goals";
import {
	canonicalTransactions,
	transactionRevisions,
} from "../db/schema/transactions";
import { getIstanbulCalendarDate } from "../income/calendar";
import {
	formatCentsToMoney,
	formatSignedCentsToMoney,
	parseAggregateMoneyString,
	parseSignedAggregateMoneyString,
} from "../ledger/money";
import { refundsOf } from "../refunds/read";
import { BudgetError } from "./errors";
import {
	allocatePersonalBudgetV2,
	CORE_EMERGENCY_FUND_TARGET,
	type PersonalBudgetV2Inputs,
	type PersonalBudgetV2Result,
} from "./policy-v2";
import { normalizeUuid, validateBudgetPeriodMonth } from "./utils";

/**
 * PERSONAL_BUDGET_V2 -- AUTHORITATIVE LIVE-SOURCE RESOLVER
 *
 * Derives the six PERSONAL_BUDGET_V2 policy inputs from stored, authoritative
 * domain truth only (Income + Budget-V2 semantic roles / Credit cards + sealed
 * statement reconciliations / People / Midas / Short-term goals + goal purpose
 * classification / user-approved basic-living config). It NEVER estimates: any
 * input it cannot prove exactly raises `BUDGET_RESOLVER_FAIL_CLOSED`.
 *
 * It performs no writes and does not call the V2 lifecycle writer. The
 * historical-replay entrypoint (`resolveBudgetV2SnapshotForWrite`) checks a
 * stored creation / refresh revision by idempotency key FIRST and replays its
 * exact stored snapshot without re-reading mutable current sources.
 */

const CORE_EMERGENCY_TARGET_CENTS = 1_000_000n;

// ============================================================================
// Result shapes
// ============================================================================

export interface BudgetV2LiveResolution {
	asOf: string;
	periodMonth: string;
	inputs: PersonalBudgetV2Inputs;
	policyResult: PersonalBudgetV2Result;
	evidenceSnapshot: Record<string, unknown>;
	/**
	 * Resolver-level checkpoint EVIDENCE only -- a lightweight interval/MTD digest
	 * kept for the live lifecycle contract. The authoritative checkpoint-report
	 * read model is `buildBudgetV2CheckpointReport` (checkpoint-report-v2.ts);
	 * do not build a second source of truth on top of this field.
	 */
	checkpointAnalysis: Record<string, unknown>;
	availableToAllocateNow: {
		available: false;
		reason: "SURPLUS_USE_ATTRIBUTION_UNSUPPORTED";
		supported: Record<string, unknown>;
	};
}

export interface ResolveBudgetV2LiveParams {
	db: DatabaseOrTransaction;
	userId: string;
	periodMonth: string;
	asOf?: Date | undefined;
	previousCheckpointAt?: Date | undefined;
}

// ============================================================================
// Small helpers
// ============================================================================

function failClosed(reason: string): never {
	throw new BudgetError("BUDGET_RESOLVER_FAIL_CLOSED", reason);
}

function firstDayOfNextMonthIstanbulUtc(periodMonth: string): Date {
	const parts = periodMonth.split("-");
	const y = Number.parseInt(parts[0] ?? "0", 10);
	const m = Number.parseInt(parts[1] ?? "0", 10);
	const ny = m === 12 ? y + 1 : y;
	const nm = m === 12 ? 1 : m + 1;
	return new Date(`${ny}-${String(nm).padStart(2, "0")}-01T00:00:00+03:00`);
}

function lastCalendarDayOfMonth(periodMonth: string): string {
	const next = firstDayOfNextMonthIstanbulUtc(periodMonth);
	return getIstanbulCalendarDate(new Date(next.getTime() - 86_400_000));
}

/**
 * The one place the resolver decides "is this current-month event within the
 * checkpoint window?". Locked semantics:
 *
 *   MTD live state at the current checkpoint   -> [periodStart, checkpointAt]
 *   the current checkpoint instant is INCLUSIVE
 *
 * Month-end exception: `periodEnd` is the FIRST instant of the next month, so
 *   asOf <  periodEnd  ->  occurredAt <= asOf      (checkpoint instant included)
 *   asOf >= periodEnd  ->  occurredAt <  periodEnd (never bleed into next month)
 *
 * Interval membership `(previousCheckpointAt, checkpointAt]` uses the same
 * upper bound; the previous checkpoint instant is EXCLUSIVE (or periodStart,
 * inclusive, for the first checkpoint).
 */
export interface ResolverWindow {
	periodStart: Date;
	periodEnd: Date;
	asOf: Date;
	asOfInclusive: boolean;
	intervalStart: Date;
	intervalStartInclusive: boolean;
	/** upper bound instant for evidence labels */
	upperLabel: Date;
	inMtd(occurredAt: Date): boolean;
	inInterval(occurredAt: Date): boolean;
}

export function buildResolverWindow(
	periodMonth: string,
	asOf: Date,
	previousCheckpointAt: Date | undefined,
): ResolverWindow {
	const periodStart = new Date(`${periodMonth}T00:00:00+03:00`);
	const periodEnd = firstDayOfNextMonthIstanbulUtc(periodMonth);
	const asOfInclusive = asOf < periodEnd;
	const withinUpper = (t: Date): boolean =>
		asOfInclusive ? t <= asOf : t < periodEnd;
	const hasPrev =
		previousCheckpointAt instanceof Date &&
		!Number.isNaN(previousCheckpointAt.getTime());
	const intervalStart = hasPrev ? (previousCheckpointAt as Date) : periodStart;
	return {
		periodStart,
		periodEnd,
		asOf,
		asOfInclusive,
		intervalStart,
		intervalStartInclusive: !hasPrev,
		upperLabel: asOfInclusive ? asOf : periodEnd,
		inMtd(t: Date): boolean {
			if (t < periodStart) return false;
			return withinUpper(t);
		},
		inInterval(t: Date): boolean {
			const lowerOk = hasPrev ? t > intervalStart : t >= intervalStart;
			return lowerOk && withinUpper(t);
		},
	};
}

/** ceil(numeratorCents / months) in exact BigInt. */
function ceilDivCents(numeratorCents: bigint, months: number): bigint {
	const d = BigInt(months);
	if (d <= 0n) failClosed("date-bound goal has non-positive remaining months");
	return (numeratorCents + d - 1n) / d;
}

function asDate(v: unknown): Date {
	return v instanceof Date ? v : new Date(v as string);
}

/**
 * Net kurus balance of a Midas bucket at `at`.
 *  - "inclusive" (default): transfers with occurredAt <= at  -- current balance.
 *  - "exclusive": transfers with occurredAt <  at  -- STRICT recognition basis
 *    (reserve carry-in before periodStart / date-bound recognition basis). A
 *    transfer exactly at `at` does NOT count.
 */
async function bucketNetCents(
	db: DatabaseOrTransaction,
	userId: string,
	bucketId: string,
	at: Date,
	boundary: "inclusive" | "exclusive" = "inclusive",
): Promise<bigint> {
	const timeCond =
		boundary === "exclusive"
			? lt(midasAllocationTransfers.occurredAt, at)
			: lte(midasAllocationTransfers.occurredAt, at);
	const [row] = await db
		.select({
			net: sql<string>`COALESCE(SUM(CASE WHEN ${midasAllocationTransfers.toBucketId} = ${bucketId} THEN ${midasAllocationTransfers.amount} WHEN ${midasAllocationTransfers.fromBucketId} = ${bucketId} THEN -${midasAllocationTransfers.amount} ELSE 0 END), 0)::text`,
		})
		.from(midasAllocationTransfers)
		.where(
			and(
				eq(midasAllocationTransfers.userId, userId),
				timeCond,
				or(
					eq(midasAllocationTransfers.fromBucketId, bucketId),
					eq(midasAllocationTransfers.toBucketId, bucketId),
				),
			),
		);
	return parseSignedAggregateMoneyString(row?.net ?? "0").cents;
}

interface LatestGoalState {
	goalId: string;
	midasBucketId: string;
	status: string;
	fundingTargetCents: bigint;
	targetDate: string | null;
	activationAt: Date;
}

async function loadGoalStates(
	db: DatabaseOrTransaction,
	userId: string,
	asOf: Date,
): Promise<LatestGoalState[]> {
	const goals = await db
		.select({ id: shortTermGoals.id, bucketId: shortTermGoals.midasBucketId })
		.from(shortTermGoals)
		.where(eq(shortTermGoals.userId, userId));
	const out: LatestGoalState[] = [];
	for (const g of goals) {
		const revs = await db
			.select({
				revisionNo: shortTermGoalRevisions.revisionNo,
				status: shortTermGoalRevisions.status,
				fundingTarget: shortTermGoalRevisions.fundingTarget,
				targetDate: shortTermGoalRevisions.targetDate,
				occurredAt: shortTermGoalRevisions.occurredAt,
			})
			.from(shortTermGoalRevisions)
			.where(eq(shortTermGoalRevisions.goalId, g.id))
			.orderBy(shortTermGoalRevisions.revisionNo);
		if (revs.length === 0) continue;
		// The lifecycle STATE effective at asOf -- a later ARCHIVE/UPDATE must not
		// rewrite the state a historical checkpoint observed.
		const eff = effectiveRevisionAsOf(revs, asOf);
		if (!eff) continue; // goal did not exist yet at asOf
		const first = revs[0];
		if (!first) continue;
		out.push({
			goalId: g.id,
			midasBucketId: g.bucketId,
			status: eff.status,
			fundingTargetCents: parseAggregateMoneyString(eff.fundingTarget).cents,
			targetDate: eff.targetDate,
			activationAt: asDate(first.occurredAt),
		});
	}
	return out;
}

async function goalPurposeAsOf(
	db: DatabaseOrTransaction,
	goalId: string,
	asOf: Date,
): Promise<string | null> {
	const revs = await db
		.select({
			revisionNo: shortTermGoalBudgetV2PurposeRevisions.revisionNo,
			purpose: shortTermGoalBudgetV2PurposeRevisions.purpose,
			occurredAt: shortTermGoalBudgetV2PurposeRevisions.occurredAt,
		})
		.from(shortTermGoalBudgetV2PurposeRevisions)
		.where(eq(shortTermGoalBudgetV2PurposeRevisions.goalId, goalId));
	return effectiveRevisionAsOf(revs, asOf)?.purpose ?? null;
}

// ============================================================================
// INPUT: realizedIncome  (section 2)
// ============================================================================

interface RealizedIncomeResult {
	cents: bigint;
	regularCents: bigint;
	extraCents: bigint;
	plannedFamilyGiftCents: bigint;
	deficitFamilySupportCents: bigint;
	receiptEvidence: Array<Record<string, unknown>>;
}

async function resolveRealizedIncome(
	db: DatabaseOrTransaction,
	userId: string,
	win: ResolverWindow,
): Promise<RealizedIncomeResult> {
	const receipts = await db
		.select({ receiptId: incomeReceipts.id, nature: incomeSources.nature })
		.from(incomeReceipts)
		.innerJoin(incomeSources, eq(incomeSources.id, incomeReceipts.sourceId))
		.where(eq(incomeReceipts.userId, userId));

	let regular = 0n;
	let extra = 0n;
	let gift = 0n;
	let deficit = 0n;
	const receiptEvidence: Array<Record<string, unknown>> = [];

	for (const r of receipts) {
		// The receipt STATE effective at asOf -- a later UPDATE/VOID must not
		// replace (or erase) the state a historical checkpoint observed.
		const revs = await db
			.select({
				revisionNo: incomeReceiptRevisions.revisionNo,
				operation: incomeReceiptRevisions.operation,
				occurredAt: incomeReceiptRevisions.occurredAt,
				amount: incomeReceiptRevisions.amount,
			})
			.from(incomeReceiptRevisions)
			.where(eq(incomeReceiptRevisions.incomeReceiptId, r.receiptId));
		const eff = effectiveRevisionAsOf(revs, win.asOf);
		if (!eff || eff.operation === "VOID") continue;
		const occurredAt = asDate(eff.occurredAt);
		if (!win.inMtd(occurredAt)) continue;
		const amountCents = parseAggregateMoneyString(eff.amount).cents;

		if (r.nature === "REGULAR") {
			regular += amountCents;
			receiptEvidence.push({
				receiptId: r.receiptId,
				nature: r.nature,
				amount: eff.amount,
				includedIn: "realizedIncome",
			});
		} else if (r.nature === "EXTRA") {
			extra += amountCents;
			receiptEvidence.push({
				receiptId: r.receiptId,
				nature: r.nature,
				amount: eff.amount,
				includedIn: "realizedIncome",
			});
		} else if (r.nature === "SUPPORT") {
			const roleRevs = await db
				.select({
					revisionNo: incomeReceiptBudgetV2SemanticRevisions.revisionNo,
					role: incomeReceiptBudgetV2SemanticRevisions.supportRole,
					occurredAt: incomeReceiptBudgetV2SemanticRevisions.occurredAt,
				})
				.from(incomeReceiptBudgetV2SemanticRevisions)
				.where(
					eq(
						incomeReceiptBudgetV2SemanticRevisions.incomeReceiptId,
						r.receiptId,
					),
				);
			const roleEff = effectiveRevisionAsOf(roleRevs, win.asOf);
			if (!roleEff) {
				failClosed(
					`SUPPORT income receipt ${r.receiptId} has no active Budget V2 semantic role effective at ${win.asOf.toISOString()}; classify it before resolving`,
				);
			}
			if (roleEff.role === "PLANNED_FAMILY_GIFT") {
				gift += amountCents;
				receiptEvidence.push({
					receiptId: r.receiptId,
					nature: r.nature,
					supportRole: roleEff.role,
					amount: eff.amount,
					includedIn: "realizedIncome",
				});
			} else if (roleEff.role === "DEFICIT_FAMILY_SUPPORT") {
				deficit += amountCents;
				receiptEvidence.push({
					receiptId: r.receiptId,
					nature: r.nature,
					supportRole: roleEff.role,
					amount: eff.amount,
					includedIn: "deficitFundingOnly",
				});
			} else {
				failClosed(
					`SUPPORT income receipt ${r.receiptId} has the role ${roleEff.role}, which has no Budget V2 meaning`,
				);
			}
		}
	}

	return {
		cents: regular + extra + gift,
		regularCents: regular,
		extraCents: extra,
		plannedFamilyGiftCents: gift,
		deficitFamilySupportCents: deficit,
		receiptEvidence,
	};
}

// ============================================================================
// INPUT: coreEmergencyFundBalance (section 8) + mobilityBalance (section 7)
// ============================================================================

async function resolveEmergencyFund(
	db: DatabaseOrTransaction,
	userId: string,
	asOf: Date,
): Promise<{ bucketId: string; balanceCents: bigint; gapCents: bigint }> {
	const [bucket] = await db
		.select({ id: midasBuckets.id })
		.from(midasBuckets)
		.where(
			and(
				eq(midasBuckets.userId, userId),
				eq(midasBuckets.bucketType, "CORE_EMERGENCY_FUND"),
			),
		)
		.limit(1);
	if (!bucket) {
		failClosed(
			"no CORE_EMERGENCY_FUND Midas bucket exists; Budget V2 emergency fund balance is unresolved",
		);
	}
	const balanceCents = await bucketNetCents(db, userId, bucket.id, asOf);
	if (balanceCents < 0n) {
		failClosed(
			`CORE_EMERGENCY_FUND bucket ${bucket.id} has a negative net balance (${balanceCents} kurus); invariant violated`,
		);
	}
	const gapCents =
		CORE_EMERGENCY_TARGET_CENTS - balanceCents > 0n
			? CORE_EMERGENCY_TARGET_CENTS - balanceCents
			: 0n;
	return { bucketId: bucket.id, balanceCents, gapCents };
}

async function resolveMobilityBalance(
	db: DatabaseOrTransaction,
	userId: string,
	goals: LatestGoalState[],
	asOf: Date,
): Promise<{ cents: bigint; goalEvidence: Array<Record<string, unknown>> }> {
	let total = 0n;
	const goalEvidence: Array<Record<string, unknown>> = [];
	for (const g of goals) {
		if (g.status !== "ACTIVE") continue;
		if (
			(await goalPurposeAsOf(db, g.goalId, asOf)) !== "INTERNATIONAL_MOBILITY"
		) {
			continue;
		}
		const bal = await bucketNetCents(db, userId, g.midasBucketId, asOf);
		if (bal < 0n) {
			failClosed(
				`INTERNATIONAL_MOBILITY goal ${g.goalId} bucket has a negative net balance (${bal} kurus); invariant violated`,
			);
		}
		total += bal;
		goalEvidence.push({
			goalId: g.goalId,
			bucketId: g.midasBucketId,
			currentBucketBalance: formatCentsToMoney(bal),
		});
	}
	return { cents: total, goalEvidence };
}

// ============================================================================
// INPUT: dateBoundNecessaryPurchaseFunding (section 6)
// ============================================================================

function inclusiveBudgetMonths(
	periodMonth: string,
	targetDate: string,
): number {
	const p = periodMonth.split("-").map((s) => Number.parseInt(s, 10));
	const t = targetDate.split("-").map((s) => Number.parseInt(s, 10));
	const diff = ((t[0] ?? 0) - (p[0] ?? 0)) * 12 + ((t[1] ?? 0) - (p[1] ?? 0));
	return diff <= 0 ? 1 : diff + 1;
}

async function resolveDateBoundNecessary(
	db: DatabaseOrTransaction,
	userId: string,
	goals: LatestGoalState[],
	periodMonth: string,
	periodStart: Date,
	asOf: Date,
): Promise<{
	cents: bigint;
	perGoal: Array<Record<string, unknown>>;
	overdue: string[];
}> {
	let total = 0n;
	const perGoal: Array<Record<string, unknown>> = [];
	const overdue: string[] = [];
	for (const g of goals) {
		if (g.status !== "ACTIVE") continue;
		if (
			(await goalPurposeAsOf(db, g.goalId, asOf)) !==
			"DATE_BOUND_NECESSARY_PURCHASE"
		) {
			continue;
		}
		if (!g.targetDate) {
			failClosed(
				`DATE_BOUND_NECESSARY_PURCHASE goal ${g.goalId} has no targetDate; period contribution is unresolved`,
			);
		}
		const recognitionBasisAt =
			g.activationAt > periodStart ? g.activationAt : periodStart;
		// Locked rule: transfers occurredAt < max(periodStart, goalActivation).
		// A transfer exactly at the recognition basis must NOT shrink the gap.
		const bucketAtBasis = await bucketNetCents(
			db,
			userId,
			g.midasBucketId,
			recognitionBasisAt,
			"exclusive",
		);
		if (bucketAtBasis < 0n) {
			failClosed(
				`DATE_BOUND_NECESSARY_PURCHASE goal ${g.goalId} bucket has a negative net balance at recognition basis; invariant violated`,
			);
		}
		const remainingGapCents =
			g.fundingTargetCents - bucketAtBasis > 0n
				? g.fundingTargetCents - bucketAtBasis
				: 0n;
		const months = inclusiveBudgetMonths(periodMonth, g.targetDate);
		const isOverdue = g.targetDate.slice(0, 7) < periodMonth.slice(0, 7);
		if (isOverdue) overdue.push(g.goalId);
		const monthlyCents =
			remainingGapCents === 0n ? 0n : ceilDivCents(remainingGapCents, months);
		total += monthlyCents;
		perGoal.push({
			goalId: g.goalId,
			bucketId: g.midasBucketId,
			fundingTarget: formatCentsToMoney(g.fundingTargetCents),
			targetDate: g.targetDate,
			recognitionBasisAt: recognitionBasisAt.toISOString(),
			bucketBalanceAtBasis: formatCentsToMoney(bucketAtBasis),
			remainingGap: formatCentsToMoney(remainingGapCents),
			remainingBudgetMonthsInclusive: months,
			overdue: isOverdue,
			monthlyRequiredContribution: formatCentsToMoney(monthlyCents),
		});
	}
	return { cents: total, perGoal, overdue };
}

// ============================================================================
// INPUT: basicLivingFunding (section 4)
// ============================================================================

interface MandatoryPurchaseShare {
	personalCents: bigint;
	splitBasis: "NO_SPLIT" | "VOID_SPLIT" | "SEALED_SPLIT_AS_OF";
	splitRevisionId: string | null;
}

/**
 * PERSONAL economic share of a MANDATORY_EXPENSE purchase as of `asOf`, via the
 * ONE authoritative split reader. NO_SPLIT / VOID_SPLIT -> 100% personal;
 * ACTIVE (sealed + internally consistent + gross matches the effective purchase
 * amount) -> its exact user share; anything else fails the resolver closed. An
 * unsealed split's userShareAmount is NEVER read.
 */
async function mandatoryPurchasePersonalShareAsOf(
	db: DatabaseOrTransaction,
	userId: string,
	purchaseEventId: string,
	grossCents: bigint,
	asOf: Date,
): Promise<MandatoryPurchaseShare> {
	const res = await resolveAuthoritativePurchaseSplitAsOf({
		db,
		userId,
		purchaseEventId,
		asOf,
		expectedPurchaseCents: grossCents,
	});
	if (res.kind === "NO_SPLIT") {
		return {
			personalCents: grossCents,
			splitBasis: "NO_SPLIT",
			splitRevisionId: null,
		};
	}
	if (res.kind === "VOID_SPLIT") {
		return {
			personalCents: grossCents,
			splitBasis: "VOID_SPLIT",
			splitRevisionId: res.splitRevisionId,
		};
	}
	if (res.kind === "ACTIVE") {
		return {
			personalCents: res.userShareCents,
			splitBasis: "SEALED_SPLIT_AS_OF",
			splitRevisionId: res.splitRevisionId,
		};
	}
	failClosed(
		`credit-card purchase ${purchaseEventId}: its economic split is not authoritative as of ${asOf.toISOString()} (${res.reason})`,
	);
}

interface BasicLivingResult {
	targetCents: bigint;
	targetRevisionId: string;
	actualSpendMtdCents: bigint;
	/** MANDATORY personal credit-card purchase spend this window, by purchase event. */
	mandatoryPersonalByEvent: Map<string, bigint>;
	/** MANDATORY People PAYABLE principal this window, by obligation. */
	mandatoryPeopleByObligation: Map<string, bigint>;
	spendComponents: Array<Record<string, unknown>>;
	currency: string;
}

async function resolveBasicLiving(
	db: DatabaseOrTransaction,
	userId: string,
	periodMonth: string,
	win: ResolverWindow,
): Promise<BasicLivingResult> {
	const mandatoryPersonalByEvent = new Map<string, bigint>();
	const mandatoryPeopleByObligation = new Map<string, bigint>();
	// Among config revisions that target this period (effectivePeriodMonth <=
	// periodMonth), take the one whose STATE was effective at asOf -- a config
	// revision authored after the checkpoint must not apply retroactively.
	const cfgRows = await db
		.select()
		.from(budgetV2BasicLivingConfigRevisions)
		.where(
			and(
				eq(budgetV2BasicLivingConfigRevisions.userId, userId),
				lte(
					budgetV2BasicLivingConfigRevisions.effectivePeriodMonth,
					periodMonth,
				),
			),
		);
	const cfg = effectiveRevisionAsOf(cfgRows, win.asOf);
	if (!cfg) {
		failClosed(
			`no user-approved basic-living config is effective for period ${periodMonth}`,
		);
	}
	const targetCents = parseAggregateMoneyString(cfg.monthlyTargetAmount).cents;

	let spend = 0n;
	const spendComponents: Array<Record<string, unknown>> = [];

	// (a) credit-card purchases categorised MANDATORY_EXPENSE (personal share).
	// Use the purchase revision STATE effective at asOf -- a later UPDATE/VOID
	// must not mutate or erase a prior checkpoint's basic-living actual spend.
	const purchaseRevs = await db
		.select({
			eventId: creditCardLiabilityEventRevisions.eventId,
			revisionNo: creditCardLiabilityEventRevisions.revisionNo,
			operation: creditCardLiabilityEventRevisions.operation,
			amount: creditCardLiabilityEventRevisions.amount,
			budgetCategory: creditCardLiabilityEventRevisions.budgetCategory,
			occurredAt: creditCardLiabilityEventRevisions.occurredAt,
		})
		.from(creditCardLiabilityEventRevisions)
		.innerJoin(
			creditCardLiabilityEvents,
			eq(
				creditCardLiabilityEvents.id,
				creditCardLiabilityEventRevisions.eventId,
			),
		)
		.where(
			and(
				eq(creditCardLiabilityEvents.userId, userId),
				eq(creditCardLiabilityEvents.eventType, "PURCHASE"),
			),
		);
	const revsByEvent = new Map<string, (typeof purchaseRevs)[number][]>();
	for (const p of purchaseRevs) {
		const list = revsByEvent.get(p.eventId);
		if (list) list.push(p);
		else revsByEvent.set(p.eventId, [p]);
	}
	for (const [eventId, evRevs] of revsByEvent) {
		const p = effectiveRevisionAsOf(evRevs, win.asOf);
		if (!p || p.operation === "VOID") continue;
		if (p.budgetCategory !== "MANDATORY_EXPENSE") continue;
		const at = asDate(p.occurredAt);
		if (!win.inMtd(at)) continue;
		const grossCents = parseAggregateMoneyString(p.amount).cents;
		const share = await mandatoryPurchasePersonalShareAsOf(
			db,
			userId,
			eventId,
			grossCents,
			win.asOf,
		);
		const personalCents = share.personalCents;
		spend += personalCents;
		mandatoryPersonalByEvent.set(
			eventId,
			(mandatoryPersonalByEvent.get(eventId) ?? 0n) + personalCents,
		);
		spendComponents.push({
			source: "CREDIT_CARD_PURCHASE",
			eventId,
			personalShare: formatCentsToMoney(personalCents),
			splitBasis: share.splitBasis,
			splitRevisionId: share.splitRevisionId,
			occurredAt: at.toISOString(),
		});
	}

	// Refunds of such purchases, in the window in which they came.
	const refunds = (await refundsOf(db, userId)).filter((r) =>
		win.inMtd(r.occurredAt),
	);
	for (const r of refunds) {
		if (r.purchaseKind !== "CARD" || r.budgetCategory !== "MANDATORY_EXPENSE") {
			continue;
		}
		spend -= r.userCents;
		const left =
			(mandatoryPersonalByEvent.get(r.purchaseId) ?? 0n) - r.userCents;
		mandatoryPersonalByEvent.set(r.purchaseId, left > 0n ? left : 0n);
		spendComponents.push({
			source: "PURCHASE_REFUND",
			eventId: r.purchaseId,
			personalShare: formatSignedCentsToMoney(-r.userCents),
			occurredAt: r.occurredAt.toISOString(),
		});
	}
	const owedFromRefunds = new Set(
		refunds.flatMap((r) => r.people.map((p) => p.owedObligationId)),
	);

	// (b) People PAYABLE obligations categorised MANDATORY_EXPENSE; what the
	// owner owes a person out of a refund is not a living cost.
	const payables = await db
		.select({ id: personObligations.id })
		.from(personObligations)
		.where(
			and(
				eq(personObligations.userId, userId),
				eq(personObligations.direction, "PAYABLE"),
			),
		);
	for (const o of payables) {
		if (owedFromRefunds.has(o.id)) continue;
		const oblRevs = await db
			.select({
				revisionNo: personObligationRevisions.revisionNo,
				operation: personObligationRevisions.operation,
				principal: personObligationRevisions.principalAmount,
				budgetCategory: personObligationRevisions.budgetCategory,
				occurredAt: personObligationRevisions.occurredAt,
			})
			.from(personObligationRevisions)
			.where(eq(personObligationRevisions.obligationId, o.id));
		const rev = effectiveRevisionAsOf(oblRevs, win.asOf);
		if (!rev || rev.operation === "VOID") continue;
		if (rev.budgetCategory !== "MANDATORY_EXPENSE") continue;
		const at = asDate(rev.occurredAt);
		if (!win.inMtd(at)) continue;
		const cents = parseAggregateMoneyString(rev.principal).cents;
		spend += cents;
		mandatoryPeopleByObligation.set(
			o.id,
			(mandatoryPeopleByObligation.get(o.id) ?? 0n) + cents,
		);
		spendComponents.push({
			source: "PEOPLE_PAYABLE",
			obligationId: o.id,
			principal: formatCentsToMoney(cents),
			occurredAt: at.toISOString(),
		});
	}

	return {
		targetCents,
		targetRevisionId: cfg.id,
		// More refunds than spending is no cost, not an income.
		actualSpendMtdCents: spend > 0n ? spend : 0n,
		mandatoryPersonalByEvent,
		mandatoryPeopleByObligation,
		spendComponents,
		currency: cfg.currency,
	};
}

// ============================================================================
// Cross-waterfall overlap (section 4) -- the same MANDATORY economic item must
// NEVER be recognised in BOTH currentObligations and basicLivingFunding.
// Only subtract an overlap that EXACT source identity proves (never dates/amounts).
// ============================================================================

const PARTIAL_CARRY_IN_OVERLAP_REASON =
	"PARTIAL_CARRY_IN_CATEGORY_ALLOCATION_UNRESOLVED";

function computeBasicLivingOverlapCents(
	basicLiving: BasicLivingResult,
	obligations: CurrentObligationsResult,
): { overlapCents: bigint; detail: Array<Record<string, unknown>> } {
	let overlap = 0n;
	const detail: Array<Record<string, unknown>> = [];
	const remainingMandatoryByEvent = new Map(
		basicLiving.mandatoryPersonalByEvent,
	);

	for (const st of obligations.recognizedStatements) {
		// CASE B -- fully pre-funded by the reserve; nothing recognised in
		// currentObligations, so no overlap.
		if (st.burdenCents <= 0n) continue;

		// Exact current-period MANDATORY overlap candidate amount, matched only by
		// exact purchase-event identity.
		let m = 0n;
		const events: string[] = [];
		for (const c of st.personalPurchaseComponents) {
			const mand = remainingMandatoryByEvent.get(c.purchaseEventId) ?? 0n;
			if (mand <= 0n) continue;
			const take = c.personalCents < mand ? c.personalCents : mand;
			m += take;
			remainingMandatoryByEvent.set(c.purchaseEventId, mand - take);
			events.push(c.purchaseEventId);
		}
		// The rest of the personal share (non-mandatory purchase components,
		// adjustments, mandatory purchases outside the MTD window, ...).
		const nonMandatoryCents =
			st.personalShareCents - m > 0n ? st.personalShareCents - m : 0n;

		let stmtOverlap: bigint;
		let overlapBasis: string;
		if (st.carryInFundedCents === 0n) {
			// CASE A -- no carry-in; the whole personal burden is fresh income, so
			// the mandatory overlap is `m`, less what a refund line took off.
			stmtOverlap = m < st.burdenCents ? m : st.burdenCents;
			overlapBasis = "A_NO_CARRY_IN";
		} else if (m === 0n) {
			// CASE D with no mandatory candidates -- exact zero.
			stmtOverlap = 0n;
			overlapBasis = "D_NO_MANDATORY_CANDIDATE";
		} else if (nonMandatoryCents === 0n) {
			// CASE D where the ENTIRE personal share is the MTD-mandatory
			// population: however the pre-period carry-in is allocated, the fresh
			// burden is 100% mandatory, so overlap == burden (== m - carryIn),
			// invariant to allocation.
			stmtOverlap = st.burdenCents;
			overlapBasis = "D_ALL_PERSONAL_ALL_MANDATORY";
		} else {
			// CASE D, mandatory MIXED with other personal spend under a partial
			// carry-in: stored truth does not prove which the carry-in funded.
			failClosed(
				`credit-card statement ${st.statementId}: a partial pre-period reserve carry-in of ${st.carryInFundedCents} kurus funds an all-personal statement whose personal share ${st.personalShareCents} mixes MTD-mandatory ${m} and other ${nonMandatoryCents} spend; the category allocation of the carry-in is not authoritative (${PARTIAL_CARRY_IN_OVERLAP_REASON})`,
			);
		}

		detail.push({
			statementId: st.statementId,
			personalShare: formatCentsToMoney(st.personalShareCents),
			carryInFunded: formatCentsToMoney(st.carryInFundedCents),
			mtdMandatoryCandidate: formatCentsToMoney(m),
			nonMandatoryOrUnmatched: formatCentsToMoney(nonMandatoryCents),
			overlapBasis,
			overlapRecognized: formatCentsToMoney(stmtOverlap),
			events,
		});
		overlap += stmtOverlap;
	}

	for (const [
		oblId,
		contribCents,
	] of obligations.recognizedPeopleByObligation) {
		const mand = basicLiving.mandatoryPeopleByObligation.get(oblId) ?? 0n;
		if (mand <= 0n || contribCents <= 0n) continue;
		const o = mand < contribCents ? mand : contribCents;
		overlap += o;
		detail.push({
			obligationId: oblId,
			mandatoryPrincipal: formatCentsToMoney(mand),
			recognizedInCurrentObligations: formatCentsToMoney(contribCents),
			overlapRecognized: formatCentsToMoney(o),
		});
	}

	return { overlapCents: overlap, detail };
}

// ============================================================================
// INPUT: currentObligations (section 3) -- ONE-COUNT
// ============================================================================

interface RecognizedStatement {
	statementId: string;
	/** total PERSONAL component amount of the statement (kurus). */
	personalShareCents: bigint;
	carryInFundedCents: bigint;
	burdenCents: bigint;
	/**
	 * A_NO_CARRY_IN       -- burden == personal; each personal purchase component
	 *                        is EXACTLY inside currentObligations.
	 * B_FULLY_PREFUNDED   -- burden 0; NONE of the components are in
	 *                        currentObligations (all pre-period reserve funded).
	 * C_PARTIAL_ALL_PERSONAL -- burden = personal - carryIn spread across
	 *                        components; per-component overlap is AMBIGUOUS.
	 */
	carryInCase: "A_NO_CARRY_IN" | "B_FULLY_PREFUNDED" | "C_PARTIAL_ALL_PERSONAL";
	personalPurchaseComponents: Array<{
		purchaseEventId: string;
		personalCents: bigint;
	}>;
}

interface CurrentObligationsResult {
	cents: bigint;
	creditCardStatements: Array<Record<string, unknown>>;
	peoplePayable: Array<Record<string, unknown>>;
	unresolvedPayables: Array<Record<string, unknown>>;
	recognizedStatements: RecognizedStatement[];
	recognizedPeopleByObligation: Map<string, bigint>;
}

/**
 * Authoritative instant a statement became PAID -- from the append-only PAY
 * statement revision (preferring its linked payment event). Never inferred.
 */
async function statementPaidInstant(
	db: DatabaseOrTransaction,
	statementId: string,
	asOf: Date,
): Promise<Date | null> {
	const payRevs = await db
		.select({
			revisionNo: creditCardStatementRevisions.revisionNo,
			occurredAt: creditCardStatementRevisions.occurredAt,
			paymentEventId: creditCardStatementRevisions.paymentEventId,
		})
		.from(creditCardStatementRevisions)
		.where(
			and(
				eq(creditCardStatementRevisions.statementId, statementId),
				eq(creditCardStatementRevisions.operation, "PAY"),
			),
		);
	// The PAY revision effective at asOf -- with PAY -> REOPEN -> PAY, each asOf
	// observes only the PAY event that had happened by that instant.
	const payRev = effectiveRevisionAsOf(payRevs, asOf);
	if (!payRev) return null;
	if (payRev.paymentEventId) {
		const [pe] = await db
			.select({ occurredAt: creditCardStatementPaymentEvents.occurredAt })
			.from(creditCardStatementPaymentEvents)
			.where(eq(creditCardStatementPaymentEvents.id, payRev.paymentEventId))
			.limit(1);
		if (pe) return asDate(pe.occurredAt);
	}
	return asDate(payRev.occurredAt);
}

async function resolveCurrentObligations(
	db: DatabaseOrTransaction,
	userId: string,
	periodMonth: string,
	win: ResolverWindow,
): Promise<CurrentObligationsResult> {
	const periodStart = win.periodStart;
	const lastDay = lastCalendarDayOfMonth(periodMonth);
	let total = 0n;
	const ccEvidence: Array<Record<string, unknown>> = [];
	const peopleEvidence: Array<Record<string, unknown>> = [];
	const unresolved: Array<Record<string, unknown>> = [];
	const recognizedStatements: RecognizedStatement[] = [];
	const recognizedPeopleByObligation = new Map<string, bigint>();

	// ---- A. Credit-card personal current/due/overdue burden (TRUE one-count) ----
	const cards = await db
		.select({ id: creditCards.id })
		.from(creditCards)
		.where(eq(creditCards.userId, userId));
	for (const card of cards) {
		const stmts = await db
			.select({
				id: creditCardStatements.id,
				reserveBucketId: creditCardStatements.midasReserveBucketId,
			})
			.from(creditCardStatements)
			.where(
				and(
					eq(creditCardStatements.userId, userId),
					eq(creditCardStatements.creditCardId, card.id),
				),
			);
		for (const s of stmts) {
			// The statement lifecycle STATE effective at asOf -- e.g. OPEN -> PAY
			// Sep 10 -> REOPEN Sep 20 is PAID at asOf Sep 15 and OPEN at asOf Sep 25.
			const stmtRevs = await db
				.select({
					revisionNo: creditCardStatementRevisions.revisionNo,
					status: creditCardStatementRevisions.status,
					statementAmount: creditCardStatementRevisions.statementAmount,
					dueDate: creditCardStatementRevisions.dueDate,
					occurredAt: creditCardStatementRevisions.occurredAt,
				})
				.from(creditCardStatementRevisions)
				.where(eq(creditCardStatementRevisions.statementId, s.id));
			const rev = effectiveRevisionAsOf(stmtRevs, win.asOf);
			if (!rev || rev.status === "VOID") continue;

			// Period recognition -- the defect was recognising every non-VOID
			// statement whose dueDate <= period end, so an old PAID statement
			// reappeared every later month.
			const dueThisPeriod = !!rev.dueDate && rev.dueDate <= lastDay;
			let recognisePeriod: boolean;
			let recognitionBasis: string;
			if (rev.status === "PAID") {
				const paidAt = await statementPaidInstant(db, s.id, win.asOf);
				if (!paidAt) {
					failClosed(
						`credit-card statement ${s.id} latest status is PAID but has no authoritative PAY revision / payment event`,
					);
				}
				if (paidAt < periodStart) {
					recognisePeriod = false; // settled before this period -- history
					recognitionBasis = "PAID_BEFORE_PERIOD";
				} else if (win.inMtd(paidAt)) {
					recognisePeriod = true; // actual current-period cash commitment
					recognitionBasis = "PAID_WITHIN_PERIOD";
				} else {
					// paid after asOf -> as of this period it was still an unpaid due
					recognisePeriod = dueThisPeriod;
					recognitionBasis = "OPEN_DUE";
				}
			} else {
				// OPEN (incl. after REOPEN) -- deterministic on latest status.
				recognisePeriod = dueThisPeriod;
				recognitionBasis = "OPEN_DUE";
			}
			if (!recognisePeriod) continue;

			const recon = await getStatementReconciliationAsOf({
				db,
				userId,
				statementId: s.id,
				asOf: win.asOf,
			});
			if (recon.status !== "RECONCILED") {
				failClosed(
					`credit-card statement ${s.id} is not reconciled (status=${recon.status}${recon.staleReason ? `: ${recon.staleReason}` : ""}); its personal share cannot be authoritatively decomposed`,
				);
			}
			const stmtAmountCents = parseAggregateMoneyString(
				rev.statementAmount,
			).cents;
			// STRICT: reserve carry-in = transfers occurredAt < periodStart.
			const carryInFunded = await bucketNetCents(
				db,
				userId,
				s.reserveBucketId,
				periodStart,
				"exclusive",
			);
			if (carryInFunded < 0n) {
				failClosed(
					`credit-card statement ${s.id} reserve bucket has a negative net balance; invariant violated`,
				);
			}
			let externalCents = 0n;
			for (const v of recon.externalByPerson.values()) externalCents += v;
			const isAllPersonal = externalCents === 0n;

			let burden: bigint;
			let carryInCase: RecognizedStatement["carryInCase"];
			if (carryInFunded === 0n) {
				// A refund line can be larger than the rest; that is no obligation.
				burden = recon.personalCents > 0n ? recon.personalCents : 0n;
				carryInCase = "A_NO_CARRY_IN";
			} else if (carryInFunded >= stmtAmountCents) {
				burden = 0n;
				carryInCase = "B_FULLY_PREFUNDED";
			} else if (isAllPersonal) {
				burden =
					recon.personalCents - carryInFunded > 0n
						? recon.personalCents - carryInFunded
						: 0n;
				carryInCase = "C_PARTIAL_ALL_PERSONAL";
			} else {
				failClosed(
					`credit-card statement ${s.id}: pre-period reserve carry-in ${carryInFunded} kurus partially funds a statement with mixed PERSONAL/EXTERNAL ownership; the ownership allocation of an old reserve is not authoritative`,
				);
			}
			total += burden;

			const personalPurchaseComponents = recon.components
				.filter(
					(c) =>
						c.componentType === "PURCHASE" &&
						c.ownership === "PERSONAL" &&
						!!c.purchaseEventId,
				)
				.map((c) => ({
					purchaseEventId: c.purchaseEventId as string,
					personalCents: parseAggregateMoneyString(c.amount).cents,
				}));
			recognizedStatements.push({
				statementId: s.id,
				personalShareCents: recon.personalCents,
				carryInFundedCents: carryInFunded,
				burdenCents: burden,
				carryInCase,
				personalPurchaseComponents,
			});
			ccEvidence.push({
				statementId: s.id,
				cardId: card.id,
				dueDate: rev.dueDate,
				statementStatus: rev.status,
				recognitionBasis,
				statementAmount: rev.statementAmount,
				personalShare: formatSignedCentsToMoney(recon.personalCents),
				externalShare: formatSignedCentsToMoney(externalCents),
				reserveCarryInFundedBeforePeriod: formatCentsToMoney(carryInFunded),
				carryInCase,
				recognizedPersonalBurden: formatCentsToMoney(burden),
				reconciliationRevisionNo: recon.revisionNo,
			});
		}
	}

	// ---- B. People PAYABLE current/due/overdue (one-count) ----
	const payables = await db
		.select({ id: personObligations.id, personId: personObligations.personId })
		.from(personObligations)
		.where(
			and(
				eq(personObligations.userId, userId),
				eq(personObligations.direction, "PAYABLE"),
			),
		);
	for (const o of payables) {
		// Obligation STATE effective at asOf -- a later UPDATE/VOID must not
		// rewrite a prior checkpoint's currentObligations.
		const oblRevs = await db
			.select({
				revisionNo: personObligationRevisions.revisionNo,
				operation: personObligationRevisions.operation,
				principal: personObligationRevisions.principalAmount,
				dueDate: personObligationRevisions.dueDate,
				occurredAt: personObligationRevisions.occurredAt,
			})
			.from(personObligationRevisions)
			.where(eq(personObligationRevisions.obligationId, o.id));
		const rev = effectiveRevisionAsOf(oblRevs, win.asOf);
		if (!rev || rev.operation === "VOID") continue;
		const principalCents = parseAggregateMoneyString(rev.principal).cents;

		const settlements = await db
			.select({ id: personSettlements.id })
			.from(personSettlements)
			.where(eq(personSettlements.obligationId, o.id));
		let settledToDate = 0n;
		let settledInPeriod = 0n;
		for (const st of settlements) {
			const srRevs = await db
				.select({
					revisionNo: personSettlementRevisions.revisionNo,
					operation: personSettlementRevisions.operation,
					applied: personSettlementRevisions.appliedAmount,
					occurredAt: personSettlementRevisions.occurredAt,
				})
				.from(personSettlementRevisions)
				.where(eq(personSettlementRevisions.settlementId, st.id));
			const sr = effectiveRevisionAsOf(srRevs, win.asOf);
			if (!sr || sr.operation === "VOID") continue;
			const appliedCents = parseAggregateMoneyString(sr.applied).cents;
			settledToDate += appliedCents;
			const at = asDate(sr.occurredAt);
			if (win.inMtd(at)) settledInPeriod += appliedCents;
		}
		const remainingCents =
			principalCents - settledToDate > 0n ? principalCents - settledToDate : 0n;

		if (!rev.dueDate) {
			if (remainingCents > 0n) {
				unresolved.push({
					obligationId: o.id,
					personId: o.personId,
					remainingPrincipal: formatCentsToMoney(remainingCents),
					reason: "PAYABLE_WITHOUT_DUE_DATE",
				});
			}
			total += settledInPeriod;
			if (settledInPeriod > 0n) {
				recognizedPeopleByObligation.set(o.id, settledInPeriod);
				peopleEvidence.push({
					obligationId: o.id,
					personId: o.personId,
					dueDate: null,
					recognizedBurden: formatCentsToMoney(settledInPeriod),
					basis: "PERIOD_SETTLED_ONLY",
				});
			}
			continue;
		}

		const isCurrentDueOverdue = rev.dueDate <= lastDay;
		const contribution = isCurrentDueOverdue
			? remainingCents + settledInPeriod
			: settledInPeriod;
		total += contribution;
		if (contribution > 0n) {
			recognizedPeopleByObligation.set(o.id, contribution);
			peopleEvidence.push({
				obligationId: o.id,
				personId: o.personId,
				dueDate: rev.dueDate,
				principal: formatCentsToMoney(principalCents),
				remainingPrincipal: formatCentsToMoney(remainingCents),
				periodSettledPrincipal: formatCentsToMoney(settledInPeriod),
				recognizedBurden: formatCentsToMoney(contribution),
				basis: isCurrentDueOverdue
					? "REMAINING_DUE_PLUS_PERIOD_SETTLED"
					: "PERIOD_SETTLED_ONLY",
			});
		}
	}

	return {
		cents: total,
		creditCardStatements: ccEvidence,
		peoplePayable: peopleEvidence,
		unresolvedPayables: unresolved,
		recognizedStatements,
		recognizedPeopleByObligation,
	};
}

// ============================================================================
// currentObligations <-> source overlap (Checkpoint 5B surplus-use waterfall
// double-count protection). Exact per-source identity overlap only.
// ============================================================================

export interface CurrentObligationsOverlap {
	/**
	 * purchaseEventId -> personal cents of that purchase EXACTLY recognized
	 * inside `currentObligations` (only carry-in case A statements, where the
	 * recognized burden equals the personal share so each component's personal
	 * cents is fully covered).
	 */
	purchasePersonalCoveredCents: Map<string, bigint>;
	/** obligationId -> recognized People PAYABLE burden inside currentObligations. */
	peoplePayableCoveredCents: Map<string, bigint>;
	/**
	 * purchaseEventIds whose per-component overlap with currentObligations is
	 * ambiguous (a partial pre-period reserve carry-in funds the statement, so
	 * the covered portion cannot be attributed to individual purchase
	 * components without an implicit ordering). A surplus-use candidate that
	 * appears here forces `availableToAllocateNow` unavailable for exactness.
	 */
	ambiguousPurchaseEventIds: string[];
}

export async function resolveBudgetV2CurrentObligationsOverlap(params: {
	db: DatabaseOrTransaction;
	userId: string;
	periodMonth: string;
	asOf: Date;
	previousCheckpointAt?: Date | undefined;
}): Promise<CurrentObligationsOverlap> {
	const userId = normalizeUuid(params.userId, "userId");
	const periodMonth = validateBudgetPeriodMonth(params.periodMonth);
	const asOf =
		params.asOf instanceof Date && !Number.isNaN(params.asOf.getTime())
			? params.asOf
			: new Date();
	const win = buildResolverWindow(
		periodMonth,
		asOf,
		params.previousCheckpointAt,
	);
	const obligations = await resolveCurrentObligations(
		params.db,
		userId,
		periodMonth,
		win,
	);

	const purchasePersonalCoveredCents = new Map<string, bigint>();
	const ambiguous = new Set<string>();
	for (const st of obligations.recognizedStatements) {
		if (st.carryInCase === "A_NO_CARRY_IN") {
			for (const c of st.personalPurchaseComponents) {
				purchasePersonalCoveredCents.set(
					c.purchaseEventId,
					(purchasePersonalCoveredCents.get(c.purchaseEventId) ?? 0n) +
						c.personalCents,
				);
			}
		} else if (st.carryInCase === "C_PARTIAL_ALL_PERSONAL") {
			for (const c of st.personalPurchaseComponents) {
				ambiguous.add(c.purchaseEventId);
			}
		}
		// B_FULLY_PREFUNDED: nothing is inside currentObligations -> covered 0.
	}

	return {
		purchasePersonalCoveredCents,
		peoplePayableCoveredCents: new Map(
			obligations.recognizedPeopleByObligation,
		),
		ambiguousPurchaseEventIds: [...ambiguous],
	};
}

// ============================================================================
// Orchestration
// ============================================================================

export async function resolveBudgetV2LiveSnapshot(
	params: ResolveBudgetV2LiveParams,
): Promise<BudgetV2LiveResolution> {
	const { db } = params;
	const userId = normalizeUuid(params.userId, "userId");
	const periodMonth = validateBudgetPeriodMonth(params.periodMonth);
	const asOf =
		params.asOf instanceof Date && !Number.isNaN(params.asOf.getTime())
			? params.asOf
			: new Date();

	const periodStart = new Date(`${periodMonth}T00:00:00+03:00`);
	const periodEnd = firstDayOfNextMonthIstanbulUtc(periodMonth);
	if (asOf < periodStart) {
		failClosed(
			`asOf ${asOf.toISOString()} precedes the start of period ${periodMonth}`,
		);
	}

	// section 3 -- validate an explicit previous checkpoint before building the
	// window (never silently swap or clamp).
	const prevRaw = params.previousCheckpointAt;
	if (prevRaw instanceof Date) {
		if (Number.isNaN(prevRaw.getTime())) {
			throw new BudgetError(
				"BUDGET_INVALID_INPUT",
				"previousCheckpointAt is not a valid Date",
			);
		}
		if (prevRaw >= asOf) {
			throw new BudgetError(
				"BUDGET_INVALID_INPUT",
				`previousCheckpointAt ${prevRaw.toISOString()} is not before the current checkpoint ${asOf.toISOString()}`,
			);
		}
		if (prevRaw >= periodEnd) {
			throw new BudgetError(
				"BUDGET_INVALID_INPUT",
				`previousCheckpointAt ${prevRaw.toISOString()} is at or after the end of period ${periodMonth}; the interval would be empty`,
			);
		}
	}

	const win = buildResolverWindow(periodMonth, asOf, prevRaw ?? undefined);
	const windowStart = win.periodStart;
	const windowEnd = win.upperLabel;
	const intervalStart = win.intervalStart;
	const intervalEnd = win.upperLabel;

	const goals = await loadGoalStates(db, userId, asOf);
	const income = await resolveRealizedIncome(db, userId, win);
	const emergency = await resolveEmergencyFund(db, userId, asOf);
	const mobility = await resolveMobilityBalance(db, userId, goals, asOf);
	const dateBound = await resolveDateBoundNecessary(
		db,
		userId,
		goals,
		periodMonth,
		periodStart,
		asOf,
	);
	const basicLiving = await resolveBasicLiving(db, userId, periodMonth, win);
	const obligations = await resolveCurrentObligations(
		db,
		userId,
		periodMonth,
		win,
	);

	// section 4 -- basicLivingFunding after removing the exact overlap with items
	// already recognised in currentObligations (one-count across the waterfall).
	const grossBasicLivingNeedCents =
		basicLiving.actualSpendMtdCents > basicLiving.targetCents
			? basicLiving.actualSpendMtdCents
			: basicLiving.targetCents;
	const {
		overlapCents: basicLivingOverlapCents,
		detail: basicLivingOverlapDetail,
	} = computeBasicLivingOverlapCents(basicLiving, obligations);
	const basicLivingFundingCents =
		grossBasicLivingNeedCents - basicLivingOverlapCents > 0n
			? grossBasicLivingNeedCents - basicLivingOverlapCents
			: 0n;

	const inputs: PersonalBudgetV2Inputs = {
		realizedIncome: formatCentsToMoney(income.cents),
		currentObligations: formatCentsToMoney(obligations.cents),
		basicLivingFunding: formatCentsToMoney(basicLivingFundingCents),
		dateBoundNecessaryPurchaseFunding: formatCentsToMoney(dateBound.cents),
		coreEmergencyFundBalance: formatCentsToMoney(emergency.balanceCents),
		mobilityBalance: formatCentsToMoney(mobility.cents),
	};

	const policyResult = allocatePersonalBudgetV2(inputs);

	const evidenceSnapshot: Record<string, unknown> = {
		schemaVersion: "budget-v2-live-resolution-v1",
		asOf: asOf.toISOString(),
		periodMonth,
		window: { start: windowStart.toISOString(), end: windowEnd.toISOString() },
		income: {
			realizedIncome: inputs.realizedIncome,
			regular: formatCentsToMoney(income.regularCents),
			extra: formatCentsToMoney(income.extraCents),
			plannedFamilyGift: formatCentsToMoney(income.plannedFamilyGiftCents),
			deficitFamilySupport: formatCentsToMoney(
				income.deficitFamilySupportCents,
			),
			receipts: income.receiptEvidence,
		},
		obligations: {
			currentObligations: inputs.currentObligations,
			creditCardStatements: obligations.creditCardStatements,
			peoplePayable: obligations.peoplePayable,
			unresolvedPayables: obligations.unresolvedPayables,
		},
		basicLiving: {
			basicLivingTarget: formatCentsToMoney(basicLiving.targetCents),
			basicLivingTargetRevisionId: basicLiving.targetRevisionId,
			actualPersonalMandatorySpendMTD: formatCentsToMoney(
				basicLiving.actualSpendMtdCents,
			),
			grossBasicLivingNeed: formatCentsToMoney(grossBasicLivingNeedCents),
			basicLivingOverlapWithCurrentObligations: formatCentsToMoney(
				basicLivingOverlapCents,
			),
			basicLivingOverlapDetail,
			basicLivingFunding: inputs.basicLivingFunding,
			formula:
				"max(max(approvedTarget, actualPersonalMandatorySpendMTD) - basicLivingOverlapWithCurrentObligations, 0)",
			spendComponents: basicLiving.spendComponents,
		},
		necessaryPurchases: {
			dateBoundNecessaryPurchaseFunding:
				inputs.dateBoundNecessaryPurchaseFunding,
			perGoal: dateBound.perGoal,
			overdueGoalIds: dateBound.overdue,
		},
		emergencyFund: {
			bucketId: emergency.bucketId,
			balance: inputs.coreEmergencyFundBalance,
			target: CORE_EMERGENCY_FUND_TARGET,
			gap: formatCentsToMoney(emergency.gapCents),
		},
		mobility: {
			mobilityBalance: inputs.mobilityBalance,
			goals: mobility.goalEvidence,
		},
		checkpointContext: {
			intervalStart: intervalStart.toISOString(),
			intervalEnd: intervalEnd.toISOString(),
			previousCheckpointProvided: params.previousCheckpointAt instanceof Date,
		},
	};

	const checkpointAnalysis: Record<string, unknown> = {
		intervalStart: intervalStart.toISOString(),
		intervalEnd: intervalEnd.toISOString(),
		income: {
			realizedIncomeMTD: inputs.realizedIncome,
			regular: formatCentsToMoney(income.regularCents),
			extra: formatCentsToMoney(income.extraCents),
			plannedFamilyGift: formatCentsToMoney(income.plannedFamilyGiftCents),
			deficitFamilySupport: {
				amount: formatCentsToMoney(income.deficitFamilySupportCents),
				note: "post-deficit funding source; NOT part of realizedIncome",
			},
			receipts: income.receiptEvidence,
		},
		creditCards: {
			note: "per-statement personal / external decomposition is taken only from sealed statement reconciliations; an unreconciled current/due statement fails the resolver closed",
			currentDueOrOverdueStatements: obligations.creditCardStatements,
		},
		spending: {
			actualPersonalMandatorySpendMTD: formatCentsToMoney(
				basicLiving.actualSpendMtdCents,
			),
			basicLivingSpendComponents: basicLiving.spendComponents,
			note: "discretionary / food split analytics require category aggregation this resolver does not yet perform; omitted rather than estimated",
		},
		peopleFamily: {
			peoplePayableDueOrOverdue: obligations.peoplePayable,
			unresolvedPayables: obligations.unresolvedPayables,
		},
		budgetInputs: {
			basicLivingTarget: formatCentsToMoney(basicLiving.targetCents),
			actualPersonalMandatorySpendMTD: formatCentsToMoney(
				basicLiving.actualSpendMtdCents,
			),
			grossBasicLivingNeed: formatCentsToMoney(grossBasicLivingNeedCents),
			basicLivingOverlapWithCurrentObligations: formatCentsToMoney(
				basicLivingOverlapCents,
			),
			basicLivingFunding: inputs.basicLivingFunding,
			dateBoundNecessaryPurchaseFunding:
				inputs.dateBoundNecessaryPurchaseFunding,
			emergencyFundBalance: inputs.coreEmergencyFundBalance,
			emergencyGap: formatCentsToMoney(emergency.gapCents),
			mobilityBalance: inputs.mobilityBalance,
			currentObligations: inputs.currentObligations,
		},
		policyOutput: {
			deficit: policyResult.outputs.deficit.amount,
			emergencyCatchUp: policyResult.outputs.emergencyCatchUp.amount,
			trueSurplus: policyResult.outputs.trueSurplus.amount,
			mobilityAllocation: policyResult.outputs.mobilityAllocation.amount,
			longTermInvestment: policyResult.outputs.longTermInvestment.amount,
			discretionaryAllocation:
				policyResult.outputs.discretionaryAllocation.amount,
		},
	};

	return {
		asOf: asOf.toISOString(),
		periodMonth,
		inputs,
		policyResult,
		evidenceSnapshot,
		checkpointAnalysis,
		availableToAllocateNow: {
			available: false,
			reason: "SURPLUS_USE_ATTRIBUTION_UNSUPPORTED",
			supported: {
				trueSurplus: policyResult.outputs.trueSurplus.amount,
				actualMobilityBucketBalances: mobility.goalEvidence,
				note: "exact attribution of realized discretionary / Mobility / Long-Term / sweep spend against the projected trueSurplus split is not derivable from stored accounting truth; no TL figure is produced",
			},
		},
	};
}

// ============================================================================
// Section 11 -- historical-replay-first entrypoint
// ============================================================================

export interface ResolveForWriteResult {
	source: "REPLAY" | "LIVE";
	periodMonth: string;
	snapshot: {
		inputs: PersonalBudgetV2Inputs;
		evidenceSnapshot: Record<string, unknown>;
	};
	resolution?: BudgetV2LiveResolution;
}

function inputsFromStoredRevision(
	rev: typeof monthlyBudgetV2PlanRevisions.$inferSelect,
): PersonalBudgetV2Inputs {
	return {
		realizedIncome: rev.realizedIncomeAmount,
		currentObligations: rev.currentObligationsAmount,
		basicLivingFunding: rev.basicLivingFundingAmount,
		dateBoundNecessaryPurchaseFunding:
			rev.dateBoundNecessaryPurchaseFundingAmount,
		coreEmergencyFundBalance: rev.coreEmergencyFundBalanceAmount,
		mobilityBalance: rev.mobilityBalanceAmount,
	};
}

export async function resolveBudgetV2SnapshotForWrite(params: {
	db: DatabaseOrTransaction;
	userId: string;
	periodMonth: string;
	idempotencyKey: string;
	asOf?: Date | undefined;
	previousCheckpointAt?: Date | undefined;
}): Promise<ResolveForWriteResult> {
	const { db } = params;
	const userId = normalizeUuid(params.userId, "userId");
	const periodMonth = validateBudgetPeriodMonth(params.periodMonth);
	const idempotencyKey = params.idempotencyKey?.trim();
	if (!idempotencyKey) {
		throw new BudgetError("BUDGET_INVALID_INPUT", "idempotencyKey is required");
	}

	// 1. Stored CREATION revision by this key -> replay, no live recompute.
	const [canon] = await db
		.select()
		.from(canonicalTransactions)
		.where(
			and(
				eq(canonicalTransactions.userId, userId),
				eq(canonicalTransactions.creationIdempotencyKey, idempotencyKey),
			),
		)
		.limit(1);
	if (canon) {
		if (canon.kind !== "MONTHLY_BUDGET_PLAN_V2") {
			throw new BudgetError(
				"BUDGET_IDEMPOTENCY_CONFLICT",
				`idempotency key "${idempotencyKey}" already used for kind "${canon.kind}"`,
			);
		}
		const [plan] = await db
			.select()
			.from(monthlyBudgetV2Plans)
			.where(eq(monthlyBudgetV2Plans.canonicalTransactionId, canon.id))
			.limit(1);
		const [rev1] = plan
			? await db
					.select()
					.from(monthlyBudgetV2PlanRevisions)
					.where(
						and(
							eq(monthlyBudgetV2PlanRevisions.budgetPlanId, plan.id),
							eq(monthlyBudgetV2PlanRevisions.revisionNo, 1),
						),
					)
					.limit(1)
			: [];
		if (!plan || !rev1) {
			throw new BudgetError(
				"BUDGET_INVALID_STATE",
				"stored V2 creation exists but plan/revision #1 is missing",
			);
		}
		if (plan.periodMonth !== periodMonth) {
			throw new BudgetError(
				"BUDGET_IDEMPOTENCY_CONFLICT",
				`idempotency key "${idempotencyKey}" is stored for period "${plan.periodMonth}", not the requested "${periodMonth}"`,
			);
		}
		return {
			source: "REPLAY",
			periodMonth: plan.periodMonth,
			snapshot: {
				inputs: inputsFromStoredRevision(rev1),
				evidenceSnapshot: rev1.evidenceSnapshot as Record<string, unknown>,
			},
		};
	}

	// 2. Stored REFRESH (UPDATE) revision by this key -> replay. The DB
	// idempotency uniqueness is user-scoped, so scope the lookup by userId.
	const [canonRev] = await db
		.select()
		.from(transactionRevisions)
		.where(
			and(
				eq(transactionRevisions.userId, userId),
				eq(transactionRevisions.idempotencyKey, idempotencyKey),
				eq(transactionRevisions.operation, "UPDATE"),
			),
		)
		.limit(1);
	if (canonRev) {
		const [planRev] = await db
			.select()
			.from(monthlyBudgetV2PlanRevisions)
			.where(
				and(
					eq(monthlyBudgetV2PlanRevisions.canonicalRevisionId, canonRev.id),
					eq(monthlyBudgetV2PlanRevisions.userId, userId),
				),
			)
			.limit(1);
		if (planRev) {
			const [plan] = await db
				.select()
				.from(monthlyBudgetV2Plans)
				.where(eq(monthlyBudgetV2Plans.id, planRev.budgetPlanId))
				.limit(1);
			if (plan && plan.periodMonth !== periodMonth) {
				throw new BudgetError(
					"BUDGET_IDEMPOTENCY_CONFLICT",
					`refresh idempotency key "${idempotencyKey}" is stored for period "${plan.periodMonth}", not the requested "${periodMonth}"`,
				);
			}
			return {
				source: "REPLAY",
				periodMonth: plan?.periodMonth ?? periodMonth,
				snapshot: {
					inputs: inputsFromStoredRevision(planRev),
					evidenceSnapshot: planRev.evidenceSnapshot as Record<string, unknown>,
				},
			};
		}
	}

	// 3. Fresh -> live resolve.
	const resolution = await resolveBudgetV2LiveSnapshot({
		db,
		userId,
		periodMonth,
		asOf: params.asOf,
		previousCheckpointAt: params.previousCheckpointAt,
	});
	return {
		source: "LIVE",
		periodMonth,
		snapshot: {
			inputs: resolution.inputs,
			evidenceSnapshot: resolution.evidenceSnapshot,
		},
		resolution,
	};
}
