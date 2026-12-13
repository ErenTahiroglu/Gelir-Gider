/**
 * Cash flow and obligations (S5): what can be spent now, the forecast, and the
 * figures of one month. Read only. Each claim on the money is counted once.
 */
import { and, eq, sql } from "drizzle-orm";
import { getEffectiveBasicLivingTarget } from "../budget/basic-living-config-v2";
import { listSupportReceiptClassifications } from "../budget/support-classification-v2";
import { formatIstanbulPurchaseDate } from "../credit-cards/calendar";
import { getServerNow } from "../credit-cards/clock";
import { resolveAuthoritativePurchaseSplitAsOf } from "../credit-cards/purchase-split-read";
import type { Database, DatabaseTransaction } from "../db/client";
import {
	canonicalTransactions,
	creditCardLedgerLinks,
	creditCardLiabilityEventRevisions,
	creditCardLiabilityEvents,
	creditCardStatementRevisions,
	creditCardStatements,
	familyFundedConsumptionRevisions,
	financialContextRevisions,
	incomeSources,
	journalEntries,
	journalLines,
	midasAccounts,
	personObligationRevisions,
	personObligations,
	personSettlementRevisions,
	personSettlements,
	transactionRevisions,
} from "../db/schema";
import { listIncomeEntitlements } from "../income/entitlements";
import { listIncomeReceipts } from "../income/receipts";
import { getMonthlyReferenceIncome } from "../income/reference";
import { upcomingInstallments } from "../installments/service";
import {
	formatCentsToMoney,
	formatSignedCentsToMoney,
	parseSignedAggregateMoneyString,
} from "../ledger/money";
import { currentRevisions } from "../lib/current-revisions";
import { getMidasLiquidityStateInTransaction } from "../midas/service";

export const CASH_FLOW_MODEL_VERSION = "cash-flow-1";
const HORIZONS = [30, 90, 180] as const;

export type CashFlowState =
	| "EXACT"
	| "QUALIFIED"
	| "UNAVAILABLE"
	| "NOT_APPLICABLE";

export interface Figure<T = string> {
	state: CashFlowState;
	value: T | null;
	reasons: string[];
}

export class CashFlowError extends Error {
	constructor(readonly code: "CASH_FLOW_INVALID_INPUT") {
		super(code);
		this.name = "CashFlowError";
	}
}

const figure = <T>(value: T, reasons: Iterable<string> = []): Figure<T> => {
	const list = [...new Set(reasons)].sort();
	return { state: list.length ? "QUALIFIED" : "EXACT", value, reasons: list };
};
const unavailable = <T>(...reasons: string[]): Figure<T> => ({
	state: "UNAVAILABLE",
	value: null,
	reasons,
});
const notApplicable = <T>(): Figure<T> => ({
	state: "NOT_APPLICABLE",
	value: null,
	reasons: [],
});

const cents = (value: string | null | undefined) =>
	parseSignedAggregateMoneyString(value ?? "0.00").cents;
const money = formatCentsToMoney;
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const sum = (values: bigint[]) => values.reduce((a, b) => a + b, 0n);

const addDays = (day: string, days: number) =>
	new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000)
		.toISOString()
		.slice(0, 10);

async function accountBalance(tx: DatabaseTransaction, accountId: string) {
	const [row] = await tx
		.select({
			credit: sql<string>`COALESCE(SUM(${journalLines.credit}) - SUM(${journalLines.debit}), 0)::text`,
		})
		.from(journalLines)
		.innerJoin(
			journalEntries,
			eq(journalEntries.id, journalLines.journalEntryId),
		)
		.where(
			and(
				eq(journalLines.accountId, accountId),
				eq(journalEntries.status, "POSTED"),
			),
		);
	return cents(row?.credit);
}

/** Money the owner owes people: what is still open, and what was recorded. */
async function payablesOf(tx: DatabaseTransaction, userId: string) {
	const obligations = currentRevisions(
		await tx
			.select({
				id: personObligationRevisions.obligationId,
				revisionNo: personObligationRevisions.revisionNo,
				operation: personObligationRevisions.operation,
				principal: personObligationRevisions.principalAmount,
				dueDate: personObligationRevisions.dueDate,
				occurredAt: personObligationRevisions.occurredAt,
				budgetCategory: personObligationRevisions.budgetCategory,
			})
			.from(personObligationRevisions)
			.innerJoin(
				personObligations,
				eq(personObligations.id, personObligationRevisions.obligationId),
			)
			.where(
				and(
					eq(personObligations.userId, userId),
					eq(personObligations.direction, "PAYABLE"),
				),
			),
		(row) => row.id,
	);
	const settled = currentRevisions(
		await tx
			.select({
				id: personSettlementRevisions.settlementId,
				obligationId: personSettlements.obligationId,
				revisionNo: personSettlementRevisions.revisionNo,
				operation: personSettlementRevisions.operation,
				applied: personSettlementRevisions.appliedAmount,
			})
			.from(personSettlementRevisions)
			.innerJoin(
				personSettlements,
				eq(personSettlements.id, personSettlementRevisions.settlementId),
			)
			.where(eq(personSettlements.userId, userId)),
		(row) => row.id,
	);
	return obligations.map((o) => ({
		...o,
		remaining: max(
			0n,
			cents(o.principal) -
				sum(
					settled
						.filter((s) => s.obligationId === o.id)
						.map((s) => cents(s.applied)),
				),
		),
	}));
}

async function openStatementsOf(tx: DatabaseTransaction, userId: string) {
	return currentRevisions(
		await tx
			.select({
				id: creditCardStatementRevisions.statementId,
				cardId: creditCardStatements.creditCardId,
				bucketId: creditCardStatements.midasReserveBucketId,
				revisionNo: creditCardStatementRevisions.revisionNo,
				operation: creditCardStatementRevisions.operation,
				status: creditCardStatementRevisions.status,
				amount: creditCardStatementRevisions.statementAmount,
				dueDate: creditCardStatementRevisions.dueDate,
			})
			.from(creditCardStatementRevisions)
			.innerJoin(
				creditCardStatements,
				eq(creditCardStatements.id, creditCardStatementRevisions.statementId),
			)
			.where(eq(creditCardStatements.userId, userId)),
		(row) => row.id,
	).filter((s) => s.status === "OPEN");
}

/** Card debt that is on no open statement, per card. */
async function unbilledByCardOf(
	tx: DatabaseTransaction,
	userId: string,
	open: Awaited<ReturnType<typeof openStatementsOf>>,
) {
	const links = await tx
		.select({
			cardId: creditCardLedgerLinks.creditCardId,
			accountId: creditCardLedgerLinks.liabilityAccountId,
		})
		.from(creditCardLedgerLinks)
		.where(eq(creditCardLedgerLinks.userId, userId));
	const byCard = new Map<string, bigint>();
	let exceeds = false;
	for (const link of links) {
		const debt = await accountBalance(tx, link.accountId);
		const billed = sum(
			open.filter((s) => s.cardId === link.cardId).map((s) => cents(s.amount)),
		);
		// Statement amounts are typed by hand; fees can exceed the recorded debt.
		if (billed > debt) exceeds = true;
		byCard.set(link.cardId, max(0n, debt - billed));
	}
	return { byCard, exceeds };
}

/** Money on the account that is set aside for something other than a card. */
function earmarksOf(
	buckets: Array<{ bucketId: string; bucketType: string; balance: string }>,
) {
	const of = (keep: (type: string) => boolean) =>
		sum(buckets.filter((b) => keep(b.bucketType)).map((b) => cents(b.balance)));
	return {
		bucketBalance: new Map(buckets.map((b) => [b.bucketId, cents(b.balance)])),
		emergency: of((t) => t === "CORE_EMERGENCY_FUND"),
		otherEarmarks: of(
			(t) => t !== "CORE_EMERGENCY_FUND" && t !== "CREDIT_CARD_RESERVE",
		),
	};
}

/**
 * Cash at the end of a short window: what falls due in it against cash and the
 * income expected in it. Unlike spendable money, card debt that is not yet on
 * a statement does not count. Null without a liquidity account.
 */
export async function projectedCash(
	tx: DatabaseTransaction,
	userId: string,
	today: string,
	days: number,
): Promise<bigint | null> {
	const [midas] = await tx
		.select({ id: midasAccounts.id })
		.from(midasAccounts)
		.where(eq(midasAccounts.userId, userId))
		.limit(1);
	if (!midas) return null;
	const state = await getMidasLiquidityStateInTransaction({
		tx,
		userId,
		midasAccountId: midas.id,
	});
	const snapshot = tx as unknown as Database;
	const end = addDays(today, days);
	const { bucketBalance, emergency, otherEarmarks } = earmarksOf(state.buckets);
	const due = (await openStatementsOf(tx, userId)).filter(
		(s) => s.dueDate <= end,
	);
	const dueBuckets = new Set(due.map((s) => s.bucketId));
	// A reserve for a later statement is money already set aside.
	const laterReserves = sum(
		state.buckets
			.filter(
				(b) =>
					b.bucketType === "CREDIT_CARD_RESERVE" && !dueBuckets.has(b.bucketId),
			)
			.map((b) => cents(b.balance)),
	);
	const statements = sum(
		due.map((s) => max(cents(s.amount), bucketBalance.get(s.bucketId) ?? 0n)),
	);
	const owed = sum(
		(await payablesOf(tx, userId))
			.filter((p) => !p.dueDate || p.dueDate <= end)
			.map((p) => p.remaining),
	);
	const inflow = sum(
		(await listIncomeEntitlements({ db: snapshot, userId }))
			.filter(
				(e) =>
					e.status === "ACTIVE" &&
					e.expectedReceiptOn !== null &&
					e.expectedReceiptOn >= today &&
					e.expectedReceiptOn <= end,
			)
			.map((e) => cents(e.outstandingAmount)),
	);
	const living = await getEffectiveBasicLivingTarget({
		db: snapshot,
		userId,
		periodMonth: today.slice(0, 7),
	});
	const spend = living
		? (cents(living.monthlyTargetAmount) * BigInt(days)) / 30n
		: 0n;
	return (
		cents(state.physicalBalance) -
		emergency -
		otherEarmarks -
		laterReserves -
		statements -
		owed +
		inflow -
		spend
	);
}

/**
 * Stated ends of active regular and support sources, by the rule of
 * income-end.ts: a confirmed fact replaces the source date.
 */
export async function confirmedIncomeEnds(
	tx: DatabaseTransaction,
	userId: string,
): Promise<Array<{ sourceId: string; date: string }>> {
	const sources = await tx
		.select()
		.from(incomeSources)
		.where(eq(incomeSources.userId, userId));
	const facts = await incomeEndFacts(tx, userId);
	return sources.flatMap((s) => {
		if (s.archivedAt || (s.nature !== "REGULAR" && s.nature !== "SUPPORT")) {
			return [];
		}
		const date =
			facts.find(
				(f) => f.incomeSourceId === s.id && f.certainty === "CONFIRMED",
			)?.effectiveDate ?? s.activeUntil;
		return date ? [{ sourceId: s.id, date }] : [];
	});
}

async function incomeEndFacts(tx: DatabaseTransaction, userId: string) {
	return currentRevisions(
		await tx
			.select()
			.from(financialContextRevisions)
			.where(
				and(
					eq(financialContextRevisions.userId, userId),
					eq(financialContextRevisions.dimension, "INCOME_END"),
				),
			),
		(row) => row.contextId,
	).filter((f) => f.state !== "UNCERTAIN");
}

async function spendableNow(
	tx: DatabaseTransaction,
	userId: string,
	today: string,
	payables: Awaited<ReturnType<typeof payablesOf>>,
) {
	const [midas] = await tx
		.select({ id: midasAccounts.id })
		.from(midasAccounts)
		.where(eq(midasAccounts.userId, userId))
		.limit(1);
	if (!midas) return null;
	const state = await getMidasLiquidityStateInTransaction({
		tx,
		userId,
		midasAccountId: midas.id,
	});

	const reasons = new Set(["ONLY_MIDAS_COUNTED"]);
	const open = await openStatementsOf(tx, userId);
	const { byCard, exceeds } = await unbilledByCardOf(tx, userId, open);
	if (exceeds) reasons.add("STATEMENT_EXCEEDS_RECORDED_DEBT");
	const unbilled = sum([...byCard.values()]);
	if (open.length > 0) reasons.add("STATEMENTS_ENTERED_BY_HAND");

	const { bucketBalance, emergency, otherEarmarks } = earmarksOf(state.buckets);
	const openBuckets = new Set(open.map((s) => s.bucketId));
	const orphanReserves = sum(
		state.buckets
			.filter(
				(b) =>
					b.bucketType === "CREDIT_CARD_RESERVE" &&
					!openBuckets.has(b.bucketId),
			)
			.map((b) => cents(b.balance)),
	);
	const liquidity = cents(state.physicalBalance);
	// All card debt counts in each horizon, so billing it cannot free cash. A
	// reserve covers its statement; it is not a second claim.
	const statements =
		orphanReserves +
		sum(
			open.map((s) =>
				max(cents(s.amount), bucketBalance.get(s.bucketId) ?? 0n),
			),
		);

	return (days: number) => {
		const end = addDays(today, days);
		const due = payables.filter((p) => !p.dueDate || p.dueDate <= end);
		const owed = sum(due.map((p) => p.remaining));
		const why = new Set(reasons);
		if (due.some((p) => !p.dueDate && p.remaining > 0n)) {
			why.add("DEBT_WITHOUT_DUE_DATE");
		}
		return {
			spendable: figure(
				formatSignedCentsToMoney(
					liquidity - emergency - otherEarmarks - statements - unbilled - owed,
				),
				why,
			),
			parts: {
				liquidity: money(liquidity),
				emergency: money(emergency),
				otherEarmarks: money(otherEarmarks),
				statements: money(statements),
				unbilledCardDebt: money(unbilled),
				payables: money(owed),
			},
		};
	};
}

async function incomeEnds(
	tx: DatabaseTransaction,
	userId: string,
	today: string,
) {
	const reference = await getMonthlyReferenceIncome({
		db: tx as unknown as Database,
		userId,
		asOf: getServerNow(),
	});
	const sources = await tx
		.select()
		.from(incomeSources)
		.where(eq(incomeSources.userId, userId));
	const facts = await incomeEndFacts(tx, userId);
	const endOf = (sourceId: string, certainty: string) => {
		const stated = facts.find(
			(f) => f.incomeSourceId === sourceId && f.certainty === certainty,
		)?.effectiveDate;
		if (certainty !== "CONFIRMED") return stated;
		// The rule of income-end.ts: the confirmed fact replaces the source date.
		const column = sources.find((s) => s.id === sourceId)?.activeUntil;
		return stated ?? column ?? undefined;
	};
	const recurring = reference.sources
		.filter((s) => s.nature === "REGULAR")
		.map((s) => ({
			sourceId: s.sourceId,
			name: s.name,
			amount: cents(s.referenceAmount),
			confirmedEnd: endOf(s.sourceId, "CONFIRMED"),
			forecastEnd: endOf(s.sourceId, "FORECAST"),
		}));
	const total = sum(recurring.map((s) => s.amount));

	return (days: number) => {
		const end = addDays(today, days);
		if (total === 0n) {
			return {
				state: "UNAVAILABLE" as const,
				confirmedShareBp: null,
				forecastShareBp: null,
				sources: [],
				reasons: ["NO_RECURRING_INCOME_AMOUNT"],
			};
		}
		const within = (day: string | undefined) =>
			day !== undefined && day >= today && day <= end;
		const share = (pick: (s: (typeof recurring)[number]) => boolean) =>
			Number(
				(sum(recurring.filter(pick).map((s) => s.amount)) * 10_000n) / total,
			);
		const reasons = recurring.some((s) => s.amount === 0n)
			? ["SOURCE_WITHOUT_AMOUNT"]
			: [];
		return {
			state: reasons.length ? ("QUALIFIED" as const) : ("EXACT" as const),
			confirmedShareBp: share((s) => within(s.confirmedEnd)),
			forecastShareBp: share(
				(s) => !within(s.confirmedEnd) && within(s.forecastEnd),
			),
			sources: recurring
				.filter((s) => within(s.confirmedEnd) || within(s.forecastEnd))
				.map((s) => ({
					name: s.name,
					confirmedEnd: s.confirmedEnd ?? null,
					forecastEnd: s.forecastEnd ?? null,
				})),
			reasons,
		};
	};
}

async function monthFigures(
	tx: DatabaseTransaction,
	userId: string,
	month: string,
	payables: Awaited<ReturnType<typeof payablesOf>>,
) {
	const [year, number] = month.split("-").map(Number) as [number, number];
	// Istanbul is UTC+3 all year.
	const from = new Date(Date.UTC(year, number - 1, 1, -3));
	const to = new Date(Date.UTC(year, number, 1, -3));
	const inMonth = (at: Date) => at >= from && at < to;
	const reasons = new Set(["RECORDS_MAY_BE_INCOMPLETE"]);
	let outflow = 0n;

	const purchases = currentRevisions(
		await tx
			.select({
				id: creditCardLiabilityEventRevisions.eventId,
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
			),
		(row) => row.id,
	).filter((p) => inMonth(p.occurredAt));
	for (const p of purchases) {
		if (p.budgetCategory === "UNCLASSIFIED") {
			reasons.add("UNCLASSIFIED_SPENDING");
		}
		if (!p.budgetCategory?.startsWith("MANDATORY")) continue;
		const gross = cents(p.amount);
		const split = await resolveAuthoritativePurchaseSplitAsOf({
			db: tx,
			userId,
			purchaseEventId: p.id,
			asOf: getServerNow(),
			expectedPurchaseCents: gross,
		});
		if (split.kind === "UNRESOLVED") reasons.add("SPLIT_UNRESOLVED");
		outflow += split.kind === "ACTIVE" ? split.userShareCents : gross;
	}

	const manual = currentRevisions(
		await tx
			.select({
				id: transactionRevisions.transactionId,
				revisionNo: transactionRevisions.revisionNo,
				operation: transactionRevisions.operation,
				payload: transactionRevisions.payload,
				occurredAt: transactionRevisions.occurredAt,
			})
			.from(transactionRevisions)
			.innerJoin(
				canonicalTransactions,
				eq(canonicalTransactions.id, transactionRevisions.transactionId),
			)
			.where(
				and(
					eq(canonicalTransactions.userId, userId),
					eq(canonicalTransactions.kind, "MANUAL_EXPENSE"),
				),
			),
		(row) => row.id,
	).filter((m) => inMonth(m.occurredAt));
	for (const m of manual) {
		const payload = m.payload as { amount?: string; budgetCategory?: string };
		if (payload.budgetCategory?.startsWith("MANDATORY")) {
			outflow += cents(payload.amount);
		}
	}

	const family = currentRevisions(
		await tx
			.select()
			.from(familyFundedConsumptionRevisions)
			.where(eq(familyFundedConsumptionRevisions.userId, userId)),
		(row) => row.consumptionId,
	).filter(
		(f) =>
			f.purchaseDate.slice(0, 7) === month &&
			f.beneficiary === "SELF" &&
			f.budgetCategory === "MANDATORY_EXPENSE",
	);
	outflow += sum(family.map((f) => cents(f.amount)));

	const debts = payables.filter((p) => inMonth(p.occurredAt));
	if (debts.some((p) => p.budgetCategory === "UNCLASSIFIED")) {
		reasons.add("UNCLASSIFIED_SPENDING");
	}
	outflow += sum(
		debts
			.filter((p) => p.budgetCategory === "MANDATORY_EXPENSE")
			.map((p) => cents(p.principal)),
	);

	const natures = new Map(
		(
			await tx
				.select({ id: incomeSources.id, nature: incomeSources.nature })
				.from(incomeSources)
				.where(eq(incomeSources.userId, userId))
		).map((s) => [s.id, s.nature]),
	);
	const roles = new Map(
		(
			await listSupportReceiptClassifications({
				db: tx as unknown as Database,
				userId,
			})
		).map((c) => [c.incomeReceiptId, c.supportRole]),
	);
	const receipts = (
		await listIncomeReceipts({ db: tx as unknown as Database, userId })
	).filter((r) => r.status === "ACTIVE" && inMonth(r.receivedAt));
	let independent = 0n;
	let support = 0n;
	const supportReasons = new Set(["RECORDS_MAY_BE_INCOMPLETE"]);
	for (const receipt of receipts) {
		const nature = natures.get(receipt.sourceId);
		if (nature === "REGULAR" || nature === "EXTRA") {
			independent += cents(receipt.amount);
		} else if (nature === "SUPPORT") {
			const role = roles.get(receipt.incomeReceiptId);
			if (!role) supportReasons.add("SUPPORT_ROLE_MISSING");
			else if (role !== "OTHER_GIFT") support += cents(receipt.amount);
		}
	}

	return {
		month,
		necessaryOutflow: figure(money(outflow), reasons),
		independentIncome: figure(money(independent), [
			"RECORDS_MAY_BE_INCOMPLETE",
		]),
		coverageBp:
			outflow === 0n
				? notApplicable<number>()
				: figure(Number((independent * 10_000n) / outflow), reasons),
		deficit: figure(money(max(0n, outflow - independent)), reasons),
		familySupport: figure(money(support), supportReasons),
	};
}

export async function getCashFlow(
	db: Database,
	userId: string,
	query: { month?: string | undefined },
) {
	const now = getServerNow();
	const today = formatIstanbulPurchaseDate(now);
	const lastComplete = addDays(`${today.slice(0, 7)}-01`, -1).slice(0, 7);
	const month = query.month ?? lastComplete;
	if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month > today.slice(0, 7)) {
		throw new CashFlowError("CASH_FLOW_INVALID_INPUT");
	}
	// One snapshot, so the parts of a figure agree with each other.
	return db.transaction(
		async (tx) => {
			const snapshot = tx as unknown as Database;
			const payables = await payablesOf(tx, userId);
			const spendable = await spendableNow(tx, userId, today, payables);
			const ends = await incomeEnds(tx, userId, today);
			const living = await getEffectiveBasicLivingTarget({
				db: snapshot,
				userId,
				periodMonth: today.slice(0, 7),
			});
			const expected = (
				await listIncomeEntitlements({ db: snapshot, userId })
			).filter((e) => e.status === "ACTIVE" && cents(e.outstandingAmount) > 0n);

			const { byCard } = await unbilledByCardOf(
				tx,
				userId,
				await openStatementsOf(tx, userId),
			);
			const installments = await upcomingInstallments(
				tx,
				userId,
				today,
				byCard,
			);

			return {
				modelVersion: CASH_FLOW_MODEL_VERSION,
				asOf: now.toISOString(),
				today,
				horizons: HORIZONS.map((days) => {
					const end = addDays(today, days);
					const reasons = new Set(["FORECAST"]);
					if (expected.some((e) => e.expectedReceiptOn === null)) {
						reasons.add("EXPECTED_INCOME_WITHOUT_DATE");
					}
					if (expected.some((e) => e.overdue)) reasons.add("INCOME_OVERDUE");
					const inflow = sum(
						expected
							.filter(
								(e) =>
									e.expectedReceiptOn !== null &&
									e.expectedReceiptOn >= today &&
									e.expectedReceiptOn <= end,
							)
							.map((e) => cents(e.outstandingAmount)),
					);
					const at = spendable?.(days);
					return {
						days,
						spendable:
							at?.spendable ?? unavailable<string>("NO_LIQUIDITY_ACCOUNT"),
						parts: at?.parts ?? null,
						forecastInflow: figure(money(inflow), reasons),
						forecastOutflow: living
							? figure(
									money(cents(living.monthlyTargetAmount) * BigInt(days / 30)),
									["FORECAST"],
								)
							: unavailable<string>("NO_LIVING_TARGET"),
						incomeEnding: ends(days),
						installmentsDue: figure(
							money(installments(end).cents),
							installments(end).reasons,
						),
					};
				}),
				window: await monthFigures(tx, userId, month, payables),
			};
		},
		{ isolationLevel: "repeatable read" },
	);
}
