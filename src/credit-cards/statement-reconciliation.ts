import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import type { Database, DatabaseOrTransaction } from "../db/client";
import { effectiveRevisionAsOf } from "../db/effective-revision";
import { creditCardLiabilityEventRevisions } from "../db/schema/credit-card-ledger";
import {
	creditCardPurchaseSplitRevisionItems,
	creditCardPurchaseSplitRevisionSeals,
	creditCardPurchaseSplitRevisions,
	creditCardPurchaseSplits,
} from "../db/schema/credit-card-splits";
import {
	CC_STATEMENT_RECON_ADJUSTMENT_KINDS,
	CC_STATEMENT_RECON_COMPONENT_TYPES,
	CC_STATEMENT_RECON_OWNERSHIPS,
	type CcStatementReconAdjustmentKind,
	type CcStatementReconComponentType,
	type CcStatementReconOwnership,
	creditCardStatementReconciliationComponents,
	creditCardStatementReconciliationRevisions,
	creditCardStatementReconciliationSeals,
	creditCardStatementReconciliations,
} from "../db/schema/credit-card-statement-reconciliation";
import {
	creditCardStatementRevisions,
	creditCardStatements,
} from "../db/schema/credit-cards";
import { personRevisions } from "../db/schema/people";
import {
	formatCentsToMoney,
	parseAggregateMoneyString,
	parsePositiveMoneyString,
} from "../ledger/money";
import { refundedToCard, refundsOf } from "../refunds/read";
import { validateCcCanonicalUuid } from "./calendar";
import { assertNotFutureEvent } from "./clock";
import { CreditCardError } from "./errors";
import type { PurchaseCursor } from "./pagination";
import { resolveAuthoritativePurchaseSplitAsOf } from "./purchase-split-read";
import { listCreditCardPurchases } from "./purchases";
import {
	calculateStatementReconciliationRevisionFingerprint,
	type ReconciliationComponentFingerprintInput,
} from "./reconciliation-fingerprint";

/**
 * CREDIT-CARD STATEMENT RECONCILIATION SERVICE
 *
 * Turns a statement revision's `statement_amount` into an EXPLICIT, STORED,
 * kurus-exact decomposition of PURCHASE + ADJUSTMENT components, each with
 * explicit ownership (PERSONAL or a specific external person). Budget V2 uses
 * only sealed, non-stale reconciliations; everything else is fail-closed.
 *
 * `reconcileStatement`  -- CREATE (rev #1) or SUPERSEDE (rev n+1) + seal, atomically
 * `voidStatementReconciliation` -- append a terminal VOID revision
 * `getStatementReconciliation`  -- effective status + authoritative components
 * `getStatementReconciliationDraft` -- the ids a new reconciliation must name
 */

// ============================================================================
// Input / read model
// ============================================================================

export interface ReconciliationComponentInput {
	componentType: CcStatementReconComponentType;
	amount: string;
	ownership: CcStatementReconOwnership;
	personId?: string | null | undefined;
	purchaseEventId?: string | null | undefined;
	purchaseSplitRevisionId?: string | null | undefined;
	adjustmentKind?: CcStatementReconAdjustmentKind | null | undefined;
	note?: string | null | undefined;
}

export interface ReconcileStatementParams {
	db: Database;
	userId: string;
	statementId: string;
	/** MUST be the statement's current latest (non-VOID) revision id. */
	statementRevisionId: string;
	components: ReconciliationComponentInput[];
	idempotencyKey: string;
	/**
	 * OCC. Omit for the first reconciliation (CREATE); REQUIRED to supersede an
	 * existing one and must equal the current latest reconciliation revision no.
	 */
	expectedRevisionNo?: number | undefined;
	occurredAt?: Date | undefined;
}

export interface VoidStatementReconciliationParams {
	db: Database;
	userId: string;
	statementId: string;
	expectedRevisionNo: number;
	idempotencyKey: string;
	occurredAt?: Date | undefined;
}

export interface ReconciliationComponentItem {
	componentNo: number;
	componentType: CcStatementReconComponentType;
	amount: string;
	ownership: CcStatementReconOwnership;
	personId: string | null;
	purchaseEventId: string | null;
	purchaseSplitRevisionId: string | null;
	adjustmentKind: CcStatementReconAdjustmentKind | null;
	note: string | null;
}

export interface StatementReconciliationRevisionItem {
	reconciliationId: string;
	revisionId: string;
	revisionNo: number;
	operation: "CREATE" | "SUPERSEDE" | "VOID";
	statementRevisionId: string;
	reconciledStatementAmount: string;
	componentCount: number;
	sealed: boolean;
	occurredAt: string;
}

export interface ReconcileStatementResult {
	revision: StatementReconciliationRevisionItem;
	components: ReconciliationComponentItem[];
	idempotentReplay: boolean;
}

export type StatementReconciliationStatus =
	| "NONE" // no reconciliation ever created
	| "UNSEALED" // latest revision has no seal (incomplete)
	| "VOIDED" // latest reconciliation revision is a terminal VOID
	| "STATEMENT_VOID" // the statement itself is VOID -- not usable
	| "STALE" // sealed, but the statement amount changed, or the referenced
	// purchase/split evidence has since become VOID / superseded / incompatible
	| "RECONCILED"; // sealed and current

export interface StatementReconciliationView {
	statementId: string;
	status: StatementReconciliationStatus;
	revisionNo: number | null;
	statementRevisionId: string | null;
	reconciledStatementAmount: string | null;
	/** Set when status is STALE / STATEMENT_VOID -- why it is not usable. */
	staleReason: string | null;
	/** Present only when status is RECONCILED. */
	components: ReconciliationComponentItem[];
	/** kurus */
	personalCents: bigint;
	/** personId -> kurus */
	externalByPerson: Map<string, bigint>;
}

// ============================================================================
// Validation
// ============================================================================

function requireKey(idempotencyKey: string): string {
	const trimmed = idempotencyKey?.trim();
	if (!trimmed || trimmed.length > 128) {
		throw new CreditCardError(
			"CREDIT_CARD_INVALID_INPUT",
			"idempotencyKey is required and must be 1..128 chars",
		);
	}
	return trimmed;
}

function validateOptionalOccurredAt(value: Date | undefined): Date | undefined {
	if (value === undefined) return undefined;
	if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
		throw new CreditCardError(
			"CREDIT_CARD_INVALID_INPUT",
			"occurredAt must be a valid Date object",
		);
	}
	return value;
}

function validateNote(value: string | null | undefined): string | null {
	if (value === null || value === undefined) return null;
	const trimmed = value.trim();
	if (trimmed.length < 1 || trimmed.length > 500) {
		throw new CreditCardError(
			"CREDIT_CARD_INVALID_INPUT",
			"component note must be 1..500 chars",
		);
	}
	return trimmed;
}

interface NormalizedComponent {
	componentNo: number;
	componentType: CcStatementReconComponentType;
	amountNormalized: string;
	amountCents: bigint;
	ownership: CcStatementReconOwnership;
	personId: string | null;
	purchaseEventId: string | null;
	purchaseSplitRevisionId: string | null;
	adjustmentKind: CcStatementReconAdjustmentKind | null;
	note: string | null;
}

function normalizeComponents(
	raw: ReconciliationComponentInput[],
): NormalizedComponent[] {
	if (!Array.isArray(raw) || raw.length === 0) {
		throw new CreditCardError(
			"CREDIT_CARD_INVALID_INPUT",
			"at least one reconciliation component is required",
		);
	}
	return raw.map((c, i) => {
		const componentNo = i + 1;
		if (
			!(CC_STATEMENT_RECON_COMPONENT_TYPES as readonly string[]).includes(
				c.componentType,
			)
		) {
			throw new CreditCardError(
				"CREDIT_CARD_INVALID_INPUT",
				`component ${componentNo}: componentType must be one of ${CC_STATEMENT_RECON_COMPONENT_TYPES.join(", ")}`,
			);
		}
		if (
			!(CC_STATEMENT_RECON_OWNERSHIPS as readonly string[]).includes(
				c.ownership,
			)
		) {
			throw new CreditCardError(
				"CREDIT_CARD_INVALID_INPUT",
				`component ${componentNo}: ownership must be one of ${CC_STATEMENT_RECON_OWNERSHIPS.join(", ")}`,
			);
		}
		let amountCents: bigint;
		let amountNormalized: string;
		try {
			const p = parsePositiveMoneyString(c.amount);
			amountCents = p.cents;
			amountNormalized = p.normalized;
		} catch (e) {
			throw new CreditCardError(
				"CREDIT_CARD_INVALID_INPUT",
				`component ${componentNo}: amount must be a positive money string (${
					e instanceof Error ? e.message : String(e)
				})`,
			);
		}

		const personId =
			c.ownership === "EXTERNAL_PERSON"
				? validateCcCanonicalUuid(
						c.personId,
						`component ${componentNo} personId`,
					)
				: null;
		if (c.ownership === "PERSONAL" && c.personId != null) {
			throw new CreditCardError(
				"CREDIT_CARD_INVALID_INPUT",
				`component ${componentNo}: PERSONAL ownership must not carry a personId`,
			);
		}

		let purchaseEventId: string | null = null;
		let purchaseSplitRevisionId: string | null = null;
		let adjustmentKind: CcStatementReconAdjustmentKind | null = null;
		if (c.componentType === "PURCHASE") {
			purchaseEventId = validateCcCanonicalUuid(
				c.purchaseEventId,
				`component ${componentNo} purchaseEventId`,
			);
			purchaseSplitRevisionId =
				c.purchaseSplitRevisionId != null
					? validateCcCanonicalUuid(
							c.purchaseSplitRevisionId,
							`component ${componentNo} purchaseSplitRevisionId`,
						)
					: null;
			if (c.adjustmentKind != null) {
				throw new CreditCardError(
					"CREDIT_CARD_INVALID_INPUT",
					`component ${componentNo}: PURCHASE component must not carry an adjustmentKind`,
				);
			}
		} else {
			if (
				typeof c.adjustmentKind !== "string" ||
				!(CC_STATEMENT_RECON_ADJUSTMENT_KINDS as readonly string[]).includes(
					c.adjustmentKind,
				)
			) {
				throw new CreditCardError(
					"CREDIT_CARD_INVALID_INPUT",
					`component ${componentNo}: ADJUSTMENT component requires adjustmentKind in ${CC_STATEMENT_RECON_ADJUSTMENT_KINDS.join(", ")}`,
				);
			}
			adjustmentKind = c.adjustmentKind;
			if (c.purchaseEventId != null || c.purchaseSplitRevisionId != null) {
				throw new CreditCardError(
					"CREDIT_CARD_INVALID_INPUT",
					`component ${componentNo}: ADJUSTMENT component must not carry purchase references`,
				);
			}
		}

		return {
			componentNo,
			componentType: c.componentType,
			amountNormalized,
			amountCents,
			ownership: c.ownership,
			personId,
			purchaseEventId,
			purchaseSplitRevisionId,
			adjustmentKind,
			note: validateNote(c.note),
		};
	});
}

// ============================================================================
// Internal helpers
// ============================================================================

async function latestStatementRevision(
	tx: Database,
	statementId: string,
): Promise<typeof creditCardStatementRevisions.$inferSelect | undefined> {
	const [row] = await tx
		.select()
		.from(creditCardStatementRevisions)
		.where(eq(creditCardStatementRevisions.statementId, statementId))
		.orderBy(desc(creditCardStatementRevisions.revisionNo))
		.limit(1);
	return row;
}

async function latestReconRevision(
	tx: Database,
	reconciliationId: string,
): Promise<
	typeof creditCardStatementReconciliationRevisions.$inferSelect | undefined
> {
	const [row] = await tx
		.select()
		.from(creditCardStatementReconciliationRevisions)
		.where(
			eq(
				creditCardStatementReconciliationRevisions.reconciliationId,
				reconciliationId,
			),
		)
		.orderBy(desc(creditCardStatementReconciliationRevisions.revisionNo))
		.limit(1);
	return row;
}

async function findReconRevisionByIdempotencyKey(
	tx: Database,
	userId: string,
	idempotencyKey: string,
): Promise<
	typeof creditCardStatementReconciliationRevisions.$inferSelect | undefined
> {
	const [row] = await tx
		.select()
		.from(creditCardStatementReconciliationRevisions)
		.where(
			and(
				eq(creditCardStatementReconciliationRevisions.userId, userId),
				eq(
					creditCardStatementReconciliationRevisions.idempotencyKey,
					idempotencyKey,
				),
			),
		)
		.limit(1);
	return row;
}

async function componentsFor(
	tx: DatabaseOrTransaction,
	reconciliationRevisionId: string,
): Promise<ReconciliationComponentItem[]> {
	const rows = await tx
		.select()
		.from(creditCardStatementReconciliationComponents)
		.where(
			eq(
				creditCardStatementReconciliationComponents.reconciliationRevisionId,
				reconciliationRevisionId,
			),
		)
		.orderBy(creditCardStatementReconciliationComponents.componentNo);
	return rows.map((r) => ({
		componentNo: r.componentNo,
		componentType: r.componentType as CcStatementReconComponentType,
		amount: r.amount,
		ownership: r.ownership as CcStatementReconOwnership,
		personId: r.personId,
		purchaseEventId: r.purchaseEventId,
		purchaseSplitRevisionId: r.purchaseSplitRevisionId,
		adjustmentKind: r.adjustmentKind as CcStatementReconAdjustmentKind | null,
		note: r.note,
	}));
}

async function isSealed(
	tx: DatabaseOrTransaction,
	reconciliationRevisionId: string,
): Promise<boolean> {
	const [row] = await tx
		.select({
			id: creditCardStatementReconciliationSeals.reconciliationRevisionId,
		})
		.from(creditCardStatementReconciliationSeals)
		.where(
			eq(
				creditCardStatementReconciliationSeals.reconciliationRevisionId,
				reconciliationRevisionId,
			),
		)
		.limit(1);
	return Boolean(row);
}

function toRevisionItem(
	row: typeof creditCardStatementReconciliationRevisions.$inferSelect,
	sealed: boolean,
): StatementReconciliationRevisionItem {
	return {
		reconciliationId: row.reconciliationId,
		revisionId: row.id,
		revisionNo: row.revisionNo,
		operation: row.operation as "CREATE" | "SUPERSEDE" | "VOID",
		statementRevisionId: row.statementRevisionId,
		reconciledStatementAmount: row.reconciledStatementAmount,
		componentCount: row.componentCount,
		sealed,
		occurredAt: row.occurredAt.toISOString(),
	};
}

function fpComponents(
	comps: NormalizedComponent[],
): ReconciliationComponentFingerprintInput[] {
	return comps.map((c) => ({
		componentNo: c.componentNo,
		componentType: c.componentType,
		amount: c.amountNormalized,
		ownership: c.ownership,
		personId: c.personId,
		purchaseEventId: c.purchaseEventId,
		purchaseSplitRevisionId: c.purchaseSplitRevisionId,
		adjustmentKind: c.adjustmentKind,
		note: c.note,
	}));
}

// ============================================================================
// Purchase / split integrity (section 6)
// ============================================================================

interface ActiveSplitInfo {
	splitRevisionId: string;
	userShareCents: bigint;
	sealed: boolean;
	/** personId -> kurus */
	participantShares: Map<string, bigint>;
}

/**
 * The authoritative ACTIVE split for a purchase = its split anchor's latest
 * non-VOID revision. Returns null when the purchase has no split, or its latest
 * split revision is VOID (i.e. the purchase is currently unsplit / 100% user).
 */
async function activeSplitForPurchase(
	db: Database,
	purchaseEventId: string,
): Promise<ActiveSplitInfo | null> {
	const [split] = await db
		.select({ id: creditCardPurchaseSplits.id })
		.from(creditCardPurchaseSplits)
		.where(eq(creditCardPurchaseSplits.purchaseEventId, purchaseEventId))
		.limit(1);
	if (!split) return null;
	const [rev] = await db
		.select({
			id: creditCardPurchaseSplitRevisions.id,
			operation: creditCardPurchaseSplitRevisions.operation,
			userShare: creditCardPurchaseSplitRevisions.userShareAmount,
		})
		.from(creditCardPurchaseSplitRevisions)
		.where(eq(creditCardPurchaseSplitRevisions.splitId, split.id))
		.orderBy(desc(creditCardPurchaseSplitRevisions.revisionNo))
		.limit(1);
	if (!rev || rev.operation === "VOID") return null;
	const [seal] = await db
		.select({
			id: creditCardPurchaseSplitRevisionSeals.splitRevisionId,
		})
		.from(creditCardPurchaseSplitRevisionSeals)
		.where(eq(creditCardPurchaseSplitRevisionSeals.splitRevisionId, rev.id))
		.limit(1);
	const items = await db
		.select({
			personId: creditCardPurchaseSplitRevisionItems.personId,
			share: creditCardPurchaseSplitRevisionItems.shareAmount,
		})
		.from(creditCardPurchaseSplitRevisionItems)
		.where(eq(creditCardPurchaseSplitRevisionItems.splitRevisionId, rev.id));
	return {
		splitRevisionId: rev.id,
		userShareCents: parseAggregateMoneyString(rev.userShare).cents,
		sealed: Boolean(seal),
		participantShares: new Map(
			items.map((i) => [i.personId, parseAggregateMoneyString(i.share).cents]),
		),
	};
}

/** Write-time: a new PURCHASE component must not contradict split truth. */
async function assertPurchaseComponentSplitConsistency(
	db: Database,
	c: NormalizedComponent,
): Promise<void> {
	if (c.componentType !== "PURCHASE" || !c.purchaseEventId) return;
	const active = await activeSplitForPurchase(db, c.purchaseEventId);
	const fail = (msg: string): never => {
		throw new CreditCardError(
			"CREDIT_CARD_STATEMENT_RECONCILIATION_CONFLICT",
			`component ${c.componentNo}: ${msg}`,
		);
	};
	if (!active) {
		if (c.ownership !== "PERSONAL") {
			fail(
				`purchase ${c.purchaseEventId} has no active split; PURCHASE component ownership must be PERSONAL`,
			);
		}
		if (c.purchaseSplitRevisionId) {
			fail(
				`purchase ${c.purchaseEventId} has no active split; purchaseSplitRevisionId must be null`,
			);
		}
		return;
	}
	if (c.purchaseSplitRevisionId !== active.splitRevisionId) {
		fail(
			`purchaseSplitRevisionId must be the active split revision "${active.splitRevisionId}" for purchase ${c.purchaseEventId}`,
		);
	}
	if (!active.sealed) {
		fail(`active split revision "${active.splitRevisionId}" is not sealed`);
	}
	if (c.ownership === "EXTERNAL_PERSON") {
		if (!c.personId || !active.participantShares.has(c.personId)) {
			fail(
				`personId ${c.personId} is not a participant of split revision "${active.splitRevisionId}"`,
			);
		}
	} else if (active.userShareCents <= 0n) {
		fail(
			`split revision "${active.splitRevisionId}" has zero user share; PERSONAL ownership is incompatible`,
		);
	}
}

/** Read-time freshness: why a stored PURCHASE component is no longer trustworthy. */
async function purchaseComponentStaleReason(
	db: Database,
	item: ReconciliationComponentItem,
): Promise<string | null> {
	if (item.componentType !== "PURCHASE" || !item.purchaseEventId) return null;
	const [ev] = await db
		.select({ operation: creditCardLiabilityEventRevisions.operation })
		.from(creditCardLiabilityEventRevisions)
		.where(eq(creditCardLiabilityEventRevisions.eventId, item.purchaseEventId))
		.orderBy(desc(creditCardLiabilityEventRevisions.revisionNo))
		.limit(1);
	if (!ev) return `purchase event ${item.purchaseEventId} has no revisions`;
	if (ev.operation === "VOID") {
		return `purchase event ${item.purchaseEventId} is now VOID`;
	}
	const active = await activeSplitForPurchase(db, item.purchaseEventId);
	if (!active) {
		if (item.purchaseSplitRevisionId) {
			return `purchase ${item.purchaseEventId} no longer has an active split`;
		}
		if (item.ownership !== "PERSONAL") {
			return `purchase ${item.purchaseEventId} is now unsplit; ownership ${item.ownership} incompatible`;
		}
		return null;
	}
	if (item.purchaseSplitRevisionId !== active.splitRevisionId) {
		return `purchase ${item.purchaseEventId} split evidence superseded (${item.purchaseSplitRevisionId} -> ${active.splitRevisionId})`;
	}
	if (!active.sealed) {
		return `active split revision ${active.splitRevisionId} is not sealed`;
	}
	if (
		item.ownership === "EXTERNAL_PERSON" &&
		(!item.personId || !active.participantShares.has(item.personId))
	) {
		return `personId ${item.personId} is no longer a participant of split ${active.splitRevisionId}`;
	}
	if (item.ownership === "PERSONAL" && active.userShareCents <= 0n) {
		return `split ${active.splitRevisionId} user share is now zero; PERSONAL ownership incompatible`;
	}
	return null;
}

interface LiveAllocation {
	eventId: string;
	ownership: string;
	personId: string | null;
	splitRevisionId: string | null;
	amount: string;
	/** YYYY-MM of the statement that holds the line. */
	cycle: string;
}

/** One owner's lines on the active split; `personId` null is the user. */
function ownerLines<
	T extends { personId?: string | null; splitRevisionId: string | null },
>(lines: T[], splitRevisionId: string, personId: string | null): T[] {
	// Lines from before this split are stale already. Counting them against
	// the new shares would block the correction of every one of them.
	return lines.filter(
		(l) =>
			l.splitRevisionId === splitRevisionId &&
			(l.personId ?? null) === personId,
	);
}

/** A refund line of the bank lowers the statement; every other line raises it. */
const signed = (line: { adjustmentKind: string | null }, cents: bigint) =>
	line.adjustmentKind === "REFUND" ? -cents : cents;

const sumCents = (lines: { cents: bigint }[]): bigint =>
	lines.reduce((sum, l) => sum + l.cents, 0n);

/** Latest revision per key; with `asOf`, the one effective at that time. */
function revisionPerKey<T extends { revisionNo: number; occurredAt: Date }>(
	rows: T[],
	key: (row: T) => string,
	asOf: Date | undefined,
): Map<string, T> {
	const grouped = new Map<string, T[]>();
	for (const row of rows) {
		grouped.set(key(row), [...(grouped.get(key(row)) ?? []), row]);
	}
	const out = new Map<string, T>();
	for (const [k, group] of grouped) {
		const row = asOf
			? effectiveRevisionAsOf(group, asOf)
			: group.reduce((a, b) => (b.revisionNo > a.revisionNo ? b : a));
		if (row) out.set(k, row);
	}
	return out;
}

/**
 * Purchase lines that the user's OTHER statements hold, now or as of a time:
 * the effective non-VOID reconciliation revision of each non-VOID statement.
 */
async function liveAllocationsElsewhere(
	db: DatabaseOrTransaction,
	userId: string,
	statementId: string,
	eventIds: string[],
	asOf?: Date,
): Promise<LiveAllocation[]> {
	if (eventIds.length === 0) return [];

	const hits = await db
		.select({
			eventId: creditCardStatementReconciliationComponents.purchaseEventId,
			ownership: creditCardStatementReconciliationComponents.ownership,
			personId: creditCardStatementReconciliationComponents.personId,
			splitRevisionId:
				creditCardStatementReconciliationComponents.purchaseSplitRevisionId,
			amount: creditCardStatementReconciliationComponents.amount,
			revisionId: creditCardStatementReconciliationRevisions.id,
			anchorId: creditCardStatementReconciliations.id,
			statementId: creditCardStatements.id,
			year: creditCardStatements.cycleYear,
			month: creditCardStatements.cycleMonth,
		})
		.from(creditCardStatementReconciliationComponents)
		.innerJoin(
			creditCardStatementReconciliationRevisions,
			eq(
				creditCardStatementReconciliationRevisions.id,
				creditCardStatementReconciliationComponents.reconciliationRevisionId,
			),
		)
		.innerJoin(
			creditCardStatementReconciliations,
			eq(
				creditCardStatementReconciliations.id,
				creditCardStatementReconciliationRevisions.reconciliationId,
			),
		)
		.innerJoin(
			creditCardStatements,
			eq(
				creditCardStatements.id,
				creditCardStatementReconciliations.statementId,
			),
		)
		.where(
			and(
				eq(creditCardStatementReconciliations.userId, userId),
				ne(creditCardStatements.id, statementId),
				inArray(
					creditCardStatementReconciliationComponents.purchaseEventId,
					eventIds,
				),
			),
		);
	if (hits.length === 0) return [];

	// Only the effective revision of each reconciliation counts. A VOID
	// revision has no components, so an older one drops out here.
	const latest = revisionPerKey(
		await db
			.select({
				id: creditCardStatementReconciliationRevisions.id,
				anchorId: creditCardStatementReconciliationRevisions.reconciliationId,
				revisionNo: creditCardStatementReconciliationRevisions.revisionNo,
				occurredAt: creditCardStatementReconciliationRevisions.occurredAt,
			})
			.from(creditCardStatementReconciliationRevisions)
			.where(
				inArray(
					creditCardStatementReconciliationRevisions.reconciliationId,
					hits.map((h) => h.anchorId),
				),
			),
		(r) => r.anchorId,
		asOf,
	);

	// A VOID statement is not budgeted, so its lines claim nothing.
	const current = revisionPerKey(
		await db
			.select({
				statementId: creditCardStatementRevisions.statementId,
				revisionNo: creditCardStatementRevisions.revisionNo,
				occurredAt: creditCardStatementRevisions.occurredAt,
				status: creditCardStatementRevisions.status,
			})
			.from(creditCardStatementRevisions)
			.where(
				inArray(
					creditCardStatementRevisions.statementId,
					hits.map((h) => h.statementId),
				),
			),
		(r) => r.statementId,
		asOf,
	);

	return hits.flatMap((h) =>
		h.eventId &&
		latest.get(h.anchorId)?.id === h.revisionId &&
		current.get(h.statementId)?.status !== "VOID"
			? [
					{
						eventId: h.eventId,
						ownership: h.ownership,
						personId: h.personId,
						splitRevisionId: h.splitRevisionId,
						amount: h.amount,
						cycle: `${h.year}-${String(h.month).padStart(2, "0")}`,
					},
				]
			: [],
	);
}

/**
 * Over all statements, the lines for one purchase must not add up to more than
 * the purchase, nor one owner's lines to more than that owner's share of a
 * split. Partial lines stay valid, so instalment rows are not refused.
 */
async function assertPurchaseAllocationLimit(
	db: Database,
	userId: string,
	statementId: string,
	comps: NormalizedComponent[],
): Promise<void> {
	const lines = comps.flatMap((c) =>
		c.purchaseEventId ? [{ ...c, eventId: c.purchaseEventId }] : [],
	);
	const eventIds = [...new Set(lines.map((l) => l.eventId))];
	if (eventIds.length === 0) return;
	const elsewhere = await liveAllocationsElsewhere(
		db,
		userId,
		statementId,
		eventIds,
	);

	for (const eventId of eventIds) {
		const all = [
			...lines
				.filter((l) => l.eventId === eventId)
				.map((l) => ({
					personId: l.personId ?? null,
					splitRevisionId: l.purchaseSplitRevisionId ?? null,
					cents: l.amountCents,
				})),
			...elsewhere
				.filter((e) => e.eventId === eventId)
				.map((e) => ({
					personId: e.personId,
					splitRevisionId: e.splitRevisionId,
					cents: parsePositiveMoneyString(e.amount).cents,
				})),
		];
		const check = (limit: bigint, used: typeof all, what: string): void => {
			const total = sumCents(used);
			if (total > limit) {
				throw new CreditCardError(
					"CREDIT_CARD_STATEMENT_RECONCILIATION_OVERALLOCATED",
					`purchase ${eventId}: statement lines total ${total} kurus, more than ${what} (${limit} kurus)`,
				);
			}
		};

		const [event] = await db
			.select({ amount: creditCardLiabilityEventRevisions.amount })
			.from(creditCardLiabilityEventRevisions)
			.where(eq(creditCardLiabilityEventRevisions.eventId, eventId))
			.orderBy(desc(creditCardLiabilityEventRevisions.revisionNo))
			.limit(1);
		if (!event) continue; // the insert guard rejects an unknown purchase
		check(parsePositiveMoneyString(event.amount).cents, all, "the purchase");

		const split = await activeSplitForPurchase(db, eventId);
		if (!split) continue;
		// Only owners named in this reconciliation; others are not being written.
		for (const line of lines.filter((l) => l.eventId === eventId)) {
			const mine = ownerLines(
				all,
				split.splitRevisionId,
				line.personId ?? null,
			);
			check(
				line.personId
					? (split.participantShares.get(line.personId) ?? 0n)
					: split.userShareCents,
				mine,
				line.personId ? "that person's share" : "your share",
			);
		}
	}
}

/**
 * A purchase edited down after reconciliation can leave the statements holding
 * more than it cost. All of them are then unusable until enough of them are
 * corrected to bring the total within the new amount.
 */
async function overClaimReason(
	db: DatabaseOrTransaction,
	userId: string,
	statementId: string,
	components: ReconciliationComponentItem[],
	asOf?: Date,
): Promise<string | null> {
	const own = new Map<string, bigint>();
	for (const c of components) {
		if (!c.purchaseEventId) continue;
		own.set(
			c.purchaseEventId,
			(own.get(c.purchaseEventId) ?? 0n) +
				parsePositiveMoneyString(c.amount).cents,
		);
	}
	if (own.size === 0) return null;
	const eventIds = [...own.keys()];
	for (const e of await liveAllocationsElsewhere(
		db,
		userId,
		statementId,
		eventIds,
		asOf,
	)) {
		own.set(
			e.eventId,
			(own.get(e.eventId) ?? 0n) + parsePositiveMoneyString(e.amount).cents,
		);
	}
	const purchases = revisionPerKey(
		await db
			.select({
				eventId: creditCardLiabilityEventRevisions.eventId,
				revisionNo: creditCardLiabilityEventRevisions.revisionNo,
				occurredAt: creditCardLiabilityEventRevisions.occurredAt,
				amount: creditCardLiabilityEventRevisions.amount,
			})
			.from(creditCardLiabilityEventRevisions)
			.where(inArray(creditCardLiabilityEventRevisions.eventId, eventIds)),
		(r) => r.eventId,
		asOf,
	);
	for (const [eventId, total] of own) {
		const purchase = purchases.get(eventId);
		if (purchase && total > parsePositiveMoneyString(purchase.amount).cents) {
			return `statements hold more of purchase ${eventId} than it cost`;
		}
	}
	return null;
}

// ============================================================================
// AS-OF (business-effective) read path -- for historical payment-event reports
// ============================================================================

/** Why a stored PURCHASE component was not trustworthy AT `asOf` (a future VOID /
 * supersede must NOT retroactively stale a historical reconciliation). Uses the
 * ONE authoritative as-of split reader -- an inconsistent / unsealed effective
 * split makes the component (and the reconciliation) STALE / unusable. */
async function purchaseComponentStaleReasonAsOf(
	db: DatabaseOrTransaction,
	userId: string,
	item: ReconciliationComponentItem,
	asOf: Date,
): Promise<string | null> {
	if (item.componentType !== "PURCHASE" || !item.purchaseEventId) return null;
	const evRevs = await db
		.select({
			revisionNo: creditCardLiabilityEventRevisions.revisionNo,
			operation: creditCardLiabilityEventRevisions.operation,
			occurredAt: creditCardLiabilityEventRevisions.occurredAt,
		})
		.from(creditCardLiabilityEventRevisions)
		.where(eq(creditCardLiabilityEventRevisions.eventId, item.purchaseEventId));
	const ev = effectiveRevisionAsOf(evRevs, asOf);
	if (!ev) {
		return `purchase event ${item.purchaseEventId} had no revision effective at ${asOf.toISOString()}`;
	}
	if (ev.operation === "VOID") {
		return `purchase event ${item.purchaseEventId} was VOID as of ${asOf.toISOString()}`;
	}

	const split = await resolveAuthoritativePurchaseSplitAsOf({
		db,
		userId,
		purchaseEventId: item.purchaseEventId,
		asOf,
	});
	if (split.kind === "NO_SPLIT" || split.kind === "VOID_SPLIT") {
		if (item.purchaseSplitRevisionId) {
			return `purchase ${item.purchaseEventId} had no active split as of the checkpoint`;
		}
		if (item.ownership !== "PERSONAL") {
			return `purchase ${item.purchaseEventId} was unsplit as of the checkpoint; ownership ${item.ownership} incompatible`;
		}
		return null;
	}
	if (split.kind === "UNRESOLVED") {
		return `purchase ${item.purchaseEventId} split evidence is not authoritative as of the checkpoint (${split.reason})`;
	}
	// ACTIVE
	if (item.purchaseSplitRevisionId !== split.splitRevisionId) {
		return `purchase ${item.purchaseEventId} split evidence not effective as of the checkpoint (${item.purchaseSplitRevisionId} -> ${split.splitRevisionId})`;
	}
	if (
		item.ownership === "EXTERNAL_PERSON" &&
		(!item.personId ||
			!split.participants.some((p) => p.personId === item.personId))
	) {
		return `personId ${item.personId} was not a participant of split ${split.splitRevisionId} as of the checkpoint`;
	}
	if (item.ownership === "PERSONAL" && split.userShareCents <= 0n) {
		return `split ${split.splitRevisionId} user share was zero as of the checkpoint`;
	}
	return null;
}

async function reconRevisionAsOf(
	db: DatabaseOrTransaction,
	reconciliationId: string,
	asOf: Date,
): Promise<
	typeof creditCardStatementReconciliationRevisions.$inferSelect | undefined
> {
	const rows = await db
		.select()
		.from(creditCardStatementReconciliationRevisions)
		.where(
			eq(
				creditCardStatementReconciliationRevisions.reconciliationId,
				reconciliationId,
			),
		);
	return effectiveRevisionAsOf(rows, asOf);
}

async function statementRevisionAsOf(
	db: DatabaseOrTransaction,
	statementId: string,
	asOf: Date,
): Promise<typeof creditCardStatementRevisions.$inferSelect | undefined> {
	const rows = await db
		.select()
		.from(creditCardStatementRevisions)
		.where(eq(creditCardStatementRevisions.statementId, statementId));
	return effectiveRevisionAsOf(rows, asOf);
}

// ============================================================================
// Race-safe idempotency replay (section 5)
// ============================================================================

interface ReplayCtx {
	userId: string;
	statementId: string;
	fingerprintComponents: ReconciliationComponentFingerprintInput[];
	explicitOccurredAt: Date | undefined;
	idempotencyKey: string;
}

/**
 * Fail-closed replay of an already-stored reconciliation revision found by
 * `(userId, idempotencyKey)`. The candidate fingerprint is rebuilt from the
 * STORED positional fields (so a PAY lifecycle transition can never turn an
 * exact retry into a false conflict) plus the incoming components and the
 * effective occurredAt (STORED occurredAt when the caller omitted it).
 */
async function replayReconcile(
	db: Database,
	existing: typeof creditCardStatementReconciliationRevisions.$inferSelect,
	ctx: ReplayCtx,
): Promise<ReconcileStatementResult> {
	const candidateFp = await calculateStatementReconciliationRevisionFingerprint(
		{
			userId: ctx.userId,
			statementId: ctx.statementId,
			operation: existing.operation as "CREATE" | "SUPERSEDE" | "VOID",
			revisionNo: existing.revisionNo,
			previousRevisionId: existing.previousRevisionId,
			statementRevisionId: existing.statementRevisionId,
			reconciledStatementAmount: existing.reconciledStatementAmount,
			occurredAt: ctx.explicitOccurredAt ?? existing.occurredAt,
			components: ctx.fingerprintComponents,
		},
	);
	if (candidateFp !== existing.reconciliationFingerprint) {
		throw new CreditCardError(
			"CREDIT_CARD_STATEMENT_RECONCILIATION_IDEMPOTENCY_CONFLICT",
			`idempotency key "${ctx.idempotencyKey}" was already used with a different reconciliation`,
		);
	}
	const sealed = await isSealed(db, existing.id);
	return {
		revision: toRevisionItem(existing, sealed),
		components: await componentsFor(db, existing.id),
		idempotentReplay: true,
	};
}

// ============================================================================
// reconcileStatement
// ============================================================================

export async function reconcileStatement(
	params: ReconcileStatementParams,
): Promise<ReconcileStatementResult> {
	const { db } = params;
	const userId = validateCcCanonicalUuid(params.userId, "userId");
	const statementId = validateCcCanonicalUuid(
		params.statementId,
		"statementId",
	);
	const statementRevisionId = validateCcCanonicalUuid(
		params.statementRevisionId,
		"statementRevisionId",
	);
	const idempotencyKey = requireKey(params.idempotencyKey);
	const explicitOccurredAt = validateOptionalOccurredAt(params.occurredAt);
	const comps = normalizeComponents(params.components);
	const sumCents = comps.reduce((acc, c) => acc + signed(c, c.amountCents), 0n);
	const fpComps = fpComponents(comps);
	if (
		params.expectedRevisionNo !== undefined &&
		(!Number.isInteger(params.expectedRevisionNo) ||
			params.expectedRevisionNo < 1)
	) {
		throw new CreditCardError(
			"CREDIT_CARD_INVALID_INPUT",
			"expectedRevisionNo must be a positive integer",
		);
	}

	const replayCtx: ReplayCtx = {
		userId,
		statementId,
		fingerprintComponents: fpComps,
		explicitOccurredAt,
		idempotencyKey,
	};

	// FAST historical idempotency -- BEFORE any mutable latest-state validation,
	// so an exact retry (incl. after a PAY lifecycle transition, and with
	// occurredAt omitted) is a replay, never a false conflict.
	const fast = await findReconRevisionByIdempotencyKey(
		db,
		userId,
		idempotencyKey,
	);
	if (fast) return replayReconcile(db, fast, replayCtx);

	return await db.transaction(async (txRaw) => {
		const tx = txRaw as unknown as Database;

		// One allocator at a time, so two statements cannot both claim the same
		// amount of a purchase. Only this path takes the lock, and takes it
		// first, so it cannot deadlock against row locks elsewhere.
		await tx.execute(
			sql`SELECT pg_advisory_xact_lock(hashtext('cc-recon-allocation'), hashtext(${userId}))`,
		);

		const [stmt] = await tx
			.select()
			.from(creditCardStatements)
			.where(
				and(
					eq(creditCardStatements.id, statementId),
					eq(creditCardStatements.userId, userId),
				),
			)
			.for("update")
			.limit(1);
		if (!stmt) {
			throw new CreditCardError(
				"CREDIT_CARD_STATEMENT_NOT_FOUND",
				`statement "${statementId}" not found`,
			);
		}

		// SECOND idempotency lookup, now holding the statement lock -- a racer
		// that committed after the fast path is visible here.
		const raced = await findReconRevisionByIdempotencyKey(
			tx,
			userId,
			idempotencyKey,
		);
		if (raced) return replayReconcile(tx, raced, replayCtx);
		if (explicitOccurredAt) assertNotFutureEvent(explicitOccurredAt);

		const stmtRev = await latestStatementRevision(tx, statementId);
		if (!stmtRev) {
			throw new CreditCardError(
				"CREDIT_CARD_INVALID_STATE",
				`statement "${statementId}" has no revisions`,
			);
		}
		if (stmtRev.id !== statementRevisionId) {
			throw new CreditCardError(
				"CREDIT_CARD_STATEMENT_RECONCILIATION_CONFLICT",
				`statementRevisionId "${statementRevisionId}" is not the statement's current latest revision "${stmtRev.id}"`,
			);
		}
		if (stmtRev.status === "VOID") {
			throw new CreditCardError(
				"CREDIT_CARD_STATEMENT_NOT_OPEN",
				`statement "${statementId}" latest revision is VOID; nothing to reconcile`,
			);
		}
		const stmtAmount = parsePositiveMoneyString(stmtRev.statementAmount);
		if (sumCents !== stmtAmount.cents) {
			throw new CreditCardError(
				"CREDIT_CARD_STATEMENT_RECONCILIATION_NOT_BALANCED",
				`reconciliation component sum ${sumCents} kurus does not equal statement_amount ${stmtAmount.cents} kurus`,
			);
		}

		// section 6 -- PURCHASE components must agree with authoritative split truth.
		for (const c of comps) {
			await assertPurchaseComponentSplitConsistency(tx, c);
		}
		await assertPurchaseAllocationLimit(tx, userId, statementId, comps);

		// Anchor (find-or-create; unique on statement_id).
		let [anchor] = await tx
			.select()
			.from(creditCardStatementReconciliations)
			.where(eq(creditCardStatementReconciliations.statementId, statementId))
			.limit(1);
		if (!anchor) {
			const [created] = await tx
				.insert(creditCardStatementReconciliations)
				.values({
					userId,
					statementId,
					creditCardId: stmt.creditCardId,
				})
				.onConflictDoNothing({
					target: [creditCardStatementReconciliations.statementId],
				})
				.returning();
			anchor =
				created ??
				(
					await tx
						.select()
						.from(creditCardStatementReconciliations)
						.where(
							eq(creditCardStatementReconciliations.statementId, statementId),
						)
						.limit(1)
				)[0];
		}
		if (!anchor) {
			throw new CreditCardError(
				"CREDIT_CARD_INVALID_STATE",
				"failed to establish reconciliation anchor",
			);
		}

		const latestRev = await latestReconRevision(tx, anchor.id);

		let operation: "CREATE" | "SUPERSEDE";
		let previousRevisionId: string | null;
		let revisionNo: number;
		if (!latestRev) {
			if (params.expectedRevisionNo !== undefined) {
				throw new CreditCardError(
					"CREDIT_CARD_STATEMENT_RECONCILIATION_CONFLICT",
					`statement "${statementId}" has no reconciliation to supersede`,
				);
			}
			operation = "CREATE";
			previousRevisionId = null;
			revisionNo = 1;
		} else if (latestRev.operation === "VOID") {
			throw new CreditCardError(
				"CREDIT_CARD_STATEMENT_RECONCILIATION_CONFLICT",
				`statement "${statementId}" reconciliation is VOIDED (terminal); cannot supersede`,
			);
		} else {
			if (params.expectedRevisionNo === undefined) {
				throw new CreditCardError(
					"CREDIT_CARD_STATEMENT_RECONCILIATION_CONFLICT",
					`statement "${statementId}" is already reconciled (revision ${latestRev.revisionNo}); pass expectedRevisionNo to supersede`,
				);
			}
			if (params.expectedRevisionNo !== latestRev.revisionNo) {
				throw new CreditCardError(
					"CREDIT_CARD_STATEMENT_RECONCILIATION_CONFLICT",
					`expected reconciliation revision ${params.expectedRevisionNo}, latest is ${latestRev.revisionNo}`,
				);
			}
			operation = "SUPERSEDE";
			previousRevisionId = latestRev.id;
			revisionNo = latestRev.revisionNo + 1;
		}

		const occurredAt = explicitOccurredAt ?? new Date();
		const fingerprint =
			await calculateStatementReconciliationRevisionFingerprint({
				userId,
				statementId,
				operation,
				revisionNo,
				previousRevisionId,
				statementRevisionId,
				reconciledStatementAmount: stmtAmount.normalized,
				occurredAt,
				components: fpComps,
			});

		// Race-safe insert: a cross-statement same-key writer is absorbed by the
		// (user_id, idempotency_key) unique index, never a raw 23505.
		const [revRow] = await tx
			.insert(creditCardStatementReconciliationRevisions)
			.values({
				userId,
				reconciliationId: anchor.id,
				revisionNo,
				previousRevisionId,
				operation,
				statementRevisionId,
				reconciledStatementAmount: stmtAmount.normalized,
				componentCount: comps.length,
				idempotencyKey,
				reconciliationFingerprint: fingerprint,
				occurredAt,
			})
			.onConflictDoNothing({
				target: [
					creditCardStatementReconciliationRevisions.userId,
					creditCardStatementReconciliationRevisions.idempotencyKey,
				],
			})
			.returning();
		if (!revRow) {
			const afterConflict = await findReconRevisionByIdempotencyKey(
				tx,
				userId,
				idempotencyKey,
			);
			if (!afterConflict) {
				throw new CreditCardError(
					"CREDIT_CARD_INVALID_STATE",
					"reconciliation idempotency key conflicted but no row is visible",
				);
			}
			return replayReconcile(tx, afterConflict, replayCtx);
		}

		for (const c of comps) {
			await tx.insert(creditCardStatementReconciliationComponents).values({
				reconciliationRevisionId: revRow.id,
				componentNo: c.componentNo,
				componentType: c.componentType,
				amount: c.amountNormalized,
				ownership: c.ownership,
				personId: c.personId,
				purchaseEventId: c.purchaseEventId,
				purchaseSplitRevisionId: c.purchaseSplitRevisionId,
				adjustmentKind: c.adjustmentKind,
				note: c.note,
			});
		}

		await tx.insert(creditCardStatementReconciliationSeals).values({
			reconciliationRevisionId: revRow.id,
		});

		return {
			revision: toRevisionItem(revRow, true),
			components: await componentsFor(tx, revRow.id),
			idempotentReplay: false,
		};
	});
}

// ============================================================================
// voidStatementReconciliation
// ============================================================================

export async function voidStatementReconciliation(
	params: VoidStatementReconciliationParams,
): Promise<ReconcileStatementResult> {
	const { db, expectedRevisionNo } = params;
	const userId = validateCcCanonicalUuid(params.userId, "userId");
	const statementId = validateCcCanonicalUuid(
		params.statementId,
		"statementId",
	);
	const idempotencyKey = requireKey(params.idempotencyKey);
	const explicitOccurredAt = validateOptionalOccurredAt(params.occurredAt);
	if (!Number.isInteger(expectedRevisionNo) || expectedRevisionNo < 1) {
		throw new CreditCardError(
			"CREDIT_CARD_INVALID_INPUT",
			"expectedRevisionNo must be a positive integer",
		);
	}

	const replayCtx: ReplayCtx = {
		userId,
		statementId,
		fingerprintComponents: [],
		explicitOccurredAt,
		idempotencyKey,
	};

	const fast = await findReconRevisionByIdempotencyKey(
		db,
		userId,
		idempotencyKey,
	);
	if (fast) return replayReconcile(db, fast, replayCtx);

	return await db.transaction(async (txRaw) => {
		const tx = txRaw as unknown as Database;
		const [anchor] = await tx
			.select()
			.from(creditCardStatementReconciliations)
			.where(
				and(
					eq(creditCardStatementReconciliations.statementId, statementId),
					eq(creditCardStatementReconciliations.userId, userId),
				),
			)
			.for("update")
			.limit(1);
		if (!anchor) {
			throw new CreditCardError(
				"CREDIT_CARD_STATEMENT_RECONCILIATION_NOT_FOUND",
				`statement "${statementId}" has no reconciliation to void`,
			);
		}

		const raced = await findReconRevisionByIdempotencyKey(
			tx,
			userId,
			idempotencyKey,
		);
		if (raced) return replayReconcile(tx, raced, replayCtx);

		const latestRev = await latestReconRevision(tx, anchor.id);
		if (!latestRev) {
			throw new CreditCardError(
				"CREDIT_CARD_STATEMENT_RECONCILIATION_NOT_FOUND",
				`statement "${statementId}" has no reconciliation revisions`,
			);
		}
		if (latestRev.operation === "VOID") {
			throw new CreditCardError(
				"CREDIT_CARD_STATEMENT_RECONCILIATION_CONFLICT",
				`statement "${statementId}" reconciliation is already VOIDED`,
			);
		}
		if (latestRev.revisionNo !== expectedRevisionNo) {
			throw new CreditCardError(
				"CREDIT_CARD_STATEMENT_RECONCILIATION_CONFLICT",
				`expected reconciliation revision ${expectedRevisionNo}, latest is ${latestRev.revisionNo}`,
			);
		}

		const occurredAt = explicitOccurredAt ?? new Date();
		const fingerprint =
			await calculateStatementReconciliationRevisionFingerprint({
				userId,
				statementId,
				operation: "VOID",
				revisionNo: latestRev.revisionNo + 1,
				previousRevisionId: latestRev.id,
				statementRevisionId: latestRev.statementRevisionId,
				reconciledStatementAmount: latestRev.reconciledStatementAmount,
				occurredAt,
				components: [],
			});

		const [revRow] = await tx
			.insert(creditCardStatementReconciliationRevisions)
			.values({
				userId,
				reconciliationId: anchor.id,
				revisionNo: latestRev.revisionNo + 1,
				previousRevisionId: latestRev.id,
				operation: "VOID",
				statementRevisionId: latestRev.statementRevisionId,
				reconciledStatementAmount: latestRev.reconciledStatementAmount,
				componentCount: 0,
				idempotencyKey,
				reconciliationFingerprint: fingerprint,
				occurredAt,
			})
			.onConflictDoNothing({
				target: [
					creditCardStatementReconciliationRevisions.userId,
					creditCardStatementReconciliationRevisions.idempotencyKey,
				],
			})
			.returning();
		if (!revRow) {
			const afterConflict = await findReconRevisionByIdempotencyKey(
				tx,
				userId,
				idempotencyKey,
			);
			if (!afterConflict) {
				throw new CreditCardError(
					"CREDIT_CARD_INVALID_STATE",
					"reconciliation idempotency key conflicted but no row is visible",
				);
			}
			return replayReconcile(tx, afterConflict, replayCtx);
		}
		return {
			revision: toRevisionItem(revRow, false),
			components: [],
			idempotentReplay: false,
		};
	});
}

// ============================================================================
// getStatementReconciliation
// ============================================================================

export async function getStatementReconciliation(params: {
	db: Database;
	userId: string;
	statementId: string;
}): Promise<StatementReconciliationView> {
	const userId = validateCcCanonicalUuid(params.userId, "userId");
	const statementId = validateCcCanonicalUuid(
		params.statementId,
		"statementId",
	);
	const db = params.db;

	const base: StatementReconciliationView = {
		statementId,
		status: "NONE",
		revisionNo: null,
		statementRevisionId: null,
		reconciledStatementAmount: null,
		staleReason: null,
		components: [],
		personalCents: 0n,
		externalByPerson: new Map(),
	};

	const [anchor] = await db
		.select()
		.from(creditCardStatementReconciliations)
		.where(
			and(
				eq(creditCardStatementReconciliations.statementId, statementId),
				eq(creditCardStatementReconciliations.userId, userId),
			),
		)
		.limit(1);
	if (!anchor) return base;

	const latestRev = await latestReconRevision(db, anchor.id);
	if (!latestRev) return base;

	base.revisionNo = latestRev.revisionNo;
	base.statementRevisionId = latestRev.statementRevisionId;
	base.reconciledStatementAmount = latestRev.reconciledStatementAmount;

	if (latestRev.operation === "VOID") {
		return { ...base, status: "VOIDED" };
	}
	if (!(await isSealed(db, latestRev.id))) {
		return { ...base, status: "UNSEALED" };
	}

	// Freshness (section 1): a status-only lifecycle change (PAY / compatible
	// REOPEN) creates a new statement revision but MUST NOT stale the
	// reconciliation. Staleness = the statement is VOID, or the economic
	// statement amount it decomposes has changed.
	const stmtRev = await latestStatementRevision(db, statementId);
	if (!stmtRev) {
		return {
			...base,
			status: "STALE",
			staleReason: "statement has no revisions",
		};
	}
	if (stmtRev.status === "VOID") {
		return {
			...base,
			status: "STATEMENT_VOID",
			staleReason: "the statement itself is VOID",
		};
	}
	if (
		parsePositiveMoneyString(stmtRev.statementAmount).cents !==
		parsePositiveMoneyString(latestRev.reconciledStatementAmount).cents
	) {
		return {
			...base,
			status: "STALE",
			staleReason: `statement amount changed (${latestRev.reconciledStatementAmount} -> ${stmtRev.statementAmount}); supersede the reconciliation`,
		};
	}

	const components = await componentsFor(db, latestRev.id);

	// Read-time evidence freshness (section 6): if a referenced purchase/split
	// has since become VOID / superseded / incompatible, do NOT keep summing the
	// old components -- report STALE.
	for (const c of components) {
		const reason = await purchaseComponentStaleReason(db, c);
		if (reason) {
			return { ...base, status: "STALE", staleReason: reason };
		}
	}

	const overClaim = await overClaimReason(db, userId, statementId, components);
	if (overClaim) {
		return { ...base, status: "STALE", staleReason: overClaim };
	}

	let personalCents = 0n;
	const externalByPerson = new Map<string, bigint>();
	for (const c of components) {
		const cents = signed(c, parsePositiveMoneyString(c.amount).cents);
		if (c.ownership === "PERSONAL") {
			personalCents += cents;
		} else if (c.personId) {
			externalByPerson.set(
				c.personId,
				(externalByPerson.get(c.personId) ?? 0n) + cents,
			);
		}
	}

	return {
		...base,
		status: "RECONCILED",
		components,
		personalCents,
		externalByPerson,
	};
}

/**
 * AS-OF twin of `getStatementReconciliation`: the reconciliation STATE that was
 * business-effective at `asOf` (highest revisionNo with occurredAt <= asOf).
 *
 * Never uses the current/latest reconciliation merely because the amount is
 * unchanged; a SUPERSEDE / VOID authored after `asOf` cannot rewrite a
 * historical checkpoint. The statement amount is validated against the
 * statement revision effective at `asOf`, and referenced purchase / split
 * evidence is checked as it stood at `asOf`. Returns the same NONE / VOIDED /
 * UNSEALED / STALE / STATEMENT_VOID / RECONCILED view. Does not mutate history.
 */
export async function getStatementReconciliationAsOf(params: {
	db: DatabaseOrTransaction;
	userId: string;
	statementId: string;
	asOf: Date;
}): Promise<StatementReconciliationView> {
	const userId = validateCcCanonicalUuid(params.userId, "userId");
	const statementId = validateCcCanonicalUuid(
		params.statementId,
		"statementId",
	);
	const { db } = params;
	if (!(params.asOf instanceof Date) || Number.isNaN(params.asOf.getTime())) {
		throw new CreditCardError(
			"CREDIT_CARD_INVALID_INPUT",
			"asOf must be a valid Date object",
		);
	}
	const asOf = params.asOf;

	const base: StatementReconciliationView = {
		statementId,
		status: "NONE",
		revisionNo: null,
		statementRevisionId: null,
		reconciledStatementAmount: null,
		staleReason: null,
		components: [],
		personalCents: 0n,
		externalByPerson: new Map(),
	};

	const [anchor] = await db
		.select()
		.from(creditCardStatementReconciliations)
		.where(
			and(
				eq(creditCardStatementReconciliations.statementId, statementId),
				eq(creditCardStatementReconciliations.userId, userId),
			),
		)
		.limit(1);
	if (!anchor) return base;

	const rev = await reconRevisionAsOf(db, anchor.id, asOf);
	if (!rev) return base; // no reconciliation was effective yet at asOf

	base.revisionNo = rev.revisionNo;
	base.statementRevisionId = rev.statementRevisionId;
	base.reconciledStatementAmount = rev.reconciledStatementAmount;

	if (rev.operation === "VOID") {
		return { ...base, status: "VOIDED" };
	}
	if (!(await isSealed(db, rev.id))) {
		return { ...base, status: "UNSEALED" };
	}

	const stmtRev = await statementRevisionAsOf(db, statementId, asOf);
	if (!stmtRev) {
		return {
			...base,
			status: "STALE",
			staleReason: "statement had no revision effective at the checkpoint",
		};
	}
	if (stmtRev.status === "VOID") {
		return {
			...base,
			status: "STATEMENT_VOID",
			staleReason: "the statement was VOID as of the checkpoint",
		};
	}
	if (
		parsePositiveMoneyString(stmtRev.statementAmount).cents !==
		parsePositiveMoneyString(rev.reconciledStatementAmount).cents
	) {
		return {
			...base,
			status: "STALE",
			staleReason: `statement amount as of the checkpoint (${stmtRev.statementAmount}) does not match the reconciled amount (${rev.reconciledStatementAmount})`,
		};
	}

	const components = await componentsFor(db, rev.id);
	for (const c of components) {
		const reason = await purchaseComponentStaleReasonAsOf(db, userId, c, asOf);
		if (reason) {
			return { ...base, status: "STALE", staleReason: reason };
		}
	}

	const overClaim = await overClaimReason(
		db,
		userId,
		statementId,
		components,
		asOf,
	);
	if (overClaim) {
		return { ...base, status: "STALE", staleReason: overClaim };
	}

	let personalCents = 0n;
	const externalByPerson = new Map<string, bigint>();
	for (const c of components) {
		const cents = signed(c, parsePositiveMoneyString(c.amount).cents);
		if (c.ownership === "PERSONAL") {
			personalCents += cents;
		} else if (c.personId) {
			externalByPerson.set(
				c.personId,
				(externalByPerson.get(c.personId) ?? 0n) + cents,
			);
		}
	}

	return {
		...base,
		status: "RECONCILED",
		components,
		personalCents,
		externalByPerson,
	};
}

// ============================================================================
// getStatementReconciliationDraft -- read only
// ============================================================================

const DRAFT_PURCHASE_LIMIT = 100;

export interface ReconciliationDraftPurchase {
	eventId: string;
	purchaseDate: string;
	amount: string;
	merchant: string | null;
	/**
	 * What other statements' current lines leave free. The write check is
	 * authoritative; this can be out of date by the time of a save.
	 */
	remainingAmount: string;
	/** null = no active split; the purchase is wholly the user's. */
	split: {
		splitRevisionId: string;
		userShareAmount: string;
		/** Each owner's remainder, never more than the purchase's. */
		userRemainingAmount: string;
		participants: {
			personId: string;
			displayName: string;
			shareAmount: string;
			remainingAmount: string;
		}[];
	} | null;
	/** "YYYY-MM" of other statements whose reconciliation names this purchase. */
	usedInStatements: string[];
}

export interface StatementReconciliationDraft {
	statementRevisionId: string;
	statementAmount: string;
	/** Newest posted purchases of the card. No assignment to a statement is implied. */
	purchases: ReconciliationDraftPurchase[];
	/** Position after the last listed purchase; null when none is older. */
	nextCursor: PurchaseCursor | null;
}

/** The active split of a purchase, before amounts used elsewhere. */
interface DraftSplit {
	splitRevisionId: string;
	userShareAmount: string;
	participants: {
		personId: string;
		displayName: string;
		shareAmount: string;
	}[];
}

/**
 * Active (latest, non-VOID, sealed) split evidence for many purchases in a
 * fixed number of queries. Same rule as `activeSplitForPurchase`; an unsealed
 * revision is omitted because `reconcileStatement` would refuse it.
 */
async function draftSplitsFor(
	db: Database,
	eventIds: string[],
): Promise<Map<string, DraftSplit>> {
	const out = new Map<string, DraftSplit>();
	if (eventIds.length === 0) return out;

	const rows = await db
		.select({
			eventId: creditCardPurchaseSplits.purchaseEventId,
			splitId: creditCardPurchaseSplits.id,
			revisionId: creditCardPurchaseSplitRevisions.id,
			revisionNo: creditCardPurchaseSplitRevisions.revisionNo,
			operation: creditCardPurchaseSplitRevisions.operation,
			userShare: creditCardPurchaseSplitRevisions.userShareAmount,
			sealedId: creditCardPurchaseSplitRevisionSeals.splitRevisionId,
		})
		.from(creditCardPurchaseSplits)
		.innerJoin(
			creditCardPurchaseSplitRevisions,
			eq(creditCardPurchaseSplitRevisions.splitId, creditCardPurchaseSplits.id),
		)
		.leftJoin(
			creditCardPurchaseSplitRevisionSeals,
			eq(
				creditCardPurchaseSplitRevisionSeals.splitRevisionId,
				creditCardPurchaseSplitRevisions.id,
			),
		)
		.where(inArray(creditCardPurchaseSplits.purchaseEventId, eventIds));
	const latest = new Map<string, (typeof rows)[number]>();
	for (const r of rows) {
		const seen = latest.get(r.splitId);
		if (!seen || r.revisionNo > seen.revisionNo) latest.set(r.splitId, r);
	}
	const active = [...latest.values()].filter(
		(r) => r.operation !== "VOID" && r.sealedId,
	);
	if (active.length === 0) return out;

	const items = await db
		.select({
			revisionId: creditCardPurchaseSplitRevisionItems.splitRevisionId,
			personId: creditCardPurchaseSplitRevisionItems.personId,
			shareAmount: creditCardPurchaseSplitRevisionItems.shareAmount,
		})
		.from(creditCardPurchaseSplitRevisionItems)
		.where(
			inArray(
				creditCardPurchaseSplitRevisionItems.splitRevisionId,
				active.map((r) => r.revisionId),
			),
		)
		.orderBy(creditCardPurchaseSplitRevisionItems.personId);
	const names = new Map<string, { no: number; name: string }>();
	const personIds = [...new Set(items.map((i) => i.personId))];
	if (personIds.length > 0) {
		for (const r of await db
			.select({
				personId: personRevisions.personId,
				no: personRevisions.revisionNo,
				name: personRevisions.displayName,
			})
			.from(personRevisions)
			.where(inArray(personRevisions.personId, personIds))) {
			const seen = names.get(r.personId);
			if (!seen || r.no > seen.no) names.set(r.personId, r);
		}
	}

	for (const r of active) {
		out.set(r.eventId, {
			splitRevisionId: r.revisionId,
			userShareAmount: r.userShare,
			participants: items
				.filter((i) => i.revisionId === r.revisionId)
				.map((i) => ({
					personId: i.personId,
					displayName: names.get(i.personId)?.name ?? "",
					shareAmount: i.shareAmount,
				})),
		});
	}
	return out;
}

/**
 * The evidence a user can choose from when reconciling a statement. It names
 * ids only; it proposes no components and no amounts for the statement.
 */
export async function getStatementReconciliationDraft(params: {
	db: Database;
	userId: string;
	cardId: string;
	statementId: string;
	after?: PurchaseCursor | undefined;
}): Promise<StatementReconciliationDraft> {
	const { db } = params;
	const userId = validateCcCanonicalUuid(params.userId, "userId");
	const cardId = validateCcCanonicalUuid(params.cardId, "cardId");
	const statementId = validateCcCanonicalUuid(
		params.statementId,
		"statementId",
	);

	const [stmt] = await db
		.select({ id: creditCardStatements.id })
		.from(creditCardStatements)
		.where(
			and(
				eq(creditCardStatements.id, statementId),
				eq(creditCardStatements.userId, userId),
				eq(creditCardStatements.creditCardId, cardId),
			),
		)
		.limit(1);
	const stmtRev = stmt && (await latestStatementRevision(db, statementId));
	if (!stmtRev) {
		throw new CreditCardError(
			"CREDIT_CARD_STATEMENT_NOT_FOUND",
			`statement "${statementId}" not found`,
		);
	}

	const rows = await listCreditCardPurchases({
		db,
		userId,
		cardId,
		eventType: "PURCHASE",
		status: "POSTED",
		limit: DRAFT_PURCHASE_LIMIT + 1,
		afterCursor: params.after,
	});
	const listed = rows.slice(0, DRAFT_PURCHASE_LIMIT);

	const last = listed.at(-1);
	const eventIds = listed.map((p) => p.eventId);
	const splits = await draftSplitsFor(db, eventIds);
	const elsewhere = await liveAllocationsElsewhere(
		db,
		userId,
		statementId,
		eventIds,
	);
	const refunded = refundedToCard(await refundsOf(db, userId));
	const purchases: ReconciliationDraftPurchase[] = listed.map((p) => {
		const used = elsewhere
			.filter((a) => a.eventId === p.eventId)
			.map((a) => ({ ...a, cents: parsePositiveMoneyString(a.amount).cents }));
		const left = (limit: bigint, taken: bigint): bigint =>
			limit > taken ? limit - taken : 0n;
		const free = left(
			parsePositiveMoneyString(p.amount).cents,
			sumCents(used) + (refunded.get(p.eventId) ?? 0n),
		);
		const split = splits.get(p.eventId);
		const ownerFree = (share: string, personId: string | null): string => {
			const mine = left(
				parseAggregateMoneyString(share).cents,
				sumCents(ownerLines(used, split?.splitRevisionId ?? "", personId)),
			);
			return formatCentsToMoney(mine < free ? mine : free);
		};
		return {
			eventId: p.eventId,
			purchaseDate: p.purchaseDate as string,
			amount: p.amount,
			merchant: p.merchant,
			remainingAmount: formatCentsToMoney(free),
			split: split
				? {
						...split,
						userRemainingAmount: ownerFree(split.userShareAmount, null),
						participants: split.participants.map((x) => ({
							...x,
							remainingAmount: ownerFree(x.shareAmount, x.personId),
						})),
					}
				: null,
			usedInStatements: [...new Set(used.map((a) => a.cycle))].sort(),
		};
	});

	return {
		statementRevisionId: stmtRev.id,
		statementAmount: stmtRev.statementAmount,
		purchases,
		nextCursor:
			rows.length > DRAFT_PURCHASE_LIMIT && last?.purchaseDate
				? {
						purchaseDate: last.purchaseDate,
						occurredAt: last.occurredAt.toISOString(),
						eventId: last.eventId,
					}
				: null,
	};
}
