/**
 * Refunds of purchases (REV.31). The money, or the debt of the card, moves on
 * the day of the refund, and the personal spending of that period goes down.
 * The purchase stays as it was. A refund is not income, and not a correction.
 */
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { formatIstanbulPurchaseDate } from "../credit-cards/calendar";
import { getServerNow } from "../credit-cards/clock";
import { ensureCreditCardLedgerLinkInTransaction } from "../credit-cards/ledger-provisioning";
import { resolveAuthoritativePurchaseSplitAsOf } from "../credit-cards/purchase-split-read";
import type {
	Database,
	DatabaseOrTransaction,
	DatabaseTransaction,
} from "../db/client";
import {
	type CreditCardPurchaseBudgetCategory,
	creditCardLiabilityEventRevisions,
	creditCardLiabilityEvents,
	mapPurchaseCategoryToSystemRole,
} from "../db/schema/credit-card-ledger";
import { creditCardRevisions, creditCards } from "../db/schema/credit-cards";
import { people as peopleTable } from "../db/schema/people";
import {
	canonicalTransactions,
	transactionRevisions,
} from "../db/schema/transactions";
import { computeSha256Hex } from "../imports/fingerprint";
import {
	formatCentsToMoney as money,
	parseMoneyString,
	parsePositiveMoneyString,
} from "../ledger/money";
import { ensureUserExpenseSystemAccountsInTransaction } from "../ledger/system-expense-accounts";
import { causedBy } from "../lib/caused-by";
import { isMidasShort } from "../midas/short";
import {
	areMoneyAccounts,
	instantOfDay,
	isDayUpTo,
	usedKey,
} from "../own-money/service";
import { PeopleError } from "../people/errors";
import {
	getObligationActiveSettledAmountCentsInTransaction,
	recordPersonPayableExpense,
	voidPersonObligation,
} from "../people/obligations";
import {
	createSettlementCoreInTransaction,
	voidPersonSettlement,
} from "../people/settlements";
import {
	createCanonicalTransactionWithLedgerInTransaction,
	voidCanonicalTransactionWithLedgerInTransaction,
} from "../transactions/ledger-lifecycle";
import {
	PRODUCT_HTTP_SOURCE_TYPE,
	USER_VOID_REASON_CODE,
} from "../transactions/product-read-v2";
import {
	createCanonicalTransactionInTransaction,
	voidCanonicalTransactionInTransaction,
} from "../transactions/service";
import {
	REFUND_KIND,
	type RefundFields,
	type RefundPayload,
	type RefundPerson,
	type RefundShare,
	refundRevisions,
	refundsOf,
} from "./read";

const STATUS = {
	REFUND_INVALID_INPUT: 400,
	REFUND_ACCOUNT_INVALID: 400,
	REFUND_PURCHASE_NOT_FOUND: 404,
	REFUND_NOT_FOUND: 404,
	REFUND_TOO_MUCH: 409,
	REFUND_BEFORE_PURCHASE: 409,
	REFUND_SPLIT_UNRESOLVED: 409,
	REFUND_PERSON_ARCHIVED: 409,
	REFUND_SHARE_ALREADY_PAID: 409,
	REFUND_ACCOUNT_SHORT: 409,
	REFUND_ALREADY_VOID: 409,
	REFUND_REVISION_CONFLICT: 409,
	REFUND_IDEMPOTENCY_CONFLICT: 409,
} as const;
export type RefundErrorCode = keyof typeof STATUS;

export class RefundError extends Error {
	readonly status: 400 | 404 | 409;
	constructor(readonly code: RefundErrorCode) {
		super(code);
		this.name = "RefundError";
		this.status = STATUS[code];
	}
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const invalid = () => new RefundError("REFUND_INVALID_INPUT");
const uuid = (value: unknown) => {
	if (typeof value !== "string" || !UUID.test(value)) throw invalid();
	return value.toLowerCase();
};
const amountOf = (value: unknown) => {
	try {
		return parsePositiveMoneyString(value).normalized;
	} catch {
		throw invalid();
	}
};
const cents = (value: string) => parseMoneyString(value).cents;
const isNone = (value: unknown) => value === undefined || value === null;

export interface RefundInput {
	purchaseKind: unknown;
	purchaseId: unknown;
	amount: unknown;
	accountId?: unknown;
	occurredOn: unknown;
	shares?: unknown;
	idempotencyKey: string;
}

function checkedKey(key: string) {
	if (!key?.trim() || key.length > 128) throw invalid();
	return key.trim();
}

function checkedShares(value: unknown): RefundShare[] | null {
	if (isNone(value)) return null;
	if (!Array.isArray(value) || value.length > 9) throw invalid();
	const shares = value.map((share) => ({
		personId: uuid(share?.personId),
		amount: amountOf(share?.amount),
	}));
	if (new Set(shares.map((s) => s.personId)).size !== shares.length) {
		throw invalid();
	}
	return shares.sort((a, b) => (a.personId < b.personId ? -1 : 1));
}

function normalize(input: RefundInput, today: string): RefundFields {
	const { purchaseKind, occurredOn } = input;
	if (purchaseKind !== "CARD" && purchaseKind !== "MANUAL") throw invalid();
	if (!isDayUpTo(occurredOn, today)) throw invalid();
	const accountId = isNone(input.accountId) ? null : uuid(input.accountId);
	const shares = checkedShares(input.shares);
	// Cash has no card to go back to, and a cash expense is never shared.
	if (purchaseKind === "MANUAL" && (!accountId || shares)) throw invalid();
	return {
		purchaseKind,
		purchaseId: uuid(input.purchaseId),
		amount: amountOf(input.amount),
		accountId,
		occurredOn,
		shares,
	};
}

const sameRequest = (stored: RefundPayload, fields: RefundFields) =>
	(Object.keys(fields) as (keyof RefundFields)[]).every((name) =>
		name === "shares"
			? JSON.stringify(stored.shares?.map((s) => [s.personId, s.amount])) ===
				JSON.stringify(fields.shares?.map((s) => [s.personId, s.amount]))
			: stored[name] === fields[name],
	);

/** The refusals of the database and of the debts, in the words of a refund. */
function refusal(err: unknown): unknown {
	if (err instanceof PeopleError) {
		if (err.code === "PEOPLE_NOT_ACTIVE") {
			return new RefundError("REFUND_PERSON_ARCHIVED");
		}
		if (err.code === "PEOPLE_SETTLEMENT_BEFORE_DEBT") {
			return new RefundError("REFUND_BEFORE_PURCHASE");
		}
		if (err.code === "PEOPLE_OBLIGATION_SETTLEMENT_CONFLICT") {
			return new RefundError("REFUND_SHARE_ALREADY_PAID");
		}
		if (err.code === "MONEY_SET_ASIDE") {
			return new RefundError("REFUND_ACCOUNT_SHORT");
		}
	}
	if (isMidasShort(err)) return new RefundError("REFUND_ACCOUNT_SHORT");
	for (const code of [
		"REFUND_TOO_MUCH",
		"REFUND_BEFORE_PURCHASE",
		"REFUND_PURCHASE_NOT_FOUND",
	] as const) {
		if (causedBy(err, code)) return new RefundError(code);
	}
	return err;
}

/** One writer of refunds per user, so a replay cannot race its request. */
async function locked<T>(
	db: Database,
	userId: string,
	work: (tx: DatabaseTransaction) => Promise<T>,
) {
	try {
		return await db.transaction(async (tx) => {
			await tx.execute(
				sql`select pg_advisory_xact_lock(hashtextextended(${`refund:${userId}`}, 0))`,
			);
			return work(tx);
		});
	} catch (err) {
		throw refusal(err);
	}
}

interface Purchase {
	transactionId: string;
	cents: bigint;
	budgetCategory: CreditCardPurchaseBudgetCategory;
	cardId: string | null;
	occurredOn: string;
}

async function purchaseOf(
	db: DatabaseOrTransaction,
	userId: string,
	kind: RefundFields["purchaseKind"],
	id: string,
): Promise<Purchase> {
	if (kind === "CARD") {
		const [row] = await db
			.select({
				transactionId: creditCardLiabilityEvents.canonicalTransactionId,
				cardId: creditCardLiabilityEvents.creditCardId,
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
					eq(creditCardLiabilityEvents.id, id),
					eq(creditCardLiabilityEvents.userId, userId),
					eq(creditCardLiabilityEvents.eventType, "PURCHASE"),
				),
			)
			.orderBy(desc(creditCardLiabilityEventRevisions.revisionNo))
			.limit(1);
		if (!row || row.operation === "VOID") {
			throw new RefundError("REFUND_PURCHASE_NOT_FOUND");
		}
		return {
			transactionId: row.transactionId,
			cents: cents(row.amount),
			budgetCategory: (row.budgetCategory ??
				"UNCLASSIFIED") as CreditCardPurchaseBudgetCategory,
			cardId: row.cardId,
			occurredOn: formatIstanbulPurchaseDate(row.occurredAt),
		};
	}
	const [row] = await db
		.select({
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
				eq(canonicalTransactions.id, id),
				eq(canonicalTransactions.userId, userId),
				eq(canonicalTransactions.kind, "MANUAL_EXPENSE"),
			),
		)
		.orderBy(desc(transactionRevisions.revisionNo))
		.limit(1);
	if (!row || row.operation === "VOID") {
		throw new RefundError("REFUND_PURCHASE_NOT_FOUND");
	}
	const payload = row.payload as {
		amount: string;
		budgetCategory: CreditCardPurchaseBudgetCategory;
	};
	return {
		transactionId: id,
		cents: cents(payload.amount),
		budgetCategory: payload.budgetCategory,
		cardId: null,
		occurredOn: formatIstanbulPurchaseDate(row.occurredAt),
	};
}

/** What each party bore of the purchase, and what came back to them so far. */
async function partiesOf(
	db: DatabaseOrTransaction,
	userId: string,
	fields: Pick<RefundFields, "purchaseKind" | "purchaseId">,
	purchase: Purchase,
) {
	const refunds = (await refundsOf(db, userId)).filter(
		(r) => r.purchaseTransactionId === purchase.transactionId,
	);
	const split =
		fields.purchaseKind === "CARD"
			? await resolveAuthoritativePurchaseSplitAsOf({
					db,
					userId,
					purchaseEventId: fields.purchaseId,
					asOf: getServerNow(),
					expectedPurchaseCents: purchase.cents,
				})
			: ({ kind: "NO_SPLIT" } as const);
	if (split.kind === "UNRESOLVED") {
		throw new RefundError("REFUND_SPLIT_UNRESOLVED");
	}
	const people = (split.kind === "ACTIVE" ? split.participants : [])
		.map((p) => ({
			personId: p.personId,
			obligationId: p.personObligationId,
			share: p.shareCents,
			refunded: refunds
				.flatMap((r) => r.people)
				.filter((r) => r.personId === p.personId)
				.reduce((total, r) => total + cents(r.amount), 0n),
		}))
		.sort((a, b) => (a.personId < b.personId ? -1 : 1));
	return {
		refunds,
		owner: {
			share: split.kind === "ACTIVE" ? split.userShareCents : purchase.cents,
			refunded: refunds.reduce((total, r) => total + r.userCents, 0n),
		},
		people,
	};
}
type Parties = Awaited<ReturnType<typeof partiesOf>>;

/**
 * An amount over the parts that are left, in the same proportion, to the kuruş;
 * the kuruş that remain go to the largest fractions, the owner first. Nobody
 * gets more than the own part, because the amount is at most their sum.
 */
export function inProportion(amount: bigint, left: bigint[]): bigint[] {
	const total = left.reduce((sum, part) => sum + part, 0n);
	const exact = left.map((part, i) => ({
		i,
		whole: (amount * part) / total,
		rest: (amount * part) % total,
	}));
	let over = amount - exact.reduce((sum, e) => sum + e.whole, 0n);
	const result = exact.map((e) => e.whole);
	for (const { i } of [...exact].sort(
		(a, b) => Number(b.rest > a.rest) - Number(b.rest < a.rest) || a.i - b.i,
	)) {
		if (over-- <= 0n) break;
		result[i] = (result[i] as bigint) + 1n;
	}
	return result;
}

/** The parts of this refund: of the owner first, then of each person. */
function divide(fields: RefundFields, { owner, people }: Parties): bigint[] {
	const amount = cents(fields.amount);
	const left = [owner, ...people].map((p) => p.share - p.refunded);
	if (amount > left.reduce((sum, part) => sum + part, 0n)) {
		throw new RefundError("REFUND_TOO_MUCH");
	}
	if (!fields.shares) return inProportion(amount, left);
	const given = new Map(
		fields.shares.map((s) => [s.personId, cents(s.amount)]),
	);
	const parts = people.map((p) => given.get(p.personId) ?? 0n);
	const others = parts.reduce((sum, part) => sum + part, 0n);
	if (fields.shares.some((s) => !people.some((p) => p.personId === s.personId)))
		throw invalid();
	const all = [amount - others, ...parts];
	if (all.some((part, i) => part < 0n || part > (left[i] as bigint))) {
		throw new RefundError("REFUND_TOO_MUCH");
	}
	return all;
}

/** Locks what a correction of the purchase locks, in the same order. */
async function lockPurchase(
	tx: DatabaseTransaction,
	userId: string,
	fields: RefundFields,
) {
	if (fields.purchaseKind !== "CARD") {
		await tx
			.select({ id: canonicalTransactions.id })
			.from(canonicalTransactions)
			.where(
				and(
					eq(canonicalTransactions.id, fields.purchaseId),
					eq(canonicalTransactions.userId, userId),
				),
			)
			.for("update");
		return;
	}
	const [event] = await tx
		.select({ cardId: creditCardLiabilityEvents.creditCardId })
		.from(creditCardLiabilityEvents)
		.where(
			and(
				eq(creditCardLiabilityEvents.id, fields.purchaseId),
				eq(creditCardLiabilityEvents.userId, userId),
			),
		);
	if (!event) throw new RefundError("REFUND_PURCHASE_NOT_FOUND");
	await tx
		.select({ id: creditCards.id })
		.from(creditCards)
		.where(eq(creditCards.id, event.cardId))
		.for("update");
	await tx
		.select({ id: creditCardLiabilityEvents.id })
		.from(creditCardLiabilityEvents)
		.where(eq(creditCardLiabilityEvents.id, fields.purchaseId))
		.for("update");
}

/** People before accounts, as in a repayment: else each can wait for the other. */
async function lockPeople(
	tx: DatabaseTransaction,
	people: { personId: string }[],
) {
	if (people.length === 0) return;
	await tx
		.select({ id: peopleTable.id })
		.from(peopleTable)
		.where(
			inArray(
				peopleTable.id,
				people.map((p) => p.personId),
			),
		)
		.orderBy(asc(peopleTable.id))
		.for("update");
}

async function destinationOf(
	tx: DatabaseTransaction,
	userId: string,
	fields: RefundFields,
	purchase: Purchase,
) {
	if (fields.accountId) {
		if (!(await areMoneyAccounts(tx, userId, [fields.accountId]))) {
			throw new RefundError("REFUND_ACCOUNT_INVALID");
		}
		return fields.accountId;
	}
	const cardId = purchase.cardId as string;
	const [card] = await tx
		.select({ status: creditCardRevisions.status })
		.from(creditCardRevisions)
		.where(eq(creditCardRevisions.creditCardId, cardId))
		.orderBy(desc(creditCardRevisions.revisionNo))
		.limit(1);
	if (card?.status !== "ACTIVE") {
		throw new RefundError("REFUND_ACCOUNT_INVALID");
	}
	return ensureCreditCardLedgerLinkInTransaction(tx, userId, cardId);
}

/** The people services open a transaction; inside one it is a savepoint. */
const within = (tx: DatabaseTransaction) => tx as unknown as Database;

export async function recordRefund(
	db: Database,
	userId: string,
	input: RefundInput,
) {
	const key = checkedKey(input.idempotencyKey);
	const now = getServerNow();
	const fields = normalize(input, formatIstanbulPurchaseDate(now));
	return locked(db, userId, async (tx) => {
		const used = await usedKey(tx, userId, key);
		if (used) {
			if (
				used.kind !== REFUND_KIND ||
				used.operation !== "CREATE" ||
				!sameRequest(used.payload as unknown as RefundPayload, fields)
			) {
				throw new RefundError("REFUND_IDEMPOTENCY_CONFLICT");
			}
			return { id: used.id, revisionNo: 1, idempotentReplay: true };
		}
		await lockPurchase(tx, userId, fields);
		const purchase = await purchaseOf(
			tx,
			userId,
			fields.purchaseKind,
			fields.purchaseId,
		);
		if (fields.occurredOn < purchase.occurredOn) {
			throw new RefundError("REFUND_BEFORE_PURCHASE");
		}
		const parties = await partiesOf(tx, userId, fields, purchase);
		await lockPeople(tx, parties.people);
		const [ownerPart, ...parts] = divide(fields, parties) as [
			bigint,
			...bigint[],
		];
		const destinationAccountId = await destinationOf(
			tx,
			userId,
			fields,
			purchase,
		);
		const occurredAt = instantOfDay(fields.occurredOn, now);
		const people: RefundPerson[] = [];
		let owedTotal = 0n;
		for (const [i, person] of parties.people.entries()) {
			const part = parts[i] as bigint;
			if (part === 0n) continue;
			const partKey = (name: string) =>
				computeSha256Hex(`${userId}:${key}:${person.personId}:${name}`);
			const open =
				person.share -
				(await getObligationActiveSettledAmountCentsInTransaction(
					tx,
					person.obligationId,
				));
			const settled = open < part ? open : part;
			const settlement = settled
				? (
						await createSettlementCoreInTransaction(tx, {
							direction: "RECEIVABLE",
							userId,
							obligationId: person.obligationId,
							cashAmountNormalized: money(settled),
							assetAccountId: destinationAccountId,
							isRefund: true,
							occurredAt,
							note: "Alışverişin iadesi",
							idempotencyKey: await partKey("settled"),
						})
					).settlement
				: null;
			const owed = part - settled;
			owedTotal += owed;
			const debt = owed
				? (
						await recordPersonPayableExpense({
							db: within(tx),
							userId,
							personId: person.personId,
							amount: money(owed),
							budgetCategory: purchase.budgetCategory,
							occurredAt,
							description: "Alışverişin iadesindeki payı",
							idempotencyKey: await partKey("owed"),
						})
					).obligation
				: null;
			people.push({
				personId: person.personId,
				amount: money(part),
				settlementId: settlement?.settlementId ?? null,
				settlementTransactionId: settlement?.canonicalTransactionId ?? null,
				owed: money(owed),
				owedObligationId: debt?.obligationId ?? null,
				owedTransactionId: debt?.canonicalTransactionId ?? null,
			});
		}
		const payload: RefundPayload = {
			...fields,
			purchaseTransactionId: purchase.transactionId,
			destinationAccountId,
			budgetCategory: purchase.budgetCategory,
			userShare: money(ownerPart),
			people,
		};
		const record = {
			tx,
			userId,
			kind: REFUND_KIND,
			idempotencyKey: key,
			occurredAt,
			payload: payload as unknown as Record<string, unknown>,
			source: { type: PRODUCT_HTTP_SOURCE_TYPE, ref: `refund:${key}` },
		};
		// What the owner now owes was written as an expense; this takes it back.
		const posted = ownerPart + owedTotal;
		if (posted === 0n) {
			const { transactionId } =
				await createCanonicalTransactionInTransaction(record);
			return { id: transactionId, revisionNo: 1, idempotentReplay: false };
		}
		const expenseAccountId = (
			await ensureUserExpenseSystemAccountsInTransaction(tx, userId)
		)[mapPurchaseCategoryToSystemRole(purchase.budgetCategory)];
		const line = { amount: money(posted), memo: "Purchase refund" };
		const { transactionId } =
			await createCanonicalTransactionWithLedgerInTransaction({
				...record,
				ledger: {
					memo: line.memo,
					lines: [
						{ ...line, accountId: destinationAccountId, side: "DEBIT" },
						{ ...line, accountId: expenseAccountId, side: "CREDIT" },
					],
				},
			});
		return { id: transactionId, revisionNo: 1, idempotentReplay: false };
	});
}

export async function voidRefund(
	db: Database,
	userId: string,
	id: string,
	input: { expectedRevisionNo: unknown; idempotencyKey: string },
) {
	const key = checkedKey(input.idempotencyKey);
	const transactionId = uuid(id);
	if (!Number.isSafeInteger(input.expectedRevisionNo)) throw invalid();
	return locked(db, userId, async (tx) => {
		const used = await usedKey(tx, userId, key);
		if (used) {
			if (
				used.id !== transactionId ||
				used.operation !== "VOID" ||
				used.revisionNo !== (input.expectedRevisionNo as number) + 1
			) {
				throw new RefundError("REFUND_IDEMPOTENCY_CONFLICT");
			}
			return {
				id: transactionId,
				revisionNo: used.revisionNo,
				idempotentReplay: true,
			};
		}
		const row = (await refundRevisions(tx, userId))
			.filter((r) => r.id === transactionId)
			.sort((a, b) => a.revisionNo - b.revisionNo)
			.at(-1);
		if (!row) throw new RefundError("REFUND_NOT_FOUND");
		if (row.operation === "VOID") throw new RefundError("REFUND_ALREADY_VOID");
		if (row.revisionNo !== input.expectedRevisionNo) {
			throw new RefundError("REFUND_REVISION_CONFLICT");
		}
		const refund = row.payload as unknown as RefundPayload;
		await lockPurchase(tx, userId, refund);
		await lockPeople(tx, refund.people);
		if (
			refund.accountId &&
			!(await areMoneyAccounts(tx, userId, [refund.accountId]))
		) {
			throw new RefundError("REFUND_ACCOUNT_INVALID");
		}
		const cancel = {
			tx,
			userId,
			transactionId,
			expectedRevisionNo: row.revisionNo,
			idempotencyKey: key,
			reasonCode: USER_VOID_REASON_CODE,
			reasonNote: null,
			source: { type: PRODUCT_HTTP_SOURCE_TYPE, ref: `refund-void:${key}` },
		};
		const posted =
			cents(refund.userShare) +
			refund.people.reduce((total, p) => total + cents(p.owed), 0n);
		// The refund goes first: while it stands, its parts do not change.
		if (posted === 0n) await voidCanonicalTransactionInTransaction(cancel);
		else await voidCanonicalTransactionWithLedgerInTransaction(cancel);
		for (const person of refund.people) {
			// Both records can exist: each undo is a request of its own.
			const undo = async (part: string) => ({
				db: within(tx),
				userId,
				expectedRevisionNo: 1,
				idempotencyKey: await computeSha256Hex(
					`${userId}:${key}:${person.personId}:undo-${part}`,
				),
			});
			if (person.settlementId) {
				await voidPersonSettlement({
					...(await undo("settled")),
					settlementId: person.settlementId,
					reason: "İade geri alındı",
				});
			}
			if (person.owedObligationId) {
				await voidPersonObligation({
					...(await undo("owed")),
					obligationId: person.owedObligationId,
				});
			}
		}
		return {
			id: transactionId,
			revisionNo: row.revisionNo + 1,
			idempotentReplay: false,
		};
	});
}

/** What the purchase cost at first and after its refunds. */
export async function getPurchaseRefunds(
	db: Database,
	userId: string,
	purchaseKind: unknown,
	id: unknown,
) {
	if (purchaseKind !== "CARD" && purchaseKind !== "MANUAL") throw invalid();
	const purchaseId = uuid(id);
	return db.transaction(
		async (tx) => {
			const purchase = await purchaseOf(tx, userId, purchaseKind, purchaseId);
			const { refunds, owner, people } = await partiesOf(
				tx,
				userId,
				{ purchaseKind, purchaseId },
				purchase,
			);
			const refunded = refunds.reduce((total, r) => total + r.cents, 0n);
			return {
				gross: money(purchase.cents),
				refunded: money(refunded),
				net: money(purchase.cents - refunded),
				userShare: money(owner.share),
				netUserShare: money(owner.share - owner.refunded),
				purchasedOn: purchase.occurredOn,
				people: people.map((p) => ({
					personId: p.personId,
					share: money(p.share),
					left: money(p.share - p.refunded),
				})),
				refunds: refunds
					.sort(
						(a, b) =>
							b.occurredOn.localeCompare(a.occurredOn) ||
							b.createdAt.getTime() - a.createdAt.getTime(),
					)
					.map((r) => ({
						id: r.id,
						revisionNo: r.revisionNo,
						occurredOn: r.occurredOn,
						amount: r.amount,
						userShare: r.userShare,
						accountId: r.accountId,
						people: r.people.map(({ personId, amount, owed }) => ({
							personId,
							amount,
							owed,
						})),
					})),
			};
		},
		{ isolationLevel: "repeatable read" },
	);
}
